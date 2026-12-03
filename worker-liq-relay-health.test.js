// LIQ_RELAY_DOWN / LIQ_RELAY_RECOVERED автоматично предупреждение +
// LIQ_CONTEXT_UNAVAILABLE маркиране (2026-11-30, директива на собственика
// след RELAY_TOKEN 401 инцидента - "трябва ни известие, не ръчно откриване
// 8ч+ по-късно" + "пазим всички сигнали от прекъсването, маркирани отделно,
// не ги смесваме със статистиката при пълен ликвидационен контекст").
import { describe, it, expect, afterEach } from 'vitest';
import {
  isLiqContextUnavailable, KNOWN_LIQ_OUTAGE_WINDOWS, classifyLiqRelayHealthTick,
  checkLiqRelayHealth, LIQ_RELAY_HEALTH_KV_KEY, WATCHLIST, loadLiqRelayLiveState,
  buildTelemetryRecord, buildMrExperimentalSignal,
  TELEMETRY_RECENT_INDEX_KEY, TELEMETRY_RECENT_INDEX_MAX,
  buildRecentTelemetryIndexEntry, appendRecentTelemetryIndex,
} from './worker/worker.js';
import worker from './worker/worker.js';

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

const OUTAGE = KNOWN_LIQ_OUTAGE_WINDOWS[0];

describe('isLiqContextUnavailable', () => {
  it('false преди регистрирания прозорец', () => {
    expect(isLiqContextUnavailable(OUTAGE.startMs - 1)).toBe(false);
  });
  it('true на началната граница (включителна)', () => {
    expect(isLiqContextUnavailable(OUTAGE.startMs)).toBe(true);
  });
  it('true по средата на прозореца', () => {
    expect(isLiqContextUnavailable((OUTAGE.startMs + OUTAGE.endMs) / 2)).toBe(true);
  });
  it('true на крайната граница (включителна)', () => {
    expect(isLiqContextUnavailable(OUTAGE.endMs)).toBe(true);
  });
  it('false след регистрирания прозорец', () => {
    expect(isLiqContextUnavailable(OUTAGE.endMs + 1)).toBe(false);
  });
  it('false за null/невалиден timestamp (никога не хвърля)', () => {
    expect(isLiqContextUnavailable(null)).toBe(false);
    expect(isLiqContextUnavailable(undefined)).toBe(false);
    expect(isLiqContextUnavailable(NaN)).toBe(false);
  });
});

describe('classifyLiqRelayHealthTick', () => {
  const diagFor = (status) => ({ last: { status } });
  it('всички символи "ok" -> down=false', () => {
    const entries = WATCHLIST.map(w => ({ symbol: w.symbol, diag: diagFor('ok') }));
    const tick = classifyLiqRelayHealthTick(entries);
    expect(tick.down).toBe(false);
    expect(tick.bad).toBe(0);
    expect(tick.total).toBe(WATCHLIST.length);
  });
  it('всички символи "http_error" -> down=true', () => {
    const entries = WATCHLIST.map(w => ({ symbol: w.symbol, diag: diagFor('http_error') }));
    const tick = classifyLiqRelayHealthTick(entries);
    expect(tick.down).toBe(true);
    expect(tick.bad).toBe(WATCHLIST.length);
    expect(tick.badSymbols).toHaveLength(WATCHLIST.length);
  });
  it('>=80% лоши (http_error/timeout/network смесено) -> down=true', () => {
    const n = WATCHLIST.length;
    const badCount = Math.ceil(n * 0.8);
    const statuses = ['http_error', 'timeout', 'network'];
    const entries = WATCHLIST.map((w, i) => ({
      symbol: w.symbol,
      diag: diagFor(i < badCount ? statuses[i % statuses.length] : 'ok'),
    }));
    const tick = classifyLiqRelayHealthTick(entries);
    expect(tick.down).toBe(true);
  });
  it('под 80% лоши -> down=false (напр. само 50%)', () => {
    const n = WATCHLIST.length;
    const badCount = Math.floor(n * 0.5);
    const entries = WATCHLIST.map((w, i) => ({
      symbol: w.symbol,
      diag: diagFor(i < badCount ? 'http_error' : 'ok'),
    }));
    const tick = classifyLiqRelayHealthTick(entries);
    expect(tick.down).toBe(false);
  });
  it('"empty"/"timeout" НЕ се броят като "лош" статус за empty (легитимен неутрален резултат)', () => {
    const entries = WATCHLIST.map(w => ({ symbol: w.symbol, diag: diagFor('empty') }));
    const tick = classifyLiqRelayHealthTick(entries);
    expect(tick.down).toBe(false);
    expect(tick.bad).toBe(0);
  });
  it('без нито един запис (всички diag=null) -> down=false, total=0 (никога фалшива тревога при празни данни)', () => {
    const entries = WATCHLIST.map(w => ({ symbol: w.symbol, diag: null }));
    const tick = classifyLiqRelayHealthTick(entries);
    expect(tick.down).toBe(false);
    expect(tick.total).toBe(0);
  });
});

function seedAllWatchlist(status) {
  const seed = {};
  for (const w of WATCHLIST) {
    seed[`liqdiag:${w.symbol}`] = JSON.stringify({ v: 1, last: { status } });
  }
  return seed;
}

describe('checkLiqRelayHealth - streak-базирано известие (3 тика преди alert)', () => {
  it('без LIQ_DIAG_ENABLED=1 -> no-op, никакъв KV запис', async () => {
    const kv = makeKv(seedAllWatchlist('http_error'));
    await checkLiqRelayHealth({ ALERT_STATE: kv });
    expect(kv.m.has(LIQ_RELAY_HEALTH_KV_KEY)).toBe(false);
  });

  it('без ALERT_STATE -> no-op, не хвърля', async () => {
    await expect(checkLiqRelayHealth({ LIQ_DIAG_ENABLED: '1' })).resolves.toBeUndefined();
  });

  it('1-ви и 2-ри "down" тик - streak расте, НЕ се праща известие още', async () => {
    const calls = [];
    globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return new Response('{}', { status: 200 }); };
    const kv = makeKv(seedAllWatchlist('http_error'));
    const env = { ALERT_STATE: kv, LIQ_DIAG_ENABLED: '1' };
    await checkLiqRelayHealth(env);
    let state = JSON.parse(kv.m.get(LIQ_RELAY_HEALTH_KV_KEY));
    expect(state.streak).toBe(1);
    expect(state.alerted).toBe(false);
    await checkLiqRelayHealth(env);
    state = JSON.parse(kv.m.get(LIQ_RELAY_HEALTH_KV_KEY));
    expect(state.streak).toBe(2);
    expect(state.alerted).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('3-ти последователен "down" тик - праща LIQ_RELAY_DOWN ТОЧНО веднъж, следващи тикове не повтарят', async () => {
    // Таймаут > WHATSAPP_MIN_INTERVAL_MS (12с) - lastWhatsAppSendAt е
    // модулно състояние, споделено с предните тестове в тоя файл.
    const calls = [];
    globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return new Response('{}', { status: 200 }); };
    const kv = makeKv(seedAllWatchlist('http_error'));
    const env = { ALERT_STATE: kv, LIQ_DIAG_ENABLED: '1', CALLMEBOT_PHONE: '+1', TEXTMEBOT_APIKEY: 'k' };
    await checkLiqRelayHealth(env);
    await checkLiqRelayHealth(env);
    await checkLiqRelayHealth(env); // 3-ти тик - streak threshold
    const stateAfter3 = JSON.parse(kv.m.get(LIQ_RELAY_HEALTH_KV_KEY));
    expect(stateAfter3.alerted).toBe(true);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.some(c => decodeURIComponent(c.url).includes('LIQ_RELAY_DOWN'))).toBe(true);
    const callsBefore4th = calls.length;
    await checkLiqRelayHealth(env); // 4-ти - продължава да е down, не праща пак
    expect(calls.length).toBe(callsBefore4th);
  }, 20000);

  it('възстановяване след alert - праща LIQ_RELAY_RECOVERED ТОЧНО веднъж, после нулира streak/alerted', async () => {
    const calls = [];
    globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return new Response('{}', { status: 200 }); };
    const kv = makeKv({
      [LIQ_RELAY_HEALTH_KV_KEY]: JSON.stringify({ streak: 3, alerted: true, downSince: Date.now() - 900000 }),
      ...seedAllWatchlist('ok'),
    });
    const env = { ALERT_STATE: kv, LIQ_DIAG_ENABLED: '1', CALLMEBOT_PHONE: '+1', TEXTMEBOT_APIKEY: 'k' };
    await checkLiqRelayHealth(env);
    const state = JSON.parse(kv.m.get(LIQ_RELAY_HEALTH_KV_KEY));
    expect(state.streak).toBe(0);
    expect(state.alerted).toBe(false);
    expect(state.downSince).toBe(null);
    expect(calls.some(c => decodeURIComponent(c.url).includes('LIQ_RELAY_RECOVERED'))).toBe(true);
    const callsAfterRecovery = calls.length;
    await checkLiqRelayHealth(env); // пак здрав тик - без alerted преди, не праща пак
    expect(calls.length).toBe(callsAfterRecovery);
  }, 20000);

  it('healthy тикове докато streak < threshold - никога не праща, никога не трупа streak', async () => {
    const calls = [];
    globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return new Response('{}', { status: 200 }); };
    const kv = makeKv(seedAllWatchlist('ok'));
    const env = { ALERT_STATE: kv, LIQ_DIAG_ENABLED: '1', CALLMEBOT_PHONE: '+1', TEXTMEBOT_APIKEY: 'k' };
    await checkLiqRelayHealth(env);
    await checkLiqRelayHealth(env);
    expect(calls).toHaveLength(0);
    const state = JSON.parse(kv.m.get(LIQ_RELAY_HEALTH_KV_KEY));
    expect(state.streak).toBe(0);
  });
});

describe('LIQ_CONTEXT_UNAVAILABLE маркиране в persisted записи', () => {
  afterEach(() => { Date.now = realNow; });

  it('buildTelemetryRecord: liqContextUnavailable=true за запис, създаден в прекъснатия прозорец', () => {
    Date.now = () => OUTAGE.startMs + 60000;
    const rec = buildTelemetryRecord({
      symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupScore: 1, setupBreakdown: {},
      armedAt: Date.now(), structRef: 100, triggerClose: 101, atr5m: 1, triggerRange: 1,
      setupMode: 'mean_reversion',
    });
    expect(rec.liqContextUnavailable).toBe(true);
  });

  it('buildTelemetryRecord: liqContextUnavailable=false за запис извън прозореца', () => {
    Date.now = () => OUTAGE.endMs + 3600000;
    const rec = buildTelemetryRecord({
      symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupScore: 1, setupBreakdown: {},
      armedAt: Date.now(), structRef: 100, triggerClose: 101, atr5m: 1, triggerRange: 1,
      setupMode: 'mean_reversion',
    });
    expect(rec.liqContextUnavailable).toBe(false);
  });

  it('buildMrExperimentalSignal: liqContextUnavailable=true + dataQuality флаг в прекъснатия прозорец', () => {
    const now = OUTAGE.startMs + 3600000;
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 95 };
    const result = { atr1h: 1, support: 95, resistance: 105 };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now });
    expect(sig.liqContextUnavailable).toBe(true);
    expect(sig.dataQuality).toContain('liq_context_unavailable');
  });

  it('buildMrExperimentalSignal: liqContextUnavailable=false извън прекъснатия прозорец', () => {
    const now = OUTAGE.endMs + 3600000;
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 95 };
    const result = { atr1h: 1, support: 95, resistance: 105 };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now });
    expect(sig.liqContextUnavailable).toBe(false);
    expect(sig.dataQuality).not.toContain('liq_context_unavailable');
  });
});

describe('isLiqContextUnavailable - liveState (маркиране в реално време, докато инцидентът е активен)', () => {
  const freshNow = OUTAGE.endMs + 7 * 24 * 3600000; // далеч извън статичния регистър

  it('liveState.alerted=true + timestamp >= downSince -> true, дори извън статичния регистър', () => {
    const downSince = freshNow - 600000;
    expect(isLiqContextUnavailable(freshNow, { alerted: true, downSince })).toBe(true);
  });
  it('liveState.alerted=false -> не влияе, пада обратно на статичния регистър (false тук)', () => {
    expect(isLiqContextUnavailable(freshNow, { alerted: false, downSince: freshNow - 600000 })).toBe(false);
  });
  it('timestamp ПРЕДИ downSince -> false (инцидентът още не е бил активен тогава)', () => {
    const downSince = freshNow;
    expect(isLiqContextUnavailable(downSince - 600000, { alerted: true, downSince })).toBe(false);
  });
  it('liveState=null (по подразбиране) -> поведението не се променя спрямо статичния регистър', () => {
    expect(isLiqContextUnavailable(freshNow, null)).toBe(false);
    expect(isLiqContextUnavailable(OUTAGE.startMs + 1000, null)).toBe(true);
  });
  it('buildMrExperimentalSignal подава liqRelayLiveState към isLiqContextUnavailable (жив инцидент, извън статичния прозорец)', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 95 };
    const result = { atr1h: 1, support: 95, resistance: 105 };
    const liqRelayLiveState = { alerted: true, downSince: freshNow - 600000 };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: freshNow, liqRelayLiveState });
    expect(sig.liqContextUnavailable).toBe(true);
    expect(sig.dataQuality).toContain('liq_context_unavailable');
  });
});

describe('loadLiqRelayLiveState', () => {
  it('без ALERT_STATE -> null, не хвърля', async () => {
    await expect(loadLiqRelayLiveState({})).resolves.toBe(null);
  });
  it('без запазено състояние -> null', async () => {
    const kv = { get: async () => null };
    await expect(loadLiqRelayLiveState({ ALERT_STATE: kv })).resolves.toBe(null);
  });
  it('запазено състояние -> {downSince, alerted}, невалиден JSON -> null (никога не хвърля)', async () => {
    const kv1 = { get: async () => JSON.stringify({ streak: 3, alerted: true, downSince: 123 }) };
    await expect(loadLiqRelayLiveState({ ALERT_STATE: kv1 })).resolves.toEqual({ downSince: 123, alerted: true });
    const kv2 = { get: async () => 'not json' };
    await expect(loadLiqRelayLiveState({ ALERT_STATE: kv2 })).resolves.toBe(null);
  });
});

describe('buildRecentTelemetryIndexEntry', () => {
  it('извлича лек показалец от пълен telemetry record', () => {
    const record = {
      symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion',
      at: 123456, liqConfirm: 'confirm', liqContextUnavailable: true, vetoSource: null,
      setupScore: 5, chaseDistance: 1, // други полета, не трябва да влизат в показалеца
    };
    expect(buildRecentTelemetryIndexEntry(record)).toEqual({
      symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion',
      at: 123456, liqConfirm: 'confirm', liqContextUnavailable: true, vetoSource: null, softened: false,
    });
  });
  it('null-safe defaults (липсващи liqConfirm/vetoSource/liqContextUnavailable)', () => {
    const entry = buildRecentTelemetryIndexEntry({ symbol: 'ETHUSDT', direction: 'short', decision: 'veto', setupMode: 'trend_continuation', at: 1 });
    expect(entry.liqConfirm).toBe(null);
    expect(entry.liqContextUnavailable).toBe(false);
    expect(entry.vetoSource).toBe(null);
  });
  it('softened:true само когато decision=confirmed И liqSoftVetoed===true (2026-12-04)', () => {
    const entry = buildRecentTelemetryIndexEntry({ symbol: 'ETHUSDT', direction: 'short', decision: 'confirmed', setupMode: 'trend_continuation', at: 1, liqSoftVetoed: true });
    expect(entry.softened).toBe(true);
    const nonSoftened = buildRecentTelemetryIndexEntry({ symbol: 'ETHUSDT', direction: 'short', decision: 'confirmed', setupMode: 'trend_continuation', at: 1 });
    expect(nonSoftened.softened).toBe(false);
  });
});

describe('appendRecentTelemetryIndex', () => {
  function makeKv(seed = {}) {
    const m = new Map(Object.entries(seed));
    return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
  }
  it('добавя нов запис НАЙ-ОТГОРЕ (най-скорошен пръв)', async () => {
    const kv = makeKv({ [TELEMETRY_RECENT_INDEX_KEY]: JSON.stringify([{ symbol: 'OLD', at: 1 }]) });
    await appendRecentTelemetryIndex({ ALERT_STATE: kv }, { symbol: 'NEW', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion', at: 2 });
    const list = JSON.parse(kv.m.get(TELEMETRY_RECENT_INDEX_KEY));
    expect(list[0].symbol).toBe('NEW');
    expect(list[1].symbol).toBe('OLD');
  });
  it('капва дължината на TELEMETRY_RECENT_INDEX_MAX', async () => {
    const seedList = Array.from({ length: TELEMETRY_RECENT_INDEX_MAX }, (_, i) => ({ symbol: `S${i}`, at: i }));
    const kv = makeKv({ [TELEMETRY_RECENT_INDEX_KEY]: JSON.stringify(seedList) });
    await appendRecentTelemetryIndex({ ALERT_STATE: kv }, { symbol: 'NEWEST', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion', at: 999 });
    const list = JSON.parse(kv.m.get(TELEMETRY_RECENT_INDEX_KEY));
    expect(list).toHaveLength(TELEMETRY_RECENT_INDEX_MAX);
    expect(list[0].symbol).toBe('NEWEST');
  });
  it('без ALERT_STATE или при грешка -> не хвърля', async () => {
    await expect(appendRecentTelemetryIndex({}, { symbol: 'X', at: 1 })).resolves.toBeUndefined();
    const badKv = { get: async () => { throw new Error('kv down'); }, put: async () => {} };
    await expect(appendRecentTelemetryIndex({ ALERT_STATE: badKv }, { symbol: 'X', at: 1 })).resolves.toBeUndefined();
  });

  it('30.11 проверка по директива на собственика - КОНКУРЕНТНИ извиквания (Promise.all стил, без await между тях) НЕ губят записи', async () => {
    // Бавен KV mock - get()/put() с изкуствено забавяне, за да отвори реален
    // race прозорец между read-modify-write на различни символи (имитира
    // реалния сценарий: много символи пишат телеметрия в СЪЩИЯ тик). Key-
    // aware (отделен "store" на ключ) - appendRecentTelemetryIndex ОТ 2026-
    // 12-04 нататък пише и в отделен telemetrydayidx:{ден} ключ (виж
    // appendTelemetryDayIndex) - реално различен KV ключ, затова мока трябва
    // да го третира отделно, не като споделена единична променлива.
    const stores = new Map();
    const slowKv = {
      get: async (k) => { await new Promise(r => setTimeout(r, 5)); return stores.get(k) ?? null; },
      put: async (k, v) => { await new Promise(r => setTimeout(r, 5)); stores.set(k, v); },
    };
    const env = { ALERT_STATE: slowKv };
    const N = 10;
    const calls = Array.from({ length: N }, (_, i) =>
      appendRecentTelemetryIndex(env, { symbol: `SYM${i}`, direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion', at: i }));
    await Promise.all(calls); // НЕ await-ваме едно по едно - точно сценарият, който чупи read-modify-write без сериализация
    const list = JSON.parse(stores.get(TELEMETRY_RECENT_INDEX_KEY));
    expect(list).toHaveLength(N); // нито един изгубен запис
    const symbols = new Set(list.map(e => e.symbol));
    expect(symbols.size).toBe(N); // всичките N са различни и присъстват
  });
});

describe('/telemetry-recent ендпойнт - бърз path без пълно KV сканиране', () => {
  function makeKv(seed = {}) {
    const m = new Map(Object.entries(seed));
    return { get: async (k) => (m.has(k) ? m.get(k) : null), put: async () => { throw new Error('endpoint must not write'); } };
  }
  const call = (path, env) => worker.fetch(new Request(`https://w.mock${path}`), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('/telemetry-recent', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv({}) })).status).toBe(401);
    expect((await call('/telemetry-recent?token=bad', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv({}) })).status).toBe(401);
  });
  it('без ALERT_STATE -> 500', async () => {
    expect((await call('/telemetry-recent?token=tok', { TELEMETRY_TOKEN: 'tok' })).status).toBe(500);
  });
  it('празен индекс -> count 0, indexLength 0', async () => {
    const res = await call('/telemetry-recent?token=tok', { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv({}) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(0);
    expect(body.indexLength).toBe(0);
    expect(body.indexCapacity).toBe(TELEMETRY_RECENT_INDEX_MAX);
  });
  it('филтрира по symbol/decision/direction/since/until, в-memory, без KV четене над индекса', async () => {
    const index = [
      { symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion', at: 1000, liqConfirm: 'confirm', liqContextUnavailable: false, vetoSource: null },
      { symbol: 'ETHUSDT', direction: 'short', decision: 'veto', setupMode: 'trend_continuation', at: 2000, liqConfirm: null, liqContextUnavailable: true, vetoSource: 'flow' },
      { symbol: 'BTCUSDT', direction: 'short', decision: 'missed', setupMode: 'mean_reversion', at: 3000, liqConfirm: 'against', liqContextUnavailable: false, vetoSource: null },
    ];
    const env = { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv({ [TELEMETRY_RECENT_INDEX_KEY]: JSON.stringify(index) }) };
    const resAll = await call('/telemetry-recent?token=tok', env);
    expect((await resAll.json()).count).toBe(3);
    const resSym = await call('/telemetry-recent?token=tok&symbol=BTCUSDT', env);
    expect((await resSym.json()).count).toBe(2);
    const resDec = await call('/telemetry-recent?token=tok&decision=veto', env);
    expect((await resDec.json()).count).toBe(1);
    const resSince = await call('/telemetry-recent?token=tok&since=1500', env);
    const sinceBody = await resSince.json();
    expect(sinceBody.count).toBe(2);
    expect(sinceBody.entries.every(e => e.at >= 1500)).toBe(true);
    const resUntil = await call('/telemetry-recent?token=tok&until=1500', env);
    expect((await resUntil.json()).count).toBe(1);
  });
  it('limit се зачита, капнат на TELEMETRY_RECENT_INDEX_MAX', async () => {
    const index = Array.from({ length: 5 }, (_, i) => ({ symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupMode: 'mean_reversion', at: i }));
    const env = { TELEMETRY_TOKEN: 'tok', ALERT_STATE: makeKv({ [TELEMETRY_RECENT_INDEX_KEY]: JSON.stringify(index) }) };
    const res = await call('/telemetry-recent?token=tok&limit=2', env);
    const body = await res.json();
    expect(body.entries).toHaveLength(2);
    expect(body.count).toBe(5);
  });
});
