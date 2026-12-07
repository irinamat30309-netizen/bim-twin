'use strict';
// Ревизия 72: результаты обработки складываются в папку проекта, если она выбрана для проекта.
// r274: обработка сканера — буквально код r46, поэтому сборка .xbin и цвет по фото пишут результат РЯДОМ
// с исходником (как в r46), а не в папку проекта. Помощник projectOutputDir остаётся для других функций.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const SP = require('../storage-paths');

test('r72: папка проекта известна storage-paths', () => {
  const ctx = { settings: { projectDirs: { prj_1: 'D:\\Проекты\\Дом' } }, projectId: 'prj_1', userData: 'C:\\Temp\\bim' };
  const w = SP.workRoot(ctx);
  assert.strictEqual(w.source, 'project');
  assert.strictEqual(w.projectDir, 'D:\\Проекты\\Дом');
  const none = SP.workRoot({ settings: {}, projectId: 'prj_2', userData: 'C:\\Temp\\bim' });
  assert.strictEqual(none.projectDir, null, 'без выбранной папки проекта её нет');
});

test('r274: main обрабатывает сканер встроенным r46 — результаты рядом с исходником (как r46)', () => {
  const m = read('main.js');
  assert.match(m, /function projectOutputDir\(projectId\)/, 'есть общий помощник папки проекта для других функций');
  assert.match(m, /w\.source === 'project' \? w\.projectDir : null/);
  // r274: сборка .xbin и цвет по фото — как в r46, рядом с .xbin (без папки проекта)
  assert.match(m, /const dir = path\.dirname\(abs\), stem = path\.basename\(abs\)\.replace\(\/\\\.xbin\$\/i, ''\) \+ '-lidar'/, 'сборка r46 — рядом с .xbin');
  assert.match(m, /const outDir = path\.dirname\(abs\);/, 'цвет по фото — рядом с облаком');
  assert.match(m, /else if \(a\.autoOut === true\) target = uniqueName\(projectOutputDir\(a\.projectId\) \|\| path\.dirname\(abs\), base \+ '-inspect'\)/, 'подготовка к контролю (autoOut) — в папке проекта');
  assert.equal(m.includes('inProjectFolder: !!projectOutputDir'), false, 'r274: сканер не пишет в папку проекта');
});
