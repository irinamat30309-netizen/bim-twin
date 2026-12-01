'use strict';
// r254: «идеальное» открытие папки сканера — родное облако Lixel (potree) конвертируется в LAS,
// отсутствие срезов качества при движении, расширенные лимиты покраски.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const READ = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAIN = READ('main.js');
const PRE = READ('preload.js');
const APP = READ('renderer/app.js');
const RC = READ('recolor-core.js');

test('r254: конвертер potree -> LAS есть и подключён к приложению', () => {
  const P = require(path.join(ROOT, 'potree2las.js'));
  assert.equal(typeof P.findPotreeDir, 'function');
  assert.equal(typeof P.potreeToLas, 'function');
  assert.ok(MAIN.includes("require('./potree2las')"), 'main.js не подключает potree2las');
  assert.ok(MAIN.includes("ipcMain.handle('bim:lixelPotreeToLas'"), 'нет IPC конвертации Lixel potree');
  assert.ok(PRE.includes('convertLixelPotree'), 'preload не отдаёт convertLixelPotree');
  assert.ok(APP.includes('__bimConvertPotree'), 'в окне нет авто-конвертации');
});

test('r254: папка сканера и .xbin находят родное облако Lixel и открывают его', () => {
  assert.ok(MAIN.includes('info.potree = { dir: pd, root'), 'openXbin не отдаёт potree-облако');
  assert.ok(MAIN.includes('needsConvert: true'), 'папка сканера не предлагает конвертацию potree');
  assert.ok(APP.includes('r.potree && r.potree.root'), 'xbin-поток не конвертирует potree');
  assert.ok(APP.includes('r.needsConvert && r.dir'), 'папка сканера не конвертирует potree');
});

test('r254: лимиты покраски сняты — дальние точки тоже красятся', () => {
  assert.ok(RC.includes('dMax: 200'), 'dMax не расширен (покраска только вблизи)');
  assert.ok(RC.includes('thetaMax: 1.60'), 'thetaMax не расширен');
  assert.ok(RC.includes('K: 6'), 'K (лучших видов) не увеличен');
  assert.ok(RC.includes('pilotFrames: 240'), 'pilotFrames не увеличен');
  assert.ok(RC.includes('denoiseMaxPts: 600000000'), 'деноиз не рассчитан на большие облака');
});

test('r254: никаких срезов качества при движении мыши', () => {
  assert.ok(APP.includes('motionCap: 0'), 'профиль всё ещё режет точки при движении');
  assert.ok(APP.includes('viewer.setMoveSmart(false)'), 'не отключён «умный» срез при движении');
  assert.ok(APP.includes('viewer.setLOD(false)'), 'не отключён LOD-срез');
  assert.ok(APP.includes('viewer.setMotionPointCap(pr.motionCap || 0)'), 'профиль применяет motionCap');
});

test('r254: высокий режим рендера применяется до размера точки (база профиля не перебивается)', () => {
  const iQuality = APP.indexOf('viewer.setQualityMode(pr.qualityMode)');
  const iBase = APP.indexOf('viewer.setPointBasePx(pr.autoBase)');
  assert.ok(iQuality > 0 && iBase > 0, 'нет вызовов режима/базы точки');
  assert.ok(iQuality < iBase, 'qualityMode применяется после базы точки и перебивает профиль');
});

test('r254b: при вращении лёгкий LOD, в покое полный кадр (60 FPS без видимых срезов)', () => {
  assert.ok(APP.includes('setMotionPointCap(cap)'), 'нет адаптивного потолка при вращении');
  assert.ok(APP.includes('n >= 200000000 ? 20000000'), 'потолок для больших облаков не задан');
  assert.ok(APP.includes('viewer._motionSizeScale = 1.25'), 'сплэт при движении не увеличен');
  assert.ok(APP.includes('motionCap: 0'), 'профиль не должен резать точки в покое');
});
