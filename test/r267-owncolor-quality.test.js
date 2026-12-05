'use strict';
// r267: качество собственной покраски по кадрам (без Lixel) — апгрейд recolor-core:
//  • экспозиция/ББ по кадрам: остаточный gain кадров по перекрытию соседних кадров (frameGainPlan/frameGainAt);
//  • отбраковка пересвета/спекуляра/провала: непрерывный вес пикселя expoWeight (вместо жёсткого expoFix);
//  • взвешенное смешивание K видов: blendViews (согласованный кластер, q² и вес по экспозиции);
//  • билинейная цветность: sampleRGB интерполирует U/V (было «ближайшим» → 2×2-блочность и крапинка);
//  • frameTransform — параметры нормализации кадра, общие для prepareFrame и оценки gain.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RC = require('../recolor-core');
const S = require('./helpers/r22-photo-scene');
const { writeLas } = require('./helpers/r20-scenes');

const dirs = [];
function tmpdir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r267-')); dirs.push(d); return d; }
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

test('r267: дефолты улучшений включены и совместимы с improve', () => {
  assert.equal(RC.DEF.multiView, true, 'multiView: согласованное смешивание K видов');
  assert.ok(RC.DEF.multiAgree > 0 && RC.DEF.multiAgree <= 90, 'порог согласия видов: ' + RC.DEF.multiAgree);
  assert.equal(RC.DEF.expoW, true, 'expoW: непрерывный вес по экспозиции');
  assert.equal(RC.DEF.frameGain, true, 'frameGain: остаточный gain кадров');
  assert.ok(RC.DEF.gainStrength > 0 && RC.DEF.gainStrength <= 1);
  assert.ok(RC.DEF.gainClamp > 0 && RC.DEF.gainClamp <= 0.3, 'коррекция gain ограничена');
  assert.ok(RC.DEF.gainStrength <= 0.5 && RC.DEF.gainClamp <= 0.08, 'по умолчанию коррекция gain консервативная');
  assert.equal(typeof RC.expoWeight, 'function');
  assert.equal(typeof RC.blendViews, 'function');
  assert.equal(typeof RC.frameTransform, 'function');
  assert.equal(typeof RC.frameGainPlan, 'function');
  assert.equal(typeof RC.frameGainAt, 'function');
});

test('r267: sampleRGB — цветность интерполируется билинейно (U/V половинного разрешения)', () => {
  // Y=128 (full range), цветность U: 100 и 200 в соседних хромо-пикселях; V=128
  const w = 8, h = 8, sY = w, sU = w >> 1;
  const img = { w, h, sY, sU, uvStep: 1, fullRange: true,
    Y: new Uint8Array(w * h).fill(128), U: new Uint8Array(sU * (h >> 1)).fill(128), V: new Uint8Array(sU * (h >> 1)).fill(128) };
  img.U[0] = 100; img.U[1] = 200;
  const out = new Float64Array(3);
  // центр хромо-пикселя 0 → U=100; центр хромо-пикселя 1 → U=200; ровно посередине → U=150
  assert.ok(RC.sampleRGB(img, 0.5, 1.5, out)); const b0 = out[2];
  assert.ok(RC.sampleRGB(img, 2.5, 1.5, out)); const b1 = out[2];
  assert.ok(RC.sampleRGB(img, 1.5, 1.5, out)); const bm = out[2];
  assert.ok(b0 < bm && bm < b1, 'промежуточная точка интерполируется: ' + b0.toFixed(1) + ' < ' + bm.toFixed(1) + ' < ' + b1.toFixed(1));
  // по вертикали между хромо-рядами 0 (U=100/200) и 1 (U=128): ряд 0 даёт 150, ряд 1 — 128 → 139
  const uInterp = (150 + 128) / 2;
  const expected = 128 + 1.772 * (uInterp - 128);   // B для U=139, Y=128, full range
  assert.ok(Math.abs(bm - expected) < 2.5, 'билинейно: B ' + bm.toFixed(1) + ' ≈ ' + expected.toFixed(1));
  // старый «ближайший» пиксель дал бы U=100 → далеко
  assert.ok(Math.abs(bm - b0) > 20, 'это не выбор ближайшего');
  // за границей кадра — false
  assert.strictEqual(RC.sampleRGB(img, 7.5, 1.5, out), false);
});

test('r267: expoWeight — пересвет/клиппинг/спекуляр и провал получают меньший вес', () => {
  const mid = RC.expoWeight([120, 118, 116]);
  assert.ok(mid > 0.95, 'нормальная экспозиция: ' + mid);
  assert.ok(RC.expoWeight([255, 255, 255]) < mid * 0.3, 'клиппинг белого — малый вес');
  assert.ok(RC.expoWeight([250, 244, 238]) < mid * 0.45, 'околоклиппинг — малый вес');
  assert.ok(RC.expoWeight([0, 0, 0]) < mid * 0.6, 'провал в тенях: ' + RC.expoWeight([0, 0, 0]));
  assert.ok(RC.expoWeight([12, 10, 9]) < mid, 'очень тёмный — меньше');
  // белая панель (яркая, но не клиппинг) — штраф мягче, чем у клиппинга
  assert.ok(RC.expoWeight([220, 220, 220]) > RC.expoWeight([255, 255, 255]));
  // спекуляр (яркий ахроматик, светлый) ниже обычного светлого
  assert.ok(RC.expoWeight([238, 238, 238]) <= RC.expoWeight([200, 200, 200]));
  // яркий насыщенный пиксель (экран/светодиод/служебный оверлей/блик) — почти не участвует
  assert.ok(RC.expoWeight([250, 0, 250]) < 0.05, 'яркий насыщенный: ' + RC.expoWeight([250, 0, 250]));
  assert.ok(RC.expoWeight([250, 0, 250]) < RC.expoWeight([250, 250, 250]), 'оверлей хуже простого пересвета');
});

test('r267/r22: blendViews — согласованные виды усредняются, клиппинг/выброс не побеждают', () => {
  const K = 4, o = Object.assign({}, RC.DEF, { improve: true });
  const q = new Float32Array([1, 0.95, 0.8, 0.9]);
  const c = new Uint32Array([
    (250) | (250 << 8) | (250 << 16),   // пересвет (лучший q)
    (100) | (80 << 8) | (60 << 16),     // нормальный
    (104) | (84 << 8) | (64 << 16),     // нормальный, чуть иначе
    (10) | (200 << 8) | (10 << 16)      // «трава»/чужой объект — не согласован
  ]);
  const out = new Float64Array(3);
  assert.equal(RC.blendViews(q, c, 0, K, o, out), true);
  assert.ok(out[0] > 90 && out[0] < 125 && out[1] > 65 && out[1] < 100 && out[2] > 45 && out[2] < 85,
    'цвет от нормально экспонированных согласованных видов: ' + Array.from(out).map(v => v.toFixed(0)));
  // один вид — возвращается он сам
  const q1 = new Float32Array([0.7, 0, 0, 0]), c1 = new Uint32Array([(11) | (22 << 8) | (33 << 16), 0, 0, 0]);
  const o1 = new Float64Array(3);
  assert.equal(RC.blendViews(q1, c1, 0, K, o, o1), true);
  assert.deepEqual([Math.round(o1[0]), Math.round(o1[1]), Math.round(o1[2])], [11, 22, 33]);
  // без видов — false
  assert.equal(RC.blendViews(new Float32Array(4), new Uint32Array(4), 0, K, o, o1), false);
});

test('r267: frameTransform = то, что применяет prepareFrame (нормализация кадра)', () => {
  const st = { p5: 20, p95: 200, meanY: 110, meanR: 120, meanG: 105, meanB: 95 };
  const target = { meanY: 100, meanR: 0, meanG: 0, meanB: 0 };
  const o = Object.assign({}, RC.DEF, { improve: true });
  const t = RC.frameTransform(st, target, o);
  assert.ok(t.scale > 1);
  const img = {};
  RC.prepareFrame(img, st, target, o);
  assert.equal(img.norm.off, t.off);
  assert.equal(img.norm.scale, t.scale);
  assert.deepEqual(img.wb, t.wb);
});

test('r267: frameGainPlan/frameGainAt — цепочка отношений кадров, сглаживание и ограничение', () => {
  const o = Object.assign({}, RC.DEF, { gainStrength: 1, gainClamp: 0.1 });
  // второй кадр «ярче» на e^0.02 каждый шаг: коррекция должна быть exp(-b) < 1
  const list = [];
  for (let j = 0; j < 12; j++) list.push({ t: 100 + j, d: j < 6 ? [0, 0, 0] : [0.02, 0.02, 0.02] });
  const pairs = [list, []];
  const plan = RC.frameGainPlan(pairs, o);
  assert.ok(plan && plan.cams.has(0), 'план по камере');
  assert.ok(!plan.cams.has(1), 'мало кадров во второй камере — плана нет');
  assert.ok(plan.stats.meanAbs > 0 && plan.stats.meanAbs <= o.gainClamp + 1e-9);
  const out = new Float64Array(3);
  assert.equal(RC.frameGainAt(plan, 0, 109, out), true);
  assert.ok(out[0] > 0.85 && out[0] < 0.99, 'более яркие кадры притушены: ' + out[0].toFixed(3));
  assert.ok(Math.abs(out[0] - out[2]) < 1e-9, 'по каналам одинаково (нейтральный gain)');
  assert.equal(RC.frameGainAt(plan, 1, 105.5, out), false, 'нет плана — false');
  // null/пусто — null
  assert.equal(RC.frameGainPlan([], o), null);
  assert.equal(RC.frameGainPlan(null, o), null);
});

test('r267: recolor с improve — frameGain считается, цвет пишется (синтетика)', async () => {
  const dir = tmpdir(), src = path.join(dir, 'in.las'), dst = path.join(dir, 'out.las');
  const C = S.cloud(5); writeLas(src, C.pts, C.rgb);
  const frames = S.frames(5), cache = new Map();
  const index = { path: null, calib: S.calib(), frames: { 8: frames } };
  const st = await RC.recolor(src, dst, {
    index, posesText: S.posesText(), tmpDir: dir,
    opt: { cell: 4, dMax: 12, improve: true, fill: false, denoise: false, pilotFrames: 5 },
    readFrame: (f) => Buffer.from([f.off]),
    decode: async (b, f) => { const k = b[0]; if (!cache.has(k)) cache.set(k, S.render(frames[k].t)); return cache.get(k); },
  });
  assert.ok(st.directColored > 0, 'точки раскрашены: ' + st.directColored);
  assert.ok(st.improve && st.improve.frameGain, 'статистика frameGain есть: ' + JSON.stringify(st.improve && st.improve.frameGain));
  assert.ok(st.improve.frameGain.cams >= 1);
});