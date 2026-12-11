// "Match background" fill: paints a rectangle of an image so the background around it carries
// on through it (paper grain, tints, gradients, simple patterns) instead of a flat colour.
//
// It looks nearby for a same-sized piece of background that has no ink in it and whose
// surroundings look like the box's surroundings, copies that piece in, then bends its colours
// so the edges meet the real surroundings without a seam. If there is no room to look,
// it blends the colours of the four edges smoothly across the box.

const clampInt = (v, a, b) => Math.max(a, Math.min(b, v));

// img: {data: RGBA bytes, width, height}. rect: {x, y, w, h} in pixels (may be fractional or
// partly outside). Changes img in place. Returns the whole-pixel rect it filled, or null.
export function matchFill(img, rect) {
  const { data, width: W, height: H } = img;
  const x = clampInt(Math.floor(rect.x), 0, W);
  const y = clampInt(Math.floor(rect.y), 0, H);
  const x1 = clampInt(Math.ceil(rect.x + rect.w), 0, W);
  const y1 = clampInt(Math.ceil(rect.y + rect.h), 0, H);
  const w = x1 - x;
  const h = y1 - y;
  if (w < 1 || h < 1) return null;

  // Ring of surroundings used to judge a match, and the search window around the box.
  const r = clampInt(Math.round(Math.min(w, h) * 0.2), 2, 6);
  let M = Math.max(w, h) + 2 * r + 8;
  while (M > 16 && (w + 2 * M) * (h + 2 * M) > 4e6) M = Math.floor(M * 0.8);
  const wx0 = Math.max(0, x - M);
  const wy0 = Math.max(0, y - M);
  const wx1 = Math.min(W, x1 + M);
  const wy1 = Math.min(H, y1 + M);
  const ww = wx1 - wx0;
  const wh = wy1 - wy0;

  const lum = new Float32Array(ww * wh);
  for (let yy = 0; yy < wh; yy++) {
    let p = ((wy0 + yy) * W + wx0) * 4;
    for (let xx = 0; xx < ww; xx++, p += 4) lum[yy * ww + xx] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  const L = (X, Y) => lum[(Y - wy0) * ww + (X - wx0)];

  // Ring samples around the box (offsets from its top-left), thinned to a few hundred.
  const ring = [];
  for (let oy = -r; oy < h + r; oy++) {
    const Y = y + oy;
    if (Y < wy0 || Y >= wy1) continue;
    const inRows = oy >= 0 && oy < h;
    for (let ox = -r; ox < w + r; ox++) {
      if (inRows && ox === 0) ox = w; // skip the inside of the box
      const X = x + ox;
      if (X < wx0 || X >= wx1) continue;
      ring.push(ox, oy);
    }
  }
  if (!ring.length) return null;
  const total = ring.length / 2;
  // How busy the background is, from a band at least 12 px thick around the box: a thin ring
  // can fall between the rows of a sparse pattern (dots, ruled lines) and miss it entirely.
  const T = Math.max(r, 12);
  let rs = 0;
  let rs2 = 0;
  let rc = 0;
  for (let Y = Math.max(wy0, y - T); Y < Math.min(wy1, y1 + T); Y++) {
    const inRows = Y >= y && Y < y1;
    for (let X = Math.max(wx0, x - T); X < Math.min(wx1, x1 + T); X++) {
      if (inRows && X === x) X = x1;
      if (X >= wx1) break;
      const v = L(X, Y);
      rs += v;
      rs2 += v * v;
      rc++;
    }
  }
  const ringVar = Math.max(0, rs2 / rc - (rs / rc) ** 2);
  // Pixels compared when matching: the ones that stand out (dots, stripes, lines: they decide
  // whether a pattern lines up) plus a scattered sample of the rest. A fixed stride could
  // line up with a repeating pattern, so picks are pseudo-random.
  const tm = rs / rc;
  const cut = Math.max(12, Math.sqrt(ringVar));
  const marks = [];
  const plain = [];
  for (let k = 0; k < total; k++) (Math.abs(L(x + ring[2 * k], y + ring[2 * k + 1]) - tm) > cut ? marks : plain).push(k);
  let seed = 12345;
  const pick = (from, count) => {
    if (from.length <= count) return from;
    const out = [];
    for (let k = 0; k < count; k++) out.push(from[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % from.length]);
    return out;
  };
  const sx = [];
  const sy = [];
  const tv = [];
  for (const idx of [...pick(marks, 1200), ...pick(plain, 400)]) {
    sx.push(ring[2 * idx]);
    sy.push(ring[2 * idx + 1]);
    tv.push(L(x + ring[2 * idx], y + ring[2 * idx + 1]));
  }
  const n = tv.length;

  // Summed-area tables, to get any candidate's own variance (ink makes it high) instantly.
  const S1 = new Float64Array((ww + 1) * (wh + 1));
  const S2 = new Float64Array((ww + 1) * (wh + 1));
  for (let yy = 0; yy < wh; yy++) {
    let a = 0;
    let b = 0;
    for (let xx = 0; xx < ww; xx++) {
      const v = lum[yy * ww + xx];
      a += v;
      b += v * v;
      const i = (yy + 1) * (ww + 1) + xx + 1;
      S1[i] = S1[i - ww - 1] + a;
      S2[i] = S2[i - ww - 1] + b;
    }
  }
  const area = (S, X, Y) => {
    const ax = X - wx0;
    const ay = Y - wy0;
    const A = ay * (ww + 1) + ax;
    const B = (ay + h) * (ww + 1) + ax;
    return S[B + w] - S[B] - S[A + w] + S[A];
  };

  const score = (cx, cy) => {
    let s = 0;
    let s2 = 0;
    for (let k = 0; k < n; k++) {
      const d = tv[k] - L(cx + sx[k], cy + sy[k]);
      s += d;
      s2 += d * d;
    }
    const mean = s / n;
    const fit = s2 / n - mean * mean;
    const a = area(S1, cx, cy) / (w * h);
    const dv = area(S2, cx, cy) / (w * h) - a * a;
    const ink = Math.max(0, dv - ringVar * 1.5 - 9);
    const dist = Math.hypot(cx - x, cy - y) / M;
    return fit + ink + 0.1 * mean * mean + dist * 2;
  };

  // A candidate (top-left cx, cy) must keep itself and its ring inside the window, and must not
  // touch the box itself (that is the content being removed).
  const cx0 = wx0 + r;
  const cx1 = wx1 - r - w;
  const cy0 = wy0 + r;
  const cy1 = wy1 - r - h;
  const allowed = (cx, cy) => cx + w + r <= x || cx - r >= x1 || cy + h + r <= y || cy - r >= y1;
  let best = null;
  let bestScore = Infinity;
  if (cx1 >= cx0 && cy1 >= cy0) {
    const positions = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
    const step = Math.max(1, Math.ceil(Math.sqrt(positions / 2500)));
    const tryAt = (cx, cy) => {
      if (cx < cx0 || cx > cx1 || cy < cy0 || cy > cy1 || !allowed(cx, cy)) return;
      const s = score(cx, cy);
      if (s < bestScore) {
        bestScore = s;
        best = [cx, cy];
      }
    };
    for (let cy = cy0; cy <= cy1; cy += step) for (let cx = cx0; cx <= cx1; cx += step) tryAt(cx, cy);
    if (best && step > 1) {
      const [bx, by] = best;
      for (let cy = by - step + 1; cy < by + step; cy++) for (let cx = bx - step + 1; cx < bx + step; cx++) tryAt(cx, cy);
    }
  }
  // A candidate full of ink is worse than a smooth blend.
  if (best && bestScore > Math.max(400, ringVar * 4 + 200)) best = null;

  // Colour difference between the real surroundings and the donor's surroundings, per edge,
  // averaged over the ring depth and smoothed along the edge. Without a donor it is the
  // surroundings themselves, so the box becomes a smooth blend of its edges.
  const [dx, dy] = best || [0, 0];
  const px = (X, Y) => (Y * W + X) * 4;
  const edge = (len, at) => {
    const out = new Float32Array(len * 3);
    let ok = false;
    for (let i = 0; i < len; i++) {
      let c = 0;
      const acc = [0, 0, 0];
      for (let d = 1; d <= r; d++) {
        const pt = at(i, d);
        if (!pt) continue;
        const [X, Y] = pt;
        const t = px(X, Y);
        const s = best ? px(X - x + dx, Y - y + dy) : -1;
        for (let ch = 0; ch < 3; ch++) acc[ch] += data[t + ch] - (s >= 0 ? data[s + ch] : 0);
        c++;
      }
      if (!c) return null;
      for (let ch = 0; ch < 3; ch++) out[i * 3 + ch] = acc[ch] / c;
      ok = true;
    }
    if (!ok) return null;
    // box blur along the edge
    const rb = Math.max(2, r);
    const sm = new Float32Array(len * 3);
    for (let i = 0; i < len; i++) {
      const a = Math.max(0, i - rb);
      const b = Math.min(len - 1, i + rb);
      for (let ch = 0; ch < 3; ch++) {
        let s = 0;
        for (let k = a; k <= b; k++) s += out[k * 3 + ch];
        sm[i * 3 + ch] = s / (b - a + 1);
      }
    }
    return sm;
  };
  const inImg = (X, Y) => X >= 0 && X < W && Y >= 0 && Y < H;
  const top = y > 0 ? edge(w, (i, d) => (inImg(x + i, y - d) ? [x + i, y - d] : null)) : null;
  const bottom = y1 < H ? edge(w, (i, d) => (inImg(x + i, y1 - 1 + d) ? [x + i, y1 - 1 + d] : null)) : null;
  const left = x > 0 ? edge(h, (j, d) => (inImg(x - d, y + j) ? [x - d, y + j] : null)) : null;
  const right = x1 < W ? edge(h, (j, d) => (inImg(x1 - 1 + d, y + j) ? [x1 - 1 + d, y + j] : null)) : null;
  if (!best && !top && !bottom && !left && !right) return null;

  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      let ws = 0;
      const v = [0, 0, 0];
      const add = (arr, k, dist) => {
        if (!arr) return;
        const wt = 1 / dist;
        ws += wt;
        for (let ch = 0; ch < 3; ch++) v[ch] += arr[k * 3 + ch] * wt;
      };
      add(left, j, i + 1);
      add(right, j, w - i);
      add(top, i, j + 1);
      add(bottom, i, h - j);
      const t = px(x + i, y + j);
      const s = best ? px(dx + i, dy + j) : -1;
      for (let ch = 0; ch < 3; ch++) {
        const base = s >= 0 ? data[s + ch] : 0;
        data[t + ch] = clampInt(Math.round(base + (ws ? v[ch] / ws : 0)), 0, 255);
      }
    }
  }
  return { x, y, w, h };
}

// Plain fill of a rectangle with one colour [r, g, b]. Returns the whole-pixel rect or null.
export function solidFill(img, rect, rgb) {
  const { data, width: W, height: H } = img;
  const x = clampInt(Math.floor(rect.x), 0, W);
  const y = clampInt(Math.floor(rect.y), 0, H);
  const x1 = clampInt(Math.ceil(rect.x + rect.w), 0, W);
  const y1 = clampInt(Math.ceil(rect.y + rect.h), 0, H);
  if (x1 <= x || y1 <= y) return null;
  for (let Y = y; Y < y1; Y++) {
    for (let X = x; X < x1; X++) {
      const p = (Y * W + X) * 4;
      data[p] = rgb[0];
      data[p + 1] = rgb[1];
      data[p + 2] = rgb[2];
    }
  }
  return { x, y, w: x1 - x, h: y1 - y };
}
