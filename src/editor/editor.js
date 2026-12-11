// The PDF editor: pages rendered by pdf.js with an editable layer of objects on top.
import { h, icon, button, fileDrop, readBytes, busy, tick, download, baseName, toast, modal, pickFiles, isPdf, toolShell } from '../ui.js';
import { openPdfjs, openPdfLib, imageForPdf, showError, CSS_FONT, pdfjsLib, closePdf } from '../pdf.js';
import { createEl, syncEl, placeHandles, bbox } from './objects.js';
import { exportPdf } from './export.js';
import { makeSignature } from './signature.js';
import { lazyThumbs } from '../tools/thumbs.js';
import { createFontRegistry } from './fonts.js';
import { readLines, warmUpOcr } from './ocr.js';
import { matchFill } from './fill.js';

const TOOLS = [
  { id: 'select', label: 'Select', icon: 'cursor', hint: 'Click any text in the PDF to change it. Click things you added to move or resize them.' },
  { id: 'edittext', label: 'Edit text', icon: 'editText', hint: 'Click any text in the PDF to change or delete it.' },
  { id: 'text', label: 'Add text', icon: 'text', hint: 'Click where you want to type.' },
  { id: 'whiteout', label: 'Whiteout', icon: 'whiteout', hint: 'Drag over anything you want to hide. On patterned or textured paper it continues the background.' },
  { id: 'highlight', label: 'Highlight', icon: 'highlight', hint: 'Drag across text to highlight it.' },
  { id: 'ink', label: 'Draw', icon: 'pen', hint: 'Draw freehand with your mouse, pen or finger.' },
  { id: 'rect', label: 'Box', icon: 'square', hint: 'Drag to draw a box.' },
  { id: 'ellipse', label: 'Circle', icon: 'circle', hint: 'Drag to draw a circle or oval.' },
  { id: 'line', label: 'Line', icon: 'line', hint: 'Drag to draw a straight line. Hold Shift to keep it level.' },
  { id: 'image', label: 'Image', icon: 'image', action: true },
  { id: 'sign', label: 'Sign', icon: 'sign', action: true },
];

const ZOOMS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const HIGHLIGHTS = ['#ffe94d', '#8ef08e', '#ff9ccf', '#8fd3ff'];

let uidSeq = 0;
const uid = () => `o${Date.now().toString(36)}${(++uidSeq).toString(36)}`;
const clone = (x) => JSON.parse(JSON.stringify(x));
const isTyping = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

function measureBaselines() {
  const out = {};
  for (const fam of Object.keys(CSS_FONT)) {
    const marker = h('span', { style: { display: 'inline-block', width: '1px', height: '0px' } });
    const probe = h('div', { style: { position: 'absolute', left: '-9999px', top: '0', visibility: 'hidden', fontFamily: CSS_FONT[fam], fontSize: '100px', lineHeight: '1.2', whiteSpace: 'pre', padding: '0' } }, 'Hg', marker);
    document.body.append(probe);
    out[fam] = marker.offsetTop / 100 || 0.94;
    probe.remove();
  }
  return out;
}

const toHex = (r, g, b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;

export function mount(holder, { tool: routeTool, files }) {
  document.body.classList.add('editor-mode');
  let teardown = null;

  function landing() {
    const { root, body } = toolShell({
      title: routeTool.name,
      lead: routeTool.id === 'sign' ? 'Fill in form fields and sign. Draw, type or upload your signature.' : 'Edit existing text, add text, images, shapes and signatures, then download.',
      iconName: routeTool.icon,
      tint: routeTool.tint,
    });
    body.append(fileDrop({ onFiles: (f) => start(f[0]) }));
    holder.replaceChildren(root);
  }

  async function start(file) {
    if (!file) return;
    if (!isPdf(file)) return toast('Choose a PDF file to edit.', 'warn');
    const b = busy('Opening…');
    try {
      const bytes = await readBytes(file);
      await openPdfLib(bytes, file.name); // fails early on protected files, before any work is lost
      const pdf = await openPdfjs(bytes, file.name, { fontExtraProperties: true });
      b.done();
      teardown?.();
      teardown = await openEditor(holder, { pdf, bytes, name: baseName(file.name), routeTool, onOpenAnother: start, onClose: landing });
    } catch (err) {
      b.done();
      showError(err);
    }
  }

  landing();
  if (files?.length) start(files.find(isPdf) || files[0]);
  return () => {
    teardown?.();
    document.body.classList.remove('editor-mode');
  };
}

async function openEditor(holder, { pdf, bytes, name, routeTool, onOpenAnother, onClose }) {
  const baseline = measureBaselines();
  const registry = createFontRegistry();
  const fontUse = new Map(); // font id -> characters of text using it
  let userPickedFont = false;
  const objects = new Map(); // pageIndex -> [obj]
  const images = new Map(); // id -> {bytes, kind, url, width, height}
  const pages = [];
  const defaults = {
    text: { family: 'sans', size: 14, bold: false, italic: false, color: '#111111', font: null, css: null, base: baseline.sans },
    whiteout: { fill: '#ffffff', match: false, erase: false },
    highlight: { fill: HIGHLIGHTS[0], opacity: 0.45 },
    ink: { color: '#1f3fae', strokeWidth: 2, opacity: 1 },
    rect: { stroke: '#d6453d', fill: null, strokeWidth: 2, opacity: 1 },
    ellipse: { stroke: '#d6453d', fill: null, strokeWidth: 2, opacity: 1 },
    line: { color: '#d6453d', strokeWidth: 2, opacity: 1 },
    image: { opacity: 1 },
  };
  let tool = 'select';
  let zoom = 1;
  let selected = null; // {pi, id}
  let editing = null; // {pi, id, original, cover}
  let current = 0;
  let dirty = false;
  let flatten = false;
  const history = ['[]'];
  let hIndex = 0;
  const formValues = new Map();
  const formInitial = new Map();
  const formEls = new Map();
  let hasForms = false;
  let alive = true;

  // ---------- layout ----------
  const toolButtons = new Map();
  const toolbarTools = h(
    'div',
    { class: 'ed-tools', role: 'toolbar', 'aria-label': 'Editing tools' },
    TOOLS.map((t) => {
      const b = h('button', { type: 'button', class: 'ed-tool', title: t.label, onClick: () => setTool(t.id) }, icon(t.icon, 18), h('span', null, t.label));
      toolButtons.set(t.id, b);
      return b;
    }),
  );
  const undoBtn = button('', { icon: 'undo', variant: 'ghost', title: 'Undo (Ctrl+Z)', onClick: () => undo() });
  const redoBtn = button('', { icon: 'redo', variant: 'ghost', title: 'Redo (Ctrl+Y)', onClick: () => redo() });
  const zoomLabel = h('button', { type: 'button', class: 'zoom-label', title: 'Fit to width', onClick: () => setZoom(fitZoom()) });
  const flattenBox = h('input', { type: 'checkbox', onChange: (e) => (flatten = e.target.checked) });
  const flattenLabel = h('label', { class: 'check small', title: 'Turn filled fields into plain page content so they can’t be changed later', hidden: true }, flattenBox, h('span', null, 'Lock form'));
  const saveBtn = button('Download', { icon: 'download', variant: 'primary', onClick: () => save() });
  const props = h('div', { class: 'ed-props' });
  const side = h('nav', { class: 'ed-side', 'aria-label': 'Pages' });
  const pagesEl = h('div', { class: 'ed-pages' });
  const scroller = h('div', { class: 'ed-scroll' }, pagesEl);
  const fileLabel = h('span', { class: 'ed-file', title: `${name}.pdf` }, `${name}.pdf`);

  const root = h(
    'div',
    { class: 'editor tool-select' },
    h(
      'div',
      { class: 'ed-toolbar' },
      h(
        'div',
        { class: 'ed-left' },
        button('', { icon: 'arrowLeft', variant: 'ghost', title: 'Close this file', onClick: async () => { if (await confirmLeave()) { cleanup(); onClose(); } } }),
        fileLabel,
        button('', { icon: 'upload', variant: 'ghost', title: 'Open another PDF', onClick: async () => { if (!(await confirmLeave())) return; const [f] = await pickFiles('application/pdf,.pdf'); if (f) onOpenAnother(f); } }),
      ),
      toolbarTools,
      h(
        'div',
        { class: 'ed-right' },
        undoBtn,
        redoBtn,
        h('span', { class: 'divider' }),
        button('', { icon: 'zoomOut', variant: 'ghost', title: 'Zoom out', onClick: () => stepZoom(-1) }),
        zoomLabel,
        button('', { icon: 'zoomIn', variant: 'ghost', title: 'Zoom in', onClick: () => stepZoom(1) }),
        flattenLabel,
        saveBtn,
      ),
    ),
    props,
    h('div', { class: 'ed-main' }, side, scroller),
  );
  holder.replaceChildren(root);

  // ---------- pages ----------
  const thumbs = lazyThumbs({ maxWidth: 110, maxHeight: 150 });
  const loading = busy('Preparing pages…');
  try {
    for (let i = 0; i < pdf.numPages; i++) {
      if (i % 20 === 0) {
        loading.update(`Preparing page ${i + 1} of ${pdf.numPages}…`, i / pdf.numPages);
        await tick();
      }
      const page = await pdf.getPage(i + 1);
      const vp = page.getViewport({ scale: 1 });
      const canvasHolder = h('div', { class: 'ed-canvas-holder' });
      const layer = h('div', { class: 'ed-layer', style: { width: `${vp.width}px`, height: `${vp.height}px` } });
      const el = h('div', { class: 'ed-page', dataset: { index: i } }, canvasHolder, layer);
      const pg = { i, page, vp, W: vp.width, H: vp.height, el, layer, canvasHolder, canvas: null, renderScale: 0, renderedZoom: 0, task: null, visible: false, objEls: new Map(), items: null, hitsEl: null, formsEl: null };
      pages.push(pg);
      pagesEl.append(el);
      layer.addEventListener('pointerdown', (e) => onPointerDown(e, pg));
      layer.addEventListener('dblclick', (e) => onDblClick(e, pg));
      const thumb = h('div', { class: 'ed-thumb-img' }, h('div', { class: 'thumb-loading' }));
      const tb = h('button', { type: 'button', class: 'ed-thumb', onClick: () => el.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, thumb, h('span', null, String(i + 1)));
      pg.thumbBtn = tb;
      side.append(tb);
      thumbs.watch(thumb, async () => page);
      await buildForms(pg);
    }
  } finally {
    loading.done();
  }
  if (hasForms) flattenLabel.hidden = false;

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const pg = pages[Number(e.target.dataset.index)];
        pg.visible = e.isIntersecting;
        if (pg.visible) paint(pg);
        else dropCanvas(pg);
      }
    },
    { root: scroller, rootMargin: '900px 0px' },
  );
  pages.forEach((pg) => io.observe(pg.el));

  function dropCanvas(pg) {
    pg.task?.cancel();
    pg.task = null;
    pg.canvasHolder.replaceChildren();
    pg.canvas = null;
    pg.renderedZoom = 0;
  }

  async function paint(pg) {
    if (pg.renderedZoom === zoom || !alive) return;
    pg.task?.cancel();
    const want = zoom;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let s = want * dpr;
    const maxPixels = 16e6;
    if (pg.W * s * pg.H * s > maxPixels) s = Math.sqrt(maxPixels / (pg.W * pg.H));
    const viewport = pg.page.getViewport({ scale: s });
    const canvas = h('canvas', { class: 'ed-canvas' });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const task = pg.page.render({ canvas, viewport, annotationMode: hasForms ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE });
    pg.task = task;
    try {
      await task.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') console.error(err);
      return;
    }
    if (pg.task !== task) return;
    pg.task = null;
    pg.canvasHolder.replaceChildren(canvas);
    pg.canvas = canvas;
    pg.renderScale = s;
    pg.renderedZoom = want;
    for (const o of objects.get(pg.i) || []) if (isMatch(o)) applyLook(pg.i, o);
    ensureHits(pg); // also learns the page's fonts
  }

  // ---------- zoom ----------
  function fitZoom() {
    const maxW = Math.max(...pages.map((p) => p.W));
    const avail = scroller.clientWidth - 48;
    return Math.max(0.3, Math.min(2, avail / maxW));
  }
  function setZoom(z) {
    z = Math.max(0.25, Math.min(4, z));
    const ratio = scroller.scrollTop / Math.max(1, scroller.scrollHeight);
    zoom = z;
    for (const pg of pages) {
      pg.el.style.width = `${pg.W * z}px`;
      pg.el.style.height = `${pg.H * z}px`;
      pg.layer.style.transform = `scale(${z})`;
      pg.layer.style.setProperty('--z', z);
    }
    zoomLabel.textContent = `${Math.round(z * 100)}%`;
    scroller.scrollTop = ratio * scroller.scrollHeight;
    pages.filter((p) => p.visible).forEach(paint);
  }
  function stepZoom(dir) {
    const next = dir > 0 ? ZOOMS.find((z) => z > zoom + 0.001) : [...ZOOMS].reverse().find((z) => z < zoom - 0.001);
    if (next) setZoom(next);
  }
  scroller.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    },
    { passive: false },
  );
  setZoom(fitZoom());

  let scrollRaf = 0;
  scroller.addEventListener('scroll', () => {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = requestAnimationFrame(() => {
      const mid = scroller.getBoundingClientRect().top + scroller.clientHeight / 2;
      let best = 0;
      let dist = Infinity;
      for (const pg of pages) {
        const r = pg.el.getBoundingClientRect();
        const d = mid < r.top ? r.top - mid : mid > r.bottom ? mid - r.bottom : 0;
        if (d < dist) {
          dist = d;
          best = pg.i;
        }
      }
      if (best !== current) {
        pages[current]?.thumbBtn.classList.remove('on');
        current = best;
        pages[current].thumbBtn.classList.add('on');
        pages[current].thumbBtn.scrollIntoView({ block: 'nearest' });
      }
    });
  });
  pages[0]?.thumbBtn.classList.add('on');

  // ---------- forms ----------
  async function buildForms(pg) {
    let annots = [];
    try {
      annots = await pg.page.getAnnotations({ intent: 'display' });
    } catch {
      return;
    }
    const widgets = annots.filter((a) => a.annotationType === pdfjsLib.AnnotationType.WIDGET && a.fieldName && !a.hidden);
    if (!widgets.length) return;
    const box = h('div', { class: 'ed-forms' });
    for (const a of widgets) {
      const r = [...pg.vp.convertToViewportPoint(a.rect[0], a.rect[1]), ...pg.vp.convertToViewportPoint(a.rect[2], a.rect[3])];
      const x = Math.min(r[0], r[2]);
      const y = Math.min(r[1], r[3]);
      const w = Math.abs(r[2] - r[0]);
      const hh = Math.abs(r[3] - r[1]);
      const key = a.fieldName;
      let el = null;
      if (a.fieldType === 'Tx') {
        if (!formInitial.has(key)) formInitial.set(key, a.fieldValue ?? '');
        el = a.multiLine ? h('textarea') : h('input', { type: a.password ? 'password' : 'text' });
        el.value = formValues.get(key) ?? formInitial.get(key);
        if (a.maxLen) el.maxLength = a.maxLen;
        const fs = a.defaultAppearanceData?.fontSize || (a.multiLine ? 10 : Math.min(12, hh * 0.68));
        el.style.fontSize = `${Math.max(fs, 5)}px`;
        if (a.textAlignment === 1) el.style.textAlign = 'center';
        if (a.textAlignment === 2) el.style.textAlign = 'right';
        el.addEventListener('input', () => setForm(key, el.value, el));
      } else if (a.fieldType === 'Btn' && a.checkBox) {
        if (!formInitial.has(key)) formInitial.set(key, !!a.fieldValue && a.fieldValue !== 'Off');
        el = h('input', { type: 'checkbox' });
        el.checked = formValues.get(key) ?? formInitial.get(key);
        el.addEventListener('change', () => setForm(key, el.checked, el));
      } else if (a.fieldType === 'Btn' && a.radioButton) {
        if (!formInitial.has(key)) formInitial.set(key, a.fieldValue && a.fieldValue !== 'Off' ? a.fieldValue : null);
        el = h('input', { type: 'radio', name: `radio-${key}` });
        el.value = a.buttonValue;
        el.checked = (formValues.get(key) ?? formInitial.get(key)) === a.buttonValue;
        el.addEventListener('change', () => el.checked && setForm(key, a.buttonValue, el));
      } else if (a.fieldType === 'Ch') {
        const initial = Array.isArray(a.fieldValue) ? a.fieldValue : a.fieldValue ? [a.fieldValue] : [];
        if (!formInitial.has(key)) formInitial.set(key, a.multiSelect ? initial : initial[0] ?? '');
        el = h('select', { multiple: !!a.multiSelect }, a.combo && !a.multiSelect ? h('option', { value: '' }, '') : null, (a.options || []).map((o) => h('option', { value: o.exportValue }, o.displayValue)));
        const v = formValues.get(key) ?? formInitial.get(key);
        [...el.options].forEach((o) => (o.selected = Array.isArray(v) ? v.includes(o.value) : o.value === v));
        el.style.fontSize = `${Math.max(5, Math.min(12, hh * 0.65))}px`;
        el.addEventListener('change', () => setForm(key, a.multiSelect ? [...el.selectedOptions].map((o) => o.value) : el.value, el));
      }
      if (!el) continue;
      hasForms = true;
      el.classList.add('ed-field');
      el.disabled = !!a.readOnly;
      el.title = a.alternativeText || key;
      Object.assign(el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${hh}px` });
      if (!formEls.has(key)) formEls.set(key, []);
      formEls.get(key).push(el);
      box.append(el);
    }
    if (box.childElementCount) {
      pg.formsEl = box;
      pg.layer.append(box);
    }
  }

  function setForm(key, value, source) {
    formValues.set(key, value);
    dirty = true;
    for (const el of formEls.get(key) || []) {
      if (el === source) continue;
      if (el.type === 'checkbox') el.checked = !!value;
      else if (el.type === 'radio') el.checked = el.value === value;
      else if (el.tagName === 'SELECT' && el.multiple) [...el.options].forEach((o) => (o.selected = value.includes(o.value)));
      else el.value = value;
    }
  }

  function formChanges() {
    const out = new Map();
    for (const [k, v] of formValues) if (JSON.stringify(v) !== JSON.stringify(formInitial.get(k))) out.set(k, v);
    return out;
  }

  // ---------- objects ----------
  const list = (pi) => {
    if (!objects.has(pi)) objects.set(pi, []);
    return objects.get(pi);
  };
  const find = (pi, id) => objects.get(pi)?.find((o) => o.id === id);
  const selObj = () => (selected ? find(selected.pi, selected.id) : null);

  function addObj(pi, o) {
    o.id ??= uid();
    list(pi).push(o);
    mountEl(pi, o);
    return o;
  }
  function mountEl(pi, o) {
    const el = createEl(o, images);
    pages[pi].layer.append(el);
    pages[pi].objEls.set(o.id, el);
    applyLook(pi, o);
  }
  function removeObj(pi, id) {
    const arr = list(pi);
    const i = arr.findIndex((o) => o.id === id);
    if (i >= 0) arr.splice(i, 1);
    pages[pi].objEls.get(id)?.remove();
    pages[pi].objEls.delete(id);
    if (selected?.pi === pi && selected.id === id) selected = null;
  }
  function sync(pi, o) {
    const el = pages[pi].objEls.get(o.id);
    if (!el) return;
    syncEl(el, o);
    applyLook(pi, o);
    if (selected?.id === o.id && editing?.id !== o.id) placeHandles(el, o);
  }

  // ---------- "match background" whiteouts: a live preview made from the rendered page ----------
  const patches = new Map(); // object id -> {key, url}
  const patchTimers = new Map();
  const isMatch = (o) => o?.type === 'rect' && o.kind === 'whiteout' && o.match;
  const patchKey = (pg, o) => `${o.x.toFixed(2)},${o.y.toFixed(2)},${o.w.toFixed(2)},${o.h.toFixed(2)}@${pg.renderScale}`;
  function applyLook(pi, o) {
    const el = pages[pi].objEls.get(o.id);
    if (!el || !isMatch(o)) return;
    const c = patches.get(o.id);
    if (c) el.style.background = `url("${c.url}") 0 0 / 100% 100% no-repeat`;
    if (!c || c.key !== patchKey(pages[pi], o)) schedulePatch(pi, o.id);
  }
  function schedulePatch(pi, id) {
    clearTimeout(patchTimers.get(id));
    patchTimers.set(
      id,
      setTimeout(() => {
        patchTimers.delete(id);
        const o = find(pi, id);
        const pg = pages[pi];
        if (!alive || !isMatch(o) || !pg.canvas) return;
        const url = makePatch(pg, o);
        if (url) {
          patches.set(id, { key: patchKey(pg, o), url });
          applyLook(pi, o);
        }
      }, 150),
    );
  }
  function makePatch(pg, o) {
    const s = pg.renderScale;
    const rect = { x: o.x * s, y: o.y * s, w: o.w * s, h: o.h * s };
    const margin = Math.ceil(Math.max(rect.w, rect.h) + 24);
    const wx0 = Math.max(0, Math.floor(rect.x - margin));
    const wy0 = Math.max(0, Math.floor(rect.y - margin));
    const wx1 = Math.min(pg.canvas.width, Math.ceil(rect.x + rect.w + margin));
    const wy1 = Math.min(pg.canvas.height, Math.ceil(rect.y + rect.h + margin));
    if (wx1 <= wx0 || wy1 <= wy0) return null;
    const img = pg.canvas.getContext('2d').getImageData(wx0, wy0, wx1 - wx0, wy1 - wy0);
    const r = matchFill(img, { ...rect, x: rect.x - wx0, y: rect.y - wy0 });
    if (!r) return null;
    const c = document.createElement('canvas');
    c.width = r.w;
    c.height = r.h;
    c.getContext('2d').putImageData(img, -r.x, -r.y, r.x, r.y, r.w, r.h);
    const url = c.toDataURL('image/png');
    c.width = 0;
    return url;
  }

  function snapshot() {
    return JSON.stringify([...objects].filter(([, v]) => v.length));
  }
  function commit() {
    const snap = snapshot();
    if (snap === history[hIndex]) return;
    history.splice(hIndex + 1);
    history.push(snap);
    if (history.length > 200) history.shift();
    hIndex = history.length - 1;
    dirty = true;
    updateUndo();
  }
  function restore(snap) {
    finishEdit(true);
    deselect();
    for (const pg of pages) {
      pg.objEls.forEach((el) => el.remove());
      pg.objEls.clear();
    }
    objects.clear();
    for (const [pi, arr] of JSON.parse(snap)) {
      objects.set(pi, arr);
      arr.forEach((o) => mountEl(pi, o));
    }
    pages.forEach((pg) => pg.hitsEl && refreshHits(pg));
    dirty = true;
    updateUndo();
  }
  function undo() {
    if (hIndex > 0) restore(history[--hIndex]);
  }
  function redo() {
    if (hIndex < history.length - 1) restore(history[++hIndex]);
  }
  function updateUndo() {
    undoBtn.disabled = hIndex === 0;
    redoBtn.disabled = hIndex >= history.length - 1;
  }
  updateUndo();

  function select(pi, id) {
    if (selected && (selected.pi !== pi || selected.id !== id)) deselect(false);
    selected = { pi, id };
    const el = pages[pi].objEls.get(id);
    const o = find(pi, id);
    if (el && o) {
      el.classList.add('selected');
      placeHandles(el, o);
    }
    renderProps();
  }
  function deselect(render = true) {
    if (selected) {
      const el = pages[selected.pi]?.objEls.get(selected.id);
      el?.classList.remove('selected');
      el?.querySelectorAll('.handle').forEach((x) => x.remove());
    }
    selected = null;
    if (render) renderProps();
  }
  function deleteSelected() {
    if (!selected) return;
    const { pi, id } = selected;
    removeObj(pi, id);
    renderProps();
    if (pages[pi].hitsEl) refreshHits(pages[pi]);
    commit();
  }
  function duplicateSelected() {
    const o = selObj();
    if (!o) return;
    const c = clone(o);
    delete c.id;
    delete c.src;
    delete c.srcItem;
    if (c.type === 'line') {
      c.x1 += 12;
      c.x2 += 12;
      c.y1 += 12;
      c.y2 += 12;
    } else {
      c.x += 12;
      c.y += 12;
    }
    const pi = selected.pi;
    addObj(pi, c);
    select(pi, c.id);
    commit();
  }

  // ---------- text editing ----------
  function startEdit(pi, o, { cover = null, selectAll = false } = {}) {
    const el = pages[pi].objEls.get(o.id);
    if (!el) return;
    select(pi, o.id);
    editing = { pi, id: o.id, original: o.text, cover, isNew: !o.text };
    el.querySelectorAll('.handle').forEach((x) => x.remove()); // keep typing out of the resize handle
    try {
      el.contentEditable = 'plaintext-only';
    } catch {
      el.contentEditable = 'true'; // browsers without plaintext-only (e.g. older Firefox)
    }
    if (el.contentEditable === 'true') {
      el.addEventListener('paste', pastePlain);
      el.addEventListener('keydown', enterAsNewline);
    }
    el.classList.add('editing');
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    if (!selectAll) range.collapse(false);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const onInput = () => {
      o.text = el.innerText.replace(/\n$/, '');
      dirty = true;
      updateFontNote();
    };
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') el.blur();
    };
    const onBlur = () => finishEdit();
    el.addEventListener('input', onInput);
    el.addEventListener('keydown', onKey);
    el.addEventListener('blur', onBlur);
    editing.off = () => {
      el.removeEventListener('input', onInput);
      el.removeEventListener('keydown', onKey);
      el.removeEventListener('blur', onBlur);
    };
  }
  function pastePlain(e) {
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  }
  function enterAsNewline(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.execCommand('insertLineBreak');
    }
  }

  function finishEdit(silent = false) {
    if (!editing) return;
    const { pi, id, original, cover, off } = editing;
    editing = null;
    off();
    const el = pages[pi].objEls.get(id);
    const o = find(pi, id);
    if (!el || !o) return;
    o.text = el.innerText.replace(/\n$/, '');
    el.contentEditable = 'false';
    el.removeEventListener('paste', pastePlain);
    el.removeEventListener('keydown', enterAsNewline);
    el.classList.remove('editing');
    if (selected?.id === id) placeHandles(el, o);
    if (silent) return;
    if (cover && o.text === original) {
      // Clicked existing text but changed nothing: put the page back as it was.
      removeObj(pi, id);
      removeObj(pi, cover);
      refreshHits(pages[pi]);
      renderProps();
      return;
    }
    if (!o.text.trim()) {
      removeObj(pi, id);
      renderProps();
    }
    if (pages[pi].hitsEl) refreshHits(pages[pi]);
    commit();
  }

  // ---------- existing text ("Edit text" tool) ----------
  async function ensureHits(pg) {
    if (pg.hitsEl) return refreshHits(pg);
    if (pg.loadingHits) return;
    pg.loadingHits = true;
    let tc;
    try {
      tc = await pg.page.getTextContent();
    } catch {
      return;
    } finally {
      pg.loadingHits = false;
    }
    const box = h('div', { class: 'ed-hits' });
    pg.items = [];
    for (const item of tc.items) {
      if (!item.str || !item.str.trim() || !item.transform) continue;
      const [a, b, c, d, e, f] = item.transform;
      const size = Math.hypot(c, d) || Math.hypot(a, b);
      const len = Math.hypot(a, b) || 1;
      const p0 = pg.vp.convertToViewportPoint(e, f);
      const p1 = pg.vp.convertToViewportPoint(e + (a / len) * item.width, f + (b / len) * item.width);
      if (Math.abs(p1[1] - p0[1]) > 0.5 || p1[0] - p0[0] < 0.5 || size < 2) continue; // horizontal, left-to-right only
      const style = tc.styles[item.fontName] || {};
      const font = registry.register(pg.page, item.fontName);
      if (font?.usable) fontUse.set(font.id, (fontUse.get(font.id) || 0) + item.str.length);
      const info = {
        str: item.str,
        tr: item.transform,
        wPdf: item.width,
        x: p0[0],
        base: p0[1],
        w: p1[0] - p0[0],
        size,
        font,
        family: font?.family || (style.fontFamily === 'monospace' ? 'mono' : style.fontFamily === 'serif' ? 'serif' : 'sans'),
        bold: !!font?.bold,
        italic: !!font?.italic,
      };
      const idx = pg.items.push(info) - 1;
      box.append(h('div', { class: 'hit', dataset: { idx }, title: 'Click to edit this text', style: { left: `${info.x}px`, top: `${info.base - size * 0.92}px`, width: `${info.w}px`, height: `${size * 1.18}px` } }));
    }
    pg.hitsEl = box;
    pg.layer.prepend(box);
    refreshHits(pg);
    adoptDocumentFont();
    if (!pg.items.length && pg.visible && (tool === 'edittext' || tool === 'select') && !pg.warnedNoText) {
      pg.warnedNoText = true;
      if (pages.every((p) => p.hitsEl && !p.items.length)) {
        warmUpOcr();
        toast('This PDF has no real text, so it’s probably a scan. Click any line to read it from the picture and edit it.', 'info', 8000);
      }
    }
  }
  // Pick the PDF's main body font for new text, so added text matches the document.
  function adoptDocumentFont() {
    if (userPickedFont || !fontUse.size) return;
    const [id] = [...fontUse].sort((a, b) => b[1] - a[1])[0];
    const f = registry.get(id);
    if (!f) return;
    const best = registry.choices().find((c) => c.name === f.name) || f;
    if (defaults.text.font === best.id) return;
    Object.assign(defaults.text, { font: best.id, css: best.css, base: best.base, family: best.family, bold: best.bold, italic: best.italic });
    if (!selected && tool === 'text') renderProps();
  }

  // Tells the user when typed letters aren't available in the PDF's font, and offers the full font.
  const fontNote = h('span', { class: 'font-note', hidden: true });
  function updateFontNote() {
    const o = selObj();
    if (!o || o.type !== 'text') return (fontNote.hidden = true);
    if (o.lostFont) {
      fontNote.hidden = false;
      fontNote.className = 'font-note warn';
      fontNote.replaceChildren(icon('lock', 14), `Original font can\u2019t be reused here, so a standard font is used.`);
      return;
    }
    const info = o.font ? registry.get(o.font) : null;
    const miss = registry.missing(info, o.text);
    if (!info || !miss.length) {
      fontNote.hidden = false;
      fontNote.className = 'font-note ok';
      fontNote.replaceChildren(icon('check', 14), info ? `Same font as the PDF: ${info.name}${info.full ? ' (full font from this computer)' : ''}` : 'Standard PDF font');
      return;
    }
    fontNote.hidden = false;
    fontNote.className = 'font-note warn';
    const letters = miss.slice(0, 8).join(' ') + (miss.length > 8 ? ' …' : '');
    const kids = [h('span', null, `Not in this PDF\u2019s copy of ${info.name}: `, h('b', null, letters), '. These letters will use a similar font.')];
    if (!info.full && registry.canUseLocal()) {
      kids.push(
        button(`Use ${info.name} from this computer`, {
          size: 'sm',
          variant: 'secondary',
          onClick: async () => {
            const r = await registry.loadFull(info);
            if (r.ok) toast(`Using the full ${info.name} font. All letters will match.`, 'success');
            else toast(r.reason, 'warn', 8000);
            updateFontNote();
          },
        }),
      );
    } else if (!info.full) kids.push(h('span', { class: 'muted' }, ` To match exactly, open Panna in Chrome or Edge with ${info.name} installed.`));
    fontNote.replaceChildren(...kids);
  }

  function refreshHits(pg) {
    if (!pg.hitsEl) return;
    const used = new Set(list(pg.i).filter((o) => o.src != null).map((o) => o.src));
    pg.hitsEl.querySelectorAll('.hit').forEach((hEl) => hEl.classList.toggle('used', used.has(Number(hEl.dataset.idx))));
  }

  function pixel(pg, x, y) {
    const s = pg.renderScale;
    const px = Math.round(x * s);
    const py = Math.round(y * s);
    if (!pg.canvas || px < 0 || py < 0 || px >= pg.canvas.width || py >= pg.canvas.height) return null;
    const d = pg.canvas.getContext('2d').getImageData(px, py, 1, 1).data;
    return [d[0], d[1], d[2]];
  }
  function sampleColors(pg, it) {
    const probes = [
      [it.x - 2, it.base - it.size * 0.35],
      [it.x + it.w + 2, it.base - it.size * 0.35],
      [it.x + it.w * 0.25, it.base - it.size * 1.02],
      [it.x + it.w * 0.75, it.base - it.size * 1.02],
      [it.x + it.w * 0.5, it.base + it.size * 0.3],
      [it.x - 3, it.base + it.size * 0.1],
    ]
      .map(([x, y]) => pixel(pg, x, y))
      .filter(Boolean);
    let bg = [255, 255, 255];
    if (probes.length) {
      const counts = new Map();
      for (const p of probes) {
        const k = p.map((v) => Math.round(v / 8) * 8).join(',');
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      const top = [...counts].sort((a, b) => b[1] - a[1])[0][0];
      bg = probes.find((p) => p.map((v) => Math.round(v / 8) * 8).join(',') === top);
    }
    let fg = '#111111';
    if (pg.canvas) {
      const s = pg.renderScale;
      const x0 = Math.max(0, Math.floor(it.x * s));
      const y0 = Math.max(0, Math.floor((it.base - it.size * 0.8) * s));
      const w = Math.min(pg.canvas.width - x0, Math.ceil(it.w * s));
      const hh = Math.min(pg.canvas.height - y0, Math.ceil(it.size * s));
      if (w > 0 && hh > 0) {
        const data = pg.canvas.getContext('2d').getImageData(x0, y0, w, hh).data;
        const step = Math.max(1, Math.floor(data.length / 4 / 40000)) * 4;
        let best = 0;
        let bestPx = null;
        for (let i = 0; i < data.length; i += step) {
          const dist = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
          if (dist > best) {
            best = dist;
            bestPx = [data[i], data[i + 1], data[i + 2]];
          }
        }
        if (bestPx && best > 90) fg = toHex(...bestPx);
      }
    }
    return { bg: toHex(...bg), fg };
  }

  function editExisting(pg, idx) {
    const it = pg.items[idx];
    if (!it) return;
    const { bg, fg } = sampleColors(pg, it);
    const pad = Math.max(0.6, it.size * 0.06);
    const cover = addObj(pg.i, { type: 'rect', kind: 'whiteout', x: it.x - pad, y: it.base - it.size * 0.96, w: it.w + pad * 2, h: it.size * 1.24, fill: bg, src: idx, ...(it.pic ? { picText: true, erase: true } : { srcItem: { t: it.tr, w: it.wPdf, str: it.str } }) });
    const size = Math.round(it.size * 100) / 100;
    const f = it.font?.usable ? it.font : null;
    const look = f
      ? { font: f.id, css: f.css, base: f.base, family: f.family, bold: f.bold, italic: f.italic }
      : { font: null, css: null, base: baseline[it.family], family: it.family, bold: it.bold, italic: it.italic, ...(it.pic ? {} : { lostFont: it.font?.name || 'this text\u2019s font' }) };
    const t = addObj(pg.i, { type: 'text', x: it.x, y: it.base - size * look.base, text: it.str, size, color: fg, src: idx, ...look });
    refreshHits(pg);
    if (!f && !it.pic) toast(`${look.lostFont} is stored as drawn shapes in this PDF, so it can\u2019t be reused. The closest standard font is used instead.`, 'warn', 8000);
    startEdit(pg.i, t, { cover: cover.id, selectAll: false });
    if (it.pic && !warnedPicture) {
      warnedPicture = true;
      toast('This line was read from a picture, so a letter may be misread. Check the whole line before saving.', 'info', 8000);
    }
  }
  let warnedPicture = false;

  // Is there ink (not just plain background) around this point on the rendered page?
  function inkAt(pg, p) {
    if (!pg.canvas) return false;
    const sc = pg.renderScale;
    const r = Math.max(2, Math.round(4 * sc));
    const x0 = Math.max(0, Math.round(p.x * sc) - r);
    const y0 = Math.max(0, Math.round(p.y * sc) - r);
    const w = Math.min(pg.canvas.width - x0, r * 2);
    const hh = Math.min(pg.canvas.height - y0, r * 2);
    if (w <= 0 || hh <= 0) return false;
    const d = pg.canvas.getContext('2d').getImageData(x0, y0, w, hh).data;
    let lo = 765;
    let hi = 0;
    for (let i = 0; i < d.length; i += 4) {
      const v = d[i] + d[i + 1] + d[i + 2];
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    return hi - lo >= 150;
  }

  // Clicked where the PDF has no real text. If there's ink there, it's most likely a picture of
  // text (a scan, or a line an HTML-to-PDF tool rasterised). Read the page's pictures with OCR once,
  // turn every recognised line into a clickable line like real text, then edit the one clicked.
  let explainedAt = 0;
  async function pictureText(pg, p) {
    if (!inkAt(pg, p)) return;
    if (!pg.picRead) {
      pg.picRead = readPicturesOnPage(pg);
    }
    let added = 0;
    try {
      added = await pg.picRead;
    } catch (err) {
      pg.picRead = null;
      console.error(err);
      toast('Couldn’t read the text in this picture. Cover it with Whiteout, then use Add text.', 'warn', 8000);
      return;
    }
    const pad = 1.5;
    const idx = pg.items.findIndex((it) => it.pic && p.x >= it.x - pad && p.x <= it.x + it.w + pad && p.y >= it.base - it.size * 0.95 - pad && p.y <= it.base + it.size * 0.3 + pad);
    if (idx >= 0) return editExisting(pg, idx);
    if (Date.now() - explainedAt < 4000) return;
    explainedAt = Date.now();
    toast(
      added
        ? 'No text could be read at that spot. Click a line of text, or cover it with Whiteout and use Add text.'
        : 'This part of the PDF is a picture and no text could be read from it. Cover it with Whiteout, then use Add text.',
      'info',
      8000,
    );
  }

  async function readPicturesOnPage(pg) {
    const b = busy('Reading the text in the picture…');
    try {
      await ensureHitsReady(pg);
      const W = pg.vp.width;
      const scale = Math.max(2, Math.min(4, 2600 / W));
      const vp = pg.page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width);
      c.height = Math.round(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      // Draw only the page's pictures: real text is hidden so OCR doesn't re-read it.
      await pg.page.render({ canvas: c, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.DISABLE }).promise;
      for (const it of pg.items) {
        if (it.pic) continue;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect((it.x - 1) * scale, (it.base - it.size * 1.0) * scale, (it.w + 2) * scale, it.size * 1.35 * scale);
      }
      b.update('Reading the text in the picture… (first time takes a few seconds)');
      // OCR each picture on its own: whole-page OCR mixes words from neighbouring columns.
      let regions = (await imageRects(pg)).map((r) => ({ x0: Math.max(0, Math.floor(r.x0 * scale) - 4), y0: Math.max(0, Math.floor(r.y0 * scale) - 4), x1: Math.min(c.width, Math.ceil(r.x1 * scale) + 4), y1: Math.min(c.height, Math.ceil(r.y1 * scale) + 4) }));
      regions = regions.filter((r) => r.x1 - r.x0 >= 12 && r.y1 - r.y0 >= 12);
      regions.sort((a, b2) => (a.x1 - a.x0) * (a.y1 - a.y0) - (b2.x1 - b2.x0) * (b2.y1 - b2.y0)); // small first
      if (!regions.length || regions.length > 60) regions = [{ x0: 0, y0: 0, x1: c.width, y1: c.height }];
      const lines = [];
      const overlaps = (a, b2) => {
        const ix = Math.min(a.x1, b2.x1) - Math.max(a.x0, b2.x0);
        const iy = Math.min(a.y1, b2.y1) - Math.max(a.y0, b2.y0);
        return ix > 0 && iy > 0 && ix * iy > 0.5 * Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b2.x1 - b2.x0) * (b2.y1 - b2.y0));
      };
      for (let ri = 0; ri < regions.length; ri++) {
        const r = regions[ri];
        if (regions.length > 1) b.update(`Reading the text in the pictures… ${ri + 1} of ${regions.length}`, ri / regions.length);
        // A white margin around each crop helps the OCR engine find the text.
        const m = 16;
        const crop = document.createElement('canvas');
        crop.width = r.x1 - r.x0 + m * 2;
        crop.height = r.y1 - r.y0 + m * 2;
        const cc = crop.getContext('2d', { willReadFrequently: true });
        cc.fillStyle = '#ffffff';
        cc.fillRect(0, 0, crop.width, crop.height);
        cc.drawImage(c, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0, m, m, r.x1 - r.x0, r.y1 - r.y0);
        for (const ln of await readLines(crop)) {
          const g = { ...ln, x0: ln.x0 - m + r.x0, x1: ln.x1 - m + r.x0, y0: ln.y0 - m + r.y0, y1: ln.y1 - m + r.y0, base: ln.base - m + r.y0 };
          if (!lines.some((o) => overlaps(o, g))) lines.push(g);
        }
      }
      const look = documentLook();
      const meas = document.createElement('canvas').getContext('2d');
      let added = 0;
      for (const ln of lines) {
        if (ln.conf < 55 || ln.text.length < 1) continue;
        const x = ln.x0 / scale;
        const base = ln.base / scale;
        const top = ln.y0 / scale;
        const w = (ln.x1 - ln.x0) / scale;
        if (base - top < 2) continue;
        // Size from the drawn height of this exact text in the PDF's font, checked against its width.
        meas.font = `100px ${look.css || CSS_FONT[look.family] || 'sans-serif'}`;
        const m = meas.measureText(ln.text);
        const ascent = m.actualBoundingBoxAscent / 100 || 0.72;
        let size = (base - top) / ascent;
        const bySpan = m.width > 0 ? w / (m.width / 100) : size;
        if (Math.abs(bySpan - size) / size < 0.2) size = (size + bySpan) / 2;
        size = Math.round(size * 4) / 4;
        if (size < 3 || size > 150) continue;
        const info = { str: ln.text, x, base, w, size, pic: true, font: look.font, family: look.family, bold: look.bold, italic: look.italic };
        const idx = pg.items.push(info) - 1;
        pg.hitsEl.append(h('div', { class: 'hit pic', dataset: { idx }, title: 'Click to edit this text (read from a picture)', style: { left: `${x}px`, top: `${base - size * 0.92}px`, width: `${w}px`, height: `${size * 1.18}px` } }));
        added++;
      }
      refreshHits(pg);
      return added;
    } finally {
      b.done();
    }
  }

  // Where the page draws pictures, in display points (from the page's drawing operators).
  async function imageRects(pg) {
    const OPS = pdfjsLib.OPS;
    let ops;
    try {
      ops = await pg.page.getOperatorList();
    } catch {
      return [];
    }
    const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    const rects = [];
    const paints = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintJpegXObject].filter((v) => v != null));
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i];
      if (fn === OPS.save) stack.push(ctm);
      else if (fn === OPS.restore) ctm = stack.pop() || ctm;
      else if (fn === OPS.transform) ctm = mul(ctm, args);
      else if (fn === OPS.paintFormXObjectBegin) {
        stack.push(ctm);
        if (Array.isArray(args?.[0]) && args[0].length === 6) ctm = mul(ctm, args[0]);
      } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
      else if (paints.has(fn)) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => pg.vp.convertToViewportPoint(ctm[0] * u + ctm[2] * v + ctm[4], ctm[1] * u + ctm[3] * v + ctm[5]));
        const xs = pts.map((q) => q[0]);
        const ys = pts.map((q) => q[1]);
        rects.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
      }
    }
    return rects;
  }

  async function ensureHitsReady(pg) {
    for (let i = 0; i < 50 && !pg.hitsEl; i++) {
      await ensureHits(pg);
      if (!pg.hitsEl) await new Promise((r) => setTimeout(r, 50));
    }
  }

  // The font most of the document's real text uses, for lines read from pictures.
  function documentLook() {
    const f = defaults.text.font ? registry.get(defaults.text.font) : null;
    if (f?.usable) return { font: f, css: f.css, family: f.family, bold: false, italic: false };
    return { font: null, css: null, family: defaults.text.family || 'sans', bold: false, italic: false };
  }

  // ---------- pointer interaction ----------
  function pt(e, pg) {
    const r = pg.layer.getBoundingClientRect();
    return { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom };
  }
  function track(onMove, onUp) {
    const move = (e) => onMove(e);
    const up = (e) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      onUp(e);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function onDblClick(e, pg) {
    const objEl = e.target.closest('.obj');
    if (!objEl || tool !== 'select') return;
    const o = find(pg.i, objEl.dataset.id);
    if (o?.type === 'text' && !editing) startEdit(pg.i, o, { selectAll: true });
  }

  function onPointerDown(e, pg) {
    if (e.button !== 0) return;
    if (e.target.closest('.ed-forms') && (tool === 'select' || tool === 'edittext')) return;
    const objEl = e.target.closest('.obj');
    if (editing && objEl?.dataset.id === editing.id) return; // placing the caret
    if (editing) finishEdit();
    const p = pt(e, pg);
    const o = objEl ? find(pg.i, objEl.dataset.id) : null;

    if (tool === 'select') {
      const hit = !o && e.target.closest('.hit');
      if (hit) {
        e.preventDefault();
        return editExisting(pg, Number(hit.dataset.idx));
      }
      if (!o) {
        deselect();
        pictureText(pg, p);
        return;
      }
      e.preventDefault();
      select(pg.i, o.id);
      const handle = e.target.closest('.handle')?.dataset.handle;
      return dragObject(e, pg, o, handle);
    }
    if (tool === 'edittext') {
      const hit = e.target.closest('.hit');
      if (hit) {
        e.preventDefault();
        return editExisting(pg, Number(hit.dataset.idx));
      }
      if (o?.type === 'text') {
        e.preventDefault();
        return startEdit(pg.i, o);
      }
      deselect();
      pictureText(pg, p);
      return;
    }
    e.preventDefault();
    if (tool === 'text') {
      if (o?.type === 'text') return startEdit(pg.i, o);
      const d = defaults.text;
      // Typing into a whiteout box: match the size and ink of what the box covers.
      const wo = o ? null : [...(objects.get(pg.i) || [])].reverse().find((b) => b.kind === 'whiteout' && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h);
      const fit = wo ? coveredInk(pg, wo) : null;
      const t = fit
        ? addObj(pg.i, { type: 'text', ...clone(d), size: fit.size, color: fit.color, x: wo.x + 1, y: wo.y + Math.max(0, (wo.h - fit.size * 1.2) / 2), text: '' })
        : addObj(pg.i, { type: 'text', ...clone(d), x: p.x, y: p.y - d.size * 0.6, text: '' });
      setTool('select', { keepSelection: true });
      return startEdit(pg.i, t);
    }
    if (tool === 'ink') return drawInk(e, pg, p);
    if (tool === 'line') return drawLine(e, pg, p);
    return drawBox(e, pg, p);
  }

  function dragObject(e, pg, o, handle) {
    const start = pt(e, pg);
    const orig = clone(o);
    const el = pg.objEls.get(o.id);
    const textH = o.type === 'text' ? el.offsetHeight : 0;
    let moved = false;
    track(
      (ev) => {
        const p = pt(ev, pg);
        let dx = p.x - start.x;
        let dy = p.y - start.y;
        if (!moved && Math.hypot(dx, dy) * zoom < 3) return;
        moved = true;
        if (!handle) {
          if (o.type === 'line') {
            o.x1 = orig.x1 + dx;
            o.x2 = orig.x2 + dx;
            o.y1 = orig.y1 + dy;
            o.y2 = orig.y2 + dy;
          } else {
            o.x = orig.x + dx;
            o.y = orig.y + dy;
          }
        } else if (handle === 'p1' || handle === 'p2') {
          let x = p.x;
          let y = p.y;
          const [ox, oy] = handle === 'p1' ? [orig.x2, orig.y2] : [orig.x1, orig.y1];
          if (ev.shiftKey) Math.abs(x - ox) > Math.abs(y - oy) ? (y = oy) : (x = ox);
          if (handle === 'p1') [o.x1, o.y1] = [x, y];
          else [o.x2, o.y2] = [x, y];
        } else if (o.type === 'text') {
          const scale = Math.max(0.15, (textH + dy) / textH);
          o.size = Math.max(4, Math.round(orig.size * scale * 2) / 2);
        } else {
          const r = { x0: orig.x, y0: orig.y, x1: orig.x + orig.w, y1: orig.y + orig.h };
          if (handle.includes('w')) r.x0 = Math.min(r.x1 - 2, orig.x + dx);
          if (handle.includes('e')) r.x1 = Math.max(r.x0 + 2, orig.x + orig.w + dx);
          if (handle.includes('n')) r.y0 = Math.min(r.y1 - 2, orig.y + dy);
          if (handle.includes('s')) r.y1 = Math.max(r.y0 + 2, orig.y + orig.h + dy);
          if (o.type === 'image' !== ev.shiftKey) {
            // keep proportions (images by default, others with Shift)
            const ratio = orig.w / orig.h;
            const w = r.x1 - r.x0;
            const hh = r.y1 - r.y0;
            if (w / hh > ratio) {
              const nw = hh * ratio;
              if (handle.includes('w')) r.x0 = r.x1 - nw;
              else r.x1 = r.x0 + nw;
            } else {
              const nh = w / ratio;
              if (handle.includes('n')) r.y0 = r.y1 - nh;
              else r.y1 = r.y0 + nh;
            }
          }
          Object.assign(o, { x: r.x0, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0 });
        }
        sync(pg.i, o);
      },
      () => {
        if (moved) {
          if (o.type === 'text' && handle) renderProps();
          commit();
        }
      },
    );
  }

  // Size and ink colour of the content under a whiteout (still visible on the canvas below it).
  function coveredInk(pg, b) {
    const size = Math.max(4, Math.min(72, Math.round((b.h / 1.3) * 2) / 2));
    let color = defaults.text.color;
    if (pg.canvas) {
      const s = pg.renderScale;
      const x0 = Math.max(0, Math.floor(b.x * s));
      const y0 = Math.max(0, Math.floor(b.y * s));
      const w = Math.min(pg.canvas.width - x0, Math.ceil(b.w * s));
      const hh = Math.min(pg.canvas.height - y0, Math.ceil(b.h * s));
      if (w > 0 && hh > 0) {
        const bg = hexToRgb255(b.fill);
        const data = pg.canvas.getContext('2d').getImageData(x0, y0, w, hh).data;
        const step = Math.max(1, Math.floor(data.length / 4 / 40000)) * 4;
        let best = 120; // ignore faint anti-aliasing and paper texture
        for (let i = 0; i < data.length; i += step) {
          const dist = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
          if (dist > best) {
            best = dist;
            color = '#' + [data[i], data[i + 1], data[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('');
          }
        }
      }
    }
    return { size, color };
  }
  const hexToRgb255 = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    const n = m ? parseInt(m[1], 16) : 0xffffff;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };

  // The most common colour just outside a box's edges, so a whiteout on a tinted panel matches it.
  function surroundingColor(pg, b) {
    const pts = [];
    const n = 12;
    for (let k = 0; k <= n; k++) {
      const fx = b.x + (b.w * k) / n;
      const fy = b.y + (b.h * k) / n;
      pts.push([fx, b.y - 2], [fx, b.y + b.h + 2], [b.x - 2, fy], [b.x + b.w + 2, fy]);
    }
    const counts = new Map();
    for (const [x, y] of pts) {
      const px = pixel(pg, x, y);
      if (!px) continue;
      const k = px.map((v) => Math.round(v / 6) * 6).join(',');
      const c = counts.get(k) || { n: 0, px };
      c.n++;
      counts.set(k, c);
    }
    if (!counts.size) return null;
    const top = [...counts.values()].sort((a, b2) => b2.n - a.n)[0];
    if (top.n < pts.length * 0.3) return null; // busy surroundings: keep plain white
    return '#' + top.px.map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  function drawBox(e, pg, p0) {
    const kind = tool;
    const base =
      kind === 'whiteout'
        ? { type: 'rect', kind: 'whiteout', ...clone(defaults.whiteout) }
        : kind === 'highlight'
          ? { type: 'rect', kind: 'highlight', ...clone(defaults.highlight) }
          : kind === 'rect'
            ? { type: 'rect', kind: 'shape', ...clone(defaults.rect) }
            : { type: 'ellipse', ...clone(defaults.ellipse) };
    const o = addObj(pg.i, { ...base, x: p0.x, y: p0.y, w: 0, h: 0 });
    track(
      (ev) => {
        const p = pt(ev, pg);
        let w = p.x - p0.x;
        let hh = p.y - p0.y;
        if (ev.shiftKey && kind !== 'highlight' && kind !== 'whiteout') {
          const m = Math.max(Math.abs(w), Math.abs(hh));
          w = Math.sign(w || 1) * m;
          hh = Math.sign(hh || 1) * m;
        }
        Object.assign(o, { x: Math.min(p0.x, p0.x + w), y: Math.min(p0.y, p0.y + hh), w: Math.abs(w), h: Math.abs(hh) });
        sync(pg.i, o);
      },
      () => {
        if (o.w < 3 || o.h < 3) {
          removeObj(pg.i, o.id);
          return;
        }
        if (kind === 'whiteout' && !o.match && defaults.whiteout.fill.toLowerCase() === '#ffffff' && pg.canvas) {
          const bg = surroundingColor(pg, o);
          // Busy surroundings (pattern, texture, gradient): a flat colour would stand out.
          if (bg) o.fill = bg;
          else o.match = true;
          sync(pg.i, o);
        }
        select(pg.i, o.id);
        commit();
      },
    );
  }

  function drawLine(e, pg, p0) {
    const o = addObj(pg.i, { type: 'line', ...clone(defaults.line), x1: p0.x, y1: p0.y, x2: p0.x, y2: p0.y });
    track(
      (ev) => {
        const p = pt(ev, pg);
        let { x, y } = p;
        if (ev.shiftKey) Math.abs(x - p0.x) > Math.abs(y - p0.y) ? (y = p0.y) : (x = p0.x);
        o.x2 = x;
        o.y2 = y;
        sync(pg.i, o);
      },
      () => {
        if (Math.hypot(o.x2 - o.x1, o.y2 - o.y1) < 3) return removeObj(pg.i, o.id);
        select(pg.i, o.id);
        commit();
      },
    );
  }

  function drawInk(e, pg, p0) {
    const pts = [[p0.x, p0.y]];
    const st = defaults.ink;
    const preview = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    preview.setAttribute('class', 'ink-preview');
    preview.setAttribute('width', pg.W);
    preview.setAttribute('height', pg.H);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    Object.entries({ fill: 'none', stroke: st.color, 'stroke-width': st.strokeWidth, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', opacity: st.opacity }).forEach(([k, v]) => path.setAttribute(k, v));
    preview.append(path);
    pg.layer.append(preview);
    const draw = () => path.setAttribute('points', pts.map((q) => q.join(',')).join(' '));
    draw();
    track(
      (ev) => {
        const evs = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [ev];
        for (const ce of evs.length ? evs : [ev]) {
          const p = pt(ce, pg);
          const last = pts[pts.length - 1];
          if (Math.hypot(p.x - last[0], p.y - last[1]) * zoom >= 1.5) pts.push([p.x, p.y]);
        }
        draw();
      },
      () => {
        preview.remove();
        const pad = st.strokeWidth / 2;
        const xs = pts.map((q) => q[0]);
        const ys = pts.map((q) => q[1]);
        const x = Math.min(...xs) - pad;
        const y = Math.min(...ys) - pad;
        const w = Math.max(...xs) + pad - x;
        const hh = Math.max(...ys) + pad - y;
        addObj(pg.i, { type: 'ink', ...clone(st), x, y, w, h: hh, pts: pts.map(([px, py]) => [+((px - x) / w).toFixed(4), +((py - y) / hh).toFixed(4)]) });
        commit();
      },
    );
  }

  // ---------- images & signatures ----------
  function visibleCentre(pg) {
    const r = pg.el.getBoundingClientRect();
    const v = scroller.getBoundingClientRect();
    const top = Math.max(r.top, v.top);
    const bottom = Math.min(r.bottom, v.bottom);
    const cy = bottom > top ? (top + bottom) / 2 : r.top + r.height / 2;
    return { x: pg.W / 2, y: Math.min(pg.H, Math.max(0, (cy - r.top) / zoom)) };
  }
  function placeImage(rec, targetWidth) {
    const id = uid();
    images.set(id, rec);
    const pg = pages[current];
    const w = Math.min(targetWidth, pg.W * 0.8);
    const hh = (w * rec.height) / rec.width;
    const c = visibleCentre(pg);
    const o = addObj(pg.i, { type: 'image', img: id, x: c.x - w / 2, y: Math.max(0, c.y - hh / 2), w, h: hh, opacity: 1 });
    setTool('select');
    select(pg.i, o.id);
    commit();
  }
  async function addImage() {
    const [f] = await pickFiles('image/png,image/jpeg,image/webp,image/gif,image/bmp');
    if (!f) return;
    try {
      const rec = await imageForPdf(f);
      rec.url = URL.createObjectURL(new Blob([rec.bytes], { type: rec.kind === 'png' ? 'image/png' : 'image/jpeg' }));
      placeImage(rec, Math.min(rec.width * 0.75, 260));
    } catch (err) {
      showError(err);
    }
  }
  async function addSignature() {
    const sig = await makeSignature();
    if (!sig) return;
    sig.kind = 'png';
    sig.url = URL.createObjectURL(new Blob([sig.bytes], { type: 'image/png' }));
    placeImage(sig, 150);
    toast('Drag the signature into place. Use the corners to resize it.', 'info', 3500);
  }

  // ---------- tools & properties ----------
  function setTool(id, { keepSelection = false } = {}) {
    const t = TOOLS.find((x) => x.id === id);
    if (t.action) return id === 'image' ? addImage() : addSignature();
    finishEdit();
    tool = id;
    if (!keepSelection) deselect(false);
    root.className = `editor tool-${id}`;
    toolButtons.forEach((b, key) => b.classList.toggle('on', key === id));
    if (id === 'edittext' || id === 'select') pages.filter((p) => p.visible && p.canvas).forEach(ensureHits);
    renderProps();
  }

  function kindOf(o) {
    if (o.type === 'rect') return o.kind === 'shape' ? 'rect' : o.kind;
    return o.type;
  }

  function renderProps() {
    const o = selObj();
    const kind = o ? kindOf(o) : tool;
    const target = o || defaults[kind];
    const set = (patch, final = true) => {
      Object.assign(target, patch);
      if (o) {
        if (defaults[kind]) Object.assign(defaults[kind], patch);
        sync(selected.pi, o);
        if (final) commit();
      }
    };
    const colour = (label, key, opts = {}) => {
      const inp = h('input', { type: 'color', class: 'input-color', value: target[key] || opts.fallback || '#000000', title: label });
      inp.addEventListener('input', () => set({ [key]: inp.value }, false));
      inp.addEventListener('change', () => set({ [key]: inp.value }));
      return h('label', { class: 'prop' }, h('span', null, label), inp);
    };
    const number = (label, key, min, max, step = 1) => {
      const inp = h('input', { type: 'number', class: 'input input-num', min, max, step, value: target[key] });
      inp.addEventListener('change', () => {
        const v = Math.min(max, Math.max(min, Number(inp.value) || min));
        inp.value = v;
        set({ [key]: v });
      });
      return h('label', { class: 'prop' }, h('span', null, label), inp);
    };
    const slider = (label, key, min, max, step, fmt) => {
      const out = h('span', { class: 'prop-val' }, fmt(target[key]));
      const inp = h('input', { type: 'range', min, max, step, value: target[key] });
      inp.addEventListener('input', () => {
        out.textContent = fmt(Number(inp.value));
        set({ [key]: Number(inp.value) }, false);
      });
      inp.addEventListener('change', () => set({ [key]: Number(inp.value) }));
      return h('label', { class: 'prop' }, h('span', null, label), inp, out);
    };
    const toggle = (ic, title, key) =>
      h('button', { type: 'button', class: `prop-toggle${target[key] ? ' on' : ''}`, title, 'aria-pressed': String(!!target[key]), onClick: (e) => { set({ [key]: !target[key] }); e.currentTarget.classList.toggle('on', !!target[key]); } }, icon(ic, 16));
    const pct = (v) => `${Math.round(v * 100)}%`;

    const controls = [];
    if (kind === 'text') {
      const docFonts = registry.choices();
      const current = target.font ? registry.get(target.font) : null;
      if (current && !docFonts.includes(current)) docFonts.unshift(current);
      const fam = h(
        'select',
        { class: 'input input-font', title: 'Font' },
        docFonts.length
          ? h('optgroup', { label: 'Fonts in this PDF' }, docFonts.map((f) => h('option', { value: `doc:${f.id}`, selected: target.font === f.id }, f.name)))
          : null,
        h('optgroup', { label: 'Standard fonts' }, [['sans', 'Helvetica'], ['serif', 'Times'], ['mono', 'Courier']].map(([v, l]) => h('option', { value: `std:${v}`, selected: !target.font && target.family === v }, l))),
      );
      fam.addEventListener('change', () => {
        userPickedFont = true;
        const [kindOfFont, id] = fam.value.split(':');
        const oldBase = target.base ?? baseline[target.family];
        let patch;
        if (kindOfFont === 'doc') {
          const f = registry.get(id);
          patch = { font: f.id, css: f.css, base: f.base, family: f.family, bold: f.bold, italic: f.italic, lostFont: undefined };
        } else patch = { font: null, css: null, family: id, base: baseline[id], lostFont: undefined };
        // keep the text sitting on the same baseline
        if (o) patch.y = o.y + (oldBase - patch.base) * o.size;
        set(patch);
        renderProps();
      });
      controls.push(h('label', { class: 'prop' }, h('span', null, 'Font'), fam), number('Size', 'size', 4, 200, 0.5));
      // A PDF's own font already carries its weight and slant; only standard fonts can be toggled.
      if (!target.font) controls.push(toggle('bold', 'Bold', 'bold'), toggle('italic', 'Italic', 'italic'));
      controls.push(colour('Colour', 'color'));
      if (o) controls.push(fontNote);
    } else if (kind === 'whiteout') {
      const seg = (label, val, title) => h('button', { type: 'button', class: !!target.match === val ? 'on' : '', title, 'aria-pressed': String(!!target.match === val), onClick: () => { set({ match: val }); renderProps(); } }, label);
      controls.push(
        h('div', { class: 'prop' }, h('span', null, 'Fill'), h('div', { class: 'seg seg-sm' }, seg('Colour', false, 'Fill with one flat colour'), seg('Match background', true, 'Carry the paper, pattern or tint around the box through it'))),
      );
      if (!target.match) controls.push(colour('', 'fill'));
      const er = h('input', { type: 'checkbox', checked: !!target.erase });
      er.addEventListener('change', () => set({ erase: er.checked }));
      controls.push(h('label', { class: 'prop', title: 'Also take the text and picture pixels under the box out of the file, so they can’t be recovered. Without this, they are only covered.' }, er, h('span', null, 'Erase permanently')));
    } else if (kind === 'highlight') {
      controls.push(
        h('div', { class: 'prop' }, h('span', null, 'Colour'), ...HIGHLIGHTS.map((c) => h('button', { type: 'button', class: `swatch${target.fill === c ? ' on' : ''}`, style: { background: c }, 'aria-label': `Highlight ${c}`, onClick: () => { set({ fill: c }); renderProps(); } }))),
        slider('Strength', 'opacity', 0.15, 0.8, 0.05, pct),
      );
    } else if (kind === 'ink' || kind === 'line') {
      controls.push(colour('Colour', 'color'), slider('Width', 'strokeWidth', 0.5, 16, 0.5, (v) => `${v}pt`), slider('Opacity', 'opacity', 0.1, 1, 0.05, pct));
    } else if (kind === 'rect' || kind === 'ellipse') {
      const fillOn = h('input', { type: 'checkbox', checked: !!target.fill });
      fillOn.addEventListener('change', () => {
        set({ fill: fillOn.checked ? target._lastFill || '#ffe1dc' : null });
        renderProps();
      });
      controls.push(colour('Border', 'stroke'), slider('Width', 'strokeWidth', 0, 16, 0.5, (v) => `${v}pt`), h('label', { class: 'prop' }, fillOn, h('span', null, 'Fill')));
      if (target.fill) {
        const fc = colour('', 'fill');
        fc.querySelector('input').addEventListener('change', (e) => (target._lastFill = e.target.value));
        controls.push(fc);
      }
      controls.push(slider('Opacity', 'opacity', 0.1, 1, 0.05, pct));
    } else if (kind === 'image') {
      controls.push(slider('Opacity', 'opacity', 0.1, 1, 0.05, pct));
    }

    const hint = !o ? TOOLS.find((t) => t.id === tool)?.hint : null;
    props.replaceChildren(
      h('div', { class: 'props-left' }, o ? h('span', { class: 'props-kind' }, { text: 'Text', whiteout: 'Whiteout', highlight: 'Highlight', ink: 'Drawing', line: 'Line', rect: 'Box', ellipse: 'Circle', image: 'Image' }[kind]) : null, ...controls, hint ? h('span', { class: 'props-hint' }, hint) : null),
      o
        ? h('div', { class: 'props-right' }, button('Duplicate', { icon: 'copy', variant: 'ghost', size: 'sm', onClick: duplicateSelected }), button('Delete', { icon: 'trash', variant: 'ghost', size: 'sm', onClick: deleteSelected }))
        : '',
    );
    updateFontNote();
  }

  // ---------- keyboard ----------
  function onKey(e) {
    if (!alive || document.querySelector('.modal-back')) return;
    if (isTyping(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      return e.shiftKey ? redo() : undo();
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      return redo();
    }
    if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      return duplicateSelected();
    }
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      return;
    }
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      return save();
    }
    if (mod && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      return stepZoom(1);
    }
    if (mod && e.key === '-') {
      e.preventDefault();
      return stepZoom(-1);
    }
    if (mod || e.altKey) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
      e.preventDefault();
      return deleteSelected();
    }
    if (e.key === 'Escape') return selected ? deselect() : setTool('select');
    if (e.key === 'Enter' && selected) {
      const o = selObj();
      if (o?.type === 'text') {
        e.preventDefault();
        return startEdit(selected.pi, o, { selectAll: true });
      }
    }
    const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[e.key] && selected) {
      e.preventDefault();
      const o = selObj();
      const [dx, dy] = arrows[e.key].map((v) => v * (e.shiftKey ? 10 : 1));
      if (o.type === 'line') {
        o.x1 += dx;
        o.x2 += dx;
        o.y1 += dy;
        o.y2 += dy;
      } else {
        o.x += dx;
        o.y += dy;
      }
      sync(selected.pi, o);
      clearTimeout(onKey.t);
      onKey.t = setTimeout(commit, 400);
      return;
    }
  }
  document.addEventListener('keydown', onKey);

  const onBeforeUnload = (e) => {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  const onResize = () => {
    if (Math.abs(zoom - fitZoom()) < 0.02) return;
  };
  window.addEventListener('resize', onResize);

  async function confirmLeave() {
    finishEdit();
    if (!dirty) return true;
    const r = await modal({
      title: 'Leave without downloading?',
      body: h('p', null, 'Your changes are only in this tab. If you leave now they will be lost.'),
      actions: [
        { label: 'Keep editing', value: false },
        { label: 'Leave', variant: 'danger', value: true },
      ],
    });
    return r === true;
  }

  // ---------- save ----------
  async function save() {
    finishEdit();
    const changes = formChanges();
    const count = [...objects.values()].reduce((s, a) => s + a.length, 0);
    if (!count && !changes.size && !flatten) {
      toast('Make an edit first. There’s nothing to save yet.', 'info');
      return;
    }
    const b = busy('Saving your PDF…');
    await tick();
    try {
      const { bytes: out, warnings, removedLines, erasedAreas, erasedLines } = await exportPdf({ bytes, name, objects, images, formChanges: changes, flatten, baseline, registry });
      download(out, `${name}-edited.pdf`);
      dirty = false;
      const lines = removedLines + erasedLines;
      const gone = [lines ? `the original of ${lines} edited line${lines === 1 ? '' : 's'}` : '', erasedAreas ? `what was under ${erasedAreas} erased area${erasedAreas === 1 ? '' : 's'}` : ''].filter(Boolean);
      toast(gone.length ? `Saved. ${gone.join(' and ').replace(/^./, (c) => c.toUpperCase())} ${gone.length > 1 ? 'are' : 'is'} gone from the file, not just hidden.` : 'Saved. Your edited PDF is downloading.', 'success', 6000);
      warnings.forEach((w) => toast(w, 'warn', 9000));
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  function cleanup() {
    if (!alive) return;
    alive = false;
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('resize', onResize);
    io.disconnect();
    thumbs.destroy();
    pages.forEach((pg) => pg.task?.cancel());
    images.forEach((im) => URL.revokeObjectURL(im.url));
    closePdf(pdf);
  }

  setTool('select');
  if (routeTool.id === 'sign') toast(hasForms ? 'Click a form field to fill it in. Use Sign to add your signature.' : 'Click Sign in the toolbar to add your signature.', 'info', 6000);
  else if (hasForms) toast('This PDF has form fields. Click a field to fill it in.', 'info', 5000);
  return cleanup;
}
