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
    const result = calculateCosts(input);
    assert.equal(result.costNum, 1150);
    assert.equal(result.unitCost, 115);
    assert.equal(result.costRate, 46);
    assert.equal(result.totalSales - result.costNum, 1350);
    assert.equal(result.usageCost, 60);
    assert.equal(result.usageCostRate, 24);
    const doubled = calculateCosts({ ...input, servings: 20 });
    assert.equal(doubled.unitCost, 65);
    assert.equal(doubled.usageCost, 60);
    assert.equal(calculateCosts({ ...input, weight: 500 }).usageCost, 105);
});

test('45g portion includes a full bag even without a batch count', () => {
    const result = calculateCosts({ materials: 6118, rows: rows.slice(0, 1), weight: 5688, usage: 45 });
    assert.equal(result.usageCost.toFixed(1), '60.4');
    assert.equal(result.unitCost, null);
    assert.equal(result.costNum, null);
});

test('missing weights, deselection and legacy recipes', () => {
    assert.equal(calculateCosts({ ...input, weight: 0 }).usageCost, null);
    assert.equal(calculateCosts({ ...input, rows: rows.slice(1) }).usageCost, 48);
    assert.equal(calculateCosts({ ...input, rows: [], materials: 900.2 }).unitCost, 90);
    assert.deepEqual(normalizeExtraCosts([null, {}, { name: '箱', amount: -1, basis: 'unit' },
        { name: ' 袋 ', amount: '12.5', basis: 'unit' }]), [{ name: '袋', amount: 12.5, basis: 'unit' }]);
});

test('simulator separates packaging and shared costs from both material amounts', () => {
    const fees = [18.1, 12.8, 7].map(amount => ({ amount, basis: 'unit' }));
    const result = calculateCosts({ materials: 6118, weight: 5688, servings: 1, usage: 45, rows: fees });
    const rounded = part => [part.materials, part.extras, part.total].map(n => n.toFixed(1));
    assert.deepEqual(rounded(result.perUnit), ['6118.0', '37.9', '6155.9']);
    assert.deepEqual(rounded(result.perUsage), ['48.4', '37.9', '86.3']);
    assert.deepEqual(rounded(calculateCosts(input).perUsage), ['40.5', '19.5', '60.0']);
    assert.deepEqual(rounded(calculateCosts({ ...input, rows: [] }).perUnit), ['90.0', '0.0', '90.0']);
});
