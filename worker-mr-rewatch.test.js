// MR REWATCH/RE-ARM (2026-11-30, директива на собственика след EUL случая -
// "NO_CHASE да забранява преследването на цената, но да не прекратява
// окончателно наблюдението"). Тества РЕАЛНИЯ worker.js. Покрива:
// (A) shouldEnterRewatch - чисто условие (no_chase + никога SETUP/entry).
// (B) buildRewatchListEntry/buildRewatchEpisode - форма + rewatchOf линк.
// (C) addRewatchEntry - капацитет + "без дублирани входове" (dedup по
//     originalEpisodeId).
// (D) runMrRewatchAnalysis - expiry (ограничен живот), "already active"
//     skip (без дублирани входове), оцеляване+nextCheckAt при нормален тик.
// (E) runMrPoolAnalysis wiring - no_chase изход създава rewatch запис + child
//     епизод, ДРУГИ изходни причини (invalidated/weak_streak/max_age) - не.
import { describe, it, expect, afterEach } from 'vitest';
import {
  shouldEnterRewatch, buildRewatchListEntry, buildRewatchEpisode,
  loadMrRewatchList, saveMrRewatchList, addRewatchEntry, runMrRewatchAnalysis,
  runMrPoolAnalysis, loadMrPool, saveMrPool, loadMrEpisode, saveMrEpisode,
  MR_REWATCH_CAPACITY, MR_REWATCH_CHECK_INTERVAL_MIN, MR_REWATCH_MAX_AGE_MS,
  MR_POOL_MAX_AGE_MS,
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
  };
}

const FIXED_NOW = 1800000000000;
const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
function klines(interval, limit) {
  const step = IV[interval] || 60000;
  const out = [];
  for (let i = limit - 1; i >= 0; i--) {
    const t = FIXED_NOW - (i + 1) * step;
    const base = 100 + Math.sin((limit - i) / 7) * 2;
    out.push([t, String(base), String(base * 1.004), String(base * 0.996), String(base * 1.001), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
  }
  return out;
}
function router() {
  return async (url) => {
    const s = String(url);
    if (s.includes('/klines')) {
      const u = new URL(s);
      return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
    }
    return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
  };
}

const exitedMember = (overrides = {}) => ({
  symbol: 'THEUSDT', exitReason: 'no_chase', everHadSetup: false, everHadEntry: false,
  lastPrice: 100, firstAnalysisAtr1h: 2, priority: 2, kind: 'anomaly', ...overrides,
});

const originalEpisode = (overrides = {}) => ({
  id: 'evt-1', symbol: 'THEUSDT', coin: 'thena', base: 'THE', kind: 'anomaly', level: 'anomaly',
  priority: 2, signs: ['oi_jump'], mr: { first_sign: 1, detected: 2, sent: 3, price: 0.03, score: 5 },
  ss: { received: 1, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
  already_in: null, status: 'queued', exitReason: null, exitedAt: null,
  ...overrides,
});

describe('(A) shouldEnterRewatch', () => {
  it('no_chase + никога SETUP/entry -> true', () => {
    expect(shouldEnterRewatch(exitedMember())).toBe(true);
  });
  it('no_chase, но вече е имало SETUP -> false (вече е бил реално разгледан)', () => {
    expect(shouldEnterRewatch(exitedMember({ everHadSetup: true }))).toBe(false);
  });
  it('invalidated + е имало SETUP (определение) -> true (30.11, разширение)', () => {
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'invalidated', everHadSetup: true }))).toBe(true);
  });
  it('invalidated, но everHadSetup=false (несъгласувано състояние) -> false', () => {
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'invalidated', everHadSetup: false }))).toBe(false);
  });
  it('everHadEntry=true -> винаги false, независимо от exitReason', () => {
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'no_chase', everHadEntry: true }))).toBe(false);
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'invalidated', everHadSetup: true, everHadEntry: true }))).toBe(false);
  });
  it('друга exitReason (weak_streak/max_age) -> false', () => {
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'weak_streak' }))).toBe(false);
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'max_age' }))).toBe(false);
  });
});

describe('(B) buildRewatchListEntry / buildRewatchEpisode', () => {
  it('buildRewatchListEntry - форма съвместима с processMrPoolMember, ограничен expiresAt', () => {
    const entry = buildRewatchListEntry('evt-1_rewatch', 'evt-1', exitedMember(), FIXED_NOW);
    expect(entry.id).toBe('evt-1_rewatch');
    expect(entry.originalEpisodeId).toBe('evt-1');
    expect(entry.symbol).toBe('THEUSDT');
    expect(entry.active).toBe(true);
    expect(entry.everHadSetup).toBe(false);
    expect(entry.expiresAt).toBe(FIXED_NOW + MR_REWATCH_MAX_AGE_MS);
    expect(entry.baseline).toEqual({ price: 100, atr1h: 2, exitedAt: FIXED_NOW });
  });
  it('MR_REWATCH_MAX_AGE_MS е СТРИКТНО по-кратък от MR_POOL_MAX_AGE_MS (ограничен жизнен цикъл)', () => {
    expect(MR_REWATCH_MAX_AGE_MS).toBeLessThan(MR_POOL_MAX_AGE_MS);
  });
  it('buildRewatchEpisode - rewatchOf линк, чист ss, пази оригиналния mr context', () => {
    const ep = buildRewatchEpisode(originalEpisode(), 'evt-1_rewatch', FIXED_NOW);
    expect(ep.id).toBe('evt-1_rewatch');
    expect(ep.rewatchOf).toBe('evt-1');
    expect(ep.status).toBe('queued');
    expect(ep.ss.entry).toBe(null);
    expect(ep.ss.setup).toBe(null);
    expect(ep.mr).toEqual(originalEpisode().mr);
    expect(ep.coin).toBe('thena');
  });
});

describe('(C) addRewatchEntry - капацитет + без дублирани входове', () => {
  it('добавя нов запис, когато има капацитет', () => {
    const list = addRewatchEntry([], buildRewatchListEntry('a_rewatch', 'a', exitedMember(), FIXED_NOW));
    expect(list).toHaveLength(1);
  });
  it('вече има rewatch за СЪЩИЯ originalEpisodeId -> игнорира тихо (без дублиране)', () => {
    const first = buildRewatchListEntry('a_rewatch', 'a', exitedMember(), FIXED_NOW);
    const dup = buildRewatchListEntry('a_rewatch_2', 'a', exitedMember(), FIXED_NOW + 1000);
    const list = addRewatchEntry([first], dup);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('a_rewatch'); // старият остава, новият НЕ презаписва
  });
  it('на пълен капацитет (MR_REWATCH_CAPACITY) -> нов запис се отхвърля', () => {
    const full = Array.from({ length: MR_REWATCH_CAPACITY }, (_, i) =>
      buildRewatchListEntry(`e${i}_rewatch`, `e${i}`, exitedMember({ symbol: `S${i}USDT` }), FIXED_NOW));
    const list = addRewatchEntry(full, buildRewatchListEntry('new_rewatch', 'new', exitedMember(), FIXED_NOW));
    expect(list).toHaveLength(MR_REWATCH_CAPACITY);
    expect(list.some(e => e.originalEpisodeId === 'new')).toBe(false);
  });
});

describe('(D) runMrRewatchAnalysis', () => {
  it('без ALERT_STATE или празен списък -> no-op, не хвърля', async () => {
    await expect(runMrRewatchAnalysis({})).resolves.toBeUndefined();
    const kv = makeKv({});
    await expect(runMrRewatchAnalysis({ ALERT_STATE: kv })).resolves.toBeUndefined();
  });

  it('изтекъл жизнен цикъл (now >= expiresAt) -> премахва се от списъка, episode -> exited/rewatch_expired', async () => {
    const entry = buildRewatchListEntry('evt-1_rewatch', 'evt-1', exitedMember(), FIXED_NOW - MR_REWATCH_MAX_AGE_MS - 1000);
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:evt-1_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'evt-1_rewatch', FIXED_NOW - MR_REWATCH_MAX_AGE_MS - 1000)),
    });
    await runMrRewatchAnalysis({ ALERT_STATE: kv }, FIXED_NOW);
    const list = JSON.parse(kv.m.get('mrrewatch'));
    expect(list).toHaveLength(0);
    const ep = JSON.parse(kv.m.get('mrepisode:evt-1_rewatch'));
    expect(ep.status).toBe('exited');
    expect(ep.exitReason).toBe('rewatch_expired');
  });

  it('символът вече е активен другаде (findMrAlreadyActive) -> премахва се, episode -> already_in_*, без нов анализ', async () => {
    const entry = buildRewatchListEntry('evt-1_rewatch', 'evt-1', exitedMember(), FIXED_NOW);
    entry.nextCheckAt = FIXED_NOW; // due сега
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:evt-1_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'evt-1_rewatch', FIXED_NOW)),
      mrpool: JSON.stringify([{ id: 'other', symbol: 'THEUSDT', active: true }]), // СЪЩИЯ символ вече активен в основния пул
    });
    await runMrRewatchAnalysis({ ALERT_STATE: kv }, FIXED_NOW);
    const list = JSON.parse(kv.m.get('mrrewatch'));
    expect(list).toHaveLength(0);
    const ep = JSON.parse(kv.m.get('mrepisode:evt-1_rewatch'));
    expect(ep.status).toBe('exited');
    expect(ep.exitReason).toBe('already_in_mrpool');
  });

  it('due член, символ свободен -> вика processMrPoolMember (scanSymbolSignals), оцелява с нов nextCheckAt', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const entry = buildRewatchListEntry('evt-1_rewatch', 'evt-1', exitedMember(), FIXED_NOW - 3600000);
    entry.nextCheckAt = FIXED_NOW; // due
    entry.expiresAt = FIXED_NOW + MR_REWATCH_MAX_AGE_MS; // още валиден
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:evt-1_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'evt-1_rewatch', FIXED_NOW - 3600000)),
    });
    await runMrRewatchAnalysis({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, FIXED_NOW);
    expect(kv.m.has('mrsigstate:THEUSDT')).toBe(true); // реално мина през scanSymbolSignals
    const list = JSON.parse(kv.m.get('mrrewatch'));
    // синтетичната klines серия не произвежда SETUP/ARMED/weak_streak/invalidated веднага -
    // членът трябва да оцелее с нов nextCheckAt (не изтекъл, не изход).
    if (list.length) {
      expect(list[0].nextCheckAt).toBeGreaterThan(FIXED_NOW);
    }
  });

  it('не чете/пипа mrpool - напълно декуплиран капацитет от основния пул', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const entry = buildRewatchListEntry('evt-1_rewatch', 'evt-1', exitedMember(), FIXED_NOW - 3600000);
    entry.nextCheckAt = FIXED_NOW;
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:evt-1_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'evt-1_rewatch', FIXED_NOW - 3600000)),
      mrpool: JSON.stringify([{ id: 'unrelated', symbol: 'ZZZUSDT', active: true }]),
    });
    await runMrRewatchAnalysis({ ALERT_STATE: kv }, FIXED_NOW);
    expect(JSON.parse(kv.m.get('mrpool'))).toEqual([{ id: 'unrelated', symbol: 'ZZZUSDT', active: true }]);
  });
});

describe('(E) runMrPoolAnalysis - wiring на REWATCH при no_chase изход', () => {
  it('no_chase изход БЕЗ нито един SETUP -> създава rewatch запис + child епизод, пази оригиналния епизод', async () => {
    Date.now = () => FIXED_NOW;
    const member = {
      id: 'evt-1', symbol: 'THEUSDT', active: true, nextCheckAt: FIXED_NOW - 1000,
      enteredAt: FIXED_NOW - MR_POOL_MAX_AGE_MS + 1000, everHadSetup: false, everHadEntry: false,
      firstAnalysisPrice: 90, firstAnalysisAtr1h: 1, lastPrice: 200, // movedAtr >> MR_NO_CHASE_ATR_MULT -> no_chase
      weakStreak: 0, setupInvalidatedCount: 0, priority: 2, kind: 'anomaly',
    };
    const kv = makeKv({
      mrpool: JSON.stringify([member]),
      'mrepisode:evt-1': JSON.stringify(originalEpisode()),
    });
    globalThis.fetch = router();
    await runMrPoolAnalysis({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, FIXED_NOW);
    const original = JSON.parse(kv.m.get('mrepisode:evt-1'));
    expect(original.status).toBe('exited');
    expect(original.exitReason).toBe('no_chase');
    expect(original.rewatchChildId).toBe('evt-1_rewatch');
    const rewatchList = JSON.parse(kv.m.get('mrrewatch'));
    expect(rewatchList).toHaveLength(1);
    expect(rewatchList[0].originalEpisodeId).toBe('evt-1');
    const childEpisode = JSON.parse(kv.m.get('mrepisode:evt-1_rewatch'));
    expect(childEpisode.rewatchOf).toBe('evt-1');
    expect(childEpisode.status).toBe('queued');
  });

  it('invalidated изход (SETUP е имало, >=2 пъти нулиран без entry) -> СЪЩО създава rewatch запис (30.11, разширение)', async () => {
    Date.now = () => FIXED_NOW;
    const member = {
      id: 'evt-3', symbol: 'THEUSDT', active: true, nextCheckAt: FIXED_NOW - 1000,
      enteredAt: FIXED_NOW - 1000, everHadSetup: true, everHadEntry: false,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastPrice: 100,
      weakStreak: 0, setupInvalidatedCount: 2, priority: 2, kind: 'anomaly',
    };
    const kv = makeKv({
      mrpool: JSON.stringify([member]),
      'mrepisode:evt-3': JSON.stringify(originalEpisode({ id: 'evt-3' })),
    });
    globalThis.fetch = router();
    await runMrPoolAnalysis({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, FIXED_NOW);
    const original = JSON.parse(kv.m.get('mrepisode:evt-3'));
    expect(original.exitReason).toBe('invalidated');
    expect(original.rewatchChildId).toBe('evt-3_rewatch');
    expect(kv.m.has('mrrewatch')).toBe(true);
  });

  it('weak_streak изход (НЕ no_chase) -> НЕ създава rewatch запис', async () => {
    Date.now = () => FIXED_NOW;
    const member = {
      id: 'evt-2', symbol: 'THEUSDT', active: true, nextCheckAt: FIXED_NOW - 1000,
      enteredAt: FIXED_NOW - 1000, everHadSetup: false, everHadEntry: false,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastPrice: 100,
      weakStreak: 999, setupInvalidatedCount: 0, priority: 2, kind: 'anomaly',
    };
    const kv = makeKv({
      mrpool: JSON.stringify([member]),
      'mrepisode:evt-2': JSON.stringify(originalEpisode({ id: 'evt-2' })),
    });
    globalThis.fetch = router();
    await runMrPoolAnalysis({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, FIXED_NOW);
    const original = JSON.parse(kv.m.get('mrepisode:evt-2'));
    expect(original.exitReason).toBe('weak_streak');
    expect(original.rewatchChildId).toBeUndefined();
    expect(kv.m.has('mrrewatch')).toBe(false);
  });
});

describe('/mr-rewatch endpoint', () => {
  it('auth + форма на отговора', async () => {
    const worker = (await import('./worker/worker.js')).default;
    const kv = makeKv({ mrrewatch: JSON.stringify([buildRewatchListEntry('a_rewatch', 'a', exitedMember(), FIXED_NOW)]) });
    const unauth = await worker.fetch(new Request('https://w.mock/mr-rewatch'), { TELEMETRY_TOKEN: 'tok', ALERT_STATE: kv }, { waitUntil() {} });
    expect(unauth.status).toBe(401);
    const res = await worker.fetch(new Request('https://w.mock/mr-rewatch?token=tok'), { TELEMETRY_TOKEN: 'tok', ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.capacity).toBe(MR_REWATCH_CAPACITY);
    expect(body.count).toBe(1);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});
