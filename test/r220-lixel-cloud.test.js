'use strict';
/* r220: профиль «Lixel cloud (1 px + EDL)» — честное сравнение облака с Lixel Studio.
 * Проверяем: профиль существует с нужными параметрами, бюджет всех точек (иначе профиль
 * молча грузил ~229M и картинка была вдвое реже), профиль управляет размером точки,
 * включён в меню «Вид → Профиль отображения» и доступен для выбора. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const APP = read('renderer/app.js');
const VW = read('renderer/webgl-viewer.js');
const PRE = read('preload.js');

test('r220: профиль lixel1 — 1 px, EDL, saturation 1.0, без аттенюации', () => {
  assert.match(APP, /lixel1: \{ label: 'Lixel cloud \(1 px \+ EDL\)'/);
  assert.match(APP, /lixel1: \{[^}]*fixedPx: 1\.0/);
  assert.match(APP, /lixel1: \{[^}]*edl: true/);
  assert.match(APP, /lixel1: \{[^}]*attenuate: false/);
  assert.match(APP, /lixel1: \{[^}]*saturation: 1\.0/);
  assert.match(APP, /lixel1: \{[^}]*budget: 594110150/);
});

test('r220: бюджет профиля lixel1 — все точки файла (не VRAM-подвыборка)', () => {
  assert.match(APP, /if \(prof === 'lixel1'\) return 594110150;/);
  // иначе включается общий VRAM-бюджет ~229M и плотность картинки падает вдвое
  assert.match(APP, /if \(prof === 'lixel1'\) \{ viewer\.setCloudPointSize\(1\); viewer\.setMaxPointPx\(1\); return; \}/);
});

test('r220: пункт меню «Lixel cloud (1 px + EDL)»', () => {
  assert.match(APP, /id: 'profileLixel1'/);
  assert.match(APP, /label: 'Lixel cloud \(1 px \+ EDL\)'/);
  assert.match(APP, /args: \['lixel1'\]/);
});

test('r220: EDL-профиль управляет setEdl из профиля', () => {
  assert.match(APP, /viewer\.setEdl\(!!pr\.edl, pr\.edlStrength != null \? pr\.edlStrength : 0\.8/);
  assert.match(APP, /window\.__bimSetRenderProfile = function/);
  assert.match(PRE, /renderProfileOverride: process\.env\.BIM_RENDER_PROFILE/);
});
test('r220: профиль lixeledl — целевой вид Lixel Studio (адаптивная точка 1 px база)', () => {
  assert.match(APP, /lixeledl: \{ label: 'Lixel Studio 4\.0 \(2× SSAA, ACES\)'/);
  assert.match(APP, /lixeledl: \{[^}]*autoBase: 1\.25/);
  assert.match(APP, /lixeledl: \{[^}]*attenuate: true/);
  assert.match(APP, /lixeledl: \{[^}]*edl: false/);
  assert.match(APP, /lixeledl: \{[^}]*attenuate: true/);
  assert.match(APP, /lixeledl: \{[^}]*edlRadius: 2\.2/);
  assert.match(APP, /lixeledl: \{[^}]*bright: 1\.12/);
  assert.match(APP, /lixeledl: \{[^}]*budget: 594110150/);
  assert.match(APP, /if \(prof === 'lixeledl'\) return 594110150;/);
  assert.match(APP, /if \(prof === 'lixeledl'\) \{ if \(viewer\.setAutoPointSize\) viewer\.setAutoPointSize\(true\);/);
  assert.match(APP, /const DEFAULT_RENDER_PROFILE = 'lixeledl';/);
  assert.match(APP, /id: 'profileLixelEdl'/);
  assert.match(APP, /args: \['lixeledl'\]/);
});

test('r220: EDL-радиус (EdlOutline=2.2) доходит до шейдера из профиля', () => {
  assert.match(VW, /setEdlRadius\(px\)/);
  assert.match(APP, /viewer\.setEdlRadius\(pr\.edlRadius/);
  assert.match(VW, /float edlTol = max\(uEdlTol, zs \* 0\.01\);/);
  assert.match(VW, /float shade = clamp\(exp\(-sum \* uStrength \* 2\.5\), 0\.68, 1\.0\);/);
});

test('r220: разовая миграция DEFAULT на lixeledl с прошлого lixel', () => {
  assert.match(APP, /bim\.uiProfileRev'\) !== '220'/);
  assert.match(APP, /_rp2 === 'lixel' \|\| _rp2 === 'lixel1'/);
});
