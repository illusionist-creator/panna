// Crop: cut pages down to a box. Sets the page's MediaBox and CropBox, and (by default) also
// removes the text that falls outside, so cropped-off words are really gone, not just hidden.
import { h, icon, button, fileDrop, toolShell, readBytes, busy, tick, download, baseName, toast, field, segmented } from '../ui.js';
import { pdfjsLib, openPdfjs, openPdfLib, savePdf, renderPage, showError, closePdf, parseRanges, rangesToIndices, UserFacingError } from '../pdf.js';
import { lazyThumbs } from './thumbs.js';
import { removeTextFromPage } from '../editor/redact.js';
import { clamp, indicesToRanges, onDrag, hasFormXObject, pager } from './pagekit.js';

const MIN = 18; // smallest crop, in points
const MM = 25.4 / 72;
const EDGES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

// Where the ink is on a page, in points of the page as shown (y down). Null for a blank page.
async function inkBox(page) {
  const vp1 = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 900 / Math.max(vp1.width, vp1.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(vp.width));
  canvas.height = Math.max(1, Math.round(vp.height));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  await page.render({ canvas, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.ENABLE }).promise;
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      // Anything visibly darker than paper white counts as content.
      if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  return { x0: x0 / scale, y0: y0 / scale, x1: (x1 + 1) / scale, y1: (y1 + 1) / scale, W: vp1.width, H: vp1.height };
}

// Margins (points) that trim a page to its ink plus pad.
function marginsFromInk(ink, pad) {
  return {
    t: Math.max(0, ink.y0 - pad),
    l: Math.max(0, ink.x0 - pad),
    b: Math.max(0, ink.H - ink.y1 - pad),
    r: Math.max(0, ink.W - ink.x1 - pad),
  };
}

export function mount(holder, { tool, files }) {
  const { root, body } = toolShell({
    title: tool.name,
    lead: 'Cut pages down to the part you want. Draw the box, type exact margins, or trim the white edges automatically.',
    iconName: tool.icon,
    tint: tool.tint,
  });
  holder.append(root);

  let st = null; // {name, file, bytes, doc, total}
  // Margins are kept as distances from each edge (points), so one setting fits pages of any size.
  const S = { page: 1, m: { t: 0, r: 0, b: 0, l: 0 }, mode: 'box', pad: 6, target: 'all', custom: '', strip: true };
  const thumbs = lazyThumbs({ maxWidth: 110, maxHeight: 140 });
  let alive = true;
  let view = null; // {W, H, s}
  let token = 0;
  const autoCache = new Map(); // page index -> ink box (or null)

  async function open(list) {
    try {
      const f = list[0];
      const bytes = await readBytes(f);
      const doc = await openPdfjs(bytes, f.name);
      if (st) closePdf(st.doc);
      st = { name: baseName(f.name), file: f.name, bytes, doc, total: doc.numPages };
      Object.assign(S, { page: 1, m: { t: 0, r: 0, b: 0, l: 0 }, custom: '' });
      if (S.target === 'custom') S.target = 'all';
      autoCache.clear();
      render();
    } catch (err) {
      showError(err);
    }
  }

  async function inkFor(i) {
    if (!autoCache.has(i)) autoCache.set(i, await inkBox(await st.doc.getPage(i + 1)));
    return autoCache.get(i);
  }

  // ---------- the box on the preview ----------

  const box = h('div', { class: 'ov-sel cr-box' }, ...EDGES.map((e) => h('span', { class: `cr-h cr-${e}`, dataset: { edge: e } })));
  const sizeTag = h('span', { class: 'ov-tag' });
  const inputs = { t: null, r: null, b: null, l: null };

  const rect = (m = S.m) => (view ? { x: m.l, y: m.t, w: view.W - m.l - m.r, h: view.H - m.t - m.b } : null);

  function drawBox() {
    if (!view) return;
    const r = rect();
    Object.assign(box.style, { left: `${r.x * view.s}px`, top: `${r.y * view.s}px`, width: `${r.w * view.s}px`, height: `${r.h * view.s}px` });
    const none = S.m.t < 0.5 && S.m.r < 0.5 && S.m.b < 0.5 && S.m.l < 0.5;
    box.classList.toggle('whole', none);
    box.classList.toggle('locked', S.mode === 'auto');
    sizeTag.textContent = none ? 'Not cropped' : `${Math.round(r.w * MM)} × ${Math.round(r.h * MM)} mm`;
    for (const k of Object.keys(inputs)) if (inputs[k] && document.activeElement !== inputs[k]) inputs[k].value = (S.m[k] * MM).toFixed(1).replace(/\.0$/, '');
  }

  // Keeps margins valid for the page on show.
  function fixMargins() {
    if (!view) return;
    const m = S.m;
    for (const k of ['t', 'r', 'b', 'l']) m[k] = clamp(m[k], 0, (k === 't' || k === 'b' ? view.H : view.W) - MIN);
    if (view.W - m.l - m.r < MIN) m.r = Math.max(0, view.W - m.l - MIN);
    if (view.H - m.t - m.b < MIN) m.b = Math.max(0, view.H - m.t - MIN);
  }

  function wire(wrap) {
    onDrag(
      wrap,
      (e) => {
        if (!view || S.mode === 'auto') return null;
        const rr = wrap.getBoundingClientRect();
        const x = (e.clientX - rr.left) / view.s;
        const y = (e.clientY - rr.top) / view.s;
        const r = rect();
        const edge = e.target.closest('.cr-h')?.dataset.edge;
        if (edge) return { mode: 'edge', edge };
        if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h && !box.classList.contains('whole')) return { mode: 'move', dx: x - r.x, dy: y - r.y, r };
        return { mode: 'new', ax: clamp(x, 0, view.W), ay: clamp(y, 0, view.H), prev: { ...S.m } };
      },
      (e, d) => {
        const rr = wrap.getBoundingClientRect();
        const x = clamp((e.clientX - rr.left) / view.s, 0, view.W);
        const y = clamp((e.clientY - rr.top) / view.s, 0, view.H);
        const m = S.m;
        if (d.mode === 'edge') {
          if (d.edge.includes('n')) m.t = clamp(y, 0, view.H - m.b - MIN);
          if (d.edge.includes('s')) m.b = clamp(view.H - y, 0, view.H - m.t - MIN);
          if (d.edge.includes('w')) m.l = clamp(x, 0, view.W - m.r - MIN);
          if (d.edge.includes('e')) m.r = clamp(view.W - x, 0, view.W - m.l - MIN);
        } else if (d.mode === 'move') {
          const nx = clamp(x - d.dx, 0, view.W - d.r.w);
          const ny = clamp(y - d.dy, 0, view.H - d.r.h);
          Object.assign(m, { l: nx, t: ny, r: view.W - nx - d.r.w, b: view.H - ny - d.r.h });
        } else {
          Object.assign(m, { l: Math.min(d.ax, x), t: Math.min(d.ay, y), r: view.W - Math.max(d.ax, x), b: view.H - Math.max(d.ay, y) });
        }
        drawBox();
      },
      (e, d) => {
        if (d.mode === 'new' && (view.W - S.m.l - S.m.r < MIN || view.H - S.m.t - S.m.b < MIN)) S.m = d.prev; // a click, not a drag
        fixMargins();
        drawBox();
      },
    );
  }

  async function trimThisPage() {
    const ink = await inkFor(S.page - 1);
    if (!ink) return toast('This page is blank, so there is nothing to trim to.', 'warn');
    S.m = marginsFromInk(ink, S.pad);
    fixMargins();
    drawBox();
  }

  // ---------- pages ----------

  function targetIndices() {
    const n = st.total;
    if (S.target === 'all') return Array.from({ length: n }, (_, i) => i);
    if (S.target === 'this') return [S.page - 1];
    if (!S.custom.trim()) throw new UserFacingError('Type the pages, like 1-3, 5, or click them below.');
    return [...new Set(rangesToIndices(parseRanges(S.custom, n)))].sort((a, b) => a - b);
  }

  function pagesSection() {
    const summary = h('div', { class: 'summary' });
    const input = h('input', { class: 'input', value: S.custom, placeholder: `e.g. 1-3, 5 (1-${st.total})` });
    const grid = h('div', { class: 'page-grid small ov-grid' });
    const cards = [];
    const refresh = () => {
      try {
        const list = targetIndices();
        const n = list.length;
        const which = n === st.total ? (n === 1 ? 'The page' : `All ${n} pages`) : `${n} of ${st.total} pages`;
        const verb = n === 1 ? 'is' : 'are';
        const rest = n === st.total ? '' : ' The other pages stay as they are.';
        summary.textContent = `${which} ${verb} cropped${S.mode === 'auto' ? ', each to its own content' : ''}.${rest}`;
        summary.classList.remove('bad');
        const set = new Set(list);
        cards.forEach((c, i) => c.classList.toggle('selected', set.has(i)));
      } catch (e) {
        summary.textContent = e.message;
        summary.classList.add('bad');
        cards.forEach((c) => c.classList.remove('selected'));
      }
    };
    input.addEventListener('input', () => {
      S.custom = input.value;
      refresh();
    });
    if (S.target === 'custom') {
      for (let i = 0; i < st.total; i++) {
        const t = h('div', { class: 'page-thumb-inner' }, h('div', { class: 'thumb-loading' }));
        const c = h('div', { class: 'page-card', tabindex: 0 }, h('div', { class: 'page-thumb' }, t), h('span', { class: 'page-check' }, icon('check', 14)), h('div', { class: 'page-label' }, String(i + 1)));
        const toggle = () => {
          let cur = [];
          try {
            cur = S.custom.trim() ? rangesToIndices(parseRanges(S.custom, st.total)) : [];
          } catch {
            cur = [];
          }
          const set = new Set(cur);
          set.has(i) ? set.delete(i) : set.add(i);
          S.custom = indicesToRanges([...set]);
          input.value = S.custom;
          refresh();
        };
        c.addEventListener('click', toggle);
        c.addEventListener('keydown', (e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), toggle()));
        thumbs.watch(t, () => st.doc.getPage(i + 1));
        cards.push(c);
        grid.append(c);
      }
    }
    const el = h(
      'div',
      { class: 'stack' },
      field(
        'Crop these pages',
        segmented(
          [
            { value: 'all', label: 'Every page' },
            { value: 'this', label: `Only page ${S.page}` },
            { value: 'custom', label: 'Choose pages' },
          ],
          S.target,
          (v) => {
            S.target = v;
            if (v === 'custom' && !S.custom) S.custom = String(S.page);
            render();
          },
        ),
      ),
      S.target === 'custom' ? field('Pages', input, 'Type pages and ranges, or click the pages below.') : null,
      summary,
    );
    refresh();
    return { el, grid: S.target === 'custom' ? grid : null };
  }

  // ---------- render ----------

  function render() {
    if (!alive) return;
    if (!st) {
      body.replaceChildren(fileDrop({ onFiles: open }));
      return;
    }
    view = null;
    const wrap = h('div', { class: 'ov-page cr-page' }, h('div', { class: 'thumb-loading ov-loading' }));
    wire(wrap);

    const marginInputs = ['t', 'b', 'l', 'r'].map((k) => {
      const inp = h('input', { class: 'input input-num', type: 'number', min: 0, step: 1, value: (S.m[k] * MM).toFixed(1).replace(/\.0$/, ''), disabled: S.mode === 'auto' });
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        if (!Number.isFinite(v) || v < 0) return;
        S.m[k] = v / MM;
        fixMargins();
        drawBox();
      });
      inp.addEventListener('change', () => drawBox());
      inputs[k] = inp;
      return field({ t: 'Top', b: 'Bottom', l: 'Left', r: 'Right' }[k], inp);
    });

    const pad = h('input', { class: 'input input-num', type: 'number', min: 0, max: 50, step: 1, value: Math.round(S.pad * MM) });
    pad.addEventListener('input', async () => {
      S.pad = Math.max(0, Number(pad.value) || 0) / MM;
      if (S.mode === 'auto') await showAuto();
    });

    const strip = h('input', { type: 'checkbox', checked: S.strip });
    strip.addEventListener('change', () => (S.strip = strip.checked));

    const pages = pagesSection();
    body.replaceChildren(
      h(
        'div',
        { class: 'split-layout cr-layout' },
        h(
          'div',
          { class: 'panel' },
          h('div', { class: 'panel-row' }, h('strong', { class: 'ellipsis' }, st.file), h('span', { class: 'muted' }, `${st.total} page${st.total === 1 ? '' : 's'}`), h('div', { class: 'spacer' }), button('Change file', { variant: 'ghost', size: 'sm', onClick: () => { closePdf(st.doc); st = null; render(); } })),
          field(
            'How to crop',
            segmented(
              [
                { value: 'box', label: 'Same box on every page' },
                { value: 'auto', label: 'Trim white edges of each page' },
              ],
              S.mode,
              (v) => {
                S.mode = v;
                render();
              },
            ),
          ),
          S.mode === 'box'
            ? h('div', { class: 'stack' }, h('div', { class: 'option-row' }, ...marginInputs), h('p', { class: 'field-hint cr-hint' }, 'Margins to cut off, in millimetres. Or drag the box on the page.'))
            : h('div', { class: 'stack' }, field('Space to keep around the content (mm)', pad), h('p', { class: 'field-hint cr-hint' }, 'Each page is cut to its own text and pictures, so pages with different layouts all come out tight.')),
          pages.el,
          h('label', { class: 'check ov-check' }, strip, h('span', null, 'Remove the text that is cut off', h('span', { class: 'field-hint ov-block' }, 'Without this, the cut-off text is only hidden and can still be searched and copied. Pictures and drawings that are cut off stay hidden inside the file either way.'))),
          h('div', { class: 'panel-row end' }, button('Crop PDF', { icon: 'crop', variant: 'primary', onClick: apply })),
        ),
        h(
          'div',
          { class: 'ov-stage cr-stage' },
          h('div', { class: 'ov-stage-head' }, sizeTag, pager('crop', st.total, () => S.page, (n) => { S.page = n; render(); })),
          S.mode === 'box'
            ? h('div', { class: 'ov-stage-sub' }, button('Trim white edges', { size: 'sm', variant: 'ghost', title: 'Fit the box to the content of this page', onClick: trimThisPage }), button('Reset', { size: 'sm', variant: 'ghost', onClick: () => { S.m = { t: 0, r: 0, b: 0, l: 0 }; drawBox(); } }))
            : null,
          h('div', { class: 'ov-stage-body' }, wrap),
          h('p', { class: 'field-hint' }, S.mode === 'box' ? 'Drag the handles to move an edge, drag inside to move the box, or draw a new box.' : 'This shows where this page will be cut. Use the arrows to check other pages.'),
        ),
      ),
      pages.grid,
    );
    load(wrap);
  }

  async function showAuto() {
    const ink = await inkFor(S.page - 1);
    S.m = ink ? marginsFromInk(ink, S.pad) : { t: 0, r: 0, b: 0, l: 0 };
    fixMargins();
    drawBox();
    if (!ink) sizeTag.textContent = 'Blank page: left as it is';
  }

  async function load(wrap) {
    const tk = ++token;
    try {
      const page = await st.doc.getPage(S.page);
      const canvas = await renderPage(page, { maxWidth: 520, maxHeight: 640 });
      if (tk !== token || !alive) return;
      const vp = page.getViewport({ scale: 1 });
      view = { W: vp.width, H: vp.height, s: parseFloat(canvas.style.width) / vp.width };
      wrap.replaceChildren(canvas, box);
      if (S.mode === 'auto') await showAuto();
      else {
        fixMargins();
        drawBox();
      }
    } catch (err) {
      if (tk === token) showError(err);
    }
  }

  // ---------- write ----------

  async function apply() {
    let targets;
    try {
      targets = targetIndices();
    } catch (err) {
      return showError(err);
    }
    if (S.mode === 'box' && S.m.t < 0.5 && S.m.r < 0.5 && S.m.b < 0.5 && S.m.l < 0.5) return toast('Draw the crop box first, or type the margins.', 'warn');
    const b = busy('Cropping…');
    await tick();
    try {
      const doc = await openPdfLib(st.bytes, st.file);
      const pages = doc.getPages();
      let done = 0;
      let hiddenLeft = false;
      const skipped = [];
      for (let n = 0; n < targets.length; n++) {
        const i = targets[n];
        if (n % 5 === 0) {
          b.update(`Page ${i + 1} of ${st.total}…`, n / targets.length);
          await tick();
        }
        const pj = await st.doc.getPage(i + 1);
        const vp = pj.getViewport({ scale: 1 });
        let m = S.m;
        if (S.mode === 'auto') {
          const ink = await inkFor(i);
          if (!ink) {
            skipped.push(i);
            continue;
          }
          m = marginsFromInk(ink, S.pad);
        }
        const x0 = m.l;
        const y0 = m.t;
        const x1 = vp.width - m.r;
        const y1 = vp.height - m.b;
        if (x1 - x0 < MIN || y1 - y0 < MIN) {
          skipped.push(i);
          continue;
        }
        const [ax, ay] = vp.convertToPdfPoint(x0, y0);
        const [bx, by] = vp.convertToPdfPoint(x1, y1);
        const left = Math.min(ax, bx);
        const bottom = Math.min(ay, by);
        const w = Math.abs(bx - ax);
        const hh = Math.abs(by - ay);
        const page = pages[i];
        page.setMediaBox(left, bottom, w, hh);
        page.setCropBox(left, bottom, w, hh);
        page.setTrimBox(left, bottom, w, hh);
        page.setBleedBox(left, bottom, w, hh);
        page.setArtBox(left, bottom, w, hh);
        if (S.strip) {
          try {
            const r = removeTextFromPage(doc, page, [], { outside: { left, bottom, right: left + w, top: bottom + hh } });
            if (r?.unsupported || hasFormXObject(page)) hiddenLeft = true;
          } catch (err) {
            console.warn('could not remove cut-off text on page', i + 1, err);
            hiddenLeft = true;
          }
        }
        done++;
      }
      if (!done) throw new UserFacingError(S.mode === 'auto' ? 'The chosen pages are blank, so there was nothing to crop.' : 'The crop box is too small for the chosen pages.');
      b.update('Saving…', 1);
      download(await savePdf(doc), `${st.name}-cropped.pdf`);
      let msg = `Cropped ${done} page${done === 1 ? '' : 's'}. Your PDF is downloading.`;
      if (skipped.length) msg += ` ${skipped.length === 1 ? 'Page' : 'Pages'} ${indicesToRanges(skipped)} ${skipped.length === 1 ? 'was' : 'were'} left as ${skipped.length === 1 ? 'it was' : 'they were'} (${S.mode === 'auto' ? 'blank' : 'too small for the box'}).`;
      toast(msg, 'success', 6000);
      if (hiddenLeft) toast('Some cut-off text could not be taken out of the file. It is hidden, but someone could still copy it out.', 'warn', 9000);
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  render();
  if (files?.length) open(files);
  return () => {
    alive = false;
    thumbs.destroy();
    if (st) closePdf(st.doc);
  };
}
