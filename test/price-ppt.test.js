'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { pptLanguage, normNumber, splitQuery, pickBest, extractPrices, pptSearch } = require('../price-ppt');

test('language mapping: only Japanese is special, French is never sent', () => {
  assert.equal(pptLanguage('JP'), 'japanese');
  assert.equal(pptLanguage('japanese'), 'japanese');
  assert.equal(pptLanguage('EN'), 'english');
  assert.equal(pptLanguage('FR'), 'english');
  assert.equal(pptLanguage(undefined), 'english');
});

test('card number normalisation', () => {
  assert.equal(normNumber('173/165'), '173');
  assert.equal(normNumber('025/020'), '25');
  assert.equal(normNumber('TG12/TG30'), 'TG12');
});

test('query split', () => {
  assert.deepEqual(splitQuery('pikachu 173/165'), { name: 'pikachu', number: '173/165' });
  assert.deepEqual(splitQuery('charizard base set'), { name: 'charizard base set', number: '' });
  assert.deepEqual(splitQuery('zapdos 145 vending'), { name: 'zapdos vending', number: '145' });
});

test('pickBest needs name and number to match exactly, never guesses', () => {
  const cards = [
    { name: 'Pikachu', cardNumber: '025/165', prices: { market: 1 } },
    { name: 'Pikachu - 173/165', cardNumber: '173/165', prices: { market: 50 } },
  ];
  assert.equal(pickBest(cards, { name: 'pikachu', number: '173/165' }).prices.market, 50);
  assert.equal(pickBest(cards, { name: 'pikachu', number: '199/165' }), null);
  assert.equal(pickBest(cards, { name: 'mewtwo', number: '173/165' }), null);
});

test('pickBest rejects the wrong matches seen in production tests', () => {
  // "zapdos 145" (old Japanese card) must not become "Zapdos ex - 145/165"
  assert.equal(pickBest([{ name: 'Zapdos ex - 145/165', setName: 'SV2a: Pokemon Card 151', cardNumber: '145/165', prices: { market: 0.42 } }], { name: 'zapdos', number: '145' }), null);
  // "hitmonlee 106" must not become "Gravity Mountain - 138/106"
  assert.equal(pickBest([{ name: 'Gravity Mountain - 138/106', setName: 'SV8', cardNumber: '138/106', prices: { market: 6.85 } }], { name: 'hitmonlee', number: '106' }), null);
  // same name and number in two sets with different prices → ambiguous
  assert.equal(pickBest([
    { name: 'Zapdos', setName: 'Vending A', cardNumber: '145', prices: { market: 60 } },
    { name: 'Zapdos', setName: 'Fossil', cardNumber: '145', prices: { market: 20 } },
  ], { name: 'zapdos', number: '145' }), null);
  // a set word in the query settles it
  assert.equal(pickBest([
    { name: 'Zapdos', setName: 'Vending A', cardNumber: '145', prices: { market: 60 } },
    { name: 'Zapdos', setName: 'Fossil', cardNumber: '145', prices: { market: 20 } },
  ], { name: 'zapdos vending', number: '145' }).prices.market, 60);
});

test('extractPrices reads market, low and a Cardmarket value when present', () => {
  assert.deepEqual(extractPrices({ prices: { market: 12.5, low: 9 } }), { usdMarket: 12.5, usdLow: 9, eurCardmarket: null });
  assert.equal(extractPrices({ prices: { market: 12.5 }, cardmarket: { trend: 10.2 } }).eurCardmarket, 10.2);
  assert.deepEqual(extractPrices({}), { usdMarket: null, usdLow: null, eurCardmarket: null });
});

test('pptSearch sends the key as Bearer, adds language only for Japanese, returns the match', async () => {
  process.env.PPT_API_KEY = 'test-key';
  let seen;
  const fake = async (url, opts) => {
    seen = { url, auth: opts.headers.Authorization };
    return { ok: true, headers: { get: () => '19990' }, json: async () => ({ data: [{ name: 'Meloetta EX', cardNumber: '025/020', setName: 'Shiny Collection', prices: { market: 51.2, low: 40 } }] }) };
  };
  const r = await pptSearch({ query: 'meloetta 025/020', language: 'JP', fetchImpl: fake });
  assert.equal(seen.auth, 'Bearer test-key');
  assert.match(seen.url, /language=japanese/);
  assert.equal(r.match.usdMarket, 51.2);
  assert.equal(r.creditsLeftToday, '19990');
  await pptSearch({ query: 'pikachu 173/165', language: 'EN', fetchImpl: fake });
  assert.doesNotMatch(seen.url, /language=/);
  delete process.env.PPT_API_KEY;
});

test('pptSearch reports an HTTP error without leaking the key', async () => {
  process.env.PPT_API_KEY = 'secret-key';
  const fake = async () => ({ ok: false, status: 401, headers: { get: () => null }, text: async () => 'unauthorized' });
  await assert.rejects(() => pptSearch({ query: 'x 1/2', fetchImpl: fake }), (e) => e.status === 401 && !String(e.message).includes('secret-key'));
  delete process.env.PPT_API_KEY;
});

const { gradeKey, gradedPrice, pptWithinGuard } = require('../price-ppt');
test('graded: key, price choice and minimum sales', () => {
  assert.equal(gradeKey('PSA', '10'), 'psa10');
  assert.equal(gradeKey('CGC', '9.5'), 'cgc9_5');
  const ebay = { salesByGrade: {
    psa10: { count: 29, medianPrice: 55.2, smartMarketPrice: { price: 65, confidence: 'high' }, lastSaleDate: '2026-12-05' },
    cgc10: { count: 76, medianPrice: 20.4, smartMarketPrice: { price: 16.6, confidence: 'low' } },
    cgc8:  { count: 1, medianPrice: 8.4, smartMarketPrice: { price: 8.4, confidence: 'low' } },
    psa9:  { count: 11, medianPrice: 21, smartMarketPrice: { price: 14, confidence: 'medium' } },
  }, smartPriceOutlierByGrade: { psa9: true } };
  assert.equal(gradedPrice(ebay, 'PSA', '10').usd, 65);
  assert.equal(gradedPrice(ebay, 'CGC', '10').usd, 20.4);   // low confidence -> median
  assert.equal(gradedPrice(ebay, 'PSA', '9').usd, 21);      // flagged outlier -> median
  assert.equal(gradedPrice(ebay, 'CGC', '8'), null);        // fewer than 3 sales
  assert.equal(gradedPrice(ebay, 'BGS', '10'), null);
  assert.equal(gradedPrice(null, 'PSA', '10'), null);
});
test('guard: PPT becomes the main price only within x0.5..x2 of eBay', () => {
  assert.equal(pptWithinGuard(5.43, 10.69), true);
  assert.equal(pptWithinGuard(5059.99, 1201.24), false);
  assert.equal(pptWithinGuard(4.94, 11.73), false);
  assert.equal(pptWithinGuard(10, null), true);
  assert.equal(pptWithinGuard(null, 10), false);
});

test('graded history: newest sale days first, bad rows dropped', () => {
  const { gradedHistory } = require('../price-ppt');
  const ebay = { priceHistory: { psa10: {
    '2026-12-24': { average: 51.11, count: 1 }, '2026-12-28': { average: 63.995, count: 2 },
    '2026-12-27': { average: 56, count: 1 }, '2026-12-01': { average: 0, count: 0 } } } };
  const d = gradedHistory(ebay, 'PSA', '10', 2);
  assert.deepEqual(d, [{ date: '2026-12-28', usd: 63.995, count: 2 }, { date: '2026-12-27', usd: 56, count: 1 }]);
  assert.deepEqual(gradedHistory(ebay, 'CGC', '10'), []);
  assert.deepEqual(gradedHistory(null, 'PSA', '10'), []);
});
