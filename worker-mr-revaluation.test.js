// MR СИГНАЛНА ПРЕОЦЕНКА (точка 9, 11.12.2026 - "четиричасовата преоценка...
// своевременно обезсилване при установена невалидност преди този срок...
// Първоначалният ENTRY snapshot остава непроменяем... не изпращай
// дублиращи ENTRY сигнали"). Реюзва calcDynamicMrRiskReward 1:1 (вече
// тестван отделно в worker-mr-integration.test.js) - тук се тества САМО
// новия, изолиран verdict/запис/известие/wiring слой.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import {
  classifyMrRevaluationVerdict, MR_REVALUATION_MOVE_FRACTION_THRESHOLD, buildMrRevaluationRationale,
  buildMrRevaluationRecord, mrRevaluationKey, loadMrRevaluation, saveMrRevaluation,
  buildMrRevaluationMessage, maybeRunMrRevaluation, buildMrRevaluationSummary,
  processMrPoolMember, loadMrEpisode, saveMrEpisode,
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

describe('(A) classifyMrRevaluationVerdict - verdict от dynamicRR.status + R:R сравнение', () => {
  it('dynamicRR=null -> null', () => {
    expect(classifyMrRevaluationVerdict(null, { direction: 'long', riskPct: 5 })).toBeNull();
  });
  it("status='tp_reached' -> 'strengthened' (целта е достигната)", () => {
    expect(classifyMrRevaluationVerdict({ status: 'tp_reached' }, { direction: 'long', riskPct: 5 })).toBe('strengthened');
  });
  it("status='invalidation_breached' -> 'invalidated'", () => {
    expect(classifyMrRevaluationVerdict({ status: 'invalidation_breached' }, { direction: 'long', riskPct: 5 })).toBe('invalidated');
  });
  it("status='sl_breached_needs_reassessment' -> 'invalidated'", () => {
    expect(classifyMrRevaluationVerdict({ status: 'sl_breached_needs_reassessment' }, { direction: 'short', riskPct: 5 })).toBe('invalidated');
  });
  it('status active, priceMovedSinceEntryPct=null (недостатъчни данни) -> valid, никога страна без база', () => {
    expect(classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: null }, { direction: 'long', riskPct: 5 })).toBe('valid');
  });
  it('status active, exp.riskPct липсва/0 -> valid (без база за сравнение)', () => {
    expect(classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: 10 }, { direction: 'long', riskPct: null })).toBe('valid');
    expect(classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: 10 }, { direction: 'long', riskPct: 0 })).toBe('valid');
  });
  it('LONG, цената се е движила В ПОЛЗА с >= 25% от оригиналния риск -> strengthened', () => {
    // riskPct=10, threshold=0.25 -> нужно движение >= 2.5% в полза (positive за LONG)
    const v = classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: 3 }, { direction: 'long', riskPct: 10 });
    expect(v).toBe('strengthened');
  });
  it('LONG, цената се е движила СРЕЩУ с >= 25% от риска -> weakened', () => {
    const v = classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: -3 }, { direction: 'long', riskPct: 10 });
    expect(v).toBe('weakened');
  });
  it('SHORT - СИМЕТРИЧНО обърнат знак (движение НАДОЛУ е "в полза" за SHORT)', () => {
    const favorable = classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: -3 }, { direction: 'short', riskPct: 10 });
    expect(favorable).toBe('strengthened');
    const unfavorable = classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: 3 }, { direction: 'short', riskPct: 10 });
    expect(unfavorable).toBe('weakened');
  });
  it('движение ПОД прага (напр. точно на границата минус epsilon) -> valid', () => {
    const justBelow = (MR_REVALUATION_MOVE_FRACTION_THRESHOLD * 10) - 0.01; // leaves fraction < threshold
    const v = classifyMrRevaluationVerdict({ status: 'active', priceMovedSinceEntryPct: justBelow }, { direction: 'long', riskPct: 10 });
    expect(v).toBe('valid');
  });
  it("status='max_chase_breached' (позицията вече е отворена) - третиран както 'active', R:R-базиран verdict", () => {
    const v = classifyMrRevaluationVerdict({ status: 'max_chase_breached', priceMovedSinceEntryPct: 3 }, { direction: 'long', riskPct: 10 });
    expect(v).toBe('strengthened');
  });
});

describe('(B) buildMrRevaluationRationale - кратка обосновка по статус/verdict', () => {
  it('tp_reached', () => { expect(buildMrRevaluationRationale({ status: 'tp_reached' }, 'strengthened')).toMatch(/TP/); });
  it('invalidation_breached', () => { expect(buildMrRevaluationRationale({ status: 'invalidation_breached' }, 'invalidated')).toMatch(/обезсилване/); });
  it('sl_breached_needs_reassessment', () => { expect(buildMrRevaluationRationale({ status: 'sl_breached_needs_reassessment' }, 'invalidated')).toMatch(/SL/); });
  it('strengthened (active)', () => { expect(buildMrRevaluationRationale({ status: 'active' }, 'strengthened')).toMatch(/полза/); });
  it('weakened (active)', () => { expect(buildMrRevaluationRationale({ status: 'active' }, 'weakened')).toMatch(/срещу/); });
  it('valid (default)', () => { expect(buildMrRevaluationRationale({ status: 'active' }, 'valid')).toMatch(/нормалните граници/); });
});

describe('(C) buildMrRevaluationRecord - чиста форма', () => {
  it('носи всички очаквани полета от dynamicRR + verdict + rationale', () => {
    const dynamicRR = { status: 'active', currentPrice: 105, priceMovedSinceEntryPct: 5, riskPct: 3, rewardPct: 8, netRiskRewardRatio: 2.1, originalNetRiskRewardRatio: 1.8 };
    const record = buildMrRevaluationRecord({ dynamicRR, verdict: 'strengthened', now: 1000, trigger: 'deadline' });
    expect(record).toMatchObject({
      at: 1000, trigger: 'deadline', verdict: 'strengthened', status: 'active',
      currentPrice: 105, priceMovedSinceEntryPct: 5, remainingRiskPct: 3, remainingRewardPct: 8,
      netRiskRewardRatio: 2.1, originalNetRiskRewardRatio: 1.8,
    });
    expect(typeof record.rationale).toBe('string');
  });
});

describe('(D) loadMrRevaluation/saveMrRevaluation - KV wiring', () => {
  it('без ALERT_STATE -> default shape', async () => {
    expect(await loadMrRevaluation({}, 'ep-1')).toEqual({ id: 'ep-1', revaluations: [] });
  });
  it('липсващ ключ -> default shape, ключ е mrrevaluation:{id}', async () => {
    const env = { ALERT_STATE: makeKv() };
    expect(await loadMrRevaluation(env, 'ep-1')).toEqual({ id: 'ep-1', revaluations: [] });
    expect(mrRevaluationKey('ep-1')).toBe('mrrevaluation:ep-1');
  });
  it('save после load - roundtrip', async () => {
    const env = { ALERT_STATE: makeKv() };
    await saveMrRevaluation(env, 'ep-1', { id: 'ep-1', symbol: 'XUSDT', revaluations: [{ verdict: 'valid' }] });
    expect(await loadMrRevaluation(env, 'ep-1')).toEqual({ id: 'ep-1', symbol: 'XUSDT', revaluations: [{ verdict: 'valid' }] });
  });
});

describe('(E) buildMrRevaluationMessage - текст на известието', () => {
  const baseRecord = {
    trigger: 'deadline', verdict: 'strengthened', status: 'active', currentPrice: 1.23,
    priceMovedSinceEntryPct: 4.5, remainingRiskPct: 2, remainingRewardPct: 10,
    netRiskRewardRatio: 3.1, originalNetRiskRewardRatio: 2.0, rationale: 'тестова обосновка',
  };
  it('съдържа посока/символ/verdict label/цена/движение/риск/потенциал/R:R/обосновка/непроменяемост', () => {
    const text = buildMrRevaluationMessage({ symbol: 'HYPERUSDT', direction: 'long', mode: 'mean_reversion', record: baseRecord });
    expect(text).toContain('HYPERUSDT');
    expect(text).toContain('LONG');
    expect(text).toContain('СЕ ЗАСИЛВА');
    expect(text).toContain('тестова обосновка');
    expect(text).toContain('Първоначалният ENTRY не се променя');
    expect(text).toContain('+4.50%');
    expect(text).toContain('2.00%');
    expect(text).toContain('10.00%');
  });
  it('SHORT символ се представя коректно', () => {
    const text = buildMrRevaluationMessage({ symbol: 'ESPORTSUSDT', direction: 'short', mode: 'mean_reversion', record: baseRecord });
    expect(text).toContain('SHORT');
  });
  it('липсващ remainingRiskPct/remainingRewardPct (resolved статус) -> ясен fallback текст, не хвърля', () => {
    const resolvedRecord = { ...baseRecord, status: 'invalidation_breached', verdict: 'invalidated', remainingRiskPct: null, remainingRewardPct: null };
    const text = buildMrRevaluationMessage({ symbol: 'XUSDT', direction: 'long', mode: 'mean_reversion', record: resolvedRecord });
    expect(text).toContain('виж статус');
  });
  it("trigger='early_resolution' показва различен етикет от 'deadline'", () => {
    const early = buildMrRevaluationMessage({ symbol: 'XUSDT', direction: 'long', mode: 'mean_reversion', record: { ...baseRecord, trigger: 'early_resolution' } });
    const deadline = buildMrRevaluationMessage({ symbol: 'XUSDT', direction: 'long', mode: 'mean_reversion', record: baseRecord });
    expect(early).not.toBe(deadline);
    expect(early).toMatch(/преди/);
  });
});

describe('(F) maybeRunMrRevaluation - orchestration, еднократни тригери, нулево пипане на ENTRY snapshot', () => {
  function baseEpisode(overrides = {}) {
    return {
      id: 'ep-reval', symbol: 'HYPERUSDT', status: 'mature',
      ss: { entry: { at: 1000, price: 100, direction: 'long' }, signal_sent: 1000 },
      experimental: {
        direction: 'long', primarySl: 90, primaryTp: 120, invalidation: 85, maxChase: null,
        riskPct: 10, validUntil: 1000 + 4 * 3600000,
        costs: { totalCostPct: 0.5, netRiskRewardRatio: 1.8 },
      },
      ...overrides,
    };
  }

  it('episode=null -> no-op, не хвърля', async () => {
    const env = { ALERT_STATE: makeKv() };
    await expect(maybeRunMrRevaluation(env, null, { price: 100 }, 2000)).resolves.toBeUndefined();
  });
  it('без ss.entry -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    await maybeRunMrRevaluation(env, { ss: { entry: null } }, { price: 100 }, 2000);
    expect(env.ALERT_STATE.m.size).toBe(0);
  });
  it('без experimental -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    await maybeRunMrRevaluation(env, { ss: { entry: { price: 100 }, signal_sent: 1 } }, { price: 100 }, 2000);
    expect(env.ALERT_STATE.m.size).toBe(0);
  });
  it('signal_sent == null (суспендирано/REWATCH-pending известие, никога изпратено) -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    const episode = baseEpisode({ ss: { entry: { at: 1000, price: 100, direction: 'long' }, signal_sent: null } });
    await maybeRunMrRevaluation(env, episode, { price: 100 }, 2000);
    expect(env.ALERT_STATE.m.size).toBe(0);
  });
  it('dynamicRR=null (напр. result.price=null) -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    await maybeRunMrRevaluation(env, baseEpisode(), { price: null }, 2000);
    expect(env.ALERT_STATE.m.size).toBe(0);
  });
  it('нито early_resolution, нито deadline (active, преди validUntil) -> no-op, нищо не се записва/праща', async () => {
    const env = { ALERT_STATE: makeKv() };
    let sent = false;
    globalThis.fetch = async () => { sent = true; return new Response('ok'); };
    await maybeRunMrRevaluation(env, baseEpisode(), { price: 101 }, 1000 + 60000); // 1 мин по-късно, далеко от 4ч
    expect(env.ALERT_STATE.m.size).toBe(0);
    expect(sent).toBe(false);
  });

  it("EARLY RESOLUTION - SL достигнат ПРЕДИ 4ч срока -> записва trigger='early_resolution', verdict='invalidated', праща известие", async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    let sentText = null;
    globalThis.fetch = async (url, opts) => { sentText = opts?.body ? JSON.parse(opts.body).text : null; return new Response('ok'); };
    const episode = baseEpisode();
    await maybeRunMrRevaluation(env, episode, { price: 89 }, 1000 + 30 * 60000); // под SL=90, само 30 мин по-късно
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1);
    expect(state.revaluations[0].trigger).toBe('early_resolution');
    expect(state.revaluations[0].verdict).toBe('invalidated');
    expect(sentText).toContain('HYPERUSDT');
  });

  it('EARLY RESOLUTION - еднократно, повторен тик СЪС СЪЩИЯ резолвиран статус НЕ дублира записа/известието', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    let sendCount = 0;
    globalThis.fetch = async () => { sendCount++; return new Response('ok'); };
    const episode = baseEpisode();
    await maybeRunMrRevaluation(env, episode, { price: 89 }, 1000 + 30 * 60000);
    await maybeRunMrRevaluation(env, episode, { price: 88 }, 1000 + 45 * 60000); // пак под SL, по-късен тик
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1); // НЕ 2
    expect(sendCount).toBe(1); // НЕ 2
  });

  it("DEADLINE - validUntil изтекъл, статус='active' -> trigger='deadline', verdict по R:R сравнение", async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    let sentText = null;
    globalThis.fetch = async (url, opts) => { sentText = opts?.body ? JSON.parse(opts.body).text : null; return new Response('ok'); };
    const episode = baseEpisode();
    // цена 104 - движение +4% от 100, риск 10% -> fraction=0.4 >= 0.25 -> strengthened
    await maybeRunMrRevaluation(env, episode, { price: 104 }, episode.experimental.validUntil + 60000);
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1);
    expect(state.revaluations[0].trigger).toBe('deadline');
    expect(state.revaluations[0].verdict).toBe('strengthened');
    expect(sentText).toContain('HYPERUSDT');
  });

  it('DEADLINE - еднократно, не дублира при следващ тик пак СЛЕД validUntil', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    let sendCount = 0;
    globalThis.fetch = async () => { sendCount++; return new Response('ok'); };
    const episode = baseEpisode();
    await maybeRunMrRevaluation(env, episode, { price: 104 }, episode.experimental.validUntil + 60000);
    await maybeRunMrRevaluation(env, episode, { price: 105 }, episode.experimental.validUntil + 120000);
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1);
    expect(sendCount).toBe(1);
  });

  it('DEADLINE НЕ се задейства, ако вече има EARLY RESOLUTION (дори validUntil да е изтекъл)', async () => {
    const env = { ALERT_STATE: makeKv() };
    globalThis.fetch = async () => new Response('ok');
    const episode = baseEpisode();
    await maybeRunMrRevaluation(env, episode, { price: 89 }, 1000 + 30 * 60000); // early_resolution (SL)
    await maybeRunMrRevaluation(env, episode, { price: 89 }, episode.experimental.validUntil + 60000); // СЛЕД validUntil, пак под SL
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1); // само early_resolution, НЕ добавен deadline
    expect(state.revaluations.map(r => r.trigger)).toEqual(['early_resolution']);
  });

  it('НИКОГА не пипа episode.entrySnapshot/episode.ss.entry/episode.experimental (ENTRY остава непроменяем)', async () => {
    const env = { ALERT_STATE: makeKv() };
    globalThis.fetch = async () => new Response('ok');
    const episode = baseEpisode({ entrySnapshot: { marker: 'original' } });
    const before = JSON.stringify({ entrySnapshot: episode.entrySnapshot, ss: episode.ss, experimental: episode.experimental });
    await maybeRunMrRevaluation(env, episode, { price: 104 }, episode.experimental.validUntil + 60000);
    const after = JSON.stringify({ entrySnapshot: episode.entrySnapshot, ss: episode.ss, experimental: episode.experimental });
    expect(after).toBe(before);
  });

  it('грешка в sendTelegram (мрежова) не хвърля навън (defensive try/catch)', async () => {
    const env = { ALERT_STATE: makeKv() };
    globalThis.fetch = async () => { throw new Error('network down'); };
    const episode = baseEpisode();
    await expect(maybeRunMrRevaluation(env, episode, { price: 89 }, 1000 + 30 * 60000)).resolves.toBeUndefined();
  });
});

describe('(G) buildMrRevaluationSummary - обобщение по ПОСЛЕДНИЯ verdict за всеки епизод', () => {
  it('празен масив -> count 0', () => {
    expect(buildMrRevaluationSummary([])).toEqual({ total: 0, byVerdict: {} });
  });
  it('брои по последния (не първия) verdict на всеки епизод', () => {
    const records = [
      { id: 'a', revaluations: [{ verdict: 'valid' }, { verdict: 'invalidated' }] }, // последен: invalidated
      { id: 'b', revaluations: [{ verdict: 'strengthened' }] },
      { id: 'c', revaluations: [] }, // без записи - прескача
    ];
    expect(buildMrRevaluationSummary(records)).toEqual({ total: 3, byVerdict: { invalidated: 1, strengthened: 1 } });
  });
});

describe('(H) wiring - структурна проверка', () => {
  it('maybeRunMrRevaluation се вика ВЪТРЕ в СЪЩИЯ "episode.ss.entry" guard, СЛЕД maybeResolveMrOutcome', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    expect(idx).toBeGreaterThan(-1);
    const guardIdx = workerSrc.indexOf('if (episode && episode.ss && episode.ss.entry) {', idx);
    expect(guardIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(guardIdx, guardIdx + 400);
    expect(block).toContain('await maybeResolveMrOutcome(env, member.id, result.price, now);');
    expect(block).toContain('await maybeRunMrRevaluation(env, episode, result, now);');
    expect(block.indexOf('maybeResolveMrOutcome')).toBeLessThan(block.indexOf('maybeRunMrRevaluation'));
  });
});

describe('(I) /mr-revaluation-diagnostics - диагностичен ендпойнт, token-gated, read-only', () => {
  async function callEndpoint(env, qs = '') {
    const req = new Request(`https://x/mr-revaluation-diagnostics${qs}`);
    return worker.fetch(req, env, { waitUntil: () => {} });
  }
  it('без token -> 401', async () => {
    const env = { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env);
    expect(res.status).toBe(401);
  });
  it('с валиден token, без filter -> count+summary+records', async () => {
    const seed = {};
    seed[mrRevaluationKey('ep-1')] = JSON.stringify({ id: 'ep-1', symbol: 'AUSDT', startedAt: 500, revaluations: [{ verdict: 'strengthened' }] });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret');
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.summary).toEqual({ total: 1, byVerdict: { strengthened: 1 } });
    expect(body.records[0].symbol).toBe('AUSDT');
  });
  it('с ?id= -> суровия запис за тоя епизод', async () => {
    const seed = {};
    seed[mrRevaluationKey('ep-2')] = JSON.stringify({ id: 'ep-2', symbol: 'BUSDT', revaluations: [{ verdict: 'weakened' }] });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret&id=ep-2');
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].id).toBe('ep-2');
  });
  it('?id= за непознат епизод -> count:0', async () => {
    const env = { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret&id=nope');
    const body = await res.json();
    expect(body.count).toBe(0);
  });
});
