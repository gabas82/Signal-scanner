// LIQ_RELAY_DOWN / LIQ_RELAY_RECOVERED автоматично предупреждение +
// LIQ_CONTEXT_UNAVAILABLE маркиране (2026-11-30, директива на собственика
// след RELAY_TOKEN 401 инцидента - "трябва ни известие, не ръчно откриване
// 8ч+ по-късно" + "пазим всички сигнали от прекъсването, маркирани отделно,
// не ги смесваме със статистиката при пълен ликвидационен контекст").
import { describe, it, expect, afterEach } from 'vitest';
import {
  isLiqContextUnavailable, KNOWN_LIQ_OUTAGE_WINDOWS, classifyLiqRelayHealthTick,
  checkLiqRelayHealth, LIQ_RELAY_HEALTH_KV_KEY, WATCHLIST,
  buildTelemetryRecord, buildMrExperimentalSignal,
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
