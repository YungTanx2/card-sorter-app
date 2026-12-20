/**
 * Unit tests for public/lowconf.js (burst pause + counter). Plain Node, no browser:
 *   node scripts/lowconf-test.js
 */
'use strict';
const assert = require('assert');
global.window = {};
require('../public/lowconf.js');
const { BurstWatch, isUnrecognized } = window.LowConf;

const L = 'low-confidence', OK = 'below-threshold';
let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok  ' + name); }

test('counts every unrecognized reason, not identified-but-cheap ones', () => {
  assert(isUnrecognized('low-confidence') && isUnrecognized('signal-conflict') && isUnrecognized('not-a-card'));
  assert(!isUnrecognized('below-threshold') && !isUnrecognized('above-threshold') && !isUnrecognized('fills-slot'));
  const w = new BurstWatch({ window: 12, count: 8 });
  [L, OK, 'signal-conflict', 'not-a-card', 'above-threshold'].forEach((r) => w.record(r));
  assert.strictEqual(w.total, 5);
  assert.strictEqual(w.low, 3);
});

test('fires on the card that makes 8 of the last 12, not before', () => {
  const w = new BurstWatch({ window: 12, count: 8 });
  const seq = [OK, OK, OK, OK, L, L, L, L, L, L, L];   // 11 cards, 7 misses
  seq.forEach((r) => assert.strictEqual(w.record(r), false));
  assert.strictEqual(w.record(L), true, '12th card, 8th miss');
});

test('does not fire before the window is full, even if every card misses', () => {
  const w = new BurstWatch({ window: 12, count: 8 });
  for (let i = 0; i < 11; i++) {
    assert.strictEqual(w.record(L), false);
  }
  assert.strictEqual(w.record(L), true);
});

test('after firing, needs a fresh full window before it can fire again', () => {
  const w = new BurstWatch({ window: 12, count: 8 });
  for (let i = 0; i < 12; i++) w.record(L);
  for (let i = 0; i < 11; i++) assert.strictEqual(w.record(L), false, 'card ' + i + ' after the pause');
  assert.strictEqual(w.record(L), true);
});

test('scattered misses below the rate never fire', () => {
  const w = new BurstWatch({ window: 12, count: 8 });
  for (let i = 0; i < 400; i++) assert.strictEqual(w.record(i % 3 === 0 ? L : OK), false);   // 33%
});

test('count 0 (or window < count) disables the pause but keeps counting', () => {
  for (const rule of [{ window: 12, count: 0 }, { window: 3, count: 8 }, {}]) {
    const w = new BurstWatch(rule);
    for (let i = 0; i < 50; i++) assert.strictEqual(w.record(L), false);
    assert.strictEqual(w.low, 50);
  }
});

console.log(`\n${passed} passed`);
