import test from 'node:test';
import assert from 'node:assert/strict';
import { scaleInstructionQuantities as scale } from '../src/utils/scaleInstructionQuantities.js';

test('split ingredients and dough portions follow the recipe multiplier', () => {
    assert.equal(scale('生地用水199gを190gと9gに分けます。粉3種、合計300g。イースト1.2g、塩6g。各生地約253.6g。', 2), '生地用水398gを380gと18gに分けます。粉3種、合計600g。イースト2.4g、塩12g。各生地約507.2g。');
});
test('temperature, time, dimensions, ratios, counts and equipment water stay fixed', () => {
    const text = '24〜25°Cで30分、1.5〜1.7倍。2個、35cm、深さ5〜8mm、30〜45度。蒸気用の熱湯50gを注ぎ、240°Cで12〜14分。生地に水9gを加える。';
    assert.equal(scale(text, 2), text.replace('水9g', '水18g'));
});
test('volume, full width values, small and fractional multipliers', () => {
    assert.equal(scale('牛乳100ml、水０．５ｇ、粉0.2kg', 0.5), '牛乳50ml、水0.3ｇ、粉0.1kg');
    assert.equal(scale('水10〜20g', 2), '水20〜40g');
});
test('base and invalid multipliers preserve saved text', () => {
    for (const factor of [1, 0, -1, NaN, Infinity]) assert.equal(scale('水１９９ｇ', factor), '水１９９ｇ');
    assert.equal(scale(undefined, 2), undefined);
});

import { verifyInstructionQuantities as verify } from '../src/utils/scaleInstructionQuantities.js';
test('checks split sums and ingredient totals without adding repeated steps', () => {
    const rows = [{ name: '水', quantity: 199, unit: 'g' }, { name: '塩', quantity: 6, unit: 'g' }];
    const result = verify(['生地用水398gを380gと18gに分けます。塩12gを加える。', '塩12gを確認。'], rows, 2);
    assert.equal(result.issues.length, 0);
    assert.equal(result.checked, 4);
    assert.ok(result.unverified > 0);
});
test('reports source inconsistency and rounding errors in split sums', () => {
    const result = verify(['水398gを380gと20gに分ける。塩10gを加える。'], [{ name: '水', quantity: 199, unit: 'g' }, { name: '塩', quantity: 6, unit: 'g' }], 2);
    assert.equal(result.issues.length, 2);
});
test('converts compatible units and never claims ambiguous quantities are verified', () => {
    assert.equal(verify(['粉0.6kg'], [{ name: '粉', quantity: 300, unit: 'g' }], 2).issues.length, 0);
    const result = verify(['各生地253.6g、残りの水9g。蒸気用の熱湯50g。'], [{ name: '水', quantity: 199, unit: 'g' }], 2);
    assert.equal(result.checked, 0);
    assert.equal(result.unverified, 2);
});

const stepGroups = [{ id: 's1', name: 'パン ／ 前日の中種' }, { id: 's2', name: 'パン ／ 当日の本捏ね' }];
const ingredientGroups = [{ id: 'i1', name: '前日の中種' }, { id: 'i2', name: '当日の本捏ね' }];
const doughRows = [
    { groupId: 'i1', name: '卵黄', quantity: '108', unit: 'g' },
    { groupId: 'i2', name: '卵黄', quantity: '432', unit: 'g' },
    { groupId: 'i2', name: 'グラニュー糖', quantity: '396', unit: 'g' },
    { groupId: 'i2', name: '本捏ね用の水', quantity: '72', unit: 'g' },
];
const doughSteps = [
    { groupId: 's1', text: '卵黄108gを加える。' },
    { groupId: 's2', text: '粉2種と金サフを混ぜ、中種、水72 g、ヴェッキオ、卵黄216 gを低速で合わせる。' },
    { groupId: 's2', text: '砂糖132 gと卵黄72 gを1回分とし、まとまりを確認しながら3回に分けて加える。' },
];
test('同じ材料の工程名を照合し、一回分に回数を掛けて最初の投入量に加える', () => {
    for (const factor of [1, 2, 0.5, 1.333]) {
        const steps = doughSteps.map(step => ({ ...step, text: scale(step.text, factor) }));
        const result = verify(steps, doughRows, factor, { stepGroups, ingredientGroups });
        assert.equal(result.checked, 4);
        assert.equal(result.unverified, 0);
        assert.deepEqual(result.issues, []);
        assert.equal(result.breakdowns.length, 2);
        if (factor === 1) {
            assert.match(result.breakdowns.join(' '), /当日の本捏ねの卵黄.*216g.*72g × 3回.*432g/);
            assert.match(result.breakdowns.join(' '), /グラニュー糖.*132g × 3回.*396g/);
        }
    }
});
test('分割の合計が本捏ねの材料表と違う場合は本捏ねに警告する', () => {
    const steps = doughSteps.map(s => ({ ...s, text: s.text.replace('卵黄72', '卵黄70') }));
    const result = verify(steps, doughRows, 1, { stepGroups, ingredientGroups });
    assert.equal(result.issues.length, 1);
    assert.match(result.issues[0], /本捏ねの卵黄.*426g.*432g/);
    assert.doesNotMatch(result.issues[0], /108g/);
});
test('同名の材料の工程が特定できないときは先頭の材料と比較しない', () => {
    const result = verify(['卵黄216gを入れる。'], doughRows, 1, { ingredientGroups });
    assert.equal(result.unverified, 1);
    assert.equal(result.checked, 0);
    assert.deepEqual(result.issues, []);
});
test('１回量と分割前の総量を区別する', () => {
    const rows = [{ name: '卵黄', quantity: 432 }];
    for (const steps of [['卵黄432gを３回に分けて加える。'], ['卵黄216gを入れる。', '卵黄７２ｇずつ３回加える。']]) {
        const result = verify(steps, rows, 1);
        assert.equal(result.checked, 1);
        assert.deepEqual(result.issues, []);
    }
});

test('準備した総量とその分割投入を二重に数えない', () => {
    const result = verify(['砂糖396gを用意する。', '砂糖132gずつ3回加える。'], [{ name: '砂糖', quantity: 396 }], 1);
    assert.deepEqual(result.issues, []);
    assert.match(result.breakdowns[0], /132g × 3回 ＝ 396g/);
});

test('調整水の範囲、分割重量、焼成後の重量は照合外の手順番号と量を表示する', () => {
    const result = verify(['調整水を5〜10gずつ追加。', '45gに分割。', '冷却後の目標は39.2〜40.5g。'], [], 1);
    assert.deepEqual(result.issues, []);
    assert.equal(result.unverified, 3);
    assert.match(result.unchecked[1], /手順2.*45g/);
});
