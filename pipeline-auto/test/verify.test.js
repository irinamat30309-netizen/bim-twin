'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeLas } = require('./helpers/las');
const { verifyLas } = require('../verify');

test('verify: читает точки, габариты, цвет и время', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-verify-'));
  try {
    const f = path.join(root, 'c.las');
    const pts = [];
    for (let i = 0; i < 50; i++) pts.push({ x: i * 0.01, y: 0.5, z: 1, r: 200, g: 100, b: 50, t: 100 + i });
    writeLas(f, pts);
    const v = verifyLas(f);
    assert.equal(v.points, 50);
    assert.equal(v.hasColor, true);
    assert.equal(v.hasTime, true);
    assert.equal(v.color.meanRGB[0], 200);
    assert.ok(v.color.sat > 0.6, 'насыщенность должна быть высокой у оранжевого: ' + v.color.sat);
    assert.equal(v.bbox[0], 0);
    assert.ok(v.time.spanSec > 0);
    assert.ok(v.sizeGB >= 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('verify: не LAS — понятная ошибка', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-verify2-'));
  try {
    const f = path.join(root, 'x.las'); fs.writeFileSync(f, Buffer.alloc(400, 0));
    assert.throws(() => verifyLas(f), /не\s+LAS/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
