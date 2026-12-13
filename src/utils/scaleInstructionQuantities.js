// Only weight/volume tokens are scalable. Time, heat, dimensions, counts and
// percentages are deliberately outside this grammar. Always use the saved text.
const QUANTITY = /(?<![\d.０-９])([0-9０-９]+(?:[.．][0-9０-９]+)?)(?:([〜～~–-])([0-9０-９]+(?:[.．][0-9０-９]+)?))?(\s*)(kg|mg|ml|cl|cc|g|l|Ｋｇ|ｋｇ|ｍｇ|ｍｌ|ｃｃ|ｇ|Ｌ|ℓ|グラム|キログラム|ミリリットル|リットル)(?![a-zA-Z])/giu;
const toNumber = value => Number(value.replace(/[０-９]/g, c => String(c.charCodeAt(0) - 0xff10)).replace('．', '.'));
const auxiliaryWater = /蒸気|スチーム|湯煎|湯せん|天板|加湿|steam|water bath/i;

export function scaleInstructionQuantities(text, multiplier) {
    if (typeof text !== 'string' || !Number.isFinite(multiplier) || multiplier <= 0 || Math.abs(multiplier - 1) < 1e-7) return text;
    return text.replace(QUANTITY, (token, number, separator, end, space, unit, offset) => {
        // Keep equipment water unchanged; use local context so a preceding
        // sentence about steam does not suppress dough quantities afterwards.
        const prefix = text.slice(0, offset).split(/[。！？!?\n；;]/).at(-1);
        if (auxiliaryWater.test(prefix)) return token;
        const value = toNumber(number) * multiplier;
        if (!Number.isFinite(value)) return token;
        const format = n => String(Math.round((n + Number.EPSILON) * 10) / 10);
        return `${format(value)}${separator ? separator + format(toNumber(end) * multiplier) : ''}${space}${unit}`;
    });
}

const canonicalUnit = unit => {
    const normalized = String(unit || '').normalize('NFKC').toLowerCase();
    return ({ グラム: 'g', キログラム: 'kg', キロ: 'kg', ミリリットル: 'ml', リットル: 'l', cc: 'ml', 'ℓ': 'l' })[normalized] || normalized;
};
export const amountInBaseUnit = (amount, unit) => {
    const key = canonicalUnit(unit);
    const factor = ({ g: 1, kg: 1000, mg: 0.001, ml: 1, cl: 10, l: 1000 })[key];
    return factor ? { value: amount * factor, kind: ['g', 'kg', 'mg'].includes(key) ? 'weight' : 'volume' } : null;
};

// Ingredient and instruction groups have independent IDs, even for the same stage.
const compact = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, '');
const groupName = (item, groups) => {
    const name = item?.group || item?.groupName || (item?.groupId != null && groups?.find(g => g?.id === item.groupId)?.name) || '';
    return ['Main', '材料', '作り方'].includes(name) ? '' : compact(name);
};

function ingredientFor(prefix, stage, rows) {
    // A recipe title may have been prefixed to just one of the two headings.
    let candidates = rows.filter(row => !stage || !row.stage || row.stage === stage ||
        stage.endsWith('/' + row.stage) || row.stage.endsWith('/' + stage));
    const direct = candidates.filter(row => prefix.endsWith(row.name));
    if (direct.length) {
        const longest = Math.max(...direct.map(row => row.name.length));
        candidates = direct.filter(row => row.name.length === longest);
    } else if (stage && /(?:^|[、,とにへ])砂糖$/.test(prefix)) {
        candidates = candidates.filter(row => row.name === 'グラニュー糖');
    } else if (stage && /(?:^|[、,とにへ])水$/.test(prefix)) {
        candidates = candidates.filter(row => /^(?:.+用の水|水\(.+用\))$/.test(row.name));
    } else {
        return null;
    }
    if (stage && candidates.some(row => row.stage === stage)) {
        candidates = candidates.filter(row => row.stage === stage);
    }
    return candidates.length === 1 ? candidates[0] : null;
}

// Only explicit per-addition weights are multiplied. A total such as
// 「卵黄432gを3回に分ける」 is already the full amount.
function additionCount(sentence, token) {
    const after = sentence.slice(token.index + token[0].length);
    const direct = after.match(/^(?:ずつ[、,]?|[×x*])(\d+)回/);
    if (direct) return Number(direct[1]);
    // The shared count also applies to the first item of 「砂糖132gと卵黄72gを1回分とし…」.
    const shared = after.match(/^(?:と[^、,。を]{1,30})?を1回分とし[^。]{0,48}?(\d+)回に分け/);
    return shared ? Number(shared[1]) : 1;
}

const formatAmount = n => String(Number(n.toFixed(4)));

export function verifyInstructionQuantities(steps, ingredients, multiplier = 1, groups = {}) {
    const issues = [];
    const breakdowns = [];
    let checked = 0;
    const unchecked = [];
    const rows = ingredients.filter(item => item?.name).map(item => ({
        item, name: compact(item.name), stage: groupName(item, groups.ingredientGroups),
    })).filter(row => row.name);
    const additions = new Map();

    for (const [index, step] of steps.entries()) {
        const text = typeof step === 'string' ? step : step?.text;
        if (typeof text !== 'string') continue;
        const stage = groupName(step, groups.stepGroups);
        for (const sentence of text.split(/[。！？!?\n]/).map(compact)) {
            const tokens = [...sentence.matchAll(QUANTITY)];
            if (!tokens.length || auxiliaryWater.test(sentence)) continue;
            const split = sentence.match(/([\d.]+)gを([\d.]+)gと([\d.]+)gに分け/);
            if (split) {
                checked++;
                if (Math.abs(Number(split[1]) - Number(split[2]) - Number(split[3])) > 0.11) {
                    issues.push('分割量が一致しません: ' + split[1] + 'g ≠ ' + split[2] + 'g + ' + split[3] + 'g');
                }
            }
            for (const token of tokens) {
                const [, number, separator, , , unit] = token;
                const prefix = sentence.slice(0, token.index);
                const source = '手順' + (index + 1) + '　' + token[0];
                const row = ingredientFor(prefix, stage, rows);
                const count = additionCount(sentence, token);
                if (!row || separator || /各生地|ずつ|あたり/.test(prefix) ||
                    (count === 1 && /残り|一部/.test(prefix)) || !Number.isSafeInteger(count) || count < 1) {
                    unchecked.push(source);
                    continue;
                }
                const quantity = compact(row.item.quantity).replace(/,/g, '');
                const expected = amountInBaseUnit(Number(quantity) * multiplier, row.item.unit || 'g');
                const actual = amountInBaseUnit(toNumber(number), unit);
                if (!quantity || !Number.isFinite(expected?.value) || !actual || expected.kind !== actual.kind) {
                    unchecked.push(source);
                    continue;
                }
                const key = JSON.stringify([stage, row.stage, row.name]);
                if (!additions.has(key)) additions.set(key, { row, stage, expected, parts: [] });
                additions.get(key).parts.push({
                    source, count, value: actual.value * count, unit,
                    isTotal: /(?:合計|全量|計)$/.test(prefix) || /^を(?:用意|計量|確認)/.test(sentence.slice(token.index + token[0].length)),
                    label: token[0] + (count > 1 ? ' × ' + count + '回' : ''),
                });
            }
        }
    }

    for (const { row, stage, expected, parts } of additions.values()) {
        const name = [stage.split('/').at(-1), row.item.name].filter(Boolean).join('の');
        const unit = row.item.unit || 'g';
        const factor = amountInBaseUnit(1, unit).value;
        const compare = entries => {
            checked++;
            const total = entries.reduce((sum, part) => sum + part.value, 0);
            const tolerance = entries.reduce((sum, part) =>
                sum + amountInBaseUnit(0.05 * part.count, part.unit).value, 0);
            const formula = entries.map(part => part.label).join(' ＋ ');
            const combined = entries.some(part => part.count > 1);
            const detail = formula + (combined ? ' ＝ ' + formatAmount(total / factor) + unit : '');
            if (Math.abs(expected.value - total) > Math.max(0.11, tolerance) + 1e-8) {
                issues.push(name + 'の分量が一致しません（作り方 ' + detail + '、材料表 ' + formatAmount(expected.value / factor) + unit + '）');
            } else if (combined) {
                breakdowns.push(name + '　' + detail + '（材料表と一致）');
            }
        };
        const repeat = parts.findIndex(part => part.count > 1);
        if (repeat < 0) {
            // Mentions such as "塩12gを確認" do not imply another addition.
            for (const part of parts) compare([part]);
        } else if (repeat === parts.length - 1 && parts.length <= 2) {
            if (repeat === 1 && parts[0].isTotal) {
                compare([parts[0]]);
                compare([parts[1]]);
            } else {
                compare(parts);
            }
        } else {
            unchecked.push(...parts.map(part => part.source));
        }
    }
    return { checked, unverified: unchecked.length, unchecked, issues, breakdowns };
}
