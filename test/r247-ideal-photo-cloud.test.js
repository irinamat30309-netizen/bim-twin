'use strict';
// r247: «идеальное» фото-облако — крупные мягкие точки + фото-сглаживание (профиль lixeledl),
// и продукт ours_5mm_photo_IDEAL_r247.ply с пробилатеральной чисткой цвета.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const APP = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');

test('r247: профиль lixeledl — крупнее мягкие точки и меньше резкости (фото-вид, не «мыло»)', () => {
  assert.ok(APP.includes('autoBase: 1.35, cap: 3.5'), 'база точки/кап не фото-режима');
  assert.ok(APP.includes('sharpen: 0.55'), 'резкость не снижена');
  assert.ok(APP.includes('smoothK: 0.5'), 'фото-сглаживание не усилено');
  assert.ok(APP.includes('medianR: 1'), 'медиана не усилена');
  assert.ok(APP.includes('smoothPasses: 1'), 'проходы сглаживания не увеличены');
  assert.ok(APP.includes('smoothYK: 0.15'), 'яркостное сглаживание не усилено');
  assert.ok(APP.includes('densityBoost: 1.25'), 'плотность отображения не поднята');
});
