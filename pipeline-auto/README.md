# pipeline-auto — свой пайплайн скана для BIM Twin (без Lixel)

Полностью независимый от Lixel путь: пользователь нажимает «Облако → Открыть папку сканера», выбирает папку —
приложение само понимает, что в ней лежит, и выдаёт НАИЛУЧШЕЕ возможное облако. Движок/GUI/headless Lixel
не запускается ни на одном шаге. Уже обработанные данные Lixel используются ТОЛЬКО как файлы (это просто данные).

## Что делает (приоритет)

| режим | качество | когда | что происходит |
|---|---|---|---|
| `open_ready` | **1:1** | в папке (или 1–2 уровня вглубь, или у родителя) есть `map.las` | облако отдаётся как есть, ничего не пересчитывается и не пишется |
| `convert_ready` | **1:1** | есть родное облако `map_potree` / `project_data/model` | свой `potree2las.js` переводит octree в `map.las`: точки и цвет — из файла |
| `build_then_improve` | приближённо | есть только `.xbin` + `project_data/poses.csv` | свой `xbin-lidar` собирает облако (по умолчанию все точки, с уточнением траектории), затем своя доводка |
| `colorize_existing` | приближённо | сырой LAS без цвета + кадры камер `.xbin` | свой цвет по фото (`recolor-core`) + геометрическая доводка |
| `improve_existing` | приближённо | только сырое облако лидара (LAS) | своя чистовая обработка + уплотнение между линиями |
| `nothing` | — | нет данных | понятная ошибка |

Как отличить «1:1» от «приближённо» в UI:

* `result.quality` = `'one-to-one'` — импорт уже обработанных данных как файлов (пересчёта нет);
* `result.quality` = `'approximate'` — своя обработка BIM Twin (приближённо к эталону);
* `result.qualityLabel` / `qualityNote` — готовые строки для карточки/бейджа;
* `result.provenance` = `{kind:'import-las'|'import-potree'|'own-build'|'own-pipeline', ...}`;
* рядом с созданным `map.las` пишется `map.las.bimtwin.json` (sidecar `engine:'bim-twin-own'`): следующее открытие папки
  честно покажет «приближённо», а не «1:1».

## Контракт r268 (финал, обратно совместимо)

### Порядок стадий: ГЕОМЕТРИЯ СНАЧАЛА, ЦВЕТ ПОСЛЕДНИМ

    build (все точки .xbin) → refine (только геометрия) → fill → densify → recolor (по финальному плотному облаку) → color-sharpen → verify

Почему: recolor даёт резкий цвет из 4K-кадров (chroma 4:2:0 — штатное ограничение H.264), но любая стадия
после него (refine, fill, денойз) сглаживает цвет. Поэтому покраска — последняя содержательная стадия,
а color-sharpen — самый последний штрих (только RGB, геометрия не меняется).

* **Сборка из .xbin — ВСЕ точки.** В §plan('ideal')/§plan('normal')§ шаг §build§ получает
  §{maxPoints: 0, step: 1, density: 'all'}§: никакого прореживания. Прореживание — только §speed§ (60 млн).
  Прореживание (106 млн из 637 млн) и было причиной «полос сканера».
* **refine без цветовой обработки, если покраска идёт после.** В шаг refine передаётся §skipColor: true§
  (в runAuto это §opt.refine.color=false, colorBalance=false, degrain=false, speckles=false, passEq=false§):
  цветовой repair/баланс всё равно перезапишется recolor'ом, а время сэкономится.
* **recolor — контракт §plan.recolorOpt§** (r268): §{ improve:true, denoise:false, fill:true,
  chromaBicubic:true, subpixW:0.35, sharpenY:0, detailBoost:0, workers:5, hardwareDecode:false, parallel:true }§.
  §denoise:false§ обязателен: пост-денойз recolor-post усреднял 61.9 из 63.3 млн цветов — это и была причина
  мягкого цвета (LaplacianVar 2 620 против 8 978 у эталона; с §denoise:false§ — 13 661, 152 % эталона).
  §fill:true§ дозаливает серые зоны без потери резкости.
  Если в плане НЕТ стадии §sharpen§, runAuto передаёт §plan.recolorOptDetail§
  §{ ..., sharpenY:0.3, detailBoost:0.7 }§ — детали поднимаются в самом recolor.
* **Стадия §sharpen§ (color-sharpen-core.js)** — последняя: адаптивный локальный контраст/шарпинг цвета
  по 3D-окрестности, меняет только RGB. Опции §plan.sharpenOpt§:
  §{ amount:1.2, edgeRef:8, satGain:1.15, radius:0.006, passes:1 }§; включается в normal/ideal,
  отключается §opt.sharpen:false§.
* **Ветка build из .xbin предпочтительнее синтетики fill.** Если сборка идёт ВСЕМИ точками
  (§step:1/density:'all'§), стадии §fill§ и §densify§ в план НЕ добавляются: облако уже плотнее эталона
  (637 млн против 271 млн у Lixel). §fill§ остаётся только путям без .xbin (§improve_existing§/§colorize_existing§).
* **Пауза на recolor (pauseAtRecolor) теперь перед почти-финалом:** в §res.paused=true§ приходят
  §intermediatePath§ (плотное облако без цвета), §done:['build','refine', ...]§, §remaining:['sharpen']§.
  main.js красит §intermediatePath§ своим §photoColorLas§ с §plan.recolorOpt§ и вызывает
  §runAuto(dir, { opt:{startFrom: colored, alreadyDone: done.concat('recolor')}, hooks:{} })§ — выполнится
  только §sharpen§ и §verify§.
* **Контракт хука цвета:** §hooks.recolor({ src, dst, xbin, posesPath, posesText, opt, onProgress, cancel })§,
  где §opt§ — это ровно §plan.recolorOpt§ (или §recolorOptDetail§). Прокинуть в §photoColorAuto/photoColorLas§.

## Стадии плана (id / что делает / чем настраивается)

| id | когда | модуль | ключевые опции |
|---|---|---|---|
| build | build_then_improve | xbin-lidar.js | §maxPoints:0, step:1, density:'all'§ (ВСЕ точки), §refine:true§ — уточнение траектории |
| refine | все own-режимы | scan-refine-parallel | §noise strong/max, thin, align§; §skipColor:true§, если покраска после |
| fill | режимы без .xbin (и явный §opt.fill§) | pipeline-auto/fill-core.js | §gap 3.5 мм, maxAddFactor 2.0§; targeted gap-fill: §maxGap:0.016, maxAddFactor:0.3§ |
| densify | профиль ideal без build-all | cloud-densify-core | точки сырого .xbin в пустые ячейки |
| recolor | есть кадры .xbin + хук main.js | recolor-core/parallel/post | §plan.recolorOpt§ (§denoise:false, fill:true§) |
| sharpen | normal/ideal | pipeline-auto/color-sharpen-core.js | §plan.sharpenOpt§ |
| verify | всегда | pipeline-auto/verify.js | — |

## API (Node, без Electron)

```js
const PA = require('./pipeline-auto');

const det  = PA.detect(scanDirOrFile, { depth: 2, nearby: 'parent' });
const plan = PA.plan(det, { profile: 'ideal' });   // speed | normal | ideal
console.log(plan.mode, plan.quality, plan.steps);

const res = await PA.runAuto(scanDirOrFile, {
  onProgress: (f, label, meta) => { /* 0..1, стадия в meta.stage */ },
  onStage: (s) => { /* {id,label,status:'start'|'done',ms} */ },
  cancel: { get cancelled() { return userPressedCancel; } },   // или () => boolean, или AbortSignal
  hooks: { recolor },            // ОБЯЗАТЕЛЬНО для цвета по фото: декодер кадров живёт в main.js (Electron/WebCodecs)
  opt: { profile: 'ideal', outPath: null, verify: true, trajectoryRefine: true }
});
// res = { ok, mode, quality, qualityLabel, path (map.las), points, sizeGB,
//         seconds:{total}, stages:[{id,label,ms}], verify, provenance, warnings, tempCleaned }
```

* `detect()`/`plan()` — дешёвые (только заголовки файлов): можно звать на каждый выбор папки, чтобы показать «что будет» до запуска.
* `runAuto()` всегда убирает временные файлы (в `finally`), пишет `map.las` атомарно (`.part` + `rename`).
* Память/место: перед тяжёлыми стадиями оценивается свободное место; при нехватке — понятная ошибка, а не падение.
* Тяжёлые стадии (`build`, `refine`, `fill`) синхронно блокируют поток: в `main.js` их нужно запускать в `worker_threads` —
  готовый `pipeline-auto/worker.js` принимает `{dir, opt}` и шлёт `progress`/`stage`/`result` сообщения.

### Хук цвета по фото (recolor)

Декодер кадров (H.264 → I420) в проекте — `recolor-host-preload.js` (WebCodecs в скрытом окне Electron).
`pipeline-auto` его не тянет, чтобы оставаться чистым Node. Контракт хука:

```js
async function recolor({ src, dst, xbin, posesPath, posesText, onProgress, cancel }) {
  // main.js: то же, что photoColorLas/photoColorAuto внутри main.js (runPhotoRecolor + recolor-parallel + recolor-post)
  return { ok: true, path: dst, points, stats };   // dst — LAS с цветом по фото
}
```

Без хука шаг `recolor` пропускается с предупреждением — геометрия всё равно обрабатывается.

## CLI (прототип без GUI)

```
node pipeline-auto/cli.js "D:\Skan\port\fasadamosova" --plan-only            # что будет сделано и почему
node pipeline-auto/cli.js "D:\Skan\port\fasadamosova" --profile ideal --json out.json
node pipeline-auto/cli.js "D:\Тест 3\тест3" --profile normal --out D:\out\map.las
```

В CLI шаг `recolor` честно пропускается (нет WebCodecs). Полный цвет по фото — только из `main.js` через хук.

## Тесты

```
node --test "pipeline-auto/test/*.test.js"      # 26 тестов, 0 fail (на этом Node каталог раннер не принимает)
```

## Свои модули в пайплайне

| стадия | модуль | что делает |
|---|---|---|
| сборка из .xbin | `xbin-lidar.js` | лидар + мотор + IMU + траектория; `maxPoints:0` — все точки (без прореживания) |
| уточнение траектории | `xbin-refine.js` (через `build{refine:true}`) | аналог глобальной оптимизации: остаточная ошибка до/после |
| цвет по фото | `recolor-core.js` (+`recolor-parallel.js`, `recolor-post.js`) | K лучших видов на точку, отбраковка окклюзий/бликов, баланс кадров |
| чистка/сведение проходов | `scan-refine-core.js` / `scan-refine-parallel.js` | шум, тонкие поверхности, pass-align, баланс цвета, degrain |
| уплотнение между линиями | `pipeline-auto/fill-core.js` (**новый**) | добавление точек в плоскости поверхности (мосты между строками сканера) |
| уплотнение по сырому лидару | `cloud-densify-core.js` | точки сырого .xbin прижимаются к плоскости готового облака, только в пустые ячейки |
| конвертация potree | `potree2las.js` | map_potree/project_data model → LAS 1:1 |
| проверка | `pipeline-auto/verify.js` | точки/габариты/время/цвет/плотность |