'use strict';
// r274: авто-обработка папки сканера своим пайплайном (r268, pipeline-auto) удалена из приложения.
// Обработка сканера — буквальный код r46, встроенный в это приложение (каталог r46-engine/):
//  • bim:xbinBuildCloud — сборка облака из сырого .xbin (40M normal + edge) и цвет по фото кадров (r46 recolor-core);
//  • bim:pickScanFolder — готовые обработанные данные (map.las/potree) открываются 1:1, папка с сырым
//    .xbin+poses отдаётся окну как needsBuild и окно запускает встроенную сборку r46 и сохранение map.las;
//  • bim:refineScan — чистовая r46 (scan-refine-core.js) с её опциями;
//  • каналов bim:autoProcessFolder/bim:cancelAutoScan и preload-обёрток авто-папки больше нет.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAIN = READ('main.js');
const PRE = READ('preload.js');
const APP = READ('renderer/app.js');
const EXT = READ('renderer/lixel-tools-ext.js');

function slice(text, from, to, label) {
  const i = text.indexOf(from);
  assert.ok(i >= 0, label + ': не найден маркер начала ' + from);
  const j = text.indexOf(to, i + from.length);
  assert.ok(j > i, label + ': не найден маркер конца ' + to);
  return text.slice(i, j);
}

test('r274: авто-папка pipeline-auto удалена из приложения целиком', () => {
  assert.equal(MAIN.includes('autoPickScanFolder'), false, 'в main.js остался autoPickScanFolder');
  assert.equal(MAIN.includes('autoScanWorkerRun'), false, 'в main.js остался worker авто-обработки');
  assert.equal(MAIN.includes("ipcMain.handle('bim:autoProcessFolder'"), false, 'остался канал bim:autoProcessFolder');
  assert.equal(MAIN.includes("ipcMain.on('bim:cancelAutoScan'"), false, 'остался канал bim:cancelAutoScan');
  assert.equal(MAIN.includes('pipeline-auto/worker.js'), false, 'main.js запускает pipeline-auto/worker.js');
  assert.equal(PRE.includes('autoProcessFolder'), false, 'preload отдаёт авто-обработку');
  assert.equal(PRE.includes('onAutoScanProgress'), false, 'preload отдаёт прогресс авто-обработки');
  assert.equal(PRE.includes('cancelAutoScan'), false, 'preload отдаёт отмену авто-обработки');
  assert.equal(APP.includes('__bimAutoProcessFolder'), false, 'в окне осталась авто-обработка папки сканера');
});

test('r274: папка с сырым .xbin+poses → needsBuild (встроенный r46), готовое облако → 1:1', () => {
  const pick = slice(MAIN, "ipcMain.handle('bim:pickScanFolder'", "ipcMain.handle('bim:dynamicClean'", 'pickScanFolder');
  assert.ok(pick.includes('needsBuild: true'), 'сырая папка не помечается как needsBuild');
  assert.ok(pick.includes('needsConvert: true'), 'пропал needsConvert (конвертация potree 1:1)');
  assert.ok(pick.includes('grantExistingDirectory(sender.id, root, { read: true })'), 'папка не открывается окну на чтение');
  assert.ok(pick.includes('grantPlannedOutput(event, mapLas)'), 'нет права записи на map.las');
  assert.ok(pick.includes("qualityLabel: '1:1 (обработанные данные)'"), 'нет подписи качества 1:1');
  assert.equal(pick.includes('externalEngineResponse'), false, 'редирект в отдельное приложение остался');
  const open = slice(MAIN, "ipcMain.handle('bim:openXbin'", "ipcMain.handle('bim:xbinSaveMapLas'", 'openXbin');
  assert.ok(open.includes('info.needsBuild = true'), 'открытие .xbin без облака не помечает папку как «нужна сборка»');
  assert.ok(open.includes('grantPlannedOutput(event, mapLas)'), 'открытие .xbin не выдаёт право записи map.las');
});

test('r274: окно — сборка .xbin встроенным r46, без авто-папки', () => {
  const folder = slice(APP, 'window.__bimOpenScanFolder = async function', 'window.__bimOpenXbin = async function', '__bimOpenScanFolder');
  assert.ok(folder.includes('r.needsBuild && r.xbinPath'), 'нет обработки needsBuild');
  assert.ok(folder.includes('window.__bimOpenXbin(r.xbinPath, { mapLas: true })'), 'needsBuild не запускает встроенную сборку .xbin');
  assert.ok(folder.includes('r.needsConvert && r.dir'), 'пропала обработка needsConvert (potree 1:1)');
  assert.equal(folder.includes('needsAuto'), false, 'в окне остался вызов авто-папки');
  const xbin = slice(APP, 'window.__bimXbinCloud = async function (p, info, lead, opts)', 'window.__bimPhotoColor = async function', '__bimXbinCloud');
  assert.ok(xbin.includes('API.xbinBuildCloud(p, jobId, density'), 'нет сборки через встроенный r46');
  assert.ok(xbin.includes("const colored = r.color === 'photo' || !!r.photo;"), 'нет проверки уже покрашенного облака');
  assert.ok(xbin.includes('API.saveMapLas(ready'), 'нет сохранения map.las для папки скана');
  assert.ok(xbin.includes('window.__bimOpenCloudPath(openPath'), 'не открывается результат');
  assert.equal(xbin.includes('r46ExternalEngine'), false);
});

test('r274: обработка сканера — только встроенный r46-engine, редиректов в отдельное приложение нет', () => {
  assert.ok(MAIN.includes("const R46_ENGINE_DIR = path.join(__dirname, 'r46-engine')"), 'нет каталога встроенного r46-engine');
  assert.ok(MAIN.includes("new Worker(r46EngineWorker('xbin-lidar-worker.js')"), 'сборка не запускается из r46-engine');
  assert.ok(MAIN.includes("new Worker(r46EngineWorker('scan-refine-worker.js')"), 'чистовая не запускается из r46-engine');
  assert.ok(MAIN.includes("r46Engine('recolor-host-preload.js')"), 'цвет по фото не из r46-engine');
  assert.ok(MAIN.includes("r46EngineRequire('xbin-project.js').inspect(abs)"), 'разбор .xbin не кодом r46');
  for (const f of ['xbin-core.js', 'xbin-project.js', 'xbin-lidar.js', 'xbin-lidar-worker.js', 'xbin-refine.js',
    'recolor-core.js', 'recolor-host-preload.js', 'recolor-host.html', 'scan-refine-core.js', 'scan-refine-worker.js',
    'scan-refine-parallel.js', 'scan-refine-tile-worker.js', 'dynamic-clean-core.js', 'pass-align-core.js',
    'color-balance-core.js', 'renderer/dynamic-voxels.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'r46-engine', f)), 'нет r46-engine/' + f);
  }
  const pkg = JSON.parse(READ('package.json'));
  assert.ok(pkg.build.files.includes('r46-engine/**'), 'r46-engine не входит в сборку');
  assert.ok(pkg.build.asarUnpack.includes('r46-engine/**'), 'r46-engine не распаковывается для worker_threads');
  assert.equal(MAIN.includes('externalEngineResponse'), false);
  assert.equal(MAIN.includes('launchExternalScanEngine'), false);
  assert.equal(MAIN.includes('bim-twin-r46'), false, 'в main.js остались упоминания отдельного r46-приложения');
});

test('r274: чистовая обработка — опции r46 (strong), новых стадий нет', () => {
  const refine = slice(MAIN, "ipcMain.handle('bim:refineScan'", "ipcMain.on('bim:cancelRefineScan'", 'refineScan');
  assert.ok(refine.includes("noiseLevel: NOISE_LEVELS.includes(a.noiseLevel) ? a.noiseLevel : 'strong'"), 'шум не strong');
  assert.ok(refine.includes('align: a.align !== false, colorBalance: a.colorBalance !== false'), 'нет сведения/ровного цвета r46');
  for (const opt of ['a.densify', 'a.icicles', 'a.glass', 'a.dynProfile', 'a.alignGauge', "a.tone", 'densifyOpt']) assert.equal(refine.includes(opt), false, 'новая опция осталась в чистовой: ' + opt);
  assert.equal(refine.includes('alignOpt:'), false, 'новая опция осталась в чистовой: alignOpt');
  assert.equal(refine.includes('colorBalanceOpt:'), false, 'новая опция осталась в чистовой: colorBalanceOpt');
  assert.ok(refine.includes("new Worker(r46EngineWorker('scan-refine-worker.js')"), 'чистовая не в r46-движке');
  assert.equal(EXT.includes("key: 'densify'"), false, 'в окне осталось уплотнение');
  assert.equal(EXT.includes("key: 'icicles'"), false, 'в окне остались «сосульки»');
  assert.equal(EXT.includes("key: 'glass'"), false, 'в окне остался «слой за стеклом»');
  assert.equal(EXT.includes("key: 'tone'"), false, 'в окне остался выбор тона');
  assert.equal(EXT.includes("key: 'alignGauge'"), false, 'в окне осталась опора сведения');
});

test('r274: «Облако из .xbin» в окне — рабочий пункт меню, а не переадресация', () => {
  const cmd = READ('renderer/ui/commands.js');
  assert.ok(cmd.includes("I('opXbinCloud', 'scan-line', 'Облако из .xbin'"), 'в меню Импорт нет пункта «Облако из .xbin»');
  assert.ok(EXT.includes('async function opXbinCloud()'));
  assert.ok(EXT.includes('api.pickXbin()'), 'пункт меню не открывает выбор .xbin');
  assert.ok(EXT.includes('return window.__bimXbinCloud(px.path)'), 'пункт меню не запускает встроенную обработку');
  assert.equal(EXT.includes('openExternalEngine'), false, 'пункт меню всё ещё открывает отдельное приложение');
});
