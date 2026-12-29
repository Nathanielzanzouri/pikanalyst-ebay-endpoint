'use strict';

// Pokemon Price Tracker (pokemonpricetracker.com) client — English and Japanese
// Pokémon cards only. Raw-card price = TCGPlayer market price (USD), based on
// TCGPlayer sales. French cards are NOT covered: keep eBay for those.
//
// The key lives in the PPT_API_KEY env var (Render). Nothing here is wired into
// user-facing scans: showing these prices in a paid product needs their Business
// plan. Today it is only reachable through the test endpoint in server.js.

const PPT_BASE = 'https://www.pokemonpricetracker.com/api/v2/cards';

function isPptConfigured() {
  return !!(process.env.PPT_API_KEY || '').trim();
}

// 'JP' / 'japanese' → the API's language value; anything else → English (default).
function pptLanguage(lang) {
  return /^(jp|ja|jpn|japanese)$/i.test(String(lang || '').trim()) ? 'japanese' : 'english';
}

// "173/165" → "173", "025/020" → "25", "TG12/TG30" → "TG12"
function normNumber(n) {
  const first = String(n || '').split('/')[0].trim().toUpperCase();
  return /^\d+$/.test(first) ? String(parseInt(first, 10)) : first;
}

// "pikachu 173/165" → { name: 'pikachu', number: '173/165' }
function splitQuery(q) {
  const s = String(q || '').trim();
  const m = s.match(/\b([A-Za-z]{0,3}\d{1,3}\s*\/\s*[A-Za-z]{0,3}\d{1,3})\b/);
  if (!m) return { name: s, number: '' };
  return { name: s.replace(m[0], ' ').replace(/\s+/g, ' ').trim(), number: m[1].replace(/\s+/g, '') };
}

function cardNumberOf(c) {
  return c?.cardNumber ?? c?.number ?? c?.card_number ?? c?.collectorNumber ?? '';
}

// Pick the card whose number matches; among those prefer the name match.
function pickBest(cards, { name, number }) {
  if (!Array.isArray(cards) || !cards.length) return null;
  const wantNum = number ? normNumber(number) : '';
  const tokens = String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2);
  const scored = cards.map(c => {
    const numOk = wantNum ? normNumber(cardNumberOf(c)) === wantNum : false;
    const title = String(c?.name || '').toLowerCase();
    const nameHits = tokens.filter(t => title.includes(t)).length;
    return { c, numOk, nameHits };
  });
  const pool = wantNum ? scored.filter(s => s.numOk) : scored;
  if (!pool.length) return null;           // number asked but not found → no guess
  pool.sort((a, b) => b.nameHits - a.nameHits);
  if (tokens.length && pool[0].nameHits === 0) return null;
  return pool[0].c;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

// Tolerant read: the reference page does not publish the full response schema.
function extractPrices(card) {
  const p = card?.prices || {};
  const out = { usdMarket: num(p.market), usdLow: num(p.low), eurCardmarket: null };
  const cm = card?.cardmarket || card?.cardMarket || p.cardmarket || p.cardMarket || null;
  if (cm && typeof cm === 'object') {
    out.eurCardmarket = num(cm.trend) ?? num(cm.trendPrice) ?? num(cm.avg30) ?? num(cm.averageSellPrice) ?? num(cm.avg) ?? num(cm.market) ?? num(cm.price) ?? null;
  }
  return out;
}

// Shape of the answer, names only — used to adapt the parser without logging data.
function shapeOf(v, depth = 0) {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0], depth + 1)] : [];
  if (v && typeof v === 'object') {
    if (depth >= 3) return '{…}';
    const o = {};
    for (const k of Object.keys(v).slice(0, 40)) o[k] = shapeOf(v[k], depth + 1);
    return o;
  }
  return typeof v;
}

async function pptSearch({ query, language, limit = 8, fetchImpl = fetch, timeoutMs = 8000 }) {
  const key = (process.env.PPT_API_KEY || '').trim();
  if (!key) throw new Error('PPT_API_KEY missing');
  const { name, number } = splitQuery(query);
  const params = new URLSearchParams({ search: number ? `${name} ${number}` : name, limit: String(limit) });
  const lang = pptLanguage(language);
  if (lang === 'japanese') params.set('language', 'japanese');
  const res = await fetchImpl(`${PPT_BASE}?${params}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const remaining = res.headers?.get?.('X-RateLimit-Daily-Remaining') ?? null;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`PPT HTTP ${res.status}`);
    err.status = res.status; err.body = body.slice(0, 300);
    throw err;
  }
  const json = await res.json();
  const cards = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : json?.data ? [json.data] : [];
  const best = pickBest(cards, { name, number });
  return {
    language: lang,
    asked: { name, number },
    found: cards.length,
    match: best ? {
      name: best.name ?? null,
      set: best.setName ?? best.set?.name ?? best.set ?? null,
      number: cardNumberOf(best) || null,
      ...extractPrices(best),
    } : null,
    shape: cards.length ? shapeOf(cards[0]) : shapeOf(json),
    creditsLeftToday: remaining,
  };
}

module.exports = { isPptConfigured, pptLanguage, normNumber, splitQuery, pickBest, extractPrices, shapeOf, pptSearch, PPT_BASE };
