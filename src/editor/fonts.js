// Keeps edited text in the PDF's own fonts.
//
// pdf.js (with fontExtraProperties) hands us each embedded font as an OpenType file whose cmap
// also maps real Unicode, so the same bytes can (1) display in the browser and (2) be re-embedded
// by pdf-lib when saving. Embedded fonts are usually subsets: letters the document never used are
// missing. For those we can load the complete font from this computer (Local Font Access API), and
// only as a last resort fall back to the nearest standard PDF font, and we tell the user when that happens.
import fontkit from '@pdf-lib/fontkit';
import { StandardFonts } from 'pdf-lib';
import { CSS_FONT } from '../pdf.js';

// Drops the subset tag ("ABCDEF+Georgia") and numeric suffixes some tools add ("Georgia-7888").
export const cleanFontName = (name = '') => name.replace(/^[A-Z]{6}\+/, '').replace(/(-\d{3,5})+$/, '');
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(psmt|mt|ps)$/, '');

function charsetOf(bytes) {
  try {
    const f = fontkit.create(bytes);
    if (!f.characterSet) return null;
    return new Set(f.characterSet);
  } catch {
    return null;
  }
}

// Standard-14 font that a non-embedded font name refers to (viewers render these identically).
function standardFor(name, bold, italic) {
  const n = cleanFontName(name);
  const b = bold || /bold|black|heavy/i.test(n);
  const i = italic || /italic|oblique/i.test(n);
  const pick = (fam) => fam[(b ? 1 : 0) + (i ? 2 : 0)];
  if (/^(helvetica|arial)/i.test(n)) return pick([StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique]);
  if (/^times/i.test(n)) return pick([StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic]);
  if (/^courier/i.test(n)) return pick([StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique]);
  return null;
}

export function createFontRegistry() {
  const fonts = new Map(); // loadedName -> info
  const listeners = new Set();

  function measureBaseline(cssFamily, weight, style) {
    const marker = document.createElement('span');
    marker.style.cssText = 'display:inline-block;width:1px;height:0';
    const probe = document.createElement('div');
    probe.style.cssText = `position:absolute;left:-9999px;top:0;visibility:hidden;font-size:100px;line-height:1.2;white-space:pre;padding:0;font-synthesis:none;font-weight:${weight};font-style:${style}`;
    probe.style.fontFamily = cssFamily;
    probe.append('Hg', marker);
    document.body.append(probe);
    const r = marker.offsetTop / 100;
    probe.remove();
    return r > 0.3 && r < 1.3 ? r : 0.94;
  }

  // Reads a pdf.js font object (page.commonObjs.get(fontName)) into our registry.
  function register(page, fontName) {
    if (fonts.has(fontName)) return fonts.get(fontName);
    let f;
    try {
      f = page.commonObjs.get(fontName);
    } catch {
      return null; // not loaded yet
    }
    if (!f) return null;
    const name = cleanFontName(f.name || f.fallbackName || '');
    const family = f.isMonospace || /courier|mono|consol/i.test(name) ? 'mono' : f.isSerifFont || /times|georgia|garamond|cambria|minion|serif(?!.*sans)/i.test(name) ? 'serif' : 'sans';
    const bold = !!(f.bold || f.black) || /bold|black|heavy|semibold|demi/i.test(name);
    const italic = !!f.italic || /italic|oblique/i.test(name);
    const data = f.data && !f.isType3Font && !f.isInvalidPDFjsFont ? new Uint8Array(f.data) : null;
    const info = {
      id: fontName,
      name: name || 'Embedded font',
      family,
      bold,
      italic,
      data,
      charset: data ? charsetOf(data) : null,
      standard: f.missingFile ? standardFor(name, bold, italic) : null,
      full: null, // {bytes, charset} once loaded from this computer
      type3: !!f.isType3Font,
    };
    // Usable = we can draw new text in exactly this font.
    info.usable = !!info.standard || !!(info.data && info.charset && info.charset.size);
    info.css = cssFamily(info);
    info.weight = bold ? 700 : 400;
    info.style = italic ? 'italic' : 'normal';
    info.base = measureBaseline(info.css, info.weight, info.style);
    fonts.set(fontName, info);
    listeners.forEach((fn) => fn(info));
    return info;
  }

  function cssFamily(info) {
    if (info.standard) return CSS_FONT[info.family];
    return `"${info.id}", "panna-full-${info.id}", ${CSS_FONT[info.family]}`;
  }

  // Characters of `text` that can't be drawn in this font (subset + any full copy).
  function missing(info, text) {
    if (!info || info.standard) return [];
    const out = new Set();
    for (const ch of text) {
      if (ch === '\n' || ch === ' ') continue;
      const cp = ch.codePointAt(0);
      if (info.charset?.has(cp) || info.full?.charset?.has(cp)) continue;
      out.add(ch);
    }
    return [...out];
  }

  const canUseLocal = () => typeof window.queryLocalFonts === 'function';

  // Must be called from a click (the browser asks the user for permission).
  async function loadFull(info) {
    if (!canUseLocal()) return { ok: false, reason: 'This browser can’t read fonts installed on your computer. Chrome or Edge on desktop can.' };
    let list;
    try {
      list = await window.queryLocalFonts();
    } catch {
      return { ok: false, reason: 'Permission to read your installed fonts was not given.' };
    }
    const want = norm(info.name);
    const match = list.find((fd) => norm(fd.postscriptName) === want) || list.find((fd) => norm(fd.fullName) === want) || list.find((fd) => norm(fd.postscriptName).startsWith(want) && want.length > 4);
    if (!match) return { ok: false, reason: `${info.name} isn’t installed on this computer.` };
    const bytes = new Uint8Array(await (await match.blob()).arrayBuffer());
    if (String.fromCharCode(...bytes.slice(0, 4)) === 'ttcf') return { ok: false, reason: `${info.name} is stored in a font collection file, which can’t be embedded yet.` };
    const charset = charsetOf(bytes);
    if (!charset) return { ok: false, reason: `${info.name} on this computer couldn’t be read.` };
    const face = new FontFace(`panna-full-${info.id}`, bytes);
    await face.load();
    document.fonts.add(face);
    info.full = { bytes, charset, label: match.fullName };
    listeners.forEach((fn) => fn(info));
    return { ok: true };
  }

  return {
    fonts,
    register,
    get: (id) => fonts.get(id),
    missing,
    loadFull,
    canUseLocal,
    onChange: (fn) => listeners.add(fn),
    // One entry per distinct font name, preferring the copy with the most letters.
    choices() {
      const best = new Map();
      for (const f of fonts.values()) {
        if (!f.usable || f.standard) continue; // standard fonts are listed separately
        const cur = best.get(f.name);
        if (!cur || (f.charset?.size || 0) > (cur.charset?.size || 0)) best.set(f.name, f);
      }
      return [...best.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
  };
}
