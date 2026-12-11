import { h, button, fileDrop, toolShell, readBytes, busy, tick, download, baseName, segmented, field, toast } from '../ui.js';
import { openPdfjs, renderPageToPixels, canvasToBytes, parseRanges, rangesToIndices, showError, closePdf } from '../pdf.js';
import { zipSync } from 'fflate';

export function mount(holder, { tool, files }) {
  const { root, body } = toolShell({ title: 'PDF to images', lead: 'Save pages as JPG or PNG images. Several pages download as a ZIP.', iconName: tool.icon, tint: tool.tint });
  holder.append(root);
  let state = null;
  let format = 'jpg';
  let dpi = 150;

  async function open(list) {
    try {
      const f = list[0];
      const bytes = await readBytes(f);
      const doc = await openPdfjs(bytes, f.name);
      state = { name: baseName(f.name), doc };
      render();
    } catch (err) {
      showError(err);
    }
  }

  async function run(rangeText) {
    const b = busy('Rendering pages…');
    await tick();
    try {
      const total = state.doc.numPages;
      const idx = rangeText.trim() ? rangesToIndices(parseRanges(rangeText, total)) : [...Array(total).keys()];
      const pad = String(total).length;
      const outputs = [];
      for (let k = 0; k < idx.length; k++) {
        b.update(`Page ${idx[k] + 1} (${k + 1} of ${idx.length})…`, k / idx.length);
        const page = await state.doc.getPage(idx[k] + 1);
        const canvas = await renderPageToPixels(page, dpi / 72);
        const bytes = await canvasToBytes(canvas, format === 'png' ? 'image/png' : 'image/jpeg', 0.9);
        canvas.width = canvas.height = 0;
        outputs.push({ name: `${state.name}-page-${String(idx[k] + 1).padStart(pad, '0')}.${format}`, bytes });
      }
      if (outputs.length === 1) download(outputs[0].bytes, outputs[0].name, format === 'png' ? 'image/png' : 'image/jpeg');
      else {
        b.update('Zipping…', 1);
        download(zipSync(Object.fromEntries(outputs.map((o) => [o.name, o.bytes])), { level: 0 }), `${state.name}-images.zip`, 'application/zip');
      }
      toast(`Saved ${outputs.length} image${outputs.length === 1 ? '' : 's'}.`, 'success');
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  function render() {
    if (!state) {
      body.replaceChildren(fileDrop({ onFiles: open }));
      return;
    }
    const range = h('input', { class: 'input', placeholder: `All pages (1-${state.doc.numPages})` });
    body.replaceChildren(
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-row' }, h('strong', null, `${state.name}.pdf`), h('span', { class: 'muted' }, `${state.doc.numPages} pages`), h('div', { class: 'spacer' }), button('Choose another file', { variant: 'ghost', size: 'sm', onClick: () => { closePdf(state.doc); state = null; render(); } })),
        field('Format', segmented([{ value: 'jpg', label: 'JPG' }, { value: 'png', label: 'PNG' }], format, (v) => (format = v)), 'JPG files are smaller; PNG is sharper for text and line art.'),
        field('Quality', segmented([{ value: 72, label: 'Screen · 72 DPI' }, { value: 150, label: 'Standard · 150 DPI' }, { value: 300, label: 'Print · 300 DPI' }], dpi, (v) => (dpi = v))),
        field('Pages', range, 'Leave empty for every page, or enter ranges like 1-3, 6.'),
        h('div', { class: 'panel-row end' }, button('Convert to images', { icon: 'image', variant: 'primary', onClick: () => run(range.value) })),
      ),
    );
  }

  render();
  if (files?.length) open(files);
  return () => closePdf(state?.doc);
}
