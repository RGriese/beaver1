// Router CAM: turns images (and SVG/DXF vectors) into 3-axis toolpaths for a CNC router such as the
// AtomStack C4 Pro, and writes conservative GRBL G-code (.nc) that also runs on older GRBL 0.9.
//
// Coordinates: millimetres, X right, Y away from the operator (up on screen), Z up.
// Z0 is the top of the material; cuts are negative. The job's local area is 0..width × 0..height
// and is shifted by the chosen job origin (lower-left, centre, …) when G-code is written.
import { resample, adjust } from './image.js';
import { traceMask, maskFromGray } from './trace.js';
import { offsetPolys, boolean } from './clip.js';
import { pointInPoly, simplify } from './geom.js';

export const TOOL_TYPES = { flat: 'Flat end mill', ball: 'Ball nose', vbit: 'V-bit' };

export const TOOL_PRESETS = [
  { id: 'flat-3175', name: '1/8" (3.175 mm) flat end mill, 2 flutes', type: 'flat', dia: 3.175, flutes: 2 },
  { id: 'flat-3175-1', name: '1/8" (3.175 mm) single-flute (plastics, aluminium)', type: 'flat', dia: 3.175, flutes: 1 },
  { id: 'flat-2', name: '2 mm flat end mill, 2 flutes', type: 'flat', dia: 2, flutes: 2 },
  { id: 'flat-1', name: '1 mm flat end mill, 2 flutes', type: 'flat', dia: 1, flutes: 2 },
  { id: 'flat-6', name: '6 mm flat end mill, 2 flutes', type: 'flat', dia: 6, flutes: 2 },
  { id: 'flat-quarter', name: '1/4" (6.35 mm) flat end mill, 2 flutes', type: 'flat', dia: 6.35, flutes: 2 },
  { id: 'ball-3175', name: '1/8" (3.175 mm) ball nose, 2 flutes', type: 'ball', dia: 3.175, flutes: 2 },
  { id: 'ball-1588', name: '1/16" (1.588 mm) ball nose, 2 flutes', type: 'ball', dia: 1.588, flutes: 2 },
  { id: 'v30', name: '30° V-bit, 3.175 mm, 0.1 mm tip', type: 'vbit', dia: 3.175, angle: 30, tip: 0.1, flutes: 1 },
  { id: 'v60', name: '60° V-bit, 1.7 mm wide (engraving bit)', type: 'vbit', dia: 1.7, angle: 60, tip: 0, flutes: 2 },
  { id: 'v60-6', name: '60° V-bit, 6 mm', type: 'vbit', dia: 6, angle: 60, tip: 0, flutes: 2 },
  { id: 'v90', name: '90° V-bit, 6 mm', type: 'vbit', dia: 6, angle: 90, tip: 0, flutes: 2 },
  { id: 'diamond', name: 'Diamond engraving bit, 90°, 0.3 mm tip (tile, glass, stone)', type: 'vbit', dia: 3.175, angle: 90, tip: 0.3, flutes: 1, diamond: true },
];

// Materials with conservative starting data for a light 200 W / 12 000 rpm spindle (AtomStack C4 Pro).
// chip = safe chip load range in mm per tooth for a 1/8" (3.175 mm) bit (scaled for other sizes);
// doc = depth per pass as a fraction of the bit diameter; plunge = plunge feed as a fraction of the feed;
// maxFeed = gentlest sensible cutting feed limit for a light hobby gantry (mm/min); rpm = usable spindle range.
// Feed = rpm x flutes x chip load. Too small a chip load makes the bit rub and overheat (it goes dull or burns);
// too large a chip load, or too deep a pass, overloads it and can snap a small end mill.
export const MATERIALS = {
  // ---- the main list
  wood: { group: 'main', name: 'Wood (general: pine, poplar, birch)', chip: [0.07, 0.12], doc: 0.35, plunge: 0.25, maxFeed: 1200, rpm: [7000, 12000], note: 'A safe middle setting for most woods. Pick a specific wood below for better results.' },
  aluminium: { group: 'main', name: 'Aluminium (light cuts only)', chip: [0.02, 0.05], doc: 0.08, docMax: 0.3, plunge: 0.15, maxFeed: 350, rpm: [7000, 12000], note: 'Only very light cuts on a 200 W spindle. Use a single-flute bit made for aluminium, and lubricate (WD-40 or alcohol). Clear the chips often.' },
  tile: { group: 'main', name: 'Ceramic tile (diamond bit, engraving only)', chip: [0.005, 0.03], doc: 0.05, docMax: 0.08, maxDepth: 0.5, plunge: 0.3, maxFeed: 200, rpm: [10000, 12000], needs: 'diamond', noChipCheck: true, engraveOnly: true,
    note: 'Use a diamond engraving bit only; any carbide bit is ruined at once. Engrave the glaze 0.2–0.5 mm deep, very slowly, and keep it wet with a few drops of water. Wear a mask: tile dust contains silica.' },
  acrylic: { group: 'main', name: 'Acrylic, cast (Plexiglas)', chip: [0.05, 0.10], doc: 0.25, plunge: 0.2, maxFeed: 900, rpm: [7000, 11000], note: 'Single-flute (O-flute) bits work best. If chips melt and weld to the bit, raise the feed or lower the rpm.' },
  steel: { group: 'main', name: 'Mild steel (shallow engraving only)', chip: [0.008, 0.02], doc: 0.015, docMax: 0.05, maxDepth: 0.3, plunge: 0.2, maxFeed: 120, rpm: [9000, 12000], needs: 'engrave', engraveOnly: true,
    note: 'A 200 W spindle can only engrave steel lightly: use a carbide V-bit or engraving bit, 0.05 mm per pass, at most about 0.3 mm deep, with cutting oil. End mills will break. Wear eye protection: hot chips fly.' },
  // ---- more woods
  softwood: { group: 'wood', name: 'Softwood (pine, cedar, spruce, fir)', chip: [0.08, 0.13], doc: 0.5, plunge: 0.3, maxFeed: 1400, rpm: [7000, 12000], note: 'Cuts easily. If the edges are fuzzy, use a sharper bit or a finishing pass.' },
  hardwood: { group: 'wood', name: 'Hardwood (oak, maple, walnut, cherry)', chip: [0.06, 0.10], doc: 0.25, plunge: 0.25, maxFeed: 1000, rpm: [7000, 12000], note: 'Take shallow passes. Burn marks mean the bit is rubbing: raise the feed a little or lower the rpm.' },
  exotic: { group: 'wood', name: 'Very hard wood (ipe, jatoba, purpleheart)', chip: [0.05, 0.08], doc: 0.15, plunge: 0.2, maxFeed: 700, rpm: [7000, 12000], note: 'Very dense and hard on bits. Go slow and shallow, and keep the bit cool.' },
  plywood: { group: 'wood', name: 'Plywood / Baltic birch', chip: [0.08, 0.13], doc: 0.35, plunge: 0.25, maxFeed: 1200, rpm: [7000, 12000], note: 'Glue layers dull bits faster. Down-cut or compression bits leave cleaner top edges.' },
  mdf: { group: 'wood', name: 'MDF / HDF', chip: [0.10, 0.18], doc: 0.5, plunge: 0.3, maxFeed: 1500, rpm: [7000, 12000], note: 'Very fine dust: use dust extraction and a mask.' },
  bamboo: { group: 'wood', name: 'Bamboo board', chip: [0.06, 0.10], doc: 0.25, plunge: 0.25, maxFeed: 1000, rpm: [7000, 12000], note: 'Hard and fibrous, similar to hardwood.' },
  cork: { group: 'wood', name: 'Cork / balsa', chip: [0.10, 0.20], doc: 0.8, plunge: 0.35, maxFeed: 1500, rpm: [7000, 12000], note: 'Soft: hold it down well so it does not lift.' },
  acrylicx: { group: 'plastic', name: 'Acrylic, extruded', chip: [0.05, 0.10], doc: 0.2, plunge: 0.2, maxFeed: 800, rpm: [7000, 10000], note: 'Melts more easily than cast acrylic: keep the feed up and the rpm low, and blow chips away.' },
  polycarb: { group: 'plastic', name: 'Polycarbonate (Lexan)', chip: [0.05, 0.10], doc: 0.25, plunge: 0.2, maxFeed: 900, rpm: [7000, 11000], note: 'Tough plastic; keep chips clearing so it does not melt.' },
  hdpe: { group: 'plastic', name: 'HDPE / UHMW / cutting board', chip: [0.08, 0.15], doc: 0.4, plunge: 0.25, maxFeed: 1200, rpm: [7000, 11000], note: 'Soft plastic that can melt: keep the feed up. Hold it down well, it flexes.' },
  delrin: { group: 'plastic', name: 'Acetal (Delrin / POM)', chip: [0.06, 0.12], doc: 0.3, plunge: 0.25, maxFeed: 1000, rpm: [7000, 11000], note: 'Machines cleanly. Clear chips to avoid melting.' },
  pvcfoam: { group: 'plastic', name: 'PVC foam board (Sintra / Forex)', chip: [0.08, 0.15], doc: 0.5, plunge: 0.3, maxFeed: 1300, rpm: [7000, 11000], note: 'Cuts easily; avoid breathing the dust.' },
  foam: { group: 'plastic', name: 'Foam (XPS / EPS / tooling foam)', chip: [0.08, 0.25], doc: 1.0, plunge: 0.35, maxFeed: 1500, rpm: [7000, 10000], note: 'Very soft: deep passes are fine. Hold it with double-sided tape.' },
  wax: { group: 'plastic', name: 'Machinable wax', chip: [0.10, 0.20], doc: 0.8, plunge: 0.3, maxFeed: 1500, rpm: [7000, 10000], note: 'Great for test carvings. Keep the rpm moderate so the wax does not smear.' },
  pcb: { group: 'metal', name: 'PCB (FR-4 / copper board)', chip: [0.02, 0.05], doc: 0.1, plunge: 0.2, maxFeed: 400, rpm: [10000, 12000], note: 'Glass fibre dust is harmful: vacuum it up and wear a mask. Use small, sharp bits.' },
  brass: { group: 'metal', name: 'Brass (engraving)', chip: [0.02, 0.04], doc: 0.05, plunge: 0.15, maxFeed: 300, rpm: [7000, 12000], note: 'Engraving depth only. Go slow and shallow.' },
};
export const MATERIAL_GROUPS = { main: 'Common materials', wood: 'More woods', plastic: 'More plastics and foams', metal: 'More metals' };
/** Options for a grouped material drop-down: [[groupLabel, [[key, name], ...]], ...] */
export function materialOptions() {
  return Object.entries(MATERIAL_GROUPS).map(([g, label]) => [label, Object.entries(MATERIALS).filter(([, m]) => m.group === g).map(([k, m]) => [k, m.name])]);
}
/** Is this bit suitable for the material at all? */
export function bitSuits(material, tool) {
  const m = MATERIALS[material] || MATERIALS.wood;
  if (m.needs === 'diamond') return !!tool.diamond;
  if (m.needs === 'engrave') return tool.type === 'vbit' && !tool.diamond;
  return !tool.diamond;
}
const fmtLen = d => Math.abs(d - 3.175) < 0.01 ? '1/8"' : Math.abs(d - 6.35) < 0.01 ? '1/4"' : `${+d.toFixed(2)} mm`;
const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
/**
 * Suggested starting feeds and speeds for a material + bit on this machine, chosen so the chip
 * load stays inside the safe range (not rubbing, not overloaded) with a conservative depth per pass.
 * device: { spindleMaxRpm, spindleMinRpm, cutFeedMax, zRate } (all optional)
 */
export function materialSettings(material, tool, device = {}) {
  const m = MATERIALS[material] || MATERIALS.wood;
  const dia = +tool.dia || 3.175, flutes = clampN(Math.round(+tool.flutes || 2), 1, 4);
  const [lo, hi] = chipRange(material, tool);
  const target = lo + (hi - lo) * 0.25;                   // the gentle end of the safe range
  const rpmMax = Math.min(+device.spindleMaxRpm || 12000, m.rpm[1]);
  const rpmMin = Math.min(rpmMax, Math.max(+device.spindleMinRpm || 7000, m.rpm[0]));
  const feedCap = Math.min(+device.cutFeedMax || 1500, m.maxFeed);
  // run as fast a spindle as the feed limit allows while keeping the chip load at the target
  let rpm = clampN(feedCap / (flutes * target), rpmMin, rpmMax);
  let feed = Math.min(feedCap, rpm * flutes * target);
  rpm = Math.round(rpm / 100) * 100;
  feed = Math.max(30, Math.round(feed / 10) * 10);
  const effDia = tool.type === 'vbit' ? Math.min(dia, 3.175) : dia;
  const passDepth = Math.round(clampN(m.doc * effDia * (dia < 2 ? 0.7 : 1), 0.01, Math.min(3, m.docMax || 3)) * 100) / 100;
  const plunge = Math.max(20, Math.round(Math.min(feed * m.plunge, +device.zRate || 600) / 10) * 10);
  return { feed, plunge, passDepth, rpm, flutes, chipLoad: feed / (rpm * flutes), chipRange: [lo, hi], note: m.note, maxDepth: m.maxDepth };
}
/** Safe chip load range (mm/tooth) for a material and bit; it grows with the bit diameter. */
export function chipRange(material, tool) {
  const m = MATERIALS[material] || MATERIALS.wood;
  const dia = +tool.dia || 3.175;
  const size = clampN(dia / 3.175, 0.4, 1.8);
  const typeK = tool.type === 'vbit' ? 0.6 : tool.type === 'ball' ? 0.9 : 1;
  return [m.chip[0] * size * typeK, m.chip[1] * size * typeK];
}
/**
 * Check feeds and speeds against what keeps a bit alive. Returns [{ level: 'ok'|'warn'|'danger', msg }].
 */
/** How deep a V-bit's pointed part reaches before its full width (deeper, the straight part cuts too). */
export function vbitConeDepth(tool = {}) {
  if (tool.type !== 'vbit') return Infinity;
  const half = Math.max(1, Math.min(179, +tool.angle || 60)) * Math.PI / 360;
  return Math.max(0, ((+tool.dia || 3.175) - (+tool.tip || 0)) / 2) / Math.tan(half);
}

export function checkCutting(O, device = {}) {
  const tool = O.tool || {}, flutes = clampN(Math.round(+tool.flutes || 2), 1, 4);
  const rpm = +O.rpm || 0, feed = +O.feed || 0, out = [];
  if (!rpm || !feed) return [{ level: 'danger', msg: 'Feed and spindle speed must be set.' }];
  const chip = feed / (rpm * flutes), [lo, hi] = chipRange(O.material, tool);
  const m = MATERIALS[O.material] || MATERIALS.wood;
  const sug = materialSettings(O.material, tool, device);
  const fmt = v => (Math.round(v * 1000) / 1000).toFixed(3);
  // the bit has to suit the material before anything else matters
  if (m.needs === 'diamond' && !tool.diamond) out.push({ level: 'danger', msg: `${m.name.split(' (')[0]} needs a diamond engraving bit. A carbide bit will be ruined at once.` });
  if (m.needs === 'engrave' && tool.type !== 'vbit') out.push({ level: 'danger', msg: `Use a carbide V-bit or engraving bit for ${m.name.split(' (')[0].toLowerCase()}. An end mill is likely to break.` });
  if (tool.diamond && m.needs !== 'diamond') out.push({ level: 'warn', msg: 'A diamond engraving bit is meant for tile, glass and stone; it clogs in wood, plastic and soft metal.' });
  if (m.engraveOnly && (O.op === 'outside' || O.op === 'inside' || O.op === 'pocket')) out.push({ level: 'danger', msg: `${m.name.split(' (')[0]} can only be engraved on this machine; it cannot be cut out or pocketed.` });
  if (m.maxDepth && Math.abs(+O.depth || 0) > m.maxDepth + 1e-6) out.push({ level: 'danger', msg: `${Math.abs(+O.depth)} mm is too deep for ${m.name.split(' (')[0].toLowerCase()}: keep the carving depth at ${m.maxDepth} mm or less.` });
  const machineLimited = sug.chipLoad < lo * 0.95 && chip >= sug.chipLoad * 0.95 && chip <= hi && bitSuits(O.material, tool);
  const better = (+tool.dia || 3.175) > 3.3 ? 'or use a 1/8" bit' : flutes > 1 ? 'or use a single-flute bit' : 'and keep an eye on the bit';
  if (m.noChipCheck) { /* chip load does not apply to abrasive diamond engraving */ }
  else if (machineLimited) out.push({ level: 'info', msg: `A ${fmtLen(+tool.dia || 3.175)} bit would like a chip load of ${fmt(lo)}–${fmt(hi)} mm, but this light machine can only manage about ${fmt(chip)} mm. These are the gentlest settings it can run; expect some extra wear, ${better}.` });
  else if (chip < lo * 0.6) out.push({ level: 'danger', msg: `Chip load ${fmt(chip)} mm is far too low: the bit will rub, overheat and go dull. Raise the feed or lower the rpm.` });
  else if (chip < lo * 0.95) out.push({ level: 'warn', msg: `Chip load ${fmt(chip)} mm is low: the bit may rub and heat up. Raise the feed or lower the rpm.` });
  else if (chip > hi * 1.5) out.push({ level: 'danger', msg: `Chip load ${fmt(chip)} mm is far too high: this can snap the bit. Lower the feed or raise the rpm.` });
  else if (chip > hi * 1.05) out.push({ level: 'warn', msg: `Chip load ${fmt(chip)} mm is high: risk of chipping or breaking the bit. Lower the feed or raise the rpm.` });
  const cone = vbitConeDepth(tool), depth = Math.abs(+O.depth || 0);
  if (O.op !== 'photo' && depth > cone + 0.01) out.push({ level: 'warn', msg: `This V-bit is ${fmtLen(+tool.dia)} wide, so its point is only ${(Math.round(cone * 100) / 100)} mm long. Deeper than that, its straight part cuts too and the lines come out wider than planned. Set the depth to ${(Math.floor(cone * 100) / 100)} mm or less.` });
  const pd = +O.passDepth || 0, dia = +tool.dia || 3.175;
  if (pd > sug.passDepth * 2 || pd > dia) out.push({ level: 'danger', msg: `${pd} mm per pass is much deeper than the suggested ${sug.passDepth} mm: high risk of breaking the bit.` });
  else if (pd > sug.passDepth * 1.25) out.push({ level: 'warn', msg: `${pd} mm per pass is deeper than the suggested ${sug.passDepth} mm.` });
  if (rpm > (+device.spindleMaxRpm || 12000)) out.push({ level: 'warn', msg: `The spindle tops out at ${device.spindleMaxRpm || 12000} rpm.` });
  if ((+O.plunge || 0) > feed) out.push({ level: 'warn', msg: 'The plunge rate is faster than the feed rate; plunging is harder on the bit.' });
  const cap = Math.min(+device.cutFeedMax || 1500, m.maxFeed);
  if (feed > cap * 1.3) out.push({ level: 'warn', msg: `${feed} mm/min is fast for this material on a light machine (suggested up to ${cap}).` });
  if (!out.some(c => c.level !== 'info')) out.unshift({ level: 'ok', msg: m.noChipCheck ? 'Settings are within the safe range for diamond engraving.' : `Chip load ${fmt(chip)} mm per tooth is in the safe range (${fmt(lo)}–${fmt(hi)}).` });
  return out;
}

export const OPERATIONS = {
  photo: 'Photo engraving (V-bit lines, wider where darker)',
  relief: '3D relief carving (grey levels → depth)',
  pocket: 'Pocket (clear the dark areas)',
  layers: 'Colour layers (each colour to its own depth)',
  outline: 'Engrave outlines (on the line)',
  outside: 'Cut out — outside the line',
  inside: 'Cut — inside the line',
};

export function defaultCam() {
  return {
    op: 'relief',
    colors: 'brightness',   // 'brightness' (photos) | 'ink' (black lines only: cartoons, logos)
    bitSizes: {},           // the user's own measurements per bit preset: { id: { dia, angle, tip, flutes } }
    layerCount: 0,          // colour layers: how many colours (0 = found by itself)
    layerDepths: [],        // colour layers: the depth of each colour, in the order of the picture's colours
    width: 100, height: 100, lockAspect: true,
    // material (stock) and where the design sits on it; X0 Y0 = lower-left corner of the material
    material: 'wood', autoFeeds: true,
    stockW: 200, stockH: 150, thickness: 12,
    placeX: 50, placeY: 25,
    origin: 'material',                 // material | bl | tl | tr | br | c (design corners/centre)
    bit: 'ball-3175',
    // image preparation
    brightness: 0, contrast: 0, gamma: 1, invert: false, smooth: 1,
    darkIsDeep: true,                   // relief: black = deepest
    lineSpacing: 0.45,                  // photo engraving: distance between the lines (mm)
    finish: 'bare',                     // photo engraving: bare (grooves look dark) | painted (dark paint, grooves show light wood)
    threshold: 0.5, traceSmooth: 1, minArea: 1, // vector ops from a picture
    // tool
    tool: { type: 'ball', dia: 3.175, angle: 30, tip: 0.1, flutes: 2 },
    // depths
    depth: 3,                           // relief max depth, or cut depth
    passDepth: 1,                       // max depth per pass (step-down)
    passMode: 'auto',                   // auto: equal passes no deeper than passDepth; count: exactly `passes` passes
    passes: 3,
    leave: 0.2,                         // relief roughing: material left for the finishing pass
    // strategy
    stepover: 15,                       // % of tool diameter (finishing)
    roughStepover: 40,                  // % of tool diameter (relief roughing passes)
    resolution: 0.2,                    // relief sample spacing along a line (mm)
    scan: 'x',                          // x | y | xy
    direction: 'conventional',          // conventional | climb
    tabs: true, tabCount: 4, tabWidth: 4, tabHeight: 1.5,
    // feeds & speeds (AtomStack C4 Pro: 200 W, 12 000 rpm spindle)
    rpm: 10000, feed: 600, plunge: 150, safeZ: 5, spinup: 3,
  };
}

// ---------------------------------------------------------------- tools
/** Height of the cutter surface above its tip at radius r (mm). Infinity outside the cutter. */
export function toolProfile(tool) {
  const R = Math.max(0.01, (+tool.dia || 3.175) / 2);
  if (tool.type === 'ball') return r => (r > R + 1e-9 ? Infinity : R - Math.sqrt(Math.max(0, R * R - r * r)));
  if (tool.type === 'vbit') {
    const half = Math.max(1, Math.min(179, +tool.angle || 60)) / 2 * Math.PI / 180;
    const rt = Math.min(R, Math.max(0, (+tool.tip || 0) / 2));
    const t = Math.tan(half);
    return r => (r > R + 1e-9 ? Infinity : r <= rt ? 0 : (r - rt) / t);
  }
  return r => (r > R + 1e-9 ? Infinity : 0);
}
export function toolLabel(tool) {
  const d = +tool.dia;
  if (tool.type === 'vbit') return `${tool.angle}° V-bit, ${d} mm`;
  return `${d} mm ${tool.type === 'ball' ? 'ball nose' : 'flat end mill'}`;
}
/** Grid kernel: cells under the cutter with the cutter-surface height at each. */
export function toolKernel(tool, cell) {
  const prof = toolProfile(tool), R = (+tool.dia || 3.175) / 2;
  const n = Math.max(0, Math.ceil(R / cell - 1e-9));
  const di = [], dj = [], hh = [];
  for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) {
    const h = prof(Math.hypot(i, j) * cell);
    if (h === Infinity) continue;
    di.push(i); dj.push(j); hh.push(h);
  }
  return { n, di: Int32Array.from(di), dj: Int32Array.from(dj), h: Float32Array.from(hh) };
}

// ---------------------------------------------------------------- sources
/**
 * Prepare a picture for the router: grey Float32Array (0 black … 1 white), resampled to cols × rows with
 * the user's adjustments applied. Row 0 is the TOP of the picture.
 */
export function prepareGray(src, cols, rows, O) {
  const g = resample(O.colors === 'ink' && src.grayInk ? src.grayInk : src.gray, src.w, src.h, cols, rows);
  adjust(g, cols, rows, { brightness: +O.brightness || 0, contrast: +O.contrast || 0, gamma: +O.gamma || 1, invert: !!O.invert });
  for (let p = 0; p < (O.smooth | 0); p++) boxBlur(g, cols, rows);
  return g;
}
function boxBlur(g, cols, rows) {
  const t = new Float32Array(g.length);
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    let s = 0, n = 0;
    for (let k = -1; k <= 1; k++) { const xx = x + k; if (xx >= 0 && xx < cols) { s += g[y * cols + xx]; n++; } }
    t[y * cols + x] = s / n;
  }
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    let s = 0, n = 0;
    for (let k = -1; k <= 1; k++) { const yy = y + k; if (yy >= 0 && yy < rows) { s += t[yy * cols + x]; n++; } }
    g[y * cols + x] = s / n;
  }
}

/** Fill polygons (mm, Y up, even-odd) into a grey grid: inside = 0 (black), outside = 1. Row 0 = top. */
export function rasterizePolys(polys, width, height, cols, rows) {
  const g = new Float32Array(cols * rows).fill(1);
  const edges = [];
  for (const p of polys) {
    if (!p.closed || p.pts.length < 3) continue;
    const n = p.pts.length;
    for (let i = 0; i < n; i++) { const a = p.pts[i], b = p.pts[(i + 1) % n]; if (a[1] !== b[1]) edges.push(a[0], a[1], b[0], b[1]); }
  }
  const xs = [];
  for (let r = 0; r < rows; r++) {
    const y = height - (r + 0.5) * height / rows;
    xs.length = 0;
    for (let e = 0; e < edges.length; e += 4) {
      const y0 = edges[e + 1], y1 = edges[e + 3];
      if ((y0 > y) !== (y1 > y)) xs.push(edges[e] + (y - y0) / (y1 - y0) * (edges[e + 2] - edges[e]));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil(xs[k] / width * cols - 0.5)), c1 = Math.min(cols - 1, Math.floor(xs[k + 1] / width * cols - 0.5));
      for (let c = c0; c <= c1; c++) g[r * cols + c] = 0;
    }
  }
  return g;
}

/** Trace the dark areas of a picture into closed outlines (mm, Y up, local job coordinates). */
export function traceSource(src, O) {
  const long = Math.max(src.w, src.h), k = Math.min(1, 1200 / long);
  const tw = Math.max(2, Math.round(src.w * k)), th = Math.max(2, Math.round(src.h * k));
  const g = prepareGray(src, tw, th, { ...O, smooth: Math.min(1, O.smooth | 0) });
  const mask = maskFromGray(g, +O.threshold || 0.5, false);
  const pxW = O.width / tw, pxH = O.height / th;
  const minAreaPx = Math.max(1, (+O.minArea || 0) / (pxW * pxH));
  const loops = traceMask(mask, tw, th, { simplifyTol: 0.6, minArea: minAreaPx, smooth: O.traceSmooth | 0 });
  return loops.map(l => ({ closed: true, pts: l.pts.map(([x, y]) => [x * pxW, (th - y) * pxH]) }));
}

/** Scale vector polylines (any units, Y up) into the job's 0..width × 0..height box. */
export function fitPolys(polys, width, height) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const p of polys) for (const [x, y] of p.pts) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; }
  if (!isFinite(a)) return [];
  const sx = width / Math.max(1e-9, c - a), sy = height / Math.max(1e-9, d - b);
  return polys.map(p => ({ closed: p.closed, pts: p.pts.map(([x, y]) => [(x - a) * sx, (y - b) * sy]) }));
}

// ---------------------------------------------------------------- 3D relief
const tick = () => new Promise(r => setTimeout(r, 0));

/**
 * Build the target surface and the tool-compensated ("drop cutter") surface.
 * T: target Z per grid point (≤ 0). Zc: lowest Z the tool tip may reach above that grid point
 * without cutting below the target anywhere under the cutter.
 */
export async function reliefSurface(src, O, onProgress) {
  const W = +O.width, H = +O.height, depth = Math.abs(+O.depth || 0);
  let res = Math.max(0.02, +O.resolution || 0.2);
  const warnings = [];
  const maxCells = 4.5e6;
  let cols = Math.round(W / res) + 1, rows = Math.round(H / res) + 1;
  if (cols * rows > maxCells) {
    res = Math.sqrt(W * H / maxCells) * 1.02;
    cols = Math.round(W / res) + 1; rows = Math.round(H / res) + 1;
    warnings.push(`Resolution coarsened to ${res.toFixed(2)} mm to keep the job manageable.`);
  }
  // sample spacing may not match W exactly after rounding: use separate x/y spacing
  const dx = W / (cols - 1), dy = H / (rows - 1);
  const g = src.polys ? rasterizePolys(src.polys, W, H, cols, rows) : prepareGray(src, cols, rows, O);
  if (src.polys) for (let p = 0; p < (O.smooth | 0); p++) boxBlur(g, cols, rows);
  const T = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    const srcRow = (rows - 1 - j) * cols; // grid row j counts from the bottom (Y up)
    for (let i = 0; i < cols; i++) {
      const v = g[srcRow + i];
      T[j * cols + i] = -depth * (O.darkIsDeep === false ? v : 1 - v);
    }
  }
  const cell = Math.min(dx, dy);
  const K = toolKernel(O.tool, cell);
  const Zc = new Float32Array(cols * rows);
  const { n } = K, kn = K.h.length, di = K.di, dj = K.dj, kh = K.h;
  const off = new Int32Array(kn);
  for (let k = 0; k < kn; k++) off[k] = dj[k] * cols + di[k];
  let t0 = performance.now();
  for (let j = 0; j < rows; j++) {
    const inner = j >= n && j < rows - n;
    for (let i = 0; i < cols; i++) {
      let z = -Infinity;
      const c = j * cols + i;
      if (inner && i >= n && i < cols - n) {
        for (let k = 0; k < kn; k++) { const v = T[c + off[k]] - kh[k]; if (v > z) z = v; }
      } else {
        for (let k = 0; k < kn; k++) {
          const ii = i + di[k], jj = j + dj[k];
          if (ii < 0 || jj < 0 || ii >= cols || jj >= rows) continue;
          const v = T[c + off[k]] - kh[k]; if (v > z) z = v;
        }
      }
      Zc[c] = z;
    }
    if (performance.now() - t0 > 60) { t0 = performance.now(); onProgress && onProgress(0.6 * j / rows, 'Compensating for the cutter shape…'); await tick(); }
  }
  return { cols, rows, dx, dy, T, Zc, warnings };
}

/** Ramer–Douglas–Peucker on 3D points. */
export function rdp3(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]], t2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    const A = pts[a], B = pts[b];
    const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2], L2 = ux * ux + uy * uy + uz * uz;
    let best = -1, bd = t2;
    for (let i = a + 1; i < b; i++) {
      const P = pts[i];
      let px = P[0] - A[0], py = P[1] - A[1], pz = P[2] - A[2];
      if (L2 > 0) { const t = Math.max(0, Math.min(1, (px * ux + py * uy + pz * uz) / L2)); px -= t * ux; py -= t * uy; pz -= t * uz; }
      const d = px * px + py * py + pz * pz;
      if (d > bd) { bd = d; best = i; }
    }
    if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Indices of the raster lines for a given spacing (always includes the last line). */
function lineIndices(count, step) {
  const out = [];
  for (let k = 0; k < count; k += step) out.push(k);
  if (out[out.length - 1] !== count - 1) out.push(count - 1);
  return out;
}

/**
 * 3D relief toolpaths: optional step-down roughing passes (with material left for finishing),
 * then a continuous zig-zag finishing pass over the compensated surface (X, Y or both).
 * Returns { chains, warnings, surface }.
 */
export async function reliefToolpath(src, O, onProgress) {
  const S = await reliefSurface(src, O, onProgress);
  const { cols, rows, dx, dy, Zc } = S;
  const warnings = [...S.warnings];
  const dia = +O.tool.dia;
  const chains = [];
  const tol = 0.01;
  let minZ = 0;
  for (let i = 0; i < Zc.length; i++) if (Zc[i] < minZ) minZ = Zc[i];
  const at = (i, j) => Zc[j * cols + i];
  const P = (i, j, z) => [i * dx, j * dy, z];
  const scans = O.scan === 'xy' ? ['x', 'y'] : [O.scan === 'y' ? 'y' : 'x'];
  // line geometry helpers for a scan direction: "u" runs along the line, "v" steps between lines
  const geo = s => s === 'x'
    ? { nu: cols, nv: rows, du: dx, dv: dy, pt: (u, v, z) => P(u, v, z), z: (u, v) => at(u, v) }
    : { nu: rows, nv: cols, du: dy, dv: dx, pt: (u, v, z) => P(v, u, z), z: (u, v) => at(v, u) };

  // ---- roughing (step-down levels, material left on the surface)
  const pd = Math.abs(+O.passDepth || 0);
  const leave = Math.max(0, +O.leave || 0);
  if (pd > 0 && -minZ > pd + 1e-6) {
    const g = geo(scans[0]);
    const vstep = Math.max(1, Math.round((+O.roughStepover || 40) / 100 * dia / g.dv));
    const lines = lineIndices(g.nv, vstep);
    const roughFloor = Math.min(0, minZ + leave);
    const levels = [];
    for (let k = 1; -k * pd > roughFloor + 1e-6; k++) levels.push(-k * pd);
    levels.push(roughFloor);
    let prevLevel = 0;
    for (let li = 0; li < levels.length; li++) {
      const lv = levels[li];
      const zAt = (u, v) => Math.max(Math.min(0, g.z(u, v) + leave), lv);
      let runsInLevel = [];
      lines.forEach((v, idx) => {
        const fwd = idx % 2 === 0;
        let run = null;
        const runs = [];
        for (let s = 0; s < g.nu; s++) {
          const u = fwd ? s : g.nu - 1 - s;
          const z = zAt(u, v);
          if (z < prevLevel - 1e-4) {
            if (!run) { run = []; const pu = fwd ? u - 1 : u + 1; if (pu >= 0 && pu < g.nu) run.push(g.pt(pu, v, zAt(pu, v))); }
            run.push(g.pt(u, v, z));
          } else if (run) { run.push(g.pt(u, v, z)); runs.push(run); run = null; }
        }
        if (run) runs.push(run);
        for (const r of runs) runsInLevel.push({ pts: rdp3(r, tol), v });
      });
      // link neighbouring runs without retracting when the hop is short; the link follows the surface
      let prev = null;
      for (const r of runsInLevel) {
        const chain = { pts: r.pts, approach: 1 }; // rapids stop 1 mm above the material; plunge from there
        if (prev) {
          const a = prev.pts[prev.pts.length - 1], b = r.pts[0];
          const hop = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (hop <= Math.max(2 * dia, 3 * g.dv * vstep)) {
            const link = linkAlong(a, b, (x, y) => Math.max(Math.min(0, sampleZc(S, x, y) + leave), lv), Math.min(dx, dy));
            chain.pts = rdp3([...link, ...r.pts], tol);
            chain.continue = true;
          }
        }
        chains.push(chain);
        prev = r;
      }
      prevLevel = lv;
      onProgress && onProgress(0.6 + 0.2 * (li + 1) / levels.length, 'Roughing passes…');
      await tick();
    }
  }

  // ---- finishing: continuous zig-zag over the compensated surface
  for (const s of scans) {
    const g = geo(s);
    const vstep = Math.max(1, Math.round((+O.stepover || 15) / 100 * dia / g.dv));
    const lines = lineIndices(g.nv, vstep);
    const pts = [];
    lines.forEach((v, idx) => {
      const fwd = idx % 2 === 0;
      const line = [];
      if (idx > 0) {
        // step over along the end column, following the surface (no gouging between lines)
        const pv = lines[idx - 1], u = fwd ? 0 : g.nu - 1;
        for (let w = pv + 1; w < v; w++) line.push(g.pt(u, w, g.z(u, w)));
      }
      for (let k = 0; k < g.nu; k++) { const u = fwd ? k : g.nu - 1 - k; line.push(g.pt(u, v, g.z(u, v))); }
      pts.push(...rdp3(line, tol));
    });
    chains.push({ pts, approach: 1, finishing: true });
    onProgress && onProgress(scans.length === 2 && s === 'x' ? 0.9 : 1, 'Finishing pass…');
    await tick();
  }
  if (pd > 0 && -minZ > pd + 1e-6 && leave === 0) warnings.push('Stock to leave is 0: the finishing pass re-traces the last roughing level.');
  if (!(-minZ > 0.001)) warnings.push('The picture produced no depth (is it blank, or is "dark is deep" the wrong way round?).');
  return { chains, warnings, surface: S, minZ };
}

// ---------------------------------------------------------------- photo engraving
// Parallel lines engraved with a V-bit. Each groove is as wide as the picture is dark at that spot,
// so neighbouring grooves just meet in black areas and vanish in white ones: the share of the surface
// that is grooved matches the darkness, like the dots of a printed photo. On bare wood the grooves read
// as dark (shadow); on a board painted dark first, they show light wood, so the picture is inverted.
export function photoSpacing(O) { return Math.min(3, Math.max(0.15, +O.lineSpacing || 0.45)); }
/** Depth that gives a groove of width w (mm) with this bit. */
export function grooveDepth(tool, w) {
  if (w <= 0) return 0;
  if (tool.type === 'vbit') {
    const t = Math.tan(Math.max(1, Math.min(179, +tool.angle || 30)) / 2 * Math.PI / 180), tip = Math.max(0, +tool.tip || 0);
    return Math.max(0, w - tip) / (2 * t);
  }
  const R = Math.max(0.05, (+tool.dia || 3.175) / 2);
  if (tool.type === 'ball') { const hw = Math.min(R, w / 2); return R - Math.sqrt(R * R - hw * hw); }
  return null; // a flat end mill cuts the same width at any depth
}
export function photoMaxDepth(O) {
  const d = grooveDepth(O.tool, photoSpacing(O));
  return d === null ? Math.min(1, Math.abs(+O.depth || 0.5)) : d;
}
export async function photoToolpath(src, O, onProgress) {
  const W = +O.width, H = +O.height, warnings = [];
  const sp = photoSpacing(O);
  const res = Math.min(sp / 2, Math.max(0.05, +O.resolution || 0.2));
  const cols = Math.max(2, Math.round(W / res) + 1), lines = Math.max(1, Math.floor(H / sp + 1e-9) + 1);
  const dx = W / (cols - 1), y0 = (H - (lines - 1) * sp) / 2; // centre the lines on the design
  // one grey value per line sample: each line averages the strip of picture it covers
  const g = src.polys ? rasterizePolys(src.polys, W, H, cols, lines) : prepareGray({ ...src }, cols, lines, O);
  const dmax = photoMaxDepth(O);
  const flat = grooveDepth(O.tool, 1) === null;
  if (O.tool.type !== 'vbit') warnings.push(flat ? 'Photo engraving needs a V-bit (30° is best): a flat end mill cuts the same width everywhere, so it can only vary the depth.' : 'Photo engraving is sharpest with a 30° V-bit; a ball nose works but shows less detail.');
  const lift = 0.3;                   // white areas: the bit lifts just clear of the surface
  const zFor = v => {
    const k = O.finish === 'painted' ? v : 1 - v; // share of the surface to groove
    if (k < 0.03) return lift;
    const d = flat ? k * dmax : grooveDepth(O.tool, k * sp);
    return -Math.max(0.02, Math.min(dmax, d));
  };
  const pts = [];
  for (let li = 0; li < lines; li++) {
    const row = lines - 1 - li;       // image row 0 is the top; line 0 is the front (lowest Y)
    const y = y0 + li * sp, fwd = li % 2 === 0, line = [];
    for (let k = 0; k < cols; k++) {
      const i = fwd ? k : cols - 1 - k;
      line.push([i * dx, y, zFor(g[row * cols + i])]);
    }
    if (li > 0) { const e = line[0]; pts.push([e[0], e[1], Math.max(lift, e[2])]); } // step to the next line just above the surface
    pts.push(...rdp3(line, 0.008));
    if (li % 40 === 0) { onProgress && onProgress(li / lines, 'Engraving lines…'); await tick(); }
  }
  const surfaceY = l => y0 + l * sp;
  if (O.finish === 'painted') warnings.push('Painted board: paint or stain the surface dark and let it dry before engraving. The grooves show light wood.');
  return { chains: [{ pts, approach: 1, finishing: true }], warnings, minZ: -dmax, photo: { lines, spacing: sp, maxDepth: dmax, firstY: surfaceY(0) } };
}

function sampleZc(S, x, y) {
  const i = Math.max(0, Math.min(S.cols - 1, Math.round(x / S.dx))), j = Math.max(0, Math.min(S.rows - 1, Math.round(y / S.dy)));
  return S.Zc[j * S.cols + i];
}
function linkAlong(a, b, zf, step) {
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(1, Math.ceil(L / step));
  const out = [];
  for (let k = 1; k < n; k++) { const t = k / n, x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t; out.push([x, y, zf(x, y)]); }
  return out;
}

// ---------------------------------------------------------------- 2.5D vector operations
/** How many passes a cut of this depth takes, and how deep each one is (equal passes). */
export function passPlan(O) {
  const depth = Math.abs(+O.depth || 0), max = Math.abs(+O.passDepth || 0) || depth || 1;
  const n = O.passMode === 'count' ? Math.max(1, Math.round(+O.passes || 1)) : Math.max(1, Math.ceil(depth / max - 1e-9));
  return { passes: n, each: depth / n };
}
export function depthLevels(depth, passDepth) {
  depth = Math.abs(+depth || 0); const pd = Math.abs(+passDepth || 0) || depth;
  if (depth <= 0) return [];
  const out = [];
  for (let k = 1; k * pd < depth - 1e-6; k++) out.push(-k * pd);
  out.push(-depth);
  return out;
}
const areaOf = pts => { let a = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] - pts[i][0]) * (pts[j][1] + pts[i][1]); return a / 2; }; // >0 = CCW (Y up)
const ccw = (pts, want) => (areaOf(pts) > 0) === want ? pts.slice() : pts.slice().reverse();
function rotateTo(pts, x, y) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < pts.length; i++) { const d = (pts[i][0] - x) ** 2 + (pts[i][1] - y) ** 2; if (d < bd) { bd = d; best = i; } }
  return pts.slice(best).concat(pts.slice(0, best));
}
const insideRegion = (x, y, region) => { let c = 0; for (const p of region) if (pointInPoly(x, y, p.pts)) c++; return c % 2 === 1; };
function segmentInside(a, b, region, step = 0.25) {
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(1, Math.ceil(L / step));
  for (let k = 0; k <= n; k++) { const t = k / n; if (!insideRegion(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, region)) return false; }
  return true;
}

/** Nearest-neighbour ordering; optional containment rule (holes / inner loops before outer). */
function orderLoops(loops, start = [0, 0], innerFirst = false) {
  const left = loops.map((l, i) => ({ l, i, box: bbox(l.pts) }));
  const deps = new Map();
  if (innerFirst) for (const a of left) for (const b of left) {
    if (a === b) continue;
    const p = b.l.pts[0];
    if (boxIn(b.box, a.box) && pointInPoly(p[0], p[1], a.l.pts)) { deps.set(a, (deps.get(a) || 0) + 1); (b.blocks ||= []).push(a); }
  }
  const out = []; let cur = start;
  while (left.length) {
    let best = -1, bd = Infinity;
    for (let k = 0; k < left.length; k++) {
      if ((deps.get(left[k]) || 0) > 0) continue;
      const p = left[k].l.pts;
      let d = Infinity;
      if (left[k].l.closed) for (const q of p) d = Math.min(d, (q[0] - cur[0]) ** 2 + (q[1] - cur[1]) ** 2);
      else d = Math.min((p[0][0] - cur[0]) ** 2 + (p[0][1] - cur[1]) ** 2, (p[p.length - 1][0] - cur[0]) ** 2 + (p[p.length - 1][1] - cur[1]) ** 2);
      if (d < bd) { bd = d; best = k; }
    }
    if (best < 0) best = 0;
    const it = left.splice(best, 1)[0];
    for (const b of it.blocks || []) deps.set(b, deps.get(b) - 1);
    let pts = it.l.pts;
    if (it.l.closed) pts = rotateTo(pts, cur[0], cur[1]);
    else if ((pts[pts.length - 1][0] - cur[0]) ** 2 + (pts[pts.length - 1][1] - cur[1]) ** 2 < (pts[0][0] - cur[0]) ** 2 + (pts[0][1] - cur[1]) ** 2) pts = pts.slice().reverse();
    out.push({ ...it.l, pts });
    const e = it.l.closed ? pts[0] : pts[pts.length - 1];
    cur = [e[0], e[1]];
  }
  return out;
}
const bbox = pts => { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (const [x, y] of pts) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; } return [a, b, c, d]; };
const boxIn = (i, o) => i[0] >= o[0] - 1e-9 && i[1] >= o[1] - 1e-9 && i[2] <= o[2] + 1e-9 && i[3] <= o[3] + 1e-9;

/** Closed loop at one depth, with holding tabs raised to tabTop where the loop passes them. */
function loopWithTabs(pts, z, tabs) {
  const closed = pts.concat([pts[0]]);
  if (!tabs || z >= tabs.top - 1e-9) return closed.map(p => [p[0], p[1], z]);
  const cum = [0];
  for (let i = 1; i < closed.length; i++) cum.push(cum[i - 1] + Math.hypot(closed[i][0] - closed[i - 1][0], closed[i][1] - closed[i - 1][1]));
  const total = cum[cum.length - 1];
  const spans = [];
  for (let k = 0; k < tabs.count; k++) {
    const c = total * (k + 0.5) / tabs.count, hw = tabs.len / 2;
    spans.push([Math.max(0, c - hw), Math.min(total, c + hw)]);
  }
  const breaks = new Set(cum);
  for (const [a, b] of spans) { breaks.add(a); breaks.add(b); }
  const ds = [...breaks].sort((a, b) => a - b);
  const inTab = d => spans.some(([a, b]) => d > a + 1e-9 && d < b - 1e-9);
  const posAt = d => {
    let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
    const t = (d - cum[i - 1]) / Math.max(1e-12, cum[i] - cum[i - 1]);
    return [closed[i - 1][0] + (closed[i][0] - closed[i - 1][0]) * t, closed[i - 1][1] + (closed[i][1] - closed[i - 1][1]) * t];
  };
  const out = [];
  for (let k = 0; k < ds.length; k++) {
    const d = ds[k], [x, y] = posAt(d);
    const before = k > 0 && inTab((ds[k - 1] + d) / 2), after = k < ds.length - 1 && inTab((d + ds[k + 1]) / 2);
    const zb = before ? tabs.top : z, za = after ? tabs.top : z;
    out.push([x, y, zb]);
    if (za !== zb) out.push([x, y, za]);
  }
  return out;
}

/**
 * 2.5D operations on closed outlines (mm, Y up). op: pocket | outline | outside | inside.
 * Returns { chains, warnings }.
 */
export function vectorToolpath(polys, O) {
  const warnings = [];
  const dia = +O.tool.dia, R = dia / 2;
  // topDepth: start below the surface (a colour layer under a shallower one already cut)
  const top = Math.abs(+O.topDepth || 0);
  const levels = depthLevels(Math.abs(+O.depth || 0) - top, O.passDepth).map(z => z - top);
  if (!levels.length) return { chains: [], warnings: ['Cut depth is 0.'] };
  const conventional = O.direction !== 'climb';
  const closed = polys.filter(p => p.closed && p.pts.length > 2);
  const region = boolean(closed, [], 'union', 'evenodd');
  const chains = [];
  const safe = +O.safeZ;
  if (O.tool.type === 'vbit' && O.op !== 'outline') warnings.push('A V-bit cuts a tapered wall; the size of pockets and cut-outs is set by its widest point.');

  if (O.op === 'pocket') {
    // rings are simplified to 0.03 mm: far finer than the bit shows, and without it the rounded corners of
    // each ring inward pile up into points 0.05 mm apart, which slows the machine down
    const tidy = ps => ps.map(p => ({ closed: true, pts: simplify(p.pts.concat([p.pts[0]]), 0.03).slice(0, -1) })).filter(p => p.pts.length > 2);
    const D = tidy(offsetPolys(region, -R, 'round'));
    if (!D.length) return { chains, warnings: ['The dark areas are narrower than the tool, so nothing can be pocketed. Use a smaller tool or a bigger size.'] };
    const so = Math.max(0.05, (+O.stepover || 40) / 100 * dia);
    const sets = [D];
    for (let k = 0; k < 4000; k++) { const nx = tidy(offsetPolys(sets[sets.length - 1], -so, 'round')); if (!nx.length) break; sets.push(nx); }
    let cur = [0, 0];
    for (const lv of levels) {
      let prevEnd = null;
      for (let s = sets.length - 1; s >= 0; s--) {
        // pocket walls: CCW = conventional with an M3 (clockwise) spindle; islands are the opposite
        const rings = sets[s].map(p => ({ closed: true, pts: ccw(p.pts, (areaOf(p.pts) > 0) === conventional) }));
        for (const r of orderLoops(rings, cur)) {
          const pts = r.pts.concat([r.pts[0]]).map(p => [p[0], p[1], lv]);
          const chain = { pts, approach: 1 };
          if (prevEnd && Math.hypot(pts[0][0] - prevEnd[0], pts[0][1] - prevEnd[1]) <= Math.max(3 * dia, 2.5 * so) && segmentInside(prevEnd, pts[0], D)) chain.continue = true;
          chains.push(chain);
          prevEnd = pts[pts.length - 1]; cur = [prevEnd[0], prevEnd[1]];
        }
      }
    }
    const covered = boolean(offsetPolys(D, R, 'round'), [], 'union');
    const missed = boolean(region, covered, 'difference');
    const missedArea = missed.reduce((a, p) => a + Math.abs(areaOf(p.pts)), 0);
    if (missedArea > 1) warnings.push(`About ${Math.round(missedArea)} mm² of the dark areas is narrower than the tool and stays uncut.`);
    return { chains, warnings };
  }

  // contour operations: all depth levels of one contour before moving to the next
  let loops;
  if (O.op === 'outline') loops = polys.filter(p => p.pts.length > 1).map(p => ({ closed: p.closed, pts: p.pts }));
  else {
    const off = offsetPolys(region, O.op === 'inside' ? -R : R, 'round');
    if (!off.length) return { chains, warnings: ['Nothing left to cut after allowing for the tool size.'] };
    // outside profile: part is on the left of a CW loop → CW = conventional; holes/inside cuts reversed
    loops = off.map(p => {
      const isOuter = areaOf(p.pts) > 0;
      const partInside = O.op === 'outside' ? isOuter : !isOuter;
      return { closed: true, pts: ccw(p.pts, partInside ? !conventional : conventional) };
    });
  }
  const ordered = orderLoops(loops, [0, 0], O.op !== 'outline');
  const tabsOn = O.tabs && (O.op === 'outside' || O.op === 'inside') && +O.tabCount > 0 && +O.tabHeight > 0;
  const tabTop = -(Math.abs(+O.depth) - Math.min(Math.abs(+O.depth), +O.tabHeight || 0));
  for (const l of ordered) {
    const pts = [];
    levels.forEach((lv, k) => {
      if (l.closed) {
        const isOuterCut = O.op === 'outside' ? areaOf(l.pts) * (conventional ? -1 : 1) > 0 : false;
        const tabs = tabsOn && (O.op === 'inside' || isOuterCut) ? { count: Math.round(+O.tabCount), len: (+O.tabWidth || 4) + dia, top: tabTop } : null;
        pts.push(...loopWithTabs(l.pts, lv, tabs));
      } else {
        const seq = k % 2 === 0 ? l.pts : l.pts.slice().reverse();
        pts.push(...seq.map(p => [p[0], p[1], lv]));
      }
    });
    chains.push({ pts, approach: 1 });
  }
  if (tabsOn) warnings.push(`Holding tabs: ${Math.round(+O.tabCount)} per outer cut, ${O.tabWidth} mm wide × ${O.tabHeight} mm high.`);
  return { chains, warnings };
}

// ---------------------------------------------------------------- placement + G-code
export const ORIGINS = { material: 'Lower-left corner of the material', bl: 'Design lower left', tl: 'Design upper left', tr: 'Design upper right', br: 'Design lower right', c: 'Design centre' };
/** Translation from design-local coordinates to G-code coordinates. */
export function originOffset(O) {
  const W = +O.width, H = +O.height;
  if (!O.origin || O.origin === 'material') return [+O.placeX || 0, +O.placeY || 0];
  return { bl: [0, 0], tl: [0, -H], tr: [-W, -H], br: [-W, 0], c: [-W / 2, -H / 2] }[O.origin] || [0, 0];
}
/** The material block in G-code coordinates: { x0, y0, x1, y1, top, bottom } */
export function stockBox(O) {
  const [ox, oy] = originOffset(O);
  const x0 = ox - (+O.placeX || 0), y0 = oy - (+O.placeY || 0);
  return { x0, y0, x1: x0 + (+O.stockW || O.width), y1: y0 + (+O.stockH || O.height), top: 0, bottom: -Math.abs(+O.thickness || 10) };
}

const fmt = v => { const s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/\.?0+$/, ''); return s === '-0' ? '0' : s; };
const ascii = s => String(s).replace(/\s*\(/g, ' - ').replace(/\)/g, '').replace(/→/g, 'to').replace(/[—–]/g, '-').replace(/×/g, 'x').replace(/°/g, ' deg').replace(/[^\x20-\x7e]/g, '?');

/**
 * Write conservative GRBL G-code: every motion line carries its G word, comments in (), no arcs,
 * no canned cycles, no tool changes. Z0 = top of material.
 */
/** How the controller starts the spindle. Some controllers refuse "M3 S…"; some spindles have their own switch. */
export const SPINDLE_MODES = {
  speed: 'Beaver starts it at the set speed (M3 S…)',
  sfirst: 'Beaver sets the speed, then starts it (S…, then M3)',
  onoff: 'Beaver starts it, no speed (M3 only)',
  hand: 'I switch it on and off myself',
};
/** The lines that start the spindle in each mode. */
export function spindleOnLines(mode, S) {
  return mode === 'hand' ? [] : mode === 'onoff' ? ['M3'] : mode === 'sfirst' ? [`S${S}`, 'M3'] : [`M3 S${S}`];
}
export const spindleMode = device => SPINDLE_MODES[device?.spindle] ? device.spindle : 'speed';
/** True for a line that only switches the spindle (M3/M4/M5, with or without S), or sets S alone. */
export const isSpindleLine = line => /^(M0?[345](\s*S[\d.]+)?|S[\d.]+(\s*M0?[345])?)$/i.test(String(line).replace(/\s+/g, ' ').trim());
/** Make G-code from elsewhere (an opened .nc file) suit the spindle mode. */
export function adaptSpindle(text, mode) {
  if (mode !== 'onoff' && mode !== 'hand' && mode !== 'sfirst') return text;
  return String(text).split(/\r?\n/).flatMap(l => {
    const code = l.replace(/\(.*?\)|;.*$/g, '').trim();
    if (!/\bM0?[345]\b/i.test(code)) return [l];
    if (mode === 'sfirst') {
      const s = /\bS([\d.]+)/i.exec(code);
      return s && /\bM0?[34]\b/i.test(code) ? [`S${s[1]}`, code.replace(/\s*\bS[\d.]+/i, '').trim()] : [l];
    }
    if (mode === 'hand') return isSpindleLine(code) ? [] : [code.replace(/\bM0?[345]\b/ig, '').replace(/\bS[\d.]+/ig, '').trim()].filter(Boolean);
    return [l.replace(/(\bM0?[34]\b[^S(;]*?)\s*S[\d.]+/i, '$1').replace(/\bS[\d.]+\s*(M0?[34]\b)/i, '$1').trim()];
  }).join('\n');
}

export function routerGcode(chains, O, device = {}, meta = {}) {
  const [ox, oy] = originOffset(O);
  const safe = Math.max(0.5, +O.safeZ || 5);
  const feed = Math.max(1, +O.feed || 600), plunge = Math.max(1, +O.plunge || 150);
  const maxRpm = +device.spindleMaxRpm || 12000, sMax = +device.sMax || 1000;
  const rpm = Math.max(0, +O.rpm || 0);
  const S = Math.round(Math.min(1, rpm / maxRpm) * sMax);
  const L = [];
  L.push(`(Beaver CNC - ${ascii(meta.name || 'job')})`);
  L.push(`(Operation: ${ascii(OPERATIONS[O.op] || O.op)})`);
  L.push(`(Tool: ${ascii(toolLabel(O.tool))})`);
  if (O.material && MATERIALS[O.material]) L.push(`(Material: ${ascii(MATERIALS[O.material].name)}, ${fmt(+O.stockW || O.width)} x ${fmt(+O.stockH || O.height)} x ${fmt(+O.thickness || 0)} mm)`);
  L.push(`(Design ${fmt(O.width)} x ${fmt(O.height)} mm, depth ${fmt(Math.abs(O.depth))} mm. Feed ${Math.round(feed)}, plunge ${Math.round(plunge)} mm/min, ${Math.round(rpm)} rpm)`);
  if (O.op === 'photo') L.push(`(One pass: lines ${fmt(photoSpacing(O))} mm apart, grooves up to ${fmt(photoMaxDepth(O))} mm deep)`);
  else if (O.op === 'layers') for (const l of O.layerList || []) L.push(`(Layer ${ascii(l.name)}: ${l.depth > 0 ? fmt(l.depth) + ' mm deep' : 'not cut'})`);
  else L.push(O.op === 'relief' ? `(Roughing step-down ${fmt(+O.passDepth || 0)} mm, then one finishing pass)` : `(${depthLevels(O.depth, O.passDepth).length} passes, ${fmt(+O.passDepth || Math.abs(O.depth))} mm deep each)`);
  L.push(`(X0 Y0 = ${ascii(ORIGINS[O.origin] || ORIGINS.material)}. Z0 = top of material.)`);
  if (meta.estimate) L.push(`(Estimated time ${ascii(meta.estimate)})`);
  const mode = spindleMode(device);
  if (mode === 'hand') L.push(`(Spindle: switch it on by hand before starting, ${Math.round(rpm)} rpm)`);
  L.push('G21', 'G90', 'G17', 'G94');
  L.push(`G0 Z${fmt(safe)}`);
  if (rpm > 0 && mode !== 'hand') { L.push(...spindleOnLines(mode, S)); if (+O.spinup > 0) L.push(`G4 P${fmt(+O.spinup)}`); }
  let cx = null, cy = null, cz = safe, lastF = null;
  const g1 = (x, y, z) => {
    const dxy = cx === null ? 0 : Math.hypot(x - cx, y - cy);
    const f = z < cz - 1e-6 && cz - z > dxy ? plunge : feed;
    let s = 'G1';
    if (cx === null || Math.abs(x - cx) > 5e-4) s += ` X${fmt(x)}`;
    if (cy === null || Math.abs(y - cy) > 5e-4) s += ` Y${fmt(y)}`;
    if (Math.abs(z - cz) > 5e-4) s += ` Z${fmt(z)}`;
    if (s === 'G1') return;
    if (f !== lastF) { s += ` F${Math.round(f)}`; lastF = f; }
    L.push(s); cx = x; cy = y; cz = z;
  };
  for (const ch of chains) {
    if (!ch.pts.length) continue;
    const p0 = ch.pts[0], x0 = p0[0] + ox, y0 = p0[1] + oy;
    if (!ch.continue || cx === null) {
      if (cz < safe - 1e-6) { L.push(`G0 Z${fmt(safe)}`); cz = safe; }
      L.push(`G0 X${fmt(x0)} Y${fmt(y0)}`); cx = x0; cy = y0;
      const ap = Math.max(p0[2], Math.min(safe, ch.approach ?? 1));
      if (ap < cz - 1e-6) { L.push(`G0 Z${fmt(ap)}`); cz = ap; }
      if (p0[2] < cz - 1e-6) { let s = `G1 Z${fmt(p0[2])}`; if (lastF !== plunge) { s += ` F${Math.round(plunge)}`; lastF = plunge; } L.push(s); cz = p0[2]; }
      else if (p0[2] > cz + 1e-6) { L.push(`G0 Z${fmt(p0[2])}`); cz = p0[2]; }
    } else g1(x0, y0, p0[2]);
    for (let k = 1; k < ch.pts.length; k++) g1(ch.pts[k][0] + ox, ch.pts[k][1] + oy, ch.pts[k][2]);
  }
  L.push(`G0 Z${fmt(safe)}`);
  if (rpm > 0 && mode !== 'hand') L.push('M5');
  if (device.returnToOrigin !== false) L.push('G0 X0 Y0');
  L.push('M30');
  return { text: L.join('\n') + '\n', lines: L };
}

/** One call for the UI: source + settings → { gcode, chains, warnings, surface } */
/**
 * Colour layers: each colour of the picture is cleared to its own depth (0 = left uncut).
 * Cut in depth bands, shallowest first: a band is cleared wherever a colour goes at least that deep,
 * so neighbouring colours are not left as thin walls between them.
 */
export async function layersToolpath(src, O, onProgress) {
  const L = src.layers;
  if (!L || !L.colors.length) return { chains: [], warnings: ['This carving type needs a picture with colours.'] };
  const depths = L.colors.map((c, i) => Math.max(0, Math.abs(+(O.layerDepths || [])[i] || 0)));
  const steps = [...new Set(depths.filter(d => d > 0).map(d => Math.round(d * 1000) / 1000))].sort((a, b) => a - b);
  if (!steps.length) return { chains: [], warnings: ['Every colour layer is set to 0 mm, so nothing is cut. Give the colours to carve a depth.'] };
  const { w, h, labels } = L, pxW = O.width / w, pxH = O.height / h;
  const minAreaPx = Math.max(1, (+O.minArea || 0) / (pxW * pxH));
  const safe = Math.abs(+O.safePassDepth || +O.passDepth || 1);
  const chains = [], warnings = [], missed = [];
  let top = 0;
  for (let k = 0; k < steps.length; k++) {
    const bottom = steps[k];
    onProgress && onProgress(k / steps.length, `Layer ${k + 1} of ${steps.length}…`); await tick();
    const deep = new Uint8Array(depths.length); depths.forEach((d, i) => { deep[i] = d >= bottom - 1e-6 ? 1 : 0; });
    const mask = new Uint8Array(w * h); for (let i = 0; i < mask.length; i++) mask[i] = deep[labels[i]];
    const loops = traceMask(mask, w, h, { simplifyTol: 0.6, minArea: minAreaPx, smooth: O.traceSmooth | 0 });
    const polys = loops.map(l => ({ closed: true, pts: l.pts.map(([x, y]) => [x * pxW, (h - y) * pxH]) }));
    const band = bottom - top, passes = Math.max(1, Math.ceil(band / safe - 1e-9));
    const r = vectorToolpath(polys, { ...O, op: 'pocket', depth: bottom, topDepth: top, passDepth: band / passes });
    chains.push(...r.chains);
    const names = L.colors.filter((c, i) => depths[i] >= bottom - 1e-6).map(c => c.name.toLowerCase()).join(', ');
    for (const wmsg of r.warnings) {
      const m = /About (\d+) mm²/.exec(wmsg);
      if (m) missed.push(`${m[1]} mm² at ${bottom} mm (${names})`);
      else if (/narrower than the tool/.test(wmsg)) missed.push(`all of ${names} at ${bottom} mm`);
      else if (!warnings.includes(wmsg)) warnings.push(wmsg);
    }
    top = bottom;
  }
  if (missed.length) warnings.push(`Parts narrower than the bit stay uncut: ${missed.join('; ')}. A smaller bit cuts more of the detail.`);
  return { chains, warnings };
}

export async function buildRouterJob(src, O, device, meta = {}, onProgress) {
  let res;
  if (O.op === 'layers') res = await layersToolpath(src, O, onProgress);
  else if (O.op === 'relief') res = await reliefToolpath(src, O, onProgress);
  else if (O.op === 'photo') res = await photoToolpath(src, O, onProgress);
  else {
    const polys = src.polys ? src.polys : traceSource(src, O);
    onProgress && onProgress(0.5, 'Calculating toolpaths…'); await tick();
    res = vectorToolpath(polys, O);
    res.polys = polys;
  }
  const g = routerGcode(res.chains, O, device, meta);
  return { ...res, gcode: g.text, lines: g.lines };
}
