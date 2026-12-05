'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeLas, readLas, syntheticScanLines } = require('./helpers/las');
const { fillSurface } = require('../fill-core');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pa-fill-')); }
function planeStats(pts) {   // толщина относительно плоскости y = 0 и плотность в плоскости xz
  let ss = 0; for (const p of pts) ss += p.y * p.y;
  const rms = Math.sqrt(ss / Math.max(1, pts.length));
  let mnx = Infinity, mxx = -Infinity, mnz = Infinity, mxz = -Infinity;
  for (const p of pts) { if (p.x < mnx) mnx = p.x; if (p.x > mxx) mxx = p.x; if (p.z < mnz) mnz = p.z; if (p.z > mxz) mxz = p.z; }
  const area = Math.max(1e-6, (mxx - mnx) * (mxz - mnz));
  return { rms, density: pts.length / area, n: pts.length };
}

test('fill-core: строки сканера уплотняются, геометрия (плоскость) не портится', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'lines.las'), dst = path.join(root, 'filled.las');
    const pts = syntheticScanLines({ width: 0.6, height: 0.6, lineGap: 0.009, step: 0.0045, thickness: 0.003 });
    writeLas(src, pts);
    const st = fillSurface(src, dst, { tilePts: 400000 }, () => {});
    const before = readLas(src), after = readLas(dst);
    const pb = planeStats(before), pa = planeStats(after);
    assert.equal(st.points, before.length);
    assert.ok(after.length > before.length * 1.25, 'точек должно стать заметно больше: ' + before.length + ' -> ' + after.length);
    assert.equal(st.written, after.length);
    assert.ok(st.added > 0);
    // толщина слоя не выросла (добавленные точки лежат на плоскости)
    assert.ok(pa.rms < pb.rms * 1.6 + 0.001, 'толщина слоя не должна расти: ' + pb.rms.toFixed(4) + ' -> ' + pa.rms.toFixed(4));
    // все точки остались в пределах исходного прямоугольника (+ допуск)
    for (const p of after) { assert.ok(p.x > -0.02 && p.x < 0.62 && p.z > -0.02 && p.z < 0.62, 'точка вышла за пределы: ' + p.x + ',' + p.z); }
    // цвет добавленных точек — из исходного диапазона
    for (const p of after) { assert.ok(p.r > 100 && p.r < 140 && p.g > 90 && p.g < 140, 'цвет вне диапазона: ' + p.r + ',' + p.g); }
    // цветной канал и время сохранены у всех точек
    assert.ok(after.every((q) => Number.isFinite(q.t)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fill-core: без цвета и времени в LAS работает (RGB/time = null)', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'nocolor.las'), dst = path.join(root, 'out.las');
    const pts = syntheticScanLines({ width: 0.4, height: 0.4, color: false }).map((p) => Object.assign(p, { r: 0, g: 0, b: 0 }));
    writeLas(src, pts, { fmt: 3 });
    const st = fillSurface(src, dst, { tilePts: 200000 }, () => {});
    assert.ok(st.written >= st.points);
    assert.ok(fs.existsSync(dst));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fill-core: пустой LAS (0 точек) не падает', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'empty.las'), dst = path.join(root, 'out.las');
    writeLas(src, []);
    let err = null;
    try { fillSurface(src, dst, { tilePts: 100000 }, () => {}); } catch (e) { err = e; }
    assert.equal(err, null, 'пустое облако не должно бросать: ' + (err && err.message));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fill-core: временная папка удаляется, прогресс идёт 0..1', () => {
  const root = tmpRoot();
  try {
    const src = path.join(root, 'lines.las'), dst = path.join(root, 'filled.las');
    writeLas(src, syntheticScanLines({ width: 0.3, height: 0.3 }));
    const seen = [];
    fillSurface(src, dst, { tilePts: 100000, tmpDir: root }, (f) => seen.push(f));
    assert.ok(seen.length >= 2);
    assert.equal(seen[seen.length - 1], 1);
    assert.ok(seen.every((f) => f >= 0 && f <= 1));
    assert.deepEqual(fs.readdirSync(root).filter((n) => /^\.bimtwin-fill-/.test(n)), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
