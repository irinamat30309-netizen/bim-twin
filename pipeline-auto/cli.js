#!/usr/bin/env node
'use strict';
/*
 * pipeline-auto/cli.js — запуск пайплайна без GUI (Node, без Electron).
 *
 *   node pipeline-auto/cli.js <папка|файл> [--profile speed|normal|ideal] [--plan-only] [--json out.json]
 *                             [--opt '{"fill":true}'] [--out путь\map.las] [--recolor-worker нет]
 *
 * Цвет по фото кадров требует декодера WebCodecs (Electron). В CLI он не запускается: шаг recolor честно
 * пропускается с предупреждением. В приложении main.js передаёт хук hooks.recolor (скрытое окно декодера).
 */
const fs = require('node:fs');
const path = require('node:path');
const PA = require('./index');

const argv = process.argv.slice(2);
const arg = (k, def) => { const i = argv.findIndex((a) => a === '--' + k || a.startsWith('--' + k + '=')); if (i < 0) return def; return argv[i].includes('=') ? argv[i].slice(argv[i].indexOf('=') + 1) : (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const target = argv.find((a) => !a.startsWith('--') && !/^(speed|normal|ideal)$/.test(a));
if (!target) { console.error('нужно: node pipeline-auto/cli.js <папка|файл> [--profile ideal] [--plan-only]'); process.exit(2); }
const profile = ['speed', 'normal', 'ideal'].find((p) => argv.includes(p)) || arg('profile', 'ideal');
const extra = arg('opt', null);
const opt = Object.assign({ profile }, extra ? JSON.parse(typeof extra === 'string' ? extra : '{}') : {});
if (arg('out', null)) opt.outPath = path.resolve(String(arg('out')));
const t0 = Date.now();
let lastLine = '';

async function main() {

function log(s) { process.stderr.write(s + '\n'); }
  const det = PA.detect(target, { depth: 2, nearby: 'parent' });
  const P = PA.plan(det, opt);
  const summary = {
    input: target, root: det.root,
    has: det.has,
    processed: { mapLas: det.processed.mapLas && { path: det.processed.mapLas.path, points: det.processed.mapLas.points, producedBy: det.processed.mapLas.producedBy }, potree: det.processed.potree && { dir: det.processed.potree.dir, kind: det.processed.potree.kind } },
    raw: { xbin: det.raw.xbin && { path: det.raw.xbin.path, sizeGB: +(det.raw.xbin.size / 1073741824).toFixed(2), photoReady: det.raw.xbin.photoReady }, poses: det.raw.posesBest && { path: det.raw.posesBest.path, duration: det.raw.posesBest.duration }, cloud: det.raw.cloud && { path: det.raw.cloud.path, points: det.raw.cloud.points } },
    plan: { mode: P.mode, quality: P.quality, qualityLabel: P.qualityLabel, outPath: P.outPath, steps: P.steps.map((s) => ({ id: s.id, label: s.label })), reasons: P.reasons, warnings: P.warnings }
  };
  if (arg('plan-only', false) === true) { console.log(JSON.stringify(summary, null, 1)); return summary; }
  console.log(JSON.stringify(summary, null, 1));
  const res = await PA.runAuto(target, {
    opt, det, plan: P,
    onProgress: (f, label) => {
      const line = Math.round(f * 100) + '% ' + (label || '');
      if (line !== lastLine) { lastLine = line; log('[' + ((Date.now() - t0) / 1000).toFixed(0) + 's] ' + line); }
    },
    onStage: (s) => log('  стадия: ' + s.id + ' ' + (s.status || '') + (s.ms ? ' ' + Math.round(s.ms / 1000) + 's' : '')),
    cancel: { get cancelled() { return false; } }
  });
  const js = arg('json', null);
  if (js) fs.writeFileSync(path.resolve(String(js)), JSON.stringify(res, (k, v) => (v && v.points > 1e7 && typeof v === 'object' && !Array.isArray(v) && k === 'detect') ? undefined : v, 1));
  console.log('RESULT ' + JSON.stringify({ ok: res.ok, mode: res.mode, quality: res.quality, path: res.path, points: res.points, sizeGB: res.sizeGB, seconds: res.seconds, stages: (res.stages || []).map((s) => ({ id: s.id, ms: s.ms })), warnings: res.warnings, error: res.error, message: res.message }));
  process.exit(res.ok ? 0 : 1);
}
main().catch((e) => { console.error('ERR ' + String((e && e.stack) || e)); process.exit(1); });