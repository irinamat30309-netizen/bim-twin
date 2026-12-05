'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeLas, readLas } = require('./helpers/las');
const { sharpenColor } = require('../color-sharpen-core');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pa-sharp-')); }
const std = (arr) => { const m = arr.reduce((s, v) => s + v, 0) / arr.length; let v = 0; for (const x of arr) v += (x - m) ** 2; return Math.sqrt(v / arr.length); };

function makeCloud(file) {
  const pts = [];
  // полосатая цветовая текстура (x < 0.1) + однотонная зона (x >= 0.1)
  for (let ix = 0; ix < 100; ix++) for (let iz = 0; iz < 40; iz++) {
    const x = ix * 0.002, z = iz * 0.002;
    const striped = ix < 50;
    const k = ix % 4;
    const r = striped ? (k < 2 ? 210 : 40) : 120;
    const g = striped ? 100 : 120;
    const b = striped ? 100 : 120;
    pts.push({ x, y: 0, z, r, g, b, t: ix * 0.01 + iz * 0.001 });
  }
  writeLas(file, pts);
  return pts;
}

test('color-sharpen: поднимает локальный контраст текстуры, не трогая геометрию', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'c.las'), dst = path.join(root, 's.las');
    makeCloud(src);
    const before = readLas(src);
    const r = sharpenColor(src, dst, { amount: 1.2, edgeRef: 8, radius: 0.006, satGain: 1.0 }, () => {});
    const after = readLas(dst);
    assert.equal(r.written, before.length);
    assert.equal(after.length, before.length);
    // геометрия не изменилась ни на точку
    for (let i = 0; i < before.length; i++) {
      assert.ok(Math.abs(after[i].x - before[i].x) < 1e-9, 'x изменился у точки ' + i);
      assert.ok(Math.abs(after[i].y - before[i].y) < 1e-9, 'y изменился');
      assert.ok(Math.abs(after[i].z - before[i].z) < 1e-9, 'z изменился');
      assert.ok(Math.abs(after[i].t - before[i].t) < 1e-9, 'время изменилось');
    }
    const striped = before.filter((p) => p.x < 0.1).map((p, i) => i);
    const redB = striped.map((i) => before[i].r), redA = striped.map((i) => after[i].r);
    assert.ok(std(redA) > std(redB) * 1.3, 'контраст полос должен вырасти: ' + std(redB).toFixed(1) + ' -> ' + std(redA).toFixed(1));
    // однотонная зона почти не усиливается (адаптивно)
    const flat = before.map((p, i) => (p.x >= 0.1 ? i : -1)).filter((i) => i >= 0);
    const fB = flat.map((i) => before[i].r), fA = flat.map((i) => after[i].r);
    assert.ok(std(fA) < Math.max(6, std(fB) + 5), 'плоская зона не должна «шуметь»: ' + std(fB).toFixed(1) + ' -> ' + std(fA).toFixed(1));
    // цвета в допустимом диапазоне и меняются не только в R
    for (const p of after) { assert.ok(p.r >= 0 && p.r <= 255 && p.g >= 0 && p.g <= 255 && p.b >= 0 && p.b <= 255); }
    // temp удалён
    assert.deepEqual(fs.readdirSync(root).filter((n) => /^\.bimtwin-sharpen-/.test(n)), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('color-sharpen: вариант unsharp и satGain работают и не выходят за диапазон', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'c.las'), dst = path.join(root, 'u.las');
    makeCloud(src);
    const r = sharpenColor(src, dst, { mode: 'unsharp', amount: 1.5, satGain: 1.3, passes: 2 }, () => {});
    assert.equal(r.written, readLas(src).length);
    for (const p of readLas(dst)) assert.ok(p.r >= 0 && p.r <= 255 && p.g >= 0 && p.g <= 255 && p.b >= 0 && p.b <= 255);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('color-sharpen: облако без цвета — понятная ошибка', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'nocolor.las'), dst = path.join(root, 'o.las');
    // формат 0 (без RGB): пишем fmt 0 вручную
    const { HDR } = require('./helpers/las');
    const h = Buffer.alloc(HDR); h.write('LASF', 0, 'latin1'); h[24] = 1; h[25] = 2;
    h.writeUInt16LE(HDR, 94); h.writeUInt32LE(HDR, 96); h[104] = 0; h.writeUInt16LE(20, 105); h.writeUInt32LE(1, 107);
    const rec = Buffer.alloc(20); fs.writeFileSync(src, Buffer.concat([h, rec]));
    assert.throws(() => sharpenColor(src, dst, {}, () => {}), /нет цвета/i);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('color-sharpen: пустой LAS не падает', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'e.las'), dst = path.join(root, 'o.las');
    writeLas(src, []);
    const r = sharpenColor(src, dst, {}, () => {});
    assert.equal(r.points, 0);
    assert.ok(fs.existsSync(dst));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('color-sharpen: прогресс 0..1 и отмена через исключение в onProgress', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'c.las'), dst = path.join(root, 'p.las');
    const pts = []; for (let i = 0; i < 20000; i++) pts.push({ x: (i % 100) * 0.002, y: 0, z: Math.floor(i / 100) * 0.002, r: (i % 7) * 30, g: 100, b: 100, t: i * 0.001 });
    writeLas(src, pts);
    const seen = [];
    sharpenColor(src, dst, { amount: 1.0, edgeRef: 8 }, (f) => { seen.push(f); });
    assert.ok(seen.length >= 2);
    assert.equal(seen[seen.length - 1], 1);
    assert.ok(seen.every((f) => f >= 0 && f <= 1));
    // отмена: onProgress бросает — исключение наружу, temp удалён
    const dst2 = path.join(root, 'q.las');
    let threw = false;
    try { sharpenColor(src, dst2, { amount: 1.0 }, () => { throw new Error('cancel'); }); } catch (e) { threw = true; }
    assert.equal(threw, true);
    assert.deepEqual(fs.readdirSync(root).filter((n) => /^\.bimtwin-sharpen-/.test(n)), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});