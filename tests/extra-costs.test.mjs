import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateCosts, normalizeExtraCosts } from '../src/utils/extraCosts.js';

const rows = [
    { name: '袋', amount: 12, basis: 'unit' },
    { name: 'ラベル', amount: 3, basis: 'unit' },
    { name: '冷蔵', amount: 100, basis: 'batch' },
];
const input = { materials: 900, rows, servings: 10, price: 250, weight: 1000, usage: 45 };

test('fixed costs are shared, packaging is counted per unit and gross profit uses both', () => {
    const result = calculateCosts({ ...input, usage: undefined });
    assert.equal(result.totals.total, 1150);
    assert.equal(result.perUnit.total, 115);
    assert.equal(result.costRate, 46);
    assert.equal(result.grossProfit, 1350);
    assert.equal(calculateCosts(input).perUnit.total, 60);
    assert.equal(calculateCosts(input).costRate, 24);
    const doubled = calculateCosts({ ...input, servings: 20 });
    assert.equal(doubled.totals.total, 1200);
    assert.equal(doubled.perUnit.total, 60);
    assert.equal(calculateCosts({ ...input, weight: 500 }).perUnit.total, 105);
});

test('45g portion includes a full bag even without a batch count', () => {
    const result = calculateCosts({ materials: 6118, rows: rows.slice(0, 1), weight: 5688, usage: 45 });
    assert.equal(result.perUnit.total.toFixed(1), '60.4');
    assert.equal(result.totals, null);
});

test('missing weights, deselection and legacy recipes', () => {
    assert.equal(calculateCosts({ ...input, weight: 0 }).perUnit, null);
    assert.equal(calculateCosts({ ...input, rows: rows.slice(1) }).perUnit.total, 48);
    assert.equal(calculateCosts({ ...input, rows: [], materials: 900.2, usage: NaN }).perUnit.total, 90);
    assert.deepEqual(normalizeExtraCosts([null, {}, { name: '箱', amount: -1, basis: 'unit' },
        { name: ' 袋 ', amount: '12.5', basis: 'unit' }]), [{ name: '袋', amount: 12.5, basis: 'unit' }]);
});

test('simulator separates packaging and shared costs from both material amounts', () => {
    const fees = [18.1, 12.8, 7].map(amount => ({ amount, basis: 'unit' }));
    const result = calculateCosts({ materials: 6118, weight: 5688, servings: 1, usage: 45, rows: fees });
    const rounded = part => [part.materials, part.extras, part.total].map(n => n.toFixed(1));
    assert.deepEqual(rounded(calculateCosts({ materials: 6118, servings: 1, rows: fees }).perUnit), ['6118.0', '37.9', '6155.9']);
    assert.deepEqual(rounded(result.perUnit), ['48.4', '37.9', '86.3']);
    assert.deepEqual(rounded(calculateCosts(input).perUnit), ['40.5', '19.5', '60.0']);
    assert.deepEqual(rounded(calculateCosts({ ...input, rows: [] }).perUnit), ['40.5', '0.0', '40.5']);
});

test('50g at 280 yen uses the portion for profit and rate, including packaging', () => {
    const sale = { materials: 6118, weight: 5688, price: 280, usage: 50,
        rows: [18.1, 12.8, 7].map(amount => ({ amount, basis: 'unit' })) };
    const one = calculateCosts({ ...sale, servings: 1 });
    assert.equal(one.totalSales, 280);
    assert.equal(one.perUnit.total.toFixed(1), '91.7');
    assert.equal(one.grossProfit.toFixed(1), '188.3');
    assert.equal(one.costRate.toFixed(1), '32.7');
    const three = calculateCosts({ ...sale, servings: 3 });
    assert.equal(three.totalSales, 840);
    assert.equal(three.grossProfit.toFixed(1), '565.0');
    assert.equal(three.costRate, one.costRate);
    assert.equal(calculateCosts({ ...sale, servings: 1, rows: [] }).grossProfit.toFixed(1), '226.2');
    assert.equal(calculateCosts({ ...sale, servings: 1, weight: 0 }).grossProfit, null);
});
