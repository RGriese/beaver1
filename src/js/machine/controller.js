// Machine controller: talks GRBL (0.9 & 1.1) or Marlin over a transport, streams jobs with
// character-counting (GRBL) or send/acknowledge (Marlin / safe mode), tracks status.
import { cleanGcodeLines } from '../core/gcode.js';

const RT = { status: '?', hold: '!', resume: '~', reset: '\x18', jogCancel: '\x85', spindleStop: '\x9e' };
// GRBL 1.1 real-time override bytes
export const OVERRIDES = {
  feed100: '\x90', feedUp: '\x91', feedDown: '\x92', feedUp1: '\x93', feedDown1: '\x94',
  rapid100: '\x95', rapid50: '\x96', rapid25: '\x97',
  spindle100: '\x99', spindleUp: '\x9a', spindleDown: '\x9b',
};

export const GRBL_ERRORS = {
  1: 'G-code words consist of a letter and a value. Letter was not found.', 2: 'Numeric value format is not valid or missing an expected value.',
  3: 'Grbl \'$\' system command was not recognized or supported.', 4: 'Negative value received for an expected positive value.',
  5: 'Homing cycle is not enabled via settings.', 6: 'Minimum step pulse time must be greater than 3usec', 7: 'EEPROM read failed. Reset and restored to default values.',
  8: 'Grbl \'$\' command cannot be used unless Grbl is IDLE.', 9: 'G-code locked out during alarm or jog state', 10: 'Soft limits cannot be enabled without homing also enabled.',
  11: 'Max characters per line exceeded. Line was not processed and executed.', 12: 'Grbl \'$\' setting value exceeds the maximum step rate supported.',
  13: 'Safety door detected as opened and door state initiated.', 14: 'Build info or startup line exceeded EEPROM line length limit.', 15: 'Jog target exceeds machine travel.',
  16: 'Jog command with no \'=\' or contains prohibited g-code.', 17: 'Laser mode requires PWM output.', 20: 'Unsupported or invalid g-code command found in block.',
  21: 'More than one g-code command from same modal group found in block.', 22: 'Feed rate has not yet been set or is undefined.', 23: 'G-code command in block requires an integer value.',
  24: 'Two G-code commands that both require the use of the XYZ axis words were detected in the block.', 25: 'A G-code word was repeated in the block.',
  26: 'A G-code command implicitly or explicitly requires XYZ axis words in the block, but none were detected.', 27: 'N line number value is not within the valid range.',
  28: 'A G-code command was sent, but is missing some required P or L value words in the line.', 29: 'Grbl supports six work coordinate systems G54-G59.',
  30: 'The G53 G-code command requires either a G0 seek or G1 feed motion mode to be active.', 31: 'There are unused axis words in the block and G80 motion mode cancel is active.',
  32: 'A G2 or G3 arc was commanded but there are no XYZ axis words in the selected plane to trace the arc.', 33: 'The motion command has an invalid target.',
  34: 'Arc radius value is invalid.', 35: 'A G2 or G3 arc, traced with the radius definition, had a mathematical error.', 36: 'The G-code command has unused value words.',
  37: 'The G43.1 dynamic tool length offset command cannot apply an offset to an axis other than its configured axis.', 38: 'Tool number greater than max supported value.',
};
export const GRBL_ALARMS = {
  1: 'Hard limit triggered. Position likely lost — re-home.', 2: 'Soft limit: motion target exceeds machine travel.', 3: 'Reset while in motion. Position may be lost — re-home or check origin.',
  4: 'Probe fail: the probe signal was already on before the bit moved.', 5: 'Probe fail: the bit did not reach the plate within the search distance.', 6: 'Homing fail: reset during homing.', 7: 'Homing fail: door opened.', 8: 'Homing fail: could not clear limit switch.', 9: 'Homing fail: limit switch not found.',
};

export class Controller extends EventTarget {
  constructor(getDevice) {
    super();
    this.getDevice = getDevice;
    this.transport = null;
    this.resetState();
  }
  resetState() {
    this.connected = false; this.ready = false;
    this.state = 'Disconnected';
    this.mpos = { x: 0, y: 0, z: 0 }; this.wpos = { x: 0, y: 0, z: 0 }; this.wco = { x: 0, y: 0, z: 0 };
    this.feed = 0; this.spindle = 0; this.subState = ''; this.pins = ''; this.ov = null;
    this.fw = { type: 'unknown', version: '', laserMode: null, settings: {}, jog: false };
    this.rxbuf = '';
    this.queue = [];      // [{line, job, resolve, collect}]
    this.inflight = [];   // [{line, len, job, resolve, collect}]
    this.inflightChars = 0;
    this.job = null;
    clearInterval(this.statusTimer);
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  log(dir, text) { this.emit('log', { dir, text }); }

  // ------------------------------------------------------------ connection
  async connect(transport) {
    if (this.transport) await this.disconnect();
    this.resetState();
    this.transport = transport;
    transport.onData = s => this.onData(s);
    transport.onClose = reason => { if (this.transport === transport) this.handleClosed(reason); };
    this.state = 'Connecting'; this.emitStatus();
    await transport.open();
    this.connected = true;
    this.log('sys', `Connected: ${transport.name}`);
    this.emit('connection', { connected: true, name: transport.name });
    // wait for a banner; many boards reset on open
    await this.waitFor(() => this.fw.type !== 'unknown', 2500);
    if (this.fw.type === 'unknown') {
      try { await this.transport.write('\r\n'); } catch { /* ignore */ }
      await sleep(300);
      // probe for GRBL
      const r = await this.request('$I', 2000).catch(() => null);
      if (r && r.ok && r.lines.some(l => /VER|^\[\d\.\d/.test(l))) this.identifyFromVersionLines(r.lines);
      else if (r && r.ok) this.fw.type = 'grbl';
      else {
        const m = await this.request('M115', 2000).catch(() => null);
        if (m && m.lines.some(l => /FIRMWARE_NAME:Marlin|Marlin/i.test(l))) { this.fw.type = 'marlin'; this.fw.version = (m.lines.join(' ').match(/Marlin\s*([\w.]+)/i) || [])[1] || ''; }
      }
    } else if (this.fw.type === 'grbl') {
      const r = await this.request('$I', 2000).catch(() => null);
      if (r) this.identifyFromVersionLines(r.lines);
    }
    if (this.fw.type === 'unknown') { this.fw.type = 'grbl'; this.log('sys', 'No firmware banner received; assuming GRBL.'); }
    this.fw.jog = this.fw.type === 'grbl' && !/^0\./.test(this.fw.version);
    this.log('sys', `Firmware: ${this.fw.type.toUpperCase()} ${this.fw.version || ''}`.trim());
    if (this.fw.type === 'grbl') {
      // read settings quietly: homing enabled ($22), spindle range ($30), laser mode ($32), travel ($130-132)
      await this.request('$$', 4000, { silent: true }).catch(() => null);
      const st = this.fw.settings;
      if (st[22] !== undefined) this.fw.homingEnabled = st[22] === 1;
      if (st[32] !== undefined) this.fw.laserMode = st[32] === 1;
    }
    this.ready = true; // handshake finished: commands may be sent now
    this.startStatusPolling();
    this.emit('firmware', this.fw);
    this.emitStatus();
    const dev = this.getDevice();
    if (dev.homing && dev.homeOnConnect) this.home();
  }
  identifyFromVersionLines(lines) {
    for (const l of lines) {
      let m;
      if ((m = /\[VER:([\w.]+?)(?:\.\d{8})?:/.exec(l))) { this.fw.type = 'grbl'; this.fw.version = m[1]; }
      else if ((m = /^\[(\d\.\d\w?)\.\d{8}/.exec(l))) { this.fw.type = 'grbl'; this.fw.version = m[1]; }
      else if ((m = /\[OPT:[^,]*,(\d+),(\d+)/.exec(l))) { this.fw.blockBuffer = +m[1]; this.fw.rxBuffer = +m[2]; }
    }
  }
  async disconnect() {
    clearInterval(this.statusTimer);
    const t = this.transport;
    if (this.job) this.abortJob('Disconnected');
    this.transport = null;
    if (t) { try { await t.close(); } catch { /* ignore */ } }
    this.resetState();
    this.emit('connection', { connected: false });
    this.emitStatus();
  }
  handleClosed(reason) {
    this.log('sys', reason === 'lost' ? 'Connection lost.' : 'Disconnected.');
    if (this.job) this.abortJob('Connection lost');
    this.transport = null;
    this.resetState();
    this.emit('connection', { connected: false });
    this.emitStatus();
  }

  startStatusPolling() {
    clearInterval(this.statusTimer);
    const iv = Math.max(100, +this.getDevice().statusInterval || 250);
    this.statusTimer = setInterval(() => {
      if (!this.transport) return;
      if (this.fw.type === 'grbl') this.transport.write(RT.status);
      else if (this.fw.type === 'marlin' && !this.job && !this.inflight.length && !this.queue.length) this.sendLine('M114', { silent: true });
    }, iv);
  }

  // ------------------------------------------------------------ receiving
  onData(chunk) {
    this.rxbuf += chunk;
    let i;
    while ((i = this.rxbuf.search(/\r?\n/)) >= 0) {
      const line = this.rxbuf.slice(0, i).trim();
      this.rxbuf = this.rxbuf.slice(this.rxbuf[i] === '\r' ? i + 2 : i + 1);
      if (line) this.handleLine(line);
    }
    // GRBL status reports sometimes arrive without newline before next data; handle a dangling one
    if (this.rxbuf.startsWith('<') && this.rxbuf.includes('>')) {
      const j = this.rxbuf.indexOf('>');
      this.handleLine(this.rxbuf.slice(0, j + 1)); this.rxbuf = this.rxbuf.slice(j + 1);
    }
  }

  handleLine(line) {
    if (line.startsWith('<') && line.endsWith('>')) { this.parseStatus(line); return; }
    if (line === 'ok') { this.ack(true); return; }
    let m;
    if ((m = /^error:?\s*(.*)$/i.exec(line))) {
      const code = parseInt(m[1], 10);
      const msg = isFinite(code) ? `error:${code} — ${GRBL_ERRORS[code] || 'Unknown error'}` : line;
      this.log('err', msg);
      this.ack(false, msg);
      return;
    }
    if ((m = /^ALARM:?\s*(.*)$/i.exec(line))) {
      const code = parseInt(m[1], 10);
      this.state = 'Alarm';
      this.alarmSeen = isFinite(code) ? code : /probe/i.test(m[1]) ? 5 : -1;
      const msg = `ALARM ${m[1]}${GRBL_ALARMS[code] ? ' — ' + GRBL_ALARMS[code] : ''}`;
      this.log('err', msg);
      this.emit('alarm', { code, msg });
      if (this.job) this.abortJob('Alarm');
      this.emitStatus();
      return;
    }
    if ((m = /^Grbl\s+(\S+)/i.exec(line))) {
      const wasType = this.fw.type;
      this.fw.type = 'grbl'; this.fw.version = m[1].replace(/[^\w.]/g, '');
      this.log('in', line);
      // a reset clears GRBL's buffers
      if (wasType !== 'unknown' || this.inflight.length) {
        this.inflight.forEach(it => it.resolve && it.resolve({ ok: false, lines: it.collect, error: 'reset' }));
        this.inflight = []; this.inflightChars = 0;
        this.queue = this.queue.filter(q => !q.job);
        if (this.job) this.abortJob('Controller reset');
      }
      this.emit('reset');
      return;
    }
    if (/^start$/i.test(line) || /^echo:.*Marlin/i.test(line) || /FIRMWARE_NAME:Marlin/i.test(line)) { this.fw.type = 'marlin'; }
    if ((m = /^X:\s*([-\d.]+)\s*Y:\s*([-\d.]+)\s*Z:\s*([-\d.]+)/.exec(line))) {
      this.wpos = { x: +m[1], y: +m[2], z: +m[3] }; this.mpos = { ...this.wpos };
      if (this.fw.type === 'marlin' && !this.job) this.state = 'Idle';
      this.emitStatus();
    }
    if ((m = /^\$(\d+)\s*=\s*([-\d.]+)/.exec(line))) this.fw.settings[+m[1]] = parseFloat(m[2]);
    // probe result: any number of axes, success flag optional (GRBL 0.9), may arrive before or after the ok
    if ((m = /^\[PRB:([^\]:]*)(?::\s*(\d))?\]/.exec(line))) {
      const a = m[1].split(',').map(Number);
      this.probeSeen = { z: a[2], ok: m[2] === undefined ? null : m[2] === '1' };
    }
    const head = this.inflight[0];
    if (head && head.collect) head.collect.push(line);
    if (!(head && head.silent)) this.log('in', line);
  }

  parseStatus(line) {
    const body = line.slice(1, -1);
    let state, fields;
    if (body.includes('|')) { // GRBL 1.1
      const parts = body.split('|'); state = parts[0]; fields = {};
      for (const p of parts.slice(1)) { const k = p.indexOf(':'); fields[p.slice(0, k)] = p.slice(k + 1); }
    } else { // GRBL 0.9: <Idle,MPos:0.000,0.000,0.000,WPos:0.000,0.000,0.000>
      const m = /^(\w+),(.*)$/.exec(body); if (!m) return;
      state = m[1]; fields = {};
      const re = /(\w+):([-\d.,]+?)(?=,[A-Za-z]|$)/g; let r;
      while ((r = re.exec(m[2]))) fields[r[1]] = r[2];
    }
    const xyz = s => { const a = s.split(',').map(parseFloat); return { x: a[0] || 0, y: a[1] || 0, z: a[2] || 0 }; };
    if (fields.WCO) this.wco = xyz(fields.WCO);
    if (fields.MPos) { this.mpos = xyz(fields.MPos); if (!fields.WPos) this.wpos = { x: this.mpos.x - this.wco.x, y: this.mpos.y - this.wco.y, z: this.mpos.z - this.wco.z }; }
    if (fields.WPos) { this.wpos = xyz(fields.WPos); if (!fields.MPos) this.mpos = { x: this.wpos.x + this.wco.x, y: this.wpos.y + this.wco.y, z: this.wpos.z + this.wco.z }; else this.wco = { x: this.mpos.x - this.wpos.x, y: this.mpos.y - this.wpos.y, z: this.mpos.z - this.wpos.z }; }
    if (fields.FS) { const [f, s] = fields.FS.split(','); this.feed = +f; this.spindle = +s; }
    else if (fields.F) this.feed = +fields.F;
    this.pins = fields.Pn || '';
    if (fields.Ov) { const [f, r, sp] = fields.Ov.split(',').map(Number); this.ov = { feed: f, rapid: r, spindle: sp }; }
    const was = this.state;
    [this.state, this.subState = ''] = state.split(':');
    // the machine ran out of moves in the middle of a job and stopped to wait for the next ones
    const j = this.job;
    // (not a pause it was told to make: a dwell or the spindle starting also show as Idle)
    if (j && !j.done && !j.paused && j.acked > 30 && j.acked < j.total && was === 'Run' && this.state === 'Idle'
      && !this.inflight.some(it => it.job && /^(G4|M\d)/.test(it.line))) j.waits = (j.waits || 0) + 1;
    this.statusSeq = (this.statusSeq || 0) + 1;
    if (this.state === 'Hold' && this.job?.pausing && !this.job.spindleStopped && this.fw.jog && this.needsSpindleStop()) {
      // GRBL 1.1 in M3/spindle mode keeps the laser lit during a feed hold — switch it off
      this.transport.write(RT.spindleStop); this.job.spindleStopped = true;
    }
    this.emitStatus();
    this.checkJobDone();
  }
  needsSpindleStop() { const d = this.getDevice(); return !this.isRouter() && (d.dialect === 'legacy' || d.dialect === 'grblM3'); }
  isRouter() { return this.getDevice().kind === 'router'; }

  emitStatus() {
    this.emit('status', { state: this.state, subState: this.subState, mpos: this.mpos, wpos: this.wpos, feed: this.feed, spindle: this.spindle, pins: this.pins, ov: this.ov, connected: !!this.transport, fw: this.fw });
  }

  // ------------------------------------------------------------ sending
  rxLimit() {
    const d = this.getDevice();
    if (this.fw.type === 'marlin' || d.transfer === 'sync') return 0; // 0 → one line at a time
    const fwBuf = this.fw.rxBuffer ? this.fw.rxBuffer - 1 : 127;
    return Math.max(16, Math.min(+d.rxBuffer || 120, fwBuf));
  }
  pump() {
    if (!this.transport) return;
    const limit = this.rxLimit();
    while (this.queue.length) {
      const it = this.queue[0];
      if (it.job && this.job && this.job.paused) break;
      const len = it.line.length + 1;
      if (limit === 0 ? this.inflight.length > 0 : (this.inflightChars + len > limit && this.inflight.length > 0)) break;
      this.queue.shift();
      it.len = len;
      this.inflight.push(it); this.inflightChars += len;
      this.transport.write(it.line + '\n');
      if (!it.silent && !it.job) this.log('out', it.line);
      if (it.job) {
        this.job.sent++;
        // safe pause point: stop after a laser-off command has been sent
        if (this.job.pauseAtSafe && /^(M5|M2|G0)(?!\d)/.test(it.line)) { this.job.paused = true; this.job.pauseAtSafe = false; this.emit('job', this.jobInfo()); break; }
      }
    }
  }
  ack(ok, error) {
    const it = this.inflight.shift();
    if (!it) return;
    this.inflightChars -= it.len;
    if (it.resolve) it.resolve({ ok, lines: it.collect || [], error });
    if (it.job && this.job) {
      this.job.acked++;
      if (!ok) {
        const n = this.job.acked, shown = it.text || it.line, err = { n, line: shown, error };
        this.job.errors.push(err);
        if (/^G(17|94)$/.test(it.line.replace(/\s+/g, ''))) {
          // only restates a power-on default (XY plane, mm per minute): safe to carry on without it
          this.log('sys', `The controller did not accept "${shown}" (${error}). It only sets a default, so the job carries on.`);
        } else if (this.job.stopOnError) {
          this.stopJob(`The machine rejected line ${n} of ${this.job.total}: ${shown} (${error})`, err);
          return;
        }
      }
      if (this.job.acked >= this.job.total) this.job.finalAckSeq = this.statusSeq;
      const now = performance.now();
      if (now - (this.job.lastEmit || 0) > 150 || this.job.acked === this.job.total) { this.job.lastEmit = now; this.emit('job', this.jobInfo()); }
      this.checkJobDone();
    }
    this.pump();
  }
  /** Send a console / manual line. */
  sendLine(line, { silent = false } = {}) {
    if (!this.transport) return Promise.resolve({ ok: false, error: 'not connected' });
    line = String(line).trim();
    if (!line) return Promise.resolve({ ok: true, lines: [] });
    if (line.length === 1 && '?!~'.includes(line)) { this.transport.write(line); this.log('out', line); return Promise.resolve({ ok: true, lines: [] }); }
    return new Promise(resolve => { this.queue.push({ line, resolve, collect: [], silent }); this.pump(); });
  }
  request(line, timeout = 3000, { silent = false } = {}) {
    if (!this.transport) return Promise.reject(new Error('not connected'));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        // drop the request if it never got answered
        const idx = this.inflight.indexOf(item);
        if (idx === 0) { this.inflight.shift(); this.inflightChars -= item.len || 0; }
        else { const q = this.queue.indexOf(item); if (q >= 0) this.queue.splice(q, 1); }
        reject(new Error('timeout'));
      }, timeout);
      const item = { line, collect: [], silent, resolve: r => { clearTimeout(t); resolve(r); } };
      this.queue.push(item); this.pump();
    });
  }
  realtime(ch) { if (this.transport) this.transport.write(ch); }
  waitFor(cond, ms) {
    return new Promise(res => { const t0 = performance.now(); const iv = setInterval(() => { if (cond() || performance.now() - t0 > ms) { clearInterval(iv); res(); } }, 30); });
  }

  // ------------------------------------------------------------ jobs
  jobInfo() {
    const j = this.job; if (!j) return null;
    return { name: j.name, total: j.total, sent: j.sent, acked: j.acked, paused: j.paused || j.pauseAtSafe, errors: j.errors.length, waits: j.waits || 0, elapsed: (performance.now() - j.started) / 1000 - j.pausedTime, done: j.done, estimate: j.estimate };
  }
  startJob(gcodeText, { name = 'job', estimate = 0, stopOnError = false } = {}) {
    if (!this.transport) throw new Error('Not connected');
    if (this.job) throw new Error('A job is already running');
    if (this.state === 'Alarm') throw new Error('Machine is in ALARM state. Unlock ($X) or home first.');
    const lines = cleanGcodeLines(gcodeText);
    this.job = { name, total: lines.length, sent: 0, acked: 0, errors: [], started: performance.now(), pausedTime: 0, paused: false, estimate, stopOnError, waits: 0 };
    // GRBL ignores spaces: sent without them, about a fifth more moves fit in its 128-byte buffer, so a detailed
    // carving (thousands of tiny moves) keeps the machine fed and it does not stop to wait for the next move
    const compact = this.fw.type === 'grbl';
    for (const text of lines) this.queue.push({ line: compact ? text.replace(/\s+/g, '') : text, text, job: true });
    this.emit('job', this.jobInfo());
    this.emit('jobstart', this.jobInfo());
    this.pump();
  }
  checkJobDone() {
    const j = this.job;
    if (!j || j.done) return;
    if (j.acked >= j.total && !this.inflight.some(i => i.job)) {
      // GRBL acknowledges lines when planned, not executed: wait for fresh Idle reports
      if (this.fw.type === 'grbl' && (this.state !== 'Idle' || this.statusSeq < (j.finalAckSeq ?? 0) + 2)) return;
      j.done = true;
      const info = this.jobInfo();
      this.job = null;
      this.log('sys', `Job finished in ${Math.round(info.elapsed)} s${info.errors ? ` with ${info.errors} error(s)` : ''}.`);
      this.emit('job', info); this.emit('jobdone', info);
    }
  }
  pauseJob() {
    const j = this.job; if (!j || j.paused || j.pauseAtSafe) return;
    j.pauseStart = performance.now();
    if (this.fw.type === 'grbl' && (this.fw.jog || this.isRouter())) {
      // GRBL feed hold. Laser (1.1): the beam is shut off with spindle-stop override when the hold completes.
      // Router: the spindle keeps turning so the bit is not dragged through the work when it resumes.
      j.paused = true; j.pausing = true; j.spindleStopped = false;
      this.realtime(RT.hold);
    } else {
      // GRBL 0.9 / Marlin: cannot switch the laser off during a hold → pause at the next laser-off point
      j.pauseAtSafe = true;
      this.log('sys', 'Pausing at the next safe point (laser off)…');
    }
    this.emit('job', this.jobInfo());
  }
  resumeJob() {
    const j = this.job; if (!j) return;
    if (j.pauseStart) { j.pausedTime += (performance.now() - j.pauseStart) / 1000; j.pauseStart = 0; }
    const wasHold = j.pausing;
    j.paused = false; j.pauseAtSafe = false; j.pausing = false;
    if (wasHold) this.realtime(RT.resume);
    this.emit('job', this.jobInfo());
    this.pump();
  }
  stopJob(reason = 'Stopped by user', error = null) {
    if (!this.transport) return;
    // a running job can have moves queued even when the last report said Idle: hold first so nothing is reset mid-move
    const moving = !!this.job || this.state === 'Run' || this.state === 'Hold' || this.state === 'Jog';
    this.abortJob(reason, error);
    if (this.isRouter() && this.fw.type === 'grbl' && moving) this.holdThenReset();
    else this.emergencyStop();
  }
  /** Router stop: feed hold, wait for the machine to come to rest, then reset — GRBL keeps its position. */
  async holdThenReset() {
    this.queue = [];
    this.realtime(RT.hold);
    const t0 = performance.now();
    let last = null, still = 0;
    while (performance.now() - t0 < 4000) {
      await sleep(Math.max(60, +this.getDevice().statusInterval || 250));
      if (this.state === 'Idle' || (this.state === 'Hold' && this.subState === '0')) break;
      const p = `${this.mpos.x},${this.mpos.y},${this.mpos.z}`;
      still = p === last ? still + 1 : 0; last = p;
      if (still >= 2 && this.state === 'Hold') break;
    }
    await this.emergencyStop();
    this.log('sys', 'Stopped. The spindle is off and the work zero is kept.');
  }
  /** Soft reset (Ctrl-X): clears alarms that need a reset, empties buffers. */
  async softReset() { if (this.transport) { this.abortJob('Reset'); await this.emergencyStop({ unlock: false }); } }
  abortJob(reason, error = null) {
    if (!this.job) return;
    this.queue = this.queue.filter(q => !q.job);
    const info = { ...this.jobInfo(), aborted: true, reason, error };
    this.job = null;
    this.log('sys', `Job aborted: ${reason}`);
    this.emit('job', null); this.emit('jobdone', info);
  }
  async emergencyStop({ unlock = true } = {}) {
    if (!this.transport) return;
    this.queue = [];
    if (this.fw.type === 'marlin') {
      this.transport.write('M410\nM5\n');
      this.inflight = []; this.inflightChars = 0;
      return;
    }
    this.realtime(RT.reset);
    this.inflight.forEach(it => it.resolve && it.resolve({ ok: false, lines: [], error: 'reset' }));
    this.inflight = []; this.inflightChars = 0;
    if (unlock && this.getDevice().unlockAfterStop) {
      await sleep(600); // let the controller finish its reset banner
      this.sendLine('$X');
    }
  }

  // ------------------------------------------------------------ machine actions
  canAct() { return !!this.transport && this.ready && !this.job; }
  jog(dx, dy, dz = 0, feed = 1500) {
    if (!this.canAct()) return;
    const axes = [dx ? `X${r3(dx)}` : '', dy ? `Y${r3(dy)}` : '', dz ? `Z${r3(dz)}` : ''].filter(Boolean).join(' ');
    if (!axes) return;
    if (this.fw.jog) this.sendLine(`$J=G91 G21 ${axes} F${Math.round(feed)}`);
    else if (this.fw.type === 'marlin') { this.sendLine('G91'); this.sendLine(`G0 ${axes} F${Math.round(feed)}`); this.sendLine('G90'); }
    else { if (!this.isRouter()) this.sendLine('M5'); this.sendLine('G91'); this.sendLine(`G1 ${axes} F${Math.round(feed)}`); this.sendLine('G90'); }
  }
  jogTo(x, y, feed = 3000) {
    if (!this.canAct()) return;
    if (this.fw.jog) this.sendLine(`$J=G90 G21 X${r3(x)} Y${r3(y)} F${Math.round(feed)}`);
    else { this.sendLine('M5'); this.sendLine('G90'); this.sendLine(`G0 X${r3(x)} Y${r3(y)}${this.fw.type === 'marlin' ? ` F${feed}` : ''}`); }
  }
  async home() {
    if (!this.canAct()) return { ok: false };
    if (this.fw.type === 'marlin') return this.sendLine('G28');
    this.state = 'Home'; this.emitStatus();
    const r = await this.sendLine('$H');
    if (!r.ok && this.transport) {
      const msg = /error:5\b/.test(r.error || '')
        ? 'Homing is switched off in the controller ($22=0). If your C4 Pro has no limit switches, skip homing: jog to the corner of your material and use Zero X/Y/Z instead.'
        : r.error === 'reset' ? 'Homing was interrupted.' : `Homing failed: ${r.error || 'no answer'}`;
      this.emit('notice', { level: 'warn', msg });
    } else this.log('sys', 'Homing complete.');
    return r;
  }
  async unlock() {
    if (!this.transport || !this.ready) return;
    const r = await this.sendLine('$X');
    if (this.restoreAbs && r.ok) { this.restoreAbs = false; this.sendLine('G90'); }
  }
  /** Make the current position the work zero on the given axes, e.g. 'XY', 'Z', 'XYZ'. */
  zero(axes = 'XYZ') {
    if (!this.canAct()) return;
    const w = [...axes.toUpperCase()].filter(a => 'XYZ'.includes(a)).map(a => `${a}0`).join(' ');
    if (!w) return;
    this.sendLine(this.fw.type === 'marlin' ? `G92 ${w}` : `G10 L20 P1 ${w}`);
    this.log('sys', `Work zero set: ${axes.toUpperCase().split('').join(', ')}`);
  }
  /** Go to X0 Y0 of the work, lifting Z to a safe height first; optionally lower to Z0 afterwards. */
  goToZero({ safeZ = 5, lowerZ = false } = {}) {
    if (!this.canAct()) return;
    this.sendLine('G90');
    if (this.wpos.z < safeZ - 0.001) this.sendLine(`G0 Z${r3(safeZ)}`);
    this.sendLine('G0 X0 Y0');
    if (lowerZ) this.sendLine('G0 Z0');
  }
  /**
   * Back to a position in work coordinates (where a carve started): up to the safe height, across, then down to
   * the height it had, never below the top of the material. Z moves at the gentle lift speed.
   */
  returnTo(p, { safeZ = 5, zFeed = 300 } = {}) {
    if (!this.canAct() || !p) return false;
    const up = Math.max(safeZ, p.z), down = Math.max(0, p.z);
    this.sendLine('G90');
    if (this.wpos.z < up - 0.001) this.sendLine(`G1 Z${r3(up)} F${Math.round(zFeed)}`);
    this.sendLine(`G0 X${r3(p.x)} Y${r3(p.y)}`);
    if (down < up - 0.001) this.sendLine(`G1 Z${r3(down)} F${Math.round(zFeed)}`);
    return true;
  }
  liftZ(safeZ = 5) { if (this.canAct() && this.wpos.z < safeZ) { this.sendLine('G90'); this.sendLine(`G0 Z${r3(safeZ)}`); } }
  /**
   * Touch-plate probe: lower Z until the bit touches the plate, set Z so the plate top is
   * `plate` mm above Z0 (the material surface), then lift by `retract`.
   */
  /** The probe input is on (GRBL 1.1 reports Pn:P while the bit touches the plate). */
  probeTouching() { return /P/.test(this.pins || ''); }
  /**
   * checkOnly: touch the plate but keep Z zero, and report how far it has drifted. drift > 0 means the bit is
   * that much lower than Z zero says (carving comes out deeper), drift < 0 higher.
   */
  async probeZ({ plate = 0, maxTravel = 25, feed = 60, retract = 5, checkOnly = false } = {}) {
    if (!this.canAct()) return { ok: false, msg: 'Machine is busy or not connected' };
    if (this.fw.type !== 'grbl') return { ok: false, msg: 'Probing needs a GRBL controller.' };
    const travel = Math.abs(maxTravel);
    const fail = (reason, msg) => {
      this.log('err', msg);
      this.emit('notice', { level: 'warn', msg, reason });
      return { ok: false, reason, msg };
    };
    const ALREADY = 'The controller says the bit is already touching the plate before it has moved (the Probe light is on), so it would not probe.\n\n'
      + '• Make sure the clip or magnet is not touching the plate.\n'
      + '• If the Probe light stays on with nothing touching, the probe input is set the wrong way round: type $6=1 in the console (or $6=0 if it was 1) and press Enter.';
    if (this.probeTouching()) return fail('already', ALREADY);
    this.probeSeen = null; this.alarmSeen = null;
    const wcoZ = this.mpos.z - this.wpos.z;   // work offset, to turn the machine Z of the touch into work Z
    this.state = 'Probe'; this.emitStatus();
    this.restoreAbs = true;
    await this.request('G91', 3000).catch(() => null);
    const r = await this.request(`G38.2 Z-${r3(travel)} F${Math.round(feed)}`, travel / Math.max(1, feed) * 60000 + 15000).catch(e => ({ ok: false, error: e.message, lines: [] }));
    // some controllers send the [PRB:] report or the alarm just after the ok
    await this.waitFor(() => this.probeSeen || this.alarmSeen || !this.transport, 1200);
    if (!this.transport) return { ok: false, reason: 'disconnected', msg: 'Disconnected' };
    const alarm = this.alarmSeen, prb = this.probeSeen;
    const unlock = '\n\nThen click Unlock and try again.';
    if (alarm === 4) return fail('already', ALREADY + unlock);
    if (alarm === 5 || (prb && prb.ok === false)) return fail('no-contact',
      `The bit went down the full search distance (${r3(travel)} mm) and the controller never sensed the plate.\n\n`
      + 'If the bit did touch the plate, the signal is not reaching the controller:\n'
      + '• The plate\'s cable must be plugged into the controller\'s PROBE socket.\n'
      + '• The clip or magnet must be on the bare metal of the bit.\n'
      + '• Test it: hold the plate against the bit. Beaver\'s Probe light must turn on.\n\n'
      + 'If the bit stopped above the plate, start it lower or raise the search distance in Router settings.' + unlock);
    if (alarm) return fail('alarm', `The controller stopped with an alarm during probing (ALARM ${alarm}${GRBL_ALARMS[alarm] ? ': ' + GRBL_ALARMS[alarm] : ''}).` + unlock);
    if (!r.ok) {
      if (r.error === 'timeout') return fail('timeout', `The controller did not finish probing within ${Math.round(travel / Math.max(1, feed) * 60 + 15)} seconds. Check the probe speed and search distance in Router settings.`);
      const code = +(/error:(\d+)/.exec(r.error || '') || [])[1];
      if (code === 20 || code === 3) return fail('unsupported', `This controller's firmware does not support probing (G38.2): ${r.error}. Set Z zero by hand with a sheet of paper instead.`);
      return fail('error', `The controller refused the probe command: ${r.error || 'no reply'}.`);
    }
    const contactZ = prb && isFinite(prb.z) ? prb.z : this.mpos.z;
    if (!checkOnly) await this.request(`G10 L20 P1 Z${r3(plate)}`, 3000);
    await this.request(`G0 Z${r3(Math.abs(retract))}`, 20000);
    await this.request('G90', 3000);
    this.restoreAbs = false;
    if (checkOnly) {
      const drift = contactZ - wcoZ - plate;
      this.log('sys', `Z check: the plate top was found at Z ${r3(contactZ - wcoZ)} (it should be ${r3(plate)}): Z zero is ${Math.abs(drift) < 0.0005 ? 'exact' : `${r3(Math.abs(drift))} mm too ${drift > 0 ? 'high (the bit is lower than Z says)' : 'low (the bit is higher than Z says)'}`}.`);
      return { ok: true, contactZ, drift, plate };
    }
    this.log('sys', `Probe touched at machine Z ${contactZ.toFixed(3)}. Z0 is now the material surface (plate ${r3(plate)} mm).`);
    return { ok: true, contactZ };
  }
  /** After a Z check: set Z zero to the material surface found by the touch (the bit has not touched since). */
  async rezeroFromCheck({ contactZ, plate }) {
    if (!this.canAct()) return false;
    // the controller says ok to a move as soon as it is queued: wait until Z has stopped (G4 P0) and a fresh
    // position report has come in, so the height above the plate is exact
    await this.request('G4 P0', 60000).catch(() => null);   // some controllers refuse G4: the Idle wait covers them
    const seq = this.statusSeq; this.realtime('?');
    await this.waitFor(() => this.statusSeq > seq + 1 && this.state === 'Idle', 30000);
    await this.request(`G10 L20 P1 Z${r3(plate + (this.mpos.z - contactZ))}`, 3000);
    this.log('sys', 'Z zero set again to the material surface found by the touch plate.');
    return true;
  }
  /** Spindle on at rpm (mapped to the controller's S range), or off. */
  spindle(on, rpm = 10000) {
    if (!this.transport || this.job) return;
    const d = this.getDevice();
    const S = Math.round(Math.min(1, Math.max(0, rpm) / (+d.spindleMaxRpm || 12000)) * (+d.sMax || 1000));
    if (d.spindle === 'hand') return;
    if (!on) this.sendLine('M5');
    else if (d.spindle === 'onoff') this.sendLine('M3');
    else if (d.spindle === 'sfirst') { this.sendLine(`S${S}`); this.sendLine('M3'); }
    else this.sendLine(`M3 S${S}`);
  }
  override(key) { if (this.transport && this.fw.jog && OVERRIDES[key]) this.realtime(OVERRIDES[key]); }
  /** Trace the job's outline at a safe height with the spindle off. box in work coordinates. */
  traceOutline(box, { safeZ = 5, feed = 1500 } = {}) {
    if (!this.canAct() || !box) return;
    const pts = [[box.minX, box.minY], [box.maxX, box.minY], [box.maxX, box.maxY], [box.minX, box.maxY], [box.minX, box.minY]];
    const L = ['G90', 'G21'];
    if (this.wpos.z < safeZ) L.push(`G0 Z${r3(safeZ)}`);
    L.push(`G0 X${r3(pts[0][0])} Y${r3(pts[0][1])}`);
    for (const p of pts.slice(1)) L.push(`G1 X${r3(p[0])} Y${r3(p[1])} F${Math.round(feed)}`);
    L.forEach(l => this.sendLine(l));
  }
  setOrigin() { if (this.canAct()) this.sendLine(this.fw.type === 'marlin' ? 'G92 X0 Y0' : 'G10 L20 P1 X0 Y0'); }
  clearOrigin() { if (this.canAct()) this.sendLine(this.fw.type === 'marlin' ? 'G92.1' : 'G10 L2 P1 X0 Y0'); }
  goOrigin() { if (this.canAct()) { if (this.fw.type !== 'marlin') this.sendLine('M5'); this.sendLine('G90'); this.sendLine('G0 X0 Y0'); } }
  /** Trace a rectangle (machine coords). power 0 = laser off. */
  frame(box, { power = 0, feed = 1500 } = {}) {
    if (!this.canAct() || !box) return;
    const d = this.getDevice(), sMax = +d.sMax || 1000;
    const pts = [[box.minX, box.minY], [box.maxX, box.minY], [box.maxX, box.maxY], [box.minX, box.maxY], [box.minX, box.minY]];
    const lines = ['G90', 'G21', 'M5'];
    if (power > 0) {
      lines.push(`G0 X${r3(pts[0][0])} Y${r3(pts[0][1])}`, `M3 S${Math.round(power / 100 * sMax)}`);
      for (const p of pts.slice(1)) lines.push(`G1 X${r3(p[0])} Y${r3(p[1])} F${Math.round(feed)}`);
      lines.push('M5');
    } else {
      for (const p of pts) lines.push(`G1 X${r3(p[0])} Y${r3(p[1])} F${Math.round(feed)}`);
    }
    lines.forEach(l => this.sendLine(l));
  }
  fire(on, power = 1) {
    if (!this.transport || this.job) return;
    const sMax = +this.getDevice().sMax || 1000;
    if (on) this.sendLine(`M3 S${Math.max(1, Math.round(power / 100 * sMax))}`); else this.sendLine('M5');
  }
  /** Read firmware settings and suggest device profile values. */
  async detect() {
    const out = { type: this.fw.type, version: this.fw.version };
    if (this.fw.type === 'grbl') {
      const i = await this.request('$I', 3000).catch(() => null);
      if (i) this.identifyFromVersionLines(i.lines);
      const r = await this.request('$$', 4000).catch(() => null);
      if (!r) throw new Error('Controller did not answer $$');
      const s = this.fw.settings;
      out.version = this.fw.version;
      out.settings = { ...s };
      out.laserMode = s[32] === undefined ? null : s[32] === 1;
      out.sMax = s[30];
      out.homing = s[22] === undefined ? undefined : s[22] === 1;
      out.width = s[130] > 0 ? s[130] : undefined; out.height = s[131] > 0 ? s[131] : undefined;
      out.maxSpeed = s[110] > 0 ? Math.min(s[110], s[111] || s[110]) : undefined;
      out.accel = s[120] > 0 ? Math.min(s[120], s[121] || s[120]) : undefined;
      out.zRate = s[112] > 0 ? s[112] : undefined; out.zAccel = s[122] > 0 ? s[122] : undefined; out.zTravel = s[132] > 0 ? s[132] : undefined;
      out.dialect = /^0\./.test(this.fw.version) || out.laserMode === null ? 'legacy' : out.laserMode ? 'grbl' : 'legacy';
      this.fw.laserMode = out.laserMode;
      this.fw.jog = !/^0\./.test(this.fw.version);
    } else if (this.fw.type === 'marlin') {
      const r = await this.request('M115', 3000).catch(() => null);
      out.info = r ? r.lines.join('\n') : '';
      out.dialect = 'marlin';
    }
    this.emit('firmware', this.fw);
    return out;
  }
}

const r3 = v => (Math.round(v * 1000) / 1000).toString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
