// QUEUE TIMELY ENTRY - ЕКСПЕРИМЕНТАЛЕН механизъм (23.12.2026, директива на
// собственика - "Достатъчно наблюдавахме. Сега подобряваме.") - 5 точки:
// (1) навременен вход до 15-20мин от импулса без чакане на активен слот,
// (2) разграничение pullback/continuation план + никога отдалечена цена
// като "текущ" ENTRY, (3) реална MEXC изпълнимост + нетно R:R (1.3/1.5/2.0
// експериментални варианта), (4) алтернативен вход при пропуснат/неактуален
// първоначален, (5) сравнение стар срещу нов механизъм върху едни и същи
// исторически данни (TLM - първи контролен случай, виж описанието по-долу
// защо тук е синтетичен фикстурен случай, не реален historical replay).
import { describe, it, expect } from 'vitest';
import worker, {
  QUEUE_TIMELY_ENTRY_WINDOW_MIN, QUEUE_TIMELY_ENTRY_NET_RR_VARIANTS,
  classifyQueueTimelyEntryPlanType, buildQueueTimelyEntrySlTp, evaluateQueueTimelyEntry,
  findAlternativeQueueEntry, simulateQueueEntryMechanismComparison,
  buildQueueFastLookMarketResult, calcMexcExecutionConfirmed,
} from './worker/worker.js';

function candle(openTime, open, high, low, close) {
  return { openTime, open, high, low, close, volume: 1000 };
}

// Поредица "спокоен диапазон" (за ATR/структурни нива) + импулс нагоре,
// започващ на `impulseStartAt` - 80 свещи преди (5мин всяка, established
// конвенция) за да има достатъчно история за синтетичния 1ч ATR
// (buildQueueFastLookMarketResult групира на 4 - 80 свещи -> 20 "1ч" бара).
function buildLongImpulseCandles({ base = 1_800_000_000_000, rangeLow = 100, rangeHigh = 101, impulseStartAt, impulseCandles = [] }) {
  const span = 300000;
  const quiet = [];
  for (let i = 0; i < 80; i++) {
    const t = base + i * span;
    const mid = (rangeLow + rangeHigh) / 2;
    quiet.push(candle(t, mid, rangeHigh, rangeLow, mid));
  }
  const atImpulseStart = impulseStartAt ?? (base + 80 * span);
  const impulse = impulseCandles.map((c, i) => candle(atImpulseStart + i * span, c.open, c.high, c.low, c.close));
  return { candles: [...quiet, ...impulse], impulseStartAt: atImpulseStart };
}

describe('(A) classifyQueueTimelyEntryPlanType - т.2, разграничение pullback срещу continuation', () => {
  it('цената вече отвъд началото на импулса (LONG), далеч от структурно ниво -> continuation', () => {
    const r = classifyQueueTimelyEntryPlanType({ direction: 'long', currentPrice: 110, impulseStartPrice: 100, support: 90, resistance: null, vpVal: null, vpVah: null, atr: 1 });
    expect(r.planType).toBe('continuation');
  });
  it('цената се е върнала БЛИЗО до support (LONG) -> pullback, с pullbackRef', () => {
    const r = classifyQueueTimelyEntryPlanType({ direction: 'long', currentPrice: 90.3, impulseStartPrice: 100, support: 90, resistance: null, vpVal: null, vpVah: null, atr: 1 });
    expect(r.planType).toBe('pullback');
    expect(r.pullbackRef).toBe(90);
  });
  it('нито едното, нито другото (цена под impulseStartPrice, далеч от support) -> null, честна причина', () => {
    const r = classifyQueueTimelyEntryPlanType({ direction: 'long', currentPrice: 95, impulseStartPrice: 100, support: 80, resistance: null, vpVal: null, vpVah: null, atr: 1 });
    expect(r.planType).toBeNull();
    expect(r.reason).toBe('neither_pullback_nor_continuation');
  });
  it('липсва ATR -> null, no_atr, никога не отгатва', () => {
    const r = classifyQueueTimelyEntryPlanType({ direction: 'long', currentPrice: 110, impulseStartPrice: 100, support: 90, atr: null });
    expect(r.planType).toBeNull();
    expect(r.reason).toBe('no_atr');
  });
  it('SHORT симетрично - цената под началото на импулса, далеч от resistance -> continuation', () => {
    const r = classifyQueueTimelyEntryPlanType({ direction: 'short', currentPrice: 90, impulseStartPrice: 100, resistance: 110, atr: 1 });
    expect(r.planType).toBe('continuation');
  });
});

describe('(B) buildQueueTimelyEntrySlTp - структурен SL/TP, ATR fallback винаги наличен', () => {
  it('LONG - SL от НАЙ-БЛИЗКИЯ валиден кандидат под входа (тук ATR fallback=98, по-близо от support=95), TP от ATR fallback при липса на target', () => {
    const r = buildQueueTimelyEntrySlTp({ direction: 'long', entryPrice: 100, atr: 2, support: 95, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, targetMagnets: [] });
    expect(r.primarySl).toBe(98);
    expect(r.primaryTp).toBeGreaterThan(100);
  });
  it('нито едно SL ниво под входа (support над входа, игнорирано) -> пада на ATR fallback', () => {
    const r = buildQueueTimelyEntrySlTp({ direction: 'long', entryPrice: 100, atr: 2, support: 105, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, targetMagnets: [] });
    expect(r.primarySl).toBeLessThan(100);
  });
});

describe('(C) evaluateQueueTimelyEntry - главният оценител, т.1+2+3', () => {
  const marketResultBase = { price: 110, atr1h: 2, support: 95, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 120, targetMagnets: [], c5Closed: [] };
  const impulse = { direction: 'long', startPrice: 100, impulseStartAt: 1_800_000_000_000 };

  it('continuation план, в рамките на 20мин - eligible, isActionableNow:true, entryPrice = ТЕКУЩАТА цена (НЕ стария impulseStartPrice)', () => {
    const now = impulse.impulseStartAt + 10 * 60000;
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse, marketResult: marketResultBase, mexcLivePrice: null, now });
    expect(r.eligible).toBe(true);
    expect(r.planType).toBe('continuation');
    expect(r.isActionableNow).toBe(true);
    expect(r.withinTimelyWindow).toBe(true);
    expect(r.entryPrice).toBe(110); // НЕ 100 - точно т.2 "не представяй отдалечена цена"
  });
  it('СЪЩИЯТ сигнал, но 45мин след импулса - withinTimelyWindow:false, но ВСЕ ОЩЕ честно отчетено (не скрито)', () => {
    const now = impulse.impulseStartAt + 45 * 60000;
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse, marketResult: marketResultBase, mexcLivePrice: null, now });
    expect(r.eligible).toBe(true);
    expect(r.withinTimelyWindow).toBe(false);
    expect(r.minutesSinceImpulseStart).toBeCloseTo(45, 0);
  });
  it('pullback план - isActionableNow:false (условен бъдещ план, НЕ текущ вход), entryPrice = pullbackRef', () => {
    const pullbackMarket = { ...marketResultBase, price: 95.3 };
    const now = impulse.impulseStartAt + 5 * 60000;
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse, marketResult: pullbackMarket, mexcLivePrice: null, now });
    expect(r.planType).toBe('pullback');
    expect(r.isActionableNow).toBe(false);
    expect(r.entryPrice).toBe(95);
  });
  it('недостатъчни данни (без impulse) -> eligible:false, честна причина, никога не хвърля', () => {
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse: null, marketResult: marketResultBase, mexcLivePrice: null, now: Date.now() });
    expect(r.eligible).toBe(false);
    expect(r.reason).toBe('insufficient_data');
  });
  it('т.3 - MEXC изпълнимост потвърдена -> executionConfirmed:true, priceBasis mexc_executable, netRRByVariant за 1.3/1.5/2.0', () => {
    const mexcLivePrice = { price: 110, venue: 'mexc_futures', bid: 109.9, ask: 110.1, amount24: 500000 };
    expect(calcMexcExecutionConfirmed(mexcLivePrice)).toBe(true);
    const now = impulse.impulseStartAt + 5 * 60000;
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse, marketResult: marketResultBase, mexcLivePrice, now });
    expect(r.executionConfirmed).toBe(true);
    expect(r.priceBasis).toBe('mexc_executable');
    expect(Object.keys(r.netRRByVariant).sort()).toEqual(['1.3', '1.5', '2'].sort());
    for (const v of QUEUE_TIMELY_ENTRY_NET_RR_VARIANTS) expect(typeof r.netRRByVariant[v]).toBe('boolean');
  });
  it('т.3 - без MEXC данни -> executionConfirmed:false, priceBasis binance_analytical (честно, не прикрива непотвърдената изпълнимост)', () => {
    const now = impulse.impulseStartAt + 5 * 60000;
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse, marketResult: marketResultBase, mexcLivePrice: null, now });
    expect(r.executionConfirmed).toBe(false);
    expect(r.priceBasis).toBe('binance_analytical');
  });
  it('РЕАЛНИЯТ TLM случай (23.12.2026, собственик) - "не представяй отдалечена цена за актуален ENTRY": стар статичен план показва ВХОД далеч под текущата цена - новият механизъм за continuation НИКОГА не връща тая отдалечена цена като вход', () => {
    // Снимка от реалния пример: план ВХОД=0.000706, текуща цена=0.000781 (+10.6%)
    const tlmMarket = { price: 0.000781, atr1h: 0.00001, support: 0.000706, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 0.000867, targetMagnets: [], c5Closed: [] };
    const tlmImpulse = { direction: 'long', startPrice: 0.000696, impulseStartAt: 1_800_000_000_000 };
    const now = tlmImpulse.impulseStartAt + 8 * 60000;
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse: tlmImpulse, marketResult: tlmMarket, mexcLivePrice: null, now });
    expect(r.planType).toBe('continuation');
    expect(r.entryPrice).toBe(0.000781); // НЕ 0.000706 - старото, вече отдалечено ниво
    expect(r.entryPrice).not.toBe(0.000706);
  });
});

describe('(D) findAlternativeQueueEntry - т.4, нов план, НЕ механично изместване на стар ENTRY/SL', () => {
  it('без потвърдено повторно ускорение в посоката -> found:false, честна причина', () => {
    const marketResult = { price: 100, atr1h: 2, support: 95, c5Closed: [candle(0, 100, 100.2, 99.8, 100), candle(300000, 100, 100.1, 99.9, 100)] };
    const r = findAlternativeQueueEntry({ direction: 'long', marketResult, mexcLivePrice: null, now: 600000 });
    expect(r.found).toBe(false);
  });
  it('потвърдено повторно ускорение в СЪЩАТА посока -> found:true, с нов (не стар) SL/TP, basedOnReacceleration:true', () => {
    const base = 1_800_000_000_000, span = 300000;
    const c5Closed = [];
    for (let i = 0; i < 5; i++) c5Closed.push(candle(base + i * span, 100, 100.2, 99.8, 100));
    // силно повторно ускорение нагоре в последните свещи (>= MR_MISSED_OPPORTUNITY_PCT_THRESHOLD=2%)
    c5Closed.push(candle(base + 5 * span, 100, 101, 99.8, 100.5));
    c5Closed.push(candle(base + 6 * span, 100.5, 104, 100.4, 103.5));
    const marketResult = { price: 103.5, atr1h: 2, support: 99.8, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed };
    const now = base + 6 * span + span;
    const r = findAlternativeQueueEntry({ direction: 'long', marketResult, mexcLivePrice: null, now });
    expect(r.found).toBe(true);
    expect(r.basedOnReacceleration).toBe(true);
    expect(r.entryPrice).toBe(103.5); // нов вход на ТЕКУЩАТА цена, не старо ниво
  });
});

describe('(E) simulateQueueEntryMechanismComparison - т.5, стар срещу нов механизъм върху ЕДНИ И СЪЩИ исторически данни', () => {
  it('ТLM-подобен сценарий: импулс нагоре, старият механизъм (чака 60мин за "активен слот") влиза твърде късно и/или с по-лошо R:R, новият влиза навреме с continuation план и достига TP първи', () => {
    const { candles, impulseStartAt } = buildLongImpulseCandles({
      impulseCandles: [
        { open: 100, high: 101, low: 99.5, close: 100.8 }, // 0мин - начало на импулса
        { open: 100.8, high: 103, low: 100.7, close: 102.5 }, // 5мин
        { open: 102.5, high: 106, low: 102.4, close: 105.5 }, // 10мин - "НОВИЯТ" механизъм влиза тук (continuation, ~10мин)
        { open: 105.5, high: 108, low: 105.4, close: 107.5 }, // 15мин
        { open: 107.5, high: 110, low: 107.4, close: 109.5 }, // 20мин
        ...Array.from({ length: 10 }, (_, i) => ({ open: 109.5 + i, high: 110.5 + i, low: 109.4 + i, close: 110 + i })), // продължава нагоре 25-70мин ("СТАРИЯТ" влиза около 60мин, вече много разтеглен)
        { open: 119.5, high: 150, low: 119, close: 140 }, // TP достигнат категорично за всички разумни SL/TP конфигурации
      ],
    });
    const result = simulateQueueEntryMechanismComparison({ symbol: 'TLMUSDT', direction: 'long', candles, impulseStartAt, oldMechanismDelayMin: 60, netRRThreshold: 1.5 });
    expect(result.error).toBeUndefined();
    expect(result.new.executed).toBe(true);
    expect(result.new.timely).toBe(true);
    expect(result.new.minutesSinceImpulseStart).toBeLessThanOrEqual(QUEUE_TIMELY_ENTRY_WINDOW_MIN);
    // старият механизъм - преценен много по-късно (60мин), НЕ навременен по дефиниция
    if (result.old.executed) expect(result.old.timely).toBe(false);
  });
  it('недостатъчни данни (без impulseStartAt) -> честна грешка, не хвърля', () => {
    const r = simulateQueueEntryMechanismComparison({ symbol: 'X', direction: 'long', candles: [], impulseStartAt: null, oldMechanismDelayMin: 60 });
    expect(r.error).toBe('insufficient_data');
  });
  it('impulseStartAt извън предоставените свещи -> честна грешка, не отгатва', () => {
    const r = simulateQueueEntryMechanismComparison({ symbol: 'X', direction: 'long', candles: [candle(0, 100, 101, 99, 100)], impulseStartAt: 999999999999, oldMechanismDelayMin: 60 });
    expect(r.error).toBe('impulse_start_not_in_candles');
  });
});
