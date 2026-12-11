import { h, field, segmented } from '../ui.js';
import { fontCache, hexToRgb01, CSS_FONT } from '../pdf.js';
import { rgb } from 'pdf-lib';
import { stampTool } from './stamp.js';

const FORMATS = {
  n: (n) => `${n}`,
  page: (n) => `Page ${n}`,
  of: (n, t) => `Page ${n} of ${t}`,
  slash: (n, t) => `${n} / ${t}`,
};

function label(v, i, total) {
  const offset = v.skipFirst ? 1 : 0;
  const n = i - offset + v.start;
  const t = total - offset + v.start - 1;
  return FORMATS[v.format](n, t);
}

// Baseline start point in display space (y up).
function place(v, W, H, tw) {
  const [vert, horiz] = v.position.split('-');
  const x = horiz === 'left' ? v.margin : horiz === 'right' ? W - v.margin - tw : (W - tw) / 2;
  const y = vert === 'top' ? H - v.margin - v.size * 0.75 : v.margin;
  return [x, y];
}

export function mount(holder, ctx) {
  return stampTool(holder, ctx, {
    lead: 'Add page numbers in the header or footer.',
    actionLabel: 'Add page numbers',
    suffix: 'numbered',
    buildOptions(state, repaint) {
      const v = { position: 'bottom-center', format: 'n', start: 1, size: 11, margin: 28, color: '#222222', skipFirst: false };
      const start = h('input', { class: 'input input-num', type: 'number', min: 0, value: v.start });
      const size = h('input', { class: 'input input-num', type: 'number', min: 6, max: 48, value: v.size });
      const margin = h('input', { class: 'input input-num', type: 'number', min: 0, max: 200, value: v.margin });
      const color = h('input', { class: 'input-color', type: 'color', value: v.color });
      const skip = h('input', { type: 'checkbox' });
      const sync = () => {
        v.start = Math.floor(Number(start.value) || 0);
        v.size = Math.max(4, Number(size.value) || 11);
        v.margin = Math.max(0, Number(margin.value) || 0);
        v.color = color.value;
        v.skipFirst = skip.checked;
        repaint();
      };
      [start, size, margin, color, skip].forEach((x) => x.addEventListener('input', sync));
      const posGrid = h('div', { class: 'pos-grid', role: 'radiogroup', 'aria-label': 'Position' });
      const drawPos = () =>
        posGrid.replaceChildren(
          ...['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right'].map((p) =>
            h('button', { type: 'button', role: 'radio', 'aria-checked': String(v.position === p), 'aria-label': p.replace('-', ' '), class: v.position === p ? 'on' : '', onClick: () => { v.position = p; drawPos(); repaint(); } }, h('span')),
          ),
        );
      drawPos();
      const el = h(
        'div',
        { class: 'stack' },
        field('Position', posGrid),
        field('Format', segmented([{ value: 'n', label: '1' }, { value: 'page', label: 'Page 1' }, { value: 'of', label: 'Page 1 of 9' }, { value: 'slash', label: '1 / 9' }], v.format, (f) => { v.format = f; repaint(); })),
        h('div', { class: 'option-row' }, field('Start at', start), field('Size', size), field('Margin', margin), field('Colour', color)),
        h('label', { class: 'check' }, skip, h('span', null, 'Leave the first page (cover) unnumbered')),
      );
      return { el, value: () => ({ ...v }) };
    },
    drawPreview(ctx, { W, H, i, total }, v) {
      if (v.skipFirst && i === 0) return;
      const text = label(v, i, total);
      ctx.font = `${v.size}px ${CSS_FONT.sans}`;
      ctx.fillStyle = v.color;
      const [x, y] = place(v, W, H, ctx.measureText(text).width);
      ctx.fillText(text, x, H - y);
    },
    applyToDoc: {
      async prepare(doc) {
        return { font: await fontCache(doc)('sans') };
      },
      include: (i, total, v) => !(v.skipFirst && i === 0),
      draw(page, { W, H, i, total }, v, c) {
        const text = label(v, i, total);
        const [x, y] = place(v, W, H, c.font.widthOfTextAtSize(text, v.size));
        page.drawText(text, { x, y, size: v.size, font: c.font, color: rgb(...hexToRgb01(v.color)) });
      },
    },
  });
}
