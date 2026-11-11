'use strict';
// test/unit/util.test.js — money, refs, fuzzy matching, subset-sum.

const test = require('node:test');
const assert = require('node:assert');
require('../helpers'); // sets env

const { toMinor, fmtMoney, normaliseRef, levenshtein, nameSimilarity,
        findSubsetSum, safeEqual, randomId, newInvoiceNo } = require('../../src/lib/util');

test('toMinor parses decimal strings to minor units', () => {
  assert.strictEqual(toMinor('4500.00'), 450000);
  assert.strictEqual(toMinor('1234.56'), 123456);
  assert.strictEqual(toMinor('0.01'), 1);
  assert.strictEqual(toMinor('1,000.25'), 100025); // comma thousands
  assert.strictEqual(toMinor('100'), 10000);
  assert.throws(() => toMinor('abc'));
  assert.throws(() => toMinor('12.3.4'));
  assert.throws(() => toMinor(''));
});

test('fmtMoney renders INR and USD', () => {
  assert.strictEqual(fmtMoney(450000, 'INR'), '₹4,500.00');
  assert.strictEqual(fmtMoney(123456, 'USD'), '$1,234.56');
  assert.strictEqual(fmtMoney(-500, 'EUR'), '-€5.00');
});

test('normaliseRef strips prefixes and noise', () => {
  assert.strictEqual(normaliseRef('INV-2026-00001'), '202600001');
  assert.strictEqual(normaliseRef('invoice 2026-00002 payment'), '202600002');
  assert.strictEqual(normaliseRef('Payment for INV 2026 00003'), '202600003');
  assert.strictEqual(normaliseRef(''), '');
});

test('levenshtein basics', () => {
  assert.strictEqual(levenshtein('abc', 'abc'), 0);
  assert.strictEqual(levenshtein('abc', 'abd'), 1);
  assert.strictEqual(levenshtein('', 'abc'), 3);
});

test('nameSimilarity handles company suffixes and typos', () => {
  assert.strictEqual(nameSimilarity('Acme Studios GmbH', 'ACME STUDIOS GMBH'), 1);
  assert.ok(nameSimilarity('Acme Studios', 'Acme Studio') > 0.8);
  assert.ok(nameSimilarity('BlueRock Media Inc', 'BlueRock Media') >= 0.9);
  assert.ok(nameSimilarity('Acme Studios', 'Kinji Productions') < 0.4);
});

test('findSubsetSum finds exact and tolerant sums', () => {
  const items = [{ id: 1, value: 100 }, { id: 2, value: 250 }, { id: 3, value: 400 }];
  assert.deepStrictEqual(findSubsetSum(items, 350), [{ id: 1, value: 100 }, { id: 2, value: 250 }]);
  assert.deepStrictEqual(findSubsetSum(items, 750), items);
  assert.strictEqual(findSubsetSum(items, 999), null);
  assert.deepStrictEqual(findSubsetSum(items, 352, 5), [{ id: 1, value: 100 }, { id: 2, value: 250 }]);
});

test('safeEqual is constant-time-ish and correct', () => {
  assert.strictEqual(safeEqual('abcdef', 'abcdef'), true);
  assert.strictEqual(safeEqual('abcdef', 'abcdeg'), false);
  assert.strictEqual(safeEqual('abc', 'abcd'), false);
});

test('randomId has no ambiguous chars', () => {
  for (let i = 0; i < 50; i++) {
    const id = randomId(10);
    assert.match(id, /^[0-9A-HJKMNP-TV-Z]{10}$/);
  }
});

test('newInvoiceNo formats with year and padding', () => {
  const y = new Date().getUTCFullYear();
  assert.strictEqual(newInvoiceNo(1), `INV-${y}-00001`);
  assert.strictEqual(newInvoiceNo(12345), `INV-${y}-12345`);
});
