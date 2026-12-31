// Pure commission math checks. Run: npx tsx src/modules/users/commission.check.ts
import assert from 'node:assert/strict';
import { commissionOf } from './targets.service.js';
assert.equal(commissionOf(500_000, 420_000, 2, 0), 10_000);
assert.equal(commissionOf(500_000, 420_000, 0, 2), 8_400);
assert.equal(commissionOf(200_000, 0, 2, 0) + commissionOf(150_000, 0, 2, 0), 7_000);
assert.equal(commissionOf(100, 50, 10, 20), 20);
assert.equal(commissionOf(0, 0, 0, 0), 0);
assert.equal(commissionOf(-20_000, 0, 2, 0), -400);
assert.equal(commissionOf(10.05, 0, 1, 0), 0.1);
console.log('commission math OK');
