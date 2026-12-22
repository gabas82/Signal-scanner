// TC LIFECYCLE DAY INDEX (2026-12-04, собственик одобри след cluster/
// rotation прецедента - "не искаме просто общи броячи, а надеждна основа").
// `/tc-lifecycle` без ?symbol= скенира плоския `telemetry:` префикс
// (MAX_KEYS_SCANNED=2000, живо потвърдено truncated:true), хардкоднато само
// trend_continuation. Покрива:
// (A) appendTelemetryDayIndex / loadTelemetryRecordsByDayRange - чисти
//     функции, дневен бъкетинг по UTC ден.
// (B) softened подкатегория (buildRecentTelemetryIndexEntry/
//     buildTelemetrySummary) - SOFTENED никога не е собствена decision
//     стойност, винаги confirmed+liqSoftVetoed.
// (C) POST /telemetry-day-index-backfill - еднократен backfill, same
//     one-page-per-call паттерн като останалите 4.
// (D) GET /tc-lifecycle?since=&until= - нов path през дневния индекс, с
//     MR+TC разграничение (telemetrySummary), honest truncated. Без
//     since/until - старото поведение остава непипнато.
// (E) GET /telemetry?since=&until= (2026-12-04) - същия фикс приложен и тук -
//     открито живо, докато собственикът проверяваше marketRegime находките
//     (2ч прозорец върна count:0/truncated:true). Без since/until или с
//     ?symbol= - старото поведение остава непипнато.
import { describe, it, expect } from 'vitest';
import {
  telemetryDayBucketKey, telemetryDayBucketKeysInRange,
  appendTelemetryDayIndex, loadTelemetryRecordsByDayRange,
  TELEMETRY_DAY_INDEX_MAX_PER_DAY, TELEMETRY_DAY_RANGE_READ_MAX, TELEMETRY_DAY_RANGE_BATCH_SIZE,
  buildTelemetrySummary, buildRecentTelemetryIndexEntry,
} from './worker/worker.js';
import worker from './worker/worker.js';

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    list: async ({ prefix = '', cursor, limit = 1000 } = {}) => {
      const allKeys = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = cursor ? parseInt(cursor, 10) : 0;
      const page = allKeys.slice(start, start + limit);
      const list_complete = start + limit >= allKeys.length;
      return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(start + limit) };
    },
  };
}

describe('(A) telemetryDayBucketKey / telemetryDayBucketKeysInRange', () => {
  it('бъкетира по UTC ден (YYYY-MM-DD), независимо от часа в деня', () => {
    const d1 = Date.UTC(2026, 11, 3, 0, 0, 1); // 2026-12-03 00:00:01 UTC
    const d2 = Date.UTC(2026, 11, 3, 23, 59, 59); // 2026-12-03 23:59:59 UTC
    expect(telemetryDayBucketKey(d1)).toBe('telemetrydayidx:2026-12-03');
    expect(telemetryDayBucketKey(d2)).toBe('telemetrydayidx:2026-12-03');
  });
  it('различни дни -> различни бъкети', () => {
    expect(telemetryDayBucketKey(Date.UTC(2026, 11, 3))).not.toBe(telemetryDayBucketKey(Date.UTC(2026, 11, 4)));
  });
  it('keysInRange изброява всеки ден от since до until, включително краищата', () => {
    const since = Date.UTC(2026, 11, 1);
    const until = Date.UTC(2026, 11, 3, 23, 0);
    const keys = telemetryDayBucketKeysInRange(since, until);
    expect(keys).toEqual(['telemetrydayidx:2026-12-01', 'telemetrydayidx:2026-12-02', 'telemetrydayidx:2026-12-03']);
  });
});

describe('(A) appendTelemetryDayIndex / loadTelemetryRecordsByDayRange', () => {
  it('append + lookup basic round-trip', async () => {
    const kv = makeKv();
    const at = Date.UTC(2026, 11, 3, 10, 0, 0);
    await appendTelemetryDayIndex({ ALERT_STATE: kv }, 'telemetry:BTCUSDT:1000:mean_reversion', at);
    const bucket = JSON.parse(await kv.get(telemetryDayBucketKey(at)));
    expect(bucket).toEqual(['telemetry:BTCUSDT:1000:mean_reversion']);
  });
  it('dedup - повторен append на СЪЩИЯ ключ не дублира', async () => {
    const kv = makeKv();
    const at = Date.UTC(2026, 11, 3);
    await appendTelemetryDayIndex({ ALERT_STATE: kv }, 'telemetry:BTCUSDT:1000:mean_reversion', at);
    await appendTelemetryDayIndex({ ALERT_STATE: kv }, 'telemetry:BTCUSDT:1000:mean_reversion', at);
    const bucket = JSON.parse(await kv.get(telemetryDayBucketKey(at)));
    expect(bucket).toHaveLength(1);
  });
  it('FIFO cap при TELEMETRY_DAY_INDEX_MAX_PER_DAY', async () => {
    const at = Date.UTC(2026, 11, 3);
    const seed = { [telemetryDayBucketKey(at)]: JSON.stringify(Array.from({ length: TELEMETRY_DAY_INDEX_MAX_PER_DAY }, (_, i) => `k${i}`)) };
    const kv = makeKv(seed);
    await appendTelemetryDayIndex({ ALERT_STATE: kv }, 'kNEW', at);
    const bucket = JSON.parse(await kv.get(telemetryDayBucketKey(at)));
    expect(bucket).toHaveLength(TELEMETRY_DAY_INDEX_MAX_PER_DAY);
    expect(bucket[bucket.length - 1]).toBe('kNEW');
    expect(bucket).not.toContain('k0');
  });
  it('loadTelemetryRecordsByDayRange чете през множество дневни бъкети, филтрира строго по [since,until]', async () => {
    const d1 = Date.UTC(2026, 11, 1, 12);
    const d2 = Date.UTC(2026, 11, 2, 12);
    const d3 = Date.UTC(2026, 11, 3, 12); // извън диапазона по-долу
    const rec1 = { symbol: 'BTCUSDT', at: d1, decision: 'confirmed', setupMode: 'mean_reversion' };
    const rec2 = { symbol: 'ETHUSDT', at: d2, decision: 'veto', setupMode: 'trend_continuation' };
    const rec3 = { symbol: 'SOLUSDT', at: d3, decision: 'missed', setupMode: 'mean_reversion' };
    const kv = makeKv({
      [telemetryDayBucketKey(d1)]: JSON.stringify(['telemetry:BTCUSDT:' + d1 + ':mean_reversion']),
      [telemetryDayBucketKey(d2)]: JSON.stringify(['telemetry:ETHUSDT:' + d2 + ':trend_continuation']),
      [telemetryDayBucketKey(d3)]: JSON.stringify(['telemetry:SOLUSDT:' + d3 + ':mean_reversion']),
      ['telemetry:BTCUSDT:' + d1 + ':mean_reversion']: JSON.stringify(rec1),
      ['telemetry:ETHUSDT:' + d2 + ':trend_continuation']: JSON.stringify(rec2),
      ['telemetry:SOLUSDT:' + d3 + ':mean_reversion']: JSON.stringify(rec3),
    });
    const { records, truncated, totalIndexed } = await loadTelemetryRecordsByDayRange({ ALERT_STATE: kv }, d1, d2);
    expect(records.map(r => r.symbol).sort()).toEqual(['BTCUSDT', 'ETHUSDT']); // SOLUSDT (d3) е извън диапазона
    expect(truncated).toBe(false);
    expect(totalIndexed).toBe(2);
  });
  it('READ-CAP (TELEMETRY_DAY_RANGE_READ_MAX) - над прага взима само последните N, truncated:true', async () => {
    const at = Date.UTC(2026, 11, 3);
    const n = TELEMETRY_DAY_RANGE_READ_MAX + 20;
    const seed = { [telemetryDayBucketKey(at)]: JSON.stringify(Array.from({ length: n }, (_, i) => `telemetry:S${i}:${at}:mean_reversion`)) };
    for (let i = 0; i < n; i++) {
      seed[`telemetry:S${i}:${at}:mean_reversion`] = JSON.stringify({ symbol: `S${i}`, at, decision: 'confirmed', setupMode: 'mean_reversion' });
    }
    const kv = makeKv(seed);
    const { records, truncated, totalIndexed } = await loadTelemetryRecordsByDayRange({ ALERT_STATE: kv }, at, at + 1);
    expect(truncated).toBe(true);
    expect(totalIndexed).toBe(n);
    expect(records).toHaveLength(TELEMETRY_DAY_RANGE_READ_MAX);
  });
  it('липсващ env.ALERT_STATE/since/until -> празен резултат, не хвърля', async () => {
    expect(await loadTelemetryRecordsByDayRange({}, 1, 2)).toEqual({ records: [], truncated: false, totalIndexed: 0, possiblePerDayCap: false });
  });
  it('КОНКУРЕНТНОСТ (2026-12-04, открито при живо 502 след 300с) - get() се извикват НАВЕДНЪЖ по батч, не последователно едно по едно', async () => {
    const at = Date.UTC(2026, 11, 3);
    const n = TELEMETRY_DAY_RANGE_BATCH_SIZE * 3 + 7; // няколко пълни батча + остатък
    const seed = { [telemetryDayBucketKey(at)]: JSON.stringify(Array.from({ length: n }, (_, i) => `telemetry:S${i}:${at}:mean_reversion`)) };
    for (let i = 0; i < n; i++) seed[`telemetry:S${i}:${at}:mean_reversion`] = JSON.stringify({ symbol: `S${i}`, at, decision: 'confirmed', setupMode: 'mean_reversion' });
    let maxConcurrent = 0, current = 0;
    const kv = {
      get: async (k) => {
        current++; maxConcurrent = Math.max(maxConcurrent, current);
        await new Promise(r => setTimeout(r, 5));
        current--;
        return seed[k] ?? null;
      },
    };
    const { records } = await loadTelemetryRecordsByDayRange({ ALERT_STATE: kv }, at, at + 1);
    expect(records).toHaveLength(n);
    expect(maxConcurrent).toBeGreaterThan(1); // реално паралелно, не 1 по 1
    expect(maxConcurrent).toBeLessThanOrEqual(TELEMETRY_DAY_RANGE_BATCH_SIZE);
  });
});

describe('(B) SOFTENED - buildTelemetrySummary totalSoftened + bySetupMode', () => {
  it('softened се брои само за confirmed+liqSoftVetoed, не за veto/missed', () => {
    const records = [
      { symbol: 'A', decision: 'confirmed', liqSoftVetoed: true, setupMode: 'trend_continuation' },
      { symbol: 'B', decision: 'confirmed', liqSoftVetoed: false, setupMode: 'trend_continuation' },
      { symbol: 'C', decision: 'veto', liqSoftVetoed: true, setupMode: 'mean_reversion' }, // не би трябвало да е възможно, но не трябва да се брои
      { symbol: 'D', decision: 'missed', setupMode: 'mean_reversion' },
    ];
    const summary = buildTelemetrySummary(records);
    expect(summary.totalSoftened).toBe(1);
    expect(summary.bySetupMode.trend_continuation.softened).toBe(1);
    expect(summary.bySetupMode.mean_reversion.softened).toBe(0);
  });
});

describe('(C) POST /telemetry-day-index-backfill', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/telemetry-day-index-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });

  it('индексира ВСИЧКИ съществуващи telemetry: записи по правилните дневни бъкети, done:true', async () => {
    const d1 = Date.UTC(2026, 11, 1);
    const d2 = Date.UTC(2026, 11, 2);
    const kv = makeKv({
      [`telemetry:BTCUSDT:${d1}:mean_reversion`]: JSON.stringify({ symbol: 'BTCUSDT', at: d1, decision: 'confirmed', setupMode: 'mean_reversion' }),
      [`telemetry:ETHUSDT:${d2}:trend_continuation`]: JSON.stringify({ symbol: 'ETHUSDT', at: d2, decision: 'veto', setupMode: 'trend_continuation' }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(2);
    expect(body.indexed).toBe(2);
    expect(body.done).toBe(true);
    const { records } = await loadTelemetryRecordsByDayRange({ ALERT_STATE: kv }, d1, d2);
    expect(records).toHaveLength(2);
  });

  it('повтаря се безопасно (dedup) - НЕ дублира при втори проход', async () => {
    const d1 = Date.UTC(2026, 11, 1);
    const kv = makeKv({ [`telemetry:BTCUSDT:${d1}:mean_reversion`]: JSON.stringify({ symbol: 'BTCUSDT', at: d1, decision: 'confirmed', setupMode: 'mean_reversion' }) });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const bucket = JSON.parse(await kv.get(telemetryDayBucketKey(d1)));
    expect(bucket).toHaveLength(1);
  });

  it('пагинира с cursor, когато страницата не е пълна', async () => {
    const d1 = Date.UTC(2026, 11, 1);
    const d2 = Date.UTC(2026, 11, 2);
    const kv = makeKv({
      [`telemetry:BTCUSDT:${d1}:mean_reversion`]: JSON.stringify({ symbol: 'BTCUSDT', at: d1, decision: 'confirmed', setupMode: 'mean_reversion' }),
      [`telemetry:ETHUSDT:${d2}:trend_continuation`]: JSON.stringify({ symbol: 'ETHUSDT', at: d2, decision: 'veto', setupMode: 'trend_continuation' }),
    });
    const res1 = await call('?token=tok&pageSize=1', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&pageSize=1&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});

describe('(D) GET /tc-lifecycle?since=&until= - day-range path с MR/TC разграничение', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/tc-lifecycle${qs}`), env, { waitUntil() {} });
  const baseEnv = (kv) => ({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });

  it('без since/until - старото поведение остава непипнато (само trend_continuation, без telemetrySummary)', async () => {
    const rec = { symbol: 'BTCUSDT', at: 1000, decision: 'confirmed', setupMode: 'trend_continuation' };
    const kv = makeKv({ 'telemetry:BTCUSDT:1000:trend_continuation': JSON.stringify(rec) });
    const res = await call('?token=tok', baseEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entryEvaluationCount).toBe(1);
    expect(body.telemetrySummary).toBeNull();
  });

  it('с since/until - връща И mean_reversion И trend_continuation записи, telemetrySummary.bySetupMode разграничава двете', async () => {
    const d1 = Date.UTC(2026, 11, 1, 10);
    const d2 = Date.UTC(2026, 11, 1, 11);
    const mrRec = { symbol: 'BTCUSDT', at: d1, decision: 'confirmed', setupMode: 'mean_reversion' };
    const tcRec = { symbol: 'ETHUSDT', at: d2, decision: 'veto', setupMode: 'trend_continuation' };
    const kv = makeKv({
      [telemetryDayBucketKey(d1)]: JSON.stringify([`telemetry:BTCUSDT:${d1}:mean_reversion`, `telemetry:ETHUSDT:${d2}:trend_continuation`]),
      [`telemetry:BTCUSDT:${d1}:mean_reversion`]: JSON.stringify(mrRec),
      [`telemetry:ETHUSDT:${d2}:trend_continuation`]: JSON.stringify(tcRec),
    });
    const since = Date.UTC(2026, 11, 1);
    const until = Date.UTC(2026, 11, 1, 23, 59);
    const res = await call(`?token=tok&since=${since}&until=${until}`, baseEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entryEvaluationCount).toBe(1); // tcEntryRecords филтрира само trend_continuation, за старото summary
    expect(body.telemetrySummary).not.toBeNull();
    expect(body.telemetrySummary.bySetupMode.mean_reversion.confirmed).toBe(1);
    expect(body.telemetrySummary.bySetupMode.trend_continuation.veto).toBe(1);
  });

  it('since/until игнорира се, ако е подаден ?symbol= (symbol filter запазва старото поведение)', async () => {
    const rec = { symbol: 'BTCUSDT', at: 1000, decision: 'confirmed', setupMode: 'trend_continuation' };
    const kv = makeKv({ 'telemetry:BTCUSDT:1000:trend_continuation': JSON.stringify(rec) });
    const res = await call('?token=tok&symbol=BTCUSDT&since=1&until=2', baseEnv(kv));
    const body = await res.json();
    expect(body.telemetrySummary).toBeNull();
  });
});

describe('(E) GET /telemetry?since=&until= - day-range path (truncation фикс, 2026-12-04)', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/telemetry${qs}`), env, { waitUntil() {} });
  const baseEnv = (kv) => ({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });

  it('без since/until - старото поведение остава непипнато', async () => {
    const rec = { symbol: 'BTCUSDT', at: 1000, decision: 'confirmed', setupMode: 'trend_continuation' };
    const kv = makeKv({ 'telemetry:BTCUSDT:1000:trend_continuation': JSON.stringify(rec) });
    const res = await call('?token=tok', baseEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.truncated).toBe(false);
  });

  it('с ?symbol= - since/until игнорира day-range пътя (префиксът вече е безопасен)', async () => {
    const rec = { symbol: 'BTCUSDT', at: 1000, decision: 'confirmed', setupMode: 'mean_reversion' };
    const kv = makeKv({ 'telemetry:BTCUSDT:1000:mean_reversion': JSON.stringify(rec) });
    const res = await call('?token=tok&symbol=BTCUSDT&since=1&until=2000', baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(1);
  });

  it('с since/until (без symbol) - чете през дневния индекс, truncated:false за малка извадка, честен брой отвъд старите 500/2000 капове', async () => {
    const d1 = Date.UTC(2026, 11, 1, 10);
    const d2 = Date.UTC(2026, 11, 1, 11);
    const mrRec = { symbol: 'BTCUSDT', at: d1, decision: 'confirmed', direction: 'long', setupMode: 'mean_reversion' };
    const tcRec = { symbol: 'ETHUSDT', at: d2, decision: 'veto', direction: 'short', setupMode: 'trend_continuation' };
    const kv = makeKv({
      [telemetryDayBucketKey(d1)]: JSON.stringify([`telemetry:BTCUSDT:${d1}:mean_reversion`, `telemetry:ETHUSDT:${d2}:trend_continuation`]),
      [`telemetry:BTCUSDT:${d1}:mean_reversion`]: JSON.stringify(mrRec),
      [`telemetry:ETHUSDT:${d2}:trend_continuation`]: JSON.stringify(tcRec),
    });
    const since = Date.UTC(2026, 11, 1);
    const until = Date.UTC(2026, 11, 1, 23, 59);
    const res = await call(`?token=tok&since=${since}&until=${until}`, baseEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.truncated).toBe(false);
    expect(body.summary.bySetupMode.mean_reversion.confirmed).toBe(1);
    expect(body.summary.bySetupMode.trend_continuation.veto).toBe(1);
  });

  it('decision/direction филтрите продължават да работят И на day-range пътя', async () => {
    const d1 = Date.UTC(2026, 11, 1, 10);
    const confirmedRec = { symbol: 'BTCUSDT', at: d1, decision: 'confirmed', direction: 'long', setupMode: 'mean_reversion' };
    const vetoRec = { symbol: 'ETHUSDT', at: d1, decision: 'veto', direction: 'short', setupMode: 'mean_reversion' };
    const kv = makeKv({
      [telemetryDayBucketKey(d1)]: JSON.stringify([`telemetry:BTCUSDT:${d1}:mean_reversion`, `telemetry:ETHUSDT:${d1}:mean_reversion`]),
      [`telemetry:BTCUSDT:${d1}:mean_reversion`]: JSON.stringify(confirmedRec),
      [`telemetry:ETHUSDT:${d1}:mean_reversion`]: JSON.stringify(vetoRec),
    });
    const since = Date.UTC(2026, 11, 1);
    const until = Date.UTC(2026, 11, 1, 23, 59);
    const res = await call(`?token=tok&since=${since}&until=${until}&decision=confirmed`, baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].symbol).toBe('BTCUSDT');
  });
});
