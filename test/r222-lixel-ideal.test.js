'use strict';
// r222: «идеал Lixel» — резкость облака (unsharp), фотореализм 3DGS в окне приложения, орбита камеры.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const VIEWER = read('renderer/webgl-viewer.js');
const APP = read('renderer/app.js');
const MAIN = read('main.js');
const PRELOAD = read('preload.js');
const SPLATVIEWER = read('renderer/splatviewer.js');

test('r222: облако — unsharp в EDL-композите (uSharpen, гейт по глубине)', () => {
  assert.match(VIEWER, /uniform float uHoleFill; uniform float uHoleStep; uniform float uSharpen;/);
  assert.match(VIEWER, /if\(uSharpen > 0\.0001\)\{/);
  assert.match(VIEWER, /vec3 mn3 = c; vec3 mx3 = c;/);
  assert.match(VIEWER, /float ys = clamp\(y0 \+ \(y0 - yb\) \* uSharpen, ymin, ymax\);/);
  assert.match(VIEWER, /c = clamp\(c \+ vec3\(ys - y0\), mn3, mx3\);/);
  assert.match(VIEWER, /'uHoleFill', 'uHoleStep', 'uSharpen'\]/);
  assert.match(VIEWER, /uSharpen, \(this\._photoSharpen != null \? this\._photoSharpen : 0\)/);
  assert.match(VIEWER, /setSharpen\(v\) \{/);
  assert.match(VIEWER, /getSharpen\(\) \{ return this\._photoSharpen \|\| 0; \}/);
});

test('r222: профиль Lixel Studio 4.0 — SSAA+ACES+unsharp, ярче и контрастнее', () => {
  assert.match(APP, /lixeledl: \{ label: 'Lixel Studio 4\.0 \(2× SSAA, ACES\)'/);
  assert.match(APP, /lixeledl: \{[^}]*sharpen: 0\.75/);
  assert.match(APP, /lixeledl: \{[^}]*gradeExposure: 1\.20/);
  assert.match(APP, /lixeledl: \{[^}]*gradeGamma: 0\.95/);
  assert.match(APP, /lixeledl: \{[^}]*saturation: 1\.30/);
  assert.match(APP, /lixeledl: \{[^}]*ssaa: 2/);
  assert.match(APP, /if \(viewer\.setSharpen\) viewer\.setSharpen\(pr\.sharpen != null \? pr\.sharpen : 0\);/);
});

test('r222: встроенный 3DGS (.splat) — IPC, preload, меню и загрузка в окно', () => {
  assert.match(MAIN, /ipcMain\.handle\('bim:readSplatBundle', async \(_e, which\) => \{/);
  assert.match(MAIN, /const SPLAT_BUNDLES = \{ 'fasad-3dgs': 'fasad-3dgs\.splat', 'cloud-splats': 'cloud-splats\.splat' \};/);
  assert.match(MAIN, /SPLAT_BUNDLES\[String\(which \|\| 'fasad-3dgs'\)\]/);
  assert.match(PRELOAD, /readSplatBundle: \(which\) => inv\('bim:readSplatBundle', which\),/);
  assert.match(APP, /async function openBundledSplat\(which\)/);
  assert.match(APP, /'Lixel Studio 4\.0: фотореализм 3DGS \(окно 2560\)'/);
  assert.match(APP, /'Lixel Studio 4\.0: облако как фото-сплаты \(в окне\)'/);
  assert.match(APP, /await window\._bimOpenSplat\(buf, r\.name \|\| \(kind \+ '\.splat'\)\)/);
});

test('r222: SplatViewer — программная камера и обзор сцены', () => {
  assert.match(SPLATVIEWER, /setUpSign: function \(v\) \{/);
  assert.match(SPLATVIEWER, /setCameraView: function \(eye, target\) \{/);
  assert.match(SPLATVIEWER, /getCamera: function \(\) \{/);
  assert.match(SPLATVIEWER, /frameOverview: function \(dir, kMul\) \{/);
});

test('r222: встроенные ассеты 3DGS присутствуют и пригодны', () => {
  const p = path.join(ROOT, 'resources', 'splat', 'fasad-3dgs.splat');
  assert.ok(fs.existsSync(p), 'нет resources/splat/fasad-3dgs.splat');
  const st = fs.statSync(p);
  assert.ok(st.size > 10 * 1024 * 1024, 'слишком маленький .splat: ' + st.size);
  assert.equal(st.size % 32, 0, '.splat должен быть кратен 32 байтам');
  const cs = path.join(ROOT, 'resources', 'splat', 'cloud-splats.splat');
  assert.ok(fs.existsSync(cs), 'нет resources/splat/cloud-splats.splat');
  assert.ok(fs.statSync(cs).size > 10 * 1024 * 1024, 'слишком маленький cloud-splats.splat');
  assert.equal(fs.statSync(cs).size % 32, 0, 'cloud-splats.splat должен быть кратен 32 байтам');
  const html = path.join(ROOT, 'resources', 'splat', 'fasad-3dgs.html');
  assert.ok(fs.existsSync(html), 'нет ресурса 3DGS-вьюера');
  assert.ok(fs.statSync(html).size > 1e6, 'html 3DGS подозрительно маленький');
});
