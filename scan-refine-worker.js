'use strict';
// Фоновый поток: чистовая обработка скана в новый LAS (scan-refine-core.js), при наличии траектории — с удалением движущихся объектов.
const { parentPort, workerData } = require('node:worker_threads');
const R = require('./scan-refine-core');
const RP = require('./scan-refine-parallel');   // ревизия 45: плитки — на всех ядрах
const D = require('./dynamic-clean-core');
const CB = require('./color-balance-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Ревизия 51: файл сканера .xbin для уплотнения по сырому лидару (cloud-densify-core): opt.xbinPath, путь от «Цвета по фото»
 * (xbin-source.txt во временной папке) или .xbin рядом с облаком. Облако, собранное из самого .xbin, не уплотняется.
 */
function densifySource(src, tmpDir, o) {
  if (o.densify === false || o.noiseLevel === 'inspect') return null;   // подготовка к контролю отклонений — без новых точек
  try { const fd = fs.openSync(src, 'r'), h = Buffer.alloc(64); fs.readSync(fd, h, 0, 64, 26); fs.closeSync(fd); if (/xbin-lidar/.test(h.toString('latin1'))) return null; } catch (_) { return null; }
  const ok = (f) => { try { return f && fs.statSync(f).isFile() && /\.xbin$/i.test(f) ? f : null; } catch (_) { return null; } };
  let f = ok(o.xbinPath);
  if (!f && tmpDir) { try { f = ok(fs.readFileSync(path.join(tmpDir, 'xbin-source.txt'), 'utf8').trim()); } catch (_) {} }
  if (!f && (!tmpDir || path.resolve(path.dirname(src)) !== path.resolve(tmpDir))) { try { f = ok(require('./xbin-core').findNear(path.resolve(src))); } catch (_) {} }
  return f;
}
(async () => {
  let hb = null;
  try {
    const { src, out, tmpDir, posesText, dynOpt, opt } = workerData || {};
    const startedAt = Date.now();
    // r267: прогресс карточки «Чистовая обработка». Доли стадий: движущиеся 0..0.08, подготовка 0.08..0.11,
    // плитки base..base+(1-base)*pRef (pRef=0.75, если после плиток будет уплотнение по лидару), уплотнение — остаток.
    // Раньше общий прогресс плиток считался как elapsed/(elapsed+eta) без поправки на pRef: к концу плиток он доходил
    // до 99,9 %, и монотонная защёлка отбрасывала весь прогресс уплотнения (0,77→1,0). На фасаде 254,9M карточка
    // стояла на 99 % с ETA «0:28» всё время уплотнения (25+ мин: копирование/раскладка 8,7 ГБ и обработка .xbin).
    let lastOverall = 0, lastP = -1, lastLabel = '', lastEtaMs = null, lastRealAt = Date.now();
    const post = (payload) => { try { parentPort.postMessage(payload); } catch (_) {} };
    const emit = (fv, label, etaMs) => {
      lastOverall = fv; if (label) lastLabel = label;
      if (etaMs === null || (typeof etaMs === 'number' && Number.isFinite(etaMs) && etaMs >= 0)) lastEtaMs = etaMs;
      const msg = { type: 'progress', progress: fv, label: lastLabel };
      if (etaMs !== undefined) msg.etaMs = lastEtaMs;
      post(msg);
    };
    const send = (f, label, etaMs) => {
      const fv = Math.max(lastOverall, Math.min(0.999, Number(f) || 0));
      const p = Math.floor(fv * 400);
      // r267: смена подписи стадии («Сборка LAS…») видна в карточке, даже если доля не изменилась
      if (p === lastP && (!label || label === lastLabel)) { lastOverall = fv; return; }   // та же доля — не спамим, но монотонность держим
      lastP = p; lastRealAt = Date.now();
      emit(fv, label, etaMs);
    };
    // r267: heartbeat — если новые доли не приходят дольше 10 с (долгая плитка, оглавление .xbin, запись LAS),
    // карточка всё равно обновляется подписью «прошло 12:34», чтобы ожидание не выглядело зависанием.
    const fmtElapsed = (ms) => { const s = Math.max(0, Math.round((Number(ms) || 0) / 1000)), m = Math.floor(s / 60); return m + ':' + String(s % 60).padStart(2, '0'); };
    hb = setInterval(() => {
      const now = Date.now();
      if (now - lastRealAt < 10000) return;
      lastRealAt = now;
      const baseLabel = String(lastLabel || 'Обработка…').replace(/ · прошло \d+:\d\d$/, '');
      post({ type: 'progress', progress: lastOverall, label: baseLabel + ' · прошло ' + fmtElapsed(now - startedAt) });
    }, 2000);
    if (hb && typeof hb.unref === 'function') hb.unref();
    const o = Object.assign({}, opt || {}, { tmpDir });
    let dynWarning = null, dynStats = null, base = 0;
    o.dynamic = null;
    // ревизия 48: насыщенность как у Lixel Studio на фасаде с двором (0,73; в scan-refine-core по умолчанию 0,8); colorBalanceOpt переопределяет
    // ревизия 49: облако после «Цвета по фото» (opt.photoColor из main.js) — своя насыщенность, снимки камер пестрее карты сканера
    o.colorBalanceOpt = Object.assign({ saturation: o.photoColor ? CB.LIXEL_SATURATION_PHOTO : CB.LIXEL_SATURATION }, o.colorBalanceOpt || {});
    o.posesText = posesText || null;   // ревизия 21: траектория и для сведения проходов (поворот вокруг положения сканера)
    // ревизия 19: движущиеся объекты и без траектории — по «следам» во времени точек LAS
    if (opt && opt.dynamic) {
      try {
        const tDyn = Date.now();
        // r194: для больших облаков — быстрый профиль dynamic (воксель/лучи/блоки), точный — явной опцией.
        let dynOptUse = dynOpt || {};
        try { const fdH = fs.openSync(src, 'r'); const HH = R.readHeader(fdH); fs.closeSync(fdH); dynOptUse = D.autoProfile(HH && HH.n, Object.assign({ dynProfile: o.dynProfile }, dynOptUse)); } catch (_) {}
        o._dynProfile = dynOptUse.profile || null;
        const profTag = dynOptUse.profile === 'fast' ? ' (быстро)' : '';
        // r193: динамика обычно минуты, плитки — десятки минут; не отдаём ей 40 % прогресса,
        // иначе «общий 68 %» при плитках 4 % и ETA расходятся. Отводим динамике 0..0.08.
        const v = D.detect(src, posesText || null, dynOptUse, (f, l) => send(0.08 * f, 'Движущиеся объекты' + profTag + ': ' + D.stageLabel(l).toLowerCase()));
        o.dynamic = { sets: v.sets }; dynStats = v.stats;
        dynStats = dynStats || {}; dynStats.ms = Date.now() - tDyn; dynStats.profile = dynOptUse.profile || 'normal';
      } catch (e) { dynWarning = String((e && e.message) || e); }
      base = 0.08;
    }
    const xbin = posesText ? densifySource(src, tmpDir, o) : null, pRef = xbin ? 0.75 : 1;
    // r267: карта стадий — подготовка и плитки укладываются в свои доли (pRef), поэтому прогресс уплотнения,
    // который идёт ПОСЛЕ плиток, всегда виден и не упирается в защёлку 99,9 %.
    const prog = (f, l, meta) => {
      try {
        if (meta && meta.stage === 'tiles') {
          const etaMs = Number(meta.etaMs) || 0;
          send(RP.mapTilesProgress(base, pRef, Date.now() - startedAt, etaMs, meta.frac), l, pRef >= 1 && etaMs > 0 ? etaMs : null);
        } else if (meta && meta.stage === 'prepare') {
          // подготовка забирает ещё ≤0.03 (всего ≤0.11); плитки — по фактическому времени (см. RP.mapTilesProgress)
          send(RP.mapPrepareProgress(base, meta.frac), l, null);
        } else {
          send(base + (1 - base) * pRef * (Number(f) || 0), l, null);
        }
      } catch (_) { send(base + (1 - base) * pRef * (Number(f) || 0), l, null); }
    };
    let st, parallelWarning = null;
    try { st = await RP.refineParallel(src, out, o, prog); }
    catch (e) {   // пул потоков не поднялся — пробуем мельче плитки и снова все ядра (не один поток!)
      parallelWarning = String((e && e.message) || e);
      const cpu = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 4;
      const retry = Object.assign({}, o, { _tileMaxFixed: false, tileMax: 600000, threads: Math.max(2, Math.min(8, cpu - 1)) });
      try { st = await RP.refineParallel(src, out, retry, prog); }
      catch (_) { st = R.refine(src, out, o, prog); }
    }
    // ревизия 51: уплотнение по сырому лидару — пустоты между точками карты заполняются точками лидара, прижатыми к поверхности
    let densifyWarning = null;
    if (xbin && st) {
      const dOut = out + '.dense.las';
      try {
        const size = fs.statSync(out).size; let free = Infinity;
        try { const sf = fs.statfsSync(path.dirname(out)); free = Number(sf.bavail) * Number(sf.bsize); } catch (_) {}
        if (Number.isFinite(free) && free < size * 2.8) throw new Error('не хватает места на диске (нужно около ' + (size * 2.8 / 1073741824).toFixed(1) + ' ГБ)');
        const tDen = Date.now();
        // r267: у уплотнения своя доля (pRef..1) и свой срок по фактической скорости — карточка показывает стадию и «осталось».
        const DN = await require('./cloud-densify-core').densifyLas(out, dOut, { xbinPath: xbin, posesText }, Object.assign({ tmpDir: tmpDir || path.dirname(out) }, o.densifyOpt || {}),
          (f, l) => { const done = Math.max(0, Math.min(1, Number(f) || 0)); send(RP.mapDensifyProgress(base, pRef, done), l, RP.etaFromFraction(done, Date.now() - tDen)); });
        fs.renameSync(dOut, out);
        st.densify = { added: DN.added, points: DN.points, raw: DN.raw, threads: DN.threads, ms: DN.ms, xbin: path.basename(xbin) };
        st.written = DN.points;
      } catch (e) { densifyWarning = String((e && e.message) || e); try { fs.rmSync(dOut, { force: true }); } catch (_) {} }
    }
    try { clearInterval(hb); } catch (_) {}
    parentPort.postMessage({ type: 'result', result: { ok: true, stats: st, dynStats, dynWarning, parallelWarning, densifyWarning } });
  } catch (e) {
    try { clearInterval(hb); } catch (_) {}
    parentPort.postMessage({ type: 'result', result: { ok: false, error: String((e && e.message) || e) } });
  }
})();
