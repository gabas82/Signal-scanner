// MEXC ДИАГНОСТИКА (т.3 от директивата 2026-11-26) - отговаря на въпроса
// "достижим ли е MEXC Spot/Futures ОТ САМАТА Cloudflare Workers edge мрежа".
// Виж коментара при runMexcDiagProbe в worker.js за пълния контекст (sandbox
// средата на тая conversation няма достъп до api.mexc.com, което не отговаря
// на реалния въпрос за Worker-а). Публични ticker ендпойнти - без търговски
// API ключ. Директен ESM import, огледално на другите *-diagnostics тестове.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import worker, {
  fetchMexcDiagEndpoint, runMexcDiagProbe, MEXC_DIAG_SPOT_URL, MEXC_DIAG_FUTURES_CANDIDATES,
  MEXC_DIAG_SPOT_KLINE_URL, MEXC_DIAG_FUTURES_KLINE_CANDIDATES, formatPrice,
  sparkCanFire, markSparkFired, sparkHistoryChanged, WATCHLIST,
} from './worker/worker.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe('fetchMexcDiagEndpoint - pure, inject-ваем fetch (без реална мрежова заявка в тестовете)', () => {
  it('успешен JSON отговор -> reachable:true, httpStatus, latencyMs, parsed sample', async () => {
    const fakeFetch = async () => new Response(JSON.stringify({ symbol: 'BTCUSDT', price: '95000.12' }), { status: 200 });
    const r = await fetchMexcDiagEndpoint('https://example.test/x', 'spot', fakeFetch);
    expect(r.reachable).toBe(true);
    expect(r.httpStatus).toBe(200);
    expect(r.sample).toEqual({ symbol: 'BTCUSDT', price: '95000.12' });
    expect(typeof r.latencyMs).toBe('number');
  });

  it('не-JSON отговор -> sample е суровия текст (orязан до 300 символа), без crash', async () => {
    const fakeFetch = async () => new Response('not json', { status: 200 });
    const r = await fetchMexcDiagEndpoint('https://example.test/x', 'spot', fakeFetch);
    expect(r.reachable).toBe(true);
    expect(r.sample).toBe('not json');
  });

  it('мрежова грешка (напр. proxy 403 "no rule allows this host") -> reachable:false, error непразен', async () => {
    const fakeFetch = async () => { throw new Error('agent proxy: no rule or network setting allows this host'); };
    const r = await fetchMexcDiagEndpoint('https://example.test/x', 'futures', fakeFetch);
    expect(r.reachable).toBe(false);
    expect(r.error).toContain('no rule');
  });

  it('timeout (AbortSignal.timeout) -> error:"timeout", разграничено от истинска network грешка', async () => {
    const timeoutErr = new DOMException('The operation timed out.', 'TimeoutError');
    const fakeFetch = async () => { throw timeoutErr; };
    const r = await fetchMexcDiagEndpoint('https://example.test/x', 'spot', fakeFetch);
    expect(r.reachable).toBe(false);
    expect(r.error).toBe('timeout');
  });
});

describe('runMexcDiagProbe - orchestration: spot + НЯКОЛКО futures кандидата паралелно', () => {
  // futures URL-ът на MEXC смени домейн (contract.mexc.com -> api.mexc.com,
  // 19.01.2026) и може да ползва path- вместо query-param стил - виж
  // коментара при MEXC_DIAG_FUTURES_CANDIDATES в worker.js. Нито един кандидат
  // не е лично потвърден (sandbox няма достъп до mexc.com), затова тестваме
  // ВСИЧКИТЕ наведнъж, за да получим пълна картина от едно /mexc-diag извикване.
  it('извиква spot+spotKline URL-ите + ВСИЧКИТЕ futures ticker/kline кандидати, връща at + пълните резултати', async () => {
    const calledUrls = [];
    const fakeFetch = async (u) => { calledUrls.push(u); return new Response(JSON.stringify({ ok: true }), { status: 200 }); };
    const result = await runMexcDiagProbe(fakeFetch);
    const expectedUrls = [
      MEXC_DIAG_SPOT_URL, MEXC_DIAG_SPOT_KLINE_URL,
      ...MEXC_DIAG_FUTURES_CANDIDATES.map(c => c.url),
      ...MEXC_DIAG_FUTURES_KLINE_CANDIDATES.map(c => c.url),
    ];
    expect(calledUrls.sort()).toEqual(expectedUrls.sort());
    expect(result.spot.label).toBe('spot');
    expect(result.spotKline.label).toBe('spot_kline');
    expect(result.futuresCandidates).toHaveLength(MEXC_DIAG_FUTURES_CANDIDATES.length);
    expect(result.futuresCandidates.map(f => f.label).sort()).toEqual(MEXC_DIAG_FUTURES_CANDIDATES.map(c => c.label).sort());
    expect(result.futuresKlineCandidates).toHaveLength(MEXC_DIAG_FUTURES_KLINE_CANDIDATES.length);
    expect(result.futuresKlineCandidates.map(f => f.label).sort()).toEqual(MEXC_DIAG_FUTURES_KLINE_CANDIDATES.map(c => c.label).sort());
    expect(typeof result.at).toBe('number');
  });

  it('spot достижим, НЯКОИ futures кандидати не -> всеки се вижда независимо (не "all or nothing")', async () => {
    const workingCandidate = MEXC_DIAG_FUTURES_CANDIDATES[1].url;
    const fakeFetch = async (u) => {
      if (u === MEXC_DIAG_SPOT_URL || u === workingCandidate) return new Response(JSON.stringify({ price: '1' }), { status: 200 });
      throw new Error('blocked');
    };
    const result = await runMexcDiagProbe(fakeFetch);
    expect(result.spot.reachable).toBe(true);
    const working = result.futuresCandidates.find(f => f.url === workingCandidate);
    const blocked = result.futuresCandidates.filter(f => f.url !== workingCandidate);
    expect(working.reachable).toBe(true);
    expect(blocked.every(f => f.reachable === false)).toBe(true);
  });
});

describe('/mexc-diag endpoint - read-only, token-защитен (огледално на /liq-diagnostics)', () => {
  const call = (path, env) => worker.fetch(new Request(`https://w.mock${path}`), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('/mexc-diag', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
    expect((await call('/mexc-diag?token=bad', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
    expect((await call('/mexc-diag?token=x', {})).status).toBe(401); // без изобщо конфигуриран TELEMETRY_TOKEN -> fail-closed
  });

  it('коректен token -> 200, връща spot+futuresCandidates диагностика (fetch мокнат)', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ symbol: 'BTCUSDT', price: '95000' }), { status: 200 });
    const res = await call('/mexc-diag?token=tok', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.spot.reachable).toBe(true);
    expect(body.futuresCandidates.every(f => f.reachable === true)).toBe(true);
  });

  it('endpoint-ът НЕ пише в KV (чист read-only, нулев производствен товар)', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 });
    const kv = { put: async () => { throw new Error('/mexc-diag must not write to KV'); }, get: async () => { throw new Error('/mexc-diag must not read KV either - no dependency on it'); } };
    const res = await call('/mexc-diag?token=tok', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: kv });
    expect(res.status).toBe(200);
  });
});

// MEXC SYMBOL CHECK (2026-12-06, 1000SATS SHORT казус - "всички основни нива
// изписани като 0.000007, контрактът не беше открит в MEXC") - /mexc-diag
// по-горе е hardcoded на BTCUSDT, нямаше начин да проверим ПРОИЗВОЛЕН символ
// живо (futures контракт съществува ли, с каква реална цена/формат).
describe('/mexc-symbol-check endpoint - произволен символ, futures+spot+fetchMexcLivePrice наведнъж', () => {
  const call = (path, env) => worker.fetch(new Request(`https://w.mock${path}`), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('/mexc-symbol-check?symbol=BTCUSDT', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
    expect((await call('/mexc-symbol-check?symbol=BTCUSDT&token=bad', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });

  it('без symbol параметър -> 400', async () => {
    const res = await call('/mexc-symbol-check?token=tok', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(400);
  });

  it('futures намерен -> ok:true, lastCandle, mexcFuturesSymbol конвертиран', async () => {
    globalThis.fetch = async (u) => {
      if (String(u).includes('/contract/kline/')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: { time: [1700000000], realOpen: [1], realHigh: [1], realLow: [1], realClose: [1.0000071], vol: [1] } }), { status: 200 });
      }
      if (String(u).includes('/contract/ticker')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: { lastPrice: 1.0000071, bid1: 1.0000070, ask1: 1.0000072, fundingRate: 0.0001, amount24: 500000, timestamp: 1700000000000 } }), { status: 200 });
      }
      return new Response(JSON.stringify([[1700000000000, '1', '1', '1', '1.0000072', '1']]), { status: 200 });
    };
    const res = await call('/mexc-symbol-check?token=tok&symbol=1000SATSUSDT', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.symbol).toBe('1000SATSUSDT');
    expect(body.mexcFuturesSymbol).toBe('1000SATS_USDT');
    expect(body.futures.ok).toBe(true);
    expect(body.futures.candleCount).toBe(1);
    expect(body.fetchMexcLivePriceResult.venue).toBe('mexc_futures');
  });

  it('futures контракт не намерен (HTTP грешка) -> ok:false, error, пада към spot резултат отделно', async () => {
    globalThis.fetch = async (u) => {
      if (String(u).includes('/contract/kline/') || String(u).includes('/contract/ticker')) return new Response('not found', { status: 404 });
      if (String(u).includes('/ticker/bookTicker')) return new Response(JSON.stringify({ bidPrice: '0.49', askPrice: '0.51' }), { status: 200 });
      return new Response(JSON.stringify([[1700000000000, '1', '1', '1', '0.5', '1']]), { status: 200 });
    };
    const res = await call('/mexc-symbol-check?token=tok&symbol=UNKNOWNUSDT', { TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.futures.ok).toBe(false);
    expect(body.futures.error).toBeTruthy();
    expect(body.spot.ok).toBe(true);
    expect(body.fetchMexcLivePriceResult.venue).toBe('mexc_spot'); // fetchMexcLivePrice пада към spot самостоятелно
  });

  it('endpoint-ът НЕ пише в KV', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify([]), { status: 200 });
    const kv = { put: async () => { throw new Error('must not write to KV'); } };
    const res = await call('/mexc-symbol-check?token=tok&symbol=BTCUSDT', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: kv });
    expect(res.status).toBe(200);
  });
});

// formatPrice (2026-12-06, 1000SATS SHORT казус - "всички основни нива
// изписани като 0.000007") - огледално на signal-logic.test.js формат-тестовете.
describe('formatPrice (worker.js) - адаптивна точност за много малки цени', () => {
  it('непроменено поведение за >=0.0001 (byte-identical спрямо преди фикса)', () => {
    expect(formatPrice(65000)).toBe('65,000.00');
    expect(formatPrice(3.14159)).toBe('3.1416');
    expect(formatPrice(0.0001234)).toBe('0.000123');
  });
  it('0.000001<=p<0.0001 -> 8 decimals, разграничава близки стойности (1000SATS-стил)', () => {
    expect(formatPrice(0.0000064)).toBe('0.00000640');
    expect(formatPrice(0.0000071)).toBe('0.00000710'); // на 6 decimals и двете биха станали "0.000007"
  });
  it('p<0.000001 -> 10 decimals', () => {
    expect(formatPrice(0.00000000646)).toBe('0.0000000065');
  });
  it('null -> null (непроменено)', () => {
    expect(formatPrice(null)).toBeNull();
  });
});

// EXTERNAL SOURCE REACHABILITY (2026-12-06, собственикът предложи farside.co.uk
// (ETF)/cryptoquant.com (on-chain)/data-api.binance.vision (спот)) - sandbox
// средата няма достъп до тях - нужна е живата Worker edge проверка, огледално
// на /mexc-diag прецедента.
describe('/external-source-check endpoint - farside/cryptoquant/binance-spot reachability от Worker edge-а', () => {
  const call = (path, env) => worker.fetch(new Request(`https://w.mock${path}`), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('/external-source-check', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
    expect((await call('/external-source-check?token=bad', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });

  it('коректен token -> 200, проверява ВСИЧКИТЕ 4 фиксирани хоста наведнъж (fetch мокнат)', async () => {
    globalThis.fetch = async (u) => new Response(JSON.stringify({ ok: true, url: String(u) }), { status: 200 });
    const res = await call('/external-source-check?token=tok', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    const labels = body.results.map(r => r.label);
    expect(labels).toEqual(['farside_etf', 'cryptoquant_apis', 'binance_spot_ticker', 'binance_spot_klines']);
    expect(body.results.every(r => r.reachable === true)).toBe(true);
  });

  it('недостижим хост -> reachable:false, error, НЕ хвърля за останалите (Promise.all не fail-fast спира другите)', async () => {
    globalThis.fetch = async (u) => {
      if (String(u).includes('farside.co.uk')) throw new Error('connect_rejected');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const res = await call('/external-source-check?token=tok', { TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    const farside = body.results.find(r => r.label === 'farside_etf');
    const others = body.results.filter(r => r.label !== 'farside_etf');
    expect(farside.reachable).toBe(false);
    expect(others.every(r => r.reachable === true)).toBe(true);
  });

  it('endpoint-ът НЕ пише в KV', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 });
    const kv = { put: async () => { throw new Error('must not write to KV'); } };
    const res = await call('/external-source-check?token=tok', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: kv });
    expect(res.status).toBe(200);
  });
});

// RELAY LIVE DIAGNOSTIC (2026-12-05, след разширяването на DO relay-я с
// /spot-ticker и /spot-klines - "провери след деплоя както новите spot
// endpoints, така и досегашните futures endpoints").
describe('/relay-diag endpoint - потвърждава живите relay routes (стари futures + нови spot)', () => {
  const call = (path, env) => worker.fetch(new Request(`https://w.mock${path}`), env, { waitUntil() {} });
  const baseEnv = { TELEMETRY_TOKEN: 'tok', RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'super-secret-relay-token' };

  it('без/грешен TELEMETRY token -> 401', async () => {
    expect((await call('/relay-diag', baseEnv)).status).toBe(401);
    expect((await call('/relay-diag?token=bad', baseEnv)).status).toBe(401);
  });

  it('relay не конфигуриран (липсва RELAY_URL/RELAY_TOKEN) -> 500, не 401/200', async () => {
    const res = await call('/relay-diag?token=tok', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(500);
  });

  it('коректен token -> 200, проверява 8 съществуващи futures + 2 нови spot route-а', async () => {
    globalThis.fetch = async (u) => new Response(JSON.stringify({ ok: true }), { status: 200 });
    const res = await call('/relay-diag?token=tok&symbol=BTCUSDT', baseEnv);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.symbol).toBe('BTCUSDT');
    const labels = body.results.map(r => r.label);
    expect(labels).toEqual([
      'futures_klines', 'futures_ticker', 'futures_ticker24hr', 'futures_funding',
      'futures_longshort', 'futures_openinterest', 'futures_takerlongshort', 'futures_depth',
      'spot_ticker', 'spot_klines',
    ]);
    expect(body.results.every(r => r.reachable === true && r.httpStatus === 200)).toBe(true);
  });

  it('RELAY_TOKEN стойността НИКОГА не се echo-ва в отговора - url полето е редактирано', async () => {
    globalThis.fetch = async (u) => new Response(JSON.stringify({ ok: true }), { status: 200 });
    const res = await call('/relay-diag?token=tok', baseEnv);
    const body = await res.json();
    const bodyText = JSON.stringify(body);
    expect(bodyText).not.toContain('super-secret-relay-token');
    expect(body.results.every(r => r.url.includes('token=***'))).toBe(true);
  });

  it('недостижим route (напр. spot пада) -> reachable:false само за него, другите непроменени', async () => {
    globalThis.fetch = async (u) => {
      if (String(u).includes('/spot-ticker')) throw new Error('connect_rejected');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const res = await call('/relay-diag?token=tok', baseEnv);
    const body = await res.json();
    const spot = body.results.find(r => r.label === 'spot_ticker');
    const others = body.results.filter(r => r.label !== 'spot_ticker');
    expect(spot.reachable).toBe(false);
    expect(others.every(r => r.reachable === true)).toBe(true);
  });
});

// markSparkFired prevKey (2026-12-05, т.1 от директивата - SPARK история за
// NEW/STRENGTHENING/WEAKENING/UNCHANGED/смяна на посоката).
describe('markSparkFired - prevKey (чисто добавъчно, не променя sparkCanFire)', () => {
  it('първо маркиране (state.spark празен) -> prevKey:null', () => {
    const state = {};
    markSparkFired(state, 'long:spark');
    expect(state.spark.key).toBe('long:spark');
    expect(state.spark.prevKey).toBeNull();
    expect(typeof state.spark.at).toBe('number');
  });

  it('второ маркиране -> prevKey е СТАРИЯ key (за STRENGTHENING/WEAKENING/смяна на посоката класификация)', () => {
    const state = {};
    markSparkFired(state, 'long:earlyWatch');
    markSparkFired(state, 'long:spark');
    expect(state.spark.prevKey).toBe('long:earlyWatch');
    expect(state.spark.key).toBe('long:spark');
  });

  it('смяна на посоката -> prevKey/key показват двете различни посоки директно', () => {
    const state = {};
    markSparkFired(state, 'long:spark');
    markSparkFired(state, 'short:spark');
    expect(state.spark.prevKey).toBe('long:spark');
    expect(state.spark.key).toBe('short:spark');
  });

  it('sparkCanFire остава байт-идентична (не зависи от prevKey)', () => {
    const state = { spark: { key: 'long:spark', prevKey: 'long:earlyWatch', at: 1000 } };
    expect(sparkCanFire(state, 'long:spark')).toBe(false);
    expect(sparkCanFire(state, 'short:spark')).toBe(true);
    expect(sparkCanFire(state, 'none')).toBe(false);
  });
});

// sparkHistoryChanged (2026-12-05, Вариант Б - "регистрираме и действителното
// излизане от активно SPARK състояние"). ОТДЕЛНА от sparkCanFire нарочно -
// sparkCanFire пази известията (никога не пали за 'none'), sparkHistoryChanged
// пази историята (пали и за 'none' - доказано отпадане).
describe('sparkHistoryChanged - отделна от sparkCanFire, пали и при отпадане до "none"', () => {
  it('key активен и различен от текущия -> true (огледално на sparkCanFire за този случай)', () => {
    const state = { spark: { key: 'long:earlyWatch', prevKey: null, at: 1000 } };
    expect(sparkHistoryChanged(state, 'long:spark')).toBe(true);
  });

  it('key е "none", но текущият запис е активен -> true (ТУК Е РАЗЛИКАТА от sparkCanFire, която би върнала false)', () => {
    const state = { spark: { key: 'long:spark', prevKey: null, at: 1000 } };
    expect(sparkHistoryChanged(state, 'none')).toBe(true);
    expect(sparkCanFire(state, 'none')).toBe(false);
  });

  it('key непроменен -> false (никакви излишни KV записи при реално непроменено състояние)', () => {
    const state = { spark: { key: 'long:spark', prevKey: null, at: 1000 } };
    expect(sparkHistoryChanged(state, 'long:spark')).toBe(false);
  });

  it('няма предишен запис (state.spark undefined), key е "none" -> false (нищо за записване)', () => {
    const state = {};
    expect(sparkHistoryChanged(state, 'none')).toBe(false);
  });

  it('интеграционен сценарий: отпадане после повторно влизане -> prevKey коректно показва доказан "none" преход (NEW при повторно влизане)', () => {
    const state = {};
    markSparkFired(state, 'long:spark'); // първа активация
    // "отпада" - sparkHistoryChanged(state, 'none') е true, markSparkFired се вика с 'none'
    expect(sparkHistoryChanged(state, 'none')).toBe(true);
    markSparkFired(state, 'none');
    expect(state.spark).toEqual({ key: 'none', prevKey: 'long:spark', at: expect.any(Number) });
    // повторно влизане
    expect(sparkHistoryChanged(state, 'long:strongSpark')).toBe(true);
    markSparkFired(state, 'long:strongSpark');
    expect(state.spark.prevKey).toBe('none'); // доказан NONE -> SPARK преход за classifySparkChange
  });

  it('wiring в scanSymbolSignals - markSparkFired се вика през sparkHistoryChanged, НЕ през sparkFired (структурна проверка)', () => {
    const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');
    const idx = workerSrc.indexOf('const sparkFired = sparkCanFire(state, sparkKey);');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 400);
    expect(block).toContain('if (sparkHistoryChanged(state, sparkKey)) markSparkFired(state, sparkKey);');
    expect(block).not.toContain('if (sparkFired) markSparkFired');
  });
});

// /spark-state endpoint (2026-12-05) - read-only изложение на вече пазеното
// state.spark per символ, за SPARK таба (signal-scanner.html) да изведе
// категорията на промяната + точния час, вместо часа на презареждането.
describe('/spark-state endpoint - излага state.spark за watchlist символите', () => {
  const call = (path, env) => worker.fetch(new Request(`https://w.mock${path}`), env, { waitUntil() {} });
  function makeKv(preset = {}) {
    return { get: async (key) => (key in preset ? JSON.stringify(preset[key]) : null), put: async () => {} };
  }

  it('без/грешен token -> 401', async () => {
    expect((await call('/spark-state', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv() })).status).toBe(401);
    expect((await call('/spark-state?token=bad', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv() })).status).toBe(401);
  });

  it('без symbols параметър -> целия WATCHLIST, по 1 резултат на символ', async () => {
    const res = await call('/spark-state?token=tok', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.length).toBe(WATCHLIST.length);
    expect(body.results.every(r => r.spark === null)).toBe(true);
  });

  it('с symbols параметър -> само подадените символи, в същия ред', async () => {
    const preset = {
      'sigstate:BTCUSDT': { spark: { key: 'long:spark', prevKey: 'long:earlyWatch', at: 1700000000000 } },
      'sigstate:ETHUSDT': { spark: { key: 'short:earlyWatch', prevKey: null, at: 1700000100000 } },
    };
    const res = await call('/spark-state?token=tok&symbols=BTCUSDT,ETHUSDT', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv(preset) });
    const body = await res.json();
    expect(body.results).toEqual([
      { symbol: 'BTCUSDT', spark: { key: 'long:spark', prevKey: 'long:earlyWatch', at: 1700000000000 } },
      { symbol: 'ETHUSDT', spark: { key: 'short:earlyWatch', prevKey: null, at: 1700000100000 } },
    ]);
  });

  it('символ без записано state.spark -> spark:null, НЕ хвърля', async () => {
    const res = await call('/spark-state?token=tok&symbols=BTCUSDT', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv({ 'sigstate:BTCUSDT': {} }) });
    const body = await res.json();
    expect(body.results).toEqual([{ symbol: 'BTCUSDT', spark: null }]);
  });

  it('endpoint-ът НЕ пише в KV (read-only)', async () => {
    const kv = { get: async () => null, put: async () => { throw new Error('must not write to KV'); } };
    const res = await call('/spark-state?token=tok&symbols=BTCUSDT', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: kv });
    expect(res.status).toBe(200);
  });
});
