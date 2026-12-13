import React from 'react';
import { calculateCosts, normalizeExtraCosts } from '../utils/extraCosts';
import './ExtraCosts.css';

const yen = (value, byWeight = false) => '¥' + value.toLocaleString('ja-JP', { maximumFractionDigits: byWeight ? 1 : 2 });
const basisText = basis => basis === 'unit' ? '1個あたり' : '仕込み全体';

export function ExtraCostEditor({ rows, onChange }) {
    const editor = React.useRef(null);
    React.useEffect(() => {
        editor.current?.scrollIntoView({ block: 'nearest' });
    }, []);
    const add = (name, basis) => onChange([...rows, { name, amount: '', basis }]);
    const edit = (i, patch) => onChange(rows.map((row, j) => j === i ? { ...row, ...patch } : row));
    const { unit, batch } = calculateCosts({ rows: normalizeExtraCosts(rows), materials: 0 });
    return (
        <section ref={editor} className="extra-editor">
            <h3>追加費用（税込）</h3>
            <p>包装や保存にかかる費用を選んでください。名称は自由に変更できます。</p>
            <div className="extra-editor__actions">
                {['包装代', '梱包費', '保存費', 'その他'].map(name =>
                    <button key={name} type="button" onClick={() => add(name === 'その他' ? '' : name, name === '保存費' ? 'batch' : 'unit')}>＋ {name}</button>
                )}
            </div>
            {rows.map(({ name, amount, basis }, i) => (
                <div className="extra-editor__row" key={i}>
                    <label>費用名<input value={name} placeholder="例：保冷剤" maxLength={60} required onChange={e => edit(i, { name: e.target.value })} /></label>
                    <label>計算単位<select value={basis} onChange={e => edit(i, { basis: e.target.value })}>
                        <option value="unit">1個あたり</option><option value="batch">仕込み全体</option>
                    </select></label>
                    <label>税込金額（円）<input type="number" inputMode="decimal" required min="0.01" step="0.01" placeholder="0" value={amount} onChange={e => edit(i, { amount: e.target.value })} /></label>
                    <button type="button" aria-label={`${name || i + 1}を削除`} onClick={() => onChange(rows.filter((_, j) => i !== j))}>削除</button>
                </div>
            ))}
            <strong>1個あたり {yen(unit)} / 仕込み全体 {yen(batch)}</strong>
            <p>「1個あたり」は販売個数分、「仕込み全体」は分量倍率にかかわらず1回分を加算します。使用量で試算する場合、仕込み全体の費用は出来上がり量に応じて配分します。</p>
            <p>レシピを保存すると原価率シミュレーターに反映されます。材料に登録済みの費用は重複して入力しないでください。</p>
        </section>
    );
}

export function ExtraCostSummary({ rows, costs, onEdit, excluded = [], onToggle }) {
    if (!rows.length && !onEdit) return null;
    const content = (
        <>
            {onEdit && <div><button type="button" onClick={onEdit}>{rows.length ? '費用を編集' : '＋ 包装代・梱包費・保存費を登録'}</button></div>}
            {rows.map((row, i) => (
                <label key={i}>
                    {onToggle && <input type="checkbox" checked={!excluded.includes(i)} onChange={() => onToggle(i)} />}
                    <span>{row.name}（{basisText(row.basis)}）</span><b>{yen(row.amount)}</b>
                </label>
            ))}
            {rows.length > 0 && <>
                {onToggle && <small>チェックを外すと今回の試算から除外できます。</small>}
                {!costs.totals ? <p>{costs.byWeight && !costs.perUnit ? '出来上がり量を確認してください。' : '合計を計算するには個数を入力してください。'}</p> : <>
                    <div>追加費用の合計<b>{yen(costs.totals.extras, costs.byWeight)}</b></div>
                    <div><strong>費用込み合計原価（税込）</strong><strong>{yen(costs.totals.total, costs.byWeight)}</strong></div>
                </>}
            </>}
        </>
    );
    if (!onToggle) {
        return <div className="extra-summary"><div><strong>追加費用（税込）</strong></div>{content}</div>;
    }
    return (
        <details className="extra-summary">
            <summary>
                <strong>追加費用（税込）</strong>
                <span>{rows.length ? `${rows.length - excluded.length}/${rows.length}件を適用` : '未登録'}</span>
            </summary>
            {content}
        </details>
    );
}

export function CostBreakdown({ costs: { perUnit, byWeight, totals }, usageGrams, servings }) {
    const showTotal = totals && servings > 1;
    return (
        <table className="cost-breakdown" aria-label="原価の内訳（税込）">
            <thead>
                <tr>
                    <th scope="col">税込</th>
                    <th scope="col">1個あたり{byWeight && `（${usageGrams}g）`}</th>
                    {showTotal && <th scope="col">{servings}個分</th>}
                </tr>
            </thead>
            <tbody>
                {[['materials', '材料原価'], ['extras', '追加費用'], ['total', '合計原価']].map(([field, label]) => (
                    <tr key={field}>
                        <th scope="row">{label}</th>
                        <td>{yen(perUnit[field], byWeight)}</td>
                        {showTotal && <td>{yen(totals[field], byWeight)}</td>}
                    </tr>
                ))}
            </tbody>
        </table>
    );
}
