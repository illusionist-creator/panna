// Removes the original text behind edited lines from a page's content stream, so the old
// words are really gone (not just covered). Works glyph by glyph: it interprets the text
// operators, finds the glyphs that sit inside each target line, and rewrites those show
// operators with an equal-width gap so every other glyph keeps its exact position.
//
// Anything it can't handle safely (unknown font encodings, text inside form XObjects,
// missing widths) is simply left alone; the caller still covers it with whiteout and
// double-checks the result by rendering.
import { PDFName, PDFDict, PDFArray, PDFNumber, PDFRawStream, PDFStream, decodePDFRawStream } from 'pdf-lib';
import { Font as StdFont, Encodings } from '@pdf-lib/standard-fonts';

// ---------- small matrix helpers (PDF order: [a b c d e f]) ----------
const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// ---------- tokenizer over a latin1 string (one char per byte) ----------
const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set('()<>[]{}/%'.split('').map((c) => c.charCodeAt(0)));

function tokenize(s) {
  const out = []; // {type, value, start, end}
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (WS.has(c)) {
      i++;
      continue;
    }
    const start = i;
    if (c === 37) {
      // % comment
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
      continue;
    }
    if (c === 40) {
      // ( literal string )
      let depth = 1;
      let str = '';
      i++;
      while (i < n && depth > 0) {
        let ch = s[i];
        if (ch === '\\') {
          i++;
          ch = s[i];
          const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
          if (ch in map) {
            str += map[ch];
            i++;
          } else if (ch >= '0' && ch <= '7') {
            let oct = '';
            while (oct.length < 3 && s[i] >= '0' && s[i] <= '7') oct += s[i++];
            str += String.fromCharCode(parseInt(oct, 8) & 255);
          } else if (ch === '\r') {
            i++;
            if (s[i] === '\n') i++;
          } else if (ch === '\n') i++;
          else {
            str += ch ?? '';
            i++;
          }
          continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        str += ch;
        i++;
      }
      out.push({ type: 'str', value: str, start, end: i });
      continue;
    }
    if (c === 60 && s[i + 1] === '<') {
      out.push({ type: 'dictStart', start, end: i + 2 });
      i += 2;
      continue;
    }
    if (c === 62 && s[i + 1] === '>') {
      out.push({ type: 'dictEnd', start, end: i + 2 });
      i += 2;
      continue;
    }
    if (c === 60) {
      // <hex>
      const close = s.indexOf('>', i);
      if (close < 0) throw new Error('bad hex string');
      let hex = s.slice(i + 1, close).replace(/[^0-9a-fA-F]/g, '');
      if (hex.length % 2) hex += '0';
      let str = '';
      for (let k = 0; k < hex.length; k += 2) str += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
      i = close + 1;
      out.push({ type: 'str', value: str, start, end: i });
      continue;
    }
    if (c === 91 || c === 93 || c === 123 || c === 125) {
      out.push({ type: c === 91 ? 'arrStart' : c === 93 ? 'arrEnd' : 'brace', start, end: i + 1 });
      i++;
      continue;
    }
    if (c === 47) {
      i++;
      while (i < n && !WS.has(s.charCodeAt(i)) && !DELIM.has(s.charCodeAt(i))) i++;
      out.push({ type: 'name', value: s.slice(start + 1, i).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), start, end: i });
      continue;
    }
    while (i < n && !WS.has(s.charCodeAt(i)) && !DELIM.has(s.charCodeAt(i))) i++;
    if (i === start) {
      i++; // stray delimiter such as ')' — skip it
      continue;
    }
    const word = s.slice(start, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) out.push({ type: 'num', value: parseFloat(word), start, end: i });
    else {
      out.push({ type: 'op', value: word, start, end: i });
      if (word === 'ID') {
        // inline image data: skip binary until whitespace + EI + delimiter
        let j = i + 1;
        const re = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r \/\[\]<>()%]|$)/g;
        re.lastIndex = j;
        const m = re.exec(s);
        if (!m) throw new Error('unterminated inline image');
        j = m.index + 1;
        out.push({ type: 'op', value: 'EI', start: j, end: j + 2 });
        i = j + 2;
      }
    }
  }
  return out;
}

// Groups tokens into operations: {op, args, start, end}. Arrays become JS arrays.
function operations(tokens) {
  const ops = [];
  let args = [];
  let argStart = -1;
  const stack = [];
  for (const t of tokens) {
    if (t.type === 'arrStart' || t.type === 'dictStart') {
      if (argStart < 0) argStart = t.start;
      stack.push({ kind: t.type, items: [], start: t.start });
      continue;
    }
    if (t.type === 'arrEnd' || t.type === 'dictEnd') {
      const top = stack.pop();
      if (!top) continue;
      const value = { type: top.kind === 'arrStart' ? 'array' : 'dict', value: top.items, start: top.start, end: t.end };
      if (stack.length) stack[stack.length - 1].items.push(value);
      else args.push(value);
      continue;
    }
    if (stack.length) {
      stack[stack.length - 1].items.push(t);
      continue;
    }
    if (t.type === 'op') {
      ops.push({ op: t.value, args, start: argStart >= 0 ? argStart : t.start, end: t.end });
      args = [];
      argStart = -1;
      continue;
    }
    if (argStart < 0) argStart = t.start;
    args.push(t);
  }
  return ops;
}

// ---------- fonts ----------
const STD_ALIASES = [
  [/^(helvetica|arial)(mt)?$/i, 'Helvetica'],
  [/^(helvetica|arial)(mt)?[-,]?(bold)(mt)?$/i, 'Helvetica-Bold'],
  [/^(helvetica|arial)(mt)?[-,]?(italic|oblique)(mt)?$/i, 'Helvetica-Oblique'],
  [/^(helvetica|arial)(mt)?[-,]?(bold)(italic|oblique)(mt)?$/i, 'Helvetica-BoldOblique'],
  [/^(times(-roman)?|timesnewroman(psmt)?)$/i, 'Times-Roman'],
  [/^(times|timesnewroman)(ps)?[-,]?(bold)(mt)?$/i, 'Times-Bold'],
  [/^(times|timesnewroman)(ps)?[-,]?(italic)(mt)?$/i, 'Times-Italic'],
  [/^(times|timesnewroman)(ps)?[-,]?(bolditalic)(mt)?$/i, 'Times-BoldItalic'],
  [/^(courier|couriernew)(psmt)?$/i, 'Courier'],
  [/^(courier|couriernew)(ps)?[-,]?(bold)(mt)?$/i, 'Courier-Bold'],
  [/^(courier|couriernew)(ps)?[-,]?(italic|oblique)(mt)?$/i, 'Courier-Oblique'],
  [/^(courier|couriernew)(ps)?[-,]?(bold)(italic|oblique)(mt)?$/i, 'Courier-BoldOblique'],
  [/^symbol$/i, 'Symbol'],
  [/^zapfdingbats$/i, 'ZapfDingbats'],
];
let winAnsiNames = null;
function winAnsiCodeToName() {
  if (winAnsiNames) return winAnsiNames;
  winAnsiNames = new Map();
  for (const cp of Encodings.WinAnsi.supportedCodePoints) {
    const { code, name } = Encodings.WinAnsi.encodeUnicodeCodePoint(cp);
    if (!winAnsiNames.has(code)) winAnsiNames.set(code, name);
  }
  return winAnsiNames;
}

// Like dict.lookupMaybe, but returns undefined (instead of throwing) when the type differs.
const get = (dict, key, type) => {
  if (!dict) return undefined;
  const v = dict.lookup(PDFName.of(key));
  return v instanceof type ? v : undefined;
};

const num = (doc, obj) => {
  const v = obj instanceof PDFNumber ? obj : doc.context.lookup(obj);
  return v instanceof PDFNumber ? v.asNumber() : null;
};

// Returns {codeLength, width(code) -> glyph-space width, scale} or null if unsupported.
function fontInfo(doc, fontDict) {
  const L = (k, t) => get(fontDict, k, t);
  const subtype = L('Subtype', PDFName)?.asString();
  if (subtype === '/Type0') {
    const enc = L('Encoding', PDFName)?.asString();
    if (enc !== '/Identity-H') return null;
    const descArr = L('DescendantFonts', PDFArray);
    const desc = descArr ? doc.context.lookup(descArr.get(0)) : null;
    if (!(desc instanceof PDFDict)) return null;
    const dw = num(doc, desc.get(PDFName.of('DW')) ?? PDFNumber.of(1000)) ?? 1000;
    const widths = new Map();
    const W = get(desc, 'W', PDFArray);
    if (W) {
      const arr = W.asArray();
      for (let i = 0; i < arr.length; ) {
        const first = num(doc, arr[i]);
        const second = doc.context.lookup(arr[i + 1]);
        if (second instanceof PDFArray) {
          second.asArray().forEach((w, k) => widths.set(first + k, num(doc, w)));
          i += 2;
        } else {
          const last = num(doc, arr[i + 1]);
          const w = num(doc, arr[i + 2]);
          for (let c = first; c <= last; c++) widths.set(c, w);
          i += 3;
        }
      }
    }
    return { codeLength: 2, width: (code) => widths.get(code) ?? dw, scale: 0.001 };
  }
  let scale = 0.001;
  if (subtype === '/Type3') {
    const fm = L('FontMatrix', PDFArray);
    if (!fm) return null;
    scale = num(doc, fm.get(0));
  }
  const widthsArr = L('Widths', PDFArray);
  if (widthsArr) {
    const first = num(doc, fontDict.get(PDFName.of('FirstChar'))) ?? 0;
    const widths = widthsArr.asArray().map((w) => num(doc, w) ?? 0);
    const missing = num(doc, L('FontDescriptor', PDFDict)?.get(PDFName.of('MissingWidth')) ?? PDFNumber.of(0)) ?? 0;
    return { codeLength: 1, width: (code) => widths[code - first] ?? missing, scale };
  }
  // Standard 14 font with no widths: use the built-in metrics.
  const base = (L('BaseFont', PDFName)?.asString() || '').replace(/^\//, '').replace(/^[A-Z]{6}\+/, '');
  const std = STD_ALIASES.find(([re]) => re.test(base))?.[1];
  if (!std) return null;
  const metrics = StdFont.load(std);
  const encName = L('Encoding', PDFName)?.asString();
  if (encName && encName !== '/WinAnsiEncoding' && encName !== '/StandardEncoding') return null;
  if (L('Encoding', PDFDict)) return null; // custom /Differences: not worth guessing
  if (std === 'Symbol' || std === 'ZapfDingbats') return null; // own encodings; leave alone
  const names = winAnsiCodeToName();
  return { codeLength: 1, width: (code) => metrics.getWidthOfGlyph(names.get(code) || 'space') ?? 0, scale };
}

// ---------- main ----------

// The page's content streams as one latin1 string, or null if they can't be read.
function contentText(doc, page) {
  const contents = page.node.Contents();
  if (!contents) return null;
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents instanceof PDFStream ? contents : doc.context.lookup(contents)];
  let text = '';
  for (const st of streams) {
    if (!(st instanceof PDFStream)) return null;
    const bytes = st instanceof PDFRawStream ? decodePDFRawStream(st).decode() : st.getUnencodedContents();
    let chunk = '';
    for (let i = 0; i < bytes.length; i += 0x8000) chunk += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    text += chunk + '\n';
  }
  return text;
}

// The pictures the page itself draws: [{name, ctm, dict}] with ctm in user space (the picture
// fills the unit square under it). Pictures inside form XObjects and inline pictures are only
// counted, not listed. Returns null if the content can't be read.
export function imageDraws(doc, page) {
  const text = contentText(doc, page);
  if (text == null) return null;
  const xobjs = get(page.node.Resources(), 'XObject', PDFDict);
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const draws = [];
  let inline = 0;
  let forms = 0;
  for (const o of operations(tokenize(text))) {
    if (o.op === 'q') stack.push(ctm);
    else if (o.op === 'Q') ctm = stack.pop() || ctm;
    else if (o.op === 'cm') {
      const m = o.args.map((a) => (a.type === 'num' ? a.value : NaN));
      if (m.length === 6 && m.every(Number.isFinite)) ctm = mul(m, ctm);
    } else if (o.op === 'BI') inline++;
    else if (o.op === 'Do' && o.args[0]?.type === 'name') {
      const name = o.args[0].value;
      const st = xobjs ? doc.context.lookup(xobjs.get(PDFName.of(name))) : null;
      if (!(st instanceof PDFStream)) continue;
      const sub = st.dict.get(PDFName.of('Subtype'));
      if (sub instanceof PDFName && sub.asString() === '/Image') {
        const mask = st.dict.lookup(PDFName.of('ImageMask'));
        if (mask && typeof mask.asBoolean === 'function' && mask.asBoolean()) continue;
        draws.push({ name, ctm: [...ctm], dict: st.dict });
      } else forms++;
    }
  }
  return { draws, inline, forms };
}

// targets: [{t: [a,b,c,d,e,f] (pdf.js item transform), w: item width}] in this page's user space.
// Or opts.outside = {left, bottom, right, top}: remove every glyph lying wholly outside that box
// (used when only part of a page is copied elsewhere). targets is then ignored.
// Or opts.inside = [{left, bottom, right, top}, ...]: remove every glyph whose middle lies in one
// of those boxes (permanent erase). targets is then ignored.
// Returns the number of glyphs removed per target, or null if the page was left untouched.
export function removeTextFromPage(doc, page, targets, opts = {}) {
  const text = contentText(doc, page);
  if (text == null) return null;

  const ops = operations(tokenize(text));
  const resources = page.node.Resources();
  const fontsDict = get(resources, 'Font', PDFDict);
  const fontCache = new Map();
  const getFont = (name) => {
    if (!fontCache.has(name)) {
      const fd = get(fontsDict, name, PDFDict);
      fontCache.set(name, fd ? fontInfo(doc, fd) : null);
    }
    return fontCache.get(name);
  };

  // Pre-compute each target's local frame.
  const T = targets.map((tg) => {
    const [a, b, c, d, e, f] = tg.t;
    const len = Math.hypot(a, b) || 1;
    const size = Math.hypot(c, d) || len;
    const dir = [a / len, b / len];
    return { o: [e, f], dir, up: [-dir[1], dir[0]], w: tg.w, size, removed: 0 };
  });
  const box = opts.outside;
  const boxes = opts.inside;
  if (box || boxes) T.splice(0, T.length, { removed: 0 });
  const within = (p, q, up) => {
    const cx = (p[0] + q[0]) / 2 + up[0] * 0.35;
    const cy = (p[1] + q[1]) / 2 + up[1] * 0.35;
    return boxes.some((b) => cx >= b.left && cx <= b.right && cy >= b.bottom && cy <= b.top) ? 0 : -1;
  };
  const outside = (p, q, up) => {
    // Rough glyph box: from a little below the baseline to the top of capitals.
    const xs = [];
    const ys = [];
    for (const [x, y] of [p, q]) {
      for (const k of [-0.25, 0.9]) {
        xs.push(x + up[0] * k);
        ys.push(y + up[1] * k);
      }
    }
    const hit = Math.max(...xs) >= box.left && Math.min(...xs) <= box.right && Math.max(...ys) >= box.bottom && Math.min(...ys) <= box.top;
    return hit ? -1 : 0;
  };
  const locate = (p, q, up) => {
    if (box) return outside(p, q, up);
    if (boxes) return within(p, q, up);
    // glyph from p to q (user space). Returns target index or -1.
    for (let k = 0; k < T.length; k++) {
      const t = T[k];
      const rel = [p[0] - t.o[0], p[1] - t.o[1]];
      const u0 = rel[0] * t.dir[0] + rel[1] * t.dir[1];
      const v = rel[0] * t.up[0] + rel[1] * t.up[1];
      const relq = [q[0] - t.o[0], q[1] - t.o[1]];
      const u1 = relq[0] * t.dir[0] + relq[1] * t.dir[1];
      const tol = Math.max(0.5, t.size * 0.05);
      if (Math.abs(v) > t.size * 0.3) continue;
      if (u1 < u0 - 0.01) continue; // different direction
      const mid = (u0 + u1) / 2;
      if (u0 >= -tol && u1 <= t.w + tol && mid >= 0 && mid <= t.w) return k;
    }
    return -1;
  };

  let gs = { ctm: [1, 0, 0, 1, 0, 0], font: null, size: 0, Tc: 0, Tw: 0, Th: 1, TL: 0, Ts: 0 };
  const stack = [];
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0];
  const edits = []; // {start, end, text}
  let unsupported = false;

  const nums = (args) => args.map((a) => (a.type === 'num' ? a.value : NaN));

  // Walks the glyphs of one string, advancing tm. Returns per-glyph records.
  const walk = (str, font) => {
    const glyphs = [];
    for (let i = 0; i + font.codeLength <= str.length; i += font.codeLength) {
      const code = font.codeLength === 2 ? (str.charCodeAt(i) << 8) | str.charCodeAt(i + 1) : str.charCodeAt(i);
      const w0 = font.width(code) * font.scale;
      const tx = (w0 * gs.size + gs.Tc + (font.codeLength === 1 && code === 32 ? gs.Tw : 0)) * gs.Th;
      const trm = mul([gs.size * gs.Th, 0, 0, gs.size, 0, gs.Ts], mul(tm, gs.ctm));
      const p = [trm[4], trm[5]];
      tm = mul([1, 0, 0, 1, tx, 0], tm);
      const trm2 = mul([gs.size * gs.Th, 0, 0, gs.size, 0, gs.Ts], mul(tm, gs.ctm));
      const q = [trm2[4], trm2[5]];
      glyphs.push({ bytes: str.slice(i, i + font.codeLength), tx, target: locate(p, q, [trm[2], trm[3]]) });
    }
    return glyphs;
  };

  const hex = (bytes) => '<' + [...bytes].map((ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('') + '>';
  const fmt = (v) => (Math.abs(v) < 1e-6 ? '0' : String(Math.round(v * 1000) / 1000));

  // Builds the TJ array body for a list of pieces: strings of glyphs or numbers.
  const rebuild = (pieces) => {
    const parts = [];
    for (const p of pieces) {
      if (typeof p === 'number') {
        if (typeof parts[parts.length - 1] === 'number') parts[parts.length - 1] += p;
        else parts.push(p);
      } else if (p.length) parts.push(p);
    }
    return '[' + parts.map((p) => (typeof p === 'number' ? fmt(p) : hex(p))).join(' ') + ']';
  };

  // Handles one show operation. elements: array of strings or numbers (TJ form).
  const show = (elements) => {
    const font = gs.font ? getFont(gs.font) : null;
    if (!font || !gs.size || !gs.Th) {
      // can't measure: just advance nothing; positions after this are unreliable
      if (elements.some((e) => typeof e === 'string' && e.length)) unsupported = true;
      return null;
    }
    const pieces = [];
    let changed = false;
    for (const el of elements) {
      if (typeof el === 'number') {
        tm = mul([1, 0, 0, 1, (-el / 1000) * gs.size * gs.Th, 0], tm);
        pieces.push(el);
        continue;
      }
      let keep = '';
      let gap = 0;
      for (const g of walk(el, font)) {
        if (g.target >= 0) {
          T[g.target].removed++;
          changed = true;
          if (keep) {
            pieces.push(keep);
            keep = '';
          }
          gap += g.tx;
        } else {
          if (gap) {
            pieces.push((-gap * 1000) / (gs.size * gs.Th));
            gap = 0;
          }
          keep += g.bytes;
        }
      }
      if (gap) pieces.push((-gap * 1000) / (gs.size * gs.Th));
      if (keep) pieces.push(keep);
    }
    return changed ? rebuild(pieces) : null;
  };

  for (const o of ops) {
    const a = o.args;
    switch (o.op) {
      case 'q':
        stack.push({ ...gs, ctm: [...gs.ctm] });
        break;
      case 'Q':
        if (stack.length) gs = stack.pop();
        break;
      case 'cm': {
        const m = nums(a);
        if (m.length === 6 && m.every(Number.isFinite)) gs.ctm = mul(m, gs.ctm);
        break;
      }
      case 'BT':
        tm = [1, 0, 0, 1, 0, 0];
        tlm = [1, 0, 0, 1, 0, 0];
        break;
      case 'Tf':
        gs.font = a[0]?.type === 'name' ? a[0].value : null;
        gs.size = a[1]?.type === 'num' ? a[1].value : 0;
        break;
      case 'Tc':
        gs.Tc = a[0]?.value ?? 0;
        break;
      case 'Tw':
        gs.Tw = a[0]?.value ?? 0;
        break;
      case 'Tz':
        gs.Th = (a[0]?.value ?? 100) / 100;
        break;
      case 'TL':
        gs.TL = a[0]?.value ?? 0;
        break;
      case 'Ts':
        gs.Ts = a[0]?.value ?? 0;
        break;
      case 'Td':
      case 'TD': {
        const [tx, ty] = nums(a);
        if (o.op === 'TD') gs.TL = -ty;
        tlm = mul([1, 0, 0, 1, tx, ty], tlm);
        tm = [...tlm];
        break;
      }
      case 'Tm': {
        const m = nums(a);
        if (m.length === 6) {
          tlm = m;
          tm = [...m];
        }
        break;
      }
      case 'T*':
        tlm = mul([1, 0, 0, 1, 0, -gs.TL], tlm);
        tm = [...tlm];
        break;
      case 'Tj':
      case "'":
      case '"': {
        let prefix = '';
        let strArg = a[a.length - 1];
        if (o.op === '"') {
          gs.Tw = a[0]?.value ?? gs.Tw;
          gs.Tc = a[1]?.value ?? gs.Tc;
          prefix = `${fmt(gs.Tw)} Tw ${fmt(gs.Tc)} Tc T* `;
        }
        if (o.op !== 'Tj') {
          tlm = mul([1, 0, 0, 1, 0, -gs.TL], tlm);
          tm = [...tlm];
          if (o.op === "'") prefix = 'T* ';
        }
        if (strArg?.type !== 'str') break;
        const arr = show([strArg.value]);
        if (arr) edits.push({ start: o.start, end: o.end, text: `${prefix}${arr} TJ` });
        break;
      }
      case 'TJ': {
        const arrArg = a[0];
        if (arrArg?.type !== 'array') break;
        const els = arrArg.value.map((t) => (t.type === 'num' ? t.value : t.type === 'str' ? t.value : 0));
        const arr = show(els);
        if (arr) edits.push({ start: o.start, end: o.end, text: `${arr} TJ` });
        break;
      }
      default:
        break;
    }
  }

  if (!edits.length) return { removed: T.map((t) => t.removed), changed: false, unsupported };
  // Apply edits back to front.
  edits.sort((x, y) => y.start - x.start);
  let out = text;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255;
  const stream = doc.context.flateStream(bytes);
  page.node.set(PDFName.of('Contents'), doc.context.obj([doc.context.register(stream)]));
  return { removed: T.map((t) => t.removed), changed: true, unsupported };
}
