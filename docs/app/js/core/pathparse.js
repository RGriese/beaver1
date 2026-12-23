// SVG path "d" attribute parser → absolute subpaths with M/L/C commands (arcs & quads converted to cubics).
// Character-level scanner so packed arc flags ("a5 5 0 015 5") and minified numbers ("1.5.5") parse correctly.
import { arcToCubics } from './geom.js';

const NUM = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;

function scanner(d) {
  let p = 0;
  const n = d.length;
  const skip = () => { while (p < n) { const c = d.charCodeAt(p); if (c === 32 || c === 44 || c === 9 || c === 10 || c === 13 || c === 12) p++; else break; } };
  return {
    done() { skip(); return p >= n; },
    isCmd() { skip(); const c = d[p]; return c !== undefined && /[A-Za-z]/.test(c); },
    cmd() { skip(); return d[p++]; },
    hasNum() { skip(); const c = d[p]; return c !== undefined && /[-+.\d]/.test(c); },
    num() { skip(); NUM.lastIndex = p; const m = NUM.exec(d); if (!m) { p++; return NaN; } p = NUM.lastIndex; return parseFloat(m[0]); },
    flag() { skip(); const c = d[p++]; return c === '1' ? 1 : 0; },
    skipChar() { p++; },
  };
}

export function parsePathD(d) {
  const s = scanner(String(d || ''));
  const subpaths = [];
  let cur = null;
  let x = 0, y = 0, sx = 0, sy = 0;
  let lastC2 = null, lastQ = null;
  let cmd = '';
  const ensure = () => { if (!cur) { cur = { closed: false, cmds: [{ t: 'M', x, y }] }; subpaths.push(cur); } };
  let guard = 0;
  while (!s.done() && guard++ < 5e7) {
    if (s.isCmd()) cmd = s.cmd();
    else if (!cmd || !s.hasNum()) { s.skipChar(); continue; }
    const rel = cmd >= 'a';
    const C = cmd.toUpperCase();
    if (C === 'Z') {
      if (cur) { cur.closed = true; cur = null; }
      x = sx; y = sy; lastC2 = lastQ = null;
      cmd = '';
      continue;
    }
    if (!s.hasNum()) continue;
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (C) {
      case 'M': {
        x = sx = s.num() + ox; y = sy = s.num() + oy;
        cur = { closed: false, cmds: [{ t: 'M', x, y }] }; subpaths.push(cur);
        cmd = rel ? 'l' : 'L';
        lastC2 = lastQ = null;
        break;
      }
      case 'L': ensure(); x = s.num() + ox; y = s.num() + oy; cur.cmds.push({ t: 'L', x, y }); lastC2 = lastQ = null; break;
      case 'H': ensure(); x = s.num() + ox; cur.cmds.push({ t: 'L', x, y }); lastC2 = lastQ = null; break;
      case 'V': ensure(); y = s.num() + oy; cur.cmds.push({ t: 'L', x, y }); lastC2 = lastQ = null; break;
      case 'C': {
        ensure();
        const x1 = s.num() + ox, y1 = s.num() + oy, x2 = s.num() + ox, y2 = s.num() + oy, nx = s.num() + ox, ny = s.num() + oy;
        cur.cmds.push({ t: 'C', x1, y1, x2, y2, x: nx, y: ny }); x = nx; y = ny; lastC2 = [x2, y2]; lastQ = null; break;
      }
      case 'S': {
        ensure();
        const x1 = lastC2 ? 2 * x - lastC2[0] : x, y1 = lastC2 ? 2 * y - lastC2[1] : y;
        const x2 = s.num() + ox, y2 = s.num() + oy, nx = s.num() + ox, ny = s.num() + oy;
        cur.cmds.push({ t: 'C', x1, y1, x2, y2, x: nx, y: ny }); x = nx; y = ny; lastC2 = [x2, y2]; lastQ = null; break;
      }
      case 'Q': {
        ensure();
        const qx = s.num() + ox, qy = s.num() + oy, nx = s.num() + ox, ny = s.num() + oy;
        cur.cmds.push(q2c(x, y, qx, qy, nx, ny)); x = nx; y = ny; lastQ = [qx, qy]; lastC2 = null; break;
      }
      case 'T': {
        ensure();
        const qx = lastQ ? 2 * x - lastQ[0] : x, qy = lastQ ? 2 * y - lastQ[1] : y;
        const nx = s.num() + ox, ny = s.num() + oy;
        cur.cmds.push(q2c(x, y, qx, qy, nx, ny)); x = nx; y = ny; lastQ = [qx, qy]; lastC2 = null; break;
      }
      case 'A': {
        ensure();
        const rx = s.num(), ry = s.num(), rot = s.num(), la = s.flag(), sw = s.flag();
        const nx = s.num() + ox, ny = s.num() + oy;
        for (const c of arcToCubics(x, y, rx, ry, rot, la, sw, nx, ny)) cur.cmds.push(c);
        x = nx; y = ny; lastC2 = lastQ = null; break;
      }
      default: s.skipChar(); cmd = '';
    }
  }
  return subpaths.filter(sp => sp.cmds.length > 1 && sp.cmds.every(c => isFinite(c.x) && isFinite(c.y)));
}

function q2c(x0, y0, qx, qy, x, y) {
  return { t: 'C', x1: x0 + 2 / 3 * (qx - x0), y1: y0 + 2 / 3 * (qy - y0), x2: x + 2 / 3 * (qx - x), y2: y + 2 / 3 * (qy - y), x, y };
}

export function pathToD(path, dec = 4) {
  const f = v => +v.toFixed(dec);
  return path.map(sp => sp.cmds.map(c => c.t === 'C'
    ? `C${f(c.x1)} ${f(c.y1)} ${f(c.x2)} ${f(c.y2)} ${f(c.x)} ${f(c.y)}`
    : `${c.t}${f(c.x)} ${f(c.y)}`).join(' ') + (sp.closed ? ' Z' : '')).join(' ');
}
