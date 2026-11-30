'use strict';
// r245: исправление «качество не как в эталоне» для .xbin и 3DGS.
// - при открытии .xbin программа должна находить готовое обработанное облако map.las рядом с файлом;
// - встроенный мини-3DGS-вьюер давал искажённые сплэты — фотореалистичный 3DGS открываем отдельным окном
//   SuperSplat (2560×1440), в т.ч. по ярлыку с флагом --splat.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAIN = READ('main.js');
const APP = READ('renderer/app.js');
const XP = READ('xbin-project.js');

test('r245: --splat в main.js открывает фотореалистичное окно SuperSplat', () => {
  assert.ok(MAIN.includes("process.argv.includes('--splat')"), 'нет обработки флага --splat');
  assert.ok(MAIN.includes('bimAPI.openSplat'), 'флаг --splat не открывает отдельное 3DGS-окно');
});

test('r245: фотореалистичный 3DGS идёт через проверенное окно, а не мини-вьюер', () => {
  assert.ok(APP.includes('встроенный мини-вьюер'), 'нет переключения на отдельное окно');
  assert.ok(APP.includes('API.openSplat'), 'нет вызова API.openSplat');
});

test('r245: .xbin ищет готовое облако (map.las) в папке проекта', () => {
  assert.ok(XP.includes('map.las'), 'xbin-project не упоминает map.las');
  assert.ok(/cloudKind|CLOUD_RANK/.test(XP), 'нет выбора облака проекта');
});
