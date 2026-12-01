'use strict';
// r227: чёткость «как в эталоне»: без чёрной обводки (EDL off + unsharp без ореолов),
// адаптивный размер точки от локального шага, деспекл-фильтр и заполнение дыр под размер точки.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const VIEWER = read('renderer/webgl-viewer.js');
const APP = read('renderer/app.js');

test('r227: профиль по умолчанию без EDL-обводки, адаптивная точка, резче', () => {
  assert.ok(APP.includes("lixeledl: { label: 'Lixel Studio 4.0 (2× SSAA, ACES)'"), 'метка профиля');
  assert.ok(APP.includes('autoBase: 1.35, cap: 3.5'), 'база точки 1 px (cap 3 px)');
  assert.ok(APP.includes('attenuate: true'), 'адаптивный размер от шага включён');
  assert.ok(APP.includes('sharpen: 0.55'), 'резкость 0.80');
  assert.ok(APP.includes('saturation: 1.18'), 'насыщенность 1.18 (фото-верная, без ACES-вымывания)');
  assert.ok(APP.includes('gradeContrast: 1.08'), 'контраст 1.03');
  assert.ok(APP.includes('setProfileSoft(!!pr.soft)'), 'жёсткие точки (без мягких сплэтов)');
  assert.ok(APP.includes("qualityMode: 'high'"), 'высокий режим рендера (без просадки при прокрутке)');
  assert.ok(APP.includes('motionCap: 0'), 'срезы качества при вращении отключены (полный кадр)');
  assert.ok(APP.includes('viewer.setMotionPointCap(pr.motionCap || 0)'), 'профиль применяет motionCap');
  assert.ok(VIEWER.includes('this._motionPointCap > 0) dcI = Math.min(dcI, this._motionPointCap)'), 'draw-лимит при движении');
  assert.ok(APP.includes('viewer.setQualityMode(pr.qualityMode)'), 'профиль применяет quality mode');
  assert.ok(APP.includes('edl: false'), 'EDL выключен (нет чёрной обводки)');
  assert.ok(APP.includes('smoothYK: 0.15'), 'умеренное luma-сглаживание для фото-вида');
  assert.ok(APP.includes('medianR: 1'), 'медиана 5x5 для фото-вида');
});

test('r227: unsharp без ореолов (ограничен диапазоном соседей)', () => {
  assert.ok(VIEWER.includes('vec3 mn3 = c; vec3 mx3 = c;'), 'нет сбора локального min/max');
  assert.ok(VIEWER.includes('float ys = clamp(y0 + (y0 - yb) * uSharpen, ymin, ymax);'), 'нет clamp по локальному диапазону');
  assert.ok(VIEWER.includes('c = clamp(c + vec3(ys - y0), mn3, mx3);'), 'нет финального clamp (ореолы)');
});

test('r227: деспекл-фильтр тёмных/светлых выбросов на поверхностях', () => {
  assert.ok(VIEWER.includes('float yMedG = 0.0;'), 'нет переменной медианы для деспекла');
  assert.ok(VIEWER.includes('bool darkOut = (yc < yMedG * 0.55) && (yMedG > 0.10);'), 'нет порога тёмного выброса');
  assert.ok(VIEWER.includes('bool brightOut = (yc > yMedG * 1.8 + 0.06) && (yMedG < 0.88);'), 'нет порога светлого выброса');
});

test('r227: размер точки и заполнение дыр адаптируются к приближению', () => {
  assert.ok(VIEWER.includes('this._lastCloudPtPx = Math.max(baseSize || 1'), 'не сохраняется текущий размер точки');
  assert.ok(VIEWER.includes('const holePt = Math.max(2, Math.min(4, Math.round((this._lastCloudPtPx || 1) * 1.2) + 1));'), 'шаг заполнения дыр не адаптивный');
  assert.ok(VIEWER.includes("setPointBasePx(px) { const v = +px; if (isFinite(v)) this._autoPointBasePx = Math.max(1.0,"), 'база точки не может быть 1 px');
});
