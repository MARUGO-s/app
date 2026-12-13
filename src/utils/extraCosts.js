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
    const byWeight = Number.isFinite(usage) && usage > 0;
    const validWeight = Number.isFinite(weight) && weight > 0;
    // Usage is the weight of one sale. Without it the count divides the entire batch.
    const fraction = byWeight ? (validWeight ? usage / weight : null) : (validCount ? 1 / servings : null);
    const perUnit = fraction === null ? null : {
        materials: materialTotal * fraction,
        extras: batch * fraction + unit,
        total: (materialTotal + batch) * fraction + unit,
    };
    const totals = validCount && perUnit ? {
        materials: byWeight ? perUnit.materials * servings : materialTotal,
        extras: byWeight ? perUnit.extras * servings : batch + unit * servings,
        total: byWeight ? perUnit.total * servings : materialTotal + batch + unit * servings,
    } : null;
    const totalSales = totals && price > 0 ? price * servings : null;
    return {
        unit, batch, byWeight, perUnit, totals, totalSales,
        costRate: perUnit && price > 0 ? perUnit.total / price * 100 : null,
        grossProfit: totalSales === null ? null : totalSales - totals.total,
    };
}
