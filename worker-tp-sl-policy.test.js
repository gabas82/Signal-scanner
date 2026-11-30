// §8 - SL ЗАЩИТА СЛЕД ЧАСТИЧНО ЗАТВАРЯНЕ (2026-11-30, директива на
// собственика - STO референтен случай: TP1 печалба, после остатъкът удари
// НЕПРОМЕНЕНИЯ оригинален SL -> обща загуба). Покрива:
// (A) computeProtectiveSlPct - затворената формула.
// (B) simulateTpLadderRunnerWithSlPolicy - original/breakeven/dynamic.
// (C) compareSlPoliciesAfterPartialClose.
// (D) /tp-sl-policy-compare ендпойнт.
import { describe, test, it, expect, afterEach } from 'vitest';
import {
  computeProtectiveSlPct, simulateTpLadderRunnerWithSlPolicy, compareSlPoliciesAfterPartialClose,
} from './worker/worker.js';
import worker from './worker/worker.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
}

describe('(A) computeProtectiveSlPct', () => {
  it('невалиден вход -> null', () => {
    expect(computeProtectiveSlPct({ realizedWeightedPct: 1, remainingPct: 0 })).toBeNull();
  });
  it('решава точния % нужен, за да удържи protectionFloorPct', () => {
    // реализирани 2% на 40% от позицията, остатък 60% - искаме общо 0%:
    // 2 + 0.6*x = 0 -> x = -3.333%
    expect(computeProtectiveSlPct({ realizedWeightedPct: 2, remainingPct: 60, protectionFloorPct: 0 })).toBeCloseTo(-3.333, 2);
  });
});

describe('(B) simulateTpLadderRunnerWithSlPolicy - STO тип сценарий (TP1 печалба, после рязък разворот)', () => {
  const tpLadder = [
    { level: 1, price: 98, closePct: 40, source: 'test' },
    { level: 2, price: 94, closePct: 35, source: 'test' },
    { level: 3, price: 90, closePct: 25, source: 'test' },
  ];
  const candles = [
    [0, 100, 101, 97, 98], // TP1 (SHORT, low<=98)
    [1, 98, 115, 97, 112], // рязък разворот нагоре - original SL(110) удрян
  ];

  it("'original' - СЪЩОТО поведение като STO реалния случай (обща загуба, НЕПРОМЕНЕН SL)", () => {
    const r = simulateTpLadderRunnerWithSlPolicy({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpLadder, atr: 5, slPolicy: 'original' });
    expect(r.outcome).toBe('sl_before_full_ladder');
    expect(r.realizedPct).toBeLessThan(0);
    expect(r.slAdjustments[0].effectiveSlPrice).toBe(110); // непроменен
  });

  it("'breakeven' - SL се мести на входа СЛЕД TP1, предпазва от обща загуба в този сценарий", () => {
    const r = simulateTpLadderRunnerWithSlPolicy({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpLadder, atr: 5, slPolicy: 'breakeven' });
    expect(r.slAdjustments[0].effectiveSlPrice).toBe(100);
    expect(r.realizedPct).toBeGreaterThan(0);
  });

  it("'dynamic' - SL се решава точно до protectionFloorPct (default 0) - общ резултат ~0, не отрицателен", () => {
    const r = simulateTpLadderRunnerWithSlPolicy({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpLadder, atr: 5, slPolicy: 'dynamic' });
    expect(r.realizedPct).toBeCloseTo(0, 5);
  });

  it("'dynamic' с positive protectionFloorPct - заключва РЕАЛНА минимална печалба, не само breakeven", () => {
    const r = simulateTpLadderRunnerWithSlPolicy({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpLadder, atr: 5, slPolicy: 'dynamic', protectionFloorPct: 1 });
    expect(r.realizedPct).toBeCloseTo(1, 4);
  });

  it("'original' запазва ТОЧНОТО поведение на вече шитнатия simulateTpLadderRunner (regression guard)", () => {
    const r = simulateTpLadderRunnerWithSlPolicy({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpLadder, atr: 5, slPolicy: 'original' });
    expect(r.realizedPct).toBeCloseTo(-5.2, 2);
  });

  it('LONG - симетрично (SL политиката работи и за LONG устойчив разворот надолу)', () => {
    const longLadder = [
      { level: 1, price: 102, closePct: 40, source: 'test' },
      { level: 2, price: 106, closePct: 35, source: 'test' },
      { level: 3, price: 110, closePct: 25, source: 'test' },
    ];
    const longCandles = [
      [0, 100, 103, 99, 102], // TP1
      [1, 102, 103, 85, 88], // разворот надолу, original SL(90) удрян
    ];
    const original = simulateTpLadderRunnerWithSlPolicy({ candles: longCandles, entryPrice: 100, direction: 'long', slPrice: 90, tpLadder: longLadder, atr: 5, slPolicy: 'original' });
    const breakeven = simulateTpLadderRunnerWithSlPolicy({ candles: longCandles, entryPrice: 100, direction: 'long', slPrice: 90, tpLadder: longLadder, atr: 5, slPolicy: 'breakeven' });
    expect(breakeven.realizedPct).toBeGreaterThan(original.realizedPct);
  });

  it('ладерът се затваря изцяло ПРЕДИ SL политиката да бъде изпитана - "ladder_fully_closed", без значение от slPolicy', () => {
    const fullCandles = [
      [0, 100, 101, 91, 92],
      [1, 92, 93, 85, 86],
      [2, 86, 87, 79, 80],
    ];
    const fullLadder = [
      { level: 1, price: 92, closePct: 40, source: 'test' },
      { level: 2, price: 86, closePct: 35, source: 'test' },
      { level: 3, price: 80, closePct: 25, source: 'test' },
    ];
    const r = simulateTpLadderRunnerWithSlPolicy({ candles: fullCandles, entryPrice: 100, direction: 'short', slPrice: 150, tpLadder: fullLadder, atr: 5, slPolicy: 'dynamic' });
    expect(r.outcome).toBe('ladder_fully_closed');
  });
});

describe('(C) compareSlPoliciesAfterPartialClose', () => {
  it('невалиден вход -> null', () => {
    expect(compareSlPoliciesAfterPartialClose({ candles: [], entryPrice: null, direction: 'long', slPrice: 90, tpLadder: [] })).toBeNull();
  });

  it('връща резултат за всичките 3 политики на ИДЕНТИЧЕН вход', () => {
    const tpLadder = [{ level: 1, price: 98, closePct: 40, source: 'test' }, { level: 2, price: 94, closePct: 35, source: 'test' }, { level: 3, price: 90, closePct: 25, source: 'test' }];
    const candles = [[0, 100, 101, 97, 98], [1, 98, 115, 97, 112]];
    const cmp = compareSlPoliciesAfterPartialClose({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpLadder, atr: 5 });
    expect(Object.keys(cmp.results)).toEqual(['original', 'breakeven', 'dynamic']);
    expect(cmp.results.original.realizedPct).toBeLessThan(cmp.results.breakeven.realizedPct);
  });
});

describe('(D) /tp-sl-policy-compare ендпойнт', () => {
  function klines(count, priceFn) {
    const step = 900000;
    const out = [];
    for (let i = 0; i < count; i++) {
      const [o, h, l, c] = priceFn(i);
      out.push([i * step, String(o), String(h), String(l), String(c), '1', i * step + step - 1, '1', 1, '1', '1', '0']);
    }
    return out;
  }
  function router(count, priceFn) {
    return async (url) => {
      if (String(url).includes('/klines')) return new Response(JSON.stringify(klines(count, priceFn)), { status: 200 });
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock${qs}`), env, { waitUntil() {} });
  const baseEnv = { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret', TELEMETRY_TOKEN: 'tok' };

  it('без/грешен token -> 401', async () => {
    globalThis.fetch = router(2, () => [100, 101, 99, 100]);
    expect((await call('/tp-sl-policy-compare?symbol=THE&entryPrice=100&direction=short&slPrice=110', baseEnv)).status).toBe(401);
  });

  it('липсващи параметри (без episodeId) -> 400', async () => {
    expect((await call('/tp-sl-policy-compare?token=tok&symbol=THE&entryPrice=100&direction=short', baseEnv)).status).toBe(400);
  });

  it('episodeId, който не съществува -> 404', async () => {
    const env = { ...baseEnv, ALERT_STATE: makeKv() };
    expect((await call('/tp-sl-policy-compare?token=tok&episodeId=missing', env)).status).toBe(404);
  });

  it('ръчни параметри - STO тип сценарий, връща всичките 3 политики', async () => {
    globalThis.fetch = router(2, (i) => (i === 0 ? [100, 101, 97, 98] : [98, 115, 97, 112]));
    const tpVariants = JSON.stringify([{ price: 98, source: 'test' }, { price: 94, source: 'test' }]);
    const res = await call(`/tp-sl-policy-compare?token=tok&symbol=STOUSDT&entryPrice=100&direction=short&slPrice=110&atr=5&tpVariants=${encodeURIComponent(tpVariants)}`, baseEnv);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.original.realizedPct).toBeLessThan(0);
    expect(body.results.breakeven.realizedPct).toBeGreaterThan(body.results.original.realizedPct);
  });

  it('episodeId - реюзва РЕАЛНИТЕ записани entry/SL/tpVariants от mrepisode', async () => {
    globalThis.fetch = router(2, (i) => (i === 0 ? [100, 101, 97, 98] : [98, 115, 97, 112]));
    const episode = {
      symbol: 'STOUSDT',
      ss: { entry: { at: 0, price: 100, direction: 'short' } },
      experimental: { primarySl: 110, tpVariants: [{ price: 98, source: 'vp_poc_target' }], entryZone: { low: 98.75, high: 101.25 } },
    };
    const kv = makeKv({ 'mrepisode:ev-sto': JSON.stringify(episode) });
    const env = { ...baseEnv, ALERT_STATE: kv };
    const res = await call('/tp-sl-policy-compare?token=tok&episodeId=ev-sto', env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entryPrice).toBe(100);
    expect(body.slPrice).toBe(110);
    expect(body.results.original).toBeTruthy();
  });

  it('klines fetch неуспешен -> 502', async () => {
    globalThis.fetch = async () => new Response('relay down', { status: 500 });
    const res = await call('/tp-sl-policy-compare?token=tok&symbol=STOUSDT&entryPrice=100&direction=short&slPrice=110&tpVariants=%5B%7B%22price%22%3A98%7D%5D', baseEnv);
    expect(res.status).toBe(502);
  });
});
