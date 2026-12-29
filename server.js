// Load .env in development (Render injects env vars directly in production)
if (process.env.NODE_ENV !== 'production') {
  try { require('dotenv').config(); } catch {}
}

const express = require('express');
const crypto  = require('crypto');
const sharp   = require('sharp');
const { POKEMON_NAMES, pokemonToEN, pokemonToFR, isPokemonName } = require('./pokemon-names');
const { POKEMON_SETS, findSetInText, getSetCandidates, bucketListingsBySet, getNumberForSet, getThumbForSet, getJpEraCandidates, getThumbForJpEra, getNumberCandidates, getThumbForNumber, getSetNameForNumber, filterNumberCandidatesByLanguage } = require('./pokemon-sets');
const { detectTrainerCard } = require('./trainer-names');

// Build multi-set picker variants for a Pokemon scan. Detection order, most
// to least robust:
//   1. Card NUMBER grouping — different printings carry different numbers
//      (Nidoking 11/102 vs No.034 vs 45/108). Works for all langs.
//   2. JP era suffixes — for JP promos sharing a number (098/SV-P vs
//      098/XY-P), which number-grouping can't split.
//   3. Western SET-NAME grouping — for same-number-different-set
//      (Charizard 4/102 Base vs Celebrations), which number-grouping
//      can't split either.
// Returns null when no detector finds ≥2 candidates → caller takes the
// normal single-vote path.
function buildPokemonMultiSetPicker(visualMatches, vote, lang) {
  if (!vote) return null;
  const cardName = lang === 'FR' ? (vote.nameFR || vote.nameEN) : vote.nameEN;
  const jpSuffix = lang === 'JP' ? ' japanese' : '';

  // ── 1. Card-number grouping (primary) ──
  // Apply a language filter on top of raw number-grouping: a JP scan should
  // never propose a candidate that only exists in FR/EN listings (and vice
  // versa). Reference scan that triggered this: 7c11fb5c (Évoli AR JP, was
  // offered 188/167 FR alongside the real 078/066). After filtering, if only
  // 1 candidate remains we fall through to other strategies / no picker —
  // which is the right behavior, no spurious choice forced on the user.
  const numCandidatesRaw = getNumberCandidates(visualMatches, { topN: 15, minMentions: 2 });
  const numCandidates    = filterNumberCandidatesByLanguage(numCandidatesRaw, visualMatches, lang);
  if (numCandidates.length >= 2) {
    let tiles = numCandidates.map(c => {
      const setName = getSetNameForNumber(visualMatches, c.number);
      return {
        id:       'num-' + c.number.replace(/[^a-z0-9]/gi, ''),
        label:    setName || c.number,             // "Base Set" if we know it, else the bare number
        sublabel: setName ? c.number : '',         // number shown as sub-line when we have a set name
        query:    `${cardName} ${c.number}${jpSuffix}`,
        number:   c.number,
        imageUrl: getThumbForNumber(visualMatches, c.number),
        count:    c.count,
        price:    null,
        listings: [],
      };
    });
    // Disambiguate tiles that resolved to the SAME set name (e.g. Ronflex
    // Jungle 27/64 vs Jungle 11/64 — both "Jungle"). Fold the number into
    // the label so the user can tell them apart at a glance.
    const labelCounts = {};
    for (const t of tiles) labelCounts[t.label] = (labelCounts[t.label] || 0) + 1;
    tiles = tiles.map(t => labelCounts[t.label] > 1
      ? { ...t, label: `${t.label} ${t.number}`, sublabel: '' }
      : t);
    return tiles;
  }

  // ── 2. JP era suffixes (098/SV-P vs 098/XY-P) ──
  if (lang === 'JP') {
    const eraCandidates = getJpEraCandidates(visualMatches, { topN: 15, minMentions: 2 });
    if (eraCandidates.length >= 2) {
      return eraCandidates.map(g => ({
        id:        'jp-era-' + g.era,
        label:     g.era + ' (' + g.sampleNumber + ')',
        sublabel:  'JP Promo',
        query:     `${vote.nameEN} ${g.sampleNumber} japanese`,
        number:    g.sampleNumber,
        imageUrl:  getThumbForJpEra(visualMatches, g.era),
        count:     g.count,
        price:     null,
        listings:  [],
      }));
    }
  }

  // ── 3. Western set-name grouping (same number, different set) ──
  const setCandidates = getSetCandidates(visualMatches, { topN: 15, minMentions: 2 });
  if (setCandidates.length >= 2) {
    return setCandidates.map(s => {
      const num = getNumberForSet(visualMatches, s.name);
      const q = num ? `${cardName} ${num}${jpSuffix}` : `${cardName} ${s.name} pokemon card${jpSuffix}`;
      return {
        id:       'set-' + s.code,
        label:    s.name,
        sublabel: s.series,
        query:    q,
        number:   num,
        imageUrl: getThumbForSet(visualMatches, s.name),
        count:    s.count,
        price:    null,
        listings: [],
      };
    });
  }

  return null;
}
const Stripe  = require('stripe');
const stripe  = new Stripe(process.env.STRIPE_SECRET_KEY);
const { buildIdentity, buildShoppingQuery, filterByShoeIdentity, medianOf, extractCommonPhrase, cleanSneakerQuery, fallbackSneakerQuery } = require('./sneaker-id');
const { extractProductIdentity } = require('./ai-product-id');
const { identifyProductVision, isEnabled: isGeminiVisionEnabled } = require('./ai-product-vision');
const { fetchListingsForVision, isListingsV2Enabled } = require('./ai-product-listings');
const { fetchGradedPrices } = require('./graded-prices');
const { analyzeCoinSales, isCoinsPipelineEnabled } = require('./coins-pipeline');
const { analyzeSportsCardSales, isSportsCardsPipelineEnabled } = require('./sports-cards-pipeline');
const { extractOnePieceFromMatches, buildOnePieceQuery } = require('./one-piece-id');
const { clusterListings } = require('./variant-clusters');
const { buildProductBoxRequest, parseProductBox, cropToBox, cropIsUsableForLens } = require('./product-crop');
const { getOnePieceCardVariants, bucketListingsByVariant, formatCharacterForQuery } = require('./optcg-api');
const { buildGeminiRequest, parseGeminiResponse, mapToCardResult,
  buildIdentityRequest, buildEbayPricePrompt, buildTcgplayerPricePrompt, buildPriceChartingPrompt, buildTextOnlyRequest,
  mapIdentityToCardResult, mapEbayPriceToCardResult, mapTcgplayerPriceToCardResult, mapPriceChartingToCardResult,
  mapStockxToCardResult, mapGoatToCardResult, buildStockxPrompt, buildGoatPrompt,
  buildGradeDetectionRequest,
} = require('./gemini-scan');

const app = express();

// In-memory counter so we can tell if /scan/gemini requests are even arriving.
let geminiHitCount = 0;
let geminiLastHit = null;
let geminiLastError = null;
// Captures the last logScan failure (any route) so we can diagnose silent
// scan_log write failures without Render log access. Surfaced via /version.
let lastLogScanError = null;
// scan_logs rows are written AFTER the /scan response is sent (see the nested
// logScan in the /scan handler): the row id is generated up front and returned
// to the client immediately. Endpoints that then update that row by id
// (feedback, timing, sold, wishlist) call awaitScanLog(id) first so a fast
// follow-up request can never race the background insert.
const _pendingScanLogs = new Map();
function awaitScanLog(id) {
  const p = id ? _pendingScanLogs.get(id) : null;
  return p ? p.catch(() => {}) : Promise.resolve();
}
// Last Gemini API error so we can tell which call type/status caused api_error.
let lastGeminiApiError = null;

// Module-scope copy of the scan-logging helper so endpoints OUTSIDE the
// `app.post('/scan', ...)` handler can write to scan_logs. The nested copy
// inside /scan stays untouched and shadows this one in its own scope. Body
// is identical so /scan and /scan/gemini behave consistently.
async function logScan({ userEmail, userName, platform, domTitle, imageBase64, croppedImageBase64, route, productName, lensProductName, ebayQuery, shoppingQuery, resultType, marketPrice, askingPrice, verdict, sourcesCount, ebaySalesCount, lensMatches, lensSelected, ebayResults, langToggle, country, productCategory, variant, gradingCompany, grade, matchType, promoEnabled, multiSetEnabled }) {
  try {
    let imageUrl = null;
    if (imageBase64) {
      const buf = Buffer.from(imageBase64, 'base64');
      const fileName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jpg`;
      const { data: uploadData, error: uploadErr } = await supabase.storage
        .from('scan-images').upload(fileName, buf, { contentType: 'image/jpeg', upsert: false });
      if (!uploadErr && uploadData) {
        const { data: urlData } = supabase.storage.from('scan-images').getPublicUrl(fileName);
        imageUrl = urlData?.publicUrl ?? null;
      }
    }
    let croppedImageUrl = null;
    if (croppedImageBase64) {
      const cropBuf = Buffer.from(croppedImageBase64, 'base64');
      const cropFileName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-crop.jpg`;
      const { data: cropUpload, error: cropErr } = await supabase.storage
        .from('scan-images').upload(cropFileName, cropBuf, { contentType: 'image/jpeg', upsert: false });
      if (!cropErr && cropUpload) {
        const { data: cropUrlData } = supabase.storage.from('scan-images').getPublicUrl(cropFileName);
        croppedImageUrl = cropUrlData?.publicUrl ?? null;
      }
    }
    const { data: logData, error: insertErr } = await supabase.from('scan_logs').insert({
      user_email: userEmail ?? null,
      user_name: userName ?? null,
      platform: platform ?? null,
      dom_title: domTitle ?? null,
      image_url: imageUrl,
      cropped_image_url: croppedImageUrl,
      route: route ?? null,
      product_name: productName ?? null,
      lens_product_name: lensProductName ?? null,
      ebay_query: ebayQuery ?? null,
      shopping_query: shoppingQuery ?? null,
      country: country ?? null,
      promo_enabled: promoEnabled ?? null,
      multi_set_enabled: multiSetEnabled ?? null,
      result_type: resultType ?? null,
      market_price: marketPrice ?? null,
      asking_price: askingPrice ?? null,
      verdict: verdict ?? null,
      sources_count: sourcesCount ?? 0,
      ebay_sales_count: ebaySalesCount ?? 0,
      lens_matches: lensMatches ?? null,
      lens_selected: lensSelected ?? null,
      ebay_results: ebayResults ?? null,
      lang_toggle: langToggle ?? null,
      // New columns for audit/test (added 2026-05-18). All nullable, default null.
      product_category: productCategory ?? null,
      variant:          variant ?? null,
      grading_company:  gradingCompany ?? null,
      grade:            grade ?? null,
      match_type:       matchType ?? null,
    }).select('id').single();
    if (insertErr) {
      console.warn('[Lakkot] (global logScan) insert error:', insertErr.message, '| details:', insertErr.details || '');
      lastLogScanError = (route || '?') + ' @ ' + new Date().toISOString() + ' insert: ' + insertErr.message + (insertErr.details ? ' | ' + insertErr.details : '');
    }
    return logData?.id ?? null;
  } catch (err) {
    console.warn('[Lakkot] (global logScan) threw:', err.message);
    lastLogScanError = (route || '?') + ' @ ' + new Date().toISOString() + ' threw: ' + err.message;
    return null;
  }
}

// Trim a listings[] array down to the fields we keep in scan_logs.ebay_results
// for later QA. Includes imageUrl + itemUrl + country so admin dashboards can
// preview thumbnails and link straight to the eBay listing (without storing
// every field returned by Browse).
function trimListingsForLog(listings) {
  return (listings || []).slice(0, 10).map(l => ({
    title:    l.title,
    price:    l.price,
    soldDate: l.soldDate || null,
    imageUrl: l.imageUrl || null,
    itemUrl:  l.itemUrl  || null,
    country:  l.country  || null,
  }));
}

// Idempotent upsert of SerpApi listings into ebay_sold_history. Called fire-
// and-forget after a successful SerpApi scan to accumulate the price history
// over time (used by /card/history for the graph + recent-sales gallery).
// Failures are logged but NEVER thrown — a Supabase outage must not break
// the scan response.
async function upsertSoldHistory({ cardName, cardNumber, language, marketDomain, listings }) {
  if (!cardName || !cardNumber || !Array.isArray(listings) || !listings.length) return;
  try {
    const rows = listings.map(l => {
      const eur = toEur(l.price_orig, l.currency_orig);
      if (eur == null || eur <= 0) return null;
      return {
        card_name:      cardName,
        card_number:    cardNumber,
        language:       language || 'WORLD',
        item_url:       l.item_url,
        image_url:      l.image_url,
        title:          l.title,
        price_eur:      Math.round(eur * 100) / 100,
        price_orig:     l.price_orig,
        currency_orig:  l.currency_orig,
        sold_date:      new Date(l.sold_date_ts).toISOString(),
        seller_country: l.seller_country,
        market_domain:  marketDomain,
      };
    }).filter(Boolean);
    if (!rows.length) return;
    const { error } = await supabase
      .from('ebay_sold_history')
      .upsert(rows, { onConflict: 'item_url', ignoreDuplicates: true });
    if (error) {
      console.warn('[Lakkot] upsertSoldHistory error:', error.message);
    } else {
      console.log('[Lakkot] upsertSoldHistory:', rows.length, 'rows for', cardName, cardNumber);
    }
  } catch (err) {
    console.warn('[Lakkot] upsertSoldHistory threw:', err.message);
  }
}

// ─── Gemini diagnostic endpoints (temp, no auth) ─────────────────────────────
// /diag/gemini-models — lists models the configured key can access.
// /diag/gemini-ping   — sends a 1-line text prompt to confirm key + model work
//                        end to end without involving images or grounded search.
app.get('/diag/gemini-models', async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(500).json({ error: 'no_key' });
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY },
      signal: AbortSignal.timeout(15_000),
    });
    const data = await r.json().catch(() => ({ raw: 'not-json' }));
    const flash = (data.models || []).filter((m) => /flash/i.test(m.name || ''));
    return res.json({ status: r.status, total: (data.models || []).length, flashModels: flash.map((m) => ({ name: m.name, methods: m.supportedGenerationMethods })) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// /diag/gemini-scan-url?url=<image_url> — runs the FULL production Gemini
// pipeline (same prompt, same model, same grounded search) on a public image
// and returns Gemini's raw output. Proof that image-in → card+prices-out works.
app.get('/diag/gemini-scan-url', async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(500).json({ error: 'no_key' });
  const imageUrl = req.query.url;
  if (!imageUrl) return res.status(400).json({ error: 'missing url query param' });
  const model = req.query.model || process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  try {
    const imgRes = await fetch(imageUrl, { signal: AbortSignal.timeout(15_000) });
    if (!imgRes.ok) return res.status(502).json({ error: 'image_fetch_failed', status: imgRes.status });
    const arr = new Uint8Array(await imgRes.arrayBuffer());
    const imageBase64 = Buffer.from(arr).toString('base64');
    const mimeType = imgRes.headers.get('content-type') || 'image/jpeg';

    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify(buildGeminiRequest(imageBase64, mimeType)),
      signal: AbortSignal.timeout(40_000),
    });
    const text = await r.text();
    let parsedJson = null;
    let geminiText = null;
    try {
      const data = JSON.parse(text);
      geminiText = data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
      parsedJson = geminiText ? parseGeminiResponse(geminiText) : null;
    } catch (_) {}
    return res.json({
      status: r.status,
      model,
      mimeType,
      imageBytes: arr.length,
      geminiText,
      parsed: parsedJson,
      mapped: parsedJson && !parsedJson.error ? mapToCardResult(parsedJson) : null,
      raw: text.slice(0, 1200),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message, model });
  }
});

app.get('/diag/gemini-ping', async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(500).json({ error: 'no_key' });
  const model = req.query.model || process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const grounded = req.query.grounded === '1';
  const body = {
    contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK and nothing else.' }] }],
  };
  if (grounded) body.tools = [{ google_search: {} }];
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    return res.json({ status: r.status, model, grounded, body: text.slice(0, 800) });
  } catch (err) {
    return res.status(500).json({ error: err.message, model, grounded });
  }
});

// Version probe — returns true only when sneaker-id is loaded, i.e. this build
// has the SKU-based sneaker pipeline. Used to verify which build Render is running.
app.get('/version', (req, res) => {
  res.json({
    build: 'sneaker-pipeline-v4+gemini-2.5-flash',
    sneakerIdLoaded: typeof buildIdentity === 'function',
    geminiLoaded: typeof buildGeminiRequest === 'function',
    geminiKeyConfigured: !!process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    geminiHitCount,
    geminiLastHit,
    geminiLastError,
    lastLogScanError,
    lastGeminiApiError,
    // Shortcut crop observation (see detectProductCrop): outcome of the most
    // recent attempt, so a missing crop can be diagnosed without Render logs.
    cropObserve: { enabled: process.env.SHORTCUT_CROP_OBSERVE !== 'false', attempts: cropObserveAttempts, last: lastCropObserve,
      lensEnabled: process.env.SHORTCUT_CROP_LENS !== 'false', lastLens: lastCropLens },
    cleanQueryStripping: true,
    fallbackQuery: true,
    retailerAugment: true,
    minBasket: 1,
    styleCodeThreshold: 5,
  });
});

// CORS — allow the lakkot.com site, Lovable preview domains, and the Chrome extension
const ALLOWED_ORIGINS = [
  'https://lakkot.com',
  'https://www.lakkot.com',
  'https://yamoapp.lovable.app',
  'https://yamo.app',
];
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (
    !origin ||
    ALLOWED_ORIGINS.includes(origin) ||
    /^https:\/\/[a-z0-9-]+\.lovableproject\.com$/.test(origin) ||
    /^chrome-extension:\/\//.test(origin) ||
    /^moz-extension:\/\//.test(origin)
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// JSON body parser — skip for Stripe webhook (needs raw body for signature validation)
app.use((req, res, next) => {
  if (req.originalUrl === '/stripe/webhook') return next();
  express.json({ limit: '20mb' })(req, res, next);
});

const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// Plan limits (updated 2026-06-16 with new pricing tiers from Lovable):
//   free  → 20 scans lifetime (via free_scans_used, never resets)
//   pro   → 100 scans / month (via monthly_scans_used, resets at billing cycle)
//   power → 300 scans / month (via monthly_scans_used)
//   seller → "unlimited" for one seller (via monthly_scans_used). 5000/month is a
//            fair-use safety ceiling, not a marketed quota: a seller doing
//            5 lives/week × 80 items is ~1600 scans/month. It only stops a
//            shared/abused account from running up the SerpApi bill.
// + topup_balance (never expires) for pro/power overflow
// Used for display purposes (/me, /auth/google response). The actual
// quota enforcement is in the consume_scan Supabase RPC.
const PLAN_LIMITS = { free: 20, pro: 100, power: 300, seller: 5000 };

// Get current month as YYYY-MM string
function currentMonth() { return new Date().toISOString().slice(0, 7); }

// Validate token, check + increment scan count.
// Returns { user } on success, calls res.status(4xx).json() and returns null on failure.
async function validateAndCount(token, res) {
  if (!token) {
    res.status(401).json({ error: 'missing_token' });
    return null;
  }

  const { data: user, error } = await supabase
    .from('users')
    .select('id, plan, scan_count, scan_reset_at, scan_limit_override')
    .eq('token', token)
    .single();

  if (error || !user) {
    res.status(401).json({ error: 'invalid_token' });
    return null;
  }

  // Reset monthly count if it's a new month
  const month = currentMonth();
  if (!user.scan_reset_at || user.scan_reset_at.slice(0, 7) !== month) {
    await supabase
      .from('users')
      .update({ scan_count: 0, scan_reset_at: month })
      .eq('id', user.id);
    user.scan_count = 0;
  }

  // Check limit
  const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
  if (user.scan_count >= limit) {
    res.status(402).json({ error: 'limit_reached', plan: user.plan, limit, count: user.scan_count });
    return null;
  }

  // Increment
  await supabase
    .from('users')
    .update({ scan_count: user.scan_count + 1 })
    .eq('id', user.id);

  return user;
}

// ─── In-memory cache (12 h, env-overridable via SCAN_CACHE_TTL_MS) ───────────
const _cache = new Map();
const CACHE_TTL = parseInt(process.env.SCAN_CACHE_TTL_MS, 10) || (12 * 60 * 60 * 1000);
console.log('[Lakkot] Scan cache TTL:', CACHE_TTL, 'ms (', (CACHE_TTL / 3600000).toFixed(1), 'h)');
function cacheGet(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) { _cache.delete(key); return null; }
  return entry.data;
}
function cacheSet(key, data) { _cache.set(key, { data, ts: Date.now() }); }

// ─── Per-scan timing helpers ──────────────────────────────────────────────────
// Wrap an async stage and accumulate its wall-time into timings[key].
// timings may be null (non-unified scans) → no-op.
async function _timed(timings, key, fn) {
  const s = Date.now();
  try {
    const r = await fn();
    // _timed only ever wraps handleAnalyze (the eBay stage), whose result
    // carries ebay_source — capture it for the scan_logs diagnostic.
    if (timings && r && r.ebay_source) timings.ebaySource = r.ebay_source;
    return r;
  }
  finally { if (timings) timings[key] = (timings[key] || 0) + (Date.now() - s); }
}
// Same, but also counts the call as one SerpApi request (Google Shopping).
async function _timedShopping(timings, fn) {
  const s = Date.now();
  try { return await fn(); }
  finally {
    if (timings) {
      timings.shoppingMs   = (timings.shoppingMs   || 0) + (Date.now() - s);
      timings.serpApiCalls = (timings.serpApiCalls || 0) + 1;
    }
  }
}

// ─── eBay rate limits ──────────────────────────────────────────────────────────
let lastFindingCallTime = 0;
const FINDING_MIN_INTERVAL = 1_000; // eBay allows 18 calls/sec; 1s is safely conservative

// ─── eBay OAuth token cache ────────────────────────────────────────────────────
let ebayOAuthToken  = null;
let ebayTokenExpiry = 0;

// ─── Claude fetch with retry on 529 overload ──────────────────────────────────
async function claudeFetch(body, maxRetries = 3) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });
    if (res.status === 529) {
      const wait = (attempt + 1) * 4000;
      console.warn(`[Yamo] Claude overloaded (529), retry ${attempt + 1}/${maxRetries} in ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) { const t = await res.text(); throw new Error(`Claude API ${res.status}: ${t}`); }
    return res.json();
  }
  throw new Error('Claude API overloaded after retries (529)');
}

// ─── Currency normalisation + bid_range + verdict (price-stats module) ──────
// See price-stats.js. Centralises currency conversion (EUR/USD/GBP, others
// excluded with a warning), the bid_range stats, and the single source of
// truth for DEAL/FAIR/OVER thresholds (±15% symmetric).
const { toEur, computeBidRange, computeVerdict } = require('./price-stats');
const { fetchEbaySerpApi: serpApiSold } = require('./price-serpapi');

// ─── Language helpers ─────────────────────────────────────────────────────────
function applyLanguageToQuery(baseQuery, language) {
  switch (language) {
    case 'JP': return baseQuery;
    case 'FR': case 'EN': case 'WORLD': default: return baseQuery;
  }
}

function getMarketsForLanguage(language) {
  // EBAY_MARKETS_OVERRIDE lets us restore 4-market behaviour in 30 s via Render
  // env without redeploying code. Format: comma-separated market IDs.
  const envOverride = process.env.EBAY_MARKETS_OVERRIDE;
  if (envOverride) return envOverride.split(',').map(s => s.trim()).filter(Boolean);
  switch (language) {
    case 'JP':    return ['EBAY_FR', 'EBAY_US'];
    case 'FR':    return ['EBAY_FR', 'EBAY_GB'];
    case 'EN':    return ['EBAY_US', 'EBAY_GB'];
    case 'WORLD': default: return ['EBAY_FR', 'EBAY_US'];
  }
}

// ─── Graded card filter ───────────────────────────────────────────────────────
const GRADING_KEYWORDS = [
  // Major grading companies
  'psa', 'cgc', 'bgs', 'sgc', 'beckett',
  // Minor / European (only unambiguous company names — NOT 'tag', 'mnt', 'pcs', 'acs', 'ags', 'icg')
  'ccc', 'hga', 'pfx', 'fcg', 'sfg',
  // ACE grading (with number to avoid false positives)
  'ace 10', 'ace 9', 'ace 8',
  // Keldeo grading (number-required: "Keldeo" is also a Pokémon name —
  // bare "keldeo" would false-positive every raw Keldeo card listing).
  'keldeo 9', 'keldeo 9.5', 'keldeo 10', 'keldeo9', 'keldeo10',
  // Nova grading (French, 2024+) — "nova" is unambiguous in card listings
  // (0 false positives in 60 days of scan_logs, confirmed via SQL audit).
  'nova', 'nova 9', 'nova 9.5', 'nova 10', 'nova9', 'nova10',
  // Collect Aura
  'collectaura', 'collect aura', 'collect-aura', 'ca grade', 'ca 9', 'ca 10',
  // Aura (CollectAura abbreviation seen in seller titles, both orders + FR
  // comma decimal). Number-required to avoid matching the word "aura" alone.
  'aura 9', 'aura 9.5', 'aura 10',
  '9 aura', '9.5 aura', '9,5 aura', '10 aura',
  // French grading companies
  'pca', 'pca 9', 'pca9', 'pca 10', 'pca10',
  'carte gradée', 'carte gradee', 'cartes gradées', 'cartes gradees',
  // Generic terms
  'graded', 'slab', 'slabbed',
  'gem mint', 'gem mt', 'gem-mint',
  // Grade scores with company prefix (safe — require company name)
  'psa 9', 'psa 10', 'cgc 9', 'cgc 10', 'bgs 9', 'bgs 10',
  // Chinese / Asian grading companies (added 2026-07-20). PCG = Pokemon
  // Card Grading (Chinese), PSL = Poker Sports League / Pokemon Sammler
  // Liga variants seen on Mega Gengar SAR scans. Both have "N 10", "N 9"
  // scoring conventions similar to PSA.
  'pcg 9', 'pcg 10', 'pcg9', 'pcg10',
  'psl 9', 'psl 10', 'psl9', 'psl10',
];
// Number-required grader patterns. Kept OUT of GRADING_KEYWORDS because their
// bare abbreviations would false-positive on common English/French words
// ("price tag", "bags", etc.). The regex requires an adjacent digit so only
// real grade mentions match — "TAG 10 High Rated", "AGS 9.5", "ACE 10".
// Ref: scan showed a "TAG 10" listing leaking into RAW and inflating the
// median. GetGraded is intentionally not listed here — it is already caught
// by 'graded' via substring match ('getgraded'.includes('graded') === true).
const GRADING_PATTERNS = [
  /\btag\s*\d/i,
  /\bags\s*\d/i,
  /\bace\s*\d/i,
];

function isGradedCard(title) {
  const lower = title.toLowerCase();
  if (GRADING_KEYWORDS.some(kw => lower.includes(kw))) return true;
  return GRADING_PATTERNS.some(re => re.test(lower));
}

// Normalise the in-scope `language` variable ('EN'/'FR'/'JP'/'WORLD'/null)
// into the value exposed on CARD_RESULT as `card_language`. Only returns the
// three languages Lakkot supports pricing for; anything else (WORLD, empty,
// unknown) becomes null so the front can render an "unknown" state instead
// of a wrong flag.
function toCardLanguage(lang) {
  if (!lang) return null;
  const l = String(lang).toLowerCase();
  return (l === 'en' || l === 'fr' || l === 'jp') ? l : null;
}

// Derive the new scan_log columns (variant/grading_company/grade/match_type)
// from the unified-flow detection state + handleAnalyze result. Used by every
// vote-path logScan call so the columns stay consistent.
function computeGradingFields(detectedGrade, result) {
  if (!detectedGrade) {
    return { variant: 'Raw', gradingCompany: null, grade: null, matchType: 'raw' };
  }
  const via = result && result.graded_via;
  const matchType = via === 'strict'       ? 'perfect'
    : via === 'peer'                       ? 'peer'
    : via === 'raw_fallback'               ? 'raw_for_graded'
    : via === 'none'                       ? 'none'
    : 'none';
  return {
    variant: 'Graded',
    gradingCompany: detectedGrade.company ?? null,
    grade: detectedGrade.grade ?? null,
    matchType,
  };
}

// Peer graders for the "no exact grade data, use a proxy" fallback. PSA is
// deliberately EXCLUDED because PSA carries a 30-100% price premium vs other
// graders at the same numerical grade — using PSA data as a CGC/BGS/ACE proxy
// would mislead the user about value.
const PEER_GRADERS = [
  'cgc', 'bgs', 'beckett', 'sgc', 'ace', 'pca', 'nova',
  'collectaura', 'collect aura', 'ccc', 'hga', 'pfx', 'fcg', 'sfg',
];

// Builds a title filter that keeps graded listings at the target grade when
// the strict company-specific search returned 0 sales.
//   includePsa = false → non-PSA graders only (PSA premium would skew the
//                        proxy average up).
//   includePsa = true  → last-resort tier: include PSA too. For some cards
//                        (notably One Piece) PSA is the dominant grader, so a
//                        non-PSA-only proxy finds nothing. A PSA-inclusive
//                        grade-N price, clearly labeled as a proxy, beats
//                        showing the user no price at all.
function makePeerGradedTitleFilter(grade, { includePsa = false, pokemonName = null } = {}) {
  const gradeStr = String(grade).toLowerCase();
  // Reduce the name to first significant word (e.g. "Mega Skarmory ex" → "skarmory")
  // so suffixes like "ex/V/VMAX/Promo" don't block legitimate matches that omit them.
  const nameStr = pokemonName ? extractPokemonRoot(pokemonName) : null;
  return (title) => {
    const lower = title.toLowerCase();
    if (!lower.includes(gradeStr)) return false;
    if (nameStr && !lower.includes(nameStr)) return false;
    if (lower.includes('psa')) return includePsa;        // PSA kept only in peer-all mode
    return PEER_GRADERS.some((c) => lower.includes(c));
  };
}

// Extract the canonical Pokémon root from a card_name like "Mega Skarmory ex"
// or "Pikachu VMAX" → "skarmory" / "pikachu". The root is the longest non-suffix
// word; we drop "mega", "ex", "v", "vmax", "vstar", "gx" tokens before picking.
function extractPokemonRoot(name) {
  if (!name) return null;
  const SUFFIX_TOKENS = new Set([
    'mega', 'm', 'ex', 'v', 'vmax', 'vstar', 'gx', 'tag', 'team', 'star',
    'sr', 'sar', 'ar', 'ir', 'ur', 'rr', 'cr', 'fa', 'full', 'art', 'promo',
  ]);
  const words = String(name).toLowerCase().split(/\s+/).filter(Boolean);
  const significant = words.filter(w => !SUFFIX_TOKENS.has(w));
  // Pick the longest significant word (heuristic: the actual name is usually
  // the longest token after dropping suffixes).
  if (!significant.length) return words[0] || null;
  significant.sort((a, b) => b.length - a.length);
  return significant[0];
}

// When the "grading" feature flag is on and Gemini detected the user's card
// is in a slab (e.g. PSA 10), we want to RETAIN graded listings that match the
// target grade and reject everything else (raw + other grades). This function
// returns the filter predicate to use for the title-keep decision.
//   gradeFilter = null      → raw mode, existing behavior (reject all graded)
//   gradeFilter = {company, grade} → graded mode, require "<company> <grade>" in title
//   gradeFilter = {mode:'peer', grade} → peer fallback, any non-PSA grader at grade
function makeGradedTitleFilter(gradeFilter) {
  if (!gradeFilter) {
    // Raw mode: keep only non-graded listings (existing behavior)
    return (title) => !isGradedCard(title);
  }
  // Peer-fallback mode: any non-PSA grader at the same grade
  if (gradeFilter.mode === 'peer' && gradeFilter.grade) {
    return makePeerGradedTitleFilter(gradeFilter.grade, { pokemonName: gradeFilter.pokemonName });
  }
  // Peer-all mode: last-resort — any grader (incl. PSA) at the same grade
  if (gradeFilter.mode === 'peer-all' && gradeFilter.grade) {
    return makePeerGradedTitleFilter(gradeFilter.grade, { includePsa: true, pokemonName: gradeFilter.pokemonName });
  }
  if (!gradeFilter.company || !gradeFilter.grade) {
    return (title) => !isGradedCard(title);
  }
  // Graded mode: require the target grade keyword. Accept common formats:
  //   "PSA 10" / "PSA10" / "PSA-10"  → all match
  const target = (gradeFilter.company + ' ' + gradeFilter.grade).toLowerCase();
  const compact = (gradeFilter.company + gradeFilter.grade).toLowerCase();
  const hyphen  = (gradeFilter.company + '-' + gradeFilter.grade).toLowerCase();
  return (title) => {
    const lower = title.toLowerCase();
    return lower.includes(target) || lower.includes(compact) || lower.includes(hyphen);
  };
}

function isLot(title) {
  const lower = title.toLowerCase();
  return /\blot\b|\bbundle\b|\blot de\b|\bpack\b|\bx\d{2,}\b|\d{2,}x\b/.test(lower);
}

function isBooster(title) {
  const lower = title.toLowerCase();
  return [
    'booster', 'karten booster', 'pokemon karten', 'pack pokemon',
    'pack de boosters', 'display', 'etb', 'elite trainer',
  ].some(kw => lower.includes(kw));
}

// ─── One Piece-specific noise filters ────────────────────────────────────────
// Bandai uses the same set-code conventions (ST01, ST02, OP01, EB01, P-001)
// across MULTIPLE TCGs they publish — Gundam Card Game, Digimon, Dragon Ball
// Super, Battle Spirits, Battle Spirits Saga, Union Arena, etc. So a query
// like "ST01-001" returns results from ALL of these games, polluting the
// average. For OP scans we REQUIRE the title to indicate One Piece AND we
// reject titles that explicitly mention other Bandai games.
const OP_CROSS_GAME_KEYWORDS = [
  'gundam', 'digimon', 'dragon ball super', 'dragonball super',
  'battle spirits', 'union arena', 'sword art online',
];
function isOnePieceCrossGame(title) {
  const lower = (title || '').toLowerCase();
  return OP_CROSS_GAME_KEYWORDS.some(kw => lower.includes(kw));
}
// Positive signal: must mention One Piece somewhere in the title.
function hasOnePieceKeyword(title) {
  const lower = (title || '').toLowerCase();
  return lower.includes('one piece') || lower.includes('onepiece') || lower.includes('opcg');
}
// Sealed / collection products that share card numbers with single cards
// (Premium Card Collections, Starter Decks sold whole, deck sets, etc.).
// These often have wildly higher prices than the single card and skew averages.
const OP_SEALED_KEYWORDS = [
  'premium card collection', 'deck set', 'starter deck', 'start deck',
  'family deck', 'special deck', 'awakening of the new era',
  'jeu de cartes', // French generic "card game" usually indicates sealed product
  'sealed', 'scellé', 'scelle',
];
function isOnePieceSealedProduct(title) {
  const lower = (title || '').toLowerCase();
  // Only flag as sealed if a sealed-keyword is present AND the title doesn't
  // explicitly say "single card" or "carte unique" (rare but exists).
  if (/\b(single card|carte unique|carte seule)\b/i.test(lower)) return false;
  return OP_SEALED_KEYWORDS.some(kw => lower.includes(kw));
}

// Require the queried card number to actually appear in the title — fixes
// eBay's fuzzy relevance returning completely different cards. Normalizes
// both sides so "OP06-118", "OP06 118", "OP06118", "op06-118" all match.
function titleContainsCardNumber(title, cardNumber) {
  if (!cardNumber) return true; // no number to check → pass
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  return norm(title).includes(norm(cardNumber));
}

function isFigurine(title) {
  const lower = title.toLowerCase();
  return [
    'figurine', 'jouet', 'toy', 'peluche', 'plush', 'figure',
    'happy meal', 'statuette', 'mini figure',
  ].some(kw => lower.includes(kw));
}

function isMultiChoice(title) {
  const lower = title.toLowerCase();
  return [
    'au choix', 'à l\'unité', "a l'unite", 'liste déroulante', 'liste deroulante',
    'you choose', 'pick one', 'choose your', 'your choice',
    // "pick a card" / "pick your card" — multi-card bundle listings where the
    // displayed price is a per-card floor, not the actual card's value. They
    // dragged a Nidoking 45/108 median down to €1.61 from noise.
    'pick a card', 'pick your card', 'pick your', 'complete your set',
  ].some(kw => lower.includes(kw));
}

function isSpecialEdition(title) {
  const lower = title.toLowerCase();
  return [
    'ars 10', 'ars10', 'competition', 'top prize', 'tournament prize',
    'coffret', 'collection box', 'box set', 'complete set',
    'sealed', 'scellé', 'scelle', 'unopened',
    'jumbo', 'oversized',
    'korean', 'coréen', 'coreen',
  ].some(kw => lower.includes(kw));
}

// Reject TAG TEAM Pokémon cards (two Pokémon paired on one card, "X & Y GX")
// when the user is scanning a single-Pokémon card. TAG TEAMs share part of the
// name with the single card (e.g. Reshiram GX SM137 vs Reshiram & Charizard GX
// 016/173) and pollute the median via eBay's loose relevance matching.
// Scan ee706ec5: 9 of 10 returned listings were tag teams, median €47 instead
// of the real ~€12 for the SM137 promo.
function isTagTeamCard(title) {
  if (!title) return false;
  // Explicit "Tag Team" keyword in title.
  if (/\btag\s*team\b/i.test(title)) return true;
  // Two adjacent words connected by &/et/and immediately followed by GX
  // (with optional space or hyphen). Examples that match:
  //   "Reshiram & Charizard GX", "Reshiram et Dracaufeu GX",
  //   "Pikachu and Eevee GX", "Reshiram & Charizard-GX"
  if (/\b[a-zA-Zéèêëàâäïîôöùûüç]+\s+(?:&|et|and)\s+[a-zA-Zéèêëàâäïîôöùûüç]+[\s-]*gx\b/i.test(title)) return true;
  return false;
}

// True when the user is intentionally scanning a tag team — used to exempt
// tag-team listings from the isTagTeamCard filter. Symmetric with the listing
// detector (same regex), so a user query like "Reshiram & Charizard GX SM12a"
// is treated as a tag-team scan and tag-team listings stay in the median.
function userIsScanningTagTeam(card) {
  const haystack = ((card && card.card_name) || '') + ' ' + ((card && card.ebay_search) || '');
  return isTagTeamCard(haystack);
}

// Same Pokémon card number can map to different language variants:
//   - "Pikachu 173/165" exists in both SV: Scarlet & Violet 151 (EN) and
//     "SV2a: Pokemon Card 151" (JP).
// SerpApi/eBay return both variants when we query by number, polluting the
// median across language tiers (JP version ~€30, EN version ~€80).
// Rejects wrong-language variants on EN/FR scans. JP scans already pass
// through the upstream JP-keyword filter elsewhere.
//
// Beyond Japanese (already caught), the Mega Dream SV set — and modern
// SAR/SIR reprints in general — ship simultaneously in Simplified
// Chinese, Traditional Chinese, Korean and Indonesian. All share the
// same card number as the English version (240/193 etc.), so an EN scan
// used to return a mix of "Mega Impian" (Indonesian), "M2aF" (Chinese
// Trad), "M2a KR" (Korean) alongside the English print (scan
// 9fccafd7). Reject any of those variant markers when the scan language
// is EN or FR.
function isWrongLanguageVersion(title, scanLanguage) {
  if (!title) return false;
  const lower = title.toLowerCase();
  // Language name markers, case-insensitive, word-boundaried.
  const LANG_RE = /\b(japanese|japonaise|japonais|jpn|chinese|chinois|s.?chinois|traditional\s+chinese|simplified\s+chinese|korean|cor[ée]en|coreen|indonesian|indonesia|indo|vietnamese|thai)\b/i;
  // Asian set / regional codes (JP-exclusive plus Mega Dream regional
  // reprint codes MA3 / M2a / M2aF / MA3F etc.). These substrings never
  // appear in a legit EN/FR listing.
  const ASIAN_SET_RE = /\b(sv2a|sv4a|sv6a|sv7a|s8a|s9a|s10a|s11a|s12a|ma3f?|m2af?|pcg|mega\s+impian|kr\s+gengar|jp\s+gengar)\b/i;
  if (scanLanguage === 'EN') {
    return LANG_RE.test(lower) || ASIAN_SET_RE.test(lower);
  }
  if (scanLanguage === 'FR') {
    // FR gets same filters PLUS an English-only marker exclusion.
    return LANG_RE.test(lower)
        || ASIAN_SET_RE.test(lower)
        || /\b(english\s+only|eng\s+only)\b/i.test(lower);
  }
  return false;
}

// Reject listings whose primary item is an accessory rather than a card:
// acrylic display cases, art prints, fan-art / custom-made replicas, playmats.
// Conservative keyword list — validated against 60 days of scan_logs
// (8055 listings examined, 8 matches, 0 false positives). See
// docs/superpowers/specs/2026-06-07-accessory-filter-low-confidence-design.md.
function isCardAccessory(title) {
  const lower = title.toLowerCase();
  const accessoryKeywords = [
    // Acrylic — "acrylic" always points at a decorative product
    'acrylic case', 'acrylic frame', 'acrylic display', 'acrylic holder',
    // Prints / reproductions / fan-derived art — clearly not real cards
    'art print', 'wall art', 'poster print', 'canvas print', 'wood print',
    'oil painting', 'signed art', 'painting print',
    'replica', 'proxy card', 'custom card', 'fan art',
    // Gaming accessories — distinct products
    'playmat', 'play mat',
    // Specific pattern from scan 5bad0dfe
    'anime frame',
  ];
  const hasAccessoryKw = accessoryKeywords.some(kw => lower.includes(kw));
  if (!hasAccessoryKw) return false;
  // Exemption: a graded slab listing might legitimately mention "case"
  // (the slab IS a case). Don't reject if a strong graded signal is present.
  const hasGradedSignal = /\b(psa|cgc|bgs|sgc|beckett|graded\s+\d|cert\s*#)\b/i.test(lower);
  return !hasGradedSignal;
}

// ─── TCG card detection (unified scan router) ────────────────────────────────
const TCG_BRAND_KEYWORDS = [
  'pokemon', 'pokémon', 'pocket monsters', 'pocket monster',
  'pikachu', 'charizard', 'dracaufeu',
  'yugioh', 'yu-gi-oh', 'yu gi oh',
  'one piece card', 'one piece tcg',
  'magic the gathering', 'mtg',
  'digimon card', 'dragon ball super card',
  // Grading companies removed 2026-07-24: PSA / CGC / BGS grade sports
  // cards as much as (more than) Pokemon, so their presence in Lens
  // matches was routing sports scans to the Pokemon vote path. Real
  // TCG scans are still caught by CARD_NUMBER_RE (xxx/xxx) and the
  // brand + mechanic keywords remaining below. Ref scan 61bef62d
  // (Wembanyama routed to Pokemon → product_name "Silver" → nonsense).
  'carddass', 'bandai',
  // 'topps' removed alongside PSA — Topps publishes NFL/MLB/NBA far
  // more visibly than Pokemon. Kept 'wizards' (MtG only).
  'wizards',
];
const TCG_MECHANIC_KEYWORDS = [
  'holo', 'reverse holo', 'vstar', 'vmax', 'ex', 'gx',
  'full art', 'alt art', 'trainer gallery', 'radiant',
  'illustration rare', 'special art rare', 'art rare',
  'spell card', 'trap card', 'synchro', 'xyz', 'link', 'pendulum',
  'manga rare', 'leader card', 'don card',
  'ultra rare', 'secret rare', 'starlight rare',
  'near mint', 'lightly played', 'moderately played',
  'common', 'uncommon', 'rare holo',
  'mega ', 'méga ', 'promo', 'gold star',
];
// Card number regex + date exclusion
const _CARD_NUM_BASE = /\b[A-Za-z]{0,3}\d{2,4}\s*\/\s*[A-Za-z]{0,3}\d{2,4}\b/g;
const CARD_NUMBER_RE = {
  test(text) {
    _CARD_NUM_BASE.lastIndex = 0;
    let m;
    while ((m = _CARD_NUM_BASE.exec(text)) !== null) {
      // Reject if followed by / (it's a date like 05/12/2014)
      if (text[m.index + m[0].length] === '/') continue;
      return true;
    }
    return false;
  }
};

// Apparel / merch keywords that veto the Pokemon TCG path even when the
// title mentions "Pokemon". Uniqlo x Pokemon T-shirts, hoodie merch, and
// funko-collab clothing all trip the TCG check on the pokemon keyword —
// but they belong in the Gemini/Shopping path, not eBay-sold TCG queries.
// Reference scan e5d9bd6f (Uniqlo "T-shirt UT Pokémon pour Homme" priced
// against random UT tshirts at €12.90).
const APPAREL_MERCH_KEYWORDS = [
  // clothing
  't-shirt', 'tshirt', 't shirt', 'tee shirt', 'sweater', 'sweatshirt',
  'hoodie', 'sweat', 'pull', 'pullover', 'chandail', 'jersey',
  'jacket', 'veste', 'blouson', 'coat', 'manteau',
  'chemise', 'shirt', 'polo', 'top',
  'jean', 'jeans', 'pantalon', 'trouser', 'trousers', 'short', 'shorts',
  'robe', 'dress', 'skirt', 'jupe',
  // brands that don't sell TCG cards
  'uniqlo', 'zara', 'h&m', 'primark', 'gap', 'ralph lauren',
];
function isApparelOrMerch(lowerText) {
  return APPAREL_MERCH_KEYWORDS.some(kw => lowerText.includes(kw));
}

// Sports stickers / non-TCG collectibles that share "cartes" or "collection"
// vocabulary with the TCG world. A scan whose TOP Lens match happens to be a
// generic auction-house catalog title ("COLLECTION DE RARES CARTES MAGIC &
// POKEMON") routes to the TCG pipeline on the pokemon keyword, but the real
// product — visible in matches #2+ — is a Panini Foot sticker.
// Reference scan 2683da03 (Zidane Foot '95 sticker returned NO_DATA).
const NON_TCG_COLLECTIBLE_KEYWORDS = [
  'panini', 'vignette', 'sticker', 'stickers',
  'album panini', 'foot 9', 'foot 20',   // Panini football album years
  'coupe du monde', 'euro 20', 'coupe d\'europe',
];
// Returns true when ≥3 of the top 15 Lens match titles contain a
// non-TCG-collectible keyword — signal that the actual product is a sports
// sticker or similar, not a TCG card, even if the top single match tripped
// isTCGCard on a stray "pokemon" / "magic" word.
function lensConsensusIsSportsSticker(lensMatches) {
  if (!Array.isArray(lensMatches) || lensMatches.length === 0) return false;
  let hits = 0;
  for (const m of lensMatches.slice(0, 15)) {
    const title = (typeof m === 'string' ? m : (m?.title || '')).toLowerCase();
    if (!title) continue;
    if (NON_TCG_COLLECTIBLE_KEYWORDS.some(kw => title.includes(kw))) hits++;
    if (hits >= 3) return true;
  }
  return false;
}

// Same shape as the sports-sticker veto, but for MODERN sports CARDS
// (Panini Prizm NBA, Bowman NFL/MLB, Topps Chrome, Futera soccer, etc.).
// Panini publishes both Pokemon and NBA, and PSA / BGS grade both markets,
// so a Wembanyama Rookie scan trips isTCGCard on ambiguous brand tokens
// without this veto. Reference: scan 61bef62d, Wembanyama routed to
// Pokemon vote → product_name = "Silver" → eBay query "Silver pokemon
// card" → nonsense median at 1.83€.
const SPORTS_CARD_KEYWORDS = [
  // Leagues + governing bodies (unambiguous — no Pokemon overlap)
  'nba', 'nfl', 'mlb', 'nhl', 'ufc', 'wnba', 'ncaa',
  'fifa', 'uefa', 'premier league', 'ligue 1', 'la liga', 'bundesliga',
  'formula 1', 'formula one', 'f1 racing',
  // Sets specific to sports (NOT used in Pokemon)
  'prizm', 'panini prizm', 'mosaic', 'select', 'optic', 'donruss',
  'contenders', 'immaculate', 'national treasures', 'flawless',
  'bowman', 'topps chrome', 'topps update', 'stadium club',
  'upper deck young guns', 'sp authentic',
  'futera', 'match attax', 'megacracks', 'panini foot',
  // Team indicators — presence of specific pro team names in ≥ 3 titles
  // is strong signal. Kept minimal to avoid Pokemon overlap.
  'lakers', 'warriors', 'celtics', 'spurs', 'bulls', 'heat',
  'patriots', 'chiefs', 'cowboys',
  'yankees', 'dodgers', 'red sox',
  'real madrid', 'barcelona', 'psg', 'manchester united',
  // Sport words in French / English (distinct from Pokemon vocabulary)
  'basketball', 'basket-ball', 'football americain', 'baseball',
  'hockey card', 'soccer card', 'foot card',
  // Rookie designations specific to sports cards
  'rookie card', 'rookie rc', 'young guns', 'rated rookie',
];
function lensConsensusIsSportsCard(lensMatches) {
  if (!Array.isArray(lensMatches) || lensMatches.length === 0) return false;
  let hits = 0;
  for (const m of lensMatches.slice(0, 15)) {
    const title = (typeof m === 'string' ? m : (m?.title || '')).toLowerCase();
    if (!title) continue;
    if (SPORTS_CARD_KEYWORDS.some(kw => title.includes(kw))) hits++;
    if (hits >= 3) return true;
  }
  return false;
}

function isTCGCard(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  // Negative gate 1: sneakers (SKU-in-title false positives — see scan 6e705753).
  if (isShoeTitle(text)) return false;
  // Negative gate 2: apparel / retailer-collab merch. A "T-shirt Pokémon
  // Uniqlo" contains "pokemon" (TCG brand keyword) but is fashion, not a
  // playable card. Reference scan e5d9bd6f.
  if (isApparelOrMerch(lower)) return false;
  // Card number pattern is a strong signal
  if (CARD_NUMBER_RE.test(text)) return true;
  // Brand keywords
  if (TCG_BRAND_KEYWORDS.some(kw => lower.includes(kw))) return true;
  // Mechanic keywords (require at least 2 to avoid false positives on generic terms)
  const mechanicHits = TCG_MECHANIC_KEYWORDS.filter(kw => lower.includes(kw));
  if (mechanicHits.length >= 2) return true;
  return false;
}

// ─── Card identity filter ─────────────────────────────────────────────────────
function filterByCardIdentity(query, items, getTitleFn, language = 'WORLD') {
  if (language === 'JP') {
    const cardNumber = query.match(/\b(\d{2,3}\/\d{2,3})\b/);
    if (!cardNumber) {
      console.log('[Yamo] JP flag — name-based card identity filter disabled, returning all items');
      return items;
    }
    // fall through to number filter below
  }

  const cardNumber = query.match(/\b([A-Za-z]{0,3}\d{1,4}\s*\/\s*[A-Za-z]{0,3}\d{1,4})\b/);

  if (cardNumber) {
    // Normalize: strip leading zeros and spaces for comparison
    const normalize = (num) => num.replace(/\s/g, '').replace(/^0+(\d)/, '$1').replace(/\/0+(\d)/, '/$1').toLowerCase();
    const targetNum = normalize(cardNumber[1]);
    const before = items.length;
    const filtered = items.filter(item => {
      const title = getTitleFn(item);
      // Match both pure numeric and alphanumeric card numbers in listing titles
      const nums = title.match(/\b([A-Za-z]{0,3}\d{1,4}\s*\/\s*[A-Za-z]{0,3}\d{1,4})\b/g);
      if (!nums) return language === 'JP';
      return nums.some(n => normalize(n) === targetNum);
    });
    console.log(`[Lakkot] Card identity filter: by number ${targetNum} | ${before} → ${filtered.length}`);
    // If filter removed everything, return unfiltered (better to show something)
    if (filtered.length === 0 && before > 0) {
      console.log('[Lakkot] Card identity filter: all items filtered out, returning unfiltered');
      return items;
    }
    return filtered;
  }

  // No card number — filter by Pokemon name using multilingual synonyms
  const words = query
    .replace(/\b(me\d+|ev\d+|sv\d*|eb\d+|ma)\b/gi, '')
    .replace(/\b(japanese|deutsch|français|francais)\b/gi, '')
    .replace(/[-]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w.length >= 4);

  if (words.length === 0) return items;

  const pokemonName = words[0].toLowerCase();
  const variants = getNameVariants(pokemonName);
  const before = items.length;
  const filtered = items.filter(item => {
    const titleLower = getTitleFn(item).toLowerCase();
    return variants.some(v => titleLower.includes(v));
  });
  console.log(`[Pikanalyst] Card identity filter: by name "${pokemonName}" (variants: ${variants.join(', ')}) | ${before} → ${filtered.length}`);
  return filtered;
}

// Two-pass outlier removal: trim tails then remove anything >2.5x or <0.25x provisional median
function removeOutliers(prices) {
  if (prices.length < 3) return prices;
  const sorted = [...prices].sort((a, b) => a - b);
  const trimCount = Math.floor(sorted.length * 0.10);
  const trimmed = trimCount > 0 ? sorted.slice(trimCount, sorted.length - trimCount) : sorted;
  if (trimmed.length === 0) return sorted;
  const provisionalMedian = trimmed[Math.floor(trimmed.length / 2)];
  const clean = sorted.filter(p => p <= provisionalMedian * 2.5 && p >= provisionalMedian * 0.25);
  console.log(`[Pikanalyst] Outlier removal: ${prices.length} → ${clean.length} | provisional median: $${provisionalMedian.toFixed(2)}`);
  return clean.length > 0 ? clean : sorted;
}

// Price a sneaker Shopping basket the right way: a tolerant identity tri
// (brand + core model tokens, colorway scored not gated) keeps the correct
// shoe, then the median is taken over the RETAIL cluster when it is healthy
// (general release) or the whole matched basket when retail is thin
// (hyped/sold-out shoe, where resale IS the market), after outlier removal.
// Replaces filterBySku, which required the style code in each title — retailers
// omit it, so it discarded good listings and forced extra Shopping calls.
// Returns { cards, median, keptCount, retailCount } or null for an empty basket.
function priceSneakerBasket(basket, identity) {
  if (!Array.isArray(basket) || basket.length === 0) return null;
  const { display, priced, kept, colorGated, retail, gated } = filterByShoeIdentity(basket, identity);
  const displayCards = (gated && display.length >= 1) ? display : basket;
  const source = (priced && priced.length) ? priced : displayCards;
  const clean = removeOutliers(source.map((c) => c.price).filter((p) => p > 0)).sort((a, b) => a - b);
  const median = clean.length ? clean[Math.floor(clean.length / 2)] : null;
  return {
    cards: displayCards, median,
    keptCount: kept.length, colorCount: colorGated.length, retailCount: retail.length,
  };
}

// Pokemon name synonyms (FR / EN / DE / JP romanized)
const POKEMON_SYNONYMS = [
  // Gen 1 starters
  ['bulbizarre', 'bulbasaur', 'bisasam'],
  ['florizarre', 'venusaur', 'bisaflor'],
  ['salamèche', 'salameche', 'charmander', 'glumanda'],
  ['reptincel', 'charmeleon', 'glutexo'],
  ['dracaufeu', 'charizard', 'glurak', 'lizardon'],
  ['carapuce', 'squirtle', 'schiggy'],
  ['carabaffe', 'wartortle', 'schillok'],
  ['tortank', 'blastoise', 'turtok'],
  // Gen 1 iconic
  ['pikachu'],
  ['raichu'],
  ['mewtwo', 'mewtu'],
  ['mew'],
  ['magicarpe', 'magikarp', 'karpador'],
  ['ronflex', 'snorlax', 'relaxo'],
  ['lokhlass', 'lapras'],
  ['évoli', 'evoli', 'eevee', 'evoli'],
  ['pyroli', 'flareon', 'flamara'],
  ['aquali', 'vaporeon', 'aquana'],
  ['voltali', 'jolteon', 'blitza'],
  ['noctali', 'umbreon', 'nachtara'],
  ['mentali', 'espeon', 'psiana'],
  ['givrali', 'glaceon', 'glaziola'],
  ['phyllali', 'leafeon', 'folipurba'],
  ['nymphali', 'sylveon', 'feelinara'],
  ['braségali', 'brasegali', 'sylveon', 'feelinara'],
  ['électhor', 'electhor', 'zapdos', 'donnerblitz'],
  ['artikodin', 'articuno', 'arktos'],
  ['sulfura', 'moltres', 'lavados'],
  ['feunard', 'ninetales', 'vulnona'],
  ['staross', 'starmie'],
  ['miaouss', 'meowth', 'mauzi'],
  ['rondoudou', 'jigglypuff', 'pummeluff'],
  ['géngar', 'gengar'],
  ['dracolosse', 'dragonite', 'dragoran'],
  ['ditto', 'metamorph'],
  // Gen 2
  ['meganium'],
  ['flambusard', 'typhlosion', 'tornupto'],
  ['aligatueur', 'feraligatr', 'impergator'],
  ['lugia'],
  ['ho-oh', 'ho oh', 'houou'],
  ['celebi'],
  // Gen 3+
  ['metagross'],
  ['rayquaza'],
  ['jirachi'],
  ['deoxys'],
  ['dialga'],
  ['palkia'],
  ['giratina'],
  ['lucario'],
  ['darkrai'],
  ['garchompe', 'garchomp'],
  ['togekiss'],
  ['tyranocif', 'tyranitar', 'despotar'],
  ['victini'],
  ['reshiram'],
  ['zekrom'],
  ['kyurem'],
  ['xerneas'],
  ['yveltal'],
  ['zygarde'],
  ['solgaleo'],
  ['lunala'],
  ['necrozma'],
  ['zacian'],
  ['zamazenta'],
  ['eternatus'],
  ['koraidon'],
  ['miraidon'],
  ['skeledirge', 'cramoisiel'],
  ['armarouge', 'armorouqe'],
  ['ceruledge'],
  // Misc
  ['gamblast', 'jumpluff', 'kappalores'],
];

function getNameVariants(pokemonName) {
  const lower = pokemonName.toLowerCase();
  for (const variants of POKEMON_SYNONYMS) {
    if (variants.includes(lower)) return variants;
  }
  return [lower];
}

function titleMatchesCard(query, resultTitle) {
  const qLower = query.toLowerCase();
  const rLower = resultTitle.toLowerCase();

  let queryGroup = null;
  for (const variants of POKEMON_SYNONYMS) {
    if (variants.some(v => qLower.includes(v))) { queryGroup = variants; break; }
  }
  if (!queryGroup) return true;

  for (const variants of POKEMON_SYNONYMS) {
    if (variants === queryGroup) continue;
    if (variants.some(v => rLower.includes(v))) return false;
  }
  return true;
}

// ─── Fake Whatnot placeholder titles ─────────────────────────────────────────
const FAKE_TITLES = [
  // Generic "card on screen" placeholders
  'carte vue en live',
  'carte vue a l\'écran',
  'carte vue à l\'écran',
  'carte vue a l\'ecran',
  'carte vue à l\'ecran',
  'card shown in live',
  'card on screen',
  'article en live',
  'live item',
  'en live',
  'vue en live',
  // Auction house filler: "Pas d'annulation 1€ #25", "No cancellation 1€ #3", etc.
  'pas d\'annulation',
  'pas d\'annulation',
  'no cancellation',
  'pdd ',           // "PDD 1 PAS D'ANNULATION", "PDD #25" etc.
  // Generic numbered lot placeholders
  'lot #',
  'item #',
  'article #',
  'surprise ',
  'mystère',
  'mystere',
  'blind box',
  // "Sold by the unit" placeholders — no card name, just a category label
  'carte à l\'unit',
  'carte a l\'unit',
  'carte a l\'unité',
  'carte à l\'unité',
  'cartes à l\'unit',
  'cartes a l\'unit',
  'vendu à l\'unit',
  'vendu a l\'unit',
  'à l\'unité',
  'a l\'unite',
];
function isFakeTitle(title) {
  const lower = title.toLowerCase().trim();
  return FAKE_TITLES.some(fake => lower.includes(fake));
}

const SHOE_KEYWORDS = ['nike','adidas','jordan','air max','dunk','yeezy','new balance','asics','puma','reebok','converse','vans','saucony','salomon','on running','nb ','af1','force 1','blazer','cortez','pegasus','ultraboost','stan smith','superstar','gazelle','990','991','992','993','2002','990v'];
function isShoeTitle(title) {
  const lower = title.toLowerCase();
  return SHOE_KEYWORDS.some(k => lower.includes(k));
}
// Strip EU size info ("taille 37,5", "taille 42", "T42", "sz 42" etc.) from shoe titles
function stripShoeSizeFromTitle(title) {
  return title
    .replace(/\btaille\s*[\d,\.]+/gi, '')
    .replace(/\bT\s*[\d,\.]+(?=\s|$)/gi, '')
    .replace(/\bsz\.?\s*[\d,\.]+/gi, '')
    .replace(/\bsize\s*[\d,\.]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ─── Helper: recursive key search in deep object ──────────────────────────────
function findDeep(obj, key, depth = 0) {
  if (depth > 10 || obj === null || typeof obj !== 'object') return undefined;
  if (key in obj) return obj[key];
  for (const v of Object.values(obj)) {
    const found = findDeep(v, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

// ─── Pokemon vote system — extract name + number from visual matches ─────────

// Build promo code regex from pokemon-sets.js — all sets with "Promo" in name
const _promoPrefixes = (() => {
  const prefixes = new Set();
  for (const [code, name] of POKEMON_SETS) {
    if (/promo/i.test(name)) {
      const upper = code.toUpperCase();
      // Add full code (e.g., SVP, SWSHP, SMP)
      if (upper.length >= 2) prefixes.add(upper);
      // Also add without trailing P if result is >= 2 chars (SWSH, SM, XY, BW, DP, HS)
      const noP = upper.replace(/P$/, '');
      if (noP.length >= 2) prefixes.add(noP);
    }
  }
  // Add common variants with FR/EN suffix (SVPFR, SVPEN, SVFR, SVEN, etc.)
  for (const p of [...prefixes]) {
    prefixes.add(p + 'FR');
    prefixes.add(p + 'EN');
  }
  return [...prefixes].sort((a, b) => b.length - a.length); // longest first for regex
})();
const PROMO_CODE_RE = new RegExp('\\b(' + _promoPrefixes.join('|') + ')\\s*[#]?\\s*(\\d{2,4})\\b', 'i');
console.log('[Lakkot] Promo prefixes:', _promoPrefixes.join(', '));

// Detect language of a Lens match title based on signals
function detectTitleLang(title) {
  // JP signals checked FIRST — "Carte Pokémon Japonaise" should be JP, not FR
  if (/\b(japanese|japonais[e]?|japan|jap)\b/i.test(title)) return 'JP';
  if (/[\u30A0-\u30FF\u3040-\u309F\u4E00-\u9FFF]/.test(title)) return 'JP'; // katakana/hiragana/kanji
  if (/\b(mercari\.jp|rakuten|yahoo\s*japan|cardova\s*japan|japantcg|meccha\s*japan)\b/i.test(title)) return 'JP';
  if (/\b(M1[LSMA]|M2[ab]|SV[0-9]{1,2}[a-z]|S[0-9]{1,2}[a-z])\b/i.test(title)) return 'JP'; // JP-exclusive set codes (must have letter suffix: SV9a, S12a, M1L)
  // FR signals: French Pokemon terms, French set names, .fr domains
  if (/\b(carte pokémon|carte pokemon|cartes pokémon)\b/i.test(title)) return 'FR';
  if (/\b(étincelles|déferlantes|écarlate|obsidiennes|mascarade|destinées|rivaux|flamboyant|flammes|crépuscul|aube|tempête)\b/i.test(title)) return 'FR';
  if (/\bamazon\.fr\b/i.test(title)) return 'FR';
  // EN signals: English TCG terms, English set names, English sites
  if (/\b(pokemon tcg|pokemon card[^e]|surging sparks|destined rivals|obsidian flames|twilight masquerade|paldea evolved|scarlet.*violet|silver tempest|crown zenith|brilliant stars)\b/i.test(title)) return 'EN';
  if (/\b(ebay|gamestop|fanatics|tcgplayer)\b/i.test(title)) return 'EN';
  return null; // unknown
}

// `promoMode` (feature-flagged at the caller) tightens promo extraction:
//   - Filter out titles tagged as foreign-language promos for the active lang
//     (e.g., a "Chinois" / "Japonaise" promo on an EN scan is a different SKU
//      — same artwork, different market, different price. Excluding them
//      stops their numbers from polluting the vote.)
//   - Normalize promo numbers ("SVP 027", "SVPFR 027", "Promo 027") so they
//     converge on one canonical key in the vote (e.g., "SVP027"), instead of
//     splitting votes across format variations.
function isForeignPromoTitle(title, targetLang) {
  const t = (title || '').toLowerCase();
  if (targetLang === 'EN' || targetLang === 'FR') {
    // Skip Japanese / Chinese promo references for Western scans
    if (/\bjaponaise\b|\bjapanese\b|\[?(s-)?chinois\]?|\bchinese\b|\bs-chinois\b/.test(t)) return true;
    if (/[぀-ヿ㐀-鿿]/.test(title)) return true;  // CJK chars
  }
  return false;
}

// Normalize standard "N/M" card numbers to zero-padded form ("8/64" → "008/064")
// so the vote at extractPokemonFromMatches treats them as the same number.
// Without this, Lens variants of the same card ("Karte japanisch ... 8/64" and
// "CHARIZARD/BRAIXEN GX 008/064") split their votes and lose to a single stray
// secret-rare title (067/064 SR) by insertion-order tiebreak. Only touches
// pure "digits/digits" — promo formats (SVP027, 098/SV-P, etc.) keep their
// existing shape since those go through normalizePromoNumber instead.
function normalizeCardNumber(raw) {
  if (!raw) return raw;
  const m = String(raw).trim().match(/^(\d{1,3})\s*\/\s*(\d{1,3})$/);
  if (m) return `${m[1].padStart(3, '0')}/${m[2].padStart(3, '0')}`;
  return raw;
}

function normalizePromoNumber(raw) {
  if (!raw) return raw;
  const s = String(raw).trim();
  // "SVP 027" / "SVPFR 027" / "SVP-027" / "SVPEN027" → "SVP027"
  const m = s.match(/^(SVP|SWSH|SM|XY|BW|DP|HGSS|NP|POP)(?:FR|EN)?\s*[#-]?\s*(\d{1,4})$/i);
  if (m) return `${m[1].toUpperCase()}${m[2].padStart(3, '0')}`;
  return s;
}

// Pull a card-number from an explicit indicator pattern: "#009", "No. 9",
// "Nr.20". These are unambiguous (the user/seller flagged it as a card
// number) so we trust them even without a slash. Returns 3-digit-padded
// string or null. Tried for every title, regardless of language.
function extractIndicatorNumber(title) {
  if (!title) return null;
  // "#009", "# 9", "#9" — hash prefix
  let m = title.match(/#\s*0*(\d{1,3})\b/);
  if (m) return m[1].padStart(3, '0');
  // "No.009", "No. 9", "Nr. 9" — number prefix (FR/EN/DE)
  m = title.match(/\b(?:no|nr)\.?\s*0*(\d{1,3})\b/i);
  if (m) return m[1].padStart(3, '0');
  return null;
}

// Pull a bare card-number from a JP-detected title. Japanese retro sets
// (Base Set, Team Rocket, Neo, e-Series) print numbers without a slash —
// the canonical form is just "009", not "9/82". Western/EN/FR titles
// already use slash format so they go through the cardNumRe path.
//
// Guards exclude common noise: grading scores (PSA 10, BGS 9.5), prices
// (10€, $20), percentages, unit suffixes (g/k), and 4-digit years (already
// excluded by \d{1,3}). Set context is required (passed by caller) so a
// random "10" in a chat title doesn't get harvested. Returns 3-digit-padded
// string or null. Only call when titleLang === 'JP'.
function extractJpBareNumber(title) {
  if (!title) return null;
  // Scan all candidate digit runs and pick the first that passes guards.
  // Using matchAll lets us check surrounding context per candidate without
  // anchoring at start-of-string.
  const matches = [...title.matchAll(/\b(\d{1,3})\b/g)];
  for (const m of matches) {
    const num = m[1];
    const idx = m.index;
    const before = title.slice(Math.max(0, idx - 6), idx);
    const after = title.slice(idx + num.length, idx + num.length + 3);
    // Skip grading scores: "PSA 10", "BGS 9.5", "CGC 8", etc.
    if (/\b(psa|bgs|cgc|mnt|ags|tag|ars|gma|sgc)\s*$/i.test(before)) continue;
    // Skip prices and percentages following the number
    if (/^\s*[%€$£¥]/.test(after)) continue;
    // Skip unit suffixes commonly attached to numbers in product titles
    if (/^[gk]\b|^\s*(eur|usd|gbp|jpy)\b/i.test(after)) continue;
    // Skip ordinals: "1st", "2nd", "3rd", "4th"
    if (/^(st|nd|rd|th)\b/i.test(after)) continue;
    // Skip 2-digit numbers preceded by "19"/"20" (year fragments like "20" in "2024")
    if (num.length === 2 && /(19|20)$/.test(before)) continue;
    return num.padStart(3, '0');
  }
  return null;
}

// Derive a vote key from any extracted number form. The padded numerator
// is the shared identity across formats: "020/082" and "020" and "020"-from-
// indicator all collapse to the same key "020". Promo formats (SVP027,
// 098/SV-P) keep their full string since their numerator alone is ambiguous
// across promo families.
function numberVoteKey(num) {
  if (!num) return null;
  const s = String(num).trim();
  // Promo: contains uppercase letters or hyphen-suffix → not normalized
  if (/[A-Z]/.test(s) || /-P$/i.test(s)) return s;
  // Standard slash or bare digit: take the numerator, pad to 3
  const m = s.match(/^(\d{1,3})/);
  return m ? m[1].padStart(3, '0') : s;
}

// Set-context keywords used to disambiguate "same Pokemon, same number,
// different set" cases on the eBay query. The bare query "blastoise 009"
// matches Team Rocket Dark Blastoise, Base Set Blastoise, AND modern
// SV151 Blastoise ex — all return wildly different prices. Appending
// "team rocket" or "vending" to the query filters to the right card.
//
// Whitelist focused on vintage sets where ambiguity is highest. Modern
// sets (SV*, SWSH*, SM*, XY*) use long card numbers that already
// disambiguate via "/" — no need for set context there.
//
// Includes JP-only sets (Vending Series, Rocket Gang) that aren't in the
// Western-focused POKEMON_SETS database — relying on keyword frequency
// across Lens titles instead of a sets lookup.
const SET_CONTEXT_KEYWORDS = [
  // Western vintage (also in POKEMON_SETS, but checked here for the JP titles
  // that mention them, e.g. "Pokemon Japanese Team Rocket Dark Blastoise")
  'team rocket', 'base set', 'jungle', 'fossil',
  'neo genesis', 'neo discovery', 'neo revelation', 'neo destiny',
  'gym heroes', 'gym challenge', 'legendary collection',
  'expedition', 'aquapolis', 'skyridge',
  // JP-only (NOT in POKEMON_SETS — critical for Vending Series etc.)
  'vending', 'rocket gang', 'coro coro', 'corocoro',
  'trozei', 'pcg', 'old back',
];

function detectSetContextKeyword(visualMatches) {
  if (!Array.isArray(visualMatches) || visualMatches.length === 0) return null;
  const counts = {};
  for (const m of visualMatches.slice(0, 15)) {
    const t = (m?.title || '').toLowerCase();
    if (!t) continue;
    for (const kw of SET_CONTEXT_KEYWORDS) {
      if (t.includes(kw)) counts[kw] = (counts[kw] || 0) + 1;
    }
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (!sorted.length || sorted[0][1] < 3) return null; // Need ≥3 votes to inject
  // Prefer the longest matching keyword on tie (e.g. "vending machine" over
  // "vending"). Object.entries doesn't guarantee insertion order across
  // engines, but Node 12+ does — and we don't rely on it for correctness.
  const topVotes = sorted[0][1];
  const winners = sorted.filter(([_, v]) => v === topVotes).map(([k]) => k);
  return winners.sort((a, b) => b.length - a.length)[0];
}

function extractPokemonFromMatches(visualMatches, targetLang = 'EN', options = {}) {
  const { promoMode = false } = options;
  const nameVotes = {};
  const nameWithNumber = []; // [{name, nameEN, number, title, lang}]

  const cardNumRe = /\b([A-Za-z]{0,3}\d{1,4}\s*\/\s*[A-Za-z]{0,3}\d{1,4})\b/;
  // Also match dash-separated format: "033-106-SV8-B" → "033/106"
  const dashNumRe = /^(\d{2,4})-(\d{2,4})-[A-Z]{2,}/;
  // Japanese promo SKU: "098/SV-P", "098/XY-P", "045/BW-P", "001/PCG-P", etc.
  // These don't match cardNumRe (which expects digits on both sides of the slash)
  // and weren't being captured by PROMO_CODE_RE either — the era suffix would
  // get stripped, sending out queries like "Pikachu Promo 098" that match
  // multiple totally different cards on eBay (Detective Pikachu 098/SV-P,
  // Mega Tokyo's Pikachu 098/XY-P, Regice 098/PCG-P — same number, different
  // eras, totally different prices). Captures the full SKU so the query
  // preserves the era suffix.
  const jpPromoRe = /\b(\d{1,3})\s*\/\s*(SV|XY|BW|DP|HGSS|SM|PCG|S|HS)-?P\b/i;
  // Promo codes: uses PROMO_CODE_RE built from pokemon-sets.js at module load

  for (const match of (visualMatches || []).slice(0, 15)) {
    const title = match.title || '';
    // Promo mode: skip foreign-language promos for this scan's target language.
    // Keeps the Chinese/JP `004/SV-P` variant from voting against the EN `SVP027`.
    if (promoMode && isForeignPromoTitle(title, targetLang)) continue;
    const titleLang = detectTitleLang(title);
    // Split title into words and check each against Pokemon names
    // Also split on hyphens — "Méga-Lucario-ex" → ["Méga", "Lucario", "ex"]
    const words = title.replace(/[^a-zA-ZÀ-ÿ\s'-]/g, ' ').split(/[\s-]+/).filter(w => w.length >= 3);

    for (const word of words) {
      const lower = word.toLowerCase();
      if (isPokemonName(lower)) {
        const en = pokemonToEN(lower) || lower;
        nameVotes[en] = (nameVotes[en] || 0) + 1;
        // Track whether any of the existing pattern branches push a number for
        // this title-word combo. If none do, we fall through to the indicator
        // / JP-bare fallback at the end (catches Team Rocket / Base Set style
        // bare "009" numbers that JP retro sets use instead of "9/82").
        const _beforeLen = nameWithNumber.length;

        // Japanese promo SKU pattern (e.g. "098/SV-P", "098/XY-P"). ALWAYS
        // capture the era suffix — not just in promoMode — because the suffix
        // is what distinguishes Mega Tokyo's Pikachu 098/XY-P from Detective
        // Pikachu 098/SV-P and Regice 098/PCG-P (same number, different eras,
        // wildly different prices). Without it the query "Pikachu 098" fuzz-
        // matches all of them (QA: scan 242568b5 priced 432€ off a mixed
        // basket). The regex requires the "-P" promo marker, so it never fires
        // on a normal card, and the vote consensus still arbitrates conflicts.
        {
          const jpPromoMatch = title.match(jpPromoRe);
          if (jpPromoMatch) {
            const jpPromoNum = `${jpPromoMatch[1].padStart(3, '0')}/${jpPromoMatch[2].toUpperCase()}-P`;
            nameWithNumber.push({ name: lower, nameEN: en, number: jpPromoNum, title, lang: titleLang, isPromo: true });
            continue;
          }
        }

        // Also check if this match has a card number
        const numMatch = title.match(cardNumRe);
        if (numMatch && numMatch[0].indexOf('/') > -1) {
          // Verify it's not a date
          const afterIdx = title.indexOf(numMatch[0]) + numMatch[0].length;
          if (title[afterIdx] !== '/') {
            nameWithNumber.push({ name: lower, nameEN: en, number: normalizeCardNumber(numMatch[1]), title, lang: titleLang });
          }
        } else {
          // Try dash-separated format: "033-106-SV8-B" → "033/106"
          const dashMatch = title.match(dashNumRe);
          if (dashMatch) {
            nameWithNumber.push({ name: lower, nameEN: en, number: normalizeCardNumber(`${dashMatch[1]}/${dashMatch[2]}`), title, lang: titleLang });
          } else {
            // Try promo code: SVP044, SVPFR 044, etc.
            const promoMatch = title.match(PROMO_CODE_RE);
            if (promoMatch) {
              // In promo mode: normalize SVP/SWSH/SM/XY/BW/DP family codes so
              // "SVP 027", "SVPFR 027", "SVP027" all vote as one canonical
              // key ("SVP027"). Without this, format variations split the
              // vote across cousin formats and let a generic "Promo NNN"
              // fallback from foreign titles win.
              const promoNum = promoMode
                ? normalizePromoNumber(`${promoMatch[1].toUpperCase()}${promoMatch[2]}`)
                : `${promoMatch[1].toUpperCase()} ${promoMatch[2]}`;
              nameWithNumber.push({ name: lower, nameEN: en, number: promoNum, title, lang: titleLang, isPromo: true });
            } else {
              // Masaki / Vending promo style: title contains "No. 094",
              // "No.94", "Vending 94", or "Masaki Promo 094" — bare digit
              // with promo context. Only fire when title also mentions
              // "masaki" or "vending" to avoid grabbing random digits.
              // Checked BEFORE the generic "Promo NNN" pattern below so that
              // "Masaki Promo 1999" doesn't get misextracted as number 1999.
              const titleLower = title.toLowerCase();
              const isMasakiOrVending = titleLower.includes('masaki') || titleLower.includes('vending');
              let masakiMatched = false;
              if (isMasakiOrVending) {
                const masakiMatch = title.match(/\b(?:no\.?\s*|vending\s+|masaki\s+(?:vending\s+)?(?:promo\s+)?)(\d{1,3})\b/i);
                if (masakiMatch) {
                  // Zero-pad to 3 digits so "94" → "094" matches canonical format.
                  const padded = masakiMatch[1].padStart(3, '0');
                  nameWithNumber.push({ name: lower, nameEN: en, number: padded, title, lang: titleLang, isPromo: true });
                  masakiMatched = true;
                }
              }
              if (!masakiMatched) {
                // Try "Promo" + number pattern: "Evoli 173 Promo" or "Promo 173"
                const promoNumMatch = title.match(/\bpromo\b[^0-9]*(\d{2,4})\b|\b(\d{2,4})\s+promo\b/i);
                if (promoNumMatch) {
                  const pNum = promoNumMatch[1] || promoNumMatch[2];
                  nameWithNumber.push({ name: lower, nameEN: en, number: `Promo ${pNum}`, title, lang: titleLang, isPromo: true });
                }
              }
            }
          }
        }
        // Fallback: nothing pushed from the standard patterns? Try the
        // explicit "#NNN" / "No.NNN" indicators (any language), then bare
        // 3-digit JP-retro numbering (only when title is JP-detected, so
        // Western titles can't accidentally feed bare digits into the vote).
        if (nameWithNumber.length === _beforeLen) {
          const indNum = extractIndicatorNumber(title);
          if (indNum) {
            nameWithNumber.push({ name: lower, nameEN: en, number: indNum, title, lang: titleLang });
          } else if (titleLang === 'JP') {
            const bareNum = extractJpBareNumber(title);
            if (bareNum) {
              nameWithNumber.push({ name: lower, nameEN: en, number: bareNum, title, lang: titleLang });
            }
          }
        }
      }
    }
  }

  // No Pokémon name was voted on — try the Trainer/Supporter card fallback
  // BEFORE returning null. Cards featuring human characters (Misty's Spirit,
  // Cynthia's Power, etc.) never hit the Pokémon-name vote because those
  // names aren't Pokémon. Without this hook, we'd return null here and the
  // route would fall through to `lens-card` which uses the raw Lens product
  // name (often a noisy eBay listing title like "Pokemon Misty Card en
  // vente" → bogus query). Reference scan: 42ed7054.
  //
  // Confidence-gated inside detectTrainerCard: requires a possessive pattern
  // OR ≥2 trainer mentions, so single ambiguous mentions don't fire.
  if (Object.keys(nameVotes).length === 0) {
    const trainer = detectTrainerCard(visualMatches, targetLang);
    if (trainer) {
      console.log('[Lakkot] Trainer fallback (early-return path): "' + trainer.character_en + '" via ' + trainer.via + ' (' + trainer.votes + ' votes) | number: ' + (trainer.card_number || 'unknown'));
      return {
        nameEN: trainer.character_en,
        nameFR: trainer.character_fr,
        number: trainer.card_number,
        isPromo: false,
        votes: trainer.votes,
        totalMatches: 0,
        set: null,
        selectedTitle: null,
        isTrainerCard: true,
      };
    }
    return null;
  }

  // Get the most voted English name
  const sorted = Object.entries(nameVotes).sort((a, b) => b[1] - a[1]);
  const topNameEN = sorted[0][0];
  const topVotes = sorted[0][1];
  console.log(`[Lakkot] Pokemon vote: "${topNameEN}" (${topVotes} votes) | all: ${JSON.stringify(sorted.slice(0, 5))}`);

  // Find the best number for this Pokemon.
  const matchesForTop = nameWithNumber.filter(m => m.nameEN === topNameEN);

  // Pick the card number by FREQUENCY VOTE — the most-cited number wins.
  // Previously this used `find(m => m.lang === targetLang)`, which picked the
  // FIRST language-matched title's number, not the consensus. That let a
  // single stray title outvote the majority: an EN-toggle scan of a Base Set
  // Nidoking (8 French titles → "11/102", 1 English title → "45/108") picked
  // "45/108" because it was the first EN-tagged entry. Card numbers are
  // language-independent for Western cards (11/102 is 11/102 in EN/FR/DE), so
  // frequency is the right signal; language is only a tiebreaker for the
  // selectedTitle / isPromo metadata.
  // Vote by padded-numerator key so different formats of the same number
  // collapse: "020/082" (Western slash) + bare "020" + "#020" all count
  // toward "020". This lets JP retro bare numbers ("009", "No.009", "#009")
  // beat a single Western slash variant ("020/082") that Lens occasionally
  // surfaces from a cousin set with the same Pokemon.
  const numberCounts = {};
  for (const m of matchesForTop) {
    if (!m.number) continue;
    const k = numberVoteKey(m.number);
    if (k) numberCounts[k] = (numberCounts[k] || 0) + 1;
  }
  const topKey = Object.entries(numberCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  // Among entries with the winning key, prefer the slash form for the eBay
  // query (more specific, e.g. "020/082" disambiguates across sets). Fall
  // back to the bare form (JP retro 009-style) when no slash entry exists.
  //
  // If MULTIPLE slash forms share the same padded numerator (same key), pick
  // the most frequent one — a single rogue listing with a typo/misprinted
  // denominator ("240/080" for a real 240/193 card) must not outvote 4
  // matches that agree on the correct denominator. Reference: scan 704a3170
  // where match #1 had a mistyped 240/080 and won over 4 correct 240/193
  // matches simply because it appeared first in the array.
  const winners = topKey ? matchesForTop.filter(m => m.number && numberVoteKey(m.number) === topKey) : matchesForTop;
  const slashCounts = {};
  for (const w of winners) {
    if (w.number && w.number.includes('/')) {
      slashCounts[w.number] = (slashCounts[w.number] || 0) + 1;
    }
  }
  const topSlashEntry = Object.entries(slashCounts).sort((a, b) => b[1] - a[1])[0];
  const topSlashForm = topSlashEntry ? topSlashEntry[0] : null;
  const topNumber = topSlashForm || (winners[0]?.number || null);
  let bestMatch = null;
  if (targetLang === 'JP') {
    bestMatch =
      winners.find(m => m.lang === 'JP' && !m.isPromo) ||
      winners.find(m => m.lang === 'JP') ||
      winners.find(m => !m.isPromo) ||
      winners[0] || null;
  } else {
    bestMatch =
      winners.find(m => m.lang === targetLang) ||
      winners.find(m => m.lang === null) ||
      winners[0] || null;
  }
  const bestNumber = topNumber || (bestMatch ? bestMatch.number : null);
  const selectedTitle = bestMatch ? bestMatch.title : null;

  if (matchesForTop.length > 0) {
    console.log(`[Lakkot] Number candidates for "${topNameEN}":`);
    matchesForTop.forEach(m => console.log(`  [${m.lang || '?'}] ${m.number} ← ${m.title.slice(0, 60)}`));
    console.log(`  → Selected [${bestMatch?.lang || '?'}]: ${bestNumber}`);
  }

  // Get FR name
  const topNameFR = pokemonToFR(topNameEN) || topNameEN;

  // Vote on set name
  const setVotes = {};
  for (const match of (visualMatches || []).slice(0, 15)) {
    const setInfo = findSetInText(match.title || '');
    if (setInfo) {
      const key = setInfo.name;
      setVotes[key] = (setVotes[key] || { ...setInfo, count: 0 });
      setVotes[key].count++;
    }
  }
  const topSet = Object.values(setVotes).sort((a, b) => b.count - a.count)[0] || null;
  if (topSet) console.log(`[Lakkot] Set vote: "${topSet.name}" (${topSet.series}) — ${topSet.count} votes`);

  // ─── Trainer / Supporter card fallback ───
  // Pokémon TCG also has Supporter / Trainer cards featuring human characters
  // (Gym Leaders, Champions, Team admins, Professors, etc.) — Misty's Spirit,
  // Erika's Welcome, Cynthia's Power, and so on. These aren't Pokémon, so the
  // name vote above ignores them, and we'd fall back to a noisy generic query
  // (e.g. "mewtwo pokemon card" when the actual card is a Trainer that just
  // happens to mention Mewtwo in adjacent Lens results).
  //
  // We only fire this fallback when the Pokémon vote returned nothing solid,
  // so it's purely additive — scans that already work continue to work.
  // Reference scan: b45794c9 (Misty's Spirit SR 108/081 Abyss Eye M5).
  if (!topNameEN && !bestNumber) {
    const trainer = detectTrainerCard(visualMatches, targetLang);
    if (trainer) {
      console.log('[Lakkot] Trainer fallback: detected character "' + trainer.character_en + '" (' + trainer.via + ', ' + trainer.votes + ' votes) | number: ' + (trainer.card_number || 'unknown'));
      return {
        nameEN: trainer.character_en,
        nameFR: trainer.character_fr,
        number: trainer.card_number,
        isPromo: false,
        votes: trainer.votes,
        totalMatches: 0,
        set: topSet ? { name: topSet.name, series: topSet.series, code: topSet.code } : null,
        selectedTitle,
        isTrainerCard: true,   // surfaced so downstream can know
      };
    }
  }

  return {
    nameEN: topNameEN,
    nameFR: topNameFR,
    number: bestNumber,
    isPromo: bestMatch?.isPromo ?? false,
    votes: topVotes,
    totalMatches: Object.keys(nameVotes).length,
    set: topSet ? { name: topSet.name, series: topSet.series, code: topSet.code } : null,
    selectedTitle,
  };
}

// ─── Pokemon Price Tracker — TEST ONLY ───────────────────────────────────────
// Compare their English/Japanese prices with ours before deciding anything.
// Not used by /scan: nothing from this source is shown to users.
// On only when PPT_TEST_ENABLED=true and PPT_API_KEY is set in Render; capped
// per day so an open URL cannot burn the plan's credits.
const pptTestCounter = { day: '', n: 0 };
app.get('/debug/ppt', async (req, res) => {
  const { isPptConfigured, pptSearch } = require('./price-ppt');
  if (process.env.PPT_TEST_ENABLED !== 'true') return res.status(404).json({ error: 'disabled' });
  if (!isPptConfigured()) return res.status(503).json({ error: 'PPT_API_KEY missing' });
  const q = (req.query.q || '').toString().trim().slice(0, 120);
  if (!q) return res.status(400).json({ error: 'q required, e.g. q=pikachu 173/165' });
  const today = new Date().toISOString().slice(0, 10);
  if (pptTestCounter.day !== today) { pptTestCounter.day = today; pptTestCounter.n = 0; }
  if (++pptTestCounter.n > 300) return res.status(429).json({ error: 'daily test cap reached' });
  try {
    const graded = req.query.graded === '1';
    const r = await pptSearch({ query: q, language: (req.query.lang || 'EN').toString(), includeEbay: graded });
    if (graded) {
      const e = r.ebay || {};
      const k = (req.query.grade || 'psa10').toString();
      // compact view for adapting the parser: keys + the tail of one grade's history
      const h = e.priceHistory ? e.priceHistory[k] : null;
      r.ebay = JSON.stringify({ keys: Object.keys(e), historyType: Array.isArray(h) ? 'array' : typeof h,
        historyKeys: h && !Array.isArray(h) ? Object.keys(h).slice(-6) : null,
        historyTail: Array.isArray(h) ? h.slice(-4) : (h ? Object.entries(h).slice(-4) : null),
        grade: e.salesByGrade ? e.salesByGrade[k] : null, velocity: e.salesVelocity ?? null }).slice(0, 5000);
    }
    return res.json({ ok: true, ...r });
  } catch (e) {
    return res.status(502).json({ ok: false, error: e.message, status: e.status || null, detail: e.body || null });
  }
});

// Debug endpoint — trace the full TCGPlayer lookup for a given card.
// Usage: GET /debug/tcg-lookup?name=Gengar&number=284&set=me2pt5
// Returns exactly what pokemontcg.io and TCGdex returned + final decision.
// Zero auth required (read-only, doesn't touch scan_logs). Safe to leave in
// prod — pure diagnostic.
app.get('/debug/tcg-lookup', async (req, res) => {
  const { name, number, set } = req.query;
  if (!name || !number) return res.status(400).json({ error: 'name and number required' });
  const debug = { input: { name, number, set: set || null } };
  const card = { card_name: name, card_number: number, set_name: set || '', condition: 'Near Mint' };

  // Step 1 — pokemontcg.io direct (mimics the primary path)
  try {
    const rawNum = number.split('/')[0].trim();
    const numberPart = rawNum.replace(/\D/g, '').replace(/^0+(\d)/, '$1');
    const q = set
      ? `name:"${name}" number:"${numberPart}" set.id:"${set}"`
      : `name:"${name}" number:"${numberPart}"`;
    debug.pokemontcg_query = q;
    const r = await fetch(`https://api.pokemontcg.io/v2/cards?q=${encodeURIComponent(q)}&select=id,name,number,set,tcgplayer&pageSize=5`);
    const data = await r.json();
    debug.pokemontcg_results = (data.data || []).map(c => ({
      id: c.id, name: c.name, number: c.number,
      has_prices: !!(c.tcgplayer?.prices),
      price_sample: c.tcgplayer?.prices ? Object.entries(c.tcgplayer.prices).map(([k, v]) => ({ variant: k, market: v?.market })) : null,
    }));
  } catch (e) { debug.pokemontcg_error = e.message; }

  // Step 2 — Full fetchPokemonTCG (with TCGdex fallback)
  try {
    const result = await fetchPokemonTCG(card);
    debug.final = result;
  } catch (e) { debug.final_error = e.message; }

  // Step 3 — Direct TCGdex probe for comparison
  try {
    const searchName = encodeURIComponent(name.split(/\s+/)[0]);
    const searchRes = await fetch(`https://api.tcgdex.net/v2/en/cards?name=${searchName}`);
    const arr = await searchRes.json();
    const padded = String(number.split('/')[0]).padStart(3, '0');
    const match = arr.find(c => c.localId === padded) || arr[0];
    if (match) {
      const detailRes = await fetch(`https://api.tcgdex.net/v2/en/cards/${match.id}`);
      const detail = await detailRes.json();
      debug.tcgdex_direct = {
        id: match.id, name: match.name, localId: match.localId,
        pricing_tcgplayer: detail?.pricing?.tcgplayer || null,
      };
    } else {
      debug.tcgdex_direct = { result_count: arr.length, no_match: true };
    }
  } catch (e) { debug.tcgdex_direct_error = e.message; }

  res.json(debug);
});

// ─── TCGPlayer price lookup (EN cards only) ──────────────────────────────────
async function fetchPokemonTCG(card) {
  const NULL_PRICES = { market_price_usd: null };
  const rawName = (card.card_name || '').replace(/"/g, '').trim();
  const rawNum = card.card_number ? card.card_number.split('/')[0].trim() : '';

  // Parse the number. Promo cards arrive in three shapes:
  //   "SWSH039"        — letters+digits, no separator
  //   "SWSH 039"       — letters+space+digits (from the vote system's promoNum)
  //   "Promo 173"      — generic promo, no recognized prefix
  //   "Promo 044"      — same
  // Regular cards arrive as "069" or "069/195" or similar.
  let numberPart = null;
  let inferredPromoSet = null;
  if (rawNum) {
    // Compact letter+digit form (e.g. "SWSH039") — already valid pokemontcg.io format
    if (/^[a-zA-Z]+\d+$/.test(rawNum)) {
      numberPart = rawNum;
    } else {
      // letters + space + digits → join them so it matches the API's format
      const promoMatch = rawNum.match(/^([A-Za-z]+)\s+(\d+)$/);
      if (promoMatch) {
        numberPart = (promoMatch[1] + promoMatch[2]).toUpperCase();
      } else {
        // Plain digits (regular set): strip non-digits and leading zeros
        const digitsOnly = rawNum.replace(/\D/g, '').replace(/^0+(\d)/, '$1');
        numberPart = digitsOnly || null;
      }
    }
  }

  // Promo-set inference: when we have a letter prefix on the number and the
  // caller didn't pass a set, map the prefix to the matching Black Star Promo
  // set id on pokemontcg.io. Prevents falling back to a wrong card with the
  // same numeric suffix in an unrelated set.
  if (numberPart && /^[A-Z]+\d+$/.test(numberPart)) {
    const prefix = numberPart.match(/^[A-Z]+/)[0];
    const promoSetMap = {
      SWSH: 'swshp',
      SVP: 'svp',
      SVPSV: 'svp',
      BW: 'bwp',
      XY: 'xyp',
      SM: 'smp',
      DP: 'dpp',
      HGSS: 'hsp',
      NP: 'np',
    };
    if (promoSetMap[prefix]) inferredPromoSet = promoSetMap[prefix];
  }

  const setId = ((card.set_name || '').toLowerCase().trim()) || inferredPromoSet || '';
  const queries = [];
  if (numberPart && setId) queries.push(`name:"${rawName}" number:"${numberPart}" set.id:"${setId}"`);
  // Only fall back to number-without-set if we have no set info at all
  if (numberPart && !setId) queries.push(`name:"${rawName}" number:"${numberPart}"`);
  // No loose fallbacks — returns wrong cards too often

  for (const q of queries) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(
        `https://api.pokemontcg.io/v2/cards?q=${encodeURIComponent(q)}&select=id,name,number,set,tcgplayer&pageSize=5`,
        { headers: { 'Accept': 'application/json' }, signal: ctrl.signal }
      );
      clearTimeout(timer);
      if (!res.ok) continue;
      const data = await res.json();
      for (const c of (data.data ?? [])) {
        const prices = c.tcgplayer?.prices;
        if (!prices) continue;
        const marketPrice = Object.values(prices).find(p => p?.market != null)?.market;
        if (marketPrice) {
          console.log('[Lakkot] TCG match:', c.name, '|', c.set?.name, '→ $' + marketPrice);
          return { market_price_usd: Math.round(marketPrice * 100) / 100, tcg_url: c.tcgplayer?.url ?? null };
        }
      }
    } catch (e) { continue; }
  }

  // pokemontcg.io didn't have TCGPlayer prices (common on very recent
  // releases and low-volume rares — the API stores the card metadata
  // but not the price object). Fall back to TCGdex which mirrors both
  // TCGPlayer and Cardmarket. Reference: scan 1d363476, Mega Gengar ex
  // Ascended Heroes 284/217 → pokemontcg has no prices, TCGdex has
  // marketPrice $1277.
  try {
    const searchName = encodeURIComponent((card.card_name || '').split(/\s+/)[0] || '');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const searchRes = await fetch(
      `https://api.tcgdex.net/v2/en/cards?name=${searchName}`,
      { signal: ctrl.signal }
    );
    clearTimeout(timer);
    if (searchRes.ok) {
      const arr = await searchRes.json();
      if (Array.isArray(arr) && arr.length > 0) {
        const paddedNum = numberPart ? String(numberPart).padStart(3, '0') : null;
        const match = (paddedNum && arr.find(c => c.localId === paddedNum || c.localId === numberPart))
                    || arr[0];
        const ctrl2 = new AbortController();
        const timer2 = setTimeout(() => ctrl2.abort(), 5000);
        const cardRes = await fetch(`https://api.tcgdex.net/v2/en/cards/${match.id}`, { signal: ctrl2.signal });
        clearTimeout(timer2);
        if (cardRes.ok) {
          const cardData = await cardRes.json();
          const tcgp = cardData?.pricing?.tcgplayer;
          if (tcgp) {
            // Pick market price from any available variant (normal/holofoil/reverseHolofoil).
            // TCGdex returns per-variant objects with { marketPrice, lowPrice, ... }.
            const variantKeys = ['normal', 'holofoil', 'reverseHolofoil', '1stEditionNormal', '1stEditionHolofoil'];
            for (const k of variantKeys) {
              const v = tcgp[k];
              if (v && typeof v.marketPrice === 'number' && v.marketPrice > 0) {
                console.log('[Lakkot] TCG match via TCGdex:', match.name, '→ $' + v.marketPrice);
                return {
                  market_price_usd: Math.round(v.marketPrice * 100) / 100,
                  tcg_url: `https://www.tcgplayer.com/search/pokemon/product?q=${encodeURIComponent(match.name + ' ' + match.localId)}`,
                };
              }
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn('[Lakkot] TCGdex fallback failed:', e.message);
  }

  return NULL_PRICES;
}

// ─── DOM title cleaner ────────────────────────────────────────────────────────
function buildEbayQuery(domTitle) {
  return domTitle
    .replace(/^\s*\d{1,4}\s*[-–—]\s*/, '')   // strip seller lot number prefix (e.g. "051 - ")
    .replace(/^\s*\d+\s*\[\s*/, '')
    .replace(/\s*#\d+\s*$/, '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")   // smart quotes → normal apostrophe
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')   // smart double quotes → normal
    .replace(/[^\u0000-\u024F']/g, '')
    .replace(/[()]/g, '')          // strip parentheses (eBay treats them as grouping operators)
    // Strip seller jargon and non-card descriptors
    .replace(/\b(swirl|swirled|no swirl)\b/gi, '')
    .replace(/\b(exclu|exclusif|exclusive|exclusivit[ée])\b/gi, '')
    .replace(/\b(jpn|jap|japanese|anglaise|fran[çc]aise?|monde?|world)\b/gi, '')
    .replace(/\b(neuf|mint|played|damaged|exc|tbe|tb|be)\b/gi, '')
    .replace(/\b(1[eè]re?\s*[ée]d(ition)?|1st\s*ed(ition)?|first\s*edition)\b/gi, '1st edition')
    .replace(/\b(pas d.annulation|pdd|vu en live|vue en live)\b/gi, '')
    .replace(/\b(us|eu|fr|en)\b/gi, '')
    .replace(/&/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ─── Parse Whatnot-style "(SETCODE NUMBER)" titles ────────────────────────────
// e.g. "Charizard (CLL 003)" → { cardName: "Charizard", setCode: "CLL", cardNum: "003" }
function parseWhatnotTitle(ebayQuery) {
  const m = ebayQuery.match(/^(.+?)\s+([A-Za-z]{2,5})\s+(\d{2,4}(?:\/\d{2,4})?)\s*$/);
  if (!m) return null;
  // The middle token must look like a set abbreviation (all uppercase after trim)
  const setCode = m[2];
  if (!/^[A-Z]{2,5}$/.test(setCode)) return null;
  return { cardName: m[1].trim(), setCode, cardNum: m[3] };
}

// ─── Query builder ────────────────────────────────────────────────────────────
function buildSearchQuery(card) {
  const name = card.card_name || '';
  const number = (card.card_number || '').replace('/', ' ').trim();
  const setMatch = (card.set_name || '').match(/\b(\d{3}|base set|jungle|fossil|rocket|neo|ex|gx|vmax|vstar)\b/i);
  const setShort = setMatch ? setMatch[1] : '';
  const condMap = { 'Near Mint': 'NM', 'Lightly Played': 'LP', 'Moderately Played': 'MP', 'Heavily Played': 'HP', 'Damaged': 'HP' };
  return [name, number, setShort, condMap[card.condition] || 'NM'].filter(Boolean).join(' ').trim();
}

function buildBrowseQueries(card) {
  const queries = [];

  if (card.ebay_search) queries.push(card.ebay_search);

  const name     = card.card_name || '';
  const number   = card.card_number || '';
  const setWords = (card.set_name || '').split(/\s+/).filter(w => !/^(scarlet|violet|sword|shield|sun|moon|x|y|&)$/i.test(w));
  const setShort = setWords.slice(-2).join(' ').trim();

  if (name && number && setShort) queries.push(`${name} ${number} ${setShort} pokemon card`);
  if (name && setShort)           queries.push(`${name} ${setShort} pokemon card`);
  if (name && number)             queries.push(`${name} ${number} pokemon card`);
  if (name)                       queries.push(`${name} pokemon card`);

  return [...new Set(queries.map(q => q.trim()).filter(Boolean))];
}

// ─── eBay OAuth token ─────────────────────────────────────────────────────────
async function getEbayOAuthToken() {
  if (ebayOAuthToken && Date.now() < ebayTokenExpiry) return ebayOAuthToken;
  const clientId = process.env.EBAY_APP_ID;
  const certId   = process.env.EBAY_CERT_ID;
  console.log('[Yamo] Fetching eBay OAuth token...');
  const creds = Buffer.from(`${clientId}:${certId}`).toString('base64');
  const res = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${creds}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope',
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`OAuth ${res.status}: ${t.slice(0, 200)}`); }
  const d = await res.json();
  ebayOAuthToken  = d.access_token;
  ebayTokenExpiry = Date.now() + (d.expires_in - 60) * 1000;
  console.log('[Yamo] eBay OAuth token OK, expires in', d.expires_in, 's');
  return ebayOAuthToken;
}

// ─── eBay Finding API (legacy, rate limit 5000/day) ──────────────────────────
async function fetchEbayFinding(card, language = 'WORLD', dateRange = 30) {
  const ebayAppId = process.env.EBAY_APP_ID;
  const now = Date.now();
  const waitTime = FINDING_MIN_INTERVAL - (now - lastFindingCallTime);
  if (waitTime > 0) {
    console.log(`[Lakkot] Finding API: waiting ${waitTime}ms for cooldown...`);
    await new Promise(resolve => setTimeout(resolve, waitTime));
  }
  lastFindingCallTime = Date.now();

  const baseQuery = card.ebay_search || buildSearchQuery(card);
  const query = applyLanguageToQuery(baseQuery, language);
  console.log('[Yamo] eBay Finding query:', query, '| language:', language);

  const GLOBAL_IDS = getMarketsForLanguage(language).map(m => m.replace('_', '-'));
  let allItems = [];
  for (const globalId of GLOBAL_IDS) {
    const qs = [
      `GLOBAL-ID=${globalId}`,
      'OPERATION-NAME=findCompletedItems',
      'SERVICE-VERSION=1.0.0',
      `SECURITY-APPNAME=${encodeURIComponent(ebayAppId)}`,
      'RESPONSE-DATA-FORMAT=JSON',
      `keywords=${encodeURIComponent(query)}`,
      'paginationInput.entriesPerPage=20',
      'sortOrder=EndTimeSoonest',
    ].join('&');
    try {
      const res = await fetch(`https://svcs.ebay.com/services/search/FindingService/v1?${qs}`);
      if (!res.ok) {
        const b = await res.text().catch(() => '');
        console.warn(`[Yamo] Finding ${globalId} HTTP ${res.status}: ${b.slice(0, 100)}`);
        continue;
      }
      const data = await res.json();
      const root = data?.findCompletedItemsResponse?.[0];
      const ack  = root?.ack?.[0];
      if (ack === 'Failure' || ack === 'PartialFailure') {
        const err    = root?.errorMessage?.[0]?.error?.[0];
        const errId  = err?.errorId?.[0] ?? '';
        const errMsg = err?.message?.[0] ?? 'unknown';
        if (errId === '10001') { lastFindingCallTime = Date.now() + 60_000; }
        console.warn(`[Yamo] Finding ${globalId} API error ${errId}: ${errMsg}`);
        continue;
      }
      const items = root?.searchResult?.[0]?.item ?? [];
      console.log(`[Yamo] Finding ${globalId}: ${items.length} results`);
      allItems = allItems.concat(items);
    } catch (e) {
      console.warn(`[Yamo] Finding ${globalId} exception: ${e.message}`);
    }
  }

  if (allItems.length === 0) throw new Error('Finding: 0 results across all markets');

  const sold = allItems
    .filter(i => i?.sellingStatus?.[0]?.sellingState?.[0] === 'EndedWithSales')
    .sort((a, b) => {
      const tA = new Date(a?.listingInfo?.[0]?.endTime?.[0] ?? 0).getTime();
      const tB = new Date(b?.listingInfo?.[0]?.endTime?.[0] ?? 0).getTime();
      return tB - tA;
    });

  if (sold.length === 0) throw new Error('Finding: 0 sold results');

  // When card._gradeFilter is set (e.g. {company:'PSA', grade:'10'}), we INVERT
  // the graded filter — keep ONLY listings whose title matches the target grade.
  // Otherwise, existing behavior: reject all graded listings as noise.
  const titleFilter = makeGradedTitleFilter(card._gradeFilter);
  const isOpScan = card._tcgCategory === 'OnePiece';
  // Pokemon promo with an era suffix (098/SV-P, 098/XY-P, etc.) is uniquely
  // disambiguating — different eras = different cards entirely. Apply the
  // same title-must-contain-SKU filter we use for OP so eBay's loose keyword
  // match doesn't surface "098/XY-P Mega Tokyo Pikachu" or "098/PCG Regice"
  // when the user actually scanned "098/SV-P Detective Pikachu".
  const isJpPromoScan = !isOpScan && /\b\d{1,3}\/[A-Z]{1,4}-?P\b/i.test(card.card_number || '');
  // For ALL graded scans (any company, any tier), enforce that the listing
  // title actually mentions the card we asked about. Otherwise eBay's loose
  // keyword match surfaces random same-grade cards (Zapdos CGC 8.5 for an
  // Eevee TG11/TG30 query) and the grade-only title filter happily keeps
  // them — producing a fake "DEAL" verdict from unrelated prices. Scoped
  // to non-OP / non-JP-promo because those already have stricter checks.
  // Reference scan: 557223c4 (Eevee TG11/TG30 CGC 8.5 returning 10 random
  // CGC 8.5 Japanese listings, none containing eevee or tg11/tg30).
  const isGradedScan = !!card._gradeFilter && !isOpScan && !isJpPromoScan;
  let gradedOut = 0, lotOut = 0, boostersOut = 0, figuresOut = 0, multichoiceOut = 0, specialOut = 0, opCrossGameOut = 0, opSealedOut = 0, opNoKeywordOut = 0, opNoNumberOut = 0, jpPromoNoSkuOut = 0, gradedNoIdentityOut = 0;
  const clean = sold.filter(i => {
    const t = i?.title?.[0] ?? '';
    if (!titleFilter(t)) { gradedOut++;     return false; }
    if (isLot(t))          { lotOut++;        return false; }
    if (isBooster(t))      { boostersOut++;   return false; }
    if (isFigurine(t))     { figuresOut++;    return false; }
    if (isMultiChoice(t))  { multichoiceOut++;return false; }
    if (isSpecialEdition(t)){ specialOut++;   return false; }
    // One Piece-specific filters (only when category=OnePiece). Reject:
    //  - cross-game collisions (Gundam/Digimon ST01-001 etc.)
    //  - sealed products (deck sets, Premium Card Collection)
    //  - titles that don't even contain the queried card number (eBay's loose
    //    relevance often surfaces completely different OP cards — Boa Hancock
    //    OP14-041 returned for an OP06-118 query, etc.)
    //  - titles missing 'one piece' keyword (positive signal)
    if (isOpScan && isOnePieceCrossGame(t))                  { opCrossGameOut++; return false; }
    if (isOpScan && isOnePieceSealedProduct(t))              { opSealedOut++;    return false; }
    if (isOpScan && !titleContainsCardNumber(t, card.card_number)) { opNoNumberOut++;  return false; }
    if (isOpScan && !hasOnePieceKeyword(t))                  { opNoKeywordOut++; return false; }
    // Pokemon JP promo: require the full SKU (e.g. "098/SV-P") in the title
    if (isJpPromoScan && !titleContainsCardNumber(t, card.card_number)) { jpPromoNoSkuOut++; return false; }
    // Graded scans: require the card number in the title. Drop bogus
    // same-grade-different-card listings that pass the grade filter alone.
    if (isGradedScan && card.card_number && !titleContainsCardNumber(t, card.card_number)) { gradedNoIdentityOut++; return false; }
    return true;
  });
  console.log(`[Yamo] Finding sold: ${sold.length} | filtered_by_grade=${gradedOut} | lots=${lotOut} | boosters=${boostersOut} | figurines=${figuresOut} | multichoice=${multichoiceOut} | special=${specialOut}${isOpScan ? ` | op_crossgame=${opCrossGameOut} | op_sealed=${opSealedOut} | op_no_number=${opNoNumberOut} | op_no_kw=${opNoKeywordOut}` : ''}${isGradedScan ? ` | graded_no_identity=${gradedNoIdentityOut}` : ''} | clean=${clean.length}${card._gradeFilter ? ' | gradeFilter=' + (card._gradeFilter.company || card._gradeFilter.mode) + ' ' + card._gradeFilter.grade : ''}`);

  if (clean.length === 0) throw new Error('Finding: 0 results after graded/lot filter');

  let identity = filterByCardIdentity(query, clean, i => i?.title?.[0] ?? '', language);

  // Language filters for Finding API
  if (language === 'JP') {
    const jpKw = ['japan', 'japanese', 'jap', 'jp', 'japonais', 'japonaise'];
    identity = identity.filter(i => jpKw.some(kw => (i?.title?.[0] ?? '').toLowerCase().includes(kw)));
  }
  if (language === 'FR') {
    const exKw = ['japan', 'japanese', 'jap', 'japonais', 'japonaise', 'english version'];
    identity = identity.filter(i => !exKw.some(kw => (i?.title?.[0] ?? '').toLowerCase().includes(kw)));
  }

  // Date range filter
  if (dateRange && dateRange < 90) {
    const cutoff = Date.now() - dateRange * 24 * 60 * 60 * 1000;
    const beforeDate = identity.length;
    identity = identity.filter(i => {
      const d = i?.listingInfo?.[0]?.endTime?.[0];
      return d ? new Date(d).getTime() >= cutoff : false;
    });
    console.log(`[Lakkot] Date filter (${dateRange}d): ${beforeDate} → ${identity.length} listings`);
  }

  if (identity.length === 0) throw new Error('Finding: 0 results after card identity filter');

  const rawPrices = identity
    .map(i => {
      const currency = i?.sellingStatus?.[0]?.currentPrice?.[0]?.['@currencyId'] ?? 'EUR';
      const value    = parseFloat(i?.sellingStatus?.[0]?.currentPrice?.[0]?.__value__);
      return isNaN(value) || value <= 0 ? null : toEur(value, currency);
    })
    .filter(v => v != null);

  if (rawPrices.length === 0) throw new Error('Finding: 0 valid prices after currency conversion');

  const cleanPrices = removeOutliers(rawPrices);
  const avg = cleanPrices.reduce((s, v) => s + v, 0) / cleanPrices.length;
  console.log('[Yamo] Finding (ungraded)', cleanPrices.length, 'sales:', cleanPrices.map(p => '€' + p.toFixed(2)).join(', '), '→ avg €' + avg.toFixed(2));

  const listings = identity.slice(0, 10).map(i => {
    const cur  = i?.sellingStatus?.[0]?.currentPrice?.[0]?.['@currencyId'] ?? 'EUR';
    const val  = parseFloat(i?.sellingStatus?.[0]?.currentPrice?.[0]?.__value__);
    const priceEur = isNaN(val) || val <= 0 ? null : toEur(val, cur);
    const lType = i?.listingInfo?.[0]?.listingType?.[0] ?? '';
    const isAuc = lType === 'Auction' || lType === 'AuctionWithBIN';
    return {
      title:    i?.title?.[0] ?? '',
      price:    priceEur != null ? Math.round(priceEur * 100) / 100 : null,
      soldDate: i?.listingInfo?.[0]?.endTime?.[0] ?? null,
      imageUrl: (i?.galleryURL?.[0] ?? '').replace('http://', 'https://') || null,
      itemUrl:  i?.viewItemURL?.[0] ?? null,
      country:  i?.country?.[0] ?? null,
      listingType: isAuc ? 'Auction' : 'Fixed Price',
      bidCount: isAuc ? (parseInt(i?.sellingStatus?.[0]?.bidCount?.[0]) || null) : null,
    };
  }).filter(l => l.price != null);

  // NOTE: values below are EUR despite the *_usd suffix. The name is legacy
  // (pre-toEur SerpAPI epoch) and kept verbatim for extension compatibility.
  // See TODO in the SerpApi return path.
  return {
    market_price_usd: Math.round(avg * 100) / 100,
    price_low_usd:    Math.round(Math.min(...cleanPrices) * 100) / 100,
    price_high_usd:   Math.round(Math.max(...cleanPrices) * 100) / 100,
    ebay_sales_count: cleanPrices.length,
    gradedOut,
    price_source:     'ebay',
    ebay_url:         `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(query)}&LH_Sold=1&LH_Complete=1`,
    listings,
  };
}

// ─── eBay Browse API (OAuth, active listings) ─────────────────────────────────
const BROWSE_SITE_MAP = { EBAY_FR: 'www.ebay.fr', EBAY_US: 'www.ebay.com', EBAY_DE: 'www.ebay.de', EBAY_GB: 'www.ebay.co.uk' };

async function fetchEbayBrowse(card, token, language = 'WORLD', dateRange = 30) {
  const baseQueries = buildBrowseQueries(card);
  const queries = baseQueries.map(q => applyLanguageToQuery(q, language));

  if (language === 'JP' && queries.length > 0) {
    const primary = queries[0].split(/\s+/);
    if (primary.length > 2) queries.push(primary.slice(1).join(' '));
    if (primary.length > 3) queries.push(primary.slice(2).join(' '));
  }

  const MARKETS = getMarketsForLanguage(language).map(id => ({ id, site: BROWSE_SITE_MAP[id] ?? 'www.ebay.com' }));

  // Process ONE query variant against all markets → result object, or null if
  // it yields nothing usable. Extracted from the old sequential loop so the
  // broad fallback variants can run in PARALLEL (see orchestration below)
  // instead of one-after-another — that sequential chain was the ~9s tail on
  // new/hard cards. Which query "wins" is unchanged (priority order preserved).
  const processQuery = async (query) => {
    const settled = await Promise.allSettled(
      MARKETS.map(async (market) => {
        const dateFilter = dateRange && dateRange < 90
          ? `,itemEndDate:[${new Date(Date.now() - dateRange * 86400000).toISOString()}..]`
          : '';
        if (dateFilter) console.log(`[Lakkot] Browse date filter: last ${dateRange} days`);
        const url = `https://api.ebay.com/buy/browse/v1/item_summary/search?q=${encodeURIComponent(query)}&filter=soldItems:true${dateFilter}&sort=endDateDesc&limit=60&fieldgroups=EXTENDED`;
        console.log(`[Pikanalyst] Browse API URL [${market.id}]:`, url);
        const res = await fetch(url, {
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-EBAY-C-MARKETPLACE-ID': market.id,
            'Content-Type': 'application/json',
          },
        });
        if (!res.ok) { const t = await res.text(); throw new Error(`Browse ${market.id} ${res.status}: ${t.slice(0, 100)}`); }
        const data = await res.json();
        console.log(`[Pikanalyst] Browse raw [${market.id}]: total=${data.total ?? '?'} returned=${data.itemSummaries?.length ?? 0}`);
        // Debug: log first item's date fields
        if (data.itemSummaries?.[0]) {
          const first = data.itemSummaries[0];
          console.log(`[Pikanalyst] Browse first item keys: ${Object.keys(first).join(', ')}`);
          console.log(`[Pikanalyst] Browse first item dates: lastSoldDate=${first.lastSoldDate ?? 'MISSING'} itemEndDate=${first.itemEndDate ?? 'MISSING'} itemCreationDate=${first.itemCreationDate ?? 'MISSING'}`);
        }
        return { market, items: data.itemSummaries ?? [] };
      })
    );

    const seen = new Set();
    const combined = [];
    const counts = {};
    for (const result of settled) {
      if (result.status !== 'fulfilled') {
        console.warn('[Pikanalyst] Browse market failed:', result.reason?.message ?? String(result.reason));
        continue;
      }
      const { market, items } = result.value;
      counts[market.id] = items.length;
      for (const item of items) {
        if (!seen.has(item.itemId)) {
          seen.add(item.itemId);
          combined.push({ ...item, _market: market.id, _site: market.site });
        }
      }
    }

    const frCount = counts['EBAY_FR'] ?? 0;
    const usCount = counts['EBAY_US'] ?? 0;
    const deCount = counts['EBAY_DE'] ?? 0;

    // See Finding-API equivalent for the grading-filter inversion logic.
    const titleFilter = makeGradedTitleFilter(card._gradeFilter);
    const isOpScan = card._tcgCategory === 'OnePiece';
    // Same JP-promo SKU filter logic as the Finding-API path above.
    const isJpPromoScan = !isOpScan && /\b\d{1,3}\/[A-Z]{1,4}-?P\b/i.test(card.card_number || '');
    // Graded scans: enforce card identity in the title (number must appear).
    // Same fix as Finding-API path — see scan 557223c4 (Eevee TG11/TG30 CGC
    // 8.5 was returning 10 random CGC 8.5 Japanese cards because grade alone
    // is too weak a match). Scoped to non-OP / non-JP-promo because those
    // paths already enforce their own number checks.
    const isGradedScan = !!card._gradeFilter && !isOpScan && !isJpPromoScan;
    // Tag-team filtering context: only reject tag-team listings when the
    // user is NOT scanning a tag-team card themselves.
    const userScansTagTeam = userIsScanningTagTeam(card);
    let gradedOut = 0, lotOut = 0, boostersOut = 0, figuresOut = 0, multichoiceOut = 0, specialOut = 0, accessoryOut = 0, tagTeamOut = 0, opCrossGameOut = 0, opSealedOut = 0, opNoKeywordOut = 0, opNoNumberOut = 0, jpPromoNoSkuOut = 0, gradedNoIdentityOut = 0;
    const cleanItems = combined.filter(i => {
      const t = i.title ?? '';
      if (!titleFilter(t))    { gradedOut++;     return false; }
      if (isLot(t))           { lotOut++;        return false; }
      if (isBooster(t))       { boostersOut++;   return false; }
      if (isFigurine(t))      { figuresOut++;    return false; }
      if (isMultiChoice(t))   { multichoiceOut++;return false; }
      if (isSpecialEdition(t)){ specialOut++;    return false; }
      if (isCardAccessory(t)) { accessoryOut++;  return false; }
      if (!userScansTagTeam && isTagTeamCard(t)) { tagTeamOut++; return false; }
      // OP-specific filters (only when category=OnePiece). See Finding-API
      // equivalent above for full rationale.
      if (isOpScan && isOnePieceCrossGame(t))                          { opCrossGameOut++; return false; }
      if (isOpScan && isOnePieceSealedProduct(t))                      { opSealedOut++;    return false; }
      if (isOpScan && !titleContainsCardNumber(t, card.card_number))   { opNoNumberOut++;  return false; }
      if (isOpScan && !hasOnePieceKeyword(t))                          { opNoKeywordOut++; return false; }
      // Pokemon JP promo: require the full SKU (e.g. "098/SV-P") in the title
      if (isJpPromoScan && !titleContainsCardNumber(t, card.card_number)) { jpPromoNoSkuOut++; return false; }
      // Graded scans: same number-must-appear rule. Drops the
      // same-grade-different-card listings eBay returns when the strict
      // query yields nothing (Eevee TG11/TG30 CGC 8.5 → 10 random CGC 8.5
      // listings; with this check, all rejected → peer fallback runs).
      if (isGradedScan && card.card_number && !titleContainsCardNumber(t, card.card_number)) { gradedNoIdentityOut++; return false; }
      return true;
    });

    console.log(`[Pikanalyst] Browse raw: ${combined.length} | FR: ${frCount} | US: ${usCount} | DE: ${deCount} | graded=${gradedOut} | lots=${lotOut} | boosters=${boostersOut} | figurines=${figuresOut} | multichoice=${multichoiceOut} | special=${specialOut} | accessory=${accessoryOut} | tagteam=${tagTeamOut}${isOpScan ? ` | op_crossgame=${opCrossGameOut} | op_sealed=${opSealedOut} | op_no_number=${opNoNumberOut} | op_no_kw=${opNoKeywordOut}` : ''}${isGradedScan ? ` | graded_no_identity=${gradedNoIdentityOut}` : ''} | clean=${cleanItems.length} | query: "${query}" | userTagTeam=${userScansTagTeam}`);

    let identityItems = filterByCardIdentity(query, cleanItems, i => i.title ?? '', language);

    // JP filter: if language is JP, only keep listings with Japanese keywords in title
    if (language === 'JP') {
      const jpKeywords = ['japan', 'japanese', 'jap', 'jp', 'japonais', 'japonaise'];
      const beforeJp = identityItems.length;
      identityItems = identityItems.filter(l => {
        const titleLower = (l.title || '').toLowerCase();
        return jpKeywords.some(kw => titleLower.includes(kw));
      });
      console.log(`[Lakkot] JP filter: ${beforeJp} → ${identityItems.length} listings`);
    }

    // FR filter: if language is FR, exclude Japanese/English-only listings
    if (language === 'FR') {
      const excludeKeywords = ['japan', 'japanese', 'jap', 'japonais', 'japonaise', 'english version'];
      const beforeFr = identityItems.length;
      identityItems = identityItems.filter(l => {
        const titleLower = (l.title || '').toLowerCase();
        return !excludeKeywords.some(kw => titleLower.includes(kw));
      });
      console.log(`[Lakkot] FR filter: ${beforeFr} → ${identityItems.length} listings`);
    }

    console.log('CLEAN items used for median:');
    identityItems.forEach((item, idx) => {
      const raw = parseFloat(item.price?.value);
      const cur = item.price?.currency ?? 'EUR';
      const eurNum = isNaN(raw) ? null : toEur(raw, cur);
      const eur = eurNum != null ? eurNum.toFixed(2) : '?';
      console.log(`${idx + 1}. [€${eur} (${cur} ${item.price?.value})] [${item._market}] ${item.title} | lastSoldDate=${item.lastSoldDate ?? 'null'} itemEndDate=${item.itemEndDate ?? 'null'}`);
    });

    const rawPrices = identityItems
      .map(i => {
        const value    = parseFloat(i.price?.value);
        const currency = i.price?.currency ?? 'EUR';
        return isNaN(value) || value <= 0 ? null : toEur(value, currency);
      })
      .filter(v => v != null);

    if (rawPrices.length === 0) {
      console.log('[Pikanalyst] Browse 0 clean results for query:', query);
      return null;
    }

    const prices = removeOutliers(rawPrices).sort((a, b) => a - b);

    console.log('[Pikanalyst] eBay Browse (ungraded combined):', prices.length, 'listings | query:', query);
    const median = prices[Math.floor(prices.length / 2)];
    const primarySite = frCount > 0 ? 'www.ebay.fr' : 'www.ebay.com';
    const markets = Object.entries(counts).filter(([, n]) => n > 0).map(([id]) => id);

    const listings = identityItems.slice(0, 10).map(i => {
      const val  = parseFloat(i.price?.value);
      const cur  = i.price?.currency ?? 'EUR';
      const priceEur = isNaN(val) || val <= 0 ? null : toEur(val, cur);
      const buyOpts = i.buyingOptions ?? [];
      const isAuction = buyOpts.includes('AUCTION');
      return {
        title:    i.title ?? '',
        price:    priceEur != null ? Math.round(priceEur * 100) / 100 : null,
        soldDate: i.lastSoldDate ?? i.itemEndDate ?? i.itemCreationDate ?? null,
        imageUrl: i.image?.imageUrl ?? null,
        itemUrl:  i.itemWebUrl ?? null,
        country:  i.itemLocation?.country ?? null,
        listingType: isAuction ? 'Auction' : 'Fixed Price',
        bidCount: isAuction ? (i.bidCount ?? null) : null,
      };
    }).filter(l => l.price != null);

    // Low-confidence threshold env-overridable via LOW_CONFIDENCE_THRESHOLD
    // for instant rollback / tuning without redeploying. Default 3 sales.
    const lowConfThreshold = parseInt(process.env.LOW_CONFIDENCE_THRESHOLD, 10) || 3;
    // TODO: rename *_usd → *_eur. These fields have been EUR-normalised since
    // toEur landed; the _usd suffix is legacy from an old SerpAPI epoch and is
    // kept verbatim for extension compatibility until a coordinated rename.
    return {
      market_price_usd: Math.round(median * 100) / 100,
      price_low_usd:    Math.round(prices[Math.floor(prices.length * 0.10)] * 100) / 100,
      price_high_usd:   Math.round(prices[Math.floor(prices.length * 0.90)] * 100) / 100,
      ebay_sales_count: prices.length,
      low_confidence:   prices.length < lowConfThreshold,
      // bid_range — additive object for the web /scan page. Extension ignores.
      // Derived from the SAME `prices` array + `listings` already built above,
      // so values are byte-identical to existing fields on shared inputs.
      bid_range:        computeBidRange(prices, listings, dateRange),
      gradedOut,
      markets,
      price_source:     'ebay',
      ebay_url:         `https://${primarySite}/sch/i.html?_nkw=${encodeURIComponent(query)}&LH_Sold=1&LH_Complete=1`,
      listings,
    };
  };

  // Tier 1: the best query alone — the common case, most cards match here, so
  // cost is identical to the old early-exit loop. Tier 2: only if it's empty,
  // run the remaining (broader) variants in PARALLEL and take the first that
  // yields, in the SAME priority order the sequential loop used. Same winning
  // query, same result — just no longer paying for each variant one-at-a-time.
  let out = await processQuery(queries[0]);
  if (!out && queries.length > 1) {
    const rest = await Promise.all(queries.slice(1).map((q) => processQuery(q)));
    out = rest.find((r) => r != null) || null;
  }
  if (out) return out;

  throw new Error('Browse: 0 results for all queries and markets');
}

// Convert SerpApi sold listings into the exact return shape that
// fetchEbayBrowse produces — so downstream code (handleCard, computeBidRange,
// the /scan response builder, the Chrome extension) doesn't notice the
// source swap. Same filter chain, same toEur, same outlier removal.
function buildBrowseShapeFromSerp(serpResult, card, language, dateRange) {
  if (!serpResult || !Array.isArray(serpResult.listings)) return null;
  const titleFilter = makeGradedTitleFilter(card._gradeFilter);
  const isOpScan = card._tcgCategory === 'OnePiece';
  const isJpPromoScan = !isOpScan && /\b\d{1,3}\/[A-Z]{1,4}-?P\b/i.test(card.card_number || '');
  const isGradedScan = !!card._gradeFilter && !isOpScan && !isJpPromoScan;
  const userScansTagTeam = userIsScanningTagTeam(card);

  let gradedOut=0, lotOut=0, boostersOut=0, figuresOut=0, multichoiceOut=0, specialOut=0, accessoryOut=0, tagTeamOut=0, wrongLangOut=0, opCrossGameOut=0, opSealedOut=0, opNoKeywordOut=0, opNoNumberOut=0, jpPromoNoSkuOut=0, gradedNoIdentityOut=0;
  const cleanItems = serpResult.listings.filter(i => {
    const t = i.title ?? '';
    if (!titleFilter(t))    { gradedOut++;     return false; }
    if (isLot(t))           { lotOut++;        return false; }
    if (isBooster(t))       { boostersOut++;   return false; }
    if (isFigurine(t))      { figuresOut++;    return false; }
    if (isMultiChoice(t))   { multichoiceOut++;return false; }
    if (isSpecialEdition(t)){ specialOut++;    return false; }
    if (isCardAccessory(t)) { accessoryOut++;  return false; }
    if (!userScansTagTeam && isTagTeamCard(t)) { tagTeamOut++; return false; }
    if (isWrongLanguageVersion(t, language)) { wrongLangOut++; return false; }
    if (isOpScan && isOnePieceCrossGame(t))                          { opCrossGameOut++; return false; }
    if (isOpScan && isOnePieceSealedProduct(t))                      { opSealedOut++;    return false; }
    if (isOpScan && !titleContainsCardNumber(t, card.card_number))   { opNoNumberOut++;  return false; }
    if (isOpScan && !hasOnePieceKeyword(t))                          { opNoKeywordOut++; return false; }
    if (isJpPromoScan && !titleContainsCardNumber(t, card.card_number)) { jpPromoNoSkuOut++; return false; }
    if (isGradedScan && card.card_number && !titleContainsCardNumber(t, card.card_number)) { gradedNoIdentityOut++; return false; }
    return true;
  });

  let identityItems = filterByCardIdentity(card.ebay_search || card.card_name || '', cleanItems, i => i.title ?? '', language);

  if (dateRange && dateRange < 365) {
    const cutoff = Date.now() - dateRange * 86400000;
    identityItems = identityItems.filter(i => i.sold_date_ts >= cutoff);
  }

  console.log(`[Pikanalyst] SerpApi: ${serpResult.listings.length} raw | clean=${cleanItems.length} | identity=${identityItems.length} | dropped graded=${gradedOut} lots=${lotOut} boosters=${boostersOut} figurines=${figuresOut} multichoice=${multichoiceOut} special=${specialOut} accessory=${accessoryOut} tagteam=${tagTeamOut} wronglang=${wrongLangOut}`);

  if (!identityItems.length) return null;

  const rawPrices = identityItems
    .map(i => toEur(i.price_orig, i.currency_orig))
    .filter(v => v != null && v > 0);
  if (!rawPrices.length) return null;

  const prices = removeOutliers(rawPrices).sort((a, b) => a - b);
  if (!prices.length) return null;
  const median = prices[Math.floor(prices.length / 2)];

  const listings = identityItems.slice(0, 10).map(i => {
    const priceEur = toEur(i.price_orig, i.currency_orig);
    return {
      title:       i.title ?? '',
      price:       priceEur != null ? Math.round(priceEur * 100) / 100 : null,
      soldDate:    i.sold_date_ts ? new Date(i.sold_date_ts).toISOString() : null,
      imageUrl:    i.image_url ?? null,
      itemUrl:     i.item_url ?? null,
      country:     i.seller_country ?? null,
      listingType: i.buying_format === 'auction' ? 'Auction' : 'Fixed Price',
      bidCount:    null,
    };
  }).filter(l => l.price != null);

  const lowConfThreshold = parseInt(process.env.LOW_CONFIDENCE_THRESHOLD, 10) || 3;
  const markets = [serpResult.domain];

  // NOTE: values below are EUR despite the *_usd suffix. The name is legacy
  // (pre-toEur SerpAPI epoch) and kept verbatim for extension compatibility.
  // Rename to *_eur will require a coordinated extension release.
  return {
    market_price_usd: Math.round(median * 100) / 100,
    price_low_usd:    Math.round(prices[Math.floor(prices.length * 0.10)] * 100) / 100,
    price_high_usd:   Math.round(prices[Math.floor(prices.length * 0.90)] * 100) / 100,
    ebay_sales_count: prices.length,
    low_confidence:   prices.length < lowConfThreshold,
    bid_range:        computeBidRange(prices, listings, dateRange),
    gradedOut,
    markets,
    price_source:     'ebay',
    ebay_url:         serpResult.ebay_url || `https://${serpResult.domain}/sch/i.html?_nkw=${encodeURIComponent(card.ebay_search || card.card_name || '')}&LH_Sold=1&LH_Complete=1`,
    listings,
    _serpListings:    identityItems,
  };
}

// Tier-2 cache backed by ebay_sold_history Supabase table. When a scan comes
// in for a card we've recently fetched (last 7 days), serve the median from
// stored listings instead of calling SerpApi again. Saves 30-50% of SerpApi
// calls in steady-state. The listings themselves are immutable (a sale is a
// sale), and within a 7-day window the price distribution is stable enough
// for confident bidding decisions. Data older than 7 days triggers a fresh
// SerpApi call which adds new listings on top of the existing history.
//
// TTL is configurable via EBAY_DB_CACHE_TTL_DAYS env (default 7).
// Disable entirely with EBAY_USE_DB_CACHE=false.
// opts.shared — optional per-call memo object. fetchEbayAny passes the same
// object to its fresh check and its stale fallback so the history table is
// read ONCE: the stale query (all history, newest 120) is a superset of the
// fresh one (same order + limit, plus a sold_date lower bound), so the fresh
// rows are derived from it in memory.
async function tryDbCache(card, language, dateRange, opts = {}) {
  if (process.env.EBAY_USE_DB_CACHE === 'false') return null;
  // allowStale = serve the stored sold history as the source of truth even
  // when it's beyond the freshness window. Used as a fallback after a live
  // eBay-sold fetch returns nothing, so a real (if older) sale is preferred
  // over an active Browse asking price. Self-healing: while live sold works,
  // the fresh path (allowStale=false) hits first and upsertSoldHistory keeps
  // the table current.
  const allowStale = opts.allowStale === true;
  const cardName = card.card_name;
  const cardNumber = card.card_number;
  if (!cardName || !cardNumber) return null;

  const ttlDays = parseInt(process.env.EBAY_DB_CACHE_TTL_DAYS, 10) || 7;
  const minSamples = parseInt(process.env.LOW_CONFIDENCE_THRESHOLD, 10) || 3;
  // Fresh mode keeps the dateRange window (current-market median). Stale mode
  // reaches back over the whole history — epoch 0 = no lower bound.
  // Stale mode is capped: sales older than EBAY_STALE_MAX_DAYS (default 60) are
  // no longer served as today's price (a 6-month-old sale misleads). The rows
  // stay in the table; older cards fall through to Browse active listings.
  const staleMaxDays = parseInt(process.env.EBAY_STALE_MAX_DAYS, 10) || 60;
  const cutoffSoldDate = allowStale
    ? new Date(Date.now() - Math.max(staleMaxDays, dateRange) * 86400000).toISOString()
    : new Date(Date.now() - dateRange * 86400000).toISOString();
  // buildBrowseShapeFromSerp applies its OWN dateRange sold_date filter
  // (dateRange < 365). Pass a wide window in stale mode so historical sales
  // survive that second filter as well.
  const buildRange = allowStale ? Math.max(staleMaxDays, dateRange) : dateRange;

  try {
    const shared = opts.shared || null;
    const runQuery = (cutoff) => supabase
      .from('ebay_sold_history')
      .select('title, price_eur, sold_date, image_url, item_url, seller_country, market_domain, captured_at')
      .eq('card_name', cardName)
      .eq('card_number', cardNumber)
      .eq('language', language || 'WORLD')
      .gte('sold_date', cutoff)
      .order('sold_date', { ascending: false })
      .limit(120);
    let rows, error;
    if (shared) {
      if (!shared.all) shared.all = runQuery(new Date(0).toISOString());
      ({ data: rows, error } = await shared.all);
      if (!error && rows) {
        const cutoffMs = new Date(cutoffSoldDate).getTime();
        rows = rows.filter(r => new Date(r.sold_date).getTime() >= cutoffMs);
      }
    } else {
      ({ data: rows, error } = await runQuery(cutoffSoldDate));
    }
    if (error) {
      console.warn('[Lakkot] DB cache query error:', error.message);
      return null;
    }
    if (!rows || rows.length < minSamples) return null;

    // Freshness gate: is our most recent capture within the TTL window?
    // If not, eBay has had time to record new sales we haven't seen yet —
    // fall through to SerpApi to refresh. Skipped in stale mode: we serve the
    // old captures on purpose because live sold is unavailable to refresh them.
    if (!allowStale) {
      const mostRecentCaptureMs = rows.reduce((max, r) => {
        const ts = r.captured_at ? new Date(r.captured_at).getTime() : 0;
        return ts > max ? ts : max;
      }, 0);
      const ageDays = (Date.now() - mostRecentCaptureMs) / 86400000;
      if (ageDays > ttlDays) {
        console.log(`[Lakkot] DB cache STALE (last capture ${ageDays.toFixed(1)}d > ${ttlDays}d) for ${cardName} ${cardNumber} → SerpApi`);
        return null;
      }
    }

    // Build a serpResult-shaped object and run it through the same
    // filter + median + bid_range pipeline as a fresh SerpApi response.
    const serpLike = {
      listings: rows.map(r => ({
        title:           r.title || '',
        item_url:        r.item_url,
        image_url:       r.image_url,
        price_orig:      r.price_eur,
        currency_orig:   'EUR',
        sold_date_ts:    new Date(r.sold_date).getTime(),
        seller_country:  r.seller_country,
        condition:       null,
        seller_username: null,
        buying_format:   null,
      })),
      domain:      rows[0]?.market_domain || 'db_cache',
      ebay_url:    null,
      total_found: rows.length,
    };
    const built = buildBrowseShapeFromSerp(serpLike, card, language, buildRange);
    if (built) {
      console.log(`[Lakkot] DB cache ${allowStale ? 'STALE-SERVE' : 'HIT'} for ${cardName} ${cardNumber} (${rows.length} rows) — served from ebay_sold_history`);
    }
    return built;
  } catch (e) {
    console.warn('[Lakkot] tryDbCache threw:', e.message);
    return null;
  }
}

async function fetchEbayAny(card, language = 'WORLD', dateRange = 30) {
  const ebayAppId = process.env.EBAY_APP_ID;
  const certId    = process.env.EBAY_CERT_ID;
  // EBAY_SOURCE selects the data source. Default 'serpapi' since 2026-06-15
  // (SerpApi's eBay engine = same backend as ebay.fr/sch/...&LH_Sold=1, the
  // only reliable way to get truly-sold listings).
  // Set EBAY_SOURCE=browse on Render to roll back to Browse API in 30 s.
  const source = (process.env.EBAY_SOURCE || 'serpapi').toLowerCase();

  if (source === 'serpapi') {
    // Tier 2 — check the ebay_sold_history table for a fresh-enough sample
    // before paying for a SerpApi call. See tryDbCache for the TTL logic.
    const dbShared = {};
    const cached = await tryDbCache(card, language, dateRange, { shared: dbShared });
    if (cached) {
      cached._ebaySource = 'db_cache';
      return cached;
    }
    // The SerpApi eBay-sold engine has been unavailable in production since
    // ~mid-2026 ("sold price temporarily off"). Calling it anyway made every
    // cache-MISS card pay serpApiSold's full 15s AbortSignal timeout before
    // falling through to Browse — that dead call was THE dominant card-scan
    // latency (first-time cards ~16-20s; repeats were fast only because the
    // db_cache above short-circuits it). Skip it by default; flip
    // EBAY_SKIP_SERPAPI_SOLD=false in Render (30s, no deploy) to re-enable if
    // the engine comes back. Mirrors EBAY_SKIP_FINDING below. The stale-cache
    // serve + Browse fallback below are unchanged, so results are identical —
    // only the wasted 15s wait is removed.
    const skipSerpApiSold = process.env.EBAY_SKIP_SERPAPI_SOLD !== 'false';
    if (!skipSerpApiSold) {
      try {
        const query = card.ebay_search || buildSearchQuery(card);
        const serp  = await serpApiSold({ query, language });
        const built = buildBrowseShapeFromSerp(serp, card, language, dateRange);
        if (built) {
          built._ebaySource = 'serpapi';
          return built;
        }
      } catch (e) {
        console.warn('[Lakkot] SerpApi eBay failed:', e.message, '→ falling back to Browse');
      }
    }

    // Live eBay-sold returned nothing (empty result or threw). Before we drop
    // to Browse active listings, serve the stored sold history even if it's
    // past the freshness window — a real past sale is a better cote than an
    // asking price. This is what keeps historical sold data (e.g. the Mega
    // Charizard result) live while eBay sold is unavailable.
    const stale = await tryDbCache(card, language, dateRange, { allowStale: true, shared: dbShared });
    if (stale) {
      stale._ebaySource = 'db_cache_stale';
      return stale;
    }
  }

  // _ebaySource diagnostic: tag which API actually served the result, so
  // scan_logs.ebay_source tells us whether the Finding API still works in
  // production (Finding succeeded) or everything is running on the Browse
  // fallback (Finding threw / returned 0). Purely observational.
  // EBAY_SKIP_FINDING=false re-enables the Finding-first path in 30 s via
  // Render env. Default is to skip (Finding's 5000/day global quota is
  // saturated in production — observed scans all fall back to Browse).
  const skipFinding = process.env.EBAY_SKIP_FINDING !== 'false';
  let findingError = null;
  if (!skipFinding) {
    try {
      if (ebayAppId) {
        const r = await fetchEbayFinding(card, language, dateRange);
        if (r) r._ebaySource = 'finding';
        return r;
      }
    } catch (e) {
      findingError = e.message;
      console.warn('[Yamo] Finding API failed:', e.message, '→ trying Browse API...');
    }
  }
  if (ebayAppId && certId) {
    const token = await getEbayOAuthToken();
    const r = await fetchEbayBrowse(card, token, language, dateRange);
    if (r) { r._ebaySource = 'browse'; r._findingError = findingError; }
    return r;
  }
  throw new Error('No eBay credentials available');
}

async function fetchPrices(card, language = 'WORLD', dateRange = 30) {
  let ebay = null;
  try {
    ebay = await fetchEbayAny(card, language, dateRange);
  } catch (err) {
    console.warn('[Yamo] eBay failed:', err.message);
  }
  if (ebay) console.log('[Yamo] eBay OK:', ebay.ebay_sales_count, 'items, €' + ebay.market_price_usd);
  return {
    market_price_usd:  ebay?.market_price_usd ?? null,
    price_low_usd:     ebay?.price_low_usd    ?? null,
    price_high_usd:    ebay?.price_high_usd   ?? null,
    price_source:      ebay ? 'ebay' : 'none',
    ebay_market_price: ebay?.market_price_usd ?? null,
    ebay_sales_count:  ebay?.ebay_sales_count  ?? 0,
    ebay_url:          ebay?.ebay_url           ?? null,
    listings:          ebay?.listings          ?? [],
    // Carry through fields from fetchEbayBrowse/buildBrowseShapeFromSerp so
    // the /scan response can surface them and upsertSoldHistory has the raw
    // SerpApi listings to insert.
    low_confidence:    ebay?.low_confidence    ?? false,
    bid_range:         ebay?.bid_range         ?? null,
    _serpListings:     ebay?._serpListings     ?? null,
    // Diagnostic: 'finding' | 'browse' | 'serpapi' | 'none' — which eBay
    // source served this result.
    ebay_source:       ebay?._ebaySource        ?? 'none',
  };
}

async function handleCard(item, sellerPrice, language = 'WORLD', dateRange = 30) {
  const cacheKey = `card|${item.card_name}|${item.card_number ?? ''}|${item.condition ?? ''}|${language}|${dateRange}`;
  const cached = cacheGet(cacheKey);
  let priceData;
  if (cached) {
    priceData = cached;
  } else {
    try {
      priceData = await fetchPrices(item, language, dateRange);
    } catch (err) {
      console.error('[Lakkot] Card price error:', err.message);
      priceData = { market_price_usd: null, price_low_usd: null, price_high_usd: null, price_source: 'none', ebay_market_price: null, ebay_sales_count: 0, ebay_url: null, listings: [] };
    }

    // DEBUG: log what the first query returned
    console.log(`[Lakkot] FIRST QUERY: sales=${priceData.ebay_sales_count} | market=${priceData.market_price_usd} | listings=${(priceData.listings||[]).length} | first_listing=${(priceData.listings?.[0]?.title||'-').slice(0,50)}`);

    // Retry if no results — try card number with name (not number alone)
    const promoMatch = !item.card_number && (item.ebay_search || '').match(/\b(SM\d{2,3}|SWSH\d{2,3}|XY\d{2,3}|BW\d{2,3}|SVP?\d{2,3})\b/i);
    const retryNumber = item.card_number || (promoMatch ? promoMatch[1] : null);
    if ((!priceData.ebay_sales_count || priceData.ebay_sales_count === 0) && retryNumber) {
      // Try multiple retry queries in order of specificity
      const name = (item.card_name || '').trim();
      // When _gradeFilter is set, every retry query MUST include the grade
      // suffix too — otherwise the title-filter rejects everything (raw titles
      // don't contain "PSA 10" so they'd all be filtered out as wrong-grade).
      const gradeSuffix = item._gradeFilter
        ? ' ' + item._gradeFilter.company + ' ' + item._gradeFilter.grade
        : '';
      const retryQueries = [
        name ? `${name} ${retryNumber}${gradeSuffix}` : null,
        name ? `${name} pokemon card${gradeSuffix}` : null,
        `${retryNumber} pokemon card${gradeSuffix}`,
      ].filter(Boolean);

      for (const retryQuery of retryQueries) {
        console.log('[Lakkot] Card retry →', retryQuery);
        const retryItem = { ...item, ebay_search: retryQuery };
        try {
          const retryData = await fetchPrices(retryItem, language);
          if (retryData.ebay_sales_count >= 3) {
            console.log('[Lakkot] Card retry: found', retryData.ebay_sales_count, 'results');
            priceData = retryData;
            break;
          }
        } catch (_) {}
      }
    }

    cacheSet(cacheKey, priceData);
  }
  // Variant-cluster detection runs on EVERY card scan now (was previously
  // only on the OP route). Returns [] when prices are tight (no picker
  // needed — Pokemon scans, graded scans isolated to one company+grade,
  // tightly-priced sneakers). Returns 2+ clusters when wide price spreads
  // signal multiple variants share the same card identity (OP base vs
  // promo, mixed grading companies, etc.).
  const variants = clusterListings(priceData.listings || []);
  if (variants.length >= 2) {
    console.log('[Lakkot/variants] detected', variants.length, 'clusters →',
      variants.map(v => `${v.label}=€${v.price.toFixed(2)} (n=${v.count})`).join(' | '));
  }
  return {
    ...item, ...priceData,
    seller_asking_price: sellerPrice ?? item.seller_asking_price ?? null,
    variants: variants.length >= 2 ? variants : null,
  };
}

// Last-resort fallback for graded scans: when no graded data is found across
// strict + peer + peer-all attempts, retry as a raw-card query for the SAME
// card. Surfaces the raw market price with a `graded_via: 'raw_fallback'` tag
// + a `gradedRawFallback` object so the frontend can show a warning banner
// (so the user knows the graded card's true value may be higher).
async function tryRawFallback(item, originalGradeFilter, sellerPrice, language, dateRange) {
  let rawQuery = item.ebay_search || '';
  const co = originalGradeFilter?.company;
  const gr = originalGradeFilter?.grade;
  if (co) rawQuery = rawQuery.replace(new RegExp('\\s+' + co + '\\s*\\d*(\\.\\d+)?', 'ig'), '');
  if (gr) rawQuery = rawQuery.replace(new RegExp('\\s+' + gr + '\\b', 'g'), '');
  rawQuery = rawQuery.replace(/\s+/g, ' ').trim();
  const rawItem = { ...item, ebay_search: rawQuery, _gradeFilter: null };
  console.log('[Lakkot/grading] raw fallback — re-query as raw:', rawQuery);
  const rawResult = await handleCard(rawItem, sellerPrice, language, dateRange);
  if ((rawResult.ebay_sales_count ?? 0) > 0) {
    rawResult.graded = originalGradeFilter;
    rawResult.graded_via = 'raw_fallback';
    rawResult.gradedRawFallback = {
      detectedCompany: co ?? null,
      detectedGrade:   gr ?? null,
    };
    console.log('[Lakkot/grading] raw fallback: matched | sales:', rawResult.ebay_sales_count);
  } else {
    rawResult.graded = originalGradeFilter;
    rawResult.graded_via = 'none';
    console.log('[Lakkot/grading] raw fallback: 0 results, returning none');
  }
  return rawResult;
}

// ─── Pokemon Price Tracker in scans ──────────────────────────────────────────
// English and Japanese raw Pokémon cards are priced from Pokemon Price Tracker
// (TCGPlayer market, USD → EUR) instead of eBay, with the card's photo.
// French cards, graded cards and One Piece stay on eBay.
// Render env switches (no deploy needed):
//   PPT_SCAN=off            → back to eBay for everyone
//   PPT_SCAN_EMAILS=a@b,c@d → only these accounts get it (empty = everyone)
const pptScanCtx = new (require('node:async_hooks').AsyncLocalStorage)();
function pptScanAllowed() {
  if ((process.env.PPT_SCAN || '').trim().toLowerCase() === 'off') return false;
  const list = (process.env.PPT_SCAN_EMAILS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
  if (!list.length || list.includes('*')) return true;
  const email = (pptScanCtx.getStore()?.email || '').trim().toLowerCase();
  return !!email && list.includes(email);
}
async function applyPptPrice(result, { language, tcgCategory }) {
  try {
    const { isPptConfigured, pptSearch, gradedPrice, gradedHistory, pptWithinGuard } = require('./price-ppt');
    const lang = String(language || '').toUpperCase();
    if (!result || !result.card_name || !result.card_number) return result;
    if (lang !== 'EN' && lang !== 'JP') return result;
    if (tcgCategory === 'OnePiece' || result._tcgCategory === 'OnePiece') return result;
    // Graded scan: only when eBay matched that exact company + grade ('strict').
    // Peer / raw fallbacks price something else, so they are left alone.
    const via = result.graded_via || null;
    const g = via === 'strict' && result.graded && result.graded.company && result.graded.grade ? result.graded : null;
    if (via && !g) return result;
    if (!isPptConfigured() || !pptScanAllowed()) return result;
    const r = await pptSearch({ query: `${result.card_name} ${result.card_number}`, language: lang, includeEbay: !!g, timeoutMs: 5000 });
    if (!r?.match) { console.log(`[Lakkot/ppt] ${result.card_name} ${result.card_number} (${lang}) | no match | found=${r?.found ?? 0}`); return result; }
    const gp = g ? gradedPrice(r.ebay, g.company, g.grade) : null;
    const usd = g ? (gp?.usd ?? null) : (r.match.usdMarket ?? null);
    const eur = usd != null ? toEur(usd, 'USD') : null;
    const ebayEur = result.market_price_usd ?? result.ebay_market_price ?? null;
    const label = g ? `${g.company} ${g.grade}` : 'raw';
    // Graded: PPT's price rests on real sales for that grade -> always the main
    // price. Raw: TCGplayer market price, kept only within x0.5..x2 of eBay.
    const main = eur != null && (gp ? true : pptWithinGuard(eur, ebayEur));
    console.log(`[Lakkot/ppt] ${result.card_name} ${result.card_number} (${lang}, ${label}) | ebay=€${ebayEur ?? '-'} | ppt=${usd != null ? '$' + usd + ' → €' + eur : 'no price'}${gp ? ' | sales=' + gp.count + ' ' + gp.method : ''} | main=${main ? 'ppt' : 'ebay'}`);
    if (eur == null) return result;
    const row = {
      title: [r.match.name, r.match.set, g ? `${g.company} ${g.grade}` : null].filter(Boolean).join(' · '),
      price: eur,
      soldDate: new Date().toISOString(),   // keeps this summary row first (panel sorts by date)
      imageUrl: r.match.image || null,
      // Graded: link to eBay's sold listings for this card in this grade, so the
      // price can be checked by eye. Raw: TCGplayer page (the source of the price).
      itemUrl: gp
        ? 'https://www.ebay.com/sch/i.html?_nkw=' + encodeURIComponent(`${result.card_name} ${result.card_number} ${g.company} ${g.grade}${lang === 'JP' ? ' japanese' : ''}`) + '&LH_Sold=1&LH_Complete=1&_sop=13'
        : (r.match.url || null),
      country: gp ? `Pokemon Price Tracker · ${gp.count} ventes` : 'Pokemon Price Tracker',
      listingType: '',
      bidCount: null,
    };
    const out = {
      ...result,
      ebay_listings_price: ebayEur,   // eBay value, kept for comparison
      ppt: { usd, eur, graded: g ? label : null, sales: gp?.count ?? null, name: r.match.name, set: r.match.set, number: r.match.number, image: r.match.image, url: r.match.url, main },
      listings: [row, ...(result.listings || [])],
    };
    // Graded: the rows under the summary become the latest real sales (one row
    // per sale day, from PPT), instead of eBay asking prices.
    if (gp) {
      const days = gradedHistory(r.ebay, g.company, g.grade, 7);
      if (days.length) {
        // No summary row here: the big price above already says it.
        out.listings = [...days.map(d => ({
          title: `${d.count} vente${d.count > 1 ? 's' : ''} ${g.company} ${g.grade}${d.count > 1 ? ' · prix moyen' : ''}`,
          price: toEur(d.usd, 'USD'),
          soldDate: d.date + 'T12:00:00.000Z',
          imageUrl: r.match.image || null,
          itemUrl: row.itemUrl,
          country: 'vendu · eBay / Fanatics',
          listingType: '',
          bidCount: null,
        }))];
      }
    }
    if (main) {
      // The panel's big price and its verdict read ebay_market_price.
      out.ebay_market_price = eur;
      out.market_price_usd = eur;     // legacy name, value is EUR
      out.price_source = 'ppt';
      if (gp) out.ebay_sales_count = gp.count; // real sales for that grade
    } else {
      out.ebay_market_price = ebayEur;
    }
    return out;
  } catch (e) {
    console.warn('[Lakkot/ppt] skipped:', e.message);
    return result;
  }
}
async function handleAnalyze(params) {
  const result = await handleAnalyzeCore(params);
  return applyPptPrice(result, params || {});
}

async function handleAnalyzeCore({ imageBase64, streamTitle, sellerPrice, mode, manualCardOverride, language = 'WORLD', dateRange = 30, gradeFilter = null, tcgCategory = null }) {
  const rawTitle = streamTitle?.trim() ?? '';
  const hasTitle = rawTitle.length > 3 && !isFakeTitle(rawTitle);

  let item;

  if (hasTitle && mode === 'cards') {
    const ebayQuery = buildEbayQuery(rawTitle);
    const numMatch    = ebayQuery.match(/\b(\d+\/\d+)\b/);
    // Detect non-standard card numbers: TG01-TG30 (Trainer Gallery), PROMO, S-prefix, etc.
    const altNumMatch = !numMatch && ebayQuery.match(/\b(tg\d{1,3}|s\d{1,3}|promo\d*)\b/i);
    // Detect Whatnot-style "Name SETCODE NUMBER" format (after paren stripping): "Charizard CLL 003"
    const whatnotParsed = (!numMatch && !altNumMatch) ? parseWhatnotTitle(ebayQuery) : null;

    let cardName, cardNumber, setName = '';
    if (numMatch) {
      cardNumber = numMatch[1];
      cardName   = ebayQuery.replace(numMatch[0], '').replace(/[#\s]+$/, '').trim() || ebayQuery;
    } else if (altNumMatch) {
      cardNumber = altNumMatch[1].toUpperCase();
      cardName   = ebayQuery.replace(new RegExp(`\\b${altNumMatch[1]}\\b`, 'i'), '').replace(/[#\s]+$/, '').trim() || ebayQuery;
    } else if (whatnotParsed) {
      cardName   = whatnotParsed.cardName;
      cardNumber = whatnotParsed.cardNum;
      setName    = whatnotParsed.setCode;
    } else {
      cardName   = ebayQuery;
      cardNumber = '';
    }

    item = { item_type: 'card', card_name: cardName, card_number: cardNumber, set_name: setName, condition: 'Near Mint', condition_score: 85, confidence: 100, seller_asking_price: sellerPrice ?? null, ebay_search: ebayQuery, title_source: 'dom' };
  } else {
    // No usable title — unified endpoint handles this via Google Lens
    return { item_type: 'unknown' };
  }

  if (!item || item.item_type === 'unknown') return { item_type: 'unknown' };
  if (item.card_name === 'UNCLEAR') return { card_name: 'UNCLEAR' };
  if (!item.card_name || item.card_name === 'Non identifiable') return { card_name: 'Non identifiable' };

  // Safeguard: ensure ebay_search always includes card_name
  // Claude sometimes drops the Pokemon name from the search query
  if (item.ebay_search && item.card_name) {
    const nameWords = item.card_name.replace(/[/\\]/g, ' ').trim().split(/\s+/);
    const searchLower = item.ebay_search.toLowerCase();
    const firstWord = nameWords[0]?.toLowerCase();
    if (firstWord && firstWord.length >= 3 && !searchLower.includes(firstWord)) {
      item.ebay_search = `${item.card_name} ${item.ebay_search}`.trim();
      console.log('[Lakkot] Fixed ebay_search — card name was missing:', item.ebay_search);
    }
  }

  if (manualCardOverride && manualCardOverride.trim()) {
    const overrideStr = manualCardOverride.trim();
    const numMatch = overrideStr.match(/^(\d+(?:\/\d+)?)/);
    if (numMatch) {
      item.card_number = numMatch[1];
      const afterNum = overrideStr.slice(numMatch[0].length).trim();
      if (afterNum) item.set_name = afterNum;
    } else {
      item.set_name = overrideStr;
    }
  }

  // Attach TCG category to item so the eBay result filter can apply
  // category-specific exclusions (e.g. reject Gundam/Digimon listings for
  // OnePiece scans where the set codes collide). Null for Pokemon — no
  // additional filtering needed.
  if (tcgCategory) item._tcgCategory = tcgCategory;

  // Grade-only detection (ACE logo-only slabs, boutique graders without
  // readable company text): skip strict-match, go directly to peer-mode
  // (any non-PSA grader at the detected grade).
  if (gradeFilter && gradeFilter.mode === 'peer' && gradeFilter.grade) {
    if (item.ebay_search && !item.ebay_search.includes(gradeFilter.grade)) {
      item.ebay_search = (item.ebay_search + ' ' + gradeFilter.grade).trim();
    }
    item._gradeFilter = { ...gradeFilter, pokemonName: item.card_name };
    item.graded = { company: null, grade: gradeFilter.grade };
    console.log('[Lakkot/grading] handleAnalyze grade-only peer mode | query:', item.ebay_search);
    const peerResult = await handleCard(item, sellerPrice, language, dateRange);
    if ((peerResult.ebay_sales_count ?? 0) > 0) {
      peerResult.graded = item.graded;
      peerResult.graded_via = 'peer';
      return peerResult;
    }
    // Raw fallback — same card, no grade filter
    return tryRawFallback(item, { company: null, grade: gradeFilter.grade }, sellerPrice, language, dateRange);
  }

  // Grading feature flag: when Gemini detected a slab, append the grade to the
  // eBay query AND attach the filter so the result-filter keeps matching titles.
  if (gradeFilter && gradeFilter.company && gradeFilter.grade) {
    const suffix = ' ' + gradeFilter.company + ' ' + gradeFilter.grade;
    if (item.ebay_search && !item.ebay_search.toLowerCase().includes(suffix.trim().toLowerCase())) {
      item.ebay_search = (item.ebay_search + suffix).trim();
    }
    item._gradeFilter = gradeFilter;
    item.graded = gradeFilter; // surface in response so panel can label "vs eBay PSA 10"
    console.log('[Lakkot/grading] handleAnalyze using gradeFilter:', gradeFilter, '| query:', item.ebay_search);

    // Tier 1 — strict company+grade.
    const strictResult = await handleCard(item, sellerPrice, language, dateRange);
    if ((strictResult.ebay_sales_count ?? 0) > 0) {
      strictResult.graded_via = 'strict';
      return strictResult;
    }

    // Tier 2 — peer (non-PSA) WITH pokemonName check.
    console.log('[Lakkot/grading] strict returned 0; trying peer fallback at grade', gradeFilter.grade);
    const peerItem = {
      ...item,
      ebay_search: item.ebay_search.replace(new RegExp('\\s+' + gradeFilter.company + '\\s+', 'i'), ' '),
      _gradeFilter: { mode: 'peer', grade: gradeFilter.grade, pokemonName: item.card_name },
    };
    const peerResult = await handleCard(peerItem, sellerPrice, language, dateRange);
    if ((peerResult.ebay_sales_count ?? 0) > 0) {
      peerResult.graded = gradeFilter;
      peerResult.graded_via = 'peer';
      console.log('[Lakkot/grading] peer fallback: peer | sales:', peerResult.ebay_sales_count);
      return peerResult;
    }

    // Tier 3 — peer-all (incl. PSA) WITH pokemonName check.
    console.log('[Lakkot/grading] peer (non-PSA) returned 0; trying peer-all (incl. PSA) at grade', gradeFilter.grade);
    const peerAllItem = {
      ...item,
      ebay_search: item.ebay_search.replace(new RegExp('\\s+' + gradeFilter.company + '\\s+', 'i'), ' '),
      _gradeFilter: { mode: 'peer-all', grade: gradeFilter.grade, pokemonName: item.card_name },
    };
    const peerAllResult = await handleCard(peerAllItem, sellerPrice, language, dateRange);
    if ((peerAllResult.ebay_sales_count ?? 0) > 0) {
      peerAllResult.graded = gradeFilter;
      peerAllResult.graded_via = 'peer';
      console.log('[Lakkot/grading] peer-all fallback: peer | sales:', peerAllResult.ebay_sales_count);
      return peerAllResult;
    }

    // Tier 4 — RAW fallback (same card, no grade filter). Surfaces raw price
    // with a warning so user knows graded value may be higher.
    console.log('[Lakkot/grading] peer-all returned 0; trying raw fallback');
    return tryRawFallback(item, gradeFilter, sellerPrice, language, dateRange);
  }

  return handleCard(item, sellerPrice, language, dateRange);
}

async function handleManualLookup(cardName, language = 'WORLD') {
  const numMatch = cardName.match(/\b(\d{1,3}\/\d{1,3})\b/);
  const cardNumber = numMatch?.[1] ?? '';
  const parsedName = cardNumber
    ? cardName.replace(numMatch[0], '').replace(/\s*[-–]\s*$/, '').replace(/^\s*[-–]\s*/, '').trim()
    : cardName.trim();
  const cacheKey = `manual|${cardName}|${language}`;
  const cached = cacheGet(cacheKey);
  const card = { card_name: parsedName, card_number: cardNumber, set_name: '', condition: 'Near Mint', condition_score: 80, confidence: 100, seller_asking_price: null, ebay_search: cardName };
  let priceData = cached;
  if (!priceData) {
    try { priceData = await fetchPrices(card, language); }
    catch (err) { priceData = { market_price_usd: null, price_low_usd: null, price_high_usd: null, price_source: 'none', ebay_market_price: null, ebay_sales_count: 0, ebay_url: null, listings: [] }; }

    // Retry if no results — try card number with name
    if ((!priceData.ebay_sales_count || priceData.ebay_sales_count === 0) && cardNumber) {
      const name = parsedName.trim();
      const retryQueries = [
        name ? `${name} ${cardNumber}` : null,
        name ? `${name} pokemon card` : null,
        `${cardNumber} pokemon card`,
      ].filter(Boolean);

      for (const retryQuery of retryQueries) {
        console.log('[Lakkot] Manual retry →', retryQuery);
        const retryCard = { ...card, ebay_search: retryQuery };
        try {
          const retryData = await fetchPrices(retryCard, language);
          if (retryData.ebay_sales_count >= 3) {
            console.log('[Lakkot] Manual retry: found', retryData.ebay_sales_count, 'results');
            priceData = retryData;
            break;
          }
        } catch (_) {}
      }
    }

    cacheSet(cacheKey, priceData);
  }
  return { ...card, ...priceData };
}

const { Resend } = require('resend');
const resend = new Resend(process.env.RESEND_API_KEY);

// ─── Google Auth ──────────────────────────────────────────────────────────────
app.post('/auth/google', async (req, res) => {
  const { googleToken } = req.body;
  if (!googleToken) {
    return res.status(400).json({ error: 'missing_token' });
  }

  try {
    // Verify Google token
    const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${googleToken}`);
    if (!googleRes.ok) {
      return res.status(401).json({ error: 'invalid_google_token' });
    }
    const googleUser = await googleRes.json();
    const email = googleUser.email;
    if (!email) {
      return res.status(401).json({ error: 'no_email_in_token' });
    }

    // Get profile info from Google userinfo endpoint
    const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { 'Authorization': `Bearer ${googleToken}` },
    });
    const profile = profileRes.ok ? await profileRes.json() : {};
    const name = profile.name || email.split('@')[0];
    const picture = profile.picture || null;

    // Find or create user by email
    const { data: existing } = await supabase
      .from('users')
      .select('id, token, plan, free_scans_used, monthly_scans_used, topup_balance, scan_limit_override, name, picture')
      .eq('email', email)
      .single();

    let user;
    if (existing) {
      // Update profile if changed
      if (existing.name !== name || existing.picture !== picture) {
        await supabase.from('users').update({ name, picture }).eq('id', existing.id);
      }
      user = existing;
    } else {
      // Create new user
      const { data: newUser, error: insertError } = await supabase
        .from('users')
        .insert({ email, name, picture, plan: 'free' })
        .select('id, token, plan, free_scans_used, monthly_scans_used, topup_balance, scan_limit_override')
        .single();
      if (insertError) throw insertError;
      user = newUser;
    }

    const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
    const used = (user.plan === 'free')
      ? (user.free_scans_used ?? 0)
      : (user.monthly_scans_used ?? 0);

    console.log('[Lakkot] Google auth OK:', email, '| plan:', user.plan, '| scans:', used + '/' + limit);

    return res.json({
      token:          user.token,
      email,
      name,
      picture,
      plan:           user.plan || 'free',
      scanCount:      used,                                // back-compat for extension
      scanLimit:      limit,
      topupBalance:   user.topup_balance ?? 0,
      remaining:      Math.max(0, limit - used) + (user.topup_balance ?? 0),
    });
  } catch (err) {
    console.error('[Lakkot] /auth/google error:', err.message);
    return res.status(500).json({ error: 'auth_failed' });
  }
});

// ─── Email magic-link auth ───────────────────────────────────────────────────
// Mirror of /auth/google but for users who don't have a Google account.
// The flow:
//   1. Frontend (lakkot.com via Lovable) calls supabase.auth.signInWithOtp({ email })
//   2. Supabase emails the user a magic link
//   3. User clicks the link → Supabase auto-creates a session (JWT)
//   4. Frontend grabs session.access_token and POSTs here
//   5. We validate the JWT against Supabase Auth (service-role client),
//      extract the email, then find/create the Lakkot user row by email
//      and return the same payload shape as /auth/google
// Same-email login is intentional: a user who first signed in with Google
// and later uses email magic link with the same address lands on the same
// `users` row (Lakkot account is keyed by email, not by auth provider).
app.post('/auth/email', async (req, res) => {
  const { supabase_jwt } = req.body;
  if (!supabase_jwt) {
    return res.status(400).json({ error: 'missing_token' });
  }

  try {
    const { data, error } = await supabase.auth.getUser(supabase_jwt);
    if (error || !data?.user?.email) {
      console.warn('[Lakkot] /auth/email: invalid JWT:', error?.message);
      return res.status(401).json({ error: 'invalid_token' });
    }
    const email = data.user.email;
    // user_metadata is set by Supabase when the OAuth provider supplies a
    // name/avatar — for plain magic link it's usually empty. Fall back to
    // the local-part of the email so the UI has something to display.
    const meta = data.user.user_metadata || {};
    const name = meta.full_name || meta.name || email.split('@')[0];
    const picture = meta.avatar_url || meta.picture || null;

    const { data: existing } = await supabase
      .from('users')
      .select('id, token, plan, free_scans_used, monthly_scans_used, topup_balance, scan_limit_override, name, picture')
      .eq('email', email)
      .single();

    let user;
    if (existing) {
      if (existing.name !== name || existing.picture !== picture) {
        await supabase.from('users').update({ name, picture }).eq('id', existing.id);
      }
      user = existing;
    } else {
      const { data: newUser, error: insertError } = await supabase
        .from('users')
        .insert({ email, name, picture, plan: 'free' })
        .select('id, token, plan, free_scans_used, monthly_scans_used, topup_balance, scan_limit_override')
        .single();
      if (insertError) throw insertError;
      user = newUser;
    }

    const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
    const used = (user.plan === 'free')
      ? (user.free_scans_used ?? 0)
      : (user.monthly_scans_used ?? 0);

    console.log('[Lakkot] Email magic-link auth OK:', email, '| plan:', user.plan, '| scans:', used + '/' + limit);

    return res.json({
      token:        user.token,
      email,
      name,
      picture,
      plan:         user.plan || 'free',
      scanCount:    used,
      scanLimit:    limit,
      topupBalance: user.topup_balance ?? 0,
      remaining:    Math.max(0, limit - used) + (user.topup_balance ?? 0),
    });
  } catch (err) {
    console.error('[Lakkot] /auth/email error:', err.message);
    return res.status(500).json({ error: 'auth_failed' });
  }
});

// ─── Stripe: create checkout session ─────────────────────────────────────────
// LIVE price IDs (not secret — safe in source). These must match the live
// STRIPE_SECRET_KEY this server runs with, or checkout fails with "No such price".
const STRIPE_PRICE_IDS = {
  pro:   'price_1UCR2KGZw1nrPqC9U8n1cUFd', // Lakkot Pro — €9.99/mo / 100 scans (live)
  power: 'price_1UCR2rGZw1nrPqC9ffKY0ZhS', // Lakkot Power — €19.99/mo / 300 scans (live)
  topup: 'price_1TiwruGZw1nrPqC9Ly0Bm7ao', // Lakkot Top-up — €6.99 one-time / +20 scans (live)
  seller: 'price_1UoUuBGZw1nrPqC9UcV3zQ7y', // Lakkot Vendeurs — €29/mo / unlimited, 7-day trial (live)
};

app.post('/stripe/checkout', async (req, res) => {
  const { email, plan } = req.body;
  if (!email) return res.status(400).json({ error: 'missing_email' });

  // Only plans we actually sell through this endpoint. An unknown plan falls
  // back to 'pro' for BOTH the price and the metadata, so the webhook can never
  // grant a plan the customer did not pay for (and 'topup' has its own route).
  const SUBSCRIPTION_PLANS = ['pro', 'power', 'seller'];
  const safePlan = SUBSCRIPTION_PLANS.includes(plan) ? plan : 'pro';
  const isSeller = safePlan === 'seller';

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer_email: email,
      line_items: [{ price: STRIPE_PRICE_IDS[safePlan], quantity: 1 }],
      allow_promotion_codes: true,
      // Sellers get 7 days free; the card is collected up front and the
      // subscription is cancelled automatically if the trial ends unpaid.
      ...(isSeller ? { subscription_data: { trial_period_days: 7 } } : {}),
      success_url: 'https://lakkot.com/success?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: isSeller ? 'https://lakkot.com/vendeurs' : 'https://lakkot.com/pricing',
      metadata: { email, plan: safePlan },
    });
    console.log('[Lakkot] Stripe checkout session created:', session.id, '| email:', email, '| plan:', plan);
    return res.json({ url: session.url });
  } catch (err) {
    console.error('[Lakkot] Stripe checkout error:', err.message);
    return res.status(500).json({ error: 'checkout_failed', detail: err.message });
  }
});

// ─── Stripe: top-up checkout ─────────────────────────────────────────────────
// One-time payment for +20 scans (€6.99). Available only to pro/power users
// who already have a stripe_customer_id (i.e. went through a subscription
// checkout at least once). Free users must upgrade first — they don't get
// a top-up path by design (top-ups are an overflow product, not a primary
// monetization). The webhook (purchase_type='topup') credits topup_balance
// via the add_topup RPC.
app.post('/stripe/checkout-topup', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(401).json({ error: 'missing_token' });

  const { data: user } = await supabase
    .from('users')
    .select('email, plan, stripe_customer_id')
    .eq('token', token)
    .single();

  if (!user) return res.status(401).json({ error: 'invalid_token' });
  if (user.plan === 'free') {
    return res.status(403).json({ error: 'upgrade_required', message: 'Top-ups are available for Pro and Power plans. Upgrade first.' });
  }
  if (!user.stripe_customer_id) {
    return res.status(400).json({ error: 'no_customer', message: 'No Stripe customer on file. Complete a subscription first.' });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: user.stripe_customer_id,
      line_items: [{ price: STRIPE_PRICE_IDS.topup, quantity: 1 }],
      success_url: 'https://lakkot.com/success?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://lakkot.com/pricing',
      metadata: { email: user.email, purchase_type: 'topup' },
    });
    console.log('[Lakkot] Stripe topup checkout created:', session.id, '| email:', user.email);
    return res.json({ url: session.url });
  } catch (err) {
    console.error('[Lakkot] Stripe topup checkout error:', err.message);
    return res.status(500).json({ error: 'checkout_failed', detail: err.message });
  }
});

// ─── Stripe: billing portal ──────────────────────────────────────────────────
// Lets a paying user manage their subscription themselves — cancel, update
// card, download invoices, switch plan. Required by French consumer law
// (L.215-1-1: cancellation must be as easy as signup). Auth: bearer-style
// token in the body (same pattern as /wishlist/* etc.). The user must have a
// stripe_customer_id (set by the checkout.session.completed webhook); free
// users never went through Stripe and have nothing to manage.
//
// IMPORTANT: the Stripe Customer Portal must be enabled+configured in the
// Stripe Dashboard (Settings → Billing → Customer portal) or this call
// returns 400 "Set up the customer portal...". Configure once per Stripe
// account (live + test modes are separate).
app.post('/stripe/portal', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(401).json({ error: 'missing_token' });

  const { data: user } = await supabase
    .from('users')
    .select('email, stripe_customer_id')
    .eq('token', token)
    .single();

  if (!user) return res.status(401).json({ error: 'invalid_token' });
  if (!user.stripe_customer_id) {
    return res.status(400).json({ error: 'no_subscription', message: 'No active subscription found for this account.' });
  }

  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: 'https://lakkot.com',
    });
    console.log('[Lakkot] Stripe portal session created for', user.email);
    return res.json({ url: session.url });
  } catch (err) {
    console.error('[Lakkot] Stripe portal error:', err.message);
    return res.status(500).json({ error: 'portal_failed', detail: err.message });
  }
});

// ─── Stripe: webhook ─────────────────────────────────────────────────────────
// NOTE: This must be BEFORE express.json() middleware for raw body access
// But since we already have express.json() at the top, we use express.raw() here
app.post('/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  try {
    if (webhookSecret && sig) {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else {
      // No webhook secret configured — parse directly (dev/test mode)
      event = JSON.parse(req.body.toString());
      console.warn('[Lakkot] Stripe webhook: no signature validation (STRIPE_WEBHOOK_SECRET not set)');
    }
  } catch (err) {
    console.error('[Lakkot] Stripe webhook signature error:', err.message);
    return res.status(400).json({ error: 'invalid_signature' });
  }

  console.log('[Lakkot] Stripe webhook event:', event.type, event.id);

  // Idempotency: Stripe retries webhooks on non-2xx or timeout. Without this,
  // a retried checkout.session.completed for a top-up would credit +20 scans
  // twice. We insert the event.id first; PRIMARY KEY conflict (code 23505)
  // means we already processed it.
  const { error: dupErr } = await supabase
    .from('stripe_webhook_events')
    .insert({ event_id: event.id, event_type: event.type, payload: event });
  if (dupErr) {
    if (dupErr.code === '23505') {
      console.log('[Lakkot] Stripe webhook: duplicate event, skipping', event.id);
      return res.json({ received: true, duplicate: true });
    }
    console.error('[Lakkot] Stripe webhook: idempotency insert failed:', dupErr.message);
    // Soft-fail: continue processing — losing one webhook row is better than
    // dropping a paid checkout. Worst case: same event processed twice (rare).
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const email = session.customer_email || session.metadata?.email;
    const customerId = session.customer;
    const purchaseType = session.metadata?.purchase_type || 'subscription';

    if (purchaseType === 'topup') {
      // One-time top-up purchase: credit +20 scans to topup_balance.
      // RPC: add_topup(_stripe_customer_id, _amount) — looks up user by
      // stripe_customer_id (which must already exist since only pro/power
      // can buy top-ups, see /stripe/checkout-topup).
      if (!customerId) {
        console.error('[Lakkot] Stripe webhook: topup without customer id, skipping');
      } else {
        const { error } = await supabase.rpc('add_topup', {
          _stripe_customer_id: customerId,
          _amount: 20,
        });
        if (error) {
          console.error('[Lakkot] Stripe webhook: topup credit failed:', error.message);
        } else {
          console.log('[Lakkot] Stripe webhook: topup +20 scans for customer', customerId);
        }
      }
    } else if (email) {
      // Subscription upgrade: change plan and set new limit
      const plan = session.metadata?.plan || 'pro';
      const newLimit = PLAN_LIMITS[plan] || 100;
      const { error } = await supabase
        .from('users')
        .update({ plan, scan_limit_override: newLimit, stripe_customer_id: customerId })
        .eq('email', email);
      if (error) {
        console.error('[Lakkot] Stripe webhook: upgrade failed:', error.message);
      } else {
        console.log('[Lakkot] Stripe webhook: upgraded', email, 'to', plan, '(' + newLimit + ' scans/month)');
      }
    }
  }

  if (event.type === 'customer.subscription.deleted') {
    const subscription = event.data.object;
    const customerId = subscription.customer;

    // Find user by stripe_customer_id and downgrade
    const { data: user } = await supabase
      .from('users')
      .select('id, email')
      .eq('stripe_customer_id', customerId)
      .single();

    if (user) {
      await supabase
        .from('users')
        .update({ plan: 'free', scan_limit_override: null })
        .eq('id', user.id);
      console.log('[Lakkot] Stripe webhook: downgraded', user.email, 'to free (subscription cancelled)');
    }
  }

  res.json({ received: true });
});

app.get('/me', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'missing_token' });

  const { data: user } = await supabase
    .from('users')
    .select('email, plan, free_scans_used, monthly_scans_used, topup_balance, scan_limit_override')
    .eq('token', token)
    .single();

  if (!user) return res.status(401).json({ error: 'invalid_token' });

  // Read the right counter based on plan. Free plan uses lifetime
  // free_scans_used (never resets); pro/power use monthly_scans_used
  // (reset by Stripe billing cycle webhook).
  const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
  const used = (user.plan === 'free')
    ? (user.free_scans_used ?? 0)
    : (user.monthly_scans_used ?? 0);
  const topup = user.topup_balance ?? 0;
  const remaining = Math.max(0, limit - used) + topup;

  return res.json({
    email:          user.email,
    plan:           user.plan,
    scan_count:     used,          // back-compat field name (extension reads this)
    limit,
    remaining,
    plan_remaining: Math.max(0, limit - used),
    topup_balance:  topup,
  });
});

async function handleMatchListings({ imageBase64, listings }) {
  if (!imageBase64 || !Array.isArray(listings) || listings.length === 0) {
    return { matchIndices: [] };
  }

  // Fetch up to 10 listing thumbnails server-side
  const validThumbnails = [];
  for (let i = 0; i < Math.min(listings.length, 10); i++) {
    const imageUrl = listings[i]?.imageUrl;
    if (!imageUrl) continue;
    try {
      const r = await fetch(imageUrl, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Yamo/1.0)' },
      });
      if (!r.ok) continue;
      const buf = await r.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let j = 0; j < bytes.byteLength; j += 8192) {
        binary += String.fromCharCode(...bytes.subarray(j, Math.min(j + 8192, bytes.byteLength)));
      }
      validThumbnails.push({ originalIndex: i, base64: btoa(binary) });
    } catch { /* skip failed thumbnails */ }
  }

  if (validThumbnails.length === 0) return { matchIndices: [] };

  const content = [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
    ...validThumbnails.map(t => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: t.base64 },
    })),
    {
      type: 'text',
      text: `The first image is a Pokemon card from a live auction.\nThe other images are eBay sold listing thumbnails.\nWhich eBay images show the exact same card (same Pokemon, same artwork, same card type)?\nReturn a JSON array of matching indices only (0-indexed, relative to the eBay images, not counting the first card image).\nExample: [0, 2, 4]\nReturn [] if none match. Return ONLY the JSON array, nothing else.`,
    },
  ];

  const data = await claudeFetch({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 100,
    messages: [{ role: 'user', content }],
  });

  const raw = (data.content?.[0]?.text ?? '[]').trim();
  let parsed = [];
  try {
    const match = raw.match(/\[[\d,\s]*\]/);
    parsed = match ? JSON.parse(match[0]) : [];
    if (!Array.isArray(parsed)) parsed = [];
  } catch { parsed = []; }

  const matchIndices = parsed
    .filter(j => Number.isInteger(j) && j >= 0 && j < validThumbnails.length)
    .map(j => validThumbnails[j].originalIndex);

  console.log(`[Yamo] match_listings: ${validThumbnails.length} thumbnails → ${matchIndices.length} matches:`, matchIndices);
  return { matchIndices };
}

// Labels to skip — these are people/scene elements, not products
const SKIP_LABELS = ['person', 'man', 'woman', 'girl', 'boy', 'human face', 'human body',
  'face', 'head', 'arm', 'hand', 'finger', 'room', 'building', 'floor', 'wall', 'ceiling',
  'shelf', 'furniture', 'sky', 'tree', 'plant', 'land vehicle', 'car', 'wheel'];

async function cropToObject(imageBase64, normalizedVertices) {
  try {
    const buf = Buffer.from(imageBase64, 'base64');
    const meta = await sharp(buf).metadata();
    const { width, height } = meta;
    const xs = normalizedVertices.map(v => (v.x ?? 0) * width);
    const ys = normalizedVertices.map(v => (v.y ?? 0) * height);
    // Add 5% padding around the object
    const padX = (Math.max(...xs) - Math.min(...xs)) * 0.05;
    const padY = (Math.max(...ys) - Math.min(...ys)) * 0.05;
    const left   = Math.max(0, Math.floor(Math.min(...xs) - padX));
    const top    = Math.max(0, Math.floor(Math.min(...ys) - padY));
    const right  = Math.min(width,  Math.ceil(Math.max(...xs) + padX));
    const bottom = Math.min(height, Math.ceil(Math.max(...ys) + padY));
    if (right - left < 20 || bottom - top < 20) return null;
    const cropped = await sharp(buf)
      .extract({ left, top, width: right - left, height: bottom - top })
      .jpeg({ quality: 90 })
      .toBuffer();
    return cropped.toString('base64');
  } catch (err) {
    console.error('[Yamo] cropToObject error:', err.message);
    return null;
  }
}

// ─── Google Shopping pricing engine (used after Lens identifies the product) ──
function detectCurrency(priceStr) {
  if (!priceStr) return '$';
  if (priceStr.includes('₪')) return '₪';
  if (priceStr.includes('£')) return '£';
  if (priceStr.includes('€')) return '€';
  return '$';
}

// Map country code → host language for Google Shopping. Picks the locally
// dominant language so Shopping returns retailers' native-language titles
// (better keyword match) and the in-country listings rank higher.
const COUNTRY_HL = {
  us: 'en', gb: 'en', au: 'en', ca: 'en',
  fr: 'fr', be: 'fr', de: 'de', it: 'it', es: 'es', nl: 'nl', jp: 'ja',
};

async function handleGoogleShopping(productName, country) {
  const params = new URLSearchParams({
    // google_shopping_light: same shopping_results shape + fields (price,
    // source, thumbnail, product_link, second_hand_condition) but ~15-30%
    // faster. A/B'd on sneaker/bag/Chanel queries — identical counts and
    // medians, only minor ordering variance below the top results. Roll back
    // to 'google_shopping' if a real-traffic edge case shows up.
    engine: 'google_shopping_light',
    q: productName,
    api_key: process.env.SERPAPI_KEY,
    num: '40',
  });
  // Apply geo params when the caller passed a Tier-1 country. Without these
  // SerpAPI defaults to US/English regardless of the user's actual locale,
  // which produces US-flavoured retailer mixes (Academy Sports, DSW, Zappos)
  // for users in France/UK/etc. Setting gl+hl steers Google's relevance
  // toward in-country retailers (Zalando FR, JD Sports UK, Snipes DE, ...).
  if (country && COUNTRY_HL[country]) {
    params.set('gl', country);
    params.set('hl', COUNTRY_HL[country]);
  }

  const res = await fetch('https://serpapi.com/search.json?' + params);
  const data = await res.json();

  const raw = data.shopping_results ?? [];
  console.log(`[Lakkot] google_shopping: ${raw.length} results for "${productName}"`);

  // Trust Google's relevance order. The previous pipeline reordered by price
  // ascending + dropped second-hand listings + applied a quartile outlier
  // filter; with the AI-built query this destroyed Google's ranking and
  // surfaced cheap lookalikes instead of the actual product (real case:
  // "Converse Chuck Taylor Coca-Cola Black A18435C" → 8 cheapest were generic
  // Chuck Taylors, not the Coca-Cola collab). Now we only drop items that
  // are unusable (no price/thumb/link), obvious junk (counterfeit domains),
  // or kids sizes (distort adult-product medians). Everything else stays in
  // Google's order. The result median = median of what the user sees.
  const COUNTERFEIT_DOMAINS = ['aliexpress', 'temu', 'dhgate', 'wish'];
  const KIDS_RE = /\b(kid|kids|kid['’]s|kids['’]|enfant|enfants|junior|juniors|toddler|infant|pre.?school|grade.?school|little kid|big kid|bébé|bebe|ps|td|gs)\b/i;

  const cards = raw
    .filter(item => item.extracted_price && item.extracted_price > 0 && item.thumbnail && item.product_link)
    .filter(item => {
      const domain = (item.source || '').toLowerCase();
      if (COUNTERFEIT_DOMAINS.some(d => domain.includes(d))) return false;
      if (KIDS_RE.test(item.title || '')) return false;
      return true;
    })
    .map(item => ({
      title: item.title,
      retailer: item.source,
      sourceIcon: item.source_icon ?? null,
      url: item.product_link,
      imageUrl: item.thumbnail,
      price: item.extracted_price,
      currency: detectCurrency(item.price ?? ''),
      hasPrice: true,
      isSecondHand: item.second_hand_condition === 'pre-owned',
      tag: item.tag ?? null,
    }));

  const DISPLAY_N = 8;
  const displayCards = cards.slice(0, DISPLAY_N);
  const displayPrices = displayCards.map(c => c.price).sort((a, b) => a - b);
  const median = displayPrices.length > 0
    ? displayPrices[Math.floor(displayPrices.length / 2)]
    : null;

  return {
    cards: displayCards,    // Google's native relevance order — first is most relevant
    medianPrice: median,
    totalFound: cards.length,
  };
}

// ─── Temporary image hosting (self-hosted, replaces imgbb) ───────────────────
const _tempImages = new Map();
const TEMP_IMAGE_TTL = 5 * 60 * 1000; // 5 minutes

app.get('/tmp-img/:id', (req, res) => {
  const data = _tempImages.get(req.params.id);
  if (!data) return res.status(404).send('Not found');
  const buf = Buffer.from(data, 'base64');
  res.set('Content-Type', 'image/jpeg');
  res.set('Cache-Control', 'no-store');
  res.send(buf);
});

function hostTempImage(base64) {
  const id = crypto.randomUUID();
  _tempImages.set(id, base64);
  setTimeout(() => _tempImages.delete(id), TEMP_IMAGE_TTL);
  return `https://pikanalyst-ebay-endpoint.onrender.com/tmp-img/${id}`;
}

async function handleGoogleLens(imageBase64) {
  // STEP A: Host image temporarily on our own server
  const imageUrl = hostTempImage(imageBase64);
  console.log('[Lakkot] google_lens: self-hosted image OK —', imageUrl);

  // STEP B: Call SerpApi Google Lens
  const params = new URLSearchParams({
    engine: 'google_lens',
    url: imageUrl,
    api_key: process.env.SERPAPI_KEY,
    hl: 'fr',
    country: 'fr',
  });

  const serpRes = await fetch('https://serpapi.com/search.json?' + params);
  const serpData = await serpRes.json();

  // STEP C: Extract visual_matches + detected_objects
  const visualMatches = serpData.visual_matches ?? [];
  const detectedObjects = serpData.detected_objects ?? [];
  console.log(`[Lakkot] google_lens: ${visualMatches.length} visual matches, ${detectedObjects.length} detected objects`);
  console.log('[Lakkot] detected_objects:', JSON.stringify(detectedObjects?.slice(0, 3), null, 2));
  console.log('[Lakkot] visual_matches sample:', JSON.stringify(visualMatches?.slice(0, 3).map(m => m.title), null, 2));

  // Price extraction helpers
  function extractPriceFromString(str) {
    if (!str) return null;
    const m = str.match(/[€$£₪¥]\s?(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s?[€$£₪¥]/);
    if (!m) return null;
    return {
      price: parseFloat((m[1] ?? m[2]).replace(',', '.')),
      currency: str.includes('₪') ? '₪' : str.includes('$') ? '$' : str.includes('£') ? '£' : '€',
    };
  }

  function extractCardPrice(match) {
    if (match.price?.extracted_value != null)
      return { price: match.price.extracted_value, currency: match.price.currency ?? '€' };
    const fromTitle = extractPriceFromString(match.title ?? '');
    if (fromTitle) return fromTitle;
    const fromSnippet = extractPriceFromString(match.snippet ?? '');
    if (fromSnippet) return fromSnippet;
    return { price: null, currency: null };
  }

  // STEP D: Build cards
  const OFFICIAL_DOMAINS = [
    'nike.com', 'adidas.com', 'newbalance.com', 'jordan.com', 'puma.com',
    'reebok.com', 'fearofgod.com', 'vans.com', 'converse.com',
    'timberland.com', 'ugg.com', 'birkenstock.com',
    'essentials.com', 'supremenewyork.com',
  ];

  const cards = visualMatches
    .filter(m => m.thumbnail && m.link)
    .slice(0, 8)
    .map(m => {
      const domain = (() => {
        try { return new URL(m.link).hostname.replace('www.', ''); } catch { return m.source ?? ''; }
      })();
      const { price, currency } = extractCardPrice(m);
      return {
        title: m.title ?? null,
        retailer: m.source ?? domain,
        domain,
        url: m.link,
        imageUrl: m.thumbnail,
        price,
        currency,
        hasPrice: price !== null,
        sourceIcon: m.source_icon ?? null,
        isOfficial: OFFICIAL_DOMAINS.some(d => domain.includes(d)),
      };
    });

  // Merge inline_shopping_results — prices live here, not in visual_matches
  const shoppingResults = serpData.inline_shopping_results ?? [];
  console.log('inline_shopping_results count:', shoppingResults.length);
  console.log('sample shopping result:', JSON.stringify(shoppingResults?.[0], null, 2));

  shoppingResults.forEach(item => {
    if (!item.price || !item.link) return;

    const priceVal = typeof item.price === 'string'
      ? parseFloat(item.price.replace(/[^0-9.,]/g, '').replace(',', '.'))
      : item.price?.extracted_value ?? null;

    if (!priceVal) return;

    const currency = typeof item.price === 'string'
      ? (item.price.includes('₪') ? '₪' : item.price.includes('$') ? '$' : item.price.includes('£') ? '£' : '€')
      : item.price?.currency ?? '€';

    const existing = cards.find(c =>
      c.url === item.link ||
      (c.retailer && item.source &&
        c.retailer.toLowerCase().includes(item.source.toLowerCase()))
    );

    if (existing) {
      existing.price = priceVal;
      existing.currency = currency;
      existing.hasPrice = true;
    } else if (item.thumbnail && item.link) {
      const domain = (() => {
        try { return new URL(item.link).hostname.replace('www.', ''); } catch { return item.source ?? ''; }
      })();
      cards.push({
        title: item.title ?? null,
        retailer: item.source ?? domain,
        domain,
        url: item.link,
        imageUrl: item.thumbnail,
        price: priceVal,
        currency,
        hasPrice: true,
        sourceIcon: null,
        isOfficial: OFFICIAL_DOMAINS.some(d => domain.includes(d)),
      });
    }
  });

  // Sort: results with price first
  cards.sort((a, b) => {
    if (a.hasPrice && !b.hasPrice) return -1;
    if (!a.hasPrice && b.hasPrice) return 1;
    return 0;
  });

  // STEP E: Product name — prefer titles with color keywords for specificity
  const COLOR_KEYWORDS = [
    'black', 'white', 'red', 'blue', 'green', 'yellow', 'orange', 'purple',
    'pink', 'grey', 'gray', 'brown', 'beige', 'cream', 'navy', 'teal',
    'gold', 'silver', 'bronze', 'ivory', 'tan', 'khaki', 'olive',
    'noir', 'blanc', 'rouge', 'bleu', 'vert', 'jaune', 'rose', 'gris', 'marron',
    'bred', 'mocha', 'obsidian', 'sail', 'bone', 'cement', 'shadow',
    'university', 'royal', 'chicago', 'panda', 'dunk', 'infrared',
  ];
  function titleHasColor(title) {
    if (!title) return false;
    const lower = title.toLowerCase();
    return COLOR_KEYWORDS.some(c => lower.includes(c));
  }

  const kgTitle = serpData.knowledge_graph?.title ?? null;
  const colorMatch = visualMatches.find(m => titleHasColor(m.title));
  // For cards: prefer visual match with card number AND English name (best for eBay)
  const CARD_NUM_RE = /\b[A-Za-z]{0,3}\d{1,4}\s*\/\s*[A-Za-z]{0,3}\d{1,4}\b/;
  const FR_SIGNAL_RE = /\b(carte|pokémon carte|aube|crépuscul|destins|mascarade|équilibre|flammes|obsidiennes|tempête|étoiles|phyllali|dracaufeu|tortank|florizarre|ronflex|noctali|mentali|givrali|voltali|pyroli|aquali)\b/i;
  const EN_SIGNAL_RE = /\b(pokemon tcg|charizard|blastoise|venusaur|pikachu|mewtwo|mew|eevee|leafeon|snorlax|gengar|dragonite|lugia|rayquaza|garchomp|vaporeon|jolteon|flareon|umbreon|espeon|glaceon|sylveon|hidden fates|twilight|obsidian|paldea|scarlet|violet|silver tempest|crown zenith|astral|brilliant stars)\b/i;

  // Best: card number + English name
  const bestCardMatch = visualMatches.find(m => m.title && CARD_NUM_RE.test(m.title) && EN_SIGNAL_RE.test(m.title));
  // Good: English name (even without number)
  const englishMatch = visualMatches.find(m => m.title && EN_SIGNAL_RE.test(m.title));
  // OK: card number (even if French)
  const cardNumberMatch = visualMatches.find(m => m.title && CARD_NUM_RE.test(m.title) && !FR_SIGNAL_RE.test(m.title));
  // Fallback: any card number
  const anyCardNumberMatch = visualMatches.find(m => m.title && CARD_NUM_RE.test(m.title));

  const productName =
    (bestCardMatch?.title ?? null) ??
    (englishMatch?.title ?? null) ??
    (cardNumberMatch?.title ?? null) ??
    kgTitle ??
    (colorMatch?.title ?? null) ??
    (anyCardNumberMatch?.title ?? null) ??
    serpData.visual_matches?.[0]?.title ??
    null;

  // STEP F: Median price calculation
  const prices = cards
    .filter(c => c.price !== null)
    .map(c => c.price)
    .sort((a, b) => a - b);

  const medianPrice = prices.length > 0 ? prices[Math.floor(prices.length / 2)] : null;

  // Only return cards with a confirmed price
  const pricedCards = cards.filter(c => c.hasPrice);

  return {
    productName,
    cards: pricedCards,
    medianPrice,
    sourcesCount: pricedCards.length,
    pricesCount: prices.length,
    visualMatches: visualMatches.slice(0, 15), // for Pokemon vote system
  };
}

// ─── Scan feedback (thumbs up/down) ──────────────────────────────────────────
// ─── Test endpoint: check detected_objects from SerpApi Lens ──────────────────
app.get('/test/lens-objects', async (req, res) => {
  const imageUrl = req.query.url;
  if (!imageUrl) return res.status(400).json({ error: 'missing url param' });
  try {
    const params = new URLSearchParams({
      engine: 'google_lens',
      url: imageUrl,
      api_key: process.env.SERPAPI_KEY,
      hl: 'fr',
      country: 'fr',
    });
    const serpRes = await fetch('https://serpapi.com/search.json?' + params);
    const serpData = await serpRes.json();
    return res.json({
      keys: Object.keys(serpData),
      detected_objects: serpData.detected_objects ?? [],
      visual_matches_count: (serpData.visual_matches ?? []).length,
      visual_matches_titles: (serpData.visual_matches ?? []).slice(0, 5).map(m => m.title),
      knowledge_graph: serpData.knowledge_graph ?? null,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── Clear cache (dev/debug) ──────────────────────────────────────────────────
app.get('/cache/clear', (req, res) => {
  const size = _cache.size;
  _cache.clear();
  console.log(`[Lakkot] Cache cleared: ${size} entries`);
  res.json({ cleared: size });
});

// ─── Wishlist ─────────────────────────────────────────────────────────────────
app.post('/wishlist/add', async (req, res) => {
  const { token, productName, imageUrl, marketPrice, scanLogId } = req.body;
  if (!token) return res.status(401).json({ error: 'missing_token' });
  const { data: user } = await supabase.from('users').select('email').eq('token', token).single();
  if (!user) return res.status(401).json({ error: 'invalid_token' });
  await awaitScanLog(scanLogId);
  try {
    const { data, error } = await supabase.from('wishlists').insert({
      user_email: user.email,
      product_name: productName ?? null,
      image_url: imageUrl ?? null,
      market_price: marketPrice ?? null,
      scan_log_id: scanLogId ?? null,
    }).select('id').single();
    if (error) throw error;
    return res.json({ success: true, id: data.id });
  } catch (err) {
    console.error('[Lakkot] wishlist add error:', err.message);
    return res.status(500).json({ error: 'wishlist_add_failed' });
  }
});

app.post('/wishlist/remove', async (req, res) => {
  const { token, id } = req.body;
  if (!token || !id) return res.status(400).json({ error: 'missing_params' });
  const { data: user } = await supabase.from('users').select('email').eq('token', token).single();
  if (!user) return res.status(401).json({ error: 'invalid_token' });
  try {
    await supabase.from('wishlists').delete().eq('id', id).eq('user_email', user.email);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: 'wishlist_remove_failed' });
  }
});

app.get('/wishlist', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(401).json({ error: 'missing_token' });
  const { data: user } = await supabase.from('users').select('email').eq('token', token).single();
  if (!user) return res.status(401).json({ error: 'invalid_token' });
  const { data: items } = await supabase.from('wishlists').select('*').eq('user_email', user.email).order('created_at', { ascending: false });
  return res.json({ items: items ?? [] });
});

// ─── Cardmarket price via TCGdex ─────────────────────────────────────────────
app.post('/scan/cardmarket', async (req, res) => {
  const { cardName, cardNumber, setName, language } = req.body;
  if (!cardName) return res.status(400).json({ error: 'missing cardName' });
  try {
    // Map our language toggle to TCGdex path
    const langMap = { EN: 'en', FR: 'fr', JP: 'ja' };
    const tcgdexLang = langMap[language] || 'en';

    // For JP scans, look up the Japanese (katakana) name from POKEMON_NAMES.
    // The /v2/ja/ database requires a Japanese name to return useful matches —
    // searching with the English name returns almost nothing.
    let searchName = cardName;
    if (language === 'JP') {
      const lc = (cardName || '').toLowerCase().split(/\s+/)[0];
      const row = POKEMON_NAMES.find(r => r[0] === lc);
      if (row && row[2]) searchName = row[2];
    }

    // Extract the card number (first part before /)
    const num = cardNumber ? cardNumber.split('/')[0].trim() : '';

    // Search TCGdex by name. `set.name` is an EXACT-match filter on TCGdex's
    // own set label ("151"), so passing our noisy set string ("série 151",
    // "151 - Collection") zeroes out the results and silently drops the
    // Cardmarket box. The card number (localId) is what actually pins the
    // card, so treat set.name as a tiebreaker, not a hard constraint: run the
    // filtered search first, but if it returns nothing usable, retry by name
    // only and let the localId match carry it.
    const searchTcgdex = async (withSet) => {
      let url = `https://api.tcgdex.net/v2/${tcgdexLang}/cards?name=${encodeURIComponent(searchName)}`;
      if (withSet && setName && language !== 'JP') url += `&set.name=${encodeURIComponent(setName)}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const r = await fetch(url, { signal: ctrl.signal });
        const d = await r.json();
        return Array.isArray(d) ? d : [];
      } catch (_) {
        return [];
      } finally {
        clearTimeout(timer);
      }
    };

    const padNum = num ? num.padStart(3, '0') : '';
    const byNum = (arr) => (num ? arr.find(c => c.localId === padNum || c.localId === num) : null);

    // Attempt 1: name + set.name (when supplied). Attempt 2: name only.
    const hadSetFilter = Boolean(setName && language !== 'JP');
    let searchData = await searchTcgdex(true);
    let match = byNum(searchData);
    if (!match && hadSetFilter) {
      // Filtered search missed (bad/mismatched set label) — retry name-only.
      searchData = await searchTcgdex(false);
      match = byNum(searchData);
    }

    if ((!Array.isArray(searchData) || searchData.length === 0) && !match) {
      return res.json({ cardmarket: null });
    }

    // Fallback: first result if no number match
    if (!match) match = searchData[0];

    // Fetch full card data with pricing
    const ctrl2 = new AbortController();
    const timer2 = setTimeout(() => ctrl2.abort(), 5000);
    const cardRes = await fetch(`https://api.tcgdex.net/v2/${tcgdexLang}/cards/${match.id}`, { signal: ctrl2.signal });
    clearTimeout(timer2);
    const cardData = await cardRes.json();

    const cm = cardData.pricing?.cardmarket;
    if (!cm) {
      return res.json({ cardmarket: null });
    }

    // Pick the most reliable price reference.
    // For sparse markets (typical for JP variants), the "trend" can collapse to
    // the minimum listing (e.g. €0.02). avg30 — the 30-day average — is more
    // resistant to that, so prefer it when it's meaningfully higher than trend.
    const trend = cm.trend ?? null;
    const avg30 = cm['avg30'] ?? null;
    const avg7 = cm['avg7'] ?? null;
    const referencePrice = (avg30 != null && (trend == null || avg30 > trend * 2))
      ? avg30
      : trend;
    if (referencePrice == null || referencePrice <= 0) {
      return res.json({ cardmarket: null });
    }

    // 30-day trend percentage: how much the current trend deviates from the
    // 30-day average. Positive = rising, negative = falling. Rounded to 1
    // decimal — the front is not allowed to compute this to keep parity
    // between the web app and the future extension release.
    const trend30dPct = (trend != null && avg30 != null && avg30 > 0)
      ? Math.round(((trend - avg30) / avg30) * 1000) / 10
      : null;

    // TCGdex image field is a base URL without extension. Append /low.png
    // for the thumbnail (~200px, ~10-20 KB). Used by the Cardmarket box
    // UI so the user can visually verify the price matches THEIR card.
    // Null if TCGdex didn't attach an image (rare on modern sets, common
    // on very old / obscure promos).
    const imageBase = cardData?.image || null;
    const imageUrl = imageBase ? `${imageBase}/low.png` : null;

    return res.json({
      cardmarket: {
        trend: referencePrice,
        avg: cm.avg,
        low: cm.low,
        avg30: avg30,
        avg_7d: avg7,               // additive — 7-day average from TCGdex
        trend_30d_pct: trend30dPct, // additive — computed backend-side, 1 decimal
        image_url: imageUrl,
        // Cardmarket's /Cards/{idProduct} short URL is unreliable. Use the
        // advanced singles search — we add the localId from TCGdex (which carries
        // any leading zero) plus the set's TCGdex slug (e.g. "sv2a", "sv03.5") so
        // the right variant lands at or near the top of the results.
        url: (() => {
          const setSlug = cardData?.set?.id || '';
          const localId = cardData?.localId || (cardNumber || '').split('/')[0] || '';
          const terms = [cardName, localId, setSlug].filter(Boolean).join(' ').trim();
          return terms
            ? `https://www.cardmarket.com/en/Pokemon/Products/Singles?searchString=${encodeURIComponent(terms)}`
            : null;
        })(),
        updated: cm.updated,
      }
    });
  } catch (err) {
    console.warn('[Lakkot] Cardmarket fetch failed:', err.message);
    return res.json({ cardmarket: null });
  }
});

// ─── /card/history — price-evolution graph + recent-sales for lakkot.com ────
// Returns aggregated medians by bucket (day/week/month) + the top N most
// recent listings. Reads from ebay_sold_history, populated by
// upsertSoldHistory after every SerpApi scan. Web-only (extension ignores).
const _cardHistoryCache = new Map();
const CARD_HISTORY_TTL = 30 * 60 * 1000;
function cardHistoryCacheGet(key) {
  const entry = _cardHistoryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CARD_HISTORY_TTL) { _cardHistoryCache.delete(key); return null; }
  return entry.data;
}
function cardHistoryCacheSet(key, data) { _cardHistoryCache.set(key, { data, ts: Date.now() }); }

// Compute the trend label by comparing the median of the first 4 buckets vs
// the last 4 buckets. Returns null when fewer than 8 buckets are available.
function computeTrendLabel(chartData) {
  if (!Array.isArray(chartData) || chartData.length < 8) return null;
  const half = Math.floor(chartData.length / 2);
  const firstHalf = chartData.slice(0, Math.min(4, half));
  const lastHalf  = chartData.slice(-Math.min(4, half));
  const med = arr => {
    const sorted = arr.map(b => b.median_eur).filter(v => v != null).sort((a, b) => a - b);
    if (!sorted.length) return null;
    return sorted[Math.floor(sorted.length / 2)];
  };
  const before = med(firstHalf);
  const after  = med(lastHalf);
  if (before == null || after == null || before === 0) return null;
  const pctChange = (after - before) / before;
  if (pctChange >= 0.10) return 'rising';
  if (pctChange <= -0.10) return 'falling';
  return 'stable';
}

// ─── /scan/graded-prices — PSA 10 / PSA 9 comps for a raw card ────────────────
// Follow-up call: the front already showed the raw price; it now asks for the
// same card's graded resale medians. Two strict eBay Browse queries in parallel
// (PSA 10, PSA 9). No cache read/write (raw sold-history stays uncontaminated).
// Premium gate is OFF by default — flip GRADED_PRICES_PREMIUM_ONLY=true on Render
// to restrict to paid plans (30s, no deploy).
app.post('/scan/graded-prices', async (req, res) => {
  const { cardName, cardNumber, language, token } = req.body || {};
  if (!cardName) return res.status(400).json({ error: 'missing_card' });

  if (process.env.GRADED_PRICES_PREMIUM_ONLY === 'true') {
    const user = token
      ? (await supabase.from('users').select('plan').eq('token', token).single()).data
      : null;
    const paid = !!user && (user.plan === 'pro' || user.plan === 'power' || user.plan === 'seller');
    if (!paid) return res.status(403).json({ error: 'upgrade_required' });
  }

  try {
    const prices = await fetchGradedPrices({
      cardName,
      cardNumber: cardNumber || '',
      language: language || 'WORLD',
      getToken: getEbayOAuthToken,
      browse: fetchEbayBrowse,
    });
    return res.json(prices);   // { psa10: {...}, psa9: {...} }
  } catch (err) {
    console.error('[Lakkot] graded-prices error:', err.message);
    return res.status(500).json({ error: 'graded_prices_failed' });
  }
});

app.get('/card/history', async (req, res) => {
  const token       = (req.query.token || '').toString();
  const cardName    = (req.query.card_name || '').toString().trim();
  const cardNumber  = (req.query.card_number || '').toString().trim();
  const language    = (req.query.language || 'WORLD').toString();
  const bucket      = ['day', 'week', 'month'].includes((req.query.bucket || '').toString())
    ? req.query.bucket.toString() : 'week';
  const sinceDays   = Math.min(parseInt(req.query.since_days, 10) || 180, 365);
  const recentLimit = Math.min(parseInt(req.query.recent_limit, 10) || 20, 100);

  if (!token) return res.status(401).json({ error: 'token required' });
  if (!cardName || !cardNumber) return res.status(400).json({ error: 'card_name and card_number required' });

  const { data: user } = await supabase.from('users').select('id').eq('token', token).single();
  if (!user) return res.status(401).json({ error: 'invalid token' });

  const cacheKey = `${cardName}|${cardNumber}|${language}|${bucket}|${sinceDays}|${recentLimit}`;
  const cached = cardHistoryCacheGet(cacheKey);
  if (cached) return res.json(cached);

  const sinceIso = new Date(Date.now() - sinceDays * 86400000).toISOString();

  const { data: chartRows, error: chartErr } = await supabase.rpc('card_history_chart', {
    p_card_name:   cardName,
    p_card_number: cardNumber,
    p_language:    language,
    p_bucket:      bucket,
    p_since_iso:   sinceIso,
  });
  if (chartErr) console.warn('[Lakkot] /card/history chart RPC error:', chartErr.message);

  const { data: recentRows, error: recentErr } = await supabase
    .from('ebay_sold_history')
    .select('title, price_eur, sold_date, image_url, item_url, seller_country')
    .eq('card_name', cardName)
    .eq('card_number', cardNumber)
    .eq('language', language)
    .gte('sold_date', sinceIso)
    .order('sold_date', { ascending: false })
    .limit(recentLimit);
  if (recentErr) console.warn('[Lakkot] /card/history recent error:', recentErr.message);

  const { count: nTotal } = await supabase
    .from('ebay_sold_history')
    .select('id', { count: 'exact', head: true })
    .eq('card_name', cardName)
    .eq('card_number', cardNumber)
    .eq('language', language);
  const { data: firstSeenRow } = await supabase
    .from('ebay_sold_history')
    .select('sold_date')
    .eq('card_name', cardName)
    .eq('card_number', cardNumber)
    .eq('language', language)
    .order('sold_date', { ascending: true })
    .limit(1);

  const chartData = (chartRows || []).map(r => ({
    bucket_start: r.bucket_start,
    median_eur:   r.median_eur != null ? Math.round(r.median_eur * 100) / 100 : null,
    n:            r.n,
  }));

  const response = {
    card_name:    cardName,
    card_number:  cardNumber,
    language,
    chart_data:   chartData,
    recent_sales: recentRows || [],
    trend:        computeTrendLabel(chartData),
    first_seen:   firstSeenRow?.[0]?.sold_date ?? null,
    n_total:      nTotal ?? 0,
  };

  cardHistoryCacheSet(cacheKey, response);
  res.json(response);
});

// ─── Scan history per user ───────────────────────────────────────────────────
app.post('/scan/history', async (req, res) => {
  const { token, route } = req.body;
  if (!token) return res.status(400).json({ error: 'missing token' });
  const { data: user } = await supabase.from('users').select('email').eq('token', token).single();
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  try {
    let q = supabase
      .from('scan_logs')
      .select('id, created_at, image_url, cropped_image_url, product_name, market_price, asking_price, sold_price, ebay_sales_count, lang_toggle, route, result_type')
      .eq('user_email', user.email)
      .not('product_name', 'is', null);
    // Optional route filter — used by the extension to show only Gemini scans
    // in history when the Gemini toggle is on.
    if (typeof route === 'string' && route.trim()) q = q.eq('route', route.trim());
    const { data: scans } = await q
      .order('created_at', { ascending: false })
      .limit(50);
    return res.json({ history: scans ?? [] });
  } catch (err) {
    console.error('[Lakkot] history error:', err.message);
    return res.json({ history: [] });
  }
});

// ─── Record SOLD price for a scan (auto-captured when Whatnot SOLD banner fires) ─
app.post('/scan/sold', async (req, res) => {
  const { token, scanLogId, soldPrice } = req.body;
  if (!token || !scanLogId) return res.status(400).json({ error: 'missing token or scanLogId' });
  const { data: user } = await supabase.from('users').select('email').eq('token', token).single();
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  const price = soldPrice == null ? null : Number(soldPrice);
  if (price != null && (!Number.isFinite(price) || price < 0 || price > 999999)) {
    return res.status(400).json({ error: 'invalid soldPrice' });
  }
  await awaitScanLog(scanLogId);
  const { error } = await supabase
    .from('scan_logs')
    .update({ sold_price: price })
    .eq('id', scanLogId)
    .eq('user_email', user.email);
  if (error) {
    console.error('[Lakkot] /scan/sold update error:', error.message);
    return res.status(500).json({ error: 'update_failed' });
  }
  return res.json({ ok: true });
});

// ─── Re-price: same card query, different date range (no new scan) ───────────
app.post('/scan/reprice', async (req, res) => {
  const { query, language = 'WORLD', dateRange = 30 } = req.body;
  if (!query) return res.status(400).json({ error: 'missing query' });
  try {
    const result = await handleAnalyze({ imageBase64: '', streamTitle: query, sellerPrice: null, mode: 'cards', manualCardOverride: query, language, dateRange });
    const mp = result.market_price_usd ?? result.ebay_market_price ?? null;
    return res.json({
      market_price_usd: mp,
      ebay_sales_count: result.ebay_sales_count ?? 0,
      listings: result.listings ?? [],
      ebay_url: result.ebay_url ?? null,
      dateRange,
    });
  } catch (err) {
    console.error('[Lakkot] reprice error:', err.message);
    return res.json({ market_price_usd: null, ebay_sales_count: 0, listings: [], dateRange });
  }
});

app.post('/scan/feedback', async (req, res) => {
  const { scanLogId, feedback, reason } = req.body;
  if (!scanLogId || !['thumbs_up', 'thumbs_down'].includes(feedback)) {
    return res.status(400).json({ error: 'invalid_feedback' });
  }
  await awaitScanLog(scanLogId);
  try {
    // Always update the core feedback fields — works regardless of whether the
    // feedback_reason column has been added to scan_logs yet.
    await supabase.from('scan_logs')
      .update({ user_feedback: feedback, feedback_at: new Date().toISOString() })
      .eq('id', scanLogId);
    // Optionally store the reason in a separate update so a missing column
    // doesn't fail the whole feedback save.
    if (typeof reason === 'string' && reason.trim()) {
      const trimmed = reason.trim().slice(0, 2000);
      const { error: reasonErr } = await supabase.from('scan_logs')
        .update({ feedback_reason: trimmed }).eq('id', scanLogId);
      if (reasonErr) {
        console.warn('[Lakkot] feedback_reason save failed (column may not exist yet):', reasonErr.message);
      }
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[Lakkot] feedback error:', err.message);
    return res.status(500).json({ error: 'feedback_failed' });
  }
});

// ─── /scan/timing — client-measured end-to-end latency ───────────────────────
// The extension fires this fire-and-forget after a scan completes, reporting
// the TRUE user-perceived latency (trigger → result received): capture +
// upload + backend + download. Patched onto the existing scan_logs row so it
// sits beside the server-side timing_total_ms. The gap between the two is
// upload + network + any Render cold start.
app.post('/scan/timing', async (req, res) => {
  const { scanLogId, clientTotalMs } = req.body || {};
  if (!scanLogId || typeof clientTotalMs !== 'number' || clientTotalMs < 0) {
    return res.status(400).json({ error: 'invalid_timing' });
  }
  await awaitScanLog(scanLogId);
  try {
    const { error } = await supabase.from('scan_logs')
      .update({ client_total_ms: Math.round(clientTotalMs) })
      .eq('id', scanLogId);
    if (error) console.warn('[Lakkot] client timing save failed (column may not exist yet):', error.message);
    return res.json({ success: true });
  } catch (err) {
    console.error('[Lakkot] timing error:', err.message);
    return res.status(500).json({ error: 'timing_failed' });
  }
});

// ─── /scan/shortcut — iPhone Shortcuts entry point ───────────────────────────
// Same pipeline as /scan (type=unified), but returns a ready-to-display
// { title, body } so the Shortcut is just: screenshot → base64 → POST →
// Show Notification. Formatting lives here so we can change what the
// notification says without users reinstalling the Shortcut.
// Proxies to our own /scan over loopback rather than refactoring the
// ~1500-line unified handler. Always 200 so the Shortcut never errors out.
const SHORTCUT_CURRENCY_SYMBOLS = { EUR: '€', USD: '$', GBP: '£', '€': '€', '$': '$', '£': '£' };
function formatShortcutPrice(amount, currency) {
  if (amount == null || !isFinite(Number(amount))) return null;
  const sym = SHORTCUT_CURRENCY_SYMBOLS[currency] || currency || '€';
  const n = Number(amount);
  const str = n >= 100 ? Math.round(n).toString() : n.toFixed(2);
  return sym === '€' ? `${str} €` : `${sym}${str}`;
}

app.post('/scan/shortcut', async (req, res) => {
  const { imageBase64, language = 'WORLD', streamCurrency = 'EUR' } = req.body || {};
  // Pasted codes often carry a trailing newline/space (Shortcuts Text action,
  // Notes) — strip all whitespace so the users.token lookup still matches.
  const token = String(req.body?.token ?? '').replace(/\s+/g, '');
  const reply = (title, body, extra = {}) => res.json({ title, body, ...extra });

  if (!token) return reply('Lakkot', 'Code manquant — réinstalle le raccourci et colle ton code Lakkot.');
  if (!imageBase64) return reply('Lakkot', 'Pas d\'image reçue — vérifie l\'action Base64 Encode.');

  const { data: user } = await supabase.from('users').select('id').eq('token', token).single();
  if (!user) return reply('Lakkot', 'Code invalide — copie à nouveau ton code depuis l\'extension Lakkot.');

  let scan;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'unified', token, imageBase64, language, streamCurrency, client: 'ios-shortcut' }),
    });
    scan = await r.json();
  } catch (err) {
    console.error('[Lakkot shortcut] scan proxy error:', err.message);
    return reply('Lakkot', 'Erreur pendant le scan — réessaie dans quelques secondes.');
  }

  const t = scan?.type;
  if (t === 'LIMIT_REACHED') return reply('Lakkot', 'Quota de scans atteint — passe à un plan supérieur sur lakkot.com.', { type: t });
  if (t === 'UNSUPPORTED') return reply('Lakkot', scan.message || 'Produit non supporté pour l\'instant.', { type: t });

  let name = null, price = null, priceNote = '';
  if (t === 'CARD_RESULT') {
    const tags = [];
    if (scan.grading_company && scan.grade) tags.push(`${scan.grading_company} ${scan.grade}`);
    if (scan.card_language && scan.card_language !== 'en') tags.push(scan.card_language.toUpperCase());
    name = [scan.card_name, ...tags].filter(Boolean).join(' · ') || null;
    price = formatShortcutPrice(scan.market_price_usd ?? scan.ebay_market_price, 'USD');
    if (scan.graded_via === 'raw_fallback') priceNote = ' (prix carte raw)';
    if (scan.ebay_sales_count) priceNote += ` · ${scan.ebay_sales_count} ventes`;
  } else if (t === 'ESTIMATION_RESULT') {
    name = scan.display_title || scan.product_name;
    const mid = scan.market_price_median
      ?? (scan.market_price_min != null && scan.market_price_max != null ? (scan.market_price_min + scan.market_price_max) / 2 : null)
      ?? (scan.estimated_price_min != null && scan.estimated_price_max != null ? (scan.estimated_price_min + scan.estimated_price_max) / 2 : null);
    price = formatShortcutPrice(mid, scan.streamCurrency || streamCurrency);
    // Be explicit about what the number is: a median of real listings, or
    // Gemini's own price band when no reliable listing was found.
    const nListings = Array.isArray(scan.listings) ? scan.listings.length : 0;
    const fromListings = scan.market_price_median != null || (scan.market_price_min != null && scan.market_price_max != null);
    priceNote = fromListings ? (nListings ? ` · ${nListings} annonces` : '') : ' (estimation)';
  } else {
    name = scan?.productName;
    price = formatShortcutPrice(scan?.medianPrice, scan?.streamCurrency || streamCurrency);
  }

  // Compatibility: one published Shortcut posts here but still reads the raw
  // /scan fields (type → card_name / market_price_usd / card_language /
  // grading_company / grade / card_number, else productName / medianPrice)
  // instead of { title, body }, which left its notification empty. Expose
  // those fields too so both Shortcut versions display a result.
  const _num = v => (v == null || !isFinite(Number(v))) ? null : Math.round(Number(v) * 100) / 100;
  const _midEstimate = t === 'ESTIMATION_RESULT'
    ? (scan.market_price_median
        ?? (scan.market_price_min != null && scan.market_price_max != null ? (scan.market_price_min + scan.market_price_max) / 2 : null)
        ?? (scan.estimated_price_min != null && scan.estimated_price_max != null ? (scan.estimated_price_min + scan.estimated_price_max) / 2 : null))
    : null;
  const legacy = t === 'CARD_RESULT'
    ? {
        card_name:        scan.card_name ?? '-',
        card_number:      scan.card_number || '',
        market_price_usd: _num(scan.market_price_usd ?? scan.ebay_market_price) ?? '-',
        card_language:    scan.card_language ? String(scan.card_language).toUpperCase() : '-',
        grading_company:  scan.grading_company ?? '-',
        grade:            scan.grade ?? '-',
      }
    : {
        productName: (t === 'ESTIMATION_RESULT'
          ? [(scan.display_title || scan.product_name), priceNote.trim()].filter(Boolean).join(' ')
          : scan?.productName) || 'Produit non reconnu',
        medianPrice: _num(t === 'ESTIMATION_RESULT' ? _midEstimate : scan?.medianPrice) ?? '-',
      };

  if (!name && !price) return reply('Lakkot', 'Produit non reconnu — cadre mieux l\'objet et réessaie.', { type: t || null, ...legacy });
  return reply(name || 'Lakkot', price ? `Prix marché : ${price}${priceNote}` : 'Pas assez de ventes pour estimer un prix.', { type: t, scanLogId: scan.scanLogId ?? null, ...legacy });
});

// ─── /scan/gemini — experimental Gemini 3 Flash card path ────────────────────
// Takes the image, calls Gemini with grounded web search, maps the strict-JSON
// response into the existing CARD_RESULT shape so the current renderer handles
// it unchanged. No fallback to the standard pipeline — failures are shown honestly.
app.post('/scan/gemini', async (req, res) => {
  geminiHitCount++;
  geminiLastHit = new Date().toISOString();
  console.log('[Lakkot/Gemini] HIT #' + geminiHitCount, geminiLastHit, 'bodyKeys:', Object.keys(req.body || {}).join(','));

  // Wrap the entire handler so any unhandled rejection becomes a clean 500
  // instead of crashing the Node process (Express 4 does not auto-catch async
  // errors). Crashing the worker is what was returning 502 to the extension.
  try {
  // Extension's scan dispatcher sends the unified-scan body shape; we read the
  // image + asking price + the user's language toggle (for the scan_log row;
  // Gemini's own claimed language is unreliable for the schema's constraint).
  const { imageBase64, fullFrameBase64, askingPrice, sellerPrice, streamCurrency, streamTitle, language, token } = req.body || {};
  const ask = askingPrice ?? sellerPrice ?? null; // extension uses sellerPrice

  if (!token)       { geminiLastError = 'missing_token at ' + geminiLastHit;       return res.status(401).json({ error: 'missing_token' }); }
  if (!imageBase64) { geminiLastError = 'missing_image at ' + geminiLastHit;       return res.status(400).json({ error: 'missing_image' }); }
  if (!process.env.GEMINI_API_KEY) {
    console.error('[Lakkot/Gemini] GEMINI_API_KEY not set');
    geminiLastError = 'gemini_not_configured at ' + geminiLastHit;
    return res.status(500).json({ error: 'gemini_not_configured' });
  }

  // --- Quota: same shape as the unified scan path ---
  let user, userErr;
  try {
    const sel = await supabase
      .from('users')
      .select('id, email, name, plan, scan_count, scan_reset_at, scan_limit_override')
      .eq('token', token)
      .single();
    user = sel.data; userErr = sel.error;
  } catch (e) {
    console.error('[Lakkot/Gemini] supabase select threw:', e.message);
    geminiLastError = 'supabase_select_threw: ' + e.message + ' at ' + geminiLastHit;
    return res.status(503).json({ error: 'db_unavailable', detail: e.message });
  }
  if (userErr || !user) {
    geminiLastError = 'invalid_token (userErr=' + (userErr?.message || 'none') + ') at ' + geminiLastHit;
    return res.status(401).json({ error: 'invalid_token' });
  }

  const month = currentMonth();
  try {
    if (!user.scan_reset_at || user.scan_reset_at.slice(0, 7) !== month) {
      await supabase.from('users').update({ scan_count: 1, scan_reset_at: month }).eq('id', user.id);
      user.scan_count = 1;
    } else {
      await supabase.from('users').update({ scan_count: user.scan_count + 1 }).eq('id', user.id);
      user.scan_count += 1;
    }
  } catch (e) {
    console.error('[Lakkot/Gemini] supabase update threw:', e.message);
    geminiLastError = 'supabase_update_threw: ' + e.message + ' at ' + geminiLastHit;
    return res.status(503).json({ error: 'db_unavailable', detail: e.message });
  }
  const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
  const quota = { count: user.scan_count, remaining: Math.max(0, limit - user.scan_count), limit };
  if (user.scan_count > limit) {
    return res.json({ type: 'LIMIT_REACHED', quota });
  }

  // --- Call Gemini Flash ---
  // Auth via header (not URL query) so the key never appears in any URL log.
  // 25s timeout: Gemini Flash with grounded search can be slow; without a
  // timeout the request handler would hang indefinitely if Google stalls.
  // Model: 2.5-flash is the stable Flash model with grounded search support.
  // Override at deploy time with GEMINI_MODEL for testing newer previews
  // (e.g. gemini-3-flash-preview-MM-YYYY when available).
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  let parsed;
  let apiDiagnostic = null; // temp: surface API failures in the response for debugging
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify(buildGeminiRequest(imageBase64, 'image/jpeg')),
      signal: AbortSignal.timeout(55_000),  // bumped from 25s — the multi-step
                                            // grounded search (per-grade prices +
                                            // 12-month history) genuinely takes longer
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      console.error('[Lakkot/Gemini] API error', r.status, text.slice(0, 400));
      apiDiagnostic = { status: r.status, body: text.slice(0, 400), model };
      lastGeminiApiError = `HTTP ${r.status}: ${text.slice(0, 300)} @ ${new Date().toISOString()}`;
      parsed = { error: 'api_error' };
    } else {
      const data = await r.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      parsed = parseGeminiResponse(rawText);
      if (!rawText) {
        apiDiagnostic = { status: 200, body: '(empty text part)', model, raw: JSON.stringify(data).slice(0, 400) };
        lastGeminiApiError = `200 empty text part. raw=${JSON.stringify(data).slice(0, 300)} @ ${new Date().toISOString()}`;
      }
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      console.error('[Lakkot/Gemini] timeout after 55s');
      apiDiagnostic = { status: 0, body: 'timeout after 55s', model };
      lastGeminiApiError = `timeout 55s @ ${new Date().toISOString()}`;
    } else {
      console.error('[Lakkot/Gemini] fetch failed:', err.message);
      apiDiagnostic = { status: 0, body: 'fetch failed: ' + err.message, model };
      lastGeminiApiError = `fetch threw: ${err.message} @ ${new Date().toISOString()}`;
    }
    parsed = { error: 'api_error' };
  }

  // --- Map to CARD_RESULT and compute verdict ---
  const result = mapToCardResult(parsed);
  const mp = result.market_price;
  const verdict = computeVerdict(ask, mp);

  console.log(
    '[Lakkot/Gemini]',
    result.card_name || '(unidentified)',
    '| game:', result.card_game,
    '| eBay:', result.market_price, 'TCG:', result.tcg_player_price, 'PC:', result.cardmarket_price,
    '| verdict:', verdict,
  );

  let logId = null;
  let logScanError = null;
  try {
    logId = await logScan({
      userEmail: user.email, userName: user.name,
      domTitle: streamTitle ?? null,                       // seller's DOM listing title
      imageBase64: imageBase64 ?? null,                    // store the scanned image so the admin dashboard + scan history can show a thumbnail
      croppedImageBase64: null,
      route: 'gemini',
      productName: result.card_name,
      lensProductName: result.card_name,
      ebayQuery: null,
      resultType: result.card_name ? 'CARD_RESULT' : 'NO_DATA',
      marketPrice: mp,
      askingPrice: ask,
      verdict,
      sourcesCount: 0,
      ebaySalesCount: 0,
      lensMatches: [JSON.stringify(parsed).slice(0, 800)],
      lensSelected: result.card_name,
      langToggle: language || 'WORLD',                     // user's toggle, NOT Gemini's claimed language
      // Gemini omnibus route. Category from parsed.game (Pokemon/MTG/etc → 'Other').
      // Grading isn't run on this route today (Lens-route-only feature).
      productCategory: parsed && parsed.game === 'Pokemon' ? 'Pokemon' : 'Other',
      variant: 'Raw',
      gradingCompany: null,
      grade: null,
      matchType: mp ? 'raw' : 'none',
    });
  } catch (e) {
    console.error('[Lakkot/Gemini] logScan threw:', e.message);
    logScanError = e.message;
    // continue — we still want to return the result to the user
  }

  return res.json({
    type: result.card_name ? 'CARD_RESULT' : 'NO_DATA',
    ...result,
    asking_price: ask,
    stream_currency: streamCurrency || 'EUR',
    verdict,
    quota,
    scanLogId: logId,
    _geminiDiagnostic: apiDiagnostic, // temp: helps diagnose API failures from the response itself
    _logScanError: logScanError,      // temp: surface the logScan failure reason
    _geminiRaw: JSON.stringify(parsed).slice(0, 800), // temp: see Gemini's actual parsed output
  });
  } catch (err) {
    console.error('[Lakkot/Gemini] UNCAUGHT in handler:', err && err.stack ? err.stack : err);
    geminiLastError = 'uncaught: ' + (err && err.message || String(err)) + ' at ' + geminiLastHit;
    if (!res.headersSent) return res.status(500).json({ error: 'gemini_handler_threw', detail: err && err.message || String(err) });
  }
});

// Global process-level guards so an unhandled async error never takes the
// service down (which is what was returning 502 to clients).
process.on('unhandledRejection', (reason) => {
  console.error('[Lakkot] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Lakkot] uncaughtException:', err && err.stack ? err.stack : err);
});

// ─── /scan/gemini-stream — sub-6s perceived response ─────────────────────────
// Streams partial results via Server-Sent Events:
//   event: identity   — card identity (after ~2-3s vision call, no grounded search)
//   event: price      — one per source as it returns (ebay / tcgplayer / pricecharting)
//   event: done       — final merged scan_log id + quota
//   event: error      — fatal error in the pipeline (won't terminate price stream)
//
// Architecture: 1 identity call (no search) + 3 parallel price calls (each
// single-source grounded search) instead of 1 omnibus call. Faster identity,
// faster individual prices, progressive UI.
async function callGeminiText(prompt, withGrounding, timeoutMs) {
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify(buildTextOnlyRequest(prompt, withGrounding)),
    signal: AbortSignal.timeout(timeoutMs || 45_000),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('HTTP ' + r.status + ': ' + t.slice(0, 200));
  }
  const data = await r.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return parseGeminiResponse(rawText);
}

// Grade detection helper — used by the Lens route when the user has the
// "grading" feature flag toggled on. Returns { is_graded, company, grade } or
// { is_graded: false } on any error/timeout (fail-safe → treat as raw card).
async function callGeminiGradeDetect(imageBase64) {
  const model = process.env.GEMINI_GRADING_MODEL || 'gemini-3.1-flash-lite';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify(buildGradeDetectionRequest(imageBase64, 'image/jpeg')),
      signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) {
      console.warn('[Lakkot/grading] HTTP ' + r.status);
      return { is_graded: false };
    }
    const data = await r.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const parsed = parseGeminiResponse(rawText);
    if (parsed?.error) return { is_graded: false };
    return parsed;
  } catch (err) {
    console.warn('[Lakkot/grading] detection failed:', err.message);
    return { is_graded: false };
  }
}

// Product crop for iPhone Shortcut scans (see product-crop.js). Resolves to
// { base64, rect, source } or null (no product found, Gemini error, timeout).
// Never throws. The crop is always stored in scan_logs for review; the /scan
// handler additionally sends it to Lens when it is large enough
// (cropIsUsableForLens).
let cropObserveAttempts = 0;
let lastCropObserve = null;
let lastCropLens = null;   // last Shortcut scan: was the crop sent to Lens?
async function detectProductCrop(imageBase64) {
  cropObserveAttempts++;
  const _note = (outcome, detail) => { lastCropObserve = { at: new Date().toISOString(), outcome, ms: Date.now() - _s, detail: detail ?? null }; };
  const model = process.env.GEMINI_CROP_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const _s = Date.now();
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify(buildProductBoxRequest(imageBase64, 'image/jpeg')),
      signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      console.warn('[Lakkot/crop-observe] HTTP ' + r.status);
      _note('http_' + r.status, t.slice(0, 300));
      return null;
    }
    const data = await r.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const box = parseProductBox(parseGeminiResponse(rawText));
    if (!box) {
      console.log('[Lakkot/crop-observe] no product box (' + (Date.now() - _s) + 'ms)');
      _note('no_box', rawText.slice(0, 300) || JSON.stringify(data).slice(0, 300));
      return null;
    }
    const crop = await cropToBox(imageBase64, box);
    _note(crop ? 'cropped' : 'whole_image', crop ? { box, rect: crop.rect, source: crop.source } : { box });
    console.log('[Lakkot/crop-observe]', (Date.now() - _s) + 'ms', 'box:', JSON.stringify(box),
      crop ? `→ ${crop.rect.width}x${crop.rect.height} of ${crop.source.width}x${crop.source.height}` : '→ covers whole image, no crop stored');
    return crop;   // { base64, rect, source } or null
  } catch (err) {
    console.warn('[Lakkot/crop-observe] failed:', err.message);
    _note('threw', err.message);
    return null;
  }
}

async function callGeminiIdentity(imageBase64, timeoutMs) {
  // Identity model. We tried gemini-3.1-flash-lite + thinkingBudget=0 for
  // speed (~2-3s), but single-digit OCR errors on tight variants (e.g. 067 vs
  // 068) made it unreliable for high-stakes auction picks. Switched to
  // gemini-2.5-flash (more capable, proven OCR) WITH thinking enabled —
  // identification is the most critical step in the pipeline. Override via
  // GEMINI_IDENTITY_MODEL if regressing on speed.
  const model = process.env.GEMINI_IDENTITY_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify(buildIdentityRequest(imageBase64, 'image/jpeg')),
    signal: AbortSignal.timeout(timeoutMs || 20_000),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('HTTP ' + r.status + ': ' + t.slice(0, 200));
  }
  const data = await r.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return parseGeminiResponse(rawText);
}

// ─── StockX + GOAT Algolia helpers (sneaker pricing) ─────────────────────────
// Extracted from the existing /stockx endpoint so we can call them in parallel
// from the Gemini-stream pipeline when item_type=sneaker. Same Algolia indices,
// same keys. Returns { lowestAsk, lastSale, name, url } or null on no-hit/error.
async function fetchStockxPrice(query) {
  if (!query) return null;
  for (const host of ['xw7sbct9ad-dsn.algolia.net', 'xw7sbct9ad.algolia.net']) {
    try {
      const r = await fetch(`https://${host}/1/indexes/products/query`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Algolia-Application-Id': 'XW7SBCT9AD',
          'X-Algolia-API-Key': '6b5e76b49705eb9f51a06d3c82f7acee',
        },
        body: JSON.stringify({ params: `query=${encodeURIComponent(query)}&hitsPerPage=1` }),
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) continue;
      const d = await r.json();
      const hit = d?.hits?.[0];
      if (!hit) continue;
      const lowestAsk = hit?.market?.lowestAsk ?? hit?.lowest_ask ?? null;
      const lastSale  = hit?.market?.lastSale  ?? hit?.last_sale  ?? null;
      if (lowestAsk == null && lastSale == null) continue;
      return {
        lowestAsk, lastSale,
        name: hit.name ?? hit.title ?? null,
        url: hit.urlKey ? `https://stockx.com/${hit.urlKey}` : null,
      };
    } catch (e) { /* try next host */ }
  }
  return null;
}

async function fetchGoatPrice(query) {
  if (!query) return null;
  try {
    const r = await fetch('https://2fwotdvm2o-dsn.algolia.net/1/indexes/product_variants_v2/query', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Algolia-Application-Id': '2FWOTDVM2O',
        'X-Algolia-API-Key': 'ac96de6a3afb9236e994f9c3c9a5ab9d',
      },
      body: JSON.stringify({ params: `query=${encodeURIComponent(query)}&hitsPerPage=1` }),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const hit = d?.hits?.[0];
    if (!hit) return null;
    const lowestAsk = hit?.lowest_listing_price_cents != null ? hit.lowest_listing_price_cents / 100 : null;
    const lastSale  = hit?.last_sold_price_cents      != null ? hit.last_sold_price_cents / 100      : null;
    if (lowestAsk == null && lastSale == null) return null;
    return {
      lowestAsk, lastSale,
      name: hit.name ?? null,
      url: hit.slug ? `https://www.goat.com/sneakers/${hit.slug}` : null,
    };
  } catch (e) { return null; }
}

// Build the search string used for StockX/GOAT Algolia + eBay sneaker lookups.
// Style code is the most reliable single identifier (e.g. "DZ5485-612" is
// unambiguous), so prefer it. Else combine brand+model+colorway.
function buildSneakerQuery(identity) {
  if (!identity) return '';
  if (identity.style_code) return String(identity.style_code).trim();
  return [identity.brand, identity.model, identity.colorway].filter(Boolean).join(' ').trim();
}

app.post('/scan/gemini-stream', async (req, res) => {
  geminiHitCount++;
  geminiLastHit = new Date().toISOString();
  const t0 = Date.now();
  console.log('[Lakkot/Gemini-stream] HIT #' + geminiHitCount, geminiLastHit);

  // --- SSE headers (must be sent before first event) ---
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable proxy buffering
  res.flushHeaders?.();

  const sse = (event, dataObj) => {
    try {
      res.write('event: ' + event + '\n');
      res.write('data: ' + JSON.stringify(dataObj) + '\n\n');
    } catch (e) { /* client disconnected */ }
  };

  try {
    const { imageBase64, askingPrice, sellerPrice, streamCurrency, streamTitle, language, token } = req.body || {};
    const ask = askingPrice ?? sellerPrice ?? null;

    if (!token)       { sse('error', { error: 'missing_token' });           return res.end(); }
    if (!imageBase64) { sse('error', { error: 'missing_image' });           return res.end(); }
    if (!process.env.GEMINI_API_KEY) { sse('error', { error: 'gemini_not_configured' }); return res.end(); }

    // --- Quota (inline; mirrors /scan/gemini) ---
    const { data: user, error: userErr } = await supabase.from('users')
      .select('id, email, name, plan, scan_count, scan_reset_at, scan_limit_override')
      .eq('token', token).single();
    if (userErr || !user) { sse('error', { error: 'invalid_token' }); return res.end(); }
    const month = currentMonth();
    if (!user.scan_reset_at || user.scan_reset_at.slice(0, 7) !== month) {
      await supabase.from('users').update({ scan_count: 1, scan_reset_at: month }).eq('id', user.id);
      user.scan_count = 1;
    } else {
      await supabase.from('users').update({ scan_count: user.scan_count + 1 }).eq('id', user.id);
      user.scan_count += 1;
    }
    const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
    const quota = { count: user.scan_count, remaining: Math.max(0, limit - user.scan_count), limit };
    sse('quota', quota);
    if (user.scan_count > limit) { sse('error', { error: 'limit_reached', quota }); return res.end(); }

    // --- Stage 1: identity (no grounded search) ---
    let identity = null;
    const identityModel = process.env.GEMINI_IDENTITY_MODEL || 'gemini-2.5-flash';
    const identityT0 = Date.now();
    try {
      identity = await callGeminiIdentity(imageBase64, 35_000);
      console.log('[Lakkot/Gemini-stream] identity model=' + identityModel + ' took ' + (Date.now() - identityT0) + 'ms');
    } catch (e) {
      console.error('[Lakkot/Gemini-stream] identity failed:', e.message);
      sse('identity', { _engine: 'gemini', _geminiError: 'identity_failed', error: e.message });
      sse('done', { quota, scanLogId: null, ms: Date.now() - t0 });
      return res.end();
    }
    const mappedIdentity = mapIdentityToCardResult(identity);
    sse('identity', mappedIdentity);
    // Identity is "usable" if EITHER a card name OR a sneaker model came back.
    // Earlier check was card-only and broke the sneaker path entirely.
    const usableIdentity = mappedIdentity.card_name || mappedIdentity.model || mappedIdentity.brand;
    console.log('[Lakkot/Gemini-stream] identity at +' + (Date.now() - t0) + 'ms:',
      mappedIdentity.item_type || 'card', '→', usableIdentity);

    if (!usableIdentity) {
      // No usable identity → no point fetching prices
      sse('done', { quota, scanLogId: null, ms: Date.now() - t0 });
      // Log the failed-identification attempt async (don't block response)
      setImmediate(() => {
        logScan({
          userEmail: user.email, userName: user.name,
          domTitle: streamTitle ?? null, imageBase64,
          route: 'gemini-stream', productName: null, resultType: 'NO_DATA',
          marketPrice: null, askingPrice: ask, verdict: 'NO_DATA',
          lensMatches: [JSON.stringify(identity).slice(0, 800)],
          langToggle: language || 'WORLD',
          productCategory: null, variant: 'Raw', gradingCompany: null, grade: null, matchType: 'none',
        }).catch((err) => console.warn('[Lakkot/Gemini-stream] async log fail:', err.message));
      });
      return res.end();
    }

    // --- Stage 2: 3 parallel price calls ---
    // eBay: uses the REAL eBay Finding/Browse API (same as non-Gemini route),
    //       not Gemini grounded search. Direct catalog access = reliable sold
    //       price averages, sales count, listings, multi-market by language.
    // TCG & PriceCharting: still Gemini grounded search (no direct APIs).
    const merged = { ...mappedIdentity };
    const runPrice = async (sourceName, prompt, mapper) => {
      const tStart = Date.now();
      try {
        const parsed = await callGeminiText(prompt, true, 45_000);
        const mapped = mapper(parsed);
        Object.assign(merged, mapped);
        const elapsed = Date.now() - tStart;
        sse('price', { source: sourceName, ...mapped, _ms: elapsed });
        console.log('[Lakkot/Gemini-stream] ' + sourceName + ' at +' + (Date.now() - t0) + 'ms (' + elapsed + 'ms call)');
      } catch (e) {
        console.error('[Lakkot/Gemini-stream] ' + sourceName + ' failed:', e.message);
        sse('price', { source: sourceName, error: e.message });
      }
    };
    const runEbayApi = async () => {
      const tStart = Date.now();
      try {
        // Build an `item` shape compatible with handleCard (the non-Gemini
        // helper). handleCard already has the proven retry cascade: if the
        // strict query returns 0 sold listings, it falls back to broader
        // queries (name+number, name+pokemon-card, number+pokemon-card) and
        // keeps the best one. It also caches by card key.
        const item = {
          item_type:   'card',
          card_name:   identity.card_name_en || identity.card_name || '',
          card_number: identity.card_number || '',
          set_name:    identity.set_name_en || identity.set_name || '',
          condition:   'Near Mint',
          condition_score: 85,
          confidence:  100,
          ebay_search: undefined, // let buildSearchQuery construct it from name+number
        };
        const cardLang = identity.language || language || 'WORLD';
        let result = await handleCard(item, ask, cardLang, 90);

        // JP-specific fallback: if still 0 sales after handleCard's retries,
        // try the same query with " japanese" appended. JP listings on eBay
        // are usually tagged that way in the title; including the word filters
        // out the English-name collisions and surfaces the few JP sellers.
        if ((!result.ebay_sales_count || result.ebay_sales_count === 0) && cardLang === 'JP') {
          const jpItem = { ...item, ebay_search: `${item.card_name} ${item.card_number} japanese`.trim() };
          try {
            const jpResult = await handleCard(jpItem, ask, cardLang, 90);
            if (jpResult.ebay_sales_count > 0) {
              console.log('[Lakkot/Gemini-stream] ebay JP-fallback hit:', jpResult.ebay_sales_count, 'sales');
              result = jpResult;
            }
          } catch (_) {}
        }

        const mapped = {
          ebay_market_price: result.market_price_usd ?? null,
          market_price:      result.market_price_usd ?? null,
          market_price_usd:  result.market_price_usd ?? null,
          ebay_url:          result.ebay_url ?? null,
          ebay_sales_count:  result.ebay_sales_count ?? 0,
          listings:          result.listings ?? [],
        };
        Object.assign(merged, mapped);
        const elapsed = Date.now() - tStart;
        sse('price', { source: 'ebay', ...mapped, _ms: elapsed });
        console.log('[Lakkot/Gemini-stream] ebay (REAL API) at +' + (Date.now() - t0) + 'ms (' + elapsed + 'ms) — sales:', mapped.ebay_sales_count, '| avg:', mapped.ebay_market_price);
      } catch (e) {
        console.error('[Lakkot/Gemini-stream] ebay (REAL API) failed:', e.message);
        sse('price', { source: 'ebay', error: e.message });
      }
    };
    // ─── Sneaker price runners (StockX + GOAT Algolia, direct APIs) ─────────
    // Reuses the tcg_*/cardmarket_* field slots so the existing renderer
    // works as-is (spinners, "—", click-through). Sidepanel relabels the
    // slot headers when item_type=sneaker.
    const sneakerQuery = buildSneakerQuery(identity);
    // StockX + GOAT via Gemini grounded search (Algolia keys are dead — silently
    // empty / 403). Each call hits the source's public site through Gemini's
    // search and extracts last-sale > lowest-ask.
    const runStockx = async () => {
      const tStart = Date.now();
      try {
        const parsed = await callGeminiText(buildStockxPrompt(identity), true, 45_000);
        const mapped = mapStockxToCardResult(parsed);
        Object.assign(merged, mapped);
        const elapsed = Date.now() - tStart;
        sse('price', { source: 'stockx', ...mapped, _ms: elapsed });
        console.log('[Lakkot/Gemini-stream] stockx at +' + (Date.now() - t0) + 'ms (' + elapsed + 'ms) — price:', mapped.tcg_market_price);
      } catch (e) {
        console.error('[Lakkot/Gemini-stream] stockx failed:', e.message);
        sse('price', { source: 'stockx', error: e.message });
      }
    };
    const runGoat = async () => {
      const tStart = Date.now();
      try {
        const parsed = await callGeminiText(buildGoatPrompt(identity), true, 45_000);
        const mapped = mapGoatToCardResult(parsed);
        Object.assign(merged, mapped);
        const elapsed = Date.now() - tStart;
        sse('price', { source: 'goat', ...mapped, _ms: elapsed });
        console.log('[Lakkot/Gemini-stream] goat at +' + (Date.now() - t0) + 'ms (' + elapsed + 'ms) — price:', mapped.cardmarket_price);
      } catch (e) {
        console.error('[Lakkot/Gemini-stream] goat failed:', e.message);
        sse('price', { source: 'goat', error: e.message });
      }
    };
    // For sneakers we also do an eBay search, but the query/shape is different
    // (brand + model + style_code, not card_name + card_number).
    const runEbayApiSneaker = async () => {
      const tStart = Date.now();
      try {
        const item = {
          item_type: 'sneaker',
          card_name: [identity.brand, identity.model].filter(Boolean).join(' '),
          card_number: identity.style_code || '',
          set_name: identity.colorway || '',
          condition: 'Near Mint',
          condition_score: 85,
          confidence: 100,
          ebay_search: sneakerQuery,
        };
        const result = await handleCard(item, ask, 'WORLD', 90);
        const mapped = {
          ebay_market_price: result.market_price_usd ?? null,
          market_price:      result.market_price_usd ?? null,
          market_price_usd:  result.market_price_usd ?? null,
          ebay_url:          result.ebay_url ?? null,
          ebay_sales_count:  result.ebay_sales_count ?? 0,
          listings:          result.listings ?? [],
        };
        Object.assign(merged, mapped);
        const elapsed = Date.now() - tStart;
        sse('price', { source: 'ebay', ...mapped, _ms: elapsed });
        console.log('[Lakkot/Gemini-stream] ebay (sneaker) at +' + (Date.now() - t0) + 'ms (' + elapsed + 'ms) — sales:', mapped.ebay_sales_count, '| avg:', mapped.ebay_market_price);
      } catch (e) {
        console.error('[Lakkot/Gemini-stream] ebay (sneaker) failed:', e.message);
        sse('price', { source: 'ebay', error: e.message });
      }
    };

    // ─── Compare-on-the-web listings (sneakers/other only) ──────────────────
    // Same data SerpAPI google_shopping returns for the non-Gemini Lens path:
    // 5-8 retailer cards (image/title/price/source-icon) below the headline
    // price slots. Reuses the existing renderer in finalizeWebResult.
    // Skipped for cards — eBay/TCG/PC already cover the card marketplace.
    const runShoppingListings = async () => {
      const tStart = Date.now();
      try {
        const query = mappedIdentity.item_type === 'sneaker'
          ? buildSneakerQuery(identity)
          : (identity.card_name_en || identity.card_name || '');
        if (!query || !process.env.SERPAPI_KEY) {
          sse('listings', { cards: [], medianPrice: null, totalFound: 0 });
          return;
        }
        const result = await handleGoogleShopping(query);
        const elapsed = Date.now() - tStart;
        sse('listings', {
          cards: result.cards || [],
          medianPrice: result.medianPrice ?? null,
          totalFound: result.totalFound ?? 0,
          _ms: elapsed,
        });
        // Stash on merged so the final scan_log + verdict have access
        merged.shopping_cards = result.cards || [];
        merged.shopping_median = result.medianPrice ?? null;
        console.log('[Lakkot/Gemini-stream] shopping at +' + (Date.now() - t0) + 'ms (' + elapsed + 'ms) — found:', (result.cards || []).length, '| median:', result.medianPrice);
      } catch (e) {
        console.error('[Lakkot/Gemini-stream] shopping failed:', e.message);
        sse('listings', { error: e.message });
      }
    };

    // ─── Route by item_type ─────────────────────────────────────────────────
    if (mappedIdentity.item_type === 'sneaker') {
      await Promise.allSettled([
        runEbayApiSneaker(),
        runStockx(),
        runGoat(),
        runShoppingListings(),
      ]);
    } else {
      // Default: card. Three parallel calls: real eBay API + TCG + PC grounded.
      await Promise.allSettled([
        runEbayApi(),
        runPrice('tcgplayer',     buildTcgplayerPricePrompt(identity),    mapTcgplayerPriceToCardResult),
        runPrice('pricecharting', buildPriceChartingPrompt(identity),     mapPriceChartingToCardResult),
      ]);
    }

    // --- Compute final verdict ---
    // Source priority: eBay (live marketplace) → PriceCharting (catalog).
    // The fallback handles Japanese cards, where eBay's sold-listing data is
    // typically too thin to average. Mirrors the client-side verdict logic
    // so the logged verdict always matches what the user sees in the panel.
    const mp = (merged.ebay_market_price && merged.ebay_market_price > 0 ? merged.ebay_market_price : null)
            ?? (merged.pricecharting_price && merged.pricecharting_price > 0 ? merged.pricecharting_price : null)
            ?? (merged.cardmarket_price && merged.cardmarket_price > 0 ? merged.cardmarket_price : null);
    const verdict = computeVerdict(ask, mp);

    // --- Log row INSERT (fast: ~50-150ms) — must complete before `done` so
    //     the client has a scanLogId to attach feedback to. Image upload
    //     happens asynchronously below to keep this off the critical path. ---
    let scanLogId = null;
    // For sneakers product_name is "{brand} {model}", for cards it's card_name.
    const displayName = merged.card_name
      || [merged.brand, merged.model].filter(Boolean).join(' ')
      || null;
    try {
      const { data: logRow, error: insertErr } = await supabase.from('scan_logs').insert({
        user_email: user.email,
        user_name: user.name,
        dom_title: streamTitle ?? null,
        image_url: null, // patched async after response (see setImmediate below)
        route: 'gemini-stream',
        product_name: displayName,
        lens_product_name: displayName,
        result_type: 'CARD_RESULT',
        market_price: mp,
        asking_price: ask,
        verdict,
        sources_count: 0,
        ebay_sales_count: 0,
        lens_matches: [JSON.stringify({ identity, merged }).slice(0, 1200)],
        lens_selected: displayName,
        lang_toggle: language || 'WORLD',
        // Gemini-stream route doesn't run grading detection (yet) — it's a
        // Lens-route-only feature today. category is derived from identity.
        product_category: mappedIdentity.item_type === 'sneaker' ? 'Other'
          : (mappedIdentity.card_game === 'Pokemon' ? 'Pokemon' : 'Other'),
        variant:         'Raw',
        grading_company: null,
        grade:           null,
        match_type:      'raw',
      }).select('id').single();
      if (insertErr) {
        console.warn('[Lakkot/Gemini-stream] log insert failed:', insertErr.message);
        lastLogScanError = 'gemini-stream @ ' + new Date().toISOString() + ' insert: ' + insertErr.message;
      }
      scanLogId = logRow?.id ?? null;
    } catch (e) {
      console.warn('[Lakkot/Gemini-stream] log insert threw:', e.message);
      lastLogScanError = 'gemini-stream @ ' + new Date().toISOString() + ' threw: ' + e.message;
    }

    sse('done', { quota, verdict, asking_price: ask, stream_currency: streamCurrency || 'EUR', scanLogId, ms: Date.now() - t0 });
    res.end();

    // --- Async image upload — patches the row with image_url after response.
    //     Keeps the slow Supabase Storage write off the user-visible path. ---
    if (scanLogId && imageBase64) {
      setImmediate(async () => {
        try {
          const buf = Buffer.from(imageBase64, 'base64');
          const fileName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jpg`;
          const { data: up, error: upErr } = await supabase.storage
            .from('scan-images').upload(fileName, buf, { contentType: 'image/jpeg', upsert: false });
          if (upErr) { console.warn('[Lakkot/Gemini-stream] image upload fail:', upErr.message); return; }
          const { data: urlData } = supabase.storage.from('scan-images').getPublicUrl(fileName);
          const publicUrl = urlData?.publicUrl ?? null;
          if (publicUrl) {
            await supabase.from('scan_logs').update({ image_url: publicUrl }).eq('id', scanLogId);
          }
        } catch (err) {
          console.warn('[Lakkot/Gemini-stream] image patch threw:', err.message);
        }
      });
    }
  } catch (err) {
    console.error('[Lakkot/Gemini-stream] UNCAUGHT:', err && err.stack || err);
    geminiLastError = 'stream_uncaught: ' + (err && err.message);
    try { sse('error', { error: 'pipeline_failed', detail: err && err.message }); } catch (_) {}
    try { res.end(); } catch (_) {}
  }
});

app.post('/scan', async (req, res) => {
  const { token, type, ...params } = req.body;

  // Request-scoped scan timing. The unified branch populates this; the
  // nested logScan() below reads it via closure so we don't have to thread
  // it through ~10 logScan call sites. Null for non-unified scans.
  let _scanTimings = null;
  // iPhone Shortcut scans only: promise of the product crop (see
  // detectProductCrop) → { base64, rect, source } | null. Read by the
  // background log writer, and by the Lens step when the crop is used.
  let _obsCropPromise = null;

  // match_listings: vision matching — does not consume quota
  if (type === 'match_listings') {
    try {
      const result = await handleMatchListings(params);
      return res.json(result);
    } catch (err) {
      console.error('[Yamo] match_listings error:', err.message);
      return res.json({ matchIndices: [] });
    }
  }

  // ─── Scan logging helper ──────────────────────────────────────────────────
  // Non-blocking: returns the row id immediately and writes the row (plus the
  // image uploads) in the background, so the user never waits on Supabase
  // Storage before seeing a price. Call sites keep `await logScan(...)` —
  // awaiting a plain string is a no-op. Timings are snapshotted NOW, at the
  // moment the result is ready, not when the background insert lands.
  function logScan(args) {
    const id = crypto.randomUUID();
    const timingSnap = _scanTimings
      ? { ..._scanTimings, totalMs: Date.now() - _scanTimings.t0 }
      : null;
    const p = _writeScanLog(id, timingSnap, args).finally(() => _pendingScanLogs.delete(id));
    _pendingScanLogs.set(id, p);
    return id;
  }
  async function _writeScanLog(_logId, _scanTimings, { userEmail, userName, platform, domTitle, imageBase64, croppedImageBase64, route, productName, lensProductName, ebayQuery, shoppingQuery, resultType, marketPrice, askingPrice, verdict, sourcesCount, ebaySalesCount, lensMatches, lensSelected, ebayResults, langToggle, country, productCategory, variant, gradingCompany, grade, matchType, promoEnabled, multiSetEnabled, listingsCount, listingsSource, priceSource, listingsJson, coinsQueryLevel, coinsSalesCount, coinsSerpapiCalls, sportsQueryLevel, sportsSalesCount, sportsSerpapiCalls, sportsScope, sportsIdConfidence, sportsLensTitlesCount }) {
    try {
      // Shortcut scans: store the product crop next to the original (whether
      // or not it was large enough to be sent to Lens).
      if (!croppedImageBase64 && imageBase64 && _obsCropPromise) croppedImageBase64 = (await _obsCropPromise)?.base64 ?? null;
      // Upload original + cropped image to Supabase Storage, in parallel
      const _upload = async (b64, suffix) => {
        if (!b64) return null;
        const buf = Buffer.from(b64, 'base64');
        const fileName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}${suffix}.jpg`;
        const { data: uploadData, error: uploadErr } = await supabase.storage
          .from('scan-images')
          .upload(fileName, buf, { contentType: 'image/jpeg', upsert: false });
        if (uploadErr || !uploadData) return null;
        const { data: urlData } = supabase.storage.from('scan-images').getPublicUrl(fileName);
        return urlData?.publicUrl ?? null;
      };
      const [imageUrl, croppedImageUrl] = await Promise.all([
        _upload(imageBase64, '').catch(() => null),
        _upload(croppedImageBase64, '-crop').catch(() => null),
      ]);
      // Insert log
      const { data: logData, error: insertErr } = await supabase.from('scan_logs').insert({
        id: _logId,
        user_email: userEmail ?? null,
        user_name: userName ?? null,
        platform: platform ?? null,
        dom_title: domTitle ?? null,
        image_url: imageUrl,
        cropped_image_url: croppedImageUrl,
        route: route ?? null,
        product_name: productName ?? null,
        lens_product_name: lensProductName ?? null,
        ebay_query: ebayQuery ?? null,
      shopping_query: shoppingQuery ?? null,
      country: country ?? null,
      promo_enabled: promoEnabled ?? null,
      multi_set_enabled: multiSetEnabled ?? null,
      // Per-scan timing (unified scans only). _scanTimings here is the
      // snapshot taken by logScan() when the result was ready, so
      // timing_total_ms = time until the response could be sent.
      timing_total_ms:    _scanTimings ? _scanTimings.totalMs : null,
      timing_lens_ms:     _scanTimings ? (_scanTimings.lensMs     || null) : null,
      timing_grade_ms:    _scanTimings ? (_scanTimings.gradeMs    || null) : null,
      timing_ebay_ms:     _scanTimings ? (_scanTimings.ebayMs     || null) : null,
      timing_shopping_ms: _scanTimings ? (_scanTimings.shoppingMs || null) : null,
      serpapi_calls:      _scanTimings ? (_scanTimings.serpApiCalls ?? null) : null,
      ebay_source:        _scanTimings ? (_scanTimings.ebaySource    ?? null) : null,
        result_type: resultType ?? null,
        market_price: marketPrice ?? null,
        asking_price: askingPrice ?? null,
        verdict: verdict ?? null,
        sources_count: sourcesCount ?? 0,
        ebay_sales_count: ebaySalesCount ?? 0,
        lens_matches: lensMatches ?? null,
        lens_selected: lensSelected ?? null,
        ebay_results: ebayResults ?? null,
        lang_toggle: langToggle ?? null,
        // New columns for audit/test (added 2026-05-18). All nullable.
        product_category: productCategory ?? null,
        variant:          variant ?? null,
        grading_company:  gradingCompany ?? null,
        grade:            grade ?? null,
        match_type:       matchType ?? null,
        // v2 Gemini listings enrichment columns (added by Lovable SQL
        // migration 2026-07-17). Only written on the Gemini Vision route
        // so that scans predating the migration don't hit "column does
        // not exist" errors — TCG/sneaker inserts stay identical to what
        // shipped before this file existed.
        ...(route === 'gemini-vision' ? {
          pipeline:        'gemini',
          listings_count:  listingsCount ?? null,
          listings_source: listingsSource ?? null,
          price_source:    priceSource ?? null,
          listings_json:   listingsJson ?? null,
          // Coins-pipeline diagnostics. Nested spread so we ONLY set the
          // three columns when the coins pipeline actually ran — a stray
          // "column coins_query_level does not exist" won't blow up
          // non-coin gemini scans before Lovable has run the migration.
          ...(coinsQueryLevel != null ? {
            coins_query_level:    coinsQueryLevel,
            coins_sales_count:    coinsSalesCount ?? null,
            coins_serpapi_calls:  coinsSerpapiCalls ?? null,
          } : {}),
          // Sports-cards-pipeline diagnostics. Same "nested-spread when set"
          // pattern as coins so a scan predating the migration doesn't hit
          // "column does not exist". The hybrid-validation signal is the
          // pair (lens_titles_count, id_confidence): comparing rows where
          // titles were rich vs empty tells us whether the Lens→Gemini
          // hybrid architecture actually helps identification quality.
          ...(sportsQueryLevel != null || sportsIdConfidence != null || sportsLensTitlesCount != null ? {
            sports_query_level:      sportsQueryLevel ?? null,
            sports_sales_count:      sportsSalesCount ?? null,
            sports_serpapi_calls:    sportsSerpapiCalls ?? null,
            sports_scope:            sportsScope ?? null,
            sports_id_confidence:    sportsIdConfidence ?? null,
            sports_lens_titles_count: sportsLensTitlesCount ?? null,
          } : {}),
        } : {}),
      }).select('id').single();
      if (insertErr) {
        console.warn('[Lakkot] scan log insert error:', insertErr.message, '| details:', insertErr.details || '');
        lastLogScanError = (route || '?') + ' @ ' + new Date().toISOString() + ' insert: ' + insertErr.message + (insertErr.details ? ' | ' + insertErr.details : '');
      }
      return insertErr ? null : (logData?.id ?? _logId);
    } catch (err) {
      console.warn('[Lakkot] scan log failed:', err.message);
      lastLogScanError = (route || '?') + ' @ ' + new Date().toISOString() + ': ' + err.message;
      return null;
    }
  }

  // unified: auto-detect item type and route to correct pricing pipeline
  if (type === 'unified') {
    // Track quota via consume_scan RPC — single source of truth shared with
    // the Lovable scan-proxy (web) so web + extension never double-count.
    // RPC handles: free_scans_used (lifetime, 20), monthly_scans_used (pro/
    // power), topup_balance (overflow). See spec from Lovable migration
    // 2026-06-16. Falls back to allowing the scan if RPC errors — we never
    // block a paying user because of a transient backend issue.
    let quota = null;
    let scanUser = null;
    // Resolves to the quota object. Started right after consume_scan and
    // awaited AFTER Lens (which takes seconds), so the counters re-read
    // never delays the scan itself.
    let quotaPromise = null;
    const _preludeT0 = Date.now();
    if (token) {
      // User lookup and consume_scan run in parallel — the RPC only needs the
      // token. Its result is ignored when the token matches no user (same as
      // before, when the RPC wasn't called at all in that case).
      const [{ data: user }, { data: rpcResult, error: rpcError }] = await Promise.all([
        supabase
          .from('users')
          .select('id, email, name, plan, scan_limit_override')
          .eq('token', token)
          .single(),
        supabase.rpc('consume_scan', { _token: token })
          .then(r => r, e => ({ data: null, error: e })),
      ]);
      scanUser = user;
      if (user?.email) pptScanCtx.enterWith({ email: user.email }); // test accounts only, see applyPptPrice
      if (user) {
        // RPC expects _token (uuid), not p_user_id — verified via PGRST202
        // "Could not find the function public.consume_scan(p_user_id)".
        // The old param name caused silent fail-open: every scan bypassed
        // the counter, leaving pro users unlimited and free users past 20.
        if (rpcError) {
          console.warn('[Lakkot] consume_scan RPC error:', rpcError.message, '— fail-open (allowing scan)');
        } else if (rpcResult && (rpcResult.blocked === true || rpcResult.allowed === false)) {
          // RPC says blocked — surface the reason so the client can show the
          // right CTA (Free → upgrade; Pro/Power → top-up + upgrade-to-Power).
          const planLimit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
          return res.json({
            type: 'LIMIT_REACHED',
            reason: rpcResult.reason || 'quota_exhausted',
            plan: user.plan,
            quota: rpcResult.quota || { count: planLimit, remaining: 0, limit: planLimit },
          });
        }

        // After the RPC mutation, re-read the user's counters to build a
        // quota object that's always consistent regardless of what the RPC
        // returns. Extension (old code) reads quota.remaining + quota.limit
        // for display; need real numbers, not nulls.
        quotaPromise = (async () => {
          const { data: updated } = await supabase
            .from('users')
            .select('plan, free_scans_used, monthly_scans_used, topup_balance, scan_limit_override')
            .eq('id', user.id)
            .single();
          const planLimit = (updated?.scan_limit_override) ?? (PLAN_LIMITS[updated?.plan] ?? PLAN_LIMITS.free);
          const used = (updated?.plan === 'free')
            ? (updated?.free_scans_used ?? 0)
            : (updated?.monthly_scans_used ?? 0);
          const topup = updated?.topup_balance ?? 0;
          return {
            count:          used,
            limit:          planLimit,
            remaining:      Math.max(0, planLimit - used) + topup,
            plan_remaining: Math.max(0, planLimit - used),
            topup_balance:  topup,
            plan:           updated?.plan ?? user.plan,
          };
        })().catch(e => { console.warn('[Lakkot] quota re-read failed:', e.message); return null; });
      }
    }
    console.log('[Lakkot/timing] prelude (auth+quota) ms:', Date.now() - _preludeT0);

    try {
      let { imageBase64, fullFrameBase64, streamTitle, sellerPrice, language = 'WORLD', streamCurrency = 'EUR', cropCenter = false, dateRange = 30, country = null, multiSetEnabled = false, promoEnabled = false, client = null } = params;
      // If client sent a full frame (scan zone active), use it as the original for logging
      // imageBase64 = the zone-cropped image (what Lens/eBay sees)
      // fullFrameBase64 = the full stream frame (for QA)
      const originalImageBase64 = fullFrameBase64 || imageBase64;
      // Shortcut screenshots are full-screen with no scan zone. Ask Gemini
      // where the product is and store that crop next to the original so the
      // framing can be reviewed (admin "Avant / Après"). Disable with
      // SHORTCUT_CROP_OBSERVE=false. Whether Lens receives this crop is decided
      // in the Lens step below.
      if (client === 'ios-shortcut' && imageBase64 && !fullFrameBase64
          && process.env.GEMINI_API_KEY && process.env.SHORTCUT_CROP_OBSERVE !== 'false') {
        _obsCropPromise = detectProductCrop(imageBase64);
      }
      const rawTitle = (streamTitle ?? '').trim();
      const hasTitle = rawTitle.length > 3 && !isFakeTitle(rawTitle);
      // If zone crop was done client-side, imageBase64 is already cropped
      let croppedImageBase64 = fullFrameBase64 ? imageBase64 : null;
      const hasZone = !!fullFrameBase64; // scan zone is active

      // Centre crop: crop to center 50% of image for better card recognition
      if (cropCenter && imageBase64) {
        try {
          const buf = Buffer.from(imageBase64, 'base64');
          const meta = await sharp(buf).metadata();
          const w = meta.width, h = meta.height;
          const cropW = Math.round(w * 0.5);
          const cropH = Math.round(h * 0.5);
          const left = Math.round((w - cropW) / 2);
          const top = Math.round((h - cropH) / 2);
          const cropped = await sharp(buf).extract({ left, top, width: cropW, height: cropH }).jpeg().toBuffer();
          croppedImageBase64 = cropped.toString('base64');
          imageBase64 = croppedImageBase64;
          console.log(`[Lakkot] Centre crop: ${w}x${h} → ${cropW}x${cropH}`);
        } catch (cropErr) {
          console.warn('[Lakkot] Centre crop failed:', cropErr.message);
        }
      }

      // Check for unsupported items (sealed, lots, multi — graded cards are allowed, Lens identifies through slab)
      if (hasTitle) {
        const unsupportedReason = isBooster(rawTitle) ? 'sealed' : isMultiChoice(rawTitle) ? 'multi' : null;
        if (unsupportedReason) {
          if (quotaPromise) quota = await quotaPromise;
          const messages = { sealed: 'Sealed product — pricing not supported yet', lot: 'Lot/bundle — pricing not supported yet', multi: 'Multi-choice listing — pricing not supported yet' };
          const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'title-unsupported', resultType: 'UNSUPPORTED', askingPrice: sellerPrice, productCategory: 'Other', variant: null, gradingCompany: null, grade: null, matchType: null });
          return res.json({ type: 'UNSUPPORTED', reason: unsupportedReason, message: messages[unsupportedReason], title: rawTitle, quota, scanLogId: logId });
        }
      }

      // All scans go through Google Lens — no DOM title route
      console.log('[Lakkot] Unified: non-card or no title, running Google Lens...');
      // Run Lens + Gemini grade detection in PARALLEL on every scan.
      // Grade detection is a small flash-lite vision call (~€0.0002, ~1-2s)
      // that doesn't extend the critical path (Lens dominates wall-clock).
      // Always-on as of 2026-05-18 — validated against 13 test scans across
      // PSA/CGC/ACE/BGS with 100% accuracy and zero false positives on raw.
      // Fail-safe: if Gemini key missing or call fails, returns is_graded:false
      // and scan runs as raw (same behavior as the legacy flag-off path).
      const gradingEnabled = !!process.env.GEMINI_API_KEY;
      // Per-scan timing — see logScan() which reads this via the _scanTimings
      // closure. lensMs/gradeMs measured around the parallel block below;
      // ebayMs/shoppingMs accumulated at their call sites; serpApiCalls
      // counts SerpApi requests (Lens = 1, each Google Shopping call = +1).
      const timings = { t0: Date.now(), lensMs: 0, gradeMs: 0, ebayMs: 0, shoppingMs: 0, serpApiCalls: 0 };
      _scanTimings = timings;
      const [lensSettled, gradeSettled] = await Promise.allSettled([
        (async () => {
          // Shortcut scans: send Lens the product crop instead of the full
          // screenshot when Gemini found one that is large enough. Waits at
          // most SHORTCUT_CROP_WAIT_MS for the crop, otherwise falls back to
          // the full screenshot. Disable with SHORTCUT_CROP_LENS=false.
          let lensImage = imageBase64;
          let lensUsedCrop = false;
          const minPx = parseInt(process.env.SHORTCUT_CROP_MIN_PX, 10) || 300;
          // A crop can never be larger than its source: when the screenshot
          // itself is under minPx, don't make Lens wait for a crop it can't use.
          let sourceTooSmall = false;
          if (_obsCropPromise) {
            try {
              const m = await sharp(Buffer.from(imageBase64, 'base64')).metadata();
              sourceTooSmall = Math.min(m.width || 0, m.height || 0) < minPx;
            } catch (_) { /* unreadable → let the crop step decide */ }
          }
          if (_obsCropPromise && sourceTooSmall) {
            lastCropLens = { at: new Date().toISOString(), usedCrop: false, crop: null, minPx, skipped: 'source_below_min' };
          } else if (_obsCropPromise && process.env.SHORTCUT_CROP_LENS !== 'false') {
            const waitMs = parseInt(process.env.SHORTCUT_CROP_WAIT_MS, 10) || 2500;
            const crop = await Promise.race([_obsCropPromise, new Promise(r => setTimeout(() => r(null), waitMs))]);
            if (cropIsUsableForLens(crop, minPx)) { lensImage = crop.base64; lensUsedCrop = true; }
            console.log('[Lakkot/crop-lens]', lensUsedCrop
              ? `using crop ${crop.rect.width}x${crop.rect.height}`
              : (crop ? `crop ${crop.rect.width}x${crop.rect.height} below ${minPx}px → full screenshot` : 'no crop in time → full screenshot'));
            lastCropLens = { at: new Date().toISOString(), usedCrop: lensUsedCrop, crop: crop ? crop.rect : null, minPx };
          }
          const _s = Date.now();
          let r = await handleGoogleLens(lensImage);
          timings.serpApiCalls += 1;
          // A crop that Lens can't match must never cost the user a result:
          // retry once on the full screenshot.
          if (lensUsedCrop && !(r?.visualMatches?.length)) {
            console.log('[Lakkot/crop-lens] no Lens match on crop → retrying with full screenshot');
            r = await handleGoogleLens(imageBase64);
            timings.serpApiCalls += 1;
            if (lastCropLens) lastCropLens.retriedFull = true;
          }
          timings.lensMs = Date.now() - _s;
          return r;
        })(),
        gradingEnabled
          ? (async () => {
              const _s = Date.now();
              const r = await callGeminiGradeDetect(imageBase64);
              timings.gradeMs = Date.now() - _s;
              return r;
            })()
          : Promise.resolve({ is_graded: false }),
      ]);
      const lensResult = lensSettled.status === 'fulfilled' ? lensSettled.value : null;
      const gradeResult = gradeSettled.status === 'fulfilled' ? gradeSettled.value : { is_graded: false };
      // Counters re-read started before Lens — long finished by now.
      if (quotaPromise) quota = await quotaPromise;

      // Language is determined by Gemini detection only (the manual EN/FR/JP
      // picker was removed 2026-05-18). Three outcomes:
      //
      //   - Detected EN/FR/JP → use it (routes to the matching vote path)
      //   - Detected DE/IT/ES/KO/ZH/PT → refuse cleanly (we don't have
      //       pricing logic tuned for these — Japanese prices on a Korean
      //       card etc. would mislead the user)
      //   - Detection failed or returned null → treat as 'WORLD'
      //       (multi-market eBay query, no language-specific filter — same
      //       behavior as if the user had picked no language before)
      //
      // 'WORLD' is internal-only now — it means "no specific language",
      // not a user choice.
      const SUPPORTED_LANGS = new Set(['EN', 'FR', 'JP']);
      const UNSUPPORTED_LANGS = {
        DE: { en: 'German',     fr: 'allemand' },
        IT: { en: 'Italian',    fr: 'italien' },
        ES: { en: 'Spanish',    fr: 'espagnol' },
        KO: { en: 'Korean',     fr: 'coréen' },
        ZH: { en: 'Chinese',    fr: 'chinois' },
        PT: { en: 'Portuguese', fr: 'portugais' },
      };
      const rawDetected = (gradeResult && typeof gradeResult.language === 'string')
        ? gradeResult.language.toUpperCase() : null;

      if (rawDetected && UNSUPPORTED_LANGS[rawDetected]) {
        const langInfo = UNSUPPORTED_LANGS[rawDetected];
        console.log('[Lakkot/unsupported-lang] detected', rawDetected, '(' + langInfo.en + ') — refusing');
        const logId = await logScan({
          userEmail: scanUser?.email, userName: scanUser?.name, platform: client,
          domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64,
          route: 'lang-unsupported',
          resultType: 'UNSUPPORTED',
          askingPrice: sellerPrice,
          langToggle: rawDetected, // store detected lang here so we can count per-language demand
          productCategory: 'Pokemon',
          variant: 'Raw',
          gradingCompany: null,
          grade: null,
          matchType: null,
        });
        return res.json({
          type: 'UNSUPPORTED_LANGUAGE',
          detectedLanguage: rawDetected,
          detectedLanguageName: langInfo.en,
          detectedLanguageNameFr: langInfo.fr,
          message: `Lakkot ne supporte pas encore les cartes en ${langInfo.fr}. Nous travaillons pour l'ajouter rapidement !`,
          messageEn: `Lakkot doesn't support ${langInfo.en} cards yet. We're working on adding it soon!`,
          quota,
          scanLogId: logId,
        });
      }

      // Supported detection → use it. Unknown / unreadable → multi-market default.
      language = (rawDetected && SUPPORTED_LANGS.has(rawDetected)) ? rawDetected : 'WORLD';
      console.log('[Lakkot/lang]', rawDetected ? ('detected ' + rawDetected) : 'no detection → WORLD');

      // TCG category — start with Gemini's classification, then OVERRIDE with
      // Lens evidence when Lens matches strongly suggest One Piece. Gemini's
      // visual classifier fails when the image is a multi-card photo, weird
      // angle, or partial view (scan 152d3755 was a 3-card Mercari listing
      // photo — Gemini said 'Other' even though 10+ Lens matches said OP).
      // Lens-text evidence is more reliable in those cases.
      let tcgCategory = (gradeResult && typeof gradeResult.tcg_category === 'string')
        ? gradeResult.tcg_category : null;
      if (tcgCategory !== 'OnePiece' && Array.isArray(lensResult?.visualMatches)) {
        // Count OP signals across the top 10 Lens matches. Split STRONG vs WEAK:
        //   STRONG — 'one piece'/'opcg' keyword, or a modern set code
        //     (OP/EB/ST/PRB ##-###). These are distinctive to One Piece.
        //   WEAK — vintage Carddass short codes (H/S/PR/HB + 1-3 digits) and
        //     'P-###'. These collide with everyday product model tokens
        //     ("H2", "S5", "S9" on vacuums / electronics), so they must NOT
        //     trigger the override on their own — they only count when there is
        //     already a strong signal. (QA: a JONR "H2" wet/dry vacuum was
        //     force-routed to One Piece and returned NO_DATA because H2/S5/S9
        //     read as vintage card numbers.)
        const OP_STRONG_RE  = /\b(OP|EB|ST|PRB)\s*\d{2}\s*-?\s*\d{3}\b/i;
        const OP_WEAK_RE    = /\bP\s*-\s*\d{1,3}\b|\b(H|S|PR|HB)\s*-?\s*\d{1,3}\b/i;
        const OP_KEYWORD_RE = /\b(one\s*piece|opcg|onepiece)\b/i;
        let strongSignals = 0, weakSignals = 0;
        for (const m of lensResult.visualMatches.slice(0, 10)) {
          const t = (m && m.title) || '';
          if (OP_KEYWORD_RE.test(t) || OP_STRONG_RE.test(t)) strongSignals++;
          else if (OP_WEAK_RE.test(t)) weakSignals++;
        }
        // Weak vintage codes only count once corroborated by a strong signal.
        const opSignals = strongSignals + (strongSignals >= 1 ? weakSignals : 0);
        if (strongSignals >= 1 && opSignals >= 3) {
          console.log('[Lakkot/tcg-category] OVERRIDING gemini="' + tcgCategory + '" → "OnePiece" (strong:' + strongSignals + ' weak:' + weakSignals + ')');
          tcgCategory = 'OnePiece';
        }
      }
      console.log('[Lakkot/tcg-category]', tcgCategory || '(none — defaulting to Pokemon path)');
      // Three detection outcomes:
      //   1. company + grade  → strict-match first, peer fallback if 0 results
      //   2. grade only       → straight to peer mode (covers ACE logo-only slabs
      //                          and any boutique grader whose name we can't read)
      //   3. neither          → raw scan (treat as ungraded)
      let detectedGrade = null;
      if (gradeResult && gradeResult.is_graded && gradeResult.grade) {
        detectedGrade = gradeResult.company
          ? { company: String(gradeResult.company).toUpperCase(), grade: String(gradeResult.grade) }
          : { mode: 'peer', grade: String(gradeResult.grade) };
      }
      if (gradingEnabled) {
        console.log('[Lakkot/grading] enabled, detection:',
          detectedGrade
            ? (detectedGrade.company ? `${detectedGrade.company} ${detectedGrade.grade}` : `grade-only ${detectedGrade.grade} (peer mode)`)
            : 'raw');
      }
      // Lens often returns articles/blog titles as the top match ("Pourquoi
      // les gens détestent-ils X?", "Top 10 cards of Y", Reddit threads).
      // Walk visualMatches and prefer the first title that looks like a
      // TCG card listing. Falls back to lensResult.productName when no
      // better candidate exists.
      const ARTICLE_RE = /\?|^\s*(pourquoi|comment|top\b|best\b|why\b|how\b|what\b|où|quand|quel|qui|theorie|théorie|review|unboxing|watch\b|guide)\b/i;
      const TCG_KEYWORD_RE = /\b(card|carte|carddass|pokemon|pokémon|one\s*piece|onepiece|opcg|yugioh|yu-gi-oh|mtg|magic|tcg|charizard|pikachu|luffy|zoro|nami|chopper|holographic|holo|foil|alt\s*art|psa|cgc|bgs)\b/i;
      const pickLensProductName = (matches, fallback) => {
        for (const m of (matches || []).slice(0, 10)) {
          const t = (m && m.title) || '';
          if (!t) continue;
          if (ARTICLE_RE.test(t)) continue;       // skip articles / interrogatives
          if (TCG_KEYWORD_RE.test(t)) return t;   // first TCG-flavored match wins
        }
        return fallback || null;
      };
      const productName = pickLensProductName(lensResult?.visualMatches, lensResult?.productName);
      if (productName !== lensResult?.productName) {
        console.log('[Lakkot/lens-pick] overriding top productName:', JSON.stringify(lensResult?.productName), '→', JSON.stringify(productName));
      }

      // === One Piece TCG path — branched BEFORE Pokemon paths so OP cards
      //     skip Pokemon vote logic entirely. Uses one-piece-id.js extractor
      //     to vote across Lens visualMatches and pull out
      //     {character, card_number, rarity, color}, then builds an eBay
      //     query and reuses handleAnalyze + handleCard + graded/peer logic.
      //     Pokemon path below is unchanged.
      if (tcgCategory === 'OnePiece') {
        // Identity priority: Gemini reads card_number + variant_marker directly
        // from the image (same vision call that did grading detect — free).
        // Lens vote only provides the character name (and acts as fallback for
        // card_number if Gemini couldn't read it).
        const lensVote = extractOnePieceFromMatches(lensResult?.visualMatches || []);
        const geminiCardNumber = (gradeResult && typeof gradeResult.card_number === 'string')
          ? gradeResult.card_number.toUpperCase().replace(/\s+/g, '')
          : null;
        const geminiVariant = (gradeResult && typeof gradeResult.variant_marker === 'string')
          ? gradeResult.variant_marker : null;
        // Lens-vote IS the source of truth for card_number on OP scans.
        // We deliberately do NOT use Gemini's card_number reading here —
        // Gemini Vision misreads tiny printed text on blurry stream frames
        // often enough (EB03-026 → EB01-039, 067 → 068) that it would
        // override Lens consensus and route the entire scan to the wrong
        // card / wrong API lookup / wrong eBay query / wrong variants.
        // Gemini's variant_marker (Promo/Parallel/AA/Manga — big visual
        // cues, not tiny text) is still kept for UI labeling, but it
        // doesn't influence the eBay query or the API call.
        const opIdentity = {
          card_number: lensVote.card_number,
          card_number_votes: lensVote.card_number_votes || 0,
          character:   lensVote.character,
          rarity:      lensVote.rarity,
          color:       lensVote.color,
          variant_marker: geminiVariant,
        };
        console.log('[Lakkot/onepiece] identity — lens.card_number:', lensVote.card_number,
          '(votes:' + (lensVote.card_number_votes || 0) + ')',
          '| gemini.card_number(ignored):', geminiCardNumber,
          '| variant:', geminiVariant || '(none)');
        if (opIdentity.card_number) {
          // optcgapi.com lookup FIRST — gives us the canonical character name,
          // which is way more reliable than Lens-vote heuristic (which gets
          // confused by noisy French listings like "Carte à l'unité One Piece
          // Français" → extracts garbage like "Op L" as the character).
          let apiVariants = null;
          try {
            apiVariants = await getOnePieceCardVariants(opIdentity.card_number);
          } catch (e) {
            console.warn('[Lakkot/onepiece] optcg-api lookup threw:', e.message);
          }
          if (apiVariants && apiVariants.length > 0) {
            // Use API's canonical character name (stripped of variant parens,
            // dots replaced with spaces) for the eBay query — overrides Lens vote.
            const canonicalChar = formatCharacterForQuery(apiVariants[0].card_name);
            if (canonicalChar) {
              console.log('[Lakkot/onepiece] API canonical character:', canonicalChar,
                '(overriding lens vote:', JSON.stringify(opIdentity.character) + ')');
              opIdentity.character = canonicalChar;
            }
          }
          // buildOnePieceQuery includes high-stakes Lens-voted variants
          // (Manga Rare, SEC) when they have strong consensus. We deliberately
          // DON'T append Gemini's variant_marker to the query — sellers use
          // many synonyms for the same variant ('AA' vs 'Alt Art' vs
          // 'Alternative Art' vs 'Comic Parallel') and requiring a specific
          // token in eBay titles drops legitimate matches.
          let opQuery = buildOnePieceQuery(opIdentity);
          if (geminiVariant) {
            console.log('[Lakkot/onepiece] gemini variant_marker:', geminiVariant, '(used for UI label only, NOT eBay query)');
            opIdentity.variant_marker = geminiVariant;
          }
          console.log('[Lakkot/onepiece] identity:', JSON.stringify(opIdentity), '| query:', opQuery);
          const result = await _timed(timings, 'ebayMs', () => handleAnalyze({
            imageBase64, streamTitle: opQuery, sellerPrice,
            mode: 'cards', manualCardOverride: opQuery,
            language, dateRange, gradeFilter: detectedGrade,
            tcgCategory: 'OnePiece',
          }));
          const mp = result.market_price_usd ?? result.ebay_market_price ?? null;
          const v = computeVerdict(sellerPrice, mp);
          const lensMatchTitles = (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || '');
          const ebayTopResults = trimListingsForLog(result.listings);
          const _gf = computeGradingFields(detectedGrade, result);
          upsertSoldHistory({
            cardName:     opIdentity.character || result.card_name || '',
            cardNumber:   opIdentity.card_number || result.card_number || '',
            language,
            marketDomain: result.markets?.[0] || null,
            listings:     result._serpListings || [],
          }).catch(() => {});
          const productLabel = [opIdentity.character, opIdentity.card_number].filter(Boolean).join(' ');
          const logId = await logScan({
            userEmail: scanUser?.email, userName: scanUser?.name, platform: client,
            domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64,
            route: 'lens-card-onepiece-vote',
            productName: productLabel,
            lensProductName: productName,
            ebayQuery: result.ebay_search || opQuery,
            resultType: mp ? 'CARD_RESULT' : 'NO_DATA',
            marketPrice: mp, askingPrice: sellerPrice, verdict: v,
            ebaySalesCount: result.ebay_sales_count ?? 0,
            lensMatches: lensMatchTitles, lensSelected: productName,
            ebayResults: ebayTopResults, langToggle: language,
            productCategory: 'One Piece',
            variant: _gf.variant, gradingCompany: _gf.gradingCompany,
            grade: _gf.grade, matchType: _gf.matchType,
          });
          // Bucket the eBay listings into the API-defined variants. apiVariants
          // was already fetched above (before the eBay query) so we have the
          // authoritative variant list. handleCard's heuristic cluster output
          // (result.variants) is the fallback when API didn't cover the card.
          let enrichedVariants = result.variants || null;
          if (apiVariants && apiVariants.length > 0) {
            enrichedVariants = bucketListingsByVariant(result.listings || [], apiVariants);
            console.log('[Lakkot/onepiece] optcg-api returned', apiVariants.length, 'variants for',
              opIdentity.card_number, '→ bucketed eBay listings:',
              enrichedVariants.map(v => `${v.label}(${v.count})`).join(' / '));
          }
          // If we have API variants OR multi-cluster heuristic variants, expose
          // them as the variants[] payload. Single-variant cases stay null.
          const finalVariants = (enrichedVariants && enrichedVariants.length >= 2)
            ? enrichedVariants : null;

          // Top-level TCGplayer reference price — shown alongside the eBay
          // SOLD price in the main panel even when there's no variant picker
          // (single variant or tight cluster). Picks the price of the most-
          // populous variant (the one most users actually have), falling
          // back to the first API variant's price.
          let tcgRefUsd = null;
          if (apiVariants && apiVariants.length > 0) {
            // If we have buckets with eBay counts, prefer the most-populous
            const popular = enrichedVariants && enrichedVariants.length
              ? enrichedVariants.reduce((a, b) => (b.count > (a.count || 0) ? b : a), enrichedVariants[0])
              : null;
            tcgRefUsd = (popular && typeof popular.tcg_ref_usd === 'number')
              ? popular.tcg_ref_usd
              : (typeof apiVariants[0].market_price_usd === 'number' ? apiVariants[0].market_price_usd : null);
          }

          return res.json({
            type: 'CARD_RESULT',
            ...result,
            card_name: opIdentity.character || productLabel,
            card_number: opIdentity.card_number,
            set_name: opIdentity.color ? `One Piece · ${opIdentity.color}` : 'One Piece',
            ebay_sales_count: result.ebay_sales_count ?? 0,
            identified_by: apiVariants ? 'lens-onepiece-vote+optcg-api' : 'lens-onepiece-vote',
            product_category: 'One Piece',
            tcg_category: 'OnePiece',
            variants: finalVariants,
            tcg_ref_usd: tcgRefUsd,    // top-level reference for the eBay-SOLD-adjacent display
            scanLogId: logId,
            quota,
          });
        }
        console.log('[Lakkot/onepiece] vote returned no card_number — falling through to default lens-card path');
      }

      // Sports-card consensus veto — must run BEFORE the Pokemon votes
      // below. Otherwise a scan whose Lens matches clearly describe an
      // NBA / soccer / NFL card slips into the Pokemon vote (which picks
      // a parallel colour like "Silver" as a Pokemon name) before it
      // ever reaches Gemini Vision + the sports pipeline. Reference:
      // scan 4f569e9e (Wembanyama Prizm → product_name = "Silver" →
      // ebay_query = "Silver pokemon card").
      const _lensLooksLikeSportsCardPreVote = lensConsensusIsSportsCard(lensResult?.visualMatches || []);
      if (_lensLooksLikeSportsCardPreVote) {
        console.log('[Lakkot] lens consensus = sports card → skip Pokemon votes, route to Gemini Vision');
      }

      // === EN toggle: vote-based Pokemon identification ===
      if (!_lensLooksLikeSportsCardPreVote && language === 'EN' && lensResult?.visualMatches) {
        const vote = extractPokemonFromMatches(lensResult.visualMatches, 'EN', { promoMode: promoEnabled });
        if (vote) {
          const setKw = detectSetContextKeyword(lensResult.visualMatches);
          const setSfx = setKw ? ` ${setKw}` : '';
          const voteQuery = vote.number
            ? `${vote.nameEN} ${vote.number}${setSfx}`
            : `${vote.nameEN}${setSfx} pokemon card`;
          console.log(`[Lakkot] EN vote query: "${voteQuery}" (${vote.nameEN} / ${vote.nameFR}, number: ${vote.number}${setKw ? ', setKw: '+setKw : ''})`);

          // ── Multi-set picker — Flow A (ask user, then query) ───────────
          // When the feature flag is on AND Lens matches describe ≥2 sets
          // for this Pokemon, we DON'T fire eBay yet. We return picker tiles
          // (image + set name + per-set suggested query) so the user picks
          // their actual set, then the sidepanel re-fires a targeted scan
          // using the tile's query. Prevents the Snorlax case where Lakkot
          // queries `Snorlax 30/130` (Base Set 2) but the user actually has
          // Jungle `27/64` — totally different prices.
          if (multiSetEnabled) {
            const pickerVariants = buildPokemonMultiSetPicker(lensResult.visualMatches, vote, 'EN');
            if (pickerVariants) {
              console.log('[Lakkot/multi-set] EN — returning picker with', pickerVariants.length, 'tiles, no eBay query yet');
              const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'lens-card-en-vote-multiset-pending', productName: vote.nameEN, lensProductName: productName, resultType: 'MULTI_SET_PICKER', askingPrice: sellerPrice, verdict: 'NO_DATA', lensMatches: (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || ''), lensSelected: vote.selectedTitle, langToggle: language, country, promoEnabled, multiSetEnabled, productCategory: 'Pokemon', variant: null, gradingCompany: null, grade: null, matchType: null });
              return res.json({
                type: 'CARD_RESULT',                 // sidepanel treats as a normal result so the picker renders
                card_name: vote.nameEN,
                card_name_fr: vote.nameFR,
                identified_by: 'lens-en-vote-multiset-pending',
                pokemon_votes: vote.votes,
                ebay_market_price: null,             // null = picker-only mode, no eBay yet
                ebay_sales_count: 0,
                listings: [],
                variants: pickerVariants,
                multi_set_pending: true,             // flag for the sidepanel to hide the eBay box until pick
                quota,
                scanLogId: logId,
              });
            }
          }
          // ── End multi-set picker ────────────────────────────────────────

          // TCGPlayer price (EN cards only) — depends only on the vote, so it
          // is started BEFORE the eBay call and runs alongside it instead of
          // adding its full latency after it.
          const tcgPromise = vote.number
            ? (async () => {
                // Always pass set ID when available — prevents wrong card with same number
                const tcgSetId = vote.set ? vote.set.code : '';
                const tcgCard = { card_name: vote.nameEN, card_number: vote.number, set_name: tcgSetId, condition: 'Near Mint' };
                return await fetchPokemonTCG(tcgCard);
              })().catch(e => { console.warn('[Lakkot] TCGPlayer failed:', e.message); return null; })
            : Promise.resolve(null);

          // eBay sold price
          const result = await _timed(timings, 'ebayMs', () => handleAnalyze({ imageBase64, streamTitle: voteQuery, sellerPrice, mode: 'cards', manualCardOverride: voteQuery, language, dateRange, gradeFilter: detectedGrade }));
          const mp = result.market_price_usd ?? result.ebay_market_price ?? null;
          const v = computeVerdict(sellerPrice, mp);

          const tcgData = await tcgPromise;
          const tcgPrice = tcgData?.market_price_usd ?? null;
          const tcgUrl = tcgData?.tcg_url ?? null;
          if (tcgPrice) console.log(`[Lakkot] TCGPlayer price: $${tcgPrice}`);

          const lensMatchTitles = (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || '');
          const ebayTopResults = trimListingsForLog(result.listings);
          const _gf = computeGradingFields(detectedGrade, result);
          upsertSoldHistory({
            cardName:     vote?.nameEN || result.card_name || productName || '',
            cardNumber:   vote?.number || (result.card_number || ''),
            language,
            marketDomain: result.markets?.[0] || null,
            listings:     result._serpListings || [],
          }).catch(() => {});

          // Multi-set ambiguity (if any) was already handled BEFORE the eBay
          // query — we returned a picker-only response there. Reaching this
          // point means the user's scan is unambiguous OR the feature flag
          // is off, so we proceed normally with the single voted card.

          const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'lens-card-en-vote', productName: `${vote.nameEN} ${vote.number || ''}`, lensProductName: productName, ebayQuery: result.ebay_search || voteQuery, resultType: mp ? 'CARD_RESULT' : 'NO_DATA', marketPrice: mp, askingPrice: sellerPrice, verdict: v, ebaySalesCount: result.ebay_sales_count ?? 0, lensMatches: lensMatchTitles, lensSelected: vote.selectedTitle, ebayResults: ebayTopResults, langToggle: language, promoEnabled, multiSetEnabled, productCategory: 'Pokemon', variant: _gf.variant, gradingCompany: _gf.gradingCompany, grade: _gf.grade, matchType: _gf.matchType });

          const _srcEn = [];
          if (mp != null && mp > 0) _srcEn.push('ebay_sold');
          if (tcgPrice != null && tcgPrice > 0) _srcEn.push('tcgplayer');

          return res.json({
            type: 'CARD_RESULT',
            ...result,
            card_name: vote.nameEN,
            card_name_fr: vote.nameFR,
            set_name: vote.set ? `${vote.set.name} (${vote.set.series})` : result.set_name || '',
            ebay_sales_count: result.ebay_sales_count ?? 0,
            tcg_market_price: tcgPrice,
            tcg_url: tcgUrl,
            tcg_currency_original: (tcgPrice != null && tcgPrice > 0) ? 'USD' : null,
            sources_available: _srcEn,
            card_language: toCardLanguage(language),
            variant: _gf.variant,                    // 'Raw' | 'Graded' | null
            grading_company: _gf.gradingCompany,     // 'PSA' | 'CGC' | 'BGS' | ... | null
            grade: _gf.grade,                        // '10' | '9' | ... | null
            identified_by: 'lens-en-vote',
            pokemon_votes: vote.votes,
            quota,
            scanLogId: logId,
          });
        }
      }

      // === JP toggle: vote-based Pokemon identification ===
      if (!_lensLooksLikeSportsCardPreVote && language === 'JP' && lensResult?.visualMatches) {
        const vote = extractPokemonFromMatches(lensResult.visualMatches, 'JP', { promoMode: promoEnabled });
        if (vote) {
          const setKw = detectSetContextKeyword(lensResult.visualMatches);
          const setSfx = setKw ? ` ${setKw}` : '';
          const voteQuery = vote.number
            ? `${vote.nameEN} ${vote.number}${setSfx} japanese`
            : `${vote.nameEN}${setSfx} japanese pokemon card`;
          console.log(`[Lakkot] JP vote query: "${voteQuery}" (${vote.nameEN} / ${vote.nameFR}, number: ${vote.number}${setKw ? ', setKw: '+setKw : ''})`);

          // Multi-set picker (JP variant — disambiguates by era suffix, see
          // buildPokemonMultiSetPicker). Detective Pikachu 098/SV-P vs Mega
          // Tokyo's Pikachu 098/XY-P are the real-world failure case here.
          if (multiSetEnabled) {
            const pickerVariants = buildPokemonMultiSetPicker(lensResult.visualMatches, vote, 'JP');
            if (pickerVariants) {
              console.log('[Lakkot/multi-set] JP — returning picker with', pickerVariants.length, 'tiles, no eBay query yet');
              const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'lens-card-jp-vote-multiset-pending', productName: vote.nameEN, lensProductName: productName, resultType: 'MULTI_SET_PICKER', askingPrice: sellerPrice, verdict: 'NO_DATA', lensMatches: (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || ''), lensSelected: vote.selectedTitle, langToggle: language, country, promoEnabled, multiSetEnabled, productCategory: 'Pokemon', variant: null, gradingCompany: null, grade: null, matchType: null });
              return res.json({
                type: 'CARD_RESULT',
                card_name: vote.nameEN,
                card_name_fr: vote.nameFR,
                identified_by: 'lens-jp-vote-multiset-pending',
                pokemon_votes: vote.votes,
                ebay_market_price: null,
                ebay_sales_count: 0,
                listings: [],
                variants: pickerVariants,
                multi_set_pending: true,
                quota,
                scanLogId: logId,
              });
            }
          }

          // eBay sold price — search with JP language filter
          const result = await _timed(timings, 'ebayMs', () => handleAnalyze({ imageBase64, streamTitle: voteQuery, sellerPrice, mode: 'cards', manualCardOverride: voteQuery, language: 'JP', dateRange, gradeFilter: detectedGrade }));
          const mp = result.market_price_usd ?? result.ebay_market_price ?? null;
          const v = computeVerdict(sellerPrice, mp);

          const lensMatchTitles = (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || '');
          const ebayTopResults = trimListingsForLog(result.listings);
          const _gf = computeGradingFields(detectedGrade, result);
          upsertSoldHistory({
            cardName:     vote?.nameEN || result.card_name || productName || '',
            cardNumber:   vote?.number || (result.card_number || ''),
            language,
            marketDomain: result.markets?.[0] || null,
            listings:     result._serpListings || [],
          }).catch(() => {});
          const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'lens-card-jp-vote', productName: `${vote.nameEN} ${vote.number || ''} (JP)`, lensProductName: productName, ebayQuery: result.ebay_search || voteQuery, resultType: mp ? 'CARD_RESULT' : 'NO_DATA', marketPrice: mp, askingPrice: sellerPrice, verdict: v, ebaySalesCount: result.ebay_sales_count ?? 0, lensMatches: lensMatchTitles, lensSelected: vote.selectedTitle, ebayResults: ebayTopResults, langToggle: language, promoEnabled, multiSetEnabled, productCategory: 'Pokemon', variant: _gf.variant, gradingCompany: _gf.gradingCompany, grade: _gf.grade, matchType: _gf.matchType });

          // Flag when JP toggle couldn't find a JP-specific number (fell back to EN/FR promo)
          const langMismatch = vote.isPromo ? 'EN promo — JP version not found' : null;
          if (langMismatch) console.log(`[Lakkot] JP lang mismatch: ${vote.number} is a promo code, not a JP set number`);

          const _srcJp = (mp != null && mp > 0) ? ['ebay_sold'] : [];

          return res.json({
            type: 'CARD_RESULT',
            ...result,
            card_name: vote.nameEN,
            card_name_fr: vote.nameFR,
            set_name: vote.set ? `${vote.set.name} (${vote.set.series})` : result.set_name || '',
            ebay_sales_count: result.ebay_sales_count ?? 0,
            sources_available: _srcJp,
            card_language: toCardLanguage(language),
            variant: _gf.variant,
            grading_company: _gf.gradingCompany,
            grade: _gf.grade,
            identified_by: 'lens-jp-vote',
            lang_mismatch: langMismatch,
            pokemon_votes: vote.votes,
            quota,
            scanLogId: logId,
          });
        }
      }

      // === FR toggle: vote-based Pokemon identification ===
      if (!_lensLooksLikeSportsCardPreVote && language === 'FR' && lensResult?.visualMatches) {
        const vote = extractPokemonFromMatches(lensResult.visualMatches, 'FR', { promoMode: promoEnabled });
        if (vote) {
          // Use French name for eBay query — French cards are listed with FR names on eBay France
          const setKw = detectSetContextKeyword(lensResult.visualMatches);
          const setSfx = setKw ? ` ${setKw}` : '';
          const voteQuery = vote.number
            ? `${vote.nameFR} ${vote.number}${setSfx}`
            : `${vote.nameFR}${setSfx} carte pokemon`;
          console.log(`[Lakkot] FR vote query: "${voteQuery}" (${vote.nameEN} / ${vote.nameFR}, number: ${vote.number}${setKw ? ', setKw: '+setKw : ''})`);

          // Multi-set picker (FR — Western set lineage, same as EN. Real case:
          // Ronflex Jungle 27/64 vs Jungle 11/64 Holo vs Base Set 2 30/130 —
          // FR sellers list across all three with the same artwork.)
          if (multiSetEnabled) {
            const pickerVariants = buildPokemonMultiSetPicker(lensResult.visualMatches, vote, 'FR');
            if (pickerVariants) {
              console.log('[Lakkot/multi-set] FR — returning picker with', pickerVariants.length, 'tiles, no eBay query yet');
              const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'lens-card-fr-vote-multiset-pending', productName: vote.nameFR || vote.nameEN, lensProductName: productName, resultType: 'MULTI_SET_PICKER', askingPrice: sellerPrice, verdict: 'NO_DATA', lensMatches: (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || ''), lensSelected: vote.selectedTitle, langToggle: language, country, promoEnabled, multiSetEnabled, productCategory: 'Pokemon', variant: null, gradingCompany: null, grade: null, matchType: null });
              return res.json({
                type: 'CARD_RESULT',
                card_name: vote.nameEN,
                card_name_fr: vote.nameFR,
                identified_by: 'lens-fr-vote-multiset-pending',
                pokemon_votes: vote.votes,
                ebay_market_price: null,
                ebay_sales_count: 0,
                listings: [],
                variants: pickerVariants,
                multi_set_pending: true,
                quota,
                scanLogId: logId,
              });
            }
          }

          // eBay sold price — search with FR language filter
          const result = await _timed(timings, 'ebayMs', () => handleAnalyze({ imageBase64, streamTitle: voteQuery, sellerPrice, mode: 'cards', manualCardOverride: voteQuery, language: 'FR', dateRange, gradeFilter: detectedGrade }));
          const mp = result.market_price_usd ?? result.ebay_market_price ?? null;
          const v = computeVerdict(sellerPrice, mp);

          const lensMatchTitles = (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || '');
          const ebayTopResults = trimListingsForLog(result.listings);
          const _gf = computeGradingFields(detectedGrade, result);
          upsertSoldHistory({
            cardName:     vote?.nameFR || vote?.nameEN || result.card_name || productName || '',
            cardNumber:   vote?.number || (result.card_number || ''),
            language,
            marketDomain: result.markets?.[0] || null,
            listings:     result._serpListings || [],
          }).catch(() => {});
          const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'lens-card-fr-vote', productName: `${vote.nameFR} ${vote.number || ''}`, lensProductName: productName, ebayQuery: result.ebay_search || voteQuery, resultType: mp ? 'CARD_RESULT' : 'NO_DATA', marketPrice: mp, askingPrice: sellerPrice, verdict: v, ebaySalesCount: result.ebay_sales_count ?? 0, lensMatches: lensMatchTitles, lensSelected: vote.selectedTitle, ebayResults: ebayTopResults, langToggle: language, promoEnabled, multiSetEnabled, productCategory: 'Pokemon', variant: _gf.variant, gradingCompany: _gf.gradingCompany, grade: _gf.grade, matchType: _gf.matchType });

          const _srcFr = (mp != null && mp > 0) ? ['ebay_sold'] : [];

          return res.json({
            type: 'CARD_RESULT',
            ...result,
            card_name: vote.nameFR,
            card_name_fr: vote.nameFR,
            set_name: vote.set ? `${vote.set.name} (${vote.set.series})` : result.set_name || '',
            ebay_sales_count: result.ebay_sales_count ?? 0,
            sources_available: _srcFr,
            card_language: toCardLanguage(language),
            variant: _gf.variant,
            grading_company: _gf.gradingCompany,
            grade: _gf.grade,
            identified_by: 'lens-fr-vote',
            pokemon_votes: vote.votes,
            quota,
            scanLogId: logId,
          });
        }
      }

      // Clean Lens product name — strip YouTube/article titles, domain names
      const cleanLensName = productName
        ? productName
            .replace(/\s*[:|\-–—]\s*(pourquoi|comment|top|best|how|why|watch|review|unboxing|is this|is my|are these).*/i, '') // YouTube/Reddit titles
            .replace(/\s*:\s*r\/\w+.*$/i, '')  // Reddit subreddit references
            .replace(/\s*\|\s*.+$/, '')  // "Product | Site Name"
            .replace(/\s*-\s*(amazon|ebay|fnac|rakuten|cdiscount|reddit|fandom|wiki).*$/i, '') // site suffixes
            .replace(/\.(com|fr|co\.uk|de|net)\s*$/i, '') // domain extensions
            .replace(/\b(legit|fake|real|authentic|counterfeit)\b/gi, '') // authentication questions
            .replace(/\b(r\/\w+)\b/gi, '') // subreddit refs
            .replace(/\b(jual|beli|shopee|tokopedia|bukalapak|lazada)\b/gi, '') // Indonesian marketplace noise
            .replace(/\s+/g, ' ')
            .trim()
        : null;

      // Check if Lens identified a card. Second gate: if the top Lens
      // match trips isTCGCard on a stray "pokemon"/"magic" word but the
      // OTHER top matches all describe a Panini sticker or similar non-
      // TCG collectible, veto the TCG route so the scan reaches Gemini
      // Vision. Reference: scan 2683da03 (Zidane Foot '95 sticker).
      // Third gate (added 2026-07-24): same principle for modern sports
      // cards (NBA Panini Prizm, NFL Bowman, soccer Futera) — Panini +
      // PSA presence in Lens matches wasn't enough to distinguish
      // Wembanyama Prizm from a Pokemon card. Ref scan 61bef62d.
      const lensLooksLikeSportsSticker = lensConsensusIsSportsSticker(lensResult?.visualMatches || []);
      const lensLooksLikeSportsCard    = lensConsensusIsSportsCard(lensResult?.visualMatches || []);
      if (lensLooksLikeSportsSticker) console.log('[Lakkot] lens consensus = sports sticker → veto TCG routing');
      if (lensLooksLikeSportsCard)    console.log('[Lakkot] lens consensus = sports card → veto TCG routing');
      if (cleanLensName && isTCGCard(cleanLensName) && !lensLooksLikeSportsSticker && !lensLooksLikeSportsCard) {
        // Strip grading keywords from Lens product name — Lens often finds graded listings
        // but the card on stream is typically raw
        const cleanedName = cleanLensName
          .replace(/\b(psa|cgc|bgs|sgc|beckett|pca|hga|ccc|collectaura|collect aura)\s*\d*\b/gi, '')
          .replace(/\b(graded|slab|slabbed|gem mint|gem mt|gold label|silver label|black label)\b/gi, '')
          .replace(/\b(grad[ée]+e?|carte grad[ée]+e?|cartes grad[ée]+e?s?)\b/gi, '')
          .replace(/\bcarte\s+pok[ée]mon\b/gi, '')
          .replace(/\bpok[ée]mon\s+carte\b/gi, '')
          .replace(/\bcartes?\s+promo\b/gi, '')
          .replace(/\bblack\s+star\b/gi, '')
          .replace(/\bcarte[s]?\s+/gi, '')
          .replace(/\bpok[ée]mon\b/gi, '')
          // Strip known marketplace / seller SEO suffixes that contaminate
          // eBay relevance. " - Collection" was responsible for scan
          // ee706ec5 (Reshiram GX → median pulled to €47 by tag-team
          // listings tagged "Collection"). Suffix-only — don't strip mid-string.
          .replace(/\s*[-–—]\s*(collection|cc\s*planet|cards?\s*hunter|kinkai|pikadi-?collect|pokemoncarte|maniatcg|hamacards|pukaslab|cardmarket)\s*$/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        console.log('[Lakkot] Unified: Lens identified card →', productName, '→ cleaned:', cleanedName);
        const result = await _timed(timings, 'ebayMs', () => handleAnalyze({ imageBase64, streamTitle: cleanedName, sellerPrice, mode: 'cards', manualCardOverride: cleanedName, language, dateRange, gradeFilter: detectedGrade }));
        const mp = result.market_price_usd ?? result.ebay_market_price ?? null;
        const v = computeVerdict(sellerPrice, mp);
        const lensMatchTitles2 = (lensResult.visualMatches || []).slice(0, 15).map(m => m.title || '');
        const ebayTopResults2 = trimListingsForLog(result.listings);
        const _gf = computeGradingFields(detectedGrade, result);
        upsertSoldHistory({
          cardName:     result.card_name || productName || '',
          cardNumber:   result.card_number || '',
          language,
          marketDomain: result.markets?.[0] || null,
          listings:     result._serpListings || [],
        }).catch(() => {});
        const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: 'lens-card', productName: result.card_name, lensProductName: productName, ebayQuery: result.ebay_search, resultType: mp ? 'CARD_RESULT' : 'NO_DATA', marketPrice: mp, askingPrice: sellerPrice, verdict: v, ebaySalesCount: result.ebay_sales_count ?? 0, lensMatches: lensMatchTitles2, lensSelected: productName, ebayResults: ebayTopResults2, langToggle: language, productCategory: 'Pokemon', variant: _gf.variant, gradingCompany: _gf.gradingCompany, grade: _gf.grade, matchType: _gf.matchType });
        const _srcLens = (mp != null && mp > 0) ? ['ebay_sold'] : [];
        return res.json({ type: 'CARD_RESULT', ...result, ebay_sales_count: result.ebay_sales_count ?? 0, sources_available: _srcLens, card_language: toCardLanguage(language), variant: _gf.variant, grading_company: _gf.gradingCompany, grade: _gf.grade, identified_by: 'lens', quota, scanLogId: logId });
      }

      // Route 3: Non-card → Google Shopping for retail/resale pricing.
      // Items with a detectable style code (sneakers) get the precise path:
      // confident ID from Lens visual matches → "brand model sku" query →
      // results filtered to the style code. Everything else keeps the
      // original loose-title behavior, so non-sneaker items are not regressed.
      let shoppingResult = { cards: [], medianPrice: null, totalFound: 0 };
      let lowConfidence = false;
      // Captured for scan_logs.shopping_query — the primary query we sent to
      // Google Shopping. Lets us debug "what did Google see" without re-running
      // the scan.
      let loggedShoppingQuery = null;

      // ── Gemini Vision pipeline (feature-flagged) ─────────────────────
      // For non-TCG / non-sneaker items, Lens + Shopping regularly returns
      // "visually similar cousins from other brands" (documented failure
      // case: Burton sandal → Lens saw Scholl + Mango + Ipanema; Hermès
      // backpack → basket diluted by generic bags). We ask Gemini Vision
      // to identify the product AND give a EUR price band in one call, and
      // return the estimation directly as a distinct result shape — no
      // Shopping/eBay call on this branch.
      //
      // Router: keep Lens-based TCG/sneaker routing (routes 1 & 2 above)
      // untouched. If Gemini says the category is actually tcg_card or
      // sneakers, we still show the estimation on this call — the user
      // (or a future v2) can re-scan; we don't want to double-call APIs.
      //
      // Any failure here (flag off, no key, timeout, invalid JSON, low
      // confidence, etc.) → falls through to the legacy path below.
      // The extension now ALSO uses this branch — it renders WEB_RESULT, not
      // ESTIMATION_RESULT, so at the return we map the vision listings to a
      // WEB_RESULT for client==='extension' (see below). Web-desktop/mobile
      // keep ESTIMATION_RESULT unchanged. This gives the extension the full
      // product treatment (category + fine identity + resale comps) instead of
      // the generic legacy path.
      const isWebClient = client === 'web-desktop' || client === 'web-mobile';
      // iPhone Shortcut scans get the same full product treatment (Gemini
      // looks at the image itself, so it works with no listing title on
      // screen). They receive ESTIMATION_RESULT, which /scan/shortcut formats.
      // Disable with SHORTCUT_VISION=false to send them back to the legacy
      // Lens + Shopping path.
      const isShortcutClient = client === 'ios-shortcut' && process.env.SHORTCUT_VISION !== 'false';
      const canUseVision = isWebClient || client === 'extension' || isShortcutClient;
      if (isGeminiVisionEnabled() && canUseVision) {
        try {
          // Feed Lens visual-match titles to Gemini as seller consensus
          // context so it can vote on ambiguous variants (Rolex 41 vs 36,
          // Funko #78 vs #01, Louis Vuitton Speedy 30 vs 25...).
          const lensTitlesForVision = (lensResult?.visualMatches || [])
            .slice(0, 15)
            .map(m => m?.title || '')
            .filter(t => t.length > 0);
          const vision = await identifyProductVision(imageBase64, { lensTitles: lensTitlesForVision });
          if (vision && vision.category !== 'tcg_card' && vision.category !== 'sneakers') {
            // COINS: build the search query from Gemini's STRUCTURED coin fields
            // (denomination + country + year + type). The DENOMINATION (1€ vs 2€)
            // is THE discriminator and Gemini reads it reliably off the coin —
            // but a Lens/extractProductIdentity query drops it: Lens visually
            // matches similar Monaco coins where 2€ dominates, and the product
            // extractor thinks in brand/model/SKU, not denomination. Result: a
            // "1 Euro Monaco 2023" scan queried "Monaco Euro coin" and returned
            // 2€ coins. With the structured query the basket flips to the right
            // denomination (25 vs 8 on live test). NOT for sport cards — there
            // Gemini's player identity drives the query, Lens votes only the
            // year for filtering (see ai-product-listings).
            if (vision.category === 'coins_money') {
              const coinQ = [vision.coin_denomination, vision.coin_country, vision.coin_year, vision.coin_type]
                .map((v) => (v == null ? '' : String(v).trim()))
                .filter(Boolean)
                .join(' ')
                .trim();
              // Fall back to product_name / variant (they carry the denomination
              // too) when the structured fields are sparse.
              const q = coinQ || (vision.product_name || vision.variant || '').trim();
              if (q) {
                console.log(`[Lakkot vision] coin query (structured): "${vision.query_shopping || '(none)'}" → "${q}"`);
                vision.query_shopping = q;
                vision.query_ebay = q;
              }
            }
            console.log('[Lakkot vision] identity →', JSON.stringify({
              category: vision.category, brand: vision.brand, product_name: vision.product_name,
              variant: vision.variant, conf: vision.confidence, price_conf: vision.price_confidence,
              price_range: `${vision.estimated_price_min}-${vision.estimated_price_max}€`,
              latency_ms: vision._latencyMs,
            }));

            // v2 enrichment: fetch 3-5 real listings as proof and
            // recompute the price band from actual market. Fully gated:
            // if USE_LISTINGS_V2=false OR listings fetch fails,
            // enrich === null → payload falls back to v1 (Gemini band only).
            let enrich = null;
            let coinsData = null;
            let coinsSerpapiCalls = 0;
            let sportsCardData = null;
            let sportsSerpapiCalls = 0;

            // Specialised coins pipeline — eBay sold prices, condition
            // buckets, metal-value floor. Runs BEFORE the generic v2 listings
            // path so a successful coins analysis short-circuits it. If the
            // flag is off, or coins pipeline returns null (insufficient
            // sales), we fall through to the v2 path so the coin still gets
            // active-listings enrichment.
            if (vision.category === 'coins_money' && isCoinsPipelineEnabled()) {
              try {
                const coinsRes = await analyzeCoinSales(vision);
                if (coinsRes) {
                  coinsSerpapiCalls = coinsRes.serpapi_calls_used || 0;
                  if (coinsRes.coins_data) {
                    coinsData = coinsRes.coins_data;
                    enrich = {
                      listings:         coinsRes.listings || [],
                      market_price_min: coinsRes.market_price_min,
                      market_price_max: coinsRes.market_price_max,
                      price_source:     'ebay_sold',
                      listings_source:  'ebay_sold',
                    };
                    console.log(`[Lakkot coins] pipeline used (${coinsSerpapiCalls} SerpApi call(s)), sales=${coinsData.sales_count}, level=Q${coinsData.query_level}`);
                  } else {
                    console.log(`[Lakkot coins] pipeline ran but insufficient sales (${coinsSerpapiCalls} SerpApi call(s)) — falling back to v2`);
                  }
                }
              } catch (err) {
                console.warn('[Lakkot coins] pipeline error, falling back to v2:', err.message);
              }
            }

            // Specialised sports-cards pipeline — eBay sold segregated by
            // grade, using Gemini's structured sports_* fields. Same
            // isolation pattern as coins: flag-off or null return → falls
            // through to v2 listings + Gemini estimation band.
            if (enrich === null && vision.category === 'sports_card' && isSportsCardsPipelineEnabled()) {
              try {
                const sportsRes = await analyzeSportsCardSales(vision, { lensTitles: lensTitlesForVision });
                if (sportsRes) {
                  sportsSerpapiCalls = sportsRes.serpapi_calls_used || 0;
                  if (sportsRes.sports_card_data) {
                    sportsCardData = sportsRes.sports_card_data;
                    enrich = {
                      listings:         sportsRes.listings || [],
                      market_price_min: sportsRes.market_price_min,
                      market_price_max: sportsRes.market_price_max,
                      price_source:     'ebay_sold',
                      listings_source:  'ebay_sold',
                    };
                    console.log(`[Lakkot sports] pipeline used (${sportsSerpapiCalls} SerpApi call(s)), sales=${sportsCardData.sales_count}, level=Q${sportsCardData.query_level}, scope=${sportsCardData.scope}`);
                  } else {
                    console.log(`[Lakkot sports] pipeline ran but insufficient sales (${sportsSerpapiCalls} SerpApi call(s)) — falling back to v2`);
                  }
                }
              } catch (err) {
                console.warn('[Lakkot sports] pipeline error, falling back to v2:', err.message);
              }
            }

            if (enrich === null && isListingsV2Enabled()) {
              try {
                const ebayToken = await getEbayOAuthToken().catch(() => null);
                enrich = await fetchListingsForVision({
                  vision,
                  country,
                  ebayToken,
                  // Pass the Shopping caller as a closure to avoid a
                  // circular require between server.js and the module.
                  // Wrap through _timedShopping so this call counts toward
                  // scan_logs.serpapi_calls / timing_shopping_ms — otherwise
                  // Gemini-path scans under-report Shopping API usage.
                  shoppingCaller: (q, c) => _timedShopping(_scanTimings, () => handleGoogleShopping(q, c)),
                  // Lens cards are already fetched upstream (handleGoogleLens
                  // above) — hand them over so fashion/luxury categories
                  // can reuse them as priority listings source without a
                  // second SerpApi Shopping call.
                  lensCards: lensResult?.cards || [],
                  // Lens titles = the identity source of truth. For sports
                  // cards the filter votes the card YEAR from these rather
                  // than trusting Gemini's single field.
                  lensTitles: lensTitlesForVision,
                });
              } catch (err) {
                console.warn('[Lakkot listings] enrichment failed:', err.message);
                enrich = null;
              }
            }
            const listings = enrich?.listings || [];
            const marketPriceMin = enrich?.market_price_min ?? null;
            const marketPriceMax = enrich?.market_price_max ?? null;
            const marketPriceMedian = enrich?.market_price_median ?? null;
            const priceSource = enrich?.price_source || 'gemini';
            const listingsSource = enrich?.listings_source || 'none';
            // marketPrice for logScan: prefer the listings-derived MEDIAN (robust
            // to a single atypical listing — a (min+max)/2 midpoint let one 3174€
            // Speedy inflate a Soufflot cote to 1877€). Fall back to the range
            // midpoint (coins/sports paths that don't compute a median), then to
            // Gemini's band midpoint.
            const logMarketPrice = (marketPriceMedian != null)
              ? marketPriceMedian
              : (marketPriceMin != null && marketPriceMax != null)
                ? (marketPriceMin + marketPriceMax) / 2
                : (vision.estimated_price_min + vision.estimated_price_max) / 2;

            const logId = await logScan({
              userEmail:      scanUser?.email,
              userName:       scanUser?.name,
              platform:       client,
              domTitle:       rawTitle,
              imageBase64:    originalImageBase64,
              croppedImageBase64,
              route:          'gemini-vision',
              productName:    vision.display_title || vision.product_name,
              lensProductName: productName,
              shoppingQuery:  vision.query_shopping || null,
              resultType:     'ESTIMATION_RESULT',
              marketPrice:    logMarketPrice,
              askingPrice:    sellerPrice,
              // Explicitly no verdict on the Gemini path — estimations are
              // not backed by real sales data, showing STEAL/FAIR/OVERPRICED
              // would be misleading.
              verdict:        'ESTIMATION',
              sourcesCount:   listings.length,
              lensMatches:    (lensResult?.visualMatches || []).slice(0, 15).map(m => m.title || ''),
              lensSelected:   productName,
              langToggle:     language,
              country,
              productCategory: vision.category,
              variant:        vision.variant || null,
              gradingCompany: null,
              grade:          null,
              matchType:      'estimation',
              // v2 fields — safe to pass even if the columns don't exist
              // yet on Supabase; logScan strips unknowns.
              listingsCount:  listings.length,
              listingsSource,
              priceSource,
              listingsJson:   listings.length ? listings : null,
              // Coins pipeline diagnostics — nullable, only set for the
              // coins_money category when USE_COINS_PIPELINE is on.
              coinsQueryLevel:   coinsData?.query_level ?? null,
              coinsSalesCount:   coinsData?.sales_count ?? null,
              coinsSerpapiCalls: coinsSerpapiCalls || null,
              // Sports-cards pipeline diagnostics — nullable, only set for
              // sports_card scans. sports_lens_titles_count + sports_id_confidence
              // are the pair that validates the hybrid Lens+Gemini architecture:
              // slice scans by these two to see whether rich Lens context
              // actually raises identification confidence vs Gemini alone.
              sportsQueryLevel:      sportsCardData?.query_level ?? null,
              sportsSalesCount:      sportsCardData?.sales_count ?? null,
              sportsSerpapiCalls:    sportsSerpapiCalls || null,
              sportsScope:           sportsCardData?.scope ?? null,
              sportsIdConfidence:    (vision.category === 'sports_card') ? (typeof vision.id_confidence === 'number' ? vision.id_confidence : null) : null,
              sportsLensTitlesCount: (vision.category === 'sports_card') ? (Array.isArray(lensTitlesForVision) ? lensTitlesForVision.length : 0) : null,
            });
            // EXTENSION: it renders WEB_RESULT (photo + seller + price per
            // card), not ESTIMATION_RESULT. Map the vision listings to its card
            // shape so it gets the full product treatment. Field names differ:
            // vision uses seller/image_url/link/condition; the extension card
            // expects retailer/imageUrl/url/isSecondHand. Web clients skip this
            // and keep the ESTIMATION_RESULT below.
            if (client === 'extension') {
              const cards = listings.map((l) => ({
                title:        l.title,
                price:        l.price,
                currency:     l.currency || streamCurrency || 'EUR',
                retailer:     l.seller || l.source || null,
                imageUrl:     l.image_url || null,
                url:          l.link || null,
                hasPrice:     typeof l.price === 'number' && l.price > 0,
                isSecondHand: l.condition === 'used',
              }));
              return res.json({
                type:         'WEB_RESULT',
                productName:  vision.display_title || vision.product_name,
                cards,
                medianPrice:  logMarketPrice,
                priceSource,
                totalFound:   cards.length,
                sourcesCount: cards.length,
                pricesCount:  cards.filter((c) => c.hasPrice).length,
                sellerPrice,
                streamCurrency,
                quota,
                scanLogId:    logId,
              });
            }
            return res.json({
              type: 'ESTIMATION_RESULT',
              display_title:         vision.display_title || vision.product_name,
              product_name:          vision.product_name,
              brand:                 vision.brand,
              variant:               vision.variant,
              category:              vision.category,
              confidence:            vision.confidence,
              estimated_price_min:   vision.estimated_price_min,
              estimated_price_max:   vision.estimated_price_max,
              price_confidence:      vision.price_confidence,
              query_shopping:        vision.query_shopping,
              query_ebay:            vision.query_ebay,
              sellerPrice,
              streamCurrency,
              pipeline:              'gemini',
              // v2 enrichment fields — absent/empty means v1 behavior client-side
              listings,
              market_price_min:      marketPriceMin,
              market_price_max:      marketPriceMax,
              market_price_median:   marketPriceMedian,
              price_source:          priceSource,
              // Coins-specific enrichment. Absent for non-coin scans.
              // Frontend that doesn't know coins_data still renders the
              // v2 listings + market range above.
              coins_data:            coinsData || undefined,
              // Sports-cards enrichment. Same pattern as coins_data — absent
              // for non-sports scans, front falls back to v1 rendering.
              sports_card_data:      sportsCardData || undefined,
              quota,
              scanLogId:             logId,
            });
          }
          // Gemini said tcg_card or sneakers → intentionally fall through
          // to the legacy path. Route 1/2 detection above already had a
          // chance; if we're here they didn't fire. The legacy Shopping
          // path is a better fit than trusting a Gemini price band for
          // categories where we have real market data.
          if (vision) {
            console.log('[Lakkot vision] category=' + vision.category + ' → fall through to legacy pipeline');
          }
        } catch (err) {
          console.warn('[Lakkot vision] error, falling back to legacy:', err.message);
        }
      }

      // AI-first product identification: one Gemini Flash Lite call reads the
      // Lens titles and produces a clean Shopping query + structured identity
      // for ANY product category (sneakers, bags, toys, watches, ...). Falls
      // back to the legacy sneaker-specific regex/vote logic if Gemini fails
      // or returns garbage. See ai-product-id.js for cost/latency rationale.
      const aiIdentity = await extractProductIdentity(lensResult?.visualMatches || []);
      if (aiIdentity && aiIdentity.query) {
        loggedShoppingQuery = aiIdentity.query;
        // Gemini builds the Shopping query. For sneakers we ALSO use its
        // structured identity (brand/model/variant/category) to run the tri on
        // the results (filterByShoeIdentity) — this replaced the old style-code
        // filter. For every other category the basket is still priced as-is.
        console.log('[Lakkot] Unified: AI identity →', JSON.stringify({ brand: aiIdentity.brand, model: aiIdentity.model, variant: aiIdentity.variant, sku: aiIdentity.sku, category: aiIdentity.category, conf: aiIdentity.confidence }));
        const isSneaker = aiIdentity.category === 'sneaker';
        // Sneakers: build the Shopping query from the STRUCTURED identity
        // (brand+model+colorway+SKU) and strip blog/interrogative noise. A
        // title-derived query like "Date de sortie de la Air Jordan 4 ..."
        // starves Shopping and makes an in-stock shoe read as NO_DATA. Other
        // categories keep Gemini's query verbatim.
        let query = isSneaker ? (cleanSneakerQuery(aiIdentity) || aiIdentity.query) : aiIdentity.query;
        loggedShoppingQuery = query;
        try {
          let raw = await _timedShopping(timings, () => handleGoogleShopping(query, country));
          let basket = raw.cards || [];
          // Sneaker retry: an empty basket usually means a still-noisy query.
          // Try one minimal high-recall query (brand + style code) before
          // giving up. Keeps the common case at 2 SerpApi calls, 3 only here.
          if (isSneaker && basket.length === 0) {
            const retryQ = fallbackSneakerQuery(aiIdentity);
            if (retryQ && retryQ !== query) {
              console.log('[Lakkot] Unified: sneaker 0 results → retry query:', retryQ);
              raw = await _timedShopping(timings, () => handleGoogleShopping(retryQ, country));
              basket = raw.cards || [];
              query = retryQ;
              loggedShoppingQuery = retryQ;
            }
          }
          if (basket.length >= 1) {
            // Sneakers get the identity tri (tolerant gate + retail-cluster
            // median). Every other category keeps the raw-basket median.
            const sneak = isSneaker ? priceSneakerBasket(basket, aiIdentity) : null;
            if (sneak) {
              shoppingResult = { cards: sneak.cards, medianPrice: sneak.median, totalFound: sneak.cards.length };
              console.log(`[Lakkot] Unified: AI-path sneaker tri basket=${basket.length} kept=${sneak.keptCount} color=${sneak.colorCount} shown=${sneak.cards.length} retail=${sneak.retailCount} median=${sneak.median}`);
            } else {
              shoppingResult = { cards: basket, medianPrice: medianOf(basket), totalFound: basket.length };
              console.log('[Lakkot] Unified: AI-path basket', basket.length, 'median=' + shoppingResult.medianPrice);
            }
          } else {
            console.log('[Lakkot] Unified: AI query returned 0 Shopping results (after retry)');
          }
        } catch (err) {
          console.error('[Lakkot] Unified: AI-path shopping error:', err.message);
        }
      }

      // Legacy regex/vote path — runs ONLY when the AI path didn't produce
      // results (either AI failed entirely or its Shopping query returned 0
      // cards). Skipped when the AI path succeeded, so we don't overwrite
      // a good AI result with the noisier legacy query.
      const aiSucceeded = shoppingResult.cards.length > 0;
      if (!aiSucceeded) {
        // Single fallback — ONE Shopping call, no cascade. Reached when Gemini
        // was unavailable or its query returned 0. For sneakers with a
        // confident style code we build a style-code query; otherwise a loose
        // consensus-name query. The identity tri is applied when we have a
        // sneaker signal, exactly like the AI path — so a fallback sneaker is
        // priced on its retail cluster, not a raw median.
        const legacyId = buildIdentity(lensResult?.visualMatches || []);
        const phrase = extractCommonPhrase(lensResult?.visualMatches || []);
        // Strip blog/interrogative noise so a title-derived sneaker query
        // ("Date de sortie de la ...") does not starve Shopping.
        let fallbackQuery = legacyId.confident
          ? cleanSneakerQuery({ query: buildShoppingQuery(legacyId) })
          : (aiIdentity?.query || phrase || cleanLensName || productName);
        loggedShoppingQuery = fallbackQuery;
        if (fallbackQuery) {
          try {
            let raw = await _timedShopping(timings, () => handleGoogleShopping(fallbackQuery, country));
            let basket = raw.cards || [];
            // Retry once with a minimal brand + style-code query if empty.
            if (legacyId.confident && basket.length === 0) {
              const retryQ = fallbackSneakerQuery(legacyId);
              if (retryQ && retryQ !== fallbackQuery) {
                console.log('[Lakkot] Unified: fallback 0 results → retry query:', retryQ);
                raw = await _timedShopping(timings, () => handleGoogleShopping(retryQ, country));
                basket = raw.cards || [];
                fallbackQuery = retryQ;
                loggedShoppingQuery = retryQ;
              }
            }
            if (basket.length >= 1) {
              // Prefer Gemini's identity (has model+colorway); else synthesize
              // a minimal one from the style-code vote so the tri can still run.
              const triIdentity = aiIdentity || {
                brand: legacyId.brand, model: phrase || null, variant: null,
                category: legacyId.confident ? 'sneaker' : 'other',
              };
              const sneak = triIdentity.category === 'sneaker' ? priceSneakerBasket(basket, triIdentity) : null;
              if (sneak) {
                shoppingResult = { cards: sneak.cards, medianPrice: sneak.median, totalFound: sneak.cards.length };
                console.log(`[Lakkot] Unified: fallback sneaker tri basket=${basket.length} kept=${sneak.keptCount} color=${sneak.colorCount} shown=${sneak.cards.length} median=${sneak.median}`);
              } else {
                shoppingResult = { cards: basket, medianPrice: medianOf(basket), totalFound: basket.length };
                console.log('[Lakkot] Unified: fallback basket', basket.length, 'median=' + shoppingResult.medianPrice);
              }
            } else {
              // Confident sneaker but zero Shopping results → honest no-data
              // (do not trust Lens-priced matches for a sneaker). Loose
              // non-sneaker fallback leaves shoppingResult empty so the caller
              // can still fall back to Lens cards, as before.
              if (legacyId.confident) lowConfidence = true;
              console.log('[Lakkot] Unified: 0 Shopping results on fallback');
            }
          } catch (err) {
            console.error('[Lakkot] Unified: fallback shopping error:', err.message);
          }
        }
      }   // end if (!aiSucceeded) — close the AI-fallback gate

      // Prefer Shopping (more results, better median) over Lens visual matches.
      // When a confident style code yielded too few SKU matches, do NOT fall
      // back to the unreliable Lens-priced matches — return an honest null median.
      const usesShopping = shoppingResult.cards.length > 0;
      const finalCards = lowConfidence ? [] : (usesShopping ? shoppingResult.cards : (lensResult?.cards ?? []));
      const medianPrice = lowConfidence ? null : (shoppingResult.medianPrice ?? lensResult?.medianPrice ?? null);
      const webRoute = !productName ? 'lens-failed' : usesShopping ? 'lens-web-shopping' : 'lens-web-fallback';
      const webVerdict = computeVerdict(sellerPrice, medianPrice);
      const lensMatchTitles3 = (lensResult?.visualMatches || []).slice(0, 15).map(m => m.title || '');
      const logId = await logScan({ userEmail: scanUser?.email, userName: scanUser?.name, platform: client, domTitle: rawTitle, imageBase64: originalImageBase64, croppedImageBase64, route: webRoute, productName, lensProductName: productName, shoppingQuery: loggedShoppingQuery, resultType: medianPrice ? 'WEB_RESULT' : 'NO_DATA', marketPrice: medianPrice, askingPrice: sellerPrice, verdict: webVerdict, sourcesCount: finalCards.length, lensMatches: lensMatchTitles3, lensSelected: productName, langToggle: language, country, productCategory: 'Other', variant: 'Raw', gradingCompany: null, grade: null, matchType: medianPrice ? 'raw' : 'none' });

      return res.json({
        type: 'WEB_RESULT',
        productName,
        cards: finalCards,
        medianPrice,
        sourcesCount: finalCards.length,
        pricesCount: finalCards.filter(c => c.hasPrice).length,
        sellerPrice,
        streamCurrency,
        priceSource: usesShopping ? 'shopping' : 'lens',
        totalFound: usesShopping ? shoppingResult.totalFound : (lensResult?.sourcesCount ?? 0),
        quota,
        scanLogId: logId,
      });
    } catch (err) {
      console.error('[Lakkot] Unified scan error:', err.message);
      if (quotaPromise && !quota) quota = await quotaPromise;
      return res.json({ type: 'WEB_RESULT', productName: null, cards: [], medianPrice: null, sourcesCount: 0, pricesCount: 0, sellerPrice: null, streamCurrency: 'EUR', priceSource: 'lens', _error: err.message, quota });
    }
  }

  // google_lens: SerpApi Google Lens + Google Shopping — does not consume quota
  if (type === 'google_lens') {
    try {
      const sellerPrice = params.sellerPrice ?? null;
      const streamCurrency = params.streamCurrency ?? 'EUR';
      // Step 1: Google Lens identifies the product visually
      const lensResult = await handleGoogleLens(params.imageBase64);
      const productName = lensResult.productName ?? null;

      // Step 2: Google Shopping searches by product name for confirmed prices
      let shoppingResult = { cards: [], medianPrice: null, totalFound: 0 };
      if (productName) {
        try {
          shoppingResult = await handleGoogleShopping(productName, params.country || null);
          console.log(`[Lakkot] google_shopping: ${shoppingResult.cards.length} priced cards, median=${shoppingResult.medianPrice}`);
        } catch (shErr) {
          console.error('[Lakkot] google_shopping error (falling back to lens):', shErr.message);
        }
      }

      // Prefer shopping cards (all have confirmed prices), fall back to lens
      const usesShopping = shoppingResult.cards.length > 0;
      const finalCards = usesShopping ? shoppingResult.cards : lensResult.cards;
      const medianPrice = shoppingResult.medianPrice ?? lensResult.medianPrice;

      return res.json({
        type: 'WEB_DONE',
        productName,
        cards: finalCards,
        medianPrice,
        sourcesCount: finalCards.length,
        pricesCount: finalCards.filter(c => c.hasPrice).length,
        sellerPrice,
        streamCurrency,
        priceSource: usesShopping ? 'shopping' : 'lens',
        totalFound: usesShopping ? shoppingResult.totalFound : lensResult.sourcesCount,
      });
    } catch (err) {
      console.error('[Lakkot] google_lens error:', err.message);
      return res.json({ type: 'WEB_DONE', productName: null, cards: [], medianPrice: null, sourcesCount: 0, pricesCount: 0, sellerPrice: null, streamCurrency: 'EUR', priceSource: 'lens', _error: err.message });
    }
  }

  // Token validation + quota info (always fetch when token provided)
  let quota = null;
  if (process.env.REQUIRE_AUTH !== 'false') {
    const user = await validateAndCount(token, res);
    if (!user) return;
    const month = currentMonth();
    const scanCount = (!user.scan_reset_at || user.scan_reset_at.slice(0, 7) !== month) ? 0 : user.scan_count;
    const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
    quota = { email: user.email, remaining: Math.max(0, limit - scanCount), limit };
  } else if (token) {
    const { data: user } = await supabase.from('users').select('email, plan, scan_count, scan_reset_at, scan_limit_override').eq('token', token).single();
    if (user) {
      const month = currentMonth();
      const scanCount = (!user.scan_reset_at || user.scan_reset_at.slice(0, 7) !== month) ? 0 : user.scan_count;
      const limit = user.scan_limit_override ?? (PLAN_LIMITS[user.plan] ?? PLAN_LIMITS.free);
      quota = { email: user.email, remaining: Math.max(0, limit - scanCount), limit };
    }
  }

  try {
    let result;
    let scanLogIdOut = null;   // surfaced in the response so the extension can report client_total_ms
    if (type === 'analyze') {
      result = await handleAnalyze(params);
    } else if (type === 'manual') {
      // Instrument the manual-lookup path — used by typed queries AND by
      // multi-set picker tile-taps — so it gets the same timing + ebay_source
      // diagnostics as image scans. No Lens/Gemini here, only the eBay stage.
      const timings = { t0: Date.now(), lensMs: 0, gradeMs: 0, ebayMs: 0, shoppingMs: 0, serpApiCalls: 0 };
      _scanTimings = timings;
      result = await _timed(timings, 'ebayMs', () => handleManualLookup(params.cardName, params.language));
      // TCGPlayer for EN manual lookups
      if (params.language === 'EN' && result.card_name && result.card_number) {
        try {
          const tcgCard = { card_name: result.card_name, card_number: result.card_number, set_name: '', condition: 'Near Mint' };
          const tcgData = await fetchPokemonTCG(tcgCard);
          if (tcgData?.market_price_usd) {
            result.tcg_market_price = tcgData.market_price_usd;
            result.tcg_url = tcgData.tcg_url ?? null;
          }
        } catch (e) { console.warn('[Lakkot] TCG manual failed:', e.message); }
      }
      // Log manual lookup
      const manualUser = token ? (await supabase.from('users').select('email, name').eq('token', token).single()).data : null;
      const mp = result.market_price_usd ?? result.ebay_market_price ?? null;
      const v = mp ? 'NO_DATA' : 'NO_DATA'; // manual lookups don't have asking price for verdict
      if (mp) {
        const askP = result.seller_asking_price ?? null;
        const verdict = computeVerdict(askP, mp);
        scanLogIdOut = await logScan({ userEmail: manualUser?.email, userName: manualUser?.name, platform: params.client ?? null, domTitle: params.cardName, route: 'manual-lookup', productName: result.card_name, ebayQuery: result.ebay_search ?? params.cardName, resultType: mp ? 'CARD_RESULT' : 'NO_DATA', marketPrice: mp, verdict, ebaySalesCount: result.ebay_sales_count ?? 0, langToggle: params.language, productCategory: 'Pokemon', variant: 'Raw', gradingCompany: null, grade: null, matchType: mp ? 'raw' : 'none' });
      } else {
        scanLogIdOut = await logScan({ userEmail: manualUser?.email, userName: manualUser?.name, platform: params.client ?? null, domTitle: params.cardName, route: 'manual-lookup', productName: result.card_name, ebayQuery: params.cardName, resultType: 'NO_DATA', verdict: 'NO_DATA', langToggle: params.language, productCategory: 'Pokemon', variant: 'Raw', gradingCompany: null, grade: null, matchType: 'none' });
      }
    } else {
      return res.status(400).json({ error: 'unknown_type', type });
    }
    // scanLogIdOut lets the extension fire reportRenderTiming → client_total_ms
    // for manual-lookup scans (incl. picker tile-taps), same as image scans.
    if (result && typeof result === 'object') {
      const _mpOut = result.market_price_usd ?? result.ebay_market_price ?? null;
      const _tcgOut = result.tcg_market_price ?? null;
      const _src = [];
      if (_mpOut != null && _mpOut > 0) _src.push('ebay_sold');
      if (_tcgOut != null && _tcgOut > 0) _src.push('tcgplayer');
      result.sources_available = _src;
      result.tcg_currency_original = (_tcgOut != null && _tcgOut > 0) ? 'USD' : null;
      // params.language is only defined on the manual branch; analyze may not
      // carry a language here, so we fall back to null which the front handles.
      result.card_language = toCardLanguage(params && params.language);
      // Manual + analyze paths don't run grade detection (text-based query,
      // no image → no PSA slab OCR). Null tells the front to treat as raw.
      if (result.variant == null)         result.variant = null;
      if (result.grading_company == null) result.grading_company = null;
      if (result.grade == null)           result.grade = null;
    }
    return res.json({ ...result, scanLogId: scanLogIdOut, quota });
  } catch (err) {
    console.error('[Yamo] /scan error:', err.message);
    return res.status(500).json({ error: 'scan_failed', message: err.message });
  }
});

app.get('/', (req, res) => {
  const { challenge_code } = req.query;

  if (challenge_code) {
    const hash = crypto
      .createHash('sha256')
      .update(challenge_code + process.env.VERIFICATION_TOKEN + process.env.ENDPOINT_URL)
      .digest('hex');

    return res.status(200).json({ challengeResponse: hash });
  }

  res.status(200).send('OK');
});

app.post('/', (req, res) => {
  res.status(200).send('OK');
});

app.get('/sneakers', async (req, res) => {
  const query = req.query.q;
  const size = req.query.size;
  if (!query) return res.status(400).json({ error: 'Missing query param q' });
  try {
    // Try multiple query variants — kicks.dev indexes "Air Jordan", not "Nike Air Jordan"
    const variants = [
      query,
      query.replace(/^Nike\s+/i, ''),
      query.replace(/^Adidas\s+/i, ''),
      query.replace(/^(Nike|Adidas|Jordan|New Balance|Asics|Puma|Reebok|Converse|Vans)\s+/i, ''),
    ].filter((q, i, arr) => q && arr.indexOf(q) === i);

    let product = null;
    for (const q of variants) {
      const searchRes = await fetch(
        `https://api.kicks.dev/v1/products/search?query=${encodeURIComponent(q)}&limit=1`,
        { headers: { 'x-api-key': process.env.KICKSDB_API_KEY } }
      );
      const searchData = await searchRes.json();
      product = searchData?.data?.[0];
      if (product) break;
    }
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const priceRes = await fetch(
      `https://api.kicks.dev/v1/products/${product.id}/prices${size ? `?size=${size}` : ''}`,
      { headers: { 'x-api-key': process.env.KICKSDB_API_KEY } }
    );
    const priceData = await priceRes.json();

    return res.json({
      name: product.title,
      brand: product.brand,
      thumbnail: product.image,
      sku: product.sku,
      stockxPrice: priceData?.data?.stockx?.price || null,
      goatPrice: priceData?.data?.goat?.price || null,
      requestedSize: size || null,
      source: 'kicksdb'
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ─── Market price: StockX Algolia → GOAT Algolia fallback ────────────────────
app.get('/stockx', async (req, res) => {
  const query = req.query.q;
  const slug  = req.query.slug;
  if (!query && !slug) return res.status(400).json({ error: 'Missing q or slug param' });

  const searchQuery = query || slug.replace(/-/g, ' ');

  // Method 1: StockX via Algolia (try DSN then main cluster)
  for (const host of ['xw7sbct9ad-dsn.algolia.net', 'xw7sbct9ad.algolia.net']) {
    try {
      const r = await fetch(`https://${host}/1/indexes/products/query`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Algolia-Application-Id': 'XW7SBCT9AD',
          'X-Algolia-API-Key': '6b5e76b49705eb9f51a06d3c82f7acee',
        },
        body: JSON.stringify({ params: `query=${encodeURIComponent(searchQuery)}&hitsPerPage=1` }),
        signal: AbortSignal.timeout(5000),
      });
      console.log('[/stockx] StockX Algolia', host, '→', r.status);
      if (r.ok) {
        const d = await r.json();
        const hit = d?.hits?.[0];
        const lowestAsk = hit?.market?.lowestAsk ?? hit?.lowest_ask ?? null;
        const lastSale  = hit?.market?.lastSale  ?? hit?.last_sale  ?? null;
        if (lowestAsk != null || lastSale != null) {
          return res.json({ lowestAsk, lastSale, name: hit.name ?? hit.title ?? null, source: 'stockx' });
        }
      }
    } catch (e) { console.warn('[/stockx] StockX Algolia', host, 'failed:', e.message); }
  }

  // Method 2: GOAT via Algolia (similar market data, different source)
  try {
    const r = await fetch('https://2fwotdvm2o-dsn.algolia.net/1/indexes/product_variants_v2/query', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Algolia-Application-Id': '2FWOTDVM2O',
        'X-Algolia-API-Key': 'ac96de6a3afb9236e994f9c3c9a5ab9d',
      },
      body: JSON.stringify({ params: `query=${encodeURIComponent(searchQuery)}&hitsPerPage=1` }),
      signal: AbortSignal.timeout(5000),
    });
    console.log('[/stockx] GOAT Algolia →', r.status);
    if (r.ok) {
      const d = await r.json();
      const hit = d?.hits?.[0];
      const lowestAsk = hit?.lowest_listing_price_cents != null ? hit.lowest_listing_price_cents / 100 : null;
      const lastSale  = hit?.last_sold_price_cents      != null ? hit.last_sold_price_cents / 100      : null;
      console.log('[/stockx] GOAT hit:', hit?.name, '| ask:', lowestAsk, '| last:', lastSale);
      if (lowestAsk != null || lastSale != null) {
        return res.json({ lowestAsk, lastSale, name: hit.name ?? null, source: 'goat' });
      }
    }
  } catch (e) { console.warn('[/stockx] GOAT Algolia failed:', e.message); }

  return res.status(404).json({ error: 'Market price not found' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`eBay endpoint listening on port ${PORT}`));
