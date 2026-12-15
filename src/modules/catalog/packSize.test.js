// node --test src/modules/catalog/packSize.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packSize } from './catalog.service.js';

test('only a pack holds more than one item', () => {
  assert.equal(packSize('piece', null, 12), 1);
  assert.equal(packSize('meter', null, undefined), 1);
  assert.equal(packSize('kg', null, 5), 1);
  assert.equal(packSize('pack', null, 4), 4);
  assert.equal(packSize('pack', null, 25), 25);
  // a pack drawn from another variant keeps its size whatever its unit says
  assert.equal(packSize('piece', 'base-variant', 12), 12);
  assert.throws(() => packSize('pack', null, undefined), /at least 2/);
  assert.throws(() => packSize('pack', null, 1), /at least 2/);
});
