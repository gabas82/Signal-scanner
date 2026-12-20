// /telemetry RESPONSE-LEVEL TRUNCATION FIX (2026-12-20, собственик - доказан
// дефект на живо, LIQ 12ч доклад: заявка с decision=veto/confirmed върна 500
// от реално 821 филтрирани записа, но `truncated:false`). Старото `truncated`
// отразяваше САМО дали самото KV четене (day-range бъкети или плоския
// `telemetry:` скан) е било отрязано от TELEMETRY_DAY_RANGE_READ_MAX/
// MAX_KEYS_SCANNED - не и дали последващото `records.slice(0, limit)` реже
// допълнителни, вече изцяло прочетени и филтрирани записи. `count` винаги е
// бил честен (пълният филтриран брой), но клиент, който чете само
// `truncated`, погрешно е заключавал "имам цялата извадка".
//
// Тестовете тук доказват: (1) truncated вече е true и когато причината е
// само `limit` по-малко от `count` (без КV truncation), (2) truncated остава
// false, когато count<=limit, (3) новият `offset` параметър реално позволява
// странициране до пълната извадка, (4) съществуващата KV-level truncation
// семантика (day-range/scan cap) остава незасегната - truncated пак е true,
// дори offset+limit да покрива всичко върнато.
import { describe, it, expect } from 'vitest';
import { telemetryDayBucketKey } from './worker/worker.js';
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

function seedDayRangeRecords(day, n, { setupMode = 'trend_continuation', decision = 'veto', direction = 'long' } = {}) {
  const keys = [];
  const kv = {};
  for (let i = 0; i < n; i++) {
    const at = day + i * 1000;
    const key = `telemetry:SYM${i}USDT:${at}:${setupMode}`;
    keys.push(key);
    kv[key] = JSON.stringify({ symbol: `SYM${i}USDT`, at, decision, direction, setupMode });
  }
  kv[telemetryDayBucketKey(day)] = JSON.stringify(keys);
  return kv;
}

describe('/telemetry - честен truncated при limit-причинено рязане (day-range път)', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/telemetry${qs}`), env, { waitUntil() {} });
  const baseEnv = (kv) => ({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });

  it('821 филтрирани записа, limit=500 по подразбиране -> count:821, returnedCount:500, truncated:true (БЕЗ KV truncation)', async () => {
    const day = Date.UTC(2026, 11, 19);
    const kv = makeKv(seedDayRangeRecords(day, 821));
    const since = day;
    const until = day + 23 * 3600 * 1000;
    const res = await call(`?token=tok&since=${since}&until=${until}&decision=veto&limit=500`, baseEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(821);
    expect(body.returnedCount).toBe(500);
    expect(body.records.length).toBe(500);
    expect(body.limit).toBe(500);
    expect(body.offset).toBe(0);
    // Старият бъг: truncated оставаше false тук, защото day-range четенето
    // само по себе си не е било отрязано (821 < TELEMETRY_DAY_RANGE_READ_MAX).
    expect(body.truncated).toBe(true);
  });

  it('count <= limit -> truncated остава false (без регресия за малки извадки)', async () => {
    const day = Date.UTC(2026, 11, 19);
    const kv = makeKv(seedDayRangeRecords(day, 30));
    const since = day;
    const until = day + 23 * 3600 * 1000;
    const res = await call(`?token=tok&since=${since}&until=${until}&decision=veto&limit=500`, baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(30);
    expect(body.returnedCount).toBe(30);
    expect(body.truncated).toBe(false);
  });

  it('offset позволява реално странициране до пълната извадка (821 записа, limit=500)', async () => {
    const day = Date.UTC(2026, 11, 19);
    const kv = makeKv(seedDayRangeRecords(day, 821));
    const since = day;
    const until = day + 23 * 3600 * 1000;

    const page1 = await (await call(`?token=tok&since=${since}&until=${until}&decision=veto&limit=500&offset=0`, baseEnv(kv))).json();
    const page2 = await (await call(`?token=tok&since=${since}&until=${until}&decision=veto&limit=500&offset=500`, baseEnv(kv))).json();

    expect(page1.records.length).toBe(500);
    expect(page1.truncated).toBe(true);
    expect(page2.records.length).toBe(321);
    expect(page2.offset).toBe(500);
    // Втората страница покрива точно остатъка -> вече не е truncated.
    expect(page2.truncated).toBe(false);

    const allSymbols = new Set([...page1.records, ...page2.records].map(r => r.symbol));
    expect(allSymbols.size).toBe(821);
  });

  it('KV-level truncation (day-range над TELEMETRY_DAY_RANGE_READ_MAX) остава true дори offset+limit да покрие върнатата страница', async () => {
    const day = Date.UTC(2026, 11, 19);
    // TELEMETRY_DAY_RANGE_READ_MAX = 3000 - над него самото КV четене реже.
    const kv = makeKv(seedDayRangeRecords(day, 3100));
    const since = day;
    const until = day + 23 * 3600 * 1000;
    const res = await call(`?token=tok&since=${since}&until=${until}&decision=veto&limit=10&offset=0`, baseEnv(kv));
    const body = await res.json();
    expect(body.records.length).toBe(10);
    // Дори само 10 от общо малкото върнати (3000, вече отрязани на KV ниво) -
    // truncated трябва да остане true заради самия KV cap, не само лимита.
    expect(body.truncated).toBe(true);
  });

  it('episodeSummary/diagnostics продължават да се смятат върху ПЪЛНИЯ филтриран сет, не само върнатата страница', async () => {
    const day = Date.UTC(2026, 11, 19);
    const kv = makeKv(seedDayRangeRecords(day, 50));
    const since = day;
    const until = day + 23 * 3600 * 1000;
    const res = await call(`?token=tok&since=${since}&until=${until}&decision=veto&limit=5`, baseEnv(kv));
    const body = await res.json();
    expect(body.records.length).toBe(5);
    expect(body.episodeSummary.recordsAnalyzed).toBe(50);
    expect(body.diagnostics.setupModeMissingCount).toBe(0);
  });
});
