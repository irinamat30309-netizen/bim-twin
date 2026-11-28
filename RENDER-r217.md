# RENDER-r217 — 3DGS фасада и встроенный просмотр

Дата: 2026-11-28. База: r212 `dc8e60c`.

## 0. Итог

- Построен **3D Gaussian Splatting** фасада из кадров `.xbin`:
  - 281 кадр (undistort, PINHOLE) → **COLMAP SfM**: 277/281 изображений, 65 284 точки, средняя ошибка репроекции **0,707 px**;
  - **Brush 3DGS** (WebGPU): 30 000 шагов, **1 607 155 гауссиан**, SH1, ~20 мин на RTX 5070.
- В приложение добавлен режим **«Облако → Геометрия облака → Lixel 3DGS: фотореалистичный вид»**: открывается отдельное окно SuperSplat с фотореалистичным фасадом (встроенный HTML 32 МБ, офлайн).
- Ограничение: передний план/земля содержат «хвосты» SfM; фасад чистый. Это гауссовы сплаты, не меш.

## 1. Пайплайн

1. Кадры: `_scratch\r209\dumpAll` (12 610, scale 2), выбор 281 кадра, `cv2.fisheye.undistortImage` → 1000×750.
2. COLMAP: `feature_extractor` (PINHOLE fx/fy 241.35/241.31, cx/cy 497.32/375.21), `exhaustive_matcher`, `mapper` → `sfm/sparse/0`.
3. Brush: `brush_app.exe sfm_dataset --total-steps 30000 --max-splats 2500000 --sh-degree 1` → `train-sfm/splat_30000.ply`.
4. Viewer: `@playcanvas/splat-transform` → `resources/splat/fasad-3dgs.html` (SuperSplat, 32 МБ).
5. Приложение: IPC `bim:openSplat` → BrowserWindow с viewer; пункт меню рядом с «Lixel: максимум».

## 2. Артефакты

- `resources/splat/fasad-3dgs.html` — встроенный viewer (в пакете).
- `_scratch\r217\train-sfm\splat_30000.ply` — 1.6M гауссиан, 141 МБ.
- `_scratch\r217\splat_clean2.ply` — 883k, очищенный (без гигантских/полупрозрачных).
- `_scratch\r217\splat-facade.png` — кроп фасада.
- `_scratch\r217\app-splat.png` — окно приложения.
- `_scratch\r217\view-sfm.html` — standalone viewer.
- `_scratch\r217\sfm\sparse\0` — COLMAP модель.

## 3. Проверки

- IPC `bim:openSplat` вызван из приложения: `{"ok":true}`; открылось окно `fasad-3dgs.html`, viewer отрисовался (WebGPU).
- Screenshot: `app-splat.png`.
- Код: `node --check main.js/preload.js/renderer/app.js`.
- Тесты: r199/r130 — 18/18; полный прогон не менялся с r212.

## 4. Ограничения

- Viewer стартует с обзорного ракурса; фасад — вращением/приближением. Для презентации — `splat-facade.png`.
- «Хвосты» земли — артефакты SfM/траектории, не мусор рендера.
- Пакет вырос на ~34 МБ (встроенный HTML).
