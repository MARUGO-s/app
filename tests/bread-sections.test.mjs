import test from 'node:test';
import assert from 'node:assert/strict';
import { breadSections, breadParts, breadGrams, bakersPercent, moveBreadItem, scaledBreadReference } from '../src/utils/breadSections.js';

test('工程ごとに粉と他の材料を並べ、同じ材料の分量と編集用インデックスを分ける', () => {
    const starter = 'パン ／ 前日の中種';
    const dough = 'パン ／ 当日の本捏ね';
    const recipe = {
        flours: [
            { name: '強力粉', group: starter, quantity: '1,080' },
            { name: '強力粉', group: dough, quantity: '720' },
        ],
        breadIngredients: [
            { name: '卵黄', group: dough, quantity: '432' },
            { name: '卵黄', group: starter, quantity: '108' },
            { name: '粉糖', group: dough, quantity: '36' },
        ],
    };
    const original = structuredClone(recipe);
    const sections = breadSections(recipe);
    assert.deepEqual(sections.map(s => s.title), ['前日の中種', '当日の本捏ね']);
    assert.deepEqual(sections.map(s => s.flourWeight), [1080, 720]);
    assert.deepEqual(sections.map(s => s.rows.map(r => r.key)), [
        ['flour-0', 'other-1'], ['flour-1', 'other-0', 'other-2'],
    ]);
    for (const section of sections) {
        for (const row of section.rows) assert.equal(recipe[row.field][row.index], row.item);
    }
    assert.deepEqual(recipe, original);
});

test('粉がない工程も登録順で表示し、工程のない材料も残す', () => {
    const sections = breadSections({
        ingredientGroups: [{ id: 1, name: '下準備' }, { id: 2, name: '本捏ね' }],
        flours: [{ name: '強力粉', groupId: 2, quantity: 200 }],
        breadIngredients: [{ name: '牛乳', groupId: 1 }, { name: '塩' }],
    });
    assert.deepEqual(sections.map(s => s.title), ['下準備', '本捏ね', '未分類']);
    assert.deepEqual(sections.map(s => s.rows[0].item.name), ['牛乳', '強力粉', '塩']);
});

test('中種の持ち越しは数量を補わず、全量と明記されているときだけ全量と表示する', () => {
    const recipe = {
        flours: [{ group: '中種', quantity: 100 }],
        breadIngredients: [{ group: '本捏ね', name: '中種', quantity: '' }],
    };
    assert.equal(breadSections(recipe)[1].rows[0].reference, '前工程');
    recipe.steps = ['中種を全量加える'];
    assert.equal(breadSections(recipe)[1].rows[0].reference, '全量');
    assert.equal(recipe.breadIngredients[0].quantity, '');
    recipe.breadIngredients[0].quantity = '50';
    assert.equal(breadSections(recipe)[1].rows[0].reference, undefined);
});

test('工程なしでは従来の粉とその他材料の区分を維持する', () => {
    for (const group of [undefined, 'Main', '材料']) {
        const sections = breadSections({ flours: [{ group, quantity: 500 }], breadIngredients: [{ group }] });
        assert.deepEqual(sections.map(s => s.key), ['flourGroup', 'otherIngredients']);
        assert.deepEqual(sections.map(s => s.flourWeight), [500, 0]);
    }
});

test('工程内の粉を100%とし、全体基準にも切り替えられる', () => {
    const recipe = {
        flours: [
            { group: '中種', quantity: '1,080' },
            { group: '本捏ね', quantity: '693' },
            { group: '本捏ね', quantity: '27' },
        ],
        breadIngredients: [
            { group: '中種', name: '水', quantity: 486 },
            { group: '中種', name: '卵黄', quantity: 108 },
            { group: '本捏ね', name: '中種', quantity: '全量（約1,986.3）' },
            { group: '本捏ね', name: '水', quantity: 72 },
        ],
    };
    const [starter, dough] = breadSections(recipe);
    const ratios = (section, whole) => breadParts(section, 1800, whole).map(part =>
        part.rows.map(row => bakersPercent(breadGrams(row.item), part.basis)));
    assert.deepEqual(ratios(starter, false), [['100%'], ['45%', '10%']]);
    assert.deepEqual(ratios(starter, true), [['60%'], ['27%', '6%']]);
    assert.deepEqual(ratios(dough, false), [['96.25%', '3.75%'], ['—', '10%']]);
    assert.deepEqual(ratios(dough, true), [['38.5%', '1.5%'], ['—', '4%']]);
    assert.equal(scaledBreadReference(dough.rows[2].reference, 2), '全量');
});

test('分類変更は対象行の工程・原価・数量を保ち、粉の集計を更新する', () => {
    const recipe = {
        flours: [{ group: '中種', quantity: 1080 }, { group: '本捏ね', quantity: 693 }],
        breadIngredients: [{ group: '本捏ね', name: '追加粉', quantity: 27, cost: 24.3 }],
    };
    const moved = moveBreadItem(recipe, 'breadIngredients', 0);
    assert.equal(moved.flours[2], recipe.breadIngredients[0]);
    assert.equal(moved.breadIngredients.length, 0);
    assert.deepEqual(breadSections(moved).map(s => s.flourWeight), [1080, 720]);
    const noFlour = breadSections(moveBreadItem(moved, 'flours', 0));
    assert.deepEqual(noFlour.map(s => s.title), ['中種', '本捏ね']);
    assert.equal(bakersPercent(20, noFlour[0].flourWeight), '—');
    assert.equal(recipe.flours.length, 2);
});

test('工程なしは共通の粉量を使い、重量と容量の単位をそろえ、個数や空欄には配合率を出さない', () => {
    const [powder, others] = breadSections({
        flours: [{ quantity: '０．５', unit: 'kg' }],
        breadIngredients: [{ quantity: 0.3, unit: 'L' }, { quantity: 2, unit: '個' }, { quantity: '' }],
    });
    const [part] = breadParts(others, powder.flourWeight, false);
    assert.equal(part.basis, 500);
    assert.deepEqual(part.rows.map(row => bakersPercent(breadGrams(row.item), part.basis)), ['60%', '—', '—']);
    assert.equal(bakersPercent(0, 500), '0%');
});
