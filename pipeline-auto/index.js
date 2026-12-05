'use strict';
/*
 * pipeline-auto/index.js — обёртка «открыл папку сканера → приложение само выдало лучшее возможное облако».
 * Чистый Node, БЕЗ Electron: всё, что требует окна (декодер кадров камер для цвета по фото), передаётся хуком.
 *
 *   const PA = require('./pipeline-auto');
 *   const det  = PA.detect(dirOrFile);          // что лежит в папке
 *   const plan = PA.plan(det, { profile: 'ideal' });  // режим, «1:1»/«приближённо», шаги
 *   const res  = await PA.runAuto(dirOrFile, { onProgress, onStage, cancel, hooks: { recolor }, opt: { profile: 'ideal' } });
 *
 * Приоритет (жёсткое требование пользователя: без Lixel):
 *   1) map.las как ФАЙЛ → open_ready, 1:1, ничего не пересчитываем;
 *   2) map_potree / project_data/model → convert_ready, свой potree2las → LAS 1:1 по точкам/цвету;
 *   3) только если обработанного нет — own-пайплайн своими модулями (build из .xbin / дочистка сырого LAS),
 *      результат честно помечается quality: 'approximate'.
 *
 * Контракт результата: { ok, mode, quality, qualityLabel, path (map.las), points, sizeGB,
 *   seconds, stages:[{id,label,ms,progress}], verify, provenance, warnings, tempCleaned }
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { detect } = require('./detect');
const { plan, MODES, QUALITY_PROFILES } = require('./plan');
const { fillSurface } = require('./fill-core');
const { verifyLas } = require('./verify');

const REPO = path.join(__dirname, '..');
const ENGINE = { kind: 'bim-twin-own', version: require('./package.json').version, lixelEngine: false };

class CancelledError extends Error { constructor(msg) { super(msg || 'cancelled'); this.name = 'CancelledError'; this.cancelled = true; } }

function isCancelled(cancel) {
  if (!cancel) return false;
  if (typeof cancel === 'function') return !!cancel();
  if (cancel === true) return true;
  if (typeof cancel === 'object') return !!(cancel.cancelled || cancel.aborted || cancel.isCancelled);
  return false;
}
function freeBytes(dir) {
  try { const sf = fs.statfsSync(dir); return Number(sf.bavail) * Number(sf.bsize); } catch (_) { return Infinity; }
}
function ensureSpace(dir, needBytes, what, o) {
  if (o && o.spaceCheck === false) return;
  const free = freeBytes(dir);
  if (Number.isFinite(free) && free < needBytes) {
    throw new Error('мало места на диске для ' + what + ': нужно ~' + (needBytes / 1073741824).toFixed(1) + ' ГБ, свободно ' + (free / 1073741824).toFixed(1) + ' ГБ');
  }
}
function publish(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const part = dst + '.part';
  try { fs.rmSync(part, { force: true }); } catch (_) {}
  try { fs.renameSync(src, part); }
  catch (_) { fs.copyFileSync(src, part); try { fs.rmSync(src, { force: true }); } catch (__) {} }
  fs.renameSync(part, dst);
}
function writeSidecar(outPath, info) {
  const side = { engine: 'bim-twin-own', version: ENGINE.version, createdAt: new Date().toISOString(), ...info };
  try { fs.writeFileSync(outPath + '.bimtwin.json', JSON.stringify(side, null, 1)); } catch (_) {}
  return outPath + '.bimtwin.json';
}
function withTmp(tmpDir) { fs.mkdirSync(tmpDir, { recursive: true }); return fs.mkdtempSync(path.join(tmpDir, '.bimtwin-auto-')); }

/** Зависимости по умолчанию: тяжёлые модули подключаются лениво (без Electron). */
function defaultDeps() {
  return {
    convert: async ({ potreeDir, outPath }) => {
      const P2L = require(path.join(REPO, 'potree2las'));
      const r = await P2L.potreeToLas(potreeDir, outPath, () => {}, { cancelled: false });
      return { points: r.points };
    },
    build: async ({ xbinPath, posesText, outPath, maxPoints, step, density, refine, onProgress, cancel }) => {
      const XL = require(path.join(REPO, 'xbin-lidar'));
      // density 'all' / step 1 -> ВСЕ точки .xbin без прореживания (maxPoints<=0 = без потолка)
      const allPoints = density === 'all' || step === 1;
      const opt = { maxPoints: allPoints ? 0 : (maxPoints || 3e9), step: allPoints ? 1 : (step || 0), edge: true, sky: false, balance: false, refine: !!refine };
      const r = XL.build(xbinPath, posesText, outPath, opt, (f, label, meta) => { if (isCancelled(cancel)) throw new CancelledError(); onProgress(f, label, meta); });
      return r;
    },
    refine: async ({ src, dst, level, onProgress, cancel, tilePts, skipColor }) => {
      const RP = require(path.join(REPO, 'scan-refine-parallel'));
      // r268: если цвет по фото идёт ПОСЛЕ чистки, цветовую обработку в refine не делаем (её результат всё равно перезапишется)
      const colorWork = !skipColor;
      const opt = Object.assign({ noise: true, noiseLevel: level || 'strong', thin: true, align: true, color: colorWork, colorBalance: colorWork, passEq: colorWork, degrain: colorWork, speckles: colorWork, tileMax: tilePts || 2e6, _stageTimings: true },
        {});
      return RP.refineParallel(src, dst, opt, (f, label, meta) => { if (isCancelled(cancel)) throw new CancelledError(); onProgress(f, label, meta); });
    },
    fill: async ({ src, dst, gap, onProgress, cancel, tilePts, maxAddFactor }) => {
      return fillSurface(src, dst, { gap: gap || 0.0035, tilePts: tilePts || 2e6, maxAddFactor: maxAddFactor || 2.0 }, (f, label) => { if (isCancelled(cancel)) throw new CancelledError(); onProgress(f, label); });
    },
    densify: async ({ guidePath, outPath, xbinPath, posesText, onProgress, cancel }) => {
      const D = require(path.join(REPO, 'cloud-densify-core'));
      return D.densifyLas(guidePath, outPath, { xbinPath, posesText }, {}, (f, label) => { if (isCancelled(cancel)) throw new CancelledError(); onProgress(f, label); });
    },
    sharpen: async ({ src, dst, opt, onProgress, cancel }) => {
      const CS = require('./color-sharpen-core');
      return CS.sharpenColor(src, dst, Object.assign({}, opt || {}), (f, label) => { if (isCancelled(cancel)) throw new CancelledError(); onProgress(f, label); });
    },
    verify: async ({ file, opt, cancel }) => {
      if (isCancelled(cancel)) throw new CancelledError();
      const basic = verifyLas(file, opt || {});
      const res = { basic };
      try {
        if (!opt || opt.boxes === true) {
          const Q = require(path.join(REPO, 'tools', 'cloud-quality'));
          const b = basic.bbox, cx = (b[0] + b[3]) / 2, cy = (b[1] + b[4]) / 2, r = Math.min(30, Math.max(6, Math.min(b[3] - b[0], b[4] - b[1]) * 0.08));
          const box = [cx - r, cy - r, b[2], cx + r, cy + r, b[2] + Math.min(15, Math.max(3, (b[5] - b[2]) * 0.2))];
          res.quality = Q.measure(file, { box, tile: 0.5, pixel: 0.01, normal: 'auto', minPoints: 200 }).summary;
          res.qualityBox = box;
        }
      } catch (_) {}
      return res;
    }
  };
}

async function runAuto(scanDir, opts) {
  opts = opts || {};
  const t0 = Date.now();
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const onStage = typeof opts.onStage === 'function' ? opts.onStage : () => {};
  const warnings = [];
  const o = Object.assign({}, opts.opt || {}, opts);
  const cancel = opts.cancel;
  const deps = Object.assign(defaultDeps(), opts.deps || {});
  const hooks = opts.hooks || {};
  const stages = [];
  let tmpDir = null, ok = false, result = null;
  try {
    const det = opts.det || detect(scanDir, { depth: o.depth, nearby: o.nearby });
    const P = opts.plan || plan(det, o);
    onProgress(0.005, 'План: ' + P.qualityLabel, { stage: 'plan', mode: P.mode, quality: P.quality });
    if (P.mode === 'nothing') {
      return { ok: false, mode: 'nothing', quality: 'none', error: 'no_data', message: 'В папке нет данных для обработки', detect: det };
    }
    if (isCancelled(cancel)) throw new CancelledError();
    if (P.mode === 'open_ready') {
      const file = det.processed.mapLas.path;
      const v = o.verify === false ? null : await deps.verify({ file, opt: o.verifyOpt || {}, cancel });
      stages.push({ id: 'verify', label: 'Проверка готового облака', ms: Date.now() - t0, progress: 1 });
      onProgress(1, 'Готово: обработанное облако уже в папке', { stage: 'verify' });
      return {
        ok: true, mode: 'open_ready', quality: P.quality, qualityLabel: P.qualityLabel, qualityNote: P.qualityNote,
        path: file, points: v ? v.basic.points : (det.processed.mapLas.points || null), sizeGB: v ? v.basic.sizeGB : det.processed.mapLas.size / 1073741824,
        seconds: { total: (Date.now() - t0) / 1000 }, stages, verify: v, provenance: { kind: 'import-las', source: file, producedBy: det.processed.mapLas.producedBy, sidecar: det.processed.mapLas.sidecar },
        warnings, plan: P, detect: det, engine: ENGINE
      };
    }
    const outPath = P.outPath || path.join(det.root, 'map.las');
    ensureSpace(path.dirname(outPath), Math.min(4 << 30, 1), 'временных файлов', o);
    tmpDir = withTmp(o.tmpDir || path.dirname(outPath));
    const alreadyDone = Array.isArray(o.alreadyDone) ? o.alreadyDone : [];
    let cur = o.startFrom ? path.resolve(String(o.startFrom)) : (det.raw.cloud ? det.raw.cloud.path : null);
    if (o.startFrom && !fs.existsSync(cur)) throw new Error('нет файла, с которого продолжать: ' + cur);
    const emit = (step, f, label, meta) => {
      if (isCancelled(cancel)) throw new CancelledError();
      const g = (step && typeof step.from === 'number') ? step.from + (step.to - step.from) * Math.max(0, Math.min(1, Number(f) || 0)) : Math.max(0, Math.min(1, Number(f) || 0));
      onProgress(g, label, Object.assign({ stage: step ? step.id : 'run', stepFrac: f }, meta || {}));
    };
    const stepList = P.steps.filter((s) => s.id !== 'verify' && !alreadyDone.includes(s.id));
    if (alreadyDone.length) warnings.push('пропущены уже выполненные стадии: ' + alreadyDone.join(', '));
    const found = (id) => P.steps.find((s) => s.id === id);
    let points = null, verify = null, provenance = { kind: 'own-pipeline', engine: 'bim-twin-own' };
    for (const step of stepList) {
      const tS = Date.now();
      onStage({ id: step.id, label: step.label, status: 'start' });
      emit(step, 0, step.label, {});
      let st = null;
      if (step.id === 'convert') {
        const to = path.join(tmpDir, 'convert.las');
        ensureSpace(path.dirname(outPath), (det.processed.potree.size || 0) * 2.6 + (2 << 30), 'конвертации potree', o);
        st = await deps.convert({ potreeDir: det.processed.potree.dir, outPath: to, onProgress: (f, l) => emit(step, f, l || step.label), cancel });
        cur = to; points = st && st.points;
        provenance = { kind: 'import-potree', source: det.processed.potree.dir, converter: 'potree2las' };
      } else if (step.id === 'build') {
        const to = path.join(tmpDir, 'build.las');
        const estPts = (step.maxPoints || 0) > 0 ? step.maxPoints : 0;
        const xbinSize = (det.raw.xbin && det.raw.xbin.size) || 0;
        const est = estPts > 0 ? estPts * 34 * 1.2 : (xbinSize > 0 ? xbinSize * 1.3 : (8 << 30));
        ensureSpace(path.dirname(outPath), Math.max(est, 1 << 30) + (2 << 30), 'сборки облака', o);
        const posesText = fs.readFileSync(det.raw.posesBest.path, 'utf8');
        st = await deps.build({ xbinPath: det.raw.xbin.path, posesText, outPath: to, maxPoints: step.maxPoints, step: step.step, density: step.density, refine: o.trajectoryRefine !== false, onProgress: (f, l, m) => emit(step, f, l || step.label, m), cancel });
        cur = to; points = st && st.points;
        provenance = { kind: 'own-build', source: det.raw.xbin.path, poses: det.raw.posesBest.path, trajectoryRefine: o.trajectoryRefine !== false, build: st };
      } else if (step.id === 'recolor') {
        const to = path.join(tmpDir, 'color.las');
        if (!hooks.recolor && o.pauseAtRecolor) {
          // Декодер кадров живёт в main.js (Electron/WebCodecs) и не сериализуется в worker.
          // Отдаём промежуточное облако наружу, чтобы main.js покрасил его своим photoColorLas и вызвал runAuto ещё раз.
          const pauseOut = path.resolve(o.pauseOutPath || (outPath + '.pre-recolor.las'));
          publish(cur, pauseOut);
          const doneIds = stages.map((s2) => s2.id);
          return { ok: false, paused: true, pausedAt: 'recolor', mode: P.mode, quality: P.quality, intermediatePath: pauseOut,
            done: doneIds, remaining: P.steps.filter((s2) => s2.id !== step.id && s2.id !== 'verify' && !doneIds.includes(s2.id)).map((s2) => s2.id),
            stages, warnings, plan: P, engine: ENGINE };
        }
        if (!hooks.recolor) { warnings.push('цвет по фото пропущен: main.js не передал декодер кадров (хук recolor)'); st = { skipped: true }; }
        else {
          ensureSpace(path.dirname(outPath), (fs.statSync(cur).size * 2.2) + (2 << 30), 'цвета по фото', o);
          const hasSharpenAfter = P.steps.some((s2) => s2.id === 'sharpen');
          const recOpt = (!hasSharpenAfter && P.recolorOptDetail) ? P.recolorOptDetail : (P.recolorOpt || { improve: true, denoise: false, fill: true });
          st = await hooks.recolor({ src: cur, dst: to, xbin: det.raw.xbin.path, posesPath: det.raw.posesBest.path, posesText: fs.readFileSync(det.raw.posesBest.path, 'utf8'), opt: recOpt, onProgress: (f, l) => emit(step, f, l || step.label), cancel });
          if (st && st.ok) { cur = to; provenance.recolor = { engine: 'recolor-core', points: st.points || null, stats: st.stats || null }; }
          else { warnings.push('цвет по фото не удался: ' + String((st && (st.message || st.error)) || 'ошибка')); st = { skipped: true }; }
        }
      } else if (step.id === 'refine') {
        const to = path.join(tmpDir, 'refined.las');
        ensureSpace(path.dirname(outPath), fs.statSync(cur).size * 2.8, 'чистовой обработки', o);
        st = await deps.refine({ src: cur, dst: to, level: step.level, tilePts: (P.profileOpt || {}).tilePts, skipColor: !!step.skipColor, onProgress: (f, l, m) => emit(step, f, l || step.label, m), cancel });
        cur = to; points = st && (st.written || st.points) || points;
        provenance.refine = { engine: 'scan-refine-parallel', noise: st && st.noise, dynamic: st && st.dynamic, moved: st && st.moved, align: st && st.align, colorBalance: st && st.colorBalance, ms: st && st.ms };
      } else if (step.id === 'fill') {
        const to = path.join(tmpDir, 'filled.las');
        ensureSpace(path.dirname(outPath), fs.statSync(cur).size * 2.2, 'уплотнения', o);
        st = await deps.fill({ src: cur, dst: to, gap: step.gap, tilePts: (P.profileOpt || {}).tilePts, maxAddFactor: (P.profileOpt || {}).fillMaxAddFactor, onProgress: (f, l) => emit(step, f, l || step.label), cancel });
        cur = to; points = st && st.written;
        provenance.fill = { engine: 'fill-core', added: st && st.added, ratio: st && st.ratio, ms: st && st.ms };
      } else if (step.id === 'sharpen') {
        const to = path.join(tmpDir, 'sharpened.las');
        ensureSpace(path.dirname(outPath), fs.statSync(cur).size * 1.1 + (1 << 30), 'цветовой доводки', o);
        st = await deps.sharpen({ src: cur, dst: to, opt: Object.assign({ amount: 1.2, edgeRef: 8, satGain: 1.15, radius: 0.006 }, P.sharpenOpt || {}, step), onProgress: (f, l) => emit(step, f, l || step.label), cancel });
        if (st && st.written) { cur = to; points = st.written; }
        provenance.sharpen = { engine: 'color-sharpen-core', written: st && st.written, ms: st && st.ms };
      } else if (step.id === 'densify') {
        const to = path.join(tmpDir, 'densified.las');
        ensureSpace(path.dirname(outPath), fs.statSync(cur).size * 2.4, 'уплотнения по лидару', o);
        const posesText = fs.readFileSync(det.raw.posesBest.path, 'utf8');
        st = await deps.densify({ guidePath: cur, outPath: to, xbinPath: det.raw.xbin.path, posesText, cancel });
        cur = to; points = st && st.written;
        provenance.densify = { engine: 'cloud-densify-core', added: st && st.kept, ms: st && st.ms };
      }
      const ms = Date.now() - tS;
      stages.push({ id: step.id, label: step.label, ms, progress: 1, stats: st && typeof st === 'object' ? summarise(st) : st });
      onStage({ id: step.id, label: step.label, status: 'done', ms });
      emit(step, 1, step.label + ' — готово', {});
    }
    // проверка и публикация
    const vStep = found('verify');
    const tV = Date.now();
    if (cur && o.verify !== false) verify = await deps.verify({ file: cur, opt: o.verifyOpt || {}, cancel });
    if (vStep) stages.push({ id: 'verify', label: vStep.label, ms: Date.now() - tV, progress: 1 });
    if (isCancelled(cancel)) throw new CancelledError();
    emit(vStep, 0.5, 'Сохранение map.las…', {});
    publish(cur, outPath);
    const sidecarPath = writeSidecar(outPath, { mode: P.mode, quality: P.quality, profile: P.profile, points: points || (verify && verify.basic && verify.basic.points) || null, stages: stages.map((s) => ({ id: s.id, ms: s.ms })) });
    emit(vStep, 1, 'Готово', {});
    const st = fs.statSync(outPath);
    ok = true;
    result = {
      ok: true, mode: P.mode, quality: P.quality, qualityLabel: P.qualityLabel, qualityNote: P.qualityNote,
      path: outPath, name: path.basename(outPath), sidecar: sidecarPath, points: points || (verify && verify.basic && verify.basic.points) || null,
      sizeGB: +(st.size / 1073741824).toFixed(2), seconds: { total: (Date.now() - t0) / 1000 },
      stages, verify, provenance, warnings, plan: P, detect: det, engine: ENGINE, tempCleaned: true
    };
    return result;
  } catch (e) {
    if (e instanceof CancelledError || e.cancelled) return { ok: false, cancelled: true, mode: opts && opts.plan ? undefined : undefined, error: 'cancelled', message: 'Обработка отменена', stages, warnings };
    return { ok: false, error: 'pipeline_failed', message: String((e && e.message) || e), stages, warnings };
  } finally {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} }
    void ok;
  }
}

/** Короткая сводка статистики стадии для результата (без гигантских массивов). */
function summarise(st) {
  const out = {};
  for (const k of ['points', 'written', 'added', 'ratio', 'noise', 'dynamic', 'moved', 'recolored', 'tiles', 'ms', 'step', 'trajectoryRefine', 'residualBeforeMm', 'residualAfterMm']) {
    if (st[k] !== undefined) out[k] = st[k];
  }
  return out;
}

module.exports = { detect, plan, runAuto, MODES, QUALITY_PROFILES, verifyLas, ENGINE, CancelledError, defaultDeps };