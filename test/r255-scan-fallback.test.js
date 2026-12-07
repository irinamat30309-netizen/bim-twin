'use strict';
// r255: папка сканера БЕЗ map.las и БЕЗ map_potree (только .xbin + project_data/poses.csv) обрабатывается «как надо»:
// окно собирает облако из сырого лидара, автоматически красит его по фото кадров сканера (новые лимиты r254),
// сохраняет рядом с .xbin как map.las и открывает его; при неудаче открывается собранное облако, как раньше.
// Запись в папку скана разрешена только на конкретный map.las (право выдаётся при открытии папки/.xbin).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAIN = READ('main.js');
const PRE = READ('preload.js');
const APP = READ('renderer/app.js');
const { PathGrantRegistry } = require(path.join(ROOT, 'security', 'file-access.js'));

// вырезаем участок исходника между двумя маркерами: так проверки не ловят одноимённый код в других обработчиках
function slice(text, from, to, label) {
  const i = text.indexOf(from);
  assert.ok(i >= 0, label + ': не найден маркер начала ' + from);
  const j = text.indexOf(to, i + from.length);
  assert.ok(j > i, label + ': не найден маркер конца ' + to);
  return text.slice(i, j);
}

test('r255: папка сканера без облака — needsBuild, права на чтение и на map.las', () => {
  const pick = slice(MAIN, "ipcMain.handle('bim:pickScanFolder'", "ipcMain.handle('bim:dynamicClean'", 'pickScanFolder');
  // r274: сырая папка (.xbin+poses) отдаётся окну как needsBuild — сборку+фотоцвет выполняет встроенный r46-engine.
  assert.equal(pick.includes('externalEngineResponse'), false, 'r274: редиректов в отдельное r46-приложение нет');
  assert.ok(pick.includes('needsBuild: true'), 'r274: needsBuild-сборка встроенным r46 не помечена в ответе окну');
  assert.ok(pick.includes('grantExistingDirectory(sender.id, root, { read: true })'), 'папка сканера не открывается окну на чтение');
  assert.ok(pick.includes('xbinPath'), 'окну не передаётся .xbin для сборки');
  assert.ok(pick.includes('poses[0].path'), 'траектория poses.csv не передаётся окну');
  assert.ok(pick.includes('grantPlannedOutput(event, mapLas)'), 'окну не выдаётся право записи map.las');
  // r254-ветка конвертации map_potree остаётся приоритетной и не сломана
  assert.ok(pick.includes('needsConvert: true'), 'пропала авто-конвертация родного облака Lixel (potree)');

  const open = slice(MAIN, "ipcMain.handle('bim:openXbin'", "ipcMain.handle('bim:xbinSaveMapLas'", 'openXbin');
  assert.ok(open.includes('info.needsBuild = true'), 'открытие .xbin без облака не помечает папку как «нужна сборка»');
  assert.ok(open.includes('info.mapLasPath'), 'окно не получает будущий путь map.las');
  assert.ok(open.includes('grantPlannedOutput(event, mapLas)'), 'открытие .xbin не выдаёт право записи на map.las');
  assert.ok(open.includes('grantExistingDirectory(sender.id, root, { read: true })'), 'папка скана не открывается на чтение');
});

test('r255: собранное облако сохраняется рядом с .xbin как map.las — только при праве записи', () => {
  const save = slice(MAIN, "ipcMain.handle('bim:xbinSaveMapLas'", "ipcMain.handle('bim:photoColorCloud'", 'saveMapLas');
  assert.ok(save.includes("path.join(dir, 'map.las')"), 'map.las не кладётся рядом с .xbin');
  assert.ok(save.includes('resolveAuthorizedOutput(event, out)'), 'перед записью map.las не проверяется право записи');
  assert.ok(save.includes("error: 'no_write'"), 'нет отказа, когда папка скана только для чтения');
  assert.ok(save.includes("String(a.xbinPath || ''), new Set(['.xbin'])"), 'папка скана берётся не из .xbin, выбранного пользователем');
  assert.ok(save.includes('fs.renameSync(tmp, approved)'), 'map.las пишется не атомарно (.part + rename)');
  assert.ok(save.includes('cached: true'), 'существующий map.las не используется повторно');
  assert.ok(PRE.includes("saveMapLas: (p, opts) => inv('bim:xbinSaveMapLas'"), 'preload не отдаёт окну saveMapLas');
  assert.ok(PRE.includes('xbinPath: opts && opts.xbinPath'), 'preload не передаёт .xbin для проверки папки');
});

test('r255: .xbin-поток автоматически красит по фото и открывает map.las, при неудаче — собранное облако', () => {
  const cloud = slice(APP, 'window.__bimXbinCloud = async function (p, info, lead, opts)', 'window.__bimPhotoColor = async function (p, optsIn)', '__bimXbinCloud');
  const iBuild = cloud.indexOf('API.xbinBuildCloud(p, jobId, density');
  const iColor = cloud.indexOf('__bimAutoPhotoColor(r.path, p)');
  const iSave = cloud.indexOf('API.saveMapLas(ready');
  const iOpen = cloud.indexOf('window.__bimOpenCloudPath(openPath');
  const iFallback = cloud.indexOf('window.__bimOpenCloudPath(r.path');
  assert.ok(iBuild > 0, 'в .xbin-потоке нет сборки облака из сырого лидара');
  assert.ok(iColor > iBuild, 'нет автоматической покраски собранного облака по фото кадров');
  assert.ok(iSave > iColor, 'map.las не сохраняется после покраски по фото');
  assert.ok(iOpen > iSave, 'открывается не map.las, а что-то другое');
  assert.ok(iFallback > iOpen, 'при неудаче не открывается собранное облако (нет отката)');
  assert.ok(cloud.includes("const colored = r.color === 'photo' || !!r.photo;"), 'покраска запускается и по уже покрашенному облаку (лишний долгий проход)');
  assert.ok(cloud.includes('if (!colored && x.photoReady)'), 'покраска не привязана к кадрам камер .xbin');
  assert.ok(cloud.includes('if (opts && opts.mapLas)'), 'сохранение map.las не привязано к папке без готового облака');
  assert.ok(cloud.includes('opened !== true && openPath !== r.path'), 'нет отката на собранное облако, если map.las не открылся');
});

test('r255: авто-покраска идёт с прогрессом и отменой через существующий мост', () => {
  const helper = slice(APP, 'async function __bimAutoPhotoColor(lasPath, xbinPath)', 'window.__bimXbinCloud = async function', '__bimAutoPhotoColor');
  assert.ok(helper.includes('API.photoColorCloud(lasPath'), 'авто-покраска не вызывает «Цвет по фото камер» (API.photoColorCloud)');
  assert.ok(helper.includes('API.onPhotoColorProgress(jobId'), 'авто-покраска без прогресса');
  assert.ok(helper.includes('API.cancelPhotoColor(jobId)'), 'авто-покраску нельзя отменить');
  assert.ok(helper.includes('if (r && r.ok && r.path)'), 'результат покраски не возвращается в поток сохранения');
});

test('r255: открытие папки сканера обрабатывает needsBuild — сборка, покраска, map.las', () => {
  const folder = slice(APP, 'window.__bimOpenScanFolder = async function', 'window.__bimOpenXbin = async function', '__bimOpenScanFolder');
  // r274: needsBuild от сырой папки запускает встроенную сборку r46 (build 40M + фотоцвет) и сохранение map.las.
  assert.ok(folder.includes('r.needsBuild && r.xbinPath'), 'needsBuild не обрабатывается');
  assert.ok(folder.includes('window.__bimOpenXbin(r.xbinPath, { mapLas: true })'), 'r274: needsBuild не запускает встроенную сборку из .xbin');
  assert.equal(folder.includes('r46ExternalEngine'), false, 'r274: редиректов в отдельное r46-приложение нет');
  assert.ok(folder.includes('r.needsConvert && r.dir'), 'пропала обработка конвертации родного облака Lixel (potree)');
  const open = slice(APP, 'window.__bimOpenXbin = async function', 'window.__bimXbinCloud = async function', '__bimOpenXbin');
  assert.ok(open.includes('const mapLas = !!(optsIn && optsIn.mapLas) || (!r.cloud && !hasPotree);'), 'флаг mapLas не выводится из «нет облака и нет potree»');
  assert.ok(open.includes('const hasPotree = !!(r.potree && r.potree.root);'), 'нет различения map_potree');
  assert.ok((open.match(/\{ silent: true, mapLas \}/g) || []).length >= 1, 'r274: сборка из .xbin должна идти встроенным r46');
});

test('r255: право записи в папку скана — только на конкретный map.las', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r255-grant-'));
  try {
    const target = path.join(dir, 'map.las');
    const reg = new PathGrantRegistry({ fs });
    reg.grantExistingDirectory(1, dir, { read: true });   // папка выдана окну только на чтение
    assert.equal(reg.resolvePlannedFile(1, target), null, 'папка, выданная на чтение, дала право записи');
    const planned = reg.grantPlannedFile(1, target, { read: true, write: true });
    assert.ok(planned, 'право на map.las не выдаётся');
    assert.equal(reg.resolvePlannedFile(1, target), planned, 'map.las нельзя записать после выдачи права');
    assert.equal(reg.resolvePlannedFile(1, path.join(dir, 'other.las')), null, 'право на map.las открыло запись других файлов');
    fs.writeFileSync(target, Buffer.alloc(4096, 7));
    assert.ok(reg.resolveExistingFile(1, target), 'сохранённый map.las не доступен окну на чтение');
    assert.ok(reg.resolveExistingFile(1, target, { write: true }), 'сохранённый map.las не доступен окну на запись (чистовая обработка)');
    assert.equal(reg.resolveExistingFile(1, path.join(dir, 'other.las'), { write: true }), null, 'запись в соседний файл папки скана разрешена');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
});
