const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
// GPU: задействовать дискретную видеокарту (напр. RTX) на полную и снять блокировки WebGL
try {
  app.commandLine.appendSwitch('force_high_performance_gpu');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
} catch (e) { /* no-op */ }
const path = require('path');
const osNative = require('node:os');
const { pathToFileURL, fileURLToPath } = require('url');
const fs = require('fs');
const crypto = require('crypto');
const { createPendingCloudStore } = require('./pending-clouds');
const { Worker } = require('worker_threads');
const { parseIFC, mapIfcType } = require('./db/ifcImport');
const parsers = require('./ai/parsers');
const ocrmod = require('./ai/ocr');
const verify = require('./ai/verify');
const llm = require('./ai/llm');
const report = require('./ai/report');
const cloud = require('./las-node');
const cloudSegments = require('./cloud-segments');
const potree2las = require('./potree2las');   // r254: Lixel potree -> LAS для «папки сканера»
const APP_CFG = require('./app-config');
const { writePlyBinaryToDisk: writePlyBinaryToDiskImpl } = require('./pointcloud-ply-io');
const octreeStore = require('./renderer/octree-store');
const e57 = require('./renderer/e57-stations');
const { PTXStreamValidator } = require('./renderer/ptx-stream-validator');
const { atomicWriteFileSync, atomicWriteJsonSync } = require('./db/atomic-file');
const { CloudAutosaveStore } = require('./db/cloud-autosave');
const storagePaths = require('./storage-paths');   // ревизия 38: папка проекта на любом диске
const {
  PathGrantRegistry,
  canonicalExistingFile,
  canonicalExistingDirectory,
  canonicalPlannedFile,
  decodeBase64Strict,
  hasAllowedExtension,
  isPathInside
} = require('./security/file-access');
const {
  MAX_PIPELINE_BYTES,
  inspectPdalPipeline,
  bindPdalFile,
  assertPdalFilesBound
} = require('./security/pdal-policy');
const {
  writeSyncBundle,
  readSyncBundleToStage,
  installStagedFiles
} = require('./sync-bundle');
const {
  protectSettingsPatch,
  revealSettings,
  migrateLegacySettings,
  publicSettings
} = require('./security/secret-settings');
const {
  assessOctreeBuildMemory,
  assessOctreeBuildDiskSpace,
  assessOutOfCoreOctreeMemory,
  assessOutOfCoreOctreeDiskSpace,
  formatMiB: formatResourceMiB
} = require('./octree-resource-budget');

let octreeCleanupOnQuit = function () {};
// Ревизия 55: путь к облаку, переданному при запуске (аргумент командной строки / «Открыть с помощью»).
// Окно забирает его само, когда рабочая область готова (bim:takePendingOpen) — так не бывает гонки с загрузкой окна.
let pendingOpen = null;
let preloadedCloudHead = null;   // r155: {path,bbox,count,meta} — заголовок облака из argv, прочитан до окна

function currentAvailableMemoryBytes() {
  const candidates = [];
  try {
    if (typeof process.availableMemory === 'function') {
      const value = Number(process.availableMemory());
      if (Number.isFinite(value) && value >= 0) candidates.push(value);
    }
  } catch (_) {}
  try {
    const value = Number(osNative.freemem());
    if (Number.isFinite(value) && value >= 0) candidates.push(value);
  } catch (_) {}
  return candidates.length ? Math.min.apply(null, candidates) : null;
}

function currentAvailableDiskBytes(directory) {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const stats = fs.statfsSync(directory);
    const freeBlocks = Number(stats && stats.bavail);
    const blockSize = Number(stats && stats.bsize);
    const bytes = freeBlocks * blockSize;
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch (_) {
    return null;
  }
}
// Белый список расширений для bim:readPicked — читаем только файлы моделей/облаков/документов, а не произвольные пути на диске.
const PICKED_EXT_ALLOW = new Set(['.glb', '.gltf', '.obj', '.stl', '.ply', '.las', '.laz', '.e57', '.ptx', '.ifc', '.pdf', '.xlsx', '.xls', '.csv', '.txt', '.docx', '.doc', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.dxf', '.dwg']);

// Разрешённые расширения облаков точек для bim:parseCloud (чтение с диска).
const CLOUD_EXT_ALLOW = new Set(['.las', '.laz', '.ply', '.e57', '.ptx', '.pcd', '.xyz', '.pts', '.txt', '.csv', '.xyzrgb']);
const USER_PICK_EXT_ALLOW = new Set([...PICKED_EXT_ALLOW, ...CLOUD_EXT_ALLOW, '.json', '.xbin']);   // .xbin — проект сканера Lixel (ревизия 23)
const MAX_IN_MEMORY_PICKED_BYTES = 512 * 1024 * 1024;
const MAX_DOCUMENT_WRITE_BYTES = 256 * 1024 * 1024;

// Валидаторы входных данных IPC: отсекают некорректные/вредоносные аргументы до обращения к хранилищу.
function vId(x) { if (typeof x !== 'string' || !x) throw new Error('invalid id'); return x; }
function vStr(x) { if (typeof x !== 'string') throw new Error('invalid string'); return x; }
function vPatch(x) { if (x == null) return x; if (typeof x !== 'object' || Array.isArray(x)) throw new Error('invalid payload'); return x; }
function vArgs(x) { if (x == null || typeof x !== 'object' || Array.isArray(x)) throw new Error('invalid args'); return x; }
// карточка проекта: только название (1–200 символов), адрес (до 300) и статус (до 40); лишние поля отбрасываются
function vProjectCard(x, optionalName) {
  vPatch(x); const out = {}, lim = { name: 200, address: 300, status: 40 };
  for (const k of Object.keys(lim)) {
    if (x == null || x[k] == null) continue;
    const v = vStr(x[k]).trim();
    if (v.length > lim[k]) throw new Error('слишком длинное поле: ' + k);
    if (k === 'name' && !v) { if (optionalName) continue; throw new Error('пустое название проекта'); }
    out[k] = v;
  }
  return out;
}
function vDocumentPatch(x) {
  const patch = Object.assign({}, vPatch(x) || {});
  for (const key of ['file', 'versions', 'is_upload', 'size']) delete patch[key];
  return patch;
}

// Настройки: API-ключ никогда не возвращается renderer-процессу и не хранится
// открытым текстом. Legacy plaintext мигрируется один раз или удаляется, если
// системное защищённое хранилище недоступно.
function settingsSafeStorage() {
  try { return require('electron').safeStorage; } catch (_) { return null; }
}
function readSettings() {
  const raw = store && store.getSettings ? store.getSettings() : {};
  const migration = migrateLegacySettings(raw, settingsSafeStorage());
  if (migration.patch && store && store.updateSettings) {
    try { store.updateSettings(migration.patch); }
    catch (error) { console.warn('[settings] secret migration failed:', error && error.message || error); }
  }
  return revealSettings(migration.settings, settingsSafeStorage());
}
function encryptSettingsPatch(patch) {
  return protectSettingsPatch(patch, settingsSafeStorage());
}

let store = null;
let MODE = 'json';

// ---- Ревизия 38: где лежат большие служебные файлы ----
// У проекта может быть своя папка на любом диске (выбирается при создании). Тогда индексы octree, черновики,
// резервные копии и временные файлы обработок пишутся в «<папка проекта>/Кэш BIM Twin/<вид>», а не на диск C.
function activeProjectIdFast() {
  try { if (store && typeof store._activeProjectId === 'function') { const id = store._activeProjectId(); if (id) return id; } } catch (_) {}
  try { if (store && store.data && store.data.project && store.data.project.id) return store.data.project.id; } catch (_) {}
  try { const l = store && store.listProjects ? store.listProjects() : []; const a = l.find(x => x.active) || l[0]; return a ? a.id : null; } catch (_) { return null; }
}
function storageCtx(projectId) {
  let settings = {}, userData;
  try { userData = app.getPath('userData'); } catch (_) { userData = require('os').tmpdir(); }
  try { settings = store && store.getSettings ? store.getSettings() || {} : {}; } catch (_) {}
  const pid = projectId || activeProjectIdFast();
  // r184: без выбранной папки проекта служебные файлы/кэш идут в папку проекта по умолчанию, не в userData (C:)
  try {
    const m = Object.assign({}, settings.projectDirs || {});
    if (!m[pid || 'default']) m[pid || 'default'] = defaultProjectDir();
    settings = Object.assign({}, settings, { projectDirs: m });
  } catch (_) {}
  return { settings, projectId: pid, userData };
}
function defaultProjectDir() {
  // r184: если папка проекта не выбрана — папка проекта по умолчанию в Документах (НЕ папка приложения/userData)
  const env = process.env.BIM_PROJECT_DIR;
  if (env && storagePaths.isAbsDir(env)) { try { fs.mkdirSync(env, { recursive: true }); } catch (_) {} return path.resolve(env); }
  let docs = null; try { docs = app.getPath('documents'); } catch (_) {}
  if (!docs) docs = require('os').homedir();
  const base = path.join(docs, 'BIM Twin Проекты', 'Проект');
  try { fs.mkdirSync(base, { recursive: true }); } catch (_) {}
  return base;
}
function projectTempDir() { const d = path.join(defaultProjectDir(), 'temp'); try { fs.mkdirSync(d, { recursive: true }); } catch (_) {} return d; }
function workDir(kind) { return storagePaths.workDir(kind, storageCtx()); }
// Ревизия 72: результаты обработки (облако из .xbin, цвет по фото, чистовая) складываем в папку проекта,
// если она выбрана; иначе — рядом с исходным файлом, как раньше.
function projectOutputDir(projectId) {
  try {
    const pid = projectId == null || projectId === '' ? null : vId(projectId);
    const w = storagePaths.workRoot(storageCtx(pid));
    const dir = w && w.source === 'project' ? w.projectDir : null;   // папка, выбранная для проекта
    if (dir) { fs.mkdirSync(dir, { recursive: true }); return dir; }
    // r184: папка не выбрана — НЕ рядом с исходником и НЕ в папке приложения, а папка проекта по умолчанию
    return defaultProjectDir();
  } catch (_) { return defaultProjectDir(); }
}
function workRootsAll(kind) { return storagePaths.allRoots(storageCtx()).map(r => path.join(r, kind)); }
// временные файлы разбора (PCD LZF и т. п.) — тоже в папку проекта, если она задана
{
  const parseImpl = cloud.parseCloudFileAsync;
  if (typeof parseImpl === 'function') {
    cloud.parseCloudFileAsync = function parseCloudFileAsyncScratch(absPath, opts) {
      opts = opts || {};
      if (opts.scratchBaseDir || opts.inWorker === true || opts.worker === false) return parseImpl(absPath, opts);
      let dir = null;
      try { const w = storageCtx(); if (storagePaths.workRoot(w).source !== 'userData') { dir = storagePaths.workDir('tmp', w); fs.mkdirSync(dir, { recursive: true }); } } catch (_) { dir = null; }
      return parseImpl(absPath, dir ? Object.assign({}, opts, { scratchBaseDir: dir }) : opts);
    };
  }
}

// ---- In-process DWG -> DXF conversion (GNU LibreDWG compiled to WASM) --------
// Runs in Electron's main process (full Node.js), so the library loads its own
// .wasm from node_modules with no bundler/locate gymnastics. Fully offline and
// needs no external CAD tools. Returns DXF text (string) or null.
let _libredwg = null;
async function getLibreDwg() {
  if (_libredwg) return _libredwg;
  const mod = await import('@mlightcad/libredwg-web');
  const LibreDwg = mod.LibreDwg || (mod.default && mod.default.LibreDwg);
  const Dwg_File_Type = mod.Dwg_File_Type || (mod.default && mod.default.Dwg_File_Type);
  const lib = await LibreDwg.create();
  _libredwg = { lib, Dwg_File_Type };
  return _libredwg;
}

function _num(v, d) { return typeof v === 'number' && isFinite(v) ? v : (d || 0); }
function _pt(p) {
  if (!p) return null;
  if (Array.isArray(p)) return { x: _num(p[0]), y: _num(p[1]) };
  if (typeof p === 'object') return { x: _num(p.x), y: _num(p.y) };
  return null;
}
// Build a minimal, universally-parseable R12 DXF (ENTITIES) from a libredwg-web
// DwgDatabase. Common geometry only; unknown entities are skipped gracefully.
function _dbToDxf(db) {
  const ents = (db && (db.entities || (db.modelSpace && db.modelSpace.entities))) || [];
  if (!ents.length) return null;
  const out = ['0', 'SECTION', '2', 'ENTITIES'];
  const put = (c, v) => { out.push(String(c), String(v)); };
  const layerOf = (e) => (e && (e.layer || e.layerName)) || '0';
  const line = (x1, y1, x2, y2, L) => { put(0, 'LINE'); put(8, L); put(10, x1); put(20, y1); put(11, x2); put(21, y2); };
  let count = 0;
  for (const e of ents) {
    try {
      const t = String(e.type || e.entityType || '').toUpperCase();
      const L = layerOf(e);
      if (t === 'LINE') {
        const a = _pt(e.startPoint || e.start || e.p1), b = _pt(e.endPoint || e.end || e.p2);
        if (a && b) { line(a.x, a.y, b.x, b.y, L); count++; }
      } else if (t === 'CIRCLE') {
        const c = _pt(e.center);
        if (c) { put(0, 'CIRCLE'); put(8, L); put(10, c.x); put(20, c.y); put(40, _num(e.radius, 1)); count++; }
      } else if (t === 'ARC') {
        const c = _pt(e.center);
        if (c) { put(0, 'ARC'); put(8, L); put(10, c.x); put(20, c.y); put(40, _num(e.radius, 1)); put(50, _num(e.startAngle)); put(51, _num(e.endAngle, 360)); count++; }
      } else if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
        const vs = (e.vertices || e.points || []).map(_pt).filter(Boolean);
        if (vs.length >= 2) {
          for (let i = 0; i < vs.length - 1; i++) { line(vs[i].x, vs[i].y, vs[i + 1].x, vs[i + 1].y, L); count++; }
          const closed = e.closed || e.isClosed || (e.shape === true) || (_num(e.flag) & 1);
          if (closed && vs.length > 2) { line(vs[vs.length - 1].x, vs[vs.length - 1].y, vs[0].x, vs[0].y, L); count++; }
        }
      } else if (t === 'ELLIPSE') {
        const c = _pt(e.center), maj = _pt(e.majorAxisEndPoint || e.endPoint);
        if (c && maj) {
          const rx = Math.hypot(maj.x, maj.y), ratio = _num(e.axisRatio || e.ratio, 1), ry = rx * ratio, rot = Math.atan2(maj.y, maj.x), N = 48;
          let px = null, py = null;
          for (let i = 0; i <= N; i++) {
            const a = (i / N) * Math.PI * 2, ex = rx * Math.cos(a), ey = ry * Math.sin(a);
            const x = c.x + ex * Math.cos(rot) - ey * Math.sin(rot), y = c.y + ex * Math.sin(rot) + ey * Math.cos(rot);
            if (px !== null) { line(px, py, x, y, L); count++; }
            px = x; py = y;
          }
        }
      } else if (t === 'SPLINE') {
        const vs = (e.controlPoints || e.fitPoints || []).map(_pt).filter(Boolean);
        for (let i = 0; i < vs.length - 1; i++) { line(vs[i].x, vs[i].y, vs[i + 1].x, vs[i + 1].y, L); count++; }
      }
    } catch (_) { /* skip bad entity */ }
  }
  out.push('0', 'ENDSEC', '0', 'EOF');
  return count ? out.join('\n') : null;
}
async function dwgToDxfNode(buf) {
  const { lib, Dwg_File_Type } = await getLibreDwg();
  const u8 = Uint8Array.from(buf);
  let dwg = null;
  try {
    dwg = lib.dwg_read_data(u8.buffer, Dwg_File_Type.DWG);
    const db = lib.convert(dwg);
    return _dbToDxf(db);
  } finally {
    try { if (dwg != null) lib.dwg_free(dwg); } catch (_) {}
  }
}

function initStore() {
  const dir = app.getPath('userData');
  try {
    const Database = require('better-sqlite3');
    const { SqliteStore } = require('./db/sqliteStore');
    store = new SqliteStore(dir, Database);
    MODE = 'sqlite';
  } catch (e) {
    console.warn('[store] SQLite недоступен, использую JSON:', e.message);
    const { JsonStore } = require('./db/jsonStore');
    store = new JsonStore(dir);
    MODE = 'json';
  }
}

function uploadFileName(name) {
  const cleaned = String(name || 'file')
    .normalize('NFC')
    .replace(/[^\w.\-а-яА-Я]+/giu, '_')
    .replace(/^[._-]+|[. _-]+$/gu, '')
    .slice(0, 160) || 'file';
  return `${Date.now()}_${crypto.randomBytes(8).toString('hex')}_${cleaned}`;
}

function saveUpload(name, base64) {
  const safe = uploadFileName(name);
  const abs = path.join(store.uploadsDir, safe);
  const bytes = decodeBase64Strict(base64, MAX_DOCUMENT_WRITE_BYTES);
  atomicWriteFileSync(abs, bytes, { mode: 0o600 });
  return { file: safe, abs, size: bytes.length };
}

// Копирование большого файла (3D-модель/облако точек) напрямую с диска — без base64, чтобы не перегружать память.
function saveUploadFromPath(name, srcPath) {
  const safe = uploadFileName(name);
  const abs = path.join(store.uploadsDir, safe);
  const temporary = `${abs}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  try {
    fs.copyFileSync(srcPath, temporary, fs.constants.COPYFILE_EXCL);
    fs.renameSync(temporary, abs);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch (_) {}
    throw error;
  }
  return { file: safe, abs, size: fs.statSync(abs).size };
}

function payloadBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value && value.buffer && Number.isFinite(value.byteLength)) return Buffer.from(value.buffer, value.byteOffset || 0, value.byteLength);
  return Buffer.from(value);
}
function sha256Buffer(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
function fsyncPath(filePath) {
  let fd;
  // Windows can reject fsync on a read-only handle with EPERM.
  try { fd = fs.openSync(filePath, 'r+'); fs.fsyncSync(fd); }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}
function fsyncDirectory(dirPath) {
  let fd;
  try { fd = fs.openSync(dirPath, 'r'); fs.fsyncSync(fd); }
  catch (error) {
    // Directory fsync is unavailable on some Windows/network filesystems.
    if (!error || !['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM', 'EBADF', 'EACCES'].includes(error.code)) throw error;
  } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}
function cloudHistoryDir(target) {
  const abs = path.resolve(target);
  const key = crypto.createHash('sha256').update(abs, 'utf8').digest('hex').slice(0, 24);
  return path.join(workDir('cloud-history'), key);   // ревизия 38: в папке проекта, если она задана
}
function safeFilePart(p) {
  const name = path.basename(String(p || 'cloud').replace(/\\/g, '/')).normalize('NFC');
  return name.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_').slice(0, 120) || 'cloud.bin';
}
// ревизия 27: сколько резервных копий перезаписанного облака хранить (настройка cloudBackups: none — ни одной, one — последнюю, several — до 8)
function cloudBackupPolicy() {
  try { const v = store && store.getSettings ? (store.getSettings() || {}).cloudBackups : ''; return v === 'none' || v === 'one' ? v : 'several'; } catch (_) { return 'several'; }
}
function cloudBackupKeep() { const p = cloudBackupPolicy(); return p === 'none' ? 0 : p === 'one' ? 1 : 8; }
function pruneCloudHistory(dir, keep) {
  try {
    const rows = fs.readdirSync(dir).filter(n => /^rev-.*\.bak$/i.test(n)).map(n => {
      const p = path.join(dir, n); return { path: p, mtime: fs.statSync(p).mtimeMs };
    }).sort((a, b) => b.mtime - a.mtime);
    for (const row of rows.slice(Math.max(1, keep || 8))) try { fs.unlinkSync(row.path); } catch (_) {}
  } catch (_) {}
}
async function saveCloudOutput(target, data, options) {
  options = options || {};
  const abs = path.resolve(String(target || ''));
  if (!path.isAbsolute(abs) || !path.basename(abs)) throw new Error('invalid output path');
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const outputHash = sha256Buffer(bytes);
  let previousHash = null, backupPath = null;
  if (fs.existsSync(abs)) {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error('output path is not a regular file');
    previousHash = await sha256File(abs);
    if (previousHash !== outputHash && cloudBackupKeep() > 0) {
      const dir = cloudHistoryDir(abs);
      fs.mkdirSync(dir, { recursive: true });
      const backupName = 'rev-' + Date.now() + '-' + previousHash.slice(0, 16) + '-' + safeFilePart(abs) + '.bak';
      backupPath = path.join(dir, backupName);
      try {
        fs.copyFileSync(abs, backupPath, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(backupPath, 0o600);
        fsyncPath(backupPath);
      } catch (e) {
        try { fs.unlinkSync(backupPath); } catch (_) {}
        throw new Error('Не удалось сохранить предыдущую версию файла; исходник оставлен без изменений: ' + String(e && e.message || e));
      }
      pruneCloudHistory(dir, cloudBackupKeep());
    }
  }
  atomicWriteFileSync(abs, bytes, { mode: 0o600 });
  if (store && store.recordOperation) {
    try {
      const activeId = store.getData && store.getData().project && store.getData().project.id;
      store.recordOperation({
        operation: options.operation || 'cloud.file.save',
        inputHash: options.inputHash || previousHash || null,
        parameters: { format: options.format || path.extname(abs).slice(1).toLowerCase(), fileName: safeFilePart(abs), overwrite: !!previousHash },
        output: { fileName: safeFilePart(abs), sha256: outputHash, bytes: bytes.length, backupCreated: !!backupPath },
        warnings: options.warnings || [],
        appVersion: (() => { try { return app.getVersion(); } catch (_) { return 'unknown'; } })()
      }, activeId);
    } catch (e) { console.warn('[project-journal] cloud save log failed:', e && e.message || e); }
  }
  return { path: abs, bytes: bytes.length, sha256: outputHash, inputHash: previousHash, backupPath };
}

// Commit a same-directory streamed export without materializing the whole
// output in main-process memory. The temporary is created exclusively by the
// export session and is renamed only after the stream has been fsynced.
async function saveCloudOutputFromTemp(target, tempPath, options) {
  options = options || {};
  const abs = path.resolve(String(target || ''));
  const temp = path.resolve(String(tempPath || ''));
  if (!path.isAbsolute(abs) || !path.basename(abs) || !path.isAbsolute(temp) ||
      path.dirname(abs) !== path.dirname(temp) || abs === temp) {
    throw new Error('invalid streamed output path');
  }
  const st = fs.statSync(temp);
  if (!st.isFile()) throw new Error('streamed output is not a regular file');
  const bytes = st.size;
  fsyncPath(temp);
  const outputHash = await sha256File(temp);
  let previousHash = null, backupPath = null;
  if (fs.existsSync(abs)) {
    const targetStat = fs.statSync(abs);
    if (!targetStat.isFile()) throw new Error('output path is not a regular file');
    previousHash = await sha256File(abs);
    if (previousHash !== outputHash && cloudBackupKeep() > 0) {
      const dir = cloudHistoryDir(abs);
      fs.mkdirSync(dir, { recursive: true });
      const backupName = 'rev-' + Date.now() + '-' + previousHash.slice(0, 16) + '-' + safeFilePart(abs) + '.bak';
      backupPath = path.join(dir, backupName);
      try {
        fs.copyFileSync(abs, backupPath, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(backupPath, 0o600);
        fsyncPath(backupPath);
      } catch (e) {
        try { fs.unlinkSync(backupPath); } catch (_) {}
        throw new Error('Не удалось сохранить предыдущую версию файла; исходник оставлен без изменений: ' + String(e && e.message || e));
      }
      pruneCloudHistory(dir, cloudBackupKeep());
    }
  }
  const durabilityWarnings = [];
  try {
    if (previousHash === outputHash) {
      fs.unlinkSync(temp);
      return { path: abs, bytes, sha256: outputHash, inputHash: previousHash, backupPath: null, noOp: true, warnings: durabilityWarnings };
    }
    fs.renameSync(temp, abs);
    try { fsyncPath(abs); } catch (error) { durabilityWarnings.push('Файл сохранён, но fsync файла не подтверждён: ' + String(error && error.message || error)); }
    try { fsyncDirectory(path.dirname(abs)); } catch (error) { durabilityWarnings.push('Файл сохранён, но fsync каталога не подтверждён: ' + String(error && error.message || error)); }
  } catch (e) {
    throw new Error('Не удалось атомарно завершить потоковый экспорт; временный результат сохранён: ' + String(e && e.message || e));
  }
  if (store && store.recordOperation) {
    try {
      const activeId = store.getData && store.getData().project && store.getData().project.id;
      store.recordOperation({
        operation: options.operation || 'project.export',
        inputHash: options.inputHash || previousHash || null,
        parameters: { format: options.format || path.extname(abs).slice(1).toLowerCase(), fileName: safeFilePart(abs), overwrite: !!previousHash, streaming: true },
        output: { fileName: safeFilePart(abs), sha256: outputHash, bytes, backupCreated: !!backupPath },
        warnings: (options.warnings || []).concat(durabilityWarnings),
        appVersion: (() => { try { return app.getVersion(); } catch (_) { return 'unknown'; } })()
      }, activeId);
    } catch (e) { console.warn('[project-journal] streamed export log failed:', e && e.message || e); }
  }
  return { path: abs, bytes, sha256: outputHash, inputHash: previousHash, backupPath, warnings: durabilityWarnings };
}

function linkIFC(parsed, targetRoomId) {
  const data = store.getData();
  const byGuid = new Map();
  for (const r of (data.rooms || [])) for (const el of (r.elements || [])) if (el.ifc_guid) byGuid.set(el.ifc_guid, { el, r });
  const matched = [], created = [];

  const hasHierarchy = parsed.storeys && parsed.storeys.length && parsed.spaces && parsed.spaces.length;
  if (!targetRoomId && hasHierarchy) {
    // Строим этажи из IfcBuildingStorey и помещения из IfcSpace, затем раскладываем элементы по контейнерам.
    const floorByStorey = new Map();   // id этажа IFC -> запись этажа
    const roomBySpace = new Map();     // id пространства IFC -> запись помещения
    const findFloor = (nm) => (store.getData().floors || []).find(f => (f.name || '') === nm);
    (parsed.storeys || []).forEach((s, i) => {
      const nm = s.name || ('Этаж ' + (i + 1));
      let f = findFloor(nm);
      if (!f) { f = store.createFloor({ name: nm }); created.push({ floor: nm }); }
      floorByStorey.set(s.id, f);
    });
    const defaultFloor = (parsed.storeys[0] && floorByStorey.get(parsed.storeys[0].id)) || store.createFloor({ name: parsed.project || 'IFC' });
    (parsed.spaces || []).forEach((sp) => {
      const floor = (sp.storeyId && floorByStorey.get(sp.storeyId)) || defaultFloor;
      const nm = sp.name || sp.longName || 'Помещение';
      const existing = (store.getData().rooms || []).find(r => r.floor_id === floor.id && (r.name || '') === nm);
      const room = existing || store.createRoom(floor.id, { name: nm, number: sp.name || '' });
      if (!existing) created.push({ room: nm });
      roomBySpace.set(sp.id, room);
    });
    // представительное помещение на этаж — для элементов, привязанных прямо к этажу
    const roomByStorey = new Map();
    (parsed.spaces || []).forEach(sp => { if (sp.storeyId && !roomByStorey.has(sp.storeyId)) roomByStorey.set(sp.storeyId, roomBySpace.get(sp.id)); });
    let fallbackRoom = null;
    const ensureFallback = () => {
      if (fallbackRoom) return fallbackRoom;
      const nm = 'Без помещения';
      fallbackRoom = (store.getData().rooms || []).find(r => r.floor_id === defaultFloor.id && r.name === nm) || store.createRoom(defaultFloor.id, { name: nm });
      return fallbackRoom;
    };
    for (const it of (parsed.elements || [])) {
      if (it.guid && byGuid.has(it.guid)) { const hit = byGuid.get(it.guid); matched.push({ name: hit.el.name, room: hit.r.name }); continue; }
      let room = null;
      if (it.containerId && roomBySpace.has(it.containerId)) room = roomBySpace.get(it.containerId);
      else if (it.containerId && floorByStorey.has(it.containerId)) room = roomByStorey.get(it.containerId) || ensureFallback();
      if (!room) room = ensureFallback();
      const el = store.createElement(room.id, { name: it.name || it.ifcType, type: mapIfcType(it.ifcType), ifc_guid: it.guid, ai_status: 'none' });
      created.push({ name: el.name, room: room.name });
    }
    return { project: parsed.project, storeys: (parsed.storeys || []).map(s => s.name), spaces: (parsed.spaces || []).map(s => s.name || s.longName || ''), matched, created };
  }

  // Легаси-путь: одно целевое/первое помещение.
  let room = null;
  if (targetRoomId) room = (data.rooms || []).find(r => r.id === targetRoomId);
  if (!room) room = (data.rooms || [])[0];
  for (const it of parsed.elements) {
    const hit = it.guid && byGuid.get(it.guid);
    if (hit) { matched.push({ name: hit.el.name, room: hit.r.name }); }
    else if (room) {
      const el = store.createElement(room.id, { name: it.name || it.ifcType, type: mapIfcType(it.ifcType), ifc_guid: it.guid, ai_status: 'none' });
      created.push({ name: el.name, room: room.name });
    }
  }
  return { project: parsed.project, storeys: (parsed.storeys || []).map(s => s.name), spaces: (parsed.spaces || []).map(s => s.name || s.longName || ''), matched, created };
}

function loadIntent() {
  const candidates = [path.join(__dirname, 'ai', 'design_intent.json'), path.join(__dirname, 'ai', 'samples', 'design_intent.json')];
  for (const p of candidates) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { /* next */ } }
  return {};
}

// Извлечение текста/OCR в отдельном потоке (worker_threads), чтобы не блокировать main-процесс.
function runDocWorker(absPath, name, settings) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const w = new Worker(path.join(__dirname, 'ai', 'docWorker.js'), {
        workerData: { absPath, name, ocrCmd: settings && settings.ocrCmd, ocrLang: settings && settings.ocrLang }
      });
      w.once('message', (msg) => { finish(msg); w.terminate(); });
      w.once('error', (e) => finish({ ok: false, error: (e && e.message) || String(e) }));
      w.once('exit', (code) => { if (code !== 0) finish({ ok: false, error: 'worker_exit_' + code }); });
    } catch (e) { finish({ ok: false, error: (e && e.message) || String(e) }); }
  });
}

// Разбор IFC в отдельном потоке (worker_threads), чтобы большие модели не подвешивали main-процесс.
function runIfcWorker(text) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const w = new Worker(path.join(__dirname, 'db', 'ifcWorker.js'), { workerData: { text } });
      w.once('message', (msg) => { finish(msg); w.terminate(); });
      w.once('error', (e) => finish({ ok: false, error: (e && e.message) || String(e) }));
      w.once('exit', (code) => { if (code !== 0) finish({ ok: false, error: 'worker_exit_' + code }); });
    } catch (e) { finish({ ok: false, error: (e && e.message) || String(e) }); }
  });
}

async function analyzeRoom(roomId) {
  const data = store.getData();
  const room = (data.rooms || []).find(r => r.id === roomId);
  if (!room) return { ok: false, error: 'room_not_found' };
  const settings = readSettings();
  const docTexts = [];
  const report = [];
  for (const d of (room.documents || [])) {
    if (!d.file) { report.push({ name: d.name, kind: d.type || 'документ', ok: false, note: 'нет файла' }); continue; }
    const abs = safeReadPath(d.file);
    if (!abs) { report.push({ name: d.name, kind: 'файл', ok: false, note: 'файл не найден или заблокирован' }); continue; }
    const wres = await runDocWorker(abs, d.name || d.file, settings);
    if (!wres.ok) { report.push({ name: d.name, kind: 'файл', ok: false, note: 'ошибка обработки' }); continue; }
    const ext = wres.ext;
    if (wres.ocrInfo) report.push({ name: d.name, kind: 'скан', ok: ext.ok, ocr: wres.ocrInfo.ocr });
    else report.push({ name: d.name, kind: ext.kind, ok: ext.ok, chars: (ext.text || '').length });
    docTexts.push({ id: d.id, type: d.type, name: d.name, element_id: d.element_id || null, text: ext.text || '' });
  }
  const intent = loadIntent();
  const findings = verify.verifyRoom(room, docTexts, intent);
  // preserve prior review state / comments by element_id + kind
  const prior = room.findings || [];
  for (const f of findings) {
    const p = prior.find(x => x.element_id === f.element_id && x.kind === f.kind);
    if (p) { f.review = p.review || 'open'; f.comments = p.comments || []; f.assignee = p.assignee || null; f.due = p.due || null; if (p.id) f.id = p.id; }
  }
  // Optional LLM escalation for ambiguous (warn/open) findings
  let llmUsed = 0;
  const llmStatus = llm.privacyStatus ? llm.privacyStatus(settings) : { allowed: llm.llmAvailable(settings) };
  const llmOn = llmStatus.allowed === true;
  if (llmOn) {
    const joined = docTexts.map(d => d.text).join('\n');
    for (const f of findings) {
      if (f.severity !== 'warn' || f.review !== 'open') continue;
      const el = (room.elements || []).find(e => e.id === f.element_id) || { id: f.element_id };
      const res = await llm.verifyLLM(el, joined, settings);
      if (res && res.severity) { f.severity = res.severity; f.text = res.text || f.text; f.kind = res.kind || f.kind; if (res.confidence != null) f.confidence = res.confidence; f.source = 'llm'; llmUsed++; }
    }
  }
  store.setRoomFindings(roomId, findings);
  const counts = { err: 0, warn: 0, ok: 0 };
  for (const f of findings) if (counts[f.severity] != null) counts[f.severity]++;
  return {
    ok: true, roomId, counts, total: findings.length, documents: report,
    ocrAvailable: ocrmod.ocrAvailable(settings.ocrCmd),
    llmConfigured: llmOn,
    llmStatus: {
      allowed: llmOn,
      remote: !!llmStatus.remote,
      reason: llmStatus.reason || null,
      destination: llmStatus.destination || null
    },
    llmUsed
  };
}

async function analyzeAllRooms() {
  const data = store.getData();
  const results = [];
  for (const r of (data.rooms || [])) {
    let rep; try { rep = await analyzeRoom(r.id); } catch (e) { rep = { ok: false }; }
    results.push({ roomId: r.id, name: r.name, number: r.number || '', counts: (rep && rep.counts) || { err: 0, warn: 0, ok: 0 }, total: (rep && rep.total) || 0 });
  }
  return { ok: true, results };
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  const win = new BrowserWindow({
    width: 1600, height: 1000,
    minWidth: 1024, minHeight: 680,   // окно нельзя уменьшить до поломки раскладки
    backgroundColor: '#1e2126',   // тёмный фон с первого кадра (без белой вспышки)
    darkTheme: true,              // тёмные системные меню/диалоги
    // Ревизия 69: значок окна/панели задач — облако с точками (build/icon.png, есть и .ico для установщика)
    ...(fs.existsSync(path.join(__dirname, 'build', 'icon.png')) ? { icon: path.join(__dirname, 'build', 'icon.png') } : {}),
    // Полностью своя рамка: на Win/Linux убираем системную (frame:false),
    // кнопки окна рисует тайтлбар приложения; на macOS — системные «светофоры».
    ...(isMac ? { titleBarStyle: 'hiddenInset' } : { frame: false }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, webgl: true }
  });
  // Журнал падений окна: при вылете причина (oom, crashed, killed) и память остаются в crash.log рядом с настройками
  try {
    win.webContents.on('render-process-gone', (_e, details) => {
      try { fs.appendFileSync(path.join(app.getPath('userData'), 'crash.log'), new Date().toISOString() + ' render-process-gone ' + JSON.stringify({ reason: details && details.reason, exitCode: details && details.exitCode, freeMemMB: Math.round(require('os').freemem() / 1048576) }) + '\n'); } catch (_) {}
    });
  } catch (_) {}
  if (!isMac) win.maximize();
  // Ревизия 55: облако из командной строки (BIM Twin scan.las, «Открыть с помощью», ярлык) — окно заберёт его само
  try {
    for (const a of process.argv.slice(1)) {
      if (!a || a.startsWith('-') || !/\.(las|laz|ply|pcd|e57|pts|xyz)$/i.test(a)) continue;
      try { const abs = path.resolve(a); if (fs.statSync(abs).isFile()) { pendingOpen = abs; break; } } catch (_) {}
    }
  } catch (_) {}  // v1208.2: clear stale renderer cache before loading the UI hotfix.
  // r155: предзагрузка LAS-заголовка/bbox сразу после создания окна (без чтения точек) — окно получает bbox
  // ещё до того, как стартовая страница дойдёт до openCloud, и не ждёт первого IPC-заголовка.
  try {
    if (pendingOpen && /\.(las|laz|ply)$/i.test(pendingOpen)) {
      const cs = require('./cloud-segments');
      const d = cs.openSegmentSource(pendingOpen);
      if (d) preloadedCloudHead = { path: pendingOpen, bbox: d.bbox, count: d.count, meta: d.meta, hasColor: d.hasColor, hasIntensity: d.hasIntensity };
    }
  } catch (_) {}
  // r164: clearCache в браузер-процессе занимает секунды и задерживал переход startup → рабочая область.
  // Чистим кэш позже, в фоне после рабочей области (startBackgroundServices), а стартовая страница грузится сразу.
  // r151: если облако передано при запуске — стартовая страница сама входит в проект (не ждём клика),
  // это убирает гонку «клик раньше, чем загрузился startup.js» и ускоряет путь до рабочей области.
  try { win.loadFile(path.join(__dirname, 'renderer', 'startup.html'), pendingOpen ? { query: { auto: '1' } } : undefined); }
  catch (_) { win.loadFile(path.join(__dirname, 'renderer', 'startup.html')); }

  // r245: ярлык «3DGS фотореализм» — открыть встроенный 3DGS-вьюер сразу после загрузки окна.
  if (process.argv.includes('--splat')) {
    const openSplatWhenReady = (left) => {
      if (!win || win.isDestroyed()) return;
      win.webContents.executeJavaScript('!!(window.bimAPI && window.bimAPI.openSplat)')
        .then((ok) => {
          if (ok) {
            win.webContents.executeJavaScript('window.bimAPI.openSplat()')
              .catch(() => {});
          } else if (left > 0) {
            setTimeout(() => openSplatWhenReady(left - 1), 1500);
          }
        })
        .catch(() => { if (left > 0) setTimeout(() => openSplatWhenReady(left - 1), 1500); });
    };
    win.webContents.once('did-finish-load', () => setTimeout(() => openSplatWhenReady(80), 2500));
  }
  win.webContents.on('did-finish-load', () => {
    try { win.webContents.setZoomFactor(1); } catch (_) {}
  });
  // Безопасность: запрещаем открытие новых окон и внешнюю навигацию внутри окна приложения.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const clean = String(url || '').split(/[?#]/)[0];
    const allowedLocal = [
      pathToFileURL(path.join(__dirname, 'renderer', 'startup.html')).href,
      pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href
    ].includes(clean);
    // Allow only the intentional startup -> workspace transition. Previously
    // this blanket guard silently cancelled location.replace(), making every
    // startup-menu button look unresponsive.
    if (url === win.webContents.getURL() || allowedLocal) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  // v1156 — при закрытии окна с несохранёнными правками облака спрашиваем: сохранить/не сохранять/отмена.
  win.on('close', (e) => {
    if (win.__allowClose || (!win.__bimDirty && !win.__bimProjectDirty)) return;
    e.preventDefault();
    let choice = 1;
    try {
      choice = dialog.showMessageBoxSync(win, {
        type: 'warning', buttons: ['\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c', '\u041d\u0435 \u0441\u043e\u0445\u0440\u0430\u043d\u044f\u0442\u044c', '\u041e\u0442\u043c\u0435\u043d\u0430'],
        defaultId: 0, cancelId: 2, noLink: true,
        title: '\u041d\u0435\u0441\u043e\u0445\u0440\u0430\u043d\u0451\u043d\u043d\u044b\u0435 \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u0438\u044f',
        message: '\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u0438\u044f \u043f\u0435\u0440\u0435\u0434 \u0437\u0430\u043a\u0440\u044b\u0442\u0438\u0435\u043c?',
        detail: '\u0412 \u043f\u0440\u043e\u0435\u043a\u0442\u0435 \u0438\u043b\u0438 \u043e\u0431\u043b\u0430\u043a\u0435 \u0442\u043e\u0447\u0435\u043a \u0435\u0441\u0442\u044c \u043d\u0435\u0441\u043e\u0445\u0440\u0430\u043d\u0451\u043d\u043d\u044b\u0435 \u043f\u0440\u0430\u0432\u043a\u0438.'
      });
    } catch (_) { choice = 1; }
    if (choice === 2) return;                              // Отмена — окно остаётся
    if (choice === 1) { win.__allowClose = true; win.destroy(); return; } // Не сохранять
    try { win.webContents.send('bim:doSaveThenClose'); } catch (_) { win.__allowClose = true; win.destroy(); } // Сохранить
  });
}

// r164: фоновые сервисы (ИИ-ассистент, Scan2BIM-сервер) НЕ стартуют на критическом пути первого окна:
// их запуск/регистрация занимают секунды и не нужны ни стартовой странице, ни первому кадру облака.
// Окно само просит main через bim:startBackgroundServices после bim-app-ready (workspace готов).
let __bgServicesStarted = false;
function startBackgroundServices() {
  if (__bgServicesStarted) return true;
  __bgServicesStarted = true;
  // r164: очистка кэша — только теперь, в фоне, когда окно и рабочая область уже показаны.
  try { BrowserWindow.getAllWindows()[0].webContents.session.clearCache().catch(() => {}); } catch (_) {}
  // r34 — локальный ИИ-ассистент: IPC и фоновая установка модели (Ollama + Qwen) при первом запуске.
  try {
    const aiMain = require('./ai/assistant-main');
    aiMain.register(ipcMain, { isTrustedIpcEvent, getWindows: () => BrowserWindow.getAllWindows() });
    aiMain.autoStart(() => BrowserWindow.getAllWindows(), readSettings());
  } catch (e) { console.error('[ai-assistant] init failed', e); }
  // v1162 — Scan2BIM AI сервер поднимается фоном вместе с приложением (после рабочей области).
  try {
    const s2b = require('./scan2bim-server');
    ipcMain.handle('bim:s2bStatus', () => { try { return s2b.status(); } catch (e) { return { running: false, error: String(e && e.message || e) }; } });
    ipcMain.handle('bim:s2bAuth', (event) => {
      if (!isTrustedIpcEvent(event)) throw new Error('untrusted_sender');
      return s2b.authToken();
    });
    ipcMain.handle('bim:s2bRestart', () => { try { s2b.stop(); return s2b.start(); } catch (e) { return { running: false, error: String(e && e.message || e) }; } });
    // Явная установка опционального AI/GPU-стека (по кнопке). Режим 1:1 его НЕ требует.
    ipcMain.handle('bim:s2bInstall', () => { try { return s2b.install(); } catch (e) { return { running: false, error: String(e && e.message || e) }; } });
    s2b.start();
  } catch (e) { console.error('[scan2bim] auto-start failed', e); }
  return true;
}

app.whenReady().then(() => {
  initStore();
  registerIpc();
  createWindow();
  setupAutoUpdate();
  // r164: хендлер для отложенного старта — окно вызывает его после bim-app-ready.
  try { ipcMain.handle('bim:startBackgroundServices', () => startBackgroundServices()); } catch (_) {}
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => {
  try { octreeCleanupOnQuit(); } catch (e) {}
  try { require('./scan2bim-server').stop(); } catch (e) {}
  try { require('./ai/assistant-main').stop(); } catch (e) {}
});

// --- path safety (защита от чтения произвольных путей из renderer/backup) ---
// Persistent document/model references are portable upload names. Merely
// placing an absolute path in imported project JSON never grants file access.
function safeReadPath(p) {
  if (p == null) return null;
  try {
    const requested = path.isAbsolute(String(p)) ? String(p) : path.resolve(store.uploadsDir, String(p));
    const abs = canonicalExistingFile(fs, requested);
    const uploads = canonicalExistingDirectory(fs, store.uploadsDir);
    if (isPathInside(uploads, abs)) return abs;
  } catch (_) {}
  return null;
}

function isTrustedIpcEvent(event) {
  try {
    const url = String(
      event && event.senderFrame && event.senderFrame.url ||
      event && event.sender && typeof event.sender.getURL === 'function' && event.sender.getURL() ||
      ''
    );
    if (!url.startsWith('file:')) return false;
    const file = fileURLToPath(new URL(url));
    return isPathInside(path.join(__dirname, 'renderer'), file);
  } catch (_) {
    return false;
  }
}

// ---- r273: обработка сканера — буквально движок r46 в отдельном приложении ----
// Пользователь требует БУКВАЛЬНУЮ обработку сканера версии r46. Новый движок (r48+) даёт другой тон, тёплый баланс
// белого и «кайму», поэтому 1:1 не воспроизводит r46. Обработка сырых сканов (.xbin, папка сканера) в новом приложении
// ОТКЛЮЧЕНА: команды ведут в приложение bim-twin-r46 (ярлыки «ОБРАБОТКА-СКАНЕРА-r46.bat» / «4-ОБЛАКО-ИЗ-XBIN.bat»).
// Импорт и просмотр уже готовых облаков (map.las / potree / LAS) не затронуты.
const R46_ENGINE_DIRNAME = 'bim-twin-r46';
const R46_ENGINE_MESSAGE = 'Обработка сканера выполняется в BIM Twin r46 — ярлык «ОБРАБОТКА-СКАНЕРА-r46.bat» (или «4-ОБЛАКО-ИЗ-XBIN.bat»). Там: Импорт → «Облако из .xbin». Новое приложение показывает и импортирует готовые облака.';
function externalEngineResponse(extra) {
  return Object.assign({ ok: false, externalEngine: true, externalEngineApp: R46_ENGINE_DIRNAME, message: R46_ENGINE_MESSAGE }, extra || {});
}
// Запуск приложения r46 рядом (если папка движка есть). Любая ошибка не роняет окно: просто возвращаем причину.
let externalEngineChild = null, externalEngineSpawnAt = 0;
function launchExternalScanEngine() {
  try {
    if (process.env.BIM_TWIN_EXTERNAL_ENGINE === '0') return { launched: false, reason: 'disabled' };
    const dir = path.join(__dirname, '..', R46_ENGINE_DIRNAME);
    const exe = path.join(dir, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    if (!fs.existsSync(exe) || !fs.existsSync(path.join(dir, 'main.js'))) return { launched: false, reason: 'not_found', path: dir };
    try { if (externalEngineChild && externalEngineChild.exitCode == null && !externalEngineChild.killed) return { launched: false, reason: 'already_running', path: dir }; } catch (_) {}
    if (Date.now() - externalEngineSpawnAt < 10000) return { launched: false, reason: 'throttled', path: dir };
    externalEngineSpawnAt = Date.now();
    const cp = require('child_process');
    const env = Object.assign({}, process.env); delete env.ELECTRON_RUN_AS_NODE;
    const child = cp.spawn(exe, ['.', '--no-sandbox', '--external-scan-engine'], { cwd: dir, detached: true, stdio: 'ignore', env });
    child.unref();
    externalEngineChild = child;
    return { launched: true, path: dir };
  } catch (e) { return { launched: false, reason: 'spawn_failed', message: String((e && e.message) || e) }; }
}

// ---- r268: авто-обработка папки сканера своим пайплайном (pipeline-auto, БЕЗ Lixel) ----
// Чистые функции преобразования выхода PA.detect/PA.plan в ответ IPC «Открыть папку сканера» и в шкалу прогресса.
// Держим их на верхнем уровне (без замыканий), чтобы unit-тест test/r268-auto-folder.test.js проверял
// «plan → ответ» без запуска Electron. Тяжёлые стадии (build/refine/fill/densify) выполняет worker_threads.
const AUTO_SCAN_APPROX_LABEL = 'Приближённо (свой пайплайн BIM Twin, без Lixel)';
const AUTO_SCAN_ONE_TO_ONE_LABEL = '1:1 (обработанные данные)';

/** Режим плана → вид ответа окну: open (открыть готовое), convert (needsConvert), auto (needsAuto + пайплайн), fallback. */
function autoScanKind(plan) {
  const mode = plan && plan.mode;
  if (mode === 'open_ready') return 'open';
  if (mode === 'convert_ready') return 'convert';
  if (mode === 'build_then_improve' || mode === 'colorize_existing' || mode === 'improve_existing') return 'auto';
  return 'fallback';
}
/** Качество: 'one-to-one' (импорт обработанных данных как файлов) или 'approximate' (свой пайплайн). */
function autoScanQuality(plan) {
  const q = plan && plan.quality;
  if (q === 'one-to-one' || q === 'approximate' || q === 'none') return q;
  const mode = plan && plan.mode;
  if (mode === 'open_ready' || mode === 'convert_ready') return 'one-to-one';
  if (mode === 'build_then_improve' || mode === 'colorize_existing' || mode === 'improve_existing') return 'approximate';
  return 'none';
}
/** Человеческая подпись качества для окна: «1:1 (обработанные данные)» vs «Приближённо (свой пайплайн BIM Twin, без Lixel)». */
function autoScanQualityLabel(quality) {
  if (quality === 'one-to-one') return AUTO_SCAN_ONE_TO_ONE_LABEL;
  if (quality === 'approximate') return AUTO_SCAN_APPROX_LABEL;
  return 'нет данных';
}
/** Шаги плана в сериализуемом виде (без функций) — для диалога подтверждения и карточки прогресса. */
function autoScanSteps(plan) {
  const steps = (plan && Array.isArray(plan.steps)) ? plan.steps : [];
  return steps.map((s) => ({ id: String(s.id), label: String(s.label || s.id), needsHook: s.needsHook || null }));
}
/** Грубая оценка времени (~мин) для диалога: по режиму и размеру сырого .xbin (машина неизвестна — честное «~»). */
function autoScanEstimateMinutes(mode, xbinBytes) {
  const gb = Math.max(0, Number(xbinBytes) || 0) / 1073741824;
  let mins;
  if (mode === 'build_then_improve') mins = 8 + gb * 14;
  else if (mode === 'colorize_existing') mins = 6 + gb * 10;
  else if (mode === 'improve_existing') mins = 2 + gb * 4;
  else mins = 1 + gb * 2;
  return Math.max(3, Math.min(240, Math.round(mins)));
}
/** Предупреждения detect/plan без дублей (plan.warnings уже включает det.warnings). */
function autoScanWarnings(det, plan) {
  const p = plan && Array.isArray(plan.warnings) ? plan.warnings : null;
  const src = p && p.length ? p : ((det && Array.isArray(det.warnings)) ? det.warnings : []);
  const out = [];
  for (const w of src) { const s = String(w == null ? '' : w).trim(); if (s && out.indexOf(s) < 0) out.push(s); }
  return out;
}
/** Ответ «папка уже содержит обработанное облако map.las» — 1:1, ничего не пересчитываем. */
function autoScanOpenReadyResponse(input) {
  const det = (input && input.det) || {};
  const plan = (input && input.plan) || {};
  const ml = det.processed && det.processed.mapLas;
  if (!ml || !ml.path) return null;
  const quality = autoScanQuality(plan);
  const others = Array.isArray(det.processed.otherLas) ? det.processed.otherLas.slice(0, 5) : [];
  return {
    ok: true, auto: true, mode: 'open_ready', quality, qualityLabel: autoScanQualityLabel(quality),
    qualityDetail: String((quality === 'one-to-one' ? plan.qualityNote : plan.qualityLabel) || ''),
    path: String(ml.path), name: String(ml.name || ''), size: Number(ml.size) || 0, points: ml.points || null,
    producedBy: ml.producedBy || null, sidecar: !!ml.sidecar,
    trajectory: (input && input.trajectory) || null, trajectoryName: (input && input.trajectoryName) || null,
    others: others.map((o) => ({ name: o && o.name ? o.name : '', size: (o && o.size) || 0 })),
    plan: { mode: 'open_ready', steps: autoScanSteps(plan) },
    warnings: autoScanWarnings(det, plan)
  };
}
/** Ответ «есть родное облако potree — конвертируем нашим potree2las (1:1 по точкам/цвету)»: старый needsConvert. */
function autoScanConvertResponse(input) {
  const det = (input && input.det) || {};
  const plan = (input && input.plan) || {};
  const pd = det.processed && det.processed.potree;
  if (!pd || !pd.dir) return null;
  const root = (input && input.dir) ? String(input.dir) : String(det.root || '');
  const kind = pd.kind || 'potree';
  return {
    ok: true, needsConvert: true, mode: 'convert_ready', quality: 'one-to-one', qualityLabel: AUTO_SCAN_ONE_TO_ONE_LABEL,
    qualityDetail: String(plan.qualityLabel || ''),
    dir: root, potreeDir: String(pd.dir), potreeKind: kind,
    name: kind === 'map_potree' ? 'Lixel Studio cloud (potree)' : (kind === 'project_data_model' ? 'Lixel project_data/model (potree)' : 'Potree cloud'),
    plan: { mode: 'convert_ready', steps: autoScanSteps(plan) },
    warnings: autoScanWarnings(det, plan)
  };
}
/** Ответ «сырой скан — обработать автоматически своим пайплайном» (needsAuto + подтверждение в окне). */
function autoScanNeedsAutoResponse(input) {
  const det = (input && input.det) || {};
  const plan = (input && input.plan) || {};
  const root = (input && input.dir) ? String(input.dir) : String(det.root || '');
  const mode = plan.mode;
  const quality = autoScanQuality(plan);
  const xbin = (det.raw && det.raw.xbin) || null;
  const poses = (det.raw && det.raw.posesBest) || null;
  const xbinPath = xbin && xbin.path ? String(xbin.path) : ((input && input.xbinPath) || null);
  const posesPath = poses && poses.path ? String(poses.path) : ((input && input.posesPath) || null);
  const xbinBytes = (xbin && Number(xbin.size)) || ((input && input.xbinBytes) || 0);
  return {
    ok: true, needsAuto: true, mode, quality, qualityLabel: autoScanQualityLabel(quality),
    qualityDetail: String(plan.qualityLabel || ''),
    dir: root,
    plan: {
      mode, profile: String(plan.profile || 'ideal'), steps: autoScanSteps(plan),
      buildMaxPoints: Number((plan.profileOpt && plan.profileOpt.buildMaxPoints) || 0),
      estimateMinutes: autoScanEstimateMinutes(mode, xbinBytes)
    },
    xbinPath, xbinName: xbin && xbin.name ? String(xbin.name) : null, xbinSize: xbinBytes,
    posesPath, posesName: poses && poses.name ? String(poses.name) : null,
    mapLasPath: String((input && input.mapLasPath) || ''), mapLasWritable: !!(input && input.mapLasWritable),
    outputPath: String((input && input.outputPath) || (input && input.mapLasPath) || ''),
    autoStart: true,
    warnings: autoScanWarnings(det, plan)
  };
}
/**
 * Доли прогресса авто-обработки: pre (сборка/конвертация до паузы на цвете) → 0…0.48,
 * recolor (цвет по фото в main.js) → 0.48…0.92, post (чистка/уплотнение/проверка) → 0.92…0.999,
 * run (один прогон без цвета) → 0…0.999. Монотонно по каждой фазе.
 */
function autoScanProgress(plan, phase, f) {
  const x = Math.max(0, Math.min(1, Number(f) || 0));
  if (phase === 'done') return 1;
  if (phase === 'run') return Math.round(0.999 * x * 1000) / 1000;
  const steps = (plan && Array.isArray(plan.steps)) ? plan.steps : [];
  const rec = steps.find((s) => s && s.id === 'recolor') || null;
  const recFrom = rec && Number.isFinite(rec.from) ? Math.max(0, Math.min(1, rec.from)) : 1;
  const recTo = rec && Number.isFinite(rec.to) ? Math.max(recFrom, Math.min(1, rec.to)) : 1;
  if (phase === 'pre') return recFrom > 0.001 ? Math.round(0.48 * Math.min(1, x / recFrom) * 1000) / 1000 : 0;
  if (phase === 'recolor') return Math.round((0.48 + 0.44 * x) * 1000) / 1000;
  if (phase === 'post') {
    const rest = recTo < 0.999 ? Math.max(0, Math.min(1, (x - recTo) / (1 - recTo))) : x;
    return Math.round((0.92 + 0.079 * rest) * 1000) / 1000;
  }
  return Math.round(0.999 * x * 1000) / 1000;
}
/** Ошибка авто-обработки → понятный ответ окну (в т.ч. когда worker вернул {ok:false}). */
function autoScanFailureResponse(result, fallbackMessage) {
  const r = result && typeof result === 'object' ? result : {};
  const error = String(r.error || 'auto_failed');
  const message = String(r.message || r.error || fallbackMessage || 'Авто-обработка не удалась');
  return { ok: false, error, message };
}
/** Отмена авто-обработки (кнопка «Отмена»/закрытие окна) — единый ответ во всех фазах. */
function autoScanCancelledResponse(warnings) {
  return { ok: false, cancelled: true, error: 'cancelled', message: 'Авто-обработка отменена', warnings: Array.isArray(warnings) ? warnings.slice() : [] };
}

function registerIpc() {
  const activeCloudParseJobs = new Map();
  const pendingClouds = createPendingCloudStore();
  const pendingCloudSenders = new Set();
  const activeOctreeBuildJobs = new Map();
  const activeExportStreams = new Map();
  const fileGrants = new PathGrantRegistry({ fs });
  const grantCleanupHooked = new Set();
  const MAX_EXPORT_STREAMS_PER_SENDER = 1;
  const MAX_EXPORT_STREAM_BYTES = 16 * 1024 * 1024 * 1024;
  const MAX_EXPORT_CHUNK_CHARS = 4 * 1024 * 1024;
  // Ревизия 17: облака больше 48 млн точек сохраняются/экспортируются потоком бинарных кусков (PLY/LAS/XYZ/PTS/CSV/PCD).
  const MAX_EXPORT_CHUNK_BYTES = 32 * 1024 * 1024;
  const BIG_EXPORT_EXT = { ply: 'PLY', las: 'LAS', xyz: 'XYZ', pts: 'PTS', csv: 'CSV', pcd: 'PCD', obj: 'OBJ' };
  function exportChunkBuffer(v) {
    if (Buffer.isBuffer(v)) return v;
    if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    if (v instanceof ArrayBuffer) return Buffer.from(v);
    return null;
  }
  function ipcSender(event) {
    const sender = event && event.sender;
    if (!sender || sender.id == null || (sender.isDestroyed && sender.isDestroyed()) || !isTrustedIpcEvent(event)) return null;
    if (!grantCleanupHooked.has(sender.id)) {
      grantCleanupHooked.add(sender.id);
      try {
        sender.once('destroyed', () => {
          fileGrants.revokeSender(sender.id);
          grantCleanupHooked.delete(sender.id);
        });
      } catch (_) {}
    }
    return sender;
  }
  function resolveAuthorizedFile(event, requested, allowedExtensions) {
    const sender = ipcSender(event);
    if (!sender || typeof requested !== 'string' || !requested) return null;
    const stored = safeReadPath(requested);
    const abs = stored || fileGrants.resolveExistingFile(sender.id, requested);
    if (!abs || !hasAllowedExtension(abs, allowedExtensions)) return null;
    return abs;
  }
  function grantExistingOutput(event, outputPath) {
    const sender = ipcSender(event);
    if (!sender || !outputPath) return null;
    try { return fileGrants.grantExistingFile(sender.id, outputPath, { read: true, write: true }); }
    catch (_) { return null; }
  }
  function grantPlannedOutput(event, outputPath) {
    const sender = ipcSender(event);
    if (!sender || !outputPath) return null;
    try { return fileGrants.grantPlannedFile(sender.id, outputPath, { read: true, write: true }); }
    catch (_) { return null; }
  }
  function resolveAuthorizedOutput(event, outputPath) {
    const sender = ipcSender(event);
    return sender && outputPath ? fileGrants.resolvePlannedFile(sender.id, outputPath) : null;
  }
  ipcMain.on('bim:authorizePickedPath', (event, requested) => {
    event.returnValue = false;
    const sender = ipcSender(event);
    if (!sender || typeof requested !== 'string' || !requested) return;
    try {
      const abs = canonicalExistingFile(fs, requested);
      if (!hasAllowedExtension(abs, USER_PICK_EXT_ALLOW)) return;
      fileGrants.grantExistingFile(sender.id, abs, { read: true, write: false });
      event.returnValue = true;
    } catch (_) {}
  });
  function cloudJobKey(sender, jobId) {
    return String(sender && sender.id != null ? sender.id : 'unknown') + ':' + jobId;
  }
  function exportStreamFor(event, payload) {
    const id = typeof payload === 'string' ? payload : payload && payload.streamId;
    if (typeof id !== 'string' || !/^[a-f0-9]{48}$/.test(id)) return null;
    const session = activeExportStreams.get(id);
    return session && session.sender === (event && event.sender) ? session : null;
  }
  function waitForWriteStreamClose(stream) {
    if (!stream || stream.closed) return Promise.resolve();
    return new Promise(resolve => stream.once('close', resolve));
  }
  function removeExportStream(session, keepTemp) {
    if (!session) return Promise.resolve();
    if (session.cleanupPromise) return session.cleanupPromise;
    session.cleanupPromise = (async () => {
      session.cleaned = true;
      if (session.state !== 'committing' && session.state !== 'committed') session.state = 'cancelled';
      try { if (session.sender && session.onSenderDestroyed) session.sender.removeListener('destroyed', session.onSenderDestroyed); } catch (_) {}
      const writer = session.writer;
      if (writer && !writer.closed) {
        const closed = waitForWriteStreamClose(writer);
        try { if (!writer.destroyed) writer.destroy(); } catch (_) {}
        await closed;
      }
      if (!keepTemp) try { fs.unlinkSync(session.tempPath); } catch (error) { if (!error || error.code !== 'ENOENT') console.warn('[export-stream] temp cleanup failed:', error && error.message || error); }
      activeExportStreams.delete(session.id);
    })();
    return session.cleanupPromise;
  }
  // Streamed export is a bounded-memory path: PTX (text, validated) and, since revision 17, binary/text chunks of
  // PLY/LAS/XYZ/PTS/CSV/PCD for clouds that are read in parts. The renderer never supplies a destination path,
  // and every token is tied to the WebContents that opened the native save dialog.
  ipcMain.handle('bim:beginExportStream', async (event, payload) => {
    let session = null;
    try {
      const sender = event && event.sender;
      if (!sender || (sender.isDestroyed && sender.isDestroyed())) return { ok: false, error: 'invalid_sender' };
      const ext = String(payload && payload.ext || '').replace(/^\./, '').toLowerCase();
      if (ext !== 'ptx' && !Object.prototype.hasOwnProperty.call(BIG_EXPORT_EXT, ext)) return { ok: false, error: 'stream_format_not_supported' };
      const isPtx = ext === 'ptx';
      let expectedPoints = Number(payload && payload.expectedPoints);
      if (isPtx) {
        if (!Number.isSafeInteger(expectedPoints) || expectedPoints < 1 || expectedPoints > 2147483647) return { ok: false, error: 'invalid_point_count' };
      } else if (!Number.isSafeInteger(expectedPoints) || expectedPoints < 1 || expectedPoints > 4294967295 * 4) expectedPoints = null;
      let expectedBytes = null;
      if (!isPtx && payload && payload.expectedBytes != null) {
        expectedBytes = Number(payload.expectedBytes);
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > MAX_EXPORT_STREAM_BYTES) return { ok: false, error: 'invalid_expected_bytes' };
      }
      const activeForSender = Array.from(activeExportStreams.values()).filter(item => item.sender === sender && !item.cleaned).length;
      if (activeForSender >= MAX_EXPORT_STREAMS_PER_SENDER) return { ok: false, error: 'export_busy' };

      const requestedName = safeFilePart(payload && payload.name || ('pointcloud.' + ext));
      const defaultPath = path.extname(requestedName).toLowerCase() === '.' + ext ? requestedName : requestedName + '.' + ext;
      const options = {
        title: String(payload && payload.title || ('Экспорт · ' + ext.toUpperCase())).slice(0, 120),
        defaultPath,
        filters: [{ name: isPtx ? 'PTX' : BIG_EXPORT_EXT[ext], extensions: [ext] }]
      };
      let target = null;
      if (!isPtx && payload && payload.targetPath) {
        // тихое сохранение в уже выбранный пользователем файл (рабочая копия): путь должен быть ранее выдан этому окну
        target = resolveAuthorizedOutput(event, String(payload.targetPath));
        if (!target) return { ok: false, error: 'path_not_authorized' };
        if (path.extname(target).toLowerCase() !== '.' + ext) return { ok: false, error: 'invalid_output_extension' };
        target = path.resolve(target);
      } else {
        let owner = null;
        try { owner = BrowserWindow.fromWebContents(sender); } catch (_) {}
        const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
        if (!result || result.canceled || !result.filePath) return { ok: false, canceled: true };
        target = path.resolve(String(result.filePath));
        if (path.extname(target).toLowerCase() !== '.' + ext) target += '.' + ext;
      }
      const directory = path.dirname(target);
      const dirStat = fs.statSync(directory);
      if (!dirStat.isDirectory()) return { ok: false, error: 'output_directory_not_found' };
      if (fs.existsSync(target) && !fs.statSync(target).isFile()) return { ok: false, error: 'output_path_not_file' };

      const id = crypto.randomBytes(24).toString('hex');
      const tempName = '.' + path.basename(target).slice(0, 72) + '.bimtwin-' + id + '.tmp';
      const tempPath = path.join(directory, tempName);
      session = {
        id, sender, target, tempPath, expectedPoints, expectedBytes, ext,
        validator: isPtx ? new PTXStreamValidator(expectedPoints) : null,
        writer: null, state: 'opening', bytes: 0,
        writeChain: Promise.resolve(), error: null, cleaned: false
      };
      session.onSenderDestroyed = () => {
        if (session.state !== 'committing' && session.state !== 'committed') {
          removeExportStream(session, false).catch(error => console.warn('[export-stream] sender cleanup failed:', error && error.message || error));
        }
      };
      activeExportStreams.set(id, session);
      try { sender.on('destroyed', session.onSenderDestroyed); } catch (_) {}

      session.writer = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600, highWaterMark: 512 * 1024 });
      const opened = new Promise((resolve, reject) => {
        session.openResolve = resolve;
        session.openReject = reject;
      });
      session.writer.on('error', error => {
        session.error = error;
        if (session.openReject) {
          const reject = session.openReject;
          session.openResolve = null;
          session.openReject = null;
          reject(error);
        }
      });
      session.writer.once('open', () => {
        if (session.openResolve) session.openResolve();
        session.openResolve = null;
        session.openReject = null;
      });
      await opened;
      if (session.cleaned || session.error || (sender.isDestroyed && sender.isDestroyed())) {
        await removeExportStream(session, false);
        return { ok: false, canceled: true };
      }
      session.state = 'writing';
      return { ok: true, streamId: id, fileName: path.basename(target), expectedPoints };
    } catch (error) {
      if (session) await removeExportStream(session, false);
      return { ok: false, error: String(error && error.message || error) };
    }
  });

  ipcMain.handle('bim:writeExportStreamChunk', async (event, payload) => {
    const session = exportStreamFor(event, payload);
    if (!session) return { ok: false, error: 'invalid_or_expired_stream' };
    const isTextStream = !!session.validator;
    const text = isTextStream ? (payload && payload.text) : null;
    const binary = isTextStream ? null : exportChunkBuffer(payload && payload.bytes);
    const chunkOk = isTextStream
      ? (typeof text === 'string' && text.length > 0 && text.length <= MAX_EXPORT_CHUNK_CHARS)
      : (!!binary && binary.length > 0 && binary.length <= MAX_EXPORT_CHUNK_BYTES);
    if (session.state !== 'writing' || !chunkOk) {
      await removeExportStream(session, false);
      return { ok: false, error: 'invalid_stream_chunk' };
    }
    const operation = session.writeChain.then(async () => {
      if (session.cleaned || session.error || !['writing', 'finishing'].includes(session.state)) throw session.error || new Error('export stream was cancelled');
      const validated = isTextStream ? session.validator.push(text) : null;
      const bytes = isTextStream ? Buffer.from(text, 'ascii') : binary;
      if (session.bytes + bytes.length > MAX_EXPORT_STREAM_BYTES) throw new Error(session.ext.toUpperCase() + ' export exceeds 16 GiB safety limit');
      if (session.expectedBytes != null && session.bytes + bytes.length > session.expectedBytes) throw new Error('export stream is larger than announced');
      await new Promise((resolve, reject) => {
        try { session.writer.write(bytes, error => error ? reject(error) : resolve()); }
        catch (error) { reject(error); }
      });
      session.bytes += bytes.length;
      return { ok: true, bytes: session.bytes, points: validated ? validated.points : null, expectedPoints: session.expectedPoints };
    });
    session.writeChain = operation.catch(error => { session.error = error; });
    try { return await operation; }
    catch (error) {
      await removeExportStream(session, false);
      return { ok: false, error: String(error && error.message || error) };
    }
  });

  ipcMain.handle('bim:finishExportStream', async (event, payload) => {
    const session = exportStreamFor(event, payload);
    if (!session) return { ok: false, error: 'invalid_or_expired_stream' };
    if (session.state !== 'writing') return { ok: false, error: 'stream_not_writable' };
    session.state = 'finishing';
    try {
      await session.writeChain;
      if (session.cleaned || session.error) throw session.error || new Error('export stream was cancelled');
      if (session.validator) {
        const validated = session.validator.finish();
        if (validated.bytes !== session.bytes || validated.points !== session.expectedPoints) throw new Error('PTX stream integrity check failed');
      } else if (session.bytes < 1 || (session.expectedBytes != null && session.bytes !== session.expectedBytes)) {
        throw new Error('export stream integrity check failed');
      }
      await new Promise((resolve, reject) => {
        session.writer.once('error', reject);
        session.writer.once('finish', resolve);
        session.writer.end();
      });
      await waitForWriteStreamClose(session.writer);
      if (session.error) throw session.error;

      session.state = 'committing';
      const saved = await saveCloudOutputFromTemp(session.target, session.tempPath, {
        operation: 'pointcloud.export.stream',
        format: session.ext
      });
      grantExistingOutput(event, saved.path);
      session.state = 'committed';
      await removeExportStream(session, false);
      return {
        ok: true, path: saved.path, sha256: saved.sha256, bytes: saved.bytes,
        backupPath: saved.backupPath, noOp: !!saved.noOp,
        warnings: saved.warnings || []
      };
    } catch (error) {
      const preserve = session.state === 'committing' && fs.existsSync(session.tempPath);
      const recoveryPath = preserve ? session.tempPath : null;
      await removeExportStream(session, preserve);
      return { ok: false, error: String(error && error.message || error), recoveryPath };
    }
  });

  ipcMain.handle('bim:cancelExportStream', async (event, payload) => {
    const session = exportStreamFor(event, payload);
    if (!session) return { ok: true, alreadyClosed: true };
    if (session.state === 'committing' || session.state === 'committed') return { ok: false, error: 'stream_already_committing' };
    await removeExportStream(session, false);
    return { ok: true, cancelled: true };
  });

  ipcMain.on('bim:cancelCloudParse', (event, payload) => {
    const jobId = typeof payload === 'string' ? payload : payload && payload.jobId;
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return;
    const job = activeCloudParseJobs.get(cloudJobKey(event && event.sender, jobId));
    if (job) {
      try { job.controller.abort(); } catch (_) {}
    }
  });
  // Удаление движущихся объектов (люди, машины, следы) по траектории сканера: LAS с GPS-временем + poses.csv (Lixel).
  // Расчёт — в фоновом потоке (dynamic-clean-worker.js); в окно возвращается только список «движущихся» вокселей.
  const activeDynCleanJobs = new Map();
  const scanFolderPoses = new Map();   // облако → траектория, найденные при открытии папки сканера (ревизия 19)
  function findTrajectoryNear(lasAbs) {
    try { const k = path.resolve(lasAbs), f = scanFolderPoses.get(process.platform === 'win32' ? k.toLowerCase() : k); if (f && fs.statSync(f).isFile()) return f; } catch (_) {}
    const names = ['poses.csv', 'trajectory.csv', 'traj.csv', 'poses.txt', 'trajectory.txt'];
    const dirs = [];
    let d = path.dirname(lasAbs);
    for (let up = 0; up < 3 && d; up++) { dirs.push(d, path.join(d, 'project_data')); const nd = path.dirname(d); if (nd === d) break; d = nd; }
    for (const dir of dirs) for (const nm of names) { const f = path.join(dir, nm); try { if (fs.statSync(f).isFile()) return f; } catch (_) {} }
    try {   // проект Lixel рядом: <папка>/<проект>/project_data/poses.csv
      const base = path.dirname(lasAbs);
      for (const e of fs.readdirSync(base, { withFileTypes: true })) { if (!e.isDirectory()) continue; const f = path.join(base, e.name, 'project_data', 'poses.csv'); try { if (fs.statSync(f).isFile()) return f; } catch (_) {} }
    } catch (_) {}
    return null;
  }
  // worker_threads не запускают JavaScript из app.asar надёжно — в сборке поток и его модули распакованы (build.asarUnpack)
  function unpackedWorker(name) {
    let p = path.join(__dirname, name);
    if (process.versions && process.versions.electron && process.resourcesPath) {
      const u = path.join(process.resourcesPath, 'app.asar.unpacked', name);
      try { if (fs.existsSync(u)) p = u; } catch (_) {}
    }
    return p;
  }
  function dynOptsFrom(src) {   // белый список настроек расчёта движущихся объектов
    src = src || {}; const opt = {};
    const num = (k, lo, hi) => { const v = Number(src[k]); if (Number.isFinite(v) && v >= lo && v <= hi) opt[k] = v; };
    num('voxel', 0.03, 0.5); num('radius', 5, 200); num('ratio', 0.1, 5); num('fMin', 1, 50); num('minCluster', 1, 1000); num('maxRay', 5, 300); num('rayStep', 1, 64); num('maxSeen', 0, 3600);
    // ревизия 19: «следы» по времени точек (работают и без траектории)
    if (src.trail === false) opt.trail = false;
    else if (src.trail && typeof src.trail === 'object') {
      const t = {}, tn = (k, lo, hi) => { const v = Number(src.trail[k]); if (Number.isFinite(v) && v >= lo && v <= hi) t[k] = v; };
      tn('spanMax', 0.2, 10); tn('minTravel', 0.2, 20); tn('minHits', 1, 20); tn('voxel', 0.05, 0.5);
      // ревизия 20: «снимки» (копии идущего человека в ключевых кадрах) и «ушёл/пришёл» — без траектории
      tn('snapSpan', 0.3, 30); tn('supMin', 2, 60); tn('supRatio', 1, 50); tn('snapCluster', 1, 1000); tn('touchMax', 0, 1); tn('occlMargin', 0, 60);
      opt.trail = t;
    }
    return opt;
  }
  ipcMain.handle('bim:findTrajectory', (event, a) => {
    const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), CLOUD_EXT_ALLOW);
    if (!abs) return { ok: false, error: 'path_not_authorized' };
    const f = findTrajectoryNear(abs);
    if (!f) return { ok: true, path: null };
    const sender = ipcSender(event); let g = null;
    try { g = sender ? fileGrants.grantExistingFile(sender.id, f, { read: true }) : null; } catch (_) { g = null; }
    return { ok: true, path: g ? f : null };
  });
  ipcMain.handle('bim:pickTrajectory', async (event) => {
    const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
    const owner = BrowserWindow.fromWebContents(sender);
    const options = { title: 'Траектория сканера (poses.csv из проекта Lixel)', properties: ['openFile'], filters: [{ name: 'Траектория (CSV/TXT)', extensions: ['csv', 'txt'] }] };
    const res = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, cancelled: true };
    const f = res.filePaths[0];
    try { fileGrants.grantExistingFile(sender.id, f, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
    return { ok: true, path: f };
  });
  // Ревизия 22: сырой файл сканера (.xbin) рядом с облаком — кадры камер для цвета по фото (как Lixel Studio)
  function findXbinNear(lasAbs) {
    try { const f = require('./xbin-core').findNear(lasAbs); if (f) return f; } catch (_) {}
    try {   // облако отдельно, а траектория — из проекта: <проект>/project_data/poses.csv → <проект>/*.xbin
      const tr = findTrajectoryNear(lasAbs);
      if (tr) { const proj = path.dirname(path.dirname(tr)); for (const e of fs.readdirSync(proj, { withFileTypes: true })) if (e.isFile() && /\.xbin$/i.test(e.name)) return path.join(proj, e.name); }
    } catch (_) {}
    return null;
  }
  ipcMain.handle('bim:findXbin', (event, a) => {
    const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), CLOUD_EXT_ALLOW);
    if (!abs) return { ok: false, error: 'path_not_authorized' };
    const f = findXbinNear(abs);
    if (!f) return { ok: true, path: null };
    const sender = ipcSender(event); let g = null;
    try { g = sender ? fileGrants.grantExistingFile(sender.id, f, { read: true }) : null; } catch (_) { g = null; }
    let size = 0; try { size = fs.statSync(f).size; } catch (_) {}
    return { ok: true, path: g ? f : null, size };
  });
  ipcMain.handle('bim:pickXbin', async (event) => {
    const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
    const owner = BrowserWindow.fromWebContents(sender);
    const options = { title: 'Сырой файл сканера (*.xbin из проекта Lixel)', properties: ['openFile'], filters: [{ name: 'Файл сканера XGRIDS (XBIN)', extensions: ['xbin'] }] };
    const res = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, cancelled: true };
    const f = res.filePaths[0];
    try { fileGrants.grantExistingFile(sender.id, f, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
    return { ok: true, path: f };
  });
  // Ревизия 23: «Открыть» → файл .xbin (сырые данные сканера Lixel). Читаются только начало .xbin и заголовки облаков в папке проекта;
  // окну выдаётся чтение выбранного облака и траектории, траектория запоминается для облака (движущиеся объекты, цвет по фото).
  ipcMain.handle('bim:openXbin', (event, a) => {
    const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
    const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), new Set(['.xbin']));
    if (!abs) return { ok: false, error: 'path_not_authorized', message: 'Нет доступа к файлу .xbin — выберите его через «Открыть».' };
    let info = null;
    try { info = require('./xbin-project').inspect(abs); }
    catch (e) { return { ok: false, error: 'xbin_invalid', message: String((e && e.message) || e) }; }
    if (info.cloud) {
      try { fileGrants.grantExistingFile(sender.id, info.cloud.path, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
      if (info.poses) {
        try { fileGrants.grantExistingFile(sender.id, info.poses.path, { read: true }); const k = path.resolve(info.cloud.path); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, info.poses.path); }
        catch (_) { info.poses = null; }
      }
    } else {
      // r254: в папке нет LAS, но есть родное облако Lixel (map_potree / project_data/model) —
      // отдаём окну данные для авто-конвертации в map.las.
      const root = path.dirname(abs);
      let pd = null; try { pd = potree2las.findPotreeDir(root); } catch (_) { pd = null; }
      if (pd) {
        try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
        info.potree = { dir: pd, root, out: path.join(root, 'map.las') };
      } else if (info.xbin && info.xbin.lidarReady && info.poses && info.poses.n) {
        // r255: в папке только сырой .xbin и траектория — облака нет вовсе. Окно соберёт облако из лидара,
        // покрасит его по фото кадров и сохранит map.las рядом с .xbin. На чтение папку открываем сразу,
        // на запись — только один будущий файл map.las (grantPlannedFile), сама папка на запись не открывается.
        try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
        const mapLas = path.join(root, 'map.las');
        let planned = null; try { planned = grantPlannedOutput(event, mapLas); } catch (_) { planned = null; }
        info.scanDir = root;
        info.needsBuild = true;
        info.mapLasPath = planned || mapLas;
        info.mapLasWritable = !!planned;
      }
    }
    return Object.assign({ ok: true }, info);
  });

  // r254: конвертация родного облака Lixel (potree 2.x: metadata.oct/json + octree.bin) в LAS рядом (map.las).
  const activePotreeJobs = new Map();
  ipcMain.handle('bim:lixelPotreeToLas', async (event, a) => {
    try {
      a = a || {};
      const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
      const dir = path.resolve(String(a.dir || ''));
      let pd = ''; try { pd = potree2las.findPotreeDir(dir); } catch (_) { pd = ''; }
      if (!pd) return { ok: false, error: 'no_potree', message: 'В папке не найдено облако Lixel (map_potree / project_data/model).' };
      let dirOk = false;
      try { const probe = potree2las.metaPath(pd); if (probe && fileGrants.resolveExistingFile(sender.id, probe)) dirOk = true; } catch (_) {}
      if (!dirOk) { return { ok: false, error: 'path_not_authorized', message: 'Папка не выбрана через диалог — откройте её через «Открыть папку сканера» или .xbin.' }; }
      const out = path.join(dir, 'map.las');
      if (fs.existsSync(out) && fs.statSync(out).size > 1024) {
        try { fileGrants.grantExistingFile(sender.id, out, { read: true }); } catch (_) {}
        return { ok: true, path: out, name: path.basename(out), cached: true };
      }
      const key = cloudJobKey(sender, 'potree2las');
      if (activePotreeJobs.has(key)) return { ok: false, error: 'already_running' };
      const job = { cancelled: false };
      activePotreeJobs.set(key, job);
      const onProgress = (f, label) => { try { if (!(sender.isDestroyed && sender.isDestroyed())) sender.send('bim:lixelPotreeProgress', { progress: f, label }); } catch (_) {} };
      try {
        const r = await potree2las.potreeToLas(pd, out, onProgress, job);
        try { fileGrants.grantExistingFile(sender.id, out, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
        return { ok: true, path: out, name: path.basename(out), points: r.points };
      } finally { activePotreeJobs.delete(key); }
    } catch (e) { return { ok: false, error: 'convert_failed', message: String((e && e.message) || e) }; }
  });
  // Ревизия 24: облако точек из сырого лидара .xbin (когда в папке проекта нет map.las / экспорта Lixel Studio).
  // Нужны калибровки из .xbin и траектория poses.csv проекта; результат — LAS рядом с .xbin («<имя>-lidar.las»), окну выдаётся его чтение.
  const activeXbinCloudJobs = new Map();
  const XBIN_DENSITY = { normal: 40e6, high: 120e6, all: 0 };
  ipcMain.handle('bim:xbinBuildCloud', async (event, a) => {
    let partFile = null;
    try {
      a = a || {};
      const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
      // r273: сборку облака из сырого .xbin выполняет только буквальный движок r46 (отдельное приложение).
      // Новый пайплайн (recolor/densify/sharpen и т.п.) не запускается — иначе тон/цвет/кайма отличаются от r46.
      // Отвечаем одинаково даже без выданного доступа: это не «нет прав», а «обработка в другом приложении».
      return externalEngineResponse({ launch: launchExternalScanEngine(), xbinPath: a && a.path ? String(a.path) : null });
      /* r273: прежний путь новой обработки оставлен ниже только как справка и не исполняется. */
      const abs = resolveAuthorizedFile(event, String(a.path || ''), new Set(['.xbin']));
      if (!abs) return { ok: false, error: 'path_not_authorized', message: 'Нет доступа к файлу .xbin — выберите его через «Открыть».' };
      const jobId = typeof a.jobId === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(a.jobId) ? a.jobId : crypto.randomBytes(12).toString('hex');
      const key = cloudJobKey(sender, 'xl:' + jobId);
      if (activeXbinCloudJobs.has(key)) return { ok: false, error: 'duplicate_job_id' };
      let info = null; try { info = require('./xbin-project').inspect(abs); } catch (e) { return { ok: false, error: 'xbin_invalid', message: String((e && e.message) || e) }; }
      if (!info.xbin.lidarReady) return { ok: false, error: 'no_calibration', message: 'В .xbin нет калибровок лидара и мотора — облако из него не собрать.' };
      if (!info.poses || !info.poses.path) return { ok: false, error: 'no_trajectory', message: 'Не найдена траектория сканера (project_data/poses.csv) в папке проекта .xbin.' };
      const pst = fs.statSync(info.poses.path); if (pst.size > 512 * 1024 * 1024) return { ok: false, error: 'trajectory_too_large' };
      const posesText = fs.readFileSync(info.poses.path, 'utf8');
      // Ревизия 145: для «качества как Lixel» дефолт — все точки без прореживания; «нормальная» плотность — опцией.
      // r272: как в r44 — по умолчанию сборка ~40 млн точек (normal). «all» (637M) даёт шумную реконструкцию,
      // включается только явным выбором плотности пользователем.
      const density = Object.prototype.hasOwnProperty.call(XBIN_DENSITY, a.density) ? a.density : 'normal';
      const dir = projectOutputDir(a.projectId) || path.dirname(abs), stem = path.basename(abs).replace(/\.xbin$/i, '') + '-lidar';
      cleanupStaleCloudTemp(dir);   // ревизия 37
      let target = null; for (let i = 0; i < 1000 && !target; i++) { const f = path.join(dir, stem + (i ? '-' + (i + 1) : '') + '.las'); if (!fs.existsSync(f) && !fs.existsSync(f + '.part')) target = f; }
      if (!target) return { ok: false, error: 'no_name' };
      // место: ~34 байта на точку; «все точки» — до ~1 байта LAS на 0,6 байта пакетов лидара (оценка сверху — размер .xbin)
      const need = density === 'all' ? info.xbin.size * 1.2 : XBIN_DENSITY[density] * 34 * 1.05;
      try { const sf = fs.statfsSync(dir); const free = Number(sf.bavail) * Number(sf.bsize); if (Number.isFinite(free) && free < Math.min(need, info.xbin.size * 1.2)) return { ok: false, error: 'no_space', message: 'Недостаточно места на диске рядом с .xbin: нужно около ' + (need / 1073741824).toFixed(1) + ' ГБ, свободно ' + (free / 1073741824).toFixed(1) + ' ГБ.' }; } catch (_) {}
      partFile = target + '.part';
      // ревизия 25: refine — уточнение траектории по самому облаку (xbin-refine.js), самомаска корпуса сканера — всегда
      // ревизия 37: edge — фильтр смешанных отражений и пыли по кольцу лидара (xbin-lidar.walk), по умолчанию включён
      // ревизия 143: fast — быстрое уточнение (2 итерации, regRate 12000, ранний выход); по умолчанию включено,
      // как рекомендовано для длинных сканов; для коротких явное fast=false даёт прежние 3 итерации/20000
      const opt = { maxPoints: XBIN_DENSITY[density] || 0, step: density === 'all' ? 1 : 0, refine: a.refine === true, fast: a.fast !== false, edge: a.edge !== false };
      opt.durationSec = Number((info && info.poses && info.poses.duration) || 0);
      opt.fusion = a.fusion === true ? 'auto' : false;
      // ревизия 36: цвет точек — по фото камер (настоящий цвет, по умолчанию, если в .xbin есть камеры) или серый (яркость отражения лидара)
      const photo = a.color !== 'gray' && !!(info.xbin && info.xbin.photoReady);
      const W0 = photo ? 0.5 : 1;   // доля прогресса на сборку
      const worker = new Worker(unpackedWorker('xbin-lidar-worker.js'), { workerData: { xbinPath: abs, posesText, outPath: target, opt } });
      const job = { worker, cancelled: false, finished: false, recolorStop: null };
      const r = await new Promise(resolve => {
        const finish = x => { if (job.finished) return; job.finished = true; activeXbinCloudJobs.delete(key); try { sender.removeListener('destroyed', onGone); } catch (_) {} resolve(x); };
        const onGone = () => { job.cancelled = true; try { worker.terminate().catch(() => {}); } catch (_) {} };
        activeXbinCloudJobs.set(key, job);
        try { sender.once('destroyed', onGone); } catch (_) {}
        worker.on('message', m => {
          if (!m || job.finished) return;
          if (m.type === 'progress') { try { if (!(sender.isDestroyed && sender.isDestroyed())) sender.send('bim:xbinCloudProgress', { jobId, progress: W0 * (Number(m.progress) || 0), label: m.label }); } catch (_) {} }
          else if (m.type === 'result') { job.finished = true; activeXbinCloudJobs.set(key, job); try { sender.removeListener('destroyed', onGone); } catch (_) {} resolve(m.result || { ok: false }); }
        });
        worker.on('error', e => finish({ ok: false, error: String((e && e.message) || e) }));
        worker.on('exit', code => { if (job.cancelled) finish({ ok: false, cancelled: true, error: 'cancelled' }); else finish({ ok: false, error: 'xbin_worker_exit_' + code }); });
      });
      if (!r.ok) { activeXbinCloudJobs.delete(key); try { fs.rmSync(partFile, { force: true }); } catch (_) {} return r; }
      partFile = null;
      let photoStats = null, photoWarning = null;
      if (photo) {
        const onGone2 = () => { job.cancelled = true; try { if (job.recolorStop) job.recolorStop(); } catch (_) {} };
        try { sender.once('destroyed', onGone2); } catch (_) {}
        try {
          const send = (f, label) => { try { if (!(sender.isDestroyed && sender.isDestroyed())) sender.send('bim:xbinCloudProgress', { jobId, progress: W0 + (1 - W0) * f, label: label || 'Цвет по фото камер…' }); } catch (_) {} };
          send(0, 'Цвет по фото камер: подготовка…');
          const pc = job.cancelled ? { ok: false, cancelled: true } : await photoColorLas(target, target, abs, posesText, send, job);
          if (pc.ok) { const s0 = pc.stats || {}; photoStats = { points: s0.points, colored: s0.colored, frames: s0.frames, cameras: s0.cameras, seconds: Math.round((s0.ms || 0) / 1000) }; }
          else if (pc.cancelled || job.cancelled) photoWarning = 'цвет по фото отменён — облако осталось серым (яркость отражения лидара)';
          else photoWarning = pc.message || pc.error || 'ошибка';
        } finally { activeXbinCloudJobs.delete(key); try { sender.removeListener('destroyed', onGone2); } catch (_) {} }
      } else activeXbinCloudJobs.delete(key);
      try { fileGrants.grantExistingFile(sender.id, target, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
      try { fileGrants.grantExistingFile(sender.id, info.poses.path, { read: true }); const k = path.resolve(target); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, info.poses.path); } catch (_) {}
      const r1 = v => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null), rf = r.refine ? { residualBeforeMm: r1(r.refine.residualBeforeMm), residualAfterMm: r1(r.refine.residualAfterMm), seconds: Math.round(r.refine.seconds || 0), fast: !!r.refine.fast, avgIterations: r.refine.avgIterations, windows: r.refine.windows } : null;
      return { ok: true, path: target, name: path.basename(target), inProjectFolder: !!projectOutputDir(a.projectId), points: r.points, step: r.step, seconds: r.seconds, trajectory: info.poses.name, density, refine: rf, edge: Number(r.edge) || 0,
        color: photoStats ? 'photo' : 'gray', photo: photoStats, photoWarning, photoAvailable: !!(info.xbin && info.xbin.photoReady) };
    } catch (e) {
      if (partFile) { try { fs.rmSync(partFile, { force: true }); } catch (_) {} }
      return { ok: false, error: 'xbin_lidar_failed', message: String((e && e.message) || e) };
    }
  });
  // r273: явный запуск приложения r46 (в нём — буквальная обработка сканера r46; ярлык «ОБРАБОТКА-СКАНЕРА-r46.bat»).
  ipcMain.handle('bim:openExternalEngine', (event) => {
    const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
    return Object.assign({ ok: true }, launchExternalScanEngine());
  });
  ipcMain.on('bim:cancelXbinCloud', (event, payload) => {
    const jobId = typeof payload === 'string' ? payload : payload && payload.jobId;
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return;
    const job = activeXbinCloudJobs.get(cloudJobKey(event && event.sender, 'xl:' + jobId));
    if (!job || job.cancelled) return;
    job.cancelled = true;
    try { if (job.recolorStop) job.recolorStop(); } catch (_) {}   // ревизия 36: идёт цвет по фото — облако остаётся серым
    if (!job.finished) { try { job.worker.terminate().catch(() => {}); } catch (_) {} }
  });
  // r255: папка скана без map.las и без map_potree — собранное из сырого .xbin облако кладём рядом с .xbin
  // как map.las, чтобы следующее открытие папки/.xbin поднимало готовое облако без пересборки и перекраски.
  // Запись разрешена только для конкретного map.las в папке, открытой через диалог (grantPlannedFile):
  // сама папка на запись не открывается. Существующий map.las не перезаписывается — он и есть готовое облако.
  ipcMain.handle('bim:xbinSaveMapLas', async (event, a) => {
    let tmp = null;
    try {
      a = a || {};
      const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
      const src = resolveAuthorizedFile(event, String(a.path || ''), new Set(['.las']));
      if (!src) return { ok: false, error: 'path_not_authorized', message: 'Нет доступа к собранному облаку LAS.' };
      const xbinAbs = resolveAuthorizedFile(event, String(a.xbinPath || ''), new Set(['.xbin']));
      if (!xbinAbs) return { ok: false, error: 'xbin_not_authorized', message: 'Нет доступа к файлу .xbin — откройте его через «Открыть».' };
      const dir = path.dirname(xbinAbs), out = path.join(dir, 'map.las');
      const approved = resolveAuthorizedOutput(event, out);   // право записи только на этот файл
      if (!approved) return { ok: false, error: 'no_write', message: 'Папка скана открыта только на чтение — map.las рядом с .xbin не сохранён.' };
      let posesAbs = null, points = null;
      try { const info = require('./xbin-project').inspect(xbinAbs); if (info && info.poses && info.poses.path) posesAbs = info.poses.path; } catch (_) {}
      if (fs.existsSync(approved)) {
        let size = 0; try { size = fs.statSync(approved).size; } catch (_) {}
        if (size > 1024) {
          try { fileGrants.grantExistingFile(sender.id, approved, { read: true, write: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
          if (posesAbs) { try { const k = path.resolve(approved); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, posesAbs); } catch (_) {} }
          try { const li = require('./xbin-project').lasInfo(approved); points = li ? li.points : null; } catch (_) {}
          return { ok: true, path: approved, name: 'map.las', cached: true, size, points };
        }
      }
      const srcSize = fs.statSync(src).size;
      const normDir = (f) => { const r = path.resolve(f); return process.platform === 'win32' ? r.toLowerCase() : r; };
      const sameDir = normDir(path.dirname(src)) === normDir(dir);
      if (!sameDir && srcSize > 1024) {   // переименование в той же папке места не требует, копия — требует
        try { const sf = fs.statfsSync(dir); const free = Number(sf.bavail) * Number(sf.bsize); if (Number.isFinite(free) && free < srcSize * 1.05) return { ok: false, error: 'no_space', message: 'Рядом с .xbin недостаточно места для map.las: нужно около ' + (srcSize / 1073741824).toFixed(1) + ' ГБ.' }; } catch (_) {}
      }
      let moved = false;
      if (sameDir) { try { fs.renameSync(src, approved); moved = true; } catch (_) { moved = false; } }
      if (!moved) {
        tmp = approved + '.part';
        try { fs.copyFileSync(src, tmp); fs.renameSync(tmp, approved); } catch (e) { return { ok: false, error: 'save_failed', message: 'Не удалось сохранить map.las: ' + String((e && e.message) || e) }; }
        finally { try { if (tmp && fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }); } catch (_) {} }
      }
      try { fileGrants.grantExistingFile(sender.id, approved, { read: true, write: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
      if (posesAbs) { try { const k = path.resolve(approved); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, posesAbs); } catch (_) {} }
      try { const li = require('./xbin-project').lasInfo(approved); points = li ? li.points : null; } catch (_) {}
      return { ok: true, path: approved, name: 'map.las', size: srcSize, points, copied: !moved };
    } catch (e) { return { ok: false, error: 'map_las_failed', message: String((e && e.message) || e) }; }
  });
  // Цвет по фото: скрытое окно с пустой страницей без скриптов (CSP default-src 'none'), contextIsolation включена,
  // nodeIntegration выключена; кадры H.264 декодирует WebCodecs в preload (recolor-host-preload.js), расчёт — recolor-core.js.
  // Переходы и новые окна запрещены; окно закрывается по окончании задачи, при отмене — сразу.
  function runPhotoRecolor(cfg, onProgress, job) {
    return new Promise((resolve) => {
      let win = null, done = false;
      const finish = (r) => {
        if (done) return; done = true;
        ipcMain.removeListener('recolor:progress', onProg); ipcMain.removeListener('recolor:done', onDone); ipcMain.removeListener('recolor:ready', onReady);
        job.recolorStop = null;
        const w = win; win = null; if (w && !w.isDestroyed()) { try { w.destroy(); } catch (_) {} }
        resolve(r);
      };
      const mine = (e) => !!(win && !win.isDestroyed() && e && e.sender === win.webContents);
      const onProg = (e, m) => { if (mine(e) && m) { try { onProgress(Math.max(0, Math.min(1, Number(m.f) || 0)), String(m.label || '')); } catch (_) {} } };
      const onDone = (e, m) => { if (mine(e)) finish(m && typeof m === 'object' ? m : { ok: false, error: 'no_result' }); };
      const onReady = (e) => { if (mine(e)) { try { win.webContents.send('recolor:start', Object.assign({ appDir: __dirname }, cfg)); } catch (err) { finish({ ok: false, error: String((err && err.message) || err) }); } } };
      ipcMain.on('recolor:progress', onProg); ipcMain.on('recolor:done', onDone); ipcMain.on('recolor:ready', onReady);
      job.recolorStops = job.recolorStops || [];
    const myStop = () => finish({ ok: false, cancelled: true, error: 'cancelled' });
    job.recolorStops.push(myStop);
    job.recolorStop = () => { for (const s of job.recolorStops) { try { s(); } catch (_) {} } };
      try {
        win = new BrowserWindow({ show: false, width: 320, height: 240, skipTaskbar: true, title: 'BIM Twin: цвет по фото',
          webPreferences: { preload: path.join(__dirname, 'recolor-host-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false,
            backgroundThrottling: false, spellcheck: false, webgl: false, devTools: false } });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', (ev) => { try { ev.preventDefault(); } catch (_) {} });
        win.webContents.on('render-process-gone', (_e, d) => finish({ ok: false, error: 'окно декодера закрылось (' + ((d && d.reason) || 'сбой') + ')' }));
        win.on('closed', () => finish({ ok: false, error: 'recolor_window_closed' }));
        win.loadFile(path.join(__dirname, 'recolor-host.html')).catch((e) => finish({ ok: false, error: String((e && e.message) || e) }));
      } catch (e) { finish({ ok: false, error: String((e && e.message) || e) }); }
    });
  }
  // Ревизия 36: настоящий цвет облаку из лидара .xbin — перекраска по кадрам камер того же .xbin в новый LAS рядом.
  // У облака из лидара RGB — серая яркость отражения; здесь каждая точка получает цвет из кадров обеих камер (recolor-core.js).
  // Результат пишется во временную папку рядом и переименовывается в dst только после успеха; при ошибке или отмене исходник не тронут.
  // r181: при параллельной раскраске пиковый объём временных LAS ≈ 2× исходника (тайлы + склейка/пост),
  // поэтому оценка свободного места должна это учитывать — иначе на 600+ млн точек операция падала в конце.
  function photoColorNeed(srcSize, points) { return srcSize * 2.25 + Math.max(0, points) * 2; }
  // r179: цвет по фото параллельно — облако режется на тайлы по времени, каждый тайл красит своё окно
  async function photoColorAuto(srcAbs, dstAbs, xbinAbs, posesText, onProgress, job, opt) {
    opt = opt && typeof opt === 'object' ? opt : {};
    let pts = 0; { let fd = null; try { fd = fs.openSync(srcAbs, 'r'); pts = require('./recolor-core').readHeader(fd).n || 0; } catch (_) { pts = 0; } finally { if (fd != null) { try { fs.closeSync(fd); } catch (_) {} } } }
    const cores = (() => { try { const os = require('os'); return os.availableParallelism ? os.availableParallelism() : os.cpus().length; } catch (_) { return 4; } })();
    let workers = opt.workers != null ? Math.max(1, opt.workers | 0) : Math.max(1, Math.min(6, cores - 1));
    if (opt.parallel === false || workers <= 1 || pts < (opt.parallelMinPoints || 200000)) workers = 1;
    const tileOpt = Object.assign({}, opt, { improve: opt.improve !== false });
    const userDenoise = opt.denoise !== false;   // r183: денойз в посте должен включаться, хотя в тайлах он выключен
    if (workers > 1) {
      tileOpt.decodePool = Math.max(1, Math.min(6, Math.floor(Math.max(1, cores - 1) / workers)));
      tileOpt.pilotFrames = Math.max(32, Math.min(opt.pilotFrames || 160, Math.round(160 / workers)));
      tileOpt.fill = false; tileOpt.denoise = false;   // r179: глобальный post после склейки тайлов
      try {
        const RP = require('./recolor-parallel');
        const r = await RP.parallelRecolor({
          src: srcAbs, dst: dstAbs, xbin: xbinAbs, posesText, tmpDir: path.dirname(dstAbs), opt: tileOpt, workers,
          runOne: (cfg, onProg) => runPhotoRecolor(cfg, onProg, job),
          onProgress: (f, label) => { try { if (f < 0.86) onProgress(f * 0.86, label); } catch (_) {} },
          job, log: () => {}
        });
        if (r && r.ok && opt.post !== false) {
          try {
            const postTmp = dstAbs + '.post.tmp';
            const PP = require('./recolor-post');
            const tiles = (r.stats && r.stats.tiles) || [];
            let post;
            if (tiles.length > 1) {
              // r181: пост-обработка (заполнение/денойз) идёт в worker_threads, а не в main-процессе —
              // иначе на 600+ млн точек окно зависает на десятки минут (регрессия «облако осталось серым»).
              const ppWorkers = Math.max(1, Math.min(workers, tiles.length));
              const ranges = tiles.map(T => ({ start: T.rows, count: T.count, margin: Math.max(20000, Math.round(T.count * 0.06)) }));
              try { onProgress(0.86, 'Цвет по фото: заполнение серых зон и денойз…'); } catch (_) {}
              post = await PP.postParallel({ gray: srcAbs, colorIn: dstAbs, colorOut: postTmp, ranges, workers: ppWorkers, opt: Object.assign({}, tileOpt, { denoise: userDenoise }),
                onProgress: (q) => { try { onProgress(0.87 + 0.1 * Math.max(0, Math.min(1, q)), 'Цвет по фото: заполнение серых зон и денойз… ' + Math.round(100 * Math.max(0, Math.min(1, q))) + '%'); } catch (_) {} },
                log: () => { try { onProgress(0.98, 'Цвет по фото: склейка…'); } catch (_) {} } });
            } else {
              post = await PP.postColor(srcAbs, dstAbs, postTmp, Object.assign({}, tileOpt, { denoise: userDenoise }), () => {});
            }
            try { fs.rmSync(dstAbs, { force: true }); } catch (_) {}
            fs.renameSync(postTmp, dstAbs);
            r.stats.post = post; r.stats.colored = post.colored; r.stats.filled = (post.fill && post.fill.filled) || 0;
          } catch (e) { r.postWarning = String((e && e.message) || e); }
        }
        return r;
      } catch (e) { return { ok: false, error: 'parallel_failed', message: String((e && e.message) || e) }; }
    }
    const pr = await runPhotoRecolor({ src: srcAbs, dst: dstAbs, xbin: xbinAbs, posesText, tmpDir: path.dirname(dstAbs), opt: tileOpt }, onProgress, job);
    return pr;
  }

  async function photoColorLas(srcAbs, dstAbs, xbinAbs, posesText, onProgress, job, opt) {
    const dir = path.dirname(dstAbs);
    let st = null; try { st = fs.statSync(srcAbs); } catch (e) { return { ok: false, error: 'no_source', message: 'облако не найдено' }; }
    let pts = 0; { let fd = null; try { fd = fs.openSync(srcAbs, 'r'); pts = require('./recolor-core').readHeader(fd).n || 0; } catch (_) { pts = 0; } finally { if (fd != null) { try { fs.closeSync(fd); } catch (_) {} } } }
    const need = photoColorNeed(st.size, pts);
    try { const sf = fs.statfsSync(dir); const free = Number(sf.bavail) * Number(sf.bsize); if (Number.isFinite(free) && free < need) return { ok: false, error: 'no_space', message: 'для цвета по фото не хватает места на диске: нужно около ' + (need / 1073741824).toFixed(1) + ' ГБ, свободно ' + (free / 1073741824).toFixed(1) + ' ГБ' }; } catch (_) {}
    let tmp = null;
    try {
      tmp = fs.mkdtempSync(path.join(dir, '.bimtwin-color-'));
      const out = path.join(tmp, 'color.las');
      const pr = await photoColorAuto(srcAbs, out, xbinAbs, posesText, onProgress, job, opt);
      if (job.cancelled || (pr && pr.cancelled)) return { ok: false, cancelled: true, error: 'cancelled' };
      if (!pr || !pr.ok) return { ok: false, error: 'photo_failed', message: String((pr && (pr.message || pr.error)) || 'ошибка перекраски') };
      if (!(pr.stats && pr.stats.colored > 0)) return { ok: false, error: 'photo_none', message: 'ни одна точка не получила цвет с кадров камер (кадры не совпали по времени с облаком)' };
      try { fs.rmSync(dstAbs, { force: true }); } catch (_) {}
      fs.renameSync(out, dstAbs);
      return { ok: true, path: dstAbs, stats: pr.stats };
    } catch (e) { return { ok: false, error: 'photo_failed', message: String((e && e.message) || e) }; }
    finally { if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} } }
  }
  const activePhotoColorJobs = new Map();
  // «Цвет по фото камер» для уже открытого облака (в том числе серого облака из лидара): новый LAS «<имя>-color.las» рядом
  ipcMain.handle('bim:photoColorCloud', async (event, a) => {
    try {
      a = a || {};
      const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
      const abs = resolveAuthorizedFile(event, String(a.path || ''), new Set(['.las']));
      if (!abs) return { ok: false, error: 'path_not_authorized', message: 'Цвет по фото — для облака LAS, открытого в программе.' };
      const jobId = typeof a.jobId === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(a.jobId) ? a.jobId : crypto.randomBytes(12).toString('hex');
      const key = cloudJobKey(sender, 'pc:' + jobId);
      if (activePhotoColorJobs.has(key)) return { ok: false, error: 'duplicate_job_id' };
      let xbinAbs = null;
      if (a.xbinPath) { xbinAbs = resolveAuthorizedFile(event, String(a.xbinPath), new Set(['.xbin'])); if (!xbinAbs) return { ok: false, error: 'xbin_not_authorized' }; }
      else xbinAbs = findXbinNear(abs);
      if (!xbinAbs) return { ok: false, error: 'no_xbin', needXbin: true, message: 'Рядом с облаком не найден файл сканера .xbin — выберите его.' };
      let posesAbs = null;
      if (a.posesPath) { posesAbs = resolveAuthorizedFile(event, String(a.posesPath), new Set(['.csv', '.txt'])); if (!posesAbs) return { ok: false, error: 'trajectory_not_authorized' }; }
      else { posesAbs = findTrajectoryNear(abs); if (!posesAbs) { try { const pi = require('./xbin-project').inspect(xbinAbs); if (pi && pi.poses && pi.poses.path) posesAbs = pi.poses.path; } catch (_) {} } }
      if (!posesAbs) return { ok: false, error: 'no_trajectory', needPoses: true, message: 'Не найдена траектория сканера (project_data/poses.csv).' };
      if (fs.statSync(posesAbs).size > 512 * 1024 * 1024) return { ok: false, error: 'trajectory_too_large' };
      const posesText = fs.readFileSync(posesAbs, 'utf8');
      const base = path.basename(abs).replace(/\.las$/i, '');
      const outDir = projectOutputDir(a.projectId) || path.dirname(abs);
      let target = null; for (let i = 0; i < 1000 && !target; i++) { const f = path.join(outDir, base + '-color' + (i ? '-' + (i + 1) : '') + '.las'); if (!fs.existsSync(f)) target = f; }
      if (!target) return { ok: false, error: 'no_name' };
      const job = { cancelled: false, recolorStop: null };
      activePhotoColorJobs.set(key, job);
      const onGone = () => { job.cancelled = true; try { if (job.recolorStop) job.recolorStop(); } catch (_) {} };
      try { sender.once('destroyed', onGone); } catch (_) {}
      let r;
      try {
        r = await photoColorLas(abs, target, xbinAbs, posesText, (f, label) => { try { if (!(sender.isDestroyed && sender.isDestroyed())) sender.send('bim:photoColorProgress', { jobId, progress: f, label }); } catch (_) {} }, job);
      } finally { activePhotoColorJobs.delete(key); try { sender.removeListener('destroyed', onGone); } catch (_) {} }
      if (!r.ok) return r;
      try { fileGrants.grantExistingFile(sender.id, target, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
      try { const k = path.resolve(target); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, posesAbs); } catch (_) {}
      const s0 = r.stats || {};
      return { ok: true, path: target, name: path.basename(target), inProjectFolder: !!projectOutputDir(a.projectId), xbin: path.basename(xbinAbs), photo: { points: s0.points, colored: Math.min(s0.points || s0.colored || 0, s0.colored || 0), frames: s0.frames, cameras: s0.cameras, seconds: Math.round((s0.ms || 0) / 1000) } };
    } catch (e) { return { ok: false, error: 'photo_failed', message: String((e && e.message) || e) }; }
  });
  ipcMain.on('bim:cancelPhotoColor', (event, payload) => {
    const jobId = typeof payload === 'string' ? payload : payload && payload.jobId;
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return;
    const job = activePhotoColorJobs.get(cloudJobKey(event && event.sender, 'pc:' + jobId));
    if (!job || job.cancelled) return;
    job.cancelled = true;
    try { if (job.recolorStop) job.recolorStop(); } catch (_) {}
  });
  // Ревизия 19: «Открыть папку сканера» — в папке проекта (Lixel и др.) находится облако (самый большой LAS, иначе LAZ/E57/PLY/PCD)
  // и траектория poses.csv; оба файла выдаются окну на чтение, траектория запоминается для движущихся объектов.
  function scanProjectFolder(root) {
    const CL = { '.las': 0, '.laz': 1, '.e57': 2, '.ply': 3, '.pcd': 4 }, POSES = /^(poses|trajectory|traj)\.(csv|txt)$/i;
    const clouds = [], poses = []; let seen = 0;
    const walk = (dir, depth) => {
      if (depth > 4 || seen > 20000) return;
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        if (++seen > 20000) return;
        const f = path.join(dir, e.name);
        if (e.isDirectory()) { if (!/^(\.|node_modules$|\$recycle)/i.test(e.name)) walk(f, depth + 1); continue; }
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (ext in CL) { if (/^\.bimtwin-refine-/.test(path.basename(dir))) continue; let size = 0; try { size = fs.statSync(f).size; } catch (_) { continue; } clouds.push({ path: f, ext, rank: CL[ext], size, backup: /-original(-\d+)?\.las$/i.test(e.name), depth }); }
        else if (POSES.test(e.name)) poses.push({ path: f, depth, lixel: /project_data$/i.test(dir) });
      }
    };
    walk(root, 0);
    clouds.sort((x, y) => (x.backup - y.backup) || (x.rank - y.rank) || (y.size - x.size));
    poses.sort((x, y) => (y.lixel - x.lixel) || (x.depth - y.depth) || (/^poses/i.test(path.basename(y.path)) - /^poses/i.test(path.basename(x.path))));
    return { clouds, poses };
  }
  // r268: свой пайплайн авто-обработки (pipeline-auto) — ленивое подключение: модуль тянет fill-core/verify,
  // а нужен он только при выборе папки сканера. Кэшируем результат require (в сборке модуль может отсутствовать).
  let autoPipelineModule = null, autoPipelineTried = false;
  function autoPipeline() {
    if (autoPipelineTried) return autoPipelineModule;
    autoPipelineTried = true;
    try { autoPipelineModule = require('./pipeline-auto'); }
    catch (e) { autoPipelineModule = null; console.error('[auto-scan] pipeline-auto недоступен:', String((e && e.message) || e)); }
    return autoPipelineModule;
  }
  // r268: что делать с выбранной папкой по своему пайплайну (без Lixel). detect/plan дешёвые — читают только заголовки.
  // Возвращает готовый ответ IPC (права на папку/файлы/map.las выдаются здесь же) или null — тогда работает старая логика.
  // r268: фоновый поток pipeline-auto должен быть РЕАЛЬНО запускаемым: в упакованной сборке worker_threads
  // не грузят код из app.asar, поэтому без build.asarUnpack авто-режим честно отказывается и работает прежняя логика
  // (needsConvert/needsBuild), а не падает посреди обработки.
  function autoWorkerAvailable() {
    try {
      // unpackedWorker() уже выбирает app.asar.unpacked, если файл там есть; путь внутри app.asar не запускаем
      // (worker_threads надёжно не грузят код из asar) — тогда честно работает прежняя логика.
      const w = unpackedWorker(path.join('pipeline-auto', 'worker.js'));
      return !/\.asar([\\/]|$)/i.test(w) && fs.existsSync(w);
    } catch (_) { return false; }
  }
  function autoPickScanFolder(event, sender, root) {
    const PA = autoPipeline();
    if (!PA || !autoWorkerAvailable()) return null;
    let det = null, plan = null;
    try { det = PA.detect(root, { depth: 2, nearby: 'parent' }); plan = PA.plan(det, { profile: 'ideal' }); }
    catch (e) { return null; }
    if (!det || !plan) return null;
    // r269: для папки с сырым .xbin+poses ВСЕГДА запускаем СВОЙ пайплайн (полная сборка всех точек .xbin),
    // даже если в папке уже есть обработанный map.las: пользователь хочет автоматическую обработку сканера, а не импорт.
    // r271: приоритет КАЧЕСТВА. Если в папке есть уже обработанное облако (map.las/map-original.las/potree) —
    // открываем его как раньше (чистая геометрия/цвет, «как Lixel»), а сырой .xbin НЕ пересобираем.
    // Свой build_then_improve включаем только когда обработанных данных нет вовсе (fallback, приближённо).
    const rawReady = !!(det.has && det.has.rawXbin && det.has.rawPoses && !det.has.processedLas && !det.has.processedPotree);
    let ownOut = null, planFor = plan;
    if (rawReady) {
      const xb = (det.raw && det.raw.xbin) || null;
      const base = xb && xb.name ? String(xb.name).replace(/\.xbin$/i, '') : path.basename(root);
      ownOut = path.join(root, base + '-bimtwin.las');
      let st = null; try { st = fs.statSync(ownOut); } catch (_) {}
      if (st && st.size > 0) {
        // уже обработано нашим пайплайном ранее — открываем результат без повторной многочасовой обработки
        try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
        try { fileGrants.grantExistingFile(sender.id, ownOut, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
        let traj = null; try { traj = findTrajectoryNear(ownOut); } catch (_) { traj = null; }
        if (traj) { try { fileGrants.grantExistingFile(sender.id, traj, { read: true }); const k = path.resolve(ownOut); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, traj); } catch (_) { traj = null; } }
        return { ok: true, auto: true, mode: 'open_ready', quality: 'approximate', qualityLabel: AUTO_SCAN_APPROX_LABEL,
          qualityDetail: 'Ранее обработано своим пайплайном BIM Twin (без Lixel)', path: ownOut, name: path.basename(ownOut),
          points: null, sidecar: true, ownResult: true, trajectory: traj, trajectoryName: traj ? path.basename(traj) : null,
          plan: { mode: 'open_ready', steps: [] }, warnings: autoScanWarnings(det, plan) };
      }
      try { planFor = PA.plan(det, { profile: 'ideal', mode: 'build_then_improve', outPath: ownOut }); } catch (_) { planFor = plan; }
    }
    const kind = autoScanKind(planFor);
    const planUse = planFor;
    const mapLas = ownOut || path.join(root, 'map.las');
    if (kind === 'open') {
      const resp = autoScanOpenReadyResponse({ det, plan, dir: root });
      if (!resp) return null;
      try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
      try { fileGrants.grantExistingFile(sender.id, resp.path, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
      let traj = null;
      try { traj = findTrajectoryNear(resp.path); } catch (_) { traj = null; }
      if (traj) {
        try {
          fileGrants.grantExistingFile(sender.id, traj, { read: true });
          const k = path.resolve(resp.path);
          scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, traj);
        } catch (_) { traj = null; }
      }
      resp.trajectory = traj;
      resp.trajectoryName = traj ? path.basename(traj) : null;
      return resp;
    }
    if (kind === 'convert') {
      const resp = autoScanConvertResponse({ det, plan, dir: root });
      if (!resp) return null;
      try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
      return resp;
    }
    if (kind === 'auto') {
      // r273: авто-обработка сырого скана (build_then_improve/colorize_existing/improve_existing) отключена:
      // обработка сканера — только в приложении r46 (буквальная обработка r46). Окно получает понятный ответ.
      return externalEngineResponse({ launch: launchExternalScanEngine(), dir: root });
      const xbinPath = det.raw && det.raw.xbin ? det.raw.xbin.path : null;
      const posesPath = det.raw && det.raw.posesBest ? det.raw.posesBest.path : null;
      try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
      if (xbinPath) {
        try { fileGrants.grantExistingFile(sender.id, xbinPath, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
      }
      if (posesPath) {
        try { fileGrants.grantExistingFile(sender.id, posesPath, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
      }
      const planned = grantPlannedOutput(event, mapLas);
      // без права записи на map.las авто-обработке некуда публиковать результат — сообщаем сразу, а не после тяжёлых стадий
      if (!planned) return { ok: false, error: 'no_write', message: 'Нет права записи map.las в папку скана — выберите папку заново через «Открыть папку сканера».' };
      if (posesPath) {
        try { const k = path.resolve(mapLas); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, posesPath); } catch (_) {}
      }
      return autoScanNeedsAutoResponse({ det, plan: planUse, dir: root, mapLasPath: planned, mapLasWritable: true, outputPath: mapLas });
    }
    return null;
  }
  ipcMain.handle('bim:pickScanFolder', async (event) => {
    const sender = ipcSender(event); if (!sender) return { ok: false, error: 'invalid_sender' };
    const owner = BrowserWindow.fromWebContents(sender);
    const options = { title: 'Папка проекта сканера (облако LAS и траектория poses.csv)', properties: ['openDirectory'] };
    const res = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, cancelled: true };
    const root = res.filePaths[0];
    // r268: сначала свой пайплайн (pipeline-auto, БЕЗ Lixel) — что в папке и какое облако можно получить.
    // open_ready/convert_ready — 1:1 (импорт обработанных данных как файлов, без пересчёта);
    // build_then_improve/colorize_existing/improve_existing — needsAuto: окно спрашивает и запускает авто-обработку.
    try {
      const autoResp = autoPickScanFolder(event, sender, root);
      if (autoResp) return autoResp;
    } catch (e) {
      // свой пайплайн не смог осмотреть папку — ниже работает прежняя логика, выбор папки не падает
      console.error('[auto-scan] осмотр папки не удался:', String((e && e.message) || e));
    }
    const { clouds, poses } = scanProjectFolder(root);
    if (!clouds.length) {
      // r254: родное облако Lixel (map_potree/project_data/model) — конвертируем в map.las по кнопке.
      let pd = null; try { pd = potree2las.findPotreeDir(root); } catch (_) { pd = null; }
      if (pd) {
        try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
        return { ok: true, needsConvert: true, dir: root, potreeDir: pd, name: 'Lixel Studio cloud (potree)' };
      }
      // r255: облака нет вовсе, но в папке есть сырой .xbin и траектория — окно соберёт облако из лидара,
      // покрасит его по фото кадров и сохранит map.las рядом с .xbin. Папку на чтение и .xbin выдаём сейчас,
      // на запись — только будущий map.las (grantPlannedFile), сама папка на запись не открывается.
      let xbins = [];
      try {
        xbins = fs.readdirSync(root).filter(n => /\.xbin$/i.test(n)).map(n => {
          const f = path.join(root, n); let size = 0; try { if (fs.statSync(f).isFile()) size = fs.statSync(f).size; } catch (_) {}
          return { path: f, size };
        }).filter(x => x.size > 0).sort((x, y) => y.size - x.size);
      } catch (_) { xbins = []; }
      if (xbins.length && poses.length) {
        // r273: в папке только сырые данные сканера — их обрабатывает r46-движок (буквальная обработка r46), а не новый пайплайн.
        try { fileGrants.grantExistingDirectory(sender.id, root, { read: true }); } catch (_) {}
        return externalEngineResponse({ launch: launchExternalScanEngine(), dir: root, xbinPath: xbins[0].path, xbinName: path.basename(xbins[0].path),
          posesPath: poses[0].path, posesName: path.basename(poses[0].path) });
      }
      return { ok: false, error: 'no_cloud', message: xbins.length
        ? 'В папке только сырые данные сканера (.xbin), но не найдена траектория project_data/poses.csv — без неё облако из лидара не собрать. Положите траекторию рядом или map.las со сканера.'
        : 'В папке не найдено облако точек (LAS, LAZ, E57, PLY, PCD). Экспортируйте облако из программы сканера.' };
    }
    const cloud = clouds[0].path;
    let traj = findTrajectoryNear(cloud) || (poses[0] && poses[0].path) || null;
    try { fileGrants.grantExistingFile(sender.id, cloud, { read: true }); } catch (_) { return { ok: false, error: 'grant_failed' }; }
    if (traj) {
      try { fileGrants.grantExistingFile(sender.id, traj, { read: true }); const k = path.resolve(cloud); scanFolderPoses.set(process.platform === 'win32' ? k.toLowerCase() : k, traj); }
      catch (_) { traj = null; }
    }
    return { ok: true, path: cloud, name: path.basename(cloud), size: clouds[0].size, trajectory: traj, trajectoryName: traj ? path.basename(traj) : null,
      others: clouds.slice(1, 6).map(c => ({ name: path.basename(c.path), size: c.size })) };
  });
  // r268: авто-обработка папки сканера своим пайплайном (pipeline-auto) — полностью БЕЗ Lixel.
  // Тяжёлые стадии идут в worker_threads (главный процесс не блокируется); цвет по фото — здесь, в main.js,
  // потому что декодер кадров (H.264 → I420) живёт в Electron/WebCodecs. Прерывание на цвете:
  //   phase1 (worker, pauseAtRecolor) → photoColorAuto в main.js → phase2 (worker, startFrom, alreadyDone).
  // Если стадии цвета нет (improve_existing / в .xbin нет кадров) — один прогон runAuto в worker.
  const activeAutoScanJobs = new Map();
  function autoScanWinKey(p) { const k = path.resolve(p); return process.platform === 'win32' ? k.toLowerCase() : k; }
  function autoScanSendProgress(sender, jobId, payload) {
    try {
      if (sender.isDestroyed && sender.isDestroyed()) return;
      sender.send('bim:autoScanProgress', Object.assign({ jobId }, payload || {}));
    } catch (_) {}
  }
  // Запуск PA.runAuto в фоновом потоке. worker.js шлёт progress/stage/result; отмена — terminate из bim:cancelAutoScan.
  function autoScanWorkerRun(job, opt) {
    return new Promise((resolve) => {
      let worker = null, done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        try { worker.removeAllListeners(); } catch (_) {}
        if (job.worker === worker) job.worker = null;
        // pipeline-auto/worker.js держит parentPort.on('message') и после result сам не завершается —
        // гасим поток отсюда, иначе каждый запуск оставлял бы висящий worker.
        try { if (worker) worker.terminate().catch(() => {}); } catch (_) {}
        resolve(r);
      };
      try {
        worker = new Worker(unpackedWorker(path.join('pipeline-auto', 'worker.js')), { workerData: { dir: job.dir, opt } });
      } catch (e) {
        return resolve({ ok: false, error: 'auto_worker_spawn', message: 'Не удалось запустить фоновый поток авто-обработки: ' + String((e && e.message) || e) });
      }
      job.worker = worker;
      worker.on('message', (m) => {
        if (!m || done) return;
        if (m.type === 'progress') { try { job.onProgress(m.f, m.label, m.meta || {}); } catch (_) {} }
        else if (m.type === 'stage') { try { if (job.onStage) job.onStage(m.stage || {}); } catch (_) {} }
        else if (m.type === 'result') finish(m.result || { ok: false, error: 'no_result', message: 'Фоновый поток не вернул результат' });
      });
      worker.on('error', (e) => finish({ ok: false, error: 'auto_worker_error', message: String((e && e.message) || e) }));
      worker.on('exit', (code) => {
        if (job.cancelled) finish({ ok: false, cancelled: true, error: 'cancelled' });
        else if (!done) finish({ ok: false, error: 'auto_worker_exit_' + code, message: 'Фоновый поток авто-обработки завершился (код ' + code + ')' });
      });
    });
  }
  ipcMain.handle('bim:autoProcessFolder', async (event, a) => {
    // r273: авто-обработка папки сканера (r268, pipeline-auto) больше не выполняется в новом приложении:
    // сырой скан обрабатывает только r46-движок. Готовые облака открываются через «Открыть папку сканера».
    { const sender0 = ipcSender(event); if (!sender0) return { ok: false, error: 'invalid_sender' }; }
    return externalEngineResponse({ launch: launchExternalScanEngine(), dir: a && a.dir ? String(a.dir) : null });
    let workDir = null;
    const sender = ipcSender(event);
    if (!sender) return { ok: false, error: 'invalid_sender' };
    a = a && typeof a === 'object' ? a : {};
    const dir0 = path.resolve(String(a.dir || ''));
    let dir = null;
    try { if (fs.statSync(dir0).isDirectory()) dir = dir0; } catch (_) {}
    if (!dir) return { ok: false, error: 'no_scan_dir', message: 'Папка скана не найдена — выберите её заново через «Открыть папку сканера».' };
    // r269: цель публикации — свой файл (напр. <скан>-bimtwin.las), чтобы НЕ перезаписать чужой map.las (обработанный Lixel и т.п.).
    const outReq = String(a.outPath || a.mapLasPath || '').trim();
    const mapLasTarget = outReq ? path.resolve(outReq) : path.join(dir, 'map.las');
    // Право записи на конкретный map.las выдано при выборе папки (grantPlannedFile) — это же и подтверждает,
    // что папку выбрал пользователь через диалог, а не произвольный путь из окна.
    if (!resolveAuthorizedOutput(event, mapLasTarget)) {
      return { ok: false, error: 'path_not_authorized', message: 'Папка не открыта через «Открыть папку сканера» — выберите её заново.' };
    }
    const jobId = typeof a.jobId === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(a.jobId) ? a.jobId : crypto.randomBytes(12).toString('hex');
    const key = cloudJobKey(sender, 'auto:' + jobId);
    if (activeAutoScanJobs.has(key)) return { ok: false, error: 'duplicate_job_id', message: 'Такая авто-обработка уже идёт.' };
    const PA = autoPipeline();
    if (!PA) return { ok: false, error: 'auto_unavailable', message: 'Модуль авто-обработки (pipeline-auto) не найден в этой сборке приложения.' };
    let det = null, plan = null;
    const wantProfile = a.profile === 'speed' || a.profile === 'normal' ? a.profile : 'ideal';
    try {
      det = PA.detect(dir, { depth: 2, nearby: 'parent' });
      const planOpt = { profile: wantProfile };
      if (a.mode && typeof a.mode === 'string') planOpt.mode = a.mode;
      if (mapLasTarget) planOpt.outPath = mapLasTarget;
      plan = PA.plan(det, planOpt);
    }
    catch (e) { return { ok: false, error: 'detect_failed', message: 'Не удалось прочитать папку скана: ' + String((e && e.message) || e) }; }
    const quality = autoScanQuality(plan);
    const qualityLabel = autoScanQualityLabel(quality);
    if (plan.mode === 'nothing') return { ok: false, error: 'no_data', message: 'В папке нет данных для авто-обработки.' };
    if (plan.mode === 'open_ready') {   // гонка: пока окно показывало диалог, облако уже появилось в папке
      const ml = det.processed && det.processed.mapLas;
      if (!ml || !ml.path) return { ok: false, error: 'no_data', message: 'Готовое облако не найдено.' };
      try { fileGrants.grantExistingFile(sender.id, ml.path, { read: true }); } catch (_) {}
      return { ok: true, mode: 'open_ready', quality, qualityLabel, path: ml.path, name: ml.name, points: ml.points || null, cached: true, warnings: autoScanWarnings(det, plan) };
    }
    const steps = Array.isArray(plan.steps) ? plan.steps : [];
    const twoPhase = steps.some((s) => s && s.id === 'recolor');
    // файлы для цвета по фото: .xbin и траектория (доверяем осмотру папки; присланные окном — только если разрешены)
    let xbinAbs = det.raw && det.raw.xbin ? det.raw.xbin.path : null;
    if (a.xbinPath) { const x = resolveAuthorizedFile(event, String(a.xbinPath), new Set(['.xbin'])); if (x) xbinAbs = x; }
    let posesAbs = det.raw && det.raw.posesBest ? det.raw.posesBest.path : null;
    if (a.posesPath) { const p = resolveAuthorizedFile(event, String(a.posesPath), new Set(['.csv', '.txt'])); if (p) posesAbs = p; }
    let posesText = null;
    if (twoPhase && xbinAbs && posesAbs) {
      try { if (fs.statSync(posesAbs).size <= 512 * 1024 * 1024) posesText = fs.readFileSync(posesAbs, 'utf8'); } catch (_) { posesText = null; }
    }
    const warnings = autoScanWarnings(det, plan);
    if (!twoPhase && plan.mode === 'build_then_improve') warnings.push('цвет по фото недоступен: в .xbin нет кадров камер — облако останется серым (яркость отражения лидара)');
    const job = { dir, worker: null, cancelled: false, finished: false, recolorStop: null, recolorStops: [], onProgress: () => {}, onStage: () => {} };
    activeAutoScanJobs.set(key, job);
    const onGone = () => {
      job.cancelled = true;
      try { if (job.recolorStop) job.recolorStop(); } catch (_) {}
      try { if (job.worker) job.worker.terminate().catch(() => {}); } catch (_) {}
    };
    try { sender.once('destroyed', onGone); } catch (_) {}
    const stamp = Date.now();
    const progress = (phase, f, label, meta) => {
      autoScanSendProgress(sender, jobId, {
        phase, progress: autoScanProgress(plan, phase, f), label: label || '',
        stage: (meta && meta.stage) || (phase === 'recolor' ? 'recolor' : phase),
        mode: plan.mode, quality, qualityLabel
      });
    };
    // уборка временных файлов; partial — после отмены/ошибки убираем и остатки прерванного фонового потока
    const cleanup = (optsIn) => {
      if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {} workDir = null; }
      if (!(optsIn && optsIn.partial)) return;
      try { const part = mapLasTarget + '.part'; const st = fs.statSync(part); if (st.mtimeMs >= stamp - 10000) fs.rmSync(part, { force: true }); } catch (_) {}
      try {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!e.isDirectory() || !/^\.bimtwin-auto-/.test(e.name)) continue;
          const f = path.join(dir, e.name);
          try { const st = fs.statSync(f); if (st.mtimeMs >= stamp - 10000) fs.rmSync(f, { recursive: true, force: true }); } catch (_) {}
        }
      } catch (_) {}
    };
    const cancelledResult = () => autoScanCancelledResponse(warnings);
    const failResult = (r, fallback) => Object.assign(autoScanFailureResponse(r, fallback), { warnings: warnings.concat((r && r.warnings) || []) });
    try {
      // реальный профиль мог быть нормализован планом (plan.profile)
      const profile = plan.profile || wantProfile;
      let result = null, colorStats = null, colorWarning = null;
      if (twoPhase) {
        workDir = fs.mkdtempSync(path.join(dir, '.bimtwin-auto-'));
        const preColor = path.join(workDir, 'pre-color.las');
        const colorPath = path.join(workDir, 'color.las');
        const recIdx = steps.findIndex((s) => s && s.id === 'recolor');
        // Стадии ДО цвета: у build_then_improve это сборка из .xbin — идёт в worker и прерывается на цвете.
        // У colorize_existing стадий до цвета нет: красим прямо сырое облако пользователя. phase1 для этого режима
        // не запускаем — пауза pipeline-auto публикует (перемещает) текущий LAS, и исходник в папке скана пропал бы.
        const hasPreSteps = recIdx > 0 && steps.slice(0, recIdx).some((s) => s && s.id !== 'verify');
        let prePath = null, phase1Done = [];
        if (hasPreSteps) {
          progress('pre', 0, 'Сборка облака своим пайплайном BIM Twin (без Lixel)…');
          job.onProgress = (fr, label, meta) => progress('pre', fr, label, meta);
          job.onStage = () => {};
          const r1 = await autoScanWorkerRun(job, { profile, mode: plan.mode, outPath: mapLasTarget, pauseAtRecolor: true, pauseOutPath: preColor, verify: false, tmpDir: workDir });
          if (job.cancelled || (r1 && r1.cancelled)) { cleanup({ partial: true }); return cancelledResult(); }
          if (r1 && r1.ok) {
            result = r1;   // стадии цвета фактически не было — одним прогоном всё готово
          } else if (!(r1 && r1.paused)) {
            cleanup({ partial: true });
            return failResult(r1, 'Авто-обработка не удалась');
          } else {
            prePath = r1.intermediatePath || preColor;
            phase1Done = Array.isArray(r1.done) ? r1.done.slice() : [];
          }
        } else {
          prePath = det.raw && det.raw.cloud && det.raw.cloud.path ? det.raw.cloud.path : null;
          if (!prePath) { cleanup({ partial: true }); return { ok: false, error: 'no_source_cloud', message: 'Не найдено сырое облако для цвета по фото.', warnings }; }
        }
        if (!result && prePath) {
          if (xbinAbs && posesText) {
            progress('recolor', 0, 'Цвет по фото кадров камер (свой recolor-core)…');
            job.onProgress = (fr, label) => progress('recolor', fr, label || 'Цвет по фото кадров камер…');
            job.onStage = () => {};
            let pc = null;
            // r268: опции цвета из плана (denoise:false, improve:true, fill:true, chromaBicubic, subpixW), detail-режим — если стадии sharpen в плане нет.
            const hasSharpenStep = steps.some((s) => s && s.id === 'sharpen');
            const recolorOpt = (plan && (hasSharpenStep ? plan.recolorOpt : (plan.recolorOptDetail || plan.recolorOpt))) || {};
            try { pc = await photoColorAuto(prePath, colorPath, xbinAbs, posesText, (fr, label) => job.onProgress(fr, label), job, recolorOpt); }
            catch (e) { pc = { ok: false, message: String((e && e.message) || e) }; }
            if (job.cancelled || (pc && pc.cancelled)) { cleanup({ partial: true }); return cancelledResult(); }
            if (pc && pc.ok && !(pc.stats && pc.stats.colored === 0)) colorStats = pc.stats || {};
            else colorWarning = String((pc && (pc.message || pc.error)) || 'цвет по фото не удался');
          } else if (!xbinAbs) colorWarning = 'в папке нет файла камер .xbin';
          else if (!posesAbs) colorWarning = 'нет траектории сканера (project_data/poses.csv)';
          else colorWarning = 'не удалось прочитать траекторию сканера';
          if (colorWarning) warnings.push('цвет по фото пропущен: ' + colorWarning + ' — облако останется серым (яркость отражения лидара)');
          const doneList = phase1Done.slice();
          if (colorStats) doneList.push('recolor');
          const startFrom = colorStats ? colorPath : prePath;
          progress('post', 0, 'Доводка облака: чистка, уплотнение, проверка…');
          job.onProgress = (fr, label, meta) => progress('post', fr, label, meta);
          job.onStage = () => {};
          const r2 = await autoScanWorkerRun(job, { profile, mode: plan.mode, outPath: mapLasTarget, recolor: false, startFrom, alreadyDone: doneList, tmpDir: workDir });
          if (job.cancelled || (r2 && r2.cancelled)) { cleanup({ partial: true }); return cancelledResult(); }
          if (!r2 || !r2.ok) { cleanup({ partial: true }); return failResult(r2, 'Доводка облака не удалась'); }
          result = r2;
        }
      } else {
        // стадии цвета нет (improve_existing / в .xbin нет кадров): один прогон runAuto в worker
        progress('run', 0, 'Обработка скана своим пайплайном BIM Twin (без Lixel)…');
        job.onProgress = (fr, label, meta) => progress('run', fr, label, meta);
        job.onStage = () => {};
        const r = await autoScanWorkerRun(job, { profile, mode: plan.mode, outPath: mapLasTarget });
        if (job.cancelled || (r && r.cancelled)) { cleanup({ partial: true }); return cancelledResult(); }
        if (!r || !r.ok) { cleanup({ partial: true }); return failResult(r, 'Авто-обработка не удалась'); }
        result = r;
      }
      if (!result) { cleanup({ partial: true }); return { ok: false, error: 'no_result', message: 'Авто-обработка не дала результата', warnings }; }
      const outFile = path.resolve(String(result.path || mapLasTarget));
      cleanup();
      try { fileGrants.grantExistingFile(sender.id, outFile, { read: true }); } catch (_) {}
      if (posesAbs) { try { scanFolderPoses.set(autoScanWinKey(outFile), posesAbs); } catch (_) {} }
      progress('done', 1, 'Готово');
      const cs = colorStats || {};
      return {
        ok: true, quality: result.quality || quality, qualityLabel, qualityDetail: String(result.qualityLabel || plan.qualityLabel || ''),
        mode: result.mode || plan.mode, path: outFile, name: result.name || path.basename(outFile),
        points: result.points || null, sizeGB: result.sizeGB || null, seconds: result.seconds || null,
        stages: result.stages || [], verify: result.verify || null, provenance: result.provenance || null,
        color: colorStats ? 'photo' : 'gray',
        photo: colorStats ? { points: cs.points, colored: cs.colored, frames: cs.frames, cameras: cs.cameras, seconds: Math.round((cs.ms || 0) / 1000) } : null,
        colorWarning: colorWarning || null, warnings: warnings.concat((result && result.warnings) || []),
        plan: { mode: plan.mode, profile, steps: autoScanSteps(plan), estimateMinutes: autoScanEstimateMinutes(plan.mode, det.raw && det.raw.xbin ? det.raw.xbin.size : 0) },
        dir, mapLasPath: outFile
      };
    } catch (e) {
      cleanup({ partial: true });
      return { ok: false, error: 'auto_failed', message: String((e && e.message) || e), warnings };
    } finally {
      job.finished = true;
      activeAutoScanJobs.delete(key);
      try { sender.removeListener('destroyed', onGone); } catch (_) {}
      try { if (job.worker) job.worker.terminate().catch(() => {}); } catch (_) {}
    }
  });
  ipcMain.on('bim:cancelAutoScan', (event, payload) => {
    const jobId = typeof payload === 'string' ? payload : payload && payload.jobId;
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return;
    const job = activeAutoScanJobs.get(cloudJobKey(event && event.sender, 'auto:' + jobId));
    if (!job || job.finished || job.cancelled) return;
    job.cancelled = true;
    try { if (job.recolorStop) job.recolorStop(); } catch (_) {}
    try { if (job.worker) job.worker.terminate().catch(() => {}); } catch (_) {}
  });
  ipcMain.handle('bim:dynamicClean', async (event, a) => {
    try {
      a = a || {};
      const abs = resolveAuthorizedFile(event, String(a.path || ''), new Set(['.las']));
      if (!abs) return { ok: false, error: 'path_not_authorized', message: 'Нужен исходный файл LAS облака (с временем точек).' };
      const sender = event && event.sender;
      if (!sender || (sender.isDestroyed && sender.isDestroyed())) return { ok: false, error: 'invalid_sender' };
      const jobId = typeof a.jobId === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(a.jobId) ? a.jobId : crypto.randomBytes(12).toString('hex');
      const key = cloudJobKey(sender, 'dyn:' + jobId);
      if (activeDynCleanJobs.has(key)) return { ok: false, error: 'duplicate_job_id' };
      // ревизия 19: траектория необязательна — без неё движущиеся объекты ищутся по «следам» во времени точек
      let posesAbs = null;
      if (a.posesPath === 'none') posesAbs = null;
      else if (a.posesPath) { posesAbs = resolveAuthorizedFile(event, String(a.posesPath), new Set(['.csv', '.txt'])); if (!posesAbs) return { ok: false, error: 'trajectory_not_authorized' }; }
      else posesAbs = findTrajectoryNear(abs);
      let posesText = null;
      if (posesAbs) {
        const st = fs.statSync(posesAbs); if (st.size > 512 * 1024 * 1024) return { ok: false, error: 'trajectory_too_large' };
        posesText = fs.readFileSync(posesAbs, 'utf8');
      }
      const opt = dynOptsFrom(a.opts);
      if (!posesText && opt.trail === false) return { ok: false, error: 'no_method', message: 'Без траектории сканера нужен поиск по следам во времени точек.' };
      const worker = new Worker(unpackedWorker('dynamic-clean-worker.js'), { workerData: { lasPath: abs, posesText, opt } });
      return await new Promise(resolve => {
        const job = { worker, cancelled: false, finished: false };
        const finish = r => { if (job.finished) return; job.finished = true; activeDynCleanJobs.delete(key); try { sender.removeListener('destroyed', onGone); } catch (_) {} resolve(r); };
        const onGone = () => { job.cancelled = true; try { worker.terminate().catch(() => {}); } catch (_) {} };
        activeDynCleanJobs.set(key, job);
        try { sender.once('destroyed', onGone); } catch (_) {}
        worker.on('message', m => {
          if (!m || job.finished) return;
          if (m.type === 'progress') { try { if (!(sender.isDestroyed && sender.isDestroyed())) sender.send('bim:dynamicCleanProgress', { jobId, progress: m.progress, label: m.label }); } catch (_) {} }
          else if (m.type === 'result') finish(Object.assign({ trajectory: posesAbs ? path.basename(posesAbs) : null }, m.result || { ok: false }));
        });
        worker.on('error', e => finish({ ok: false, error: String((e && e.message) || e) }));
        worker.on('exit', code => { if (job.cancelled) finish({ ok: false, cancelled: true, error: 'cancelled' }); else finish({ ok: false, error: 'dynamic_worker_exit_' + code }); });
      });
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.on('bim:cancelDynamicClean', (event, payload) => {
    const jobId = typeof payload === 'string' ? payload : payload && payload.jobId;
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return;
    const job = activeDynCleanJobs.get(cloudJobKey(event && event.sender, 'dyn:' + jobId));
    if (!job || job.finished || job.cancelled) return;
    job.cancelled = true;
    try { job.worker.terminate().catch(() => {}); } catch (_) {}
  });
  // Чистовая обработка скана в новый LAS (движущиеся объекты по траектории, одиночный шум, тонкие поверхности, цвет) — любого размера.
  // Пишется во временный файл рядом с результатом и переименовывается в конце; временные плитки — в отдельной папке, удаляются всегда.
  const activeRefineJobs = new Map();
  // Ревизия 55: облако, переданное при запуске, — окно забирает его само, когда рабочая область готова
  ipcMain.handle('bim:takePendingOpen', async (event) => {
    const p = pendingOpen; if (!p) return null;
    pendingOpen = null;
    try {
      const sender = event && event.sender;
      if (sender && typeof fileGrants.grantExistingFile === 'function') fileGrants.grantExistingFile(sender.id, p, { read: true });
    } catch (_) {}
    return p;
  });
  // r225: файл, перетащенный из Проводника на окно приложения (стартовая страница, где ещё нет
  // рабочей области) — окно само перейдёт в проект и откроет его (для рабочей области см. app.js).
  ipcMain.handle('bim:setDropPendingOpen', (event, p) => {
    try {
      const abs = String(p || '');
      if (!abs || !/\.(las|laz|ply|pcd|e57|pts|xyz|xyzrgb|xbin)$/i.test(abs)) return { ok: false, error: 'unsupported' };
      if (!fs.existsSync(abs)) return { ok: false, error: 'missing' };
      pendingOpen = path.resolve(abs);
      preloadedCloudHead = null;
      try {
        const sender = event && event.sender;
        if (sender && typeof fileGrants.grantExistingFile === 'function') fileGrants.grantExistingFile(sender.id, pendingOpen, { read: true });
      } catch (_) {}
      return { ok: true, path: pendingOpen, name: path.basename(pendingOpen) };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // r225: разрешаем чтение файла, брошенного прямо в окно (Проводник/uri-list) — без диалога,
  // но только для облачных/3D-расширений и только существующих файлов этого же окна.
  ipcMain.handle('bim:grantDroppedPath', (event, p) => {
    try {
      const abs = path.resolve(String(p || ''));
      if (!/\.(las|laz|ply|pcd|e57|pts|xyz|xyzrgb|glb|gltf|obj|stl|xbin)$/i.test(abs)) return { ok: false, error: 'unsupported' };
      if (!fs.existsSync(abs)) return { ok: false, error: 'missing' };
      const sender = event && event.sender;
      if (sender && fileGrants && typeof fileGrants.grantExistingFile === 'function') fileGrants.grantExistingFile(sender.id, abs, { read: true });
      return { ok: true, path: abs };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // r155: отдаём окну предзагруженный (до старта UI) заголовок/bbox облака из argv — без чтения точек и IPC-ожидания.
  ipcMain.handle('bim:preloadedCloudHead', () => {
    const h = preloadedCloudHead; if (!h) return null;
    return { path: h.path, bbox: h.bbox, count: h.count, meta: h.meta, hasColor: h.hasColor, hasIntensity: h.hasIntensity };
  });
  ipcMain.handle('bim:refineScan', async (event, a) => {
    let workDir = null, tmpOut = null;
    const cleanup = () => {
      if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {} workDir = null; }
      if (tmpOut) { try { fs.rmSync(tmpOut, { force: true }); } catch (_) {} tmpOut = null; }
    };
    try {
      a = a || {};
      // r273: цвет по фото камер из сырого .xbin — это обработка сканера, её делает только движок r46.
      if (a.photo === true || (typeof a.xbinPath === 'string' && !!a.xbinPath)) {
        const sender0 = ipcSender(event); if (!sender0) return { ok: false, error: 'invalid_sender' };
        return externalEngineResponse({ launch: launchExternalScanEngine(), file: a.path ? String(a.path) : null });
      }
      const abs = resolveAuthorizedFile(event, String(a.path || ''), new Set(['.las']));
      if (!abs) return { ok: false, error: 'path_not_authorized', message: 'Нужен исходный файл LAS облака.' };
      const sender = event && event.sender;
      if (!sender || (sender.isDestroyed && sender.isDestroyed())) return { ok: false, error: 'invalid_sender' };
      const jobId = typeof a.jobId === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(a.jobId) ? a.jobId : crypto.randomBytes(12).toString('hex');
      const key = cloudJobKey(sender, 'refine:' + jobId);
      if (activeRefineJobs.has(key)) return { ok: false, error: 'duplicate_job_id' };
      let posesText = null, posesName = null;
      // траектория необязательна (ревизия 19); ревизия 21 — нужна и для сведения проходов, не только для движущихся
      const photo = a.photo === true || (a.photo !== false && typeof a.xbinPath === 'string' && !!a.xbinPath);
      if ((a.dynamic || a.align !== false || photo) && a.posesPath !== 'none') {
        let posesAbs = null;
        if (a.posesPath) { posesAbs = resolveAuthorizedFile(event, String(a.posesPath), new Set(['.csv', '.txt'])); if (!posesAbs) return { ok: false, error: 'trajectory_not_authorized' }; }
        else posesAbs = findTrajectoryNear(abs);
        if (posesAbs) {
          if (fs.statSync(posesAbs).size > 512 * 1024 * 1024) return { ok: false, error: 'trajectory_too_large' };
          posesText = fs.readFileSync(posesAbs, 'utf8'); posesName = path.basename(posesAbs);
        }
      }
      // ревизия 22: цвет по фото сканера — нужен .xbin (кадры камер) и траектория с ориентацией
      let xbinAbs = null;
      if (photo) {
        if (a.xbinPath) { xbinAbs = resolveAuthorizedFile(event, String(a.xbinPath), new Set(['.xbin'])); if (!xbinAbs) return { ok: false, error: 'xbin_not_authorized' }; }
        else xbinAbs = findXbinNear(abs);
      }
      const owner = BrowserWindow.fromWebContents(sender);
      const base = path.basename(abs).replace(/\.las$/i, '');
      // Ревизия 19: inPlace — результат заменяет ОТКРЫТЫЙ файл (без диалога); исходник переименовывается в «<имя>-original.las»
      // (переименование — без лишнего места на диске) или удаляется, если копия не нужна.
      const inPlace = !!a.inPlace, keepBackup = a.keepBackup !== false;
      const uniqueName = (dir0, stem) => { for (let i = 0; i < 1000; i++) { const f = path.join(dir0, stem + (i ? '-' + (i + 1) : '') + '.las'); if (!fs.existsSync(f)) return f; } return path.join(dir0, stem + '-' + Date.now() + '.las'); };
      let target;
      if (inPlace) target = path.resolve(abs);
      else if (a.autoOut === true) target = uniqueName(projectOutputDir(a.projectId) || path.dirname(abs), base + '-inspect');   // ревизия 32: подготовка облака перед контролем — рядом, без диалога
      else {
        const outDir = projectOutputDir(a.projectId) || path.dirname(abs);
        const options = { title: 'Сохранить обработанное облако', defaultPath: path.join(outDir, base + '-clean.las'), filters: [{ name: 'LAS', extensions: ['las'] }] };
        const res = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
        if (!res || res.canceled || !res.filePath) return { ok: false, cancelled: true };
        target = path.resolve(String(res.filePath)); if (path.extname(target).toLowerCase() !== '.las') target += '.las';
        const same = (x, y) => process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
        if (same(target, path.resolve(abs))) return { ok: false, error: 'same_file', message: 'Выберите другое имя: исходный файл не перезаписывается.' };
      }
      const dir = path.dirname(target);
      if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'output_directory_not_found' };
      // место: временные плитки (≈ размер исходника) + результат (≈ размер исходника)
      const need = fs.statSync(abs).size * (xbinAbs ? 3.7 : 2.05);   // цвет по фото: копия облака с новым цветом + корзины времени
      try { const sf = fs.statfsSync(dir); const free = Number(sf.bavail) * Number(sf.bsize); if (Number.isFinite(free) && free < need) return { ok: false, error: 'no_space', message: 'Недостаточно места на диске: нужно около ' + (need / 1073741824).toFixed(1) + ' ГБ, свободно ' + (free / 1073741824).toFixed(1) + ' ГБ.' }; } catch (_) {}
      workDir = fs.mkdtempSync(path.join(dir, '.bimtwin-refine-'));
      tmpOut = path.join(workDir, 'out.las');
      const NOISE_LEVELS = ['soft', 'normal', 'strong', 'max', 'inspect'];
      const opt = { noise: a.noise !== false, thin: a.thin !== false, color: a.color !== false, dynamic: !!a.dynamic,
        dynProfile: a.dynProfile === 'exact' ? 'exact' : 'auto',
        noiseLevel: NOISE_LEVELS.includes(a.noiseLevel) ? a.noiseLevel : 'strong',
        align: a.align !== false, colorBalance: a.colorBalance !== false,   // ревизия 21: сведение проходов и ровный цвет
        // ревизия 55: опора сведения — начало съёмки (по умолчанию) или середина, чтобы облако не уезжало
        alignOpt: a.alignGauge === 'median' ? { gauge: 'median' } : undefined,
        // ревизия 55: тон — как в Lixel Studio (ярче, по умолчанию) или как снято (без осветления)
        colorBalanceOpt: a.tone === 'raw' ? { brighten: false } : undefined,
        // ревизия 55: опытные фильтры — «сосульки» под кромками и тонкая плёнка за стеклом (по умолчанию выключены)
        icicles: a.icicles === true, glass: a.glass === true,
        // ревизия 54: уплотнение по сырому лидару — включено по умолчанию, окно «Чистовая обработка» даёт выключатель
        densify: a.densify !== false, densifyOpt: a.densifyOpt && typeof a.densifyOpt === 'object' ? a.densifyOpt : undefined };
      const job = { worker: null, cancelled: false, finished: false, recolorStop: null };
      // r267: карточка прогресса получает и срок стадии (etaMs), чтобы «осталось» не врало на длинном уплотнении
      const sendProg = (f, label, etaMs) => { try {
        if (sender.isDestroyed && sender.isDestroyed()) return;
        const payload = { jobId, progress: f, label };
        // etaMs: число — срок стадии, null — стадия без оценки срока, отсутствует — heartbeat (срок в окне не трогаем)
        if (Number.isFinite(etaMs)) payload.etaMs = etaMs; else if (etaMs === null) payload.etaMs = null;
        sender.send('bim:refineScanProgress', payload);
      } catch (_) {} };
      let photoStats = null, photoWarning = null, srcForRefine = abs;
      if (photo) {
        if (!xbinAbs) photoWarning = 'рядом с облаком нет файла сканера .xbin';
        else if (!posesText) photoWarning = 'нет траектории сканера (poses.csv)';
        else {
          activeRefineJobs.set(key, job);
          const onGone0 = () => { job.cancelled = true; try { if (job.recolorStop) job.recolorStop(); } catch (_) {} };
          try { sender.once('destroyed', onGone0); } catch (_) {}
          const photoOut = path.join(workDir, 'photo.las');
          const pr = await photoColorAuto(abs, photoOut, xbinAbs, posesText, (f, label) => sendProg(0.45 * f, label), job,
            a.photoOpt && typeof a.photoOpt === 'object' ? a.photoOpt : {});
          try { sender.removeListener('destroyed', onGone0); } catch (_) {}
          activeRefineJobs.delete(key);
          if (job.cancelled || (pr && pr.cancelled)) { cleanup(); return { ok: false, cancelled: true, error: 'cancelled' }; }
          if (pr && pr.ok) { photoStats = pr.stats || {}; photoStats.xbin = path.basename(xbinAbs); srcForRefine = photoOut; }
          else { photoWarning = String((pr && (pr.message || pr.error)) || 'ошибка'); try { fs.rmSync(photoOut, { force: true }); } catch (_) {} }
        }
      }
      const pBase = srcForRefine !== abs ? 0.45 : 0;
      const worker = new Worker(unpackedWorker('scan-refine-worker.js'), { workerData: { src: srcForRefine, out: tmpOut, tmpDir: workDir, posesText, dynOpt: dynOptsFrom(a.dynOpts), opt: Object.assign({}, opt, { photoColor: srcForRefine !== abs }) } });
      job.worker = worker;
      const r = await new Promise(resolve => {
        const finish = x => { if (job.finished) return; job.finished = true; activeRefineJobs.delete(key); try { sender.removeListener('destroyed', onGone); } catch (_) {} resolve(x); };

        const onGone = () => { job.cancelled = true; try { worker.terminate().catch(() => {}); } catch (_) {} };
        activeRefineJobs.set(key, job);
        try { sender.once('destroyed', onGone); } catch (_) {}
        worker.on('message', m => {
          if (!m || job.finished) return;
          if (m.type === 'progress') sendProg(pBase + (1 - pBase) * (Number(m.progress) || 0), m.label, m.etaMs);
          else if (m.type === 'result') finish(m.result || { ok: false });
        });
        worker.on('error', e => finish({ ok: false, error: String((e && e.message) || e) }));
        worker.on('exit', code => { if (job.cancelled) finish({ ok: false, cancelled: true, error: 'cancelled' }); else finish({ ok: false, error: 'refine_worker_exit_' + code }); });
      });
      if (!r.ok) { cleanup(); return r; }
      let backup = null, replaced = false, replaceError = null;
      if (inPlace) {
        // исходник → «-original» (или во временное имя, если копия не нужна), результат → имя исходника; при любой ошибке исходник возвращается на место
        const bak = keepBackup ? uniqueName(dir, base + '-original') : path.join(workDir, 'source-old.las');
        try {
          fs.renameSync(target, bak);
          try { fs.renameSync(tmpOut, target); tmpOut = null; replaced = true; }
          catch (e2) { try { fs.renameSync(bak, target); } catch (_) {} throw e2; }
          if (keepBackup) backup = bak; else { try { fs.rmSync(bak, { force: true }); } catch (_) {} }
        } catch (e) { replaceError = String((e && e.code) || (e && e.message) || e); }
        if (!replaced) {   // файл занят другой программой — сохраняем рядом новым файлом, исходник не тронут
          target = uniqueName(dir, base + '-clean');
          fs.renameSync(tmpOut, target); tmpOut = null;
        }
      } else {
        try { fs.rmSync(target, { force: true }); } catch (_) {}
        fs.renameSync(tmpOut, target); tmpOut = null;
      }
      cleanup();
      try { fileGrants.grantExistingFile(sender.id, target, { read: true }); } catch (_) {}
      if (backup) { try { fileGrants.grantExistingFile(sender.id, backup, { read: true }); } catch (_) {} }
      return { ok: true, path: target, name: path.basename(target), inPlace: inPlace && replaced, replaceError, backup, backupName: backup ? path.basename(backup) : null,
        stats: r.stats, dynStats: r.dynStats, dynWarning: r.dynWarning, densifyWarning: r.densifyWarning, trajectory: posesName, photo: photoStats, photoWarning };
    } catch (e) { cleanup(); return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.on('bim:cancelRefineScan', (event, payload) => {
    const jobId = typeof payload === 'string' ? payload : payload && payload.jobId;
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return;
    const job = activeRefineJobs.get(cloudJobKey(event && event.sender, 'refine:' + jobId));
    if (!job || job.finished || job.cancelled) return;
    job.cancelled = true;
    try { if (job.recolorStop) job.recolorStop(); } catch (_) {}
    try { if (job.worker) job.worker.terminate().catch(() => {}); } catch (_) {}
  });
  ipcMain.on('bim:cancelOctreeBuild', (event, payload) => {
    const jobId = typeof payload === 'string' ? payload : payload && payload.jobId;
    if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return;
    const job = activeOctreeBuildJobs.get(cloudJobKey(event && event.sender, 'octree:' + jobId));
    if (!job || job.finished || job.cancelled) return;
    job.cancelled = true;
    try { job.worker.terminate().catch(() => {}); } catch (_) {}
  });

  let autosaveStore, autosaveOptions = null;
  try {
    let userData;
    try { userData = app.getPath('userData'); } catch (_) { userData = require('os').tmpdir(); }
    autosaveStore = new CloudAutosaveStore(autosaveOptions = {
      root: path.join(userData, 'autosave-clouds'),
      getAppVersion: () => { try { return app.getVersion(); } catch (_) { return 'unknown'; } },
      getSourceHash: async sourcePath => {
        const abs = String(sourcePath || '');
        if (!path.isAbsolute(abs) || !CLOUD_EXT_ALLOW.has(path.extname(abs).toLowerCase())) return null;
        try {
          if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
          return await sha256File(abs);
        } catch (_) { return null; }
      },
      recordOperation: (draft, projectId) => {
        if (!store || !store.recordOperation) throw new Error('project operation journal is unavailable');
        const id = projectId || (store.getData && store.getData().project && store.getData().project.id);
        return store.recordOperation(draft, id);
      }
    });
  } catch (error) {
    console.error('[autosave] storage initialization failed:', error && error.message || error);
  }

  ipcMain.handle('bim:getData', () => store.getData());
  ipcMain.handle('bim:getMode', () => MODE);

  ipcMain.handle('bim:readFile', (_e, p) => {
    const abs = safeReadPath(p);
    if (!abs || !fs.existsSync(abs)) return null;
    return fs.readFileSync(abs).toString('base64');
  });
  // Чтение файла, который пользователь сам выбрал/перетащил (3D-модели и облака точек могут лежать где угодно и быть очень большими).
  ipcMain.handle('bim:readPicked', (event, p) => {
    try {
      const abs = resolveAuthorizedFile(event, String(p || ''), PICKED_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const st = fs.statSync(abs);
      if (!st || !st.isFile()) return { ok: false, error: 'not_file' };
      if (st.size > MAX_IN_MEMORY_PICKED_BYTES) {
        return { ok: false, error: 'too_large_use_streaming', size: st.size, limit: MAX_IN_MEMORY_PICKED_BYTES };
      }
      return { ok: true, base64: fs.readFileSync(abs).toString('base64'), size: st.size };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // Parse in a dedicated worker so long scans do not block project saves or
  // window controls; progress and cancellation are scoped to the initiating
  // WebContents and job id.
  // Число точек в заголовке LAS/PLY/PCD без чтения самих точек (0 — неизвестно или формат без потокового чтения)
  function peekSourcePointCount(abs) {
    try {
      const ext = path.extname(abs).toLowerCase();
      let info = null;
      if (ext === '.las' && typeof cloud.getOutOfCoreLasPointFileInfo === 'function') info = cloud.getOutOfCoreLasPointFileInfo(abs);
      else if (ext === '.ply' && typeof cloud.getOutOfCorePlyPointFileInfo === 'function') info = cloud.getOutOfCorePlyPointFileInfo(abs);
      else if (ext === '.pcd' && typeof cloud.getOutOfCorePcdPointFileInfo === 'function') info = cloud.getOutOfCorePcdPointFileInfo(abs);
      return info ? Number(info.pointCount || info.vertexCount) || 0 : 0;
    } catch (_) { return 0; }
  }
  // ревизия 37: понятные сообщения о файлах облака, которые не читаются (английские ошибки разборщиков → русский текст и что делать)
  function ruCloudMessage(msg, abs) {
    const m = String(msg || '');
    if (/[А-Яа-яЁё]/.test(m) && !/повреждённый заголовок LAS/.test(m)) return m;
    let extra = '';
    if (/LAS point records are truncated|truncated LAS point data/i.test(m) && abs) {
      try {
        const fd = fs.openSync(abs, 'r'); const h = Buffer.alloc(375); const got = fs.readSync(fd, h, 0, 375, 0); fs.closeSync(fd);
        if (got >= 227) {
          const off = h.readUInt32LE(96), rl = h.readUInt16LE(105); let n = h.readUInt32LE(107);
          if (got >= 255 && h[25] >= 4 && h.readUInt16LE(94) >= 375) { const n14 = Number(h.readBigUInt64LE(247)); if (n14 > 0) n = n14; }
          const size = fs.statSync(abs).size, have = rl > 0 ? Math.max(0, Math.floor((size - off) / rl)) : 0;
          if (n > 0 && have < n) extra = ' В заголовке ' + (n / 1e6).toFixed(1).replace('.', ',') + ' млн точек, а записано ' + (have / 1e6).toFixed(1).replace('.', ',') + ' млн.';
        }
      } catch (_) {}
      return 'Файл LAS обрезан — запись не была завершена (сборка или копирование прерваны: закрыта программа, выключен компьютер, кончилось место на диске).' + extra +
        ' Соберите облако из .xbin заново или скопируйте файл ещё раз. (' + m + ')';
    }
    if (/LAS header is truncated|truncated LAS public header|truncated LAS VLR header|повреждённый заголовок LAS/i.test(m)) return 'Файл LAS повреждён: заголовок неполный или испорчен. Соберите или скопируйте файл заново. (' + m + ')';
    if (/PLY vertex records are truncated/i.test(m)) return 'Файл PLY обрезан — записан не до конца. Скопируйте или экспортируйте его заново. (' + m + ')';
    if (/ENOENT/.test(m)) return 'Файл облака не найден — возможно, он перемещён или удалён. (' + m + ')';
    if (/EBUSY|EPERM|EACCES/.test(m)) return 'Файл облака занят другой программой или к нему нет доступа (антивирус, синхронизация облачного диска, Lixel Studio). Закройте её и откройте файл снова. (' + m + ')';
    return m;
  }
  function ruCloudResult(r, abs) { if (r && r.ok === false && r.message && !r.cancelled) r.message = ruCloudMessage(r.message, abs); return r; }
  // остатки прерванной сборки облака из .xbin и цвета по фото (программа закрыта во время записи): «*.las.part» и «.bimtwin-color-*»
  function cleanupStaleCloudTemp(dir) {
    let n = 0;
    try {
      const now = Date.now();
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        try {
          if (e.isFile() && /\.las\.part$/i.test(e.name) && now - fs.statSync(f).mtimeMs > 30 * 60 * 1000) { fs.rmSync(f, { force: true }); n++; }
          else if (e.isDirectory() && /^\.bimtwin-color-/.test(e.name) && now - fs.statSync(f).mtimeMs > 6 * 3600 * 1000) { fs.rmSync(f, { recursive: true, force: true }); n++; }
        } catch (_) {}
      }
    } catch (_) {}
    return n;
  }
  ipcMain.handle('bim:parseCloud', async (event, payload) => {
    const requested = String(payload && typeof payload === 'object' ? payload.path || '' : payload || '');
    const jobId = payload && typeof payload === 'object' ? payload.jobId : null;
    try {
      const abs = resolveAuthorizedFile(event, requested, CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, message: 'path_not_authorized' };
      if (jobId != null && (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId))) return { ok: false, message: 'invalid_job_id' };
      const s = readSettings();
      // Ревизия 15: потокового режима и предпросмотра нет. Облако читается ЦЕЛИКОМ (без бюджета точек, без доли файла, без оглядки
      // на «свободную память»). Только если выделение памяти реально упало, возвращаем { tooBig } — окно предложит открыть максимум
      // возможного (allowReduced), и только с согласия пользователя.
      const maxPoints = APP_CFG.resolvePointBudget(s);
      const pointShare = 1;
      const allowReduced = !!(payload && typeof payload === 'object' && payload.allowReduced === true);
      const peek = peekSourcePointCount(abs);
      const controller = new AbortController();
      const key = jobId ? cloudJobKey(event && event.sender, jobId) : null;
      if (key && activeCloudParseJobs.has(key)) return { ok: false, message: 'duplicate_job_id' };
      const sender = event && event.sender;
      const job = { controller, senderId: sender && sender.id };
      if (key) activeCloudParseJobs.set(key, job);
      const onDestroyed = () => { try { controller.abort(); } catch (_) {} };
      if (sender && typeof sender.once === 'function') sender.once('destroyed', onDestroyed);
      const onProgress = (progress) => {
        if (!jobId || controller.signal.aborted || !sender || typeof sender.send !== 'function') return;
        try {
          if (typeof sender.isDestroyed !== 'function' || !sender.isDestroyed()) {
            sender.send('bim:parseCloudProgress', { jobId, progress });
          }
        } catch (_) {}
      };
      // ревизия 28: E57 после окна «Перед загрузкой» — выбор области/высот/маршрута/шума и предел точек (ревизия 29: это запасной путь —
      // обычно E57 читается частями, bim:cloudPartsOpen; сюда попадает, если указатель пакетов не построен)
      let e57Filter = null, readMax = maxPoints;
      if (/\.e57$/i.test(abs) && payload && typeof payload === 'object' && payload.pre === true) {
        const cachedOv = sender ? overviewCache.get(overviewKey(sender, abs)) : null;
        if (cachedOv && cachedOv.desc && cachedOv.desc.kind === 'e57' && Number.isFinite(cachedOv.desc.cx)) {
          const d = cachedOv.desc, total = Math.max(1, d.count || 1);
          e57Filter = cloudLoadFilter(payload.filter, d, cachedOv);
          if (e57Filter) e57Filter.origin = { cx: d.cx, cy: d.cy, cz: d.cz };
          const gpu = Math.floor(finiteOr(payload.maxPoints, 0)), est = Math.min(total, Math.max(1, Math.floor(finiteOr(payload.estimate, total))));
          // предел — для точек ПОСЛЕ отбора: читаем столько, чтобы после фильтра осталось ≈ gpu
          if (gpu > 0) readMax = Math.min(maxPoints, Math.max(200000, Math.ceil(gpu * (e57Filter ? total / est : 1))));
        }
      }
      try {
        const result = await cloud.parseCloudFileAsync(abs, { maxPoints: readMax, pointShare, signal: controller.signal, onProgress, memoryGuard: allowReduced ? undefined : false, filter: e57Filter });
        if (result && result.ok === false && !result.cancelled && !allowReduced && /out of memory|allocation failed|Array buffer allocation|Invalid typed array length|Invalid array length|Cannot create a (Buffer|string)|ERR_MEMORY|не хватает памяти|недостаточно.*памят/i.test(String(result.message || ''))) {
          // реальный сбой выделения памяти: ничего не режем молча — окно спросит, открыть ли максимум возможного
          let canLoad = 0; try { if (peek) canLoad = cloud.effectivePointBudget(peek, {}); } catch (_) { canLoad = 0; }
          return { ok: false, tooBig: true, total: peek || 0, canLoad, message: 'Не хватило памяти, чтобы прочитать все точки сразу' + (peek ? ' (' + (peek / 1e6).toFixed(1) + ' млн)' : '') + '.' };
        }
        if (result && result.ok) {
          const loaded = result.count || (result.pos && result.pos.length / 3) || 0;
          if (pointShare < 1) result.pointShare = pointShare;
          // Крупное облако — в окно кусками (одно сообщение на 1–1,5 ГБ роняло процесс окна)
          if (result.kind !== 'mesh' && ArrayBuffer.isView(result.pos) && result.pos.length / 3 > (APP_CFG.IPC_INLINE_POINTS || 6000000) && sender && sender.id != null) {
            onProgress({ phase: 'transfer', fraction: 0, pointsLoaded: loaded });
            const light = pendingClouds.stash(sender.id, result, APP_CFG.IPC_CHUNK_POINTS || 4000000);
            if (!pendingCloudSenders.has(sender.id)) {
              pendingCloudSenders.add(sender.id);
              try { sender.once('destroyed', () => { pendingClouds.releaseSender(sender.id); pendingCloudSenders.delete(sender.id); }); } catch (_) {}
            }
            return light;
          }
          onProgress({ phase: 'done', fraction: 1, pointsLoaded: loaded });
        }
        return ruCloudResult(result, abs);
      } finally {
        if (key) activeCloudParseJobs.delete(key);
        if (sender && typeof sender.removeListener === 'function') {
          try { sender.removeListener('destroyed', onDestroyed); } catch (_) {}
        }
      }
    }
    catch (e) { return { ok: false, message: ruCloudMessage(String((e && e.message) || e), resolveAuthorizedFile(event, requested, CLOUD_EXT_ALLOW)) }; }
  });
  // Ревизия 16: облако крупнее CLOUD_PARTS_MIN_POINTS (LAS/PLY, с ревизии 29 и E57) читается ЧАСТЯМИ и целиком в памяти не живёт: окно просит часть за частью
  // (bim:cloudPartsRead), каждая часть — готовые массивы (позиции Float32, цвет 3 байта, интенсивность uint16, класс uint8, рамки кирпичей)
  // и уходит в окно кусками, как обычное облако. Отказ по памяти невозможен по построению: больше одной части ничего не выделяется.
  const cloudPartSessions = new Map();
  ipcMain.handle('bim:cloudPartsOpen', async (event, payload) => {
    try {
      const requested = String(payload && typeof payload === 'object' ? payload.path || '' : payload || '');
      const jobId = payload && typeof payload === 'object' ? payload.jobId : null;
      const sender = ipcSender(event);
      if (!sender) return { ok: false, message: 'нет доступа' };
      const abs = resolveAuthorizedFile(event, requested, CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, message: 'path_not_authorized' };
      if (jobId != null && (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId))) return { ok: false, message: 'invalid_job_id' };
      const opened = cloudSegments.openSegmentSource(abs);
      if (!opened.ok) return { ok: false, unsupported: true, message: opened.message || 'формат читается целиком' };
      const d = opened.desc;
      // r183: окно может попросить более крупные сегменты (меньше IPC/аплоадов, быстрее загрузка)
      const reqSeg = Math.floor(Number(payload && payload.segPoints) || 0);
      if (reqSeg >= 4000000 && reqSeg <= 64000000) d.segPoints = reqSeg;
      const minPts = Number(APP_CFG.CLOUD_PARTS_MIN_POINTS) || 48000000;
      // ревизия 29: E57 частями — начало координат карты «Перед загрузкой» (фильтр области и маршрута — в её координатах)
      const cachedE57 = d.kind === 'e57' ? overviewCache.get(overviewKey(sender, abs)) : null;
      if (cachedE57 && cachedE57.desc && cachedE57.desc.kind === 'e57' && Number.isFinite(cachedE57.desc.cx)) require('./e57-segments').setOrigin(d, cachedE57.desc.cx, cachedE57.desc.cy, cachedE57.desc.cz);
      // ревизия 27: фильтр окна «Перед загрузкой» (область, высота, участок маршрута, шум) — облако любого размера читается частями
      const cachedOv = overviewCache.get(overviewKey(sender, abs));
      const filter = cloudLoadFilter(payload && typeof payload === 'object' ? payload.filter : null, d, cachedOv);
      if (!(payload && payload.force === true) && !filter && d.count <= minPts) return { ok: false, unsupported: true, small: true, total: d.count, message: 'облако небольшое — читается целиком' };
      const token = crypto.randomBytes(12).toString('hex');
      const controller = new AbortController();
      const key = jobId ? cloudJobKey(sender, jobId) : null;
      if (key) {
        if (activeCloudParseJobs.has(key)) return { ok: false, message: 'duplicate_job_id' };
        activeCloudParseJobs.set(key, { controller, senderId: sender.id });
      }
      // ревизия 26: окно передаёт, сколько точек видеокарта показывает надёжно (maxPoints); облако крупнее читается равномерной выборкой
      // (первые keepPer точек каждого перемешанного кирпича). Файл не меняется; sourceTotal — сколько точек в нём.
      const gpuBudget = Math.floor(Number(payload && typeof payload === 'object' ? payload.maxPoints : 0) || 0);
      let keepPer = cloudSegments.keepPerForBudget(d.count, d.chunkPoints, gpuBudget);
      let shown = cloudSegments.thinnedCount(d.count, d.chunkPoints, keepPer);
      if (filter) {
        // с фильтром доля точек каждого кирпича = бюджет / оценка окна (сколько точек проходит фильтр — по выборке карты)
        const est = Math.min(d.count, Math.max(1, Math.floor(finiteOr(payload.estimate, d.count))));
        filter.ratio = gpuBudget > 0 && est > gpuBudget ? gpuBudget / est : 1;
        keepPer = d.chunkPoints;
        shown = Math.min(d.count, Math.ceil(Math.min(est, gpuBudget > 0 ? gpuBudget : est) * 1.15) + 1000);
      }
      // ревизия 36: с фильтром доля подстраивается после каждой части (adaptiveRatio) — загружается выбранное число точек, а не меньше
      const budgetInfo = filter && gpuBudget > 0 ? { budget: gpuBudget, est: Math.min(d.count, Math.max(1, Math.floor(finiteOr(payload.estimate, d.count)))), src: 0, passed: 0, kept: 0, next: 0 } : null;
      // r151: первый сегмент — маленький (2–5 млн), чтобы первый кадр появился быстро; дальше обычные 16 млн.
      const firstLenRaw = Number(payload && payload.firstSegPoints);
      const firstLen = firstLenRaw > 0 ? Math.max(200000, Math.min(8000000, Math.floor(firstLenRaw))) : 0;
      const useFirst = firstLen > 0 && d.count > firstLen * 2;
      const segCount = useFirst ? 1 + Math.ceil((d.count - firstLen) / d.segPoints) : Math.ceil(d.count / d.segPoints);
      cloudPartSessions.set(token, { senderId: sender.id, desc: d, controller, key, keepPer, filter, budgetInfo, firstLen: useFirst ? firstLen : 0 });
      try { sender.once('destroyed', () => { const ss = cloudPartSessions.get(token); if (ss) { try { ss.controller.abort(); } catch (_) {} cloudPartSessions.delete(token); if (ss.key) activeCloudParseJobs.delete(ss.key); } }); } catch (_) {}
      return { ok: true, token, total: shown, sourceTotal: d.count, thinned: keepPer < d.chunkPoints ? { keepPer, chunkPoints: d.chunkPoints, budget: gpuBudget } : (filter && filter.ratio < 1 ? { ratio: filter.ratio, budget: gpuBudget } : null),
        filtered: filter ? { rect: !!filter.rect, area: !!filter.area, h: !!filter.h, route: !!filter.mask, noise: !!filter.noise, ratio: filter.ratio } : null, estimated: !!filter,
        segPoints: d.segPoints, firstSegPoints: useFirst ? firstLen : 0, chunkPoints: keepPer, segments: segCount, bbox: d.bbox, meta: d.meta, hasColor: d.hasColor, hasRGB: d.hasRGB !== undefined ? !!d.hasRGB : !!d.hasColor, hasIntensity: d.hasIntensity, hasClassification: d.hasClassification };
    } catch (e) { let ab = null; try { ab = resolveAuthorizedFile(event, String((payload && payload.path) || payload || ''), CLOUD_EXT_ALLOW); } catch (_) {} return { ok: false, message: ruCloudMessage(String((e && e.message) || e), ab) }; }
  });
  ipcMain.handle('bim:cloudPartsRead', async (event, req) => {
    try {
      const sender = ipcSender(event);
      const ss = sender && req && typeof req.token === 'string' ? cloudPartSessions.get(req.token) : null;
      if (!ss || ss.senderId !== sender.id) return { ok: false, message: 'чтение облака уже закрыто' };
      const k = Number(req.part);
      const d = ss.desc;
      const firstLen = ss.firstLen | 0;
      const from = k === 0 ? 0 : (firstLen + (k - 1) * d.segPoints);
      if (!Number.isInteger(k) || k < 0 || from >= d.count) return { ok: false, message: 'неверный номер части' };
      const count = k === 0 && firstLen ? Math.min(firstLen, d.count) : Math.min(d.segPoints, d.count - from);
      const bi = ss.budgetInfo;
      // ревизия 36: части читаются по очереди (следующая запрашивается после прихода предыдущей) — доля фильтра обновляется перед каждой
      if (ss.filter && bi && k === bi.next) ss.filter.ratio = cloudSegments.adaptiveRatio(bi.budget, d.count, bi.est, bi);
      const res = await cloudSegments.readSegmentAsync(d, from, count, { signal: ss.controller.signal, keepPer: ss.keepPer, filter: ss.filter || null });
      if (!res || res.ok === false) return res || { ok: false, message: 'часть облака не прочитана' };
      if (bi && !Number.isFinite(Number(res.passed))) ss.budgetInfo = null;
      else if (bi && k === bi.next) { bi.src += count; bi.passed += Number(res.passed) || 0; bi.kept += Number(res.count) || 0; bi.next = k + 1; }
      if (ss.controller.signal.aborted) return { ok: false, cancelled: true, message: 'Импорт отменён' };
      const light = pendingClouds.stash(sender.id, res, APP_CFG.IPC_CHUNK_POINTS || 4000000);
      if (!pendingCloudSenders.has(sender.id)) {
        pendingCloudSenders.add(sender.id);
        try { sender.once('destroyed', () => { pendingClouds.releaseSender(sender.id); pendingCloudSenders.delete(sender.id); }); } catch (_) {}
      }
      return light;
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:cloudPartsClose', (event, req) => {
    try {
      const sender = ipcSender(event);
      const ss = sender && req && typeof req.token === 'string' ? cloudPartSessions.get(req.token) : null;
      if (!ss || ss.senderId !== sender.id) return false;
      try { ss.controller.abort(); } catch (_) {}
      cloudPartSessions.delete(req.token);
      if (ss.key) activeCloudParseJobs.delete(ss.key);
      return true;
    } catch (_) { return false; }
  });
  // ---------- Ревизия 27: карта облака до загрузки, мощность ПК, план DXF, PDF-отчёт, папка проекта, работа с файлом на месте ----------
  const systemCapacity = require('./system-capacity');
  const cloudOverview = require('./cloud-overview');
  let capacityCache = null;
  ipcMain.handle('bim:systemCapacity', async (event, a) => {
    try {
      if (!ipcSender(event)) return { ok: false, message: 'нет доступа' };
      const refresh = !!(a && a.refresh);
      if (capacityCache && !refresh && Date.now() - capacityCache.at < 60000) return capacityCache.value;
      const rendererName = a && typeof a.renderer === 'string' ? a.renderer.slice(0, 200) : '';
      const value = await systemCapacity.probe({ app, os: require('os'), execFile: require('child_process').execFile, platform: process.platform, rendererName });
      capacityCache = { at: Date.now(), value };
      return value;
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // поток карты/среза: главный процесс не блокируется; отмена — по AbortSignal (поток завершается)
  function runOverviewWorker(job, desc, opts, onProgress, signal) {
    return new Promise((resolve) => {
      let w = null, done = false;
      const finish = (r) => { if (done) return; done = true; try { if (w) w.terminate(); } catch (_) {} resolve(r); };
      try { w = new Worker(unpackedWorker('cloud-overview-worker.js'), { workerData: { job, desc, opts } }); }
      catch (e) { finish({ ok: false, message: 'поток карты облака не запущен: ' + String((e && e.message) || e) }); return; }
      if (signal) { if (signal.aborted) { finish({ ok: false, cancelled: true, message: 'отменено' }); return; } signal.addEventListener('abort', () => finish({ ok: false, cancelled: true, message: 'отменено' }), { once: true }); }
      w.on('message', (m) => { if (m && m.type === 'progress') { if (onProgress) try { onProgress(m.progress, m.label); } catch (_) {} } else if (m && m.type === 'result') finish(m.result || { ok: false }); });
      w.on('error', (e) => finish({ ok: false, message: String((e && e.message) || e) }));
      w.on('exit', (code) => finish({ ok: false, message: 'поток карты облака завершился (' + code + ')' }));
    });
  }
  const overviewCache = new Map();   // окно + файл → { desc, origin, bbox, route } для фильтра «по маршруту» и чертежа
  const overviewJobs = new Map();
  function overviewKey(sender, abs) { return sender.id + '|' + (process.platform === 'win32' ? abs.toLowerCase() : abs); }
  function rememberOverview(key, entry) {
    overviewCache.delete(key); overviewCache.set(key, entry);
    while (overviewCache.size > 6) overviewCache.delete(overviewCache.keys().next().value);
  }
  // ревизия 28: карта до загрузки — LAS, PLY и E57; ревизия 29: E57 — по указателю пакетов (как LAS, файл целиком не читается),
  // запасной путь (если указатель не построен) — равномерная выборка при чтении всего файла
  function openOverviewSource(abs) {
    const seg = cloudSegments.openSegmentSource(abs);
    if (seg.ok || !/\.e57$/i.test(abs)) return seg;
    try { return { ok: true, desc: cloudOverview.openE57(abs, fs.statSync(abs).size) }; }
    catch (e) { return { ok: false, unsupported: true, message: 'E57 не прочитан: ' + String((e && e.message) || e) }; }
  }
  function overviewJobId(a) { const j = a && a.jobId; return typeof j === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(j) ? j : null; }
  ipcMain.handle('bim:cloudOverview', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, message: 'path_not_authorized' };
      const opened = openOverviewSource(abs);
      if (!opened.ok) return { ok: false, unsupported: true, message: opened.message || 'карта до загрузки — для LAS, PLY и E57' };
      const minPoints = Math.max(0, finiteOr(a && a.minPoints, 0));
      if (opened.desc.count < minPoints) return { ok: false, small: true, points: opened.desc.count, message: 'облако небольшое — открывается сразу' };
      const jobId = overviewJobId(a), controller = new AbortController(), jk = jobId ? sender.id + ':' + jobId : null;
      if (jk) overviewJobs.set(jk, controller);
      let res;
      try { res = await runOverviewWorker('overview', opened.desc, { samples: 4000000, keep: 300000 }, null, controller.signal); }
      finally { if (jk) overviewJobs.delete(jk); }
      if (!res || !res.ok) return res || { ok: false, message: 'карта облака не построена' };
      // E57: начало координат карты выбирается по выборке в потоке — запоминаем его для среза плана и фильтра загрузки
      if (opened.desc.kind === 'e57') Object.assign(opened.desc, { cx: res.origin.cx, cy: res.origin.cy, cz: res.origin.cz, count: res.file.points, hasColor: res.file.colored, hasIntensity: res.file.intensity });
      // траектория сканера рядом с облаком (poses.csv проекта Lixel) — маршрут на карте, длительность и длина пути
      let route = null;
      const tf = findTrajectoryNear(abs);
      if (tf) {
        try {
          const st = fs.statSync(tf);
          if (st.size < 400 * 1024 * 1024) {
            const tr = cloudOverview.trajectoryInfo(fs.readFileSync(tf, 'utf8'), res.origin, res.bbox);
            if (tr) { res.trajectory = Object.assign({ file: path.basename(tf) }, tr); route = tr.route; }
          }
        } catch (_) {}
      }
      rememberOverview(overviewKey(sender, abs), { desc: opened.desc, origin: res.origin, bbox: res.bbox, route, at: Date.now() });
      res.capabilities = { color: !!opened.desc.hasColor, intensity: !!opened.desc.hasIntensity, classification: !!opened.desc.hasClassification,
        partsMin: Number(APP_CFG.CLOUD_PARTS_MIN_POINTS) || 48000000 };
      return res;
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  ipcMain.on('bim:cancelCloudOverview', (event, a) => {
    const sender = ipcSender(event), jobId = overviewJobId(a); if (!sender || !jobId) return;
    const c = overviewJobs.get(sender.id + ':' + jobId); if (c) try { c.abort(); } catch (_) {}
  });
  function finiteOr(x, d) { const v = Number(x); return Number.isFinite(v) ? v : d; }
  function validRect(r) {
    if (!r || typeof r !== 'object') return null;
    const u0 = finiteOr(r.u0, NaN), u1 = finiteOr(r.u1, NaN), v0 = finiteOr(r.v0, NaN), v1 = finiteOr(r.v1, NaN);
    return [u0, u1, v0, v1].every(Number.isFinite) && u1 > u0 && v1 > v0 ? { u0, u1, v0, v1 } : null;
  }
  // фильтр окна «Перед загрузкой» → проверенный фильтр чтения частей (cloud-segments.filterSegment)
  function cloudLoadFilter(raw, desc, cached) {
    if (!raw || typeof raw !== 'object') return null;
    const f = {};
    const rect = validRect(raw.rect); if (rect) f.rect = rect;
    if (raw.h && typeof raw.h === 'object') { const a = finiteOr(raw.h.min, NaN), b = finiteOr(raw.h.max, NaN); if (Number.isFinite(a) && Number.isFinite(b) && b > a) f.h = { min: a, max: b }; }
    if (raw.route && typeof raw.route === 'object' && cached && cached.route && cached.route.length >= 8) {
      const radius = Math.min(500, Math.max(0.5, finiteOr(raw.route.radius, 10)));
      const from = Math.min(1, Math.max(0, finiteOr(raw.route.from, 0))), to = Math.min(1, Math.max(0, finiteOr(raw.route.to, 1)));
      if (to > from) f.mask = cloudOverview.routeMask(cached.route, cached.bbox, { radius, from, to });
    }
    // ревизия 37: контуры, обведённые мышью (добавить / вырезать) — не больше 64 контуров по 4000 вершин
    if (Array.isArray(raw.areas) && raw.areas.length) {
      const areas = [];
      for (const a of raw.areas.slice(0, 64)) {
        if (!a || !Array.isArray(a.pts)) continue;
        const pts = a.pts.slice(0, 8000).map(Number); if (pts.length % 2) pts.pop();
        if (pts.length >= 6 && pts.every(Number.isFinite)) areas.push({ op: a.op === 'sub' ? 'sub' : 'add', pts });
      }
      const am = areas.length ? cloudOverview.areaMask(areas) : null;
      if (am) f.area = am;
    }
    if (raw.noise && typeof raw.noise === 'object') f.noise = { voxel: Math.min(1, Math.max(0.02, finiteOr(raw.noise.voxel, 0.1))), min: Math.min(50, Math.max(2, Math.floor(finiteOr(raw.noise.min, 3)))) };
    if (!f.rect && !f.h && !f.mask && !f.noise && !f.area) return null;
    f.hShift = cloudOverview.hShift(desc);
    return f;
  }
  ipcMain.handle('bim:cloudPlan', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, message: 'path_not_authorized' };
      const cached = overviewCache.get(overviewKey(sender, abs));
      const opened = cached ? { ok: true, desc: cached.desc } : openOverviewSource(abs);
      if (!opened.ok) return { ok: false, unsupported: true, message: opened.message || 'план из облака — для LAS, PLY и E57' };
      const h0 = finiteOr(a && a.h0, NaN), h1 = finiteOr(a && a.h1, NaN);
      if (!(Number.isFinite(h0) && Number.isFinite(h1) && h1 > h0 && h1 - h0 <= 2)) return { ok: false, message: 'неверная высота среза (0–2 м толщиной)' };
      const plan = {};
      if (a && a.plan && typeof a.plan === 'object') { for (const k of ['gap', 'minLen', 'maxFace', 'openMin', 'openMax', 'minRoom', 'cell']) if (Number.isFinite(Number(a.plan[k]))) plan[k] = Number(a.plan[k]); if (a.plan.ortho === true) plan.ortho = true; if (a.plan.lowFilter === false) plan.lowFilter = false; }
      // второй, верхний срез (мебель и стеллажи у стен уходят из плана): необязателен, выше основного; ревизия 30 — колонка до 2 м
      // из hiBands (1–8) полос по высоте: мебель под антресолью и трубами тоже отличается от стен
      const hi0 = finiteOr(a && a.hi0, NaN), hi1 = finiteOr(a && a.hi1, NaN), hiBands = Math.max(1, Math.min(8, Math.floor(finiteOr(a && a.hiBands, 1))));
      const high = Number.isFinite(hi0) && Number.isFinite(hi1) && hi1 > hi0 && hi1 - hi0 <= 2 && hi0 >= h1 && plan.lowFilter !== false ? { h0: hi0, h1: hi1, bands: hiBands } : null;
      const jobId = overviewJobId(a), controller = new AbortController(), jk = jobId ? sender.id + ':' + jobId : null;
      if (jk) overviewJobs.set(jk, controller);
      try {
        return await runOverviewWorker('plan', opened.desc, { h0, h1, high, maxHigh: high && high.bands > 1 ? 8000000 : 6000000, rect: validRect(a && a.rect), maxPoints: 12000000, plan },
          (p, label) => { if (jobId) try { sender.send('bim:cloudPlanProgress', { jobId, progress: p, label: label || '' }); } catch (_) {} }, controller.signal);
      } finally { if (jk) overviewJobs.delete(jk); }
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // ревизия 31: контроль геометрии — пол (FF/FL по ASTM E1155, уклон, рейка 2 м) и стены (вертикаль, неровность, углы)
  // за два прохода по файлу в потоке карты облака; прогресс — тем же каналом, что у плана
  ipcMain.handle('bim:cloudInspect', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, message: 'path_not_authorized' };
      const cached = overviewCache.get(overviewKey(sender, abs));
      let opened = cached ? { ok: true, desc: cached.desc } : openOverviewSource(abs);
      if (!opened.ok) return { ok: false, unsupported: true, message: opened.message || 'контроль геометрии — для LAS, PLY и E57' };
      // ревизия 32: очищенное облако проверяется в системе координат исходного (та же карта, этажи и маршрут сканера)
      let frame = null;
      if (!cached && a && a.frameFrom) {
        const absF = resolveAuthorizedFile(event, String(a.frameFrom), CLOUD_EXT_ALLOW);
        frame = absF ? overviewCache.get(overviewKey(sender, absF)) || null : null;
        if (frame && frame.desc && opened.desc.kind === frame.desc.kind) opened = { ok: true, desc: Object.assign({}, opened.desc, { cx: frame.desc.cx, cy: frame.desc.cy, cz: frame.desc.cz }) };
      }
      const h0 = finiteOr(a && a.h0, NaN), h1 = finiteOr(a && a.h1, NaN), floor = finiteOr(a && a.floor, NaN), top = finiteOr(a && a.top, NaN);
      if (!(Number.isFinite(h0) && Number.isFinite(h1) && h1 > h0 && h1 - h0 <= 2)) return { ok: false, message: 'неверная высота среза (0–2 м толщиной)' };
      if (!(Number.isFinite(floor) && Number.isFinite(top) && top - floor >= 0.5 && top - floor <= 12 && floor < h0)) return { ok: false, message: 'неверные отметки пола и верха стен' };
      const plan = {};
      if (a && a.plan && typeof a.plan === 'object') { for (const k of ['gap', 'minLen', 'maxFace', 'openMin', 'openMax', 'minRoom', 'cell']) if (Number.isFinite(Number(a.plan[k]))) plan[k] = Number(a.plan[k]); if (a.plan.ortho === true) plan.ortho = true; if (a.plan.lowFilter === false) plan.lowFilter = false; }
      const hi0 = finiteOr(a && a.hi0, NaN), hi1 = finiteOr(a && a.hi1, NaN), hiBands = Math.max(1, Math.min(8, Math.floor(finiteOr(a && a.hiBands, 1))));
      const high = Number.isFinite(hi0) && Number.isFinite(hi1) && hi1 > hi0 && hi1 - hi0 <= 2 && hi0 >= h1 && plan.lowFilter !== false ? { h0: hi0, h1: hi1, bands: hiBands } : null;
      const t = (a && a.tol && typeof a.tol === 'object') ? a.tol : {}, lim = (x, d, lo, hi) => Math.min(hi, Math.max(lo, finiteOr(x, d)));
      const tol = { floorRail: lim(t.floorRail, 4, 0.5, 50), wallRail: lim(t.wallRail, 3, 0.5, 50), plumbPerM: lim(t.plumbPerM, 2, 0.1, 50), plumbMax: lim(t.plumbMax, 10, 0.5, 200) };
      const route = a && a.useRoute === false ? null : (cached && cached.route) || (frame && frame.route) || null;
      const dt = (a && a.defTol && typeof a.defTol === 'object') ? a.defTol : {};
      const defTol = { floor: lim(dt.floor, 5, 1, 50), wall: lim(dt.wall, 5, 1, 50) };
      // ревизия 33: балки, трубы, короба, лотки под потолком (до перекрытия mepTop), высота в свету; классы точек — новый LAS рядом
      const mep = !!(a && a.mep === true), mepTop = finiteOr(a && a.mepTop, NaN), clear = lim(a && a.clear, 2.0, 1.5, 6);
      let classOut = null, classErr = null;
      if (a && a.classify === true) {
        if (opened.desc.kind !== 'las' || !/\.las$/i.test(abs)) classErr = 'классы точек — для LAS';
        else {
          const dir = path.dirname(abs), base = path.basename(abs).replace(/\.las$/i, '') + '-classified';
          for (let i = 0; i < 1000 && !classOut; i++) { const f = path.join(dir, base + (i ? '-' + (i + 1) : '') + '.las'); if (!fs.existsSync(f)) classOut = f; }
          const need = validRect(a && a.rect) ? 0 : Number(opened.desc.fileSize || 0) * 1.02 + 64 * 1024 * 1024;
          try { const sf = fs.statfsSync(dir), free = Number(sf.bavail) * Number(sf.bsize); if (need && Number.isFinite(free) && free < need) { classErr = 'недостаточно места на диске для классов точек: нужно около ' + (need / 1073741824).toFixed(1) + ' ГБ, свободно ' + (free / 1073741824).toFixed(1) + ' ГБ'; classOut = null; } } catch (_) {}
        }
      }
      const jobId = overviewJobId(a), controller = new AbortController(), jk = jobId ? sender.id + ':' + jobId : null;
      if (jk) overviewJobs.set(jk, controller);
      try {
        const rect = validRect(a && a.rect);
        const r = await runOverviewWorker('inspect', opened.desc, { h0, h1, high, maxHigh: high && high.bands > 1 ? 8000000 : 6000000, rect, maxPoints: 12000000, plan,
          planDesc: frame && frame.desc && opened.desc.kind === frame.desc.kind ? frame.desc : null,
          floor, top, tol, route, doFloor: !(a && a.floorCheck === false), doWalls: !(a && a.wallCheck === false),
          level: !(a && a.level === false), defects: !(a && a.defects === false), openings: !(a && a.openings === false), defTol,
          mep, mepTop: Number.isFinite(mepTop) && mepTop > floor + 2 && mepTop < floor + 12 ? mepTop : NaN, clear, classOut, classRect: classOut && rect ? rect : null },
          (p, label) => { if (jobId) try { sender.send('bim:cloudPlanProgress', { jobId, progress: p, label: label || '' }); } catch (_) {} }, controller.signal);
        if (r && r.ok && classErr) r.classify = { ok: false, message: classErr };
        if (r && r.classify && r.classify.ok && r.classify.path) { try { fileGrants.grantExistingFile(sender.id, r.classify.path, { read: true }); } catch (_) {} r.classify.name = path.basename(r.classify.path); }
        return r;
      } finally { if (jk) overviewJobs.delete(jk); }
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // ревизия 39: BIM-модель по облаку — три прохода в потоке карты облака (scan2bim-job.js), выгрузка рядом с облаком в папку
  // «<имя>-bim» («-bim-2» …): model.ifc (IFC4), model.obj + model.mtl, plans.dxf (планы этажей), report.json, model-scan2bim.json
  const scan2bimDirs = new Set();
  ipcMain.handle('bim:scan2bim', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, message: 'path_not_authorized' };
      const cached = overviewCache.get(overviewKey(sender, abs));
      const opened = cached ? { ok: true, desc: cached.desc } : openOverviewSource(abs);
      if (!opened.ok) return { ok: false, unsupported: true, message: opened.message || 'модель по облаку — для LAS, PLY и E57' };
      const lim = (x, d, lo, hi) => Math.min(hi, Math.max(lo, finiteOr(x, d)));
      const bb = cached && cached.bbox && cached.bbox.core ? cached.bbox.core : null;
      const opts = { bbox: bb, rect: validRect(a && a.rect), cover: lim(a && a.cover, 0.4, 0.2, 0.9), cell: lim(a && a.cell, 0.05, 0.03, 0.2), slabT: lim(a && a.slabT, 0.2, 0.05, 1), mep: !(a && a.mep === false) };
      const jobId = overviewJobId(a), controller = new AbortController(), jk = jobId ? sender.id + ':' + jobId : null;
      if (jk) overviewJobs.set(jk, controller);
      let model;
      try {
        model = await runOverviewWorker('scan2bim', opened.desc, opts,
          (p, label) => { if (jobId) try { sender.send('bim:cloudPlanProgress', { jobId, progress: p * 0.97, label: label || '' }); } catch (_) {} }, controller.signal);
      } finally { if (jk) overviewJobs.delete(jk); }
      if (!model || !model.ok) return model || { ok: false, message: 'модель не построена' };
      if (a && a.write === false) return { ok: true, model };
      // выгрузка
      const X = require('./renderer/scan2bim-export.js');
      const dir0 = path.dirname(abs), base = path.basename(abs).replace(/\.[^.]+$/, '') + '-bim';
      let dir = null;
      for (let i = 0; i < 1000 && !dir; i++) { const d = path.join(dir0, base + (i ? '-' + (i + 1) : '')); if (!fs.existsSync(d)) dir = d; }
      if (!dir) return { ok: true, model, files: [], message: 'нет свободного имени папки для выгрузки' };
      const files = [];
      try {
        fs.mkdirSync(dir, { recursive: true });
        const name = path.basename(abs).replace(/\.[^.]+$/, ''), local = !!(a && a.local);
        const ifc = X.toIFC(model, { name: 'Модель по облаку: ' + name, fileName: 'model.ifc', local });
        const obj = X.toOBJ(model, { local, mtlName: 'model.mtl' });
        const put = (f, text) => { const p = path.join(dir, f); fs.writeFileSync(p, text); files.push({ name: f, path: p, size: Buffer.byteLength(text) }); try { fileGrants.grantExistingFile(sender.id, p, { read: true }); } catch (_) {} };
        put('model.ifc', ifc.text); put('model.obj', obj.obj); put('model.mtl', obj.mtl); put('plans.dxf', X.toDXF(model, { local }));
        put('report.json', X.report(model)); put('model-scan2bim.json', JSON.stringify(model)); put('summary.txt', X.summary(model) + '\n');
        scan2bimDirs.add(sender.id + ':' + dir);
        return { ok: true, model, dir, files, ifc: ifc.counts };
      } catch (e) { return { ok: true, model, dir, files, message: 'выгрузка не завершена: ' + String((e && e.message) || e) }; }
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // показать папку выгрузки — только ту, что создал bim:scan2bim для этого окна
  ipcMain.handle('bim:scan2bimReveal', async (event, dir) => {
    try {
      const sender = ipcSender(event); if (!sender || typeof dir !== 'string' || !scan2bimDirs.has(sender.id + ':' + dir)) return { ok: false, message: 'path_not_authorized' };
      if (!fs.existsSync(dir)) return { ok: false, message: 'папка удалена' };
      const f = path.join(dir, 'model.ifc');
      if (fs.existsSync(f)) shell.showItemInFolder(f); else { const err = await shell.openPath(dir); if (err) return { ok: false, message: err }; }
      return { ok: true };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // ревизия 32: копия облака, очищенная для контроля, рядом с файлом («<имя>-inspect.las», «<имя>-inspect-2.las» …), новее исходника.
  // Обычная очистка («-clean») сюда не годится: утончение поверхностей сглаживает неровность, сильный фильтр убирает редкие дальние комнаты
  ipcMain.handle('bim:findCleanCloud', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, message: 'path_not_authorized' };
      if (!/\.las$/i.test(abs)) return { ok: false, message: 'очистка — для LAS' };
      const dir = path.dirname(abs), base = path.basename(abs).replace(/\.las$/i, ''), src = fs.statSync(abs);
      const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), re = new RegExp('^' + esc + '-inspect(-\\d+)?\\.las$', 'i');
      let best = null;
      for (const name of fs.readdirSync(dir)) {
        if (!re.test(name)) continue;
        const f = path.join(dir, name); let st; try { st = fs.statSync(f); } catch (_) { continue; }
        if (!st.isFile() || st.size < 1024 || st.mtimeMs < src.mtimeMs) continue;
        if (!best || st.mtimeMs > best.mtime) best = { path: f, name, mtime: st.mtimeMs, size: st.size };
      }
      if (!best) return { ok: true, found: false };
      try { fileGrants.grantExistingFile(sender.id, best.path, { read: true }); } catch (_) {}
      return { ok: true, found: true, path: best.path, name: best.name, mtime: best.mtime, bytes: best.size };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // проект для сравнения с облаком: DXF (текст), выбранный в диалоге; до 100 МБ
  ipcMain.handle('bim:pickDxfText', async (event) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const owner = BrowserWindow.fromWebContents(sender);
      const dirs = projectFolderInfo(false);
      const opts = { title: 'Проект для сравнения (DXF)', defaultPath: dirs && dirs.drawings || undefined, properties: ['openFile'], filters: [{ name: 'Чертёж DXF', extensions: ['dxf'] }] };
      const pick = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
      if (pick.canceled || !pick.filePaths || !pick.filePaths[0]) return { ok: false, canceled: true };
      const file = pick.filePaths[0];
      if (!/\.dxf$/i.test(file)) return { ok: false, message: 'нужен файл DXF' };
      const st = fs.statSync(file);
      if (st.size > 100 * 1024 * 1024) return { ok: false, message: 'DXF больше 100 МБ' };
      return { ok: true, name: path.basename(file), bytes: st.size, text: fs.readFileSync(file, 'utf8') };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // PDF-отчёт: HTML окна → скрытое окно без JavaScript → printToPDF (A4) → диалог сохранения (по умолчанию «Отчёты» папки проекта)
  ipcMain.handle('bim:saveReportPdf', async (event, a) => {
    let tmp = null, win = null;
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const html = a && typeof a.html === 'string' ? a.html : '';
      if (!html || html.length > 200 * 1024 * 1024) return { ok: false, message: 'пустой или слишком большой отчёт' };
      const name = safeFilePart(String((a && a.name) || 'Отчёт по облаку.pdf')).replace(/\.pdf$/i, '') + '.pdf';
      const dirs = projectFolderInfo(true);
      const owner = BrowserWindow.fromWebContents(sender);
      const opts = { title: 'Сохранить PDF-отчёт', defaultPath: path.join(dirs && dirs.reports || app.getPath('documents'), name), filters: [{ name: 'PDF', extensions: ['pdf'] }] };
      const pick = owner ? await dialog.showSaveDialog(owner, opts) : await dialog.showSaveDialog(opts);
      if (pick.canceled || !pick.filePath) return { ok: false, canceled: true };
      tmp = path.join(app.getPath('temp'), 'bim-report-' + crypto.randomBytes(8).toString('hex') + '.html');
      fs.writeFileSync(tmp, html, { encoding: 'utf8', mode: 0o600 });
      win = new BrowserWindow({ show: false, width: 1240, height: 1754, webPreferences: { javascript: false, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
      win.webContents.on('will-navigate', (e) => e.preventDefault());
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await win.loadFile(tmp);
      const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, landscape: !!(a && a.landscape), margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 } });
      const saved = await saveCloudOutput(pick.filePath, pdf, { operation: 'cloud.report.pdf', format: 'pdf' });
      grantExistingOutput(event, saved.path);
      return { ok: true, path: saved.path, bytes: saved.bytes };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
    finally { try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) {} if (tmp) try { fs.unlinkSync(tmp); } catch (_) {} }
  });
  // Папка проекта: постоянное место для облаков, чертежей, отчётов и экспорта (не временная папка и не userData)
  const PROJECT_SUBDIRS = { clouds: 'Облака', drawings: 'Чертежи', reports: 'Отчёты', exports: 'Экспорт' };
  function projectFolderInfo(create) {
    let settings = {}; try { settings = store && store.getSettings ? store.getSettings() || {} : {}; } catch (_) {}
    let root = typeof settings.projectsRoot === 'string' && settings.projectsRoot ? settings.projectsRoot : '';
    if (!root) { try { root = path.join(app.getPath('documents'), 'BIM Twin', 'Проекты'); } catch (_) { return null; } }
    let project = null; try { project = store && store.getData ? store.getData().project : null; } catch (_) {}
    const pname = safeFilePart(project && project.name || 'Проект').replace(/\.+$/, '') || 'Проект';
    // ревизия 38: своя папка проекта (выбрана при создании или в окне «Проект: папка и хранение») — на любом диске
    const own = storagePaths.projectDirOf(settings, project && project.id);
    if (own) root = path.dirname(own);
    const dir = own || path.join(root, pname), out = { ok: true, root, path: dir, name: pname, own: !!own };
    try {
      const w = storagePaths.workRoot(storageCtx(project && project.id));
      out.cache = w.root; out.cacheSource = w.source;
      const sp = storagePaths.diskSpace(dir); if (sp) { out.free = sp.free; out.total = sp.total; out.low = sp.low; out.drive = sp.root; }
    } catch (_) {}
    for (const k of Object.keys(PROJECT_SUBDIRS)) out[k] = path.join(dir, PROJECT_SUBDIRS[k]);
    if (create) {
      try {
        for (const k of Object.keys(PROJECT_SUBDIRS)) fs.mkdirSync(out[k], { recursive: true });
        const pj = path.join(dir, 'project.json');
        if (!fs.existsSync(pj)) fs.writeFileSync(pj, JSON.stringify({ app: 'BIM Twin', project: project && project.id || null, name: pname, created: new Date().toISOString() }, null, 2));
      } catch (e) { out.ok = false; out.message = String((e && e.message) || e); }
    }
    return out;
  }
  ipcMain.handle('bim:projectFolder', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const action = a && typeof a.action === 'string' ? a.action : 'get';
      if (action === 'choose') {
        // ревизия 38: выбирается место ДЛЯ ЭТОГО проекта (любой диск); прежние файлы не переносятся и не удаляются
        const owner = BrowserWindow.fromWebContents(sender);
        const pid = activeProjectIdFast(); let pname = 'Проект';
        try { const l = store.listProjects(); const p = l.find(x => x.id === pid); if (p && p.name) pname = p.name; } catch (_) {}
        const opts = { title: 'Где хранить проект «' + pname + '» (облака, кэш, отчёты)', properties: ['openDirectory', 'createDirectory'] };
        const r = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
        if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
        if (pid) assignProjectDir(pid, r.filePaths[0], pname);
        else if (store && store.updateSettings) store.updateSettings({ projectsRoot: r.filePaths[0] });
      }
      const info = projectFolderInfo(action !== 'peek');
      if (!info) return { ok: false, message: 'папка документов недоступна' };
      if (action === 'open' && info.ok) { const err = await shell.openPath(info.path); if (err) return Object.assign(info, { ok: false, message: err }); }
      return info;
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // ---- Ревизия 38: выбор диска/папки для проекта ----
  const pickedParents = new Set();   // папки, выбранные пользователем в диалоге этого сеанса (renderer не может подставить любой путь)
  function suggestedProjectParent() {
    const s = storageCtx().settings || {};
    let docs = null; try { docs = app.getPath('documents'); } catch (_) {}
    const drives = storagePaths.listDrives({ home: osNative.homedir() });
    const sug = storagePaths.suggestParent({ drives, lastParent: s.lastProjectParent, documents: docs });
    return { path: sug.path, why: sug.why, drives };
  }
  function allowedProjectParent(p) {
    if (!storagePaths.isAbsDir(p)) return null;
    const r = path.resolve(p);
    if (pickedParents.has(r)) return r;
    const sug = suggestedProjectParent();
    return sug.path && path.resolve(sug.path) === r ? r : null;
  }
  // папка проекта = <выбранное место>/<название>; если выбрали уже папку с таким названием — она сама
  function assignProjectDir(projectId, parent, name) {
    const par = path.resolve(parent), nm = storagePaths.safeName(name);
    let dir = path.basename(par).toLowerCase() === nm.toLowerCase() ? par : path.join(par, nm);
    // чужой проект в той же папке — не смешиваем кэши: «Название (2)»
    for (let i = 2; i < 100; i++) {
      let other = null; try { other = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')).project; } catch (_) {}
      if (!other || other === projectId) break;
      dir = path.join(par, nm + ' (' + i + ')');
    }
    fs.mkdirSync(dir, { recursive: true });
    const s = (store.getSettings && store.getSettings()) || {};
    const m = Object.assign({}, s.projectDirs && typeof s.projectDirs === 'object' ? s.projectDirs : {});
    m[projectId] = dir;
    store.updateSettings({ projectDirs: m, lastProjectParent: path.dirname(dir) });
    try {
      const pj = path.join(dir, 'project.json');
      if (!fs.existsSync(pj)) fs.writeFileSync(pj, JSON.stringify({ app: 'BIM Twin', project: projectId, name: nm, created: new Date().toISOString() }, null, 2));
      for (const k of Object.keys(PROJECT_SUBDIRS)) fs.mkdirSync(path.join(dir, PROJECT_SUBDIRS[k]), { recursive: true });
    } catch (_) {}
    return dir;
  }
  function storageInfo(projectId) {
    const ctx = storageCtx(projectId), w = storagePaths.workRoot(ctx), sug = suggestedProjectParent();
    const sp = p => { const x = p ? storagePaths.diskSpace(p) : null; return x ? { free: x.free, total: x.total, low: x.low, drive: x.root } : null; };
    let userData = null; try { userData = app.getPath('userData'); } catch (_) {}
    return {
      ok: true, projectId: ctx.projectId || null, projectDir: w.projectDir, cache: w.root, cacheSource: w.source, cacheSpace: sp(w.root),
      userData, userDataSpace: sp(userData), suggest: sug.path, suggestWhy: sug.why, suggestSpace: sp(sug.path),
      drives: sug.drives.map(d => ({ path: d.path, free: d.free, total: d.total, low: d.low, system: !!d.system })), lowFree: storagePaths.LOW_FREE
    };
  }
  // Ревизия 68: снимок окна в файл (для отчётов и инструкций) — в папку проекта или на рабочий стол
  ipcMain.handle('bim:captureScreenshot', async (event) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const win = BrowserWindow.fromWebContents(sender);
      if (!win) return { ok: false, message: 'окно не найдено' };
      const image = await win.webContents.capturePage();
      if (!image || image.isEmpty()) return { ok: false, message: 'не удалось снять окно' };
      let pid = null;
      try {
        const st = store && store.getState ? store.getState() : null;
        pid = st && st.projectId ? vId(st.projectId) : null;
      } catch (_) {}
      let dir = null;
      try { const w = storagePaths.workRoot(storageCtx(pid)); dir = w.projectDir || w.root; } catch (_) {}
      if (!dir) { try { dir = app.getPath('desktop'); } catch (_) { dir = process.cwd(); } }
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const name = 'BIM-Twin-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.png';
      const file = path.join(dir, name);
      fs.writeFileSync(file, image.toPNG());
      try { shell.showItemInFolder(file); } catch (_) {}
      return { ok: true, path: file, name };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:projectStorage', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      a = a && typeof a === 'object' ? a : {};
      const action = typeof a.action === 'string' ? a.action : 'info';
      const pid = a.projectId == null ? null : vId(a.projectId);
      if (action === 'info') return storageInfo(pid);
      if (action === 'space') {
        const p = allowedProjectParent(a.path); if (!p) return { ok: false, message: 'папка не выбрана в диалоге' };
        const x = storagePaths.diskSpace(p); return { ok: true, path: p, space: x ? { free: x.free, total: x.total, low: x.low, drive: x.root } : null };
      }
      if (action === 'pick' || action === 'choose') {
        const owner = BrowserWindow.fromWebContents(sender);
        const cur = typeof a.path === 'string' && storagePaths.isAbsDir(a.path) ? a.path : (suggestedProjectParent().path || undefined);
        const opts = { title: a.title && typeof a.title === 'string' ? a.title.slice(0, 200) : 'Где хранить проект (облака, LAS, кэш, отчёты)', defaultPath: cur, properties: ['openDirectory', 'createDirectory'] };
        const r = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
        if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
        const picked = path.resolve(r.filePaths[0]); pickedParents.add(picked);
        if (action === 'choose' && pid) {
          let name = 'Проект'; try { const p = store.listProjects().find(x => x.id === pid); if (!p) return { ok: false, message: 'проект не найден' }; name = p.name || name; } catch (_) {}
          const dir = assignProjectDir(pid, picked, name);
          return Object.assign(storageInfo(pid), { path: dir });
        }
        const x = storagePaths.diskSpace(picked);
        return { ok: true, path: picked, space: x ? { free: x.free, total: x.total, low: x.low, drive: x.root } : null };
      }
      if (action === 'open') {
        const w = storagePaths.workRoot(storageCtx(pid)), dir = w.projectDir || w.root;
        try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
        const err = await shell.openPath(dir); return err ? { ok: false, message: err } : { ok: true, path: dir };
      }
      return { ok: false, message: 'неизвестное действие' };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // Работа с исходным файлом на месте: после подтверждения окно получает право перезаписывать открытый файл (без копии в папке проекта)
  ipcMain.handle('bim:grantWorkInPlace', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const abs = resolveAuthorizedFile(event, String((a && a.path) || ''), new Set(['.ply', '.las', '.xyz', '.pts', '.pcd', '.csv']));
      if (!abs) return { ok: false, message: 'файл не открыт в этом окне или формат не перезаписывается (PLY, LAS, XYZ, PTS, PCD, CSV)' };
      const owner = BrowserWindow.fromWebContents(sender);
      const keep = cloudBackupKeep();
      const mb = { type: 'question', buttons: ['Работать с файлом на месте', 'Отмена'], defaultId: 0, cancelId: 1, title: 'Работа с файлом на месте',
        message: 'Сохранять правки облака прямо в «' + path.basename(abs) + '»?',
        detail: 'Файл не копируется — место на диске не расходуется. ' + (keep > 0 ? 'Перед каждой перезаписью предыдущая версия сохраняется (' + (keep === 1 ? 'одна последняя' : 'до ' + keep + ' последних') + ', настройка «Резервные копии облака»).' : 'Резервные копии отключены: перезапись нельзя будет откатить.') };
      const r = owner ? await dialog.showMessageBox(owner, mb) : await dialog.showMessageBox(mb);
      if (r.response !== 0) return { ok: false, canceled: true };
      const g = grantExistingOutput(event, abs);
      return g ? { ok: true, path: abs } : { ok: false, message: 'право на запись не выдано' };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // Резервные копии перезаписанных облаков (userData/cloud-history): сколько места занимают и очистка
  function cloudHistoryRoot() { return workDir('cloud-history'); }
  function cloudHistoryUsage() {
    let bytes = 0, files = 0;
    try {
      for (const d of fs.readdirSync(cloudHistoryRoot(), { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const dir = path.join(cloudHistoryRoot(), d.name);
        for (const n of fs.readdirSync(dir)) { if (!/^rev-.*\.bak$/i.test(n)) continue; try { bytes += fs.statSync(path.join(dir, n)).size; files++; } catch (_) {} }
      }
    } catch (_) {}
    return { bytes, files };
  }
  ipcMain.handle('bim:cloudBackups', async (event, a) => {
    try {
      const sender = ipcSender(event); if (!sender) return { ok: false, message: 'нет доступа' };
      const action = a && typeof a.action === 'string' ? a.action : 'usage';
      if (action === 'set') {
        const policy = ['none', 'one', 'several'].includes(a.policy) ? a.policy : 'several';
        if (store && store.updateSettings) store.updateSettings({ cloudBackups: policy });
      }
      if (action === 'clear') {
        const owner = BrowserWindow.fromWebContents(sender), u = cloudHistoryUsage();
        const mb = { type: 'warning', buttons: ['Удалить копии', 'Отмена'], defaultId: 1, cancelId: 1, title: 'Резервные копии облаков',
          message: 'Удалить резервные копии перезаписанных облаков (' + u.files + ' шт., ' + (u.bytes / 1073741824).toFixed(2) + ' ГБ)?', detail: 'Сами облака не удаляются; откатить прежние перезаписи будет нельзя.' };
        const r = owner ? await dialog.showMessageBox(owner, mb) : await dialog.showMessageBox(mb);
        if (r.response !== 0) return Object.assign({ ok: false, canceled: true, policy: cloudBackupPolicy() }, u);
        try {
          for (const d of fs.readdirSync(cloudHistoryRoot(), { withFileTypes: true })) {
            if (!d.isDirectory()) continue;
            const dir = path.join(cloudHistoryRoot(), d.name);
            for (const n of fs.readdirSync(dir)) if (/^rev-.*\.bak$/i.test(n)) try { fs.unlinkSync(path.join(dir, n)); } catch (_) {}
          }
        } catch (_) {}
      }
      return Object.assign({ ok: true, policy: cloudBackupPolicy(), keep: cloudBackupKeep(), dir: cloudHistoryRoot() }, cloudHistoryUsage());
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:readCloudChunk', (event, req) => {
    try {
      const sender = ipcSender(event);
      if (!sender) return { ok: false, message: 'нет доступа' };
      return pendingClouds.read(sender.id, req);
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:releaseCloud', (event, req) => {
    try {
      const sender = ipcSender(event);
      if (!sender) return false;
      return pendingClouds.release(sender.id, req && req.token);
    } catch (_) { return false; }
  });
  // In-app document reader: returns file bytes (images/pdf/svg) and/or extracted text/table for preview.
  // Covers the widest set of formats used in construction/BIM; binary CAD (dwg/rvt) fall back to external open.
  ipcMain.handle('bim:readDocument', async (_e, docId) => {
    try {
      const data = store.getData();
      let doc = null;
      for (const r of (data.rooms || [])) { const d = (r.documents || []).find(x => x.id === docId); if (d) { doc = d; break; } }
      if (!doc) return { ok: false, error: 'not_found' };
      if (!doc.file) return { ok: false, error: 'no_file', name: doc.name };
      const abs = safeReadPath(doc.file);
      if (!abs) return { ok: false, error: 'path_not_authorized', name: doc.name };
      const buf = fs.readFileSync(abs);
      const ext = (String(doc.name || doc.file).split('.').pop() || '').toLowerCase();
      const IMG = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'ico', 'avif'];
      const isSvg = ext === 'svg';
      const isImage = IMG.includes(ext);
      const isPdf = ext === 'pdf';
      const mimeMap = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml', pdf: 'application/pdf' };
      const mime = doc.mime || mimeMap[ext] || 'application/octet-stream';
      const res = { ok: true, id: doc.id, name: doc.name, file: doc.file, ext, mime, size: buf.length, isImage: isImage || isSvg, isPdf, isSvg };
      if (isImage || isSvg || isPdf) res.base64 = buf.toString('base64');
      if (ext === 'docx' || ext === 'dwg') res.base64 = buf.toString('base64');
      if (isPdf) {
        // Текст PDF извлекаем в worker-потоке с бюджетом времени, чтобы большие
        // чертежи открывались сразу и не подвешивали окно (base64 уже готов для просмотра).
        res.kind = 'pdf';
        try {
          const wres = await Promise.race([
            runDocWorker(abs, doc.name || doc.file, {}),
            new Promise(r => setTimeout(() => r({ ok: false, timeout: true }), 12000)),
          ]);
          if (wres && wres.ok && wres.ext) { res.text = wres.ext.text || ''; res.textOk = !!res.text; res.textTruncated = !!wres.ext.truncated; }
          else { res.text = ''; res.textOk = false; if (wres && wres.timeout) res.textTruncated = true; }
        } catch (e) { res.text = ''; res.parseError = String((e && e.message) || e); }
        return res;
      }
      if (!isImage && !isSvg) {
        let text = '';
        try {
          if (ext === 'docx') {
            const z = parsers.readZipEntries(buf);
            const xml = z['word/document.xml'] ? z['word/document.xml'].toString('utf8') : '';
            text = parsers.decodeXmlEntities(xml.replace(/<\/w:p>/g, '\n').replace(/<w:tab\/>/g, '\t').replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim();
            res.kind = 'docx'; res.textOk = !!text;
          } else {
            const exr = parsers.extractText(buf, doc.name || doc.file);
            res.kind = exr && exr.kind; res.textOk = !!(exr && exr.ok);
            if (exr && exr.sheets) res.sheets = exr.sheets;
            text = (exr && exr.text) || '';
          }
        } catch (e) { res.parseError = String((e && e.message) || e); }
        if (!text && !isPdf && !(res.sheets && res.sheets.length)) {
          const sample = buf.slice(0, 8192);
          let bad = 0;
          for (let i = 0; i < sample.length; i++) { const b = sample[i]; if (b === 0) { bad = 1e9; break; } if (b < 9 || (b > 13 && b < 32)) bad++; }
          if (sample.length && bad / sample.length < 0.1) { text = buf.toString('utf8'); res.kind = res.kind || 'text'; res.textOk = true; }
          else { res.binary = true; }
        }
        res.text = text;
      }
      return res;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // OCR по запросу: распознаёт текст из отсканированного PDF или изображения.
  ipcMain.handle('bim:ocrDocument', async (_e, docId) => {
    try {
      const data = store.getData();
      let doc = null;
      for (const r of (data.rooms || [])) { const d = (r.documents || []).find(x => x.id === docId); if (d) { doc = d; break; } }
      if (!doc) return { ok: false, reason: 'not_found' };
      if (!doc.file) return { ok: false, reason: 'no_file', name: doc.name };
      const abs = safeReadPath(doc.file);
      if (!abs) return { ok: false, reason: 'path_not_authorized', name: doc.name };
      const settings = readSettings();
      const ocrOpts = { cmd: settings.ocrCmd, lang: settings.ocrLang };
      const ext = (String(doc.name || doc.file).split('.').pop() || '').toLowerCase();
      if (ext === 'pdf') return await ocrmod.ocrPdf(abs, ocrOpts);
      const IMG = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'ico', 'avif'];
      if (IMG.includes(ext)) return await ocrmod.ocr(abs, ocrOpts);
      return { ok: false, reason: 'unsupported', ext };
    } catch (e) { return { ok: false, reason: 'error', error: String((e && e.message) || e) }; }
  });

  // Статус OCR: есть ли Tesseract и растеризатор PDF (Poppler/Ghostscript).
  ipcMain.handle('bim:ocrStatus', () => {
    try {
      const settings = readSettings();
      if (ocrmod.resetOcrCache) ocrmod.resetOcrCache(); // Ре-скан путей (после установки без перезапуска)
      return { ok: true, tesseract: ocrmod.ocrAvailable(settings.ocrCmd), rasterizer: ocrmod.rasterizerAvailable(), lang: settings.ocrLang || 'rus+ukr+eng', platform: process.platform };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // Запуск установщика OCR (Tesseract + Poppler/Ghostscript) в окне терминала.
  ipcMain.handle('bim:installOcr', async () => {
    try {
      const cp = require('child_process');
      const os = require('os');
      const isWin = process.platform === 'win32';
      const isMac = process.platform === 'darwin';
      const scriptName = isWin ? 'install-ocr.ps1' : 'install-ocr.sh';
      let src = '';
      try { src = fs.readFileSync(path.join(__dirname, 'scripts', scriptName), 'utf8'); }
      catch (e) { return { ok: false, message: 'Скрипт установки не найден в сборке' }; }
      const tmp = path.join(os.tmpdir(), 'bimtwin-' + scriptName);
      fs.writeFileSync(tmp, src, 'utf8');
      if (!isWin) { try { fs.chmodSync(tmp, 0o755); } catch (e) {} }
      if (isWin) {
        const inner = "Start-Process powershell -Verb RunAs -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-File','\"" + tmp + "\"'";
        cp.spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', inner], { detached: true, stdio: 'ignore' }).unref();
        return { ok: true, message: 'Открыто окно установки (подтвердите запрос прав администратора)', path: tmp };
      }
      if (isMac) {
        cp.spawn('open', ['-a', 'Terminal', tmp], { detached: true, stdio: 'ignore' }).unref();
        return { ok: true, message: 'Открыт Terminal с установщиком OCR', path: tmp };
      }
      const terms = [['x-terminal-emulator', ['-e', 'bash', tmp]], ['gnome-terminal', ['--', 'bash', tmp]], ['konsole', ['-e', 'bash', tmp]], ['xterm', ['-e', 'bash ' + tmp]]];
      for (const [bin, args] of terms) {
        try { cp.spawn(bin, args, { detached: true, stdio: 'ignore' }).unref(); return { ok: true, message: 'Открыт терминал с установщиком OCR', path: tmp }; } catch (e) {}
      }
      try { shell.openPath(tmp); } catch (e) {}
      return { ok: true, message: 'Скрипт сохранён: ' + tmp + ' — запустите его вручную (sudo bash ' + tmp + ')', path: tmp };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });

  ipcMain.handle('bim:installPyDeps', async () => {
    try {
      const cp = require('child_process');
      const os = require('os');
      const isWin = process.platform === 'win32';
      const isMac = process.platform === 'darwin';
      const scriptName = isWin ? 'install-pydeps.ps1' : 'install-pydeps.sh';
      let src = '';
      try { src = fs.readFileSync(path.join(__dirname, 'scripts', scriptName), 'utf8'); }
      catch (e) { return { ok: false, message: 'Скрипт установки не найден в сборке' }; }
      const tmp = path.join(os.tmpdir(), 'bimtwin-' + scriptName);
      fs.writeFileSync(tmp, src, 'utf8');
      if (!isWin) { try { fs.chmodSync(tmp, 0o755); } catch (e) {} }
      if (isWin) {
        // v1031: ставим ИЗОЛИРОВАННЫЙ Python 3.12 (embeddable) + Open3D через setup-python.ps1.
        // НЕ используем системный Python: у пользователя может быть 3.13/3.14, под который Open3D нет.
        let ps1 = '';
        const cand = [
          path.join(process.resourcesPath || '', 'setup-python.ps1'),
          path.join(__dirname, 'scripts', 'setup-python.ps1'),
          path.join(__dirname, 'resources', 'setup-python.ps1'),
        ];
        for (const c of cand) { try { if (c && fs.existsSync(c)) { ps1 = c; break; } } catch (e) {} }
        if (!ps1) { return { ok: false, message: 'Не найден setup-python.ps1 в сборке' }; }
        // офлайн-колёса (если положены рядом): resources/wheels или scripts/wheels
        let wheels = '';
        const wcand = [
          path.join(process.resourcesPath || '', 'wheels'),
          path.join(path.dirname(ps1), 'wheels'),
        ];
        for (const w of wcand) { try { if (w && fs.existsSync(w)) { wheels = w; break; } } catch (e) {} }
        const psArg = wheels ? ('-File "' + ps1 + '" -Wheels "' + wheels + '"') : ('-File "' + ps1 + '"');
        const bat = [
          '@echo off',
          'chcp 65001 >nul',
          'title BIM Twin - автонастройка Python-движка (Open3D)',
          'echo ============================================================',
          'echo   Автонастройка Python-движка очистки',
          'echo   Изолированный Python 3.12 + Open3D. Без прав администратора.',
          'echo   Системный Python НЕ трогается.',
          'echo ============================================================',
          'echo.',
          'powershell -NoProfile -ExecutionPolicy Bypass ' + psArg,
          'set "RC=%ERRORLEVEL%"',
          'echo.',
          'if "%RC%"=="0" (echo [OK] Open3D установлен. Перезапустите BIM Twin.) else if "%RC%"=="2" (echo [OK] NumPy-режим установлен. Open3D не собрался, но чистка работает.) else (echo [ОШИБКА] Установка не удалась. Проверьте интернет-соединение.)',
          'echo.',
          'pause'
        ].join('\r\n');
        const batTmp = path.join(os.tmpdir(), 'bimtwin-setup-python.bat');
        try { fs.writeFileSync(batTmp, '\ufeff' + bat, 'utf8'); } catch (e) { return { ok: false, message: 'Не удалось создать установщик: ' + String((e && e.message) || e) }; }
        let opened = false;
        try { const r = await shell.openPath(batTmp); opened = !r; } catch (e) {}
        if (!opened) { try { cp.spawn('cmd.exe', ['/c', batTmp], { detached: true, stdio: 'ignore' }).unref(); opened = true; } catch (e) {} }
        return { ok: true, message: 'Открыто окно автоустановки: изолированный Python 3.12 + Open3D (без прав администратора).', path: batTmp };
      }
      if (isMac) {
        cp.spawn('open', ['-a', 'Terminal', tmp], { detached: true, stdio: 'ignore' }).unref();
        return { ok: true, message: 'Открыт Terminal с установщиком Open3D/SciPy', path: tmp };
      }
      const terms = [['x-terminal-emulator', ['-e', 'bash', tmp]], ['gnome-terminal', ['--', 'bash', tmp]], ['konsole', ['-e', 'bash', tmp]], ['xterm', ['-e', 'bash ' + tmp]]];
      for (const [bin, args] of terms) {
        try { cp.spawn(bin, args, { detached: true, stdio: 'ignore' }).unref(); return { ok: true, message: 'Открыт терминал с установщиком Open3D/SciPy', path: tmp }; } catch (e) {}
      }
      try { shell.openPath(tmp); } catch (e) {}
      return { ok: true, message: 'Скрипт сохранён: ' + tmp + ' — запустите вручную: bash ' + tmp, path: tmp };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });

  // Convert a binary DWG to DXF text via an external converter (LibreOffice or ODA File Converter), if installed.
  ipcMain.handle('bim:convertDwg', async (_e, docId) => {
    try {
      const cp = require('child_process');
      const os = require('os');
      const data = store.getData(); let doc = null;
      for (const r of (data.rooms || [])) { const dd = (r.documents || []).find(x => x.id === docId); if (dd) { doc = dd; break; } }
      if (!doc || !doc.file) return { ok: false, error: 'no_file' };
      const abs = safeReadPath(doc.file);
      if (!abs) return { ok: false, error: 'missing' };
      // 1) Preferred: parse in-process with libredwg-web (GNU LibreDWG -> WASM).
      //    Fully offline, no external CAD tools, works from node_modules directly.
      try {
        const dxf = await dwgToDxfNode(fs.readFileSync(abs));
        if (dxf && String(dxf).trim()) return { ok: true, dxf, via: 'libredwg' };
      } catch (e) { console.log('[dwg] libredwg parse failed, trying external converter:', (e && e.message) || e); }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bim-dwg-'));
      const base = path.basename(abs).replace(/\.[^.]+$/, '');
      const outDxf = path.join(tmp, base + '.dxf');
      const soffice = process.platform === 'win32'
        ? ['soffice', 'C:/Program Files/LibreOffice/program/soffice.exe', 'C:/Program Files (x86)/LibreOffice/program/soffice.exe']
        : process.platform === 'darwin'
          ? ['soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice']
          : ['soffice', 'libreoffice', '/usr/bin/soffice'];
      for (const bin of soffice) {
        try {
          cp.execFileSync(bin, ['--headless', '--convert-to', 'dxf', '--outdir', tmp, abs], { timeout: 90000, stdio: 'ignore' });
          if (fs.existsSync(outDxf)) return { ok: true, dxf: fs.readFileSync(outDxf, 'utf8'), via: 'LibreOffice' };
        } catch (e) { /* try next */ }
      }
      const oda = process.platform === 'win32'
        ? ['ODAFileConverter', 'C:/Program Files/ODA/ODAFileConverter/ODAFileConverter.exe']
        : ['ODAFileConverter', '/usr/bin/ODAFileConverter'];
      const inDir = path.join(tmp, 'in'); try { fs.mkdirSync(inDir, { recursive: true }); fs.copyFileSync(abs, path.join(inDir, path.basename(abs))); } catch (e) {}
      for (const bin of oda) {
        try {
          cp.execFileSync(bin, [inDir, tmp, 'ACAD2018', 'DXF', '0', '1'], { timeout: 90000, stdio: 'ignore' });
          if (fs.existsSync(outDxf)) return { ok: true, dxf: fs.readFileSync(outDxf, 'utf8'), via: 'ODA' };
        } catch (e) { /* try next */ }
      }
      return { ok: false, error: 'no_converter' };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // Persist edited document bytes (e.g. a Word .docx saved from the in-app editor) back to its file.
  ipcMain.handle('bim:saveDocument', (_e, docId, base64) => {
    try {
      const data = store.getData(); let doc = null;
      for (const r of (data.rooms || [])) { const dd = (r.documents || []).find(x => x.id === docId); if (dd) { doc = dd; break; } }
      if (!doc || !doc.file) return { ok: false, error: 'no_file' };
      const abs = safeReadPath(doc.file);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const bytes = decodeBase64Strict(base64, MAX_DOCUMENT_WRITE_BYTES);
      atomicWriteFileSync(abs, bytes, { mode: 0o600 });
      return { ok: true, bytes: bytes.length, sha256: sha256Buffer(bytes) };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:openFile', (_e, p) => {
    const abs = safeReadPath(p);
    if (!abs) return 'blocked';
    return shell.openPath(abs);
  });
  // Save a copy of a document to a user-chosen location
  ipcMain.handle('bim:saveCopy', async (_e, docId) => {
    try {
      const data = store.getData(); let doc = null;
      for (const r of (data.rooms || [])) { const d = (r.documents || []).find(x => x.id === docId); if (d) { doc = d; break; } }
      if (!doc || !doc.file) return { ok: false, error: 'no_file' };
      const abs = safeReadPath(doc.file);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const res = await dialog.showSaveDialog({ title: 'Сохранить копию документа', defaultPath: doc.name || path.basename(abs) });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      fs.copyFileSync(abs, res.filePath);
      return { ok: true, path: res.filePath };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:getModelPath', (_e, roomId) => {
    const candidate = store.getModelPath(roomId);
    return candidate ? safeReadPath(candidate) : null;
  });

  // Phase 4: сохранение отредактированного облака точек в PLY
  ipcMain.handle('bim:saveCloud', async (event, a) => {
    try {
      a = a || {};
      const hasBinary = a.binary != null;
      const text = typeof a.text === 'string' ? a.text : '';
      if (!hasBinary && !text) return { ok: false, error: 'empty' };
      const res = await dialog.showSaveDialog({ title: 'Сохранить облако точек', defaultPath: a.name || 'pointcloud-edited.ply', filters: [{ name: 'PLY', extensions: ['ply'] }] });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      const buf = hasBinary ? payloadBuffer(a.binary) : Buffer.from(text, 'utf8');
      const saved = await saveCloudOutput(res.filePath, buf, { operation: 'cloud.export', format: 'ply' });
      grantExistingOutput(event, saved.path);
      return { ok: true, path: saved.path, sha256: saved.sha256, bytes: saved.bytes, backupPath: saved.backupPath };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // v1156 — экспорт в произвольный формат с корректным расширением/фильтром (диалог).
  ipcMain.handle('bim:exportFile', async (event, a) => {
    try {
      a = a || {};
      const hasBinary = a.binary != null;
      const text = typeof a.text === 'string' ? a.text : '';
      if (!hasBinary && !text) return { ok: false, error: 'empty' };
      const ext = String(a.ext || '').replace(/^\./, '') || 'bin';
      const filters = [{ name: a.filterName || (ext.toUpperCase() + ' \u0444\u0430\u0439\u043b'), extensions: [ext] }, { name: '\u0412\u0441\u0435 \u0444\u0430\u0439\u043b\u044b', extensions: ['*'] }];
      const res = await dialog.showSaveDialog({ title: a.title || '\u042d\u043a\u0441\u043f\u043e\u0440\u0442', defaultPath: a.name || ('export.' + ext), filters });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      const buf = hasBinary ? payloadBuffer(a.binary) : Buffer.from(text, 'utf8');
      const saved = await saveCloudOutput(res.filePath, buf, { operation: 'project.export', format: ext });
      grantExistingOutput(event, saved.path);
      return { ok: true, path: saved.path, sha256: saved.sha256, bytes: saved.bytes, backupPath: saved.backupPath };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // v1156 — тихое сохранение в уже известный путь (без диалога), атомарная замена.
  ipcMain.handle('bim:saveCloudToPath', async (event, a) => {
    try {
      a = a || {};
      if (!a.path) return { ok: false, error: 'no-path' };
      const hasBinary = a.binary != null;
      const text = typeof a.text === 'string' ? a.text : '';
      if (!hasBinary && !text) return { ok: false, error: 'empty' };
      const target = resolveAuthorizedOutput(event, String(a.path));
      if (!target) return { ok: false, error: 'path_not_authorized' };
      const buf = hasBinary ? payloadBuffer(a.binary) : Buffer.from(text, 'utf8');
      const saved = await saveCloudOutput(target, buf, { operation: 'cloud.working-copy.save', format: path.extname(target).slice(1).toLowerCase() });
      grantExistingOutput(event, saved.path);
      return { ok: true, path: saved.path, sha256: saved.sha256, bytes: saved.bytes, inputHash: saved.inputHash, backupPath: saved.backupPath, savedAt: Date.now() };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('bim:autosaveCloud', async (event, a) => {
    try {
      a = vArgs(a || {});
      if (!autosaveStore) return { ok: false, error: 'autosave_store_unavailable' };
      const autosaveTarget = currentAutosave();
      const sourcePath = a.sourcePath
        ? resolveAuthorizedFile(event, String(a.sourcePath), CLOUD_EXT_ALLOW)
        : null;
      return await autosaveTarget.save(Object.assign({}, a, {
        projectId: a.projectId ? vId(a.projectId) : (store && store.getData().project.id),
        binary: a.binary,
        sourcePath: sourcePath || ''
      }));
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // ревизия 38: черновики облаков — в «Кэш BIM Twin» папки проекта (если задана), иначе в userData
  const autosaveStores = new Map();
  function currentAutosave() {
    if (!autosaveStore || !autosaveOptions) return autosaveStore;
    let root;
    try { const w = storageCtx(); if (storagePaths.workRoot(w).source === 'userData') return autosaveStore; root = storagePaths.workDir('autosave-clouds', w); }
    catch (_) { return autosaveStore; }
    if (!autosaveStores.has(root)) { try { autosaveStores.set(root, new CloudAutosaveStore(Object.assign({}, autosaveOptions, { root }))); } catch (_) { return autosaveStore; } }
    return autosaveStores.get(root);
  }
  ipcMain.handle('bim:autosaveLoad', async (_e, a) => {
    try {
      a = vArgs(a || {});
      if (!autosaveStore) return { ok: false, error: 'autosave_store_unavailable' };
      const cur = currentAutosave(), r = await cur.load(a);
      // черновик, сохранённый до выбора папки проекта, остаётся в userData — берём его оттуда
      if (cur !== autosaveStore && r && r.ok && r.exists === false && !r.acknowledged) { const old = await autosaveStore.load(a); if (old && old.ok && old.exists !== false) return old; }
      return r;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:autosaveClear', async (_e, a) => {
    try {
      a = vArgs(a || {});
      if (!autosaveStore) return { ok: false, error: 'autosave_store_unavailable' };
      const cur = currentAutosave(), r = await cur.clear(a);
      if (cur !== autosaveStore) { try { await autosaveStore.clear(a); } catch (_) {} }
      return r;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // ---------- Конвертация облака (LAS/LAZ/E57/PCD/XYZ) → PLY для 3D-экскурсии ----------
  // Парсим файл в main-процессе (Node, без GPU) и потоково пишем бинарный PLY на диск
  // чанками — не держим весь PLY в памяти, поэтому не вылетает на больших облаках.
  function writePlyBinaryToDisk(filePath, pos, col, hasColor, opts) {
    return writePlyBinaryToDiskImpl(filePath, pos, col, hasColor, opts);
  }

  ipcMain.handle('bim:convertCloudToPly', async (event, a) => {
    try {
      a = a || {};
      let requested = String(a.path || '');
      let abs = null;
      if (!requested) {
        const pick = await dialog.showOpenDialog({ title: 'Выберите облако (LAS/LAZ/E57/PTX/PCD/XYZ) для конвертации в PLY', properties: ['openFile'], filters: [{ name: 'Облака точек', extensions: ['las', 'laz', 'e57', 'ptx', 'pcd', 'xyz', 'pts', 'xyzrgb'] }] });
        if (pick.canceled || !pick.filePaths || !pick.filePaths[0]) return { ok: false, canceled: true };
        requested = pick.filePaths[0];
        const sender = ipcSender(event);
        if (!sender) return { ok: false, error: 'invalid_sender' };
        abs = fileGrants.grantExistingFile(sender.id, requested, { read: true, write: false });
      }
      if (!abs) abs = resolveAuthorizedFile(event, requested, CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const s = readSettings();
      const maxPoints = Number(a.maxPoints) > 0 ? Number(a.maxPoints) : APP_CFG.DEFAULT_MAX_POINTS;
      const pr = await cloud.parseCloudFileAsync(abs, { maxPoints });
      if (!pr || !pr.ok) return { ok: false, error: (pr && pr.message) || 'parse_failed' };
      if (pr.kind && pr.kind !== 'points') return { ok: false, error: 'not_points' };
      const base = path.basename(abs).replace(/\.[^.]+$/, '');
      const def = path.join(path.dirname(abs), base + '.ply');
      const out = await dialog.showSaveDialog({ title: 'Сохранить PLY', defaultPath: def, filters: [{ name: 'PLY', extensions: ['ply'] }] });
      if (out.canceled || !out.filePath) return { ok: false, canceled: true };
      const hasColor = !!(pr.meta && pr.meta.colored) && !!(pr.col && pr.col.length);
      const n = writePlyBinaryToDisk(out.filePath, pr.pos, pr.col, hasColor, {
        intensity: pr.intensity || null, classification: pr.classification || null
      });
      grantExistingOutput(event, out.filePath);
      return { ok: true, path: out.filePath, count: n, colored: hasColor,
        hasIntensity: !!pr.intensity, hasClassification: !!pr.classification, total: (pr.meta && pr.meta.total) || n };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // ---------- Импорт реальных станций сканера (E57) для «Экскурсии» ----------
  async function readE57Stations(p) {
    let fd = null;
    try {
      const ext = path.extname(p || '').toLowerCase();
      if (ext !== '.e57') return { ok: false, error: 'not e57' };
      if (!fs.existsSync(p)) return { ok: false, error: 'not found' };
      const st = fs.statSync(p);
      fd = fs.openSync(p, 'r');
      const head = Buffer.alloc(48);
      fs.readSync(fd, head, 0, 48, 0);
      const h = e57.parseFileHeader(head);
      if (!h) return { ok: false, error: 'bad e57 header' };
      const pageSize = h.pageSize;
      const CAP = 64 * 1024 * 1024;
      const logical = Math.min(h.xmlLogicalLength || 0, CAP);
      if (!logical) return { ok: false, error: 'no xml' };
      const physBase = Math.floor(h.xmlPhysicalOffset / pageSize) * pageSize;
      const pagesNeeded = Math.ceil(logical / (pageSize - 4)) + 2;
      let physLen = pagesNeeded * pageSize;
      if (physBase + physLen > st.size) physLen = st.size - physBase;
      if (physLen <= 0) return { ok: false, error: 'bad xml region' };
      const buf = Buffer.alloc(physLen);
      fs.readSync(fd, buf, 0, physLen, physBase);
      const xml = e57.stripCrcPages(buf, physBase, h.xmlPhysicalOffset, logical, pageSize);
      const parsed = e57.parseE57Header(xml);
      return { ok: true, stations: parsed.stations, images: parsed.images, version: h.major + '.' + h.minor };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    finally { if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} } }
  }

  ipcMain.handle('bim:parseScanStations', async (event, p) => {
    if (typeof p !== 'string' || !p) return { ok: false, error: 'bad path' };
    const abs = resolveAuthorizedFile(event, p, new Set(['.e57']));
    if (!abs) return { ok: false, error: 'path_not_authorized' };
    return await readE57Stations(abs);
  });

  ipcMain.handle('bim:importStations', async (event) => {
    try {
      const res = await dialog.showOpenDialog({ title: 'Импорт станций сканера', properties: ['openFile'], filters: [{ name: 'Станции (E57/JSON)', extensions: ['e57', 'json'] }] });
      if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, canceled: true };
      const sender = ipcSender(event);
      if (!sender) return { ok: false, error: 'invalid_sender' };
      const p = fileGrants.grantExistingFile(sender.id, res.filePaths[0], { read: true, write: false });
      const ext = path.extname(p).toLowerCase();
      if (ext === '.json') {
        const text = fs.readFileSync(p, 'utf8');
        let arr; try { arr = JSON.parse(text); } catch (_) { return { ok: false, error: 'bad json' }; }
        const stations = Array.isArray(arr) ? arr : (arr && Array.isArray(arr.stations) ? arr.stations : []);
        return { ok: true, kind: 'json', stations, path: p };
      }
      const r = await readE57Stations(p);
      if (!r.ok) return r;
      return { ok: true, kind: 'e57', stations: r.stations, images: r.images, path: p };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  ipcMain.handle('bim:saveStations', async (_e, a) => {
    try {
      a = a || {};
      const text = typeof a.text === 'string' ? a.text : '';
      if (!text) return { ok: false, error: 'empty' };
      const res = await dialog.showSaveDialog({ title: 'Экспорт станций', defaultPath: a.name || 'stations.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      fs.writeFileSync(res.filePath, text, 'utf8');
      return { ok: true, path: res.filePath };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // ---------- Дисковый octree: сборка и потоковая подгрузка узлов (пункт 4) ----------
  // Каталог хранилищ octree внутри userData; читать/писать разрешено только здесь.
  function octreeBaseDir() { return workDir('octrees'); }   // ревизия 38: <папка проекта>/Кэш BIM Twin/octrees или userData/octrees
  // каталоги, из которых разрешено читать узлы: текущий + прежние (проект переключили, а облако ещё открыто)
  const octreeBasesSeen = new Set();
  function octreeBases() {
    const out = [];
    for (const b of [octreeBaseDir()].concat(workRootsAll('octrees'), Array.from(octreeBasesSeen))) { const r = path.resolve(b); if (out.indexOf(r) < 0) out.push(r); }
    return out;
  }
  const octreeIndexCache = new Map();
  const octreeBinSizes = new Map();        // размер nodes.bin по каталогу (stat один раз)
  const octreeNodeMaps = new WeakMap();    // index -> Map(key -> узел)
  const octreeDirOwners = new Map();
  function safeOctreeDir(dir) {
    const rd = path.resolve(String(dir || ''));
    const base = octreeBases().find(b => { const rel = path.relative(b, rd); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); });
    if (!base) return null;
    try {
      if (fs.lstatSync(base).isSymbolicLink() || fs.lstatSync(rd).isSymbolicLink() || !fs.lstatSync(rd).isDirectory()) return null;
    } catch (_) { return null; }
    return rd;
  }
  // ---- Кэш готовых индексов (ревизия 9): каталоги c-<16 hex> в каталоге индексов; готовым считается каталог с index.json (он пишется последним) ----
  const activeCacheBuilds = new Set();
  function loadCachedOctree(dir) {
    try {
      const idxPath = path.join(dir, 'index.json'), binPath = path.join(dir, 'nodes.bin');
      if (!fs.existsSync(idxPath) || !fs.existsSync(binPath)) return null;
      const idxStat = fs.statSync(idxPath), binStat = fs.statSync(binPath);
      if (!idxStat.isFile() || idxStat.size > 64 * 1024 * 1024 || !binStat.isFile()) return null;
      const index = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      if (!index || !Array.isArray(index.nodes) || !octreeStore.validateOctreeIndex(index, binStat.size)) { fs.rmSync(dir, { recursive: true, force: true }); return null; }
      const now = new Date(); try { fs.utimesSync(idxPath, now, now); } catch (_) {}   // «последнее использование» для вытеснения
      return { index, bytes: binStat.size };
    } catch (_) { return null; }
  }
  function pruneOctreeCache(base, keep) {
    try {
      const items = [];
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory() || !/^c-[a-f0-9]{16}$/.test(e.name)) continue;
        const dir = path.join(base, e.name);
        if (activeCacheBuilds.has(dir)) continue;
        let t = 0, done = false;
        try { t = fs.statSync(path.join(dir, 'index.json')).mtimeMs; done = true; } catch (_) { try { t = fs.statSync(dir).mtimeMs; } catch (_) {} }
        items.push({ dir, t, done });
      }
      items.sort((x, y) => y.t - x.t);
      let kept = 0;
      for (const it of items) {
        if (it.done && kept < keep) { kept++; continue; }
        if (!it.done && Date.now() - it.t < 3600 * 1000) continue;     // недавний недостроенный — возможно, строит другое окно
        try { fs.rmSync(it.dir, { recursive: true, force: true }); } catch (_) {}
        octreeIndexCache.delete(path.resolve(it.dir)); octreeBinSizes.delete(path.resolve(it.dir));
      }
    } catch (_) {}
  }
  octreeCleanupOnQuit = function cleanupOctreeStoresOnQuit() {
    for (const job of activeOctreeBuildJobs.values()) {
      if (!job || job.finished) continue;
      job.cancelled = true;
      try { job.worker.terminate().catch(() => {}); } catch (_) {}
      try { if (job.outputDir) fs.rmSync(job.outputDir, { recursive: true, force: true }); } catch (_) {}
    }
    for (const base of octreeBases()) {   // ревизия 38: и в папках проектов
      try {
        const stat = fs.lstatSync(base);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          // Remove only names produced by buildOctree, never arbitrary userData.
          if (!entry.isDirectory() || !/^\d+-[a-f0-9]{16}$/.test(entry.name)) continue;
          const dir = safeOctreeDir(path.join(base, entry.name));
          if (dir) fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch (_) {}
    }
    octreeIndexCache.clear(); octreeBinSizes.clear();
    octreeDirOwners.clear();
  };

  // Parse, partition and pack point data in a dedicated worker. Only the
  // relatively small index returns through IPC; node bytes are written in
  // bounded blocks directly to disk.
  ipcMain.handle('bim:buildOctree', async (event, a) => {
    let job = null;
    try {
      a = a || {};
      const abs = resolveAuthorizedFile(event, String(a.path || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const sender = event && event.sender;
      if (!sender || (sender.isDestroyed && sender.isDestroyed())) return { ok: false, error: 'invalid_sender' };
      const jobId = a.jobId == null ? crypto.randomBytes(12).toString('hex') : a.jobId;
      if (typeof jobId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(jobId)) return { ok: false, error: 'invalid_job_id' };
      const key = cloudJobKey(sender, 'octree:' + jobId);
      if (activeOctreeBuildJobs.has(key)) return { ok: false, error: 'duplicate_job_id' };
      const s = readSettings();
      // Scalar ASCII/binary PLY, uncompressed LAS and ASCII/interleaved-binary/
      // LZF PCD point clouds use bounded source reads and external disk partitions.
      // Other formats still use the memory-backed parser below.
      const configuredBudget = APP_CFG.resolvePointBudget(s);
      const requestedBudget = Math.max(configuredBudget, Number(a.maxPoints) || 0, 40000000);
      // Потолок индексации — OCTREE_MAX_POINTS (400 млн); бюджет проекта по умолчанию 200 млн. От нехватки памяти защищают проверки assess*Memory ниже.
      let maxPoints = Math.min(APP_CFG.OCTREE_MAX_POINTS || 2000000000, Number.isSafeInteger(requestedBudget) ? requestedBudget : 40000000);
      const requestedCapacity = Number(a.nodeCapacity) || 120000;
      const nodeCapacity = Math.max(1000, Math.min(500000, Number.isSafeInteger(requestedCapacity) ? requestedCapacity : 120000));
      let sourcePreflightInfo = null;
      const sourceExtension = path.extname(abs).toLowerCase();
      if (sourceExtension === '.ply' &&
          typeof cloud.getOutOfCorePlyPointFileInfo === 'function') {
        try { sourcePreflightInfo = cloud.getOutOfCorePlyPointFileInfo(abs); } catch (_) {}
      } else if (sourceExtension === '.las' &&
          typeof cloud.getOutOfCoreLasPointFileInfo === 'function') {
        try { sourcePreflightInfo = cloud.getOutOfCoreLasPointFileInfo(abs); } catch (_) {}
      } else if (sourceExtension === '.pcd' &&
          typeof cloud.getOutOfCorePcdPointFileInfo === 'function') {
        try { sourcePreflightInfo = cloud.getOutOfCorePcdPointFileInfo(abs); } catch (_) {}
      }
      const useOutOfCore = !!sourcePreflightInfo;
      const outOfCoreRecordStride = 15 +
        (useOutOfCore && sourcePreflightInfo.hasIntensity ? 4 : 0) +
        (useOutOfCore && sourcePreflightInfo.hasClassification ? 1 : 0);
      const advertisedSourcePoints = Number(a.expectedPoints);
      const sourcePointCount = useOutOfCore
        ? Number(sourcePreflightInfo.pointCount || sourcePreflightInfo.vertexCount)
        : advertisedSourcePoints;
      // Ревизия 8: потоковый индекс строится по ВСЕМ точкам файла (271 млн → 271 млн, 500 млн → 500 млн): прореживание только если файл больше потолка
      // OCTREE_MAX_POINTS; нехватку места на диске и памяти ловят проверки ниже. Для форматов без потокового чтения остаётся бюджет проекта.
      if (useOutOfCore && Number.isSafeInteger(sourcePointCount) && sourcePointCount > maxPoints) {
        maxPoints = Math.min(APP_CFG.OCTREE_MAX_POINTS || 2000000000, sourcePointCount);
      }
      if (!useOutOfCore && Number.isSafeInteger(sourcePointCount) && sourcePointCount > 40000000) {
        return { ok: false, error: 'format_not_streamable', message: 'Индекс на диске по всем точкам строится только для LAS, PLY и PCD (без сжатия). Файл ' + sourceExtension.replace('.', '').toUpperCase() + ' на ' + (sourcePointCount / 1e6).toFixed(1) + ' млн точек сконвертируйте в LAS или PLY — тогда будут показаны все точки.' };
      }
      let sourceTransform;
      if (a.sourceTransform != null) {
        const candidate = a.sourceTransform;
        if (!candidate || !['zup', 'yup'].includes(candidate.axis) ||
            !Array.isArray(candidate.t) || candidate.t.length < 3 ||
            !candidate.t.slice(0, 3).every(value => Number.isFinite(Number(value)) && Math.abs(Number(value)) <= 1e12)) {
          return { ok: false, error: 'invalid_source_transform' };
        }
        sourceTransform = { axis: candidate.axis, t: candidate.t.slice(0, 3).map(Number) };
      }
      // Ревизия 9: готовый индекс этого же файла (путь, размер, время изменения, параметры) берётся из кэша — повторное открытие мгновенное.
      const cacheOn = useOutOfCore && readSettings().octreeCache !== false && (APP_CFG.OCTREE_CACHE_KEEP || 2) > 0;
      let cacheDir = null;
      if (cacheOn) {
        try {
          const st = fs.statSync(abs);
          const fp = crypto.createHash('sha256').update(JSON.stringify(['r9', abs, st.size, Math.round(st.mtimeMs), nodeCapacity, maxPoints, sourceTransform || null, outOfCoreRecordStride])).digest('hex').slice(0, 16);
          cacheDir = path.join(octreeBaseDir(), 'c-' + fp);
          const hit = loadCachedOctree(cacheDir);
          if (hit) {
            const canonicalDir = path.resolve(cacheDir);
            octreeIndexCache.set(canonicalDir, hit.index); octreeBinSizes.set(canonicalDir, hit.bytes);
            octreeDirOwners.set(canonicalDir, sender.id);
            while (octreeIndexCache.size > 8) octreeIndexCache.delete(octreeIndexCache.keys().next().value);
            return { ok: true, dir: canonicalDir, index: hit.index, meta: hit.index.sourceMeta || {}, bytes: hit.bytes, sourcePointCount: hit.index.sourcePointCount || hit.index.pointCount, indexedPointCount: hit.index.pointCount, outOfCore: true, cached: true };
          }
          if (activeCacheBuilds.has(cacheDir)) return { ok: false, error: 'already_building', message: 'Индекс этого файла уже строится' };
        } catch (_) { cacheDir = null; }
      }
      const estimatePointCount = Number.isSafeInteger(sourcePointCount) && sourcePointCount > 0
        ? Math.min(sourcePointCount, maxPoints)
        : null;
      if (estimatePointCount !== null) {
        const memory = useOutOfCore
          ? assessOutOfCoreOctreeMemory(estimatePointCount, currentAvailableMemoryBytes(), { nodeCapacity })
          : assessOctreeBuildMemory(estimatePointCount, currentAvailableMemoryBytes());
        if (!memory.ok) {
          return {
            ok: false,
            error: 'insufficient_memory',
            message: 'Индексация остановлена до запуска worker: ' +
              (useOutOfCore ? 'оценка потокового рабочего набора ' : 'консервативная оценка памяти ') +
              formatResourceMiB(memory.estimatedBytes) + ', безопасный бюджет сейчас ' +
              formatResourceMiB(memory.safeBudgetBytes) + '. Закройте другие приложения или уменьшите объём облака.'
          };
        }
      }
      const base = octreeBaseDir();
      fs.mkdirSync(base, { recursive: true });
      octreeBasesSeen.add(path.resolve(base));
      // новый индекс займёт место ещё одного — освобождаем самый давний, чтобы в кэше оставалось не больше OCTREE_CACHE_KEEP
      if (cacheDir) pruneOctreeCache(base, Math.max(0, (APP_CFG.OCTREE_CACHE_KEEP || 2) - 1));
      if (estimatePointCount !== null) {
        const pcdLzfScratchBytes = useOutOfCore && sourceExtension === '.pcd' &&
          sourcePreflightInfo.mode === 'binary_compressed'
          ? sourcePreflightInfo.pointBytes
          : 0;
        const disk = useOutOfCore
          ? assessOutOfCoreOctreeDiskSpace(
            estimatePointCount, currentAvailableDiskBytes(base),
            {
              // Canonical scratch and final node blob each contain one record.
              // Include the v2 intensity/classification payload instead of
              // preflighting the older XYZ+RGB-only 30-byte estimate.
              bytesPerPoint: outOfCoreRecordStride * 2,
              extraBytes: pcdLzfScratchBytes
            }
          )
          : assessOctreeBuildDiskSpace(estimatePointCount, currentAvailableDiskBytes(base));
        if (!disk.ok) {
          return {
            ok: false,
            error: 'insufficient_disk',
            message: 'Индексация остановлена до запуска worker: свободно ' +
              formatResourceMiB(disk.availableBytes) + ', по оценке требуется ' +
              formatResourceMiB(disk.requiredBytes) + ' с резервом' +
              (useOutOfCore ? ' для промежуточных и итоговых дисковых данных.' : '.') +
              ' Освободите место на диске приложения или уменьшите объём облака.'
          };
        }
      }
      const outputDir = cacheDir || path.join(base, Date.now() + '-' + crypto.randomBytes(8).toString('hex'));
      if (cacheDir) { try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch (_) {} activeCacheBuilds.add(cacheDir); }
      const worker = new Worker(path.join(__dirname, 'octree-build-worker.js'), {
        workerData: { sourcePath: abs, outputDir, maxPoints, nodeCapacity, sourceTransform, sourcePreflightInfo }
      });
      return await new Promise(resolve => {
        let settled = false;
        const finish = result => {
          if (settled) return;
          settled = true;
          job.finished = true;
          activeOctreeBuildJobs.delete(key);
          if (cacheDir) activeCacheBuilds.delete(cacheDir);
          try { sender.removeListener('destroyed', job.onSenderDestroyed); } catch (_) {}
          if (!result || !result.ok) {
            try { fs.rmSync(outputDir, { recursive: true, force: true }); } catch (_) {}
            result = result || { ok: false, error: 'octree_worker_failed' };
          } else {
            // The index is immutable after build. Cache it once instead of
            // reparsing index.json for every node requested by the renderer.
            const canonicalDir = path.resolve(outputDir);
            octreeIndexCache.set(canonicalDir, result.index);
            octreeDirOwners.set(canonicalDir, sender.id);
            if (cacheDir) { result.cached = false; result.cacheDir = true; }
            while (octreeIndexCache.size > 8) octreeIndexCache.delete(octreeIndexCache.keys().next().value);
          }
          resolve(result);
        };
        job = { key, jobId, sender, worker, outputDir, cancelled: false, finished: false };
        job.onSenderDestroyed = () => {
          if (job.finished || job.cancelled) return;
          job.cancelled = true;
          try { worker.terminate().catch(() => {}); } catch (_) {}
        };
        activeOctreeBuildJobs.set(key, job);
        try { sender.once('destroyed', job.onSenderDestroyed); } catch (_) {}
        worker.on('message', message => {
          if (job.cancelled || job.finished) return;
          if (message && message.type === 'progress') {
            try { if (!(sender.isDestroyed && sender.isDestroyed())) sender.send('bim:octreeProgress', { jobId, progress: message.progress }); } catch (_) {}
          } else if (message && message.type === 'result') {
            finish(Object.assign({ ok: false }, message.result || {}));
          }
        });
        worker.on('error', error => finish({ ok: false, error: String(error && error.message || error) }));
        worker.on('exit', code => {
          if (job.cancelled) finish({ ok: false, cancelled: true, error: 'cancelled' });
          else if (!settled) finish({ ok: false, error: 'octree_worker_exit_' + code });
        });
      });
    } catch (e) {
      if (job && job.outputDir) try { fs.rmSync(job.outputDir, { recursive: true, force: true }); } catch (_) {}
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  // Читает байты одного узла octree по смещению/длине из index (для потоковой подгрузки в рендерере).
  ipcMain.handle('bim:readOctreeNode', async (_e, a) => {
    let fd = null;
    try {
      a = a || {};
      const dir = safeOctreeDir(a.dir);
      if (!dir) return { ok: false, error: 'denied' };
      const idxPath = path.join(dir, 'index.json');
      const binPath = path.join(dir, 'nodes.bin');
      let index = octreeIndexCache.get(dir);
      if (!index) {
        if (!fs.existsSync(idxPath) || !fs.existsSync(binPath)) return { ok: false, error: 'not_found' };
        const idxStat = fs.statSync(idxPath);
        if (!idxStat.isFile() || idxStat.size > 64 * 1024 * 1024) return { ok: false, error: 'index_too_large' };
        index = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
        if (!index || !Array.isArray(index.nodes) ||
            !octreeStore.validateOctreeIndex) return { ok: false, error: 'invalid_index' };
        const dataStat = fs.statSync(binPath);
        if (!dataStat.isFile() ||
            !octreeStore.validateOctreeIndex(index, dataStat.size)) {
          return { ok: false, error: 'invalid_index' };
        }
        octreeIndexCache.set(dir, index);
        octreeBinSizes.set(dir, dataStat.size);
      }
      if (typeof a.key !== 'string' || !/^r[0-7]*$/.test(a.key)) return { ok: false, error: 'invalid_node_key' };
      // ревизия 9: поиск узла по ключу — через Map (раньше линейный проход по всем узлам на каждое чтение)
      let byKey = octreeNodeMaps.get(index);
      if (!byKey) { byKey = new Map(); for (const nd of index.nodes) byKey.set(nd.key, nd); octreeNodeMaps.set(index, byKey); }
      const node = byKey.get(a.key);
      if (!node) return { ok: false, error: 'no_node' };
      if (!Number.isSafeInteger(node.count) || node.count < 0 ||
          !Number.isSafeInteger(node.offset) || node.offset < 0 ||
          !Number.isSafeInteger(node.byteLength) || node.byteLength !== node.count * index.stride ||
          node.byteLength > 16 * 1024 * 1024) return { ok: false, error: 'invalid_node_range' };
      let binSize = octreeBinSizes.get(dir);
      if (!(binSize >= 0)) { const binStat = fs.statSync(binPath); if (!binStat.isFile()) return { ok: false, error: 'not_found' }; binSize = binStat.size; octreeBinSizes.set(dir, binSize); }
      if (node.offset + node.byteLength > binSize) return { ok: false, error: 'node_out_of_bounds' };
      fd = fs.openSync(binPath, 'r');
      const buf = Buffer.alloc(node.byteLength);
      const read = fs.readSync(fd, buf, 0, node.byteLength, node.offset);
      if (read !== node.byteLength) return { ok: false, error: 'short_node_read' };
      return {
        ok: true, key: node.key, count: node.count, hasColor: !!index.hasColor,
        hasIntensity: !!index.hasIntensity, hasClassification: !!index.hasClassification,
        bytes: buf
      };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    finally { if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} } }
  });

  // Deletes one completed, sender-owned derived store. Raw source files and
  // other renderer sessions are never in scope for this operation.
  ipcMain.handle('bim:deleteOctree', async (event, a) => {
    try {
      a = a || {};
      const dir = safeOctreeDir(a.dir);
      if (!dir) return { ok: false, error: 'denied' };
      const sender = event && event.sender;
      if (!sender || octreeDirOwners.get(dir) !== sender.id) return { ok: false, error: 'denied' };
      // каталог из кэша индексов не удаляем при выключении потока: он нужен для мгновенного повторного открытия (вытесняется по OCTREE_CACHE_KEEP)
      if (/^c-[a-f0-9]{16}$/.test(path.basename(dir))) { octreeDirOwners.delete(dir); return { ok: true, deleted: false, kept: true }; }
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      octreeIndexCache.delete(dir); octreeBinSizes.delete(dir);
      octreeDirOwners.delete(dir);
      return { ok: true, deleted: true };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // ---------- Potree: конвертация облака во внешний формат Potree 2.0 (опционально) ----------
  // Требует внешний бинарник PotreeConverter, который пользователь кладёт в
  // vendor/potree-converter/. Если его нет — возвращаем ok:false, и рендерер
  // откатывается на встроенное дисковое octree-облако (ничего не ломается).
  function potreeConverterPath() {
    const names = process.platform === 'win32' ? ['PotreeConverter.exe'] : ['PotreeConverter'];
    const dirs = [];
    try { const s = readSettings(); if (s && s.potreeConverterPath) { const pp = String(s.potreeConverterPath); try { if (fs.existsSync(pp)) return pp; } catch (_) {} dirs.push(path.dirname(pp)); } } catch (_) {}
    if (process.env.POTREE_CONVERTER) { const pe = String(process.env.POTREE_CONVERTER); try { if (fs.existsSync(pe)) return pe; } catch (_) {} dirs.push(path.dirname(pe)); }
    dirs.push(path.join(__dirname, 'vendor', 'potree-converter'));
    try { dirs.push(path.join(app.getPath('userData'), 'vendor', 'potree-converter')); } catch (_) {}
    for (const dir of dirs) { for (const n of names) { const p = path.join(dir, n); try { if (fs.existsSync(p)) return p; } catch (_) {} } }
    return null;
  }
  ipcMain.handle('bim:potreeStatus', () => {
    try { const c = potreeConverterPath(); return { ok: true, converter: !!c, path: c || null }; }
    catch (e) { return { ok: false, converter: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:convertPotree', async (event, p) => {
    try {
      const abs = resolveAuthorizedFile(event, String(p || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const conv = potreeConverterPath();
      if (!conv) return { ok: false, error: 'no_converter' };
      const base = workDir('potree');
      fs.mkdirSync(base, { recursive: true });
      const out = path.join(base, String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8));
      const { execFile } = require('child_process');
      const { pathToFileURL } = require('url');
      await new Promise((resolve, reject) => {
        execFile(conv, [abs, '-o', out, '--overwrite'], { windowsHide: true, maxBuffer: 1 << 24 }, (err) => err ? reject(err) : resolve());
      });
      const meta = path.join(out, 'metadata.json');
      if (!fs.existsSync(meta)) return { ok: false, error: 'no_output' };
      return { ok: true, dir: out, url: pathToFileURL(meta).href };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // ---------- SplatTransform: PLY -> SOG (сжатие ~15-20x) / оптимизация (Шаг 1) ----------
  // Использует npm-пакет @playcanvas/splat-transform (MIT), ставится через `npm install`.
  // Если пакет не установлен — возвращаем ok:false, и рендерер грузит исходный файл (без регрессий).
  function splatTransformBin() {
    try {
      const pkg = require.resolve('@playcanvas/splat-transform/package.json');
      const dir = path.dirname(pkg);
      const meta = JSON.parse(fs.readFileSync(pkg, 'utf8'));
      let bin = meta && meta.bin;
      if (bin && typeof bin === 'object') bin = bin['splat-transform'] || Object.values(bin)[0];
      if (!bin) bin = 'bin/index.js';
      const binPath = path.join(dir, bin);
      if (fs.existsSync(binPath)) return binPath;
    } catch (_) {}
    return null;
  }
  ipcMain.handle('bim:splatTransformStatus', () => {
    try { return { ok: true, converter: !!splatTransformBin() }; }
    catch (e) { return { ok: false, converter: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:convertSplat', async (event, a) => {
    try {
      a = a || {};
      const abs = resolveAuthorizedFile(event, String(a.path || ''), new Set(['.ply']));
      const mode = a.mode === 'optimize' ? 'optimize' : 'sog';
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const bin = splatTransformBin();
      if (!bin) return { ok: false, error: 'no_converter' };
      const st = fs.statSync(abs);
      const base = workDir('splatcache');
      fs.mkdirSync(base, { recursive: true });
      const crypto = require('crypto');
      const key = crypto.createHash('sha1').update(abs + '|' + st.size + '|' + st.mtimeMs + '|' + mode).digest('hex').slice(0, 16);
      const ext = mode === 'sog' ? '.sog' : '.ply';
      const out = path.join(base, key + ext);
      const { pathToFileURL } = require('url');
      const cap = 300 * 1024 * 1024;
      const readOut = () => {
        const size = fs.statSync(out).size;
        const res = { ok: true, outPath: out, url: pathToFileURL(out).href, kind: mode, bytes: size };
        if (size > 0 && size <= cap) { try { res.base64 = fs.readFileSync(out).toString('base64'); } catch (_) {} }
        return res;
      };
      if (fs.existsSync(out) && fs.statSync(out).size > 0) {
        grantExistingOutput(event, out);
        return Object.assign({ cached: true }, readOut());
      }
      const args = [bin, abs];
      if (mode === 'optimize') { args.push('-d', '60%', '--filter-nan', '--filter-harmonics', '2'); }
      args.push(out);
      const { execFile } = require('child_process');
      await new Promise((resolve, reject) => {
        execFile(process.execPath, args, {
          windowsHide: true,
          maxBuffer: 1 << 26,
          env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
        }, (err) => err ? reject(err) : resolve());
      });
      if (!fs.existsSync(out) || fs.statSync(out).size === 0) return { ok: false, error: 'no_output' };
      grantExistingOutput(event, out);
      return readOut();
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // ---------- Очистка облака точек (Open3D/PDAL сайдкар; fallback — NumPy) ----------
  // Работает в отдельном процессе Python по IPC. Если установлен open3d — используется он
  // (statistical/radius outlier, HPR, crop, downsample). Иначе — быстрый NumPy-фильтр по
  // плотности вокселей (удаление шума/«лучей»/оторванных точек) + crop/downsample.
  let _pyBinCache;
  function pythonBin() {
    if (_pyBinCache !== undefined) return _pyBinCache;
    const cp = require('child_process');
    const cands = [];
    try { const s = readSettings(); if (s && s.pythonPath) cands.push(String(s.pythonPath)); } catch (_) {}
    // v1029: изолированный Python-движок, настроенный установщиком (NumPy + Open3D), без прав админа.
    if (process.platform === 'win32') {
      const la = process.env.LOCALAPPDATA;
      if (la) {
        try { const pf = path.join(la, 'BIMTwin', 'python-path.txt'); if (fs.existsSync(pf)) { const t = String(fs.readFileSync(pf, 'utf8')).trim(); if (t) cands.push(t); } } catch (_) {}
        cands.push(path.join(la, 'BIMTwin', 'py312', 'python.exe'));
        cands.push(path.join(la, 'BIMTwin', 'py', 'python.exe'));
      }
    }
    if (process.env.PYTHON) cands.push(process.env.PYTHON);
    cands.push('python3', 'python', 'py');
    for (const c of cands) {
      try {
        const r = cp.spawnSync(c, ['--version'], { windowsHide: true });
        const txt = String((r && r.stdout) || '') + String((r && r.stderr) || '');
        if ((r && r.status === 0) || /Python\s+3/.test(txt)) { _pyBinCache = c; return c; }
      } catch (_) {}
    }
    _pyBinCache = null; return null;
  }
  function ensureCleanScript() {
    const dst = path.join(app.getPath('userData'), 'pointcloud_clean.py');
    const src = path.join(__dirname, 'tools', 'pointcloud_clean.py');
    const content = fs.readFileSync(src, 'utf8');
    let need = true;
    try { if (fs.existsSync(dst) && fs.readFileSync(dst, 'utf8') === content) need = false; } catch (_) {}
    if (need) fs.writeFileSync(dst, content);
    return dst;
  }
  function runPyClean(py, script, payload) {
    return new Promise((resolve) => {
      const cp = require('child_process');
      let ch;
      const pyEnv = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
      try { ch = cp.spawn(py, [script], { windowsHide: true, env: pyEnv }); }
      catch (e) { resolve({ ok: false, error: 'spawn_failed', needPython: true }); return; }
      let out = '', err = '';
      const to = setTimeout(() => { try { ch.kill(); } catch (_) {} resolve({ ok: false, error: 'timeout' }); }, 20 * 60 * 1000);
      ch.stdout.on('data', (d) => { out += d; });
      ch.stderr.on('data', (d) => { err += d; });
      ch.on('error', (e) => { clearTimeout(to); resolve({ ok: false, error: 'spawn_failed:' + (e && e.message), needPython: true }); });
      ch.on('close', () => {
        clearTimeout(to);
        try {
          const line = out.trim().split('\n').filter(Boolean).pop() || '';
          resolve(JSON.parse(line));
        } catch (_) { resolve({ ok: false, error: 'bad_output', stderr: String(err).slice(-800), raw: String(out).slice(-800) }); }
      });
      try { ch.stdin.write(JSON.stringify(payload)); ch.stdin.end(); } catch (_) {}
    });
  }
  // CloudCompare CLI — опциональный профессиональный движок очистки (вызывается как отдельный
  // процесс, GPL-безопасно). Сам CloudCompare устанавливает пользователь.
  let _ccBinCache;
  function ccBin() {
    if (_ccBinCache !== undefined) return _ccBinCache;
    const cands = [];
    try { const s = readSettings(); if (s && s.cloudComparePath) cands.push(String(s.cloudComparePath)); } catch (_) {}
    if (process.env.CLOUDCOMPARE) cands.push(process.env.CLOUDCOMPARE);
    // v1034: встроенный портативный CloudCompare (внутри приложения / userData) — «готовый редактор», ничего ставить не надо.
    try {
      const ccDirs = [];
      if (process.resourcesPath) ccDirs.push(path.join(process.resourcesPath, 'cloudcompare'));
      ccDirs.push(path.join(__dirname, 'resources', 'cloudcompare'));
      try { ccDirs.push(path.join(app.getPath('userData'), 'cloudcompare')); } catch (_) {}
      try { if (process.env.LOCALAPPDATA) ccDirs.push(path.join(process.env.LOCALAPPDATA, 'BIMTwin', 'cloudcompare')); } catch (_) {}
      for (const d of ccDirs) {
        if (process.platform === 'win32') cands.push(path.join(d, 'CloudCompare.exe'));
        else if (process.platform === 'darwin') cands.push(path.join(d, 'CloudCompare.app', 'Contents', 'MacOS', 'CloudCompare'));
        else cands.push(path.join(d, 'CloudCompare'), path.join(d, 'cloudcompare'));
      }
    } catch (_) {}
    if (process.platform === 'win32') { cands.push('C:\\Program Files\\CloudCompare\\CloudCompare.exe', 'C:\\Program Files (x86)\\CloudCompare\\CloudCompare.exe'); }
    else if (process.platform === 'darwin') { cands.push('/Applications/CloudCompare.app/Contents/MacOS/CloudCompare'); }
    for (const c of cands) { try { if (c && (c.indexOf('/') >= 0 || c.indexOf('\\') >= 0) && fs.existsSync(c)) { _ccBinCache = c; return c; } } catch (_) {} }
    const cp = require('child_process');
    for (const name of ['CloudCompare', 'cloudcompare', 'cloudcompare.CloudCompare']) {
      try { const w = cp.spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { windowsHide: true }); if (w && w.status === 0 && String(w.stdout).trim()) { _ccBinCache = String(w.stdout).trim().split(/\r?\n/)[0]; return _ccBinCache; } } catch (_) {}
    }
    _ccBinCache = null; return null;
  }
  function plyVertexCount(fp) {
    try {
      const fd = fs.openSync(fp, 'r'); const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, 4096, 0); fs.closeSync(fd);
      const head = buf.slice(0, n).toString('latin1');
      const m = head.match(/element\s+vertex\s+(\d+)/i);
      return m ? parseInt(m[1], 10) : null;
    } catch (_) { return null; }
  }
  let _ccCleanProc = null;
  function runCC(bin, inPly, outPly, ops, count) {
    return new Promise((resolve) => {
      const cp = require('child_process');
      const n = Number(count) || 0;
      const args = ['-SILENT', '-AUTO_SAVE', 'OFF', '-O', inPly];
      let hasClean = false;
      for (const op of (ops || [])) {
        if (op.type === 'auto') {
          // v1042: авто-очистка. Для очень больших облаков сначала прореживаем воксельно,
          // иначе SOR по 78 млн точек считает соседей часами (раньше «висело» >8 мин).
          if (n > 12000000 || op.subsample) { const voxel = Number(op.voxel) > 0 ? Number(op.voxel) : (n > 40000000 ? 0.02 : 0.01); args.push('-SS', 'SPATIAL', String(voxel)); }
          const k = Number(op.k || op.minPts || 6); const s = Number(op.std || 1.0); args.push('-SOR', String(k), String(s)); hasClean = true;
        }
        else if (op.type === 'denoise' || op.type === 'statistical') { const k = Number(op.k || op.minPts || 6); const s = Number(op.std || 1.0); args.push('-SOR', String(k), String(s)); hasClean = true; }
        else if (op.type === 'downsample') { const d = Number(op.voxel || 0.01); args.push('-SS', 'SPATIAL', String(d)); hasClean = true; }
      }
      if (!hasClean) args.push('-SOR', '6', '1.0');
      args.push('-C_EXPORT_FMT', 'PLY', '-NO_TIMESTAMP', '-SAVE_CLOUDS', 'FILE', outPly);
      let ch;
      try { ch = cp.spawn(bin, args, { windowsHide: true }); }
      catch (e) { resolve({ ok: false, error: 'cc_spawn_failed', needCloudCompare: true }); return; }
      _ccCleanProc = ch;
      let err = '';
      const to = setTimeout(() => { try { ch.kill(); } catch (_) {} _ccCleanProc = null; resolve({ ok: false, error: 'timeout' }); }, 20 * 60 * 1000);
      ch.stderr.on('data', (d) => { err += d; });
      ch.on('error', () => { clearTimeout(to); _ccCleanProc = null; resolve({ ok: false, error: 'cc_spawn_failed', needCloudCompare: true }); });
      ch.on('close', (code) => {
        clearTimeout(to); _ccCleanProc = null;
        if (!fs.existsSync(outPly)) { resolve({ ok: false, error: 'cc_no_output', stderr: String(err).slice(-800) }); return; }
        resolve({ ok: true, engine: 'cloudcompare', code });
      });
    });
  }
  ipcMain.handle('bim:cleanStatus', async () => {
    try {
      const cc = !!ccBin();
      const py = pythonBin();
      if (!py) return { ok: true, python: false, open3d: false, numpy: false, cloudCompare: cc };
      const script = ensureCleanScript();
      const r = await runPyClean(py, script, { mode: 'status' });
      return { ok: true, python: true, pythonBin: py, open3d: !!(r && r.open3d), numpy: !!(r && r.numpy), pyVersion: (r && r.python) || null, cloudCompare: cc };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:cleanCloud', async (event, a) => {
    let tmpIn = null;
    try {
      a = a || {};
      const abs = resolveAuthorizedFile(event, String(a.path || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const ext = path.extname(abs).toLowerCase();
      if (ext !== '.ply' && !CLOUD_EXT_ALLOW.has(ext)) return { ok: false, error: 'ext_not_allowed' };
      // Движок выбираем ДО тяжёлого парсинга.
      let engine = a.engine || 'auto';
      if (engine === 'auto') engine = ccBin() ? 'cloudcompare' : 'python';
      // CloudCompare открывает LAS/LAZ/E57/PCD/PLY/PTS/XYZ напрямую -> НЕ парсим в JS.
      // (Синхронный парсинг гигантского LAS в main-процессе раньше «вешал» приложение
      //  навсегда -> авто-очистка грузилась бесконечно.)
      const CC_DIRECT = new Set(['.ply', '.las', '.laz', '.e57', '.ptx', '.pcd', '.pts', '.xyz', '.xyzrgb']);
      let inPly = abs;
      if (ext !== '.ply' && !(engine === 'cloudcompare' && CC_DIRECT.has(ext))) {
        const maxPoints = Number(a.maxPoints) > 0 ? Number(a.maxPoints) : APP_CFG.DEFAULT_MAX_POINTS;
        const pr = await cloud.parseCloudFileAsync(abs, { maxPoints });
        if (!pr || !pr.ok) return { ok: false, error: 'parse_failed' };
        if (pr.kind && pr.kind !== 'points') return { ok: false, error: 'not_points' };
        const base = workDir('clean');
        fs.mkdirSync(base, { recursive: true });
        tmpIn = path.join(base, 'in-' + Date.now() + '.ply');
        const hasColor = !!(pr.meta && pr.meta.colored) && !!(pr.col && pr.col.length);
        writePlyBinaryToDisk(tmpIn, pr.pos, pr.col, hasColor, {
          intensity: pr.intensity || null, classification: pr.classification || null
        });
        inPly = tmpIn;
      }
      let outp = String(a.output || '');
      if (outp) {
        outp = resolveAuthorizedOutput(event, outp);
        if (!outp) return { ok: false, error: 'output_path_not_authorized' };
      }
      if (!outp) {
        const b = path.basename(abs).replace(/\.[^.]+$/, '');
        const dir = path.dirname(abs);
        outp = path.join(dir, b + '_clean.ply');
        try { fs.accessSync(dir, fs.constants.W_OK); }
        catch (_) { const ub = workDir('clean'); fs.mkdirSync(ub, { recursive: true }); outp = path.join(ub, b + '_clean.ply'); }
      }
      const ops = Array.isArray(a.ops) && a.ops.length ? a.ops : [{ type: 'denoise' }];
      // Движок уже выбран выше (engine): auto -> CloudCompare если установлен, иначе Python (Open3D->NumPy).
      if (engine === 'cloudcompare') {
        const cc = ccBin();
        if (!cc) return { ok: false, error: 'no_cloudcompare', needCloudCompare: true };
        const inCount = plyVertexCount(inPly);
        const r = await runCC(cc, inPly, outp, ops, Number(a.count) || inCount || 0);
        if (!r.ok) return r;
        const outCount = plyVertexCount(outp);
        grantExistingOutput(event, outp);
        return { ok: true, engine: 'cloudcompare', path: outp, inputCount: inCount, outputCount: outCount, removed: (inCount != null && outCount != null) ? (inCount - outCount) : null };
      }
      const py = pythonBin();
      if (!py) return { ok: false, error: 'no_python', needPython: true };
      const script = ensureCleanScript();
      const res = await runPyClean(py, script, { input: inPly, output: outp, ops });
      if (res && res.ok && res.path) grantExistingOutput(event, res.path);
      return res;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    finally { if (tmpIn) { try { fs.unlinkSync(tmpIn); } catch (_) {} } }
  });
  // v1042: прервать зависшую нативную очистку (UI-сторож вызывает это по таймауту).
  ipcMain.handle('bim:cleanAbort', async () => {
    try { const ch = _ccCleanProc; if (ch) { try { ch.kill(); } catch (_) {} } _ccCleanProc = null; return { ok: true }; }
    catch (e) { return { ok: false }; }
  });

  // v1034: CloudCompare как «готовый редактор» — открыть облако в его GUI, по закрытию переимпортировать результат.
  ipcMain.handle('bim:ccStatus', async () => {
    try { const b = ccBin(); return { ok: true, cloudCompare: !!b, path: b || null }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:ccFolder', async () => {
    try {
      const dir = path.join(app.getPath('userData'), 'cloudcompare');
      fs.mkdirSync(dir, { recursive: true });
      try { require('electron').shell.openPath(dir); } catch (_) {}
      return { ok: true, path: dir };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:installCloudCompare', async () => {
    // Надёжного прямого URL к Windows-бинарю нет: открываем офиц. страницу загрузки и целевую папку.
    try {
      const dir = path.join(app.getPath('userData'), 'cloudcompare');
      fs.mkdirSync(dir, { recursive: true });
      const sh = require('electron').shell;
      try { sh.openExternal('https://www.cloudcompare.org/release/'); } catch (_) {}
      try { sh.openPath(dir); } catch (_) {}
      return { ok: true, folder: dir, message: 'Скачайте «7zip (64 bits)», распакуйте так, чтобы в открытой папке появился CloudCompare.exe' };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // v1035: авто-скачивание + тихая установка офиц. CloudCompare (тот же, что в установщике).
  ipcMain.handle('bim:downloadCloudCompare', async () => {
    try {
      if (process.platform !== 'win32') return { ok: false, error: 'win_only', message: 'Авто-установка CloudCompare доступна на Windows. Скачайте вручную с cloudcompare.org' };
      const have = ccBin(); if (have) return { ok: true, already: true, path: have, message: 'CloudCompare уже установлен' };
      const cands = [];
      try { if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'setup-cloudcompare.ps1')); } catch (_) {}
      cands.push(path.join(__dirname, 'scripts', 'setup-cloudcompare.ps1'));
      let ps = null; for (const c of cands) { try { if (c && fs.existsSync(c)) { ps = c; break; } } catch (_) {} }
      if (!ps) return { ok: false, error: 'no_script', message: 'Скрипт установки CloudCompare не найден' };
      const base = process.env.LOCALAPPDATA || app.getPath('userData');
      const dest = path.join(base, 'BIMTwin', 'cloudcompare');
      const cp = require('child_process');
      let ch;
      try { ch = cp.spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Dest', dest], { windowsHide: true }); }
      catch (e) { return { ok: false, error: 'spawn_failed', message: 'Не удалось запустить PowerShell' }; }
      let out = '';
      const win = (BrowserWindow.getAllWindows && BrowserWindow.getAllWindows()[0]) || null;
      const send = (m) => { try { if (win && !win.isDestroyed()) win.webContents.send('bim:ccProgress', m); } catch (_) {} };
      if (ch.stdout) ch.stdout.on('data', (d) => { const s = d.toString(); out += s; s.split(/\r?\n/).forEach((l) => { if (l.trim()) send(l.trim()); }); });
      if (ch.stderr) ch.stderr.on('data', (d) => { out += d.toString(); });
      const code = await new Promise((resolve) => { ch.on('error', () => resolve(-1)); ch.on('close', (c) => resolve(c)); });
      _ccBinCache = undefined; // сброс кэша, чтобы ccBin() переобнаружил бинарь
      const bin = ccBin();
      if (bin) return { ok: true, path: bin, code, message: 'CloudCompare установлен' };
      return { ok: false, code, message: 'Не удалось установить CloudCompare (код ' + code + ')', out: out.slice(-600) };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:editInCloudCompare', async (event, a) => {
    try {
      a = a || {};
      const abs = resolveAuthorizedFile(event, String(a.path || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const cc = ccBin();
      if (!cc) return { ok: false, error: 'no_cloudcompare', needCloudCompare: true };
      const base = workDir('cc-edit');
      fs.mkdirSync(base, { recursive: true });
      const stem = path.basename(abs).replace(/\.[^.]+$/, '') || 'cloud';
      const work = path.join(base, stem + '.ply');
      const ext = path.extname(abs).toLowerCase();
      if (ext === '.ply') {
        fs.copyFileSync(abs, work);
      } else {
        if (!CLOUD_EXT_ALLOW.has(ext)) return { ok: false, error: 'ext_not_allowed' };
        const maxPoints = Number(a.maxPoints) > 0 ? Number(a.maxPoints) : APP_CFG.DEFAULT_MAX_POINTS;
        const pr = await cloud.parseCloudFileAsync(abs, { maxPoints });
        if (!pr || !pr.ok) return { ok: false, error: 'parse_failed' };
        if (pr.kind && pr.kind !== 'points') return { ok: false, error: 'not_points' };
        const hasColor = !!(pr.meta && pr.meta.colored) && !!(pr.col && pr.col.length);
        writePlyBinaryToDisk(work, pr.pos, pr.col, hasColor, {
          intensity: pr.intensity || null, classification: pr.classification || null
        });
      }
      let before = 0; try { before = fs.statSync(work).mtimeMs; } catch (_) {}
      const cp = require('child_process');
      let ch;
      try { ch = cp.spawn(cc, [work], { windowsHide: false }); }
      catch (e) { return { ok: false, error: 'cc_spawn_failed', needCloudCompare: true }; }
      const code = await new Promise((resolve) => { ch.on('error', () => resolve(-1)); ch.on('close', (c) => resolve(c)); });
      let after = before, changed = false, outCount = null;
      try { after = fs.statSync(work).mtimeMs; } catch (_) {}
      changed = after > before;
      if (changed) { outCount = plyVertexCount(work); grantExistingOutput(event, work); return { ok: true, path: work, changed: true, exitCode: code, outputCount: outCount }; }
      // Фолбэк: если юзер сохранил «Save as» в ту же папку — возьмём самый свежий .ply.
      try {
        const files = fs.readdirSync(base).filter((f) => /\.ply$/i.test(f)).map((f) => path.join(base, f));
        let newest = null, nt = before;
        for (const f of files) { try { const m = fs.statSync(f).mtimeMs; if (m > nt) { nt = m; newest = f; } } catch (_) {} }
        if (newest) { grantExistingOutput(event, newest); return { ok: true, path: newest, changed: true, exitCode: code, outputCount: plyVertexCount(newest) }; }
      } catch (_) {}
      grantExistingOutput(event, work);
      return { ok: true, path: work, changed: false, exitCode: code, outputCount: null };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // v1041: CloudCompare ВСТРОЕННЫЙ прямо в окно BIM Twin (Windows) — репарентинг нативного
  // окна CloudCompare внутрь панели приложения через постоянный PowerShell-помощник
  // (user32 SetParent/MoveWindow). GPL-безопасно: CloudCompare остаётся отдельным процессом,
  // код не линкуется и не смешивается — мы лишь переносим его окно как дочернее.
  // На не-Windows / при сбое возвращаем fallbackExternal:true → рендерер откроет его отдельно.
  let _embedProc = null;
  function embedHelper() {
    if (_embedProc && !_embedProc.killed) return _embedProc;
    const cands = [];
    try { if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'embed-window.ps1')); } catch (_) {}
    cands.push(path.join(__dirname, 'scripts', 'embed-window.ps1'));
    let ps = null; for (const c of cands) { try { if (c && fs.existsSync(c)) { ps = c; break; } } catch (_) {} }
    if (!ps) return null;
    const cp = require('child_process');
    try {
      _embedProc = cp.spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps], { windowsHide: true });
      _embedProc.on('close', () => { _embedProc = null; });
      _embedProc.on('error', () => { _embedProc = null; });
      if (_embedProc.stdout) _embedProc.stdout.on('data', () => {}); // сток вывода, чтобы буфер не переполнялся
      if (_embedProc.stderr) _embedProc.stderr.on('data', () => {});
    } catch (_) { _embedProc = null; }
    return _embedProc;
  }
  function embedSend(obj) {
    try { const h = embedHelper(); if (h && h.stdin && h.stdin.writable) { h.stdin.write(JSON.stringify(obj) + '\n'); return true; } } catch (_) {}
    return false;
  }
  function parentHwndDecimal(win) {
    try {
      if (!win || win.isDestroyed()) return null;
      const buf = win.getNativeWindowHandle();
      if (!buf || !buf.length) return null;
      if (buf.length >= 8) return buf.readBigUInt64LE(0).toString();
      return String(buf.readUInt32LE(0));
    } catch (_) { return null; }
  }
  let _ccEmbedProc = null;
  ipcMain.handle('bim:embedCloudCompare', async (event, a) => {
    try {
      if (process.platform !== 'win32') return { ok: false, error: 'win_only', fallbackExternal: true };
      a = a || {};
      const abs = resolveAuthorizedFile(event, String(a.path || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const cc = ccBin();
      if (!cc) return { ok: false, error: 'no_cloudcompare', needCloudCompare: true };
      const win = BrowserWindow.fromWebContents(event.sender) || (BrowserWindow.getAllWindows() || [])[0] || null;
      const parentDec = win ? parentHwndDecimal(win) : null;
      if (!parentDec) return { ok: false, error: 'no_parent_hwnd', fallbackExternal: true };
      if (!embedHelper()) return { ok: false, error: 'no_embed_helper', fallbackExternal: true };
      // v1042 КРИТИЧНО: CloudCompare сам читает LAS/LAZ/E57/PCD/PLY/PTS/XYZ. Раньше мы
      // синхронно парсили гигантский LAS -> PLY прямо в main-процессе (78 млн точек ≈ 20+ c),
      // из-за чего приложение «зависало» («не отвечает»), команды позиционирования копились,
      // а окно CloudCompare не успевало встроиться и открывалось отдельно. Теперь открываем
      // ИСХОДНЫЙ файл напрямую — старт мгновенный, main-поток не блокируется.
      const ext = path.extname(abs).toLowerCase();
      if (!CLOUD_EXT_ALLOW.has(ext)) return { ok: false, error: 'ext_not_allowed' };
      const work = abs;
      const watchDir = path.dirname(abs);
      const launchTs = Date.now();
      const CLOUD_RE = /\.(ply|las|laz|e57|pcd|pts|xyz|xyzrgb)$/i;
      let before = 0; try { before = fs.statSync(abs).mtimeMs; } catch (_) {}
      // Снимок «до»: облачные файлы в папке (ловим «Сохранить как…» под новым именем).
      const snapshot = {};
      try { for (const f of fs.readdirSync(watchDir)) { if (CLOUD_RE.test(f)) { try { snapshot[f] = fs.statSync(path.join(watchDir, f)).mtimeMs; } catch (_) {} } } } catch (_) {}
      const cp = require('child_process');
      let ch;
      try { ch = cp.spawn(cc, [work], { windowsHide: false }); }
      catch (e) { return { ok: false, error: 'cc_spawn_failed', needCloudCompare: true, fallbackExternal: true }; }
      _ccEmbedProc = ch;
      const b = a.bounds || {};
      embedSend({ cmd: 'embed', pid: ch.pid, parent: String(parentDec), x: Math.round(b.x || 0), y: Math.round(b.y || 0), w: Math.max(80, Math.round(b.w || 800)), h: Math.max(80, Math.round(b.h || 600)) });
      const code = await new Promise((resolve) => { ch.on('error', () => resolve(-1)); ch.on('close', (c) => resolve(c)); });
      _ccEmbedProc = null;
      try { embedSend({ cmd: 'release' }); } catch (_) {}
      // 1) Тот же файл перезаписан (Ctrl+S поверх)?
      let after = before; try { after = fs.statSync(abs).mtimeMs; } catch (_) {}
      if (after > before) { grantExistingOutput(event, abs); return { ok: true, embedded: true, path: abs, changed: true, exitCode: code, outputCount: (/\.ply$/i.test(abs) ? plyVertexCount(abs) : null) }; }
      // 2) Иначе — самый свежий облачный файл в папке, созданный/изменённый после запуска.
      try {
        let newest = null, nt = launchTs - 1500;
        for (const f of fs.readdirSync(watchDir)) {
          if (!CLOUD_RE.test(f)) continue;
          const fp = path.join(watchDir, f);
          let m = 0; try { m = fs.statSync(fp).mtimeMs; } catch (_) { continue; }
          const prev = snapshot[f];
          if ((prev === undefined || m > prev) && m > nt) { nt = m; newest = fp; }
        }
        if (newest) { grantExistingOutput(event, newest); return { ok: true, embedded: true, path: newest, changed: true, exitCode: code, outputCount: (/\.ply$/i.test(newest) ? plyVertexCount(newest) : null) }; }
      } catch (_) {}
      grantExistingOutput(event, abs);
      return { ok: true, embedded: true, path: abs, changed: false, exitCode: code, outputCount: null };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('bim:ccEmbedBounds', async (_e, a) => {
    try { a = a || {}; embedSend({ cmd: 'move', x: Math.round(a.x || 0), y: Math.round(a.y || 0), w: Math.max(80, Math.round(a.w || 800)), h: Math.max(80, Math.round(a.h || 600)) }); return { ok: true }; }
    catch (e) { return { ok: false }; }
  });
  ipcMain.handle('bim:ccEmbedClose', async () => {
    try { embedSend({ cmd: 'release' }); const ch = _ccEmbedProc; if (ch) { try { ch.kill(); } catch (_) {} } return { ok: true }; }
    catch (e) { return { ok: false }; }
  });

  // ---------- Геометрия облака: отклонения / меширование / регистрация / PDAL ----------
  // Отдельный Python-сайдкар (tools/pointcloud_geometry.py). deviate/register работают
  // на чистом NumPy (точнее — со SciPy), mesh требует Open3D, pdal — модуль/CLI PDAL.
  function ensureGeomScript() {
    const dst = path.join(app.getPath('userData'), 'pointcloud_geometry.py');
    const src = path.join(__dirname, 'tools', 'pointcloud_geometry.py');
    const content = fs.readFileSync(src, 'utf8');
    let need = true;
    try { if (fs.existsSync(dst) && fs.readFileSync(dst, 'utf8') === content) need = false; } catch (_) {}
    if (need) fs.writeFileSync(dst, content);
    return dst;
  }
  // Приводит вход к .ply (конвертирует LAS/LAZ/E57/… при необходимости). Возвращает {ply,tmp} или {error}.
  async function ensurePlyInput(abs, maxPoints) {
    const ext = path.extname(abs).toLowerCase();
    if (ext === '.ply') return { ply: abs, tmp: null };
    if (!CLOUD_EXT_ALLOW.has(ext)) return { error: 'ext_not_allowed' };
    const mp = Number(maxPoints) > 0 ? Number(maxPoints) : APP_CFG.DEFAULT_MAX_POINTS;
    const pr = await cloud.parseCloudFileAsync(abs, { maxPoints: mp });
    if (!pr || !pr.ok) return { error: 'parse_failed' };
    if (pr.kind && pr.kind !== 'points') return { error: 'not_points' };
    const base = workDir('geom');
    fs.mkdirSync(base, { recursive: true });
    const tmp = path.join(base, 'in-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '.ply');
    const hasColor = !!(pr.meta && pr.meta.colored) && !!(pr.col && pr.col.length);
    writePlyBinaryToDisk(tmp, pr.pos, pr.col, hasColor, {
      intensity: pr.intensity || null, classification: pr.classification || null
    });
    return { ply: tmp, tmp };
  }
  // Registration must see both inputs in the same viewer-local Y-up frame.
  // Parsing even an existing PLY is intentional: otherwise its raw world or
  // vendor coordinates bypass centring/axis conversion and produce a false ICP.
  async function ensureGeomPointInput(abs, maxPoints) {
    const ext = path.extname(abs).toLowerCase();
    if (!CLOUD_EXT_ALLOW.has(ext)) return { error: 'ext_not_allowed' };
    const mp = Number(maxPoints) > 0 ? Number(maxPoints) : APP_CFG.DEFAULT_MAX_POINTS;
    const pr = await cloud.parseCloudFileAsync(abs, { maxPoints: mp });
    if (!pr || !pr.ok) return { error: 'parse_failed', message: (pr && pr.message) || '' };
    if ((pr.kind && pr.kind !== 'points') || !pr.pos || !pr.pos.length) return { error: 'not_points' };
    const base = workDir('geom');
    fs.mkdirSync(base, { recursive: true });
    const tmp = path.join(base, 'register-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9) + '.ply');
    const hasColor = !!(pr.meta && pr.meta.colored) && !!(pr.col && pr.col.length);
    const intensity = pr.intensity || null;
    const classification = pr.classification || null;
    try {
      // pr.pos is already centred and converted to the viewer's Y-up frame.
      writePlyBinaryToDisk(tmp, pr.pos, pr.col, hasColor, {
        upAxis: 'y', coordinateFrame: 'viewer-local',
        intensity: intensity, classification: classification
      });
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      return { error: 'ply_write_failed', message: String((e && e.message) || e) };
    }
    return { ply: tmp, tmp, meta: pr.meta || {}, count: pr.count || pr.pos.length / 3,
      pos: pr.pos, col: pr.col || null, hasColor: hasColor,
      intensity: intensity, classification: classification };
  }
  function validGeomSourceTransform(meta) {
    const x = meta && meta.srcXform;
    return !!(x && (x.axis === 'zup' || x.axis === 'yup') && Array.isArray(x.t) && x.t.length >= 3 && x.t.slice(0, 3).every(Number.isFinite));
  }
  // Convert viewer-local Y-up points from one reversible source frame into another.
  // Use Float64 during the world-coordinate subtraction so UTM-scale offsets do not
  // erase millimetre changes before the result is written to the Python sidecar.
  function mapGeomPositionsToFrame(pos, sourceMeta, targetMeta) {
    if (!validGeomSourceTransform(sourceMeta) || !validGeomSourceTransform(targetMeta)) return null;
    const src = sourceMeta.srcXform, dst = targetMeta.srcXform;
    // Transform in place: registration on multi-million-point scans must not
    // allocate a second full cloud-sized array in the Electron main process.
    const out = pos;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i], y = pos[i + 1], z = pos[i + 2];
      const wx = x + src.t[0];
      const wy = src.axis === 'zup' ? -z + src.t[1] : y + src.t[1];
      const wz = src.axis === 'zup' ? y + src.t[2] : z + src.t[2];
      if (dst.axis === 'zup') {
        out[i] = wx - dst.t[0];
        out[i + 1] = wz - dst.t[2];
        out[i + 2] = -(wy - dst.t[1]);
      } else {
        out[i] = wx - dst.t[0];
        out[i + 1] = wy - dst.t[1];
        out[i + 2] = wz - dst.t[2];
      }
    }
    return out;
  }
  function writeGeomPointInput(input, pos, frameName) {
    if (!input || !input.tmp || !pos) return false;
    writePlyBinaryToDisk(input.tmp, pos, input.col, input.hasColor, {
      upAxis: 'y', coordinateFrame: frameName || 'comparison-viewer-local',
      intensity: input.intensity || null, classification: input.classification || null
    });
    input.pos = pos;
    return true;
  }
  function geomDefaultOut(abs, suffix) {
    const b = path.basename(abs).replace(/\.[^.]+$/, '');
    const dir = path.dirname(abs);
    let outp = path.join(dir, b + suffix);
    try { fs.accessSync(dir, fs.constants.W_OK); }
    catch (_) { const ub = workDir('geom'); fs.mkdirSync(ub, { recursive: true }); outp = path.join(ub, b + suffix); }
    return outp;
  }
  ipcMain.handle('bim:geomStatus', async () => {
    try {
      const py = pythonBin();
      if (!py) return { ok: true, python: false, numpy: false, scipy: false, open3d: false, pdal: false, cloudCompare: !!ccBin() };
      const script = ensureGeomScript();
      const r = await runPyClean(py, script, { mode: 'status' });
      return { ok: true, python: true, pythonBin: py, numpy: !!(r && r.numpy), scipy: !!(r && r.scipy), open3d: !!(r && r.open3d), pdal: !!(r && r.pdal), pyVersion: (r && r.python) || null, cloudCompare: !!ccBin() };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  // r217: фотореалистичный 3DGS-вьюер (SuperSplat, встроенный HTML со сплатами).
  ipcMain.handle('bim:openSplat', async () => {
    try {
      const cand = [path.join(__dirname, 'resources', 'splat', 'fasad-3dgs.html'), path.join(process.resourcesPath || '', 'splat', 'fasad-3dgs.html')];
      let file = '';
      for (const c of cand) { try { if (c && fs.existsSync(c)) { file = c; break; } } catch (_) {} }
      if (!file) return { ok: false, message: '3DGS-файл не найден в сборке' };
      const win = new BrowserWindow({ width: 2560, height: 1440, title: 'BIM Twin — Lixel Studio 4.0: 3DGS (фотореализм)', backgroundColor: '#0b0d10', autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false, webgl: true, backgroundThrottling: false } });
      try { win.maximize(); } catch (_) {}
      try { win.setMenuBarVisibility(false); } catch (_) {}
      // r222: фон-небо (equirect JPEG рядом с вьюером) — как дневное небо в референсах Lixel Studio.
      win.loadFile(file, { query: { skybox: 'sky.jpg' } }).catch((e) => { try { win.destroy(); } catch (_) {} });
      return { ok: true, path: file };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // r222: чтение встроенного 3DGS-пакета для показа фотореализма прямо в окне приложения.
  const SPLAT_BUNDLES = { 'fasad-3dgs': 'fasad-3dgs.splat', 'cloud-splats': 'cloud-splats.splat' };
  ipcMain.handle('bim:readSplatBundle', async (_e, which) => {
    try {
      const bases = [path.join(__dirname, 'resources', 'splat'), path.join(process.resourcesPath || '', 'splat')];
      const want = SPLAT_BUNDLES[String(which || 'fasad-3dgs')] || SPLAT_BUNDLES['fasad-3dgs'];
      const variants = [want, 'fasad-3dgs.splat', 'fasad-3dgs.ply'];
      let file = '', name = '';
      for (const b of bases) {
        for (const v of variants) {
          try { const c = path.join(b, v); if (fs.existsSync(c)) { file = c; name = v; break; } } catch (_) {}
        }
        if (file) break;
      }
      if (!file) return { ok: false, message: 'пакет сплэтов не найден в сборке (' + want + ')' };
      const st = await fs.promises.stat(file);
      const buf = await fs.promises.readFile(file);
      return { ok: true, name, size: st.size, base64: buf.toString('base64') };
    } catch (e) { return { ok: false, message: String((e && e.message) || e) }; }
  });
  // r205: автоматическая установка Python+Open3D при первом запуске (без консоли и кликов).
  let _pyDepsPromise = null;
  ipcMain.handle('bim:ensurePyDeps', async (event) => {
    if (_pyDepsPromise) return _pyDepsPromise;
    _pyDepsPromise = (async () => {
      try {
        const send = (line) => { try { if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('bim:pySetupProgress', { line: String(line).slice(0, 300) }); } catch (_) {} };
        const status = async () => {
          const py = pythonBin();
          if (!py) return { python: false, open3d: false };
          const st = await runPyClean(py, ensureGeomScript(), { mode: 'status' });
          return { python: true, open3d: !!(st && st.open3d), numpy: !!(st && st.numpy), scipy: !!(st && st.scipy) };
        };
        const before = await status();
        if (before.open3d) return { ok: true, ready: true, open3d: true, python: true };
        send('Ищу установщик Python/Open3D…');
        let ps1 = '';
        for (const c of [path.join(process.resourcesPath || '', 'setup-python.ps1'), path.join(__dirname, 'scripts', 'setup-python.ps1'), path.join(__dirname, 'resources', 'setup-python.ps1')]) {
          try { if (c && fs.existsSync(c)) { ps1 = c; break; } } catch (_) {}
        }
        if (!ps1) return { ok: false, error: 'no_setup_script', open3d: false };
        let wheels = '';
        for (const w of [path.join(process.resourcesPath || '', 'wheels'), path.join(path.dirname(ps1), 'wheels')]) {
          try { if (w && fs.existsSync(w)) { wheels = w; break; } } catch (_) {}
        }
        send('Скачиваю изолированный Python 3.12 + Open3D… это займёт несколько минут');
        const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1];
        if (wheels) args.push('-Wheels', wheels);
        const ch = require('child_process').spawn('powershell.exe', args, { windowsHide: true, env: Object.assign({}, process.env, { PYTHONUTF8: '1' }) });
        let tail = '';
        const onData = (d) => {
          const text = String(d || '');
          tail = (tail + text).slice(-4000);
          for (const ln of text.split(/\r?\n/)) {
            const s = ln.trim();
            if (s && /Downloading|Installing|Already|Done|Failed|pip|Python/i.test(s)) send(s);
          }
        };
        ch.stdout.on('data', onData); ch.stderr.on('data', onData);
        const code = await new Promise((res) => { const t = setTimeout(() => { try { ch.kill(); } catch (_) {} res(-1); }, 30 * 60 * 1000); ch.on('close', (c) => { clearTimeout(t); res(c); }); ch.on('error', () => { clearTimeout(t); res(-2); }); });
        _pyBinCache = undefined;
        const after = await status();
        send(after.open3d ? 'Готово: Open3D установлен.' : 'Установка завершилась без Open3D.');
        return { ok: !!after.open3d, ready: !!after.open3d, open3d: !!after.open3d, numpy: !!after.numpy, scipy: !!after.scipy, exitCode: code, message: after.open3d ? 'Open3D установлен' : (tail || 'Не удалось установить Open3D') };
      } catch (e) { return { ok: false, error: String((e && e.message) || e), open3d: false }; }
    })();
    try { return await _pyDepsPromise; } finally { _pyDepsPromise = null; }
  });
  ipcMain.handle('bim:deviation', async (event, a) => {
    const tmps = [];
    try {
      a = a || {};
      const refAbs = resolveAuthorizedFile(event, String(a.reference || ''), CLOUD_EXT_ALLOW);
      const cmpAbs = resolveAuthorizedFile(event, String(a.compared || ''), CLOUD_EXT_ALLOW);
      if (!refAbs || !cmpAbs) return { ok: false, error: 'path_not_authorized' };
      const py = pythonBin(); if (!py) return { ok: false, error: 'no_python', needPython: true };
      const ri = await ensureGeomPointInput(refAbs, a.maxPoints);
      if (ri.error) return { ok: false, error: ri.error, message: ri.message || '' };
      if (ri.tmp) tmps.push(ri.tmp);
      const ci = await ensureGeomPointInput(cmpAbs, a.maxPoints);
      if (ci.error) return { ok: false, error: ci.error, message: ci.message || '' };
      if (ci.tmp) tmps.push(ci.tmp);
      const G = require('./renderer/georef');
      const crsStatus = G.compareCrsWkt(
        (ri.meta && ri.meta.crsWkt) || null,
        (ci.meta && ci.meta.crsWkt) || null
      );
      const referenceHasTransform = validGeomSourceTransform(ri.meta);
      const comparedHasTransform = validGeomSourceTransform(ci.meta);
      const frameCheck = {
        crsStatus: crsStatus,
        referenceHasTransform: referenceHasTransform,
        comparedHasTransform: comparedHasTransform,
        targetOutputIsGeoreferenced: comparedHasTransform
      };
      if (crsStatus === 'different') {
        return { ok: false, error: 'crs_mismatch', frameCheck: frameCheck };
      }
      if ((crsStatus !== 'same' || !referenceHasTransform || !comparedHasTransform) && a.confirmFrame !== true) {
        return { ok: false, error: 'frame_confirmation_required', needFrameConfirmation: true, frameCheck: frameCheck };
      }
      const referenceInCompared = mapGeomPositionsToFrame(ri.pos, ri.meta, ci.meta);
      if (referenceInCompared) writeGeomPointInput(ri, referenceInCompared, 'compared-viewer-local');
      let out = String(a.output || '');
      if (out) {
        out = resolveAuthorizedOutput(event, out);
        if (!out) return { ok: false, error: 'output_path_not_authorized' };
      } else out = geomDefaultOut(cmpAbs, '_deviation.ply');
      const normPath = p => {
        const resolved = path.resolve(String(p));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      if (normPath(out) === normPath(refAbs) || normPath(out) === normPath(cmpAbs)) {
        return { ok: false, error: 'output_overwrites_input' };
      }
      const script = ensureGeomScript();
      const comparedFrame = comparedHasTransform ? {
        axis: ci.meta.srcXform.axis,
        t: ci.meta.srcXform.t.slice(0, 3)
      } : null;
      const r = await runPyClean(py, script, {
        mode: 'deviate', reference: ri.ply, compared: ci.ply, output: out,
        maxDist: a.maxDist, voxel: a.voxel, signed: !!a.signed,
        comparedFrame: comparedFrame,
        outputCrsWkt: comparedFrame ? ((ci.meta && ci.meta.crsWkt) || null) : null
      });
      if (r && r.ok) {
        if (r.path) grantExistingOutput(event, r.path);
        r.frameCheck = frameCheck;
        r.outputFrame = comparedFrame ? 'target-source' : 'target-viewer-local';
        r.outputCrsWkt = comparedFrame ? ((ci.meta && ci.meta.crsWkt) || null) : null;
      }
      return r;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    finally { for (const t of tmps) { try { fs.unlinkSync(t); } catch (_) {} } }
  });
  ipcMain.handle('bim:registerClouds', async (event, a) => {
    const tmps = [];
    try {
      a = a || {};
      const srcAbs = resolveAuthorizedFile(event, String(a.source || ''), CLOUD_EXT_ALLOW);
      const tgtAbs = resolveAuthorizedFile(event, String(a.target || ''), CLOUD_EXT_ALLOW);
      if (!srcAbs || !tgtAbs) return { ok: false, error: 'path_not_authorized' };
      const py = pythonBin(); if (!py) return { ok: false, error: 'no_python', needPython: true };
      const si = await ensureGeomPointInput(srcAbs, a.maxPoints);
      if (si.error) return { ok: false, error: si.error, message: si.message || '' };
      if (si.tmp) tmps.push(si.tmp);
      const ti = await ensureGeomPointInput(tgtAbs, a.maxPoints);
      if (ti.error) return { ok: false, error: ti.error, message: ti.message || '' };
      if (ti.tmp) tmps.push(ti.tmp);
      const G = require('./renderer/georef');
      const crsStatus = G.compareCrsWkt(
        (si.meta && si.meta.crsWkt) || null,
        (ti.meta && ti.meta.crsWkt) || null
      );
      const sourceHasTransform = validGeomSourceTransform(si.meta);
      const targetHasTransform = validGeomSourceTransform(ti.meta);
      const frameCheck = {
        crsStatus: crsStatus,
        sourceHasTransform: sourceHasTransform,
        targetHasTransform: targetHasTransform,
        targetOutputIsGeoreferenced: targetHasTransform
      };
      if (crsStatus === 'different') {
        return { ok: false, error: 'crs_mismatch', frameCheck: frameCheck };
      }
      if ((crsStatus !== 'same' || !sourceHasTransform || !targetHasTransform) && a.confirmFrame !== true) {
        return { ok: false, error: 'frame_confirmation_required', needFrameConfirmation: true, frameCheck: frameCheck };
      }
      const sourceInTarget = mapGeomPositionsToFrame(si.pos, si.meta, ti.meta);
      if (sourceInTarget) writeGeomPointInput(si, sourceInTarget, 'target-viewer-local');
      let out = String(a.output || '');
      if (out) {
        out = resolveAuthorizedOutput(event, out);
        if (!out) return { ok: false, error: 'output_path_not_authorized' };
      } else out = geomDefaultOut(srcAbs, '_registered.ply');
      const normPath = p => {
        const resolved = path.resolve(String(p));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      if (normPath(out) === normPath(srcAbs) || normPath(out) === normPath(tgtAbs)) {
        return { ok: false, error: 'output_overwrites_input' };
      }
      const script = ensureGeomScript();
      const targetTransform = targetHasTransform ? {
        axis: ti.meta.srcXform.axis,
        t: ti.meta.srcXform.t.slice(0, 3)
      } : null;
      const r = await runPyClean(py, script, {
        mode: 'register', source: si.ply, target: ti.ply, output: out,
        voxel: a.voxel, threshold: a.threshold, maxIter: a.maxIter,
        targetFrame: targetTransform,
        outputCrsWkt: targetTransform ? ((ti.meta && ti.meta.crsWkt) || null) : null
      });
      if (r && r.ok) {
        if (r.path) grantExistingOutput(event, r.path);
        r.frameCheck = frameCheck;
        r.outputFrame = targetTransform ? 'target-source' : 'target-viewer-local';
        r.outputCrsWkt = targetTransform ? ((ti.meta && ti.meta.crsWkt) || null) : null;
      }
      return r;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    finally { for (const t of tmps) { try { fs.unlinkSync(t); } catch (_) {} } }
  });
  ipcMain.handle('bim:meshCloud', async (event, a) => {
    const tmps = [];
    try {
      a = a || {};
      const abs = resolveAuthorizedFile(event, String(a.path || ''), CLOUD_EXT_ALLOW);
      if (!abs) return { ok: false, error: 'path_not_authorized' };
      const py = pythonBin(); if (!py) return { ok: false, error: 'no_python', needPython: true };
      const pi = await ensureGeomPointInput(abs, a.maxPoints);
      if (pi.error) return { ok: false, error: pi.error, message: pi.message || '' };
      if (pi.tmp) tmps.push(pi.tmp);
      let out = String(a.output || '');
      if (out) {
        out = resolveAuthorizedOutput(event, out);
        if (!out) return { ok: false, error: 'output_path_not_authorized' };
      } else out = geomDefaultOut(abs, '_mesh.ply');
      const normPath = p => {
        const resolved = path.resolve(String(p));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      if (normPath(out) === normPath(abs)) return { ok: false, error: 'output_overwrites_input' };
      const script = ensureGeomScript();
      // r204: меш — визуальный слой; оставляем его в координатах вьюера (Y-up). Если вернуть
      // «source» (Z-up), просмотрщик получает меш в другой СК и показывает пустоту.
      const inputFrame = null;
      const r = await runPyClean(py, script, {
        mode: 'mesh', input: pi.ply, output: out, method: a.method || 'poisson',
        depth: a.depth, voxel: a.voxel, trim: a.trim,
        autoCrop: a.autoCrop !== false, cropVoxel: a.cropVoxel, cropFrac: a.cropFrac,
        inputFrame: inputFrame,
        outputCrsWkt: inputFrame ? ((pi.meta && pi.meta.crsWkt) || null) : null
      });
      if (r && r.ok) {
        if (r.path) grantExistingOutput(event, r.path);
        r.outputFrame = inputFrame ? 'source' : 'viewer-local';
        r.outputCrsWkt = inputFrame ? ((pi.meta && pi.meta.crsWkt) || null) : null;
      }
      return r;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    finally { for (const t of tmps) { try { fs.unlinkSync(t); } catch (_) {} } }
  });
  ipcMain.handle('bim:pdalRun', async (event, a) => {
    const temporaryOutputs = [];
    try {
      a = vArgs(a);
      const pipelinePath = resolveAuthorizedFile(event, String(a.pipelinePath || ''), new Set(['.json']));
      if (!pipelinePath) return { ok: false, error: 'path_not_authorized' };
      const pipelineStat = fs.statSync(pipelinePath);
      if (!pipelineStat.isFile()) return { ok: false, error: 'not_file' };
      if (pipelineStat.size > MAX_PIPELINE_BYTES) return { ok: false, error: 'pdal_pipeline_too_large' };

      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(pipelinePath, 'utf8')); }
      catch (_) { return { ok: false, error: 'pdal_pipeline_invalid_json' }; }
      const policy = inspectPdalPipeline(parsed);
      const py = pythonBin();
      if (!py) return { ok: false, error: 'no_python', needPython: true };

      const sender = ipcSender(event);
      if (!sender) return { ok: false, error: 'invalid_sender' };
      let owner = null;
      try { owner = BrowserWindow.fromWebContents(sender); } catch (_) {}
      const pipelineDirectory = path.dirname(pipelinePath);
      const committedOutputs = [];

      for (const slot of policy.files) {
        if (slot.kind === 'input') {
          const options = {
            title: `PDAL · выберите вход для ${slot.type}`,
            defaultPath: path.join(pipelineDirectory, slot.suggestedName),
            properties: ['openFile']
          };
          const picked = owner
            ? await dialog.showOpenDialog(owner, options)
            : await dialog.showOpenDialog(options);
          if (!picked || picked.canceled || !picked.filePaths || !picked.filePaths[0]) {
            return { ok: false, canceled: true };
          }
          bindPdalFile(policy, slot.id, canonicalExistingFile(fs, picked.filePaths[0]));
          continue;
        }

        const options = {
          title: `PDAL · сохраните результат ${slot.type}`,
          defaultPath: path.join(pipelineDirectory, slot.suggestedName)
        };
        const picked = owner
          ? await dialog.showSaveDialog(owner, options)
          : await dialog.showSaveDialog(options);
        if (!picked || picked.canceled || !picked.filePath) return { ok: false, canceled: true };
        const target = canonicalPlannedFile(fs, picked.filePath);
        const targetKey = process.platform === 'win32' ? target.toLowerCase() : target;
        if (temporaryOutputs.some(item =>
          (process.platform === 'win32' ? item.target.toLowerCase() : item.target) === targetKey
        )) {
          throw new Error('pdal_duplicate_output_path');
        }
        const extension = path.extname(target);
        const stem = path.basename(target, extension);
        const temporary = path.join(
          path.dirname(target),
          `.${stem}.pdal-${crypto.randomBytes(10).toString('hex')}${extension}`
        );
        bindPdalFile(policy, slot.id, temporary);
        temporaryOutputs.push({ temporary, target, backup: null, committed: false });
      }

      const safePipeline = assertPdalFilesBound(policy);
      const script = ensureGeomScript();
      const result = await runPyClean(py, script, {
        mode: 'pdal',
        pipeline: safePipeline,
        output: temporaryOutputs[0] ? temporaryOutputs[0].temporary : null
      });
      if (!result || !result.ok) return result;

      for (const output of temporaryOutputs) {
        const outputStat = fs.statSync(output.temporary);
        if (!outputStat.isFile()) throw new Error('pdal_output_not_file');
      }
      try {
        for (const output of temporaryOutputs) {
          if (fs.existsSync(output.target)) {
            output.backup = `${output.target}.pdal-backup-${crypto.randomBytes(8).toString('hex')}`;
            fs.renameSync(output.target, output.backup);
          }
          fs.renameSync(output.temporary, output.target);
          output.committed = true;
          committedOutputs.push(output.target);
        }
      } catch (error) {
        for (const output of temporaryOutputs.slice().reverse()) {
          try { if (output.committed && fs.existsSync(output.target)) fs.unlinkSync(output.target); } catch (_) {}
          try { if (output.backup && fs.existsSync(output.backup)) fs.renameSync(output.backup, output.target); } catch (_) {}
        }
        throw error;
      }
      for (const output of temporaryOutputs) {
        try { if (output.backup) fs.unlinkSync(output.backup); } catch (_) {}
        grantExistingOutput(event, output.target);
      }
      result.output = committedOutputs[0] || null;
      result.outputs = committedOutputs;
      return result;
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    finally {
      for (const output of temporaryOutputs) {
        try { if (output.temporary && fs.existsSync(output.temporary)) fs.unlinkSync(output.temporary); } catch (_) {}
      }
    }
  });

  ipcMain.handle('bim:uploadDocument', (_e, a) => {
    a = vArgs(a);
    const roomId = vId(a.roomId);
    const elementId = a.elementId == null ? null : vId(a.elementId);
    const { file, size } = saveUpload(a.name, a.base64);
    // F1: если в этом же помещении/элементе уже есть загруженный документ с таким именем — создаём новую версию
    const data = store.getData();
    const room = (data.rooms || []).find(r => r.id === roomId);
    const existing = room && (room.documents || []).find(d => d.name === a.name && (d.element_id || null) === elementId && d.is_upload);
    if (existing) {
      const versions = Array.isArray(existing.versions) ? existing.versions.slice() : [];
      const curLabel = existing.version || 'v1';
      if (!versions.some(v => v.v === curLabel)) versions.push({ v: curLabel, file: existing.file, date: existing.date });
      const nextNum = versions.reduce((m, v) => Math.max(m, parseInt(String(v.v).replace(/\D/g, ''), 10) || 0), 0) + 1;
      versions.push({ v: 'v' + nextNum, file, date: new Date().toISOString().slice(0, 10) });
      return store.updateDocument(existing.id, { file, mime: a.mime || existing.mime, size, version: 'v' + nextNum, date: new Date().toISOString().slice(0, 10), versions });
    }
    return store.createDocument({ room_id: roomId, element_id: elementId, type: a.type || 'документ', name: a.name, author: a.author || '', file, mime: a.mime || '', size, is_upload: 1, version: 'v1', versions: [] });
  });
  ipcMain.handle('bim:uploadModel', (event, a) => {
    a = vArgs(a);
    const source = a.srcPath ? resolveAuthorizedFile(event, String(a.srcPath), PICKED_EXT_ALLOW) : null;
    if (a.srcPath && !source) throw new Error('path_not_authorized');
    const { file, size } = source ? saveUploadFromPath(a.name, source) : saveUpload(a.name, a.base64);
    return store.attachModel(vId(a.roomId), { name: a.name, file, mime: a.mime || '', size, is_upload: 1 });
  });

  ipcMain.handle('bim:updateProject', (_e, patch) => store.updateProject(vPatch(patch)));
  ipcMain.handle('bim:createFloor', (_e, patch) => store.createFloor(vPatch(patch)));
  ipcMain.handle('bim:updateFloor', (_e, a) => { a = vArgs(a); return store.updateFloor(vId(a.id), vPatch(a.patch)); });
  ipcMain.handle('bim:deleteFloor', (_e, id) => store.deleteFloor(vId(id)));
  ipcMain.handle('bim:createRoom', (_e, a) => { a = vArgs(a); return store.createRoom(vId(a.floorId), vPatch(a.patch)); });
  ipcMain.handle('bim:updateRoom', (_e, a) => { a = vArgs(a); return store.updateRoom(vId(a.id), vPatch(a.patch)); });
  ipcMain.handle('bim:deleteRoom', (_e, id) => store.deleteRoom(vId(id)));
  ipcMain.handle('bim:createElement', (_e, a) => { a = vArgs(a); return store.createElement(vId(a.roomId), vPatch(a.patch)); });
  ipcMain.handle('bim:updateElement', (_e, a) => { a = vArgs(a); return store.updateElement(vId(a.id), vPatch(a.patch)); });
  ipcMain.handle('bim:deleteElement', (_e, id) => store.deleteElement(vId(id)));
  ipcMain.handle('bim:createDocument', (_e, patch) => store.createDocument(vDocumentPatch(patch)));
  ipcMain.handle('bim:updateDocument', (_e, a) => { a = vArgs(a); return store.updateDocument(vId(a.id), vDocumentPatch(a.patch)); });
  ipcMain.handle('bim:deleteDocument', (_e, id) => store.deleteDocument(vId(id)));

  ipcMain.handle('bim:importIFC', async (_e, a) => {
    a = vArgs(a);
    const text = decodeBase64Strict(vStr(a.base64), MAX_DOCUMENT_WRITE_BYTES).toString('utf8');
    const wres = await runIfcWorker(text);
    const parsed = (wres && wres.ok) ? wres.parsed : parseIFC(text); // фолбэк на синхронный разбор
    return linkIFC(parsed, a.targetRoomId);
  });

  ipcMain.handle('bim:analyzeRoom', (_e, roomId) => analyzeRoom(vId(roomId)));
  ipcMain.handle('bim:analyzeAll', () => analyzeAllRooms());
  ipcMain.handle('bim:analyzeDocument', (_e, docId) => {
    const data = store.getData();
    let room = null;
    for (const r of (data.rooms || [])) if ((r.documents || []).some(d => d.id === docId)) { room = r; break; }
    return room ? analyzeRoom(room.id) : { ok: false, error: 'doc_not_found' };
  });
  ipcMain.handle('bim:updateFinding', (_e, a) => { a = vArgs(a); return store.updateFinding(vId(a.id), vPatch(a.patch)); });
  ipcMain.handle('bim:addFindingComment', (_e, a) => { a = vArgs(a); return store.addFindingComment(vId(a.id), a.comment); });
  ipcMain.handle('bim:getSettings', () => publicSettings(readSettings()));
  ipcMain.handle('bim:setSettings', (_e, patch) => {
    patch = Object.assign({}, vPatch(patch) || {});
    for (const k of ['projectDirs', 'lastProjectParent', 'cacheRoot']) delete patch[k];   // ревизия 38: пути хранения — только через диалог выбора папки
    const saved = store.updateSettings ? store.updateSettings(encryptSettingsPatch(vPatch(patch))) : {};
    return publicSettings(revealSettings(saved, settingsSafeStorage()));
  });

  // Phase E: app info, data paths, updates
  ipcMain.handle('bim:getVersion', () => { try { return app.getVersion(); } catch (e) { return '0.0.0'; } });
  ipcMain.handle('bim:getPaths', () => {
    const p = {};
    try { p.userData = app.getPath('userData'); } catch (e) {}
    try { p.documents = app.getPath('documents'); } catch (e) {}
    p.uploads = store && store.uploadsDir ? store.uploadsDir : null;
    p.store = store && store.storePath ? store.storePath : null;
    p.mode = MODE;
    return p;
  });
  ipcMain.handle('bim:openPath', async (event, p) => {
    try {
      if (!ipcSender(event) || typeof p !== 'string' || !p) {
        return { ok: false, error: 'path_not_authorized' };
      }
      const allowed = [];
      const addKnown = (candidate) => {
        if (!candidate) return;
        try { allowed.push(canonicalExistingDirectory(fs, candidate)); return; } catch (_) {}
        try { allowed.push(canonicalExistingFile(fs, candidate)); } catch (_) {}
      };
      try { addKnown(app.getPath('userData')); } catch (_) {}
      try { addKnown(app.getPath('documents')); } catch (_) {}
      addKnown(store && store.uploadsDir);
      addKnown(store && store.storePath);

      let requested = null;
      try { requested = canonicalExistingDirectory(fs, p); }
      catch (_) { try { requested = canonicalExistingFile(fs, p); } catch (_) {} }
      const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
      if (!requested || !allowed.some(candidate => key(candidate) === key(requested))) {
        return { ok: false, error: 'path_not_authorized' };
      }
      const openError = await shell.openPath(requested);
      return openError ? { ok: false, error: openError } : { ok: true };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  ipcMain.handle('bim:checkUpdates', async () => checkForUpdates());

  // Кастомные кнопки окна (frameless-режим)
  ipcMain.on('bim:win:min', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.minimize(); });
  ipcMain.on('bim:win:max', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) { if (w.isMaximized()) w.unmaximize(); else w.maximize(); } });
  ipcMain.on('bim:win:close', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });
  // v1156 — рендерер сообщает о несохранённых правках; при закрытии окна спросим сохранить.
  ipcMain.on('bim:setDirty', (e, v) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.__bimDirty = !!v; });
  ipcMain.on('bim:setProjectDirty', (e, v) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.__bimProjectDirty = !!v; });
  ipcMain.on('bim:closeConfirmed', (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) { w.__bimDirty = false; w.__bimProjectDirty = false; w.__allowClose = true; w.close(); } });

  ipcMain.handle('bim:exportBackup', () => {
    const json = store.exportBackup();
    const p = path.join(app.getPath('userData'), 'backup-' + Date.now() + '.json');
    fs.writeFileSync(p, json);
    return p;
  });
  ipcMain.handle('bim:importBackup', (_e, json) => store.importBackup(json));

  // ---- Phase D1: projects ----
  ipcMain.handle('bim:listProjects', () => store.listProjects());
  // ревизия 38: { folderParent } — место для папки проекта (выбрано в диалоге или предложено программой)
  ipcMain.handle('bim:createProject', (_e, patch) => {
    patch = Object.assign({}, vPatch(patch) || {});
    const parentReq = patch.folderParent; delete patch.folderParent;
    const parent = parentReq == null || parentReq === '' ? null : allowedProjectParent(String(parentReq));
    if (parentReq && !parent) throw new Error('папка проекта не выбрана в диалоге');
    const p = store.createProject(patch);
    if (p && p.id && parent) {
      try { const dir = assignProjectDir(p.id, parent, p.name); return Object.assign({}, p, { folder: dir }); }
      catch (e) { return Object.assign({}, p, { folderError: String((e && e.message) || e) }); }
    }
    return p;
  });
  ipcMain.handle('bim:switchProject', (_e, id) => store.switchProject(vId(id)));
  ipcMain.handle('bim:deleteProject', (_e, id) => {
    const r = store.deleteProject(vId(id));
    // ревизия 38: забываем путь папки проекта; сами файлы на диске не удаляются
    try { const s = store.getSettings() || {}; if (s.projectDirs && s.projectDirs[id]) { const m = Object.assign({}, s.projectDirs); delete m[id]; store.updateSettings({ projectDirs: m }); } } catch (_) {}
    return r;
  });
  // ревизия 30: стартовый экран — свойства любого проекта и копия его структуры
  ipcMain.handle('bim:editProject', (_e, a) => { a = vArgs(a); return store.editProject(vId(a.id), vProjectCard(a.patch, false)); });
  ipcMain.handle('bim:duplicateProject', (_e, a) => { a = vArgs(a); return store.duplicateProject(vId(a.id), vProjectCard(a.patch || {}, true)); });
  ipcMain.handle('bim:getProjectState', (_e, projectId) => store.getProjectState(projectId ? vId(projectId) : undefined));
  ipcMain.handle('bim:saveProjectState', (_e, a) => {
    a = vArgs(a);
    const revision = a.expectedRevision == null ? undefined : Number(a.expectedRevision);
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) throw new Error('invalid expectedRevision');
    const operation = a.operation == null ? null : vPatch(a.operation);
    const appVersion = a.appVersion == null ? app.getVersion() : vStr(a.appVersion);
    try {
      return store.saveProjectState(vPatch(a.state), {
        projectId: a.projectId ? vId(a.projectId) : undefined,
        expectedRevision: revision,
        operation: operation,
        appVersion: appVersion
      });
    } catch (error) {
      if (error && error.code === 'REVISION_CONFLICT') {
        return { ok: false, error: 'REVISION_CONFLICT', currentRevision: error.currentRevision };
      }
      throw error;
    }
  });
  ipcMain.handle('bim:undoProjectState', (_e, a) => {
    a = a == null ? {} : vArgs(a);
    return store.undoProjectState({
      projectId: a.projectId ? vId(a.projectId) : undefined,
      expectedRevision: a.expectedRevision == null ? undefined : Number(a.expectedRevision),
      appVersion: app.getVersion()
    });
  });
  ipcMain.handle('bim:redoProjectState', (_e, a) => {
    a = a == null ? {} : vArgs(a);
    return store.redoProjectState({
      projectId: a.projectId ? vId(a.projectId) : undefined,
      expectedRevision: a.expectedRevision == null ? undefined : Number(a.expectedRevision),
      appVersion: app.getVersion()
    });
  });
  ipcMain.handle('bim:listProjectRevisions', (_e, projectId) => store.listProjectRevisions(projectId ? vId(projectId) : undefined));
  ipcMain.handle('bim:recordProjectOperation', (_e, a) => {
    a = vArgs(a);
    return store.recordOperation(Object.assign({}, vPatch(a), { appVersion: a.appVersion || app.getVersion() }), a.projectId ? vId(a.projectId) : undefined);
  });
  ipcMain.handle('bim:listProjectOperations', (_e, a) => {
    a = a == null ? {} : vArgs(a);
    return store.listOperations(a.limit, a.projectId ? vId(a.projectId) : undefined);
  });
  ipcMain.handle('bim:saveProjectClassification', async (event, a) => {
    a = vArgs(a);
    if (!store || !store.projectAssets) throw new Error('project asset storage is unavailable');
    const projectId = a.projectId ? vId(a.projectId) : store.getData().project.id;
    const cloudId = vId(a.cloudId);
    const expectedRevision = a.expectedRevision == null ? undefined : Number(a.expectedRevision);
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new Error('invalid expectedRevision');
    const before = store.getProjectState(projectId);
    if (expectedRevision !== undefined && before.revision !== expectedRevision) {
      return { ok: false, error: 'REVISION_CONFLICT', currentRevision: before.revision };
    }
    let sourceHash = a.sourceHash == null ? null : String(a.sourceHash).replace(/^sha256:/i, '').toLowerCase();
    const sourcePath = typeof a.sourcePath === 'string'
      ? resolveAuthorizedFile(event, a.sourcePath, CLOUD_EXT_ALLOW)
      : null;
    if (!sourceHash && sourcePath) {
      try { sourceHash = await sha256File(sourcePath); } catch (_) {}
    }
    const metadata = store.projectAssets.saveClassification({
      projectId,
      cloudId,
      labels: payloadBuffer(a.labels),
      pointCount: a.pointCount,
      algorithm: a.algorithm,
      parameters: a.parameters,
      sourceHash,
      sourceTransform: a.sourceTransform,
      crsWkt: a.crsWkt,
      counts: a.counts
    });
    const next = before.payload;
    const at = next.classifications.findIndex(item => item && item.cloudId === cloudId);
    if (at >= 0) next.classifications[at] = metadata;
    else next.classifications.push(metadata);
    try {
      const saved = store.saveProjectState(next, {
        projectId,
        expectedRevision: before.revision,
        appVersion: app.getVersion(),
        operation: {
          operation: a.operation === 'cloud.classify.manual' ? 'cloud.classify.manual' : 'cloud.classify.structure',
          inputHash: metadata.sourceHash,
          parameters: {
            cloudId,
            algorithm: metadata.algorithm,
            options: metadata.parameters,
            pointCount: metadata.pointCount,
            sourceTransform: metadata.sourceTransform,
            classificationSha256: metadata.asset.sha256
          },
          output: { pointCount: metadata.pointCount, counts: metadata.counts, labelSha256: metadata.asset.sha256 },
          warnings: []
        }
      });
      return { ok: true, classification: metadata, state: saved };
    } catch (error) {
      if (error && error.code === 'REVISION_CONFLICT') {
        return { ok: false, error: 'REVISION_CONFLICT', currentRevision: error.currentRevision };
      }
      throw error;
    }
  });
  ipcMain.handle('bim:clearProjectClassification', (_e, a) => {
    a = a == null ? {} : vArgs(a);
    if (!store || !store.projectAssets) throw new Error('project asset storage is unavailable');
    const projectId = a.projectId ? vId(a.projectId) : store.getData().project.id;
    const cloudId = vId(a.cloudId);
    const expectedRevision = a.expectedRevision == null ? undefined : Number(a.expectedRevision);
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
      throw new Error('invalid expectedRevision');
    }
    const before = store.getProjectState(projectId);
    if (expectedRevision !== undefined && before.revision !== expectedRevision) {
      return { ok: false, error: 'REVISION_CONFLICT', currentRevision: before.revision };
    }
    const next = before.payload;
    const classifications = Array.isArray(next.classifications) ? next.classifications : [];
    const retained = classifications.filter(item => !item || item.cloudId !== cloudId);
    const removed = classifications.length - retained.length;
    if (!removed) return { ok: true, cleared: false, state: before };
    next.classifications = retained;
    try {
      const saved = store.saveProjectState(next, {
        projectId,
        expectedRevision: before.revision,
        appVersion: app.getVersion(),
        operation: {
          operation: 'cloud.classification.clear',
          parameters: { cloudId },
          output: { removed: true },
          warnings: []
        }
      });
      // Content-addressed label bytes are intentionally retained. Old project
      // revisions/backups may still reference them; only the active pointer is cleared.
      return { ok: true, cleared: true, state: saved };
    } catch (error) {
      if (error && error.code === 'REVISION_CONFLICT') {
        return { ok: false, error: 'REVISION_CONFLICT', currentRevision: error.currentRevision };
      }
      throw error;
    }
  });
  ipcMain.handle('bim:loadProjectClassification', (_e, a) => {
    a = a == null ? {} : vArgs(a);
    if (!store || !store.projectAssets) throw new Error('project asset storage is unavailable');
    const projectId = a.projectId ? vId(a.projectId) : store.getData().project.id;
    const cloudId = vId(a.cloudId);
    const state = store.getProjectState(projectId).payload;
    const entries = (state.classifications || []).filter(item => item && item.cloudId === cloudId);
    const item = a.sha256
      ? entries.find(x => x.asset && x.asset.sha256 === String(a.sha256).toLowerCase())
      : entries[entries.length - 1];
    if (!item || !item.asset) return { ok: false, error: 'CLASSIFICATION_NOT_FOUND' };
    const loaded = store.projectAssets.loadClassification(projectId, cloudId, item.asset.sha256);
    return { ok: true, classification: item, labels: loaded.labels, sha256: loaded.sha256, bytes: loaded.bytes };
  });
  ipcMain.handle('bim:listSectionPresets', () => store.listSectionPresets());
  ipcMain.handle('bim:saveSectionPreset', (_e, preset) => store.saveSectionPreset(vPatch(preset)));
  ipcMain.handle('bim:deleteSectionPreset', (_e, id) => store.deleteSectionPreset(vId(id)));

  // ---- Phase D2: users & assignment ----
  ipcMain.handle('bim:listUsers', () => store.listUsers());
  ipcMain.handle('bim:createUser', (_e, patch) => store.createUser(vPatch(patch)));
  ipcMain.handle('bim:updateUser', (_e, a) => { a = vArgs(a); return store.updateUser(vId(a.id), vPatch(a.patch)); });
  ipcMain.handle('bim:deleteUser', (_e, id) => store.deleteUser(vId(id)));
  ipcMain.handle('bim:assignFinding', (_e, a) => { a = vArgs(a); return store.assignFinding(vId(a.id), vPatch(a.patch)); });

  // ---- Phase D3: element discussions ----
  ipcMain.handle('bim:listDiscussions', (_e, elementId) => store.listDiscussions(elementId));
  ipcMain.handle('bim:createDiscussion', (_e, patch) => store.createDiscussion(vPatch(patch)));
  ipcMain.handle('bim:addDiscussionComment', (_e, a) => { a = vArgs(a); return store.addDiscussionComment(vId(a.id), a.comment); });
  ipcMain.handle('bim:setDiscussionStatus', (_e, a) => { a = vArgs(a); return store.setDiscussionStatus(vId(a.id), vStr(a.status)); });
  ipcMain.handle('bim:deleteDiscussion', (_e, id) => store.deleteDiscussion(vId(id)));

  // ---- Phase D4: export reports ----
  ipcMain.handle('bim:exportReport', async (_e, a) => {
    const data = store.getData();
    const meta = { title: 'Отчёт по находкам', subtitle: (data.project && data.project.name) || '' };
    const scope = (a && a.scope) || { type: 'project' };
    const format = (a && a.format) || 'csv';
    const out = report.build(data, scope, format, meta);
    const dir = projectOutputDir() || defaultProjectDir();
    const res = await dialog.showSaveDialog({ title: 'Сохранить отчёт', defaultPath: path.join(dir, 'otchet-' + Date.now() + '.' + out.ext), filters: [{ name: out.ext.toUpperCase(), extensions: [out.ext] }] });
    if (res.canceled || !res.filePath) return { canceled: true };
    fs.writeFileSync(res.filePath, out.encoding === 'binary' ? out.content : Buffer.from(out.content, 'utf8'));
    return { ok: true, path: res.filePath };
  });

  // ---- Phase D5: streamed, hash-verified team sync bundle ----
  ipcMain.handle('bim:exportSync', async (event) => {
    let tempPath = null;
    try {
      const dir = projectOutputDir() || defaultProjectDir();
      const res = await dialog.showSaveDialog({
        title: 'Экспорт рабочего пространства',
        defaultPath: path.join(dir, 'workspace-' + Date.now() + '.bimsync'),
        filters: [{ name: 'BIM Sync', extensions: ['bimsync'] }]
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      let target = path.resolve(res.filePath);
      if (path.extname(target).toLowerCase() !== '.bimsync') target += '.bimsync';
      tempPath = path.join(path.dirname(target), '.' + path.basename(target) + '.tmp-' + crypto.randomBytes(12).toString('hex'));
      const summary = await writeSyncBundle(tempPath, {
        workspace: store.exportWorkspace(),
        uploadsDir: store.uploadsDir
      });
      const saved = await saveCloudOutputFromTemp(target, tempPath, {
        operation: 'workspace.sync.export',
        format: 'bimsync'
      });
      tempPath = null;
      grantExistingOutput(event, saved.path);
      return {
        ok: true,
        path: saved.path,
        sha256: saved.sha256,
        bytes: saved.bytes,
        files: summary.files,
        fileBytes: summary.fileBytes,
        format: summary.format,
        warnings: saved.warnings || []
      };
    } catch (error) {
      if (tempPath) try { fs.unlinkSync(tempPath); } catch (_) {}
      return { ok: false, error: String(error && error.message || error) };
    }
  });
  ipcMain.handle('bim:importSync', async (_e, a) => {
    let stageDir = null;
    let fileTransaction = null;
    let restoreRequired = false;
    let previousWorkspace = null;
    try {
      const res = await dialog.showOpenDialog({
        title: 'Импорт синхронизации',
        properties: ['openFile'],
        filters: [{ name: 'BIM Sync', extensions: ['bimsync', 'json'] }]
      });
      if (res.canceled || !res.filePaths[0]) return { canceled: true };
      previousWorkspace = store.exportWorkspace();
      stageDir = fs.mkdtempSync(path.join(store.uploadsDir, '.bimsync-stage-'));
      try { fs.chmodSync(stageDir, 0o700); } catch (_) {}
      const parsed = await readSyncBundleToStage(res.filePaths[0], stageDir);
      fileTransaction = installStagedFiles(parsed.files, store.uploadsDir);
      restoreRequired = true;
      const imported = store.importWorkspace(parsed.workspace, { merge: !!(a && a.merge) });
      fileTransaction.complete();
      fileTransaction = null;
      restoreRequired = false;
      return {
        ok: true,
        format: parsed.format,
        files: parsed.files.length,
        fileBytes: parsed.totalBytes,
        imported: imported || null
      };
    } catch (error) {
      if (fileTransaction) {
        try { fileTransaction.rollback(); } catch (_) {}
      }
      if (restoreRequired && previousWorkspace) {
        try { store.importWorkspace(previousWorkspace, { merge: false }); }
        catch (restoreError) {
          return {
            ok: false,
            error: String(error && error.message || error),
            restoreError: String(restoreError && restoreError.message || restoreError)
          };
        }
      }
      return { ok: false, error: String(error && error.message || error) };
    } finally {
      if (stageDir) try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  /* LCC2: нативный выбор папки через dialog */
  ipcMain.handle('lcc2:openFolder', async (event) => {
    const res = await dialog.showOpenDialog({
      title: 'Выберите LCC2-папку',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    const sender = ipcSender(event);
    if (!sender) return { canceled: false, error: 'invalid_sender' };
    const folder = fileGrants.grantExistingDirectory(sender.id, res.filePaths[0], { read: true, write: false });
    // Рекурсивно читаем все файлы
    const allFiles = [];
    function walk(dir) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of entries) {
        if (allFiles.length >= 100000) throw new Error('lcc2_file_limit_exceeded');
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); }
        else if (e.isFile()) {
          let size = 0; try { size = fs.statSync(full).size; } catch (_) {}
          allFiles.push({ name: e.name, fullPath: full, size });
        }
      }
    }
    walk(folder);
    return { canceled: false, folder, files: allFiles };
  });

  /* LCC2: чтение файла как ArrayBuffer */
  ipcMain.handle('lcc2:readFile', async (event, fullPath) => {
    const sender = ipcSender(event);
    const abs = sender ? fileGrants.resolveExistingFile(sender.id, String(fullPath || '')) : null;
    if (!abs) throw new Error('path_not_authorized');
    const stat = fs.statSync(abs);
    if (stat.size > MAX_IN_MEMORY_PICKED_BYTES) throw new Error('lcc2_file_too_large');
    const buf = fs.readFileSync(abs);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  // r184: куда инструменты P1/P2/P3 сохраняют результаты. Только папка проекта:
  //   <Project>/output/<tool>-<stamp>/ (результаты), <Project>/temp — временные с очисткой.
  // Если у проекта нет своей папки — спрашиваем у пользователя и привязываем к активному проекту.
  // Ни при каких условиях не пишем в userData/AppData приложения.
  function toolProjectFolderInfo() {
    try {
      const envDir = process.env.BIM_PROJECT_DIR;
      if (envDir && storagePaths.isAbsDir(envDir)) {
        const p = path.resolve(envDir);
        try { fs.mkdirSync(p, { recursive: true }); } catch (_) { }
        return { ok: true, path: p, own: true, root: path.dirname(p), env: true };
      }
      const inf = projectFolderInfo(false);
      if (!inf) return null;
      return { ok: inf.ok !== false, path: inf.path, own: !!inf.own, root: inf.root };
    } catch (_) { return null; }
  }
  async function chooseToolProjectFolder(event) {
    const sender = ipcSender(event);
    if (!sender) return { ok: false, error: 'нет доступа' };
    try {
      const owner = BrowserWindow.fromWebContents(sender);
      const pid = activeProjectIdFast();
      let pname = 'Проект';
      try { const p = store.listProjects().find((x) => x.id === pid); if (p && p.name) pname = p.name; } catch (_) { }
      const inf = projectFolderInfo(false);
      const opts = { title: 'Папка проекта для результатов инструментов (LAS/PLY/JSON/PDF)', defaultPath: inf && inf.path ? inf.path : undefined, properties: ['openDirectory', 'createDirectory'] };
      const r = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
      const picked = path.resolve(r.filePaths[0]);
      if (pid) {
        const dir = assignProjectDir(pid, picked, pname);
        return { ok: true, path: dir, projectDir: dir };
      }
      try { fs.mkdirSync(picked, { recursive: true }); } catch (_) { }
      return { ok: true, path: picked, projectDir: null, temporary: true };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  const toolStorageUserData = (() => { try { return app.getPath('userData'); } catch (_) { return null; } })();

  // r151: P1/P2-мост к готовым Python-инструментам (совмещение/классификация/точность).
  // Отдельный модуль, чтобы не раздувать main.js; окно получает понятные ошибки и прогресс.
  try {
    require('./p1-bridge').register({
      ipcMain, app, dialog, rootDir: __dirname, fileGrants,
      ipcSender, resolveAuthorizedFile, grantExistingOutput,
      projectFolder: toolProjectFolderInfo,
      chooseProjectFolder: chooseToolProjectFolder,
      userData: toolStorageUserData,
      setProjectDirForTests: (p) => {
        try {
          if (!storagePaths.isAbsDir(p)) return { ok: false, error: 'нужен абсолютный путь' };
          const pid = activeProjectIdFast(); if (!pid) return { ok: false, error: 'нет активного проекта' };
          const dir = assignProjectDir(pid, path.dirname(path.resolve(p)), path.basename(path.resolve(p)));
          return { ok: true, path: dir };
        } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      }
    });
  } catch (e) { console.warn('[p1-bridge] не зарегистрирован:', (e && e.message) || e); }

  // r155: P2/P3-мост — CRS/координаты, Mesh-инструменты, сохранение фрагмента клип-бокса.
  // Append-only блок; существующие обработчики не меняет.
  try {
    require('./p23-bridge').register({
      ipcMain, app, dialog, rootDir: __dirname, fileGrants,
      ipcSender, resolveAuthorizedFile, grantExistingOutput,
      projectFolder: toolProjectFolderInfo,
      chooseProjectFolder: chooseToolProjectFolder,
      userData: toolStorageUserData,
      setProjectDirForTests: (p) => {
        try {
          if (!storagePaths.isAbsDir(p)) return { ok: false, error: 'нужен абсолютный путь' };
          const pid = activeProjectIdFast(); if (!pid) return { ok: false, error: 'нет активного проекта' };
          const dir = assignProjectDir(pid, path.dirname(path.resolve(p)), path.basename(path.resolve(p)));
          return { ok: true, path: dir };
        } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      }
    });
  } catch (e) { console.warn('[p23-bridge] не зарегистрирован:', (e && e.message) || e); }
}

function safePath(keys) {
  for (const k of keys) { try { return app.getPath(k); } catch (e) {} }
  return app.getPath('userData');
}

// ---------- Phase E: auto-updates (offline-safe) ----------
let _autoUpdater = null;
function getAutoUpdater() {
  if (_autoUpdater !== null) return _autoUpdater;
  try { _autoUpdater = require('electron-updater').autoUpdater; }
  catch (e) { _autoUpdater = false; console.warn('[update] electron-updater недоступен:', e.message); }
  return _autoUpdater;
}

function setupAutoUpdate() {
  // Only meaningful for packaged, signed builds with a configured publish feed.
  if (!app.isPackaged) { console.log('[update] dev-режим: автопроверка обновлений пропущена'); return; }
  const au = getAutoUpdater();
  if (!au) return;
  try {
    if (process.env.BIMTWIN_UPDATE_URL) { try { au.setFeedURL({ provider: 'generic', url: process.env.BIMTWIN_UPDATE_URL }); } catch (e) { /* игнорируем */ } }
    au.autoDownload = false;
    au.on('update-available', (info) => { console.log('[update] доступно обновление', info && info.version); });
    au.on('update-not-available', () => { console.log('[update] обновлений нет'); });
    au.on('error', (err) => { console.warn('[update] ошибка', err && err.message); });
    au.checkForUpdates().catch((e) => console.warn('[update] проверка не удалась', e && e.message));
  } catch (e) { console.warn('[update] setup failed', e && e.message); }
}

async function checkForUpdates() {
  if (!app.isPackaged) return { ok: false, reason: 'dev', message: 'Автообновления работают только в установленной сборке.' };
  const au = getAutoUpdater();
  if (!au) return { ok: false, reason: 'no_module', message: 'Модуль обновлений не установлен (нужен онлайн-npm при сборке).' };
  try {
    const r = await au.checkForUpdates();
    const v = r && r.updateInfo && r.updateInfo.version;
    const cur = app.getVersion();
    if (v && v !== cur) return { ok: true, available: true, version: v, current: cur };
    return { ok: true, available: false, current: cur };
  } catch (e) {
    return { ok: false, reason: 'network', message: 'Не удалось проверить обновления: ' + (e && e.message || e) };
  }
}
