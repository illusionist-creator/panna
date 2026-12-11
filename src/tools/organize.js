import { h, icon, button, fileDrop, toolShell, readBytes, isPdf, busy, tick, download, baseName, sortable, moveKey, pickFiles, toast } from '../ui.js';
import { openPdfjs, openPdfLib, savePdf, showError, closePdf } from '../pdf.js';
import { lazyThumbs } from './thumbs.js';
import { PDFDocument, degrees } from 'pdf-lib';

export function mount(holder, { tool, files }) {
  const rotateMode = tool.id === 'rotate';
  const { root, body } = toolShell({
    title: tool.name,
    lead: rotateMode
      ? 'Rotate single pages with the arrows on each page, or every page at once.'
      : 'Drag pages to reorder. Hover a page to rotate, duplicate or delete it. Click pages to select several.',
    iconName: tool.icon,
    tint: tool.tint,
  });
  holder.append(root);

  const sources = []; // {name, bytes, doc}
  let pages = []; // {key, src, index, rot, blank:{w,h}|null, selected}
  let seq = 0;
  let firstName = 'document';
  const cards = new Map();
  const thumbs = lazyThumbs();
  const grid = h('div', { class: 'page-grid' });
  const info = h('div', { class: 'action-info' });
  const selBar = h('div', { class: 'sel-bar' });

  sortable(grid, (from, to, after) => {
    moveKey(pages, (p) => p.key, from, to, after);
    render();
  });

  async function addFiles(list) {
    const pdfs = list.filter(isPdf);
    if (!pdfs.length) return toast('Choose a PDF file.', 'warn');
    for (const f of pdfs) {
      try {
        const bytes = await readBytes(f);
        const doc = await openPdfjs(bytes, f.name);
        if (!sources.length) firstName = baseName(f.name);
        const src = sources.push({ name: f.name, bytes, doc }) - 1;
        for (let i = 0; i < doc.numPages; i++) pages.push({ key: String(++seq), src, index: i, rot: 0, blank: null, selected: false });
        render();
      } catch (err) {
        showError(err);
      }
    }
  }

  async function blankSizeNear(pos) {
    const ref = pages[Math.max(0, pos - 1)] || pages[0];
    if (!ref) return { w: 595.28, h: 841.89 };
    if (ref.blank) return { ...ref.blank };
    const page = await sources[ref.src].doc.getPage(ref.index + 1);
    const vp = page.getViewport({ scale: 1, rotation: 0 });
    return { w: vp.width, h: vp.height };
  }

  function card(p) {
    let c = cards.get(p.key);
    if (c) return c;
    const thumb = h('div', { class: 'page-thumb-inner' }, p.blank ? h('div', { class: 'blank-page' }) : h('div', { class: 'thumb-loading' }));
    const label = h('div', { class: 'page-label' });
    const act = (ic, title, fn) =>
      h('button', { class: 'mini', type: 'button', title, 'aria-label': title, onClick: (e) => { e.stopPropagation(); fn(); } }, icon(ic, 15));
    c = h(
      'div',
      { class: 'page-card', draggable: 'true', dataset: { key: p.key }, tabindex: 0 },
      h('div', { class: 'page-thumb' }, thumb),
      h(
        'div',
        { class: 'page-tools' },
        act('rotateLeft', 'Rotate left', () => rotate([p], -90)),
        act('rotate', 'Rotate right', () => rotate([p], 90)),
        rotateMode ? null : act('copy', 'Duplicate', () => duplicate([p])),
        rotateMode ? null : act('trash', 'Delete', () => remove([p])),
      ),
      h('span', { class: 'page-check' }, icon('check', 13)),
      label,
    );
    c._thumb = thumb;
    c._label = label;
    c.addEventListener('click', () => {
      p.selected = !p.selected;
      render();
    });
    c.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        p.selected = !p.selected;
        render();
      }
      if (e.key === 'Delete' && !rotateMode) remove([p]);
    });
    if (!p.blank) thumbs.watch(thumb, () => sources[p.src].doc.getPage(p.index + 1));
    cards.set(p.key, c);
    return c;
  }

  function rotate(list, by) {
    list.forEach((p) => (p.rot = (((p.rot + by) % 360) + 360) % 360));
    render();
  }
  function duplicate(list) {
    for (const p of list) {
      const i = pages.indexOf(p);
      pages.splice(i + 1, 0, { ...p, key: String(++seq), selected: false });
    }
    render();
  }
  function remove(list) {
    if (list.length >= pages.length) return toast('A PDF needs at least one page.', 'warn');
    pages = pages.filter((p) => !list.includes(p));
    render();
  }
  async function insertBlank() {
    const sel = pages.filter((p) => p.selected);
    const pos = sel.length ? pages.indexOf(sel[sel.length - 1]) + 1 : pages.length;
    pages.splice(pos, 0, { key: String(++seq), src: -1, index: -1, rot: 0, blank: await blankSizeNear(pos), selected: false });
    render();
  }

  async function build(list) {
    const out = await PDFDocument.create();
    const libs = new Map();
    const copies = new Map(); // src -> copied pages queue
    for (const p of list) {
      if (p.blank || libs.has(p.src)) continue;
      libs.set(p.src, await openPdfLib(sources[p.src].bytes, sources[p.src].name));
    }
    for (const [src, lib] of libs) {
      const idx = list.filter((p) => !p.blank && p.src === src).map((p) => p.index);
      copies.set(src, await out.copyPages(lib, idx));
    }
    for (const p of list) {
      if (p.blank) {
        const pg = out.addPage([p.blank.w, p.blank.h]);
        if (p.rot) pg.setRotation(degrees(p.rot));
        continue;
      }
      const pg = out.addPage(copies.get(p.src).shift());
      const base = pg.getRotation().angle || 0;
      pg.setRotation(degrees((((base + p.rot) % 360) + 360) % 360));
    }
    return savePdf(out);
  }

  async function save(list, suffix) {
    const b = busy('Building your PDF…');
    await tick();
    try {
      const bytes = await build(list);
      download(bytes, `${firstName}-${suffix}.pdf`);
      toast(`Saved ${list.length} page${list.length === 1 ? '' : 's'}.`, 'success');
    } catch (err) {
      showError(err);
    } finally {
      b.done();
    }
  }

  function render() {
    if (!pages.length) {
      body.replaceChildren(fileDrop({ title: 'Choose a PDF file', onFiles: addFiles }));
      return;
    }
    const sel = pages.filter((p) => p.selected);
    pages.forEach((p, i) => {
      const c = card(p);
      c.classList.toggle('selected', p.selected);
      c._thumb.style.transform = `rotate(${p.rot}deg)`;
      c._label.textContent = String(i + 1);
    });
    grid.replaceChildren(...pages.map((p) => cards.get(p.key)));
    info.textContent = `${pages.length} page${pages.length === 1 ? '' : 's'}${sel.length ? ` · ${sel.length} selected` : ''}`;
    const target = sel.length ? sel : pages;
    const scope = sel.length ? 'selected' : 'all';
    selBar.replaceChildren(
      ...[
      button(`Rotate ${scope} left`, { icon: 'rotateLeft', variant: 'ghost', size: 'sm', onClick: () => rotate(target, -90) }),
      button(`Rotate ${scope} right`, { icon: 'rotate', variant: 'ghost', size: 'sm', onClick: () => rotate(target, 90) }),
      rotateMode ? null : [
        sel.length ? button('Duplicate', { icon: 'copy', variant: 'ghost', size: 'sm', onClick: () => duplicate(sel) }) : null,
        sel.length ? button('Delete', { icon: 'trash', variant: 'ghost', size: 'sm', onClick: () => remove(sel) }) : null,
        sel.length ? button('Save selected as PDF', { icon: 'download', variant: 'ghost', size: 'sm', onClick: () => save(sel, 'extract') }) : null,
        button(sel.length ? 'Blank page after selection' : 'Blank page', { icon: 'blank', variant: 'ghost', size: 'sm', onClick: insertBlank }),
        button('Add PDF', { icon: 'plus', variant: 'ghost', size: 'sm', onClick: async () => addFiles(await pickFiles('application/pdf,.pdf', true)) }),
        button('Reverse order', { icon: 'reverse', variant: 'ghost', size: 'sm', onClick: () => { pages.reverse(); render(); } }),
      ],
      button(sel.length === pages.length ? 'Select none' : 'Select all', {
        variant: 'ghost',
        size: 'sm',
        onClick: () => {
          const all = sel.length !== pages.length;
          pages.forEach((p) => (p.selected = all));
          render();
        },
      }),
      ]
        .flat()
        .filter(Boolean),
    );
    if (!body.contains(grid)) {
      body.replaceChildren(
        h('div', { class: 'action-bar sticky' }, info, h('div', { class: 'spacer' }), button(rotateMode ? 'Save rotated PDF' : 'Save PDF', { icon: 'download', variant: 'primary', onClick: () => save(pages, rotateMode ? 'rotated' : 'organized') })),
        selBar,
        grid,
      );
    }
  }

  render();
  if (files?.length) addFiles(files);
  return () => {
    thumbs.destroy();
    sources.forEach((s) => closePdf(s.doc));
  };
}
