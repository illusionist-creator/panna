import { h, button, fileDrop, toolShell, readBytes, busy, tick, download, baseName, segmented, field, toast } from '../ui.js';
import { openPdfjs, openPdfLib, savePdf, parseRanges, rangesToIndices, showError, UserFacingError, closePdf } from '../pdf.js';
import { lazyThumbs } from './thumbs.js';
import { PDFDocument } from 'pdf-lib';
import { zipSync } from 'fflate';

export function mount(holder, { tool, files }) {
  const { root, body } = toolShell({ title: 'Split PDF', lead: 'Split by page ranges, into equal parts, or pick the pages to keep.', iconName: tool.icon, tint: tool.tint });
  holder.append(root);

  let state = null; // {name, bytes, doc, total}
  let mode = 'ranges';
  let selected = new Set();
  const thumbs = lazyThumbs({ maxWidth: 120, maxHeight: 150 });

  async function open(list) {
    try {
      const f = list[0];
      const bytes = await readBytes(f);
      const doc = await openPdfjs(bytes, f.name);
      state = { name: baseName(f.name), bytes, doc, total: doc.numPages };
      render();
    } catch (err) {
      showError(err);
    }
  }

  // Returns [{label, indices}] describing each output file.
  function plan(rangeText, every) {
    const { total } = state;
    if (mode === 'ranges') {
      return parseRanges(rangeText, total).map(([a, b]) => ({ label: a === b ? `page-${a}` : `pages-${a}-${b}`, indices: rangesToIndices([[a, b]]) }));
    }
    if (mode === 'every') {
      const n = Math.max(1, Math.floor(Number(every) || 1));
      const out = [];
      for (let s = 0; s < total; s += n) {
        const e = Math.min(total, s + n);
        out.push({ label: e - s === 1 ? `page-${s + 1}` : `pages-${s + 1}-${e}`, indices: Array.from({ length: e - s }, (_, i) => s + i) });
      }
      return out;
    }
    if (!selected.size) throw new UserFacingError('Click the pages you want to keep.');
    return [{ label: 'selected-pages', indices: [...selected].sort((a, b) => a - b) }];
  }

  async function run(rangeText, every, separate) {
    const b = busy('Splitting…');
    await tick();
    try {
      let parts = plan(rangeText, every);
      if (mode === 'select' && separate) parts = parts[0].indices.map((i) => ({ label: `page-${i + 1}`, indices: [i] }));
      const src = await openPdfLib(state.bytes, state.name);
      const outputs = [];
      for (let i = 0; i < parts.length; i++) {
        b.update(`Making file ${i + 1} of ${parts.length}…`, i / parts.length);
        await tick();
        const doc = await PDFDocument.create();
        (await doc.copyPages(src, parts[i].indices)).forEach((p) => doc.addPage(p));
        outputs.push({ name: `${state.name}-${parts[i].label}.pdf`, bytes: await savePdf(doc) });
      }
      if (outputs.length === 1) download(outputs[0].bytes, outputs[0].name);
      else {
        b.update('Zipping…', 1);
        const zip = zipSync(Object.fromEntries(outputs.map((o) => [o.name, o.bytes])), { level: 0 });
        download(zip, `${state.name}-split.zip`, 'application/zip');
      }
      toast(`Created ${outputs.length} PDF${outputs.length === 1 ? '' : 's'}.`, 'success');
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
    const rangeInput = h('input', { class: 'input', value: state.total > 1 ? `1-${Math.ceil(state.total / 2)}, ${Math.ceil(state.total / 2) + 1}-${state.total}` : '1', placeholder: 'e.g. 1-3, 4, 7-10' });
    const everyInput = h('input', { class: 'input input-num', type: 'number', min: 1, max: state.total, value: 1 });
    const separate = h('input', { type: 'checkbox' });
    const summary = h('div', { class: 'summary' });
    const refresh = () => {
      try {
        const parts = plan(rangeInput.value, everyInput.value);
        const n = mode === 'select' && separate.checked ? parts[0].indices.length : parts.length;
        summary.textContent = `You'll get ${n} PDF file${n === 1 ? '' : 's'}${n > 1 ? ', downloaded as one ZIP' : ''}.`;
        summary.classList.remove('bad');
      } catch (e) {
        summary.textContent = e.message;
        summary.classList.add('bad');
      }
    };
    [rangeInput, everyInput, separate].forEach((x) => x.addEventListener('input', refresh));

    const options =
      mode === 'ranges'
        ? field('Page ranges', rangeInput, 'Each range becomes its own PDF. Separate ranges with commas.')
        : mode === 'every'
          ? field('Pages per file', everyInput, `Splits all ${state.total} pages into files of this many pages.`)
          : h('label', { class: 'check' }, separate, h('span', null, 'Save each selected page as its own PDF'));

    const grid = h('div', { class: 'page-grid small' });
    if (mode === 'select') {
      for (let i = 0; i < state.total; i++) {
        const t = h('div', { class: 'page-thumb-inner' }, h('div', { class: 'thumb-loading' }));
        const c = h('div', { class: `page-card${selected.has(i) ? ' selected' : ''}`, tabindex: 0 }, h('div', { class: 'page-thumb' }, t), h('span', { class: 'page-check' }), h('div', { class: 'page-label' }, String(i + 1)));
        const toggle = () => {
          selected.has(i) ? selected.delete(i) : selected.add(i);
          c.classList.toggle('selected', selected.has(i));
          refresh();
        };
        c.addEventListener('click', toggle);
        c.addEventListener('keydown', (e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), toggle()));
        thumbs.watch(t, () => state.doc.getPage(i + 1));
        grid.append(c);
      }
    }

    body.replaceChildren(
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-row' }, h('strong', null, `${state.name}.pdf`), h('span', { class: 'muted' }, `${state.total} pages`), h('div', { class: 'spacer' }), button('Choose another file', { variant: 'ghost', size: 'sm', onClick: () => { closePdf(state.doc); state = null; selected = new Set(); render(); } })),
        segmented(
          [
            { value: 'ranges', label: 'By ranges' },
            { value: 'every', label: 'Every N pages' },
            { value: 'select', label: 'Pick pages' },
          ],
          mode,
          (v) => {
            mode = v;
            render();
          },
        ),
        options,
        summary,
        h('div', { class: 'panel-row end' }, button('Split PDF', { icon: 'split', variant: 'primary', onClick: () => run(rangeInput.value, everyInput.value, separate.checked) })),
      ),
      mode === 'select' ? grid : '',
    );
    refresh();
  }

  render();
  if (files?.length) open(files);
  return () => {
    thumbs.destroy();
    closePdf(state?.doc);
  };
}
