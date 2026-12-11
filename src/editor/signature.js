// Signature maker: draw, type or upload. Resolves to {bytes (PNG), width, height} or null.
import { h, modal, segmented, field, pickFiles, toast } from '../ui.js';

const SCRIPT_FONTS = [
  { label: 'Flowing', css: '"Segoe Script", "Brush Script MT", "Snell Roundhand", cursive' },
  { label: 'Classic', css: '"Lucida Handwriting", "Apple Chancery", cursive' },
  { label: 'Brush', css: '"Brush Script MT", "Segoe Script", cursive' },
  { label: 'Print', css: '"Segoe Print", "Bradley Hand", "Comic Sans MS", cursive' },
];
const INKS = ['#111111', '#1f3fae', '#0f7a55'];

// Crops transparent edges and returns PNG bytes.
async function trimToPng(canvas, pad = 6) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height).data;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  x0 = Math.max(0, x0 - pad);
  y0 = Math.max(0, y0 - pad);
  x1 = Math.min(width - 1, x1 + pad);
  y1 = Math.min(height - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  const blob = await new Promise((r) => out.toBlob(r, 'image/png'));
  return { bytes: new Uint8Array(await blob.arrayBuffer()), width: out.width, height: out.height };
}

export async function makeSignature() {
  let mode = 'draw';
  let ink = INKS[0];
  const body = h('div', { class: 'sig' });

  // Draw pad
  const pad = h('canvas', { class: 'sig-pad', width: 1120, height: 400 });
  const pctx = pad.getContext('2d');
  let drawing = false;
  let last = null;
  let hasInk = false;
  const pos = (e) => {
    const r = pad.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * pad.width, ((e.clientY - r.top) / r.height) * pad.height];
  };
  pad.addEventListener('pointerdown', (e) => {
    drawing = true;
    try {
      pad.setPointerCapture(e.pointerId);
    } catch {
      /* not a live pointer */
    }
    last = pos(e);
    pctx.beginPath();
    pctx.arc(last[0], last[1], 2.5, 0, Math.PI * 2);
    pctx.fillStyle = ink;
    pctx.fill();
    hasInk = true;
  });
  pad.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = pos(e);
    pctx.strokeStyle = ink;
    pctx.lineWidth = e.pressure && e.pointerType === 'pen' ? 3 + e.pressure * 4 : 5;
    pctx.lineCap = 'round';
    pctx.lineJoin = 'round';
    pctx.beginPath();
    pctx.moveTo(last[0], last[1]);
    const mid = [(last[0] + p[0]) / 2, (last[1] + p[1]) / 2];
    pctx.quadraticCurveTo(last[0], last[1], mid[0], mid[1]);
    pctx.lineTo(p[0], p[1]);
    pctx.stroke();
    last = p;
  });
  const stop = () => (drawing = false);
  pad.addEventListener('pointerup', stop);
  pad.addEventListener('pointercancel', stop);

  // Type
  const nameInput = h('input', { class: 'input', placeholder: 'Type your name', maxlength: 60 });
  let fontIdx = 0;
  const fontRow = h('div', { class: 'sig-fonts' });
  const drawFonts = () =>
    fontRow.replaceChildren(
      ...SCRIPT_FONTS.map((f, i) =>
        h('button', { type: 'button', class: `sig-font${i === fontIdx ? ' on' : ''}`, style: { fontFamily: f.css, color: ink }, onClick: () => { fontIdx = i; drawFonts(); } }, nameInput.value || 'Your name'),
      ),
    );
  nameInput.addEventListener('input', drawFonts);

  // Upload
  let uploaded = null;
  const removeBg = h('input', { type: 'checkbox', checked: true });
  const uploadPreview = h('div', { class: 'sig-upload' }, 'No image chosen');
  const chooseBtn = h('button', { type: 'button', class: 'btn btn-secondary', onClick: async () => {
    const [f] = await pickFiles('image/*');
    if (!f) return;
    try {
      uploaded = await createImageBitmap(f);
      const url = URL.createObjectURL(f);
      uploadPreview.replaceChildren(h('img', { src: url, alt: 'Uploaded signature' }));
    } catch {
      toast('That image could not be read.', 'error');
    }
  } }, 'Choose image');

  const inkRow = h('div', { class: 'ink-row' });
  const drawInks = () =>
    inkRow.replaceChildren(
      h('span', { class: 'muted' }, 'Ink'),
      ...INKS.map((c) => h('button', { type: 'button', class: `swatch${c === ink ? ' on' : ''}`, style: { background: c }, 'aria-label': `Ink ${c}`, onClick: () => { ink = c; drawInks(); drawFonts(); } })),
    );

  const render = () => {
    drawInks();
    drawFonts();
    body.replaceChildren(
      segmented([{ value: 'draw', label: 'Draw' }, { value: 'type', label: 'Type' }, { value: 'upload', label: 'Upload' }], mode, (v) => { mode = v; render(); }),
      mode === 'draw'
        ? h('div', null, h('div', { class: 'sig-pad-wrap' }, pad, h('div', { class: 'sig-line' })), h('div', { class: 'sig-row' }, inkRow, h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onClick: () => { pctx.clearRect(0, 0, pad.width, pad.height); hasInk = false; } }, 'Clear')))
        : mode === 'type'
          ? h('div', { class: 'stack' }, field('Name', nameInput), fontRow, inkRow)
          : h('div', { class: 'stack' }, h('div', { class: 'sig-row' }, chooseBtn, h('label', { class: 'check' }, removeBg, h('span', null, 'Remove white background'))), uploadPreview),
    );
  };
  render();

  return modal({
    title: 'Create your signature',
    body,
    wide: true,
    actions: [
      { label: 'Cancel', value: null },
      {
        label: 'Use signature',
        variant: 'primary',
        value: async () => {
          if (mode === 'draw') {
            if (!hasInk) return toast('Draw your signature first.', 'warn'), false;
            return trimToPng(pad);
          }
          if (mode === 'type') {
            const text = nameInput.value.trim();
            if (!text) return toast('Type your name first.', 'warn'), false;
            const c = document.createElement('canvas');
            c.width = 1400;
            c.height = 300;
            const ctx = c.getContext('2d');
            ctx.font = `120px ${SCRIPT_FONTS[fontIdx].css}`;
            ctx.fillStyle = ink;
            ctx.textBaseline = 'middle';
            const w = Math.min(ctx.measureText(text).width, c.width - 40);
            ctx.fillText(text, 20, 150, w);
            return trimToPng(c);
          }
          if (!uploaded) return toast('Choose an image first.', 'warn'), false;
          const scale = Math.min(1, 1200 / uploaded.width);
          const c = document.createElement('canvas');
          c.width = Math.round(uploaded.width * scale);
          c.height = Math.round(uploaded.height * scale);
          const ctx = c.getContext('2d');
          ctx.drawImage(uploaded, 0, 0, c.width, c.height);
          if (removeBg.checked) {
            const img = ctx.getImageData(0, 0, c.width, c.height);
            const d = img.data;
            for (let i = 0; i < d.length; i += 4) {
              const light = Math.min(d[i], d[i + 1], d[i + 2]);
              if (light > 225) d[i + 3] = 0;
              else if (light > 180) d[i + 3] = Math.round(d[i + 3] * ((225 - light) / 45));
            }
            ctx.putImageData(img, 0, 0);
          }
          return trimToPng(c);
        },
      },
    ],
  });
}
