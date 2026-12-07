'use strict';
/*
 * recolor-core.js — цвет точек по фотографиям сканера (кадры камер из .xbin), ревизия 22.
 *
 * Почему у Lixel Studio облако «чётче»: итоговый LAS там раскрашивается заново по кадрам двух камер «рыбий глаз» 4000×3000
 * (12 Мп, ~2,5 кадра/с на камеру), а realtime-карта (map.las) и наш прежний путь брали цвет, который сканер успел
 * назначить на ходу. Здесь — тот же принцип:
 *   • поза камеры в момент кадра = траектория (poses.csv, кадр IMU) · калибровка (extrinsic_imu_motor · inv(extrinsic_camera_motor),
 *     для второй камеры ещё camera_pose из camera.yaml); проекция — модель Kannala–Brandt (KB4) из camera.yaml;
 *   • каждая точка смотрится только кадрами в окне ±window секунд от времени её измерения (там сканер был рядом);
 *   • видимость — z-буфер по ячейкам cell пикселей (допуск 4 % + 5 см) и по соседним 3×3 с широким допуском 25 % (точка, закрытая
 *     более близкой поверхностью, цвет не берёт; пол под острым углом не отбрасывается);
 *   • качество взгляда: ближе — резче (1/d), центр объектива — резче и без виньетирования, ближе по времени — точнее поза,
 *     плюс «маска» кадра: участки, где цвет кадра систематически не совпадает с облаком (оператор, корпус сканера, блики
 *     на защитном стекле), находятся автоматически на пробных кадрах и не используются;
 *   • на точку хранятся K лучших взглядов; итог — согласованные между собой (люди и машины, попавшие в один кадр, отпадают),
 *     усреднённые с весом q² — резкость лучшего кадра без пятен от экспозиции соседних.
 * Без траектории, времени точек или при плохом совпадении фото с облаком (проверка корреляции яркости) возвращается ошибка —
 * вызывающий оставляет исходный цвет.
 * Память ограничена окном времени: точки раскладываются во временные файлы по корзинам времени (bucket секунд).
 * Декодер кадров передаётся снаружи (в приложении — WebCodecs VideoDecoder в скрытом окне, в тестах — синтетика):
 *   decode(bytes, frame) → Promise<{ w, h, Y, U, V, sY, sU, fullRange }> (I420).
 */
const fs = require('node:fs');
const path = require('node:path');

const RGB_OFF = { 2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 30 };
const T_OFF = { 1: 20, 3: 20, 4: 20, 5: 20, 6: 22, 7: 22, 8: 22, 9: 22, 10: 22 };

const DEF = { window: 2.5, bucket: 2, K: 6, cell: 8, thetaMax: 1.60, thetaSharp: 0.95, dMin: 0.45, dMax: 200, depthRel: 0.04, depthRel3: 0.25, depthAbs: 0.05,
  pilotFrames: 240, minCorr: 0.3, agree: 75, maskGrid: [40, 30], prefetch: 3, minPoints: 1000,
  align: true, alignPts: 8000, alignMax: 1.5, alignMin: 300,
  // r145: улучшение цвета «как в Lixel» — выключено по умолчанию (прежнее поведение для тестов);
  // в приложении (main.js) и CLI (tools/recolor-cli.js) включается opt.improve = true.
  improve: false,
  bestView: true, sharp: true, sharpW: 0.55, lapScale: 12, expoFix: true,
  frameNorm: true, normClip: [0.05, 0.95], normGainMin: 0.8, normGainMax: 1.25, wb: true,
  // r201: neutralWB — баланс белого к нейтральному target (R=G=B=meanY), а не к среднему кадров.
  // Причина синего каста r199: normTarget сам синий (r64/g68/b83), WB усиливал синий до +20 %.
  // r201: КАЧЕСТВО ВАЖНЕЕ СКОРОСТИ — нейтральный WB включён по умолчанию.
  neutralWB: true,
  // r200: грейд 1.36/1.29 пересвечивал (LUT по старому облаку: пересвет 0.11→31 %, насыщенность 28.7→34.2 %)
  // и давал синий каст на выходе. Эталон Lixel: luma 114–121, sat 19–26 % при sat(1.29)=40.6 %→ снижено до 1.05/1.24.
  // r201: после neutralWB грейд 1.24 давал +22 % яркости к Lixel (ΔRGB ровный +21 по всем каналам).
  // quality: gain/sat 1.0 — только мягкая кривая светов, без усиления.
  grade: true, gradeGain: 1.0, gradeKnee: 170, gradeDark: 25, gradeSat: 1.0,
  fill: true, fillCell: 0.07, fillRadius: 0.14, fillIters: 3, fillMaxPts: 700000000,   // r179: заполнение потоковое — работает и на 589M
  // r179: ускорение — отбор кадров по движению камеры (м/градусы/макс. пауза) и необязательный stride
  frameStride: 1, frameStepM: 0, frameStepDeg: 0, frameMaxGap: 0,   // r201: quality — все кадры (2× медленнее, чище цвет)
  frameStrideMinFrames: 64,   // r180: шаг по кадрам только на длинных съёмках; на коротких/тестовых сценах — все кадры
  // r173: анти-«зерно». 1) пространственная согласованность кадра: соседние точки предпочитают один
  // доминирующий кадр в ячейке 5 см (меньше «спекла» от разных кадров); 2) усреднение 2 согласованных
  // лучших взглядов; 3) медианное сглаживание цвета по 2-см соседям с защитой резких границ; дизеринг выкл.
  dither: false,
  spatialFrame: true, spatialCell: 0.05, spatialBoost: 0.35,
  avgBest: true, avgAgree: 16,
  // r267: качество собственной покраски — согласованное многоракурсное смешивание (вместо 2 лучших взглядов),
  // непрерывный вес по экспозиции/клиппингу/спекуляру и билинейная цветность. Включаются вместе с improve.
  multiView: true, multiAgree: 44, expoW: true,
  // r268: цветовое разрешение — бикубическая хрома, unsharp по яркости внутри кадра (sharpenY),
  // субпиксельная центральность выборки (subpixW) и unsharp между видами (detailBoost).
  // Дефолт по замерам r268: бикубическая хрома и лёгкая субпиксельная центральность нейтральны по метрикам
  // (не портят ΔE/шум), а sharp/detail — «режим детализации» для пайплайнов, которые потом сглаживают цвет:
  // включать осознанно (sharpenY 0.2–0.35, detailBoost 0.5–0.9), на чистовом облаке по умолчанию 0.
  chromaBicubic: true, sharpenY: 0, subpixW: 0.35, detailBoost: 0,
  // r267: остаточная экспозиция/ББ по кадрам — оценка gain на пробных кадрах по перекрытию соседних кадров
  // (одни и те же ячейки сцены) и плавная коррекция всех кадров: убирает «перепады экспозиции» между кадрами.
  frameGain: true, gainStrength: 0.2, gainClamp: 0.04,
  denoise: true, denoiseCell: 0.02, denoiseIters: 0, denoiseEdge: 70, denoiseEdgePoint: 200, denoiseMinPts: 3, denoiseMaxPts: 600000000 };

// ---- траектория с ориентацией: t,x,y,z,qx,qy,qz,qw (poses.csv Lixel) ----
function parsePoses(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim(); if (!s || /^[a-z#]/i.test(s)) continue;
    const a = s.split(/[,;\s]+/).map(Number);
    if (a.length < 8 || !a.slice(0, 8).every(Number.isFinite)) continue;
    const qn = Math.hypot(a[4], a[5], a[6], a[7]); if (!(qn > 0.5 && qn < 1.5)) continue;
    rows.push([a[0], a[1], a[2], a[3], a[4] / qn, a[5] / qn, a[6] / qn, a[7] / qn]);
  }
  rows.sort((p, q) => p[0] - q[0]);
  const n = rows.length, P = { n, t: new Float64Array(n), p: new Float64Array(n * 3), q: new Float64Array(n * 4) };
  for (let i = 0; i < n; i++) { const r = rows[i]; P.t[i] = r[0]; P.p.set(r.slice(1, 4), i * 3); P.q.set(r.slice(4, 8), i * 4); }
  for (let i = 1; i < n; i++) { let d = 0; for (let k = 0; k < 4; k++) d += P.q[i * 4 + k] * P.q[(i - 1) * 4 + k]; if (d < 0) for (let k = 0; k < 4; k++) P.q[i * 4 + k] = -P.q[i * 4 + k]; }
  return P;
}
// поза IMU в момент t → матрица 4×4 (по строкам); slerp ориентации, линейно положение
function poseAt(P, t, out) {
  out = out || new Float64Array(16);
  const T = P.t, n = P.n; let i;
  if (t <= T[0]) i = 0; else if (t >= T[n - 1]) i = n - 2; else { let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m; else hi = m; } i = lo; }
  if (i < 0) i = 0;
  const j = Math.min(n - 1, i + 1), dt = T[j] - T[i];
  let w = dt > 0 ? (t - T[i]) / dt : 0; if (w < 0) w = 0; else if (w > 1) w = 1;
  const a = P.q.subarray(i * 4, i * 4 + 4), b = P.q.subarray(j * 4, j * 4 + 4);
  let c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s0 = 1 - w, s1 = w;
  if (c < 0.9995) { const th = Math.acos(Math.max(-1, Math.min(1, c))), st = Math.sin(th); s0 = Math.sin((1 - w) * th) / st; s1 = Math.sin(w * th) / st; }
  let x = s0 * a[0] + s1 * b[0], y = s0 * a[1] + s1 * b[1], z = s0 * a[2] + s1 * b[2], ww = s0 * a[3] + s1 * b[3];
  const qn = Math.hypot(x, y, z, ww); x /= qn; y /= qn; z /= qn; ww /= qn;
  out[0] = 1 - 2 * (y * y + z * z); out[1] = 2 * (x * y - z * ww); out[2] = 2 * (x * z + y * ww);
  out[4] = 2 * (x * y + z * ww); out[5] = 1 - 2 * (x * x + z * z); out[6] = 2 * (y * z - x * ww);
  out[8] = 2 * (x * z - y * ww); out[9] = 2 * (y * z + x * ww); out[10] = 1 - 2 * (x * x + y * y);
  for (let k = 0; k < 3; k++) out[k * 4 + 3] = P.p[i * 3 + k] + (P.p[j * 3 + k] - P.p[i * 3 + k]) * w;
  out[12] = out[13] = out[14] = 0; out[15] = 1;
  return out;
}
function mul4(A, B) { const C = new Float64Array(16); for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) { let s = 0; for (let k = 0; k < 4; k++) s += A[r * 4 + k] * B[k * 4 + c]; C[r * 4 + c] = s; } return C; }
function invRigid(A) {   // [R t; 0 1]⁻¹ = [Rᵀ −Rᵀt; 0 1]
  const B = new Float64Array(16);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) B[r * 4 + c] = A[c * 4 + r];
  for (let r = 0; r < 3; r++) B[r * 4 + 3] = -(B[r * 4] * A[3] + B[r * 4 + 1] * A[7] + B[r * 4 + 2] * A[11]);
  B[15] = 1; return B;
}

// камеры: каналы кадров по возрастанию ↔ camera_0, camera_1; T_imu_cam0 = E_IM · inv(E_CM), T_imu_cam1 = T_imu_cam0 · camera_pose(1)
function rigs(calib, frameChannels) {
  if (!calib || !calib.cams || !calib.cams.length) throw new Error('в .xbin нет калибровки камер (camera.yaml)');
  if (!calib.camMotor || !calib.imuMotor) throw new Error('в .xbin нет калибровок extrinsic_camera_motor / extrinsic_imu_motor');
  const X0 = mul4(Float64Array.from(calib.imuMotor), invRigid(Float64Array.from(calib.camMotor)));
  const chs = frameChannels.map(Number).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < Math.min(chs.length, calib.cams.length); i++) {
    const c = calib.cams[i]; const T = i === 0 ? X0 : mul4(mul4(X0, invRigid(Float64Array.from(calib.cams[0].pose))), Float64Array.from(c.pose));
    out.push({ ch: chs[i], cam: i, fx: c.fx, fy: c.fy, cx: c.cx, cy: c.cy, d: c.d, w: c.w, h: c.h, T });
  }
  return out;
}

// KB4: точка камеры → [u, v, θ]; false, если за пределами
function projectKB4(R, x, y, z, out) {
  const r = Math.sqrt(x * x + y * y), th = Math.atan2(r, z), t2 = th * th, d = R.d;
  const thd = th * (1 + t2 * (d[0] + t2 * (d[1] + t2 * (d[2] + t2 * d[3]))));
  const s = r > 1e-12 ? thd / r : 0;
  out[0] = R.fx * s * x + R.cx; out[1] = R.fy * s * y + R.cy; out[2] = th;
  return out;
}

function readHeader(fd) {
  const h = Buffer.alloc(375); fs.readSync(fd, h, 0, 375, 0);
  if (h.toString('latin1', 0, 4) !== 'LASF') throw new Error('файл не LAS');
  if (h[104] & 0x80) throw new Error('сжатый LAS (LAZ) не поддерживается');
  const minor = h[25], off = h.readUInt32LE(96), fmt = h[104] & 0x3f, rl = h.readUInt16LE(105);
  let n = h.readUInt32LE(107); if (minor >= 4) { const n2 = Number(h.readBigUInt64LE(247)); if (n2 > 0) n = n2; }
  return { minor, off, fmt, rl, n, soft: h.toString('latin1', 58, 90).replace(/\0[\s\S]*$/, '').trim(), rgb: RGB_OFF[fmt], tOff: T_OFF[fmt], sx: h.readDoubleLE(131), sy: h.readDoubleLE(139), sz: h.readDoubleLE(147), ox: h.readDoubleLE(155), oy: h.readDoubleLE(163), oz: h.readDoubleLE(171) };
}
function scanLas(fd, H, cb, per) {
  per = per || 1 << 18; const buf = Buffer.allocUnsafe(per * H.rl);
  for (let i = 0; i < H.n; i += per) {
    const c = Math.min(per, H.n - i), bytes = c * H.rl; let got = 0;
    while (got < bytes) { const r = fs.readSync(fd, buf, got, bytes - got, H.off + i * H.rl + got); if (!r) throw new Error('файл LAS обрезан'); got += r; }
    cb(buf, i, c);
  }
}

// I420 → RGB (BT.601; limited range, если не fullRange), билинейно по яркости и по цветности.
// r267: цветность (U/V) интерполируется билинейно — в I420 она в половинном разрешении, и выбор «ближайшего» пикселя
// давал 2×2 блочность и «цветную крапинку» на контрастных краях (рамы окон, кирпич); интерполяция это убирает.
function sampleRGB(img, u, v, out) {
  const w = img.w, h = img.h; if (u < 0 || v < 0 || u > w - 1.001 || v > h - 1.001) return false;
  const x0 = u | 0, y0 = v | 0, fx = u - x0, fy = v - y0, Y = img.Y, sY = img.sY, p = y0 * sY + x0;
  const yy0 = (Y[p] * (1 - fx) + Y[p + 1] * fx) * (1 - fy) + (Y[p + sY] * (1 - fx) + Y[p + sY + 1] * fx) * fy;
  let yy = yy0;
  if (img.norm) { yy = (yy - img.norm.off) * img.norm.scale; if (yy < 0) yy = 0; else if (yy > 255) yy = 255; }
  // r268: цветность U/V — половинного разрешения в I420. Билинейно (обычно) или бикубически (Catmull–Rom, img.cubic):
  // вторая даёт более резкие цветовые переходы без блочности (цветовое «супер-разрешение» по хроме).
  const uvStep = img.uvStep || 1, cw = (w + 1) >> 1, chh = (h + 1) >> 1, sU = img.sU;
  const cx = u * 0.5 - 0.25, cy = v * 0.5 - 0.25;
  let cxi = Math.floor(cx), cyi = Math.floor(cy), cfx = cx - cxi, cfy = cy - cyi;
  const U = img.U, V = img.V;
  let cb, cr;
  if (img.cubic) {
    // 4×4 Catmull–Rom по хроме, координаты с зажимом на края (хрома меньше кадра на 1 px)
    const x0 = Math.max(1, Math.min(cw - 3, cxi)), y0 = Math.max(1, Math.min(chh - 3, cyi));
    const fx = Math.max(0, Math.min(1, cfx)), fy = Math.max(0, Math.min(1, cfy));
    const W = [[-0.5 * fx * fx * fx + fx * fx - 0.5 * fx, 1.5 * fx * fx * fx - 2.5 * fx * fx + 1, -1.5 * fx * fx * fx + 2 * fx * fx + 0.5 * fx, 0.5 * fx * fx * fx - 0.5 * fx * fx]];
    const Wy = [[-0.5 * fy * fy * fy + fy * fy - 0.5 * fy, 1.5 * fy * fy * fy - 2.5 * fy * fy + 1, -1.5 * fy * fy * fx * 0 + -1.5 * fy * fy * fy + 2 * fy * fy + 0.5 * fy, 0.5 * fy * fy * fy - 0.5 * fy * fy]];
    let us = 0, vs = 0;
    for (let j = -1; j <= 2; j++) {
      const wy = Wy[0][j + 1], row = (y0 + j) * sU;
      let su = 0, sv = 0;
      for (let i = -1; i <= 2; i++) { const wx = W[0][i + 1], q = row + (x0 + i) * uvStep; su += wx * U[q]; sv += wx * V[q]; }
      us += wy * su; vs += wy * sv;
    }
    cb = us - 128; cr = vs - 128;
  } else {
    let x0 = cxi, y0 = cyi, fx = cfx, fy = cfy;
    if (x0 < 0) { x0 = 0; fx = 0; } else if (x0 > cw - 2) { x0 = Math.max(0, cw - 2); fx = 0; }
    if (y0 < 0) { y0 = 0; fy = 0; } else if (y0 > chh - 2) { y0 = Math.max(0, chh - 2); fy = 0; }
    const q00 = y0 * sU + x0 * uvStep, q10 = q00 + uvStep, q01 = q00 + sU, q11 = q01 + uvStep;
    cb = ((U[q00] * (1 - fx) + U[q10] * fx) * (1 - fy) + (U[q01] * (1 - fx) + U[q11] * fx) * fy) - 128;
    cr = ((V[q00] * (1 - fx) + V[q10] * fx) * (1 - fy) + (V[q01] * (1 - fx) + V[q11] * fx) * fy) - 128;
  }
  // r268: unsharp по яркости ВНУТРИ кадра (img.sharpen) — возвращает микроконтраст, потерянный
  // при билинейной выборке/сжатии; шум ограничивается весом q и согласованием видов на этапе смешивания.
  if (img.sharpen) {
    const xi = x0 | 0, yi = y0 | 0;
    if (xi > 0 && yi > 0 && xi < w - 1 && yi < h - 1) {
      const p0 = yi * sY + xi;
      const lap = 4 * img.Y[p0] - img.Y[p0 - 1] - img.Y[p0 + 1] - img.Y[p0 - sY] - img.Y[p0 + sY];
      yy += img.sharpen * lap;
      if (yy < 0) yy = 0; else if (yy > 255) yy = 255;
    }
  }
  let r, g, b;
  if (img.fullRange) { r = yy + 1.402 * cr; g = yy - 0.344136 * cb - 0.714136 * cr; b = yy + 1.772 * cb; }
  else { const c = 1.164383 * (yy - 16); r = c + 1.596027 * cr; g = c - 0.391762 * cb - 0.812968 * cr; b = c + 2.017232 * cb; }
  if (img.wb) { r *= img.wb[0]; g *= img.wb[1]; b *= img.wb[2]; }
  out[0] = r < 0 ? 0 : (r > 255 ? 255 : r); out[1] = g < 0 ? 0 : (g > 255 ? 255 : g); out[2] = b < 0 ? 0 : (b > 255 ? 255 : b);
  return true;
}

/**
 * Проекция окна точек в один кадр. pts — [{ n, P: Float32Array(3n) (отн. origin), T: Float32Array(n) (отн. t0), ...}],
 * Tcw — мир→камера (Float64Array 16, мир отн. origin), tf — время кадра (отн. t0). visit(bucket, i, u, v, th, d) — для видимых точек.
 */
function makeProjector(R, o) {
  const cs = o.cell, gw = Math.ceil(R.w / cs) + 2, gh = Math.ceil(R.h / cs) + 2;
  const Z = new Float32Array(gw * gh), Z3 = new Float32Array(gw * gh), uv = new Float64Array(3);
  const thMax = o.thetaMax, dMin = o.dMin, dMax = o.dMax;
  return function project(pts, Tcw, tf, W, visit) {
    Z.fill(Infinity);
    const a = Tcw;
    for (let pass = 0; pass < 2; pass++) {
      for (const B of pts) {
        const P = B.P, T = B.T, n = B.n;
        for (let i = 0, k = 0; i < n; i++, k += 3) {
          if (pass === 1 && Math.abs(T[i] - tf) > W) continue;
          const px = P[k], py = P[k + 1], pz = P[k + 2];
          const x = a[0] * px + a[1] * py + a[2] * pz + a[3], y = a[4] * px + a[5] * py + a[6] * pz + a[7], z = a[8] * px + a[9] * py + a[10] * pz + a[11];
          const d = Math.sqrt(x * x + y * y + z * z); if (d < dMin || d > dMax) continue;
          if (z < d * Math.cos(thMax)) continue;
          projectKB4(R, x, y, z, uv);
          const u = uv[0], v = uv[1]; if (!(u >= 0 && v >= 0 && u < R.w - 1 && v < R.h - 1)) continue;
          const ci = ((v / cs) | 0) + 1, cj = ((u / cs) | 0) + 1, c = ci * gw + cj;
          if (pass === 0) { if (d < Z[c]) Z[c] = d; }
          else if (d <= Z[c] * (1 + o.depthRel) + o.depthAbs && d <= Z3[c] * (1 + o.depthRel3) + o.depthAbs) visit(B, i, u, v, uv[2], d);
        }
      }
      if (pass === 0) {   // минимум по 3×3 с широким допуском: редкие точки близкого предмета закрывают дальнюю поверхность в «дырах» между собой, а пол под острым углом (глубина соседней ячейки на 10–20 % меньше) — нет
        for (let i = 1; i < gh - 1; i++) for (let j = 1; j < gw - 1; j++) {
          let m = Infinity; for (let di = -1; di <= 1; di++) { const r0 = (i + di) * gw + j; const a0 = Z[r0 - 1], a1 = Z[r0], a2 = Z[r0 + 1]; if (a0 < m) m = a0; if (a1 < m) m = a1; if (a2 < m) m = a2; }
          Z3[i * gw + j] = m;
        }
      }
    }
  };
}

// итог по K взглядам: согласованные кандидаты (сумма |ΔR|+|ΔG|+|ΔB| < agree), вес q²
function resolveColor(qK, cK, base, K, agree, out) {
  let best = -1, bestS = -1;
  for (let a = 0; a < K; a++) {
    const qa = qK[base + a]; if (!(qa > 0)) continue; const ca = cK[base + a];
    let s = 0;
    for (let b = 0; b < K; b++) { const qb = qK[base + b]; if (!(qb > 0)) continue; const cb = cK[base + b];
      const dd = Math.abs((ca & 255) - (cb & 255)) + Math.abs(((ca >>> 8) & 255) - ((cb >>> 8) & 255)) + Math.abs(((ca >>> 16) & 255) - ((cb >>> 16) & 255));
      if (dd < agree) s += qb; }
    s += qa * 1e-3;
    if (s > bestS) { bestS = s; best = a; }
  }
  if (best < 0) return false;
  const ca = cK[base + best]; let sw = 0, r = 0, g = 0, b2 = 0;
  for (let b = 0; b < K; b++) { const qb = qK[base + b]; if (!(qb > 0)) continue; const cb = cK[base + b];
    const dd = Math.abs((ca & 255) - (cb & 255)) + Math.abs(((ca >>> 8) & 255) - ((cb >>> 8) & 255)) + Math.abs(((ca >>> 16) & 255) - ((cb >>> 16) & 255));
    if (dd >= agree) continue; const w = qb * qb; sw += w; r += w * (cb & 255); g += w * ((cb >>> 8) & 255); b2 += w * ((cb >>> 16) & 255); }
  out[0] = r / sw; out[1] = g / sw; out[2] = b2 / sw; return true;
}

// ======================= r267: качество собственной покраски =======================
// Непрерывный вес пикселя кадра по экспозиции: пересвет (клиппинг любого канала), спекуляр и провал в тенях
// получают пониженный вес — тогда точка берёт цвет с нормально экспонированного кадра, а не с «белого пятна».
// Спекуляр отличается от белой панели не только яркостью, но и тем, что при клиппинге он не несёт цветовой информации.
function expoWeight(rgb) {
  const r = rgb[0], g = rgb[1], b = rgb[2];
  const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
  let Y = 0.299 * r + 0.587 * g + 0.114 * b;
  if (Y > 255) Y = 255;
  let w = 1;
  if (mx >= 250) w = 0.25; else if (mx >= 242) w = 0.55;                            // клиппинг канала — цвет потерян
  const sat = mx > 1 ? (mx - mn) / mx : 0;
  if (mx > 205 && sat < 0.07) w *= 0.55;                                            // яркий ахроматик = спекуляр/блик стекла
  if (mx >= 230 && sat > 0.8) w *= 0.15;                                            // яркий насыщенный пиксель = экран/светодиод/служебный оверлей
  if (Y < 12) w *= 0.5; else if (Y < 25) w *= 0.5 + 0.5 * (Y - 12) / 13;           // провал в тенях: хрома шумная
  return w;
}
// Итоговый цвет точки из K взглядов: лучший по q задаёт «опору», затем согласованные с ним взгляды усредняются
// с весом q² · (1 − Δ/agree) · expo — так шум одиночного кадра и перепады экспозиции гасятся,
// а чужие объекты/блики (несогласованные по цвету) не участвуют. Возвращает false, если взглядов нет.
function blendViews(q, c, base, K, o, out) {
  const agree = o.multiAgree > 0 ? o.multiAgree : 44;
  const useExpo = o.expoW !== false;
  // «опора» — не просто max q, а с учётом экспозиции цвета: клиппированный/спекулярный вид не может
  // задать опору, даже если формально у него высокий q (раньше это тянуло точку в белое).
  let mi = -1, mq = 0;
  for (let k = 0; k < K; k++) {
    const qk = q[base + k]; if (!(qk > 0)) continue;
    const ck = c[base + k];
    let wq = qk;
    if (useExpo) wq *= expoWeight([ck & 255, (ck >>> 8) & 255, (ck >>> 16) & 255]);
    if (wq > mq) { mq = wq; mi = k; }
  }
  if (mi < 0) return false;
  const c0 = c[base + mi];
  const r0 = c0 & 255, g0 = (c0 >>> 8) & 255, b0 = (c0 >>> 16) & 255;
  let sw = 0, sr = 0, sg = 0, sb = 0, n = 0;
  for (let k = 0; k < K; k++) {
    const qk = q[base + k]; if (!(qk > 0)) continue;
    const ck = c[base + k];
    const rk = ck & 255, gk = (ck >>> 8) & 255, bk = (ck >>> 16) & 255;
    const dd = Math.abs(rk - r0) + Math.abs(gk - g0) + Math.abs(bk - b0);
    if (dd >= agree) continue;
    let w = qk * qk * (1 - dd / agree);
    if (useExpo) w *= expoWeight([rk, gk, bk]);
    sw += w; sr += w * rk; sg += w * gk; sb += w * bk; n++;
  }
  if (!(sw > 0) || !n) return false;
  let mr = sr / sw, mg = sg / sw, mb = sb / sw;
  // r268: unsharp по цвету между видами. Каждый вид — независимый сэмпл одного и того же 3D-пункта;
  // «опора» несёт высокочастотную деталь кадра, среднее — шумоподавление. Возвращаем mean + k·(опора − mean):
  // деталь (микроконтраст) возвращается, а шум остаётся усреднённым. k = detailBoost (0…1.5).
  const kd = +o.detailBoost || 0;
  if (kd > 0) {
    mr += kd * (r0 - mr); mg += kd * (g0 - mg); mb += kd * (b0 - mb);
  }
  out[0] = mr; out[1] = mg; out[2] = mb;
  return true;
}

// ======================= r145: улучшение цвета (opt.improve) =======================
// 1) Статистика кадра: перцентили яркости 5–95 % и средние R/G/B (для нормализации экспозиции
//    и баланса белого ПО КАДРАМ, как в Lixel Studio; без выбросов — по гистограмме).
function frameStats(img, step) {
  const st = step || 8, Y = img.Y, sY = img.sY, w = img.w, h = img.h;
  const U = img.U, V = img.V, sU = img.sU, uvs = img.uvStep || 1, full = img.fullRange;
  const hist = new Uint32Array(256);
  let n = 0, mr = 0, mg = 0, mb = 0, my = 0;
  for (let y = 0; y < h; y += st) {
    const row = y * sY;
    for (let x = 0; x < w; x += st) {
      const yy = Y[row + x]; hist[yy]++; my += yy;
      const q = (y >> 1) * sU + (x >> 1) * uvs, cb = U[q] - 128, cr = V[q] - 128;
      let r, g, b;
      if (full) { r = yy + 1.402 * cr; g = yy - 0.344136 * cb - 0.714136 * cr; b = yy + 1.772 * cb; }
      else { const c = 1.164383 * (yy - 16); r = c + 1.596027 * cr; g = c - 0.391762 * cb - 0.812968 * cr; b = c + 2.017232 * cb; }
      mr += r < 0 ? 0 : (r > 255 ? 255 : r); mg += g < 0 ? 0 : (g > 255 ? 255 : g); mb += b < 0 ? 0 : (b > 255 ? 255 : b);
      n++;
    }
  }
  if (!n) return null;
  const lo = Math.floor(n * 0.05), hi = Math.ceil(n * 0.95);
  let acc = 0, p5 = 0, p95 = 255, got5 = false;
  for (let k = 0; k < 256; k++) { acc += hist[k]; if (!got5 && acc >= lo) { p5 = k; got5 = true; } if (acc >= hi) { p95 = k; break; } }
  if (!(p95 > p5 + 8)) { p5 = Math.max(0, p5 - 8); p95 = Math.min(255, p95 + 8); }
  return { p5, p95, meanY: my / n, meanR: mr / n, meanG: mg / n, meanB: mb / n };
}
// 2) Подготовка кадра к основной проекции: растяжка контраста по 5–95 %, экспозиция и WB к общим
//    целевым средним (по пробным кадрам), с ограничением усиления — без «пересвета»/«недосвета».
// r267: параметры нормализации кадра (вынесено из prepareFrame, чтобы тем же расчётом оценивать
// остаточный gain кадров на пробных кадрах: frameGainPlan).
function frameTransform(st, target, o) {
  const lim = (v, a, b) => v < a ? a : (v > b ? b : v);
  const sc = 235 / Math.max(8, st.p95 - st.p5);   // r145: p95 → 235, а не 255 — не выжигаем света
  const meanAfter = Math.max(1, (st.meanY - st.p5) * sc);
  const exp = target ? lim(target.meanY / meanAfter, o.normGainMin, o.normGainMax) : 1;
  // баланс белого — ТОЛЬКО по цветности (доля канала), иначе экспозиция применялась бы дважды
  let gr = 1, gg = 1, gb = 1;
  // r201: нейтральный target убирает синий каст, который накапливался при WB к среднему кадров.
  const wbTarget = (target && o.neutralWB) ? { meanR: target.meanY, meanG: target.meanY, meanB: target.meanY } : target;
  if (wbTarget && o.wb) {
    const sumS = Math.max(1e-6, st.meanR + st.meanG + st.meanB), sumT = Math.max(1e-6, wbTarget.meanR + wbTarget.meanG + wbTarget.meanB);
    gr = lim((wbTarget.meanR / sumT) / Math.max(1e-6, st.meanR / sumS), 0.85, 1.2);
    gg = lim((wbTarget.meanG / sumT) / Math.max(1e-6, st.meanG / sumS), 0.85, 1.2);
    gb = lim((wbTarget.meanB / sumT) / Math.max(1e-6, st.meanB / sumS), 0.85, 1.2);
    const gm = Math.cbrt(gr * gg * gb) || 1; gr /= gm; gg /= gm; gb /= gm;
  }
  return { off: st.p5, scale: sc, wb: [gr * exp, gg * exp, gb * exp] };
}
function prepareFrame(img, st, target, o) {
  if (!st) return;
  const t = frameTransform(st, target, o);
  img.norm = { off: t.off, scale: t.scale };
  img.wb = t.wb;
}
// r267: оценка остаточного gain кадров по ОДНИМ И ТЕМ ЖЕ 3D-точкам.
// На этапе пробы точки каждого кадра проецируются ещё и в предыдущий пробный кадр той же камеры, поэтому
// отношение цветов = отношение экспозиций кадров (сцена одна и та же). Медиана по тысячам точек устойчива
// к бликам и окклюзиям. Дальше — цепочка по времени, центрирование, сглаживание, сила gainStrength и
// ограничение ±gainClamp; итог — плавная коррекция ВСЕХ кадров (в т.ч. не пробных) по времени.
function frameGainPlan(pairs, o) {
  if (!pairs || !pairs.length) return null;
  const cams = new Map(); let used = 0, maxAbs = 0, sumAbs = 0, sumN = 0;
  const lim = +o.gainClamp || 0.12, strength = o.gainStrength != null ? Math.max(0, Math.min(1, o.gainStrength)) : 0.6;
  for (let ri = 0; ri < pairs.length; ri++) {
    const list = pairs[ri]; if (!list || list.length < 4) continue;
    const n = list.length;
    const b = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
    for (let j = 1; j < n; j++) for (let ch = 0; ch < 3; ch++) {
      let d = list[j].d[ch];
      if (d > 0.35) d = 0.35; else if (d < -0.35) d = -0.35;
      b[ch][j] = b[ch][j - 1] + d;
    }
    for (let ch = 0; ch < 3; ch++) {
      let mean = 0; for (let j = 0; j < n; j++) mean += b[ch][j]; mean /= n;
      const sm = new Float64Array(n);
      for (let j = 0; j < n; j++) {
        const a = Math.max(0, j - 1), z = Math.min(n - 1, j + 1);
        let s = 0, c = 0; for (let q = a; q <= z; q++) { s += b[ch][q] - mean; c++; }
        let v = strength * s / c;
        if (v > lim) v = lim; else if (v < -lim) v = -lim;
        sm[j] = v;
      }
      b[ch] = sm;
    }
    const ts = new Float64Array(n);
    for (let j = 0; j < n; j++) ts[j] = list[j].t;
    cams.set(ri, { t: ts, b });
    used++;
    for (let ch = 0; ch < 3; ch++) for (let j = 0; j < n; j++) { const abs = Math.abs(b[ch][j]); if (abs > maxAbs) maxAbs = abs; sumAbs += abs; sumN++; }
  }
  if (!used) return null;
  return { cams, stats: { cams: used, frames: Math.round(sumN / 3), meanAbs: +(sumAbs / Math.max(1, sumN)).toFixed(4), maxAbs: +maxAbs.toFixed(4), strength, clamp: lim }, clamp: lim };
}
// gain кадра по плану: линейная интерполяция по времени внутри камеры, ограничение ±gainClamp, exp(-b)
function frameGainAt(plan, ri, t, out) {
  const c = plan.cams.get(ri); if (!c) return false;
  const ts = c.t, n = ts.length; if (n < 2) return false;
  let i;
  if (t <= ts[0]) i = 0; else if (t >= ts[n - 1]) i = n - 2;
  else { let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] <= t) lo = m; else hi = m; } i = lo; }
  const dt = ts[i + 1] - ts[i]; const w = dt > 0 ? Math.max(0, Math.min(1, (t - ts[i]) / dt)) : 0;
  const lim = plan.clamp;
  for (let ch = 0; ch < 3; ch++) {
    let b = c.b[ch][i] * (1 - w) + c.b[ch][i + 1] * w;
    if (b > lim) b = lim; else if (b < -lim) b = -lim;
    out[ch] = Math.exp(-b);
  }
  return true;
}
// 3) Локальная резкость (|лапласиан| яркости) — вес кадра на точку: резкие кадры выигрывают.
function sharpAt(img, u, v) {
  const x = u | 0, y = v | 0;
  if (x < 1 || y < 1 || x >= img.w - 1 || y >= img.h - 1) return 0;
  const Y = img.Y, sY = img.sY, p = y * sY + x, c = Y[p];
  return Math.abs(4 * c - Y[p - 1] - Y[p + 1] - Y[p - sY] - Y[p + sY]);
}
function yAt(img, u, v) {
  const x = u | 0, y = v | 0;
  if (x < 0 || y < 0 || x >= img.w || y >= img.h) return 128;
  return img.Y[y * img.sY + x];
}
// 4) Глобальная цветокоррекция «как в Lixel»: тоновая кривая по яркости (не просто умножение)
//    + насыщенность. Кривая = gain·v до knee, с защитой теней/светов от выгорания.
function gradeLUT(o) {
  const N = 1024, raw = new Float64Array(N), g = o.gradeGain, d = o.gradeDark, K = o.gradeKnee;
  const vk = d + (K - d) / g;
  for (let k = 0; k < N; k++) {
    const v = k * 255 / (N - 1);
    raw[k] = v <= d ? v : (v <= vk ? d + g * (v - d) : K + (255 - K) * (v - vk) / Math.max(1e-6, 256 - vk));
  }
  const L = new Float32Array(N);
  for (let k = 0; k < N; k++) L[k] = Math.max(0, Math.min(255, raw[k]));
  L[0] = 0; for (let k = 1; k < N; k++) if (L[k] < L[k - 1]) L[k] = L[k - 1];
  return L;
}
const _lutAt = (LUT, v) => { const N1 = LUT.length - 1; if (!(v > 0)) return 0; if (v >= 255) return LUT[N1]; const q = v * N1 / 255, i = Math.floor(q), t = q - i; return LUT[i] + (LUT[Math.min(N1, i + 1)] - LUT[i]) * t; };
function gradeRGB(rgb, k, LUT, sat) {
  let r = rgb[k], g = rgb[k + 1], b = rgb[k + 2];
  const L = 0.299 * r + 0.587 * g + 0.114 * b;
  if (LUT && L > 0.5) {
    const f = _lutAt(LUT, L) / L;
    r *= f; g *= f; b *= f;
    // каналы не должны «выгорать» выше собственной кривой
    if (r > L) { const c = _lutAt(LUT, r); if (r > c) r = c; }
    if (g > L) { const c = _lutAt(LUT, g); if (g > c) g = c; }
    if (b > L) { const c = _lutAt(LUT, b); if (b > c) b = c; }
  }
  if (sat && sat !== 1) {
    const L2 = 0.299 * r + 0.587 * g + 0.114 * b;
    r = L2 + sat * (r - L2); g = L2 + sat * (g - L2); b = L2 + sat * (b - L2);
  }
  rgb[k] = r < 0 ? 0 : (r > 255 ? 255 : r);
  rgb[k + 1] = g < 0 ? 0 : (g > 255 ? 255 : g);
  rgb[k + 2] = b < 0 ? 0 : (b > 255 ? 255 : b);
}
// 5) 8-битное округление с упорядоченным дизерингом (без полос на градиентах)
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const dithOff = (i) => (BAYER4[((i & 3) << 2) | ((i >> 2) & 3)] / 16) - 0.5;

// ======================= r173: анти-«зерно» цвета =======================
// Медианное сглаживание поля средних цветов 2-см ячеек (3×3, iters проходов). Возвращает
// { r, g, b, valid } — сглаженные средние; границы сохраняются на этапе применения (см. ниже):
// точка, чей цвет сильно отличается от сглаженного (|Δ|>edge), сохраняет свой цвет — край не размывается.
function smoothCellColors(mR, mG, mB, valid, nU, nV, iters) {
  const N = nU * nV;
  let aR = mR, aG = mG, aB = mB, av = valid;
  let bR = new Float32Array(N), bG = new Float32Array(N), bB = new Float32Array(N), bv = new Uint8Array(N);
  const vr = new Float64Array(9), vg = new Float64Array(9), vb = new Float64Array(9);
  const med = (a, n) => { // медиана для n<=9
    for (let i = 1; i < n; i++) { const x = a[i]; let j = i - 1; while (j >= 0 && a[j] > x) { a[j + 1] = a[j]; j--; } a[j + 1] = x; }
    return a[n >> 1];
  };
  const it = Math.max(0, iters | 0);
  for (let k = 0; k < it; k++) {
    for (let iv = 0; iv < nV; iv++) {
      for (let iu = 0; iu < nU; iu++) {
        const k0 = iu + iv * nU;
        if (!av[k0]) { bv[k0] = 0; continue; }
        let n = 0;
        for (let dv = -1; dv <= 1; dv++) {
          const jv = iv + dv; if (jv < 0 || jv >= nV) continue;
          for (let du = -1; du <= 1; du++) {
            const ju = iu + du; if (ju < 0 || ju >= nU) continue;
            const k2 = ju + jv * nU; if (!av[k2]) continue;
            vr[n] = aR[k2]; vg[n] = aG[k2]; vb[n] = aB[k2]; n++;
          }
        }
        if (!n) { bv[k0] = 0; continue; }
        bR[k0] = med(vr, n); bG[k0] = med(vg, n); bB[k0] = med(vb, n); bv[k0] = 1;
      }
    }
    let t;
    t = aR; aR = bR; bR = t; t = aG; aG = bG; bG = t; t = aB; aB = bB; bB = t; t = av; av = bv; bv = t;
  }
  return { r: aR, g: aG, b: aB, valid: av };
}
// Замена цвета точки на сглаженный: только если отличие не «крайнее» (иначе — резкая граница, цвет свой).
const denoiseReplace = (own, sm, edge) => Math.max(Math.abs(own[0] - sm[0]), Math.abs(own[1] - sm[1]), Math.abs(own[2] - sm[2])) <= edge;

/**
 * recolor(src, dst, { index, posesText, decode, onProgress, tmpDir, opt }) → Promise<stats>
 *   index — результат xbin-core.open(); decode(bytes, frame) — декодер кадра; результат dst — копия src с новым RGB.
 */
// ---- ревизия 47: уточнение ориентации кадра ----
// малый поворот (градусы, в осях камеры) поверх позы: A' = R(δ)·A; R = Rz·Ry·Rx
function rotDeg(ax, ay, az) {
  const D = Math.PI / 180, cx = Math.cos(ax * D), sx = Math.sin(ax * D), cy = Math.cos(ay * D), sy = Math.sin(ay * D), cz = Math.cos(az * D), sz = Math.sin(az * D);
  return [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx, sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx, -sy, cy * sx, cy * cx];
}
function applyRot(R, A) {
  const O = Float64Array.from(A);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) O[r * 4 + c] = R[r * 3] * A[c] + R[r * 3 + 1] * A[4 + c] + R[r * 3 + 2] * A[8 + c];
  return O;
}
function lumaAt(img, u, v) {   // яркость Y кадра, билинейно
  const w = img.w, h = img.h; if (u < 0 || v < 0 || u > w - 1.001 || v > h - 1.001) return -1;
  const x0 = u | 0, y0 = v | 0, fx = u - x0, fy = v - y0, Y = img.Y, sY = img.sY, p = y0 * sY + x0;
  return (Y[p] * (1 - fx) + Y[p + 1] * fx) * (1 - fy) + (Y[p + sY] * (1 - fx) + Y[p + sY + 1] * fx) * fy;
}
// Поворот кадра (до alignMax°), при котором яркость кадра лучше всего совпадает с цветом облака в окне кадра:
// корреляция по выборке до alignPts точек, поиск по координатам 0,4° → 0,05°, старт — поправка прошлого кадра той же камеры.
// → { A, ang, gain } или null (мало точек или поправка не улучшает совпадение заметно).
// направления поиска: 6 осевых (по умолчанию) или все 26 соседей куба ('full', как в первой версии r47 — в 4–5 раз дольше)
const D6 = [1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1], D26 = [];
for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (dx || dy || dz) D26.push(dx, dy, dz);
function alignFrame(project, pts, A, tl, o, img, start, R) {
  let tot = 0; for (const B of pts) for (let i = 0; i < B.n; i++) if (Math.abs(B.T[i] - tl) <= o.window) tot++;
  if (tot < o.alignMin) return null;
  // выборка ~3·alignPts точек окна → видимые (z-буфер по выборке, исходная поза) → до alignPts точек в осях камеры
  const step = Math.max(1, Math.ceil(tot / (3 * o.alignPts))), m = Math.ceil(tot / step) + 1;
  const S = { n: 0, P: new Float32Array(m * 3), T: new Float32Array(m), L: new Float32Array(m) };
  let k = 0;
  for (const B of pts) for (let i = 0; i < B.n; i++) {
    if (Math.abs(B.T[i] - tl) > o.window) continue; if ((k++ % step) !== 0 || S.n >= m) continue;
    const j = S.n++; S.P[j * 3] = B.P[i * 3]; S.P[j * 3 + 1] = B.P[i * 3 + 1]; S.P[j * 3 + 2] = B.P[i * 3 + 2]; S.T[j] = B.T[i]; S.L[j] = B.L[i];
  }
  const vis = []; project([S], A, tl, o.window, (B, i) => { vis.push(i); });
  if (vis.length < o.alignMin) return null;
  const vs = Math.max(1, Math.ceil(vis.length / o.alignPts)), n = Math.ceil(vis.length / vs);
  const C = new Float64Array(n * 3), Lv = new Float64Array(n);
  for (let q = 0, t = 0; q < vis.length && t < n; q += vs, t++) {
    const i = vis[q], px = S.P[i * 3], py = S.P[i * 3 + 1], pz = S.P[i * 3 + 2];
    C[t * 3] = A[0] * px + A[1] * py + A[2] * pz + A[3]; C[t * 3 + 1] = A[4] * px + A[5] * py + A[6] * pz + A[7]; C[t * 3 + 2] = A[8] * px + A[9] * py + A[10] * pz + A[11]; Lv[t] = S.L[i];
  }
  const uv = new Float64Array(3), cosM = Math.cos(o.thetaMax);
  const corrOf = (ax, ay, az) => {
    const Rr = rotDeg(ax, ay, az); let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, c = 0;
    for (let t = 0; t < n; t++) {
      const x0 = C[t * 3], y0 = C[t * 3 + 1], z0 = C[t * 3 + 2];
      const x = Rr[0] * x0 + Rr[1] * y0 + Rr[2] * z0, y = Rr[3] * x0 + Rr[4] * y0 + Rr[5] * z0, z = Rr[6] * x0 + Rr[7] * y0 + Rr[8] * z0;
      if (z < Math.sqrt(x * x + y * y + z * z) * cosM) continue;
      projectKB4(R, x, y, z, uv); const lx = lumaAt(img, uv[0], uv[1]); if (lx < 0) continue;
      const ly = Lv[t]; sx += lx; sy += ly; sxx += lx * lx; syy += ly * ly; sxy += lx * ly; c++;
    }
    if (c < o.alignMin) return -2;
    const vx = sxx - sx * sx / c, vy = syy - sy * sy / c; return vx > 0 && vy > 0 ? (sxy - sx * sy / c) / Math.sqrt(vx * vy) : -2;
  };
  const c0 = corrOf(0, 0, 0); if (c0 <= -1) return null;
  let best = [0, 0, 0], bc = c0, st0 = 0.4;
  if (start && (start[0] || start[1] || start[2])) { const cs = corrOf(start[0], start[1], start[2]); if (cs > bc) { bc = cs; best = start.slice(); st0 = 0.2; } }
  const lim = o.alignMax, full = o.alignSearch === 'full';
  for (let st = st0; st >= 0.05 - 1e-9; st /= 2) {
    let moved = true, guard = 0;
    const D = full ? D26 : D6;
    while (moved && guard++ < (full ? 3 : 6)) {
      moved = false; const [bx, by, bz] = best;
      for (let q = 0; q < D.length; q += 3) {
        const x = bx + D[q] * st, y = by + D[q + 1] * st, z = bz + D[q + 2] * st; if (Math.abs(x) > lim || Math.abs(y) > lim || Math.abs(z) > lim) continue;
        const c = corrOf(x, y, z); if (c > bc + 1e-4) { bc = c; best = [x, y, z]; moved = true; }
      }
    }
  }
  if (!(bc > c0 + 0.005)) return null;
  return { A: applyRot(rotDeg(best[0], best[1], best[2]), A), ang: best, gain: bc - c0 };
}
// r179: отбор кадров — не декодировать все 12 тыс. кадров, если соседние почти одинаковы.
// Оставляем кадр, если камера (для каждого канала отдельно) сместилась на stepM метров или
// повернулась на stepDeg градусов, либо прошло maxGap секунд; frameStride — простой шаг по кадрам.
// Первый и последний кадр каждого канала сохраняются всегда (нужны точкам у краёв съёмки).
function selectFrames(frames, P, o) {
  const stride = Math.max(1, Math.floor(o.frameStride || 1));
  const stepM = o.frameStepM > 0 ? o.frameStepM : 0;
  const stepDeg = o.frameStepDeg > 0 ? o.frameStepDeg : 0;
  const maxGap = o.frameMaxGap > 0 ? o.frameMaxGap : 0;
  if (stride <= 1 && !stepM && !stepDeg) return { frames, kept: frames.length };
  const lastOfCh = new Map();
  for (const f of frames) lastOfCh.set(f.R.ch, f);
  const T = new Float64Array(16);
  const st = new Map();   // ch → { pos:[x,y,z], R:Float64Array(9), t, idx, n }
  const out = [];
  const cosMin = stepDeg ? Math.cos(stepDeg * Math.PI / 180) : 2;
  for (const f of frames) {
    const s = st.get(f.R.ch);
    if (!s) {
      st.set(f.R.ch, { f, idx: 1, pos: (() => { poseAt(P, f.t, T); return [T[3], T[4], T[5]]; })(), R: (() => { poseAt(P, f.t, T); return [T[0], T[1], T[2], T[4], T[5], T[6], T[8], T[9], T[10]]; })() });
      out.push(f); continue;
    }
    s.idx++;
    let keep = stride > 1 && (s.idx % stride) === 1;
    if (!keep && maxGap && (f.t - s.f.t) >= maxGap) keep = true;
    if (!keep && (stepM || stepDeg)) {
      poseAt(P, f.t, T);
      const dx = T[3] - s.pos[0], dy = T[4] - s.pos[1], dz = T[5] - s.pos[2];
      if (stepM && (dx * dx + dy * dy + dz * dz) >= stepM * stepM) keep = true;
      if (!keep && stepDeg) {   // угол между поворотами: trace(R1ᵀR2)
        const A = s.R, B = [T[0], T[1], T[2], T[4], T[5], T[6], T[8], T[9], T[10]];
        let tr = 0;
        for (let r = 0; r < 3; r++) tr += A[0 + r] * B[0 + r] + A[3 + r] * B[3 + r] + A[6 + r] * B[6 + r];
        if (tr <= 1 + 2 * cosMin) keep = true;
      }
    }
    if (f === lastOfCh.get(f.R.ch)) keep = true;
    if (keep) {
      poseAt(P, f.t, T);
      st.set(f.R.ch, { f, idx: s.idx, pos: [T[3], T[4], T[5]], R: [T[0], T[1], T[2], T[4], T[5], T[6], T[8], T[9], T[10]] });
      out.push(f);
    }
  }
  return { frames: out, kept: out.length };
}

async function recolor(src, dst, a) {
  const o = Object.assign({}, DEF, (a && a.opt) || {});
  const prog = typeof a.onProgress === 'function' ? a.onProgress : () => {};
  const t0ms = Date.now();
  const tm = { read: 0, decode: 0, norm: 0, project: 0, finalize: 0, pilot: 0, fill: 0, denoise: 0, write: 0, select: 0, framesDecoded: 0 };
  const nowMs = () => Date.now();
  const X = a.index; if (!X || !X.frames) throw new Error('нет оглавления .xbin');
  const chs = Object.keys(X.frames).filter(k => X.frames[k].length > 0);
  if (!chs.length) throw new Error('в .xbin нет кадров камер');
  const RG = rigs(X.calib, chs);
  const P = parsePoses(a.posesText || ''); if (P.n < 2) throw new Error('нужна траектория сканера с ориентацией (poses.csv: t,x,y,z,qx,qy,qz,qw)');
  const fd = fs.openSync(src, 'r'); let xfd = null, ofd = null;
  const tmp = fs.mkdtempSync(path.join(a.tmpDir || path.dirname(dst), '.recolor-'));
  try {
    const H = readHeader(fd);
    if (H.tOff === undefined) throw new Error('в LAS нет времени точек — цвет по фото невозможен');
    if (H.rgb === undefined) throw new Error('в формате LAS нет цвета (нужен формат 2/3/5/7/8/10)');
    if (H.n < o.minPoints) throw new Error('слишком мало точек');
    // кадры обеих камер по времени; рабочий интервал — пересечение траектории и кадров
    const frames = [];
    for (const R of RG) for (const f of X.frames[R.ch]) if (f.t >= P.t[0] && f.t <= P.t[P.n - 1]) frames.push({ t: f.t, off: f.off, len: f.len, R, src: f });
    frames.sort((p, q) => p.t - q.t);
    if (frames.length < 2) throw new Error('кадры .xbin не совпадают по времени с траекторией');
    const T0 = frames[0].t - o.window - 1, T1 = frames[frames.length - 1].t + o.window + 1;
    const ox = P.p[0], oy = P.p[1], oz = P.p[2];
    const BS = o.bucket, NB = Math.max(1, Math.ceil((T1 - T0) / BS));
    // ---- 1: раскладка точек по корзинам времени (x,y,z,t float32 + исходный цвет 3 байта + 1 — для пробы)
    const REC = 20, bufs = new Array(NB).fill(null), fill = new Int32Array(NB), cnt = new Float64Array(NB);
    const BUF = Math.max(REC * 1024, Math.min(1 << 20, Math.floor((192 << 20) / NB / REC) * REC));
    const flush = (b) => { if (!fill[b]) return; fs.appendFileSync(path.join(tmp, b + '.p'), bufs[b].subarray(0, fill[b])); fill[b] = 0; };
    let colorMax = 0, inWin = 0;
    const bucketOf = (t) => { if (!(t >= T0 && t < T1)) return -1; const b = Math.floor((t - T0) / BS); return b < NB ? b : -1; };
    scanLas(fd, H, (buf, first, c) => {
      for (let j = 0, q = 0; j < c; j++, q += H.rl) {
        const r = buf.readUInt16LE(q + H.rgb); if (r > colorMax) colorMax = r;
        const t = buf.readDoubleLE(q + H.tOff), b = bucketOf(t); if (b < 0) continue;
        if (!bufs[b]) bufs[b] = Buffer.allocUnsafe(BUF);
        if (fill[b] + REC > BUF) flush(b);
        const w = bufs[b], p = fill[b];
        w.writeFloatLE(buf.readInt32LE(q) * H.sx + H.ox - ox, p); w.writeFloatLE(buf.readInt32LE(q + 4) * H.sy + H.oy - oy, p + 4); w.writeFloatLE(buf.readInt32LE(q + 8) * H.sz + H.oz - oz, p + 8);
        w.writeFloatLE(t - T0, p + 12);
        w.writeUInt16LE(r, p + 16); w.writeUInt16LE(buf.readUInt16LE(q + H.rgb + 2), p + 18);   // R, G — для проверки совпадения (яркость ≈ (R+G)/2 достаточно)
        fill[b] += REC; cnt[b]++; inWin++;
      }
      prog(0.08 * (first + c) / H.n, 'Цвет по фото: раскладка точек…');
    });
    for (let b = 0; b < NB; b++) { flush(b); bufs[b] = null; }
    if (inWin < o.minPoints) throw new Error('время точек LAS не совпадает со временем кадров .xbin');
    // кадры, в окне которых нет точек (облако — часть съёмки), не декодируются
    { const has = (tl) => { for (let b = Math.max(0, Math.floor((tl - o.window) / BS)), b1 = Math.min(NB - 1, Math.floor((tl + o.window) / BS)); b <= b1; b++) if (cnt[b]) return true; return false; };
      let k = 0; for (const f of frames) if (has(f.t - T0)) frames[k++] = f; frames.length = k; }
    if (!frames.length) throw new Error('время точек LAS не совпадает со временем кадров .xbin');
    // r179: отбор кадров — не декодировать все 12 тыс., если соседние кадры почти одинаковы
    { const tSel = nowMs(); const strideOn = o.frameStride > 1 && frames.length >= (o.frameStrideMinFrames || 64);
      const selOn = o.improve ? (strideOn || o.frameStepM > 0 || o.frameStepDeg > 0) : (o.frameStepM > 0 || o.frameStepDeg > 0);
      const sel = selOn ? selectFrames(frames, P, o) : { frames, kept: frames.length }; tm.select = nowMs() - tSel; tm.framesTotal = frames.length;
      if (sel.frames !== frames) { frames.length = 0; for (const f of sel.frames) frames.push(f); }
      tm.framesSelected = frames.length; }
    if (frames.length < 2) throw new Error('слишком мало кадров после отбора (frameStride/frameStepM/frameStepDeg)');
    const c16 = colorMax > 255, cdiv = c16 ? 256 : 1;
    const loadBucket = (b) => {
      const f = path.join(tmp, b + '.p'); if (!cnt[b] || !fs.existsSync(f)) return null;
      const B = fs.readFileSync(f), n = Math.floor(B.length / REC);
      const Pp = new Float32Array(n * 3), Tt = new Float32Array(n), L = new Float32Array(n);
      for (let i = 0, q = 0; i < n; i++, q += REC) { Pp[i * 3] = B.readFloatLE(q); Pp[i * 3 + 1] = B.readFloatLE(q + 4); Pp[i * 3 + 2] = B.readFloatLE(q + 8); Tt[i] = B.readFloatLE(q + 12); L[i] = (B.readUInt16LE(q + 16) + B.readUInt16LE(q + 18)) / (2 * cdiv); }
      return { b, n, P: Pp, T: Tt, L };
    };
    if (!a.readFrame) xfd = fs.openSync(X.path, 'r');
    const readBytes = (f) => { if (a.readFrame) return a.readFrame(f.src, f.R.ch); const bb = Buffer.allocUnsafe(f.len); let got = 0; while (got < f.len) { const r = fs.readSync(xfd, bb, got, f.len - got, f.off + got); if (!r) break; got += r; } return bb.subarray(0, got); };
    const projs = new Map(RG.map(R => [R, makeProjector(R, o)]));
    const Tw = new Float64Array(16);
    const camPose = (f) => { poseAt(P, f.t, Tw); const Twc = mul4(Tw, f.R.T); const Tcw = invRigid(Twc); return Tcw; };   // мир (отн. origin) → камера
    const toLocal = (Tcw) => { // учесть origin: Pw = Pl + o → Pc = R·Pl + (R·o + t)
      const A = Float64Array.from(Tcw); A[3] += Tcw[0] * ox + Tcw[1] * oy + Tcw[2] * oz; A[7] += Tcw[4] * ox + Tcw[5] * oy + Tcw[6] * oz; A[11] += Tcw[8] * ox + Tcw[9] * oy + Tcw[10] * oz; return A; };
    const windowBuckets = (tl, cache) => { const out = []; const b0 = Math.max(0, Math.floor((tl - o.window) / BS)), b1 = Math.min(NB - 1, Math.floor((tl + o.window) / BS)); for (let b = b0; b <= b1; b++) { let B = cache.get(b); if (B === undefined) { B = loadBucket(b); cache.set(b, B); } if (B) out.push(B); } return out; };
    const MG = o.maskGrid, mgw = MG[0], mgh = MG[1];
    // ---- r145: динамическая маска (если передана) — «люди» не получают цвет
    let dynSet = null, dynGrid = null;
    if (o.improve && (a.dyn || o.dyn)) {
      const D = a.dyn || o.dyn, sets = D.sets || (D.keys ? [D] : []);
      dynSet = new Set(); dynGrid = [];
      for (const s of sets) {
        const g = s.grid || {}, keys = s.keys || [];
        const nx = Number(g.nx) || 1, ny = Number(g.ny) || 1;
        dynGrid.push({ gx: Number(g.gx) || 0, gy: Number(g.gy) || 0, gz: Number(g.gz) || 0, v: Number(g.v) || 0.1, nx, ny });
        const addKey = (v) => { const q = Math.round(Number(v)); if (Number.isFinite(q)) dynSet.add(q); };
        if (keys && typeof keys.forEach === 'function' && !Array.isArray(keys) && !(keys instanceof Float64Array)) keys.forEach(addKey);
        else for (let k = 0; k < keys.length; k++) addKey(keys[k]);
      }
      if (!dynSet.size) dynSet = null;
    }
    const inDyn = dynSet ? (wx, wy, wz) => {
      for (const g of dynGrid) {
        const ix = Math.floor((wx - g.gx) / g.v), iy = Math.floor((wy - g.gy) / g.v), iz = Math.floor((wz - g.gz) / g.v);
        const key = Math.round(ix + g.nx * (iy + g.ny * iz));
        if (dynSet.has(key)) return true;
      }
      return false;
    } : null;
    // ---- 2: проба — маска кадра (оператор, корпус) и проверка совпадения фото с облаком
    const nPilot = Math.min(o.pilotFrames, frames.length);
    const mSum = RG.map(() => new Float64Array(mgw * mgh)), mCnt = RG.map(() => new Float64Array(mgw * mgh));
    const pilotStats = [];
    // r267: остаточный gain кадров — по одинаковым 3D-точкам, спроецированным в текущий и в предыдущий
    // пробный кадр этой же камеры: точное соответствие пикселей даёт надёжное отношение экспозиций.
    const prevCam = RG.map(() => null), gainPairs = RG.map(() => []);
    let corrS = 0, corrN = 0;
    {
      const cache = new Map(); const rgb = new Float64Array(3), rgb2 = new Float64Array(3), uv2 = new Float64Array(3);
      const pick = []; for (let k = 0; k < nPilot; k++) pick.push(Math.min(frames.length - 1, Math.floor((k + 0.5) * frames.length / nPilot)));
      for (let k = 0; k < pick.length; k++) {
        const f = frames[pick[k]], tl = f.t - T0;
        for (const key of cache.keys()) if (key * BS + BS < tl - o.window - BS || key * BS > tl + o.window + BS) cache.delete(key);
        const pts = windowBuckets(tl, cache); if (!pts.length) continue;
        const tP = nowMs();
        const img = await a.decode(readBytes(f), f);
        tm.pilot += nowMs() - tP;
        const gainOn = !!(o.improve && o.frameGain && o.frameNorm);
        if (o.improve && o.frameNorm) { const fst = frameStats(img); if (fst) pilotStats.push(fst); }
        img.cubic = !!(o.improve && o.chromaBicubic);
        img.sharpen = (o.improve && o.sharpenY) ? +o.sharpenY : 0;
        const Ls = [], Ps = [], cells = [];
        const ri = RG.indexOf(f.R);
        const A0p = toLocal(camPose(f));
        const prev = gainOn ? prevCam[ri] : null;
        const rat = prev ? [[], [], []] : null;
        projs.get(f.R)(pts, A0p, tl, o.window, (B, i, u, v) => {
          if (!sampleRGB(img, u, v, rgb)) return;
          Ls.push(B.L[i]); Ps.push((rgb[0] + rgb[1]) / 2);
          cells.push(Math.min(mgh - 1, (v / img.h * mgh) | 0) * mgw + Math.min(mgw - 1, (u / img.w * mgw) | 0));
          if (rat) {   // тот же 3D-пиксель в предыдущем пробном кадре этой камеры → отношение экспозиции
            const k3 = i * 3, px = B.P[k3], py = B.P[k3 + 1], pz = B.P[k3 + 2];
            const ap = prev.A;
            const x2 = ap[0] * px + ap[1] * py + ap[2] * pz + ap[3];
            const y2 = ap[4] * px + ap[5] * py + ap[6] * pz + ap[7];
            const z2 = ap[8] * px + ap[9] * py + ap[10] * pz + ap[11];
            const dd = Math.sqrt(x2 * x2 + y2 * y2 + z2 * z2);
            if (dd < o.dMin || dd > o.dMax) return;
            if (z2 < dd * Math.cos(o.thetaMax)) return;
            projectKB4(prev.R, x2, y2, z2, uv2);
            if (!(uv2[0] >= 0 && uv2[1] >= 0 && uv2[0] < prev.R.w - 1 && uv2[1] < prev.R.h - 1)) return;
            if (!sampleRGB(prev.img, uv2[0], uv2[1], rgb2)) return;
            rat[0].push(Math.log((rgb[0] + 2) / (rgb2[0] + 2)));
            rat[1].push(Math.log((rgb[1] + 2) / (rgb2[1] + 2)));
            rat[2].push(Math.log((rgb[2] + 2) / (rgb2[2] + 2)));
          }
        });
        if (gainOn) {
          if (rat && rat[0].length >= 64) {
            const d = [0, 0, 0];
            for (let ch = 0; ch < 3; ch++) { const arr = rat[ch]; arr.sort((x, y) => x - y); d[ch] = arr[arr.length >> 1]; }
            gainPairs[ri].push({ t: f.t, d });
          }
          const old = prevCam[ri];
          if (old && old.img !== img && old.img.close) old.img.close();
          prevCam[ri] = { A: A0p, R: f.R, img };
        } else if (img.close) img.close();
        const m = Ls.length; if (m < 200) continue;
        // яркость облака ≈ a·яркость фото + b (экспозиция кадра), остаток — по ячейкам
        let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
        for (let i = 0; i < m; i++) { const x = Ps[i], y = Ls[i]; sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y; }
        const vx = sxx - sx * sx / m, vy = syy - sy * sy / m, cxy = sxy - sx * sy / m;
        if (vx > 0 && vy > 0) { corrS += cxy / Math.sqrt(vx * vy) * m; corrN += m; }
        const ga = vx > 0 ? cxy / vx : 1, gb = (sy - ga * sx) / m;
        for (let i = 0; i < m; i++) { mSum[ri][cells[i]] += Math.abs(Ls[i] - (ga * Ps[i] + gb)); mCnt[ri][cells[i]]++; }
        prog(0.08 + 0.07 * (k + 1) / pick.length, 'Цвет по фото: проверка калибровки…');
      }
      for (const p of prevCam) if (p && p.img && p.img.close) p.img.close();
    }
    const corr = corrN ? corrS / corrN : 0;
    // r145: общие целевые средние (медианы по пробным кадрам) — к ним нормализуются все кадры
    let normTarget = null;
    if (o.improve && o.frameNorm && pilotStats.length) {
      const med = (arr) => { const a = arr.slice().sort((x, y) => x - y); return a[a.length >> 1]; };
      normTarget = { meanY: med(pilotStats.map(s => s.meanY)), meanR: med(pilotStats.map(s => s.meanR)),
        meanG: med(pilotStats.map(s => s.meanG)), meanB: med(pilotStats.map(s => s.meanB)) };
    }
    // r267: план покадрового gain (экспозиция/ББ) по перекрытию пробных кадров — плавная коррекция всех кадров
    const gainPlan = (o.improve && o.frameGain && o.frameNorm && normTarget) ? frameGainPlan(gainPairs, o) : null;
    const gainBuf = new Float64Array(3);
    // ревизия 24: облако, собранное из лидара этого же .xbin по этой же траектории (xbin-lidar.js), совпадает с кадрами по построению,
    // а его серый цвет — отражательная способность лидара, а не яркость: корреляция с фото у него низкая (0,1–0,3) и проверкой не служит
    const fromXbinLidar = /^BIM Twin xbin-lidar/.test(H.soft || '');
    if (!(corr >= o.minCorr) && !fromXbinLidar) throw new Error('фото сканера не совпадают с облаком (корреляция ' + corr.toFixed(2) + '): другая съёмка, траектория или облако сдвинуто');
    // маска: ячейки кадра с ошибкой > 1,6 медианы — вес плавно до 0 к 2,6 медианы
    const masks = RG.map((R, ri) => {
      const S = mSum[ri], C = mCnt[ri], vals = [];
      for (let c = 0; c < S.length; c++) if (C[c] >= 30) vals.push(S[c] / C[c]);
      vals.sort((p, q) => p - q); const med = vals.length ? vals[vals.length >> 1] : 0;
      const M = new Float32Array(S.length).fill(1); let off = 0;
      if (med > 0) for (let c = 0; c < S.length; c++) { if (C[c] < 30) continue; const e = S[c] / C[c] / med; const w = e <= 1.6 ? 1 : (e >= 2.6 ? 0 : 1 - (e - 1.6)); M[c] = w; if (w < 0.5) off++; }
      return { M, off, med };
    });
    // ---- 3: основной проход по кадрам; корзины держатся в памяти, пока их видят кадры окна
    const K = o.K, live = new Map(); let doneB = -1, colored = 0, views = 0;
    // ревизия 47: уточнение ориентации каждого кадра по облаку (поза из poses.csv ошибается на 0,1–0,8° — 2–13 пикселей кадра,
    // из-за этого соседние точки брали цвет из по-разному сдвинутых кадров: «зерно» и размытые края)
    const doAlign = !!o.align && !fromXbinLidar, alignPrev = RG.map(() => [0, 0, 0]), alignStat = { frames: 0, used: 0, gain: 0, deg: 0 };
    const cfile = (b) => path.join(tmp, b + '.c');
    const ensure = (b) => { let B = live.get(b); if (B !== undefined) return B; B = loadBucket(b); if (B) { B.q = new Float32Array(B.n * K); B.c = new Uint32Array(B.n * K); if (!doAlign) B.L = null; } live.set(b, B); return B; };
    const out3 = new Float64Array(3);
    const gradeL = o.improve && o.grade ? gradeLUT(o) : null;
    const gradeSat = o.improve && o.grade ? o.gradeSat : 1;
    const doDenoise = !!(o.improve && o.denoise && inWin <= (o.denoiseMaxPts || 60e6));
    const deferredGrade = false;   // r173: цветокоррекция — как в r145 (в finalize), денойз ПОСЛЕ; не меняем поведение r145
    const keepPts = !!(o.improve && (o.fill || doDenoise));
    // r173: пространственная согласованность кадра — карта «доминирующий кадр» в ячейке 5 см
    const sCell = o.improve && o.spatialFrame ? new Map() : null;
    const SC = Math.max(0.01, o.spatialCell || 0.05);
    const sKeyOf = (P, i) => { const q = i * 3, ix = Math.floor(P[q] / SC) + 4096, iy = Math.floor(P[q + 1] / SC) + 4096, iz = Math.floor(P[q + 2] / SC) + 4096; return (ix * 8192 + iy) * 8192 + iz; };
    const finalize = (b) => {
      const B = live.get(b); live.delete(b);
      if (!B) return;
      const C = Buffer.alloc(B.n * 4);
      const best = o.improve && o.bestView;
      for (let i = 0; i < B.n; i++) {
        let ok = false;
        if (best) {
          // r145/r173: лучший кадр по q; r173 — если второй согласован по цвету (|Δ|<=avgAgree), усредняем
          // два лучших взгляда — это снижает шум одного кадра, не давая «двоения» (только при согласии).
          const base = i * K; let mi = -1, mq = 0, mj = -1, mq2 = 0;
          for (let k = 0; k < K; k++) {
            const q = B.q[base + k];
            if (q > mq) { mq2 = mq; mj = mi; mq = q; mi = k; } else if (q > mq2) { mq2 = q; mj = k; }
          }
          if (mi >= 0) {
            if (o.multiView) {
              // r267: согласованное многоракурсное усреднение (K взглядов) вместо двух лучших
              ok = blendViews(B.q, B.c, base, K, o, out3);
            } else {
            const c = B.c[base + mi];
            out3[0] = c & 255; out3[1] = (c >>> 8) & 255; out3[2] = (c >>> 16) & 255; ok = true;
            if (o.avgBest && mj >= 0 && mq2 >= mq * 0.6) {
              const c2 = B.c[base + mj];
              const r2 = c2 & 255, g2 = (c2 >>> 8) & 255, b2 = (c2 >>> 16) & 255;
              if (Math.abs(out3[0] - r2) + Math.abs(out3[1] - g2) + Math.abs(out3[2] - b2) <= o.avgAgree * 3) {
                const w1 = mq * mq, w2 = mq2 * mq2, ws = w1 + w2;
                out3[0] = (out3[0] * w1 + r2 * w2) / ws;
                out3[1] = (out3[1] * w1 + g2 * w2) / ws;
                out3[2] = (out3[2] * w1 + b2 * w2) / ws;
              }
            }
            }
          }
        } else ok = resolveColor(B.q, B.c, i * K, K, o.agree, out3);
        if (!ok) continue;
        if (!deferredGrade && (gradeL || gradeSat !== 1)) gradeRGB(out3, 0, gradeL, gradeSat);
        const off = o.improve && o.dither ? dithOff(i) : 0;
        C[i * 4] = Math.max(0, Math.min(255, Math.round(out3[0] + off)));
        C[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(out3[1] + off)));
        C[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(out3[2] + off)));
        C[i * 4 + 3] = 1; colored++;
      }
      fs.writeFileSync(cfile(b), C);
      if (!keepPts) { try { fs.unlinkSync(path.join(tmp, b + '.p')); } catch (_) {} }
    };
    const rgb = new Float64Array(3), cosS = o.thetaSharp, thM = o.thetaMax;
    const queue = []; let qi = 0;
    const want = () => { while (queue.length < o.prefetch && qi < frames.length) { const f = frames[qi++]; queue.push({ f, p: Promise.resolve().then(() => a.decode(readBytes(f), f)) }); } };
    want();
    for (let fi = 0; fi < frames.length; fi++) {
      const { f, p } = queue.shift(); want();
      const tWait = nowMs();
      const tl = f.t - T0;
      const bLo = Math.max(0, Math.floor((tl - o.window) / BS));
      while (doneB + 1 < bLo) { doneB++; const tF = nowMs(); if (live.has(doneB)) finalize(doneB); tm.finalize += nowMs() - tF; }
      const pts = []; for (let b = bLo, b1 = Math.min(NB - 1, Math.floor((tl + o.window) / BS)); b <= b1; b++) { const B = ensure(b); if (B) pts.push(B); }
      const img = await p; tm.decode += nowMs() - tWait; tm.framesDecoded++;
      const tNorm = nowMs();
      if (o.improve && o.frameNorm) { const fst = frameStats(img); if (fst) prepareFrame(img, fst, normTarget, o); }
      // r267: остаточная экспозиция/ББ кадра — гладкая коррекция по перекрытию соседних кадров
      if (gainPlan && img.wb && frameGainAt(gainPlan, RG.indexOf(f.R), f.t, gainBuf)) { img.wb[0] *= gainBuf[0]; img.wb[1] *= gainBuf[1]; img.wb[2] *= gainBuf[2]; }
      // r268: режим выборки пикселей — бикубическая хрома + unsharp по яркости внутри кадра
      img.cubic = !!(o.improve && o.chromaBicubic);
      img.sharpen = (o.improve && o.sharpenY) ? +o.sharpenY : 0;
      tm.norm += nowMs() - tNorm;
      if (!pts.length) { if (img.close) img.close(); continue; }
      const M = masks[RG.indexOf(f.R)].M, iw = img.w, ih = img.h;
      let Acw = toLocal(camPose(f));
      if (doAlign) { const ri = RG.indexOf(f.R), r = alignFrame(projs.get(f.R), pts, Acw, tl, o, img, alignPrev[ri], f.R); alignStat.frames++; if (r) { Acw = r.A; alignPrev[ri] = r.ang; alignStat.used++; alignStat.gain += r.gain; alignStat.deg += Math.hypot(r.ang[0], r.ang[1], r.ang[2]); } }
      const tProj = nowMs();
      projs.get(f.R)(pts, Acw, tl, o.window, (B, i, u, v, th, d) => {
        const mk = M[Math.min(mgh - 1, (v / ih * mgh) | 0) * mgw + Math.min(mgw - 1, (u / iw * mgw) | 0)]; if (mk <= 0) return;
        const dt = (B.T[i] - tl) / o.window;
        const fth = th <= cosS ? 1 : Math.max(0, (thM - th) / (thM - cosS));
        let q = mk * fth * Math.exp(-dt * dt) / Math.max(d, 0.7); if (!(q > 0)) return;
        if (o.improve && o.sharp) q *= 0.45 + 0.55 * Math.min(1, sharpAt(img, u, v) / (o.lapScale || 12));
        if (o.improve && o.expoFix && !o.expoW) { const yy = yAt(img, u, v); if (yy <= 6 || yy >= 250) q *= 0.3; }
        if (inDyn) { const k3 = i * 3; if (inDyn(B.P[k3] + ox, B.P[k3 + 1] + oy, B.P[k3 + 2] + oz)) return; }
        const base = i * K; let mi = 0, mq = B.q[base];
        for (let k = 1; k < K; k++) if (B.q[base + k] < mq) { mq = B.q[base + k]; mi = k; }
        // r173: бонус кадру, который уже «доминирует» у соседей в 5-см ячейке (меньше спекла).
        // r179: Map.get только если бонус реально может пройти порог — иначе миллионы лишних lookup.
        let sk = -1;
        if (sCell) {
          if (q <= mq && q * (1 + o.spatialBoost) <= mq) return;
          sk = sKeyOf(B.P, i);
          const e = sCell.get(sk);
          if (e) q *= (e.f === fi ? 1 + o.spatialBoost : 1 - o.spatialBoost * 0.35);
          if (q <= mq) return;
        } else if (q <= mq) return;
        if (!sampleRGB(img, u, v, rgb)) return;
        // r267: непрерывный вес по экспозиции — пересвеченные/клиппированные/спекулярные и провальные пиксели
        // почти не участвуют в итоговом цвете, точка берёт цвет с нормально экспонированного кадра
        if (o.improve && o.expoW) q *= expoWeight(rgb);
        // r268: субпиксельная центральность. Билинейная выборка у края пикселя смешивает 4 соседних пикселя (мыло);
        // у центра — чистая выборка. Предпочитаем виды, где точка попала ближе к центру пикселя (резче цвет).
        if (o.improve && o.subpixW > 0) {
          const fxs = u - Math.floor(u), fys = v - Math.floor(v);
          const central = (1 - 2 * Math.abs(fxs - 0.5)) * (1 - 2 * Math.abs(fys - 0.5));
          q *= 1 - o.subpixW * (1 - central);
        }
        B.q[base + mi] = q; B.c[base + mi] = (rgb[0] + 0.5 | 0) | ((rgb[1] + 0.5 | 0) << 8) | ((rgb[2] + 0.5 | 0) << 16); views++;
        if (sCell && (sk >= 0)) { const e = sCell.get(sk); if (!e) sCell.set(sk, { f: fi, q }); else if (q > e.q) { e.f = fi; e.q = q; } }
      });
      tm.project += nowMs() - tProj;
      if (img.close) img.close();
      if ((fi & 7) === 0) prog(0.15 + 0.75 * (fi + 1) / frames.length, 'Цвет по фото: кадр ' + (fi + 1) + ' из ' + frames.length + '…');
    }
    { const tF = nowMs(); for (const b of Array.from(live.keys()).sort((p, q) => p - q)) finalize(b); tm.finalize += nowMs() - tF; }
    // ---- 3.5 r145: перенос цвета на серые точки от ближайших цветных соседей по поверхности
    let fillStat = null;
    const doFill = o.improve && o.fill && inWin <= (o.fillMaxPts || 25e6);
    const tFill0 = nowMs();
    if (doFill) {
      // r179: заполнение стало потоковым и ячеечным (память O(ячеек), а не O(точек)):
      //  1) один проход по корзинам — средние цвета цветных точек по 3D-ячейкам;
      //  2) итерации по ЯЧЕЙКАМ (а не по точкам) — заливка соседних пустых ячеек;
      //  3) второй проход — назначение цвета точкам по ячейкам. Так 36 млн точек: ~200 с → ~50 с,
      //     а облака до сотен млн не упираются в память (раньше fill отключался по fillMaxPts).
      const cell = Math.max(0.02, o.fillCell || 0.07);
      const R = Math.max(1, Math.ceil((o.fillRadius || 0.2) / cell));
      const iters = Math.max(1, o.fillIters | 0);
      const B0 = 8192, OFF = 4096;
      const keyOf = (x, y, z) => {
        const ix = Math.floor(x / cell) + OFF, iy = Math.floor(y / cell) + OFF, iz = Math.floor(z / cell) + OFF;
        if (ix < 0 || iy < 0 || iz < 0 || ix >= B0 || iy >= B0 || iz >= B0) return -1;
        return (ix * B0 + iy) * B0 + iz;
      };
      const offs = [];
      for (let dx = -R; dx <= R; dx++) for (let dy = -R; dy <= R; dy++) for (let dz = -R; dz <= R; dz++) {
        if (dx * dx + dy * dy + dz * dz > R * R) continue;
        offs.push(dx * B0 * B0 + dy * B0 + dz);
      }
      const cellMap = new Map(), cellKeys = [];
      let cap = 1 << 16; let sR = new Float64Array(cap), sG = new Float64Array(cap), sB = new Float64Array(cap), nC = new Uint32Array(cap), cCol = new Uint8Array(cap), nc = 0;
      const grow = () => { cap <<= 1; const g = (a, T) => { const b2 = new T(cap); b2.set(a); return b2; }; sR = g(sR, Float64Array); sG = g(sG, Float64Array); sB = g(sB, Float64Array); nC = g(nC, Uint32Array); cCol = g(cCol, Uint8Array); };
      const getCell = (k) => { let ci = cellMap.get(k); if (ci === undefined) { if (nc >= cap) grow(); ci = nc++; cellMap.set(k, ci); cellKeys.push(k); } return ci; };
      const readBucket = (b) => {
        const pf = path.join(tmp, b + '.p'), cf = cfile(b);
        if (!cnt[b] || !fs.existsSync(pf) || !fs.existsSync(cf)) return null;
        return { b, n: Math.floor(fs.statSync(pf).size / REC), P: fs.readFileSync(pf), C: fs.readFileSync(cf) };
      };
      // 1) средние цвета цветных точек по ячейкам
      for (let b = 0; b < NB; b++) {
        const Bk = readBucket(b); if (!Bk) continue;
        const { n, P, C } = Bk;
        for (let i = 0; i < n; i++) {
          if (!C[i * 4 + 3]) continue;
          const x = P.readFloatLE(i * REC), y = P.readFloatLE(i * REC + 4), z = P.readFloatLE(i * REC + 8);
          if (inDyn && inDyn(x + ox, y + oy, z + oz)) continue;
          const k = keyOf(x, y, z); if (k < 0) continue;
          const ci = getCell(k);
          sR[ci] += C[i * 4]; sG[ci] += C[i * 4 + 1]; sB[ci] += C[i * 4 + 2]; nC[ci]++;
        }
      }
      let coloredCells = 0;
      for (let ci = 0; ci < nc; ci++) { const c = nC[ci]; if (!c) continue; sR[ci] /= c; sG[ci] /= c; sB[ci] /= c; cCol[ci] = 1; coloredCells++; }
      // 2) итерации по ячейкам: пустые ячейки берут средний цвет соседних заполненных
      const keys = Array.from(cellMap.keys());
      for (let it = 0; it < iters; it++) {
        let added = 0;
        for (let kk = 0; kk < keys.length; kk++) {
          const k = keys[kk], ci = cellMap.get(k); if (cCol[ci]) continue;
          let r = 0, g = 0, b = 0, cnt2 = 0;
          for (let oi = 0; oi < offs.length; oi++) {
            const cj = cellMap.get(k + offs[oi]); if (cj === undefined || !cCol[cj]) continue;
            const w = nC[cj]; r += sR[cj] * w; g += sG[cj] * w; b += sB[cj] * w; cnt2 += w;   // r180: вес по числу точек — «магента» от одиночных точек не растекается
          }
          if (!cnt2) continue;
          sR[ci] = r / cnt2; sG[ci] = g / cnt2; sB[ci] = b / cnt2; cCol[ci] = 1; added++;
        }
        if (!added) break;
      }
      // 2.5) r180: сглаживание цветов ЯЧЕЕК по 3×3×3 соседям (вес — число точек): заполнение не «звенит»
      if (o.fillSmooth !== 0 && nc <= 6000000) {
        const off3 = [];
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) off3.push(dx * B0 * B0 + dy * B0 + dz);
        const sim = o.fillSmooth != null ? Math.max(1, o.fillSmooth | 0) : 2;
        let tR = new Float64Array(nc), tG = new Float64Array(nc), tB = new Float64Array(nc), tW = new Float64Array(nc);
        for (let it = 0; it < sim; it++) {
          for (let ci = 0; ci < nc; ci++) {
            if (!cCol[ci]) continue;
            const k = cellKeys[ci];
            let r = 0, g = 0, b = 0, w = 0;
            for (let oi = 0; oi < off3.length; oi++) {
              const cj = cellMap.get(k + off3[oi]); if (cj === undefined || !cCol[cj]) continue;
              const ww = nC[cj]; r += sR[cj] * ww; g += sG[cj] * ww; b += sB[cj] * ww; w += ww;
            }
            if (!w) { tR[ci] = sR[ci]; tG[ci] = sG[ci]; tB[ci] = sB[ci]; tW[ci] = 1; continue; }
            tR[ci] = r / w; tG[ci] = g / w; tB[ci] = b / w; tW[ci] = w;
          }
          for (let ci = 0; ci < nc; ci++) if (tW[ci]) { sR[ci] = tR[ci]; sG[ci] = tG[ci]; sB[ci] = tB[ci]; }
        }
      }
      // 3) назначаем цвет точкам (только нецветным; динамику не трогаем)
      let filled = 0;
      for (let b = 0; b < NB; b++) {
        const Bk = readBucket(b); if (!Bk) continue;
        const { n, P, C } = Bk;
        for (let i = 0; i < n; i++) {
          if (C[i * 4 + 3]) continue;
          const x = P.readFloatLE(i * REC), y = P.readFloatLE(i * REC + 4), z = P.readFloatLE(i * REC + 8);
          if (inDyn && inDyn(x + ox, y + oy, z + oz)) continue;
          const k = keyOf(x, y, z); if (k < 0) continue;
          const ci = cellMap.get(k);
          let fillR, fillG, fillB;
          if (ci === undefined || !cCol[ci]) {
            // r180: своей цветной ячейки нет — взвешенное среднее 3×3×3 соседних (как раньше сфера по точкам)
            let r0 = 0, g0 = 0, b0 = 0, w0 = 0;
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
              const cj = cellMap.get(k + dx * B0 * B0 + dy * B0 + dz); if (cj === undefined || !cCol[cj]) continue;
              const ww = nC[cj]; r0 += sR[cj] * ww; g0 += sG[cj] * ww; b0 += sB[cj] * ww; w0 += ww;
            }
            if (!w0) continue;
            fillR = r0 / w0; fillG = g0 / w0; fillB = b0 / w0;
          } else { fillR = sR[ci]; fillG = sG[ci]; fillB = sB[ci]; }
          let r = fillR, g = fillG, b2 = fillB;
          // r146: заливка чуть насыщеннее и не темнее 42 — серых/тёмных пятен меньше
          { const L = 0.299 * r + 0.587 * g + 0.114 * b2; r = L + (r - L) * 2.0; g = L + (g - L) * 2.0; b2 = L + (b2 - L) * 2.0;
            const L2 = 0.299 * r + 0.587 * g + 0.114 * b2; if (L2 < 42) { const kk2 = 42 / Math.max(1, L2); r *= kk2; g *= kk2; b2 *= kk2; } }
          C[i * 4] = Math.max(0, Math.min(255, Math.round(r)));
          C[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(g)));
          C[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(b2)));
          C[i * 4 + 3] = 1; filled++;
        }
        fs.writeFileSync(cfile(b), Bk.C);
      }
      // .p ещё нужны для сглаживания цвета (r173), иначе удаляем
      if (!doDenoise) for (let b = 0; b < NB; b++) { try { fs.unlinkSync(path.join(tmp, b + '.p')); } catch (_) {} }
      const rest = inWin - colored - filled;
      fillStat = { filled, cell, radius: R * cell, iters, cells: coloredCells, remaining: Math.max(0, rest), enabled: true };
    }
    tm.fill = nowMs() - tFill0;
    // ---- 3.6 r173: медианное сглаживание цвета по 2-см соседям (анти-«зерно»), с защитой резких границ
    let denoiseStat = null;
    const tDn0 = nowMs();
    if (doDenoise) {
      const tDn = Date.now();
      const cell0 = Math.max(0.005, o.denoiseCell || 0.02);
      const buckets = [];
      for (let b = 0; b < NB; b++) {
        if (!cnt[b]) continue;
        const pf = path.join(tmp, b + '.p'), cf = cfile(b);
        if (!fs.existsSync(pf) || !fs.existsSync(cf)) continue;
        buckets.push({ b, n: Math.floor(fs.statSync(pf).size / REC), P: fs.readFileSync(pf), C: fs.readFileSync(cf) });
      }
      // оси: гасим ось с наименьшим разбросом (толщина поверхности); для фасада это X → сетка Y-Z,
      // как в эталонной метрике «зерна» (2-см ячейки Y-Z)
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
      for (const Bk of buckets) {
        const { n, P } = Bk;
        for (let i = 0; i < n; i += 7) {
          const x = P.readFloatLE(i * REC), y = P.readFloatLE(i * REC + 4), z = P.readFloatLE(i * REC + 8);
          if (x < mnx) mnx = x; if (x > mxx) mxx = x;
          if (y < mny) mny = y; if (y > mxy) mxy = y;
          if (z < mnz) mnz = z; if (z > mxz) mxz = z;
        }
      }
      const ext = [mxx - mnx, mxy - mny, mxz - mnz];
      let drop = 0; for (let a = 1; a < 3; a++) if (ext[a] < ext[drop]) drop = a;
      const axes = [0, 1, 2].filter(a => a !== drop), A1 = axes[0], A2 = axes[1];
      const los = [mnx, mny, mnz], his = [mxx, mxy, mxz];
      const lo1 = los[A1], hi1 = his[A1], lo2 = los[A2], hi2 = his[A2];
      const o1 = A1 * 4, o2 = A2 * 4;
      let cellU = cell0;
      let nU = Math.floor((hi1 - lo1) / cellU) + 2, nV = Math.floor((hi2 - lo2) / cellU) + 2;
      if (nU * nV > 12000000) {
        const s = Math.sqrt(nU * nV / 12000000);
        cellU = cell0 * s;
        nU = Math.floor((hi1 - lo1) / cellU) + 2; nV = Math.floor((hi2 - lo2) / cellU) + 2;
      }
      const N = nU * nV;
      // r173: цвет ячейки — МЕДИАНА цветов точек (устойчива к выбросам: «оператор», блики, чужие кадры)
      const cellOf = new Uint32Array(inWin);
      const cntC = new Uint32Array(N);
      let nC = 0;
      const cellIdxAt = (P, i) => {
        let iu = ((P.readFloatLE(i * REC + o1) - lo1) / cellU) | 0;
        let iv = ((P.readFloatLE(i * REC + o2) - lo2) / cellU) | 0;
        if (iu < 0) iu = 0; else if (iu >= nU) iu = nU - 1;
        if (iv < 0) iv = 0; else if (iv >= nV) iv = nV - 1;
        return iu + iv * nU;
      };
      for (const Bk of buckets) {
        const { n, P, C } = Bk;
        for (let i = 0; i < n; i++) {
          if (!C[i * 4 + 3]) continue;
          const k = cellIdxAt(P, i); cellOf[nC++] = k; cntC[k]++;
        }
      }
      const offs = new Uint32Array(N), cur = new Uint32Array(N);
      { let s0 = 0; for (let k = 0; k < N; k++) { offs[k] = s0; s0 += cntC[k]; } }
      cur.set(offs);
      const colR = new Uint8Array(nC), colG = new Uint8Array(nC), colB = new Uint8Array(nC);
      let j0 = 0;
      for (const Bk of buckets) {
        const { n, C } = Bk;
        for (let i = 0; i < n; i++) {
          if (!C[i * 4 + 3]) continue;
          const k = cellOf[j0++]; const p = cur[k]++;
          colR[p] = C[i * 4]; colG[p] = C[i * 4 + 1]; colB[p] = C[i * 4 + 2];
        }
      }
      const mR = new Float32Array(N), mG = new Float32Array(N), mB = new Float32Array(N), valid = new Uint8Array(N);
      const hR = new Uint16Array(256), hG = new Uint16Array(256), hB = new Uint16Array(256);
      const medOf = (h, c) => { let a = 0, half = c >> 1; for (let v = 0; v < 256; v++) { a += h[v]; if (a > half) return v; } return 255; };
      let vcells = 0;
      for (let k = 0; k < N; k++) {
        const c = cntC[k]; if (c < (o.denoiseMinPts || 2)) continue;
        hR.fill(0); hG.fill(0); hB.fill(0);
        const s = offs[k], e = s + c;
        for (let p = s; p < e; p++) { hR[colR[p]]++; hG[colG[p]]++; hB[colB[p]]++; }
        mR[k] = medOf(hR, c); mG[k] = medOf(hG, c); mB[k] = medOf(hB, c);
        valid[k] = 1; vcells++;
      }
      const sm = smoothCellColors(mR, mG, mB, valid, nU, nV, o.denoiseIters);
      // r173: границы — на уровне ЯЧЕЕК: цвет ячейки сильно отличается от соседней → это настоящий край
      // (окно/рама), точки сохраняют свой цвет; иначе — цвет сглаженного поля (внутри ячейки один цвет,
      // межъячеечная текстура сохраняется — «зерно» уходит, кирпич/рамы читаются).
      const edgeCell = new Uint8Array(N);
      const edgeThr = o.denoiseEdge || 55;
      let edgeCells = 0;
      for (let iv = 0; iv < nV; iv++) for (let iu = 0; iu < nU; iu++) {
        const k = iu + iv * nU; if (!sm.valid[k]) continue;
        let mx = 0;
        if (iu > 0 && sm.valid[k - 1]) mx = Math.max(mx, Math.abs(sm.r[k] - sm.r[k - 1]), Math.abs(sm.g[k] - sm.g[k - 1]), Math.abs(sm.b[k] - sm.b[k - 1]));
        if (iu + 1 < nU && sm.valid[k + 1]) mx = Math.max(mx, Math.abs(sm.r[k] - sm.r[k + 1]), Math.abs(sm.g[k] - sm.g[k + 1]), Math.abs(sm.b[k] - sm.b[k + 1]));
        if (iv > 0 && sm.valid[k - nU]) mx = Math.max(mx, Math.abs(sm.r[k] - sm.r[k - nU]), Math.abs(sm.g[k] - sm.g[k - nU]), Math.abs(sm.b[k] - sm.b[k - nU]));
        if (iv + 1 < nV && sm.valid[k + nU]) mx = Math.max(mx, Math.abs(sm.r[k] - sm.r[k + nU]), Math.abs(sm.g[k] - sm.g[k + nU]), Math.abs(sm.b[k] - sm.b[k + nU]));
        if (mx > edgeThr) { edgeCell[k] = 1; edgeCells++; }
      }
      let replaced = 0, edgeKept = 0, coloredCnt = 0;
      let jA = 0;
      for (const Bk of buckets) {
        const { n, C } = Bk;
        for (let i = 0; i < n; i++) {
          if (!C[i * 4 + 3]) continue;
          const k = cellOf[jA++]; coloredCnt++;
          if (!sm.valid[k]) continue;
          if (edgeCell[k]) { edgeKept++; continue; }
          // r173: и на уровне точки — если свой цвет сильно отличается от цвета ячейки (настоящий край,
          // блик, «оператор»), оставляем свой: сглаживание не размазывает границы и не плодит артефакты
          const sR2 = sm.r[k], sG2 = sm.g[k], sB2 = sm.b[k];
          if (Math.max(Math.abs(C[i * 4] - sR2), Math.abs(C[i * 4 + 1] - sG2), Math.abs(C[i * 4 + 2] - sB2)) > (o.denoiseEdgePoint || 200)) { edgeKept++; continue; }
          C[i * 4] = Math.max(0, Math.min(255, Math.round(sR2)));
          C[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(sG2)));
          C[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(sB2)));
          replaced++;
        }
        fs.writeFileSync(cfile(Bk.b), Bk.C);
      }
      // отложенная цветокоррекция «как в Lixel» — уже по сглаженным цветам (не усиливает зерно)
      if (deferredGrade && (gradeL || gradeSat !== 1)) {
        for (const Bk of buckets) {
          const { n, C } = Bk;
          for (let i = 0; i < n; i++) {
            if (!C[i * 4 + 3]) continue;
            out3[0] = C[i * 4]; out3[1] = C[i * 4 + 1]; out3[2] = C[i * 4 + 2];
            gradeRGB(out3, 0, gradeL, gradeSat);
            C[i * 4] = Math.max(0, Math.min(255, Math.round(out3[0])));
            C[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(out3[1])));
            C[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(out3[2])));
          }
          fs.writeFileSync(cfile(Bk.b), Bk.C);
        }
      }
      for (let b = 0; b < NB; b++) { try { fs.unlinkSync(path.join(tmp, b + '.p')); } catch (_) {} }
      denoiseStat = { cell: +cellU.toFixed(4), grid: [nU, nV], cells: vcells, colored: coloredCnt,
        replaced, edgeKept, edgeCells, edgeThr, ms: Date.now() - tDn };
    }
    tm.denoise = nowMs() - tDn0;
    if (xfd !== null) { fs.closeSync(xfd); xfd = null; }
    // ---- 4: запись LAS: исходные записи, цвет — из корзин по порядку точек
    const hdr = Buffer.alloc(H.off); fs.readSync(fd, hdr, 0, H.off, 0);
    ofd = fs.openSync(dst, 'w'); fs.writeSync(ofd, hdr, 0, H.off, 0);
    const rd = new Array(NB).fill(null);
    const nextColor = (b) => {
      let R = rd[b];
      if (!R) { const f = cfile(b); R = rd[b] = { fd: fs.existsSync(f) ? fs.openSync(f, 'r') : null, buf: Buffer.alloc(1 << 14), len: 0, pos: 0, fpos: 0 }; }
      if (!R.fd) return -1;
      if (R.pos >= R.len) { R.len = fs.readSync(R.fd, R.buf, 0, R.buf.length, R.fpos); R.fpos += R.len; R.pos = 0; if (R.len < 4) return -1; }
      const p = R.pos; R.pos += 4; return R.buf[p + 3] ? p : -1;
    };
    const tW0 = nowMs();
    let wpos = H.off, changed = 0;
    scanLas(fd, H, (buf, first, c) => {
      for (let j = 0, q = 0; j < c; j++, q += H.rl) {
        const b = bucketOf(buf.readDoubleLE(q + H.tOff)); if (b < 0) continue;
        const p = nextColor(b); if (p < 0) continue;
        // r270: RGB в LAS (форматы 2/3/5/7/8/10) — 16-битные поля; кадры дают 8-битный цвет (0..255),
        // поэтому ВСЕГДА масштабируем 8->16 бит. Раньше масштаб зависел от max входных цветов (colorMax),
        // и для собранного из .xbin серого облака (RGB 0..255) цвет писался 8-битным в 16-битные поля —
        // приложение показывало почти чёрное облако («сажа»).
        const C = rd[b].buf, m = 257;
        buf.writeUInt16LE(C[p] * m, q + H.rgb); buf.writeUInt16LE(C[p + 1] * m, q + H.rgb + 2); buf.writeUInt16LE(C[p + 2] * m, q + H.rgb + 4); changed++;
      }
      fs.writeSync(ofd, buf, 0, c * H.rl, wpos); wpos += c * H.rl;
      prog(0.9 + 0.1 * (first + c) / H.n, 'Цвет по фото: запись…');
    });
    // хвост файла после точек (EVLR) переносится как есть
    const end = H.off + H.n * H.rl, size = fs.fstatSync(fd).size;
    if (size > end) { const tail = Buffer.alloc(Math.min(size - end, 64 << 20)); fs.readSync(fd, tail, 0, tail.length, end); fs.writeSync(ofd, tail, 0, tail.length, wpos); }
    tm.write = nowMs() - tW0;
    for (const R of rd) if (R && R.fd) fs.closeSync(R.fd);
    fs.closeSync(ofd); ofd = null;
    return { points: H.n, inWindow: inWin, colored: changed, directColored: colored,
      filled: fillStat ? fillStat.filled : 0,
      improve: o.improve ? {
        bestView: !!o.bestView, sharp: !!o.sharp, frameNorm: !!o.frameNorm, wb: !!o.wb,
        multiView: !!o.multiView, multiAgree: o.multiAgree, expoW: !!o.expoW,
        chromaBicubic: !!o.chromaBicubic, sharpenY: +o.sharpenY || 0, subpixW: +o.subpixW || 0, detailBoost: +o.detailBoost || 0,
        dither: !!o.dither, spatialFrame: !!o.spatialFrame, avgBest: !!o.avgBest,
        grade: o.grade ? { gain: o.gradeGain, sat: o.gradeSat, knee: o.gradeKnee } : null,
        fill: fillStat,
        denoise: denoiseStat,
        frameGain: gainPlan ? gainPlan.stats : null,
        normTarget: normTarget ? { y: +normTarget.meanY.toFixed(1), r: +normTarget.meanR.toFixed(1), g: +normTarget.meanG.toFixed(1), b: +normTarget.meanB.toFixed(1) } : null,
      } : null,
      timing: { readMs: tm.read, decodeMs: tm.decode, normMs: tm.norm, projectMs: tm.project, finalizeMs: tm.finalize, pilotMs: tm.pilot, fillMs: tm.fill, denoiseMs: tm.denoise, writeMs: tm.write, selectMs: tm.select, framesDecoded: tm.framesDecoded },
      framesTotal: tm.framesTotal || frames.length, framesSelected: tm.framesSelected || frames.length,
      frames: frames.length, views, corr: +corr.toFixed(3), masked: masks.map(m => m.off), cameras: RG.length, lidarCloud: fromXbinLidar, ms: Date.now() - t0ms, color16: c16,
      align: doAlign ? { frames: alignStat.frames, used: alignStat.used, corrGain: alignStat.used ? +(alignStat.gain / alignStat.used).toFixed(3) : 0, meanDeg: alignStat.used ? +(alignStat.deg / alignStat.used).toFixed(3) : 0 } : null };
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
    if (xfd !== null) { try { fs.closeSync(xfd); } catch (_) {} }
    if (ofd !== null) { try { fs.closeSync(ofd); } catch (_) {} }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = { recolor, alignFrame, rotDeg, applyRot, lumaAt, parsePoses, poseAt, rigs, projectKB4, sampleRGB, resolveColor, makeProjector, mul4, invRigid, readHeader, DEF, expoWeight, blendViews, frameTransform, frameGainPlan, frameGainAt,
  frameStats, prepareFrame, gradeLUT, gradeRGB, dithOff, sharpAt, yAt, smoothCellColors, denoiseReplace, selectFrames };
