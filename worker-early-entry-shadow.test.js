// EARLY ENTRY ENGINE - ЖИВО SHADOW ЗАПИСВАНЕ + /early-entry-shadow
// диагностичен endpoint (24.12.2026, собственик - "EARLY ENTRY ENGINE в
// реалния SHADOW цикъл, със защитен read-only диагностичен endpoint,
// сравнение A/B/C и проследяване на всички кандидати"). Мех. А =
// evaluateQueueTimelyEntry+findAlternativeQueueEntry, мех. Б =
// evaluateMrRegimeQuietReversalEntry (двете посоки), мех. В = СЪЩЕСТВУВАЩИЯТ
// queueShadowSignal/queueImpulseNoEntry (непипнат, само четен).
import { describe, it, expect } from 'vitest';
import worker, {
  evaluateEarlyEntryShadowForMember, buildEarlyEntryShadowSummary,
} from './worker/worker.js';

function candle(openTime, open, high, low, close, volume = 1000) {
  return { openTime, open, high, low, close, volume };
}

// 84 спокойни свещи (за достатъчна 1ч ATR история), после ясен импулс нагоре
// в последните неколко свещи (>=2% MR_MISSED_OPPORTUNITY_PCT_THRESHOLD),
// структурен пробив над локалния диапазон - задейства И мех. А (импулс),
// И потенциално мех. Б, ако условията му съвпаднат.
function buildImpulseMarketResult({ base = 1_800_000_000_000, span = 300000 } = {}) {
  const c5Closed = [];
  for (let i = 0; i < 80; i++) c5Closed.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5Closed.push(candle(base + 80 * span, 100, 100.2, 98.5, 98.8, 1500)); // лек дроп - бъдещ swing low
  c5Closed.push(candle(base + 81 * span, 98.8, 99.0, 98.6, 98.9, 1000));
  c5Closed.push(candle(base + 82 * span, 98.9, 101, 98.8, 100.5, 1200)); // импулс нагоре
  c5Closed.push(candle(base + 83 * span, 100.5, 104, 100.4, 103.5, 1800)); // продължение, >=2% от дъното
  const now = base + 83 * span + span;
  return {
    now,
    marketResult: {
      price: 103.5, atr1h: 2, support: 101, resistance: null, vpVal: null, vpVah: null,
      targetDirection: 'long', targetPrice: 115, targetMagnets: [], c5Closed,
    },
  };
}

function flatMarketResult() {
  const base = 1_800_000_000_000, span = 300000;
  const c5Closed = [];
  for (let i = 0; i < 10; i++) c5Closed.push(candle(base + i * span, 100, 100.1, 99.9, 100, 1000));
  return { now: base + 10 * span, marketResult: { price: 100, atr1h: 2, support: 95, c5Closed } };
}

describe('(A) evaluateEarlyEntryShadowForMember - мех. А/Б записване, freeze-once-eligible', () => {
  it('реален импулс + добро R:R -> shadow.a.signal се запазва ("замразява"), второ извикване с различни данни НЕ го презаписва', () => {
    const { now, marketResult } = buildImpulseMarketResult();
    const episode = { id: 'evt-1', ss: {} };
    const changed1 = evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(changed1).toBe(true);
    expect(episode.earlyEntryShadow.a.signal).toBeTruthy();
    expect(episode.earlyEntryShadow.a.signal.direction).toBe('long');
    const frozenAt = episode.earlyEntryShadow.a.signal.at;
    // втори тик, много по-късно, с различна (по-лоша) пазарна ситуация - НЕ презаписва
    const changed2 = evaluateEarlyEntryShadowForMember(episode, flatMarketResult().marketResult, now + 3600000);
    expect(episode.earlyEntryShadow.a.signal.at).toBe(frozenAt); // непроменено - "замразено"
  });
  it('без импулс (плосък пазар) -> shadow.a.lastMiss честно "no_impulse_detected", НЕ shadow.a.signal', () => {
    const { now, marketResult } = flatMarketResult();
    const episode = { id: 'evt-2', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.a.signal).toBeNull();
    expect(episode.earlyEntryShadow.a.lastMiss.reason).toBe('no_impulse_detected');
  });
  it('мех. Б - LONG и SHORT се оценяват/замразяват НЕЗАВИСИМО (detectMrRegimeQuietReversal не отгатва посока сам)', () => {
    const { now, marketResult } = flatMarketResult();
    const episode = { id: 'evt-3', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(episode.earlyEntryShadow.b.long).toBeTruthy();
    expect(episode.earlyEntryShadow.b.short).toBeTruthy();
    // недостатъчни свещи за detectMrRegimeQuietReversal -> честен missed, не signal
    expect(episode.earlyEntryShadow.b.long.signal).toBeNull();
    expect(episode.earlyEntryShadow.b.short.signal).toBeNull();
  });
  it('episode.ss.entry вече налично (реален сигнал влязъл) -> SHADOW спира изцяло, changed:false, earlyEntryShadow НЕ се докосва', () => {
    const { now, marketResult } = buildImpulseMarketResult();
    const episode = { id: 'evt-4', ss: { entry: { at: now - 1000, price: 100 } } };
    const changed = evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    expect(changed).toBe(false);
    expect(episode.earlyEntryShadow).toBeUndefined();
  });
  it('всичко вече замразено (А + Б двете посоки) -> changed:false на следващ тик (нулев допълнителен разход)', () => {
    const { now, marketResult } = buildImpulseMarketResult();
    const episode = { id: 'evt-5', ss: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    // форсираме Б да "замръзне" и за двете посоки за теста (без значение дали signal или честен lastMiss state ще спре да се пипа само ако signal != null - затова ръчно маркираме за тоя тест)
    episode.earlyEntryShadow.b.long.signal = { at: now, direction: 'long', eligible: true };
    episode.earlyEntryShadow.b.short.signal = { at: now, direction: 'short', eligible: true };
    const changed2 = evaluateEarlyEntryShadowForMember(episode, marketResult, now + 300000);
    expect(changed2).toBe(false);
  });
});

describe('(B) buildEarlyEntryShadowSummary - А/Б/В агрегиран изглед, "проследяване на всички кандидати"', () => {
  it('брои eligible/missed коректно за всеки механизъм поотделно, НЕ крие пропуснатите', () => {
    const records = [
      { id: 'e1', earlyEntryShadow: { a: { signal: { at: 1000, netRiskRewardRatio: 1.5 }, lastMiss: null }, b: { long: { signal: null, lastMiss: { reason: 'x' } }, short: { signal: null, lastMiss: { reason: 'y' } } } } },
      { id: 'e2', earlyEntryShadow: { a: { signal: null, lastMiss: { reason: 'no_impulse_detected' } }, b: { long: { signal: { at: 1000, netRiskRewardRatio: 2 }, lastMiss: null }, short: { signal: null, lastMiss: null } } } },
      { id: 'e3', queueShadowSignal: { at: 1000 } },
      { id: 'e4', queueImpulseNoEntry: { at: 1000 } },
      { id: 'e5' }, // напълно нищо - нито А, нито Б, нито В
    ];
    const s = buildEarlyEntryShadowSummary(records);
    expect(s.total).toBe(5);
    expect(s.a.eligible).toBe(1);
    expect(s.a.missed).toBe(1);
    expect(s.b.long.eligible).toBe(1);
    expect(s.b.short.eligible).toBe(0);
    expect(s.c.eligible).toBe(1);
    expect(s.c.missed).toBe(1);
    // e1 (мех. А eligible) и e2 (мех. Б-long eligible) и e3 (мех. В eligible)
    // НЕ се броят тук - поне един механизъм е "хванал" кандидата. Само e4
    // (queueImpulseNoEntry, нито едно мех. eligible) и e5 (напълно нищо).
    expect(s.noMechanismEligible).toBe(2);
  });
  it('leadTimeMsAvgVsRealEntry - само за episode-и с реален ss.entry И по-ранен мех. А сигнал, честно null иначе', () => {
    const records = [
      { id: 'e1', ss: { entry: { at: 100000 } }, earlyEntryShadow: { a: { signal: { at: 40000 }, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } } },
      { id: 'e2', earlyEntryShadow: { a: { signal: null, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } } }, // без ss.entry
    ];
    const s = buildEarlyEntryShadowSummary(records);
    expect(s.a.leadTimeMsAvgVsRealEntry).toBe(60000);
    expect(s.a.leadTimeSampleCount).toBe(1);
  });
  it('празен списък -> честни нули/null, никога хвърля', () => {
    const s = buildEarlyEntryShadowSummary([]);
    expect(s.total).toBe(0);
    expect(s.a.leadTimeMsAvgVsRealEntry).toBeNull();
  });

  // TOP 5 ПРЕДВАРИТЕЛНО ПРЕДУПРЕЖДЕНИЕ (задача №68, 27.12.2026, т.7 от
  // директивата - "измерване на ефективността"). Честно ограничение
  // (established в worker.js коментара над top5 блока) - само "получи ли
  // реалната възможност предварително известие", без отделна "отпаднали
  // преди ENTRY" бройка (нужен е отделен дневник за това).
  it('top5.notifiedBeforeEntry/leadTimeMin - само за episode-и с реален ENTRY И по-ранно queueImpulseTop5Notified.at', () => {
    const records = [
      { id: 'e1', ss: { entry: { at: 100000 } }, queueImpulseTop5Notified: { rank: 1, at: 40000 } }, // 60000мс = 1мин по-рано
      { id: 'e2', earlyEntry: { at: 200000 }, queueImpulseTop5Notified: { rank: 2, at: 200000 - 10 * 60000 } }, // 10 мин по-рано
      { id: 'e3', ss: { entry: { at: 300000 } } }, // реален вход, НО никога не е бил в TOP5
      { id: 'e4', queueImpulseTop5Notified: { rank: 1, at: 1000 } }, // TOP5, но все още без реален вход
    ];
    const s = buildEarlyEntryShadowSummary(records);
    expect(s.top5.realEntriesTotal).toBe(3); // e1, e2, e3 (реален вход); e4 изключен
    expect(s.top5.notifiedBeforeEntry).toBe(2); // e1, e2
    expect(s.top5.leadTimeMinAvg).toBeCloseTo((1 + 10) / 2, 5);
    expect(s.top5.leadTimeMinMedian).toBeCloseTo((1 + 10) / 2, 5);
    expect(s.top5.leadTimeSampleCount).toBe(2);
  });
  it('без нито един реален вход изобщо -> честни нули/null, никога хвърля', () => {
    const s = buildEarlyEntryShadowSummary([{ id: 'e1', queueImpulseTop5Notified: { rank: 1, at: 1000 } }]);
    expect(s.top5.realEntriesTotal).toBe(0);
    expect(s.top5.notifiedBeforeEntry).toBe(0);
    expect(s.top5.leadTimeMinAvg).toBeNull();
  });
});

describe('(C) GET /early-entry-shadow - read-only диагностичен endpoint, главен TELEMETRY_TOKEN само', () => {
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
  it('без token -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/early-entry-shadow'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('само JOKER_SCOPED_TOKEN (без главния) -> 401 (НЕ разширява тихо неговия структурно ограничен обхват до /mr-map,/mr-episodes)', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/early-entry-shadow?token=joker-secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret', JOKER_SCOPED_TOKEN: 'joker-secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('главен TELEMETRY_TOKEN -> 200, връща summary + records, филтрирани само до episode-и с А/Б/В данни', async () => {
    // 25.12.2026, Жокер одит т.20 - без явни since/until, endpoint-ът вече
    // чете през хронологично индексирания loadMrEpisodesByDayRange (виж
    // коментара в worker.js над GET /early-entry-shadow), с подразбиращ се
    // 30-дневен прозорец ОТ РЕАЛНОТО "сега" - затова фикстурата тук носи
    // РЕАЛНО скорошен received час (Date.now()), не произволна малка epoch
    // стойност както преди (тогава ендпойнтът правеше суров keyspace scan,
    // без day-bucket изискване), плюс собствения си ден-индекс запис.
    const received = Date.now() - 60000;
    const dayKey = `mrepdayidx:${new Date(received).toISOString().slice(0, 10)}`;
    const kv = makeKv({
      'mrepisode:evt-shadow': JSON.stringify({ id: 'evt-shadow', symbol: 'ABCUSDT', ss: { received }, earlyEntryShadow: { a: { signal: { at: 1000, netRiskRewardRatio: 1.5 }, lastMiss: null }, b: { long: { signal: null, lastMiss: null }, short: { signal: null, lastMiss: null } } } }),
      'mrepisode:evt-plain': JSON.stringify({ id: 'evt-plain', symbol: 'XYZUSDT', ss: { received: received - 1000 } }), // без никакви shadow данни - изключен
      [`${dayKey}:evt-shadow`]: '1',
      [`${dayKey}:evt-plain`]: '1',
    });
    const res = await worker.fetch(new Request('https://w.mock/early-entry-shadow?token=main-secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].id).toBe('evt-shadow');
    expect(body.summary.a.eligible).toBe(1);
  });
});
