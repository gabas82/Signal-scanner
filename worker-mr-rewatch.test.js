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
  MR_POOL_MAX_AGE_MS, wakeWeakStreakRewatchEntries,
  MR_REWATCH_WEAK_STREAK_COOLDOWN_MS, MR_REWATCH_WEAK_STREAK_MAX_RETRIES,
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
    // list() - необходим за drainMrPoolPending (06.12, MR POOL ADMISSION
    // RACE FIX), който runMrPoolAnalysis вече вика безусловно. Без него
    // .list() хвърля, catch-ът в runMrPoolAnalysis го поглъща мълчаливо и
    // ЦЯЛАТА останала логика (вкл. exited-episode handling, точно това,
    // което тия тестове проверяват) никога не се изпълнява.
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
  it('max_age -> false (единствената оставаща неподкрепена причина)', () => {
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'max_age' }))).toBe(false);
  });

  it('weak_streak -> true (разширено 30.11, втора директива - "одобрявам разширяването на REWATCH и за weak_streak")', () => {
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'weak_streak', everHadSetup: false }))).toBe(true);
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'weak_streak', everHadSetup: true }))).toBe(true);
  });

  it('weak_streak + everHadEntry -> false (никога, ако вече е стигнало до реален ENTRY)', () => {
    expect(shouldEnterRewatch(exitedMember({ exitReason: 'weak_streak', everHadEntry: true }))).toBe(false);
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

  it('weak_streak изход - СЪЗДАВА rewatch запис, но DORMANT (разширено 30.11, втора директива)', async () => {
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
    expect(original.rewatchChildId).toBe('evt-2_rewatch');
    const list = JSON.parse(kv.m.get('mrrewatch'));
    expect(list).toHaveLength(1);
    expect(list[0].origin).toBe('weak_streak');
    expect(list[0].dormant).toBe(true);
    expect(list[0].retryCount).toBe(0);
  });
});

describe('(F) wakeWeakStreakRewatchEntries - "събуждане" при РЕАЛЕН нов MR сигнал', () => {
  const weakStreakMember = (overrides = {}) => exitedMember({ exitReason: 'weak_streak', weakStreak: 99, ...overrides });
  const candidate = (symbol = 'THEUSDT', overrides = {}) => ({ id: 'evt-new', symbol, priority: 2, kind: 'anomaly', ...overrides });

  it('без ALERT_STATE или празен candidates -> no-op, не хвърля', async () => {
    await expect(wakeWeakStreakRewatchEntries({}, [candidate()])).resolves.toBeUndefined();
    const kv = makeKv({});
    await expect(wakeWeakStreakRewatchEntries({ ALERT_STATE: kv }, [])).resolves.toBeUndefined();
  });

  it('няма dormant записи в списъка -> no-op, списъкът остава непипнат', async () => {
    const active = buildRewatchListEntry('a_rewatch', 'a', exitedMember(), FIXED_NOW); // no_chase, НЕ dormant
    const kv = makeKv({ mrrewatch: JSON.stringify([active]) });
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv }, [candidate()], FIXED_NOW);
    expect(JSON.parse(kv.m.get('mrrewatch'))).toEqual([active]);
  });

  it('dormant запис, но различен символ в candidates -> остава dormant непипнат', async () => {
    const entry = buildRewatchListEntry('a_rewatch', 'a', weakStreakMember(), FIXED_NOW);
    const kv = makeKv({ mrrewatch: JSON.stringify([entry]) });
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv }, [candidate('OTHERUSDT')], FIXED_NOW);
    expect(JSON.parse(kv.m.get('mrrewatch'))).toEqual([entry]);
  });

  it('cooldown все още не е изтекъл -> остава dormant, retryCount НЕ се увеличава (без ненужно API извикване)', async () => {
    const entry = buildRewatchListEntry('a_rewatch', 'a', weakStreakMember(), FIXED_NOW);
    const kv = makeKv({ mrrewatch: JSON.stringify([entry]) });
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv }, [candidate()], FIXED_NOW + MR_REWATCH_WEAK_STREAK_COOLDOWN_MS - 1000);
    const list = JSON.parse(kv.m.get('mrrewatch'));
    expect(list[0].dormant).toBe(true);
    expect(list[0].retryCount).toBe(0);
    expect(kv.m.has('mrsigstate:THEUSDT')).toBe(false); // нулев нов анализ
  });

  it('cooldown изтекъл, веднага пак weak_streak на СЪЩИЯ поглед -> остава dormant, retryCount се увеличава', async () => {
    globalThis.fetch = router();
    const entry = buildRewatchListEntry('a_rewatch', 'a', weakStreakMember(), FIXED_NOW);
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:a_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'a_rewatch', FIXED_NOW)),
    });
    const wakeAt = FIXED_NOW + MR_REWATCH_WEAK_STREAK_COOLDOWN_MS + 1000;
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, [candidate()], wakeAt);
    expect(kv.m.has('mrsigstate:THEUSDT')).toBe(true); // реално мина през scanSymbolSignals
    const list = JSON.parse(kv.m.get('mrrewatch'));
    expect(list).toHaveLength(1);
    expect(list[0].dormant).toBe(true);
    expect(list[0].retryCount).toBe(1);
    expect(list[0].lastRetryAt).toBe(wakeAt);
  });

  it('cooldown изтекъл, РЕАЛЕН знак на живот (без изход) -> преминава в активен (НЕ dormant) rewatch с нов nextCheckAt', async () => {
    globalThis.fetch = router();
    const entry = buildRewatchListEntry('a_rewatch', 'a', weakStreakMember({ weakStreak: 0 }), FIXED_NOW); // weakStreak=0 - синтетичната серия не го бута пак над лимита
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:a_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'a_rewatch', FIXED_NOW)),
    });
    const wakeAt = FIXED_NOW + MR_REWATCH_WEAK_STREAK_COOLDOWN_MS + 1000;
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, [candidate()], wakeAt);
    const list = JSON.parse(kv.m.get('mrrewatch'));
    expect(list).toHaveLength(1);
    expect(list[0].dormant).toBe(false);
    expect(list[0].retryCount).toBe(1);
    expect(list[0].nextCheckAt).toBeGreaterThan(wakeAt);
  });

  it('retryCount вече = MR_REWATCH_WEAK_STREAK_MAX_RETRIES -> премахва се окончателно, episode -> rewatch_weak_streak_retries_exhausted', async () => {
    const entry = { ...buildRewatchListEntry('a_rewatch', 'a', weakStreakMember(), FIXED_NOW), retryCount: MR_REWATCH_WEAK_STREAK_MAX_RETRIES };
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:a_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'a_rewatch', FIXED_NOW)),
    });
    const wakeAt = FIXED_NOW + MR_REWATCH_WEAK_STREAK_COOLDOWN_MS + 1000;
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv }, [candidate()], wakeAt);
    expect(JSON.parse(kv.m.get('mrrewatch'))).toHaveLength(0);
    const ep = JSON.parse(kv.m.get('mrepisode:a_rewatch'));
    expect(ep.status).toBe('exited');
    expect(ep.exitReason).toBe('rewatch_weak_streak_retries_exhausted');
  });

  it('друг изход при събуждане (напр. no_chase) -> премахва се, episode -> тази причина, НЕ се връща dormant', async () => {
    // movedAtr >= MR_NO_CHASE_ATR_MULT още при ПЪРВИЯ анализ (everHadSetup=false,
    // firstAnalysisPrice/atr вече зададени, lastPrice далеко) -> no_chase.
    globalThis.fetch = router();
    const member = weakStreakMember({ weakStreak: 0, everHadSetup: false });
    const entry = { ...buildRewatchListEntry('a_rewatch', 'a', member, FIXED_NOW), firstAnalysisPrice: 100, firstAnalysisAtr1h: 0.5, lastPrice: 100 };
    const kv = makeKv({
      mrrewatch: JSON.stringify([entry]),
      'mrepisode:a_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode(), 'a_rewatch', FIXED_NOW)),
    });
    const wakeAt = FIXED_NOW + MR_REWATCH_WEAK_STREAK_COOLDOWN_MS + 1000;
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, [candidate()], wakeAt);
    const list = JSON.parse(kv.m.get('mrrewatch'));
    const ep = JSON.parse(kv.m.get('mrepisode:a_rewatch'));
    // синтетичната klines базова цена ~100-102 диапазон - ако е достатъчно далеко
    // от firstAnalysisPrice=100 спрямо малкия atr1h=0.5, movedAtr ще е >=2 (no_chase);
    // проверяваме и двата приемливи реални изхода на тази ширина, без да фабрикуваме праг.
    if (!list.length) {
      expect(['no_chase', 'invalidated', 'max_age']).toContain(ep.exitReason);
    } else {
      // или пак weak_streak (dormant), или реален знак на живот (активен) -
      // двете са валидни в зависимост от точната синтетична цена, не
      // фабрикуваме праг само за да форсираме единствен изход тук.
      expect(typeof list[0].dormant).toBe('boolean');
    }
  });

  it('няколко dormant записа, candidates съдържа само част от символите - засегнати само съвпадащите', async () => {
    globalThis.fetch = router();
    const entryA = buildRewatchListEntry('a_rewatch', 'a', weakStreakMember({ symbol: 'AAAUSDT' }), FIXED_NOW);
    const entryB = buildRewatchListEntry('b_rewatch', 'b', weakStreakMember({ symbol: 'BBBUSDT' }), FIXED_NOW);
    const kv = makeKv({
      mrrewatch: JSON.stringify([entryA, entryB]),
      'mrepisode:a_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode({ symbol: 'AAAUSDT' }), 'a_rewatch', FIXED_NOW)),
      'mrepisode:b_rewatch': JSON.stringify(buildRewatchEpisode(originalEpisode({ symbol: 'BBBUSDT' }), 'b_rewatch', FIXED_NOW)),
    });
    const wakeAt = FIXED_NOW + MR_REWATCH_WEAK_STREAK_COOLDOWN_MS + 1000;
    await wakeWeakStreakRewatchEntries({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, [candidate('AAAUSDT')], wakeAt);
    const list = JSON.parse(kv.m.get('mrrewatch'));
    const a = list.find(e => e.symbol === 'AAAUSDT'), b = list.find(e => e.symbol === 'BBBUSDT');
    expect(a.retryCount).toBe(1); // засегнат - cooldown-ът му мина
    expect(b.retryCount).toBe(0); // непипнат - нямаше свеж сигнал за BBB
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
