import { h, icon, button, fileDrop, toolShell, readBytes, isPdf, busy, tick, download, formatBytes, sortable, moveKey, pickFiles, toast } from '../ui.js';
import { openPdfjs, openPdfLib, savePdf, renderPage, showError, closePdf } from '../pdf.js';
import { PDFDocument } from 'pdf-lib';

export function mount(holder, { tool, files }) {
  const { root, body } = toolShell({ title: 'Merge PDF', lead: 'Combine PDFs in the order you want. Drag the cards to reorder.', iconName: tool.icon, tint: tool.tint });
  holder.append(root);

  let items = []; // {key, name, size, bytes, pages, thumb}
  let seq = 0;
  let alive = true;

  async function add(fileList) {
    const pdfs = fileList.filter(isPdf);
    if (pdfs.length < fileList.length) toast('Only PDF files can be merged. Other files were skipped.', 'warn');
    for (const f of pdfs) {
      try {
        const bytes = await readBytes(f);
        const doc = await openPdfjs(bytes, f.name);
        const item = { key: String(++seq), name: f.name, size: f.size, bytes, pages: doc.numPages, thumb: null };
        items.push(item);
        render();
        const page = await doc.getPage(1);
        item.thumb = await renderPage(page, { maxWidth: 120, maxHeight: 150 });
        closePdf(doc);
        if (alive) render();
      } catch (err) {
        showError(err);
      }
    }
  }

  const list = h('div', { class: 'file-grid' });
  sortable(list, (from, to, after) => {
    moveKey(items, (x) => x.key, from, to, after);
    render();
  });

  async function merge() {
    const b = busy('Merging…');
    try {
      const out = await PDFDocument.create();
      for (let i = 0; i < items.length; i++) {
        b.update(`Adding ${items[i].name}…`, i / items.length);
        await tick();
        const src = await openPdfLib(items[i].bytes, items[i].name);
        const pages = await out.copyPages(src, src.getPageIndices());
        pages.forEach((p) => out.addPage(p));
      }
      b.update('Saving…', 1);
      const bytes = await savePdf(out);
      download(bytes, 'merged.pdf');
      toast(`Merged ${items.length} files, ${out.getPageCount()} pages (${formatBytes(bytes.length)}).`, 'success');
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  function render() {
    if (!items.length) {
      body.replaceChildren(fileDrop({ multiple: true, title: 'Choose PDF files', hint: 'or drop them here. Pick two or more.', onFiles: add }));
      return;
    }
    list.replaceChildren(
      ...items.map((it, i) =>
        h(
          'div',
          { class: 'file-card', draggable: 'true', dataset: { key: it.key } },
          h('div', { class: 'file-thumb' }, it.thumb || h('div', { class: 'thumb-loading' })),
          h('div', { class: 'file-name', title: it.name }, it.name),
          h('div', { class: 'file-meta' }, `${it.pages} page${it.pages === 1 ? '' : 's'} · ${formatBytes(it.size)}`),
          h(
            'div',
            { class: 'file-actions' },
            button('', { icon: 'arrowLeft', size: 'sm', variant: 'ghost', title: 'Move earlier', disabled: i === 0, onClick: () => { items.splice(i - 1, 0, items.splice(i, 1)[0]); render(); } }),
            button('', { icon: 'trash', size: 'sm', variant: 'ghost', title: 'Remove', onClick: () => { items.splice(i, 1); render(); } }),
            h('span', { class: 'file-index' }, String(i + 1)),
          ),
        ),
      ),
      h('button', { class: 'file-card add-card', type: 'button', onClick: async () => add(await pickFiles('application/pdf,.pdf', true)) }, icon('plus', 26), h('span', null, 'Add PDFs')),
    );
    const total = items.reduce((s, x) => s + x.pages, 0);
    body.replaceChildren(
      h(
        'div',
        { class: 'action-bar' },
        h('div', { class: 'action-info' }, `${items.length} file${items.length === 1 ? '' : 's'} · ${total} pages`),
        button('Sort A–Z', { icon: 'sort', variant: 'ghost', onClick: () => { items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })); render(); } }),
        button('Clear', { variant: 'ghost', onClick: () => { items = []; render(); } }),
        button('Merge PDF', { icon: 'merge', variant: 'primary', disabled: items.length < 2, onClick: merge }),
      ),
      list,
    );
  }

  render();
  if (files?.length) add(files);
  return () => {
    alive = false;
  };
}
