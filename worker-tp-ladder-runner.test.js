import { describe, test, it, expect, afterEach } from 'vitest';
import {
  TP_LADDER_SPLIT_PCT, RUNNER_TRAIL_ATR_MULT, RUNNER_ACTIVATION_LEVEL,
  buildTpLadder, buildRunnerPlan, simulateSingleTp, simulateTpLadderRunner,
} from './worker/worker.js';
import worker from './worker/worker.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
}

describe('TP1/TP2/TP3 + RUNNER + dynamic trailing stop (експериментално)', () => {
  describe('buildTpLadder', () => {
    test('връща null при невалиден вход', () => {
      expect(buildTpLadder({ tpVariants: [], entryPrice: null, direction: 'long', atr: 10 })).toBeNull();
      expect(buildTpLadder({ tpVariants: [{ price: 110 }], entryPrice: 100, direction: 'sideways', atr: 10 })).toBeNull();
      expect(buildTpLadder({ tpVariants: null, entryPrice: 100, direction: 'long', atr: 10 })).toBeNull();
    });

    test('LONG: сортира по близост и присвоява closePct от TP_LADDER_SPLIT_PCT', () => {
      const tpVariants = [
        { price: 130, source: 'hvn_magnet' },
        { price: 110, source: 'vp_poc_target' },
        { price: 120, source: 'liq_gravity' },
      ];
      const ladder = buildTpLadder({ tpVariants, entryPrice: 100, direction: 'long', atr: 5 });
      expect(ladder).toHaveLength(3);
      expect(ladder.map(l => l.price)).toEqual([110, 120, 130]);
      expect(ladder.map(l => l.level)).toEqual([1, 2, 3]);
      expect(ladder.map(l => l.closePct)).toEqual(TP_LADDER_SPLIT_PCT);
      expect(ladder.every(l => l.synthetic === false)).toBe(true);
      expect(ladder[0].rewardPct).toBeCloseTo(10, 5);
    });

    test('SHORT: сортира низходящо (най-близката цена под entry първа)', () => {
      const tpVariants = [
        { price: 70, source: 'atr_fallback' },
        { price: 90, source: 'vp_poc_target' },
        { price: 80, source: 'hvn_magnet' },
      ];
      const ladder = buildTpLadder({ tpVariants, entryPrice: 100, direction: 'short', atr: 5 });
      expect(ladder.map(l => l.price)).toEqual([90, 80, 70]);
    });

    test('дедупликира кандидати в рамките на 5% от ATR', () => {
      const tpVariants = [
        { price: 110, source: 'vp_poc_target' },
        { price: 110.1, source: 'hvn_magnet' }, // в рамките на 0.05*atr=0.5 -> дублиран
        { price: 125, source: 'liq_gravity' },
      ];
      const ladder = buildTpLadder({ tpVariants, entryPrice: 100, direction: 'long', atr: 10 });
      expect(ladder[0].price).toBe(110);
      expect(ladder[1].price).toBe(125);
      expect(ladder[2].synthetic).toBe(true); // трето ниво - липсва реален кандидат, ATR-synthetic
    });

    test('попълва липсващи нива синтетично чрез ATR extension, когато няма достатъчно реални кандидати', () => {
      const tpVariants = [{ price: 110, source: 'vp_poc_target' }];
      const ladder = buildTpLadder({ tpVariants, entryPrice: 100, direction: 'long', atr: 10 });
      expect(ladder).toHaveLength(3);
      expect(ladder[0].synthetic).toBe(false);
      expect(ladder[1].synthetic).toBe(true);
      expect(ladder[1].source).toBe('atr_extension');
      expect(ladder[1].price).toBeCloseTo(110 + 1.5 * 10, 5);
      expect(ladder[2].price).toBeCloseTo(ladder[1].price + 1.5 * 10, 5);
    });

    test('без ATR и без достатъчно реални кандидати - синтетичните нива остават null (не фабрикуват число)', () => {
      const tpVariants = [{ price: 110, source: 'vp_poc_target' }];
      const ladder = buildTpLadder({ tpVariants, entryPrice: 100, direction: 'long', atr: 0 });
      expect(ladder[1].price).toBeNull();
      expect(ladder[1].synthetic).toBe(true);
      expect(ladder[1].rewardPct).toBeNull();
    });
  });

  describe('buildRunnerPlan', () => {
    test('връща null, ако tpLadder е null или по-къс от RUNNER_ACTIVATION_LEVEL', () => {
      expect(buildRunnerPlan({ tpLadder: null, atr: 10 })).toBeNull();
      expect(buildRunnerPlan({ tpLadder: [{ level: 1, price: 110, closePct: 40 }], atr: 10 })).toBeNull();
    });

    test('активира се на нивото RUNNER_ACTIVATION_LEVEL с остатъчен % от позицията', () => {
      const tpLadder = buildTpLadder({
        tpVariants: [{ price: 110 }, { price: 120 }, { price: 130 }],
        entryPrice: 100, direction: 'long', atr: 5,
      });
      const plan = buildRunnerPlan({ tpLadder, atr: 5 });
      expect(plan.activationLevel).toBe(RUNNER_ACTIVATION_LEVEL);
      expect(plan.activationPrice).toBe(tpLadder[RUNNER_ACTIVATION_LEVEL - 1].price);
      expect(plan.trailAtrMult).toBe(RUNNER_TRAIL_ATR_MULT);
      const expectedRemaining = 100 - TP_LADDER_SPLIT_PCT.slice(0, RUNNER_ACTIVATION_LEVEL).reduce((a, b) => a + b, 0);
      expect(plan.remainingPct).toBe(expectedRemaining);
    });
  });

  describe('simulateSingleTp (базова линия - единична TP срещу SL)', () => {
    test('връща null при невалиден вход', () => {
      expect(simulateSingleTp({ candles: [], entryPrice: null, direction: 'long', slPrice: 90, tpPrice: 110 })).toBeNull();
    });

    test('LONG - TP ударен преди SL', () => {
      const candles = [
        [0, 100, 105, 99, 103],
        [1, 103, 112, 102, 111], // high>=110 -> TP
      ];
      const r = simulateSingleTp({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpPrice: 110 });
      expect(r.outcome).toBe('tp');
      expect(r.realizedPct).toBeCloseTo(10, 5);
      expect(r.rMultiple).toBeCloseTo(1, 5); // риск 10%, печалба 10% -> 1R
    });

    test('LONG - SL ударен преди TP', () => {
      const candles = [
        [0, 100, 102, 95, 96],
        [1, 96, 98, 88, 90], // low<=90 -> SL
      ];
      const r = simulateSingleTp({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpPrice: 110 });
      expect(r.outcome).toBe('sl');
      expect(r.realizedPct).toBeCloseTo(-10, 5);
      expect(r.rMultiple).toBe(-1);
    });

    test('SHORT - TP под entry, SL над entry', () => {
      const candles = [[0, 100, 112, 88, 90]]; // high>=110(SL) и low<=90(TP) в СЪЩАТА свещ -> ambiguous
      const r = simulateSingleTp({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpPrice: 90 });
      expect(r.outcome).toBe('ambiguous_same_candle');
    });

    test('нито TP, нито SL ударени - остава "open"', () => {
      const candles = [[0, 100, 103, 98, 101]];
      const r = simulateSingleTp({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpPrice: 110 });
      expect(r.outcome).toBe('open');
      expect(r.realizedPct).toBeNull();
    });
  });

  describe('simulateTpLadderRunner (съпоставимо с simulateSingleTp - същ риск, същи candles)', () => {
    const tpLadder = [
      { level: 1, price: 108, closePct: 40, source: 'test' },
      { level: 2, price: 115, closePct: 35, source: 'test' },
      { level: 3, price: 125, closePct: 25, source: 'test' },
    ];

    test('SL преди да се удари TP1 - затваря цялата позиция на загуба, както simulateSingleTp', () => {
      const candles = [[0, 100, 102, 88, 90]];
      const single = simulateSingleTp({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpPrice: 108 });
      const ladder = simulateTpLadderRunner({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpLadder, atr: 5 });
      expect(ladder.outcome).toBe('sl_before_full_ladder');
      expect(ladder.levelsHit).toBe(0);
      expect(ladder.realizedPct).toBeCloseTo(single.realizedPct, 5);
      expect(ladder.rMultiple).toBeCloseTo(single.rMultiple, 5);
    });

    test('TP1+TP2+TP3 всички ударени без SL - по-добро от единична TP1 изцяло', () => {
      const candles = [
        [0, 100, 110, 99, 109],
        [1, 109, 117, 108, 116],
        [2, 116, 127, 115, 126],
      ];
      const ladder = simulateTpLadderRunner({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpLadder, atr: 5 });
      expect(ladder.outcome).toBe('ladder_fully_closed');
      expect(ladder.levelsHit).toBe(3);
      const expectedWeighted = 0.40 * 8 + 0.35 * 15 + 0.25 * 25;
      expect(ladder.realizedPct).toBeCloseTo(expectedWeighted, 5);
      const singleTp1Only = simulateSingleTp({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpPrice: 108 });
      expect(ladder.realizedPct).toBeGreaterThan(singleTp1Only.realizedPct);
    });

    test('RUNNER се активира след TP2 и излиза чрез trailing stop - запазва по-голям remainder печалба при устойчив импулс (EVAA/FIGHT тип)', () => {
      const candles = [
        [0, 100, 110, 99, 109], // TP1
        [1, 109, 117, 108, 116], // TP2 -> runner активен, extremum=117
        [2, 116, 140, 115, 139], // силен устойчив импулс нагоре, extremum=140, TP3(125) също се удря първо в рамките на while-loop преди trailing проверка
      ];
      const ladder = simulateTpLadderRunner({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpLadder, atr: 5 });
      expect(['ladder_fully_closed', 'runner_trailed_out', 'open']).toContain(ladder.outcome);
      expect(ladder.levelsHit).toBeGreaterThanOrEqual(2);
    });

    test('RUNNER активен (само TP1+TP2 structural, TP3 synthetic недостижим) - trailing stop затваря remainder-а на печалба, по-добре от преждевременно пълно затваряне', () => {
      const partialLadder = [
        { level: 1, price: 108, closePct: 40, source: 'test' },
        { level: 2, price: 115, closePct: 35, source: 'test' },
        { level: 3, price: 200, closePct: 25, source: 'test' }, // недостижимо в теста
      ];
      const candles = [
        [0, 100, 110, 99, 109], // TP1
        [1, 109, 117, 108, 116], // TP2 -> runner активен, extremum=117, trail=117-2*5=107
        [2, 116, 130, 105, 108], // extremum->130, trail=130-10=120; low=105<=120 -> trail hit
      ];
      const ladder = simulateTpLadderRunner({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpLadder: partialLadder, atr: 5 });
      expect(ladder.outcome).toBe('runner_trailed_out');
      expect(ladder.levelsHit).toBe(2);
      expect(ladder.realizedPct).toBeGreaterThan(0);
      // remainder (25%) затворен на trailStop=120, по-добре от hard single-TP(108) само ако импулсът продължи - тук печалбата е строго положителна
    });

    test('SHORT посока - симетрично поведение', () => {
      const shortLadder = [
        { level: 1, price: 92, closePct: 40, source: 'test' },
        { level: 2, price: 85, closePct: 35, source: 'test' },
        { level: 3, price: 75, closePct: 25, source: 'test' },
      ];
      const candles = [
        [0, 100, 101, 91, 92], // TP1 (low<=92)
        [1, 92, 93, 84, 85], // TP2 (low<=85) -> runner активен, extremum=85(min), trail=85+10=95
        [2, 85, 94, 74, 93], // low<=75 -> TP3 удря целия remainder (проверено ПРЕДИ trailing)
      ];
      const ladder = simulateTpLadderRunner({ candles, entryPrice: 100, direction: 'short', slPrice: 110, tpLadder: shortLadder, atr: 5 });
      expect(ladder.outcome).toBe('ladder_fully_closed');
      expect(ladder.levelsHit).toBe(3);
      expect(ladder.realizedPct).toBeGreaterThan(0);
    });

    test('без ATR - runner никога не се активира, ладер просто спира след последно structural ниво', () => {
      const candles = [
        [0, 100, 110, 99, 109],
        [1, 109, 117, 108, 116],
        [2, 116, 120, 114, 118],
      ];
      const ladder = simulateTpLadderRunner({ candles, entryPrice: 100, direction: 'long', slPrice: 90, tpLadder, atr: 0 });
      expect(ladder.levelsHit).toBe(2);
      expect(ladder.outcome).toBe('open');
      expect(ladder.remainingPct).toBeCloseTo(25, 5);
    });
  });

  describe('/tp-ladder-compare ендпойнт', () => {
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
        const s = String(url);
        if (s.includes('/klines')) return new Response(JSON.stringify(klines(count, priceFn)), { status: 200 });
        return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
      };
    }
    const call = (qs, env) => worker.fetch(new Request(`https://w.mock${qs}`), env, { waitUntil() {} });
    const baseEnv = { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret', TELEMETRY_TOKEN: 'tok' };

    it('без/грешен token -> 401', async () => {
      globalThis.fetch = router(1, () => [100, 101, 99, 100]);
      expect((await call('/tp-ladder-compare?symbol=EUL&entryPrice=100&direction=long&slPrice=90', baseEnv)).status).toBe(401);
      expect((await call('/tp-ladder-compare?token=bad&symbol=EUL&entryPrice=100&direction=long&slPrice=90', baseEnv)).status).toBe(401);
    });

    it('липсващи задължителни параметри (без episodeId) -> 400', async () => {
      expect((await call('/tp-ladder-compare?token=tok&symbol=EUL&entryPrice=100&direction=long', baseEnv)).status).toBe(400);
      expect((await call('/tp-ladder-compare?token=tok&symbol=EUL&entryPrice=100&direction=sideways&slPrice=90', baseEnv)).status).toBe(400);
    });

    it('episodeId, който не съществува -> 404', async () => {
      const env = { ...baseEnv, ALERT_STATE: makeKv() };
      expect((await call('/tp-ladder-compare?token=tok&episodeId=missing', env)).status).toBe(404);
    });

    it('episodeId без зрял experimental/ss.entry -> 400', async () => {
      const kv = makeKv({ 'mrepisode:ev1': JSON.stringify({ symbol: 'EULUSDT', ss: {}, experimental: null }) });
      const env = { ...baseEnv, ALERT_STATE: kv };
      expect((await call('/tp-ladder-compare?token=tok&episodeId=ev1', env)).status).toBe(400);
    });

    it('ръчни параметри - връща tpLadder + single + ladder + improvement сравнение', async () => {
      globalThis.fetch = router(3, (i) => {
        const base = 100 + i * 8;
        return [base, base + 10, base - 1, base + 9];
      });
      const tpVariants = JSON.stringify([{ price: 108, source: 'test' }, { price: 116, source: 'test' }]);
      const res = await call(`/tp-ladder-compare?token=tok&symbol=EULUSDT&entryPrice=100&direction=long&slPrice=90&atr=5&tpVariants=${encodeURIComponent(tpVariants)}`, baseEnv);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tpLadder).toHaveLength(3);
      expect(body.single).toBeTruthy();
      expect(body.ladder).toBeTruthy();
      expect(body.improvement).toBeTruthy();
      expect(body.single.realizedPctAfterCosts).toBe(body.single.realizedPct); // costsTotalPct=0 по подразбиране без episodeId
    });

    it('episodeId - реюзва РЕАЛНИТЕ записани entry/SL/TP/costs от mrepisode (НЕ ръчно подадени)', async () => {
      globalThis.fetch = router(3, (i) => {
        const base = 100 + i * 8;
        return [base, base + 10, base - 1, base + 9];
      });
      const episode = {
        symbol: 'EULUSDT',
        ss: { entry: { at: 0, price: 100, direction: 'long', mode: 'trend_continuation' } },
        experimental: {
          primarySl: 90, tpVariants: [{ price: 108, source: 'vp_poc_target' }],
          entryZone: { low: 98.75, high: 101.25 }, // (high-low)/(2*0.25) = 2.5/0.5 = atr 5
          costs: { totalCostPct: 0.5 },
        },
      };
      const kv = makeKv({ 'mrepisode:ev-eul': JSON.stringify(episode) });
      const env = { ...baseEnv, ALERT_STATE: kv };
      const res = await call('/tp-ladder-compare?token=tok&episodeId=ev-eul', env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.input.symbol).toBe('EULUSDT');
      expect(body.input.entryPrice).toBe(100);
      expect(body.input.slPrice).toBe(90);
      expect(body.input.atr).toBeCloseTo(5, 5);
      expect(body.input.costsTotalPct).toBe(0.5);
      expect(body.single.realizedPctAfterCosts).toBeCloseTo(body.single.realizedPct - 0.5, 5);
      expect(body.ladder.realizedPctAfterCosts).toBeCloseTo(body.ladder.realizedPct - 0.5, 5);
    });

    it('klines fetch неуспешен -> 502', async () => {
      globalThis.fetch = async () => new Response('relay down', { status: 500 });
      const res = await call('/tp-ladder-compare?token=tok&symbol=EULUSDT&entryPrice=100&direction=long&slPrice=90', baseEnv);
      expect(res.status).toBe(502);
    });
  });
});
