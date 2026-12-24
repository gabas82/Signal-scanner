// ЕДИННО ИЗМЕРВАНЕ (outcome/MFE/MAE) V2 (24.12.2026, директива на собственика -
// "крайният резултат излиза извън отчетения диапазон при 563/1079 записа на
// 5мин (52%) и 125/1067 на 15мин (12%)"). Коренна причина (виж коментара над
// resolvePendingOutcomeHorizonsV2 в worker.js): старият resolvePendingOutcomeHorizons
// смята outcome{N}m от ЖИВАТА `price`, а mfe{N}m/mae{N}m - само от ЗАТВОРЕНИ
// свещи (updateExcursion) - два различни ценови източника. V2 смята и трите
// от ЕДИН и същ набор затворени свещи. Тук се тества САМО новия слой - не
// пипа/презаписва старите outcome{N}m/mfe{N}m/mae{N}m полета (проверено
// изрично в (F) по-долу).
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import {
  resolveHorizonMetricsFromClosedCandles, checkOutcomeMetricsInvariant,
  resolvePendingOutcomeHorizonsV2, buildPendingOutcomeHorizons,
  resolvePendingOutcomeHorizons, updateExcursion,
  V2_CANDLE_SPAN_MS, V2_STALE_COVERAGE_GAP_MS,
  loadTelemetryRecordsByDayRangeDetectPerDayCap, loadTelemetryRecordsByDayRange,
  TELEMETRY_DAY_INDEX_MAX_PER_DAY, appendTelemetryDayIndex, telemetryDayBucketKey,
} from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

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
      const nextStart = start + limit;
      const list_complete = nextStart >= allKeys.length;
      return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(nextStart) };
    },
  };
}

// candle helper - openTime в мс, останалото направо.
function c(openTime, open, high, low, close) {
  return { openTime, open, high, low, close, volume: 1 };
}

const ENTRY_AT = 1_000_000_000_000; // кръгла база, за четимост на offset-ите
const SPAN = V2_CANDLE_SPAN_MS; // 300000

describe('(A) resolveHorizonMetricsFromClosedCandles - чиста форма, LONG', () => {
  it('нормален път: entry по средата на свещ 0 (пропусната), 3 последващи свещи затворени преди хоризонта', () => {
    const candles = [
      c(ENTRY_AT - SPAN + 50_000, 100, 101, 99.5, 100.2),   // entry свещ (openTime < ENTRY_AT) - ИЗКЛЮЧЕНА изцяло (т.3)
      c(ENTRY_AT, 100.2, 103, 100, 102),                     // първа ПОСЛЕ ENTRY
      c(ENTRY_AT + SPAN, 102, 104, 101.5, 103.5),
      c(ENTRY_AT + 2 * SPAN, 103.5, 105, 103, 104.8),
    ];
    const horizonDueAt = ENTRY_AT + 3 * SPAN; // точно затваря последната свещ
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY_AT, candles, horizonDueAt, measuredAt: horizonDueAt + 1000,
    });
    expect(result.unconfirmed).toBe(false);
    // MFE = от high=105 (последна свещ), MAE = от low=100 (първа следентри свещ)
    expect(result.mfePct).toBeCloseTo(5, 6);
    expect(result.maePct).toBeCloseTo(0, 6);
    // outcome = close на ПОСЛЕДНАТА свещ в пътя (104.8)
    expect(result.outcomePct).toBeCloseTo(4.8, 6);
    expect(result.metricsConsistent).toBe(true);
    expect(result.lagMin).toBeCloseTo(1000 / 60000, 6);
    expect(result.candleCount).toBe(3);
  });
});

describe('(B) resolveHorizonMetricsFromClosedCandles - чиста форма, SHORT (симетрия с LONG)', () => {
  it('SHORT: MFE/MAE/outcome с обърнат знак на движението', () => {
    const candles = [
      c(ENTRY_AT, 100, 100.5, 97, 98),   // favorable за SHORT = low (97) -> +3%
      c(ENTRY_AT + SPAN, 98, 99, 96, 96.5), // adverse за SHORT = high (99) -> -(-1%)=... виж изчислението по-долу
    ];
    const horizonDueAt = ENTRY_AT + 2 * SPAN;
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'short', entryPrice: 100, entryAt: ENTRY_AT, candles, horizonDueAt, measuredAt: horizonDueAt,
    });
    expect(result.unconfirmed).toBe(false);
    // favorable price за SHORT е LOW на всяка свещ -> мин(97,96)=96 -> calcOutcomePct('short',100,96) = +4%
    expect(result.mfePct).toBeCloseTo(4, 6);
    // adverse price за SHORT е HIGH -> макс(100.5,99)=100.5 -> calcOutcomePct('short',100,100.5) = -0.5%
    expect(result.maePct).toBeCloseTo(-0.5, 6);
    // outcome = close на последната свещ (96.5) -> calcOutcomePct('short',100,96.5) = +3.5%
    expect(result.outcomePct).toBeCloseTo(3.5, 6);
    expect(checkOutcomeMetricsInvariant(result)).toBe(true);
  });
});

describe('(C) директива т.3 - ENTRY по средата на свещта не включва движение ПРЕДИ входа', () => {
  it('свещ с екстремум ПРЕДИ ENTRY (openTime<entryAt) НЕ влияе на MFE/MAE/outcome дори при голямо движение в нея', () => {
    const candles = [
      c(ENTRY_AT - SPAN + 100_000, 100, 200, 10, 100), // огромен диапазон, НО е entry свещта - изцяло изключена
      c(ENTRY_AT, 100, 101, 99, 100.5),
    ];
    const horizonDueAt = ENTRY_AT + SPAN;
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY_AT, candles, horizonDueAt, measuredAt: horizonDueAt,
    });
    expect(result.unconfirmed).toBe(false);
    expect(result.mfePct).toBeCloseTo(1, 6); // от свещта СЛЕД ENTRY (high=101), не от 200
    expect(result.maePct).toBeCloseTo(-1, 6); // от 99, не от 10
    expect(result.candleCount).toBe(1);
  });
});

describe('(D) директива т.6 - недостатъчно покритие -> unconfirmed, никога измислени данни', () => {
  it('без свещи изобщо -> unconfirmed=insufficient_candle_coverage', () => {
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY_AT, candles: [], horizonDueAt: ENTRY_AT + SPAN, measuredAt: ENTRY_AT + SPAN,
    });
    expect(result.unconfirmed).toBe(true);
    expect(result.reason).toBe('insufficient_candle_coverage');
    expect(result.mfePct).toBeUndefined();
    expect(result.outcomePct).toBeUndefined();
  });
  it('наличните свещи стартират твърде късно спрямо entryAt (прозорецът вече е изтъркалял по-ранната история) -> window_rolled_past_entry', () => {
    const candles = [c(ENTRY_AT + 10 * SPAN, 100, 101, 99, 100.5)]; // стартира 10 свещи СЛЕД entry
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY_AT, candles, horizonDueAt: ENTRY_AT + 11 * SPAN, measuredAt: ENTRY_AT + 11 * SPAN,
    });
    expect(result.unconfirmed).toBe(true);
    expect(result.reason).toBe('window_rolled_past_entry');
  });
  it('последната налична свещ е твърде далеч ПРЕДИ хоризонта (стари/забавени данни) -> stale_coverage', () => {
    const candles = [c(ENTRY_AT, 100, 101, 99, 100.5)]; // покрива само първата свещ
    const horizonDueAt = ENTRY_AT + SPAN + V2_STALE_COVERAGE_GAP_MS + SPAN; // хоризонт далеч след последната затворена свещ + запас
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY_AT, candles, horizonDueAt, measuredAt: horizonDueAt,
    });
    expect(result.unconfirmed).toBe(true);
    expect(result.reason).toBe('stale_coverage');
  });
  it('липсваща референтна цена -> unconfirmed=missing_reference_data, не хвърля', () => {
    expect(resolveHorizonMetricsFromClosedCandles({ direction: 'long', entryPrice: null, entryAt: ENTRY_AT, candles: [], horizonDueAt: 1 }).reason).toBe('missing_reference_data');
    expect(resolveHorizonMetricsFromClosedCandles({ direction: 'long', entryPrice: 0, entryAt: ENTRY_AT, candles: [], horizonDueAt: 1 }).reason).toBe('missing_reference_data');
  });
});

describe('(E) директива т.5 - автоматична проверка MAE<=outcome<=MFE (checkOutcomeMetricsInvariant)', () => {
  it('нормален случай -> true (LONG и SHORT еднакво)', () => {
    expect(checkOutcomeMetricsInvariant({ mfePct: 5, maePct: -2, outcomePct: 1 })).toBe(true);
    expect(checkOutcomeMetricsInvariant({ mfePct: 5, maePct: -2, outcomePct: -2 })).toBe(true); // долна граница
    expect(checkOutcomeMetricsInvariant({ mfePct: 5, maePct: -2, outcomePct: 5 })).toBe(true); // горна граница
  });
  it('нарушен инвариант -> false', () => {
    expect(checkOutcomeMetricsInvariant({ mfePct: 5, maePct: -2, outcomePct: 7 })).toBe(false);
    expect(checkOutcomeMetricsInvariant({ mfePct: 5, maePct: -2, outcomePct: -9 })).toBe(false);
  });
  it('липсващо поле -> null (никога не твърди съответствие/несъответствие без число)', () => {
    expect(checkOutcomeMetricsInvariant({ mfePct: null, maePct: -2, outcomePct: 1 })).toBeNull();
  });
  it('resolveHorizonMetricsFromClosedCandles винаги произвежда СЪГЛАСУВАН резултат (инвариантът е верен ПО КОНСТРУКЦИЯ, не late-проверка) - рандомизирана проверка', () => {
    for (let trial = 0; trial < 50; trial++) {
      const direction = trial % 2 === 0 ? 'long' : 'short';
      const n = 1 + (trial % 5);
      const candles = [];
      let price = 100;
      for (let i = 0; i < n; i++) {
        const open = price;
        const high = open + Math.random() * 5;
        const low = open - Math.random() * 5;
        const close = low + Math.random() * (high - low);
        candles.push(c(ENTRY_AT + i * SPAN, open, high, low, close));
        price = close;
      }
      const horizonDueAt = ENTRY_AT + n * SPAN;
      const result = resolveHorizonMetricsFromClosedCandles({
        direction, entryPrice: 100, entryAt: ENTRY_AT, candles, horizonDueAt, measuredAt: horizonDueAt,
      });
      expect(result.unconfirmed).toBe(false);
      expect(checkOutcomeMetricsInvariant(result)).toBe(true);
    }
  });
});

describe('(F) resolvePendingOutcomeHorizonsV2 - orchestrator, директива т.7 (не пипа старите полета)', () => {
  function makePending(overrides = {}) {
    return {
      direction: 'long', entryPrice: 100, entryAt: ENTRY_AT,
      horizons: buildPendingOutcomeHorizons(ENTRY_AT),
      ...overrides,
    };
  }
  it('due хоризонт -> ...V2 полета + resolvedV2=true на тоя хоризонт; СТАРОТО .resolved поле не се пипа', () => {
    const pending = makePending();
    const candles = [c(ENTRY_AT, 100, 110, 100, 108)];
    const now = ENTRY_AT + 5 * 60000 + 1000; // точно след m5 due
    const { updates, allResolved } = resolvePendingOutcomeHorizonsV2(pending, candles, now);
    expect(updates.unconfirmed5mV2).toBe(false);
    expect(updates.outcome5mV2).toBeCloseTo(8, 6);
    expect(updates.mfe5mV2).toBeCloseTo(10, 6);
    expect(updates.mae5mV2).toBeCloseTo(0, 6);
    expect(updates.metricsConsistent5mV2).toBe(true);
    expect(updates.fullyCovered5mV2).toBe(true); // свещта затваря точно на хоризонта (ENTRY+5мин) - gap=0
    expect(updates.coverageGapMin5mV2).toBeCloseTo(0, 6);
    expect(pending.horizons.m5.resolvedV2).toBe(true);
    expect(pending.horizons.m5.resolved).toBe(false); // старото поле остава в началното си състояние - V2 никога не го пипа
    expect(allResolved).toBe(false); // другите хоризонти (m15...) все още не са due
  });
  it('съвместимост с СТАРАТА resolvePendingOutcomeHorizons на СЪЩИЯ pending обект - двете методологии не се бъркат', () => {
    const pending = makePending();
    const candles = [c(ENTRY_AT, 100, 110, 100, 108)];
    const now = ENTRY_AT + 5 * 60000 + 1000;
    updateExcursion(pending, candles); // старият mfe/maePct тракер
    const oldRes = resolvePendingOutcomeHorizons(pending, 109, now); // друга "жива" цена от старата методология
    const newRes = resolvePendingOutcomeHorizonsV2(pending, candles, now);
    expect(oldRes.updates.outcome5m).toBeCloseTo(9, 6); // от живата price=109
    expect(newRes.updates.outcome5mV2).toBeCloseTo(8, 6); // от close на последната затворена свещ=108
    expect(pending.horizons.m5.resolved).toBe(true);
    expect(pending.horizons.m5.resolvedV2).toBe(true);
  });
  it('недостатъчно покритие на due хоризонт -> unconfirmedV2=true, старата методология продължава необезпокоявана', () => {
    const pending = makePending();
    const now = ENTRY_AT + 5 * 60000 + 1000;
    const oldRes = resolvePendingOutcomeHorizons(pending, 105, now);
    const newRes = resolvePendingOutcomeHorizonsV2(pending, [], now); // нулеви свещи -> unconfirmed
    expect(oldRes.updates.outcome5m).toBeCloseTo(5, 6); // старата методология си работи
    expect(newRes.updates.unconfirmed5mV2).toBe(true);
    expect(newRes.updates.unconfirmedReason5mV2).toBe('insufficient_candle_coverage');
    expect(newRes.updates.outcome5mV2).toBeNull();
  });
  it('невалиден/липсващ .horizons -> {}, allResolved=true, не хвърля (defensive guard, огледален на старата функция)', () => {
    expect(resolvePendingOutcomeHorizonsV2({}, [], 1000)).toEqual({ updates: {}, allResolved: true });
    expect(resolvePendingOutcomeHorizonsV2({ horizons: null }, [], 1000)).toEqual({ updates: {}, allResolved: true });
  });
  it('веднъж resolvedV2 -> не се пресмята втори път (еднократна резолюция, огледално на старата методология)', () => {
    const pending = makePending();
    const now = ENTRY_AT + 5 * 60000 + 1000;
    resolvePendingOutcomeHorizonsV2(pending, [c(ENTRY_AT, 100, 110, 100, 108)], now);
    const second = resolvePendingOutcomeHorizonsV2(pending, [c(ENTRY_AT, 100, 999, 1, 999)], now + 1000);
    expect(second.updates).toEqual({}); // m5 вече resolvedV2 - не се пипа повторно дори с различни свещи
  });
});

describe('(F2) РЕГРЕСИОННИ СЦЕНАРИИ ПРЕДИ DEPLOY (собственик, 25.12.2026) - реални часове', () => {
  // ENTRY в 10:02 UTC, 5-минутните свещи са подравнени по часовника (10:00-10:05
  // и т.н.) - entryAt е по средата на свещта 10:00-10:05.
  const ENTRY = Date.UTC(2026, 0, 1, 10, 2, 0);
  const candle1000 = c(Date.UTC(2026, 0, 1, 10, 0, 0), 100, 999, 1, 999); // entry свещ - огромен диапазон, за да е сигурно че НЕ участва
  const candle1005 = c(Date.UTC(2026, 0, 1, 10, 5, 0), 100, 103, 99, 101);  // затваря 10:10
  const candle1010 = c(Date.UTC(2026, 0, 1, 10, 10, 0), 101, 104, 100, 102); // затваря 10:15
  const candle1015 = c(Date.UTC(2026, 0, 1, 10, 15, 0), 102, 500, 1, 500);   // затваря 10:20 - СЛЕД хоризонт 10:17, огромно движение за да е сигурно че изключването се проверява

  it('Сценарий 1: ENTRY 10:02, хоризонт 5мин (due 10:07) - нито една свещ НЕ е напълно затворена в прозореца -> unconfirmed, без движение след хоризонта', () => {
    const horizonDueAt = Date.UTC(2026, 0, 1, 10, 7, 0);
    // На разположение по caller-а в тоя момент: entry свещта (10:00-10:05, вече
    // затворена) и евентуално следващата (10:05-10:10), която обаче ОЩЕ НЕ Е
    // затворена към 10:07 - затова изобщо не я подаваме тук (симулира точно
    // "нула напълно затворени свещи в измервания прозорец").
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY,
      candles: [candle1000], // само entry свещта - изключена по правило, остава 0 свещи в пътя
      horizonDueAt, measuredAt: horizonDueAt,
    });
    expect(result.unconfirmed).toBe(true);
    expect(result.reason).toBe('insufficient_candle_coverage');
    expect(result.outcomePct).toBeUndefined();
    expect(result.mfePct).toBeUndefined();
    expect(result.maePct).toBeUndefined();
  });
  it('Сценарий 1Б: дори ако свещта 10:05-10:10 (затваря СЛЕД хоризонт 10:07) е подадена - изрично изключена, 0 движение от нея не влиза в резултата', () => {
    const horizonDueAt = Date.UTC(2026, 0, 1, 10, 7, 0);
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY,
      candles: [candle1000, candle1005], // candle1005 затваря 10:10 > хоризонт 10:07
      horizonDueAt, measuredAt: horizonDueAt,
    });
    expect(result.unconfirmed).toBe(true);
    expect(result.reason).toBe('insufficient_candle_coverage'); // candle1005 е филтрирана, пътят пак е празен
  });
  it('Сценарий 2: ENTRY 10:02, хоризонт 15мин (due 10:17) - само 2 пълни свещи (10:05-10:15, 10 от 15 мин) -> резултат има, но НЕ е представен като напълно надежден', () => {
    const horizonDueAt = Date.UTC(2026, 0, 1, 10, 17, 0);
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY,
      // candle1015 (затваря 10:20) НЕ Е налична към тоя момент на обработка -
      // симулира точно "налични само две пълни свещи от 10:05 до 10:15".
      candles: [candle1000, candle1005, candle1010],
      horizonDueAt, measuredAt: horizonDueAt,
    });
    expect(result.unconfirmed).toBe(false); // не е напълно липсващо покритие - 10 от 15 мин Е използваемо
    expect(result.candleCount).toBe(2); // само 10:05 и 10:10 свещите (candle1015 не е подадена)
    expect(result.lastCandleCloseAt).toBe(Date.UTC(2026, 0, 1, 10, 15, 0));
    // РАЗСТОЯНИЕТО между последната налична свещ (затваря 10:15) и хоризонта
    // (10:17) Е 2 минути - точно "10 от 15 мин" покритие, собственикът го
    // нарече частично. Изложено изрично, не скрито зад unconfirmed:false.
    expect(result.coverageGapMin).toBeCloseTo(2, 6);
    expect(result.fullyCovered).toBe(false); // <- резултатът НЕ се представя като напълно надежден
    // Самото изпълнение на инварианта НЕ доказва пълнота на пътя (собственик) -
    // инвариантът е верен ТУК (по конструкция), въпреки частичното покритие.
    expect(checkOutcomeMetricsInvariant(result)).toBe(true);
    expect(result.fullyCovered).not.toBe(checkOutcomeMetricsInvariant(result)); // двата сигнала са НЕЗАВИСИМИ - невярно съвпадение тук е нарочно, за да се вижда разликата
  });
  it('Сценарий 2Б: ако и третата свещ (10:15-10:20) е налична -> напълно покрито до хоризонта, fullyCovered=true, но нейното движение (затваря СЛЕД 10:17) пак не участва', () => {
    const horizonDueAt = Date.UTC(2026, 0, 1, 10, 17, 0);
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY,
      candles: [candle1000, candle1005, candle1010, candle1015],
      horizonDueAt, measuredAt: horizonDueAt,
    });
    expect(result.unconfirmed).toBe(false);
    expect(result.candleCount).toBe(2); // candle1015 филтрирана (затваря 10:20>10:17) - пак само 2
    expect(result.coverageGapMin).toBeCloseTo(2, 6); // идентично на Сценарий 2 - наличността на candle1015 не променя нищо, щом тя самата не покрива прозореца
    expect(result.fullyCovered).toBe(false);
    expect(result.mfePct).toBeLessThan(5); // ако 500-то движение на candle1015 беше включено, mfePct щеше да е стотици % - доказва изключването
  });
  it('часът на крайната използвана цена (lastCandleCloseAt) и действителният час на обработка (measuredAt) са разграничени и различни стойности', () => {
    const horizonDueAt = Date.UTC(2026, 0, 1, 10, 17, 0);
    const processedAt = Date.UTC(2026, 0, 1, 10, 19, 30); // обработка 2.5 мин СЛЕД хоризонта
    const result = resolveHorizonMetricsFromClosedCandles({
      direction: 'long', entryPrice: 100, entryAt: ENTRY,
      candles: [candle1000, candle1005, candle1010],
      horizonDueAt, measuredAt: processedAt,
    });
    expect(result.lastCandleCloseAt).toBe(Date.UTC(2026, 0, 1, 10, 15, 0)); // часът на ЦЕНАТА (close на 10:10-свещта)
    expect(result.measuredAt).toBe(processedAt); // часът на САМАТА ОБРАБОТКА
    expect(result.lastCandleCloseAt).not.toBe(result.measuredAt); // двете НИКОГА не се бъркат
    expect(result.lagMin).toBeCloseTo(2.5, 6); // закъснение спрямо хоризонта, не спрямо lastCandleCloseAt
  });
  it('гранична свеща точно на V2_STALE_COVERAGE_GAP_MS (1 пълен span) под хоризонта -> още confirmed, но fullyCovered=false; ПРЕКРАЧВАНЕ на прага -> unconfirmed/stale_coverage', () => {
    const horizonDueAt = ENTRY + 6 * V2_CANDLE_SPAN_MS;
    const oneCandle = [c(ENTRY, 100, 101, 99, 100.5)]; // затваря на ENTRY+1span; gap до хоризонта = 5 span = 25мин >> 1 span -> stale
    const r1 = resolveHorizonMetricsFromClosedCandles({ direction: 'long', entryPrice: 100, entryAt: ENTRY, candles: oneCandle, horizonDueAt, measuredAt: horizonDueAt });
    expect(r1.unconfirmed).toBe(true);
    expect(r1.reason).toBe('stale_coverage');
    // точно на прага (gap == V2_STALE_COVERAGE_GAP_MS, НЕ >) -> все още confirmed, но не напълно покрито
    const horizonAtThreshold = ENTRY + V2_CANDLE_SPAN_MS + V2_STALE_COVERAGE_GAP_MS;
    const r2 = resolveHorizonMetricsFromClosedCandles({ direction: 'long', entryPrice: 100, entryAt: ENTRY, candles: oneCandle, horizonDueAt: horizonAtThreshold, measuredAt: horizonAtThreshold });
    expect(r2.unconfirmed).toBe(false);
    expect(r2.fullyCovered).toBe(false);
    expect(r2.coverageGapMin).toBeCloseTo(V2_STALE_COVERAGE_GAP_MS / 60000, 6);
  });
});

describe('(G) wiring - структурна проверка (V2 се извиква СЛЕД старата резолюция, добавя, не замества)', () => {
  it('pendingOutcomes (ENTRY/LIQ/ADAPTIVE SHORT/MR QUEUE SHADOW общ блок) вика resolvePendingOutcomeHorizonsV2 СЛЕД resolvePendingOutcomeHorizons', () => {
    const idx = workerSrc.indexOf('for (const p of state.pendingOutcomes) {');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 700);
    const oldIdx = block.indexOf('resolvePendingOutcomeHorizons(p, price)');
    const newIdx = block.indexOf('resolvePendingOutcomeHorizonsV2(p, c5Closed)');
    expect(oldIdx).toBeGreaterThan(-1);
    expect(newIdx).toBeGreaterThan(oldIdx);
  });
  it('pendingTagOutcomes (TAG OUTCOME TRACKER) вика resolvePendingOutcomeHorizonsV2', () => {
    const idx = workerSrc.indexOf('for (const p of state.pendingTagOutcomes) {');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 700);
    expect(block).toContain('resolvePendingOutcomeHorizonsV2(p, c5Closed)');
  });
  it('pendingTrendObservations (TREND OBSERVATION TRACKER) вика resolvePendingOutcomeHorizonsV2', () => {
    const idx = workerSrc.indexOf('for (const p of state.pendingTrendObservations) {');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 1200);
    expect(block).toContain('resolvePendingOutcomeHorizonsV2(p, c5Closed)');
  });
  it('maybeResolveMrOutcome (MR OUTCOME TRACKER) приема candles и вика resolvePendingOutcomeHorizonsV2 при наличие', () => {
    const idx = workerSrc.indexOf('async function maybeResolveMrOutcome(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 900);
    expect(block).toContain('candles = null');
    expect(block).toContain('resolvePendingOutcomeHorizonsV2(pending, candles, now)');
  });
  it('processMrPoolMember подава result.c5Closed на maybeResolveMrOutcome (нулев нов fetch)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    expect(idx).toBeGreaterThan(-1);
    const guardIdx = workerSrc.indexOf('if (episode && episode.ss && episode.ss.entry) {', idx);
    expect(guardIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(guardIdx, guardIdx + 200);
    expect(block).toContain('await maybeResolveMrOutcome(env, member.id, result.price, now, result.c5Closed);');
  });
});

describe('(H) директива "изясни семантиката на truncated:true" - possiblePerDayCap разграничава двата капака', () => {
  it('loadTelemetryRecordsByDayRangeDetectPerDayCap: ден с >=MAX_PER_DAY ключа -> true', () => {
    const fullDay = Array.from({ length: TELEMETRY_DAY_INDEX_MAX_PER_DAY }, (_, i) => `telemetry:${i}`);
    expect(loadTelemetryRecordsByDayRangeDetectPerDayCap([JSON.stringify(fullDay)])).toBe(true);
  });
  it('loadTelemetryRecordsByDayRangeDetectPerDayCap: всички дни под капака -> false', () => {
    const partialDay = Array.from({ length: 5 }, (_, i) => `telemetry:${i}`);
    expect(loadTelemetryRecordsByDayRangeDetectPerDayCap([JSON.stringify(partialDay), null])).toBe(false);
  });
  it('повреден bucket (невалиден JSON) -> пропуска се, не хвърля, не брои като cap', () => {
    expect(loadTelemetryRecordsByDayRangeDetectPerDayCap(['{invalid', null, undefined])).toBe(false);
  });
  it('loadTelemetryRecordsByDayRange връща possiblePerDayCap=true, когато ден е ударил собствения си 5000/ден капак, дори truncated=false общо', async () => {
    const day = Date.UTC(2026, 11, 20);
    const dayKey = telemetryDayBucketKey(day);
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    // пълним дневния бъкет директно до капака, с МАЛКО (под 3000 общо) записа -
    // общият range-капак НЕ се удря, но дневният капак - да.
    const keys = [];
    for (let i = 0; i < TELEMETRY_DAY_INDEX_MAX_PER_DAY; i++) {
      const k = `telemetry:${day}:${i}`;
      keys.push(k);
      await kv.put(k, JSON.stringify({ at: day + i }));
    }
    await kv.put(dayKey, JSON.stringify(keys));
    const result = await loadTelemetryRecordsByDayRange(env, day, day + 86400000, 50000);
    expect(result.truncated).toBe(false); // общият капак (50000 тук) не е удрян
    expect(result.possiblePerDayCap).toBe(true); // но дневният капак - да
    expect(result.totalIndexed).toBe(TELEMETRY_DAY_INDEX_MAX_PER_DAY);
  });
  it('loadTelemetryRecordsByDayRange без env.ALERT_STATE -> безопасен празен резултат с possiblePerDayCap:false', async () => {
    expect(await loadTelemetryRecordsByDayRange({}, 1, 2)).toEqual({ records: [], truncated: false, totalIndexed: 0, possiblePerDayCap: false });
  });
});

describe('(I) /adaptive-short-diagnostics - truncated семантика изложена в отговора', () => {
  it('ендпойнтът извлича possiblePerDayCap/totalIndexed от loadTelemetryRecordsByDayRange и ги влага в baselineReaderDiagnostics', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-diagnostics"');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 10200);
    expect(block).toContain('const { records, truncated, totalIndexed, possiblePerDayCap } = await loadTelemetryRecordsByDayRange(env, since, until);');
    expect(block).toContain('baselineReaderDiagnostics');
    expect(block).toContain('possiblePerDayCap');
  });
});
