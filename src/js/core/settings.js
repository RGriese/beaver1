// Layer palette, default cut settings, device profiles and app preferences.

export const PALETTE = [
  '#000000', '#0000ff', '#ff0000', '#00c000', '#c8c800', '#ff8000', '#00c8c8', '#ff00ff', '#a0a0a0', '#000096',
  '#960000', '#009600', '#969600', '#b46e00', '#0096ff', '#960096', '#646464', '#7d87b9', '#bb7784', '#4a6fe3',
  '#d33f6a', '#8cd78c', '#f0b98d', '#f6c4e1', '#fa9ed4', '#500a78', '#b45a00', '#004754', '#86fa88', '#ffdb66',
];

export function hexToRgb(h) {
  h = h.replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function nearestPaletteIndex(rgb) {
  let best = 0, bd = Infinity;
  PALETTE.forEach((hex, i) => {
    const c = hexToRgb(hex);
    const d = (c[0] - rgb[0]) ** 2 * 0.3 + (c[1] - rgb[1]) ** 2 * 0.59 + (c[2] - rgb[2]) ** 2 * 0.11;
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}

export const LAYER_MODES = { line: 'Line', fill: 'Fill', offset: 'Offset Fill', image: 'Image' };
export const DITHER_MODES = {
  threshold: 'Threshold', ordered: 'Ordered (Bayer)', floyd: 'Floyd–Steinberg', jarvis: 'Jarvis', stucki: 'Stucki',
  atkinson: 'Atkinson', sierra: 'Sierra', halftone: 'Halftone', grayscale: 'Grayscale (variable power)',
};

export function defaultLayer(index, mode = 'line') {
  const L = {
    index, name: 'C' + String(index).padStart(2, '0'), mode,
    speed: 600,          // mm/min
    power: 80,           // max power %
    minPower: 0,         // min power % (used by grayscale images and M4 dynamic mode corners)
    passes: 1,
    output: true, show: true, air: false,
    interval: 0.1,       // fill / raster line interval (mm)
    angle: 0,            // scan angle (deg) for fill
    bidir: true,         // bi-directional scanning
    crossHatch: false,
    overscan: 2.5,       // mm
    fillGroup: 'all',    // 'all' = fill all shapes at once, 'each' = fill shapes individually
    dither: 'floyd',
    passThrough: false,  // send image as-is (no dithering) using grayscale
    zOffset: 0,          // mm, added to focus Z
    zStep: 0,            // mm per pass (positive moves down / deeper)
    kerf: 0,             // mm offset for closed shapes (+ outward)
    tabs: false, tabSize: 0.5, tabCount: 4,
    notes: '',
  };
  if (mode === 'image') Object.assign(L, { speed: 1500, power: 60, interval: 0.1, overscan: 2.5 });
  if (mode === 'fill') Object.assign(L, { speed: 1500, power: 50 });
  return L;
}

// The firmware "dialect" decides how laser on/off and power are expressed.
export const DIALECTS = {
  legacy: {
    name: 'Legacy GRBL / spindle mode (M5 before rapids, M3 S on cuts)',
    help: 'Safest for older GRBL (0.9) or controllers configured as a CNC spindle ($32=0). The laser is switched off explicitly before every rapid move and switched on with M3 S… before every burn.',
  },
  grblM3: {
    name: 'GRBL-M3 (laser mode, constant power)',
    help: 'GRBL 1.1 with laser mode ($32=1). Uses M3 constant power; G0 moves are unlit automatically.',
  },
  grbl: {
    name: 'GRBL 1.1 (laser mode, M4 dynamic power)',
    help: 'GRBL 1.1 with laser mode ($32=1). M4 scales power with speed so corners do not over-burn.',
  },
  marlin: {
    name: 'Marlin (M3/M5, inline power)',
    help: 'Marlin 2.x with LASER_FEATURE. Every motion line carries its G word; S range usually 0–255.',
  },
};

export const DEVICE_PRESETS = {
  'atomstack-c4pro-router': {
    preset: 'atomstack-c4pro-router', kind: 'router', name: 'AtomStack C4 Pro (CNC router)',
    width: 400, height: 400, zTravel: 60, origin: 'bl', // usable work area 400 x 400 mm
    baud: 115200, dialect: 'legacy', sMax: 1000, spindleMaxRpm: 12000, spindle: 'speed',
    rapid: 2000, maxSpeed: 2000, zRate: 600, accel: 300, zAccel: 100,
    zLiftFeed: 300, hopZ: 5,     // gentle Z: lifts and lowers at 300 mm/min, 5 mm above the material between cuts
    rideZ: 1,                    // over short uncut stretches (white parts) the bit rides 1 mm above the wood
    endLift: 10,                 // when a carve is finished, the bit lifts 10 mm above the material before the head moves
    lifts: 2,                    // version of the lift settings (older saved settings are moved up to these heights)
    homing: true, homeOnConnect: false, unlockAfterStop: true,
    transfer: 'buffered', rxBuffer: 120, statusInterval: 250,
    returnToOrigin: true, returnToStart: true,
    probe: { plate: 15, maxTravel: 25, feed: 60, retract: 5 },
    jog: { step: 10, zStep: 1, feed: 1500, zFeed: 400 },
    header: '', footer: '',
  },
  'atomstack-c4pro': {
    preset: 'atomstack-c4pro', name: 'AtomStack C4 Pro (laser module)',
    width: 420, height: 420, origin: 'bl',
    baud: 115200, dialect: 'legacy', sMax: 1000,
    rapid: 2000, maxSpeed: 2000, accel: 300,
    homing: false, homeOnConnect: false, unlockAfterStop: true,
    zEnabled: false, focusZ: 0,
    airAssist: false,
    transfer: 'buffered', rxBuffer: 120, statusInterval: 250,
    frameMode: 'off', framePower: 1, frameSpeed: 1500,
    fireEnabled: false, firePower: 1,
    returnToOrigin: true,
    header: '', footer: '',
    rotary: { enabled: false, mmPerRev: 0, diameter: 50, axis: 'Y' },
  },
  'grbl-generic': {
    preset: 'grbl-generic', name: 'Generic GRBL 1.1 diode laser',
    width: 400, height: 400, origin: 'bl',
    baud: 115200, dialect: 'grbl', sMax: 1000,
    rapid: 6000, maxSpeed: 6000, accel: 1500,
    homing: true, homeOnConnect: false, unlockAfterStop: false,
    zEnabled: false, focusZ: 0, airAssist: false,
    transfer: 'buffered', rxBuffer: 127, statusInterval: 250,
    frameMode: 'off', framePower: 1, frameSpeed: 3000,
    fireEnabled: false, firePower: 1, returnToOrigin: true,
    header: '', footer: '',
    rotary: { enabled: false, mmPerRev: 0, diameter: 50, axis: 'Y' },
  },
  'grbl09': {
    preset: 'grbl09', name: 'GRBL 0.9 (old firmware)',
    width: 300, height: 300, origin: 'bl',
    baud: 115200, dialect: 'legacy', sMax: 255,
    rapid: 2000, maxSpeed: 2000, accel: 300,
    homing: false, homeOnConnect: false, unlockAfterStop: true,
    zEnabled: false, focusZ: 0, airAssist: false,
    transfer: 'buffered', rxBuffer: 120, statusInterval: 300,
    frameMode: 'off', framePower: 1, frameSpeed: 1500,
    fireEnabled: false, firePower: 1, returnToOrigin: true,
    header: '', footer: '',
    rotary: { enabled: false, mmPerRev: 0, diameter: 50, axis: 'Y' },
  },
  'marlin': {
    preset: 'marlin', name: 'Marlin laser',
    width: 300, height: 300, origin: 'bl',
    baud: 250000, dialect: 'marlin', sMax: 255,
    rapid: 3000, maxSpeed: 3000, accel: 500,
    homing: true, homeOnConnect: false, unlockAfterStop: false,
    zEnabled: false, focusZ: 0, airAssist: false,
    transfer: 'sync', rxBuffer: 63, statusInterval: 1000,
    frameMode: 'off', framePower: 1, frameSpeed: 1500,
    fireEnabled: false, firePower: 1, returnToOrigin: true,
    header: '', footer: '',
    rotary: { enabled: false, mmPerRev: 0, diameter: 50, axis: 'Y' },
  },
};

export function defaultDevice() { return structuredClone(DEVICE_PRESETS['atomstack-c4pro']); }
export function defaultRouterDevice() { return structuredClone(DEVICE_PRESETS['atomstack-c4pro-router']); }

export function defaultPrefs() {
  return {
    units: 'mm',              // 'mm' | 'in'
    speedUnits: 'mm/min',     // 'mm/min' | 'mm/s'
    grid: 10,                 // mm
    snapGrid: false,
    snapObjects: true,
    curveTolerance: 0.02,     // mm, bezier flattening tolerance for output
    optimize: { order: 'layer', innerFirst: true, reduceTravel: true, bestStart: true, reverseOpen: true },
    startFrom: 'current',     // 'absolute' | 'user' | 'current'
    jobOrigin: [0, 1],        // anchor: [0..1, 0..1] in world (Y down) → [0,1] = bottom-left
    cutSelectedOnly: false,
    jog: { step: 10, speed: 1500, zStep: 1, continuous: false },
    showTravel: true,
    theme: 'dark',
  };
}

// Persist small settings in localStorage (works in Electron and browser).
const LS = typeof localStorage !== 'undefined' ? localStorage : null;
export function loadJSON(key, fallback) {
  try { const s = LS && LS.getItem('beamforge.' + key); return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}
export function saveJSON(key, value) { try { LS && LS.setItem('beamforge.' + key, JSON.stringify(value)); } catch { /* quota */ } }

/**
 * Saved router settings from before 0.3.7 kept the bit low between cuts (2.5 mm, 0.2 mm over uncut wood, 6 mm when
 * finished). Heights still at those old defaults move up to the new ones; heights someone changed stay as they were.
 */
export function upgradeRouterDevice(d, saved = {}) {
  if (!d || !saved || (+saved.lifts || 0) >= 2) return d;
  if (+saved.hopZ === 2.5) d.hopZ = 5;
  if (+saved.endLift === 6) d.endLift = 10;
  d.lifts = 2;
  return d;
}

// Deep-merge saved objects over defaults so new settings appear after upgrades.
export function mergeDefaults(def, saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(def)) return saved ?? def;
  const out = { ...def };
  for (const k of Object.keys(saved)) {
    out[k] = def[k] && typeof def[k] === 'object' && !Array.isArray(def[k]) ? mergeDefaults(def[k], saved[k]) : saved[k];
  }
  return out;
}
