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
//
// ПОПРАВКА (29.12.2026, собственик, независим преглед на commit 61f41da) -
// Етап I.3 бе ВРЕМЕННО пренастроило magmaPatternFixture/"magma" свещните
// масиви по-долу (инжектирайки изкуствен close-пробив в последната свещ),
// САМО за да продължат секции (4)/(10) да връщат старите "SHORT влиза"
// резултати под новия evaluateMrRegimeStructureBreakConfirmed5m гейт. Това
// обърка две отделни неща: candle МАСИВЪТ е и винаги е бил синтетичен
// (виж по-горе), докато oiDeltaPct/takerDelta5m/takerDelta15m СА точните
// реални заснети стойности. Тюнинг на СИНТЕТИЧНИТЕ свещи, за да се "спаси"
// резултат, заявен с РЕАЛНИ делти, създава невярно впечатление, че реалният
// MAGMA инцидент би минал новия структурен гейт - нещо, което НЕ МОЖЕМ да
// докажем без суровата история. Candle масивите в секции (4)/(10) са
// ВЪРНАТИ към оригиналната форма (established преди Етап I.3); честният
// резултат под текущия код (WAIT, не вход - виж тестовете по-долу) остава
// точно такъв, какъвто го дава кодът - не коригиран назад, за да съвпадне
// с по-старо очакване.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import worker, {
  detectFreshImpulseAtr, evaluateEarlyEntry15mStructureConfirmed, evaluateEarlyEntry15mStructureBreakConfirmed,
  evaluateEarlyEntryFlowContext, resolveEarlyEntryDirectionRegime, EARLY_ENTRY_DIRECTION_REGIME,
  buildEarlyEntryManagementPlan, evaluateEarlyEntryShadowForMember, attemptEarlyEntryLivePromotion,
  pickImpulseForDirection, buildQueueFastLookMarketResult, detectMrRegimeQuietReversal,
  resolveEarlyEntryAllowedMechanisms, evaluateEarlyEntryManagementNotification, advanceEarlyEntryManagementPlan,
  buildEarlyEntryManagementNotificationText, attemptEarlyEntryConflictResolution, isEarlyEntryManagementActive,
  resolveUnifiedDirectionRegime, UNIFIED_DIRECTION_RULE, UNIFIED_DIRECTION_REGIME,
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

describe('(3) evaluateEarlyEntryFlowContext - т.1/2 поправка (28.12.2026, собственик, follow-up) - OI/дельта са diagnostic, единственият глас е АБСОЛЮТНОТО НИВО на taker buy pressure', () => {
  it('OI сам (oiParticipation) никога не дава contradicts, дори категорично обратен знак', () => {
    const flow = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: { oiDeltaPct: -5 } });
    expect(flow.oiParticipation).toBe(false);
    expect(flow.available).toBe(false); // OI не е "available" флоу сигнал - само diagnostic
    expect(flow.contradicts).toBe(false);
  });
  it('taker делта сама (takerDelta) никога не дава contradicts - "20->30% купувачи все още не е бичи поток, щом продажбите доминират"', () => {
    // delta +10 (20%->30%) е БИЧИ ПО ЗНАК, но нивото остава категорично под 50% -
    // тук симулираме точно тоя случай: делта положителна, НО абсолютното ниво (под 50%) казва обратното.
    const flow = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: { takerDelta5m: 10, takerBuyPressure: 30 } });
    expect(flow.takerDelta).toBe(true); // делтата сама би изглеждала "бичи"
    expect(flow.takerLevel).toBe(false); // но нивото (30% купувачи) категорично НЕ е
    expect(flow.contradicts).toBe(true); // решава НИВОТО, не делтата
  });
  it('ПОПРАВКА (29.12.2026, собственик, независим преглед) - takerBuyPressure точно 50% е честен НЕУТРАЛЕН прочит, не потвърдено противоречие за ДВЕТЕ посоки едновременно - available:true (данните съществуват), contradicts:false, takerLevel:null (нито една посока не гласува)', () => {
    const marketResult = { takerBuyPressure: 50 };
    const flowLong = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult });
    const flowShort = evaluateEarlyEntryFlowContext({ direction: 'short', marketResult });
    expect(flowLong.available).toBe(true);
    expect(flowLong.takerLevel).toBe(null);
    expect(flowLong.contradicts).toBe(false);
    expect(flowShort.available).toBe(true);
    expect(flowShort.takerLevel).toBe(null);
    expect(flowShort.contradicts).toBe(false);
  });
  it('available:false когато takerBuyPressure липсва - честно UNKNOWN, дори ако OI/делта са налични и категорични (никога фабрикувано потвърждение/противоречие)', () => {
    const flow = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: { oiDeltaPct: -5, takerDelta5m: -5, takerDelta15m: -5 } });
    expect(flow.available).toBe(false);
    expect(flow.contradicts).toBe(false);
  });
  it('contradicts:true когато takerBuyPressure реално доминира обратно (ниво>50% срещу LONG или <50% срещу SHORT)', () => {
    const marketResult = { takerBuyPressure: 25 };
    expect(evaluateEarlyEntryFlowContext({ direction: 'long', marketResult }).contradicts).toBe(true);
    expect(evaluateEarlyEntryFlowContext({ direction: 'short', marketResult }).contradicts).toBe(false);
  });
  it('реалните MAGMA делти (oiDeltaPct/takerDelta5m/takerDelta15m, episode ffeb19c0c379f2b6c865) - БЕЗ реално заснет takerBuyPressure в историческия snapshot - available:false И за двете посоки (честно UNKNOWN, не конструирана стойност само за да "потвърди" LONG/"блокира" SHORT)', () => {
    const marketResult = { oiDeltaPct: 2.2598789151147667, takerDelta5m: 6.423231100002795, takerDelta15m: 4.072217362665164 };
    const flowLong = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult });
    const flowShort = evaluateEarlyEntryFlowContext({ direction: 'short', marketResult });
    expect(flowLong.available).toBe(false);
    expect(flowLong.contradicts).toBe(false);
    expect(flowShort.available).toBe(false);
    expect(flowShort.contradicts).toBe(false);
    // diagnostic полетата остават видими за наблюдение, просто не гласуват
    expect(flowLong.oiParticipation).toBe(true);
    expect(flowLong.takerDelta).toBe(true);
  });
});

describe('(4) МАГМА РЕГРЕСИЯ - пълен тръбопровод (attemptEarlyEntryLivePromotion), реалните заснети OI/taker-flow стойности', () => {
  // ПОПРАВКА (29.12.2026, собственик, независим преглед на commit 61f41da) -
  // Етап I.3 бе ВРЕМЕННО променило тая фикстура (последната свещ close/low
  // 99.45/99.4 вместо оригиналните 100.0/99.7), за да инжектира изкуствен
  // close-пробив, САМО за да продължат тия тестове да връщат "SHORT влиза"
  // под новия evaluateMrRegimeStructureBreakConfirmed5m гейт. Това обърка
  // две различни неща: candle масивът по-долу е и винаги е бил СИНТЕТИЧЕН
  // (виж честната бележка в началото на файла - реалната 5м Binance история
  // за MAGMA инцидента никога не е била достъпна), докато oiDeltaPct/
  // takerDelta5m/takerDelta15m в теста по-долу СА точните реални заснети
  // стойности. Тюнинг на СИНТЕТИЧНИТЕ свещи, за да се "спаси" резултат,
  // заявен от РЕАЛНИ данни, създава невярно впечатление, че реалният MAGMA
  // инцидент би минал новия структурен гейт - нещо, което НЕ МОЖЕМ да
  // докажем, защото суровата свещна история никога не е била заснета.
  // Фикстурата по-долу е ВЪРНАТА към оригиналната (close 100.0, low 99.7,
  // established преди Етап I.3) - честният резултат под текущия код е
  // показан по-долу: WAIT, не вход. Това НЕ е регресия в тестовете - това е
  // честно разкритие, че по-строгите Етап I гейтове (breakoutConfirmed за
  // мех. А, реален close-пробив за мех. Б) вече не пускат тая конкретна
  // илюстративна свещна форма - не знаем дали РЕАЛНИТЕ MAGMA свещи биха
  // минали или не биха минали тия гейтове.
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

  it('ЧЕСТНО (29.12.2026, собственик, независим преглед) - БЕЗ OI/taker-flow данни, с оригиналната (винаги синтетична) свещна форма - мех. А отказва (breakoutConfirmed:false), мех. Б отказва (реален close-пробив липсва) -> WAIT, не вход. Не знаем дали реалните MAGMA свещи биха минали тоя гейт - само че тая конкретна илюстративна форма не минава.', async () => {
    const { now, c5 } = magmaPatternFixture();
    const marketResult = { price: 100.0, atr1h: 2, support: null, resistance: 101, vpVal: null, vpVah: null, targetDirection: 'short', targetPrice: 90, targetMagnets: [], c5Closed: c5 };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-magma-control', symbol: 'MAGMACONTROLUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeFalsy();
    expect(episode.earlyEntryDirectionWait).toBeTruthy();
    expect(episode.earlyEntryDirectionWait.reason).toBe('continuation_breakout_not_confirmed');
  });

  it('ЧЕСТНО (29.12.2026, собственик, независим преглед) - реалните заснети MAGMA делти (queueImpulseNoEntry.anomalyContext.snapshot, episode ffeb19c0c379f2b6c865; БЕЗ реално заснет takerBuyPressure в тоя исторически snapshot), с оригиналната (винаги синтетична) свещна форма -> СЪЩИЯТ WAIT като контролния случай - флоу данните дори не достигат до оценка, защото мех. А/Б вече честно отказват на структурно ниво, ПРЕДИ flow проверката изобщо да се стигне. Тая фикстура НЕ доказва нито че реалният инцидент би влязъл, нито че би чакал - само че candle ФОРМАТА, с която разполагаме (винаги илюстративна), не минава текущите гейтове.', async () => {
    const { now, c5 } = magmaPatternFixture();
    const marketResult = {
      price: 100.0, atr1h: 2, support: null, resistance: 101, vpVal: null, vpVah: null, targetDirection: 'short', targetPrice: 90, targetMagnets: [], c5Closed: c5,
      // Реални заснети MAGMA стойности (queueImpulseNoEntry.anomalyContext.snapshot, episode ffeb19c0c379f2b6c865) -
      // ЧЕСТНО липсва реално заснет takerBuyPressure (абсолютно ниво) в тоя исторически snapshot.
      oiDeltaPct: 2.2598789151147667, takerDelta5m: 6.423231100002795, takerDelta15m: 4.072217362665164,
    };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-magma-blocked', symbol: 'MAGMABLOCKEDUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeFalsy();
    expect(episode.earlyEntryDirectionWait).toBeTruthy();
    expect(episode.earlyEntryDirectionWait.reason).toBe('continuation_breakout_not_confirmed');
  });

  it('ИЛЮСТРАТИВЕН (синтетичен, НЕ реален исторически запис) - когато marketResult.takerBuyPressure Е РЕАЛНО наличен (какъвто е на всеки жив тик) и категорично показва доминиращи купувачи - SHORT НЕ влиза, системата ЧАКА', async () => {
    const { now, c5 } = magmaPatternFixture();
    const marketResult = {
      price: 100.0, atr1h: 2, support: null, resistance: 101, vpVal: null, vpVah: null, targetDirection: 'short', targetPrice: 90, targetMagnets: [], c5Closed: c5,
      takerBuyPressure: 72, // синтетична, илюстративна стойност - категорично >50%, не реален MAGMA запис
    };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-magma-blocked-live', symbol: 'MAGMABLOCKEDLIVEUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntry).toBeFalsy(); // НЕ изпратен SHORT
    // ПОПРАВКА (29.12.2026, собственик) - оригиналната (винаги синтетична,
    // established) свещна форма е ВЪРНАТА (виж бележката над
    // magmaPatternFixture) - тук опозиционната LONG проверка (established,
    // непроменена от Етап I.3) отказва SHORT заради по-добре поддържания
    // насрещен LONG кандидат, преди изобщо да се стигне до мех.-специфична
    // (А/Б) проверка.
    expect(episode.earlyEntryDirectionWait).toBeTruthy();
    expect(episode.earlyEntryDirectionWait.reason).toBe('opposite_continuation_confirmed_by_flow');
    expect(episode.earlyEntryDirectionWait.opposite.direction).toBe('long');
  });

  it('симетрично огледало (конструиран казус - НЕ реален исторически) - LONG като погрешен кандидат, реално доминиращи продавачи (takerBuyPressure) блокират', async () => {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.5, 99.3, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.4, 99.7, 100.0, 1050),
      candle(BASE + 78 * SPAN, 100.0, 100.35, 99.75, 100.0, 1100),
      candle(BASE + 79 * SPAN, 100.0, 100.3, 99.8, 100.0, 1500),
    ];
    const now = BASE + 79 * SPAN + 60000;
    const marketResult = {
      price: 100.0, atr1h: 2, support: 99, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5,
      takerBuyPressure: 28, // синтетична, илюстративна стойност - категорично <50%, огледало на теста по-горе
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
    // Етап I.3 (29.12.2026) - последната затворена свещ вече РЕАЛНО затваря
    // над диапазона на предходните 6 (flatBaseline high=100.3) - виж
    // evaluateMrRegimeStructureBreakConfirmed5m.
    const c5 = [...flatBaseline(70),
      candle(BASE + 70 * SPAN, 100, 100.1, 99.3, 99.6, 1200),
      candle(BASE + 71 * SPAN, 99.6, 99.75, 99.55, 99.7, 700),
      candle(BASE + 72 * SPAN, 99.7, 99.9, 99.65, 99.85, 1000),
      candle(BASE + 73 * SPAN, 99.85, 100.5, 99.8, 100.4, 1500),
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
    const marketResult = { price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5, takerBuyPressure: 32 };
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
    const marketResult = { takerBuyPressure: 70 }; // реално доминиращи купувачи, противоречат на short
    const r = resolveEarlyEntryDirectionRegime({ direction: 'short', mechanism: 'a', impulse, marketResult });
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('continuation_contradicted_by_flow');
  });
  it('насрещен структурно валиден кандидат + поддържащ ГО поток, докато избраната посока няма поток -> WAIT (без значение на breakoutConfirmed на избраната - МАГМА)', () => {
    const impulse = { direction: 'short', breakoutConfirmed: true, opposite: { direction: 'long', breakoutConfirmed: false } };
    const marketResult = { takerBuyPressure: 63 }; // реално доминиращи купувачи - потвърждава LONG (opposite), противоречи на SHORT (избраната)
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

// (8) MR STANDARD ИНТЕГРАЦИЯ (28.12.2026, собственик, т.1 от новата директива
// след преглед "в принцип одобрено") - СЪЩИЯТ resolveEarlyEntryDirectionRegime/
// evaluateEarlyEntryFlowContext/detectFreshImpulseAtr, сега вплетен и в
// processWatchlistSymbol (MEAN REVERSION == мех. Б, TREND CONTINUATION ==
// мех. А), не само в EARLY ENTRY пътя. MEAN REVERSION/TREND CONTINUATION са
// НЕЗАВИСИМИ established state machines (SETUP/ARMED/ENTRY, базирани на
// TARGET/confidence/trap/auction/migration score-ове) - за разлика от EARLY
// ENTRY, entryResult.direction/trendEntryResult.direction МОЖЕ да е
// по-слабата (opposite) страна на detectFreshImpulseAtr тоя тик (точно
// документирания SUI конфликт кейс - виж коментарите в
// pickImpulseForDirection/processWatchlistSymbol) - затова pickImpulseForDirection
// (чист адаптер, тествана ПООТДЕЛНО тук) е нужен, за да получи
// resolveEarlyEntryDirectionRegime impulse.direction===direction, както
// очаква.
//
// ЧЕСТНО ЗА ДАННИТЕ: "SUI-pattern" фикстурата по-долу е ИЗЦЯЛО синтетичен
// конструкт, вдъхновен от документирания в кода коментар (виж
// calcTrendContinuationSetupState/trendSetupCanFire по-горе в worker.js -
// "TARGET SHORT + TREND CONTINUATION LONG едновременно, часове наред") - в
// тая сесия НЕ бе намерен реален SUI episode с налична сурова candle+OI/
// taker история (нито чрез код коментари, нито чрез локален достъп до
// production телеметрия), затова НЕ се представя като реален исторически
// случай, само като конструкция, доказваща че интеграцията реално хваща
// точно тоя клас конфликт. MEAN REVERSION тестовете по-долу реюзват
// ДОСЛОВНО реалните MAGMA OI/funding/taker numbers (виж честната бележка в
// началото на тоя файл) - приложени тук към HYPOTHETICAL MEAN REVERSION
// mapping (мех. Б), не защото MAGMA реално е минал през MR STANDARD пътя
// (той мина през EARLY ENTRY, виж (4) по-горе) - целта тук е да докаже, че
// СЪЩИТЕ реални числа, приложени през НОВИЯ MR STANDARD wiring, дават СЪЩИЯ
// честен WAIT резултат.
describe('(8) pickImpulseForDirection - чист адаптер, нулева нова detection логика', () => {
  const sui = [...flatBaseline(76),
    candle(BASE + 76 * SPAN, 100, 100.7, 99.5, 100.0, 1000),
    candle(BASE + 77 * SPAN, 100.0, 100.3, 99.6, 100.0, 1050),
    candle(BASE + 78 * SPAN, 100.0, 100.25, 99.65, 100.0, 1100),
    candle(BASE + 79 * SPAN, 100.0, 100.2, 99.7, 100.0, 1500),
  ];
  const now = BASE + 79 * SPAN + 60000;
  const raw = detectFreshImpulseAtr(sui, now); // winner: short, opposite: long (МАГМА структура, реюзната тук)

  it('direction===rawImpulse.direction -> връща rawImpulse непроменен (passthrough)', () => {
    expect(pickImpulseForDirection(raw, 'short')).toBe(raw);
  });

  it('direction===rawImpulse.opposite.direction -> размяна на ролите (opposite става "собствен", rawImpulse става негов opposite)', () => {
    const swapped = pickImpulseForDirection(raw, 'long');
    expect(swapped.direction).toBe('long');
    expect(swapped.breakoutConfirmed).toBe(raw.opposite.breakoutConfirmed);
    expect(swapped.opposite.direction).toBe('short');
    expect(swapped.opposite.breakoutConfirmed).toBe(raw.breakoutConfirmed);
  });

  it('нито rawImpulse, нито opposite съвпадат с direction -> null (честно "няма съответстващ кандидат")', () => {
    expect(pickImpulseForDirection(raw, 'sideways')).toBeNull();
  });

  it('rawImpulse:null -> null (защита, не хвърля)', () => {
    expect(pickImpulseForDirection(null, 'long')).toBeNull();
  });
});

describe('(9) MR STANDARD - TREND CONTINUATION (мех. А) през resolveEarlyEntryDirectionRegime', () => {
  const sui = [...flatBaseline(76),
    candle(BASE + 76 * SPAN, 100, 100.7, 99.5, 100.0, 1000),
    candle(BASE + 77 * SPAN, 100.0, 100.3, 99.6, 100.0, 1050),
    candle(BASE + 78 * SPAN, 100.0, 100.25, 99.65, 100.0, 1100),
    candle(BASE + 79 * SPAN, 100.0, 100.2, 99.7, 100.0, 1500),
  ];
  const now = BASE + 79 * SPAN + 60000;

  it('SUI-pattern (синтетичен) - TREND CONTINUATION LONG (по-слабата/opposite страна тоя тик), докато реално доминиращи продавачи потвърждават насрещния SHORT победител -> WAIT', () => {
    const raw = detectFreshImpulseAtr(sui, now);
    const marketResult = { c5Closed: sui, c15Closed: [], takerBuyPressure: 30 };
    const regime = resolveEarlyEntryDirectionRegime({
      direction: 'long', mechanism: 'a', impulse: pickImpulseForDirection(raw, 'long'), marketResult,
    });
    expect(regime.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(regime.reason).toBe('opposite_continuation_confirmed_by_flow');
    expect(regime.opposite.direction).toBe('short');
  });

  it('контролен - TREND CONTINUATION в реално потвърдена (breakoutConfirmed) посока, без противоречащ поток -> firing, не WAIT', () => {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.2, 99.9, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.3, 99.95, 100.1, 1200),
      candle(BASE + 78 * SPAN, 100.1, 100.15, 100.0, 100.1, 1100),
      candle(BASE + 79 * SPAN, 100.1, 100.6, 100.05, 100.5, 2500), // пробив над triggerLevel (100.15)
    ];
    const raw = detectFreshImpulseAtr(c5, BASE + 79 * SPAN + 60000);
    const regime = resolveEarlyEntryDirectionRegime({
      direction: 'long', mechanism: 'a', impulse: pickImpulseForDirection(raw, 'long'), marketResult: { c5Closed: c5, c15Closed: [] },
    });
    expect(regime.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.LONG_CONTINUATION);
  });
});

describe('(10) MR STANDARD - MEAN REVERSION (мех. Б) през resolveEarlyEntryDirectionRegime, с реални MAGMA числа, приложени към новия wiring', () => {
  // ПОПРАВКА (29.12.2026, собственик, независим преглед на commit 61f41da) -
  // Етап I.3 бе ВРЕМЕННО инжектирало изкуствен close-пробив в последната
  // свещ (99.45/99.4), само за да "спаси" старите assertion-и под новия
  // структурен гейт - виж идентичната бележка над magmaPatternFixture в
  // секция (4). Candle масивът тук е и винаги е бил СИНТЕТИЧЕН (суровата
  // 5м Binance история за MAGMA никога не е била заснета) - върнат към
  // оригиналната форма (close 100.0, low 99.7). oiDeltaPct/takerDelta
  // остават извън тая секция (директно resolveEarlyEntryDirectionRegime
  // извиквания, не през marketResult с реални делти) - само takerBuyPressure
  // тук е илюстративен/синтетичен, изрично означен като такъв.
  const magma = [...flatBaseline(76),
    candle(BASE + 76 * SPAN, 100, 100.7, 99.5, 100.0, 1000),
    candle(BASE + 77 * SPAN, 100.0, 100.3, 99.6, 100.0, 1050),
    candle(BASE + 78 * SPAN, 100.0, 100.25, 99.65, 100.0, 1100),
    candle(BASE + 79 * SPAN, 100.0, 100.2, 99.7, 100.0, 1500),
  ];
  const now = BASE + 79 * SPAN + 60000;

  it('ИЛЮСТРАТИВЕН (синтетичен takerBuyPressure, какъвто е реално наличен на всеки жив тик) бичи поток срещу MEAN REVERSION SHORT (hypothetical mapping) -> WAIT, насрещен LONG потвърден от потока (established поведение, непроменено от оригиналната, винаги синтетична свещна форма)', () => {
    const raw = detectFreshImpulseAtr(magma, now);
    const marketResult = { c5Closed: magma, c15Closed: [], takerBuyPressure: 68 };
    const regime = resolveEarlyEntryDirectionRegime({
      direction: 'short', mechanism: 'b', impulse: pickImpulseForDirection(raw, 'short'), marketResult,
    });
    expect(regime.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(regime.reason).toBe('opposite_continuation_confirmed_by_flow');
    expect(regime.opposite.direction).toBe('long');
  });

  it('ЧЕСТНО (29.12.2026, собственик, независим преглед) - контролен, без поток данни, с оригиналната (винаги синтетична) свещна форма -> WAIT, reason=reversal_structure_not_confirmed (реален close-пробив липсва). ЗАБЕЛЕЖКА: преди Етап I.3 тая форма минаваше към SHORT_REVERSAL (по-старият, по-слаб гейт за мех. Б) - по-строгият реален close-пробив гейт вече честно отказва тая конкретна илюстративна форма. Не знаем дали РЕАЛНИТЕ MAGMA свещи биха минали или не биха минали тоя гейт, защото суровата история никога не е била заснета - знаем само, че тая синтетична форма вече не минава.', () => {
    const raw = detectFreshImpulseAtr(magma, now);
    const regime = resolveEarlyEntryDirectionRegime({
      direction: 'short', mechanism: 'b', impulse: pickImpulseForDirection(raw, 'short'), marketResult: { c5Closed: magma, c15Closed: [] },
    });
    expect(regime.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(regime.reason).toBe('reversal_structure_not_confirmed');
  });
});

describe('(11) wiring в processWatchlistSymbol - ЕДИН споделен unifiedDirectionRegime гейтва MEAN REVERSION/TREND CONTINUATION/RELOAD (29.12.2026, Етап II, т.1 - "три алтернативни сценария (начало/обрат/втора възможност), един валиден стига, реален конфликт -> WAIT")', () => {
  const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');

  it('unifiedCandidates/unifiedDirectionRegime смятани ВЕДНЪЖ, ПРЕДИ И ТРИТЕ блока (mean_reversion ENTRY/trend_continuation ENTRY/RELOAD) - Правило 1 от trendEntryResult, Правило 2 от entryResult, Правило 3 от reloadFired', () => {
    const idx = src.indexOf('const unifiedCandidates = [];');
    expect(idx).toBeGreaterThan(-1);
    const block = src.slice(idx, idx + 1500);
    expect(block).toContain('UNIFIED_DIRECTION_RULE.IMPULSE_START, direction: trendEntryResult.direction');
    expect(block).toContain('UNIFIED_DIRECTION_RULE.ACTUAL_REVERSAL, direction: entryResult.direction');
    expect(block).toContain('if (reloadFired) {');
    expect(block).toContain('UNIFIED_DIRECTION_RULE.TREND_SECOND_CHANCE, direction: reloadDirection');
    const regimeIdx = block.indexOf('const unifiedDirectionRegime = resolveUnifiedDirectionRegime({ candidates: unifiedCandidates, marketResult: ereScanResult });');
    expect(regimeIdx).toBeGreaterThan(-1);
    // Правило 1/2 construction, и трите Правила, ПРЕДИ самата resolveUnifiedDirectionRegime поръчка.
    expect(block.indexOf('UNIFIED_DIRECTION_RULE.IMPULSE_START')).toBeLessThan(regimeIdx);
    expect(block.indexOf('UNIFIED_DIRECTION_RULE.ACTUAL_REVERSAL')).toBeLessThan(regimeIdx);
    expect(block.indexOf('UNIFIED_DIRECTION_RULE.TREND_SECOND_CHANCE')).toBeLessThan(regimeIdx);
  });

  it('MEAN REVERSION ENTRY - гейтнат срещу unifiedDirectionRegime.regime (реален конфликт/WAIT суспендира САМО известие+recordSigStat), проверен ПРЕДИ entryLines/batch.push', () => {
    const idx = src.indexOf('const unifiedDirectionRegime = resolveUnifiedDirectionRegime(');
    expect(idx).toBeGreaterThan(-1);
    const block = src.slice(idx, idx + 11000);
    const gateIdx = block.indexOf("unifiedDirectionRegime.regime !== entryResult.direction");
    const pushIdx = block.indexOf("batch.push(entryLines.join('\\n'));");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(pushIdx).toBeGreaterThan(gateIdx);
    expect(block).toContain('DIRECTION_ENGINE_WAIT mean_reversion');
  });

  it('TREND CONTINUATION ENTRY - реюзва СЪЩИЯ unifiedDirectionRegime (не собствен regime повик), гейтнат ПРЕДИ entryLines/batch.push', () => {
    const idx = src.indexOf('const unifiedDirectionRegime = resolveUnifiedDirectionRegime(');
    const block = src.slice(idx, idx + 19000);
    const gateIdx = block.indexOf("unifiedDirectionRegime.regime !== trendEntryResult.direction");
    const pushIdx = block.indexOf("batch.push(entryLines.join('\\n'));", gateIdx);
    expect(gateIdx).toBeGreaterThan(-1);
    expect(pushIdx).toBeGreaterThan(gateIdx);
    expect(block).toContain('DIRECTION_ENGINE_WAIT trend_continuation');
    // Огледално на MEAN REVERSION - никакъв собствен resolveEarlyEntryDirectionRegime повик тук вече.
    expect(block.slice(gateIdx - 400, gateIdx)).not.toContain('resolveEarlyEntryDirectionRegime(');
  });

  it('RELOAD (Правило 3) - ЗА ПЪРВИ ПЪТ кръстосано проверен срещу unifiedDirectionRegime, преди никога не беше гейтнат', () => {
    const idx = src.indexOf('if (reloadFired && unifiedDirectionRegime.regime === reloadDirection) {');
    expect(idx).toBeGreaterThan(-1);
    const block = src.slice(idx, idx + 900);
    expect(block).toContain("🔁 RELOAD");
    expect(block).toContain('} else if (reloadFired) {');
    expect(block).toContain('DIRECTION_ENGINE_WAIT reload');
  });

  it('гейтът НЕ пипа state.armed/trendArmed reset-а (вече се е случил вътре в scanSymbolSignals) - само потиска известие+recordSigStat', () => {
    // Негативна проверка - гейтовият блок не трябва да съдържа presence на
    // "state.armed = null" или "state.trendArmed = null" (тия мутации
    // остават изцяло в scanSymbolSignals, извън обхвата на тая задача).
    const idx = src.indexOf('const unifiedCandidates = [];');
    expect(idx).toBeGreaterThan(-1);
    const block = src.slice(idx, idx + 1600);
    expect(block).not.toContain('state.armed = null');
    expect(block).not.toContain('state.trendArmed = null');
  });
});

// (12) QUEUED ПУЛ - ЧЕСТНО UNKNOWN (28.12.2026, собственик, т.2 от
// директивата след преглед - "за QUEUED пула... когато данните липсват,
// маркирай UNKNOWN. Никога не позволявай UNKNOWN да се представя като
// положително потвърждение на обрат"). Самостоятелна, независима проверка
// (grep fetchOpenInterestHistWorker(/calcTakerFlowDelta( в целия worker.js -
// виж бележката в buildQueueFastLookMarketResult по-горе) потвърди: двете
// функции се викат ИЗКЛЮЧИТЕЛНО вътре в scanSymbolSignals (активния ENTRY
// път) - НИКОГА в QUEUED/FastLook цикъла (evaluateQueueImpulseForQueuedMember/
// buildQueueFastLookMarketResult), нито персистирани в mrsigstate/
// loadSymbolState за по-късна повторна употреба. Тук реално извикваме
// buildQueueFastLookMarketResult (не ръчно конструиран обект) - за да
// докажем ТОЧНО реалната форма, която QUEUED цикълът произвежда, не
// предположение за нея.
describe('(12) QUEUED пул - buildQueueFastLookMarketResult ЧЕСТНО липсва oiDeltaPct/takerDelta5m/takerDelta15m, никога не се третира като потвърждение', () => {
  function magmaPatternCandles() {
    // Етап I.3 (29.12.2026) - последната затворена свещ вече РЕАЛНО затваря
    // под диапазона на предходните 6 (99.5) - виж evaluateMrRegimeStructureBreakConfirmed5m.
    return [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.7, 99.5, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.3, 99.6, 100.0, 1050),
      candle(BASE + 78 * SPAN, 100.0, 100.25, 99.65, 100.0, 1100),
      candle(BASE + 79 * SPAN, 100.0, 100.2, 99.4, 99.45, 1500),
    ];
  }

  it('buildQueueFastLookMarketResult() реално НЕ съдържа oiDeltaPct/takerDelta5m/takerDelta15m полета (не само null - липсват изцяло)', () => {
    const c5 = magmaPatternCandles();
    const marketResult = buildQueueFastLookMarketResult([...c5, candle(BASE + 80 * SPAN, 100, 100.1, 99.9, 100, 500)], []);
    expect('oiDeltaPct' in marketResult).toBe(false);
    expect('takerDelta5m' in marketResult).toBe(false);
    expect('takerDelta15m' in marketResult).toBe(false);
  });

  it('evaluateEarlyEntryFlowContext върху реален QUEUED marketResult -> available:false, contradicts:false (ЧЕСТНО UNKNOWN, не фабрикувано потвърждение)', () => {
    const c5 = magmaPatternCandles();
    const marketResult = buildQueueFastLookMarketResult([...c5, candle(BASE + 80 * SPAN, 100, 100.1, 99.9, 100, 500)], []);
    const flowLong = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult });
    const flowShort = evaluateEarlyEntryFlowContext({ direction: 'short', marketResult });
    expect(flowLong.available).toBe(false);
    expect(flowLong.contradicts).toBe(false);
    expect(flowShort.available).toBe(false);
    expect(flowShort.contradicts).toBe(false);
  });

  it('пълен тръбопровод (attemptEarlyEntryLivePromotion) с реален QUEUED-style marketResult, лишен от flow полета - SHORT ВЛИЗА нормално (липсваща информация никога не блокира законен вход)', async () => {
    const c5 = magmaPatternCandles();
    const now = BASE + 79 * SPAN + 60000;
    const queuedMarketResult = buildQueueFastLookMarketResult([...c5, candle(BASE + 80 * SPAN, 100, 100.1, 99.9, 100, 500)], []);
    // targetDirection/targetPrice идват от FastLook-овата си собствена
    // Volume Profile изчисление (established, непроменено тук) - за тоя
    // тест гарантираме съвпадение с избраната посока (SHORT), огледално на
    // (4) по-горе, за да изолираме ТОЧНО flow-липсата, не target съвпадението.
    queuedMarketResult.targetDirection = 'short';
    queuedMarketResult.targetPrice = 90;
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-queued-control', symbol: 'QUEUEDCONTROLUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, queuedMarketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, queuedMarketResult, now);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.directionRegime.flow.available).toBe(false);
    expect(episode.earlyEntry.directionRegime.flow.contradicts).toBe(false);
  });

  it('контраст - АКО takerBuyPressure (абсолютното ниво) БЕШЕ налично (хипотетично, НЕ днешното поведение - QUEUED цикълът честно не го смята) върху СЪЩИЯ QUEUED-style обект и категорично бичи - БИ блокирало SHORT - доказва, че двигателят би хванал реалния бъг, СТИГА данните да съществуваха (днес честно не съществуват, виж тестовете по-горе)', async () => {
    const c5 = magmaPatternCandles();
    const now = BASE + 79 * SPAN + 60000;
    const queuedMarketResult = buildQueueFastLookMarketResult([...c5, candle(BASE + 80 * SPAN, 100, 100.1, 99.9, 100, 500)], []);
    queuedMarketResult.targetDirection = 'short';
    queuedMarketResult.targetPrice = 90;
    queuedMarketResult.takerBuyPressure = 70;
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-queued-hypothetical', symbol: 'QUEUEDHYPOTHETICALUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, queuedMarketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, queuedMarketResult, now);
    expect(episode.earlyEntry).toBeFalsy();
    // Етап I.3 (29.12.2026) - след реалния close-пробив (виж magmaPatternCandles
    // по-горе) LONG вече честно НЕ е shadow-кандидат (swing_level_broken_since) -
    // единична посока (SHORT), контрирана от потока, не конфликт между две.
    expect(episode.earlyEntryGateMiss).toBeTruthy();
    expect(episode.earlyEntryGateMiss.reason).toBe('direction_engine_wait:reversal_contradicted_by_flow');
  });
});

// (13) EULUSDT - реален контролен казус (28.12.2026, 01:40:15 UTC, episode
// 1213879b51fb6e898a22, т.3 от директивата). ORIGINAL (реално доставен
// EARLY ENTRY, мех. "б"/quiet_reversal_mr) SHORT: entryPrice 0.6859,
// sl 0.6961265895534599, tp 0.6592171392814966, netRiskRewardRatio≈2.336.
// REVERSE EXPERIMENTAL structuralVariant (SHADOW-само сравнение, НИКОГА
// част от решението, ИЗРИЧНО НЕ пипнат тук): sl 0.6833581003569871,
// tp 0.708275, netRiskRewardRatio≈5.774 - по-високото R:R идва главно от
// по-тесен SL, не от доказано правилна посока (собственик).
//
// ЗАМЕНЕНО (28.12.2026, координатор, СЛЕД предходната синтетична версия) -
// предходният опит (друга сесия) нямаше достъп до production домейна и
// ползваше синтетична огледална фикстура, изрично одобрена от собственика
// само като ВРЕМЕННА техническа регресия. Координиращата сесия ИМА достъп
// до /analytics-candles (https://orange-grass-d809.gabas82.workers.dev,
// token=SIGNAL15112026) и директно изтегли РЕАЛНАТА 5м MEXC futures
// свещна история [1798410000000, 1798422900000] (44 свещи, 40 затворени
// до момента на сигнала) - candles5m по-долу Е ДОСЛОВНО тая заявка,
// потвърдена ръчно: detectMrRegimeQuietReversal(closed,'short') върху нея
// намира swingAt=1798419900000, swingPrice=0.6955 (почти идентично на
// реалния запис в production - swingAt 1798416900000/swingPrice 0.6956,
// малка разлика заради 90-мин lookback прозореца на детектора спрямо
// точния исторически tick - НЕ фабрикувана цифра, директен fetch
// резултат), lastPrice=0.6861 (≈реалния entryPrice 0.6859). БЕЗ поглед
// напред - candles5m спира ТОЧНО на последната ЗАТВОРЕНА свещ преди
// сигнала (openTime+5мин <= at=1798422015437), никоя по-късна цена не е
// ползвана. OI/taker-flow данните са ЧЕСТНО UNKNOWN (marketResult без
// oiDeltaPct/takerDelta5m/takerDelta15m) - потвърдено: тоя episode e бил
// в QUEUED/TOP5 пула (queueImpulseRank.rank=5, top5History) в момента на
// сигнала, не в активния пул - точно задача 2 по-горе важи тук буквално,
// не хипотетично.
describe('(13) EULUSDT - реален контролен казус (мех. Б, SHORT) - РЕАЛНА production candle история (/analytics-candles, episode 1213879b51fb6e898a22), без поглед напред', () => {
  const candles5m = [
    { openTime: 1798410000000, open: 0.7051, high: 0.7062, low: 0.7038, close: 0.7041, volume: 33976 },
    { openTime: 1798410300000, open: 0.704, high: 0.7041, low: 0.7027, close: 0.7037, volume: 168324 },
    { openTime: 1798410600000, open: 0.7039, high: 0.7039, low: 0.7004, close: 0.7007, volume: 80515 },
    { openTime: 1798410900000, open: 0.7001, high: 0.703, low: 0.7, close: 0.702, volume: 14820 },
    { openTime: 1798411200000, open: 0.7025, high: 0.7029, low: 0.7018, close: 0.7023, volume: 4158 },
    { openTime: 1798411500000, open: 0.7024, high: 0.703, low: 0.7018, close: 0.7025, volume: 18772 },
    { openTime: 1798411800000, open: 0.7023, high: 0.7023, low: 0.7017, close: 0.7023, volume: 5073 },
    { openTime: 1798412100000, open: 0.703, high: 0.7037, low: 0.7023, close: 0.7035, volume: 5421 },
    { openTime: 1798412400000, open: 0.7038, high: 0.7049, low: 0.7037, close: 0.7038, volume: 4917 },
    { openTime: 1798412700000, open: 0.7032, high: 0.7043, low: 0.7025, close: 0.7042, volume: 4857 },
    { openTime: 1798413000000, open: 0.704, high: 0.705, low: 0.7027, close: 0.7041, volume: 4743 },
    { openTime: 1798413300000, open: 0.704, high: 0.704, low: 0.7025, close: 0.7036, volume: 4113 },
    { openTime: 1798413600000, open: 0.7035, high: 0.7036, low: 0.7024, close: 0.7028, volume: 5026 },
    { openTime: 1798413900000, open: 0.7021, high: 0.7023, low: 0.6979, close: 0.6994, volume: 74509 },
    { openTime: 1798414200000, open: 0.6997, high: 0.7024, low: 0.6987, close: 0.7001, volume: 15465 },
    { openTime: 1798414500000, open: 0.7005, high: 0.7044, low: 0.7005, close: 0.7041, volume: 11238 },
    { openTime: 1798414800000, open: 0.7042, high: 0.7046, low: 0.7035, close: 0.7038, volume: 11185 },
    { openTime: 1798415100000, open: 0.7039, high: 0.7045, low: 0.702, close: 0.7045, volume: 5133 },
    { openTime: 1798415400000, open: 0.7044, high: 0.7074, low: 0.7044, close: 0.7059, volume: 5862 },
    { openTime: 1798415700000, open: 0.7058, high: 0.7074, low: 0.7058, close: 0.7065, volume: 6539 },
    { openTime: 1798416000000, open: 0.706, high: 0.7064, low: 0.7003, close: 0.7008, volume: 6974 },
    { openTime: 1798416300000, open: 0.7009, high: 0.7009, low: 0.6942, close: 0.6942, volume: 11889 },
    { openTime: 1798416600000, open: 0.6943, high: 0.6943, low: 0.6919, close: 0.694, volume: 4665 },
    { openTime: 1798416900000, open: 0.6948, high: 0.6952, low: 0.6926, close: 0.6934, volume: 5963 },
    { openTime: 1798417200000, open: 0.6932, high: 0.6948, low: 0.6925, close: 0.6942, volume: 6435 },
    { openTime: 1798417500000, open: 0.6946, high: 0.6948, low: 0.6937, close: 0.6946, volume: 11476 },
    { openTime: 1798417800000, open: 0.6944, high: 0.6951, low: 0.6929, close: 0.6929, volume: 4944 },
    { openTime: 1798418100000, open: 0.693, high: 0.6951, low: 0.6929, close: 0.6933, volume: 73883 },
    { openTime: 1798418400000, open: 0.6935, high: 0.6942, low: 0.6929, close: 0.6934, volume: 28969 },
    { openTime: 1798418700000, open: 0.6931, high: 0.6936, low: 0.6924, close: 0.6926, volume: 5454 },
    { openTime: 1798419000000, open: 0.6927, high: 0.6933, low: 0.6903, close: 0.6924, volume: 4497 },
    { openTime: 1798419300000, open: 0.6922, high: 0.6928, low: 0.6912, close: 0.6918, volume: 4673 },
    { openTime: 1798419600000, open: 0.6922, high: 0.6944, low: 0.6918, close: 0.6942, volume: 5125 },
    { openTime: 1798419900000, open: 0.6938, high: 0.6955, low: 0.6936, close: 0.6938, volume: 4870 },
    { openTime: 1798420200000, open: 0.6939, high: 0.6942, low: 0.6926, close: 0.6927, volume: 7399 },
    { openTime: 1798420500000, open: 0.6927, high: 0.6934, low: 0.6922, close: 0.6928, volume: 65798 },
    { openTime: 1798420800000, open: 0.6925, high: 0.6927, low: 0.69, close: 0.6909, volume: 4550 },
    { openTime: 1798421100000, open: 0.6908, high: 0.6908, low: 0.6881, close: 0.6886, volume: 19357 },
    { openTime: 1798421400000, open: 0.6882, high: 0.6888, low: 0.6864, close: 0.6865, volume: 122796 },
    { openTime: 1798421700000, open: 0.6866, high: 0.6872, low: 0.6851, close: 0.6861, volume: 41651 },
  ];
  const EUL_SIGNAL_AT = 1798422015437; // реалният at на доставения EARLY ENTRY SHORT

  it('детекторът (установен, непроменен detectMrRegimeQuietReversal) реално намира SHORT обрат върху РЕАЛНИТЕ свещи - swingPrice≈0.6955 (≈реалния SL 0.6961), lastPrice≈0.6861 (≈реалния entryPrice 0.6859)', () => {
    const reversal = detectMrRegimeQuietReversal(candles5m, 'short');
    expect(reversal.found).toBe(true);
    expect(reversal.direction).toBe('short');
    expect(reversal.lastPrice).toBeCloseTo(0.6861, 3);
    expect(reversal.swingPrice).toBeCloseTo(0.6955, 3);
  });

  it('detectFreshImpulseAtr върху РЕАЛНИТЕ свещи - breakoutConfirmed:true за SHORT, без структурно валиден LONG opposite тоя тик', () => {
    const rawImpulse = detectFreshImpulseAtr(candles5m, EUL_SIGNAL_AT);
    expect(rawImpulse.direction).toBe('short');
    expect(rawImpulse.breakoutConfirmed).toBe(true);
    expect(rawImpulse.opposite).toBeNull();
  });

  it('ЧЕСТНО UNKNOWN поток (без oiDeltaPct/takerDelta5m/takerDelta15m - потвърдено: episode е бил в QUEUED/TOP5 пула тоя тик, не активния) -> resolveEarlyEntryDirectionRegime НЕ блокира - short_reversal, съвпада с реално доставения SHORT', () => {
    const rawImpulse = detectFreshImpulseAtr(candles5m, EUL_SIGNAL_AT);
    const marketResult = { c5Closed: candles5m, c15Closed: [] }; // ИЗРИЧНО без flow полета - честно UNKNOWN (QUEUED пул)
    const regime = resolveEarlyEntryDirectionRegime({
      direction: 'short', mechanism: 'b', impulse: pickImpulseForDirection(rawImpulse, 'short'), marketResult,
    });
    expect(regime.flow.available).toBe(false); // UNKNOWN, не фабрикувано потвърждение
    expect(regime.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.SHORT_REVERSAL); // не WAIT - съвпада с реалния изход
  });

  it('решението е НЕЗАВИСИМО от номиналното R:R на алтернативата (REVERSE EXPERIMENTAL, structuralVariant) - resolveEarlyEntryDirectionRegime изобщо НЕ приема sl/tp/R:R параметър, затова по-тесният SL (R:R≈5.77 vs ≈2.34) структурно НЕ МОЖЕ да промени регима', () => {
    // Статична проверка на самата сигнатура - без REVERSE EXPERIMENTAL
    // извикване тук (изрично забранена зона за тая задача).
    const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');
    const m = src.match(/function resolveEarlyEntryDirectionRegime\(\{ ([^}]+) \}\)/);
    expect(m).toBeTruthy();
    expect(m[1]).toBe('direction, mechanism, impulse, marketResult');
    expect(m[1]).not.toMatch(/sl|tp|riskReward|netRiskReward/i);
    // Поведенчески - СЪЩИТЕ direction/mechanism/impulse/marketResult входове
    // (вкл. РЕАЛНИТЕ EUL свещи по-горе) -> детерминирано СЪЩИЯТ регим, без
    // значение на никакъв хипотетичен "R:R контекст" извън тях (функцията
    // просто няма откъде да го прочете).
    const rawImpulse = detectFreshImpulseAtr(candles5m, EUL_SIGNAL_AT);
    const marketResult = { c5Closed: candles5m, c15Closed: [] };
    const impulse = pickImpulseForDirection(rawImpulse, 'short');
    const r1 = resolveEarlyEntryDirectionRegime({ direction: 'short', mechanism: 'b', impulse, marketResult });
    const r2 = resolveEarlyEntryDirectionRegime({ direction: 'short', mechanism: 'b', impulse, marketResult });
    expect(r1.regime).toBe(r2.regime);
  });
});

// ПОПРАВКИ СЛЕД НЕЗАВИСИМИЯ ПРЕГЛЕД НА СОБСТВЕНИКА (28.12.2026, PR #314,
// commit 8b4b1f5) - 4 конкретни точки, виж коментарите на самите поправки
// по-горе в worker.js. Секции (14)-(17) по-долу покриват точно тия 4 точки.

// (14) ИСТОРИЯ (НАДМИНАТО от 28.12.2026 follow-up - виж описание (3) по-горе) -
// предходната поправка (commit 8b4b1f5) изискваше "поне ДВА независими
// сигнала, всички обратно" за contradicts, третирайки OI знак и ДВАТА taker
// делта (5m/15m) като три РАВНОСТОЙНИ "гласа". Собственикът (follow-up след
// независимата ревизия на 30-те констатации) посочи коренната грешка в тая
// логика: OI измерва участие/фаза, не посока; 5m/15m делтите идват от ЕДНА
// силно припокриваща се поредица, не два независими източника; "20->30%
// купувачи" (положителна делта) все още не е бичи поток, щом продажбите
// категорично доминират по АБСОЛЮТНО ниво. Новият дизайн (описание (3) по-горе)
// изцяло замества тая логика - OI/делта остават diagnostic-само полета,
// contradicts идва ЕДИНСТВЕНО от takerBuyPressure (абсолютно ниво). Пазим
// тук само симетрията на старите "единичен сигнал не стига" тестове, които
// остават вярни и под новия дизайн - по различна причина (available:false
// без ниво, не "под established минимума").
describe('(14) т.3 (поправка, НАДМИНАТА от по-строгата поправка в (3)) - единичен OI/делта сигнал никога не дава contradicts', () => {
  it('САМО OI (taker полетата null) - contradicts:false, независимо от знака (под новия дизайн: OI никога не гласува, available:false)', () => {
    expect(evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: { oiDeltaPct: -5 } }).contradicts).toBe(false);
    expect(evaluateEarlyEntryFlowContext({ direction: 'short', marketResult: { oiDeltaPct: 5 } }).contradicts).toBe(false);
  });
  it('САМО taker5m или САМО taker15m делта (без takerBuyPressure) - също contradicts:false (под новия дизайн: делта никога не гласува сама)', () => {
    expect(evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: { takerDelta5m: -5 } }).contradicts).toBe(false);
    expect(evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: { takerDelta15m: -5 } }).contradicts).toBe(false);
  });
  it('OI+делта заедно, и двете обратно, БЕЗ takerBuyPressure - НОВ, по-строг резултат: contradicts:false (не true както в предходната поправка) - делти без абсолютно ниво честно не доказват нищо', () => {
    const flow = evaluateEarlyEntryFlowContext({ direction: 'long', marketResult: { oiDeltaPct: -5, takerDelta5m: -5 } });
    expect(flow.available).toBe(false);
    expect(flow.contradicts).toBe(false);
  });
});

describe('(15) Етап I.3 (29.12.2026) - resolveEarlyEntryDirectionRegime мех. Б: detectMrRegimeQuietReversal.found И evaluateMrRegimeStructureBreakConfirmed5m.brokeInDirection заедно, не самотен impulse/15м diagnostic', () => {
  it('c5Closed плосък (без swing-отскок И без реален close-пробив) -> WAIT, reason=reversal_structure_not_confirmed (точно случаят, за който мех. Б по-рано разчиташе само на слаб impulse/15м diagnostic)', () => {
    const c5 = flatBaseline(80);
    const marketResult = { c5Closed: c5, c15Closed: [] }; // без flow данни изобщо - дори UNKNOWN поток не трябва да стигне
    const r = resolveEarlyEntryDirectionRegime({ direction: 'short', mechanism: 'b', impulse: null, marketResult });
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('reversal_structure_not_confirmed');
  });
  it('c5Closed с реален тих обрат (detectMrRegimeQuietReversal.found) И реален close-пробив (evaluateMrRegimeStructureBreakConfirmed5m) -> SHORT_REVERSAL, impulse:null не пречи (двойната 5м проверка е достатъчна сама)', () => {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.7, 99.5, 100.0, 1000),
      candle(BASE + 77 * SPAN, 100.0, 100.3, 99.6, 100.0, 1050),
      candle(BASE + 78 * SPAN, 100.0, 100.25, 99.65, 100.0, 1100),
      candle(BASE + 79 * SPAN, 100.0, 100.2, 99.4, 99.45, 1500), // реален close под диапазона на предходните 6
    ];
    const r = resolveEarlyEntryDirectionRegime({ direction: 'short', mechanism: 'b', impulse: null, marketResult: { c5Closed: c5, c15Closed: [] } });
    expect(r.reason).not.toBe('reversal_structure_not_confirmed');
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.SHORT_REVERSAL);
  });
  it('огледално LONG - реален тих обрат И реален close-пробив над диапазона -> LONG_REVERSAL (established "impulse реален, не влияе на мех. Б" заменено от собствената 5м двойна проверка)', () => {
    const c5 = [...flatBaseline(76),
      candle(BASE + 76 * SPAN, 100, 100.5, 99.3, 99.6, 1200),
      candle(BASE + 77 * SPAN, 99.6, 99.75, 99.55, 99.7, 700),
      candle(BASE + 78 * SPAN, 99.7, 99.9, 99.65, 99.85, 1000),
      candle(BASE + 79 * SPAN, 99.85, 100.7, 99.8, 100.6, 1500), // реален close над диапазона на предходните 6
    ];
    const impulse = { direction: 'long', breakoutConfirmed: true, opposite: null };
    const r = resolveEarlyEntryDirectionRegime({ direction: 'long', mechanism: 'b', impulse, marketResult: { c5Closed: c5, c15Closed: [] } });
    expect(r.regime).toBe(EARLY_ENTRY_DIRECTION_REGIME.LONG_REVERSAL);
  });
});

describe('(16) т.2 (поправка) - resolveEarlyEntryAllowedMechanisms: режимът определя допустимия механизъм ПРЕДИ изпълнимост/R:R', () => {
  const impulseLong = [...flatBaseline(76),
    candle(BASE + 76 * SPAN, 100, 100.2, 99.9, 100.0, 1000),
    candle(BASE + 77 * SPAN, 100.0, 100.3, 99.95, 100.1, 1200),
    candle(BASE + 78 * SPAN, 100.1, 100.15, 100.0, 100.1, 1100),
    candle(BASE + 79 * SPAN, 100.1, 100.6, 100.05, 100.5, 2500), // реален пробив над triggerLevel
  ];
  const now = BASE + 79 * SPAN + 60000;
  // "movedRightWay, но НЕ пробил triggerLevel" (точно фикстурата от секция (1),
  // тест 2) - breakoutConfirmed:false (А-специфичен провал), но impulse!=null
  // (Б не изисква breakoutConfirmed, само impulse!=null или 15м structure break).
  const notBrokenOut = [...flatBaseline(76),
    candle(BASE + 76 * SPAN, 100, 100.2, 99.9, 100.0, 1000),
    candle(BASE + 77 * SPAN, 100.0, 100.3, 99.95, 100.1, 1200),
    candle(BASE + 78 * SPAN, 100.1, 100.6, 100.0, 100.1, 1100),
    candle(BASE + 79 * SPAN, 100.1, 100.35, 100.05, 100.3, 2500),
  ];

  it('fromA=true, fromB=true, поток потвърждава -> И двата механизма allowed (генуинно амбивалентен случай - "temporary priority to A" остава валидна за тоя остатъчен случай)', () => {
    const r = resolveEarlyEntryAllowedMechanisms({ direction: 'long', marketResult: { c5Closed: impulseLong, c15Closed: [] }, now, fromA: true, fromB: true });
    expect(r.a).toBeTruthy();
    expect(r.b).toBeTruthy();
    expect(r.aWait).toBeFalsy();
    expect(r.bWait).toBeFalsy();
  });

  it('fromA=true, fromB=true, пробивът НЕ е потвърден (А-специфичен провал) -> мех. А WAIT И мех. Б ВЕЧЕ СЪЩО WAIT (Етап I.3, 29.12.2026) - triggerCandle (detectFreshImpulseAtr) е ВИНАГИ част от предходните 6 свещи на evaluateMrRegimeStructureBreakConfirmed5m, затова close>upperBound(6-прозорец) математически предполага close>triggerLevel - "Б спасява непотвърдения А" дупката, заради която тоя тест бе написан, вече е ЗАТВОРЕНА от по-строгата 5м двойна проверка, не само от слаб impulse!=null', () => {
    const r = resolveEarlyEntryAllowedMechanisms({ direction: 'long', marketResult: { c5Closed: notBrokenOut, c15Closed: [] }, now, fromA: true, fromB: true });
    expect(r.a).toBeFalsy();
    expect(r.aWait).toBeTruthy();
    expect(r.aWait.reason).toBe('continuation_breakout_not_confirmed');
    expect(r.b).toBeFalsy();
    expect(r.bWait).toBeTruthy();
    expect(r.bWait.reason).toBe('reversal_structure_not_confirmed');
  });

  it('fromA=true, fromB=false -> само мех. А се оценява изобщо, resolveEarlyEntryDirectionRegime НИКОГА не се вика за Б (пести MEXC заявка)', () => {
    const r = resolveEarlyEntryAllowedMechanisms({ direction: 'long', marketResult: { c5Closed: impulseLong, c15Closed: [] }, now, fromA: true, fromB: false });
    expect(r.a).toBeTruthy();
    expect(r.b).toBeUndefined();
    expect(r.bWait).toBeUndefined();
  });

  it('нито един регим валиден (пробивът непотвърден, 5м структура също непотвърдена) -> {a:undefined, b:undefined}, caller-ът трябва да спре на WAIT, не да продължи към evaluateEarlyEntryIndependentAB', () => {
    const marketResult = { c5Closed: notBrokenOut, c15Closed: [], takerBuyPressure: 30 };
    const r = resolveEarlyEntryAllowedMechanisms({ direction: 'long', marketResult, now, fromA: true, fromB: true });
    expect(r.a).toBeFalsy();
    expect(r.aWait.reason).toBe('continuation_breakout_not_confirmed');
    expect(r.b).toBeFalsy();
    // Етап I.3 (29.12.2026) - структурната проверка (reversal_structure_not_confirmed)
    // вече идва ПРЕДИ flow-проверката вътре в мех. Б - виж теста по-горе.
    expect(r.bWait.reason).toBe('reversal_structure_not_confirmed');
  });

  it('wiring - attemptEarlyEntryConflictResolution/attemptEarlyEntryLivePromotion викат resolveEarlyEntryAllowedMechanisms ПРЕДИ evaluateEarlyEntryIndependentAB/evaluateEarlyEntryLiveEval (структурна проверка - режимът решава допустимостта, не обратно)', () => {
    const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');
    for (const fnName of ['attemptEarlyEntryConflictResolution', 'attemptEarlyEntryLivePromotion']) {
      const idx = src.indexOf(`function ${fnName}(`);
      expect(idx, `${fnName} not found`).toBeGreaterThan(-1);
      const block = src.slice(idx, idx + 8200); // 31.12.2026 ЕТАП II ревизия т.1 (MR STANDARD conflict candidates в directions Set) изтласка attemptEarlyEntryLivePromotion-овото разстояние - margin
      const allowedIdx = block.indexOf('resolveEarlyEntryAllowedMechanisms(');
      const abIdx = block.indexOf('evaluateEarlyEntryIndependentAB(');
      const liveEvalIdx = block.indexOf('evaluateEarlyEntryLiveEval(');
      expect(allowedIdx, `${fnName}: resolveEarlyEntryAllowedMechanisms not found`).toBeGreaterThan(-1);
      expect(abIdx).toBeGreaterThan(allowedIdx);
      expect(liveEvalIdx).toBeGreaterThan(allowedIdx);
    }
  });
});

describe('(17) т.1 (Етап II - 29.12.2026) - MR STANDARD Telegram (processMrPoolMember): mrPoolUnifiedRegime (resolveUnifiedDirectionRegime, Правило 1/2/3) гейтва episode.ss.entry записа/изпращането, симетрично на WhatsApp канала', () => {
  const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');

  it('структурна проверка - mrPoolUnifiedCandidates/mrPoolUnifiedRegime смятани ПРЕДИ "if (matureEntry && episode && !episode.ss.entry...", и WAIT добавя !mrPoolDirectionWait към самото условие (не просто флагира)', () => {
    const idx = src.indexOf('let mrPoolDirectionWait = null;');
    expect(idx).toBeGreaterThan(-1);
    const block = src.slice(idx, idx + 4700); // 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) изтласка разстоянието + ЕТАП II независима ревизия т.1 блокиращ №1 (bothViable candidate) допълнително - margin
    const candidatesIdx = block.indexOf('const mrPoolUnifiedCandidates = [];');
    const regimeIdx = block.indexOf('const mrPoolUnifiedRegime = resolveUnifiedDirectionRegime(');
    const ifIdx = block.indexOf('if (matureEntry && episode && !episode.ss.entry && !episode.earlyEntry && !mrPoolDirectionWait) {');
    expect(candidatesIdx).toBeGreaterThan(-1);
    expect(regimeIdx).toBeGreaterThan(candidatesIdx);
    expect(ifIdx).toBeGreaterThan(regimeIdx); // гейтът Е частта от самото условие, не просто проверен след факта
    // Правило 1 от result.trendEntryResult, Правило 2 от result.entryResult, Правило 3 от result.reloadFired - И ДВАТА established detector-а, не само избрания от deriveMrMatureEntry mode.
    expect(block).toContain('UNIFIED_DIRECTION_RULE.IMPULSE_START, direction: result.trendEntryResult.direction');
    expect(block).toContain('UNIFIED_DIRECTION_RULE.ACTUAL_REVERSAL, direction: result.entryResult.direction');
    expect(block).toContain('UNIFIED_DIRECTION_RULE.TREND_SECOND_CHANCE, direction: result.reloadDirection');
  });

  it('избор на механизъм за диагностичния mrPoolDirectionWait - "a" за trend_continuation (matureEntry.mode), "b" за всичко друго (mean_reversion) - симетрично на WhatsApp канала (processWatchlistSymbol)', () => {
    const idx = src.indexOf('let mrPoolDirectionWait = null;');
    const block = src.slice(idx, idx + 4700); // 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) изтласка разстоянието + ЕТАП II независима ревизия т.1 блокиращ №1 (bothViable candidate) допълнително - margin
    expect(block).toContain("mechanism: matureEntry.mode === 'trend_continuation' ? 'a' : 'b'");
  });

  it('WAIT НЕ заключва бъдещ валиден вход - episode.ss.entry/episode.status НИКОГА не се пипат в тоя клон (честен no-op, episode остава на разположение за следващия тик)', () => {
    const idx = src.indexOf('let mrPoolDirectionWait = null;');
    const block = src.slice(idx, idx + 4700); // 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) изтласка разстоянието + ЕТАП II независима ревизия т.1 блокиращ №1 (bothViable candidate) допълнително - margin
    // WAIT клонът (преди самия if-блок) съдържа САМО диагностичното поле -
    // никакво presence на everHadEntry/ss.entry/status мутация тук.
    const waitBranchEnd = block.indexOf('if (matureEntry && episode && !episode.ss.entry && !episode.earlyEntry && !mrPoolDirectionWait) {');
    const waitBranch = block.slice(0, waitBranchEnd);
    expect(waitBranch).toContain('episode.mrStandardDirectionWait = mrPoolDirectionWait;');
    expect(waitBranch).not.toContain('everHadEntry');
    expect(waitBranch).not.toContain('episode.ss.entry =');
    expect(waitBranch).not.toContain("episode.status = 'mature'");
  });

  it('свежи свещи, не замразеният candidate.impulse - detectFreshImpulseAtr(result.c5Closed, now) се вика наново тук (за Правило 1), не чете episode.earlyEntryCandidateLock (запазеният triggerLevel/срок не значат замразена посока)', () => {
    const idx = src.indexOf('let mrPoolDirectionWait = null;');
    const block = src.slice(idx, idx + 4700); // 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) изтласка разстоянието + ЕТАП II независима ревизия т.1 блокиращ №1 (bothViable candidate) допълнително - margin
    expect(block).toContain('detectFreshImpulseAtr(result.c5Closed, now)');
    expect(block).not.toContain('earlyEntryCandidateLock');
  });

  it('IMPULSE RELOAD (Правило 3) участва тук САМО като conflict/потвърждаващ сигнал, НЕ самостоятелен trigger - MR pool episode няма собствена RELOAD цена/известие механика (за разлика от watchlist WhatsApp пътя)', () => {
    const idx = src.indexOf('let mrPoolDirectionWait = null;');
    const block = src.slice(idx - 500, idx + 4700); // 31.12.2026 ЕТАП II ревизия т.1 - margin
    expect(block).toContain('НЕ нов механизъм');
  });
});

describe('(18) т.4 (поправка) - практическа доставка на управленския план: evaluateEarlyEntryManagementNotification/advanceEarlyEntryManagementPlan', () => {
  const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');
  function plan(entryPrice, sl, atr5m = 1) {
    return buildEarlyEntryManagementPlan({ direction: 'long', entryPrice, sl, atr5m, totalCostPct: 0.2 });
  }

  it('breakeven известие се задейства САМО при реално достигнат +1R праг, не по-рано', () => {
    const p = plan(100, 98); // риск=2, triggerAtPrice=102
    expect(evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'long', currentPrice: 101.9, atr5m: 1, now: 1 })).toBeNull();
    const n = evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'long', currentPrice: 102, atr5m: 1, now: 1 });
    expect(n.type).toBe('breakeven');
    expect(n.moveStopTo).toBe(p.breakeven.moveStopTo);
  });

  it('SHORT (sign=-1) - breakeven симетрично при цена ПОД triggerAtPrice', () => {
    const p = buildEarlyEntryManagementPlan({ direction: 'short', entryPrice: 100, sl: 102, atr5m: 1, totalCostPct: 0.2 }); // triggerAtPrice=98
    expect(evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'short', currentPrice: 98.1, atr5m: 1, now: 1 })).toBeNull();
    const n = evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'short', currentPrice: 98, atr5m: 1, now: 1 });
    expect(n.type).toBe('breakeven');
  });

  it('trailing известие НЕ се произвежда преди breakeven вече известен (startsAfterRMultiple:1, established правило)', () => {
    const p = plan(100, 98);
    const n = evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'long', currentPrice: 110, atr5m: 1, now: 1 }); // далеч след breakeven прага, но все още не "notifiedAt"
    expect(n.type).toBe('breakeven'); // breakeven печели първо, trailing изчаква следващия тик
  });

  it('trailing известие СЛЕД breakeven - само когато новото ниво Е по-защитено (никога назад)', () => {
    const p = plan(100, 98);
    p.breakeven.notifiedAt = 1; // вече известено
    p.trailing.currentStop = p.breakeven.moveStopTo;
    const favorable = evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'long', currentPrice: 106, atr5m: 1, now: 2 }); // candidateStop=106-0.5*1=105.5 > moveStopTo(100.2)
    expect(favorable.type).toBe('trailing_update');
    expect(favorable.newStop).toBeGreaterThan(p.trailing.currentStop);
    const unfavorable = evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'long', currentPrice: 100.5, atr5m: 1, now: 3 }); // candidateStop=100.0 < moveStopTo(100.2) - НЕ по-защитено
    expect(unfavorable).toBeNull();
  });

  it('partialExit НИКОГА не произвежда известие - implemented:false/calibrated:false остава уважено (без произволни прагове, собственикът изрично забрани; ЦЕЛЕВА ПОПРАВКА 28.12.2026 - "нереализиран, не готова функция")', () => {
    const p = plan(100, 98);
    expect(p.partialExit.implemented).toBe(false);
    expect(p.partialExit.calibrated).toBe(false);
    // Нито едно от типовете известия, произведени от евалуатора, не е 'partial_exit' - изчерпателна проверка на целия тип enum.
    for (const price of [99, 101.9, 102, 110, 200]) {
      const n = evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'long', currentPrice: price, atr5m: 1, now: 1 });
      if (n) expect(n.type).not.toBe('partial_exit');
    }
  });

  it('advanceEarlyEntryManagementPlan персистира notifiedAt/currentStop в episode.earlyEntry.managementPlan - идемпотентно, никога дублирано известие за СЪЩОТО ниво', () => {
    const episode = { symbol: 'MGMTUSDT', earlyEntry: { direction: 'long', atr5m: 1, managementPlan: plan(100, 98) } };
    const first = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 10);
    expect(first.type).toBe('breakeven');
    expect(episode.earlyEntry.managementPlan.breakeven.notifiedAt).toBe(10);
    const second = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 20); // СЪЩАТА цена, trailing подобрение спрямо breakeven нивото - легитимно, НЕ дублиране на breakeven-а
    expect(second.type).toBe('trailing_update');
    const third = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 30); // пак СЪЩАТА цена, трети тик - вече няма по-добро ниво за предложи
    expect(third).toBeNull(); // не се дублира
  });

  it('wiring - processMrPoolMember извиква advanceEarlyEntryManagementPlan безусловно ВЪТРЕ в if(episode && episode.earlyEntry) блока - гейтът вече живее ВЪТРЕ в самата функция (isEarlyEntryManagementActive), не в caller-а (ЦЕЛЕВА ПОПРАВКА 28.12.2026)', () => {
    const idx = src.indexOf("УПРАВЛЕНИЕ НА ПОЗИЦИЯТА - ПРАКТИЧЕСКА ДОСТАВКА");
    expect(idx).toBeGreaterThan(-1);
    const block = src.slice(idx, idx + 1100);
    expect(block).not.toContain('!episode.earlyEntryOutcome?.resolved'); // старият, твърде широк гейт - вече премахнат оттук
    expect(block).toContain('advanceEarlyEntryManagementPlan(episode, result, now)');
    expect(block).toContain('await sendTelegram(env, buildEarlyEntryManagementNotificationText');
  });

  it('известието е ЧИСТО уведомително, не изпраща/извиква никаква поръчка/trade API - текстът изрично казва "само известие, не автоматична промяна"', () => {
    const episode = { symbol: 'MGMTUSDT', earlyEntry: { direction: 'long', atr5m: 1, managementPlan: plan(100, 98) } };
    const n = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 10);
    const text = buildEarlyEntryManagementNotificationText(episode, n);
    expect(text).toContain('само известие, не автоматична промяна');
  });

  it('известието никога не твърди потвърдено изпълнение - изрично предупреждение за липса на потвърдена MEXC котировка (ЦЕЛЕВА ПОПРАВКА 28.12.2026, собственик)', () => {
    const episode = { symbol: 'MGMTUSDT', earlyEntry: { direction: 'long', atr5m: 1, managementPlan: plan(100, 98) } };
    const n = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 10);
    const text = buildEarlyEntryManagementNotificationText(episode, n);
    expect(text).toContain('без потвърдена MEXC фючърсна котировка');
    expect(text).toContain('не твърди потвърдено изпълнение');
  });
});

describe('(19) ЦЕЛЕВА ПОПРАВКА (28.12.2026, собственик, независима проверка на d9157c5) - управлението е отделно от статистическия 360-мин хоризонт на FirstTouch резолвера', () => {
  const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');
  function plan(entryPrice, sl, atr5m = 1) {
    return buildEarlyEntryManagementPlan({ direction: 'long', entryPrice, sl, atr5m, totalCostPct: 0.2 });
  }

  it('isEarlyEntryManagementActive(true) когато episode.earlyEntryOutcome е null (още нищо резолвирано)', () => {
    const episode = { earlyEntry: { managementPlan: plan(100, 98) } };
    expect(isEarlyEntryManagementActive(episode)).toBe(true);
  });

  it('isEarlyEntryManagementActive(true) при status:"horizon_expired_no_touch" - 360-мин СТАТИСТИЧЕСКИЯТ хоризонт изтече БЕЗ докосване, но цената реално никога не е напускала SL/TP коридора - "runner"-ът остава отворен, управлението ПРОДЪЛЖАВА (точно бъгът, посочен от собственика)', () => {
    const episode = { earlyEntry: { managementPlan: plan(100, 98) }, earlyEntryOutcome: { resolved: true, status: 'horizon_expired_no_touch', reliable: true } };
    expect(isEarlyEntryManagementActive(episode)).toBe(true);
  });

  it('РЕГРЕСИОНЕН ТЕСТ СЛЕД 360-ата минута (без нови заявки/разходи - СЪЩИЯТ синтетичен { price } обект) - advanceEarlyEntryManagementPlan продължава да произвежда известия дори след horizon_expired_no_touch', () => {
    const episode = { symbol: 'RUNNERUSDT', earlyEntry: { direction: 'long', atr5m: 1, managementPlan: plan(100, 98) }, earlyEntryOutcome: { resolved: true, status: 'horizon_expired_no_touch', reliable: true, resolvedAt: 360 * 60000 } };
    // 361-вата минута (СЛЕД статистическия хоризонт) - breakeven все още НЕ е известен в тоя синтетичен случай, цената точно сега достига +1R.
    const n = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 361 * 60000);
    expect(n).toBeTruthy();
    expect(n.type).toBe('breakeven');
    expect(episode.earlyEntry.managementPlan.breakeven.notifiedAt).toBe(361 * 60000);
  });

  it('isEarlyEntryManagementActive(false) при ГЕНУИННО докосване (tp_reached/sl_breached_needs_reassessment/unconfirmed_sequence) - управлението спира, позицията реално е приключена', () => {
    for (const status of ['tp_reached', 'sl_breached_needs_reassessment', 'unconfirmed_sequence']) {
      const episode = { earlyEntry: { managementPlan: plan(100, 98) }, earlyEntryOutcome: { resolved: true, status } };
      expect(isEarlyEntryManagementActive(episode)).toBe(false);
    }
  });

  it('собственият защитен стоп (trailing/breakeven) достигнат обратно -> management_stop_hit, closedAt се записва, управлението спира ТЕРМИНАЛНО след това - независимо от статистическия статус', () => {
    const episode = { symbol: 'STOPUSDT', earlyEntry: { direction: 'long', atr5m: 1, managementPlan: plan(100, 98) } };
    const breakeven = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 10);
    expect(breakeven.type).toBe('breakeven'); // стопът е на 100.2
    const stopHit = advanceEarlyEntryManagementPlan(episode, { price: 100.1 }, 20); // цената пада обратно ПОД breakeven нивото
    expect(stopHit.type).toBe('management_stop_hit');
    expect(episode.earlyEntry.managementPlan.closedAt).toBe(20);
    expect(episode.earlyEntry.managementPlan.closeReason).toBe('management_stop_hit');
    // Терминално - дори при нова благоприятна цена, управлението вече НЕ произвежда известия.
    const after = advanceEarlyEntryManagementPlan(episode, { price: 110 }, 30);
    expect(after).toBeNull();
  });

  it('собственият защитен стоп ПРОДЪЛЖАВА да важи дори СЛЕД 360-мин хоризонта (horizon_expired_no_touch) - управлението не е освободено от собствената си дисциплина само защото статистиката е изтекла', () => {
    const episode = {
      symbol: 'RUNNERSTOPUSDT', earlyEntry: { direction: 'long', atr5m: 1, managementPlan: plan(100, 98) },
      earlyEntryOutcome: { resolved: true, status: 'horizon_expired_no_touch', reliable: true },
    };
    const breakeven = advanceEarlyEntryManagementPlan(episode, { price: 102 }, 361 * 60000);
    expect(breakeven.type).toBe('breakeven');
    const stopHit = advanceEarlyEntryManagementPlan(episode, { price: 100.1 }, 362 * 60000);
    expect(stopHit.type).toBe('management_stop_hit');
    expect(isEarlyEntryManagementActive(episode)).toBe(false);
  });

  it('wiring - isEarlyEntryManagementActive чете episode.earlyEntryOutcome.status (НЕ .resolved) - симетрично LONG/SHORT, без individual per-coin tuning (структурна проверка)', () => {
    const fnIdx = src.indexOf('function isEarlyEntryManagementActive(');
    expect(fnIdx).toBeGreaterThan(-1);
    const block = src.slice(fnIdx, fnIdx + 500);
    expect(block).toContain('episode.earlyEntryOutcome?.status');
    expect(block).toContain("outcomeStatus !== 'horizon_expired_no_touch'");
  });

  it('ВЪЗПРОИЗВЕДЕН СЛУЧАЙ (собственик, 28.12.2026, след a089588) - LONG 100/SL 95, СЛЕД 360-ата минута (horizon_expired_no_touch) цената пада на 94 (пробива оригиналния SL, който вече никой статистически не следи), после се качва на 106 - НЕ бива да излъчи беззагубност на вече обезсилен план', () => {
    const episode = {
      symbol: 'OWNERBUGUSDT',
      earlyEntry: { direction: 'long', sl: 95, atr5m: 1, managementPlan: plan(100, 95) },
      earlyEntryOutcome: { resolved: true, status: 'horizon_expired_no_touch', reliable: true },
    };
    // 361-вата минута - цената пада на 94, ПОД оригиналния SL=95. Статистическият
    // резолвер вече е замръзнал на horizon_expired_no_touch и никога повече не
    // проверява нови свещи - управлението трябва САМО да хване тая инвалидация.
    const invalidated = advanceEarlyEntryManagementPlan(episode, { price: 94 }, 361 * 60000);
    expect(invalidated).toBeTruthy();
    expect(invalidated.type).toBe('management_stop_hit');
    expect(invalidated.stopPrice).toBe(95);
    expect(episode.earlyEntry.managementPlan.closedAt).toBe(361 * 60000);
    expect(episode.earlyEntry.managementPlan.closeReason).toBe('management_stop_hit');
    // Цената после се качва на 106 (над breakeven.triggerAtPrice=105) - планът
    // е ВЕЧЕ закрит (closedAt), isEarlyEntryManagementActive връща false -
    // НЕ бива да последва никакво известие за беззагубност на обезсилен план.
    const after = advanceEarlyEntryManagementPlan(episode, { price: 106 }, 400 * 60000);
    expect(after).toBeNull();
    expect(episode.earlyEntry.managementPlan.breakeven.notifiedAt).toBeNull();
  });

  it('преди breakeven/trailing, effectiveStop пада обратно на оригиналния sl (НЕ null) - собственият стоп важи от входа, не само след първото известие', () => {
    const p = plan(100, 95);
    expect(p.breakeven.notifiedAt).toBeNull();
    expect(p.trailing.currentStop).toBeNull();
    const n = evaluateEarlyEntryManagementNotification({ managementPlan: p, direction: 'long', currentPrice: 95, atr5m: 1, sl: 95, now: 5 });
    expect(n).toEqual({ type: 'management_stop_hit', at: 5, stopPrice: 95 });
  });

  it('SHORT симетрия на възпроизведения случай (sign=-1) - entry 100/SL 105, цена СЛЕД хоризонта се качва на 106 (пробива), после пада на 94 - не бива да излъчи беззагубност на обезсилен план', () => {
    const shortPlan = buildEarlyEntryManagementPlan({ direction: 'short', entryPrice: 100, sl: 105, atr5m: 1, totalCostPct: 0.2 });
    const episode = {
      symbol: 'OWNERBUGSHORTUSDT',
      earlyEntry: { direction: 'short', sl: 105, atr5m: 1, managementPlan: shortPlan },
      earlyEntryOutcome: { resolved: true, status: 'horizon_expired_no_touch', reliable: true },
    };
    const invalidated = advanceEarlyEntryManagementPlan(episode, { price: 106 }, 361 * 60000);
    expect(invalidated.type).toBe('management_stop_hit');
    expect(invalidated.stopPrice).toBe(105);
    const after = advanceEarlyEntryManagementPlan(episode, { price: 94 }, 400 * 60000);
    expect(after).toBeNull();
  });
});

describe('(18) ЕТАП II ревизия, т.1 ВТОРИ КРЪГ (31.12.2026, собственик - "общият арбитраж трябва да обхваща и EARLY ENTRY А/Б спрямо MR STANDARD и RELOAD. Двойният ENTRY и обходът на WAIT са блокиращи проблеми... нужен е интеграционен тест при противоположни валидни сценарии, включително attemptEarlyEntryConflictResolution")', () => {
  // Огледало на (5) ТИХ ОБРАТ по-горе (established quietReversalFixture,
  // мех. Б, LONG) - СЪЩИЯТ candle масив и бичи поток, ДОПЪЛНЕН тук със
  // symmetрично MR STANDARD-ово marketResult.entryResult в ПРОТИВОПОЛОЖНА
  // (SHORT) посока на СЪЩИЯ тик - точно сценарият, за който преди тая
  // поправка EARLY ENTRY би промотирала LONG, напълно сляпо за реалния
  // насрещен MR STANDARD кандидат (виж коментара над attemptEarlyEntryLivePromotion).
  function quietReversalFixture() {
    const c5 = [...flatBaseline(70),
      candle(BASE + 70 * SPAN, 100, 100.1, 99.3, 99.6, 1200),
      candle(BASE + 71 * SPAN, 99.6, 99.75, 99.55, 99.7, 700),
      candle(BASE + 72 * SPAN, 99.7, 99.9, 99.65, 99.85, 1000),
      candle(BASE + 73 * SPAN, 99.85, 100.5, 99.8, 100.4, 1500),
    ];
    const now = BASE + 73 * SPAN + 60000;
    return { now, c5 };
  }

  // ПОПРАВКА (ЕТАП II независима ревизия, 31.12.2026, собственик, блокиращ
  // проблем №1 - "attemptEarlyEntryConflictResolution продължава да избира
  // първия допустим кандидат... нужен е интеграционен тест с два
  // действително структурно валидни противоположни кандидата, при който
  // резултатът е WAIT"). ПРЕДИ тая поправка тоя тест твърдеше, че LONG
  // печели автоматично - само защото MR STANDARD-овият SHORT нямаше
  // собствен EARLY ENTRY анкор/прозорец (earlyEntryConflictWindowOpen го
  // отхвърляше от stillOpen), НЕ защото реално е по-слаб кандидат. И двете
  // посоки тук СА действително структурно валидни (LONG - established мех.
  // Б гейт; SHORT - MR STANDARD-овия СОБСТВЕН, напълно независим engine,
  // entryResult.status==='entry') - верният резултат е WAIT, нулев запис/
  // известие от нито един поток.
  it('attemptEarlyEntryLivePromotion - EARLY ENTRY мех. Б (LONG, реален SHADOW сигнал) СРЕЩУ МR STANDARD matureEntry (entryResult.status="entry", SHORT), И ДВЕТЕ действително структурно валидни -> WAIT (episode.earlyEntry НЕ записан, episode.earlyEntryConflict.bothViable=["long","short"])', async () => {
    const { now, c5 } = quietReversalFixture();
    const marketResult = {
      price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5,
      oiDeltaPct: 1.5, takerDelta5m: 2.0, takerDelta15m: 1.0, // established бичи поток (виж (5) по-горе) - LONG реално eligible
      // MR STANDARD matureEntry в СЪЩИЯ тик, ПРОТИВОПОЛОЖНА посока -
      // reused established поле (result.entryResult), нулево ново изчисление.
      entryResult: { status: 'entry', direction: 'short', mode: 'mean_reversion' },
    };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-t1-conflict', symbol: 'T1CONFLICTUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.b.long.signal).toBeTruthy(); // established, непроменено - мех. Б реално вижда LONG тук
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntryConflict).toBeTruthy();
    expect([...episode.earlyEntryConflict.directions].sort()).toEqual(['long', 'short']);
    // И ДВЕТЕ посоки реално structural-valid тоя тик -> WAIT, не победа по
    // Set insertion order.
    expect([...episode.earlyEntryConflict.bothViable].sort()).toEqual(['long', 'short']);
    expect(episode.earlyEntryConflict.expired).toBe(false);
    expect(episode.earlyEntryConflict.resolvedDirection).toBeUndefined();
    expect(episode.earlyEntry).toBeFalsy(); // нулев запис от EARLY ENTRY страната
  });

  // RELOAD вариант (собственик, независима ревизия - "включително RELOAD").
  // Огледално на теста по-горе, само с marketResult.reloadFired/reloadDirection
  // вместо entryResult - established поле, нулево ново изчисление.
  it('attemptEarlyEntryLivePromotion - EARLY ENTRY мех. Б (LONG) СРЕЩУ IMPULSE RELOAD (reloadFired=true, reloadDirection="short"), И ДВЕТЕ действително структурно валидни -> WAIT', async () => {
    const { now, c5 } = quietReversalFixture();
    const marketResult = {
      price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5,
      oiDeltaPct: 1.5, takerDelta5m: 2.0, takerDelta15m: 1.0,
      reloadFired: true, reloadDirection: 'short',
    };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-t1-conflict-reload', symbol: 'T1CONFLICTRELOADUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.b.long.signal).toBeTruthy();
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntryConflict).toBeTruthy();
    expect([...episode.earlyEntryConflict.bothViable].sort()).toEqual(['long', 'short']);
    expect(episode.earlyEntry).toBeFalsy();
  });

  // ПОПРАВКА (ЕТАП II независима ревизия, 1.1.2027, собственик, блокиращ
  // проблем №1 - "първият тик правилно дава WAIT. На следващия тик, при
  // същия двупосочен конфликт, earlyEntryConflict.at остава старият час, а
  // MR проверява at===now. Възпроизведох WAIT -> SHORT въпреки
  // bothViable=[LONG,SHORT]"). ТОЧНАТА двутиктова репродукция - СЪЩИЯТ
  // двупосочен конфликт (quietReversalFixture по-горе, LONG от мех. Б
  // срещу SHORT от MR STANDARD matureEntry) на ВТОРИ тик, 1 минута по-
  // късно (далеч под QUEUE_TIMELY_ENTRY_WINDOW_MIN=20 - конфликтът реално
  // персистира). ПРЕДИ тая поправка episode.earlyEntryConflict.at
  // наследяваше ПЪРВОНАЧАЛНИЯ тик завинаги (`?? now` шаблон) - втория тик
  // processMrPoolMember-овата `at===now` свежест проверка (секция (17)/
  // (18)) не би видяла конфликта и MR STANDARD би записал необезпокоявано.
  it('attemptEarlyEntryLivePromotion - ВТОРИ тик, СЪЩИЯТ персистиращ двупосочен конфликт -> episode.earlyEntryConflict.at се опреснява до НОВИЯ now (не остава заключен на първия тик)', async () => {
    const { now, c5 } = quietReversalFixture();
    const marketResult = {
      price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5,
      oiDeltaPct: 1.5, takerDelta5m: 2.0, takerDelta15m: 1.0,
      entryResult: { status: 'entry', direction: 'short', mode: 'mean_reversion' },
    };
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now);
    const episode = { id: 'evt-t1-conflict-tick2', symbol: 'T1CONFLICTTICK2USDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntryConflict).toBeTruthy();
    expect([...episode.earlyEntryConflict.bothViable].sort()).toEqual(['long', 'short']);
    expect(episode.earlyEntryConflict.at).toBe(now); // тик 1

    const now2 = now + 60000; // 1 минута по-късно, същият конфликт персистира
    globalThis.fetch = mexcRouter('100.0', '99.9', '100.1', now2);
    evaluateEarlyEntryShadowForMember(episode, marketResult, now2);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now2);
    expect(episode.earlyEntryConflict).toBeTruthy();
    expect([...episode.earlyEntryConflict.bothViable].sort()).toEqual(['long', 'short']); // реален конфликт ВСЕ ОЩЕ персистира
    expect(episode.earlyEntryConflict.at).toBe(now2); // ПОПРАВЕНО - следва текущия тик, не заключен на тик 1
    expect(episode.earlyEntry).toBeFalsy(); // нулев запис от EARLY ENTRY и на двата тика
  });

  // ДОКАЗАТЕЛСТВО ЗА ПЪЛНИЯ ПЪТ (собственик - "няма запис/известие от
  // нито един поток") - processMrPoolMember-овата СОБСТВЕНА UNIFIED
  // DIRECTION ENGINE проверка (resolveUnifiedDirectionRegime, секция (17)/
  // (18) по-долу) трябва да ВИДИ episode.earlyEntryConflict.bothViable и
  // да WAIT-не СЪЩО, иначе MR STANDARD-овата страна би записала episode.ss.entry
  // необезпокоявана, въпреки доказания конфликт на EARLY ENTRY страната -
  // огледално на следващия тест в секция (17)/(18) за resolveUnifiedDirectionRegime
  // директно (pure функция, нулев episode/MEXC fetch нужен там).
  it('resolveUnifiedDirectionRegime - MR STANDARD-ова страна ВИЖДА episode.earlyEntryConflict.bothViable (НЕ само episode.earlyEntry) -> WAIT (opposite_direction_rule_satisfied), дори когато EARLY ENTRY решил WAIT (episode.earlyEntry все още undefined)', () => {
    const candidates = [
      { rule: UNIFIED_DIRECTION_RULE.ACTUAL_REVERSAL, direction: 'short' }, // MR STANDARD-овия собствен matureEntry кандидат
      { rule: UNIFIED_DIRECTION_RULE.EARLY_ENTRY_CONFLICT_CANDIDATE, direction: 'long' }, // от bothViable, НЕ EARLY_ENTRY_ALREADY_SHOWN
    ];
    const regime = resolveUnifiedDirectionRegime({ candidates, marketResult: {} });
    expect(regime.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(regime.reason).toBe('opposite_direction_rule_satisfied');
  });

  it('resolveUnifiedDirectionRegime - MR STANDARD-ова страна на СЪЩАТА симетрия: episode.earlyEntry (вече показан, LONG) като EARLY_ENTRY_ALREADY_SHOWN candidate СРЕЩУ противоположен IMPULSE_START (SHORT) -> WAIT (opposite_direction_rule_satisfied), НЕ произволно надделяване - точно гейтът, който сега пази processMrPoolMember-овия episode.ss.entry запис (виж !episode.earlyEntry guard-а, секция (17))', () => {
    const candidates = [
      { rule: UNIFIED_DIRECTION_RULE.EARLY_ENTRY_ALREADY_SHOWN, direction: 'long' },
      { rule: UNIFIED_DIRECTION_RULE.IMPULSE_START, direction: 'short' },
    ];
    const regime = resolveUnifiedDirectionRegime({ candidates, marketResult: {} });
    expect(regime.regime).toBe('wait');
    expect(regime.reason).toBe('opposite_direction_rule_satisfied');
    expect(regime.longRules).toContain(UNIFIED_DIRECTION_RULE.EARLY_ENTRY_ALREADY_SHOWN);
    expect(regime.shortRules).toContain(UNIFIED_DIRECTION_RULE.IMPULSE_START);
  });

  it('resolveUnifiedDirectionRegime - СЪГЛАСУВАНИ (еднопосочни) EARLY_ENTRY_ALREADY_SHOWN + ACTUAL_REVERSAL (И ДВЕТЕ SHORT) -> нормален регим, НЕ WAIT (двата детектора потвърждават СЪЩАТА посока - EARLY_ENTRY_ALREADY_SHOWN не пречи сам на себе си/на съгласуван established детектор)', () => {
    const candidates = [
      { rule: UNIFIED_DIRECTION_RULE.EARLY_ENTRY_ALREADY_SHOWN, direction: 'short' },
      { rule: UNIFIED_DIRECTION_RULE.ACTUAL_REVERSAL, direction: 'short' },
    ];
    const regime = resolveUnifiedDirectionRegime({ candidates, marketResult: {} });
    expect(regime.regime).toBe('short');
    expect(regime.rules).toContain(UNIFIED_DIRECTION_RULE.EARLY_ENTRY_ALREADY_SHOWN);
  });
});
