'use strict';
/*
 * pipeline-auto/fill-core.js — СВОЁ уплотнение облака «между линиями сканера» (без Lixel, без Electron).
 *
 * ПРОБЛЕМА. У сырого лидара точки вдоль строки идут через 4–5 мм, а сами строки — через 8–10 мм. На рендере это
 * видно как полосы, в цифрах — ~31 тыс. точек/м² против ~81 тыс. у финальных облаков, 14–17 % пустых пикселей
 * 1 см против 4–5 %. Шумодав, сведение проходов и сглаживание этот рисунок НЕ убирают: нужно добавить точки
 * В ПЛОСКОСТИ поверхности, не изменив её форму.
 *
 * РЕШЕНИЕ (мост между соседними точками). Облако режется на плитки. В плитке:
 *   1) по ячейкам 5 см строится локальная плоскость (моменты + 27 соседей + Якоби): центр, нормаль, кривизна;
 *   2) точки плоских ячеек прижимаются к своей плоскости (тонкий слой, не дальше maxShift);
 *   3) в 3D-сетке ищутся пары соседних точек (расстояние <= maxGap). Пара годится, только если обе точки на
 *      одной плоскости (нормали согласованы, середина близка к обеим плоскостям) и участок плоский —
 *      кромки, углы, трубы, провода не размываются;
 *   4) на отрезке пары ставятся точки: короткий разрыв (<= gap1) — одна в середине; подлиннее — две (1/3 и 2/3),
 *      самый длинный — три. Так заделывается именно РАЗРЫВ МЕЖДУ СТРОКАМИ (8–10 мм), а не только вдоль строки;
 *   5) ячейка занятости 2,5 мм не даёт поставить две точки в одно место (ровная плотность, без комков);
 *      цвет новой точки — средний цвет концов, прочие поля LAS копируются у первой точки; точка лежит на отрезке
 *      между двумя настоящими точками поверхности, поэтому форма не меняется.
 * Зависимости — только node:fs / node:path. Временные файлы удаляются всегда.
 */
const fs = require('node:fs');
const path = require('node:path');

const RGB_OFF = { 2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 30 };
const T_OFF = { 1: 20, 3: 20, 4: 20, 5: 20, 6: 22, 7: 22, 8: 22, 9: 22, 10: 22 };

const DEF = {
  cell: 0.0025,         // ячейка занятости (2,5 мм: до 160 тыс. точек/м², с запасом от 81 тыс. у эталона)
  pairCell: 0.0075,     // сетка поиска пар
  maxGap: 0.013,        // максимальная длина моста между точками, м
  gap1: 0.006,          // до этого — 1 точка в середину
  gap2: 0.0105,         // до этого — 2 точки (1/3 и 2/3), дальше — 3
  minNb: 12,            // минимум точек в 27 ячейках локальной плоскости
  planar: 0.10,         // порог кривизны (доля от следа)
  maxTiltCos: 0.92,     // согласованность нормалей пары (~23°)
  maxPlaneDist: 0.005,  // середина не дальше этого от плоскостей концов, м
  maxNormalDelta: 0.004,// составляющая отрезка пары по нормали (параллельные поверхности не сшиваются), м
  planeCell: 0.05,      // ячейка локальной плоскости, м
  maxShift: 0.006,      // прижатие к плоскости, м (0 — не трогать)
  project: true,        // прижимать точки к локальной плоскости
  tilePts: 2.0e6,       // целевое число точек в плитке
  halo: 0.06,           // перекрытие плиток, м
  occBits: 27,          // бит карты занятости (27 — 16 МБ на плитку)
  maxAddFactor: 1.75,   // предел добавленных на исходную (2,6x итог ~ 81 тыс. точек/м²)
  maxPoints: 0          // 0 — без общего предела
};

function readHeader(fd) {
  const h = Buffer.alloc(375); fs.readSync(fd, h, 0, 375, 0);
  if (h.toString('latin1', 0, 4) !== 'LASF') throw new Error('файл не LAS');
  if (h[104] & 0x80) throw new Error('сжатый LAS (LAZ) не поддерживается');
  const minor = h[25], hsize = h.readUInt16LE(94), off = h.readUInt32LE(96), fmt = h[104] & 0x3f, rl = h.readUInt16LE(105);
  let n = h.readUInt32LE(107); if (minor >= 4) { const n2 = Number(h.readBigUInt64LE(247)); if (n2 > 0) n = n2; }
  return { minor, hsize, off, fmt, rl, n, rgb: RGB_OFF[fmt], tOff: T_OFF[fmt],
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
function eig3(a00, a01, a02, a11, a12, a22, out) {
  const A = [[a00, a01, a02], [a01, a11, a12], [a02, a12, a22]], V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sw = 0; sw < 12; sw++) {
    const off = A[0][1] * A[0][1] + A[0][2] * A[0][2] + A[1][2] * A[1][2]; if (off < 1e-26) break;
    for (let p = 0; p < 2; p++) for (let q = p + 1; q < 3; q++) {
      if (Math.abs(A[p][q]) < 1e-30) continue;
      const th = (A[q][q] - A[p][p]) / (2 * A[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let r = 0; r < 3; r++) { const arp = A[r][p], arq = A[r][q]; A[r][p] = c * arp - s * arq; A[r][q] = s * arp + c * arq; }
      for (let r = 0; r < 3; r++) { const apr = A[p][r], aqr = A[q][r]; A[p][r] = c * apr - s * aqr; A[q][r] = s * apr + c * aqr; }
      for (let r = 0; r < 3; r++) { const vrp = V[r][p], vrq = V[r][q]; V[r][p] = c * vrp - s * vrq; V[r][q] = s * vrp + c * vrq; }
    }
  }
  let i = 0; if (A[1][1] < A[i][i]) i = 1; if (A[2][2] < A[i][i]) i = 2;
  const tr = A[0][0] + A[1][1] + A[2][2];
  out[0] = V[0][i]; out[1] = V[1][i]; out[2] = V[2][i];
  return tr > 1e-30 ? Math.max(0, A[i][i]) / tr : 1;
}

/**
 * processTile(X, RGB, T, own, n, o) -> добавленные точки.
 * X — мировые координаты xyz подряд (Float64), RGB — 16-бит цвет (Float32|null), T — время (Float64|null),
 * own[i] = 1 для своих точек плитки, 0 для перекрытия соседа (только как сосед).
 */
function processTile(X, RGB, T, own, n, o) {
  const st = { in: n, own: 0, added: 0, moved: 0, pairs: 0, patches: 0 };
  for (let i = 0; i < n; i++) if (own[i]) st.own++;
  // ---- 1) локальные плоскости
  let mnx = Infinity, mny = Infinity, mnz = Infinity;
  for (let i = 0; i < n; i++) { const x = X[i * 3], y = X[i * 3 + 1], z = X[i * 3 + 2]; if (x < mnx) mnx = x; if (y < mny) mny = y; if (z < mnz) mnz = z; }
  const pc = o.planeCell, PB = 5003, cellKey = (ix, iy, iz) => (ix + 2500) + PB * ((iy + 2500) + PB * (iz + 2500));
  const cid = new Int32Array(n), cmap = new Map(), cx = [], cy = [], cz = [];
  for (let i = 0; i < n; i++) {
    const ix = Math.floor((X[i * 3] - mnx) / pc), iy = Math.floor((X[i * 3 + 1] - mny) / pc), iz = Math.floor((X[i * 3 + 2] - mnz) / pc);
    const k = cellKey(ix, iy, iz); let j = cmap.get(k);
    if (j === undefined) { j = cx.length; cmap.set(k, j); cx.push(ix); cy.push(iy); cz.push(iz); }
    cid[i] = j;
  }
  const cm = cx.length, A = new Float64Array(cm * 10);
  for (let i = 0; i < n; i++) { const b = cid[i] * 10, x = X[i * 3], y = X[i * 3 + 1], z = X[i * 3 + 2]; A[b] += 1; A[b + 1] += x; A[b + 2] += y; A[b + 3] += z; A[b + 4] += x * x; A[b + 5] += x * y; A[b + 6] += x * z; A[b + 7] += y * y; A[b + 8] += y * z; A[b + 9] += z * z; }
  const mu = new Float64Array(cm * 3), nr = new Float64Array(cm * 3), wt = new Float32Array(cm), ev = new Float64Array(3);
  const S = new Float64Array(10);
  for (let j = 0; j < cm; j++) {
    S.fill(0); const x = cx[j], y = cy[j], z = cz[j];
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const q = cmap.get(cellKey(x + dx, y + dy, z + dz)); if (q === undefined) continue; const b = q * 10;
      for (let a = 0; a < 10; a++) S[a] += A[b + a];
    }
    const c = S[0]; if (c < o.minNb) continue;
    const mx = S[1] / c, my = S[2] / c, mz = S[3] / c;
    const curv = eig3(S[4] / c - mx * mx, S[5] / c - mx * my, S[6] / c - mx * mz, S[7] / c - my * my, S[8] / c - my * mz, S[9] / c - mz * mz, ev);
    if (!(curv < o.planar)) continue;
    mu[j * 3] = mx; mu[j * 3 + 1] = my; mu[j * 3 + 2] = mz; nr[j * 3] = ev[0]; nr[j * 3 + 1] = ev[1]; nr[j * 3 + 2] = ev[2];
    wt[j] = Math.min(1, (o.planar - curv) / o.planar * 2);
    st.patches++;
  }
  // ---- 2) прижать к локальной плоскости (тонкий слой)
  if (o.project && o.maxShift > 0) {
    for (let i = 0; i < n; i++) {
      if (!own[i]) continue;
      const j = cid[i]; if (!(wt[j] > 0)) continue;
      const ax = nr[j * 3], ay = nr[j * 3 + 1], az = nr[j * 3 + 2];
      let d = ((X[i * 3] - mu[j * 3]) * ax + (X[i * 3 + 1] - mu[j * 3 + 1]) * ay + (X[i * 3 + 2] - mu[j * 3 + 2]) * az) * wt[j];
      if (Math.abs(d) < 5e-4) continue;
      if (d > o.maxShift) d = o.maxShift; else if (d < -o.maxShift) d = -o.maxShift;
      X[i * 3] -= d * ax; X[i * 3 + 1] -= d * ay; X[i * 3 + 2] -= d * az; st.moved++;
    }
  }
  // ---- 3) карта занятости (хеш-битовая) и пара-сетка (открытая адресация, связные списки)
  const OB = Math.max(16, Math.min(30, o.occBits | 0)), om = ((1 << OB) - 1) >>> 0, occ = new Uint32Array(((1 << OB) >>> 5) || 1), cc = o.cell;
  const okey = (x, y, z) => {
    let h = Math.imul(Math.floor(x / cc) | 0, 73856093) ^ Math.imul(Math.floor(y / cc) | 0, 19349663) ^ Math.imul(Math.floor(z / cc) | 0, 83492791);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
    return h >>> (32 - OB);
  };
  const occTake = (x, y, z) => { const k = okey(x, y, z), wq = k >>> 5, b = 1 << (k & 31); if (occ[wq] & b) return false; occ[wq] |= b; return true; };
  for (let i = 0; i < n; i++) if (own[i]) occTake(X[i * 3], X[i * 3 + 1], X[i * 3 + 2]);
  // ---- парная сетка
  const gcell = o.pairCell, gcap = (() => { let c = 1 << 12; while (c < n * 2) c <<= 1; return c; })();
  const gmask = gcap - 1; let gK = new Float64Array(gcap).fill(-1), gH = new Int32Array(gcap).fill(-1);
  let gnext = new Int32Array(Math.max(4096, n));
  const ghash = (k) => {
    const lo = (k % 4294967296) >>> 0, hi = Math.floor(k / 4294967296) >>> 0;
    let h = Math.imul(lo, 2654435761) ^ Math.imul(hi, 40503);
    h = Math.imul(h ^ (h >>> 16), 0x7feb352d); h ^= h >>> 15;
    return h & gmask;
  };
  const gkey = (x, y, z) => { const ix = Math.floor(x / gcell) | 0, iy = Math.floor(y / gcell) | 0, iz = Math.floor(z / gcell) | 0; return (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) >>> 0; };
  const ginsert = (idx, k) => {
    if (gnext.length <= idx) { let sz = gnext.length; while (sz <= idx) sz <<= 1; const nn = new Int32Array(sz).fill(-1); nn.set(gnext); gnext = nn; }
    let q = ghash(k);
    while (gK[q] !== -1 && gK[q] !== k) q = (q + 1) & gmask;
    if (gK[q] === -1) { gK[q] = k; gH[q] = idx; gnext[idx] = -1; }
    else { gnext[idx] = gH[q]; gH[q] = idx; }
  };
  const gfind = (k) => { let q = ghash(k); while (gK[q] !== -1) { if (gK[q] === k) return gH[q]; q = (q + 1) & gmask; } return -1; };
  for (let i = 0; i < n; i++) ginsert(i, gkey(X[i * 3], X[i * 3 + 1], X[i * 3 + 2]));
  // ---- 4) мосты между парами
  const MAXADD = Math.min(1 << 25, Math.ceil(n * Math.max(0.05, o.maxAddFactor)) + 1024);
  const addX = new Float64Array(MAXADD * 3), addC = RGB ? new Float32Array(MAXADD * 3) : null, addT = T ? new Float64Array(MAXADD) : null, addSrc = new Int32Array(MAXADD);
  let na = 0;
  const R2 = o.maxGap * o.maxGap;
  const gx0 = new Int32Array(8); void gx0;
  for (let i = 0; i < n; i++) {
    if (!own[i]) continue;
    const jp = cid[i]; if (!(wt[jp] > 0)) continue;
    const xi = X[i * 3], yi = X[i * 3 + 1], zi = X[i * 3 + 2];
    const ax = nr[jp * 3], ay = nr[jp * 3 + 1], az = nr[jp * 3 + 2];
    const c0x = Math.floor(xi / gcell), c0y = Math.floor(yi / gcell), c0z = Math.floor(zi / gcell);
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      let j = gfind((Math.imul(c0x + dx, 73856093) ^ Math.imul(c0y + dy, 19349663) ^ Math.imul(c0z + dz, 83492791)) >>> 0);
      for (; j >= 0; j = gnext[j]) {
        if (j <= i || !own[j]) continue;
        const xj = X[j * 3], yj = X[j * 3 + 1], zj = X[j * 3 + 2];
        const ex = xj - xi, ey = yj - yi, ez = zj - zi, d2 = ex * ex + ey * ey + ez * ez;
        if (d2 > R2 || d2 < 1e-12) continue;
        const jq = cid[j]; if (!(wt[jq] > 0)) continue;
        const bx = nr[jq * 3], by = nr[jq * 3 + 1], bz = nr[jq * 3 + 2];
        if (ax * bx + ay * by + az * bz < o.maxTiltCos) continue;
        const dn = ex * ax + ey * ay + ez * az;                 // составляющая отрезка по нормали
        if (Math.abs(dn) > Math.min(o.maxNormalDelta, 0.6 * Math.sqrt(d2))) continue;
        // середина и точки 1/3, 2/3 — все на отрезке; проверяем близость к обеим плоскостям
        const d = Math.sqrt(d2);
        const cntIns = d <= o.gap1 ? 1 : (d <= o.gap2 ? 2 : 3);
        let ok = true;
        for (let q = 1; q <= cntIns; q++) {
          const t = q / (cntIns + 1);
          const mxx = xi + ex * t, myy = yi + ey * t, mzz = zi + ez * t;
          const di = (mxx - mu[jp * 3]) * ax + (myy - mu[jp * 3 + 1]) * ay + (mzz - mu[jp * 3 + 2]) * az;
          const dj = (mxx - mu[jq * 3]) * bx + (myy - mu[jq * 3 + 1]) * by + (mzz - mu[jq * 3 + 2]) * bz;
          if (Math.abs(di) > o.maxPlaneDist || Math.abs(dj) > o.maxPlaneDist) { ok = false; break; }
        }
        if (!ok) continue;
        st.pairs++;
        for (let q = 1; q <= cntIns; q++) {
          if (na >= MAXADD || (o.maxPoints > 0 && n + na >= o.maxPoints)) break;
          const t = q / (cntIns + 1);
          const mxx = xi + ex * t, myy = yi + ey * t, mzz = zi + ez * t;
          if (!occTake(mxx, myy, mzz)) continue;
          addX[na * 3] = mxx; addX[na * 3 + 1] = myy; addX[na * 3 + 2] = mzz;
          addSrc[na] = i;
          if (addC) {
            addC[na * 3] = RGB[i * 3] + (RGB[j * 3] - RGB[i * 3]) * t;
            addC[na * 3 + 1] = RGB[i * 3 + 1] + (RGB[j * 3 + 1] - RGB[i * 3 + 1]) * t;
            addC[na * 3 + 2] = RGB[i * 3 + 2] + (RGB[j * 3 + 2] - RGB[i * 3 + 2]) * t;
          }
          if (addT) addT[na] = T[i] + (T[j] - T[i]) * t;
          na++;
        }
      }
    }
  }
  st.added = na;
  return { addX: addX.subarray(0, na * 3), addC: addC ? addC.subarray(0, na * 3) : null, addT: addT ? addT.subarray(0, na) : null, addSrc: addSrc.subarray(0, na), stats: st };
}

/** fillSurface(src, dst, opt, onProgress) -> { points, written, added, moved, tiles, ms, ratio } */
function fillSurface(src, dst, opt, onProgress) {
  const o = Object.assign({}, DEF, opt || {});
  const prog = typeof onProgress === 'function' ? onProgress : () => {};
  const t0 = Date.now();
  const fd = fs.openSync(src, 'r');
  let ofd = null, tmp = null;
  try {
    const H = readHeader(fd), N = H.n, rl = H.rl;
    if (!(N > 0)) {   // пустое облако: просто копируем заголовок
      ofd = fs.openSync(dst, 'w+'); const hb = Buffer.alloc(H.off); fs.readSync(fd, hb, 0, H.off, 0); fs.writeSync(ofd, hb, 0, H.off, 0); fs.closeSync(ofd); ofd = null;
      return { points: 0, written: 0, added: 0, moved: 0, tiles: 0, ms: Date.now() - t0, ratio: 1, bbox: null };
    }
    tmp = fs.mkdtempSync(path.join(o.tmpDir || path.dirname(path.resolve(dst)), '.bimtwin-fill-'));
    const CS = 1, x0 = Math.floor(H.minX) - 1, y0 = Math.floor(H.minY) - 1, ncx = Math.ceil(H.maxX - x0) + 2, ncy = Math.ceil(H.maxY - y0) + 2;
    if (!(ncx > 0 && ncy > 0) || ncx * ncy > 64e6) throw new Error('габариты облака в заголовке LAS некорректны');
    const cnt = new Float64Array(ncx * ncy);
    scan(fd, H, (b, first, c) => {
      for (let j = 0, p = 0; j < c; j++, p += rl) {
        const x = b.readInt32LE(p) * H.sx + H.ox, y = b.readInt32LE(p + 4) * H.sy + H.oy;
        let cx = Math.floor((x - x0) / CS), cy = Math.floor((y - y0) / CS); if (cx < 0) cx = 0; else if (cx >= ncx) cx = ncx - 1; if (cy < 0) cy = 0; else if (cy >= ncy) cy = ncy - 1;
        cnt[cy * ncx + cx]++;
      }
      prog(0.05 * (first + c) / N, 'Уплотнение: разметка плиток…');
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
    const RS = rl + 1, bufs = tiles.map(() => null), fill = new Int32Array(tiles.length);
    const BUF = Math.max(RS * 8192, Math.min(1 << 20, Math.floor((192 << 20) / Math.max(1, tiles.length))));
    const flush = (t) => { if (!fill[t]) return; fs.appendFileSync(path.join(tmp, t + '.bin'), bufs[t].subarray(0, fill[t])); fill[t] = 0; };
    const put = (t, b, p, flag) => { if (!bufs[t]) bufs[t] = Buffer.allocUnsafe(BUF - (BUF % RS)); if (fill[t] + RS > bufs[t].length) flush(t); b.copy(bufs[t], fill[t], p, p + rl); bufs[t][fill[t] + rl] = flag; fill[t] += RS; };
    const halo = o.halo, near = new Int32Array(8);
    scan(fd, H, (b, first, c) => {
      for (let j = 0, p = 0; j < c; j++, p += rl) {
        const x = b.readInt32LE(p) * H.sx + H.ox, y = b.readInt32LE(p + 4) * H.sy + H.oy;
        const fx = (x - x0) / CS, fy = (y - y0) / CS; let cx = Math.floor(fx), cy = Math.floor(fy); if (cx < 0) cx = 0; else if (cx >= ncx) cx = ncx - 1; if (cy < 0) cy = 0; else if (cy >= ncy) cy = ncy - 1;
        const t = tileOf[cy * ncx + cx]; put(t, b, p, 0);
        const ux = fx - cx, uy = fy - cy, lx = ux < halo ? -1 : (ux > 1 - halo ? 1 : 0), ly = uy < halo ? -1 : (uy > 1 - halo ? 1 : 0);
        if (lx || ly) {
          let q2 = 0;
          for (const [dx, dy] of [[lx, 0], [0, ly], [lx, ly]]) {
            if (!dx && !dy) continue; const X2 = cx + dx, Y2 = cy + dy; if (X2 < 0 || Y2 < 0 || X2 >= ncx || Y2 >= ncy) continue;
            const t2 = tileOf[Y2 * ncx + X2]; if (t2 < 0 || t2 === t) continue; let dup = false; for (let z = 0; z < q2; z++) if (near[z] === t2) dup = true; if (dup) continue; near[q2++] = t2; put(t2, b, p, 1);
          }
        }
      }
      prog(0.05 + 0.20 * (first + c) / N, 'Уплотнение: раскладка по плиткам…');
    });
    for (let t = 0; t < tiles.length; t++) { flush(t); bufs[t] = null; }
    const hdr = Buffer.alloc(H.off); fs.readSync(fd, hdr, 0, H.off, 0);
    ofd = fs.openSync(dst, 'w+'); fs.writeSync(ofd, hdr, 0, H.off, 0);
    let wpos = H.off, out = 0, added = 0, moved = 0, done = 0;
    const bb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const OB2 = Buffer.allocUnsafe(rl * 65536); let ofill = 0;
    const flushOut = () => { if (ofill) { fs.writeSync(ofd, OB2, 0, ofill, wpos); wpos += ofill; ofill = 0; } };
    const emitRec = (rec, srcOff, x, y, z, cr, cg, cb, t) => {
      if (ofill + rl > OB2.length) flushOut();
      rec.copy(OB2, ofill, srcOff, srcOff + rl);
      OB2.writeInt32LE(Math.round((x - H.ox) / H.sx), ofill); OB2.writeInt32LE(Math.round((y - H.oy) / H.sy), ofill + 4); OB2.writeInt32LE(Math.round((z - H.oz) / H.sz), ofill + 8);
      if (cr !== undefined) { OB2.writeUInt16LE(cr, ofill + H.rgb); OB2.writeUInt16LE(cg, ofill + H.rgb + 2); OB2.writeUInt16LE(cb, ofill + H.rgb + 4); }
      if (t !== undefined && Number.isFinite(t)) OB2.writeDoubleLE(t, ofill + H.tOff);
      ofill += rl; out++;
      if (x < bb[0]) bb[0] = x; if (y < bb[1]) bb[1] = y; if (z < bb[2]) bb[2] = z; if (x > bb[3]) bb[3] = x; if (y > bb[4]) bb[4] = y; if (z > bb[5]) bb[5] = z;
    };
    for (let t = 0; t < tiles.length; t++) {
      const f = path.join(tmp, t + '.bin');
      if (!fs.existsSync(f)) continue;
      const B = fs.readFileSync(f); fs.unlinkSync(f);
      const nrec = Math.floor(B.length / RS); if (!nrec) continue;
      const X = new Float64Array(nrec * 3), RGB = H.rgb !== undefined ? new Float32Array(nrec * 3) : null, T = H.tOff !== undefined ? new Float64Array(nrec) : null, own = new Uint8Array(nrec);
      let nOwn = 0;
      for (let i = 0, p = 0; i < nrec; i++, p += RS) {
        X[i * 3] = B.readInt32LE(p) * H.sx + H.ox; X[i * 3 + 1] = B.readInt32LE(p + 4) * H.sy + H.oy; X[i * 3 + 2] = B.readInt32LE(p + 8) * H.sz + H.oz;
        if (RGB) { RGB[i * 3] = B.readUInt16LE(p + H.rgb); RGB[i * 3 + 1] = B.readUInt16LE(p + H.rgb + 2); RGB[i * 3 + 2] = B.readUInt16LE(p + H.rgb + 4); }
        if (T) T[i] = B.readDoubleLE(p + H.tOff);
        if (!B[p + rl]) { own[i] = 1; nOwn++; }
      }
      if (!nOwn) continue;
      const res = processTile(X, RGB, T, own, nrec, o);
      for (let i = 0; i < nrec; i++) if (own[i]) emitRec(B, i * RS, X[i * 3], X[i * 3 + 1], X[i * 3 + 2]);
      const AX = res.addX, AC = res.addC, AT = res.addT, AS = res.addSrc;
      for (let q = 0; q * 3 < AX.length; q++) {
        const s = AS[q];
        let cr, cg, cb;
        if (AC) { cr = Math.max(0, Math.min(65535, Math.round(AC[q * 3]))); cg = Math.max(0, Math.min(65535, Math.round(AC[q * 3 + 1]))); cb = Math.max(0, Math.min(65535, Math.round(AC[q * 3 + 2]))); }
        emitRec(B, s * RS, AX[q * 3], AX[q * 3 + 1], AX[q * 3 + 2], cr, cg, cb, AT ? AT[q] : undefined);
        added++;
      }
      moved += res.stats.moved;
      done += nOwn;
      prog(0.25 + 0.72 * done / Math.max(1, N), 'Уплотнение: заполнение между линиями… ' + Math.round(100 * done / Math.max(1, N)) + '%');
    }
    flushOut();
    const H2 = Buffer.alloc(H.off); fs.readSync(ofd, H2, 0, H.off, 0);
    H2.writeUInt32LE(Math.min(out, 0xffffffff), 107);
    if (bb[0] < Infinity) { H2.writeDoubleLE(bb[3], 179); H2.writeDoubleLE(bb[0], 187); H2.writeDoubleLE(bb[4], 195); H2.writeDoubleLE(bb[1], 203); H2.writeDoubleLE(bb[5], 211); H2.writeDoubleLE(bb[2], 219); }
    fs.writeSync(ofd, H2, 0, H.off, 0);
    fs.closeSync(ofd); ofd = null;
    prog(1, 'Уплотнение: готово');
    return { points: N, written: out, added, moved, tiles: tiles.length, ms: Date.now() - t0, ratio: +(out / Math.max(1, N)).toFixed(3), bbox: bb };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    if (ofd !== null) { try { fs.closeSync(ofd); } catch (_) {} }
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }
  }
}

module.exports = { fillSurface, processTile, readHeader, DEF };