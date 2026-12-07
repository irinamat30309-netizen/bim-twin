'use strict';
// r181: регрессия «нажал Раскрасить по фото — облако осталось серым». Проверяем проводку:
//  - результат раскраски открывается БЕЗ диалога предпросмотра (иначе на экране остаётся старое серое облако);
//  - пост-обработка в приложении идёт в worker_threads, а не в main-процессе (иначе окно зависает);
//  - оценка свободного места учитывает пик параллельной раскраски (тайлы+склейка+пост ≈ 2× исходника).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('r181: «Цвет по фото» открывает результат без диалога предпросмотра', () => {
  const app = read('renderer/app.js');
  const i = app.indexOf('window.__bimPhotoColor = async function');
  assert.ok(i > 0, 'есть __bimPhotoColor');
  const fn = app.slice(i, i + 9000);
  assert.match(fn, /return window\.__bimOpenCloudPath\(r\.path, \{ fresh: true, skipPreview: true, noAllAsk: true \}\)/,
    'после успеха результат открывается с skipPreview — иначе старое серое облако остаётся на экране');
  assert.match(fn, /Цвет по фото: '\s*\+\s*\(ph\.points/, 'тост с процентом цветных точек');
});

test('r274: цвет по фото — буквально код r46 в скрытом окне, без параллельного поста в main', () => {
  const main = read('main.js');
  assert.match(main, /function runPhotoRecolor\(cfg, onProgress, job\)/);
  assert.match(main, /preload: r46Engine\('recolor-host-preload\.js'\)/, 'preload цвета по фото — из r46-engine');
  assert.match(main, /loadFile\(r46Engine\('recolor-host\.html'\)\)/, 'скрытое окно цвета — из r46-engine');
  assert.match(main, /async function photoColorLas\(/);
  assert.match(main, /runPhotoRecolor\(\{ src: srcAbs, dst: out, xbin: xbinAbs, posesText, tmpDir: tmp, opt: \{\} \}/);
  assert.doesNotMatch(main, /recolor-parallel|recolor-post/, 'r274: нового параллельного поста в приложении нет — цвет по фото делает r46 recolor-core');
  assert.equal(main.includes('photoColorAuto'), false, 'r274: photoColorAuto (новая параллельная раскраска) удалён');
});

test('r274: оценка места под цвет по фото — формула r46', () => {
  const main = read('main.js');
  const m = main.match(/function photoColorNeed\([\s\S]*?\n/);
  assert.ok(m, 'photoColorNeed есть');
  const fn = new Function(m[0] + '; return photoColorNeed;')();
  assert.equal(fn(1e9, 3e7), 1e9 * 1.05 + 3e7 * 21, 'r46: размер облака + 21 байт на точку');
  assert.equal(fn(2.4e10, 6.4e8), 2.4e10 * 1.05 + 6.4e8 * 21);
});
