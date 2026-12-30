import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
{ const mod = { exports: {} }; new Function('module', 'exports', readFileSync(new URL('../src/vendor/clipper.js', import.meta.url), 'utf8'))(mod, mod.exports); globalThis.ClipperLib = mod.exports; }

const { SimulatorTransport } = await import('../src/js/machine/simulator.js');
const { Controller } = await import('../src/js/machine/controller.js');
const { Doc } = await import('../src/js/core/doc.js');
const { makeShape } = await import('../src/js/core/shapes.js');
const { planJob } = await import('../src/js/core/planner.js');
const { generateGcode } = await import('../src/js/core/gcode.js');
const { defaultDevice, defaultPrefs } = await import('../src/js/core/settings.js');
const G = await import('../src/js/core/geom.js');

function sampleDoc() {
  const d = new Doc();
  const shapes = [];
  for (let i = 0; i < 6; i++) { const r = makeShape('rect', { w: 8, h: 5, layer: 0 }); r.m = G.translate(10 + i * 12, 300); shapes.push(r); }
  const c = makeShape('ellipse', { rx: 6, ry: 6, layer: 1 }); c.m = G.translate(40, 250); shapes.push(c);
  const t = makeShape('text', { text: 'C4', size: 8, layer: 2 }); t.m = G.translate(70, 240); shapes.push(t);
  d.change('add', () => d.add(shapes));
  d.layer(1).mode = 'fill'; d.layer(1).interval = 0.5;
  return d;
}

async function run(device, simOpts) {
  const sim = new SimulatorTransport({ speed: 400, ...simOpts });
  const ctl = new Controller(() => device);
  await ctl.connect(sim);
  const job = planJob(sampleDoc(), { device, prefs: { ...defaultPrefs(), startFrom: 'absolute' } });
  const { text } = generateGcode(job.ops, device);
  const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail)));
  ctl.startJob(text, { name: 'test' });
  const info = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('job timeout')), 30000))]);
  await ctl.disconnect();
  return { info, sim, ctl, text };
}

test('legacy dialect on a spindle-mode GRBL 1.1 controller never rapids with the laser lit', async () => {
  const device = defaultDevice();
  const { info, sim } = await run(device, { version: '1.1h', laserMode: false });
  assert.ok(!info.aborted, info.reason);
  assert.equal(info.errors, 0);
  assert.equal(sim.log.rapidsWhileLit, 0);
  assert.equal(sim.log.overflow, 0);
  assert.ok(sim.log.maxRx <= 128);
  assert.ok(sim.log.burns.length > 50);
});

test('legacy dialect works on GRBL 0.9 (old status format, no $J)', async () => {
  const device = { ...defaultDevice(), sMax: 255 };
  const { info, sim } = await run(device, { version: '0.9j' });
  assert.ok(!info.aborted, info.reason);
  assert.equal(info.errors, 0);
  assert.equal(sim.log.rapidsWhileLit, 0);
});

test('M4 dialect on a spindle-mode controller WOULD burn during rapids (why legacy exists)', async () => {
  const device = { ...defaultDevice(), dialect: 'grbl' };
  const { sim } = await run(device, { version: '1.1h', laserMode: false });
  assert.ok(sim.log.rapidsWhileLit > 0);
});

test('M4 dialect on a laser-mode controller is safe', async () => {
  const device = { ...defaultDevice(), dialect: 'grbl' };
  const { info, sim } = await run(device, { version: '1.1h', laserMode: true });
  assert.ok(!info.aborted);
  assert.equal(sim.log.rapidsWhileLit, 0);
});

test('firmware detection suggests settings', async () => {
  const sim = new SimulatorTransport({ version: '1.1h', laserMode: false, width: 420, height: 420 });
  const ctl = new Controller(() => defaultDevice());
  await ctl.connect(sim);
  assert.equal(ctl.fw.type, 'grbl');
  assert.equal(ctl.fw.version, '1.1h');
  const d = await ctl.detect();
  assert.equal(d.laserMode, false);
  assert.equal(d.dialect, 'legacy');
  assert.equal(d.sMax, 1000);
  assert.equal(d.width, 420);
  await ctl.disconnect();
});

test('status parsing (1.1 and 0.9), pause/resume and stop', async () => {
  const device = defaultDevice();
  const sim = new SimulatorTransport({ version: '1.1h', speed: 5 });
  const ctl = new Controller(() => device);
  await ctl.connect(sim);
  ctl.parseStatus('<Run|MPos:10.000,20.000,0.000|FS:500,300|WCO:1.000,2.000,0.000>');
  assert.deepEqual(ctl.wpos, { x: 9, y: 18, z: 0 });
  ctl.parseStatus('<Idle,MPos:5.000,6.000,0.000,WPos:1.000,2.000,0.000>');
  assert.equal(ctl.state, 'Idle'); assert.deepEqual(ctl.wpos, { x: 1, y: 2, z: 0 });
  const lines = ['G90', 'M3 S100'];
  for (let i = 0; i < 200; i++) lines.push(`G1 X${i % 2 ? 50 : 0} Y${i * 0.5} F3000`);
  lines.push('M5');
  ctl.startJob(lines.join('\n'));
  await new Promise(r => setTimeout(r, 300));
  ctl.pauseJob();
  await new Promise(r => setTimeout(r, 400));
  assert.equal(ctl.state, 'Hold');
  assert.equal(sim.spindleStop, true, 'laser switched off during hold');
  const ackedAtPause = ctl.jobInfo().acked;
  ctl.resumeJob();
  // the job carries on after resume (allow for the spindle starting again on a busy computer)
  for (let t = 0; t < 30 && ctl.jobInfo().acked <= ackedAtPause; t++) await new Promise(r => setTimeout(r, 100));
  assert.ok(ctl.jobInfo().acked > ackedAtPause);
  const done = new Promise(res => ctl.addEventListener('jobdone', e => res(e.detail)));
  ctl.stopJob();
  const info = await done;
  assert.equal(info.aborted, true);
  await new Promise(r => setTimeout(r, 900));
  assert.notEqual(ctl.state, 'Alarm'); // auto-unlocked after stop
  await ctl.disconnect();
});
