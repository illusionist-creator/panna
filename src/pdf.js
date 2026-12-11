// pdf.js (rendering) + pdf-lib (writing) helpers.
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  PDFDocument,
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
  StandardFonts,
} from 'pdf-lib';
import { modal, h, field, toast } from './ui.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
export { pdfjsLib };

const BASE = import.meta.env.BASE_URL;

export class UserFacingError extends Error {}

export function showError(err) {
  if (err instanceof UserFacingError) toast(err.message, 'error', 7000);
  else {
    console.error(err);
    toast('Something went wrong. Try again, or try a different file.', 'error');
  }
}

// Opens a document for rendering. Asks for a password when the file needs one.
export async function openPdfjs(bytes, name = 'This PDF', extra = {}) {
  let password;
  for (let attempt = 0; attempt < 4; attempt++) {
    const task = pdfjsLib.getDocument({
      data: bytes.slice(), // pdf.js transfers (detaches) the buffer it is given
      password,
      cMapUrl: `${BASE}pdfjs/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${BASE}pdfjs/standard_fonts/`,
      wasmUrl: `${BASE}pdfjs/wasm/`,
      isEvalSupported: false,
      ...extra,
    });
    try {
      return await task.promise;
    } catch (err) {
      if (err?.name !== 'PasswordException') {
        throw new UserFacingError(`${name} could not be opened. It may be damaged or not a real PDF.`);
      }
      const input = h('input', { type: 'password', class: 'input', autocomplete: 'off' });
      const ok = await modal({
        title: 'Password required',
        body: h('div', null, h('p', { class: 'muted' }, `${name} is protected. Enter its password to open it.`), field('Password', input)),
        actions: [
          { label: 'Cancel', value: null },
          { label: 'Open', variant: 'primary', value: () => input.value },
        ],
      });
      if (ok == null) throw new UserFacingError('Opening cancelled.');
      password = ok;
    }
  }
  throw new UserFacingError('Too many wrong passwords.');
}

// Opens a document for writing.
export async function openPdfLib(bytes, name = 'This PDF') {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (err?.constructor?.name === 'EncryptedPDFError' || /encrypted/i.test(err?.message)) {
      throw new UserFacingError(
        `${name} is password-protected or has edit restrictions, so it can't be changed. Remove the protection first (for example, print it to a new PDF) and try again.`,
      );
    }
    throw new UserFacingError(`${name} could not be read. It may be damaged.`);
  }
}

// Frees a pdf.js document and its worker resources (pdf.js v6 moved destroy() to the loading task).
export function closePdf(doc) {
  try {
    (doc?.loadingTask ?? doc)?.destroy?.();
  } catch {
    /* already closed */
  }
}

export function savePdf(doc) {
  return doc.save({ useObjectStreams: true });
}

// Renders a page into a canvas at a CSS width/scale; returns the canvas.
export async function renderPage(page, { scale = 1, rotation = 0, canvas, maxWidth, maxHeight, forms = false } = {}) {
  let vp = page.getViewport({ scale: 1, rotation: (page.rotate + rotation) % 360 });
  if (maxWidth || maxHeight) {
    scale = Math.min(maxWidth ? maxWidth / vp.width : Infinity, maxHeight ? maxHeight / vp.height : Infinity);
  }
  vp = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas = canvas || document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(vp.width * dpr));
  canvas.height = Math.max(1, Math.floor(vp.height * dpr));
  canvas.style.width = `${vp.width}px`;
  canvas.style.height = `${vp.height}px`;
  await page.render({
    canvas,
    viewport: vp,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    annotationMode: forms ? pdfjsLib.AnnotationMode.ENABLE_FORMS : pdfjsLib.AnnotationMode.ENABLE,
  }).promise;
  return canvas;
}

// Renders a page to an exact pixel size (for exports), ignoring devicePixelRatio.
export async function renderPageToPixels(page, scale, background = '#ffffff') {
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(vp.width));
  canvas.height = Math.max(1, Math.round(vp.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, viewport: vp }).promise;
  return canvas;
}

// Renders thumbnails one at a time, in order of request, so big files don't stall the tab.
export function thumbQueue() {
  let chain = Promise.resolve();
  let cancelled = false;
  return {
    add(job) {
      chain = chain.then(() => (cancelled ? null : job().catch(() => null)));
      return chain;
    },
    cancel() {
      cancelled = true;
    },
  };
}

// "1-3, 5, 8-" -> [[1,3],[5,5],[8,total]] (1-based, inclusive). Throws a readable error.
export function parseRanges(text, total) {
  const parts = String(text)
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) throw new UserFacingError('Enter at least one page or range, like 1-3, 5.');
  return parts.map((p) => {
    const m = p.match(/^(\d*)\s*[-–]\s*(\d*)$/) || p.match(/^(\d+)$/);
    if (!m) throw new UserFacingError(`"${p}" isn't a page or range.`);
    let a, b;
    if (m.length === 2) a = b = Number(m[1]);
    else {
      a = m[1] ? Number(m[1]) : 1;
      b = m[2] ? Number(m[2]) : total;
    }
    if (a < 1 || b < 1 || a > total || b > total) throw new UserFacingError(`"${p}" is outside 1–${total}.`);
    if (a > b) [a, b] = [b, a];
    return [a, b];
  });
}

export function rangesToIndices(ranges) {
  const out = [];
  for (const [a, b] of ranges) for (let i = a; i <= b; i++) out.push(i - 1);
  return out;
}

// Draw on a pdf-lib page in "display space": the page as you see it (after /Rotate),
// origin bottom-left, y up, units = points. drawFn receives {W, H}.
export function withDisplaySpace(page, drawFn) {
  const box = page.getCropBox();
  const r = (((Math.round(page.getRotation().angle / 90) * 90) % 360) + 360) % 360;
  const { x, y, width: w, height: hgt } = box;
  let m;
  if (r === 0) m = [1, 0, 0, 1, x, y];
  else if (r === 90) m = [0, 1, -1, 0, x + w, y];
  else if (r === 180) m = [-1, 0, 0, -1, x + w, y + hgt];
  else m = [0, -1, 1, 0, x, y + hgt];
  const [W, H] = r % 180 ? [hgt, w] : [w, hgt];
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...m));
  try {
    drawFn({ W, H });
  } finally {
    page.pushOperators(popGraphicsState());
  }
}

export function displaySize(page) {
  const { width, height } = page.getCropBox();
  const r = (((Math.round(page.getRotation().angle / 90) * 90) % 360) + 360) % 360;
  return r % 180 ? { W: height, H: width } : { W: width, H: height };
}

export const FONT_MAP = {
  sans: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  serif: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  mono: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};

export const CSS_FONT = {
  sans: 'Helvetica, Arial, "Liberation Sans", sans-serif',
  serif: '"Times New Roman", Times, "Liberation Serif", serif',
  mono: '"Courier New", Courier, "Liberation Mono", monospace',
};

// Embeds (once per document) and returns a standard font.
export function fontCache(doc) {
  const cache = new Map();
  return async (family = 'sans', bold = false, italic = false) => {
    const name = FONT_MAP[family][(bold ? 1 : 0) + (italic ? 2 : 0)];
    if (!cache.has(name)) cache.set(name, await doc.embedFont(name));
    return cache.get(name);
  };
}

// Standard PDF fonts only cover Latin (WinAnsi). Swap anything else for "?" rather than failing.
export function sanitizeForFont(font, text) {
  const supported = new Set(font.getCharacterSet());
  let replaced = false;
  const out = [...text]
    .map((ch) => {
      if (ch === '\n' || supported.has(ch.codePointAt(0))) return ch;
      const map = { '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '₹': 'Rs.', ' ': ' ', '\t': '    ' };
      if (map[ch] && [...map[ch]].every((c) => supported.has(c.codePointAt(0)))) return map[ch];
      replaced = true;
      return '?';
    })
    .join('');
  return { text: out, replaced };
}

export function hexToRgb01(hex) {
  const m = hex.replace('#', '');
  const n = parseInt(m.length === 3 ? [...m].map((c) => c + c).join('') : m, 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// Turns any browser-readable image into PNG/JPEG bytes pdf-lib can embed.
export async function imageForPdf(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new UserFacingError(`${file.name} isn't an image this browser can read.`);
  const { width, height } = bitmap;
  if (isPng || isJpg) {
    bitmap.close?.();
    return { bytes, kind: isPng ? 'png' : 'jpg', width, height };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  return { bytes: new Uint8Array(await blob.arrayBuffer()), kind: 'png', width, height };
}

export function canvasToBytes(canvas, type = 'image/jpeg', quality = 0.85) {
  return new Promise((resolve) =>
    canvas.toBlob(async (blob) => resolve(new Uint8Array(await blob.arrayBuffer())), type, quality),
  );
}
