// Amounts are entered tax-inclusive. Batch charges apply once to the displayed batch.
export function normalizeExtraCosts(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(row => {
        const name = typeof row?.name === 'string' ? row.name.trim() : '';
        const amount = Number(row?.amount);
        if (!name || !Number.isFinite(amount) || amount <= 0 || !['unit', 'batch'].includes(row.basis)) return [];
        return [{ name, amount, basis: row.basis }];
    });
}

export function calculateCosts({ materials, rows, servings, weight, usage, price }) {
    let batch = 0;
    let unit = 0;
    for (const row of rows) {
        if (row.basis === 'unit') unit += row.amount;
        else batch += row.amount;
    }
    const materialTotal = Math.round(materials);
    const validCount = Number.isFinite(servings) && servings > 0;
    const extras = validCount ? batch + unit * servings : (unit ? null : batch);
    const costNum = extras === null ? null : materialTotal + extras;
    // Only materials and batch expenses are apportioned. One package is used per portion.
    const portion = (base, quantity) => ({
        materials: materialTotal / base * quantity,
        extras: batch / base * quantity + unit,
        total: (materialTotal + batch) / base * quantity + unit,
    });
    const perUnit = validCount ? portion(servings, 1) : null;
    const perUsage = Number.isFinite(weight) && weight > 0 && Number.isFinite(usage) && usage >= 0
        ? portion(weight, usage) : null;
    const unitCost = perUnit?.total ?? null;
    const usageCost = perUsage?.total ?? null;
    const totalSales = validCount && price > 0 ? price * servings : null;
    return {
        unit, batch, extras, costNum, unitCost, usageCost, perUnit, perUsage, totalSales,
        costRate: totalSales ? costNum / totalSales * 100 : null,
        usageCostRate: usageCost !== null && price > 0 ? usageCost / price * 100 : null,
    };
}
