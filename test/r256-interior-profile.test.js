'use strict';
// r256: профиль «Интерьер» — тёплый интерьер (кирпич/трубы/надписи) без пересвета и пересыщения.
// На кадрах интерьера ln_amosova (map.las, 175.5M) lixeledl давал яркость 48.7 / насыщенность 0.441
// (ACES + sat 1.18 «пережаривает» тёплый кирпич), photo — 56.4 / 0.317 (мягче, но мылит).
// Проверяем: профиль есть и откалиброван в разумных диапазонах; бюджет/плотность/размер точки реально
// доходят до viewer; ярлык с BIM_RENDER_PROFILE=interior включает профиль без диалогов (preload →
// renderProfile → applyProfileToViewer при старте, до открытия облака); нет срезов качества (как r254).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const APP = READ('renderer/app.js');
const PRE = READ('preload.js');

// запись профиля в RENDER_PROFILES — одна строка (как у остальных профилей), поэтому режем по строке
function profileBlock(key) {
  const m = APP.match(new RegExp('\\b' + key + ": \\{[^\\n]*\\}"));
  assert.ok(m, 'профиль ' + key + ' не найден в RENDER_PROFILES');
  const src = m[0];
  const num = (name) => { const r = src.match(new RegExp(name + ':\\s*(-?[0-9.]+)')); return r ? Number(r[1]) : null; };
  const str = (name) => { const r = src.match(new RegExp(name + ":\\s*'([^']*)'")); return r ? r[1] : null; };
  const bool = (name) => { const r = src.match(new RegExp(name + ':\\s*(true|false)')); return r ? r[1] === 'true' : null; };
  return { src, num, str, bool };
}

test('r256: профиль «Интерьер» есть в RENDER_PROFILES и откалиброван по кадрам интерьера', () => {
  const p = profileBlock('interior');
  assert.match(p.src, /label: 'Интерьер'/, 'метка профиля «Интерьер»');
  const between = (name, a, b) => {
    const v = p.num(name);
    assert.notEqual(v, null, 'у профиля interior нет поля ' + name);
    assert.ok(v >= a && v <= b, name + ' = ' + v + ' вне разумного диапазона ' + a + '…' + b);
    return v;
  };
  // ярче/мягче lixeledl, но без пересвета: яркость 1.02–1.08, экспозиция 1.0–1.04, контраст 1.04–1.08
  between('bright', 1.02, 1.08);
  between('gradeExposure', 1.0, 1.04);
  between('gradeContrast', 1.04, 1.08);
  // естественный цвет: насыщенность 0.9–1.0 (у lixeledl 1.18 — пересыщение тёплого кирпича)
  between('saturation', 0.9, 1.0);
  // ACES-тон сжимает пересвет спекуляров (0 — как у lixeledl, >0.5 — вымывает цвет)
  const tone = between('gradeTone', 0.0, 0.5);
  assert.ok(tone > 0.2 && tone <= 0.5, 'gradeTone = ' + tone + ': без тона не убрать пересвет, слишком большой тон вымывает кирпич');
  // высокая детализация: резкость 0.5–0.6, точка 1.5–2.0 px с потолком 3.5–4.5 px
  between('sharpen', 0.5, 0.6);
  between('autoBase', 1.5, 2.0);
  between('cap', 3.5, 4.5);
  // подавление зерна/дыр как в фото-профиле
  assert.equal(p.num('smoothK'), 0.8, 'chroma-denoise K=0.8');
  assert.equal(p.num('medianR'), 1, 'медиана 3×3');
  assert.equal(p.bool('soft'), true, 'мягкие сплэты');
  assert.equal(p.bool('softFlat'), true, 'плоский сплэт без тёмных колец');
  assert.equal(p.bool('photoSmooth'), true, 'экранное подавление зерна включено');
  assert.equal(p.bool('holeFill'), true, 'заполнение дыр под размер точки');
  assert.equal(p.bool('edl'), false, 'EDL выключен — без чёрной обводки');
  // все точки файла, как у lixeledl/photo
  assert.equal(p.num('budget'), 594110150, 'бюджет — все точки файла');
  assert.equal(p.str('density'), 'photo', 'плотность фото-режима');
  assert.equal(p.num('densityBoost'), 1.25, 'перекрытие сплэтов 1.25');
  assert.equal(p.num('ssaa'), 2, '2× SSAA как у lixeledl');
  assert.equal(p.str('qualityMode'), 'high', 'высокий режим рендера');
});

test('r256: бюджет и размер точки «Интерьера» доходят до viewer (не перебиваются плотностью)', () => {
  // бюджет по профилю: иначе облако грузится VRAM-подвыборкой и детализация падает вдвое
  assert.match(APP, /if \(prof === 'interior'\) return 594110150;/, 'нет бюджета 594110150 для профиля interior');
  // плотность не должна перебивать базу/потолок точки профиля (densityMode ставил бы cap 4.0)
  assert.match(APP, /if \(prof === 'interior'\) \{ const ip = RENDER_PROFILES\.interior;/, 'в applyDensityToViewer нет ветки interior');
  // профиль управляет SSAA/грейдом/резкостью/дырами — как остальные фото-профили
  assert.match(APP, /viewer\.setSSAA\(pr\.ssaa != null \? pr\.ssaa : 1\)/);
  assert.match(APP, /viewer\.setGrade\(\{ on: true, exposure: pr\.gradeExposure != null/);
  assert.match(APP, /viewer\.setSharpen\(pr\.sharpen != null \? pr\.sharpen : 0\)/);
  assert.match(APP, /viewer\.setPhotoHoleFill\(pr\.holeFill !== false\)/);
});

test('r256: ярлык с BIM_RENDER_PROFILE=interior включает профиль без диалогов', () => {
  // preload отдаёт окну переменную окружения ярлыка
  assert.match(PRE, /renderProfileOverride: process\.env\.BIM_RENDER_PROFILE \|\| ''/, 'preload не отдаёт BIM_RENDER_PROFILE');
  // renderProfile() сначала берёт профиль из окружения (только если он есть в RENDER_PROFILES), потом localStorage
  const iOv = APP.indexOf('API.renderProfileOverride');
  const iLs = APP.indexOf("localStorage.getItem('bim.render.profile')");
  assert.ok(iOv > 0 && iLs > 0, 'нет чтения профиля из окружения/localStorage');
  assert.ok(iOv < iLs, 'окружение проверяется после localStorage — ярлык не включит профиль без диалогов');
  assert.ok(APP.includes('if (ov && RENDER_PROFILES[ov]) return ov;'), 'переопределение из окружения не проверяется по RENDER_PROFILES');
  // при старте профиль применяется ДО открытия облака из командной строки (без окон/диалогов)
  const iApply = APP.indexOf('applyProfileToViewer(renderProfile())');
  const iPending = APP.indexOf('startPendingCloudOpen();');
  assert.ok(iApply > 0 && iPending > 0, 'нет применения профиля/открытия облака при старте');
  assert.ok(iApply < iPending, 'профиль применяется после открытия облака (ярлык не успеет)');
  // и повторно после загрузки облака (облако могло перечитаться)
  assert.match(APP, /addEventListener\('lx-cloud-loaded', function \(\) \{ setTimeout\(function \(\) \{ try \{ applyRenderPrefs\(\); applyProfileToViewer\(renderProfile\(\)\); applyDensityToViewer\(\); \} catch \(e\) \{\} \}, 120\); \}\)/);
  // профиль доступен и из меню «Вид → Профиль отображения» (запуск без ярлыка)
  assert.match(APP, /id: 'profileInterior'/);
  assert.match(APP, /args: \['interior'\]/);
});

test('r256: «Интерьер» без срезов качества при движении (как r254)', () => {
  const p = profileBlock('interior');
  assert.equal(p.num('motionCap'), 0, 'профиль всё ещё режет точки при движении');
  assert.ok(APP.includes('viewer.setMoveSmart(false)'), 'не отключён «умный» срез при движении');
  assert.ok(APP.includes('viewer.setLOD(false)'), 'не отключён LOD-срез');
  assert.ok(APP.includes('viewer.setMotionPointCap(pr.motionCap || 0)'), 'профиль не применяет motionCap');
  // высокий режим ставится ДО размера точки, иначе qualityMode перебивает базу профиля (как r254)
  const iQ = APP.indexOf('viewer.setQualityMode(pr.qualityMode)');
  const iB = APP.indexOf('viewer.setPointBasePx(pr.autoBase)');
  assert.ok(iQ > 0 && iB > 0 && iQ < iB, 'qualityMode применяется после базы точки и перебивает профиль');
  // профиль не трогает DEFAULT и другие профили
  assert.match(APP, /const DEFAULT_RENDER_PROFILE = 'lixeledl';/);
  assert.match(APP, /photo: \{ label: 'Фото \(Lixel\)'/);
  assert.match(APP, /lixeledl: \{ label: 'Lixel Studio 4\.0 \(2× SSAA, ACES\)'/);
});