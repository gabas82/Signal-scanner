// DCA РЕАЛЕН ИСТОРИЧЕСКИ WALK-FORWARD ТЕСТ §7 (2026-11-30, директива на
// собственика - "реална последователност на движенията, без future
// lookahead, НИКОГА не разширяваме структурния SL за да поберем DCA нива").
// Покрива:
// (A) runDcaHistoricalWalkForward - свещ по свещ sequencing, SL приоритет
//     над DCA/recovery, frozen при beyond_liquidation/below_min_order_size.
// (B) backtestDcaStrategiesOnEpisode - реюз на реален mrepisode + klines.
// (C) /dca-historical-backtest ендпойнт.
import { describe, it, expect, afterEach } from 'vitest';
import {
  runDcaHistoricalWalkForward, backtestDcaStrategiesOnEpisode, DCA_V2_STRATEGIES,
} from './worker/worker.js';
import worker from './worker/worker.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
}

describe('(A) runDcaHistoricalWalkForward', () => {
  it('невалиден вход -> null', () => {
    expect(runDcaHistoricalWalkForward({ candles: [], entryPrice: 100, side: 'long', baseMargin: 10, strategyKey: 'a_production_doubling' })).toBeNull();
    expect(runDcaHistoricalWalkForward({ candles: [[0, 100, 101, 99, 100]], entryPrice: 100, side: 'long', baseMargin: 10, strategyKey: 'no_such' })).toBeNull();
  });

  it('DCA1 се задейства в реалната свещ, после recovery в следващата - "recovered"', () => {
    const candles = [
      [0, 100, 101, 99, 100],
      [1, 100, 100, 85, 86],
      [2, 86, 95, 85, 91],
    ];
    const r = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling' });
    expect(r.outcome).toBe('recovered');
    expect(r.events.map(e => e.type)).toEqual(['entry', 'dca_add', 'recovery_partial_close']);
    expect(r.candlesToRecovery).toBe(2);
    expect(r.finalFreedMargin).toBeGreaterThan(0);
  });

  it('структурен SL има ПРИОРИТЕТ над DCA в СЪЩАТА свещ (никога не разширяван)', () => {
    const candles = [
      [0, 100, 101, 99, 100],
      [1, 100, 100, 70, 72], // low 70 <= SL(75) И <= trigger1(86.667) в СЪЩАТА свещ
    ];
    const r = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', structuralSl: 75 });
    expect(r.outcome).toBe('structural_sl_hit');
    expect(r.events.map(e => e.type)).toEqual(['entry', 'structural_sl_hit']);
    expect(r.finalRealizedPnl).toBeCloseTo(0.3 * (75 - 100), 5); // qty=baseMargin*leverage/entryPrice=0.3
  });

  it('никакво DCA/SL/recovery в предоставените свещи -> "still_open"', () => {
    const candles = [
      [0, 100, 101, 99, 100],
      [1, 100, 100.2, 98, 99], // под recoverPrice(100.3) и над trigger1(86.667)
    ];
    const r = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling' });
    expect(r.outcome).toBe('still_open');
    expect(r.finalRealizedPnl).toBeNull();
  });

  it('DCA отвъд собствения liqPrice -> "frozen_beyond_liquidation" (roiTriggerPct=110, при което trigger-ът пада под liq-а)', () => {
    const candles = [
      [0, 100, 101, 99, 100],
      [1, 100, 100, 60, 65], // low<=trigger1(63.33) -> DCA1
      [2, 65, 65, 40, 45], // low<=trigger2(45.68), но той Е ПОД prevLiq(48.81) -> freeze
    ];
    const r = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', roiTriggerPct: 110 });
    expect(r.outcome).toBe('frozen_beyond_liquidation');
  });

  it('minOrderNotionalUsd над изчисления размер -> "frozen_below_min_order_size"', () => {
    const candles = [
      [0, 100, 101, 99, 100],
      [1, 100, 100, 85, 86],
    ];
    const r = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', minOrderNotionalUsd: 1000000 });
    expect(r.outcome).toBe('frozen_below_min_order_size');
  });

  it('includeCosts приспада fee+slippage от realizedPnl при recovery', () => {
    const candles = [
      [0, 100, 101, 99, 100],
      [1, 100, 100, 85, 86],
      [2, 86, 95, 85, 91],
    ];
    const noCosts = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', includeCosts: false });
    const withCosts = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', includeCosts: true });
    expect(withCosts.finalRealizedPnl).toBeLessThan(noCosts.finalRealizedPnl);
  });

  it('SHORT - симетрично поведение (DCA нагоре, recovery надолу)', () => {
    const candles = [
      [0, 100, 101, 99, 100],
      [1, 100, 115, 100, 114], // high >= trigger1 (113.33) -> DCA1
      [2, 114, 115, 105, 108], // low <= recoverPrice -> recovery
    ];
    const r = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice: 100, side: 'short', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling' });
    expect(r.outcome).toBe('recovered');
  });
});

describe('(B) backtestDcaStrategiesOnEpisode', () => {
  function klines(count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const base = 100 - i * 0.5;
      out.push([i * 900000, String(base), String(base + 1), String(base - 1), String(base), '1', 0, '1', 1, '1', '1', '0']);
    }
    return out;
  }
  function router(count) {
    return async (url) => {
      if (String(url).includes('/klines')) return new Response(JSON.stringify(klines(count)), { status: 200 });
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }

  it('невалиден episode (без ss.entry/experimental) -> null', async () => {
    const result = await backtestDcaStrategiesOnEpisode({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, { episode: { symbol: 'EULUSDT', ss: {}, experimental: null } });
    expect(result).toBeNull();
  });

  it('реален episode + реални klines - връща резултат за всяка DCA_V2_STRATEGIES стратегия', async () => {
    globalThis.fetch = router(50);
    const episode = {
      id: 'ev-eul', symbol: 'EULUSDT',
      ss: { entry: { at: 0, price: 100, direction: 'long' } },
      experimental: { primarySl: 90 },
    };
    const env = { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const result = await backtestDcaStrategiesOnEpisode(env, { episode, baseMargin: 10 });
    expect(result.episodeId).toBe('ev-eul');
    expect(Object.keys(result.results)).toEqual(Object.keys(DCA_V2_STRATEGIES));
    for (const r of Object.values(result.results)) expect(r).toBeTruthy();
  });
});

describe('(C) /dca-historical-backtest ендпойнт', () => {
  function klines(count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const base = 100 - i * 0.5;
      out.push([i * 900000, String(base), String(base + 1), String(base - 1), String(base), '1', 0, '1', 1, '1', '1', '0']);
    }
    return out;
  }
  function router(count) {
    return async (url) => {
      if (String(url).includes('/klines')) return new Response(JSON.stringify(klines(count)), { status: 200 });
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/dca-historical-backtest${qs}`), env, { waitUntil() {} });
  const baseEnv = { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret', TELEMETRY_TOKEN: 'tok' };

  it('без/грешен token -> 401', async () => {
    expect((await call('?episodeId=ev1', baseEnv)).status).toBe(401);
  });

  it('липсващ episodeId -> 400', async () => {
    expect((await call('?token=tok', baseEnv)).status).toBe(400);
  });

  it('episodeId, който не съществува -> 404', async () => {
    const env = { ...baseEnv, ALERT_STATE: makeKv() };
    expect((await call('?token=tok&episodeId=missing', env)).status).toBe(404);
  });

  it('episode без зрял experimental/ss.entry -> 400', async () => {
    const kv = makeKv({ 'mrepisode:ev1': JSON.stringify({ symbol: 'EULUSDT', ss: {}, experimental: null }) });
    const env = { ...baseEnv, ALERT_STATE: kv };
    expect((await call('?token=tok&episodeId=ev1', env)).status).toBe(400);
  });

  it('реален episode - връща backtest резултат за всички стратегии', async () => {
    globalThis.fetch = router(50);
    const episode = { id: 'ev-eul', symbol: 'EULUSDT', ss: { entry: { at: 0, price: 100, direction: 'long' } }, experimental: { primarySl: 90 } };
    const kv = makeKv({ 'mrepisode:ev-eul': JSON.stringify(episode) });
    const env = { ...baseEnv, ALERT_STATE: kv };
    const res = await call('?token=tok&episodeId=ev-eul', env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.episodeId).toBe('ev-eul');
    expect(Object.keys(body.results)).toEqual(Object.keys(DCA_V2_STRATEGIES));
  });

  it('klines fetch неуспешен -> 502', async () => {
    globalThis.fetch = async () => new Response('relay down', { status: 500 });
    const episode = { id: 'ev-eul', symbol: 'EULUSDT', ss: { entry: { at: 0, price: 100, direction: 'long' } }, experimental: { primarySl: 90 } };
    const kv = makeKv({ 'mrepisode:ev-eul': JSON.stringify(episode) });
    const env = { ...baseEnv, ALERT_STATE: kv };
    const res = await call('?token=tok&episodeId=ev-eul', env);
    expect(res.status).toBe(502);
  });
});
