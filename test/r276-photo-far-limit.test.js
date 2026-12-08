'use strict';
// r276: фотоцвет r46 — БЕЗ ограничения дальности (по просьбе пользователя).
//  • в r46-engine/recolor-core.js DEF.dMax 35 → 1e9 (комментарий r276); dMin/thetaMax/depthRel не менялись;
//  • проектор больше не отбрасывает точки дальше 35 м (прямая проверка makeProjector на 1000 м);
//  • приложение не переопределяет dMax: main.js photoColorLas → runPhotoRecolor(opt: {}) → preload r46 (opt || {}),
//    других присваиваний dMax в r46-engine нет;
//  • манифест r46-engine.sha256 отражает новый recolor-core.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const RC = require('../r46-engine/recolor-core');
const ENGINE_CORE = READ('r46-engine/recolor-core.js');
const MAIN = READ('main.js');

// минимальная камера и одиночная точка впереди; Tcw = единичная матрица (мир = камера)
function projector(optOverride) {
  const R = { w: 640, h: 480, fx: 500, fy: 500, cx: 320, cy: 240, d: [0, 0, 0, 0] };
  const o = Object.assign({}, RC.DEF, { cell: 8 }, optOverride || {});
  const proj = RC.makeProjector(R, o);
  const seen = [];
  const project = (z) => {
    const pts = [{ n: 1, P: Float32Array.from([0, 0, z]), T: Float32Array.from([0]) }];
    const Tcw = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    proj(pts, Tcw, 0, 3, (B, i, u, v, th, d) => seen.push({ i, u, v, th, d }));
    return seen;
  };
  return project;
}

test('r276: DEF.dMax = 1e9 — без ограничения дальности, dMin/thetaMax/depthRel не менялись', () => {
  assert.equal(RC.DEF.dMax, 1e9, 'dMax не снят: ' + RC.DEF.dMax);
  assert.equal(RC.DEF.dMin, 0.45, 'dMin изменён');
  assert.equal(RC.DEF.thetaMax, 1.35, 'thetaMax изменён');
  assert.equal(RC.DEF.depthRel, 0.04, 'depthRel изменён');
  assert.match(ENGINE_CORE, /dMax:\s*1e9/, 'в r46-engine/recolor-core.js нет dMax: 1e9');
  assert.match(ENGINE_CORE, /r276[^\n]*без ограничения дальности/i, 'нет комментария r276 рядом с dMax');
  const code = ENGINE_CORE.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((code.match(/\bdMax\s*:/g) || []).length, 1, 'dMax определяется больше одного раза вне комментариев');
});

test('r276: проектор красит точки дальше 35 м (1000 м получает цвет, 0,1 м и за камерой — нет)', () => {
  // до r276 точка в 1000 м отбрасывалась early-return dMax: 35 — цвет не назначался
  const far = projector()(1000);
  assert.equal(far.length, 1, 'точка в 1000 м не получила цвет: ' + JSON.stringify(far));
  assert.equal(far[0].d, 1000);
  assert.ok(far[0].u > 0 && far[0].v > 0, 'проекция вне кадра');
  // ограничение дальности всё ещё можно задать явно (тесты/старые вызовы opt) — старый dMax: 35 работает
  assert.equal(projector({ dMax: 35 })(1000).length, 0, 'явный dMax: 35 перестал действовать');
  // dMin (близость) и thetaMax (за камерой/по FOV) не тронуты
  assert.equal(projector()(0.1).length, 0, 'dMin 0,45 м не применяется');
  assert.equal(projector()(-1000).length, 0, 'точки за камерой получают цвет');
});

test('r276: приложение не переопределяет dMax — main/photoColorLas → opt {} → r46 preload (opt || {})', () => {
  const fn = MAIN.slice(MAIN.indexOf('async function photoColorLas'), MAIN.indexOf('const activePhotoColorJobs'));
  assert.ok(fn.length > 0, 'photoColorLas не найдена');
  assert.match(fn, /runPhotoRecolor\(\{ src: srcAbs, dst: out, xbin: xbinAbs, posesText, tmpDir: tmp, opt: \{\} \}/,
    'photoColorLas передаёт свои опции вместо пустого opt {} — dMax может переопределяться');
  assert.equal(/\bdMax\b/.test(fn), false, 'photoColorLas упоминает dMax');
  assert.equal(/\bdMax\b/.test(MAIN.replace(/\/\/[^\n]*/g, '')), false, 'main.js переопределяет dMax');
  const pre = READ('r46-engine/recolor-host-preload.js');
  assert.match(pre, /opt: cfg\.opt \|\| \{\}/, 'preload не передаёт opt в recolor-core');
  assert.equal(/\bdMax\b/.test(pre), false, 'preload переопределяет dMax');
});

test('r276: r46-engine.sha256 содержит актуальный хеш изменённого recolor-core.js', () => {
  const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'r46-engine/recolor-core.js'))).digest('hex');
  const man = READ('r46-engine/r46-engine.sha256');
  assert.match(man, new RegExp(h + '  recolor-core\.js'), 'хеш recolor-core.js в r46-engine.sha256 устарел');
});
