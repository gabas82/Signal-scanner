// ADAPTIVE SHORT (13.12.2026, собственикът одобри "контролирано функционално
// внедряване" след историческата проверка на 54 независими holdout сделки,
// PF 3,00 - виж доклада "Адаптивна логика според пазарния режим: SHORT
// срещу LONG"). Тества РЕАЛНИЯ worker.js (директен ESM import). Покрива:
// (A) isAdaptiveShortEnabled - kill switch
// (B) detectAdaptiveShortMove - тригер (движение >=4,5% за 10мин, адаптиран
//     към 5-мин свещна гранулярност)
// (C) calcDailyBtcRegimeSnapshot / loadAdaptiveShortRegimeState /
//     updateAdaptiveShortRegimeHistory - режимен snapshot + история
// (D) calcAdaptiveShortRegimePercentile / calcAdaptiveShortRegimeGate -
//     режимен гейт (>=0.67 percentile, OR между vol/efficiency)
// (E) buildAdaptiveShortSignal - SL/TP/netRR
// (F) buildAdaptiveShortMessage - съобщение (ясно обозначение+MEXC+TP/SL/RR/валидност)
// (G) Структурна проверка на wiring-а в РЕАЛНИЯ source - LIQ veto (никога
//     softened), MR_SIGNAL_MIN_NET_RR гейт, cooldown, pendingOutcomes в
//     processWatchlistSymbol И processMrPoolMember
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import {
  isAdaptiveShortEnabled, detectAdaptiveShortMove, ADAPTIVE_SHORT_MOVE_WINDOW_MIN, ADAPTIVE_SHORT_MOVE_THRESHOLD_PCT,
  calcDailyBtcRegimeSnapshot, loadAdaptiveShortRegimeState, updateAdaptiveShortRegimeHistory,
  computeDailyBtcRegimeHistoryFromHourlyCandles, applyAdaptiveShortRegimeBackfill,
  calcAdaptiveShortRegimePercentile, calcAdaptiveShortRegimeGate,
  ADAPTIVE_SHORT_REGIME_LOOKBACK_DAYS, ADAPTIVE_SHORT_REGIME_PERCENTILE_MIN, ADAPTIVE_SHORT_REGIME_MIN_HISTORY_DAYS,
  buildAdaptiveShortSignal, buildAdaptiveShortMessage,
  ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT, ADAPTIVE_SHORT_VALID_HOURS, ADAPTIVE_SHORT_COOLDOWN_MIN,
  MR_SIGNAL_MIN_NET_RR, calcMexcExecutionConfirmed,
  classifyAdaptiveShortOutcomeR, classifyAdaptiveShortOutcomeRHeuristic, buildAdaptiveShortComparison,
  classifyAdaptiveShortUnconfirmedReason, FIRST_TOUCH_DEPLOY_AT,
  evaluateAdaptiveShortCandidate, recordAdaptiveShortFunnelEvent, loadAdaptiveShortFunnelEvents, buildAdaptiveShortFunnelSummary,
  ADAPTIVE_SHORT_FUNNEL_INDEX_KEY, ADAPTIVE_SHORT_FUNNEL_INDEX_MAX,
  ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY, ADAPTIVE_SHORT_TELEMETRY_INDEX_MAX,
  recordAdaptiveShortTelemetryKey, loadAdaptiveShortTelemetryRecords,
  buildSignalTagLine, ADAPTIVE_SHORT_LOGIC_VERSION,
} from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

function candle(openTime, close, high = close, low = close) {
  return { openTime, open: close, high, low, close, volume: 1 };
}

describe('(A) isAdaptiveShortEnabled - kill switch', () => {
  it('по подразбиране изключено (env без ADAPTIVE_SHORT_ENABLED)', () => {
    expect(isAdaptiveShortEnabled({})).toBe(false);
    expect(isAdaptiveShortEnabled(undefined)).toBe(false);
  });
  it('само точно "1" включва', () => {
    expect(isAdaptiveShortEnabled({ ADAPTIVE_SHORT_ENABLED: '1' })).toBe(true);
    expect(isAdaptiveShortEnabled({ ADAPTIVE_SHORT_ENABLED: 'true' })).toBe(false);
    expect(isAdaptiveShortEnabled({ ADAPTIVE_SHORT_ENABLED: '0' })).toBe(false);
  });
});

describe('(B) detectAdaptiveShortMove - тригер (-4,5% за 10мин, 5-мин свещи)', () => {
  const now = 1000 * 60000; // кръгло, за четимост
  it('движение >= прага (точно 2 свещи назад = 10мин) -> фира', () => {
    const candles = [
      candle(now - 15 * 60000, 101),
      candle(now - 10 * 60000, 100), // референтна точка (точно 10мин назад)
      candle(now - 5 * 60000, 97),
      candle(now, 95), // -5% от 100
    ];
    const r = detectAdaptiveShortMove(candles, now);
    expect(r).not.toBeNull();
    expect(r.movePct).toBeCloseTo(5, 5);
    expect(r.refPrice).toBe(100);
    expect(r.price).toBe(95);
  });
  it('движение точно под прага -> null', () => {
    const candles = [
      candle(now - 10 * 60000, 100),
      candle(now, 96), // -4% < 4.5%
    ];
    expect(detectAdaptiveShortMove(candles, now)).toBeNull();
  });
  it('движение НАГОРЕ (LONG посока) никога не фира - само SHORT тригер', () => {
    const candles = [
      candle(now - 10 * 60000, 100),
      candle(now, 106), // +6%
    ];
    expect(detectAdaptiveShortMove(candles, now)).toBeNull();
  });
  it('няма свещ достатъчно назад (< 10мин история) -> null', () => {
    const candles = [candle(now - 2 * 60000, 100), candle(now, 90)];
    expect(detectAdaptiveShortMove(candles, now)).toBeNull();
  });
  it('невалиден вход (null/празен масив) -> null, никога не хвърля', () => {
    expect(detectAdaptiveShortMove(null, now)).toBeNull();
    expect(detectAdaptiveShortMove([], now)).toBeNull();
    expect(detectAdaptiveShortMove([candle(now, 100)], now)).toBeNull();
  });
  it('прагът е точно ADAPTIVE_SHORT_MOVE_THRESHOLD_PCT/WINDOW_MIN константите', () => {
    expect(ADAPTIVE_SHORT_MOVE_WINDOW_MIN).toBe(10);
    expect(ADAPTIVE_SHORT_MOVE_THRESHOLD_PCT).toBe(4.5);
  });
});

describe('(C) calcDailyBtcRegimeSnapshot - trailing-24ч BTC vol/efficiency', () => {
  it('гладък монотонен тренд -> efficiency близо до 1', () => {
    const candles = [];
    for (let i = 0; i < 25; i++) candles.push(candle(i * 3600000, 100 + i, 100 + i + 0.1, 100 + i - 0.1));
    const snap = calcDailyBtcRegimeSnapshot(candles);
    expect(snap).not.toBeNull();
    expect(snap.efficiency).toBeGreaterThan(0.9);
    expect(snap.btcVol).toBeGreaterThan(0);
  });
  it('хаотично нагоре-надолу люлеене (нулево нетно движение) -> efficiency = 0', () => {
    // Точно 24 свещи (calcDailyBtcRegimeSnapshot взема slice(-24) - подаваме
    // точно 24, за да няма неяснота кои точно влизат) - люлеене 100/110,
    // форсирано последната свещ да е в СЪЩАТА фаза като първата (нетно
    // движение = 0), но с ненулево сумарно движение по пътя.
    const prices = [];
    for (let i = 0; i < 24; i++) prices.push(i % 2 === 0 ? 100 : 110);
    prices[23] = prices[0];
    const candles = prices.map((c, i) => candle(i * 3600000, c, c + 1, c - 1));
    const snap = calcDailyBtcRegimeSnapshot(candles);
    expect(snap.efficiency).toBeCloseTo(0, 5);
  });
  it('по-малко от 24 свещи -> null (недостатъчна история)', () => {
    const candles = Array.from({ length: 10 }, (_, i) => candle(i * 3600000, 100));
    expect(calcDailyBtcRegimeSnapshot(candles)).toBeNull();
  });
  it('невалиден вход -> null, никога не хвърля', () => {
    expect(calcDailyBtcRegimeSnapshot(null)).toBeNull();
    expect(calcDailyBtcRegimeSnapshot([])).toBeNull();
  });
});

describe('(D) regime state load/update + percentile/gate', () => {
  function makeKv() {
    const store = new Map();
    return {
      get: vi.fn(async (k) => store.get(k) ?? null),
      put: vi.fn(async (k, v) => { store.set(k, v); }),
    };
  }

  it('loadAdaptiveShortRegimeState - без ALERT_STATE -> празно, никога не хвърля', async () => {
    const r = await loadAdaptiveShortRegimeState({});
    expect(r).toEqual({ current: null, history: [] });
  });

  it('loadAdaptiveShortRegimeState - повреден JSON -> празно, никога не хвърля', async () => {
    const ALERT_STATE = makeKv();
    await ALERT_STATE.put('adaptiveShortRegime', '{invalid json');
    const r = await loadAdaptiveShortRegimeState({ ALERT_STATE });
    expect(r).toEqual({ current: null, history: [] });
  });

  it('updateAdaptiveShortRegimeHistory - първи запис -> само current, празна history', async () => {
    const ALERT_STATE = makeKv();
    await updateAdaptiveShortRegimeHistory({ ALERT_STATE }, { btcVol: 0.5, efficiency: 0.2 });
    const r = await loadAdaptiveShortRegimeState({ ALERT_STATE });
    expect(r.current.btcVol).toBe(0.5);
    expect(r.current.efficiency).toBe(0.2);
    expect(r.history).toEqual([]);
  });

  it('updateAdaptiveShortRegimeHistory - смяна на деня -> вчерашния current влиза в history', async () => {
    const ALERT_STATE = makeKv();
    const realToday = Date;
    // ден 1
    global.Date = class extends realToday {
      toISOString() { return '2026-12-01T10:00:00.000Z'; }
    };
    await updateAdaptiveShortRegimeHistory({ ALERT_STATE }, { btcVol: 0.5, efficiency: 0.2 });
    // ден 2
    global.Date = class extends realToday {
      toISOString() { return '2026-12-02T10:00:00.000Z'; }
    };
    await updateAdaptiveShortRegimeHistory({ ALERT_STATE }, { btcVol: 0.9, efficiency: 0.3 });
    global.Date = realToday;
    const r = await loadAdaptiveShortRegimeState({ ALERT_STATE });
    expect(r.history).toEqual([{ date: '2026-12-01', btcVol: 0.5, efficiency: 0.2 }]);
    expect(r.current.btcVol).toBe(0.9);
    expect(r.current.date).toBe('2026-12-02');
  });

  it('calcAdaptiveShortRegimePercentile - недостатъчна история (<10 дни) -> null', () => {
    const regimeState = {
      current: { btcVol: 1, efficiency: 0.5 },
      history: Array.from({ length: 5 }, (_, i) => ({ date: `d${i}`, btcVol: 0.3, efficiency: 0.1 })),
    };
    expect(calcAdaptiveShortRegimePercentile(regimeState, 'btcVol')).toBeNull();
  });

  it('calcAdaptiveShortRegimePercentile - достатъчна история, cur над всички -> percentile = 1', () => {
    const history = Array.from({ length: 30 }, (_, i) => ({ date: `d${i}`, btcVol: 0.3 + i * 0.01, efficiency: 0.1 }));
    const regimeState = { current: { btcVol: 999, efficiency: 0.5 }, history };
    expect(calcAdaptiveShortRegimePercentile(regimeState, 'btcVol')).toBe(1);
  });

  it('calcAdaptiveShortRegimePercentile - cur под всички -> percentile = 0', () => {
    const history = Array.from({ length: 30 }, (_, i) => ({ date: `d${i}`, btcVol: 0.3 + i * 0.01, efficiency: 0.1 }));
    const regimeState = { current: { btcVol: -999, efficiency: 0.5 }, history };
    expect(calcAdaptiveShortRegimePercentile(regimeState, 'btcVol')).toBe(0);
  });

  it('calcAdaptiveShortRegimeGate - праг е точно 0.67 (OR между vol/efficiency)', () => {
    expect(ADAPTIVE_SHORT_REGIME_PERCENTILE_MIN).toBe(0.67);
    expect(ADAPTIVE_SHORT_REGIME_LOOKBACK_DAYS).toBe(30);
    expect(ADAPTIVE_SHORT_REGIME_MIN_HISTORY_DAYS).toBe(10);
    const history = Array.from({ length: 30 }, (_, i) => ({ date: `d${i}`, btcVol: i / 30, efficiency: 0 }));
    // btcVol percentile на 0.9 над 30 равномерни стойности [0..29]/30 -> висок (>=0.67)
    const passGate = calcAdaptiveShortRegimeGate({ current: { btcVol: 0.9, efficiency: -1 }, history });
    expect(passGate.pass).toBe(true);
    // и двете ниски -> не минава
    const failGate = calcAdaptiveShortRegimeGate({ current: { btcVol: 0, efficiency: -1 }, history });
    expect(failGate.pass).toBe(false);
  });

  it('calcAdaptiveShortRegimeGate - без история (null state) -> pass=false, никога не хвърля', () => {
    expect(calcAdaptiveShortRegimeGate({ current: null, history: [] })).toEqual({ pass: false, volPct: null, effPct: null });
    expect(calcAdaptiveShortRegimeGate(null)).toEqual({ pass: false, volPct: null, effPct: null });
  });
});

describe('(E) buildAdaptiveShortSignal - SL/TP/netRR (1.5xATR/2.0xATR)', () => {
  it('константите отговарят точно на одобрената историческа конфигурация', () => {
    expect(ADAPTIVE_SHORT_SL_ATR_MULT).toBe(1.5);
    expect(ADAPTIVE_SHORT_TP_ATR_MULT).toBe(2.0);
    expect(ADAPTIVE_SHORT_VALID_HOURS).toBe(3);
    expect(ADAPTIVE_SHORT_COOLDOWN_MIN).toBe(90);
  });
  it('SL над входа, TP под входа (SHORT посока), правилни разстояния', () => {
    const s = buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 2, mexcLivePrice: null, now: 1000 });
    expect(s.slPrice).toBeCloseTo(103, 6); // 100 + 1.5*2
    expect(s.tpPrice).toBeCloseTo(96, 6); // 100 - 2.0*2
    expect(s.riskPct).toBeCloseTo(3, 6);
    expect(s.rewardPct).toBeCloseTo(4, 6);
    expect(s.riskRewardRatio).toBeCloseTo(4 / 3, 5);
  });
  it('нетно R:R е ПОД брутното (разходите намаляват печалбата, увеличават риска)', () => {
    const s = buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 2, mexcLivePrice: null, now: 1000 });
    expect(s.netRiskRewardRatio).toBeLessThan(s.riskRewardRatio);
    expect(s.netRiskRewardRatio).toBeGreaterThan(0);
  });
  it('невалидни входове (atr<=0 / entryPrice<=0) -> null, никога не хвърля', () => {
    expect(buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 0, now: 1 })).toBeNull();
    expect(buildAdaptiveShortSignal({ entryPrice: 0, atr5m: 2, now: 1 })).toBeNull();
    expect(buildAdaptiveShortSignal({ entryPrice: 100, atr5m: null, now: 1 })).toBeNull();
  });
  it('MEXC цена/venue/изпълнимост се пренасят коректно от fetchMexcLivePrice-стайл обект', () => {
    const mexcLivePrice = { price: 99.5, venue: 'mexc_futures', bid: 99.4, ask: 99.6, amount24: 500000, candleAt: 1000 };
    const s = buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 2, mexcLivePrice, now: 1000 });
    expect(s.mexcPrice).toBe(99.5);
    expect(s.mexcVenue).toBe('mexc_futures');
    expect(s.mexcExecutable).toBe(calcMexcExecutionConfirmed(mexcLivePrice, 1000));
    expect(s.mexcExecutable).toBe(true);
  });
  it('validUntil = now + ADAPTIVE_SHORT_VALID_HOURS часа', () => {
    const s = buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 2, now: 5000 });
    expect(s.validUntil).toBe(5000 + 3 * 3600000);
  });
});

describe('(F) buildAdaptiveShortMessage - ясно обозначение + MEXC + TP/SL/RR + валидност', () => {
  it('съдържа всички задължителни елементи от одобрението (т.3)', () => {
    const signal = buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 2, mexcLivePrice: { price: 99.8, venue: 'mexc_futures', bid: 99.7, ask: 99.9, amount24: 500000 }, now: 1000 });
    const trigger = { movePct: 5.2, candleOpenTime: 1000 };
    const regimeGate = { pass: true, volPct: 0.8, effPct: 0.4 };
    const text = buildAdaptiveShortMessage({ symbol: 'TESTUSDT', trigger, regimeGate, signal });
    expect(text).toMatch(/ADAPTIVE SHORT/);
    expect(text).toMatch(/ЕКСПЕРИМЕНТАЛЕН/);
    expect(text).toMatch(/TEST/);
    expect(text).toMatch(/SHORT/);
    expect(text).toMatch(/MEXC/);
    expect(text).toMatch(/SL/);
    expect(text).toMatch(/TP/);
    expect(text).toMatch(/R:R/);
    expect(text).toMatch(/Валидност/);
    expect(text).toMatch(/5\.2%/);
  });
  it('без MEXC данни -> явно "няма данни", никога не хвърля', () => {
    const signal = buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 2, mexcLivePrice: null, now: 1000 });
    const text = buildAdaptiveShortMessage({ symbol: 'TESTUSDT', trigger: { movePct: 5, candleOpenTime: 1 }, regimeGate: { pass: true, volPct: null, effPct: 0.9 }, signal });
    expect(text).toMatch(/MEXC цена: няма данни/);
  });
  // СИГНАЛНО ОБОЗНАЧЕНИЕ (18.12.2026, "да мога категорично да разпознавам
  // сигналите по старата логика от тези след актуализациите") - ADAPTIVE
  // SHORT винаги се показва като ADAPTIVE/EXPERIMENTAL, с версия отделна
  // от Cloudflare deploy версията.
  it('съдържа ADAPTIVE/EXPERIMENTAL обозначението и версията на логиката', () => {
    const signal = buildAdaptiveShortSignal({ entryPrice: 100, atr5m: 2, mexcLivePrice: null, now: 1000 });
    const text = buildAdaptiveShortMessage({ symbol: 'TESTUSDT', trigger: { movePct: 5, candleOpenTime: 1 }, regimeGate: { pass: true, volPct: null, effPct: 0.9 }, signal });
    expect(text).toContain('ADAPTIVE');
    expect(text).toContain('EXPERIMENTAL');
    expect(text).toContain(ADAPTIVE_SHORT_LOGIC_VERSION);
  });
});

describe('buildSignalTagLine (18.12.2026) - обозначение стратегия/статус/версия/час, отделно от deploy версията', () => {
  it('форматира стратегия, статус, версия и UTC час в един ред', () => {
    const line = buildSignalTagLine({ strategy: 'STANDARD', status: 'ACTIVE', version: 'STANDARD-v1', now: Date.UTC(2026, 11, 18, 3, 15) });
    expect(line).toContain('STANDARD');
    expect(line).toContain('ACTIVE');
    expect(line).toContain('STANDARD-v1');
    expect(line).toContain('2026-12-18 03:15');
    expect(line).toContain('UTC');
  });
});

describe('(H) classifyAdaptiveShortOutcomeRHeuristic / buildAdaptiveShortComparison - сравнителна телеметрия (/adaptive-short-diagnostics)', () => {
  // ПРЕИМЕНУВАНО (23.12.2026, т.3 от директивата - "провери и свържи
  // firstTouch с изчисляването на R", "запази старата статистика отделно за
  // сравнение") - тия тестове покриваха МFE/MAE-ред евристиката, вече
  // преместена в classifyAdaptiveShortOutcomeRHeuristic. classifyAdaptiveShortOutcomeR
  // (новото ИМЕ, новата primary функция) вече ползва firstTouch - виж (H2) по-долу.
  // БЪГ-ФИКС (17.12.2026) - mae360m/maeBeforeMfePct са ЗНАКОВИ (отрицателни =
  // неблагоприятно, виж calcOutcomePct/updateExcursion) - фикстурите по-долу
  // отразяват РЕАЛНАТА конвенция, не старата (грешна) положителна.
  function rec(overrides = {}) {
    return { atr5m: 2, triggerClose: 100, timeToMfeMin: 10, timeToMaeMin: 300, maeBeforeMfePct: -0.5, mfeBeforeMaePct: 4, mfe360m: 4, mae360m: -0.5, outcome360m: 3, ...overrides };
  }
  it('TP достигнат първо (mfe стига прага, SL никога) -> R = tpPct/slPct (положителен)', () => {
    // slPct = 1.5*2/100*100 = 3; tpPct = 2.0*2/100*100 = 4
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec(), 1.5, 2.0);
    expect(r).toBeCloseTo(4 / 3, 5);
  });
  it('SL достигнат ПРЕДИ TP (maeBeforeMfePct <= -slPct) -> R = -1, дори при положителен краен outcome', () => {
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec({ maeBeforeMfePct: -3.5, outcome360m: 10 }), 1.5, 2.0);
    expect(r).toBe(-1);
  });
  it('mae достига преди mfe (timeToMaeMin < timeToMfeMin), TP все пак достигнат първо по mfeBeforeMaePct -> R положителен', () => {
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec({ timeToMfeMin: 300, timeToMaeMin: 10, mfeBeforeMaePct: 4.5 }), 1.5, 2.0);
    expect(r).toBeCloseTo(4 / 3, 5);
  });
  it('mae достига преди mfe, SL реално пробит (mae360m<=-slPct) -> R = -1', () => {
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec({ timeToMfeMin: 300, timeToMaeMin: 10, mfeBeforeMaePct: 1, mae360m: -3.5 }), 1.5, 2.0);
    expect(r).toBe(-1);
  });
  it('нито SL, нито TP достигнат -> time exit, R = outcome360m/slPct (може да е дробен, не капнат на ±1)', () => {
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec({ mfe360m: 1, mae360m: -1, maeBeforeMfePct: -0.5, outcome360m: 0.9 }), 1.5, 2.0);
    expect(r).toBeCloseTo(0.9 / 3, 5);
  });
  it('недостатъчни фундаментални данни (atr5m/triggerClose) -> null, никога не хвърля', () => {
    expect(classifyAdaptiveShortOutcomeRHeuristic(rec({ atr5m: 0 }), 1.5, 2.0)).toBeNull();
    expect(classifyAdaptiveShortOutcomeRHeuristic(rec({ triggerClose: null }), 1.5, 2.0)).toBeNull();
    expect(classifyAdaptiveShortOutcomeRHeuristic(null, 1.5, 2.0)).toBeNull();
  });
  it('наистина НЕрезолвнат запис (outcome360m/mfe360m още липсват) -> null', () => {
    expect(classifyAdaptiveShortOutcomeRHeuristic(rec({ outcome360m: null, mfe360m: null, timeToMfeMin: null, timeToMaeMin: null }), 1.5, 2.0)).toBeNull();
  });
  it('КОРЕКЦИЯ (22.12.2026, GUAUSDT/SKYAIUSDT/MIRAUSDT реални случаи) - липсва САМО timeToMfeMin (легитимно никога нямало MFE-екскурзия), но outcome360m/mfe360m са ПЪЛНИ -> ВЕЧЕ резолвнат, класифицира директно по mfe360m/mae360m, НЕ null', () => {
    // slPct=3, tpPct=4, mfe360m=4>=tpPct -> TP
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec({ timeToMfeMin: null, timeToMaeMin: null }), 1.5, 2.0);
    expect(r).toBeCloseTo(4 / 3, 5);
  });
  it('голям MAE далеч отвъд SL разстоянието, но достигнат ПОСЛЕ TP прага по timeToMfe/timeToMae -> R все пак положителен (SL-то дошло по-късно, не променя вече случилия се TP)', () => {
    // Реален случай от живите данни (AIAUSDT telegram_mr, 14.12.2026) - mae360m=-22%
    // далеч отвъд slPct (тук 3), но timeToMfeMin < timeToMaeMin, затова проверката
    // е по maeBeforeMfePct (какво се е случило ПРЕДИ mfe екстремума), не mae360m самото.
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec({ timeToMfeMin: 10, timeToMaeMin: 1000, maeBeforeMfePct: -0.5, mfe360m: 5, mae360m: -22 }), 1.5, 2.0);
    expect(r).toBeCloseTo(4 / 3, 5);
  });
  it('голям MAE далеч отвъд SL, достигнат ПРЕДИ TP (timeToMaeMin < timeToMfeMin) -> R = -1 (БЪГ-ФИКС регресия - старата сравнение mae>=slPct никога не хващаше това)', () => {
    const r = classifyAdaptiveShortOutcomeRHeuristic(rec({ timeToMfeMin: 1000, timeToMaeMin: 10, mfeBeforeMaePct: 0.5, mfe360m: 5, mae360m: -22 }), 1.5, 2.0);
    expect(r).toBe(-1);
  });
  it('buildAdaptiveShortComparison - PF/E[R]/MaxDD/win rate от смесена група (2 печеливши, 1 губеща)', () => {
    const records = [
      rec(), // TP -> R = +4/3
      rec({ timeToMfeMin: 20 }), // TP -> R = +4/3
      rec({ maeBeforeMfePct: -3.5 }), // SL -> R = -1
    ];
    const summary = buildAdaptiveShortComparison(records, { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'test', classifyFn: classifyAdaptiveShortOutcomeRHeuristic });
    expect(summary.n).toBe(3);
    expect(summary.winRatePct).toBeCloseTo(66.7, 1);
    expect(summary.profitFactor).toBeCloseTo((4 / 3 * 2) / 1, 2);
    expect(summary.expectancyR).toBeCloseTo((4 / 3 * 2 - 1) / 3, 3);
    expect(summary.totalR).toBeCloseTo(4 / 3 * 2 - 1, 2);
  });
  it('buildAdaptiveShortComparison - net (24.12.2026, т.4 от директивата "брутен срещу нетен резултат") - costR = totalCostPct/slPct, изваден равномерно от всеки резултат', () => {
    // slPct = 1.5*2/100*100 = 3; разходен модел по подразбиране = 0.05*2+0.05 = 0.15% -> costR = 0.15/3 = 0.05
    const records = [
      rec(), // TP -> R = +4/3
      rec({ timeToMfeMin: 20 }), // TP -> R = +4/3
      rec({ maeBeforeMfePct: -3.5 }), // SL -> R = -1
    ];
    const summary = buildAdaptiveShortComparison(records, { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'test', classifyFn: classifyAdaptiveShortOutcomeRHeuristic });
    const costR = 0.05;
    expect(summary.net.n).toBe(3);
    expect(summary.net.totalR).toBeCloseTo((4 / 3 - costR) * 2 + (-1 - costR), 1);
    expect(summary.net.totalR).toBeLessThan(summary.totalR); // разходите винаги намаляват нетния резултат
    expect(summary.net.expectancyR).toBeCloseTo(summary.expectancyR - costR, 2);
  });
  it('buildAdaptiveShortComparison - празна/недостатъчна група -> n=0, никога не хвърля', () => {
    expect(buildAdaptiveShortComparison([], { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'empty' })).toEqual({
      label: 'empty', n: 0, winRatePct: null, profitFactor: null, expectancyR: null, maxDrawdownR: null, totalR: null,
      wins: 0, losses: 0, unresolvedCount: 0, unconfirmedCount: 0,
      // 31.12.2026 - разбивка на unconfirmedCount по причина (само за
      // ПЪРВИЧНИЯ firstTouch-базиран класификатор - default тук) - виж
      // classifyAdaptiveShortUnconfirmedReason.
      unconfirmedReasonBreakdown: { ambiguous_same_candle: 0, insufficient_data: 0, pre_deploy_backlog: 0, unknown: 0 },
      net: {
        label: 'empty_net', n: 0, winRatePct: null, profitFactor: null, expectancyR: null, maxDrawdownR: null, totalR: null,
        wins: 0, losses: 0,
      },
    });
    expect(buildAdaptiveShortComparison(null, { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'null' }).n).toBe(0);
  });
});

describe('(H2) classifyAdaptiveShortOutcomeR (НОВ primary, 23.12.2026) - firstTouch определя R, независимо от последващо MFE/MAE движение', () => {
  // Собственик: "при надеждно установен първи TP или SL именно този резултат
  // трябва да определя доходността, независимо от последващото движение;
  // при нееднозначна последователност или недостатъчно ценово покритие
  // резултатът остава непотвърден."
  function rec(overrides = {}) {
    return { atr5m: 2, triggerClose: 100, mfe360m: 4, mae360m: -0.5, outcome360m: 3, firstTouch: null, firstTouchReliable: false, firstTouchGapReason: null, ...overrides };
  }
  it('firstTouch=tp_reached, reliable=true -> R = tpPct/slPct, ДОРИ ако по-късно MFE/MAE изглеждат двусмислени', () => {
    // Ключовият регресионен случай (собственик, 23.12.2026): ПЪРВО SL е достигнат
    // (по candle walk-а, firstTouch='sl_breached_needs_reassessment'), но по-
    // късните MFE/MAE екстремуми биха подвели СТАРИЯ евристичен метод да го
    // класифицира като TP. Тук проверяваме ОБРАТНИЯ ъгъл - TP потвърден пръв,
    // независимо от голям по-късен неблагоприятен mae.
    const r = classifyAdaptiveShortOutcomeR(rec({ firstTouch: 'tp_reached', firstTouchReliable: true, mae360m: -50, outcome360m: -10 }), 1.5, 2.0);
    expect(r).toBeCloseTo(4 / 3, 5);
  });
  it('firstTouch=sl_breached_needs_reassessment, reliable=true -> R = -1, ДОРИ ако финалният outcome360m/mfe360m изглеждат положителни (реалният GUA/LYN контра-случай, 23.12.2026)', () => {
    // РЕГРЕСИОННИЯТ ТЕСТ, ПОИСКАН ОТ СОБСТВЕНИКА: SL е достигнат ПЪРВО по
    // реалния candle walk, но позицията по-късно (в рамките на СЪЩИЯ 360мин
    // прозорец) се връща обратно и завършва с голям положителен mfe360m/
    // outcome360m - старият МFE/MAE-ред евристичен метод (classifyAdaptiveShortOutcomeRHeuristic)
    // би го класифицирал грешно като TP печалба, защото gледа само
    // mfeBeforeMaePct/timeToMfeMin, не истинския candle-by-candle ред.
    const misleading = rec({
      firstTouch: 'sl_breached_needs_reassessment', firstTouchReliable: true,
      mfe360m: 56.9, mae360m: -1.25, outcome360m: 37.8, // голямо, подвеждащо крайно "възстановяване"
      timeToMfeMin: 74.4, timeToMaeMin: 9.4, mfeBeforeMaePct: 18.1, maeBeforeMfePct: -1.25,
    });
    const rNew = classifyAdaptiveShortOutcomeR(misleading, 1.5, 2.0);
    expect(rNew).toBe(-1); // firstTouch печели - SL е бил пръв, точка.
    // Доказваме РЕАЛНАТА разлика - старата евристика НА СЪЩИЯ запис би дала TP (положителен R).
    const rOld = classifyAdaptiveShortOutcomeRHeuristic(misleading, 1.5, 2.0);
    expect(rOld).toBeGreaterThan(0);
    expect(rOld).not.toBe(rNew);
  });
  it('firstTouch=active, reliable=true (нито TP, нито SL реално докоснат) -> R = outcome360m/slPct, не е двусмислено', () => {
    const r = classifyAdaptiveShortOutcomeR(rec({ firstTouch: 'active', firstTouchReliable: true, outcome360m: 0.9, mfe360m: 1, mae360m: -1 }), 1.5, 2.0);
    expect(r).toBeCloseTo(0.9 / 3, 5);
  });
  it('firstTouchReliable=false (unconfirmed_sequence - same-candle TP+SL) -> null, НЕПОТВЪРДЕН, никога не отгатва', () => {
    const r = classifyAdaptiveShortOutcomeR(rec({ firstTouch: 'unconfirmed_sequence', firstTouchReliable: false, mfe360m: 10, mae360m: -10, outcome360m: 5 }), 1.5, 2.0);
    expect(r).toBeNull();
  });
  it('firstTouch=null заради firstTouchGapReason (недостатъчно ценово покритие) -> null, НЕПОТВЪРДЕН', () => {
    const r = classifyAdaptiveShortOutcomeR(rec({ firstTouch: null, firstTouchReliable: false, firstTouchGapReason: 'insufficient_candle_history' }), 1.5, 2.0);
    expect(r).toBeNull();
  });
  it('firstTouch изобщо липсва на записа (backlog, резолвнат преди firstTouch да съществуваше) -> null, НЕПОТВЪРДЕН, не се третира като wins/losses', () => {
    const r = classifyAdaptiveShortOutcomeR(rec({ firstTouch: undefined, firstTouchReliable: undefined, firstTouchGapReason: undefined }), 1.5, 2.0);
    expect(r).toBeNull();
  });
  it('недостатъчни фундаментални данни (atr5m/triggerClose) -> null, никога не хвърля', () => {
    expect(classifyAdaptiveShortOutcomeR(rec({ atr5m: 0, firstTouch: 'tp_reached', firstTouchReliable: true }), 1.5, 2.0)).toBeNull();
    expect(classifyAdaptiveShortOutcomeR(null, 1.5, 2.0)).toBeNull();
  });
  it('наистина НЕрезолвнат запис (outcome360m/mfe360m още липсват) -> null, независимо от firstTouch', () => {
    const r = classifyAdaptiveShortOutcomeR(rec({ outcome360m: null, mfe360m: null, firstTouch: 'tp_reached', firstTouchReliable: true }), 1.5, 2.0);
    expect(r).toBeNull();
  });
  it('buildAdaptiveShortComparison - unconfirmedCount брои резолвнати-но-непотвърдени записи отделно от wins/losses/unresolvedCount', () => {
    const records = [
      rec({ firstTouch: 'tp_reached', firstTouchReliable: true }), // confirmed win, R=4/3
      rec({ firstTouch: 'sl_breached_needs_reassessment', firstTouchReliable: true }), // confirmed loss, R=-1
      rec({ firstTouch: 'unconfirmed_sequence', firstTouchReliable: false }), // unconfirmed - резолвнат, но null
      rec({ outcome360m: null, mfe360m: null }), // unresolved - хоризонтът не е изтекъл
    ];
    const summary = buildAdaptiveShortComparison(records, { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'test' });
    expect(summary.n).toBe(2);
    expect(summary.wins).toBe(1);
    expect(summary.losses).toBe(1);
    expect(summary.unconfirmedCount).toBe(1);
    expect(summary.unresolvedCount).toBe(1);
    // 31.12.2026 (собственик - "разделяне на историческите записи отпреди
    // firstTouch, нееднозначната последователност и липсващите данни") -
    // единственият unconfirmed запис тук е 'unconfirmed_sequence' -> ambiguous_same_candle.
    expect(summary.unconfirmedReasonBreakdown).toEqual({ ambiguous_same_candle: 1, insufficient_data: 0, pre_deploy_backlog: 0, unknown: 0 });
  });
  it('classifyAdaptiveShortUnconfirmedReason - 3-те ДОСТИЖИМИ категории: ambiguous_same_candle/insufficient_data/unknown (ПОПРАВКА 1.1.2027, ЧЕТВЪРТИ КРЪГ - pre_deploy_backlog вече НИКОГА не се извежда от record.at/dueAt360, само долни граници, не доказателство за резолюция)', () => {
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: 'unconfirmed_sequence', firstTouchReliable: false, firstTouchGapReason: 'entry_candle_ambiguous_touch' })).toBe('ambiguous_same_candle');
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: 'unconfirmed_sequence', firstTouchReliable: false, firstTouchGapReason: null })).toBe('ambiguous_same_candle'); // главния classifyMrPathStatus път не носи gapReason
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchReliable: false, firstTouchGapReason: 'missing_pending_fields' })).toBe('insufficient_data');
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchReliable: false, firstTouchGapReason: 'no_candles_in_window' })).toBe('insufficient_data');
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchReliable: false, firstTouchGapReason: 'insufficient_candle_history' })).toBe('insufficient_data');
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchReliable: undefined, firstTouchGapReason: null, at: FIRST_TOUCH_DEPLOY_AT - 86400000 })).toBe('unknown'); // никога не е имал firstTouch изчислен - record.at (дори 1 ден преди deploy) е само момент на ЗАДЕЙСТВАНЕ, не доказателство за резолюция -> честно UNKNOWN, не backlog
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: 'something_future_unhandled', firstTouchReliable: false, firstTouchGapReason: 'some_future_reason' })).toBe('unknown'); // честно UNKNOWN, без предположения
  });
  it('1.1.2027 (независима ревизия на собственика, блокиращ проблем №3) - запис СЛЕД deploy-а без firstTouch -> unknown (недоказан случай)', () => {
    // точно репродукцията от ревюто: запис от 30.12.2026 (след 23.12.2026
    // deploy-а), без firstTouch/firstTouchGapReason - недоказан случай,
    // честно UNKNOWN.
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchGapReason: null, at: FIRST_TOUCH_DEPLOY_AT + 7 * 86400000 })).toBe('unknown');
  });
  it('classifyAdaptiveShortUnconfirmedReason - липсващ record.at -> unknown (не можем да докажем датата)', () => {
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchGapReason: null })).toBe('unknown');
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchGapReason: null, at: null })).toBe('unknown');
  });
  // ОКОНЧАТЕЛНА ПОПРАВКА (1.1.2027, независима ревизия на собственика,
  // ЧЕТВЪРТИ КРЪГ - "dueAt360 е долна граница, не действителен момент на
  // резолюция. Без доказателство за резолюция преди deploy, класифицирай
  // като UNKNOWN. Не прави backfill."). Предходният (трети кръг) опит с
  // `dueAt360 = record.at + 360*60000` като proxy за "резолюцията е преди
  // deploy-а" е ОТХВЪРЛЕН - долна граница не е доказателство за РЕАЛНИЯ
  // момент на резолюция (резолюцията може да се случи произволно КЪСНО след
  // due-часа). Никое поле в текущия модел не пази истински resolvedAt -
  // затова pre_deploy_backlog вече НИКОГА не се връща, независимо от
  // margin-а между record.at и deploy-а - и граничният, и "комфортният"
  // случай по-долу сега дават unknown еднакво (без backfill проверка).
  it('1.1.2027 (независима ревизия на собственика, ЧЕТВЪРТИ КРЪГ) - record.at 60мин ПРЕДИ deploy-а -> unknown (dueAt360 вече не се ползва)', () => {
    const atJustBeforeDeploy = FIRST_TOUCH_DEPLOY_AT - 60 * 60000; // 60мин преди deploy-а
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchGapReason: null, at: atJustBeforeDeploy })).toBe('unknown');
  });
  it('1.1.2027 (независима ревизия на собственика, ЧЕТВЪРТИ КРЪГ) - record.at МНОГО ПРЕДИ deploy-а (margin > 360м хоризонта) -> ПАК unknown, НЕ pre_deploy_backlog (дори "доказуемата долна граница" вече не се приема за доказателство)', () => {
    const atComfortablyBeforeDeploy = FIRST_TOUCH_DEPLOY_AT - 400 * 60000; // 400мин преди - по старата (вече отхвърлена) dueAt360 логика щеше да е pre_deploy_backlog
    expect(classifyAdaptiveShortUnconfirmedReason({ firstTouch: null, firstTouchGapReason: null, at: atComfortablyBeforeDeploy })).toBe('unknown');
  });
});

describe('(K) ADAPTIVE SHORT регимен backfill (14.12.2026, собственикът откри реален бъг - "без 10 завършени дни BTC история и двата канала са блокирани... кодът не зарежда стари дни")', () => {
  const DAY_MS = 86400000;
  function hourlyCandlesForDays(numDays, endDaysAgo = 1) {
    const now = Date.now();
    const todayMidnight = Math.floor(now / DAY_MS) * DAY_MS;
    const endMidnight = todayMidnight - endDaysAgo * DAY_MS;
    const startMidnight = endMidnight - numDays * DAY_MS;
    const candles = [];
    for (let t = startMidnight; t < endMidnight; t += 3600000) {
      const price = 100 + 5 * Math.sin(t / (3600000 * 6));
      candles.push({ openTime: t, open: price, high: price + 1, low: price - 1, close: price, volume: 1 });
    }
    return candles;
  }
  function makeKv(seed) {
    const store = new Map(seed ? Object.entries(seed) : []);
    return { get: vi.fn(async (k) => store.get(k) ?? null), put: vi.fn(async (k, v) => { store.set(k, v); }), _store: store };
  }

  it('ПОТВЪРЖДЕНИЕ НА БЪГА - празна history + <10 дни -> регимният гейт НИКОГА не минава (calcAdaptiveShortRegimePercentile връща null)', () => {
    const emptyState = { current: { btcVol: 5, efficiency: 0.9 }, history: [] };
    expect(calcAdaptiveShortRegimeGate(emptyState)).toEqual({ pass: false, volPct: null, effPct: null });
    // дори с 9 дни - все още под ADAPTIVE_SHORT_REGIME_MIN_HISTORY_DAYS=10
    const nineDaysState = { current: { btcVol: 5, efficiency: 0.9 }, history: Array.from({ length: 9 }, (_, i) => ({ date: `d${i}`, btcVol: 0.3, efficiency: 0.1 })) };
    expect(calcAdaptiveShortRegimeGate(nineDaysState).pass).toBe(false);
  });

  it('computeDailyBtcRegimeHistoryFromHourlyCandles - връща по 1 запис на ЗАВЪРШЕН ден, изключва днешния (незавършен) ден', () => {
    const candles = hourlyCandlesForDays(15, 1); // 15 завършени дни, завършващи "вчера"
    const days = computeDailyBtcRegimeHistoryFromHourlyCandles(candles);
    expect(days.length).toBe(15);
    const todayStr = new Date().toISOString().slice(0, 10);
    expect(days.every(d => d.date < todayStr)).toBe(true);
    expect(days.every(d => d.btcVol > 0 && d.efficiency >= 0)).toBe(true);
    // сортирани възходящо по дата
    for (let i = 1; i < days.length; i++) expect(days[i].date > days[i - 1].date).toBe(true);
  });

  it('computeDailyBtcRegimeHistoryFromHourlyCandles - невалиден/празен вход -> [], никога не хвърля', () => {
    expect(computeDailyBtcRegimeHistoryFromHourlyCandles(null)).toEqual([]);
    expect(computeDailyBtcRegimeHistoryFromHourlyCandles([])).toEqual([]);
  });

  it('computeDailyBtcRegimeHistoryFromHourlyCandles - непълен ден (<20 свещи) се пропуска, не фабрикува данни', () => {
    const now = Date.now();
    const yesterdayMidnight = Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;
    const sparse = Array.from({ length: 5 }, (_, i) => ({ openTime: yesterdayMidnight + i * 3600000, open: 100, high: 101, low: 99, close: 100, volume: 1 }));
    expect(computeDailyBtcRegimeHistoryFromHourlyCandles(sparse)).toEqual([]);
  });

  it('applyAdaptiveShortRegimeBackfill - ПОПРАВКА НА БЪГА: 15 реални дни backfill + празна history -> гейтът вече МОЖЕ да оцени (>=10 дни)', async () => {
    const ALERT_STATE = makeKv({ adaptiveShortRegime: JSON.stringify({ current: { btcVol: 5, efficiency: 0.9, date: new Date().toISOString().slice(0, 10) }, history: [] }) });
    const candles = hourlyCandlesForDays(15, 1);
    const result = await applyAdaptiveShortRegimeBackfill({ ALERT_STATE }, candles);
    expect(result.backfilledDays).toBe(15);
    expect(result.totalHistoryDays).toBe(15);
    const state = await loadAdaptiveShortRegimeState({ ALERT_STATE });
    expect(state.history.length).toBe(15);
    expect(state.current.btcVol).toBe(5); // `current` (днешният, живо натрупващ се) остава НЕПИПНАТ
    const gate = calcAdaptiveShortRegimeGate(state);
    expect(gate.volPct).not.toBeNull();
    expect(gate.effPct).not.toBeNull();
  });

  it('applyAdaptiveShortRegimeBackfill - идемпотентно (повторно изпълнение не дублира дати)', async () => {
    const ALERT_STATE = makeKv({ adaptiveShortRegime: JSON.stringify({ current: null, history: [] }) });
    const candles = hourlyCandlesForDays(12, 1);
    await applyAdaptiveShortRegimeBackfill({ ALERT_STATE }, candles);
    const second = await applyAdaptiveShortRegimeBackfill({ ALERT_STATE }, candles);
    expect(second.totalHistoryDays).toBe(12); // не 24
  });

  it('applyAdaptiveShortRegimeBackfill - без ALERT_STATE -> не хвърля, връща изчислените дни без запис', async () => {
    const candles = hourlyCandlesForDays(5, 1);
    await expect(applyAdaptiveShortRegimeBackfill({}, candles)).resolves.not.toThrow();
    const result = await applyAdaptiveShortRegimeBackfill({}, candles);
    expect(result.backfilledDays).toBe(5);
  });
});

describe('(I) evaluateAdaptiveShortCandidate - споделен гейт (regime -> liq veto -> SL/TP/netRR)', () => {
  const baseArgs = () => ({
    asTrigger: { price: 100, movePct: 5, candleOpenTime: 1000 },
    regimeState: { current: { btcVol: 0.9, efficiency: -1 }, history: Array.from({ length: 30 }, (_, i) => ({ date: `d${i}`, btcVol: i / 30, efficiency: 0 })) },
    liqLiveEnabled: false, liquidationCascade: { bullish: false, bearish: false }, liquidationHasData: false,
    liqGravityDirection: null, liqGravityTier: 'none', atr5m: 2, mexcLivePrice: null, now: 1000,
  });
  it('режимен гейт не минава -> blocked_regime, никакви по-нататъшни изчисления', () => {
    const args = baseArgs();
    args.regimeState = { current: { btcVol: 0, efficiency: -1 }, history: args.regimeState.history };
    const r = evaluateAdaptiveShortCandidate(args);
    expect(r.stage).toBe('blocked_regime');
    expect(r.liqVetoDetail).toBeNull();
    expect(r.signal).toBeNull();
  });
  it('LIQ CASCADE против посоката (hasData=true, liqLiveEnabled=true) -> blocked_liq_veto', () => {
    const args = baseArgs();
    args.liqLiveEnabled = true; args.liquidationHasData = true; args.liquidationCascade = { bullish: true, bearish: false };
    const r = evaluateAdaptiveShortCandidate(args);
    expect(r.stage).toBe('blocked_liq_veto');
    expect(r.liqVetoDetail.veto).toBe(true);
    expect(r.liqVetoDetail.softened).toBe(false);
  });
  it('LIQ GRAVITY против посоката, watch tier -> ВСЕ ОЩЕ blocked_liq_veto (adaptive_short никога не се смекчава)', () => {
    const args = baseArgs();
    args.liqLiveEnabled = true; args.liqGravityDirection = 'long'; args.liqGravityTier = 'watch';
    const r = evaluateAdaptiveShortCandidate(args);
    expect(r.stage).toBe('blocked_liq_veto');
    expect(r.liqVetoDetail.softened).toBe(false);
  });
  it('liqLiveEnabled=false -> LIQ проверката изцяло пропусната, никога veto от нея', () => {
    const args = baseArgs();
    args.liquidationCascade = { bullish: true, bearish: false }; args.liquidationHasData = true; // би блокирало, ако liqLiveEnabled беше true
    const r = evaluateAdaptiveShortCandidate(args);
    expect(r.stage).not.toBe('blocked_liq_veto');
  });
  it('нетно R:R под MR_SIGNAL_MIN_NET_RR -> blocked_net_rr', () => {
    const args = baseArgs();
    args.atr5m = 0.1; // малък ATR -> малки SL/TP разстояния -> разходите доминират -> ниско нетно R:R
    const r = evaluateAdaptiveShortCandidate(args);
    expect(r.stage).toBe('blocked_net_rr');
  });
  it('всички гейтове минават -> gate_passed, връща valid signal', () => {
    const r = evaluateAdaptiveShortCandidate(baseArgs());
    expect(r.stage).toBe('gate_passed');
    expect(r.signal).not.toBeNull();
    expect(r.signal.netRiskRewardRatio).toBeGreaterThanOrEqual(MR_SIGNAL_MIN_NET_RR);
  });
});

describe('(J) ADAPTIVE SHORT funnel наблюдение (14.12.2026, официален мониторинг)', () => {
  function makeKv() {
    const store = new Map();
    return { get: vi.fn(async (k) => store.get(k) ?? null), put: vi.fn(async (k, v) => { store.set(k, v); }) };
  }
  it('recordAdaptiveShortFunnelEvent/loadAdaptiveShortFunnelEvents - записва и чете event-и, най-новото отпред', async () => {
    const ALERT_STATE = makeKv();
    await recordAdaptiveShortFunnelEvent({ ALERT_STATE }, { symbol: 'AAA', channel: 'whatsapp', at: 1000, stage: 'confirmed', movePct: 5 });
    await recordAdaptiveShortFunnelEvent({ ALERT_STATE }, { symbol: 'BBB', channel: 'telegram_mr', at: 2000, stage: 'blocked_regime', movePct: 6 });
    const events = await loadAdaptiveShortFunnelEvents({ ALERT_STATE });
    expect(events.length).toBe(2);
    expect(events[0].symbol).toBe('BBB'); // най-новото първо (unshift)
    expect(events[1].symbol).toBe('AAA');
  });
  it('без ALERT_STATE / повреден JSON -> празен списък, никога не хвърля', async () => {
    expect(await loadAdaptiveShortFunnelEvents({})).toEqual([]);
    const ALERT_STATE = makeKv();
    await ALERT_STATE.put(ADAPTIVE_SHORT_FUNNEL_INDEX_KEY, '{bad json');
    expect(await loadAdaptiveShortFunnelEvents({ ALERT_STATE })).toEqual([]);
    await expect(recordAdaptiveShortFunnelEvent({}, { symbol: 'X', channel: 'whatsapp', at: 1, stage: 'confirmed', movePct: 1 })).resolves.not.toThrow();
  });
  it('списъкът е ограничен до ADAPTIVE_SHORT_FUNNEL_INDEX_MAX записа', async () => {
    const ALERT_STATE = makeKv();
    for (let i = 0; i < ADAPTIVE_SHORT_FUNNEL_INDEX_MAX + 5; i++) {
      await recordAdaptiveShortFunnelEvent({ ALERT_STATE }, { symbol: `S${i}`, channel: 'whatsapp', at: i, stage: 'confirmed', movePct: 5 });
    }
    const events = await loadAdaptiveShortFunnelEvents({ ALERT_STATE });
    expect(events.length).toBe(ADAPTIVE_SHORT_FUNNEL_INDEX_MAX);
  });
  it('buildAdaptiveShortFunnelSummary - брои по stage/channel + уникални пазарни възможности (дедуп по символ+5мин bucket между каналите)', () => {
    const events = [
      { symbol: 'AAA', channel: 'whatsapp', at: 1000 * 60000, stage: 'confirmed', movePct: 5 },
      { symbol: 'AAA', channel: 'telegram_mr', at: 1000 * 60000 + 10000, stage: 'confirmed', movePct: 5 }, // СЪЩАТА възможност, друг канал - 1 unique
      { symbol: 'BBB', channel: 'whatsapp', at: 2000 * 60000, stage: 'blocked_regime', movePct: 6 },
      { symbol: 'CCC', channel: 'telegram_mr', at: 3000 * 60000, stage: 'blocked_liq_veto', movePct: 7 },
    ];
    const summary = buildAdaptiveShortFunnelSummary(events, 0, Infinity);
    expect(summary.totalDetected).toBe(4);
    expect(summary.byStage.confirmed).toBe(2);
    expect(summary.byStage.blocked_regime).toBe(1);
    expect(summary.byStage.blocked_liq_veto).toBe(1);
    expect(summary.byChannel.whatsapp).toEqual({ detected: 2, confirmed: 1, blocked: 1 });
    expect(summary.byChannel.telegram_mr).toEqual({ detected: 2, confirmed: 1, blocked: 1 });
    expect(summary.uniqueOpportunities).toBe(3); // AAA (двата канала = 1) + BBB + CCC
    // 31.12.2026 (собственик - "разликата 106->104 да бъде проследима") -
    // funnelDuplicates пази КОНКРЕТНОТО събитие (telegram_mr, AAA), сблъскало
    // се с ПЪРВОТО (whatsapp, AAA) на СЪЩИЯ bucket - независимо от
    // confirmed/blocked, независимо от duplicateOpportunities (само confirmed).
    expect(summary.funnelDuplicates).toHaveLength(1);
    expect(summary.funnelDuplicates[0].symbol).toBe('AAA');
    expect(summary.funnelDuplicates[0].channel).toBe('telegram_mr');
    expect(summary.funnelDuplicates[0].duplicateOfEvent.channel).toBe('whatsapp');
  });
  it('buildAdaptiveShortFunnelSummary - 3 събития на СЪЩИЯ bucket (не само 2) -> 2 funnelDuplicates записа, всеки сочи към ПЪРВОТО събитие', () => {
    const events = [
      { symbol: 'XXX', channel: 'whatsapp', at: 1000 * 60000, stage: 'blocked_regime', movePct: 5 },
      { symbol: 'XXX', channel: 'telegram_mr', at: 1000 * 60000 + 5000, stage: 'blocked_regime', movePct: 5 },
      { symbol: 'XXX', channel: 'whatsapp', at: 1000 * 60000 + 10000, stage: 'confirmed', movePct: 5 },
    ];
    const summary = buildAdaptiveShortFunnelSummary(events, 0, Infinity);
    expect(summary.totalDetected).toBe(3);
    expect(summary.uniqueOpportunities).toBe(1);
    expect(summary.funnelDuplicates).toHaveLength(2);
    expect(summary.funnelDuplicates.every(d => d.duplicateOfEvent.at === events[0].at)).toBe(true);
  });
  it('buildAdaptiveShortFunnelSummary - филтрира по since/until, празен вход -> нулеви стойности, никога не хвърля', () => {
    const events = [{ symbol: 'AAA', channel: 'whatsapp', at: 5000, stage: 'confirmed', movePct: 5 }];
    expect(buildAdaptiveShortFunnelSummary(events, 10000, 20000).totalDetected).toBe(0);
    expect(buildAdaptiveShortFunnelSummary([], 0, Infinity)).toEqual({ totalDetected: 0, byStage: {}, byChannel: {}, uniqueOpportunities: 0, medianSignalLatencyMin: null, funnelDuplicates: [] });
    expect(buildAdaptiveShortFunnelSummary(null, 0, Infinity)).toEqual({ totalDetected: 0, byStage: {}, byChannel: {}, uniqueOpportunities: 0, medianSignalLatencyMin: null, funnelDuplicates: [] });
  });
  it('buildAdaptiveShortFunnelSummary - т.2 от наблюдателната директива: медианно закъснение (refAt -> at) само за confirmed', () => {
    const events = [
      { symbol: 'AAA', channel: 'whatsapp', at: 20 * 60000, stage: 'confirmed', movePct: 5, refAt: 10 * 60000, latencyMs: 10 * 60000 },
      { symbol: 'BBB', channel: 'telegram_mr', at: 30 * 60000, stage: 'confirmed', movePct: 5, refAt: 10 * 60000, latencyMs: 20 * 60000 },
      { symbol: 'CCC', channel: 'whatsapp', at: 40 * 60000, stage: 'blocked_regime', movePct: 5, refAt: 10 * 60000, latencyMs: 30 * 60000 },
    ];
    const summary = buildAdaptiveShortFunnelSummary(events, 0, Infinity);
    expect(summary.medianSignalLatencyMin).toBe(15); // средно на 2-та confirmed (10мин, 20мин) - blocked_regime не участва
  });
});

describe('(L) ADAPTIVE SHORT telemetry индекс - бъг-фикс (17.12.2026, навaксваща справка след >4 денонощия прекъсвания)', () => {
  // НАМЕРЕН РЕАЛЕН БЪГ: /adaptive-short-diagnostics разчиташе на
  // loadTelemetryRecordsByDayRange (TELEMETRY_DAY_RANGE_READ_MAX=3000 ОБЩ
  // капак за ВСИЧКИ setupMode-ове) - при реалния обем (mmX25/impulseAtr
  // хиляди записа/ден) 12 реални потвърдени adaptive_short сигнала бяха
  // напълно подминати, diagnostics показваше n=0 въпреки реални данни.
  // Фиксът: собствен тесен индекс само на КЛЮЧОВЕТЕ (огледално на
  // adaptiveShortFunnelIndex) - diagnostics-ът винаги чете СВЕЖИЯ запис.
  function makeKv() {
    const store = new Map();
    return { get: vi.fn(async (k) => store.get(k) ?? null), put: vi.fn(async (k, v) => { store.set(k, v); }), _store: store };
  }
  it('recordAdaptiveShortTelemetryKey/loadAdaptiveShortTelemetryRecords - записва КЛЮЧ, чете СВЕЖИЯ запис по него (не замразено копие)', async () => {
    const ALERT_STATE = makeKv();
    await ALERT_STATE.put('telemetry:AAA:1000:adaptive_short', JSON.stringify({ at: 1000, symbol: 'AAA', decision: 'confirmed', direction: 'short', outcome5m: null }));
    await recordAdaptiveShortTelemetryKey({ ALERT_STATE }, 'telemetry:AAA:1000:adaptive_short');
    // записът се "резолвва" (друг код пътя пише обратно в СЪЩИЯ ключ) - индексът не пази копие, затова веднага вижда новата стойност.
    await ALERT_STATE.put('telemetry:AAA:1000:adaptive_short', JSON.stringify({ at: 1000, symbol: 'AAA', decision: 'confirmed', direction: 'short', outcome5m: 2.5 }));
    const records = await loadAdaptiveShortTelemetryRecords({ ALERT_STATE }, 0, 2000);
    expect(records.length).toBe(1);
    expect(records[0].outcome5m).toBe(2.5); // свеж, не замразен nulls
  });
  it('филтрира по since/until спрямо record.at', async () => {
    const ALERT_STATE = makeKv();
    await ALERT_STATE.put('telemetry:AAA:1000:adaptive_short', JSON.stringify({ at: 1000, symbol: 'AAA' }));
    await ALERT_STATE.put('telemetry:BBB:5000:adaptive_short', JSON.stringify({ at: 5000, symbol: 'BBB' }));
    await recordAdaptiveShortTelemetryKey({ ALERT_STATE }, 'telemetry:AAA:1000:adaptive_short');
    await recordAdaptiveShortTelemetryKey({ ALERT_STATE }, 'telemetry:BBB:5000:adaptive_short');
    const records = await loadAdaptiveShortTelemetryRecords({ ALERT_STATE }, 0, 2000);
    expect(records.map(r => r.symbol)).toEqual(['AAA']);
  });
  it('без ALERT_STATE / празен индекс / повреден JSON -> празен списък, никога не хвърля', async () => {
    expect(await loadAdaptiveShortTelemetryRecords({}, 0, 1000)).toEqual([]);
    const ALERT_STATE = makeKv();
    expect(await loadAdaptiveShortTelemetryRecords({ ALERT_STATE }, 0, 1000)).toEqual([]);
    await ALERT_STATE.put(ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY, '{bad json');
    expect(await loadAdaptiveShortTelemetryRecords({ ALERT_STATE }, 0, 1000)).toEqual([]);
    await expect(recordAdaptiveShortTelemetryKey({}, 'telemetry:X:1:adaptive_short')).resolves.not.toThrow();
  });
  it('списъкът е ограничен до ADAPTIVE_SHORT_TELEMETRY_INDEX_MAX ключа, най-новото отпред', async () => {
    const ALERT_STATE = makeKv();
    for (let i = 0; i < ADAPTIVE_SHORT_TELEMETRY_INDEX_MAX + 5; i++) {
      await recordAdaptiveShortTelemetryKey({ ALERT_STATE }, `telemetry:S${i}:${i}:adaptive_short`);
    }
    const raw = await ALERT_STATE.get(ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY);
    const keys = JSON.parse(raw);
    expect(keys.length).toBe(ADAPTIVE_SHORT_TELEMETRY_INDEX_MAX);
    expect(keys[0]).toBe(`telemetry:S${ADAPTIVE_SHORT_TELEMETRY_INDEX_MAX + 4}:${ADAPTIVE_SHORT_TELEMETRY_INDEX_MAX + 4}:adaptive_short`); // най-новото отпред
  });
  it('структурно - /adaptive-short-diagnostics чете adaptiveRecords от loadAdaptiveShortTelemetryRecords, НЕ от споделения day-range четец', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-diagnostics"');
    const block = workerSrc.slice(idx, idx + 2200);
    expect(block).toContain('const adaptiveRecords = (await loadAdaptiveShortTelemetryRecords(env, since, until))');
    expect(block).toContain("const baselineRecords = records.filter(r => (r.setupMode === 'mean_reversion'");
  });
  it('и двата adaptive_short telemetry write call sites (WhatsApp + Telegram) викат recordAdaptiveShortTelemetryKey веднага след env.ALERT_STATE.put на самия telemetry ключ', () => {
    const matches = [...workerSrc.matchAll(/const asTelemetryKey = `telemetry:\$\{[^}]+\}:\$\{asRecord\.at\}:adaptive_short`;\s*\n\s*await env\.ALERT_STATE\.put\(asTelemetryKey, JSON\.stringify\(asRecord\)\);\s*\n\s*await appendRecentTelemetryIndex\(env, asRecord\);\s*\n\s*await recordAdaptiveShortTelemetryKey\(env, asTelemetryKey\);/g)];
    expect(matches.length).toBe(2);
  });
});

describe('(G) Структурна проверка на wiring-а в РЕАЛНИЯ source', () => {
  it('isAdaptiveShortEnabled(env) гейтва и трите места - регимен snapshot + ADAPTIVE SHORT тригер в processWatchlistSymbol, и ADAPTIVE SHORT тригер в processMrPoolMember', () => {
    const count = (workerSrc.match(/if \(isAdaptiveShortEnabled\(env\)\)/g) || []).length;
    expect(count).toBe(3);
  });
  it('LIQ veto винаги setupMode:\'adaptive_short\' (никога softened - твърд veto) - СПОДЕЛЕНА evaluateAdaptiveShortCandidate, извикана от двата call site-а', () => {
    const count = (workerSrc.match(/setupMode: 'adaptive_short' \}\)/g) || []).length;
    expect(count).toBe(1); // веднъж, вътре в evaluateAdaptiveShortCandidate
    const callSiteCount = (workerSrc.match(/(?<!function )evaluateAdaptiveShortCandidate\(\{/g) || []).length;
    expect(callSiteCount).toBe(2); // processWatchlistSymbol + processMrPoolMember
  });
  it('MR_SIGNAL_MIN_NET_RR гейтва вътре в evaluateAdaptiveShortCandidate (никога нов праг)', () => {
    const count = (workerSrc.match(/signal\.netRiskRewardRatio < MR_SIGNAL_MIN_NET_RR/g) || []).length;
    expect(count).toBe(1);
  });
  it('cooldown (canFireWithHysteresis) гейтва и двата call site-а', () => {
    const count = (workerSrc.match(/canFireWithHysteresis\(asSigstate\.adaptiveShort, asKey, 'short', ADAPTIVE_SHORT_COOLDOWN_MIN\)/g) || []).length;
    expect(count).toBe(2);
  });
  it('pendingOutcomes wiring (сравнителна телеметрия) и в двата call site-а', () => {
    const count = (workerSrc.match(/asSigstate\.pendingOutcomes\.push\(/g) || []).length;
    expect(count).toBe(2);
  });
  it('Telegram доставка (processMrPoolMember) използва sendTelegram, НЕ batch.push', () => {
    expect(workerSrc).toMatch(/await sendTelegram\(env, buildAdaptiveShortMessage/);
  });
  it('WhatsApp доставка (processWatchlistSymbol) използва batch.push', () => {
    expect(workerSrc).toMatch(/batch\.push\(buildAdaptiveShortMessage/);
  });
  it('регимен snapshot се обновява САМО при BTCUSDT тик', () => {
    const idx = workerSrc.indexOf("pos.symbol === 'BTCUSDT'");
    const block = workerSrc.slice(idx, idx + 1200);
    expect(block).toMatch(/calcDailyBtcRegimeSnapshot/);
    expect(block).toMatch(/updateAdaptiveShortRegimeHistory/);
  });
  it('c1hClosed е изложен от scanSymbolSignals (нулев нов fetch за режимния snapshot)', () => {
    expect(workerSrc).toMatch(/c1hClosed,\s*\n\s*\};\s*\n\}\s*\n\n\/\/ ---- Пазарни сигнали/);
  });
  it('/adaptive-short-diagnostics ендпойнт съществува, същата auth конвенция (TELEMETRY_TOKEN)', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-diagnostics"');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 9500);
    expect(block).toMatch(/getSuppliedTelemetryToken/);
    expect(block).toMatch(/loadTelemetryRecordsByDayRange/);
    expect(block).toMatch(/buildAdaptiveShortComparison/);
    expect(block).toMatch(/loadAdaptiveShortFunnelEvents/);
    expect(block).toMatch(/buildAdaptiveShortFunnelSummary/);
    expect(block).toMatch(/adaptiveShortByChannel/);
  });
  it('и двата channel wiring-а подават channel към buildTelemetryRecord (\'whatsapp\'/\'telegram_mr\')', () => {
    expect(workerSrc).toMatch(/channel: 'whatsapp',/);
    expect(workerSrc).toMatch(/channel: 'telegram_mr',/);
  });
  it('и двата call site-а извикват recordAdaptiveShortFunnelEvent (т.1/т.7 от наблюдателната директива)', () => {
    const count = (workerSrc.match(/await recordAdaptiveShortFunnelEvent\(env, \{ symbol: /g) || []).length;
    expect(count).toBe(2);
  });
  it('/adaptive-short-regime-backfill ендпойнт съществува, същата auth конвенция, реален BTCUSDT 1ч fetch', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-regime-backfill"');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 1800);
    expect(block).toMatch(/getSuppliedTelemetryToken/);
    expect(block).toMatch(/fetchKlinesWorker\(env, 'BTCUSDT', '1h', 1000\)/);
    expect(block).toMatch(/applyAdaptiveShortRegimeBackfill/);
  });
});
