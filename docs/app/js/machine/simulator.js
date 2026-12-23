// A GRBL machine simulator (1.1h or 0.9j behaviour) so the app can be tried without hardware,
// and so streaming can be tested. Honours the 128-byte RX buffer, a 16-block planner, real-time
// commands, alarms, $ settings, laser/spindle mode – and records burns, including the dangerous
// case of a rapid (G0) move while the laser is lit in spindle mode.

export class SimulatorTransport {
  constructor({ version = '1.1h', laserMode = false, speed = 1, width = 420, height = 420, homing = false, router = false, probeAt = -30, zTravel = 60, probeAxes = 3, prbAfterOk = false, probeWired = true, reject = null } = {}) {
    this.name = `Simulator (GRBL ${version}${router ? ', CNC router' : laserMode ? ', laser mode' : ', spindle mode'})`;
    this.router = router;
    this.probeAt = probeAt; // machine Z where the bit touches the probe plate
    // how real boards differ: axes in the [PRB:] report, report sent after the ok, plate not plugged in
    this.probeAxes = probeAxes; this.prbAfterOk = prbAfterOk; this.probeWired = probeWired;
    this.touch = false; // someone is holding the plate against the bit (touch test)
    this.reject = reject; // RegExp: lines this firmware refuses with error:20 (to test how the app copes)
    this.v09 = version.startsWith('0.9');
    this.version = version;
    this.speed = speed; // time multiplier
    this.onData = () => {}; this.onClose = () => {};
    this.settings = {
      0: 10, 1: 25, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 10: 1, 11: 0.01, 12: 0.002, 13: 0, 20: 0, 21: 0, 22: homing ? 1 : 0, 23: 0,
      24: 25, 25: 500, 26: 250, 27: 1, 100: 80, 101: 80, 102: 400, 110: 2000, 111: 2000, 112: 500,
      120: 300, 121: 300, 122: 100, 130: width, 131: height, 132: zTravel,
    };
    if (!this.v09) Object.assign(this.settings, { 30: 1000, 31: 0, 32: laserMode && !router ? 1 : 0 });
    if (router) Object.assign(this.settings, { 112: 600 });
    this.reset(true);
    this.log = { burns: [], rapidsWhileLit: 0, maxRx: 0, overflow: 0, lines: 0, errors: 0 };
  }
  reset(first = false) {
    this.rx = '';
    this.rxLen = 0;
    this.planner = [];
    this.active = null;
    this.pos = this.pos || { x: 0, y: 0, z: 0 };
    this.wco = this.wco || { x: 0, y: 0, z: 0 };
    this.g92 = { x: 0, y: 0, z: 0 };
    this.modal = { motion: 0, abs: true, inch: false, f: 0, s: 0, spindle: 0, coolant: 0 };
    this.hold = false;
    this.spindleStop = false;
    this.ov = this.ov || { feed: 100, rapid: 100, spindle: 100 };
    this.state = this.settings[22] ? 'Alarm' : 'Idle';
    if (!first) this.emit(`\r\nGrbl ${this.version} ['$' for help]\r\n`);
    if (this.state === 'Alarm' && !first) this.emit(this.v09 ? "['$H'|'$X' to unlock]\r\n" : '[MSG:\'$H\'|\'$X\' to unlock]\r\n');
  }
  async open() {
    this.timer = setInterval(() => this.tick(0.02), 20);
    this.lastTick = performance.now();
    setTimeout(() => {
      this.emit(`\r\nGrbl ${this.version} ['$' for help]\r\n`);
      if (this.state === 'Alarm') this.emit(this.v09 ? "['$H'|'$X' to unlock]\r\n" : '[MSG:\'$H\'|\'$X\' to unlock]\r\n');
    }, 50);
  }
  async close() { clearInterval(this.timer); this.onClose('closed'); }
  emit(s) { setTimeout(() => this.onData(s), 0); }

  write(data) {
    const s = typeof data === 'string' ? data : new TextDecoder().decode(data);
    for (const ch of s) {
      const c = ch.charCodeAt(0);
      if (ch === '?') { this.emit(this.statusLine() + '\r\n'); continue; }
      if (ch === '!') { if (this.active || this.planner.length) { this.hold = true; this.state = 'Hold'; } continue; }
      if (ch === '~') { if (this.hold) { this.hold = false; this.spindleStop = false; this.state = this.active || this.planner.length ? 'Run' : 'Idle'; } continue; }
      if (c === 0x18) {
        const moving = !!(this.active || this.planner.length) && !this.hold; // reset after a completed hold keeps position
        const pending = this.pendingOk; this.pendingOk = null;
        this.reset(); if (moving || pending === 'home') { this.state = 'Alarm'; this.emit(pending === 'home' ? 'ALARM:6\r\n' : 'ALARM:3\r\n'); }
        continue;
      }
      if (c === 0x85 && !this.v09) { if (this.state === 'Jog') { this.planner = []; this.active = null; this.state = 'Idle'; } continue; }
      if (c === 0x9e && !this.v09) { if (this.hold) this.spindleStop = !this.spindleStop; continue; }
      if (c >= 0x90 && c <= 0x9d && !this.v09) {
        const o = this.ov, cl = (v, a, b) => Math.max(a, Math.min(b, v));
        if (c === 0x90) o.feed = 100; else if (c === 0x91) o.feed = cl(o.feed + 10, 10, 200); else if (c === 0x92) o.feed = cl(o.feed - 10, 10, 200);
        else if (c === 0x93) o.feed = cl(o.feed + 1, 10, 200); else if (c === 0x94) o.feed = cl(o.feed - 1, 10, 200);
        else if (c === 0x95) o.rapid = 100; else if (c === 0x96) o.rapid = 50; else if (c === 0x97) o.rapid = 25;
        else if (c === 0x99) o.spindle = 100; else if (c === 0x9a) o.spindle = cl(o.spindle + 10, 10, 200); else if (c === 0x9b) o.spindle = cl(o.spindle - 10, 10, 200);
        continue;
      }
      if (c >= 0x80) continue;
      this.rx += ch;
      this.rxLen++;
      if (this.rxLen > 128) this.log.overflow++;
      this.log.maxRx = Math.max(this.log.maxRx, this.rxLen);
    }
    this.processRx();
    return Promise.resolve();
  }

  processRx() {
    let i;
    while ((i = this.rx.indexOf('\n')) >= 0) {
      if (this.planner.length >= 15) return; // planner full: stop consuming, host must wait for ok
      if (this.pendingOk) return;               // probing / homing blocks the parser until it finishes
      const line = this.rx.slice(0, i).replace(/\r/g, '');
      this.rx = this.rx.slice(i + 1);
      this.rxLen -= i + 1;
      this.execLine(line.trim());
    }
  }

  ok() { this.emit('ok\r\n'); }
  err(code, msg) { this.log.errors++; this.emit(this.v09 ? `error: ${msg}\r\n` : `error:${code}\r\n`); }

  execLine(line) {
    this.log.lines++;
    if (!line) { this.ok(); return; }
    const up = line.toUpperCase();
    if (up.startsWith('$')) return this.dollar(up);
    if (this.state === 'Alarm') return this.err(9, 'Alarm lock');
    if (this.reject && this.reject.test(up)) return this.err(20, 'Unsupported command');
    const stripped = up.replace(/\(.*?\)/g, '').replace(/;.*$/, '').replace(/\s+/g, '');
    const words = stripped.match(/[A-Z][-+]?[\d.]+/g) || [];
    if (stripped && words.join('') !== stripped) return this.err(1, 'Expected command letter');
    let nx = null, ny = null, nz = null, motion = null, isG10 = false, isG92 = false, dwell = null, probe = null, machine = false;
    for (const w of words) {
      const L = w[0], v = parseFloat(w.slice(1));
      if (L === 'G') {
        if ([0, 1, 2, 3].includes(v)) motion = v;
        else if (v >= 38.15 && v <= 38.55) probe = v;
        else if (v === 53) machine = true;
        else if (v === 92.1) { this.wco = { ...this.wco }; }
        else if (v === 90) this.modal.abs = true; else if (v === 91) this.modal.abs = false;
        else if (v === 20) this.modal.inch = true; else if (v === 21) this.modal.inch = false;
        else if (v === 10) isG10 = true; else if (v === 92) isG92 = true; else if (v === 4) dwell = 0;
        else if ([17, 40, 54, 94, 49, 80, 61].includes(v)) { /* accepted */ }
        else return this.err(20, 'Unsupported command');
      } else if (L === 'M') {
        if (v === 3 || v === 4) this.modal.spindle = v;
        else if (v === 5) this.modal.spindle = 0;
        else if (v === 8 || v === 7) this.modal.coolant = 1; else if (v === 9) this.modal.coolant = 0;
        else if (v === 2 || v === 30) { this.modal.spindle = 0; this.modal.abs = true; }
        else return this.err(20, 'Unsupported command');
      } else if (L === 'X') nx = v; else if (L === 'Y') ny = v; else if (L === 'Z') nz = v;
      else if (L === 'F') this.modal.f = this.modal.inch ? v * 25.4 : v;
      else if (L === 'S') this.modal.s = v;
      else if (L === 'P') { if (dwell !== null) dwell = v; }
      else if (L === 'L') { /* G10 L20 */ }
      else if ('IJKR'.includes(L)) { /* arc words: the simulator moves straight to the end point */ }
      else return this.err(20, 'Unsupported command');
    }
    const k = this.modal.inch ? 25.4 : 1;
    if (probe !== null) return this.probeMove(nz, k);
    if (isG10 || isG92) {
      // set work offset so current position becomes given value
      const wp = this.workPos();
      if (nx !== null) this.wco.x = this.pos.x - nx * k + (wp.x - wp.x);
      if (ny !== null) this.wco.y = this.pos.y - ny * k;
      if (nz !== null) this.wco.z = this.pos.z - nz * k;
      return this.ok();
    }
    if (motion !== null) this.modal.motion = motion;
    if (nx !== null || ny !== null || nz !== null) {
      const wp = this.targetWork();
      const tx = nx === null ? wp.x : this.modal.abs ? nx * k : wp.x + nx * k;
      const ty = ny === null ? wp.y : this.modal.abs ? ny * k : wp.y + ny * k;
      const tz = nz === null ? wp.z : this.modal.abs ? nz * k : wp.z + nz * k;
      const m = this.modal.motion;
      if (m >= 1 && !(this.modal.f > 0)) return this.err(22, 'Undefined feed rate');
      if (machine) { const t = this.lastTarget(); this.queueMove({ x: nx === null ? t.x : nx * k, y: ny === null ? t.y : ny * k, z: nz === null ? t.z : nz * k }, m === 0 ? null : this.modal.f); }
      else this.queueMove({ x: tx + this.wco.x, y: ty + this.wco.y, z: tz + this.wco.z }, m === 0 ? null : this.modal.f);
    } else if (dwell !== null) {
      this.planner.push({ dwell: dwell * 1000 });
    }
    this.ok();
  }

  /** G38.2: move down until the bit touches the plate (machine Z = probeAt); reply after the move. */
  probeMove(nz, k) {
    if (nz === null) return this.err(26, 'No axis words');
    if (!(this.modal.f > 0)) return this.err(22, 'Undefined feed rate');
    if (!this.v09 && this.probeSignal()) { this.state = 'Alarm'; this.planner = []; this.emit('ALARM:4\r\n'); return this.ok(); }
    const from = this.lastTarget();
    const target = this.modal.abs ? nz * k + this.wco.z : from.z + nz * k;
    const hit = this.probeWired && target <= this.probeAt && from.z >= this.probeAt;
    const end = { ...from, z: hit ? this.probeAt : target };
    this.queueMove(end, this.modal.f);
    this.planner.push({ callback: () => {
      const p = this.pos, f3 = v => v.toFixed(3);
      const axes = [p.x, p.y, p.z, 0, 0, 0].slice(0, Math.max(3, this.probeAxes)).map(f3).join(',');
      const report = `[PRB:${axes}${this.v09 ? '' : `:${hit ? 1 : 0}`}]\r\n`;
      if (hit) { if (this.prbAfterOk) { this.ok(); this.emit(report); } else { this.emit(report); this.ok(); } }
      else { this.emit(report); this.state = 'Alarm'; this.planner = []; this.emit(this.v09 ? 'ALARM: Probe fail\r\n' : 'ALARM:5\r\n'); this.ok(); }
      this.pendingOk = null;
    } });
    this.pendingOk = 'probe';
  }
  probeSignal() { return this.probeWired && (this.touch || this.pos.z <= this.probeAt + 1e-6); }
  workPos() { return { x: this.pos.x - this.wco.x, y: this.pos.y - this.wco.y, z: this.pos.z - this.wco.z }; }
  lastTarget() { const b = this.planner.length ? this.planner[this.planner.length - 1] : this.active; return b && b.to ? b.to : this.pos; }
  targetWork() { const t = this.lastTarget(); return { x: t.x - this.wco.x, y: t.y - this.wco.y, z: t.z - this.wco.z }; }

  queueMove(to, feed, jog = false) {
    const from = this.lastTarget();
    const d = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
    const rate = feed ? Math.min(feed, this.settings[110]) : this.settings[110];
    const laserMode = !this.v09 && this.settings[32] === 1;
    const s = this.modal.s, sp = this.modal.spindle;
    const lit = sp !== 0 && s > 0 && (feed !== null || !laserMode);
    if (feed === null && lit && !jog) this.log.rapidsWhileLit++;
    const u = d > 0 ? { x: (to.x - from.x) / d, y: (to.y - from.y) / d, z: (to.z - from.z) / d } : { x: 0, y: 0, z: 0 };
    const zCap = Math.abs(u.z) > 1e-9 ? (this.settings[112] || rate) / Math.abs(u.z) : Infinity;
    const eff = Math.min(rate, zCap);
    this.planner.push({ from: { ...from }, to: { ...to }, dur: d / (eff / 60) * 1000, lit: lit && !jog, s, jog, rapid: feed === null });
    if (this.state === 'Idle') this.state = jog ? 'Jog' : 'Run';
  }

  tick() {
    const now = performance.now();
    let dt = (now - this.lastTick) * this.speed; this.lastTick = now;
    while (dt > 0 && !this.hold) {
      if (!this.active) {
        this.active = this.planner.shift() || null;
        if (!this.active) break;
        this.active.t = 0;
        this.processRx();
      }
      const b = this.active;
      if (b.callback) { b.callback(); this.active = null; this.processRx(); continue; }
      if (b.dwell !== undefined) { b.t += dt; if (b.t >= b.dwell) { dt = b.t - b.dwell; this.active = null; } else dt = 0; continue; }
      const remain = b.dur - b.t;
      const k = b.jog ? 1 : (b.rapid ? this.ov.rapid : this.ov.feed) / 100;
      const step = Math.min(dt * k, remain);
      b.t += step; dt -= step / k;
      const f = b.dur > 0 ? Math.min(1, b.t / b.dur) : 1;
      this.pos = { x: b.from.x + (b.to.x - b.from.x) * f, y: b.from.y + (b.to.y - b.from.y) * f, z: b.from.z + (b.to.z - b.from.z) * f };
      if (f >= 1) {
        if (b.lit) this.log.burns.push([b.from.x, b.from.y, b.to.x, b.to.y, b.s]);
        this.active = null;
        this.processRx();
      }
    }
    if (!this.active && !this.planner.length && (this.state === 'Run' || this.state === 'Jog')) this.state = 'Idle';
  }

  statusLine() {
    const p = this.pos, w = this.workPos();
    const f3 = v => v.toFixed(3);
    if (this.v09) return `<${this.state},MPos:${f3(p.x)},${f3(p.y)},${f3(p.z)},WPos:${f3(w.x)},${f3(w.y)},${f3(w.z)}>`;
    const feed = this.active && this.active.dur ? Math.round(Math.hypot(this.active.to.x - this.active.from.x, this.active.to.y - this.active.from.y) / (this.active.dur / 60000)) : 0;
    const st = this.state === 'Hold' ? 'Hold:0' : this.state;
    const pn = this.probeSignal() ? '|Pn:P' : '';
    return `<${st}|MPos:${f3(p.x)},${f3(p.y)},${f3(p.z)}|FS:${feed},${this.modal.spindle ? this.modal.s : 0}${pn}|Ov:${this.ov.feed},${this.ov.rapid},${this.ov.spindle}|WCO:${f3(this.wco.x)},${f3(this.wco.y)},${f3(this.wco.z)}>`;
  }

  dollar(up) {
    if (up === '$$') {
      for (const [k, v] of Object.entries(this.settings)) this.emit(`$${k}=${v}\r\n`);
      return this.ok();
    }
    if (up === '$I') {
      this.emit(this.v09 ? `[${this.version}.20160303:]\r\n` : `[VER:${this.version}.20190825:]\r\n[OPT:V,15,128]\r\n`);
      return this.ok();
    }
    if (up === '$G') { this.emit(`[${this.v09 ? '' : 'GC:'}G${this.modal.motion} G54 G17 G21 G${this.modal.abs ? 90 : 91} G94 M${this.modal.spindle || 5} M9 T0 F${this.modal.f} S${this.modal.s}]\r\n`); return this.ok(); }
    if (up === '$X') { if (this.state === 'Alarm') this.state = 'Idle'; this.emit(this.v09 ? '[Caution: Unlocked]\r\n' : '[MSG:Caution: Unlocked]\r\n'); return this.ok(); }
    if (up === '$H') {
      if (!this.settings[22]) return this.err(5, 'Setting disabled');
      this.state = 'Home'; this.pendingOk = 'home';
      const from = { ...this.pos };
      this.planner.push({ from, to: { x: 0, y: 0, z: 0 }, dur: Math.max(800, Math.hypot(from.x, from.y, from.z) / (this.settings[25] / 60) * 1000), lit: false, s: 0, jog: true });
      this.planner.push({ callback: () => { this.pos = { x: 0, y: 0, z: 0 }; this.state = 'Idle'; this.pendingOk = null; this.ok(); } });
      return;
    }
    if (up.startsWith('$J=')) {
      if (this.v09) return this.err(20, 'Unsupported command');
      if (this.state === 'Alarm') return this.err(9, 'Alarm lock');
      const body = up.slice(3);
      const words = body.match(/[A-Z][-+]?[\d.]+/g) || [];
      let rel = false, f = 1000; const t = {};
      for (const w of words) { const L = w[0], v = parseFloat(w.slice(1)); if (L === 'G' && v === 91) rel = true; if (L === 'G' && v === 53) { /* machine */ } if ('XYZ'.includes(L)) t[L.toLowerCase()] = v; if (L === 'F') f = v; }
      const wp = this.targetWork();
      const to = { x: (t.x !== undefined ? (rel ? wp.x + t.x : t.x) : wp.x) + this.wco.x, y: (t.y !== undefined ? (rel ? wp.y + t.y : t.y) : wp.y) + this.wco.y, z: (t.z !== undefined ? (rel ? wp.z + t.z : t.z) : wp.z) + this.wco.z };
      this.queueMove(to, f, true);
      return this.ok();
    }
    const m = /^\$(\d+)=([-\d.]+)$/.exec(up);
    if (m) { this.settings[m[1]] = parseFloat(m[2]); return this.ok(); }
    if (up === '$' ) { this.emit('[HLP:$$ $# $G $I $N $x=val $Nx=line $J=line $SLP $C $X $H ~ ! ? ctrl-x]\r\n'); return this.ok(); }
    if (up === '$#') { this.emit(`[G54:${this.wco.x.toFixed(3)},${this.wco.y.toFixed(3)},${this.wco.z.toFixed(3)}]\r\n`); return this.ok(); }
    return this.err(3, 'Invalid statement');
  }
}
