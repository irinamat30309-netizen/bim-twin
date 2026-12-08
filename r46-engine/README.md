# r46-engine — код обработки сканера из BIM Twin r46 (без изменений)

Источник: D:\BIM-TWIN\ГОТОВЫЙ-ПРОЕКТ-r244\bim-twin-r46 (коммит f7c4565, приложение r46).
Скопировано агентом r46inline для R274, чтобы новое приложение обрабатывало сканер (.xbin) буквально
кодом r46, без отдельного приложения.

Файлы:
- xbin-core.js
- xbin-project.js
- xbin-lidar.js
- xbin-lidar-worker.js
- xbin-refine.js
- recolor-core.js
- recolor-host-preload.js
- recolor-host.html
- scan-refine-core.js
- scan-refine-worker.js
- scan-refine-parallel.js
- scan-refine-tile-worker.js
- dynamic-clean-core.js
- pass-align-core.js
- color-balance-core.js
- renderer/dynamic-voxels.js

Ничего не менялось: это те же байты, что в r46 (см. r46-engine.sha256).

R276 (2026-12-08): по просьбе пользователя в `recolor-core.js` снят лимит дальности фотоцвета —
`DEF.dMax` 35 → 1e9 (точки дальше 35 м от камеры теперь тоже получают цвет; dMin/thetaMax/depthRel не менялись).
Остальной код r46 не менялся; хеш `recolor-core.js` в `r46-engine.sha256` обновлён.
Запуск: r46/xbin-lidar-worker.js (сборка облака 40M + edge), r46/recolor-host-preload.js+recolor-host.html
(цвет по фото кадров, recolor-core.js), r46/scan-refine-worker.js (чистовая обработка scan-refine-core.js).
