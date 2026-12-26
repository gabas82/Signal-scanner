// ЕДИННА МЕТОДОЛОГИЯ ЗА СРАВНЕНИЕ (задача №5, 26.12.2026, собственик - виж
// пълната 5-точкова директива в worker.js над buildMechanismComparisonSummary).
// Единствено диагностичен/статистически слой - тестовете тук НЕ пипат
// ENTRY/VETO или друга жива логика.
import { describe, it, expect } from 'vitest';
import {
  resolveEarlyEntryOutcome, EARLY_ENTRY_OUTCOME_HORIZON_MS, classifyAdaptiveShortOutcomeNetR, buildMechanismStatRow,
  pickFirstValidPlanPerEpisode, buildMechanismComparisonSummary, MECHANISM_COMPARISON_LABELS, calcSymmetricLossNetR,
  earlyEntryShadowRelevantAt,
} from './worker/worker.js';

function candle(openTime, high, low) {
  return { openTime, open: (high + low) / 2, high, low, close: (high + low) / 2, volume: 1000 };
}

describe('classifyAdaptiveShortOutcomeNetR (задача №5 - нетен R за ADAPTIVE SHORT)', () => {
  it('приспада единния разходен модел (fee*2+slippage) от TP печалба', () => {
    const record = { atr5m: 1, triggerClose: 100, outcome360m: 5, mfe360m: 5, firstTouchReliable: true, firstTouch: 'tp_reached' };
    // slPct=1.5, tpPct=2.0 -> grossR=2/1.5=1.3333; costR=(0.05*2+0.05)/1.5=0.1 -> netR=1.2333
    expect(classifyAdaptiveShortOutcomeNetR(record)).toBeCloseTo(1.233, 3);
  });

  it('приспада разхода и от SL загуба (-1 остава по-отрицателен нетно)', () => {
    const record = { atr5m: 1, triggerClose: 100, outcome360m: -1.5, mfe360m: 0, firstTouchReliable: true, firstTouch: 'sl_breached_needs_reassessment' };
    expect(classifyAdaptiveShortOutcomeNetR(record)).toBeCloseTo(-1.1, 3);
  });

  it('връща null, когато gross R е null (непотвърдена last-touch последователност) - никога не отгатва', () => {
    const record = { atr5m: 1, triggerClose: 100, outcome360m: 5, mfe360m: 5, firstTouchReliable: false, firstTouch: 'unconfirmed_sequence' };
    expect(classifyAdaptiveShortOutcomeNetR(record)).toBeNull();
  });

  it('връща null, когато записът още не е резолвнат (липсва outcome360m/mfe360m)', () => {
    const record = { atr5m: 1, triggerClose: 100, outcome360m: null, mfe360m: null };
    expect(classifyAdaptiveShortOutcomeNetR(record)).toBeNull();
  });
});

// ЖОКЕР ОДИТ Т.21 (25.12.2026, допълнение на собственика) - "SL загубата се
// записва като -1R без разходите, а печалбата е нетна... разходите трябва
// да участват симетрично при печалба и загуба." Касае конкретно
// /mechanism-comparison (MR/EARLY ENTRY), НЕ classifyAdaptiveShortOutcomeNetR
// по-горе (вече си е симетричен).
describe('calcSymmetricLossNetR (Жокер одит т.21 - симетрични разходи за SL загуба в /mechanism-comparison)', () => {
  it('SL загуба става ПО-ОТРИЦАТЕЛНА от -1 след разходите (огледално на класиращата нетна печалба)', () => {
    // entry=100, sl=99 (риск 1%), totalCostPct=0.15 -> costR=0.15/1=0.15 -> netR=-1.15
    expect(calcSymmetricLossNetR(100, 99, 0.15)).toBeCloseTo(-1.15, 3);
  });
  it('по-малка risk% дистанция -> по-голям относителен разходен удар (costR=totalCostPct/riskPct)', () => {
    // entry=100, sl=99.5 (риск 0.5%), totalCostPct=0.15 -> costR=0.3 -> netR=-1.3
    expect(calcSymmetricLossNetR(100, 99.5, 0.15)).toBeCloseTo(-1.3, 3);
  });
  it('честен null при липсващи данни (НЕ отгатнат -1 fallback тук - вика се прави на caller-а)', () => {
    expect(calcSymmetricLossNetR(null, 99, 0.15)).toBeNull();
    expect(calcSymmetricLossNetR(100, null, 0.15)).toBeNull();
    expect(calcSymmetricLossNetR(100, 99, null)).toBeNull();
    expect(calcSymmetricLossNetR(100, 100, 0.15)).toBeNull(); // риск%=0, неизчислимо
  });
});

// ЖОКЕР ОДИТ Т.17 (25.12.2026, допълнение на собственика) - "Отчетът избира
// епизодите по приемане, а не по момента на ENTRY. Стари кандидати с нови
// входове могат да бъдат пропуснати." earlyEntryShadowRelevantAt е
// общата функция, ползвана от /early-entry-shadow и /mechanism-comparison
// за да филтрират по РЕАЛНИЯ ENTRY момент, не по ss.received.
describe('earlyEntryShadowRelevantAt (Жокер одит т.17 - филтър по реалния ENTRY момент, не по приемането)', () => {
  it('episode С earlyEntry -> earlyEntry.at (РЕАЛНИЯТ LIVE ENTRY момент), НЕ ss.received', () => {
    const rec = { ss: { received: 1000 }, earlyEntry: { at: 5000 } };
    expect(earlyEntryShadowRelevantAt(rec)).toBe(5000);
  });
  it('episode БЕЗ earlyEntry (само SHADOW eligible/missed) -> честен fallback към ss.received', () => {
    const rec = { ss: { received: 1000 }, earlyEntryShadow: { a: { signal: null } } };
    expect(earlyEntryShadowRelevantAt(rec)).toBe(1000);
  });
  it('нито earlyEntry, нито ss -> честен null, никога отгатнат', () => {
    expect(earlyEntryShadowRelevantAt({})).toBeNull();
    expect(earlyEntryShadowRelevantAt(null)).toBeNull();
  });
});

describe('resolveEarlyEntryOutcome (задача №5 - нова резолюция за EARLY ENTRY А/Б)', () => {
  const base = 1_800_000_000_000, span = 300000;

  it('не прави нищо, ако episode няма earlyEntry', () => {
    const episode = {};
    expect(resolveEarlyEntryOutcome(episode, { c5Closed: [] }, base)).toBe(false);
    expect(episode.earlyEntryOutcome).toBeUndefined();
  });

  it('остава false, ако все още няма свещи след входа (пробва пак следващия тик)', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    const result = { c5Closed: [candle(base - span, 100, 99)] };
    expect(resolveEarlyEntryOutcome(episode, result, base)).toBe(false);
    expect(episode.earlyEntryOutcome).toBeUndefined();
  });

  it('честно "unconfirmed_sequence"/insufficient_candle_history, ако първата налична свещ вече е подминала входа с >1 span', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    const result = { c5Closed: [candle(base + 3 * span, 108, 107)] };
    expect(resolveEarlyEntryOutcome(episode, result, base + 10 * span)).toBe(true);
    expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'unconfirmed_sequence', reliable: false, reason: 'insufficient_candle_history' });
  });

  // ЖОКЕР ОДИТ Т.9, допълнение на собственика (25.12.2026) - "Проверката
  // 'пропуск >300 секунди' НЕ решава оригиналния дефект. Точно пропускът от
  // 299 секунди беше възпроизведен с reliable=true." entryAt пада 1мс след
  // границата на свещта, съдържаща входа - тая свещ (openTime=base-1000,
  // затваря на base+299000) преди поправката се пропускаше МЪЛЧАЛИВО
  // (филтрирана от `>= e.at`), оставяйки 299 секунди СЛЕД самия вход
  // непроверени.
  it('ЕНТРИ свещта (съдържаща самия вход, 299 сек пропуск до следващата) показва TP пробив в цялата си височина -> unconfirmed_sequence, НЕ незаслужено reliable:true', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    const entryCandle = candle(base - 1000, 111, 100); // high>=110(TP) - неясно дали преди или след входа
    const result = { c5Closed: [entryCandle, candle(base + 299000, 101, 100), candle(base + 10 * span, 101, 100)] };
    expect(resolveEarlyEntryOutcome(episode, result, base + 11 * span)).toBe(true);
    expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'unconfirmed_sequence', reliable: false, reason: 'entry_candle_ambiguous_touch' });
  });
  it('ЕНТРИ свещта присъства и е ДОКАЗАНО безопасна (нито SL, нито TP в цялата ѝ височина) -> продължава нормално, засича реалния TP в следващата свещ', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    const entryCandle = candle(base - 1000, 101, 100); // далеч от SL(95)/TP(110) - доказано безопасна
    const tpCandle = candle(base + 299000, 111, 105);
    const result = { c5Closed: [entryCandle, tpCandle, candle(base + 10 * span, 101, 100)] };
    expect(resolveEarlyEntryOutcome(episode, result, base + 11 * span)).toBe(true);
    expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'tp_reached', reliable: true, firstHitAt: tpCandle.openTime });
  });
  it('ЕНТРИ свещта изобщо ЛИПСВА (нито една свещ не покрива самия ENTRY момент), дори МАЛЪК пропуск -> insufficient_candle_history, НЕ подразбиращо reliable:true', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    const result = { c5Closed: [candle(base + 1000, 101, 100), candle(base + 10 * span, 101, 100)] };
    expect(resolveEarlyEntryOutcome(episode, result, base + 11 * span)).toBe(true);
    expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'unconfirmed_sequence', reliable: false, reason: 'insufficient_candle_history' });
  });

  it('остава false, докато нищо не е докоснато (status active)', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    const result = { c5Closed: [candle(base, 101, 100), candle(base + span, 102, 101)] };
    expect(resolveEarlyEntryOutcome(episode, result, base + 2 * span)).toBe(false);
    expect(episode.earlyEntryOutcome).toBeUndefined();
  });

  it('потвърждава tp_reached с непрекъснато покритие (reliable:true)', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    const result = { c5Closed: [candle(base, 101, 100), candle(base + span, 111, 101)] };
    expect(resolveEarlyEntryOutcome(episode, result, base + 2 * span)).toBe(true);
    expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'tp_reached', reliable: true });
  });

  it('честно "unconfirmed_sequence", ако има дупка в покритието ПРЕДИ докосването', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
    // дупка от 3 span-а между първата и втората свещ, преди TP докосването.
    const result = { c5Closed: [candle(base, 101, 100), candle(base + 4 * span, 111, 101)] };
    expect(resolveEarlyEntryOutcome(episode, result, base + 5 * span)).toBe(true);
    expect(episode.earlyEntryOutcome).toMatchObject({ status: 'unconfirmed_sequence', reliable: false, reason: 'insufficient_candle_history' });
  });

  it('веднъж резолвнато, никога не се презаписва ("без презаписване на историята")', () => {
    const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 }, earlyEntryOutcome: { resolved: true, status: 'tp_reached', reliable: true, firstHitAt: base, resolvedAt: base } };
    const result = { c5Closed: [candle(base + span, 50, 40)] }; // хипотетично SL ниво - НЕ бива да променя вече записания резултат
    expect(resolveEarlyEntryOutcome(episode, result, base + 2 * span)).toBe(false);
    expect(episode.earlyEntryOutcome.status).toBe('tp_reached');
  });

  // 360-МИНУТЕН ХОРИЗОНТ (25.12.2026, Жокер одит т.28) - преди поправката
  // тук нямаше горна граница: ако цената просто остане между SL/TP
  // завинаги, resolveEarlyEntryOutcome никога не резолвираше episode-а.
  describe('360-минутен хоризонт (Жокер одит т.28)', () => {
    const horizonSpans = EARLY_ENTRY_OUTCOME_HORIZON_MS / span; // 72

    it('цена между SL/TP ЦЯЛАТА 360-минутна история, непрекъснато покритие -> честно "horizon_expired_no_touch", reliable:true', () => {
      const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans; i++) candles.push(candle(base + i * span, 102, 101)); // никога не докосва 95/110
      const result = { c5Closed: candles };
      expect(resolveEarlyEntryOutcome(episode, result, base + horizonSpans * span)).toBe(true);
      expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'horizon_expired_no_touch', reliable: true, firstHitAt: null });
    });

    it('покритието стига само ДО 71-вата свещ (хоризонтът още не е напълно покрит) -> остава false, пробва пак', () => {
      const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans - 1; i++) candles.push(candle(base + i * span, 102, 101)); // една свещ по-малко от пълния хоризонт
      const result = { c5Closed: candles };
      expect(resolveEarlyEntryOutcome(episode, result, base + (horizonSpans - 1) * span)).toBe(false);
      expect(episode.earlyEntryOutcome).toBeUndefined();
    });

    it('дупка в покритието ВЪТРЕ в хоризонта (преди докосване) -> честно "unconfirmed_sequence", НЕ лъжливо "horizon_expired_no_touch"', () => {
      const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
      const candles = [candle(base, 102, 101)];
      // дупка от 3 span-а в средата, после продължава до края на хоризонта - никъде не докосва SL/TP.
      for (let i = 4; i < horizonSpans; i++) candles.push(candle(base + i * span, 102, 101));
      const result = { c5Closed: candles };
      expect(resolveEarlyEntryOutcome(episode, result, base + horizonSpans * span)).toBe(true);
      expect(episode.earlyEntryOutcome).toMatchObject({ status: 'unconfirmed_sequence', reliable: false, reason: 'insufficient_candle_history', firstHitAt: null });
    });

    it('TP докоснат ТОЧНО на границата на хоризонта (последната свещ, затваряща точно на horizonDueAt) -> честно "tp_reached", не хоризонтен timeout', () => {
      const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans - 1; i++) candles.push(candle(base + i * span, 102, 101));
      candles.push(candle(base + (horizonSpans - 1) * span, 111, 101)); // последната свещ (затваря точно на horizonDueAt) докосва TP
      const result = { c5Closed: candles };
      expect(resolveEarlyEntryOutcome(episode, result, base + horizonSpans * span)).toBe(true);
      expect(episode.earlyEntryOutcome).toMatchObject({ status: 'tp_reached', reliable: true, firstHitAt: base + (horizonSpans - 1) * span });
    });

    it('свещ, чието ЗАТВАРЯНЕ е СЛЕД horizonDueAt (макар да ОТВАРЯ преди него) - изключена изцяло, дори ако докосва TP', () => {
      const episode = { earlyEntry: { at: base, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans - 1; i++) candles.push(candle(base + i * span, 102, 101));
      // отваря ПРЕДИ horizonDueAt, но затваря СЛЕД него (openTime+span > horizonDueAt) - изключена от детекцията.
      candles.push(candle(base + (horizonSpans - 1) * span + 1, 111, 101));
      const result = { c5Closed: candles };
      // без последната свещ, покритието спира ТОЧНО 1мс преди horizonDueAt - "хоризонтът още не е напълно покрит".
      expect(resolveEarlyEntryOutcome(episode, result, base + horizonSpans * span + 1)).toBe(false);
      expect(episode.earlyEntryOutcome).toBeUndefined();
    });

    // ПОПРАВКА (27.12.2026, трета независима проверка, преди deploy, т.1) -
    // "възпроизведох EXPIRED/reliable:true дори 10 секунди ПРЕДИ изтичане на
    // 360 мин." entryAt НЕ на свещна граница (15 сек навътре, established
    // owner случай) - свещното покритие вече "стига" по established
    // толеранс, но wall-clock now е РЕАЛНО преди horizonDueAt.
    it('ENTRY не на свещна граница, свещното покритие вече стига по толеранса, НО now е 10 сек ПРЕДИ реалния horizonDueAt -> остава false (времето решава, не свещите)', () => {
      const entryAt = base + 15000;
      const horizonDueAt = entryAt + EARLY_ENTRY_OUTCOME_HORIZON_MS;
      const episode = { earlyEntry: { at: entryAt, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i <= horizonSpans; i++) candles.push(candle(base + i * span, 102, 101)); // 73 свещи, никога не докосва 95/110
      const result = { c5Closed: candles };
      expect(resolveEarlyEntryOutcome(episode, result, horizonDueAt - 10000)).toBe(false);
      expect(episode.earlyEntryOutcome).toBeUndefined();
    });

    // "При последната частична свещ с TP в диапазона резултатът пак е
    // EXPIRED, въпреки неизвестната последователност." - "възседналата"
    // свещ (НАРОЧНО изключена от детекцията, защото затваря СЛЕД
    // horizonDueAt) докосва TP в собствения си диапазон - дали преди или
    // след точния horizonDueAt момент не може да се определи само от OHLC.
    it('ENTRY не на свещна граница, "възседналата" свещ (затваря СЛЕД horizonDueAt) показва TP докосване в своя диапазон -> честно unconfirmed_sequence, НЕ фабрикуван "no touch"', () => {
      const entryAt = base + 15000;
      const horizonDueAt = entryAt + EARLY_ENTRY_OUTCOME_HORIZON_MS;
      const episode = { earlyEntry: { at: entryAt, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans; i++) candles.push(candle(base + i * span, 102, 101)); // 72 чисти свещи, покритие СТРОГО под horizonDueAt
      candles.push(candle(base + horizonSpans * span, 111, 101)); // "възседналата" свещ - докосва TP(110)
      const result = { c5Closed: candles };
      expect(resolveEarlyEntryOutcome(episode, result, horizonDueAt)).toBe(true);
      expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'unconfirmed_sequence', reliable: false, reason: 'horizon_boundary_candle_ambiguous_touch', firstHitAt: null });
    });

    // ПОПРАВКА (27.12.2026, четвърта независима проверка, преди deploy) -
    // "При ENTRY в 05:40:15 хоризонтът изтича в 11:40:15. Ако резолверът се
    // изпълни в 11:40:25, свещта 11:40-11:45 още не е затворена... Дори след
    // 11:45... резултатът остава непотвърден завинаги." Точно тоя сценарий -
    // "възседналата" свещ липсва от c5Closed, НЕ защото данните реално липсват,
    // а защото просто още не Е затворила (10 сек СЛЕД horizonDueAt, свещта
    // затваря чак след още ~4м50с).
    it('ENTRY не на свещна граница, "възседналата" свещ ОЩЕ НЕ Е затворила (10 сек след horizonDueAt, owner-ска репродукция 11:40:25) -> честно false (опитай пак), НЕ терминално unconfirmed', () => {
      const entryAt = base + 15000;
      const horizonDueAt = entryAt + EARLY_ENTRY_OUTCOME_HORIZON_MS;
      const episode = { earlyEntry: { at: entryAt, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans; i++) candles.push(candle(base + i * span, 102, 101)); // 72 чисти свещи, "възседналата" липсва изцяло (още не е затворила)
      const result = { c5Closed: candles };
      expect(resolveEarlyEntryOutcome(episode, result, horizonDueAt + 10000)).toBe(false);
      expect(episode.earlyEntryOutcome).toBeUndefined(); // НЕ заключено терминално - следващият опит трябва да може да резолвира честно
    });

    it('СЪЩИЯТ случай, СЛЕД като "възседналата" свещ РЕАЛНО затвори и доказва липса на TP/SL -> вече честно "horizon_expired_no_touch" (НЕ остава непотвърден завинаги)', () => {
      const entryAt = base + 15000;
      const horizonDueAt = entryAt + EARLY_ENTRY_OUTCOME_HORIZON_MS;
      const episode = { earlyEntry: { at: entryAt, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans; i++) candles.push(candle(base + i * span, 102, 101));
      candles.push(candle(base + horizonSpans * span, 102, 101)); // "възседналата" свещ вече Е затворила, НЕ докосва 95/110
      const result = { c5Closed: candles };
      const straddlingCloseAt = base + (horizonSpans + 1) * span;
      expect(resolveEarlyEntryOutcome(episode, result, straddlingCloseAt)).toBe(true);
      expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'horizon_expired_no_touch', reliable: true, firstHitAt: null });
    });

    it('"възседналата" свещ ДЕЙСТВИТЕЛНО липсва и след допустимия срок (established V2_STALE_COVERAGE_GAP_MS толеранс СЛЕД очакваното ѝ затваряне) -> честно терминално unconfirmed_sequence/horizon_boundary_candle_missing (UNCONFIRMED, не вечно чакане)', () => {
      const entryAt = base + 15000;
      const horizonDueAt = entryAt + EARLY_ENTRY_OUTCOME_HORIZON_MS;
      const episode = { earlyEntry: { at: entryAt, direction: 'long', sl: 95, tp: 110 } };
      const candles = [];
      for (let i = 0; i < horizonSpans; i++) candles.push(candle(base + i * span, 102, 101)); // "възседналата" липсва - дори след допустимия срок
      const result = { c5Closed: candles };
      const straddlingExpectedCloseAt = base + (horizonSpans + 1) * span;
      const V2_STALE_COVERAGE_GAP_MS = span; // established толеранс = 1 span, виж коментара в worker.js
      expect(resolveEarlyEntryOutcome(episode, result, straddlingExpectedCloseAt + V2_STALE_COVERAGE_GAP_MS)).toBe(true);
      expect(episode.earlyEntryOutcome).toMatchObject({ resolved: true, status: 'unconfirmed_sequence', reliable: false, reason: 'horizon_boundary_candle_missing', firstHitAt: null });
    });
  });
});

describe('buildMechanismStatRow (задача №5 - генерична агрегация per механизъм)', () => {
  it('никога не смесва unconfirmed/unresolved с win/loss бройките', () => {
    const items = [
      { netR: 1.2, resolvedState: 'win', entryPriceTier: 'confirmed_quote' },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'virtual_executable' },
      { netR: null, resolvedState: 'unconfirmed', entryPriceTier: 'analytical' },
      { netR: null, resolvedState: 'unresolved', entryPriceTier: 'virtual_executable' },
    ];
    const row = buildMechanismStatRow(items);
    expect(row.entrySignals).toBe(4);
    expect(row.tpReached).toBe(1);
    expect(row.slReached).toBe(1);
    expect(row.unconfirmedCount).toBe(1);
    expect(row.unresolvedCount).toBe(1);
    expect(row.winRatePct).toBe(50);
    expect(row.totalNetR).toBeCloseTo(0.2, 5);
    expect(row.entryPriceTiers).toEqual({ analytical: 1, virtual_executable: 2, confirmed_quote: 1, actually_executed: 0 });
  });

  it('profitFactor/maxDrawdownR се изчисляват само от потвърдените R стойности', () => {
    const items = [
      { netR: 2, resolvedState: 'win', entryPriceTier: 'confirmed_quote' },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote' },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote' },
    ];
    const row = buildMechanismStatRow(items);
    expect(row.profitFactor).toBeCloseTo(1, 5); // gp=2, gl=2
    expect(row.maxDrawdownR).toBeCloseTo(2, 5); // cum: 2 -> 1 -> 0, peak=2, най-нисък cum=0
  });

  it('празен списък връща честни null-ове, не 0 като фиктивен резултат', () => {
    const row = buildMechanismStatRow([]);
    expect(row.winRatePct).toBeNull();
    expect(row.totalNetR).toBeNull();
    expect(row.profitFactor).toBeNull();
    expect(row.maxDrawdownR).toBeNull();
  });

  // ЖОКЕР ОДИТ Т.22 (25.12.2026, допълнение на собственика) - "MaxDrawdown
  // се изчислява без гарантирана хронология... еднакви сделки дават 1R или
  // 2R спад само при различна подредба на записите." Поправка: сортираме по
  // it.resolvedAt (реалния изходен момент), НЕ по входния array ред.
  it('т.22 - maxDrawdownR е ЕДНАКЪВ независимо от входния array ред, щом resolvedAt е еднакъв хронологичен ред (loss->loss->win даваше 2R спад при погрешен ред, сега винаги 0R - печалбата идва ПЪРВА хронологично)', () => {
    const itemsShuffled = [
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote', resolvedAt: 300 },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote', resolvedAt: 200 },
      { netR: 2, resolvedState: 'win', entryPriceTier: 'confirmed_quote', resolvedAt: 100 },
    ];
    const itemsAlreadySorted = [
      { netR: 2, resolvedState: 'win', entryPriceTier: 'confirmed_quote', resolvedAt: 100 },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote', resolvedAt: 200 },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote', resolvedAt: 300 },
    ];
    const rowShuffled = buildMechanismStatRow(itemsShuffled);
    const rowSorted = buildMechanismStatRow(itemsAlreadySorted);
    // Печалбата (resolvedAt:100) РЕАЛНО се е случила ПРЕДИ двете загуби
    // (resolvedAt:200/300) - хронологично cum: 2 -> 1 -> 0, peak=2, maxDd=2
    // (НЕ 0, какъвто грешен "входен ред" резултат би дал при array-ред loss,loss,win).
    expect(rowShuffled.maxDrawdownR).toBeCloseTo(2, 5);
    expect(rowShuffled.maxDrawdownR).toBe(rowSorted.maxDrawdownR);
    expect(rowShuffled.totalNetR).toBeCloseTo(0, 5);
  });
  it('т.22 - стабилен ред при равни/липсващи resolvedAt (запазва относителния входен ред, не разбърква произволно)', () => {
    const items = [
      { netR: 1, resolvedState: 'win', entryPriceTier: 'confirmed_quote' },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote' },
    ];
    const row = buildMechanismStatRow(items);
    expect(row.maxDrawdownR).toBeCloseTo(1, 5); // win(1) после loss(-1) -> cum:1->0, peak=1, maxDd=1
  });

  // ПОПРАВКА (27.12.2026, трета независима проверка, преди deploy, т.4) -
  // "а EXPIRED и UNKNOWN остават unresolved." Преди поправката resolvedState
  // 'expired_no_touch'/'unknown_outcome' (вече стъпквани от item-билдъра в
  // worker.js, виж coментара при resolvedState присвояването) падаха в
  // default "unresolved" броя - неразличими от "още не сме и пробвали".
  it('т.4 - resolvedState "expired_no_touch"/"unknown_outcome" получават СОБСТВЕНИ броячи, НЕ се бъркат с unresolvedCount (честно резолвирани, терминални състояния)', () => {
    const items = [
      { netR: 1.5, resolvedState: 'win', entryPriceTier: 'confirmed_quote' },
      { netR: null, resolvedState: 'expired_no_touch', entryPriceTier: 'confirmed_quote' },
      { netR: null, resolvedState: 'expired_no_touch', entryPriceTier: 'confirmed_quote' },
      { netR: null, resolvedState: 'unknown_outcome', entryPriceTier: 'confirmed_quote' },
      { netR: null, resolvedState: 'unresolved', entryPriceTier: 'confirmed_quote' }, // истински "още чакаме"
    ];
    const row = buildMechanismStatRow(items);
    expect(row.expiredNoTouchCount).toBe(2);
    expect(row.unknownOutcomeCount).toBe(1);
    expect(row.unresolvedCount).toBe(1); // САМО истински still-pending, не 4
  });

  // "все още брои Binance, MEXC Spot и Futures резултати заедно... Разграничи
  // източниците." - candleSource вече се стъпква на всеки EARLY ENTRY item
  // (виж item-билдъра в worker.js) - bySource разбива win/loss/брой ПО
  // източник, вместо да ги слива в един общ сбор.
  it('т.4 - bySource разбива win/loss/entrySignals/totalNetR ПО candleSource (Binance analytical-only НЕ се слива с MEXC Futures/Spot)', () => {
    const items = [
      { netR: 1, resolvedState: 'win', entryPriceTier: 'confirmed_quote', candleSource: 'binanceAnalyticalOnly' },
      { netR: -1, resolvedState: 'loss', entryPriceTier: 'confirmed_quote', candleSource: 'binanceAnalyticalOnly' },
      { netR: 2, resolvedState: 'win', entryPriceTier: 'confirmed_quote', candleSource: 'mexcFutures' },
      { netR: null, resolvedState: 'unresolved', entryPriceTier: 'confirmed_quote', candleSource: null }, // все още нерезолвиран - честно null, не отгатнат източник
    ];
    const row = buildMechanismStatRow(items);
    expect(row.bySource.binanceAnalyticalOnly).toEqual({ entrySignals: 2, tpReached: 1, slReached: 1, totalNetR: 0 });
    expect(row.bySource.mexcFutures).toEqual({ entrySignals: 1, tpReached: 1, slReached: 0, totalNetR: 2 });
    expect(row.bySource.not_applicable).toEqual({ entrySignals: 1, tpReached: 0, slReached: 0, totalNetR: 0 });
  });
});

describe('pickFirstValidPlanPerEpisode (задача №5 - "предварително определен първи валиден план")', () => {
  it('избира по-РАННИЯ at на episode, независимо от резултата (не най-печелившия)', () => {
    const itemsByMechanism = {
      mr_standard: [{ episodeId: 'e1', at: 1000, netR: -1, resolvedState: 'loss' }],
      early_entry_a: [{ episodeId: 'e1', at: 500, netR: 2, resolvedState: 'win' }],
    };
    const picked = pickFirstValidPlanPerEpisode(itemsByMechanism);
    expect(picked).toHaveLength(1);
    expect(picked[0]).toMatchObject({ episodeId: 'e1', at: 500, mechanism: 'early_entry_a', netR: 2 });
  });

  it('игнорира items без episodeId (ADAPTIVE SHORT не участва в тая дедупликация)', () => {
    const itemsByMechanism = { adaptive_short: [{ episodeId: null, at: 100, netR: 1 }] };
    expect(pickFirstValidPlanPerEpisode(itemsByMechanism)).toHaveLength(0);
  });

  it('различни episode-и не се сливат', () => {
    const itemsByMechanism = {
      mr_standard: [{ episodeId: 'e1', at: 100, netR: 1 }],
      early_entry_b: [{ episodeId: 'e2', at: 200, netR: -1 }],
    };
    expect(pickFirstValidPlanPerEpisode(itemsByMechanism)).toHaveLength(2);
  });
});

describe('buildMechanismComparisonSummary (задача №5 - цялостна интеграция)', () => {
  it('комбинираната бройка дедуплицира САМО вътре в MR семейството, ADAPTIVE SHORT се брои изцяло отделно', () => {
    const summary = buildMechanismComparisonSummary({
      adaptiveShortItems: [
        { episodeId: null, at: 10, netR: 1, resolvedState: 'win', entryPriceTier: 'virtual_executable' },
        { episodeId: null, at: 20, netR: -1, resolvedState: 'loss', entryPriceTier: 'virtual_executable' },
      ],
      mrStandardItems: [{ episodeId: 'e1', at: 100, netR: -1, resolvedState: 'loss', entryPriceTier: 'virtual_executable' }],
      earlyEntryAItems: [{ episodeId: 'e1', at: 50, netR: 1.5, resolvedState: 'win', entryPriceTier: 'confirmed_quote' }],
      earlyEntryBItems: [{ episodeId: 'e2', at: 200, netR: 1, resolvedState: 'win', entryPriceTier: 'confirmed_quote' }],
      earlyEntryBothItems: [],
    });
    // e1: early_entry_a (at=50) печели пред mr_standard (at=100) по-ранно време -> 1 комбиниран запис, не 2.
    // + e2 (early_entry_b) + 2-та adaptive_short записа (без дедуп) = 4 общо комбинирани.
    expect(summary.combined.entrySignals).toBe(4);
    expect(summary.byMechanism.adaptive_short.entrySignals).toBe(2);
    expect(summary.byMechanism.mr_standard.entrySignals).toBe(1);
    expect(summary.byMechanism.early_entry_a.entrySignals).toBe(1);
    expect(summary.byMechanism.early_entry_b.entrySignals).toBe(1);
    expect(summary.combinedDedupScope).toBe('episode_id_within_mr_family_only');
    expect(summary.labels).toBe(MECHANISM_COMPARISON_LABELS);
    expect(Array.isArray(summary.notes)).toBe(true);
    expect(summary.notes.length).toBeGreaterThan(0);
  });

  it('actually_executed винаги е 0 за всеки механизъм (без автоматично изпълнение, без лични сделки)', () => {
    const summary = buildMechanismComparisonSummary({
      adaptiveShortItems: [{ episodeId: null, at: 1, netR: 1, resolvedState: 'win', entryPriceTier: 'virtual_executable' }],
      mrStandardItems: [], earlyEntryAItems: [], earlyEntryBItems: [], earlyEntryBothItems: [],
    });
    for (const row of Object.values(summary.byMechanism)) {
      expect(row.entryPriceTiers.actually_executed).toBe(0);
    }
    expect(summary.combined.entryPriceTiers.actually_executed).toBe(0);
  });
});
