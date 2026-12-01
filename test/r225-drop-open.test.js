'use strict';
// r225: перетаскивание файла из Проводника в окно приложения + размер точки 1 px по умолчанию.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAIN = read('main.js');
const PRELOAD = read('preload.js');
const APP = read('renderer/app.js');
const STARTUP = read('renderer/startup.js');

test('r225: main — IPC для брошенного файла (стартовая страница + рабочая область)', () => {
  assert.ok(MAIN.includes("ipcMain.handle('bim:setDropPendingOpen', (event, p) => {"), 'нет IPC bim:setDropPendingOpen');
  assert.ok(MAIN.includes("ipcMain.handle('bim:grantDroppedPath', (event, p) => {"), 'нет IPC bim:grantDroppedPath');
  assert.ok(MAIN.includes('grantExistingFile(sender.id, abs, { read: true })'), 'grantDroppedPath не выдаёт доступ');
});

test('r225: preload — API setDropPendingOpen и grantDroppedPath', () => {
  assert.ok(PRELOAD.includes("setDropPendingOpen: (p) => inv('bim:setDropPendingOpen', p)"), 'нет setDropPendingOpen');
  assert.ok(PRELOAD.includes("grantDroppedPath: (p) => inv('bim:grantDroppedPath', p)"), 'нет grantDroppedPath');
  assert.ok(PRELOAD.includes('getPathForFile: (file) => {'), 'нет getPathForFile');
});

test('r225: app.js — глобальный drag&drop открывает облако/модель', () => {
  assert.ok(APP.includes('const DROP_OPEN_RE = /'), 'нет DROP_OPEN_RE');
  assert.ok(APP.includes('las|laz|ply|pcd|e57|pts|xyz|xyzrgb|glb|gltf|obj|stl'), 'в DROP_OPEN_RE нет расширений');
  assert.ok(APP.includes('function showDropHint(on)'), 'нет подсказки drop');
  assert.ok(APP.includes("document.addEventListener('drop', (e) => {"), 'нет drop-обработчика');
  assert.ok(APP.includes('text/uri-list'), 'нет запасного пути uri-list');
  assert.ok(APP.includes('await API.grantDroppedPath(p)'), 'нет grantDroppedPath перед открытием');
  assert.ok(APP.includes('skipPreview: true, noAllAsk: true, forceParts: true'), 'drop не открывает сразу (preview)');
});

test('r225: startup.js — файл, брошенный на стартовый экран, сразу входит в проект', () => {
  assert.ok(STARTUP.includes('var DROP_CLOUD_RE = /'), 'нет DROP_CLOUD_RE на стартовом экране');
  assert.ok(STARTUP.includes('api.setDropPendingOpen(p)'), 'нет setDropPendingOpen на стартовом экране');
  assert.ok(STARTUP.includes('text/uri-list'), 'нет uri-list на стартовом экране');
  assert.ok(STARTUP.includes('await openSelected()'), 'drop не входит в проект');
});

test('r225: размер точки по умолчанию — 1 px (lixeledl)', () => {
  assert.ok(APP.includes('autoBase: 1.25, cap: 4.0'), 'lixeledl: база точки не 1 px (cap 3 px)');
  assert.ok(APP.includes('attenuate: true'), 'lixeledl: нет адаптивного размера от шага');
  assert.ok(APP.includes("if (prof === 'lixeledl') { if (viewer.setAutoPointSize) viewer.setAutoPointSize(true);"), 'legacy-ветка lixeledl не адаптивная');
});
