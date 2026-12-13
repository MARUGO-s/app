import React, { useState } from 'react';
import { amountInBaseUnit } from '../utils/scaleInstructionQuantities.js';
import { parseNumericInput } from '../utils/normalizeNumericInput.js';
import './BreadStageHeading.css';

const format = value => value.toLocaleString('ja-JP', { maximumFractionDigits: 2 });

export function BreadStageHeading({ section, totalFlour, scale = 1 }) {
    const [expanded, setExpanded] = useState(false);
    let grams = 0;
    let ml = 0;

    let cost = 0;
    for (const { item } of section.rows) {
        cost += (parseNumericInput(item.cost) || 0) * scale;
        const quantity = parseNumericInput(item.quantity);
        if (!Number.isFinite(quantity)) continue;
        const amount = amountInBaseUnit(quantity * scale, item.unit || 'g');
        if (amount?.kind === 'weight') {
            grams += amount.value;
        }
        if (amount?.kind === 'volume') ml += amount.value;
    }

    return (
        <div className="bread-stage">
            <h3>
                <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                    <span className="bread-stage__title">{section.title}</span>
                    {section.flourWeight > 0 && totalFlour > 0 && (
                        <span className="bread-stage__flour">
                            粉 {format(section.flourWeight * scale)} g（全体の{format(section.flourWeight / totalFlour * 100)}%）
                        </span>
                    )}
                    <span className="bread-stage__action">{expanded ? '集計を閉じる' : '集計を見る'}</span>
                </button>
            </h3>
            {expanded && (
                <div className="bread-stage__stats">
                    <span>材料 {section.rows.length}点</span>
                    {grams > 0 && <span>重量 {format(grams)} g</span>}
                    {ml > 0 && <span>液量 {format(ml)} ml</span>}
                    <span>原価（税抜） ¥{format(cost)}</span>
                </div>
            )}
        </div>
    );
}

export function BreadPercentBasis({ wholeRecipe, onChange }) {
    return (
        <div className="bread-basis" role="group" aria-label="ベーカーズパーセントの基準">
            <span>ベーカーズ％</span>
            <div>
                <button type="button" aria-pressed={!wholeRecipe} onClick={() => onChange(false)}>工程の粉を100%</button>
                <button type="button" aria-pressed={wholeRecipe} onClick={() => onChange(true)}>全体の粉を100%</button>
            </div>
        </div>
    );
}

export function BreadPartHeading({ part, scale = 1, wholeRecipe, children }) {
    return (
        <div className="bread-part-heading">
            <strong>{part.title}</strong>
            {part.field === 'flours' && (
                <span>{part.basis > 0
                    ? (wholeRecipe ? '全体' : 'この工程') + 'の粉 ' + format(part.basis * scale) + ' g ＝ 100%'
                    : '粉の分量が未設定のため％は非表示'}</span>
            )}
            {children}
        </div>
    );
}
