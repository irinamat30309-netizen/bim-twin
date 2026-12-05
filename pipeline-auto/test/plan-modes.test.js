'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { plan, MODES, QUALITY_PROFILES } = require('../plan');

function detStub(patch) {
  const base = {
    ok: true, root: 'D:/scan', has: { processedLas: false, processedPotree: false, rawXbin: false, rawPoses: false, rawCloud: false, photoFrames: false },
    processed: { mapLas: null, potree: null, otherLas: [] },
    raw: { clouds: [], cloud: null, xbins: [], xbin: null, poses: [], posesBest: null },
    warnings: [], notes: []
  };
  return Object.assign(base, patch || {});
}
const xbin = { path: 'D:/scan/a.xbin', name: 'a.xbin', size: 1 << 30, photoReady: true, lidarReady: true };
const poses = { path: 'D:/scan/project_data/poses.csv', name: 'poses.csv', rows: 1000, duration: 100 };

test('plan: colorize_existing — сырой LAS без цвета + кадры камер .xbin (build отключён)', () => {
  const det = detStub({
    has: { processedLas: false, processedPotree: false, rawXbin: true, rawPoses: true, rawCloud: true, photoFrames: true },
    raw: { clouds: [{ path: 'D:/scan/raw.las', name: 'raw.las', ext: '.las', size: 1e9, points: 10e6, hasColor: false, hasTime: true, rawLidar: false }], cloud: { path: 'D:/scan/raw.las', name: 'raw.las', ext: '.las', size: 1e9, points: 10e6, hasColor: false, hasTime: true, rawLidar: false }, xbins: [xbin], xbin, poses: [poses], posesBest: poses }
  });
  const p = plan(det, { profile: 'normal', build: false });
  assert.equal(p.mode, 'colorize_existing');
  assert.equal(p.quality, 'approximate');
  assert.ok(p.steps.some((s) => s.id === 'recolor'));
  assert.ok(p.steps.some((s) => s.id === 'fill'));
  assert.equal(p.props.needsRecolorHook, true);
  assert.ok(p.warnings.some((w) => /recolor|декодер/i.test(w)));
});

test('plan: force mode через opt.mode уважается, неосуществимый — откат с предупреждением', () => {
  const det = detStub({ has: { processedLas: false, processedPotree: false, rawXbin: true, rawPoses: true, rawCloud: false, photoFrames: false }, raw: { clouds: [], cloud: null, xbins: [xbin], xbin, poses: [poses], posesBest: poses } });
  assert.equal(plan(det, {}).mode, 'build_then_improve');
  assert.equal(plan(det, { mode: 'build_then_improve' }).mode, 'build_then_improve');
  const p = plan(det, { mode: 'open_ready' });   // нет map.las -> откат
  assert.equal(p.mode, 'build_then_improve');
  assert.ok(p.warnings.some((w) => /open_ready/.test(w)));
});

test('plan: open_ready на своём map.las с sidecar — honest approximate', () => {
  const det = detStub({
    has: { processedLas: true, processedPotree: false, rawXbin: false, rawPoses: false, rawCloud: false, photoFrames: false },
    processed: { mapLas: { path: 'D:/scan/map.las', name: 'map.las', points: 100, producedBy: 'bim-twin-own', sidecar: { engine: 'bim-twin-own', quality: 'approximate' } }, potree: null, otherLas: [] }
  });
  const p = plan(det, {});
  assert.equal(p.mode, 'open_ready');
  assert.equal(p.quality, 'approximate');
  assert.ok(p.reasons.some((r) => /нашим пайплайном/.test(r)));
});

test('plan: convert_ready только когда обработанного LAS нет', () => {
  const det = detStub({
    has: { processedLas: false, processedPotree: true, rawXbin: false, rawPoses: false, rawCloud: false, photoFrames: false },
    processed: { mapLas: null, potree: { dir: 'D:/scan/map_potree', kind: 'map_potree', size: 1e9 }, otherLas: [] }
  });
  const p = plan(det, {});
  assert.equal(p.mode, 'convert_ready');
  assert.equal(p.quality, 'one-to-one');
  assert.ok(p.steps.some((s) => s.id === 'convert'));
});

test('plan: mode=nothing — нет данных', () => {
  const p = plan(detStub({}), {});
  assert.equal(p.mode, 'nothing');
  assert.equal(p.steps.length, 0);
  assert.equal(p.quality, 'none');
});

test('plan: все режимы имеют согласованные quality/qualityLabel', () => {
  for (const [k, v] of Object.entries(MODES)) {
    assert.ok(typeof v.label === 'string' && v.label.length > 5, k + ': нет подписи');
    assert.ok(['one-to-one', 'approximate', 'none'].includes(v.quality), k + ': странное quality');
  }
  for (const [k, v] of Object.entries(QUALITY_PROFILES)) {
    assert.ok(v.refineLevel && typeof v.buildMaxPoints === 'number', k + ': профиль неполный');
  }
});
test('plan ideal: сборка ВСЕХ точек .xbin (maxPoints=0, step=1, density=all), recolorOpt denoise:false fill:true', () => {
  const det = detStub({ has: { processedLas: false, processedPotree: false, rawXbin: true, rawPoses: true, rawCloud: false, photoFrames: true }, raw: { clouds: [], cloud: null, xbins: [xbin], xbin, poses: [poses], posesBest: poses } });
  const p = plan(det, { profile: 'ideal' });
  const b = p.steps.find((s) => s.id === 'build');
  assert.ok(b, 'нет стадии build');
  assert.equal(b.maxPoints, 0, 'профиль ideal не должен прореживать');
  assert.equal(b.step, 1, 'профиль ideal должен брать каждую точку (step=1)');
  assert.equal(b.density, 'all', 'density all');
  assert.equal(p.recolorOpt.denoise, false, 'контракт main.js: post-денойз цвета выключен');
  assert.equal(p.recolorOpt.fill, true, 'контракт main.js: заполнение серых зон включено');
  assert.equal(p.recolorOpt.improve, true);
  assert.ok(p.sharpenOpt && p.sharpenOpt.amount > 0, 'нет контракта цветовой доводки');
});

test('plan: цветовая доводка (sharpen) входит в нормальный/идеальный профиль и в режим improve_existing', () => {
  const det = detStub({
    has: { processedLas: false, processedPotree: false, rawXbin: false, rawPoses: false, rawCloud: true, photoFrames: false },
    raw: { clouds: [{ path: 'D:/scan/raw-lidar.las', name: 'raw-lidar.las', ext: '.las', size: 1e9, points: 5e6, hasColor: true, hasTime: true, rawLidar: true }], cloud: { path: 'D:/scan/raw-lidar.las', name: 'raw-lidar.las', ext: '.las', size: 1e9, points: 5e6, hasColor: true, hasTime: true, rawLidar: true }, xbins: [], xbin: null, poses: [], posesBest: null }
  });
  assert.deepEqual(plan(det, { profile: 'normal' }).steps.filter((s) => s.id !== 'verify').map((s) => s.id), ['refine', 'fill', 'sharpen']);
  assert.deepEqual(plan(det, { profile: 'ideal' }).steps.filter((s) => s.id !== 'verify').map((s) => s.id), ['refine', 'fill', 'sharpen']);
  assert.deepEqual(plan(det, { profile: 'speed' }).steps.filter((s) => s.id !== 'verify').map((s) => s.id), ['refine'], 'speed без уплотнения и без шарпинга');
  assert.deepEqual(plan(det, { profile: 'normal', sharpen: false }).steps.filter((s) => s.id !== 'verify').map((s) => s.id), ['refine', 'fill']);
});
test('plan r268: ЦВЕТ ПОСЛЕДНИМ во всех own-режимах и refine без цветовой обработки', () => {
  // build_then_improve с кадрами камер
  const detB = detStub({ has: { processedLas: false, processedPotree: false, rawXbin: true, rawPoses: true, rawCloud: false, photoFrames: true }, raw: { clouds: [], cloud: null, xbins: [xbin], xbin, poses: [poses], posesBest: poses } });
  const idsB = plan(detB, { profile: 'ideal' }).steps.filter((s) => s.id !== 'verify').map((s) => s.id);
  assert.deepEqual(idsB, ['build', 'refine', 'recolor', 'sharpen'], 'build→refine→recolor→sharpen, цвет последним');
  // colorize_existing
  const detC = detStub({ has: { processedLas: false, processedPotree: false, rawXbin: true, rawPoses: true, rawCloud: true, photoFrames: true }, raw: { clouds: [{ path: 'D:/scan/raw.las', name: 'raw.las', ext: '.las', size: 1e9, points: 10e6, hasColor: false, hasTime: true }], cloud: { path: 'D:/scan/raw.las', name: 'raw.las', ext: '.las', size: 1e9, points: 10e6, hasColor: false, hasTime: true }, xbins: [xbin], xbin, poses: [poses], posesBest: poses } });
  const pC = plan(detC, { profile: 'normal', build: false });
  const idsC = pC.steps.filter((s) => s.id !== 'verify').map((s) => s.id);
  assert.deepEqual(idsC, ['refine', 'fill', 'recolor', 'sharpen'], 'чистка → уплотнение → цвет → доводка');
  // улучшенный LAS + кадры: тоже цвет в конце, refine пропускает цвет
  const detI = detStub({ has: { processedLas: false, processedPotree: false, rawXbin: true, rawPoses: true, rawCloud: true, photoFrames: true }, raw: { clouds: [{ path: 'D:/scan/raw-lidar.las', name: 'raw-lidar.las', ext: '.las', size: 1e9, points: 10e6, hasColor: true, hasTime: true, rawLidar: true }], cloud: { path: 'D:/scan/raw-lidar.las', name: 'raw-lidar.las', ext: '.las', size: 1e9, points: 10e6, hasColor: true, hasTime: true, rawLidar: true }, xbins: [xbin], xbin, poses: [poses], posesBest: poses } });
  const pI = plan(detI, { profile: 'normal' });
  const idsI = pI.steps.filter((s) => s.id !== 'verify').map((s) => s.id);
  assert.ok(idsI.indexOf('recolor') > idsI.indexOf('fill'), 'цвет после уплотнения');
  assert.ok(idsI.indexOf('sharpen') > idsI.indexOf('recolor'), 'доводка цвета после покраски');
  assert.equal(pI.refineOpt.color, false, 'refine не трогает цвет, когда покраска идёт после');
  assert.equal(pI.refineOpt.colorBalance, false);
  assert.equal(pI.steps.find((s) => s.id === 'refine').skipColor, true, 'в шаг refine передан skipColor');
});

test('plan r268: контракт recolor по умолчанию (chromaBicubic/subpixW, без sharpenY) и detail-режим', () => {
  const det = detStub({ has: { processedLas: false, processedPotree: false, rawXbin: true, rawPoses: true, rawCloud: false, photoFrames: true }, raw: { clouds: [], cloud: null, xbins: [xbin], xbin, poses: [poses], posesBest: poses } });
  const p = plan(det, { profile: 'ideal' });
  assert.equal(p.recolorOpt.denoise, false);
  assert.equal(p.recolorOpt.fill, true);
  assert.equal(p.recolorOpt.chromaBicubic, true);
  assert.equal(p.recolorOpt.subpixW, 0.35);
  assert.equal(p.recolorOpt.sharpenY, 0);
  assert.equal(p.recolorOpt.detailBoost, 0);
  assert.equal(p.recolorOptDetail.sharpenY, 0.3);
  assert.equal(p.recolorOptDetail.detailBoost, 0.7);
});
