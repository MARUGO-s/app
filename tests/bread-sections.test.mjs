import test from 'node:test';
import assert from 'node:assert/strict';
import { breadSections } from '../src/utils/breadSections.js';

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
