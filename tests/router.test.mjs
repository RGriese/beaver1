import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
{ const mod = { exports: {} }; new Function('module', 'exports', readFileSync(new URL('../src/vendor/clipper.js', import.meta.url), 'utf8'))(mod, mod.exports); globalThis.ClipperLib = mod.exports; }

const cam = await import('../src/js/core/cam.js');
const { parseToolpath, estimateToolpath } = await import('../src/js/core/gcode3d.js');
const { StockSim } = await import('../src/js/core/stocksim.js');
const { toShade, toGray } = await import('../src/js/core/image.js');
const { SimulatorTransport } = await import('../src/js/machine/simulator.js');
const { Controller } = await import('../src/js/machine/controller.js');
const { defaultRouterDevice } = await import('../src/js/core/settings.js');

const device = defaultRouterDevice();
function discImage(w = 160, h = 120) {
  const gray = new Float32Array(w * h).fill(1);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const d = Math.hypot(x - w / 2, y - h / 2); if (d < h * 0.35) gray[y * w + x] = 0.1 + 0.5 * d / (h * 0.35); }
  return { gray, w, h };
}
const job = (over = {}) => ({ ...cam.defaultCam(), width: 60, height: 45, placeX: 20, placeY: 15, stockW: 100, stockH: 75, ...over });

/** Checks shared by every router program: structure, units, safe rapids, spindle before cutting. */
function checkProgram(gcode, O) {
  const lines = gcode.trim().split('\n');
  const code = lines.filter(l => !l.startsWith('('));
  assert.deepEqual(code.slice(0, 4), ['G21', 'G90', 'G17', 'G94']);
  assert.equal(code.at(-1), 'M30');
  for (const l of code) {
    assert.ok(l.length <= 70, 'line too long for GRBL 0.9: ' + l);
    assert.ok(!/^G[23]\b|G[23] /.test(l), 'arcs are not used');
    assert.equal(l, l.toUpperCase());
    assert.ok(/^(G0|G1|G4|G17|G21|G90|G94|M3|M5|M30)\b/.test(l), 'every line starts with its command word: ' + l);
  }
  const m3 = code.findIndex(l => l.startsWith('M3'));
  const firstCut = code.findIndex(l => /^G1 .*Z-/.test(l));
  assert.ok(m3 >= 0 && m3 < firstCut, 'spindle starts before the first cut');
  assert.ok(code.indexOf('M5') > code.findLastIndex(l => /^G1/.test(l)), 'spindle stops after the last cut');
  const tp = parseToolpath(gcode);
  for (let i = 1; i < tp.n; i++) {
    if (tp.kind[i] !== 0) continue;
    const xy = Math.hypot(tp.x[i] - tp.x[i - 1], tp.y[i] - tp.y[i - 1]);
    const lift = Math.min(O.safeZ, cam.HOP_Z);
    if (xy > 1e-6) assert.ok(tp.z[i - 1] >= lift - 1e-6 && tp.z[i] >= lift - 1e-6, `rapid XY move below the lift height at point ${i}`);
    else assert.ok(false, `Z moves are not rapids (point ${i}): ${tp.z[i - 1]} → ${tp.z[i]}`);
  }
  // gentle on Z: never down faster than the plunge speed, never up faster than the lift speed
  for (let i = 1; i < tp.n; i++) {
    if (tp.kind[i] === 0) continue;
    const dz = tp.z[i] - tp.z[i - 1], len = Math.hypot(tp.x[i] - tp.x[i - 1], tp.y[i] - tp.y[i - 1], dz);
    if (Math.abs(dz) < 1e-6) continue;
    const vz = tp.feed[i] * Math.abs(dz) / len, inAir = tp.z[i] >= -1e-6;   // lowering above the material may use the lift speed
    assert.ok(vz <= (dz < 0 && !inAir ? +O.plunge : cam.ZLIFT_FEED) + 0.5, `Z ${dz < 0 ? 'down' : 'up'} at ${Math.round(vz)} mm/min at point ${i}`);
  }
  return tp;
}

test('relief: flat grey gives a flat floor at the right depth; program is safe', async () => {
  const w = 40, h = 30, gray = new Float32Array(w * h).fill(0.5);
  const O = job({ op: 'relief', depth: 4, passDepth: 1.5, tool: { type: 'flat', dia: 3.175 }, smooth: 0 });
  const r = await cam.buildRouterJob({ gray, w, h }, O, device, { name: 'grey' });
  const fin = r.chains.filter(c => c.finishing).flatMap(c => c.pts);
  assert.ok(fin.length > 10);
  for (const p of fin) assert.ok(Math.abs(p[2] + 2) < 1e-3, 'finishing at -2 mm, got ' + p[2]);
  const tp = checkProgram(r.gcode, O);
  assert.ok(Math.abs(tp.cutBounds.minZ + 2) < 1e-3);
  // roughing levels never step down more than the depth per pass
  const levels = [...new Set(r.chains.filter(c => !c.finishing).flatMap(c => c.pts.map(p => +p[2].toFixed(3))))].sort((a, b) => b - a);
  let prev = 0; for (const z of levels) { assert.ok(prev - z <= 1.5 + 1e-6, `step-down ${prev - z}`); prev = z; }
});

test('relief: drop-cutter never cuts below the target surface (ball nose and V-bit)', async () => {
  const src = discImage();
  for (const tool of [{ type: 'ball', dia: 3.175 }, { type: 'vbit', dia: 6, angle: 60, tip: 0 }, { type: 'flat', dia: 2 }]) {
    const O = job({ op: 'relief', depth: 5, passDepth: 0, tool, resolution: 0.25, smooth: 0, stepover: 20 });
    const S = await cam.reliefSurface(src, O);
    const prof = cam.toolProfile(tool), R = tool.dia / 2;
    for (let j = 0; j < S.rows; j += 7) for (let i = 0; i < S.cols; i += 7) {
      const z = S.zc(j * S.cols + i);
      const n = Math.ceil(R / S.dx);
      for (let b = -n; b <= n; b++) for (let a = -n; a <= n; a++) {
        const ii = i + a, jj = j + b; if (ii < 0 || jj < 0 || ii >= S.cols || jj >= S.rows) continue;
        const h = prof(Math.hypot(a * S.dx, b * S.dy)); if (h === Infinity) continue;
        assert.ok(z + h >= S.T[jj * S.cols + ii] - 1e-5, `${tool.type} gouges at ${i},${j}`);
      }
    }
  }
});

test('relief from a picture: carving simulation reaches the depth and leaves the margin untouched', async () => {
  const O = job({ op: 'relief', depth: 3, passDepth: 1, tool: { type: 'ball', dia: 3.175 } });
  const r = await cam.buildRouterJob(discImage(), O, device, { name: 'disc' });
  const tp = checkProgram(r.gcode, O);
  const sim = new StockSim(cam.stockBox(O), O.tool); sim.run(tp, tp.n);
  assert.ok(sim.minTouched < -2.5 && sim.minTouched >= -3.001, 'deepest cut ' + sim.minTouched);
  assert.equal(sim.heightAt(5, 5), 0, 'material outside the design is not cut');
  const est = estimateToolpath(tp, device);
  assert.ok(est.seconds > 60 && est.seconds < 4 * 3600, 'plausible estimate ' + est.seconds);
});

test('photo engraving: groove width follows the darkness, one safe pass', async () => {
  // three bands across X: black, mid grey, white
  const w = 300, h = 90, gray = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) gray[y * w + x] = x < 100 ? 0 : x < 200 ? 0.5 : 1;
  const tool = { type: 'vbit', dia: 3.175, angle: 30, tip: 0.1 };
  const O = job({ op: 'photo', width: 60, height: 18, tool, lineSpacing: 0.45, smooth: 0, finish: 'bare' });
  const r = await cam.buildRouterJob({ gray, w, h }, O, device, { name: 'bands' });
  const dmax = (0.45 - 0.1) / (2 * Math.tan(15 * Math.PI / 180));
  assert.ok(Math.abs(r.photo.maxDepth - dmax) < 1e-9 && Math.abs(r.minZ + dmax) < 1e-9);
  const pts = r.chains.flatMap(c => c.pts);
  for (const p of pts) assert.ok(p[2] >= -dmax - 1e-9, 'never deeper than the full groove');
  const at = (x0, x1) => pts.filter(p => p[0] > x0 && p[0] < x1);
  for (const p of at(2, 18)) assert.ok(Math.abs(p[2] + dmax) < 1e-6, 'black: full-width groove, got ' + p[2]);
  for (const p of at(42, 58)) assert.ok(p[2] > 0, 'white: the bit stays above the surface');
  const lineYs = new Set(pts.filter(p => p[2] < 0).map(p => p[1].toFixed(3)));
  assert.equal(lineYs.size, Math.floor(18 / 0.45 + 1e-9) + 1, 'one line every 0.45 mm');
  const tp = checkProgram(r.gcode, O);
  assert.ok(r.gcode.includes('(One pass: lines 0.45 mm apart'));
  // carve it: the share of the surface that is grooved matches the darkness
  const sim = new StockSim(cam.stockBox(O), tool, { maxCells: 4e6 }); sim.run(tp, tp.n); // 0.05 mm grid: grooves are ~0.2 mm wide
  const cover = (x0, x1) => { let n = 0, cut = 0; for (let x = x0; x < x1; x += 0.05) for (let y = 20; y < 28; y += 0.05) { n++; if (sim.heightAt(x, y) < -0.005) cut++; } return cut / n; };
  const black = cover(22, 38), grey = cover(42, 58), white = cover(62, 78);
  assert.ok(black > 0.85, 'black band almost fully grooved: ' + black);
  assert.ok(grey > 0.35 && grey < 0.65, 'mid grey about half grooved: ' + grey);
  assert.ok(white < 0.02, 'white band untouched: ' + white);
  // painted board: light areas are grooved instead
  const P = await cam.buildRouterJob({ gray, w, h }, { ...O, finish: 'painted' }, device, { name: 'bands' });
  const ptsP = P.chains.flatMap(c => c.pts);
  assert.ok(ptsP.filter(p => p[0] > 2 && p[0] < 18).every(p => p[2] > 0) && ptsP.filter(p => p[0] > 42 && p[0] < 58).every(p => Math.abs(p[2] + dmax) < 1e-6));
});

test('pocket (following the shapes) stays inside the dark area and steps down by the depth per pass', async () => {
  const O = job({ op: 'pocket', depth: 3, passDepth: 1, tool: { type: 'flat', dia: 3.175 }, stepover: 40, order: 'shapes' });
  const square = [{ closed: true, pts: [[10, 10], [50, 10], [50, 35], [10, 35]] }];
  const r = await cam.buildRouterJob({ polys: square }, O, device, { name: 'sq' });
  const tp = checkProgram(r.gcode, O);
  const R = O.tool.dia / 2;
  for (let i = 1; i < tp.n; i++) if (tp.kind[i] === 1 && tp.z[i] < 0) {
    const x = tp.x[i] - O.placeX, y = tp.y[i] - O.placeY;
    assert.ok(x >= 10 + R - 0.01 && x <= 50 - R + 0.01 && y >= 10 + R - 0.01 && y <= 35 - R + 0.01, `tool centre outside pocket ${x},${y}`);
  }
  const zs = [...new Set(r.chains.flatMap(c => c.pts.map(p => p[2])))].sort((a, b) => b - a);
  assert.deepEqual(zs, [-1, -2, -3]);
  assert.ok(Math.abs(tp.cutBounds.minX - (O.placeX + 10 + R)) < 0.02, 'pocket wall exactly one radius in');
});

test('cut-out goes outside the line, through the full depth, with tabs on the last passes', async () => {
  const O = job({ op: 'outside', depth: 6, passDepth: 2, tool: { type: 'flat', dia: 3.175 }, tabs: true, tabCount: 4, tabHeight: 1.5, tabWidth: 4 });
  const disc = [{ closed: true, pts: Array.from({ length: 72 }, (_, k) => [30 + 15 * Math.cos(k * Math.PI / 36), 22 + 15 * Math.sin(k * Math.PI / 36)]) }];
  const r = await cam.buildRouterJob({ polys: disc }, O, device, { name: 'disc' });
  checkProgram(r.gcode, O);
  const pts = r.chains.flatMap(c => c.pts);
  const zs = new Set(pts.map(p => +p[2].toFixed(3)));
  assert.ok(zs.has(-6) && zs.has(-4.5), 'full depth and tab tops present: ' + [...zs]);
  for (const p of pts) { const d = Math.hypot(p[0] - 30, p[1] - 22); assert.ok(Math.abs(d - (15 + O.tool.dia / 2)) < 0.15, 'path is one radius outside'); }
  const atDepth = pts.filter(p => p[2] === -6).length, onTabs = pts.filter(p => Math.abs(p[2] + 4.5) < 1e-6).length;
  assert.ok(atDepth > 0 && onTabs > 0);
  // conventional milling with an M3 spindle: outside cuts go clockwise
  const loop = r.chains[0].pts.slice(0, 60);
  let a = 0; for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) a += (loop[j][0] - loop[i][0]) * (loop[j][1] + loop[i][1]);
  assert.ok(a < 0, 'clockwise outside cut');
});

test('materials give sensible feeds and depth per pass', () => {
  const s1 = cam.materialSettings('softwood', { type: 'flat', dia: 3.175 });
  const s2 = cam.materialSettings('hardwood', { type: 'flat', dia: 3.175 });
  const s3 = cam.materialSettings('softwood', { type: 'flat', dia: 1 });
  assert.ok(s1.feed > s2.feed && s1.passDepth > s2.passDepth);
  assert.ok(s3.passDepth < s1.passDepth && s3.feed < s1.feed);
  for (const m of Object.keys(cam.MATERIALS)) { const s = cam.materialSettings(m, { type: 'ball', dia: 3.175 }); assert.ok(s.rpm <= 12000 && s.passDepth >= 0.01 && s.plunge < s.feed); }
});

test('suggested speeds keep the chip load safe, and unsafe bits or settings are flagged', () => {
  const dev = { spindleMaxRpm: 12000, zRate: 600, cutFeedMax: 1500 };
  const preset = id => cam.TOOL_PRESETS.find(t => t.id === id);
  for (const [key, m] of Object.entries(cam.MATERIALS)) {
    const bitId = m.needs === 'diamond' ? 'diamond' : m.needs === 'engrave' ? 'v30' : 'flat-3175';
    for (const id of [bitId, ...(m.needs ? [] : ['ball-3175', 'flat-2', 'flat-6', 'flat-3175-1'])]) {
      const tool = preset(id), s = cam.materialSettings(key, tool, dev);
      const O = { ...cam.defaultCam(), material: key, tool, op: m.engraveOnly ? 'outline' : 'relief', depth: m.maxDepth || 1, feed: s.feed, plunge: s.plunge, passDepth: s.passDepth, rpm: s.rpm };
      const bad = cam.checkCutting(O, dev).filter(c => c.level === 'warn' || c.level === 'danger');
      assert.deepEqual(bad, [], `${key} with ${id}: ${bad.map(b => b.msg).join(' ')}`);
      assert.ok(s.feed <= 1500 && s.rpm >= 7000 && s.rpm <= 12000 && s.plunge <= 600, `${key} ${id} within machine limits`);
    }
  }
  const base = { ...cam.defaultCam(), material: 'wood', tool: preset('flat-3175'), op: 'pocket', depth: 3 };
  const lvl = O => cam.checkCutting(O, dev).map(c => c.level);
  assert.ok(lvl({ ...base, feed: 200, rpm: 12000, passDepth: 1, plunge: 100 }).includes('danger'), 'rubbing (far too low chip load)');
  assert.ok(lvl({ ...base, feed: 3000, rpm: 7000, passDepth: 1, plunge: 300 }).includes('danger'), 'overload (far too high chip load)');
  assert.ok(lvl({ ...base, feed: 1200, rpm: 7300, passDepth: 4, plunge: 300 }).includes('danger'), 'far too deep a pass');
  // tile needs a diamond bit, steel a V-bit, and neither can be cut through
  assert.ok(lvl({ ...base, material: 'tile', feed: 80, rpm: 12000, passDepth: 0.05, plunge: 20, depth: 0.3 }).includes('danger'));
  assert.ok(lvl({ ...base, material: 'steel', feed: 80, rpm: 12000, passDepth: 0.05, plunge: 20, depth: 0.3 }).includes('danger'));
  assert.ok(lvl({ ...base, material: 'steel', tool: preset('v30'), op: 'outline', feed: 80, rpm: 12000, passDepth: 0.05, plunge: 20, depth: 2 }).includes('danger'), 'steel too deep');
  assert.equal(cam.bitSuits('tile', preset('diamond')), true);
  assert.equal(cam.bitSuits('tile', preset('flat-3175')), false);
  assert.equal(cam.bitSuits('wood', preset('diamond')), false);
});

test('G-code reader handles arcs, inches and relative moves', () => {
  const tp = parseToolpath('G21 G90\nG0 X10 Y0\nG2 X0 Y-10 I-10 J0 F100\nG3 X10 Y0 R10\nG20\nG91\nG1 X1 Z-0.1');
  const n = tp.n - 1;
  assert.ok(Math.abs(tp.x[n] - 35.4) < 1e-9 && Math.abs(tp.z[n] + 2.54) < 1e-9);
  for (let i = 2; i < n - 1; i++) assert.ok(Math.abs(Math.hypot(tp.x[i], tp.y[i]) - 10) < 1e-6, 'points lie on the arc');
  assert.equal(tp.bounds.minY, -10);
});

// ---------------------------------------------------------------- machine control
async function connect(simOpts = {}, dev = device) {
  const sim = new SimulatorTransport({ router: true, speed: 50, ...simOpts });
  const ctl = new Controller(() => dev);
  await ctl.connect(sim);
  await ctl.waitFor(() => ctl.statusSeq > 1, 2000);
  return { sim, ctl };
}
const settle = ctl => ctl.waitFor(() => ctl.state === 'Idle' && !ctl.inflight.length && !ctl.queue.length, 15000).then(() => new Promise(r => setTimeout(r, 400)));

test('zero, jog, go to zero and Z probe on the router', async () => {
  const { sim, ctl } = await connect({ probeAt: -30 });
  ctl.jog(50, 40, -10, 3000); await settle(ctl);
  ctl.zero('XY'); await settle(ctl);
  assert.ok(Math.abs(ctl.wpos.x) < 1e-6 && Math.abs(ctl.wpos.y) < 1e-6);
  const r = await ctl.probeZ({ plate: 15, maxTravel: 30, feed: 300, retract: 5 });
  assert.ok(r.ok, r.msg);
  await settle(ctl);
  assert.ok(Math.abs(ctl.wpos.z - 20) < 0.01, 'plate top is 15 mm above Z0, then lifted 5 mm: ' + ctl.wpos.z);
  ctl.jog(20, 10, 0, 3000); await settle(ctl);
  ctl.goToZero({ safeZ: 25 }); await settle(ctl);
  assert.ok(Math.abs(ctl.wpos.x) < 1e-3 && Math.abs(ctl.wpos.y) < 1e-3 && Math.abs(ctl.wpos.z - 25) < 1e-3);
  // probe that never touches → alarm, friendly notice, unlock restores absolute mode
  const notices = []; ctl.addEventListener('notice', e => notices.push(e.detail.msg));
  ctl.jog(0, 0, 200, 3000); await settle(ctl);
  sim.probeAt = -500;
  const bad = await ctl.probeZ({ plate: 15, maxTravel: 5, feed: 300 });
  assert.equal(bad.ok, false); assert.equal(bad.reason, 'no-contact'); assert.equal(ctl.state, 'Alarm'); assert.ok(notices.some(n => /never sensed the plate/.test(n)));
  await ctl.unlock(); await settle(ctl);
  assert.equal(sim.modal.abs, true, 'G90 restored after unlock');
  await ctl.disconnect();
});

test('Z probe works with real-board reports: 4+ axes, report after the ok, GRBL 0.9', async () => {
  for (const opts of [{ probeAxes: 4 }, { probeAxes: 6 }, { prbAfterOk: true }, { probeAxes: 4, prbAfterOk: true }, { version: '0.9j' }]) {
    const { ctl } = await connect({ probeAt: -30, ...opts });
    const r = await ctl.probeZ({ plate: 12.7, maxTravel: 40, feed: 600, retract: 5 });
    assert.ok(r.ok, JSON.stringify(opts) + ': ' + r.msg);
    await settle(ctl);
    assert.ok(Math.abs(ctl.wpos.z - 17.7) < 0.01, JSON.stringify(opts) + ' Z after probing: ' + ctl.wpos.z);
    assert.ok(Math.abs(r.contactZ + 30) < 0.01, 'contact at machine Z -30');
    await ctl.disconnect();
  }
});

test('Z probe explains why it failed: plate not wired, already touching', async () => {
  { // plate cable not in the PROBE socket: the bit reaches the plate but the controller never sees it
    const { ctl } = await connect({ probeAt: -10, probeWired: false });
    const r = await ctl.probeZ({ plate: 15, maxTravel: 20, feed: 900 });
    assert.equal(r.ok, false); assert.equal(r.reason, 'no-contact');
    assert.match(r.msg, /PROBE socket/);
    await ctl.disconnect();
  }
  { // clip resting on the plate (or $6 inverted): refuse before moving
    const { sim, ctl } = await connect({ probeAt: -10 });
    sim.touch = true; await ctl.waitFor(() => ctl.probeTouching(), 2000);
    const z0 = ctl.mpos.z;
    const r = await ctl.probeZ({ plate: 15, maxTravel: 20, feed: 900 });
    assert.equal(r.reason, 'already'); assert.match(r.msg, /\$6=1/);
    assert.equal(ctl.mpos.z, z0, 'nothing moved');
    sim.touch = false; await ctl.waitFor(() => !ctl.probeTouching(), 2000);
    // if the signal comes on just as probing starts, GRBL raises ALARM:4
    sim.touch = true;
    ctl.pins = '';
    const r2 = await ctl.probeZ({ plate: 15, maxTravel: 20, feed: 900 });
    assert.equal(r2.reason, 'already'); assert.equal(ctl.state, 'Alarm');
    await ctl.disconnect();
  }
});

test('homing: works when enabled, explains when the controller has it switched off', async () => {
  { const { ctl } = await connect({ homing: true });
    assert.equal(ctl.fw.homingEnabled, true);
    const r = await ctl.home(); assert.ok(r.ok); await settle(ctl);
    assert.deepEqual([ctl.mpos.x, ctl.mpos.y, ctl.mpos.z], [0, 0, 0]);
    await ctl.disconnect(); }
  { const { ctl } = await connect({ homing: false });
    const notices = []; ctl.addEventListener('notice', e => notices.push(e.detail.msg));
    const r = await ctl.home(); assert.equal(r.ok, false);
    assert.ok(notices.some(n => /Homing is switched off/.test(n)));
    await ctl.disconnect(); }
});

test('router job streams to completion; stop holds then resets without losing the work zero', async () => {
  const O = job({ op: 'pocket', depth: 2, passDepth: 1, tool: { type: 'flat', dia: 3.175 } });
  const r = await cam.buildRouterJob({ polys: [{ closed: true, pts: [[5, 5], [25, 5], [25, 20], [5, 20]] }] }, O, device, { name: 'p' });
  for (const version of ['1.1h', '0.9j']) {
    const { sim, ctl } = await connect({ version, speed: 200 });
    ctl.jog(100, 100, -20, 5000); await settle(ctl); ctl.zero('XYZ'); await settle(ctl);
    const wco = { ...sim.wco };
    const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail), { once: true }));
    ctl.startJob(r.gcode, { name: 'pocket' });
    const info = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 60000))]);
    assert.ok(!info.aborted && info.errors === 0, version + ' completed');
    await settle(ctl);
    assert.ok(Math.abs(ctl.wpos.x) < 1e-3 && Math.abs(ctl.wpos.z - cam.endLift(device, O.safeZ)) < 1e-3, 'lifts 6 mm, then returns to X0 Y0');
    assert.equal(sim.log.overflow, 0);
    // run again and stop mid-way
    sim.speed = 5;
    const stopped = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail), { once: true }));
    ctl.startJob(r.gcode, { name: 'pocket' });
    await new Promise(res => setTimeout(res, 1500));
    ctl.stopJob();
    const s = await stopped; assert.ok(s.aborted);
    await new Promise(res => setTimeout(res, 2500));
    assert.notEqual(ctl.state, 'Alarm', version + ': no alarm after a held stop');
    assert.deepEqual(sim.wco, wco, 'work zero kept');
    assert.equal(sim.modal.spindle, 0, 'spindle off after stop');
    await ctl.disconnect();
  }
});

test('a refused line: harmless defaults are skipped, anything else stops with the exact line and error', async () => {
  const O = job({ op: 'pocket', depth: 1, passDepth: 1, tool: { type: 'flat', dia: 3.175 } });
  const r = await cam.buildRouterJob({ polys: [{ closed: true, pts: [[5, 5], [15, 5], [15, 12], [5, 12]] }] }, O, device, { name: 'p' });
  const run = async (reject) => {
    const { ctl } = await connect({ speed: 300, reject });
    const logs = []; ctl.addEventListener('log', e => logs.push(e.detail?.text || e.detail?.msg || JSON.stringify(e.detail)));
    const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail), { once: true }));
    ctl.startJob(r.gcode, { name: 'p', stopOnError: true });
    const info = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 60000))]);
    await settle(ctl); await ctl.disconnect();
    return { info, logs };
  };
  { // firmware without G17/G94: the job still runs to the end
    const { info } = await run(/^G(17|94)$/);
    assert.ok(!info.aborted, 'completed: ' + info.reason);
  }
  { // firmware that refuses the dwell: stop, and say exactly what happened (not "Stopped by user")
    const { info } = await run(/^G4\s*P/);
    assert.ok(info.aborted);
    assert.doesNotMatch(info.reason, /by user/);
    assert.match(info.reason, /rejected line \d+ of \d+: G4 P/);
    assert.equal(info.error.line.startsWith('G4 P'), true);
    assert.match(info.error.error, /^error:20/);
  }
  { // the stop after a refused line holds the motion first: no 'reset while in motion' alarm, zero kept
    // the first cutting move is refused while the rapid to the start point is still moving
    const { sim, ctl } = await connect({ speed: 1, reject: /^G1(?!\d)/ });
    ctl.jog(100, 100, -10, 5000); await settle(ctl); ctl.zero('XYZ'); await settle(ctl);
    const wco = { ...sim.wco }, alarms = [];
    const emit = sim.emit.bind(sim); sim.emit = t => { if (/ALARM/.test(t)) alarms.push(t.trim()); return emit(t); };
    const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail), { once: true }));
    ctl.startJob(r.gcode, { name: 'p', stopOnError: true });
    try {
      await done; await new Promise(res => setTimeout(res, 2500));
      assert.deepEqual(alarms, [], 'not reset mid-move (ALARM:3 loses the position on a real machine)');
      assert.notEqual(ctl.state, 'Alarm', 'no alarm after an error stop');
      assert.deepEqual(sim.wco, wco, 'work zero kept');
    } finally { await ctl.disconnect(); }
  }
});

test('spindle modes: M3 S…, plain M3, or switched by hand; opened files are adapted', async () => {
  const O = job({ op: 'pocket', depth: 1, passDepth: 1, tool: { type: 'flat', dia: 3.175 } });
  const r = await cam.buildRouterJob({ polys: [{ closed: true, pts: [[5, 5], [15, 5], [15, 12], [5, 12]] }] }, O, device, { name: 'p' });
  const code = mode => cam.routerGcode(r.chains, O, { ...device, spindle: mode }).lines.filter(l => !l.startsWith('('));
  const sp = mode => code(mode).filter(l => /^(M[345]|G4)\b/.test(l));
  assert.match(sp('speed')[0], /^M3 S\d+$/); assert.equal(sp('speed').at(-1), 'M5');
  assert.deepEqual(sp('onoff').filter(l => l.startsWith('M')), ['M3', 'M5']);
  assert.deepEqual(code('sfirst').filter(l => /^(S\d|M[35]\b)/.test(l)).map(l => l.replace(/^S\d+$/, 'Sn')), ['Sn', 'M3', 'M5'], 'speed first, then M3');
  assert.equal(cam.adaptSpindle('G21\nM3 S675\nG1 X1\nM5\n', 'sfirst'), 'G21\nS675\nM3\nG1 X1\nM5\n');
  assert.deepEqual(sp('hand'), [], 'no spindle commands and no spin-up wait');
  assert.equal(code('speed').length - code('hand').length, 3, 'only M3, G4 and M5 differ');
  assert.equal(cam.spindleMode({}), 'speed', 'old saved settings keep M3 S…');
  // an opened .nc file
  const file = 'G21\nM3 S675 (spindle)\nG4 P2\nS500 M3\nG1 X10 F600 M3 S400\nM05\nM30\n';
  assert.equal(cam.adaptSpindle(file, 'speed'), file);
  assert.equal(cam.adaptSpindle(file, 'onoff'), 'G21\nM3 (spindle)\nG4 P2\nM3\nG1 X10 F600 M3\nM05\nM30\n');
  assert.equal(cam.adaptSpindle(file, 'hand'), 'G21\nG4 P2\nG1 X10 F600\nM30\n');
  assert.ok(cam.isSpindleLine('M3 S675') && cam.isSpindleLine('M3') && cam.isSpindleLine('S500 M3') && !cam.isSpindleLine('G1 X1 M3'));
  // a controller that refuses "M3 S…": the job stops on line 6 before any cut; plain M3 then runs to the end
  for (const [mode, reject] of [['onoff', /^M3\s*S/], ['hand', /^M[35](?!\d)/]]) {
    const { sim, ctl } = await connect({ speed: 300, reject });
    try {
      const run = async gcode => { const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail), { once: true })); ctl.startJob(gcode, { name: 'p', stopOnError: true }); return done; };
      const first = await run(r.gcode);
      assert.ok(first.aborted); assert.equal(first.error.n, 6); assert.match(first.error.line, /^M3 S\d+$/);
      await settle(ctl); if (ctl.state === 'Alarm') { ctl.unlock(); await settle(ctl); }
      const second = await run(cam.routerGcode(r.chains, O, { ...device, spindle: mode }).text);
      assert.ok(!second.aborted, mode + ': ' + second.reason);
      assert.equal(second.errors, 0);
    } finally { await ctl.disconnect(); }
  }
});

test('V-bits: the 60° engraving bit is 1.7 mm wide, and a cut deeper than its point is flagged', () => {
  const v60 = cam.TOOL_PRESETS.find(t => t.id === 'v60');
  assert.equal(v60.dia, 1.7); assert.equal(v60.angle, 60);
  assert.ok(Math.abs(cam.vbitConeDepth(v60) - 0.85 / Math.tan(Math.PI / 6)) < 1e-9, 'point is about 1.47 mm long');
  assert.equal(cam.vbitConeDepth({ type: 'flat', dia: 3.175 }), Infinity);
  const base = { ...cam.defaultCam(), op: 'outline', tool: { ...v60 }, material: 'wood', feed: 600, plunge: 150, rpm: 10000, passDepth: 0.5 };
  const msgs = d => cam.checkCutting({ ...base, depth: d }, device).map(c => c.msg).join(' ');
  assert.doesNotMatch(msgs(1), /point is only/);
  assert.match(msgs(2), /point is only 1\.47 mm long.*1\.47 mm or less/);
});

test('multiple passes: equal step-downs, automatic or a chosen number of passes', () => {
  assert.deepEqual(cam.passPlan({ depth: 3, passDepth: 1.11 }), { passes: 3, each: 1 });
  assert.deepEqual(cam.passPlan({ depth: 3, passDepth: 1.11, passMode: 'count', passes: 6 }), { passes: 6, each: 0.5 });
  for (const n of [1, 2, 3, 7, 12]) {
    const p = cam.passPlan({ depth: 2.5, passMode: 'count', passes: n });
    const lv = cam.depthLevels(2.5, p.each);
    assert.equal(lv.length, n, `${n} passes`);
    lv.forEach((z, k) => assert.ok(Math.abs(z + (k + 1) * 2.5 / n) < 1e-9));
  }
  // the G-code really steps down: a 4-pass profile cut reaches -1.5, -3, -4.5 and -6
  const O = { ...cam.defaultCam(), op: 'outside', depth: 6, passDepth: 6 / 4, tabs: false, tool: { type: 'flat', dia: 3.175 } };
  const square = [{ closed: true, pts: [[0, 0], [30, 0], [30, 30], [0, 30]] }];
  const { chains } = cam.vectorToolpath(square, O);
  const zs = [...new Set(chains.flatMap(c => c.pts.map(p => +p[2].toFixed(3))).filter(z => z < 0))].sort((a, b) => b - a);
  assert.deepEqual(zs, [-1.5, -3, -4.5, -6]);
  const g = cam.routerGcode(chains, O, { sMax: 1000, spindleMaxRpm: 12000 }, { name: 't' }).text;
  assert.match(g, /\(4 passes, 1\.5 mm deep each\)/);
});

test('colour layers: each colour is cut to its own depth, shallowest first; the see-through background is never cut', async () => {
  const img = await import('../src/js/core/image.js');
  // 60 x 40 px picture: see-through background, a yellow block, a red block with a black square inside
  const w = 60, h = 40, rgba = new Uint8ClampedArray(w * h * 4);
  const paint = (x0, y0, x1, y1, c) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) rgba.set(c, (y * w + x) * 4); };
  paint(4, 8, 20, 32, [250, 230, 0, 255]); paint(28, 6, 56, 34, [220, 20, 30, 255]); paint(36, 14, 48, 26, [0, 0, 0, 255]);
  const L = img.colorLayers(rgba, w, h, 0);
  assert.deepEqual(L.colors.map(c => c.name), ['Background (see-through)', 'Yellow', 'Red', 'Black']);
  const depths = img.defaultLayerDepths(L, 3);
  assert.deepEqual(depths, [0, 1, 2, 3]);
  const opaque = rgba.map((v, i) => rgba[i - (i % 4) + 3] ? v : 255);   // see-through → white
  const Lw = img.colorLayers(opaque, w, h, 0);
  assert.deepEqual(Lw.colors.map(c => c.name), ['White', 'Yellow', 'Red', 'Black']);
  assert.deepEqual(img.defaultLayerDepths(Lw, 3), [0, 1, 2, 3], 'without see-through parts, the colour around the edge is left uncut');
  // 1 px = 1 mm; picture Y runs down, toolpath Y up
  const O = { ...cam.defaultCam(), op: 'layers', width: 60, height: 40, tool: { type: 'flat', dia: 1, flutes: 2 }, passDepth: 1, layerDepths: depths, safeZ: 5, minArea: 0 };
  const r = await cam.layersToolpath({ layers: L }, O);
  const inside = ([x, y], x0, y0, x1, y1) => x > x0 - 0.01 && x < x1 + 0.01 && 40 - y > y0 - 0.01 && 40 - y < y1 + 0.01;
  const cut = r.chains.flatMap(c => c.pts).filter(p => p[2] < -1e-6);
  assert.ok(cut.length > 50);
  assert.equal(Math.min(...cut.map(p => p[2])), -3, 'black reaches 3 mm and nothing goes deeper');
  for (const p of cut) {
    assert.ok(inside(p, 4, 8, 20, 32) || inside(p, 28, 6, 56, 34), `cut ${p} lies outside the coloured parts`);
    if (p[2] < -1 - 1e-6) assert.ok(inside(p, 28, 6, 56, 34), 'deeper than 1 mm only in red and black');
    if (p[2] < -2 - 1e-6) assert.ok(inside(p, 36, 14, 48, 26), 'deeper than 2 mm only in black');
  }
  assert.deepEqual([...new Set(cut.map(p => p[2]))].sort((a, b) => b - a), [-1, -2, -3]);
  // nothing to cut
  const none = await cam.layersToolpath({ layers: L }, { ...O, layerDepths: [0, 0, 0, 0] });
  assert.equal(none.chains.length, 0); assert.match(none.warnings[0], /nothing is cut/);
  // the header lists the layers
  const g = cam.routerGcode(r.chains, { ...O, depth: 3, layerList: L.colors.map((c, i) => ({ name: c.name, depth: depths[i] })) }, device, { name: 'layers' });
  assert.match(g.text, /\(Layer Red: 2 mm deep\)/); assert.match(g.text, /\(Layer Background - see-through: not cut\)/);
});

test('V-carve (following the shapes): lines become V-grooves exactly as wide as the line, wide areas get a flat floor, nothing outside is cut', async () => {
  const tool = { type: 'vbit', dia: 1.7, angle: 60, tip: 0, flutes: 2 };
  const rect = (x0, y0, x1, y1) => ({ closed: true, pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });
  const shapes = [rect(5, 5, 35, 6), rect(5, 10, 35, 10.4), rect(10, 14, 16, 20)];   // 1 mm line, 0.4 mm hairline, 6 mm square
  const O = job({ op: 'vcarve', depth: 1.47, passDepth: 1.47, tool, width: 40, height: 25, placeX: 0, placeY: 0, stockW: 40, stockH: 25, order: 'shapes' });
  const r = await cam.buildRouterJob({ polys: shapes }, O, device, { name: 'vc' });
  const tp = checkProgram(r.gcode, O);
  assert.ok(r.warnings.some(w => /wider than this V-bit reaches/.test(w)), 'the 6 mm square is wider than the bit reaches');
  assert.ok(tp.cutBounds.minZ >= -1.47 - 1e-6, 'never deeper than the V-bit cone');
  const sim = new StockSim({ x0: 0, y0: 0, x1: 40, y1: 25, top: 0, bottom: -5 }, tool, { maxCells: 1.6e6 });
  sim.run(tp, tp.n);
  const t30 = Math.tan(Math.PI / 6);
  assert.ok(Math.abs(sim.heightAt(20, 5.5) + 0.5 / t30) < 0.06, `1 mm line: ${sim.heightAt(20, 5.5)} deep in the middle`);
  assert.ok(Math.abs(sim.heightAt(20, 10.2) + 0.2 / t30) < 0.06, `hairline: ${sim.heightAt(20, 10.2)}`);
  assert.ok(Math.abs(sim.heightAt(13, 17) + 1.47) < 0.12, `square floor: ${sim.heightAt(13, 17)}`);
  const near = (x, y, m) => shapes.some(s => x > s.pts[0][0] - m && x < s.pts[2][0] + m && y > s.pts[0][1] - m && y < s.pts[2][1] + m);
  let inside = 0, cutInside = 0;
  for (let j = 0; j < sim.rows; j++) for (let i = 0; i < sim.cols; i++) {
    const x = i * sim.dx, y = j * sim.dy, h = sim.h[j * sim.cols + i];
    if (!near(x, y, 0.06)) assert.ok(h > -0.03, `cut outside the shapes at ${x.toFixed(2)},${y.toFixed(2)}: ${h}`);
    if (near(x, y, -0.08)) { inside++; if (h < -0.02) cutInside++; }
  }
  assert.ok(cutInside / inside > 0.99, `the grooves fill the lines: ${cutInside} of ${inside}`);
  // only V-bits can V-carve
  const flat = cam.vcarveToolpath(shapes, { ...O, tool: { type: 'flat', dia: 3.175 } });
  assert.equal(flat.chains.length, 0); assert.match(flat.warnings[0], /needs a V-bit/);
  assert.ok(cam.checkCutting({ ...O, tool: { type: 'flat', dia: 3.175, flutes: 2 } }, device).some(c => c.level === 'danger' && /needs a V-bit/.test(c.msg)));
});

test('300 dpi: pictures are traced and carved at 0.085 mm or finer, and Sharpen brings out edges', async () => {
  assert.ok(Math.abs(cam.DOT - 25.4 / 300) < 1e-12);
  // a 40 px disc picture 40 mm wide (25 dpi): the outline is traced smoothly, not as 1 mm pixel steps
  const w = 40, gray = new Float32Array(w * w).fill(1);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) if (Math.hypot(x + 0.5 - 20, y + 0.5 - 20) < 15) gray[y * w + x] = 0;
  const O = { ...cam.defaultCam(), op: 'pocket', width: 40, height: 40, smooth: 0 };
  const polys = cam.traceSource({ gray, w, h: w }, O);
  assert.equal(polys.length, 1);
  const rs = polys[0].pts.map(([x, y]) => Math.hypot(x - 20, y - 20));
  assert.ok(Math.max(...rs.map(r => Math.abs(r - 15))) < 0.5, 'within half a picture pixel of the circle');
  assert.ok(polys[0].pts.length > 100, 'a fine outline, not a few pixel corners');
  // 3D carving and photo engraving sample at 300 dpi even if a coarser resolution is asked for
  const S = await cam.reliefSurface({ gray, w, h: w }, { ...O, op: 'relief', depth: 2, resolution: 0.25, tool: { type: 'ball', dia: 1.588 } });
  assert.ok(S.dx <= cam.DOT + 1e-9 && S.dy <= cam.DOT + 1e-9, `relief grid ${S.dx}`);
  // Sharpen: the dark side of an edge gets darker and the light side lighter
  const edge = new Float32Array(100 * 10); for (let y = 0; y < 10; y++) for (let x = 0; x < 100; x++) edge[y * 100 + x] = x < 50 ? 0.3 : 0.7;
  const plain = cam.prepareGray({ gray: edge, w: 100, h: 10 }, 100, 10, { width: 10 });
  const sharp = cam.prepareGray({ gray: edge, w: 100, h: 10 }, 100, 10, { width: 10, sharpen: 60 });
  assert.ok(sharp[5 * 100 + 48] < plain[5 * 100 + 48] - 0.05 && sharp[5 * 100 + 51] > plain[5 * 100 + 51] + 0.05, 'edge contrast up');
  assert.ok(Math.abs(sharp[5 * 100 + 10] - plain[5 * 100 + 10]) < 1e-6, 'flat areas unchanged');
});

test('Check Z: finds how far Z zero has moved without changing it, and can set it again', async () => {
  for (const opts of [{}, { version: '0.9j' }]) {
    const { ctl } = await connect({ probeAt: -30, ...opts });
    ctl.jog(50, 40, -10, 3000); await settle(ctl);
    assert.ok((await ctl.probeZ({ plate: 15, maxTravel: 30, feed: 300, retract: 5 })).ok);
    await settle(ctl);
    const ok = await ctl.probeZ({ plate: 15, maxTravel: 30, feed: 300, retract: 5, checkOnly: true });
    await settle(ctl);
    assert.ok(ok.ok && Math.abs(ok.drift) < 0.01, `no drift yet: ${ok.drift}`);
    // the machine "loses" 0.3 mm: Z zero now sits 0.3 mm below the surface, so the bit would cut 0.3 mm too deep
    await ctl.sendLine(`G10 L20 P1 Z${(ctl.wpos.z + 0.3).toFixed(3)}`); await settle(ctl);
    const zBefore = ctl.wpos.z;
    const r = await ctl.probeZ({ plate: 15, maxTravel: 30, feed: 300, retract: 5, checkOnly: true });
    await settle(ctl);
    assert.ok(r.ok, r.msg);
    assert.ok(Math.abs(r.drift - 0.3) < 0.01, `drift 0.3 mm found: ${r.drift}`);
    assert.ok(Math.abs(ctl.wpos.z - zBefore) < 0.01, 'the check leaves Z zero as it was');
    ctl.jog(5, 0, 2, 3000); await settle(ctl);                     // moving after the check does not matter
    assert.ok(await ctl.rezeroFromCheck(r)); await settle(ctl);
    const again = await ctl.probeZ({ plate: 15, maxTravel: 30, feed: 300, retract: 5, checkOnly: true });
    assert.ok(Math.abs(again.drift) < 0.01, `set again: ${again.drift}`);
    await ctl.disconnect();
  }
});

test('gentle on Z: lifts at the lift speed to just above the material, never a fast Z move', async () => {
  const O = job({ op: 'outline', depth: 1, passDepth: 0.5, tool: { type: 'vbit', dia: 1.7, angle: 60, tip: 0 }, plunge: 150 });
  const dots = [0, 10, 20].map(x => ({ closed: true, pts: [[5 + x, 5], [8 + x, 5], [8 + x, 8], [5 + x, 8]] }));
  const r = await cam.buildRouterJob({ polys: dots }, O, { ...device, zLiftFeed: 250, hopZ: 2 }, { name: 'z' });
  const code = r.gcode.split('\n').filter(l => !l.startsWith('('));
  assert.ok(!code.some(l => /^G0\b.*Z/.test(l)), 'no rapid Z moves');
  const lifts = code.filter(l => /^G1 Z2(\.0+)?( F250)?$/.test(l));
  assert.equal(lifts.length, 2, 'two lifts between the three squares, to 2 mm');
  assert.ok(code.includes(`G1 Z${O.safeZ} F250`), 'the safe height at the start, at the lift speed');
  // finished: straight up 10 mm above the material before the spindle stops and the head moves
  const m5 = code.indexOf('M5'), lastZ = code.slice(0, m5).findLast(l => /^G1 Z/.test(l));
  assert.match(lastZ, /^G1 Z10(\.0+)?( F\d+)?$/, 'lifts to 10 mm at the end: ' + lastZ);
  assert.ok(!code.slice(code.indexOf(lastZ) + 1, m5).some(l => /^G[01] /.test(l)), 'no move between the lift and the spindle stop');
  assert.equal(cam.endLift({ endLift: 10 }, 5), 10); assert.equal(cam.endLift({}, 8), 10); assert.equal(cam.endLift({}, 12), 12); assert.equal(cam.endLift({ endLift: 6 }, 5), 6);
});

test('after a carve the head goes back to where it started, ready to run it again', async () => {
  const O = job({ op: 'pocket', depth: 1, passDepth: 1, tool: { type: 'flat', dia: 3.175 } });
  const r = await cam.buildRouterJob({ polys: [{ closed: true, pts: [[5, 5], [15, 5], [15, 12], [5, 12]] }] }, O, device, { name: 'p' });
  for (const version of ['1.1h', '0.9j']) {
    const { ctl } = await connect({ version, speed: 200 });
    ctl.jog(100, 100, -20, 5000); await settle(ctl); ctl.zero('XYZ'); await settle(ctl);
    ctl.jog(12, 7, 3, 3000); await settle(ctl);                     // the head waits off zero, 3 mm up
    const start = { ...ctl.wpos };
    for (let run = 0; run < 2; run++) {                              // carve, come back, carve again
      const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail), { once: true }));
      ctl.startJob(r.gcode, { name: 'pocket' });
      const info = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 60000))]);
      assert.ok(!info.aborted, version + ' completed');
      await settle(ctl);
      assert.ok(ctl.returnTo(start, { safeZ: O.safeZ, zFeed: 300 }));
      await settle(ctl);
      for (const a of 'xyz') assert.ok(Math.abs(ctl.wpos[a] - start[a]) < 1e-3, `${version} run ${run}: back at ${a} ${start[a]}, got ${ctl.wpos[a]}`);
    }
    // never lowered into the material, even if it started below the surface
    assert.ok(ctl.returnTo({ x: 0, y: 0, z: -2 }, { safeZ: 5 })); await settle(ctl);
    assert.ok(Math.abs(ctl.wpos.z) < 1e-3, 'stops at the top of the material');
    await ctl.disconnect();
  }
});

test('3D styles: normal carves the picture in, emboss and raised make it stand up; high resolution is 300 dpi', async () => {
  // 60 px picture, 30 mm wide: a black disc (radius 8 mm) and a grey patch (0.4) in one corner, on white
  const w = 60, gray = new Float32Array(w * w).fill(1);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    if (Math.hypot(x + 0.5 - 30, y + 0.5 - 30) < 16) gray[y * w + x] = 0;
    else if (x < 12 && y < 12) gray[y * w + x] = 0.4;
  }
  const src = { gray, w, h: w }, base = { op: 'relief', width: 30, height: 30, depth: 2, smooth: 0, sharpen: 0, tool: { type: 'ball', dia: 1.588 } };
  const at = (S, x, y) => S.T[Math.round(y / S.dy) * S.cols + Math.round(x / S.dx)];   // y counts from the front
  const expect = { normal: [-2, 0, -1.2], emboss: [0, -2, -0.8], raised: [0, -2, 0] };   // disc, background, grey patch
  for (const [style, [disc, back, grey]] of Object.entries(expect)) {
    const S = await cam.reliefSurface(src, job({ ...base, reliefStyle: style }));
    assert.ok(Math.abs(at(S, 15, 15) - disc) < 0.05, `${style}: disc at ${disc}, got ${at(S, 15, 15)}`);
    assert.ok(Math.abs(at(S, 28, 15) - back) < 0.05, `${style}: background at ${back}, got ${at(S, 28, 15)}`);
    assert.ok(Math.abs(at(S, 3, 27) - grey) < 0.05, `${style}: grey patch at ${grey}, got ${at(S, 3, 27)}`);
  }
  // older saved setting "dark areas are deepest" off still means emboss
  assert.equal(cam.reliefStyle({ darkIsDeep: false }), 'emboss');
  assert.equal(cam.reliefStyle({}), 'normal');
  // raised with a flat bit: the top of the disc is never cut, the background floor is flat at the depth
  const R = job({ ...base, reliefStyle: 'raised', tool: { type: 'flat', dia: 3.175 }, passDepth: 1 });
  const rr = await cam.buildRouterJob(src, R, device, { name: 'raised' });
  checkProgram(rr.gcode, R);
  for (const c of rr.chains) for (const p of c.pts) {
    const d = Math.hypot(p[0] - 15, p[1] - 15);   // toolpaths are in design coordinates: the bit centre stays a bit radius off the disc
    if (d < 8 + 1.5875 - 0.4) assert.ok(p[2] >= -0.03, `raised: cut into the top of the disc at r=${d.toFixed(2)}: ${p[2]}`);
    assert.ok(p[2] >= -2 - 1e-6, 'never deeper than the depth');
  }
  // high resolution: finishing lines no more than 0.085 mm (300 dpi) apart
  const H = job({ ...base, hires: true, tool: { type: 'vbit', dia: 1.7, angle: 60, tip: 0 }, depth: 1.4, passDepth: 1.5 });
  const hr = await cam.buildRouterJob(src, H, device, { name: 'hires' });
  checkProgram(hr.gcode, H);
  const ys = [...new Set(hr.chains.filter(c => c.finishing).flatMap(c => c.pts.filter(p => p[2] < -0.05 && Math.abs(p[1] - 15) < 7).map(p => +p[1].toFixed(4))))].sort((a, b) => a - b);   // the lines that cross the disc
  let gap = 0; for (let i = 1; i < ys.length; i++) if (ys[i] - ys[i - 1] < 2) gap = Math.max(gap, ys[i] - ys[i - 1]);
  assert.ok(ys.length > 14 / cam.DOT - 5 && gap <= cam.DOT + 1e-4, `high resolution lines ${gap.toFixed(4)} mm apart (${ys.length} lines)`);
  const normal = await cam.buildRouterJob(src, job({ ...H, hires: false, tool: { type: 'ball', dia: 1.588 } }), device, { name: 'std' });
  assert.ok(hr.chains.filter(c => c.finishing).length > normal.chains.filter(c => c.finishing).length, 'more lines than standard');
  // a V-bit in a standard 3D cut: lines close enough that the ridges between them stay under 0.05 mm (not a share of the bit's width)
  const vs = await cam.buildRouterJob(src, job({ ...H, hires: false, stepover: 15 }), device, { name: 'vstd' });
  const vys = [...new Set(vs.chains.filter(c => c.finishing).flatMap(c => c.pts.filter(p => p[2] < -0.05 && Math.abs(p[1] - 15) < 7).map(p => +p[1].toFixed(4))))].sort((a, b) => a - b);
  let vgap = 0; for (let i = 1; i < vys.length; i++) if (vys[i] - vys[i - 1] < 2) vgap = Math.max(vgap, vys[i] - vys[i - 1]);
  assert.ok(vgap > 0 && (vgap / 2) / Math.tan(Math.PI / 6) <= cam.V_RIDGE + 0.03, `V-bit lines ${vgap.toFixed(3)} mm apart leave ridges of ${((vgap / 2) / Math.tan(Math.PI / 6)).toFixed(3)} mm`);
});

test('like a laser engraver: lines along X from the bottom, back and forth, following the highs and lows; outlines by the cut planner', async () => {
  const rect = (x0, y0, x1, y1) => ({ closed: true, pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });
  const lineChains = r => r.chains.filter(c => !c.edge && c.pts.some(p => p[2] < -0.01));
  // the cutting moves (below the surface) of a list of chains, as lines: [y, x of the first cut, x of the last cut]
  const cutLines = chains => {
    const out = [];
    for (const c of chains) for (const p of c.pts) {
      if (p[2] > -0.01) continue;
      const l = out.at(-1);
      if (l && Math.abs(l.y - p[1]) < 1e-6) l.x1 = p[0]; else out.push({ y: p[1], x0: p[0], x1: p[0] });
    }
    return out.filter(l => Math.abs(l.x1 - l.x0) > 0.5);
  };
  // the lines go up from the bottom (a new pass starts at the bottom again): the number of restarts
  const restarts = (lines, up = true) => lines.reduce((n, l, k) => n + (k && (up ? l.y < lines[k - 1].y - 1e-6 : l.y > lines[k - 1].y + 1e-6) ? 1 : 0), 0);
  // back and forth: each pass starts left to right, and every next line goes the other way
  const backAndForth = lines => lines.every((l, k) => (l.x1 > l.x0) === (k === 0 || l.y < lines[k - 1].y - 1e-6 ? true : !(lines[k - 1].x1 > lines[k - 1].x0)));
  // carve out: flat floors cut by the passes in lines, never outside the shape, then around the edge pass by pass
  const P = job({ op: 'pocket', depth: 3, passDepth: 1, tool: { type: 'flat', dia: 3.175 }, stepover: 40 });
  const pr = await cam.buildRouterJob({ polys: [rect(10, 10, 50, 35)] }, P, device, { name: 'sq' });
  const ptp = checkProgram(pr.gcode, P), R = 3.175 / 2;
  for (let i = 1; i < ptp.n; i++) if (ptp.kind[i] === 1 && ptp.z[i] < 0) {
    const x = ptp.x[i] - P.placeX, y = ptp.y[i] - P.placeY;
    assert.ok(x >= 10 + R - 0.01 && x <= 50 - R + 0.01 && y >= 10 + R - 0.01 && y <= 35 - R + 0.01, `bit centre outside the pocket ${x},${y}`);
  }
  const lc = lineChains(pr);
  assert.deepEqual([...new Set(lc.flatMap(c => c.pts.filter(p => p[2] < -0.01).map(p => +p[2].toFixed(3))))].sort((a, b) => b - a), [-1, -2, -3], 'one level per pass, the last at the depth');
  const first = lc[0].pts.find(p => p[2] < -0.01);
  assert.ok(first[0] < 10 + R + 0.3 && first[1] < 10 + R + 0.4 * 3.175 + 0.1, `starts at the bottom left of the pocket, within one line: ${first}`);
  const pl = cutLines(lc);
  assert.equal(restarts(pl), 2, 'three passes, each from the bottom up');
  assert.ok(pl.length > 20 && backAndForth(pl), 'back and forth: the first line left to right, the next right to left');
  const edge = pr.chains.filter(c => c.edge);
  // the edge steps down one pass at a time without lifting (one pass at the full depth dug the bit in)
  assert.deepEqual(edge.map(c => +c.pts[0][2].toFixed(3)), [-1, -2, -3], 'around the edge once per pass, down to the depth');
  assert.ok(edge.every((c, k) => c.pts.every(p => Math.abs(p[2] - c.pts[0][2]) < 1e-9) && (k === 0 || c.continue)), 'each round level, the next straight after it');
  assert.ok(Math.abs(Math.min(...edge[2].pts.map(p => p[0])) - (10 + R)) < 0.02, 'the edge pass is one radius in');
  // one direction when asked: every line left to right, the bit lifting between lines
  const ow = await cam.buildRouterJob({ polys: [rect(10, 10, 50, 35)] }, { ...P, lineDir: 'oneway' }, device, { name: 'sq' });
  assert.ok(cutLines(lineChains(ow)).every(l => l.x1 > l.x0), 'one direction: every line left to right');
  const lifts = r => lineChains(r).filter(c => !c.continue).length;
  assert.ok(lifts(pr) < lifts(ow) / 4, `back and forth keeps the bit down from line to line (${lifts(pr)} lifts, against ${lifts(ow)} one way)`);
  // starting at the top when asked
  const tp = cutLines(lineChains(await cam.buildRouterJob({ polys: [rect(10, 10, 50, 35)] }, { ...P, scanStart: 'top', lineDir: 'oneway' }, device, { name: 'sq' })));
  assert.ok(tp[0].y > 35 - R - 0.3 && tp[0].x0 < 10 + R + 0.3 && restarts(tp, false) === 2, 'starting at the top left, working down');
  // V-carve in lines: grooves as wide and deep as the V-bit allows, nothing cut outside the shapes
  const tool = { type: 'vbit', dia: 1.7, angle: 60, tip: 0, flutes: 2 };
  const V = job({ op: 'vcarve', depth: 1.47, passDepth: 1.47, tool, width: 40, height: 25, placeX: 0, placeY: 0, stockW: 40, stockH: 25, stepover: 5 });
  const shapes = [rect(5, 5, 35, 6), rect(5, 10, 35, 10.4), rect(10, 14, 16, 20)];
  const vr = await cam.buildRouterJob({ polys: shapes }, V, device, { name: 'vc' });
  checkProgram(vr.gcode, V);
  const pts = vr.chains.flatMap(c => c.pts);
  const deepest = (y0, y1, x0 = 0, x1 = 40) => Math.min(...pts.filter(p => p[1] >= y0 && p[1] <= y1 && p[0] >= x0 && p[0] <= x1).map(p => p[2]));
  assert.ok(Math.abs(deepest(5, 6, 5, 35) + 0.866) < 0.06, `1 mm line → 0.87 mm deep, got ${deepest(5, 6, 5, 35)}`);
  assert.ok(Math.abs(deepest(10, 10.4, 5, 35) + 0.346) < 0.08, `0.4 mm hairline → 0.35 mm deep, got ${deepest(10, 10.4, 5, 35)}`);
  assert.ok(Math.abs(deepest(15, 19, 10, 16) + 1.47) < 0.02, `square floor at the depth, got ${deepest(15, 19, 10, 16)}`);
  const t30 = Math.tan(Math.PI / 6);
  for (const p of pts) if (p[2] < -0.03) {
    const inShape = shapes.some(sh => { const [a, b] = [sh.pts[0], sh.pts[2]]; const r = -p[2] * t30 - 0.03; return p[0] >= a[0] + r && p[0] <= b[0] - r && p[1] >= a[1] + r && p[1] <= b[1] - r; });
    assert.ok(inShape, `V-bit cuts outside a shape at ${p.map(v => v.toFixed(3))}`);
  }
  const vl = cutLines(lineChains(vr).filter(c => c.finishing));
  assert.ok(vl.length > 10 && restarts(vl) === 0, 'V-carve lines go from the bottom up');
  assert.ok(typeof vr.interval === 'number' && Math.abs(vr.interval - 0.085) < 0.03, `line interval reported: ${vr.interval}`);
  // outlines and cut-outs, like a laser cut planner: inner shapes first, then the nearest shape; or left to right
  const disc = (cx, cy, r = 4) => ({ closed: true, pts: Array.from({ length: 36 }, (_, k) => [cx + r * Math.cos(k * Math.PI / 18), cy + r * Math.sin(k * Math.PI / 18)]) });
  const L = job({ op: 'outline', depth: 0.5, passDepth: 0.5, tool });
  const three = [disc(45, 20), disc(10, 30), disc(28, 10)];
  const near = await cam.buildRouterJob({ polys: three }, L, device, { name: 'o' });
  assert.deepEqual(near.chains.map(c => Math.round(Math.hypot(c.pts[0][0] - 28, c.pts[0][1] - 10)) <= 4 ? 'b' : Math.round(Math.hypot(c.pts[0][0] - 45, c.pts[0][1] - 20)) <= 4 ? 'c' : 'a'), ['b', 'c', 'a'], 'shortest travel: the nearest shape next');
  const lr = await cam.buildRouterJob({ polys: three }, { ...L, cutOrder: 'ltr' }, device, { name: 'o' });
  assert.deepEqual(lr.chains.map(c => Math.round(c.pts[0][0])), [6, 24, 41], 'left to right, from each shape\'s leftmost point');
  const C = job({ op: 'outside', depth: 1, passDepth: 1, tool: { type: 'flat', dia: 2, flutes: 2 }, tabs: false });
  for (const cutOrder of ['planner', 'ltr']) {
    const ring = await cam.buildRouterJob({ polys: [disc(20, 20, 15), disc(10, 20, 3)] }, { ...C, cutOrder }, device, { name: 'ring' });
    const size = c => Math.max(...c.pts.map(p => p[0])) - Math.min(...c.pts.map(p => p[0]));
    assert.ok(ring.chains.length >= 2 && size(ring.chains[0]) < 10 && size(ring.chains.at(-1)) > 25, `${cutOrder}: the hole is cut before the outside`);
  }
  // photo engraving: the first line is the bottom of the picture, back and forth; or from the top, every line left to right
  const w = 40, gray = new Float32Array(w * w); for (let i = 0; i < gray.length; i++) gray[i] = (i % w) / w;
  const F = job({ op: 'photo', width: 20, height: 20, tool: { type: 'vbit', dia: 3.175, angle: 30, tip: 0.1 }, lineSpacing: 0.7 });
  const fr = await cam.buildRouterJob({ gray, w, h: w }, F, device, { name: 'ph' });
  checkProgram(fr.gcode, F);
  const fl = cutLines(fr.chains);
  assert.ok(fl.length > 20 && fl[0].y < 1 && restarts(fl) === 0 && backAndForth(fl), 'photo lines from the bottom, back and forth');
  const ft = cutLines((await cam.buildRouterJob({ gray, w, h: w }, { ...F, scanStart: 'top', lineDir: 'oneway' }, device, { name: 'ph' })).chains);
  assert.ok(ft[0].y > 19 && restarts(ft, false) === 0 && ft.every(l => l.x1 > l.x0), 'photo from the top, every line left to right');
  // 3D carving starts at the bottom too, and from the top when asked
  const disc2 = { gray: Float32Array.from({ length: 900 }, (_, i) => Math.hypot(i % 30 - 15, Math.floor(i / 30) - 15) < 10 ? 0.3 : 1), w: 30, h: 30 };
  const Z = job({ op: 'relief', width: 30, height: 30, depth: 1, passDepth: 2, tool: { type: 'ball', dia: 1.588 }, smooth: 0 });
  const zf = cutLines((await cam.buildRouterJob(disc2, Z, device, { name: 'r' })).chains.filter(c => c.finishing));
  assert.ok(zf.length > 10 && restarts(zf) === 0, '3D carving: bottom first, working up');
  const zt = cutLines((await cam.buildRouterJob(disc2, { ...Z, scanStart: 'top' }, device, { name: 'r' })).chains.filter(c => c.finishing));
  assert.ok(zt.length > 10 && restarts(zt, false) === 0 && zt[0].y > zf[0].y, '3D carving from the top when asked');
});

test('drawings: each colour is a layer with its own depth, filled, filled with an edge pass, or followed as a line', async () => {
  const rect = (x0, y0, x1, y1, li) => ({ closed: true, li, pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });
  const polys = [rect(10, 10, 40, 30, 0), rect(18, 15, 30, 25, 1), { closed: false, li: 2, pts: [[5, 40], [45, 40]] }];
  const layers = { vector: true, colors: [{ name: 'Red', rgb: [255, 0, 0], count: 1, closed: 1 }, { name: 'Blue', rgb: [0, 0, 255], count: 1, closed: 1 }, { name: 'Green', rgb: [0, 192, 0], count: 1, closed: 0 }] };
  const d = cam.vectorLayerDefaults(layers, 3);
  assert.deepEqual(d.modes, ['both', 'both', 'line'], 'closed shapes are filled with an edge pass, open lines followed');
  const tool = { type: 'flat', dia: 2, flutes: 2 };
  const O = job({ op: 'layers', width: 50, height: 45, layerDepths: [1, 2, 0.5], layerModes: ['both', 'fill', 'line'], passDepth: 1, tool, stepover: 40 });
  for (const order of ['ltr', 'shapes']) {
    const r = await cam.buildRouterJob({ polys, layers }, { ...O, order }, device, { name: 'd' });
    checkProgram(r.gcode, { ...O, depth: 2 });
    const cut = r.chains.flatMap(c => c.pts).filter(p => p[2] < -0.01);
    const deepest = (x0, y0, x1, y1) => Math.min(...cut.filter(p => p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1).map(p => p[2]));
    assert.ok(Math.abs(deepest(18, 16, 30, 24) + 2) < 1e-6, `${order}: blue filled 2 mm deep`);
    assert.ok(Math.abs(deepest(11, 11, 16, 29) + 1) < 1e-6, `${order}: red filled 1 mm deep around it`);
    for (const p of cut) {
      const onLine = Math.abs(p[1] - 40) < 1e-6 && Math.abs(p[2] + 0.5) < 1e-6;
      assert.ok(onLine || (p[0] >= 11 - 1e-6 && p[0] <= 39 + 1e-6 && p[1] >= 11 - 1e-6 && p[1] <= 29 + 1e-6), `${order}: cut outside the shapes at ${p}`);
    }
    const last = r.chains.at(-1);
    assert.ok(last.pts.every(p => Math.abs(p[1] - 40) < 1e-6) && Math.min(...last.pts.map(p => p[2])) === -0.5, `${order}: the green line is followed last, at 0.5 mm`);
    if (order === 'ltr') {
      const edges = r.chains.filter(c => c.edge);
      assert.equal(edges.length, 1, 'one edge pass: red only (blue is Fill)');
      assert.ok(edges[0].pts.every(p => Math.abs(p[2] + 1) < 1e-9), 'the edge pass is at red\'s depth');
    }
    assert.ok(/Layer Green: 0\.5 mm deep, line/.test(r.gcode) || !r.gcode.includes('Layer '), 'layer list in the G-code header');
  }
  // a colour set to 0 is not cut; a Fill on a colour with only lines is reported
  const r0 = await cam.buildRouterJob({ polys, layers }, { ...O, layerDepths: [0, 0, 0.5] }, device, { name: 'd' });
  assert.ok(r0.chains.flatMap(c => c.pts).every(p => p[2] > -0.01 || Math.abs(p[1] - 40) < 1e-6), 'only the green line is cut');
  const r1 = await cam.buildRouterJob({ polys, layers }, { ...O, layerModes: ['both', 'fill', 'fill'] }, device, { name: 'd' });
  assert.ok(r1.warnings.some(w => /Green has no closed shapes/.test(w)), 'a fill on lines only is reported');
});

test('cut-out layer: after the artwork the piece is cut out along a perimeter, with the same bit or a second program for another bit', async () => {
  const rect = (x0, y0, x1, y1) => ({ closed: true, pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });
  const art = [rect(10, 10, 50, 35)];
  const flat = cam.toolFromPreset('flat-3175'), R = 3.175 / 2;
  const cut = { ...cam.defaultCut(), on: true, shape: 'rect', margin: 5, tabs: true, tabCount: 4, tabWidth: 6, tabHeight: 1.5 };
  // same bit: one program, the cut-out at the end
  const P = job({ op: 'pocket', depth: 2, passDepth: 1, tool: flat, bit: 'flat-3175', thickness: 6, cut, stockW: 100, stockH: 75 });
  const r = await cam.buildRouterJob({ polys: art }, P, device, { name: 'sq' });
  checkProgram(r.gcode, P);
  assert.ok(r.cut && r.cut.same && !r.cutGcode, 'one program with the same bit');
  assert.ok(/Then layer 2: cut out the perimeter, 6\.3 mm deep/.test(r.gcode), 'the header says what layer 2 does');
  const cc = r.cut.chains, pts = cc.flatMap(c => c.pts);
  assert.ok(r.chains.slice(-cc.length).every((c, k) => c === cc[k]), 'the cut-out comes after the artwork');
  assert.ok(Math.abs(Math.min(...pts.map(p => p[2])) + 6.3) < 1e-9, 'through the material, 0.3 mm into the board below');
  assert.ok(Math.abs(Math.min(...pts.map(p => p[0])) - (-5 - R)) < 0.02 && Math.abs(Math.max(...pts.map(p => p[0])) - (65 + R)) < 0.02, 'outside the line, so the piece keeps its size');
  const last = pts.filter(p => p[2] < -6.2), atTab = pts.filter(p => Math.abs(p[2] + 4.8) < 1e-6);
  assert.ok(last.length > 0 && atTab.length >= 8, 'tabs stand 1.5 mm high at the bottom');
  assert.equal(new Set(pts.filter(p => p[2] < -0.01 && Math.abs(p[2] + 4.8) > 1e-6).map(p => p[2].toFixed(2))).size, r.cut.O.passCount, 'one level per pass');
  // another bit: two programs
  const v60 = cam.toolFromPreset('v60');
  const V = job({ op: 'vcarve', depth: 1, passDepth: 1, tool: v60, bit: 'v60', thickness: 6, cut: { ...cut, bit: 'flat-3175' }, stepover: 15 });
  const vr = await cam.buildRouterJob({ polys: art }, V, device, { name: 'sq' });
  assert.ok(vr.cut && !vr.cut.same && typeof vr.cutGcode === 'string', 'a second program for the second bit');
  checkProgram(vr.gcode, V); checkProgram(vr.cutGcode, vr.cut.O);
  assert.ok(!vr.chains.includes(vr.cut.chains[0]) && Math.min(...vr.chains.flatMap(c => c.pts).map(p => p[2])) > -1.01, 'layer 1 is only the artwork');
  assert.ok(/Layer 2 of 2: cut out the perimeter/.test(vr.cutGcode) && /Put in this bit: .*3\.175/.test(vr.cutGcode) && /Layer 1 of 2/.test(vr.gcode), 'each program says which layer and bit it is');
  const ms = cam.materialSettings(V.material, flat, device);
  assert.ok(vr.cutGcode.includes(`F${Math.round(ms.feed)}`), 'the cut-out runs at the speeds for its own bit');
  // the shapes: rounded rectangle, circle / oval, around the artwork
  const O2 = job({ width: 40, height: 20, cut: { ...cut, margin: 5 } });
  const box = ps => ps.flatMap(p => p.pts).reduce((a, p) => [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[2], p[0]), Math.max(a[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
  const rr = cam.perimeterPolys({ ...O2, cut: { ...O2.cut, shape: 'round', radius: 6 } });
  assert.deepEqual(box(rr).map(v => Math.round(v * 100) / 100), [-5, -5, 45, 25], 'rounded rectangle: the design plus the margin');
  assert.ok(rr[0].pts.every(([x, y]) => !(x < -5 + 6 - 1e-6 && y < -5 + 6 - 1e-6) || Math.hypot(x - 1, y - 1) <= 6 + 1e-6), 'rounded corners');
  const el = cam.perimeterPolys({ ...O2, cut: { ...O2.cut, shape: 'ellipse' } })[0].pts;
  assert.ok(el.every(([x, y]) => Math.abs(((x - 20) / 25) ** 2 + ((y - 10) / 15) ** 2 - 1) < 1e-9), 'oval: the oval that fits the design, plus the margin');
  const disc = { closed: true, pts: Array.from({ length: 90 }, (_, k) => [20 + 8 * Math.cos(k * Math.PI / 45), 10 + 8 * Math.sin(k * Math.PI / 45)]) };
  const ol = cam.perimeterPolys({ ...O2, cut: { ...O2.cut, shape: 'outline', margin: 3 } }, [disc]);
  assert.ok(ol.length === 1 && ol[0].pts.every(([x, y]) => Math.abs(Math.hypot(x - 20, y - 10) - 11) < 0.05), 'around the artwork: its outline, 3 mm out');
  // what to look out for
  const warn = async (over, polys = art) => (await cam.buildRouterJob({ polys }, { ...P, ...over, cut: { ...cut, ...over.cut } }, device, { name: 'w' })).warnings.join(' ');
  assert.match(await warn({ cut: { margin: 0, shape: 'ellipse' } }, [rect(0, 0, 60, 45)]), /runs through the carving/);
  assert.match(await warn({ placeX: 2, cut: { margin: 5 } }), /past the edge of the material/);
  assert.match(await warn({ tool: v60, bit: 'v60', op: 'outline', depth: 0.5, cut: {} }), /V-bit cannot cut straight down/);
  assert.doesNotMatch(await warn({ cut: {} }), /runs through the carving|past the edge/);
  // the layer list: the artwork switched off leaves only the cut-out, with its own bit, in one program
  const only = await cam.buildRouterJob({ polys: art }, { ...V, artOn: false }, device, { name: 'sq' });
  checkProgram(only.gcode, only.cut.O);
  assert.ok(!only.cutGcode && only.cut.only && only.chains.length === only.cut.chains.length, 'one program with only the cut-out');
  assert.ok(only.gcode.includes(`F${Math.round(ms.feed)}`) && /Layer 2 only/.test(only.gcode), 'at the cut-out bit\'s speeds');
  const none = await cam.buildRouterJob({ polys: art }, { ...V, artOn: false, cut: { ...cut, on: false } }, device, { name: 'sq' });
  assert.ok(!none.chains.length && none.warnings.some(w => /Every layer is switched off/.test(w)), 'both layers off: nothing to cut, and a warning');
});

test('preview: the material is carved with each layer\'s own bit', () => {
  const tp = parseToolpath('G21\nG90\nG0 X10 Y10\nG1 Z-1 F100\nG1 Z1\nG0 X30 Y10\nG1 Z-1\nG1 Z1\n');
  const at = [...tp.x].findIndex((x, i) => i > 0 && x === 30);
  const box = { x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -5 };
  const vbit = { type: 'vbit', dia: 6, angle: 60, tip: 0 }, flat = { type: 'flat', dia: 3 };
  const one = new StockSim(box, vbit, { maxCells: 200000 }); one.run(tp, tp.n);
  const two = new StockSim(box, vbit, { maxCells: 200000 }); two.setToolChanges([{ at, tool: flat }]); two.run(tp, tp.n);
  assert.ok(one.heightAt(31.2, 10) > -0.5 && Math.abs(two.heightAt(31.2, 10) + 1) < 0.05, 'the second hole is flat-bottomed, cut by the flat bit');
  assert.ok(Math.abs(one.heightAt(11.2, 10) - two.heightAt(11.2, 10)) < 1e-6, 'the first hole is cut by the V-bit in both');
  two.run(tp, 3); two.run(tp, tp.n);
  assert.ok(Math.abs(two.heightAt(31.2, 10) + 1) < 0.05 && two.tool === flat, 'running it again from the start changes the bit at the same place');
});

test('cut-out layer: your own shape from a drawing or a picture', async () => {
  const pip = (x, y, pts) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
  const box = ps => ps.flatMap(p => p.pts).reduce((a, p) => [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[2], p[0]), Math.max(a[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
  // a heart from a drawing
  const heart = Array.from({ length: 240 }, (_, k) => { const t = k / 240 * 2 * Math.PI; return [16 * Math.sin(t) ** 3, 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)]; });
  const F = cam.cutShapeFromPolys([{ closed: true, pts: heart }, { closed: true, pts: [[40, 40], [40.2, 40], [40.2, 40.2]] }], 'heart.svg');
  assert.equal(F.outer, 1, 'specks are dropped');
  assert.ok(Math.abs(F.aspect - 32 / 28.9) < 0.03 && F.rings[0].pts.every(([u, v]) => u >= -1e-9 && u <= 1 + 1e-9 && v >= -1e-9 && v <= 1 + 1e-9), 'outline in a unit box, with its proportions');
  const O = job({ width: 40, height: 30, cut: { ...cam.defaultCut(), on: true, shape: 'file', file: F, margin: 3 } });
  // big enough to hold the design and the margin, at the best spot in the heart
  const P = cam.perimeterPolys(O);
  for (const [x, y] of [[-3, -3], [43, -3], [43, 33], [-3, 33], [20, 15], [20, -3], [-3, 15]]) assert.ok(pip(x, y, P[0].pts), `the design and margin are inside the heart (${x}, ${y})`);
  const b = box(P), area = (b[2] - b[0]) * (b[3] - b[1]);
  const centred = (() => { const s0 = Math.max(46 / F.aspect, 36); let s = s0; const inside = s => [[-23, -18], [23, -18], [23, 18], [-23, 18]].every(([x, y]) => pip(x / (s * F.aspect) + 0.5, y / s + 0.5, F.rings[0].pts)); while (!inside(s)) s *= 1.01; return s * s * F.aspect; })();
  assert.ok(area < centred * 0.85, 'smaller than with the design in the middle of the heart\'s box');
  // stretched, set width, moved
  assert.deepEqual(box(cam.perimeterPolys({ ...O, cut: { ...O.cut, fit: 'stretch' } })).map(v => Math.round(v * 100) / 100), [-3, -3, 43, 33]);
  const sz = box(cam.perimeterPolys({ ...O, cut: { ...O.cut, fit: 'size', fileW: 80 } }));
  assert.ok(Math.abs(sz[2] - sz[0] - 80) < 1e-6 && Math.abs((sz[3] - sz[1]) - 80 / F.aspect) < 1e-6, 'set width, height in proportion');
  const mv = box(cam.perimeterPolys({ ...O, cut: { ...O.cut, fit: 'stretch', offX: 5, offY: -2 } }));
  assert.deepEqual(mv.map(v => Math.round(v * 100) / 100), [2, -5, 48, 31], 'moved right and towards you');
  // a picture: the solid part of a see-through PNG, with a hole that is cut only when asked
  const w = 120, h = 90, rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, inRect = x >= 10 && x < 110 && y >= 10 && y < 80, inHole = Math.hypot(x - 60, y - 45) < 12; rgba.set([255, 220, 0, inRect && !inHole ? 255 : 0], i); }
  const I = cam.cutShapeFromImage(rgba, w, h, 'plate.png');
  assert.ok(I.outer === 1 && I.holes === 1 && Math.abs(I.aspect - 100 / 70) < 0.02, 'a light-coloured shape on a see-through background');
  const plate = { ...O, op: 'outline', depth: 0.5, thickness: 6, stockW: 300, stockH: 300, placeX: 100, placeY: 100, cut: { ...O.cut, file: I, fit: 'size', fileW: 100 } };
  assert.equal(cam.perimeterPolys(plate).length, 1, 'only the outside edge');
  assert.equal(cam.perimeterPolys({ ...plate, cut: { ...plate.cut, holes: true } }).length, 2, 'and the hole when asked');
  // a dark shape on white, and a white shape on black, read the same way
  const dark = new Uint8ClampedArray(w * h * 4).fill(255), light = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, inside = Math.hypot((x - 60) / 50, (y - 45) / 35) < 1; dark.set(inside ? [20, 20, 20, 255] : [255, 255, 255, 255], i); light.set(inside ? [255, 255, 255, 255] : [0, 0, 0, 255], i); }
  const D = cam.cutShapeFromImage(dark, w, h), L = cam.cutShapeFromImage(light, w, h);
  assert.ok(D.outer === 1 && L.outer === 1 && Math.abs(D.aspect - 100 / 70) < 0.03 && Math.abs(L.aspect - D.aspect) < 0.03, 'an oval either way');
  assert.match(cam.cutShapeFromPolys([{ closed: false, pts: [[0, 0], [10, 0]] }]).error, /no closed outline/);
  assert.equal(cam.cutShapeFromPolys([{ closed: false, pts: [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0.02]] }]).outer, 1, 'lines that join up make an outline');
  // the job: the cut follows the heart, outside the line, after the artwork
  const r = await cam.buildRouterJob({ polys: [{ closed: true, pts: [[5, 5], [35, 5], [35, 25], [5, 25]] }] }, { ...O, op: 'outline', depth: 0.5, tool: cam.toolFromPreset('flat-3175'), bit: 'flat-3175', thickness: 6, stockW: 200, stockH: 200, placeX: 60, placeY: 60 }, device, { name: 'h' });
  checkProgram(r.gcode, r.cut.O);
  const deep = r.cut.chains.flatMap(c => c.pts).filter(p => p[2] < -6);
  assert.ok(deep.length > 50 && deep.every(([x, y]) => !pip(x, y, P[0].pts)), 'the bit runs outside the heart');
  assert.ok(!r.warnings.some(x => /runs through the carving|past the edge|choose the file/.test(x)), r.warnings.join(' '));
  // no file yet: a rectangle, and a note to choose one
  const nf = await cam.buildRouterJob({ polys: [{ closed: true, pts: [[5, 5], [35, 5], [35, 25], [5, 25]] }] }, { ...O, op: 'outline', depth: 0.5, stockW: 200, stockH: 200, placeX: 60, placeY: 60, cut: { ...O.cut, file: null } }, device, { name: 'h' });
  assert.ok(nf.warnings.some(x => /choose the file with your shape/.test(x)));
});

test('shaded 3D: colour gradients become 3D, darker standing up and lighter carved down', async () => {
  // white background; left: a pink disc lighter in the middle; right: one darker in the middle; black rings around them
  const w = 400, h = 200, rgba = new Uint8ClampedArray(w * h * 4);
  const pink = t => [255, Math.round(60 + 150 * t), Math.round(150 + 90 * t)];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let c = [255, 255, 255];
    for (const [cx, lightMiddle] of [[100, true], [300, false]]) { const d = Math.hypot(x - cx, y - 100) / 80; if (d < 1) c = pink(lightMiddle ? 1 - d : d); else if (d < 1.08) c = [10, 10, 10]; }
    rgba.set([...c, 255], (y * w + x) * 4);
  }
  const r = toShade(rgba, w, h);
  assert.ok(r.gradient && r.shaded > 0.5, 'found the colour gradients');
  const src = { kind: 'image', gray: toGray(rgba, w, h), w, h, lrgba: rgba, lw: w, lh: h };
  const O = job({ op: 'relief', reliefStyle: 'shaded', depth: 4, width: 80, height: 40, tool: { type: 'ball', dia: 1.5875 }, smooth: 0, sharpen: 0, resolution: 0.2 });
  const S = await cam.reliefSurface(src, O);
  const z = (x, y) => S.T[Math.round(y / S.dy) * S.cols + Math.round(x / S.dx)];   // design mm, Y up
  // the left disc: lighter in the middle, so the middle is carved down and it rises to the darker rim
  assert.ok(z(20, 20) < z(28, 20) && z(28, 20) < z(35, 20), `lighter middle dips down (${z(20, 20)}, ${z(28, 20)}, ${z(35, 20)})`);
  assert.ok(Math.abs(z(35.4, 20)) < 0.25, 'the darkest shading stands at the top');
  // the right disc: darker in the middle, so it rises to the middle
  assert.ok(z(60, 20) > z(68, 20) && z(68, 20) > z(75, 20), `darker middle stands up (${z(60, 20)}, ${z(68, 20)}, ${z(75, 20)})`);
  // each disc's shading uses the depth: its lightest part 70 % of the depth down, the background at the full depth
  assert.ok(Math.abs(z(20, 20) + 4 * 0.7) < 0.25 && Math.abs(z(1, 1) + 4) < 1e-6, `lightest ${z(20, 20)}, background ${z(1, 1)}`);
  // Normal on the same picture is the other way round (dark deep), so Shaded is its own style
  const N = await cam.reliefSurface(src, { ...O, reliefStyle: 'normal' });
  assert.ok(N.T[Math.round(20 / N.dy) * N.cols + Math.round(60 / N.dx)] < N.T[Math.round(20 / N.dy) * N.cols + Math.round(75 / N.dx)], 'normal: the dark middle is deeper');
  // a flat cartoon is not a gradient picture
  const flat = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const d = Math.hypot(x - 200, y - 100) / 80; flat.set(d < 1 ? [230, 20, 140, 255] : d < 1.08 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * w + x) * 4); }
  const f = toShade(flat, w, h);
  assert.ok(!f.gradient && f.shaded === 0);
  // and a see-through background is carved down like a white one
  const clear = rgba.slice(); for (let i = 0; i < w * h; i++) if (clear[i * 4] === 255 && clear[i * 4 + 1] === 255 && clear[i * 4 + 2] === 255) clear[i * 4 + 3] = 0;
  const c = toShade(clear, w, h);
  assert.ok(c.gradient && Math.abs(c.shade[5] - 1) < 1e-6 && Math.abs(c.shade[100 * w + 100] - r.shade[100 * w + 100]) < 1e-6);
  // the job: a safe program, nothing below the depth
  const job3 = await cam.buildRouterJob(src, O, device, { name: 'discs' });
  const tp = checkProgram(job3.gcode, O);
  assert.ok(tp.cutBounds.minZ >= -4 - 1e-6);
});

test('drawings made like pictures (many shaded pieces) are read as pictures; plain drawings by their shapes', async () => {
  const { svgLooksLikePicture } = await import('../src/js/core/svg.js');
  const piece = (i, c) => `<path class="st${i}" d="M${i} 0h2v2h-2z" fill="${c}"/>`;
  const shades = Array.from({ length: 300 }, (_, i) => piece(i, '#' + (40 + (i % 30) * 6).toString(16).repeat(3))).join('');
  assert.ok(svgLooksLikePicture(`<svg viewBox="0 0 10 10">${shades}</svg>`), 'a shaded illustration');
  assert.ok(svgLooksLikePicture(`<svg><defs><style>${Array.from({ length: 14 }, (_, i) => `.st${i}{fill:#${(i * 17).toString(16).padStart(2, '0')}2030}`).join('')}</style></defs></svg>`), 'many fill colours in a style sheet');
  assert.ok(svgLooksLikePicture(`<svg><radialGradient id="g"/>${Array.from({ length: 25 }, (_, i) => piece(i, '#000')).join('')}</svg>`), 'gradients');
  assert.ok(svgLooksLikePicture('<svg><image href="data:image/png;base64,AAAA"/></svg>'), 'a picture inside');
  assert.ok(!svgLooksLikePicture('<svg><rect width="10" height="10" fill="#ff0000"/><circle r="3" fill="#0000ff"/><path d="M0 0L5 5" stroke="#000"/></svg>'), 'a plain drawing');
  assert.ok(!svgLooksLikePicture(`<svg>${Array.from({ length: 400 }, (_, i) => `<path d="M${i} 0L${i} 9" stroke="#000" fill="none"/>`).join('')}</svg>`), 'many lines in one colour');
  // shaded 3D: a coloured background that runs round the border is the background, carved to the depth
  const w = 120, h = 90, rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set(Math.hypot(x - 60, y - 45) < 30 ? [255, 255, 255, 255] : [247, 148, 29, 255], (y * w + x) * 4);
  const r = toShade(rgba, w, h);
  assert.ok(Math.abs(r.shade[0] - 1) < 1e-6 && r.shade[45 * w + 60] < 0.9, 'orange background lowest, the white disc above it');
});

test('lift heights: 5 mm between cuts, 1 mm over short uncut stretches, 10 mm when finished; older saved heights move up', async () => {
  const { upgradeRouterDevice, defaultRouterDevice, mergeDefaults } = await import('../src/js/core/settings.js');
  const d0 = defaultRouterDevice();
  assert.equal(d0.hopZ, 5); assert.equal(d0.rideZ, 1); assert.equal(d0.endLift, 10);
  const old = { hopZ: 2.5, endLift: 6, zLiftFeed: 300 };
  const up = upgradeRouterDevice(mergeDefaults(defaultRouterDevice(), old), old);
  assert.deepEqual([up.hopZ, up.endLift, up.rideZ, up.lifts], [5, 10, 1, 2], 'old defaults move up');
  const mine = { hopZ: 3, endLift: 8 };
  const kept = upgradeRouterDevice(mergeDefaults(defaultRouterDevice(), mine), mine);
  assert.deepEqual([kept.hopZ, kept.endLift], [3, 8], 'heights someone chose stay');
  const again = { hopZ: 2.5, endLift: 6, lifts: 2 };
  const set = upgradeRouterDevice(mergeDefaults(defaultRouterDevice(), again), again);
  assert.deepEqual([set.hopZ, set.endLift], [2.5, 6], 'chosen after the upgrade: kept');
  // a picture with white gaps 2.4 mm wide between dark bars: the bit rides over them, rising at no more than 45° from
  // where it cut up to the clearance (or halfway across a narrow gap), never lower than 0.2 mm
  const w = 600, hgt = 300, gray = new Float32Array(w * hgt).fill(1);
  for (let y = 50; y < 250; y++) for (let x = 0; x < w; x++) if ((x % 64) < 40) gray[y * w + x] = 0;   // 4 mm bars, 2.4 mm gaps (0.1 mm a pixel)
  const src = { kind: 'image', gray, w, h: hgt, aspect: 2 };
  const O = { ...cam.defaultCam(), op: 'relief', width: 60, height: 30, depth: 1, passDepth: 2, tool: { type: 'ball', dia: 1.588 }, stockW: 100, stockH: 60, placeX: 10, placeY: 10, origin: 'material', order: 'ltr', artOn: true, cut: { ...cam.defaultCut(), on: false } };
  for (const [ride, top] of [[undefined, [0.95, 1]], [2, [1.2, 1.6]], [0.2, [0.2, 0.2]]]) {
    const r = await cam.buildRouterJob(src, O, { ...d0, rideZ: ride }, { name: 'ride' });
    const zs = r.chains.flatMap(c => c.pts.map(p => p[2])).filter(z => z > 0);
    const hi = Math.max(...zs), lo = Math.min(...zs);
    assert.ok(zs.length > 0 && hi >= top[0] - 1e-6 && hi <= top[1] + 1e-6 && lo >= Math.min(0.2, ride ?? 1) - 1e-6, `clearance ${ride ?? 'default'}: rides ${lo.toFixed(2)} to ${hi.toFixed(2)} mm over the gaps`);
  }
});

test('hand carved: V walls meeting in a crease down each stroke, fitted to the depth, never steeper than the V-bit, never deeper than its V', async () => {
  // the walls: the widest stroke reaches the depth, unless the bit needs wider walls
  const v60 = { type: 'vbit', dia: 1.7, angle: 60, tip: 0 }, v606 = { type: 'vbit', dia: 6, angle: 60, tip: 0 }, v90 = { type: 'vbit', dia: 6, angle: 90, tip: 0 };
  let w = cam.carvedWalls(5, 3, v606); assert.equal(w.limit, 'depth'); assert.ok(Math.abs(w.crease - 3) < 1e-9 && Math.abs(w.tan - 5 / 3) < 1e-9);
  w = cam.carvedWalls(2, 3, v90); assert.equal(w.limit, 'bit'); assert.ok(Math.abs(w.angle - 90) < 1e-6 && Math.abs(w.crease - 2) < 1e-9, 'walls no steeper than the 90° V');
  const cone = cam.vbitConeDepth(v60);
  w = cam.carvedWalls(2, 3, v60); assert.equal(w.limit, 'vlength');
  assert.ok(Math.abs(w.crease - cone) < 1e-9 && Math.abs(w.depth - cone) < 1e-9, `3 mm asked of a 1.7 mm V-bit: held to its ${cone.toFixed(2)} mm V (${w.crease.toFixed(2)})`);
  w = cam.carvedWalls(0.5, 3, v60); assert.equal(w.limit, 'bit'); assert.ok(w.crease < cone, 'a thin stroke: walls at the V, shallower still');
  w = cam.carvedWalls(2, 1, v60); assert.equal(w.limit, 'depth'); assert.ok(Math.abs(w.crease - 1) < 1e-9, 'a depth inside the V is used as it is');
  // a bar 4 mm wide and a square 10 mm wide, typed as shapes: walls rise from every edge to a crease down the middle
  const rect = (x0, y0, x1, y1) => ({ closed: true, pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });
  const O = job({ op: 'relief', reliefStyle: 'carved', width: 60, height: 30, depth: 3, passDepth: 1, tool: v606 });
  const src = { kind: 'vector', polys: [rect(5, 8, 45, 12), rect(48, 10, 58, 20)], aspect: 2 };
  const S = await cam.reliefSurface(src, O);
  const { cols, dx, dy, T } = S, at = (x, y) => T[Math.round(y / dy) * cols + Math.round(x / dx)], gx = x => Math.round(x / dx) * dx, gy = y => Math.round(y / dy) * dy;
  assert.equal(S.carved.limit, 'depth'); assert.ok(Math.abs(S.carved.width - 10) < 0.1, 'the widest stroke is the 10 mm square');
  const k = 1 / S.carved.tan;
  for (const [x, y] of [[25, 10], [25, 9], [25, 8.5], [20, 11.2], [6, 9], [53, 15], [50, 12]]) {
    const inSq = x >= 48, d = inSq ? Math.min(gx(x) - 48, 58 - gx(x), gy(y) - 10, 20 - gy(y)) : Math.min(gx(x) - 5, 45 - gx(x), gy(y) - 8, 12 - gy(y));
    assert.ok(Math.abs(at(x, y) + Math.min(3, d * k)) < 1e-3, `depth at (${x}, ${y}): ${at(x, y).toFixed(3)}, expected ${(-Math.min(3, d * k)).toFixed(3)}`);
  }
  assert.ok(at(30, 5) === 0 && at(46.5, 15) === 0, 'nothing cut outside the shapes');
  assert.ok(Math.abs(T.reduce((a, b) => Math.min(a, b), 0) + 3) < 0.01, 'the square reaches the depth, and nothing goes deeper');
  // the carving: never deeper than the depth
  const r = await cam.buildRouterJob(src, O, device, { name: 'carved' });
  checkProgram(r.gcode, O);
  assert.ok(r.carved && r.chains.length > 0);
  // the small V-bit with 3 mm asked: the carving and the G-code stop at the end of its V, and Beaver says so
  const deep = job({ ...O, tool: v60 });
  const Sd = await cam.reliefSurface(src, deep);
  assert.ok(Sd.T.reduce((a, b) => Math.min(a, b), 0) >= -cone - 1e-6, 'the surface stays within the V');
  const rd = await cam.buildRouterJob(src, deep, device, { name: 'carved-v60' });
  const gz = rd.gcode.split('\n').map(l => /^G[01].*Z(-?[\d.]+)/.exec(l)).filter(Boolean).map(m => +m[1]);
  assert.ok(gz.reduce((a, b) => Math.min(a, b), 0) >= -cone - 0.002, `G-code no deeper than the V: ${gz.reduce((a, b) => Math.min(a, b), 0)}`);
  assert.ok(cam.checkCutting(deep, device).some(c => /Hand carved stops at/.test(c.msg)), 'says the carving stops at the end of the V');
  assert.ok(cam.checkCutting({ ...deep, reliefStyle: 'normal' }, device).some(c => /point is only/.test(c.msg)), 'still warned in other styles');
  // a picture of the same shapes (black on white) gives the same carving, to within a grid cell
  const pw = 600, ph = 300, gray = new Float32Array(pw * ph).fill(1);
  for (let j = 0; j < ph; j++) for (let i = 0; i < pw; i++) { const x = (i + 0.5) / 10, y = 30 - (j + 0.5) / 10; if ((x > 5 && x < 45 && y > 8 && y < 12) || (x > 48 && x < 58 && y > 10 && y < 20)) gray[j * pw + i] = 0; }
  const P = await cam.reliefSurface({ kind: 'image', gray, w: pw, h: ph, aspect: 2 }, O);
  assert.ok(Math.abs(P.carved.width - 10) < 0.25 && Math.abs(P.T[Math.round(10 / P.dy) * P.cols + Math.round(25 / P.dx)] - at(25, 10)) < 0.15, 'a picture carves like the drawing');
});

test('lift between cuts: exactly as set, not held to the safe height', () => {
  const O = job({ op: 'outline', depth: 1, safeZ: 5, tool: cam.toolFromPreset('v60') });
  const chains = [{ pts: [[0, 0, -1], [10, 0, -1]] }, { pts: [[50, 50, -1], [60, 50, -1]] }];
  const lifts = d => cam.routerGcode(chains, O, { ...device, ...d }).text.split('\n').filter(l => /^G1 Z\d/.test(l) && +l.split('Z')[1].split(' ')[0] >= 2).map(l => +l.split('Z')[1].split(' ')[0]);
  assert.deepEqual(lifts({ hopZ: 5, endLift: 10 }), [5, 5, 10], '5 mm lifts, 10 mm at the end');
  assert.deepEqual(lifts({ hopZ: 12, endLift: 10 }), [12, 12, 12], '12 mm set: 12 mm lifts (it was held to the 5 mm safe height), and the end lift never lower');
  assert.deepEqual(lifts({ hopZ: 2, endLift: 10 }), [5, 2, 10], 'a low lift: the start still at the safe height');
});

test('streaming to GRBL: lines sent without spaces, errors show the line as written, waits for moves counted', async () => {
  const O = job({ op: 'pocket', depth: 1, passDepth: 1, tool: { type: 'flat', dia: 3.175 } });
  const r = await cam.buildRouterJob({ polys: [{ closed: true, pts: [[5, 5], [25, 5], [25, 20], [5, 20]] }] }, O, device, { name: 'p' });
  const { sim, ctl } = await connect({ speed: 20 });
  const got = []; const exec = sim.execLine.bind(sim); sim.execLine = l => { got.push(l); return exec(l); };
  ctl.jog(50, 50, -10, 5000); await settle(ctl); ctl.zero('XYZ'); await settle(ctl);
  got.length = 0;
  const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail), { once: true }));
  ctl.startJob(r.gcode, { name: 'p' });
  try {
    const info = await done;
    assert.ok(!info.aborted, 'finished');
    const moves = got.filter(l => /^G[01]/.test(l));
    assert.ok(moves.length > 10 && moves.every(l => !/\s/.test(l)), 'every line sent without spaces');
    assert.equal(sim.log.overflow, 0, "GRBL's buffer never overfilled");
    assert.ok(Number.isInteger(info.waits), 'waits counted');
    const cut = moves.filter(l => /Z-/.test(l));
    assert.ok(cut.length > 0 && cut.every(l => /^G1(X|Y|Z)/.test(l)), 'cutting moves arrive whole');
  } finally { await ctl.disconnect(); }
});

/** Simulate the wood under a flat end mill: the deepest the bit cuts into wood that is still there, over every move. */
function deepestBite(gcode, dia) {
  const C = 0.1, R = dia / 2, X0 = -5, Y0 = -5, W = Math.ceil(120 / C), H = Math.ceil(100 / C), top = new Float32Array(W * H);
  const disc = []; const n = Math.ceil(R / C);
  for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) if (Math.hypot(i * C, j * C) <= R) disc.push(j * W + i);
  let x = 0, y = 0, z = 5, worst = 0, where = '';
  for (const l of gcode.split('\n')) {
    if (!/^G[01]\b/.test(l)) continue;
    const g = k => { const m = new RegExp(k + '(-?[\\d.]+)').exec(l); return m ? +m[1] : null; };
    const X = g('X') ?? x, Y = g('Y') ?? y, Z = g('Z') ?? z;
    if (Math.min(z, Z) < 0) {
      const steps = Math.max(1, Math.ceil(Math.hypot(X - x, Y - y) / C));
      for (let k = 1; k <= steps; k++) {
        const u = k / steps, pz = z + (Z - z) * u; if (pz >= 0) continue;
        const c0 = Math.round((y + (Y - y) * u - Y0) / C) * W + Math.round((x + (X - x) * u - X0) / C);
        for (const d of disc) { const c = c0 + d; if (top[c] > pz) { if (top[c] - pz > worst) { worst = top[c] - pz; where = l; } top[c] = pz; } }
      }
    }
    x = X; y = Y; z = Z;
  }
  return { worst, where };
}

test('carve out never digs in: the edge steps down pass by pass, links between lines stay up', async () => {
  const tool = cam.toolFromPreset('flat-3175');
  const ring = (cx, cy, rx, ry, k, dir = 1) => ({ closed: true, pts: Array.from({ length: k }, (_, i) => { const a = dir * i / k * 2 * Math.PI; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; }) });
  // a band at an angle: the lines along X cross it, and the links between them go across the corners
  const band = { closed: true, pts: [[5, 2], [11, 2], [45, 38], [39, 38]] };
  for (const [name, polys] of [['rectangle', [{ closed: true, pts: [[0, 0], [50, 0], [50, 40], [0, 40]] }]], ['ring', [ring(25, 20, 23, 18, 90), ring(25, 20, 8, 6, 60, -1)]], ['band', [band]]]) {
    for (const order of ['ltr', 'shapes']) {
      const O = job({ op: 'pocket', depth: 3, passDepth: 1, tool, bit: 'flat-3175', width: 50, height: 40, order });
      const r = await cam.buildRouterJob({ polys }, O, device, { name });
      checkProgram(r.gcode, O);
      const b = deepestBite(r.gcode, tool.dia);
      assert.ok(b.worst <= 1.05, `${name}, ${order}: the bit cut ${b.worst.toFixed(2)} mm into the wood in one go (${b.where}); one pass is 1 mm`);
      const zs = [...r.gcode.matchAll(/Z(-?[\d.]+)/g)].map(m => +m[1]);
      assert.ok(Math.abs(Math.min(...zs) + 3) < 1e-6, `${name}, ${order}: carved to the depth set`);
    }
  }
  // colour layers of a picture: between the lines the deepest colour can be a sliver no level above has cut, and the
  // links between lines used to follow it straight down (3 mm in one go)
  const w = 240, h = 160, rgba = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const r = Math.hypot((i - 70) / 50, (j - 80) / 50);
    let v = r < 1 ? 0.35 + 0.65 * r * r : 1;
    if (Math.abs(Math.hypot(i - 170, j - 80) - 40) < 8) v = 0.1;
    if (i > 150 && i < 190 && j > 20 && j < 50) v = 0;
    v = Math.max(0, Math.min(1, v + 0.04 * Math.sin(i * 0.9) * Math.sin(j * 0.7)));
    rgba.set([v * 255, v * 255, v * 255, 255], (j * w + i) * 4);
  }
  const img = await import('../src/js/core/image.js');
  const layers = img.colorLayers(rgba, w, h, 3), depths = img.defaultLayerDepths(layers, 3);
  const L = job({ op: 'layers', layerCount: 3, layerDepths: depths, depth: Math.max(...depths), passDepth: 1, tool, bit: 'flat-3175', width: 60, height: 40 });
  const lr = await cam.buildRouterJob({ gray: new Float32Array(w * h).fill(1), w, h, layers }, L, device, { name: 'layers' });
  const lb = deepestBite(lr.gcode, tool.dia);
  assert.ok(lb.worst <= 1.05, `colour layers: the bit cut ${lb.worst.toFixed(2)} mm into the wood in one go (${lb.where}); one pass is 1 mm`);
});
