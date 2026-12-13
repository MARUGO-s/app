import { isBreadFlourName } from './breadFlour.js';
import { toHalfWidthNumericString } from './normalizeNumericInput.js';

const BREAD_KEYWORDS = ['ベーカーズ', 'baker', '生地', 'パン', '発酵', 'dough', 'fermentation'];
const FLOUR_KEYWORDS = ['flour', '強力粉', '薄力粉', '準強力粉', '中力粉', '全粒粉', 'ライ麦粉', 'フランス粉', 'デュラムセモリナ', '粉'];
const YEAST_KEYWORDS = ['yeast', 'イースト', '酵母', 'ルヴァン'];

const toStringSafe = (value) => String(value || '').trim();

const getIngredientName = (ingredient) => {
  if (typeof ingredient === 'string') return toStringSafe(ingredient);
  if (ingredient && typeof ingredient === 'object') return toStringSafe(ingredient.name);
  return '';
};

const hasKeyword = (text, keywords) => {
  const lowerText = toStringSafe(text).toLowerCase();
  return keywords.some((keyword) => lowerText.includes(String(keyword).toLowerCase()));
};

// The bread editor uses numeric inputs and calculates baker's percentages in grams.
const toBreadItem = (ingredient) => {
  if (typeof ingredient === 'string') return { name: ingredient, quantity: '', unit: 'g' };
  const quantity = toHalfWidthNumericString(ingredient.quantity).trim();
  const unit = toStringSafe(ingredient.unit).normalize('NFKC').toLowerCase();
  const weight = quantity.normalize('NFKC').match(/^(\d+(?:\.\d+)?)\s*(kg|g|キログラム|グラム)?$/i);
  if (!weight) return ingredient;
  const weightUnit = weight[2]?.toLowerCase() || unit;
  if (weightUnit === 'kg' || weightUnit === 'キログラム') {
    const grams = Number(weight[1]) * 1000;
    return { ...ingredient, quantity: String(Number(grams.toFixed(9))), unit: 'g' };
  }
  if (!weightUnit || weightUnit === 'g' || weightUnit === 'グラム') {
    return { ...ingredient, quantity: weight[1], unit: 'g' };
  }
  return { ...ingredient, quantity };
};

const splitBreadIngredients = (ingredients) => {
  const flours = [];
  const breadIngredients = [];
  for (const ingredient of ingredients) {
    if (!ingredient) continue;
    const bucket = isBreadFlourName(getIngredientName(ingredient)) ? flours : breadIngredients;
    const item = toBreadItem(ingredient);
    const group = item.group === 'Main' || item.group === '材料' ? undefined : item.group;
    bucket.push({ ...item, group });
  }
  return { flours, breadIngredients };
};

// 既存の通常レシピも、初回の切り替え時に現在の編集内容からパン用の材料を作る。
export const switchToBread = (form) => {
  if (form.type === 'bread') return form;
  const existing = [...(form.flours || []), ...(form.breadIngredients || [])];
  if (existing.some(item => item && (item.name || item.quantity || item.purchaseCost || item.cost))) {
    return { ...form, type: 'bread' };
  }
  const ingredients = form.ingredientSections?.flatMap(section =>
    section.items.map(item => ({ ...item, group: section.name, groupId: section.id }))
  ) ?? form.ingredients ?? [];
  return { ...form, type: 'bread', ...splitBreadIngredients(ingredients) };
};

export const getImportTypeMode = (options) => {
  if (options?.mode !== 'image' && options?.mode !== 'pdf') return 'auto';
  return options.recipeType === 'bread' ? 'bread' : 'normal';
};

const detectBreadRecipe = (recipeData) => {
  const title = toStringSafe(recipeData?.title || recipeData?.name);
  const ingredients = Array.isArray(recipeData?.ingredients) ? recipeData.ingredients : [];

  const titleMatch = hasKeyword(title, BREAD_KEYWORDS);
  const hasYeast = ingredients.some((ingredient) => hasKeyword(getIngredientName(ingredient), YEAST_KEYWORDS));
  const hasFlour = ingredients.some((ingredient) => {
    const name = getIngredientName(ingredient);
    return hasKeyword(name, FLOUR_KEYWORDS) && !name.includes('粉糖');
  });
  const hasPercent = ingredients.some((ingredient) => {
    if (!ingredient || typeof ingredient !== 'object') return false;
    return String(ingredient.quantity || '').includes('%') || String(ingredient.unit || '').includes('%');
  });

  return hasPercent || hasYeast || (titleMatch && hasFlour);
};

const mergeBreadItemsToIngredients = (recipeData) => {
  const currentIngredients = Array.isArray(recipeData.ingredients) ? recipeData.ingredients : [];
  if (currentIngredients.length > 0) return currentIngredients;

  const flours = Array.isArray(recipeData.flours) ? recipeData.flours : [];
  const others = Array.isArray(recipeData.breadIngredients) ? recipeData.breadIngredients : [];
  if (flours.length === 0 && others.length === 0) return currentIngredients;
  return [...flours, ...others];
};

// mode:
// - "auto": existing heuristic behavior (for URL import etc.)
// - "normal": force normal recipe
// - "bread": force bread recipe
export const applyImportedRecipeType = (recipeData, mode = 'auto') => {
  const next = { ...(recipeData || {}) };
  const ingredients = mergeBreadItemsToIngredients(next);
  next.ingredients = ingredients;

  const shouldUseBread =
    mode === 'bread' ||
    (mode === 'auto' && detectBreadRecipe({ ...next, ingredients }));

  if (shouldUseBread) {
    const { flours, breadIngredients } = splitBreadIngredients(ingredients);
    next.type = 'bread';
    next.flours = flours;
    next.breadIngredients = breadIngredients;
  } else {
    next.type = 'normal';
    next.flours = [];
    next.breadIngredients = [];
  }

  return next;
};

