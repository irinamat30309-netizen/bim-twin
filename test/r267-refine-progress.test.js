'use strict';
// r267: чистовая обработка не «залипает» на 99 % перед уплотнением по лидару.
// Причина: общий прогресс плиток считался по времени (elapsed/(elapsed+eta)) без учёта доли уплотнения (pRef=0.75),
// к концу плиток доходил до 99,9 %, и монотонная защёлка отбрасывала весь прогресс уплотнения (0,77→1,0):
// карточка 35+ минут показывала «Обработка плиток… 100%», 99 % и ETA «0:28» (фасад 254,9M, 8,7 ГБ опоры + .xbin).
// Теперь плитки укладываются строго в долю pRef, у уплотнения своя доля и срок, а heartbeat обновляет карточку.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const RP = require('../scan-refine-parallel');
const XL = require('../xbin-lidar');
const SC = require('./helpers/xbin-scene');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('r267: доли прогресса — подготовка ≤0.11, плитки до base+(1-base)·pRef, уплотнение забирает остаток', () => {
  // подготовка: 0.08..0.11 (движущиеся уже отдали 0..0.08)
  assert.strictEqual(RP.mapPrepareProgress(0.08, 0), 0.08);
  assert.ok(Math.abs(RP.mapPrepareProgress(0.08, 0.45) - 0.11) < 1e-12);
  assert.ok(Math.abs(RP.mapPrepareProgress(0.08, 1) - 0.11) < 1e-12);
  // плитки с уплотнением: потолок 0.08+0.92·0.75 = 0.77 (раньше время уводило их к 0.999)
  const ceil = 0.08 + 0.92 * 0.75;
  assert.ok(Math.abs(RP.mapTilesProgress(0.08, 0.75, 600000, 0, 1) - ceil) < 1e-12);
  assert.ok(RP.mapTilesProgress(0.08, 0.75, 60000, 600000, 0.1) < ceil);
  // без уплотнения: потолок 1.0 (поведение r193 сохраняется)
  assert.ok(Math.abs(RP.mapTilesProgress(0.08, 1, 600000, 0, 1) - 1) < 1e-12);
  // уплотнение: 0.77 → 1.0, строго выше потолка плиток
  assert.ok(Math.abs(RP.mapDensifyProgress(0.08, 0.75, 0) - ceil) < 1e-12);
  assert.ok(Math.abs(RP.mapDensifyProgress(0.08, 0.75, 1) - 1) < 1e-12);
  assert.ok(RP.mapDensifyProgress(0.08, 0.75, 0.5) > ceil);
  // срок стадии по её доле и прошедшему времени
  assert.strictEqual(RP.etaFromFraction(0.5, 60000), 60000);
  assert.strictEqual(RP.etaFromFraction(0.25, 60000), 180000);
  assert.strictEqual(RP.etaFromFraction(0, 60000), null);
  assert.strictEqual(RP.etaFromFraction(1, 60000), null);
});

test('r267: прогресс плиток больше не «съедает» долю уплотнения (регрессия защёлки 99,9 %)', () => {
  // как в рабочем потоке: доля уплотнения 0,75; к концу плиток eta=0 и frac=1
  const base = 0.08, pRef = 0.75;
  const seq = [];
  for (const [el, eta, fr] of [[120000, 900000, 0.05], [480000, 420000, 0.5], [900000, 0, 1]]) seq.push(RP.mapTilesProgress(base, pRef, el, eta, fr));
  assert.ok(seq[0] < seq[1] && seq[1] < seq[2], 'плитки растут: ' + JSON.stringify(seq));
  assert.ok(seq[2] < 0.78, 'к концу плиток прогресс ≤ 0.78, а не 0.999: ' + seq[2]);
  // дальше уплотнение: его сообщения строго выше последнего плиточного и доходят до конца
  const d = [0, 0.25, 0.5, 0.75, 1].map(f => RP.mapDensifyProgress(base, pRef, f));
  assert.ok(d[0] >= seq[2] - 1e-12);
  for (let i = 1; i < d.length; i++) assert.ok(d[i] > d[i - 1], 'уплотнение растёт: ' + JSON.stringify(d));
  assert.ok(Math.abs(d[4] - 1) < 1e-12);
  // реальные числа прогона фасада (254,9M, 13 мин плиток, 2091 с общего времени к жалобе): старая формула
  // elapsed/(elapsed+eta) при eta≈7 с давала 0,991 — выше почти всего уплотнения (0,75→1,0), монотонная защёлка
  // отбрасывала его сообщения; новая формула укладывает плитки в 0,75..0,78, и уплотнение видно с первого сообщения.
  const oldTilesEnd = 900 / (900 + 7);                        // elapsed 900 с к концу плиток, ETA плиток 7 с
  assert.ok(oldTilesEnd > 0.98, 'старая формула уходила к 99 %: ' + oldTilesEnd);
  // всё уплотнение 0,75→0,9375 было ниже старой защёлки (0,992): его сообщения отбрасывались целиком,
  // видимым оставался только финальный «готово» — уже после того, как пользователь закрыл зависшее приложение
  const oldSuppressed = d.filter(v => v < oldTilesEnd - 1e-9).length;
  assert.strictEqual(oldSuppressed, 4, 'доля уплотнения ниже старой защёлки: ' + oldTilesEnd);
  const newTilesEnd = RP.mapTilesProgress(base, pRef, 900000, 7000, 0.99);
  assert.ok(newTilesEnd < 0.79, 'новая формула держит плитки в доле pRef: ' + newTilesEnd);
  assert.ok(d.filter(v => v > newTilesEnd).length >= 3, 'после фикса прогресс уплотнения виден: ' + JSON.stringify({ newTilesEnd, d }));
});

test('r267: worker укладывает плитки в долю pRef, heartbeat и срок стадии проброшены в карточку', () => {
  const w = read('scan-refine-worker.js');
  assert.match(w, /RP\.mapTilesProgress/);
  assert.match(w, /RP\.mapPrepareProgress/);
  assert.match(w, /RP\.mapDensifyProgress/);
  assert.match(w, /RP\.etaFromFraction/);
  assert.match(w, /setInterval\(/, 'heartbeat');
  assert.match(w, /прошло /, 'подпись heartbeat с прошедшим временем');
  assert.match(w, /etaMs/, 'срок стадии уходит в окно');
  // общая доля плиток больше не считается «время/(время+ETA)» без поправки на pRef
  assert.doesNotMatch(w, /overall = eta > 0 \? elapsed \/ \(elapsed \+ eta\)/);
  // явная подпись финальной сборки LAS (сброс 8,7 ГБ + заголовок) — не «Обработка плиток… 100 %»
  assert.match(read('scan-refine-parallel.js'), /'Сборка LAS…'/);
  // main.js пробрасывает etaMs в окно, preload/окно его принимают
  assert.match(read('main.js'), /sendProg\(pBase \+ \(1 - pBase\) \* \(Number\(m\.progress\) \|\| 0\), m\.label, m\.etaMs\)/);
  assert.match(read('preload.js'), /callback\(payload\.progress, payload\.label, payload\.etaMs\)/);
  assert.match(read('renderer/lixel-tools-ext.js'), /function \(f, lab, etaMs\) \{ setPct\(0\.02 \+ 0\.97 \* f, lab \|\| 'Обработка…', etaMs\)/);
  const modes = read('renderer/ui/modes.js');
  assert.match(modes, /stageEtaMs/);
  assert.match(modes, /stop\.set = function \(f, text, etaMs\)/);
});

test('r267: worker с уплотнением по .xbin — после плиток идут стадии «Уплотнение…» и прогресс растёт (не 99 % навсегда)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r267-'));
  try {
    const xbin = path.join(dir, 's.xbin'); SC.makeXbin(xbin, { secs: 2 });
    const poses = SC.posesCsv(SC.T0, SC.T0 + 2.2);
    const built = path.join(dir, 'built.las'); XL.build(xbin, poses, built, { step: 4, maxPoints: 1e9 });
    // + 400 «дальних» колонок 1 м (широкое облако): при tileMax=2 получается 400+ плиток — как на фасаде 254,9M
    // (64–425 плиток), где старая формула прогресса по времени уходила к 0,998 и защёлка съедала уплотнение
    const L = SC.readLas(built), pts = L.pts.map(p => ({ x: p.x, y: p.y, z: p.z, t: p.t, c: [p.g, p.g, p.g] }));
    for (let c = 0; c < 400; c++) for (let k = 0; k < 3; k++) pts.push({ x: 40 + c + k * 0.02, y: 2, z: 0.5 + k * 0.01, t: SC.T0 + (c % 20) * 0.1, c: [30000, 30000, 30000] });
    const src = path.join(dir, 'g.las'); SC.writeLas(src, pts);
    SC.markAsPlainLas(src);                       // как у облака, сохранённого после прежней обработки: уплотнение разрешено
    const tmpDir = path.join(dir, 'work'); fs.mkdirSync(tmpDir);
    fs.writeFileSync(path.join(tmpDir, 'xbin-source.txt'), xbin);
    const out = path.join(tmpDir, 'out.las');
    const messages = [];
    // много мелких плиток (как 64–425 плиток на фасаде 254,9M): именно тогда прогресс плиток по времени уходил к 0,998,
    // и старая защёлка съедала весь прогресс уплотнения
    const worker = new Worker(path.join(ROOT, 'scan-refine-worker.js'), { workerData: {
      src, out, tmpDir, posesText: poses, dynOpt: {},
      opt: { noise: true, noiseLevel: 'normal', thin: false, color: false, align: true, colorBalance: false, dynamic: false, densify: true,
        tileMax: 2, threads: 1, _tileMaxFixed: true } } });
    const result = await new Promise((resolve, reject) => {
      worker.on('message', m => { if (!m) return; if (m.type === 'progress') messages.push(m); else if (m.type === 'result') resolve(m.result); });
      worker.on('error', reject);
    });
    try { await worker.terminate(); } catch (_) {}
    assert.ok(result && result.ok, 'worker: ' + JSON.stringify(result));
    assert.ok(result.stats, 'stats есть');
    assert.ok(result.stats.densify, 'уплотнение выполнено (' + (result.densifyWarning || 'нет stats.densify') + ')');
    assert.ok(result.stats.densify.added > 0, 'добавлены точки: ' + JSON.stringify(result.stats.densify));
    const labels = messages.map(m => String(m.label || ''));
    const dens = messages.filter(m => /Уплотнение/.test(String(m.label || '')));
    assert.ok(dens.length > 0, 'прогресс уплотнения доходит до окна (без фикса отбрасывался защёлкой 99,9 %): ' + labels.slice(-5).join(' | '));
    let prev = -1;
    for (const m of messages) { assert.ok(Number(m.progress) >= prev - 1e-9, 'монотонный прогресс: ' + prev + ' → ' + m.progress); prev = Number(m.progress); }
    const tiles = messages.filter(m => /Обработка плиток/.test(String(m.label || '')));
    assert.ok(tiles.length > 20, 'плиток много (как на реальном облаке): ' + tiles.length);
    const tile = tiles.map(m => m.progress);
    assert.ok(Math.max(...tile) <= 0.76, 'плитки не выходят за долю pRef: ' + Math.max(...tile));
    const dp = dens.map(m => m.progress);
    assert.ok(Math.min(...dp) >= 0.74, 'уплотнение начинается после плиток: ' + Math.min(...dp));
    assert.ok(Math.max(...dp) > 0.9, 'уплотнение доходит до конца: ' + Math.max(...dp) + ' / ' + JSON.stringify(dp.slice(0, 10)));
    // стадии реального уплотнения: раскладка опоры по времени, оглавление .xbin и/или точки сырого лидара
    const dl = dens.map(m => String(m.label || ''));
    assert.ok(dl.some(l => /Уплотнение: раскладка облака по времени/.test(l)), 'стадия раскладки опоры: ' + JSON.stringify(dl.slice(0, 8)));
    assert.ok(dl.some(l => /Уплотнение: (оглавление \.xbin|точки сырого лидара|готово)/.test(l)), 'стадия .xbin/точек сырого лидара: ' + JSON.stringify(dl.slice(0, 10)));
    // ETA стадии: у уплотнения свой срок по фактической скорости — окно не должно получать «замороженный» 0:28
    const etaNums = dens.map(m => m.etaMs).filter(v => typeof v === 'number' && isFinite(v) && v >= 0);
    assert.ok(etaNums.length > 0, 'в сообщениях уплотнения есть etaMs: ' + JSON.stringify(dens.slice(0, 5).map(m => ({ p: m.progress, l: m.label, e: m.etaMs }))));
    assert.ok(etaNums.every(v => v <= 24 * 3600 * 1000), 'ETA стадии — разумное число: ' + Math.max(...etaNums));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});