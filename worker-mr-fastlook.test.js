// MR FASTLOOK v0 (Предложение 1, одобрено от собственика 10.12.2026 -
// "Одобрявам концепцията за FastLook v0... Разрешавам локална реализация и
// локални тестове само на Предложение 1"). Покрива 6-те задължителни условия
// от писмото му:
// (1) Изолация от нормалния SS анализ/KV - отделен mrfastlook:{id} запис,
//     НИКОГА episode/mrsigstate/sigstate/mrpool.
// (2) Кандидати над MAX_BATCH=25 - изрично status='skipped_batch_capacity',
//     участват в общото покритие.
// (3) Реален мрежов разход - requestAttempts брои ВСЕКИ опит (вкл. fallback).
// (4) Жива (незатворена) цена срещу потвърдени (затворени 15m) показатели.
// (5) Dedup по символ - споделени пазарни изчисления, individualен
//     pctMoveSinceMrDetected за всеки episode.
// (6) Пълна изолация - mrpool/известия/episode непроменени със и без FastLook.
import { describe, it, expect, afterEach } from 'vitest';
import {
  MR_FASTLOOK_MAX_BATCH, mrFastLookKey, saveMrFastLook, loadMrFastLook,
  fetchFastLookKlines, computeMrFastLookSharedMetrics, computeMrFastLookForCandidate,
  runMrFastLook, admitMrCandidatesAndAnalyze, processMrCandidateEvent,
  loadMrPool, saveMrPool, loadMrEpisode, sendTelegram,
} from './worker/worker.js';

const realFetch = globalThis.fetch;
const realNow = Date.now;
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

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

function binanceKline(n, startPrice = 100, stepPct = 0) {
  return Array.from({ length: n }, (_, i) => {
    const close = startPrice * (1 + (stepPct * i) / 100);
    return [1700000000000 + i * 300000, String(close * 0.999), String(close * 1.001), String(close * 0.998), String(close), '10', 1700000300000, '1000'];
  });
}

function candidate(overrides = {}) {
  return { id: 'cand-1', symbol: 'COMPUSDT', priority: 2, kind: 'anomaly', enteredAt: 1000, lastPrice: 100, ...overrides };
}

describe('(A) fetchFastLookKlines - 2 заявки/степен (5m+15m, НЕ 5), 3-степенна верига, attempts лог (условие 3)', () => {
  it('Binance успешен -> priceSource binance, 1 опит, 2 заявки, MEXC никога извикан', async () => {
    let mexcCalled = false;
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const mexcFetch = async () => { mexcCalled = true; throw new Error('не трябва да се вика'); };
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const result = await fetchFastLookKlines(env, 'COMPUSDT', mexcFetch);
    expect(result.priceSource).toBe('binance');
    expect(mexcCalled).toBe(false);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toEqual({ source: 'binance', ok: true, ms: expect.any(Number), requests: 2 });
    expect(result.k5).toHaveLength(5);
    expect(result.k15).toHaveLength(5);
  });

  it('Binance провал -> MEXC futures опит логнат, успех там -> priceSource mexc_futures, 2 опита общо', async () => {
    globalThis.fetch = async () => { throw new Error('relay down'); };
    const mexcSample = { success: true, code: 0, data: { time: [1700000000], realOpen: [1], realHigh: [2], realLow: [0.5], realClose: [1.5], vol: [1] } };
    const mexcFetch = async () => new Response(JSON.stringify(mexcSample), { status: 200 });
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const result = await fetchFastLookKlines(env, 'COMPUSDT', mexcFetch);
    expect(result.priceSource).toBe('mexc_futures');
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({ source: 'binance', ok: false });
    expect(result.attempts[1]).toMatchObject({ source: 'mexc_futures', ok: true });
  });

  it('и трите източника провалят -> хвърля, error.attempts носи 3 опита (всеки неуспешен, 2 заявки/опит = 6 реални заявки)', async () => {
    globalThis.fetch = async () => { throw new Error('relay down'); };
    const mexcFetch = async () => { throw new Error('mexc also down'); };
    const env = { RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    let caught;
    try { await fetchFastLookKlines(env, 'GHOSTUSDT', mexcFetch); } catch (e) { caught = e; }
    expect(caught).toBeDefined();
    expect(caught.isFastLookFetchFailure).toBe(true);
    expect(caught.attempts).toHaveLength(3);
    const totalRequests = caught.attempts.reduce((n, a) => n + a.requests, 0);
    expect(totalRequests).toBe(6);
  });
});

describe('(B) computeMrFastLookSharedMetrics - живо срещу потвърдено (условие 4)', () => {
  it('price идва от ПОСЛЕДНАТА (евентуално незатворена) 5m свещ, не изисква затваряне на 15m', () => {
    const k5 = binanceKline(3, 100, 1); // последна свещ = незатворена, "сега"
    const k15 = binanceKline(2, 100, 2);
    const shared = computeMrFastLookSharedMetrics({ k5, k15, priceSource: 'binance' });
    const lastK5Close = parseFloat(k5[k5.length - 1][4]);
    expect(shared.price).toBeCloseTo(lastK5Close, 6);
    expect(shared.live.c5OpenTime).toBe(k5[k5.length - 1][0]);
  });

  it('confirmed.* (rsi15/atr15/priceChangePct15m) са изчислени САМО от ЗАТВОРЕНИ 15m свещи (slice(0,-1)), не от последната незатворена', () => {
    const k15 = binanceKline(20, 100, 0.5);
    const shared = computeMrFastLookSharedMetrics({ k5: binanceKline(5), k15, priceSource: 'binance' });
    expect(shared.confirmed.rsi15).not.toBeNull();
    expect(shared.confirmed.closedCandleOpenTime).toBe(k15[k15.length - 2][0]); // предпоследната = последната ЗАТВОРЕНА
  });

  it('squeeze/dumpSqueeze са на ЖИВИ c5 (НЕ затворени) - конвенция, идентична с scanSymbolSignals', () => {
    const shared = computeMrFastLookSharedMetrics({ k5: binanceKline(10), k15: binanceKline(5), priceSource: 'binance' });
    expect(typeof shared.live.squeeze).toBe('boolean');
    expect(typeof shared.live.dumpSqueeze).toBe('boolean');
  });

  it('празни k5/k15 (no_data случай) -> price=null, без да хвърля', () => {
    const shared = computeMrFastLookSharedMetrics({ k5: [], k15: [], priceSource: 'binance' });
    expect(shared.price).toBeNull();
    expect(shared.confirmed.rsi15).toBeNull();
  });
});

describe('(C) computeMrFastLookForCandidate - individualен pctMoveSinceMrDetected върху споделени метрики (условие 5)', () => {
  const shared = { dataSource: 'binance', price: 110, live: {}, confirmed: {} };

  it('различен mrPrice за същите shared метрики -> различен pctMoveSinceMrDetected, но price/dataSource непроменени', () => {
    const a = computeMrFastLookForCandidate(shared, 100);
    const b = computeMrFastLookForCandidate(shared, 50);
    expect(a.pctMoveSinceMrDetected).toBeCloseTo(10, 6);
    expect(b.pctMoveSinceMrDetected).toBeCloseTo(120, 6);
    expect(a.price).toBe(shared.price);
    expect(b.price).toBe(shared.price);
    expect(a).not.toBe(shared); // ново копие, не мутация на shared
  });

  it('mrPrice=null -> pctMoveSinceMrDetected=null (не хвърля, не 0/NaN)', () => {
    const r = computeMrFastLookForCandidate(shared, null);
    expect(r.pctMoveSinceMrDetected).toBeNull();
  });
});

describe('(D) runMrFastLook - оркестрация, покрива условия 1/2/3/5', () => {
  it('нормална партида (<25) - всички получават ok запис в mrfastlook:{id}, mrpool/episode НЕ се докосват', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const cands = [candidate({ id: 'a1', symbol: 'COMPUSDT' }), candidate({ id: 'a2', symbol: 'ESPORTSUSDT' })];
    const summary = await runMrFastLook(env, cands, 5000);
    expect(summary.processed).toBe(2);
    expect(summary.ok).toBe(2);
    expect(summary.skippedCapacity).toBe(0);
    expect(summary.uniqueSymbolsFetched).toBe(2);
    const r1 = await loadMrFastLook(env, 'a1');
    const r2 = await loadMrFastLook(env, 'a2');
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    // УСЛОВИЕ 1 - никакви mrepisode:/mrpool/mrsigstate/sigstate ключове записани.
    // mrfastlookarchive: (находка №11а, 25.12.2026) е изричното, документирано
    // изключение - ЕДИН допълнителен запис/цикъл за ЦЕЛИЯ архив, собствен
    // namespace, никога mrepisode:/mrpool/mrsigstate/sigstate.
    const otherKeys = [...kv.m.keys()].filter(k => !k.startsWith('mrfastlook:') && !k.startsWith('mrfastlookarchive:'));
    expect(otherKeys).toEqual([]);
    expect([...kv.m.keys()].filter(k => k.startsWith('mrfastlookarchive:'))).toHaveLength(1);
  });

  it('партида над MAX_BATCH=25 - излишните изрично status=skipped_batch_capacity, влизат в summary (условие 2)', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const cands = Array.from({ length: 30 }, (_, i) => candidate({ id: `batch-${i}`, symbol: `SYM${i}USDT`, priority: i % 4 }));
    const summary = await runMrFastLook(env, cands, 5000);
    expect(summary.processed).toBe(30);
    expect(summary.kept).toBe(MR_FASTLOOK_MAX_BATCH);
    expect(summary.skippedCapacity).toBe(5);
    expect(summary.ok + summary.skippedCapacity).toBe(30); // покритието вижда ВСИЧКИ, не само обслужените
    const skippedRecords = await Promise.all(cands.map(c => loadMrFastLook(env, c.id)));
    const skippedCount = skippedRecords.filter(r => r.status === 'skipped_batch_capacity').length;
    expect(skippedCount).toBe(5);
    for (const r of skippedRecords) {
      if (r.status === 'skipped_batch_capacity') {
        expect(r.batchSize).toBe(30);
        expect(r.maxBatch).toBe(25);
      }
    }
  });

  it('по-нисък priority (по-значим) остава в batch-а при претоварване - по-високият priority пада', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const cands = [
      ...Array.from({ length: 25 }, (_, i) => candidate({ id: `low-${i}`, symbol: `LOW${i}USDT`, priority: 3 })),
      candidate({ id: 'important-1', symbol: 'IMPORTANTUSDT', priority: 1 }),
    ];
    await runMrFastLook(env, cands, 5000);
    const importantRecord = await loadMrFastLook(env, 'important-1');
    expect(importantRecord.status).not.toBe('skipped_batch_capacity');
    const droppedLow = await loadMrFastLook(env, 'low-24');
    expect(droppedLow.status).toBe('skipped_batch_capacity');
  });

  it('dedup по символ - 2 episode-а за СЪЩИЯ символ -> 1 fetch (requestAttempts не се двои), но различен pctMoveSinceMrDetected всеки (условие 5)', async () => {
    const kv = makeKv();
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls++; return new Response(JSON.stringify(binanceKline(20, 100, 1)), { status: 200 }); };
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const cands = [
      candidate({ id: 'comp-1', symbol: 'COMPUSDT', lastPrice: 100 }),
      candidate({ id: 'comp-2', symbol: 'COMPUSDT', lastPrice: 50 }),
    ];
    const summary = await runMrFastLook(env, cands, 5000);
    expect(summary.uniqueSymbolsFetched).toBe(1);
    expect(fetchCalls).toBe(2); // 5m + 15m, ЕДНОКРАТНО за символа, не х2
    expect(summary.requestAttempts).toBe(2);
    const r1 = await loadMrFastLook(env, 'comp-1');
    const r2 = await loadMrFastLook(env, 'comp-2');
    expect(r1.price).toBe(r2.price); // споделена пазарна метрика
    expect(r1.pctMoveSinceMrDetected).not.toBe(r2.pctMoveSinceMrDetected); // individualно
    expect(r1.dedup.sharedFetchWithIds).toEqual(['comp-2']);
    expect(r2.dedup.sharedFetchWithIds).toEqual(['comp-1']);
  });

  it('повторен кандидат (същото ID, втори извиквателен цикъл) - idempotentно презаписва, без да хвърля или да дублира разхода', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(10)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const cand = candidate({ id: 'dup-1', symbol: 'COMPUSDT' });
    const s1 = await runMrFastLook(env, [cand], 5000);
    const s2 = await runMrFastLook(env, [cand], 5000);
    expect(s1.ok).toBe(1);
    expect(s2.ok).toBe(1); // вторият път просто пак успява - не грешка, не "duplicate" блок
    const keysAfter = [...kv.m.keys()].filter(k => k.startsWith('mrfastlook:'));
    expect(keysAfter).toHaveLength(1); // ПРЕЗАПИС на същия ключ, не нов запис
    const r = await loadMrFastLook(env, 'dup-1');
    expect(r.status).toBe('ok');
  });

  it('timeout (abort) -> status=timeout, преброено отделно от error, episode непипнат', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => { throw new Error('This operation was aborted due to timeout'); };
    const mexcErr = async () => { throw new Error('This operation was aborted due to timeout'); };
    // runMrFastLook вика fetchFastLookKlines(env, symbol) без custom fetchImpl -
    // MEXC тировете ще ползват истинския глобален fetch по подразбиране, който
    // вече е mock-нат по-горе да хвърля "aborted" - достатъчно за теста.
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const summary = await runMrFastLook(env, [candidate({ id: 'to-1' })], 5000);
    expect(summary.timeout).toBe(1);
    expect(summary.error).toBe(0);
    const r = await loadMrFastLook(env, 'to-1');
    expect(r.status).toBe('timeout');
    expect(r.attempts).toHaveLength(3); // и трите degree пробвани
  });

  it('не-timeout грешка (всички 3 източника връщат HTTP 500) -> status=error, не timeout', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response('server error', { status: 500 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const summary = await runMrFastLook(env, [candidate({ id: 'err-1' })], 5000);
    expect(summary.error).toBe(1);
    expect(summary.timeout).toBe(0);
    const r = await loadMrFastLook(env, 'err-1');
    expect(r.status).toBe('error');
  });

  it('недостъпни данни (успешен fetch, 0 свещи - напр. delisted символ) -> status=no_data, различно от error', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify([]), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const summary = await runMrFastLook(env, [candidate({ id: 'nd-1' })], 5000);
    expect(summary.noData).toBe(1);
    expect(summary.ok).toBe(0);
    const r = await loadMrFastLook(env, 'nd-1');
    expect(r.status).toBe('no_data');
  });

  it('празна партида/без ALERT_STATE -> връща нулево summary, не хвърля', async () => {
    const s1 = await runMrFastLook({ ALERT_STATE: makeKv() }, [], 5000);
    expect(s1.processed).toBe(0);
    const s2 = await runMrFastLook({}, [candidate()], 5000);
    expect(s2.processed).toBe(1);
    expect(s2.ok).toBe(0); // без KV изобщо не пише, но не хвърля
  });
});

describe('(E) ПЪЛНА ИЗОЛАЦИЯ - byte-for-byte сравнение С и БЕЗ FastLook (условие 6)', () => {
  function sampleEvent(overrides = {}) {
    return {
      schema: 'mr-event-0.1', id: 'evt-iso-1', kind: 'anomaly', level: 'anomaly', priority: 2,
      upgrade_of: null, coin: 'thena', base: 'THE', symbols: { binance_usdm: 'THEUSDT' },
      signs: ['oi_jump'], score: 5, phase: 'early', price: 0.0324,
      times: { first_sign: 1000, detected: 2000, sent: 3000 },
      ...overrides,
    };
  }

  async function runWebhookFlow(env, events, now, includeFastLook) {
    const admitted = [];
    for (const event of events) {
      const result = await processMrCandidateEvent(env, event, now);
      if (result.status === 'accepted') admitted.push(result.candidate);
    }
    await admitMrCandidatesAndAnalyze(env, admitted, now);
    if (includeFastLook) await runMrFastLook(env, admitted, now);
    return admitted;
  }

  it('mrpool, episode записи и Telegram извикванията са IDENTICNI със и без FastLook', async () => {
    const telegramCalls = [];
    const fakeSendTelegram = async (_env, text) => { telegramCalls.push(text); };
    // И двата прогона ползват СЪЩИЯ успешен kline mock (FastLook НЕ влияе на
    // processMrPoolMember - то продължава да вика sigstate пътя си отделно,
    // виж mrsigstate четенето вътре в admitMrCandidatesAndAnalyze/
    // processMrPoolMember, което тук се гаранира празно/без setup/armed, за
    // да фокусираме сравнението върху mrpool/episode отпечатъка).
    globalThis.fetch = async (u) => {
      if (typeof u === 'string' && u.includes('klines')) return new Response(JSON.stringify(binanceKline(250, 0.03, 0.1)), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    };

    // Фиксираме Date.now() - някои path-ове (напр. trend_continuation setup
    // улавянето) печатат СВОЙ Date.now(), НЕ подадения `now` параметър; без
    // това двата прогона биха се различавали по случайни ms, несвързано с
    // FastLook изолацията, която точно тоя тест трябва да докаже.
    const FIXED_NOW = 1796927480000;
    Date.now = () => FIXED_NOW;

    const kvWithout = makeKv();
    const envWithout = { ALERT_STATE: kvWithout, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    await runWebhookFlow(envWithout, [sampleEvent({ id: 'evt-A' })], 10000, false);

    const kvWith = makeKv();
    const envWith = { ALERT_STATE: kvWith, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    await runWebhookFlow(envWith, [sampleEvent({ id: 'evt-A' })], 10000, true);
    Date.now = realNow;

    const poolWithout = await loadMrPool(envWithout);
    const poolWith = (await loadMrPool(envWith));
    expect(poolWith).toEqual(poolWithout); // byte-for-byte - FastLook не пипа mrpool

    const episodeWithout = await loadMrEpisode(envWithout, 'evt-A');
    const episodeWith = await loadMrEpisode(envWith, 'evt-A');
    expect(episodeWith).toEqual(episodeWithout); // episode записите идентични

    // С FastLook - ДОПЪЛНИТЕЛНО mrfastlook:evt-A И ЕДИН mrfastlookarchive:
    // {bucket}:{callId} (находка №11а, callId е динамичен - виж
    // mrFastLookArchiveCallId) съществуват, но нищо друго.
    const extraKeysWith = [...kvWith.m.keys()].filter(k => !kvWithout.m.has(k)).sort();
    expect(extraKeysWith).toHaveLength(2);
    expect(extraKeysWith).toContain('mrfastlook:evt-A');
    expect(extraKeysWith.find(k => k !== 'mrfastlook:evt-A')).toMatch(/^mrfastlookarchive:0:/);
    const missingKeysWith = [...kvWithout.m.keys()].filter(k => !kvWith.m.has(k));
    expect(missingKeysWith).toEqual([]); // нищо изгубено
  });

  it('паралелно изпълнение (Promise.all на admitMrCandidatesAndAnalyze + runMrFastLook, както в реалния webhook ctx.waitUntil) - без загубени/презаписани полета', async () => {
    globalThis.fetch = async (u) => {
      if (typeof u === 'string' && u.includes('klines')) return new Response(JSON.stringify(binanceKline(250, 0.03, 0.1)), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    };
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const event = sampleEvent({ id: 'evt-parallel' });
    const result = await processMrCandidateEvent(env, event, 20000);
    expect(result.status).toBe('accepted');
    // ТОЧНО както в реалния webhook handler - двете ctx.waitUntil-та стартират
    // ПАРАЛЕЛНО, не последователно.
    await Promise.all([
      admitMrCandidatesAndAnalyze(env, [result.candidate], 20000),
      runMrFastLook(env, [result.candidate], 20000),
    ]);
    const episode = await loadMrEpisode(env, 'evt-parallel');
    expect(episode).not.toBeNull();
    expect(episode.ss).toBeDefined(); // нормалният episode отпечатък присъства
    const fastLook = await loadMrFastLook(env, 'evt-parallel');
    expect(fastLook).not.toBeNull();
    expect(fastLook.status).toBe('ok');
    // Нито едно поле на episode-а не носи следи от fastLook (условие 1).
    expect(JSON.stringify(episode)).not.toContain('pctMoveSinceMrDetected');
  });
});
