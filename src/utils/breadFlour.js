// パンレシピの粉振り分け用: 元レシピの粉リストに名前一致しない新規材料でも、粉系の名称なら粉欄に入れる。
// 粉グループが空だとベーカーズ%の基準が0gになり全材料が0%表示になるため、銘柄粉も確実に拾う。
const BREAD_FLOUR_NAME_PATTERN = /(?:強力|薄力|中力|準強力|全粒|ライ麦|米|そば|蕎麦|大麦|玄米|フランス|パン用|製パン用|石臼挽き|スペルト)粉|^ライ粉|小麦粉|セモリナ|デュラム|グラハム|マニトバ|リスドォル|カメリヤ|スーパーキング|ゆめちから|キタノカオリ|春よ恋|はるゆたか|イーグル|オーション|manitoba|flour/i;
// 「〜粉」で終わっても基準粉として扱わないもの（衣・打ち粉・和粉・「粉◯◯」系の粉末材料）
const BREAD_NON_FLOUR_NAME_PATTERN = /パン粉|打ち粉|きな粉|片栗粉|浮き粉|葛粉|くず粉|わらび粉|抹茶粉|ココア粉|粉糖|粉砂糖|粉乳|粉チーズ|粉ゼラチン|粉寒天|粉山椒/;
// Normalize the brand as printed on bags and in PDF line breaks.
const isAlphaFlour = name => /^(?:日清製粉(?:株式会社)?)?アルファフラワーZ?(?:$|[(【0-9])/.test(
    String(name ?? '').normalize('NFKC').toUpperCase().replace(/[\s・‐-]/g, '')
);

// Correct old imports on read without modifying the saved recipe or losing costs and stages.
export function normalizeBreadFlours(recipe) {
    if (recipe?.type !== 'bread' || !Array.isArray(recipe.breadIngredients)) return recipe;
    const move = item => !item?.excludeFromFlour && isAlphaFlour(item?.name);
    const extra = recipe.breadIngredients.filter(move);
    if (!extra.length) return recipe;
    return {
        ...recipe,
        flours: [...(recipe.flours || []), ...extra],
        breadIngredients: recipe.breadIngredients.filter(item => !move(item)),
    };
}

export const isBreadFlourName = (text) => {
    if (!text || BREAD_NON_FLOUR_NAME_PATTERN.test(text)) return false;
    // 銘柄名＋粉や地粉も基準に含め、香辛料・調味料の粉末は除く。
    if (/(?:カレー|カリー|山椒|胡椒|こしょう|コショウ|唐辛子|とうがらし|スパイス|シナモン|生姜|しょうが|ニンニク|にんにく|ガーリック|オニオン|だし|出汁|フライ)粉/.test(text)) return false;
    return isAlphaFlour(text) || BREAD_FLOUR_NAME_PATTERN.test(text) || /粉\s*(?:[（(【[].*)?$/.test(text);
};
