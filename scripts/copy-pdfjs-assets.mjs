// Copies the pdf.js font/cmap/wasm assets and the OCR engine into public/ so they ship with the
// static build and nothing is fetched from a third-party CDN at runtime.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');

const pdfjs = join(root, 'public', 'pdfjs');
mkdirSync(pdfjs, { recursive: true });
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  const from = join(nm, 'pdfjs-dist', dir);
  if (existsSync(from)) cpSync(from, join(pdfjs, dir), { recursive: true });
}

// OCR (reading text that is stored as pictures): only the LSTM builds are used.
const ocr = join(root, 'public', 'ocr');
mkdirSync(join(ocr, 'core'), { recursive: true });
mkdirSync(join(ocr, 'lang'), { recursive: true });
cpSync(join(nm, 'tesseract.js', 'dist', 'worker.min.js'), join(ocr, 'worker.min.js'));
for (const v of ['lstm', 'simd-lstm', 'relaxedsimd-lstm']) {
  cpSync(join(nm, 'tesseract.js-core', `tesseract-core-${v}.wasm.js`), join(ocr, 'core', `tesseract-core-${v}.wasm.js`));
}
cpSync(join(nm, '@tesseract.js-data', 'eng', '4.0.0_best_int', 'eng.traineddata.gz'), join(ocr, 'lang', 'eng.traineddata.gz'));
console.log('pdf.js and OCR assets copied to public/');
