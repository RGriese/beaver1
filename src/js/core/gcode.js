// Operation list → G-code text for the selected firmware dialect.
//
// Dialects
//  legacy : GRBL 0.9 / GRBL with $32=0 (spindle mode, typical of CNC-router controllers such as the C4 Pro).
//           The laser does NOT switch off on G0 by itself, so every rapid is preceded by M5 and every
//           burn starts with M3 S<power>. Zero-power moves inside raster rows use S0.
//  grblM3 : GRBL 1.1 laser mode ($32=1), constant power M3; G0 moves are unlit by the firmware.
//  grbl   : GRBL 1.1 laser mode, dynamic power M4.
//  marlin : Marlin 2 laser: explicit G word on every line, M3/M5, inline S.

const fmt = v => { const r = Math.round(v * 1000) / 1000; return (Object.is(r, -0) ? 0 : r).toString(); };

/**
 * ops: from planner. device: profile. meta: { name, layers, ... }
 * returns { text, lines }
 */
export function generateGcode(ops, device, meta = {}) {
  const dialect = device.dialect || 'legacy';
  const sMax = +device.sMax || 1000;
  const sDec = sMax <= 1 ? 3 : sMax <= 100 ? 1 : 0;
  const S = p => { const v = Math.max(0, Math.min(sMax, p * sMax)); return +v.toFixed(sDec); };
  const explicitG = dialect === 'marlin';
  const out = [];
  const push = l => out.push(l);

  push(`; Beaver - ${meta.name || 'job'}`);
  push(`; Device: ${device.name || ''} — dialect: ${dialect}, S max ${sMax}`);
  if (meta.startFrom) push(`; Start from: ${meta.startFrom}`);
  if (meta.estimate) push(`; Estimated time: ${meta.estimate}`);
  push(`; Generated ${new Date().toISOString()}`);
  push('G21 ; millimetres');
  push('G90 ; absolute positioning');
  if (dialect === 'grbl') push('M4 S0');
  else if (dialect === 'grblM3') push('M3 S0');
  else push('M5');
  for (const l of String(device.header || '').split(/\r?\n/)) if (l.trim()) push(l.trim());

  let x = null, y = null, z = null, f = null, s = 0, laserOn = false, motion = null;
  const travelF = Math.max(1, +device.rapid || 3000);

  const word = (g) => { if (explicitG || motion !== g) { motion = g; return g + ' '; } return ''; };
  const laserOff = () => {
    if ((dialect === 'legacy' || dialect === 'marlin') && laserOn) { push('M5'); laserOn = false; s = 0; }
  };

  for (const o of ops) {
    switch (o.k) {
      case 'comment': push('; ' + o.text); break;
      case 'layer': push(`; Layer ${o.L.name}: ${o.L.mode}, ${o.L.speed} mm/min, ${o.L.power}%${o.L.passes > 1 ? `, ${o.L.passes} passes` : ''}`); break;
      case 'pass': push(`; Pass ${o.n} of ${o.of}`); break;
      case 'air': push(o.on ? 'M8' : 'M9'); break;
      case 'z':
        laserOff();
        if (z === null || Math.abs(o.z - z) > 1e-6) { push(`${word('G0')}Z${fmt(o.z)}`.trim()); z = o.z; }
        break;
      case 'move': {
        if (x !== null && Math.abs(o.x - x) < 1e-6 && Math.abs(o.y - y) < 1e-6) break;
        laserOff();
        let l = word('G0') + `X${fmt(o.x)} Y${fmt(o.y)}`;
        if (dialect === 'marlin') l += ` F${fmt(travelF)}`;
        push(l);
        x = o.x; y = o.y;
        break;
      }
      case 'cut': {
        if (x !== null && Math.abs(o.x - x) < 1e-6 && Math.abs(o.y - y) < 1e-6) break;
        const sv = S(o.p);
        if (dialect === 'legacy' || dialect === 'marlin') {
          if (!laserOn) {
            if (sv === 0) {
              // zero-power move while off: travel at feed with laser still off
              let l = word('G1') + `X${fmt(o.x)} Y${fmt(o.y)}`;
              if (f !== o.f) { l += ` F${fmt(o.f)}`; f = o.f; }
              push(l); x = o.x; y = o.y; break;
            }
            push(`M3 S${sv}`); laserOn = true; s = sv;
          }
        }
        let l = word('G1') + `X${fmt(o.x)} Y${fmt(o.y)}`;
        if (sv !== s) { l += ` S${sv}`; s = sv; }
        if (f !== o.f) { l += ` F${fmt(o.f)}`; f = o.f; }
        push(l);
        x = o.x; y = o.y;
        break;
      }
    }
  }
  // footer
  if (dialect === 'grbl' || dialect === 'grblM3') { push(`${word('G1')}S0`.trim()); }
  push('M5');
  if (device.airAssist) push('M9');
  if (device.returnToOrigin) { motion = null; push('G0 X0 Y0'); }
  for (const l of String(device.footer || '').split(/\r?\n/)) if (l.trim()) push(l.trim());
  push('M2');
  return { text: out.join('\n') + '\n', lines: out };
}

/** Clean a G-code text for streaming: strip comments/blank lines, upper-case, trim. */
export function cleanGcodeLines(text) {
  const out = [];
  for (let l of String(text).split(/\r?\n/)) {
    l = l.replace(/\(.*?\)/g, '').replace(/;.*$/, '').trim();
    if (l) out.push(l.toUpperCase());
  }
  return out;
}

/**
 * Parse G-code text back into a preview path (machine coords) — used for "Run G-code file" previews
 * and for the simulator. Returns [{x0,y0,x1,y1,on,f,s}]
 */
export function parseGcodeMoves(text, { sMax = 1000, laserModeAuto = true } = {}) {
  const segs = [];
  let x = 0, y = 0, abs = true, motion = 0, f = 1000, s = 0, spindle = 0, inch = false;
  for (const raw of cleanGcodeLines(text)) {
    const words = raw.match(/[A-Z][-+]?[\d.]+/g) || [];
    let nx = x, ny = y, moved = false;
    for (const w of words) {
      const L = w[0], v = parseFloat(w.slice(1));
      if (L === 'G') {
        if (v === 0 || v === 1 || v === 2 || v === 3) motion = v;
        else if (v === 90) abs = true; else if (v === 91) abs = false;
        else if (v === 20) inch = true; else if (v === 21) inch = false;
      } else if (L === 'M') {
        if (v === 3 || v === 4) spindle = v; else if (v === 5) spindle = 0;
      } else if (L === 'X') { const q = inch ? v * 25.4 : v; nx = abs ? q : x + q; moved = true; }
      else if (L === 'Y') { const q = inch ? v * 25.4 : v; ny = abs ? q : y + q; moved = true; }
      else if (L === 'F') f = inch ? v * 25.4 : v;
      else if (L === 'S') s = v;
    }
    if (moved && raw.startsWith('$J=')) { x = nx; y = ny; continue; }
    if (moved) {
      const on = motion !== 0 && spindle !== 0 && s > 0;
      segs.push({ x0: x, y0: y, x1: nx, y1: ny, on, f: motion === 0 ? null : f, p: on ? Math.min(1, s / sMax) : 0 });
      x = nx; y = ny;
    }
  }
  return segs;
}
