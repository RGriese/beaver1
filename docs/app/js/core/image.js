// Raster image processing for laser engraving: resampling, adjustments, dithering.
// Values: "gray" 0 = black … 1 = white; "burn" 0 = no burn … 1 = full power.

/** RGBA (Uint8ClampedArray) → luminance Float32Array (transparent pixels become white). */
export function toGray(rgba, w, h) {
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) {
    const a = rgba[j + 3] / 255;
    const l = (0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]) / 255;
    g[i] = l * a + (1 - a);
  }
  return g;
}

/**
 * Read a picture by its black ink only: a pixel is as light as its strongest colour channel, so bright colours
 * (magenta, yellow, red…) read as light and only black or very dark linework reads as dark. For cartoons and logos.
 */
export function toInk(rgba, w, h) {
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) {
    const a = rgba[j + 3] / 255;
    const v = Math.max(rgba[j], rgba[j + 1], rgba[j + 2]) / 255;
    g[i] = v * a + (1 - a);
  }
  return g;
}

/** True for a flat-coloured drawing with black linework (a cartoon or a logo), as opposed to a photo. rgba is composited on white. */
export function looksLikeLineArt(rgba) {
  let used = 0, ink = 0, colourful = 0;
  const bins = new Map(), step = Math.max(1, Math.floor(rgba.length / 4 / 250000)) * 4;
  for (let j = 0; j < rgba.length; j += step) {
    const r = rgba[j], g = rgba[j + 1], b = rgba[j + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mn > 235) continue;                                   // white or transparent background
    used++;
    if (mx < 60) ink++;
    else if (mx > 110 && (mx - mn) / mx > 0.35) colourful++;
    const k = (r >> 5) << 6 | (g >> 5) << 3 | (b >> 5);
    bins.set(k, (bins.get(k) || 0) + 1);
  }
  if (used < 50) return false;
  const top = [...bins.values()].sort((a, b) => b - a).slice(0, 8).reduce((a, b) => a + b, 0);
  // black ink and bright flat colours, with few in-between tones (photos have many)
  const other = 1 - (ink + colourful) / used;
  return ink / used > 0.05 && colourful / used > 0.1 && other < 0.15 && top / used > 0.7;
}

/**
 * Read a picture by its shading, for 3D: the picture is split into areas of one colour, following smooth gradients
 * (each step from one pixel to the next is small) and stopping at edges. In every area with a gradient, the shading
 * is stretched to the full height: the darkest part stands highest and the lightest part is lowest, so lighter in
 * the middle dips down and lighter at the sides rises to the darker middle. Flat areas stand by how dark they are
 * (black linework highest). The light or see-through background is lowest. Returns a grey picture (0 = highest,
 * 1 = lowest, like the other grey pictures) and whether the picture is mostly shaded areas (colour gradients).
 */
export function toShade(rgba, w, h) {
  const n = w * h, L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n), clear = new Uint8Array(n);
  const LIN = new Float32Array(256); for (let v = 0; v < 256; v++) LIN[v] = lin(v);
  const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const a = rgba[j + 3] / 255;
    if (a < 0.5) { clear[i] = 1; L[i] = 100; continue; }
    const R = LIN[Math.round(rgba[j] * a + 255 * (1 - a))], G = LIN[Math.round(rgba[j + 1] * a + 255 * (1 - a))], Bl = LIN[Math.round(rgba[j + 2] * a + 255 * (1 - a))];
    const x = f((0.4124 * R + 0.3576 * G + 0.1805 * Bl) / 0.95047), y = f(0.2126 * R + 0.7152 * G + 0.0722 * Bl), z = f((0.0193 * R + 0.1192 * G + 0.9505 * Bl) / 1.08883);
    L[i] = 116 * y - 16; A[i] = 500 * (x - y); B[i] = 200 * (y - z);   // CIE Lab, as rgbToLab
  }
  // areas: neighbours join when the step between them is small (smooth gradients join, edges do not)
  const STEP_L = 4.5, STEP_C = 7, lab = new Int32Array(n).fill(-1), stack = new Int32Array(n);
  const cnt = [], sL = [], sA = [], sB = [], edge = [];
  for (let s0 = 0; s0 < n; s0++) {
    if (lab[s0] >= 0 || clear[s0]) continue;
    const id = cnt.length; let top = 0, c = 0, l = 0, aa = 0, bb = 0, onEdge = 0;
    lab[s0] = id; stack[top++] = s0;
    while (top) {
      const p = stack[--top], x = p % w, y = (p - x) / w;
      c++; l += L[p]; aa += A[p]; bb += B[p];
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) onEdge++;
      for (let k = 0; k < 4; k++) {
        const q = k === 0 ? (x > 0 ? p - 1 : -1) : k === 1 ? (x < w - 1 ? p + 1 : -1) : k === 2 ? (y > 0 ? p - w : -1) : (y < h - 1 ? p + w : -1);
        if (q < 0 || lab[q] >= 0 || clear[q]) continue;
        if (Math.abs(L[q] - L[p]) <= STEP_L && Math.hypot(A[q] - A[p], B[q] - B[p]) <= STEP_C) { lab[q] = id; stack[top++] = q; }
      }
    }
    cnt.push(c); sL.push(l / c); sA.push(aa / c); sB.push(bb / c); edge.push(onEdge);
  }
  const border = Math.max(1, 2 * (w + h) - 4);
  // the spread of each big area's shading (2nd to 98th percentile), from a histogram
  let solid = 0; for (let i = 0; i < n; i++) if (!clear[i]) solid++;
  const minPx = Math.max(30, n * 0.0005), big = new Int32Array(cnt.length).fill(-1);
  let nb = 0; for (let r = 0; r < cnt.length; r++) if (cnt[r] >= minPx) big[r] = nb++;
  const hist = new Uint32Array(nb * 101);
  for (let i = 0; i < n; i++) { const r = lab[i]; if (r >= 0 && big[r] >= 0) hist[big[r] * 101 + Math.max(0, Math.min(100, Math.round(L[i])))]++; }
  const lo = new Float32Array(cnt.length), hi = new Float32Array(cnt.length), bg = new Uint8Array(cnt.length);
  let shaded = 0, covered = 0;
  for (let r = 0; r < cnt.length; r++) {
    if (big[r] < 0) continue;
    const o = big[r] * 101, c = cnt[r]; let acc = 0, a = -1, b = 100;
    for (let v = 0; v <= 100; v++) { acc += hist[o + v]; if (a < 0 && acc >= c * 0.02) a = v; if (acc >= c * 0.98) { b = v; break; } }
    lo[r] = a; hi[r] = b;
    // the background: a light, colourless area at the border, or whatever colour runs round most of the border
    bg[r] = (edge[r] > 0 && sL[r] >= 88 && Math.hypot(sA[r], sB[r]) <= 10) || edge[r] >= 0.4 * border ? 1 : 0;
    if (!bg[r]) { covered += c; if (b - a >= 8) shaded += c; }
  }
  let back = 0; for (let i = 0; i < n; i++) if (clear[i] || (lab[i] >= 0 && bg[lab[i]])) back++;
  const LOW = 0.3, g = new Float32Array(n);   // height 0 (lowest) … 1 (highest); the lightest shading sits at LOW
  for (let i = 0; i < n; i++) {
    const r = lab[i];
    let ht;
    if (clear[i] || bg[r]) ht = 0;
    else if (big[r] >= 0 && hi[r] - lo[r] >= 8) ht = LOW + (1 - LOW) * (1 - Math.max(0, Math.min(1, (L[i] - lo[r]) / (hi[r] - lo[r]))));
    else ht = LOW + (1 - LOW) * (1 - L[i] / 100);
    g[i] = 1 - ht;
  }
  const fg = Math.max(1, n - back);
  return { shade: g, shaded: shaded / fg, covered: covered / fg, areas: nb, gradient: shaded / fg >= 0.15 && covered / fg >= 0.8 && nb <= 400 };
}

/** Resample gray image to cols × rows (box filter when shrinking, bilinear when enlarging). */
export function resample(src, sw, sh, cols, rows) {
  cols = Math.max(1, cols | 0); rows = Math.max(1, rows | 0);
  const out = new Float32Array(cols * rows);
  const fx = sw / cols, fy = sh / rows;
  if (fx >= 1 && fy >= 1) {
    for (let y = 0; y < rows; y++) {
      const y0 = y * fy, y1 = y0 + fy;
      for (let x = 0; x < cols; x++) {
        const x0 = x * fx, x1 = x0 + fx;
        let sum = 0, area = 0;
        for (let sy = Math.floor(y0); sy < Math.min(sh, Math.ceil(y1)); sy++) {
          const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
          if (wy <= 0) continue;
          const row = sy * sw;
          for (let sx = Math.floor(x0); sx < Math.min(sw, Math.ceil(x1)); sx++) {
            const wx = Math.min(x1, sx + 1) - Math.max(x0, sx);
            if (wx <= 0) continue;
            sum += src[row + sx] * wx * wy; area += wx * wy;
          }
        }
        out[y * cols + x] = area ? sum / area : 1;
      }
    }
  } else {
    for (let y = 0; y < rows; y++) {
      const syf = Math.min(sh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
      const sy0 = Math.floor(syf), sy1 = Math.min(sh - 1, sy0 + 1), ty = syf - sy0;
      for (let x = 0; x < cols; x++) {
        const sxf = Math.min(sw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
        const sx0 = Math.floor(sxf), sx1 = Math.min(sw - 1, sx0 + 1), tx = sxf - sx0;
        const a = src[sy0 * sw + sx0] * (1 - tx) + src[sy0 * sw + sx1] * tx;
        const b = src[sy1 * sw + sx0] * (1 - tx) + src[sy1 * sw + sx1] * tx;
        out[y * cols + x] = a * (1 - ty) + b * ty;
      }
    }
  }
  return out;
}

/** Brightness/contrast (-100..100), gamma (>0, >1 lightens), invert, enhance (sharpen 0..100). In-place. */
export function adjust(g, cols, rows, { brightness = 0, contrast = 0, gamma = 1, invert = false, enhance = 0 } = {}) {
  if (enhance > 0) {
    const k = enhance / 100, src = g.slice();
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const n = (xx, yy) => src[Math.min(rows - 1, Math.max(0, yy)) * cols + Math.min(cols - 1, Math.max(0, xx))];
      const blur = (n(x - 1, y) + n(x + 1, y) + n(x, y - 1) + n(x, y + 1) + src[i] * 4) / 8;
      g[i] = src[i] + (src[i] - blur) * k * 4;
    }
  }
  const c = contrast * 2.55, cf = (259 * (c + 255)) / (255 * (259 - c));
  const inv = 1 / Math.max(0.01, gamma);
  for (let i = 0; i < g.length; i++) {
    let v = g[i] + brightness / 100;
    v = cf * (v - 0.5) + 0.5;
    v = v < 0 ? 0 : v > 1 ? 1 : v;
    if (gamma !== 1) v = Math.pow(v, inv);
    if (invert) v = 1 - v;
    g[i] = v;
  }
  return g;
}

const KERNELS = {
  floyd: { div: 16, k: [[1, 0, 7], [-1, 1, 3], [0, 1, 5], [1, 1, 1]] },
  atkinson: { div: 8, k: [[1, 0, 1], [2, 0, 1], [-1, 1, 1], [0, 1, 1], [1, 1, 1], [0, 2, 1]] },
  jarvis: { div: 48, k: [[1, 0, 7], [2, 0, 5], [-2, 1, 3], [-1, 1, 5], [0, 1, 7], [1, 1, 5], [2, 1, 3], [-2, 2, 1], [-1, 2, 3], [0, 2, 5], [1, 2, 3], [2, 2, 1]] },
  stucki: { div: 42, k: [[1, 0, 8], [2, 0, 4], [-2, 1, 2], [-1, 1, 4], [0, 1, 8], [1, 1, 4], [2, 1, 2], [-2, 2, 1], [-1, 2, 2], [0, 2, 4], [1, 2, 2], [2, 2, 1]] },
  sierra: { div: 32, k: [[1, 0, 5], [2, 0, 3], [-2, 1, 2], [-1, 1, 4], [0, 1, 5], [1, 1, 4], [2, 1, 2], [-1, 2, 2], [0, 2, 3], [1, 2, 2]] },
};

const BAYER8 = (() => {
  const m = [[0, 2], [3, 1]];
  let cur = m;
  while (cur.length < 8) {
    const n = cur.length, nx = [];
    for (let y = 0; y < n * 2; y++) { nx.push([]); for (let x = 0; x < n * 2; x++) nx[y].push(4 * cur[y % n][x % n] + [0, 2, 3, 1][(y >= n) * 2 + (x >= n)]); }
    cur = nx;
  }
  return cur.map(r => r.map(v => (v + 0.5) / 64));
})();

// clustered-dot threshold matrix (approximates a 45° halftone screen)
const HALFTONE = (() => {
  const N = 8, m = [];
  const cells = [];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = (x + 0.5) / N * 2 * Math.PI, v = (y + 0.5) / N * 2 * Math.PI;
    cells.push({ x, y, s: (Math.cos(u) + Math.cos(v)) });
  }
  cells.sort((a, b) => b.s - a.s);
  cells.forEach((c, i) => { (m[c.y] ||= [])[c.x] = (i + 0.5) / cells.length; });
  return m;
})();

/**
 * Convert adjusted gray (0 black..1 white) to burn values with the given mode.
 * Returns Float32Array burn (0..1). Dithered modes return 0/1.
 */
export function dither(g, cols, rows, mode = 'floyd', threshold = 0.5) {
  const out = new Float32Array(cols * rows);
  if (mode === 'grayscale') { for (let i = 0; i < g.length; i++) out[i] = 1 - g[i]; return out; }
  if (mode === 'threshold') { for (let i = 0; i < g.length; i++) out[i] = g[i] < threshold ? 1 : 0; return out; }
  if (mode === 'ordered' || mode === 'halftone') {
    const M = mode === 'ordered' ? BAYER8 : HALFTONE, n = M.length;
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) { const i = y * cols + x; out[i] = g[i] < M[y % n][x % n] ? 1 : 0; }
    return out;
  }
  const K = KERNELS[mode] || KERNELS.floyd;
  const buf = Float32Array.from(g);
  for (let y = 0; y < rows; y++) {
    const ltr = y % 2 === 0; // serpentine
    for (let xi = 0; xi < cols; xi++) {
      const x = ltr ? xi : cols - 1 - xi;
      const i = y * cols + x;
      const old = buf[i];
      const nv = old < threshold ? 0 : 1;
      out[i] = 1 - nv;
      const err = old - nv;
      if (err === 0) continue;
      for (const [dx, dy, w] of K.k) {
        const xx = x + (ltr ? dx : -dx), yy = y + dy;
        if (xx < 0 || xx >= cols || yy >= rows) continue;
        buf[yy * cols + xx] += err * w / K.div;
      }
    }
  }
  return out;
}

/** Full pipeline: gray source → output-resolution burn map. */
export function processImage(gray, sw, sh, cols, rows, adj, mode) {
  const g = resample(gray, sw, sh, cols, rows);
  adjust(g, cols, rows, adj);
  return dither(g, cols, rows, mode);
}

/** Burn map → RGBA preview pixels (black = burn). */
export function burnToRGBA(burn, cols, rows, tint = [0, 0, 0]) {
  const px = new Uint8ClampedArray(cols * rows * 4);
  for (let i = 0, j = 0; i < burn.length; i++, j += 4) {
    const b = burn[i];
    px[j] = 255 + (tint[0] - 255) * b; px[j + 1] = 255 + (tint[1] - 255) * b; px[j + 2] = 255 + (tint[2] - 255) * b;
    px[j + 3] = b > 0.004 ? 255 : 0;
  }
  return px;
}

// ---------- browser helpers
export function loadImageElement(src) {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('Could not decode image')); im.src = src; });
}
const grayCache = new Map();
/** Decode a data URL into a gray map (cached per asset). */
export async function assetGray(assetId, dataURL) {
  if (grayCache.has(assetId)) return grayCache.get(assetId);
  const im = await loadImageElement(dataURL);
  const w = im.naturalWidth, h = im.naturalHeight;
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(im, 0, 0);
  const g = { w, h, gray: toGray(ctx.getImageData(0, 0, w, h).data, w, h) };
  grayCache.set(assetId, g);
  return g;
}
export function cachedGray(assetId) { return grayCache.get(assetId); }

// ---------------------------------------------------------------- colour layers
const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
/** sRGB 0..255 → CIE Lab (D65), so that colour distances match what the eye sees. */
export function rgbToLab(r, g, b) {
  const R = lin(r), G = lin(g), B = lin(b);
  const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const x = f((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), y = f(0.2126 * R + 0.7152 * G + 0.0722 * B), z = f((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
/** A plain name for a colour: Black, White, Grey, Red, Dark blue, Light pink… */
export function colorName(r, g, b) {
  const [L, A, B] = rgbToLab(r, g, b), C = Math.hypot(A, B);
  if (L < 18) return 'Black';
  if (C < 10) return L > 88 ? 'White' : L > 65 ? 'Light grey' : L > 35 ? 'Grey' : 'Dark grey';
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn || 1;
  let hue = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  let name = hue < 15 ? 'Red' : hue < 40 ? 'Orange' : hue < 70 ? 'Yellow' : hue < 160 ? 'Green' : hue < 195 ? 'Teal' : hue < 255 ? 'Blue' : hue < 290 ? 'Purple' : hue < 335 ? 'Magenta' : 'Red';
  if (name === 'Orange' && L < 45) name = 'Brown';
  if ((name === 'Red' || name === 'Magenta') && L > 70) name = 'Pink';
  return L < 35 && name !== 'Brown' ? 'Dark ' + name.toLowerCase() : L > 80 && name !== 'Pink' && name !== 'Yellow' ? 'Light ' + name.toLowerCase() : name;
}

/**
 * Split a picture into its main colours.
 * rgba: the picture's pixels (alpha kept). count: how many colours, or 0 to find them by itself (up to 8).
 * Returns { colors: [{ rgb:[r,g,b], name, share, bg }], labels } with one label per pixel, lightest colour first.
 * A transparent background is a layer of its own (bg: true), so white parts of the picture are not mixed up with it.
 */
export function colorLayers(rgba, w, h, count = 0) {
  const N = w * h;
  let transparent = 0;
  for (let i = 0; i < N; i++) if (rgba[i * 4 + 3] < 128) transparent++;
  const hasBg = transparent / N > 0.02;
  // the colours of the visible pixels, as Lab, counted per 15-bit colour
  const key = i => ((rgba[i * 4] >> 3) << 10) | ((rgba[i * 4 + 1] >> 3) << 5) | (rgba[i * 4 + 2] >> 3);
  const hist = new Map();
  for (let i = 0; i < N; i++) {
    if (hasBg && rgba[i * 4 + 3] < 128) continue;
    const a = rgba[i * 4 + 3] / 255, k = hasBg ? key(i) : (((rgba[i * 4] * a + 255 * (1 - a)) >> 3) << 10) | (((rgba[i * 4 + 1] * a + 255 * (1 - a)) >> 3) << 5) | ((rgba[i * 4 + 2] * a + 255 * (1 - a)) >> 3);
    hist.set(k, (hist.get(k) || 0) + 1);
  }
  const keys = [...hist.keys()], weights = keys.map(k => hist.get(k));
  const rgbOf = k => [((k >> 10) & 31) * 8 + 4, ((k >> 5) & 31) * 8 + 4, (k & 31) * 8 + 4];
  const labs = keys.map(k => rgbToLab(...rgbOf(k)));
  const want = count > 0 ? Math.max(1, count - (hasBg ? 1 : 0)) : 8;
  const d2 = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
  // k-means++ start (repeatable: the most common colour first, then the farthest weighted)
  let centres = [];
  if (labs.length) {
    let best = 0; weights.forEach((v, i) => { if (v > weights[best]) best = i; });
    centres.push(labs[best].slice());
    const dist = labs.map(p => d2(p, centres[0]));
    while (centres.length < Math.min(want, labs.length)) {
      let bi = -1, bv = 0;
      for (let i = 0; i < labs.length; i++) { const v = dist[i] * Math.sqrt(weights[i]); if (v > bv) { bv = v; bi = i; } }
      if (bi < 0) break;
      centres.push(labs[bi].slice());
      for (let i = 0; i < labs.length; i++) dist[i] = Math.min(dist[i], d2(labs[i], labs[bi]));
    }
  }
  const assign = new Int32Array(labs.length);
  const run = () => {
    for (let it = 0; it < 25; it++) {
      let moved = 0;
      for (let i = 0; i < labs.length; i++) {
        let bc = 0, bd = Infinity;
        for (let c = 0; c < centres.length; c++) { const v = d2(labs[i], centres[c]); if (v < bd) { bd = v; bc = c; } }
        if (assign[i] !== bc) { assign[i] = bc; moved++; }
      }
      const sum = centres.map(() => [0, 0, 0, 0]);
      for (let i = 0; i < labs.length; i++) { const s = sum[assign[i]], wt = weights[i]; s[0] += labs[i][0] * wt; s[1] += labs[i][1] * wt; s[2] += labs[i][2] * wt; s[3] += wt; }
      centres = centres.map((c, j) => sum[j][3] ? [sum[j][0] / sum[j][3], sum[j][1] / sum[j][3], sum[j][2] / sum[j][3]] : c);
      if (!moved && it) break;
    }
  };
  run();
  if (!(count > 0)) {
    // found by itself: join colours that look alike, fold blends (shading, anti-aliased edges) into the
    // nearer of the two colours they lie between, and drop specks
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    const blendOf = (c, share) => {
      for (let a = 0; a < centres.length; a++) for (let b = a + 1; b < centres.length; b++) {
        if (a === c || b === c || share[c] > 0.25 * Math.min(share[a], share[b])) continue;
        const A = centres[a], B = centres[b], C = centres[c], ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], L2 = d2(A, B);
        const t = ((C[0] - A[0]) * ab[0] + (C[1] - A[1]) * ab[1] + (C[2] - A[2]) * ab[2]) / (L2 || 1);
        if (t > 0.03 && t < 0.97 && Math.sqrt(d2(C, [A[0] + t * ab[0], A[1] + t * ab[1], A[2] + t * ab[2]])) < Math.max(8, 0.12 * Math.sqrt(L2))) return true;
      }
      return false;
    };
    for (let changed = true; changed && centres.length > 1;) {
      changed = false;
      const share = centres.map(() => 0); for (let i = 0; i < labs.length; i++) share[assign[i]] += weights[i];
      let pair = null, pd = Infinity;
      for (let a = 0; a < centres.length; a++) for (let b = a + 1; b < centres.length; b++) { const v = d2(centres[a], centres[b]); if (v < pd) { pd = v; pair = [a, b]; } }
      const bySize = centres.map((c, i) => i).sort((a, b) => share[a] - share[b]);
      let drop = pd < 20 * 20 ? (share[pair[0]] < share[pair[1]] ? pair[0] : pair[1]) : -1;
      if (drop < 0) drop = bySize.find(i => blendOf(i, share)) ?? -1;
      if (drop < 0) drop = bySize.find(i => share[i] / total < 0.001) ?? -1;
      if (drop >= 0) { centres.splice(drop, 1); changed = true; run(); }
    }
  }
  // label every pixel (a cache per 15-bit colour keeps this fast)
  const cache = new Int16Array(32768).fill(-1), labels = new Uint8Array(N), bgLabel = centres.length;
  const nearest = k => {
    if (cache[k] >= 0) return cache[k];
    const p = rgbToLab(...rgbOf(k)); let bc = 0, bd = Infinity;
    for (let c = 0; c < centres.length; c++) { const v = d2(p, centres[c]); if (v < bd) { bd = v; bc = c; } }
    return (cache[k] = bc);
  };
  for (let i = 0; i < N; i++) {
    if (hasBg && rgba[i * 4 + 3] < 128) { labels[i] = bgLabel; continue; }
    const a = rgba[i * 4 + 3] / 255;
    labels[i] = nearest(hasBg ? key(i) : (((rgba[i * 4] * a + 255 * (1 - a)) >> 3) << 10) | (((rgba[i * 4 + 1] * a + 255 * (1 - a)) >> 3) << 5) | ((rgba[i * 4 + 2] * a + 255 * (1 - a)) >> 3));
  }
  // tidy anti-aliased edges: a pixel unlike all of its 4 neighbours, which agree, takes their colour
  const out = labels.slice();
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, l = labels[i - 1];
    if (labels[i] !== l && labels[i + 1] === l && labels[i - w] === l && labels[i + w] === l) out[i] = l;
  }
  // average colour and share of each layer, lightest first
  const acc = Array.from({ length: centres.length + 1 }, () => [0, 0, 0, 0]);
  for (let i = 0; i < N; i++) { const s = acc[out[i]]; s[0] += rgba[i * 4]; s[1] += rgba[i * 4 + 1]; s[2] += rgba[i * 4 + 2]; s[3]++; }
  let colors = acc.map((s, j) => ({ j, rgb: s[3] ? [Math.round(s[0] / s[3]), Math.round(s[1] / s[3]), Math.round(s[2] / s[3])] : [255, 255, 255], share: s[3] / N, bg: j === bgLabel }))
    .filter(c => c.share > 0 && (hasBg || !c.bg));
  colors.sort((a, b) => (b.bg - a.bg) || rgbToLab(...b.rgb)[0] - rgbToLab(...a.rgb)[0]);
  const remap = new Uint8Array(centres.length + 1); colors.forEach((c, n) => { remap[c.j] = n; });
  for (let i = 0; i < N; i++) out[i] = remap[out[i]];
  const seen = {};
  colors = colors.map(c => {
    let name = c.bg ? 'Background (see-through)' : colorName(...c.rgb);
    seen[name] = (seen[name] || 0) + 1; if (seen[name] > 1) name += ' ' + seen[name];
    return { rgb: c.rgb, name, share: c.share, bg: c.bg };
  });
  return { colors, labels: out, w, h };
}

/** Starting depths: the background (or the colour around the edge) is left uncut, darker colours go deeper. */
export function defaultLayerDepths(layers, maxDepth) {
  const { colors, labels, w, h } = layers;
  let bg = colors.findIndex(c => c.bg);
  if (bg < 0) {
    const edge = new Array(colors.length).fill(0);
    for (let x = 0; x < w; x++) { edge[labels[x]]++; edge[labels[(h - 1) * w + x]]++; }
    for (let y = 0; y < h; y++) { edge[labels[y * w]]++; edge[labels[y * w + w - 1]]++; }
    bg = edge.indexOf(Math.max(...edge));
  }
  const cut = colors.map((c, i) => i).filter(i => i !== bg);   // lightest first
  const out = colors.map(() => 0);
  cut.forEach((i, n) => { out[i] = Math.round((n + 1) / cut.length * maxDepth * 10) / 10; });
  return out;
}
