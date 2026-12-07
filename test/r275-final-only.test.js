'use strict';
// r275: «Облако из .xbin» показывает/открывает ТОЛЬКО финальный результат Чистовой обработки r46.
//  • вторая обработка r46 (scan-refine-core.js) запускается сразу по собранному LAS (opRefineScan с o.path и авто-дефолтами),
//    без требования уже открытого облака и без формы;
//  • промежуточное собранное облако не открывается и не мелькает — на экран попадает один финальный файл;
//  • сборка/цвет второй раз не запускаются, новых стадий (densify/outlier/colorDenoise/sharpen) нет;
//  • map.las (папка сканера) пишется только из финального (чистового) файла; при сбое/отмене чистовой — fallback на собранное.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const APP = READ('renderer/app.js');
const EXT = READ('renderer/lixel-tools-ext.js');
const MAIN = READ('main.js');

function slice(text, from, to, label) {
  const i = text.indexOf(from);
  assert.ok(i >= 0, label + ': не найден маркер начала ' + from);
  const j = text.indexOf(to, i + from.length);
  assert.ok(j > i, label + ': не найден маркер конца ' + to);
  return text.slice(i, j);
}

test('r275: opRefineScan — o.path без открытого облака + авто-режим с r46-дефолтами', () => {
  const fn = slice(EXT, 'async function opRefineScan(o)', 'function opAutoClean', 'opRefineScan');
  assert.ok(fn.includes('var auto = !!o.auto'), 'нет авто-режима без формы');
  assert.ok(fn.includes("(o.path && /\\.las$/i.test(String(o.path))) ? String(o.path) : cloudFilePath()"),
    'o.path не поддерживается: чистовую нельзя запустить по файлу без открытого облака');
  // дефолты второй обработки r46: шум strong, тонкие поверхности, пёстрые точки, сведение проходов, ровный цвет, движущиеся
  assert.ok(fn.includes("target: 'replace', backup: false, photo: 'off'"), 'авто-дефолты не как у r46 (результат/фото)');
  assert.ok(fn.includes("noiseLevel: o.noiseLevel || 'strong'"), 'шум не «Сильно»');
  assert.ok(fn.includes('thin: o.thin !== false'), 'нет тонких поверхностей');
  assert.ok(fn.includes('color: o.color !== false'), 'нет исправления пёстрых точек');
  assert.ok(fn.includes('colorBalance: o.colorBalance !== false'), 'нет ровного цвета');
  assert.ok(fn.includes("align: o.align !== false"), 'нет сведения проходов');
  assert.ok(fn.includes("traj: o.dynamic === false ? 'off' : (found ? 'auto' : 'none')"), 'движущиеся объекты не включены');
  // промежуточное облако — копия не нужна
  assert.ok(fn.includes('if (auto) keepBackup = false;'), 'в авто-режиме остаётся копия промежуточного облака');
  // авто-режим не открывает облако сам: открывает вызывающий (один финальный файл)
  const iAutoRet = fn.indexOf('if (auto) return { ok: true, path: res.path');
  assert.ok(iAutoRet > 0, 'авто-режим не возвращает результат вызывающему');
  assert.equal(fn.slice(iAutoRet, fn.indexOf('var k = window.__lxKit;')).includes('__bimOpenCloudPath'), false,
    'авто-режим открывает облако сам — возможен показ промежуточного/двойное открытие');
  // фото-цвет в авто-режиме выключен (собранное облако уже покрашено) — повторной покраски нет
  assert.ok(fn.includes("var photo = values.photo === 'auto' || values.photo === 'pick'"), 'нет проверки фото-цвета');
  assert.ok(fn.includes('if (photo) {'), 'фото-цвет не привязан к выбору');
});

test('r275: __bimXbinCloud — чистовая ДО открытия, открывается ровно один финальный файл', () => {
  const cloud = slice(APP, 'window.__bimXbinCloud = async function', 'window.__bimPhotoColor = async function', '__bimXbinCloud');
  const iBuild = cloud.indexOf('API.xbinBuildCloud(p, jobId, density');
  const iRefine = cloud.indexOf('ext.opRefineScan({ path: r.path, auto: true, photoOff: !!r.photo');
  const iOpen = cloud.indexOf('window.__bimOpenCloudPath(openPath');
  const iFallback = cloud.indexOf('window.__bimOpenCloudPath(r.path');
  assert.ok(iBuild > 0, 'нет сборки облака');
  assert.ok(iRefine > iBuild, 'чистовая не запускается сразу после сборки');
  assert.ok(iOpen > iRefine, 'облако открывается до чистовой (промежуточное облако на экране)');
  assert.ok(iFallback > iOpen, 'нет fallback на собранное облако при сбое/отмене чистовой');
  // между сборкой и чистовой НЕТ открытия облака
  assert.equal(cloud.slice(iBuild, iRefine).includes('window.__bimOpenCloudPath('), false,
    'промежуточное собранное облако открывается до чистовой');
  // открытие ровно одно в нормальном потоке
  const norm = cloud.slice(iRefine, iFallback);
  assert.equal((norm.match(/window\.__bimOpenCloudPath\(/g) || []).length, 1, 'открытий облака больше одного (промежуточное + финальное)');
  // map.las — только из финального файла (после успешной чистовой)
  const iCleanSave = cloud.indexOf('API.saveMapLas(openPath');
  assert.ok(iCleanSave > iRefine, 'map.las сохраняется не из финального (чистового) файла');
  assert.ok(cloud.includes('if (cleanDone) {'), 'map.las не привязан к успешной чистовой');
  assert.ok(cloud.includes("else if (!finish) {"), 'нет отдельного случая «чистовая выключена пользователем»');
  assert.ok(cloud.includes('photoOff: !!r.photo'), 'цвет по фото может запуститься повторно в чистовой');
  // fallback сообщает пользователю
  assert.ok(cloud.includes("fin && fin.cancelled ? 'отменена'"), 'отмена чистовой не различается');
  assert.ok(cloud.includes('открываю собранное облако'), 'fallback не сообщает о причине');
});

test('r275: вторая обработка — именно r46-чистовая, новых стадий и повторной сборки/цвета нет', () => {
  const refine = slice(MAIN, "ipcMain.handle('bim:refineScan'", "ipcMain.on('bim:cancelRefineScan'", 'refineScan');
  assert.ok(refine.includes("new Worker(r46EngineWorker('scan-refine-worker.js')"), 'чистовая не в r46-движке');
  assert.ok(refine.includes("noiseLevel: NOISE_LEVELS.includes(a.noiseLevel) ? a.noiseLevel : 'strong'"), 'шум не strong');
  assert.ok(refine.includes('align: a.align !== false, colorBalance: a.colorBalance !== false'), 'нет r46-опций сведения/ровного цвета');
  for (const s of ['densify', 'icicles', 'glass', 'colorDenoise', 'sharpen', 'outlier', 'tone', 'alignGauge']) {
    assert.equal(refine.includes("a." + s), false, 'новая стадия в чистовой: ' + s);
    assert.equal(EXT.includes("key: '" + s + "'"), false, 'новая стадия в окне чистовой: ' + s);
  }
  // сборка/цвет второй раз не запускаются: во второй обработке нет вызовов сборки и покраски
  const fn = slice(EXT, 'async function opRefineScan(o)', 'function opAutoClean', 'opRefineScan');
  assert.equal(fn.includes('API.xbinBuildCloud('), false, 'чистовая запускает сборку заново');
  assert.equal(fn.includes('API.photoColorCloud('), false, 'чистовая запускает цвет по фото заново');
  assert.ok(fn.includes('api.refineScan({'), 'чистовая не вызывает refineScan');
});
