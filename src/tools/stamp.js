// Shared shell for tools that draw the same thing on every page (watermark, page numbers):
// options on the left, live preview of page 1 on the right.
import { h, button, fileDrop, toolShell, readBytes, busy, tick, download, baseName, toast } from '../ui.js';
import { openPdfjs, openPdfLib, savePdf, renderPage, withDisplaySpace, showError, closePdf } from '../pdf.js';

export function stampTool(holder, { tool, files }, { lead, actionLabel, suffix, buildOptions, drawPreview, applyToDoc }) {
  const { root, body } = toolShell({ title: tool.name, lead, iconName: tool.icon, tint: tool.tint });
  holder.append(root);
  let state = null;

  async function open(list) {
    try {
      const f = list[0];
      const bytes = await readBytes(f);
      const doc = await openPdfjs(bytes, f.name);
      state = { name: baseName(f.name), bytes, doc, total: doc.numPages, page: 1 };
      render();
    } catch (err) {
      showError(err);
    }
  }

  async function apply(options) {
    const b = busy('Applying…');
    await tick();
    try {
      const doc = await openPdfLib(state.bytes, state.name);
      const ctx = await applyToDoc.prepare(doc, options);
      const pages = doc.getPages();
      pages.forEach((page, i) => {
        if (!applyToDoc.include(i, pages.length, options)) return;
        withDisplaySpace(page, ({ W, H }) => applyToDoc.draw(page, { W, H, i, total: pages.length }, options, ctx));
      });
      b.update('Saving…', 1);
      download(await savePdf(doc), `${state.name}-${suffix}.pdf`);
      toast('Done. Your PDF is downloading.', 'success');
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  async function render() {
    if (!state) {
      body.replaceChildren(fileDrop({ onFiles: open }));
      return;
    }
    const pageCanvas = h('div', { class: 'preview-page' });
    const overlay = h('canvas', { class: 'preview-overlay' });
    const stage = h('div', { class: 'preview-stage' }, pageCanvas, overlay);
    let geo = null;
    const repaint = () => {
      if (!geo) return;
      const ctx = overlay.getContext('2d');
      const dpr = Math.min(devicePixelRatio || 1, 2);
      overlay.width = geo.cssW * dpr;
      overlay.height = geo.cssH * dpr;
      overlay.style.width = `${geo.cssW}px`;
      overlay.style.height = `${geo.cssH}px`;
      ctx.setTransform(dpr * geo.s, 0, 0, dpr * geo.s, 0, 0);
      drawPreview(ctx, { W: geo.W, H: geo.H, i: state.page - 1, total: state.total }, controls.value());
    };
    const controls = buildOptions(state, repaint);
    const pager =
      state.total > 1
        ? h(
            'div',
            { class: 'pager' },
            button('', { icon: 'arrowLeft', size: 'sm', variant: 'ghost', title: 'Previous page', disabled: state.page === 1, onClick: () => { state.page--; render(); } }),
            h('span', null, `Page ${state.page} of ${state.total}`),
            button('', { icon: 'arrowLeft', size: 'sm', variant: 'ghost', title: 'Next page', disabled: state.page === state.total, onClick: () => { state.page++; render(); } }),
          )
        : null;
    pager?.lastChild.classList.add('flip');
    body.replaceChildren(
      h(
        'div',
        { class: 'split-layout' },
        h(
          'div',
          { class: 'panel' },
          h('div', { class: 'panel-row' }, h('strong', { class: 'ellipsis' }, `${state.name}.pdf`), h('span', { class: 'muted' }, `${state.total} pages`), h('div', { class: 'spacer' }), button('Change file', { variant: 'ghost', size: 'sm', onClick: () => { closePdf(state.doc); state = null; render(); } })),
          controls.el,
          h('div', { class: 'panel-row end' }, button(actionLabel, { icon: tool.icon, variant: 'primary', onClick: () => apply(controls.value()) })),
        ),
        h('div', { class: 'preview' }, stage, pager),
      ),
    );
    const page = await state.doc.getPage(state.page);
    const canvas = await renderPage(page, { maxWidth: 380, maxHeight: 520 });
    pageCanvas.replaceChildren(canvas);
    const vp = page.getViewport({ scale: 1 });
    const cssW = parseFloat(canvas.style.width);
    geo = { W: vp.width, H: vp.height, cssW, cssH: parseFloat(canvas.style.height), s: cssW / vp.width };
    repaint();
  }

  render();
  if (files?.length) open(files);
  return () => closePdf(state?.doc);
}

// Rotates (dx, dy) by angle (degrees, counter-clockwise).
export function rot(dx, dy, deg) {
  const t = (deg * Math.PI) / 180;
  return [dx * Math.cos(t) - dy * Math.sin(t), dx * Math.sin(t) + dy * Math.cos(t)];
}
