// Writes editor objects and form values into the original PDF with pdf-lib.
import { rgb, BlendMode, LineCapStyle, PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList, StandardFonts, PDFDocument, PDFName, PDFDict, PDFArray, PDFNumber, PDFStream, PDFRef } from 'pdf-lib';
import { openPdfLib, fontCache, sanitizeForFont, withDisplaySpace, hexToRgb01, pdfjsLib, renderPageToPixels, closePdf } from '../pdf.js';
import { removeTextFromPage, imageDraws } from './redact.js';
import { matchFill, solidFill } from './fill.js';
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

const isWhiteout = (o) => o.type === 'rect' && o.kind === 'whiteout';

// Text to take out of the file, per page: {targets: original lines replaced or deleted with
// "Edit text", boxes: user-space boxes of whiteouts set to erase permanently}.
function removalPlan(objects, eraseBoxes) {
  const plan = new Map();
  for (const [pi, list] of objects) {
    const targets = list.filter((o) => isWhiteout(o) && o.srcItem).map((o) => ({ ...o.srcItem, id: o.id }));
    const boxes = eraseBoxes.get(pi) || [];
    if (targets.length || boxes.length) plan.set(pi, { targets, boxes });
  }
  return plan;
}

const openForRender = (b) => pdfjsLib.getDocument({ data: b.slice(), isEvalSupported: false, standardFontDataUrl: `${import.meta.env.BASE_URL}pdfjs/standard_fonts/`, cMapUrl: `${import.meta.env.BASE_URL}pdfjs/cmaps/`, cMapPacked: true, wasmUrl: `${import.meta.env.BASE_URL}pdfjs/wasm/` }).promise;

// ---------- match-background patches and permanent erase ----------

const canvasBlob = (c, type, q) => new Promise((res) => c.toBlob((b) => res(b), type, q));
const blobBytes = async (b) => new Uint8Array(await b.arrayBuffer());

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// One rectangle of an RGBA image as PNG or JPEG, whichever is smaller.
async function encodePatch(img, r) {
  const c = document.createElement('canvas');
  c.width = r.w;
  c.height = r.h;
  c.getContext('2d').putImageData(img, -r.x, -r.y, r.x, r.y, r.w, r.h);
  const png = await canvasBlob(c, 'image/png');
  const jpg = await canvasBlob(c, 'image/jpeg', 0.92);
  c.width = 0;
  return png.size <= jpg.size * 1.3 ? { bytes: await blobBytes(png), kind: 'png' } : { bytes: await blobBytes(jpg), kind: 'jpg' };
}

const mulM = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const sameM = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1e-3 * Math.max(1, Math.abs(v), Math.abs(b[i])));

// Every picture pdf.js paints on the page, with its placement in user space.
async function picturePaints(page) {
  const OPS = pdfjsLib.OPS;
  const ops = await page.getOperatorList();
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  let depth = 0;
  const out = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mulM(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      depth++;
      stack.push(ctm);
      if (Array.isArray(args?.[0]) && args[0].length === 6) ctm = mulM(ctm, args[0]);
    } else if (fn === OPS.paintFormXObjectEnd) {
      depth--;
      ctm = stack.pop() || ctm;
    } else if (fn === OPS.paintImageXObject) out.push({ objId: args[0], ctm: [...ctm], nested: depth > 0 });
    else if (fn === OPS.paintInlineImageXObject || fn === OPS.paintImageXObjectRepeat || fn === OPS.paintInlineImageXObjectGroup) out.push({ ctm: [...ctm], nested: true });
  }
  return out;
}

// Does the picture placed by ctm (unit square) overlap the user-space box?
function overlaps(ctm, b) {
  const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => [ctm[0] * u + ctm[2] * v + ctm[4], ctm[1] * u + ctm[3] * v + ctm[5]]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return Math.max(...xs) > b.left && Math.min(...xs) < b.right && Math.max(...ys) > b.bottom && Math.min(...ys) < b.top;
}

// The user-space box in the picture's own pixels (row 0 at the top).
function boxInPicture(ctm, b, W, H) {
  const [a, bb, c, d, e, f] = ctm;
  const det = a * d - bb * c;
  if (!det) return null;
  const pts = [[b.left, b.bottom], [b.right, b.bottom], [b.left, b.top], [b.right, b.top]].map(([X, Y]) => {
    const u = (d * (X - e) - c * (Y - f)) / det;
    const v = (-bb * (X - e) + a * (Y - f)) / det;
    return [u * W, (1 - v) * H];
  });
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

// pdf.js's decoded copy of a picture, as RGBA ImageData.
async function decodedPicture(page, objId) {
  const store = String(objId).startsWith('g_') ? page.commonObjs : page.objs;
  const d = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 20000);
    try {
      store.get(objId, (v) => {
        clearTimeout(t);
        resolve(v);
      });
    } catch {
      clearTimeout(t);
      resolve(null);
    }
  });
  if (!d?.width || !d?.height) return null;
  const { width: w, height: h } = d;
  if (d.bitmap) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(d.bitmap, 0, 0);
    const im = ctx.getImageData(0, 0, w, h);
    c.width = 0;
    return im;
  }
  const src = d.data;
  if (!src) return null;
  const out = new ImageData(w, h);
  const o = out.data;
  if (d.kind === 3) o.set(src.subarray(0, w * h * 4));
  else if (d.kind === 2) {
    for (let i = 0, j = 0; i < w * h; i++, j += 3) {
      o[i * 4] = src[j];
      o[i * 4 + 1] = src[j + 1];
      o[i * 4 + 2] = src[j + 2];
      o[i * 4 + 3] = 255;
    }
  } else if (d.kind === 1) {
    const row = (w + 7) >> 3;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = (src[y * row + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
        const p = (y * w + x) * 4;
        o[p] = o[p + 1] = o[p + 2] = v;
        o[p + 3] = 255;
      }
    }
  } else return null;
  return out;
}

const lastFilter = (dict) => {
  const f = dict.lookup(PDFName.of('Filter'));
  const n = f instanceof PDFArray ? f.lookup(f.size() - 1) : f;
  return n instanceof PDFName ? n.asString().slice(1) : '';
};

// Re-encodes a repainted picture close to how it was stored: JPEG stays JPEG, black-and-white
// stays 1 bit, grey stays grey.
async function encodePicture(im, dict) {
  const { width: w, height: h, data } = im;
  const n = w * h;
  const filter = lastFilter(dict);
  const bpcObj = dict.lookup(PDFName.of('BitsPerComponent'));
  const bpc = bpcObj instanceof PDFNumber ? bpcObj.asNumber() : 8;
  let gray = true;
  for (let i = 0; i < n * 4; i += 4) {
    if (data[i] !== data[i + 1] || data[i] !== data[i + 2]) {
      gray = false;
      break;
    }
  }
  if (filter === 'DCTDecode' || filter === 'JPXDecode') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const opaque = new ImageData(new Uint8ClampedArray(data), w, h);
    for (let i = 3; i < opaque.data.length; i += 4) opaque.data[i] = 255;
    c.getContext('2d').putImageData(opaque, 0, 0);
    const bytes = await blobBytes(await canvasBlob(c, 'image/jpeg', 0.92));
    c.width = 0;
    return { bytes, filter: 'DCTDecode', cs: 'DeviceRGB', bpc: 8, width: w, height: h };
  }
  if (bpc === 1 && gray) {
    const row = (w + 7) >> 3;
    const packed = new Uint8Array(row * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4] >= 128) packed[y * row + (x >> 3)] |= 0x80 >> (x & 7);
    return { bytes: await deflate(packed), filter: 'FlateDecode', cs: 'DeviceGray', bpc: 1, width: w, height: h };
  }
  const raw = new Uint8Array(gray ? n : n * 3);
  if (gray) for (let i = 0; i < n; i++) raw[i] = data[i * 4];
  else for (let i = 0, j = 0; i < n; i++, j += 3) {
    raw[j] = data[i * 4];
    raw[j + 1] = data[i * 4 + 1];
    raw[j + 2] = data[i * 4 + 2];
  }
  return { bytes: await deflate(raw), filter: 'FlateDecode', cs: gray ? 'DeviceGray' : 'DeviceRGB', bpc: 8, width: w, height: h };
}

const hexRgb = (hex) => hexToRgb01(hex).map((v) => Math.round(v * 255));

// Work done once per save, shared by every build attempt:
//  - patches: id -> {bytes, kind, x, y, w, h}: the picture for each "match background" whiteout
//  - eraseBoxes: page -> user-space boxes of whiteouts set to erase permanently
//  - imageEdits: page -> [{name, bytes, filter, cs, bpc, width, height}]: repainted pictures
//  - erasedIds: erase whiteouts whose pictures were all repainted; missed: those that weren't
//  - bare: id -> {pi, needsText}: erase + match whiteouts that need no cover once erased, because
//    nothing shows in the box any more (needsText: only if the text under it is removed too)
async function prepareFills({ bytes, name, objects }) {
  const res = { patches: new Map(), eraseBoxes: new Map(), imageEdits: new Map(), erasedIds: new Set(), missed: 0, bare: new Map() };
  const todo = [...objects].filter(([, list]) => list.some((o) => isWhiteout(o) && (o.match || o.erase) && o.w > 0 && o.h > 0));
  if (!todo.length) return res;
  const pdf = await openForRender(bytes);
  let lib = null;
  try {
    for (const [pi, list] of todo) {
      const page = await pdf.getPage(pi + 1);
      const vp = page.getViewport({ scale: 1 });

      const matches = list.filter((o) => isWhiteout(o) && o.match && o.w > 0 && o.h > 0);
      if (matches.length) {
        const s = Math.min(4, Math.max(2, 3000 / Math.max(vp.width, vp.height)));
        const canvas = await renderPageToPixels(page, s);
        const img = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
        canvas.width = 0;
        for (const o of matches) {
          const r = matchFill(img, { x: o.x * s, y: o.y * s, w: o.w * s, h: o.h * s });
          if (r) res.patches.set(o.id, { ...(await encodePatch(img, r)), x: r.x / s, y: r.y / s, w: r.w / s, h: r.h / s });
        }
      }

      const erasers = list
        .filter((o) => isWhiteout(o) && o.erase && o.w > 0 && o.h > 0)
        .map((o) => {
          const a = vp.convertToPdfPoint(o.x, o.y);
          const b = vp.convertToPdfPoint(o.x + o.w, o.y + o.h);
          return { o, failed: false, left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]), bottom: Math.min(a[1], b[1]), top: Math.max(a[1], b[1]) };
        });
      if (!erasers.length) continue;
      res.eraseBoxes.set(pi, erasers.map(({ left, right, bottom, top }) => ({ left, right, bottom, top })));

      const paints = (await picturePaints(page)).filter((p) => erasers.some((b) => overlaps(p.ctm, b)));
      if (paints.length) {
        lib ??= await openPdfLib(bytes, name);
        const found = imageDraws(lib, lib.getPage(pi));
        const groups = new Map(); // picture name -> {draw, paints}
        for (const p of paints) {
          const draw = !p.nested && p.objId != null ? found?.draws.find((d) => sameM(d.ctm, p.ctm)) : null;
          if (!draw) {
            erasers.filter((b) => overlaps(p.ctm, b)).forEach((b) => (b.failed = true));
            continue;
          }
          if (!groups.has(draw.name)) groups.set(draw.name, { draw, paints: [] });
          groups.get(draw.name).paints.push(p);
        }
        const edits = [];
        for (const { draw, paints: ps } of groups.values()) {
          const hitBy = erasers.filter((b) => ps.some((p) => overlaps(p.ctm, b)));
          try {
            const im = await decodedPicture(page, ps[0].objId);
            if (!im) throw new Error('picture could not be decoded');
            let changed = false;
            for (const p of ps) {
              for (const b of hitBy) {
                if (!overlaps(p.ctm, b)) continue;
                const r = boxInPicture(p.ctm, b, im.width, im.height);
                if (!r) continue;
                const done = b.o.match ? matchFill(im, r) || solidFill(im, r, hexRgb(b.o.fill || '#ffffff')) : solidFill(im, r, hexRgb(b.o.fill || '#ffffff'));
                if (done) changed = true;
              }
            }
            if (changed) edits.push({ name: draw.name, ...(await encodePicture(im, draw.dict)) });
          } catch (err) {
            console.warn('could not erase from picture', draw.name, err);
            hitBy.forEach((b) => (b.failed = true));
          }
        }
        if (edits.length) {
          res.imageEdits.set(pi, edits);
          await findBareBoxes(res, bytes, name, pi, edits, erasers.filter((b) => b.o.match && !b.failed));
        }
      }
      for (const b of erasers) {
        if (b.failed) res.missed++;
        else res.erasedIds.add(b.o.id);
      }
    }
  } finally {
    closePdf(pdf);
  }
  return res;
}

// Renders the page as it will be once erased (pictures repainted, text inside the boxes
// removed) and notes the match-background boxes where nothing shows any more: those need no
// cover, so the repainted picture is seen as it is (a cover rendered at another resolution
// never lines up perfectly with fine patterns).
async function findBareBoxes(res, bytes, name, pi, edits, boxes) {
  if (!boxes.length) return;
  let pdf = null;
  try {
    const lib = await openPdfLib(bytes, name);
    const page = lib.getPage(pi);
    if (!applyImageEdits(lib, page, edits)) return;
    const needsText = !!removeTextFromPage(lib, page, [], { inside: boxes.map(({ left, right, bottom, top }) => ({ left, right, bottom, top })) })?.changed;
    const one = await PDFDocument.create();
    const [copy] = await one.copyPages(lib, [pi]);
    one.addPage(copy);
    pdf = await openForRender(await one.save());
    const pg = await pdf.getPage(1);
    const vp = pg.getViewport({ scale: 1 });
    const s = Math.min(3, Math.max(1.5, 2000 / Math.max(vp.width, vp.height)));
    const canvas = await renderPageToPixels(pg, s);
    const img = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    for (const b of boxes) {
      const o = b.o;
      if (looksBlank(img, { x: o.x * s, y: o.y * s, w: o.w * s, h: o.h * s })) res.bare.set(o.id, { pi, needsText });
    }
  } catch (err) {
    console.warn('could not check erased boxes', err);
  } finally {
    if (pdf) closePdf(pdf);
  }
}

// Does the inside of the rect look like its surroundings (no marks left)?
function looksBlank(img, rect) {
  const { data, width: W, height: H } = img;
  const x0 = Math.max(0, Math.floor(rect.x) + 1);
  const y0 = Math.max(0, Math.floor(rect.y) + 1);
  const x1 = Math.min(W, Math.ceil(rect.x + rect.w) - 1);
  const y1 = Math.min(H, Math.ceil(rect.y + rect.h) - 1);
  if (x1 <= x0 || y1 <= y0) return false;
  // A thick ring, so sparse patterns (dots, thin stripes) show up in it fairly.
  const r = Math.max(10, Math.min(28, Math.round(Math.min(x1 - x0, y1 - y0) * 0.5)));
  const lum = (X, Y) => {
    const p = (Y * W + X) * 4;
    return 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  };
  const inside = [];
  const ring = [];
  for (let Y = Math.max(0, y0 - r); Y < Math.min(H, y1 + r); Y++) {
    for (let X = Math.max(0, x0 - r); X < Math.min(W, x1 + r); X++) {
      const inRect = X >= x0 && X < x1 && Y >= y0 && Y < y1;
      const near = X >= x0 - 2 && X < x1 + 2 && Y >= y0 - 2 && Y < y1 + 2;
      if (inRect) inside.push(lum(X, Y));
      else if (!near) ring.push(lum(X, Y));
    }
  }
  if (!ring.length || !inside.length) return false;
  const stats = (a) => {
    let m = 0;
    for (const v of a) m += v;
    m /= a.length;
    let v2 = 0;
    for (const v of a) v2 += (v - m) ** 2;
    return { m, v: v2 / a.length };
  };
  const A = stats(inside);
  const B = stats(ring);
  const dark = (a) => a.filter((v) => v < B.m - 60).length / a.length;
  return Math.abs(A.m - B.m) <= 12 && A.v <= B.v * 1.6 + 40 && dark(inside) <= dark(ring) * 1.5 + 0.004;
}

// Swaps repainted pictures into the page. The page gets its own copy of its resources, so
// other pages sharing them keep the original pictures.
function applyImageEdits(doc, page, edits) {
  const res = page.node.Resources();
  const xo = res?.lookup(PDFName.of('XObject'));
  if (!(res instanceof PDFDict) || !(xo instanceof PDFDict)) return false;
  const newRes = res.clone(doc.context);
  const newXo = xo.clone(doc.context);
  for (const e of edits) {
    const orig = doc.context.lookup(xo.get(PDFName.of(e.name)));
    const dict = { Type: 'XObject', Subtype: 'Image', Width: e.width, Height: e.height, ColorSpace: e.cs, BitsPerComponent: e.bpc, Filter: e.filter };
    if (orig instanceof PDFStream) {
      for (const k of ['SMask', 'Interpolate', 'Intent']) {
        const v = orig.dict.get(PDFName.of(k));
        if (v) dict[k] = v;
      }
      const m = orig.dict.get(PDFName.of('Mask'));
      if (m && doc.context.lookup(m) instanceof PDFStream) dict.Mask = m;
    }
    newXo.set(PDFName.of(e.name), doc.context.register(doc.context.stream(e.bytes, dict)));
  }
  newRes.set(PDFName.of('XObject'), newXo);
  page.node.set(PDFName.of('Resources'), newRes);
  return true;
}

// pdf-lib writes every object it loaded, even ones nothing points to any more, such as a
// picture or text stream that was just replaced. Leaving those in would keep erased content
// inside the file, so drop everything that can't be reached from the document's root.
function dropUnreachable(doc) {
  const ctx = doc.context;
  const seen = new Set();
  const todo = [];
  const visit = (v) => {
    if (!v) return;
    if (v instanceof PDFRef) {
      if (seen.has(v.tag)) return;
      seen.add(v.tag);
      todo.push(ctx.lookup(v));
    } else todo.push(v);
  };
  const t = ctx.trailerInfo;
  [t.Root, t.Info, t.Encrypt].forEach(visit);
  while (todo.length) {
    const v = todo.pop();
    if (v instanceof PDFStream) visit(v.dict);
    else if (v instanceof PDFDict) for (const [, x] of v.entries()) visit(x);
    else if (v instanceof PDFArray) for (const x of v.asArray()) visit(x);
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.tag)) ctx.delete(ref);
}

// Renders the given pages of two PDFs and returns the pages whose pixels differ.
async function visiblyDifferent(bytesA, bytesB, pageIndices) {
  const [A, B] = await Promise.all([openForRender(bytesA), openForRender(bytesB)]);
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
function pictureNote(objects, fills) {
  let n = 0;
  for (const list of objects.values()) n += list.filter((o) => o.kind === 'whiteout' && o.picText && !fills.erasedIds.has(o.id)).length;
  const out = n ? [`${n} edited line${n === 1 ? ' was' : 's were'} part of a picture that couldn’t be repainted: the new text covers it, but the original picture is still inside the file.`] : [];
  const m = fills.missed - n;
  if (m > 0) out.push(`${m} area${m === 1 ? '' : 's'} set to erase permanently ${m === 1 ? 'is' : 'are'} only covered: the picture underneath couldn’t be changed, so it still holds the original.`);
  return out;
}

export async function exportPdf(opts) {
  const fills = await prepareFills(opts);
  const picIds = new Set([...opts.objects.values()].flat().filter((o) => o.picText).map((o) => o.id));
  const erasedLines = [...fills.erasedIds].filter((id) => picIds.has(id)).length;
  const erasedAreas = fills.erasedIds.size - erasedLines;
  const plan = removalPlan(opts.objects, fills.eraseBoxes);
  if (!plan.size) {
    const bare = new Set([...fills.bare].filter(([, b]) => !b.needsText).map(([id]) => id));
    const r = await buildPdf(opts, null, fills, bare);
    return { ...r, warnings: [...r.warnings, ...pictureNote(opts.objects, fills)], removedLines: 0, coveredLines: 0, erasedAreas, erasedLines };
  }
  let attempt = await buildPdf(opts, plan, fills);
  const plain = await buildPdf(opts, null, fills);
  const changedPages = [...attempt.removal].filter(([, r]) => r.changed).map(([pi]) => pi);
  const bad = changedPages.length ? await visiblyDifferent(plain.bytes, attempt.bytes, changedPages) : [];
  if (bad.length) {
    console.warn('text removal changed the look of pages', bad, '- keeping them covered only');
    bad.forEach((pi) => plan.delete(pi));
    attempt = plan.size ? await buildPdf(opts, plan, fills) : { ...plain, removal: new Map() };
  }
  // Drop the cover on erased boxes where nothing shows any more, if their text really went.
  const bare = new Set();
  for (const [id, { pi, needsText }] of fills.bare) if (!needsText || (plan.has(pi) && attempt.removal.get(pi)?.changed)) bare.add(id);
  if (bare.size) {
    const removal = attempt.removal;
    attempt = { ...(await buildPdf(opts, plan.size ? plan : null, fills, bare)), removal };
  }
  let removedLines = 0;
  let coveredLines = 0;
  for (const [pi, { targets }] of removalPlan(opts.objects, fills.eraseBoxes)) {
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
  return { bytes: attempt.bytes, warnings: [...warnings, ...pictureNote(opts.objects, fills)], removedLines, coveredLines, erasedAreas, erasedLines };
}

async function buildPdf({ bytes, name, objects, images, formChanges, flatten, baseline, registry }, plan, fills, bare = new Set()) {
  const warnings = new Set();
  const doc = await openPdfLib(bytes, name);
  const removal = new Map();
  for (const [pi, edits] of fills.imageEdits) {
    const page = doc.getPages()[pi];
    try {
      if (page && !applyImageEdits(doc, page, edits)) throw new Error('page resources not found');
    } catch (err) {
      console.warn('picture repaint skipped on page', pi + 1, err);
      warnings.add('A picture couldn’t be repainted, so an erased area there is only covered.');
    }
  }
  if (plan) {
    const pages = doc.getPages();
    for (const [pi, { targets, boxes }] of plan) {
      if (!pages[pi]) continue;
      let removed = targets.map(() => 0);
      let changed = false;
      try {
        if (targets.length) {
          const r = removeTextFromPage(doc, pages[pi], targets);
          if (r) {
            removed = r.removed;
            changed = r.changed;
          }
        }
        if (boxes.length) changed = !!removeTextFromPage(doc, pages[pi], [], { inside: boxes })?.changed || changed;
      } catch (err) {
        console.warn('text removal skipped on page', pi + 1, err);
      }
      removal.set(pi, { removed, changed });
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
      } else if (isWhiteout(o) && bare.has(o.id)) {
        continue; // erased for real and nothing left to hide
      } else if (isWhiteout(o) && o.match && fills.patches.has(o.id)) {
        const patch = fills.patches.get(o.id);
        prepared.push({ o, patch, image: patch.kind === 'png' ? await doc.embedPng(patch.bytes) : await doc.embedJpg(patch.bytes) });
      } else prepared.push({ o });
    }

    withDisplaySpace(pages[pi], ({ H }) => {
      const page = pages[pi];
      for (const { o, chain, lines, image, patch } of prepared) {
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
            else if (o.kind === 'whiteout' && patch) page.drawImage(image, { x: patch.x, y: H - patch.y - patch.h, width: patch.w, height: patch.h });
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
  await doc.flush();
  dropUnreachable(doc);
  const out = await doc.save({ useObjectStreams: true });
  return { bytes: out, warnings: [...warnings], removal };
}
