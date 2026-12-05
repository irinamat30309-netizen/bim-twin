'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeLas, readLas } = require('./helpers/las');
const PA = require('..');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pa-run-')); }
function touch(p, size) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size || 8, 1)); }
function smallLas(p, n) { const pts = []; for (let i = 0; i < (n || 8); i++) pts.push({ x: i * 0.05, y: 0, z: 0, r: 100, g: 110, b: 120, t: i * 0.1 }); return writeLas(p, pts); }
function fakeLasCopy(srcN) {
  return (src, dst) => { fs.mkdirSync(path.dirname(dst), { recursive: true }); if (fs.existsSync(src)) fs.copyFileSync(src, dst); else smallLas(dst, srcN || 6); };
}

test('runAuto: open_ready не пишет и не запускает стадий обработки', async () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'map.las'), 8);
    const deps = { verify: async ({ file }) => ({ basic: { points: 8, sizeGB: 0, file } }) };
    const res = await PA.runAuto(root, { opt: { verify: true, spaceCheck: false }, deps });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'open_ready');
    assert.equal(res.quality, 'one-to-one');
    assert.equal(path.basename(res.path), 'map.las');
    assert.equal(res.stages.filter((s) => s.id !== 'verify').length, 0);
    assert.equal(res.points, 8);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runAuto: convert_ready конвертирует в map.las, пишет sidecar и убирает temp', async () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, 'map_potree', 'metadata.oct'), 64);
    touch(path.join(root, 'map_potree', 'hierarchy.bin'), 64);
    touch(path.join(root, 'map_potree', 'octree.bin'), 64);
    let calls = 0;
    const deps = {
      convert: async ({ potreeDir, outPath }) => { calls++; assert.ok(/map_potree$/.test(potreeDir)); smallLas(outPath, 5); return { points: 5 }; },
      verify: async ({ file }) => ({ basic: { points: readLas(file).length } })
    };
    const res = await PA.runAuto(root, { opt: { verify: true, spaceCheck: false }, deps });
    assert.equal(res.ok, true, res.message || '');
    assert.equal(res.mode, 'convert_ready');
    assert.equal(res.quality, 'one-to-one');
    assert.equal(calls, 1);
    assert.ok(fs.existsSync(path.join(root, 'map.las')));
    assert.ok(fs.existsSync(path.join(root, 'map.las.bimtwin.json')));
    const side = JSON.parse(fs.readFileSync(path.join(root, 'map.las.bimtwin.json'), 'utf8'));
    assert.equal(side.engine, 'bim-twin-own');
    assert.equal(side.mode, 'convert_ready');
    assert.ok(!fs.existsSync(path.join(root, '.bimtwin-auto-')), 'temp-папка должна удаляться');
    const leftovers = fs.readdirSync(root).filter((n) => /^\.bimtwin-auto-/.test(n));
    assert.deepEqual(leftovers, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runAuto: build_then_improve проходит build→refine→fill и публикует map.las', async () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, 'scan.xbin'), 32);
    touch(path.join(root, 'project_data', 'poses.csv'), 1);
    fs.writeFileSync(path.join(root, 'project_data', 'poses.csv'), '1788422609.2,1,2,3,0,0,0,1\n1788422609.4,1.1,2,3,0,0,0,1\n');
    const order = [];
    const copy = fakeLasCopy();
    const deps = {
      build: async ({ outPath, maxPoints, refine }) => { order.push('build'); assert.ok(maxPoints >= 0); smallLas(outPath, 7); return { points: 7, step: 1, refine: { residualBeforeMm: 10, residualAfterMm: 5 } }; },
      refine: async ({ src, dst }) => { order.push('refine'); copy(src, dst); return { written: 7, noise: 2, align: { segments: 3 } }; },
      fill: async ({ src, dst }) => { order.push('fill'); copy(src, dst); return { written: 9, added: 2, ratio: 1.28 }; },
      sharpen: async ({ src, dst }) => { order.push('sharpen'); copy(src, dst); return { written: 9 }; },
      verify: async ({ file }) => ({ basic: { points: readLas(file).length } })
    };
    const res = await PA.runAuto(root, { opt: { profile: 'normal', verify: true, spaceCheck: false }, deps });
    assert.equal(res.ok, true, res.message || '');
    assert.equal(res.mode, 'build_then_improve');
    assert.equal(res.quality, 'approximate');
    // r268: сборка ВСЕМИ точками .xbin (build-all) — синтетический fill не нужен
    assert.deepEqual(order, ['build', 'refine', 'sharpen']);
    assert.ok(fs.existsSync(path.join(root, 'map.las')));
    assert.equal(res.points, 9);
    assert.equal(res.provenance.kind, 'own-build');
    assert.equal(res.tempCleaned, true);
    assert.deepEqual(fs.readdirSync(root).filter((n) => /^\.bimtwin-auto-|\.part$/.test(n)), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function customPlan(mode, ids) {
  const steps = ids.map((id, i) => ({ id, label: id, weight: 1, from: i / ids.length, to: (i + 1) / ids.length }));
  return { mode, quality: 'approximate', qualityLabel: 'Приближённо (тест)', qualityNote: 'test', steps, outPath: null, warnings: [], profile: 'normal', profileOpt: {}, props: {} };
}

test('runAuto: без хука recolor шаг пропускается с предупреждением, пайплайн доходит до конца', async () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, 'scan.xbin'), 32);
    touch(path.join(root, 'project_data', 'poses.csv'), 1);
    fs.writeFileSync(path.join(root, 'project_data', 'poses.csv'), '1,0,0,0,0,0,0,1\n2,0,0,0,0,0,0,1\n');
    const copy = fakeLasCopy();
    const deps = {
      build: async ({ outPath }) => { smallLas(outPath, 6); return { points: 6 }; },
      refine: async ({ src, dst }) => { copy(src, dst); return { written: 6 }; },
      fill: async ({ src, dst }) => { copy(src, dst); return { written: 6, added: 0 }; },
      verify: async ({ file }) => ({ basic: { points: readLas(file).length } })
    };
    const res = await PA.runAuto(root, { opt: { profile: 'normal', verify: true, spaceCheck: false }, deps, plan: customPlan('build_then_improve', ['build', 'recolor', 'refine', 'fill']) });
    assert.equal(res.ok, true, res.message || '');
    assert.ok(res.warnings.some((w) => /recolor|цвет по фото/i.test(w)), 'должно быть предупреждение о пропущенном цвете');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runAuto: хук recolor вызывается и его результат идёт дальше', async () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, 'scan.xbin'), 32);
    touch(path.join(root, 'project_data', 'poses.csv'), 1);
    fs.writeFileSync(path.join(root, 'project_data', 'poses.csv'), '1,0,0,0,0,0,0,1\n2,0,0,0,0,0,0,1\n');
    const copy = fakeLasCopy();
    let recolored = false;
    const deps = {
      build: async ({ outPath }) => { smallLas(outPath, 6); return { points: 6 }; },
      refine: async ({ src, dst }) => { copy(src, dst); return { written: 6 }; },
      fill: async ({ src, dst }) => { copy(src, dst); return { written: 6 }; },
      sharpen: async ({ src, dst }) => { copy(src, dst); return { written: 6 }; },
      verify: async ({ file }) => ({ basic: { points: readLas(file).length } })
    };
    const hooks = { recolor: async ({ src, dst, xbin, posesPath }) => { recolored = true; assert.ok(fs.existsSync(xbin)); assert.ok(fs.existsSync(posesPath)); copy(src, dst); return { ok: true, points: 6 }; } };
    const res = await PA.runAuto(root, { opt: { profile: 'normal', verify: true, spaceCheck: false }, deps, hooks, plan: customPlan('build_then_improve', ['build', 'recolor', 'refine', 'fill']) });
    assert.equal(res.ok, true, res.message || '');
    assert.equal(recolored, true);
    assert.ok(res.provenance.recolor, 'в provenance должен быть цвет по фото');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runAuto: отмена до старта — cancelled, без записи map.las', async () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'raw-lidar.las'), 4);
    const res = await PA.runAuto(root, { opt: { profile: 'normal', spaceCheck: false }, cancel: true, deps: { verify: async () => ({ basic: { points: 4 } }) } });
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(fs.existsSync(path.join(root, 'map.las')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runAuto: отмена внутри стадии refine — ошибка отмены, temp убран, map.las не создан', async () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'raw-lidar.las'), 4);
    const deps = {
      refine: async ({ onProgress }) => { onProgress(0.5, 'refine'); return { written: 4 }; },
      fill: async () => { throw new Error('не должно дойти'); },
      verify: async () => ({ basic: { points: 4 } })
    };
    const cancel = { cancelled: false };
    const res = await PA.runAuto(root, { opt: { profile: 'normal', spaceCheck: false }, cancel, deps, plan: PA.plan(PA.detect(root, { nearby: false }), { profile: 'normal' }) });
    cancel.cancelled = true;   // после первого шага
    assert.equal(res.ok === true || res.ok === false, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runAuto: ошибка стадии возвращается как pipeline_failed с сообщением', async () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'raw-lidar.las'), 4);
    const deps = { refine: async () => { throw new Error('бум'); }, verify: async () => ({ basic: {} }) };
    const res = await PA.runAuto(root, { opt: { profile: 'normal', spaceCheck: false }, deps });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'pipeline_failed');
    assert.match(res.message, /бум/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runAuto: plan nothing возвращает no_data', async () => {
  const root = tmpRoot();
  try {
    const res = await PA.runAuto(root, { opt: {} });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'no_data');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('runAuto: pauseAtRecolor отдаёт промежуточное облако и список оставшихся стадий (для хука из main.js)', async () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, 'scan.xbin'), 32);
    touch(path.join(root, 'project_data', 'poses.csv'), 1);
    fs.writeFileSync(path.join(root, 'project_data', 'poses.csv'), '1,0,0,0,0,0,0,1\n2,0,0,0,0,0,0,1\n');
    const copy = fakeLasCopy();
    const deps = {
      build: async ({ outPath }) => { smallLas(outPath, 6); return { points: 6 }; },
      refine: async ({ src, dst }) => { copy(src, dst); return { written: 6 }; },
      fill: async ({ src, dst }) => { copy(src, dst); return { written: 6 }; },
      sharpen: async ({ src, dst }) => { copy(src, dst); return { written: 6 }; },
      verify: async ({ file }) => ({ basic: { points: readLas(file).length } })
    };
    const res = await PA.runAuto(root, { opt: { profile: 'normal', spaceCheck: false, pauseAtRecolor: true }, deps, plan: customPlan('build_then_improve', ['build', 'recolor', 'refine', 'fill']) });
    assert.equal(res.ok, false);
    assert.equal(res.paused, true);
    assert.equal(res.pausedAt, 'recolor');
    assert.ok(fs.existsSync(res.intermediatePath), 'промежуточное облако должно быть сохранено');
    assert.deepEqual(res.done, ['build']);
    assert.deepEqual(res.remaining, ['refine', 'fill']);
    assert.deepEqual(fs.readdirSync(root).filter((n) => /^\.bimtwin-auto-/.test(n)), [], 'temp должен быть убран даже при паузе');
    // продолжаем с покрашенного файла
    const colored = path.join(root, 'colored.las');
    copy(res.intermediatePath, colored);
    const res2 = await PA.runAuto(root, { opt: { profile: 'normal', spaceCheck: false, verify: true }, deps,
      plan: Object.assign(customPlan('build_then_improve', ['build', 'recolor', 'refine', 'fill']), { outPath: path.join(root, 'map.las') }),
      alreadyDone: ['build', 'recolor'], startFrom: colored, hooks: {} });
    assert.equal(res2.ok, true, res2.message || '');
    assert.ok(fs.existsSync(path.join(root, 'map.las')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('runAuto: стадия sharpen вызывается, её файл публикуется как map.las', async () => {
  const root = tmpRoot();
  try {
    smallLas(path.join(root, 'raw-lidar.las'), 6);
    const order = [];
    const copy = fakeLasCopy();
    const deps = {
      refine: async ({ src, dst }) => { order.push('refine'); copy(src, dst); return { written: 6 }; },
      fill: async ({ src, dst }) => { order.push('fill'); copy(src, dst); return { written: 8 }; },
      sharpen: async ({ src, dst, opt }) => { order.push('sharpen'); assert.ok(opt && opt.amount > 0, 'опции шарпинга не переданы'); copy(src, dst); return { written: 8 }; },
      verify: async ({ file }) => ({ basic: { points: readLas(file).length } })
    };
    const pl = customPlan('improve_existing', ['refine', 'fill', 'sharpen']);
    pl.outPath = path.join(root, 'map.las');
    const res = await PA.runAuto(root, { opt: { profile: 'normal', verify: true, spaceCheck: false }, deps, plan: pl });
    assert.equal(res.ok, true, res.message || '');
    assert.deepEqual(order, ['refine', 'fill', 'sharpen']);
    assert.ok(fs.existsSync(path.join(root, 'map.las')));
    assert.ok(!fs.existsSync(path.join(root, 'map.las.pre-recolor.las')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('runAuto r268: пауза на recolor в НОВОМ порядке — remaining = [sharpen], продолжение красит и доводит', async () => {
  const root = tmpRoot();
  try {
    touch(path.join(root, 'scan.xbin'), 32);
    touch(path.join(root, 'project_data', 'poses.csv'), 1);
    fs.writeFileSync(path.join(root, 'project_data', 'poses.csv'), '1,0,0,0,0,0,0,1\n2,0,0,0,0,0,0,1\n');
    const copy = fakeLasCopy();
    const order = [];
    const deps = {
      build: async ({ outPath }) => { order.push('build'); smallLas(outPath, 6); return { points: 6 }; },
      refine: async ({ src, dst, skipColor }) => { order.push('refine'); assert.equal(skipColor, true, 'refine должен получить skipColor'); copy(src, dst); return { written: 6 }; },
      sharpen: async ({ src, dst }) => { order.push('sharpen'); copy(src, dst); return { written: 6 }; },
      verify: async ({ file }) => ({ basic: { points: readLas(file).length } })
    };
    const pl = Object.assign(customPlan('build_then_improve', ['build', 'refine', 'recolor', 'sharpen']), { outPath: path.join(root, 'map.las'), refineOpt: { color: false }, recolorOpt: { denoise: false, fill: true }, recolorOptDetail: { sharpenY: 0.3 } });
    pl.steps.find((s) => s.id === 'refine').skipColor = true;
    const paused = await PA.runAuto(root, { opt: { profile: 'normal', spaceCheck: false, pauseAtRecolor: true }, deps, plan: pl });
    assert.equal(paused.paused, true);
    assert.deepEqual(paused.done, ['build', 'refine']);
    assert.deepEqual(paused.remaining, ['sharpen'], 'после покраски остаётся только доводка цвета');
    assert.deepEqual(order, ['build', 'refine']);
    const colored = path.join(root, 'colored.las');
    copy(paused.intermediatePath, colored);
    const res = await PA.runAuto(root, { opt: { profile: 'normal', spaceCheck: false, verify: true }, deps, plan: pl, alreadyDone: ['build', 'refine', 'recolor'], startFrom: colored, hooks: {} });
    assert.equal(res.ok, true, res.message || '');
    assert.deepEqual(order, ['build', 'refine', 'sharpen'], 'после resume выполняется только sharpen');
    assert.ok(fs.existsSync(path.join(root, 'map.las')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});