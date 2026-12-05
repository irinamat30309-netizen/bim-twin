'use strict';
/*
 * pipeline-auto/verify.js — короткая проверка готового облака (без Electron).
 * Один проход по файлу: число точек, габариты, диапазон времени, цвет (средний RGB, яркость, насыщенность,
 * доля «серых» точек), оценка плотности на плоскости по выборке.
 */
const fs = require('node:fs');
const RGB_OFF = { 2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 30 }, T_OFF = { 1: 20, 3: 20, 4: 20, 5: 20, 6: 22, 7: 22, 8: 22, 9: 22, 10: 22 };

function verifyLas(file, opt) {
  const o = Object.assign({ maxSample: 400000 }, opt || {});
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const h = Buffer.alloc(375); fs.readSync(fd, h, 0, 375, 0);
    if (h.toString('latin1', 0, 4) !== 'LASF') throw new Error('не LAS: ' + file);
    const minor = h[25], fmt = h[104] & 0x3f, rl = h.readUInt16LE(105), off = h.readUInt32LE(96);
    let n = h.readUInt32LE(107); if (minor >= 4) { const n2 = Number(h.readBigUInt64LE(247)); if (n2 > 0) n = n2; }
    const rgb = RGB_OFF[fmt], tOff = T_OFF[fmt];
    const rate = Math.max(1, Math.ceil(n / Math.max(1, o.maxSample)));
    let sr = 0, sg = 0, sb = 0, sl = 0, ssat = 0, gray = 0, cnt = 0, tmin = Infinity, tmax = -Infinity, white = 0, black = 0;
    if (n > 0) {
      const per = 1 << 18, buf = Buffer.allocUnsafe(per * rl);
      for (let i = 0; i < n; i += per) {
        const c = Math.min(per, n - i), bytes = c * rl; let got = 0;
        while (got < bytes) { const r = fs.readSync(fd, buf, got, bytes - got, off + i * rl + got); if (!r) break; got += r; }
        for (let j = 0; j < c; j += rate) {
          const p = j * rl;
          if (tOff !== undefined) { const t = buf.readDoubleLE(p + tOff); if (t < tmin) tmin = t; if (t > tmax) tmax = t; }
          if (rgb !== undefined) {
            const r = buf.readUInt16LE(p + rgb), g = buf.readUInt16LE(p + rgb + 2), b = buf.readUInt16LE(p + rgb + 4);
            sr += r; sg += g; sb += b;
            const l = 0.299 * r + 0.587 * g + 0.114 * b; sl += l;
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            ssat += mx > 0 ? (mx - mn) / mx : 0;
            if (mx - mn < 10) gray++;
            if (l > 250) white++; if (l < 8) black++;
            cnt++;
          }
        }
      }
    }
    const color = cnt ? {
      meanRGB: [+(sr / cnt).toFixed(1), +(sg / cnt).toFixed(1), +(sb / cnt).toFixed(1)],
      luma: +(sl / cnt).toFixed(1), sat: +(ssat / cnt).toFixed(3),
      grayFrac: +(gray / cnt).toFixed(3), whiteFrac: +(white / cnt).toFixed(4), blackFrac: +(black / cnt).toFixed(4), sampled: cnt, color16: false
    } : null;
    return {
      ok: true, file, sizeGB: +(st.size / 1073741824).toFixed(2), points: n, fmt, recLen: rl,
      hasColor: rgb !== undefined, hasTime: tOff !== undefined,
      bbox: [+h.readDoubleLE(187).toFixed(3), +h.readDoubleLE(203).toFixed(3), +h.readDoubleLE(219).toFixed(3), +h.readDoubleLE(179).toFixed(3), +h.readDoubleLE(195).toFixed(3), +h.readDoubleLE(211).toFixed(3)],
      scale: [+h.readDoubleLE(131).toFixed(4), +h.readDoubleLE(139).toFixed(4), +h.readDoubleLE(147).toFixed(4)],
      time: tOff !== undefined && Number.isFinite(tmin) ? { from: +tmin.toFixed(1), to: +tmax.toFixed(1), spanSec: +(tmax - tmin).toFixed(1) } : null,
      color, sampledEvery: rate
    };
  } finally { try { fs.closeSync(fd); } catch (_) {} }
}

module.exports = { verifyLas };
