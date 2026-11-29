'use strict';
// r221: 2x SSAA (суперсэмплинг) облака + 3DGS-режим «Lixel Studio 4.0».
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const VIEWER = read('renderer/webgl-viewer.js');
const APP = read('renderer/app.js');
const MAIN = read('main.js');

test('r221: SSAA — поле, API и масштабирование canvas', () => {
  assert.match(VIEWER, /this\._ssaa = 1;/);
  assert.match(VIEWER, /setSSAA\(n\) \{ this\._ssaa = \(\+n === 2\) \? 2 : 1;/);
  assert.match(VIEWER, /getSSAA\(\) \{ return this\._ssaa \|\| 1; \}/);
  assert.match(VIEWER, /const dpr = Math\.min\(window\.devicePixelRatio \|\| 1, 2\) \* \(this\._renderScale \|\| 1\) \* \(this\._ssaa \|\| 1\);/);
});

test('r221: SSAA — размер фиксированной точки и радиус EDL масштабируются', () => {
  assert.match(VIEWER, /let baseSize = fixedPx \? fixedPx \* \(this\._ssaa \|\| 1\)/);
  assert.match(VIEWER, /uRadius, \(this\._edlRadius \|\| 1\.4\) \* \(this\._ssaa \|\| 1\)/);
});

test('r221: SSAA — шаг заполнения дыр в шейдере EDL', () => {
  assert.match(VIEWER, /uniform float uMedianR; uniform float uHoleFill; uniform float uHoleStep;/);
  assert.match(VIEWER, /\* uTexel \* max\(uHoleStep, 1\.0\)/);
  assert.match(VIEWER, /'uHoleFill', 'uHoleStep', 'uSharpen'\]/);
  assert.match(VIEWER, /uHoleStep, \(this\._ssaa \|\| 1\) \* holePt\)/);
});

test('r221: профиль lixeledl — 2x SSAA + ACES-тон + компенсация насыщенности', () => {
  assert.match(APP, /lixeledl: \{ label: 'Lixel Studio 4\.0 \(2× SSAA, ACES\)'/);
  assert.match(APP, /lixeledl: \{[^}]*ssaa: 2/);
  assert.match(APP, /lixeledl: \{[^}]*gradeTone: 0\.45/);
  assert.match(APP, /lixeledl: \{[^}]*sharpen: 0\.75/);
  assert.match(APP, /lixeledl: \{[^}]*saturation: 1\.30/);
  assert.match(APP, /lixeledl: \{[^}]*gradeExposure: 1\.20/);
  assert.match(APP, /lixeledl: \{[^}]*bright: 1\.05/);
  // старые целевые величины Lixel остаются
  assert.match(APP, /lixeledl: \{[^}]*edlRadius: 2\.2/);
  assert.match(APP, /lixeledl: \{[^}]*budget: 594110150/);
});

test('r221: applyProfileToViewer прокидывает SSAA и полную цепочку грейда', () => {
  assert.match(APP, /if \(viewer\.setSSAA\) viewer\.setSSAA\(pr\.ssaa != null \? pr\.ssaa : 1\);/);
  assert.match(APP, /if \(pr\.gradeTone != null \|\| pr\.gradeContrast != null \|\| pr\.gradeGamma != null \|\| pr\.gradeExposure != null\)/);
  assert.match(APP, /tone: pr\.gradeTone != null \? pr\.gradeTone : 0/);
});

test('r221: пункт меню 3DGS «Lixel Studio 4.0» и окно больше по размеру', () => {
  assert.match(APP, /'Lixel Studio 4\.0: фотореализм 3DGS \(окно 2560\)'/);
  assert.match(MAIN, /bim:openSplat/);
  assert.match(MAIN, /width: 2560, height: 1440, title: 'BIM Twin — Lixel Studio 4\.0: 3DGS \(фотореализм\)'/);
  assert.match(MAIN, /win\.maximize\(\)/);
});

test('r221: встроенный 3DGS-просмотрщик с фотореалистичным фасадом присутствует', () => {
  const p = path.join(ROOT, 'resources', 'splat', 'fasad-3dgs.html');
  assert.ok(fs.existsSync(p), 'нет resources/splat/fasad-3dgs.html');
  const st = fs.statSync(p);
  assert.ok(st.size > 1e6, 'html 3DGS подозрительно маленький: ' + st.size);
  const head = fs.readFileSync(p, 'utf8').slice(0, 4000);
  assert.match(head, /SuperSplat Viewer/);
});
