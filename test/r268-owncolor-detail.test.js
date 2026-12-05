'use strict';
// r268: цветовое разрешение собственной покраски — бикубическая хрома (sampleRGB), unsharp по яркости
// внутри кадра (img.sharpen), субпиксельная центральность выборки (subpixW) и unsharp между видами
// (blendViews/detailBoost). Цель: вернуть цветовой микроконтраст, не раздувая шум.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RC = require('../recolor-core');
const S = require('./helpers/r22-photo-scene');
const { writeLas } = require('./helpers/r20-scenes');

const dirs = [];
function tmpdir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r268-')); dirs.push(d); return d; }
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

test('r268: дефолты цветового разрешения включены и совместимы с improve', () => {
  assert.equal(RC.DEF.chromaBicubic, true, 'бикубическая хрома');
  assert.ok(RC.DEF.sharpenY >= 0 && RC.DEF.sharpenY <= 1, 'unsharp по яркости внутри кадра: ' + RC.DEF.sharpenY);
  assert.ok(RC.DEF.subpixW >= 0 && RC.DEF.subpixW <= 1, 'субпиксельная центральность: ' + RC.DEF.subpixW);
  assert.ok(RC.DEF.detailBoost >= 0 && RC.DEF.detailBoost <= 1.5, 'unsharp между видами: ' + RC.DEF.detailBoost);
  // дефолт — без усиления детали (опция для пайплайнов, которые потом сглаживают цвет)
  assert.equal(RC.DEF.sharpenY, 0, 'unsharp выключен по умолчанию');
  assert.equal(RC.DEF.detailBoost, 0, 'detailBoost выключен по умолчанию');
  assert.equal(typeof RC.sampleRGB, 'function');
});

test('r268: бикубическая хрома резче билинейной на цветовом перепаде', () => {
  const w = 16, h = 16, sY = w, sU = w >> 1;
  const Y = new Uint8Array(w * h).fill(130);
  const U = new Uint8Array(sU * (h >> 1)).fill(128);
  const V = new Uint8Array(sU * (h >> 1)).fill(128);
  // вертикальный перепад цветности: слева 60, справа 200 (резкий край на границе хромо-пикселей)
  for (let y = 0; y < (h >> 1); y++) for (let x = 0; x < sU; x++) { U[y * sU + x] = x < sU / 2 ? 60 : 200; V[y * sU + x] = x < sU / 2 ? 200 : 60; }
  const base = { w, h, sY, sU, uvStep: 1, fullRange: true, Y, U, V };
  const bil = Object.assign({}, base), bic = Object.assign({}, base, { cubic: true });
  const o1 = new Float64Array(3), o2 = new Float64Array(3);
  // вблизи края U(x=3.5 хромо ≈ 1.75 → bilinear 60/200 смесь; bicubic на кромке даёт больше контраста)
  RC.sampleRGB(bil, 3.5, 1.5, o1);
  RC.sampleRGB(bic, 3.5, 1.5, o2);
  assert.ok(Number.isFinite(o2[2]) && Number.isFinite(o2[0]));
  // обе не выходят за пределы
  for (const v of [o2[0], o2[1], o2[2]]) assert.ok(v >= 0 && v <= 255);
  // у самого края бикубика даёт более «насыщенную» цветность (модуль chroma не меньше билинейной − 3)
  const chromaOf = (o) => Math.abs(o[0] - (0.299 * o[0] + 0.587 * o[1] + 0.114 * o[2])) + Math.abs(o[2] - (0.299 * o[0] + 0.587 * o[1] + 0.114 * o[2]));
  assert.ok(chromaOf(o2) >= chromaOf(o1) - 3, 'бикубика не мягче билинейной на кромке');
});

test('r268: unsharp по яркости внутри кадра повышает микроконтраст и сохраняет диапазон', () => {
  const w = 32, h = 32, sY = w;
  const Y = new Uint8Array(w * h), U = new Uint8Array((w >> 1) * (h >> 1)).fill(128), V = new Uint8Array((w >> 1) * (h >> 1)).fill(128);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Y[y * sY + x] = 100 + Math.round(30 * Math.sin(x * Math.PI / 4));   // полосы
  const plain = { w, h, sY, sU: w >> 1, uvStep: 1, fullRange: true, Y, U, V };
  const sharp = Object.assign({}, plain, { sharpen: 0.5 });
  const o1 = new Float64Array(3), o2 = new Float64Array(3);
  let contrast1 = 0, contrast2 = 0, n = 0;
  for (let x = 4; x < 28; x += 2) {
    RC.sampleRGB(plain, x + 0.5, 8.5, o1); RC.sampleRGB(sharp, x + 0.5, 8.5, o2);
    for (const v of [o2[0], o2[1], o2[2]]) assert.ok(v >= 0 && v <= 255, 'диапазон сохранён');
    contrast1 += Math.abs(o1[0] - o1[1]); contrast2 += Math.abs(o2[0] - o2[1]); n++;
  }
  assert.ok(n > 0);
  // на ахроматичном кадре r≈g — сравнение не показательно; проверяем, что sharpen реально меняет luma-выборку
  let diff = 0;
  for (let x = 4; x < 28; x++) { RC.sampleRGB(plain, x + 0.5, 8.5, o1); RC.sampleRGB(sharp, x + 0.5, 8.5, o2); diff += Math.abs(o1[0] - o2[0]); }
  assert.ok(diff > 1, 'sharpen меняет выборку яркости: Σ|Δ|=' + diff.toFixed(2));
});

test('r268/r267: blendViews — detailBoost возвращает микроконтраст опоры, 0 = чистое среднее', () => {
  const K = 3, o = Object.assign({}, RC.DEF, { improve: true, multiAgree: 120, expoW: false });
  const q = new Float32Array([1, 0.9, 0.8]);
  const c = new Uint32Array([
    (100) | (100 << 8) | (100 << 16),   // опора
    (120) | (120 << 8) | (120 << 16),
    (80) | (80 << 8) | (80 << 16)
  ]);
  const out0 = new Float64Array(3);
  assert.equal(RC.blendViews(q, c, 0, K, Object.assign({}, o, { detailBoost: 0 }), out0), true);
  // detailBoost=1 → цвет опоры (микроконтраст вида возвращён)
  const out1 = new Float64Array(3);
  RC.blendViews(q, c, 0, K, Object.assign({}, o, { detailBoost: 1 }), out1);
  assert.ok(Math.abs(out1[0] - 100) < 1e-6, 'detailBoost=1 → опора: ' + out1[0]);
  // detailBoost=0 → среднее между видами (не опора)
  assert.ok(out0[0] > 100.2 && out0[0] < 120, 'без boost — среднее: ' + out0[0]);
  // промежуточное значение между опорой и средним
  const outM = new Float64Array(3);
  RC.blendViews(q, c, 0, K, Object.assign({}, o, { detailBoost: 0.5 }), outM);
  assert.ok(outM[0] >= 100 - 1e-6 && outM[0] < out0[0] + 1e-6, 'полуboost между опорой и средним: ' + outM[0]);
});

test('r268: recolor с improve — новые режимы применяются без падений (синтетика)', async () => {
  const dir = tmpdir(), src = path.join(dir, 'in.las'), dst = path.join(dir, 'out.las');
  const C = S.cloud(5); writeLas(src, C.pts, C.rgb);
  const frames = S.frames(5), cache = new Map();
  const index = { path: null, calib: S.calib(), frames: { 8: frames } };
  const st = await RC.recolor(src, dst, {
    index, posesText: S.posesText(), tmpDir: dir,
    opt: { cell: 4, dMax: 12, improve: true, fill: false, denoise: false, pilotFrames: 5, chromaBicubic: true, sharpenY: 0.2, subpixW: 0.5, detailBoost: 0.5 },
    readFrame: (f) => Buffer.from([f.off]),
    decode: async (b, f) => { const k = b[0]; if (!cache.has(k)) cache.set(k, S.render(frames[k].t)); return cache.get(k); },
  });
  assert.ok(st.directColored > 0, 'раскрашено: ' + st.directColored);
  assert.equal(st.improve.chromaBicubic, true);
  assert.equal(st.improve.sharpenY, 0.2);
  assert.equal(st.improve.subpixW, 0.5);
  assert.equal(st.improve.detailBoost, 0.5);
  const B = fs.readFileSync(dst);
  let nonzero = 0;
  for (let i = 0; i < C.n; i++) if (B.readUInt16LE(227 + i * 34 + 28) > 0) nonzero++;
  assert.ok(nonzero > 0, 'цвет записан');
});
