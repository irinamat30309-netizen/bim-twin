'use strict';
/**
 * r254: конвертер облака Lixel/Potree (metadata.oct + octree.bin) -> LAS 1.2 point format 3.
 * Потоковый, без внешних зависимостей: позволяет «Открыть папку сканера» на любом проекте Lixel,
 * получая родное фото-цветное облако Lixel Studio (map_potree / project_data/model).
 */
const fs = require('node:fs');
const path = require('node:path');

const REC_DESC = ['position', 'intensity', 'rgb', 'gps-time', 'classification'];

function metaPath(dir) {
  for (const n of ['metadata.oct', 'metadata.json']) {
    const p = path.join(dir, n);
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return null;
}
function readMeta(dir) {
  const p = metaPath(dir);
  if (!p) throw new Error('нет metadata.oct/metadata.json в ' + dir);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function isPotreeDir(d) {
  try { return !!metaPath(d) && fs.existsSync(path.join(d, 'octree.bin')); } catch (_) { return false; }
}

function findPotreeDir(root) {
  const candidates = [root, path.join(root, 'map_potree'), path.join(root, 'project_data', 'model')];
  for (const d of candidates) {
    if (isPotreeDir(d)) return d;
  }
  // поиск на 1-2 уровня вглубь
  const walk = (dir, depth) => {
    if (depth > 2) return null;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return null; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const d = path.join(dir, e.name);
      if (isPotreeDir(d)) return d;
      const r = walk(d, depth + 1);
      if (r) return r;
    }
    return null;
  };
  return walk(root, 0);
}

function layoutOf(meta) {
  const layout = {}; let rec = 0;
  for (const a of meta.attributes || []) { layout[a.name] = rec; rec += a.size; }
  if (layout.position == null || layout.rgb == null) throw new Error('в metadata.oct нет position/rgb');
  return { layout, rec };
}

async function potreeToLas(srcDir, outLas, onProgress, job) {
  const octPath = path.join(srcDir, 'octree.bin');
  const meta = readMeta(srcDir);
  const { layout, rec } = layoutOf(meta);
  const size = fs.statSync(octPath).size;
  const n = Math.floor(size / rec);
  if (!n) throw new Error('пустой octree.bin');
  const off = meta.offset || [0, 0, 0];
  const sc = meta.scale || [0.0001, 0.0001, 0.0001];
  const CH = 2_000_000;
  const readChunk = (fd, first, count) => {
    const buf = Buffer.allocUnsafe(count * rec);
    let got = 0;
    while (got < buf.length) {
      const r = fs.readSync(fd, buf, got, buf.length - got, first * rec + got);
      if (r <= 0) break;
      got += r;
    }
    return { buf, count: Math.floor(got / rec) };
  };
  // bbox pass
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  const fd = fs.openSync(octPath, 'r');
  try {
    let done = 0;
    while (done < n) {
      const { buf, count } = readChunk(fd, done, Math.min(CH, n - done));
      for (let i = 0; i < count; i++) {
        const p = i * rec + layout.position;
        const x = buf.readInt32LE(p) * sc[0] + off[0];
        const y = buf.readInt32LE(p + 4) * sc[1] + off[1];
        const z = buf.readInt32LE(p + 8) * sc[2] + off[2];
        if (x < mn[0]) mn[0] = x; if (x > mx[0]) mx[0] = x;
        if (y < mn[1]) mn[1] = y; if (y > mx[1]) mx[1] = y;
        if (z < mn[2]) mn[2] = z; if (z > mx[2]) mx[2] = z;
      }
      done += count;
      if (job && job.cancelled) throw new Error('cancelled');
      if (onProgress) onProgress(0.5 * done / n, 'Читаю облако Lixel…');
    }
    const lsc = 1e-4;
    const hdr = Buffer.alloc(227);
    hdr.write('LASF', 0, 'ascii');
    hdr[24] = 1; hdr[25] = 2;
    hdr.write('Lixel potree -> BIM Twin', 26, 'ascii');
    hdr.write('BIM Twin potree2las', 58, 'ascii');
    hdr.writeUInt16LE(227, 94); hdr.writeUInt32LE(227, 96); hdr.writeUInt32LE(0, 100);
    hdr[104] = 3; hdr.writeUInt16LE(34, 105); hdr.writeUInt32LE(n, 107); hdr.writeUInt32LE(n, 111);
    for (let i = 0; i < 3; i++) hdr.writeDoubleLE(lsc, 131 + i * 8);
    for (let i = 0; i < 3; i++) hdr.writeDoubleLE(mn[i], 155 + i * 8);
    hdr.writeDoubleLE(mx[0], 179); hdr.writeDoubleLE(mn[0], 187);
    hdr.writeDoubleLE(mx[1], 195); hdr.writeDoubleLE(mn[1], 203);
    hdr.writeDoubleLE(mx[2], 211); hdr.writeDoubleLE(mn[2], 219);
    const out = fs.openSync(outLas, 'w');
    try {
      fs.writeSync(out, hdr, 0, 227, 0);
      let written = 0, done2 = 0;
      while (done2 < n) {
        const { buf, count } = readChunk(fd, done2, Math.min(CH, n - done2));
        const recBuf = Buffer.allocUnsafe(count * 34);
        for (let i = 0; i < count; i++) {
          const p = i * rec, q = i * 34;
          const x = buf.readInt32LE(p + layout.position) * sc[0] + off[0];
          const y = buf.readInt32LE(p + layout.position + 4) * sc[1] + off[1];
          const z = buf.readInt32LE(p + layout.position + 8) * sc[2] + off[2];
          recBuf.writeInt32LE(Math.round((x - mn[0]) / lsc), q);
          recBuf.writeInt32LE(Math.round((y - mn[1]) / lsc), q + 4);
          recBuf.writeInt32LE(Math.round((z - mn[2]) / lsc), q + 8);
          const inten = layout.intensity != null ? buf.readUInt8(p + layout.intensity) : 0;
          recBuf.writeUInt16LE(inten * 257, q + 12);
          recBuf[q + 14] = 0; recBuf[q + 15] = 2; recBuf[q + 16] = 0; recBuf[q + 17] = 0;
          recBuf.writeUInt16LE(0, q + 18);
          const gps = layout['gps-time'] != null ? buf.readFloatLE(p + layout['gps-time']) : 0;
          recBuf.writeDoubleLE(gps, q + 20);
          const r = layout.rgb != null ? buf.readUInt8(p + layout.rgb) : 128;
          const g = layout.rgb != null ? buf.readUInt8(p + layout.rgb + 1) : 128;
          const b = layout.rgb != null ? buf.readUInt8(p + layout.rgb + 2) : 128;
          recBuf.writeUInt16LE(r * 257, q + 28); recBuf.writeUInt16LE(g * 257, q + 30); recBuf.writeUInt16LE(b * 257, q + 32);
        }
        fs.writeSync(out, recBuf, 0, count * 34, 227 + written);
        written += count * 34; done2 += count;
        if (job && job.cancelled) throw new Error('cancelled');
        if (onProgress) onProgress(0.5 + 0.5 * done2 / n, 'Пишу облако Lixel…');
      }
    } finally { try { fs.closeSync(out); } catch (_) {} }
  } finally { try { fs.closeSync(fd); } catch (_) {} }
  return { ok: true, path: outLas, points: n, bbox: [mn, mx] };
}

module.exports = { findPotreeDir, isPotreeDir, potreeToLas, readMeta, metaPath };