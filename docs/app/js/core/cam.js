// Router CAM: turns images (and SVG/DXF vectors) into 3-axis toolpaths for a CNC router such as the
// AtomStack C4 Pro, and writes conservative GRBL G-code (.nc) that also runs on older GRBL 0.9.
//
// Coordinates: millimetres, X right, Y away from the operator (up on screen), Z up.
// Z0 is the top of the material; cuts are negative. The job's local area is 0..width × 0..height
// and is shifted by the chosen job origin (lower-left, centre, …) when G-code is written.
import { resample, adjust, toShade } from './image.js';
import { traceMask, maskFromGray } from './trace.js';
import { offsetPolys, boolean, clipOpen } from './clip.js';
import { pointInPoly, simplify } from './geom.js';

/** The finest detail Beaver works to: at least 300 dots per inch (0.085 mm), like a good print. */
export const DETAIL_DPI = 300;
export const DOT = 25.4 / DETAIL_DPI;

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
  if (O.op === 'vcarve' && tool.type !== 'vbit') out.push({ level: 'danger', msg: 'V-carve needs a V-bit. Choose a V-bit under Bit.' });
  if (m.engraveOnly && (O.op === 'outside' || O.op === 'inside' || O.op === 'pocket' || O.op === 'layers')) out.push({ level: 'danger', msg: `${m.name.split(' (')[0]} can only be engraved on this machine; it cannot be cut out or pocketed.` });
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
  // hand carved stops at the end of the V by itself (carvedWalls); elsewhere the straight part would cut too
  if (O.op === 'relief' && reliefStyle(O) === 'carved' && depth > cone + 0.01) out.push({ level: 'info', msg: `This V-bit's V is only ${(Math.round(cone * 100) / 100)} mm long, so Hand carved stops at ${(Math.floor(cone * 100) / 100)} mm deep, not the ${+depth.toFixed(2)} mm set. For deeper carving choose a wider V-bit.` });
  else if (O.op !== 'photo' && depth > cone + 0.01) out.push({ level: 'warn', msg: `This V-bit is ${fmtLen(+tool.dia)} wide, so its point is only ${(Math.round(cone * 100) / 100)} mm long. Deeper than that, its straight part cuts too and the lines come out wider than planned. Set the depth to ${(Math.floor(cone * 100) / 100)} mm or less.` });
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
  vcarve: 'V-carve (deeper where shapes are wider)',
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
    layerModes: [],         // colour layers of a drawing: the cut of each colour, both (fill + edge) | fill | line
    vStep: 0.05,            // V-carve: distance between the rings along the walls (mm)
    width: 100, height: 100, lockAspect: true,
    // material (stock) and where the design sits on it; X0 Y0 = lower-left corner of the material
    material: 'wood', autoFeeds: true,
    stockW: 200, stockH: 150, thickness: 12,
    placeX: 50, placeY: 25,
    origin: 'material',                 // material | bl | tl | tr | br | c (design corners/centre)
    bit: 'ball-3175',
    // image preparation
    brightness: 0, contrast: 0, gamma: 1, invert: false, smooth: 0, sharpen: 0,
    darkIsDeep: true,                   // relief: black = deepest (older setting: reliefStyle replaces it)
    hires: false,                       // relief: finishing lines 0.085 mm apart (300 dpi)
    lineSpacing: 0.45,                  // photo engraving: distance between the lines (mm)
    finish: 'bare',                     // photo engraving: bare (grooves look dark) | painted (dark paint, grooves show light wood)
    threshold: 0.5, traceSmooth: 1, minArea: 0.1, // vector ops from a picture (specks smaller than minArea mm² are dropped)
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
    resolution: 0.08,                   // relief / photo sample spacing (mm); never coarser than 300 dpi
    scan: 'x',                          // x | y | xy
    order: 'ltr',                       // ltr: scanned in lines like a laser engraver | shapes: follow the shapes (older way)
    lineDir: 'zigzag',                  // zigzag: back and forth (bi-directional) | oneway: every line left to right
    scanStart: 'bottom',                // bottom: the first line is the front of the picture, working back | top
    cutOrder: 'planner',                // outlines and cut-outs: planner (inner shapes first, shortest travel) | ltr (left to right)
    edgePass: true,                     // carve out / colour layers in lines: one pass around the edges at the end
    direction: 'conventional',          // conventional | climb
    tabs: true, tabCount: 4, tabWidth: 4, tabHeight: 1.5,
    artOn: true,                        // layer 1, the artwork, is carved (switch it off to run only the cut-out)
    cut: defaultCut(),                  // the cut-out layer: cut the perimeter out of the material after the artwork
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
  let base = O.colors === 'ink' && src.grayInk ? src.grayInk : src.gray, bw = src.w, bh = src.h;
  if (O.op === 'relief' && reliefStyle(O) === 'shaded' && src.lrgba) {
    // shaded 3D: read by the shading of each colour (worked out once per picture)
    if (!src.shade) src.shade = toShade(src.lrgba, src.lw, src.lh).shade;
    base = src.shade; bw = src.lw; bh = src.lh;
  }
  const g = resample(base, bw, bh, cols, rows);
  adjust(g, cols, rows, { brightness: +O.brightness || 0, contrast: +O.contrast || 0, gamma: +O.gamma || 1, invert: !!O.invert });
  // sharpen (unsharp mask): fine edges get more contrast, so small details stand out in the carving
  const amt = Math.max(0, Math.min(100, +O.sharpen || 0)) / 40;
  if (amt > 0) {
    const cell = (+O.width || cols) / cols, r = Math.max(1, Math.round(0.3 / cell));
    const b = g.slice();
    for (let p = 0; p < 2; p++) boxBlurR(b, cols, rows, r);
    for (let i = 0; i < g.length; i++) g[i] = Math.min(1, Math.max(0, g[i] + amt * (g[i] - b[i])));
  }
  for (let p = 0; p < (O.smooth | 0); p++) boxBlur(g, cols, rows);
  return g;
}
/** Box blur of radius r (running sums, so any radius is quick). */
function boxBlurR(g, cols, rows, r) {
  const t = new Float32Array(Math.max(cols, rows));
  for (let y = 0; y < rows; y++) {
    const o = y * cols; let s = 0, n = 0;
    for (let x = 0; x < Math.min(cols, r + 1); x++) { s += g[o + x]; n++; }
    for (let x = 0; x < cols; x++) {
      t[x] = s / n;
      const a = x + r + 1, b = x - r; if (a < cols) { s += g[o + a]; n++; } if (b >= 0) { s -= g[o + b]; n--; }
    }
    for (let x = 0; x < cols; x++) g[o + x] = t[x];
  }
  for (let x = 0; x < cols; x++) {
    let s = 0, n = 0;
    for (let y = 0; y < Math.min(rows, r + 1); y++) { s += g[y * cols + x]; n++; }
    for (let y = 0; y < rows; y++) {
      t[y] = s / n;
      const a = y + r + 1, b = y - r; if (a < rows) { s += g[a * cols + x]; n++; } if (b >= 0) { s -= g[b * cols + x]; n--; }
    }
    for (let y = 0; y < rows; y++) g[y * cols + x] = t[y];
  }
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
  // at least 300 dpi at the design size; a smaller picture is enlarged smoothly so the outlines follow its edges
  let tw = Math.max(2, Math.ceil(+O.width / DOT)), th = Math.max(2, Math.ceil(+O.height / DOT));
  if (tw * th > 25e6) { const k = Math.sqrt(25e6 / (tw * th)); tw = Math.max(2, Math.floor(tw * k)); th = Math.max(2, Math.floor(th * k)); }
  const g = prepareGray(src, tw, th, { ...O, smooth: Math.min(1, O.smooth | 0) });
  const mask = maskFromGray(g, +O.threshold || 0.5, false);
  const pxW = O.width / tw, pxH = O.height / th;
  const minAreaPx = Math.max(1, (+O.minArea || 0) / (pxW * pxH));
  const loops = traceMask(mask, tw, th, { simplifyTol: 0.6, minArea: minAreaPx, smooth: O.traceSmooth | 0 });   // 0.05 mm at 300 dpi
  return loops.map(l => ({ closed: true, pts: l.pts.map(([x, y]) => [x * pxW, (th - y) * pxH]) }));
}

/** Scale vector polylines (any units, Y up) into the job's 0..width × 0..height box. */
export function fitPolys(polys, width, height) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const p of polys) for (const [x, y] of p.pts) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; }
  if (!isFinite(a)) return [];
  const sx = width / Math.max(1e-9, c - a), sy = height / Math.max(1e-9, d - b);
  return polys.map(p => ({ ...p, pts: p.pts.map(([x, y]) => [(x - a) * sx, (y - b) * sy]) }));
}

// ---------------------------------------------------------------- 3D relief
const tick = () => new Promise(r => setTimeout(r, 0));

/**
 * Build the target surface and the tool-compensated ("drop cutter") surface.
 * T: target Z per grid point (≤ 0). Zc: lowest Z the tool tip may reach above that grid point
 * without cutting below the target anywhere under the cutter.
 */
/**
 * 3D carving styles. normal: the picture is carved in, darkest deepest. carved: like hand-carved lettering, each dark
 * shape is cut in with two sloping walls meeting in a sharp crease down the middle (see carvedWalls). emboss: it
 * stands up with its shape and shading, the light background carved down (older; no longer a button). raised: it
 * stands up with a flat top, the background cleared flat. shaded: for colour gradients, each colour's shading becomes
 * a 3D shape, darker standing up and lighter carved down (see toShade), the light background carved down.
 */
export const RELIEF_STYLES = { normal: 'Normal', carved: 'Hand carved', emboss: 'Emboss', raised: 'Raised', shaded: 'Shaded' };

/**
 * Hand carved: the walls of every stroke slope in at one angle for the whole design and meet in a crease, so wider
 * strokes go deeper, like hand-carved lettering. halfWidth is half the width of the widest stroke (mm). The walls are
 * set so that stroke just reaches the depth, but never steeper than a V-bit's own V (its point cuts and its sides stay
 * clear of the walls). With a V-bit nothing goes deeper than its V is long: above the V the bit does not cut, it only
 * rubs. Returns { tan: across per down, angle: between the walls (deg), crease: deepest (mm), depth: the depth used
 * (mm), limit: 'depth' | 'bit' (walls held to the V's angle) | 'vlength' (depth held to the V's length) }.
 */
export function carvedWalls(halfWidth, depth, tool = {}) {
  const w = Math.max(1e-6, +halfWidth || 0);
  let D = Math.max(0.01, Math.abs(+depth || 0)), limit = 'depth';
  if (tool.type === 'vbit') { const cone = vbitConeDepth(tool); if (D > cone + 1e-9) { D = cone; limit = 'vlength'; } }
  let tan = w / D;
  if (tool.type === 'vbit') {
    const bitTan = Math.tan(Math.max(1, Math.min(179, +tool.angle || 60)) * Math.PI / 360);
    if (tan < bitTan - 1e-12) { tan = bitTan; limit = 'bit'; }
  }
  return { tan, angle: 2 * Math.atan(tan) * 180 / Math.PI, crease: Math.min(D, w / tan), depth: D, limit };
}
export const reliefStyle = O => RELIEF_STYLES[O.reliefStyle] ? O.reliefStyle : O.darkIsDeep === false ? 'emboss' : 'normal';

/**
 * How a carving is cut. ltr: in straight lines across the picture, starting at the top left, each line going left
 * to right and following the highs and lows of the picture (outlines and cut-outs, which must follow the shapes,
 * are cut in order from left to right). shapes: the older way, following the shapes and going back and forth.
 */
export const ORDERS = { ltr: 'Scan in lines, like a laser engraver', shapes: 'Follow the shapes' };
export const inLines = O => O.order !== 'shapes';
/** Carving types that are cut in lines when the order is left to right (3D carving and photo engraving always are). */
export const LINE_OPS = ['relief', 'photo', 'vcarve', 'pocket', 'layers'];
export const cutInLines = O => O.op === 'relief' || O.op === 'photo' || (inLines(O) && LINE_OPS.includes(O.op));

/** Which grid points (i*dx, j*dy) lie inside closed outlines (even-odd), Y up. */
function insideGrid(polys, cols, rows, dx, dy) {
  const inside = new Uint8Array(cols * rows), edges = [], xs = [];
  for (const p of polys) {
    if (!p.closed || p.pts.length < 3) continue;
    const n = p.pts.length;
    for (let i = 0; i < n; i++) { const a = p.pts[i], b = p.pts[(i + 1) % n]; if (a[1] !== b[1]) edges.push(a[0], a[1], b[0], b[1]); }
  }
  for (let j = 0; j < rows; j++) {
    const y = j * dy;
    xs.length = 0;
    for (let e = 0; e < edges.length; e += 4) {
      const y0 = edges[e + 1], y1 = edges[e + 3];
      if ((y0 > y) !== (y1 > y)) xs.push(edges[e] + (y - y0) / (y1 - y0) * (edges[e + 2] - edges[e]));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil(xs[k] / dx - 1e-9)), i1 = Math.min(cols - 1, Math.floor(xs[k + 1] / dx + 1e-9));
      for (let i = i0; i <= i1; i++) inside[j * cols + i] = 1;
    }
  }
  return inside;
}

/**
 * The surface a shape carving is cut to, for carving it in lines. Carve out and colour layers: each shape at its
 * depth, flat. V-carve: V-shaped walls rising from every edge at the bit's angle, down to the depth, so the V-bit
 * cuts each line exactly as wide as it is in the picture.
 */
async function shapeHeights(shapes, O, cols, rows, dx, dy, warnings) {
  const T = new Float32Array(cols * rows);
  if (O.op === 'vcarve') {
    const tool = O.tool || {}, t = Math.tan(Math.max(1, Math.min(179, +tool.angle || 60)) * Math.PI / 360);
    const cone = vbitConeDepth(tool), maxZ = Math.max(0.05, Math.min(Math.abs(+O.depth || cone), cone));
    const reach = maxZ * t;                       // how far from an edge the walls reach the full depth
    const polys = shapes.flatMap(s => s.polys).filter(p => p.closed && p.pts.length > 2);
    const inside = insideGrid(polys, cols, rows, dx, dy);
    const near = nearestEdgeIndex(polys, Math.max(0.2, reach / 2));
    let t0 = performance.now();
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const c = j * cols + i; if (!inside[c]) continue;
        const q = near(i * dx, j * dy, reach);
        T[c] = -Math.min(maxZ, (q ? q.d : reach) / t);
      }
      if (performance.now() - t0 > 60) { t0 = performance.now(); await tick(); }
    }
    return T;
  }
  for (const { depth, polys } of [...shapes].sort((a, b) => a.depth - b.depth)) {
    const inside = insideGrid(polys, cols, rows, dx, dy);
    for (let c = 0; c < inside.length; c++) if (inside[c]) T[c] = -depth;
    await tick();
  }
  return T;
}

export async function reliefSurface(src, O, onProgress) {
  const W = +O.width, H = +O.height, depth = Math.abs(+O.depth || 0);
  let res = Math.min(DOT, Math.max(0.02, +O.resolution || DOT));   // never coarser than 300 dpi
  const warnings = [];
  const maxCells = 12e6;
  let cols = Math.ceil(W / res - 1e-9) + 1, rows = Math.ceil(H / res - 1e-9) + 1;   // cells no bigger than res
  if (cols * rows > maxCells) {
    res = Math.sqrt(W * H / maxCells) * 1.02;
    cols = Math.round(W / res) + 1; rows = Math.round(H / res) + 1;
    warnings.push(`This design is very large, so 3D carving works to ${Math.round(25.4 / res)} dpi (${res.toFixed(2)} mm) to keep it manageable.`);
  }
  // sample spacing may not match W exactly after rounding: use separate x/y spacing
  const dx = W / (cols - 1), dy = H / (rows - 1);
  const T = src.shapes ? await shapeHeights(src.shapes, O, cols, rows, dx, dy, warnings) : new Float32Array(cols * rows);
  const g = src.shapes ? null : src.polys ? rasterizePolys(src.polys, W, H, cols, rows) : prepareGray(src, cols, rows, O);
  if (g && src.polys) for (let p = 0; p < (O.smooth | 0); p++) boxBlur(g, cols, rows);
  const style = reliefStyle(O), cut = +O.threshold || 0.5;
  let carved = null;
  if (g && style === 'carved') { carved = await carvedHeights(T, g, src, O, cols, rows, dx, dy, warnings); }
  else if (g) for (let j = 0; j < rows; j++) {
    const srcRow = (rows - 1 - j) * cols; // grid row j counts from the bottom (Y up)
    for (let i = 0; i < cols; i++) {
      const v = g[srcRow + i];   // 0 = black, 1 = white
      T[j * cols + i] = style === 'raised' ? (v < cut ? 0 : -depth) : -depth * (style === 'emboss' || style === 'shaded' ? v : 1 - v);
    }
  }
  const cell = Math.min(dx, dy);
  // flat shapes in lines: the bit is checked against the grid points only, so it is taken a grid step wider; the lines
  // then never reach past an outline, and the pass around the edge cuts the exact wall
  const K = toolKernel(src.shapes && O.op !== 'vcarve' ? { ...O.tool, dia: +O.tool.dia + 2.9 * Math.max(dx, dy) } : O.tool, cell);
  // the lowest the tool tip may go above each grid point: worked out when first needed, since the carving
  // lines only use some of the rows (prepare() fills those first, with progress)
  const Zc = new Float32Array(cols * rows).fill(NaN);
  const { n } = K, kn = K.h.length, di = K.di, dj = K.dj, kh = K.h;
  const off = new Int32Array(kn);
  for (let k = 0; k < kn; k++) off[k] = dj[k] * cols + di[k];
  const zc = c => {
    const v = Zc[c]; if (v === v) return v;
    const i = c % cols, j = (c - i) / cols;
    let z = -Infinity;
    if (j >= n && j < rows - n && i >= n && i < cols - n) { for (let k = 0; k < kn; k++) { const w = T[c + off[k]] - kh[k]; if (w > z) z = w; } }
    else for (let k = 0; k < kn; k++) {
      const ii = i + di[k], jj = j + dj[k];
      if (ii < 0 || jj < 0 || ii >= cols || jj >= rows) continue;
      const w = T[c + off[k]] - kh[k]; if (w > z) z = w;
    }
    return (Zc[c] = z);
  };
  const prepare = async (rowList, colList) => {
    let t0 = performance.now(), done = 0;
    const total = rowList.length + colList.length;
    for (const j of rowList) { for (let i = 0; i < cols; i++) zc(j * cols + i); done++; if (performance.now() - t0 > 60) { t0 = performance.now(); onProgress && onProgress(0.6 * done / total, 'Compensating for the cutter shape…'); await tick(); } }
    for (const i of colList) { for (let j = 0; j < rows; j++) zc(j * cols + i); done++; if (performance.now() - t0 > 60) { t0 = performance.now(); onProgress && onProgress(0.6 * done / total, 'Compensating for the cutter shape…'); await tick(); } }
  };
  return { cols, rows, dx, dy, T, Zc, zc, prepare, warnings, carved };
}

/**
 * Hand carved: fills T with V-shaped strokes. Each dark point (a filled shape of a drawing or font) goes down by its
 * distance to the nearest edge, at the wall angle of carvedWalls, so the walls meet in a sharp crease down the middle
 * of each stroke and corners get crisp facets. Distances are worked out on the grid (exact Euclidean) and, for
 * drawings and fonts, refined to the exact distance from the outlines.
 */
async function carvedHeights(T, g, src, O, cols, rows, dx, dy, warnings) {
  const cut = +O.threshold || 0.5, depth = Math.abs(+O.depth || 0), cell = (dx + dy) / 2;
  const closed = src.polys ? src.polys.filter(p => p.closed && p.pts.length > 2) : null;
  const pc = cols + 2, pr = rows + 2, inside = new Uint8Array(pc * pr);   // with an outside border
  if (closed) {
    const ins = insideGrid(closed, cols, rows, dx, dy);
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) inside[(j + 1) * pc + i + 1] = ins[j * cols + i];
  } else for (let j = 0; j < rows; j++) {
    const srcRow = (rows - 1 - j) * cols;                                   // grid row j counts from the bottom (Y up)
    for (let i = 0; i < cols; i++) inside[(j + 1) * pc + i + 1] = g[srcRow + i] < cut ? 1 : 0;
  }
  await tick();
  const { dist: D, near: NR } = featureField(inside, pc, pr);
  await tick();
  const dist = new Float32Array(cols * rows);
  let edges = null, buckets = null, B = 0;
  if (closed) {
    // the outline edges near each point's nearest outside grid point hold its nearest edge
    B = 2 * cell; buckets = new Map(); edges = [];
    for (const p of closed) for (let k = 0, n = p.pts.length; k < n; k++) {
      const [ax, ay] = p.pts[k], [bx, by] = p.pts[(k + 1) % n], e = edges.length / 4;
      edges.push(ax, ay, bx, by);
      const i0 = Math.floor(Math.min(ax, bx) / B), i1 = Math.floor(Math.max(ax, bx) / B), j0 = Math.floor(Math.min(ay, by) / B), j1 = Math.floor(Math.max(ay, by) / B);
      for (let ii = i0; ii <= i1; ii++) for (let jj = j0; jj <= j1; jj++) { const key = ii * 1048576 + jj; let l = buckets.get(key); if (!l) buckets.set(key, l = []); l.push(e); }
    }
  }
  let t0 = performance.now(), dMax = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const pi = (j + 1) * pc + i + 1; if (!inside[pi]) continue;
      const dc = D[pi];                      // to the nearest outside grid point, in cells
      let d = (dc - 0.5) * cell;             // the edge is about halfway there
      if (closed) {
        const n = NR[pi], ox = ((n % pc) - 1) * dx, oy = (Math.floor(n / pc) - 1) * dy, x = i * dx, y = j * dy, r = 1.6 * cell;
        let best = Infinity;
        for (let ii = Math.floor((ox - r) / B), i1 = Math.floor((ox + r) / B); ii <= i1; ii++) for (let jj = Math.floor((oy - r) / B), j1 = Math.floor((oy + r) / B); jj <= j1; jj++) {
          const l = buckets.get(ii * 1048576 + jj); if (!l) continue;
          for (const e of l) {
            const ax = edges[4 * e], ay = edges[4 * e + 1], vx = edges[4 * e + 2] - ax, vy = edges[4 * e + 3] - ay, L = vx * vx + vy * vy;
            const t = L > 0 ? Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / L)) : 0;
            const ex = ax + t * vx - x, ey = ay + t * vy - y, d2 = ex * ex + ey * ey;
            if (d2 < best) best = d2;
          }
        }
        best = Math.sqrt(best);
        if (best >= (dc - 1.6) * cell && best <= (dc + 0.1) * cell) d = best;   // keep it only if it agrees with the grid
      }
      dist[j * cols + i] = d = Math.max(0, d);
      if (d > dMax) dMax = d;
    }
    if (performance.now() - t0 > 60) { t0 = performance.now(); await tick(); }
  }
  if (!(dMax > 0)) { warnings.push('Hand carved needs dark, filled shapes, such as letters: nothing in this picture is dark enough to carve. Check "Dark / light split" under Picture.'); return null; }
  const W = carvedWalls(dMax, depth, O.tool || {});
  for (let c = 0; c < dist.length; c++) if (dist[c] > 0) T[c] = -Math.min(W.depth, dist[c] / W.tan);
  return { ...W, width: 2 * dMax };
}

/** Like distanceField, with the nearest outside cell of every cell (its index). The grid needs an outside border. */
function featureField(inside, cols, rows) {
  const N = cols * rows, n = Math.max(cols, rows), INF = 1e20;
  const g = new Float64Array(N), near = new Int32Array(N), tmp = new Int32Array(n);
  const f = new Float64Array(n), d = new Float64Array(n), w = new Int32Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  const pass = len => {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) ** 2 + f[v[k]]; w[q] = v[k]; }
  };
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++) f[y] = inside[y * cols + x] ? INF : 0;
    pass(rows);
    for (let y = 0; y < rows; y++) { g[y * cols + x] = d[y]; near[y * cols + x] = w[y]; }   // the row of the nearest outside cell in this column
  }
  const dist = new Float32Array(N);
  for (let y = 0; y < rows; y++) {
    const o = y * cols;
    for (let x = 0; x < cols; x++) f[x] = g[o + x];
    pass(cols);
    for (let x = 0; x < cols; x++) { dist[o + x] = Math.sqrt(d[x]); tmp[x] = near[o + w[x]] * cols + w[x]; }
    for (let x = 0; x < cols; x++) near[o + x] = tmp[x];
  }
  return { dist, near };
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
  const { cols, rows, dx, dy, T } = S;
  const warnings = [...S.warnings];
  const dia = +O.tool.dia;
  const chains = [];
  const tol = 0.01;
  let minZ = 0;
  for (let i = 0; i < T.length; i++) if (T[i] < minZ) minZ = T[i];
  const at = (i, j) => S.zc(j * cols + i);
  const P = (i, j, z) => [i * dx, j * dy, z];
  const scans = O.scan === 'xy' ? ['x', 'y'] : [O.scan === 'y' ? 'y' : 'x'];
  // finishing lines: the overlap setting, or for high resolution every grid line (no more than 0.085 mm apart, 300 dpi)
  // a V-bit leaves a ridge between neighbouring lines as tall as half the gap divided by tan(half angle): the lines are
  // set close enough that the ridges stay under 0.05 mm (a share of the bit's top width left 0.2 mm ridges and
  // jagged edges); a ball nose leaves almost no ridge at the overlap setting
  const vGap = O.tool.type === 'vbit' ? Math.max(0, +O.tool.tip || 0) + 2 * V_RIDGE * Math.tan(Math.max(1, Math.min(179, +O.tool.angle || 60)) / 2 * Math.PI / 180) : Infinity;
  const finishStep = dv => O.hires ? Math.max(1, Math.floor(DOT / dv + 1e-9))
    : vGap < Infinity ? Math.max(1, Math.floor(Math.min((+O.stepover || 15) / 100 * dia, vGap) / dv + 1e-9))
    : Math.max(1, Math.round((+O.stepover || 15) / 100 * dia / dv));
  // carve out and colour layers have flat floors: the passes cut them finished, with nothing left for a last pass
  const flat = O.op === 'pocket' || O.op === 'layers';
  const ltr = inLines(O), oneWay = ltr && O.lineDir !== 'zigzag';
  // like a laser engraver: lines along X from the front (bottom) of the picture to the back, the first one left to
  // right, then back and forth; or every line left to right, or starting at the top
  const top = ltr && O.scanStart === 'top';
  const ordered = (s, lines) => top && s === 'x' ? lines.slice().reverse() : lines;
  const fwdOf = (s, idx) => { const nat = !(top && s === 'y'); return oneWay ? nat : (idx % 2 === 0) === nat; };
  const roughStep = dv => flat ? finishStep(dv) : Math.max(1, Math.round((+O.roughStepover || 40) / 100 * dia / dv));
  // over white parts between cuts the bit rides clear of the surface (1 mm unless the machine settings say otherwise),
  // so it does not mark wood that is not perfectly flat
  const CLEAR = rideHeight(O), clear = z => z >= -0.02 ? CLEAR : z;
  // line geometry helpers for a scan direction: "u" runs along the line, "v" steps between lines
  const geo = s => s === 'x'
    ? { nu: cols, nv: rows, du: dx, dv: dy, pt: (u, v, z) => P(u, v, z), z: (u, v) => at(u, v) }
    : { nu: rows, nv: cols, du: dy, dv: dx, pt: (u, v, z) => P(v, u, z), z: (u, v) => at(v, u) };

  // work out the cutter surface along the lines first (rows for lines along X, columns for lines along Y)
  {
    const need = { x: new Set(), y: new Set() };
    scans.forEach((s, si) => {
      const g = geo(s);
      for (const v of lineIndices(g.nv, finishStep(g.dv))) need[s].add(v);
      if (si === 0) for (const v of lineIndices(g.nv, roughStep(g.dv))) need[s].add(v);
    });
    await S.prepare([...need.x], [...need.y]);
  }
  // ---- roughing (step-down levels, material left on the surface)
  const pd = Math.abs(+O.passDepth || 0);
  const leave = flat ? 0 : Math.max(0, +O.leave || 0);
  const roughed = pd > 0 && -minZ > pd + 1e-6;
  if (roughed) {
    const g = geo(scans[0]);
    const vstep = roughStep(g.dv);
    const lines = ordered(scans[0], lineIndices(g.nv, vstep));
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
        const fwd = fwdOf(scans[0], idx);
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
            // a link between lines is only a shortcut: it never goes below the higher of its two ends. Between the
            // lines the surface can dip where no level above has cut (a sliver of a deep area), and a link that
            // followed it went straight to that depth in uncut wood: the bit dug in (up to the full depth)
            const lo = linkFloor(a, b);
            const link = linkAlong(a, b, (x, y) => clear(Math.max(Math.min(0, sampleZc(S, x, y) + leave), lv, lo)), Math.min(dx, dy));
            chain.pts = rdp3(tentRides([a, ...link, ...r.pts], CLEAR).slice(1), tol);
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

  // ---- finishing: zig-zag over the compensated surface. Stretches where the bit would only skim the top
  // (white areas of a logo or cartoon) are skipped: the bit lifts and moves on quickly, so time goes into carving.
  const skim = -0.02;
  for (const s of (flat && roughed ? [] : scans)) {
    const g = geo(s);
    const vstep = finishStep(g.dv), lines = ordered(s, lineIndices(g.nv, vstep));
    const gapMin = Math.max(2, Math.ceil(3 / g.du));     // gaps shorter than 3 mm are bridged along the surface
    const runs = [];
    lines.forEach((v, idx) => {
      const fwd = fwdOf(s, idx);
      const zs = new Float32Array(g.nu);
      for (let k = 0; k < g.nu; k++) zs[k] = g.z(fwd ? k : g.nu - 1 - k, v);
      let k = 0;
      while (k < g.nu) {
        while (k < g.nu && zs[k] >= skim) k++;
        if (k >= g.nu) break;
        let a = Math.max(0, k - 1), e = k;
        for (;;) {
          while (e < g.nu && zs[e] < skim) e++;
          let f = e; while (f < g.nu && zs[f] >= skim) f++;
          if (f < g.nu && f - e < gapMin) { e = f; continue; }
          break;
        }
        const end = Math.min(g.nu - 1, e);
        const pts = [];
        for (let m = a; m <= end; m++) { const u = fwd ? m : g.nu - 1 - m; pts.push(g.pt(u, v, clear(zs[m]))); }
        runs.push({ pts: rdp3(tentRides(pts, CLEAR), tol), v });
        k = end + 1;
      }
    });
    // link each run to the next along the surface when they are close, so the bit stays down
    let prev = null;
    for (const r of runs) {
      const chain = { pts: r.pts, approach: 1, finishing: true };
      if (prev) {
        const a = prev.pts[prev.pts.length - 1], b = r.pts[0];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= Math.max(2 * dia, 3 * g.dv * vstep, 3)) {
          const lo = linkFloor(a, b);   // never below the higher end, as for the roughing links
          chain.pts = rdp3(tentRides([a, ...linkAlong(a, b, (x, y) => clear(Math.max(Math.min(0, sampleZc(S, x, y)), lo)), Math.min(dx, dy)), ...r.pts], CLEAR).slice(1), tol);
          chain.continue = true;
        }
      }
      chains.push(chain);
      prev = r;
    }
    onProgress && onProgress(scans.length === 2 && s === 'x' ? 0.9 : 1, 'Finishing pass…');
    await tick();
  }
  if (roughed && leave === 0 && !flat) warnings.push('Stock to leave is 0: the finishing pass re-traces the last roughing level.');
  if (!(-minZ > 0.001)) warnings.push('The picture produced no depth (is it blank, or is "dark is deep" the wrong way round?).');
  const g0 = geo(scans[0]);
  return { chains, warnings, surface: S, minZ, interval: finishStep(g0.dv) * g0.dv, carved: S.carved };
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
  const res = Math.min(sp / 2, DOT, Math.max(0.02, +O.resolution || DOT));   // samples along the lines: 300 dpi or finer
  const cols = Math.max(2, Math.round(W / res) + 1), lines = Math.max(1, Math.floor(H / sp + 1e-9) + 1);
  const dx = W / (cols - 1), y0 = (H - (lines - 1) * sp) / 2; // centre the lines on the design
  // one grey value per line sample: each line averages the strip of picture it covers
  const g = src.polys ? rasterizePolys(src.polys, W, H, cols, lines) : prepareGray({ ...src }, cols, lines, O);
  const dmax = photoMaxDepth(O);
  const flat = grooveDepth(O.tool, 1) === null;
  if (O.tool.type !== 'vbit') warnings.push(flat ? 'Photo engraving needs a V-bit (30° is best): a flat end mill cuts the same width everywhere, so it can only vary the depth.' : 'Photo engraving is sharpest with a 30° V-bit; a ball nose works but shows less detail.');
  const lift = rideHeight(O);         // white areas: the bit lifts clear of the surface
  const zFor = v => {
    const k = O.finish === 'painted' ? v : 1 - v; // share of the surface to groove
    if (k < 0.03) return lift;
    const d = flat ? k * dmax : grooveDepth(O.tool, k * sp);
    return -Math.max(0.02, Math.min(dmax, d));
  };
  // like a laser engraver: the first line is the front (bottom) of the picture, back and forth; or every line left to
  // right (the bit lifts and goes back between lines), or starting at the top
  const ltr = inLines(O), oneWay = ltr && O.lineDir !== 'zigzag', top = ltr && O.scanStart === 'top';
  const chains = [];
  let pts = [];
  for (let n = 0; n < lines; n++) {
    const li = top ? lines - 1 - n : n;   // line 0 is the front (lowest Y)
    const row = lines - 1 - li;           // image row 0 is the top
    const y = y0 + li * sp, fwd = oneWay || n % 2 === 0, line = [];
    for (let k = 0; k < cols; k++) {
      const i = fwd ? k : cols - 1 - k;
      line.push([i * dx, y, zFor(g[row * cols + i])]);
    }
    if (oneWay) { if (n > 0) { chains.push({ pts, approach: 1, finishing: true }); pts = []; } }
    else if (n > 0) { const e = line[0]; pts.push([e[0], e[1], Math.max(lift, e[2])]); } // step to the next line just above the surface
    pts.push(...rdp3(tentRides(line, lift), 0.008));
    if (n % 40 === 0) { onProgress && onProgress(n / lines, 'Engraving lines…'); await tick(); }
  }
  if (pts.length) chains.push({ pts, approach: 1, finishing: true });
  const surfaceY = l => y0 + l * sp;
  if (O.finish === 'painted') warnings.push('Painted board: paint or stain the surface dark and let it dry before engraving. The grooves show light wood.');
  return { chains, warnings, minZ: -dmax, photo: { lines, spacing: sp, maxDepth: dmax, firstY: surfaceY(0) } };
}

/** The lowest a link between two lines may go: the higher of its ends (an end riding above the wood counts as the surface). */
function linkFloor(a, b) { return Math.min(0, Math.max(a[2], b[2])); }
function sampleZc(S, x, y) {
  const i = Math.max(0, Math.min(S.cols - 1, Math.round(x / S.dx))), j = Math.max(0, Math.min(S.rows - 1, Math.round(y / S.dy)));
  return S.zc(j * S.cols + i);
}
/**
 * Over a stretch the bit rides across (points at the ride height), rise no steeper than 45° from where it last cut and
 * come down the same way: wide gaps get the full clearance, hair-thin ones between close lines only a little (never
 * under 0.2 mm), so the clearance costs little time. Works on dense points, before they are simplified.
 */
function tentRides(pts, ride) {
  const low = Math.min(ride, 0.2), n = pts.length;
  if (ride <= low || n < 3) return pts;
  const isRide = p => Math.abs(p[2] - ride) < 1e-9, d = new Float64Array(n).fill(Infinity);
  for (let k = 0, run = Infinity; k < n; k++) {
    if (!isRide(pts[k])) { run = 0; continue; }
    if (k) run += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
    d[k] = run;
  }
  for (let k = n - 1, run = Infinity; k >= 0; k--) {
    if (!isRide(pts[k])) { run = 0; continue; }
    if (k < n - 1) run += Math.hypot(pts[k][0] - pts[k + 1][0], pts[k][1] - pts[k + 1][1]);
    if (run < d[k]) d[k] = run;
  }
  return pts.map((p, k) => (isRide(p) && d[k] < ride ? [p[0], p[1], Math.max(low, d[k])] : p));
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
function orderLoops(loops, start = [0, 0], innerFirst = false, leftToRight = false) {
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
      // left to right: the shape that starts furthest left next (the higher one first when level)
      if (leftToRight) { const d = left[k].box[0] * 1e6 - left[k].box[3]; if (d < bd) { bd = d; best = k; } continue; }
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
    if (leftToRight) {
      // start each shape at its leftmost point, a line at its left end
      if (it.l.closed) { let m = 0; for (let q = 1; q < pts.length; q++) if (pts[q][0] < pts[m][0]) m = q; pts = pts.slice(m).concat(pts.slice(0, m)); }
      else if (pts[pts.length - 1][0] < pts[0][0]) pts = pts.slice().reverse();
    } else if (it.l.closed) pts = rotateTo(pts, cur[0], cur[1]);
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
/** Rings simplified to 0.03 mm: far finer than any bit shows, and without it the rounded corners of each ring
 *  inward pile up into points 0.05 mm apart, which slows the machine down. */
const tidy = (ps, tol = 0.03) => ps.map(p => ({ closed: true, pts: simplify(p.pts.concat([p.pts[0]]), tol).slice(0, -1) })).filter(p => p.pts.length > 2);

/**
 * Nearest point on the outlines of closed polygons: returns near(x, y, r) → { d, qx, qy } for the nearest
 * point within r (or null). Edges are bucketed on a grid so each look-up only checks those close by.
 */
function nearestEdgeIndex(polys, B) {
  const buckets = new Map(), key = (i, j) => i * 1048576 + j;
  const edges = [];
  for (const p of polys) {
    const n = p.pts.length;
    for (let i = 0; i < n; i++) {
      const [ax, ay] = p.pts[i], [bx, by] = p.pts[(i + 1) % n], e = edges.length;
      edges.push([ax, ay, bx, by]);
      const i0 = Math.floor(Math.min(ax, bx) / B), i1 = Math.floor(Math.max(ax, bx) / B), j0 = Math.floor(Math.min(ay, by) / B), j1 = Math.floor(Math.max(ay, by) / B);
      for (let ii = i0; ii <= i1; ii++) for (let jj = j0; jj <= j1; jj++) { const k = key(ii, jj); let l = buckets.get(k); if (!l) buckets.set(k, l = []); l.push(e); }
    }
  }
  return (x, y, r) => {
    let best = r * r, bx = 0, by = 0, found = false;
    const i0 = Math.floor((x - r) / B), i1 = Math.floor((x + r) / B), j0 = Math.floor((y - r) / B), j1 = Math.floor((y + r) / B);
    for (let ii = i0; ii <= i1; ii++) for (let jj = j0; jj <= j1; jj++) {
      const l = buckets.get(key(ii, jj)); if (!l) continue;
      for (const e of l) {
        const [ax, ay, ex, ey] = edges[e], vx = ex - ax, vy = ey - ay, L = vx * vx + vy * vy;
        const t = L > 0 ? Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / L)) : 0;
        const qx = ax + t * vx, qy = ay + t * vy, d2 = (x - qx) ** 2 + (y - qy) ** 2;
        if (d2 < best) { best = d2; bx = qx; by = qy; found = true; }
      }
    }
    return found ? { d: Math.sqrt(best), qx: bx, qy: by } : null;
  };
}

/** Exact Euclidean distance (in cells) from each inside cell to the nearest outside cell. The grid needs an outside border. */
function distanceField(inside, cols, rows) {
  const N = cols * rows, n = Math.max(cols, rows), INF = 1e20;
  const g = new Float64Array(N), f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let i = 0; i < N; i++) g[i] = inside[i] ? INF : 0;
  const pass = len => {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) ** 2 + f[v[k]]; }
  };
  for (let x = 0; x < cols; x++) { for (let y = 0; y < rows; y++) f[y] = g[y * cols + x]; pass(rows); for (let y = 0; y < rows; y++) g[y * cols + x] = d[y]; }
  const out = new Float32Array(N);
  for (let y = 0; y < rows; y++) { const o = y * cols; for (let x = 0; x < cols; x++) f[x] = g[o + x]; pass(cols); for (let x = 0; x < cols; x++) out[o + x] = Math.sqrt(d[x]); }
  return out;
}

/**
 * V-carve, as sign makers do it: the V-bit runs along the middle of every line and shape, going deeper where the
 * shape is wider, so its sides just touch both edges. A line narrower than the bit becomes a V-groove exactly as
 * wide as the line, and corners stay sharp. Shapes wider than the bit reaches get their walls cut at the deepest
 * depth and a flat floor between them.
 * The middle lines are found on a grid of at least 300 dpi: each shape is shrunk from its edges inward, nearest
 * the edge first, until only a line one cell wide is left.
 */
export function vcarveToolpath(polys, O) {
  const tool = O.tool || {}, warnings = [];
  if (tool.type !== 'vbit') return { chains: [], warnings: ['V-carve needs a V-bit: choose one under Bit.'] };
  const t = Math.tan(Math.max(1, Math.min(179, +tool.angle || 60)) * Math.PI / 360);
  const tipR = Math.max(0, +tool.tip || 0) / 2, cone = vbitConeDepth(tool);
  const maxZ = Math.max(0.05, Math.min(Math.abs(+O.depth || cone), cone));
  const dMax = tipR + maxZ * t;                           // how far from an edge the bit reaches its deepest
  const conventional = O.direction !== 'climb';
  const region = boolean(polys.filter(p => p.closed && p.pts.length > 2), [], 'union', 'evenodd');
  if (!region.length) return { chains: [], warnings: ['Nothing to carve: no dark areas were found in the picture.'] };
  const zAt = d => -Math.min(maxZ, Math.max(0, (d - tipR) / t));
  const pd = Math.abs(+O.safePassDepth || +O.passDepth || 0) || maxZ;
  // ---- the grid, with an outside border
  const W = +O.width, H = +O.height;
  let c = Math.min(Math.max(0.02, +O.vStep || 0.05), DOT);
  if ((W / c + 8) * (H / c + 8) > 30e6) { c = Math.sqrt(W * H / 30e6) * 1.02; warnings.push(`This design is very large, so V-carve works to ${Math.round(25.4 / c)} dpi.`); }
  const pad = 3, cols = Math.ceil(W / c) + 2 * pad, rows = Math.ceil(H / c) + 2 * pad, N = cols * rows;
  const gr = rasterizePolys(region.map(p => ({ closed: true, pts: p.pts.map(([x, y]) => [x + pad * c, y + pad * c]) })), cols * c, rows * c, cols, rows);
  const S = new Uint8Array(N);
  for (let k = 0; k < N; k++) S[k] = gr[k] < 0.5 ? 1 : 0;
  for (let x = 0; x < cols; x++) { S[x] = 0; S[N - 1 - x] = 0; }
  for (let y = 0; y < rows; y++) { S[y * cols] = 0; S[y * cols + cols - 1] = 0; }
  const D = distanceField(S, cols, rows);
  for (let k = 0; k < N; k++) D[k] = Math.max(0, D[k] * c - c / 2);   // mm to the edge (cell centres)
  const X = k => ((k % cols) + 0.5 - pad) * c, Y = k => (rows - Math.floor(k / cols) - 0.5 - pad) * c;
  // ---- shrink to the middle lines, nearest the edge first; line ends are kept so lines do not shorten
  const nb = [1, 1 - cols, -cols, -cols - 1, -1, cols - 1, cols, cols + 1];   // E NE N NW W SW S SE
  const wide = dMax + c;                                  // deeper inside than this: walls and floor instead
  const neighbours = k => { let n = 0; for (let i = 0; i < 8; i++) n += S[k + nb[i]]; return n; };
  const simple = k => {                                   // removing k keeps everything connected (Yokoi number 1)
    let n = 0;
    for (let i = 0; i < 8; i += 2) { const a = 1 - S[k + nb[i]], b = 1 - S[k + nb[(i + 1) % 8]], e = 1 - S[k + nb[(i + 2) % 8]]; n += a - a * b * e; }
    return n === 1;
  };
  const edge4 = k => !S[k + 1] || !S[k - 1] || !S[k + cols] || !S[k - cols];
  const per = 4 / c, Q = [];
  const push = k => { const b = Math.floor(D[k] * per); (Q[b] ||= []).push(k); return b; };
  for (let k = 0; k < N; k++) if (S[k] && edge4(k)) push(k);
  for (let b = 0; b < Q.length;) {
    const q = Q[b];
    if (!q || !q.length) { b++; continue; }
    const k = q.pop();
    if (!S[k] || D[k] > wide || !edge4(k) || neighbours(k) <= 1 || !simple(k)) continue;
    S[k] = 0;
    for (let i = 0; i < 8; i++) { const m = k + nb[i]; if (S[m]) { const bm = push(m); if (bm < b) b = bm; } }
  }
  // ---- trace the middle lines into paths
  const sk = new Uint8Array(N);
  for (let k = 0; k < N; k++) sk[k] = S[k] && D[k] <= wide && zAt(D[k]) < -1e-4 ? 1 : 0;
  const seen = new Uint8Array(N), lines = [];
  const deg = k => { let n = 0; for (let i = 0; i < 8; i++) n += sk[k + nb[i]]; return n; };
  const walk = start => {
    const line = [start]; seen[start] = 1;
    let cur = start, dir = -1;
    for (;;) {
      let next = -1, nd = -1, best = -Infinity;
      for (let i = 0; i < 8; i++) {
        const m = cur + nb[i]; if (!sk[m] || seen[m]) continue;
        const turn = dir < 0 ? 0 : Math.min((i - dir + 8) % 8, (dir - i + 8) % 8);
        const score = -turn - (i % 2) * 0.1;              // keep going straight; prefer side neighbours over diagonals
        if (score > best) { best = score; next = m; nd = i; }
      }
      if (next < 0) {                                     // join the line already cut here, so branches meet
        for (let i = 0; i < 8; i++) { const m = cur + nb[i]; if (sk[m] && seen[m] && m !== line[line.length - 2]) { line.push(m); break; } }
        break;
      }
      seen[next] = 1; line.push(next); cur = next; dir = nd;
    }
    return line;
  };
  for (let k = 0; k < N; k++) if (sk[k] && !seen[k] && deg(k) === 1) lines.push(walk(k));
  for (let k = 0; k < N; k++) if (sk[k] && !seen[k]) lines.push(walk(k));
  // ---- centre each point exactly between the two sides of its line, measured to the outline itself (not the
  // grid), so grooves are exactly as wide and as deep as the drawn line
  const near = nearestEdgeIndex(region, Math.max(0.25, dMax / 2));
  const centre = k => {
    const x = X(k), y = Y(k), a = near(x, y, D[k] + 2 * c);
    if (!a || a.d < 1e-9) return [x, y, D[k]];
    const nx = (x - a.qx) / a.d, ny = (y - a.qy) / a.d;           // away from the nearer side
    const px = x + c * nx, py = y + c * ny, b = near(px, py, D[k] + 3 * c);
    if (!b || b.d < 1e-9 || ((px - b.qx) * nx + (py - b.qy) * ny) / b.d > -0.5) return [x, y, a.d];   // not across the middle
    const s = Math.max(0, Math.min(c, (b.d + c - a.d) / 2));      // the middle: equally far from both sides
    return [x + s * nx, y + s * ny, a.d + s];
  };
  const paths = [];   // { pts:[x,y,z], closed, d0, d1, floor }
  for (const ln of lines) {
    const pts = rdp3(ln.map(k => { const [x, y, d] = centre(k); return [x, y, zAt(d)]; }), Math.min(0.02, c / 2));
    paths.push({ pts, closed: false, d0: D[ln[0]], d1: D[ln[ln.length - 1]] });
  }
  // ---- shapes wider than the bit reaches: the walls at the deepest depth, then a flat floor
  const floorStep = Math.max(c, 2 * (tipR + 0.1 * t));    // ridges no higher than 0.1 mm
  const walls = tidy(offsetPolys(region, -dMax, 'round'));
  const floors = [];
  let floorArea = 0;
  if (walls.length) {
    floorArea = walls.reduce((a, p) => a + areaOf(p.pts), 0);
    for (const r of walls) paths.push({ pts: ccw(r.pts, (areaOf(r.pts) > 0) === conventional).map(p => [p[0], p[1], -maxZ]), closed: true, d0: dMax, d1: dMax });
    let prev = walls, d = dMax;
    for (let k = 0; k < 20000; k++) {
      let rings = tidy(offsetPolys(prev, -floorStep, 'round')), step = floorStep;
      if (!rings.length) {                                 // the middle: a last ring half a step in, so no ridge is taller
        step = floorStep / 2; rings = tidy(offsetPolys(prev, -step, 'round'));
        if (!rings.length) break;
      }
      d += step; floors.push({ d, rings }); prev = rings;
      if (step < floorStep) break;
    }
  }
  // ---- order and link: nearest piece next; short hops stay down at a depth that is safe all the way
  // (no point of a hop is closer to an edge than the nearer end minus half the hop), passes no deeper than the safe depth
  const chains = [];
  let last = null;
  const add = (pts, d0, d1) => {
    const chain = { pts, approach: 1 };
    if (last) {
      const hop = Math.hypot(pts[0][0] - last.x, pts[0][1] - last.y);
      if (hop <= 2) {
        const zl = Math.max(zAt(Math.min(last.d, d0) - hop / 2 - 0.01), last.z, pts[0][2]);
        chain.continue = true;
        chain.pts = [[last.x, last.y, zl], [pts[0][0], pts[0][1], zl], ...pts];
      }
    }
    chains.push(chain);
    const e = pts[pts.length - 1]; last = { x: e[0], y: e[1], z: e[2], d: d1 };
  };
  const cut = q => {
    const deepest = Math.min(...q.pts.map(p => p[2]));
    const levels = []; for (let z = -pd; z > deepest + 1e-6; z -= pd) levels.push(z); levels.push(-Infinity);
    const pts = [];
    levels.forEach((lv, i) => {
      const seq = q.closed ? q.pts.concat([q.pts[0]]) : (i % 2 ? q.pts.slice().reverse() : q.pts);
      pts.push(...seq.map(p => [p[0], p[1], Math.max(p[2], lv)]));
    });
    const odd = !q.closed && levels.length % 2 === 0;
    add(pts, q.d0, odd ? q.d0 : q.d1);
  };
  const left = paths.slice();
  let cur = [0, 0];
  while (left.length) {
    let bi = 0, bd = Infinity, flip = false;
    for (let i = 0; i < left.length; i++) {
      const q = left[i];
      if (q.closed) { for (const p of q.pts) { const v = (p[0] - cur[0]) ** 2 + (p[1] - cur[1]) ** 2; if (v < bd) { bd = v; bi = i; flip = false; } } }
      else {
        const a = q.pts[0], b = q.pts[q.pts.length - 1];
        const va = (a[0] - cur[0]) ** 2 + (a[1] - cur[1]) ** 2, vb = (b[0] - cur[0]) ** 2 + (b[1] - cur[1]) ** 2;
        if (va < bd) { bd = va; bi = i; flip = false; } if (vb < bd) { bd = vb; bi = i; flip = true; }
      }
    }
    let q = left.splice(bi, 1)[0];
    if (q.closed) q = { ...q, pts: rotateTo(q.pts, cur[0], cur[1]) };
    else if (flip) q = { ...q, pts: q.pts.slice().reverse(), d0: q.d1, d1: q.d0 };
    cut(q);
    cur = [last.x, last.y];
  }
  // flat floors last, from the walls inward, so each ring only takes a thin strip
  for (const f of floors) for (const r of orderLoops(f.rings.map(p => ({ closed: true, pts: ccw(p.pts, (areaOf(p.pts) > 0) === conventional) })), cur)) {
    add(r.pts.concat([r.pts[0]]).map(p => [p[0], p[1], -maxZ]), f.d, f.d); cur = [last.x, last.y];
  }
  if (floorArea > 1) warnings.push(`About ${Math.round(floorArea)} mm² is wider than this V-bit reaches at ${Math.round(maxZ * 100) / 100} mm deep; it gets a flat floor, cleared with fine passes (slow). Carve out with a flat bit is quicker for large areas.`);
  return { chains, warnings, maxZ, dMax, dpi: Math.round(25.4 / c) };
}

export function vectorToolpath(polys, O) {
  const warnings = [];
  const dia = +O.tool.dia, R = dia / 2;
  // topDepth: start below the surface (a colour layer under a shallower one already cut)
  const top = Math.abs(+O.topDepth || 0);
  const levels = depthLevels(Math.abs(+O.depth || 0) - top, O.passDepth).map(z => z - top);
  if (!levels.length) return { chains: [], warnings: ['Cut depth is 0.'] };
  const conventional = O.direction !== 'climb';
  // drop only points within 0.015 mm of the outline (far finer than the machine can place the bit): keeps every
  // detail, and keeps the offsets quick
  const sTol = 0.015;
  polys = polys.map(p => p.closed ? { closed: true, pts: simplify(p.pts.concat([p.pts[0]]), sTol).slice(0, -1) } : { closed: false, pts: simplify(p.pts, sTol) });
  const closed = polys.filter(p => p.closed && p.pts.length > 2);
  const region = boolean(closed, [], 'union', 'evenodd');
  const chains = [];
  const safe = +O.safeZ;
  if (O.tool.type === 'vbit' && O.op !== 'outline') warnings.push('A V-bit cuts a tapered wall; the size of pockets and cut-outs is set by its widest point.');

  if (O.op === 'pocket') {
    // rings are simplified to 0.03 mm: far finer than the bit shows, and without it the rounded corners of
    // each ring inward pile up into points 0.05 mm apart, which slows the machine down
    const D = tidy(offsetPolys(region, -R, 'round'));
    if (!D.length) return { chains, warnings: ['The dark areas are narrower than the tool, so nothing can be pocketed. Use a smaller tool or a bigger size.'] };
    if (O.edgeOnly) {
      // after carving in lines: around the edge of each shape, left to right, for crisp walls. The lines leave a strip
      // of wood along the walls as deep as the shape, so the edge steps down in the same passes as the lines (it used
      // to go round at the full depth in one go and the bit dug in, three times deeper than a pass)
      const total = Math.abs(+O.depth || 0), pd = Math.abs(+O.passDepth || 0) || total;
      const n = Math.max(1, Math.ceil(total / pd - 1e-9)), zs = Array.from({ length: n }, (_, k) => -total * (k + 1) / n);
      const rings = D.map(p => ({ closed: true, pts: ccw(p.pts, (areaOf(p.pts) > 0) === conventional) }));
      for (const r of orderLoops(rings, [0, 0], false, O.cutOrder === 'ltr')) {
        const ring = r.pts.concat([r.pts[0]]);
        // each level straight after the one above, without lifting: the bit steps down one pass where it is
        zs.forEach((z, k) => chains.push({ pts: ring.map(p => [p[0], p[1], z]), approach: 1, edge: true, ...(k ? { continue: true } : {}) }));
      }
      const missed = boolean(region, boolean(offsetPolys(D, R, 'round'), [], 'union'), 'difference').reduce((a, p) => a + Math.abs(areaOf(p.pts)), 0);
      if (missed > 1) warnings.push(`About ${Math.round(missed)} mm² of the dark areas is narrower than the tool and stays uncut.`);
      return { chains, warnings };
    }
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
  // like a laser cut planner: inner shapes first, then the nearest next shape from its nearest point (or left to right)
  const ordered = orderLoops(loops, [0, 0], O.op !== 'outline', O.cutOrder === 'ltr');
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

/** Z lift and lower speed (mm/min) and the lift between cuts (mm above the material), unless the machine settings say otherwise. */
export const ZLIFT_FEED = 300, HOP_Z = 5;
/** How high above the material the bit lifts when a carve is finished, before the head moves away (mm). */
export const END_LIFT = 10;
/** How far above the surface the bit rides over short stretches left uncut (white parts) while carving (mm). */
export const RIDE_Z = 1;
export const rideHeight = O => Math.min(5, Math.max(0.1, +O?.rideZ > 0 ? +O.rideZ : RIDE_Z));
/** The tallest ridge a V-bit may leave between neighbouring lines in 3D carving (mm). */
export const V_RIDGE = 0.05;
export const endLift = (device = {}, safeZ = 5) => Math.max(+safeZ || 0, +device.endLift > 0 ? +device.endLift : END_LIFT);

export function routerGcode(chains, O, device = {}, meta = {}) {
  const [ox, oy] = originOffset(O);
  const safe = Math.max(0.5, +O.safeZ || 5);
  const feed = Math.max(1, +O.feed || 600), plunge = Math.max(1, +O.plunge || 150);
  // gentle on Z: a light Z axis that is driven hard loses steps, and every step lost going up leaves the bit lower
  // for the rest of the job. So Z never goes down faster than the plunge speed, lifts and lowers run at the
  // lift speed (not as rapids), and between cuts the bit lifts only a little above the material.
  const zLift = Math.max(10, +device.zLiftFeed || ZLIFT_FEED);
  // your lift between cuts, exactly as set (it used to be held down to the safe height, so raising it did nothing);
  // at the start the bit goes to the higher of the two
  const hop = Math.max(0.5, +device.hopZ || HOP_Z), start = Math.max(safe, hop);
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
  else if (O.op === 'layers') for (const l of O.layerList || []) L.push(`(Layer ${ascii(l.name)}: ${l.depth > 0 ? fmt(l.depth) + ' mm deep' + (l.mode ? ', ' + ascii(LAYER_CUTS[l.mode] || l.mode).toLowerCase() : '') : 'not cut'})`);
  else if (O.op === 'vcarve') L.push(`(V-carve: up to ${fmt(Math.abs(O.depth))} mm deep, rings ${fmt(+O.vStep || 0.05)} mm apart)`);
  else L.push(O.op === 'relief' ? `(Roughing step-down ${fmt(+O.passDepth || 0)} mm, then one finishing pass)` : `(${depthLevels(O.depth, O.passDepth).length} passes, ${fmt(+O.passDepth || Math.abs(O.depth))} mm deep each)`);
  L.push(`(X0 Y0 = ${ascii(ORIGINS[O.origin] || ORIGINS.material)}. Z0 = top of material.)`);
  if (meta.estimate) L.push(`(Estimated time ${ascii(meta.estimate)})`);
  for (const n of meta.notes || []) L.push(`(${ascii(n)})`);
  const mode = spindleMode(device);
  if (mode === 'hand') L.push(`(Spindle: switch it on by hand before starting, ${Math.round(rpm)} rpm)`);
  L.push('G21', 'G90', 'G17', 'G94');
  L.push(`G1 Z${fmt(start)} F${Math.round(zLift)}`);
  if (rpm > 0 && mode !== 'hand') { L.push(...spindleOnLines(mode, S)); if (+O.spinup > 0) L.push(`G4 P${fmt(+O.spinup)}`); }
  const r3 = v => Math.round(v * 1000) / 1000;            // as written to the file
  let cx = null, cy = null, cz = r3(start), lastF = zLift;
  const zTo = (z, f) => {                                  // a Z-only move at a set speed
    if (Math.abs(z - cz) < 1e-6) return;
    let s = `G1 Z${fmt(z)}`; if (f !== lastF) { s += ` F${Math.round(f)}`; lastF = f; }
    L.push(s); cz = r3(z);
  };
  const g1 = (x, y, z) => {
    const ex = cx === null || Math.abs(x - cx) > 5e-4 ? r3(x) - (cx ?? r3(x)) : 0, ey = cy === null || Math.abs(y - cy) > 5e-4 ? r3(y) - (cy ?? r3(y)) : 0;
    const dz = Math.abs(z - cz) > 5e-4 ? r3(z) - cz : 0, len = Math.hypot(ex, ey, dz);
    // the feed along the move, so that Z goes no faster than the plunge speed down or the lift speed up
    let f = feed;
    const air = dz < -1e-6 && z >= -1e-6;                   // coming down through the air, above the material
    const cap = dz < -1e-6 ? (air ? Math.max(plunge, zLift) : plunge) * len / -dz : dz > 1e-6 ? zLift * len / dz : Infinity;
    if (cap < f) f = cap >= 20 ? Math.floor(cap / 10) * 10 : Math.max(1, Math.floor(cap));
    // only what is written moves the machine: an axis left out stays where it was written last, so tiny steps
    // add up and get written instead of being lost
    let s = 'G1';
    const wx = cx === null || Math.abs(x - cx) > 5e-4, wy = cy === null || Math.abs(y - cy) > 5e-4, wz = Math.abs(z - cz) > 5e-4;
    if (wx) s += ` X${fmt(x)}`;
    if (wy) s += ` Y${fmt(y)}`;
    if (wz) s += ` Z${fmt(z)}`;
    if (s === 'G1') return;
    if (f !== lastF) { s += ` F${Math.round(f)}`; lastF = f; }
    L.push(s);
    if (wx) cx = r3(x); if (wy) cy = r3(y); if (wz) cz = r3(z);
  };
  for (const ch of chains) {
    if (!ch.pts.length) continue;
    const p0 = ch.pts[0], x0 = p0[0] + ox, y0 = p0[1] + oy;
    if (!ch.continue || cx === null) {
      // first move: from the safe height; later ones: lift just clear of the material, at the lift speed
      const up = cx === null ? start : Math.max(hop, p0[2]);
      if (cz < up - 1e-6) zTo(up, zLift);
      L.push(`G0 X${fmt(x0)} Y${fmt(y0)}`); cx = r3(x0); cy = r3(y0);
      const ap = Math.max(p0[2], Math.min(cz, ch.approach ?? 1));
      if (ap < cz - 1e-6) zTo(ap, zLift);
      if (p0[2] < cz - 1e-6) zTo(p0[2], plunge);
      else if (p0[2] > cz + 1e-6) zTo(p0[2], zLift);
    } else g1(x0, y0, p0[2]);
    for (let k = 1; k < ch.pts.length; k++) g1(ch.pts[k][0] + ox, ch.pts[k][1] + oy, ch.pts[k][2]);
  }
  // finished: straight up clear of the work (6 mm) before the head moves anywhere
  const done = endLift(device, start);
  if (cz < done - 1e-6) zTo(done, zLift);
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
/** The outlines of each depth of a colour layers carving: [{ depth, polys, names }], shallowest first. */
// ---------------------------------------------------------------- drawings: each colour is a layer
// Like a laser program reads a drawing: every colour (the line colour before the fill colour) is a layer with its own
// depth and its own kind of cut. Fills are carved together, in lines; then the edges; then the lines, colour by colour.
export const LAYER_CUTS = { both: 'Fill + edge', fill: 'Fill', line: 'Line' };
const lightness = c => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
/** Starting depth and cut of each colour of a drawing: lighter colours shallower; closed shapes filled, open lines followed. */
export function vectorLayerDefaults(layers, maxDepth) {
  const cs = layers.colors, order = cs.map((c, i) => i).sort((a, b) => lightness(cs[b].rgb) - lightness(cs[a].rgb));
  const depths = cs.map(() => 0);
  order.forEach((i, n) => { depths[i] = Math.round((n + 1) / cs.length * maxDepth * 10) / 10; });
  return { depths, modes: cs.map(c => c.closed ? 'both' : 'line') };
}
function vectorLayers(src, O) {
  const cs = src.layers.colors, by = cs.map(() => []);
  for (const p of src.polys) if (by[p.li]) by[p.li].push(p);
  return cs.map((c, i) => ({ name: c.name, depth: Math.max(0, Math.abs(+(O.layerDepths || [])[i] || 0)), mode: (O.layerModes || [])[i] || (c.closed ? 'both' : 'line'), polys: by[i] }));
}
/** The fill areas of a drawing's colours, as nested steps by depth; the edges to finish; the lines to follow. */
function vectorLayerShapes(src, O) {
  const layers = vectorLayers(src, O), warnings = [];
  const fills = [];
  for (const l of layers) {
    if (!(l.depth > 0) || l.mode === 'line') continue;
    const region = boolean(l.polys.filter(p => p.closed && p.pts.length > 2), [], 'union', 'evenodd');
    if (region.length) fills.push({ ...l, region });
    else warnings.push(`${l.name} has no closed shapes to fill: set it to Line to follow its lines.`);
  }
  const steps = [...new Set(fills.map(l => Math.round(l.depth * 1000) / 1000))].sort((a, b) => a - b);
  const shapes = steps.map(bottom => {
    const deeper = fills.filter(l => l.depth >= bottom - 1e-6);
    return { depth: bottom, polys: boolean(deeper.flatMap(l => l.region), [], 'union', 'nonzero'), names: deeper.map(l => l.name.toLowerCase()).join(', ') };
  });
  const edges = fills.filter(l => l.mode === 'both').map(l => ({ depth: l.depth, polys: l.region, names: l.name.toLowerCase() }));
  const lines = layers.filter(l => l.depth > 0 && l.mode === 'line' && l.polys.length);
  if (!shapes.length && !lines.length && !warnings.length) warnings.push('Every colour layer is set to 0 mm, so nothing is cut. Give the colours to carve a depth.');
  return { shapes, edges, lines, warnings };
}
/** Line layers: the bit follows each line at the colour's depth, in passes no deeper than the safe depth. */
function lineLayerChains(lines, O, warnings) {
  const safe = Math.abs(+O.safePassDepth || +O.passDepth || 1), chains = [];
  for (const l of lines || []) {
    const passes = Math.max(1, Math.ceil(l.depth / safe - 1e-9));
    const r = vectorToolpath(l.polys, { ...O, op: 'outline', depth: l.depth, topDepth: 0, passDepth: l.depth / passes });
    chains.push(...r.chains);
    for (const w of r.warnings) if (!warnings.includes(w)) warnings.push(w);
  }
  return chains;
}

export async function layerShapes(src, O, onProgress) {
  const L = src.layers;
  if (L?.vector && src.polys) return vectorLayerShapes(src, O);
  if (!L || !L.colors.length) return { shapes: [], warnings: ['This carving type needs a picture with colours.'] };
  const depths = L.colors.map((c, i) => Math.max(0, Math.abs(+(O.layerDepths || [])[i] || 0)));
  const steps = [...new Set(depths.filter(d => d > 0).map(d => Math.round(d * 1000) / 1000))].sort((a, b) => a - b);
  if (!steps.length) return { shapes: [], warnings: ['Every colour layer is set to 0 mm, so nothing is cut. Give the colours to carve a depth.'] };
  const { w, h, labels } = L;
  let tw = Math.max(2, Math.ceil(+O.width / DOT)), th = Math.max(2, Math.ceil(+O.height / DOT));
  if (tw * th > 25e6) { const k = Math.sqrt(25e6 / (tw * th)); tw = Math.max(2, Math.floor(tw * k)); th = Math.max(2, Math.floor(th * k)); }
  const pxW = O.width / tw, pxH = O.height / th;
  const minAreaPx = Math.max(1, (+O.minArea || 0) / (pxW * pxH));
  const shapes = [];
  for (let k = 0; k < steps.length; k++) {
    const bottom = steps[k];
    onProgress && onProgress(0.3 * k / steps.length, `Layer ${k + 1} of ${steps.length}…`); await tick();
    const deep = new Uint8Array(depths.length); depths.forEach((d, i) => { deep[i] = d >= bottom - 1e-6 ? 1 : 0; });
    const lg = new Float32Array(w * h); for (let i = 0; i < lg.length; i++) lg[i] = deep[labels[i]] ? 0 : 1;
    const mask = maskFromGray(resample(lg, w, h, tw, th), 0.5, false);
    const loops = traceMask(mask, tw, th, { simplifyTol: 0.6, minArea: minAreaPx, smooth: O.traceSmooth | 0 });
    shapes.push({ depth: bottom, polys: loops.map(l => ({ closed: true, pts: l.pts.map(([x, y]) => [x * pxW, (th - y) * pxH]) })), names: L.colors.filter((c, i) => depths[i] >= bottom - 1e-6).map(c => c.name.toLowerCase()).join(', ') });
  }
  return { shapes, warnings: [] };
}

/** Carve in lines across the picture: 3D carving, and V-carve, carve out and colour layers when the order is left to right. */
async function lineCarving(src, O, onProgress) {
  let shapes = null, warnings = [], layered = null;
  if (O.op === 'vcarve' && O.tool?.type !== 'vbit') return { chains: [], warnings: ['V-carve needs a V-bit: choose one under Bit.'] };
  if (O.op === 'layers') {
    const r = await layerShapes(src, O, onProgress);
    if (!r.shapes.length && !r.lines?.length) return { chains: [], warnings: r.warnings };
    shapes = r.shapes; layered = r; warnings.push(...(r.edges ? r.warnings : []));
  } else if (O.op === 'pocket' || O.op === 'vcarve') {
    onProgress && onProgress(0.05, 'Reading the picture…'); await tick();
    shapes = [{ depth: Math.abs(+O.depth || 0), polys: src.polys ? src.polys : traceSource(src, O) }];
    if (!shapes[0].polys.some(p => p.closed && p.pts.length > 2)) return { chains: [], warnings: ['Nothing to carve: no dark areas were found in the picture.'], polys: shapes[0].polys };
  }
  const res = shapes && !shapes.length ? { chains: [], warnings: [] } : await reliefToolpath(shapes ? { ...src, shapes } : src, O, onProgress);
  res.warnings = res.warnings.filter(w => !/produced no depth/.test(w) || !shapes);
  if (shapes && O.op !== 'layers') res.polys = shapes[0].polys;
  // flat floors: one pass around the edges at the end, so the walls are crisp, not stepped by the lines
  // (a drawing's colours: those set to Fill + edge)
  const edges = layered?.edges || (O.edgePass !== false ? shapes : null);
  if (edges && O.op !== 'vcarve') {
    const missed = [];
    for (const sh of edges) {
      const r = vectorToolpath(sh.polys, { ...O, op: 'pocket', depth: sh.depth, edgeOnly: true });
      res.chains.push(...r.chains);
      for (const wmsg of r.warnings) { const m = /About (\d+) mm²/.exec(wmsg); if (m) missed.push(O.op === 'layers' ? `${m[1]} mm² at ${sh.depth} mm (${sh.names})` : `about ${m[1]} mm² of the dark areas`); }
      if (!r.chains.length && sh.polys.length) missed.push(O.op === 'layers' ? `all of ${sh.names} at ${sh.depth} mm` : 'all of it');
    }
    if (missed.length) warnings.push(`Parts narrower than the bit stay uncut: ${missed.join('; ')}. A smaller bit cuts more of the detail.`);
  }
  // then the colours set to Line, one after another
  if (layered?.lines?.length) res.chains.push(...lineLayerChains(layered.lines, O, warnings));
  res.warnings.push(...warnings);
  return res;
}

export async function layersToolpath(src, O, onProgress) {
  const r = await layerShapes(src, O, onProgress);
  if (!r.shapes.length && !r.lines?.length) return { chains: [], warnings: r.warnings };
  const safe = Math.abs(+O.safePassDepth || +O.passDepth || 1);
  const chains = [], warnings = r.edges ? [...r.warnings] : [], missed = [];
  let top = 0;
  for (let k = 0; k < r.shapes.length; k++) {
    const { depth: bottom, polys, names } = r.shapes[k];
    onProgress && onProgress(0.3 + 0.7 * k / r.shapes.length, `Layer ${k + 1} of ${r.shapes.length}…`); await tick();
    const band = bottom - top, passes = Math.max(1, Math.ceil(band / safe - 1e-9));
    const p = vectorToolpath(polys, { ...O, op: 'pocket', depth: bottom, topDepth: top, passDepth: band / passes });
    chains.push(...p.chains);
    for (const wmsg of p.warnings) {
      const m = /About (\d+) mm²/.exec(wmsg);
      if (m) missed.push(`${m[1]} mm² at ${bottom} mm (${names})`);
      else if (/narrower than the tool/.test(wmsg)) missed.push(`all of ${names} at ${bottom} mm`);
      else if (!warnings.includes(wmsg)) warnings.push(wmsg);
    }
    top = bottom;
  }
  if (missed.length) warnings.push(`Parts narrower than the bit stay uncut: ${missed.join('; ')}. A smaller bit cuts more of the detail.`);
  chains.push(...lineLayerChains(r.lines, O, warnings));
  return { chains, warnings };
}

// ---------------------------------------------------------------- the cut-out layer
// Like a second layer in a laser program: after the artwork, the bit cuts the piece out of the material along a
// perimeter (a rectangle, rounded rectangle, circle or oval, or the shape of the artwork), outside the line, with
// holding tabs. With the same bit it is the end of the same program; with another bit it is a second program,
// run after the bit is changed and Z zero is set again.
export const CUT_SHAPES = { rect: 'Rectangle', round: 'Rounded rectangle', ellipse: 'Circle / oval', outline: 'Around the artwork', file: 'Your own shape (PNG, SVG…)' };
export const CUT_FITS = { inside: 'Big enough to hold the design', stretch: 'Stretched to the design plus the margin', size: 'Set its width' };
export function defaultCut() {
  return { on: false, shape: 'rect', margin: 5, radius: 6, through: true, depth: 3, bit: 'same', tabs: true, tabCount: 4, tabWidth: 6, tabHeight: 1.5,
    file: null, fit: 'inside', fileW: 100, offX: 0, offY: 0, holes: false };
}

// ---- your own cut-out shape, from a picture or a drawing
/**
 * The outlines of a shape file, ready to size: rings in a 0..1 × 0..1 box (Y up), outer rings and holes,
 * with the shape's proportions. Specks and stray marks are dropped.
 */
export function cutShapeFromPolys(polys, name = '') {
  let closed = polys.filter(p => p.closed && p.pts.length > 2);
  if (!closed.length) {
    // a drawing of open lines whose ends meet is closed
    const all = polys.flatMap(p => p.pts), bb = all.length ? bbox(all) : [0, 0, 0, 0], tol = Math.hypot(bb[2] - bb[0], bb[3] - bb[1]) * 0.01;
    closed = polys.filter(p => p.pts.length > 2 && Math.hypot(p.pts[0][0] - p.pts.at(-1)[0], p.pts[0][1] - p.pts.at(-1)[1]) <= tol).map(p => ({ closed: true, pts: p.pts }));
  }
  if (!closed.length) return { rings: [], aspect: 1, name, error: 'This file has no closed outline to cut along. Use a filled shape, or a drawing whose lines join up.' };
  let rings = boolean(closed, [], 'union', 'evenodd').filter(p => p.pts.length > 2);
  const big = Math.max(0, ...rings.map(r => Math.abs(areaOf(r.pts))));
  rings = rings.filter(r => Math.abs(areaOf(r.pts)) >= big * (areaOf(r.pts) > 0 ? 0.02 : 0.005));
  if (!rings.length) return { rings: [], aspect: 1, name, error: 'No outline was found in this file.' };
  const [a, b, c, d] = bbox(rings.flatMap(r => r.pts)), w = Math.max(1e-9, c - a), h = Math.max(1e-9, d - b), S = Math.max(w, h);
  const out = rings.map(r => {
    const pts = simplify(r.pts.map(([x, y]) => [(x - a) / S, (y - b) / S]), 0.0006);
    return { hole: areaOf(r.pts) < 0, pts: pts.map(([x, y]) => [+(x * S / w).toFixed(5), +(y * S / h).toFixed(5)]) };
  }).filter(r => r.pts.length > 2);
  const outer = out.filter(r => !r.hole).length;
  return { rings: out, aspect: w / h, name, outer, holes: out.length - outer };
}
/**
 * The outline of a picture: its solid (not see-through) part when it has see-through parts, otherwise its
 * dark part. A light shape on a dark background is read the other way round.
 */
export function cutShapeFromImage(rgba, w, h, name = '') {
  const n = w * h, mask = new Uint8Array(n);
  let clear = 0;
  for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] < 128) clear++;
  const seeThrough = clear > n * 0.005 && clear < n * 0.995;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], bl = rgba[i * 4 + 2], al = rgba[i * 4 + 3] / 255;
    if (seeThrough) mask[i] = al >= 0.5 ? 1 : 0;
    else { const lum = ((0.299 * r + 0.587 * g + 0.114 * bl) * al + 255 * (1 - al)) / 255; mask[i] = lum < 0.5 ? 1 : 0; }
  }
  // the border is mostly "shape": it is a light shape on a dark background
  let edge = 0, on = 0;
  for (let x = 0; x < w; x++) { on += mask[x] + mask[(h - 1) * w + x]; edge += 2; }
  for (let y = 0; y < h; y++) { on += mask[y * w] + mask[y * w + w - 1]; edge += 2; }
  if (on > edge * 0.6) for (let i = 0; i < n; i++) mask[i] ^= 1;
  const loops = traceMask(mask, w, h, { simplifyTol: 0.7, minArea: Math.max(4, n * 0.0002) });
  const r = cutShapeFromPolys(loops.map(l => ({ closed: true, pts: l.pts.map(([x, y]) => [x, h - y]) })), name);
  if (r.error && !loops.length) r.error = seeThrough ? 'This picture has no solid part to cut around.' : 'No dark shape was found in this picture. Use a dark shape on a light background, or a PNG with a see-through background.';
  return r;
}
const inRings = (x, y, rings) => { let k = 0; for (const r of rings) if (pointInPoly(x, y, r.pts)) k++; return k % 2 === 1; };
const fitCache = new Map();   // the settings are copied for every calculation, so this goes by the shape's contents
/** The smallest size of a shape (keeping its proportions) that holds a W × H box, and where in the shape the box sits. */
function fitInside(rings, asp, W, H) {
  // the box is inside the shape when its middle is inside and no edge of the shape touches it (exact, not sampled)
  const hits = (px, py, qx, qy, x0, y0, x1, y1) => {   // does the segment p→q touch the box? (Liang–Barsky)
    let t0 = 0, t1 = 1; const dx = qx - px, dy = qy - py;
    for (const [p, q] of [[-dx, px - x0], [dx, x1 - px], [-dy, py - y0], [dy, y1 - py]]) {
      if (Math.abs(p) < 1e-15) { if (q < 0) return false; continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
    }
    return true;
  };
  const s0 = Math.max(W / asp, H);
  const fits = (s, u0, v0) => {
    const hu = W / 2 / (s * asp), hv = H / 2 / s, x0 = u0 - hu, x1 = u0 + hu, y0 = v0 - hv, y1 = v0 + hv;
    if (!inRings(u0, v0, rings)) return false;
    for (const r of rings) { const P = r.pts; for (let i = 0, j = P.length - 1; i < P.length; j = i++) if (hits(P[j][0], P[j][1], P[i][0], P[i][1], x0, y0, x1, y1)) return false; }
    return true;
  };
  const minS = (u0, v0) => {
    if (fits(s0, u0, v0)) return s0;
    let lo = s0, hi = s0 * 8;
    if (!fits(hi, u0, v0)) return Infinity;
    for (let i = 0; i < 22; i++) { const mid = (lo + hi) / 2; if (fits(mid, u0, v0)) hi = mid; else lo = mid; }
    return hi;
  };
  let best = { s: minS(0.5, 0.5), u0: 0.5, v0: 0.5 };
  // try other spots in the shape (a heart holds the design best above its middle), coarse then finer
  for (const [span, n] of [[0.3, 6], [0.06, 4], [0.015, 4]]) {
    const c = best;
    for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) {
      const u0 = c.u0 + span * i / n, v0 = c.v0 + span * j / n;
      if (u0 <= 0 || u0 >= 1 || v0 <= 0 || v0 >= 1) continue;
      const sz = minS(u0, v0);
      if (sz < best.s - 1e-9) best = { s: sz, u0, v0 };
    }
  }
  return best;
}
/** Your own shape, sized and placed in design coordinates. */
function fileShape(O, C, W, H, m) {
  const F = C.file, rings = F.rings.filter(r => C.holes || !r.hole), asp = F.aspect > 0 ? F.aspect : 1;
  let sw, sh, u0 = 0.5, v0 = 0.5, note = '';
  if (C.fit === 'stretch') { sw = W + 2 * m; sh = H + 2 * m; }
  else if (C.fit === 'size') { sw = Math.max(1, +C.fileW || W); sh = sw / asp; }
  else {
    // the smallest size that holds the design and the margin, at the best spot in the shape
    // sized by its outline: holes are cut where they fall (and Beaver warns if one is on the carving)
    const key = [F.name, F.rings.length, F.rings.reduce((a, r) => a + r.pts.length, 0), asp, F.rings[0].pts[0], F.rings.at(-1).pts.at(-1), W, H, m].join('|');
    let f = fitCache.get(key);
    if (!f) { f = fitInside(F.rings.filter(r => !r.hole), asp, W + 2 * m, H + 2 * m); fitCache.set(key, f); if (fitCache.size > 16) fitCache.delete(fitCache.keys().next().value); }
    if (isFinite(f.s)) ({ u0, v0 } = f); else note = 'the design does not fit inside your shape, so the shape is just sized to the design. Choose "Stretched to the design plus the margin", or set its width.';
    const sz = isFinite(f.s) ? f.s : Math.max((W + 2 * m) / asp, H + 2 * m);
    sw = sz * asp; sh = sz;
  }
  // the spot (u0, v0) of the shape sits on the middle of the design, then "Move the shape" moves it
  const cx = W / 2 + (+C.offX || 0), cy = H / 2 + (+C.offY || 0);
  const polys = rings.map(r => ({ closed: true, pts: r.pts.map(([u, v]) => [cx + (u - u0) * sw, cy + (v - v0) * sh]) }));
  polys.note = note;
  return polys;
}
/** A bit from the list, with the user's own measurements of it. */
export function toolFromPreset(id, sizes = {}) {
  const t = TOOL_PRESETS.find(p => p.id === id); if (!t) return null;
  const my = sizes[id] || {};
  return { type: t.type, dia: my.dia || t.dia, angle: my.angle || t.angle || 60, tip: my.tip ?? t.tip ?? 0, flutes: my.flutes || t.flutes || 2, diamond: !!t.diamond };
}
/** How deep the cut-out goes: through the material (0.3 mm into the board under it), or the depth chosen. */
export const cutDepth = O => (O.cut?.through !== false ? Math.round((Math.abs(+O.thickness || 0) + 0.3) * 100) / 100 : Math.abs(+O.cut?.depth || 0));
/** The settings the cut-out layer is cut with: its bit, that bit's speeds, its depth in safe passes, its tabs. */
export function cutLayerCam(O, device = {}) {
  const C = O.cut || {}, same = !C.bit || C.bit === 'same' || C.bit === O.bit;
  const tool = same ? O.tool : (toolFromPreset(C.bit, O.bitSizes) || O.tool);
  let { feed, plunge, rpm } = O, pass = +O.safePassDepth || +O.passDepth || 1;
  if (!same) { const m = materialSettings(O.material, tool, device); feed = m.feed; plunge = m.plunge; rpm = m.rpm; pass = m.passDepth; }
  const depth = cutDepth(O), passes = Math.max(1, Math.ceil(depth / Math.max(0.05, pass) - 1e-9));
  return { ...O, op: 'outside', tool, bit: same ? O.bit : C.bit, sameBit: same, feed, plunge, rpm, depth, topDepth: 0, passDepth: depth / passes, passCount: passes,
    tabs: C.tabs !== false, tabCount: C.tabCount ?? 4, tabWidth: C.tabWidth ?? 6, tabHeight: Math.min(+C.tabHeight || 1.5, depth), direction: O.direction };
}
/** The perimeter line, in the design's coordinates (0…width, 0…height): the piece is cut out along it. */
export function perimeterPolys(O, artPolys = []) {
  const C = O.cut || {}, W = +O.width || 0, H = +O.height || 0, m = Math.max(0, +C.margin || 0);
  const x0 = -m, y0 = -m, x1 = W + m, y1 = H + m;
  const rect = () => [{ closed: true, pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] }];
  if (C.shape === 'ellipse') {
    const cx = W / 2, cy = H / 2, a = W / 2 + m, b = H / 2 + m, n = Math.max(72, Math.ceil(Math.PI * (a + b) / 0.4));
    return [{ closed: true, pts: Array.from({ length: n }, (_, k) => [cx + a * Math.cos(2 * Math.PI * k / n), cy + b * Math.sin(2 * Math.PI * k / n)]) }];
  }
  if (C.shape === 'round') {
    const r = Math.min(Math.max(0, +C.radius || 0), (x1 - x0) / 2, (y1 - y0) / 2);
    if (r < 0.01) return rect();
    const seg = Math.max(4, Math.ceil(r * Math.PI / 2 / 0.3)), pts = [];
    for (const [cx, cy, a0] of [[x1 - r, y0 + r, -90], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, 90], [x0 + r, y0 + r, 180]])
      for (let k = 0; k <= seg; k++) { const a = (a0 + 90 * k / seg) * Math.PI / 180; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
    return [{ closed: true, pts }];
  }
  if (C.shape === 'file' && C.file?.rings?.length) return fileShape(O, C, W, H, m);
  if (C.shape === 'outline') {
    const closed = artPolys.filter(p => p.closed && p.pts.length > 2);
    if (closed.length) {
      const outer = boolean(closed, [], 'union', 'evenodd').filter(p => areaOf(p.pts) > 0);
      const grown = boolean(offsetPolys(outer, Math.max(m, 0.05), 'round'), [], 'union', 'nonzero').filter(p => areaOf(p.pts) > 0);
      if (grown.length) return grown;
    }
  }
  return rect();
}
/** The cut-out layer's chains and settings, with what to look out for. */
export function cutLayerToolpath(O, device, artPolys, artChains = []) {
  const CO = cutLayerCam(O, device), C = O.cut || {}, warnings = [];
  if (C.shape === 'outline' && !artPolys.some(p => p.closed && p.pts.length > 2)) warnings.push('Cut-out layer: the artwork has no closed shapes to go around, so the cut-out is a rectangle.');
  if (C.shape === 'file' && !C.file?.rings?.length) warnings.push('Cut-out layer: choose the file with your shape (under Cut out). Until then the cut-out is a rectangle.');
  const polys = perimeterPolys(O, C.shape === 'outline' ? artPolys : []);
  if (polys.note) warnings.push('Cut-out layer: ' + polys.note);
  const r = vectorToolpath(polys, CO);
  for (const w of r.warnings) if (!/^Holding tabs/.test(w)) warnings.push('Cut-out layer: ' + w);
  if (CO.tool.type === 'vbit') warnings.push('Cut-out layer: a V-bit cannot cut straight down through the material. Choose a flat end mill for the cut-out layer.');
  // inside the material?
  const R = (+CO.tool.dia || 0) / 2, b = bbox(polys.flatMap(p => p.pts));
  const px = +O.placeX || 0, py = +O.placeY || 0, sw = +O.stockW || Infinity, sh = +O.stockH || Infinity;
  if (px + b[0] - R < -0.01 || py + b[1] - R < -0.01 || px + b[2] + R > sw + 0.01 || py + b[3] + R > sh + 0.01) warnings.push('Cut-out layer: the cut-out goes past the edge of the material. Make the margin smaller or move the design.');
  // clear of the carving? (a sample of the artwork's cuts, at least a bit radius inside the line)
  const inner = offsetPolys(polys, -R, 'round');
  const cuts = []; for (const c of artChains) for (const p of c.pts) if (p[2] < -0.05) cuts.push(p);
  const every = Math.max(1, Math.floor(cuts.length / 20000));
  let through = 0;
  for (let k = 0; k < cuts.length; k += every) if (!inRings(cuts[k][0], cuts[k][1], inner)) through++;   // inside the outline and not in a hole
  if (through) warnings.push('Cut-out layer: the cut-out line runs through the carving. Make the margin bigger.');
  if (C.through !== false) warnings.push(`Cut-out layer: cuts ${fmtN(CO.depth)} mm deep, 0.3 mm below the material, in ${CO.passCount} passes${CO.tabs && CO.tabCount > 0 ? `, leaving ${Math.round(CO.tabCount)} tabs ${fmtN(CO.tabWidth)} mm wide and ${fmtN(CO.tabHeight)} mm high to hold the piece` : ''}. Put a spare board under the material.`);
  return { chains: r.chains, warnings, CO, polys };
}
const fmtN = v => String(Math.round(v * 100) / 100);

export async function buildRouterJob(src, O, device, meta = {}, onProgress) {
  let res;
  if (device && +device.rideZ > 0 && !(+O.rideZ > 0)) O = { ...O, rideZ: +device.rideZ };   // the machine's clearance over uncut wood
  if (O.artOn === false) res = { chains: [], warnings: [] };        // layer 1 switched off
  else if (O.op !== 'photo' && cutInLines(O)) res = await lineCarving(src, O, onProgress);
  else if (O.op === 'layers') res = await layersToolpath(src, O, onProgress);
  else if (O.op === 'vcarve') {
    const polys = src.polys ? src.polys : traceSource(src, O);
    onProgress && onProgress(0.5, 'Calculating V-carve…'); await tick();
    res = vcarveToolpath(polys, O); res.polys = polys;
  }
  else if (O.op === 'relief') res = await reliefToolpath(src, O, onProgress);
  else if (O.op === 'photo') res = await photoToolpath(src, O, onProgress);
  else {
    const polys = src.polys ? src.polys : traceSource(src, O);
    onProgress && onProgress(0.5, 'Calculating toolpaths…'); await tick();
    res = vectorToolpath(polys, O);
    res.polys = polys;
  }
  // the cut-out layer, after the artwork
  if (O.cut?.on) {
    onProgress && onProgress(0.95, 'Cut-out layer…'); await tick();
    const art = O.cut.shape === 'outline' ? (src.polys || res.polys || (src.gray ? traceSource(src, O) : [])) : [];
    const c = cutLayerToolpath(O, device, art, res.chains);
    res.warnings = [...(res.warnings || []), ...c.warnings];
    const only = O.artOn === false;                                   // only the cut-out: one program, with its own bit
    res.cut = { O: c.CO, polys: c.polys, chains: c.chains, same: c.CO.sameBit || only, only };
    if (only) { res.chains = c.chains; res.mainO = c.CO; }
    else if (c.CO.sameBit) res.chains = [...res.chains, ...c.chains];
  } else if (O.artOn === false) res.warnings.push('Every layer is switched off, so nothing is cut. Tick a layer under Layers.');
  const g = routerGcode(res.chains, res.mainO || O, device, { ...meta, notes: [...(meta.notes || []), ...cutNotes(res.cut)] });
  const out = { ...res, gcode: g.text, lines: g.lines };
  if (res.cut && !res.cut.same) out.cutGcode = cutLayerGcode(res.cut, device, meta).text;
  return out;
}
/** The header lines that tell what the cut-out layer does. */
export function cutNotes(cut) {
  if (!cut) return [];
  const t = cut.O;
  if (cut.only) return ['Layer 2 only: cut out the perimeter (layer 1, the artwork, is switched off)'];
  return cut.same
    ? [`Then layer 2: cut out the perimeter, ${fmtN(t.depth)} mm deep in ${t.passCount} passes, with the same bit`]
    : ['Layer 1 of 2: the artwork. Layer 2, the cut-out, is a separate program for another bit'];
}
/** The cut-out layer as its own program, for its own bit. */
export function cutLayerGcode(cut, device, meta = {}) {
  return routerGcode(cut.chains, cut.O, device, { ...meta, name: (meta.name || 'job') + ' - cut out', notes: ['Layer 2 of 2: cut out the perimeter', `Put in this bit: ${toolLabel(cut.O.tool)}. Set Z zero on the top of the material with it before starting`] });
}
