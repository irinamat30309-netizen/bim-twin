'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeLas } = require('./helpers/las');
const { detect, isPotreeDir } = require('../detect');
const { plan } = require('../plan');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pa-detect-')); }
function touch(p, size) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size || 8, 1)); }
function potreeDir(dir) {
  touch(path.join(dir, 'metadata.oct'), 64);
  touch(path.join(dir, 'hierarchy.bin'), 64);
  touch(path.join(dir, 'octree.bin'), 128);
}
function smallLas(p, n) { const pts = []; for (let i = 0; i < (n || 4); i++) pts.push({ x: i * 0.1, y: 0, z: 0, r: 10, g: 20, b: 30, t: i }); return writeLas(p, pts); }

test('detect: пустая папка — ничего не найдено, plan = nothing', () => {
  const root = tmpRoot();
  try {
    const d = detect(root, { nearby: false });
    assert.equal(d.has.processedLas, false);
    assert.equal(d.has.rawXbin, false);
    assert.equal(d.has.rawCloud, false);
    assert.ok(d.warnings.length >= 1);
    const p = plan(d);
    assert.equal(p.mode, 'nothing');
    assert.equal(p.quality, 'none');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect: map.las в корне — приоритет 1, quality one-to-one', () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'map.las'), 8);
    touch(path.join(root, 'scan.xbin'), 16);
    touch(path.join(root, 'project_data', 'poses.csv'), 32);
    const d = detect(root);
    assert.equal(d.has.processedLas, true);
    assert.equal(path.basename(d.processed.mapLas.path), 'map.las');
    const p = plan(d);
    assert.equal(p.mode, 'open_ready');
    assert.equal(p.quality, 'one-to-one');
    assert.deepEqual(p.steps.map((s) => s.id), ['verify']);
    assert.equal(p.outPath, d.processed.mapLas.path);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect: map_potree находится на 2 уровня вглубь и даёт convert_ready', () => {
  const root = tmpRoot();
  try {
    potreeDir(path.join(root, 'scan1', 'map_potree'));
    const d = detect(root);
    assert.equal(d.has.processedPotree, true);
    assert.equal(isPotreeDir(path.join(root, 'scan1', 'map_potree')), true);
    const p = plan(d);
    assert.equal(p.mode, 'convert_ready');
    assert.equal(p.quality, 'one-to-one');
    assert.ok(p.steps.some((s) => s.id === 'convert'));
    assert.equal(p.outPath, path.join(root, 'map.las'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect: project_data/model тоже считается облаком potree', () => {
  const root = tmpRoot();
  try {
    potreeDir(path.join(root, 'project_data', 'model'));
    const d = detect(root);
    assert.equal(d.has.processedPotree, true);
    assert.equal(d.processed.potree.kind, 'project_data_model');
    assert.equal(plan(d).mode, 'convert_ready');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect: map.las приоритетнее map_potree и .xbin', () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'map.las'), 8);
    potreeDir(path.join(root, 'map_potree'));
    touch(path.join(root, 'scan.xbin'), 16);
    touch(path.join(root, 'project_data', 'poses.csv'), 32);
    const d = detect(root);
    assert.equal(plan(d).mode, 'open_ready');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect+plan: только .xbin + poses.csv — build_then_improve, quality approximate', () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, '2026-01-01-120000.xbin'), 32);
    touch(path.join(root, 'project_data', 'poses.csv'), 1);
    fs.writeFileSync(path.join(root, 'project_data', 'poses.csv'), '1788422609.2,1,2,3,0,0,0,1\n1788422609.4,1.1,2,3,0,0,0,1\n');
    const d = detect(root);
    assert.equal(d.has.rawXbin, true);
    assert.equal(d.has.rawPoses, true);
    assert.equal(path.basename(d.raw.posesBest.path), 'poses.csv');
    assert.ok(d.raw.posesBest.duration > 0);
    const p = plan(d, { profile: 'ideal' });
    assert.equal(p.mode, 'build_then_improve');
    assert.equal(p.quality, 'approximate');
    // ветка build ВСЕМИ точками уже плотная: синтетическое fill/densify не нужны
    assert.deepEqual(p.steps.filter((s) => s.id !== 'verify').map((s) => s.id), ['build', 'refine', 'sharpen']);
    assert.ok(p.steps.find((s) => s.id === 'build').maxPoints === 0, 'профиль ideal — без прореживания');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect+plan: карта шагов прогресса монотонна и в 0..1', () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, 'a.xbin'), 16);
    fs.writeFileSync(path.join(root, 'poses.csv'), '1,0,0,0,0,0,0,1\n2,0,0,0,0,0,0,1\n');
    const p = plan(detect(root), { profile: 'normal' });
    let prev = 0;
    for (const s of p.steps) { assert.ok(s.from >= prev - 1e-9, 'from не меньше предыдущего to'); assert.ok(s.to <= 1 + 1e-9); assert.ok(s.to >= s.from); prev = s.to; }
    assert.ok(Math.abs(prev - 1) < 1e-9, 'шаги покрывают весь прогресс');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect+plan: только сырой LAS лидара — improve_existing, fill включён', () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, '2026-09-03-110319-lidar-original.las'), 8);
    const d = detect(root);
    assert.equal(d.has.rawCloud, true);
    assert.equal(d.raw.cloud.rawLidar, true);
    const p = plan(d, { profile: 'normal' });
    assert.equal(p.mode, 'improve_existing');
    assert.equal(p.quality, 'approximate');
    assert.deepEqual(p.steps.filter((s) => s.id !== 'verify').map((s) => s.id), ['refine', 'fill', 'sharpen']);
    assert.equal(p.outPath, path.join(root, 'map.las'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detect: map.las у родительской папки находится как «рядом» и помечается', () => {
  const parent = tmpRoot();
  try {
    const root = path.join(parent, 'project-test3');
    smallLas(path.join(parent, 'map.las'), 4);
    fs.mkdirSync(root, { recursive: true });
    smallLas(path.join(root, 'raw-lidar.las'), 4);
    const d = detect(root, { nearby: 'parent' });
    assert.equal(d.has.processedLas, true);
    assert.equal(d.processed.mapLas.nearby, true);
    assert.equal(plan(d).mode, 'open_ready');
    const d2 = detect(root, { nearby: false });
    assert.equal(d2.has.processedLas, false);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('plan: sidecar своего пайплайна помечает map.las как approximate (честно)', () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'map.las'), 4);
    fs.writeFileSync(path.join(root, 'map.las.bimtwin.json'), JSON.stringify({ engine: 'bim-twin-own', quality: 'approximate', mode: 'improve_existing' }));
    const d = detect(root);
    assert.equal(d.processed.mapLas.producedBy, 'bim-twin-own');
    const p = plan(d);
    assert.equal(p.mode, 'open_ready');
    assert.equal(p.quality, 'approximate');
    assert.ok(p.reasons.some((r) => /нашим пайплайном/.test(r)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('plan: профиль speed отключает уплотнение, ideal включает', () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'raw-lidar.las'), 4);
    const d = detect(root);
    assert.equal(plan(d, { profile: 'speed' }).steps.some((s) => s.id === 'fill'), false);
    assert.equal(plan(d, { profile: 'normal' }).steps.some((s) => s.id === 'fill'), true);
    assert.equal(plan(d, { profile: 'ideal' }).steps.some((s) => s.id === 'fill'), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});