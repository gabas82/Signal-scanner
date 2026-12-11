// MR СИГНАЛНА ПРЕОЦЕНКА (точка 9, 11.12.2026 + КОРЕКЦИЯ, 11.12.2026 сутрин -
// реални SOPH/AVAAI/ESPORTS преоценки показаха "виж статус" вместо реални
// числа за риск/потенциал/R:R, въпреки непроменени SL/TP). Коренът:
// max_chase_breached (почти неизбежен след минимално благоприятно движение,
// виж calcMrRevaluationRiskReward по-горе) нулираше риск/потенциал заради
// calcDynamicMrRiskReward-овия блокет isActive гейт. Тук се тества
// коригираната версия: реални числа за active/max_chase_breached, sticky
// invalidation/SL от целия ценов път (не само текущата цена), MFE/MAE.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import {
  classifyMrRevaluationVerdict, MR_REVALUATION_MOVE_FRACTION_THRESHOLD, buildMrRevaluationRationale,
  calcMrRevaluationRiskReward, classifyMrPathStatus, resolveMrRevaluationEffectiveStatus,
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

describe('(A) calcMrRevaluationRiskReward - локален recompute, ВИНАГИ смята, не null за active/max_chase_breached сценарии', () => {
  it('липсващ вход (currentPrice/primarySl/primaryTp) -> null', () => {
    expect(calcMrRevaluationRiskReward({ direction: 'long', currentPrice: null, primarySl: 90, primaryTp: 110 })).toBeNull();
  });
  it('LONG - реалните AVAAI/ESPORTS числа (ESPORTS пример): current~0.007913, SL=0.007673, TP=0.009135', () => {
    const r = calcMrRevaluationRiskReward({ direction: 'long', currentPrice: 0.007913, primarySl: 0.007673, primaryTp: 0.009135, totalCostPct: null });
    expect(r.riskPct).toBeCloseTo(3.03, 1);
    expect(r.rewardPct).toBeCloseTo(15.44, 1);
    expect(r.riskRewardRatio).toBeCloseTo(5.09, 1);
  });
  it('SHORT - симетрично (AVAAI пример): current~0.007773, SL=0.008053, TP=0.007331', () => {
    const r = calcMrRevaluationRiskReward({ direction: 'short', currentPrice: 0.007773, primarySl: 0.008053, primaryTp: 0.007331, totalCostPct: null });
    expect(r.riskPct).toBeCloseTo(3.59, 1);
    expect(r.rewardPct).toBeCloseTo(5.70, 1);
    expect(r.riskRewardRatio).toBeCloseTo(1.59, 1);
  });
  it('totalCostPct приспада нето от rewardPct, добавя към riskPct', () => {
    const r = calcMrRevaluationRiskReward({ direction: 'long', currentPrice: 100, primarySl: 95, primaryTp: 110, totalCostPct: 1 });
    expect(r.netRewardPct).toBeCloseTo(r.rewardPct - 1, 6);
    expect(r.netRiskPct).toBeCloseTo(r.riskPct + 1, 6);
  });
  it('без executionConfirmed -> executionConfirmed:false, priceBasis:"binance_analytical", непроменено поведение (Binance цена)', () => {
    const r = calcMrRevaluationRiskReward({ direction: 'long', currentPrice: 100, primarySl: 95, primaryTp: 110 });
    expect(r.executionConfirmed).toBe(false);
    expect(r.priceBasis).toBe('binance_analytical');
    expect(r.riskPct).toBeCloseTo(5, 6); // (100-95)/100*100
  });
  it('КОРЕКЦИЯ (12.12 т.8 follow-up) - executionConfirmed+executableRefPrice -> R:R спрямо MEXC ask/bid, НЕ спрямо currentPrice (Binance)', () => {
    // LONG: executableRefPrice (ask) е по-висок от currentPrice (Binance) - AVAAI-тип ситуация, "референтната свещ подвежда".
    const r = calcMrRevaluationRiskReward({ direction: 'long', currentPrice: 100, primarySl: 95, primaryTp: 110, executableRefPrice: 101, executionConfirmed: true });
    expect(r.executionConfirmed).toBe(true);
    expect(r.priceBasis).toBe('mexc_executable');
    expect(r.riskPct).toBeCloseTo((101 - 95) / 101 * 100, 6); // спрямо 101 (ask), НЕ 100 (Binance)
    expect(r.rewardPct).toBeCloseTo((110 - 101) / 101 * 100, 6);
  });
  it('executableRefPrice подаден, но executionConfirmed=false -> пада обратно към currentPrice (не доверяваме непотвърдена котировка)', () => {
    const r = calcMrRevaluationRiskReward({ direction: 'short', currentPrice: 100, primarySl: 105, primaryTp: 90, executableRefPrice: 99, executionConfirmed: false });
    expect(r.executionConfirmed).toBe(false);
    expect(r.riskPct).toBeCloseTo((105 - 100) / 100 * 100, 6); // спрямо 100, НЕ 99
  });
  it('SHORT симетрично - executionConfirmed+executableRefPrice (bid) -> R:R спрямо bid', () => {
    const r = calcMrRevaluationRiskReward({ direction: 'short', currentPrice: 100, primarySl: 105, primaryTp: 90, executableRefPrice: 98, executionConfirmed: true });
    expect(r.riskPct).toBeCloseTo((105 - 98) / 98 * 100, 6);
    expect(r.rewardPct).toBeCloseTo((98 - 90) / 98 * 100, 6);
  });
});

describe('(A2) calcMexcExecutionConfirmed - вече тестван директно в worker-mexc-fallback.test.js; тук само wiring-а на calcMrRevaluationRiskReward', () => {
  it('null executableRefPrice дори с executionConfirmed:true -> пада към currentPrice (защитно, никога NaN)', () => {
    const r = calcMrRevaluationRiskReward({ direction: 'long', currentPrice: 100, primarySl: 95, primaryTp: 110, executableRefPrice: null, executionConfirmed: true });
    expect(r.executionConfirmed).toBe(false);
    expect(r.riskPct).toBeCloseTo(5, 6);
  });
});

describe('(B) classifyMrPathStatus - РЕД-ов осъзнат обход на свещите (12.12 follow-up - "кое е достигнато първо")', () => {
  function candle(openTime, high, low) { return { openTime, high, low }; }
  it('LONG - само adverse (под invalidation) -> invalidation_breached', () => {
    const s = classifyMrPathStatus({ direction: 'long', candles: [candle(100, 95, 84)], entryAt: 100, primarySl: 85, invalidation: 88, primaryTp: 109 });
    expect(s.status).toBe('invalidation_breached');
  });
  it('LONG - под SL, НЕ под invalidation -> sl_breached_needs_reassessment', () => {
    const s = classifyMrPathStatus({ direction: 'long', candles: [candle(100, 100, 84)], entryAt: 100, primarySl: 85, invalidation: null, primaryTp: 109 });
    expect(s.status).toBe('sl_breached_needs_reassessment');
  });
  it('LONG - достигнат TP, нищо друго пробито -> tp_reached', () => {
    const s = classifyMrPathStatus({ direction: 'long', candles: [candle(100, 112, 99)], entryAt: 100, primarySl: 95, invalidation: 92, primaryTp: 110 });
    expect(s.status).toBe('tp_reached');
  });
  it('нищо пробито -> active', () => {
    const s = classifyMrPathStatus({ direction: 'long', candles: [candle(100, 103, 99)], entryAt: 100, primarySl: 95, invalidation: 92, primaryTp: 110 });
    expect(s.status).toBe('active');
  });
  it('SHORT - СИМЕТРИЧНО (adverse=high, favorable=low)', () => {
    const s = classifyMrPathStatus({ direction: 'short', candles: [candle(100, 116, 95)], entryAt: 100, primarySl: 115, invalidation: 112, primaryTp: 91 });
    expect(s.status).toBe('invalidation_breached');
  });
  // РЕД (НОВО, 12.12 follow-up) - ЗАМЕНЯ старото "worst-ever печели безусловно"
  it('TP достигнат ПЪРВО (по-рано във времето), SL пробит ПО-КЪСНО -> tp_reached остава, по-късният SL се игнорира', () => {
    const s = classifyMrPathStatus({
      direction: 'long', entryAt: 100, primarySl: 85, invalidation: 82, primaryTp: 110,
      candles: [candle(100, 112, 99), candle(400, 101, 80)], // свещ 1: TP(110) достигнат; свещ 2 (по-късно): под SL(85)/invalidation(82)
    });
    expect(s.status).toBe('tp_reached');
    expect(s.firstHitAt).toBe(100);
  });
  it('SL/invalidation пробит ПЪРВО, TP достигнат ПО-КЪСНО (възстановяване) -> sticky invalidation, по-късният TP се игнорира', () => {
    const s = classifyMrPathStatus({
      direction: 'long', entryAt: 100, primarySl: 85, invalidation: 82, primaryTp: 110,
      candles: [candle(100, 101, 80), candle(400, 112, 108)], // свещ 1: под invalidation(82); свещ 2 (по-късно): над TP(110)
    });
    expect(s.status).toBe('invalidation_breached');
    expect(s.firstHitAt).toBe(100);
  });
  it('TP и SL/invalidation достигнати в ЕДНА И СЪЩА свещ -> unconfirmed_sequence (честно "не знаем кое е първо")', () => {
    const s = classifyMrPathStatus({
      direction: 'long', entryAt: 100, primarySl: 85, invalidation: 82, primaryTp: 110,
      candles: [candle(100, 112, 80)], // ЕДНА свещ, high над TP И low под invalidation
    });
    expect(s.status).toBe('unconfirmed_sequence');
    expect(s.firstHitAt).toBe(100);
  });
  it('SHORT - СИМЕТРИЧНО unconfirmed_sequence (high над SL/invalidation И low под TP в една свещ)', () => {
    const s = classifyMrPathStatus({
      direction: 'short', entryAt: 100, primarySl: 115, invalidation: 118, primaryTp: 90,
      candles: [candle(100, 120, 89)],
    });
    expect(s.status).toBe('unconfirmed_sequence');
  });
  it('свещи ПРЕДИ entryAt се игнорират изцяло (същата конвенция като resolveTargetHits)', () => {
    const s = classifyMrPathStatus({
      direction: 'long', entryAt: 500, primarySl: 85, invalidation: 82, primaryTp: 110,
      candles: [candle(100, 200, 50)], // далеко извън нива, но ПРЕДИ entryAt - трябва да се пропусне
    });
    expect(s.status).toBe('active');
  });
});

describe('(C) resolveMrRevaluationEffectiveStatus', () => {
  it("path invalidation/SL ВИНАГИ печели, независимо от живия статус", () => {
    expect(resolveMrRevaluationEffectiveStatus('active', 'invalidation_breached')).toBe('invalidation_breached');
    expect(resolveMrRevaluationEffectiveStatus('max_chase_breached', 'sl_breached_needs_reassessment')).toBe('sl_breached_needs_reassessment');
    expect(resolveMrRevaluationEffectiveStatus('tp_reached', 'invalidation_breached')).toBe('invalidation_breached');
  });
  it("tp_reached (от живия ИЛИ пътя) печели, когато няма sticky invalidation/SL", () => {
    expect(resolveMrRevaluationEffectiveStatus('tp_reached', 'active')).toBe('tp_reached');
    expect(resolveMrRevaluationEffectiveStatus('active', 'tp_reached')).toBe('tp_reached');
  });
  it("иначе - живия статус непроменен (active/max_chase_breached минават directно)", () => {
    expect(resolveMrRevaluationEffectiveStatus('active', 'active')).toBe('active');
    expect(resolveMrRevaluationEffectiveStatus('max_chase_breached', 'active')).toBe('max_chase_breached');
  });
});

describe('(D) classifyMrRevaluationVerdict - нова сигнатура (effectiveStatus, priceMovedSinceEntryPct, exp)', () => {
  it('effectiveStatus=null -> null', () => {
    expect(classifyMrRevaluationVerdict(null, 5, { direction: 'long', riskPct: 5 })).toBeNull();
  });
  it("'tp_reached' -> 'strengthened'", () => {
    expect(classifyMrRevaluationVerdict('tp_reached', 10, { direction: 'long', riskPct: 5 })).toBe('strengthened');
  });
  it("'invalidation_breached'/'sl_breached_needs_reassessment' -> 'invalidated'", () => {
    expect(classifyMrRevaluationVerdict('invalidation_breached', -10, { direction: 'long', riskPct: 5 })).toBe('invalidated');
    expect(classifyMrRevaluationVerdict('sl_breached_needs_reassessment', -10, { direction: 'short', riskPct: 5 })).toBe('invalidated');
  });
  it("'max_chase_breached' - R:R-базиран verdict (СЪЩАТА логика като active)", () => {
    const v = classifyMrRevaluationVerdict('max_chase_breached', 3, { direction: 'long', riskPct: 10 });
    expect(v).toBe('strengthened'); // 3/10=0.3 >= 0.25 праг
  });
  it('липсващи данни -> valid, никога страна без база', () => {
    expect(classifyMrRevaluationVerdict('active', null, { direction: 'long', riskPct: 10 })).toBe('valid');
    expect(classifyMrRevaluationVerdict('active', 5, { direction: 'long', riskPct: null })).toBe('valid');
  });
  it("'unconfirmed_sequence' -> 'unconfirmed_sequence' (не отгатва страна)", () => {
    expect(classifyMrRevaluationVerdict('unconfirmed_sequence', 5, { direction: 'long', riskPct: 5 })).toBe('unconfirmed_sequence');
  });
});

describe('(E) buildMrRevaluationRationale - нова сигнатура + pathOverrode известие', () => {
  it('tp_reached', () => expect(buildMrRevaluationRationale('tp_reached', 'strengthened', false)).toMatch(/TP/));
  it('invalidation_breached, pathOverrode=false - обикновен текст', () => {
    expect(buildMrRevaluationRationale('invalidation_breached', 'invalidated', false)).toMatch(/структурно обезсилване/);
  });
  it('invalidation_breached, pathOverrode=true - изрично отбелязва "междувременно... независимо от последващо връщане"', () => {
    const text = buildMrRevaluationRationale('invalidation_breached', 'invalidated', true);
    expect(text).toMatch(/МЕЖДУВРЕМЕННО/);
    expect(text).toMatch(/независимо от последващо връщане/);
  });
  it('sl_breached_needs_reassessment, pathOverrode=true', () => {
    expect(buildMrRevaluationRationale('sl_breached_needs_reassessment', 'invalidated', true)).toMatch(/МЕЖДУВРЕМЕННО/);
  });
  it('strengthened/weakened/valid (active)', () => {
    expect(buildMrRevaluationRationale('active', 'strengthened', false)).toMatch(/полза/);
    expect(buildMrRevaluationRationale('active', 'weakened', false)).toMatch(/срещу/);
    expect(buildMrRevaluationRationale('active', 'valid', false)).toMatch(/нормалните граници/);
  });
  it('unconfirmed_sequence - честно "не знаем кое е първо", без да отгатва', () => {
    const text = buildMrRevaluationRationale('unconfirmed_sequence', 'unconfirmed_sequence', false);
    expect(text).toMatch(/една и съща/i);
    expect(text).toMatch(/непотвърдена последователност/i);
  });
  it('tp_reached, pathOverrode=true - отбелязва "достигната ПЪРВА", по-късен SL игнориран', () => {
    const text = buildMrRevaluationRationale('tp_reached', 'strengthened', true);
    expect(text).toMatch(/ПЪРВА/);
  });
});

describe('(F) buildMrRevaluationRecord - чиста форма, нова сигнатура', () => {
  it('active/max_chase_breached - носи реалните riskReward числа (КОРЕКЦИЯТА)', () => {
    const riskReward = { riskPct: 3.03, rewardPct: 15.44, riskRewardRatio: 5.09, netRiskPct: null, netRewardPct: null, netRiskRewardRatio: 2.1 };
    const record = buildMrRevaluationRecord({
      effectiveStatus: 'max_chase_breached', currentPrice: 0.007913, priceMovedSinceEntryPct: 0.28,
      riskReward, originalNetRiskRewardRatio: 1.8, mfePct: 0.3, maePct: -0.1, pathOverrode: false,
      verdict: 'strengthened', now: 1000, trigger: 'deadline',
    });
    expect(record.status).toBe('max_chase_breached');
    expect(record.remainingRiskPct).toBeCloseTo(3.03, 2);
    expect(record.remainingRewardPct).toBeCloseTo(15.44, 2);
    expect(record.netRiskRewardRatio).toBeCloseTo(2.1, 2);
    expect(record.mfePct).toBe(0.3);
    expect(record.maePct).toBe(-0.1);
    expect(record.pathOverrode).toBe(false);
  });
  it('резолвирани статуси (riskReward=null) -> remainingRiskPct/rewardPct/netRiskRewardRatio null', () => {
    const record = buildMrRevaluationRecord({
      effectiveStatus: 'invalidation_breached', currentPrice: 84, priceMovedSinceEntryPct: -16,
      riskReward: null, originalNetRiskRewardRatio: 1.8, mfePct: 0, maePct: -16, pathOverrode: true,
      verdict: 'invalidated', now: 1000, trigger: 'early_resolution',
    });
    expect(record.remainingRiskPct).toBeNull();
    expect(record.remainingRewardPct).toBeNull();
    expect(record.netRiskRewardRatio).toBeNull();
    expect(record.pathOverrode).toBe(true);
  });
});

describe('(G) loadMrRevaluation/saveMrRevaluation - KV wiring (непроменено)', () => {
  it('без ALERT_STATE -> default shape', async () => {
    expect(await loadMrRevaluation({}, 'ep-1')).toEqual({ id: 'ep-1', revaluations: [] });
  });
  it('save после load - roundtrip', async () => {
    const env = { ALERT_STATE: makeKv() };
    await saveMrRevaluation(env, 'ep-1', { id: 'ep-1', symbol: 'XUSDT', revaluations: [{ verdict: 'valid' }] });
    expect(await loadMrRevaluation(env, 'ep-1')).toEqual({ id: 'ep-1', symbol: 'XUSDT', revaluations: [{ verdict: 'valid' }] });
  });
  it("mrRevaluationKey", () => expect(mrRevaluationKey('ep-1')).toBe('mrrevaluation:ep-1'));
});

describe('(H) buildMrRevaluationMessage - текст, вкл. новия MFE/MAE ред', () => {
  const baseRecord = {
    trigger: 'deadline', verdict: 'strengthened', status: 'max_chase_breached', currentPrice: 0.007913,
    priceMovedSinceEntryPct: 0.28, remainingRiskPct: 3.03, remainingRewardPct: 15.44,
    netRiskRewardRatio: 5.09, originalNetRiskRewardRatio: 1.8, mfePct: 0.5, maePct: -0.2,
    pathOverrode: false, rationale: 'тестова обосновка',
  };
  it('съдържа реалните риск/потенциал/R:R числа (КОРЕКЦИЯТА - вече НЕ "виж статус" за max_chase_breached)', () => {
    const text = buildMrRevaluationMessage({ symbol: 'ESPORTSUSDT', direction: 'long', mode: 'mean_reversion', record: baseRecord });
    expect(text).toContain('3.03%');
    expect(text).toContain('15.44%');
    expect(text).not.toContain('виж статус');
  });
  it('съдържа MFE/MAE ред', () => {
    const text = buildMrRevaluationMessage({ symbol: 'ESPORTSUSDT', direction: 'long', mode: 'mean_reversion', record: baseRecord });
    expect(text).toContain('Междинно развитие');
    expect(text).toContain('+0.50%');
    expect(text).toContain('-0.20%');
  });
  it('резолвиран статус (remainingRiskPct=null) -> fallback текст запазен', () => {
    const resolvedRecord = { ...baseRecord, status: 'invalidation_breached', verdict: 'invalidated', remainingRiskPct: null, remainingRewardPct: null };
    const text = buildMrRevaluationMessage({ symbol: 'XUSDT', direction: 'long', mode: 'mean_reversion', record: resolvedRecord });
    expect(text).toContain('виж статус');
  });
  it('thesisCheck (12.12 follow-up, т.1) - ОТДЕЛЕН ред, независим от verdict-а за ценовото движение', () => {
    const recordClear = { ...baseRecord, thesisCheck: { direction: 'long', verdict: 'long', score: 0, signals: { fundingAgainstPosition: false, crowdGrowingAgainst: false, liqGravityAgainst: false, momentumAgainst: false } } };
    const textClear = buildMrRevaluationMessage({ symbol: 'ESPORTSUSDT', direction: 'long', mode: 'mean_reversion', record: recordClear });
    expect(textClear).toContain('Актуална сила на тезата');
    expect(textClear).toMatch(/Без значителен squeeze риск/);
    const recordVeto = { ...baseRecord, thesisCheck: { direction: 'long', verdict: 'veto', score: 3, signals: { fundingAgainstPosition: true, crowdGrowingAgainst: true, liqGravityAgainst: true, momentumAgainst: false } } };
    const textVeto = buildMrRevaluationMessage({ symbol: 'ESPORTSUSDT', direction: 'long', mode: 'mean_reversion', record: recordVeto });
    expect(textVeto).toMatch(/VETO/);
  });
  it('без thesisCheck (null) - без грешка, без тоя ред', () => {
    const text = buildMrRevaluationMessage({ symbol: 'XUSDT', direction: 'long', mode: 'mean_reversion', record: { ...baseRecord, thesisCheck: null } });
    expect(text).not.toContain('Актуална сила на тезата');
  });
});

describe('(I) maybeRunMrRevaluation - orchestration, пълен ценов път, КОРЕКЦИЯТА', () => {
  function baseEpisode(overrides = {}) {
    return {
      id: 'ep-reval', symbol: 'ESPORTSUSDT', status: 'mature',
      ss: { entry: { at: 1000, price: 100, direction: 'long' }, signal_sent: 1000 },
      experimental: {
        direction: 'long', primarySl: 90, primaryTp: 120, invalidation: 85, maxChase: null,
        riskPct: 10, validUntil: 1000 + 4 * 3600000,
        costs: { totalCostPct: 0.5, netRiskRewardRatio: 1.8 },
      },
      ...overrides,
    };
  }
  function candle(openTime, high, low) { return { openTime, high, low }; }

  it('КОРЕКЦИЯ: max_chase_breached вече получава РЕАЛНИ risk/reward числа (не null)', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    // ДЕТЕРМИНИЗЪМ (12.12 CI находка) - без явен мок, fetchMexcLivePrice би
    // ударил РЕАЛНАТА мрежа (CI runner-ите имат пълен интернет достъп, за
    // разлика от локалната sandbox среда, където провалът е тих) - реална
    // пазарна котировка за произволен тест-символ прави теста недетерминиран.
    globalThis.fetch = async () => new Response('error', { status: 500 });
    const episode = baseEpisode({ experimental: { ...baseEpisode().experimental, maxChase: 100.5 } }); // съвсем близо до входа
    // цена 101 - над maxChase(100.5) -> max_chase_breached при живия статус; никакво SL/invalidation пробито по пътя
    const c5Closed = [candle(1000, 101, 99), candle(1300, 101, 100)];
    await maybeRunMrRevaluation(env, episode, { price: 101, c5Closed }, episode.experimental.validUntil + 60000);
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1);
    const rec = state.revaluations[0];
    expect(rec.status).toBe('max_chase_breached');
    expect(rec.remainingRiskPct).not.toBeNull();
    expect(rec.remainingRewardPct).not.toBeNull();
    expect(rec.remainingRiskPct).toBeCloseTo((101 - 90) / 101 * 100, 2);
    expect(rec.remainingRewardPct).toBeCloseTo((120 - 101) / 101 * 100, 2);
  });

  it('STICKY INVALIDATION: цената е паднала под invalidation МЕЖДУВРЕМЕННО, после се е възстановила - verdict остава invalidated, НЕ active', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode();
    // Път: качва се леко (102), пада под invalidation(85) до 83, после се възстановява до 105 (изглежда "active" СЕГА)
    const c5Closed = [
      candle(1000, 102, 99),
      candle(1300, 100, 83), // МЕЖДУВРЕМЕННО под invalidation=85
      candle(1600, 106, 104),
    ];
    await maybeRunMrRevaluation(env, episode, { price: 105, c5Closed }, episode.experimental.validUntil + 60000);
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1);
    const rec = state.revaluations[0];
    expect(rec.status).toBe('invalidation_breached'); // sticky - НЕ "active", въпреки текущата 105
    expect(rec.verdict).toBe('invalidated');
    expect(rec.pathOverrode).toBe(true); // живият статус (active при price=105) е бил "коригиран" от пътя
    expect(rec.remainingRiskPct).toBeNull(); // резолвирано - няма "оставащ" риск да се показва
  });

  it('БЕЗ sticky проблем - нормален active/max_chase_breached път, pathOverrode=false', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    globalThis.fetch = async () => new Response('error', { status: 500 }); // детерминизъм - виж коментара по-горе
    const episode = baseEpisode();
    const c5Closed = [candle(1000, 103, 99), candle(1300, 104, 101)];
    await maybeRunMrRevaluation(env, episode, { price: 103, c5Closed }, episode.experimental.validUntil + 60000);
    const state = await loadMrRevaluation(env, 'ep-reval');
    const rec = state.revaluations[0];
    expect(rec.pathOverrode).toBe(false);
    expect(['active', 'max_chase_breached']).toContain(rec.status);
  });

  it('MFE/MAE полетата се пресмятат от c5Closed и се записват на record-а', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    globalThis.fetch = async () => new Response('error', { status: 500 }); // детерминизъм - виж коментара по-горе
    const episode = baseEpisode();
    const c5Closed = [candle(1000, 110, 98)]; // mfePct=(110-100)/100*100=10, maePct=(98-100)/100*100=-2
    await maybeRunMrRevaluation(env, episode, { price: 103, c5Closed }, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.mfePct).toBeCloseTo(10, 6);
    expect(rec.maePct).toBeCloseTo(-2, 6);
  });

  it('episode=null/без ss.entry/без experimental/signal_sent=null -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    await expect(maybeRunMrRevaluation(env, null, { price: 100 }, 2000)).resolves.toBeUndefined();
    await maybeRunMrRevaluation(env, { ss: { entry: null } }, { price: 100 }, 2000);
    await maybeRunMrRevaluation(env, { ss: { entry: { price: 100 }, signal_sent: 1 } }, { price: 100 }, 2000);
    const episode = baseEpisode({ ss: { entry: { at: 1000, price: 100, direction: 'long' }, signal_sent: null } });
    await maybeRunMrRevaluation(env, episode, { price: 100, c5Closed: [] }, 2000);
    expect(env.ALERT_STATE.m.size).toBe(0);
  });

  it('dynamicRR=null (result.price=null) -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    await maybeRunMrRevaluation(env, baseEpisode(), { price: null, c5Closed: [] }, 2000);
    expect(env.ALERT_STATE.m.size).toBe(0);
  });

  it('нито early_resolution, нито deadline (active, преди validUntil) -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    let sent = false;
    globalThis.fetch = async () => { sent = true; return new Response('ok'); };
    await maybeRunMrRevaluation(env, baseEpisode(), { price: 101, c5Closed: [candle(1000, 101, 99)] }, 1000 + 60000);
    expect(env.ALERT_STATE.m.size).toBe(0);
    expect(sent).toBe(false);
  });

  it('EARLY RESOLUTION - еднократно, не дублира при повторен тик', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    let sendCount = 0;
    globalThis.fetch = async () => { sendCount++; return new Response('ok'); };
    const episode = baseEpisode();
    const c5Closed = [candle(1000, 100, 83)]; // под invalidation(85) веднага
    await maybeRunMrRevaluation(env, episode, { price: 84, c5Closed }, 1000 + 30 * 60000);
    await maybeRunMrRevaluation(env, episode, { price: 84, c5Closed }, 1000 + 45 * 60000);
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1);
    expect(sendCount).toBe(1);
  });

  it('DEADLINE НЕ се задейства, ако вече има EARLY RESOLUTION', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    globalThis.fetch = async () => new Response('ok');
    const episode = baseEpisode();
    const c5Closed = [candle(1000, 100, 83)];
    await maybeRunMrRevaluation(env, episode, { price: 84, c5Closed }, 1000 + 30 * 60000);
    await maybeRunMrRevaluation(env, episode, { price: 84, c5Closed }, episode.experimental.validUntil + 60000);
    const state = await loadMrRevaluation(env, 'ep-reval');
    expect(state.revaluations.length).toBe(1);
    expect(state.revaluations.map(r => r.trigger)).toEqual(['early_resolution']);
  });

  it('НИКОГА не пипа episode.entrySnapshot/episode.ss.entry/episode.experimental', async () => {
    const env = { ALERT_STATE: makeKv() };
    globalThis.fetch = async () => new Response('ok');
    const episode = baseEpisode({ entrySnapshot: { marker: 'original' } });
    const before = JSON.stringify({ entrySnapshot: episode.entrySnapshot, ss: episode.ss, experimental: episode.experimental });
    await maybeRunMrRevaluation(env, episode, { price: 103, c5Closed: [candle(1000, 104, 101)] }, episode.experimental.validUntil + 60000);
    const after = JSON.stringify({ entrySnapshot: episode.entrySnapshot, ss: episode.ss, experimental: episode.experimental });
    expect(after).toBe(before);
  });

  it('грешка в sendTelegram не хвърля навън', async () => {
    const env = { ALERT_STATE: makeKv() };
    globalThis.fetch = async () => { throw new Error('network down'); };
    const episode = baseEpisode();
    await expect(maybeRunMrRevaluation(env, episode, { price: 84, c5Closed: [candle(1000, 100, 83)] }, 1000 + 30 * 60000)).resolves.toBeUndefined();
  });

  it('SHORT - симетрично, вкл. sticky invalidation', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode({
      ss: { entry: { at: 1000, price: 100, direction: 'short' }, signal_sent: 1000 },
      experimental: { direction: 'short', primarySl: 110, primaryTp: 80, invalidation: 115, maxChase: null, riskPct: 10, validUntil: 1000 + 4 * 3600000, costs: {} },
    });
    const c5Closed = [candle(1000, 117, 98)]; // high=117 > invalidation(115) МЕЖДУВРЕМЕННО за SHORT
    await maybeRunMrRevaluation(env, episode, { price: 95, c5Closed }, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.status).toBe('invalidation_breached');
    expect(rec.pathOverrode).toBe(true);
  });

  it('РЕД (12.12 follow-up): TP достигнат ПЪРВО, SL пробит ПО-КЪСНО -> остава tp_reached/strengthened, НЕ invalidated', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode(); // primarySl=90, primaryTp=120, invalidation=85, entry.at=1000
    const c5Closed = [
      candle(1000, 121, 99), // TP(120) достигнат ПЪРВО
      candle(1300, 100, 80), // SL(90)/invalidation(85) пробити ПО-КЪСНО - вече не се гледа
    ];
    await maybeRunMrRevaluation(env, episode, { price: 95, c5Closed }, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.status).toBe('tp_reached');
    expect(rec.verdict).toBe('strengthened');
    expect(rec.remainingRiskPct).toBeNull(); // резолвирано
  });

  it('НЕПОТВЪРДЕНА ПОСЛЕДОВАТЕЛНОСТ: TP и SL/invalidation в ЕДНА И СЪЩА свещ -> unconfirmed_sequence, не отгатва страна', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode(); // primarySl=90, primaryTp=120, invalidation=85
    const c5Closed = [candle(1000, 121, 80)]; // ЕДНА свещ - high над TP И low под invalidation
    await maybeRunMrRevaluation(env, episode, { price: 100, c5Closed }, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.status).toBe('unconfirmed_sequence');
    expect(rec.verdict).toBe('unconfirmed_sequence');
    expect(rec.remainingRiskPct).toBeNull();
  });

  it('thesisCheck (т.1, 12.12 follow-up) - re-check с ЖИВИ данни от текущия тик, ОТДЕЛНО от ценовото движение', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    globalThis.fetch = async () => new Response('error', { status: 500 }); // детерминизъм - виж коментара по-горе
    const episode = baseEpisode(); // direction: 'long'
    const c5Closed = [candle(1000, 103, 99)];
    // живи данни, силно "против" LONG (funding положителен, OI расте, shortScore>longScore, liq gravity срещу)
    const result = {
      price: 103, c5Closed, fundingPct: 0.05, oiDeltaPct: 2,
      cycleLongScore: 1, cycleShortScore: 5, liqGravityDirection: 'short', liqGravityTier: 'confirmed',
    };
    await maybeRunMrRevaluation(env, episode, result, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.thesisCheck).not.toBeNull();
    expect(rec.thesisCheck.verdict).toBe('veto'); // всичките 4 сигнала против LONG
    // ценовото движение си остава ОТДЕЛНО - verdict-ът за R:R (движение спрямо
    // фиксирани SL/TP, тук благоприятно - 103 срещу вход 100) НЕ се подменя
    // от thesisCheck, въпреки VETO риска от тезата.
    expect(rec.verdict).toBe('strengthened');
  });

  it('КОРЕКЦИЯ (12.12 т.8 follow-up): потвърдена MEXC изпълнимост -> R:R спрямо ask (LONG), executionConfirmed:true в записа', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode(); // direction:'long', primarySl:90, primaryTp:120
    const c5Closed = [candle(1000, 103, 99)];
    globalThis.fetch = async (u) => {
      if (String(u).includes('/contract/ticker')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: { lastPrice: 103, bid1: 102.9, ask1: 103.1, fundingRate: 0.0001, amount24: 500000, timestamp: Date.now() } }), { status: 200 });
      }
      return new Response('ok', { status: 200 }); // Telegram
    };
    await maybeRunMrRevaluation(env, episode, { price: 103, c5Closed }, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.executionConfirmed).toBe(true);
    expect(rec.priceBasis).toBe('mexc_executable');
    expect(rec.remainingRiskPct).toBeCloseTo((103.1 - 90) / 103.1 * 100, 2); // спрямо ask (103.1), НЕ currentPrice (103)
  });

  it('SHORT симетрично - потвърдена изпълнимост -> R:R спрямо bid', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode({
      ss: { entry: { at: 1000, price: 100, direction: 'short' }, signal_sent: 1000 },
      experimental: { direction: 'short', primarySl: 110, primaryTp: 80, invalidation: 115, maxChase: null, riskPct: 10, validUntil: 1000 + 4 * 3600000, costs: {} },
    });
    const c5Closed = [candle(1000, 101, 98)];
    globalThis.fetch = async (u) => {
      if (String(u).includes('/contract/ticker')) {
        return new Response(JSON.stringify({ success: true, code: 0, data: { lastPrice: 99, bid1: 98.9, ask1: 99.1, fundingRate: 0.0001, amount24: 500000, timestamp: Date.now() } }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    };
    await maybeRunMrRevaluation(env, episode, { price: 99, c5Closed }, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.executionConfirmed).toBe(true);
    expect(rec.remainingRiskPct).toBeCloseTo((110 - 98.9) / 98.9 * 100, 2); // спрямо bid (98.9), НЕ currentPrice (99)
  });

  it('MEXC недостъпен/невалиден -> executionConfirmed:false, R:R пада към Binance аналитичната цена (непроменено поведение)', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode();
    const c5Closed = [candle(1000, 103, 99)];
    globalThis.fetch = async () => new Response('error', { status: 500 });
    await maybeRunMrRevaluation(env, episode, { price: 103, c5Closed }, episode.experimental.validUntil + 60000);
    const rec = (await loadMrRevaluation(env, 'ep-reval')).revaluations[0];
    expect(rec.executionConfirmed).toBe(false);
    expect(rec.priceBasis).toBe('binance_analytical');
    expect(rec.remainingRiskPct).toBeCloseTo((103 - 90) / 103 * 100, 2); // currentPrice (Binance), непроменено
  });

  it('резолвирани статуси (tp/invalidation/sl) -> НЕ вика fetchMexcLivePrice изобщо (riskReward е null, няма нужда от цена)', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' };
    const episode = baseEpisode();
    let mexcTickerCalled = false;
    globalThis.fetch = async (u) => {
      if (String(u).includes('/contract/ticker') || String(u).includes('/ticker/bookTicker')) mexcTickerCalled = true;
      return new Response('ok', { status: 200 });
    };
    const c5Closed = [candle(1000, 100, 83)]; // под invalidation(85) веднага -> tp/invalidation статус
    await maybeRunMrRevaluation(env, episode, { price: 84, c5Closed }, 1000 + 30 * 60000);
    expect(mexcTickerCalled).toBe(false);
  });
});

describe('(J) buildMrRevaluationSummary - непроменено', () => {
  it('празен масив -> count 0', () => {
    expect(buildMrRevaluationSummary([])).toEqual({ total: 0, byVerdict: {} });
  });
  it('брои по последния verdict на всеки епизод', () => {
    const records = [
      { id: 'a', revaluations: [{ verdict: 'valid' }, { verdict: 'invalidated' }] },
      { id: 'b', revaluations: [{ verdict: 'strengthened' }] },
      { id: 'c', revaluations: [] },
    ];
    expect(buildMrRevaluationSummary(records)).toEqual({ total: 3, byVerdict: { invalidated: 1, strengthened: 1 } });
  });
});

describe('(K) wiring - структурна проверка (разположение в processMrPoolMember/maybeRunMrRevaluation)', () => {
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
  it('maybeRunMrRevaluation изчислява pathStatus/effectiveStatus ПРЕДИ trigger проверката', () => {
    const idx = workerSrc.indexOf('async function maybeRunMrRevaluation(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 2500);
    const pathIdx = block.indexOf('const pathResult = classifyMrPathStatus(');
    const effIdx = block.indexOf('const effectiveStatus = resolveMrRevaluationEffectiveStatus(');
    const triggerIdx = block.indexOf('let trigger = null;');
    expect(pathIdx).toBeGreaterThan(-1);
    expect(effIdx).toBeGreaterThan(pathIdx);
    expect(triggerIdx).toBeGreaterThan(effIdx);
  });
  it('scanSymbolSignals резултатът изрично излага c5Closed', () => {
    const idx = workerSrc.indexOf('async function scanSymbolSignals(');
    expect(idx).toBeGreaterThan(-1);
    const compositeIdx = workerSrc.indexOf('capitulationExhaustionComposite,', idx);
    expect(compositeIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(compositeIdx, compositeIdx + 700);
    expect(block).toContain('c5Closed,');
  });
});

describe('(L) /mr-revaluation-diagnostics - диагностичен ендпойнт (непроменено)', () => {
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
  });
  it('с ?id= -> суровия запис', async () => {
    const seed = {};
    seed[mrRevaluationKey('ep-2')] = JSON.stringify({ id: 'ep-2', symbol: 'BUSDT', revaluations: [{ verdict: 'weakened' }] });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret&id=ep-2');
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].id).toBe('ep-2');
  });
});
