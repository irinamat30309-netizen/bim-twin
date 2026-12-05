'use strict';
/*
 * pipeline-auto/plan.js — план обработки папки скана по инвентаризации detect().
 *
 * Жёсткое требование пользователя: приложение НЕ должно зависеть от Lixel (ни GUI, ни headless, ни движка).
 * Максимум качества без запуска Lixel берётся из уже обработанных данных как ФАЙЛОВ — это наш «1:1»:
 *   • map.las в папке (корень или 1–2 уровня вглубь, либо у родителя) → open_ready, ничего не пересчитываем;
 *   • родное облако map_potree / project_data/model → convert_ready: свой potree2las.js переводит octree в LAS
 *     (точки и цвет — как в файле, без пересчёта).
 * Если обработанного нет — own-пайплайн своими модулями (build из .xbin / дочистка сырого LAS):
 * качество ПРИБЛИЖЁННОЕ к эталону, это честно помечается в результате (quality: 'approximate').
 */
const path = require('node:path');

const MODES = {
  open_ready: { quality: 'one-to-one', label: '1:1 — готовое обработанное облако импортируется как файл (без пересчёта)' },
  convert_ready: { quality: 'one-to-one', label: '1:1 — родное облако potree конвертируется своим конвертером в LAS (точки и цвет из файла)' },
  build_then_improve: { quality: 'approximate', label: 'Приближённо — своя сборка из сырого .xbin + своя геометрическая доводка' },
  colorize_existing: { quality: 'approximate', label: 'Приближённо — свой цвет по фото кадров + своя геометрическая доводка' },
  improve_existing: { quality: 'approximate', label: 'Приближённо — своя геометрическая доводка сырого облака лидара' },
  nothing: { quality: 'none', label: 'В папке нет данных для обработки' }
};

const QUALITY_PROFILES = {
  // ВАЖНО: сборка из .xbin по умолчанию — ВСЕ точки лидара (step=1). Прореживание (maxPoints) — только профиль speed.
  speed: { buildMaxPoints: 60e6, buildStep: 0, buildDensity: 'normal', refineLevel: 'strong', fill: false, sharpen: false, tilePts: 2.5e6, densify: false, fillIters: 1, fillMaxAddFactor: 2.0 },
  normal: { buildMaxPoints: 0, buildStep: 1, buildDensity: 'all', refineLevel: 'strong', fill: true, sharpen: true, tilePts: 2.0e6, densify: false, fillIters: 1, fillMaxAddFactor: 2.0 },
  ideal: { buildMaxPoints: 0, buildStep: 1, buildDensity: 'all', refineLevel: 'max', fill: true, sharpen: true, tilePts: 1.5e6, densify: true, fillIters: 1, fillMaxAddFactor: 2.5 }
};

function stage(id, label, weight, extra) { return Object.assign({ id, label, weight }, extra || {}); }

/** plan(det, opt) -> { mode, quality, qualityLabel, steps, outPath, reasons, warnings } */
function plan(det, opt) {
  const o = Object.assign({ profile: 'normal', recolor: true, fill: null, densify: null, outPath: null, mode: null }, opt || {});
  const prof = QUALITY_PROFILES[o.profile] || QUALITY_PROFILES.normal;
  const reasons = [];
  const warnings = (det.warnings || []).slice();
  const steps = [];
  const out = (p) => o.outPath || p;
  const hasRecolor = !!(det.raw.xbin && det.raw.xbin.photoReady && det.has.rawPoses);
  let mode = o.mode;
  if (mode === 'open_ready' && !det.has.processedLas) { warnings.push('запрошен open_ready, но готового map.las нет — режим выбран автоматически'); mode = null; }
  if (mode === 'convert_ready' && !det.has.processedPotree) { warnings.push('запрошен convert_ready, но облака potree нет — режим выбран автоматически'); mode = null; }
  if (mode === 'build_then_improve' && !(det.has.rawXbin && det.has.rawPoses)) { warnings.push('запрошен build_then_improve, но нет .xbin/траектории — режим выбран автоматически'); mode = null; }

  if (!mode) {
    if (det.has.processedLas) {
      mode = 'open_ready';
      const src = det.processed.mapLas;
      if (src.producedBy === 'bim-twin-own' || (src.sidecar && src.sidecar.quality === 'approximate')) {
        reasons.push('map.las создан нашим пайплайном ранее (sidecar) — это приближённая обработка, а не эталон');
      } else {
        reasons.push('в папке есть готовое обработанное облако map.las (' + (src.points ? src.points.toLocaleString('ru-RU') + ' точек' : 'точек: ?') + ')');
      }
    } else if (det.has.processedPotree) {
      mode = 'convert_ready';
      reasons.push('обработанных LAS нет, но есть родное облако potree (' + det.processed.potree.kind + ') — конвертируем своим potree2las');
    } else if (det.has.rawXbin && det.has.rawPoses && o.build !== false) {
      mode = 'build_then_improve';
      reasons.push('обработанного облака нет: собрано из сырого .xbin своим xbin-lidar (профиль ' + o.profile + ')');
    } else if (det.has.rawCloud && det.raw.cloud && !det.raw.cloud.hasColor && hasRecolor && o.recolor !== false) {
      mode = 'colorize_existing';
      reasons.push('есть сырое облако лидара без цвета и кадры камер .xbin — свой цвет по фото + геометрическая доводка');
    } else if (det.has.rawCloud) {
      mode = 'improve_existing';
      reasons.push('обработанного облака нет: своя геометрическая доводка сырого облака «' + det.raw.cloud.name + '»');
    } else {
      mode = 'nothing';
    }
  }

  const M = MODES[mode] || MODES.nothing;
  const quality = (mode === 'open_ready' && det.processed.mapLas && (det.processed.mapLas.producedBy === 'bim-twin-own' || (det.processed.mapLas.sidecar && det.processed.mapLas.sidecar.quality === 'approximate')))
    ? 'approximate' : M.quality;

  let outPath = null;
  if (mode === 'open_ready') {
    outPath = det.processed.mapLas.path;
    steps.push(stage('verify', 'Проверка готового облака', 1));
  } else if (mode === 'convert_ready') {
    outPath = out(path.join(det.root, 'map.las'));
    steps.push(stage('convert', 'Конвертация облака potree в LAS (свой potree2las)', 12));
    steps.push(stage('verify', 'Проверка результата', 1));
  } else if (mode === 'build_then_improve') {
    outPath = out(path.join(det.root, 'map.las'));
    const buildAll = prof.buildStep === 1 && prof.buildDensity === 'all';
    const wantColor = hasRecolor && o.recolor !== false;
    // ПОРЯДОК (r268): геометрия СНАЧАЛА, ЦВЕТ ПОСЛЕДНИМ — иначе refine/fill сглаживают уже полученный цвет
    steps.push(stage('build', 'Сборка облака из сырого .xbin ВСЕМИ точками (свой лидар-билдер, уточнение траектории по облаку)', 10, { maxPoints: prof.buildMaxPoints, step: prof.buildStep, density: prof.buildDensity }));
    steps.push(stage('refine', 'Чистовая обработка ГЕОМЕТРИИ: шум, тонкие проходы, сведение проходов (цвет — после покраски)', 6, { level: prof.refineLevel, skipColor: wantColor }));
    // ветка build из .xbin ВСЕМИ точками уже плотная (637 млн) — синтетическое уплотнение не нужно
    if (o.fill === true || (o.fill !== false && prof.fill && !buildAll)) steps.push(stage('fill', 'Уплотнение между линиями сканера (свой fill-core)', 4, { gap: 0.0035 }));
    if (o.densify === true || (prof.densify && o.densify !== false) && !buildAll) steps.push(stage('densify', 'Уплотнение по сырому лидару (cloud-densify-core)', 6, { needsXbin: true }));
    if (wantColor) steps.push(stage('recolor', 'Цвет по фото кадров камер ПОСЛЕДНИМ — по финальному плотному облаку (свой recolor-core)', 8, { needsHook: 'recolor' }));
    if (o.sharpen !== false && prof.sharpen) steps.push(stage('sharpen', 'Цветовая доводка: локальный контраст и шарпинг цвета (свой color-sharpen-core)', 3, { amount: 1.2, edgeRef: 8, satGain: 1.15, radius: 0.006 }));
    steps.push(stage('verify', 'Проверка результата', 1));
  } else if (mode === 'colorize_existing') {
    outPath = out(path.join(det.root, 'map.las'));
    steps.push(stage('refine', 'Чистовая обработка ГЕОМЕТРИИ (цвет — после покраски)', 6, { level: prof.refineLevel, skipColor: true }));
    if (o.fill === true || (o.fill !== false && prof.fill)) steps.push(stage('fill', 'Уплотнение между линиями сканера (свой fill-core)', 4, { gap: 0.0035 }));
    steps.push(stage('recolor', 'Цвет по фото кадров камер ПОСЛЕДНИМ — по финальному плотному облаку (свой recolor-core)', 10, { needsHook: 'recolor' }));
    if (o.sharpen !== false && prof.sharpen) steps.push(stage('sharpen', 'Цветовая доводка: локальный контраст и шарпинг цвета (свой color-sharpen-core)', 3, { amount: 1.2, edgeRef: 8, satGain: 1.15, radius: 0.006 }));
    steps.push(stage('verify', 'Проверка результата', 1));
  } else if (mode === 'improve_existing') {
    outPath = out(path.join(det.root, 'map.las'));
    const wantColor = hasRecolor && o.recolor !== false;
    steps.push(stage('refine', 'Чистовая обработка ГЕОМЕТРИИ: шум, тонкие проходы, сведение проходов (цвет — после покраски)', 8, { level: prof.refineLevel, skipColor: wantColor }));
    if (o.fill === true || (o.fill !== false && prof.fill)) steps.push(stage('fill', 'Уплотнение между линиями сканера (свой fill-core)', 5, { gap: 0.0035 }));
    if (o.densify === true && det.has.rawXbin && det.has.rawPoses) steps.push(stage('densify', 'Уплотнение по сырому лидару', 6, { needsXbin: true }));
    if (wantColor) steps.push(stage('recolor', 'Цвет по фото кадров камер ПОСЛЕДНИМ — по финальному плотному облаку (свой recolor-core)', 8, { needsHook: 'recolor' }));
    if (o.sharpen !== false && prof.sharpen) steps.push(stage('sharpen', 'Цветовая доводка: локальный контраст и шарпинг цвета (свой color-sharpen-core)', 3, { amount: 1.2, edgeRef: 8, satGain: 1.15, radius: 0.006 }));
    steps.push(stage('verify', 'Проверка результата', 1));
  }
  // шаги, которым нужен внешний декодер кадров (Electron/WebCodecs), помечаются needsHook: main.js передаёт хук
  for (const s of steps) if (s.needsHook) warnings.push('шаг «' + s.label + '» требует внешний декодер кадров (хук recolor из main.js)');
  const totalW = steps.reduce((a, s) => a + s.weight, 0) || 1;
  let acc = 0; for (const s of steps) { s.from = acc / totalW; acc += s.weight; s.to = acc / totalW; }
  return {
    mode, quality, qualityLabel: M.label, qualityNote: quality === 'one-to-one'
      ? 'импорт уже обработанных данных как файлов: наш пайплайн точки и цвет не пересчитывает'
      : (quality === 'approximate' ? 'своя обработка BIM Twin: приближённо к эталону, честная пометка в UI' : 'нет данных'),
    steps, outPath, reasons, warnings,
    profile: o.profile, profileOpt: prof,
    // КОНТРАКТ ДЛЯ main.js: эти поля прокинуть в hooks.recolor / photoColorAuto
    // КОНТРАКТ recolor (r268): цветовой денойз выключен, чтобы не размывать 4K-текстуру; цвет — последняя стадия
    recolorOpt: { improve: true, denoise: false, fill: true, chromaBicubic: true, subpixW: 0.35, sharpenY: 0, detailBoost: 0, workers: 5, hardwareDecode: false, parallel: true },
    // detail-режим — если после recolor НЕТ стадии доводки цвета (шарпинг не сработает, поднимаем детали в самом recolor)
    recolorOptDetail: { improve: true, denoise: false, fill: true, chromaBicubic: true, subpixW: 0.35, sharpenY: 0.3, detailBoost: 0.7, workers: 5, hardwareDecode: false, parallel: true },
    refineOpt: { noise: true, thin: true, align: true, color: steps.some((s) => s.id === 'recolor') ? false : true, colorBalance: steps.some((s) => s.id === 'recolor') ? false : true },
    sharpenOpt: { amount: 1.2, edgeRef: 8, satGain: 1.15, radius: 0.006, passes: 1 },
    props: { hasRecolor, needsRecolorHook: steps.some((s) => s.needsHook === 'recolor') }
  };
}

module.exports = { plan, MODES, QUALITY_PROFILES };