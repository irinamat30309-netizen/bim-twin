'use strict';
// helpers/las.js — запись/чтение маленьких тестовых LAS (формат 3, 34 байта на точку)
const fs = require('node:fs');
const path = require('node:path');

const HDR = 227, REC = 34;

/** writeLas(file, pts, opt) — pts: [{x,y,z,r,g,b,t}] ; opt.scale (по умолчанию 0.001), opt.offset [x,y,z] */
function writeLas(file, pts, opt) {
  const o = Object.assign({ scale: 0.001, offset: [0, 0, 0], fmt: 3 }, opt || {});
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const n = pts.length;
  const h = Buffer.alloc(HDR);
  h.write('LASF', 0, 'latin1');
  h[24] = 1; h[25] = 2;                       // версия 1.2
  h.write('BIM Twin pipeline-auto test', 26, 'latin1');
  h.write('pipeline-auto test writer', 58, 'latin1');
  h.writeUInt16LE(0, 90); h.writeUInt16LE(2024, 92);
  h.writeUInt16LE(HDR, 94); h.writeUInt32LE(HDR, 96); h.writeUInt32LE(0, 100);
  h[104] = o.fmt; h.writeUInt16LE(REC, 105); h.writeUInt32LE(n, 107);
  const [sx, sy, sz] = Array.isArray(o.scale) ? o.scale : [o.scale, o.scale, o.scale];
  h.writeDoubleLE(sx, 131); h.writeDoubleLE(sy, 139); h.writeDoubleLE(sz, 147);
  h.writeDoubleLE(o.offset[0], 155); h.writeDoubleLE(o.offset[1], 163); h.writeDoubleLE(o.offset[2], 171);
  let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (const p of pts) { if (p.x < mnx) mnx = p.x; if (p.x > mxx) mxx = p.x; if (p.y < mny) mny = p.y; if (p.y > mxy) mxy = p.y; if (p.z < mnz) mnz = p.z; if (p.z > mxz) mxz = p.z; }
  h.writeDoubleLE(mxx, 179); h.writeDoubleLE(mnx, 187); h.writeDoubleLE(mxy, 195); h.writeDoubleLE(mny, 203); h.writeDoubleLE(mxz, 211); h.writeDoubleLE(mnz, 219);
  const body = Buffer.alloc(n * REC);
  for (let i = 0; i < n; i++) {
    const p = pts[i], b = i * REC;
    body.writeInt32LE(Math.round((p.x - o.offset[0]) / sx), b);
    body.writeInt32LE(Math.round((p.y - o.offset[1]) / sy), b + 4);
    body.writeInt32LE(Math.round((p.z - o.offset[2]) / sz), b + 8);
    body.writeUInt16LE(p.i || 0, b + 12);
    body.writeUInt8(1, b + 14); body.writeUInt8(p.c || 0, b + 15);
    body.writeDoubleLE(Number.isFinite(p.t) ? p.t : i * 0.001, b + 20);
    body.writeUInt16LE(p.r || 0, b + 28); body.writeUInt16LE(p.g || 0, b + 30); body.writeUInt16LE(p.b || 0, b + 32);
  }
  fs.writeFileSync(file, Buffer.concat([h, body]));
  return { file, points: n };
}

/** readLas(file) -> [{x,y,z,r,g,b,t}] */
function readLas(file) {
  const b = fs.readFileSync(file);
  const n = b.readUInt32LE(107), rl = b.readUInt16LE(105), off = b.readUInt32LE(96);
  const sx = b.readDoubleLE(131), sy = b.readDoubleLE(139), sz = b.readDoubleLE(147), ox = b.readDoubleLE(155), oy = b.readDoubleLE(163), oz = b.readDoubleLE(171);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = off + i * rl;
    out.push({ x: b.readInt32LE(p) * sx + ox, y: b.readInt32LE(p + 4) * sy + oy, z: b.readInt32LE(p + 8) * sz + oz,
      r: b.readUInt16LE(p + 28), g: b.readUInt16LE(p + 30), b: b.readUInt16LE(p + 32), t: b.readDoubleLE(p + 20) });
  }
  return out;
}

/** syntheticScanLines(opt) — облако «строк сканера» на плоскости y=0: строки вдоль z через lineGap, точки через step */
function syntheticScanLines(opt) {
  const o = Object.assign({ width: 1.0, height: 1.0, lineGap: 0.009, step: 0.0045, thickness: 0.004, noise: 0.0, color: true }, opt || {});
  const pts = [];
  let rnd = 1234567;
  const rand = () => { rnd = (rnd * 1103515245 + 12345) & 0x7fffffff; return rnd / 0x7fffffff - 0.5; };
  for (let x = 0; x <= o.width; x += o.lineGap) {
    for (let z = 0; z <= o.height; z += o.step) {
      const y = rand() * o.thickness + (o.noise ? rand() * o.noise : 0);
      const v = 120 + Math.round(rand() * 10);
      pts.push({ x: x + rand() * 0.0004, y, z: z + rand() * 0.0004, r: o.color ? v : 0, g: o.color ? v - 5 : 0, b: o.color ? v - 10 : 0, t: x });
    }
  }
  return pts;
}

module.exports = { writeLas, readLas, syntheticScanLines, HDR, REC };
