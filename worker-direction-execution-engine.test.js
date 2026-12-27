// DIRECTION & EXECUTION ENGINE (28.12.2026, собственик, след МАГМА казус) -
// единен слой за определяне на посоката и разрешаване на противоречията
// между мех. А (продължение)/Б (обрат), ПРЕДИ изпращане на ENTRY.
//
// ЧЕСТНО ЗА ДАННИТЕ В ТИЯ ФАЙЛ: реалните MAGMAUSDT стойности (entry/SL/TP,
// mechanismChoiceReason, queueImpulseNoEntry.anomalyContext.snapshot -
// oi.deltaPct/funding/takerFlow) са взети ДОСЛОВНО от истинския
// /early-entry-shadow запис (episode ffeb19c0c379f2b6c865), потвърден в
// текущата production телеметрия. Суровата 5м/15м Binance свещна история
// за тоя конкретен момент НЕ е била достъпна в тая сесия (offline branch,
// без нова мрежова заявка извън одобрения обхват) - затова candle
// фикстурите по-долу СА СИНТЕТИЧНИ, конструирани така, че
// detectFreshImpulseAtr реално да произведе СЪЩИЯ структурен конфликт
// (избрана посока срещу структурно валидна насрещна посока), докато
// marketResult.oiDeltaPct/takerDelta5m/takerDelta15m са ТОЧНО реалните
// заснети MAGMA стойности (+2.2599%/+6.4232/+4.0722, виж snapshot-а по-горе).
// Огледалният ("symmetric mirror") казус по-долу е ИЗЦЯЛО синтетичен
// конструкт (огледало на MAGMA), не реален исторически случай - в тая сесия
// не бе намерен реален "грешен LONG по време на истински дъмп" казус с
// налична сурова свещна история. "Тихият обрат" казус по-долу РЕЮЗВА
// байт-за-байт established buildQuietReversalFixture() от
// worker-early-entry-live-gate.test.js (мех. Б, LONG) - търсенето на реален
// TLM-или-друг потвърден тих обрат тая сесия намери само 1 TLMUSDT запис
// БЕЗ действителен earlyEntryShadow сигнал (само отхвърлен queueImpulseNoEntry
// SHORT на R:R) - честно НЕ достатъчно за реален регресионен тест, затова
// тук реюзваме established, вече одобрен синтетичен калибровъчен фикстур,
// не фабрикуваме нов "реален" казус.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import worker, {
  detectFreshImpulseAtr, evaluateEarlyEntry15mStructureConfirmed, evaluateEarlyEntry15mStructureBreakConfirmed,
  evaluateEarlyEntryFlowContext, resolveEarlyEntryDirectionRegime, EARLY_ENTRY_DIRECTION_REGIME,
  buildEarlyEntryManagementPlan, evaluateEarlyEntryShadowForMember, attemptEarlyEntryLivePromotion,
} from './worker/worker.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function candle(openTime, open, high, low, close, volume = 1000) {
  return { openTime, open, high, low, close, volume };
}
const BASE = 1_800_000_000_000, SPAN = 300000;

function flatBaseline(n = 76) {
  const c = [];
  for (let i = 0; i < n; i++) c.push(candle(BASE + i * SPAN, 100, 100.3, 99.7, 100, 1000));
  return c;
}

function mexcRouter(price, bid, ask, now) {
  return async (url) => {
    const s = String(url);
    if (s.includes('/contract/ticker')) {
      return new Response(JSON.stringify({ success: true, data: { lastPrice: String(price), bid1: String(bid), ask1: String(ask), fundingRate: '0.0001', amount24: '500000', timestamp: now } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
}

describe('(0) Изолация - ADAPTIVE SHORT / REVERSE EXPERIMENTAL / established мех. Б детектор непипнати', () => {
  // sha256 (първите 16) на изходния текст - доказателство, че Direction &
  // Execution Engine НЕ е пипнал ADAPTIVE SHORT (изрично забранена зона,
  // собственик) нито REVERSE EXPERIMENTAL (отделна, вече одобрена функция,
  // непроменена тук) нито самия detectMrRegimeQuietReversal/
  // evaluateMrRegimeQuietReversalEntry (reversal структурата СИ остава
  // established, резолюцията само Я ЧЕТЕ чрез liveResult.eligible).
  const FROZEN = {
    detectAdaptiveShortMove: '736354b512a69b74',
    evaluateAdaptiveShortCandidate: 'a72decd146075cb3',
    resolveAdaptiveShortFirstTouch: '1696ce097a2495ed',
    buildReverseEarlyEntryExperimental: '29602a8c4b8e06be',
    attachReverseEarlyEntryExperimental: '626246296f612628',
    resolveReverseEarlyEntryOutcome: '806d7a8e7f1da6e1',
    detectMrRegimeQuietReversal: '936bed3b0541dd1d',
    evaluateMrRegimeQuietReversalEntry: '88e1e10f34b95eba',
    evaluateEarlyEntry15mStructureConfirmed: 'e6637e3b2b2ed807', // непроменена - живият гейт продължава да ползва "неутрално допустимо"
  };
  const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');
  for (const [name, hash] of Object.entries(FROZEN)) {
    it(`${name} е байт-за-байт непроменена от Direction & Execution Engine`, () => {
      const m = src.match(new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`));
      expect(m, `${name} not found`).toBeTruthy();
      expect(createHash('sha256').update(m[0].trim()).digest('hex').slice(0, 16)).toBe(hash);
    });
  }
});

describe('(1) detectFreshImpulseAtr - breakoutConfirmed (Bug 1) + opposite (МАГМА кръстосана проверка)', () => {
  it('breakoutConfirmed:true когато последната свещ реално е пробила triggerLevel в посоката', () => {
    // Чисто еднопосочен LONG пробив - triggerCandle.high < lastClose.
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.2, 99.9, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.3, 99.95, 100.1, 1200),
      candle(BASE + 78 * SPAN, 100.1, 100.15, 100.0, 100.1, 1100), // triggerLevel.high=100.15
      candle(BASE + 79 * SPAN, 100.1, 100.6, 100.05, 100.5, 2500), // lastClose=100.5 > 100.15
    ];
    const now = BASE + 79 * SPAN + 60000;
    const impulse = detectFreshImpulseAtr(c5, now);
    expect(impulse.direction).toBe('long');
    expect(impulse.breakoutConfirmed).toBe(true);
  });

  it('breakoutConfirmed:false когато движението е "в правилната посока" (movedRightWay) но НЕ е пробило triggerLevel - точно бъгът, посочен от собственика', () => {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.2, 99.9, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.3, 99.95, 100.1, 1200),
      candle(BASE + 78 * SPAN, 100.1, 100.6, 100.0, 100.1, 1100), // triggerLevel.high=100.6 (далеч над)
      candle(BASE + 79 * SPAN, 100.1, 100.35, 100.05, 100.3, 2500), // lastClose=100.3 > extremeVal(99.9) но < triggerLevel(100.6)
    ];
    const now = BASE + 79 * SPAN + 60000;
    const impulse = detectFreshImpulseAtr(c5, now);
    expect(impulse.direction).toBe('long');
    expect(impulse.breakoutConfirmed).toBe(false); // movedRightWay:true (установено поведение, непроменено), но пробивът не е потвърден
  });

  it('opposite разкрива структурно валидния насрещен кандидат, вместо да го изхвърля тихо (МАГМА казус)', () => {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.7, 99.5, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.3, 99.6, 100.0, 1050),
      candle(BASE + 78 * SPAN, 100.0, 100.25, 99.65, 100.0, 1100),
      candle(BASE + 79 * SPAN, 100.0, 100.2, 99.7, 100.0, 1500),
    ];
    const now = BASE + 79 * SPAN + 60000;
    const impulse = detectFreshImpulseAtr(c5, now);
    expect(impulse.direction).toBe('short'); // по-силната тоя тик (moveAtr), както и преди
    expect(impulse.opposite).toBeTruthy();
    expect(impulse.opposite.direction).toBe('long'); // ВЕЧЕ изложена, не изхвърлена
  });

  it('opposite:null когато няма структурно валиден кандидат в обратна посока (нормалният случай)', () => {
    const { marketResult } = (() => {
      const c5 = [...flatBaseline(80),
        candle(BASE + 80 * SPAN, 100, 100.2, 98.5, 98.8, 1500),
        candle(BASE + 81 * SPAN, 98.8, 99.0, 98.6, 98.9, 1000),
        candle(BASE + 82 * SPAN, 98.9, 101, 98.8, 100.5, 1200),
        candle(BASE + 83 * SPAN, 100.5, 108, 100.4, 107, 3000),
      ];
      return { marketResult: { c5Closed: c5 } };
    })();
    const now = BASE + 83 * SPAN + 180000;
    const impulse = detectFreshImpulseAtr(marketResult.c5Closed, now);
    expect(impulse.direction).toBe('long');
    expect(impulse.opposite).toBeNull();
  });
});

describe('(2) evaluateEarlyEntry15mStructureBreakConfirmed - положително потвърждение (Bug 2 helper)', () => {
  const span15 = 900000;
  function rangeCandles() {
    const c = [];
    for (let i = 0; i < 6; i++) c.push(candle(i * span15, 100, 105, 95, 100, 1000));
    return c;
  }
  it('brokeInDirection:true при реален пробив НАД диапазона за long', () => {
    const c15Closed = [...rangeCandles(), candle(6 * span15, 105, 111, 104.5, 110, 1000)];
    expect(evaluateEarlyEntry15mStructureBreakConfirmed({ direction: 'long', c15Closed }).brokeInDirection).toBe(true);
    expect(evaluateEarlyEntry15mStructureBreakConfirmed({ direction: 'short', c15Closed }).brokeInDirection).toBe(false);
  });
  it('brokeInDirection:true при реален пробив ПОД диапазона за short', () => {
    const c15Closed = [...rangeCandles(), candle(6 * span15, 95, 95.5, 89, 90, 1000)];
    expect(evaluateEarlyEntry15mStructureBreakConfirmed({ direction: 'short', c15Closed }).brokeInDirection).toBe(true);
    expect(evaluateEarlyEntry15mStructureBreakConfirmed({ direction: 'long', c15Closed }).brokeInDirection).toBe(false);
  });
  it('brokeInDirection:false при неутрална (вътре в диапазона) структура - ЗА РАЗЛИКА от старата evaluateEarlyEntry15mStructureConfirmed, тук "липса на противоречие" НЕ е достатъчно', () => {
    const c15Closed = [...rangeCandles(), candle(6 * span15, 101, 103, 99, 102, 1000)];
    expect(evaluateEarlyEntry15mStructureBreakConfirmed({ direction: 'long', c15Closed }).brokeInDirection).toBe(false);
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'long', c15Closed }).structureConfirmed).toBe(true); // старата, непроменена - "неутрално допустимо"
  });
  it('недостатъчна история -> false (честно, НЕ true както старата лека версия)', () => {
    expect(evaluateEarlyEntry15mStructureBreakConfirmed({ direction: 'long', c15Closed: undefined }).brokeInDirection).toBe(false);
    expect(evaluateEarlyEntry15mStructureBreakConfirmed({ direction: 'long', c15Closed: rangeCandles() }).brokeInDirection).toBe(false);
  });
});

describe('(3) evaluateEarlyEntryFlowContext - реюз на established "знак на OI/CVD" идиом (Bug 3)', () => {
  it('contradicts:true САМО когато ВСИЧКИ налични сигнали сочат обратно (т.2 - "нито един отделен индикатор сам по себе си")', () => {
    const marketResult = { oiDeltaPct: -2.26, takerDelta5m: -6.42, takerDelta15m: -4.07 };
    const flow = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult });
    expect(flow.available).toBe(true);
    expect(flow.contradicts).toBe(true);
  });
  it('contradicts:false при смесени сигнали (не всички обратно)', () => {
    const marketResult = { oiDeltaPct: -2.26, takerDelta5m: 6.42, takerDelta15m: 4.07 };
    const flow = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult });
    expect(flow.contradicts).toBe(false);
  });
  it('available:false когато няма никакви данни - честно UNKNOWN, никога фабрикувано противоречие', () => {
    const flow = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: {} });
    expect(flow.available).toBe(false);
    expect(flow.contradicts).toBe(false);
  });
  it('реалните MAGMA стойности потвърждават LONG, противоречат на SHORT', () => {
    const marketResult = { oiDeltaPct: 2.2598789151147667, takerDelta5m: 6.423231100002795, takerDelta15m: 4.072217362665164 };
    expect(evaluateEarlyEntryFlowContext({ direction: 'long', marketResult }).contradicts).toBe(false);
    expect(evaluateEarlyEntryFlowContext({ direction: 'short', marketResult }).contradicts).toBe(true);
  });
});

describe('(4) МАГМА РЕГРЕСИЯ - пълен тръбопровод (attemptEarlyEntryLivePromotion), реалните заснети OI/taker-flow стойности', () => {
  function magmaPatternFixture() {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.7, 99.5, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.3, 99.6, 100.0, 1050),
      candle(BASE + 78 * SPAN, 100.0, 100.25, 99.65, 100.0, 1100),
      candle(BASE + 79 * SPAN, 100.0, 100.2, 99.7, 100.0, 1500),
    ];
    const now = BASE + 79 * SPAN + 60000;
    return { now, c5 };
  }

  it('БЕЗ OI/taker-flow данни - SHORT (по-силният структурен кандидат тоя тик) ВЛИЗА нормално (контролен случай - двигателят не блокира без основание)', async () => {
    const { now, c5 } = magmaPatternFixture();
    const marketResult = { price: 100.0, atr1h: 2, support: null, resistance: 101, vpVal: null, vpVah: null, targetDirection: 'short', targetPrice: 90, targetMagnets: [], c5Closed: c5 };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-magma-control', symbol: 'MAGMACONTROLUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.direction).toBe('short');
    expect(episode.earlyEntry.directionRegime.flow.available).toBe(false);
  });

  it('С реалните MAGMA OI/taker-flow стойности (бичи, противоречащи на SHORT) - SHORT НЕ влиза, системата ЧАКА (МАГМА казус, т.3 от директивата)', async () => {
    const { now, c5 } = magmaPatternFixture();
    const marketResult = {
      price: 100.0, atr1h: 2, support: null, resistance: 101, vpVal: null, vpVah: null, targetDirection: 'short', targetPrice: 90, targetMagnets: [], c5Closed: c5,
      // Реални заснети MAGMA стойности (queueImpulseNoEntry.anomalyContext.snapshot, episode ffeb19c0c379f2b6c865).
      oiDeltaPct: 2.2598789151147667, takerDelta5m: 6.423231100002795, takerDelta15m: 4.072217362665164,
    };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-magma-blocked', symbol: 'MAGMABLOCKEDUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeFalsy(); // НЕ изпратен SHORT
    expect(episode.earlyEntryDirectionWait).toBeTruthy();
    expect(episode.earlyEntryDirectionWait.reason).toBe('opposite_continuation_confirmed_by_flow');
    expect(episode.earlyEntryDirectionWait.opposite.direction).toBe('long');
  });

  it('симетрично огледало на МАГМА (конструиран казус - НЕ реален исторически) - LONG като погрешен кандидат, мечи поток блокира', async () => {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.5, 99.3, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.4, 99.7, 100.0, 1050),
      candle(BASE + 78 * SPAN, 100.0, 100.35, 99.75, 100.0, 1100),
      candle(BASE + 79 * SPAN, 100.0, 100.3, 99.8, 100.0, 1500),
    ];
    const now = BASE + 79 * SPAN + 60000;
    const marketResult = {
      price: 100.0, atr1h: 2, support: 99, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5,
      oiDeltaPct: -2.26, takerDelta5m: -6.42, takerDelta15m: -4.07,
    };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-mirror-blocked', symbol: 'MIRRORBLOCKEDUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeFalsy();
    expect(episode.earlyEntryDirectionWait.reason).toBe('opposite_continuation_confirmed_by_flow');
    expect(episode.earlyEntryDirectionWait.direction).toBe('long');
    expect(episode.earlyEntryDirectionWait.opposite.direction).toBe('short');
  });
});

describe('(5) ТИХ ОБРАТ (мех. Б) под новия двигател - реюз на established buildQuietReversalFixture (worker-early-entry-live-gate.test.js)', () => {
  function quietReversalFixture() {
    const c5 = [...flatBaseline(70),
      candle(BASE + 70 * SPAN, 100, 100.1, 99.5, 99.6, 1200),
      candle(BASE + 71 * SPAN, 99.6, 99.75, 99.55, 99.7, 700),
      candle(BASE + 72 * SPAN, 99.7, 99.9, 99.65, 99.85, 1000),
      candle(BASE + 73 * SPAN, 99.85, 100.05, 99.8, 100.0, 1500),
    ];
    const now = BASE + 73 * SPAN + 60000;
    return { now, c5 };
  }

  it('без поточни данни -> обратът ВЛИЗА нормално (мех. Б си остава структурно потвърден от detectMrRegimeQuietReversal, установена логика)', async () => {
    const { now, c5 } = quietReversalFixture();
    const marketResult = { price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5 };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-qr-noflow', symbol: 'QRNOFLOWUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.directionRegime.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.LONG_REVERSAL);
  });

  it('с поддържащ (бичи) поток -> обратът ВЛИЗА, regime=long_reversal', async () => {
    const { now, c5 } = quietReversalFixture();
    const marketResult = { price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5, oiDeltaPct: 1.5, takerDelta5m: 2.0, takerDelta15m: 1.0 };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-qr-bull', symbol: 'QRBULLUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.directionRegime.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.LONG_REVERSAL);
  });

  it('с противоречащ (мечи) поток -> обратът ЧАКА, НЕ влиза', async () => {
    const { now, c5 } = quietReversalFixture();
    const marketResult = { price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5, oiDeltaPct: -1.5, takerDelta5m: -2.0, takerDelta15m: -1.0 };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-qr-bear', symbol: 'QRBEARUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeFalsy();
    expect(episode.earlyEntryGateMiss.reason).toBe('direction_engine_wait:reversal_contradicted_by_flow');
  });
});

describe('(6) resolveEarlyEntryDirectionRegime - unit контракт', () => {
  const baseMarket = { c5Closed: [] };
  it('mechanism "a" без breakoutConfirmed -> WAIT (Bug 1 изисква положително потвърждение)', () => {
    const impulse = { direction: 'long', breakoutConfirmed: false, opposite: null };
    const r = resolveEarlyEntryDirectionRegime({ direction: 'long', mechanism: 'a', impulse, marketResult: baseMarket });
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('continuation_breakout_not_confirmed');
  });
  it('mechanism "a" с breakoutConfirmed и без противоречащ поток -> LONG_CONTINUATION/SHORT_CONTINUATION', () => {
    const impulse = { direction: 'long', breakoutConfirmed: true, opposite: null };
    const r = resolveEarlyEntryDirectionRegime({ direction: 'long', mechanism: 'a', impulse, marketResult: baseMarket });
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.LONG_CONTINUATION);
  });
  it('mechanism "a" с breakoutConfirmed НО противоречащ поток -> WAIT', () => {
    const impulse = { direction: 'short', breakoutConfirmed: true, opposite: null };
    const marketResult = { oiDeltaPct: 5, takerDelta5m: 5, takerDelta15m: 5 }; // всички бичи, противоречат на short
    const r = resolveEarlyEntryDirectionRegime({ direction: 'short', mechanism: 'a', impulse, marketResult });
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('continuation_contradicted_by_flow');
  });
  it('насрещен структурно валиден кандидат + поддържащ ГО поток, докато избраната посока няма поток -> WAIT (без значение на breakoutConfirmed на избраната - МАГМА)', () => {
    const impulse = { direction: 'short', breakoutConfirmed: true, opposite: { direction: 'long', breakoutConfirmed: false } };
    const marketResult = { oiDeltaPct: 2, takerDelta5m: 2, takerDelta15m: 2 }; // бичи - потвърждава LONG (opposite), противоречи на SHORT (избраната)
    const r = resolveEarlyEntryDirectionRegime({ direction: 'short', mechanism: 'a', impulse, marketResult });
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('opposite_continuation_confirmed_by_flow');
  });
});

describe('(7) ПЛАН ЗА УПРАВЛЕНИЕ НА ПРОДЪЛЖАВАЩО ДВИЖЕНИЕ - чисто известителен, без автоматична промяна на позицията', () => {
  it('breakeven при +1R нетно, trailing от established MAX CHASE ATR множител, partialExit ЧЕСТНО некалибриран', () => {
    const plan = buildEarlyEntryManagementPlan({ direction: 'long', entryPrice: 100, sl: 98, atr5m: 0.6, totalCostPct: 0.2 });
    expect(plan.notificationOnly).toBe(true);
    expect(plan.breakeven.triggerAtPrice).toBe(102); // entry + 1x(entry-sl)
    expect(plan.breakeven.moveStopTo).toBeCloseTo(100.2, 5); // нетно, след totalCostPct
    expect(plan.trailing.startsAfterRMultiple).toBe(1);
    expect(plan.trailing.rule).toBe('only_moves_favorably');
    expect(plan.partialExit.calibrated).toBe(false); // НЕ фабрикуван праг - открит въпрос за реална MFE/R калибровка
  });
  it('симетрично за SHORT', () => {
    const plan = buildEarlyEntryManagementPlan({ direction: 'short', entryPrice: 100, sl: 102, atr5m: 0.6, totalCostPct: 0.2 });
    expect(plan.breakeven.triggerAtPrice).toBe(98);
    expect(plan.breakeven.moveStopTo).toBeCloseTo(99.8, 5);
  });
  it('null при липсващ SL/entry (чиста защита, не гейтва ENTRY-то самото)', () => {
    expect(buildEarlyEntryManagementPlan({ direction: 'long', entryPrice: null, sl: 98 })).toBeNull();
    expect(buildEarlyEntryManagementPlan({ direction: 'long', entryPrice: 100, sl: 100 })).toBeNull(); // нулев риск, недефинирано R
  });
});
