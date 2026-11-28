# -*- coding: utf-8 -*-
"""r220: PCL-equivalent cleanup (RadiusOutlierRemoval + MovingLeastSquares) at full density.

CLI (запуск из корня репозитория, PYTHONPATH с scipy при необходимости):
  # 1) RadiusOutlierRemoval (PCL RadiusOutlierRemoval): r=0.05 м, minN=8
  python tools/cloud-mls-clean.py filter --ply in.ply --out radar.ply --stats filter.stats.json
  # 2) MovingLeastSquares (PCL MovingLeastSquares, polynomial order 2): k=16, r=0.06 м
  python tools/cloud-mls-clean.py mls --ply radar.ply --out out.ply --stats mls.stats.json

Вход/выход: бинарный PLY xyz float32 + rgb uchar (формат приложения). На облаке 190 414 909
точек: фильтр ~9 мин, MLS ~25–30 мин (32 ГБ RAM, 6 воркеров). Тайлы 4 м, точный сбор кандидатов
по сетке 0.5 м, MLS по полиному 2-й степени с гауссовыми весами; цвет — гауссово среднее соседей
(sigma_color = 1 см), чтобы не размывать импосты.

Tiling: 4 m blocks on a 0.5 m fine grid.  For every block the candidate set is the
union of fine cells overlapping the block box expanded by the search radius; this is
exact for radius search (any neighbour of a core point is inside the expanded box).
Candidate oversampling is (4+2*0.5)^3/4^3 = 1.95x, memory ~0.7 GB per block.

Stages:
  filter : two passes
           1) remove-% of 3 parameter combos on a random sample (full-density neighbourhoods)
           2) full pass with the chosen combo -> radius-filtered PLY
  mls    : k=16, radius 0.06, quadratic MLS projection, Gaussian colour average,
           1 iteration -> PLY, written through an on-disk memmap (low RSS)

Outputs are Y-up (x=X, y=Z, z=-Y) binary little-endian PLY, xyz float32 + rgb uchar,
same layout as ours_full.ply.
"""
import argparse
import json
import math
import os
import struct
import sys
import time

import numpy as np
from scipy.spatial import cKDTree

PLY_DT = np.dtype([('x', '<f4'), ('y', '<f4'), ('z', '<f4'),
                   ('r', 'u1'), ('g', 'u1'), ('b', 'u1')])
PLY_HDR = ('ply\n'
           'format binary_little_endian 1.0\n'
           'comment r220 cleanup output; Y-up (x=X, y=Z, z=-Y); RGB uchar\n'
           'element vertex {n:012d}\n'
           'property float x\n'
           'property float y\n'
           'property float z\n'
           'property uchar red\n'
           'property uchar green\n'
           'property uchar blue\n'
           'end_header\n')

TILE = 4.0
FINE = 0.5


def log(*a):
    print(*a, flush=True)


def read_ply_header(path):
    with open(path, 'rb') as f:
        buf = b''
        while True:
            line = f.readline()
            if not line:
                raise RuntimeError('bad ply header ' + path)
            buf += line
            if line.strip() == b'end_header':
                break
    txt = buf.decode('ascii')
    n = int([l for l in txt.splitlines() if l.startswith('element vertex')][0].split()[-1])
    return n, len(buf)


def open_ply(path):
    n, off = read_ply_header(path)
    mm = np.memmap(path, dtype=PLY_DT, mode='r', offset=off, shape=(n,))
    return n, mm


def load_xyz(path):
    n, mm = open_ply(path)
    xyz = np.empty((n, 3), np.float32)
    for c, f in enumerate(('x', 'y', 'z')):
        xyz[:, c] = mm[f]
    del mm
    return xyz


def load_rgb(path, n=None):
    n2, mm = open_ply(path)
    rgb = np.empty((n2, 3), np.uint8)
    for c, f in enumerate(('r', 'g', 'b')):
        rgb[:, c] = mm[f]
    del mm
    return rgb


def write_ply(path, xyz, rgb, chunk=4_000_000):
    n = len(xyz)
    hdr = PLY_HDR.format(n=n).encode('ascii')
    out = np.empty(min(chunk, max(n, 1)), dtype=PLY_DT)
    t0 = time.time()
    with open(path, 'wb') as f:
        f.write(hdr)
        done = 0
        while done < n:
            c = min(chunk, n - done)
            o = out[:c]
            sl = slice(done, done + c)
            o['x'] = xyz[sl, 0]
            o['y'] = xyz[sl, 1]
            o['z'] = xyz[sl, 2]
            o['r'] = rgb[sl, 0]
            o['g'] = rgb[sl, 1]
            o['b'] = rgb[sl, 2]
            f.write(o.tobytes())
            done += c
    log('[write] %s n=%d bytes=%d (%.1fs)' % (path, n, os.path.getsize(path), time.time() - t0))


class SpatialIndex:
    """Fine 0.5 m grid + 4 m blocks, xyz in original point order."""

    def __init__(self, xyz, log=log):
        t0 = time.time()
        n = len(xyz)
        self.n = n
        mn = xyz.min(0).astype(np.float64)
        mx = xyz.max(0).astype(np.float64)
        self.mn = mn
        self.mx = mx
        self.F = FINE
        self.per = int(round(TILE / FINE))
        self.nx = max(1, int(math.ceil((mx[0] - mn[0]) / FINE)))
        self.ny = max(1, int(math.ceil((mx[1] - mn[1]) / FINE)))
        self.nz = max(1, int(math.ceil((mx[2] - mn[2]) / FINE)))
        self.ncell = self.nx * self.ny * self.nz
        self.bnx = max(1, int(math.ceil(self.nx / self.per)))
        self.bny = max(1, int(math.ceil(self.ny / self.per)))
        self.bnz = max(1, int(math.ceil(self.nz / self.per)))
        key = np.empty(n, np.int32)
        bkey = np.empty(n, np.int32)
        inv = 1.0 / FINE
        CH = 8_000_000
        for a in range(0, n, CH):
            b = min(n, a + CH)
            x = xyz[a:b, 0]
            y = xyz[a:b, 1]
            z = xyz[a:b, 2]
            ix = np.minimum(((x - mn[0]) * inv).astype(np.int32), self.nx - 1)
            iy = np.minimum(((y - mn[1]) * inv).astype(np.int32), self.ny - 1)
            iz = np.minimum(((z - mn[2]) * inv).astype(np.int32), self.nz - 1)
            key[a:b] = (ix * self.ny + iy) * self.nz + iz
            bkey[a:b] = ((ix // self.per) * self.bny + (iy // self.per)) * self.bnz + (iz // self.per)
        self.counts = np.bincount(key, minlength=self.ncell)
        self.offsets = np.empty(self.ncell + 1, np.int64)
        np.cumsum(self.counts, out=self.offsets[1:])
        self.offsets[0] = 0
        self.block_counts = np.bincount(bkey, minlength=self.bnx * self.bny * self.bnz)
        del bkey
        log('[index] grid %dx%dx%d (%d cells) blocks %dx%dx%d, %.1f%% occupied; ordering...'
            % (self.nx, self.ny, self.nz, self.ncell, self.bnx, self.bny, self.bnz,
               100.0 * np.count_nonzero(self.block_counts) / self.block_counts.size))
        self.order = np.argsort(key).astype(np.int32)
        del key
        self.blocks = np.nonzero(self.block_counts)[0]
        self.nb = self.blocks.size
        log('[index] n=%d sorted in %.1fs (max block %d pts)'
            % (n, time.time() - t0, int(self.block_counts.max())))

    def block_box(self, b):
        bk = int(b % self.bnz)
        bj = int((b // self.bnz) % self.bny)
        bi = int(b // (self.bnz * self.bny))
        T = TILE
        x0 = self.mn[0] + bi * T
        y0 = self.mn[1] + bj * T
        z0 = self.mn[2] + bk * T
        x1 = min(x0 + T, self.mx[0])
        y1 = min(y0 + T, self.mx[1])
        z1 = min(z0 + T, self.mx[2])
        return bi, bj, bk, x0, y0, z0, x1, y1, z1

    def gather(self, xyz, b, r):
        bi, bj, bk, x0, y0, z0, x1, y1, z1 = self.block_box(b)
        inv = 1.0 / self.F
        ix0 = max(0, int(math.floor((x0 - r - self.mn[0]) * inv)))
        ix1 = min(self.nx - 1, int(math.floor((x1 + r - self.mn[0]) * inv)))
        iy0 = max(0, int(math.floor((y0 - r - self.mn[1]) * inv)))
        iy1 = min(self.ny - 1, int(math.floor((y1 + r - self.mn[1]) * inv)))
        iz0 = max(0, int(math.floor((z0 - r - self.mn[2]) * inv)))
        iz1 = min(self.nz - 1, int(math.floor((z1 + r - self.mn[2]) * inv)))
        ny, nz = self.ny, self.nz
        fxx, fyy, fzz = np.meshgrid(np.arange(ix0, ix1 + 1), np.arange(iy0, iy1 + 1),
                                    np.arange(iz0, iz1 + 1), indexing='ij')
        cells = ((fxx * ny + fyy) * nz + fzz).ravel()
        a = self.offsets[cells]
        c = self.offsets[cells + 1] - a
        nz_mask = c > 0
        if not nz_mask.any():
            return np.empty(0, np.int32)
        cells = cells[nz_mask]
        a = a[nz_mask]
        c = c[nz_mask]
        parts = [self.order[s:s + cc] for s, cc in zip(a, c)]
        cand = parts[0] if len(parts) == 1 else np.concatenate(parts)
        dx = xyz[cand, 0]
        dy = xyz[cand, 1]
        dz = xyz[cand, 2]
        m = ((dx >= x0 - r) & (dx <= x1 + r) &
             (dy >= y0 - r) & (dy <= y1 + r) &
             (dz >= z0 - r) & (dz <= z1 + r))
        return cand[m]

    def gather_core(self, xyz, cand, b):
        bi, bj, bk, x0, y0, z0, x1, y1, z1 = self.block_box(b)
        dx = xyz[cand, 0]
        dy = xyz[cand, 1]
        dz = xyz[cand, 2]
        m = (dx >= x0) & (dx <= x1) & (dy >= y0) & (dy <= y1) & (dz >= z0) & (dz <= z1)
        return cand[m]


# ------------------------------------------------------------------ stage 1: filter
COMBOS = [(0.05, 8), (0.06, 10), (0.08, 12)]


def stage_filter(args):
    t0 = time.time()
    xyz = load_xyz(args.ply)
    n = len(xyz)
    log('[filter] loaded %s n=%d %.1fs' % (args.ply, n, time.time() - t0))
    si = SpatialIndex(xyz)

    # ---- pass 1: combos on a random sample (neighbourhoods are full density)
    m = min(args.sample, n)
    rng = np.random.default_rng(12345)
    sidx = np.sort(rng.choice(n, size=m, replace=False)).astype(np.int32)
    inv = 1.0 / FINE
    sx = xyz[sidx, 0]
    sy = xyz[sidx, 1]
    sz = xyz[sidx, 2]
    six = np.minimum(((sx - si.mn[0]) * inv).astype(np.int32), si.nx - 1)
    siy = np.minimum(((sy - si.mn[1]) * inv).astype(np.int32), si.ny - 1)
    siz = np.minimum(((sz - si.mn[2]) * inv).astype(np.int32), si.nz - 1)
    sper = si.per
    sbkey = ((six // sper) * si.bny + (siy // sper)) * si.bnz + (siz // sper)
    skey = (six * si.ny + siy) * si.nz + siz
    del six, siy, siz
    so = np.argsort(sbkey, kind='stable')
    sidx_s = sidx[so]
    sbkey_s = sbkey[so]
    sbcounts = np.bincount(sbkey_s, minlength=si.bnx * si.bny * si.bnz)
    sboff = np.empty(sbcounts.size + 1, np.int64)
    np.cumsum(sbcounts, out=sboff[1:])
    sboff[0] = 0
    del sbkey, skey, so
    dmax = np.full((m, 3), np.float32(np.inf))
    log('[filter] combo pass on %d sampled points' % m)
    t1 = time.time()
    done = 0
    maxr = max(r for r, _ in COMBOS)
    for ii, b in enumerate(si.blocks):
        sa, sb = int(sboff[b]), int(sboff[b + 1])
        if sb <= sa:
            continue
        cand = si.gather(xyz, b, maxr)
        if cand.size < 3:
            continue
        tree = cKDTree(xyz[cand].astype(np.float64))
        q = xyz[sidx_s[sa:sb]].astype(np.float64)
        for a0 in range(0, len(q), 400_000):
            d, _ = tree.query(q[a0:a0 + 400_000], k=12, workers=args.workers)
            d = d.astype(np.float32)
            base = sa + a0
            dmax[base:base + len(d), 0] = d[:, 7]    # 8th neighbour
            dmax[base:base + len(d), 1] = d[:, 9]    # 10th
            dmax[base:base + len(d), 2] = d[:, 11]   # 12th
        done += sb - sa
        if time.time() - t1 > 20:
            log('[filter] combo pass %d/%d sampled (%.0fs)' % (done, m, time.time() - t1))
            t1 = time.time()
    combo_res = []
    for j, (r, k) in enumerate(COMBOS):
        rem = float(np.mean(dmax[:, j] > r))
        combo_res.append(dict(radius=r, min_neighbors=k, removed_frac=round(rem, 6)))
        log('[filter] combo radius=%.2f minN=%d -> removed %.4f%%' % (r, k, 100 * rem))
    del dmax
    chosen = args.choose
    if chosen is None:
        # prefer the most aggressive combo (radius 0.05 / minN 8) while it removes <3 %;
        # fall back to the next one if it would eat more than that.
        chosen = len(COMBOS) - 1
        for j in range(len(COMBOS)):
            if combo_res[j]['removed_frac'] <= 0.03:
                chosen = j
                break
    r, k = COMBOS[chosen]
    log('[filter] chosen radius=%.2f minN=%d (combo %d)' % (r, k, chosen))
    del sidx, sidx_s, sbkey_s, sx, sy, sz

    # ---- pass 2: full pass
    keep = np.ones(n, bool)
    t1 = time.time()
    for ii, b in enumerate(si.blocks):
        cand = si.gather(xyz, b, r)
        core = si.gather_core(xyz, cand, b)
        if core.size == 0:
            continue
        if cand.size <= k:
            keep[core] = False
            continue
        tree = cKDTree(xyz[cand].astype(np.float64))
        for a0 in range(0, core.size, 400_000):
            cc = core[a0:a0 + 400_000]
            d, _ = tree.query(xyz[cc].astype(np.float64), k=k, workers=args.workers)
            keep[cc] = d[:, k - 1] <= r
        if time.time() - t1 > 20:
            log('[filter] full pass %d/%d blocks %.0fs keep=%d'
                % (ii + 1, si.nb, time.time() - t1, int(keep.sum())))
            t1 = time.time()
    nk = int(keep.sum())
    log('[filter] full pass done: kept %d / %d (removed %.4f%%) in %.1fs'
        % (nk, n, 100.0 * (n - nk) / n, time.time() - t0))
    del xyz
    # write kept cloud
    n2, mm = open_ply(args.ply)
    write_ply_masked(args.out, mm, keep)
    del mm
    stats = dict(points_in=n, points_out=nk, removed=n - nk,
                 removed_frac=round((n - nk) / n, 6), radius=r, min_neighbors=k,
                 combos=combo_res, sec=round(time.time() - t0, 1), tile=TILE, fine=FINE)
    with open(args.stats, 'w') as f:
        json.dump(stats, f, indent=1)
    log('[filter] stats ' + json.dumps(stats))


def write_ply_masked(path, mm, mask, chunk=4_000_000):
    """Stream a PLY keeping only mask==True (avoids materialising the full array)."""
    n = len(mask)
    nk = int(mask.sum())
    hdr = PLY_HDR.format(n=nk).encode('ascii')
    out = np.empty(chunk, dtype=PLY_DT)
    t0 = time.time()
    written = 0
    with open(path, 'wb') as f:
        f.write(hdr)
        for a in range(0, n, chunk):
            b = min(n, a + chunk)
            idx = np.nonzero(mask[a:b])[0] + a
            if idx.size == 0:
                continue
            o = out[:idx.size]
            o['x'] = mm['x'][idx]
            o['y'] = mm['y'][idx]
            o['z'] = mm['z'][idx]
            o['r'] = mm['r'][idx]
            o['g'] = mm['g'][idx]
            o['b'] = mm['b'][idx]
            f.write(o.tobytes())
            written += idx.size
    if written != nk:
        raise RuntimeError('masked write mismatch %d != %d' % (written, nk))
    log('[write] %s n=%d bytes=%d (%.1fs)' % (path, nk, os.path.getsize(path), time.time() - t0))


# ------------------------------------------------------------------ stage 2: MLS
def stage_mls(args):
    t0 = time.time()
    n, mm = open_ply(args.ply)
    xyz = np.empty((n, 3), np.float32)
    for c, f in enumerate(('x', 'y', 'z')):
        xyz[:, c] = mm[f]
    rgb = np.empty((n, 3), np.uint8)
    for c, f in enumerate(('r', 'g', 'b')):
        rgb[:, c] = mm[f]
    del mm
    log('[mls] loaded %s n=%d %.1fs' % (args.ply, n, time.time() - t0))
    si = SpatialIndex(xyz)

    r = args.radius
    sigma = r * 0.5
    k = args.k
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    tmp_xyz = args.out + '.tmp_xyz.npy'
    tmp_rgb = args.out + '.tmp_rgb.dat'
    xyz_out = np.memmap(tmp_xyz, dtype=np.float32, mode='w+', shape=(n, 3))
    rgb_out = np.memmap(tmp_rgb, dtype=np.uint8, mode='w+', shape=(n, 3))
    xyz_out[:] = xyz
    rgb_out[:] = rgb
    log('[mls] output memmap %s (%.2f GB) + %s (%.2f GB)'
        % (tmp_xyz, xyz_out.nbytes / 1e9, tmp_rgb, rgb_out.nbytes / 1e9))

    sigma_c = args.sigma_color
    two_s2 = 2.0 * sigma * sigma
    two_s2c = 2.0 * sigma_c * sigma_c
    t1 = time.time()
    processed = 0
    skipped = 0
    c0max = 0.0
    CH = args.chunk
    for ii, b in enumerate(si.blocks):
        cand = si.gather(xyz, b, r)
        core = si.gather_core(xyz, cand, b)
        if core.size == 0:
            continue
        cand_f32 = xyz[cand]
        tree = cKDTree(cand_f32.astype(np.float64))
        cand_rgb = rgb[cand]
        eye3 = np.eye(3, dtype=np.float32)
        eye6 = np.eye(6, dtype=np.float32)
        for a0 in range(0, core.size, CH):
            cc = core[a0:a0 + CH]
            p = xyz[cc]
            d, idx = tree.query(p.astype(np.float64), k=k, workers=args.workers,
                                distance_upper_bound=r)
            valid = d <= r
            nv = valid.sum(1)
            ok = nv >= 6
            if not ok.any():
                skipped += len(cc)
                continue
            dd = np.where(valid, d, 0.0).astype(np.float32)
            w = np.exp(-dd * dd / np.float32(two_s2)) * valid
            idxc = np.where(valid, idx, 0).astype(np.int64)
            NB = cand_f32[idxc]                      # float32 neighbours
            sw = np.maximum(w.sum(1), np.float32(1e-12))
            cen = np.einsum('nk,nki->ni', w, NB) / sw[:, None]
            rel0 = NB - p[:, None, :]
            rel = NB - cen[:, None, :]
            Cov = np.einsum('nk,nki,nkj->nij', w, rel, rel) / sw[:, None, None]
            Cov += np.float32(1e-12) * eye3
            _, V = np.linalg.eigh(Cov)
            nrm = V[:, :, 0]
            loc = np.einsum('nki,nij->nkj', rel0, V)
            u = loc[:, :, 1]
            vv = loc[:, :, 2]
            ww = loc[:, :, 0]
            A = np.empty((len(cc), k, 6), np.float32)
            A[:, :, 0] = 1.0
            A[:, :, 1] = u
            A[:, :, 2] = vv
            A[:, :, 3] = u * u
            A[:, :, 4] = u * vv
            A[:, :, 5] = vv * vv
            Aw = A * w[:, :, None]
            AtWA = np.einsum('nki,nkj->nij', Aw, A)
            AtWA += np.float32(1e-9) * eye6
            Atb = np.einsum('nki,nk->ni', Aw, ww)
            sol = np.linalg.solve(AtWA, Atb[..., None])[..., 0]
            c0 = sol[:, 0]
            c0 = np.clip(np.nan_to_num(c0, nan=0.0), -r, r)
            c0max = max(c0max, float(np.abs(c0).max()))
            proj = p + (c0[:, None] * nrm)
            # gaussian colour average with a tighter sigma (edge preserving)
            wc = np.exp(-dd * dd / np.float32(two_s2c)) * valid
            swc = np.maximum(wc.sum(1), np.float32(1e-12))
            NBc = cand_rgb[idxc].astype(np.float32)
            csum = np.einsum('nk,nkc->nc', wc, NBc)
            col = np.clip(np.rint(csum / swc[:, None]), 0, 255).astype(np.uint8)
            sel = np.nonzero(ok)[0]
            gidx = cc[sel]
            xyz_out[gidx] = proj[sel]
            rgb_out[gidx] = col[sel]
            processed += len(sel)
            skipped += len(cc) - len(sel)
        if time.time() - t1 > 30:
            log('[mls] %d/%d blocks %.0fs processed=%d skipped=%d'
                % (ii + 1, si.nb, time.time() - t1, processed, skipped))
            t1 = time.time()
    log('[mls] done processed=%d skipped=%d c0max=%.4f (%.1fs)'
        % (processed, skipped, c0max, time.time() - t0))
    xyz_out.flush()
    rgb_out.flush()
    del xyz_out, rgb_out
    # write PLY from memmaps
    xo = np.memmap(tmp_xyz, dtype=np.float32, mode='r', shape=(n, 3))
    ro = np.memmap(tmp_rgb, dtype=np.uint8, mode='r', shape=(n, 3))
    write_ply(args.out, xo, ro)
    del xo, ro
    try:
        os.remove(tmp_xyz)
        os.remove(tmp_rgb)
    except OSError:
        pass
    stats = dict(points=n, k=k, radius=r, sigma=sigma, sigma_color=sigma_c, order=2, iteration=1,
                 processed=processed, skipped=skipped, c0max_mm=round(c0max * 1000, 3),
                 sec=round(time.time() - t0, 1), tile=TILE, fine=FINE,
                 weight='exp(-d^2/(2*sigma^2)), sigma=radius/2',
                 colour='gaussian-weighted neighbour mean, sigma_color=1cm (edge preserving)')
    with open(args.stats, 'w') as f:
        json.dump(stats, f, indent=1)
    log('[mls] stats ' + json.dumps(stats))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='stage', required=True)
    f = sub.add_parser('filter')
    f.add_argument('--ply', required=True)
    f.add_argument('--out', required=True)
    f.add_argument('--stats', required=True)
    f.add_argument('--sample', type=int, default=20_000_000)
    f.add_argument('--choose', type=int, default=None)
    f.add_argument('--workers', type=int, default=6)
    m = sub.add_parser('mls')
    m.add_argument('--ply', required=True)
    m.add_argument('--out', required=True)
    m.add_argument('--stats', required=True)
    m.add_argument('--k', type=int, default=16)
    m.add_argument('--radius', type=float, default=0.06)
    m.add_argument('--sigma-color', type=float, default=0.010)
    m.add_argument('--chunk', type=int, default=250_000)
    m.add_argument('--workers', type=int, default=6)
    a = ap.parse_args()
    if a.stage == 'filter':
        stage_filter(a)
    else:
        stage_mls(a)


if __name__ == '__main__':
    main()
