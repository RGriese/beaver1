import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// clipper.js is a classic browser script; evaluate it with a CommonJS-style module object
{ const mod = { exports: {} }; new Function('module', 'exports', readFileSync(new URL('../src/vendor/clipper.js', import.meta.url), 'utf8'))(mod, mod.exports); globalThis.ClipperLib = mod.exports; }

const G = await import('../src/js/core/geom.js');
const { parsePathD } = await import('../src/js/core/pathparse.js');
const { textPath } = await import('../src/js/core/text.js');
const { makeShape, worldPolys, shapeBox, hitTest } = await import('../src/js/core/shapes.js');
const { Doc } = await import('../src/js/core/doc.js');
const { scanFill } = await import('../src/js/core/fill.js');
const { orderPaths } = await import('../src/js/core/optimize.js');
const { planJob } = await import('../src/js/core/planner.js');
const { generateGcode, parseGcodeMoves, cleanGcodeLines } = await import('../src/js/core/gcode.js');
const { estimateOps } = await import('../src/js/core/estimate.js');
const { importDXF } = await import('../src/js/core/dxf.js');
const { dither, resample, adjust, toGray, toInk, looksLikeLineArt } = await import('../src/js/core/image.js');
const { traceMask } = await import('../src/js/core/trace.js');
const { offsetPolys, boolean } = await import('../src/js/core/clip.js');
const { defaultDevice, defaultPrefs, DEVICE_PRESETS } = await import('../src/js/core/settings.js');

const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e, `${a} ≈ ${b}`);

test('matrix multiply / invert round trip', () => {
  const m = G.mul(G.translate(10, 5), G.mul(G.rotate(30), G.scale(2, 3)));
  const [x, y] = G.apply(m, 3, 4);
  const [bx, by] = G.apply(G.inv(m), x, y);
  near(bx, 3); near(by, 4);
});

test('path parser handles relative, arcs with packed flags, quadratics, implicit lineto', () => {
  const p = parsePathD('m10 10 20 0 0 20z M0 0 a5 5 0 015 5 q5 0 5 5 t5 5 H0 V0');
  assert.equal(p.length, 2);
  assert.equal(p[0].closed, true);
  assert.deepEqual(p[0].cmds.map(c => [c.t, c.x, c.y]), [['M', 10, 10], ['L', 30, 10], ['L', 30, 30]]);
  const arcEnd = p[1].cmds[1];
  near(arcEnd.x, 5); near(arcEnd.y, 5);
  const polys = G.flattenPath(p, null, 0.01);
  assert.ok(polys[1].pts.length > 5);
});

test('ellipse flattening stays within tolerance of the true circle', () => {
  const polys = G.flattenPath(G.ellipsePath(10, 10), null, 0.01);
  for (const [x, y] of polys[0].pts) near(Math.hypot(x - 10, y - 10), 10, 0.03);
});

test('Hershey text produces glyph strokes with requested cap height', () => {
  const { path } = textPath({ text: 'H', font: 'Hershey Sans', size: 10 });
  const b = G.pathBox(path);
  near(b.maxY - b.minY, 10, 1e-6);
  near(b.minY, 0, 1e-6);
  const wide = G.pathBox(textPath({ text: 'HH', font: 'Hershey Sans', size: 10 }).path);
  assert.ok(wide.maxX - wide.minX > (b.maxX - b.minX) * 2);
  const centered = G.pathBox(textPath({ text: 'HELLO', font: 'Hershey Sans', size: 10, align: 'center' }).path);
  near((centered.minX + centered.maxX) / 2, 0, 0.6);
});

test('shape bbox and hit test respect transforms', () => {
  const r = makeShape('rect', { w: 20, h: 10 });
  r.m = G.mul(G.translate(100, 50), G.rotate(90));
  const b = shapeBox(r);
  near(b.minX, 90); near(b.maxX, 100); near(b.minY, 50); near(b.maxY, 70);
  assert.ok(hitTest(r, 100, 60, 0.5));
  assert.ok(!hitTest(r, 95, 60, 0.5));
  assert.ok(hitTest(r, 95, 60, 0.5, true));
});

test('doc undo/redo and layer sync', () => {
  const d = new Doc();
  d.change('add', () => d.add(makeShape('rect', { layer: 3 })));
  assert.deepEqual(d.layerOrder, [3]);
  d.change('add2', () => d.add(makeShape('ellipse', { layer: 1 })));
  assert.deepEqual(d.layerOrder, [3, 1]);
  d.undo();
  assert.equal(d.shapes.length, 1);
  assert.deepEqual(d.layerOrder, [3]);
  d.redo();
  assert.equal(d.shapes.length, 2);
  const proj = JSON.parse(JSON.stringify(d.toProject()));
  const d2 = new Doc(); d2.loadProject(proj, 'x');
  assert.equal(d2.shapes.length, 2);
});

test('scanline fill of a square with a hole (even-odd)', () => {
  const outer = { pts: [[0, 0], [10, 0], [10, 10], [0, 10]], closed: true };
  const hole = { pts: [[3, 3], [7, 3], [7, 7], [3, 7]], closed: true };
  const rows = scanFill([outer, hole], { interval: 1, angle: 0, bidir: true });
  assert.equal(rows.length, 10);
  const mid = rows[5];
  assert.equal(mid.length, 2); // split around the hole
  // bidirectional: row 0 goes +x, row 1 goes -x
  assert.ok(rows[0][0][2] > rows[0][0][0]);
  assert.ok(rows[1][0][2] < rows[1][0][0]);
  const angled = scanFill([outer], { interval: 1, angle: 45 });
  assert.ok(angled.length >= 13);
});

test('optimizer cuts inner shapes before the outer one and picks nearest start', () => {
  const outer = { pts: [[0, 0], [100, 0], [100, 100], [0, 100]], closed: true, id: 'outer' };
  const inner1 = { pts: [[10, 10], [20, 10], [20, 20], [10, 20]], closed: true, id: 'in1' };
  const inner2 = { pts: [[70, 70], [80, 70], [80, 80], [70, 80]], closed: true, id: 'in2' };
  const res = orderPaths([outer, inner2, inner1], [0, 0], { innerFirst: true, reduceTravel: true, bestStart: true });
  assert.deepEqual(res.map(r => r.id), ['in1', 'in2', 'outer']);
  assert.deepEqual(res[0].pts[0], [10, 10]);
});

function jobDoc() {
  const d = new Doc();
  const r = makeShape('rect', { w: 20, h: 10, layer: 0 });
  r.m = G.translate(10, 380);  // world Y-down; bed is 420 tall → machine Y = 420-390 .. 420-380
  d.change('add', () => d.add(r));
  return d;
}

test('legacy dialect: M5 before every rapid, M3 S before burns, absolute coords', () => {
  const d = jobDoc();
  const device = defaultDevice();
  const prefs = { ...defaultPrefs(), startFrom: 'absolute' };
  d.layer(0).power = 50; d.layer(0).speed = 600;
  const job = planJob(d, { device, prefs });
  const { lines } = generateGcode(job.ops, device, { name: 't' });
  const body = lines.filter(l => !l.startsWith(';'));
  const firstMove = body.findIndex(l => /^G0 X/.test(l));
  assert.ok(firstMove > 0);
  assert.equal(body[firstMove], 'G0 X10 Y30'); // nearest corner to the machine origin
  assert.equal(body[firstMove + 1], 'M3 S500');
  assert.ok(/^G1 X\d+ Y\d+/.test(body[firstMove + 2]));
  assert.ok(body[firstMove + 2].includes('F600'));
  // every G0 after the laser was turned on is preceded by M5
  let on = false;
  for (const l of body) {
    if (l.startsWith('M3')) on = true;
    if (l === 'M5') on = false;
    if (/^G0 /.test(l)) assert.equal(on, false, 'rapid with laser on: ' + l);
  }
  assert.ok(body.includes('M2'));
  const box = job.machineBox;
  near(box.minX, 10); near(box.maxX, 30); near(box.minY, 30); near(box.maxY, 40);
});

test('grbl M4 dialect and current-position origin (bottom-left anchor)', () => {
  const d = jobDoc();
  const device = { ...defaultDevice(), dialect: 'grbl' };
  const prefs = { ...defaultPrefs(), startFrom: 'current', jobOrigin: [0, 1] };
  const job = planJob(d, { device, prefs, currentPos: { x: 0, y: 0 } });
  const { lines } = generateGcode(job.ops, device);
  assert.ok(lines.includes('M4 S0'));
  assert.ok(!lines.some(l => l === 'M3 S800'));
  const box = job.machineBox;
  near(box.minX, 0); near(box.minY, 0); near(box.maxX, 20); near(box.maxY, 10);
  const segs = parseGcodeMoves(lines.join('\n'));
  assert.ok(segs.some(s => s.on));
});

test('fill + image + offset layers generate output', () => {
  const d = new Doc();
  const c = makeShape('ellipse', { rx: 10, ry: 10, layer: 1 });
  c.m = G.translate(50, 50);
  const img = makeShape('image', { asset: 'a1', w: 10, h: 10, pxW: 4, pxH: 4, layer: 2 });
  img.m = G.translate(100, 100);
  const sq = makeShape('rect', { w: 6, h: 6, layer: 3 });
  sq.m = G.translate(150, 50);
  d.change('add', () => d.add([c, img, sq]));
  d.layer(1).mode = 'fill'; d.layer(1).interval = 0.5;
  d.layer(2).mode = 'image'; d.layer(2).interval = 0.5; d.layer(2).dither = 'threshold';
  d.layer(3).mode = 'offset'; d.layer(3).interval = 1;
  const gray = new Float32Array(16).fill(1); gray[0] = 0; gray[5] = 0; gray[10] = 0; gray[15] = 0; // diagonal
  const job = planJob(d, { device: defaultDevice(), prefs: { ...defaultPrefs(), startFrom: 'absolute' }, getImage: () => ({ gray, w: 4, h: 4 }) });
  assert.deepEqual(job.warnings, []);
  const cutOps = job.ops.filter(o => o.k === 'cut' && o.p > 0);
  assert.ok(cutOps.length > 50);
  // image burns appear inside the image's machine area (x 100..110)
  const imgCuts = cutOps.filter(o => o.x >= 99 && o.x <= 111.5);
  assert.ok(imgCuts.length > 0);
  const est = estimateOps(job.ops, defaultDevice());
  assert.ok(est.seconds > 1 && est.cutLength > 0);
});

test('kerf offset grows closed shapes, tabs break loops', () => {
  const d = jobDoc();
  d.layer(0).kerf = 0.2;
  let job = planJob(d, { device: defaultDevice(), prefs: { ...defaultPrefs(), startFrom: 'absolute' } });
  near(job.machineBox.maxX - job.machineBox.minX, 20.2, 0.01);
  d.layer(0).kerf = 0; d.layer(0).tabs = true; d.layer(0).tabCount = 4; d.layer(0).tabSize = 1;
  job = planJob(d, { device: defaultDevice(), prefs: { ...defaultPrefs(), startFrom: 'absolute' } });
  assert.equal(job.ops.filter(o => o.k === 'move').length, 4);
});

test('estimator: slower with low acceleration, legacy syncs cost time', () => {
  const ops = [{ k: 'move', x: 0, y: 0 }];
  for (let i = 1; i <= 100; i++) ops.push({ k: 'cut', x: i, y: i % 2, p: 0.5, f: 3000 });
  const fast = estimateOps(ops, { accel: 3000, rapid: 3000, dialect: 'grbl' }).seconds;
  const slow = estimateOps(ops, { accel: 100, rapid: 3000, dialect: 'grbl' }).seconds;
  assert.ok(slow > fast);
});

test('DXF import: line, circle, lwpolyline with bulge, inches', () => {
  const dxf = ['0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', '1', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '1', '21', '0',
    '0', 'CIRCLE', '8', '0', '62', '1', '10', '2', '20', '2', '40', '0.5',
    '0', 'LWPOLYLINE', '8', '0', '90', '2', '70', '1', '10', '0', '20', '0', '42', '1', '10', '1', '20', '0',
    '0', 'ENDSEC', '0', 'EOF'].join('\n');
  const { shapes } = importDXF(dxf);
  assert.equal(shapes.length, 3);
  const line = worldPolys(shapes[0]);
  near(line[0].pts[1][0], 25.4);
  const circ = shapeBox(shapes[1]);
  near(circ.maxX - circ.minX, 25.4, 0.05);
  assert.equal(shapes[1].layer, 2); // red → palette red
  const semi = shapeBox(shapes[2]);
  near(semi.maxX - semi.minX, 25.4, 0.05);
});

test('dithering produces binary output with correct average density', () => {
  const n = 64, g = new Float32Array(n * n).fill(0.25);
  for (const mode of ['floyd', 'atkinson', 'jarvis', 'stucki', 'sierra', 'ordered', 'halftone']) {
    const b = dither(g, n, n, mode);
    const avg = b.reduce((a, v) => a + v, 0) / b.length;
    assert.ok(b.every(v => v === 0 || v === 1), mode);
    assert.ok(Math.abs(avg - 0.75) < 0.08, `${mode} density ${avg}`);
  }
  const r = resample(Float32Array.from([0, 1, 1, 0]), 2, 2, 1, 1);
  near(r[0], 0.5);
  const a = adjust(Float32Array.from([0.5]), 1, 1, { invert: true });
  near(a[0], 0.5);
});

test('trace: a filled square with a hole yields two loops', () => {
  const W = 20, H = 20, m = new Uint8Array(W * H);
  for (let y = 2; y < 18; y++) for (let x = 2; x < 18; x++) m[y * W + x] = 1;
  for (let y = 7; y < 13; y++) for (let x = 7; x < 13; x++) m[y * W + x] = 0;
  const loops = traceMask(m, W, H, { simplifyTol: 0.5 });
  assert.equal(loops.length, 2);
  const areas = loops.map(l => Math.abs(G.signedArea(l.pts))).sort((a, b) => a - b);
  near(areas[0], 36, 0.01); near(areas[1], 256, 0.01);
});

test('clipper offset and booleans', () => {
  const sq = { pts: [[0, 0], [10, 0], [10, 10], [0, 10]], closed: true };
  const grown = offsetPolys([sq], 1, 'miter');
  const b = G.boxOfPolys(grown);
  near(b.minX, -1, 0.01); near(b.maxX, 11, 0.01);
  const sq2 = { pts: [[5, 0], [15, 0], [15, 10], [5, 10]], closed: true };
  const u = boolean([sq], [sq2], 'union');
  near(Math.abs(G.signedArea(u[0].pts)), 150, 0.01);
  const i = boolean([sq], [sq2], 'intersection');
  near(Math.abs(G.signedArea(i[0].pts)), 50, 0.01);
});

test('G-code cleaner strips comments', () => {
  assert.deepEqual(cleanGcodeLines('G0 X1 ; hi\n(paren) g1 y2\n\n'), ['G0 X1', 'G1 Y2']);
});

test('all device presets are complete', () => {
  const laserKeys = Object.keys(DEVICE_PRESETS['atomstack-c4pro']);
  const routerKeys = Object.keys(DEVICE_PRESETS['atomstack-c4pro-router']);
  for (const p of Object.values(DEVICE_PRESETS)) for (const k of (p.kind === 'router' ? routerKeys : laserKeys)) assert.ok(k in p, `${p.name} missing ${k}`);
  assert.equal(DEVICE_PRESETS['atomstack-c4pro'].width, 420);
  assert.equal(DEVICE_PRESETS['atomstack-c4pro-router'].spindleMaxRpm, 12000);
});

test('cartoons and logos: black ink reads as dark, bright colours as light; photos are not mistaken for cartoons', () => {
  const px = (...c) => Uint8ClampedArray.from(c.flat());
  const magenta = [224, 0, 122, 255], black = [0, 0, 0, 255], white = [255, 255, 255, 255], yellow = [250, 230, 0, 255];
  const g = toGray(px(magenta, black, white, yellow), 4, 1), ink = toInk(px(magenta, black, white, yellow), 4, 1);
  assert.ok(g[0] < 0.4, 'by brightness, magenta is dark');
  assert.ok(ink[0] > 0.8 && ink[1] < 0.05 && ink[2] === 1 && ink[3] > 0.9, 'by ink, only black is dark');
  // a cartoon: white background, black lines, flat magenta and yellow
  const cartoon = [], photo = [];
  for (let i = 0; i < 4000; i++) cartoon.push(i % 10 < 4 ? white : i % 10 < 6 ? black : i % 10 < 9 ? magenta : yellow);
  for (let i = 0; i < 4000; i++) { const t = (i * 7919) % 256; photo.push([t, (t * 3) % 200 + 20, (t * 5) % 180 + 30, 255]); }   // many in-between tones
  assert.equal(looksLikeLineArt(px(...cartoon)), true);
  assert.equal(looksLikeLineArt(px(...photo)), false);
  assert.equal(looksLikeLineArt(px(...cartoon.map(c => c === magenta || c === yellow ? [128, 128, 128, 255] : c))), false, 'black and grey only: brightness already works');
});
