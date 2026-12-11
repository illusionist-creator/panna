import { h, button, fileDrop, toolShell, readBytes, busy, tick, download, baseName, formatBytes, toast } from '../ui.js';
import { openPdfjs, openPdfLib, savePdf, renderPageToPixels, canvasToBytes, showError, closePdf } from '../pdf.js';
import { PDFDocument } from 'pdf-lib';

const LEVELS = [
  { id: 'light', name: 'Light', desc: 'Lossless clean-up. Text stays selectable and quality is unchanged. Smaller savings.' },
  { id: 'balanced', name: 'Recommended', desc: 'Pages become 150 DPI images. Good quality, big savings on scanned or image-heavy PDFs.', dpi: 150, q: 0.72 },
  { id: 'strong', name: 'Strong', desc: 'Pages become 100 DPI images. Smallest file; fine for reading on screen.', dpi: 100, q: 0.55 },
];

export function mount(holder, { tool, files }) {
  const { root, body } = toolShell({ title: 'Compress PDF', lead: 'Make a PDF smaller for email or upload limits.', iconName: tool.icon, tint: tool.tint });
  holder.append(root);
  let state = null;
  let level = 'balanced';

  async function open(list) {
    try {
      const f = list[0];
      state = { name: baseName(f.name), bytes: await readBytes(f), result: null };
      const doc = await openPdfjs(state.bytes, f.name);
      state.pages = doc.numPages;
      closePdf(doc);
      render();
    } catch (err) {
      state = null;
      showError(err);
    }
  }

  async function run() {
    const L = LEVELS.find((l) => l.id === level);
    const b = busy('Compressing…');
    await tick();
    try {
      let bytes;
      if (!L.dpi) {
        const doc = await openPdfLib(state.bytes, state.name);
        doc.setProducer('Panna');
        bytes = await doc.save({ useObjectStreams: true });
      } else {
        const src = await openPdfjs(state.bytes, state.name);
        const out = await PDFDocument.create();
        for (let i = 1; i <= src.numPages; i++) {
          b.update(`Page ${i} of ${src.numPages}…`, (i - 1) / src.numPages);
          const page = await src.getPage(i);
          const vp = page.getViewport({ scale: 1 });
          const canvas = await renderPageToPixels(page, L.dpi / 72);
          const jpg = await out.embedJpg(await canvasToBytes(canvas, 'image/jpeg', L.q));
          canvas.width = canvas.height = 0;
          out.addPage([vp.width, vp.height]).drawImage(jpg, { x: 0, y: 0, width: vp.width, height: vp.height });
          page.cleanup();
        }
        closePdf(src);
        b.update('Saving…', 1);
        bytes = await savePdf(out);
      }
      state.result = { bytes, level: L.name };
      render();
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
    const r = state.result;
    let resultBox = null;
    if (r) {
      const saved = 1 - r.bytes.length / state.bytes.length;
      resultBox =
        saved > 0.01
          ? h(
              'div',
              { class: 'result good' },
              h('div', { class: 'result-big' }, `${Math.round(saved * 100)}% smaller`),
              h('div', null, `${formatBytes(state.bytes.length)} → ${formatBytes(r.bytes.length)}`),
              button('Download compressed PDF', { icon: 'download', variant: 'primary', onClick: () => download(r.bytes, `${state.name}-compressed.pdf`) }),
            )
          : h(
              'div',
              { class: 'result' },
              h('div', { class: 'result-big' }, 'Already well compressed'),
              h('div', null, `${r.level} compression would make it ${formatBytes(r.bytes.length)} (now ${formatBytes(state.bytes.length)}). Try a stronger level, or keep your original.`),
            );
    }
    body.replaceChildren(
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-row' }, h('strong', null, `${state.name}.pdf`), h('span', { class: 'muted' }, `${state.pages} pages · ${formatBytes(state.bytes.length)}`), h('div', { class: 'spacer' }), button('Choose another file', { variant: 'ghost', size: 'sm', onClick: () => { state = null; render(); } })),
        h(
          'div',
          { class: 'choice-list', role: 'radiogroup' },
          LEVELS.map((L) =>
            h(
              'button',
              {
                type: 'button',
                role: 'radio',
                'aria-checked': String(level === L.id),
                class: `choice${level === L.id ? ' on' : ''}`,
                onClick: () => {
                  level = L.id;
                  state.result = null;
                  render();
                },
              },
              h('span', { class: 'choice-name' }, L.name),
              h('span', { class: 'choice-desc' }, L.desc),
            ),
          ),
        ),
        level !== 'light' ? h('p', { class: 'note' }, 'Text in the compressed file can no longer be selected or searched.') : null,
        h('div', { class: 'panel-row end' }, button('Compress PDF', { icon: 'compress', variant: 'primary', onClick: run })),
        resultBox,
      ),
    );
    if (r) toast('Done.', 'success', 2000);
  }

  render();
  if (files?.length) open(files);
}
