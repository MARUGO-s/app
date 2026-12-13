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
    const shared = Math.round(materials) + batch;
    const validCount = Number.isFinite(servings) && servings > 0;
    const extras = validCount ? batch + unit * servings : (unit ? null : batch);
    const costNum = extras === null ? null : Math.round(materials) + extras;
    const unitCost = validCount ? shared / servings + unit : null;
    // A portion uses a fraction of the batch, but always one complete package.
    const usageCost = Number.isFinite(weight) && weight > 0 && Number.isFinite(usage) && usage >= 0
        ? shared / weight * usage + unit : null;
    const totalSales = validCount && price > 0 ? price * servings : null;
    return {
        unit, batch, extras, costNum, unitCost, usageCost, totalSales,
        costRate: totalSales ? costNum / totalSales * 100 : null,
        usageCostRate: usageCost !== null && price > 0 ? usageCost / price * 100 : null,
    };
}
