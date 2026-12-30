// PostScript Type 1 fonts (.pfb binary, .pfa text): the older font files many font libraries still hold.
// parseType1 returns a small font object with the parts the text code uses, shaped like an opentype.js font:
// unitsPerEm, names, charToGlyph / charToGlyphIndex / glyphByIndex / stringToGlyphs, getKerningValue,
// and glyphs with advanceWidth, getPath(x, y, fontSize) and getBoundingBox().

const STD = {}; // StandardEncoding: code -> glyph name (used by fonts that say "StandardEncoding" and by accented letters)
[[32, 'space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde'],
  [161, 'exclamdown cent sterling fraction yen florin section currency quotesingle quotedblleft guillemotleft guilsinglleft guilsinglright fi fl'],
  [177, 'endash dagger daggerdbl periodcentered'], [182, 'paragraph bullet quotesinglbase quotedblbase quotedblright guillemotright ellipsis perthousand'],
  [191, 'questiondown'], [193, 'grave acute circumflex tilde macron breve dotaccent dieresis'], [202, 'ring cedilla'], [205, 'hungarumlaut ogonek caron emdash'],
  [225, 'AE'], [227, 'ordfeminine'], [232, 'Lslash Oslash OE ordmasculine'], [241, 'ae'], [245, 'dotlessi'], [248, 'lslash oslash oe germandbls'],
].forEach(([c0, names]) => names.split(' ').forEach((n, i) => { STD[c0 + i] = n; }));

// Glyph name -> Unicode for the letters, figures and signs people type (the rest come from uniXXXX names).
const AGL = {};
for (let c = 33; c < 127; c++) if (STD[c]) AGL[STD[c]] = c;
AGL.quotesingle = 39; AGL.grave = 96; AGL.quoteright = 0x2019; AGL.quoteleft = 0x2018; AGL.space = 32; AGL.nbspace = 0xa0; AGL.sfthyphen = 0xad;
'exclamdown cent sterling currency yen brokenbar section dieresis copyright ordfeminine guillemotleft logicalnot - registered macron degree plusminus twosuperior threesuperior acute mu paragraph periodcentered cedilla onesuperior ordmasculine guillemotright onequarter onehalf threequarters questiondown Agrave Aacute Acircumflex Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis Igrave Iacute Icircumflex Idieresis Eth Ntilde Ograve Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn germandbls agrave aacute acircumflex atilde adieresis aring ae ccedilla egrave eacute ecircumflex edieresis igrave iacute icircumflex idieresis eth ntilde ograve oacute ocircumflex otilde odieresis divide oslash ugrave uacute ucircumflex udieresis yacute thorn ydieresis'
  .split(' ').forEach((n, i) => { if (n !== '-') AGL[n] = 0xa1 + i; });
Object.assign(AGL, {
  quotesinglbase: 0x201a, quotedblleft: 0x201c, quotedblright: 0x201d, quotedblbase: 0x201e, endash: 0x2013, emdash: 0x2014, bullet: 0x2022,
  ellipsis: 0x2026, trademark: 0x2122, Euro: 0x20ac, dagger: 0x2020, daggerdbl: 0x2021, perthousand: 0x2030, florin: 0x192, circumflex: 0x2c6,
  tilde: 0x2dc, Scaron: 0x160, scaron: 0x161, OE: 0x152, oe: 0x153, Zcaron: 0x17d, zcaron: 0x17e, Ydieresis: 0x178, dotlessi: 0x131,
  fi: 0xfb01, fl: 0xfb02, guilsinglleft: 0x2039, guilsinglright: 0x203a, Lslash: 0x141, lslash: 0x142, minus: 0x2212, fraction: 0x2044,
  ring: 0x2da, caron: 0x2c7, breve: 0x2d8, dotaccent: 0x2d9, hungarumlaut: 0x2dd, ogonek: 0x2db,
});
// Windows code page 1252 (what old symbol fonts' codes mean when typed on a Windows keyboard)
const CP1252 = { 128: 0x20ac, 130: 0x201a, 131: 0x192, 132: 0x201e, 133: 0x2026, 134: 0x2020, 135: 0x2021, 136: 0x2c6, 137: 0x2030, 138: 0x160, 139: 0x2039, 140: 0x152, 142: 0x17d, 145: 0x2018, 146: 0x2019, 147: 0x201c, 148: 0x201d, 149: 0x2022, 150: 0x2013, 151: 0x2014, 152: 0x2dc, 153: 0x2122, 154: 0x161, 155: 0x203a, 156: 0x153, 158: 0x17e, 159: 0x178 };

function unicodeOf(name) {
  if (AGL[name] !== undefined) return AGL[name];
  let m = /^uni([0-9A-Fa-f]{4})/.exec(name); if (m) return parseInt(m[1], 16);
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name); if (m) return parseInt(m[1], 16);
  return undefined;
}

const latin1 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)); return s; };

/** Is this a Type 1 font file? */
export function isType1(bytes) {
  if (bytes[0] === 0x80 && bytes[1] === 1) return true;
  const head = latin1(bytes.subarray(0, 32));
  return /^%!(PS-AdobeFont|FontType1)/.test(head);
}

/** Split into the plain-text part and the encrypted part. */
function split(bytes) {
  if (bytes[0] === 0x80) {
    const clear = [], enc = []; let p = 0;
    while (p + 6 <= bytes.length && bytes[p] === 0x80) {
      const type = bytes[p + 1]; if (type === 3) break;
      const len = (bytes[p + 2] | bytes[p + 3] << 8 | bytes[p + 4] << 16 | bytes[p + 5] << 24) >>> 0;
      const seg = bytes.subarray(p + 6, Math.min(bytes.length, p + 6 + len)); p += 6 + len;
      if (type === 2) enc.push(seg); else if (!enc.length) clear.push(seg);
    }
    const join = a => { const out = new Uint8Array(a.reduce((n, s) => n + s.length, 0)); let o = 0; for (const s of a) { out.set(s, o); o += s.length; } return out; };
    return { clear: latin1(join(clear)), enc: join(enc) };
  }
  const text = latin1(bytes);
  const at = text.indexOf('eexec');
  if (at < 0) throw new Error('This Type 1 font has no outlines (no eexec part).');
  let p = at + 5; while (p < bytes.length && /\s/.test(text[p])) p++;
  const hexy = /^[0-9A-Fa-f]{4}/.test(text.slice(p, p + 4));
  if (!hexy) return { clear: text.slice(0, at), enc: bytes.subarray(p) };
  const out = new Uint8Array((bytes.length - p) >> 1); let n = 0, hi = -1;
  for (; p < bytes.length; p++) {
    const c = bytes[p], v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (v < 0) { if (c > 32) break; continue; }
    if (hi < 0) hi = v; else { out[n++] = hi << 4 | v; hi = -1; }
  }
  return { clear: text.slice(0, at), enc: out.subarray(0, n) };
}

function decrypt(data, r, skip) {
  const out = new Uint8Array(Math.max(0, data.length - skip));
  for (let i = 0; i < data.length; i++) {
    const c = data[i], plain = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    if (i >= skip) out[i - skip] = plain;
  }
  return out;
}

/** Read the names a Type 1 font gives itself, from its plain-text part only (cheap). */
export function type1Info(clearText) {
  const str = key => { const m = new RegExp('/' + key + '\\s*\\(((?:\\\\.|[^\\\\)])*)\\)').exec(clearText); return m ? m[1].replace(/\\(.)/g, '$1') : ''; };
  const fontName = (/\/FontName\s*\/([^\s/[\]{}()<>]+)/.exec(clearText) || [])[1] || '';
  const italicAngle = +((/\/ItalicAngle\s+(-?[\d.]+)/.exec(clearText) || [])[1] || 0);
  const family = str('FamilyName') || fontName.split('-')[0] || 'Type 1 font';
  const full = str('FullName') || fontName;
  const weight = str('Weight');
  const bold = /bold|black|heavy|demi|semibold/i.test(weight + ' ' + full);
  const italic = italicAngle !== 0 || /italic|oblique/i.test(full + ' ' + fontName);
  const style = [bold ? 'Bold' : '', italic ? 'Italic' : ''].filter(Boolean).join(' ') || 'Regular';
  return { family, style, fullName: full, postScriptName: fontName, italicAngle, weight };
}

export function parseType1(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (!isType1(bytes)) throw new Error('Not a Type 1 font.');
  const { clear, enc } = split(bytes);
  const info = type1Info(clear);
  const fm = /\/FontMatrix\s*[[{]\s*([-\d.eE]+)\s+([-\d.eE]+)\s+([-\d.eE]+)\s+([-\d.eE]+)/.exec(clear);
  const unitsPerEm = fm && +fm[1] > 0 ? Math.round(1 / +fm[1]) : 1000;

  // the encoding: code -> glyph name
  const encoding = {};
  const ei = clear.indexOf('/Encoding');
  const custom = ei >= 0 && !/^\/Encoding\s+StandardEncoding/.test(clear.slice(ei, ei + 40));
  if (custom) {
    const part = clear.slice(ei, clear.indexOf('readonly def', ei) > 0 ? clear.indexOf('readonly def', ei) : clear.indexOf(' def', ei + 60));
    for (const m of part.matchAll(/dup\s+(\d+)\s*\/([^\s/[\]{}()<>]+)\s+put/g)) encoding[+m[1]] = m[2];
  } else Object.assign(encoding, STD);

  // the private part: subroutines and the glyph programs
  const priv = decrypt(enc, 55665, 4);
  const text = latin1(priv);
  const lenIV = +((/\/lenIV\s+(-?\d+)/.exec(text) || [])[1] ?? 4);
  let p = 0;
  const ws = c => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
  const token = () => {
    while (p < priv.length && ws(priv[p])) p++;
    const s = p;
    if (priv[p] === 0x2f) p++;           // a /name
    while (p < priv.length && !ws(priv[p]) && (p === s || ![0x2f, 0x5b, 0x5d, 0x7b, 0x7d, 0x28, 0x29].includes(priv[p]))) p++;
    return text.slice(s, p);
  };
  const program = len => {
    p++;                                 // the single space after RD / -|
    const raw = priv.subarray(p, p + len); p += len;
    return lenIV < 0 ? raw : decrypt(raw, 4330, lenIV);
  };
  const subrs = [];
  const si = text.indexOf('/Subrs');
  if (si >= 0) {
    p = si + 6;
    const count = parseInt(token(), 10) || 0;
    for (let k = 0; k < count && p < priv.length; k++) {
      let t; do { t = token(); } while (t && t !== 'dup' && p < priv.length);
      if (t !== 'dup') break;
      const idx = parseInt(token(), 10), len = parseInt(token(), 10); token();
      if (!(len >= 0)) break;
      subrs[idx] = program(len);
    }
  }
  const ci = text.indexOf('/CharStrings', si >= 0 ? p : 0);
  if (ci < 0) throw new Error('This Type 1 font has no letters (no CharStrings).');
  p = ci + 12;
  const nGlyphs = parseInt(token(), 10) || 0;
  const programs = new Map();
  for (let guard = 0; guard < nGlyphs * 8 + 64 && p < priv.length && programs.size < nGlyphs; guard++) {
    const t = token();
    if (t === 'end' || !t) break;
    if (t[0] !== '/') continue;
    const len = parseInt(token(), 10); token();
    if (!(len >= 0)) break;
    programs.set(t.slice(1), program(len));
  }
  if (!programs.size) throw new Error('This Type 1 font has no letters.');

  const names = [...programs.keys()];
  const indexOf = new Map(names.map((n, i) => [n, i + 1])); // 0 is the "missing letter" glyph
  const cmap = new Map();
  for (const n of names) { const u = unicodeOf(n); if (u !== undefined && !cmap.has(u)) cmap.set(u, indexOf.get(n)); }
  for (const [code, n] of Object.entries(encoding)) {
    if (!indexOf.has(n)) continue;
    const c = +code, u = CP1252[c] || c;
    if (!cmap.has(u)) cmap.set(u, indexOf.get(n));
    if (!cmap.has(0xf000 + c)) cmap.set(0xf000 + c, indexOf.get(n));
  }

  const cache = new Map();
  const outline = name => {
    if (cache.has(name)) return cache.get(name);
    cache.set(name, { cmds: [], width: 0 });      // guards against accents that refer back to themselves
    const g = runCharstring(programs.get(name), subrs, base => outline(STD[base] || ''));
    cache.set(name, g);
    return g;
  };
  const glyphs = [null];
  const glyphByIndex = i => {
    if (glyphs[i]) return glyphs[i];
    const name = names[i - 1];
    const g = name ? outline(name) : { cmds: [], width: unitsPerEm / 2 };
    return (glyphs[i] = makeGlyph(i, name || '.notdef', g, unitsPerEm));
  };
  glyphs[0] = makeGlyph(0, '.notdef', programs.has('.notdef') ? outline('.notdef') : { cmds: [], width: unitsPerEm / 2 }, unitsPerEm);
  const charToGlyphIndex = ch => cmap.get(String(ch).codePointAt(0)) || 0;
  return {
    type1: true, outlinesFormat: 'type1', unitsPerEm, numGlyphs: names.length,
    names: { fontFamily: { en: info.family }, fontSubfamily: { en: info.style }, fullName: { en: info.fullName }, postScriptName: { en: info.postScriptName } },
    tables: {},
    hasCode: code => cmap.has(code),
    codeToIndex: code => cmap.get(code) || 0,
    charToGlyphIndex,
    charToGlyph: ch => glyphByIndex(charToGlyphIndex(ch)),
    glyphByIndex,
    stringToGlyphs: s => Array.from(s, ch => glyphByIndex(charToGlyphIndex(ch))),
    getKerningValue: () => 0,
  };
}

function makeGlyph(index, name, g, upem) {
  return {
    index, name, advanceWidth: g.width,
    getPath(x = 0, y = 0, size = 72) {
      const k = size / upem;
      const commands = g.cmds.map(c => {
        const o = { type: c.type };
        if (c.type !== 'Z') { o.x = x + c.x * k; o.y = y - c.y * k; }
        if (c.type === 'C') { o.x1 = x + c.x1 * k; o.y1 = y - c.y1 * k; o.x2 = x + c.x2 * k; o.y2 = y - c.y2 * k; }
        return o;
      });
      return { commands };
    },
    getBoundingBox() {
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      for (const c of g.cmds) for (const [px, py] of [[c.x, c.y], [c.x1, c.y1], [c.x2, c.y2]]) {
        if (px === undefined) continue;
        x1 = Math.min(x1, px); x2 = Math.max(x2, px); y1 = Math.min(y1, py); y2 = Math.max(y2, py);
      }
      return x1 <= x2 ? { x1, y1, x2, y2 } : { x1: 0, y1: 0, x2: 0, y2: 0 };
    },
  };
}

/** Run one Type 1 glyph program. accent(code) returns another glyph's outline (for accented letters). */
function runCharstring(code, subrs, accent) {
  const cmds = [];
  const stack = [], ps = [];
  let x = 0, y = 0, width = 0, sbx = 0, open = false, done = false;
  let flex = null;
  const close = () => { if (open) { cmds.push({ type: 'Z' }); open = false; } };
  const moveTo = (nx, ny) => { x = nx; y = ny; if (flex) return; close(); cmds.push({ type: 'M', x, y }); open = true; };
  const start = () => { if (!open) { cmds.push({ type: 'M', x, y }); open = true; } };
  const lineTo = (nx, ny) => { start(); x = nx; y = ny; cmds.push({ type: 'L', x, y }); };
  const curveTo = (x1, y1, x2, y2, nx, ny) => { start(); cmds.push({ type: 'C', x1, y1, x2, y2, x: nx, y: ny }); x = nx; y = ny; };
  const run = (cs, depth) => {
    if (!cs || depth > 12) return;
    for (let i = 0; i < cs.length && !done; i++) {
      const v = cs[i];
      if (v >= 32) {
        if (v <= 246) stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + cs[++i] + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - cs[++i] - 108);
        else { stack.push((cs[i + 1] << 24 | cs[i + 2] << 16 | cs[i + 3] << 8 | cs[i + 4])); i += 4; }
        continue;
      }
      switch (v) {
        case 1: case 3: stack.length = 0; break;                                   // stem hints
        case 4: moveTo(x, y + (stack.pop() || 0)); stack.length = 0; break;          // vmoveto
        case 5: { const dy = stack.pop(), dx = stack.pop(); lineTo(x + dx, y + dy); stack.length = 0; break; }
        case 6: lineTo(x + (stack.pop() || 0), y); stack.length = 0; break;          // hlineto
        case 7: lineTo(x, y + (stack.pop() || 0)); stack.length = 0; break;          // vlineto
        case 8: { const [a, b, c, d, e, f] = stack.splice(-6); curveTo(x + a, y + b, x + a + c, y + b + d, x + a + c + e, y + b + d + f); stack.length = 0; break; }
        case 9: close(); stack.length = 0; break;                                    // closepath
        case 10: { const n = stack.pop(); run(subrs[n], depth + 1); break; }           // callsubr
        case 11: return;                                                             // return
        case 12: {
          const e = cs[++i];
          if (e === 0 || e === 1 || e === 2) stack.length = 0;                        // dotsection, vstem3, hstem3
          else if (e === 6) {                                                        // seac: accented letter
            const [asb, adx, ady, bchar, achar] = stack.splice(-5); stack.length = 0;
            const base = accent(bchar), acc = accent(achar), dx = adx + sbx - asb;
            close();
            for (const c of base.cmds) cmds.push({ ...c });
            for (const c of acc.cmds) {
              const o = { ...c };
              if (o.type !== 'Z') { o.x += dx; o.y += ady; }
              if (o.type === 'C') { o.x1 += dx; o.y1 += ady; o.x2 += dx; o.y2 += ady; }
              cmds.push(o);
            }
            done = true;
          } else if (e === 7) { const [sx, sy, wx] = stack.splice(-4); sbx = sx; width = wx; x = sx; y = sy; stack.length = 0; } // sbw
          else if (e === 12) { const b = stack.pop(), a = stack.pop(); stack.push(a / b); }                                       // div
          else if (e === 16) {                                                       // callothersubr
            const num = stack.pop(), n = stack.pop() || 0, args = n > 0 ? stack.splice(-n) : [];
            if (num === 1) flex = [];
            else if (num === 2) { if (flex) flex.push([x, y]); }
            else if (num === 0 && flex) {
              const f = flex; flex = null;
              if (f.length >= 7) { curveTo(...f[1], ...f[2], ...f[3]); curveTo(...f[4], ...f[5], ...f[6]); }
              else if (f.length) lineTo(...f[f.length - 1]);
              ps.push(y, x);
            } else if (num === 3) ps.push(3);
            else for (let k = args.length - 1; k >= 0; k--) ps.push(args[k]);
          } else if (e === 17) stack.push(ps.length ? ps.pop() : 0);                  // pop
          else if (e === 33) { const ny = stack.pop(), nx = stack.pop(); x = nx; y = ny; stack.length = 0; } // setcurrentpoint
          else stack.length = 0;
          break;
        }
        case 13: { const [sx, wx] = stack.splice(-2); sbx = sx; width = wx; x = sx; y = 0; stack.length = 0; break; } // hsbw
        case 14: close(); done = true; break;                                        // endchar
        case 21: { const dy = stack.pop(), dx = stack.pop(); moveTo(x + dx, y + dy); stack.length = 0; break; }
        case 22: moveTo(x + (stack.pop() || 0), y); stack.length = 0; break;         // hmoveto
        case 30: { const [a, b, c, d] = stack.splice(-4); curveTo(x, y + a, x + b, y + a + c, x + b + d, y + a + c); stack.length = 0; break; } // vhcurveto
        case 31: { const [a, b, c, d] = stack.splice(-4); curveTo(x + a, y, x + a + b, y + c, x + a + b, y + c + d); stack.length = 0; break; } // hvcurveto
        default: stack.length = 0;
      }
    }
  };
  run(code, 0);
  close();
  return { cmds, width };
}
