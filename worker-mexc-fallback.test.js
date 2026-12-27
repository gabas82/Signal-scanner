// MEXC РЕЗЕРВЕН ЦЕНОВИ ИЗТОЧНИК - ПЪЛЕН FALLBACK В PIPELINE-А (2026-11-28,
// изрично одобрено от потребителя след реалния /mexc-diag резултат, който
// потвърди MEXC reachability + реалните форми на kline отговорите). Тества
// РЕАЛНИЯ worker.js код, директен ESM import, огледално на
// worker-mexc-diag.test.js/worker-entry-telemetry-integrity.test.js.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import worker, {
  toMexcFuturesSymbol, fetchMexcSpotKlinesRaw, fetchMexcFuturesKlinesRaw, fetchAllKlinesForSymbol,
  MEXC_SPOT_INTERVAL_MAP, MEXC_FUTURES_INTERVAL_MAP, buildTelemetryRecord, fetchMexcLivePrice,
  calcMexcExecutionConfirmed,
} from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe('toMexcFuturesSymbol - *USDT -> *_USDT (MEXC futures конвенция)', () => {
  it('BTCUSDT -> BTC_USDT', () => expect(toMexcFuturesSymbol('BTCUSDT')).toBe('BTC_USDT'));
  it('1000SHIBUSDT -> 1000SHIB_USDT (quote суфикс, не целия символ)', () => {
    expect(toMexcFuturesSymbol('1000SHIBUSDT')).toBe('1000SHIB_USDT');
  });
  it('символ без USDT суфикс -> непроменен (defensive, не би трябвало да се случва в тая система)', () => {
    expect(toMexcFuturesSymbol('BTCBUSD')).toBe('BTCBUSD');
  });
});

describe('fetchMexcSpotKlinesRaw - /api/v3/klines, Binance-съвместим array-of-arrays (потвърдено през /mexc-diag)', () => {
  it('успешен отговор -> връща масива directно, БЕЗ адаптер', async () => {
    const sample = [[1700000000000, '100', '101', '99', '100.5', '10', 1700000300000, '1000']];
    let calledUrl;
    const fakeFetch = async (u) => { calledUrl = u; return new Response(JSON.stringify(sample), { status: 200 }); };
    const result = await fetchMexcSpotKlinesRaw('BTCUSDT', '1h', 200, fakeFetch);
    expect(result).toEqual(sample);
    expect(calledUrl).toContain('symbol=BTCUSDT');
    expect(calledUrl).toContain(`interval=${MEXC_SPOT_INTERVAL_MAP['1h']}`); // '60m', не '1h'
    expect(calledUrl).toContain('limit=200');
  });

  it('интервалите се мапват коректно за ВСИЧКИТЕ 5 (1h -> 60m е единствената реална разлика спрямо Binance-стила)', () => {
    expect(MEXC_SPOT_INTERVAL_MAP).toEqual({ '5m': '5m', '15m': '15m', '1h': '60m', '4h': '4h', '1d': '1d' });
  });

  it('HTTP грешка -> хвърля (за да сработи fallback веригата в fetchAllKlinesForSymbol)', async () => {
    const fakeFetch = async () => new Response('server error', { status: 500 });
    await expect(fetchMexcSpotKlinesRaw('BTCUSDT', '1h', 200, fakeFetch)).rejects.toThrow();
  });

  it('не-масив отговор -> хвърля (defensive, не приема произволен JSON)', async () => {
    const fakeFetch = async () => new Response(JSON.stringify({ not: 'an array' }), { status: 200 });
    await expect(fetchMexcSpotKlinesRaw('BTCUSDT', '1h', 200, fakeFetch)).rejects.toThrow();
  });
});

describe('fetchMexcFuturesKlinesRaw - /api/v1/contract/kline/{symbol}, ПАРАЛЕЛНИ масиви (НЕ Binance array-of-arrays, потвърдено през /mexc-diag)', () => {
  function makeParallelResponse() {
    return {
      success: true, code: 0,
      data: {
        time: [1700000000, 1700003600, 1700007200], // СЕКУНДИ, не ms
        open: [99, 100, 101], close: [100, 101, 102], high: [101, 102, 103], low: [98, 99, 100],
        // realOpen/realClose/.. умишлено РАЗЛИЧНИ от open/close/.. - проверка,
        // че адаптерът чете ИМЕННО real* (реални сделкови цени), не index price.
        realOpen: [199, 200, 201], realClose: [200, 201, 202], realHigh: [201, 202, 203], realLow: [198, 199, 200],
        vol: [10, 11, 12], amount: [1000, 1100, 1200],
      },
    };
  }

  it('конвертира параллелните масиви в array-of-arrays, използвайки real*, НЕ index-базираните open/close/high/low', async () => {
    const fakeFetch = async () => new Response(JSON.stringify(makeParallelResponse()), { status: 200 });
    const result = await fetchMexcFuturesKlinesRaw('BTCUSDT', '1h', 10, fakeFetch);
    expect(result).toHaveLength(3);
    // [openTime_ms, open, high, low, close, volume] - openTime = time*1000 (секунди -> ms)
    expect(result[0]).toEqual([1700000000000, 199, 201, 198, 200, 10]);
    expect(result[2]).toEqual([1700007200000, 201, 203, 200, 202, 12]);
  });

  it('URL-ът е path-param стил (/kline/{symbol}), НЕ query-param (огледално на ticker-а, където е обратното)', async () => {
    let calledUrl;
    const fakeFetch = async (u) => { calledUrl = u; return new Response(JSON.stringify(makeParallelResponse()), { status: 200 }); };
    await fetchMexcFuturesKlinesRaw('BTCUSDT', '1h', 10, fakeFetch);
    expect(calledUrl).toContain('/api/v1/contract/kline/BTC_USDT');
    expect(calledUrl).not.toContain('symbol=BTC_USDT'); // НЕ query param
    expect(calledUrl).toContain(`interval=${MEXC_FUTURES_INTERVAL_MAP['1h']}`); // 'Min60'
    expect(calledUrl).toContain('start='); // ограничава обема - без него MEXC връща ЦЯЛАТА история
  });

  it('интервалите се мапват коректно - MEXC futures конвенция (Min*/Hour*/Day1, няма Hour1)', () => {
    expect(MEXC_FUTURES_INTERVAL_MAP).toEqual({ '5m': 'Min5', '15m': 'Min15', '1h': 'Min60', '4h': 'Hour4', '1d': 'Day1' });
  });

  it('връща само последните `limit` свещи (най-новите), не цялата върната история', async () => {
    const fakeFetch = async () => new Response(JSON.stringify(makeParallelResponse()), { status: 200 });
    const result = await fetchMexcFuturesKlinesRaw('BTCUSDT', '1h', 2, fakeFetch);
    expect(result).toHaveLength(2);
    expect(result[0][0]).toBe(1700003600000); // не първия (1700000000000) - последните 2
  });

  it('HTTP грешка -> хвърля', async () => {
    const fakeFetch = async () => new Response('error', { status: 500 });
    await expect(fetchMexcFuturesKlinesRaw('BTCUSDT', '1h', 10, fakeFetch)).rejects.toThrow();
  });

  it('невалидна форма на отговора (success:false, или без data.time масив) -> хвърля', async () => {
    const fakeFetch1 = async () => new Response(JSON.stringify({ success: false, code: 404, message: 'Not Found' }), { status: 200 });
    await expect(fetchMexcFuturesKlinesRaw('BTCUSDT', '1h', 10, fakeFetch1)).rejects.toThrow();
    const fakeFetch2 = async () => new Response(JSON.stringify({ success: true, code: 0, data: {} }), { status: 200 });
    await expect(fetchMexcFuturesKlinesRaw('BTCUSDT', '1h', 10, fakeFetch2)).rejects.toThrow();
  });
});

describe('fetchAllKlinesForSymbol - orchestration: Binance -> MEXC futures -> MEXC spot верига', () => {
  function binanceKline(n = 1) {
    return Array.from({ length: n }, (_, i) => [1700000000000 + i * 3600000, '100', '101', '99', '100.5', '10', 1700000300000, '1000']);
  }

  it('Binance (relay) успешен -> priceSource:"binance", MEXC НИКОГА не се извиква', async () => {
    let mexcCalled = false;
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const mexcFetch = async () => { mexcCalled = true; throw new Error('should not be called'); };
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const result = await fetchAllKlinesForSymbol(env, 'BTCUSDT', mexcFetch);
    expect(result.priceSource).toBe('binance');
    expect(mexcCalled).toBe(false);
    expect(result.k15).toEqual(binanceKline(5));
  });

  it('Binance провал (напр. символ без Binance Futures листинг) -> пада към MEXC futures, priceSource:"mexc_futures"', async () => {
    globalThis.fetch = async () => { throw new Error('agent proxy: no rule or network setting allows this host'); };
    const mexcFuturesSample = {
      success: true, code: 0,
      data: { time: [1700000000], realOpen: [1], realHigh: [2], realLow: [0.5], realClose: [1.5], vol: [1] },
    };
    const mexcFetch = async (u) => new Response(JSON.stringify(mexcFuturesSample), { status: 200 });
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const result = await fetchAllKlinesForSymbol(env, 'NEWCOINUSDT', mexcFetch);
    expect(result.priceSource).toBe('mexc_futures');
    expect(result.k15[0]).toEqual([1700000000000, 1, 2, 0.5, 1.5, 1]);
  });

  it('Binance И MEXC futures провалят -> пада към MEXC spot, priceSource:"mexc_spot"', async () => {
    globalThis.fetch = async () => { throw new Error('relay down'); };
    const spotSample = [[1700000000000, '1', '2', '0.5', '1.5', '1', 1700000300000, '1']];
    const mexcFetch = async (u) => {
      if (u.includes('/contract/kline/')) throw new Error('futures also unreachable for this symbol');
      return new Response(JSON.stringify(spotSample), { status: 200 });
    };
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const result = await fetchAllKlinesForSymbol(env, 'SPOTONLYUSDT', mexcFetch);
    expect(result.priceSource).toBe('mexc_spot');
    expect(result.k15).toEqual(spotSample);
  });

  it('И трите източника провалят -> пропагира грешка (СЪЩОТО поведение както преди - символът се пропуска този тик)', async () => {
    globalThis.fetch = async () => { throw new Error('relay down'); };
    const mexcFetch = async () => { throw new Error('mexc also down'); };
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    await expect(fetchAllKlinesForSymbol(env, 'GHOSTUSDT', mexcFetch)).rejects.toThrow();
  });

  it('всичките 5 интервала се пренасочват ЗАЕДНО при fallback (не поотделно) - резултатът носи ЕДИН priceSource за всичките k15/k5/k1h/k4h/k1d', async () => {
    globalThis.fetch = async () => { throw new Error('relay down'); };
    const mexcFuturesSample = {
      success: true, code: 0,
      data: { time: [1700000000], realOpen: [1], realHigh: [2], realLow: [0.5], realClose: [1.5], vol: [1] },
    };
    const mexcFetch = async () => new Response(JSON.stringify(mexcFuturesSample), { status: 200 });
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const result = await fetchAllKlinesForSymbol(env, 'BTCUSDT', mexcFetch);
    for (const key of ['k15', 'k5', 'k1h', 'k4h', 'k1d']) {
      expect(result[key]).toBeTruthy();
    }
    expect(result.priceSource).toBe('mexc_futures');
  });
});

describe('buildTelemetryRecord - priceSource (observability-only, не участва в decision/score логиката)', () => {
  it('по подразбиране "binance" (стари/несвързани call sites остават валидни)', () => {
    const rec = buildTelemetryRecord({ symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion' });
    expect(rec.priceSource).toBe('binance');
  });
  it('подаден priceSource се пази непроменен', () => {
    const rec = buildTelemetryRecord({ symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion', priceSource: 'mexc_futures' });
    expect(rec.priceSource).toBe('mexc_futures');
  });
});

describe('scanSymbolSignals wiring - структурна проверка (fixture-ниво end-to-end е извън обхват, виж другите *-integrity.test.js)', () => {
  it('scanSymbolSignals използва fetchAllKlinesForSymbol (НЕ директни inline fetchKlinesWorker извиквания)', () => {
    // Сигнатурата получи 4-ти опционален параметър mexcLivePrice=null
    // (27.12.2026, MM+IMPULSEATR DIRECTIONAL SHADOW т.А - reuse-only MEXC
    // котировка, виж worker-mm-impulseatr-directional-shadow.test.js) -
    // обратно съвместимо, самата проверка тук (fetchAllKlinesForSymbol vs
    // inline fetchKlinesWorker) остава непроменена.
    const idx = workerSrc.indexOf("async function scanSymbolSignals(env, symbol, kvPrefix = 'sigstate', mexcLivePrice = null) {");
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 1200);
    expect(block).toContain('await fetchAllKlinesForSymbol(env, symbol)');
    expect(block).not.toContain('fetchKlinesWorker(env, symbol,');
  });
  it('и двете buildTelemetryRecord call sites (MEAN REVERSION + TREND CONTINUATION) подават priceSource', () => {
    // изключва function buildTelemetryRecord({ ... }) дефиницията (само CALL
    // sites) И ADAPTIVE SHORT call sites (13.12.2026, собствени записи,
    // setupMode: 'adaptive_short' - друга телеметрия, вижте worker-adaptive-
    // short.test.js) - MR/TC call sites разпознаваеми по "direction:
    // entryDirection" (споделена local променлива, адаптивния SHORT ползва
    // литерал 'short').
    const matches = [...workerSrc.matchAll(/buildTelemetryRecord\(\{\s*\n\s*symbol, direction: entryDirection,/g)];
    expect(matches.length).toBe(2);
    for (const m of matches) {
      const block = workerSrc.slice(m.index, m.index + 3000);
      const closeIdx = block.indexOf('\n      });');
      expect(closeIdx).toBeGreaterThan(-1);
      expect(block.slice(0, closeIdx)).toContain('priceSource,');
    }
  });
});

describe('fetchMexcLivePrice (2026-12-04, т.4; 2026-12-05 venue/candleAt; КОРЕКЦИЯ 12.12.2026 - ticker вместо kline, живи bid/ask/funding/обем) - futures първо, после spot fallback, никога не хвърля', () => {
  function futuresTicker({ lastPrice = 100, bid1 = 99.9, ask1 = 100.1, fundingRate = 0.0001, amount24 = 500000, timestamp = 1700000000000 } = {}) {
    return { success: true, code: 0, data: { contractId: 1, symbol: 'BTC_USDT', lastPrice, bid1, ask1, fundingRate, amount24, timestamp } };
  }
  it('futures успешен -> price/venue/candleAt + bid/ask/fundingPct/amount24, НЕ пада към spot', async () => {
    let spotCalled = false;
    const fakeFetch = async (u) => {
      if (String(u).includes('/contract/ticker')) return new Response(JSON.stringify(futuresTicker()), { status: 200 });
      spotCalled = true;
      return new Response(JSON.stringify({}), { status: 200 });
    };
    const result = await fetchMexcLivePrice('BTCUSDT', fakeFetch);
    expect(result).toEqual({ price: 100, venue: 'mexc_futures', candleAt: 1700000000000, bid: 99.9, ask: 100.1, fundingPct: 0.01, amount24: 500000 });
    expect(spotCalled).toBe(false);
  });
  it('futures грешка -> пада към spot bookTicker, връща {price:(bid+ask)/2, venue:"mexc_spot", candleAt:ЖИВ Date.now(), bid, ask, fundingPct:null, amount24:null}', async () => {
    const fakeFetch = async (u) => {
      if (String(u).includes('/contract/ticker')) return new Response('error', { status: 500 });
      return new Response(JSON.stringify({ symbol: 'BTCUSDT', bidPrice: '99.5', askPrice: '100.5', bidQty: '0.1', askQty: '0.2' }), { status: 200 });
    };
    const before = Date.now();
    const result = await fetchMexcLivePrice('BTCUSDT', fakeFetch);
    expect(result.price).toBeCloseTo(100, 6);
    expect(result.venue).toBe('mexc_spot');
    expect(result.bid).toBe(99.5);
    expect(result.ask).toBe(100.5);
    expect(result.fundingPct).toBeNull();
    expect(result.amount24).toBeNull();
    expect(result.candleAt).toBeGreaterThanOrEqual(before);
  });
  it('и futures, и spot недостъпни -> null, НИКОГА не хвърля', async () => {
    const fakeFetch = async () => new Response('error', { status: 500 });
    const result = await fetchMexcLivePrice('BTCUSDT', fakeFetch);
    expect(result).toBeNull();
  });
  it('futures success:false (валиден JSON, но неуспешен отговор) -> пада към spot', async () => {
    const fakeFetch = async (u) => {
      if (String(u).includes('/contract/ticker')) return new Response(JSON.stringify({ success: false, code: 1 }), { status: 200 });
      return new Response(JSON.stringify({ bidPrice: '50', askPrice: '50.2' }), { status: 200 });
    };
    const result = await fetchMexcLivePrice('BTCUSDT', fakeFetch);
    expect(result.venue).toBe('mexc_spot');
    expect(result.price).toBeCloseTo(50.1, 6);
  });
  it('spot връща невалидни/нечислови bid/ask -> null (не хвърля, не връща NaN)', async () => {
    const fakeFetch = async (u) => {
      if (String(u).includes('/contract/ticker')) return new Response('error', { status: 500 });
      return new Response(JSON.stringify({ bidPrice: 'not-a-number', askPrice: 'also-not' }), { status: 200 });
    };
    const result = await fetchMexcLivePrice('BTCUSDT', fakeFetch);
    expect(result).toBeNull();
  });
  it('futures без bid1/ask1 (невалидни) -> price/venue/candleAt остават, bid/ask null (честно "нямаме" вместо грешно число)', async () => {
    const fakeFetch = async (u) => new Response(JSON.stringify(futuresTicker({ bid1: null, ask1: NaN })), { status: 200 });
    const result = await fetchMexcLivePrice('BTCUSDT', fakeFetch);
    expect(result.price).toBe(100);
    expect(result.bid).toBeNull();
    expect(result.ask).toBeNull();
  });
});

describe('calcMexcExecutionConfirmed (12.12.2026, AVAAI follow-up - "5m свещта е референтна, не гарантира изпълнимост")', () => {
  const NOW = 1_800_000_000_000;
  it('futures venue, валиден bid<ask, достатъчен обем, прясна candleAt -> true', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: 99.9, ask: 100.1, amount24: 500000, candleAt: NOW }, NOW)).toBe(true);
  });
  it('spot venue (друг инструмент, basis риск) -> false, независимо от останалото', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_spot', bid: 99.9, ask: 100.1, amount24: 500000, candleAt: NOW }, NOW)).toBe(false);
  });
  it('липсващ bid/ask -> false', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: null, ask: 100.1, amount24: 500000, candleAt: NOW }, NOW)).toBe(false);
  });
  it('обърнат bid>=ask (повредени данни) -> false', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: 100.2, ask: 100.1, amount24: 500000, candleAt: NOW }, NOW)).toBe(false);
  });
  it('недостатъчен 24ч обем -> false', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: 99.9, ask: 100.1, amount24: 1000, candleAt: NOW }, NOW)).toBe(false);
  });
  it('null quote -> false, никога не хвърля', () => {
    expect(calcMexcExecutionConfirmed(null, NOW)).toBe(false);
  });
  // Жокер одит т.7 (25.12.2026) - candleAt (борсовия timestamp на самата
  // котировка) сега СЕ сравнява срещу now - закъсняла/кеширана котировка
  // не се третира като изпълнима.
  it('липсваща candleAt -> false (неизвестна свежест, честно непотвърдено, НЕ мълчаливо прието)', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: 99.9, ask: 100.1, amount24: 500000, candleAt: null }, NOW)).toBe(false);
  });
  it('candleAt точно на прага (60000мс) -> все още true', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: 99.9, ask: 100.1, amount24: 500000, candleAt: NOW - 60000 }, NOW)).toBe(true);
  });
  it('candleAt отвъд прага (60001мс) -> false, остаряла котировка', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: 99.9, ask: 100.1, amount24: 500000, candleAt: NOW - 60001 }, NOW)).toBe(false);
  });
  it('без подаден now -> default Date.now(), прясна candleAt спрямо реалния часовник -> true', () => {
    expect(calcMexcExecutionConfirmed({ venue: 'mexc_futures', bid: 99.9, ask: 100.1, amount24: 500000, candleAt: Date.now() })).toBe(true);
  });
});

describe('/mexc-diag endpoint - остава незасегнат от production fallback промяната (regression guard)', () => {
  it('все още работи с token+fetch мок, независимо от новите fetchAllKlinesForSymbol/fetchMexcFuturesKlinesRaw добавки', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
    const res = await worker.fetch(new Request('https://w.mock/mexc-diag?token=tok'), { TELEMETRY_TOKEN: 'tok' }, { waitUntil() {} });
    expect(res.status).toBe(200);
  });
});
