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
// "zapdos 145 vending" → { name: 'zapdos vending', number: '145' } (old cards: bare number)
function splitQuery(q) {
  const s = String(q || '').trim();
  const m = s.match(/\b([A-Za-z]{0,3}\d{1,3}\s*\/\s*[A-Za-z]{0,3}\d{1,3})\b/);
  if (m) return { name: s.replace(m[0], ' ').replace(/\s+/g, ' ').trim(), number: m[1].replace(/\s+/g, '') };
  const b = s.match(/(?:^|\s)(?:no\.?\s*)?(\d{1,3})(?=\s|$)/i);
  if (b) return { name: s.replace(b[0], ' ').replace(/\s+/g, ' ').trim(), number: b[1] };
  return { name: s, number: '' };
}

function cardNumberOf(c) {
  return c?.cardNumber ?? c?.number ?? c?.card_number ?? c?.collectorNumber ?? '';
}

// Never guess: every word of the asked name must be in the card's name or set,
// and the number must match exactly (with its total when one was asked).
// Several cards left with different prices → ambiguous → no match.
function totalOf(n) {
  const parts = String(n || '').split('/');
  return parts.length > 1 ? normNumber(parts[1]) : '';
}
function pickBest(cards, { name, number }) {
  if (!Array.isArray(cards) || !cards.length) return null;
  const tokens = String(name || '').toLowerCase().split(/[^a-z]+/).filter(t => t.length > 2);
  if (!tokens.length) return null;
  const wantNum = number ? normNumber(number) : '';
  const wantTotal = number ? totalOf(number) : '';
  const pool = cards.filter(c => {
    const hay = (String(c?.name || '') + ' ' + String(c?.setName ?? c?.set?.name ?? '')).toLowerCase();
    if (!tokens.every(t => hay.includes(t))) return false;
    if (!String(c?.name || '').toLowerCase().includes(tokens[0])) return false; // first word = the Pokémon
    if (!wantNum) return true;
    const cn = cardNumberOf(c);
    if (normNumber(cn) !== wantNum) return false;
    if (wantTotal) return totalOf(cn) === wantTotal;
    return totalOf(cn) === '';                     // bare number asked → card must not be "145/165"
  });
  if (!pool.length) return null;
  const prices = new Set(pool.map(c => c?.prices?.market ?? null));
  if (pool.length > 1 && prices.size > 1) return null;
  return pool[0];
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

async function pptSearch({ query, language, limit = 8, includeEbay = false, fetchImpl = fetch, timeoutMs = 8000 }) {
  const key = (process.env.PPT_API_KEY || '').trim();
  if (!key) throw new Error('PPT_API_KEY missing');
  const { name, number } = splitQuery(query);
  const params = new URLSearchParams({ search: number ? `${name} ${number}` : name, limit: String(limit) });
  const lang = pptLanguage(language);
  if (lang === 'japanese') params.set('language', 'japanese');
  if (includeEbay) params.set('includeEbay', 'true'); // graded sales by grade (+1 credit)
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
      image: best.imageCdnUrl400 || best.imageCdnUrl || best.imageUrl || null,
      url: best.tcgPlayerUrl || null,
      updatedAt: best.prices?.lastUpdated || best.updatedAt || null,
      ...extractPrices(best),
    } : null,
    ebay: includeEbay && best ? (best.ebay ?? null) : undefined,
    candidates: cards.slice(0, 10).map(c => ({ name: c?.name ?? null, set: c?.setName ?? null, number: cardNumberOf(c) || null, usd: c?.prices?.market ?? null })),
    shape: cards.length ? shapeOf(cards[0]) : shapeOf(json),
    creditsLeftToday: remaining,
  };
}

// Graded cards: PPT returns real sales (eBay + Fanatics) per grade under
// card.ebay.salesByGrade, keyed "psa10", "cgc9_5", "bgs10"…
function gradeKey(company, grade) {
  const c = String(company || '').toLowerCase().replace(/[^a-z]/g, '');
  const g = String(grade || '').trim().replace(',', '.').replace('.', '_').replace(/[^0-9_]/g, '');
  return c && g ? c + g : null;
}
// Price for one grade, in USD. Needs at least 3 sales. Uses PPT's recent
// "smart" price when PPT trusts it (medium/high, not flagged as outlier),
// otherwise the median of the sales.
function gradedPrice(ebay, company, grade) {
  const key = gradeKey(company, grade);
  const g = key && ebay && ebay.salesByGrade ? ebay.salesByGrade[key] : null;
  if (!g || !(g.count >= 3)) return null;
  const smart = g.smartMarketPrice;
  const outlier = !!(ebay.smartPriceOutlierByGrade && ebay.smartPriceOutlierByGrade[key]);
  const smartOk = smart && smart.price > 0 && !outlier && (smart.confidence === 'high' || smart.confidence === 'medium');
  const usd = smartOk ? smart.price : (g.medianPrice > 0 ? g.medianPrice : null);
  if (!(usd > 0)) return null;
  return { key, usd, count: g.count, median: g.medianPrice ?? null, method: smartOk ? 'smart' : 'median', lastSaleDate: g.lastSaleDate || null };
}

// Most recent sale days for one grade: [{ date, usd (average that day), count }],
// newest first. PPT gives sales per day, not per listing.
function gradedHistory(ebay, company, grade, limit = 7) {
  const key = gradeKey(company, grade);
  const h = key && ebay && ebay.priceHistory ? ebay.priceHistory[key] : null;
  if (!h || typeof h !== 'object') return [];
  return Object.entries(h)
    .filter(([d, v]) => /^\d{4}-\d{2}-\d{2}/.test(d) && v && v.average > 0 && v.count > 0)
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .slice(0, limit)
    .map(([d, v]) => ({ date: d.slice(0, 10), usd: v.average, count: v.count }));
}

// PPT replaces the eBay asking-price median only when the two stay within a
// factor 2 of each other; a bigger gap usually means a wrong card or a thin market.
function pptWithinGuard(pptEur, ebayEur) {
  if (!(pptEur > 0)) return false;
  if (!(ebayEur > 0)) return true;
  const ratio = pptEur / ebayEur;
  return ratio >= 0.5 && ratio <= 2;
}

module.exports = { gradeKey, gradedPrice, gradedHistory, pptWithinGuard, isPptConfigured, pptLanguage, normNumber, splitQuery, pickBest, extractPrices, shapeOf, pptSearch, PPT_BASE };
