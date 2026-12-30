import { normalizeExtraCosts } from '../utils/extraCosts.js';
import { supabase } from '../supabase'
import { normalizeIngredientKey } from '../utils/normalizeIngredientKey.js';

const withTimeout = async (promise, ms, label) => {
    let t = null;
    try {
        const timeoutPromise = new Promise((_, reject) => {
            t = setTimeout(() => reject(new Error(`${label || 'operation'} timed out after ${ms}ms`)), ms);
        });
        return await Promise.race([promise, timeoutPromise]);
    } finally {
        if (t) clearTimeout(t);
    }
};

const toLoggableError = (error) => {
    if (!error) return null;
    return {
        message: error.message || String(error),
        code: error.code || null,
        details: error.details || null,
        hint: error.hint || null,
    };
};

const parseTextArrayMaybe = (value) => {
    if (Array.isArray(value)) return value.map(v => String(v)).filter(Boolean);
    if (typeof value !== 'string') return [];
    const raw = value.trim();
    if (!raw) return [];
    if (raw.startsWith('{') && raw.endsWith('}')) {
        const body = raw.slice(1, -1);
        if (!body) return [];
        return body
            .split(',')
            .map(v => v.trim().replace(/^"(.*)"$/, '$1'))
            .filter(Boolean);
    }
    return [];
};

const normalizeRpcTagArray = (payload) => {
    if (payload == null) return [];

    if (Array.isArray(payload)) {
        if (payload.every(v => typeof v === 'string')) return payload.filter(Boolean);
        if (payload.length === 1 && payload[0] && typeof payload[0] === 'object') {
            const firstObj = payload[0];
            const firstVal = Object.values(firstObj)[0];
            return parseTextArrayMaybe(firstVal);
        }
        return [];
    }

    if (typeof payload === 'object') {
        const firstVal = Object.values(payload)[0];
        return parseTextArrayMaybe(firstVal);
    }

    return parseTextArrayMaybe(payload);
};

const normalizeRecipeTags = (rawTags) => {
    if (Array.isArray(rawTags)) return rawTags.map(v => String(v)).filter(Boolean);
    if (typeof rawTags === 'string') {
        const trimmed = rawTags.trim();
        if (!trimmed) return [];
        // Handle Postgres text[] string format first.
        const pgArray = parseTextArrayMaybe(trimmed);
        if (pgArray.length > 0) return pgArray;
        // Fallback for legacy comma-separated string tags.
        return trimmed.split(',').map(v => v.trim()).filter(Boolean);
    }
    return [];
};

const RECIPE_IMAGE_PUBLIC_PATH = '/storage/v1/object/public/recipe-images/';
const RECIPE_IMAGE_MAX_BYTES = 12 * 1024 * 1024;
const RECIPE_IMAGE_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/avif',
    'image/heic',
    'image/heif',
]);

const getRecipeImageObjectPath = (imageUrl) => {
    try {
        const parsed = new URL(String(imageUrl || ''));
        const markerIndex = parsed.pathname.indexOf(RECIPE_IMAGE_PUBLIC_PATH);
        if (markerIndex < 0) return null;
        const encodedPath = parsed.pathname.slice(markerIndex + RECIPE_IMAGE_PUBLIC_PATH.length);
        return encodedPath
            .split('/')
            .map(segment => decodeURIComponent(segment))
            .filter(Boolean)
            .join('/') || null;
    } catch {
        return null;
    }
};

const getCurrentUserOwnerKeys = (currentUser) => {
    const keys = new Set();
    if (currentUser?.id) keys.add(`owner:${String(currentUser.id)}`);
    if (currentUser?.displayId) keys.add(`owner:${String(currentUser.displayId)}`);
    return keys;
};

const canCurrentUserAccessDeletedRecipe = (recipe, currentUser) => {
    if (!currentUser) return false;

    const deletedBy = recipe?.deleted_by_user_id || recipe?.deletedByUserId || null;
    if (deletedBy && currentUser.id && String(deletedBy) === String(currentUser.id)) {
        return true;
    }

    const ownerKeys = getCurrentUserOwnerKeys(currentUser);
    if (ownerKeys.size === 0) return false;

    const ownerTags = normalizeRecipeTags(recipe?.tags).filter(tag => tag.startsWith('owner:'));
    return ownerTags.some(tag => ownerKeys.has(tag));
};

const shouldUseLocalRecipeFallback = (error) => {
    if (!error) return false;

    const code = String(error.code || '').toUpperCase();
    const status = Number(error.status || error.statusCode || error?.cause?.status || 0);
    const message = String(error.message || '').toLowerCase();
    const details = String(error.details || '').toLowerCase();

    // Permission/RLS/schema errors should be surfaced to user, not masked by local fallback.
    if (
        code === '42501' ||
        code.startsWith('PGRST') ||
        message.includes('row-level security') ||
        message.includes('permission denied') ||
        message.includes('violates row-level security') ||
        message.includes('invalid input syntax') ||
        message.includes('column') ||
        details.includes('row-level security')
    ) {
        return false;
    }

    // HTTP style transient failures
    if ([408, 425, 429, 500, 502, 503, 504].includes(status)) {
        return true;
    }

    // Only fallback for transient/offline/timeout style failures.
    return (
        message.includes('failed to fetch') ||
        message.includes('network') ||
        message.includes('timeout') ||
        message.includes('timed out') ||
        message.includes('load failed') ||
        message.includes('abort') ||
        message.includes('temporarily unavailable')
    );
};

const isAuthSessionError = (error) => {
    if (!error) return false;
    const status = Number(error.status || error.statusCode || error?.cause?.status || 0);
    const code = String(error.code || '').toUpperCase();
    const message = String(error.message || '').toLowerCase();
    return (
        status === 401 ||
        code === 'PGRST301' ||
        message.includes('jwt') ||
        message.includes('token') ||
        message.includes('session') ||
        message.includes('expired') ||
        message.includes('not authenticated')
    );
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const RECIPE_LIST_CACHE_KEY = 'recipe_list_cache';
const RECIPE_LIST_CACHE_MAX_AGE = 5 * 60 * 1000; // 5 minutes
const RECENT_VIEWS_MAX_ITEMS = 20;

const saveRecipeListCache = (recipes, userId) => {
    try {
        // Save minimal data for list display (strip heavy fields)
        const minimal = (recipes || []).map(r => ({
            id: r.id,
            title: r.title,
            description: r.description,
            image: r.image,
            servings: r.servings,
            prepTime: r.prepTime,
            cookTime: r.cookTime,
            course: r.course,
            category: r.category,
            country: r.country,
            storeName: r.storeName,
            store_name: r.store_name,
            tags: r.tags,
            created_at: r.created_at,
            updated_at: r.updated_at,
            type: r.type,
            sourceUrl: r.sourceUrl,
        }));
        localStorage.setItem(RECIPE_LIST_CACHE_KEY, JSON.stringify({
            userId,
            updatedAt: Date.now(),
            recipes: minimal,
        }));
    } catch {
        // Storage full or not available – ignore
    }
};

const loadRecipeListCache = (userId) => {
    try {
        const raw = localStorage.getItem(RECIPE_LIST_CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        // Must belong to same user and not be too old
        if (parsed.userId !== userId) return null;
        if (Date.now() - parsed.updatedAt > RECIPE_LIST_CACHE_MAX_AGE) return null;
        return parsed.recipes || null;
    } catch {
        return null;
    }
};

export const recipeService = {
    // Cache for detected query pattern (avoid repeated fallback attempts)
    _queryPattern: null,
    _queryPatternCache: new Map(),
    _showMasterPrefCache: new Map(), // userId -> { value: boolean, updatedAt: number }
    _masterOwnerTagsCache: { value: new Set(['owner:yoshito', 'owner:admin']), updatedAt: 0 },

    /**
     * Return cached recipe list from localStorage (synchronous, instant).
     * Returns null if no valid cache exists.
     */
    getCachedRecipes(userId) {
        return loadRecipeListCache(userId);
    },

    saveCachedRecipes(recipes, userId) {
        saveRecipeListCache(recipes, userId);
    },

    isTransientError(error) {
        return shouldUseLocalRecipeFallback(error);
    },

    async _ensureActiveSession() {
        try {
            const { data, error } = await withTimeout(
                supabase.auth.getSession(),
                6000,
                'auth.getSession(write)'
            );
            if (error) throw error;
            const session = data?.session;
            if (!session) return;

            const expiresAtMs = Number(session.expires_at || 0) * 1000;
            const isNearExpiry = expiresAtMs > 0 && (expiresAtMs - Date.now()) < 90_000;
            if (isNearExpiry) {
                await withTimeout(
                    supabase.auth.refreshSession(),
                    8000,
                    'auth.refreshSession(write)'
                );
            }
        } catch (error) {
            // Some writes are allowed without a session (e.g. local/offline fallback),
            // so do not hard-fail here; write operations will surface real auth errors.
            if (isAuthSessionError(error)) {
                try {
                    await withTimeout(
                        supabase.auth.refreshSession(),
                        8000,
                        'auth.refreshSession(recover)'
                    );
                } catch {
                    // ignore
                }
            }
        }
    },

    async _getCurrentUserId() {
        try {
            const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
            if (!sessionError && sessionData?.session?.user?.id) {
                return sessionData.session.user.id;
            }
        } catch {
            // ignore — fall through to getUser()
        }
        try {
            const { data, error } = await withTimeout(
                supabase.auth.getUser(),
                6000,
                'auth.getUser(recent_views)'
            );
            if (error) throw error;
            return data?.user?.id || null;
        } catch {
            return null;
        }
    },

    async _resolveShowMasterPreference(currentUser, timeoutMs = 15000) {
        const fallback = currentUser?.showMasterRecipes === true;
        const userId = currentUser?.id;
        if (!userId) return fallback;

        const cached = this._showMasterPrefCache.get(userId);
        const now = Date.now();
        // If auth-context value changed locally, prioritize it immediately.
        if (cached && cached.value !== fallback) {
            this._showMasterPrefCache.set(userId, { value: fallback, updatedAt: now });
            return fallback;
        }
        // 30 sec cache to reduce extra profile queries
        if (cached && now - cached.updatedAt < 30000) {
            return cached.value;
        }

        try {
            const { data, error } = await withTimeout(
                supabase
                    .from('profiles')
                    .select('show_master_recipes')
                    .eq('id', userId)
                    .single(),
                Math.min(3000, timeoutMs / 3),
                'profiles.select(show_master_recipes)'
            );
            if (error) throw error;
            const value = data?.show_master_recipes === true;
            this._showMasterPrefCache.set(userId, { value, updatedAt: now });
            return value;
        } catch {
            // Fallback to in-memory auth state if profile fetch fails.
            this._showMasterPrefCache.set(userId, { value: fallback, updatedAt: now });
            return fallback;
        }
    },

    async _resolveMasterOwnerTags(timeoutMs = 15000) {
        const now = Date.now();
        if (this._masterOwnerTagsCache?.value && now - this._masterOwnerTagsCache.updatedAt < 30000) {
            return this._masterOwnerTagsCache.value;
        }

        try {
            const { data, error } = await withTimeout(
                supabase.rpc('get_master_recipe_owner_tags'),
                Math.min(3000, timeoutMs / 3),
                'rpc.get_master_recipe_owner_tags'
            );
            if (error) throw error;
            const tags = normalizeRpcTagArray(data);
            const nextSet = new Set(tags.length > 0 ? tags : ['owner:yoshito', 'owner:admin']);
            this._masterOwnerTagsCache = { value: nextSet, updatedAt: now };
            return nextSet;
        } catch {
            const fallback = this._masterOwnerTagsCache?.value || new Set(['owner:yoshito', 'owner:admin']);
            this._masterOwnerTagsCache = { value: fallback, updatedAt: now };
            return fallback;
        }
    },

    async fetchRecipes(currentUser, {
        timeoutMs = 15000,
        includeIngredients = true,
        includeSources = true,
        offset = 0,
        limit = null,
        skipCacheSave = false,
        returnMeta = false,
        /** 管理者のみ: true のとき他ユーザーのレシピのみ一覧に含める（自分のレシピは除外） */
        viewAllUsersRecipes = false,
    } = {}) {
        if (!currentUser) {
            console.warn("fetchRecipes: No currentUser, returning empty list.");
            return [];
        }

        // Kick off preference fetch early (in parallel with recipes.select) to reduce perceived latency.
        const showMasterPromise = this._resolveShowMasterPreference(currentUser, timeoutMs);

        const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
        const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : null;
        let rawFetchedCount = 0;

        let allRecipes = [];

        const tryList = async (selectSpec, { withOrderIndex, queryTimeoutMs }) => {
            let q = supabase
                .from('recipes')
                .select(selectSpec);

            if (withOrderIndex) {
                q = q
                    .order('order_index', { ascending: true, nullsFirst: true })
                    .order('created_at', { ascending: false });
            } else {
                q = q.order('created_at', { ascending: false });
            }

            if (safeLimit != null) {
                q = q.range(safeOffset, safeOffset + safeLimit - 1);
            }

            const { data, error } = await withTimeout(q, queryTimeoutMs, 'recipes.select(list)');
            if (error) throw error;
            rawFetchedCount = Array.isArray(data) ? data.length : 0;
            return (data || []).map(fromDbFormat);
        };

        // Deprecated ingredients->0; it causes 400 if ingredients is not jsonb or null in a way Supabase dislikes.
        // We will just fetch 'ingredients' (jsonb) and parse it client-side if needed, but for list view we don't really need deep inspection yet.
        const listSelectV1 = includeIngredients
            ? `id,title,description,image,servings,course,category,country,store_name,ingredients,tags,created_at,updated_at,order_index${includeSources ? ',recipe_sources(url)' : ''}`
            : `id,title,description,image,servings,course,category,country,store_name,tags,created_at,updated_at,order_index${includeSources ? ',recipe_sources(url)' : ''}`;
        const listSelectV2 = includeIngredients
            ? `id,title,description,image,servings,course,category,country,store_name,ingredients,tags,created_at,updated_at${includeSources ? ',recipe_sources(url)' : ''}`
            : `id,title,description,image,servings,course,category,country,store_name,tags,created_at,updated_at${includeSources ? ',recipe_sources(url)' : ''}`;
        const listSelectV3 = includeIngredients
            ? 'id,title,description,image,servings,course,category,country,store_name,ingredients,tags,created_at,updated_at'
            : 'id,title,description,image,servings,course,category,country,store_name,tags,created_at,updated_at';
        const listSelectV4 = includeIngredients
            ? 'id,title,description,image,servings,course,category,country,store_name,ingredients,tags,created_at'
            : 'id,title,description,image,servings,course,category,country,store_name,tags,created_at';

        let lastError = null;

        // OPTIMIZATION: Use cached query pattern if available
        const cacheKey = `recipe_query_pattern:${includeIngredients ? 'ing' : 'noing'}:${includeSources ? 'src' : 'nosrc'}`;
        const cachedPattern = this._queryPatternCache.get(cacheKey);

        const cachedTryTimeoutMs = Math.max(2500, timeoutMs);

        if (cachedPattern) {
            // Skip directly to known-working query pattern
            try {
                allRecipes = await tryList(cachedPattern.spec, {
                    withOrderIndex: cachedPattern.withOrderIndex,
                    queryTimeoutMs: cachedTryTimeoutMs,
                });
            } catch (err) {
                // If cached pattern fails, fall back to detection
                console.warn('Cached query pattern failed, re-detecting...', err);
                this._queryPatternCache.delete(cacheKey);
                lastError = err;
            }
        } else {
            const selectSpecs = includeIngredients
                ? [listSelectV1, listSelectV2, listSelectV3, listSelectV4]
                : [listSelectV1, listSelectV2, listSelectV4];
            const perTryTimeoutMs = Math.max(2500, Math.round(timeoutMs / selectSpecs.length));

            // First time: detect schema by trying queries in order
            // Use Promise.all with catch to try all in parallel, but faster
            try {
                allRecipes = await tryList(listSelectV1, { withOrderIndex: true, queryTimeoutMs: perTryTimeoutMs });
                // Cache this pattern for future use
                this._queryPatternCache.set(cacheKey, { spec: listSelectV1, withOrderIndex: true });
            } catch (e1) {
                lastError = e1;
                try {
                    allRecipes = await tryList(listSelectV2, { withOrderIndex: false, queryTimeoutMs: perTryTimeoutMs });
                    this._queryPatternCache.set(cacheKey, { spec: listSelectV2, withOrderIndex: false });
                } catch (e2) {
                    lastError = e2;
                    try {
                        allRecipes = await tryList(listSelectV3, { withOrderIndex: false, queryTimeoutMs: perTryTimeoutMs });
                        this._queryPatternCache.set(cacheKey, { spec: listSelectV3, withOrderIndex: false });
                    } catch (e3) {
                        lastError = e3;
                        try {
                            allRecipes = await tryList(listSelectV4, { withOrderIndex: false, queryTimeoutMs: perTryTimeoutMs });
                            this._queryPatternCache.set(cacheKey, { spec: listSelectV4, withOrderIndex: false });
                        } catch (e4) {
                            lastError = e4;
                            allRecipes = [];
                        }
                    }
                }
            }
        }

        if (allRecipes.length === 0 && lastError) {
            // Only allow local fallback for transient/offline/timeout style failures.
            if (!shouldUseLocalRecipeFallback(lastError)) {
                throw lastError;
            }

            try {
                // Prefer fresh lightweight cache first (faster and already normalized for list view).
                const cachedList = loadRecipeListCache(currentUser.id);
                if (Array.isArray(cachedList) && cachedList.length > 0) {
                    allRecipes = safeLimit != null
                        ? cachedList.slice(safeOffset, safeOffset + safeLimit)
                        : cachedList;
                    rawFetchedCount = allRecipes.length;
                } else {
                    const localData = localStorage.getItem('local_recipes');
                    if (!localData) throw lastError;
                    const localRecipes = JSON.parse(localData).map(r => typeof fromDbFormat === 'function' ? fromDbFormat(r) : r);
                    allRecipes = safeLimit != null
                        ? localRecipes.slice(safeOffset, safeOffset + safeLimit)
                        : localRecipes;
                    rawFetchedCount = allRecipes.length;
                }
            } catch {
                // Keep lastError to help callers show a useful message.
                throw lastError;
            }
        }

        // 3. Apply Filtering Logic (defense-in-depth; DB RLS と同じ基準)
        const isAdmin = currentUser.role === 'admin';
        const adminViewAll = isAdmin && viewAllUsersRecipes === true;

        if (adminViewAll) {
            const ownerKeys = getCurrentUserOwnerKeys(currentUser);
            const othersOnly = allRecipes.filter((recipe) => {
                const tags = normalizeRecipeTags(recipe.tags);
                const ownerTags = tags.filter((t) => t && t.startsWith('owner:'));
                if (ownerTags.length === 0) return false;
                const isOwn = ownerTags.some((tag) => ownerKeys.has(tag));
                return !isOwn;
            });

            if (!skipCacheSave) {
                saveRecipeListCache(othersOnly, currentUser.id);
            }
            if (returnMeta) {
                return {
                    recipes: othersOnly,
                    hasMoreRaw: safeLimit != null ? rawFetchedCount === safeLimit : false,
                };
            }
            return othersOnly;
        }

        const userIds = [String(currentUser.id)];
        if (currentUser.displayId) userIds.push(String(currentUser.displayId));

        // Resolve from latest profile value (with short cache) to avoid stale auth-context state.
        const showMaster = await showMasterPromise;
        const masterOwnerTags = showMaster
            ? await this._resolveMasterOwnerTags(timeoutMs)
            : new Set();

        const filtered = allRecipes.filter(recipe => {
            const tags = normalizeRecipeTags(recipe.tags);
            const ownerTags = tags.filter(t => t && t.startsWith('owner:'));

            // 所有者タグなしは public のみ表示
            if (ownerTags.length === 0) {
                return tags.includes('public');
            }

            // Check if recipe is owned by a Master/Admin
            const isMaster = ownerTags.some(tag => masterOwnerTags.has(tag));

            // If "Master Sharing" is enabled for this user, they can see Master recipes.
            if (showMaster && isMaster) {
                return true;
            }

            // Otherwise, it MUST match the current user OR have 'public' tag
            const isOwner = ownerTags.some(ownerTag => userIds.some(id => ownerTag === `owner:${id}`));
            const isPublic = tags.includes('public');

            if (isOwner || isPublic) {
                return true;
            }

            return false;
        });

        if (!skipCacheSave) {
            saveRecipeListCache(filtered, currentUser.id);
        }
        if (returnMeta) {
            return {
                recipes: filtered,
                hasMoreRaw: safeLimit != null ? rawFetchedCount === safeLimit : false,
            };
        }
        return filtered;
    },

    // Helper to standardise filtering (can be used internally if needed)
    _filterRecipesInApp(allRecipes, currentUser) {
        // ... (kept for compatibility if referenced elsewhere, but logic is inline above for clarity)
        return this.fetchRecipes(currentUser);
    },

    async uploadImage(file) {
        if (!(file instanceof File)) throw new Error('画像ファイルが必要です');
        if (file.size <= 0 || file.size > RECIPE_IMAGE_MAX_BYTES) {
            throw new Error('画像は12MB以下にしてください');
        }
        if (!RECIPE_IMAGE_MIME_TYPES.has(String(file.type || '').toLowerCase())) {
            throw new Error('対応していない画像形式です');
        }

        const rawExt = String(file.name || '').split('.').pop()?.toLowerCase() || '';
        const fileExt = /^[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : 'jpg';
        const randomPart = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
        const fileName = `${Date.now()}-${randomPart}.${fileExt}`;

        const maxAttempts = 2;
        let lastError = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            try {
                await this._ensureActiveSession();
                const { data: { user }, error: userError } = await supabase.auth.getUser();
                if (userError || !user?.id) throw userError || new Error('ログインが必要です');
                const filePath = `${user.id}/${fileName}`;
                const { error } = await withTimeout(
                    supabase.storage
                        .from('recipe-images')
                        .upload(filePath, file, { upsert: true }),
                    20000,
                    'storage.upload(recipe-images)'
                );
                if (error) throw error;

                const { data } = supabase.storage
                    .from('recipe-images')
                    .getPublicUrl(filePath);

                return data.publicUrl;
            } catch (error) {
                lastError = error;
                if (isAuthSessionError(error)) {
                    try {
                        await withTimeout(
                            supabase.auth.refreshSession(),
                            8000,
                            'auth.refreshSession(uploadImage)'
                        );
                    } catch {
                        // ignore
                    }
                }
                const canRetry = attempt < maxAttempts && (isAuthSessionError(error) || shouldUseLocalRecipeFallback(error));
                if (!canRetry) break;
                await sleep(300 * attempt);
            }
        }

        throw lastError || new Error('image upload failed');
    },

    async getRecipe(id) {
        try {
            const { data, error } = await withTimeout(
                supabase
                    .from('recipes')
                    .select('*, recipe_sources(url)')
                    .eq('id', id)
                    .single(),
                15000,
                'recipes.select(detail)'
            );

            if (error) throw error;
            return fromDbFormat(data);
        } catch (error) {
            console.warn("Supabase getRecipe failed, falling back to LocalStorage:", error);
            const localData = localStorage.getItem('local_recipes');
            if (localData) {
                const recipes = JSON.parse(localData);
                const found = recipes.find(r => r.id == id);
                if (found) return fromDbFormat(found);
            }
            throw error;
        }
    },

    async createRecipe(recipe, currentUser) {
        const { id: _ID, created_at: _CREATED_AT, sourceUrl, ...recipeData } = recipe

        // Add Owner Tag
        if (currentUser) {
            const tags = recipeData.tags || [];
            // Remove any existing owner tags to be safe (though create shouldn't have them)
            const cleanTags = tags.filter(t => !t.startsWith('owner:'));
            recipeData.tags = [...cleanTags, `owner:${currentUser.id}`];
        } else {
            console.warn("createRecipe: No currentUser provided! Recipe will be public.");
        }

        try {
            await this._ensureActiveSession();

            // Handle image upload if a File object is provided
            if (recipeData.image instanceof File) {
                try {
                    recipeData.image = await this.uploadImage(recipeData.image);
                } catch (imageError) {
                    if (!shouldUseLocalRecipeFallback(imageError)) {
                        throw imageError;
                    }
                    // Keep save path available even when image upload is unstable.
                    console.warn('Image upload failed (transient), creating recipe without image:', imageError);
                    recipeData.image = '';
                }
            }

            const payload = toDbFormat(recipeData)
            const { data, error } = await withTimeout(
                supabase
                    .from('recipes')
                    .insert([payload])
                    .select()
                    .single(),
                15000,
                'recipes.insert'
            );

            if (error) throw new Error(formatRecipeInsertError(error));

            // Handle Source URL
            if (sourceUrl && !String(sourceUrl).startsWith('pdf:')) {
                try {
                    const { error: sourceError } = await withTimeout(
                        supabase
                            .from('recipe_sources')
                            .insert([{
                                recipe_id: data.id,
                                url: sourceUrl
                            }]),
                        10000,
                        'recipe_sources.insert(create)'
                    );

                    if (sourceError) throw sourceError;
                } catch (sourceError) {
                    // Source URL sync should not block the primary recipe save.
                    console.warn("Failed to save source URL:", sourceError);
                }
            }

            return fromDbFormat({ ...data, recipe_sources: sourceUrl ? [{ url: sourceUrl }] : [] })

        } catch (error) {
            if (!shouldUseLocalRecipeFallback(error)) {
                throw error;
            }

            console.warn("Supabase create failed (network/transient), using LocalStorage fallback:", error);

            const newId = Date.now();
            const newRecipe = {
                ...recipeData,
                id: newId,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                // Ensure tags exist
                tags: recipeData.tags || []
            };

            // Ensure payload format matches what fetchRecipes expects (snake_case likely stored in local)
            // But we can store it in whatever format, as long as fetchRecipes handles it. 
            // Let's store it as the DB would (snake_case) to be consistent.
            const dbLike = toDbFormat(newRecipe);
            dbLike.id = newId; // toDbFormat might clean id? make sure it's there.
            dbLike.created_at = newRecipe.created_at;
            dbLike.updated_at = newRecipe.updated_at;

            // LocalStorage Save
            try {
                const localData = localStorage.getItem('local_recipes');
                const recipes = localData ? JSON.parse(localData) : [];
                recipes.push(dbLike);
                localStorage.setItem('local_recipes', JSON.stringify(recipes));
            } catch (e) {
                console.error("Failed to save to LocalStorage:", e);
                throw error; // If both fail, throw original
            }

            return fromDbFormat({ ...dbLike, recipe_sources: sourceUrl ? [{ url: sourceUrl }] : [] });
        }
    },

    async updateRecipe(recipe, currentUser = null) {
        // Update doesn't change owner usually, preserving existing tags including owner
        const { id: _ID, created_at: _CREATED_AT, sourceUrl, ...recipeData } = recipe

        let payload = null;

        try {
            await this._ensureActiveSession();

            // Handle image upload if a File object is provided
            if (recipeData.image instanceof File) {
                try {
                    recipeData.image = await this.uploadImage(recipeData.image);
                } catch (imageError) {
                    if (!shouldUseLocalRecipeFallback(imageError)) {
                        throw imageError;
                    }
                    // Keep existing image if new upload failed transiently.
                    console.warn('Image upload failed (transient), keeping previous image on update:', imageError);
                    delete recipeData.image;
                }
            }

            payload = toDbFormat(recipeData);

            // IMPORTANT:
            // List-view recipe objects often do NOT include steps (and sometimes other heavy fields).
            // If we blindly send `steps: []`, we will overwrite the stored steps.
            // Only update fields that are explicitly provided by the caller.
            if (recipeData.steps === undefined) delete payload.steps;

            // Avoid wiping tags when doing partial updates.
            if (recipeData.tags === undefined) delete payload.tags;

            // Avoid wiping ingredients/meta when doing partial updates.
            const shouldUpdateIngredients =
                recipeData.ingredients !== undefined ||
                recipeData.type !== undefined ||
                recipeData.ingredientGroups !== undefined ||
                recipeData.flours !== undefined ||
                recipeData.breadIngredients !== undefined ||
                recipeData.stepGroups !== undefined;
            if (!shouldUpdateIngredients) delete payload.ingredients;

            const { data, error } = await withTimeout(
                supabase
                    .from('recipes')
                    .update(payload)
                    .eq('id', recipe.id)
                    .select()
                    .single(),
                15000,
                'recipes.update'
            );

            if (error) throw error

            // Handle Source URL Update
            if (sourceUrl !== undefined) {
                try {
                    const { error: deleteError } = await withTimeout(
                        supabase.from('recipe_sources').delete().eq('recipe_id', recipe.id),
                        10000,
                        'recipe_sources.delete(update)'
                    );
                    if (deleteError) throw deleteError;

                    if (sourceUrl) {
                        const { error: sourceError } = await withTimeout(
                            supabase
                                .from('recipe_sources')
                                .insert([{
                                    recipe_id: recipe.id,
                                    url: sourceUrl
                                }]),
                            10000,
                            'recipe_sources.insert(update)'
                        );
                        if (sourceError) throw sourceError;
                    }
                } catch (sourceError) {
                    // Source URL sync should not block the primary recipe save.
                    console.warn("Failed to update source URL:", sourceError);
                }
            }

            return fromDbFormat({ ...data, recipe_sources: sourceUrl ? [{ url: sourceUrl }] : [] })

        } catch (error) {
            if (!shouldUseLocalRecipeFallback(error) && !isAuthSessionError(error)) {
                throw error;
            }

            console.warn("Supabase update failed (network/transient), using LocalStorage fallback:", error);

            const fallbackPayload = payload || toDbFormat(recipeData);
            const fallbackUpdated = {
                ...(recipe || {}),
                ...fallbackPayload,
                id: recipe.id,
                updated_at: new Date().toISOString(),
            };
            if (sourceUrl !== undefined) {
                fallbackUpdated.recipe_sources = sourceUrl ? [{ url: sourceUrl }] : [];
            }

            try {
                const localData = localStorage.getItem('local_recipes');
                const recipes = localData ? JSON.parse(localData) : [];
                const index = recipes.findIndex(r => r.id == recipe.id);

                if (index !== -1) {
                    recipes[index] = { ...recipes[index], ...fallbackUpdated };
                } else {
                    recipes.unshift(fallbackUpdated);
                }
                localStorage.setItem('local_recipes', JSON.stringify(recipes));
            } catch (localSaveError) {
                console.error("Failed to persist update fallback to LocalStorage:", localSaveError);
            }

            // Best effort cache update (non-fatal if it fails)
            try {
                if (currentUser?.id) {
                    const cached = loadRecipeListCache(currentUser.id) || [];
                    const index = cached.findIndex(r => r.id == recipe.id);
                    const minimal = fromDbFormat(fallbackUpdated);
                    if (index !== -1) {
                        cached[index] = { ...cached[index], ...minimal };
                    } else {
                        cached.unshift(minimal);
                    }
                    saveRecipeListCache(cached, currentUser.id);
                }
            } catch {
                // ignore cache sync failure
            }

            return fromDbFormat(fallbackUpdated);
        }
    },

    async duplicateRecipe(recipe, currentUser) {
        // List props/cache omit ingredients and steps, even after the detail view loads.
        // Fetch the complete source before creating anything; a failed read must not
        // turn a partial list entry into an empty saved copy.
        const sourceRecipe = await this.getRecipe(recipe.id);

        // 1. Prepare copy data
        const { id: _id, created_at: _createdAt, updated_at: _updatedAt, image, ...recipeData } = sourceRecipe;

        // Append " (Copy)" to title to distinguish
        recipeData.title = `${recipeData.title} (コピー)`;

        // Handle image duplication (reuse URL or copy file)
        let newImageUrl = null;
        if (image) {
            try {
                if (!currentUser?.id) throw new Error('ログインが必要です');
                const sourcePath = getRecipeImageObjectPath(image);
                if (!sourcePath) {
                    newImageUrl = image;
                } else {
                    const sourceName = sourcePath.split('/').pop() || 'recipe-image.jpg';
                    const safeSourceName = sourceName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
                    const newFileName = `${currentUser.id}/copy-${Date.now()}-${safeSourceName}`;

                    const { error: copyError } = await supabase.storage
                        .from('recipe-images')
                        .copy(sourcePath, newFileName);

                    if (!copyError) {
                        const { data } = supabase.storage
                            .from('recipe-images')
                            .getPublicUrl(newFileName);
                        newImageUrl = data.publicUrl;
                    } else {
                        console.warn("Image copy failed, using original URL:", copyError);
                        newImageUrl = image;
                    }
                }
            } catch (e) {
                console.warn("Image copy logic error:", e);
                newImageUrl = image;
            }
        }

        recipeData.image = newImageUrl;

        // 2. Insert as new recipe (will add owner tag in createRecipe)
        return await this.createRecipe(recipeData, currentUser);
    },

    async fetchDeletedRecipes(currentUser = null) {
        if (!currentUser) return [];

        const { data, error } = await supabase
            .from('deleted_recipes')
            .select('*')
            .order('deleted_at', { ascending: false })

        if (error) throw error
        return (data || [])
            .filter(recipe => canCurrentUserAccessDeletedRecipe(recipe, currentUser))
            .map(fromDeletedDbFormat)
    },

    async getDeletedCount(currentUser = null) {
        if (!currentUser) return 0;

        const { data, error } = await supabase
            .from('deleted_recipes')
            .select('*', { count: 'exact' })

        if (error) throw error
        return (data || []).filter(recipe => canCurrentUserAccessDeletedRecipe(recipe, currentUser)).length;
    },

    async deleteRecipe(id) {
        try {
            // 1. Get the recipe to be deleted
            const { data: recipe, error: fetchError } = await supabase
                .from('recipes')
                .select('*, recipe_sources(url)')
                .eq('id', id)
                .single()

            if (fetchError) throw fetchError

            // 2. Insert into deleted_recipes
            const { error: insertError } = await supabase
                .from('deleted_recipes')
                .insert([{
                    original_id: recipe.id,
                    title: recipe.title,
                    description: recipe.description,
                    image: recipe.image,
                    prep_time: recipe.prep_time,
                    cook_time: recipe.cook_time,
                    servings: recipe.servings,
                    course: recipe.course,
                    category: recipe.category,
                    country: recipe.country,
                    store_name: recipe.store_name,
                    source_url: (recipe.recipe_sources && recipe.recipe_sources.length > 0) ? recipe.recipe_sources[0].url : null,
                    tags: recipe.tags,
                    ingredients: recipe.ingredients,
                    steps: recipe.steps,
                    created_at: recipe.created_at
                }])

            if (insertError) throw insertError

            // 3. Delete from recipes
            const { error: deleteError } = await supabase
                .from('recipes')
                .delete()
                .eq('id', id)

            if (deleteError) throw deleteError
            return true

        } catch (error) {
            console.warn("Supabase delete failed, using LocalStorage fallback:", error);
            const localData = localStorage.getItem('local_recipes');
            if (localData) {
                let recipes = JSON.parse(localData);
                const initialLength = recipes.length;
                recipes = recipes.filter(r => r.id != id);
                if (recipes.length < initialLength) {
                    localStorage.setItem('local_recipes', JSON.stringify(recipes));
                    return true;
                }
            }
            throw error;
        }
    },

    async restoreRecipe(id) { // id in deleted_recipes
        // 1. Get from deleted_recipes
        const { data: deletedRecipe, error: fetchError } = await supabase
            .from('deleted_recipes')
            .select('*')
            .eq('id', id)
            .single()

        if (fetchError) throw fetchError

        // 2. Insert back into recipes (new ID will be generated, or we could force the old one if we disabled identity generation, but easier to just create new)
        // We will prioritize "original_id" if we want, but let's just make a new insert to be safe.
        // Actually, let's treat it as a new insert to be safe.
        const { data: restoredRecipe, error: insertError } = await supabase
            .from('recipes')
            .insert([{
                title: deletedRecipe.title,
                description: deletedRecipe.description,
                image: deletedRecipe.image,
                prep_time: deletedRecipe.prep_time,
                cook_time: deletedRecipe.cook_time,
                servings: deletedRecipe.servings,
                course: deletedRecipe.course,
                category: deletedRecipe.category,
                country: deletedRecipe.country,
                store_name: deletedRecipe.store_name,
                tags: deletedRecipe.tags,
                ingredients: deletedRecipe.ingredients,
                steps: deletedRecipe.steps,
                created_at: deletedRecipe.created_at
            }])
            .select()
            .single()

        if (insertError) throw insertError

        if (deletedRecipe.source_url) {
            const { error: sourceError } = await supabase
                .from('recipe_sources')
                .insert([{
                    recipe_id: restoredRecipe?.id,
                    url: deletedRecipe.source_url
                }]);
            if (sourceError) throw sourceError;
        }

        // 3. Delete from deleted_recipes
        const { error: deleteError } = await supabase
            .from('deleted_recipes')
            .delete()
            .eq('id', id)

        if (deleteError) throw deleteError
        return true
    },

    async hardDeleteRecipe(id) {
        const { error } = await supabase
            .from('deleted_recipes')
            .delete()
            .eq('id', id)

        if (error) throw error
        return true
    },

    async fetchRecentRecipes(explicitUserId = null) {
        const userId = explicitUserId || (await this._getCurrentUserId());
        if (!userId) return [];

        const { data, error } = await withTimeout(
            supabase
                .from('recent_views')
                .select('recipe_id, viewed_at')
                .eq('viewer_user_id', userId)
                .order('viewed_at', { ascending: false })
                .limit(RECENT_VIEWS_MAX_ITEMS),
            10000,
            'recent_views.select'
        );
        if (error) throw error;

        return (data || [])
            .map(item => String(item.recipe_id || '').trim())
            .filter(Boolean);
    },

    async addToHistory(recipeId, explicitUserId = null) {
        const userId = explicitUserId || (await this._getCurrentUserId());
        if (!userId || !recipeId) return false;

        const viewedAt = new Date().toISOString();
        const byKeys = (query) => query
            .eq('viewer_user_id', userId)
            .eq('recipe_id', recipeId);

        // Prefer select -> update/insert to avoid noisy 409 duplicate logs in browser.
        const { data: existing, error: selectError } = await withTimeout(
            byKeys(
                supabase
                    .from('recent_views')
                    .select('id')
                    .limit(1)
                    .maybeSingle()
            ),
            10000,
            'recent_views.select(existing)'
        );
        if (selectError) {
            console.error('[recent_views] select failed', {
                userId,
                recipeId,
                error: toLoggableError(selectError),
            });
            return false;
        }

        if (existing?.id) {
            const { error: updateError } = await withTimeout(
                byKeys(
                    supabase
                        .from('recent_views')
                        .update({ viewed_at: viewedAt })
                ),
                10000,
                'recent_views.update(existing)'
            );
            if (!updateError) return true;
            console.error('[recent_views] update failed', {
                userId,
                recipeId,
                existingId: existing.id,
                error: toLoggableError(updateError),
            });
            return false;
        }

        const { error: insertError } = await withTimeout(
            supabase
                .from('recent_views')
                .insert({
                    viewer_user_id: userId,
                    recipe_id: recipeId,
                    viewed_at: viewedAt,
                }),
            10000,
            'recent_views.insert(new)'
        );
        if (!insertError) return true;

        if (String(insertError?.code || '') === '23505') {
            const { error: raceUpdateError } = await withTimeout(
                byKeys(
                    supabase
                        .from('recent_views')
                        .update({ viewed_at: viewedAt })
                ),
                10000,
                'recent_views.update(race-duplicate)'
            );
            if (!raceUpdateError) return true;
            console.error('[recent_views] race duplicate update failed', {
                userId,
                recipeId,
                error: toLoggableError(raceUpdateError),
            });
            return false;
        }

        console.error('[recent_views] insert failed', {
            userId,
            recipeId,
            error: toLoggableError(insertError),
        });
        return false;
    },

    async fetchFavoriteRecipeIds(explicitUserId = null) {
        const userId = explicitUserId || (await this._getCurrentUserId());
        if (!userId) return [];

        const { data, error } = await withTimeout(
            supabase
                .from('recipe_favorites')
                .select('recipe_id, favorited_at')
                .eq('viewer_user_id', userId)
                .order('favorited_at', { ascending: false }),
            10000,
            'recipe_favorites.select'
        );
        if (error) throw error;

        return (data || [])
            .map((item) => String(item.recipe_id || '').trim())
            .filter(Boolean);
    },

    async setFavorite(recipeId, isFavorite, explicitUserId = null) {
        const userId = explicitUserId || (await this._getCurrentUserId());
        if (!userId || !recipeId) return false;

        const byKeys = (query) => query
            .eq('viewer_user_id', userId)
            .eq('recipe_id', recipeId);

        if (!isFavorite) {
            const { error } = await withTimeout(
                byKeys(supabase.from('recipe_favorites').delete()),
                10000,
                'recipe_favorites.delete'
            );
            if (error) {
                console.error('[recipe_favorites] delete failed', {
                    userId,
                    recipeId,
                    error: toLoggableError(error),
                });
                return false;
            }
            return true;
        }

        const favoritedAt = new Date().toISOString();
        const { data: existing, error: selectError } = await withTimeout(
            byKeys(
                supabase
                    .from('recipe_favorites')
                    .select('id')
                    .limit(1)
                    .maybeSingle()
            ),
            10000,
            'recipe_favorites.select(existing)'
        );
        if (selectError) {
            console.error('[recipe_favorites] select failed', {
                userId,
                recipeId,
                error: toLoggableError(selectError),
            });
            return false;
        }

        if (existing?.id) {
            const { error: updateError } = await withTimeout(
                byKeys(
                    supabase
                        .from('recipe_favorites')
                        .update({ favorited_at: favoritedAt })
                ),
                10000,
                'recipe_favorites.update(existing)'
            );
            if (!updateError) return true;
            console.error('[recipe_favorites] update failed', {
                userId,
                recipeId,
                error: toLoggableError(updateError),
            });
            return false;
        }

        const { error: insertError } = await withTimeout(
            supabase
                .from('recipe_favorites')
                .insert({
                    viewer_user_id: userId,
                    recipe_id: recipeId,
                    favorited_at: favoritedAt,
                }),
            10000,
            'recipe_favorites.insert(new)'
        );
        if (!insertError) return true;

        if (String(insertError?.code || '') === '23505') {
            const { error: raceUpdateError } = await withTimeout(
                byKeys(
                    supabase
                        .from('recipe_favorites')
                        .update({ favorited_at: favoritedAt })
                ),
                10000,
                'recipe_favorites.update(race-duplicate)'
            );
            return !raceUpdateError;
        }

        console.error('[recipe_favorites] insert failed', {
            userId,
            recipeId,
            error: toLoggableError(insertError),
        });
        return false;
    },

    async updateOrder(items) {
        // items: [{ id, order_index }]
        // Supabase upsert can work for bulk updates if we carefully construct it,
        // but simple loop is safer for partial updates to avoid overwriting other fields with nulls
        // if upsert behaves like REPLACE.
        // Actually, let's use a loop for safety. High volume is not expected.

        const updates = items.map(item =>
            supabase
                .from('recipes')
                .update({ order_index: item.order_index })
                .eq('id', item.id)
        );

        await Promise.all(updates);
    },

    async exportAllRecipes(currentUser) {
        // Fetch all data for backup
        // We reuse fetchRecipes to get the clean frontend format
        return await this.fetchRecipes(currentUser);
    },

    async importRecipes(recipes) {
        if (!Array.isArray(recipes)) throw new Error("Invalid backup format");

        let successCount = 0;
        let errors = [];

        for (const recipe of recipes) {
            try {
                await this.createRecipe(recipe);
                successCount++;
            } catch (e) {
                console.error("Import failed for recipe:", recipe.title, e);
                errors.push({ title: recipe.title, error: e.message });
            }
        }

        return { success: true, count: successCount, errors };
    },

    async updateRecipeCosts(priceMap) {
        const { data: allRecipes, error } = await supabase
            .from('recipes')
            .select('*');

        if (error) throw error;

        let updatedCount = 0;
        let failedCount = 0;
        const updates = [];
        const changedIngredientsMap = new Map(); // name -> { old, new }
        const updatedRecipes = []; // Array of { id, title, oldCost, newCost, changedIngs: [] }

        for (const rawRecipe of allRecipes) {
            const recipe = fromDbFormat(rawRecipe);
            let hasChanges = false;
            const affectedIngredients = [];
            const recipeChanges = new Map();

            // Helper to calc total cost of a list
            const calcListCost = (list) => list.reduce((sum, ing) => sum + (parseFloat(ing.cost) || 0), 0);

            const oldTotalCost = recipe.type === 'bread' 
                ? calcListCost(recipe.flours || []) + calcListCost(recipe.breadIngredients || [])
                : calcListCost(recipe.ingredients || []);

            // Helper to update an ingredient list
            const updateList = (list) => {
                return list.map(ing => {
                    if (!ing.name) return ing;
                    const priceData = priceMap.get(normalizeIngredientKey(ing.name));

                    if (priceData) {
                        if (ing.purchaseCost !== priceData.price) {
                            hasChanges = true;
                            const oldPrice = parseFloat(ing.purchaseCost) || 0;
                            const newPrice = parseFloat(priceData.price) || 0;
                            
                            // Track per recipe; publish only after its write is confirmed.
                            const normName = normalizeIngredientKey(ing.name);
                            if (!recipeChanges.has(normName)) {
                                recipeChanges.set(normName, {
                                    name: ing.name, 
                                    oldPrice, 
                                    newPrice,
                                    diff: newPrice - oldPrice
                                });
                            }
                            affectedIngredients.push(ing.name);

                            // Update Purchase Cost
                            const newIng = { ...ing, purchaseCost: priceData.price };

                            // Re-calculation logic (Bread: g -> kg, Normal: ratio based)
                            if (recipe.type === 'bread') {
                                const qty = parseFloat(newIng.quantity) || 0;
                                newIng.cost = Math.round((qty / 1000) * newIng.purchaseCost);
                            } else {
                                if (ing.cost && ing.purchaseCost) {
                                    const ratio = ing.cost / ing.purchaseCost;
                                    newIng.cost = Math.round(newIng.purchaseCost * ratio);
                                }
                            }
                            return newIng;
                        }
                    }
                    return ing;
                });
            };

            if (recipe.type === 'bread') {
                const newFlours = updateList(recipe.flours || []);
                const newOthers = updateList(recipe.breadIngredients || []);
                if (hasChanges) {
                    recipe.flours = newFlours;
                    recipe.breadIngredients = newOthers;
                }
            } else {
                const newIngredients = updateList(recipe.ingredients || []);
                if (hasChanges) {
                    recipe.ingredients = newIngredients;
                }
            }

            if (hasChanges) {
                const newTotalCost = recipe.type === 'bread'
                    ? calcListCost(recipe.flours || []) + calcListCost(recipe.breadIngredients || [])
                    : calcListCost(recipe.ingredients || []);

                const summary = {
                    id: rawRecipe.id,
                    title: rawRecipe.title,
                    oldCost: oldTotalCost,
                    newCost: newTotalCost,
                    costDiff: newTotalCost - oldTotalCost,
                    changedIngs: Array.from(new Set(affectedIngredients))
                };
                const payload = toDbFormat(recipe);
                updates.push({
                    summary,
                    recipeChanges,
                    promise: (async () => {
                        const { data, error: updateError } = await supabase.from('recipes')
                            .update(payload).eq('id', recipe.id).select('id,ingredients');
                        if (updateError) throw updateError;
                        const saved = data?.length === 1 ? data[0] : null;
                        const expected = payload.ingredients;
                        const confirmed = saved?.id === rawRecipe.id &&
                            Array.isArray(saved.ingredients) && saved.ingredients.length === expected.length &&
                            expected.every((ingredient, index) => {
                                const actual = saved.ingredients[index];
                                return actual && actual.name === ingredient.name &&
                                    actual._group === ingredient._group &&
                                    actual.purchaseCost === ingredient.purchaseCost &&
                                    actual.cost === ingredient.cost;
                            });
                        if (!confirmed) throw new Error('レシピ原価の保存結果を確認できません。');
                    })()
                });
            }
        }

        const settled = await Promise.allSettled(updates.map(update => update.promise));
        settled.forEach((result, index) => {
            const { summary, recipeChanges } = updates[index];
            if (result.status === 'rejected') {
                failedCount++;
                console.error('Recipe cost update not confirmed:', summary.id, result.reason);
                return;
            }
            updatedCount++;
            updatedRecipes.push(summary);
            for (const [name, change] of recipeChanges) {
                if (!changedIngredientsMap.has(name)) changedIngredientsMap.set(name, change);
            }
        });

        return {
            updatedCount,
            failedCount,
            changedIngredients: Array.from(changedIngredientsMap.values()),
            updatedRecipes: updatedRecipes.sort((a, b) => Math.abs(b.costDiff) - Math.abs(a.costDiff)) // Sort by impact
        };
    }

}

const RECIPE_TITLE_MAX = 200;
const RECIPE_DESCRIPTION_MAX = 1000;
const RECIPE_INGREDIENTS_MAX = 200; // RLS: jsonb_array_length(ingredients) <= 200

const truncateText = (value, maxLen) => {
    const text = String(value ?? '');
    if (text.length <= maxLen) return text;
    return text.slice(0, maxLen);
};

const capIngredientsForDb = (ingredients) => {
    const list = Array.isArray(ingredients) ? ingredients.filter(Boolean) : [];
    if (list.length <= RECIPE_INGREDIENTS_MAX) return list;
    return list.slice(0, RECIPE_INGREDIENTS_MAX);
};

const formatRecipeInsertError = (error) => {
    const code = String(error?.code || '');
    const message = String(error?.message || '');
    const lower = message.toLowerCase();

    if (code === '23505' || lower.includes('duplicate key')) {
        return 'レシピの登録でIDが競合しました。しばらくして再試行するか、管理者に連絡してください。';
    }
    if (code === '42501' || lower.includes('row-level security') || lower.includes('policy')) {
        if (lower.includes('ingredients') || lower.includes('jsonb_array_length')) {
            return '材料数が多すぎて保存できません（上限200件）。材料を減らしてから保存してください。';
        }
        return 'レシピを保存する権限がありません。ログインし直してください。';
    }
    if (message) return message;
    return 'レシピの保存に失敗しました';
};

// Helpers to map between frontend (camelCase) and DB (snake_case)
const toDbFormat = (recipe) => {
    let ingredientsToSave = Array.isArray(recipe.ingredients) ? recipe.ingredients.filter(Boolean) : [];

    // Consolidate Meta
    const metaItem = {
        _meta: true,
        type: recipe.type || 'normal'
    };
    const extraCosts = normalizeExtraCosts(recipe.extraCosts);
    if (extraCosts.length) metaItem.extraCosts = extraCosts;
    const rawYieldRate = Number(recipe?.yieldRate);
    if (Number.isFinite(rawYieldRate) && rawYieldRate > 0) {
        metaItem.yieldRate = rawYieldRate;
    }

    if (recipe.ingredientGroups && recipe.ingredientGroups.length > 0) {
        metaItem.groups = recipe.ingredientGroups;
    }

    if (recipe.stepGroups && recipe.stepGroups.length > 0) {
        // Calculate step counts per group to allow reconstruction
        // Expecting recipe.stepGroups to be [{id, name}] 
        // AND recipe.steps to be flattened array.
        // BUT we need to know how many steps in each group.
        // Problem: recipe.stepGroups passed from Form only has {id, name}.
        // The Form passed flattened steps strings.
        // The Form logic I wrote:
        // finalSteps = stepSections.flatMap(...) -> objects {text, groupId}
        // So recipe.steps coming in HAS groupId! 
        // Excellent.

        const stepsWithGroups = recipe.steps || [];
        const groupCounts = recipe.stepGroups.map(g => ({
            ...g,
            count: stepsWithGroups.filter(s => s.groupId === g.id).length
        }));
        metaItem.stepGroups = groupCounts;
    }

    // PACKING INGREDIENTS
    if (recipe.type === 'bread') {
        const packedFlours = (recipe.flours || []).filter(Boolean).map(f => ({ ...f, _group: 'flour' }));
        const packedOthers = (recipe.breadIngredients || []).filter(Boolean).map(i => ({ ...i, _group: 'other' }));
        ingredientsToSave = [metaItem, ...packedFlours, ...packedOthers];
    } else {
        // Normal
        // Ensure meta is first
        // If meta was already added in previous logic, remove it? 
        // No, current logic constructs new list.
        ingredientsToSave = capIngredientsForDb([metaItem, ...ingredientsToSave]);
    }

    ingredientsToSave = capIngredientsForDb(ingredientsToSave);

    // STEPS: Save as plain strings
    // If steps are objects (which they should be now), map to text.
    const stepsToSave = (recipe.steps || [])
        .map(s => (typeof s === 'string' ? s : s?.text))
        .map(s => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean);

    const tagsToSave = normalizeRecipeTags(recipe.tags);
    const imageToSave = typeof recipe.image === 'string' ? recipe.image : null;
    const storeNameToSave = recipe.storeName ?? recipe.store_name ?? null;

    // Explicitly whitelist columns to avoid sending unknown fields
    return {
        title: truncateText(recipe.title, RECIPE_TITLE_MAX),
        description: truncateText(recipe.description, RECIPE_DESCRIPTION_MAX),
        image: imageToSave,
        servings: recipe.servings,
        prep_time: recipe.prepTime === undefined ? undefined : (recipe.prepTime === '' ? null : String(recipe.prepTime)),
        cook_time: recipe.cookTime === undefined ? undefined : (recipe.cookTime === '' ? null : String(recipe.cookTime)),
        course: recipe.course,
        category: recipe.category,
        country: recipe.country || null,
        store_name: storeNameToSave, // Map camelCase to snake_case
        ingredients: ingredientsToSave,
        steps: stepsToSave,
        tags: tagsToSave
    }
}

const fromDbFormat = (recipe) => {
    const rawIngs = recipe.ingredients || [];
    let type = 'normal';
    let flours = [];
    let breadIngredients = [];
    let ingredientGroups = [];
    let stepGroups = [];
    let yieldRate = null;
    let cleanIngredients = rawIngs;
    const normalizedTags = normalizeRecipeTags(recipe.tags);

    // UNPACKING STRATEGY:
    // Prefer packed full ingredients data when available (detail fetch).
    const hasPackedMetaInIngredients =
        Array.isArray(rawIngs) &&
        rawIngs.length > 0 &&
        rawIngs[0] &&
        typeof rawIngs[0] === 'object' &&
        rawIngs[0]._meta;

    if (hasPackedMetaInIngredients) {
        const meta = rawIngs[0];
        type = meta.type || 'normal';
        const metaYieldRate = Number(meta?.yieldRate);
        if (Number.isFinite(metaYieldRate) && metaYieldRate > 0) {
            yieldRate = metaYieldRate;
        }

        if (meta.groups) {
            ingredientGroups = meta.groups;
        }

        if (meta.stepGroups) {
            stepGroups = meta.stepGroups;
        }

        // Filter out meta
        const dataItems = rawIngs.slice(1);

        if (type === 'bread') {
            flours = dataItems
                .filter(i => i._group === 'flour')
                .map((item) => {
                    const { _group, ...rest } = item;
                    return rest;
                });
            breadIngredients = dataItems
                .filter(i => i._group === 'other')
                .map((item) => {
                    const { _group, ...rest } = item;
                    return rest;
                });
            // For standard views, we might want a combined list
            cleanIngredients = [...flours, ...breadIngredients];
        } else {
            cleanIngredients = dataItems;
        }
    } else if (recipe.ingredients_meta) {
        // Lightweight metadata fallback (some list queries may provide only ingredients_meta).
        // Do not wipe real ingredients if they are present.
        type = recipe.ingredients_meta.type || 'normal';
        if (Array.isArray(recipe.ingredients_meta.groups)) {
            ingredientGroups = recipe.ingredients_meta.groups;
        }
        if (Array.isArray(recipe.ingredients_meta.stepGroups)) {
            stepGroups = recipe.ingredients_meta.stepGroups;
        }
        const metaYieldRate = Number(recipe.ingredients_meta?.yieldRate);
        if (Number.isFinite(metaYieldRate) && metaYieldRate > 0) {
            yieldRate = metaYieldRate;
        }
        cleanIngredients = Array.isArray(rawIngs) ? rawIngs : [];
    }

    // Reconstruct Steps with Group IDs if stepGroups have counts
    let stepsWithIds = recipe.steps || [];
    if (stepGroups.length > 0 && Array.isArray(stepsWithIds)) {
        let currentIndex = 0;
        stepsWithIds = stepsWithIds.map(text => ({ text })); // wrap first

        // Assign groupIds
        const newSteps = [];
        stepGroups.forEach(group => {
            const count = group.count || 0;
            for (let i = 0; i < count; i++) {
                if (currentIndex < stepsWithIds.length) {
                    newSteps.push({
                        ...stepsWithIds[currentIndex],
                        text: stepsWithIds[currentIndex].text, // ensure text property
                        groupId: group.id
                    });
                    currentIndex++;
                }
            }
        });

        // Add remaining as orphans (shouldn't happen if logic is correct)
        while (currentIndex < stepsWithIds.length) {
            newSteps.push({
                ...stepsWithIds[currentIndex],
                groupId: 'default' // or null
            });
            currentIndex++;
        }
        stepsWithIds = newSteps;
    }

    return {
        ...recipe,
        prepTime: recipe.prep_time,
        cookTime: recipe.cook_time,
        storeName: recipe.store_name,
        country: recipe.country || '',
        type,
        flours,
        breadIngredients,
        ingredientGroups,
        stepGroups,
        yieldRate,
        extraCosts: normalizeExtraCosts((hasPackedMetaInIngredients ? rawIngs[0] : recipe.ingredients_meta)?.extraCosts),
        ingredients: cleanIngredients,
        steps: stepsWithIds.length > 0 && typeof stepsWithIds[0] === 'object' ? stepsWithIds : recipe.steps, // Return objects if grouped
        tags: normalizedTags,
        sourceUrl: (recipe.recipe_sources && recipe.recipe_sources.length > 0) ? recipe.recipe_sources[0].url : ''
    }
}

const fromDeletedDbFormat = (recipe) => ({
    ...fromDbFormat(recipe),
    sourceUrl: recipe?.source_url || ((recipe.recipe_sources && recipe.recipe_sources.length > 0) ? recipe.recipe_sources[0].url : ''),
    deletedAt: recipe.deleted_at,
    originalId: recipe.original_id
})

export const saveRecipeAiHtmlExport = async (recipeId, title, htmlContent, metadata = {}) => {
    try {
        const { data: sessionData } = await supabase.auth.getSession();
        const userId = sessionData?.session?.user?.id || null;
        if (!userId) throw new Error('ユーザーセッションが見つかりません。ログインしてください。');

        const { data, error } = await supabase
            .from('recipe_ai_html_exports')
            .insert({
                user_id: userId,
                recipe_id: recipeId ? Number(recipeId) : null,
                title: String(title).trim(),
                html_content: String(htmlContent),
                metadata
            })
            .select('*')
            .single();

        if (error) throw error;
        return data;
    } catch (error) {
        console.error('[recipeService] saveRecipeAiHtmlExport failed:', error);
        throw error;
    }
};

export const fetchRecipeAiHtmlExports = async (recipeId) => {
    try {
        const { data: sessionData } = await supabase.auth.getSession();
        const userId = sessionData?.session?.user?.id || null;
        if (!userId) return [];

        const query = supabase
            .from('recipe_ai_html_exports')
            .select('*')
            .eq('user_id', userId)
            .order('created_at', { ascending: false });

        if (recipeId) {
            query.eq('recipe_id', Number(recipeId));
        }

        const { data, error } = await query;
        if (error) throw error;
        return data || [];
    } catch (error) {
        console.error('[recipeService] fetchRecipeAiHtmlExports failed:', error);
        throw error;
    }
};

export const deleteRecipeAiHtmlExport = async (exportId) => {
    try {
        const { error } = await supabase
            .from('recipe_ai_html_exports')
            .delete()
            .eq('id', exportId);
        if (error) throw error;
        return true;
    } catch (error) {
        console.error('[recipeService] deleteRecipeAiHtmlExport failed:', error);
        throw error;
    }
};
