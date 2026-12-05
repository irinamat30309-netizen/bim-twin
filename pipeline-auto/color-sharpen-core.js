'use strict';
/*
 * pipeline-auto/color-sharpen-core.js — СВОЯ доводка ЦВЕТА (не геометрии): локальный контраст и шарпинг
 * цветовой текстуры по 3D-окрестности точек. Задача: поднять цветовое разрешение после покраски по фото
 * (recolor-core усредняет лучшие виды и делает денойз/заполнение — цвет становится мягче, чем у эталона),
 * не трогая ни одну координату точки.
 *
 * Как: плитка облака раскладывается в 3D-ячейки радиуса R (5–7 мм) со средним цветом и разбросом.
 * Для каждой точки:   mu = среднее цвета окрестности, sd = локальный разброс (текстура).
 *   boost = 1 + amount * min(1, sd/edgeRef)     — на плоском (sd мало) почти не усиливаем, на границах/текстуре — сильнее
 *   c' = mu + (c - mu) * boost                  — неинвентивная резкость: амплитуда только существующих деталей
 *   + опционально насыщенность: c' = luma + (c' - luma) * satGain
 * Опции: radius (0.006), amount (1.0), edgeRef (10), satGain (1.0), passes (1), minNb (2), clamp (255/65535),
 *        lumaGain (1.0), mode ('adaptive'|'unsharp').
 * Геометрия, время, классы — не меняются; меняются только поля RGB записи LAS.
 * Зависимости: node:fs / node:path. Временные файлы удаляются всегда.
 */
const fs = require('node:fs');
const path = require('node:path');

const RGB_OFF = { 2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 30 };
const T_OFF = { 1: 20, 3: 20, 4: 20, 5: 20, 6: 22, 7: 22, 8: 22, 9: 22, 10: 22 };
const DEF = { radius: 0.006, amount: 1.0, edgeRef: 10, satGain: 1.0, lumaGain: 1.0, passes: 1, minNb: 2,
  mode: 'adaptive', tilePts: 2.0e6, halo: 0.02, maxSample: 0 };

function readHeader(fd) {
  const h = Buffer.alloc(375); fs.readSync(fd, h, 0, 375, 0);
  if (h.toString('latin1', 0, 4) !== 'LASF') throw new Error('файл не LAS');
  if (h[104] & 0x80) throw new Error('сжатый LAS (LAZ) не поддерживается');
  const minor = h[25], off = h.readUInt32LE(96), fmt = h[104] & 0x3f, rl = h.readUInt16LE(105);
  let n = h.readUInt32LE(107); if (minor >= 4) { const n2 = Number(h.readBigUInt64LE(247)); if (n2 > 0) n = n2; }
  return { minor, off, fmt, rl, n, rgb: RGB_OFF[fmt],
    sx: h.readDoubleLE(131), sy: h.readDoubleLE(139), sz: h.readDoubleLE(147), ox: h.readDoubleLE(155), oy: h.readDoubleLE(163), oz: h.readDoubleLE(171),
    maxX: h.readDoubleLE(179), minX: h.readDoubleLE(187), maxY: h.readDoubleLE(195), minY: h.readDoubleLE(203), maxZ: h.readDoubleLE(211), minZ: h.readDoubleLE(219) };
}
function scan(fd, H, cb, per) {
  per = per || (1 << 19); const buf = Buffer.allocUnsafe(per * H.rl);
  for (let i = 0; i < H.n; i += per) {
    const c = Math.min(per, H.n - i), bytes = c * H.rl; let got = 0;
    while (got < bytes) { const r = fs.readSync(fd, buf, got, bytes - got, H.off + i * H.rl + got); if (!r) throw new Error('файл LAS обрезан'); got += r; }
    cb(buf, i, c);
  }
}

/** Обработка одной плитки: только цвет. X — xyz подряд, C — RGB (Float32), own — своя точка. */
function sharpenTile(X, C, own, n, o) {
  const s = o._scale || 1;   // 1 для 8-бит, 256 для 16-бит (порог edgeRef в 8-битных единицах)
  const R = o.radius, cell = R, inv = 1 / cell;
  let mnx = Infinity, mny = Infinity, mnz = Infinity;
  for (let i = 0; i < n; i++) { const x = X[i * 3], y = X[i * 3 + 1], z = X[i * 3 + 2]; if (x < mnx) mnx = x; if (y < mny) mny = y; if (z < mnz) mnz = z; }
  const map = new Map(), cid = new Int32Array(n);
  let m = 0;
  for (let i = 0; i < n; i++) {
    const ix = Math.floor((X[i * 3] - mnx) * inv), iy = Math.floor((X[i * 3 + 1] - mny) * inv), iz = Math.floor((X[i * 3 + 2] - mnz) * inv);
    const k = ix + 1000003 * (iy + 1000003 * iz); let j = map.get(k);
    if (j === undefined) { j = m++; map.set(k, j); }
    cid[i] = j;
  }
  const sum = new Float64Array(m * 4), sum2 = new Float64Array(m), cnt = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const b = cid[i] * 4; const r = C[i * 3], g = C[i * 3 + 1], bl = C[i * 3 + 2];
    sum[b] += r; sum[b + 1] += g; sum[b + 2] += bl; cnt[cid[i]]++;
    const l = 0.299 * r + 0.587 * g + 0.114 * bl; sum2[cid[i]] += l * l;
  }
  const cellList = new Int32Array(n);   // обратная карта: для каждого i его ячейка уже в cid; нужен доступ к ключу ячейки для 27-поиска
  // восстановить ключи ячеек (через первый встретившийся индекс)
  const cellKey = new Float64Array(m).fill(-1);
  for (let i = 0; i < n; i++) if (cellKey[cid[i]] < 0) { const ix = Math.floor((X[i * 3] - mnx) * inv), iy = Math.floor((X[i * 3 + 1] - mny) * inv), iz = Math.floor((X[i * 3 + 2] - mnz) * inv); cellKey[cid[i]] = ix + 1000003 * (iy + 1000003 * iz); }
  // соседи по 27 ячейкам: сумма цвета и число точек
  const ns = new Float64Array(m * 4), nn = new Int32Array(m);
  for (let j = 0; j < m; j++) {
    const k = cellKey[j]; if (k < 0) continue;
    const ix = k % 1000003, rest = (k - ix) / 1000003, iy = rest % 1000003, iz = (rest - iy) / 1000003;
    let sr = 0, sg = 0, sb = 0, sn = 0, sl2 = 0;
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const q = map.get((ix + dx) + 1000003 * ((iy + dy) + 1000003 * (iz + dz))); if (q === undefined) continue;
      const b = q * 4, c = cnt[q]; if (!c) continue;
      sr += sum[b]; sg += sum[b + 1]; sb += sum[b + 2]; sn += c; sl2 += sum2[q];
    }
    if (sn) { ns[j * 4] = sr / sn; ns[j * 4 + 1] = sg / sn; ns[j * 4 + 2] = sb / sn; ns[j * 4 + 3] = Math.sqrt(Math.max(0, sl2 / sn - (0.299 * sr / sn + 0.587 * sg / sn + 0.114 * sb / sn) ** 2)); }
    nn[j] = sn;
  }
  const out = new Float32Array(n * 3);
  const cl = o._clamp || 255;
  for (let i = 0; i < n; i++) {
    const j = cid[i], b = j * 4;
    if (!own[i] || nn[j] < o.minNb) { out[i * 3] = C[i * 3]; out[i * 3 + 1] = C[i * 3 + 1]; out[i * 3 + 2] = C[i * 3 + 2]; continue; }
    const mur = ns[b], mug = ns[b + 1], mub = ns[b + 2], sd = ns[b + 3];
    let boost;
    if (o.mode === 'unsharp') boost = 1 + o.amount;
    else boost = 1 + o.amount * Math.min(1, sd / Math.max(1e-6, o.edgeRef * s));
    const r0 = C[i * 3], g0 = C[i * 3 + 1], b0 = C[i * 3 + 2];
    let r = mur + (r0 - mur) * boost, g = mug + (g0 - mug) * boost, bl = mub + (b0 - mub) * boost;
    if (o.satGain !== 1) { const l = 0.299 * r + 0.587 * g + 0.114 * bl; r = l + (r - l) * o.satGain; g = l + (g - l) * o.satGain; bl = l + (bl - l) * o.satGain; }
    if (o.lumaGain !== 1) { r *= o.lumaGain; g *= o.lumaGain; bl *= o.lumaGain; }
    out[i * 3] = r < 0 ? 0 : (r > cl ? cl : r);
    out[i * 3 + 1] = g < 0 ? 0 : (g > cl ? cl : g);
    out[i * 3 + 2] = bl < 0 ? 0 : (bl > cl ? cl : bl);
  }
  return out;
}

/** sharpenColor(src, dst, opt, onProgress) -> { points, changed, passes, ms } */
function sharpenColor(src, dst, opt, onProgress) {
  const o = Object.assign({}, DEF, opt || {});
  const prog = typeof onProgress === 'function' ? onProgress : () => {};
  const t0 = Date.now();
  const fd = fs.openSync(src, 'r');
  let ofd = null, tmp = null;
  try {
    const H = readHeader(fd), N = H.n, rl = H.rl;
    if (H.rgb === undefined) throw new Error('в облаке нет цвета (LAS без RGB)');
    if (!(N > 0)) { ofd = fs.openSync(dst, 'w+'); const hb = Buffer.alloc(H.off); fs.readSync(fd, hb, 0, H.off, 0); fs.writeSync(ofd, hb, 0, H.off, 0); fs.closeSync(ofd); ofd = null; return { points: 0, changed: 0, passes: 0, ms: Date.now() - t0 }; }
    tmp = fs.mkdtempSync(path.join(o.tmpDir || path.dirname(path.resolve(dst)), '.bimtwin-sharpen-'));
    // --- плитки по 1 м
    const CS = 1, x0 = Math.floor(H.minX) - 1, y0 = Math.floor(H.minY) - 1, ncx = Math.ceil(H.maxX - x0) + 2, ncy = Math.ceil(H.maxY - y0) + 2;
    if (!(ncx > 0 && ncy > 0) || ncx * ncy > 64e6) throw new Error('габариты в заголовке LAS некорректны');
    const cnt = new Float64Array(ncx * ncy);
    scan(fd, H, (b, first, c) => {
      for (let j = 0, p = 0; j < c; j++, p += rl) {
        const x = b.readInt32LE(p) * H.sx + H.ox, y = b.readInt32LE(p + 4) * H.sy + H.oy;
        let cx = Math.floor((x - x0) / CS), cy = Math.floor((y - y0) / CS); if (cx < 0) cx = 0; else if (cx >= ncx) cx = ncx - 1; if (cy < 0) cy = 0; else if (cy >= ncy) cy = ncy - 1;
        cnt[cy * ncx + cx]++;
      }
      prog(0.05 * (first + c) / N, 'Цветовая доводка: разметка плиток…');
    });
    const tiles = [], tileOf = new Int32Array(ncx * ncy).fill(-1);
    const sumRect = (a, b2, c2, d) => { let s = 0; for (let y = b2; y < d; y++) for (let x = a; x < c2; x++) s += cnt[y * ncx + x]; return s; };
    const split = (a, b2, c2, d, s) => {
      if (s === 0) return;
      if (s <= o.tilePts || (c2 - a <= 1 && d - b2 <= 1)) { const id = tiles.length; tiles.push({ a, b: b2, c: c2, d, n: s }); for (let y = b2; y < d; y++) for (let x = a; x < c2; x++) tileOf[y * ncx + x] = id; return; }
      if (c2 - a >= d - b2) { const mid = (a + c2) >> 1, s1 = sumRect(a, b2, mid, d); split(a, b2, mid, d, s1); split(mid, b2, c2, d, s - s1); }
      else { const mid = (b2 + d) >> 1, s1 = sumRect(a, b2, c2, mid); split(a, b2, c2, mid, s1); split(a, mid, c2, d, s - s1); }
    };
    split(0, 0, ncx, ncy, N);
    const halo = o.halo, RS = rl + 1, bufs = tiles.map(() => null), fill = new Int32Array(tiles.length);
    const BUF = Math.max(RS * 8192, Math.min(1 << 20, Math.floor((160 << 20) / Math.max(1, tiles.length))));
    const flush = (t) => { if (!fill[t]) return; fs.appendFileSync(path.join(tmp, t + '.bin'), bufs[t].subarray(0, fill[t])); fill[t] = 0; };
    const put = (t, b, p, flag) => { if (!bufs[t]) bufs[t] = Buffer.allocUnsafe(BUF - (BUF % RS)); if (fill[t] + RS > bufs[t].length) flush(t); b.copy(bufs[t], fill[t], p, p + rl); bufs[t][fill[t] + rl] = flag; fill[t] += RS; };
    const near = new Int32Array(8);
    scan(fd, H, (b, first, c) => {
      for (let j = 0, p = 0; j < c; j++, p += rl) {
        const x = b.readInt32LE(p) * H.sx + H.ox, y = b.readInt32LE(p + 4) * H.sy + H.oy;
        const fx = (x - x0) / CS, fy = (y - y0) / CS; let cx = Math.floor(fx), cy = Math.floor(fy); if (cx < 0) cx = 0; else if (cx >= ncx) cx = ncx - 1; if (cy < 0) cy = 0; else if (cy >= ncy) cy = ncy - 1;
        const tc = tileOf[cy * ncx + cx]; put(tc, b, p, 0);
        const ux = fx - cx, uy = fy - cy, lx = ux < halo ? -1 : (ux > 1 - halo ? 1 : 0), ly = uy < halo ? -1 : (uy > 1 - halo ? 1 : 0);
        if (lx || ly) {
          let q2 = 0;
          for (const [dx, dy] of [[lx, 0], [0, ly], [lx, ly]]) {
            if (!dx && !dy) continue; const X2 = cx + dx, Y2 = cy + dy; if (X2 < 0 || Y2 < 0 || X2 >= ncx || Y2 >= ncy) continue;
            const t2 = tileOf[Y2 * ncx + X2]; if (t2 < 0 || t2 === tc) continue; let dup = false; for (let z = 0; z < q2; z++) if (near[z] === t2) dup = true; if (dup) continue; near[q2++] = t2; put(t2, b, p, 1);
          }
        }
      }
      prog(0.05 + 0.20 * (first + c) / N, 'Цветовая доводка: раскладка по плиткам…');
    });
    for (let t = 0; t < tiles.length; t++) { flush(t); bufs[t] = null; }
    const hdr = Buffer.alloc(H.off); fs.readSync(fd, hdr, 0, H.off, 0);
    ofd = fs.openSync(dst, 'w+'); fs.writeSync(ofd, hdr, 0, H.off, 0);
    let wpos = H.off, out = 0, changed = 0, done = 0;
    const OB = Buffer.allocUnsafe(rl * 32768); let ofill = 0;
    const flushOut = () => { if (ofill) { fs.writeSync(ofd, OB, 0, ofill, wpos); wpos += ofill; ofill = 0; } };
    for (let t = 0; t < tiles.length; t++) {
      const f = path.join(tmp, t + '.bin');
      if (!fs.existsSync(f)) continue;
      const B = fs.readFileSync(f); fs.unlinkSync(f);
      const nrec = Math.floor(B.length / RS); if (!nrec) continue;
      const X = new Float64Array(nrec * 3), C = new Float32Array(nrec * 3), own = new Uint8Array(nrec);
      let nOwn = 0;
      for (let i = 0, p = 0; i < nrec; i++, p += RS) {
        X[i * 3] = B.readInt32LE(p) * H.sx + H.ox; X[i * 3 + 1] = B.readInt32LE(p + 4) * H.sy + H.oy; X[i * 3 + 2] = B.readInt32LE(p + 8) * H.sz + H.oz;
        C[i * 3] = B.readUInt16LE(p + H.rgb); C[i * 3 + 1] = B.readUInt16LE(p + H.rgb + 2); C[i * 3 + 2] = B.readUInt16LE(p + H.rgb + 4);
        if (!B[p + rl]) { own[i] = 1; nOwn++; }
      }
      if (!nOwn) continue;
      let cur = C;
      const passes = Math.max(1, o.passes | 0);
      for (let ps = 0; ps < passes; ps++) cur = sharpenTile(X, cur, own, nrec, o);
      for (let i = 0, p = 0; i < nrec; i++, p += RS) {
        if (!own[i]) continue;
        if (ofill + rl > OB.length) flushOut();
        B.copy(OB, ofill, p, p + rl);
        for (let a = 0; a < 3; a++) { let v = Math.round(cur[i * 3 + a]); if (v < 0) v = 0; else if (v > 65535) v = 65535; OB.writeUInt16LE(v, ofill + H.rgb + a * 2); }
        ofill += rl; out++;
      }
      done += nOwn;
      prog(0.25 + 0.74 * done / Math.max(1, N), 'Цветовая доводка: локальный контраст… ' + Math.round(100 * done / Math.max(1, N)) + '%');
    }
    flushOut();
    const H2 = Buffer.alloc(H.off); fs.readSync(ofd, H2, 0, H.off, 0); H2.writeUInt32LE(Math.min(out, 0xffffffff), 107); fs.writeSync(ofd, H2, 0, H.off, 0);
    fs.closeSync(ofd); ofd = null;
    prog(1, 'Цветовая доводка: готово');
    return { points: N, written: out, changed, passes: Math.max(1, o.passes | 0), ms: Date.now() - t0 };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    if (ofd !== null) { try { fs.closeSync(ofd); } catch (_) {} }
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }
  }
}

module.exports = { sharpenColor, sharpenTile, readHeader, DEF };