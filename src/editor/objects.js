// DOM rendering of editor objects. All geometry is in page points (display space, y down);
// the page layer is scaled by the zoom factor with a CSS transform.
import { CSS_FONT } from '../pdf.js';

const SVG = 'http://www.w3.org/2000/svg';

export function bbox(o) {
  if (o.type === 'line') {
    return { x: Math.min(o.x1, o.x2), y: Math.min(o.y1, o.y2), w: Math.abs(o.x2 - o.x1), h: Math.abs(o.y2 - o.y1) };
  }
  return { x: o.x, y: o.y, w: o.w || 0, h: o.h || 0 };
}

function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  return el;
}

export function inkPath(o) {
  const pts = o.pts.map(([nx, ny]) => [nx * o.w, ny * o.h]);
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0]} ${pts[0][1]} l0.01 0`;
  let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2;
    const my = (pts[i][1] + pts[i + 1][1]) / 2;
    d += ` Q${pts[i][0].toFixed(2)} ${pts[i][1].toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L${last[0].toFixed(2)} ${last[1].toFixed(2)}`;
}

export function createEl(o, images) {
  const el = document.createElement('div');
  el.className = `obj obj-${o.type}${o.kind ? ` obj-${o.kind}` : ''}`;
  el.dataset.id = o.id;
  if (o.type === 'text') {
    el.spellcheck = false;
  } else if (o.type === 'image') {
    const img = document.createElement('img');
    img.src = images.get(o.img)?.url || '';
    img.alt = '';
    img.draggable = false;
    el.append(img);
  } else if (o.type !== 'rect' || o.kind === 'shape') {
    el.append(svgEl('svg', { class: 'obj-svg' }));
  }
  syncEl(el, o);
  return el;
}

export function syncEl(el, o) {
  const s = el.style;
  if (o.type === 'text') {
    s.left = `${o.x}px`;
    s.top = `${o.y}px`;
    s.fontSize = `${o.size}px`;
    s.fontFamily = o.css || CSS_FONT[o.family];
    s.fontSynthesis = o.font ? 'none' : '';
    s.fontWeight = o.bold ? '700' : '400';
    s.fontStyle = o.italic ? 'italic' : 'normal';
    s.color = o.color;
    if (!el.classList.contains('editing') && el.textContent !== o.text) el.textContent = o.text;
    return;
  }
  const b = bbox(o);
  s.left = `${b.x}px`;
  s.top = `${b.y}px`;
  s.width = `${Math.max(b.w, 0.5)}px`;
  s.height = `${Math.max(b.h, 0.5)}px`;
  s.opacity = o.opacity ?? 1;
  if (o.type === 'rect' && o.kind !== 'shape') {
    s.background = o.fill;
    return;
  }
  if (o.type === 'image') return;
  const svg = el.querySelector('svg');
  svg.setAttribute('width', Math.max(b.w, 0.5));
  svg.setAttribute('height', Math.max(b.h, 0.5));
  svg.replaceChildren();
  const stroke = { stroke: o.stroke || o.color || 'none', 'stroke-width': o.strokeWidth, fill: o.fill || 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'vector-effect': null };
  if (o.type === 'rect') svg.append(svgEl('rect', { x: 0, y: 0, width: b.w, height: b.h, ...stroke }));
  else if (o.type === 'ellipse') svg.append(svgEl('ellipse', { cx: b.w / 2, cy: b.h / 2, rx: b.w / 2, ry: b.h / 2, ...stroke }));
  else if (o.type === 'ink') svg.append(svgEl('path', { d: inkPath(o), ...stroke, fill: 'none' }));
  else if (o.type === 'line') svg.append(svgEl('line', { x1: o.x1 - b.x, y1: o.y1 - b.y, x2: o.x2 - b.x, y2: o.y2 - b.y, ...stroke, fill: 'none' }));
}

export function handlesFor(o) {
  if (o.type === 'line') return ['p1', 'p2'];
  if (o.type === 'text') return ['se'];
  return ['nw', 'ne', 'sw', 'se'];
}

export function placeHandles(el, o) {
  el.querySelectorAll('.handle').forEach((x) => x.remove());
  for (const name of handlesFor(o)) {
    const hd = document.createElement('div');
    hd.className = `handle handle-${name}`;
    hd.dataset.handle = name;
    if (o.type === 'line') {
      const b = bbox(o);
      const [px, py] = name === 'p1' ? [o.x1, o.y1] : [o.x2, o.y2];
      hd.style.left = `${px - b.x}px`;
      hd.style.top = `${py - b.y}px`;
    }
    el.append(hd);
  }
}
