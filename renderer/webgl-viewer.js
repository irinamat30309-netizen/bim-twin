/*
 * Viewer3DGL — real WebGL2 3D engine (Phase B). Zero external libraries, fully offline.
 *
 * Drop-in replacement for the canvas-2D Viewer3D. Same public API
 * (constructor(canvas,onSelect), onHover, selectedId, setAIHighlight, resetView,
 *  loadRoom, loadGlb, loadGltf, select) PLUS Phase B tools:
 *   setSection(on) / setSectionValue(t)  — clipping plane (Сечение)
 *   setMeasure(on)                        — two-point distance measure (Измерение)
 *   setIsolate(on)                        — hide all but the selected element
 *   setLOD(on)                            — level-of-detail decimation for heavy meshes
 *   onMeasure(distMeters,p1,p2)           — callback fired when 2 points picked
 *
 * Real features: perspective camera, orbit/pan/zoom, directional + ambient
 * lighting in GLSL, per-material color, depth buffer, CPU ray-cast picking
 * (Möller–Trumbore), real glTF 2.0 / GLB loader with node-transform baking.
 */
(function () {
  'use strict';
  const STATUS_COLOR = { err: '#e5484d', ok: '#16a34a', warn: '#d99a00', none: '#9aa4b2' };
  const TYPE_BASE = { 'вентшахта': '#7c93b8', 'оборудование': '#6b7d99', 'труба': '#a67d63', 'дверь': '#8a79b8', 'кабель-канал': '#5fa39d' };
  const hex2rgb = h => { h = h.replace('#', ''); const n = parseInt(h, 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
  const mixW = (c, t) => [c[0] * (1 - t) + t, c[1] * (1 - t) + t, c[2] * (1 - t) + t];
  // Точный захват: подписи и цвета меток (угол — розовый, ребро — оранжевый, плоскость — голубой, точка — зелёный)
  const SNAP_RU = { corner: 'Угол', edge: 'Ребро', plane: 'Плоскость', curve: 'Труба', point: 'Точка облака', raw: 'Без привязки' };
  const SNAP_COLOR = { corner: '#ff4fd8', edge: '#ffb020', plane: '#39c6ff', curve: '#7c8cff', point: '#39d98a', raw: '#c9d1e0' };

  // ---------- vec / mat helpers (column-major mat4) ----------
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const len = a => Math.hypot(a[0], a[1], a[2]);
  const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  function mul(a, b) { const o = new Array(16); for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; }
  function persp(fovy, asp, n, f) { const t = 1 / Math.tan(fovy / 2); return [t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, (2 * f * n) / (n - f), 0]; }
  function ortho(l, r, b, t, n, f) { return [2 / (r - l), 0, 0, 0, 0, 2 / (t - b), 0, 0, 0, 0, -2 / (f - n), 0, -(r + l) / (r - l), -(t + b) / (t - b), -(f + n) / (f - n), 1]; }
  function look(eye, ctr, up) { const z = norm(sub(eye, ctr)); const x = norm(cross(up, z)); const y = cross(z, x); return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]; }
  function tvec(m, v) { return [m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3], m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3], m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3], m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3]]; }
  function tpt(m, p) { const r = tvec(m, [p[0], p[1], p[2], 1]); return [r[0], r[1], r[2]]; }
  function invert(m) {
    const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3], a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7], a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11], a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06; if (!det) return ident(); det = 1 / det;
    return [(a11 * b11 - a12 * b10 + a13 * b09) * det, (a02 * b10 - a01 * b11 - a03 * b09) * det, (a31 * b05 - a32 * b04 + a33 * b03) * det, (a22 * b04 - a21 * b05 - a23 * b03) * det, (a12 * b08 - a10 * b11 - a13 * b07) * det, (a00 * b11 - a02 * b08 + a03 * b07) * det, (a32 * b02 - a30 * b05 - a33 * b01) * det, (a20 * b05 - a22 * b02 + a23 * b01) * det, (a10 * b10 - a11 * b08 + a13 * b06) * det, (a01 * b08 - a00 * b10 - a03 * b06) * det, (a30 * b04 - a31 * b02 + a33 * b00) * det, (a21 * b02 - a20 * b04 - a23 * b00) * det, (a11 * b07 - a10 * b09 - a12 * b06) * det, (a00 * b09 - a01 * b07 + a02 * b06) * det, (a31 * b01 - a30 * b03 - a32 * b00) * det, (a20 * b03 - a21 * b01 + a22 * b00) * det];
  }
  function quatMat(q) { const x = q[0], y = q[1], z = q[2], w = q[3]; const x2 = x + x, y2 = y + y, z2 = z + z; const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2; return [1 - (yy + zz), xy + wz, xz - wy, 0, xy - wz, 1 - (xx + zz), yz + wx, 0, xz + wy, yz - wx, 1 - (xx + yy), 0, 0, 0, 0, 1]; }
  function nodeLocal(n) { if (n.matrix) return n.matrix.slice(); const t = n.translation || [0, 0, 0], r = n.rotation || [0, 0, 0, 1], s = n.scale || [1, 1, 1]; const rm = quatMat(r); const sm = [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, 0, 0, 0, 1]; const m = mul(rm, sm); m[12] = t[0]; m[13] = t[1]; m[14] = t[2]; return m; }

  // ---------- ray/AABB + равномерная grid-сетка (пространственный индекс для ускорения пикинга) ----------
  function rayAABB(o, d, mn, mx) {
    let tmin = -Infinity, tmax = Infinity;
    for (let k = 0; k < 3; k++) {
      const inv = 1 / (d[k] || 1e-20);
      let t1 = (mn[k] - o[k]) * inv, t2 = (mx[k] - o[k]) * inv;
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      if (tmax < tmin) return null;
    }
    return tmax < 0 ? null : (tmin > 0 ? tmin : 0);
  }
  // r210: сетка-ускоритель для тяжёлых мешей. Поддерживает индексированный меш (idx):
  // в ячейках лежат НОМЕРА треугольников, а не смещения в «супе» — вершин в буфере втрое меньше.
  // Память — плоские Int32Array (2 прохода: счётчики → заполнение): 11 млн треугольников
  // больше не превращаются в гигабайт JS-объектов Map/Array, пикинг остаётся быстрым.
  function buildGrid(pos, idx) {
    const ntri = idx ? (idx.length / 3) | 0 : (pos.length / 9) | 0;
    let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    const P = pos;
    if (idx) {
      for (let i = 0; i < idx.length; i++) { const b = idx[i] * 3; for (let k = 0; k < 3; k++) { const v = P[b + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; } }
    } else {
      for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
    }
    const ext = [(mx[0] - mn[0]) || 1, (mx[1] - mn[1]) || 1, (mx[2] - mn[2]) || 1];
    const res = Math.max(1, Math.min(64, Math.round(Math.cbrt(ntri))));
    const dim = [res, res, res];
    const cell = [ext[0] / dim[0], ext[1] / dim[1], ext[2] / dim[2]];
    const clamp = (v, m) => v < 0 ? 0 : (v >= m ? m - 1 : v);
    const nCells = dim[0] * dim[1] * dim[2];
    const keyOf = (cx, cy, cz) => (cx * dim[1] + cy) * dim[2] + cz;
    const counts = new Uint32Array(nCells + 1);
    const tmn = [0, 0, 0], tmx = [0, 0, 0], c0 = [0, 0, 0], c1 = [0, 0, 0];
    const triCells = (t) => {
      tmn[0] = tmn[1] = tmn[2] = Infinity; tmx[0] = tmx[1] = tmx[2] = -Infinity;
      if (idx) {
        for (let j = 0; j < 3; j++) { const b = idx[t * 3 + j] * 3; for (let k = 0; k < 3; k++) { const v = P[b + k]; if (v < tmn[k]) tmn[k] = v; if (v > tmx[k]) tmx[k] = v; } }
      } else {
        const b = t * 9;
        for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) { const v = P[b + j * 3 + k]; if (v < tmn[k]) tmn[k] = v; if (v > tmx[k]) tmx[k] = v; }
      }
      for (let k = 0; k < 3; k++) {
        c0[k] = clamp(Math.floor((tmn[k] - mn[k]) / cell[k]), dim[k]);
        c1[k] = clamp(Math.floor((tmx[k] - mn[k]) / cell[k]), dim[k]);
      }
    };
    for (let t = 0; t < ntri; t++) {
      triCells(t);
      for (let x = c0[0]; x <= c1[0]; x++) for (let y = c0[1]; y <= c1[1]; y++) for (let z = c0[2]; z <= c1[2]; z++) counts[keyOf(x, y, z) + 1]++;
    }
    for (let i = 1; i <= nCells; i++) counts[i] += counts[i - 1];
    const total = counts[nCells];
    const data = new Int32Array(total);
    const fill = counts.slice(0, nCells);   // курсор на каждую ячейку
    for (let t = 0; t < ntri; t++) {
      triCells(t);
      for (let x = c0[0]; x <= c1[0]; x++) for (let y = c0[1]; y <= c1[1]; y++) for (let z = c0[2]; z <= c1[2]; z++) { const key = keyOf(x, y, z); data[fill[key]++] = t; }
    }
    return { mn, mx, dim, cell, keyOf, counts, data, indexed: !!idx };
  }
  function traverseGrid(grid, o, d, cb) {
    const hit = rayAABB(o, d, grid.mn, grid.mx);
    if (hit == null) return;
    const start = [o[0] + d[0] * hit, o[1] + d[1] * hit, o[2] + d[2] * hit];
    const cur = [0, 0, 0], step = [0, 0, 0], tMax = [0, 0, 0], tDelta = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      let c = Math.floor((start[k] - grid.mn[k]) / grid.cell[k]);
      if (c < 0) c = 0; if (c >= grid.dim[k]) c = grid.dim[k] - 1;
      cur[k] = c;
      if (d[k] > 0) { step[k] = 1; const next = grid.mn[k] + (c + 1) * grid.cell[k]; tMax[k] = hit + (next - start[k]) / d[k]; tDelta[k] = grid.cell[k] / d[k]; }
      else if (d[k] < 0) { step[k] = -1; const next = grid.mn[k] + c * grid.cell[k]; tMax[k] = hit + (next - start[k]) / d[k]; tDelta[k] = -grid.cell[k] / d[k]; }
      else { step[k] = 0; tMax[k] = Infinity; tDelta[k] = Infinity; }
    }
    for (;;) {
      const key = grid.keyOf(cur[0], cur[1], cur[2]);
      const s = grid.counts[key], e = grid.counts[key + 1];
      if (e > s && cb(grid.data.subarray(s, e))) return;
      const axis = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : (tMax[1] < tMax[2] ? 1 : 2);
      cur[axis] += step[axis];
      if (cur[axis] < 0 || cur[axis] >= grid.dim[axis]) return;
      tMax[axis] += tDelta[axis];
    }
  }

  // Unit box faces (explicit outward normals; culling disabled so winding is irrelevant).
  const FACES = [
    { n: [1, 0, 0], c: [[.5, -.5, -.5], [.5, .5, -.5], [.5, .5, .5], [.5, -.5, .5]] },
    { n: [-1, 0, 0], c: [[-.5, -.5, .5], [-.5, .5, .5], [-.5, .5, -.5], [-.5, -.5, -.5]] },
    { n: [0, 1, 0], c: [[-.5, .5, -.5], [.5, .5, -.5], [.5, .5, .5], [-.5, .5, .5]] },
    { n: [0, -1, 0], c: [[-.5, -.5, .5], [.5, -.5, .5], [.5, -.5, -.5], [-.5, -.5, -.5]] },
    { n: [0, 0, 1], c: [[-.5, -.5, .5], [.5, -.5, .5], [.5, .5, .5], [-.5, .5, .5]] },
    { n: [0, 0, -1], c: [[.5, -.5, -.5], [-.5, -.5, -.5], [-.5, .5, -.5], [.5, .5, -.5]] }
  ];
  function boxGeom(cx, cy, cz, w, h, d) {
    const pos = [], nor = [];
    for (const f of FACES) {
      const p = f.c.map(c => [cx + c[0] * w, cy + c[1] * h, cz + c[2] * d]);
      const tri = [p[0], p[1], p[2], p[0], p[2], p[3]];
      for (const v of tri) { pos.push(v[0], v[1], v[2]); nor.push(f.n[0], f.n[1], f.n[2]); }
    }
    return { pos: new Float32Array(pos), nor: new Float32Array(nor) };
  }
  function boxEdges(cx, cy, cz, w, h, d) {
    const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2, z0 = cz - d / 2, z1 = cz + d / 2;
    const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
    const E = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
    const pos = []; for (const [a, b] of E) { pos.push(...v[a], ...v[b]); }
    return new Float32Array(pos);
  }

  const VS = `#version 300 es
  in vec3 aPos; in vec3 aNormal; in vec3 aColor;
  in float aIntensity; in float aClassification; in float aRad; uniform mat4 uMVP;
  uniform vec3 uQOff; uniform vec3 uQScale;
  uniform float uPointSize; uniform float uAttenuate; uniform float uPtScale; uniform float uPtMin; uniform float uPtMax;
  uniform float uRadOn; uniform float uRadMin; uniform float uRadLog;
  out vec3 vN; out vec3 vW; out vec3 vC; out float vIntensity; out float vClassification;
  void main(){ vec3 P = aPos * uQScale + uQOff; vW=P; vN=aNormal; vC=aColor; vIntensity=aIntensity; vClassification=aClassification; gl_Position=uMVP*vec4(P,1.0);
    float ps = uPointSize;
    // ревизия 7: при uRadOn размер точки берётся из локального шага именно этого места (aRad: 0..1 — лог-шкала [uRadMin, uRadMin·2^uRadLog])
    if(uAttenuate>0.5){ float sc = uPtScale; if(uRadOn>0.5){ sc = uPtScale * uRadMin * exp2(aRad * uRadLog); } ps = clamp(sc / max(gl_Position.w, 0.0001), uPtMin, uPtMax); }
    gl_PointSize = ps; }`;
  const FS = `#version 300 es
  precision highp float; in vec3 vN; in vec3 vW; in vec3 vC;
  in float vIntensity; in float vClassification; out vec4 frag;
  uniform vec3 uColor; uniform float uUnlit; uniform vec3 uLightDir; uniform float uAmbient;
  uniform float uClipOn; uniform float uClipDist; uniform vec3 uClipMin; uniform vec3 uClipMax; uniform float uUseVColor; uniform float uRound; uniform float uFrame;
  uniform float uElevMode; uniform float uAttrMode; uniform float uElevMin; uniform float uElevMax; uniform float uBright; uniform float uSoft;
  uniform float uSoftFlat;
  uniform float uSoftAlpha;
  uniform float uCloudPass; uniform float uCloudOpacity; uniform float uPalette;
  uniform float uGrade; uniform float uExposure; uniform float uContrast; uniform float uSaturation; uniform float uGamma; uniform float uTone;
  vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),0.0,1.0); }
  vec3 ramp(float t){ t=clamp(t,0.0,1.0); return clamp(vec3(1.5-abs(4.0*t-3.0),1.5-abs(4.0*t-2.0),1.5-abs(4.0*t-1.0)),0.0,1.0); }
  vec3 classColor(float value){
    float code=floor(value+0.5);
    if(code<0.5) return vec3(0.58);
    float hue=fract((code+1.0)*0.61803398875);
    vec3 p=abs(fract(vec3(hue)+vec3(0.0,2.0/3.0,1.0/3.0))*6.0-3.0);
    return mix(vec3(1.0),clamp(p-1.0,0.0,1.0),0.78)*0.95;
  }
  void main(){
    if(uClipOn>0.5 && (vW.x<uClipMin.x||vW.x>uClipMax.x||vW.y<uClipMin.y||vW.y>uClipMax.y||vW.z<uClipMin.z||vW.z>uClipMax.z)) discard;
    // Screen-door opacity: order-independent, no sorting/copying of huge point buffers.
    if(uCloudPass>0.5){ uint h=uint(gl_FragCoord.x)*1973u+uint(gl_FragCoord.y)*9277u; h=(h^(h>>13u))*1274126177u; if(float(h&65535u)/65536.0>=uCloudOpacity) discard; }
    float splat=1.0;
    if(uRound>0.5){ vec2 pc=gl_PointCoord*2.0-1.0; float r2=dot(pc,pc); if(r2>1.0) discard; if(uSoftFlat<0.5) splat=0.82+0.18*sqrt(max(0.0,1.0-r2)); }
    vec3 c;
    if(uCloudPass>0.5 && uAttrMode>2.5){
      c = classColor(vClassification);
    } else if(uCloudPass>0.5 && uAttrMode>1.5){
      c = vec3(clamp(vIntensity,0.0,1.0));
    } else if(uCloudPass>0.5 && uElevMode>0.5){
      float t = (uElevMax==uElevMin) ? 0.5 : clamp((vW.y-uElevMin)/(uElevMax-uElevMin),0.0,1.0);
      c = uPalette>1.5 ? vec3(1.0,1.0-t,0.0) : uPalette>0.5 ? vec3(t) : ramp(t);
    } else if(uUseVColor>0.5) c=vC; else c=uColor;
    if(uUnlit<0.5){ vec3 n=normalize(vN); if(!gl_FrontFacing) n=-n; float d=max(dot(n,normalize(uLightDir)),0.0); c=c*(uAmbient+(1.0-uAmbient)*d); }
    c *= uBright;
    if(uGrade>0.5 && uUseVColor>0.5 && uElevMode<0.5 && uAttrMode<1.5){
      c *= uExposure;
      c = mix(c, aces(c), uTone);
      c = clamp((c-0.5)*uContrast+0.5, 0.0, 1.0);
      float l = dot(c, vec3(0.2126,0.7152,0.0722));
      c = clamp(mix(vec3(l), c, uSaturation), 0.0, 1.0);
      c = pow(max(c,1e-5), vec3(1.0/uGamma));
    }
    c *= splat;
    float alpha = 1.0;
    if(uSoft>0.5){
      vec2 sc = gl_PointCoord * 2.0 - 1.0; float rr = length(sc);
      if(rr > 1.0) discard;
      alpha = 1.0;
      if(uSoftFlat>0.5){
        if(uSoftAlpha>0.5){
          // r201: soft-alpha AA — цвет не затемняется, кромка уходит в прозрачность.
          // alpha=1 внутри 0.60 радиуса, 0 на краю; BLEND включается только для этого варианта.
          alpha = smoothstep(1.0, 0.60, rr);
        } else {
          // r199 «Фото (Lixel)»: плоский центр сплэта + тонкая мягкая кромка (антиалиасинг ~1 px).
          // Затемнение только в последних ~7 % радиуса: соседние точки перекрываются без тёмной сетки,
          // alpha=1 (запись, не накопление) — пересвета/вымывания нет.
          float feather = smoothstep(1.0, 0.86, rr);
          c *= (0.94 + 0.06 * feather);
        }
      } else {
        float edge = smoothstep(1.0, 0.45, rr);
        // r195: energy-preserving soft (опция «Высокое»): мягкий край без alpha-накопления/пересвета
        c *= (0.55 + 0.45 * edge);
      }
    }
    if(uFrame>0.5){ vec2 fe=abs(gl_PointCoord*2.0-1.0); if(max(fe.x,fe.y)>0.70) c=vec3(0.0); }
    frag=vec4(c, alpha);
  }`;

  // r210: GLB/glTF с текстурой — отдельная программа (UV + baseColorTexture).
  // Меш с текстурой рисуется этим проходом, остальная сцена — прежним (uUnlit/точки/линии).
  const TEX_VS = `#version 300 es
  in vec3 aPos; in vec3 aNormal; in vec2 aUV; uniform mat4 uMVP;
  out vec3 vN; out vec3 vW; out vec2 vUV;
  void main(){ vW = aPos; vN = aNormal; vUV = aUV; gl_Position = uMVP * vec4(aPos, 1.0); }`;
  const TEX_FS = `#version 300 es
  precision highp float; in vec3 vN; in vec3 vW; in vec2 vUV; out vec4 frag;
  uniform sampler2D uTex; uniform vec3 uColor; uniform float uAmbient; uniform vec3 uLightDir;
  uniform float uClipOn; uniform vec3 uClipMin; uniform vec3 uClipMax; uniform float uUnlit;
  void main(){
    if(uClipOn>0.5 && (vW.x<uClipMin.x||vW.x>uClipMax.x||vW.y<uClipMin.y||vW.y>uClipMax.y||vW.z<uClipMin.z||vW.z>uClipMax.z)) discard;
    vec4 t = texture(uTex, vUV);
    vec3 c = t.rgb * uColor;
    if(uUnlit<0.5){
      vec3 n = normalize(vN); if(!gl_FrontFacing) n = -n;
      float d = max(dot(n, normalize(uLightDir)), 0.0);
      c *= (uAmbient + (1.0 - uAmbient) * d);
    }
    frag = vec4(c, 1.0);
  }`;

  // EDL (Eye-Dome Lighting) — экранный постпроцесс: подчёркивает края/глубину облака,
  // как в ReCap/Potree. Полноэкранный проход по цвету + текстуре глубины FBO.
  const EDL_VS = `#version 300 es
  in vec2 aP; out vec2 vUv;
  void main(){ vUv = aP * 0.5 + 0.5; gl_Position = vec4(aP, 0.0, 1.0); }`;
  const EDL_FS = `#version 300 es
  precision highp float; in vec2 vUv; out vec4 frag;
  uniform sampler2D uCol; uniform sampler2D uDep;
  uniform vec2 uTexel; uniform float uNear; uniform float uFar; uniform float uStrength; uniform float uRadius;
  uniform float uSmooth; uniform float uSmoothY; uniform float uEdlTol;
  uniform float uMedianR; uniform float uHoleFill; uniform float uHoleStep; uniform float uSharpen;
  float lin(float d){ float z = d * 2.0 - 1.0; return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear)); }
  void main(){
    vec3 c = texture(uCol, vUv).rgb;
    float d0 = texture(uDep, vUv).r;
    if(d0 >= 1.0){
      // r203: заполнение 1-px «дыр» на поверхностях (как в Lixel): если 6+ из 8 соседей — точки
      // одной поверхности (разброс глубины < 8 см), красим пиксель их средним. Контуры не размываются:
      // у краёв силуэта валидных соседей меньше 6.
      if(uHoleFill > 0.5){
        // r203: 5×5-заполнение дыр до ~4 px (два прохода пасса). Только если ≥10 из 24 соседей —
        // точки одной поверхности (разброс глубины < 15 см); у краёв силуэта соседей меньше.
        int cnt = 0; vec3 sum = vec3(0.0); float zmin = 1e9; float zmax = -1e9;
        for(int i = -2; i <= 2; i++){
          for(int j = -2; j <= 2; j++){
            if(i == 0 && j == 0) continue;
            vec2 off = vec2(float(i), float(j)) * uTexel * max(uHoleStep, 1.0);
            float dn = texture(uDep, vUv + off).r;
            if(dn < 1.0){ cnt++; sum += texture(uCol, vUv + off).rgb; float zn = lin(dn); zmin = min(zmin, zn); zmax = max(zmax, zn); }
          }
        }
        if(cnt >= 10 && (zmax - zmin) < 0.15){ frag = vec4(sum / float(cnt), 1.0); return; }
      }
      frag = vec4(c, 1.0); return;
    }
    // r199 «Фото (Lixel)»: подавление цветового зерна старого recolor. По умолчанию усредняются
    // ТОЛЬКО Cb/Cr (яркость/резкость не мылится); uSmoothY — опциональное мягкое подавление luma-выбросов
    // (билатеральное, с узким окном по яркости), по умолчанию 0. Края/глубина не смешиваются с фоном.
    float yMedG = 0.0;
    if(uSmooth > 0.0 || uSmoothY > 0.0){
      float y0 = dot(c, vec3(0.2126,0.7152,0.0722));
      vec3 accC = c; float wC = 1.0;
      // r202: luma — медиана 3×3 (uMedianR=1) или разреженная 5×5 (uMedianR=2, 9 отсчётов по радиусу 2).
      // Chroma — среднее по ДВУМ кольцам (r=1 и r=2), это дополнительно −~35 % хрома-шума без потери luma.
      float lv[9]; lv[0] = y0;
      for(int i = 0; i < 8; i++){
        float a = float(i) * 0.7853981634;
        vec2 dir = vec2(cos(a), sin(a)) * uTexel;
        float dn1 = texture(uDep, vUv + dir).r;
        vec3 cn1 = texture(uCol, vUv + dir).rgb;
        float dyn1 = dot(cn1, vec3(0.2126,0.7152,0.0722));
        float ok1 = (dn1 >= 1.0 ? 0.0 : 1.0);
        accC += cn1 * (ok1 * exp(-abs(dyn1 - y0) * 9.0)); wC += ok1 * exp(-abs(dyn1 - y0) * 9.0);
        float dn2 = texture(uDep, vUv + dir * 2.0).r;
        vec3 cn2 = texture(uCol, vUv + dir * 2.0).rgb;
        float dyn2 = dot(cn2, vec3(0.2126,0.7152,0.0722));
        float ok2 = (dn2 >= 1.0 ? 0.0 : 1.0);
        accC += cn2 * (ok2 * 0.55 * exp(-abs(dyn2 - y0) * 9.0)); wC += ok2 * 0.55 * exp(-abs(dyn2 - y0) * 9.0);
        float dn3 = texture(uDep, vUv + dir * 3.0).r;
        vec3 cn3 = texture(uCol, vUv + dir * 3.0).rgb;
        float dyn3 = dot(cn3, vec3(0.2126,0.7152,0.0722));
        float ok3 = (dn3 >= 1.0 ? 0.0 : 1.0);
        accC += cn3 * (ok3 * 0.30 * exp(-abs(dyn3 - y0) * 9.0)); wC += ok3 * 0.30 * exp(-abs(dyn3 - y0) * 9.0);
        lv[i + 1] = (uMedianR > 1.5 ? (ok2 > 0.5 ? dyn2 : y0) : (ok1 > 0.5 ? dyn1 : y0));
      }
      // сортировка вставками 9 значений (медиана = lv[4])
      for(int i = 1; i < 9; i++){
        float key = lv[i]; int j = i - 1;
        for(int k = 0; k < 8; k++){
          if(j >= 0 && lv[j] > key){ lv[j + 1] = lv[j]; j--; }
        }
        lv[j + 1] = key;
      }
      vec3 avgC = accC / max(wC, 1e-4);
      float yMed = lv[4]; yMedG = yMed;
      float cb0 = -0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
      float cr0 = 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;
      float cbs = -0.168736 * avgC.r - 0.331264 * avgC.g + 0.5 * avgC.b;
      float crs = 0.5 * avgC.r - 0.418688 * avgC.g - 0.081312 * avgC.b;
      float Y = mix(y0, yMed, uSmoothY);
      float Cb = mix(cb0, cbs, uSmooth);
      float Cr = mix(cr0, crs, uSmooth);
      c = clamp(vec3(Y + 1.402 * Cr, Y - 0.344136 * Cb - 0.714136 * Cr, Y + 1.772 * Cb), 0.0, 1.0);
    }

    // r227: удаление одиночных тёмных/светлых точек-выбросов на поверхностях (мелкая «крапинка»,
    // «чёрные проколы» на белых панелях). Заменяем только яркость на медиану соседей той же
    // поверхности (медиана уже отфильтрована по глубине) — края объектов и мелкие детали не страдают.
    if(yMedG > 0.001){
      float yc = dot(c, vec3(0.2126,0.7152,0.0722));
      bool darkOut = (yc < yMedG * 0.55) && (yMedG > 0.10);
      bool brightOut = (yc > yMedG * 1.8 + 0.06) && (yMedG < 0.88);
      if(darkOut || brightOut){ c = clamp(c + vec3(yMedG - yc), 0.0, 1.0); }
    }
    if(uStrength > 0.0001){
      // r199 (по настройкам Lixel EdlOutline и замечанию lead): сначала билатерально сглаживаем глубину —
      // шум глубины на соседних точках не должен считаться контуром; затем контур только там, где разрыв
      // больше uEdlTol (3–5 см). Тёмная обводка ограничена clamp 0.55 — «чёрных» контуров на каждой точке нет.
      float z0 = lin(d0);
      float zs = z0, ws = 1.0;
      for(int i = 0; i < 8; i++){
        float a = float(i) * 0.7853981634;
        vec2 off = vec2(cos(a), sin(a)) * uTexel * uRadius;
        float dn = texture(uDep, vUv + off).r;
        if(dn >= 1.0) continue;
        float zn = lin(dn);
        float w = exp(-abs(zn - z0) / max(0.01, z0 * 0.002));
        zs += zn * w; ws += w;
      }
      zs /= max(ws, 1e-4);
      float sum = 0.0;
      for(int i = 0; i < 8; i++){
        float a = float(i) * 0.7853981634;
        vec2 off = vec2(cos(a), sin(a)) * uTexel * uRadius;
        float dn = texture(uDep, vUv + off).r;
        if(dn >= 1.0) continue;
        float zn = lin(dn);
        // r220 (разбор Lixel lsRender.dll: EdlOutline=2.2 — это радиус выборки в px, а не сила):
        // допуск EDL задаём ОТНОСИТЕЛЬНО глубины (1%), иначе на крупном плане наклонные и
        // шероховатые поверхности сами дают контур — «чёрная обводка» на каждой неровности.
        // Абсолютный uEdlTol (м) остаётся нижним порогом.
        float edlTol = max(uEdlTol, zs * 0.01);
        if(abs(zn - zs) > edlTol) sum += abs(log2(zs + 1e-3) - log2(zn + 1e-3));
      }
      // r220: мягче, чем в r199 (было *20.0 и порог 0.55) — у Lixel Exp_scale фиксирован,
      // тёмная обводка не превращается в «чёрные» контуры; для нашей шкалы 2.5/0.68.
      float shade = clamp(exp(-sum * uStrength * 2.5), 0.68, 1.0);
      c *= shade;
    }
    // r222: умеренная резкость (unsharp) на финальном композите — поднимает локальный контраст
    // «фотографичности» на SSAA-кадре, не возвращая крапинку (соседи уже усреднены суперсэмплингом).
    // r227: резкость БЕЗ «чёрной обводки»: подъём локального контраста ограничен диапазоном
    // яркости соседей (не выходим за уже наблюдаемые min/max) — unsharp больше не даёт тёмных
    // и светлых ореолов вокруг проводов, окон и краёв объектов; правим только яркость, цвет сохраняем.
    if(uSharpen > 0.0001){
      const vec3 LUM = vec3(0.2126,0.7152,0.0722);
      vec3 acc = vec3(0.0); vec3 mn3 = c; vec3 mx3 = c; float wsum = 0.0;
      for(int i = 0; i < 8; i++){
        float a = float(i) * 0.7853981634;
        vec2 off = vec2(cos(a), sin(a)) * uTexel;
        float dn = texture(uDep, vUv + off).r;
        if(dn >= 1.0) continue;
        if(abs(lin(dn) - lin(d0)) > 0.05) continue;
        vec3 cn = texture(uCol, vUv + off).rgb;
        acc += cn; wsum += 1.0; mn3 = min(mn3, cn); mx3 = max(mx3, cn);
      }
      if(wsum > 3.0){
        vec3 blur = acc / wsum;
        float y0 = dot(c, LUM), yb = dot(blur, LUM);
        float ymin = min(dot(mn3, LUM), y0);
        float ymax = max(dot(mx3, LUM), y0);
        float ys = clamp(y0 + (y0 - yb) * uSharpen, ymin, ymax);
        c = clamp(c + vec3(ys - y0), mn3, mx3);
      }
    }
    frag = vec4(c, 1.0);
  }`;

  // Кэш сцены: статичная часть (облако, модель) лежит в текстурах цвета и глубины; при наведении курсора копируем её на экран (цвет + глубина),
  // а поверх рисуем только маркер и подсказки — без повторной отрисовки десятков миллионов точек.
  const SC_FS = `#version 300 es
  precision highp float; precision highp sampler2D; out vec4 frag;
  uniform sampler2D uCol; uniform sampler2D uDep;
  void main(){ ivec2 q = ivec2(gl_FragCoord.xy); frag = texelFetch(uCol, q, 0); gl_FragDepth = texelFetch(uDep, q, 0).r; }`;

  // Pick-проход «видимые точки»: рендер ID точек (gl_VertexID) в целочисленный буфер R32UI
  // с тестом глубины и реальным размером сплэта — как «Select visible» в CloudCompare/Metashape/VTK.
  // Кто впереди в пикселе, тот и попадает в выборку; перекрытые (за стеной/трубой) отбрасываются.
  const PICK_VS = `#version 300 es
  in vec3 aPos; uniform mat4 uMVP;
  uniform float uPointSize; uniform float uAttenuate; uniform float uPtScale; uniform float uPtMin; uniform float uPtMax; uniform float uGrow; uniform uint uIdBase;
  flat out uint vId; out vec3 vW;
  void main(){ vW=aPos; gl_Position = uMVP*vec4(aPos,1.0);
    float ps = uPointSize;
    if(uAttenuate>0.5){ ps = clamp(uPtScale/max(gl_Position.w,0.0001), uPtMin, uPtMax); }
    gl_PointSize = ps + uGrow; vId = uint(gl_VertexID) + uIdBase + 1u; }`;
  const PICK_FS = `#version 300 es
  precision highp float; precision highp int;
  uniform float uRound; uniform float uClipOn; uniform vec3 uClipMin; uniform vec3 uClipMax; flat in uint vId; in vec3 vW; out uvec4 frag;
  void main(){
    if(uClipOn>0.5 && (vW.x<uClipMin.x||vW.x>uClipMax.x||vW.y<uClipMin.y||vW.y>uClipMax.y||vW.z<uClipMin.z||vW.z>uClipMax.z)) discard;
    if(uRound>0.5){ vec2 pc=gl_PointCoord*2.0-1.0; if(dot(pc,pc)>1.0) discard; }
    frag = uvec4(vId, 0u, 0u, 1u);
  }`;

  const EDIT_POINT_ATTRIBUTES = ['intensity', 'classification'];
  function _editAttrsFor(viewer, bo) {
    const count = bo && bo.pos ? Math.floor(bo.pos.length / 3) : 0, attrs = {};
    EDIT_POINT_ATTRIBUTES.forEach(function (key) {
      const data = (bo && bo[key]) || (viewer && (key === 'intensity' ? viewer._intensityValues : viewer._classificationLabels));
      attrs[key] = data && data.length === count ? data : null;
    });
    return attrs;
  }
  function _subsetPointAttribute(values, indices) {
    if (!values) return null;
    const out = new values.constructor(indices.length);
    for (let i = 0; i < indices.length; i++) out[i] = values[indices[i]];
    return out;
  }
  function _concatPointAttribute(a, b) {
    if (!a && !b) return null;
    if (!a || !b) return null; // mismatched attribute coverage must not be fabricated
    const out = new a.constructor(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  }
  function _removeTail(values, count) {
    return values && count > 0 ? values.subarray(0, Math.max(0, values.length - count)) : values;
  }

  class Viewer3DGL {
    static isSupported() { try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2', { powerPreference: 'high-performance' })); } catch (e) { return false; } }
    constructor(canvas, onSelect) {
      this.canvas = canvas; this.onSelect = onSelect || function () { }; this.onHover = null; this.onMeasure = null;
      // r172: preserveDrawingBuffer:true заставлял драйвер копировать весь кадр каждый раз (сильный удар по FPS
    // на 2560×1400/120 млн точек); antialias для квадратных точек не нужен и тоже стоит fill-rate.
    // Снимки окна идут через Electron captureScreenshot; точечные canvas-снимки делаются сразу после render().
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false, powerPreference: 'high-performance', desynchronized: true }); if (!gl) throw new Error('WebGL2 unavailable');
      this.gl = gl; this.supportsTools = true;
      // Ревизия 26: видеокарта может сбросить изображение (нехватка видеопамяти, сброс драйвера при слишком тяжёлом кадре) — тогда
      // холст становится пустым (белым). Отрисовка останавливается, окно получает событие bim-gl-lost и предлагает открыть облако снова
      // с меньшим числом точек на экране.
      this._glLost = false;
      try { canvas.addEventListener('webglcontextlost', (e) => this._onGlLost(e), false); } catch (_) {}
      this.yaw = -0.7; this.pitch = -0.5; this.dist = 14; this.target = [0, 1.5, 0];
      this._fov = 50 * Math.PI / 180; this._run = false;
      this.showAI = true; this.selectedId = null;
      this.base = []; this.overlay = []; this.bbox = { mn: [-1, 0, -1], mx: [1, 3, 1] };
      this._octActive = false; this._octIndex = null; this._octFetch = null; this._octCache = null; this._octBudget = Infinity; this._octAll = true; this._octMovePct = 100; this._octIdleLimit = 0; this._octVramBytes = 0;
      this._octGeneration = 0; this._octFailures = null; this._octNow = null; // cancel stale node reads; bounded retry state
      this._interBudget = 128000000; this._perfProfile = 'balanced'; this._densityBoost = 1.4; this._motionPointCap = 0; // r241: потолок точек при вращении для 60+ FPS (в покое — полный кадр) // бюджет точек при движении камеры (порог плотности): 6 млн — без подвисаний на больших LAS
      this._selDepthMode = 0; this._selThrough = false; // режим глубины выделения: 0 тонко / 1 шире / 2 насквозь
      this._selGrowPx = null; // расширение точек-окклюдеров в pick-проходе (px); null = авто по режиму глубины
      this._selSubtract = false;   // режим снятия выделения (Alt / кнопка): рамка/лассо УБИРАЕТ точки
      this._selAccumulate = true;  // мультивыбор: каждая рамка/лассо ДОБАВЛЯЕТ к выбору
      this.section = { on: false, t: 1, min: [0, 0, 0], max: [1, 1, 1] }; this.measuring = false; this.measurePts = []; this.lod = false; this.isolate = false; this.walk = false;
      this.measureMode = 'distance'; this._measResult = null; this._measLabels = []; // режим измерения: point|distance|polyline|angle|area|plane|deviation
      this.measureSnap = true; this._measRefPlane = null; this._measHistory = []; // точный захват угол/ребро/плоскость (PrecisionSnap) — включён; опорная плоскость; история измерений
      this._measSnaps = []; this._hoverSnap = null; this._psCache = null; this._snapPx = 16;
      this.smartMeasure = true; this._smartAxisTolDeg = 10; // «умное» измерение расстояния: живые направляющие + привязка к осям
      this.theme = 'dark'; this._tween = null;
      // Качество облака (Патч 30): цветовой режим, яркость, множитель размера точки, EDL
      this._cloudDisplay = { pointSize: 1, opacity: 1, min: 0, max: 1, palette: 0, hideOutside: false };
      this._ptElev = false; this._cloudColorMode = 'rgb';
      this._ptBright = 1.0; this._ptSizeMul = 1; this._roundPoints = false; this._attenuate = false;
      // r172: базовый тон «как есть» (без пересвета): небольшой gain ×1.1, grade выключен; «Как в Lixel» — пресет.
      // Адаптивный размер точки по умолчанию: 2–3 px в покое (не жирно), в движении не меньше 2 px.
      this._autoPointSize = true; this._autoPointBasePx = 2.3; this._ptMaxCap = 4.0; this._softSplats = false; this._softSplatsLimit = 150000000; this._softForce = false; this._softSplatsFail = false; this._softPerfBad = 0; this._motionSizeScale = 0.9;
      // r199 «Фото (Lixel)»: плоский энергосберегающий сплэт + перспективная аттенюация одновременно,
      // размер 1.8…6 px по глубине/локальному шагу, яркость 1.0; экранное подавление цветового зерна.
      this._softFlat = false; this._photoSmooth = false; this._photoHoleFill = true; this._nearDensity = false; this._photoMinPx = 1.8; this._photoMaxPx = 6.0; this._photoSmoothK = 0.55; this._photoSmoothYK = 0; this._photoSize = false; this._softAlpha = false; this._photoMedianR = 1; this._photoSmoothPasses = 1;
    try { canvas.addEventListener('webglcontextlost', () => { this._softSplats = false; this._softSplatsFail = true; }); } catch (_) {}
      // r172: динамическое разрешение в движении не ниже 85 % (было 75 % → «мыло»).
      this._renderScale = 1; this._dynRes = true; this._dynScaleMoving = 0.9; this._qualityMode = 'auto';
      // r221: SSAA — суперсэмплинг в 2× по каждой оси (canvas 5120×2880 при окне 2560×1440),
      // затем композит в кадровый буфер окна. Убирает «крапинку» 1-px точек, как в Lixel Studio.
      this._ssaa = 1;
      this._streamCpuMaxPoints = 60000000;   // r172: CPU-копии только для небольших облаков; 120–590 млн — без копий
      this._denseFill = false; this._frameBox = false; // плотная заливка при приближении; чёрные рамки точек
      // Фотореалистичная цветокоррекция (тонмаппинг) — по умолчанию ВЫКЛ: убирает «пересвет/вымытость».
      this._grade = { on: false, exposure: 1.0, contrast: 1.0, saturation: 1.0, gamma: 1.0, tone: 0.0 };
      this._edl = false; this._edlReady = false; this._edlStrength = 1.0; this._edlRadius = 1.4; this._edlTol = 0.04;
      this._pickReady = false; // GPU-проход выбора видимых точек (ленивая инициализация)
      this._photo = false; this._photoSaved = null;   // фото-качество экскурсии
      this._edlAutoTried = false; // авто-EDL при первой загрузке облака (плотный «фото»-вид как в CloudCompare)
      this._lodBudget = 80000000; // видимый бюджет LOD (точек на экран) — максимум для мощных GPU (RTX 5070+)
      // Ниже этого порога облако рисуется ОДНИМ полным буфером (ВСЕ точки, без
      // страйд-прореживания LOD) — плотная картинка как в CloudCompare. LOD — только для гигантских облаков.
      this._lodThreshold = Number.POSITIVE_INFINITY; // порог «до бесконечности»: обычная загрузка всегда рисует ВСЕ точки одним буфером
      // v1059: предел одного VBO поднят до 96 млн — облака до ~90 млн (вкл. текущие 78 млн) рисуются ЦЕЛИКОМ,
      // как в CloudCompare (на RTX 5070 / 32 ГБ памяти). Более крупные проекты аккуратно прорежаются до этого уровня (выглядит сплошным).
      this._chunkPoints = 1000000; this._cullOn = true; this._moveSmart = true; this._smartK = 6; this._bigColorPoints = 12000000; this._segPoints = 48000000; this._maxSingleBuffer = Number.POSITIVE_INFINITY; // ревизия 15: облако крупнее _segPoints (48 млн) кладётся в НЕСКОЛЬКО буферов видеопамяти (по 576 МБ) и рисуется целиком — предела в 170 млн больше нет, прореживания нет
      this._initGL(); this._bind(); this._resize();
      // throttle resize по кадрам — иначе сильные зависания при тяге окна
      this._roRAF = 0;
      this._ro = () => { if (this._roRAF) return; this._roRAF = requestAnimationFrame(() => { this._roRAF = 0; this._resize(); this.render(); }); };
      window.addEventListener('resize', this._ro);
      // The workspace grid changes size after the viewer is constructed. A window-only
      // listener left the WebGL backing buffer at the small boot size and CSS stretched
      // it to the final viewport, changing its aspect ratio and blurring every point.
      this._canvasRO = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(this._ro) : null;
      if (this._canvasRO) this._canvasRO.observe(this.canvas);
    }

    _initGL() {
      const gl = this.gl;
      const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('shader: ' + gl.getShaderInfoLog(s)); return s; };
      const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
      this.prog = p; gl.useProgram(p);
      this.aPos = gl.getAttribLocation(p, 'aPos'); this.aNormal = gl.getAttribLocation(p, 'aNormal'); this.aColor = gl.getAttribLocation(p, 'aColor');
      this.aIntensity = gl.getAttribLocation(p, 'aIntensity');
      this.aClassification = gl.getAttribLocation(p, 'aClassification');
      this.aRad = gl.getAttribLocation(p, 'aRad');
      this.u = {};
      for (const k of ['uMVP', 'uColor', 'uUnlit', 'uLightDir', 'uAmbient', 'uClipOn', 'uClipDist', 'uClipMin', 'uClipMax', 'uUseVColor', 'uPointSize', 'uRound', 'uFrame', 'uSoft', 'uSoftFlat', 'uSoftAlpha', 'uAttenuate', 'uPtScale', 'uPtMin', 'uPtMax', 'uElevMode', 'uAttrMode', 'uElevMin', 'uElevMax', 'uBright', 'uGrade', 'uExposure', 'uContrast', 'uSaturation', 'uGamma', 'uTone', 'uCloudPass', 'uCloudOpacity', 'uPalette', 'uRadOn', 'uRadMin', 'uRadLog', 'uQOff', 'uQScale']) this.u[k] = gl.getUniformLocation(p, k);
      gl.uniform3f(this.u.uQScale, 1, 1, 1); gl.uniform3f(this.u.uQOff, 0, 0, 0);   // r9: обычные объекты рисуются без распаковки позиций
      gl.enable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE);
      const _tc = this._themeColors(); gl.clearColor(_tc.bg[0], _tc.bg[1], _tc.bg[2], 1);
    }
    // r210: программа для GLB/glTF с текстурой (UV + baseColorTexture). Создаётся лениво,
    // поэтому точечные облака и обычные меши не платят за лишний шейдер.
    _ensureTexProgram() {
      if (this._texProg) return this._texProg;
      const gl = this.gl;
      const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('tex shader: ' + gl.getShaderInfoLog(s)); return s; };
      const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, TEX_VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, TEX_FS)); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('tex link: ' + gl.getProgramInfoLog(p));
      this._texProg = p;
      this._texA = { aPos: gl.getAttribLocation(p, 'aPos'), aNormal: gl.getAttribLocation(p, 'aNormal'), aUV: gl.getAttribLocation(p, 'aUV') };
      this._texU = {};
      for (const k of ['uMVP', 'uTex', 'uColor', 'uAmbient', 'uLightDir', 'uClipOn', 'uClipMin', 'uClipMax', 'uUnlit']) this._texU[k] = gl.getUniformLocation(p, k);
      return p;
    }

    _resize() {
      // r145: масштаб рендера (динамическое разрешение во время вращения) — 1 в покое.
      const dpr = Math.min(window.devicePixelRatio || 1, 2) * (this._renderScale || 1) * (this._ssaa || 1);
      const w = this.canvas.clientWidth || 800, h = this.canvas.clientHeight || 600;
      const dw = Math.max(1, Math.round(w * dpr)), dh = Math.max(1, Math.round(h * dpr));
      if (this.canvas.width !== dw) this.canvas.width = dw;
      if (this.canvas.height !== dh) this.canvas.height = dh;
      this.gl.viewport(0, 0, dw, dh);
    }

    // ---------- object upload ----------
    // Ревизия 13: большие облака (десятки млн точек) загружаются в видеопамять порциями (bufferData(размер) + bufferSubData), без
    // гигантской временной копии; цвет у больших облаков хранится как 3 байта (нормированный UNSIGNED_BYTE) вместо 12 — 102 млн точек:
    // 1,23 ГБ позиции + 0,31 ГБ цвет вместо 2,5 ГБ. Картинка не меняется (8 бит на канал, как в файле).
    _bigBufferData(data) {
      const gl = this.gl, T = gl.ARRAY_BUFFER, CH = 8 * 1024 * 1024;
      if (!data || data.length <= CH * 2) { gl.bufferData(T, data, gl.STATIC_DRAW); return; }
      gl.bufferData(T, data.byteLength, gl.STATIC_DRAW);
      for (let i = 0; i < data.length; i += CH) gl.bufferSubData(T, i * data.BYTES_PER_ELEMENT, data.subarray(i, Math.min(data.length, i + CH)));
    }
    _bigColorBuffer(col) {
      const gl = this.gl, T = gl.ARRAY_BUFFER;
      if (!(col instanceof Float32Array) || col.length < 3 * (this._bigColorPoints || 12000000)) { gl.bufferData(T, col, gl.STATIC_DRAW); return false; }
      const CH = 3 * 2000000; gl.bufferData(T, col.length, gl.STATIC_DRAW);
      const tmp = new Uint8Array(CH);
      for (let i = 0; i < col.length; i += CH) {
        const e = Math.min(col.length, i + CH), n = e - i;
        for (let k = 0; k < n; k++) { const v = col[i + k] * 255 + 0.5; tmp[k] = v <= 0 ? 0 : v >= 255 ? 255 : v; }
        gl.bufferSubData(T, i, n === CH ? tmp : tmp.subarray(0, n));
      }
      return true;
    }
    // r210: цвет вершин меша может быть уже байтами (Uint8Array, как в PLY) — грузим как есть,
    // это в 4 раза меньше видеопамяти и JS-памяти. Возвращает тип для vertexAttribPointer.
    _uploadColorArray(col) {
      const gl = this.gl, T = gl.ARRAY_BUFFER;
      if (col instanceof Uint8Array || col instanceof Uint8ClampedArray) { gl.bufferData(T, col, gl.STATIC_DRAW); return 'u8'; }
      return this._bigColorBuffer(col) ? 'u8' : 'f32';
    }
    // Ревизия 15: облако крупнее _segPoints делится на сегменты — отдельные буферы видеопамяти (позиции Float32, цвет 3 байта; интенсивность и
    // классы — лениво, только когда включён такой цвет). Рисуются все сегменты подряд: ВСЕ точки файла, сколько бы их ни было (ограничение
    // в 2 ГБ на один буфер WebGL больше не мешает). Если видеопамяти не хватило — рисуются сегменты, которые поместились; об этом сообщается.
    _makeSegObj(o) {
      const gl = this.gl, T = gl.ARRAY_BUFFER, S = Math.max(1000000, this._segPoints | 0), n = Math.floor(o.pos.length / 3), segs = [];
      const CH = Math.max(1000, this._chunkPoints | 0);
      let drawn = 0;
      if (gl.getError) gl.getError();
      for (let st = 0; st < n; st += S) {
        const m = Math.min(S, n - st), vao = gl.createVertexArray(); gl.bindVertexArray(vao);
        const pb = gl.createBuffer(); gl.bindBuffer(T, pb); this._bigBufferData(o.pos.subarray(st * 3, (st + m) * 3));
        gl.enableVertexAttribArray(this.aPos); gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
        let cb = null, u8 = false;
        if (o.col && this.aColor >= 0) { cb = gl.createBuffer(); gl.bindBuffer(T, cb); u8 = this._bigColorBuffer(o.col.subarray(st * 3, (st + m) * 3)); gl.enableVertexAttribArray(this.aColor); gl.vertexAttribPointer(this.aColor, 3, u8 ? gl.UNSIGNED_BYTE : gl.FLOAT, !!u8, 0, 0); }
        gl.bindVertexArray(null);
        if (gl.getError && gl.getError() === gl.OUT_OF_MEMORY) {
          try { gl.deleteVertexArray(vao); gl.deleteBuffer(pb); if (cb) gl.deleteBuffer(cb); } catch (_) {}
          break;
        }
        segs.push({ vao, pb, cb, ib: null, kb: null, start: st, n: m, boxes: null, chunk: CH }); drawn += m;
      }
      if (!segs.length) throw new Error('Не хватило видеопамяти для облака (' + n.toLocaleString('ru-RU') + ' точек)');
      o._segs = segs; o._gpuCount = drawn; o._vao = segs[0].vao; o._pb = segs[0].pb; o._cb = segs[0].cb; o.count = n; o._chunked = true;
      if (drawn < n) { this._gpuShort = { drawn, total: n }; try { if (typeof window !== 'undefined' && window.dispatchEvent && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('bim-gpu-short', { detail: { drawn, total: n } })); } catch (_) {} }
      else this._gpuShort = null;
      // рамки кирпичей (по CH подряд идущих точек): по ним не рисуются точки вне экрана; общая рамка облака — из них же
      let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]; const P = o.pos;
      for (const sg of segs) {
        const nc = Math.ceil(sg.n / CH), B = new Float32Array(nc * 6);
        for (let c = 0; c < nc; c++) {
          const i0 = (sg.start + c * CH) * 3, i1 = (sg.start + Math.min(sg.n, (c + 1) * CH)) * 3;
          let a0 = Infinity, a1 = Infinity, a2 = Infinity, b0 = -Infinity, b1 = -Infinity, b2 = -Infinity;
          for (let i = i0; i < i1; i += 3) { const x = P[i], y = P[i + 1], z = P[i + 2]; if (x < a0) a0 = x; if (x > b0) b0 = x; if (y < a1) a1 = y; if (y > b1) b1 = y; if (z < a2) a2 = z; if (z > b2) b2 = z; }
          B[c * 6] = a0; B[c * 6 + 1] = a1; B[c * 6 + 2] = a2; B[c * 6 + 3] = b0; B[c * 6 + 4] = b1; B[c * 6 + 5] = b2;
          if (a0 < mn[0]) mn[0] = a0; if (a1 < mn[1]) mn[1] = a1; if (a2 < mn[2]) mn[2] = a2; if (b0 > mx[0]) mx[0] = b0; if (b1 > mx[1]) mx[1] = b1; if (b2 > mx[2]) mx[2] = b2;
        }
        sg.boxes = B;
      }
      o.aabb = { mn, mx };
      return o;
    }
    // ленивая загрузка интенсивности/классов в буферы сегментов (только при включённом таком цвете: 4 и 1 Б на точку видеопамяти)
    _segEnsureAttr(o, kind) {
      const gl = this.gl, T = gl.ARRAY_BUFFER, isI = kind === 'intensity';
      const data = isI ? (o.intensity || this._intensityValues) : (this._classificationLabels || o.classification);
      const loc = isI ? this.aIntensity : this.aClassification, key = isI ? 'ib' : 'kb';
      if (loc < 0) return;
      for (const sg of o._segs) {
        if (sg[key] || sg.start >= (o._gpuCount || 0)) continue;
        // облако, прочитанное частями: у каждого сегмента свои массивы (интенсивность uint16 → в шейдер 0…1, класс uint8)
        const own = o._stream ? (isI ? sg.intensity : sg.classification) : null;
        const src = own || (o._stream ? null : (data && data.subarray ? data.subarray(sg.start, sg.start + sg.n) : null));
        if (!src) continue;
        const b = gl.createBuffer(); gl.bindVertexArray(sg.vao); gl.bindBuffer(T, b);
        gl.bufferData(T, src, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(loc);
        if (isI) gl.vertexAttribPointer(loc, 1, own ? gl.UNSIGNED_SHORT : gl.FLOAT, !!own, 0, 0); else gl.vertexAttribPointer(loc, 1, gl.UNSIGNED_BYTE, false, 0, 0);
        gl.bindVertexArray(null); sg[key] = b;
      }
    }
    _segDropAttr(o, kind) {
      const gl = this.gl, key = kind === 'intensity' ? 'ib' : 'kb';
      if (o._segs) for (const sg of o._segs) if (sg[key]) { try { gl.deleteBuffer(sg[key]); } catch (_) {} sg[key] = null; }
    }
    // Экранная площадь рамки кирпича в пикселях: -1 — рамка целиком вне экрана (кирпич не рисуем); Infinity — рамка пересекает плоскость камеры.
    // B — массив рамок (min x,y,z, max x,y,z), o — смещение рамки в нём. Запас по краю экрана ≈ 3 %, чтобы спрайты точек не обрезались у границы.
    _boxScreenArea(M, B, o, W, H) {
      const G = 1.03; let l = 0, r = 0, b = 0, t = 0, nn = 0, ff = 0, behind = 0, x0 = 1e30, y0 = 1e30, x1 = -1e30, y1 = -1e30;
      for (let i = 0; i < 8; i++) {
        const x = (i & 1) ? B[o + 3] : B[o], y = (i & 2) ? B[o + 4] : B[o + 1], z = (i & 4) ? B[o + 5] : B[o + 2];
        const cx = M[0] * x + M[4] * y + M[8] * z + M[12], cy = M[1] * x + M[5] * y + M[9] * z + M[13];
        const cz = M[2] * x + M[6] * y + M[10] * z + M[14], cw = (M[3] * x + M[7] * y + M[11] * z + M[15]) * G;
        if (cx < -cw) l++; if (cx > cw) r++; if (cy < -cw) b++; if (cy > cw) t++; if (cz < -cw) nn++; if (cz > cw) ff++;
        if (cw <= 1e-9) behind++; else { const nx = cx / cw, ny = cy / cw; if (nx < x0) x0 = nx; if (nx > x1) x1 = nx; if (ny < y0) y0 = ny; if (ny > y1) y1 = ny; }
      }
      if (l === 8 || r === 8 || b === 8 || t === 8 || nn === 8 || ff === 8) return -1;
      if (behind) return Infinity;
      if (x0 < -1) x0 = -1; if (x1 > 1) x1 = 1; if (y0 < -1) y0 = -1; if (y1 > 1) y1 = 1;
      return Math.max(0, x1 - x0) * 0.5 * W * Math.max(0, y1 - y0) * 0.5 * H;
    }
    // План кадра для облака из кирпичей: сколько точек каждого кирпича рисовать. 0 — кирпич вне экрана (не рисуется вовсе).
    // budget — «не больше стольких точек» (при движении; из «Авто»/процента), он делится только между ВИДИМЫМИ кирпичами;
    // при движении дополнительно (если включено) отбрасываются точки, которые не добавляют ничего видимого: их больше K на пиксель рамки.
    _planChunks(o, budget) {
      const gl = this.gl, M = this._lastVP || this._vp(), cv = gl.canvas, W = cv.width || 800, H = cv.height || 600;
      let nChunks = 0; for (const sg of o._segs) nChunks += sg.boxes ? sg.boxes.length / 6 : 1;
      let takes = o._planTakes; if (!takes || takes.length !== nChunks) { takes = o._planTakes = new Uint32Array(nChunks); o._planAreas = new Float64Array(nChunks); }
      const areas = o._planAreas;
      let V = 0, culled = 0, ci = 0;
      for (const sg of o._segs) {
        if (!sg.boxes) { takes[ci] = sg.n; areas[ci] = Infinity; V += sg.n; ci++; continue; }
        const nc = sg.boxes.length / 6, CH = sg.chunk;
        for (let c = 0; c < nc; c++, ci++) {
          const cn = Math.min(CH, sg.n - c * CH), area = this._boxScreenArea(M, sg.boxes, c * 6, W, H);
          areas[ci] = area;
          if (area < 0) { takes[ci] = 0; culled += cn; } else { takes[ci] = cn; V += cn; }
        }
      }
      const reduce = !!o._shuffled;
      const share = (reduce && budget < V) ? Math.max(0, budget) / V : 1;
      const smart = reduce && !!this._interacting && this._moveSmart !== false, K = this._smartK || 6;
      // r199 «Фото»: в движении бюджет делится не одинаковой долей каждому кирпичу, а по его экранной площади —
      // точки у камеры/на крупных кирпичах получают больше, дальние не пересэмплируются. Это view-dependent
      // плотность в пределах уже загруженного облака (без постройки octree и без повторного чтения файла).
      let sumA = 0;
      if (this._nearDensity && share < 1) for (let q = 0; q < takes.length; q++) if (takes[q] > 0) { const a = areas[q]; sumA += Math.min(Number.isFinite(a) ? a : W * H, W * H); }
      let drawn = 0; ci = 0;
      for (const sg of o._segs) {
        const nc = sg.boxes ? sg.boxes.length / 6 : 1, CH = sg.boxes ? sg.chunk : sg.n;
        for (let c = 0; c < nc; c++, ci++) {
          let t = takes[ci];
          if (t > 0) {
            if (share < 1) {
              if (sumA > 0) { const a = Math.min(Number.isFinite(areas[ci]) ? areas[ci] : W * H, W * H); t = Math.max(1, Math.min(t, Math.ceil(budget * a / sumA))); }
              else t = Math.max(1, Math.ceil(t * share));
            }
            if (smart && areas[ci] !== Infinity) { const cap = Math.max(64, Math.ceil(K * areas[ci])); if (cap < t) t = cap; }
            takes[ci] = t; drawn += t;
          }
        }
      }
      return { takes, visible: V, drawn, culled, total: o._gpuCount || o.count, chunks: nChunks };
    }
    _drawPointSegs(o, dc, attrMode, plan) {
      const gl = this.gl;
      if (attrMode === 2) this._segEnsureAttr(o, 'intensity'); else if (attrMode === 3) this._segEnsureAttr(o, 'classification');
      if (!plan) {
        const lim = Math.min(dc, o._gpuCount || dc);
        for (const sg of o._segs) { if (sg.start >= lim) break; gl.bindVertexArray(sg.vao); gl.drawArrays(gl.POINTS, 0, Math.min(sg.n, lim - sg.start)); }
        this._cullStats = null;
        return lim;
      }
      // рисуем по кирпичам: подряд идущие целиком видимые кирпичи сливаются в один вызов
      const takes = plan.takes; let ci = 0, calls = 0;
      for (const sg of o._segs) {
        gl.bindVertexArray(sg.vao);
        const nc = sg.boxes ? sg.boxes.length / 6 : 1, CH = sg.boxes ? sg.chunk : sg.n;
        let runS = -1, runN = 0;
        for (let c = 0; c < nc; c++, ci++) {
          const cs = c * CH, cn = Math.min(CH, sg.n - cs), t = takes[ci];
          if (t === cn) { if (runS >= 0 && runS + runN === cs) runN += cn; else { if (runN) { gl.drawArrays(gl.POINTS, runS, runN); calls++; } runS = cs; runN = cn; } continue; }
          if (runN) { gl.drawArrays(gl.POINTS, runS, runN); calls++; runS = -1; runN = 0; }
          if (t > 0) { gl.drawArrays(gl.POINTS, cs, t); calls++; }
        }
        if (runN) { gl.drawArrays(gl.POINTS, runS, runN); calls++; }
      }
      this._cullStats = { drawn: plan.drawn, visible: plan.visible, culled: plan.culled, total: plan.total, calls: calls, chunks: plan.chunks };
      return plan.drawn;
    }
    _drawPickPoints(bo) {
      const gl = this.gl, segs = bo._segs || [{ pb: bo._pb, start: 0, n: bo.count }];
      // ревизия 16: кирпичи вне экрана в проходе выбора тоже не рисуются (для облака в сотни млн точек это разница между мгновенным и тяжёлым выбором)
      const cull = !!(bo._segs && bo._chunked && this._cullOn !== false), M = cull ? (this._lastVP || this._vp()) : null, W = gl.canvas.width || 800, H = gl.canvas.height || 600;
      for (const sg of segs) {
        if (bo._gpuCount && sg.start >= bo._gpuCount) break;
        gl.bindBuffer(gl.ARRAY_BUFFER, sg.pb); gl.enableVertexAttribArray(this._pickAPos); gl.vertexAttribPointer(this._pickAPos, 3, gl.FLOAT, false, 0, 0);
        if (this._pickU.uIdBase) gl.uniform1ui(this._pickU.uIdBase, sg.start);
        if (cull && sg.boxes) {
          const nc = sg.boxes.length / 6, CH = sg.chunk; let runS = -1, runN = 0;
          for (let c = 0; c < nc; c++) {
            const cs = c * CH, cn = Math.min(CH, sg.n - cs);
            if (this._boxScreenArea(M, sg.boxes, c * 6, W, H) < 0) { if (runN) { gl.drawArrays(gl.POINTS, runS, runN); runN = 0; runS = -1; } continue; }
            if (runN) runN += cn; else { runS = cs; runN = cn; }
          }
          if (runN) gl.drawArrays(gl.POINTS, runS, runN);
        } else gl.drawArrays(gl.POINTS, 0, sg.n);
      }
      if (bo._segs && this._pickU.uIdBase) gl.uniform1ui(this._pickU.uIdBase, 0);
    }
    _makeObj(o) {
      if (o._stream) return o;   // ревизия 16: облако, читаемое частями, — буферы видеопамяти добавляются по мере чтения (addCloudStreamSegment)
      if (o._lodBuild) return this._makeLodObj(o);
      if (o.points && !o.line && o.pos && o.pos.length / 3 > Math.max(1000000, this._segPoints | 0) && o.pos.subarray) return this._makeSegObj(o);
      const gl = this.gl; const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const pb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pb); this._bigBufferData(o.pos);
      gl.enableVertexAttribArray(this.aPos); gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
      if (o.nor) { const nb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, nb); gl.bufferData(gl.ARRAY_BUFFER, o.nor, gl.STATIC_DRAW); gl.enableVertexAttribArray(this.aNormal); gl.vertexAttribPointer(this.aNormal, 3, gl.FLOAT, false, 0, 0); o._nb = nb; }
      else if (!o.points && !o.line) { try { gl.disableVertexAttribArray(this.aNormal); gl.vertexAttrib3f(this.aNormal, 0, 1, 0); } catch (_) {} }   // меш без нормалей: не normalize(0)
      if (o.col && this.aColor >= 0) { const cb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cb); const kind = this._uploadColorArray(o.col); gl.enableVertexAttribArray(this.aColor); if (kind === 'u8') gl.vertexAttribPointer(this.aColor, 3, gl.UNSIGNED_BYTE, true, 0, 0); else gl.vertexAttribPointer(this.aColor, 3, gl.FLOAT, false, 0, 0); o._cb = cb; }
      if (o.intensity && this.aIntensity >= 0) {
        const ib = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, ib);
        gl.bufferData(gl.ARRAY_BUFFER, o.intensity, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.aIntensity);
        gl.vertexAttribPointer(this.aIntensity, 1, gl.FLOAT, false, 0, 0);
        o._ib = ib;
      }
      if (o.classification && this.aClassification >= 0) {
        const kb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, kb);
        gl.bufferData(gl.ARRAY_BUFFER, o.classification, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.aClassification);
        gl.vertexAttribPointer(this.aClassification, 1, gl.UNSIGNED_BYTE, false, 0, 0);
        o._kb = kb;
      }
      // r210: индексированный меш — вершин в 3 раза меньше, чем в «супе» треугольников
      if (o.idx && o.idx.length) {
        const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, o.idx instanceof Uint32Array ? o.idx : Uint32Array.from(o.idx), gl.STATIC_DRAW);
        o._ib = ib; o.idxCount = o.idx.length; o.triCount = (o.idx.length / 3) | 0;
      } else if (o.pos && !o.points && !o.line) o.triCount = (o.pos.length / 9) | 0;
      // r210: GLB/glTF с baseColorTexture — UV в том же VAO (атрибут текстурной программы)
      if (o.uv && o.uv.length) {
        this._ensureTexProgram();
        const uv = o.uv instanceof Float32Array ? o.uv : new Float32Array(o.uv);
        const ub = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, ub); gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
        const loc = this._texA.aUV; gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0); o._ub = ub;
        // локации атрибутов двух программ могут не совпасть — продублируем pos/normal в VAO под текстурную программу
        if (this._texA.aPos !== this.aPos) { gl.enableVertexAttribArray(this._texA.aPos); gl.vertexAttribPointer(this._texA.aPos, 3, gl.FLOAT, false, 0, 0); }
        if (this._texA.aNormal !== this.aNormal) {
          if (o.nor) { gl.enableVertexAttribArray(this._texA.aNormal); gl.vertexAttribPointer(this._texA.aNormal, 3, gl.FLOAT, false, 0, 0); }
          else { try { gl.disableVertexAttribArray(this._texA.aNormal); gl.vertexAttrib3f(this._texA.aNormal, 0, 1, 0); } catch (_) {} }
        }
      }
      gl.bindVertexArray(null); o._vao = vao; o._pb = pb; o.count = o.pos.length / 3;
      if (!o.line) {
        let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
        const P = o.pos; for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
        o.aabb = { mn, mx };
        const ntri = o.idx ? (o.idx.length / 3) : (P.length / 9);
        if (!o.points && ntri > 1500) o._grid = buildGrid(P, o.idx);   // BVH-подобный ускоритель для тяжёлых мешей
      }
      return o;
    }
    _delObjs(list) { const gl = this.gl; for (const o of list) { if (o._lodCells) { for (const c of o._lodCells) { gl.deleteVertexArray(c.buf.vao); gl.deleteBuffer(c.buf.pb); if (c.buf.cb) gl.deleteBuffer(c.buf.cb); } o._lodCells = null; } if (o._lodCoarse) { gl.deleteVertexArray(o._lodCoarse.vao); gl.deleteBuffer(o._lodCoarse.pb); if (o._lodCoarse.cb) gl.deleteBuffer(o._lodCoarse.cb); o._lodCoarse = null; } if (o._segs) { for (const sg of o._segs) { try { gl.deleteVertexArray(sg.vao); gl.deleteBuffer(sg.pb); if (sg.cb) gl.deleteBuffer(sg.cb); if (sg.ib) gl.deleteBuffer(sg.ib); if (sg.kb) gl.deleteBuffer(sg.kb); if (sg.rb) gl.deleteBuffer(sg.rb); } catch (_) {} } o._segs = null; o._radModel = null; o._radSegReady = false; o._vao = null; o._pb = null; o._cb = null; } if (o._vao) gl.deleteVertexArray(o._vao); if (o._pb) gl.deleteBuffer(o._pb); if (o._nb) gl.deleteBuffer(o._nb); if (o._cb) gl.deleteBuffer(o._cb); if (o._ib) gl.deleteBuffer(o._ib); if (o._ub) gl.deleteBuffer(o._ub); if (o._kb) gl.deleteBuffer(o._kb); if (o._radVbo) { gl.deleteBuffer(o._radVbo); o._radVbo = null; o._rad = null; } } }
    _makeLodObj(o) {
      const gl = this.gl; const lb = o._lodBuild;
      const mkBuf = (pos, col) => {
        const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
        const pb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pb); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.aPos); gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
        let cb = null;
        if (col && this.aColor >= 0) { cb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cb); gl.bufferData(gl.ARRAY_BUFFER, col, gl.STATIC_DRAW); gl.enableVertexAttribArray(this.aColor); gl.vertexAttribPointer(this.aColor, 3, gl.FLOAT, false, 0, 0); }
        gl.bindVertexArray(null); return { vao, pb, cb, count: pos.length / 3 };
      };
      o._lodCells = lb.cells.map(c => ({ mn: c.mn, mx: c.mx, buf: mkBuf(c.pos, c.col) }));
      o._lodCoarse = mkBuf(lb.coarse.pos, lb.coarse.col);
      o._lod = true; o.aabb = { mn: lb.bbox.mn.slice(), mx: lb.bbox.mx.slice() }; o.count = o.pos.length / 3;
      o._vao = null; o._pb = null; o._lodBuild = null;
      return o;
    }
    _cellOutside(M, mn, mx) {
      let l = 0, r = 0, b = 0, t = 0, nn = 0, ff = 0;
      for (let i = 0; i < 8; i++) {
        const x = (i & 1) ? mx[0] : mn[0], y = (i & 2) ? mx[1] : mn[1], z = (i & 4) ? mx[2] : mn[2];
        const cx = M[0] * x + M[4] * y + M[8] * z + M[12];
        const cy = M[1] * x + M[5] * y + M[9] * z + M[13];
        const cz = M[2] * x + M[6] * y + M[10] * z + M[14];
        const cwp = M[3] * x + M[7] * y + M[11] * z + M[15];
        if (cx < -cwp) l++; if (cx > cwp) r++; if (cy < -cwp) b++; if (cy > cwp) t++; if (cz < -cwp) nn++; if (cz > cwp) ff++;
      }
      return l === 8 || r === 8 || b === 8 || t === 8 || nn === 8 || ff === 8;
    }
    _drawLod(o) {
      const gl = this.gl;
      const savedMax = o._ptMax || 8.0;
      gl.uniform1f(this.u.uPtMax, Math.max(savedMax, 4.0));
      gl.bindVertexArray(o._lodCoarse.vao); gl.drawArrays(gl.POINTS, 0, o._lodCoarse.count);
      gl.uniform1f(this.u.uPtMax, savedMax);
      const M = this._lastVP || this._vp(); const eye = this._eye(); const vis = [];
      for (const c of o._lodCells) {
        if (this._cellOutside(M, c.mn, c.mx)) continue;
        const cx = (c.mn[0] + c.mx[0]) / 2, cy = (c.mn[1] + c.mx[1]) / 2, cz = (c.mn[2] + c.mx[2]) / 2;
        const dd = (cx - eye[0]) * (cx - eye[0]) + (cy - eye[1]) * (cy - eye[1]) + (cz - eye[2]) * (cz - eye[2]);
        vis.push({ c: c, dd: dd });
      }
      vis.sort((a, b2) => a.dd - b2.dd);
      let budget = o._lodBudget || 4000000;
      for (const v of vis) { if (budget <= 0) break; gl.bindVertexArray(v.c.buf.vao); gl.drawArrays(gl.POINTS, 0, v.c.buf.count); budget -= v.c.buf.count; }
    }
    _setBase(objs) { if (this._prevObj) this.clearPreview(true); this._delObjs(this.base); this._psCache = null; this._psJob = null; this._yqCache = null; this._spTok = (this._spTok || 0) + 1; this.base = objs.map(o => this._makeObj(o)); this._recomputeBBox(); if (!this.base.some(o => o.points)) this._cloudRecord = null; this._notifyCloudChanged(); const _m = this.base[0]; if (_m && _m.points && !_m._lod && !_m._isSel && !_m._isStation && _m.count >= 20000) this._startSpacingField(_m); }
    // ревизия 7: локальный шаг точек (1 байт на точку) считается кусочками в простое — интерфейс не замирает, пока облако «дорисовывается»
    _startSpacingField(o) {
      if (o._segs) { this._startSegSpacing(o); return; }   // облако в нескольких буферах видеопамяти: поле по выборке, коды — посегментно
      const CC = (typeof window !== 'undefined' && window.CloudClean) || (typeof globalThis !== 'undefined' && globalThis.CloudClean);
      if (!CC || typeof CC.spacingGen !== 'function' || typeof setTimeout !== 'function') return;
      const tok = this._spTok, self = this; let gen = null;
      const tick = () => {
        if (tok !== self._spTok || self.base[0] !== o) return;
        try {
          if (!gen) gen = CC.spacingGen(o.pos, o.count, {});
          const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()); let r;
          do { r = gen.next(); } while (!r.done && (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0 < 14);
          if (r.done) { self._applySpacingField(o, r.value); return; }
        } catch (e) { try { console.warn('[cloud] локальный шаг точек недоступен:', e && e.message); } catch (_) {} return; }
        setTimeout(tick, 6);
      };
      setTimeout(tick, 30);
    }
    _applySpacingField(o, f) {
      const gl = this.gl; if (!gl || !o._vao || o._segs || this.aRad < 0 || !f || !f.codes || f.codes.length !== o.count) return false;
      const rb = gl.createBuffer(); if (!rb) return false;
      gl.bindVertexArray(o._vao); gl.bindBuffer(gl.ARRAY_BUFFER, rb); gl.bufferData(gl.ARRAY_BUFFER, f.codes, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(this.aRad); gl.vertexAttribPointer(this.aRad, 1, gl.UNSIGNED_BYTE, true, 0, 0); gl.bindVertexArray(null);
      if (o._radVbo) gl.deleteBuffer(o._radVbo);
      o._radVbo = rb; o._rad = { codes: f.codes, sMin: f.sMin, sMax: f.sMax, s0: f.s0 };
      try { console.info('[cloud] локальный шаг точек: ' + (f.sMin * 1000).toFixed(1) + '…' + (f.sMax * 1000).toFixed(1) + ' мм (по ячейкам ' + f.cells.toLocaleString('ru-RU') + ')'); } catch (_) {}
      this.render(); return true;
    }
    // Локальный шаг для облака из сегментов (любое число точек): модель поля считается по выборке, затем коды (1 байт на точку)
    // пишутся в буфер каждого сегмента кусочками в простое. Пока не готовы все сегменты — размер по среднему шагу (как раньше).
    _segPtsOf(o, sg) {
      if (sg.P && sg.P.length >= sg.n * 3) return { P: sg.P, off: 0 };
      if (!o._stream && o.pos && o.pos.length >= (sg.start + sg.n) * 3) return { P: o.pos, off: sg.start };
      return null;
    }
    _startSegSpacing(o) {
      const CC = (typeof window !== 'undefined' && window.CloudClean) || (typeof globalThis !== 'undefined' && globalThis.CloudClean);
      if (!CC || typeof CC.spacingModelGen !== 'function' || typeof setTimeout !== 'function' || this.aRad < 0 || !o || !o._segs || !o._segs.length) return false;
      for (const sg of o._segs) if (!this._segPtsOf(o, sg)) return false;   // копий точек в памяти нет — поле не из чего считать
      const tok = this._segRadTok = (this._segRadTok || 0) + 1, self = this;
      o._radSegReady = false; o._radModel = null;
      const sample = o._stream ? o.pos : o.pos, ns = Math.floor(sample.length / 3), weight = o._stream ? Math.max(1, o._stream.every || 1) : 1;
      if (ns < 20000) return false;
      let gen = null, si = 0, at = 0, buf = null;
      const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
      const tick = () => {
        if (tok !== self._segRadTok || self.base[0] !== o || !o._segs) return;
        try {
          const t0 = now();
          if (!o._radModel) {
            if (!gen) gen = CC.spacingModelGen(sample, ns, { weight });
            let r; do { r = gen.next(); } while (!r.done && now() - t0 < 14);
            if (!r.done) { setTimeout(tick, 6); return; }
            if (!r.value) return;
            o._radModel = r.value; si = 0; at = 0;
          }
          const M = o._radModel, gl = self.gl, T = gl.ARRAY_BUFFER, STEP = 1 << 20;
          while (si < o._segs.length && now() - t0 < 14) {
            const sg = o._segs[si], src = self._segPtsOf(o, sg);
            if (!src || !sg.vao) { si++; at = 0; continue; }
            if (at === 0) {
              if (sg.rb) { try { gl.deleteBuffer(sg.rb); } catch (_) {} }
              sg.rb = gl.createBuffer(); gl.bindBuffer(T, sg.rb); gl.bufferData(T, sg.n, gl.DYNAMIC_DRAW); sg.rbN = sg.n;
            }
            const e = Math.min(sg.n, at + STEP);
            if (!buf || buf.length < STEP) buf = new Uint8Array(STEP);
            const out = buf.subarray(0, e - at);
            CC.spacingCodes(M, src.P, src.off + at, src.off + e, out);
            gl.bindBuffer(T, sg.rb); gl.bufferSubData(T, at, out);
            at = e;
            if (at >= sg.n) { self._segRadAttach(sg); si++; at = 0; }
          }
          gl.bindBuffer(T, null);
          if (si < o._segs.length) { setTimeout(tick, 6); return; }
          o._radSegReady = true;
          try { console.info('[cloud] локальный шаг точек (сегменты: ' + o._segs.length + '): ' + (M.sMin * 1000).toFixed(1) + '…' + (M.sMax * 1000).toFixed(1) + ' мм'); } catch (_) {}
          self.render();
        } catch (e) { try { console.warn('[cloud] локальный шаг точек для сегментов недоступен:', e && e.message); } catch (_) {} }
      };
      setTimeout(tick, 30);
      return true;
    }
    _segRadAttach(sg) {
      const gl = this.gl; if (!sg.vao || !sg.rb) return;
      gl.bindVertexArray(sg.vao); gl.bindBuffer(gl.ARRAY_BUFFER, sg.rb);
      gl.enableVertexAttribArray(this.aRad); gl.vertexAttribPointer(this.aRad, 1, gl.UNSIGNED_BYTE, true, 0, 0); gl.bindVertexArray(null);
    }
    // после правки сегмента (хвост с точки from переписан, или буферы созданы заново) — коды шага пересчитываются по готовой модели
    _segRadRefresh(o, sg, from) {
      const M = o && o._radModel, gl = this.gl; if (!M || !gl || !sg || !sg.vao) return false;
      const CC = (typeof window !== 'undefined' && window.CloudClean) || (typeof globalThis !== 'undefined' && globalThis.CloudClean);
      const src = this._segPtsOf(o, sg); if (!CC || !src) { o._radSegReady = false; return false; }
      const T = gl.ARRAY_BUFFER;
      if (!sg.rb || !(sg.rbN >= sg.n)) { if (sg.rb) { try { gl.deleteBuffer(sg.rb); } catch (_) {} } sg.rb = gl.createBuffer(); gl.bindBuffer(T, sg.rb); gl.bufferData(T, Math.max(1, sg.n), gl.DYNAMIC_DRAW); sg.rbN = sg.n; from = 0; }
      from = Math.max(0, from | 0); if (from < sg.n) { const out = new Uint8Array(sg.n - from); CC.spacingCodes(M, src.P, src.off + from, src.off + sg.n, out); gl.bindBuffer(T, sg.rb); gl.bufferSubData(T, from, out); }
      gl.bindBuffer(T, null); this._segRadAttach(sg); return true;
    }
    getSpacingField() { const o = this.base && this.base[0]; const f = o && (o._rad || (o._radSegReady ? o._radModel : null)); return f ? { sMin: f.sMin, sMax: f.sMax, s0: f.s0, segments: !o._rad } : null; }
    _setOverlay(objs) { this._delObjs(this.overlay); this.overlay = objs.map(o => this._makeObj(o)); }

    _recomputeBBox() {
      let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (const o of this.base) { if (o.line) continue; if (o._stream && o.aabb) { for (let k = 0; k < 3; k++) { if (o.aabb.mn[k] < mn[k]) mn[k] = o.aabb.mn[k]; if (o.aabb.mx[k] > mx[k]) mx[k] = o.aabb.mx[k]; } continue; } for (let i = 0; i < o.pos.length; i += 3) for (let k = 0; k < 3; k++) { const v = o.pos[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; } }
      if (mn[0] === Infinity) { mn = [-1, 0, -1]; mx = [1, 3, 1]; }
      this.bbox = { mn, mx };
    }

    // ---------- theme (CAD dark / light) ----------
    _themeColors() {
      return this.theme === 'light'
        ? { bg: [0.933, 0.945, 0.961], grid: [0.78, 0.82, 0.88], wire: [0.58, 0.64, 0.74] }
        : { bg: [0.055, 0.063, 0.075], grid: [0.21, 0.24, 0.29], wire: [0.42, 0.47, 0.55] };
    }
    setTheme(theme) {
      this.theme = theme === 'light' ? 'light' : 'dark';
      const t = this._themeColors();
      if (this.gl) this.gl.clearColor(t.bg[0], t.bg[1], t.bg[2], 1);
      for (const o of this.base) { if (o.gkind === 'grid') o.color = t.grid; else if (o.gkind === 'wire') o.color = t.wire; }
      this.render();
    }

    // ---------- smooth camera ----------
    _tweenTo(to, dur) {
      dur = dur || 480;
      if (this._tween) cancelAnimationFrame(this._tween);
      const from = { yaw: this.yaw, pitch: this.pitch, dist: this.dist, target: this.target.slice() };
      const t0 = performance.now();
      const ease = k => 1 - Math.pow(1 - k, 3); // easeOutCubic
      const step = (now) => {
        const k = Math.min(1, (now - t0) / dur); const e = ease(k);
        this.yaw = from.yaw + (to.yaw - from.yaw) * e;
        this.pitch = from.pitch + (to.pitch - from.pitch) * e;
        this.dist = from.dist + (to.dist - from.dist) * e;
        this.target = [0, 1, 2].map(i => from.target[i] + (to.target[i] - from.target[i]) * e);
        this._interacting = (k < 1);
        this.render();
        if (k < 1) this._tween = requestAnimationFrame(step); else { this._tween = null; this._endInteractSoon(0); }
      };
      this._tween = requestAnimationFrame(step);
    }
    _stopTween() { if (this._tween) { cancelAnimationFrame(this._tween); this._tween = null; } }
    // Кадры: склеиваем несколько render() в один реальный кадр через rAF (не чаще частоты монитора).
    _onGlLost(e) {
      try { if (e && e.preventDefault) e.preventDefault(); } catch (_) {}
      if (this._glLost) return false; this._glLost = true;
      const bo = this.base && this.base[0], rec = this._cloudRecord || {};
      const detail = { loaded: (bo && (bo._gpuCount || bo.count)) || rec.loadedCount || 0, total: rec.sourceCount || 0, path: rec.sourceName || '', streaming: !!(bo && bo._stream) };
      try { if (typeof window !== 'undefined' && window.dispatchEvent && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('bim-gl-lost', { detail })); } catch (_) {}
      return true;
    }
    render() {
      if (this._glLost) return;
      // r145: любое движение камеры (в т.ч. программное, бенчмарк/тур) — это взаимодействие:
      // на время движения включаем бюджет точек, динамическое разрешение и мелкие точки;
      // после остановки (150 мс) — снова полная плотность. «В покое повышать, в движении снижать».
      try {
        const sig = (this.yaw || 0).toFixed(5) + ',' + (this.pitch || 0).toFixed(5) + ',' + (this.dist || 0).toFixed(4) +
          ',' + (this.target ? this.target[0].toFixed(4) + ',' + this.target[1].toFixed(4) + ',' + this.target[2].toFixed(4) : '');
        if (this._camSig && sig !== this._camSig && this._autoInteractCam !== false) { this._beginInteract(); this._endInteractSoon(150); }
        this._camSig = sig;
      } catch (e) { }
      this._sceneRev = (this._sceneRev | 0) + 1; this._queueFrame();
    }
    // Только динамика (маркер под курсором, подсказки, превью измерения): статичную сцену из кэша не перерисовываем
    renderOverlay() { this._queueFrame(); }
    _queueFrame() { if (this._rafPending) { this._dirty = true; return; } this._rafPending = true; this._dirty = false; const self = this; requestAnimationFrame(() => { self._rafPending = false; try { self._renderNow(); } catch (e) { console.warn('render', e); } if (self._dirty) { self._dirty = false; self._queueFrame(); } }); }
    // «Идёт взаимодействие»: во время вращения/панорамы/зума рисуем прореженное облако для плавности.
    _beginInteract() { this._interacting = true; if (this._idleT) { clearTimeout(this._idleT); this._idleT = 0; } this._applyDynRes(true); }
    _endInteractSoon(ms) { if (this._idleT) clearTimeout(this._idleT); const self = this; this._idleT = setTimeout(() => { self._idleT = 0; self._interacting = false; self._applyDynRes(false); self.render(); }, ms == null ? (self._octActive ? 320 : 160) : ms); }
    // r145: динамическое разрешение — во время вращения холст меньше (быстрее растеризация),
    // в покое возвращается 1:1 (резкая картинка). Выключается режимом «Высокое»/сеттингом.
    _applyDynRes(moving) {
      if (!this._dynRes) { if (this._renderScale !== 1) { this._renderScale = 1; try { this._resize(); } catch (e) { } } return; }
      const target = moving ? Math.max(0.85, Math.min(1, this._dynScaleMoving || 0.9)) : 1;
      if (Math.abs((this._renderScale || 1) - target) < 0.01) return;
      this._renderScale = target;
      try { this._resize(); } catch (e) { }
      try { this.render(); } catch (e) { }
    }
    // Однократное перемешивание точек (Fisher–Yates), чтобы префикс буфера был равномерной выборкой по всему облаку.
    _shuffleCloud(pos, col, intensity, classification) {
      const n = pos.length / 3; if (n < 2) return;
      const cs = col ? (col.length / n) | 0 : 0;
      for (let i = n - 1; i > 0; i--) {
        const j = (Math.random() * (i + 1)) | 0; if (j === i) continue;
        for (let k = 0; k < 3; k++) { const a = pos[i * 3 + k]; pos[i * 3 + k] = pos[j * 3 + k]; pos[j * 3 + k] = a; }
        if (cs) for (let k = 0; k < cs; k++) { const a = col[i * cs + k]; col[i * cs + k] = col[j * cs + k]; col[j * cs + k] = a; }
        if (intensity && intensity.length === n) { const a = intensity[i]; intensity[i] = intensity[j]; intensity[j] = a; }
        if (classification && classification.length === n) { const a = classification[i]; classification[i] = classification[j]; classification[j] = a; }
      }
    }

    _shuffleChunks(pos, col, intensity, classification) {
      const n = pos.length / 3; if (n < 2) return;
      const CH = Math.max(1000, this._chunkPoints | 0), cs = col ? (col.length / n) | 0 : 0;
      for (let a = 0; a < n; a += CH) {
        const m = Math.min(CH, n - a);
        for (let i = m - 1; i > 0; i--) {
          const j = (Math.random() * (i + 1)) | 0; if (j === i) continue;
          const p = (a + i) * 3, q = (a + j) * 3;
          for (let k = 0; k < 3; k++) { const t = pos[p + k]; pos[p + k] = pos[q + k]; pos[q + k] = t; }
          if (cs) { const pc = (a + i) * cs, qc = (a + j) * cs; for (let k = 0; k < cs; k++) { const t = col[pc + k]; col[pc + k] = col[qc + k]; col[qc + k] = t; } }
          if (intensity && intensity.length === n) { const t = intensity[a + i]; intensity[a + i] = intensity[a + j]; intensity[a + j] = t; }
          if (classification && classification.length === n) { const t = classification[a + i]; classification[a + i] = classification[a + j]; classification[a + j] = t; }
        }
      }
    }

    // ---------- geometry builders ----------
    _gridObj(w, d) {
      const pos = []; const step = 1, x0 = -w / 2, x1 = w / 2, z0 = -d / 2, z1 = d / 2;
      for (let x = -Math.ceil(w / 2); x <= Math.ceil(w / 2); x += step) pos.push(x, 0, z0, x, 0, z1);
      for (let z = -Math.ceil(d / 2); z <= Math.ceil(d / 2); z += step) pos.push(x0, 0, z, x1, 0, z);
      return { line: true, gkind: 'grid', pos: new Float32Array(pos), color: this._themeColors().grid };
    }
    _wireObj(cx, cy, cz, w, h, d, col) { return { line: true, gkind: 'wire', pos: boxEdges(cx, cy, cz, w, h, d), color: col }; }
    _boxObj(id, g, hex, status, el) { const b = boxGeom(g[0], g[1], g[2], g[3], g[4], g[5]); return { id, el, pos: b.pos, nor: b.nor, color: hex2rgb(hex), status }; }

    loadRoom(room) {
      this.room = room; this.selectedId = null; this.isolate = false; this._modelFull = null; this.lod = false; this._clearMeasure();
      const d = room.dims || { w: Math.sqrt(room.area_m2 || 16), d: Math.sqrt(room.area_m2 || 16), h: room.height_m || 3 };
      const w = d.w, dp = d.d, h = d.h; this.target = [0, h / 2, 0];
      const objs = [this._gridObj(w, dp), this._wireObj(0, h / 2, 0, w, h, dp, this._themeColors().wire)];
      const elems = (room.elements || []).filter(e => e.type !== 'стена'); const n = elems.length || 1;
      elems.forEach((el, i) => {
        const px = -w / 2 + w * (i + 1) / (n + 1); let g;
        switch (el.type) {
          case 'вентшахта': g = [px, h - 0.6, 0, 0.9, 0.9, dp * 0.8]; break;
          case 'труба': g = [px, 0.5, -dp / 2 + 0.4, 0.35, 0.35, dp * 0.85]; break;
          case 'кабель-канал': g = [px, h - 0.4, dp / 2 - 0.3, 0.5, 0.3, dp * 0.7]; break;
          case 'дверь': g = [px, 1.05, dp / 2 - 0.05, 1.0, 2.1, 0.12]; break;
          default: g = [px, 1.0, 0, 1.3, 2.0, 1.0];
        }
        objs.push(this._boxObj(el.id, g, TYPE_BASE[el.type] || '#6b7d99', el.ai_status || 'none', el));
      });
      this._setBase(objs); this._frame(); this.render();
    }

    loadGlb(arrayBuffer) {
      const dv = new DataView(arrayBuffer); if (dv.getUint32(0, true) !== 0x46546C67) throw new Error('Файл не является .glb');
      const total = dv.getUint32(8, true); let off = 12, json = null, bin = null;
      while (off < total) { const clen = dv.getUint32(off, true), ctype = dv.getUint32(off + 4, true); off += 8; const chunk = arrayBuffer.slice(off, off + clen); off += clen; if (ctype === 0x4E4F534A) json = JSON.parse(new TextDecoder('utf-8').decode(chunk)); else if (ctype === 0x004E4942) bin = new Uint8Array(chunk); }
      if (!json) throw new Error('В .glb нет JSON-чанка'); return this.loadGltf(json, bin ? [bin] : []);
    }

    // r210: GLB/glTF 2.0 — геометрия из примитивов (с учётом node-трансформов), цвета вершин,
    // материалы (baseColorFactor) и главное — baseColorTexture (PNG/JPEG из GLB) с UV.
    // Текстуры декодируются асинхронно и подставляются в объекты после загрузки, без блокировки UI.
    loadGltf(gltf, buffers) {
      if (!gltf || typeof gltf !== 'object') throw new Error('Пустой glTF');
      for (const k of ['accessors', 'bufferViews', 'meshes', 'nodes']) if (!Array.isArray(gltf[k])) gltf[k] = [];
      const toBytes = (uri) => {
        try {
          if (typeof uri !== 'string' || !/^data:/i.test(uri)) return null;
          const comma = uri.indexOf(',');
          if (comma < 0) return null;
          const meta = uri.slice(5, comma), b64 = uri.slice(comma + 1);
          const binStr = /;base64/i.test(meta) ? atob(b64) : decodeURIComponent(b64);
          const out = new Uint8Array(binStr.length);
          for (let i = 0; i < binStr.length; i++) out[i] = binStr.charCodeAt(i) & 255;
          return out;
        } catch (_) { return null; }
      };
      const bufData = (i) => {
        if (buffers && buffers[i]) return buffers[i];
        const b = (gltf.buffers || [])[i];
        return b && b.uri ? toBytes(b.uri) : null;
      };
      const getAcc = (i) => {
        const acc = gltf.accessors[i]; if (!acc || acc.bufferView == null) return null;
        const bv = gltf.bufferViews[acc.bufferView]; if (!bv) return null;
        const src = bufData(bv.buffer); if (!src) return null;
        const u8 = src instanceof Uint8Array ? src : new Uint8Array(src);
        const off = ((u8.byteOffset || 0) + (bv.byteOffset || 0) + (acc.byteOffset || 0));
        const Comp = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[acc.componentType];
        if (!Comp) return null;
        const num = acc.count * ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type] || 1);
        try { return new Comp(u8.buffer, u8.byteOffset + (bv.byteOffset || 0) + (acc.byteOffset || 0), num); } catch (_) { return null; }
      };
      // --- текстуры (ленивая асинхронная загрузка, кэш по индексу) ---
      this._glbTextures = (this._glbTextures || []);
      const jobs = new Map();
      const imageBytes = (imgIdx) => {
        const img = (gltf.images || [])[imgIdx]; if (!img) return null;
        if (img.bufferView != null) {
          const bv = gltf.bufferViews[img.bufferView]; if (!bv) return null;
          const src = bufData(bv.buffer); if (!src) return null;
          const u8 = src instanceof Uint8Array ? src : new Uint8Array(src);
          const start = (u8.byteOffset || 0) + (bv.byteOffset || 0);
          return { bytes: new Uint8Array(u8.buffer, start, bv.byteLength), mime: img.mimeType || (img.uri && /\.jpe?g$/i.test(img.uri) ? 'image/jpeg' : 'image/png') };
        }
        if (img.uri) { const b = toBytes(img.uri); if (b) return { bytes: b, mime: (img.uri.match(/^data:([^;,]+)/i) || [])[1] || 'image/png' }; }
        return null;
      };
      const texJob = (texIdx) => {
        if (texIdx == null) return null;
        if (jobs.has(texIdx)) return jobs.get(texIdx);
        const tex = (gltf.textures || [])[texIdx];
        const job = { tex: null, failed: false, texIdx };
        jobs.set(texIdx, job);
        const src = tex && imageBytes(tex.source);
        if (!src || typeof createImageBitmap !== 'function') { job.failed = true; return job; }
        try {
          const blob = new Blob([src.bytes], { type: src.mime || 'image/png' });
          createImageBitmap(blob).then((bmp) => {
            try {
              const gl = this.gl;
              const t = gl.createTexture();
              gl.bindTexture(gl.TEXTURE_2D, t);
              gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
              gl.generateMipmap(gl.TEXTURE_2D);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
              gl.bindTexture(gl.TEXTURE_2D, null);
              job.tex = t; this._glbTextures.push(t);
              try { bmp.close && bmp.close(); } catch (_) {}
              for (const o of this.base) if (o._texJob === job) { o._tex = t; o._texAmbient = 0.68; }
              this.render();
            } catch (e) { job.failed = true; try { console.warn('[glb] texture upload failed', e); } catch (_) {} }
          }).catch((e) => { job.failed = true; try { console.warn('[glb] texture decode failed', e && e.message); } catch (_) {} });
        } catch (e) { job.failed = true; }
        return job;
      };
      // --- геометрия ---
      const objs = [];
      const addPrimitive = (meshIdx, prim, world, meshName) => {
        if (!prim || prim.attributes == null || prim.mode === 1 || prim.mode === 0) return;
        const posAccIdx = prim.attributes.POSITION; if (posAccIdx == null) return;
        const Pa = getAcc(posAccIdx); if (!Pa) return;
        const Na = prim.attributes.NORMAL != null ? getAcc(prim.attributes.NORMAL) : null;
        const UvA = prim.attributes.TEXCOORD_0 != null ? getAcc(prim.attributes.TEXCOORD_0) : (prim.attributes.TEXCOORD != null ? getAcc(prim.attributes.TEXCOORD) : null);
        const Ca = prim.attributes.COLOR_0 != null ? getAcc(prim.attributes.COLOR_0) : null;
        const idx = prim.indices != null ? getAcc(prim.indices) : null;
        const vcount = idx ? idx.length : (Pa.length / 3);
        const gi = k => idx ? idx[k] : k;
        const mat = (gltf.materials || [])[prim.material] || null;
        const pbr = mat && mat.pbrMetallicRoughness || null;
        const factor = pbr && Array.isArray(pbr.baseColorFactor) ? pbr.baseColorFactor : (mat && Array.isArray(mat.baseColorFactor) ? mat.baseColorFactor : null);
        const hasTex = !!(pbr && pbr.baseColorTexture && pbr.baseColorTexture.index != null && UvA);
        const job = hasTex ? texJob(pbr.baseColorTexture.index) : null;
        const nmat = invert(world);
        const pos = [], nrm = [], uvs = [], cols = [];
        const caType = (Ca && gltf.accessors[prim.attributes.COLOR_0] || {}).type || 'VEC4';
        const caStride = caType === 'VEC3' ? 3 : 4;
        const caDiv = !Ca ? 1 : (Ca.constructor === Float32Array ? 1 : (Ca.constructor === Uint16Array ? 65535 : (Ca.constructor === Int8Array ? 127 : 255)));
        for (let t = 0; t + 2 < vcount; t += 3) {
          const wp = [], vis = [];
          for (let j = 0; j < 3; j++) {
            const vi = gi(t + j); vis.push(vi);
            wp.push(tpt(world, [Pa[vi * 3], Pa[vi * 3 + 1], Pa[vi * 3 + 2]]));
          }
          let wn;
          if (Na) wn = vis.map(vi => { const tt = tvec(nmat, [Na[vi * 3], Na[vi * 3 + 1], Na[vi * 3 + 2], 0]); return norm([tt[0], tt[1], tt[2]]); });
          else { const fn = norm(cross(sub(wp[1], wp[0]), sub(wp[2], wp[0]))); wn = [fn, fn, fn]; }
          for (let j = 0; j < 3; j++) {
            const vi = vis[j];
            pos.push(wp[j][0], wp[j][1], wp[j][2]);
            nrm.push(wn[j][0], wn[j][1], wn[j][2]);
            if (hasTex && UvA) uvs.push(UvA[vi * 2], UvA[vi * 2 + 1]);
            if (Ca && !hasTex) cols.push(Ca[vi * caStride] / caDiv, Ca[vi * caStride + 1] / caDiv, Ca[vi * caStride + 2] / caDiv);
          }
        }
        if (!pos.length) return;
        const o = {
          id: null, el: null, status: 'none',
          pos: new Float32Array(pos), nor: new Float32Array(nrm),
          color: factor ? [factor[0], factor[1], factor[2]] : hex2rgb('#8f9bb0'),
          _glb: true, _glbName: meshName || ('mesh ' + meshIdx)
        };
        if (uvs.length) o.uv = new Float32Array(uvs);
        if (!hasTex && cols.length) o.col = new Float32Array(cols);
        if (job) { o._texJob = job; if (job.tex) { o._tex = job.tex; o._texAmbient = 0.68; } }
        objs.push(o);
      };
      const visit = (nodeIdx, parent) => {
        const n = gltf.nodes[nodeIdx]; if (!n) return;
        const wm = mul(parent, nodeLocal(n));
        if (n.mesh != null && gltf.meshes[n.mesh]) {
          const mesh = gltf.meshes[n.mesh];
          for (const prim of (mesh.primitives || [])) addPrimitive(n.mesh, prim, wm, mesh.name);
        }
        (n.children || []).forEach(c => visit(c, wm));
      };
      const scene = gltf.scenes ? gltf.scenes[gltf.scene || 0] : null;
      if (gltf.nodes && scene && scene.nodes) scene.nodes.forEach(r => visit(r, ident()));
      else if (gltf.meshes) gltf.meshes.forEach((m, i) => (m.primitives || []).forEach(p => addPrimitive(i, p, ident(), m.name)));
      if (!objs.length) throw new Error('В glTF/GLB нет треугольной геометрии');
      this.room = null; this.selectedId = null; this.isolate = false; this._clearMeasure();
      this._undo = [];
      // glTF уже Y-up, своя система координат/CRS — прежние метаданные облака не наследуем
      this._srcXform = null; this._srcCrs = null; this._srcUnits = null;
      this._srcMeta = { kind: 'mesh', format: 'glTF/GLB', textures: jobs.size };
      this._classificationLabels = null; this._intensityValues = null; this._attributeWarnings = [];
      this._glbInfo = { objects: objs.length, textures: jobs.size, textured: [...jobs.values()].filter(j => !j.failed).length };
      this._modelFull = null; this.lod = false;
      this._setBase(objs);
      this.modelDims = this._computeModelDimsMulti(objs);
      this._srcMeta.tris = this.modelDims ? this.modelDims.tris : 0;
      this._frame(); this.render();
      if (typeof this.onModelDims === 'function' && this.modelDims) this.onModelDims(this.modelDims);
      return { objects: objs.length, textures: jobs.size, tris: this.modelDims && this.modelDims.tris };
    }
    _computeModelDimsMulti(objs) {
      if (!objs || !objs.length) return null;
      let dims = null, vol = 0, tris = 0, verts = 0;
      for (const o of objs) {
        const d = this._computeModelDims(o);
        if (!d) continue;
        if (!dims) dims = d;
        vol += d.volume || 0; tris += d.tris || 0; verts += d.vertices || 0;
      }
      if (!dims) return null;
      dims.volume = vol; dims.tris = tris; dims.vertices = verts;
      return dims;
    }

    // Облако точек (LAS/LAZ/E57/PLY): pos + поточечный цвет (col)
    _estimateSpacing(pos, n) {
      try {
        n = n | 0;
        if (!pos || n < 16 || pos.length < 48) return 0;
        const offs = [Math.floor(n * 0.5), Math.floor(n * 0.15), Math.floor(n * 0.82)];
        const W = Math.min(9000, n);
        let best = Infinity;
        const hash = (ix, iy, iz) => (((ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791)) | 0);
        for (const off0 of offs) {
          let start = off0; if (start + W > n) start = Math.max(0, n - W);
          const s = start * 3, e = (start + W) * 3;
          let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
          for (let i = s; i < e; i += 3) { const x = pos[i], y = pos[i + 1], z = pos[i + 2]; if (x < mnx) mnx = x; if (y < mny) mny = y; if (z < mnz) mnz = z; if (x > mxx) mxx = x; if (y > mxy) mxy = y; if (z > mxz) mxz = z; }
          const dx = mxx - mnx, dy = mxy - mny, dz = mxz - mnz;
          const diag = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
          const cell = diag / Math.max(4, Math.cbrt(W));
          if (!(cell > 0) || !isFinite(cell)) continue;
          const inv = 1 / cell;
          const grid = new Map();
          for (let i = s; i < e; i += 3) {
            const ix = Math.floor((pos[i] - mnx) * inv), iy = Math.floor((pos[i + 1] - mny) * inv), iz = Math.floor((pos[i + 2] - mnz) * inv);
            const k = hash(ix, iy, iz); let a = grid.get(k); if (!a) { a = []; grid.set(k, a); } a.push(i);
          }
          const dists = [];
          const qStride = Math.max(1, Math.floor(W / 2500)) * 3;
          for (let i = s; i < e; i += qStride) {
            const px = pos[i], py = pos[i + 1], pz = pos[i + 2];
            const ix = Math.floor((px - mnx) * inv), iy = Math.floor((py - mny) * inv), iz = Math.floor((pz - mnz) * inv);
            let bestd = Infinity;
            for (let r = 1; r <= 2 && bestd === Infinity; r++) {
              for (let ddx = -r; ddx <= r; ddx++) for (let ddy = -r; ddy <= r; ddy++) for (let ddz = -r; ddz <= r; ddz++) {
                const a = grid.get(hash(ix + ddx, iy + ddy, iz + ddz)); if (!a) continue;
                for (let t = 0; t < a.length; t++) { const j = a[t]; if (j === i) continue; const ex = pos[j] - px, ey = pos[j + 1] - py, ez = pos[j + 2] - pz; const d2 = ex * ex + ey * ey + ez * ez; if (d2 < bestd) bestd = d2; }
              }
            }
            if (bestd < Infinity && bestd > 0) dists.push(Math.sqrt(bestd));
          }
          if (dists.length > 20) { dists.sort((a, b) => a - b); const med = dists[Math.floor(dists.length * 0.5)]; if (med > 0 && med < best) best = med; }
        }
        return (best < Infinity && best > 0) ? best : 0;
      } catch (e) { return 0; }
    }
    loadCloud(cloud, opts) {
      this.room = null; this.selectedId = null; this.isolate = false; this._clearMeasure();
      this._modelFull = null; this.lod = false;
      // Per-point attributes are tied to a specific point order. Keep a copy of
      // the previous state only long enough to flag edits that drop those fields.
      const priorIntensity = this._intensityValues || null;
      const priorClassification = this._classificationLabels || null;
      const priorWarnings = this._attributeWarnings || [];
      const priorMeta = this._srcMeta || {};
      this._classificationLabels = null; this._intensityValues = null;
      const meta = cloud.meta || {};
      // Preserve the source coordinate transform through edits/reloads of the same cloud.
      const priorSrc = this._srcXform || null, priorCrs = this._srcCrs || null;
      // Resolve view/display preservation before applying the quality profile.  In the
      // previous build `preserve` was read before its declaration and the fresh-cloud
      // display state was reset after the quality profile, leaving a 1 px cloud.
      const previous = this._cloudRecord;
      const named = opts && opts.sourceName;
      const preserve = !!(opts && opts.preserveView && previous && (!named || named === previous.sourceName));
      // Undo records reference point indices/arrays from one concrete cloud.
      // Never let Ctrl+Z from an unrelated import or project switch mutate a
      // newly loaded cloud; edits that explicitly preserve the same cloud keep
      // their history (delete/downsample/undo reloads).
      if (!preserve) this._undo = [];
      this._srcXform = meta.srcXform || (preserve ? priorSrc : null);
      this._srcCrs = meta.crsWkt || (preserve ? priorCrs : null);
      this._srcUnits = meta.units || (preserve ? this._srcUnits || priorMeta.units || null : null);
      this._srcMeta = Object.assign({}, preserve ? priorMeta : {}, meta);
      this._srcMeta.srcXform = this._srcXform;
      if (this._srcCrs) this._srcMeta.crsWkt = this._srcCrs;
      if (this._srcUnits) this._srcMeta.units = this._srcUnits;
      this._attributeWarnings = preserve ? priorWarnings.slice() : [];
      (meta.attributeWarnings || []).forEach(w => { if (w && !this._attributeWarnings.includes(w)) this._attributeWarnings.push(String(w)); });
      if (!preserve) {
        // ревизия 19: по умолчанию — самый маленький размер точки (1 px, как в CloudCompare); крупнее — ползунком «Размер точки»
        this._cloudDisplay = { pointSize:1, opacity:1, min:0, max:1, palette:0, hideOutside:false };
        this.cloudVisible = true; this._ptElev = false; this._cloudColorMode = 'rgb'; this._ptSizeMul = 1;
        this._denseFill = false; this._attenuate = false; this._roundPoints = false;
      }
      let n = Math.min(Math.floor(cloud.count || cloud.pos.length / 3), Math.floor(cloud.pos.length / 3));
      let intensity = cloud.intensity && cloud.intensity.length >= n ? cloud.intensity.subarray ? cloud.intensity.subarray(0, n) : new Float32Array(cloud.intensity.slice(0, n)) : null;
      let classification = cloud.classification && cloud.classification.length >= n ? cloud.classification.subarray ? cloud.classification.subarray(0, n) : new Uint8Array(cloud.classification.slice(0, n)) : null;
      if (preserve && priorIntensity && !intensity) this._attributeWarnings.push('Intensity потерян при операции, которая изменила состав/порядок точек');
      if (preserve && priorClassification && !classification) this._attributeWarnings.push('Classification потерян при операции, которая изменила состав/порядок точек');
      // LOD: для больших облаков строим октантную структуру (безопасный фолбэк на обычный рендер)
      let lodBuild = null;
      if (n > (this._lodThreshold || 40000000) && typeof window !== 'undefined' && window.PCLod && this.lodEnabled !== false) {
        try { lodBuild = window.PCLod.build(cloud.pos, cloud.col || null, { pointBudget: this._lodBudget || 4000000 }); } catch (e) { console.warn('LOD build failed, fallback to single buffer', e); lodBuild = null; }
      }
      // v1042: ЖЁСТКИЙ предел на один VBO. Без LOD (PCLod может отсутствовать) облако на 78–313 млн
      // точек = буфер в сотни МБ, который WebGL не может выделить → раньше это давало «Ошибка
      // открытия облака». Прореживаем равномерно до безопасного предела — облако всегда открывается.
      // Полная точность остаётся в файле на диске (авто-очистка и CloudCompare работают с ним).
      this._decimatedFrom = 0; this._decimatedTo = 0;
      if (!lodBuild && n > (this._maxSingleBuffer || 96000000)) {
        try {
          const cap = this._maxSingleBuffer || 96000000;
          const stride = Math.ceil(n / cap);
          if (stride > 1) {
            const outN = Math.floor(n / stride);
            const sp = cloud.pos; const dpos = new Float32Array(outN * 3);
            const sc = cloud.col || null; const dcol = sc ? new sc.constructor(outN * 3) : null;
            for (let i = 0, j = 0; j < outN; i += stride, j++) {
              const s3 = i * 3, d3 = j * 3;
              dpos[d3] = sp[s3]; dpos[d3 + 1] = sp[s3 + 1]; dpos[d3 + 2] = sp[s3 + 2];
              if (dcol) { dcol[d3] = sc[s3]; dcol[d3 + 1] = sc[s3 + 1]; dcol[d3 + 2] = sc[s3 + 2]; }
            }
            const di = intensity ? new intensity.constructor(outN) : null, dc = classification ? new classification.constructor(outN) : null;
            for (let i = 0, j = 0; j < outN; i += stride, j++) { if (di) di[j] = intensity[i]; if (dc) dc[j] = classification[i]; }
            intensity = di; classification = dc;
            cloud = { pos: dpos, col: dcol, intensity:di, classification:dc, count: outN, meta: cloud.meta, spacing: cloud.spacing, pointSize: cloud.pointSize };
            this._decimatedFrom = n; this._decimatedTo = outN; n = outN;
            try { if (typeof this.onDecimated === 'function') this.onDecimated(this._decimatedFrom, outN); } catch (e) {}
          }
        } catch (e) { console.warn('decimate fallback failed', e); }
      }
      const q = cloudQuality(n); const ps = q.pointSize;
      // При большом одном буфере — перемешаем один раз, чтобы адаптивный LOD при движении брал равномерную выборку.
      // v1010: реальный шаг между точками ДО перемешивания (в файле точки идут по порядку
      // сканирования, соседи рядом). После shuffle порядок теряется.
      // Если вызывающий передал уже известный шаг (перезагрузка после правки/чистки:
      // массив точек уже перемешан, и оценка по соседям дала бы мусор и «кубики»), берём его.
      let realSpacing = 0;
      if (cloud.spacing > 0 && isFinite(cloud.spacing)) { realSpacing = cloud.spacing; }
      else { try { realSpacing = this._estimateSpacing(cloud.pos, n); } catch (e) {} }
      // E57 scan ranges and poses are positional metadata; randomizing the
      // point buffer would silently associate records with the wrong scan on
      // export. Keep the acquisition order whenever that metadata is present.
      const hasScanOrderMetadata = Array.isArray(this._srcMeta && this._srcMeta.scans) && this._srcMeta.scans.length > 0;
      const canShuffle = !lodBuild && n > 2000000 && !hasScanOrderMetadata;
      // ревизия 16: крупное облако (несколько сегментов) перемешивается ВНУТРИ кирпичей — их рамки остаются верными, а первая доля точек кирпича — равномерная выборка
      if (canShuffle) { try { if ((this._segPoints | 0) > 0 && n > Math.max(1000000, this._segPoints | 0)) this._shuffleChunks(cloud.pos, cloud.col || null, intensity, classification); else this._shuffleCloud(cloud.pos, cloud.col || null, intensity, classification); } catch (e) { console.warn('shuffle skip', e); } }
      this._intensityValues = intensity ? new intensity.constructor(intensity) : null;
      this._classificationLabels = classification ? new Uint8Array(classification) : null;
      const baseObj = { id: null, points: true, pos: cloud.pos, col: cloud.col || null, intensity:this._intensityValues, classification:this._classificationLabels, pointSize: cloud.pointSize || ps, color: hex2rgb('#cfd6e2'), status: 'none' };
      if (lodBuild) { baseObj._lodBuild = lodBuild; baseObj._lodBudget = this._lodBudget || 4000000; }
      else if (canShuffle) { baseObj._shuffled = true; }
      this._setBase([baseObj]);
      // оценка среднего шага между точками → адаптивный размер точки вблизи
      const bc = this.bbox; const bw = bc.mx[0] - bc.mn[0], bh = bc.mx[1] - bc.mn[1], bd = bc.mx[2] - bc.mn[2];
      const area = 2 * (bw * bd + bw * bh + bd * bh) || 1; const diag = Math.sqrt(bw * bw + bh * bh + bd * bd) || 8;
      let spacing = Math.sqrt(area / Math.max(1, n)); spacing = Math.min(spacing, diag * 0.02);
      // v1010 «парсер плотности»: точный межточечный интервал модели -> сплэты закрывают ровно
      // зазоры (сплошная резкая поверхность), а не грубая оценка по габаритам bbox.
      let usedModel = false;
      if (realSpacing > 0 && isFinite(realSpacing) && realSpacing < spacing) { spacing = realSpacing; usedModel = true; }
      // Fresh clouds use perspective-aware square splats. The old unconditional reset
      // to a fixed 1 px point made distant scans sparse and visually low-resolution.
      // Preserve an explicitly selected mode only when reloading the same cloud.
      this._attenuate = preserve ? !!this._attenuate : true;
      try { console.info('[cloud] точек: ' + (n).toLocaleString('ru-RU') + ' · габариты ' + bw.toFixed(2) + '×' + bh.toFixed(2) + '×' + bd.toFixed(2) + ' м · шаг ~' + (spacing * 1000).toFixed(1) + ' мм' + (usedModel ? ' (по модели)' : ' (оценка bbox)')); } catch (e) {}
      const bo = this.base[0]; if (bo) { bo._spacing = spacing; bo._ptMax = q.ptMax; }
      // Авто-EDL для облаков: объём и резкость как в CloudCompare (плотная «фото»-картинка).
      // Best-effort с фолбеком на обычный рендер, если GPU не поддержит.
      if (!this._edlAutoTried) {
        this._edlAutoTried = true;
        this._edl = false; // v1061: EDL выключен по умолчанию — убирает чёрную обводку точек и чёрные зазоры. v1091: авто dense fill для PLY.
        if (typeof this.onQualityChange === 'function') { try { this.onQualityChange(); } catch (e) {} }
      }
      if (!preserve) { this._cloudDisplay.min = this.bbox.mn[1]; this._cloudDisplay.max = this.bbox.mx[1]; }
      this._cloudRecord={ sourceName:named || (preserve && previous.sourceName) || cloud.name || meta.name || 'Облако без имени', sourceCount:preserve?previous.sourceCount:(Number.isSafeInteger(meta.total)&&meta.total>=0?meta.total:null), loadedCount:n, format:meta.format || (preserve && previous.format) || '', hasRGB:(preserve && meta.colored==null && meta.hasRGB==null)?previous.hasRGB:(meta.hasRGB !== undefined ? !!meta.hasRGB : (meta.colored !== false && !!cloud.col)),
        hasColor: meta.colored !== false && !!cloud.col, hasIntensity:!!this._intensityValues, hasClassification:!!this._classificationLabels, revision:((previous&&previous.revision)||0)+1 };
      if (!this.getAvailableColorModes().includes(this.getColorMode())) {
        this._cloudColorMode = 'rgb';
        this._ptElev = false;
      }
      this.modelDims = this._computeCloudDims(meta, n);
      this._notifyCloudChanged();
      if (opts && opts.preserveView && this.bbox && this.target) { this.render(); } else { this._frame(); this.render(); }
      if (typeof this.onModelDims === 'function' && this.modelDims) this.onModelDims(this.modelDims);
      // Keep the project manifest in sync with every loaded/reloaded point cloud.
      // This is the single common path for file imports and geometry replacements.
      try {
        if (typeof window !== 'undefined' && typeof window.CustomEvent === 'function') {
          const sourcePath = named || (preserve && previous && previous.sourceName) || '';
          const displayName = cloud.name || meta.name || (sourcePath ? String(sourcePath).split(/[\\\\/]/).pop() : '') || 'Облако';
          window.dispatchEvent(new CustomEvent('lx-cloud-loaded', { detail: {
            name: displayName, path: sourcePath, count: n,
            sourceTransform: this._srcXform || null, crsWkt: this._srcCrs || null, units:this._srcUnits||null,
            attributeWarnings:this._attributeWarnings.slice()
          } }));
        }
      } catch (error) { try { console.warn('[cloud] project sync event failed', error); } catch (_) {} }
    }
    clearCloud() {
      this._clearMeasure();
      this.clearSelection();
      this.clearOctreeStream();
      this.room = null;
      this.selectedId = null;
      this.isolate = false;
      this.lod = false;
      this._modelFull = null;
      this._undo = [];
      this._classificationLabels = null;
      this._intensityValues = null; this._attributeWarnings = [];
      this._srcXform = null;
      this._srcCrs = null;
      this._srcUnits = null; this._srcMeta = {};
      this._cloudRecord = null;
      this._cloudDisplay = { pointSize: null, opacity: 1, min: 0, max: 1, palette: 0, hideOutside: false };
      this._cloudColorMode = 'rgb';
      this._ptElev = false;
      this._sel = new Set();
      if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
      this._setOverlay([]);
      this._setBase([]);
      this.modelDims = null;
      this.target = [0, 1.5, 0];
      this.dist = 8; this.yaw = -0.72; this.pitch = -0.52;
      this.cloudVisible = true;
      this.render();
      return true;
    }
    // ===== Ревизия 16: облако, читаемое ЧАСТЯМИ (сотни млн точек) =====
    // Файл читается сегментами по ~16 млн точек: каждый сегмент сразу уходит в видеопамять и нигде больше не хранится — ни один массив не больше
    // сегмента (поэтому нет ни «Array buffer allocation failed», ни диалога про память). На процессоре остаётся только выборка (каждая N-я точка,
    // ~4 млн): для инструментов, которым нужны координаты в памяти (подсказка при наведении, габариты, плоскости). Остальное — в видеопамяти.
    isStreamedCloud() { const b = this.base && this.base[0]; return !!(b && b._stream); }
    // Операции, которым нужны ВСЕ точки в оперативной памяти (правка, выделение, чистка, сохранение, экспорт), для такого облака недоступны:
    // вместо падения — нейтральный результат и сообщение (событие bim-stream-limit, не чаще раза в 3 с).
    _streamBlock(what, soft) {
      // soft — вызов «фоновый» (автосохранение, сводки): сообщение только если пользователь только что сам что-то нажал
      try { if (soft && typeof navigator !== 'undefined' && navigator.userActivation && !navigator.userActivation.isActive) return true; } catch (_) {}
      const t = Date.now();
      if (!this._streamBlockAt || t - this._streamBlockAt > 3000) {
        this._streamBlockAt = t;
        try { if (typeof window !== 'undefined' && window.dispatchEvent && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('bim-stream-limit', { detail: { what: what || '' } })); } catch (_) {}
      }
      return true;
    }
    // Координаты точки с номером idx — прямо из буфера видеопамяти (по GPU-выбору под курсором: измерения и привязка работают).
    _segPointAt(bo, idx) {
      if (!bo || !bo._segs || !(idx >= 0)) return null;
      let sg = null; for (const s of bo._segs) { if (idx >= s.start && idx < s.start + s.n) { sg = s; break; } }
      if (!sg) return null;
      const gl = this.gl, out = new Float32Array(3);
      try { gl.bindBuffer(gl.ARRAY_BUFFER, sg.pb); gl.getBufferSubData(gl.ARRAY_BUFFER, (idx - sg.start) * 12, out); } catch (_) { return null; }
      return [out[0], out[1], out[2]];
    }
    // Начало чтения облака по частям: пустой объект облака; части добавляются addCloudStreamSegment, заканчивается endCloudStream.
    beginCloudStream(info, opts) {
      info = info || {}; opts = opts || {};
      const total = Math.max(0, Math.floor(Number(info.total) || 0)), meta = Object.assign({}, info.meta || {});
      try { this.clearSelection(); } catch (_) {}
      try { this.clearOctreeStream(); } catch (_) {}
      this.room = null; this.selectedId = null; this.isolate = false; this._clearMeasure();
      this._modelFull = null; this.lod = false; this._undo = [];
      this._classificationLabels = null; this._intensityValues = null;
      this._srcXform = meta.srcXform || null; this._srcCrs = meta.crsWkt || null; this._srcUnits = meta.units || null;
      this._srcMeta = Object.assign({}, meta); this._srcMeta.srcXform = this._srcXform;
      if (this._srcCrs) this._srcMeta.crsWkt = this._srcCrs;
      if (this._srcUnits) this._srcMeta.units = this._srcUnits;
      this._attributeWarnings = []; (meta.attributeWarnings || []).forEach(w => { if (w && !this._attributeWarnings.includes(w)) this._attributeWarnings.push(String(w)); });
      this._cloudDisplay = { pointSize: 1, opacity: 1, min: 0, max: 1, palette: 0, hideOutside: false };   // ревизия 19: 1 px по умолчанию
      this.cloudVisible = true; this._ptElev = false; this._cloudColorMode = 'rgb'; this._ptSizeMul = 1;
      this._denseFill = false; this._attenuate = true; this._roundPoints = false;
      this._decimatedFrom = 0; this._decimatedTo = 0; this._gpuShort = null;
      const target = Math.max(100000, Math.floor(Number(opts.sampleTarget || info.sampleTarget) || 4000000));
      const every = Math.max(1, Math.ceil(total / target)), cap = Math.max(1, Math.ceil(total / every));
      const srcTotal = Math.max(total, Math.floor(Number(info.sourceTotal) || 0));   // ревизия 26: в файле точек больше, чем на экране (равномерная выборка)
      const st = { total, srcTotal, every, cap, filled: 0, pos: new Float32Array(cap * 3), col: new Float32Array(cap * 3),
        int: info.hasIntensity ? new Float32Array(cap) : null, cls: info.hasClassification ? new Uint8Array(cap) : null };
      // ревизия 17: копии частей остаются в оперативной памяти (выделение, правка, чистка, классы, сохранение — renderer/big-cloud.js + webgl-viewer-big.js)
      st.cpu = !!(this._bigInstalled && typeof window !== 'undefined' && window.BigCloud) && total <= (this._streamCpuMaxPoints || 160000000);
      const q = cloudQuality(Math.min(total || 1, 2000000000));
      const bb = info.bbox && info.bbox.mn && info.bbox.mx ? { mn: info.bbox.mn.slice(0, 3), mx: info.bbox.mx.slice(0, 3) } : { mn: [-1, 0, -1], mx: [1, 3, 1] };
      const bo = { id: null, points: true, pos: st.pos.subarray(0, 0), col: st.col.subarray(0, 0), intensity: null, classification: null,
        pointSize: q.pointSize, color: hex2rgb('#cfd6e2'), status: 'none', _stream: st, _segs: [], _gpuCount: 0, count: 0, _chunked: true, _shuffled: true,
        aabb: bb, _ptMax: q.ptMax };
      this._setBase([bo]);
      const w = bb.mx[0] - bb.mn[0], h = bb.mx[1] - bb.mn[1], d = bb.mx[2] - bb.mn[2];
      const area = 2 * (w * d + w * h + d * h) || 1, diag = Math.sqrt(w * w + h * h + d * d) || 8;
      bo._spacing = Math.min(Math.sqrt(area / Math.max(1, total)), diag * 0.02);
      this._cloudDisplay.min = this.bbox.mn[1]; this._cloudDisplay.max = this.bbox.mx[1];
      if (!this._edlAutoTried) { this._edlAutoTried = true; this._edl = false; if (typeof this.onQualityChange === 'function') { try { this.onQualityChange(); } catch (e) {} } }
      this._cloudRecord = { sourceName: opts.sourceName || info.name || meta.name || 'Облако без имени', sourceCount: Number.isSafeInteger(srcTotal) ? srcTotal : null, loadedCount: 0,
        format: meta.format || '',
        hasRGB: info.hasRGB !== undefined ? !!info.hasRGB : (meta.hasRGB !== undefined ? !!meta.hasRGB : meta.colored !== false),
        hasColor: info.hasColor !== undefined ? !!info.hasColor : (meta.colored !== false), hasIntensity: !!info.hasIntensity, hasClassification: !!info.hasClassification, revision: 1 };
      this.modelDims = this._computeCloudDims(meta, total);
      this._notifyCloudChanged();
      this._frame(); this.render();
      if (typeof this.onModelDims === 'function' && this.modelDims) this.onModelDims(this.modelDims);
      return true;
    }
    // Добавляет прочитанную часть облака в видеопамять. Возвращает { ok, added, loaded } или { ok:false, short:true } — видеопамять кончилась
    // (уже добавленные части остаются на экране). Массивы части после вызова можно выбросить: на процессоре остаётся только выборка.
    addCloudStreamSegment(seg) {
      const bo = this.base && this.base[0], gl = this.gl;
      if (!bo || !bo._stream || !seg || !seg.pos) return { ok: false, error: 'no_stream' };
      const st = bo._stream, T = gl.ARRAY_BUFFER, n = Math.floor(seg.count || seg.pos.length / 3);
      if (!(n > 0)) return { ok: true, added: 0, loaded: bo._gpuCount };
      const start = bo._gpuCount;
      if (gl.getError) gl.getError();
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const pb = gl.createBuffer(); gl.bindBuffer(T, pb); this._bigBufferData(seg.pos.subarray(0, n * 3));
      gl.enableVertexAttribArray(this.aPos); gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, 0, 0);
      let cb = null;
      if (seg.col && this.aColor >= 0) {
        cb = gl.createBuffer(); gl.bindBuffer(T, cb);
        let u8 = true; if (seg.col instanceof Uint8Array || seg.col instanceof Uint8ClampedArray) gl.bufferData(T, seg.col.subarray(0, n * 3), gl.STATIC_DRAW); else u8 = this._bigColorBuffer(seg.col.subarray(0, n * 3));
        gl.enableVertexAttribArray(this.aColor); gl.vertexAttribPointer(this.aColor, 3, u8 ? gl.UNSIGNED_BYTE : gl.FLOAT, !!u8, 0, 0);
      }
      gl.bindVertexArray(null);
      if (gl.getError && gl.getError() === gl.OUT_OF_MEMORY) {
        try { gl.deleteVertexArray(vao); gl.deleteBuffer(pb); if (cb) gl.deleteBuffer(cb); } catch (_) {}
        this._gpuShort = { drawn: bo._gpuCount, total: st.total };
        try { if (typeof window !== 'undefined' && window.dispatchEvent && typeof CustomEvent === 'function') window.dispatchEvent(new CustomEvent('bim-gpu-short', { detail: { drawn: bo._gpuCount, total: st.total, streamed: true } })); } catch (_) {}
        return { ok: false, short: true, loaded: bo._gpuCount };
      }
      const CH = Math.max(1000, Math.floor(seg.chunkPoints) || this._chunkPoints | 0), nc = Math.ceil(n / CH);
      let boxes = seg.chunkBoxes && seg.chunkBoxes.length >= nc * 6 ? seg.chunkBoxes : null;
      if (!boxes) { boxes = new Float32Array(nc * 6); const P = seg.pos; for (let c = 0; c < nc; c++) { const i0 = c * CH * 3, i1 = Math.min(n, (c + 1) * CH) * 3; let a0 = Infinity, a1 = Infinity, a2 = Infinity, b0 = -Infinity, b1 = -Infinity, b2 = -Infinity; for (let i = i0; i < i1; i += 3) { const x = P[i], y = P[i + 1], z = P[i + 2]; if (x < a0) a0 = x; if (x > b0) b0 = x; if (y < a1) a1 = y; if (y > b1) b1 = y; if (z < a2) a2 = z; if (z > b2) b2 = z; } boxes.set([a0, a1, a2, b0, b1, b2], c * 6); } }
      const sg = { vao, pb, cb, ib: null, kb: null, start, n, boxes, chunk: CH, intensity: (seg.intensity && st.int) ? seg.intensity.subarray(0, n) : null, classification: (seg.classification && st.cls) ? seg.classification.subarray(0, n) : null };
      if (st.cpu === true) {
        // ревизия 17: массивы части не выбрасываются — они нужны для всех операций над облаком (позиции Float32, цвет 3 байта, интенсивность uint16, класс uint8)
        try {
          if (!(seg.pos instanceof Float32Array) || seg.pos.length < n * 3) throw new TypeError('позиции части не Float32');
          sg.P = seg.pos;
          const c0 = seg.col;
          if (c0 && c0.length >= n * 3) {
            if (c0 instanceof Uint8Array) sg.C = c0;
            else if (c0 instanceof Uint8ClampedArray) sg.C = new Uint8Array(c0.buffer, c0.byteOffset, c0.length);
            else { const u = new Uint8Array(n * 3), f = c0 instanceof Float32Array ? 255 : 1; for (let i = 0; i < n * 3; i++) { const v = c0[i] * f + 0.5; u[i] = v <= 0 ? 0 : v >= 255 ? 255 : v; } sg.C = u; }
          } else sg.C = null;
          sg.I = (seg.intensity instanceof Uint16Array && seg.intensity.length >= n) ? seg.intensity : null;
          sg.K = (seg.classification instanceof Uint8Array && seg.classification.length >= n) ? seg.classification : null;
        } catch (e) {
          st.cpu = false; for (const s0 of bo._segs) { s0.P = null; s0.C = null; s0.I = null; s0.K = null; }
          try { console.warn('[big] копии частей в памяти не сохранены, остаётся режим r16', e); } catch (_) {}
        }
      }
      bo._segs.push(sg); bo._gpuCount = Math.min(start + n, (bo._stream && bo._stream.total) || (start + n)); bo.count = bo._gpuCount;
      if (bo._segs.length === 1) { bo._vao = vao; bo._pb = pb; bo._cb = cb; }
      // выборка для процессора: каждая every-я точка облака
      const every = st.every, hasC = !!seg.col, I = seg.intensity, K = seg.classification;
      for (let j = (every - (start % every)) % every; j < n; j += every) {
        const s = Math.floor((start + j) / every); if (s >= st.cap) break;
        st.pos[s * 3] = seg.pos[j * 3]; st.pos[s * 3 + 1] = seg.pos[j * 3 + 1]; st.pos[s * 3 + 2] = seg.pos[j * 3 + 2];
        if (hasC) { st.col[s * 3] = seg.col[j * 3] / 255; st.col[s * 3 + 1] = seg.col[j * 3 + 1] / 255; st.col[s * 3 + 2] = seg.col[j * 3 + 2] / 255; }
        if (st.int && I) st.int[s] = I[j] / 65535;
        if (st.cls && K) st.cls[s] = K[j];
        if (s + 1 > st.filled) st.filled = s + 1;
      }
      bo.pos = st.pos.subarray(0, st.filled * 3); bo.col = st.col.subarray(0, st.filled * 3);
      this._intensityValues = st.int ? st.int.subarray(0, st.filled) : null; bo.intensity = this._intensityValues;
      this._classificationLabels = st.cls ? st.cls.subarray(0, st.filled) : null; bo.classification = this._classificationLabels;
      // габариты: объединение рамок кирпичей уже прочитанных частей (общая рамка из заголовка — только для первой установки кадра)
      const a = bo.aabb, ub = st.ub || (st.ub = { mn: [Infinity, Infinity, Infinity], mx: [-Infinity, -Infinity, -Infinity] });
      for (let c = 0; c < nc; c++) for (let k = 0; k < 3; k++) { const lo = boxes[c * 6 + k], hi = boxes[c * 6 + 3 + k]; if (lo < ub.mn[k]) ub.mn[k] = lo; if (hi > ub.mx[k]) ub.mx[k] = hi; if (lo < a.mn[k]) a.mn[k] = lo; if (hi > a.mx[k]) a.mx[k] = hi; }
      this._psCache = null; this._psJob = null; this._yqCache = null; this._spTok = (this._spTok || 0) + 1;
      this._recomputeBBox();
      if (this._cloudRecord) this._cloudRecord.loadedCount = bo._gpuCount;
      this._notifyCloudChanged();
      this.render();
      return { ok: true, added: n, loaded: bo._gpuCount };
    }
    // Конец чтения по частям: окончательные габариты, событие «облако загружено» (проект, метаданные).
    endCloudStream(opts) { try { this._softReset(); } catch (e) {}
      const bo = this.base && this.base[0];
      if (!bo || !bo._stream) return false;
      opts = opts || {};
      const loadedRaw = bo._gpuCount | 0, total = bo._stream.total;
      const loaded = Math.min(loadedRaw || 0, total || loadedRaw || 0);
      if (loaded > 0) {
        if (bo._stream.ub) bo.aabb = { mn: bo._stream.ub.mn.slice(), mx: bo._stream.ub.mx.slice() };   // окончательная рамка — по прочитанным точкам
        this._recomputeBBox();
        const d0 = this._cloudDisplay; if (d0 && !d0.hideOutside) { d0.min = this.bbox.mn[1]; d0.max = this.bbox.mx[1]; }
        const bw = this.bbox.mx[0] - this.bbox.mn[0], bh = this.bbox.mx[1] - this.bbox.mn[1], bd = this.bbox.mx[2] - this.bbox.mn[2];
        const area = 2 * (bw * bd + bw * bh + bd * bh) || 1, diag = Math.sqrt(bw * bw + bh * bh + bd * bd) || 8;
        bo._spacing = Math.min(Math.sqrt(area / Math.max(1, loaded)), diag * 0.02);
      }
      if (this._cloudRecord) { this._cloudRecord.loadedCount = loaded; this._cloudRecord.sourceCount = Math.max(loaded, total, bo._stream.srcTotal || 0); }
      if (loaded >= 20000) { try { this._startSegSpacing(bo); } catch (_) {} }
      this.modelDims = this._computeCloudDims(this._srcMeta || {}, loaded);
      this._notifyCloudChanged();
      this.render();
      if (typeof this.onModelDims === 'function' && this.modelDims) this.onModelDims(this.modelDims);
      try {
        if (typeof window !== 'undefined' && typeof window.CustomEvent === 'function') {
          const rec = this._cloudRecord || {}, sourcePath = opts.path || rec.sourceName || '';
          const displayName = opts.name || (sourcePath ? String(sourcePath).split(/[\\\\/]/).pop() : '') || 'Облако';
          window.dispatchEvent(new CustomEvent('lx-cloud-loaded', { detail: {
            name: displayName, path: opts.path || '', count: loaded,
            sourceTransform: this._srcXform || null, crsWkt: this._srcCrs || null, units: this._srcUnits || null,
            attributeWarnings: this._attributeWarnings.slice()
          } }));
        }
      } catch (error) { try { console.warn('[cloud] project sync event failed', error); } catch (_) {} }
      return true;
    }
    setMoveSmart(on) { this._moveSmart = !!on; this.render(); return this._moveSmart; }
    getCullStats() { return this._cullStats ? Object.assign({}, this._cullStats) : null; }
    applyClassificationLabels(labels, selectClass) {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || !labels || labels.length !== Math.floor(bo.pos.length / 3)) return false;
      const data = labels instanceof Uint8Array ? labels : new Uint8Array(labels);
      this._classificationLabels = new Uint8Array(data);
      bo.classification = this._classificationLabels;
      // A classification can be produced after the cloud VAO has been
      // created. Upload the new label buffer and attach it to that VAO so the
      // classification color mode does not silently render every point as
      // the default generic-attribute value (class 0).
      const gl = this.gl;
      if (gl && bo._segs) { this._segDropAttr(bo, 'classification'); }
      else if (gl && bo._vao && this.aClassification >= 0) {
        const kb = gl.createBuffer();
        if (kb) {
          gl.bindVertexArray(bo._vao);
          gl.bindBuffer(gl.ARRAY_BUFFER, kb);
          gl.bufferData(gl.ARRAY_BUFFER, this._classificationLabels, gl.STATIC_DRAW);
          gl.enableVertexAttribArray(this.aClassification);
          gl.vertexAttribPointer(this.aClassification, 1, gl.UNSIGNED_BYTE, false, 0, 0);
          gl.bindVertexArray(null);
          const previousBuffer = bo._kb;
          bo._kb = kb;
          if (previousBuffer) gl.deleteBuffer(previousBuffer);
        }
      }
      if (selectClass != null) {
        const selected = new Set();
        for (let i = 0; i < data.length; i++) if (data[i] === selectClass) selected.add(i);
        this._sel = selected;
        if (this._buildSelHighlight) this._buildSelHighlight();
        if (typeof this.onEditSelect === 'function') this.onEditSelect(selected.size);
      }
      if (this._cloudRecord) this._cloudRecord.hasClassification = true;
      this.render();
      this._notifyCloudChanged();
      return true;
    }
    getClassificationLabels() {
      return this._classificationLabels ? new Uint8Array(this._classificationLabels) : null;
    }
    clearClassificationLabels() {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || (!this._classificationLabels && !bo.classification)) return false;
      this._classificationLabels = null;
      bo.classification = null;
      const gl = this.gl;
      if (gl && bo._segs) { for (const sg of bo._segs) { gl.bindVertexArray(sg.vao); gl.disableVertexAttribArray(this.aClassification); gl.vertexAttrib1f(this.aClassification, 0); gl.bindVertexArray(null); } this._segDropAttr(bo, 'classification'); }
      else if (gl && bo._vao && this.aClassification >= 0) {
        gl.bindVertexArray(bo._vao);
        if (typeof gl.disableVertexAttribArray === 'function') gl.disableVertexAttribArray(this.aClassification);
        if (typeof gl.vertexAttrib1f === 'function') gl.vertexAttrib1f(this.aClassification, 0);
        gl.bindVertexArray(null);
      }
      if (gl && bo._kb && typeof gl.deleteBuffer === 'function') gl.deleteBuffer(bo._kb);
      bo._kb = null;
      if (this._cloudRecord) this._cloudRecord.hasClassification = false;
      if (this._cloudColorMode === 'classification') {
        this._cloudColorMode = 'rgb';
        this._ptElev = false;
      }
      this.render();
      this._notifyCloudChanged();
      return true;
    }
    // Меш с поточечным цветом (напр. PLY с vertex colours)
    loadColoredMesh(mesh) {
      this.room = null; this.selectedId = null; this.isolate = false; this._clearMeasure();
      this._undo = [];
      this._classificationLabels = null;
      this._intensityValues = null; this._attributeWarnings = [];
      const meta = mesh && mesh.meta || {};
      this._srcXform = meta.srcXform || null;
      this._srcCrs = meta.crsWkt || null;
      this._srcUnits = meta.units || null; this._srcMeta = Object.assign({}, meta);
      const P = mesh.pos, nor = mesh.nor, col = mesh.col || null, idx = mesh.idx || null;
      this._modelFull = idx ? { pos: P, nor, col, idx } : { pos: P, nor, col }; this.lod = false;
      // r210: индексированный меш (pos/nor/col на вершину + idx) грузится втрое компактнее «супа».
      this._setBase([{ id: null, pos: P, nor, col, idx, uv: mesh.uv || null, color: hex2rgb('#9aa6bb'), status: 'none' }]);
      const _mobj = this.base && this.base[0];
      this.modelDims = this._computeModelDims(_mobj || P);
      this._frame(); this.render();
      if (typeof this.onModelDims === 'function' && this.modelDims) this.onModelDims(this.modelDims);
    }
    _computeCloudDims(meta, n) {
      const c = this.bbox; if (!c || c.mn[0] === Infinity) return null;
      const w = c.mx[0] - c.mn[0], h = c.mx[1] - c.mn[1], d = c.mx[2] - c.mn[2];
      return { w, d, h, footprint: w * d, bboxVolume: w * d * h, volume: 0, tris: 0, points: n, isCloud: true, mn: c.mn.slice(), mx: c.mx.slice() };
    }

    // Реальные габариты/площадь/объём модели из мировой геометрии (значения «1 в 1» с 3D).
    // r210: принимает объект вьюера (с idx) или старый «суп» позиций.
    _computeModelDims(objOrPos) {
      const c = this.bbox; if (!c || c.mn[0] === Infinity) return null;
      const w = c.mx[0] - c.mn[0], h = c.mx[1] - c.mn[1], d = c.mx[2] - c.mn[2];
      const obj = (objOrPos && objOrPos.pos) ? objOrPos : null;
      const P = obj ? obj.pos : objOrPos;
      const I = obj && obj.idx ? obj.idx : null;
      const nt = I ? (I.length / 3) | 0 : Math.floor(P.length / 9);
      let vol6 = 0;   // объём меша через сумму знаковых тетраэдров (теорема о дивергенции)
      if (I) {
        for (let t = 0; t < I.length; t += 3) {
          const ia = I[t] * 3, ib = I[t + 1] * 3, ic = I[t + 2] * 3;
          const ax = P[ia], ay = P[ia + 1], az = P[ia + 2], bx = P[ib], by = P[ib + 1], bz = P[ib + 2], cx = P[ic], cy = P[ic + 1], cz = P[ic + 2];
          vol6 += ax * (by * cz - cy * bz) - bx * (ay * cz - cy * az) + cx * (ay * bz - by * az);
        }
      } else {
        for (let i = 0; i + 8 < P.length; i += 9) {
          const ax = P[i], ay = P[i + 1], az = P[i + 2], bx = P[i + 3], by = P[i + 4], bz = P[i + 5], cx = P[i + 6], cy = P[i + 7], cz = P[i + 8];
          vol6 += ax * (by * cz - cy * bz) - bx * (ay * cz - cy * az) + cx * (ay * bz - by * az);
        }
      }
      return { w, d, h, footprint: w * d, bboxVolume: w * d * h, volume: Math.abs(vol6) / 6, tris: nt, vertices: P.length / 3, mn: c.mn.slice(), mx: c.mx.slice() };
    }

    // r210: дистанция камеры, при которой bbox целиком попадает в кадр (учитываем FOV и aspect).
    // Раньше dist=size*1.28 для широкого фасада давал пустой кадр/обрезку, а камера после
    // загрузки меша могла смотреть мимо него — отсюда «меш не виден».
    _fitCameraDist(ex, ey, ez) {
      const vfov = this._fov || 0.87;
      let asp = 1.6;
      try {
        const w = (this.canvas && this.canvas.clientWidth) || (this.canvas && this.canvas.width) || 0;
        const h = (this.canvas && this.canvas.clientHeight) || (this.canvas && this.canvas.height) || 0;
        if (w > 0 && h > 0) asp = w / h;
      } catch (_) {}
      asp = Math.max(0.2, Math.min(4, asp));
      const hfov = 2 * Math.atan(Math.tan(vfov / 2) * asp);
      const needV = (ey / 2) / Math.tan(vfov / 2);
      const needH = (ex / 2) / Math.tan(hfov / 2);
      const needD = (ez / 2) / Math.tan(hfov / 2) * 0.5;
      return Math.max(1e-3, Math.max(needV, needH) * 1.35 + needD + 0.05 * Math.max(ex, ey, ez));
    }

    _frame() { const c = this.bbox;
      this.target = [(c.mn[0] + c.mx[0]) / 2, (c.mn[1] + c.mx[1]) / 2, (c.mn[2] + c.mx[2]) / 2];
      const ex=Math.max(1e-3,c.mx[0]-c.mn[0]), ey=Math.max(1e-3,c.mx[1]-c.mn[1]), ez=Math.max(1e-3,c.mx[2]-c.mn[2]);
      const long=Math.max(ex,ez), cross=Math.max(ey,Math.min(ex,ez));
      const fit = this._fitCameraDist(ex, ey, ez);
      if(long/Math.max(1e-3,Math.min(ex,ez))>3){
        this.yaw=ez>=ex?0.28:(Math.PI/2-0.28); this.pitch=-0.18;
        this.dist=Math.max(fit, cross*1.6);
      }else{
        this.yaw=-0.72; this.pitch=-0.52; this.dist=fit;
      }
      this._ortho=false;
    }
    resetView() {
      const c = this.bbox;
      const t = [(c.mn[0] + c.mx[0]) / 2, (c.mn[1] + c.mx[1]) / 2, (c.mn[2] + c.mx[2]) / 2];
      const ex = Math.max(1e-3, c.mx[0] - c.mn[0]), ey = Math.max(1e-3, c.mx[1] - c.mn[1]), ez = Math.max(1e-3, c.mx[2] - c.mn[2]);
      const horizontalLong = Math.max(ex, ez), cross = Math.max(ey, Math.min(ex, ez));
      const elongated = horizontalLong / Math.max(1e-3, Math.min(ex, ez)) > 3;
      const fit = this._fitCameraDist(ex, ey, ez);
      let yaw, pitch, dist;
      if (elongated) {
        // Long corridors/buildings must be viewed mostly along their long axis.
        // A fixed diagonal view projected the full 27 m length sideways and made a
        // correctly-scaled 4 m-high scan look like a flat strip.
        yaw = ez >= ex ? 0.28 : (Math.PI / 2 - 0.28);
        pitch = -0.18;
        dist = Math.max(fit, cross * 1.6);
      } else {
        yaw = -0.72; pitch = -0.52; dist = fit;
      }
      this._tweenTo({ yaw, pitch, dist, target:t });
      this._ortho = false;
    }
    // Ортографическая проекция (точный план, без перспективных искажений)
    setOrtho(on) { this._ortho = !!on; this.render(); return this._ortho; }
    isOrtho() { return !!this._ortho; }
    // Вид сверху + орто (план). pitch чуть меньше 90° чтобы look() не вырождался
    topView() {
      const c = this.bbox;
      const t = [(c.mn[0] + c.mx[0]) / 2, (c.mn[1] + c.mx[1]) / 2, (c.mn[2] + c.mx[2]) / 2];
      const size = Math.max(c.mx[0] - c.mn[0], c.mx[2] - c.mn[2]) || 8;
      this._ortho = true;
      this._tweenTo({ yaw: 0, pitch: -Math.PI / 2 * 0.985, dist: size * 1.4, target: t });
      return true;
    }
    setCloudVisible(on) { if(!on)this.clearSelection();this.cloudVisible = !!on; this.render(); this._notifyCloudChanged(); return this.cloudVisible; }
    setAIHighlight(on) { this.showAI = on; this.render(); }

    select(id) {
      // Keep an active isolate stable when the user clicks empty space; otherwise
      // the selected ID becomes null and every non-line object disappears.
      if (this.isolate && !id) { this.render(); return this.selectedId; }
      this.selectedId = id; if (this.isolate) this._applyIsolate(); this.render(); return this.selectedId;
    }
    _elem(id) { const o = this.base.find(o => o.id === id); return o ? o.el : null; }

    // ---------- Phase B tools ----------
    setSection(on) { this.section.on = on; this.render(); }
    setSectionValue(t) { t = Math.max(0, Math.min(1, t)); this.section.t = t; this.section.min[1] = 0; this.section.max[1] = t; this.render(); }
    // Секущий бокс: срез по каждой оси в обе стороны (доли 0..1 габарита).
    // axis: 'x'|'y'|'z'; lo/hi — доли. Точки вне бокса скрыты И защищены от правок.
    setSectionAxis(axis, lo, hi) {
      const a = { x: 0, y: 1, z: 2 }[axis];
      if (a == null) return null;
      lo = Number(lo); hi = Number(hi);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) throw new RangeError('Границы сечения должны быть конечными числами');
      lo = Math.max(0, Math.min(1, lo)); hi = Math.max(0, Math.min(1, hi));
      if (lo > hi) { const t = lo; lo = hi; hi = t; }
      this.section.min[a] = lo; this.section.max[a] = hi;
      if (a === 1) this.section.t = hi;
      this.render(); return { axis: axis, lo: lo, hi: hi };
    }
    setSectionBox(b) { b = b || {}; const s = this.section; if (b.xmin != null) s.min[0] = b.xmin; if (b.xmax != null) s.max[0] = b.xmax; if (b.ymin != null) s.min[1] = b.ymin; if (b.ymax != null) s.max[1] = b.ymax; if (b.zmin != null) s.min[2] = b.zmin; if (b.zmax != null) s.max[2] = b.zmax; this.render(); return { min: s.min.slice(), max: s.max.slice() }; }
    resetSection() { this.section.min = [0, 0, 0]; this.section.max = [1, 1, 1]; this.section.t = 1; this.render(); return true; }
    // Ортографический вид, перпендикулярный плоскости сечения. axis — нормаль
    // плоскости: Y=план, Z=фасад, X=боковой вид.
    setSectionView(axis) {
      if (!['x', 'y', 'z'].includes(axis) || !this.bbox || !this.canvas) return false;
      const b = this.bbox, asp = (this.canvas.clientWidth || this.canvas.width || 800) / Math.max(1, this.canvas.clientHeight || this.canvas.height || 600);
      const center = b.mn.map((v, i) => (v + b.mx[i]) * 0.5);
      const axes = axis === 'y' ? [0, 2] : (axis === 'z' ? [0, 1] : [2, 1]);
      const width = Math.max(1e-3, b.mx[axes[0]] - b.mn[axes[0]]);
      const height = Math.max(1e-3, b.mx[axes[1]] - b.mn[axes[1]]);
      const halfHeight = Math.max(height * 0.5, width / (2 * Math.max(asp, 1e-3))) * 1.15;
      const dist = halfHeight / Math.max(1e-3, Math.tan((this._fov || Math.PI / 4) * 0.5));
      const view = axis === 'y'
        ? { yaw: 0, pitch: -Math.PI / 2 * 0.985 }
        : (axis === 'z' ? { yaw: 0, pitch: -0.02 } : { yaw: Math.PI / 2, pitch: -0.02 });
      this._ortho = true;
      this._tweenTo({ yaw: view.yaw, pitch: view.pitch, dist: dist, target: center });
      return true;
    }
    // ===== FARO-подобное «Выделить объект срезом»: срез → умный захват → сохранение как модели =====
    // Задаёт один тонкий срез по выбранной оси; остальные оси снова открыты полностью.
    // Это важно при переключении «горизонталь / вертикаль»: старый срез не должен
    // случайно превратить новый в пересечение двух полос.
    sliceSetup(axis, lo, hi) {
      const a = { x: 0, y: 1, z: 2 }[axis];
      if (a == null) return null;
      lo = Number(lo); hi = Number(hi);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) throw new RangeError('Границы среза должны быть конечными числами');
      lo = Math.max(0, Math.min(1, lo)); hi = Math.max(0, Math.min(1, hi));
      if (lo > hi) { const t = lo; lo = hi; hi = t; }
      this.section.on = true;
      this.section.min = [0, 0, 0]; this.section.max = [1, 1, 1];
      this.section.min[a] = lo; this.section.max[a] = hi;
      if (a === 1) this.section.t = hi;
      this.render();
      return { axis: axis, lo: lo, hi: hi, bounds: this._clipBounds() };
    }
    // Выделяет ВСЕ точки внутри текущего среза (секущего бокса).
    selectInSlice() {
      const bo = this.base && this.base[0]; if (!bo || !bo.pos) return 0;
      const n = bo.pos.length / 3, sel = new Set(), active = this._clipActive();
      for (let i = 0; i < n; i++) { if (!active || this._pointInClip(i)) sel.add(i); }
      this._sel = sel; this._buildSelHighlight();
      if (typeof this.onEditSelect === 'function') this.onEditSelect(this._sel.size);
      this.render(); return this._sel.size;
    }
    // Умный захват объекта под курсором внутри среза: region-grow (magicWand) без защиты плоскостей,
    // результат ограничивается секущим боксом — берём именно нужный объект, как в FARO.
    smartObjectAt(cx, cy, opts) {
      const bo = this.base && this.base[0]; if (!bo || !bo.pos || !window.PCEdit || !window.PCEdit.magicWand) return 0;
      const seed = this._pickIndex(cx, cy); if (seed < 0) return 0;
      const sp = bo._spacing || 0, voxel = sp > 0 ? sp * 2 : undefined;
      const idx = window.PCEdit.magicWand(seed, bo.pos, bo.pos.length / 3, { voxel: voxel, maxPts: (opts && opts.maxPts) || 800000 });
      this._sel = new Set(this._clipFilter(idx)); this._buildSelHighlight();
      // Точка клика — «указание на объект»: автозамер по ней выбирает именно этот объект среди найденного (земля/стена вокруг не в счёт).
      this._smartSeed = { sel: this._sel, point: [bo.pos[seed * 3], bo.pos[seed * 3 + 1], bo.pos[seed * 3 + 2]] };
      if (typeof this.onEditSelect === 'function') this.onEditSelect(this._sel.size);
      this.render(); return this._sel.size;
    }
    // Region-select (рамкой) для инспектора: выделить прямоугольную область экрана и извлечь попавшие точки как отдельный объект.
    selectRegion(x0c, y0c, x1c, y1c) { this._selStart = [x0c, y0c]; this._selCur = [x1c, y1c]; try { this._finishMarquee(false, false); } catch (e) { return 0; } return this.selectionCount(); }
    extractRegionAsObject(x0c, y0c, x1c, y1c, name) { var n = this.selectRegion(x0c, y0c, x1c, y1c); if (!n) return null; return this.extractSelectionAsObject(name); }
    // Извлекает текущее выделение как ОТДЕЛЬНЫЙ объект-модель, НЕ изменяя исходное облако (недеструктивно).
    extractSelectionAsObject(name) {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || !this._sel || !this._sel.size || !window.PCEdit || !window.PCEdit.keepByIndices) return null;
      const r = window.PCEdit.keepByIndices({ pos: bo.pos, col: bo.col || null }, this._sel);
      if (!r || !r.pos || !r.pos.length) return null;
      const count = r.pos.length / 3;
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < count; i++) { for (let a = 0; a < 3; a++) { const v = r.pos[i * 3 + a]; if (v < mn[a]) mn[a] = v; if (v > mx[a]) mx[a] = v; } }
      this._objects = this._objects || []; this._objSeq = (this._objSeq || 0) + 1;
      const meta = {};
      if (this._srcXform && (this._srcXform.axis === 'zup' || this._srcXform.axis === 'yup') && this._srcXform.t && this._srcXform.t.length >= 3) {
        meta.srcXform = { axis: this._srcXform.axis, t: Array.prototype.slice.call(this._srcXform.t, 0, 3).map(Number) };
      }
      if (this._srcCrs) meta.crsWkt = this._srcCrs;
      if (this._smartSeed && this._smartSeed.sel === this._sel && this._smartSeed.point) meta.seed = this._smartSeed.point.slice();
      const obj = { id: 'obj-' + this._objSeq, name: name || ('Объект ' + this._objSeq), pos: r.pos, col: r.col || null, count: count, bbox: { mn: mn, mx: mx }, meta: meta };
      this._objects.push(obj);
      return { id: obj.id, name: obj.name, count: obj.count, bbox: obj.bbox };
    }
    getExtractedObjects() { return (this._objects || []).map(o => ({ id: o.id, name: o.name, count: o.count, bbox: o.bbox })); }
    getExtractedObjectCloud(id) { const x = (this._objects || []).find(o => o.id === id); return x ? { pos: x.pos, col: x.col, count: x.count, meta: x.meta ? Object.assign({}, x.meta, { srcXform: x.meta.srcXform ? { axis: x.meta.srcXform.axis, t: x.meta.srcXform.t.slice() } : undefined }) : {} } : null; }
    removeExtractedObject(id) { const A = this._objects || []; const i = A.findIndex(o => o.id === id); if (i >= 0) { A.splice(i, 1); return true; } return false; }
    clearExtractedObjects() { this._objects = []; return true; }
    // Открыть извлечённый объект как активную модель (можно измерять/чистить/экспортировать как обычное облако).
    loadExtractedObjectAsCloud(id) {
      const o = this.getExtractedObjectCloud(id); if (!o) return false;
      if (this.resetSection) this.resetSection(); if (this.setSection) this.setSection(false);
      this.loadCloud({ pos: o.pos, col: o.col, count: o.count, meta: o.meta || {} }, { preserveView: true });
      return true;
    }
    _clipBounds() {
      const b=this.bbox,s=this.section;if(!b||!s)return null;
      const L=(a,z,f)=>a+(z-a)*f;
      const mn=s.on?b.mn.map((a,i)=>L(a,b.mx[i],s.min[i])):b.mn.slice();
      const mx=s.on?b.mx.map((a,i)=>L(b.mn[i],a,s.max[i])):b.mx.slice();
      if(this._heightFilter()){mn[1]=Math.max(mn[1],this._cloudDisplay.min);mx[1]=Math.min(mx[1],this._cloudDisplay.max);}
      return {mn,mx};
    }
    _pointInClip(i) { if (this.cloudVisible===false || (this._cloudDisplay&&this._cloudDisplay.opacity===0)) return false; if (!this._clipActive()) return true; const b = this._clipBounds(); if (!b) return true; const bo = this.base && this.base[0]; if (!bo || !bo.pos) return true; const p = bo.pos, x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2]; return x >= b.mn[0] && x <= b.mx[0] && y >= b.mn[1] && y <= b.mx[1] && z >= b.mn[2] && z <= b.mx[2]; }
    _clipFilter(idx) { if (!this._clipActive() && this.cloudVisible!==false && !(this._cloudDisplay&&this._cloudDisplay.opacity===0)) return idx; const out = []; for (const i of idx) if (this._pointInClip(i)) out.push(i); return out; }
    // Выполняет операцию правки (очистку) ТОЛЬКО над точками внутри секущего бокса;
    // всё, что срезано (вне бокса), сохраняется нетронутым и возвращается при сбросе среза.
    _applyEditOp(runFn) {
      const bo = this.base && this.base[0]; if (!bo || !bo.pos) return null;
      const P = bo.pos, C = bo.col || null; const n = P.length / 3;
      const attrs = _editAttrsFor(this, bo);
      const active = this._clipActive(); const b = active ? this._clipBounds() : null;
      if (!b) return runFn(Object.assign({ pos: P, col: C }, attrs));
      const mn = b.mn, mx = b.mx; const inside = new Uint8Array(n); const inIdx = []; let outCount = 0;
      for (let i = 0; i < n; i++) { const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2]; if (x >= mn[0] && x <= mx[0] && y >= mn[1] && y <= mx[1] && z >= mn[2] && z <= mx[2]) { inside[i] = 1; inIdx.push(i); } else outCount++; }
      const inN = inIdx.length;
      if (!inN) return Object.assign({ pos: P, col: C, removed: 0 }, attrs);
      const inPos = new Float32Array(inN * 3);
      const inCol = C ? new C.constructor(inN * 3) : null;
      for (let j = 0; j < inN; j++) {
        const i = inIdx[j]; inPos[j * 3] = P[i * 3]; inPos[j * 3 + 1] = P[i * 3 + 1]; inPos[j * 3 + 2] = P[i * 3 + 2];
        if (C) { inCol[j * 3] = C[i * 3]; inCol[j * 3 + 1] = C[i * 3 + 1]; inCol[j * 3 + 2] = C[i * 3 + 2]; }
      }
      const inAttrs = {};
      EDIT_POINT_ATTRIBUTES.forEach(function (key) { inAttrs[key] = _subsetPointAttribute(attrs[key], inIdx); });
      const r = runFn(Object.assign({ pos: inPos, col: inCol }, inAttrs)); if (!r || !r.pos) return r;
      const keptIn = r.pos.length / 3; const total = outCount + keptIn;
      const mPos = new Float32Array(total * 3);
      const mCol = (C && r.col) ? new C.constructor(total * 3) : null;
      const mergedAttrs = {};
      EDIT_POINT_ATTRIBUTES.forEach(function (key) {
        const original = attrs[key], kept = r[key];
        if (!original && !kept) { mergedAttrs[key] = null; return; }
        if (!original || !kept || kept.length !== keptIn) { mergedAttrs[key] = null; return; }
        const merged = new original.constructor(total);
        let dst = 0;
        for (let i = 0; i < n; i++) if (!inside[i]) merged[dst++] = original[i];
        merged.set(kept, dst);
        mergedAttrs[key] = merged;
      });
      let w = 0;
      for (let i = 0; i < n; i++) {
        if (inside[i]) continue;
        mPos[w * 3] = P[i * 3]; mPos[w * 3 + 1] = P[i * 3 + 1]; mPos[w * 3 + 2] = P[i * 3 + 2];
        if (mCol) { mCol[w * 3] = C[i * 3]; mCol[w * 3 + 1] = C[i * 3 + 1]; mCol[w * 3 + 2] = C[i * 3 + 2]; }
        w++;
      }
      for (let j = 0; j < keptIn; j++) {
        mPos[w * 3] = r.pos[j * 3]; mPos[w * 3 + 1] = r.pos[j * 3 + 1]; mPos[w * 3 + 2] = r.pos[j * 3 + 2];
        if (mCol) { mCol[w * 3] = r.col[j * 3]; mCol[w * 3 + 1] = r.col[j * 3 + 1]; mCol[w * 3 + 2] = r.col[j * 3 + 2]; }
        w++;
      }
      return Object.assign({ pos: mPos, col: mCol, removed: r.removed, removedPos: r.removedPos, removedCol: r.removedCol,
        removedAttributes: r.removedAttributes || {} }, mergedAttrs);
    }
    setIsolate(on) {
      on = !!on;
      if (on && !this.selectedId) { this.isolate = false; this._applyIsolate(); this.render(); return false; }
      this.isolate = on; this._applyIsolate(); this.render(); return true;
    }
    _applyIsolate() { for (const o of this.base) { if (o.line) { o.hidden = false; continue; } if (!this.isolate) o.hidden = false; else o.hidden = !(o.id && o.id === this.selectedId); } }
    supportsLOD() {
      const f = this._modelFull, p = f && f.pos, n = f && f.nor;
      return !!(p && n && p.length >= 18 && p.length % 9 === 0 && n.length === p.length);
    }
    setLOD(on) {
      on = !!on;
      if (on && !this.supportsLOD()) { this.lod = false; return false; }
      this.lod = on;
      if (!this._modelFull) { this.render(); return !on; }
      const f = this._modelFull, baseCol = f.col ? hex2rgb('#9aa6bb') : hex2rgb('#8f9bb0');
      if (!on) this._setBase([{ id: null, pos: f.pos, nor: f.nor, col: f.col || null, color: baseCol, status: 'none' }]);
      else {
        const keep = [], kn = [], kc = f.col ? [] : null;
        for (let t = 0; t < f.pos.length / 9; t++) {
          if (t % 2) continue;
          for (let j = 0; j < 9; j++) { keep.push(f.pos[t * 9 + j]); kn.push(f.nor[t * 9 + j]); if (kc) kc.push(f.col[t * 9 + j]); }
        }
        this._setBase([{ id: null, pos: new Float32Array(keep), nor: new Float32Array(kn), col: kc ? new Float32Array(kc) : null, color: baseCol, status: 'none' }]);
      }
      this.render(); return true;
    }
    setMeasure(on) { this.measuring = on; if (on && !this._measKeysBound && typeof window !== 'undefined' && window.addEventListener) { this._measKeysBound = true; window.addEventListener('keydown', e => this._measKey(e)); } try { this.canvas.style.cursor = on ? 'crosshair' : 'grab'; } catch (e) {} if (!on) { this._clearMeasure(); this._showMeasLabels(false); this._setHoverPoint(null); this._hideLoupe(); this._hideSnapTip(); } else if (this.measureSnap) this._psPrewarm(); this.render(); }
    // Живой предпросмотр точки-снапа под курсором (как выбор точки в CloudCompare)
    _hoverMeasure(cx, cy) {
      // Window mousemove also fires over menus. Never pick or magnify UI controls.
      if (document.elementFromPoint(cx, cy) !== this.canvas) { this._hideLoupe(); this._hideSnapTip(); this._cancelSnapGrow(); this._setHoverPoint(null); if (this.smartMeasure && (this.measureMode || 'distance') === 'distance' && this.measurePts.length === 1) this._smartDistancePreview(null); return; }
      this._hoverXY = [cx, cy];
      if (this._hoverRAF) return;
      const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : (f) => setTimeout(f, 16);
      this._hoverRAF = raf(() => {
        this._hoverRAF = 0;
        if (!this.measuring) { this._setHoverPoint(null); this._hideLoupe(); return; }
        const xy = this._hoverXY; const hit = this._pick(xy[0], xy[1]);
        const snap = hit && this.measureSnap && !hit.id ? this._precisionSnapAt(hit.point, { grow: false }) : null;
        this._hoverSnap = snap && snap.refined ? snap : null;
        const pt = snap ? snap.point : (hit ? hit.point : null);
        this._setHoverPoint(pt, this._hoverSnap);
        this._drawLoupe(xy[0], xy[1], pt);
        this._showSnapTip(xy[0], xy[1], hit ? (snap || (this.measureSnap && this._psJob ? { kind: 'raw', preparing: true, progress: this._psProgress() } : { kind: 'raw' })) : null);
        if (this._hoverSnap) this._scheduleSnapGrow(hit.point); else this._cancelSnapGrow();
        if (this.smartMeasure && (this.measureMode || 'distance') === 'distance' && this.measurePts.length === 1) this._distancePreviewAt(hit ? hit.point : null, pt);
      });
    }
    _setHoverPoint(pt, snap) {
      if (this._hoverObj) { this._delObjs([this._hoverObj]); this._hoverObj = null; }
      if (this._hoverLines) { this._delObjs([this._hoverLines]); this._hoverLines = null; }
      if (pt) {
        const kind = snap && snap.kind || 'point';
        this._hoverObj = this._makeObj({ id: null, points: true, pos: new Float32Array([pt[0], pt[1], pt[2]]), col: null, pointSize: kind === 'corner' ? 26 : 22, color: hex2rgb(SNAP_COLOR[kind] || SNAP_COLOR.point), status: 'none', _isSel: true, _spacing: 0, _ptMax: 30 });
        const seg = this._snapGlyph(snap);
        if (seg.length) this._hoverLines = this._makeObj({ id: null, line: true, pos: new Float32Array(seg), color: hex2rgb(SNAP_COLOR[kind] || SNAP_COLOR.point) });
      }
      this.renderOverlay();
    }
    // Короткие отрезки вдоль найденного ребра (или трёх рёбер угла): видно, к какой геометрии привязались
    _snapGlyph(snap) {
      if (!snap || !snap.point || (snap.kind !== 'edge' && snap.kind !== 'corner')) return [];
      const L = Math.max(1, snap.wpp ? snap.wpp * 26 / 1 : 0) || 0.05, p = snap.point, out = [];
      const dirs = [];
      if (snap.kind === 'edge' && snap.dir) dirs.push(snap.dir);
      if (snap.kind === 'corner' && snap.planes && snap.planes.length === 3) {
        for (let i = 0; i < 3; i++) {
          const a = snap.planes[i].normal, b = snap.planes[(i + 1) % 3].normal;
          const u = cross(a, b), l = Math.hypot(u[0], u[1], u[2]);
          if (l > 0.2) dirs.push([u[0] / l, u[1] / l, u[2] / l]);
        }
      }
      const half = (snap.wpp || 0.002) * 26;
      for (const d of dirs) out.push(p[0] - d[0] * half, p[1] - d[1] * half, p[2] - d[2] * half, p[0] + d[0] * half, p[1] + d[1] * half, p[2] + d[2] * half);
      return out;
    }
    // ---------- Точный захват (PrecisionSnap): угол → ребро → плоскость → точка ----------
    _psNow() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }
    // Индекс облака для привязки. Малое облако (до psAsyncMinPoints) — сразу; большое строится по 8 мс за такт, окно не замирает:
    // пока индекс не готов, наведение работает по сырой точке, а клик достраивает индекс «до конца» (опция sync).
    _psIndex(o) {
      const PS = typeof window !== 'undefined' ? window.PrecisionSnap : null;
      const bo = this.base && this.base[0];
      if (!PS || !bo || !bo.points || !bo.pos || bo.pos.length < 36) return null;
      const n = bo.pos.length / 3, c = this._psCache;
      if (c && c.pos === bo.pos && c.n === n) return c.index;
      const t0 = this._psNow();
      const asyncMin = this.psAsyncMinPoints != null ? this.psAsyncMinPoints : 1.5e6;
      if (n <= asyncMin) {
        let index = null;
        try { index = PS.buildIndex(bo.pos); } catch (e) { index = null; }
        this._psCache = { pos: bo.pos, n, index, ms: this._psNow() - t0, snaps: [] };
        return index;
      }
      let job = this._psJob;
      if (!job || job.pos !== bo.pos || job.n !== n) {
        const cap = this.psMaxIndexPoints || 120e6;   // свыше ~120 млн точек в индекс берётся каждая k-я: память (order ≈ 4 байта на точку) и время
        let b = null;
        try { b = PS.createIndexBuilder(bo.pos, { local: true, stride: n > cap ? Math.ceil(n / cap) : 1 }); } catch (e) { b = null; }
        if (!b) { this._psCache = { pos: bo.pos, n, index: null, ms: 0, snaps: [] }; return null; }
        job = this._psJob = { pos: bo.pos, n, b, t0, timer: 0, ms: 0 };
      }
      if (o && o.sync) {   // клик, пока индекс не готов: достраиваем сразу (один раз)
        if (job.timer) { clearTimeout(job.timer); job.timer = 0; }
        try { job.b.step(Infinity); } catch (e) { /* ниже — индекс null */ }
        return this._psFinish(job);
      }
      this._psPump();
      return null;
    }
    _psPump() {
      const job = this._psJob; if (!job || job.timer) return;
      job.timer = setTimeout(() => {
        job.timer = 0;
        if (this._psJob !== job) return;
        const bo = this.base && this.base[0];
        if (!bo || bo.pos !== job.pos) { this._psJob = null; return; }   // облако заменили, пока строили
        let done = false;
        try { const t1 = this._psNow(); done = job.b.step(8); job.ms += this._psNow() - t1; } catch (e) { this._psJob = null; this._psCache = { pos: job.pos, n: job.n, index: null, ms: 0, snaps: [] }; return; }
        if (done) this._psFinish(job); else this._psPump();
        if (this.onSnapIndex) { try { this.onSnapIndex({ ready: done, progress: done ? 1 : job.b.progress() }); } catch (e) { /* подписчик не должен ронять сборку */ } }
      }, 0);
    }
    _psFinish(job) {
      const index = job.b.isDone() ? job.b.index() : null;
      this._psCache = { pos: job.pos, n: job.n, index, ms: this._psNow() - job.t0, buildMs: job.ms, snaps: [] };
      if (this._psJob === job) this._psJob = null;
      return index;
    }
    _psProgress() { const j = this._psJob; return j ? j.b.progress() : (this._psCache && this._psCache.index ? 1 : 0); }
    _psPrewarm() { if (this._psWarm) return; this._psWarm = setTimeout(() => { this._psWarm = 0; try { this._psIndex(); } catch (e) {} }, 40); }
    _psWorldPerPx(pt) {
      const h = Math.max(1, this.canvas.clientHeight || this.canvas.height || 1), fov = this._fov || 0.87;
      if (this._ortho) return 2 * Math.max(1e-3, this.dist * Math.tan(fov / 2)) / h;
      const e = this._eye(), d = Math.hypot(pt[0] - e[0], pt[1] - e[1], pt[2] - e[2]);
      return 2 * Math.max(d, 1e-3) * Math.tan(fov / 2) / h;
    }
    // Захват вокруг точки pt: радиус — около 16 пикселей на экране, но не мельче 2,5 шага облака и не крупнее 40 шагов.
    // Окно для подгонки плоскостей — не менее 17 шагов облака: на близком плане (16 px = 3–6 шагов) в 2,4 радиуса попадает
    // лишь 140–230 точек (у откосов строки скана редкие), и ребро откоса то находилось, то нет (перепись на реальном облаке)
    _precisionSnapAt(pt, o) {
      o = o || {};
      const PS = typeof window !== 'undefined' ? window.PrecisionSnap : null, idx = this._psIndex(o.sync ? { sync: true } : null);
      if (!PS || !idx || !idx.n) return null;
      // у реального скана шаг точек у сканера и вдали отличается в разы: для «локального» индекса шаг берём у курсора
      let sp = idx.spacing || 0.01;
      if (idx.local && PS.localSpacing) { const ls = PS.localSpacing(idx, pt); if (ls > 0) sp = ls; }
      const wpp = this._psWorldPerPx(pt), px = o.px || this._snapPx || 16;
      const snapDist = o.snapMul > 0 ? Math.min(40, o.snapMul) * sp : Math.max(2.5 * sp, Math.min(px * wpp, 40 * sp));
      const key = pt[0].toFixed(5) + ',' + pt[1].toFixed(5) + ',' + pt[2].toFixed(5) + '|' + snapDist.toFixed(4) + (o.grow ? 'g' : 'l');
      const cache = this._psCache.snaps;
      for (let i = 0; i < cache.length; i++) if (cache[i].key === key) return cache[i].res;
      const t0 = this._psNow();
      let res = null;
      try { res = PS.snap(pt, idx, { snapDist: snapDist, radius: Math.max(2.4 * snapDist, 17 * sp), grow: !!o.grow, spacing: sp }); } catch (e) { res = null; }
      if (!res) return null;
      res.ms = this._psNow() - t0; res.seed = pt.slice(); res.wpp = wpp; res.px = px;
      cache.push({ key: key, res: res }); if (cache.length > 8) cache.shift();
      return res;
    }
    // Через 0,15 с после остановки курсора уточняем плоскости по всей поверхности — метка «доезжает» до точного положения
    _scheduleSnapGrow(seed) {
      this._cancelSnapGrow();
      this._growTimer = setTimeout(() => {
        this._growTimer = 0;
        if (!this.measuring || !this._hoverSnap || this._hoverSnap.grown) return;
        const g = this._precisionSnapAt(seed, { grow: true });
        if (!g || !g.refined) return;
        this._hoverSnap = g; this._setHoverPoint(g.point, g);
        if (this.smartMeasure && (this.measureMode || 'distance') === 'distance' && this.measurePts.length === 1) this._distancePreviewAt(seed, g.point);   // метка «доезжает» вместе с точкой
        const xy = this._hoverXY; if (xy) { this._drawLoupe(xy[0], xy[1], g.point); this._showSnapTip(xy[0], xy[1], g); }
      }, 150);
    }
    _cancelSnapGrow() { if (this._growTimer) { clearTimeout(this._growTimer); this._growTimer = 0; } }
    _snapTipEl() {
      if (this._snapTip) return this._snapTip;
      const el = document.createElement('div');
      el.className = 'meas-snap-tip'; el.setAttribute('role', 'status'); el.hidden = true;
      (document.body || document.documentElement).appendChild(el);
      this._snapTip = el; return el;
    }
    _hideSnapTip() {
      if (this._snapTip) this._snapTip.hidden = true;
      // r169: не оставляем в углу статуса чужой текст после выхода курсора/окончания измерения
      try {
        var info = document.getElementById('lxInfo');
        if (info && this._snapStatusPrev != null) { info.textContent = this._snapStatusPrev; info.removeAttribute('title'); this._snapStatusPrev = null; }
      } catch (e) {}
    }
    _showSnapTip(cx, cy, snap) {
      // r169: плавающая подсказка, бегающая за курсором, убрана — та же информация выводится в углу статуса (#lxInfo).
      if (!this.measuring || !snap || !this.measureSnap) { this._hideSnapTip(); return; }
      const f = v => (v * 1000).toFixed(v * 1000 < 10 ? 1 : 0).replace('.', ',');
      const kind = snap.kind || 'raw', name = snap.preparing ? 'Привязка готовится' : (SNAP_RU[kind] || kind);
      let l2 = '';
      if (snap.preparing) l2 = 'индекс облака: ' + Math.round((snap.progress || 0) * 100) + ' %';
      else if (kind === 'corner') l2 = snap.weak ? '3 плоскости · оценка грубая' : '3 плоскости';
      else if (kind === 'edge') l2 = '2 плоскости';
      else if (kind === 'plane') l2 = 'вписана плоскость';
      else if (kind === 'curve') l2 = snap.cylinder ? 'Ø ' + f(snap.cylinder.radius * 2) + ' мм' : 'круглая поверхность';
      else if (kind === 'point') l2 = 'ближайшая точка облака';
      else l2 = 'рядом нет ровной поверхности';
      let l3 = '';
      if (snap.refined && snap.count) l3 = (snap.grown ? 'по ' + snap.count.toLocaleString('ru-RU') + ' точкам' : 'уточняется…') + ' · шум ' + f(snap.rms) + ' мм' + (snap.grown && snap.sigma ? ' · ±' + f(Math.max(snap.sigma, 0.0001)) + ' мм' : '');
      try {
        const info = document.getElementById('lxInfo');
        if (info) {
          if (this._snapStatusPrev == null) this._snapStatusPrev = info.textContent || '';
          info.textContent = 'Привязка: ' + name + ' · ' + l2 + (l3 ? ' · ' + l3 : '');
          info.setAttribute('title', 'Точность привязки при измерении — обновляется в углу статуса, без плавающей метки у курсора');
        }
      } catch (e) {}
      if (this._snapTip) this._snapTip.hidden = true;
    }
    // ---------- Лупа-увеличитель для точного прицеливания при измерении (как AccuSnap/CloudCompare) ----------
    _ensureLoupe() {
      if (this._loupe) return this._loupe;
      const size = 190; const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      const wrap = document.createElement('div');
      wrap.className = 'meas-loupe';
      wrap.style.cssText = 'position:fixed;width:' + size + 'px;height:' + size + 'px;border-radius:50%;overflow:hidden;pointer-events:none;z-index:40;display:none;border:2px solid rgba(120,170,255,.9);box-shadow:0 6px 20px rgba(0,0,0,.55);background:#0b0e14;';
      const cv = document.createElement('canvas');
      cv.width = Math.round(size * dpr); cv.height = Math.round(size * dpr);
      cv.style.cssText = 'width:' + size + 'px;height:' + size + 'px;display:block;';
      wrap.appendChild(cv);
      (document.body || document.documentElement).appendChild(wrap);
      this._loupe = { wrap, cv, ctx: cv.getContext('2d'), dpr, size, zoom: 5 };
      return this._loupe;
    }
    _hideLoupe() { if (this._loupe) this._loupe.wrap.style.display = 'none'; }
    setLoupeZoom(z) { const L = this._ensureLoupe(); L.zoom = Math.max(2, Math.min(12, +z || 5)); return L.zoom; }
    _drawLoupe(cx, cy, snapPt) {
      if (!this.measuring || document.elementFromPoint(cx, cy) !== this.canvas) { this._hideLoupe(); return; }
      const L = this._ensureLoupe(); const ctx = L.ctx; const out = L.cv.width;
      const rect = this.canvas.getBoundingClientRect();
      const px = (cx - rect.left) * (this.canvas.width / rect.width);
      const py = (cy - rect.top) * (this.canvas.height / rect.height);
      const srcPx = out / L.zoom;
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = '#0b0e14'; ctx.fillRect(0, 0, out, out);
      try { ctx.drawImage(this.canvas, px - srcPx / 2, py - srcPx / 2, srcPx, srcPx, 0, 0, out, out); } catch (e) {}
      const c = out / 2, u = L.dpr;
      // перекрестие в центре (позиция курсора)
      ctx.strokeStyle = 'rgba(255,80,120,.95)'; ctx.lineWidth = Math.max(1, u);
      ctx.beginPath();
      ctx.moveTo(c - 16 * u, c); ctx.lineTo(c - 5 * u, c); ctx.moveTo(c + 5 * u, c); ctx.lineTo(c + 16 * u, c);
      ctx.moveTo(c, c - 16 * u); ctx.lineTo(c, c - 5 * u); ctx.moveTo(c, c + 5 * u); ctx.lineTo(c, c + 16 * u);
      ctx.stroke();
      ctx.beginPath(); ctx.arc(c, c, 3 * u, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.stroke();
      // позиционируем лупу рядом с курсором, удерживая её в пределах окна
      let lx = cx + 24, ly = cy - L.size - 14;
      if (lx + L.size + 8 > window.innerWidth) lx = cx - L.size - 24;
      if (lx < 4) lx = 4;
      if (ly < 4) ly = cy + 24;
      if (ly + L.size + 8 > window.innerHeight) ly = window.innerHeight - L.size - 8;
      L.wrap.style.left = lx + 'px'; L.wrap.style.top = ly + 'px'; L.wrap.style.display = 'block';
    }
    // Режим измерения: 'point' | 'distance' | 'polyline' | 'angle' | 'area' | 'plane'
    setMeasureMode(mode) {
      const ok = ['point', 'distance', 'polyline', 'angle', 'area', 'plane', 'deviation', 'corner', 'diameter'];
      this.measureMode = ok.indexOf(mode) >= 0 ? mode : 'distance';
      this._measRefPlane = null;
      this._clearMeasure();
      this.render();
      return this.measureMode;
    }
    // Привязка (snap) точки клика к ребру/углу/плоскости.
    setMeasureSnap(on) { this.measureSnap = !!on; return this.measureSnap; }
    // Применить snap к точке, если включено: угол → ребро → плоскость → ближайшая точка (PrecisionSnap),
    // а если модуль недоступен — прежняя привязка Measure.snapToFeature.
    _applySnap(pt) {
      const Me = (typeof window !== 'undefined' && window.Measure);
      if (!this.measureSnap) return { point: pt.slice(), kind: 'raw' };
      const ps = this._precisionSnapAt(pt, { grow: true, sync: true });
      if (ps) return { point: ps.point.slice(), kind: ps.kind, snap: ps };
      if (!Me) return { point: pt.slice(), kind: 'raw' };
      const r = this._measSnapRadius || this._sceneDiag() * 0.02;
      const pts = this._gatherNeighborhood(pt, r);
      if (pts.length < 6) return { point: pt.slice(), kind: 'raw' };
      const s = Me.snapToFeature(pt, pts);
      return { point: (s.point.slice ? s.point.slice() : s.point), kind: s.kind };
    }
    _clearMeasure() { this.measurePts = []; this._measSnaps = []; this._measResult = null; this._measLabels = []; this._measPlane = null; this._measCornerPlanes = null; this._measRefPlane = null; this._measCornerLine = null; this._measCornerPt = null; this._measGap = null; this._measDiam = null; this._setOverlay([]); this._renderMeasLabels(); }
    _sceneDiag() { const c = this.bbox; return Math.hypot(c.mx[0] - c.mn[0], c.mx[1] - c.mn[1], c.mx[2] - c.mn[2]) || 8; }

    // Сбор локальной окрестности точек вокруг seed в радиусе r (запасная подгонка плоскости). Через индекс облака — только соседи;
    // прежний перебор всех точек (с прореживанием на больших облаках) остался на случай, когда индекса нет.
    _gatherNeighborhood(seed, r, cap) {
      const bo = this.base && this.base[0];
      if (!bo || !bo.points || !bo.pos) return [];
      const P = bo.pos, lim = cap || 60000, out = [];
      let idx = null; try { idx = this._psIndex({ sync: true }); } catch (e) { idx = null; }
      if (idx && idx.n && idx.query) {
        const ids = idx.query(seed[0], seed[1], seed[2], r, lim);
        for (let k = 0; k < ids.length; k++) { const i = ids[k] * 3; out.push([P[i], P[i + 1], P[i + 2]]); }
        return out;
      }
      const n = P.length / 3, r2 = r * r;
      const stride = n > 1500000 ? Math.ceil(n / 1500000) : 1; // ограничиваем работу на огромных облаках (не виснет при расстановке точек)
      for (let pi = 0; pi < n; pi += stride) {
        const i = pi * 3, dx = P[i] - seed[0], dy = P[i + 1] - seed[1], dz = P[i + 2] - seed[2];
        if (dx * dx + dy * dy + dz * dz <= r2) { out.push([P[i], P[i + 1], P[i + 2]]); if (out.length >= lim) break; }
      }
      return out;
    }

    // Клик в режиме измерения: накапливаем точки и пересчитываем результат.
    _measureClick(pt) {
      const mode = this.measureMode || 'distance';
      if (mode === 'plane') { this._fitPlaneAt(pt); this._buildMeasure(); this.render(); return; }
      if (mode === 'deviation') { this._deviationClick(pt); this._buildMeasure(); this.render(); return; }
      if (mode === 'corner') { this._cornerClick(pt); this._buildMeasure(); this.render(); return; }
      if (mode === 'diameter') { this._diameterClick(pt); this._buildMeasure(); this.render(); return; }
      // привязка к ребру/углу/плоскости (если включена)
      const snapped = this._applySnap(pt);
      // режимы с фиксированным числом точек — начинаем заново после завершения
      const limit = mode === 'point' ? 1 : mode === 'distance' ? 2 : mode === 'angle' ? 3 : Infinity;
      if (this.measurePts.length >= limit) { this.measurePts = []; this._measSnaps = []; }
      if (this._measSnaps.length !== this.measurePts.length) this._measSnaps = this.measurePts.map(() => null);
      let placePt = snapped.point;
      let sn = snapped.snap && snapped.snap.refined ? snapped.snap : null;
      // умное расстояние: 2-ю точку притягиваем к чистой вертикали/горизонтали, если направление близко к оси
      // (только если она не привязана к углу/ребру/плоскости — привязанную точку двигать нельзя)
      if (this.smartMeasure && mode === 'distance' && this.measurePts.length === 1 && !sn) placePt = this._smartAxisLock(this.measurePts[0], placePt);
      // вид пары (плоскости, рёбра, труба): отрезок идёт по перпендикуляру / через ось, а не туда, где кликнули — то же считает предпросмотр
      if (mode === 'distance' && this.measurePts.length === 1) {
        const pp = this._pairPlacement(this.measurePts[0], this._measSnaps[0] || null, pt, sn, placePt);
        placePt = pp.placePt; sn = pp.sn; this._measGap = pp.gap;
        if (pp.A0) { this.measurePts[0] = pp.A0; if (pp.S0) this._measSnaps[0] = pp.S0; }
      } else if (mode === 'distance') this._measGap = null;
      this.measurePts.push(placePt); this._measSnaps.push(sn);
      this._lastSnapKind = snapped.kind;
      this._computeMeasure();
      this._buildMeasure();
      this.render();
    }

    // Положение второй точки «Расстояния» и вид пары. Между параллельными плоскостями и рёбрами отрезок идёт по перпендикуляру, между
    // кромкой/углом и плоскостью — по перпендикуляру к плоскости, на одной трубе — через ось (диаметр). Так «стена–стена», «пол–потолок» и Ø
    // трубы не зависят от того, где именно кликнули. Одна и та же функция работает при наведении (предпросмотр) и при клике.
    // A, S0 — первая точка и её привязка; raw — сырая точка облака под курсором; sn — привязка под курсором; place — куда ставим вторую точку.
    // Возвращает { placePt, sn, gap, A0, S0 } (A0/S0 — первая точка и привязка, если их пришлось переместить на ту же трубу или плоскость).
    _pairPlacement(A, S0, raw, sn, place) {
      const PS = typeof window !== 'undefined' ? window.PrecisionSnap : null;
      const res = { placePt: place, sn: sn, gap: null, A0: null, S0: null };
      if (!PS || !A) return res;
      // труба: обе точки на одной подгонке цилиндра (у одной привязка могла сорваться на «ребро» снаружи трубы)
      if (PS.adoptOnCylinder) {
        if (S0 && S0.kind === 'curve' && S0.cylinder) { const ad = raw ? PS.adoptOnCylinder(S0, raw) : null; if (ad) { res.sn = sn = ad; res.placePt = place = ad.point.slice(); } }
        else if (sn && sn.kind === 'curve' && sn.cylinder) {
          const raw0 = S0 ? (S0.seed || S0.raw) : A, ad0 = raw0 ? PS.adoptOnCylinder(sn, raw0) : null;
          if (ad0) { A = ad0.point.slice(); S0 = ad0; res.A0 = A; res.S0 = ad0; }
        }
      }
      if (!sn || !S0) return res;
      const g = PS.pairGap(S0, sn);
      if (g && g.kind === 'planes') { const t = (place[0] - A[0]) * g.normal[0] + (place[1] - A[1]) * g.normal[1] + (place[2] - A[2]) * g.normal[2]; res.placePt = [A[0] + g.normal[0] * t, A[1] + g.normal[1] * t, A[2] + g.normal[2] * t]; }
      else if (g && g.kind === 'edges') { const B = place, t = (A[0] - B[0]) * g.dir[0] + (A[1] - B[1]) * g.dir[1] + (A[2] - B[2]) * g.dir[2]; res.placePt = [B[0] + g.dir[0] * t, B[1] + g.dir[1] * t, B[2] + g.dir[2] * t]; }
      else if (g && g.kind === 'pipe' && g.diameterLike && S0.normal) { const n0 = S0.normal; res.placePt = [A[0] - n0[0] * g.value, A[1] - n0[1] * g.value, A[2] - n0[2] * g.value]; }   // диаметр: вторая точка — противоположная сторона трубы
      else if (g && g.kind === 'point-plane' && g.normal) {
        // кромка/угол/труба ↔ плоскость: замеряется перпендикуляр от точки до плоскости. Клик по плоскости — просто «где-то на ней»,
        // поэтому её точку ставим в основание перпендикуляра: отрезок на экране = число в окне
        const n = g.normal;
        if (S0.kind === 'plane') { const e = (place[0] - S0.point[0]) * n[0] + (place[1] - S0.point[1]) * n[1] + (place[2] - S0.point[2]) * n[2]; res.A0 = [place[0] - n[0] * e, place[1] - n[1] * e, place[2] - n[2] * e]; }
        else if (sn.kind === 'plane') { const e = (A[0] - sn.point[0]) * n[0] + (A[1] - sn.point[1]) * n[1] + (A[2] - sn.point[2]) * n[2]; res.placePt = [A[0] - n[0] * e, A[1] - n[1] * e, A[2] - n[2] * e]; }
      }
      res.gap = g || null;
      return res;
    }

    // Плоскость под курсором. PrecisionSnap находит поверхность у курсора и «растит» её по всему связному участку: стена целиком,
    // а не клочок возле точки. Раньше брали RANSAC по шару радиусом 5 % диагонали сцены — на сцене в 150 м это 7,5 м вокруг клика:
    // в шар попадали пол, потолок и соседние стены, и «плоскость» нередко оказывалась не той, по которой кликнули.
    // Возвращает {plane, ext, snap} (plane — той же формы, что Measure.ransacPlane; нормаль повёрнута к камере),
    // {error} — понятная причина отказа, null — индекса нет или рядом нет ровной поверхности (тогда запасной RANSAC).
    _localPlaneAt(pt) {
      const PS = typeof window !== 'undefined' ? window.PrecisionSnap : null, Me = typeof window !== 'undefined' ? window.Measure : null;
      if (!PS || !Me) return null;
      const idx = this._psIndex({ sync: true });
      if (!idx || !idx.n) return null;
      const ps = this._precisionSnapAt(pt, { grow: true, sync: true });
      if (!ps) return null;
      if (ps.kind === 'curve' && ps.cylinder) return { error: 'Здесь круглая поверхность (труба Ø ' + Math.round(ps.cylinder.radius * 2000) + ' мм), плоскость не определена. Диаметр трубы меряет инструмент «Диаметр»', snap: ps };
      const cands = (ps.planes || []).filter(p => p.count >= 24);
      if (!cands.length) return null;
      // у ребра и угла в окне несколько плоскостей — берём ту, на которой лежит кликнутая точка
      let best = cands[0], bd = Infinity;
      for (const p of cands) { const e = Math.abs(p.normal[0] * pt[0] + p.normal[1] * pt[1] + p.normal[2] * pt[2] + p.d); if (e < bd) { bd = e; best = p; } }
      const sp = ps.spacing || idx.spacing || 0.01, view = Object.create(idx); view.spacing = sp;
      const sibs = cands.filter(p => p !== best);
      const e0 = best.normal[0] * pt[0] + best.normal[1] * pt[1] + best.normal[2] * pt[2] + best.d;
      const foot = [pt[0] - best.normal[0] * e0, pt[1] - best.normal[1] * e0, pt[2] - best.normal[2] * e0];
      let g = null, ids = null;
      try { g = PS.growPlane(view, best, { foot: foot, r0: 6 * sp, rmax: Infinity, cap: 2500000, passes: 4, siblings: sibs, keepIds: true }); } catch (e) { g = null; }
      if (g && g.ids && g.ids.length >= 24) ids = g.ids;
      else { g = best; try { ids = PS.collectPlanePoints(view, best, foot, best.tau || 1.5 * sp, 700000, 6 * sp, sibs, 110 * sp); } catch (e) { ids = null; } }
      if (!ids || ids.length < 24) return null;
      // габариты участка: ещё раз по окончательной плоскости, с точками кромочных ячеек (обход по ячейкам у стыка с полом/стеной теряет до ячейки с каждой стороны)
      try { const ids2 = PS.collectPlanePoints(view, g, foot, g.tau || 1.5 * sp, 3000000, 6 * sp, sibs, Infinity, true); if (ids2.length >= ids.length) ids = ids2; } catch (e) { /* остаются точки роста */ }
      let nrm = g.normal.slice(), dd = g.d;
      const eye = this._eye(), c = g.centroid;
      if (nrm[0] * (eye[0] - c[0]) + nrm[1] * (eye[1] - c[1]) + nrm[2] * (eye[2] - c[2]) < 0) { nrm = [-nrm[0], -nrm[1], -nrm[2]]; dd = -dd; }   // нормаль — к камере: знак «зазора» определён, а не случаен
      const bs = Me.planeBasis(nrm);
      const plane = { normal: nrm, d: dd, centroid: c.slice(), e1: bs[0], e2: bs[1], rms: g.rms, count: ids.length, inlierCount: ids.length, total: ids.length, coverage: 1,
                      threshold: g.tau, medianError: g.rms * 0.6745, sigma: PS.planeSigmaAt(g, foot), fromSnap: true, spacing: sp };
      const ext = Me.planeExtents({ pos: idx.pos, ids: ids }, plane);
      return { plane: plane, ext: ext, snap: ps, radius: 0 };
    }

    // Подгонка плоскости под курсором → {plane, ext} или {error}, либо null (мало точек).
    // Сначала локальная плоскость по PrecisionSnap; если индекса нет или рядом нет ровной поверхности — RANSAC по ближней окрестности.
    _fitPlaneRansacAt(pt) {
      const Me = (typeof window !== 'undefined' && window.Measure); if (!Me) return null;
      const lp = this._localPlaneAt(pt);
      if (lp) return lp;
      const sp = this._psCache && this._psCache.index ? (this._psCache.index.spacing || 0) : 0;
      const r = this._measPlaneRadius || Math.min(2, Math.max(0.15, sp > 0 ? 50 * sp : this._sceneDiag() * 0.01));
      const pts = this._gatherNeighborhood(pt, r, 30000);
      if (pts.length < 8) return null;
      const pl = Me.ransacPlane(pts, { iters: 300 });
      if (!pl) return null;
      const eye = this._eye(), c = pl.centroid;
      if (pl.normal[0] * (eye[0] - c[0]) + pl.normal[1] * (eye[1] - c[1]) + pl.normal[2] * (eye[2] - c[2]) < 0) { pl.normal = [-pl.normal[0], -pl.normal[1], -pl.normal[2]]; pl.d = -pl.d; }
      const ext = Me.planeExtents(pl.inliers && pl.inliers.length >= 3 ? pl.inliers : pts, pl);
      return { plane: pl, ext: ext, snap: null, radius: r };
    }

    // Режим «точка → плоскость»: 1-й клик — опорная плоскость, дальше — зазор/отклонение (со знаком: «+» к камере, «−» от неё).
    _deviationClick(pt) {
      const Me = (typeof window !== 'undefined' && window.Measure); if (!Me) return;
      const fail = msg => { this._measResult = { mode: 'deviation', error: msg }; if (this.onMeasure) this.onMeasure(this._measResult); };
      if (!this._measRefPlane) {
        const fit = this._fitPlaneRansacAt(pt);
        if (!fit) return fail('Мало точек для опорной плоскости — кликните по ровной поверхности');
        if (fit.error) return fail(fit.error);
        const pl = fit.plane;
        this._measRefPlane = pl; this._measPlane = { plane: pl, ext: fit.ext };
        this.measurePts = [pt.slice()];
        this._measResult = { mode: 'deviation', ready: true, rms: pl.rms, inlierCount: pl.inlierCount, total: pl.total, length: fit.ext.length, width: fit.ext.width, sigma: pl.sigma };
        if (this.onMeasure) this.onMeasure(this._measResult);
        return;
      }
      // опорная плоскость есть — меряем зазор до кликнутой точки
      const sp = this._applySnap(pt), ref = this._measRefPlane;
      const dv = Me.signedPointPlane(sp.point, ref);
      this.measurePts = [ref.centroid.slice(), dv.foot, sp.point];
      const ps = sp.snap && sp.snap.refined ? sp.snap : null;
      const sg = Math.hypot(ref.sigma || 0, ps ? (ps.sigma != null ? ps.sigma : ps.rms || 0) : 0);
      // вторая плоскость не параллельна опорной — значение зависит от места клика
      let tilt = null;
      if (ps && ps.kind === 'plane' && ps.planes && ps.planes[0]) { const cn = Math.abs(ps.planes[0].normal[0] * ref.normal[0] + ps.planes[0].normal[1] * ref.normal[1] + ps.planes[0].normal[2] * ref.normal[2]); tilt = Math.acos(Math.min(1, cn)); }
      this._measResult = { mode: 'deviation', signed: dv.signed, distance: dv.distance, sign: dv.sign, foot: dv.foot, point: sp.point, refRms: ref.rms, sigma: sg || null, tilt: tilt, snapKind: sp.kind };
      if (this.onMeasure) this.onMeasure(this._measResult);
    }

    // Режим «Ребро/Угол»: кликни по 2 плоскостям → точное ребро (пересечение) + угол между плоскостями;
    // 3-й клик по третьей плоскости → точная точка угла комнаты (пересечение трёх плоскостей).
    _cornerClick(pt) {
      const Me = (typeof window !== 'undefined' && window.Measure); if (!Me) return;
      const fail = msg => { this._measResult = { mode: 'corner', planeCount: (this._measCornerPlanes || []).length, error: msg }; if (this.onMeasure) this.onMeasure(this._measResult); };
      if (!this._measCornerPlanes || this._measCornerPlanes.length >= 3) { this._measCornerPlanes = []; this._measCornerLine = null; this._measCornerPt = null; }
      const fit = this._fitPlaneRansacAt(pt);
      if (!fit) return fail('Мало точек рядом — кликните по ровной стене/потолку/полу');
      if (fit.error) return fail(fit.error);
      const prev = this._measCornerPlanes.map(f => f.plane);
      // вторая плоскость почти параллельна уже выбранной (или это та же самая) — ребра у них нет; плоскость не принимаем, можно кликнуть ещё раз
      for (let k = 0; k < prev.length; k++) {
        if (!Me.intersectPlanes(prev[k], fit.plane) || Me.angleBetweenPlanes(prev[k], fit.plane).deg < 3) return fail(prev.length === 1 ? 'Это та же или параллельная плоскость — кликните соседнюю стену, пол или потолок' : 'Эта плоскость параллельна одной из выбранных — кликните другую');
      }
      if (prev.length === 2) { const i3 = Me.intersectThreePlanes(prev[0], prev[1], fit.plane); if (!i3 || Math.abs(i3.det) < 0.05) return fail('Три плоскости почти не пересекаются в одной точке (одна параллельна ребру двух других) — кликните третью поверхность'); }
      this._measCornerPlanes.push(fit);
      this._cornerSummary();
    }
    // Итог по выбранным плоскостям: 1 — «готово», 2 — ребро и угол, 3 — точка угла комнаты
    _cornerSummary() {
      const Me = (typeof window !== 'undefined' && window.Measure); if (!Me) return;
      const fits = this._measCornerPlanes || [], planes = fits.map(f => f.plane), n = planes.length;
      this._measCornerPt = null;
      this.measurePts = fits.map(f => f.plane.centroid.slice());
      if (n === 0) { this._measCornerLine = null; this._measResult = null; return; }
      if (n === 1) {
        this._measCornerLine = null;
        this._measResult = { mode: 'corner', planeCount: 1, ready: true, rms: planes[0].rms, sigma: planes[0].sigma };
      } else if (n === 2) {
        const line = Me.intersectPlanes(planes[0], planes[1]);
        const ang = Me.angleBetweenPlanes(planes[0], planes[1]);
        this._measCornerLine = line; this._measResult = { mode: 'corner', planeCount: 2, angleDeg: ang.deg, dir: line.dir.slice(), linePoint: line.point.slice() };
      } else {
        const corner = Me.intersectThreePlanes(planes[0], planes[1], planes[2]);
        const ang = Me.angleBetweenPlanes(planes[0], planes[1]);
        const line = Me.intersectPlanes(planes[0], planes[1]);
        if (line) this._measCornerLine = line;
        this._measCornerPt = corner.point.slice(); this._measResult = { mode: 'corner', planeCount: 3, corner: corner.point.slice(), angleDeg: ang.deg, dir: (line ? line.dir.slice() : null) };
      }
      if (this.onMeasure) this.onMeasure(this._measResult);
    }

    // Режим «Диаметр»: один клик по трубе → ось и радиус по всей видимой дуге и длине (а не две точки по краям, которые на круглой поверхности врут на 8–16 мм)
    _diameterClick(pt) {
      const fail = msg => { this._measDiam = null; this.measurePts = [pt.slice()]; this._measResult = { mode: 'diameter', error: msg }; if (this.onMeasure) this.onMeasure(this._measResult); };
      const PS = typeof window !== 'undefined' ? window.PrecisionSnap : null;
      if (!PS || !this._psIndex({ sync: true })) return fail('Для диаметра нужен индекс облака — подождите, пока он построится, и кликните ещё раз');
      let ps = this._precisionSnapAt(pt, { grow: true, sync: true });
      const isPipe = q => q && q.kind === 'curve' && q.cylinder;
      // не увидели? Расширяем окно: у крупной трубы или при близком плане 16 пикселей — это лишь небольшая дуга
      for (const mul of [12, 24, 40]) { if (isPipe(ps)) break; const g = this._precisionSnapAt(pt, { grow: true, sync: true, snapMul: mul }); if (isPipe(g)) ps = g; }
      if (!isPipe(ps)) return fail(ps && ps.kind === 'plane' ? 'Здесь плоская поверхность — кликните по трубе, ближе к середине видимой дуги' : 'Круглая поверхность не найдена — кликните по трубе, ближе к середине видимой дуги (не по краю и не по стыку со стеной)');
      const c = ps.cylinder, R = c.radius, n = ps.normal;
      this._measDiam = { center: c.center.slice(), axis: c.axis.slice(), radius: R, normal: n.slice(), point: ps.point.slice() };
      this.measurePts = [ps.point.slice()];
      this._measSnaps = [ps];
      const arc = c.arc || 0;
      this._measResult = { mode: 'diameter', diameter: 2 * R, radius: R, axis: c.axis.slice(), center: c.center.slice(), point: ps.point.slice(), rms: c.rms, count: c.count, sigma: 2 * (c.sigma || 0), arc: arc,
                           grown: !!c.grown, quality: ps.quality, weak: arc > 0 && arc < 80 };
      if (this.onMeasure) this.onMeasure(this._measResult);
    }

    // ---------- Отмена и завершение измерения (Esc — слой в lixel-workspace, Backspace/Ctrl+Z — шаг назад, Enter — завершить) ----------
    hasMeasureProgress() {
      return !!(this.measuring && ((this.measurePts && this.measurePts.length) || this._measRefPlane || (this._measCornerPlanes && this._measCornerPlanes.length) || this._measDiam || this._measResult));
    }
    cancelMeasure() {
      if (!this.hasMeasureProgress()) return false;
      this._clearMeasure(); this.render();
      if (this.onMeasureReset) { try { this.onMeasureReset(this.measureMode); } catch (e) { /* подписчик не должен ронять отмену */ } }
      return true;
    }
    // Убрать последнюю точку (плоскость). Возвращает true, если было что убирать
    undoMeasurePoint() {
      if (!this.measuring) return false;
      const mode = this.measureMode || 'distance', P = this.measurePts;
      if (mode === 'corner') {
        if (!this._measCornerPlanes || !this._measCornerPlanes.length) return false;
        this._measCornerPlanes.pop(); this._cornerSummary();
        if (!this._measCornerPlanes.length && this.onMeasureReset) this.onMeasureReset(mode);
      } else if (mode === 'deviation') {
        if (!this._measRefPlane) return false;
        if (P.length === 3) { this.measurePts = [this._measRefPlane.centroid.slice()]; const rp = this._measRefPlane, ex = this._measPlane && this._measPlane.ext; this._measResult = { mode: 'deviation', ready: true, rms: rp.rms, inlierCount: rp.inlierCount, total: rp.total, length: ex ? ex.length : 0, width: ex ? ex.width : 0, sigma: rp.sigma }; if (this.onMeasure) this.onMeasure(this._measResult); }
        else { this._measRefPlane = null; this._measPlane = null; this.measurePts = []; this._measResult = null; if (this.onMeasureReset) this.onMeasureReset(mode); }
      } else if (mode === 'plane' || mode === 'diameter') {
        return this.cancelMeasure();
      } else {
        if (!P.length) return false;
        P.pop(); if (this._measSnaps) this._measSnaps.pop(); this._measGap = null;
        const need = mode === 'distance' ? 2 : mode === 'angle' ? 3 : mode === 'area' ? 3 : mode === 'polyline' ? 2 : 1;
        if (P.length >= need) this._computeMeasure();
        else { this._measResult = null; if (this.onMeasureReset) { try { this.onMeasureReset(mode); } catch (e) { /* ignore */ } } }
      }
      this._buildMeasure(); this.render();
      return true;
    }
    _measKey(e) {
      if (!this.measuring || this.editSelect || e.defaultPrevented) return;
      const t = e.target; if (t && (/^(input|textarea|select)$/i.test(t.tagName || '') || t.isContentEditable)) return;
      if (e.key === 'Backspace' || ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ')) { if (this.undoMeasurePoint()) e.preventDefault(); }
      else if (e.key === 'Enter') { const m = this.measureMode; if ((m === 'polyline' || m === 'area') && this.measurePts.length) { e.preventDefault(); this.finishMeasure(); } }
    }

    // Завершить накопительный режим (полилиния/площадь) — начать следующее измерение. У плоскости, зазора и ребра/угла — начать с чистого листа.
    finishMeasure() {
      this.measurePts = []; this._measSnaps = [];
      if (this._measRefPlane || this._measCornerPlanes || this._measPlane || this._measDiam) { this._measDiam = null; this._measRefPlane = null; this._measCornerPlanes = null; this._measCornerLine = null; this._measCornerPt = null; this._measPlane = null; this._measResult = null; this._measLabels = []; this._renderMeasLabels(); }
      this.render();
    }

    _fitPlaneAt(seed) {
      const Me = (typeof window !== 'undefined' && window.Measure); if (!Me) return;
      const fail = msg => { this._measPlane = null; this.measurePts = [seed.slice()]; this._measResult = { mode: 'plane', error: msg }; if (this.onMeasure) this.onMeasure(this._measResult); };
      const fit = this._fitPlaneRansacAt(seed);
      if (!fit) return fail('Мало точек рядом — приблизьтесь или кликните по поверхности');
      if (fit.error) return fail(fit.error);
      const pl = fit.plane, ext = fit.ext;
      const ori = Me.orientation(pl.normal);
      this._measPlane = { plane: pl, ext: ext };
      this.measurePts = [seed.slice()];
      this._measResult = {
        mode: 'plane', seed: seed.slice(), normal: pl.normal, centroid: pl.centroid,
        rms: pl.rms, inlierCount: pl.inlierCount, total: pl.total, coverage: pl.coverage,
        length: ext.length, width: ext.width, rectArea: ext.rectArea, hSpan: ext.hSpan, vSpan: ext.vSpan,
        dip: ori.dip, azimuth: ori.azimuth, kind: ori.kind, radius: fit.radius || 0, sigma: pl.sigma != null ? pl.sigma : null, grown: !!pl.fromSnap
      };
      if (this.onMeasure) this.onMeasure(this._measResult);
    }

    // ---------- «Умное» измерение расстояния: живые направляющие + привязка к осям ----------
    // Отсортированная выборка высот (≤120 000 значений) — считается один раз на облако, а не при каждом движении курсора
    _yQuantiles() {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || !bo.pos.length) return null;
      const c = this._yqCache;
      if (c && c.pos === bo.pos && c.len === bo.pos.length) return c.ys;
      const P = bo.pos, n = P.length / 3, step = Math.max(1, Math.floor(n / 120000)), m = Math.ceil(n / step), ys = new Float32Array(m);
      let k = 0; for (let i = 0; i < n; i += step) ys[k++] = P[i * 3 + 1];
      const out = k === m ? ys : ys.subarray(0, k);
      out.sort();
      this._yqCache = { pos: bo.pos, len: bo.pos.length, ys: out };
      return out;
    }
    // Робастная высота потолка сцены (95-й перцентиль Y), зеркально _robustFloorY().
    _robustCeilingY() {
      const c = this.bbox, ys = this._yQuantiles();
      if (!ys || !ys.length) return c ? c.mx[1] : 3;
      return ys[Math.floor(ys.length * 0.95)];
    }
    _smartFloorCeil() { return { floorY: this._robustFloorY(), ceilY: this._robustCeilingY() }; }
    // Притягивает вторую точку к чистой вертикали/горизонтали, если направление близко к оси —
    // так меряется реальная высота/пролёт (как в жизни), а не косой отрезок. Иначе оставляет как есть.
    _smartAxisLock(a, p) {
      if (!a || !p) return p;
      const dx = p[0] - a[0], dy = p[1] - a[1], dz = p[2] - a[2];
      const L = Math.hypot(dx, dy, dz); if (L < 1e-6) return (p.slice ? p.slice() : [p[0], p[1], p[2]]);
      const horiz = Math.hypot(dx, dz);
      const tol = Math.sin((this._smartAxisTolDeg || 10) * Math.PI / 180);
      if (horiz / L < tol) return [a[0], p[1], a[2]];        // близко к вертикали → чистая высота
      if (Math.abs(dy) / L < tol) return [p[0], a[1], p[2]]; // близко к горизонтали → чистый план
      return [p[0], p[1], p[2]];
    }
    _mkLine(a, b, color) { return { line: true, pos: new Float32Array([a[0], a[1], a[2], b[0], b[1], b[2]]), color: color }; }
    // Направляющие через первую точку: вертикаль до пола/потолка + горизонтали по X и Z до границ сцены.
    _addSmartGuides(objs, a) {
      const fc = this._smartFloorCeil(), c = this.bbox;
      objs.push(this._mkLine([a[0], fc.floorY, a[2]], [a[0], fc.ceilY, a[2]], [0.22, 0.85, 0.5])); // вертикаль (пол↔потолок)
      if (c) {
        objs.push(this._mkLine([c.mn[0], a[1], a[2]], [c.mx[0], a[1], a[2]], [1, 0.5, 0.2]));       // горизонталь по X до границ
        objs.push(this._mkLine([a[0], a[1], c.mn[2]], [a[0], a[1], c.mx[2]], [0.3, 0.6, 1]));       // горизонталь по Z до границ
      }
    }
    // Ступенька-разложение отрезка a→b: горизонтальный катет + вертикальный катет (ΔH и ΔV).
    _addDistanceDecomp(objs, a, b) {
      const knee = [b[0], a[1], b[2]];
      objs.push(this._mkLine(a, knee, [1, 0.6, 0.25]));   // горизонтальный катет
      objs.push(this._mkLine(knee, b, [0.35, 0.8, 1]));   // вертикальный катет
    }
    _pushSmartGuideLabels(labels, a, Me) {
      const fc = this._smartFloorCeil();
      labels.push({ p: [a[0], (a[1] + fc.floorY) / 2, a[2]], t: 'до пола ' + Me.fmtLen(a[1] - fc.floorY) });
      labels.push({ p: [a[0], (a[1] + fc.ceilY) / 2, a[2]], t: 'до потолка ' + Me.fmtLen(fc.ceilY - a[1]) });
    }
    _pushDistanceCompLabels(labels, a, b, Me) {
      const d = Me.distance(a, b), knee = [b[0], a[1], b[2]];
      labels.push({ p: [(a[0] + knee[0]) / 2, (a[1] + knee[1]) / 2, (a[2] + knee[2]) / 2], t: 'гор ' + Me.fmtLen(d.horizontal) });
      labels.push({ p: [(knee[0] + b[0]) / 2, (knee[1] + b[1]) / 2, (knee[2] + b[2]) / 2], t: 'верт ' + Me.fmtLen(d.vertical) });
    }
    // Живой предпросмотр при наведении, когда стоит одна точка: направляющие + линия к курсору + размеры.
    // Предпросмотр второй точки по тем же правилам, что и клик (_pairPlacement): между плоскостями — перпендикуляр, на трубе — Ø, и т.д.
    _distancePreviewAt(raw, pt) {
      const A = this.measurePts && this.measurePts[0]; if (!A) return;
      let pv = pt ? (this._hoverSnap ? pt : this._smartAxisLock(A, pt)) : null, gap = null, A0 = null;
      if (pv && raw) { const pp = this._pairPlacement(A, this._measSnaps && this._measSnaps[0] || null, raw, this._hoverSnap || null, pv); pv = pp.placePt; gap = pp.gap; A0 = pp.A0; }
      this._smartDistancePreview(pv, gap, A0);
    }
    _smartDistancePreview(previewPt, gap, A0) {
      if (!this.measurePts || this.measurePts.length !== 1) return;
      const Me = (typeof window !== 'undefined' && window.Measure);
      const a = A0 || this.measurePts[0], objs = [];
      const perpKind = gap && (gap.kind === 'planes' || gap.kind === 'edges' || gap.kind === 'point-plane' || (gap.kind === 'pipe' && gap.diameterLike)) ? gap.kind : null;
      this._addSmartGuides(objs, a);
      const marks = [a[0], a[1], a[2]];
      if (previewPt) {
        objs.push(this._mkLine(a, previewPt, [0.1, 0.85, 0.9]));
        if (!perpKind) this._addDistanceDecomp(objs, a, previewPt);
        marks.push(previewPt[0], previewPt[1], previewPt[2]);
      }
      objs.push({ points: true, pos: new Float32Array(marks), col: null, color: hex2rgb('#2f6bff'), pointSize: 15, status: 'none', _isSel: true, _spacing: 0, _ptMax: 22 });
      this._setOverlay(objs);
      const labels = [];
      if (Me) {
        this._pushSmartGuideLabels(labels, a, Me);
        if (previewPt) {
          const pre = perpKind === 'pipe' ? 'Ø ' : '', post = perpKind === 'planes' || perpKind === 'edges' || perpKind === 'point-plane' ? ' ⊥' : '';
          labels.push({ p: [(a[0] + previewPt[0]) / 2, (a[1] + previewPt[1]) / 2, (a[2] + previewPt[2]) / 2], t: pre + Me.fmtLen(Me.dist3(a, previewPt)) + post });
          if (!perpKind) this._pushDistanceCompLabels(labels, a, previewPt, Me);
        }
      }
      this._measLabels = labels; this._renderMeasLabels(); this.renderOverlay();
    }

    _computeMeasure() {
      const Me = (typeof window !== 'undefined' && window.Measure);
      const P = this.measurePts, mode = this.measureMode;
      let res = null;
      if (mode === 'point' && P.length >= 1) res = { mode: 'point', point: P[0].slice() };
      else if (mode === 'distance' && P.length >= 2 && Me) {
        const d = Me.distance(P[0], P[1]); res = Object.assign({ mode: 'distance', a: P[0], b: P[1] }, d);
        const S = this._measSnaps || [], PS = typeof window !== 'undefined' ? window.PrecisionSnap : null;
        if (S.length >= 2 && S[0] && S[1]) {
          const brief = q => ({ kind: q.kind, rms: +q.rms.toFixed(6), count: q.count, quality: q.quality, sigma: +((q.sigma || 0)).toFixed(6), shift: +q.shift.toFixed(5), grown: !!q.grown });
          res.snap = { a: brief(S[0]), b: brief(S[1]) };
          res.sigma = +Math.sqrt(Math.pow(S[0].sigma || 0, 2) + Math.pow(S[1].sigma || 0, 2)).toFixed(6);
          const g = this._measGap || (PS ? PS.pairGap(S[0], S[1]) : null);
          if (g && g.kind === 'pipe') {
            // обе точки на одной трубе: диаметр — если точки на противоположных сторонах, иначе это хорда/отрезок вдоль трубы, обычное расстояние
            res.pipe = { diameter: +g.diameter.toFixed(6), radius: +g.radius.toFixed(6), angleDeg: +g.angleDeg.toFixed(1), diameterLike: !!g.diameterLike };
            if (g.diameterLike) { res.perp = g.value; res.perpKind = 'pipe'; res.diameter = +g.diameter.toFixed(6); res.perpSigma = +(g.uncertainty || 0).toFixed(6); }
          } else if (g) { res.perp = g.value; res.perpKind = g.kind; if (g.along != null) res.along = g.along; if (g.tilt != null) res.tilt = +g.tilt.toFixed(5); if (g.gap != null) res.gap = +g.gap.toFixed(6); res.perpSigma = +(g.uncertainty || 0).toFixed(6); }
        } else if (S.length >= 2 && (S[0] || S[1])) res.snap = { a: S[0] ? { kind: S[0].kind } : { kind: 'raw' }, b: S[1] ? { kind: S[1].kind } : { kind: 'raw' } };
      }
      else if (mode === 'polyline' && P.length >= 2 && Me) { const r = Me.polylineLength(P, false); res = { mode: 'polyline', pts: P.slice(), total: r.total, segments: r.segments, count: P.length }; }
      else if (mode === 'angle' && P.length >= 3 && Me) { const a = Me.angleAt(P[0], P[1], P[2]); res = { mode: 'angle', a: P[0], b: P[1], c: P[2], deg: a.deg, lenA: a.lenA, lenC: a.lenC }; }
      else if (mode === 'area' && P.length >= 3 && Me) { const r = Me.polygonArea3D(P); res = { mode: 'area', pts: P.slice(), area: r.area, perimeter: r.perimeter, normal: r.normal, count: P.length }; }
      this._measResult = res;
      if (res && this.onMeasure) this.onMeasure(res);
    }

    _buildMeasure() {
      const objs = []; const s = this._sceneDiag() * 0.006; const P = this.measurePts;
      const col = hex2rgb('#2f6bff'), lineCol = [0.18, 0.42, 1];
      // Маркеры точек измерения — постоянный небольшой размер на экране (как пикеты в CloudCompare),
      // а НЕ 3D-кубы, растущие вместе с размером сцены (на больших сканах кубы огромные).
      const markPts = [];
      const mk = p => { markPts.push(p[0], p[1], p[2]); };
      P.forEach(mk);
      const seg = (a, b, c) => objs.push({ line: true, pos: new Float32Array([a[0], a[1], a[2], b[0], b[1], b[2]]), color: c || lineCol });
      const mode = this.measureMode;
      {
        const S = this._measSnaps || [];
        if (S.length === P.length) S.forEach(q => {
          if (!q || (q.kind !== 'edge' && q.kind !== 'corner')) return;
          const g = this._snapGlyph(q);
          for (let i = 0; i + 5 < g.length; i += 6) objs.push({ line: true, pos: new Float32Array(g.slice(i, i + 6)), color: hex2rgb(SNAP_COLOR[q.kind]) });
        });
      }
      if (mode === 'distance') { if (P.length === 2) { seg(P[0], P[1]); if (this.smartMeasure && !(this._measResult && this._measResult.perp != null && this._measResult.perpKind !== 'point-plane')) this._addDistanceDecomp(objs, P[0], P[1]); } else if (P.length === 1 && this.smartMeasure) this._addSmartGuides(objs, P[0]); }
      else if ((mode === 'polyline' || mode === 'angle') && P.length >= 2) { for (let i = 1; i < P.length; i++) seg(P[i - 1], P[i]); }
      else if (mode === 'area' && P.length >= 2) { for (let i = 1; i < P.length; i++) seg(P[i - 1], P[i]); if (P.length >= 3) seg(P[P.length - 1], P[0], [0.12, 0.7, 0.5]); }
      // визуализация подобранной плоскости: ориентированный прямоугольник + нормаль
      if (mode === 'deviation' && this._measPlane && P.length === 3) {
        // перпендикуляр от плоскости (foot) к точке: красный = снаружи, голубой = внутри
        const outward = this._measResult && this._measResult.sign >= 0;
        seg(P[1], P[2], outward ? [1, 0.35, 0.3] : [0.3, 0.7, 1]);
      }
      // диаметр: ось трубы, кольцо в плоскости клика и линия Ø через ось
      if (mode === 'diameter' && this._measDiam) {
        const D = this._measDiam, R = D.radius, c = D.center, a = D.axis, u = D.normal, v = [a[1] * u[2] - a[2] * u[1], a[2] * u[0] - a[0] * u[2], a[0] * u[1] - a[1] * u[0]], L = 2.2 * R, ringCol = [0.2, 0.85, 0.45];
        seg([c[0] - a[0] * L, c[1] - a[1] * L, c[2] - a[2] * L], [c[0] + a[0] * L, c[1] + a[1] * L, c[2] + a[2] * L], [0.6, 0.6, 0.65]);
        const N = 48; let prev = null;
        for (let i = 0; i <= N; i++) { const th = i / N * Math.PI * 2, ct = Math.cos(th) * R, st = Math.sin(th) * R, q = [c[0] + u[0] * ct + v[0] * st, c[1] + u[1] * ct + v[1] * st, c[2] + u[2] * ct + v[2] * st]; if (prev) seg(prev, q, ringCol); prev = q; }
        const p1 = [c[0] + u[0] * R, c[1] + u[1] * R, c[2] + u[2] * R], p2 = [c[0] - u[0] * R, c[1] - u[1] * R, c[2] - u[2] * R];
        seg(p1, p2, [1, 0.55, 0.1]); markPts.push(p2[0], p2[1], p2[2]);
      }
      // визуализация режима «Ребро/Угол»: прямоугольники плоскостей + ребро-пересечение + точка угла
      if (mode === 'corner' && this._measCornerPlanes && this._measCornerPlanes.length) {
        const rectCols = [[0.2, 0.85, 0.45], [0.95, 0.7, 0.15], [0.6, 0.55, 1]];
        this._measCornerPlanes.forEach((f, idx) => {
          const ex = f.ext, c = ex.center3;
          const h1 = [ex.axis1[0] * ex.size1 / 2, ex.axis1[1] * ex.size1 / 2, ex.axis1[2] * ex.size1 / 2];
          const h2 = [ex.axis2[0] * ex.size2 / 2, ex.axis2[1] * ex.size2 / 2, ex.axis2[2] * ex.size2 / 2];
          const cor = [
            [c[0] - h1[0] - h2[0], c[1] - h1[1] - h2[1], c[2] - h1[2] - h2[2]],
            [c[0] + h1[0] - h2[0], c[1] + h1[1] - h2[1], c[2] + h1[2] - h2[2]],
            [c[0] + h1[0] + h2[0], c[1] + h1[1] + h2[1], c[2] + h1[2] + h2[2]],
            [c[0] - h1[0] + h2[0], c[1] - h1[1] + h2[1], c[2] - h1[2] + h2[2]]
          ];
          const pc = rectCols[idx % 3];
          for (let i = 0; i < 4; i++) seg(cor[i], cor[(i + 1) % 4], pc);
        });
        // ребро-пересечение двух плоскостей: яркая линия вдоль dir
        if (this._measCornerPlanes.length >= 2 && this._measCornerLine) {
          const L = this._measCornerLine, half = this._sceneDiag() * 0.12;
          const base = (this._measCornerPt || L.point);
          const a = [base[0] - L.dir[0] * half, base[1] - L.dir[1] * half, base[2] - L.dir[2] * half];
          const b = [base[0] + L.dir[0] * half, base[1] + L.dir[1] * half, base[2] + L.dir[2] * half];
          seg(a, b, [1, 0.25, 0.55]);
        }
        // точка угла (3 плоскости)
        if (this._measCornerPt) objs.push({ points: true, pos: new Float32Array([this._measCornerPt[0], this._measCornerPt[1], this._measCornerPt[2]]), col: null, color: [1, 0.2, 0.45], pointSize: 20, status: 'none', _isSel: true, _spacing: 0, _ptMax: 26 });
      }
      if ((mode === 'plane' || mode === 'deviation') && this._measPlane) {
        const ex = this._measPlane.ext, c = ex.center3;
        const h1 = [ex.axis1[0] * ex.size1 / 2, ex.axis1[1] * ex.size1 / 2, ex.axis1[2] * ex.size1 / 2];
        const h2 = [ex.axis2[0] * ex.size2 / 2, ex.axis2[1] * ex.size2 / 2, ex.axis2[2] * ex.size2 / 2];
        const cor = [
          [c[0] - h1[0] - h2[0], c[1] - h1[1] - h2[1], c[2] - h1[2] - h2[2]],
          [c[0] + h1[0] - h2[0], c[1] + h1[1] - h2[1], c[2] + h1[2] - h2[2]],
          [c[0] + h1[0] + h2[0], c[1] + h1[1] + h2[1], c[2] + h1[2] + h2[2]],
          [c[0] - h1[0] + h2[0], c[1] - h1[1] + h2[1], c[2] - h1[2] + h2[2]]
        ];
        const pc = [0.2, 0.85, 0.45];
        for (let i = 0; i < 4; i++) seg(cor[i], cor[(i + 1) % 4], pc);
        const nrm = this._measPlane.plane.normal, nl = Math.max(ex.length, ex.width) * 0.25;
        seg(c, [c[0] + nrm[0] * nl, c[1] + nrm[1] * nl, c[2] + nrm[2] * nl], [1, 0.55, 0.1]);
      }
      if (markPts.length) objs.push({ points: true, pos: new Float32Array(markPts), col: null, color: col, pointSize: 15, status: 'none', _isSel: true, _spacing: 0, _ptMax: 22 });
      this._setOverlay(objs);
      this._buildMeasLabels();
    }

    // ---------- экранные подписи измерений (DOM-оверлей над canvas) ----------
    _measLayerEl() {
      if (this._mlayer) return this._mlayer;
      const d = document.createElement('div');
      d.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;z-index:32;overflow:visible;';
      const host = this.canvas.parentElement || document.body;
      try { if (getComputedStyle(host).position === 'static') host.style.position = 'relative'; } catch (e) {}
      host.appendChild(d); this._mlayer = d; return d;
    }
    _showMeasLabels(on) { const d = this._mlayer; if (d) d.style.display = on ? 'block' : 'none'; }
    _buildMeasLabels() {
      const Me = (typeof window !== 'undefined' && window.Measure); if (!Me) { this._measLabels = []; return; }
      const labels = [], P = this.measurePts, mode = this.measureMode;
      const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
      if (mode === 'point' && P.length >= 1) labels.push({ p: P[0], t: 'X ' + P[0][0].toFixed(3) + '  Y ' + P[0][1].toFixed(3) + '  Z ' + P[0][2].toFixed(3) });
      else if (mode === 'distance' && P.length === 2) { labels.push({ p: mid(P[0], P[1]), t: (this._measResult && this._measResult.perpKind === 'pipe' ? 'Ø ' : '') + Me.fmtLen(Me.dist3(P[0], P[1])) + (this._measResult && this._measResult.perp != null && this._measResult.perpKind !== 'pipe' && this._measResult.perpKind !== 'pipes' ? ' ⊥' : '') }); if (this.smartMeasure && !(this._measResult && this._measResult.perp != null && (this._measResult.perpKind === 'planes' || this._measResult.perpKind === 'edges' || this._measResult.perpKind === 'pipe'))) this._pushDistanceCompLabels(labels, P[0], P[1], Me); }
      else if (mode === 'distance' && P.length === 1 && this.smartMeasure) this._pushSmartGuideLabels(labels, P[0], Me);
      else if (mode === 'polyline' && P.length >= 2) { let tot = 0; for (let i = 1; i < P.length; i++) { const l = Me.dist3(P[i - 1], P[i]); tot += l; labels.push({ p: mid(P[i - 1], P[i]), t: Me.fmtLen(l) }); } labels.push({ p: P[P.length - 1], t: 'Σ ' + Me.fmtLen(tot) }); }
      else if (mode === 'angle' && P.length >= 3) { const a = Me.angleAt(P[0], P[1], P[2]); labels.push({ p: P[1], t: a.deg.toFixed(1) + '°' }); }
      else if (mode === 'area' && P.length >= 3) { const r = Me.polygonArea3D(P); labels.push({ p: Me.centroid(P), t: Me.fmtArea(r.area) }); }
      else if (mode === 'diameter' && this._measResult && !this._measResult.error && this._measDiam) { const D = this._measDiam; labels.push({ p: D.center, t: 'Ø ' + Me.fmtLen(this._measResult.diameter) }); }
      else if (mode === 'plane' && this._measResult && !this._measResult.error) { const R = this._measResult; labels.push({ p: (this._measPlane ? this._measPlane.ext.center3 : R.seed), t: Me.fmtLen(R.length) + ' × ' + Me.fmtLen(R.width) + '  · ' + R.kind }); }
      else if (mode === 'deviation' && this._measResult && this._measResult.signed !== undefined && P.length === 3) { const R = this._measResult; labels.push({ p: [(P[1][0] + P[2][0]) / 2, (P[1][1] + P[2][1]) / 2, (P[1][2] + P[2][2]) / 2], t: (R.sign >= 0 ? '+' : '−') + Me.fmtLen(R.distance) + ' (' + (R.sign >= 0 ? 'к камере' : 'от камеры') + ')' }); }
      else if (mode === 'corner' && this._measResult && !this._measResult.error) {
        const R = this._measResult;
        if (R.angleDeg != null && this._measCornerLine) { const lp = this._measCornerPt || this._measCornerLine.point; labels.push({ p: lp, t: '∠ ' + R.angleDeg.toFixed(1) + '°' }); }
        if (R.corner) labels.push({ p: R.corner, t: 'Угол  X ' + R.corner[0].toFixed(3) + '  Y ' + R.corner[1].toFixed(3) + '  Z ' + R.corner[2].toFixed(3) });
      }
      this._measLabels = labels;
      this._renderMeasLabels();
    }
    _renderMeasLabels() {
      const d = this._mlayer; if (!d) { if (this._measLabels && this._measLabels.length) this._measLayerEl(); else return; }
      const layer = this._mlayer; if (!layer) return;
      const labels = this._measLabels || [];
      layer.style.display = (this.measuring && labels.length) ? 'block' : 'none';
      while (layer.childNodes.length > labels.length) layer.removeChild(layer.lastChild);
      while (layer.childNodes.length < labels.length) { const s = document.createElement('div'); s.style.cssText = 'position:absolute;transform:translate(-50%,-140%);white-space:nowrap;font:600 12px/1.2 system-ui,Segoe UI,sans-serif;color:#fff;background:rgba(20,40,90,.86);border:1px solid rgba(120,170,255,.7);border-radius:6px;padding:2px 7px;box-shadow:0 2px 6px rgba(0,0,0,.35);'; layer.appendChild(s); }
      const M = this._lastVP; if (!M) return;
      const w = this.canvas.clientWidth || this.canvas.width, h = this.canvas.clientHeight || this.canvas.height;
      const ox = this.canvas.offsetLeft || 0, oy = this.canvas.offsetTop || 0;
      for (let i = 0; i < labels.length; i++) {
        const el = layer.childNodes[i], p = labels[i].p;
        const cw = M[3] * p[0] + M[7] * p[1] + M[11] * p[2] + M[15];
        if (cw <= 0) { el.style.display = 'none'; continue; }
        const nx = (M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12]) / cw;
        const ny = (M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13]) / cw;
        el.style.display = ''; el.textContent = labels[i].t;
        el.style.left = (ox + (nx * 0.5 + 0.5) * w) + 'px';
        el.style.top = (oy + (1 - (ny * 0.5 + 0.5)) * h) + 'px';
      }
    }

    // ---------- standard views (ViewCube) + walk mode ----------
    setStandardView(name) {
      const PV = { front: { yaw: 0, pitch: -0.02 }, back: { yaw: Math.PI, pitch: -0.02 }, right: { yaw: Math.PI / 2, pitch: -0.02 }, left: { yaw: -Math.PI / 2, pitch: -0.02 }, top: { yaw: 0, pitch: 1.45 }, bottom: { yaw: 0, pitch: -1.45 }, iso: { yaw: -0.7, pitch: -0.5 } };
      const v = PV[name] || PV.iso; const c = this.bbox;
      const t = [(c.mn[0] + c.mx[0]) / 2, (c.mn[1] + c.mx[1]) / 2, (c.mn[2] + c.mx[2]) / 2];
      const size = Math.max(c.mx[0] - c.mn[0], c.mx[1] - c.mn[1], c.mx[2] - c.mn[2]) || 8;
      if (this.walk) this.setWalk(false);
      this._tweenTo({ yaw: v.yaw, pitch: v.pitch, dist: size * 1.7, target: t });
    }
    zoomBy(f) { this._stopTween(); this.dist = Math.max(1e-4, Math.min(6000, this.dist * f)); this.render(); }
    _robustFloorY() {
      const c = this.bbox, ys = this._yQuantiles();
      if (!ys || !ys.length) return c ? c.mn[1] : 0;
      return ys[Math.floor(ys.length * 0.05)];   // 5-й перцентиль высоты ~ пол сцены без выбросов-точек под моделью
    }
    setWalk(on) {
      this.walk = !!on;
      if (on) {
        if (this.tour) this.setTour(false);
        this.setPhoto(true);
        this._preWalk = { yaw: this.yaw, pitch: this.pitch, dist: this.dist, target: this.target.slice() };
        const c = this.bbox; const cx = (c.mn[0] + c.mx[0]) / 2, cz = (c.mn[2] + c.mx[2]) / 2;
        const h = (c.mx[1] - c.mn[1]) || 3;
        const eyeY = this._robustFloorY() + Math.max(1.2, Math.min(1.7, h * 0.1));   // высота глаз ОТНОСИТЕЛЬНО пола сцены (в её координатах), а не абсолютные 1.6 — иначе камера уходила под модель
        this.target = [cx, eyeY, cz]; this.dist = 0.35; this.pitch = -0.02;
        this._walkKeys = {}; this._walkRAF = false;
        if (!this._walkBound) {
          this._walkBound = true;
          const CODES = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', KeyQ: 'q', KeyE: 'e', ArrowUp: 'w', ArrowDown: 's', ArrowLeft: 'a', ArrowRight: 'd', Space: 'e' };   // по e.code — работает при любой раскладке (кириллица/латиница)
          this._onKeyDown = e => { if (!this.walk) return; this._run = e.shiftKey; const c2 = CODES[e.code]; if (!c2) return; this._walkKeys[c2] = true; e.preventDefault(); this._walkStart(); };
          this._onKeyUp = e => { this._run = e.shiftKey; const c2 = CODES[e.code]; if (c2 && this._walkKeys) this._walkKeys[c2] = false; };
          window.addEventListener('keydown', this._onKeyDown); window.addEventListener('keyup', this._onKeyUp);
        }
        this.render();
      } else {
        this.setPhoto(false);
        this._walkKeys = {}; this._walkRAF = false;
        if (this._preWalk) { const p = this._preWalk; this._preWalk = null; this._tweenTo({ yaw: p.yaw, pitch: p.pitch, dist: Math.max(p.dist, 4), target: p.target }); }
      }
    }
    // ---------- Режим «Экскурсия» (RealView): станции сканера ----------
    setStations(list) { this.stations = (list || []).slice(); this._buildStationMarkers(); this.render(); this._fireStations(); return this.stations; }
    getStations() { return (this.stations || []).slice(); }
    _fireStations() { if (this.onStations) try { this.onStations(this.getStations()); } catch (_) {} }
    // Item 3 (patch 26): ручная расстановка станций — режим 'add'|'del'|null
    setStationEdit(mode) { this._stationEdit = (mode === 'add' || mode === 'del') ? mode : null; if (this.canvas) this.canvas.style.cursor = this._stationEdit ? 'crosshair' : ''; return this._stationEdit; }
    addStationAt(point, name) {
      if (!point) return null;
      if (!this.stations) this.stations = [];
      let n = 1; const ids = new Set(this.stations.map(s => s.id));
      while (ids.has('m' + n)) n++;
      const id = 'm' + n;
      const st = (typeof window !== 'undefined' && window.RealView)
        ? window.RealView.makeStation([point[0], point[1], point[2]], 'Станция ' + id, id)
        : { id: id, name: name || id, pos: [point[0], point[1], point[2]], yaw: 0, panoUrl: null };
      this.stations.push(st); this._buildStationMarkers(); this.render(); this._fireStations();
      return st;
    }
    removeNearestStation(point) {
      if (!point || !this.stations || !this.stations.length) return null;
      const st = (typeof window !== 'undefined' && window.RealView) ? window.RealView.nearest(this.stations, point) : this.stations[0];
      if (!st) return null;
      this.stations = this.stations.filter(s => s.id !== st.id);
      this._buildStationMarkers(); this.render(); this._fireStations();
      return st;
    }
    _buildStationMarkers() {
      if (this._stationObjs) { this._delObjs(this._stationObjs); this._stationObjs = null; }
      if (!this.stations || !this.stations.length) return;
      const pos = new Float32Array(this.stations.length * 3);
      this.stations.forEach((s, i) => { pos[i * 3] = s.pos[0]; pos[i * 3 + 1] = s.pos[1]; pos[i * 3 + 2] = s.pos[2]; });
      const o = this._makeObj({ id: null, points: true, pos, col: null, pointSize: 18, color: hex2rgb('#ffcc33'), status: 'none' });
      o._spacing = 0; o._ptMax = 28; o._isStation = true;
      this._stationObjs = [o];
    }
    setTour(on) {
      this.tour = !!on;
      if (this.tour) {
        // v1091: авто-фото качество в туре (как в режиме ходьбы)
        this.setPhoto(true);
        if (!this.stations || !this.stations.length) { this.setStations((typeof window !== 'undefined' && window.RealView) ? window.RealView.suggestStations(this.bbox, {}) : []); }
        const from = this._eye();
        const s = (typeof window !== 'undefined' && window.RealView) ? (window.RealView.nearest(this.stations, from) || this.stations[0]) : this.stations[0];
        if (s) this._enterStation(s);
      } else {
        this.setPhoto(false);
        if (this._preTour) { const p = this._preTour; this._preTour = null; this._tweenTo({ yaw: p.yaw, pitch: p.pitch, dist: Math.max(p.dist, 4), target: p.target }); }
      }
      this.render();
    }
    _enterStation(station) {
      if (!station) return;
      if (!this._preTour) this._preTour = { yaw: this.yaw, pitch: this.pitch, dist: this.dist, target: this.target.slice() };
      this.currentStation = station.id;
      this._tweenTo({ yaw: this.yaw, pitch: 0.0, dist: 0.6, target: station.pos.slice() }, 500);
      if (this.onStation) this.onStation(station);
    }
    gotoStation(id) { const s = (this.stations || []).find(x => x.id === id); if (s) this._enterStation(s); }
    tourNext() {
      if (!this.tour || !this.stations || !this.stations.length || typeof window === 'undefined' || !window.RealView) return;
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      const dir = [-sy, 0, -cy];
      const cand = this.stations.filter(s => s.id !== this.currentStation);
      const s = window.RealView.pickTeleport(cand, this.target.slice(), dir, {});
      if (s) this.gotoStation(s.id);
    }
    _walkStart() { if (this._walkRAF) return; this._walkRAF = true; this._walkTick(); }
    _walkTick() {
      if (!this.walk || !this._walkKeys) { this._walkRAF = false; return; }
      const k = this._walkKeys; const bc = this.bbox;
      const dg = Math.sqrt(Math.pow(bc.mx[0] - bc.mn[0], 2) + Math.pow(bc.mx[1] - bc.mn[1], 2) + Math.pow(bc.mx[2] - bc.mn[2], 2)) || 8;
      let spd = Math.min(0.45, Math.max(0.02, dg * 0.0011)); if (this._run) spd *= 3.5; const vspd = spd * 1.7;   // скорость под размер сцены, Shift — бег
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
      let fwd = 0, str = 0, up = 0;
      if (k.w) fwd += 1; if (k.s) fwd -= 1; if (k.d) str += 1; if (k.a) str -= 1; if (k.e) up += 1; if (k.q) up -= 1;
      this.target[0] += (-sy * fwd + cy * str) * spd;
      this.target[2] += (-cy * fwd - sy * str) * spd;
      this.target[1] += up * vspd;
      this.render();
      if (k.w || k.a || k.s || k.d || k.q || k.e) requestAnimationFrame(() => this._walkTick()); else this._walkRAF = false;
    }

    // ---------- camera + render ----------
    // Зум колесом (r18): к точке под курсором и без «стены». Пока камера далеко, сцена масштабируется вокруг точки под курсором
    // (она остаётся на месте экрана). Когда расстояние до точки вращения доходит до нескольких шагов облака, камера дальше
    // не «подползает», а летит вперёд вместе с точкой вращения — приближаться можно бесконечно, сквозь облако.
    _zoomMinDist() {
      const b0 = this.base && this.base[0]; const sp = (b0 && b0._spacing > 0) ? b0._spacing : 0;
      const c = this.bbox; const dg = c ? Math.sqrt(Math.pow(c.mx[0] - c.mn[0], 2) + Math.pow(c.mx[1] - c.mn[1], 2) + Math.pow(c.mx[2] - c.mn[2], 2)) || 8 : 8;
      return Math.max(1e-3, Math.min(sp > 0 ? sp * 25 : dg * 2e-4, 0.25));
    }
    _wheelZoom(e) {
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : (e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY);
      const k = Math.pow(1.1, Math.max(-6, Math.min(6, dy / 100)));   // одно деление колеса = ±10 %, тачпад — плавно
      if (!isFinite(k) || k === 1) return;
      const c = this.bbox; const dg = c ? Math.sqrt(Math.pow(c.mx[0] - c.mn[0], 2) + Math.pow(c.mx[1] - c.mn[1], 2) + Math.pow(c.mx[2] - c.mn[2], 2)) || 8 : 8;
      const maxD = Math.max(6000, dg * 6), minD = this._zoomMinDist();
      let ray = null; try { if (e.clientX != null && this._zoomToCursor !== false) ray = this._ray(e.clientX, e.clientY); } catch (_) { ray = null; }
      const eye = this._eye(), t = this.target;
      const fwd = norm(sub(t, eye));
      const dir = (ray && ray.d && isFinite(ray.d[0])) ? ray.d : fwd;
      const cosA = Math.max(0.2, dot(dir, fwd));
      if (k < 1 && this.dist * k < minD) {
        // пролёт вперёд: шаг постоянный относительно minD, точка вращения едет вместе с камерой
        const step = Math.max(this.dist, minD) * (1 - k);
        t[0] += dir[0] * step; t[1] += dir[1] * step; t[2] += dir[2] * step;
        this.dist = Math.max(this.dist, minD);
        return;
      }
      const nd = Math.max(minD, Math.min(maxD, this.dist * k)); const kk = nd / this.dist;
      // точка под курсором на глубине точки вращения: масштабирование вокруг неё оставляет её под курсором
      const depth = this.dist / cosA; const P = [eye[0] + dir[0] * depth, eye[1] + dir[1] * depth, eye[2] + dir[2] * depth];
      t[0] = P[0] + (t[0] - P[0]) * kk; t[1] = P[1] + (t[1] - P[1]) * kk; t[2] = P[2] + (t[2] - P[2]) * kk;
      this.dist = nd;
    }
    _eye() { const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch), cy = Math.cos(this.yaw), sy = Math.sin(this.yaw); return [this.target[0] + this.dist * cp * sy, this.target[1] + this.dist * sp, this.target[2] + this.dist * cp * cy]; }
    _vp() {
      const asp = this.canvas.width / Math.max(1, this.canvas.height);
      const c = this.bbox; const dg = Math.sqrt(Math.pow(c.mx[0] - c.mn[0], 2) + Math.pow(c.mx[1] - c.mn[1], 2) + Math.pow(c.mx[2] - c.mn[2], 2)) || 8;
      const near = Math.max(1e-5, Math.min(dg * 0.0006, this.dist * 0.05)), far = Math.max(2000, dg * 4);   // динамические плоскости: точность глубины и отсутствие клиппинга
      let proj;
      if (this._ortho) { const h = Math.max(1e-3, this.dist * Math.tan(this._fov / 2)); const w = h * asp; const R = Math.max(2000, dg * 4); proj = ortho(-w, w, -h, h, -R, R); }
      else { proj = persp(this._fov, asp, near, far); }
      const view = look(this._eye(), this.target, [0, 1, 0]); return mul(proj, view);
    }

    // Мировая точка -> экранные координаты (для SVG-оверлея черчения). null если за камерой.
    worldToScreen(p) {
      const M = this._lastVP || this._vp();
      const c = tvec(M, [p[0], p[1], p[2], 1]);
      const w = c[3];
      if (!(w > 1e-8)) return null;
      const ndcx = c[0] / w, ndcy = c[1] / w, ndcz = c[2] / w;
      const rect = this.canvas.getBoundingClientRect();
      return { x: rect.left + (ndcx + 1) / 2 * rect.width, y: rect.top + (1 - ndcy) / 2 * rect.height, z: ndcz };
    }

    // ---------- Качество облака: цвет / яркость / размер точки / EDL ----------
    _notifyCloudChanged() {
      if (this._cloudEventPending || typeof window==='undefined') return;
      this._cloudEventPending=true;queueMicrotask(()=>{this._cloudEventPending=false;window.dispatchEvent(new Event('bim-cloud-change'));});
    }
    // r190: отдельно «RGB-атрибут есть» (hasRGB) и «реальный цвет» (hasColor). Серый лидар пишет R=G=B — атрибут есть, цвета нет.
    _sampleCloudColor(o) {
      try {
        const col = o && o.col; if (!col || col.length < 300) return null;
        const total = Math.floor(col.length / 3); if (total < 100) return null;
        const step = Math.max(1, Math.floor(total / 50000)); let seen = 0, colored = 0;
        for (let i = 0; i < total && seen < 50000; i += step) {
          const r = col[i*3], g = col[i*3+1], b = col[i*3+2];
          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
          const mx = Math.max(r,g,b), mn = Math.min(r,g,b);
          const diff = Math.abs(r-g) + Math.abs(g-b); const sat = mx > 0.02 ? (mx-mn)/mx : 0;
          if (diff > 0.08 || sat > 0.15) colored++;
          seen++;
        }
        return seen >= 200 ? (colored / seen >= 0.02) : null;
      } catch (e) { return null; }
    }
    getCloudInfo() {
      const r=this._cloudRecord;if(!r || !(this.base.some(o=>o.points)||this._octActive))return null;
      const streamed = !!this._octActive && this._octIndex;
      const ptsMain = (this.base || []).find(o => o && o.points) || null;
      const hasRGBrec = r.hasRGB !== undefined ? !!r.hasRGB : (r.hasColor !== undefined ? !!r.hasColor : true);
      let hasColorReal;
      if (!hasRGBrec) hasColorReal = false;
      else if (r.hasColor === false) hasColorReal = false;   // парсер уже сказал: серый RGB-атрибут
      else {
        // r190: атрибут есть, но реальный цвет проверяем по фактическим цветам облака (50k).
        // st.col у серых без RGB заполнен elevation-рампой — поэтому hasRGB=false отсекаем выше.
        const sampled = this._sampleCloudColor(ptsMain);
        hasColorReal = sampled === null ? (r.hasColor !== undefined ? !!r.hasColor : true) : sampled;
      }
      // r177: счётчик «показано» — только основное облако (base[0]) и никогда больше sourceCount.
      // Раньше сумма по всем объектам base при повторной подгрузке/soft-переключении давала 845M при файле 589.9M.
      const ptsObjs = this.base.filter(o => o.points);
      const mainObj = (ptsObjs[0] === this.base[0] ? ptsObjs[0] : ptsObjs.find(o => o === this.base[0])) || ptsObjs[0] || null;
      let loadedCount = mainObj ? (Number(mainObj._gpuCount) || Number(mainObj.count) || 0) : 0;
      const srcCount = Number(r.sourceCount);
      if (Number.isSafeInteger(srcCount) && srcCount > 0) loadedCount = Math.min(loadedCount, srcCount);
      return Object.assign({},r,{
        hasIntensity: streamed ? this._octIndex.hasIntensity === true : !!r.hasIntensity,
        hasClassification: streamed ? this._octIndex.hasClassification === true : !!r.hasClassification,
        loadedCount: loadedCount, hasRGB: hasRGBrec, hasColor: hasColorReal,
        bounds:{mn:this.bbox.mn.slice(),mx:this.bbox.mx.slice()},
        visible:this.cloudVisible!==false,streaming:!!this._octActive,gpuThinned:!!(this.base&&this.base[0]&&this.base[0]._stream&&this.base[0]._stream.srcTotal>this.base[0]._stream.total),
        display:Object.assign({},this._cloudDisplay,{mode:this.getColorMode()}),
        availableColorModes:this.getAvailableColorModes()
      });
    }
    setCloudPointSize(value) {value=Number(value);if(!Number.isFinite(value))throw new RangeError('Некорректный размер точки');this._autoPointSize=false;this._cloudDisplay.pointSize=Math.max(1,Math.min(10,value));this._ptSizeMul=1;this._attenuate=false;this._denseFill=false;this.render();this._notifyCloudChanged();return this._cloudDisplay.pointSize;}
    setCloudOpacity(value) {value=Number(value);if(!Number.isFinite(value))throw new RangeError('Некорректная непрозрачность');this._cloudDisplay.opacity=Math.max(0,Math.min(1,value));if(this._cloudDisplay.opacity===0)this.clearSelection();this.render();this._notifyCloudChanged();return this._cloudDisplay.opacity;}
    setCloudHeightRange(min,max) {min=Number(min);max=Number(max);if(!Number.isFinite(min)||!Number.isFinite(max)||min>max)throw new RangeError('Начало диапазона должно быть не больше конца');this._cloudDisplay.min=min;this._cloudDisplay.max=max;if(this._heightFilter())this.clearSelection();this.render();this._notifyCloudChanged();return [min,max];}
    setCloudPalette(value) {this._cloudDisplay.palette=({rainbow:0,gray:1,warm:2})[value]??0;this.render();this._notifyCloudChanged();}
    setCloudHideOutside(on) {this._cloudDisplay.hideOutside=!!on;this.clearSelection();this.render();this._notifyCloudChanged();}
    _heightFilter() {return !!(this._cloudRecord&&this._ptElev&&this._cloudDisplay&&this._cloudDisplay.hideOutside);}
    _clipActive() {return !!(this.section&&this.section.on)||this._heightFilter();}
    getAvailableColorModes() {
      let hasIntensity = false, hasClassification = false;
      if (this._octActive && this._octIndex) {
        hasIntensity = this._octIndex.hasIntensity === true;
        hasClassification = this._octIndex.hasClassification === true;
      } else {
        const cloud = this._cloudRecord || {};
        hasIntensity = !!(this._intensityValues || cloud.hasIntensity);
        hasClassification = !!(this._classificationLabels || cloud.hasClassification);
        // The legacy in-memory coarse LOD cells only retain XYZ/RGB.
        if (this.base && this.base.some(o => o && o.points && o._lod)) {
          hasIntensity = false;
          hasClassification = false;
        }
      }
      const modes = ['rgb', 'elev'];
      if (hasIntensity) modes.push('intensity');
      if (hasClassification) modes.push('classification');
      return modes;
    }
    getColorMode() { return this._cloudColorMode || (this._ptElev ? 'elev' : 'rgb'); }
    setColorMode(mode) {
      if (mode === true) mode = 'elev';
      else if (mode === false || mode == null) mode = 'rgb';
      if (!['rgb', 'elev', 'intensity', 'classification'].includes(mode)) {
        throw new RangeError('Неизвестный режим окраски облака');
      }
      if (!this.getAvailableColorModes().includes(mode)) {
        throw new RangeError(mode === 'intensity'
          ? 'В текущем облаке нет intensity в выбранном режиме'
          : mode === 'classification'
            ? 'В текущем облаке нет classification в выбранном режиме'
            : 'Режим окраски недоступен');
      }
      this._cloudColorMode = mode;
      this._ptElev = mode === 'elev';
      this.render(); this._notifyCloudChanged();
      return mode;
    }
    setBrightness(v) { v = +v; if (!isFinite(v)) v = 1; this._ptBright = Math.max(0.2, Math.min(3, v)); this.render(); return this._ptBright; }
    // Фотореалистичная цветокоррекция облака (тонмаппинг). partial: true/false для вкл/выкл или объект с полями.
    setGrade(partial) {
      if (!this._grade) this._grade = { on: false, exposure: 1.06, contrast: 1.14, saturation: 1.22, gamma: 1.02, tone: 0.85 };
      if (partial === false) this._grade.on = false;
      else if (partial === true) this._grade.on = true;
      else if (partial && typeof partial === 'object') { for (const k in partial) { if (k === 'on') this._grade.on = !!partial[k]; else { const v = +partial[k]; if (isFinite(v)) this._grade[k] = v; } } }
      this.render(); return Object.assign({}, this._grade);
    }
    getGrade() { return Object.assign({}, this._grade || {}); }
    setPointSizeScale(m) {
      m = +m; if (!isFinite(m)) m = 1;
      this._ptSizeMul = Math.max(0.3, Math.min(4, m));
      if (this._autoPointSize) { this.render(); this._notifyCloudChanged(); return this._ptSizeMul; }  // r145: в авто-режиме слайдер — множитель адаптивной базы
      this._cloudDisplay.pointSize = Math.max(1, Math.min(10, (this.base[0]?.pointSize || 2.2) * this._ptSizeMul));
      this.render(); this._notifyCloudChanged(); return this._ptSizeMul;
    }
    // r145: адаптивный (перспективный) размер точки, как в Lixel. Слайдер размера остаётся (множитель базы).
    setAutoPointSize(on) { this._autoPointSize = on !== false; if (this._autoPointSize) { this._cloudDisplay.pointSize = null; this._attenuate = true; this._denseFill = false; } this.render(); this._notifyCloudChanged(); return this._autoPointSize; }
    autoPointSizeOn() { return !!this._autoPointSize; }
    setMaxPointPx(px) { const v = +px; if (isFinite(v)) this._ptMaxCap = Math.max(1.5, Math.min(5.0, v)); this.render(); return this._ptMaxCap; }
    setMotionPointCap(n) { const v = +n; this._motionPointCap = isFinite(v) && v > 0 ? Math.max(1000000, Math.min(600000000, v)) : 0; this.render(); return this._motionPointCap; }
    setPointBasePx(px) { const v = +px; if (isFinite(v)) this._autoPointBasePx = Math.max(1.0, Math.min(4.0, v)); this.render(); return this._autoPointBasePx; }
    // r172: качество рендера auto/high/fast — не режем точки в 3D ниже 60–70 % и разрешение ниже 85 %.
    setQualityMode(mode) {
      mode = (mode === 'high' || mode === 'fast') ? mode : 'auto';
      this._qualityMode = mode;
      if (mode === 'high') { this._interBudget = 2000000000; this._octMovePct = 100; this._dynScaleMoving = 1; this._dynRes = false; this._motionSizeScale = 1; this._autoPointBasePx = 2.4; }
      else if (mode === 'fast') { this._interBudget = 96000000; this._octMovePct = 60; this._dynScaleMoving = 0.85; this._dynRes = true; this._motionSizeScale = 0.85; this._autoPointBasePx = 2.2; }
      else { this._interBudget = 128000000; this._octMovePct = 60; this._dynScaleMoving = 0.85; this._dynRes = true; this._motionSizeScale = 0.9; this._autoPointBasePx = 2.3; }
      // r175: «Высокое» принудительно включает мягкие сплаты и для больших облаков (FPS проверен: 129 на 300M);
      // «Авто»/«Быстрое» — hard для >150M (плюс fallback сохраняется).
      // r176: «Авто» и «Высокое» — мягкие сплаты для всех размеров; fallback на hard остаётся. «Быстрое» — hard.
      if (mode === 'high') { this._softForce = true; this._softSplats = true; this._softSplatsFail = false; }
      else { this._softForce = false; this._softSplats = false; }
      if (!this._interacting) { this._renderScale = 1; }
      // r173: бюджет отрисовки по режиму: «Высокое» — без потолка, «Авто» — 300M (детализация ≥ Lixel), «Быстрое» — 80M.
      try {
        const fastCap = 80000000, autoCap = (typeof window !== 'undefined' && window.APP_CONFIG && Number(window.APP_CONFIG.LOD_DRAW_BUDGET)) || 300000000;
        this.setLodBudget(mode === 'fast' ? fastCap : (mode === 'high' ? 2000000000 : autoCap));
      } catch (e) {}
      try { this._resize(); } catch (e) { }
      this.render(); this._notifyCloudChanged();
      return this._qualityMode;
    }
    qualityMode() { return this._qualityMode || 'auto'; }
    setRenderScale(s) { s = +s; if (!isFinite(s)) s = 1; this._renderScale = Math.max(0.85, Math.min(1, s)); this._resize(); this.render(); return this._renderScale; }
    getRenderScale() { return this._renderScale || 1; }
    // r221: SSAA: 1 — обычный рендер в разрешении окна; 2 — рендер в 2× по каждой оси с 
    // композитом на экран (точки и радиус EDL масштабируются автоматически).
    setSSAA(n) { this._ssaa = (+n === 2) ? 2 : 1; try { this._resize(); } catch (e) {} this.render(); return this._ssaa; }
    getSSAA() { return this._ssaa || 1; }
    // r145: «Как в Lixel» — яркость/насыщенность под эталон (brightness ×1.36, saturation ×1.29), резкость не размывается.
    setLixelLook(on) {
      if (on === false) { this.setBrightness(1); this.setGrade(false); return false; }
      this.setBrightness(1.36);
      this.setGrade({ on: true, exposure: 1.0, contrast: 1.0, saturation: 1.29, gamma: 1.0, tone: 0 });
      return true;
    }
    setEDL(on) { this._edl = !!on; if (this._edl && !this._edlReady) this._edlInit(); this.render(); return this._edl && !!this._edlReady; }
    // Постоянный размер точки на экране (как в CloudCompare) ↔ растёт при приближении
    // r199: при выключении аттенюации НЕ фиксируем точку в 1 px (это отменяло autoBase 3.4/soft и давало
    // «крошку»): возвращаем null — авто-размер профиля считается по autoBase. Ручной слайдер задаётся
    // отдельно через setCloudPointSize(v) и остаётся фиксированным.
    setAttenuate(on) { this._attenuate = !!on; this._cloudDisplay.pointSize = null; this._notifyCloudChanged(); this.render(); return this._attenuate; }
    attenuateOn() { return !!this._attenuate; }
    setDenseFill(on) { this._denseFill = !!on; if (on) this._attenuate = true;this._cloudDisplay.pointSize=on?null:1;this._notifyCloudChanged(); this.render(); return this._denseFill; }
    denseFillOn() { return !!this._denseFill; }
    setFrame(on) { this._frameBox = !!on; this.render(); return this._frameBox; }
    frameOn() { return !!this._frameBox; }
    // Фото-режим: крупные круглые сплэты + EDL → чёткая картинка при экскурсии.
    setPhoto(on) {
      on = !!on;
      if (on === this._photo) return this._photo;
      if (on) {
        this._photoSaved = { pointSize:this._cloudDisplay.pointSize, edl: this._edl, sizeMul: this._ptSizeMul, edlStrength: this._edlStrength, round: this._roundPoints };
        this._photo = true;this._cloudDisplay.pointSize=null;this._notifyCloudChanged();
        this._ptSizeMul = Math.max(this._ptSizeMul || 1, 2.4);
        this._edlStrength = 1.4;
        if (!this._edlReady) this._edlInit();
        if (this._edlReady) this._edl = true;
        this._roundPoints = true;
      } else {
        this._photo = false;
        if (this._photoSaved) { this._ptSizeMul = this._photoSaved.sizeMul; this._edl = this._photoSaved.edl; this._edlStrength = this._photoSaved.edlStrength; this._roundPoints = !!this._photoSaved.round; this._cloudDisplay.pointSize=this._photoSaved.pointSize; this._photoSaved = null; }
      }
      this.render();
      return this._photo;
    }
    photoOn() { return !!this._photo; }
    // Бюджет видимых точек LOD (без перечтения меняет только верхний потолок уже построенной структуры; полностью — при следующей загрузке/перечтении)
    setLodBudget(n) {
      n = n | 0;
      if (n >= 1000000) {
        this._lodBudget = n;
        const indexedPoints = Number(this._octIndex && this._octIndex.pointCount);
        this._octBudget = this._octActive && Number.isFinite(indexedPoints) && indexedPoints > 0
          ? Math.min(indexedPoints, n)
          : n;
        const bo = this.base && this.base[0]; if (bo) bo._lodBudget = n;
      }
      this.render();
      return this._lodBudget;
    }
    // Профиль «Максимум памяти/качество» (max) vs «Сбалансированный» (balanced): управляет детализацией при движении камеры.
    setPerfProfile(mode) { this._perfProfile = (mode === 'max') ? 'max' : 'balanced'; this._interBudget = (this._perfProfile === 'max') ? 2000000000 : 128000000; this.render(); return this._perfProfile; }
    setDensityBoost(v) { this._densityBoost = Math.max(0.5, Math.min(4, +v || 1.8)); this.render(); return this._densityBoost; }
    perfProfile() { return this._perfProfile || 'balanced'; }
    setMaxQuality(on) {
      if (on) {
        if (!this._maxQSaved) this._maxQSaved = { sizeMul: this._ptSizeMul, edl: this._edl, round: this._roundPoints, atten: this._attenuate };
        // «Максимум» = резкость как в CloudCompare: КВАДРАТНЫЕ точки (без размытых кружков),
        // перспективный размер (сплошная поверхность вблизи) и EDL для объёма/краёв.
        this._roundPoints = false;
        this._attenuate = true;
        this._ptSizeMul = Math.max(this._ptSizeMul || 1, 1.15);
        try { if (!this._edlReady) this._edlInit(); if (this._edlReady) this._edl = true; } catch (e) {}
      } else if (this._maxQSaved) {
        this._ptSizeMul = this._maxQSaved.sizeMul; this._edl = this._maxQSaved.edl; this._roundPoints = !!this._maxQSaved.round; this._attenuate = !!this._maxQSaved.atten; this._maxQSaved = null;
      }
      if (this.onQualityChange) { try { this.onQualityChange(); } catch (e) {} }
      this.render();
      return !!on;
    }
    edlReady() { return !!this._edlReady; }
    _edlInit() {
      const gl = this.gl;
      try {
        const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('EDL shader: ' + gl.getShaderInfoLog(s)); return s; };
        const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, EDL_VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, EDL_FS)); gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('EDL link: ' + gl.getProgramInfoLog(p));
        this._edlProg = p; this._edlU = {};
        for (const k of ['uCol', 'uDep', 'uTexel', 'uNear', 'uFar', 'uStrength', 'uRadius', 'uSmooth', 'uSmoothY', 'uEdlTol', 'uMedianR', 'uHoleFill', 'uHoleStep', 'uSharpen']) this._edlU[k] = gl.getUniformLocation(p, k);
        const aP = gl.getAttribLocation(p, 'aP');
        this._edlVao = gl.createVertexArray(); gl.bindVertexArray(this._edlVao);
        const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(aP); gl.vertexAttribPointer(aP, 2, gl.FLOAT, false, 0, 0); gl.bindVertexArray(null);
        this._edlColTex = gl.createTexture(); this._edlDepTex = gl.createTexture(); this._edlFbo = gl.createFramebuffer();
        // r202: второй цветовой буфер для двухпроходного chroma-denoise (K дважды ≈ −55 % шума).
        this._fxTex2 = gl.createTexture(); this._fxFbo2 = gl.createFramebuffer();
        this._edlW = 0; this._edlH = 0; this._edlResize();
        gl.bindFramebuffer(gl.FRAMEBUFFER, this._edlFbo);
        const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!ok) throw new Error('EDL framebuffer incomplete');
        this._edlReady = true;
      } catch (e) { console.warn('EDL init failed → обычный рендер', e); this._edlReady = false; }
    }
    _edlResize() {
      const gl = this.gl; const w = this.canvas.width || 800, h = this.canvas.height || 600;
      gl.bindTexture(gl.TEXTURE_2D, this._edlColTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, this._edlDepTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._edlFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._edlColTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this._edlDepTex, 0);
      // r202: цветовой буфер второго прохода
      gl.bindTexture(gl.TEXTURE_2D, this._fxTex2);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._fxFbo2);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._fxTex2, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._edlW = w; this._edlH = h;
    }
    _edlComposite() { this._fxComposite(this._edlColTex, this._edlDepTex, true, true); }
    // r202: общий композит. colorTex/depthTex — источники; doLuma — применять luma-медиану;
    // doEdl — применять EDL. Двухпроходный режим: pass1 только chroma, pass2 chroma+luma(+EDL).
    _fxComposite(colorTex, depthTex, doLuma, doEdl) {
      const gl = this.gl; const c = this.bbox;
      const dg = Math.sqrt(Math.pow(c.mx[0] - c.mn[0], 2) + Math.pow(c.mx[1] - c.mn[1], 2) + Math.pow(c.mx[2] - c.mn[2], 2)) || 8;
      const near = Math.max(1e-5, Math.min(dg * 0.0006, this.dist * 0.05)), far = Math.max(2000, dg * 4);
      gl.useProgram(this._edlProg); gl.disable(gl.DEPTH_TEST); gl.bindVertexArray(this._edlVao);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, colorTex); gl.uniform1i(this._edlU.uCol, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, depthTex); gl.uniform1i(this._edlU.uDep, 1);
      gl.uniform2f(this._edlU.uTexel, 1 / (this._edlW || 1), 1 / (this._edlH || 1));
      gl.uniform1f(this._edlU.uNear, near); gl.uniform1f(this._edlU.uFar, far);
      gl.uniform1f(this._edlU.uStrength, (doEdl && this._edl) ? (this._edlStrength || 1.0) : 0);
      gl.uniform1f(this._edlU.uRadius, (this._edlRadius || 1.4) * (this._ssaa || 1));
      gl.uniform1f(this._edlU.uEdlTol, this._edlTol || 0.04);
      const _smK = (this._photoSmoothK != null) ? this._photoSmoothK : 0.55;
      const _smY = (doLuma && this._photoSmooth && this._photoSmoothYK != null) ? this._photoSmoothYK : 0;
      gl.uniform1f(this._edlU.uSmooth, this._photoSmooth ? _smK : 0);
      gl.uniform1f(this._edlU.uSmoothY, _smY);
      gl.uniform1f(this._edlU.uMedianR, (this._photoMedianR != null && this._photoMedianR > 1.5) ? 2.0 : 1.0);
    gl.uniform1f(this._edlU.uHoleFill, this._photoHoleFill ? 1.0 : 0.0);
      // r227: шаг заполнения дыр масштабируется под текущий размер точки — на крупном плане
      // (точки 3-10 px) закрываются чёрные «проколы»/зазоры на поверхности, на общем виде — как раньше.
      const holePt = Math.max(2, Math.min(4, Math.round((this._lastCloudPtPx || 1) * 1.2) + 1));
      gl.uniform1f(this._edlU.uHoleStep, (this._ssaa || 1) * holePt);
      gl.uniform1f(this._edlU.uSharpen, (this._photoSharpen != null ? this._photoSharpen : 0));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null); gl.enable(gl.DEPTH_TEST); gl.useProgram(this.prog); gl.activeTexture(gl.TEXTURE0);
    }

    // Постоянные кадра: программа, яркость/цвет/срез, матрица. Общие для обычного кадра и для кэшированной сцены.
    _setFrameUniforms(vp) {
      const gl = this.gl;
      gl.useProgram(this.prog);
      gl.uniform1f(this.u.uBright, this._ptBright || 1); gl.uniform1f(this.u.uElevMode, 0); gl.uniform1f(this.u.uAttrMode, 0);
      { const G = this._grade || {}; gl.uniform1f(this.u.uGrade, G.on ? 1 : 0); gl.uniform1f(this.u.uExposure, G.exposure != null ? G.exposure : 1); gl.uniform1f(this.u.uContrast, G.contrast != null ? G.contrast : 1); gl.uniform1f(this.u.uSaturation, G.saturation != null ? G.saturation : 1); gl.uniform1f(this.u.uGamma, G.gamma != null ? G.gamma : 1); gl.uniform1f(this.u.uTone, G.tone != null ? G.tone : 0); }
      gl.uniform1f(this.u.uElevMin, this._cloudDisplay.min); gl.uniform1f(this.u.uElevMax, this._cloudDisplay.max); gl.uniform1f(this.u.uPalette,this._cloudDisplay.palette); gl.uniform1f(this.u.uCloudOpacity,this._cloudDisplay.opacity); gl.uniform1f(this.u.uCloudPass,0);
      gl.uniformMatrix4fv(this.u.uMVP, false, new Float32Array(vp));
      gl.uniform3fv(this.u.uLightDir, new Float32Array(norm([0.5, 0.9, 0.6])));
      const _cb = this._clipBounds();
      gl.uniform1f(this.u.uClipOn, (this._clipActive() && _cb) ? 1 : 0);
      if (_cb) { gl.uniform3f(this.u.uClipMin, _cb.mn[0], _cb.mn[1], _cb.mn[2]); gl.uniform3f(this.u.uClipMax, _cb.mx[0], _cb.mx[1], _cb.mx[2]); }
    }
    // ---------- Кэш статичной сцены (режим измерения, большое облако) ----------
    _sceneCacheUsable() {
      if (this._scBroken || !this.measuring || this._interacting || this._octActive || this.cloudVisible === false) return false;
      const bo = this.base && this.base[0];
      if (!bo || !bo.points || bo._lod || !bo._pb) return false;
      return bo.count >= (this.sceneCacheMinPoints != null ? this.sceneCacheMinPoints : 1e6);
    }
    _scInit() {
      if (this._scReady) return true;
      const gl = this.gl;
      const sh = (t, src) => { const x = gl.createShader(t); gl.shaderSource(x, src); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error('scene-cache shader: ' + gl.getShaderInfoLog(x)); return x; };
      const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, EDL_VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, SC_FS)); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('scene-cache link: ' + gl.getProgramInfoLog(p));
      this._scProg = p; this._scU = { uCol: gl.getUniformLocation(p, 'uCol'), uDep: gl.getUniformLocation(p, 'uDep') };
      const aP = gl.getAttribLocation(p, 'aP');
      this._scVao = gl.createVertexArray(); gl.bindVertexArray(this._scVao);
      const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(aP); gl.vertexAttribPointer(aP, 2, gl.FLOAT, false, 0, 0); gl.bindVertexArray(null);
      this._scColTex = gl.createTexture(); this._scDepTex = gl.createTexture(); this._scFbo = gl.createFramebuffer();
      this._scW = 0; this._scH = 0; this._scResize();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._scFbo);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!ok) throw new Error('scene-cache framebuffer incomplete');
      this._scReady = true; return true;
    }
    _scResize() {
      const gl = this.gl, w = this.canvas.width || 800, h = this.canvas.height || 600;
      gl.bindTexture(gl.TEXTURE_2D, this._scColTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, this._scDepTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._scFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._scColTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this._scDepTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._scW = w; this._scH = h; this._scRev = -1;
    }
    // Рисует список объектов в два прохода: тела (с обрезкой по срезу), затем линии (без обрезки) — как в обычном кадре
    _combineDrawList() {
      this._dlBuf = this._dlBuf || []; const out = this._dlBuf; out.length = 0;
      for (let i = 0; i < arguments.length; i++) { const a = arguments[i]; if (!a) continue; for (let j = 0; j < a.length; j++) out.push(a[j]); }
      return out;
    }
    _drawList(list) {
      const gl = this.gl;
      for (const o of list) {
        if (o.line || o.hidden || (o.points && this.cloudVisible === false)) continue;
        if (o._isPreview) { gl.disable(gl.DEPTH_TEST); gl.depthMask(false); }   // предпросмотр удаления рисуется поверх облака: красное видно целиком
        this._drawObj(o);
        if (o._isPreview) { gl.enable(gl.DEPTH_TEST); gl.depthMask(true); }
      }
      gl.uniform1f(this.u.uClipOn, 0);
      for (const o of list) { if (!o.line || o.hidden) continue; this._drawObj(o); }
    }
    _renderCached() {
      const gl = this.gl;
      this._scInit();
      if (this._scW !== this.canvas.width || this._scH !== this.canvas.height) this._scResize();
      const vp = this._vp(); this._lastVP = vp;
      const vkey = vp.join(','), st = this._scStat || (this._scStat = { full: 0, present: 0 });
      this._edlOnThisFrame = false;
      if (this._scRev !== this._sceneRev || this._scVp !== vkey) {   // статичная часть изменилась — рисуем её в кэш
        gl.bindFramebuffer(gl.FRAMEBUFFER, this._scFbo);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        this._setFrameUniforms(vp);
        this._drawList(this.base.concat(this.tour && this._stationObjs ? this._stationObjs : []).concat(this._selObj ? [this._selObj] : []).concat(this._prevObj ? [this._prevObj] : []));
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        this._scRev = this._sceneRev; this._scVp = vkey; st.full++;
      }
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this._scProg); gl.bindVertexArray(this._scVao);
      gl.depthFunc(gl.ALWAYS); gl.depthMask(true);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this._scColTex); gl.uniform1i(this._scU.uCol, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this._scDepTex); gl.uniform1i(this._scU.uDep, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null); gl.depthFunc(gl.LESS); gl.activeTexture(gl.TEXTURE0);
      st.present++;
      this._setFrameUniforms(vp);
      this._drawList(this._combineDrawList(this.overlay, this._hoverObj ? [this._hoverObj] : null, this._hoverLines ? [this._hoverLines] : null));
      if (this.measuring && this._measLabels && this._measLabels.length) this._renderMeasLabels();
    }
    // ревизия 8: адаптивное число точек при движении камеры. Раз в два кадра взаимодействия замеряем, сколько кадр занимает у видеокарты (gl.finish),
    // и подбираем число рисуемых точек (случайный префикс буфера) так, чтобы кадр укладывался в ~13 мс; пока видеокарта справляется — рисуем всё облако.
    // После остановки (≈160 мс) облако рисуется целиком. Профиль «Максимум» терпит 22 мс.
    _adaptInter(ms, drawn, total) {
      if (!(ms > 0) || !(drawn > 0)) return;
      // r172/r173: цель — 60 FPS в авто (16.5 мс), быстро — 80M/кадр, высокое — 16.5 мс без среза точек.
      const tgt = this._qualityMode === 'fast' ? 10
        : (this._qualityMode === 'high' ? 16.5
          : (this._perfProfile === 'max' ? 20 : 16.5));
      const ppms = drawn / Math.max(0.5, ms);
      this._ptsPerMs = this._ptsPerMs ? this._ptsPerMs * 0.6 + ppms * 0.4 : ppms;
      let want = this._ptsPerMs * tgt;
      if (ms < tgt * 0.7 && drawn >= (this._interPts || total)) want = Math.max(want, drawn * 1.25);   // запас есть — возвращаем точки
      // ревизия 13: срезаем только то, что видеокарта не успевает; но не меньше 2 % облака (и 1,5 млн) — картинка остаётся плотной
      this._interPts = Math.max(Math.min(total, 1500000), Math.min(total, Math.max(want, total * 0.02)));
      // r173: «Авто» адаптивно по FPS: при ≥60 FPS показываем максимум точек (до 100 %), при просадке — не ниже 60 %.
      if (this._qualityMode === 'auto' && this._interacting) {
        const fps = 1000 / Math.max(0.1, ms);
        const pct = Math.round(this._octMovePct || 65);
        if (fps >= 58 && pct < 100) this._octMovePct = Math.min(100, pct + 2);
        else if (fps < 45 && pct > 60) this._octMovePct = Math.max(60, pct - 2);
      }
      this._interMs = ms;
      // r174 fallback: если с мягкими сплатами стабильно медленно/контекст деградировал — hard-точки 3–4 px
      if ((this._qualityMode === 'auto' || this._softForce) && this._interacting) {
        if (ms > 34 && this._softSplats && !this._softSplatsFail) { if (++this._softPerfBad >= 6) { this._softSplats = false; this._softSplatsFail = true; } }
        else if (this._softPerfBad > 0) this._softPerfBad--;
      }
    }
    // ревизия 19: до первого замера кадра при движении рисуется не больше 12 млн точек (а не всё облако): первый же поворот огромного облака не «залипает»
    interactivePointBudget(total) { return this._interPts ? Math.min(total, Math.round(this._interPts)) : Math.min(total, 12000000); }
    _renderNow() {
      const gl = this.gl; if (!gl) return;
      // ревизия 13: скорость видеокарты замеряется и на первом полном кадре в покое — первое же движение мыши по огромному облаку не «подвисает»
      this._idleN = this._interacting ? (this._idleN | 0) : (this._idleN | 0) + 1;
      const idleProbe = !this._interacting && !this._ptsPerMs && !this._octActive && this._idleN >= 3;   // не первый кадр: он включает загрузку буфера и компиляцию шейдеров
      this._probeIdle = idleProbe;
      const probe = idleProbe || (!!this._interacting && ((this._probeN = (this._probeN | 0) + 1) & 1) === 0), probeT0 = probe ? performance.now() : 0;
      this._probeDrawn = 0; this._probeTotal = 0;
      try { this._renderNowInner(); } finally {
        if (probe && this._probeDrawn > (idleProbe ? 4000000 : 0)) { try { gl.finish(); this._adaptInter(performance.now() - probeT0, this._probeDrawn, this._probeTotal); } catch (e) { } }
      }
    }
    _renderNowInner() {
      const gl = this.gl; if (!gl) return;
      if (this._octAccUsable()) { try { this._renderOctAcc(); return; } catch (e) { console.warn('накопительный кадр отключён', e); this._octAccBroken = true; this._octAcc = null; gl.bindFramebuffer(gl.FRAMEBUFFER, null); } }
      const _fxOn = (this._edl || this._photoSmooth) && this._edlReady && !!(this.base[0] && this.base[0].points);
      if (!_fxOn && this._sceneCacheUsable()) { try { this._renderCached(); return; } catch (e) { console.warn('кэш сцены отключён', e); this._scBroken = true; gl.bindFramebuffer(gl.FRAMEBUFFER, null); } }
      if (_fxOn) { if (this._edlW !== this.canvas.width || this._edlH !== this.canvas.height) this._edlResize(); gl.bindFramebuffer(gl.FRAMEBUFFER, this._edlFbo); }
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const vp = this._vp(); this._lastVP = vp;
      this._setFrameUniforms(vp);
      this._edlOnThisFrame = _fxOn;
      const drawList = this.base.concat(this.overlay).concat(this.tour && this._stationObjs ? this._stationObjs : []).concat(this._selObj ? [this._selObj] : []).concat(this._prevObj ? [this._prevObj] : []).concat(this._hoverObj ? [this._hoverObj] : []).concat(this._hoverLines ? [this._hoverLines] : []);
      // solids first
      for (const o of drawList) { if (o.line || o.hidden || (o.points && this.cloudVisible === false)) continue; this._drawObj(o); }
      gl.uniform1f(this.u.uClipOn, 0);
      for (const o of drawList) { if (!o.line || o.hidden) continue; this._drawObj(o); }
      if (this._octActive && this.cloudVisible !== false) this._drawOctree();
      if (this._edlOnThisFrame) {
        const passes = (this._photoSmooth && (this._photoSmoothPasses | 0) >= 2 && this._fxFbo2) ? 2 : 1;
        if (passes === 2) {
          // r202: pass1 — chroma-only в промежуточный FBO; pass2 — chroma+luma(+EDL) на экран.
          gl.bindFramebuffer(gl.FRAMEBUFFER, this._fxFbo2);
          gl.viewport(0, 0, this._edlW || this.canvas.width, this._edlH || this.canvas.height);
          this._fxComposite(this._edlColTex, this._edlDepTex, false, false);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, this.canvas.width, this.canvas.height);
          this._fxComposite(this._fxTex2, this._edlDepTex, true, true);
        } else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, this.canvas.width, this.canvas.height);
          this._edlComposite();
        }
      }
      if (this.measuring && this._measLabels && this._measLabels.length) this._renderMeasLabels();
    }
    _drawObj(o) {
      const gl = this.gl; gl.bindVertexArray(o._vao);
      if (o.points) {
        gl.uniform1f(this.u.uUnlit, 1); gl.uniform1f(this.u.uUseVColor, o.col ? 1 : 0);
        // Чёткие квадратные точки (как в CloudCompare) для самого облака — резче и без лишнего
        // fragment-discard; круглые сплэты только для маркеров/выбора и фото-режима.
        const roundPt = (!(o._isStation || o._isSel)) ? 1 : ((o._isStation || o._isSel) ? 1 : ((this._roundPoints && !this._frameBox) ? 1 : 0));
        gl.uniform1f(this.u.uRound, roundPt); gl.uniform1f(this.u.uAmbient, 1);
        // r229: профиль может требовать ЖЁСТКИЕ точки (без мягких круглых сплэтов = без «мыла»)
        const softOn = !(o._isStation || o._isSel) && this._profileSoft !== false && this._softSplats !== false && !this._softSplatsFail && (this._softForce || (o.count || 0) <= (this._softSplatsLimit || 150000000));
        // r199: flat-сплэт пишет alpha=1 — блендинг не нужен (и стоит fill-rate на 450M); depth test достаточно.
        // Classic r195 с мягкой кромкой по-прежнему рисуется с блендингом.
        const flatPt = !!(this._softFlat && !(o._isStation || o._isSel));
        const alphaAA = !!(this._softAlpha && !(o._isStation || o._isSel));
        if (softOn && (!flatPt || alphaAA)) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(true); } else { gl.disable(gl.BLEND); }
        gl.uniform1f(this.u.uSoft, softOn ? 1 : 0);
        // Атрибутивные цветовые режимы — только для основного облака.
        const isMainCloud = o === (this.base && this.base[0]) && !o._isStation && !o._isSel;
        const colorMode = isMainCloud ? this.getColorMode() : 'rgb';
        const attrMode = colorMode === 'intensity' ? 2 :
          colorMode === 'classification' ? 3 : 0;
        gl.uniform1f(this.u.uAttrMode, attrMode);
        gl.uniform1f(this.u.uElevMode, colorMode === 'elev' ? 1 : 0);
        const psm = (o._isStation || o._isSel) ? 1 : (this._ptSizeMul || 1);
        // По умолчанию — постоянный размер точки на экране (как в CloudCompare): чёткая ровная
        // Картинка. Опционально размер растёт при приближении (для прогулки поверхность плотнее).
        const isCloud = !(o._isStation || o._isSel);
        gl.uniform1f(this.u.uCloudPass,isCloud?1:0);
        // r199: только профиль «Фото» рисует плоские сплэты с тонкой кромкой (classic/r195 остаются как были).
        gl.uniform1f(this.u.uSoftFlat, (isCloud && this._softFlat && softOn) ? 1 : 0);
        gl.uniform1f(this.u.uSoftAlpha, (isCloud && this._softFlat && this._softAlpha && softOn) ? 1 : 0);
        const vh = gl.canvas.height || 600;
        // r145: адаптивный по дистанции размер точки (как в Lixel): база 3–4 px при 1920×1080/1440,
        // вблизи точки растут (attenuation), в движении чуть мельче. Ручной слайдер (fixedPx) главнее.
        const autoPx = isCloud && this._autoPointSize && !this._frameBox && !this._denseFill && !this._attenuate;
        const fixedPx = (!autoPx && isCloud && this._cloudDisplay) ? this._cloudDisplay.pointSize : null;
        let baseSize = fixedPx ? fixedPx * (this._ssaa || 1) : ((o.pointSize || 2.2) * psm);
        if (autoPx) {
          const vhA = (gl.canvas && gl.canvas.height) || 1080;
          const dprA = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2) * (this._renderScale || 1);
          const hCss = vhA / Math.max(0.5, dprA);
          const auto = Math.max(1.0, Math.min(4.0, hCss / 1200 * (this._autoPointBasePx || 2.3))) * (this._ptSizeMul || 1);
          const softCap = this._softSplats && !this._softSplatsFail ? 3.2 : 3.0;
          const autoH = Math.min(softCap, auto);
          const moving = this._interacting ? Math.max(2.0, autoH * (this._motionSizeScale || 0.9)) : autoH;
          baseSize = Math.max(1.0, Math.min(6.0, moving));
        }
        // ревизия 8: при движении рисуем только часть точек (адаптивно по времени кадра); размер точек растёт на корень из доли пропущенного, чтобы поверхность не рассыпалась
        let dcI = o.count;
        // r241: при вращении держим 60+ FPS — рисуем не больше _motionPointCap точек (в покое — все);
        // облако перемешано, поэтому подвыборка равномерная по сцене.
        if (isCloud && this._interacting && this._motionPointCap > 0) dcI = Math.min(dcI, this._motionPointCap);
        if (isCloud && this._interacting && o._shuffled && !o._lod && !(this._octMovePct >= 100)) { const b = this._interBudget || 4000000; if (dcI > b) dcI = b; dcI = Math.min(dcI, this._octMovePct > 0 ? Math.max(100000, Math.round(o.count * this._octMovePct / 100)) : this.interactivePointBudget(o.count)); }   // ревизия 14: «Все точки» (100) — при движении тоже рисуется всё облако
        // ревизия 16: облако из кирпичей — кирпичи вне экрана не рисуются; бюджет точек при движении делится между видимыми кирпичами
        let plan = null, visN = o.count;
        if (isCloud && o._segs && o._chunked && this._cullOn !== false && !o._lod) { plan = this._planChunks(o, dcI); visN = plan.visible; dcI = plan.drawn; }
        const compI = (dcI < visN && dcI > 0) ? Math.min(3, Math.sqrt(visN / dcI)) : 1;
        const scale = (o._spacing || 0) * (vh * 0.5 / Math.tan(this._fov / 2)) * (this._densityBoost || 1.8) * psm * compI;
        // По умолчанию — адаптивный размер: вдали точки чёткие постоянного размера,
        // вблизи растут и закрывают зазоры (плотно и чётко на любом приближении).
        const adaptive = isCloud && !fixedPx && !this._frameBox && !this._denseFill && !this._attenuate && scale > 0;
        const atten = (!fixedPx && isCloud && (this._attenuate || this._denseFill || adaptive) && scale > 0) ? 1 : 0;
        gl.uniform1f(this.u.uAttenuate, atten); gl.uniform1f(this.u.uPtScale, scale);
        gl.uniform1f(this.u.uPtMin, isCloud ? (this._interacting ? 2.0 : Math.max(2.2, Math.min(3.0, this._autoPointBasePx || 2.3))) : (adaptive ? baseSize : 1.0)); gl.uniform1f(this.u.uPtMax, Math.min(o._ptMax || 6.0, this._ptMaxCap || 6.0) * psm * (isCloud && this._denseFill ? 9.0 : (adaptive ? 4.0 : 1.0)));
        // ревизия 7: вблизи точки растут до замыкания поверхности (прежний потолок ≈ 3–5 px оставлял зазоры); размер — по локальному
        // шагу этого места (поле o._rad), а без него — по среднему шагу облака; потолок зависит от высоты окна, а не от числа точек.
        let radOn = 0;
        if (isCloud && atten && !fixedPx && !this._frameBox) {
          // r228: потолок «вблизи» не даёт точкам раздуваться в блобы — максимум 3 CSS px (6 px при SSAA 2x)
          const closeCap = Math.max(6, Math.min(12, Math.round(vh * 0.02)));
          const rf = (o._rad && o._rad.codes && o._radVbo && o._rad.codes.length === o.count) ? o._rad : (o._segs && o._radSegReady && o._radModel && this._radSegsOn !== false ? o._radModel : null);
          if (rf) {
            radOn = 1;
            gl.uniform1f(this.u.uPtScale, (vh * 0.5 / Math.tan(this._fov / 2)) * (this._densityBoost || 1.8) * psm * compI);
            gl.uniform1f(this.u.uRadMin, rf.sMin); gl.uniform1f(this.u.uRadLog, Math.log2(rf.sMax / rf.sMin));
          }
          gl.uniform1f(this.u.uPtMin, Math.max(1.0, baseSize * 0.8 * Math.min(compI, 1.6)));
          gl.uniform1f(this.u.uPtMax, Math.min(Math.max(Math.min(o._ptMax || 8.0, this._ptMaxCap || 8.0) * psm * (this._denseFill ? 9.0 : 1.0), closeCap), (this._ssaa || 1) * 4.0));
        }
        gl.uniform1f(this.u.uRadOn, radOn);
        // r199 «Фото (Lixel)»: экранная компенсация плотности. База — 2.4 px при 1080p (не 1 px),
        // вблизи размер растёт по локальному шагу/глубине и закрашивает промежутки, но не больше 6 px;
        // вдали не раздувается. Раньше (r197) минимум 2.3 px был меньше classic 3.1 px — отсюда «сыпучесть».
        if (isCloud && atten && !fixedPx && !this._frameBox && this._photoSize) {
          const dprP = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2) * (this._renderScale || 1);
          const hCssP = vh / Math.max(0.5, dprP);
          const photoBase = Math.max(this._photoMinPx || 1.8, Math.min(this._photoMaxPx || 6.0, hCssP / 1080 * (this._autoPointBasePx || 2.4))) * psm;
          const photoMax = Math.max(photoBase, Math.min(this._photoMaxPx || 6.0, 6.0) * psm);
          gl.uniform1f(this.u.uPtMin, photoBase);
          gl.uniform1f(this.u.uPtMax, photoMax);
          baseSize = photoBase;
        }
        try { this._lastCloudPtPx = Math.max(baseSize || 1, Math.min(10, this._ptMaxCap || 3)); } catch (_) {}
        gl.uniform1f(this.u.uFrame, (isCloud && this._frameBox) ? 1 : 0);
        gl.uniform1f(this.u.uPointSize, baseSize);
        if (!o.col) { o._uColorCache = o._uColorCache || new Float32Array(o.color || [0.82, 0.86, 0.93]); gl.uniform3fv(this.u.uColor, o._uColorCache); }
        if (o._lod) { this._drawLod(o); }
        else {
          let dc = dcI;
          if (o._segs) dc = this._drawPointSegs(o, dc, attrMode, plan); else gl.drawArrays(gl.POINTS, 0, dc);
          if (isCloud && (this._interacting || this._probeIdle)) { this._probeDrawn = (this._probeDrawn || 0) + dc; this._probeTotal = (this._probeTotal || 0) + (plan ? Math.max(dc, plan.visible) : o.count); }
        }
        gl.uniform1f(this.u.uRound, 0); gl.uniform1f(this.u.uSoft, 0); gl.uniform1f(this.u.uSoftFlat, 0); gl.uniform1f(this.u.uSoftAlpha, 0); gl.uniform1f(this.u.uFrame, 0); gl.uniform1f(this.u.uAttenuate, 0); gl.uniform1f(this.u.uRadOn, 0); gl.uniform1f(this.u.uElevMode, 0); gl.uniform1f(this.u.uAttrMode, 0); if (isCloud) gl.disable(gl.BLEND); gl.bindVertexArray(null); return;
      }
      gl.uniform1f(this.u.uCloudPass,0);
      // r210: текстурированный меш (GLB/glTF) — свой проход: UV + baseColorTexture
      if (o._tex && o.uv && o._vao && !o.line) {
        const tp = this._ensureTexProgram(), tu = this._texU;
        gl.useProgram(tp);
        gl.uniformMatrix4fv(tu.uMVP, false, new Float32Array(this._lastVP || this._vp()));
        gl.uniform3fv(tu.uColor, new Float32Array(o.color || [1, 1, 1]));
        gl.uniform1f(tu.uAmbient, o._texAmbient != null ? o._texAmbient : 0.62);
        gl.uniform1f(tu.uUnlit, 0);
        gl.uniform3fv(tu.uLightDir, new Float32Array(norm([0.5, 0.9, 0.6])));
        const cb = this._clipBounds();
        gl.uniform1f(tu.uClipOn, (this._clipActive() && cb) ? 1 : 0);
        if (cb) { gl.uniform3f(tu.uClipMin, cb.mn[0], cb.mn[1], cb.mn[2]); gl.uniform3f(tu.uClipMax, cb.mx[0], cb.mx[1], cb.mx[2]); }
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, o._tex); gl.uniform1i(tu.uTex, 0);
        if (o._ib) gl.drawElements(gl.TRIANGLES, o.idxCount, gl.UNSIGNED_INT, 0);
        else gl.drawArrays(gl.TRIANGLES, 0, o.count);
        gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(gl.TEXTURE0);
        gl.useProgram(this.prog); gl.bindVertexArray(null);
        return;
      }
      let col = o.color; let amb = 0.4;
      if (!o.line) { if (this.showAI && o.status && o.status !== 'none') col = hex2rgb(STATUS_COLOR[o.status]); if (o.id && o.id === this.selectedId) { col = mixW(col, 0.28); amb = 0.62; } }
      gl.uniform3fv(this.u.uColor, new Float32Array(col)); gl.uniform1f(this.u.uUnlit, o.line ? 1 : 0); gl.uniform1f(this.u.uAmbient, amb);
      gl.uniform1f(this.u.uUseVColor, (!o.line && o.col) ? 1 : 0); gl.uniform1f(this.u.uPointSize, 1);
      if (o.line) gl.drawArrays(gl.LINES, 0, o.count);
      else if (o._ib) gl.drawElements(gl.TRIANGLES, o.idxCount, gl.UNSIGNED_INT, 0);   // r210: индексированный меш
      else gl.drawArrays(gl.TRIANGLES, 0, o.count);
      gl.uniform1f(this.u.uUseVColor, 0); gl.bindVertexArray(null);
    }

    // ---------- picking (Moller-Trumbore) ----------
    _ray(sx, sy) {
      const rect = this.canvas.getBoundingClientRect();
      const x = (sx - rect.left) / rect.width * 2 - 1;
      const y = 1 - (sy - rect.top) / rect.height * 2;
      const inv = invert(this._lastVP || this._vp());
      const near = tvec(inv, [x, y, -1, 1]); const far = tvec(inv, [x, y, 1, 1]);
      const p0 = [near[0] / near[3], near[1] / near[3], near[2] / near[3]];
      const p1 = [far[0] / far[3], far[1] / far[3], far[2] / far[3]];
      return { o: p0, d: norm(sub(p1, p0)) };
    }
    _pick(sx, sy) {
      const r = this._ray(sx, sy); const o = r.o, d = r.d;
      let best = null, bestT = Infinity;
      const triTest = (P, i, obj) => {
        const a = [P[i], P[i + 1], P[i + 2]], b = [P[i + 3], P[i + 4], P[i + 5]], c = [P[i + 6], P[i + 7], P[i + 8]];
        const e1 = sub(b, a), e2 = sub(c, a); const pv = cross(d, e2); const det = dot(e1, pv);
        if (Math.abs(det) < 1e-7) return; const invDet = 1 / det;
        const tv = sub(o, a); const u = dot(tv, pv) * invDet; if (u < 0 || u > 1) return;
        const qv = cross(tv, e1); const v = dot(d, qv) * invDet; if (v < 0 || u + v > 1) return;
        const t = dot(e2, qv) * invDet; if (t > 1e-4 && t < bestT) { bestT = t; best = obj; }
      };
      // r210: треугольник индексированного меша (n — номер треугольника)
      const triTestIdx = (P, I, n, obj) => {
        const ia = I[n * 3] * 3, ib = I[n * 3 + 1] * 3, ic = I[n * 3 + 2] * 3;
        const a = [P[ia], P[ia + 1], P[ia + 2]], b = [P[ib], P[ib + 1], P[ib + 2]], c = [P[ic], P[ic + 1], P[ic + 2]];
        const e1 = sub(b, a), e2 = sub(c, a); const pv = cross(d, e2); const det = dot(e1, pv);
        if (Math.abs(det) < 1e-7) return; const invDet = 1 / det;
        const tv = sub(o, a); const u = dot(tv, pv) * invDet; if (u < 0 || u > 1) return;
        const qv = cross(tv, e1); const v = dot(d, qv) * invDet; if (v < 0 || u + v > 1) return;
        const t = dot(e2, qv) * invDet; if (t > 1e-4 && t < bestT) { bestT = t; best = obj; }
      };
      for (const obj of this.base) {
        if (obj.line || obj.hidden || obj.points) continue;
        const P = obj.pos, I = obj.idx || null;
        if (obj.aabb && rayAABB(o, d, obj.aabb.mn, obj.aabb.mx) == null) continue;   // отсекаем объекты вне луча
        if (obj._grid) {
          const seen = new Set();
          traverseGrid(obj._grid, o, d, (arr) => { for (const n of arr) { if (seen.has(n)) continue; seen.add(n); if (I) triTestIdx(P, I, n, obj); else triTest(P, n * 9, obj); } return false; });
        } else if (I) {
          const nt = (I.length / 3) | 0;
          for (let n = 0; n < nt; n++) triTestIdx(P, I, n, obj);
        } else {
          for (let i = 0; i < P.length; i += 9) triTest(P, i, obj);
        }
      }
      if (!best) {
        const pg = this._pickGPU(sx, sy); if (pg) return pg;
        // GPU-проход уже просмотрел окно ±20 px (и с «раздутием» точек): на большом облаке перебор точек на CPU ничего нового не даст, а стоит кадра
        const b0 = this.base && this.base[0];
        if (this._pickReady && b0 && b0.points && b0._pb && !b0._lod && b0.count > 2e6) return null;
        const pp = this._pickPoint(sx, sy); return pp || null;
      }
      const pt = [o[0] + d[0] * bestT, o[1] + d[1] * bestT, o[2] + d[2] * bestT];
      return { id: best.id, el: best.el, point: pt };
    }

    // ближайшая точка облака к курсору (для измерений по точкам)
    _pickPoint(sx, sy) {
      if (this.cloudVisible===false || this._cloudDisplay.opacity===0) return null;
      const cb=this._clipActive()?this._clipBounds():null;
      const rect = this.canvas.getBoundingClientRect();
      const cxN = (sx - rect.left) / rect.width * 2 - 1;
      const cyN = 1 - (sy - rect.top) / rect.height * 2;
      const rx = 22 / rect.width * 2, ry = 22 / rect.height * 2;   // радиус захвата ~22px
      const M = this._lastVP || this._vp();
      let best = null, bestScore = Infinity;
      for (const o of this.base) {
        if (!o.points || o.hidden || this.cloudVisible === false) continue; const P = o.pos; const n = P.length / 3;
        // подвыборка тяжёлых облаков: наведение и клик быстрые и одинаковые (WYSIWYG-снап)
        let step = 3; if (n > 300000) step = 3 * Math.ceil(n / 300000);
        for (let i = 0; i < P.length; i += step) {
          const x = P[i], y = P[i + 1], z = P[i + 2];
          if(cb){if(x<cb.mn[0]||x>cb.mx[0]||y<cb.mn[1]||y>cb.mx[1]||z<cb.mn[2]||z>cb.mx[2])continue;}
          const cw = M[3] * x + M[7] * y + M[11] * z + M[15]; if (cw <= 0) continue;
          const nx = (M[0] * x + M[4] * y + M[8] * z + M[12]) / cw;
          const ny = (M[1] * x + M[5] * y + M[9] * z + M[13]) / cw;
          const ddx = (nx - cxN) / rx, ddy = (ny - cyN) / ry;
          if (Math.abs(ddx) > 1 || Math.abs(ddy) > 1) continue;
          // приоритет — точка, чья проекция ближе всего к курсору (+лёгкое предпочтение передним)
          const score = ddx * ddx + ddy * ddy + Math.max(0, cw) * 1e-6;
          if (score < bestScore) { bestScore = score; best = [x, y, z]; }
        }
      }
      return best ? { id: null, el: null, point: best } : null;
    }

    // ---------- interaction ----------
    _bind() {
      const el = this.canvas; el.style.cursor = 'grab';
      let drag = null, moved = 0, sx = 0, sy = 0;
      el.addEventListener('contextmenu', e => e.preventDefault());
      el.addEventListener('mouseleave', () => { if (this._hoverObj) this._setHoverPoint(null); this._hideLoupe(); });
      el.addEventListener('mousedown', e => { this._stopTween(); if (e.button === 1) { drag = 'pan'; moved = 0; sx = e.clientX; sy = e.clientY; el.style.cursor = 'grabbing'; e.preventDefault(); return; } if (this.editSelect && e.button !== 2 && !e.shiftKey) { drag = 'select'; this._selStart = [e.clientX, e.clientY]; this._selCur = [e.clientX, e.clientY]; moved = 0; sx = e.clientX; sy = e.clientY; if (this.editMode === 'brush') { this._buildBrushGrid(); this._brushAt(e.clientX, e.clientY, e.altKey || this._selSubtract); } else if (this.editMode === 'lasso') { this._lasso = [[e.clientX, e.clientY]]; this._showLasso(true); this._updateLasso(); } else { this._showMarquee(true); this._updateMarquee(); } return; } drag = (this.editSelect && e.button === 2) ? 'orbit' : (e.button === 2 || e.shiftKey) ? 'pan' : 'orbit'; moved = 0; sx = e.clientX; sy = e.clientY; el.style.cursor = 'grabbing'; });
      window.addEventListener('mouseup', e => { if (drag === 'select') { if (this.editMode === 'wand' || this.editMode === 'eyedrop') { if (moved < 5) { if (this.editMode === 'wand' && this.magicWandAt) this.magicWandAt(e.clientX, e.clientY); else if (this.editMode === 'eyedrop' && this.selectColorAt) this.selectColorAt(e.clientX, e.clientY, 40); } drag = null; return; } if (this.editMode === 'brush') { this._brushGrid = null; if (typeof this.onEditSelect === 'function') this.onEditSelect(this._sel ? this._sel.size : 0); } else if (this.editMode === 'lasso') { this._showLasso(false); if (moved < 5 || !this._lasso || this._lasso.length < 3) { if (!(this._selSubtract || e.altKey || this._selAccumulate)) this.clearSelection(); } else { this._finishLasso(e.ctrlKey || e.metaKey, this._selSubtract || e.altKey); } this._lasso = null; } else { this._showMarquee(false); if (moved < 5) { if (!(this._selSubtract || e.altKey || this._selAccumulate)) this.clearSelection(); } else { this._selCur = [e.clientX, e.clientY]; this._finishMarquee(e.ctrlKey || e.metaKey, this._selSubtract || e.altKey); } } drag = null; return; } if (drag && moved < 5 && e.button === 0) this._click(e.clientX, e.clientY); drag = null; el.style.cursor = this.editSelect ? 'crosshair' : 'grab'; this._endInteractSoon(); });
      window.addEventListener('mousemove', e => {
        if (!drag) { if (this.measuring) this._hoverMeasure(e.clientX, e.clientY); else if (typeof window !== 'undefined' && window.__lxDraw && window.__lxDraw.active) window.__lxDraw.onHover(e.clientX, e.clientY); return; } const dx = e.clientX - sx, dy = e.clientY - sy; sx = e.clientX; sy = e.clientY; moved += Math.abs(dx) + Math.abs(dy);
        if (drag === 'select') { this._selCur = [e.clientX, e.clientY]; if (this.editMode === 'wand' || this.editMode === 'eyedrop') { return; } if (this.editMode === 'brush') { this._brushAt(e.clientX, e.clientY, e.altKey || this._selSubtract); } else if (this.editMode === 'lasso') { if (this._lasso) { const _L = this._lasso, _p = _L[_L.length - 1]; const _dx = e.clientX - _p[0], _dy = e.clientY - _p[1]; if (_dx * _dx + _dy * _dy >= 6.25) _L.push([e.clientX, e.clientY]); } this._updateLasso(); } else { this._updateMarquee(); } return; }
        if (drag === 'orbit') { this.yaw += dx * 0.005; this.pitch -= dy * 0.005; this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch)); }
        else { const f = this.walk ? 0.03 : this.dist * 0.0016; const cy = Math.cos(this.yaw), sy2 = Math.sin(this.yaw); this.target[0] -= (dx * cy) * f; this.target[2] += (dx * sy2) * f; this.target[1] += dy * f; }
        this._beginInteract();
        this.render();
      });
      el.addEventListener('wheel', e => { e.preventDefault(); this._stopTween(); this._beginInteract(); this._endInteractSoon(this._octActive ? 380 : 220); if (this.editSelect && this.editMode === 'brush' && (e.ctrlKey || e.metaKey)) { this._brushRadius = Math.max(4, Math.min(160, (this._brushRadius || 16) * (e.deltaY > 0 ? 0.85 : 1.18))); if (typeof this.onBrushRadius === 'function') this.onBrushRadius(Math.round(this._brushRadius)); return; } if (this.walk) { const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw); const s = (e.deltaY > 0 ? -1 : 1) * 0.6; this.target[0] += -sy * s; this.target[2] += -cy * s; this.render(); return; } this._wheelZoom(e); this.render(); }, { passive: false });
      try { if (typeof window !== 'undefined') window.__lxViewer = this; } catch (e) {}
    }
    _click(cx, cy) {
      const hit = this._pick(cx, cy);
      if (typeof window !== 'undefined' && window.__lxDraw && window.__lxDraw.active) { if (hit) window.__lxDraw.onPick(hit.point); return; }
      // r42: «Что это?» ассистента — щелчок по облаку измеряет элемент
      if (typeof window !== 'undefined' && window.__bimPick && window.__bimPick.active) { window.__bimPick.onPick(hit ? hit.point : null); return; }
      if (this.measuring) { if (hit) this._measureClick(hit.point); return; }
      if (this.tour && this._stationEdit && hit) {
        if (this._stationEdit === 'add') { this.addStationAt(hit.point); return; }
        if (this._stationEdit === 'del') { this.removeNearestStation(hit.point); return; }
      }
      if (this.tour && hit && typeof window !== 'undefined' && window.RealView && this.stations && this.stations.length) {
        const st = window.RealView.nearest(this.stations, hit.point);
        if (st) { this.gotoStation(st.id); return; }
      }
      if (this.isolate && !(hit && hit.id)) { this.render(); return; }
      this.select(hit ? hit.id : null);
      this.onSelect(hit && hit.id ? hit.el : null);
    }
    // ---------- Phase 4: редактирование облака точек (выбор рамкой → удаление/кроп/undo) ----------
    setEditSelect(on) {
      this.editSelect = !!on;
      if (this.editSelect) { if (this.measuring) this.setMeasure(false); if (this.walk) this.setWalk(false); if (this.tour) this.setTour(false); this.canvas.style.cursor = 'crosshair';
        // Надёжные дефолты ручной чистки: лассо + насквозь (детерминированно, без GPU-pick) + накопление.
        this.editMode = 'lasso'; this._selDepthMode = 0; this._selThrough = false; this._selAccumulate = true; this._selSubtract = false;
      }
      else { this._showMarquee(false); this._showLasso(false); this.clearSelection(); this.canvas.style.cursor = 'grab'; }
    }
    _marqueeEl() {
      if (this._marq) return this._marq;
      const d = document.createElement('div');
      d.style.cssText = 'position:absolute;border:1px solid #4c8dff;background:rgba(76,141,255,0.15);pointer-events:none;display:none;z-index:30;';
      const host = this.canvas.parentElement || document.body;
      try { if (getComputedStyle(host).position === 'static') host.style.position = 'relative'; } catch (e) {}
      host.appendChild(d); this._marq = d; return d;
    }
    _showMarquee(on) { const d = this._marqueeEl(); d.style.display = on ? 'block' : 'none'; }
    // Режим выделения: 'rect' (рамка) или 'lasso' (произвольный контур)
    setSelectMode(mode) { this.editMode = (mode === 'lasso') ? 'lasso' : (mode === 'brush') ? 'brush' : (mode === 'wand') ? 'wand' : (mode === 'eyedrop') ? 'eyedrop' : 'rect'; this._showMarquee(false); this._showLasso(false); if (this.editMode === 'brush' && !this._brushRadius) this._brushRadius = 16; try { this.canvas.style.cursor = this.editSelect ? (this.editMode === 'brush' ? 'cell' : 'crosshair') : 'grab'; } catch (e) {} return this.editMode; }
    setSelectSubtract(on) { this._selSubtract = !!on; return this._selSubtract; }
    setSelectAccumulate(on) { this._selAccumulate = !!on; return this._selAccumulate; }
    // ---------- Brush eraser: erases only VISIBLE points under the cursor (front-most per screen cell) ----------
    // One projection pass at stroke start (camera is fixed while dragging with LMB), then cheap per-move tests.
    _buildBrushGrid() {
      const proj = this._projectBase(); this._brushProj = proj;
      const xy = proj.xy, depth = proj.depth, n = proj.count | 0;
      const rect = this.canvas.getBoundingClientRect();
      const cw = Math.max(1, rect.width), ch = Math.max(1, rect.height);
      const cellPx = 3;
      const gw = Math.max(1, Math.ceil(cw / cellPx)), gh = Math.max(1, Math.ceil(ch / cellPx));
      const frontD = new Float32Array(gw * gh); frontD.fill(Infinity);
      const frontI = new Int32Array(gw * gh); frontI.fill(-1);
      for (let i = 0; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1], d = depth[i];
        if (d !== d) continue; if (x < -1 || x > 1 || y < -1 || y > 1) continue;
        let gx = ((x * 0.5 + 0.5) * gw) | 0, gy = ((1 - (y * 0.5 + 0.5)) * gh) | 0;
        if (gx < 0) gx = 0; else if (gx >= gw) gx = gw - 1;
        if (gy < 0) gy = 0; else if (gy >= gh) gy = gh - 1;
        const ci = gy * gw + gx; if (d < frontD[ci]) { frontD[ci] = d; frontI[ci] = i; }
      }
      this._brushGrid = { gw, gh, cellPx, frontI, frontD, rect };
    }
    _brushAt(cx, cy, subtract) {
      const g = this._brushGrid; if (!g) return;
      const rect = g.rect, cell = g.cellPx;
      const px = cx - rect.left, py = cy - rect.top;
      const R = this._brushRadius || 16;
      const gcx = px / cell, gcy = py / cell, gr = R / cell, r2 = gr * gr;
      const gw = g.gw, gh = g.gh, fI = g.frontI;
      let x0 = Math.max(0, Math.floor(gcx - gr)), x1 = Math.min(gw - 1, Math.ceil(gcx + gr));
      let y0 = Math.max(0, Math.floor(gcy - gr)), y1 = Math.min(gh - 1, Math.ceil(gcy + gr));
      if (!this._sel) this._sel = new Set();
      let changed = false;
      for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) {
        const ddx = gx + 0.5 - gcx, ddy = gy + 0.5 - gcy; if (ddx * ddx + ddy * ddy > r2) continue;
        const i = fI[gy * gw + gx]; if (i < 0) continue;
        if (subtract) { if (this._sel.delete(i)) changed = true; }
        else if (!this._sel.has(i) && this._pointInClip(i)) { this._sel.add(i); changed = true; }
      }
      if (changed) { this._buildSelHighlight(); if (typeof this.onEditSelect === 'function') this.onEditSelect(this._sel.size); }
    }
    _lassoEl() {
      if (this._lassoSvg) return this._lassoSvg;
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;z-index:30;';
      const poly = document.createElementNS(NS, 'polygon');
      poly.setAttribute('fill', 'rgba(76,141,255,0.15)');
      poly.setAttribute('stroke', '#4c8dff');
      poly.setAttribute('stroke-width', '1.5');
      poly.setAttribute('stroke-dasharray', '4 3');
      svg.appendChild(poly);
      const host = this.canvas.parentElement || document.body;
      try { if (getComputedStyle(host).position === 'static') host.style.position = 'relative'; } catch (e) {}
      host.appendChild(svg); this._lassoSvg = svg; this._lassoPoly = poly; return svg;
    }
    _showLasso(on) { const s = this._lassoEl(); s.style.display = on ? 'block' : 'none'; }
    _updateLasso() {
      if (!this._lasso || !this._lasso.length) return;
      this._lassoEl();
      const rect = this.canvas.getBoundingClientRect();
      const pts = this._lasso.map(p => (p[0] - rect.left) + ',' + (p[1] - rect.top)).join(' ');
      this._lassoPoly.setAttribute('points', pts);
    }
    _finishLasso(additive, subtract) {
      if (typeof window === 'undefined' || !window.PCEdit || !this._lasso || this._lasso.length < 3) return;
      const rect = this.canvas.getBoundingClientRect();
      const poly = this._lasso.map(p => [(p[0] - rect.left) / rect.width * 2 - 1, 1 - (p[1] - rect.top) / rect.height * 2]);
      const proj = this._projectBase();
      const raw = window.PCEdit.selectByPolygon(proj.xy, proj.count, poly);
      const idx = this._clipFilter(this._resolveVisibleSelection(raw, proj, 'lasso'));
      const add = additive || (this._selAccumulate && !subtract);
      let set;
      if (subtract) { set = new Set(this._sel || []); for (const i of idx) set.delete(i); }
      else { set = (add && this._sel) ? this._sel : new Set(); for (const i of idx) set.add(i); }
      this._sel = set; this._buildSelHighlight();
      if (typeof this.onEditSelect === 'function') this.onEditSelect(this._sel.size);
    }
    _updateMarquee() {
      if (!this._selStart || !this._selCur) return;
      const rect = this.canvas.getBoundingClientRect(); const d = this._marqueeEl();
      d.style.left = (Math.min(this._selStart[0], this._selCur[0]) - rect.left) + 'px';
      d.style.top = (Math.min(this._selStart[1], this._selCur[1]) - rect.top) + 'px';
      d.style.width = Math.abs(this._selCur[0] - this._selStart[0]) + 'px';
      d.style.height = Math.abs(this._selCur[1] - this._selStart[1]) + 'px';
    }
    // Проекция точек базового облака в NDC (та же математика, что в _pickPoint). NaN = за камерой.
    _projectBase() {
      const bo = this.base && this.base[0]; if (!bo || !bo.points) return { xy: new Float32Array(0), count: 0 };
      const P = bo.pos; const n = P.length / 3; const M = this._lastVP || this._vp();
      // Кэш проекции: пока камера и облако неизменны — переиспользуем (мгновенное повторное лассо/вычитание/инверсия).
      const cc = this._projCache;
      if (cc && cc.bo === bo && cc.count === n && cc.m) {
        let same = true; const cm = cc.m; for (let k = 0; k < 16; k++) { if (cm[k] !== M[k]) { same = false; break; } }
        if (same) return cc;
      }
      const xy = new Float32Array(n * 2);
      const depth = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
        const cw = M[3] * x + M[7] * y + M[11] * z + M[15];
        if (cw <= 0) { xy[i * 2] = NaN; xy[i * 2 + 1] = NaN; depth[i] = NaN; continue; }
        xy[i * 2] = (M[0] * x + M[4] * y + M[8] * z + M[12]) / cw;
        xy[i * 2 + 1] = (M[1] * x + M[5] * y + M[9] * z + M[13]) / cw;
        depth[i] = cw; // ≈ расстояние от камеры вдоль взгляда
      }
      const mc = new Float32Array(16); mc.set(M);
      this._projCache = { xy, depth, count: n, bo, m: mc };
      return this._projCache;
    }
    // ---------- Профессиональный выбор ВИДИМЫХ точек через GPU (ID-буфер + тест глубины) ----------
    _pickInit() {
      const gl = this.gl;
      try {
        const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('pick shader: ' + gl.getShaderInfoLog(s)); return s; };
        const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, PICK_VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, PICK_FS)); gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('pick link: ' + gl.getProgramInfoLog(p));
        this._pickProg = p; this._pickAPos = gl.getAttribLocation(p, 'aPos'); this._pickU = {};
        for (const k of ['uMVP', 'uPointSize', 'uAttenuate', 'uPtScale', 'uPtMin', 'uPtMax', 'uRound', 'uGrow', 'uClipOn', 'uClipMin', 'uClipMax', 'uIdBase']) this._pickU[k] = gl.getUniformLocation(p, k);
        this._pickVao = gl.createVertexArray();
        this._pickColTex = gl.createTexture(); this._pickDepRb = gl.createRenderbuffer(); this._pickFbo = gl.createFramebuffer();
        this._pickW = 0; this._pickH = 0; this._pickResize();
        gl.bindFramebuffer(gl.FRAMEBUFFER, this._pickFbo);
        const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!ok) throw new Error('pick FBO incomplete');
        this._pickReady = true;
      } catch (e) { console.warn('pick init → CPU-фильтр видимости', e); this._pickReady = false; }
    }
    _pickAlloc(tex, rb, fbo, w, h) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, w, h, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    _pickResize() {
      const gl = this.gl; const w = this.canvas.width || 800, h = this.canvas.height || 600;
      this._pickAlloc(this._pickColTex, this._pickDepRb, this._pickFbo, w, h);
      if (this._pickFbo2) this._pickAlloc(this._pickColTex2, this._pickDepRb2, this._pickFbo2, w, h);
      this._pickW = w; this._pickH = h; this._pickKeys = [null, null];
    }
    // Второй pick-буфер (проход с «раздутием» точек) — создаётся при первой необходимости: оба результата живут в кэше одновременно
    _pickSlotFbo(slot) {
      if (!slot) return this._pickFbo;
      if (!this._pickFbo2) {
        const gl = this.gl;
        this._pickColTex2 = gl.createTexture(); this._pickDepRb2 = gl.createRenderbuffer(); this._pickFbo2 = gl.createFramebuffer();
        this._pickAlloc(this._pickColTex2, this._pickDepRb2, this._pickFbo2, this._pickW || this.canvas.width || 800, this._pickH || this.canvas.height || 600);
        this._pickKeys[1] = null;
      }
      return this._pickFbo2;
    }
    // Рендерит pick-проход (ID видимых точек) во весь буфер: тест глубины (окклюзия) + клип-бокс (срез).
    _drawPickPass(bo, grow) {
      const gl = this.gl;
      const cw = this.canvas.width, ch = this.canvas.height;
      const M = this._lastVP || this._vp();
      const psm = this._ptSizeMul || 1;
      const base = this._cloudDisplay.pointSize || (bo.pointSize || 2.2)*psm;
      const scale = (bo._spacing || 0) * (ch * 0.5 / Math.tan(this._fov / 2)) * (this._densityBoost || 1.8) * psm;
      const atten = this._cloudDisplay.pointSize ? 0 : (scale > 0 ? 1 : 0);
      const _cb = this._clipBounds(), clipOn = (this._clipActive() && _cb) ? 1 : 0, slot = grow ? 1 : 0;
      // Кэш: пока камера, размер точек, срез и само облако не менялись, ID-буфер тот же — наведение курсора не перерисовывает всё облако
      const key = [cw, ch, psm, base, scale, atten, (bo._ptMax || 8.0), this._roundPoints ? 1 : 0, grow || 0, clipOn, clipOn ? _cb.mn.join(',') + ';' + _cb.mx.join(',') : '', M.join(',')].join('|');
      if (!this._pickKeys) this._pickKeys = [null, null];
      if (!this._pickStat) this._pickStat = { passes: 0, hits: 0 };
      const ck = this._pickKeys[slot], fbo = this._pickSlotFbo(slot);
      if (!this.pickCacheOff && ck && ck.k === key && ck.pb === bo._pb && ck.count === bo.count) { this._pickStat.hits++; return fbo; }
      this._pickStat.passes++;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
      gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array([0, 0, 0, 0]));
      gl.clearDepth(1.0); gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this._pickProg);
      gl.uniformMatrix4fv(this._pickU.uMVP, false, new Float32Array(M));
      gl.uniform1f(this._pickU.uPointSize, base);
      gl.uniform1f(this._pickU.uAttenuate, atten);
      gl.uniform1f(this._pickU.uPtScale, scale);
      gl.uniform1f(this._pickU.uPtMin, base);
      gl.uniform1f(this._pickU.uPtMax, (bo._ptMax || 8.0) * psm * 6.0);
      gl.uniform1f(this._pickU.uRound, this._roundPoints ? 1 : 0);
      gl.uniform1f(this._pickU.uGrow, grow || 0);
      gl.uniform1f(this._pickU.uClipOn, clipOn);
      if (_cb) { gl.uniform3f(this._pickU.uClipMin, _cb.mn[0], _cb.mn[1], _cb.mn[2]); gl.uniform3f(this._pickU.uClipMax, _cb.mx[0], _cb.mx[1], _cb.mx[2]); }
      gl.bindVertexArray(this._pickVao);
      this._drawPickPoints(bo);
      gl.bindVertexArray(null);
      this._pickKeys[slot] = { k: key, pb: bo._pb, count: bo.count };
      return fbo;
    }
    // Точный GPU-пикинг одной точки под курсором (WYSIWYG depth-buffer picking, как в
    // Cesium/Potree/CloudCompare): берёт РЕАЛЬНУЮ видимую точку под курсором по её vertex ID.
    // Не требует точного попадания — берётся ближайшая к курсору видимая точка в радиусе radiusPx.
    // Учитывает окклюзию (тест глубины) и клип-бокс (срез), поэтому за стеной/срезом точки не берутся.
    _pickGPU(sx, sy, radiusPx) {
      if (this.cloudVisible===false || this._cloudDisplay.opacity===0) return null;
      const gl = this.gl; const bo = this.base && this.base[0];
      if (!gl || !bo || !bo.points || !bo._pb || bo._lod || !bo.pos) return null;
      if (!this._pickReady) { this._pickInit(); if (!this._pickReady) return null; }
      if (this._pickW !== this.canvas.width || this._pickH !== this.canvas.height) this._pickResize();
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const cw = this.canvas.width, ch = this.canvas.height;
      const scaleX = cw / rect.width, scaleY = ch / rect.height;
      const cxDev = Math.round((sx - rect.left) * scaleX);
      const cyDev = Math.round(ch - (sy - rect.top) * scaleY); // Y снизу вверх
      const R = Math.max(3, Math.round((radiusPx != null ? radiusPx : 20) * scaleX));
      const x0 = Math.max(0, cxDev - R), y0 = Math.max(0, cyDev - R);
      const x1 = Math.min(cw - 1, cxDev + R), y1 = Math.min(ch - 1, cyDev + R);
      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      if (w <= 0 || h <= 0) return null;
      let px = null, id0 = 0;
      // Проход 1: реальный размер точек. Если рядом пусто — проход 2 с «раздутием» (grow),
      // чтобы закрыть зазоры между разреженными сплэтами и всё равно дать снап.
      for (let attempt = 0; attempt < 2 && !id0; attempt++) {
        const pf = this._drawPickPass(bo, attempt === 0 ? 0 : 5);
        px = new Uint32Array(w * h);
        gl.bindFramebuffer(gl.FRAMEBUFFER, pf);
        gl.readPixels(x0, y0, w, h, gl.RED_INTEGER, gl.UNSIGNED_INT, px);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        for (let k = 0; k < px.length; k++) { if (px[k]) { id0 = 1; break; } }
      }
      gl.viewport(0, 0, cw, ch); gl.useProgram(this.prog);
      if (!px) return null;
      let bestId = 0, bestD = Infinity;
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const id = px[j * w + i]; if (!id) continue;
        const ddx = (x0 + i) - cxDev, ddy = (y0 + j) - cyDev; const d = ddx * ddx + ddy * ddy;
        if (d < bestD) { bestD = d; bestId = id; }
      }
      if (!bestId) return null;
      const idx = bestId - 1; const P = bo.pos;
      if (bo._stream) { const pt = this._segPointAt(bo, idx); return pt ? { id: null, el: null, point: pt, index: idx } : null; }   // ревизия 16: точка читается из буфера видеопамяти
      if (idx < 0 || idx * 3 + 2 >= P.length) return null;
      return { id: null, el: null, point: [P[idx * 3], P[idx * 3 + 1], P[idx * 3 + 2]], index: idx };
    }
    // Рендерит ID видимых точек в области и возвращает Set индексов (ближайших к камере в каждом пикселе).
    _gpuVisibleSet(bbox, poly) {
      const gl = this.gl; const bo = this.base && this.base[0];
      if (!gl || !bo || !bo.points || !bo._pb || bo._lod || (bo._stream && bo._stream.cpu !== true)) return null;   // облако по частям без копий в памяти (r16): выделение рамкой недоступно; с копиями (r17) — видимые точки берутся из GPU-прохода
      if (!this._pickReady) { this._pickInit(); if (!this._pickReady) return null; }
      if (this._pickW !== this.canvas.width || this._pickH !== this.canvas.height) this._pickResize();
      const cw = this.canvas.width, ch = this.canvas.height;
      const x = Math.max(0, Math.floor(bbox.x)), y = Math.max(0, Math.floor(bbox.y));
      const w = Math.min(cw - x, Math.ceil(bbox.w + (bbox.x - x))), h = Math.min(ch - y, Math.ceil(bbox.h + (bbox.y - y)));
      if (w <= 0 || h <= 0) return new Set();
      const M = this._lastVP || this._vp();
      const psm = this._ptSizeMul || 1;
      const scale = (bo._spacing || 0) * (ch * 0.5 / Math.tan(this._fov / 2)) * 1.25 * psm;
      const atten = (!this._cloudDisplay.pointSize && this._attenuate && scale > 0) ? 1 : 0;
      if (this._pickKeys) this._pickKeys[0] = null;   // этот проход пишет в первый pick-буфер — кэш наведения недействителен
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._pickFbo);
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
      gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array([0, 0, 0, 0]));
      gl.clearDepth(1.0); gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this._pickProg);
      gl.uniformMatrix4fv(this._pickU.uMVP, false, new Float32Array(M));
      gl.uniform1f(this._pickU.uPointSize, this._cloudDisplay.pointSize || (bo.pointSize || 2.2) * psm);
      gl.uniform1f(this._pickU.uAttenuate, atten);
      gl.uniform1f(this._pickU.uPtScale, scale);
      gl.uniform1f(this._pickU.uPtMin, 1.0);
      gl.uniform1f(this._pickU.uPtMax, (bo._ptMax || 8.0) * psm);
      gl.uniform1f(this._pickU.uRound, this._roundPoints ? 1 : 0);
      // Расширяем точки в pick-проходе, чтобы «захватить» разрывы между разреженными сплэтами:
      // сплошная передняя поверхность-окклюдер перекрывает фон, и фоновые точки в промежутках больше не просвечивают.
      const grow = this._selGrowPx != null ? this._selGrowPx : (this._selDepthMode === 0 ? 2.5 : 4.0);
      gl.uniform1f(this._pickU.uGrow, grow);
      const cb=this._clipBounds();gl.uniform1f(this._pickU.uClipOn,this._clipActive()?1:0);if(cb){gl.uniform3fv(this._pickU.uClipMin,cb.mn);gl.uniform3fv(this._pickU.uClipMax,cb.mx);}
      gl.bindVertexArray(this._pickVao);
      this._drawPickPoints(bo);
      gl.bindVertexArray(null);
      const px = new Uint32Array(w * h);
      gl.readPixels(x, y, w, h, gl.RED_INTEGER, gl.UNSIGNED_INT, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, cw, ch); gl.useProgram(this.prog);
      const out = new Set();
      const testPoly = poly && typeof window !== 'undefined' && window.PCEdit;
      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) {
          const id = px[j * w + i]; if (!id) continue;
          if (testPoly && !window.PCEdit.pointInPolygon([x + i + 0.5, y + j + 0.5], poly)) continue;
          out.add(id - 1);
        }
      }
      return out;
    }
    // Область выделения в пикселях фреймбуфера (Y снизу вверх), + полигон для лассо.
    _selRegionDev(kind) {
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const sx = this.canvas.width / rect.width, sy = this.canvas.height / rect.height;
      const toDev = (cx, cy) => [(cx - rect.left) * sx, this.canvas.height - (cy - rect.top) * sy];
      if (kind === 'lasso') {
        if (!this._lasso || this._lasso.length < 3) return null;
        const poly = this._lasso.map(p => toDev(p[0], p[1]));
        let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
        for (const p of poly) { if (p[0] < minx) minx = p[0]; if (p[0] > maxx) maxx = p[0]; if (p[1] < miny) miny = p[1]; if (p[1] > maxy) maxy = p[1]; }
        return { bbox: { x: minx, y: miny, w: maxx - minx, h: maxy - miny }, poly };
      }
      if (!this._selStart || !this._selCur) return null;
      const a = toDev(this._selStart[0], this._selStart[1]); const b = toDev(this._selCur[0], this._selCur[1]);
      return { bbox: { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]), h: Math.abs(a[1] - b[1]) }, poly: null };
    }
    // Шаг 3 пайплайна: 3D-кластеризация (Euclidean/DBSCAN) — отбрасывает оторванный фон.
    // Работает на ВСЕХ путях (GPU-pick и CPU-фолбэк), поэтому латает утечку фона даже на LOD/octree.
    _clusterFront(idxArr, proj, bandOverride) {
      const mode = this._selDepthMode == null ? 0 : this._selDepthMode;
      if (mode >= 2 || this._selThrough) return idxArr; // насквозь — не чистим
      if (typeof window === 'undefined' || !window.PCEdit || !window.PCEdit.clusterFront) return idxArr;
      const bo = this.base && this.base[0]; if (!bo || !bo.pos) return idxArr;
      const arr = Array.isArray(idxArr) ? idxArr : Array.from(idxArr);
      if (arr.length < 24) return arr;
      const bb = this.bbox; let diag = 8;
      if (bb) { const w = bb.mx[0] - bb.mn[0], h = bb.mx[1] - bb.mn[1], dp = bb.mx[2] - bb.mn[2]; diag = Math.sqrt(w * w + h * h + dp * dp) || 8; }
      // Радиус связности r ≈ шаг скана (по умолчанию ~5 см), но масштабируется от размера облака.
      let voxel = bo._spacing ? bo._spacing * 3 : diag * 0.006;
      voxel = Math.min(Math.max(voxel, diag * 0.002), diag * 0.05);
      // Допуск по глубине за передним кластером: тонко (режим 0) или шире (режим 1).
      const band = (bandOverride != null && bandOverride > 0) ? bandOverride : (mode === 0 ? Math.min(Math.max(diag * 0.01, 0.05), 0.25) : Math.min(Math.max(diag * 0.05, 0.4), 3));
      try {
        return window.PCEdit.clusterFront(bo.pos, arr, { depth: proj && proj.depth, voxel, band });
      } catch (e) { console.warn('clusterFront → без кластеризации', e); return arr; }
    }
    // Сводит «сырой» выбор (по 2D-контуру, насквозь) к видимым точкам согласно режиму глубины.
    _resolveVisibleSelection(raw, proj, kind) {
      const mode = this._selDepthMode == null ? 0 : this._selDepthMode;
      if (mode >= 2 || this._selThrough) return raw; // насквозь — весь луч
      try {
        const region = this._selRegionDev(kind);
        if (region) {
          const vis = this._gpuVisibleSet(region.bbox, region.poly);
          if (vis && vis.size) {
            // Ограничиваем видимый набор точками, чьи ЦЕНТРЫ реально попали в рамку/лассо (raw):
            // раздутые окклюдеры латают глубину, но их сплэты «заезжают» за границу выделения,
            // из-за чего цеплялись точки чуть за контуром. Пересечение с raw убирает краевой
            // перезахват и НЕ возвращает эффект «насквозь» (фон в зазорах перекрыт по глубине).
            const rawSet = (raw instanceof Set) ? raw : new Set(raw);
            const visIn = [];
            vis.forEach(i => { if (rawSet.has(i)) visIn.push(i); });
            const baseVis = visIn.length ? visIn : Array.from(vis); // фолбэк, если пересечение пусто
            if (mode === 0) {
              // Whole near object, not only the visible skin: from the front surface
              // back to the first depth gap (before the wall). Thresholds ABSOLUTE (from spacing), not scene size.
              const dep = proj.depth;
              const bo0 = this.base && this.base[0];
              const sp0 = (bo0 && bo0._spacing > 0) ? bo0._spacing : 0.02;
              const gapTh0 = Math.max(sp0 * 8, 0.2);
              const maxBand0 = Math.max(sp0 * 30, 0.6);
              let front0 = Infinity;
              for (let k = 0; k < baseVis.length; k++) { const d = dep[baseVis[k]]; if (d === d && d < front0) front0 = d; }
              if (!(front0 < Infinity)) return this._clusterFront(baseVis, proj);
              const ds0 = [];
              for (let k = 0; k < raw.length; k++) { const d = dep[raw[k]]; if (d === d && d >= front0 - sp0) ds0.push(d); }
              ds0.sort(function (a, b) { return a - b; });
              let cut0 = front0 + maxBand0, prev0 = front0;
              for (let k = 0; k < ds0.length; k++) { const d = ds0[k]; if (d - prev0 > gapTh0) { cut0 = prev0; break; } prev0 = d; if (d - front0 >= maxBand0) { cut0 = front0 + maxBand0; break; } }
              const set0 = new Set(baseVis);
              for (let k = 0; k < raw.length; k++) { const i = raw[k]; const d = dep[i]; if (d === d && d >= front0 - sp0 && d <= cut0) set0.add(i); }
              return this._clusterFront(Array.from(set0), proj, (cut0 - front0) + sp0);
            } // строго видимая поверхность + очистка оторванного фона
            // режим «с запасом»: видимое + тонкий слой сразу за ЛОКАЛЬНОЙ видимой поверхностью.
            // Раньше брали один глобальный ближний край (nearFront) на всё выделение — на наклонных/
            // протяжённых поверхностях это захватывало лишнее. Теперь строим локальную карту ближней
            // глубины по видимым точкам (baseVis) в экранных ячейках и добавляем точку, если её глубина
            // не дальше локального фронта + band (per-pixel допуск глубины). Пустая ячейка — фолбэк на глобальный фронт.
            const depth = proj.depth, xy = proj.xy;
            const bb = this.bbox; let diag = 8;
            if (bb) { const w = bb.mx[0] - bb.mn[0], h = bb.mx[1] - bb.mn[1], dp = bb.mx[2] - bb.mn[2]; diag = Math.sqrt(w * w + h * h + dp * dp) || 8; }
            const band = Math.min(Math.max(diag * 0.03, 0.6), 3);
            const gw = 64, gh = 64; // экранная сетка ближней глубины (NDC → ячейки)
            const cellIdx = (x, y) => {
              let gx = ((x + 1) * 0.5 * gw) | 0; let gy = ((1 - (y + 1) * 0.5) * gh) | 0;
              if (gx < 0) gx = 0; else if (gx >= gw) gx = gw - 1;
              if (gy < 0) gy = 0; else if (gy >= gh) gy = gh - 1;
              return gy * gw + gx;
            };
            const near = new Float32Array(gw * gh); near.fill(Infinity);
            let globalNear = Infinity;
            for (let k = 0; k < baseVis.length; k++) {
              const i = baseVis[k]; const d = depth[i]; if (d !== d) continue;
              if (d < globalNear) globalNear = d;
              const x = xy[i * 2], y = xy[i * 2 + 1]; if (x < -1 || x > 1 || y < -1 || y > 1) continue;
              const ci = cellIdx(x, y); if (d < near[ci]) near[ci] = d;
            }
            const set = new Set(baseVis);
            for (let k = 0; k < raw.length; k++) {
              const i = raw[k]; const d = depth[i]; if (d !== d) continue;
              let ln = near[cellIdx(xy[i * 2], xy[i * 2 + 1])];
              if (!(ln < Infinity)) ln = globalNear; // в пустой ячейке — глобальный фронт (безопасный фолбэк)
              if (d <= ln + band) set.add(i);
            }
            return this._clusterFront(Array.from(set), proj);
          }
        }
      } catch (e) { console.warn('GPU visible-select → CPU fallback', e); }
      return this._clusterFront(this._visibleFilter(raw, proj), proj); // запасной путь (CPU z-буфер) + кластеризация
    }
    // Ограничивает выбор ближним слоем по глубине (чтобы рамка/лассо не захватывали точки «насквозь»).
    // Оставляет только реально видимые точки (не перекрытые ближней поверхностью) — как «Segment visible»
    // в CloudCompare/Potree. Строим экранный z-буфер по спроецированным точкам и берём то, что впереди, а не «насквозь».
    _visibleFilter(idx, proj) {
      const mode = this._selDepthMode == null ? 0 : this._selDepthMode; // 0 видимые точно / 1 видимые с запасом / 2 насквозь
      if (mode >= 2 || this._selThrough || !idx || !idx.length || !proj || !proj.xy || !proj.depth) return idx;
      const xy = proj.xy, depth = proj.depth, n = proj.count | 0;
      const rect = this.canvas.getBoundingClientRect();
      const cw = Math.max(1, rect.width), ch = Math.max(1, rect.height);
      const cellPx = 4; // размер ячейки z-буфера в пикселях
      const gw = Math.max(1, Math.ceil(cw / cellPx)), gh = Math.max(1, Math.ceil(ch / cellPx));
      const grid = new Float32Array(gw * gh); grid.fill(Infinity);
      const cellOf = (x, y) => {
        let gx = ((x * 0.5 + 0.5) * gw) | 0; let gy = ((1 - (y * 0.5 + 0.5)) * gh) | 0;
        if (gx < 0) gx = 0; else if (gx >= gw) gx = gw - 1;
        if (gy < 0) gy = 0; else if (gy >= gh) gy = gh - 1;
        return gy * gw + gx;
      };
      // Карта ближайшей глубины по ВСЕМ точкам (меньше = ближе к камере) — это передняя видимая поверхность.
      for (let i = 0; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1], d = depth[i];
        if (d !== d) continue; if (x < -1 || x > 1 || y < -1 || y > 1) continue;
        const ci = cellOf(x, y); if (d < grid[ci]) grid[ci] = d;
      }
      const bb = this.bbox; let diag = 8;
      if (bb) { const w = bb.mx[0] - bb.mn[0], h = bb.mx[1] - bb.mn[1], dp = bb.mx[2] - bb.mn[2]; diag = Math.sqrt(w * w + h * h + dp * dp) || 8; }
      // Допуск по глубине (толщина видимого слоя, метры): растёт с дистанцией (перспектива), но ограничен.
      const tolBase = mode === 0 ? 0.12 : 0.6;
      const tolMax = mode === 0 ? Math.min(Math.max(diag * 0.006, 0.12), 0.5) : Math.min(Math.max(diag * 0.04, 0.6), 3);
      const tolRel = mode === 0 ? 0.01 : 0.03;
      const out = [];
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k]; const x = xy[i * 2], y = xy[i * 2 + 1], d = depth[i];
        if (d !== d) continue;
        const near = grid[cellOf(x, y)];
        const tol = Math.min(tolMax, tolBase + d * tolRel);
        if (d <= near + tol) out.push(i); // точка — передняя в своём пикселе (не перекрыта)
      }
      return out.length ? out : idx;
    }
    _depthFilter(idx, depth) {
      const mode = this._selDepthMode == null ? 0 : this._selDepthMode; // 0 тонко / 1 шире / 2 насквозь
      if (mode >= 2 || this._selThrough || !idx || !idx.length || !depth) return idx;
      // Собираем валидные глубины выбранных точек и сортируем.
      const ds = [];
      for (let k = 0; k < idx.length; k++) { const d = depth[idx[k]]; if (d === d) ds.push(d); }
      if (!ds.length) return idx;
      ds.sort((a, b) => a - b);
      const bb = this.bbox; let diag = 8;
      if (bb) { const w = bb.mx[0] - bb.mn[0], h = bb.mx[1] - bb.mn[1], dp = bb.mx[2] - bb.mn[2]; diag = Math.sqrt(w * w + h * h + dp * dp) || 8; }
      // Робастный ближний край (2-й процентиль — отсекаем единичные выбросы у камеры).
      const dmin = ds[Math.floor(ds.length * 0.02)];
      // Ширина ближнего слоя (метры): тонко или шире, с ограничением по масштабу облака.
      const bandAbs = mode === 0 ? 0.4 : 1.4;
      const band = Math.min(Math.max(diag * (mode === 0 ? 0.015 : 0.05), bandAbs), diag * 0.5);
      // Обнаружение разрыва по глубине: если за ближним объектом есть пустота (напр. до стены), отсекаем дальний кластер.
      const gapTh = Math.max(band * 0.6, 0.15);
      let cutoff = dmin + band;
      let prev = dmin;
      for (let k = 0; k < ds.length; k++) {
        const d = ds[k]; if (d < dmin) continue;
        if (d - prev > gapTh) { cutoff = Math.min(cutoff, prev); break; }
        prev = d;
        if (d - dmin >= band) break;
      }
      const out = [];
      for (let k = 0; k < idx.length; k++) { const i = idx[k]; const d = depth[i]; if (d === d && d <= cutoff) out.push(i); }
      return out.length ? out : idx;
    }
    // Режим глубины выделения: 0 = тонкий ближний слой, 1 = слой шире, 2 = насквозь (весь луч).
    setSelectDepthMode(mode) { mode = mode | 0; if (mode < 0) mode = 0; if (mode > 2) mode = 2; this._selDepthMode = mode; this._selThrough = (mode >= 2); this.render(); return mode; }
    setSelectThrough(on) { this.setSelectDepthMode(on ? 2 : 0); return this._selThrough; }
    setSelectDepth(frac) { this._selDepthFrac = Math.max(0.005, Math.min(1, Number(frac) || 0.04)); return this._selDepthFrac; }
    // Расширение точек-окклюдеров в pick-проходе (px). Больше = агрессивнее «латает» разрывы разреженного облака.
    setSelectGrowPx(px) { const v = Number(px); this._selGrowPx = (v >= 0 && v <= 20) ? v : null; return this._selGrowPx; }
    _rectToNDC() {
      const rect = this.canvas.getBoundingClientRect();
      const toNDC = (cx, cy) => [(cx - rect.left) / rect.width * 2 - 1, 1 - (cy - rect.top) / rect.height * 2];
      const a = toNDC(this._selStart[0], this._selStart[1]); const b = toNDC(this._selCur[0], this._selCur[1]);
      return { x0: a[0], y0: a[1], x1: b[0], y1: b[1] };
    }
    _finishMarquee(additive, subtract) {
      if (typeof window === 'undefined' || !window.PCEdit) return;
      const proj = this._projectBase(); const rect = this._rectToNDC();
      const raw = window.PCEdit.selectByRect(proj.xy, proj.count, rect);
      const idx = this._clipFilter(this._resolveVisibleSelection(raw, proj, 'rect'));
      const add = additive || (this._selAccumulate && !subtract);
      let set;
      if (subtract) { set = new Set(this._sel || []); for (const i of idx) set.delete(i); }
      else { set = (add && this._sel) ? this._sel : new Set(); for (const i of idx) set.add(i); }
      this._sel = set; this._buildSelHighlight();
      if (typeof this.onEditSelect === 'function') this.onEditSelect(this._sel.size);
    }
    _buildSelHighlight() {
      const bo = this.base && this.base[0];
      if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
      if (!bo || !this._sel || !this._sel.size) { this.render(); return; }
      const P = bo.pos; const total = this._sel.size;
      // НЕ строим миллионы маркеров — иначе экран заливается квадратами и всё виснет.
      const MAXH = 250000;
      const stride = total > MAXH ? Math.ceil(total / MAXH) : 1;
      const cap = Math.min(total, MAXH);
      const pos = new Float32Array(cap * 3);
      let j = 0, c = 0;
      this._sel.forEach(function (i) { if ((c++ % stride) !== 0) return; if (j >= cap) return; pos[j * 3] = P[i * 3]; pos[j * 3 + 1] = P[i * 3 + 1]; pos[j * 3 + 2] = P[i * 3 + 2]; j++; });
      const posOut = (j === cap) ? pos : pos.subarray(0, j * 3);
      const selSize = Math.min((bo._ptMax || 6) + 1, 7); // компактные маркеры
      const o = this._makeObj({ id: null, points: true, pos: posOut, col: null, pointSize: selSize, color: hex2rgb('#e5484d'), status: 'none' });
      o._spacing = 0; o._ptMax = selSize; o._isSel = true;
      this._selObj = o; this.render();
    }
    /** Предпросмотр точек, которые будут удалены (красные маркеры поверх облака). pos — Float32Array xyz; ≤ 400 тыс. маркеров (остальные прореживаются равномерно). */
    previewPoints(pos, opts) {
      this.clearPreview(true);
      const total = pos ? (pos.length / 3) | 0 : 0; if (!total) { this.render(); return 0; }
      const MAXP = 400000, stride = total > MAXP ? Math.ceil(total / MAXP) : 1, cap = Math.ceil(total / stride), out = new Float32Array(cap * 3);
      let j = 0; for (let i = 0; i < total; i += stride) { out[j * 3] = pos[i * 3]; out[j * 3 + 1] = pos[i * 3 + 1]; out[j * 3 + 2] = pos[i * 3 + 2]; j++; }
      const size = Math.min(Math.max(9, (opts && opts.size) || 0), 14);
      const o = this._makeObj({ id: null, points: true, pos: j === cap ? out : out.subarray(0, j * 3), col: null, pointSize: size, color: hex2rgb((opts && opts.color) || '#ff3b4a'), status: 'none' });
      o._spacing = 0; o._ptMax = size; o._isSel = true; o._isPreview = true;
      this._prevObj = o; this.render(); return j;
    }
    clearPreview(silent) { if (this._prevObj) { this._delObjs([this._prevObj]); this._prevObj = null; if (!silent) this.render(); } }
    clearSelection() { this._sel = new Set(); if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; } if (typeof this.onEditSelect === 'function') this.onEditSelect(0); this.render(); }
    selectionCount() { return this._sel ? this._sel.size : 0; }
    invertSelection() {
      const bo = this.base && this.base[0]; if (!bo || typeof window === 'undefined' || !window.PCEdit) return;
      const n = bo.pos.length / 3; this._sel = new Set(window.PCEdit.invertSelection(this._sel || new Set(), n)); this._buildSelHighlight();
      if (typeof this.onEditSelect === 'function') this.onEditSelect(this._sel.size);
    }
    deleteSelection() { return this._applyEdit(false); }
    cropToSelection() { return this._applyEdit(true); }
    // Принудительное удаление ВСЕХ выделенных точек без защиты конструктива и без
    // латания дыр — отдельный режим обрезки для удаления ненужного мусора.
    deleteSelectionForce() {
      const wasProtect = this._planeProtect, wasHoleFill = this._holeFill;
      this._planeProtect = false; this._holeFill = false;
      try { return this._applyEdit(false); }
      finally { this._planeProtect = wasProtect; this._holeFill = wasHoleFill; this._lastProtectRemoved = 0; }
    }
    _pushRemovedEditUndo(result, addedFill) {
      if (!result || !result.removedPos || !result.removedPos.length) return false;
      const removedAttributes = Object.assign({}, result.removedAttributes || {});
      EDIT_POINT_ATTRIBUTES.forEach(function (key) {
        const cap = key.charAt(0).toUpperCase() + key.slice(1);
        if (!removedAttributes[key] && result['removed' + cap]) removedAttributes[key] = result['removed' + cap];
      });
      (this._undo = this._undo || []).push({
        removedPos: result.removedPos, removedCol: result.removedCol || null,
        removedAttributes: removedAttributes, addedFill: addedFill | 0
      });
      if (this._undo.length > 6) this._undo.shift();
      return true;
    }
    _pushSnapshotEditUndo(bo) {
      if (!bo || !bo.pos) return false;
      const attrs = _editAttrsFor(this, bo);
      (this._undo = this._undo || []).push({
        pos: bo.pos, col: bo.col || null, intensity: attrs.intensity, classification: attrs.classification,
        snapshot: true
      });
      if (this._undo.length > 6) this._undo.shift();
      return true;
    }
    _editCloudInput(bo) {
      return Object.assign({ pos: bo.pos, col: bo.col || null }, _editAttrsFor(this, bo));
    }
    _loadEditedResult(result, bo) {
      const attrs = {};
      EDIT_POINT_ATTRIBUTES.forEach(function (key) { attrs[key] = result && result[key] || null; });
      this.loadCloud(Object.assign({
        pos: result.pos, col: result.col || null, count: result.pos.length / 3,
        spacing: (bo && bo._spacing) || 0
      }, attrs), { preserveView: true });
    }
    _applyEdit(keep) {
      const bo = this.base && this.base[0]; if (!bo || !this._sel || !this._sel.size || typeof window === 'undefined' || !window.PCEdit) return 0;
      if (!keep && this._planeProtect && window.PCEdit.protectFloorLocal) {
        // v1051: защита конструктива только через ТОЧНУЮ ЛОКАЛЬНУЮ подгонку плоскостей
        // вокруг выделения (пол/стены/потолок рядом с объектом). Глобальные RANSAC-
        // плоскости убраны из ручного удаления: на большой сцене (>100 м) малая ошибка
        // нормали давала сдвиг в десятки см — защита то «не спасала» дальние стены, то «намертво»
        // блокировала удаление мусора в воздухе, лежавшего вблизи плоскости.
        const beforeN = this._sel.size; let sel = Array.from(this._sel); const sp = bo._spacing || 0;
        try { const k = window.PCEdit.protectFloorLocal({ pos: bo.pos }, sel, { spacing: sp, maxPlanes: 8, protTol: (this._protectWidthM > 0 ? this._protectWidthM : undefined), minFrac: (this._protectMinFrac > 0 ? this._protectMinFrac : undefined), smart: (this._smartProtect === false ? false : true) }); if (Array.isArray(k)) sel = k; } catch (e) {}
        this._lastProtectRemoved = Math.max(0, beforeN - sel.length);
        this._sel = new Set(sel); if (!this._sel.size) { this._buildSelHighlight(); if (typeof this.onEditSelect === "function") this.onEditSelect(0); return 0; }
      } else { this._lastProtectRemoved = 0; }
      const cur = Object.assign({ pos: bo.pos, col: bo.col || null }, _editAttrsFor(this, bo));
      const r = keep ? window.PCEdit.keepByIndices(cur, this._sel) : window.PCEdit.deleteByIndices(cur, this._sel);
      // Латание дыр на защищённых плоскостях (пол/стены) после удаления объекта (человек/мебель).
      let addedFill = 0;
      if (!keep && this._holeFill && this._planeProtect && this._planes && this._planes.length && r.removedPos && r.removedPos.length && window.PCEdit.fillPlaneHoles) {
        try {
          const sp2 = bo._spacing || 0;
          const fr = window.PCEdit.fillPlaneHoles({ pos: r.pos, col: r.col }, this._planes, r.removedPos, { step: sp2 > 0 ? sp2 : undefined });
          if (fr && fr.added) {
            const np = new Float32Array(r.pos.length + fr.addedPos.length); np.set(r.pos, 0); np.set(fr.addedPos, r.pos.length);
            let nc = r.col;
            if (r.col && fr.addedCol) { nc = new r.col.constructor(r.col.length + fr.addedCol.length); nc.set(r.col, 0); nc.set(fr.addedCol, r.col.length); }
            r.pos = np; r.col = nc; addedFill = fr.added;
            EDIT_POINT_ATTRIBUTES.forEach(function (key) {
              if (!r[key]) return;
              const expanded = new r[key].constructor(r[key].length + fr.added);
              expanded.set(r[key], 0);
              r[key] = expanded; // synthetic fill points are intentionally unclassified/zero-intensity
            });
          }
        } catch (e) { console.warn('fillPlaneHoles', e); }
      }
      // Компактный undo: храним ТОЛЬКО удалённые точки + число синтетических точек-заплаток (для отката).
      this._pushRemovedEditUndo(r, addedFill);
      this._sel = new Set(); if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
      this.loadCloud(Object.assign({ pos: r.pos, col: r.col, count: r.pos.length / 3, spacing: (bo && bo._spacing) || 0 },
        r.intensity ? { intensity: r.intensity } : {}, r.classification ? { classification: r.classification } : {}), { preserveView: true });
      if (typeof this.onEditSelect === 'function') this.onEditSelect(0);
      if (typeof this.onEditChange === 'function') this.onEditChange(r.pos.length / 3);
      return r.removed;
    }
    undoEdit() {
      if (!this._undo || !this._undo.length) return false;
      const prev = this._undo.pop();
      if (prev && prev.classificationEdit) {
        const bo = this.base && this.base[0];
        const current = this._classificationLabels;
        const n = bo && bo.pos ? Math.floor(bo.pos.length / 3) : 0;
        const indices = prev.indices;
        const hasSnapshot = prev.previousLabels instanceof Uint8Array && prev.previousLabels.length === n;
        const hasDelta = indices && prev.previousValues && prev.previousValues.length === indices.length;
        if (!bo || !current || current.length !== n ||
            (prev.hadClassification && !hasSnapshot && !hasDelta)) {
          this._undo.push(prev);
          return false;
        }
        if (prev.hadClassification) {
          let restored;
          if (hasSnapshot) {
            restored = prev.previousLabels;
          } else {
            restored = new Uint8Array(current);
            for (let i = 0; i < indices.length; i++) {
              if (indices[i] >= n) { this._undo.push(prev); return false; }
              restored[indices[i]] = prev.previousValues[i];
            }
          }
          if (!this.applyClassificationLabels(restored)) { this._undo.push(prev); return false; }
          this._lastClassificationPromise = this._persistClassificationAsset(
            this._classificationLabels,
            'manual LAS/ASPRS class assignment (undo)',
            { undo: true, restoredPointCount: prev.changedPointCount || indices.length },
            { restoredPointCount: prev.changedPointCount || indices.length },
            prev.target
          );
        } else {
          if (!this.clearClassificationLabels()) { this._undo.push(prev); return false; }
          this._lastClassificationPromise = this._persistClassificationClear(prev.target);
        }
        return true;
      }
      const bo = this.base && this.base[0];
      let pos, col, restoredAttrs = {};
      if (prev.removedPos) {
        // Возвращаем удалённые точки обратно (порядок для облака не важен).
        let curPos = bo ? bo.pos : new Float32Array(0);
        let curCol = bo ? (bo.col || null) : null;
        const currentAttrs = _editAttrsFor(this, bo);
        const af = (prev.addedFill | 0);
        if (af > 0) {
          curPos = curPos.subarray(0, Math.max(0, curPos.length - af * 3));
          if (curCol) curCol = curCol.subarray(0, Math.max(0, curCol.length - af * 3));
          EDIT_POINT_ATTRIBUTES.forEach(function (key) { currentAttrs[key] = _removeTail(currentAttrs[key], af); });
        }
        const rp = prev.removedPos, rc = prev.removedCol || null;
        pos = new Float32Array(curPos.length + rp.length);
        pos.set(curPos, 0); pos.set(rp, curPos.length);
        if (curCol && rc) { col = new curCol.constructor(curCol.length + rc.length); col.set(curCol, 0); col.set(rc, curCol.length); } else { col = null; }
        EDIT_POINT_ATTRIBUTES.forEach(function (key) {
          const removed = (prev.removedAttributes && prev.removedAttributes[key]) || null;
          const joined = _concatPointAttribute(currentAttrs[key], removed);
          if (joined) restoredAttrs[key] = joined;
        });
      } else if (prev.pos) {
        pos = prev.pos; col = prev.col || null;
        EDIT_POINT_ATTRIBUTES.forEach(function (key) { if (prev[key]) restoredAttrs[key] = prev[key]; });
        if (prev.srcXform !== undefined) this._srcXform = prev.srcXform;
        if (prev.crsWkt !== undefined) this._srcCrs = prev.crsWkt;
      } else { return false; }
      this._sel = new Set(); if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
      this.loadCloud(Object.assign({ pos: pos, col: col, count: pos.length / 3, spacing: (bo && bo._spacing) || 0 }, restoredAttrs), { preserveView: true });
      if (typeof this.onEditSelect === 'function') this.onEditSelect(0);
      if (typeof this.onEditChange === 'function') this.onEditChange(pos.length / 3);
      return true;
    }
    canUndo() { return !!(this._undo && this._undo.length); }
    getEditedCloud() {
      const bo = this.base && this.base[0]; if (!bo) return null;
      if (bo._stream) { this._streamBlock('сохранение и экспорт облака', true); return null; }   // ревизия 16: все точки лежат только в видеопамяти
      return { pos: bo.pos, col: bo.col || null, intensity:this._intensityValues||null, classification:this._classificationLabels||null };
    }
    getSourceCloud() {
      const c = this.getEditedCloud(); if (!c || !c.pos) return null;
      const tr = this._srcXform, meta = Object.assign({}, this._srcMeta || {});
      if (tr && tr.t && tr.t.length >= 3) meta.srcXform = { axis:tr.axis, t:Array.prototype.slice.call(tr.t,0,3).map(Number) };
      else delete meta.srcXform;
      if (this._srcCrs) meta.crsWkt = this._srcCrs; else delete meta.crsWkt;
      if (this._srcUnits) meta.units = this._srcUnits; else delete meta.units;
      if (this._attributeWarnings && this._attributeWarnings.length) meta.attributeWarnings = this._attributeWarnings.slice();
      else delete meta.attributeWarnings;
      const n = c.pos.length / 3;
      if (!tr || !tr.t || tr.t.length < 3) return { pos:c.pos, col:c.col||null, intensity:c.intensity||null,
        classification:c.classification||null, count:n, meta:meta };
      const p = new Float64Array(n * 3), t = tr.t;
      if (tr.axis === 'zup') for (let i = 0; i < n; i++) { p[i*3] = c.pos[i*3] + t[0]; p[i*3+1] = -c.pos[i*3+2] + t[1]; p[i*3+2] = c.pos[i*3+1] + t[2]; }
      else for (let i = 0; i < n; i++) { p[i*3] = c.pos[i*3] + t[0]; p[i*3+1] = c.pos[i*3+1] + t[1]; p[i*3+2] = c.pos[i*3+2] + t[2]; }
      return { pos:p, col:c.col||null, intensity:c.intensity||null, classification:c.classification||null, count:n, meta:meta };
    }
    // Чистка шума/выбросов прямо в приложении (без Python) через воксельный фильтр плотности.
    cleanInApp(opts) {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || typeof window === 'undefined' || !window.PCEdit || !window.PCEdit.cleanVoxelDensity) return 0;
      const o = Object.assign({}, opts || {});
      if (o.voxel == null && bo._spacing > 0) o.voxel = bo._spacing * (o.voxelFactor || 3);
      const r = this._applyEditOp(function (sub) { return window.PCEdit.cleanVoxelDensity(sub, o); });
      if (!r || !r.removed) return 0;
      this._pushRemovedEditUndo(r, 0);
      this._sel = new Set(); if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
      this._loadEditedResult(r, bo);
      if (typeof this.onEditSelect === 'function') this.onEditSelect(0);
      if (typeof this.onEditChange === 'function') this.onEditChange(r.pos.length / 3);
      return r.removed;
    }

    // Удаление ОТСОЕДИНЁННЫХ кластеров (летающий мусор / отдельные объекты), не только шум.
    cleanClustersInApp(opts) {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || typeof window === 'undefined' || !window.PCEdit || !window.PCEdit.cleanClusters) return 0;
      const o = Object.assign({}, opts || {});
      if (o.voxel == null && bo._spacing > 0) o.voxel = bo._spacing * (o.connect || 4);
      const r = this._applyEditOp(function (sub) { return window.PCEdit.cleanClusters(sub, o); });
      if (!r || !r.removed) return 0;
      this._pushRemovedEditUndo(r, 0);
      this._sel = new Set(); if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
      this._loadEditedResult(r, bo);
      if (typeof this.onEditSelect === 'function') this.onEditSelect(0);
      if (typeof this.onEditChange === 'function') this.onEditChange(r.pos.length / 3);
      return r.removed;
    }

    cleanIslandsInApp(opts) {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || typeof window === 'undefined' || !window.PCEdit || !window.PCEdit.cleanClusters) return 0;
      const n = bo.pos.length / 3;
      const o = Object.assign({}, opts || {});
      const factor = o.voxelFactor || 2;
      if (o.voxel == null && bo._spacing > 0) o.voxel = bo._spacing * factor;
      if (o.minClusterPts == null) o.minClusterPts = Math.max(120, Math.round(n * 0.0003));
      let r = this._applyEditOp(function (sub) { return window.PCEdit.cleanClusters(sub, o); });
      if (!r) return 0;
      // v1048: второй микропроход убирает одиночные «мушки», которые остаются
      // после удаления островков (они примыкают к большому кластеру, поэтому
      // выживают при связном анализе). Тесный радиус (≈2·шаг) + минимум соседей:
      // изолированные точки удаляются, а поверхности (пол/стены/фасад) — нет.
      let curPos = r.pos, curCol = r.col, remPos = r.removedPos || null, remCol = r.removedCol || null, remN = r.removed | 0;
      let curIntensity = r.intensity || null, curClassification = r.classification || null;
      let removedAttributes = Object.assign({}, r.removedAttributes || {});
      if (!this._clipActive() && o.despeckle !== false && window.PCEdit.cleanRadiusOutliers && curPos && curPos.length && bo._spacing > 0) {
        const rr = window.PCEdit.cleanRadiusOutliers({
          pos: curPos, col: curCol || null, intensity: curIntensity, classification: curClassification
        }, { radius: bo._spacing * (o.despeckleRadius || 3), minNeighbors: (o.despeckleMinN || 1) });
        if (rr && rr.removed && rr.removed <= n * (o.despeckleMaxFrac || 0.03)) {
          curPos = rr.pos; curCol = rr.col; curIntensity = rr.intensity || null; curClassification = rr.classification || null; remN += rr.removed | 0;
          if (rr.removedPos && rr.removedPos.length) {
            if (remPos && remPos.length) { const m = new Float32Array(remPos.length + rr.removedPos.length); m.set(remPos, 0); m.set(rr.removedPos, remPos.length); remPos = m; } else { remPos = rr.removedPos; }
            if (remCol && remCol.length && rr.removedCol && rr.removedCol.length) { const mc = new remCol.constructor(remCol.length + rr.removedCol.length); mc.set(remCol, 0); mc.set(rr.removedCol, remCol.length); remCol = mc; } else if (rr.removedCol && rr.removedCol.length && !(remCol && remCol.length)) { remCol = rr.removedCol; }
            const nextRemoved = rr.removedAttributes || {};
            EDIT_POINT_ATTRIBUTES.forEach(function (key) {
              const left = removedAttributes[key] || null, right = nextRemoved[key] || null;
              if (left && right) removedAttributes[key] = _concatPointAttribute(left, right);
              else if (right) removedAttributes[key] = right;
            });
          }
        }
      }
      if (remN <= 0) return 0;
      r = Object.assign({}, r, { pos: curPos, col: curCol, intensity: curIntensity, classification: curClassification,
        removed: remN, removedPos: remPos, removedCol: remCol, removedAttributes: removedAttributes });
      EDIT_POINT_ATTRIBUTES.forEach(function (key) {
        const cap = key.charAt(0).toUpperCase() + key.slice(1);
        if (removedAttributes[key]) r['removed' + cap] = removedAttributes[key];
      });
      this._pushRemovedEditUndo(r, 0);
      this._sel = new Set(); if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
      this._loadEditedResult(r, bo);
      if (typeof this.onEditSelect === 'function') this.onEditSelect(0);
      if (typeof this.onEditChange === 'function') this.onEditChange(curPos.length / 3);
      return remN;
    }

    cleanAutoInApp(opts) {
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || typeof window === 'undefined' || !window.PCEdit || !window.PCEdit.cleanAuto) return null;
      const o = Object.assign({}, opts || {});
      if (o.voxel == null && bo._spacing > 0) o.voxel = bo._spacing * (o.voxelFactor || 3);
      const r = this._applyEditOp(function (sub) { return window.PCEdit.cleanAuto(sub, o); });
      if (!r) return null;
      if (r.removed) this._pushRemovedEditUndo(r, 0);
      if (r.removed) {
        this._sel = new Set(); if (this._selObj) { this._delObjs([this._selObj]); this._selObj = null; }
        this._loadEditedResult(r, bo);
        if (typeof this.onEditSelect === 'function') this.onEditSelect(0);
        if (typeof this.onEditChange === 'function') this.onEditChange(r.pos.length / 3);
      }
      return { removed: r.removed | 0, passes: r.passes | 0, breakdown: r.breakdown || null };
    }
    setHoleFill(on) { this._holeFill = !!on; return this._holeFill; }
    setSmartClean(on) { on = !!on; this._smartClean = on; if (on) { this.setSelectDepthMode(1); this.setPlaneProtect(true); this._holeFill = true; } else { this._holeFill = false; } return on; }
    detectFloorWalls(opts){var bo=this.base&&this.base[0];if(!bo||!bo.pos||typeof window==='undefined'||!window.PCEdit||!window.PCEdit.detectPlanes)return [];this._planes=window.PCEdit.detectPlanes(bo.pos,bo.pos.length/3,Object.assign({maxPlanes:8,minFrac:0.02,tol:(bo._spacing>0?Math.max(bo._spacing*6,0.10):undefined)},opts||{}));return this._planes;}
    setPlaneProtect(on){this._planeProtect=!!on;if(this._planeProtect&&!(this._planes&&this._planes.length))this.detectFloorWalls();return this._planeProtect;}
    getPlaneProtect(){return !!this._planeProtect;}
    setProtectWidth(mm){var v=parseFloat(mm);this._protectWidthM=(isFinite(v)&&v>0)?v/1000:0;return this._protectWidthM;}
    getProtectWidth(){return (this._protectWidthM>0?this._protectWidthM*1000:0);}
    setProtectMinFrac(f){var v=parseFloat(f);this._protectMinFrac=(isFinite(v)&&v>0)?v:0;return this._protectMinFrac;}
    getProtectMinFrac(){return (this._protectMinFrac>0?this._protectMinFrac:0);}
    setSmartProtect(on){this._smartProtect=(on!==false);return this._smartProtect;}
    getSmartProtect(){return this._smartProtect!==false;}
    _pickIndex(cx,cy){var bo=this.base&&this.base[0];if(!bo||!bo.pos)return -1;var hit=this._pick(cx,cy);if(!hit||!hit.point)return -1;if(hit.index!=null&&hit.index>=0)return hit.index|0;var P=bo.pos,n=P.length/3;var px=hit.point[0],py=hit.point[1],pz=hit.point[2];var best=-1,bd=Infinity;var step=n>1500000?Math.ceil(n/1500000):1;for(var i=0;i<n;i+=step){var dx=P[i*3]-px,dy=P[i*3+1]-py,dz=P[i*3+2]-pz;var d=dx*dx+dy*dy+dz*dz;if(d<bd){bd=d;best=i;}}return best;}
    magicWandAt(cx,cy){var bo=this.base&&this.base[0];if(!bo||!bo.pos||!window.PCEdit||!window.PCEdit.magicWand)return 0;var seed=this._pickIndex(cx,cy);if(seed<0)return 0;var sp=bo._spacing||0;var voxel=sp>0?sp*2:undefined;var planes=null;if(this._planeProtect){if(!(this._planes&&this._planes.length))this.detectFloorWalls();planes=this._planes;}var idx=window.PCEdit.magicWand(seed,bo.pos,bo.pos.length/3,{voxel:voxel,planes:planes});this._sel=new Set(this._clipFilter(idx));this._buildSelHighlight();if(typeof this.onEditSelect==='function')this.onEditSelect(this._sel.size);this.render();return this._sel.size;}
    selectColorAt(cx,cy,tol){var bo=this.base&&this.base[0];if(!bo||!bo.pos||!bo.col||!window.PCEdit||!window.PCEdit.selectByColor)return 0;var seed=this._pickIndex(cx,cy);if(seed<0)return 0;var c=bo.col;var scaled=(c[seed*3]<=1.0001&&c[seed*3+1]<=1.0001&&c[seed*3+2]<=1.0001);var sRGB=[c[seed*3],c[seed*3+1],c[seed*3+2]].map(function(v){return scaled?v*255:v;});var idx=window.PCEdit.selectByColor(c,bo.pos.length/3,sRGB,{tol:tol||40});this._sel=new Set(this._clipFilter(idx));this._buildSelHighlight();if(typeof this.onEditSelect==='function')this.onEditSelect(this._sel.size);this.render();return this._sel.size;}
    selectSphereAt(cx,cy,radius){var bo=this.base&&this.base[0];if(!bo||!bo.pos||!window.PCEdit||!window.PCEdit.selectBySphere)return 0;var hit=this._pick(cx,cy);if(!hit||!hit.point)return 0;var idx=window.PCEdit.selectBySphere(bo.pos,bo.pos.length/3,hit.point,radius||0.5);this._sel=new Set(this._clipFilter(idx));this._buildSelHighlight();if(typeof this.onEditSelect==='function')this.onEditSelect(this._sel.size);this.render();return this._sel.size;}
    selectSphere(center,radius){var bo=this.base&&this.base[0];if(!bo||!bo.pos||!window.PCEdit||!window.PCEdit.selectBySphere)return 0;this._sel=new Set(this._clipFilter(window.PCEdit.selectBySphere(bo.pos,bo.pos.length/3,center,radius)));this._buildSelHighlight();if(typeof this.onEditSelect==='function')this.onEditSelect(this._sel.size);this.render();return this._sel.size;}
    selectBox(mn,mx){var bo=this.base&&this.base[0];if(!bo||!bo.pos||!window.PCEdit||!window.PCEdit.selectByBox)return 0;this._sel=new Set(this._clipFilter(window.PCEdit.selectByBox(bo.pos,bo.pos.length/3,mn,mx)));this._buildSelHighlight();if(typeof this.onEditSelect==='function')this.onEditSelect(this._sel.size);this.render();return this._sel.size;}
    cleanSORInApp(opts) {
      var bo=this.base&&this.base[0];
      if(!bo||!bo.pos||typeof window==='undefined'||!window.PCEdit||!window.PCEdit.cleanStatisticalOutliers)return 0;
      var o=Object.assign({},opts||{});if(o.voxel==null&&bo._spacing>0)o.voxel=bo._spacing*3;
      var r=this._applyEditOp(function(sub){return window.PCEdit.cleanStatisticalOutliers(sub,o);});
      if(!r||!r.removed)return 0;
      this._pushRemovedEditUndo(r,0);this._sel=new Set();
      if(this._selObj){this._delObjs([this._selObj]);this._selObj=null;}
      this._loadEditedResult(r,bo);
      if(typeof this.onEditSelect==='function')this.onEditSelect(0);
      if(typeof this.onEditChange==='function')this.onEditChange(r.pos.length/3);
      return r.removed;
    }
    // v1046 — Phase 1: radius outlier removal (редкие «мушки», что пропускает SOR).
    cleanRadiusInApp(opts) {
      var bo=this.base&&this.base[0];
      if(!bo||!bo.pos||typeof window==='undefined'||!window.PCEdit||!window.PCEdit.cleanRadiusOutliers)return 0;
      var o=Object.assign({},opts||{});if(o.radius==null&&bo._spacing>0)o.radius=bo._spacing*(o.radiusFactor||5);
      var r=this._applyEditOp(function(sub){return window.PCEdit.cleanRadiusOutliers(sub,o);});
      if(!r||!r.removed)return 0;
      this._pushRemovedEditUndo(r,0);this._sel=new Set();
      if(this._selObj){this._delObjs([this._selObj]);this._selObj=null;}
      this._loadEditedResult(r,bo);
      if(typeof this.onEditSelect==='function')this.onEditSelect(0);
      if(typeof this.onEditChange==='function')this.onEditChange(r.pos.length/3);
      return r.removed;
    }
    // v1046 — Phase 1: noise filter по локальной плоскости (сглаживает «толщину» поверхностей).
    noiseFilterInApp(opts) {
      var bo=this.base&&this.base[0];
      if(!bo||!bo.pos||typeof window==='undefined'||!window.PCEdit||!window.PCEdit.noiseFilterLocalPlane)return 0;
      var o=Object.assign({},opts||{});if(o.voxel==null&&bo._spacing>0)o.voxel=bo._spacing*(o.voxelFactor||2);
      var r=this._applyEditOp(function(sub){return window.PCEdit.noiseFilterLocalPlane(sub,o);});
      if(!r||!r.removed)return 0;
      this._pushRemovedEditUndo(r,0);this._sel=new Set();
      if(this._selObj){this._delObjs([this._selObj]);this._selObj=null;}
      this._loadEditedResult(r,bo);
      if(typeof this.onEditSelect==='function')this.onEditSelect(0);
      if(typeof this.onEditChange==='function')this.onEditChange(r.pos.length/3);
      return r.removed;
    }
    // v1046 — Phase 2: реальное воксельное прореживание (сохраняется, не только дисплей).
    voxelDownsampleInApp(opts) {
      var bo=this.base&&this.base[0];
      if(!bo||!bo.pos||typeof window==='undefined'||!window.PCEdit||!window.PCEdit.voxelDownsample)return 0;
      var o=Object.assign({},opts||{});if(o.voxel==null&&bo._spacing>0)o.voxel=bo._spacing*(o.voxelFactor||2);
      var before=bo.pos.length/3;
      var r=this._applyEditOp(function(sub){return window.PCEdit.voxelDownsample(sub,o);});
      if(!r||!r.pos||!r.pos.length||r.removed<=0)return 0;
      this._pushSnapshotEditUndo(bo);this._sel=new Set();
      if(this._selObj){this._delObjs([this._selObj]);this._selObj=null;}
      this._loadEditedResult(r,bo);
      if(typeof this.onEditSelect==='function')this.onEditSelect(0);
      if(typeof this.onEditChange==='function')this.onEditChange(r.pos.length/3);
      return before-(r.pos.length/3);
    }
    // v1046 — Phase 2: горизонтальный/вертикальный срез (сечение).
    sliceKeepInApp(opts) {
      var bo=this.base&&this.base[0];
      if(!bo||!bo.pos||typeof window==='undefined'||!window.PCEdit||!window.PCEdit.sliceSection)return 0;
      var r=this._applyEditOp(function(sub){return window.PCEdit.sliceSection(sub,opts||{});});
      if(!r||!r.removed)return 0;
      this._pushRemovedEditUndo(r,0);this._sel=new Set();
      if(this._selObj){this._delObjs([this._selObj]);this._selObj=null;}
      this._loadEditedResult(r,bo);
      if(typeof this.onEditSelect==='function')this.onEditSelect(0);
      if(typeof this.onEditChange==='function')this.onEditChange(r.pos.length/3);
      return r.removed;
    }
    _classificationTarget() {
      let cloudInfo = null;
      try {
        const browserWindow = typeof window !== 'undefined' ? window : null;
        cloudInfo = browserWindow && browserWindow.MultiCloud && browserWindow.MultiCloud.getActive
          ? browserWindow.MultiCloud.getActive() : null;
      } catch (_) {}
      const cloudId = (cloudInfo && (cloudInfo.id || cloudInfo.path)) ||
        (this._cloudRecord && this._cloudRecord.sourceName) || 'active-cloud';
      const sourcePath = (cloudInfo && cloudInfo.path) ||
        (this._cloudRecord && this._cloudRecord.sourceName) || '';
      return { cloudId: String(cloudId), sourcePath: String(sourcePath || '') };
    }
    _persistClassificationAsset(labels, algorithm, parameters, counts, target) {
      const projectState = typeof window !== 'undefined' && window.BimProjectState;
      if (!projectState || typeof projectState.saveClassification !== 'function') {
        return Promise.resolve({ ok: false, error: 'classification_asset_storage_unavailable' });
      }
      const source = target || this._classificationTarget();
      const payload = {
        cloudId: source.cloudId,
        sourcePath: source.sourcePath,
        pointCount: labels.length,
        labels: labels,
        operation: String(algorithm).indexOf('manual LAS/ASPRS class assignment') === 0 ? 'cloud.classify.manual' : 'cloud.classify.structure',
        algorithm: algorithm,
        parameters: parameters || {},
        counts: counts || {},
        sourceTransform: this._srcXform || null,
        crsWkt: this._srcCrs || null
      };
      const self = this;
      return Promise.resolve().then(function () {
        return projectState.saveClassification(payload);
      }).catch(function (error) {
        const message = String(error && error.message || error);
        try {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('bim-project-classification-error', { detail: { error: message } }));
          }
        } catch (_) {}
        return { ok: false, error: message };
      });
    }
    _persistClassificationClear(target) {
      const projectState = typeof window !== 'undefined' && window.BimProjectState;
      if (!projectState || typeof projectState.clearClassification !== 'function') {
        return Promise.resolve({ ok: false, error: 'classification_asset_storage_unavailable' });
      }
      const source = target || this._classificationTarget();
      return Promise.resolve().then(function () {
        return projectState.clearClassification(source.cloudId);
      }).catch(function (error) {
        const message = String(error && error.message || error);
        try {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('bim-project-classification-error', { detail: { error: message } }));
          }
        } catch (_) {}
        return { ok: false, error: message };
      });
    }
    assignClassificationInApp(classCode) {
      const code = Number(classCode);
      if (!Number.isInteger(code) || code < 0 || code > 255) return { ok: false, error: 'invalid_class_code' };
      const bo = this.base && this.base[0];
      if (!bo || !bo.pos || !bo.pos.length) return { ok: false, error: 'cloud_not_loaded' };
      const n = Math.floor(bo.pos.length / 3);
      if (!Number.isSafeInteger(n) || n < 1 || n > 0xffffffff) return { ok: false, error: 'invalid_point_count' };
      const sourceCount = this._cloudRecord && Number(this._cloudRecord.sourceCount);
      if (this._octActive || this.lod || bo._lod || bo._lodBuild || this._decimatedFrom > 0) {
        return { ok: false, error: 'streaming_cloud_edit_not_supported' };
      }
      if (Number.isSafeInteger(sourceCount) && sourceCount > 0 && sourceCount !== n) {
        return { ok: false, error: 'partial_cloud_edit_not_supported' };
      }
      const prior = this._classificationLabels || null;
      if (prior && prior.length !== n) return { ok: false, error: 'classification_point_count_mismatch' };
      const selection = this._sel;
      if (!selection || typeof selection.forEach !== 'function' || !selection.size) {
        return { ok: false, error: 'no_selected_points' };
      }
      let changed = 0, validSelected = 0;
      selection.forEach(function (index) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= n) return;
        validSelected++;
        if ((prior ? prior[index] : 0) !== code) changed++;
      });
      if (!validSelected) return { ok: false, error: 'no_valid_selected_points' };
      if (!changed) return { ok: true, unchanged: true, changed: 0, classCode: code };
      // Store a sparse delta for small edits (4 bytes/index + 1 byte/value).
      // For dense edits, keep the old immutable label buffer instead; this is
      // substantially smaller than an index/value pair for every point.
      const storeDelta = !!prior && changed * 5 <= n;
      const indices = storeDelta ? new Uint32Array(changed) : null;
      const previousValues = storeDelta ? new Uint8Array(changed) : null;
      const next = prior ? new Uint8Array(prior) : new Uint8Array(n);
      let write = 0;
      selection.forEach(function (index) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= n || next[index] === code) return;
        if (indices) {
          indices[write] = index;
          previousValues[write] = next[index];
        }
        next[index] = code;
        write++;
      });
      if (write !== changed) return { ok: false, error: 'selection_changed_during_assignment' };
      if (!this.applyClassificationLabels(next)) return { ok: false, error: 'classification_apply_failed' };
      const target = this._classificationTarget();
      (this._undo = this._undo || []).push({
        classificationEdit: true,
        hadClassification: !!prior,
        indices: indices,
        previousValues: previousValues,
        previousLabels: prior && !storeDelta ? prior : null,
        changedPointCount: changed,
        target: target
      });
      if (this._undo.length > 6) this._undo.shift();
      const counts = { classCode: code, assignedPointCount: changed };
      this._lastClassificationPromise = this._persistClassificationAsset(
        this._classificationLabels,
        'manual LAS/ASPRS class assignment',
        { classCode: code, selectionCount: validSelected },
        counts,
        target
      );
      return { ok: true, changed: changed, classCode: code };
    }
    // v1046 — Phase 3: классификация конструктива и выделение выбранного класса для проверки.
    classifyInApp(opts){
      var bo=this.base&&this.base[0];
      if(!bo||!bo.pos||typeof window==='undefined'||!window.PCEdit||!window.PCEdit.classifyStructure)return null;
      var o=opts||{},res=window.PCEdit.classifyStructure({pos:bo.pos},o);
      if(!res||!res.labels)return null;
      if(!this.applyClassificationLabels(res.labels,o.selectClass))return null;
      this._lastClassificationPromise=this._persistClassificationAsset(
        this._classificationLabels,'RANSAC structural planes',o,res.counts);
      return res.counts;
    }
    // ---------- Пункт 4: потоковый octree с диска ----------
    // opts.index    — index.json из bim:buildOctree (узлы, bbox, hasColor, pointCount)
    // opts.fetchNode(key) -> Promise<{pos:Float32Array, col:Float32Array|null}>  (подгрузка с диска)
    setOctreeStream(opts) {
      opts = opts || {};
      if (!opts.index || typeof opts.fetchNode !== 'function' || typeof window === 'undefined' || !window.OctreeStore) return false;
      this.clearOctreeStream(); this._octAcc = null;
      // отключаем обычное облако/модель, чтобы не дублировать геометрию
      const cloudRecord=this._cloudRecord;this._setBase([]);this._cloudRecord=cloudRecord;
      this._octIndex = opts.index; this._octFetch = opts.fetchNode;
      this._octCache = new Map(); this._octFrame = 0; this._octActive = true;
      this._octFailures = new Map(); this._octLod = null; this._octSel = null; this._octInflight = 0; this._octStats = null; this._octQueue = null; this._octResPoints = 0; this._octPosBytes = 0; this._octMark = null;
      this._octHasColor = !!opts.index.hasColor;
      this._octHasIntensity = opts.index.hasIntensity === true;
      this._octHasClassification = opts.index.hasClassification === true;
      this._octFallbackColorMode = null;
      const requestedColorMode = this.getColorMode();
      if (!this.getAvailableColorModes().includes(requestedColorMode)) {
        this._octFallbackColorMode = requestedColorMode;
        this._cloudColorMode = 'rgb';
        this._ptElev = false;
      }
      const b = opts.index.bbox; if (b && b.mn && b.mx) this.bbox = { mn: b.mn.slice(), mx: b.mx.slice() };
      const c = this.bbox; const bw = c.mx[0] - c.mn[0], bh = c.mx[1] - c.mn[1], bd = c.mx[2] - c.mn[2];
      const area = 2 * (bw * bd + bw * bh + bd * bh) || 1; const diag = Math.sqrt(bw * bw + bh * bh + bd * bd) || 8;
      const pc = Math.max(1, Number(opts.index.pointCount) || 1);
      let spacing = Math.sqrt(area / Math.max(1, pc)); spacing = Math.min(spacing, diag * 0.02);
      this._octSpacing = spacing;
      this._octPtMax = pc > 6000000 ? 12 : (pc > 1500000 ? 16 : 20);
      // Поток LOD должен уважать настройку плотности просмотра. Бюджет,
      // равный размеру файла, отключал бы прореживание и мог перегрузить GPU,
      // особенно на больших облаках и в SwiftShader/интегрированной графике.
      const configuredBudget = Number(this._lodBudget);
      const safeBudget = Number.isFinite(configuredBudget) && configuredBudget >= 1
        ? Math.floor(configuredBudget)
        : 4000000;
      this._octBudget = Math.min(pc, safeBudget);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') { try { window.dispatchEvent(new CustomEvent('bim-octree-state', { detail: { active: true, total: pc } })); } catch (_) {} }
      if (!opts.preserveView) this._frame();
      this.render();
      return true;
    }
    setProfileSoft(on) { this._profileSoft = !!on; this.render(); return this._profileSoft; }
    setSoftSplatsForce(on) { this._softForce = !!on; if (on) { this._softSplatsFail = false; this._softSplats = true; } this.render(); return this._softForce; }
    softSplatsState() { return { soft: !!this._softSplats, force: !!this._softForce, fail: !!this._softSplatsFail, limit: this._softSplatsLimit || 0 }; }
    // r199 «Фото (Lixel)»: плоский энергосберегающий сплэт (без двойного затемнения кромки) — отдельный режим,
    // чтобы «Классический (r177)» и r195-вид не менялись.
    setSoftFlat(on) { this._softFlat = !!on; this.render(); return this._softFlat; }
    softFlatOn() { return !!this._softFlat; }
    // r201: soft-alpha AA — плоский цвет, кромка в alpha (BLEND). Сравнивается с текущим flat (alpha=1).
    setSoftAlpha(on) { this._softAlpha = !!on; this.render(); return this._softAlpha; }
    softAlphaOn() { return !!this._softAlpha; }
    // r199: экранное подавление цветового зерна (билатеральный 3×3 по готовому кадру). Только для «Фото»;
    // геометрию и глубину не трогает, поэтому края/силуэты остаются резкими.
    setPhotoSmooth(on) {
      on = !!on;
      if (on && !this._photoSmooth) { if (!this._edlReady) { try { this._edlInit(); } catch (e) { console.warn('photo smooth init failed', e); } } }
      this._photoSmooth = on && !!this._edlReady;
      this.render(); return this._photoSmooth;
    }
    photoSmoothOn() { return !!this._photoSmooth; }
    setPhotoSmoothStrength(v) { this._photoSmoothK = Math.max(0, Math.min(1, +v)); this.render(); return this._photoSmoothK; }
    // r199: отдельная (по умолчанию 0) сила подавления luma-выбросов. Резкость важнее: 0 = luma не трогаем.
    setPhotoLumaStrength(v) { this._photoSmoothYK = Math.max(0, Math.min(1, +v)); this.render(); return this._photoSmoothYK; }
    // r202: радиус luma-медианы: 1 = 3×3, 2 = разреженная 5×5 (9 отсчётов по радиусу 2).
    setPhotoMedianRadius(r) { this._photoMedianR = +r >= 2 ? 2 : 1; this.render(); return this._photoMedianR; }
  setPhotoHoleFill(on) { this._photoHoleFill = on !== false; this.render(); return this._photoHoleFill; }
    // r202: 1 — один композитный проход, 2 — chroma-denoise дважды (сильнее, luma-медиана один раз).
    setPhotoSmoothPasses(n) { this._photoSmoothPasses = (+n >= 2) ? 2 : 1; this.render(); return this._photoSmoothPasses; }
    setEdlThreshold(t) { const v = +t; if (isFinite(v)) this._edlTol = Math.max(0.005, Math.min(0.5, v)); this.render(); return this._edlTol; }
    // r220: радиус выборки EDL в пикселях — прямая аналогия EdlOutline в Lixel Studio (2.2 px).
    setEdlRadius(px) { const v = +px; if (isFinite(v)) this._edlRadius = Math.max(0.5, Math.min(8, v)); this.render(); return this._edlRadius; }
    // r222: резкость финального композита (unsharp по цвету с гейтом по глубине) — 0..1.5.
    setSharpen(v) { const n = +v; if (isFinite(n)) this._photoSharpen = Math.max(0, Math.min(1.5, n)); this.render(); return this._photoSharpen || 0; }
    getSharpen() { return this._photoSharpen || 0; }
    // r199: EDL как у Lixel (EdlOutline), но с порогом по глубине: контур только на реальных разрывах,
    // а не на каждой паре соседних точек. Сила 0.5–1.2, порог 0.03–0.05 м.
    setEdl(on, strength, tol) {
      if (strength != null && isFinite(+strength)) this._edlStrength = Math.max(0.05, Math.min(3, +strength));
      if (tol != null && isFinite(+tol)) this._edlTol = Math.max(0.005, Math.min(0.5, +tol));
      on = !!on;
      if (on && !this._edlReady) { try { this._edlInit(); } catch (e) { console.warn('EDL init failed', e); } }
      this._edl = on && !!this._edlReady;
      this.render(); return this._edl;
    }
    edlState() { return { on: !!this._edl, ready: !!this._edlReady, strength: this._edlStrength, tol: this._edlTol, radius: this._edlRadius }; }
    setPhotoSize(on) { this._photoSize = !!on; this.render(); return this._photoSize; }
    // r199: пределы размера сплэта для «Фото» — база 1.8…6 px (setMaxPointPx остаётся 5.0 для остальных профилей).
    setPhotoClamp(minPx, maxPx) {
      const a = +minPx, b = +maxPx;
      if (isFinite(a)) this._photoMinPx = Math.max(1.0, Math.min(4.0, a));
      if (isFinite(b)) this._photoMaxPx = Math.max(2.0, Math.min(8.0, b));
      this.render(); return { min: this._photoMinPx, max: this._photoMaxPx };
    }
    // r199: приоритет ближних/крупных кирпичей при ограниченном бюджете кадра (view-dependent плотность).
    setNearDensity(on) { this._nearDensity = !!on; this.render(); return this._nearDensity; }
    _softReset() { this._softSplatsFail = false; this._softPerfBad = 0; this._softSplats = !!(this._softSplatsLimit && this._softSplatsLimit > 0); }
    clearOctreeStream(restoreColorMode) {
      const gl = this.gl;
      if (this._octCache && gl) { this._octCache.forEach(e => { if (e.buf) { gl.deleteVertexArray(e.buf.vao); gl.deleteBuffer(e.buf.pb); if (e.buf.cb) gl.deleteBuffer(e.buf.cb); if (e.buf.ib) gl.deleteBuffer(e.buf.ib); if (e.buf.kb) gl.deleteBuffer(e.buf.kb); } }); }
      const fallback = this._octFallbackColorMode;
      this._octGeneration = (this._octGeneration || 0) + 1; this._octAcc = null;
      this._octCache = null; this._octIndex = null; this._octFetch = null; this._octActive = false;
      this._octFailures = null; this._octLod = null; this._octSel = null; this._octInflight = 0; this._octStats = null; this._octQueue = null; this._octResPoints = 0; this._octMark = null;
      if (this._octRT) { clearTimeout(this._octRT); this._octRT = 0; }
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') { try { window.dispatchEvent(new CustomEvent('bim-octree-state', { detail: { active: false } })); } catch (_) {} }
      this._octHasColor = false; this._octHasIntensity = false; this._octHasClassification = false;
      this._octFallbackColorMode = null;
      if (restoreColorMode !== false && fallback && this.getAvailableColorModes().includes(fallback)) {
        this._cloudColorMode = fallback;
        this._ptElev = fallback === 'elev';
      }
    }
    octreeActive() { return !!this._octActive; }
    _mkPtBuf(pos, col, intensity, classification, rgba, q) {
      const count = pos && pos.length / 3;
      // r9: позиции узла — либо Float32Array, либо Uint16Array внутри ящика узла (q = { off:[x,y,z], scale:[x,y,z] }): 6 байт вместо 12 на точку
      const quant = !!q && pos instanceof Uint16Array && Array.isArray(q.off) && Array.isArray(q.scale);
      if (!(pos instanceof Float32Array || quant) || !Number.isSafeInteger(count) || count < 1 ||
          (col && (!(col instanceof Float32Array) || col.length !== count * 3)) ||
          (rgba && (!(rgba instanceof Uint8Array) || rgba.length !== count * 4)) ||
          (intensity && (!(intensity instanceof Float32Array) || intensity.length !== count)) ||
          (classification && (!(classification instanceof Uint8Array) || classification.length !== count))) {
        throw new RangeError('octree node attribute arrays do not match the point count');
      }
      const gl = this.gl; const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const pb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pb); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(this.aPos); gl.vertexAttribPointer(this.aPos, 3, quant ? gl.UNSIGNED_SHORT : gl.FLOAT, false, 0, 0);
      let cb = null;
      if (col && this.aColor >= 0) { cb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cb); gl.bufferData(gl.ARRAY_BUFFER, col, gl.STATIC_DRAW); gl.enableVertexAttribArray(this.aColor); gl.vertexAttribPointer(this.aColor, 3, gl.FLOAT, false, 0, 0); }
      else if (rgba && this.aColor >= 0) { cb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cb); gl.bufferData(gl.ARRAY_BUFFER, rgba, gl.STATIC_DRAW); gl.enableVertexAttribArray(this.aColor); gl.vertexAttribPointer(this.aColor, 3, gl.UNSIGNED_BYTE, true, 4, 0); }
      let ib = null, kb = null;
      if (intensity && this.aIntensity >= 0) {
        ib = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, ib);
        gl.bufferData(gl.ARRAY_BUFFER, intensity, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.aIntensity);
        gl.vertexAttribPointer(this.aIntensity, 1, gl.FLOAT, false, 0, 0);
      }
      if (classification && this.aClassification >= 0) {
        kb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, kb);
        gl.bufferData(gl.ARRAY_BUFFER, classification, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(this.aClassification);
        gl.vertexAttribPointer(this.aClassification, 1, gl.UNSIGNED_BYTE, false, 0, 0);
      }
      gl.bindVertexArray(null);
      return {
        vao, pb, cb, ib, kb, count, q: quant ? { off: q.off.slice(0, 3), scale: q.scale.slice(0, 3) } : null,
        bytes: pos.byteLength + (col ? col.byteLength : 0) + (!col && rgba ? rgba.byteLength : 0) +
          (intensity ? intensity.byteLength : 0) +
          (classification ? classification.byteLength : 0)
      };
    }
    _recordOctreeNodeFailure(key, error) {
      if (!this._octFailures) this._octFailures = new Map();
      const previous = this._octFailures.get(key);
      const attempt = (previous && previous.attempt || 0) + 1;
      const retryInMs = Math.min(30000, 250 * Math.pow(2, Math.min(attempt - 1, 7)));
      const now = typeof this._octNow === 'function' ? this._octNow() : Date.now();
      const message = String(error && error.message || error || 'node read failed').slice(0, 256);
      this._octFailures.delete(key);
      this._octFailures.set(key, { attempt, retryAt: now + retryInMs });
      while (this._octFailures.size > 512) {
        this._octFailures.delete(this._octFailures.keys().next().value);
      }
      const detail = { key, attempt, retryInMs, error: message };
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' &&
          typeof CustomEvent === 'function') {
        try { window.dispatchEvent(new CustomEvent('bim-octree-node-error', { detail })); } catch (_) {}
      }
      return detail;
    }
    // Ревизия 9 (доработка): в покое рисуются ВСЕ точки файла (каждая точка лежит ровно в одном узле октодерева), при движении — доля точек
    // (авто под видеокарту или фиксированный процент). Потолок в покое задают только память видеокарты (узнаётся по ошибке OUT_OF_MEMORY) и
    // необязательный предел пользователя (setOctreeIdleLimit).
    _octBytesPerPoint() { return (this._octPosBytes || 12) + (this._octHasColor ? 4 : 0) + (this._octHasIntensity ? 4 : 0) + (this._octHasClassification ? 1 : 0); }
    _octVramCapPoints() { const b = this._octVramBytes; return b > 0 ? Math.max(1000000, Math.floor(b / this._octBytesPerPoint())) : Infinity; }
    _octFrameCap() {
      const total = Number(this._octIndex && this._octIndex.pointCount) || Infinity;
      let cap = Math.min(total, this._octVramCapPoints());
      if (this._octIdleLimit > 0) cap = Math.min(cap, this._octIdleLimit);
      if (this._octAll === false) cap = Math.min(cap, this._octBudget || Infinity, this._perfProfile === 'max' ? 60000000 : 30000000);
      return cap;
    }
    setOctreeMovePercent(p) { p = Number(p); this._octMovePct = p >= 100 ? 100 : (p > 0 ? p : 0); this.render(); return this._octMovePct; }
    setOctreeIdleLimit(n) { n = Number(n); this._octIdleLimit = n > 0 ? Math.floor(n) : 0; this.render(); return this._octIdleLimit; }
    setOctreeAllPoints(on) { this._octAll = on !== false; this.render(); return this._octAll; }
    // общие uniform-ы рисования узлов октодерева (потоковый кадр и накопительный кадр); возвращает базовый размер точки
    _octCloudUniforms() {
      const gl = this.gl;
      gl.uniform1f(this.u.uUnlit, 1); gl.uniform1f(this.u.uUseVColor, this._octHasColor ? 1 : 0);
      gl.uniform1f(this.u.uRound, this._roundPoints ? 1 : 0); gl.uniform1f(this.u.uAmbient, 1);
      // размер точки задаётся самим LOD (расстоянием между точками узла на экране), а не расстоянием до камеры
      gl.uniform1f(this.u.uAttenuate, 0); gl.uniform1f(this.u.uPtScale, 0);
      gl.uniform1f(this.u.uPtMin, 1.0); gl.uniform1f(this.u.uPtMax, this._octPtMax || 8.0);
      const basePt = this._cloudDisplay.pointSize || 1.4;
      gl.uniform1f(this.u.uPointSize, basePt);
      gl.uniform1f(this.u.uCloudPass, 1); gl.uniform1f(this.u.uElevMode, this._ptElev ? 1 : 0);
      const streamMode = this.getColorMode();
      const streamAttrMode = streamMode === 'intensity' ? 2 :
        streamMode === 'classification' ? 3 : 0;
      gl.uniform1f(this.u.uAttrMode, streamAttrMode);
      const cb = this._clipBounds(); gl.uniform1f(this.u.uClipOn, this._clipActive() ? 1 : 0); if (cb) { gl.uniform3fv(this.u.uClipMin, cb.mn); gl.uniform3fv(this.u.uClipMax, cb.mx); }
      if (!this._octHasColor) gl.uniform3fv(this.u.uColor, new Float32Array([0.82, 0.86, 0.93]));
      return basePt;
    }
    // ---------- Ревизия 12: накопительный кадр потока (все точки без потерь даже при малой видеопамяти) ----------
    // Пока камера стоит, облако дорисовывается ПОРЦИЯМИ в текстуру цвета/глубины (та же, что у кэша сцены): каждый кадр — узлы, которые
    // успели загрузиться и помещаются в бюджет времени (~14 мс), уже нарисованные узлы можно выгрузить из видеопамяти. Поэтому нехватка
    // видеопамяти не отбрасывает точки (раньше «рисуется сколько влезло»), а лишь растягивает сборку картинки на несколько кадров.
    // Когда всё нарисовано, любое событие (наведение, измерение, выделение) стоит только копирование текстуры + оверлей — облако не перерисовывается.
    setOctreeAccum(on) { this._octAccOff = on === false; this._octAcc = null; this.render(); return !this._octAccOff; }
    invalidateOctreeAccum() { this._octAcc = null; this.render(); }
    getOctreeAccum() { const a = this._octAcc; return a ? { active: true, remaining: a.remaining, nodes: a.n, drawnPoints: a.drawnPts, totalPoints: a.totalPts, frames: a.frames } : { active: false }; }
    _octAccUsable() { return !!(this._octActive && this._octCache && this._octIndex && this.cloudVisible !== false && !this._interacting && !this._octAccBroken && !this._octAccOff && window.OctreeStore && window.OctreeStore.selectLod); }
    _octAccKey(vp) {
      const D = this._cloudDisplay || {}, G = this._grade || {}, cb = this._clipActive() ? this._clipBounds() : null;
      return [vp.join(','), this.canvas.width, this.canvas.height, this._octGeneration, this._ptBright, this._ptElev ? 1 : 0, this.getColorMode(), this._roundPoints ? 1 : 0, this._ortho ? 1 : 0, this._fov, this.dist,
        D.pointSize, D.min, D.max, D.palette, D.opacity, D.hideOutside ? 1 : 0, G.on ? 1 : 0, G.exposure, G.contrast, G.saturation, G.gamma, G.tone, cb ? cb.mn.join(',') + ';' + cb.mx.join(',') : '', this._octPtMax, this._octAccRev | 0].join('|');
    }
    _octAccBegin(vp, key) {
      const gl = this.gl, OS = window.OctreeStore;
      if (!this._octLod) this._octLod = OS.prepareLod(this._octIndex);
      const lod = this._octLod, vh = gl.canvas.height || 600, focal = vh * 0.5 / Math.tan(this._fov / 2);
      const sel = OS.selectLod(lod, { vp, eye: this._eye(), f: focal, ortho: !!this._ortho, ppu: this._ortho ? focal / Math.max(1e-6, this.dist) : 0, tPx: 0.0001, budget: Infinity, maxNodes: lod.n }, {});
      const n = sel.n, keys = new Array(n), keySet = new Set();
      for (let i = 0; i < n; i++) { keys[i] = lod.keys[sel.ids[i]]; keySet.add(keys[i]); }
      this._octAccSeq = (this._octAccSeq | 0) + 1;
      return { id: this._octAccSeq, key, gen: this._octGeneration, lod, n, ids: Int32Array.from(sel.ids), sp: Float32Array.from(sel.sp), keys, keySet, flag: new Uint8Array(n),
        remaining: n, drawnPts: 0, drawnNodes: 0, totalPts: sel.points, fresh: true, frames: 0, slice: Math.max(2000000, this._octAccSliceBudget || 0, this._interPts || 0) };
    }
    _renderOctAcc() {
      const gl = this.gl;
      this._scInit();
      if (this._scW !== this.canvas.width || this._scH !== this.canvas.height) this._scResize();
      const vp = this._vp(); this._lastVP = vp;
      const key = this._octAccKey(vp);
      let acc = this._octAcc;
      if (!acc || acc.key !== key || acc.gen !== this._octGeneration) acc = this._octAcc = this._octAccBegin(vp, key);
      this._edlOnThisFrame = false; this._scRev = -1;
      let more = false;
      if (acc.remaining > 0) more = this._octAccSlice(acc, vp);
      // показ: копия накопленной картинки + оверлеи (маркеры, измерения, подсказки)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this._scProg); gl.bindVertexArray(this._scVao);
      gl.depthFunc(gl.ALWAYS); gl.depthMask(true);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this._scColTex); gl.uniform1i(this._scU.uCol, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this._scDepTex); gl.uniform1i(this._scU.uDep, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null); gl.depthFunc(gl.LESS); gl.activeTexture(gl.TEXTURE0);
      this._setFrameUniforms(vp);
      this._drawList(this.base.concat(this.overlay).concat(this.tour && this._stationObjs ? this._stationObjs : []).concat(this._selObj ? [this._selObj] : []).concat(this._prevObj ? [this._prevObj] : []).concat(this._hoverObj ? [this._hoverObj] : []).concat(this._hoverLines ? [this._hoverLines] : []));
      if (this.measuring && this._measLabels && this._measLabels.length) this._renderMeasLabels();
      if (more) this._queueFrame();
    }
    // Рисует очередную порцию узлов в накопительную текстуру; возвращает true, если есть готовые, но ещё не нарисованные узлы (нужен следующий кадр)
    _octAccSlice(acc, vp) {
      const gl = this.gl, lod = acc.lod, cache = this._octCache, self = this;
      const nowFn = () => (typeof self._octNow === 'function' ? self._octNow() : Date.now());
      const now0 = nowFn(), pn = (typeof performance !== 'undefined' && performance.now) ? () => performance.now() : nowFn, t0 = pn();
      this._octFrame++; acc.frames++;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._scFbo);
      if (acc.fresh) { gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); acc.fresh = false; }
      this._setFrameUniforms(vp);
      const basePt = this._octCloudUniforms();
      let drawn = 0, lastSize = basePt, qOn = false, more = false, minRetry = Infinity;
      const missing = [];
      for (let i = 0; i < acc.n; i++) {
        if (acc.flag[i]) continue;
        const key = acc.keys[i], e = cache.get(key);
        if (e && e.buf) {
          if (drawn >= acc.slice) { more = true; continue; }
          const buf = e.buf, id = acc.ids[i];
          // листья (у узла нет детей) при редком расположении на экране рисуются крупнее; внутренние узлы — обычным размером (их «дыры» закрывают дети)
          const size = lod.cs[id] === lod.cs[id + 1] ? Math.min(basePt * 2.5, Math.max(basePt, acc.sp[i] * 0.9)) : basePt;
          if (size !== lastSize) { gl.uniform1f(this.u.uPointSize, size); lastSize = size; }
          if (buf.q) { gl.uniform3f(this.u.uQScale, buf.q.scale[0], buf.q.scale[1], buf.q.scale[2]); gl.uniform3f(this.u.uQOff, buf.q.off[0], buf.q.off[1], buf.q.off[2]); qOn = true; }
          else if (qOn) { gl.uniform3f(this.u.uQScale, 1, 1, 1); gl.uniform3f(this.u.uQOff, 0, 0, 0); qOn = false; }
          gl.bindVertexArray(buf.vao); gl.drawArrays(gl.POINTS, 0, buf.count);
          acc.flag[i] = 1; acc.remaining--; acc.drawnPts += buf.count; acc.drawnNodes++; drawn += buf.count;
          e.drawnGen = acc.id; e.lastUsed = this._octFrame;
          continue;
        }
        if (e && e.loading) continue;
        const failure = this._octFailures && this._octFailures.get(key);
        if (failure && failure.retryAt > now0) { if (failure.retryAt < minRetry) minRetry = failure.retryAt; continue; }
        missing.push(key);
      }
      if (qOn) { gl.uniform3f(this.u.uQScale, 1, 1, 1); gl.uniform3f(this.u.uQOff, 0, 0, 0); }
      gl.uniform1f(this.u.uRound, 0); gl.uniform1f(this.u.uAttenuate, 0); gl.uniform1f(this.u.uPointSize, basePt); gl.bindVertexArray(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      // бюджет порции подстраиваем под скорость видеокарты: кадр ≈ 14 мс (профиль «Максимум» — 22 мс), интерфейс остаётся отзывчивым
      if (drawn > 0) {
        try {
          gl.finish();
          const ms = Math.max(0.3, pn() - t0), ppms = drawn / ms;
          this._octAccPpms = this._octAccPpms ? this._octAccPpms * 0.6 + ppms * 0.4 : ppms;
          this._octAccSliceBudget = acc.slice = Math.max(300000, Math.min(60000000, Math.round(this._octAccPpms * (this._perfProfile === 'max' ? 22 : 14))));
        } catch (_) {}
      }
      this._octQueue = missing;
      this._octPump(this._octGeneration);
      if (acc.remaining > 0 && !more && !missing.length && !(this._octInflight > 0) && minRetry < Infinity) {
        if (this._octAccRetryT) clearTimeout(this._octAccRetryT);
        this._octAccRetryT = setTimeout(() => { self._octAccRetryT = 0; if (self._octActive) self.render(); }, Math.max(30, minRetry - nowFn() + 5));
      }
      this._octStats = {
        nodes: acc.n, drawnNodes: acc.drawnNodes, points: acc.totalPts, drawn: acc.drawnPts, missing: missing.length,
        inflight: this._octInflight || 0, tPx: 0.0001, budget: Number(this._octIndex.pointCount) || 0, cap: Number(this._octIndex.pointCount) || 0, total: Number(this._octIndex.pointCount) || 0,
        resident: this._octResPoints || 0, movePct: this._octMovePct || 0, vramLimited: this._octVramBytes > 0, interacting: false,
        accumulating: acc.remaining > 0, accRemaining: acc.remaining
      };
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function' && (now0 - (this._octEvT || 0) > 250 || acc.remaining === 0)) {
        this._octEvT = now0;
        try { window.dispatchEvent(new CustomEvent('bim-octree-stats', { detail: Object.assign({}, this._octStats) })); } catch (_) {}
      }
      this._trimOctreeGpuCache(acc.keySet, acc.totalPts, acc.id);
      return more;
    }
    // Выбор узлов по экранной плотности (OctreeStore.selectLod). В покое порог плотности ~0 и бюджет = все точки: берутся все узлы в пирамиде видимости до листьев;
    // при движении — тот же выбор, ограниченный бюджетом (грубые узлы первыми, т. е. равномерная «доля» всего облака). Загрузка — очередь с ограниченным числом чтений.
    _drawOctree() {
      const gl = this.gl, OS = typeof window !== 'undefined' ? window.OctreeStore : null;
      if (!gl || !this._octActive || !OS || !OS.selectLod || !this._octCache) return;
      const M = this._lastVP || this._vp(); const eye = this._eye(); const self = this;
      const streamGeneration = this._octGeneration;
      this._octFrame++;
      if (!this._octLod) this._octLod = OS.prepareLod(this._octIndex);
      const lod = this._octLod;
      const vh = gl.canvas.height || 600;
      const focal = vh * 0.5 / Math.tan(this._fov / 2);
      const total = Number(this._octIndex && this._octIndex.pointCount) || 0;
      const cap = this._octFrameCap(), inter = !!this._interacting, allMode = this._octMovePct >= 100, pctMode = inter && this._octMovePct > 0 && !allMode;   // allMode (ревизия 14): при движении — тот же полный кадр, что и в покое
      let budget = cap;
      if (inter && !allMode) {
        const want = pctMode ? Math.round(Math.max(1, total) * this._octMovePct / 100) : (this._interPts ? Math.round(this._interPts) : 6000000);
        budget = Math.min(cap, Math.max(pctMode ? 1000 : 1500000, want));
      }
      const view = {
        vp: M, eye, f: focal, ortho: !!this._ortho, ppu: this._ortho ? focal / Math.max(1e-6, this.dist) : 0,
        tPx: (inter && !pctMode && !allMode) ? 1.7 : 0.0001, budget, maxNodes: (inter && !allMode) ? 6000 : 400000
      };
      const sel = OS.selectLod(lod, view, this._octSel || (this._octSel = {}));
      const basePt = this._octCloudUniforms();
      const selSet = new Set();
      const missing = [];
      const now0 = typeof this._octNow === 'function' ? this._octNow() : Date.now();
      const mark = (this._octMark && this._octMark.length >= lod.n) ? this._octMark : (this._octMark = new Uint8Array(lod.n));
      const ents = this._octEnts || (this._octEnts = []); ents.length = 0;
      for (let i = 0; i < sel.n; i++) {
        const id = sel.ids[i], key = lod.keys[id];
        selSet.add(key);
        const e = this._octCache.get(key);
        if (e && e.buf) { e.lastUsed = this._octFrame; ents.push(e); mark[id] = 1; } else ents.push(null);
      }
      let drawn = 0, drawnNodes = 0, lastSize = basePt, qOn = false;
      for (let i = 0; i < sel.n; i++) {
        const id = sel.ids[i], e = ents[i];
        if (e) {
          const buf = e.buf;
          // узел, у которого дети уже нарисованы, рисуется обычным размером; «передний край» (детей нет или ещё грузятся) — крупнее, чтобы не было «решета»
          let covered = false;
          for (let c = lod.cs[id]; c < lod.cs[id + 1]; c++) if (mark[lod.kids[c]]) { covered = true; break; }
          const size = covered ? basePt : Math.min(basePt * 2.5, Math.max(basePt, sel.sp[i] * 0.9));
          if (size !== lastSize) { gl.uniform1f(this.u.uPointSize, size); lastSize = size; }
          if (buf.q) { gl.uniform3f(this.u.uQScale, buf.q.scale[0], buf.q.scale[1], buf.q.scale[2]); gl.uniform3f(this.u.uQOff, buf.q.off[0], buf.q.off[1], buf.q.off[2]); qOn = true; }
          else if (qOn) { gl.uniform3f(this.u.uQScale, 1, 1, 1); gl.uniform3f(this.u.uQOff, 0, 0, 0); qOn = false; }
          gl.bindVertexArray(buf.vao); gl.drawArrays(gl.POINTS, 0, buf.count);
          drawn += buf.count; drawnNodes++;
          continue;
        }
        const key = lod.keys[id], c0 = this._octCache.get(key);
        if (c0 && c0.loading) continue;
        const failure = this._octFailures && this._octFailures.get(key);
        if (failure && failure.retryAt > now0) continue;
        missing.push(i);
      }
      for (let i = 0; i < sel.n; i++) mark[sel.ids[i]] = 0;
      if (qOn) { gl.uniform3f(this.u.uQScale, 1, 1, 1); gl.uniform3f(this.u.uQOff, 0, 0, 0); }
      // очередь загрузки: сначала грубые узлы (картинка появляется сразу и дорисовывается), внутри уровня — самые разреженные на экране
      missing.sort((a, b) => (lod.level[sel.ids[a]] - lod.level[sel.ids[b]]) || (sel.sp[b] - sel.sp[a]));
      this._octQueue = missing.map(i => lod.keys[sel.ids[i]]);
      this._octPump(streamGeneration);
      this._octStats = {
        nodes: sel.n, drawnNodes, points: sel.points, drawn, missing: missing.length,
        inflight: this._octInflight || 0, tPx: view.tPx, budget, cap, total,
        resident: this._octResPoints || 0, movePct: this._octMovePct || 0, vramLimited: this._octVramBytes > 0, interacting: inter
      };
      this._probeDrawn = (this._probeDrawn || 0) + drawn; this._probeTotal = (this._probeTotal || 0) + cap;
      // панель «Свойства облака» показывает, сколько точек на экране прямо сейчас (не чаще 4 раз в секунду)
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function' && now0 - (this._octEvT || 0) > 250) {
        this._octEvT = now0;
        try { window.dispatchEvent(new CustomEvent('bim-octree-stats', { detail: Object.assign({}, this._octStats) })); } catch (_) {}
      }
      gl.uniform1f(this.u.uRound, 0); gl.uniform1f(this.u.uAttenuate, 0); gl.bindVertexArray(null);
      this._trimOctreeGpuCache(selSet, sel.points);
    }
    getOctreeStats() { return this._octActive && this._octStats ? Object.assign({}, this._octStats) : null; }
    // запуск чтений из очереди: не больше 6 одновременно (3 при движении)
    _octPump(streamGeneration) {
      const q = this._octQueue; if (!q || !q.length || !this._octCache) return;
      const maxSlots = this._interacting ? 3 : 6;
      const now = typeof this._octNow === 'function' ? this._octNow() : Date.now();
      while (q.length && (this._octInflight || 0) < maxSlots) {
        const k = q.shift();
        if (this._octCache.has(k)) continue;
        const f = this._octFailures && this._octFailures.get(k);
        if (f && f.retryAt > now) continue;
        this._octStartFetch(k, streamGeneration);
      }
    }
    // перерисовка после загрузки узла: пока идёт массовая подгрузка — не чаще 4 раз в секунду (иначе каждый узел перерисовывал бы десятки миллионов точек)
    _octRenderSoon() {
      const nowFn = () => (typeof this._octNow === 'function' ? this._octNow() : Date.now());
      const now = nowFn(), busy = (this._octQueue && this._octQueue.length) || (this._octInflight > 0);
      const gap = (this._octAcc && this._octAcc.remaining > 0 && !this._interacting) ? 40 : 250;   // накопительный кадр дорисовывает только новые узлы — можно чаще
      if (!busy || now - (this._octLastR || 0) >= gap) { this._octLastR = now; this.render(); return; }
      if (this._octRT) return;
      const self = this;
      this._octRT = setTimeout(() => { self._octRT = 0; self._octLastR = nowFn(); if (self._octActive) self.render(); }, Math.max(10, gap - (now - (this._octLastR || 0))));
    }
    _octFreeBuf(buf) {
      const gl = this.gl; if (!gl || !buf) return;
      try { gl.deleteVertexArray(buf.vao); gl.deleteBuffer(buf.pb); if (buf.cb) gl.deleteBuffer(buf.cb); if (buf.ib) gl.deleteBuffer(buf.ib); if (buf.kb) gl.deleteBuffer(buf.kb); } catch (_) {}
    }
    // видеопамяти не хватило: запоминаем предел (чуть ниже того, что уже лежит в памяти) — дальше рисуется столько точек, сколько помещается
    _octOnOom(key, error) {
      let res = 0; if (this._octCache) this._octCache.forEach(e => { if (e && e.buf) res += Number(e.buf.bytes) || 0; });
      this._octVramBytes = Math.max(64 * 1048576, Math.floor(res * 0.85));
      this._octOom = (this._octOom | 0) + 1;
      const detail = { residentBytes: res, limitBytes: this._octVramBytes, points: this._octVramCapPoints() };
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        try { window.dispatchEvent(new CustomEvent('bim-octree-vram-limit', { detail })); } catch (_) {}
      }
      return this._recordOctreeNodeFailure(key, error);
    }
    _octStartFetch(k, streamGeneration) {
      const self = this;
      this._octCache.set(k, { buf: null, loading: true, lastUsed: this._octFrame });
      this._octInflight = (this._octInflight || 0) + 1;
      let settled = false;
      const settle = () => { if (!settled) { settled = true; if (self._octGeneration === streamGeneration) self._octInflight = Math.max(0, (self._octInflight || 0) - 1); } };
      Promise.resolve().then(function () { return self._octFetch(k); }).then(function (res) {
        settle();
        if (self._octGeneration !== streamGeneration || !self._octActive) return;
        const ent = self._octCache && self._octCache.get(k);
        if (!ent) return;
        try {
          const posArr = res && (res.pos16 || res.pos);
          if (!res || !posArr || !posArr.length) throw new Error('empty octree node response');
          const buf = self._mkPtBuf(posArr, res.col || null,
            res.intensity || null, res.classification || null, res.rgba || null, res.q || null);
          const gl = self.gl;
          if (gl && typeof gl.getError === 'function' && gl.getError() === (gl.OUT_OF_MEMORY || 0x0505)) {
            self._octFreeBuf(buf);
            const oe = new Error('GPU out of memory while uploading an octree node'); oe.oom = true; throw oe;
          }
          self._octPosBytes = buf.q ? 6 : 12;
          ent.buf = buf;
          if (self._octFailures) self._octFailures.delete(k);
        } catch (error) {
          if (self._octCache) self._octCache.delete(k);
          if (error && error.oom) self._octOnOom(k, error); else self._recordOctreeNodeFailure(k, error);
        } finally {
          const current = self._octCache && self._octCache.get(k);
          if (current === ent) {
            ent.loading = false;
            ent.lastUsed = self._octFrame;
          }
        }
        self._octPump(streamGeneration);
        self._octRenderSoon();
      }).catch(function (error) {
        settle();
        if (self._octGeneration !== streamGeneration || !self._octActive) return;
        if (self._octCache) self._octCache.delete(k);
        self._recordOctreeNodeFailure(k, error);
        self.render();
      });
    }
    _trimOctreeGpuCache(selSet, visiblePoints, accId) {
      const gl = this.gl, cache = this._octCache;
      if (!gl || !cache) return;
      const bytesPerPoint = this._octBytesPerPoint();
      const visibleBytes = Math.max(0, Number(visiblePoints) || 0) * bytesPerPoint;
      // Всё, что уже загружено, остаётся в видеопамяти (повороты камеры не перечитывают диск), пока не упрёмся в предел:
      // память видеокарты (по ошибке OUT_OF_MEMORY) или предел пользователя. Тогда вытесняются давно не виденные узлы.
      let resLimit = this._octVramBytes > 0 ? this._octVramBytes : Infinity;
      if (this._octIdleLimit > 0) resLimit = Math.min(resLimit, this._octIdleLimit * bytesPerPoint * 1.5);
      if (this._octAll === false) resLimit = Math.min(resLimit, Math.min(visibleBytes + 128 * 1024 * 1024, 512 * 1024 * 1024));
      let cacheLimitBytes = Math.max(visibleBytes, resLimit);
      // накопительный кадр: уже нарисованные узлы в видеопамяти не нужны — предел только по памяти видеокарты (OUT_OF_MEMORY) или мягкий 1 ГиБ
      if (accId) cacheLimitBytes = this._octVramBytes > 0 ? this._octVramBytes : (this._octSoftResBytes || 1073741824);
      let cachedBytes = 0, cachedPoints = 0;
      const evict = [];
      cache.forEach((entry, key) => {
        if (!entry || !entry.buf) return;
        const bytes = Number(entry.buf.bytes) ||
          (Number(entry.buf.count) || 0) *
            (12 + (entry.buf.cb ? 12 : 0) + (entry.buf.ib ? 4 : 0) + (entry.buf.kb ? 1 : 0));
        cachedBytes += bytes; cachedPoints += Number(entry.buf.count) || 0;
        if (!selSet.has(key) || (accId && entry.drawnGen === accId)) evict.push({ key, bytes, lastUsed: Number(entry.lastUsed) || 0 });
      });
      this._octResPoints = cachedPoints;
      if (cachedBytes <= cacheLimitBytes) return;
      evict.sort((a, b) => a.lastUsed - b.lastUsed);
      for (const item of evict) {
        if (cachedBytes <= cacheLimitBytes) break;
        const entry = cache.get(item.key);
        if (entry && entry.buf) {
          this._octFreeBuf(entry.buf);
          cache.delete(item.key);
          cachedBytes -= item.bytes;
          this._octResPoints = Math.max(0, (this._octResPoints || 0) - (Number(entry.buf.count) || 0));
        }
      }
    }
  }

  function cloudQuality(n) {
    n = n | 0;
    // Мелкие, чёткие точки как в CloudCompare (по умолчанию CC рисует точки ~1-2 px).
    // Раньше базовый размер был 3.2-5.8 px + потолок 22-42 px -> вблизи точки раздувались
    // в крупные квадраты и терялась детализация. Теперь размер мелкий и почти фиксированный.
    var pointSize = n > 1500000 ? 1.0 : (n > 400000 ? 1.1 : 1.2);   // r197: крупные облака — 1.0, не «жирные»
    var ptMax = n > 1500000 ? 4.0 : (n > 400000 ? 4.5 : 5.0);   // attenuation 1.5–5, без «жирного» 6
    return { pointSize: pointSize, ptMax: ptMax };
  }
  // Ревизия 16: облако, прочитанное частями (сотни млн точек), лежит только в видеопамяти, а на процессоре — лишь выборка. Операции, которым
  // нужны ВСЕ точки в оперативной памяти (выделение, правка, чистка, классы, сохранение), вместо падения возвращают нейтральный результат
  // и показывают сообщение (событие bim-stream-limit). Для облаков до 48 млн точек всё работает как раньше.
  (function guardStreamedCloud() {
    const P = Viewer3DGL.prototype;
    const guard = (names, neutral, what) => names.forEach(name => {
      const orig = P[name]; if (typeof orig !== 'function') return;
      P[name] = function () {
        const b = this.base && this.base[0];
        if (b && b._stream) { this._streamBlock(what); return typeof neutral === 'function' ? neutral.apply(this, arguments) : neutral; }
        return orig.apply(this, arguments);
      };
    });
    guard(['selectBox', 'selectSphere', 'selectSphereAt', 'selectColorAt', 'magicWandAt', 'selectInSlice', 'smartObjectAt', 'selectRegion'], 0, 'выделение точек');
    guard(['deleteSelection', 'cropToSelection', 'deleteSelectionForce', '_applyEdit'], 0, 'правка облака');
    guard(['_applyEditOp'], null, 'правка облака');
    guard(['cleanInApp', 'cleanClustersInApp', 'cleanIslandsInApp', 'cleanAutoInApp', 'cleanSORInApp', 'cleanRadiusInApp', 'noiseFilterInApp', 'voxelDownsampleInApp', 'sliceKeepInApp'], 0, 'чистка облака');
    guard(['classifyInApp', 'extractSelectionAsObject', 'extractRegionAsObject'], null, 'классификация и выделение объектов');
    guard(['detectFloorWalls'], function () { return []; }, 'поиск пола и стен');
    guard(['undoEdit', 'applyClassificationLabels'], false, 'правка облака');
    guard(['assignClassificationInApp'], function () { return { ok: false, error: 'cloud_streamed' }; }, 'классификация');
    guard(['invertSelection', '_finishMarquee'], undefined, 'выделение точек');
  })();
  if (typeof window !== 'undefined') window.Viewer3DGL = Viewer3DGL;
  if (typeof module !== 'undefined' && module.exports) module.exports = { Viewer3DGL: Viewer3DGL, cloudQuality: cloudQuality };
})();


