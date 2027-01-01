// КОРЕКЦИЯ НА ADAPTIVE SHORT ИЗМЕРВАНЕТО (22.12.2026, директива на
// собственика след индивидуалния анализ на 22-та исторически сигнала) -
// РЕГРЕСИОННИ ТЕСТОВЕ с РЕАЛНИ данни от /adaptive-short-records (AIAUSDT
// 14.12/GUAUSDT 16.12/SKYAIUSDT 21.12/MIRAUSDT 15.12/BTWUSDT 21.12). Покрива:
// (1) коригирания "резолвнат" критерий + класификатор (GUA/SKYAI/MIRA вече
// се броят), (2) дедупликация на уникални пазарни възможности (AIA двоен
// канал), (3) реалния ред на достигане TP/SL (resolveAdaptiveShortFirstTouch),
// (4) независимия orphan sweep след отпадане от пула/watchlist-а. BTW
// остава САМО контролен фикстурен случай (без промяна на логика, обвързана
// с него) - потвърждава cooldown спазен + ценовата посока срещу шорта.
import { describe, it, expect, afterEach } from 'vitest';
import worker, {
  classifyAdaptiveShortOutcomeR, classifyAdaptiveShortOutcomeRLegacy, classifyAdaptiveShortOutcomeRHeuristic, isAdaptiveShortRecordResolved,
  buildAdaptiveShortComparison, dedupAdaptiveShortOpportunities, resolveAdaptiveShortFirstTouch, classifyAdaptiveShortUnconfirmedReason,
  adaptiveShortChannelToStateKvPrefix, planAdaptiveShortOrphanSweep, sweepOrphanedAdaptiveShortOutcomes,
  buildPendingOutcomeHorizons, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT, ADAPTIVE_SHORT_COOLDOWN_MIN,
  resolveOrphanSymbolPendingOutcomes, planMrQueueShadowOrphanSweep, sweepOrphanedMrPoolPendingOutcomes,
  fetchDeepKlinesForOrphanSweep, ADAPTIVE_SHORT_ORPHAN_SWEEP_5M_LIMIT, summarizeAdaptiveShortOutcomeClasses,
  planEarlyEntryOutcomeQueueDiscovery, planEarlyEntryOutcomeQueueProcessing, resolveOrphanEarlyEntryOutcome,
  sweepOrphanedEarlyEntryOutcomes, loadEarlyEntryOutcomeQueue, findEntryCandleAmbiguousBreach, resolveEarlyEntryOutcome,
  hasPendingReverseOutcome,
  classifyEarlyEntryCrossSymbolRelationship, planEarlyEntryCrossSymbolShadow, sweepEarlyEntryCrossSymbolShadow,
  calcPostTouchExcursion, planEarlyEntryExcursionQueueDiscovery, planEarlyEntryExcursionQueueProcessing,
  resolveEarlyEntryExcursion, sweepEarlyEntryExcursionShadow, loadEarlyEntryExcursionQueue,
  validateAnalyticsCandlesParams, checkAndIncrementAnalyticsCandlesRate, fetchAnalyticsCandles,
  ANALYTICS_CANDLES_RATE_LIMIT_PER_HOUR,
  planMrEpisodeDayRangeDiscoveryWindow, nextMrEpisodeDayWalkCursor, mapPriceSourceToCandleSource,
  rankQueueImpulseCandidates,
} from './worker/worker.js';

const origFetch = global.fetch;
afterEach(() => { global.fetch = origFetch; });

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix = '', cursor, limit = 1000 } = {}) => {
      const allKeys = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = cursor ? parseInt(cursor, 10) : 0;
      const page = allKeys.slice(start, start + limit);
      const list_complete = start + limit >= allKeys.length;
      return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(start + limit) };
    },
  };
}

// ═══ (A) РЕАЛНИ GUAUSDT/SKYAIUSDT/MIRAUSDT записи - коригиран класификатор ═══
describe('(A) GUAUSDT/SKYAIUSDT/MIRAUSDT - реални записи от /adaptive-short-records (22.12.2026 анализ)', () => {
  // Точните стойности, върнати от живия /adaptive-short-records ендпойнт -
  // не фабрикувани. И трите имаха ПЪЛНИ outcome{N}m/mfe{N}m полета (реална
  // голяма печалба), но timeToMaeMin==null (никога adverse екскурзия - цената
  // никога не се е качила над входа за SHORT).
  const guaUsdt = {
    symbol: 'GUAUSDT', channel: 'telegram_mr', triggerClose: 0.0055, atr5m: 0.00015861594972193748,
    at: Date.parse('2026-12-16T12:00:00Z'), // реалната дата (виж файловия коментар) - преди FIRST_TOUCH_DEPLOY_AT (23.12.2026)
    outcome360m: 68.9090909090909, mfe360m: 74.90909090909091, mae360m: 0,
    timeToMfeMin: 334.3986, timeToMaeMin: null, maeBeforeMfePct: null, mfeBeforeMaePct: null,
  };
  const skyaiUsdt = {
    symbol: 'SKYAIUSDT', channel: 'whatsapp', triggerClose: 0.06852, atr5m: 0.0025916602910780787,
    at: Date.parse('2026-12-21T12:00:00Z'), // реалната дата - преди deploy-а
    outcome360m: 13.98131932282545, mfe360m: 38.529014, mae360m: 0,
    timeToMfeMin: 309.6261333333333, timeToMaeMin: null, maeBeforeMfePct: null, mfeBeforeMaePct: null,
  };
  const miraUsdt = {
    symbol: 'MIRAUSDT', channel: 'telegram_mr', triggerClose: 0.03036, atr5m: 0.0006211396189882026,
    at: Date.parse('2026-12-15T12:00:00Z'), // реалната дата - преди deploy-а
    outcome360m: 11.923583662714101, mfe360m: 15.41501976284585, mae360m: 0,
    timeToMfeMin: 5053.268116666667, timeToMaeMin: null, maeBeforeMfePct: 0, mfeBeforeMaePct: null,
  };

  it('старият (бъгнат) класификатор ги изключва -> null, въпреки пълните outcome/mfe полета', () => {
    expect(classifyAdaptiveShortOutcomeRLegacy(guaUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)).toBeNull();
    expect(classifyAdaptiveShortOutcomeRLegacy(skyaiUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)).toBeNull();
    expect(classifyAdaptiveShortOutcomeRLegacy(miraUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)).toBeNull();
  });
  it('isAdaptiveShortRecordResolved() ги разпознава като ВЕЧЕ резолвнати', () => {
    expect(isAdaptiveShortRecordResolved(guaUsdt)).toBe(true);
    expect(isAdaptiveShortRecordResolved(skyaiUsdt)).toBe(true);
    expect(isAdaptiveShortRecordResolved(miraUsdt)).toBe(true);
  });
  it('евристичният класификатор (22.12-23.12, запазен само за сравнение) ги брои като TP печалби (R=tpPct/slPct=4/3≈1.33), не null', () => {
    const rGua = classifyAdaptiveShortOutcomeRHeuristic(guaUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT);
    const rSkyai = classifyAdaptiveShortOutcomeRHeuristic(skyaiUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT);
    const rMira = classifyAdaptiveShortOutcomeRHeuristic(miraUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT);
    const expectedR = ADAPTIVE_SHORT_TP_ATR_MULT / ADAPTIVE_SHORT_SL_ATR_MULT; // 2.0/1.5
    expect(rGua).toBeCloseTo(expectedR, 3);
    expect(rSkyai).toBeCloseTo(expectedR, 3);
    expect(rMira).toBeCloseTo(expectedR, 3);
  });
  it('НОВИЯТ primary класификатор (23.12.2026, firstTouch-базиран) ги третира като НЕПОТВЪРДЕНИ (null), защото тия конкретни backlog записи НЯМАТ изчислен firstTouch - честно, не отгатва през MFE/MAE', () => {
    expect(classifyAdaptiveShortOutcomeR(guaUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)).toBeNull();
    expect(classifyAdaptiveShortOutcomeR(skyaiUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)).toBeNull();
    expect(classifyAdaptiveShortOutcomeR(miraUsdt, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)).toBeNull();
  });
  it('1.1.2027 (независима ревизия на собственика, ЧЕТВЪРТИ КРЪГ - "без доказателство за резолюция преди deploy, UNKNOWN; не прави backfill") - тия записи нямат firstTouch/firstTouchGapReason изобщо -> честно unknown, НЕ pre_deploy_backlog (record.at, дори отпреди 23.12.2026 deploy-а, е само момент на задействане, не доказателство за резолюция)', () => {
    expect(classifyAdaptiveShortUnconfirmedReason(guaUsdt)).toBe('unknown');
    expect(classifyAdaptiveShortUnconfirmedReason(skyaiUsdt)).toBe('unknown');
    expect(classifyAdaptiveShortUnconfirmedReason(miraUsdt)).toBe('unknown');
  });
  it('1.1.2027 (независима ревизия на собственика, блокиращ проблем №3) - СЪЩИЯТ GUAUSDT запис, но с дата СЛЕД deploy-а -> unknown (СЪЩИЯТ резултат, независимо от датата, след ЧЕТВЪРТИЯ КРЪГ)', () => {
    // точната репродукция от ревюто - "запис от 30.12 без firstTouch се
    // класифицира като pre_deploy_backlog, въпреки че е след deploy на
    // 23.12" - само датата се сменя, всичко останало идентично на guaUsdt.
    // Сега и двете дати (преди/след deploy) дават unknown еднакво, защото
    // датата вече не участва в класификацията изобщо.
    const postDeployNoFirstTouch = { ...guaUsdt, at: Date.parse('2026-12-30T12:00:00Z') };
    expect(classifyAdaptiveShortUnconfirmedReason(postDeployNoFirstTouch)).toBe('unknown');
  });
  it('buildAdaptiveShortComparison - старите 16 срещу евристично коригираните 19 (n се качва, PF се подобрява) - запазено за сравнение', () => {
    // 16 стари резолвнати (опростена фикстура - 4 печеливши/12 губещи, R=4/3 и -1) + трите нови.
    const oldBacklogAt = Date.parse('2026-12-10T00:00:00Z'); // опростена историческа фикстура - доказано преди deploy-а (23.12.2026)
    const oldResolved = [
      ...Array.from({ length: 4 }, () => ({ atr5m: 2, triggerClose: 100, timeToMfeMin: 10, timeToMaeMin: 20, mfe360m: 5, mae360m: -1, outcome360m: 4, maeBeforeMfePct: -1, mfeBeforeMaePct: 5, at: oldBacklogAt })),
      ...Array.from({ length: 12 }, () => ({ atr5m: 2, triggerClose: 100, timeToMfeMin: 20, timeToMaeMin: 10, mfe360m: 1, mae360m: -5, outcome360m: -3, maeBeforeMfePct: -5, mfeBeforeMaePct: 1, at: oldBacklogAt })),
    ];
    const legacySummary = buildAdaptiveShortComparison(oldResolved, { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'legacy', classifyFn: classifyAdaptiveShortOutcomeRLegacy });
    expect(legacySummary.n).toBe(16);
    const correctedAll = [...oldResolved, guaUsdt, skyaiUsdt, miraUsdt];
    const heuristicSummary = buildAdaptiveShortComparison(correctedAll, { slAtrMult: ADAPTIVE_SHORT_SL_ATR_MULT, tpAtrMult: ADAPTIVE_SHORT_TP_ATR_MULT, label: 'heuristic', classifyFn: classifyAdaptiveShortOutcomeRHeuristic });
    expect(heuristicSummary.n).toBe(19);
    expect(heuristicSummary.wins).toBe(7); // 4 стари + 3 нови
    expect(heuristicSummary.losses).toBe(12);
    expect(heuristicSummary.profitFactor).toBeGreaterThan(legacySummary.profitFactor ?? 0);
    expect(heuristicSummary.totalR).toBeGreaterThan(legacySummary.totalR ?? -Infinity);
    // НОВИЯТ primary (firstTouch-базиран) на СЪЩИТЕ записи - 16-те стари ТАКА И НЯМАТ
    // firstTouch (опростена историческа фикстура) -> всичките 19 излизат unconfirmed, n=0.
    // Точно затова собственикът поиска старата статистика да се пази ОТДЕЛНО за сравнение.
    const primarySummary = buildAdaptiveShortComparison(correctedAll, { slAtrMult: ADAPTIVE_SHORT_SL_ATR_MULT, tpAtrMult: ADAPTIVE_SHORT_TP_ATR_MULT, label: 'primary' });
    expect(primarySummary.n).toBe(0);
    expect(primarySummary.unconfirmedCount).toBe(19);
    // 1.1.2027 (ЧЕТВЪРТИ КРЪГ) - всичките 19 (16-те опростени фикстури +
    // GUA/SKYAI/MIRA) нямат firstTouch изобщо -> всичките 19 са честно
    // unknown (pre_deploy_backlog вече никога не се присъжда - виж коментара
    // над classifyAdaptiveShortUnconfirmedReason).
    expect(primarySummary.unconfirmedReasonBreakdown).toEqual({ ambiguous_same_candle: 0, insufficient_data: 0, pre_deploy_backlog: 0, unknown: 19 });
  });
});

// ═══ (A2) МЕТОДОЛОГИЧНО РАЗГРАНИЧЕНИЕ НА BASELINE (23.12.2026, собственик -
// "BASELINE остава ясно разграничен по методология") ═══
describe('(A2) baseline (mean_reversion/trend_continuation) НИКОГА не носи firstTouch - /adaptive-short-diagnostics трябва изрично да го смята с Heuristic, не с новия primary', () => {
  // Типична baseline-форма запис - стари timeToMfeMin/timeToMaeMin полета
  // (генеричният resolution loop ги смята за ВСЕКИ setupMode), но БЕЗ
  // firstTouch (само setupMode==='adaptive_short' го получава).
  function baselineRec(overrides = {}) {
    return { atr5m: 2, triggerClose: 100, timeToMfeMin: 10, timeToMaeMin: 300, maeBeforeMfePct: -0.5, mfeBeforeMaePct: 4, mfe360m: 4, mae360m: -0.5, outcome360m: 3, at: Date.parse('2026-12-10T00:00:00Z'), ...overrides };
  }
  it('КАПАН: default classifyFn (новия firstTouch-primary) връща n=0 за типичен baseline запис, независимо от пълни MFE/MAE полета', () => {
    const summary = buildAdaptiveShortComparison([baselineRec(), baselineRec(), baselineRec()], { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'trap' });
    expect(summary.n).toBe(0);
    expect(summary.unconfirmedCount).toBe(3);
    expect(summary.unconfirmedReasonBreakdown).toEqual({ ambiguous_same_candle: 0, insufficient_data: 0, pre_deploy_backlog: 0, unknown: 3 }); // 1.1.2027 ЧЕТВЪРТИ КРЪГ - pre_deploy_backlog вече никога не се присъжда
  });
  it('ПРАВИЛНО: classifyFn=classifyAdaptiveShortOutcomeRHeuristic класифицира baseline записите коректно, точно както /adaptive-short-diagnostics трябва да го вика за baselineShort', () => {
    const summary = buildAdaptiveShortComparison([baselineRec(), baselineRec(), baselineRec()], { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'baseline', classifyFn: classifyAdaptiveShortOutcomeRHeuristic });
    expect(summary.n).toBe(3);
    expect(summary.unconfirmedCount).toBe(0);
    expect(summary.wins).toBe(3);
    // 31.12.2026 - НЕ default (firstTouch-primary) класификатор -> разбивката е null,
    // не подвеждащо преброена (baseline никога не носи firstTouch полета).
    expect(summary.unconfirmedReasonBreakdown).toBeNull();
  });
});

// ═══ (B) РЕАЛЕН AIAUSDT двоен канал - уникална пазарна възможност ═══
describe('(B) AIAUSDT 14.12.2026 18:35 - реален WhatsApp/Telegram двоен запис (36 сек разлика, идентичен triggerClose/atr5m)', () => {
  const aiaWhatsapp = { symbol: 'AIAUSDT', at: 1797273321785, channel: 'whatsapp', triggerClose: 0.03877, atr5m: 0.0014610208115003957 };
  const aiaTelegram = { symbol: 'AIAUSDT', at: 1797273357908, channel: 'telegram_mr', triggerClose: 0.03877, atr5m: 0.0014610208115003957 };
  it('и двата падат в СЪЩИЯ 5-мин bucket (една реална пазарна възможност)', () => {
    const V2_CANDLE_SPAN_MS = 300000;
    expect(Math.floor(aiaWhatsapp.at / V2_CANDLE_SPAN_MS)).toBe(Math.floor(aiaTelegram.at / V2_CANDLE_SPAN_MS));
  });
  it('dedupAdaptiveShortOpportunities - пази ПЪРВИЯ (whatsapp, по-ранен at), маркира telegram записа като duplicateOfOpportunity', () => {
    const { unique, duplicates } = dedupAdaptiveShortOpportunities([aiaTelegram, aiaWhatsapp]); // нарочно подадени в обратен ред
    expect(unique).toHaveLength(1);
    expect(unique[0].channel).toBe('whatsapp');
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].channel).toBe('telegram_mr');
    expect(duplicates[0].duplicateOfOpportunity).toEqual({ symbol: 'AIAUSDT', at: aiaWhatsapp.at, channel: 'whatsapp' });
  });
  it('различен символ/bucket -> НЕ се третират като дубликат', () => {
    const other = { symbol: 'AIAUSDT', at: aiaWhatsapp.at + 20 * 60000, channel: 'telegram_mr' };
    const { unique, duplicates } = dedupAdaptiveShortOpportunities([aiaWhatsapp, other]);
    expect(unique).toHaveLength(2);
    expect(duplicates).toHaveLength(0);
  });
  it('индивидуалните канални записи (byChannel) остават НЕПИПНАТИ от дедупликацията - само отделна unique-opportunities гледна точка', () => {
    const records = [aiaWhatsapp, aiaTelegram].map(r => ({
      ...r, timeToMfeMin: 10, timeToMaeMin: 300, mfe360m: 1, mae360m: -1, outcome360m: -1, maeBeforeMfePct: -1,
      firstTouch: 'active', firstTouchReliable: true, // нито TP(4%), нито SL(3%) реално достигнат тук
    }));
    const whatsappOnly = buildAdaptiveShortComparison(records.filter(r => r.channel === 'whatsapp'), { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'wa' });
    const telegramOnly = buildAdaptiveShortComparison(records.filter(r => r.channel === 'telegram_mr'), { slAtrMult: 1.5, tpAtrMult: 2.0, label: 'tg' });
    expect(whatsappOnly.n).toBe(1);
    expect(telegramOnly.n).toBe(1); // и двата канала пазят своя отделен запис
    const { unique } = dedupAdaptiveShortOpportunities(records);
    expect(unique).toHaveLength(1); // но общата статистика брои възможността само веднъж
  });
});

// ═══ (C) РЕД НА ДОСТИГАНЕ - resolveAdaptiveShortFirstTouch ═══
describe('(C) resolveAdaptiveShortFirstTouch - реален ред на достигане TP/SL, вкл. нееднозначни/недостатъчни случаи', () => {
  const entryAt = 1800000000000;
  const entryPrice = 100, atr5m = 2; // slPct=3% -> SL=103 (short), tpPct=4% -> TP=96
  function candle(minutesAfterEntry, high, low) {
    return { openTime: entryAt + minutesAfterEntry * 60000, high, low, open: (high + low) / 2, close: (high + low) / 2 };
  }
  it('TP достигнат първо (цената пада под 96 преди да се качи над 103) -> tp_reached, reliable', () => {
    const candles = [candle(0, 100, 99), candle(5, 99, 94), candle(355, 95, 90)]; // лек буфер покрива до due (360мин)
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBe('tp_reached');
    expect(r.firstTouchAt).toBe(candle(5, 99, 94).openTime);
    expect(r.firstTouchReliable).toBe(true);
    expect(r.firstTouchGapReason).toBeNull();
  });
  it('SL пробит първо (цената се качва над 103 преди да падне под 96) -> sl_breached_needs_reassessment, reliable', () => {
    const candles = [candle(0, 101, 99), candle(5, 104, 100), candle(355, 95, 90)];
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBe('sl_breached_needs_reassessment');
    expect(r.firstTouchAt).toBe(candle(5, 104, 100).openTime);
    expect(r.firstTouchReliable).toBe(true);
  });
  it('И SL, И TP докоснати В ЕДНА И СЪЩА свещ -> unconfirmed_sequence, НЕ reliable (честно "не знаем кое е първо")', () => {
    const candles = [candle(0, 104, 95), candle(355, 95, 90)]; // high>=103 И low<=96 в СЪЩАТА свещ
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBe('unconfirmed_sequence');
    expect(r.firstTouchReliable).toBe(false);
  });
  it('липсва ранно покритие (най-ранната свещ е >1 span след entryAt) -> insufficient_candle_history, никога не отгатва', () => {
    const V2_CANDLE_SPAN_MS = 300000;
    const candles = [{ openTime: entryAt + V2_CANDLE_SPAN_MS * 3, high: 101, low: 99 }, candle(355, 95, 90)];
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBeNull();
    expect(r.firstTouchReliable).toBe(false);
    expect(r.firstTouchGapReason).toBe('insufficient_candle_history');
  });
  it('покритието спира преди due хоризонта (360мин), нищо докоснато дотогава -> insufficient_candle_history, НЕ "active"', () => {
    const candles = [candle(0, 100, 99), candle(5, 101, 99)]; // спира на 5-ата минута, далеч преди 360мин due
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBeNull();
    expect(r.firstTouchGapReason).toBe('insufficient_candle_history');
  });
  it('пълно НЕПРЕКЪСНАТО покритие до due хоризонта, нищо никога докоснато -> active, reliable (истинско "нито TP, нито SL")', () => {
    // НЕПРЕКЪСНАТА поредица на всеки 5мин (23.12.2026, собственик - "firstTouch
    // се приема за надежден само при достатъчно непрекъснато ценово покритие") -
    // две bookend свещи вече НЕ стигат, трябва реална поредица без дупки.
    const candles = Array.from({ length: 72 }, (_, i) => candle(i * 5, 100, 99));
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBe('active');
    expect(r.firstTouchReliable).toBe(true);
    expect(r.firstTouchGapReason).toBeNull();
  });
  it('пълно покритие на НАЧАЛОТО и КРАЯ, но ДУПКА по средата -> insufficient_candle_history, НЕ лъжливо "active" (23.12.2026, собственик)', () => {
    // Същите bookend свещи като старата (вече неточна) версия на теста по-горе -
    // доказва, че самò достигането на due хоризонта НЕ стига без непрекъснатост.
    const candles = [candle(0, 100, 99), candle(355, 101, 98)];
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBeNull();
    expect(r.firstTouchReliable).toBe(false);
    expect(r.firstTouchGapReason).toBe('insufficient_candle_history');
  });
  it('ДУПКА по средата, но докосването вече е станало ПРЕДИ дупката -> дупката СЛЕД него не разваля надеждността (23.12.2026, собственик - "от ENTRY до ПЪРВОТО пресичане")', () => {
    const candles = [candle(0, 100, 99), candle(5, 99, 94), candle(355, 95, 90)]; // TP на минута 5, после дупка до 355
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBe('tp_reached');
    expect(r.firstTouchReliable).toBe(true);
    expect(r.firstTouchGapReason).toBeNull();
  });
  it('докосване СЛЕД 360-минутния due хоризонт -> НЕ се брои, остава "active" (23.12.2026, собственик - "не допускаме движение... след 360-минутния хоризонт да влияе")', () => {
    // Непрекъсната поредица 0..355мин, нищо докоснато в хоризонта - после ОЩЕ
    // една свещ на минута 400 (извън [0,360)), която БИ задействала TP, ако
    // се броеше. Старата логика (без горна граница) би я прихванала грешно.
    const inWindow = Array.from({ length: 72 }, (_, i) => candle(i * 5, 100, 99));
    const candles = [...inWindow, candle(400, 99, 94)]; // извън хоризонта - би дало TP, ако участваше
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.firstTouch).toBe('active'); // НЕ 'tp_reached' - свещта на минута 400 е извън хоризонта
    expect(r.firstTouchReliable).toBe(true);
    expect(r.firstTouchGapReason).toBeNull();
  });
  it('липсващи основни полета (entryPrice/atr5m/entryAt) -> null с missing_pending_fields, никога не хвърля', () => {
    expect(resolveAdaptiveShortFirstTouch({}, [])).toMatchObject({ firstTouch: null, firstTouchReliable: false, firstTouchGapReason: 'missing_pending_fields' });
    expect(resolveAdaptiveShortFirstTouch(null, [])).toMatchObject({ firstTouch: null, firstTouchGapReason: 'missing_pending_fields' });
  });

  // ЖОКЕР ОДИТ Т.9, допълнение на собственика (25.12.2026) - "Проверката
  // 'пропуск >300 секунди' НЕ решава оригиналния дефект. Точно пропускът от
  // 299 секунди беше възпроизведен с reliable=true. В този интервал може да
  // е ударен SL... При непокрит интервал от ENTRY до първата свещ не
  // допускаме надежден TP/SL без доказателство за ценовата последователност."
  // entryAt пада 1мс след границата на свещта, съдържаща самия вход (тая
  // свещ затваря 299000мс по-късно) - преди поправката се пропускаше
  // МЪЛЧАЛИВО (филтрирана от `>= entryAt`), старият праг (>300000мс) никога
  // не я хващаше.
  describe('ЕНТРИ свещта (findEntryCandleAmbiguousBreach) - непокрит интервал от ENTRY до първата анализирана свещ', () => {
    it('ЕНТРИ свещта показва SL пробив в цялата си височина -> unconfirmed_sequence, НЕ незаслужено reliable:true', () => {
      const entryCandleOpen = entryAt - 1000;
      const candles = [
        { openTime: entryCandleOpen, high: 104, low: 99, open: 100, close: 100 }, // high>=103(SL за short) - неясно преди/след входа
        { openTime: entryAt + 299000, high: 100, low: 99, open: 100, close: 100 },
        candle(355, 95, 90),
      ];
      const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
      const r = resolveAdaptiveShortFirstTouch(pending, candles);
      expect(r.firstTouch).toBe('unconfirmed_sequence');
      expect(r.firstTouchReliable).toBe(false);
      expect(r.firstTouchGapReason).toBe('entry_candle_ambiguous_touch');
    });
    it('ЕНТРИ свещта присъства и е ДОКАЗАНО безопасна (нито SL, нито TP в цялата ѝ височина) -> продължава нормално, засича реалния TP в следващата свещ', () => {
      const entryCandleOpen = entryAt - 1000;
      const candles = [
        { openTime: entryCandleOpen, high: 100.5, low: 99.5, open: 100, close: 100 }, // далеч от SL(103)/TP(96) - доказано безопасна
        { openTime: entryAt + 299000, high: 100, low: 94, open: 99, close: 95 }, // TP(96) пробит тук
        candle(355, 95, 90),
      ];
      const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
      const r = resolveAdaptiveShortFirstTouch(pending, candles);
      expect(r.firstTouch).toBe('tp_reached');
      expect(r.firstTouchReliable).toBe(true);
      expect(r.firstTouchAt).toBe(entryAt + 299000);
      expect(r.firstTouchGapReason).toBeNull();
    });
    it('ЕНТРИ свещта изобщо ЛИПСВА (нито една свещ не покрива самия ENTRY момент), дори МАЛЪК пропуск -> insufficient_candle_history, НЕ подразбиращо reliable:true', () => {
      const candles = [{ openTime: entryAt + 1000, high: 100, low: 99, open: 100, close: 100 }, candle(355, 95, 90)];
      const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
      const r = resolveAdaptiveShortFirstTouch(pending, candles);
      expect(r.firstTouchReliable).toBe(false);
      expect(r.firstTouchGapReason).toBe('insufficient_candle_history');
    });
    it('ЕНТРИ свещта е безопасна, НО допълнителна дупка СЛЕД нейното затваряне преди следващата свещ -> insufficient_candle_history', () => {
      const entryCandleOpen = entryAt - 1000;
      const candles = [
        { openTime: entryCandleOpen, high: 100.5, low: 99.5, open: 100, close: 100 }, // безопасна, затваря на entryAt+299000
        { openTime: entryAt + 299000 + 300000, high: 100, low: 99, open: 100, close: 100 }, // ОЩЕ един пропуснат интервал
        candle(355, 95, 90),
      ];
      const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
      const r = resolveAdaptiveShortFirstTouch(pending, candles);
      expect(r.firstTouchReliable).toBe(false);
      expect(r.firstTouchGapReason).toBe('insufficient_candle_history');
    });
    it('точно на границата (entryAt == openTime на първата свещ, НУЛЕВ пропуск) -> старото поведение непроменено, никаква специална обработка', () => {
      const candles = [candle(0, 100, 99), candle(5, 99, 94), candle(355, 95, 90)];
      const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
      const r = resolveAdaptiveShortFirstTouch(pending, candles);
      expect(r.firstTouch).toBe('tp_reached');
      expect(r.firstTouchReliable).toBe(true);
    });
    it('чистата findEntryCandleAmbiguousBreach - LONG посока, симетрично на SHORT', () => {
      const safeLong = findEntryCandleAmbiguousBreach({
        allCandles: [{ openTime: entryAt - 1000, high: 101, low: 99 }],
        entryAt, direction: 'long', primarySl: 95, primaryTp: 110,
      });
      expect(safeLong.safe).toBe(true);
      const breachLong = findEntryCandleAmbiguousBreach({
        allCandles: [{ openTime: entryAt - 1000, high: 111, low: 99 }], // high>=110(TP)
        entryAt, direction: 'long', primarySl: 95, primaryTp: 110,
      });
      expect(breachLong.safe).toBe(false);
      expect(breachLong.entryCandle).not.toBeNull();
      const noData = findEntryCandleAmbiguousBreach({ allCandles: [], entryAt, direction: 'long', primarySl: 95, primaryTp: 110 });
      expect(noData).toMatchObject({ entryCandle: null, safe: false });
    });
  });
  it('свещ, която ОТВАРЯ преди 360-ата минута, но СЕ ЗАТВАРЯ след нея -> изключена изцяло, дори да носи TP докосване (23.12.2026, собственик - "крайната свещ се затваря до 360-ата минута, а не само отваря преди нея")', () => {
    // Непрекъсната поредица 0..355мин (затваря точно НА 360-ата минута, на
    // границата) - нищо докоснато. После свещ на минута 357 (отваря ПРЕДИ
    // 360, но затваря на 362 - СЛЕД due хоризонта), с TP докосване вътре.
    // Старата (само-по-open) граница би я приела грешно; поправената - не.
    const inWindow = Array.from({ length: 72 }, (_, i) => candle(i * 5, 100, 99)); // 0..355, затваря точно на 360
    const straddling = candle(357, 99, 94); // отваря 357 (<360), затваря 362 (>360), low=94 <= TP=96
    const r = resolveAdaptiveShortFirstTouch({ entryPrice, atr5m, entryAt, direction: 'short' }, [...inWindow, straddling]);
    expect(r.firstTouch).toBe('active'); // НЕ 'tp_reached' - straddling свещта е изцяло извън хоризонта
    expect(r.firstTouchReliable).toBe(true);
    expect(r.firstTouchGapReason).toBeNull();
  });

  // ═══ ЕДИННА ТАКСОНОМИЯ outcomeClass + startGapSec/endGapSec (24.12.2026,
  // собственик - "TP/SL, ACTIVE, PARTIAL, AMBIGUOUS", "при ARPAUSDT
  // отчитаме PARTIAL с точните липсващи секунди в началото и края") ═══
  it('outcomeClass - TP/SL при tp_reached, ACTIVE при пълно покритие без докосване, AMBIGUOUS при unconfirmed_sequence, PARTIAL при всеки gap случай', () => {
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const tp = resolveAdaptiveShortFirstTouch(pending, [candle(0, 100, 99), candle(5, 99, 94), candle(355, 95, 90)]);
    expect(tp.outcomeClass).toBe('TP/SL');
    const sl = resolveAdaptiveShortFirstTouch(pending, [candle(0, 101, 99), candle(5, 104, 100), candle(355, 95, 90)]);
    expect(sl.outcomeClass).toBe('TP/SL');
    const ambiguous = resolveAdaptiveShortFirstTouch(pending, [candle(0, 104, 95), candle(355, 95, 90)]);
    expect(ambiguous.outcomeClass).toBe('AMBIGUOUS');
    const active = resolveAdaptiveShortFirstTouch(pending, Array.from({ length: 72 }, (_, i) => candle(i * 5, 100, 99)));
    expect(active.outcomeClass).toBe('ACTIVE');
    const partialNoCandles = resolveAdaptiveShortFirstTouch(pending, []);
    expect(partialNoCandles.outcomeClass).toBe('PARTIAL');
    const partialMissingFields = resolveAdaptiveShortFirstTouch({}, []);
    expect(partialMissingFields.outcomeClass).toBe('PARTIAL');
  });

  it('startGapSec/endGapSec - реалният ARPAUSDT случай (24.12.2026 RCA) - последната напълно покрита свещ затваря ~24сек ПРЕДИ 360-мин хоризонта -> PARTIAL, точните липсващи секунди, НЕ пазарна дупка', () => {
    // Реални данни от /adaptive-short-records: at=1798119023991 (13:30:23.991
    // UTC), direction=short. Свещите са подравнени на точни 5-мин граници -
    // първата >=entryAt е 13:35:00 (276.009сек по-късно), последната изцяло
    // преди хоризонта (19:30:23.991) затваря на 19:30:00 (23.991сек по-рано).
    const arpaEntryAt = 1798119023991;
    const span = 300000;
    const firstCandleOpen = Math.ceil(arpaEntryAt / span) * span; // 13:35:00.000
    const candles = [];
    // Непрекъсната серия от firstCandleOpen до точно преди хоризонта (без
    // докосване на TP/SL - реалистично "active" движение в тесен диапазон,
    // консистентно с реалните mfe360m/mae360m стойности на записа).
    for (let t = firstCandleOpen; t + span <= arpaEntryAt + 360 * 60000; t += span) {
      candles.push({ openTime: t, high: 0.00755, low: 0.00745 });
    }
    const pending = { entryPrice: 0.007501, atr5m: 0.00031329055222152104, entryAt: arpaEntryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.outcomeClass).toBe('PARTIAL');
    expect(r.firstTouchGapReason).toBe('insufficient_candle_history');
    expect(r.startGapSec).toBeCloseTo(276.009, 3);
    expect(r.endGapSec).toBeCloseTo(23.991, 3);
  });

  it('startGapSec/endGapSec - при пълно, точно подравнено покритие (entryAt точно на 5-мин граница) -> и двете 0', () => {
    const alignedEntryAt = 1800000000000; // вече точно подравнен в теста по-горе
    const pending = { entryPrice, atr5m, entryAt: alignedEntryAt, direction: 'short' };
    const candles = Array.from({ length: 72 }, (_, i) => ({ openTime: alignedEntryAt + i * 300000, high: 100, low: 99 }));
    const r = resolveAdaptiveShortFirstTouch(pending, candles);
    expect(r.startGapSec).toBe(0);
    expect(r.endGapSec).toBe(0);
    expect(r.outcomeClass).toBe('ACTIVE');
  });

  it('startGapSec/endGapSec - null, когато изобщо няма свещ на/след entryAt съответно преди хоризонта в наличните данни (честно "не можем да определим", не 0)', () => {
    const pending = { entryPrice, atr5m, entryAt, direction: 'short' };
    const r = resolveAdaptiveShortFirstTouch(pending, []);
    expect(r.startGapSec).toBeNull();
    expect(r.endGapSec).toBeNull();
  });

  it('summarizeAdaptiveShortOutcomeClasses - брои по outcomeClass тага, исторически записи БЕЗ тага отиват честно в untagged (не отгатнати)', () => {
    const counts = summarizeAdaptiveShortOutcomeClasses([
      { outcomeClass: 'TP/SL' }, { outcomeClass: 'TP/SL' }, { outcomeClass: 'ACTIVE' },
      { outcomeClass: 'PARTIAL' }, { outcomeClass: 'AMBIGUOUS' }, {}, { firstTouch: 'tp_reached' /* стар запис без outcomeClass таг */ },
    ]);
    expect(counts).toEqual({ 'TP/SL': 2, ACTIVE: 1, PARTIAL: 1, AMBIGUOUS: 1, untagged: 2 });
  });
});

// ═══ (D) BTWUSDT 21.12.2026 - КОНТРОЛЕН СЛУЧАЙ (без промяна на логика) ═══
describe('(D) BTWUSDT 21.12.2026 - трите реални последователни SL загуби, контролен фикстурен случай', () => {
  // Реални записи - триггерЦени растат монотонно (посока срещу шорта), и
  // двата интервала >90мин (ADAPTIVE_SHORT_COOLDOWN_MIN) - потвърждава, че
  // хистерезисът е спазен и трите са отделни, валидни по правилата решения
  // (устойчив тренд нагоре, не повторен/дублиран сигнал). Фиксира текущото,
  // вярно поведение - не въвежда нова логика, обвързана с тоя символ.
  const btw1 = { symbol: 'BTWUSDT', at: 1797851439993, triggerClose: 1.1826, atr5m: 0.07823210315118774, mae360m: -38.67749027566377, timeToMaeMin: 354.33345 };
  const btw2 = { symbol: 'BTWUSDT', at: 1797858963186, triggerClose: 1.4118, atr5m: 0.07578669816580187, mae360m: -18.36662416772915, timeToMaeMin: 253.9469 };
  const btw3 = { symbol: 'BTWUSDT', at: 1797866768855, triggerClose: 1.4355, atr5m: 0.05745226809167753, mae360m: -16.412399860675723, timeToMaeMin: 123.85241666666667 };
  it('и двата gap-а между сигналите надвишават ADAPTIVE_SHORT_COOLDOWN_MIN (90мин) - хистерезисът е спазен, не е бъг', () => {
    expect((btw2.at - btw1.at) / 60000).toBeGreaterThan(ADAPTIVE_SHORT_COOLDOWN_MIN);
    expect((btw3.at - btw2.at) / 60000).toBeGreaterThan(ADAPTIVE_SHORT_COOLDOWN_MIN);
  });
  it('triggerClose расте монотонно през трите сигнала - цената е вървяла СРЕЩУ шорта цялото време (устойчив тренд, не mean-reversion)', () => {
    expect(btw2.triggerClose).toBeGreaterThan(btw1.triggerClose);
    expect(btw3.triggerClose).toBeGreaterThan(btw2.triggerClose);
  });
});

// ═══ (E) НЕЗАВИСИМА РЕЗОЛЮЦИЯ СЛЕД ОТПАДАНЕ ОТ ПУЛА - sweepOrphanedAdaptiveShortOutcomes ═══
describe('(E) sweepOrphanedAdaptiveShortOutcomes - резолюция продължава и след отпадане от пула/watchlist-а', () => {
  const ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY = 'adaptiveShortTelemetryIndex';
  const now = Date.now();
  const entryAt = now - 10 * 24 * 3600000; // 10 дни - вече далеч отвъд 360мин due, и отвъд ~16.7ч свещен lookback

  it('adaptiveShortChannelToStateKvPrefix - правилният mapping (whatsapp->sigstate, telegram_mr->mrsigstate)', () => {
    expect(adaptiveShortChannelToStateKvPrefix('whatsapp')).toBe('sigstate');
    expect(adaptiveShortChannelToStateKvPrefix('telegram_mr')).toBe('mrsigstate');
  });

  it('planAdaptiveShortOrphanSweep - чиста функция, групира ПРОСРОЧЕНИТЕ нерезолвнати записи по (kvPrefix, symbol), пропуска вече резолвнати и все още нормално-pending', () => {
    const records = [
      { symbol: 'ORPHANUSDT', channel: 'telegram_mr', at: entryAt, outcome360m: null, mfe360m: null },
      { symbol: 'RECENTUSDT', channel: 'whatsapp', at: now - 60000, outcome360m: null, mfe360m: null }, // все още в нормалния 360мин прозорец
      { symbol: 'DONEUSDT', channel: 'whatsapp', at: entryAt, outcome360m: 5, mfe360m: 5 }, // вече резолвнат
    ];
    const groups = planAdaptiveShortOrphanSweep(records, now);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ symbol: 'ORPHANUSDT', kvPrefix: 'mrsigstate' });
    expect(groups[0].keys).toEqual([`telemetry:ORPHANUSDT:${entryAt}:adaptive_short`]);
  });

  it('пълен sweep - символ отпаднал от MR пула (mrsigstate), pendingOutcomes вече НЕ се тиктака никъде другаде - sweep-ът го резолвва самостоятелно, БЕЗ нови пазарни разходи отвъд съществуващия klines fetch', async () => {
    const telemetryKey = `telemetry:ORPHANUSDT:${entryAt}:adaptive_short`;
    const flatRecord = {
      symbol: 'ORPHANUSDT', direction: 'short', decision: 'confirmed', setupMode: 'adaptive_short', channel: 'telegram_mr',
      at: entryAt, triggerClose: 100, atr5m: 2,
    };
    const pendingTracker = {
      key: telemetryKey, horizons: buildPendingOutcomeHorizons(entryAt),
      entryPrice: 100, direction: 'short', entryAt, atr5m: 2, setupMode: 'adaptive_short',
    };
    const kv = makeKv({
      [telemetryKey]: JSON.stringify(flatRecord),
      [ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY]: JSON.stringify([telemetryKey]),
      'mrsigstate:ORPHANUSDT': JSON.stringify({ pendingOutcomes: [pendingTracker] }),
    });
    const env = { ALERT_STATE: kv, ADAPTIVE_SHORT_ENABLED: '1', RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };

    // Символът вече не е в пула - нищо друго вика scanSymbolSignals/
    // processMrPoolMember за него. Мокваме САМО 5м klines (единственият
    // интервал, реално ползван от sweep-а) - останалите (15м/1ч/4ч/1д) се
    // връщат празни, без значение за тоя тест.
    global.fetch = async (url) => {
      const u = String(url);
      const nowCandleOpen = Math.floor(now / 300000) * 300000;
      const k5 = u.includes('interval=5m')
        ? Array.from({ length: 5 }, (_, i) => {
            const openTime = nowCandleOpen - (4 - i) * 300000;
            return [openTime, '95', '96', '94', '95', '10']; // цената е далеч под входа 100 (благоприятно за SHORT)
          })
        : [];
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };

    const result = await sweepOrphanedAdaptiveShortOutcomes(env, now);
    expect(result.checkedSymbols).toBe(1);
    expect(result.resolvedNow).toBe(1);

    const updatedRaw = await kv.get(telemetryKey);
    const updated = JSON.parse(updatedRaw);
    expect(updated.outcome360m).not.toBeNull(); // хоризонтите вече са попълнени, въпреки че никой pool/watchlist тик не го е обработвал
    expect(updated.mfe360m).not.toBeNull();
    expect(isAdaptiveShortRecordResolved(updated)).toBe(true);
    // entryAt е 10 дни стар, изтеглените свещи са от "сега" - изцяло извън
    // [entryAt, entryAt+360мин) прозореца на тоя конкретен сигнал (23.12.2026,
    // собственик - "не допускаме движение... след хоризонта") - честно
    // "няма свещи в прозореца", НЕ отгатнато.
    expect(updated.firstTouchGapReason).toBe('no_candles_in_window');

    const updatedState = JSON.parse(await kv.get('mrsigstate:ORPHANUSDT'));
    expect(updatedState.pendingOutcomes).toHaveLength(0); // напълно резолвнат - изваден от pendingOutcomes
  });

  it('backlog pending ЗАПИС ОТ ПРЕДИ DEPLOY (без setupMode таг) - sweep-ът пак изчислява firstTouch (реалния GUA/LYN случай, 23.12.2026)', async () => {
    const telemetryKey = `telemetry:GUAOLDUSDT:${entryAt}:adaptive_short`;
    const flatRecord = {
      symbol: 'GUAOLDUSDT', direction: 'short', decision: 'confirmed', setupMode: 'adaptive_short', channel: 'telegram_mr',
      at: entryAt, triggerClose: 100, atr5m: 2,
    };
    // pendingTracker БЕЗ setupMode - точно каквито бяха GUAUSDT/LYNUSDT
    // pendingOutcomes записите, създадени ПРЕДИ тоя DEPLOY (16.12.2026),
    // преди push-сайтовете да добавят setupMode:'adaptive_short' тага.
    const pendingTracker = {
      key: telemetryKey, horizons: buildPendingOutcomeHorizons(entryAt),
      entryPrice: 100, direction: 'short', entryAt, atr5m: 2,
    };
    const kv = makeKv({
      [telemetryKey]: JSON.stringify(flatRecord),
      [ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY]: JSON.stringify([telemetryKey]),
      'mrsigstate:GUAOLDUSDT': JSON.stringify({ pendingOutcomes: [pendingTracker] }),
    });
    const env = { ALERT_STATE: kv, ADAPTIVE_SHORT_ENABLED: '1', RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    global.fetch = async (url) => {
      const u = String(url);
      const nowCandleOpen = Math.floor(now / 300000) * 300000;
      const k5 = u.includes('interval=5m')
        ? Array.from({ length: 5 }, (_, i) => [nowCandleOpen - (4 - i) * 300000, '95', '96', '94', '95', '10'])
        : [];
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await sweepOrphanedAdaptiveShortOutcomes(env, now);
    expect(result.resolvedNow).toBe(1);
    const updated = JSON.parse(await kv.get(telemetryKey));
    expect(updated.outcome360m).not.toBeNull();
    // Ключовата проверка - firstTouch* полетата СЕГА се попълват дори без setupMode тага,
    // защото keys вече гарантира adaptive_short произход (виж planAdaptiveShortOrphanSweep).
    // entryAt е 10 дни стар - свещите от "сега" са изцяло извън [entryAt, +360мин).
    expect(updated.firstTouchGapReason).toBe('no_candles_in_window');
    expect('firstTouch' in updated).toBe(true);
    expect('firstTouchReliable' in updated).toBe(true);
  });

  // ═══ ПО-ДЪЛБОК 5М FETCH (24.12.2026, собственик - "поправи sweep-а за
  // по-дълбок candle fetch", след потвърден ARPAUSDT root cause анализ) ═══
  it('fetchDeepKlinesForOrphanSweep - заявява ADAPTIVE_SHORT_ORPHAN_SWEEP_5M_LIMIT (1000) 5м свещи с ЕДИН fetch, не 5-те timeframe-а на fetchAllKlinesForSymbol', async () => {
    const requestedUrls = [];
    global.fetch = async (url) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify([]) };
    };
    await fetchDeepKlinesForOrphanSweep({ RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' }, 'ANYUSDT');
    expect(requestedUrls).toHaveLength(1); // не 5 - само 5м се ползва от sweep-овете
    expect(requestedUrls[0]).toContain('interval=5m');
    expect(requestedUrls[0]).toContain(`limit=${ADAPTIVE_SHORT_ORPHAN_SWEEP_5M_LIMIT}`);
    expect(ADAPTIVE_SHORT_ORPHAN_SWEEP_5M_LIMIT).toBe(1000);
  });

  it('запис на ~60ч (извън старото ~16.7ч/200-свещово покритие, В РАМКИТЕ на новото ~83ч/1000-свещово) -> вече РЕЗОЛВНАТ коректно спрямо TP, доказвайки че по-дълбокият fetch e load-bearing', async () => {
    const deepEntryAt = now - 60 * 3600000; // 60ч - недостижимо при стария 200-свещов (~16.7ч) fetch
    const telemetryKey = `telemetry:DEEPUSDT:${deepEntryAt}:adaptive_short`;
    const flatRecord = {
      symbol: 'DEEPUSDT', direction: 'short', decision: 'confirmed', setupMode: 'adaptive_short', channel: 'telegram_mr',
      at: deepEntryAt, triggerClose: 100, atr5m: 2,
    };
    const pendingTracker = {
      key: telemetryKey, horizons: buildPendingOutcomeHorizons(deepEntryAt),
      entryPrice: 100, direction: 'short', entryAt: deepEntryAt, atr5m: 2, setupMode: 'adaptive_short',
    };
    const kv = makeKv({
      [telemetryKey]: JSON.stringify(flatRecord),
      [ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY]: JSON.stringify([telemetryKey]),
      'mrsigstate:DEEPUSDT': JSON.stringify({ pendingOutcomes: [pendingTracker] }),
    });
    const env = { ALERT_STATE: kv, ADAPTIVE_SHORT_ENABLED: '1', RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    // SL=100+1.5*2=103, TP=100-2*2=96 (short). Симулираме реална, непрекъсната
    // 5м серия от 90ч назад до сега (покрива deepEntryAt..+360мин), цена
    // пробива TP (94) рано в прозореца - само достижимо ако sweep-ът реално
    // поиска limit>=1000 (90ч/5мин=1080 свещи); при старото limit=200 (~16.7ч)
    // релей-ят би върнал ЗНАЧИТЕЛНО по-малко свещи и прозорецът никога нямаше
    // да бъде покрит.
    global.fetch = async (url) => {
      const u = String(url);
      if (!u.includes('interval=5m')) return { ok: true, status: 200, text: async () => JSON.stringify([]) };
      const reqLimit = Number(new URL(u).searchParams.get('limit'));
      const span = 300000;
      const count = Math.min(reqLimit, Math.floor(90 * 3600000 / span));
      const nowCandleOpen = Math.floor(now / span) * span;
      const k5 = Array.from({ length: count }, (_, i) => {
        const openTime = nowCandleOpen - (count - 1 - i) * span;
        // Преди (deepEntryAt+20мин) - плоско на входа; след това - пробив под TP(96).
        const past = openTime < deepEntryAt + 20 * 60000;
        const price = past ? '100' : '94';
        return [openTime, price, price, price, price, '10'];
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await sweepOrphanedAdaptiveShortOutcomes(env, now);
    expect(result.resolvedNow).toBe(1);
    const updated = JSON.parse(await kv.get(telemetryKey));
    expect(isAdaptiveShortRecordResolved(updated)).toBe(true);
    expect(updated.firstTouch).toBe('tp_reached');
    expect(updated.firstTouchReliable).toBe(true);
    expect(classifyAdaptiveShortOutcomeR(updated, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)).toBeCloseTo(4 / 3, 5);
  });

  it('изключен ADAPTIVE_SHORT_ENABLED флаг -> нулево добавено поведение (skipped), не докосва KV', async () => {
    const kv = makeKv({ [ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY]: JSON.stringify([]) });
    const env = { ALERT_STATE: kv }; // без ADAPTIVE_SHORT_ENABLED
    const result = await sweepOrphanedAdaptiveShortOutcomes(env, now);
    expect(result).toEqual({ skipped: 'adaptive_short_disabled' });
  });

  it('липсва env.ALERT_STATE -> безопасно skipped, никога не хвърля', async () => {
    const result = await sweepOrphanedAdaptiveShortOutcomes({}, now);
    expect(result).toEqual({ skipped: 'no_kv' });
  });

  it('throttle - повторен sweep веднага след предходния е skipped (not_due), пази ADAPTIVE_SHORT_ORPHAN_SWEEP_INTERVAL_MIN', async () => {
    const kv = makeKv({ [ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY]: JSON.stringify([]) });
    const env = { ALERT_STATE: kv, ADAPTIVE_SHORT_ENABLED: '1' };
    const first = await sweepOrphanedAdaptiveShortOutcomes(env, now);
    expect(first.skipped).toBeUndefined();
    const second = await sweepOrphanedAdaptiveShortOutcomes(env, now + 1000); // веднага след
    expect(second).toEqual({ skipped: 'not_due' });
  });
});

// ═══ (F) ЕДИНЕН МЕХАНИЗЪМ - MR QUEUE SHADOW/TOP 5 (т.5) ═══
describe('(F) sweepOrphanedMrPoolPendingOutcomes - СЪЩИЯТ механизъм разширен и за TOP 5/MR QUEUE SHADOW', () => {
  const now = Date.now();
  const MR_EPISODE_DAY_INDEX_PREFIX = 'mrepdayidx:';

  it('planMrQueueShadowOrphanSweep - чиста функция, връща символите на епизоди, чийто id вече НЕ е в живия пул', () => {
    const episodes = [
      { id: 'ep1', symbol: 'QSUSDT' }, // излязъл от пула
      { id: 'ep2', symbol: 'STILLUSDT' }, // все още жив
      { id: 'ep3', symbol: 'QSUSDT' }, // друг епизод, същия символ - дедуп
    ];
    const livePoolIds = new Set(['ep2']);
    const symbols = planMrQueueShadowOrphanSweep(episodes, livePoolIds);
    expect(symbols).toEqual(['QSUSDT']);
  });

  it('resolveOrphanSymbolPendingOutcomes - довършва ЦЕЛИЯ pendingOutcomes списък на орфан символ (mr_queue_shadow И adaptive_short едновременно), без филтриране по setupMode', async () => {
    const entryAt = now - 10 * 24 * 3600000;
    const qsKey = `telemetry:QSUSDT:${entryAt}:mr_queue_shadow`;
    const asKey = `telemetry:QSUSDT:${entryAt + 60000}:adaptive_short`;
    const kv = makeKv({
      [qsKey]: JSON.stringify({ symbol: 'QSUSDT', setupMode: 'mr_queue_shadow', direction: 'long', at: entryAt }),
      [asKey]: JSON.stringify({ symbol: 'QSUSDT', setupMode: 'adaptive_short', direction: 'short', at: entryAt + 60000, atr5m: 2, triggerClose: 100 }),
      'mrsigstate:QSUSDT': JSON.stringify({
        pendingOutcomes: [
          { key: qsKey, horizons: buildPendingOutcomeHorizons(entryAt), entryPrice: 50, direction: 'long', entryAt, atr5m: 1, setupMode: 'mr_queue_shadow' },
          { key: asKey, horizons: buildPendingOutcomeHorizons(entryAt + 60000), entryPrice: 100, direction: 'short', entryAt: entryAt + 60000, atr5m: 2, setupMode: 'adaptive_short' },
        ],
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      const nowCandleOpen = Math.floor(now / 300000) * 300000;
      const k5 = u.includes('interval=5m')
        ? Array.from({ length: 5 }, (_, i) => [nowCandleOpen - (4 - i) * 300000, '95', '96', '94', '95', '10'])
        : [];
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await resolveOrphanSymbolPendingOutcomes(env, 'QSUSDT', 'mrsigstate', now);
    global.fetch = origFetchLocal;
    expect(result.hadPending).toBe(true);
    expect(result.resolvedNow).toBe(2); // и двата се резолвнаха - mr_queue_shadow НЕ е филтриран/пропуснат
    const updatedQs = JSON.parse(await kv.get(qsKey));
    const updatedAs = JSON.parse(await kv.get(asKey));
    expect(updatedQs.outcome360m).not.toBeNull();
    expect(updatedAs.outcome360m).not.toBeNull();
    expect(updatedAs.firstTouchGapReason).toBe('no_candles_in_window'); // firstTouch логиката продължава да важи само за adaptive_short; свещите от "сега" са извън 10-дневно стария прозорец
    expect(updatedQs.firstTouch).toBeUndefined(); // mr_queue_shadow няма firstTouch поле - само adaptive_short-специфично
    const updatedState = JSON.parse(await kv.get('mrsigstate:QSUSDT'));
    expect(updatedState.pendingOutcomes).toHaveLength(0);
  });

  it('символ БЕЗ pendingOutcomes -> hadPending:false, нулев fetch (без разход)', async () => {
    const kv = makeKv({ 'mrsigstate:EMPTYUSDT': JSON.stringify({ pendingOutcomes: [] }) });
    let fetchCalled = false;
    const origFetchLocal = global.fetch;
    global.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, text: async () => '[]' }; };
    const result = await resolveOrphanSymbolPendingOutcomes({ ALERT_STATE: kv }, 'EMPTYUSDT', 'mrsigstate', now);
    global.fetch = origFetchLocal;
    expect(result).toEqual({ touched: 0, resolvedNow: 0, hadPending: false });
    expect(fetchCalled).toBe(false);
  });

  it('пълна интеграция - mrpool празен (символът вече излязъл), mrepisode:/ден-индекс сочат към него -> sweep-ът го намира и резолвва самостоятелно', async () => {
    const entryAt = now - 10 * 24 * 3600000;
    const qsKey = `telemetry:TOP5USDT:${entryAt}:mr_queue_shadow`;
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]), // символът вече не е в живия пул
      [todayKey]: JSON.stringify(['ep_top5']),
      'mrepisode:ep_top5': JSON.stringify({ id: 'ep_top5', symbol: 'TOP5USDT' }),
      [qsKey]: JSON.stringify({ symbol: 'TOP5USDT', setupMode: 'mr_queue_shadow', direction: 'long', at: entryAt }),
      'mrsigstate:TOP5USDT': JSON.stringify({
        pendingOutcomes: [{ key: qsKey, horizons: buildPendingOutcomeHorizons(entryAt), entryPrice: 50, direction: 'long', entryAt, atr5m: 1, setupMode: 'mr_queue_shadow' }],
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      const nowCandleOpen = Math.floor(now / 300000) * 300000;
      const k5 = u.includes('interval=5m')
        ? Array.from({ length: 5 }, (_, i) => [nowCandleOpen - (4 - i) * 300000, '55', '56', '54', '55', '10'])
        : [];
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await sweepOrphanedMrPoolPendingOutcomes(env, now);
    global.fetch = origFetchLocal;
    expect(result.checkedSymbols).toBe(1);
    expect(result.resolvedNow).toBe(1);
    const updated = JSON.parse(await kv.get(qsKey));
    expect(updated.outcome360m).not.toBeNull();
  });

  it('throttle - повторен sweep веднага след предходния е skipped (not_due)', async () => {
    const kv = makeKv({ 'mrpool': JSON.stringify([]) });
    const env = { ALERT_STATE: kv };
    const first = await sweepOrphanedMrPoolPendingOutcomes(env, now);
    expect(first.skipped).toBeUndefined();
    const second = await sweepOrphanedMrPoolPendingOutcomes(env, now + 1000);
    expect(second).toEqual({ skipped: 'not_due' });
  });

  it('липсва env.ALERT_STATE -> безопасно skipped, никога не хвърля', async () => {
    const result = await sweepOrphanedMrPoolPendingOutcomes({}, now);
    expect(result).toEqual({ skipped: 'no_kv' });
  });
});

// ЖОКЕР ОДИТ Т.16 (25.12.2026, допълнение на собственика) - "EARLY ENTRY
// резултатите се проследяват само докато монетата е в активния MR пул...
// Поправка: проследяване до изход или край на одобрения хоризонт,
// независимо от активния слот." resolveEarlyEntryOutcome има ЕДИНСТВЕН
// call site - processMrPoolMember, САМО за active:true членове - sweepOrphanedEarlyEntryOutcomes
// е НЕЗАВИСИМ periodic sweep, огледален на (F) по-горе, за episode.earlyEntryOutcome.
describe('(G) sweepOrphanedEarlyEntryOutcomes (Жокер одит т.16) - EARLY ENTRY резолюция продължава и след демотиране от active:true/изход от пула', () => {
  const now = Date.now();
  const MR_EPISODE_DAY_INDEX_PREFIX = 'mrepdayidx:';

  it('planEarlyEntryOutcomeQueueDiscovery - чиста функция, връща само епизоди С нерезолвиран earlyEntry, вече извън active:true пула, И още не в опашката', () => {
    const episodes = [
      { id: 'ep1', symbol: 'EEUSDT', earlyEntry: { at: now }, earlyEntryOutcome: null }, // orphan - има earlyEntry, нерезолвиран, вече не active
      { id: 'ep2', symbol: 'ACTUSDT', earlyEntry: { at: now }, earlyEntryOutcome: null }, // все още active:true - processMrPoolMember вече го тиктака
      { id: 'ep3', symbol: 'NOENTRYUSDT' }, // никога earlyEntry - извън обхват
      { id: 'ep4', symbol: 'RESOLVEDUSDT', earlyEntry: { at: now }, earlyEntryOutcome: { resolved: true, status: 'tp_reached' } }, // вече резолвиран
      { id: 'ep5', symbol: 'ALREADYQUEUEDUSDT', earlyEntry: { at: now }, earlyEntryOutcome: null }, // orphan, но вече в опашката от предходен цикъл
    ];
    const activePoolIds = new Set(['ep2']);
    const existingQueueIds = new Set(['ep5']);
    const discovered = planEarlyEntryOutcomeQueueDiscovery(episodes, activePoolIds, existingQueueIds);
    expect(discovered).toEqual([{ id: 'ep1', symbol: 'EEUSDT', enqueuedAt: now, attempts: 0, reverseOnly: false }]);
  });

  it('26.12.2026, собственикът одобри ТРАЙНА опашка (не само сортировка) - ЗАПИС, остарял отвъд всеки датиран прозорец (реален BCHUSDT случай, 561+ мин), ОСТАВА откриваем, щом вече е веднъж минал', () => {
    // Старата версия (since=now-(HORIZON+4ч)) би ИЗКЛЮЧИЛА тоя запис от
    // самата заявка; новата discovery функция няма никакъв date guard -
    // датираният прозорец се прилага САМО при самата loadMrEpisodesByDayRange
    // заявка (вика се с достатъчно widе/incremental диапазон от sweep-а),
    // НЕ вътре в чистата функция - веднъж видяна, остава в опашката завинаги.
    const veryOldEpisode = { id: 'ancient', symbol: 'ANCIENTUSDT', earlyEntry: { at: now - 800 * 60000 }, earlyEntryOutcome: null };
    const discovered = planEarlyEntryOutcomeQueueDiscovery([veryOldEpisode], new Set(), new Set());
    expect(discovered).toEqual([{ id: 'ancient', symbol: 'ANCIENTUSDT', enqueuedAt: now - 800 * 60000, attempts: 0, reverseOnly: false }]);
  });

  it('planEarlyEntryOutcomeQueueProcessing - при РАВЕН брой опити подрежда НАЙ-СТАРИТЕ (по enqueuedAt) първо, отрязва до бюджета', () => {
    const queueItems = [
      { id: 'newest', symbol: 'NEWUSDT', enqueuedAt: now - 10 * 60000, attempts: 0 },
      { id: 'oldest', symbol: 'OLDUSDT', enqueuedAt: now - 600 * 60000, attempts: 0 },
      { id: 'middle', symbol: 'MIDUSDT', enqueuedAt: now - 300 * 60000, attempts: 0 },
    ];
    const toProcess = planEarlyEntryOutcomeQueueProcessing(queueItems, 2);
    expect(toProcess.map(i => i.id)).toEqual(['oldest', 'middle']);
  });

  // 26.12.2026, собственикът провери преди deploy - "сортирането само по
  // възраст може да задържи първите пет неуспешни записи" - при РАЗЛИЧЕН
  // брой опити, по-малко опитаните печелят реда, независимо от възрастта -
  // честна ротация, "заседналите" не ядат бюджета завинаги.
  it('planEarlyEntryOutcomeQueueProcessing - по-малко опитани печелят реда ПРЕД по-стари, но многократно неуспешни записи ("справедлива ротация")', () => {
    const queueItems = [
      { id: 'veryOldStuck', symbol: 'STUCKUSDT', enqueuedAt: now - 600 * 60000, attempts: 10 }, // най-стар, но вече 10 неуспешни опита
      { id: 'freshArrival', symbol: 'FRESHUSDT', enqueuedAt: now - 10 * 60000, attempts: 0 }, // съвсем нов, нулеви опити
      { id: 'onceAttempted', symbol: 'ONCEUSDT', enqueuedAt: now - 300 * 60000, attempts: 1 },
    ];
    const toProcess = planEarlyEntryOutcomeQueueProcessing(queueItems, 2);
    expect(toProcess.map((i) => i.id)).toEqual(['freshArrival', 'onceAttempted']); // veryOldStuck НЕ изяжда реда на по-малко опитаните
  });

  it('resolveOrphanEarlyEntryOutcome - довършва нерезолвиран earlyEntry с пресни свещи, записва episode.earlyEntryOutcome', async () => {
    const entryAt = now - 2 * 3600000; // 2ч назад - в рамките на 360м хоризонта
    const kv = makeKv({
      'mrepisode:ep_ee1': JSON.stringify({
        id: 'ep_ee1', symbol: 'EEUSDT',
        earlyEntry: { at: entryAt, direction: 'long', sl: 90, tp: 110 },
        earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      // TP (110) докоснат на свещ 29; свещ 30 (последна, НЕЗАТВОРЕНА) се
      // отрязва от c5.slice(0,-1) вътре в resolveOrphanEarlyEntryOutcome -
      // нужна е, за да остане докосващата свещ 29 В затворения диапазон.
      const k5 = u.includes('interval=5m')
        ? Array.from({ length: 31 }, (_, i) => {
            const openTime = entryAt + i * 300000;
            return i === 29 ? [openTime, '100', '111', '99', '110', '10'] : [openTime, '100', '101', '99', '100', '10'];
          })
        : [];
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await resolveOrphanEarlyEntryOutcome(env, 'ep_ee1', now);
    global.fetch = origFetchLocal;
    expect(result.changed).toBe(true);
    const updated = JSON.parse(await kv.get('mrepisode:ep_ee1'));
    expect(updated.earlyEntryOutcome.resolved).toBe(true);
    expect(updated.earlyEntryOutcome.status).toBe('tp_reached');
  });

  it('resolveOrphanEarlyEntryOutcome - episode без earlyEntry или вече резолвиран -> false, нулев fetch', async () => {
    const kv = makeKv({ 'mrepisode:ep_none': JSON.stringify({ id: 'ep_none', symbol: 'NOUSDT' }) });
    let fetchCalled = false;
    const origFetchLocal = global.fetch;
    global.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, text: async () => '[]' }; };
    const result = await resolveOrphanEarlyEntryOutcome({ ALERT_STATE: kv }, 'ep_none', now);
    global.fetch = origFetchLocal;
    expect(result.changed).toBe(false);
    expect(result.found).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  // ПОПРАВКА (26.12.2026, независима проверка на собственика, преди deploy,
  // т.7) - "Ако ENTRY е в 05:40:15, крайният срок е 11:40:15. Последната
  // разрешена затворена 5m свещ приключва в 11:40:00. Условието
  // lastCandleCloseAt < horizonDueAt връща false безкрайно, въпреки че
  // реално хоризонтът е изтекъл." ENTRY структурно пада по средата на своя
  // 5м свещ (:15 сек отместване тук) - horizonDueAt (ENTRY+360м) наследява
  // СЪЩОТО отместване, затова НИКОГА точно не съвпада със затваряне на
  // свещ - старата строга проверка би останала 'active' завинаги.
  it('resolveEarlyEntryOutcome - РЕГРЕСИЯ: ENTRY не на свещна граница (05:40:15 тип случай) -> хоризонтът коректно се разпознава за изтекъл с ТОЧНО достатъчно (не повече) покритие, НЕ остава active безкрайно', () => {
    const candleSpanMs = 300000;
    const entryCandleOpenTime = Math.floor(now / candleSpanMs) * candleSpanMs;
    const entryAt = entryCandleOpenTime + 15000; // 15 сек навътре в своята свещ - точно owner-ския 05:40:15 случай
    const horizonDueAt = entryAt + 360 * 60000; // 11:40:15 тип граница
    // Точно 72 свещи (360м/5м) СЛЕД входната свещ, последната затваря на
    // horizonDueAt-15000 (11:40:00 тип) - СЪЩОТО структурно отместване,
    // никога точно horizonDueAt. ПОПРАВКА (27.12.2026, т.1) - callNow>=
    // horizonDueAt, за да тества РЕАЛНО свещното покритие (целта на тоя
    // тест), не wall-clock гейта, добавен за owner-ския "10 сек ПРЕДИ
    // изтичане" сценарий (виж следващия describe по-долу).
    const callNow = horizonDueAt;
    const candles = [];
    for (let i = 0; i <= 72; i++) {
      candles.push({ openTime: entryCandleOpenTime + i * candleSpanMs, high: 95, low: 85, close: 90 }); // никога не докосва SL(80)/TP(110) - остава 'active'
    }
    const episode = { earlyEntry: { at: entryAt, direction: 'long', sl: 80, tp: 110 }, earlyEntryOutcome: null };
    const changed = resolveEarlyEntryOutcome(episode, { c5Closed: candles }, callNow);
    expect(changed).toBe(true); // НЕ false - старият бъг би върнал false тук завинаги
    expect(episode.earlyEntryOutcome).toEqual({ resolved: true, status: 'horizon_expired_no_touch', reliable: true, reason: null, firstHitAt: null, resolvedAt: callNow });
  });

  it('resolveEarlyEntryOutcome - истински непълно покритие (>=1 цяла свещ липсва преди хоризонта) все още честно връща false (чака нови данни), НЕ се бърка с горния случай', () => {
    const candleSpanMs = 300000;
    const entryCandleOpenTime = Math.floor(now / candleSpanMs) * candleSpanMs;
    const entryAt = entryCandleOpenTime + 15000;
    const horizonDueAt = entryAt + 360 * 60000;
    const callNow = horizonDueAt; // СЪЩАТА поправка като по-горе - тества покритието, не wall-clock гейта.
    // Само 70 от нужните 72 свещи - липсват ЦЕЛИ 2 свещи (10 мин) преди хоризонта.
    const candles = [];
    for (let i = 0; i <= 70; i++) candles.push({ openTime: entryCandleOpenTime + i * candleSpanMs, high: 95, low: 85, close: 90 });
    const episode = { earlyEntry: { at: entryAt, direction: 'long', sl: 80, tp: 110 }, earlyEntryOutcome: null };
    const changed = resolveEarlyEntryOutcome(episode, { c5Closed: candles }, callNow);
    expect(changed).toBe(false); // честно "чакай пак", НЕ фабрикуван horizon_expired_no_touch
    expect(episode.earlyEntryOutcome).toBeNull();
  });

  it('пълна интеграция - mrpool празен (символът демотиран/излязъл от active:true), ден-индекс сочи към епизода -> sweep-ът го намира и резолвва самостоятелно', async () => {
    const entryAt = now - 2 * 3600000;
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]), // символът вече не е active:true в живия пул
      [todayKey]: JSON.stringify(['ep_orphan_ee']),
      'mrepisode:ep_orphan_ee': JSON.stringify({
        id: 'ep_orphan_ee', symbol: 'ORPHANEEUSDT',
        earlyEntry: { at: entryAt, direction: 'short', sl: 110, tp: 90 },
        earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      // SHORT, tp=90 - свещ 29 докосва tp (low=89), преди SL=110; свещ 30
      // (последна, НЕЗАТВОРЕНА) се отрязва от c5.slice(0,-1) - нужна е, за
      // да остане докосващата свещ 29 В затворения диапазон.
      const k5 = u.includes('interval=5m')
        ? Array.from({ length: 31 }, (_, i) => {
            const openTime = entryAt + i * 300000;
            return i === 29 ? [openTime, '100', '101', '89', '90', '10'] : [openTime, '100', '101', '99', '100', '10'];
          })
        : [];
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await sweepOrphanedEarlyEntryOutcomes(env, now);
    global.fetch = origFetchLocal;
    expect(result.checked).toBe(1);
    const updated = JSON.parse(await kv.get('mrepisode:ep_orphan_ee'));
    expect(updated.earlyEntryOutcome).not.toBeNull();
  });

  it('throttle - повторен sweep веднага след предходния е skipped (not_due)', async () => {
    const kv = makeKv({ 'mrpool': JSON.stringify([]) });
    const env = { ALERT_STATE: kv };
    const first = await sweepOrphanedEarlyEntryOutcomes(env, now);
    expect(first.skipped).toBeUndefined();
    const second = await sweepOrphanedEarlyEntryOutcomes(env, now + 1000);
    expect(second).toEqual({ skipped: 'not_due' });
  });

  it('липсва env.ALERT_STATE -> безопасно skipped, никога не хвърля', async () => {
    const result = await sweepOrphanedEarlyEntryOutcomes({}, now);
    expect(result).toEqual({ skipped: 'no_kv' });
  });

  // 26.12.2026, собственикът одобри - "Осигури... ограничени повторни
  // опити, така че проблемен запис да не блокира останалите... При
  // недостъпна история отбележи UNKNOWN."
  it('ограничени повторни опити - запис с ПОСТОЯННО недостъпна история (празни свещи) след EARLY_ENTRY_OUTCOME_QUEUE_MAX_ATTEMPTS опити И отвъд хоризонт+грейс -> терминално UNKNOWN, премахнат от опашката', async () => {
    const entryAt = now - 500 * 60000; // 500 мин назад - отвъд 360м хоризонт + 120м грейс (480м) ВЕЧЕ при първия тик
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]),
      [todayKey]: JSON.stringify(['ep_stuck_ee']),
      'mrepisode:ep_stuck_ee': JSON.stringify({
        id: 'ep_stuck_ee', symbol: 'STUCKUSDT',
        earlyEntry: { at: entryAt, direction: 'long', sl: 90, tp: 110 },
        earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '[]' }); // ВИНАГИ празни свещи - никога не може да резолвира
    let tick = now;
    let last;
    for (let i = 0; i < 15; i++) {
      last = await sweepOrphanedEarlyEntryOutcomes(env, tick);
      tick += 21 * 60000; // над established 20-мин throttle интервала всеки път
    }
    global.fetch = origFetchLocal;
    expect(last.markedUnknown).toBe(1);
    const updated = JSON.parse(await kv.get('mrepisode:ep_stuck_ee'));
    expect(updated.earlyEntryOutcome).toEqual({
      resolved: true, status: 'unknown', reliable: false,
      reason: 'insufficient_candle_history_after_retries', firstHitAt: null, resolvedAt: tick - 21 * 60000,
    });
    const queueAfter = await loadEarlyEntryOutcomeQueue(env);
    expect(queueAfter.items.find(i => i.id === 'ep_stuck_ee')).toBeUndefined();
  });

  // ПОПРАВКА 2 (27.12.2026, независим преглед на 53dbd8d) - sweep-ът
  // ПРЕДИ премахваше reverseOnly:true item-и от опашката веднага щом
  // resolveOrphanEarlyEntryOutcome върнеше "нещо се е променило" ИЛИ щом
  // episode.earlyEntryOutcome?.resolved беше true - без да провери дали
  // REVERSE mirror/structural вариантите ОЩЕ чакат. ORIGINAL вече
  // резолвиран, mirror вариантът вече резолвиран, но structural ОЩЕ не -
  // item НЕ трябва да изчезва.
  it('ПОПРАВКА 2 - ORIGINAL вече resolved, reverseOnly:true item с mirror resolved но structural ОЩЕ pending -> ОСТАВА в опашката, НЕ се премахва, attempts се увеличава', async () => {
    const entryAt = now - 10 * 60000; // скорошен - хоризонтът далеч не е изтекъл
    const episodeSeed = {
      id: 'ep_rev_pending', symbol: 'REVPENDUSDT',
      earlyEntry: {
        at: entryAt, direction: 'long', sl: 90, tp: 110,
        reverseExperimental: {
          mirrorVariant: { sl: 95, tp: 115 }, structuralVariant: { sl: 80, tp: 130 },
          outcome: {
            mirror: { resolved: true, status: 'tp_reached', reliable: true, reason: null, firstHitAt: entryAt + 60000, resolvedAt: now },
            structural: null,
          },
        },
      },
      earlyEntryOutcome: { resolved: true, status: 'tp_reached', reliable: true, reason: null, firstHitAt: entryAt + 60000, resolvedAt: now },
    };
    expect(hasPendingReverseOutcome(episodeSeed)).toBe(true); // контролна проверка на фикстурата
    const kv = makeKv({
      'mrepisode:ep_rev_pending': JSON.stringify(episodeSeed),
      'earlyentryoutcomequeue': JSON.stringify({
        items: [{ id: 'ep_rev_pending', symbol: 'REVPENDUSDT', enqueuedAt: entryAt, attempts: 0, reverseOnly: true }],
        lastDiscoveryAt: now, lastFullRescanAt: now, fullRescanCursorDay: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok', EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' };
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '[]' }); // без свещи тоя тик - structural не може да резолвира
    const result = await sweepOrphanedEarlyEntryOutcomes(env, now);
    global.fetch = origFetchLocal;
    expect(result.resolvedNow).toBe(0);
    const queueAfter = await loadEarlyEntryOutcomeQueue(env);
    const item = queueAfter.items.find(i => i.id === 'ep_rev_pending');
    expect(item).toBeDefined(); // НЕ премахнат - structural ОЩЕ чака
    expect(item.attempts).toBe(1);
    expect(item.reverseOnly).toBe(true);
    const episodeAfter = JSON.parse(await kv.get('mrepisode:ep_rev_pending'));
    expect(episodeAfter.earlyEntryOutcome.resolved).toBe(true); // ORIGINAL непроменен
    expect(episodeAfter.earlyEntry.reverseExperimental.outcome.structural).toBeNull(); // ОЩЕ не резолвиран
  });

  // ПОПРАВКА 2, продължение - изчерпани опити, докато REVERSE structural
  // ОЩЕ чака -> СЪЩИЯТ "честно UNKNOWN" принцип като ORIGINAL (reason
  // 'original_priority_capacity', СЪЩАТА форма като
  // resolveFirstTouchOutcomeGeneric за другите терминални състояния),
  // прилага се и за REVERSE варианта, не само за ORIGINAL.
  it('ПОПРАВКА 2 - изчерпани опити докато REVERSE structural ОЩЕ чака (ORIGINAL вече resolved) -> structural вариантът се маркира терминално UNKNOWN (reason:original_priority_capacity), item се премахва', async () => {
    const entryAt = now - 500 * 60000; // отвъд хоризонт+грейс ВЕЧЕ при първия тик
    const episodeSeed = {
      id: 'ep_rev_exhausted', symbol: 'REVEXUSDT',
      earlyEntry: {
        at: entryAt, direction: 'long', sl: 90, tp: 110,
        reverseExperimental: {
          mirrorVariant: { sl: 95, tp: 115 }, structuralVariant: { sl: 80, tp: 130 },
          outcome: {
            mirror: { resolved: true, status: 'tp_reached', reliable: true, reason: null, firstHitAt: entryAt + 60000, resolvedAt: now },
            structural: null,
          },
        },
      },
      earlyEntryOutcome: { resolved: true, status: 'tp_reached', reliable: true, reason: null, firstHitAt: entryAt + 60000, resolvedAt: now },
    };
    const kv = makeKv({
      'mrepisode:ep_rev_exhausted': JSON.stringify(episodeSeed),
      'earlyentryoutcomequeue': JSON.stringify({
        items: [{ id: 'ep_rev_exhausted', symbol: 'REVEXUSDT', enqueuedAt: entryAt, attempts: 0, reverseOnly: true }],
        lastDiscoveryAt: now, lastFullRescanAt: now, fullRescanCursorDay: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok', EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' };
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '[]' }); // ВИНАГИ празни свещи - structural никога не резолвира нормално
    let tick = now;
    let last;
    for (let i = 0; i < 15; i++) {
      last = await sweepOrphanedEarlyEntryOutcomes(env, tick);
      tick += 21 * 60000;
    }
    global.fetch = origFetchLocal;
    expect(last.markedUnknown).toBe(1);
    const updated = JSON.parse(await kv.get('mrepisode:ep_rev_exhausted'));
    expect(updated.earlyEntryOutcome.resolved).toBe(true);
    expect(updated.earlyEntryOutcome.reason).toBeNull(); // ORIGINAL НЕ е презаписан - вече си беше resolved
    expect(updated.earlyEntry.reverseExperimental.outcome.structural).toEqual({
      resolved: true, status: 'unknown', reliable: false,
      reason: 'original_priority_capacity', firstHitAt: null, resolvedAt: tick - 21 * 60000,
    });
    const queueAfter = await loadEarlyEntryOutcomeQueue(env);
    expect(queueAfter.items.find(i => i.id === 'ep_rev_exhausted')).toBeUndefined();
  });

  // "Discovery търси в инкрементален прозорец по дневния индекс и пропуска
  // active:true епизодите. Стар епизод, демотиран по-късно, може да остане
  // извън тоя прозорец и никога да не влезе в опашката." - episode, записан
  // на ден 36ч назад (различен ден-бъкет от "днес"), все още active:true при
  // ПЪРВИЯ sweep (затова не влиза в опашката, макар discovery-то да го
  // "вижда" в рамките на 48ч backfill-а), демотиран между тик 1 и тик 2.
  // Чисто инкрементален тик 2 (discoverySince = lastDiscoveryAt-40мин, "днес"
  // само) НЕ преглежда отново вчерашния ден-бъкет -> никога не го намира без
  // periodic full-rescan. Тик 3, след EARLY_ENTRY_OUTCOME_QUEUE_FULL_RESCAN_INTERVAL_MS
  // (6ч), прави пълен 48ч backfill отново -> намира го, вече демотиран.
  it('sweepOrphanedEarlyEntryOutcomes - periodic full-rescan намира епизод, активен при ВСЕКИ инкрементален sweep, по-късно демотиран извън инкременталния прозорец (реален структурен риск от т.3)', async () => {
    const priorDayTs = now - 36 * 3600000; // гарантирано различен календарен ден от "now"
    const priorDayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(priorDayTs).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([{ id: 'ep_demoted', symbol: 'DEMOUSDT', active: true }]),
      [priorDayKey]: JSON.stringify(['ep_demoted']),
      'mrepisode:ep_demoted': JSON.stringify({
        id: 'ep_demoted', symbol: 'DEMOUSDT',
        earlyEntry: { at: priorDayTs, direction: 'long', sl: 90, tp: 110 },
        earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '[]' }); // без данни - само discovery/queue се интересува тоя тест

    // Тик 1 (now) - първи run, пълен 48ч backfill вижда ep_demoted, НО
    // activePoolIds все още го съдържа (active:true) -> НЕ влиза в опашката.
    const tick1 = await sweepOrphanedEarlyEntryOutcomes(env, now);
    expect(tick1.discovered).toBe(0);
    let queueAfterTick1 = await loadEarlyEntryOutcomeQueue(env);
    expect(queueAfterTick1.items.find(i => i.id === 'ep_demoted')).toBeUndefined();

    // Демотиране между тиковете - излиза от active:true пула.
    await kv.put('mrpool', JSON.stringify([]));

    // Тик 2 - 21мин по-късно (над throttle-а), НО под 6ч full-rescan
    // интервала -> чисто инкрементален discoverySince ("днес" само) -
    // вчерашният ден-бъкет НЕ се преглежда отново -> пропуснат, въпреки
    // демотирането.
    const tick2 = await sweepOrphanedEarlyEntryOutcomes(env, now + 21 * 60000);
    expect(tick2.discovered).toBe(0);
    let queueAfterTick2 = await loadEarlyEntryOutcomeQueue(env);
    expect(queueAfterTick2.items.find(i => i.id === 'ep_demoted')).toBeUndefined();

    // Тик 3 - над 6ч от последния full-rescan -> периодичен пълен 48ч
    // backfill отново -> вчерашният ден-бъкет се преглежда -> ep_demoted вече
    // НЕ е active -> най-сетне влиза в опашката.
    const tick3At = now + 6 * 3600000 + 21 * 60000;
    const tick3 = await sweepOrphanedEarlyEntryOutcomes(env, tick3At);
    global.fetch = origFetchLocal;
    expect(tick3.discovered).toBe(1);
    const queueAfterTick3 = await loadEarlyEntryOutcomeQueue(env);
    expect(queueAfterTick3.items.find(i => i.id === 'ep_demoted')).toBeDefined();
  });

  // ПОПРАВКА (27.12.2026, трета независима проверка, преди deploy, т.3) -
  // "периодичният re-scan все още е ограничен до 48ч и същия capped
  // day-range loader. Ако truncation отпада цял ден, повторението на
  // същата заявка не възстановява този ден. Нужна е гарантирана
  // пагинация/устойчив индекс на нерезолвираните сигнали." Чисти unit
  // тестове за planMrEpisodeDayRangeDiscoveryWindow/nextMrEpisodeDayWalkCursor
  // (без KV) - доказват гаранцията directly, не само чрез интеграционен sweep.
  describe('planMrEpisodeDayRangeDiscoveryWindow/nextMrEpisodeDayWalkCursor (т.3 - гарантирана пагинация)', () => {
    const backfillMs = 48 * 3600000, fullRescanIntervalMs = 6 * 3600000, incrementalOverlapMs = 40 * 60000;

    it('нормален случай (НЕ truncated) - ЦЕЛИЯТ 48ч прозорец в ЕДНА заявка (established еднотиково поведение, пази бързината, когато truncation никога не удря)', () => {
      const queue = { lastDiscoveryAt: 0, lastFullRescanAt: 0, fullRescanCursorDay: null };
      const plan = planMrEpisodeDayRangeDiscoveryWindow(queue, now, { backfillMs, fullRescanIntervalMs, incrementalOverlapMs });
      expect(plan.mode).toBe('full_rescan_window');
      expect(plan.sinceMs).toBe(now - backfillMs);
      expect(plan.untilMs).toBe(now);
      expect(plan.isLastDayInWindow).toBe(true); // ако НЕ truncated, завършва в тоя тик
    });

    it('ЦЕЛИЯТ прозорец удря truncation -> преминава в ден-по-ден walk, започвайки от НАЙ-СТАРИЯ ден (никога тих пропуск на стар ден)', () => {
      let queue = { lastDiscoveryAt: 0, lastFullRescanAt: 0, fullRescanCursorDay: null };
      const plan1 = planMrEpisodeDayRangeDiscoveryWindow(queue, now, { backfillMs, fullRescanIntervalMs, incrementalOverlapMs });
      // sweep-ът, при byRange.truncated=true, записва: queue.fullRescanCursorDay = plan.cursorDay (най-стария ден)
      queue = { ...queue, fullRescanCursorDay: plan1.cursorDay };
      const oldestDay = new Date(now - backfillMs).toISOString().slice(0, 10);
      expect(queue.fullRescanCursorDay).toBe(oldestDay);
      const plan2 = planMrEpisodeDayRangeDiscoveryWindow(queue, now, { backfillMs, fullRescanIntervalMs, incrementalOverlapMs });
      expect(plan2.mode).toBe('full_rescan_day_walk');
      expect(plan2.cursorDay).toBe(oldestDay);
      expect(plan2.untilMs - plan2.sinceMs).toBe(86400000 - 1); // точно 1 календарен ден
    });

    it('СЪЩИЯТ ден отново truncated по време на day-walk -> курсорът НЕ напредва, пробва СЪЩИЯ ден пак (никога тих пропуск, дори при увреден legacy бъкет)', () => {
      const stuckDay = new Date(now - 40 * 3600000).toISOString().slice(0, 10);
      const queue = { lastDiscoveryAt: 0, lastFullRescanAt: 0, fullRescanCursorDay: stuckDay };
      const plan = planMrEpisodeDayRangeDiscoveryWindow(queue, now, { backfillMs, fullRescanIntervalMs, incrementalOverlapMs });
      expect(plan.mode).toBe('full_rescan_day_walk');
      expect(plan.cursorDay).toBe(stuckDay); // sweep-ът, при пак truncated, пише ОТНОВО queue.fullRescanCursorDay=plan.cursorDay - СЪЩИЯТ ден, не следващия
    });

    it('nextMrEpisodeDayWalkCursor напредва с ТОЧНО 1 календарен ден (UTC)', () => {
      expect(nextMrEpisodeDayWalkCursor('2026-12-24')).toBe('2026-12-25');
      expect(nextMrEpisodeDayWalkCursor('2026-12-31')).toBe('2027-01-01'); // прехвърляне на годината - честна UTC аритметика, не низов инкремент
    });

    it('day-walk настига "днес" -> isLastDayInWindow:true (sweep-ът нулира fullRescanCursorDay и приключва цикъла)', () => {
      const todayDay = new Date(now).toISOString().slice(0, 10);
      const queue = { lastDiscoveryAt: 0, lastFullRescanAt: 0, fullRescanCursorDay: todayDay };
      const plan = planMrEpisodeDayRangeDiscoveryWindow(queue, now, { backfillMs, fullRescanIntervalMs, incrementalOverlapMs });
      expect(plan.mode).toBe('full_rescan_day_walk');
      expect(plan.isLastDayInWindow).toBe(true);
    });

    it('НЕ due за full rescan (скорошен lastDiscoveryAt, под 6ч от lastFullRescanAt, без висящ cursor) -> чист incremental прозорец', () => {
      const queue = { lastDiscoveryAt: now - 20 * 60000, lastFullRescanAt: now - 30 * 60000, fullRescanCursorDay: null };
      const plan = planMrEpisodeDayRangeDiscoveryWindow(queue, now, { backfillMs, fullRescanIntervalMs, incrementalOverlapMs });
      expect(plan.mode).toBe('incremental');
      expect(plan.sinceMs).toBe(queue.lastDiscoveryAt - incrementalOverlapMs);
      expect(plan.untilMs).toBe(now);
    });
  });

  // "exception пътят не увеличава attempts" - ПОПРАВКА (26.12.2026,
  // собственикът провери преди deploy): resolveOrphanEarlyEntryOutcome,
  // хвърлящ грешка (напр. мрежов отказ на И трите fallback източника), все
  // пак трябва да увеличи item.attempts, иначе перманентно проблемен символ
  // би заседнал в опашката завинаги при attempts:0, ядейки слот всеки тик.
  it('sweepOrphanedEarlyEntryOutcomes - exception от resolveOrphanEarlyEntryOutcome (И трите fallback източника отказват) все пак УВЕЛИЧАВА item.attempts, не заседва на attempts:0', async () => {
    const entryAt = now - 2 * 3600000;
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]),
      [todayKey]: JSON.stringify(['ep_throws']),
      'mrepisode:ep_throws': JSON.stringify({
        id: 'ep_throws', symbol: 'THROWSUSDT',
        earlyEntry: { at: entryAt, direction: 'long', sl: 90, tp: 110 },
        earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    // ВСИЧКИ заявки отказват (relay/MEXC Futures/MEXC Spot) -
    // fetchDeepKlinesForOrphanSweepWithSource хвърля, resolveOrphanEarlyEntryOutcome го пропуска нагоре.
    global.fetch = async () => ({ ok: false, status: 500, text: async () => 'err', json: async () => ({}) });
    const result = await sweepOrphanedEarlyEntryOutcomes(env, now);
    global.fetch = origFetchLocal;
    expect(result.checked).toBe(1);
    const queueAfter = await loadEarlyEntryOutcomeQueue(env);
    const item = queueAfter.items.find(i => i.id === 'ep_throws');
    expect(item).toBeDefined();
    expect(item.attempts).toBe(1); // НЕ 0 - exception пътят брои опита
  });

  it('заседнал запис (вечно празни свещи) НЕ блокира обработката на ДРУГ здрав запис в СЪЩИЯ цикъл - всеки запис харчи само СВОЙ слот от бюджета', async () => {
    const stuckAt = now - 500 * 60000;
    const healthyAt = now - 2 * 3600000; // в рамките на хоризонта, ще резолвира чисто
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]),
      [todayKey]: JSON.stringify(['ep_stuck2', 'ep_healthy']),
      'mrepisode:ep_stuck2': JSON.stringify({
        id: 'ep_stuck2', symbol: 'STUCKUSDT2',
        earlyEntry: { at: stuckAt, direction: 'long', sl: 90, tp: 110 },
        earlyEntryOutcome: null,
      }),
      'mrepisode:ep_healthy': JSON.stringify({
        id: 'ep_healthy', symbol: 'HEALTHYUSDT',
        earlyEntry: { at: healthyAt, direction: 'long', sl: 90, tp: 110 },
        earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      if (!u.includes('interval=5m')) return { ok: true, status: 200, text: async () => '[]' };
      if (u.includes('STUCKUSDT2')) return { ok: true, status: 200, text: async () => '[]' }; // вечно без данни
      // HEALTHYUSDT - TP (110) докоснат на свещ 29, свещ 30 (незатворена) отрязана
      const k5 = Array.from({ length: 31 }, (_, i) => {
        const openTime = healthyAt + i * 300000;
        return i === 29 ? [openTime, '100', '111', '99', '110', '10'] : [openTime, '100', '101', '99', '100', '10'];
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await sweepOrphanedEarlyEntryOutcomes(env, now);
    global.fetch = origFetchLocal;
    expect(result.checked).toBe(2); // и двата в бюджета (под MAX_PER_TICK=5) - старото НЕ "изяжда" целия бюджет
    expect(result.resolvedNow).toBe(1); // само здравото се резолвира тоя тик
    const stuckAfter = JSON.parse(await kv.get('mrepisode:ep_stuck2'));
    expect(stuckAfter.earlyEntryOutcome).toBeNull(); // заседналото остава в опашката, НЕ терминално още (attempts=1 < 15)
    const healthyAfter = JSON.parse(await kv.get('mrepisode:ep_healthy'));
    expect(healthyAfter.earlyEntryOutcome.status).toBe('tp_reached');
  });
});

// ПОПРАВКА (27.12.2026, трета независима проверка, преди deploy, т.4) -
// "Активният pool resolver също не записва candleSource." Общ mapper,
// ЕДНАКЪВ вокабуляр ('binanceAnalyticalOnly'/'mexcFutures'/'mexcSpot') по
// и двата пътя (orphan sweep ВЕЧЕ го ползваше native, живия path сега
// минава през mapPriceSourceToCandleSource(result.priceSource) - виж
// processMrPoolMember call site в worker.js).
describe('mapPriceSourceToCandleSource (т.4 - единен вокабуляр живи/orphan пътища)', () => {
  it('"binance" -> "binanceAnalyticalOnly" (аналитичен прокси източник, НЕ MEXC изпълнение доказателство)', () => {
    expect(mapPriceSourceToCandleSource('binance')).toBe('binanceAnalyticalOnly');
  });
  it('"mexc_futures" -> "mexcFutures"', () => {
    expect(mapPriceSourceToCandleSource('mexc_futures')).toBe('mexcFutures');
  });
  it('"mexc_spot" -> "mexcSpot"', () => {
    expect(mapPriceSourceToCandleSource('mexc_spot')).toBe('mexcSpot');
  });
  it('непознат/null вход -> честно пада към "binanceAnalyticalOnly" (established default, не хвърля)', () => {
    expect(mapPriceSourceToCandleSource(null)).toBe('binanceAnalyticalOnly');
    expect(mapPriceSourceToCandleSource(undefined)).toBe('binanceAnalyticalOnly');
  });
});

// CROSS-EPISODE SHADOW ПО СИМВОЛ (26.12.2026, собственикът одобри след
// реалния DIAUSDT случай - LONG a432f9b3..._rewatch 23:13:02 UTC и SHORT
// 7108a70a... 23:15:15 UTC, ДВА отделни episode обекта за същия символ,
// никаква връзка между тях в старата earlyEntryConflict логика, която
// пази само вътре в ЕДИН episode). Напълно независим SHADOW sweep - НЕ
// пипа attemptEarlyEntryLivePromotion/writeEarlyEntry.
describe('(H) EARLY ENTRY cross-symbol SHADOW диагностика (26.12.2026, DIAUSDT одобрен workstream 4) - разграничава дублирана/противоположна/нова възможност между РАЗЛИЧНИ episode обекти за един символ', () => {
  const now = Date.now();
  const MR_EPISODE_DAY_INDEX_PREFIX = 'mrepdayidx:';

  it('classifyEarlyEntryCrossSymbolRelationship - противоположна посока, другият ВСЕ ОЩЕ нерезолвиран -> opposing_active_signal (точно реалния DIAUSDT случай)', () => {
    const long = { id: 'dia_long', direction: 'long', at: 1798233182000, outcome: null }; // 23:13:02 UTC
    const short = { id: 'dia_short', direction: 'short', at: 1798233315000, outcome: null }; // 23:15:15 UTC
    const rel = classifyEarlyEntryCrossSymbolRelationship(short, long);
    expect(rel).toEqual({ otherId: 'dia_long', relationship: 'opposing_active_signal', reason: 'opposite_direction_other_still_open_at_signal_time' });
  });

  // ПОПРАВКА (26.12.2026, независима проверка на собственика, преди deploy) -
  // "classifyEarlyEntryCrossSymbolRelationship гледа дали предишният outcome
  // е resolved СЕГА, не дали е бил разрешен КЪМ МОМЕНТА на новия вход. В
  // изолиран тест с DIA LONG, последван 2 минути по-късно от SHORT, при SL
  // на LONG след 52 минути, кодът връща genuinely_new_impulse. Това е
  // погрешно." - точно тоя сценарий: по времето на SHORT-а (current.at)
  // LONG-ът още НЕ е бил резолвиран (resolvedAt идва 52 мин по-късно) -
  // трябва opposing_active_signal, НЕ genuinely_new_impulse, независимо че
  // към момента, в който sweep-ът РЕАЛНО проверява двата записа, LONG-ът
  // вече Е resolved:true.
  it('classifyEarlyEntryCrossSymbolRelationship - РЕГРЕСИЯ: другият СЕГА е resolved:true, но е бил ОТВОРЕН към момента на новия сигнал -> opposing_active_signal, НЕ genuinely_new_impulse', () => {
    const longAt = 1798233182000; // 23:13:02 UTC
    const shortAt = 1798233315000; // 23:15:15 UTC, 2 мин по-късно
    const longResolvedAt = longAt + 52 * 60000; // SL на LONG-а, 52 мин СЛЕД SHORT-а
    const long = { id: 'dia_long', direction: 'long', at: longAt, outcome: { resolved: true, status: 'invalidation_breached', resolvedAt: longResolvedAt } };
    const short = { id: 'dia_short', direction: 'short', at: shortAt, outcome: null };
    const rel = classifyEarlyEntryCrossSymbolRelationship(short, long);
    expect(rel).toEqual({ otherId: 'dia_long', relationship: 'opposing_active_signal', reason: 'opposite_direction_other_still_open_at_signal_time' });
  });

  it('classifyEarlyEntryCrossSymbolRelationship - "не приемай неизвестен резултат за потвърден нов импулс" - resolved:true БЕЗ записан resolvedAt -> третира се като ВСЕ ОЩЕ отворен, не genuinely_new_impulse', () => {
    const other = { id: 'unknownTiming', direction: 'long', at: now - 6 * 3600000, outcome: { resolved: true, status: 'tp_reached' } }; // resolved:true, но БЕЗ resolvedAt
    const current = { id: 'new', direction: 'short', at: now, outcome: null };
    const rel = classifyEarlyEntryCrossSymbolRelationship(current, other);
    expect(rel.relationship).toBe('opposing_active_signal');
  });

  // ПОПРАВКА (27.12.2026, трета независима проверка, преди deploy, т.2) -
  // "classifyEarlyEntryCrossSymbolRelationship приема UNKNOWN с resolvedAt
  // за genuinely_new_impulse. Възпроизведено с два противоположни записа на
  // 2 мин разстояние. UNKNOWN не означава потвърден край или нов импулс."
  // status:'unknown' е терминален маркер от sweepOrphanedEarlyEntryOutcomes
  // СЛЕД изчерпани опити (виж коментара при mapPriceSourceToCandleSource/
  // resolveEarlyEntryOutcome) - resolvedAt там е МОМЕНТЪТ НА ОТКАЗ, не
  // реално събитие - НЕ доказва, че другият бил приключил навреме.
  it('classifyEarlyEntryCrossSymbolRelationship - РЕГРЕСИЯ: другият е status:"unknown" С resolvedAt (терминален отказ, не потвърден край) -> opposing_active_signal, НЕ genuinely_new_impulse (owner-ска репродукция, 2 мин разстояние)', () => {
    const longAt = now - 6 * 3600000;
    const longResolvedAt = longAt + 60000; // "отказахме да определим" 1 мин по-късно - НЕ реално TP/SL събитие
    const shortAt = longAt + 2 * 60000; // 2 мин по-късно - точно owner-ската репродукция ("два противоположни записа на 2 мин разстояние")
    // При ТОЗИ gap (shortAt СЛЕД longResolvedAt), старият код виждаше
    // "другият вече приключил ПРЕДИ signal time" -> за ПРОТИВОПОЛОЖНА
    // посока това води ПРАВО до genuinely_new_impulse (без anchorGapMin
    // праг, established само за САЩАТА посока) - въпреки че само 2 мин са
    // минали откакто LONG изобщо е влязъл.
    const long = { id: 'unk_long', direction: 'long', at: longAt, outcome: { resolved: true, status: 'unknown', resolvedAt: longResolvedAt } };
    const short = { id: 'unk_short', direction: 'short', at: shortAt, outcome: null };
    const rel = classifyEarlyEntryCrossSymbolRelationship(short, long);
    expect(rel).toEqual({ otherId: 'unk_long', relationship: 'opposing_active_signal', reason: 'opposite_direction_other_still_open_at_signal_time' });
  });

  it('classifyEarlyEntryCrossSymbolRelationship - СЪЩАТА посока, другият ВСЕ ОЩЕ нерезолвиран -> duplicated_opportunity (реалния SCRUSDT случай - две LONG записи)', () => {
    const first = { id: 'scr1', direction: 'long', at: now - 30 * 60000, outcome: null };
    const second = { id: 'scr2', direction: 'long', at: now, outcome: null };
    const rel = classifyEarlyEntryCrossSymbolRelationship(second, first);
    expect(rel).toEqual({ otherId: 'scr1', relationship: 'duplicated_opportunity', reason: 'same_direction_other_still_open_at_signal_time' });
  });

  it('classifyEarlyEntryCrossSymbolRelationship - другият резолвиран ПРЕДИ новия сигнал И достатъчно отдалечен (>QUEUE_TIMELY_ENTRY_WINDOW_MIN) -> genuinely_new_impulse', () => {
    const first = { id: 'old', direction: 'long', at: now - 6 * 3600000, outcome: { resolved: true, status: 'tp_reached', resolvedAt: now - 6 * 3600000 } };
    const second = { id: 'new', direction: 'long', at: now, outcome: null };
    const rel = classifyEarlyEntryCrossSymbolRelationship(second, first);
    expect(rel).toEqual({ otherId: 'old', relationship: 'genuinely_new_impulse', reason: 'other_already_resolved_before_signal_time_and_sufficiently_separated' });
  });

  it('classifyEarlyEntryCrossSymbolRelationship - другият резолвиран ПРЕДИ новия сигнал, но все още В прозореца (<=20мин), СЪЩАТА посока -> duplicated_opportunity (вероятно СЪЩАТА видяна двукратно)', () => {
    const first = { id: 'old2', direction: 'short', at: now - 10 * 60000, outcome: { resolved: true, status: 'sl_breached_needs_reassessment', resolvedAt: now - 10 * 60000 } };
    const second = { id: 'new2', direction: 'short', at: now, outcome: null };
    const rel = classifyEarlyEntryCrossSymbolRelationship(second, first);
    expect(rel).toEqual({ otherId: 'old2', relationship: 'duplicated_opportunity', reason: 'same_direction_overlapping_window_after_other_resolved' });
  });

  it('planEarlyEntryCrossSymbolShadow - проверява всеки запис САМО срещу ПО-РАННИ (посоката на времето е съществена - по-късен не може да е "конфликт" за по-ранен)', () => {
    const episodes = [
      { id: 'dia_long', symbol: 'DIAUSDT', earlyEntry: { direction: 'long', at: 1798233182000 }, earlyEntryOutcome: null },
      { id: 'dia_short', symbol: 'DIAUSDT', earlyEntry: { direction: 'short', at: 1798233315000 }, earlyEntryOutcome: null },
    ];
    const plan = planEarlyEntryCrossSymbolShadow(episodes);
    // dia_long е ПЪРВИЯТ хронологично - няма по-ранен запис срещу него.
    expect(plan.find(p => p.id === 'dia_long')).toBeUndefined();
    expect(plan.find(p => p.id === 'dia_short')).toEqual({
      id: 'dia_short',
      relationships: [{ otherId: 'dia_long', relationship: 'opposing_active_signal', reason: 'opposite_direction_other_still_open_at_signal_time' }],
    });
  });

  it('planEarlyEntryCrossSymbolShadow - CHILLGUYUSDT/AINUSDT тип случай (две СЕПАРАТНИ, но ДОСТАТЪЧНО отдалечени, вече резолвирани episode-и) -> genuinely_new_impulse, НЕ флагва като конфликт', () => {
    const episodes = [
      { id: 'cg1', symbol: 'CHILLGUYUSDT', earlyEntry: { direction: 'long', at: now - 6 * 3600000 }, earlyEntryOutcome: { resolved: true, status: 'tp_reached', resolvedAt: now - 6 * 3600000 } },
      { id: 'cg2', symbol: 'CHILLGUYUSDT', earlyEntry: { direction: 'short', at: now }, earlyEntryOutcome: null },
    ];
    const plan = planEarlyEntryCrossSymbolShadow(episodes);
    expect(plan.find(p => p.id === 'cg2').relationships[0].relationship).toBe('genuinely_new_impulse');
  });

  it('sweepEarlyEntryCrossSymbolShadow - пълна интеграция, DIAUSDT случай - пише earlyEntryCrossSymbolShadow САМО на по-късния (SHORT) episode, флагва opposing_active_signal, НУЛЕВ fetch (чете само вече заредени episode-и)', async () => {
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]),
      [todayKey]: JSON.stringify(['dia_long', 'dia_short']),
      'mrepisode:dia_long': JSON.stringify({
        id: 'dia_long', symbol: 'DIAUSDT',
        earlyEntry: { direction: 'long', at: now - 2 * 60000 }, earlyEntryOutcome: null,
      }),
      'mrepisode:dia_short': JSON.stringify({
        id: 'dia_short', symbol: 'DIAUSDT',
        earlyEntry: { direction: 'short', at: now }, earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv };
    let fetchCalled = false;
    const origFetchLocal = global.fetch;
    global.fetch = async () => { fetchCalled = true; return { ok: true, status: 200, text: async () => '[]' }; };
    const result = await sweepEarlyEntryCrossSymbolShadow(env, now);
    global.fetch = origFetchLocal;
    expect(fetchCalled).toBe(false); // чисто диагностично, нулев нов мрежови разход
    expect(result.flagged).toBe(1);
    const longAfter = JSON.parse(await kv.get('mrepisode:dia_long'));
    expect(longAfter.earlyEntryCrossSymbolShadow).toBeUndefined(); // по-ранният НЕ се анотира - няма по-ранен конфликт срещу него
    const shortAfter = JSON.parse(await kv.get('mrepisode:dia_short'));
    expect(shortAfter.earlyEntryCrossSymbolShadow.relationships).toEqual([
      { otherId: 'dia_long', relationship: 'opposing_active_signal', reason: 'opposite_direction_other_still_open_at_signal_time' },
    ]);
  });

  // ПОПРАВКА (26.12.2026, собственикът провери преди deploy) - "Cross-symbol
  // сравнява целия JSON с checkedAt:now, което води до повторен запис дори
  // при непроменени relationships." - вторият тик, БЕЗ никаква промяна в
  // данните, НЕ трябва да пренапише episode-а.
  it('sweepEarlyEntryCrossSymbolShadow - втори тик БЕЗ промяна в relationships -> нулев допълнителен save (записва само при смислена промяна)', async () => {
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]),
      [todayKey]: JSON.stringify(['dia_long2', 'dia_short2']),
      'mrepisode:dia_long2': JSON.stringify({
        id: 'dia_long2', symbol: 'DIA2USDT',
        earlyEntry: { direction: 'long', at: now - 2 * 60000 }, earlyEntryOutcome: null,
      }),
      'mrepisode:dia_short2': JSON.stringify({
        id: 'dia_short2', symbol: 'DIA2USDT',
        earlyEntry: { direction: 'short', at: now }, earlyEntryOutcome: null,
      }),
    });
    const env = { ALERT_STATE: kv };
    const first = await sweepEarlyEntryCrossSymbolShadow(env, now);
    expect(first.annotated).toBe(1);
    const afterFirst = JSON.parse(await kv.get('mrepisode:dia_short2'));
    const checkedAtAfterFirst = afterFirst.earlyEntryCrossSymbolShadow.checkedAt;
    // Втори тик, достатъчно по-късно да мине throttle-а, БЕЗ никаква
    // промяна в епизодите - relationships остават идентични.
    const second = await sweepEarlyEntryCrossSymbolShadow(env, now + 21 * 60000); // над established 20-мин throttle интервала
    expect(second.annotated).toBe(0); // нулев save - честна проверка само на relationships, не на целия обект с нов checkedAt
    const afterSecond = JSON.parse(await kv.get('mrepisode:dia_short2'));
    expect(afterSecond.earlyEntryCrossSymbolShadow.checkedAt).toBe(checkedAtAfterFirst); // checkedAt НЕ е обновен - нищо не е презаписано
  });

  it('sweepEarlyEntryCrossSymbolShadow - символ с ЕДИНСТВЕН earlyEntry запис -> нулев cross-episode риск по дефиниция, нищо не се анотира', async () => {
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrpool': JSON.stringify([]),
      [todayKey]: JSON.stringify(['solo1']),
      'mrepisode:solo1': JSON.stringify({ id: 'solo1', symbol: 'SOLOUSDT', earlyEntry: { direction: 'long', at: now }, earlyEntryOutcome: null }),
    });
    const result = await sweepEarlyEntryCrossSymbolShadow({ ALERT_STATE: kv }, now);
    expect(result.annotated).toBe(0);
    expect(result.flagged).toBe(0);
  });

  it('throttle - повторен sweep веднага след предходния е skipped (not_due)', async () => {
    const kv = makeKv({ 'mrpool': JSON.stringify([]) });
    const env = { ALERT_STATE: kv };
    const first = await sweepEarlyEntryCrossSymbolShadow(env, now);
    expect(first.skipped).toBeUndefined();
    const second = await sweepEarlyEntryCrossSymbolShadow(env, now + 1000);
    expect(second).toEqual({ skipped: 'not_due' });
  });

  it('липсва env.ALERT_STATE -> безопасно skipped, никога не хвърля', async () => {
    const result = await sweepEarlyEntryCrossSymbolShadow({}, now);
    expect(result).toEqual({ skipped: 'no_kv' });
  });
});

// ПОТЕНЦИАЛ СЛЕД TP/SL (26.12.2026, собственикът одобри workstream 2) -
// "Измервай 30/60/120/360 минути след първото докосване. Не отчитай
// незавършен хоризонт като пълен."
describe('(I) EARLY ENTRY потенциал след TP/SL - 30/60/120/360м excursion (26.12.2026, workstream 2)', () => {
  const now = Date.now();
  const MR_EPISODE_DAY_INDEX_PREFIX = 'mrepdayidx:';

  it('calcPostTouchExcursion - LONG, достатъчно свещи за ВСИЧКИ 4 хоризонта -> всеки хоризонт пресметнат, tpReachedWithinHorizon вярно, beyondTouchLevel спрямо TP', () => {
    const firstHitAt = now;
    const candles = [];
    for (let i = 0; i <= 72; i++) candles.push({ openTime: firstHitAt + i * 300000, high: 112, low: 90, close: 105 });
    const horizons = calcPostTouchExcursion({ direction: 'long', entryPrice: 100, sl: 90, tp: 110, touchPrice: 110, candles, firstHitAt });
    // touchPct = (110-100)/100*100 = 10, riskPct = (100-90)/100*100 = 10
    expect(horizons[30]).toEqual({ maxFavorablePct: 12, maxAdversePct: 10, closeAtHorizonPct: 5, tpReachedWithinHorizon: true, beyondTouchLevelPct: 2, beyondTouchLevelR: 0.2 });
    expect(horizons[360]).toEqual({ maxFavorablePct: 12, maxAdversePct: 10, closeAtHorizonPct: 5, tpReachedWithinHorizon: true, beyondTouchLevelPct: 2, beyondTouchLevelR: 0.2 });
  });

  it('calcPostTouchExcursion - недостатъчна свещна дълбочина за по-дългите хоризонти -> честно null, НЕ фабрикувана стойност', () => {
    const firstHitAt = now;
    const candles = [];
    for (let i = 0; i <= 19; i++) candles.push({ openTime: firstHitAt + i * 300000, high: 112, low: 90, close: 105 }); // само 20 свещи = 95 мин покритие
    const horizons = calcPostTouchExcursion({ direction: 'long', entryPrice: 100, tp: 110, candles, firstHitAt });
    expect(horizons[30]).not.toBeNull();
    expect(horizons[60]).not.toBeNull();
    expect(horizons[120]).toBeNull(); // нужни 24 свещи напред, имаме само 20
    expect(horizons[360]).toBeNull();
  });

  // ПОПРАВКА (26.12.2026, независима проверка на собственика, преди deploy) -
  // "calcPostTouchExcursion използва startIdx + candlesNeeded и включва и
  // крайната свещ. За 30 минути това са 7 вместо 6 петминутни свещи. Тест с
  // екстремум в седмата свещ го отчита неправилно като част от 30-минутния
  // хоризонт." - точно тоя сценарий: екстремум (high=130) точно в 7-та свещ
  // СЛЕД докосването - трябва да НЕ влиза в 30-мин (6-свещен) прозорец, но
  // ДА влиза в 360-мин прозореца (който обхваща и нея).
  it('calcPostTouchExcursion - РЕГРЕСИЯ: екстремум в 7-та свещ след докосването НЕ влиза в 30-мин (6-свещен) прозорец, но влиза в 360-мин', () => {
    const firstHitAt = now;
    const candles = [];
    // Самата ТОЧКА НА ДОКОСВАНЕ (i=0) - умишлено екстремна (200), трябва да е
    // ИЗКЛЮЧЕНА от всички пост-докосване прозорци ("не включвай неизвестната
    // последователност вътре в свещта на докосването").
    candles.push({ openTime: firstHitAt, high: 200, low: 10, close: 150 });
    for (let i = 1; i <= 72; i++) {
      // 7-мата свещ СЛЕД докосването (i=7) - екстремум 130, извън 30-мин (6-свещен) прозорец.
      const high = i === 7 ? 130 : 112;
      candles.push({ openTime: firstHitAt + i * 300000, high, low: 98, close: 105 });
    }
    const horizons = calcPostTouchExcursion({ direction: 'long', entryPrice: 100, sl: 90, tp: 110, touchPrice: 110, candles, firstHitAt });
    expect(horizons[30].maxFavorablePct).toBe(12); // НЕ 30 (130-100)/100*100 - 7-мата свещ е извън прозореца
    expect(horizons[360].maxFavorablePct).toBe(30); // 360-мин прозорецът Я ОБХВАЩА - (130-100)/100*100
  });

  // "Втори тест: липсват 10 минути от свещната история, но функцията пак
  // връща завършен 360-минутен резултат... Проверявай timestamps,
  // непрекъснатост и реален край на хоризонта."
  it('calcPostTouchExcursion - РЕГРЕСИЯ: 10-минутна дупка в свещната история (2 липсващи 5м свещи) ВЪТРЕ в 360-мин прозореца -> честен null, НЕ "завършен" резултат; по-късите хоризонти (без дупката) остават валидни', () => {
    const firstHitAt = now;
    const candles = [];
    candles.push({ openTime: firstHitAt, high: 200, low: 10, close: 150 }); // touch свещ, изключена
    let t = firstHitAt;
    for (let i = 1; i <= 72; i++) {
      if (i === 51) t += 2 * 300000; // "липсват 10 минути" - прескачаме 2 свещи тук, веригата продължава от нов anchor
      t += 300000;
      candles.push({ openTime: t, high: 112, low: 98, close: 105 });
    }
    const horizons = calcPostTouchExcursion({ direction: 'long', entryPrice: 100, sl: 90, tp: 110, touchPrice: 110, candles, firstHitAt });
    expect(horizons[30]).not.toBeNull(); // прозорецът (свещи 1-6) е ПРЕДИ дупката - непрекъснат
    expect(horizons[120]).not.toBeNull(); // прозорецът (свещи 1-24) е ПРЕДИ дупката - непрекъснат
    expect(horizons[360]).toBeNull(); // 360-мин прозорецът ОБХВАЩА дупката при свещ 51 - честно null, НЕ фабрикуван "пълен" резултат
  });

  it('planEarlyEntryExcursionQueueDiscovery - само РЕАЛНО докоснати (tp_reached/invalidation_breached/sl_breached_needs_reassessment), не unconfirmed/expired/unknown/вече пълни/вече в опашката', () => {
    const episodes = [
      { id: 'tp1', symbol: 'TPUSDT', earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt: now } },
      { id: 'sl1', symbol: 'SLUSDT', earlyEntryOutcome: { resolved: true, status: 'invalidation_breached', firstHitAt: now } },
      { id: 'unconf1', symbol: 'UNCUSDT', earlyEntryOutcome: { resolved: true, status: 'unconfirmed_sequence', firstHitAt: now } },
      { id: 'exp1', symbol: 'EXPUSDT', earlyEntryOutcome: { resolved: true, status: 'horizon_expired_no_touch', firstHitAt: null } },
      { id: 'unk1', symbol: 'UNKUSDT', earlyEntryOutcome: { resolved: true, status: 'unknown', firstHitAt: null } },
      { id: 'active1', symbol: 'ACTUSDT', earlyEntryOutcome: null },
      { id: 'done1', symbol: 'DONEUSDT', earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt: now }, earlyEntryExcursion: { complete: true } },
      { id: 'queued1', symbol: 'QUSDT', earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt: now } },
    ];
    const discovered = planEarlyEntryExcursionQueueDiscovery(episodes, new Set(['queued1']));
    expect(discovered.map((d) => d.id)).toEqual(['tp1', 'sl1']);
  });

  // ПОПРАВКА (27.12.2026, т.5) - прагът вече е НАЙ-КЪСИЯТ хоризонт (30м), не
  // най-дългият (360м) - за да опитваме/записваме 30/60/120-мин резултатите
  // възможно най-рано, вместо да чакаме цели 6ч (виж resolveEarlyEntryExcursion/
  // частичния запис). Базата е touchCloseAt = firstHitAt + V2_CANDLE_SPAN_MS
  // (краят на touch свещта, не нейното начало) - due праг е 30м СЛЕД това.
  it('planEarlyEntryExcursionQueueProcessing - due прагът е НАЙ-КЪСИЯТ хоризонт (30м) от touchCloseAt, не пълните 360м - най-старите първи', () => {
    const queueItems = [
      { id: 'reallyTooNew', symbol: 'NEWUSDT', firstHitAt: now - 20 * 60000, attempts: 0 }, // 20м+5м=25м < 30м - дори най-късият хоризонт още не е готов
      { id: 'tooNew', symbol: 'NEW2USDT', firstHitAt: now - 100 * 60000, attempts: 0 }, // 100м > 30м - ВЕЧЕ due (старата версия изискваше >=360м)
      { id: 'due1', symbol: 'DUE1USDT', firstHitAt: now - 500 * 60000, attempts: 0 },
      { id: 'due2older', symbol: 'DUE2USDT', firstHitAt: now - 800 * 60000, attempts: 0 },
    ];
    const toProcess = planEarlyEntryExcursionQueueProcessing(queueItems, now, 5);
    expect(toProcess.map((i) => i.id)).toEqual(['due2older', 'due1', 'tooNew']);
  });

  // ПОПРАВКА (27.12.2026, четвърта независима проверка, преди deploy) -
  // "планирай excursion заявките при следващия незавършен хоризонт, вместо
  // да теглиш същите свещи на всеки 20 мин без нов резултат." item.nextDueAt
  // (веднъж вече напреднал до 60м - виж resolveEarlyEntryExcursion/sweep-а)
  // прицелва ТОЧНО следващия липсващ хоризонт (120м), не прави item due на
  // всеки следващ тик само защото 30м прагът отдавна е минал.
  it('planEarlyEntryExcursionQueueProcessing - item с nextDueAt (вече напреднал до 60м, целящ 120м) НЕ е due преждевременно, дори старият МИН-хоризонт праг (30м) отдавна да е минал', () => {
    const firstHitAt = now - 65 * 60000;
    const queueItems = [
      // 65м от firstHitAt - старият МИН-хоризонт (30м) праг отдавна е минал, НО nextDueAt (120м от touchCloseAt) все още не.
      { id: 'scheduled120', symbol: 'SCHEDUSDT', firstHitAt, attempts: 0, nextDueAt: firstHitAt + 5 * 60000 + 120 * 60000 },
      { id: 'legacyNoNextDueAt', symbol: 'LEGACYUSDT', firstHitAt, attempts: 0 }, // старо queue item БЕЗ nextDueAt - established fallback формула (30м праг) все още важи
    ];
    const toProcess = planEarlyEntryExcursionQueueProcessing(queueItems, now, 5);
    expect(toProcess.map((i) => i.id)).toEqual(['legacyNoNextDueAt']); // САМО legacy item-ът (fallback due), НЕ scheduled120 (все още чака 120м прага)
  });

  // "Сортирането само по възраст може да задържи първите пет неуспешни
  // записи... Нужни са справедливо редуване и ограничени опити и при
  // exception." - СЪЩАТА поправка като при planEarlyEntryOutcomeQueueProcessing.
  it('planEarlyEntryExcursionQueueProcessing - "справедлива ротация": по-малко опитани печелят реда пред многократно неуспешен, но по-стар запис', () => {
    const queueItems = [
      { id: 'veryOldStuck', symbol: 'STUCKUSDT', firstHitAt: now - 800 * 60000, attempts: 10 },
      { id: 'freshDue', symbol: 'FRESHUSDT', firstHitAt: now - 400 * 60000, attempts: 0 },
      { id: 'onceAttempted', symbol: 'ONCEUSDT', firstHitAt: now - 500 * 60000, attempts: 1 },
    ];
    const toProcess = planEarlyEntryExcursionQueueProcessing(queueItems, now, 2);
    expect(toProcess.map((i) => i.id)).toEqual(['freshDue', 'onceAttempted']);
  });

  it('sweepEarlyEntryExcursionShadow - пълна интеграция, TP first случай -> episode.earlyEntryExcursion.complete=true с всички 4 хоризонта', async () => {
    const entryAt = now - 460 * 60000;
    const firstHitAt = now - 400 * 60000; // вече отвъд пълния 360м хоризонт
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      [todayKey]: JSON.stringify(['ep_exc1']),
      'mrepisode:ep_exc1': JSON.stringify({
        id: 'ep_exc1', symbol: 'EXCUSDT',
        earlyEntry: { direction: 'long', entryPrice: 100, tp: 110, sl: 90, at: entryAt },
        earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt },
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      if (!u.includes('interval=5m')) return { ok: true, status: 200, text: async () => '[]' };
      const k5 = [];
      for (let i = -4; i <= 76; i++) k5.push([firstHitAt + i * 300000, '100', '112', '90', '105', '10']);
      k5.push([firstHitAt + 77 * 300000, '100', '101', '99', '100', '10']); // незатворена последна, отрязва се
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    const result = await sweepEarlyEntryExcursionShadow(env, now);
    global.fetch = origFetchLocal;
    expect(result.completed).toBe(1);
    const updated = JSON.parse(await kv.get('mrepisode:ep_exc1'));
    expect(updated.earlyEntryExcursion.complete).toBe(true);
    expect(updated.earlyEntryExcursion.reliable).toBe(true);
    expect(updated.earlyEntryExcursion.horizons[360].tpReachedWithinHorizon).toBe(true);
  });

  // "Същият риск съществува при късно разрешен outcome за excursion." -
  // СЪЩИЯТ periodic full-rescan механизъм (т.3), сега доказан и за
  // excursion опашката: episode, чиито ден-бъкет (от момента на ENTRY, 36ч
  // назад - различен календарен ден) вече е извън чисто инкременталния
  // discoverySince прозорец към момента, в който outcome-ът му реално се
  // докосва/резолвира - само periodic full-rescan (не чистата инкрементална
  // стъпка) го намира.
  it('sweepEarlyEntryExcursionShadow - periodic full-rescan намира episode с докоснат outcome на ден-бъкет извън инкременталния прозорец (огледално на outcome опашката, т.3)', async () => {
    const priorDayTs = now - 36 * 3600000; // гарантирано различен календарен ден от "now"
    const priorDayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(priorDayTs).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      [priorDayKey]: JSON.stringify(['ep_exc_demoted']),
      'mrepisode:ep_exc_demoted': JSON.stringify({
        id: 'ep_exc_demoted', symbol: 'EXCDEMOUSDT',
        earlyEntry: { direction: 'long', entryPrice: 100, tp: 110, sl: 90, at: priorDayTs },
        earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt: priorDayTs },
      }),
      // Симулира предходен sweep, вече минал точно СЕГА (lastDiscoveryAt=
      // lastFullRescanAt=now), БЕЗ да е видял тоя запис (outcome-ът му се е
      // докоснал/резолвирал точно след тая сверка).
      'earlyentryexcursionqueue': JSON.stringify({ items: [], lastDiscoveryAt: now, lastFullRescanAt: now }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, text: async () => '[]' });

    // Тик 2 (21мин по-късно, над throttle-а, под 6ч full-rescan интервала) -
    // чисто инкрементален discoverySince ("днес" само) - НЕ вижда вчерашния
    // ден-бъкет.
    const tick2 = await sweepEarlyEntryExcursionShadow(env, now + 21 * 60000);
    expect(tick2.discovered).toBe(0);

    // Тик 3 - над 6ч от последния full-rescan -> периодичен пълен 48ч
    // backfill -> вчерашният ден-бъкет се преглежда -> намира се.
    const tick3 = await sweepEarlyEntryExcursionShadow(env, now + 6 * 3600000 + 21 * 60000);
    global.fetch = origFetchLocal;
    expect(tick3.discovered).toBe(1);
  });

  // "exception пътят не увеличава attempts" - СЪЩАТА поправка като при
  // sweepOrphanedEarlyEntryOutcomes, сега за excursion опашката.
  it('sweepEarlyEntryExcursionShadow - exception от resolveEarlyEntryExcursion (И трите fallback източника отказват) все пак УВЕЛИЧАВА item.attempts', async () => {
    const entryAt = now - 460 * 60000;
    const firstHitAt = now - 400 * 60000;
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      [todayKey]: JSON.stringify(['ep_exc_throws']),
      'mrepisode:ep_exc_throws': JSON.stringify({
        id: 'ep_exc_throws', symbol: 'EXCTHROWSUSDT',
        earlyEntry: { direction: 'long', entryPrice: 100, tp: 110, sl: 90, at: entryAt },
        earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt },
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: false, status: 500, text: async () => 'err', json: async () => ({}) });
    const result = await sweepEarlyEntryExcursionShadow(env, now);
    global.fetch = origFetchLocal;
    expect(result.checked).toBe(1);
    const queueAfter = await loadEarlyEntryExcursionQueue(env);
    const item = queueAfter.items.find((i) => i.id === 'ep_exc_throws');
    expect(item).toBeDefined();
    expect(item.attempts).toBe(1); // НЕ 0
  });

  it('ограничени повторни опити - ПОСТОЯННО недостатъчна свещна дълбочина -> терминално reliable:false след EARLY_ENTRY_EXCURSION_MAX_ATTEMPTS опити', async () => {
    const entryAt = now - 460 * 60000;
    const firstHitAt = now - 400 * 60000;
    const todayKey = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      [todayKey]: JSON.stringify(['ep_exc2']),
      'mrepisode:ep_exc2': JSON.stringify({
        id: 'ep_exc2', symbol: 'EXC2USDT',
        earlyEntry: { direction: 'long', entryPrice: 100, tp: 110, sl: 90, at: entryAt },
        earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt },
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      if (!u.includes('interval=5m')) return { ok: true, status: 200, text: async () => '[]' };
      // само 5 свещи от firstHitAt нататък - никога не стига 360м хоризонта
      const k5 = Array.from({ length: 6 }, (_, i) => [firstHitAt + i * 300000, '100', '101', '99', '100', '10']);
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };
    let tick = now, last;
    for (let i = 0; i < 15; i++) {
      last = await sweepEarlyEntryExcursionShadow(env, tick);
      tick += 21 * 60000;
    }
    global.fetch = origFetchLocal;
    expect(last.markedUnreliable).toBe(1);
    const updated = JSON.parse(await kv.get('mrepisode:ep_exc2'));
    expect(updated.earlyEntryExcursion).toEqual({ complete: true, reliable: false, reason: 'insufficient_candle_depth_after_retries', computedAt: tick - 21 * 60000, horizons: null });
    const queueAfter = await loadEarlyEntryExcursionQueue(env);
    expect(queueAfter.items.find((i) => i.id === 'ep_exc2')).toBeUndefined();
  });

  // ПОПРАВКА (27.12.2026, трета независима проверка, преди deploy, т.5) -
  // "Post-touch: първите 30/60/120 мин не се записват, докато не завършат
  // пълните 360 мин. При провал на дългия хоризонт се губят и по-късите
  // валидни резултати. Отчитай ги независимо." Фикстура, при която 30м/60м
  // СТАВАТ готови (достатъчно свещи), но 120м/360м НИКОГА (fetch винаги
  // връща СЪЩИЯ ограничен брой свещи) - доказва: (a) честен ЧАСТИЧЕН запис
  // веднага щом 30м/60м станат готови, БЕЗ да чака 360м; (b) частичният
  // прогрес НЕ харчи MAX_ATTEMPTS бюджет; (c) при финален отказ (120м/360м
  // никога не стигат), вече записаните 30м/60м резултати СЕ ЗАПАЗВАТ, не се
  // трият само защото по-дългите хоризонти никога не стигнаха.
  it('частичен прогрес (30м/60м готови, 120м/360м никога) - записва се ЧЕСТНО частично веднага, запазва се дори след терминален отказ, БЕЗ да харчи опити докато напредва', async () => {
    const entryAt = now - 460 * 60000;
    const firstHitAt = now - 400 * 60000; // 400м от входа, вече отвъд 360м хоризонта за due-гейта
    const todayKey2 = `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(now).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      [todayKey2]: JSON.stringify(['ep_partial']),
      'mrepisode:ep_partial': JSON.stringify({
        id: 'ep_partial', symbol: 'PARTIALUSDT',
        earlyEntry: { direction: 'long', entryPrice: 100, tp: 110, sl: 90, at: entryAt },
        earlyEntryOutcome: { resolved: true, status: 'tp_reached', firstHitAt },
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal2 = global.fetch;
    global.fetch = async (url) => {
      const u = String(url);
      if (!u.includes('interval=5m')) return { ok: true, status: 200, text: async () => '[]' };
      // touch свещ + 14 свещи след нея (70м) - стига за 30м(6)/60м(12), НЕ за 120м(24)/360м(72). ВИНАГИ СЪЩИЯТ фиксиран брой - никога не напредва отвъд това.
      const k5 = Array.from({ length: 16 }, (_, i) => [firstHitAt + i * 300000, '100', '101', '99', '100', '10']);
      return { ok: true, status: 200, text: async () => JSON.stringify(k5) };
    };

    // Тик 1 - частичен прогрес (30м/60м стават готови) -> ЧЕСТЕН запис, complete:false, остава в опашката.
    const partialTick1 = await sweepEarlyEntryExcursionShadow(env, now);
    expect(partialTick1.completed).toBe(0);
    expect(partialTick1.markedUnreliable).toBe(0);
    let partialSaved = JSON.parse(await kv.get('mrepisode:ep_partial'));
    expect(partialSaved.earlyEntryExcursion.complete).toBe(false);
    expect(partialSaved.earlyEntryExcursion.horizons[30]).not.toBeNull();
    expect(partialSaved.earlyEntryExcursion.horizons[60]).not.toBeNull();
    expect(partialSaved.earlyEntryExcursion.horizons[120]).toBeNull();
    expect(partialSaved.earlyEntryExcursion.horizons[360]).toBeNull();
    let queueAfterPartialTick1 = await loadEarlyEntryExcursionQueue(env);
    const itemAfterPartialTick1 = queueAfterPartialTick1.items.find((i) => i.id === 'ep_partial');
    expect(itemAfterPartialTick1).toBeDefined();
    expect(itemAfterPartialTick1.attempts ?? 0).toBe(0); // частичен прогрес - НЕ брои опит

    // Следващи тикове - СЪЩОТО (вече записано) 30м/60м, 120м/360м НИКОГА не
    // стигат -> "нищо ново" от тук нататък -> ВЕЧЕ брои опити.
    let partialTick = now + 21 * 60000, lastPartial;
    for (let i = 0; i < 15; i++) {
      lastPartial = await sweepEarlyEntryExcursionShadow(env, partialTick);
      partialTick += 21 * 60000;
    }
    global.fetch = origFetchLocal2;
    expect(lastPartial.markedUnreliable).toBe(1);
    const finalState = JSON.parse(await kv.get('mrepisode:ep_partial'));
    expect(finalState.earlyEntryExcursion.complete).toBe(true);
    expect(finalState.earlyEntryExcursion.reliable).toBe(false);
    expect(finalState.earlyEntryExcursion.reason).toBe('insufficient_candle_depth_after_retries');
    // КЛЮЧОВА проверка - 30м/60м резултатите, вече натрупани ПРЕДИ отказа, СЕ ЗАПАЗВАТ.
    expect(finalState.earlyEntryExcursion.horizons[30]).not.toBeNull();
    expect(finalState.earlyEntryExcursion.horizons[60]).not.toBeNull();
    expect(finalState.earlyEntryExcursion.horizons[120]).toBeNull();
    const queueAfterFinal = await loadEarlyEntryExcursionQueue(env);
    expect(queueAfterFinal.items.find((i) => i.id === 'ep_partial')).toBeUndefined();
  });

  it('throttle - повторен sweep веднага след предходния е skipped (not_due)', async () => {
    const kv = makeKv({});
    const env = { ALERT_STATE: kv };
    const first = await sweepEarlyEntryExcursionShadow(env, now);
    expect(first.skipped).toBeUndefined();
    const second = await sweepEarlyEntryExcursionShadow(env, now + 1000);
    expect(second).toEqual({ skipped: 'not_due' });
  });

  it('липсва env.ALERT_STATE -> безопасно skipped, никога не хвърля', async () => {
    const result = await sweepEarlyEntryExcursionShadow({}, now);
    expect(result).toEqual({ skipped: 'no_kv' });
  });
});

// ЗАЩИТЕН READ-ONLY АНАЛИТИЧЕН ENDPOINT (26.12.2026, собственикът одобри
// workstream 3 - "защитен read-only endpoint... с контрол на достъпа,
// обхвата и броя заявки. Преди активиране представи количествена оценка
// на API/KV разхода. Binance може да служи като отделен аналитичен
// източник, но не като доказателство за MEXC изпълнение.")
describe('(J) /analytics-candles - validateAnalyticsCandlesParams/checkAndIncrementAnalyticsCandlesRate/fetchAnalyticsCandles (26.12.2026, workstream 3)', () => {
  it('validateAnalyticsCandlesParams - липсващ/невалиден symbol -> ok:false', () => {
    expect(validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles')).ok).toBe(false);
    expect(validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=BTC')).ok).toBe(false);
  });
  it('validateAnalyticsCandlesParams - невалиден interval/source -> ok:false', () => {
    expect(validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=BTCUSDT&interval=1m')).ok).toBe(false);
    expect(validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=BTCUSDT&source=bogus')).ok).toBe(false);
  });
  it('validateAnalyticsCandlesParams - валидни параметри, default-и (interval=5m, source=mexcFutures, limit=200, since/until null), limit КЛАМПНАТ до ANALYTICS_CANDLES_MAX_LIMIT', () => {
    const r1 = validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=btcusdt'));
    expect(r1).toEqual({ ok: true, params: { symbol: 'BTCUSDT', interval: '5m', source: 'mexcFutures', limit: 200, since: null, until: null } });
    const r2 = validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=BTCUSDT&limit=99999'));
    expect(r2.params.limit).toBe(1000);
  });
  // "Липсват и параметри за конкретен исторически времеви прозорец" -
  // (26.12.2026, собственикът провери преди deploy)
  it('validateAnalyticsCandlesParams - since/until валидни ms timestamps, подават се в params', () => {
    const r = validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=BTCUSDT&since=1000&until=2000'));
    expect(r).toEqual({ ok: true, params: { symbol: 'BTCUSDT', interval: '5m', source: 'mexcFutures', limit: 200, since: 1000, until: 2000 } });
  });
  it('validateAnalyticsCandlesParams - невалиден since/until -> ok:false', () => {
    expect(validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=BTCUSDT&since=abc')).ok).toBe(false);
    expect(validateAnalyticsCandlesParams(new URL('https://w.mock/analytics-candles?symbol=BTCUSDT&until=xyz')).ok).toBe(false);
  });
  it('fetchAnalyticsCandles - since/until филтрират върху вече фетчнатите свещи (пост-филтър, не нов fetch параметър)', async () => {
    const env = {};
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, json: async () => ({ success: true, data: { time: [100, 200, 300, 400], realOpen: ['1', '1', '1', '1'], realHigh: ['2', '2', '2', '2'], realLow: ['0', '0', '0', '0'], realClose: ['1', '1', '1', '1'], vol: ['1', '1', '1', '1'] } }) });
    const klines = await fetchAnalyticsCandles(env, { symbol: 'BTCUSDT', interval: '5m', limit: 10, source: 'mexcFutures', since: 150000, until: 350000 });
    global.fetch = origFetchLocal;
    expect(klines.map((k) => k[0])).toEqual([200000, 300000]); // MEXC futures timestamps идват в секунди -> *1000 вътре във fetchMexcFuturesKlinesRaw
  });
  it('fetchAnalyticsCandles - source:binanceAnalyticalOnly вика СЪЩИЯ established RELAY път (fetchKlinesWorker), НЕ MEXC', async () => {
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const origFetchLocal = global.fetch;
    let calledUrl = null;
    global.fetch = async (u) => { calledUrl = String(u); return { ok: true, text: async () => '[[1,"1","2","0","1","1"]]' }; };
    const klines = await fetchAnalyticsCandles(env, { symbol: 'BTCUSDT', interval: '5m', limit: 10, source: 'binanceAnalyticalOnly' });
    global.fetch = origFetchLocal;
    expect(calledUrl).toContain('relay.test');
    expect(klines).toEqual([[1, '1', '2', '0', '1', '1']]);
  });
  it('checkAndIncrementAnalyticsCandlesRate - уважава часовия ANALYTICS_CANDLES_RATE_LIMIT_PER_HOUR таван, после allowed:false', async () => {
    const kv = makeKv({});
    const env = { ALERT_STATE: kv };
    const now = Date.now();
    let last;
    for (let i = 0; i < ANALYTICS_CANDLES_RATE_LIMIT_PER_HOUR; i++) last = await checkAndIncrementAnalyticsCandlesRate(env, now);
    expect(last.allowed).toBe(true);
    expect(last.remaining).toBe(0);
    const overLimit = await checkAndIncrementAnalyticsCandlesRate(env, now);
    expect(overLimit).toEqual({ allowed: false, remaining: 0 });
  });
});

describe('/analytics-candles - route (26.12.2026, workstream 3)', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/analytics-candles${qs}`), env, { waitUntil() {} });
  const mexcFuturesFetchMock = async (url) => {
    const u = String(url);
    if (u.includes('/contract/kline/')) {
      return {
        ok: true,
        json: async () => ({ success: true, data: { time: [1000, 1300], realOpen: ['1', '1'], realHigh: ['2', '2'], realLow: ['0', '0'], realClose: ['1.5', '1.5'], vol: ['9', '9'] } }),
      };
    }
    return { ok: true, text: async () => '[]' };
  };

  it('без token -> 401', async () => {
    const res = await call('?symbol=BTCUSDT', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(401);
  });
  it('грешен token -> 401', async () => {
    const res = await call('?symbol=BTCUSDT&token=wrong', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(401);
  });
  it('невалиден symbol -> 400', async () => {
    const res = await call('?symbol=BTC&token=tok', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(400);
  });
  it('валидна заявка, source=mexcFutures (default) -> 200, честно sourceNote БЕЗ MEXC изпълнение claim за Binance', async () => {
    const origFetchLocal = global.fetch;
    global.fetch = mexcFuturesFetchMock;
    const res = await call('?symbol=BTCUSDT&token=tok', { ALERT_STATE: makeKv({}), TELEMETRY_TOKEN: 'tok' });
    global.fetch = origFetchLocal;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('mexcFutures');
    expect(body.candles.length).toBe(2);
    expect(body.sourceNote).toContain('MEXC Futures контракт');
    expect(body.requestsRemainingThisHour).toBe(ANALYTICS_CANDLES_RATE_LIMIT_PER_HOUR - 1);
  });
  it('source=binanceAnalyticalOnly -> sourceNote изрично предупреждава, НЕ доказателство за MEXC изпълнение', async () => {
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, text: async () => '[[1,"1","2","0","1","1"]]' });
    const res = await call('?symbol=BTCUSDT&source=binanceAnalyticalOnly&token=tok', { ALERT_STATE: makeKv({}), TELEMETRY_TOKEN: 'tok', RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'rtok' });
    global.fetch = origFetchLocal;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sourceNote).toContain('НЕ доказателство за MEXC изпълнение');
  });
  // ПОПРАВКА (26.12.2026, собственикът провери преди deploy) - "При
  // source=mexcSpot route също връща текста 'Същия MEXC Futures контракт'.
  // Това е невярно. Разграничи MEXC Futures, MEXC Spot и Binance."
  it('source=mexcSpot -> sourceNote РАЗГРАНИЧАВА Spot от Futures, НЕ твърди "Същия MEXC Futures контракт"', async () => {
    const origFetchLocal = global.fetch;
    global.fetch = async () => ({ ok: true, json: async () => [[1000, '1', '2', '0', '1.5', '9']] });
    const res = await call('?symbol=BTCUSDT&source=mexcSpot&token=tok', { ALERT_STATE: makeKv({}), TELEMETRY_TOKEN: 'tok' });
    global.fetch = origFetchLocal;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sourceNote).toContain('MEXC SPOT');
    expect(body.sourceNote).not.toContain('Същия MEXC Futures контракт');
  });
  it('часовият rate limit изчерпан -> 429', async () => {
    const kv = makeKv({});
    const env = { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' };
    const now = Date.now();
    const hourBucket = Math.floor(now / 3600000);
    await kv.put(`analyticscandlesrate:${hourBucket}`, String(ANALYTICS_CANDLES_RATE_LIMIT_PER_HOUR));
    const origFetchLocal = global.fetch;
    global.fetch = mexcFuturesFetchMock;
    const res = await call('?symbol=BTCUSDT&token=tok', env);
    global.fetch = origFetchLocal;
    expect(res.status).toBe(429);
  });
});
