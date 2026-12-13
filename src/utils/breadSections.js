import { parseNumericInput } from './normalizeNumericInput.js';

function flourWeight(rows) {
    return rows.reduce((sum, { item, field }) => {
        if (field !== 'flours') return sum;
        return sum + (parseNumericInput(item.quantity) || 0);
    }, 0);
}

// Keep the original array indices for editing, pricing, scaling and preview checkboxes.
export function breadSections({ flours = [], breadIngredients = [], ingredientGroups = [], steps = [] }) {
    const groups = new Map((ingredientGroups || []).map(group => [group.id, group.name]));
    const byName = new Map();
    const flourRows = [];
    const otherRows = [];

    function collect(items, field, rows) {
        (items || []).forEach((item, index) => {
            if (!item) return;
            const name = String(item.group || groups.get(item.groupId) || '').trim();
            const group = name === 'Main' || name === '材料' ? '' : name;
            const row = { item, field, index, key: (field === 'flours' ? 'flour-' : 'other-') + index };
            rows.push(row);
            if (!byName.has(group)) byName.set(group, []);
            byName.get(group).push(row);
        });
    }
    collect(flours, 'flours', flourRows);
    collect(breadIngredients, 'breadIngredients', otherRows);

    if (!byName.size || (byName.size === 1 && byName.has(''))) {
        return [
            { key: 'flourGroup', rows: flourRows, flourWeight: flourWeight(flourRows) },
            { key: 'otherIngredients', rows: otherRows, flourWeight: 0 },
        ];
    }

    // Imports keep the PDF order in ingredientGroups even if a stage has no flour.
    const names = new Set([...groups.values(), ...byName.keys()].filter(name => name && byName.has(name)));
    const labels = [...names].map(name => name.split(/\s*[／/]\s*/));
    const sharedTitle = labels.length > 1 && labels.every(parts =>
        parts.length > 1 && parts[0] === labels[0][0] && parts.at(-1)
    );
    if (byName.has('')) names.add('');
    const sections = [...names].map((group, i) => ({
        key: 'stage:' + group,
        group,
        title: group ? (sharedTitle ? labels[i].slice(1).join(' ／ ') : group) : '未分類',
        rows: byName.get(group),
        flourWeight: flourWeight(byName.get(group)),
    }));

    // A reference to the previous starter is not an additional weighed ingredient.
    sections.forEach((section, index) => {
        for (const row of section.rows) {
            const name = String(row.item.name || '').trim();
            const quantity = String(row.item.quantity ?? '').trim();
            if (!/(中種|中だね|中ダネ)$/.test(name) || (quantity && !quantity.startsWith('全量'))) continue;
            const source = sections.slice(0, index).find(stage => stage.title === name || stage.group === name);
            if (!source) continue;
            const useAll = (steps || []).some(step => {
                const text = typeof step === 'string' ? step : step?.text || '';
                return /中(?:種|だね|ダネ).{0,12}全量|全量.{0,12}本(?:捏ね|ごね)/.test(text);
            });
            row.reference = quantity || (useAll ? '全量' : '前工程');
        }
    });
    return sections;
}
