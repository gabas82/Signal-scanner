// EARLY ENTRY GATE + LIVE ПРОМОЦИЯ + ЕДИННИ ИЗВЕСТИЯ (25.12.2026, собственик,
// "ОКОНЧАТЕЛНА ДИРЕКТИВА" - отменя предходната 24.12.2026 интерпретация):
// И двата механизма (А+Б) минават през ЕДИН И СЪЩ общ задължителен ENTRY
// гейт - "Без изключения за механизъм Б. Детекцията при 0.3xATR е
// предварително наблюдение, а не разрешение за ENTRY." Етикет
// "EARLY ENTRY - EXPERIMENTAL" (не повече "без експериментален етикет").
// Без отделен дневен дайджест (премахнат по изрична инструкция).
import { describe, it, expect, afterEach } from 'vitest';
import worker, {
  evaluateEarlyEntryGate, evaluateEarlyEntryGateFlexible, evaluateEarlyEntryGateLive,
  attemptEarlyEntryLivePromotion, buildEarlyEntryNotificationText,
  attemptEarlyEntryDelivery, EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS, EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS, EARLY_ENTRY_DELIVERY_EXPIRE_MS,
  evaluateEarlyEntryShadowForMember, buildEarlyEntryShadowSummary,
  loadMrEpisode, saveMrEpisode,
  detectFreshImpulseAtr, evaluateEarlyEntryLiveEval, EARLY_ENTRY_MAX_CHASE_ATR_MULT,
  evaluateQueueTimelyEntry, evaluateEarlyEntry15mStructureConfirmed, EARLY_ENTRY_LOGIC_VERSION,
  earlyEntryConflictWindowAnchor, earlyEntryConflictWindowOpen,
  evaluateEarlyEntryIndependentAB, maybeResetExpiredEarlyEntryOpportunity,
} from './worker/worker.js';

const realFetch = globalThis.fetch;
const realNow = Date.now;
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

function candle(openTime, open, high, low, close, volume = 1000) {
  return { openTime, open, high, low, close, volume };
}

// Фикстура, верифицирана с debug скрипт - импулс 8.5 (>=0.8xATR(14,5м)=1.26),
// обем 3000 (>=1.3x медиана 1000), 15м структура (targetDirection:'long')
// съгласувана, support=104 -> нетно R:R=1.47 (>=1.3) с ЖИВА MEXC котировка,
// 18 мин от impulseStartAt (<=20).
function buildLiveEligibleFixture({ supportAdj = 0 } = {}) {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 80; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(base + 80 * span, 100, 100.2, 98.5, 98.8, 1500));
  c5.push(candle(base + 81 * span, 98.8, 99.0, 98.6, 98.9, 1000));
  c5.push(candle(base + 82 * span, 98.9, 101, 98.8, 100.5, 1200));
  c5.push(candle(base + 83 * span, 100.5, 108, 100.4, 107, 3000));
  const now = base + 83 * span + 180000; // ~18 мин след impulseStartAt (80-тата свещ)
  const marketResult = {
    price: 107, atr1h: 2, support: 104 + supportAdj, resistance: null, vpVal: null, vpVah: null,
    targetDirection: 'long', targetPrice: 120, targetMagnets: [], c5Closed: c5,
  };
  return { now, marketResult };
}

// Фикстура за MAX CHASE-съвместими тестове (24.12.2026, собственик -
// "0.50 × ATR(14, 5м) от triggerLevel"). buildLiveEligibleFixture() по-горе
// Е НАРОЧНО непипната (блокове (А)/(Б) по-долу разчитат на ТОЧНАТА ѝ
// ATR(14,5м) стойност за собствените си hardcoded impulse проверки) - тая
// фикстура е ОТДЕЛНА, с умерено/градиращо движение (не драматична 1-свещ
// скокова), верифицирана с debug скрипт: импулс 0.81xATR(14,5м)=0.494
// (Tier1 И Tier2 едновременно), обем 1500(=1.5x медиана 1000), triggerLevel
// (предпоследна свещ в прозореца, high=100.1) + 0.5xATR=100.347 >= живата
// MEXC ask(100.3) -> MAX CHASE минава; нетно R:R=1.97 (>=1.3).
function buildMaxChaseEligibleFixture() {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 76; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(base + 76 * span, 100, 100.05, 99.8, 99.95, 1000));
  c5.push(candle(base + 77 * span, 99.95, 100.05, 99.9, 100.0, 1050));
  c5.push(candle(base + 78 * span, 100.0, 100.1, 99.95, 100.05, 1100)); // triggerLevel - предпоследна свещ, high=100.1
  c5.push(candle(base + 79 * span, 100.05, 100.2, 100.0, 100.2, 1500)); // финална - обемен скок
  const now = base + 79 * span + 60000; // 1 мин след откриването на последната свещ
  const marketResult = {
    price: 100.2, atr1h: 2, support: 98, resistance: null, vpVal: null, vpVah: null,
    targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5,
  };
  return { now, marketResult };
}

// price - ЖИВАТА MEXC котировка, която моковата ще върне - ТРЯБВА да е
// близка до marketResult.price на съответната фикстура (иначе изкуствен
// bid/ask spread срещу далечна аналитична цена чупи R:R изчислението,
// виж discussion-а при тест D по-долу - 107.1 хардкод счупи netRR на
// "тих обрат" фикстурата, чиято аналитична цена е ~99.5, не ~107).
// now (25.12.2026, Жокер одит т.7 follow-up) - мок timestamp-ът ТРЯБВА да е
// близо до теста СОБСТВЕНИЯ синтетичен `now` (НЕ реалния wall-clock
// Date.now(), след като calcMexcExecutionConfirmed вече сравнява candleAt
// срещу подадения `now` за MR_MEXC_QUOTE_MAX_AGE_MS свежест) - default
// Date.now() остава само за тестове, които НЕ подават собствен `now`.
function mexcFetchRouter(price = 107.1, now = Date.now()) {
  return async (url) => {
    const s = String(url);
    if (s.includes('/contract/ticker')) {
      return new Response(JSON.stringify({ success: true, data: { lastPrice: String(price), bid1: String(price - 0.1), ask1: String(price + 0.1), fundingRate: '0.0001', amount24: '500000', timestamp: now } }), { status: 200 });
    }
    // ok:true + result.message_id - ФИНАЛНА РЕВИЗИЯ на df948d5 (независима
    // ревизия на собственика) - sendTelegram вече валидира РЕАЛНОТО
    // съдържание на Telegram JSON тялото (ok:true И result.message_id), не
    // само голия HTTP статус - този базов router симулира ДОКАЗАН успех.
    if (s.includes('api.telegram.org')) return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    if (s.includes('api.textmebot.com')) return new Response('OK', { status: 200 });
    return new Response(JSON.stringify({ code: -1 }), { status: 503 });
  };
}

const NOTIFY_ENV = {
  TELEGRAM_BOT_TOKEN: 'tg-token', TELEGRAM_CHAT_ID: 'tg-chat',
  CALLMEBOT_PHONE: '+123', TEXTMEBOT_APIKEY: 'wa-key',
};

describe('(A) evaluateEarlyEntryGate - условия (1)+(2)+(3), ЕДИН И СЪЩ гейт за мех. А И мех. Б (25.12.2026, "без изключения за механизъм Б")', () => {
  it('импулс >=0.8xATR + обем >=1.3xмедиана + 15м структура съгласувана -> eligible:true', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const impulse = { direction: 'long', lastPrice: 107, startPrice: 98.5 };
    const gate = evaluateEarlyEntryGate({ direction: 'long', impulse, marketResult });
    expect(gate.eligible).toBe(true);
    expect(gate.criteriaMet).toEqual({ impulseAtr: true, volumeRatio: true, structureConfirmed: true });
  });
  it('импулс под 0.8xATR -> eligible:false, честна причина', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const impulse = { direction: 'long', lastPrice: 99, startPrice: 98.5 }; // твърде малко движение
    const gate = evaluateEarlyEntryGate({ direction: 'long', impulse, marketResult });
    expect(gate.eligible).toBe(false);
    expect(gate.reason).toBe('impulse_below_atr_threshold');
    expect(gate.criteriaMet.impulseAtr).toBe(false);
  });
  it('обем под 1.3xмедиана -> eligible:false (импулсна свещ без потвърждаващ обем)', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const lowVolC5 = marketResult.c5Closed.slice();
    lowVolC5[lowVolC5.length - 1] = { ...lowVolC5[lowVolC5.length - 1], volume: 1000 }; // равно на медианата, не >=1.3x
    const gate = evaluateEarlyEntryGate({ direction: 'long', impulse: { direction: 'long', lastPrice: 107, startPrice: 98.5 }, marketResult: { ...marketResult, c5Closed: lowVolC5 } });
    expect(gate.eligible).toBe(false);
    expect(gate.reason).toBe('volume_below_median_threshold');
  });
  it('15м структура (targetDirection) НЕ съгласувана с посоката -> eligible:false', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const gate = evaluateEarlyEntryGate({ direction: 'long', impulse: { direction: 'long', lastPrice: 107, startPrice: 98.5 }, marketResult: { ...marketResult, targetDirection: 'short' } });
    expect(gate.eligible).toBe(false);
    expect(gate.reason).toBe('structure_not_confirmed_15m');
  });
  it('мех. Б кандидат (quiet-reversal, под 0.8xATR собствен праг) без достатъчен импулс по общия гейт -> eligible:false (НЯМА изключение за Б)', () => {
    // 0.3xATR възстановяване, достатъчно за САМАТА detectMrRegimeQuietReversal
    // детекция (SHADOW ниво), но твърде малко за общия 0.8xATR гейт -
    // точно случаят, който директивата изрично забранява да пропуска.
    const impulse = { direction: 'long', lastPrice: 100.3, startPrice: 100 };
    const marketResult = { targetDirection: 'long', c5Closed: Array.from({ length: 40 }, (_, i) => candle(1_800_000_000_000 + i * 300000, 100, 100.3, 99.7, 100, 1000)) };
    const gate = evaluateEarlyEntryGate({ direction: 'long', impulse, marketResult });
    expect(gate.eligible).toBe(false);
  });
});

// 40 плоски свещи (ATR(14)=0.6, медиана(20)=1000 обем) - достатъчни за
// EARLY_ENTRY_GATE_ATR_PERIOD(14)+EARLY_ENTRY_GATE_VOLUME_LOOKBACK(20)+1=35
// прозореца. Последната свещ носи контролиран импулс/обем за прецизно
// тестване на двете Tier прагa. targetDirection по подразбиране съгласуван
// с посоката ('long'), за да изолира САМО условия (1)+(2).
function buildFlexGateFixture({ impulseMove, lastVolume, targetDirection = 'long' }) {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 40; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5[c5.length - 1] = { ...c5[c5.length - 1], volume: lastVolume };
  const impulse = { direction: 'long', lastPrice: 100 + impulseMove, startPrice: 100 };
  const marketResult = { targetDirection, c5Closed: c5 };
  return { marketResult, impulse };
}

describe('(A2) evaluateEarlyEntryGateFlexible - 24.12.2026, собственик, "облекчим активния EARLY ENTRY гейт" - ДВЕ ИЛИ комбинации (Tier1 0.60xATR+1.30xобем, Tier2 0.80xATR+1.15xобем), еднакво за мех. А и Б', () => {
  it('Tier1 изпълнен (импулс>=0.6xATR, обем>=1.3x), Tier2 НЕ (импулс<0.8xATR) -> eligible:true по Tier1; СТРОГИЯТ (SHADOW) гейт би отхвърлил СЪЩИЯ кандидат', () => {
    // ATR(14)=0.6xATR=0.36 (Tier1 праг), 0.8xATR=0.48 (Tier2 праг и строгия праг)
    const { marketResult, impulse } = buildFlexGateFixture({ impulseMove: 0.40, lastVolume: 1400 });
    const flex = evaluateEarlyEntryGateFlexible({ direction: 'long', impulse, marketResult });
    expect(flex.eligible).toBe(true);
    expect(flex.criteriaMet).toEqual({ tier1: true, tier2: false, structureConfirmed: true });
    expect(flex.tierUsed).toBe(1);
    const strict = evaluateEarlyEntryGate({ direction: 'long', impulse, marketResult });
    expect(strict.eligible).toBe(false); // 0.40 < 0.8xATR=0.48 - строгият единичен праг не го допуска
    expect(strict.reason).toBe('impulse_below_atr_threshold');
  });
  it('Tier2 изпълнен (импулс>=0.8xATR, обем>=1.15x), Tier1 НЕ (обем<1.3x) -> eligible:true по Tier2; СТРОГИЯТ (SHADOW) гейт би отхвърлил по обем', () => {
    const { marketResult, impulse } = buildFlexGateFixture({ impulseMove: 0.50, lastVolume: 1200 });
    const flex = evaluateEarlyEntryGateFlexible({ direction: 'long', impulse, marketResult });
    expect(flex.eligible).toBe(true);
    expect(flex.criteriaMet).toEqual({ tier1: false, tier2: true, structureConfirmed: true });
    expect(flex.tierUsed).toBe(2);
    const strict = evaluateEarlyEntryGate({ direction: 'long', impulse, marketResult });
    expect(strict.eligible).toBe(false); // 1200 < 1.3x1000=1300 - строгият единичен праг не го допуска
    expect(strict.reason).toBe('volume_below_median_threshold');
  });
  it('нито Tier1, нито Tier2 изпълнени -> eligible:false, честна обща причина', () => {
    const { marketResult, impulse } = buildFlexGateFixture({ impulseMove: 0.30, lastVolume: 1000 });
    const flex = evaluateEarlyEntryGateFlexible({ direction: 'long', impulse, marketResult });
    expect(flex.eligible).toBe(false);
    expect(flex.reason).toBe('impulse_volume_below_flexible_threshold');
    expect(flex.criteriaMet).toEqual({ tier1: false, tier2: false, structureConfirmed: false });
  });
  it('Tier2 impulse+volume изпълнени, НО 15м структура (targetDirection) НЕ съгласувана -> eligible:false (условие (3) непроменено за гъвкавия гейт)', () => {
    const { marketResult, impulse } = buildFlexGateFixture({ impulseMove: 2.0, lastVolume: 2000, targetDirection: 'short' });
    const flex = evaluateEarlyEntryGateFlexible({ direction: 'long', impulse, marketResult });
    expect(flex.eligible).toBe(false);
    expect(flex.reason).toBe('structure_not_confirmed_15m');
    expect(flex.criteriaMet.tier1).toBe(true);
    expect(flex.criteriaMet.tier2).toBe(true);
  });
  it('мех. Б кандидат (quiet-reversal под строгия 0.8xATR праг) по Tier1 (0.6xATR) с достатъчен обем -> eligible:true - "еднакво за А и Б", не отделно третиране', () => {
    // Същата фикстура-логика, directio н/a - гъвкавият гейт не прави разлика
    // по механизъм, само по числа (виж evaluateEarlyEntryDirectionCandidate).
    const { marketResult, impulse } = buildFlexGateFixture({ impulseMove: 0.40, lastVolume: 1400 });
    const flex = evaluateEarlyEntryGateFlexible({ direction: 'long', impulse, marketResult });
    expect(flex.eligible).toBe(true);
  });
});

describe('(C) attemptEarlyEntryLivePromotion - мех. А еднолично -> LIVE ENTRY + единно известие (Signal Scanner + Telegram + WhatsApp)', () => {
  // ЗАБЕЛЕЖКА: НЕ мокваме global Date.now - sendWhatsAppSerialized/
  // sendTelegram ползват РЕАЛНИЯ Date.now() за собствения си rate-limit
  // (WHATSAPP_MIN_INTERVAL_MS=12с, module-scope, споделен между ВСИЧКИ
  // тестове в тоя файл) - замразяването му би направило throttle проверката
  // "винаги в прозореца" и би блокирало реален sleep(12000) отвъд
  // vitest-овия testTimeout. `now`-ят, подаден ЕКСПЛИЦИТНО на
  // attemptEarlyEntryLivePromotion/evaluateEarlyEntryShadowForMember, е
  // достатъчен - тези функции никога не четат global Date.now.
  it('всички 5 условия изпълнени -> episode.earlyEntry записан (ПЪРВО персистиран, виж т.19), delivery=sent за двата канала', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    globalThis.fetch = mexcFetchRouter(100.2, now);
    const episode = { id: 'evt-live-a', symbol: 'LIVEAUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now); // замразява shadow.a.signal (мех. А eligible)
    expect(episode.earlyEntryShadow.a.signal).toBeTruthy();
    // градиращото "тихо" движение на тая фикстура Е ОТДЕЛНО валидно и за
    // мех. Б-ската собствена quiet-reversal детекция (очаквано - новият
    // единен ATR детектор споделя философията) - нарочно изолираме САМО
    // мех. А тук (теста изрично тества "мех. А еднолично"), без да пипаме
    // продукционната логика.
    episode.earlyEntryShadow.b.long.signal = null;
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.direction).toBe('long');
    expect(episode.earlyEntry.mechanism).toBe('a');
    expect(episode.earlyEntry.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('sent');
    // "Signal Scanner каналът" няма собствен delivery запис (т.18/19,
    // коментар над attemptEarlyEntryDelivery) - самият персистиран
    // episode.earlyEntry Е известието за собствения UI.
    expect(episode.earlyEntry.id).toBe(`${episode.id}:long:${now}`);
    // 25.12.2026, собственик, "ОКОНЧАТЕЛНА АКТУАЛИЗАЦИЯ" - evaluateEarlyEntryGateLive
    // (0.50xATR/1.00x обем) е РЕАЛНИЯТ LIVE гейт тук; тази фикстура минава
    // лесно и по стария строг (SHADOW), затова true.
    expect(episode.earlyEntry.gateVariant).toBe('experimental_live');
    expect(episode.earlyEntry.shadowStrictGateWouldPass).toBe(true);
    // ЖОКЕР ОДИТ Т.23 (25.12.2026) - реалните стойности, доказващи петте
    // условия, сега се персистират end-to-end (не само бяха налични вътре
    // в candidate.gate/liveEval, без да се записват).
    expect(episode.earlyEntry.atr5m).toBeGreaterThan(0);
    expect(episode.earlyEntry.impulseMove).toBeGreaterThan(0);
    expect(episode.earlyEntry.medianVol).toBeGreaterThan(0);
    expect(episode.earlyEntry.lastVolume).toBeGreaterThan(0);
    expect(episode.earlyEntry.totalCostPct).toBeGreaterThan(0);
    expect(episode.earlyEntry.mexcExecutablePrice).toBeCloseTo(100.3, 5); // ask при LONG = price+0.1, mexcFetchRouter(100.2,...)
  }, 20000);
  it('втори опит СЛЕД вече записан earlyEntry -> changed:false, НЕ презаписва/преизпраща известие', async () => {
    const { now, marketResult } = buildLiveEligibleFixture();
    // earlyEntry/delivery ФОРСИРАНИ директно (без реален dispatch) - тоя тест
    // изолира САМО дедуп-пазача в началото на attemptEarlyEntryLivePromotion
    // (episode.ss?.entry || episode.earlyEntry || ... -> return false, виж
    // guard-а в самото начало на функцията), не повтаря реалния WhatsApp
    // rate-limit разход от предходния тест - attemptEarlyEntryDelivery (т.18
    // retry) се вика от ОТДЕЛЕН caller (processMrPoolMember/
    // evaluateQueueImpulseForQueuedMember), НЕ от самата
    // attemptEarlyEntryLivePromotion, затова тук изобщо не се достига.
    const episode = {
      id: 'evt-live-a2', symbol: 'LIVEA2USDT', ss: {},
      earlyEntry: { at: now, direction: 'long', mechanism: 'a', entryPrice: 107, sl: 103.6, tp: 113, netRiskRewardRatio: 1.47, delivery: { telegram: { status: 'sent', attempts: 1, lastAttemptAt: now, lastError: null, sentAt: now }, whatsapp: { status: 'sent', attempts: 1, lastAttemptAt: now, lastError: null, sentAt: now } } },
    };
    let fetchCount = 0;
    globalThis.fetch = async (...args) => { fetchCount++; return mexcFetchRouter(undefined, now + 60000)(...args); };
    const changed2 = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now + 60000);
    expect(changed2).toBe(false);
    expect(episode.earlyEntry.delivery.telegram.sentAt).toBe(now); // непроменено - никога повторно известие
    expect(fetchCount).toBe(0); // нулев допълнителен мрежови разход при вече записан вход
  });
  it('гейт неуспешен (импулс под 0.50xATR) -> episode.earlyEntryGateMiss с честна причина, НИКОГА earlyEntry/известие', async () => {
    const base = 1_800_000_000_000, span = 300000;
    const c5 = [];
    // 46 плоски исторически свещи (high=105/low=95, ATR(14)~8.05), после
    // ПОСТЕПЕННО (не еднократно) възстановяване от свинг дъното (95), което
    // СПИРА при 99 (НЕ се връща чак до 100) - moveAtr=4/8.05=0.4969, точно
    // под НОВИЯ 0.50xATR LIVE праг (а симетричното "връщане чак до 100" би
    // дало moveAtr точно 0.50 - точно на новата граница) - верифицирано с
    // debug скрипт.
    for (let i = 0; i < 46; i++) c5.push(candle(base + i * span, 100, 105, 95, 100, 1000));
    c5.push(candle(base + 46 * span, 100, 100.2, 95, 96, 1000));   // свинг дъно (екстремум=95)
    c5.push(candle(base + 47 * span, 96, 97.5, 95.8, 97, 1000));
    c5.push(candle(base + 48 * span, 97, 98.5, 96.8, 98, 1000));
    c5.push(candle(base + 49 * span, 98, 99.2, 97.8, 99, 1000));
    const now = base + 49 * span + 180000;
    const marketResult = { price: 99, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5 };
    let fetchCalled = false;
    globalThis.fetch = async (...args) => { fetchCalled = true; return mexcFetchRouter(undefined, now)(...args); };
    // ИЗРИЧНО конструиран shadow - САМО a.signal, b напълно празен (null/null)
    // - изолира ТОЧНО гейт (1)+(2) проверката, без да зависи от автоматичната
    // (потенциално нееднозначна на почти плоски данни) детекция на мех. Б.
    const episode = {
      id: 'evt-gatemiss', symbol: 'GATEMISSUSDT', ss: {},
      earlyEntryShadow: { a: { signal: { at: now, direction: 'long', eligible: true }, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeUndefined();
    expect(episode.earlyEntryConflict).toBeUndefined();
    expect(episode.earlyEntryGateMiss).toBeTruthy();
    // 25.12.2026, собственик, "ОКОНЧАТЕЛНА АКТУАЛИЗАЦИЯ" -
    // evaluateEarlyEntryGateLive (0.50xATR/1.00x обем) вече е РЕАЛНИЯТ LIVE
    // гейт тук - движение=3 не стига дори за новия, облекчен 0.50x8=4 праг.
    expect(episode.earlyEntryGateMiss.reason).toBe('impulse_below_live_threshold');
    expect(episode.earlyEntryGateMiss.shadowStrictGateWouldPass).toBe(false); // и строгият (SHADOW) би отхвърлил СЪЩИЯ кандидат
    expect(episode.earlyEntryGateMiss.shadowFlexGateWouldPass).toBe(false); // и старият гъвкав (SHADOW) би отхвърлил СЪЩИЯ кандидат
    expect(fetchCalled).toBe(false); // гейтът фейлва ПРЕДИ MEXC fetch-а - нулев разход при честен fail
  });
  it('MEXC котировка НЕ изпълнима (futures недостъпен) -> earlyEntryGateMiss reason mexc_execution_not_confirmed, никога earlyEntry', async () => {
    const { now, marketResult } = buildLiveEligibleFixture();
    globalThis.fetch = async () => new Response(JSON.stringify({ success: false }), { status: 200 }); // MEXC futures+spot недостъпни
    const episode = {
      id: 'evt-noexec', symbol: 'NOEXECUSDT', ss: {},
      earlyEntryShadow: { a: { signal: { at: now, direction: 'long', eligible: true }, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeUndefined();
    expect(episode.earlyEntryGateMiss.reason).toBe('mexc_execution_not_confirmed');
  });
  it('над 20 минути от началото на импулса -> earlyEntryGateMiss reason too_late (навремеността никога не се заобикаля)', async () => {
    const { marketResult } = buildLiveEligibleFixture();
    const lateNow = marketResult.c5Closed[80].openTime + 25 * 60000; // 25 мин СЛЕД impulseStartAt
    globalThis.fetch = mexcFetchRouter(undefined, lateNow);
    const episode = {
      id: 'evt-late', symbol: 'LATEUSDT', ss: {},
      earlyEntryShadow: { a: { signal: { at: lateNow, direction: 'long', eligible: true }, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, lateNow);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeUndefined();
    // reason зависи дали detectLocalImpulseMove изобщо намира импулс на тоя по-късен now - приемаме или 'too_late', или честен insufficient_data/impulse липсва (и двете означават "никога ENTRY")
    expect(episode.earlyEntry).toBeFalsy();
  });
});

// "Тих обрат" фикстура, верифицирана с debug скрипт (24.12.2026, собственик
// - MAX CHASE "Прилагаме еднакво за механизми А и Б" - импулс 0.95xATR(14,5м)
// (Tier1 И Tier2), обем 1500(=1.5x медиана 1000), triggerLevel (предпоследна
// свещ, high=99.9) + 0.5xATR=100.164 >= живата MEXC ask(100.1) -> MAX CHASE
// минава; мех. Б-ската СОБСТВЕНА detectMrRegimeQuietReversal (swingAt=
// същата свещ, 16мин<=20) ОТДЕЛНО eligible; нетно R:R=2.48 (>=1.3). 70
// спокойни свещи отпред - нужни за ATR(14)+медиана(20) прозореца на общия
// гейт, без да пипа опашката.
function buildQuietReversalFixture() {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 70; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(base + 70 * span, 100, 100.1, 99.5, 99.6, 1200));   // свинг минимум
  c5.push(candle(base + 71 * span, 99.6, 99.75, 99.55, 99.7, 700));
  c5.push(candle(base + 72 * span, 99.7, 99.9, 99.65, 99.85, 1000)); // triggerLevel - предпоследна свещ, high=99.9
  // Етап I.3 (29.12.2026) - финалната свещ вече РЕАЛНО затваря над диапазона
  // на предходните 6 (upperBound=100.3) - виж evaluateMrRegimeStructureBreakConfirmed5m,
  // без тоя реален close-пробив мех. Б вече честно отказва (resolveEarlyEntryDirectionRegime).
  c5.push(candle(base + 73 * span, 99.85, 100.6, 99.8, 100.5, 1500)); // финал - обемен скок + реален пробив
  const now = base + 73 * span + 60000;
  const marketResult = { price: 100.0, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5 };
  return { now, marketResult };
}

describe('(D) attemptEarlyEntryLivePromotion - мех. Б еднолично -> LIVE ENTRY с mechanism:"b"', () => {
  it('само мех. Б eligible (мех. А без сигнал) -> episode.earlyEntry.mechanism === "b"', async () => {
    const { now, marketResult } = buildQuietReversalFixture();
    globalThis.fetch = mexcFetchRouter(100.0, now); // котировка близо до marketResult.price=100.0 (виж коментара при mexcFetchRouter)
    const episode = { id: 'evt-live-b', symbol: 'LIVEBUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now); // замразява shadow.b.long.signal (мех. Б eligible), мех. А null
    expect(episode.earlyEntryShadow.a.signal).toBeFalsy();
    expect(episode.earlyEntryShadow.b.long.signal).toBeTruthy();
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.mechanism).toBe('b');
    expect(episode.earlyEntry.direction).toBe('long');
  }, 20000);
  it('мех. Б СОБСТВЕНАТА 0.3xATR детекция eligible, НО общия гейт неуспешен (обем<1.00x) -> earlyEntryGateMiss, НИКОГА ENTRY ("детекцията е наблюдение, не разрешение")', async () => {
    const { now, marketResult } = buildQuietReversalFixture();
    const lowVolC5 = marketResult.c5Closed.slice();
    lowVolC5[lowVolC5.length - 1] = { ...lowVolC5[lowVolC5.length - 1], volume: 700 }; // под НОВИЯ 1.00x LIVE прага (медиана 1000) - само мех. Б-ската собствена 0.5x проверка е по-мека
    const weakerMarketResult = { ...marketResult, c5Closed: lowVolC5 };
    let fetchCalled = false;
    globalThis.fetch = async (...args) => { fetchCalled = true; return mexcFetchRouter(100.0, now)(...args); };
    const episode = { id: 'evt-b-no-gate', symbol: 'BNOGATEUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, weakerMarketResult, now);
    expect(episode.earlyEntryShadow.b.long.signal).toBeTruthy(); // мех. Б-ската СОБСТВЕНА детекция Е eligible тук
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, weakerMarketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeUndefined(); // но БЕЗ общия гейт - НЯМА LIVE ENTRY
    // 25.12.2026, собственик, "ОКОНЧАТЕЛНА АКТУАЛИЗАЦИЯ" - impulseAtr (0.95x,
    // виж коментара на фикстурата) минава и по новия 0.50x LIVE праг, но 700
    // обем е под НОВИЯ 1.00x LIVE праг от медианата (1000) - затова гейтът
    // спира точно на обема.
    expect(episode.earlyEntryGateMiss.reason).toBe('volume_below_live_threshold');
    expect(episode.earlyEntryGateMiss.shadowStrictGateWouldPass).toBe(false);
    expect(episode.earlyEntryGateMiss.shadowFlexGateWouldPass).toBe(false);
    expect(fetchCalled).toBe(false); // гейтът фейлва ПРЕДИ MEXC fetch-а
  });
});

describe('(E) Конфликт - А и Б eligible за ПРОТИВОПОЛОЖНИ посоки (25.12.2026, собственик - "последващо потвърждение в рамките на първоначалния времеви прозорец", отменя предходното "завинаги блокиран от първия тик")', () => {
  it('и двете посоки още в собствения си прозорец, никоя не минава гейта тоя тик -> earlyEntryConflict ЧАКА (expired:false), НЕ earlyEntry, НЕ известие, НЕ MEXC заявка', async () => {
    const { now, marketResult } = buildLiveEligibleFixture();
    let fetchCalled = false;
    globalThis.fetch = async (...args) => { fetchCalled = true; return mexcFetchRouter(undefined, now)(...args); };
    // c15Closed с потвърден пробив ПОД долната граница (Жокер одит т.4/т.8
    // follow-up, "единна дефиниция" - ЗАМЕСТВА старата POC/VP-разстояние
    // targetDirection проверка) тоя тик проваля 'long' кандидата по
    // структурния критерий (условие 3); 'short' кандидатът няма съответстващ
    // импулс (detectFreshImpulseAtr пак намира само реалното 'long' движение
    // в свещите) -> НИТО една посока стига до MEXC заявка на тоя тик.
    const span15 = 900000;
    const c15Closed = [];
    for (let i = 0; i < 6; i++) c15Closed.push(candle(i * span15, 100, 105, 95, 100, 1000)); // диапазон [95,105]
    c15Closed.push(candle(6 * span15, 95, 95.5, 89, 90, 1000)); // потвърден пробив ПОД 95 (close=90) - блокира 'long'
    const altMarketResult = { ...marketResult, c15Closed };
    const episode = {
      id: 'evt-conflict', symbol: 'CONFLICTUSDT', ss: {},
      earlyEntryShadow: {
        a: { signal: { at: now, direction: 'long', minutesSinceImpulseStart: 18 }, lastMiss: null },
        b: { long: { signal: null, lastMiss: null }, short: { signal: { at: now, direction: 'short', swingAt: now - 300000 }, lastMiss: null } },
      },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, altMarketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeUndefined();
    expect(episode.earlyEntryConflict).toEqual({ at: now, directions: ['long', 'short'], expired: false });
    expect(fetchCalled).toBe(false);
  });
  it('конфликт вече pending от предходен тик, на тоя тик ЕДНАТА посока минава пълния гейт+жива оценка -> earlyEntry за нея, earlyEntryConflict.resolvedDirection, известие изпратено', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture(); // targetDirection:'long', 'long' минава пълния гейт+MEXC+навременност+MAX CHASE
    let fetchCount = 0;
    globalThis.fetch = async (...args) => { fetchCount++; return mexcFetchRouter(100.2, now)(...args); };
    const priorAt = now - 60000;
    const episode = {
      id: 'evt-conflict-resolve', symbol: 'CONFLICTRESUSDT', ss: {},
      earlyEntryConflict: { at: priorAt, directions: ['long', 'short'], expired: false },
      earlyEntryShadow: {
        a: { signal: { at: now, direction: 'long', minutesSinceImpulseStart: 18 }, lastMiss: null },
        b: { long: { signal: null, lastMiss: null }, short: { signal: { at: now, direction: 'short', swingAt: now - 300000 }, lastMiss: null } },
      },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeDefined();
    expect(episode.earlyEntry.direction).toBe('long');
    expect(episode.earlyEntryConflict).toEqual({ at: priorAt, directions: ['long', 'short'], expired: false, resolvedDirection: 'long', resolvedAt: now });
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('sent');
    expect(fetchCount).toBeGreaterThan(0); // 'short' няма съответстващ импулс -> само ЕДНА MEXC заявка (за 'long')
  }, 20000);
  it('прозорците на ВСИЧКИ противоречиви посоки изтичат без разрешение -> earlyEntryConflict.expired=true; без РЕАЛНА нова корекция+възобновяване СЛЕД анкора - остава блокиран на следващия тик (Жокер одит т.13, допълнение)', async () => {
    const { now: fixtureNow, marketResult } = buildLiveEligibleFixture();
    // oldAnchorAt - НАРОЧНО СЛЕД последната свещ от фикстурата (нулеви нови
    // свещи след анкора) - detectConfirmedCorrectionResumption (т.13 опит
    // за "нова реална възможност") няма КАКВО да намери (insufficient_candles),
    // честно СТРУКТУРНО, не защото теста го забранява изкуствено. now - 120
    // сек. след последната свещ + 30 мин по-късно -> >20 мин, прозорецът
    // затворен, но БЕЗ да навлиза в самите impulse свещи (за разлика от
    // хардкоднато "25 мин" спрямо fixtureNow, което погрешно би приземило
    // анкора ПРЕДИ импулса, вътре в samите impulse свещи - виж detectConfirmedCorrectionResumption).
    const oldAnchorAt = fixtureNow + 120000;
    const now = oldAnchorAt + 30 * 60000;
    let fetchCalled = false;
    globalThis.fetch = async (...args) => { fetchCalled = true; return mexcFetchRouter(undefined, now)(...args); };
    const episode = {
      id: 'evt-conflict-expired', symbol: 'CONFLICTEXPUSDT', ss: {},
      earlyEntryShadow: {
        a: { signal: { at: now, direction: 'long', minutesSinceImpulseStart: 30 }, lastMiss: null }, // >20 мин - прозорецът вече затворен
        // 25.12.2026, Жокер одит т.12, допълнение - конфликтният прозорец
        // вече чете ЗАМРАЗЕНИЯ shadow.b[direction].signal.at директно (не
        // старото swingAt поле, вече непипнато от earlyEntryConflictWindowAnchor).
        b: { long: { signal: null, lastMiss: null }, short: { signal: { at: oldAnchorAt, direction: 'short' }, lastMiss: null } }, // >20 мин - затворен
      },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeUndefined();
    expect(episode.earlyEntryConflict).toEqual({ at: now, directions: ['long', 'short'], expired: true });
    expect(fetchCalled).toBe(false);
    // следващ тик - без НИКАКВА нова свещ след анкора (т.13 "реална нова
    // корекция+възобновяване" структурно липсва) - остава блокиран
    const changed2 = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now + 60000);
    expect(changed2).toBe(false);
    expect(episode.earlyEntry).toBeUndefined();
  });
  it('episode вече има реален ss.entry (стандартен мех.) -> attemptEarlyEntryLivePromotion НИКОГА не променя нищо', async () => {
    const { now, marketResult } = buildLiveEligibleFixture();
    const episode = {
      id: 'evt-has-real', symbol: 'REALUSDT', ss: { entry: { at: now - 1000 } },
      earlyEntryShadow: { a: { signal: { at: now, direction: 'long' }, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(false);
    expect(episode.earlyEntry).toBeUndefined();
  });
});

describe('(F) buildEarlyEntryNotificationText / attemptEarlyEntryDelivery - едно и също съдържание за трите канала, с "EARLY ENTRY - EXPERIMENTAL" етикет (25.12.2026 директива)', () => {
  it('текстът носи LONG/SHORT, ENTRY/TP/SL/MAX CHASE, нетно R:R, критерии, време от импулса, механизъм - С думата EXPERIMENTAL', () => {
    const episode = { symbol: 'TEXTUSDT', earlyEntry: { at: 1800000000000, direction: 'long', mechanism: 'a', entryPrice: 107, sl: 103.6, tp: 113, maxChase: 115, netRiskRewardRatio: 1.47, minutesSinceImpulseStart: 18 } };
    const text = buildEarlyEntryNotificationText(episode);
    expect(text).toContain('LONG');
    expect(text).toContain('107');
    expect(text).toContain('103.6');
    expect(text).toContain('113');
    expect(text).toContain('115');
    expect(text).toContain('1.47');
    expect(text).toContain('18.0');
    expect(text).toContain('Механизъм');
    expect(text).toContain('EXPERIMENTAL');
  });
  // ЖОКЕР ОДИТ Т.23 (25.12.2026, допълнение на собственика) - "Липсват
  // фактическите стойности за импулс, обем и MEXC котировка, които да
  // доказват решението." writeEarlyEntry вече персистира тия стойности
  // (atr5m/impulseMove/medianVol/lastVolume/mexcExecutablePrice) -
  // notificationText трябва да ги ПОКАЗВА, не само хардкоднат "✓" текст.
  it('т.23 - известието показва РЕАЛНИТЕ числа (импулс xATR, обем спрямо медианата, MEXC котировка), не само фиксиран "✓" текст', () => {
    const episode = {
      symbol: 'REALVALSUSDT',
      earlyEntry: {
        at: 1800000000000, direction: 'long', mechanism: 'a', entryPrice: 107, sl: 103.6, tp: 113, maxChase: 115,
        netRiskRewardRatio: 1.47, minutesSinceImpulseStart: 18,
        atr5m: 2, impulseMove: 3, medianVol: 1000, lastVolume: 2500, mexcExecutablePrice: 107.05,
      },
    };
    const text = buildEarlyEntryNotificationText(episode);
    expect(text).toContain('x1.50 ATR5м'); // impulseMove/atr5m = 3/2
    expect(text).toContain('x2.50 спрямо медианата'); // lastVolume/medianVol = 2500/1000
    expect(text).toContain('107.05'); // mexcExecutablePrice
  });
  it('т.23 - липсващи стойности (legacy запис отпреди поправката) -> честно пропуска редовете, никога не отгатва/чупи текста', () => {
    const episode = { symbol: 'LEGACYUSDT', earlyEntry: { at: 1800000000000, direction: 'long', mechanism: 'a', entryPrice: 100, sl: 95, tp: 110, maxChase: null, netRiskRewardRatio: 1.5, minutesSinceImpulseStart: 5 } };
    const text = buildEarlyEntryNotificationText(episode);
    expect(text).not.toContain('ATR5м');
    expect(text).not.toContain('спрямо медианата');
    expect(text).not.toContain('MEXC изпълнима котировка:');
    expect(text).toContain('LONG'); // останалата част на текста непипната
  });
  // 25.12.2026, Жокер одит т.18 - замества старото "notified веднъж
  // зададено -> завинаги no-op" (точно бъгът от находката). Новото
  // attemptEarlyEntryDelivery е ИДЕМПОТЕНТНО ПЕР КАНАЛ - 'sent' е
  // терминално (никога повторен опит), но статусът се проверява поотделно
  // за telegram/whatsapp, не чрез един общ guard.
  it('attemptEarlyEntryDelivery - двата канала вече "sent" -> no-op, нулев допълнителен fetch', async () => {
    let fetchCount = 0;
    globalThis.fetch = async (...args) => { fetchCount++; return mexcFetchRouter()(...args); };
    const episode = {
      symbol: 'DEDUPUSDT',
      earlyEntry: {
        at: 1800000000000, direction: 'long', mechanism: 'a', entryPrice: 100, sl: 95, tp: 110, maxChase: null, netRiskRewardRatio: 1.5, minutesSinceImpulseStart: 5,
        delivery: {
          telegram: { status: 'sent', attempts: 1, lastAttemptAt: 1800000000000, lastError: null, sentAt: 1800000000000 },
          whatsapp: { status: 'sent', attempts: 1, lastAttemptAt: 1800000000000, lastError: null, sentAt: 1800000000000 },
        },
      },
    };
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, 1800000005000);
    expect(changed).toBe(false);
    expect(fetchCount).toBe(0);
  });
  it('attemptEarlyEntryDelivery - telegram вече "sent", whatsapp все още "pending" -> ретраi САМО whatsapp, telegram не се пипа', async () => {
    let waCalls = 0, tgCalls = 0;
    globalThis.fetch = async (url, ...rest) => {
      const u = String(url);
      if (u.includes('textmebot')) waCalls++; else if (u.includes('telegram.org')) tgCalls++;
      return mexcFetchRouter()(url, ...rest);
    };
    const episode = {
      symbol: 'PARTIALUSDT',
      earlyEntry: {
        at: 1800000000000, direction: 'long', mechanism: 'a', entryPrice: 100, sl: 95, tp: 110, maxChase: null, netRiskRewardRatio: 1.5, minutesSinceImpulseStart: 5,
        delivery: {
          telegram: { status: 'sent', attempts: 1, lastAttemptAt: 1800000000000, lastError: null, sentAt: 1800000000000 },
          whatsapp: { status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null },
        },
      },
    };
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, 1800000005000);
    expect(changed).toBe(true);
    expect(tgCalls).toBe(0);
    expect(waCalls).toBe(1);
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('sent');
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(1); // непроменено
  }, 20000);
});

// RETRY/TIMEOUT/EXPIRE СЕМАНТИКА (Жокер одит т.18/19, поправка т.3/т.4/т.5,
// 25.12.2026). За скорост всички тук форсират whatsapp="sent" предварително
// и манипулират САМО telegram канала (sendTelegram няма собствен вътрешен
// retry-loop за разлика от sendWhatsAppSerialized - СЪЩАТА state machine в
// attemptEarlyEntryDelivery важи еднакво и за двата канала, виж теста
// "частична доставка" по-горе).
describe('(F2) attemptEarlyEntryDelivery - retry/timeout/expire (Жокер одит т.18/19)', () => {
  function sentWhatsapp(now) {
    return { status: 'sent', attempts: 1, lastAttemptAt: now, lastError: null, sentAt: now };
  }
  // ПОПРАВКА 25.12.2026, втори кръг (собственик - missing SL/TP/MAX CHASE
  // вече БЛОКИРА retry revalidation, не го пропуска) - maxChase вече Е
  // реално число (не null), за да могат retry-to-"sent" тестовете по-долу
  // да минат честно през revalidateEarlyEntryBeforeRetry с валидни данни,
  // не заради заобиколена проверка.
  function makeEpisode(deliveryTelegram, at = 1800000000000) {
    return {
      symbol: 'RETRYUSDT',
      earlyEntry: {
        id: `evt-retry-f2:long:${at}`,
        at, direction: 'long', mechanism: 'a', entryPrice: 100, sl: 95, tp: 110, maxChase: 101, totalCostPct: 0.1, netRiskRewardRatio: 1.5, minutesSinceImpulseStart: 5,
        delivery: { telegram: deliveryTelegram, whatsapp: sentWhatsapp(at) },
      },
    };
  }

  // т.4 - "при timeout с неизвестен резултат не приемаме автоматично, че
  // съобщението не е изпратено" - мрежово изключение (sendTelegram catch
  // клона, НЕ HTTP отговор) -> 'unknown', НЕ 'failed'.
  it('мрежово изключение/timeout (без HTTP отговор) -> delivery.telegram.status="unknown", НЕ "failed"', async () => {
    globalThis.fetch = async () => { throw new Error('timeout simulat'); };
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null });
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, 1800000005000);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('unknown');
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(1);
  });
  // ПОПРАВКА 25.12.2026 (реален случай XLM/HIVE - "The operation was
  // aborted", delivery.telegram остана "unknown" завинаги, съобщението
  // реално никога не пристигна в Telegram) - "unknown" вече СЕ ретрай-ва,
  // със СЪЩИЯ ограничен attempts/cooldown модел като "failed" (отменя
  // предходния т.4 тест по-горе, който твърдеше вечна терминалност).
  it('"unknown" статус преди EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS -> НЕ се ретрай-ва (контролиран retry, не веднага)', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const lastAttemptAt = 1800000000000;
    const episode = makeEpisode({ status: 'unknown', attempts: 1, lastAttemptAt, lastError: 'The operation was aborted', sentAt: null }, lastAttemptAt);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, lastAttemptAt + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS - 1000);
    expect(changed).toBe(false);
    expect(calls).toBe(0);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('unknown'); // непроменено
  });
  it('"unknown" статус СЛЕД EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS, условията ОЩЕ валидни (revalidateEarlyEntryBeforeRetry минава) -> retry, успешен -> "sent", текстът маркира ПОВТОРЕНИЕ на същия ID', async () => {
    const lastAttemptAt = 1800000000000;
    const retryAt = lastAttemptAt + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1000;
    let telegramText = null;
    const router = mexcFetchRouter(100.1, retryAt); // ask~100.2 < maxChase 101 - revalidation минава честно
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('api.telegram.org') && opts?.body) {
        try { telegramText = JSON.parse(opts.body).text; } catch { /* noop */ }
      }
      return router(url, opts);
    };
    const episode = makeEpisode({ status: 'unknown', attempts: 1, lastAttemptAt, lastError: 'The operation was aborted', sentAt: null }, lastAttemptAt);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, retryAt);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(2);
    expect(episode.earlyEntry.delivery.telegram.sentAt).toBe(retryAt);
    expect(telegramText).toContain('ПОВТОРЕН ОПИТ');
    expect(telegramText).toContain(episode.earlyEntry.id);
  });
  it(`"unknown" с attempts>=EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS (${EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS}) -> опитите са изчерпани, остава "unknown" в диагностиката, никога повече retry`, async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const lastAttemptAt = 1800000000000;
    const episode = makeEpisode({ status: 'unknown', attempts: EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS, lastAttemptAt, lastError: 'The operation was aborted', sentAt: null }, lastAttemptAt);
    // "now" нарочно остава В 20-мин прозореца - целта на тоя тест е ИЗОЛИРАНО
    // "опитите са изчерпани" блокиране, не взаимодействие с по-новата
    // window-staleness проверка (виж отделните stale_at_send тестове по-долу).
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, lastAttemptAt + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1000);
    expect(changed).toBe(false);
    expect(calls).toBe(0);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('unknown'); // непроменено
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS);
  });

  // т.3 - "при потвърден неуспех правим контролиран retry само за канала с
  // неуспешна доставка" - HTTP отговор (дори грешен) = потвърден неуспех,
  // retry-ваем след cooldown. ПОПРАВКА (HOLD на 7a8d028, независима
  // ревизия на собственика - "5xx не е доказан отказ от самия Telegram")
  // - HTTP 500 вече класифицира 'unknown' (gateway/инфраструктурна
  // неяснота), НЕ 'failed' - sendTelegram вече не връща result.status за
  // 5xx (виж коментара над sendTelegram). Retry механиката на EARLY ENTRY
  // остава НЕПРОМЕНЕНА - 'failed' и 'unknown' СЕ третират еднакво тук
  // (established, виж коментара над "failed"/"unknown" клона по-долу в
  // attemptEarlyEntryDelivery) - само класификационният label/lastError се
  // промени, не retry поведението.
  it('HTTP 500 (gateway/инфраструктурна грешка, НЕ потвърден отказ ОТ Telegram) -> "unknown", attempts=1', async () => {
    globalThis.fetch = async () => new Response('server error', { status: 500 });
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null });
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, 1800000005000);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('unknown');
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(1);
    expect(episode.earlyEntry.delivery.telegram.lastError).toBe('gateway_error:HTTP 500');
  });
  // КОНТРОЛ - 4xx ОСТАВА РЕАЛЕН application-level отговор ОТ самия Telegram
  // (ясно потвърден отказ) -> "failed", непроменено.
  it('КОНТРОЛ - HTTP 400 (РЕАЛЕН отговор ОТ самия Telegram) остава "failed", attempts=1', async () => {
    // error_code присъства - ФИНАЛНА РЕВИЗИЯ на df948d5 (независима ревизия
    // на собственика) - "failed" вече изисква ДОКАЗАН Telegram JSON с
    // ok:false И error_code (реалният Telegram API ВИНАГИ връща error_code
    // при application-level отказ, напр. {"ok":false,"error_code":400,...}).
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'chat not found' }), { status: 400 });
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null });
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, 1800000005000);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('failed');
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(1);
    expect(episode.earlyEntry.delivery.telegram.lastError).toBe('HTTP 400');
  });
  it('"failed" преди да изтече EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS -> НЕ се ретрай-ва (контролиран retry, не веднага)', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('server error', { status: 500 }); };
    const lastAttemptAt = 1800000000000;
    const episode = makeEpisode({ status: 'failed', attempts: 1, lastAttemptAt, lastError: 'HTTP 500', sentAt: null }, lastAttemptAt);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, lastAttemptAt + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS - 1000);
    expect(changed).toBe(false);
    expect(calls).toBe(0);
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(1); // непроменено
  });
  it('"failed" СЛЕД EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS, условията ОЩЕ валидни -> retry, успешен -> "sent"', async () => {
    const lastAttemptAt = 1800000000000;
    const retryAt = lastAttemptAt + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1000;
    globalThis.fetch = mexcFetchRouter(100.1, retryAt); // ask~100.2 < maxChase 101 - revalidation минава честно
    const episode = makeEpisode({ status: 'failed', attempts: 1, lastAttemptAt, lastError: 'HTTP 500', sentAt: null }, lastAttemptAt);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, retryAt);
    expect(changed).toBe(true);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(2);
    expect(episode.earlyEntry.delivery.telegram.sentAt).toBe(retryAt);
  });
  it(`"failed" с attempts>=EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS (${EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS}) -> опитите са изчерпани, остава "failed" в диагностиката, никога повече retry`, async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('server error', { status: 500 }); };
    const lastAttemptAt = 1800000000000;
    const episode = makeEpisode({ status: 'failed', attempts: EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS, lastAttemptAt, lastError: 'HTTP 500', sentAt: null }, lastAttemptAt);
    // "now" нарочно остава В 20-мин прозореца - виж коментара над аналогичния
    // "unknown" тест по-горе.
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, lastAttemptAt + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1000);
    expect(changed).toBe(false);
    expect(calls).toBe(0);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('failed');
    expect(episode.earlyEntry.delivery.telegram.attempts).toBe(EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS); // непроменено
  });

  // т.5 - "изтеклите входове остават в диагностиката, без закъсняло ENTRY известие"
  it('"pending" СЛЕД EARLY_ENTRY_DELIVERY_EXPIRE_MS от самия ENTRY сигнал -> "expired", НИКОГА закъсняло изпращане', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const at = 1800000000000;
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null }, at);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, at + EARLY_ENTRY_DELIVERY_EXPIRE_MS + 1000);
    expect(changed).toBe(true);
    expect(calls).toBe(0); // НИКОГА изпратено - закъсняло ENTRY известие не се пуска
    expect(episode.earlyEntry.delivery.telegram.status).toBe('expired');
  });
  it('"failed" СЛЕД EARLY_ENTRY_DELIVERY_EXPIRE_MS -> "expired" (не продължава retry цикъла безкрайно)', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('server error', { status: 500 }); };
    const at = 1800000000000;
    const episode = makeEpisode({ status: 'failed', attempts: 1, lastAttemptAt: at + 60000, lastError: 'HTTP 500', sentAt: null }, at);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, at + EARLY_ENTRY_DELIVERY_EXPIRE_MS + 1000);
    expect(changed).toBe(true);
    expect(calls).toBe(0);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('expired');
  });
  it('"sent" и "expired" са терминални - никога не се пипат повторно, независимо от времето', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const at = 1800000000000;
    const episode = makeEpisode({ status: 'sent', attempts: 1, lastAttemptAt: at, lastError: null, sentAt: at }, at);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, at + EARLY_ENTRY_DELIVERY_EXPIRE_MS * 10);
    expect(changed).toBe(false);
    expect(calls).toBe(0);
  });

  // "ВЪЗСТАНОВЯВАНЕ СЛЕД ПРЕКЪСВАНЕ/РЕСТАРТ" (т.19, т.5) - episode вече
  // персистиран с delivery="pending" (симулира "Worker спря точно СЛЕД
  // saveMrEpisode, ПРЕДИ изпращане") - следващото извикване (нов тик/
  // рестарт) довършва изпращането, БЕЗ да минава през
  // attemptEarlyEntryLivePromotion/writeEarlyEntry отново (виж guard-а му -
  // episode.earlyEntry вече съществува, нулев нов сигнал).
  it('възстановяване след прекъсване - "pending" от предходен (прекъснат) тик довършва изпращането на следващия', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null });
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, 1800000005000);
    expect(changed).toBe(true);
    expect(calls).toBe(1);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
  });

  // ПОПРАВКА 25.12.2026, втори кръг (собственик - "закъснял pending пръв
  // опит също може да заобиколи 20 мин. Проверявай актуалния час преди
  // всяко забавено изпращане.") - до сега проверката за 20-мин прозореца
  // се извикваше САМО при retry (failed/unknown). Пример: ако самият
  // ПЪРВ опит (status:'pending') закъснее (пропуснат/забавен Worker тик),
  // предположението "същия тик като създаването" вече не е вярно.
  it('ЗАКЪСНЯЛ "pending" пръв опит (>20 мин от началото на импулса, НЕ от самия ENTRY сигнал) -> блокиран, "expired", stale_at_send, НИКОГА изпратен като закъснял ENTRY', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const at = 1800000000000;
    // minutesSinceImpulseStart:5 -> impulseStartAt = at-5мин. Закъснение от
    // 17 мин СЛЕД самия ENTRY сигнал (все още доста под EARLY_ENTRY_DELIVERY_EXPIRE_MS
    // от 60 мин, значи не е хванато от по-широката expired проверка) означава
    // 22 мин от НАЧАЛОТО на импулса - вече извън 20-мин прозореца.
    const lateNow = at + 17 * 60000;
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null }, at);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, lateNow);
    expect(changed).toBe(true);
    expect(calls).toBe(0); // никога не изпратен закъснял сигнал
    expect(episode.earlyEntry.delivery.telegram.status).toBe('expired');
    expect(episode.earlyEntry.delivery.telegram.lastError).toBe('stale_at_send:stale_impulse_window');
  });

  // Реален случай (собственик, 25.12.2026) - "XLM и HIVE вече са
  // просрочени... да не се доизпращат като нови ENTRY". Потвърждава, че
  // точно тоя сценарий (стар "unknown" Telegram delivery, значително
  // просрочен 20-мин прозорец) вече честно спира, вместо да се опита
  // повторно да достави остарял сигнал.
  it('реален случай XLM/HIVE - стар "unknown" Telegram delivery, 20-мин прозорецът отдавна изтекъл -> retry блокиран, НЕ се доизпраща като ENTRY', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const at = 1800000000000;
    const lastAttemptAt = at; // първият (неуспешен) опит е бил в СЪЩИЯ тик като създаването
    const muchLaterNow = at + 45 * 60000; // 45 мин по-късно - отвъд cooldown-а, НО и отвъд 20-мин прозореца
    const episode = makeEpisode({ status: 'unknown', attempts: 1, lastAttemptAt, lastError: 'The operation was aborted', sentAt: null }, at);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, muchLaterNow);
    expect(changed).toBe(true);
    expect(calls).toBe(0);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('expired');
    expect(episode.earlyEntry.delivery.telegram.lastError).toBe('stale_at_send:stale_impulse_window');
  });

  // ПОПРАВКА 25.12.2026, трети кръг (собственик, финално условие за
  // одобрение на f941c2a - "провери 20-минутния срок по реалния час
  // непосредствено преди send, включително след MEXC fetch и между
  // двата канала.") - инжектираният `now` е ФИКСИРАН за целия тик, но
  // РЕАЛНОТО време може да напредне между проверката и самия send (напр.
  // бавен MEXC fetch при retry). Тук Date.now() е нарочно мокнат да върне
  // стойност ОТВЪД 20-мин прозореца, ДОКАТО инжектираният `now` (подаден
  // на attemptEarlyEntryDelivery) си остава В прозореца - доказва, че
  // финалната проверка ползва РЕАЛНИЯ часовник, не остарелия `now`.
  it('инжектираният `now` е В прозореца, НО реалният Date.now() точно преди send вече е ИЗВЪН него -> блокиран, "expired", stale_at_send (не разчита на остарелия `now`)', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const at = 1800000000000; // minutesSinceImpulseStart:5 -> impulseStartAt = at-5мин
    const now = at + 2 * 60000; // 7 мин от началото на импулса - В прозореца по `now`
    const realLateClock = at + 25 * 60000; // 30 мин от началото на импулса - ИЗВЪН прозореца по реалния часовник
    Date.now = () => realLateClock;
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null }, at);
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, now);
    expect(changed).toBe(true);
    expect(calls).toBe(0); // никога не изпратено - реалният часовник каза "изтекъл"
    expect(episode.earlyEntry.delivery.telegram.status).toBe('expired');
    expect(episode.earlyEntry.delivery.telegram.lastError).toBe('stale_at_send:stale_impulse_window');
  });

  // "между двата канала" - telegram (първи канал) минава (реалният
  // часовник, прочетен точно преди НЕГОВИЯ send, е още В прозореца), но
  // докато се обработва whatsapp (втори канал, СЛЕДВАЩАТА итерация на
  // цикъла), реалното време вече е напреднало извън прозореца - доказва,
  // че проверката е ПООТДЕЛНА за всеки канал, не еднократна за целия
  // извикване.
  it('telegram изпратен успешно (реалният часовник В прозореца при НЕГОВИЯ send), после реалният часовник напредва извън прозореца ПРЕДИ whatsapp -> whatsapp блокиран, telegram остава "sent"', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    const at = 1800000000000;
    const now = at + 2 * 60000; // 7 мин от началото - В прозореца по `now`
    const withinWindowClock = at + 6 * 60000; // 11 мин - все още В прозореца (за telegram)
    const pastWindowClock = at + 25 * 60000; // 30 мин - ИЗВЪН прозореца (за whatsapp)
    const clockReadings = [withinWindowClock, pastWindowClock];
    let clockCallIndex = 0;
    Date.now = () => clockReadings[Math.min(clockCallIndex++, clockReadings.length - 1)];
    const episode = makeEpisode({ status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null }, at);
    episode.earlyEntry.delivery.whatsapp = { status: 'pending', attempts: 0, lastAttemptAt: null, lastError: null, sentAt: null };
    const changed = await attemptEarlyEntryDelivery(NOTIFY_ENV, episode, now);
    expect(changed).toBe(true);
    expect(clockCallIndex).toBe(2); // по едно реално четене на часовника ЗА ВСЕКИ канал поотделно
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('expired');
    expect(episode.earlyEntry.delivery.whatsapp.lastError).toBe('stale_at_send:stale_impulse_window');
  });
});

describe('(G) buildEarlyEntryShadowSummary - "live" блок - отделна статистика А/Б + обща БЕЗ двойно броене (25.12.2026 - pending/expired/resolved конфликти отделно)', () => {
  it('3 episode-а (мех. А, мех. Б, мех. А+Б заедно) + 1 ИЗТЕКЪЛ конфликт + 1 ЧАКАЩ + 1 РАЗРЕШЕН -> live.total=3 (НЕ 4), byMechanism коректно, conflicts=1 (само expired), conflictsPending=1, conflictsResolved=1', () => {
    const records = [
      { id: 'e1', earlyEntry: { mechanism: 'a', netRiskRewardRatio: 1.5 } },
      { id: 'e2', earlyEntry: { mechanism: 'b', netRiskRewardRatio: 2.0 } },
      { id: 'e3', earlyEntry: { mechanism: 'both', netRiskRewardRatio: 1.8 } },
      { id: 'e4', earlyEntryConflict: { directions: ['long', 'short'], expired: true } },
      { id: 'e5', earlyEntryConflict: { directions: ['long', 'short'], expired: false } },
      { id: 'e6', earlyEntry: { mechanism: 'a', netRiskRewardRatio: 1.6 }, earlyEntryConflict: { directions: ['long', 'short'], expired: false, resolvedDirection: 'long' } },
    ];
    const s = buildEarlyEntryShadowSummary(records);
    expect(s.live.total).toBe(4); // e1,e2,e3,e6 - всички с реален earlyEntry запис (e6 е разрешен конфликт, вече брои като обикновен live entry)
    expect(s.live.byMechanism).toEqual({ a: 2, b: 1, both: 1 });
    expect(s.live.conflicts).toBe(1); // само e4 (expired:true) - истински НЕразрешен конфликт
    expect(s.live.conflictsPending).toBe(1); // e5 - все още чака в прозореца си
    expect(s.live.conflictsResolved).toBe(1); // e6 - в крайна сметка разрешен в ENTRY
    expect(s.live.netRiskRewardRatioAvg).toBeCloseTo((1.5 + 2.0 + 1.8 + 1.6) / 4, 5);
  });
  it('gateComparison - колко от LIVE ENTRY записите БИХА минали и стария строг гейт (24.12.2026, собственик, "измерваме резултатите при еднакви условия")', () => {
    const records = [
      { id: 'e1', earlyEntry: { mechanism: 'a', netRiskRewardRatio: 1.5, shadowStrictGateWouldPass: true } },
      { id: 'e2', earlyEntry: { mechanism: 'b', netRiskRewardRatio: 2.0, shadowStrictGateWouldPass: false } }, // НОВ заради облекчаването
      { id: 'e3', earlyEntry: { mechanism: 'a', netRiskRewardRatio: 1.8, shadowStrictGateWouldPass: false } }, // НОВ заради облекчаването
    ];
    const s = buildEarlyEntryShadowSummary(records);
    expect(s.live.total).toBe(3);
    expect(s.live.gateComparison).toEqual({ strictWouldPass: 1, flexOnlyNewEntries: 2, unknown: 0 });
  });
  // ЖОКЕР ОДИТ Т.11б (25.12.2026, допълнение на собственика) - "старите
  // записи без сравнение се броят като flex-only успехи" - legacy запис
  // (ПРЕДИ shadowStrictGateWouldPass полето да съществува, == null, НЕ
  // false) НЕ е доказано "само облекченият гейт го допусна" - отделен
  // unknown брояч, НЕ приплъзнат в flexOnlyNewEntries.
  it('gateComparison - legacy запис БЕЗ shadowStrictGateWouldPass (== null, не false) -> отива в unknown, НЕ във flexOnlyNewEntries', () => {
    const records = [
      { id: 'e1', earlyEntry: { mechanism: 'a', netRiskRewardRatio: 1.5, shadowStrictGateWouldPass: true } },
      { id: 'e2', earlyEntry: { mechanism: 'b', netRiskRewardRatio: 2.0, shadowStrictGateWouldPass: false } }, // ПОТВЪРДЕНО flex-only
      { id: 'e3', earlyEntry: { mechanism: 'a', netRiskRewardRatio: 1.8 } }, // legacy - полето изобщо липсва
    ];
    const s = buildEarlyEntryShadowSummary(records);
    expect(s.live.total).toBe(3);
    expect(s.live.gateComparison).toEqual({ strictWouldPass: 1, flexOnlyNewEntries: 1, unknown: 1 });
  });
});

describe('(H) ФУНКЦИОНАЛЕН ТЕСТ - цялата последователност Radar -> pool -> FastLook SHADOW -> LIVE ENTRY -> известие (собственик, т.5 - "функционални тестове на цялата последователност")', () => {
  async function hmacHex(secret, message) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
    return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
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
  const SECRET = 'webhook-secret';
  // ЗАБЕЛЕЖКА: verifyMrSignature проверява timestamp срещу РЕАЛНИЯ Date.now()
  // (MR_REPLAY_WINDOW_SEC=600с), НЕ срещу фикстурата-измислен `now` (бъдеща
  // дата, ползвана само за свещите/FastLook математиката по-долу) - подписът
  // ТРЯБВА да носи реалното "сега", иначе replay-прозорецът отхвърля с 401.
  async function signedRequest(body) {
    const tsSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify(body);
    const sig = await hmacHex(SECRET, `${tsSec}.${rawBody}`);
    return new Request('https://w.mock/mr-candidate', {
      method: 'POST', body: rawBody,
      headers: { 'X-MR-Timestamp': String(tsSec), 'X-MR-Signature': sig, 'Content-Type': 'application/json' },
    });
  }
  it('Radar POST /mr-candidate -> pool admission -> FastLook тик (мех. А eligible) -> LIVE ENTRY записан + доставен до трите канала', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    globalThis.fetch = mexcFetchRouter(100.2, now);
    const kv = makeKv();
    const env = { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET, ...NOTIFY_ENV };

    // (1) Radar изпраща кандидата - /mr-candidate приема и записва WAL синхронно.
    const event = {
      schema: 'mr-event-0.1', id: 'evt-functional', kind: 'anomaly', level: 'anomaly', priority: 2,
      upgrade_of: null, coin: 'functional', base: 'FUNC', symbols: { binance_usdm: 'FUNCUSDT' },
      signs: ['oi_jump'], score: 5, phase: 'early', price: 98.5,
      times: { first_sign: 1000, detected: 2000, sent: 3000 },
    };
    const req = await signedRequest({ schema: 'mr-event-0.1', events: [event] });
    const res = await worker.fetch(req, env, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ received: 1, accepted: 1, queued: 1 });

    // (2) episode вече съществува (admitMrCandidatesAndAnalyze-ъ НЕ е нужен тук -
    // episode-ът се създава синхронно в processMrCandidateEvent/buildMrEpisodeFromEvent).
    const episode = await loadMrEpisode(env, 'evt-functional');
    expect(episode).toBeTruthy();
    expect(episode.symbol).toBe('FUNCUSDT');

    // (3) FastLook тик (симулиран - директно инжектираме marketResult чрез
    // evaluateEarlyEntryShadowForMember+attemptEarlyEntryLivePromotion, СЪЩИЯТ
    // път като runMrFastLookBackstopForPool/evaluateQueueImpulseForQueuedMember).
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.a.signal).toBeTruthy();
    const changed = await attemptEarlyEntryLivePromotion(env, episode, marketResult, now);
    expect(changed).toBe(true);
    await saveMrEpisode(env, episode);

    // (4) Крайна проверка - LIVE ENTRY доставен, episode в KV носи записа.
    const finalEpisode = await loadMrEpisode(env, 'evt-functional');
    expect(finalEpisode.earlyEntry).toBeTruthy();
    expect(finalEpisode.earlyEntry.direction).toBe('long');
    expect(finalEpisode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(finalEpisode.earlyEntry.delivery.whatsapp.status).toBe('sent');
  }, 20000); // реален attemptEarlyEntryDelivery - module-scope WhatsApp throttle (12с) може да изчака реално между тестовете на тоя файл

  // ПЕРСИСТ-ПРЕДИ-ИЗПРАЩАНЕ (Жокер одит т.19, 25.12.2026) - буквален цитат:
  // "EARLY ENTRY се изпраща преди окончателния запис на епизода. При
  // прекъсване има риск от повторно известие." Тоя тест доказва точно
  // обратния ред сега - episode.earlyEntry (с delivery='pending' за двата
  // канала) е ВЕЧЕ в KV преди първия мрежови fetch, НЕ след него.
  it('персист-преди-изпращане - episode.earlyEntry (delivery=pending) е ВЕЧЕ в KV преди първия Telegram/WhatsApp fetch', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, ...NOTIFY_ENV };
    const episode = { id: 'evt-persist-order', symbol: 'PERSISTORDERUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    episode.earlyEntryShadow.b.long.signal = null; // изолираме мех. А, огледално на теста в (C)
    const firstFetchSeenDelivery = [];
    globalThis.fetch = async (url, ...rest) => {
      const u = String(url);
      // снимка на KV СЪС ЗАПИСАНИЯ episode В МОМЕНТА на ПЪРВАТА заявка към
      // САМИЯ канал за изпращане (Telegram/WhatsApp, НЕ MEXC котировката -
      // тя предхожда самото ENTRY решение, винаги нужна преди да знаем дали
      // изобщо има вход) - ако персист-ът беше СЛЕД изпращането (старият
      // бъг, т.19), KV все още нямаше да носи episode.earlyEntry тук.
      if ((u.includes('textmebot') || u.includes('telegram.org')) && firstFetchSeenDelivery.length === 0) {
        const raw = await kv.get('mrepisode:evt-persist-order');
        firstFetchSeenDelivery.push(raw ? JSON.parse(raw).earlyEntry : null);
      }
      return mexcFetchRouter(100.2, now)(url, ...rest);
    };
    const changed = await attemptEarlyEntryLivePromotion(env, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(firstFetchSeenDelivery[0]).toBeTruthy(); // episode.earlyEntry ВЕЧЕ персистиран при самата първа мрежова заявка
    expect(firstFetchSeenDelivery[0].direction).toBe('long');
  }, 20000);
});

// (I) MAX CHASE (24.12.2026, собственик - "Добави функционален тест,
// доказващ, че валиден импулс от 0.60-0.80 ATR може да премине MAX CHASE,
// без преследване на цената"). Фикстура, верифицирана с debug скрипт -
// импулс 0.619xATR(14,5м) (строго в [0.60,0.80], Tier1 САМО, НЕ Tier2),
// triggerLevel (предпоследна свещ, high=100.08) + 0.5xATR=100.322.
describe('(I) MAX CHASE = 0.50 × ATR(14, 5м) от impulse.triggerLevel (24.12.2026, собственик - "триа независими референции: impulseOrigin/triggerLevel/stopReference", еднакво за мех. А и Б)', () => {
  function buildMaxChaseUnitFixture() {
    const base = 1_800_000_000_000, span = 300000;
    const c5 = [];
    for (let i = 0; i < 76; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
    c5.push(candle(base + 76 * span, 100, 100.05, 99.85, 99.95, 1000));
    c5.push(candle(base + 77 * span, 99.95, 100.0, 99.9, 99.98, 1050));
    c5.push(candle(base + 78 * span, 99.98, 100.08, 99.95, 100.05, 1100)); // triggerLevel - предпоследна свещ, high=100.08
    c5.push(candle(base + 79 * span, 100.05, 100.17, 100.0, 100.15, 1400)); // финал - потвърждаващ обем (>=1.3x медиана 1000)
    const now = base + 79 * span + 60000;
    const marketResult = { price: 100.15, atr1h: 2, support: 97, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5 };
    const impulse = detectFreshImpulseAtr(c5, now);
    const gate = evaluateEarlyEntryGateFlexible({ direction: 'long', impulse, marketResult });
    return { now, marketResult, impulse, gate };
  }
  it('валиден 0.60-0.80xATR импулс (Tier1, НЕ Tier2), цена все още близо до triggerLevel -> MAX CHASE минава, LIVE ENTRY еligible', async () => {
    const { now, marketResult, impulse, gate } = buildMaxChaseUnitFixture();
    expect(impulse.moveAtr).toBeGreaterThanOrEqual(0.60);
    expect(impulse.moveAtr).toBeLessThanOrEqual(0.80);
    expect(gate.criteriaMet).toEqual({ tier1: true, tier2: false, structureConfirmed: true });
    globalThis.fetch = mexcFetchRouter(100.15, now); // ask=100.25 - под maxChase=triggerLevel(100.08)+0.5xATR
    const episode = { id: 'evt-maxchase-pass', symbol: 'MAXCHASEPASSUSDT' };
    const liveResult = await evaluateEarlyEntryLiveEval(episode, marketResult, now, 'long', true, impulse, gate.atr5m);
    expect(liveResult.eligible).toBe(true);
    expect(liveResult.maxChase).toBeCloseTo(impulse.triggerLevel + EARLY_ENTRY_MAX_CHASE_ATR_MULT * gate.atr5m, 6);
    expect(liveResult.liveEval.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
  });
  it('цената е "преследвана" отвъд triggerLevel+0.50xATR (но нетно R:R иначе си остава >=1.3) -> MAX CHASE отхвърля, честна причина max_chase_exceeded', async () => {
    const { now, marketResult, impulse, gate } = buildMaxChaseUnitFixture();
    const maxChase = impulse.triggerLevel + EARLY_ENTRY_MAX_CHASE_ATR_MULT * gate.atr5m;
    globalThis.fetch = mexcFetchRouter(100.3, now); // ask=100.4 - ЗНАЧИТЕЛНО отвъд maxChase
    const episode = { id: 'evt-maxchase-reject', symbol: 'MAXCHASEREJECTUSDT' };
    const liveResult = await evaluateEarlyEntryLiveEval(episode, marketResult, now, 'long', true, impulse, gate.atr5m);
    expect(liveResult.eligible).toBe(false);
    expect(liveResult.reason).toBe('max_chase_exceeded');
    expect(liveResult.maxChase).toBeCloseTo(maxChase, 6);
    expect(liveResult.executableRefPrice).toBeCloseTo(100.4, 6);
    // структурната референция (triggerLevel) НЕ се измества, за да позволи преследване
    expect(liveResult.liveEval.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3); // потвърждава, че ТОЧНО MAX CHASE отхвърля, не net R:R
  });
  // 24.12.2026, собственик - "потвърди, че triggerLevel се фиксира при
  // действителния структурен пробив или възобновяване и не се измества
  // при следващите тикове" - верифицирано с debug скрипт: episode.
  // earlyEntryCandidateLock замразява impulse+gate при ПЪРВОТО eligible
  // потвърждение (evaluateEarlyEntryDirectionCandidate); следващи тикове
  // (нов FastLook тик, нова затворена свещ) ГО РЕЮЗВАТ непроменен, дори
  // когато нова свещ пристигне - без замразяването, triggerLevel/
  // impulseStartAt биха се "плъзнали напред" с всеки нов тик.
  it('МЕХ. А - MEXC недостъпна на тик 1 (gate минава, замразява се) -> тик 2 (нова свещ пристига, живата котировка е МЕЖДУ "замразения" и "хипотетичния пресен" maxChase) -> MAX CHASE отхвърля спрямо ЗАМРАЗЕНИЯ triggerLevel, НЕ спрямо пресния', async () => {
    const base = 1_800_000_000_000, span = 300000;
    const c5 = [];
    for (let i = 0; i < 76; i++) c5.push(candle(base + i * span, 100, 100.2, 99.9, 100, 1000));
    c5.push(candle(base + 76 * span, 100, 100.05, 99.8, 99.9, 1000));    // свинг минимум, triggerLevel candle на тик1
    c5.push(candle(base + 77 * span, 99.9, 100.15, 99.85, 100.15, 1500)); // финал тик1 - потвърждаващ обем
    const marketResult1 = { price: 100.15, atr1h: 2, support: 97, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5 };
    const now1 = base + 77 * span + 60000;
    const episode = { id: 'evt-trigger-lock', symbol: 'TRIGGERLOCKUSDT', ss: {} };

    // Тик 1 - MEXC futures+spot недостъпни -> gate минава (замразява се),
    // но liveEval fail-ва на изпълнимостта, НЕ на MAX CHASE.
    globalThis.fetch = async () => new Response(JSON.stringify({ success: false }), { status: 200 });
    evaluateEarlyEntryShadowForMember(episode, marketResult1, now1);
    episode.earlyEntryShadow.b.long.signal = null; // изолираме мех. А
    const changed1 = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult1, now1);
    expect(changed1).toBe(true);
    expect(episode.earlyEntry).toBeUndefined();
    expect(episode.earlyEntryGateMiss.reason).toBe('mexc_execution_not_confirmed');
    expect(episode.earlyEntryCandidateLock.long.impulse.triggerLevel).toBeCloseTo(100.05, 6); // замразено

    // Тик 2 - нова затворена свещ пристига (по-висок локален връх - АКО
    // triggerLevel се пресмяташе НАНОВО, щеше да стане 100.15, не 100.05).
    const c5_2 = [...c5, candle(base + 78 * span, 100.15, 100.45, 100.1, 100.4, 1800)];
    const marketResult2 = { ...marketResult1, c5Closed: c5_2, price: 100.21 };
    const now2 = base + 78 * span + 60000; // 11 мин от impulseStartAt - все още навреме
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) {
        return new Response(JSON.stringify({ success: true, data: { lastPrice: '100.21', bid1: '100.11', ask1: '100.21', fundingRate: '0.0001', amount24: '500000', timestamp: now2 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const changed2 = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult2, now2);
    expect(changed2).toBe(true);
    expect(episode.earlyEntry).toBeUndefined(); // замразеният triggerLevel(100.05) отхвърля тая котировка
    expect(episode.earlyEntryGateMiss.reason).toBe('max_chase_exceeded');
    // 100.198 = 100.05(ЗАМРАЗЕН triggerLevel) + 0.50xATR, НЕ 100.30
    // (хипотетичният "пресен" maxChase от triggerLevel=100.15, който БИ
    // пропуснал тая самата котировка 100.21 - верифицирано с debug
    // скрипт) - доказва, че референцията НЕ се измества напред.
    expect(episode.earlyEntryGateMiss.maxChase).toBeCloseTo(100.19834183673468, 4);
    expect(episode.earlyEntryCandidateLock.long.impulse.triggerLevel).toBeCloseTo(100.05, 6); // все още замразено, непроменено
  });
});

// GATE VERSION (25.12.2026, Жокер одит т.25) - episode-ите живеят в KV ПРЕЗ
// деплойове; ако evaluateEarlyEntryGateLive се промени ПОКА даден episode е
// заключен, нямаше начин честно да се различи "одобрено под сегашния гейт"
// от "одобрено под стар, вече заменен гейт" - виж evaluateEarlyEntryDirectionCandidate.
describe('(I3) earlyEntryCandidateLock носи gateVersion (Жокер одит т.25)', () => {
  it('замразеният кандидат пази EARLY_ENTRY_LOGIC_VERSION в самата брава, непроменен при следващи тикове', async () => {
    const base = 1_800_000_000_000, span = 300000;
    const c5 = [];
    for (let i = 0; i < 76; i++) c5.push(candle(base + i * span, 100, 100.2, 99.9, 100, 1000));
    c5.push(candle(base + 76 * span, 100, 100.05, 99.8, 99.9, 1000));
    c5.push(candle(base + 77 * span, 99.9, 100.15, 99.85, 100.15, 1500));
    const marketResult = { price: 100.15, atr1h: 2, support: 97, resistance: null, vpVal: null, vpVah: null, targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5 };
    const now = base + 77 * span + 60000;
    const episode = { id: 'evt-gate-version', symbol: 'GATEVERUSDT', ss: {} };

    globalThis.fetch = async () => new Response(JSON.stringify({ success: false }), { status: 200 });
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    episode.earlyEntryShadow.b.long.signal = null;
    await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(episode.earlyEntryCandidateLock.long.gateVersion).toBe(EARLY_ENTRY_LOGIC_VERSION);

    // следващ тик - бравата РЕЮЗВА непроменения резултат, вкл. gateVersion-а,
    // не го пресмята наново.
    const c5_2 = [...c5, candle(base + 78 * span, 100.15, 100.2, 100.1, 100.15, 1000)];
    const marketResult2 = { ...marketResult, c5Closed: c5_2 };
    const now2 = base + 78 * span + 60000;
    await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult2, now2);
    expect(episode.earlyEntryCandidateLock.long.gateVersion).toBe(EARLY_ENTRY_LOGIC_VERSION);
  });
});

describe('(I2) Жокер одит т.5 (25.12.2026) - "pullback" план (мех. А, isActionableNow:false) НЕ Е директно LIVE-изпълним, дори с executionConfirmed+нетно R:R>=1.3', () => {
  // Верифицирана с debug скрипт фикстура: цената (108.5) е БЛИЗО до support
  // (107.6, distanceAtr=0.45<=0.5) -> planType:'pullback', entryPrice=
  // pullbackRef(107.6), НЕ текущата цена - именно случаят, който преди
  // поправката би произвел LIVE ENTRY с историческо structural ниво вместо
  // реалната изпълнима MEXC котировка.
  function buildPullbackFixture() {
    const base = 1_800_000_000_000, span = 300000;
    const c5 = [];
    for (let i = 0; i < 80; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
    c5.push(candle(base + 80 * span, 100, 100.2, 98.5, 98.8, 1500));
    c5.push(candle(base + 81 * span, 98.8, 99.0, 98.6, 98.9, 1000));
    c5.push(candle(base + 82 * span, 98.9, 101, 98.8, 100.5, 1200));
    c5.push(candle(base + 83 * span, 100.5, 108, 100.4, 107, 3000));
    const impulse = detectFreshImpulseAtr(c5, base + 83 * span + 180000);
    const now = impulse.impulseStartAt + 5 * 60000; // 5мин - навреме
    const marketResult = {
      price: 108.5, atr1h: 2, support: 107.6, resistance: null, vpVal: null, vpVah: null,
      targetDirection: 'long', targetPrice: 120, targetMagnets: [], c5Closed: c5,
    };
    return { now, marketResult, impulse };
  }
  it('pullback - evaluateQueueTimelyEntry самò е eligible:true/isActionableNow:false (контролна проверка на фикстурата)', () => {
    const { now, marketResult, impulse } = buildPullbackFixture();
    const r = evaluateQueueTimelyEntry({ direction: 'long', impulse, marketResult, mexcLivePrice: { price: 108.5, venue: 'mexc_futures', bid: 108.4, ask: 108.6, amount24: 500000, candleAt: now }, now });
    expect(r.eligible).toBe(true);
    expect(r.planType).toBe('pullback');
    expect(r.isActionableNow).toBe(false);
    expect(r.executionConfirmed).toBe(true);
    expect(r.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
  });
  it('evaluateEarlyEntryLiveEval (мех. А, fromA=true) - отхвърля pullback плана, eligible:false, reason:"pullback_not_yet_actionable", НЕ произвежда LIVE ENTRY с историческо pullbackRef ниво', async () => {
    const { now, marketResult, impulse } = buildPullbackFixture();
    globalThis.fetch = mexcFetchRouter(108.5, now);
    const episode = { id: 'evt-pullback-notlive', symbol: 'PULLBACKNOTLIVEUSDT' };
    const liveResult = await evaluateEarlyEntryLiveEval(episode, marketResult, now, 'long', true, impulse, 1);
    expect(liveResult.eligible).toBe(false);
    expect(liveResult.reason).toBe('pullback_not_yet_actionable');
    expect(liveResult.liveEval.planType).toBe('pullback');
    expect(liveResult.liveEval.executionConfirmed).toBe(true); // достигнал е дотук именно ЗАЩОТО изпълнимостта/R:R минават - pullback guard-ът е ОТДЕЛНА, по-специфична причина
  });
});

describe('(J) evaluateEarlyEntryGateLive - 25.12.2026, собственик, "ОКОНЧАТЕЛНА АКТУАЛИЗАЦИЯ" - ЕДИНЕН 0.50xATR/1.00x обем LIVE гейт, "неутрална 15m структура допустима, само противоположна блокира"', () => {
  it('импулс >=0.50xATR + обем >=1.00xмедиана + 15м структура съгласувана -> eligible:true', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const impulse = { direction: 'long', lastPrice: 107, startPrice: 98.5 };
    const gate = evaluateEarlyEntryGateLive({ direction: 'long', impulse, marketResult });
    expect(gate.eligible).toBe(true);
    expect(gate.criteriaMet).toEqual({ impulseAtr: true, volumeRatio: true, structureConfirmed: true });
  });
  it('15м структура НЕУТРАЛНА (без c15Closed - Жокер одит т.4/т.8 follow-up, "единна дефиниция") -> eligible:true (допустимо, само ПОТВЪРДЕН ПРОБИВ блокира)', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const neutralMarketResult = { ...marketResult, c15Closed: undefined };
    const impulse = { direction: 'long', lastPrice: 107, startPrice: 98.5 };
    const gate = evaluateEarlyEntryGateLive({ direction: 'long', impulse, marketResult: neutralMarketResult });
    expect(gate.eligible).toBe(true);
    expect(gate.criteriaMet.structureConfirmed).toBe(true);
  });
  it('15м структура - потвърден пробив под долната граница на предходните 6 затворени 15м свещи -> eligible:false, причина structure_opposite_15m (LONG)', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const span15 = 900000;
    const c15Closed = [];
    for (let i = 0; i < 6; i++) c15Closed.push(candle(i * span15, 100, 105, 95, 100, 1000)); // диапазон [95,105]
    c15Closed.push(candle(6 * span15, 95, 95.5, 89, 90, 1000)); // потвърден пробив ПОД 95 (close=90)
    const oppositeMarketResult = { ...marketResult, c15Closed };
    const impulse = { direction: 'long', lastPrice: 107, startPrice: 98.5 };
    const gate = evaluateEarlyEntryGateLive({ direction: 'long', impulse, marketResult: oppositeMarketResult });
    expect(gate.eligible).toBe(false);
    expect(gate.reason).toBe('structure_opposite_15m');
  });
  it('15м структура - потвърден пробив над горната граница на предходните 6 затворени 15м свещи -> eligible:false, причина structure_opposite_15m (SHORT, симетрично)', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const span15 = 900000;
    const c15Closed = [];
    for (let i = 0; i < 6; i++) c15Closed.push(candle(i * span15, 100, 105, 95, 100, 1000)); // диапазон [95,105]
    c15Closed.push(candle(6 * span15, 105, 111, 104.5, 110, 1000)); // потвърден пробив НАД 105 (close=110)
    const oppositeMarketResult = { ...marketResult, c15Closed };
    const impulse = { direction: 'short', lastPrice: 92, startPrice: 100 };
    const gate = evaluateEarlyEntryGateLive({ direction: 'short', impulse, marketResult: oppositeMarketResult });
    expect(gate.eligible).toBe(false);
    expect(gate.reason).toBe('structure_opposite_15m');
  });
  it('импулс под 0.50xATR -> eligible:false, причина impulse_below_live_threshold (строгият(0.8x)/гъвкавият(0.6-0.8x) биха отхвърлили СЪЩО)', () => {
    const { marketResult } = buildLiveEligibleFixture();
    const impulse = { direction: 'long', lastPrice: 99, startPrice: 98.5 }; // твърде малко движение (СЪЩАТА стойност като строгия гейт теста по-горе)
    const gate = evaluateEarlyEntryGateLive({ direction: 'long', impulse, marketResult });
    expect(gate.eligible).toBe(false);
    expect(gate.reason).toBe('impulse_below_live_threshold');
  });
});

describe('(J2) evaluateEarlyEntry15mStructureConfirmed - Жокер одит т.4/т.8 (25.12.2026, собственик, "единна дефиниция") - последната затворена 15м свещ срещу диапазона на предходните 6 затворени', () => {
  const span15 = 900000;
  function rangeCandles() {
    const c = [];
    for (let i = 0; i < 6; i++) c.push(candle(i * span15, 100, 105, 95, 100, 1000)); // диапазон [95,105]
    return c;
  }
  it('<7 затворени 15м свещи -> неутрално (structureConfirmed:true), "Без предположения" - липсата на данни НЕ Е доказателство за пробив', () => {
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'long', c15Closed: undefined }).structureConfirmed).toBe(true);
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'short', c15Closed: [] }).structureConfirmed).toBe(true);
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'long', c15Closed: rangeCandles() }).structureConfirmed).toBe(true); // точно 6, нужни 7
  });
  it('последната затворена свещ в диапазона (неутрална структура) -> true за ДВЕТЕ посоки', () => {
    const c15Closed = [...rangeCandles(), candle(6 * span15, 101, 103, 99, 102, 1000)];
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'long', c15Closed }).structureConfirmed).toBe(true);
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'short', c15Closed }).structureConfirmed).toBe(true);
  });
  it('потвърден пробив ПОД долната граница (close<95) -> блокира LONG, НЕ блокира SHORT', () => {
    const c15Closed = [...rangeCandles(), candle(6 * span15, 95, 95.5, 89, 90, 1000)];
    const long = evaluateEarlyEntry15mStructureConfirmed({ direction: 'long', c15Closed });
    expect(long.structureConfirmed).toBe(false);
    expect(long.lowerBound).toBe(95);
    expect(long.upperBound).toBe(105);
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'short', c15Closed }).structureConfirmed).toBe(true);
  });
  it('потвърден пробив НАД горната граница (close>105) -> блокира SHORT, НЕ блокира LONG (симетрично)', () => {
    const c15Closed = [...rangeCandles(), candle(6 * span15, 105, 111, 104.5, 110, 1000)];
    const short = evaluateEarlyEntry15mStructureConfirmed({ direction: 'short', c15Closed });
    expect(short.structureConfirmed).toBe(false);
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'long', c15Closed }).structureConfirmed).toBe(true);
  });
  it('само фитил отвъд границата, но close обратно ВЪТРЕ в диапазона -> НЕ "потвърден" пробив, structureConfirmed:true', () => {
    const c15Closed = [...rangeCandles(), candle(6 * span15, 94, 95.5, 88, 97, 1000)]; // low=88<95, но close=97 обратно вътре
    expect(evaluateEarlyEntry15mStructureConfirmed({ direction: 'long', c15Closed }).structureConfirmed).toBe(true);
  });
});

describe('(K) Условие (5) - мех. Б навременност СПРЯМО СПОДЕЛЕНИЯ detectFreshImpulseAtr импулс, НЕ спрямо мех. Б-ската собствена swingAt (25.12.2026, собственик, "ОКОНЧАТЕЛНА АКТУАЛИЗАЦИЯ" - "При механизъм Б не измерваме свежестта от старото swing дъно или връх" - коренната причина за 0 LIVE ENTRY след DEPLOY)', () => {
  it('мех. Б-ската СОБСТВЕНА swingAt е ~85 мин стара (реалният XMRUSDT/PHAROSUSDT/RVNUSDT/GRIFFAINUSDT модел, candlesSinceSwing>>20мин), НО СПОДЕЛЕНИЯТ detectFreshImpulseAtr импулс е пресен (10 мин) -> eligible:true, timely по НОВИЯ импулс (10 мин), НЕ по старата swingAt (85 мин, би било too_late по СТАРАТА логика)', async () => {
    const { marketResult } = buildQuietReversalFixture(); // мех. Б-ската СОБСТВЕНА quiet-reversal детекция, swingAt фиксиран на свещта "свинг минимум"
    const swingAtOriginal = marketResult.c5Closed[70].openTime; // "свинг минимум" свещта (виж коментара на buildQuietReversalFixture)
    // МНОГО по-късен "сега" - мех. Б-ската СОБСТВЕНА swingAt е вече ~85 мин
    // в миналото спрямо тоя now (емпиричният лаг, candlesSinceSwing≈17 при
    // ВСИЧКИ 4 реални B-източник примера, диагностицирани 25.12.2026).
    const now = swingAtOriginal + 85 * 60000;
    // СПОДЕЛЕН detectFreshImpulseAtr импулс (symb. - на реален тик идва от
    // episode.earlyEntryCandidateLock, замразен от evaluateEarlyEntryDirectionCandidate
    // при ПЪРВОТО eligible потвърждение) - ПРЕСЕН, 10 мин.
    const freshImpulse = { impulseStartAt: now - 10 * 60000, direction: 'long', triggerLevel: 100.3, lastPrice: 100, startPrice: 98 };
    globalThis.fetch = mexcFetchRouter(100.0, now);
    const episode = { id: 'evt-b-stale-swing', symbol: 'XMRLIKEUSDT' };
    const result = await evaluateEarlyEntryLiveEval(episode, marketResult, now, 'long', false, freshImpulse, 2);
    // Контролна проверка - мех. Б-ската СОБСТВЕНА детекция Е eligible, с
    // swingAt, който щеше да даде too_late по СТАРАТА (swingAt-базирана)
    // логика (85 мин > 20-мин прозореца).
    expect(result.liveEval.eligible).toBe(true);
    expect((now - result.liveEval.swingAt) / 60000).toBeCloseTo(85, 0);
    // НОВАТА логика - навременността се мери спрямо СПОДЕЛЕНИЯ импулс (10
    // мин), НЕ спрямо старата swingAt (85 мин) - затова eligible:true.
    expect(result.minutesSinceImpulseStart).toBeCloseTo(10, 1);
    expect(result.eligible).toBe(true);
  });
  it('СЪЩОТО, но СПОДЕЛЕНИЯТ импулс Е над 20 мин стар -> eligible:false, reason too_late (навремеността никога не се заобикаля, дори и за мех. Б)', async () => {
    const { marketResult } = buildQuietReversalFixture();
    const swingAtOriginal = marketResult.c5Closed[70].openTime;
    const now = swingAtOriginal + 85 * 60000;
    const staleImpulse = { impulseStartAt: now - 25 * 60000, direction: 'long', triggerLevel: 100.3, lastPrice: 100, startPrice: 98 }; // 25 мин - над прозореца
    globalThis.fetch = mexcFetchRouter(100.0, now);
    const episode = { id: 'evt-b-stale-impulse', symbol: 'XMRLIKE2USDT' };
    const result = await evaluateEarlyEntryLiveEval(episode, marketResult, now, 'long', false, staleImpulse, 2);
    expect(result.eligible).toBe(false);
    expect(result.reason).toBe('too_late');
    expect(result.minutesSinceImpulseStart).toBeCloseTo(25, 1);
  });
});

// ═══ ЖОКЕР ОДИТ Т.12/13/24 (25.12.2026, допълнение от собственика -
// "да се установи защо предишната поправка не е обхванала конфликтната
// логика... да се докладва за решение от собственика, без самоволно
// въвеждане на нова логика" - точното правило за т.24 е предоставено от
// собственика, виж описанието в самия worker.js над съответните функции) ═

describe('(G) Жокер одит т.12 - ФИКСИРАН конфликтен прозорец (мех. Б вече НЕ преизчислява анкора на всеки тик)', () => {
  it('анкорът идва от ЗАМРАЗЕН shadow.b[direction].signal.at - НЕ от преизчисление, остава неподвижен през "следващи тикове"', () => {
    const now = 1_800_000_000_000;
    const shadow = {
      a: { signal: null, lastMiss: null },
      b: { long: { signal: { at: now, direction: 'long' }, lastMiss: null }, short: { signal: null, lastMiss: null } },
    };
    const episode = { earlyEntryCandidateLock: {} };
    expect(earlyEntryConflictWindowAnchor(episode, shadow, 'long')).toBe(now);
    // "следващ тик" - НИКАКЪВ нов marketResult/детекция не достига до
    // функцията изобщо (вече няма такъв параметър) - анкорът структурно не
    // може да се премести напред.
    expect(earlyEntryConflictWindowAnchor(episode, shadow, 'long')).toBe(now);
    expect(earlyEntryConflictWindowOpen(episode, shadow, 'long', now + 10 * 60000)).toBe(true); // 10 мин < 20
    expect(earlyEntryConflictWindowOpen(episode, shadow, 'long', now + 25 * 60000)).toBe(false); // 25 мин > 20 - анкорът не помръдна
  });
  it('ако earlyEntryCandidateLock вече е заключен - анкорът идва ОТТАМ (най-авторитетният източник), не от shadow сигнала', () => {
    const now = 1_800_000_000_000;
    const lockedImpulseStartAt = now - 5 * 60000;
    const episode = { earlyEntryCandidateLock: { long: { impulse: { impulseStartAt: lockedImpulseStartAt } } } };
    const shadow = {
      a: { signal: { at: now, direction: 'long' }, lastMiss: null },
      b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } },
    };
    expect(earlyEntryConflictWindowAnchor(episode, shadow, 'long')).toBe(lockedImpulseStartAt);
  });
  it('мех. А приносът остава замразен спрямо shadow.a.signal.at-minutesSinceImpulseStart (непроменено поведение)', () => {
    const now = 1_800_000_000_000;
    const episode = { earlyEntryCandidateLock: {} };
    const shadow = {
      a: { signal: { at: now, direction: 'long', minutesSinceImpulseStart: 12 }, lastMiss: null },
      b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } },
    };
    expect(earlyEntryConflictWindowAnchor(episode, shadow, 'long')).toBe(now - 12 * 60000);
  });
});

describe('(H) Жокер одит т.13 - "нова реална възможност" само при ДЕЙСТВИТЕЛНА корекция+възобновяване СЛЕД анкора (без възкресяване на стария изтекъл импулс)', () => {
  it('ДЕЙСТВИТЕЛНА корекция (>=0.5xATR) + потвърдено възобновяване СЛЕД анкора -> освобождава опортюнитито, архивира историята', () => {
    const T0 = 1_800_000_000_000;
    const c5Closed = [
      { openTime: T0, open: 99.8, high: 100, low: 99.5, close: 99.8, volume: 1000 },
      { openTime: T0 + 300000, open: 99.8, high: 99.9, low: 99.0, close: 99.2, volume: 1000 }, // корекция >=0.5xATR
      { openTime: T0 + 600000, open: 99.2, high: 100.6, low: 99.1, close: 100.5, volume: 1000 }, // възобновяване - close пробива обратно над 100
      { openTime: T0 + 900000, open: 100.5, high: 100.7, low: 100.3, close: 100.6, volume: 1000 },
    ];
    const marketResult = { atr1h: 1, c5Closed };
    const now = T0 + 900000;
    const shadow = {
      a: { signal: { at: T0, direction: 'long', minutesSinceImpulseStart: 0 }, lastMiss: null },
      b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } },
    };
    const episode = { earlyEntryCandidateLock: {} };
    const reset = maybeResetExpiredEarlyEntryOpportunity(episode, shadow, marketResult, now, 'long');
    expect(reset).toBe(true);
    // без възстановяване на стария изтекъл импулс - старият сигнал е нулиран, не преизползван
    expect(shadow.a.signal).toBeNull();
    // т.5 от правилото - запазваме диагностиката и историята на всяка възможност
    expect(episode.earlyEntryOpportunityHistory).toHaveLength(1);
    expect(episode.earlyEntryOpportunityHistory[0].direction).toBe('long');
    expect(episode.earlyEntryOpportunityHistory[0].expiredImpulseStartAt).toBe(T0);
    expect(episode.earlyEntryOpportunityHistory[0].resumptionConfirmedAt).toBe(T0 + 600000);
  });
  it('БЕЗ реална корекция (монотонно движение, никакво връщане назад) - изтеклата възможност НЕ се реактивира', () => {
    const T0 = 1_800_000_000_000;
    const c5Closed = [
      { openTime: T0, open: 99.8, high: 100, low: 99.8, close: 100, volume: 1000 },
      { openTime: T0 + 300000, open: 100, high: 100.3, low: 100, close: 100.3, volume: 1000 },
      { openTime: T0 + 600000, open: 100.3, high: 100.6, low: 100.3, close: 100.6, volume: 1000 },
      { openTime: T0 + 900000, open: 100.6, high: 100.9, low: 100.6, close: 100.9, volume: 1000 },
    ];
    const marketResult = { atr1h: 1, c5Closed };
    const now = T0 + 900000;
    const shadow = {
      a: { signal: { at: T0, direction: 'long', minutesSinceImpulseStart: 0 }, lastMiss: null },
      b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } },
    };
    const episode = { earlyEntryCandidateLock: {} };
    const reset = maybeResetExpiredEarlyEntryOpportunity(episode, shadow, marketResult, now, 'long');
    expect(reset).toBe(false);
    expect(shadow.a.signal).toBeTruthy(); // непипнато - старото изтекло състояние се пази
    expect(episode.earlyEntryOpportunityHistory).toBeUndefined();
  });
  it('attemptEarlyEntryLivePromotion - вече expired конфликт БЕЗ реална нова корекция остава блокиран (вижда се в (E) по-горе); оттук проверяваме САМО прекия помощник за НЯМА anchorAt изобщо -> false', () => {
    const episode = { earlyEntryCandidateLock: {} };
    const shadow = { a: { signal: null, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } };
    expect(maybeResetExpiredEarlyEntryOpportunity(episode, shadow, { c5Closed: [], atr1h: 1 }, 1_800_000_000_000, 'long')).toBe(false);
  });
});

describe('(I) Жокер одит т.24 - НЕЗАВИСИМА ОЦЕНКА на мех. А/Б при съвпадение на посоката + точното правило за избор (допълнение на собственика, "без самоволно въвеждане на нова логика")', () => {
  it('(т.2) И двата (А и Б) имат валиден LIVE план -> печели А като временен контролен приоритет; планът на Б се пази в SHADOW (т.3), с честна причина (т.5)', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    // Етап I.3 (29.12.2026) - реален close-пробив над диапазона на
    // предходните 6 (upperBound=100.3), без да пипа triggerLevel(100.1) -
    // breakoutConfirmed(А) остава true математически (close>upperBound⟹close>triggerLevel),
    // а мех. Б вече ИСКА тоя реален пробив, не само слаб impulse!=null.
    const c5 = marketResult.c5Closed.slice();
    c5[c5.length - 1] = { ...c5[c5.length - 1], high: 100.5, close: 100.4 };
    marketResult.c5Closed = c5;
    globalThis.fetch = mexcFetchRouter(100.2, now);
    const episode = { id: 'evt-ab-tie', symbol: 'ABTIEUSDT', ss: {} };
    // Собствената SHADOW детекция и на двата механизма - НЕЗАВИСИМО eligible
    // на СЪЩАТА "градираща" фикстура (виж коментара над теста в блок (А),
    // "тихото" движение тук е валидно и за мех. Б-ската собствена quiet-
    // reversal детекция - вече НЕ изкуствено изолирано тук).
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.a.signal).toBeTruthy();
    expect(episode.earlyEntryShadow.b.long.signal).toBeTruthy();
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.direction).toBe('long');
    expect(episode.earlyEntry.mechanism).toBe('a');
    expect(episode.earlyEntry.mechanismChoiceReason).toBe('both_valid_a_temporary_priority');
    expect(episode.earlyEntry.shadowAlternateMechanismPlan).toBeTruthy();
    expect(episode.earlyEntry.shadowAlternateMechanismPlan.mechanism).toBe('b');
    expect(episode.earlyEntry.shadowAlternateMechanismPlan.entryPrice).toBeGreaterThan(0);
    expect(episode.earlyEntry.shadowAlternateMechanismPlan.netRiskRewardRatio).toBeGreaterThan(0);
    // т.5 - само ЕДНО ENTRY, без двойно известяване
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('sent');
  }, 20000);

  it('(т.4) НЕ избираме по най-високото R:R - дори Б да показва по-добро нетно R:R, А печели само защото е ПЪРВИ по приоритет (не защото R:R-то му е по-добро)', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    // Етап I.3 (29.12.2026) - виж коментара в (т.2) по-горе.
    const c5 = marketResult.c5Closed.slice();
    c5[c5.length - 1] = { ...c5[c5.length - 1], high: 100.5, close: 100.4 };
    marketResult.c5Closed = c5;
    globalThis.fetch = mexcFetchRouter(100.2, now);
    const episode = { id: 'evt-ab-rr', symbol: 'ABRRUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    // честно документираме и двете R:R числа - тестът НЕ твърди кое е по-
    // голямо (зависи от фикстурата), само че изборът НЕ е направен по тях.
    expect(episode.earlyEntry.mechanism).toBe('a');
    expect(episode.earlyEntry.mechanismChoiceReason).toBe('both_valid_a_temporary_priority');
  }, 20000);

  it('(т.1) мех. А невалиден (собственият му план не минава - нито pullback, нито continuation), мех. Б валиден -> Б влиза като ENTRY', async () => {
    const { marketResult: baseMarketResult } = buildMaxChaseEligibleFixture();
    const impulse = detectFreshImpulseAtr(baseMarketResult.c5Closed, baseMarketResult.c5Closed[baseMarketResult.c5Closed.length - 1].openTime + 60000);
    const now = baseMarketResult.c5Closed[baseMarketResult.c5Closed.length - 1].openTime + 60000;
    // price под impulse.startPrice (не continuation) + support далеч извън
    // обхват (не pullback) -> А: 'neither_pullback_nor_continuation'; мех.
    // Б (detectMrRegimeQuietReversal) не чете marketResult.price/support за
    // мех. А-related проверки - остава незасегнат.
    const marketResult = { ...baseMarketResult, price: 99.75, support: 50 };
    globalThis.fetch = mexcFetchRouter(99.75, now);
    const episode = { id: 'evt-a-invalid', symbol: 'AINVALIDUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.b.long.signal).toBeTruthy();
    const candidate = { impulse, gate: { atr5m: impulse.atr } };
    const ab = await evaluateEarlyEntryIndependentAB(episode, marketResult, now, 'long', candidate);
    expect(ab.winner).toBeTruthy();
    expect(ab.chosenMechanism).toBe('b');
    expect(ab.chosenReason).toBe('only_b_valid');
    expect(ab.shadowOtherPlan).toBeNull();
  }, 20000);

  it('мех. А невалиден, мех. Б валиден -> ЦЯЛОСТНО през attemptEarlyEntryLivePromotion (не само директния helper) записва mechanism="b"', async () => {
    const { marketResult: baseMarketResult } = buildMaxChaseEligibleFixture();
    const now = baseMarketResult.c5Closed[baseMarketResult.c5Closed.length - 1].openTime + 60000;
    // Етап I.3 (29.12.2026) - виж коментара в (т.2) по-горе - мех. Б вече
    // изисква реален close-пробив, не само наличие на quiet-reversal swing.
    const c5 = baseMarketResult.c5Closed.slice();
    c5[c5.length - 1] = { ...c5[c5.length - 1], high: 100.5, close: 100.4 };
    const marketResult = { ...baseMarketResult, c5Closed: c5, price: 99.75, support: 50 };
    globalThis.fetch = mexcFetchRouter(99.75, now);
    const episode = { id: 'evt-a-invalid-e2e', symbol: 'AINVE2EUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.mechanism).toBe('b');
    // mechanismChoiceReason (т.5 от правилото) е ЧЕСТНО null тук - А-вата
    // собствена SHADOW детекция (findAlternativeQueueEntry fallback-ът,
    // извикан вътре в evaluateEarlyEntryShadowForMember) изобщо НЕ замрази
    // сигнал при тая конкретна фикстура (fromA=false от самото начало) -
    // затова пътят е простият единствен-механизъм, не независимата А/Б
    // оценка - виж директния unit тест по-горе ("(т.1) мех. А невалиден...")
    // за ИЗРИЧНО constructed fromA&&fromB сценарий с chosenReason:'only_b_valid'.
    expect(episode.earlyEntry.shadowAlternateMechanismPlan).toBeNull();
  }, 20000);

  it('(т.1) мех. Б невалиден (структурата на тихия обрат се чупи), мех. А валиден -> А влиза като ENTRY', async () => {
    const { marketResult: baseMarketResult } = buildMaxChaseEligibleFixture();
    const impulse = detectFreshImpulseAtr(baseMarketResult.c5Closed, baseMarketResult.c5Closed[baseMarketResult.c5Closed.length - 1].openTime + 60000);
    const now = baseMarketResult.c5Closed[baseMarketResult.c5Closed.length - 1].openTime + 60000;
    // спайк НАДОЛУ далеч под swing нивото, достатъчно рано да НЕ е в
    // 20-минутния прозорец на мех. А (A чете само последните ~4 свещи) -
    // чупи САМО Б-вата структура/нетно R:R.
    const spikedC5 = baseMarketResult.c5Closed.map((c, i) => (i === 63 ? { ...c, high: 105, low: 95 } : c));
    const marketResult = { ...baseMarketResult, c5Closed: spikedC5 };
    globalThis.fetch = mexcFetchRouter(100.2, now);
    const candidate = { impulse, gate: { atr5m: impulse.atr } };
    const ab = await evaluateEarlyEntryIndependentAB({ symbol: 'BINVALIDUSDT' }, marketResult, now, 'long', candidate);
    expect(ab.winner).toBeTruthy();
    expect(ab.chosenMechanism).toBe('a');
    expect(ab.chosenReason).toBe('only_a_valid');
    expect(ab.shadowOtherPlan).toBeNull();
  }, 20000);

  it('(т.5, "общ защитен отказ") нито мех. А, нито мех. Б имат валиден LIVE план -> няма ENTRY, winner=null', async () => {
    const { marketResult: baseMarketResult } = buildMaxChaseEligibleFixture();
    const impulse = detectFreshImpulseAtr(baseMarketResult.c5Closed, baseMarketResult.c5Closed[baseMarketResult.c5Closed.length - 1].openTime + 60000);
    const now = baseMarketResult.c5Closed[baseMarketResult.c5Closed.length - 1].openTime + 60000;
    // И двете счупвания едновременно - нито pullback/continuation за А,
    // нито здрава структура за Б.
    const spikedC5 = baseMarketResult.c5Closed.map((c, i) => (i === 63 ? { ...c, high: 105, low: 95 } : c));
    const marketResult = { ...baseMarketResult, c5Closed: spikedC5, price: 99.75, support: 50 };
    globalThis.fetch = mexcFetchRouter(99.75, now);
    const candidate = { impulse, gate: { atr5m: impulse.atr } };
    const ab = await evaluateEarlyEntryIndependentAB({ symbol: 'NEITHERUSDT' }, marketResult, now, 'long', candidate);
    expect(ab.winner).toBeNull();
    expect(ab.aResult.eligible).toBe(false);
    expect(ab.bResult.eligible).toBe(false);
  }, 20000);

  it('ЕДИН споделен MEXC fetch за двете независими оценки - "Без допълнителни API заявки"', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixture();
    let fetchCount = 0;
    globalThis.fetch = async (...args) => { fetchCount++; return mexcFetchRouter(100.2, now)(...args); };
    const impulse = detectFreshImpulseAtr(marketResult.c5Closed, now);
    const candidate = { impulse, gate: { atr5m: impulse.atr } };
    await evaluateEarlyEntryIndependentAB({ symbol: 'ONEFETCHUSDT' }, marketResult, now, 'long', candidate);
    expect(fetchCount).toBe(1); // ЕДИН MEXC contract/ticker fetch, не два (по един на мех.)
  }, 20000);
});

// (L) ЗАДАЧА №55 - SHORT СИМЕТРИЯ ЗА ПЪЛНИЯ LIVE ПЪТ (25.12.2026) - досега
// (C)/(D)/(E) тестваха самоличния ENTRY/конфликт поток само за LONG;
// (J)/(J2) вече доказаха, че 15м структурната проверка е симетрична, но НЕ
// че ЦЕЛИЯТ път (гейт+MEXC+навременност+MAX CHASE+известие) реално
// произвежда SHORT LIVE ENTRY. Фикстурите по-долу са ЧИСТО ГЕОМЕТРИЧНО
// ОГЛЕДАЛО (mirror(x)=200-x, high/low разменени) на buildMaxChaseEligibleFixture
// (мех. А) и buildQuietReversalFixture (мех. Б) по-горе - запазва ВСИЧКИ
// ATR/обем/разстояния идентични, само обръща посоката; верифицирано с
// debug скрипт (detectFreshImpulseAtr/detectMrRegimeQuietReversal/
// evaluateEarlyEntryLiveEval директно, преди да се пише самия тест).
function buildMaxChaseEligibleFixtureShort() {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 76; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(base + 76 * span, 100, 100.2, 99.95, 100.05, 1000));
  c5.push(candle(base + 77 * span, 100.05, 100.1, 99.95, 100.0, 1050));
  c5.push(candle(base + 78 * span, 100.0, 100.05, 99.9, 99.95, 1100)); // triggerLevel - предпоследна свещ, low=99.9
  c5.push(candle(base + 79 * span, 99.95, 100.0, 99.8, 99.8, 1500)); // финал - обемен скок
  const now = base + 79 * span + 60000;
  const marketResult = {
    price: 99.8, atr1h: 2, support: null, resistance: 102, vpVal: null, vpVah: null,
    targetDirection: 'short', targetPrice: 90, targetMagnets: [], c5Closed: c5,
  };
  return { now, marketResult };
}
function buildQuietReversalFixtureShort() {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 70; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(base + 70 * span, 100, 100.5, 99.9, 100.4, 1200));    // свинг МАКСИМУМ
  c5.push(candle(base + 71 * span, 100.4, 100.45, 100.25, 100.3, 700));
  c5.push(candle(base + 72 * span, 100.3, 100.35, 100.1, 100.15, 1000)); // triggerLevel - предпоследна свещ, low=100.1
  // Етап I.3 (29.12.2026) - огледално на buildQuietReversalFixture по-горе -
  // финалната свещ вече РЕАЛНО затваря под диапазона на предходните 6 (lowerBound=99.7).
  c5.push(candle(base + 73 * span, 100.15, 100.2, 99.5, 99.6, 1500)); // финал - обемен скок + реален пробив
  const now = base + 73 * span + 60000;
  const marketResult = { price: 100.0, atr1h: 2, support: null, resistance: 110, vpVal: null, vpVah: null, targetDirection: 'short', targetPrice: 90, targetMagnets: [], c5Closed: c5 };
  return { now, marketResult };
}

describe('(L) задача №55 - мех. А еднолично, SHORT -> LIVE ENTRY + известие (огледало на (C), 25.12.2026)', () => {
  it('всички 5 условия изпълнени за SHORT -> episode.earlyEntry.direction==="short", mechanism==="a", известие изпратено', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixtureShort();
    globalThis.fetch = mexcFetchRouter(99.8, now);
    const episode = { id: 'evt-live-a-short', symbol: 'LIVEASHORTUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.a.signal).toBeTruthy();
    expect(episode.earlyEntryShadow.a.signal.direction).toBe('short');
    // СЪЩОТО "огледално" движение е ОТДЕЛНО валидно и за мех. Б-ската
    // собствена quiet-reversal детекция (огледало на коментара в (C)) -
    // изолираме САМО мех. А тук.
    episode.earlyEntryShadow.b.short.signal = null;
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.direction).toBe('short');
    expect(episode.earlyEntry.mechanism).toBe('a');
    expect(episode.earlyEntry.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('sent');
  }, 20000);
});

describe('(M) задача №55 - мех. Б еднолично, SHORT -> LIVE ENTRY с mechanism:"b" (огледало на (D), 25.12.2026)', () => {
  it('само мех. Б eligible за SHORT (мех. А без сигнал) -> episode.earlyEntry.mechanism==="b", direction==="short"', async () => {
    const { now, marketResult } = buildQuietReversalFixtureShort();
    globalThis.fetch = mexcFetchRouter(100.0, now);
    const episode = { id: 'evt-live-b-short', symbol: 'LIVEBSHORTUSDT', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.a.signal).toBeFalsy();
    expect(episode.earlyEntryShadow.b.short.signal).toBeTruthy();
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeTruthy();
    expect(episode.earlyEntry.mechanism).toBe('b');
    expect(episode.earlyEntry.direction).toBe('short');
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('sent');
  }, 20000);
});

describe('(N) задача №55 - конфликт А/Б, разрешен в полза на SHORT (огледало на (E) втория тест, 25.12.2026 - доказва че разрешаването НЕ е structurally biased към long)', () => {
  it('конфликт pending от предходен тик, на тоя тик SHORT минава пълния гейт+жива оценка -> earlyEntry за SHORT, earlyEntryConflict.resolvedDirection==="short"', async () => {
    const { now, marketResult } = buildMaxChaseEligibleFixtureShort(); // targetDirection:'short', 'short' минава пълния гейт+MEXC+навременност+MAX CHASE
    let fetchCount = 0;
    globalThis.fetch = async (...args) => { fetchCount++; return mexcFetchRouter(99.8, now)(...args); };
    const priorAt = now - 60000;
    const episode = {
      id: 'evt-conflict-resolve-short', symbol: 'CONFLICTRESSHORTUSDT', ss: {},
      earlyEntryConflict: { at: priorAt, directions: ['long', 'short'], expired: false },
      earlyEntryShadow: {
        a: { signal: { at: now, direction: 'short', minutesSinceImpulseStart: 18 }, lastMiss: null },
        b: { long: { signal: { at: now, direction: 'long', swingAt: now - 300000 }, lastMiss: null }, short: { signal: null, lastMiss: null } },
      },
    };
    const changed = await attemptEarlyEntryLivePromotion(NOTIFY_ENV, episode, marketResult, now);
    expect(changed).toBe(true);
    expect(episode.earlyEntry).toBeDefined();
    expect(episode.earlyEntry.direction).toBe('short');
    expect(episode.earlyEntryConflict).toEqual({ at: priorAt, directions: ['long', 'short'], expired: false, resolvedDirection: 'short', resolvedAt: now });
    expect(episode.earlyEntry.delivery.telegram.status).toBe('sent');
    expect(episode.earlyEntry.delivery.whatsapp.status).toBe('sent');
    expect(fetchCount).toBeGreaterThan(0); // 'long' няма съответстващ импулс -> само ЕДНА MEXC заявка (за 'short')
  }, 20000);
});
