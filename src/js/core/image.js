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
