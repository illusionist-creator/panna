// Overlay: take a part of a page from one PDF and lay it over (or under) pages of another.
// The part is copied as vector PDF content (a form XObject), so text stays sharp and keeps its font.
import { h, icon, button, fileDrop, toolShell, readBytes, busy, tick, download, baseName, toast, field, segmented, isPdf } from '../ui.js';
import { pdfjsLib, openPdfjs, openPdfLib, savePdf, renderPage, showError, closePdf, parseRanges, rangesToIndices, UserFacingError } from '../pdf.js';
import { lazyThumbs } from './thumbs.js';
import { removeTextFromPage } from '../editor/redact.js';
import { clamp, indicesToRanges, onDrag, hasFormXObject, pager } from './pagekit.js';
import { pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject, setGraphicsState, PDFContentStream, PDFArray } from 'pdf-lib';

// The preview part is cut from a sharper render of the source page, without annotations
// (form fields and comments are not part of the page content, so they are not copied).
async function renderHi(page) {
  const vp1 = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 2400 / Math.max(vp1.width, vp1.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(vp.width));
  canvas.height = Math.max(1, Math.round(vp.height));
  await page.render({ canvas, viewport: vp, annotationMode: pdfjsLib.AnnotationMode.DISABLE }).promise;
  return { canvas, scale };
}
const MIN = 6; // smallest selection, in points

// Affine matrices as [a b c d e f]; mul(A, B) = apply A, then B.
const mul = (A, B) => [
  A[0] * B[0] + A[1] * B[2],
  A[0] * B[1] + A[1] * B[3],
  A[2] * B[0] + A[3] * B[2],
  A[2] * B[1] + A[3] * B[3],
  A[4] * B[0] + A[5] * B[2] + B[4],
  A[4] * B[1] + A[5] * B[3] + B[5],
];
function inv([a, b, c, d, e, f]) {
  const k = a * d - b * c;
  return [d / k, -b / k, -c / k, a / k, (c * f - d * e) / k, (b * e - a * f) / k];
}


export function mount(holder, { tool, files }) {
  const { root, body } = toolShell({
    title: tool.name,
    lead: 'Copy part of a page from one PDF onto pages of another: a letterhead, logo, stamp, signature or a whole page.',
    iconName: tool.icon,
    tint: tool.tint,
  });
  holder.append(root);

  // base: the PDF that gets the overlay. src: the PDF the part is copied from (may be the same object).
  const S = {
    base: null,
    src: null,
    srcPage: 1,
    basePage: 1,
    sel: null, // part of the source page, in points of the page as shown (y down)
    place: null, // where it goes on the main page, same units
    moved: false, // user placed it by hand, so stop following the selection's spot
    target: 'all',
    custom: '',
    pick: 'one',
    layer: 'top',
    clearWhite: false,
    opacity: 1,
  };
  const thumbs = lazyThumbs({ maxWidth: 110, maxHeight: 140 });
  let alive = true;

  async function openFile(f) {
    const bytes = await readBytes(f);
    const doc = await openPdfjs(bytes, f.name);
    return { name: baseName(f.name), file: f.name, bytes, doc, total: doc.numPages };
  }

  function closeSlot(kind) {
    const it = S[kind];
    if (!it) return;
    const other = kind === 'base' ? S.src : S.base;
    if (other !== it) closePdf(it.doc);
    S[kind] = null;
  }

  async function choose(kind, list) {
    const pdfs = list.filter(isPdf);
    if (!pdfs.length) return toast('Choose a PDF file.', 'warn');
    try {
      closeSlot(kind);
      S[kind] = await openFile(pdfs[0]);
      if (kind === 'base' && pdfs[1] && !S.src) S.src = await openFile(pdfs[1]);
      resetWork();
      render();
    } catch (err) {
      showError(err);
    }
  }

  function resetWork() {
    S.srcPage = 1;
    S.basePage = 1;
    S.sel = null;
    S.place = null;
    S.moved = false;
    S.custom = '';
    if (S.target === 'custom') S.target = 'all';
    // Forget the last files' pages so nothing stale shows while the new ones render.
    view.src = null;
    view.base = null;
    srcHi = null;
    part.hidden = true;
    selSize.textContent = '';
    sizeTag.textContent = '';
  }

  // ---------- step 1: files ----------

  function slot(kind) {
    const it = S[kind];
    const isBase = kind === 'base';
    const head = h(
      'div',
      { class: 'ov-slot-head' },
      h('span', { class: 'ov-step' }, isBase ? '1' : '2'),
      h('div', null, h('strong', null, isBase ? 'Main PDF' : 'Copy from'), h('div', { class: 'muted small' }, isBase ? 'The part is added to the pages of this PDF.' : 'You pick the part from a page of this PDF.')),
    );
    if (it) {
      const thumb = h('div', { class: 'file-thumb ov-thumb' }, h('div', { class: 'thumb-loading' }));
      it.doc.getPage(1).then((p) => renderPage(p, { maxWidth: 72, maxHeight: 92 })).then((c) => thumb.replaceChildren(c)).catch(() => {});
      const same = !isBase && S.src === S.base;
      return h(
        'div',
        { class: 'ov-slot' },
        head,
        h(
          'div',
          { class: 'ov-file' },
          thumb,
          h('div', { class: 'ov-file-info' }, h('div', { class: 'file-name', title: it.file }, it.file), h('div', { class: 'file-meta' }, `${it.total} page${it.total === 1 ? '' : 's'}${same ? ' · same as the main PDF' : ''}`)),
          button('Change', { variant: 'ghost', size: 'sm', onClick: () => { closeSlot(kind); resetWork(); render(); } }),
        ),
      );
    }
    return h(
      'div',
      { class: 'ov-slot' },
      head,
      fileDrop({
        compact: true,
        multiple: isBase,
        title: isBase ? 'Choose the main PDF' : 'Choose the PDF to copy from',
        hint: isBase ? 'or drop it here. Drop two PDFs to fill both.' : 'or drop it here',
        onFiles: (l) => choose(kind, l),
      }),
      !isBase && S.base
        ? button('Copy from the main PDF itself', { variant: 'ghost', size: 'sm', onClick: () => { S.src = S.base; resetWork(); render(); } })
        : null,
    );
  }

  // ---------- step 2: pick, place, choose pages ----------

  // Live view of one side: {wrap, page (pdf.js), vp, s (css px per point), W, H}
  const view = { src: null, base: null };
  let srcHi = null; // {canvas, scale}: sharper render of the shown source page
  let renderToken = { src: 0, base: 0 };


  function setSrcPage(n) {
    S.srcPage = n;
    if (S.pick === 'match' && n <= S.base.total) S.basePage = n;
    render();
  }
  function setBasePage(n) {
    S.basePage = n;
    if (S.pick === 'match' && n <= S.src.total) S.srcPage = n;
    render();
  }

  // The source page the preview should cut from, given the main page on show.
  const previewSrcMissing = () => S.pick === 'match' && S.basePage > S.src.total;

  function wholePage(v) {
    return { x: 0, y: 0, w: v.W, h: v.H };
  }
  const isWhole = (sel, v) => sel.x <= 0.5 && sel.y <= 0.5 && sel.w >= v.W - 1 && sel.h >= v.H - 1;

  // Keeps the placed part inside the main page, shrinking it if it is bigger.
  function fitPlace() {
    const v = view.base;
    if (!v || !S.place) return;
    const p = S.place;
    const f = Math.min(1, v.W / p.w, v.H / p.h);
    p.w *= f;
    p.h *= f;
    p.x = clamp(p.x, 0, v.W - p.w);
    p.y = clamp(p.y, 0, v.H - p.h);
  }

  // Called when the selection changes: follow its spot until the user moves the part themselves.
  function selChanged(prevSel) {
    if (!S.place || !S.moved || !prevSel) {
      S.place = { ...S.sel };
    } else {
      const k = S.place.w / prevSel.w;
      S.place = { x: S.place.x, y: S.place.y, w: S.sel.w * k, h: S.sel.h * k };
    }
    fitPlace();
    drawPart();
  }

  // ---------- source side ----------

  const selBox = h('div', { class: 'ov-sel' }, h('span', { class: 'ov-handle', title: 'Drag to resize' }));
  const selSize = h('span', { class: 'ov-tag' });

  function drawSel() {
    const v = view.src;
    if (!v || !S.sel) return;
    const { x, y, w, h: hh } = S.sel;
    Object.assign(selBox.style, { left: `${x * v.s}px`, top: `${y * v.s}px`, width: `${w * v.s}px`, height: `${hh * v.s}px` });
    const whole = isWhole(S.sel, v);
    selBox.classList.toggle('whole', whole);
    selSize.textContent = whole ? 'Whole page' : `${Math.round(w)} × ${Math.round(hh)} pt`;
  }

  function wireSource(wrap) {
    onDrag(
      wrap,
      (e) => {
        const v = view.src;
        if (!v) return null;
        const r = wrap.getBoundingClientRect();
        const x = (e.clientX - r.left) / v.s;
        const y = (e.clientY - r.top) / v.s;
        const prev = { ...S.sel };
        if (e.target.closest('.ov-handle')) return { mode: 'resize', prev };
        const inside = x >= S.sel.x && x <= S.sel.x + S.sel.w && y >= S.sel.y && y <= S.sel.y + S.sel.h;
        if (inside && !isWhole(S.sel, v)) return { mode: 'move', dx: x - S.sel.x, dy: y - S.sel.y, prev };
        return { mode: 'new', ax: clamp(x, 0, v.W), ay: clamp(y, 0, v.H), prev };
      },
      (e, st) => {
        const v = view.src;
        const r = wrap.getBoundingClientRect();
        const x = clamp((e.clientX - r.left) / v.s, 0, v.W);
        const y = clamp((e.clientY - r.top) / v.s, 0, v.H);
        if (st.mode === 'move') {
          S.sel.x = clamp(x - st.dx, 0, v.W - S.sel.w);
          S.sel.y = clamp(y - st.dy, 0, v.H - S.sel.h);
        } else if (st.mode === 'resize') {
          S.sel.w = clamp(x - S.sel.x, MIN, v.W - S.sel.x);
          S.sel.h = clamp(y - S.sel.y, MIN, v.H - S.sel.y);
        } else {
          S.sel = { x: Math.min(st.ax, x), y: Math.min(st.ay, y), w: Math.abs(x - st.ax), h: Math.abs(y - st.ay) };
        }
        drawSel();
        if (S.sel.w >= MIN && S.sel.h >= MIN) selChanged(st.prev), (st.prev = { ...S.sel });
      },
      (e, st) => {
        if (S.sel.w < MIN || S.sel.h < MIN) {
          // A click without a drag: keep what was there.
          S.sel = st.prev;
          drawSel();
        }
      },
    );
  }

  // ---------- main (base) side ----------

  const partCanvas = h('canvas');
  const part = h('div', { class: 'ov-part' }, partCanvas, h('span', { class: 'ov-handle', title: 'Drag to resize' }));
  const missingNote = h('div', { class: 'ov-missing', hidden: true });

  function drawPart(redraw = true) {
    const v = view.base;
    if (!v || !S.place) {
      part.hidden = true;
      return;
    }
    const missing = previewSrcMissing();
    part.hidden = missing;
    missingNote.hidden = !missing;
    if (missing) {
      missingNote.textContent = `${S.src.file} has no page ${S.basePage}, so this page is left as it is.`;
      return;
    }
    const { x, y, w, h: hh } = S.place;
    Object.assign(part.style, { left: `${x * v.s}px`, top: `${y * v.s}px`, width: `${w * v.s}px`, height: `${hh * v.s}px` });
    partCanvas.style.opacity = String(S.opacity);
    partCanvas.style.mixBlendMode = S.clearWhite || S.layer === 'behind' ? 'multiply' : 'normal';
    if (!redraw || !srcHi || !S.sel) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    partCanvas.width = Math.max(1, Math.round(w * v.s * dpr));
    partCanvas.height = Math.max(1, Math.round(hh * v.s * dpr));
    partCanvas.style.width = `${w * v.s}px`;
    partCanvas.style.height = `${hh * v.s}px`;
    const ctx = partCanvas.getContext('2d');
    const k = srcHi.scale;
    ctx.drawImage(srcHi.canvas, S.sel.x * k, S.sel.y * k, S.sel.w * k, S.sel.h * k, 0, 0, partCanvas.width, partCanvas.height);
  }

  function wireBase(wrap) {
    onDrag(
      wrap,
      (e) => {
        const v = view.base;
        if (!v || !S.place || !e.target.closest('.ov-part')) return null;
        const r = wrap.getBoundingClientRect();
        const x = (e.clientX - r.left) / v.s;
        const y = (e.clientY - r.top) / v.s;
        if (e.target.closest('.ov-handle')) return { mode: 'resize' };
        return { mode: 'move', dx: x - S.place.x, dy: y - S.place.y };
      },
      (e, st) => {
        const v = view.base;
        const r = wrap.getBoundingClientRect();
        const x = (e.clientX - r.left) / v.s;
        const y = (e.clientY - r.top) / v.s;
        const p = S.place;
        if (st.mode === 'move') {
          p.x = clamp(x - st.dx, 0, v.W - p.w);
          p.y = clamp(y - st.dy, 0, v.H - p.h);
          drawPart(false);
        } else {
          const aspect = S.sel.h / S.sel.w;
          let w = clamp(x - p.x, MIN, v.W - p.x);
          if (p.y + w * aspect > v.H) w = (v.H - p.y) / aspect;
          p.w = w;
          p.h = w * aspect;
          drawPart();
        }
        S.moved = true;
        sizeTag.textContent = scaleLabel();
      },
    );
  }

  const sizeTag = h('span', { class: 'ov-tag' });
  const scaleLabel = () => (S.sel && S.place ? `${Math.round((S.place.w / S.sel.w) * 100)}% size` : '');

  function placeAt(kind) {
    const v = view.base;
    if (!v || !S.sel) return;
    if (kind === 'same') S.place = { ...S.sel };
    else if (kind === 'actual') S.place = { x: S.place.x, y: S.place.y, w: S.sel.w, h: S.sel.h };
    else if (kind === 'centre') S.place = { ...S.place, x: (v.W - S.place.w) / 2, y: (v.H - S.place.h) / 2 };
    else if (kind === 'fit') {
      const f = Math.min(v.W / S.sel.w, v.H / S.sel.h);
      S.place = { w: S.sel.w * f, h: S.sel.h * f, x: (v.W - S.sel.w * f) / 2, y: (v.H - S.sel.h * f) / 2 };
    }
    S.moved = kind !== 'same';
    fitPlace();
    drawPart();
    sizeTag.textContent = scaleLabel();
  }

  // ---------- which pages ----------

  function targetIndices() {
    const n = S.base.total;
    if (S.target === 'all') return Array.from({ length: n }, (_, i) => i);
    if (S.target === 'this') return [S.basePage - 1];
    if (!S.custom.trim()) throw new UserFacingError('Type the pages, like 1-3, 5, or click them below.');
    return [...new Set(rangesToIndices(parseRanges(S.custom, n)))].sort((a, b) => a - b);
  }

  function pagesSection() {
    const summary = h('div', { class: 'summary' });
    const input = h('input', { class: 'input', value: S.custom, placeholder: `e.g. 1-3, 5 (1-${S.base.total})` });
    const grid = h('div', { class: 'page-grid small ov-grid' });
    const cards = [];

    const refresh = () => {
      try {
        const list = targetIndices();
        let text = `It goes on ${list.length === S.base.total ? `all ${list.length}` : `${list.length} of ${S.base.total}`} page${S.base.total === 1 ? '' : 's'}`;
        if (S.pick === 'match') {
          const skipped = list.filter((i) => i >= S.src.total).length;
          const tail = skipped === 1 ? '1 of them has no matching page in FILE and stays as it is.' : `${skipped} of them have no matching page in FILE and stay as they are.`;
          text += skipped ? `. ${tail.replace('FILE', S.src.file)}` : ', each with the part from its matching page.';
        } else text += `, taken from page ${S.srcPage} of ${S.src.file}.`;
        summary.textContent = text;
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
      for (let i = 0; i < S.base.total; i++) {
        const t = h('div', { class: 'page-thumb-inner' }, h('div', { class: 'thumb-loading' }));
        const c = h('div', { class: 'page-card', tabindex: 0 }, h('div', { class: 'page-thumb' }, t), h('span', { class: 'page-check' }, icon('check', 14)), h('div', { class: 'page-label' }, String(i + 1)));
        const toggle = () => {
          let cur = [];
          try {
            cur = S.custom.trim() ? rangesToIndices(parseRanges(S.custom, S.base.total)) : [];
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
        thumbs.watch(t, () => S.base.doc.getPage(i + 1));
        cards.push(c);
        grid.append(c);
      }
    }

    const el = h(
      'div',
      { class: 'stack' },
      field(
        `Put it on these pages of ${S.base.file}`,
        segmented(
          [
            { value: 'all', label: 'Every page' },
            { value: 'this', label: `Only page ${S.basePage}` },
            { value: 'custom', label: 'Choose pages' },
          ],
          S.target,
          (v) => {
            S.target = v;
            if (v === 'custom' && !S.custom) S.custom = String(S.basePage);
            render();
          },
        ),
      ),
      S.target === 'custom' ? field('Pages', input, 'Type pages and ranges, or click the pages below.') : null,
      S.src.total > 1
        ? field(
            `Take the part from`,
            segmented(
              [
                { value: 'one', label: `Page ${S.srcPage} of ${S.src.file}, for every page` },
                { value: 'match', label: 'The page with the same number (1 → 1, 2 → 2…)' },
              ],
              S.pick,
              (v) => {
                S.pick = v;
                if (v === 'match') S.srcPage = Math.min(S.basePage, S.src.total);
                render();
              },
            ),
          )
        : null,
      summary,
      S.target === 'custom' ? grid : null,
    );
    refresh();
    return el;
  }

  // ---------- render ----------

  function render() {
    if (!alive) return;
    if (!S.base || !S.src) {
      body.replaceChildren(h('div', { class: 'ov-files' }, slot('base'), slot('src')));
      return;
    }

    const srcWrap = h('div', { class: 'ov-page ov-src' }, h('div', { class: 'thumb-loading ov-loading' }));
    const baseWrap = h('div', { class: 'ov-page ov-base' }, h('div', { class: 'thumb-loading ov-loading' }));
    wireSource(srcWrap);
    wireBase(baseWrap);

    const opacity = h('input', { type: 'range', min: 10, max: 100, value: Math.round(S.opacity * 100) });
    const opacityVal = h('span', { class: 'muted' }, `${Math.round(S.opacity * 100)}%`);
    opacity.addEventListener('input', () => {
      S.opacity = Number(opacity.value) / 100;
      opacityVal.textContent = `${opacity.value}%`;
      drawPart(false);
    });
    const clearWhite = h('input', { type: 'checkbox', checked: S.clearWhite });
    clearWhite.addEventListener('change', () => {
      S.clearWhite = clearWhite.checked;
      drawPart(false);
    });

    const stages = h(
      'div',
      { class: 'ov-stages' },
      h(
        'section',
        { class: 'ov-stage' },
        h('div', { class: 'ov-stage-head' }, h('span', { class: 'ov-step' }, '1'), h('strong', null, 'Pick the part'), pager('src', S.src.total, () => S.srcPage, setSrcPage)),
        h('div', { class: 'ov-stage-sub' }, h('span', { class: 'ellipsis muted', title: S.src.file }, S.src.file), selSize, h('div', { class: 'spacer' }), button('Whole page', { size: 'sm', variant: 'ghost', onClick: () => { const prev = S.sel; S.sel = wholePage(view.src); drawSel(); selChanged(prev); sizeTag.textContent = scaleLabel(); } })),
        h('div', { class: 'ov-stage-body' }, srcWrap),
        h('p', { class: 'field-hint' }, 'Drag on the page to draw a box around the part you want. Drag the box to move it, or its corner to resize it.'),
      ),
      h(
        'section',
        { class: 'ov-stage' },
        h('div', { class: 'ov-stage-head' }, h('span', { class: 'ov-step' }, '2'), h('strong', null, 'Place it'), pager('base', S.base.total, () => S.basePage, setBasePage)),
        h(
          'div',
          { class: 'ov-stage-sub' },
          h('span', { class: 'ellipsis muted', title: S.base.file }, S.base.file),
          sizeTag,
          h('div', { class: 'spacer' }),
          button('Same spot', { size: 'sm', variant: 'ghost', title: 'Put it where it was on its own page, at its real size', onClick: () => placeAt('same') }),
          button('Centre', { size: 'sm', variant: 'ghost', onClick: () => placeAt('centre') }),
          button('Real size', { size: 'sm', variant: 'ghost', title: 'Back to 100% size', onClick: () => placeAt('actual') }),
          button('Fill page', { size: 'sm', variant: 'ghost', onClick: () => placeAt('fit') }),
        ),
        h('div', { class: 'ov-stage-body' }, baseWrap),
        h('p', { class: 'field-hint' }, 'Drag the part to move it. Drag its corner to make it bigger or smaller.'),
      ),
    );

    const options = h(
      'div',
      { class: 'panel ov-options' },
      pagesSection(),
      h(
        'div',
        { class: 'option-row' },
        field(
          'Layer',
          segmented(
            [
              { value: 'top', label: 'On top of the page' },
              { value: 'behind', label: 'Behind the page’s content' },
            ],
            S.layer,
            (v) => {
              S.layer = v;
              drawPart(false);
              layerHint.hidden = v !== 'behind';
            },
          ),
        ),
        field('Opacity', h('div', { class: 'panel-row' }, opacity, opacityVal)),
        h('label', { class: 'check ov-check' }, clearWhite, h('span', null, 'Make white see-through', h('span', { class: 'field-hint ov-block' }, 'Good for scanned stamps and signatures on white paper.'))),
      ),
      h('p', { class: 'note', hidden: S.layer !== 'behind' }, 'It only shows through where the page is see-through. Some PDFs paint a solid white background, which hides anything behind it. If it disappears, use “On top” with “Make white see-through”.'),
      h(
        'div',
        { class: 'panel-row end' },
        button('Change files', { variant: 'ghost', onClick: () => { closeSlot('src'); closeSlot('base'); resetWork(); render(); } }),
        button('Overlay and download', { icon: 'layers', variant: 'primary', onClick: apply }),
      ),
    );
    const layerHint = options.querySelector('.note');

    body.replaceChildren(stages, options);
    loadSource(srcWrap);
    loadBase(baseWrap);
  }

  async function loadSource(wrap) {
    const token = ++renderToken.src;
    try {
      const page = await S.src.doc.getPage(S.srcPage);
      const canvas = await renderPage(page, { maxWidth: 480, maxHeight: 620 });
      const hi = await renderHi(page);
      if (token !== renderToken.src || !alive) return;
      const vp = page.getViewport({ scale: 1 });
      const v = { page, vp, W: vp.width, H: vp.height, s: parseFloat(canvas.style.width) / vp.width };
      view.src = v;
      srcHi = hi;
      wrap.replaceChildren(canvas, selBox);
      const prev = S.sel;
      if (!S.sel || S.sel.x + S.sel.w > v.W + 0.5 || S.sel.y + S.sel.h > v.H + 0.5) S.sel = wholePage(v);
      drawSel();
      if (!prev) selChanged(null);
      else drawPart();
      sizeTag.textContent = scaleLabel();
    } catch (err) {
      if (token === renderToken.src) showError(err);
    }
  }

  async function loadBase(wrap) {
    const token = ++renderToken.base;
    try {
      const page = await S.base.doc.getPage(S.basePage);
      const canvas = await renderPage(page, { maxWidth: 480, maxHeight: 620 });
      if (token !== renderToken.base || !alive) return;
      const vp = page.getViewport({ scale: 1 });
      view.base = { page, vp, W: vp.width, H: vp.height, s: parseFloat(canvas.style.width) / vp.width };
      wrap.replaceChildren(canvas, part, missingNote);
      fitPlace();
      drawPart();
      sizeTag.textContent = scaleLabel();
    } catch (err) {
      if (token === renderToken.base) showError(err);
    }
  }

  // ---------- write the file ----------

  async function apply() {
    let targets;
    try {
      targets = targetIndices();
    } catch (err) {
      return showError(err);
    }
    if (!S.sel || !S.place || !view.src) return;
    const b = busy('Adding the part…');
    await tick();
    try {
      const out = await openPdfLib(S.base.bytes, S.base.file);
      // Always a separate copy, even for the same file, so a page never ends up drawing itself.
      const from = await openPdfLib(S.src.bytes, S.src.file);
      const k = S.place.w / S.sel.w;
      const V = [k, 0, 0, k, S.place.x - k * S.sel.x, S.place.y - k * S.sel.y];

      const embeds = new Map(); // source index -> {emb, M (user -> view)}
      let hiddenLeft = false;
      async function embedFor(si) {
        if (embeds.has(si)) return embeds.get(si);
        const pjs = await S.src.doc.getPage(si + 1);
        const vp = pjs.getViewport({ scale: 1 });
        const [x1, y1] = vp.convertToPdfPoint(S.sel.x, S.sel.y);
        const [x2, y2] = vp.convertToPdfPoint(S.sel.x + S.sel.w, S.sel.y + S.sel.h);
        const box = { left: Math.min(x1, x2), bottom: Math.min(y1, y2), right: Math.max(x1, x2), top: Math.max(y1, y2) };
        // Text outside the box would be hidden by clipping but still searchable and copyable,
        // so take it out of the copied page first.
        if (!isWhole(S.sel, { W: vp.width, H: vp.height })) {
          try {
            const fp = from.getPage(si);
            const r = removeTextFromPage(from, fp, [], { outside: box });
            if (r?.unsupported || hasFormXObject(fp)) hiddenLeft = true;
          } catch (err) {
            console.warn('could not strip text outside the part', err);
            hiddenLeft = true;
          }
        }
        const [emb] = await out.embedPages([from.getPage(si)], [box], [[1, 0, 0, 1, 0, 0]]);
        const e = { emb, M: vp.transform };
        embeds.set(si, e);
        return e;
      }

      let gsRef = null;
      if (S.opacity < 1 || S.clearWhite) {
        const gs = { Type: 'ExtGState' };
        if (S.opacity < 1) Object.assign(gs, { ca: S.opacity, CA: S.opacity });
        if (S.clearWhite) gs.BM = 'Multiply';
        gsRef = out.context.register(out.context.obj(gs));
      }

      const pages = out.getPages();
      let done = 0;
      const skipped = [];
      for (let n = 0; n < targets.length; n++) {
        const i = targets[n];
        if (n % 10 === 0) {
          b.update(`Page ${i + 1}…`, n / targets.length);
          await tick();
        }
        const si = S.pick === 'match' ? i : S.srcPage - 1;
        if (si >= S.src.total) {
          skipped.push(i + 1);
          continue;
        }
        const { emb, M: Ms } = await embedFor(si);
        const bp = await S.base.doc.getPage(i + 1);
        const Mb = bp.getViewport({ scale: 1 }).transform;
        const M = mul(mul(Ms, V), inv(Mb));
        const page = pages[i];
        const xo = page.node.newXObject('Ovl', emb.ref);
        const ops = [pushGraphicsState()];
        if (gsRef) ops.push(setGraphicsState(page.node.newExtGState('OvlGS', gsRef)));
        ops.push(concatTransformationMatrix(...M), drawObject(xo), popGraphicsState());
        if (S.layer === 'top') {
          page.pushOperators(...ops);
        } else {
          page.node.normalize(); // wraps the page's own content in q/Q, so ours starts from a clean state
          const ref = out.context.register(PDFContentStream.of(out.context.obj({}), ops));
          const contents = page.node.Contents();
          if (contents instanceof PDFArray) contents.insert(0, ref);
          else page.node.addContentStream(ref); // a blank page with no content of its own
        }
        done++;
      }
      if (!done) throw new UserFacingError(`None of the chosen pages has a matching page in ${S.src.file}.`);
      b.update('Saving…', 1);
      download(await savePdf(out), `${S.base.name}-overlay.pdf`);
      let msg = `Added to ${done} page${done === 1 ? '' : 's'}. Your PDF is downloading.`;
      if (skipped.length) msg += ` ${skipped.length === 1 ? 'Page' : 'Pages'} ${indicesToRanges(skipped.map((x) => x - 1))} had no matching page and ${skipped.length === 1 ? 'was' : 'were'} left as ${skipped.length === 1 ? 'it was' : 'they were'}.`;
      toast(msg, 'success', 6000);
      if (hiddenLeft) toast(`Some text outside your box on the ${S.src.file} page could not be taken out. It is hidden, but someone could still copy it out of the file.`, 'warn', 9000);
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  render();
  if (files?.length) choose('base', files);
  return () => {
    alive = false;
    thumbs.destroy();
    closeSlot('src');
    closeSlot('base');
  };
}
