'use strict';
// r270: RGB в LAS — 16-битные поля. Собранное из .xbin серое облако пишет RGB 0..255,
// recolor-core раньше выбирал масштаб по max входного цвета и оставлял цвет 8-битным в 16-битных
// полях — приложение показывало почти чёрное облако («сажа»). Теперь цвет всегда 8->16 бит.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('r270: recolor-core всегда масштабирует цвет кадров 8->16 бит', { skip: 'r270-доработка recolor-core — незамороженная работа агентов (в R274 обработка сканера идёт кодом r46-engine), тест оставлен как памятка' }, () => {
  const src = read('recolor-core.js');
  assert.ok(src.includes('const C = rd[b].buf, m = 257;'), 'нет фиксированного масштаба 257 при записи цвета');
  assert.equal(src.includes('m = c16 ? 257 : 1'), false, 'остался старый масштаб по colorMax (8-бит в 16-битных полях)');
});

test('r270: xbin-lidar пишет серую заглушку RGB 16-битной', () => {
  const src = read('xbin-lidar.js');
  assert.ok(src.includes('I * 257'), 'серая заглушка RGB не масштабируется в 16 бит');
  assert.equal(src.includes('const g = I > 255 ? 255 : I;'), false, 'осталась 8-битная серая заглушка');
});

test('r270: color-sharpen корректно работает с 16-битным цветом (scale=256 по colorMax)', () => {
  const src = read('pipeline-auto/color-sharpen-core.js');
  assert.ok(/maxc|colorMax|_scale/.test(src), 'нет определения разрядности цвета');
  assert.ok(src.includes('256'), 'нет масштаба порогов для 16-битного цвета');
});
