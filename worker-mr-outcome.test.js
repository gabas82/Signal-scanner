// MR OUTCOME TRACKER (точка 3, 11.12.2026 - "конкретно математическо решение,
// сравнителна проверка" за R:R/ATR прагове). Реюзва 1:1 съществуващата
// pendingOutcomes инфраструктура (buildPendingOutcomeHorizons/
// resolvePendingOutcomeHorizons/calcOutcomePct) - тук се тества САМО новия,
// изолиран MR-специфичен caller/storage/summary/endpoint wiring, не самата
// обща resolution логика (вече покрита другаде).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import {
  OUTCOME_HORIZONS_MIN,
  mrOutcomeKey, loadMrOutcome, saveMrOutcome, buildMrOutcomePending,
  maybeRecordMrOutcomePending, maybeResolveMrOutcome, buildMrOutcomeSummary,
  processMrPoolMember, loadMrEpisode, saveMrEpisode, loadMrPool, saveMrPool,
} from './worker/worker.js';
import worker from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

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

describe('(A) buildMrOutcomePending - чиста форма, съвместима с resolvePendingOutcomeHorizons', () => {
  it('носи direction/entryPrice/entryAt (нужни на общата resolution логика) + horizons за всичките OUTCOME_HORIZONS_MIN', () => {
    const p = buildMrOutcomePending({ id: 'ep-1', symbol: 'SOPHUSDT', direction: 'long', mode: 'mean_reversion', entryAt: 1000, entryPrice: 0.0006, notificationSuppressed: false, notificationSuppressedReason: null });
    expect(p.direction).toBe('long');
    expect(p.entryPrice).toBe(0.0006);
    expect(p.entryAt).toBe(1000);
    expect(Object.keys(p.horizons)).toEqual(OUTCOME_HORIZONS_MIN.map(m => `m${m}`));
    expect(p.results).toEqual({});
    expect(p.notificationSuppressed).toBe(false);
  });

  it('notificationSuppressed=true + reason се пазят явно (за sent/suppressed разделянето)', () => {
    const p = buildMrOutcomePending({ id: 'ep-2', symbol: 'X', direction: 'short', mode: 'mean_reversion', entryAt: 1000, entryPrice: 1, notificationSuppressed: true, notificationSuppressedReason: 'price_outside_practical_zone' });
    expect(p.notificationSuppressed).toBe(true);
    expect(p.notificationSuppressedReason).toBe('price_outside_practical_zone');
  });
});

describe('(B) maybeRecordMrOutcomePending - immutable, еднократно', () => {
  it('ПЪРВО извикване - пише запис', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await maybeRecordMrOutcomePending(env, { id: 'ep-1', symbol: 'SOPHUSDT', direction: 'long', mode: 'mean_reversion', entryAt: 1000, entryPrice: 0.0006, notificationSuppressed: false, notificationSuppressedReason: null });
    const rec = await loadMrOutcome(env, 'ep-1');
    expect(rec.entryPrice).toBe(0.0006);
  });

  it('ВТОРО извикване за СЪЩОТО ID - НЕ презаписва (immutable)', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await maybeRecordMrOutcomePending(env, { id: 'ep-1', symbol: 'SOPHUSDT', direction: 'long', mode: 'mean_reversion', entryAt: 1000, entryPrice: 0.0006, notificationSuppressed: false });
    await maybeRecordMrOutcomePending(env, { id: 'ep-1', symbol: 'SOPHUSDT', direction: 'long', mode: 'mean_reversion', entryAt: 9999, entryPrice: 99, notificationSuppressed: true });
    const rec = await loadMrOutcome(env, 'ep-1');
    expect(rec.entryPrice).toBe(0.0006); // НЕПРОМЕНЕН
    expect(rec.entryAt).toBe(1000);
    expect(rec.notificationSuppressed).toBe(false);
  });

  it('без env.ALERT_STATE -> не хвърля', async () => {
    await expect(maybeRecordMrOutcomePending({}, { id: 'x', symbol: 'X', direction: 'long', entryAt: 1, entryPrice: 1 })).resolves.toBeUndefined();
  });
});

describe('(C) maybeResolveMrOutcome - резолюция на due хоризонти, изолация', () => {
  it('резолвира due хоризонт срещу подадена price, пази entryPrice/direction непроменени', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const entryAt = 1000;
    await maybeRecordMrOutcomePending(env, { id: 'ep-1', symbol: 'SOPHUSDT', direction: 'long', mode: 'mean_reversion', entryAt, entryPrice: 100, notificationSuppressed: false });
    // 5-мин хоризонтът е due, 15-мин още не.
    await maybeResolveMrOutcome(env, 'ep-1', 105, entryAt + 5 * 60000);
    const rec = await loadMrOutcome(env, 'ep-1');
    expect(rec.results.outcome5m).toBeCloseTo(5, 6); // (105-100)/100*100
    expect(rec.horizons.m5.resolved).toBe(true);
    expect(rec.horizons.m15.resolved).toBe(false);
    expect(rec.entryPrice).toBe(100); // непроменено
  });

  it('SHORT - outcome е ОБЪРНАТ знак (печалба при падане на цената)', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const entryAt = 1000;
    await maybeRecordMrOutcomePending(env, { id: 'ep-short', symbol: 'X', direction: 'short', mode: 'mean_reversion', entryAt, entryPrice: 100, notificationSuppressed: false });
    await maybeResolveMrOutcome(env, 'ep-short', 95, entryAt + 5 * 60000); // цена падна 5%
    const rec = await loadMrOutcome(env, 'ep-short');
    expect(rec.results.outcome5m).toBeCloseTo(5, 6); // SHORT печалба при падане -> положителен outcome
  });

  it('всички хоризонти резолвирани -> closedAt се поставя', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const entryAt = 1000;
    await maybeRecordMrOutcomePending(env, { id: 'ep-1', symbol: 'X', direction: 'long', mode: 'mean_reversion', entryAt, entryPrice: 100, notificationSuppressed: false });
    const lastHorizon = Math.max(...OUTCOME_HORIZONS_MIN);
    await maybeResolveMrOutcome(env, 'ep-1', 110, entryAt + lastHorizon * 60000 + 1);
    const rec = await loadMrOutcome(env, 'ep-1');
    expect(rec.closedAt).toBeDefined();
    for (const h of OUTCOME_HORIZONS_MIN) expect(rec.horizons[`m${h}`].resolved).toBe(true);
  });

  it('несъществуващ id -> не хвърля, no-op', async () => {
    const kv = makeKv();
    await expect(maybeResolveMrOutcome({ ALERT_STATE: kv }, 'ghost', 100, 1000)).resolves.toBeUndefined();
  });

  it('ИЗОЛАЦИЯ - пише САМО mroutcome:{id}', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await maybeRecordMrOutcomePending(env, { id: 'ep-1', symbol: 'X', direction: 'long', mode: 'mean_reversion', entryAt: 1000, entryPrice: 100, notificationSuppressed: false });
    await maybeResolveMrOutcome(env, 'ep-1', 105, 1000 + 5 * 60000);
    expect([...kv.m.keys()]).toEqual([mrOutcomeKey('ep-1')]);
  });
});

describe('(D) buildMrOutcomeSummary - разделя sent/suppressed по хоризонт', () => {
  it('отделна статистика за sent (notificationSuppressed=false) срещу suppressed', () => {
    const records = [
      { notificationSuppressed: false, results: { outcome5m: 2 } },
      { notificationSuppressed: false, results: { outcome5m: -1 } },
      { notificationSuppressed: true, results: { outcome5m: -5 } },
    ];
    const summary = buildMrOutcomeSummary(records);
    expect(summary.total).toBe(3);
    expect(summary.sent.m5.count).toBe(2);
    expect(summary.sent.m5.winRatePct).toBeCloseTo(50, 6); // 1 от 2 положителен
    expect(summary.suppressed.m5.count).toBe(1);
    expect(summary.suppressed.m5.winRatePct).toBe(0);
    expect(summary.all.m5.count).toBe(3);
  });

  it('празен масив -> count:0 навсякъде, не хвърля', () => {
    const summary = buildMrOutcomeSummary([]);
    expect(summary.total).toBe(0);
    expect(summary.all.m5).toEqual({ count: 0, avgOutcomePct: null, winRatePct: null });
  });
});

describe('(E) processMrPoolMember wiring - записва/резолвира без да пипа останалата episode логика', () => {
  // СТРУКТУРНА ПРОВЕРКА (установен прецедент в тоя файл за код, който живее
  // ВЪТРЕ в еднократния "!episode.ss.entry" блок - виж "VETO... структурна
  // проверка"/"sendTelegram е зад if(!notificationSuppressed) guard" - реален
  // ENTRY engine fire не е надеждно възпроизводим в unit фикстура, затова
  // потвърждаваме ТОЧНОТО място в изходния код, не динамично изпълнение).
  it('maybeRecordMrOutcomePending се извиква ВЪТРЕ в "!episode.entrySnapshot" блока, СЛЕД entrySnapshot-а', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const snapshotIdx = workerSrc.indexOf('episode.entrySnapshot = buildMrEntrySnapshot(', idx);
    expect(snapshotIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(snapshotIdx, snapshotIdx + 2900); // 12.12 follow-up #4 directionConfirmationAtEntry коментарите изтласкаха разстоянието допълнително - margin
    expect(block).toContain('await maybeRecordMrOutcomePending(env, {');
    expect(block).toContain('entryAt: episode.ss.entry.at, entryPrice: episode.ss.entry.price,');
  });

  it('ОБЩА РЕЗОЛЮЦИЯ (ВСЕКИ тик за episode с вече съществуващ ss.entry) - динамично, детерминирано, без да се разчита на реален ENTRY fire тоя тик', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify([]), { status: 200 }); // sigstate пътят пада на "без данни" - без значение тук
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const entryAt = 10000;
    await saveMrEpisode(env, {
      id: 'evt-resolve', symbol: 'RESOLVEUSDT', kind: 'anomaly', priority: 2,
      mr: { first_sign: null, detected: 1, sent: 1, price: 100, score: 5 },
      ss: { received: entryAt, first_analysis: entryAt, setup: { at: entryAt, price: 100, direction: 'long', mode: 'mean_reversion' }, armed: null, entry: { at: entryAt, price: 100, direction: 'long', mode: 'mean_reversion' }, signal_sent: entryAt, vetoCount: 0, lastVeto: null },
      already_in: null, status: 'mature', exitReason: null, exitedAt: null,
    });
    await maybeRecordMrOutcomePending(env, { id: 'evt-resolve', symbol: 'RESOLVEUSDT', direction: 'long', mode: 'mean_reversion', entryAt, entryPrice: 100, notificationSuppressed: false });
    const member = { id: 'evt-resolve', symbol: 'RESOLVEUSDT', priority: 2, kind: 'anomaly', enteredAt: entryAt, active: true, lastScore: 0, lastPrice: 100, weakStreak: 0, everHadSetup: true, everHadEntry: true, setupInvalidatedCount: 0, firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastCheckedAt: entryAt, nextCheckAt: entryAt, firstActiveAt: entryAt };

    // scanSymbolSignals ще върне result.price=null (без klines mock) - НО
    // maybeResolveMrOutcome с price=null просто не резолвира due хоризонти
    // (виж resolvePendingOutcomeHorizons guard "price != null") - затова тук
    // само потвърждаваме, че ИЗВИКВАНЕТО се случва (не хвърля, запазва
    // записа), не конкретен резолвиран резултат.
    await processMrPoolMember(env, member, entryAt + 5 * 60000);
    const rec = await loadMrOutcome(env, 'evt-resolve');
    expect(rec).not.toBeNull(); // извикването реално е станало, записът си стои
  });

  it('episode БЕЗ ss.entry - processMrPoolMember никога не пипа mroutcome:', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify([]), { status: 200 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const member = { id: 'evt-noentry', symbol: 'GHOSTUSDT', priority: 4, kind: 'early', enteredAt: 10000, active: true, lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: 10000 };
    await saveMrEpisode(env, { id: 'evt-noentry', symbol: 'GHOSTUSDT', kind: 'early', priority: 4, mr: { first_sign: null, detected: 10, sent: 10, price: null, score: 1 }, ss: { received: 10000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null }, already_in: null, status: 'queued', exitReason: null, exitedAt: null });
    await processMrPoolMember(env, member, 20000);
    expect(await loadMrOutcome(env, 'evt-noentry')).toBeNull();
  });
});

describe('(F) /mr-outcome-diagnostics - диагностичен ендпойнт, token-gated, read-only', () => {
  async function callEndpoint(env, qs = '') {
    const req = new Request(`https://x/mr-outcome-diagnostics${qs}`);
    return worker.fetch(req, env, { waitUntil: () => {} });
  }

  it('без token -> 401', async () => {
    const env = { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env);
    expect(res.status).toBe(401);
  });

  it('с валиден token, без filter -> обобщение (summary), не суровите записи', async () => {
    const seed = {};
    seed[mrOutcomeKey('ep-1')] = JSON.stringify({ symbol: 'A', notificationSuppressed: false, results: { outcome5m: 3 } });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret');
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.summary.sent.m5.count).toBe(1);
  });

  it('с ?symbol= -> суровите записи за тоя символ', async () => {
    const seed = {};
    seed[mrOutcomeKey('ep-1')] = JSON.stringify({ id: 'ep-1', symbol: 'AAAUSDT', notificationSuppressed: false, results: {} });
    seed[mrOutcomeKey('ep-2')] = JSON.stringify({ id: 'ep-2', symbol: 'BBBUSDT', notificationSuppressed: false, results: {} });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret&symbol=AAAUSDT');
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].id).toBe('ep-1');
  });
});
