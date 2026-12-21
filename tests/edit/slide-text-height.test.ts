import { describe, expect, it } from 'vitest';
import {
  applyEditorTransaction,
  createEditorHistory,
  redoEditorTransaction,
  undoEditorTransaction,
} from '@openmaic/editor/core';
import { createDefaultSlide, createDefaultTextElement } from '@/lib/edit/slide-edit-elements';
import { migrateSlideContent } from '@/lib/edit/slide-schema';
import { prepareSlideText, slideTextHeightOperations } from '@/lib/edit/slide-text-height';

const base = { ...createDefaultTextElement('text'), height: 182 };
const auto = prepareSlideText(base, 'click');
const layout = (measuredHeight?: number) => ({ kind: 'layout-edit' as const, measuredHeight });
const neighbor = createDefaultTextElement('neighbor');

function historyFor(text: typeof base) {
  const canvas = createDefaultSlide('slide');
  canvas.elements.push(text, neighbor);
  return createEditorHistory({ type: 'slide', canvas });
}

describe('slide text height ownership', () => {
  it('does not infer permission or change geometry when opening legacy content', () => {
    const original = historyFor(base).present;
    const reopened = migrateSlideContent(JSON.parse(JSON.stringify(original)));
    expect(reopened.canvas).toEqual(original.canvas);
    const text = reopened.canvas.elements[0];
    if (text.type !== 'text') throw new Error('expected text');
    expect(slideTextHeightOperations(text, layout(47))).toEqual([]);
  });

  it.each(['legacy', 'draw', 'import', 'ai'] as const)(
    'ignores a supplied flag for %s',
    (source) => {
      const protectedText = prepareSlideText(auto, source);
      expect(protectedText).toEqual(base);
      expect(slideTextHeightOperations(protectedText, layout(300))).toEqual([]);
      expect(auto.autoHeight).toBe(true);
    },
  );

  it.each(['click', 'double-click'] as const)(
    'retains %s permission across a trusted round trip',
    (source) => {
      const created = prepareSlideText(base, source);
      const restored = prepareSlideText(JSON.parse(JSON.stringify(created)), 'trusted-save');
      expect(restored.autoHeight).toBe(true);
      let h = historyFor(restored);
      for (const height of [300, 47]) {
        const text = h.present.canvas.elements[0];
        if (text.type !== 'text') throw new Error('expected text');
        const edited = { ...text, width: 420 };
        h = applyEditorTransaction(h, {
          origin: 'canvas',
          history: 'record',
          operations: [
            { type: 'element.update', elementId: text.id, patch: { width: 420 } },
            ...slideTextHeightOperations(edited, layout(height)),
          ],
        });
        expect(h.present.canvas.elements).toEqual([{ ...auto, width: 420, height }, neighbor]);
      }
    },
  );

  it.each([182, 240])('fixes at %i and restores the whole edit on undo', (height) => {
    const before = historyFor(auto);
    const fixed = applyEditorTransaction(before, {
      origin: 'toolbar',
      history: 'record',
      operations: slideTextHeightOperations(auto, { kind: 'fix', height }),
    });
    expect(fixed.past).toHaveLength(1);
    expect(fixed.present.canvas.elements).toEqual([{ ...base, height }, neighbor]);
    const current = fixed.present.canvas.elements[0];
    if (current.type !== 'text') throw new Error('expected text');
    expect(slideTextHeightOperations(current, layout(47))).toEqual([]);
    const undone = undoEditorTransaction(fixed);
    expect(undone.present).toEqual(before.present);
    expect(redoEditorTransaction(undone).present).toEqual(fixed.present);
  });

  it.each([{ vertical: true }, { rotate: 30 }, { groupId: 'group' }])(
    'freezes unsupported geometry %j',
    (patch) => {
      const text = { ...auto, ...patch };
      expect(prepareSlideText(text, 'click')).not.toHaveProperty('autoHeight');
      expect(slideTextHeightOperations(text, layout(300))).toEqual([
        { type: 'element.removeProps', elementId: text.id, propNames: ['autoHeight'] },
      ]);
    },
  );

  it.each([0, -1, NaN, Infinity])('ignores invalid height %s', (height) => {
    expect(slideTextHeightOperations(auto, layout(height))).toEqual([]);
    expect(slideTextHeightOperations(auto, { kind: 'fix', height })).toEqual([]);
  });

  it('keeps permission and dimensions on a missing or unchanged measurement', () => {
    expect(slideTextHeightOperations(auto, layout())).toEqual([]);
    expect(slideTextHeightOperations(auto, layout(base.height))).toEqual([]);
    expect(prepareSlideText(base, 'trusted-save')).toEqual(base);
  });
});
