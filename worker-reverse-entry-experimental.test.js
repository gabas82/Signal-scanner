// EARLY ENTRY — REVERSE EXPERIMENTAL (27.12.2026, собственик, окончателно
// одобрен дизайн след три независими сверки с Жокера) - Phase 1: Telegram
// only, виртуален паралелен обратен поток, ORIGINAL абсолютен приоритет,
// нулев допълнителен market fetch, независим kill switch.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import worker, {
  isEarlyEntryReverseExperimentalEnabled, isEarlyEntryReverseWhatsAppEnabled,
  buildReverseEarlyEntryExperimental, attachReverseEarlyEntryExperimental,
  buildReverseEarlyEntryNotificationText, attemptReverseEarlyEntryDelivery,
  resolveFirstTouchOutcomeGeneric, resolveReverseEarlyEntryOutcome, hasPendingReverseOutcome,
  planEarlyEntryOutcomeQueueDiscovery, planEarlyEntryOutcomeQueueProcessing,
  buildQueueFastLookMarketResult,
  evaluateEarlyEntryLiveEval, evaluateEarlyEntryShadowForMember, attemptEarlyEntryLivePromotion,
  EARLY_ENTRY_MAX_CHASE_ATR_MULT, EARLY_ENTRY_DELIVERY_EXPIRE_MS,
  QUEUE_TIMELY_ENTRY_MIN_NET_RR,
} from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function candle(openTime, open, high, low, close, volume = 1000) {
  return { openTime, open, high, low, close, volume };
}
function mexcQuote({ bid, ask, price, now, amount24 = 200000 }) {
  return { venue: 'mexc_futures', bid, ask, price, amount24, candleAt: now };
}

describe('(A) isEarlyEntryReverseExperimentalEnabled / isEarlyEntryReverseWhatsAppEnabled - kill switch', () => {
  it("env.EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED==='1' -> true, всичко друго -> false", () => {
    expect(isEarlyEntryReverseExperimentalEnabled({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' })).toBe(true);
    expect(isEarlyEntryReverseExperimentalEnabled({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: 'true' })).toBe(false);
    expect(isEarlyEntryReverseExperimentalEnabled({})).toBe(false);
    expect(isEarlyEntryReverseExperimentalEnabled(undefined)).toBe(false);
  });
  it('WhatsApp за REVERSE е ВИНАГИ false в Фаза 1, независимо от env', () => {
    expect(isEarlyEntryReverseWhatsAppEnabled({ EARLY_ENTRY_REVERSE_WHATSAPP_ENABLED: '1' })).toBe(false);
    expect(isEarlyEntryReverseWhatsAppEnabled({})).toBe(false);
  });
});

describe('(B) buildReverseEarlyEntryExperimental - чиста функция, mirror (2a) + structural (2b)', () => {
  const now = 1_800_000_000_000;
  const baseEpisode = () => ({ id: 'ep1', symbol: 'REVUSDT', earlyEntry: { id: 'ep1:long:' + now, entryPrice: 10000, sl: 9900, tp: 10300 } });

  it('mexcLivePrice без bid/ask (неизпълнима REVERSE котировка) -> честно executable:false за ДВАТА варианта, без фабрикувана цена', () => {
    const episode = baseEpisode();
    const r = buildReverseEarlyEntryExperimental({
      episode, direction: 'long', marketResult: { price: 10000, targetDirection: 'long', targetPrice: 10500 },
      candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 100, mexcLivePrice: { venue: 'mexc_futures', bid: null, ask: null }, now,
    });
    expect(r.reverseExecutableRefPrice).toBeNull();
    expect(r.mirrorVariant.executable).toBe(false);
    expect(r.structuralVariant.executable).toBe(false);
    expect(r.mirrorVariant.sl).toBeNull();
    expect(r.structuralVariant.sl).toBeNull();
    expect(r.sentLive).toBe(false);
  });

  it('ORIGINAL LONG -> REVERSE SHORT: executable ref = bid (НЕ ask), MAX CHASE от СОБСТВЕНАТА обратна цена (не flip на несвързан triggerLevel)', () => {
    const episode = baseEpisode();
    const mexcLivePrice = mexcQuote({ bid: 9990, ask: 10010, price: 10000, now });
    const r = buildReverseEarlyEntryExperimental({
      episode, direction: 'long', marketResult: { price: 10000, targetDirection: 'long', targetPrice: 10500, support: null, resistance: null, vpVal: null, vpVah: null },
      candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 100, mexcLivePrice, now,
    });
    expect(r.reverseDirection).toBe('short');
    expect(r.reverseExecutableRefPrice).toBe(9990); // bid, SHORT изпълнимата страна
    expect(r.maxChase).toBeCloseTo(9990 - EARLY_ENTRY_MAX_CHASE_ATR_MULT * 100, 10); // sign=-1 за short, анкерирана от 9990, НЕ от произволен triggerLevel
    // mirror (2a) - БУКВАЛНА размяна на ОРИГИНАЛНИТЕ абсолютни нива (sl=9900,
    // tp=10300) - ORIGINAL TP (10300) става REVERSE SL, ORIGINAL SL (9900)
    // става REVERSE TP; R:R се смята от РЕАЛНАТА обратна изпълнима цена
    // (9990) до тия ФИКСИРАНИ нива, НЕ от пре-базирани дистанции.
    expect(r.mirrorVariant.sl).toBe(10300); // = оригиналния TP, буквално
    expect(r.mirrorVariant.tp).toBe(9900); // = оригиналния SL, буквално
    expect(r.mirrorVariant.executable).toBe(true);
    expect(r.mirrorVariant.netRiskRewardRatio).toBeCloseTo(0.2121946784653615, 10);
    expect(r.mirrorVariant.netRiskRewardRatio).toBeLessThan(QUEUE_TIMELY_ENTRY_MIN_NET_RR);
    expect(r.mirrorVariant.eligible).toBe(false);
    expect(r.mirrorVariant.totalCostPct).toBeCloseTo(0.2, 10);
  });

  it('targetDirection СЪВПАДА с reverseDirection -> structural (2b) реюзва структурния target, structuralTargetAvailable:true', () => {
    const episode = baseEpisode();
    const mexcLivePrice = mexcQuote({ bid: 9990, ask: 10010, price: 10000, now });
    const r = buildReverseEarlyEntryExperimental({
      episode, direction: 'long', marketResult: { price: 10000, targetDirection: 'short', targetPrice: 9500, support: null, resistance: 10100, vpVal: null, vpVah: null, vpHvn: [] },
      candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 100, mexcLivePrice, now,
    });
    expect(r.structuralVariant.structuralTargetAvailable).toBe(true);
    expect(r.structuralVariant.sl).toBeGreaterThan(9990); // SL над входа за SHORT (resistance-базиран)
    expect(r.structuralVariant.tp).toBeLessThan(9990); // TP под входа
  });

  it('targetDirection НЕ съвпада с reverseDirection (принадлежи на ORIGINAL импулса) -> честен ATR fallback, structuralTargetAvailable:false, НИКОГА мълчаливо скрито/фабрикувано', () => {
    const episode = baseEpisode();
    const mexcLivePrice = mexcQuote({ bid: 9990, ask: 10010, price: 10000, now });
    const r = buildReverseEarlyEntryExperimental({
      episode, direction: 'long', marketResult: { price: 10000, targetDirection: 'long', targetPrice: 10500, support: 9800, resistance: null, vpVal: null, vpVah: null, vpHvn: [] },
      candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 100, mexcLivePrice, now,
    });
    expect(r.structuralVariant.structuralTargetAvailable).toBe(false);
    expect(r.structuralVariant.sl).not.toBeNull(); // ATR fallback все пак дава валиден SL
    expect(r.structuralVariant.tp).not.toBeNull();
    expect(r.structuralVariant.sl).toBeGreaterThan(r.reverseExecutableRefPrice); // SL над входа, SHORT
    expect(r.structuralVariant.tp).toBeLessThan(r.reverseExecutableRefPrice); // TP под входа
  });

  it('LONG/SHORT СИМЕТРИЯ - огледални фикстури дават огледални резултати (reverseDirection, executable страна, знак на MAX CHASE)', () => {
    const mexcLivePriceLong = mexcQuote({ bid: 9990, ask: 10010, price: 10000, now });
    const rFromLong = buildReverseEarlyEntryExperimental({
      episode: { id: 'ep1', symbol: 'SYMUSDT', earlyEntry: { id: 'x', entryPrice: 10000, sl: 9900, tp: 10300 } },
      direction: 'long', marketResult: { price: 10000, targetDirection: 'long', targetPrice: 10500 },
      candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 100, mexcLivePrice: mexcLivePriceLong, now,
    });
    const mexcLivePriceShort = mexcQuote({ bid: 9990, ask: 10010, price: 10000, now });
    const rFromShort = buildReverseEarlyEntryExperimental({
      episode: { id: 'ep2', symbol: 'SYMUSDT', earlyEntry: { id: 'y', entryPrice: 10000, sl: 10100, tp: 9700 } }, // огледален ORIGINAL SHORT (риск/печалба еднакви разстояния)
      direction: 'short', marketResult: { price: 10000, targetDirection: 'short', targetPrice: 9500 },
      candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 100, mexcLivePrice: mexcLivePriceShort, now,
    });
    expect(rFromLong.reverseDirection).toBe('short');
    expect(rFromShort.reverseDirection).toBe('long');
    expect(rFromLong.reverseExecutableRefPrice).toBe(9990); // bid за SHORT
    expect(rFromShort.reverseExecutableRefPrice).toBe(10010); // ask за LONG
    expect(rFromLong.maxChase).toBeLessThan(rFromLong.reverseExecutableRefPrice); // sign=-1
    expect(rFromShort.maxChase).toBeGreaterThan(rFromShort.reverseExecutableRefPrice); // sign=+1
    // mirror SL/TP огледално разположени спрямо входа
    expect(rFromLong.mirrorVariant.sl).toBeGreaterThan(rFromLong.reverseExecutableRefPrice);
    expect(rFromShort.mirrorVariant.sl).toBeLessThan(rFromShort.reverseExecutableRefPrice);
  });

  it('originalOpportunityId = оригиналния earlyEntry.id - общ идентификатор за dedup/сравнение, id е детерминиран', () => {
    const episode = baseEpisode();
    const mexcLivePrice = mexcQuote({ bid: 9990, ask: 10010, price: 10000, now });
    const r = buildReverseEarlyEntryExperimental({
      episode, direction: 'long', marketResult: { price: 10000, targetDirection: 'long', targetPrice: 10500 },
      candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 100, mexcLivePrice, now,
    });
    expect(r.originalOpportunityId).toBe(episode.earlyEntry.id);
    expect(r.id).toBe(`reverse:${episode.earlyEntry.id}`);
    expect(r.sentLive).toBe(false);
  });

  // ПОПРАВКА 1 (27.12.2026, независим преглед на 53dbd8d) - mirror (2a)
  // трябва да е БУКВАЛНА размяна на ОРИГИНАЛНИТЕ АБСОЛЮТНИ нива (e.sl/e.tp),
  // НЕ пре-базиране на дистанциите от новата обратна цена. Точният worked
  // example на собственика: ORIGINAL LONG entry=100, SL=99, TP=104 ->
  // REVERSE SHORT, reverseExecutableRefPrice=100 -> SL=104 (буквално
  // ORIGINAL TP), TP=99 (буквално ORIGINAL SL) -> гросс R:R = reward/risk =
  // |100-99|/|104-100| = 1/4 = 0.25. СТАРИЯТ (грешен) код даваше SL=101,
  // TP=96, гросс R:R=4.
  describe('ПОПРАВКА 1 - mirror (2a) буквална размяна на абсолютните нива, не пре-базирани дистанции', () => {
    it('owner worked example: ORIGINAL LONG entry=100/SL=99/TP=104 -> REVERSE SHORT mirror SL=104 (=ORIGINAL TP), TP=99 (=ORIGINAL SL), гросс R:R≈0.25', () => {
      const episode = { id: 'ep-owner', symbol: 'OWNERUSDT', earlyEntry: { id: 'ep-owner:long:' + now, entryPrice: 100, sl: 99, tp: 104 } };
      const mexcLivePrice = mexcQuote({ bid: 100, ask: 100.2, price: 100.1, now });
      const r = buildReverseEarlyEntryExperimental({
        episode, direction: 'long', marketResult: { price: 100.1, targetDirection: 'long', targetPrice: 110 },
        candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 1, mexcLivePrice, now,
      });
      expect(r.reverseDirection).toBe('short');
      expect(r.reverseExecutableRefPrice).toBe(100); // bid, точно както в owner примера
      expect(r.mirrorVariant.sl).toBe(104); // буквално ORIGINAL TP, НЕ 101 (старата грешна дистанционна версия)
      expect(r.mirrorVariant.tp).toBe(99); // буквално ORIGINAL SL, НЕ 96
      expect(r.mirrorVariant.executable).toBe(true);
      // гросс R:R (reward/risk, ПРЕДИ разходи) от РЕАЛНАТА обратна цена (100)
      // до фиксираните 104/99: risk=4, reward=1, гросс R:R=0.25.
      const riskPct = (r.mirrorVariant.sl - r.reverseExecutableRefPrice) / r.reverseExecutableRefPrice * 100;
      const rewardPct = (r.reverseExecutableRefPrice - r.mirrorVariant.tp) / r.reverseExecutableRefPrice * 100;
      expect(rewardPct / riskPct).toBeCloseTo(0.25, 10);
      expect(r.mirrorVariant.netRiskRewardRatio).toBeCloseTo(0.19050450750457848, 8);
    });

    it('SHORT/LONG симетрия на owner примера: ORIGINAL SHORT entry=100/SL=101/TP=96 -> REVERSE LONG mirror SL=96 (=ORIGINAL TP), TP=101 (=ORIGINAL SL)', () => {
      const episode = { id: 'ep-owner2', symbol: 'OWNER2USDT', earlyEntry: { id: 'ep-owner2:short:' + now, entryPrice: 100, sl: 101, tp: 96 } };
      const mexcLivePrice = mexcQuote({ bid: 99.8, ask: 100, price: 99.9, now });
      const r = buildReverseEarlyEntryExperimental({
        episode, direction: 'short', marketResult: { price: 99.9, targetDirection: 'short', targetPrice: 90 },
        candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 1, mexcLivePrice, now,
      });
      expect(r.reverseDirection).toBe('long');
      expect(r.reverseExecutableRefPrice).toBe(100); // ask, LONG изпълнимата страна
      expect(r.mirrorVariant.sl).toBe(96); // буквално ORIGINAL TP
      expect(r.mirrorVariant.tp).toBe(101); // буквално ORIGINAL SL
      expect(r.mirrorVariant.executable).toBe(true);
    });

    it('разменените нива НЕВАЛИДНИ спрямо текущата котировка (SL под/TP над входа за SHORT) -> честно неизпълним, НИКОГА изкуствено преместени', () => {
      // ORIGINAL LONG entry=100/SL=99/TP=104, но REVERSE SHORT изпълнимата
      // цена (bid) вече е МНОГО над 104 (пазарът изтичал далеч) - буквалните
      // разменени нива (SL=104, TP=99) вече НЕ са от правилната страна на
      // ТЕКУЩАТА обратна цена (SL трябва да е НАД bid за SHORT, тук е ПОД).
      const episode = { id: 'ep-invalid', symbol: 'INVUSDT', earlyEntry: { id: 'ep-invalid:long:' + now, entryPrice: 100, sl: 99, tp: 104 } };
      const mexcLivePrice = mexcQuote({ bid: 110, ask: 110.2, price: 110.1, now });
      const r = buildReverseEarlyEntryExperimental({
        episode, direction: 'long', marketResult: { price: 110.1, targetDirection: 'long', targetPrice: 120 },
        candidate: { mechanism: 'a' }, liveEval: {}, atr5m: 1, mexcLivePrice, now,
      });
      expect(r.reverseExecutableRefPrice).toBe(110);
      expect(r.mirrorVariant.executable).toBe(false);
      expect(r.mirrorVariant.reason).toBe('mirror_levels_invalid_at_current_price');
      expect(r.mirrorVariant.sl).toBeNull(); // НИКОГА изкуствено преместено/клампнато ниво
      expect(r.mirrorVariant.tp).toBeNull();
      expect(r.mirrorVariant.eligible).toBe(false);
      // structuralVariant Е НЕЗАВИСИМ от mirror - честната неизпълнимост на
      // mirror не трябва да го поврежда.
      expect(r.structuralVariant).toBeTruthy();
    });
  });
});

describe('(C) attachReverseEarlyEntryExperimental - изолация, dedup, флаг', () => {
  const now = 1_800_000_000_000;
  function freshEpisode() {
    return { id: 'ep1', symbol: 'ATTACHUSDT', earlyEntry: { id: 'ep1:long:' + now, entryPrice: 10000, sl: 9900, tp: 10300 } };
  }
  const marketResult = { price: 10000, targetDirection: 'long', targetPrice: 10500 };
  const candidate = { mechanism: 'a', gate: { atr5m: 100 } };
  const liveResult = { mexcLivePrice: mexcQuote({ bid: 9990, ask: 10010, price: 10000, now }) };

  it('флаг изключен (по подразбиране) -> НИКАКВО поле не се добавя, episode.earlyEntry БИТ-ЗА-БИТ непроменен', () => {
    const episode = freshEpisode();
    const before = JSON.stringify(episode.earlyEntry);
    attachReverseEarlyEntryExperimental({}, episode, 'long', marketResult, candidate, liveResult, now, 'a');
    expect(episode.earlyEntry.reverseExperimental).toBeUndefined();
    expect(JSON.stringify(episode.earlyEntry)).toBe(before);
  });

  it('флаг включен -> episode.earlyEntry.reverseExperimental се построява веднъж', () => {
    const episode = freshEpisode();
    attachReverseEarlyEntryExperimental({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' }, episode, 'long', marketResult, candidate, liveResult, now, 'a');
    expect(episode.earlyEntry.reverseExperimental).toBeTruthy();
    expect(episode.earlyEntry.reverseExperimental.reverseDirection).toBe('short');
  });

  it('dedup - втори опит НЕ презаписва вече построения reverseExperimental', () => {
    const episode = freshEpisode();
    attachReverseEarlyEntryExperimental({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' }, episode, 'long', marketResult, candidate, liveResult, now, 'a');
    const built = episode.earlyEntry.reverseExperimental;
    attachReverseEarlyEntryExperimental({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' }, episode, 'long', marketResult, candidate, liveResult, now + 999, 'a');
    expect(episode.earlyEntry.reverseExperimental).toBe(built); // СЪЩИЯТ обект, не презаписан
  });

  // ПОПРАВКА 3в (27.12.2026, независим преглед на 53dbd8d) - съвсем
  // липсваща mexcLivePrice (не само остаряла) вече СЪЗДАВА честен
  // неизпълним reverseExperimental запис (СЪЩИЯТ "без котировка" клон като
  // reverseExecutableRefPrice==null), НЕ пропуска записа изцяло - "2a се
  // записва за ВСЕКИ оригинален сигнал, дори неизпълним, само за честна
  // сравнителна статистика" (собственик). Нулев нов fetch - без throw.
  it('липсваща mexcLivePrice (liveResult без преизползваемата котировка) -> ВСЕ ПАК създава честен неизпълним reverseExperimental запис, нулев нов fetch, без throw', () => {
    const episode = freshEpisode();
    expect(() => attachReverseEarlyEntryExperimental({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' }, episode, 'long', marketResult, candidate, { mexcLivePrice: null }, now, 'a')).not.toThrow();
    expect(episode.earlyEntry.reverseExperimental).toBeTruthy();
    expect(episode.earlyEntry.reverseExperimental.reverseExecutableRefPrice).toBeNull();
    expect(episode.earlyEntry.reverseExperimental.mirrorVariant.executable).toBe(false);
    expect(episode.earlyEntry.reverseExperimental.structuralVariant.executable).toBe(false);
    expect(episode.earlyEntry.reverseExperimental.mirrorVariant.reason).toBe('mexc_quote_unavailable_or_stale');
    expect(episode.earlyEntry.reverseExperimental.structuralVariant.reason).toBe('mexc_quote_unavailable_or_stale');
  });

  it('ИЗОЛАЦИЯ - грешка вътре в построяването НИКОГА не чупи/променя ORIGINAL earlyEntry (try/catch)', () => {
    const episode = freshEpisode();
    const before = JSON.stringify(episode.earlyEntry);
    // candidate без .gate -> candidate.gate?.atr5m безопасно null; форсираме throw чрез невалиден marketResult (null) вместо обект
    expect(() => attachReverseEarlyEntryExperimental({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' }, episode, 'long', null, candidate, liveResult, now, 'a')).not.toThrow();
    expect(JSON.stringify(episode.earlyEntry)).toBe(before);
    expect(episode.earlyEntry.reverseExperimental).toBeUndefined();
  });
});

describe('(D) buildReverseEarlyEntryNotificationText - САМО structural (2b), таг "REVERSE EXPERIMENTAL", mirror никога не се изпраща', () => {
  const now = 1_800_000_000_000;
  it('липсва reverseExperimental -> null', () => {
    expect(buildReverseEarlyEntryNotificationText({ symbol: 'X', earlyEntry: {} })).toBeNull();
  });
  it('structuralVariant.executable:false -> null (нищо за изпращане)', () => {
    const episode = { symbol: 'NOEXECUSDT', earlyEntry: { reverseExperimental: { structuralVariant: { executable: false } } } };
    expect(buildReverseEarlyEntryNotificationText(episode)).toBeNull();
  });
  it('structuralVariant executable+eligible -> пълен текст с тага, посоките, ENTRY/SL/TP/MAX CHASE, R:R, общия ID', () => {
    const episode = {
      symbol: 'REVTXTUSDT',
      earlyEntry: {
        reverseExperimental: {
          originalOpportunityId: 'orig-id-123', originalDirection: 'long', reverseDirection: 'short', mechanism: 'a',
          reverseExecutableRefPrice: 9990, maxChase: 9940, at: now,
          structuralVariant: { executable: true, sl: 10090, tp: 9690, netRiskRewardRatio: 2.5, eligible: true, structuralTargetAvailable: true },
        },
      },
    };
    const text = buildReverseEarlyEntryNotificationText(episode);
    expect(text).toContain('REVERSE EXPERIMENTAL');
    expect(text).toContain('SHORT');
    expect(text).toContain('LONG');
    expect(text).toContain('9,990.00');
    expect(text).toContain('10,090.00');
    expect(text).toContain('9,690.00');
    expect(text).toContain('9,940.00');
    expect(text).toContain('2.50');
    expect(text).toContain('orig-id-123');
    expect(text).toContain('Виртуален');
  });
});

describe('(E) attemptReverseEarlyEntryDelivery - Фаза 1 САМО Telegram, идемпотентно, честен expiry', () => {
  const now = 1_800_000_000_000;
  const NOTIFY_ENV = { TELEGRAM_BOT_TOKEN: 'tg-token', TELEGRAM_CHAT_ID: 'tg-chat' };
  // episode.earlyEntry.at/minutesSinceImpulseStart нужни за
  // isEarlyEntryImpulseWindowExpired (поправка 3а по-долу - REVERSE
  // delivery вече гейтва на ОРИГИНАЛНИЯ импулсен прозорец, не на отделен
  // 60-мин delivery таван) - импулсът е започнал ТОЧНО при оригиналния
  // сигнал (minutesSinceImpulseStart:0), 20-мин прозорецът тръгва от `at`.
  // mexcLivePriceSnapshot (27.12.2026, втори независим преглед на f51afa1) -
  // замразена котировка, нужна за НОВАТА calcMexcExecutionConfirmed(..., realNow)
  // проверка на самата доставка; candleAt=now, За тестовете, които НЕ мокват
  // Date.now(), реалният wall-clock по време на теста е винаги ПРЕДИ тая
  // далечна фиктивна `now` (2027-ма константа) - разликата е отрицателна,
  // честно "не остарял", без да пипа изрично реално изминалото време.
  function buildEligibleEpisode() {
    return {
      symbol: 'RDELUSDT',
      earlyEntry: {
        at: now, minutesSinceImpulseStart: 0,
        reverseExperimental: {
          originalOpportunityId: 'orig1', originalDirection: 'long', reverseDirection: 'short', mechanism: 'a',
          reverseExecutableRefPrice: 9990, maxChase: 9940, at: now, sentLive: false, delivery: null,
          mexcLivePriceSnapshot: mexcQuote({ bid: 9985, ask: 9995, price: 9990, now }),
          structuralVariant: { executable: true, sl: 10090, tp: 9690, netRiskRewardRatio: 2.0, eligible: true, structuralTargetAvailable: true },
        },
      },
    };
  }
  it('изпраща Telegram, НИКОГА WhatsApp (нулев textmebot fetch)', async () => {
    let tgCalls = 0, waCalls = 0;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('telegram.org')) tgCalls++;
      if (s.includes('textmebot')) waCalls++;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const episode = buildEligibleEpisode();
    const sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, now + 1000);
    expect(sent).toBe(true);
    expect(tgCalls).toBe(1);
    expect(waCalls).toBe(0);
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.reverseExperimental.sentLive).toBe(true);
  });
  it('идемпотентно - втори опит след вече sentLive:true -> no-op, нулев допълнителен fetch', async () => {
    let fetchCount = 0;
    globalThis.fetch = async () => { fetchCount++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const episode = buildEligibleEpisode();
    episode.earlyEntry.reverseExperimental.sentLive = true;
    episode.earlyEntry.reverseExperimental.delivery = { telegram: { status: 'sent', attempts: 1, lastAttemptAt: now, lastError: null, sentAt: now } };
    const sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, now + 1000);
    expect(sent).toBe(false);
    expect(fetchCount).toBe(0);
  });
  // ПОПРАВКА 3а (27.12.2026, независим преглед на 53dbd8d) - СТАРАТА
  // проверка сравняваше (now - r.at) срещу EARLY_ENTRY_DELIVERY_EXPIRE_MS
  // (60 мин), а коментарът твърдеше "СЪЩАТА 20-мин импулсна валидност като
  // ORIGINAL" - реален бъг: REVERSE нямa собствен импулс, трябва да спре да
  // се изпраща ТОЧНО когато изтече ОРИГИНАЛНИЯТ 20-мин импулсен прозорец
  // (QUEUE_TIMELY_ENTRY_WINDOW_MIN), НЕ 60 мин по-късно.
  // ПОПРАВКА (27.12.2026, втори независим преглед на f51afa1) - прозорецът
  // вече гейтва на РЕАЛНИЯ Date.now() (realNow), не на инжектирания тиков
  // `now` параметър (виж коментара в attemptReverseEarlyEntryDelivery) -
  // тестовете по-долу затова мокват Date.now(), НЕ подадения `now`, за да
  // симулират изминалото РЕАЛНО време. candleAt на замразената котировка е
  // освежен до СЪЩИЯ симулиран момент, за да изолираме теста САМО върху
  // impulse-window проверката (quote staleness-ът е отделна, собствена
  // проверка - виж (К) по-долу).
  it('T+25мин РЕАЛНО изминало време от началото на оригиналния импулс (ОТВЪД 20-мин QUEUE_TIMELY_ENTRY_WINDOW_MIN, но ВСЕ ОЩЕ под старите 60-мин EARLY_ENTRY_DELIVERY_EXPIRE_MS) -> честно "expired", никога закъсняло известие', async () => {
    let fetchCount = 0;
    globalThis.fetch = async () => { fetchCount++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const episode = buildEligibleEpisode();
    const realDateNow = Date.now;
    const simulatedRealNow = now + 25 * 60000;
    Date.now = () => simulatedRealNow;
    episode.earlyEntry.reverseExperimental.mexcLivePriceSnapshot.candleAt = simulatedRealNow;
    let sent;
    try {
      sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, now + 1000);
    } finally { Date.now = realDateNow; }
    expect(sent).toBe(false);
    expect(fetchCount).toBe(0);
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.status).toBe('expired');
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.lastError).toBe('reverse_signal_window_expired');
    // честна проверка, че старата (поправена) 60-мин граница НЕ е причината -
    // 25 мин < EARLY_ENTRY_DELIVERY_EXPIRE_MS (60 мин), значи само новата
    // impulse-window проверка може да е произвела 'expired' тук.
    expect(25 * 60000).toBeLessThan(EARLY_ENTRY_DELIVERY_EXPIRE_MS);
  });
  it('T+10мин РЕАЛНО изминало време от началото на оригиналния импулс (В РАМКИТЕ на 20-мин прозореца, свежа котировка) -> изпраща нормално', async () => {
    let tgCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('telegram.org')) tgCalls++;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const episode = buildEligibleEpisode();
    const realDateNow = Date.now;
    const simulatedRealNow = now + 10 * 60000;
    Date.now = () => simulatedRealNow;
    episode.earlyEntry.reverseExperimental.mexcLivePriceSnapshot.candleAt = simulatedRealNow;
    let sent;
    try {
      sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, now + 1000);
    } finally { Date.now = realDateNow; }
    expect(sent).toBe(true);
    expect(tgCalls).toBe(1);
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.status).toBe('sent');
  });
  // ПОПРАВКА 3б - sentAt трябва да е РЕАЛНИЯТ Date.now() момент СЛЕД като
  // sendTelegram реално приключи, НЕ логическия `now`, подаден на тика.
  it('sentAt отразява РЕАЛНОТО време след sendTelegram await-а, не инжектирания логически `now`', async () => {
    const realDateNow = Date.now;
    const fakeCompletionTime = now + 123456; // симулиран реален "сега" В МОМЕНТА, в който await-ът приключва
    globalThis.fetch = async () => {
      Date.now = () => fakeCompletionTime; // симулира изминало реално време ПО ВРЕМЕ на мрежовия await
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const episode = buildEligibleEpisode();
    try {
      const sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, now + 1000); // логическия тиков `now`
      expect(sent).toBe(true);
    } finally {
      Date.now = realDateNow;
    }
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.sentAt).toBe(fakeCompletionTime);
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.sentAt).not.toBe(now + 1000);
  });
  it('structuralVariant не е eligible (под нетния R:R праг) -> нищо не се изпраща', async () => {
    let fetchCount = 0;
    globalThis.fetch = async () => { fetchCount++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const episode = buildEligibleEpisode();
    episode.earlyEntry.reverseExperimental.structuralVariant.eligible = false;
    const sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, now + 1000);
    expect(sent).toBe(false);
    expect(fetchCount).toBe(0);
  });
});

// ПОПРАВКА (27.12.2026, втори независим преглед на f51afa1, собственик) -
// ORIGINAL известието ВИНАГИ се await-ва ПЪРВО (установен ред) - sendTelegram
// е реален мрежов await, който може честно да отнеме секунди-до-минути в
// продукция. Тиковият `now` (инжектиран, еднакъв за целия batch) НЕ напредва
// с тая реално изминала пауза - собственикът възпроизведе точния случай:
// импулс, 19 мин стар СПРЯМО тиковия `now`, но между ORIGINAL-ния await и
// момента, в който attemptReverseEarlyEntryDelivery РЕАЛНО оценява прага,
// минават 2 РЕАЛНИ минути - импулсът е РЕАЛНО вече 21 мин стар (отвъд
// 20-мин QUEUE_TIMELY_ENTRY_WINDOW_MIN), а старата (вече поправена) логика
// пращаше REVERSE въпреки това, защото гледаше само логическия `now`.
describe('(K) attemptReverseEarlyEntryDelivery - РЕАЛЕН часовник на самата доставка (owner repro: 19мин логически, 21мин реално), И честна quote staleness проверка на замразената котировка', () => {
  const T0 = 1_800_000_000_000; // началото на ORIGINAL импулса (episode.earlyEntry.at, minutesSinceImpulseStart:0)
  const NOTIFY_ENV = { TELEGRAM_BOT_TOKEN: 'tg-token', TELEGRAM_CHAT_ID: 'tg-chat' };
  function buildEpisode(candleAt) {
    return {
      symbol: 'OWNERREPROUSDT',
      earlyEntry: {
        at: T0, minutesSinceImpulseStart: 0,
        reverseExperimental: {
          originalOpportunityId: 'orig-repro', originalDirection: 'long', reverseDirection: 'short', mechanism: 'a',
          reverseExecutableRefPrice: 9990, maxChase: 9940, at: T0, sentLive: false, delivery: null,
          mexcLivePriceSnapshot: mexcQuote({ bid: 9985, ask: 9995, price: 9990, now: candleAt }),
          structuralVariant: { executable: true, sl: 10090, tp: 9690, netRiskRewardRatio: 2.0, eligible: true, structuralTargetAvailable: true },
        },
      },
    };
  }
  it('(а) owner repro - 19мин стар при тиковия `now`, НО 2 РЕАЛНИ минути изминават до самата проверка (21мин реално) -> REVERSE НЕ се изпраща, честна "reverse_signal_window_expired", не тихо изпратен', async () => {
    let tgCalls = 0;
    globalThis.fetch = async (url) => { if (String(url).includes('telegram.org')) tgCalls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const tickNow = T0 + 19 * 60000; // логическият тиков `now` - ВСЕ ОЩЕ в рамките на 20-мин прозореца
    const realDeliveryMoment = T0 + 21 * 60000; // РЕАЛНОТО изминало време до самата проверка (ORIGINAL await-ът отне 2 реални минути повече)
    const episode = buildEpisode(realDeliveryMoment); // котировката е свежа СПРЯМО реалния момент - изолираме теста САМО върху impulse-window-а
    const realDateNow = Date.now;
    Date.now = () => realDeliveryMoment;
    let sent;
    try {
      sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, tickNow);
    } finally { Date.now = realDateNow; }
    expect(sent).toBe(false);
    expect(tgCalls).toBe(0); // никога изпратен - честно пропуснат, не тихо late
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.status).toBe('expired');
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.lastError).toBe('reverse_signal_window_expired');
  });
  it('(б) РЕГРЕСИЯ - реалното изминало време остава В РАМКИТЕ на 20-мин прозореца -> изпраща нормално, никакъв фалшив expire', async () => {
    let tgCalls = 0;
    globalThis.fetch = async (url) => { if (String(url).includes('telegram.org')) tgCalls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const tickNow = T0 + 2 * 60000;
    const realDeliveryMoment = T0 + 12 * 60000; // 12 реални минути - все още под 20-мин прага
    const episode = buildEpisode(realDeliveryMoment);
    const realDateNow = Date.now;
    Date.now = () => realDeliveryMoment;
    let sent;
    try {
      sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, tickNow);
    } finally { Date.now = realDateNow; }
    expect(sent).toBe(true);
    expect(tgCalls).toBe(1);
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.status).toBe('sent');
  });
  it('(в) ЗАМРАЗЕНАТА MEXC котировка е остаряла СПРЯМО реалния часовник на доставката (>60с MR_MEXC_QUOTE_MAX_AGE_MS), ВЪПРЕКИ че импулсният прозорец ОЩЕ не е изтекъл -> честно "reverse_quote_stale_at_delivery", нулев нов MEXC fetch', async () => {
    let fetchCount = 0;
    globalThis.fetch = async () => { fetchCount++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const tickNow = T0 + 1000;
    const realDeliveryMoment = T0 + 5000; // само 5 реални секунди - импулсният прозорец очевидно не е изтекъл
    const staleCandleAt = T0 - 70000; // котировката е била "жива" 70с ПРЕДИ `at` - вече >60с стара спрямо realDeliveryMoment (75с разлика)
    const episode = buildEpisode(staleCandleAt);
    const realDateNow = Date.now;
    Date.now = () => realDeliveryMoment;
    let sent;
    try {
      sent = await attemptReverseEarlyEntryDelivery(NOTIFY_ENV, episode, tickNow);
    } finally { Date.now = realDateNow; }
    expect(sent).toBe(false);
    expect(fetchCount).toBe(0); // нулев нов fetch - честно отказва, без да пробва да опресни котировката
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.status).toBe('expired');
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.lastError).toBe('reverse_quote_stale_at_delivery');
    // честна проверка, че самият импулсен прозорец НЕ е причината тук (различен reason от (а)/(б) по-горе)
    expect(episode.earlyEntry.reverseExperimental.delivery.telegram.lastError).not.toBe('reverse_signal_window_expired');
  });
});

describe('(F) mexcLivePrice threading - нулев допълнителен MEXC fetch (вече изтеглена котировка се преизползва за REVERSE)', () => {
  it('evaluateEarlyEntryLiveEval излага mexcLivePrice в eligible:true резултата (за caller-а да преизползва без нов fetch)', async () => {
    const base = 1_800_000_000_000, span = 300000;
    const marketResult = { price: 100.2, atr1h: 2, support: 98, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [] };
    let fetchCount = 0;
    globalThis.fetch = async (url) => {
      fetchCount++;
      return new Response(JSON.stringify({ success: true, data: { lastPrice: '100.2', bid1: '100.1', ask1: '100.3', fundingRate: '0.0001', amount24: '500000', timestamp: base } }), { status: 200 });
    };
    const impulse = { direction: 'long', impulseStartAt: base, lastPrice: 100.2, startPrice: 99 };
    const r = await evaluateEarlyEntryLiveEval({ symbol: 'THREADUSDT' }, marketResult, base + 60000, 'long', true, impulse, 0.4);
    expect(fetchCount).toBe(1); // ЕДНА MEXC заявка общо
    if (r.eligible) {
      expect(r.mexcLivePrice).toBeTruthy();
      expect(r.mexcLivePrice.bid).toBeCloseTo(100.1, 5);
      expect(r.mexcLivePrice.ask).toBeCloseTo(100.3, 5);
    }
  });
});

describe('(G) buildQueueFastLookMarketResult - vpHvn/vpLvn износ (огледално на checkMarketSignals, нулева нова логика)', () => {
  it('връщаният обект носи vpHvn/vpLvn масиви (дори празни), не undefined', () => {
    const base = 1_800_000_000_000, span = 300000;
    const c5 = []; for (let i = 0; i < 60; i++) c5.push(candle(base + i * span, 100, 100.5, 99.5, 100, 1000 + (i % 5) * 50));
    const c15 = []; for (let i = 0; i < 60; i++) c15.push(candle(base + i * span * 3, 100, 100.8, 99.2, 100, 1200));
    const result = buildQueueFastLookMarketResult(c5, c15);
    expect(result).toHaveProperty('vpHvn');
    expect(result).toHaveProperty('vpLvn');
    expect(Array.isArray(result.vpHvn)).toBe(true);
    expect(Array.isArray(result.vpLvn)).toBe(true);
  });
  it('изходния код действително излага vpHvn/vpLvn в buildQueueFastLookMarketResult (структурна проверка - предпазва от бъдещ регрес на находката)', () => {
    const fnStart = workerSrc.indexOf('function buildQueueFastLookMarketResult');
    const fnBody = workerSrc.slice(fnStart, fnStart + 4000);
    expect(fnBody).toMatch(/vpHvn:\s*vpNodes\.hvn/);
    expect(fnBody).toMatch(/vpLvn:\s*vpNodes\.lvn/);
  });
});

describe('(H) resolveFirstTouchOutcomeGeneric / resolveReverseEarlyEntryOutcome - НЕЗАВИСИМО FirstTouch за mirror/structural', () => {
  const EARLY_ENTRY_OUTCOME_HORIZON_MS = 360 * 60000;
  it('structural TP достигнат, mirror все още нищо докоснато -> НЕЗАВИСИМИ резултати, dedup (резолвиран веднъж не се презаписва)', () => {
    const entryAt = 1_800_000_000_000, span = 300000;
    // SHORT reverse: structural TP=9690 (под входа), mirror TP=9690... да ги различим - structural TP=9690, mirror TP=9000 (по-далеч, недостигнат)
    const c5 = [];
    for (let i = 0; i < 5; i++) c5.push(candle(entryAt + i * span, 10000, 10010, 9995, 10000, 1000));
    c5.push(candle(entryAt + 5 * span, 10000, 10005, 9680, 9685, 1500)); // докосва 9690 (structural TP), НЕ докосва 9000 (mirror TP)
    const episode = {
      earlyEntry: { reverseExperimental: {
        reverseDirection: 'short', at: entryAt,
        mirrorVariant: { sl: 10200, tp: 9000 },
        structuralVariant: { sl: 10090, tp: 9690 },
        outcome: { mirror: null, structural: null },
      } },
    };
    const changed = resolveReverseEarlyEntryOutcome(episode, { c5Closed: c5 }, entryAt + 6 * span);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.reverseExperimental.outcome.structural.status).toBe('tp_reached');
    expect(episode.earlyEntry.reverseExperimental.outcome.mirror).toBeNull(); // все още active (нищо докоснато) -> остава null (честно "пробвай пак"), не резолвирано предварително

    // dedup - повторен опит НЕ презаписва вече резолвирания structural
    const structuralBefore = episode.earlyEntry.reverseExperimental.outcome.structural;
    resolveReverseEarlyEntryOutcome(episode, { c5Closed: c5 }, entryAt + 6 * span);
    expect(episode.earlyEntry.reverseExperimental.outcome.structural).toBe(structuralBefore);
  });

  it('REVERSE outcome е НЕЗАВИСИМ от ORIGINAL-ния episode.earlyEntryOutcome - работи дори след ORIGINAL вече resolved/expired', () => {
    const entryAt = 1_800_000_000_000, span = 300000;
    const c5 = [];
    for (let i = 0; i < 5; i++) c5.push(candle(entryAt + i * span, 10000, 10010, 9995, 10000, 1000));
    c5.push(candle(entryAt + 5 * span, 10000, 10005, 9680, 9685, 1500));
    const episode = {
      earlyEntryOutcome: { resolved: true, status: 'horizon_expired_no_touch', reliable: true, reason: null, firstHitAt: null, resolvedAt: entryAt }, // ORIGINAL вече терминално resolved
      earlyEntry: { reverseExperimental: {
        reverseDirection: 'short', at: entryAt,
        mirrorVariant: { sl: 10200, tp: 9000 },
        structuralVariant: { sl: 10090, tp: 9690 },
        outcome: { mirror: null, structural: null },
      } },
    };
    const changed = resolveReverseEarlyEntryOutcome(episode, { c5Closed: c5 }, entryAt + 6 * span);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.reverseExperimental.outcome.structural.status).toBe('tp_reached');
    expect(episode.earlyEntryOutcome.status).toBe('horizon_expired_no_touch'); // ORIGINAL непипнат
  });

  it('невалиден SL/TP вариант (null) -> честно пропуска тоя вариант, без throw', () => {
    const entryAt = 1_800_000_000_000;
    const episode = { earlyEntry: { reverseExperimental: {
      reverseDirection: 'short', at: entryAt,
      mirrorVariant: { sl: null, tp: null },
      structuralVariant: { sl: null, tp: null },
      outcome: { mirror: null, structural: null },
    } } };
    expect(() => resolveReverseEarlyEntryOutcome(episode, { c5Closed: [] }, entryAt)).not.toThrow();
    expect(resolveReverseEarlyEntryOutcome(episode, { c5Closed: [] }, entryAt)).toBe(false);
  });
});

describe('(I) hasPendingReverseOutcome + двуфазов ORPHAN SWEEP приоритет (ORIGINAL пълни бюджета първо, REVERSE само остатъка)', () => {
  it('hasPendingReverseOutcome - true само когато има изпълним, все още нерезолвиран вариант', () => {
    expect(hasPendingReverseOutcome(null)).toBe(false);
    expect(hasPendingReverseOutcome({ earlyEntry: {} })).toBe(false);
    expect(hasPendingReverseOutcome({ earlyEntry: { reverseExperimental: { mirrorVariant: { sl: 1, tp: 2 }, structuralVariant: { sl: null, tp: null }, outcome: { mirror: null, structural: null } } } })).toBe(true);
    expect(hasPendingReverseOutcome({ earlyEntry: { reverseExperimental: { mirrorVariant: { sl: 1, tp: 2 }, structuralVariant: { sl: null, tp: null }, outcome: { mirror: { resolved: true }, structural: null } } } })).toBe(false);
  });

  it('planEarlyEntryOutcomeQueueDiscovery - reverseEnabled=false (по подразбиране) -> БИТ-ЗА-БИТ старото поведение, никога reverseOnly:true', () => {
    const now = 1_800_000_000_000;
    const episodes = [
      { id: 'a', symbol: 'AUSDT', earlyEntry: { at: now }, earlyEntryOutcome: null },
      { id: 'b', symbol: 'BUSDT', earlyEntry: { at: now, reverseExperimental: { mirrorVariant: { sl: 1, tp: 2 }, structuralVariant: { sl: null, tp: null }, outcome: { mirror: null, structural: null } } }, earlyEntryOutcome: { resolved: true } },
    ];
    const discovered = planEarlyEntryOutcomeQueueDiscovery(episodes, new Set(), new Set());
    expect(discovered.map(d => d.id)).toEqual(['a']); // 'b' вече resolved ORIGINAL, reverseEnabled=false -> не се добавя
    expect(discovered[0].reverseOnly).toBe(false);
  });

  it('planEarlyEntryOutcomeQueueDiscovery - reverseEnabled=true -> добавя И episode-и с resolved ORIGINAL, но pending REVERSE (reverseOnly:true)', () => {
    const now = 1_800_000_000_000;
    const episodes = [
      { id: 'a', symbol: 'AUSDT', earlyEntry: { at: now }, earlyEntryOutcome: null },
      { id: 'b', symbol: 'BUSDT', earlyEntry: { at: now, reverseExperimental: { mirrorVariant: { sl: 1, tp: 2 }, structuralVariant: { sl: null, tp: null }, outcome: { mirror: null, structural: null } } }, earlyEntryOutcome: { resolved: true } },
      { id: 'c', symbol: 'CUSDT', earlyEntry: { at: now }, earlyEntryOutcome: { resolved: true } }, // нито ORIGINAL, нито REVERSE pending - изобщо не се добавя
    ];
    const discovered = planEarlyEntryOutcomeQueueDiscovery(episodes, new Set(), new Set(), true);
    expect(discovered.map(d => d.id).sort()).toEqual(['a', 'b']);
    expect(discovered.find(d => d.id === 'a').reverseOnly).toBe(false);
    expect(discovered.find(d => d.id === 'b').reverseOnly).toBe(true);
  });

  it('planEarlyEntryOutcomeQueueProcessing - ДВУФАЗОВ приоритет: originalPending ВИНАГИ запълва бюджета първи, reverseOnly САМО остатъка', () => {
    const items = [
      { id: 'r1', attempts: 0, enqueuedAt: 1, reverseOnly: true },
      { id: 'r2', attempts: 0, enqueuedAt: 2, reverseOnly: true },
      { id: 'o1', attempts: 5, enqueuedAt: 100, reverseOnly: false }, // по-малко "честен ред" (повече опити, по-нов) от reverseOnly, но ВСЕ ПАК original приоритет печели
      { id: 'o2', attempts: 0, enqueuedAt: 3, reverseOnly: false },
    ];
    const processed = planEarlyEntryOutcomeQueueProcessing(items, 3);
    expect(processed.map(p => p.id)).toEqual(['o2', 'o1', 'r1']); // и двата original (fairness ред o2 преди o1) ПРЕДИ който и да е reverseOnly
  });

  it('planEarlyEntryOutcomeQueueProcessing - само reverseOnly items (ORIGINAL всички вече resolved) -> нормална fairness подредба вътре в групата', () => {
    const items = [
      { id: 'r1', attempts: 2, enqueuedAt: 1, reverseOnly: true },
      { id: 'r2', attempts: 0, enqueuedAt: 5, reverseOnly: true },
    ];
    const processed = planEarlyEntryOutcomeQueueProcessing(items, 5);
    expect(processed.map(p => p.id)).toEqual(['r2', 'r1']); // по-малко опити печели
  });
});

describe('(J) Пълно wiring през attemptEarlyEntryLivePromotion - нулев допълнителен MEXC fetch, Telegram ред (ORIGINAL преди REVERSE), ORIGINAL непроменен при изключен флаг', () => {
  function buildMaxChaseEligibleFixture() {
    const base = 1_800_000_000_000, span = 300000;
    const c5 = [];
    for (let i = 0; i < 76; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
    c5.push(candle(base + 76 * span, 100, 100.05, 99.8, 99.95, 1000));
    c5.push(candle(base + 77 * span, 99.95, 100.05, 99.9, 100.0, 1050));
    c5.push(candle(base + 78 * span, 100.0, 100.1, 99.95, 100.05, 1100));
    c5.push(candle(base + 79 * span, 100.05, 100.2, 100.0, 100.2, 1500));
    const now = base + 79 * span + 60000;
    const marketResult = { price: 100.2, atr1h: 2, support: 98, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5 };
    return { now, marketResult };
  }
  function mexcFetchRouter(price, now) {
    return async (url) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) {
        return new Response(JSON.stringify({ success: true, data: { lastPrice: String(price), bid1: String(price - 0.1), ask1: String(price + 0.1), fundingRate: '0.0001', amount24: '500000', timestamp: now } }), { status: 200 });
      }
      if (s.includes('api.telegram.org')) return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
  }
  const NOTIFY_ENV_OFF = { TELEGRAM_BOT_TOKEN: 'tg-token', TELEGRAM_CHAT_ID: 'tg-chat', CALLMEBOT_PHONE: '+123', TEXTMEBOT_APIKEY: 'wa-key' };
  const NOTIFY_ENV_ON = { ...NOTIFY_ENV_OFF, EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' };

  it('флаг изключен -> episode.earlyEntry НЕ съдържа reverseExperimental, MEXC fetch бройката е базовата', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    let mexcCalls = 0;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('/contract/ticker')) mexcCalls++;
      return mexcFetchRouter(100.2, now)(url, opts);
    };
    const episode = { id: 'evt-off', symbol: 'OFFUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    episode.earlyEntryShadow.b.long.signal = null;
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV_OFF, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.reverseExperimental).toBeUndefined();
    expect(mexcCalls).toBe(1); // ОРИГИНАЛНАТА единична MEXC заявка, нищо допълнително
  });

  it('флаг включен -> СЪЩИЯТ брой MEXC заявки (1), episode.earlyEntry.reverseExperimental построен, Telegram изпратен и за ORIGINAL и за REVERSE', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    let mexcCalls = 0; const tgBodies = [];
    globalThis.fetch = async (url, opts) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) { mexcCalls++; return mexcFetchRouter(100.2, now)(url, opts); }
      if (s.includes('telegram.org')) { tgBodies.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const episode = { id: 'evt-on', symbol: 'ONUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    episode.earlyEntryShadow.b.long.signal = null;
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV_ON, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(mexcCalls).toBe(1); // нулев допълнителен MEXC fetch за REVERSE
    expect(episode.earlyEntry.direction).toBe('long'); // ORIGINAL непроменен
    expect(episode.earlyEntry.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
    expect(episode.earlyEntry.reverseExperimental).toBeTruthy();
    expect(episode.earlyEntry.reverseExperimental.reverseDirection).toBe('short');
    // Telegram РЕД - ORIGINAL съобщението (без "REVERSE") изпратено ПРЕДИ REVERSE-ото (ако изобщо eligible за изпращане)
    expect(tgBodies.length).toBeGreaterThanOrEqual(1);
    expect(tgBodies[0].text).not.toContain('REVERSE EXPERIMENTAL');
    if (tgBodies.length > 1) expect(tgBodies[1].text).toContain('REVERSE EXPERIMENTAL');
  }, 20000);
});
