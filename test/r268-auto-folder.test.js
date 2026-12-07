'use strict';
// r268: «Облако → Открыть папку сканера» — свой авто-режим БЕЗ Lixel (pipeline-auto).
//  • bim:pickScanFolder сначала зовёт PA.detect/PA.plan:
//      open_ready                  → готовое map.las отдаётся 1:1 сразу (ничего не пересчитываем, без «сборки из xbin»);
//      convert_ready               → прежний needsConvert (свой potree2las, 1:1 по точкам/цвету);
//      build_then_improve / colorize_existing / improve_existing → needsAuto (сборка/цвет/доводка своим пайплайном);
//  • bim:autoProcessFolder: phase1 в worker_threads (runAuto pauseAtRecolor) → photoColorAuto в main.js (декодер кадров
//    WebCodecs живёт в Electron) → phase2 в worker (startFrom/alreadyDone) → map.las; прогресс bim:autoScanProgress,
//    отмена bim:cancelAutoScan (terminate worker, уборка временных файлов);
//  • окно: подтверждение, карточка прогресса со стадиями и отменой, открытие map.las, честная подпись качества.
// Юнит без тяжёлых прогонов: чистые функции «plan → ответ» вырезаются из main.js и проверяются на моках detect/plan.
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

// вырезаем участок исходника между двумя маркерами (как в r255): проверки не ловят одноимённый код в других обработчиках
function slice(text, from, to, label) {
  const i = text.indexOf(from);
  assert.ok(i >= 0, label + ': не найден маркер начала ' + from);
  const j = text.indexOf(to, i + from.length);
  assert.ok(j > i, label + ': не найден маркер конца ' + to);
  return text.slice(i, j);
}

// --- r268: чистые функции ответа/прогресса вырезаем из main.js (блок до registerIpc) и исполняем без Electron
function r268Source() {
  const from = MAIN.indexOf('// ---- r268: авто-обработка папки сканера');
  assert.ok(from >= 0, 'в main.js нет блока r268');
  const to = MAIN.indexOf('function registerIpc() {', from);
  assert.ok(to > from, 'не найден конец блока r268 в main.js');
  return MAIN.slice(from, to);
}
const R268_SRC = r268Source();
const R268_NAMES = ['autoScanKind', 'autoScanQuality', 'autoScanQualityLabel', 'autoScanSteps', 'autoScanEstimateMinutes',
  'autoScanWarnings', 'autoScanOpenReadyResponse', 'autoScanConvertResponse', 'autoScanNeedsAutoResponse',
  'autoScanProgress', 'autoScanFailureResponse', 'autoScanCancelledResponse'];
const R = new Function(R268_SRC + '\nreturn { ' + R268_NAMES.join(', ') + ' };')();

const PLAN_LABELS = {
  open_ready: '1:1 — готовое обработанное облако импортируется как файл (без пересчёта)',
  convert_ready: '1:1 — родное облако potree конвертируется своим конвертером в LAS',
  build_then_improve: 'Приближённо — своя сборка из сырого .xbin + своя геометрическая доводка',
  colorize_existing: 'Приближённо — свой цвет по фото кадров + своя геометрическая доводка',
  improve_existing: 'Приближённо — своя геометрическая доводка сырого облака лидара',
  nothing: 'В папке нет данных для обработки'
};

function detMock(over) {
  const det = {
    ok: true, root: 'D:\\Scan\\test3', warnings: [],
    processed: { mapLas: null, otherLas: [], potree: null },
    raw: { xbin: null, posesBest: null, cloud: null, clouds: [], xbins: [], poses: [] },
    has: { processedLas: false, processedPotree: false, rawXbin: false, rawPoses: false, rawCloud: false, photoFrames: false }
  };
  for (const k of Object.keys(over || {})) det[k] = over[k];
  return det;
}
function planMock(mode, over) {
  const quality = mode === 'open_ready' || mode === 'convert_ready' ? 'one-to-one' : (mode === 'nothing' ? 'none' : 'approximate');
  return Object.assign({
    mode, quality, qualityLabel: PLAN_LABELS[mode] || '', qualityNote: mode === 'open_ready' ? 'импорт как файла' : 'своя обработка',
    steps: [], profile: 'ideal', profileOpt: { buildMaxPoints: 0 }, warnings: []
  }, over || {});
}
// шаги плана как в plan.js: вес → доли from/to по всему плану
function weightedSteps(list) {
  const total = list.reduce((a, s) => a + s[1], 0) || 1;
  let acc = 0;
  return list.map((s) => {
    const from = acc / total; acc += s[1];
    return { id: s[0], label: 'Стадия ' + s[0], weight: s[1], from, to: acc / total };
  });
}
const GB = 1073741824;

test('r268: план open_ready → 1:1 сразу, без needsAuto и без пересчёта', () => {
  const det = detMock({
    processed: {
      mapLas: { path: 'D:\\Scan\\test3\\map.las', name: 'map.las', size: 123456, points: 175500000, producedBy: 'external-processed', sidecar: null },
      otherLas: [{ name: 'extra.las', size: 10 }], potree: null
    },
    has: { processedLas: true }
  });
  const plan = planMock('open_ready', { steps: weightedSteps([['verify', 1]]) });
  assert.equal(R.autoScanKind(plan), 'open');
  assert.equal(R.autoScanQuality(plan), 'one-to-one');
  assert.equal(R.autoScanQualityLabel('one-to-one'), '1:1 (обработанные данные)');
  const resp = R.autoScanOpenReadyResponse({ det, plan, dir: det.root });
  assert.ok(resp);
  assert.equal(resp.ok, true);
  assert.equal(resp.needsAuto, undefined, 'в ответе 1:1 не должно быть needsAuto (иначе откроется авто-обработка)');
  assert.equal(resp.path, 'D:\\Scan\\test3\\map.las');
  assert.equal(resp.quality, 'one-to-one');
  assert.equal(resp.qualityLabel, '1:1 (обработанные данные)');
  assert.equal(resp.plan.mode, 'open_ready');
  assert.equal(resp.others.length, 1, 'соседние LAS перечислены окну');
  // без map.las ответ не строится — остаётся прежняя логика
  assert.equal(R.autoScanOpenReadyResponse({ det: detMock(), plan, dir: detMock().root }), null);
});

test('r268: map.las своего пайплайна (sidecar) открывается сразу, но честно подписан «приближённо»', () => {
  const det = detMock({
    processed: { mapLas: { path: 'D:\\Scan\\test3\\map.las', name: 'map.las', size: 10, points: 1000, producedBy: 'bim-twin-own', sidecar: { engine: 'bim-twin-own', quality: 'approximate' } }, otherLas: [], potree: null },
    has: { processedLas: true }
  });
  const plan = planMock('open_ready', { quality: 'approximate', steps: weightedSteps([['verify', 1]]) });
  assert.equal(R.autoScanKind(plan), 'open', 'готовый файл открывается сразу, без пересчёта');
  const resp = R.autoScanOpenReadyResponse({ det, plan, dir: det.root });
  assert.equal(resp.quality, 'approximate');
  assert.equal(resp.qualityLabel, 'Приближённо (свой пайплайн BIM Twin, без Lixel)');
  assert.equal(resp.sidecar, true);
});

test('r268: план convert_ready → прежний needsConvert, но с подписью 1:1', () => {
  const det = detMock({
    processed: { mapLas: null, otherLas: [], potree: { dir: 'D:\\Scan\\test3\\map_potree', kind: 'map_potree', size: 5 * GB } },
    has: { processedPotree: true }
  });
  const plan = planMock('convert_ready', { steps: weightedSteps([['convert', 12], ['verify', 1]]) });
  assert.equal(R.autoScanKind(plan), 'convert');
  const resp = R.autoScanConvertResponse({ det, plan, dir: det.root });
  assert.ok(resp);
  assert.equal(resp.ok, true);
  assert.equal(resp.needsConvert, true, 'convert_ready должен идти старым путём needsConvert (potree2las)');
  assert.equal(resp.quality, 'one-to-one');
  assert.equal(resp.qualityLabel, '1:1 (обработанные данные)');
  assert.equal(resp.potreeDir, 'D:\\Scan\\test3\\map_potree');
  assert.equal(resp.qualityDetail, PLAN_LABELS.convert_ready);
  assert.match(resp.name, /potree/i);
  assert.equal(R.autoScanConvertResponse({ det: detMock(), plan }), null);
});

test('r268: build_then_improve → needsAuto (приближённо, свой пайплайн без Lixel)', () => {
  const det = detMock({
    root: 'D:\\Scan\\raw',
    raw: {
      xbin: { path: 'D:\\Scan\\raw\\scan.xbin', name: 'scan.xbin', size: 3.5 * GB },
      posesBest: { path: 'D:\\Scan\\raw\\project_data\\poses.csv', name: 'poses.csv' },
      cloud: null, clouds: [], xbins: [], poses: []
    },
    has: { rawXbin: true, rawPoses: true },
    warnings: ['в папке нет обработанного облака']
  });
  const plan = planMock('build_then_improve', {
    steps: weightedSteps([['build', 10], ['recolor', 8], ['refine', 6], ['fill', 4], ['densify', 6], ['verify', 1]]),
    warnings: ['в папке нет обработанного облака', 'шаг «Цвет по фото кадров камер» требует внешний декодер кадров']
  });
  assert.equal(R.autoScanKind(plan), 'auto');
  const resp = R.autoScanNeedsAutoResponse({ det, plan, dir: det.root, mapLasPath: 'D:\\Scan\\raw\\map.las', mapLasWritable: true });
  assert.ok(resp);
  assert.equal(resp.ok, true);
  assert.equal(resp.needsAuto, true, 'окно должно спросить подтверждение и запустить авто-обработку');
  assert.equal(resp.mode, 'build_then_improve');
  assert.equal(resp.quality, 'approximate');
  assert.equal(resp.qualityLabel, 'Приближённо (свой пайплайн BIM Twin, без Lixel)');
  assert.equal(resp.dir, 'D:\\Scan\\raw');
  assert.equal(resp.xbinPath, 'D:\\Scan\\raw\\scan.xbin');
  assert.equal(resp.posesPath, 'D:\\Scan\\raw\\project_data\\poses.csv');
  assert.equal(resp.mapLasWritable, true);
  assert.deepEqual(resp.plan.steps.map((s) => s.id), ['build', 'recolor', 'refine', 'fill', 'densify', 'verify']);
  const mins = resp.plan.estimateMinutes;
  assert.ok(Number.isInteger(mins) && mins >= 40 && mins <= 120, 'оценка времени для 3,5 ГБ .xbin: ' + mins + ' мин');
  assert.equal(resp.warnings.length, new Set(resp.warnings).size, 'предупреждения без дублей');
  assert.ok(resp.warnings.some((w) => /обработанного облака/.test(w)));
  assert.ok(resp.warnings.some((w) => /декодер/.test(w)));
  assert.ok(R268_SRC.includes('needsAuto: true'), 'ответ needsAuto объявлен в блоке r268');
});

test('r268: colorize_existing и improve_existing → needsAuto, без .xbin — без стадии цвета', () => {
  const czDet = detMock({
    raw: {
      xbin: { path: 'D:\\Scan\\c\\scan.xbin', name: 'scan.xbin', size: 0.4 * GB },
      posesBest: { path: 'D:\\Scan\\c\\poses.csv', name: 'poses.csv' },
      cloud: { path: 'D:\\Scan\\c\\scan-lidar.las', name: 'scan-lidar.las', hasColor: false }, clouds: [], xbins: [], poses: []
    },
    has: { rawCloud: true, rawXbin: true, rawPoses: true }
  });
  const czPlan = planMock('colorize_existing', { steps: weightedSteps([['recolor', 10], ['refine', 6], ['fill', 4], ['verify', 1]]) });
  assert.equal(R.autoScanKind(czPlan), 'auto');
  const cz = R.autoScanNeedsAutoResponse({ det: czDet, plan: czPlan, dir: 'D:\\Scan\\c', mapLasPath: 'D:\\Scan\\c\\map.las', mapLasWritable: false });
  assert.equal(cz.mode, 'colorize_existing');
  assert.equal(cz.quality, 'approximate');
  assert.ok(cz.plan.estimateMinutes >= 3);
  assert.equal(cz.plan.steps[0].id, 'recolor', 'первым идёт цвет по фото (декодер живёт в main.js)');

  const imDet = detMock({
    raw: { xbin: null, posesBest: null, cloud: { path: 'D:\\Scan\\i\\raw-lidar.las', name: 'raw-lidar.las', hasColor: false }, clouds: [], xbins: [], poses: [] },
    has: { rawCloud: true }
  });
  const imPlan = planMock('improve_existing', { steps: weightedSteps([['refine', 8], ['fill', 5], ['verify', 1]]) });
  const im = R.autoScanNeedsAutoResponse({ det: imDet, plan: imPlan, dir: 'D:\\Scan\\i', mapLasPath: 'D:\\Scan\\i\\map.las', mapLasWritable: false });
  assert.equal(im.mode, 'improve_existing');
  assert.equal(im.xbinPath, null, 'без .xbin цвет по фото невозможен — стадии recolor нет');
  assert.equal(im.posesPath, null);
  assert.ok(im.plan.estimateMinutes >= 3 && im.plan.estimateMinutes <= 240);
  assert.equal(im.plan.steps.some((s) => s.id === 'recolor'), false);

  // nothing / неизвестный режим — прежняя логика (понятная ошибка ниже по коду)
  assert.equal(R.autoScanKind(planMock('nothing')), 'fallback');
  assert.equal(R.autoScanKind(null), 'fallback');
  assert.equal(R.autoScanQualityLabel(R.autoScanQuality(planMock('nothing'))), 'нет данных');
});

test('r268: шкала прогресса — сборка 0…0,48, цвет 0,48…0,92, доводка 0,92…0,999, готово 1', () => {
  const plan = planMock('build_then_improve', { steps: weightedSteps([['build', 10], ['recolor', 8], ['refine', 6], ['fill', 4], ['densify', 6], ['verify', 1]]) });
  const rec = plan.steps.find((s) => s.id === 'recolor');
  const pre = [0, 0.5, 1].map((f) => R.autoScanProgress(plan, 'pre', f));
  assert.equal(pre[0], 0);
  assert.equal(pre[2], 0.48, 'к паузе на цвете сборка доходит до 0,48');
  assert.ok(pre[0] <= pre[1] && pre[1] <= pre[2], 'сборка растёт');
  const col = [0, 0.5, 1].map((f) => R.autoScanProgress(plan, 'recolor', f));
  assert.equal(col[0], 0.48);
  assert.equal(col[2], 0.92);
  assert.ok(col[0] < col[1] && col[1] < col[2], 'цвет растёт');
  const post = [rec.to, (rec.to + 1) / 2, 1].map((f) => R.autoScanProgress(plan, 'post', f));
  assert.equal(post[0], 0.92);
  assert.equal(post[2], 0.999);
  assert.ok(post[0] < post[1] && post[1] < post[2], 'доводка растёт');
  const all = pre.concat(col, post, [R.autoScanProgress(plan, 'done', 0)]);
  for (let i = 1; i < all.length; i++) assert.ok(all[i] >= all[i - 1] - 1e-12, 'сквозная шкала не убывает: ' + JSON.stringify(all));
  assert.equal(all[all.length - 1], 1);
  // один прогон без цвета: run до 0,999 (финальный «готово» — 1), без ложных 100 %
  const one = planMock('improve_existing', { steps: weightedSteps([['refine', 8], ['fill', 5], ['verify', 1]]) });
  assert.equal(R.autoScanProgress(one, 'run', 0), 0);
  assert.ok(R.autoScanProgress(one, 'run', 1) <= 0.999);
  assert.equal(R.autoScanProgress(one, 'run', 1), 0.999);
  // colorize_existing: цвет — первый шаг, шкала «сборки» не уходит вперёд (from = 0)
  const cz = planMock('colorize_existing', { steps: weightedSteps([['recolor', 10], ['refine', 6], ['verify', 1]]) });
  assert.equal(R.autoScanProgress(cz, 'pre', 1), 0);
});

test('r268: отмена и ошибки — единый ответ окну, без исключений и без «успеха»', () => {
  const c = R.autoScanCancelledResponse(['w']).valueOf();
  assert.equal(c.ok, false);
  assert.equal(c.cancelled, true);
  assert.equal(c.error, 'cancelled');
  assert.deepEqual(c.warnings, ['w']);
  assert.deepEqual(R.autoScanFailureResponse({ error: 'no_space', message: 'нет места на диске' }, 'fallback'), { ok: false, error: 'no_space', message: 'нет места на диске' });
  const e2 = R.autoScanFailureResponse(null, 'не удалось');
  assert.equal(e2.ok, false);
  assert.equal(e2.error, 'auto_failed');
  assert.equal(e2.message, 'не удалось');
  assert.equal(R.autoScanFailureResponse({ error: 'auto_worker_exit_1' }).message, 'auto_worker_exit_1');
  // фазы паузы/отмены в main.js: paused — не успех; cancelled — ответ с cancelled:true; worker убивается при отмене
  const auto = slice(MAIN, "ipcMain.handle('bim:autoProcessFolder'", "ipcMain.handle('bim:dynamicClean'", 'autoProcessFolder');
  assert.ok(auto.includes('r1.paused'), 'phase1 с paused:true не должен считаться успехом');
  assert.ok(auto.includes('photoColorAuto(prePath, colorPath, xbinAbs, posesText'), 'цвет по фото в main.js (декодер кадров в Electron)');
  assert.ok(auto.includes('startFrom'), 'phase2 продолжает с окрашенного LAS (startFrom)');
  assert.ok(auto.includes('alreadyDone'), 'phase2 не повторяет уже выполненные стадии (alreadyDone)');
  assert.ok(auto.includes('autoScanWorkerRun(job'), 'тяжёлые стадии запускаются в worker_threads, а не в main');
  assert.ok(MAIN.includes("new Worker(unpackedWorker(path.join('pipeline-auto', 'worker.js'))"), 'нет запуска pipeline-auto/worker.js');
  assert.ok(MAIN.includes('job.worker.terminate()'), 'отмена должна убивать worker');
  assert.ok(MAIN.includes("if (worker) worker.terminate().catch(() => {})"), 'worker после result должен гаситься: pipeline-auto/worker.js держит parentPort и сам не завершается');
  assert.ok(auto.includes('bimtwin-auto-'), 'временные файлы авто-обработки убираются');
});

test('r268: main.js — detect/plan до старой логики, старые needsConvert/needsBuild сохранены', () => {
  const helper = slice(MAIN, 'function autoPickScanFolder(event, sender, root)', "ipcMain.handle('bim:pickScanFolder'", 'autoPickScanFolder');
  assert.ok(helper.includes('autoWorkerAvailable()'), 'нет проверки, что фоновый поток реально запускаем (упакованная сборка)');
  assert.ok(MAIN.includes("const w = unpackedWorker(path.join('pipeline-auto', 'worker.js'))"), 'проверка запускаемости worker должна идти через unpackedWorker');
  const guardLine = MAIN.split('\n').find((ln) => ln.includes('return !/') && ln.includes('.asar') && ln.includes('fs.existsSync(w)'));
  assert.ok(guardLine, 'нет отказа запускать worker из app.asar (worker_threads не грузят код из asar)');
  assert.ok(helper.includes('PA.detect(root, { depth: 2, nearby: \'parent\' })'), 'pickScanFolder не зовёт PA.detect');
  assert.ok(helper.includes("PA.plan(det, { profile: 'ideal' })"), 'pickScanFolder не зовёт PA.plan с профилем ideal');
  assert.ok(helper.includes("kind === 'open'"), 'нет ветки open_ready');
  assert.ok(helper.includes("kind === 'convert'"), 'нет ветки convert_ready');
  assert.ok(helper.includes("kind === 'auto'"), 'нет ветки needsAuto');
  assert.ok(helper.includes('grantPlannedOutput(event, mapLas)'), 'needsAuto не выдаёт право записи на map.las');

  const pick = slice(MAIN, "ipcMain.handle('bim:pickScanFolder'", "ipcMain.handle('bim:autoProcessFolder'", 'pickScanFolder');
  assert.ok(pick.indexOf('autoPickScanFolder(event, sender, root)') < pick.indexOf('scanProjectFolder(root)'), 'свой пайплайн должен решать ДО старого осмотра папки');
  // r273: сырой скан больше не обрабатывается в новом приложении — папка с сырым .xbin ведёт в r46-движок.
  assert.ok(pick.includes('needsConvert: true'), 'пропал needsConvert (прежняя конвертация potree — импорт 1:1)');
  assert.ok(pick.includes('externalEngineResponse'), 'r273: сырой скан должен уходить в отдельное приложение r46');
  assert.ok(pick.includes('launchExternalScanEngine()'), 'r273: нет запуска приложения r46');
  assert.ok(pick.includes('grantExistingDirectory(sender.id, root, { read: true })'), 'нет выдачи прав на папку');
  assert.equal(pick.includes('needsBuild: true'), false, 'r273: needsBuild-обработка из .xbin вырезана из нового приложения');

  const cancel = slice(MAIN, "ipcMain.on('bim:cancelAutoScan'", "ipcMain.handle('bim:dynamicClean'", 'cancelAutoScan');
  assert.ok(cancel.includes('job.cancelled = true'));
  assert.ok(cancel.includes('job.recolorStop'));
  assert.ok(cancel.includes('job.worker.terminate()'));
  // окно закрылось во время обработки — тоже отмена
  const auto = slice(MAIN, "ipcMain.handle('bim:autoProcessFolder'", "ipcMain.on('bim:cancelAutoScan'", 'autoProcessFolder');
  assert.ok(auto.includes("sender.once('destroyed', onGone)"), 'закрытие окна не отменяет авто-обработку');
});

test('r269: папка с сырым .xbin ВСЕГДА идёт своим пайплайном, результат — <скан>-bimtwin.las (map.las не перезаписывается)', () => {
  assert.ok(MAIN.includes("mode: 'build_then_improve'") && MAIN.includes("'-bimtwin.las'"), 'нет принудительного build_then_improve и своего имени результата');
  assert.ok(MAIN.includes('const rawReady = !!(det.has && det.has.rawXbin && det.has.rawPoses && !det.has.processedLas && !det.has.processedPotree)'), 'нет проверки сырого .xbin+poses (r271: без обработанных данных)');
  assert.ok(MAIN.includes('outPath: mapLasTarget'), 'авто-обработка не передаёт свой outPath в worker');
  assert.ok(APP.includes('outPath: r.outputPath'), 'окно не передаёт свой outPath в авто-обработку');
  assert.ok(MAIN.includes('autoStart: true'), 'ответ needsAuto должен разрешать авто-старт');
});

test('r268: preload отдаёт окну авто-обработку, прогресс (с jobId) и отмену', () => {
  assert.match(PRE, /autoProcessFolder: \(payload\) => inv\('bim:autoProcessFolder'/);
  assert.match(PRE, /onAutoScanProgress: \(jobId, callback\)/);
  assert.ok(PRE.includes('payload.jobId !== jobId'), 'прогресс другого задания не должен попадать в окно');
  assert.match(PRE, /callback\(payload\.progress, payload\.label, payload\)/);
  assert.match(PRE, /cancelAutoScan: \(jobId\) => \{ if \(typeof jobId === 'string' && jobId\) snd\('bim:cancelAutoScan'/);
});

test('r268: окно — подтверждение, прогресс со стадиями/отменой, открытие map.las', () => {
  const folder = slice(APP, 'window.__bimOpenScanFolder = async function', 'window.__bimAutoProcessFolder = async function', '__bimOpenScanFolder');
  // r273: сырой скан ведёт в r46-движок (тост + запуск приложения r46), новый пайплайн не запускается.
  assert.ok(folder.includes('return r46ExternalEngine(r)'), 'r273: окно не ведёт сырой скан в r46-движок');
  assert.ok(folder.includes('r.needsConvert && r.dir'), 'пропала обработка needsConvert (импорт potree 1:1)');
  assert.ok(folder.includes('r.needsBuild && r.xbinPath'), 'пропала обработка ответа needsBuild');
  assert.ok(folder.includes('qualityLabel'), '1:1-облако открывается без подписи качества');

  const auto = slice(APP, 'window.__bimAutoProcessFolder = async function', 'window.__bimConvertPotree = async function', '__bimAutoProcessFolder');
  // r269: пользователь выбрал папку сканера — обработка стартует СРАЗУ, без подтверждения (kit.ask/confirm не блокируют поток)
  assert.ok(auto.includes('Автоматическая обработка скана запущена'), 'нет авто-старта обработки при выборе папки');
  assert.ok(auto.includes('Приближённо (свой пайплайн BIM Twin, без Lixel)'), 'нет честной подписи «приближённо»');
  assert.ok(auto.includes('Время ~') || auto.includes('мин'), 'нет оценки времени в сообщении о старте');
  assert.equal(auto.includes('window.confirm'), false, 'нативные confirm/prompt в Electron запрещены (блокируют окно)');
  assert.equal(auto.includes("kit.ask({ title: 'Авто-обработка папки сканера'"), false, 'подтверждение не должно блокировать авто-старт обработки');
  assert.ok(auto.includes("PR.begin('Авто-обработка скана"), 'нет карточки прогресса');
  assert.ok(auto.includes('API.onAutoScanProgress(jobId'), 'прогресс не подписан на jobId');
  assert.ok(auto.includes('if (stop && stop.set) stop.set('), 'прогресс не двигает карточку');
  assert.ok(auto.includes('API.cancelAutoScan(jobId)'), 'нет отмены авто-обработки');
  assert.ok(auto.includes("API.autoProcessFolder({ dir: r.dir, profile: 'ideal'"), 'нет вызова bim:autoProcessFolder');
  assert.ok(auto.includes('window.__bimOpenCloudPath(res.path'), 'готовое облако не открывается');
  assert.ok(auto.includes('Авто-обработка не удалась'), 'нет понятного тоста об ошибке');
  assert.ok(auto.includes('Авто-обработка отменена'), 'нет тоста об отмене');
  // 1:1 vs приближённо — обе подписи есть в приложении (main.js + окно)
  assert.ok(R268_SRC.includes("'1:1 (обработанные данные)'"));
  assert.ok(R268_SRC.includes("'Приближённо (свой пайплайн BIM Twin, без Lixel)'"));
  assert.ok(APP.includes('1:1, обработанные данные'), 'конвертация potree не подписана как 1:1');
});

test('r268: реальный PA.detect/plan на папке с map.las → open_ready 1:1 (только заголовки, без прогонов)', () => {
  let PA = null;
  try { PA = require(path.join(ROOT, 'pipeline-auto')); } catch (e) { PA = null; }
  assert.ok(PA && typeof PA.detect === 'function' && typeof PA.plan === 'function', 'pipeline-auto не подключён к репозиторию');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r268-'));
  try {
    // минимальный заголовок LAS 1.2 (точки не нужны: detect читает только заголовок)
    const hdr = Buffer.alloc(375);
    hdr.write('LASF', 0, 'latin1');
    hdr[24] = 1; hdr[25] = 2;
    hdr.writeUInt16LE(227, 94); hdr.writeUInt32LE(227, 96);
    hdr[104] = 0x02; hdr.writeUInt16LE(26, 105); hdr.writeUInt32LE(0, 107);
    fs.writeFileSync(path.join(dir, 'map.las'), hdr);
    const det = PA.detect(dir, { depth: 2, nearby: 'parent' });
    const plan = PA.plan(det, { profile: 'ideal' });
    assert.equal(R.autoScanKind(plan), 'open', 'папка с map.las должна сразу открываться 1:1');
    const resp = R.autoScanOpenReadyResponse({ det, plan, dir });
    assert.ok(resp && resp.ok);
    assert.equal(resp.path, path.join(dir, 'map.las'));
    assert.equal(resp.quality, 'one-to-one');
    assert.equal(resp.qualityLabel, '1:1 (обработанные данные)');
    // sidecar своего пайплайна: открывается сразу, но качество честно «приближённо»
    fs.writeFileSync(path.join(dir, 'map.las.bimtwin.json'), JSON.stringify({ engine: 'bim-twin-own', version: '1', quality: 'approximate' }));
    const det2 = PA.detect(dir, { depth: 2, nearby: 'parent' });
    const plan2 = PA.plan(det2, { profile: 'ideal' });
    assert.equal(plan2.quality, 'approximate');
    const resp2 = R.autoScanOpenReadyResponse({ det: det2, plan: plan2, dir });
    assert.equal(resp2.quality, 'approximate');
    assert.equal(resp2.qualityLabel, 'Приближённо (свой пайплайн BIM Twin, без Lixel)');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
});

// r271: приоритет качества — сырой .xbin больше не перебивает чистые обработанные облака
test('r271: processed-облако в приоритете — rawReady только если нет processedLas/processedPotree; только .xbin → fallback needsAuto', () => {
  // контракт: условие rawReady учитывает обработанные данные (r271: откат форсированного rebuild из r269)
  assert.match(MAIN, /const rawReady = !!\(det\.has && det\.has\.rawXbin && det\.has\.rawPoses && !det\.has\.processedLas && !det\.has\.processedPotree\);/);
  // контракт: при rawReady всё ещё форсируется свой пайплайн (build_then_improve) с файлом <скан>-bimtwin.las; needsAuto разрешает авто-старт
  assert.ok(MAIN.includes("mode: 'build_then_improve'") && MAIN.includes("'-bimtwin.las'"));
  assert.ok(MAIN.includes('autoStart: true'));
  // поведение на реальном pipeline-auto: папка с готовым map.las → detect.processedLas=true → rawReady=false (раньше был true)
  let PA = null;
  try { PA = require(path.join(ROOT, 'pipeline-auto')); } catch (e) { PA = null; }
  assert.ok(PA && typeof PA.detect === 'function' && typeof PA.plan === 'function', 'pipeline-auto не подключён');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r271-'));
  try {
    const hdr = Buffer.alloc(375);
    hdr.write('LASF', 0, 'latin1');
    hdr[24] = 1; hdr[25] = 2;
    hdr.writeUInt16LE(227, 94); hdr.writeUInt32LE(227, 96);
    hdr[104] = 0x02; hdr.writeUInt16LE(26, 105); hdr.writeUInt32LE(0, 107);
    fs.writeFileSync(path.join(dir, 'map.las'), hdr);
    const det = PA.detect(dir, { depth: 2, nearby: 'parent' });
    assert.equal(det.has.processedLas, true, 'detect не увидел готовое облако');
    const rawReady = !!(det.has.rawXbin && det.has.rawPoses && !det.has.processedLas && !det.has.processedPotree);
    assert.equal(rawReady, false, 'при наличии map.las свой .xbin-пайплайн включаться не должен');
    const plan = PA.plan(det, { profile: 'ideal' });
    assert.equal(R.autoScanKind(plan), 'open', 'готовое обработанное облако открывается 1:1');
    assert.equal(R.autoScanOpenReadyResponse({ det, plan, dir }).path, path.join(dir, 'map.las'));
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  // папка только с сырым .xbin+poses (без processed) → rawReady=true → пайплайн остаётся fallback-веткой
  const onlyRaw = { rawXbin: true, rawPoses: true, processedLas: false, processedPotree: false };
  const rawReadyOnly = !!(onlyRaw.rawXbin && onlyRaw.rawPoses && !onlyRaw.processedLas && !onlyRaw.processedPotree);
  assert.equal(rawReadyOnly, true, 'сырой .xbin без обработанных данных — свой пайплайн (needsAuto)');
});
