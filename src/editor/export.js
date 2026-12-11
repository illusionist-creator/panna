// Writes editor objects and form values into the original PDF with pdf-lib.
import { rgb, BlendMode, LineCapStyle, PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList, StandardFonts } from 'pdf-lib';
import { openPdfLib, fontCache, sanitizeForFont, withDisplaySpace, hexToRgb01, pdfjsLib, renderPageToPixels, closePdf } from '../pdf.js';
import { removeTextFromPage } from './redact.js';
import { inkPath } from './objects.js';
import fontkit from '@pdf-lib/fontkit';

const color = (hex) => rgb(...hexToRgb01(hex));

function applyForms(doc, changes, warnings) {
  if (!changes.size) return;
  const form = doc.getForm();
  let helv = null;
  for (const [name, value] of changes) {
    let field;
    try {
      field = form.getField(name);
    } catch {
      continue;
    }
    try {
      if (field instanceof PDFTextField) {
        helv ??= doc.embedStandardFont(StandardFonts.Helvetica);
        const { text, replaced } = sanitizeForFont(helv, String(value ?? ''));
        if (replaced) warnings.add('Some characters in form fields aren’t supported by the PDF’s standard font and were replaced with "?".');
        const max = field.getMaxLength();
        field.setText(max ? text.slice(0, max) : text);
      } else if (field instanceof PDFCheckBox) {
        value ? field.check() : field.uncheck();
      } else if (field instanceof PDFRadioGroup) {
        if (value && field.getOptions().includes(value)) field.select(value);
        else if (!value) field.clear();
      } else if (field instanceof PDFDropdown) {
        if (value) field.select(value);
        else field.clear();
      } else if (field instanceof PDFOptionList) {
        const vals = (Array.isArray(value) ? value : [value]).filter(Boolean);
        vals.length ? field.select(vals) : field.clear();
      }
    } catch (err) {
      console.warn('form field', name, err);
      warnings.add(`The form field "${name}" couldn't be filled.`);
    }
  }
}

// Fonts to try, in order, for one text object: the PDF's own font, the full copy from this
// computer, then the nearest standard font. Each entry: {font, has(codePoint)}.
async function fontChain(doc, o, registry, getFont, embedded, warnings) {
  const chain = [];
  const std = async (fam, b, i) => {
    const f = await getFont(fam, b, i);
    const set = new Set(f.getCharacterSet());
    return { font: f, has: (cp) => set.has(cp), standard: true };
  };
  const info = o.font ? registry.get(o.font) : null;
  if (info?.standard) {
    const key = `std:${info.standard}`;
    if (!embedded.has(key)) embedded.set(key, await doc.embedFont(info.standard));
    const f = embedded.get(key);
    const set = new Set(f.getCharacterSet());
    chain.push({ font: f, has: (cp) => set.has(cp) });
  } else if (info) {
    const tryEmbed = async (key, data, subset) => {
      if (embedded.has(key)) return embedded.get(key);
      let f = null;
      try {
        f = await doc.embedFont(data, { subset });
      } catch {
        if (subset) {
          try {
            f = await doc.embedFont(data, { subset: false });
          } catch {
            /* unusable */
          }
        }
      }
      if (!f) warnings.add(`The font "${info.name}" couldn’t be reused, so a similar standard font was used.`);
      embedded.set(key, f);
      return f;
    };
    if (info.data && info.charset) {
      const f = await tryEmbed(`sub:${info.id}`, info.data, false);
      if (f) chain.push({ font: f, has: (cp) => info.charset.has(cp) });
    }
    if (info.full) {
      const f = await tryEmbed(`full:${info.id}`, info.full.bytes, true);
      if (f) chain.push({ font: f, has: (cp) => info.full.charset.has(cp) });
    }
  }
  chain.push(await std(o.family, o.bold, o.italic));
  return { chain, info };
}

// Splits a line into runs, each drawn with the first font in the chain that has the glyphs.
function runsFor(line, chain) {
  const runs = [];
  const fellBack = new Set();
  for (const ch of line) {
    const cp = ch.codePointAt(0);
    let idx = chain.findIndex((c) => c.has(cp));
    let out = ch;
    if (idx < 0) {
      idx = chain.length - 1;
      out = '?';
      fellBack.add(ch);
    } else if (chain[idx].standard && chain.length > 1 && ch !== ' ') fellBack.add(ch);
    const last = runs[runs.length - 1];
    if (last && last.idx === idx) last.text += out;
    else runs.push({ idx, text: out });
  }
  return { runs, fellBack };
}

// Original lines that were replaced or deleted, per page: whiteouts made by "Edit text".
function removalPlan(objects) {
  const plan = new Map();
  for (const [pi, list] of objects) {
    const targets = list.filter((o) => o.type === 'rect' && o.kind === 'whiteout' && o.srcItem).map((o) => ({ ...o.srcItem, id: o.id }));
    if (targets.length) plan.set(pi, targets);
  }
  return plan;
}

// Renders the given pages of two PDFs and returns the pages whose pixels differ.
async function visiblyDifferent(bytesA, bytesB, pageIndices) {
  const open = (b) => pdfjsLib.getDocument({ data: b.slice(), isEvalSupported: false, standardFontDataUrl: `${import.meta.env.BASE_URL}pdfjs/standard_fonts/`, cMapUrl: `${import.meta.env.BASE_URL}pdfjs/cmaps/`, cMapPacked: true, wasmUrl: `${import.meta.env.BASE_URL}pdfjs/wasm/` }).promise;
  const [A, B] = await Promise.all([open(bytesA), open(bytesB)]);
  const bad = [];
  try {
    for (const pi of pageIndices) {
      const [pa, pb] = await Promise.all([A.getPage(pi + 1), B.getPage(pi + 1)]);
      const scale = Math.min(2, 2200 / Math.max(pa.view[2] - pa.view[0], pa.view[3] - pa.view[1]));
      const [ca, cb] = [await renderPageToPixels(pa, scale), await renderPageToPixels(pb, scale)];
      const da = ca.getContext('2d').getImageData(0, 0, ca.width, ca.height).data;
      const db = cb.getContext('2d').getImageData(0, 0, cb.width, cb.height).data;
      let diff = 0;
      if (da.length !== db.length) diff = Infinity;
      else for (let i = 0; i < da.length; i += 4) if (Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2])) > 40) diff++;
      ca.width = cb.width = 0;
      if (diff > 12) bad.push(pi);
    }
  } finally {
    closePdf(A);
    closePdf(B);
  }
  return bad;
}

// Saves the edited PDF. Where "Edit text" replaced or deleted a line, the original glyphs are
// taken out of the page too, but only if a render check shows nothing else on the page moved.
// Lines edited from a picture are covered; the picture itself still holds the old pixels.
function pictureNote(objects) {
  let n = 0;
  for (const list of objects.values()) n += list.filter((o) => o.kind === 'whiteout' && o.picText).length;
  return n ? [`${n} edited line${n === 1 ? ' was' : 's were'} part of a picture: the new text covers it, but the original picture is still inside the file.`] : [];
}

export async function exportPdf(opts) {
  const plan = removalPlan(opts.objects);
  if (!plan.size) {
    const r = await buildPdf(opts, null);
    return { ...r, warnings: [...r.warnings, ...pictureNote(opts.objects)], removedLines: 0, coveredLines: 0 };
  }
  let attempt = await buildPdf(opts, plan);
  const plain = await buildPdf(opts, null);
  const changedPages = [...attempt.removal].filter(([, r]) => r.changed).map(([pi]) => pi);
  const bad = changedPages.length ? await visiblyDifferent(plain.bytes, attempt.bytes, changedPages) : [];
  if (bad.length) {
    console.warn('text removal changed the look of pages', bad, '- keeping them covered only');
    bad.forEach((pi) => plan.delete(pi));
    attempt = plan.size ? await buildPdf(opts, plan) : { ...plain, removal: new Map() };
  }
  let removedLines = 0;
  let coveredLines = 0;
  for (const [pi, targets] of removalPlan(opts.objects)) {
    const r = attempt.removal.get(pi);
    targets.forEach((tg, k) => {
      const expected = [...(tg.str || '')].filter((c) => c.trim()).length;
      const got = r?.changed ? r.removed[k] : 0;
      if (got > 0 && got >= expected * 0.8) removedLines++;
      else coveredLines++;
    });
  }
  const warnings = attempt.warnings;
  if (coveredLines) warnings.push(`${coveredLines} edited line${coveredLines === 1 ? '' : 's'} could only be covered, not removed: the original words are still inside the file under the white box.`);
  return { bytes: attempt.bytes, warnings: [...warnings, ...pictureNote(opts.objects)], removedLines, coveredLines };
}

async function buildPdf({ bytes, name, objects, images, formChanges, flatten, baseline, registry }, plan) {
  const warnings = new Set();
  const doc = await openPdfLib(bytes, name);
  const removal = new Map();
  if (plan) {
    const pages = doc.getPages();
    for (const [pi, targets] of plan) {
      if (!pages[pi]) continue;
      try {
        const r = removeTextFromPage(doc, pages[pi], targets);
        if (r) removal.set(pi, r);
      } catch (err) {
        console.warn('text removal skipped on page', pi + 1, err);
      }
    }
  }
  applyForms(doc, formChanges, warnings);
  if (flatten) {
    try {
      doc.getForm().flatten();
    } catch (err) {
      console.warn(err);
      warnings.add('The form could not be flattened, so its fields stay editable.');
    }
  }

  doc.registerFontkit(fontkit);
  const getFont = fontCache(doc);
  const embedded = new Map();
  const pages = doc.getPages();

  for (const [pi, list] of objects) {
    if (!list.length || !pages[pi]) continue;
    // Embedding is async, drawing is sync: prepare everything first.
    const prepared = [];
    for (const o of list) {
      if (o.type === 'text') {
        if (!o.text.trim()) continue;
        const { chain, info } = await fontChain(doc, o, registry, getFont, embedded, warnings);
        const lines = o.text.replace(/\t/g, '    ').split('\n').map((line) => {
          const { runs, fellBack } = runsFor(line, chain);
          if (fellBack.size) {
            const what = [...fellBack].join(' ');
            warnings.add(
              info && !info.standard
                ? `These letters aren’t in the PDF’s copy of ${info.name}, so they use a similar standard font: ${what}`
                : `These characters can’t be written with the standard PDF fonts and became "?": ${what}`,
            );
          }
          return runs;
        });
        prepared.push({ o, chain, lines });
      } else if (o.type === 'image') {
        const im = images.get(o.img);
        if (!im) continue;
        if (!embedded.has(o.img)) embedded.set(o.img, im.kind === 'png' ? await doc.embedPng(im.bytes) : await doc.embedJpg(im.bytes));
        prepared.push({ o, image: embedded.get(o.img) });
      } else prepared.push({ o });
    }

    withDisplaySpace(pages[pi], ({ H }) => {
      const page = pages[pi];
      for (const { o, chain, lines, image } of prepared) {
        const op = o.opacity ?? 1;
        switch (o.type) {
          case 'text': {
            const ratio = o.base ?? baseline[o.family] ?? 0.94;
            lines.forEach((runs, i) => {
              const y = H - (o.y + i * o.size * 1.2 + o.size * ratio);
              let x = o.x;
              for (const run of runs) {
                const { font } = chain[run.idx];
                if (run.text.trim()) page.drawText(run.text, { x, y, size: o.size, font, color: color(o.color), opacity: op });
                x += font.widthOfTextAtSize(run.text, o.size);
              }
            });
            break;
          }
          case 'rect': {
            const base = { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h };
            if (o.kind === 'highlight') page.drawRectangle({ ...base, color: color(o.fill), opacity: op, blendMode: BlendMode.Multiply });
            else if (o.kind === 'whiteout') page.drawRectangle({ ...base, color: color(o.fill) });
            else {
              if (!o.fill && !(o.stroke && o.strokeWidth)) break;
              const opts = { ...base, opacity: op, borderOpacity: op };
              if (o.fill) opts.color = color(o.fill);
              if (o.stroke && o.strokeWidth) {
                opts.borderColor = color(o.stroke);
                opts.borderWidth = o.strokeWidth;
              }
              page.drawRectangle(opts);
            }
            break;
          }
          case 'ellipse': {
            if (!o.fill && !(o.stroke && o.strokeWidth)) break;
            const opts = { x: o.x + o.w / 2, y: H - o.y - o.h / 2, xScale: o.w / 2, yScale: o.h / 2, opacity: op, borderOpacity: op };
            if (o.fill) opts.color = color(o.fill);
            if (o.stroke && o.strokeWidth) {
              opts.borderColor = color(o.stroke);
              opts.borderWidth = o.strokeWidth;
            }
            page.drawEllipse(opts);
            break;
          }
          case 'ink': {
            // drawSvgPath flips y itself, so draw the path in y-down coordinates from the top-left.
            page.drawSvgPath(inkPath(o), { x: o.x, y: H - o.y, borderColor: color(o.color), borderWidth: o.strokeWidth, borderOpacity: op, borderLineCap: LineCapStyle.Round });
            break;
          }
          case 'line':
            page.drawLine({ start: { x: o.x1, y: H - o.y1 }, end: { x: o.x2, y: H - o.y2 }, thickness: o.strokeWidth, color: color(o.color), opacity: op, lineCap: LineCapStyle.Round });
            break;
          case 'image':
            page.drawImage(image, { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h, opacity: op });
            break;
        }
      }
    });
  }
  const out = await doc.save({ useObjectStreams: true });
  return { bytes: out, warnings: [...warnings], removal };
}
