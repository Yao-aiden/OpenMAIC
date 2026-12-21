import type { PPTTextElement } from '@openmaic/dsl';
import type { EditorOperation } from '@openmaic/editor/core';

function supportsAutoHeight(text: PPTTextElement): boolean {
  return !text.vertical && text.rotate === 0 && !text.groupId;
}

/** Only the insertion gesture or a compatible internal round trip can grant/retain it. */
export function prepareSlideText(
  text: PPTTextElement,
  source: 'click' | 'double-click' | 'draw' | 'trusted-save' | 'legacy' | 'import' | 'ai',
): PPTTextElement {
  const fixed = { ...text };
  delete fixed.autoHeight;
  if (source !== 'trusted-save') delete fixed.textOverflow;
  const authorized =
    source === 'click' ||
    source === 'double-click' ||
    (source === 'trusted-save' && text.autoHeight === true);
  return authorized && supportsAutoHeight(text) ? { ...fixed, autoHeight: true } : fixed;
}

type HeightIntent =
  | { kind: 'fix'; height: number }
  | { kind: 'layout-edit'; measuredHeight?: number };

/**
 * Append these operations to the originating edit. The host supplies the current
 * authorized text after applying the edit and checking the measurement generation.
 * A move, selection, open or cancelled gesture is not a layout edit.
 */
export function slideTextHeightOperations(
  text: PPTTextElement,
  intent: HeightIntent,
): EditorOperation[] {
  const elementId = text.id;
  const operations: EditorOperation[] = [];
  const manual = intent.kind === 'fix';
  if (manual && (!Number.isFinite(intent.height) || intent.height <= 0)) return operations;
  if (!manual && text.autoHeight !== true) return operations;

  // An explicit fix changes ownership even if the numeric height stays the same.
  if (text.autoHeight === true && (manual || !supportsAutoHeight(text))) {
    operations.push({ type: 'element.removeProps', elementId, propNames: ['autoHeight'] });
    if (!manual) return operations;
  }
  const height = manual ? intent.height : intent.measuredHeight;
  if (height !== undefined && Number.isFinite(height) && height > 0 && height !== text.height) {
    operations.push({ type: 'element.update', elementId, patch: { height } });
  }
  return operations;
}
