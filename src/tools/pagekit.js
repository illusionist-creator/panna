// Small helpers shared by the tools that work on a box drawn over a page (overlay, crop).
import { h, button } from '../ui.js';
import { PDFName, PDFDict } from 'pdf-lib';

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// [0, 1, 2, 4, 5, 6] -> "1-3, 5-7"
export function indicesToRanges(list) {
  const s = [...new Set(list)].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(i === j ? `${s[i] + 1}` : `${s[i] + 1}-${s[j] + 1}`);
    i = j;
  }
  return out.join(', ');
}

// Pointer drag on el. start(e) returns drag state or null to ignore the press.
export function onDrag(el, start, move, end) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const st = start(e);
    if (!st) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    // Dragging past the page must not select the text around it.
    const sel = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    window.getSelection()?.removeAllRanges();
    const mv = (ev) => move(ev, st);
    const up = (ev) => {
      document.body.style.userSelect = sel;
      el.removeEventListener('pointermove', mv);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      end?.(ev, st);
    };
    el.addEventListener('pointermove', mv);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
}

// Text inside form XObjects (nested drawings) is not reached by the text remover.
export function hasFormXObject(page) {
  const xo = page.node.Resources()?.lookup(PDFName.of('XObject'));
  if (!(xo instanceof PDFDict)) return false;
  return xo.keys().some((k) => {
    const st = xo.lookup(k);
    return st?.dict?.get(PDFName.of('Subtype'))?.toString() === '/Form';
  });
}

// "‹ Page [n] of N ›"
export function pager(kind, total, get, set) {
  if (total < 2) return h('span', { class: 'ov-pager muted' }, '1 page');
  const num = h('input', { class: 'input', type: 'number', min: 1, max: total, value: get(), 'aria-label': 'Page number' });
  num.addEventListener('change', () => set(clamp(Math.round(Number(num.value) || 1), 1, total)));
  const prev = button('', { icon: 'arrowLeft', size: 'sm', variant: 'ghost', title: 'Previous page', disabled: get() === 1, onClick: () => set(get() - 1) });
  const next = button('', { icon: 'arrowLeft', size: 'sm', variant: 'ghost', title: 'Next page', disabled: get() === total, onClick: () => set(get() + 1) });
  next.classList.add('flip');
  return h('div', { class: 'ov-pager', dataset: { kind } }, prev, h('span', null, 'Page'), num, h('span', null, `of ${total}`), next);
}
