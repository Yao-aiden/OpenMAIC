'use client';

import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { PPTTextElement, PPTShapeElement, Slide } from '@openmaic/dsl';
import { SlideCanvas } from './SlideCanvas';
import { SlideRendererProvider } from './context';
import { completeInlineMath } from './utils/inlineMath';

export interface TextLayout {
  naturalHeight: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function read(
  root: HTMLElement,
  element: PPTTextElement | PPTShapeElement,
): TextLayout | undefined {
  const shape = element.type === 'shape';
  const frame = root.querySelector(shape ? '.base-element-shape' : '.base-element-text');
  const prose = frame?.querySelector('.ProseMirror-static');
  const box = frame?.getBoundingClientRect();
  if (
    !prose ||
    !box ||
    !box.width ||
    !box.height ||
    Math.abs(box.width - element.width) > 0.02 ||
    Math.abs(box.height - element.height) > 0.02
  )
    return;
  const body = prose.getBoundingClientRect();
  const padded = prose.parentElement!.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(prose);
  let { left, top, right, bottom } = shape ? body : padded;
  for (const rect of range.getClientRects()) {
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  const outward = (value: number) => Math.max(0, Math.ceil(value * 64) / 64);
  return {
    naturalHeight: Math.ceil(shape ? body.height : padded.height),
    left: outward(box.left - left),
    top: outward(box.top - top),
    right: outward(right - box.right),
    bottom: outward(bottom - box.bottom),
  };
}

// Trigger unicode-range fonts for the actual runs before consulting fonts.ready.
// The probe is hidden, so waiting for a paint to request a face is unreliable.
async function settleTextFonts(host: HTMLElement) {
  const runs = new Map<string, string[]>();
  for (const prose of host.querySelectorAll('.ProseMirror-static')) {
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement || !node.textContent) continue;
      const style = getComputedStyle(node.parentElement);
      const spec =
        style.fontStyle + ' ' + style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
      const parts = runs.get(spec) ?? [];
      parts.push(node.textContent);
      runs.set(spec, parts);
    }
  }
  await Promise.all(Array.from(runs, ([spec, parts]) => document.fonts.load(spec, parts.join(''))));
  await document.fonts.ready;
}

/** Static 1× classroom layout. Callers supply sanitized text/labels and decide which axes may change. */
export async function measureClassroomText(
  slide: Slide,
  ids: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Map<string, TextLayout>> {
  const elements = slide.elements
    .filter(
      (e): e is PPTTextElement | PPTShapeElement =>
        ids.has(e.id) &&
        ((e.type === 'text' && !e.vertical) || (e.type === 'shape' && !!e.text?.content.trim())),
    )
    .map((e) => ({ ...e, rotate: 0, left: 0, top: 0 }));
  const empty = new Map<string, TextLayout>();
  if (!elements.length || signal?.aborted || typeof document === 'undefined' || !document.fonts)
    return empty;
  const host = document.createElement('div');
  host.style.cssText =
    'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;contain:strict;width:100vw;height:100vh';
  host.inert = true;
  document.body.appendChild(host);
  const root = createRoot(host);
  const copy = { ...slide, background: undefined, elements };
  let frame = 0;
  let timer = 0;
  let cancel: () => void = () => {};
  try {
    const stop = new Promise<Map<string, TextLayout>>((resolve) => {
      cancel = () => resolve(empty);
      timer = window.setTimeout(cancel, 500);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    const run = async () => {
      flushSync(() =>
        root.render(
          <SlideRendererProvider slide={copy} classroomSizing>
            <SlideCanvas scale={1} chrome={false} slide={copy} elementIdPrefix="layout-probe-" />
          </SlideRendererProvider>,
        ),
      );
      completeInlineMath(host);
      try {
        await settleTextFonts(host);
      } catch {
        return empty;
      }
      if (!host.isConnected || signal?.aborted) return empty;
      const sample = async () => {
        await new Promise<void>((resolve) => {
          frame = requestAnimationFrame(() => resolve());
        });
        const result = new Map<string, TextLayout>();
        if (document.fonts.status !== 'loaded') return result;
        const nodes = new Map(
          Array.from(
            host.querySelectorAll<HTMLElement>('[id^="layout-probe-"]'),
            (n) => [n.id, n] as const,
          ),
        );
        for (const element of elements) {
          const node = nodes.get('layout-probe-' + element.id);
          const layout = node && read(node, element);
          if (layout) result.set(element.id, layout);
        }
        return result;
      };
      const first = await sample();
      const second = await sample();
      for (const [id, value] of second)
        if (JSON.stringify(first.get(id)) !== JSON.stringify(value)) second.delete(id);
      return second;
    };
    return await Promise.race([stop, run()]);
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    try {
      root.unmount();
    } finally {
      host.remove();
    }
  }
}
