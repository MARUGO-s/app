import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixtureCsv = (name = '202605.csv') => new File(
    ['材料名,単価,単位,業者\r\nテスト粉,200,kg,テスト\r\n'], name, { type: 'text/csv' }
);
const createRecipe = (id, name = 'テスト粉', bread = false) => ({
    id, title: id, description: '', ingredients: [
        { _meta: true, type: bread ? 'bread' : 'normal' },
        { name, purchaseCost: 100, cost: 50, quantity: 500, ...(bread ? { _group: 'flour' } : {}) }
    ], steps: [], tags: []
});

async function fixture({ uploadPath, readback, listError, missingList, updateResults = {}, recipes = [createRecipe('r1')] } = {}) {
    const stored = new Map();
    const uploads = [];
    const patches = [];
    const supabase = {
        auth: { async getUser() { return { data: { user: { id: 'test-user' } }, error: null }; } },
        storage: { from(bucket) {
            assert.equal(bucket, 'app-data');
            return {
                async upload(key, file, options) {
                    uploads.push({ key, file, options });
                    stored.set(key, file);
                    return { data: { path: uploadPath ?? key }, error: null };
                },
                async download(key) {
                    if (readback) return readback(key, stored.get(key));
                    return { data: stored.get(key) ?? null, error: null };
                },
                async list(userId) {
                    return { data: missingList ? [] : [...stored.keys()].filter(k => k.startsWith(userId + '/'))
                        .map(k => ({name: k.slice(userId.length + 1)})), error: listError ?? null };
                }
            };
        } },
        from(table) {
            assert.equal(table, 'recipes');
            return {
                async select() { return { data: structuredClone(recipes), error: null }; },
                update(payload) { return { eq(column, id) {
                    assert.equal(column, 'id');
                    patches.push({ id, payload });
                    return { async select(columns) {
                        assert.equal(columns, 'id,ingredients');
                        if (updateResults[id]) return updateResults[id](payload);
                        return { data: [{ id, ingredients: JSON.parse(JSON.stringify(payload.ingredients)) }], error: null };
                    } };
                }}; }
            };
        }
    };
    // Load the actual services in a VM with only a synthetic Supabase module.
    // There is no fetch, network, credentials, or production data in this environment.
    const context = vm.createContext({ File, Blob, TextEncoder, TextDecoder, btoa, atob,
        console: { error() {}, warn() {}, log() {} }, setTimeout, clearTimeout });
    const fake = new vm.SyntheticModule(['supabase'], function () { this.setExport('supabase', supabase); }, { context });
    const modules = new Map();
    async function load(filePath) {
        const absolute = path.resolve(root, filePath);
        if (/[/]supabase(?:\.js)?$/.test(absolute)) return fake;
        if (modules.has(absolute)) return modules.get(absolute);
        const module = new vm.SourceTextModule(await readFile(absolute, 'utf8'), { context, identifier: absolute });
        modules.set(absolute, module);
        return module;
    }
    const linker = (specifier, referencing) => load(path.resolve(path.dirname(referencing.identifier), specifier));
    const priceModule = await load('src/services/purchasePriceService.js');
    await priceModule.link(linker); await priceModule.evaluate();
    const recipeModule = await load('src/services/recipeService.js');
    await recipeModule.link(linker); await recipeModule.evaluate();
    return { uploads, patches, stored, price: priceModule.namespace.purchasePriceService,
        valid: priceModule.namespace.isValidPriceCsvFile, recipes: recipeModule.namespace.recipeService };
}

test('reject React click-like object, empty file, wrong extension before writing', async () => {
    const f = await fixture();
    for (const invalid of [{ type: 'click' }, { name: '202605.csv', size: 15 }, new File([], 'test.csv'),
        new File(['x'], 'test.txt', { type: 'text/csv' })]) {
        const r = await f.price.uploadPriceList(invalid);
        assert.equal(r.success, false);
    }
    assert.equal(f.uploads.length, 0);
});

test('real CSV stored under correct name and original bytes, including non-ASCII and uppercase names', async () => {
    const f = await fixture();
    for (const name of ['202605.csv', '材料.CSV']) {
        const file = fixtureCsv(name);
        const r = await f.price.uploadPriceList(file);
        assert.equal(r.success, true);
        assert.match(r.storageName, /\.csv$/i);
        if (name === '202605.csv') assert.equal(r.storageName, name);
        assert.equal(f.uploads.at(-1).file, file);
        assert.deepEqual(await f.stored.get('test-user/' + r.storageName).arrayBuffer(), await file.arrayBuffer());
    }
});

test('HTTP success with wrong path, missing body, wrong length or same-size corrupted bytes is not verified', async () => {
    for (const config of [
        { uploadPath: 'test-user/pricecsv--' },
        { readback: () => ({ data: null, error: null }) },
        { readback: () => ({ data: new Blob(['[object Object]']), error: null }) },
        { readback: (_key, file) => ({ data: new Blob([new Uint8Array(file.size)]), error: null }) },
        { readback: () => ({ data: null, error: new Error('download failed') }) },
    ]) {
        const f = await fixture(config);
        const r = await f.price.uploadPriceList(fixtureCsv());
        assert.equal(r.success, false);
        assert.equal(r.storageUnverified, true);
        assert.equal(f.patches.length, 0);
    }
});

test('strict price merge fails when newly saved file is missing from listing or list fails', async () => {
    for (const config of [{ missingList: true }, { listError: new Error('bad listing') }]) {
        const f = await fixture(config);
        assert.equal((await f.price.uploadPriceList(fixtureCsv())).success, true);
        await assert.rejects(f.price.fetchPriceList(null, { strict: true, requiredStorageName: '202605.csv' }));
        assert.equal(f.patches.length, 0);
    }
});

test('original normal and bread cost formulas, only confirmed updates count; error/zero/mismatch excluded', async () => {
    const f = await fixture({
        recipes: [createRecipe('ok'), createRecipe('bread', 'テスト粉', true),
            createRecipe('error'), createRecipe('zero'), createRecipe('wrong')],
        updateResults: {
            error: () => ({ data: null, error: new Error('denied') }),
            zero: () => ({ data: [], error: null }),
            wrong: p => ({ data: [{ id: 'wrong', ingredients: p.ingredients.map(x => ({...x, purchaseCost: 0})) }], error: null })
        }
    });
    await f.price.uploadPriceList(fixtureCsv());
    const priceMap = await f.price.fetchPriceList(null, { strict: true, requiredStorageName: '202605.csv' });
    const r = await f.recipes.updateRecipeCosts(priceMap);
    assert.equal(r.updatedCount, 2);
    assert.equal(r.failedCount, 3);
    assert.deepEqual(Array.from(r.updatedRecipes, x => x.id).sort(), ['bread', 'ok']);
    for (const item of r.updatedRecipes) assert.equal(item.newCost, 100);
});

async function runUi(f, mode) {
    const source = await readFile(path.join(root, 'src/components/DataManagement.jsx'), 'utf8');
    const button = await readFile(path.join(root, 'src/components/Button.jsx'), 'utf8');
    assert.match(button, /<button[^>]*\{\.\.\.props\}/);
    const binding = source.match(/onClick=\{(\(\) => handleUpload\(\))\}/)?.[1];
    assert.ok(binding, 'upload button must not pass click event as a file');
    const pick = source.slice(source.indexOf('    const handleFileChange ='), source.indexOf('    const resetCsvDragState ='));
    const drop = source.slice(source.indexOf('    const handleCsvDrop ='), source.indexOf('    const handleUpload ='));
    const upload = source.slice(source.indexOf('    const handleUpload ='), source.indexOf('    const handleDeleteFile ='))
        .replace("await import('../services/recipeService')", 'await loadRecipeService()');
    const status = [];
    let recalcCalls = 0;
    let done;
    const complete = new Promise(resolve => { done = resolve; });
    const document = { getElementById() { return { value: '' }; } };
    const make = new Function('purchasePriceService', 'isValidPriceCsvFile', 'loadRecipeService',
        'document', 'status', 'done', `
        let file = null, isUploading = false;
        const setFile = value => { file = value; };
        const setIsUploading = value => { isUploading = value; if (!value) done(); };
        const setStatus = value => status.push(value);
        const setCostUpdateResult = () => {}, setSummaryModalOpen = () => {}, setActiveSummaryTab = () => {};
        const loadData = () => {}, resetCsvDragState = () => {};
        const isCsvFile = isValidPriceCsvFile;
        ${pick} ${drop} ${upload}
        return { pick: handleFileChange, drop: handleCsvDrop, click: ${binding} };
    `);
    const handlers = make(f.price, f.valid, async () => ({
        recipeService: { async updateRecipeCosts(map) { recalcCalls++; return f.recipes.updateRecipeCosts(map); } }
    }), document, status, done);
    const file = fixtureCsv();
    if (mode === 'click') {
        handlers.pick({target: {files: [file], value: file.name}});
        await handlers.click({type: 'click', nativeEvent: {}});
    } else {
        handlers.drop({preventDefault() {}, stopPropagation() {}, dataTransfer: {files: [file]}});
        await complete;
    }
    return { status, recalcCalls, file };
}

test('actual DataManagement click callback and drop handler send the selected File, then recalculate', async () => {
    for (const mode of ['click', 'drop']) {
        const f = await fixture();
        const r = await runUi(f, mode);
        assert.equal(f.uploads.length, 1);
        assert.equal(f.uploads[0].file, r.file);
        assert.equal(f.uploads[0].key, 'test-user/202605.csv');
        assert.equal(r.recalcCalls, 1);
        assert.equal(r.status.at(-1).type, 'success');
    }
});

test('actual UI blocks recalculation on corrupted storage or missing file in merged listing', async () => {
    for (const config of [{ readback: () => ({data: new Blob(['[object Object]']), error: null}) }, { missingList: true }]) {
        const f = await fixture(config);
        const r = await runUi(f, 'click');
        assert.equal(r.recalcCalls, 0);
        assert.equal(f.patches.length, 0);
        assert.equal(r.status.at(-1).type, 'warning');
    }
});

test('historical FIM import preserves a later transaction price and handles Shift-JIS bytes', async () => {
    // Shift-JIS bytes for "テスト粉" (synthetic item), no real transaction data.
    const item = new Uint8Array([0x83,0x65,0x83,0x58,0x83,0x67,0x95,0xb2]);
    const fim = (date, price, filename) => {
        const columns = Array(42).fill('');
        columns[0] = 'D'; columns[1] = date; columns[8] = 'Vendor';
        columns[14] = 'NAME'; columns[18] = String(price); columns[20] = 'kg';
        const [pre, post] = columns.join(',').split('NAME');
        return new File([pre, item, post, '\r\n'], filename, {type:'text/csv'});
    };
    const f = await fixture();
    const recent = fim('2026/11/30', 300, '202611.csv');
    const older = fim('2026/05/31', 200, '202605.csv');
    assert.equal((await f.price.uploadPriceList(recent)).success, true);
    assert.equal((await f.price.uploadPriceList(older)).success, true);
    const map = await f.price.fetchPriceList(null, {strict:true, requiredStorageName:'202605.csv'});
    assert.equal(map.get('テスト粉').price, 300);
    assert.deepEqual(await f.stored.get('test-user/202605.csv').arrayBuffer(), await older.arrayBuffer());
});

test('actual UI reports partial recipe update as warning, not all-success', async () => {
    const f = await fixture({
        recipes: [createRecipe('ok'), createRecipe('bad')],
        updateResults:{ bad: () => ({data:[],error:null}) }
    });
    const r = await runUi(f, 'click');
    assert.equal(r.recalcCalls, 1);
    assert.equal(r.status.at(-1).type, 'warning');
    assert.match(r.status.at(-1).message, /成功 1 件、失敗・未確認 1 件/);
});
