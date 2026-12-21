import type { PPTShapeElement, PPTTextElement, Slide } from '@openmaic/dsl';
import type { EditorOperation } from '@openmaic/editor/core';
import { measureClassroomText } from '@openmaic/renderer';
import { sanitizeSceneContent } from '@/lib/sanitize/scene-content';
import { normalizedJson } from './course-timeline';
import { prepareSlideText } from './slide-text-height';

type Label = PPTTextElement | PPTShapeElement;
function inputs(slide: Slide, el: Label) {
  const { width, height, rotate, groupId } = el;
  const layout =
    el.type === 'text'
      ? {
          content: el.content,
          vertical: el.vertical,
          defaultFontName: el.defaultFontName,
          lineHeight: el.lineHeight,
          wordSpace: el.wordSpace,
          paragraphSpace: el.paragraphSpace,
          vAlign: el.vAlign,
        }
      : { text: el.text, flipH: el.flipH, flipV: el.flipV, path: el.path, viewBox: el.viewBox };
  return {
    width,
    height,
    rotate,
    groupId,
    layout,
    theme: slide.theme,
    viewport: [slide.viewportSize, slide.viewportRatio],
  };
}

export async function layoutKey(slide: Slide, el: Label, environment: string) {
  const bytes = new TextEncoder().encode(
    normalizedJson([environment, inputs(slide, sanitizeSceneContent(el))]),
  );
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return 'v1:' + Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A signed-off write environment is supplied by the reader, never by the record. */
export async function textFootprint(slide: Slide, el: Label, trustedEnvironment?: string) {
  const overflow = el.textOverflow;
  const known = !!(
    trustedEnvironment &&
    overflow &&
    [overflow.left, overflow.right, overflow.top, overflow.bottom].every(
      (n) => Number.isFinite(n) && n >= 0,
    ) &&
    overflow.key === (await layoutKey(slide, el, trustedEnvironment))
  );
  const o = known && overflow ? overflow : { left: 0, top: 0, right: 0, bottom: 0 };
  const cx = el.left + el.width / 2,
    cy = el.top + el.height / 2;
  const angle = (el.rotate * Math.PI) / 180,
    c = Math.cos(angle),
    s = Math.sin(angle);
  const points = [-el.width / 2 - o.left, el.width / 2 + o.right].flatMap((x) =>
    [-el.height / 2 - o.top, el.height / 2 + o.bottom].map((y) => ({
      x: cx + c * x - s * y,
      y: cy + s * x + c * y,
    })),
  );
  const bounds = {
    left: Math.min(...points.map((p) => p.x)),
    top: Math.min(...points.map((p) => p.y)),
    right: Math.max(...points.map((p) => p.x)),
    bottom: Math.max(...points.map((p) => p.y)),
  };
  const paper = {
    left: Math.max(0, bounds.left),
    top: Math.max(0, bounds.top),
    right: Math.min(slide.viewportSize, bounds.right),
    bottom: Math.min(slide.viewportSize * slide.viewportRatio, bounds.bottom),
  };
  return {
    known,
    bounds,
    paper: paper.right > paper.left && paper.bottom > paper.top ? paper : null,
  };
}

export function prepareLayout(before: Slide, after: Slide, operations: readonly EditorOperation[]) {
  const fixed = new Set<string>();
  for (const op of operations) {
    const patches =
      op.type === 'element.updateMany' ? op.updates : op.type === 'element.update' ? [op] : [];
    for (const { elementId, patch } of patches) if ('height' in patch) fixed.add(elementId);
  }
  const targets = new Set<string>();
  const prior = new Map(before.elements.map((el) => [el.id, el]));
  const elements = after.elements.map((el) => {
    if (el.type !== 'text' && el.type !== 'shape') return el;
    const old = prior.get(el.id);
    if (!old || old.type !== el.type) return el;
    const next = { ...el };
    // An edit cannot issue a new measurement by copying a matching input key.
    if (old.textOverflow) next.textOverflow = old.textOverflow;
    else delete next.textOverflow;
    if (
      next.type === 'text' &&
      (old.type !== 'text' ||
        !old.autoHeight ||
        fixed.has(el.id) ||
        el.height !== old.height ||
        !prepareSlideText(next, 'trusted-save').autoHeight)
    )
      delete next.autoHeight;
    if (normalizedJson(inputs(before, old)) !== normalizedJson(inputs(after, next))) {
      delete next.textOverflow;
      if (next.type === 'text' ? !next.vertical : next.text?.content.trim()) targets.add(el.id);
    }
    return next;
  });
  return { slide: { ...after, elements }, targets };
}

export async function resolveLayout(
  slide: Slide,
  targets: Set<string>,
  signal: AbortSignal,
  environment: string,
  measure = measureClassroomText,
): Promise<Slide | undefined> {
  if (signal.aborted) return;
  const clean = {
    ...slide,
    elements: slide.elements
      .filter((el) => targets.has(el.id))
      .map((el) => sanitizeSceneContent(el)),
  };
  const first = await measure(clean, targets, signal);
  if (signal.aborted || !first.size) return;
  const verify = new Set<string>();
  const candidate = {
    ...clean,
    elements: clean.elements.map((el) => {
      const h = first.get(el.id)?.naturalHeight;
      if (
        el.type !== 'text' ||
        !el.autoHeight ||
        !h ||
        h <= 0 ||
        !Number.isFinite(h) ||
        h === el.height
      )
        return el;
      verify.add(el.id);
      return { ...el, height: h };
    }),
  };
  const second = verify.size ? await measure(candidate, verify, signal) : first;
  if (signal.aborted) return;
  let changed = false;
  const elements = await Promise.all(
    slide.elements.map(async (el) => {
      if (!targets.has(el.id) || (el.type !== 'text' && el.type !== 'shape')) return el;
      const checking = verify.has(el.id);
      const data = (checking ? second : first).get(el.id);
      if (!data || (checking && data.naturalHeight !== first.get(el.id)?.naturalHeight)) return el;
      const { left, top, right, bottom } = data;
      if (![left, top, right, bottom].every((v) => Number.isFinite(v) && v >= 0)) return el;
      const next = checking ? { ...el, height: data.naturalHeight } : el;
      const key = await layoutKey(slide, next, environment);
      changed = true;
      return { ...next, textOverflow: { key, left, top, right, bottom } };
    }),
  );
  return !signal.aborted && changed ? { ...slide, elements } : undefined;
}
