'use strict';
/*
 * pipeline-auto/detect.js — инвентаризация папки скана.
 *
 * Что ищем (по приоритету для плана разбирает plan.js):
 *   1) уже обработанные данные как ФАЙЛЫ — их не нужно ни пересчитывать, ни запускать чем-либо:
 *      • map.las / map*.las в корне и на 1–2 уровня вглубь;
 *      • родное облако map_potree (metadata.oct/json + octree.bin), project_data/model — конвертируются
 *        своим potree2las.js в LAS 1:1 по точкам и цвету;
 *   2) сырые данные: .xbin (лидар + кадры камер), project_data/poses.csv (траектория);
 *   3) сырое облако лидара (LAS, собранный из .xbin ранее) — его можно дочистить своим пайплайном.
 *
 * Никакой Lixel не запускается: processed-файлы читаются как данные.
 */
const fs = require('node:fs');
const path = require('node:path');

const CL_EXT = { '.las': 0, '.laz': 1, '.e57': 2, '.ply': 3, '.pcd': 4 };
const RGB_OFF = { 2: 20, 3: 28, 5: 28, 7: 30, 8: 30, 10: 30 };
const T_OFF = { 1: 20, 3: 20, 4: 20, 5: 20, 6: 22, 7: 22, 8: 22, 9: 22, 10: 22 };
const POTREE_META = /^(metadata\.(oct|json)|hierarchy\.bin)$/i;
const POSES_RE = /^(poses|trajectory|traj)\.(csv|txt)$/i;

function lasHead(file) {
  let fd = null;
  try {
    const st = fs.statSync(file);
    fd = fs.openSync(file, 'r'); const h = Buffer.alloc(375); fs.readSync(fd, h, 0, 375, 0);
    if (h.toString('latin1', 0, 4) !== 'LASF') return { size: st.size, las: false };
    const minor = h[25], fmt = h[104] & 0x3f, rl = h.readUInt16LE(105);
    let n = h.readUInt32LE(107);
    if (minor >= 4) { try { const n2 = Number(h.readBigUInt64LE(247)); if (n2 > 0) n = n2; } catch (_) {} }
    return { size: st.size, las: true, points: n, fmt, rl, color: RGB_OFF[fmt] !== undefined, time: T_OFF[fmt] !== undefined,
      bbox: [h.readDoubleLE(187), h.readDoubleLE(203), h.readDoubleLE(219), h.readDoubleLE(179), h.readDoubleLE(195), h.readDoubleLE(211)],
      offset: [h.readDoubleLE(155), h.readDoubleLE(163), h.readDoubleLE(171)], scale: [h.readDoubleLE(131), h.readDoubleLE(139), h.readDoubleLE(147)] };
  } catch (e) { return { las: false, error: String((e && e.message) || e) }; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} } }
}

function readSidecar(mapLas) {
  for (const suf of ['.bimtwin.json', '.json']) {
    const p = mapLas + suf;
    try { if (fs.existsSync(p)) { const j = JSON.parse(fs.readFileSync(p, 'utf8')); if (j && j.engine) return j; } } catch (_) {}
  }
  return null;
}

/** isPotreeDir(dir) — есть ли в папке облако potree (metadata.oct/json + octree.bin) */
function isPotreeDir(dir) {
  try {
    const names = fs.readdirSync(dir);
    const meta = names.some((n) => POTREE_META.test(n));
    const oct = names.some((n) => /^octree\.bin$/i.test(n));
    return meta && oct;
  } catch (_) { return false; }
}

/** detect(pathOrDir, opt) -> инвентаризация */
function detect(pathOrDir, opt) {
  const o = Object.assign({ depth: 2, nearby: 'parent', maxEntries: 20000 }, opt || {});
  const input = path.resolve(String(pathOrDir || ''));
  if (!fs.existsSync(input)) throw new Error('путь не найден: ' + input);
  const st = fs.statSync(input);
  const isFile = st.isFile();
  const root = isFile ? path.dirname(input) : input;
  const out = {
    ok: true, engine: { kind: 'bim-twin-own', lixelEngine: false, note: 'Lixel не запускается: обработанные данные читаются как файлы' },
    input: { path: input, kind: isFile ? 'file' : 'dir' }, root,
    searched: [], processed: { mapLas: null, otherLas: [], potree: null }, raw: { clouds: [], xbins: [], poses: [], cloud: null, xbin: null, projectData: null },
    warnings: [], notes: []
  };
  const clouds = [], xbins = [], poses = [], otherLas = [], potreeDirs = [], mapLases = [];
  let seen = 0;
  const walk = (dir, depth, rel) => {
    if (depth > o.depth || seen > o.maxEntries) return;
    out.searched.push({ dir, depth, rel });
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (++seen > o.maxEntries) return;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (/^(\.|node_modules$|\$recycle)/i.test(e.name)) continue;
        if (/^\.bimtwin-(refine|densify|fill|color|auto)/i.test(e.name)) continue;
        if (isPotreeDir(f)) { potreeDirs.push({ dir: f, kind: /map_potree/i.test(e.name) ? 'map_potree' : (/model$/i.test(e.name) ? 'project_data_model' : 'potree'), depth, rel: rel + e.name }); continue; }
        walk(f, depth + 1, rel + e.name + '/');
        continue;
      }
      if (!e.isFile()) continue;
      const low = e.name.toLowerCase();
      const ext = path.extname(low);
      if (ext in CL_EXT) {
        const h = lasHead(f);
        const item = { path: f, name: e.name, ext, size: h.size, rank: CL_EXT[ext], depth, rel: rel + e.name, points: h.points || null, hasColor: !!h.color, hasTime: !!h.time, bbox: h.bbox || null };
        clouds.push(item);
        if (/^map(-|_|\.|$)/i.test(low) || /(^|[-_])map\.las$/i.test(low)) mapLases.push(item);
        else if (!/^\.bimtwin-/.test(e.name)) otherLas.push({ path: f, name: e.name, points: h.points || null, hasColor: !!h.color, size: h.size, depth });
      } else if (ext === '.xbin') {
        const size = (() => { try { return fs.statSync(f).size; } catch (_) { return 0; } })();
        if (size > 0) xbins.push({ path: f, name: e.name, size, depth, rel: rel + e.name });
      } else if (POSES_RE.test(e.name)) {
        let duration = null, rows = 0;
        try {
          const txt = fs.readFileSync(f, 'utf8');
          const lines = txt.split(/\r?\n/).filter((l) => l && !/^[a-z#]/i.test(l));
          rows = lines.length;
          if (rows) { const t0 = Number(lines[0].split(',')[0]), t1 = Number(lines[rows - 1].split(',')[0]); if (Number.isFinite(t0) && Number.isFinite(t1)) duration = t1 - t0; }
        } catch (_) {}
        poses.push({ path: f, name: e.name, rows, duration, depth, rel: rel + e.name, inProjectData: /project_data$/i.test(dir) });
      } else if (/^project\.json$/i.test(e.name)) {
        try { out.project = JSON.parse(fs.readFileSync(f, 'utf8')); out.projectPath = f; } catch (_) {}
      }
    }
  };
  walk(root, 0, '');
  // «рядом»: у родителя папки — только уже обработанные данные (map.las / potree), как просил пользователь
  if (o.nearby !== false && !isFile) {
    const parent = path.dirname(root);
    if (parent && parent !== root && fs.existsSync(parent)) {
      out.searched.push({ dir: parent, depth: -1, rel: '..' });
      let ents = [];
      try { ents = fs.readdirSync(parent, { withFileTypes: true }); } catch (_) {}
      for (const e of ents) {
        const f = path.join(parent, e.name);
        if (e.isFile() && /^map.*\.las$/i.test(e.name)) { const h = lasHead(f); if (h.las) mapLases.push({ path: f, name: e.name, size: h.size, points: h.points, hasColor: !!h.color, hasTime: !!h.time, depth: -1, rel: '..\\' + e.name, nearby: true }); }
        if (e.isDirectory() && /^(map_potree|project_data)$/i.test(e.name)) {
          const md = /^project_data$/i.test(e.name) ? path.join(f, 'model') : f;
          if (isPotreeDir(md)) potreeDirs.push({ dir: md, kind: /map_potree/i.test(e.name) ? 'map_potree' : 'project_data_model', depth: -1, rel: '..\\' + e.name, nearby: true });
        }
      }
    }
  }
  // --- раскладка по видам
  const byRank = (a, b) => (a.nearby ? 1 : 0) - (b.nearby ? 1 : 0) || (a.backup ? 1 : 0) - (b.backup ? 1 : 0) || (a.rank - b.rank) || (b.size - a.size);
  for (const c of clouds) {
    c.backup = /-original(-\d+)?\.(las|laz)$/i.test(c.name);
    c.rawLidar = /-lidar(-\d+)?\.las$/i.test(c.name) || /-original(-\d+)?\.las$/i.test(c.name);
  }
  clouds.sort(byRank);
  out.raw.clouds = clouds.map((c) => ({ path: c.path, name: c.name, ext: c.ext, size: c.size, points: c.points, hasColor: c.hasColor, hasTime: c.hasTime, rawLidar: !!c.rawLidar, backup: !!c.backup, depth: c.depth }));
  out.raw.cloud = out.raw.clouds[0] || null;
  const cloudByPath = new Map(clouds.map((c) => [c.path, c]));
  xbins.sort((a, b) => b.size - a.size);
  poses.sort((a, b) => (b.inProjectData ? 1 : 0) - (a.inProjectData ? 1 : 0) || (b.rows - a.rows));
  out.raw.xbins = xbins.map((x) => ({ path: x.path, name: x.name, size: x.size, depth: x.depth }));
  out.raw.xbin = out.raw.xbins[0] || null;
  out.raw.poses = poses.map((p) => ({ path: p.path, name: p.name, rows: p.rows, duration: p.duration, depth: p.depth, inProjectData: p.inProjectData }));
  out.raw.posesBest = out.raw.poses[0] || null;
  // .xbin: калибровки лидара/камер — своим xbin-project осмотром (только чтение заголовков файла)
  for (const x of out.raw.xbins) {
    try { const info = require(path.join('..', 'xbin-project')).inspect(x.path); x.lidarReady = !!(info.xbin && info.xbin.lidarReady); x.photoReady = !!(info.xbin && info.xbin.photoReady); x.posesFromXbin = info.poses ? info.poses.path : null; }
    catch (_) { x.lidarReady = null; x.photoReady = null; }
  }
  if (out.raw.xbin && out.raw.xbin.posesFromXbin && !out.raw.posesBest) out.raw.posesBest = { path: out.raw.xbin.posesFromXbin, name: path.basename(out.raw.xbin.posesFromXbin), fromXbin: true };
  // --- обработанное
  mapLases.sort((a, b) => (a.nearby ? 1 : 0) - (b.nearby ? 1 : 0) || (b.points || 0) - (a.points || 0));
  const ml = mapLases[0];
  if (ml) {
    const side = readSidecar(ml.path);
    out.processed.mapLas = { path: ml.path, name: ml.name, size: ml.size, points: ml.points, hasColor: ml.hasColor, hasTime: ml.hasTime, bbox: ml.bbox || null, nearby: !!ml.nearby,
      producedBy: side ? side.engine : 'external-processed', sidecar: side, label: side ? 'свой пайплайн BIM Twin (map.las)' : 'обработанное облако (map.las)' };
  }
  // свой map.las мог быть создан нами ранее (sidecar) — важный признак для 1:1 vs приближённо
  out.processed.otherLas = otherLas.slice(0, 40);
  if (potreeDirs.length) {
    potreeDirs.sort((a, b) => (a.nearby ? 1 : 0) - (b.nearby ? 1 : 0) || (b.depth - a.depth));
    let size = 0; try { for (const n of ['octree.bin', path.join('..', 'octree.bin')]) { const p = path.join(potreeDirs[0].dir, n); if (fs.existsSync(p)) { size += fs.statSync(p).size; break; } } } catch (_) {}
    out.processed.potree = Object.assign({}, potreeDirs[0], { size });
  }
  if (!out.raw.cloud && out.raw.clouds.length > 1) out.raw.cloud = out.raw.clouds[0];
  out.has = {
    processedLas: !!out.processed.mapLas,
    processedPotree: !!out.processed.potree,
    rawXbin: !!out.raw.xbin,
    rawPoses: !!out.raw.posesBest,
    rawCloud: !!out.raw.cloud,
    photoFrames: !!(out.raw.xbin && out.raw.xbin.photoReady)
  };
  if (!out.has.processedLas && !out.has.processedPotree && !out.has.rawXbin && !out.has.rawCloud) out.warnings.push('в папке нет ни обработанного облака, ни .xbin, ни LAS');
  if (out.has.rawXbin && !out.has.rawPoses) out.warnings.push('есть .xbin, но нет траектории project_data/poses.csv — облако из лидара не собрать');
  if (out.has.processedPotree && !out.processed.mapLas) out.notes.push('найдено родное облако potree — конвертируется своим potree2las в LAS 1:1 по точкам и цвету');
  out.cloudByPathSize = cloudByPath.size;
  return out;
}

module.exports = { detect, isPotreeDir, lasHead, readSidecar, CL_EXT };
