'use strict';
/*
 * pipeline-auto/worker.js — запуск runAuto в worker_threads, чтобы main.js не блокировался.
 *
 *   const { Worker } = require('node:worker_threads');
 *   const w = new Worker(require.resolve('./pipeline-auto/worker.js'), { workerData: { dir, opt, hooks: null } });
 *   w.on('message', (m) => { if (m.type === 'progress') ...; if (m.type === 'stage') ...; if (m.type === 'result') ...; });
 *   w.postMessage({ type: 'cancel' });
 *
 * Хук recolor передать через workerData нельзя (функция не сериализуется) — для цвета по фото main.js
 * должен либо запустить recolor отдельным шагом (как photoColorLas), либо передать хук через shared-модуль.
 * Без хука шаг recolor честно пропускается с предупреждением.
 */
const { parentPort, workerData } = require('node:worker_threads');
const PA = require('./index');

const state = { cancelled: false };
parentPort.on('message', (m) => { if (m && m.type === 'cancel') state.cancelled = true; });

(async () => {
  try {
    const { dir, opt } = workerData || {};
    const res = await PA.runAuto(dir, Object.assign({}, opt || {}, {
      cancel: state,
      onProgress: (f, label, meta) => { try { parentPort.postMessage({ type: 'progress', f, label, meta }); } catch (_) {} },
      onStage: (s) => { try { parentPort.postMessage({ type: 'stage', stage: s }); } catch (_) {} }
    }));
    parentPort.postMessage({ type: 'result', result: res });
  } catch (e) {
    parentPort.postMessage({ type: 'result', result: { ok: false, error: 'worker_failed', message: String((e && e.message) || e) } });
  }
})();
