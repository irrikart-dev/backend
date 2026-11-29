// node --test src/modules/reviews/boughtAgo.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boughtAgo } from './reviews.service.js';

const now = new Date('2026-11-30T12:00:00Z');
const ago = (days) => boughtAgo(new Date(now - days * 86_400_000), now);

test('coarse purchase labels', () => {
  assert.equal(ago(0.5), 'Bought today');
  assert.equal(ago(1), 'Bought a day ago');
  assert.equal(ago(12), 'Bought 12 days ago');
  assert.equal(ago(30), 'Bought a month ago');
  assert.equal(ago(200), 'Bought 6 months ago');
  assert.equal(ago(364), 'Bought 11 months ago');
  assert.equal(ago(365), 'Bought a year ago');
  assert.equal(ago(800), 'Bought 2 years ago');
});
