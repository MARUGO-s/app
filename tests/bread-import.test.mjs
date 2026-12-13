import assert from 'node:assert/strict';
import test from 'node:test';
import { getImportTypeMode, switchToBread } from '../src/utils/importRecipeType.js';
import { mapImportedRecipeToSavePayload } from '../src/utils/importedRecipeMapper.js';

const recipe = {
    title: 'パネトーネ',
    ingredients: [
        { name: 'マニトバ・オーロ', quantity: '1,080', unit: 'g', group: '中種' },
        { name: '水', quantity: '４８６', unit: 'g', group: '中種' },
        { name: '金サフ', quantity: '6.3', unit: 'g', group: '中種' },
        { name: '強力粉', quantity: '0.12', unit: 'kg', group: '本捏ね' },
        { name: '水', quantity: '72 g', group: '本捏ね' },
        { name: '脱脂粉乳', quantity: '20', unit: 'g', group: '本捏ね' },
    ],
    steps: [{ text: '混ぜる', group: '中種' }, { text: 'こねる', group: '本捏ね' }],
};

test('PDF bread import keeps flour brands, decimal weights and repeated ingredients by stage', () => {
    const payload = mapImportedRecipeToSavePayload(recipe, { importOptions: { mode: 'pdf', recipeType: 'bread' } });
    assert.equal(payload.type, 'bread');
    assert.deepEqual(payload.flours.map(item => [item.name, item.quantity, item.unit]), [
        ['マニトバ・オーロ', '1080', 'g'], ['強力粉', '120', 'g'],
    ]);
    assert.deepEqual(payload.breadIngredients.map(item => [item.group, item.name, item.quantity]), [
        ['中種', '水', '486'], ['中種', '金サフ', '6.3'], ['本捏ね', '水', '72'], ['本捏ね', '脱脂粉乳', '20'],
    ]);
    assert.deepEqual(payload.steps.map(s => s.groupId), payload.stepGroups.map(g => g.id));
});

test('explicit normal PDF and image imports override bread detection, URLs keep automatic detection', () => {
    const bread = { title: 'パン', ingredients: [{ name: '強力粉', quantity: '400', unit: 'g' }] };
    for (const mode of ['pdf', 'image']) {
        const normal = mapImportedRecipeToSavePayload(bread, { importOptions: { mode, recipeType: 'normal' } });
        assert.equal(normal.type, 'normal');
        assert.equal(normal.ingredients[0].quantity, '400');
        assert.deepEqual(normal.flours, []);
        assert.equal(getImportTypeMode({ mode, recipeType: 'bread' }), 'bread');
    }
    assert.equal(mapImportedRecipeToSavePayload(bread, { importOptions: { mode: 'url' } }).type, 'bread');
});

test('switching an existing recipe uses edited sections once and keeps subsequent bread edits', () => {
    const form = {
        type: 'normal',
        ingredients: recipe.ingredients,
        ingredientSections: [{ id: 'starter', name: '中種', items: [
            { ...recipe.ingredients[0], quantity: '900', purchaseCost: '512' },
            recipe.ingredients[1],
        ] }],
    };
    const converted = switchToBread(form);
    assert.equal(converted.type, 'bread');
    assert.equal(converted.flours[0].quantity, '900');
    assert.equal(converted.flours[0].purchaseCost, '512');
    assert.equal(converted.breadIngredients[0].quantity, '486');
    assert.equal(converted.breadIngredients.length, 1);
    converted.flours[0].quantity = '850';
    assert.equal(switchToBread({ ...converted, type: 'normal' }).flours[0].quantity, '850');
    assert.equal(form.ingredientSections[0].items[0].quantity, '900');
});

test('bread quantities use grams and milliliters for abbreviated and embedded units', () => {
    const form = switchToBread({ ingredients: [
        { name: '小麦粉', quantity: '1', unit: 'キロ' },
        { name: '全粒粉', quantity: '０．２㌔' },
        { name: '水', quantity: '0.6', unit: 'Ｌ' },
        { name: '牛乳', quantity: '0.1リットル' },
        { name: '卵', quantity: '2', unit: '個' },
    ] });
    const values = items => items.map(item => [item.quantity, item.unit]);
    assert.deepEqual(values(form.flours), [['1000', 'g'], ['200', 'g']]);
    assert.deepEqual(values(form.breadIngredients), [['600', 'ml'], ['100', 'ml'], ['2', '個']]);
});

test('empty form rows are skipped, and seasonings stay outside the flour total', () => {
    const flours = ['強力粉', 'フランス粉', 'イーグル粉', 'オーション粉', '地粉', 'フランスパン専用粉'];
    const other = ['カレー粉', '山椒粉', '胡椒粉', 'フライ粉'];
    const form = switchToBread({ ingredients: [
        { name: ' ', quantity: '', unit: 'g' },
        ...[...flours, ...other].map(name => ({ name, quantity: '10', unit: 'g' })),
    ] });
    assert.deepEqual(form.flours.map(item => item.name), flours);
    assert.deepEqual(form.breadIngredients.map(item => item.name), other);
});

import { normalizeBreadFlours } from '../src/utils/breadFlour.js';
import { breadSections, moveBreadItem } from '../src/utils/breadSections.js';

test('日清製粉のアルファフラワーは取り込み時に粉へ分類し、粉乳は除く', () => {
    for (const name of ['日清製粉 アルファフラワーZ', '日清製粉　アルファフラワー', 'アルファフラワー Ｚ', '日清製粉 ｱﾙﾌｧﾌﾗﾜｰZ']) {
        const input = { ...recipe, ingredients: [...recipe.ingredients, { group: '本捏ね', name, quantity: 27, unit: 'g' }] };
        const saved = mapImportedRecipeToSavePayload(input, { importOptions: { mode: 'pdf', recipeType: 'bread' } });
        assert.equal(saved.flours.at(-1).name, name);
        assert.equal(saved.breadIngredients.at(-1).name, '脱脂粉乳');
    }
});

test('取り込み済みのアルファフラワーを重複なく粉に含め、原価・分類の手動変更を維持する', () => {
    const alpha = { name: '日清製粉 アルファフラワーZ', group: '本捏ね', quantity: 27, cost: 24.3 };
    const legacy = { type: 'bread', flours: [{ group: '中種', quantity: 1080 }, { group: '本捏ね', quantity: 693 }],
        breadIngredients: [alpha, { name: '粉糖', quantity: 20, group: '本捏ね' }] };
    const corrected = normalizeBreadFlours(legacy);
    assert.deepEqual(breadSections(corrected).map(s => s.flourWeight), [1080, 720]);
    assert.equal(corrected.flours.at(-1), alpha);
    assert.equal(corrected.breadIngredients.length, 1);
    assert.equal(legacy.breadIngredients.length, 2);
    assert.equal(normalizeBreadFlours(corrected), corrected);
    const manual = moveBreadItem(corrected, 'flours', 2);
    assert.equal(normalizeBreadFlours(manual), manual);
});
