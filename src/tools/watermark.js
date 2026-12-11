import { h, field, segmented } from '../ui.js';
import { parseRanges, rangesToIndices, fontCache, sanitizeForFont, hexToRgb01, CSS_FONT } from '../pdf.js';
import { rgb, degrees } from 'pdf-lib';
import { stampTool, rot } from './stamp.js';

// Centres of each copy of the watermark, in display space (y up). Tiles are laid out along the
// text's own direction so neighbouring copies never run into each other.
function centres(W, H, tw, size, layout, angle) {
  if (layout === 'center') return [[W / 2, H / 2]];
  const t = (angle * Math.PI) / 180;
  const stepU = tw + size * 2.2;
  const stepV = size * 3.4;
  const reach = Math.hypot(W, H) / 2 + stepU;
  const out = [];
  let row = 0;
  for (let v = -reach; v <= reach; v += stepV, row++) {
    for (let u = -reach + (row % 2 ? stepU / 2 : 0); u <= reach; u += stepU) {
      const x = W / 2 + u * Math.cos(t) - v * Math.sin(t);
      const y = H / 2 + u * Math.sin(t) + v * Math.cos(t);
      if (x > -tw && x < W + tw && y > -tw && y < H + tw) out.push([x, y]);
    }
  }
  return out;
}

export function mount(holder, ctx) {
  return stampTool(holder, ctx, {
    lead: 'Stamp text such as CONFIDENTIAL or DRAFT across your pages.',
    actionLabel: 'Add watermark',
    suffix: 'watermarked',
    buildOptions(state, repaint) {
      const v = { text: 'CONFIDENTIAL', size: 56, color: '#d6453d', opacity: 0.22, angle: 45, layout: 'center', pages: '' };
      const text = h('input', { class: 'input', value: v.text, maxlength: 80 });
      const size = h('input', { class: 'input input-num', type: 'number', min: 8, max: 200, value: v.size });
      const color = h('input', { class: 'input-color', type: 'color', value: v.color });
      const opacity = h('input', { type: 'range', min: 5, max: 100, value: v.opacity * 100 });
      const pages = h('input', { class: 'input', placeholder: `All pages (1-${state.total})` });
      const sync = () => {
        v.text = text.value;
        v.size = Math.max(4, Number(size.value) || 48);
        v.color = color.value;
        v.opacity = Number(opacity.value) / 100;
        v.pages = pages.value;
        repaint();
      };
      [text, size, color, opacity, pages].forEach((x) => x.addEventListener('input', sync));
      const el = h(
        'div',
        { class: 'stack' },
        field('Text', text),
        h('div', { class: 'option-row' }, field('Size', size), field('Colour', color), field('Opacity', opacity)),
        field('Angle', segmented([{ value: 0, label: '0°' }, { value: 45, label: '45°' }, { value: -45, label: '−45°' }, { value: 90, label: '90°' }], v.angle, (a) => { v.angle = a; repaint(); })),
        field('Layout', segmented([{ value: 'center', label: 'Once, centred' }, { value: 'tile', label: 'Tiled' }], v.layout, (l) => { v.layout = l; repaint(); })),
        field('Pages', pages, 'Leave empty for every page.'),
      );
      return { el, value: () => ({ ...v }) };
    },
    drawPreview(ctx, { W, H }, v) {
      if (!v.text.trim()) return;
      ctx.font = `bold ${v.size}px ${CSS_FONT.sans}`;
      ctx.fillStyle = v.color;
      ctx.globalAlpha = v.opacity;
      const tw = ctx.measureText(v.text).width;
      for (const [cx, cy] of centres(W, H, tw, v.size, v.layout, v.angle)) {
        ctx.save();
        ctx.translate(cx, H - cy);
        ctx.rotate((-v.angle * Math.PI) / 180);
        ctx.fillText(v.text, -tw / 2, v.size * 0.35);
        ctx.restore();
      }
    },
    applyToDoc: {
      async prepare(doc, v) {
        const font = await fontCache(doc)('sans', true);
        const { text } = sanitizeForFont(font, v.text.replace(/\n/g, ' '));
        const only = v.pages.trim() ? new Set(rangesToIndices(parseRanges(v.pages, doc.getPageCount()))) : null;
        return { font, text, only, tw: font.widthOfTextAtSize(text, v.size) };
      },
      include: () => true,
      draw(page, { W, H, i }, v, c) {
        if (!c.text.trim() || (c.only && !c.only.has(i))) return;
        for (const [cx, cy] of centres(W, H, c.tw, v.size, v.layout, v.angle)) {
          const [ox, oy] = rot(-c.tw / 2, -v.size * 0.35, v.angle);
          page.drawText(c.text, { x: cx + ox, y: cy + oy, size: v.size, font: c.font, color: rgb(...hexToRgb01(v.color)), opacity: v.opacity, rotate: degrees(v.angle) });
        }
      },
    },
  });
}
