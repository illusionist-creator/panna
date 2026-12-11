// Reads text that a PDF stores as pictures (scans, or HTML-to-PDF tools that rasterise some text),
// so those lines can be clicked and edited like real text. Runs entirely in the browser: the OCR
// engine and English data ship with the app under public/ocr and are loaded on first use.

let workerPromise = null;

function assetUrl(path) {
  return new URL(`${import.meta.env.BASE_URL}ocr/${path}`, location.href).href;
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker, OEM } = await import('tesseract.js');
      const worker = await createWorker('eng', OEM.LSTM_ONLY, {
        workerPath: assetUrl('worker.min.js'),
        corePath: assetUrl('core'),
        langPath: assetUrl('lang'),
        gzip: true,
      });
      // Keep spaces between words exactly as drawn, and treat the image as a page of text blocks.
      await worker.setParameters({ preserve_interword_spaces: '1' });
      return worker;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/**
 * Recognise text lines on a canvas.
 * @returns {Promise<Array<{text:string, conf:number, x0:number, y0:number, x1:number, y1:number, base:number}>>}
 *   in canvas pixels; `base` is the baseline's y.
 */
export async function readLines(canvas) {
  const worker = await getWorker();
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const out = [];
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const bl = line.baseline;
        const baseAt = (x) => {
          if (bl && bl.has_baseline !== false && Number.isFinite(bl.y0)) {
            const t = bl.x1 !== bl.x0 ? (x - bl.x0) / (bl.x1 - bl.x0) : 0;
            return bl.y0 + (bl.y1 - bl.y0) * t;
          }
          return line.bbox.y1;
        };
        const words = (line.words || []).filter((w) => (w.text || '').trim());
        if (!words.length) continue;
        // Split where the gap between words is column-sized: OCR happily joins side-by-side
        // columns (e.g. a supplier address next to a bill-to address) into one line.
        const lineH = line.bbox.y1 - line.bbox.y0;
        const segs = [[words[0]]];
        for (let i = 1; i < words.length; i++) {
          const gap = words[i].bbox.x0 - words[i - 1].bbox.x1;
          if (gap > Math.max(lineH * 1.2, 6)) segs.push([words[i]]);
          else segs[segs.length - 1].push(words[i]);
        }
        for (const seg of segs) {
          const x0 = Math.min(...seg.map((w) => w.bbox.x0));
          const x1 = Math.max(...seg.map((w) => w.bbox.x1));
          const y0 = Math.min(...seg.map((w) => w.bbox.y0));
          const y1 = Math.max(...seg.map((w) => w.bbox.y1));
          const text = tidy(seg.map((w) => w.text.trim()).join(' '));
          const conf = seg.reduce((sum, w) => sum + w.confidence, 0) / seg.length;
          out.push({ text, conf, x0, y0, x1, y1, base: inkBaseline(ctx, x0, y0, x1, y1) ?? baseAt((x0 + x1) / 2) });
        }
      }
    }
  }
  return out;
}

// Common OCR slips in sans-serif text: a capital I read as ! or |, inside or at the end of a word.
function tidy(text) {
  return text
    .replace(/(?<=[A-Z])[!|](?=[A-Z0-9\s.,:;)\-]|$)/g, 'I')
    .replace(/(?<=[a-z])[!|](?=[a-z])/g, 'l')
    .replace(/(?<=^|\s)[|](?=[A-Za-z])/g, 'I');
}

// Baseline from the pixels: the lowest row that still carries a good share of the ink (descenders
// such as p, q, y and commas only add a little ink below it). Dark text on a light ground only.
function inkBaseline(ctx, x0, y0, x1, y1) {
  const w = Math.round(x1 - x0);
  const hh = Math.round(y1 - y0) + 2;
  if (w < 2 || hh < 3) return null;
  const data = ctx.getImageData(Math.round(x0), Math.round(y0), w, hh).data;
  let max = 0;
  for (let i = 0; i < data.length; i += 4) max = Math.max(max, data[i] + data[i + 1] + data[i + 2]);
  const cut = max - 150;
  if (cut < 200) return null;
  const rows = new Array(hh).fill(0);
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (data[i] + data[i + 1] + data[i + 2] < cut) rows[y]++;
    }
  }
  const peak = Math.max(...rows);
  if (!peak) return null;
  for (let y = hh - 1; y >= 0; y--) if (rows[y] >= peak * 0.3) return Math.round(y0) + y + 1;
  return null;
}

// Start loading the engine in the background (e.g. when a PDF looks like a scan).
export function warmUpOcr() {
  getWorker().catch(() => {});
}

export function ocrLoaded() {
  return !!workerPromise;
}
