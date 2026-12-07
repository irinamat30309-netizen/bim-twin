'use strict';
// r246: «нормально делать облако из .xbin».
// - перетаскивание .xbin в окно (стартовое и рабочее) разрешено и ведёт в обработку;
// - если рядом с .xbin есть готовое облако (map.las) — открывается сразу, без диалогов;
// - если готового нет — облако собирается из сырого лидара автоматически (обычная плотность, фотоцвет).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAIN = READ('main.js');
const APP = READ('renderer/app.js');
const STARTUP = READ('renderer/startup.js');

test('r246: .xbin разрешён в drag&drop (старт и рабочее окно) и в грантах', () => {
  assert.ok(STARTUP.includes('DROP_CLOUD_RE = /\\.(las|laz|ply|pcd|e57|pts|xyz|xyzrgb|xbin)$/i'), 'стартовая страница не принимает .xbin');
  assert.ok(APP.includes('DROP_OPEN_RE = /\\.(las|laz|ply|pcd|e57|pts|xyz|xyzrgb|glb|gltf|obj|stl|xbin)$/i'), 'рабочее окно не принимает .xbin');
  assert.ok(MAIN.includes('xyzrgb|xbin)$/i.test(abs)'), 'setDropPendingOpen не разрешает .xbin');
  assert.ok(MAIN.includes('gltf|obj|stl|xbin)$/i.test(abs)'), 'grantDroppedPath не разрешает .xbin');
});

test('r246: .xbin ведёт в __bimOpenXbin (старт и drop в рабочем окне)', () => {
  assert.ok(STARTUP.includes('setDropPendingOpen'), 'стартовый drop не передаёт путь в окно');
  assert.ok(APP.includes("if (/\\.xbin$/i.test(p) && window.__bimOpenXbin) { window.__bimOpenXbin(p); return; }"), 'pending .xbin не роутится в открытие xbin');
  assert.ok(APP.includes("if (/\\.xbin$/i.test(p) && window.__bimOpenXbin) {   // r246"), 'drop .xbin не роутится в открытие xbin');
});

test('r246: готовое облако из папки .xbin открывается сразу, без диалогов', () => {
  assert.ok(APP.includes('Открываю обработанное облако проекта'), 'нет авто-открытия готового облака');
  assert.ok(APP.includes('skipPreview: true, noAllAsk: true, forceParts: true });'), 'готовое облако открывается с диалогами');
});

test('r246: если готового облака нет — сборка из лидара без диалогов (silent, фотоцвет)', () => {
  assert.ok(APP.includes('window.__bimXbinCloud = async function (p, info, lead, opts)'), 'нет режима silent-сборки');
  assert.ok(APP.includes("if (opts && opts.silent) { density = 'normal'; refine = false; fast = true; }"), 'silent-сборка не задаёт быстрые параметры');
  // r273: сборка из сырого .xbin больше не выполняется новым приложением — она вынесена в r46-движок.
  assert.ok(APP.includes('return r46ExternalEngine(r)'), 'r273: сырой скан не ведёт в r46-движок');
  assert.ok(APP.includes('R46_ENGINE_MSG'), 'нет сообщения о переносе обработки сканера в r46');
});
