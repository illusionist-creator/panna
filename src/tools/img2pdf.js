import { h, icon, button, fileDrop, toolShell, isImage, busy, tick, download, segmented, field, sortable, moveKey, pickFiles, toast, formatBytes } from '../ui.js';
import { savePdf, imageForPdf, showError } from '../pdf.js';
import { PDFDocument } from 'pdf-lib';

const SIZES = { fit: null, a4: [595.28, 841.89], letter: [612, 792] };
const MARGINS = { none: 0, small: 18, large: 42 };

export function mount(holder, { tool, files }) {
  const { root, body } = toolShell({ title: 'Images to PDF', lead: 'Each image becomes a page. Drag to reorder.', iconName: tool.icon, tint: tool.tint });
  holder.append(root);
  let items = []; // {key, file, url}
  let seq = 0;
  const opts = { size: 'a4', orient: 'auto', margin: 'small' };
  const list = h('div', { class: 'file-grid' });
  sortable(list, (a, b, after) => {
    moveKey(items, (x) => x.key, a, b, after);
    render();
  });

  function add(fileList) {
    const imgs = fileList.filter(isImage);
    if (imgs.length < fileList.length) toast('Some files were skipped because they are not images.', 'warn');
    for (const f of imgs) items.push({ key: String(++seq), file: f, url: URL.createObjectURL(f) });
    render();
  }

  async function run() {
    const b = busy('Making your PDF…');
    await tick();
    try {
      const doc = await PDFDocument.create();
      for (let i = 0; i < items.length; i++) {
        b.update(`Adding image ${i + 1} of ${items.length}…`, i / items.length);
        const img = await imageForPdf(items[i].file);
        const embedded = img.kind === 'png' ? await doc.embedPng(img.bytes) : await doc.embedJpg(img.bytes);
        const m = MARGINS[opts.margin];
        let pw, ph;
        if (!SIZES[opts.size]) {
          pw = img.width * 0.75 + m * 2; // 96 px per inch -> 72 pt per inch
          ph = img.height * 0.75 + m * 2;
        } else {
          [pw, ph] = SIZES[opts.size];
          const landscape = opts.orient === 'landscape' || (opts.orient === 'auto' && img.width > img.height);
          if (landscape) [pw, ph] = [ph, pw];
        }
        const s = Math.min((pw - m * 2) / img.width, (ph - m * 2) / img.height);
        const w = img.width * s;
        const hh = img.height * s;
        doc.addPage([pw, ph]).drawImage(embedded, { x: (pw - w) / 2, y: (ph - hh) / 2, width: w, height: hh });
      }
      b.update('Saving…', 1);
      const bytes = await savePdf(doc);
      download(bytes, items.length === 1 ? `${items[0].file.name.replace(/\.[^.]+$/, '')}.pdf` : 'images.pdf');
      toast(`Created a ${items.length}-page PDF (${formatBytes(bytes.length)}).`, 'success');
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  function render() {
    if (!items.length) {
      body.replaceChildren(fileDrop({ accept: 'image/*', multiple: true, title: 'Choose images', hint: 'JPG, PNG, WebP, GIF or BMP. Or drop them here.', onFiles: add }));
      return;
    }
    list.replaceChildren(
      ...items.map((it, i) =>
        h(
          'div',
          { class: 'file-card', draggable: 'true', dataset: { key: it.key } },
          h('div', { class: 'file-thumb' }, h('img', { src: it.url, alt: '', draggable: 'false' })),
          h('div', { class: 'file-name', title: it.file.name }, it.file.name),
          h('div', { class: 'file-actions' }, button('', { icon: 'trash', size: 'sm', variant: 'ghost', title: 'Remove', onClick: () => { URL.revokeObjectURL(it.url); items.splice(i, 1); render(); } }), h('span', { class: 'file-index' }, String(i + 1))),
        ),
      ),
      h('button', { class: 'file-card add-card', type: 'button', onClick: async () => add(await pickFiles('image/*', true)) }, icon('plus', 26), h('span', null, 'Add images')),
    );
    body.replaceChildren(
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'option-row' },
          field('Page size', segmented([{ value: 'a4', label: 'A4' }, { value: 'letter', label: 'Letter' }, { value: 'fit', label: 'Same as image' }], opts.size, (v) => { opts.size = v; render(); })),
          opts.size !== 'fit' ? field('Orientation', segmented([{ value: 'auto', label: 'Auto' }, { value: 'portrait', label: 'Portrait' }, { value: 'landscape', label: 'Landscape' }], opts.orient, (v) => (opts.orient = v))) : null,
          field('Margin', segmented([{ value: 'none', label: 'None' }, { value: 'small', label: 'Small' }, { value: 'large', label: 'Large' }], opts.margin, (v) => (opts.margin = v))),
        ),
        h('div', { class: 'panel-row end' }, h('span', { class: 'muted' }, `${items.length} image${items.length === 1 ? '' : 's'}`), button('Clear', { variant: 'ghost', onClick: () => { items.forEach((x) => URL.revokeObjectURL(x.url)); items = []; render(); } }), button('Convert to PDF', { icon: 'fileImage', variant: 'primary', onClick: run })),
      ),
      list,
    );
  }

  render();
  if (files?.length) add(files);
  return () => items.forEach((x) => URL.revokeObjectURL(x.url));
}
