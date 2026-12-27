// MM + IMPULSEATR DIRECTIONAL SHADOW (27.12.2026) - собственик поиска отделен
// SHADOW експеримент след седмичния Tag Outcome доклад (240м асиметрия:
// LONG co-fire ~65% win/+1%, SHORT co-fire ~14% win/-1.3%, върху сурови
// записи). ORIGINAL остава непипнат control; тук тестваме чисто новия,
// адитивен SHADOW слой - pure builders/summary + structural wiring +
// диагностичния endpoint. НЕ пипа ENTRY/VETO/ORIGINAL/REVERSE EXPERIMENTAL.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  isMmImpulseAtrDirectionalShadowEnabled, MM_IMPULSEATR_SHADOW_VERSION, MM_IMPULSEATR_SHADOW_EPISODE_WINDOW_MS,
  mmImpulseAtrShadowEpisodeKey, MM_IMPULSEATR_SHADOW_HORIZONS_MIN, buildMmImpulseAtrShadowPendingHorizons,
  buildMmImpulseAtrDirectionalShadow, buildMmImpulseAtrDirectionalShadowSummary,
  buildTagOutcomeRecord, QUEUE_TIMELY_ENTRY_MIN_NET_RR,
} from './worker/worker.js';
import worker from './worker/worker.js';

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix } = {}) => ({
      keys: [...m.keys()].filter(k => !prefix || k.startsWith(prefix)).map(name => ({ name })),
      list_complete: true,
    }),
  };
}

const WORKER_SRC = readFileSync('./worker/worker.js', 'utf8');

describe('isMmImpulseAtrDirectionalShadowEnabled - независим кил суич', () => {
  it('изключен по подразбиране (undefined env поле)', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({})).toBe(false);
  });
  it('изключен при произволна друга стойност', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({ MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: 'true' })).toBe(false);
  });
  it('включен само при точно "1"', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({ MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1' })).toBe(true);
  });
  it('независим от другите кил суичове по име (EARLY_ENTRY_VOLUME_SHADOW_ENABLED не го включва)', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({ EARLY_ENTRY_VOLUME_SHADOW_ENABLED: '1' })).toBe(false);
  });
});

describe('mmImpulseAtrShadowEpisodeKey / buildMmImpulseAtrShadowPendingHorizons', () => {
  it('2-мин прозорец per символ (огледално на 20.12.2026 независим епизод прецедент)', () => {
    const base = 1_800_000_000_000;
    expect(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base)).toBe(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base + 60000));
    expect(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base)).not.toBe(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base + MM_IMPULSEATR_SHADOW_EPISODE_WINDOW_MS));
  });
  it('различен символ, същия прозорец - различен ключ', () => {
    const base = 1_800_000_000_000;
    expect(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base)).not.toBe(mmImpulseAtrShadowEpisodeKey('ETHUSDT', base));
  });
  it('хоризонти точно 60/240/360 (собственик, не целия OUTCOME_HORIZONS_MIN списък)', () => {
    expect(MM_IMPULSEATR_SHADOW_HORIZONS_MIN).toEqual([60, 240, 360]);
    const h = buildMmImpulseAtrShadowPendingHorizons(1000);
    expect(Object.keys(h)).toEqual(['m60', 'm240', 'm360']);
    expect(h.m60).toEqual({ dueAt: 1000 + 60 * 60000, resolved: false });
    expect(h.m360).toEqual({ dueAt: 1000 + 360 * 60000, resolved: false });
  });
});

describe('buildTagOutcomeRecord - directionalShadow поле (адитивно)', () => {
  it('null по подразбиране за всички 12 TAG_OUTCOME_TRACKED_TYPES', () => {
    const r = buildTagOutcomeRecord({ symbol: 'BTC', type: 'flush', direction: 'short', at: 1000, price: 64000 });
    expect(r.directionalShadow).toBeNull();
  });
});

describe('buildMmImpulseAtrDirectionalShadow - CONFLICT (т.3 от директивата)', () => {
  it('противоположни посоки -> group:conflict, без автоматично определяне на посока', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'short', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    expect(r.relation).toBe('conflict');
    expect(r.group).toBe('conflict');
    expect(r.mmDirection).toBe('long');
    expect(r.impulseAtrDirection).toBe('short');
    expect(r.version).toBe(MM_IMPULSEATR_SHADOW_VERSION);
  });
  it('null когато липсва посока от едната страна (не би трябвало да се случи от wiring-а, но функцията е честна)', () => {
    expect(buildMmImpulseAtrDirectionalShadow({ mmDirection: null, impulseAtrDirection: 'short', symbol: 'A', at: 1, price: 1, atr5mAbs: 1 })).toBeNull();
    expect(buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: null, symbol: 'A', at: 1, price: 1, atr5mAbs: 1 })).toBeNull();
  });
});

describe('buildMmImpulseAtrDirectionalShadow - LONG съвпадение (т.2, "отделно допълнително потвърждение")', () => {
  it('group:long_confirm, чисто observational, без допълнителна логика', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: 9, resistance: 11, vpVal: null, vpVah: null });
    expect(r.relation).toBe('aligned');
    expect(r.group).toBe('long_confirm');
    expect(r.direction).toBe('long');
    expect(r.confirmedBy).toEqual(['mm', 'impulseAtr']);
    expect(r.reverseLongCandidate).toBeUndefined();
  });
});

describe('buildMmImpulseAtrDirectionalShadow - SHORT съвпадение, 3-way (т.2)', () => {
  const common = { mmDirection: 'short', impulseAtrDirection: 'short', symbol: 'AUSDT', at: 1000, price: 100, support: 95, resistance: 110, vpVal: null, vpVah: null };

  it('group:short_threeway с control/виртуално блокиран/reverseLongCandidate', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    expect(r.group).toBe('short_threeway');
    expect(r.controlShort).toEqual({ direction: 'short', at: 1000, entryPrice: 100 });
    expect(r.virtualBlockedShort).toEqual({ blocked: true, reason: 'directional_shadow_experiment_only_never_live_veto' });
    expect(r.reverseLongCandidate).toBeTruthy();
    expect(r.reverseLongCandidate.entryPrice).toBe(100);
  });

  it('без MEXC котировка -> executionConfirmed:false, priceBasis:binance_analytical (честно отбелязан компромис)', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    expect(r.reverseLongCandidate.executionConfirmed).toBe(false);
    expect(r.reverseLongCandidate.priceBasis).toBe('binance_analytical');
  });

  it('с прясна/валидна MEXC котировка -> executionConfirmed:true, priceBasis:mexc_executable', () => {
    const now = 1_800_000_000_000;
    const mexcLivePrice = { venue: 'mexc_futures', price: 100, bid: 99.95, ask: 100.05, amount24: 1_000_000, candleAt: now - 5000 };
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, at: now, atr5mAbs: 2, mexcLivePrice });
    expect(r.reverseLongCandidate.executionConfirmed).toBe(true);
    expect(r.reverseLongCandidate.priceBasis).toBe('mexc_executable');
  });

  it('netRiskRewardRatio под 1.30 -> eligible:false, reason:net_rr_below_threshold (СЪЩИЯТ праг като QUEUE_TIMELY_ENTRY_MIN_NET_RR)', () => {
    // Малък ATR -> тесен SL/TP спред -> нисък net R:R спрямо разходите.
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 0.05 });
    expect(QUEUE_TIMELY_ENTRY_MIN_NET_RR).toBe(1.3);
    if (r.reverseLongCandidate.netRiskRewardRatio != null && r.reverseLongCandidate.netRiskRewardRatio < 1.3) {
      expect(r.reverseLongCandidate.eligible).toBe(false);
      expect(r.reverseLongCandidate.reason).toBe('net_rr_below_threshold');
    }
  });

  it('eligible:true само когато netRiskRewardRatio >= 1.30', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    if (r.reverseLongCandidate.eligible) {
      expect(r.reverseLongCandidate.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
      expect(r.reverseLongCandidate.reason).toBeNull();
    }
  });

  it('atr5mAbs липсва/нула -> reverseLongCandidate.reason:insufficient_data, eligible:false', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: null });
    expect(r.reverseLongCandidate.eligible).toBe(false);
    expect(r.reverseLongCandidate.reason).toBe('insufficient_data');
    expect(r.reverseLongCandidate.sl).toBeNull();
  });

  it('price липсва -> reverseLongCandidate.reason:insufficient_data', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, price: null, atr5mAbs: 2 });
    expect(r.reverseLongCandidate.eligible).toBe(false);
    expect(r.reverseLongCandidate.reason).toBe('insufficient_data');
  });

  it('reverseLongCandidate.outcome{60,240,360}m започват null (чакат собствена резолюция опашка)', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    if (r.reverseLongCandidate.sl != null) {
      expect(r.reverseLongCandidate.outcome60m).toBeNull();
      expect(r.reverseLongCandidate.outcome240m).toBeNull();
      expect(r.reverseLongCandidate.outcome360m).toBeNull();
    }
  });
});

describe('buildMmImpulseAtrDirectionalShadowSummary - дедупликация по независими епизоди (седмичен преглед методология)', () => {
  function shortRecord({ symbol = 'AUSDT', at = 1000, group = 'short_threeway', extra = {} } = {}) {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: group === 'conflict' ? 'short' : 'short', impulseAtrDirection: group === 'conflict' ? 'long' : 'short', symbol, at, price: 100, atr5mAbs: 2, support: 95, resistance: 110, vpVal: null, vpVah: null });
    return { symbol, type: 'mm', direction: 'short', at, entryPrice: 100, outcome60m: null, outcome240m: null, outcome360m: null, directionalShadow: { ...shadow, ...extra } };
  }

  it('суров брой vs независими епизоди - mm и impulseAtr копия на СЪЩОТО събитие се броят като 1 независим епизод', () => {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    const mmCopy = { symbol: 'AUSDT', type: 'mm', direction: 'long', at: 1000, directionalShadow: shadow };
    const impulseAtrCopy = { symbol: 'AUSDT', type: 'impulseAtr', direction: 'long', at: 1000, directionalShadow: shadow };
    const summary = buildMmImpulseAtrDirectionalShadowSummary([mmCopy, impulseAtrCopy]);
    expect(summary.rawRecordCount).toBe(2);
    expect(summary.independentEpisodeCount).toBe(1);
    expect(summary.byGroup.long_confirm).toBe(1);
  });

  it('различни епизоди (различен символ/прозорец) не се дедупликират заедно', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    const r2 = shortRecord({ symbol: 'BUSDT', at: 1000 });
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1, r2]);
    expect(summary.independentEpisodeCount).toBe(2);
    expect(summary.byGroup.short_threeway).toBe(2);
  });

  it('short_threeway разбивка: eligible/ineligible reverseLongCandidate броене', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    r1.directionalShadow.reverseLongCandidate.eligible = true;
    const r2 = shortRecord({ symbol: 'BUSDT', at: 1000 });
    r2.directionalShadow.reverseLongCandidate.eligible = false;
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1, r2]);
    expect(summary.shortThreeway.independentEpisodeCount).toBe(2);
    expect(summary.shortThreeway.reverseLongEligibleCount).toBe(1);
    expect(summary.shortThreeway.reverseLongIneligibleCount).toBe(1);
  });

  it('m60/m240/m360 резултати ОТДЕЛНИ, никога смесени (собственик - "не смесвай m60 с m240/m360")', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    r1.directionalShadow.reverseLongCandidate.eligible = true;
    r1.directionalShadow.reverseLongCandidate.outcome60m = 2.5;
    r1.directionalShadow.reverseLongCandidate.outcome240m = -1.0;
    r1.directionalShadow.reverseLongCandidate.outcome360m = null; // все още нерезолвирано
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1]);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m60.resolvedCount).toBe(1);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m60.avgOutcomePct).toBeCloseTo(2.5, 6);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m240.avgOutcomePct).toBeCloseTo(-1.0, 6);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m360.resolvedCount).toBe(0);
  });

  it('controlShort резултатите идват от top-level outcome{N}m на САМИЯ запис (вече resolvedи от generic TAG_OUTCOME механизъм), не от directionalShadow', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    r1.outcome60m = -0.8;
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1]);
    expect(summary.shortThreeway.controlShortOutcomeByHorizon.m60.resolvedCount).toBe(1);
    expect(summary.shortThreeway.controlShortOutcomeByHorizon.m60.avgOutcomePct).toBeCloseTo(-0.8, 6);
  });

  it('conflict група - брои по (mmDirection,impulseAtrDirection) двойка, без избор на посока', () => {
    const r = shortRecord({ symbol: 'AUSDT', at: 1000, group: 'conflict' });
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r]);
    expect(summary.byGroup.conflict).toBe(1);
    expect(summary.conflict.byPair['mm_short_impulseAtr_long']).toBe(1);
  });

  it('празен вход -> нулеви бройки, без грешка', () => {
    const summary = buildMmImpulseAtrDirectionalShadowSummary([]);
    expect(summary.rawRecordCount).toBe(0);
    expect(summary.independentEpisodeCount).toBe(0);
    expect(summary.byGroup).toEqual({ long_confirm: 0, short_threeway: 0, conflict: 0 });
  });
});

// STRUCTURAL - потвърждава изолацията в scanSymbolSignals: новият SHADOW блок
// е СТРАНИЧНО закачен към ВЕЧЕ съществуващия TAG_OUTCOME wiring, СЛЕД
// longScore/shortScore, не променя нито едно от предходно установените
// needle-ове от worker-tag-outcome-tracker.test.js (вижда се по това, че те
// продължават да минават непроменени - виж и там).
describe('MM + IMPULSEATR DIRECTIONAL SHADOW wiring (structural) - изолация от ORIGINAL/ENTRY/VETO', () => {
  it('предходно установеният TAG_OUTCOME needle остава буквално непроменен (доказателство, че новият код е адитивен, не презаписващ)', () => {
    expect(WORKER_SRC).toContain('const trackedNewFired = newFired.filter(sig => TAG_OUTCOME_TRACKED_TYPES.has(sig.type));');
    expect(WORKER_SRC).toContain('const concurrentTypes = allNewTypes.filter(t => t !== sig.type);');
    expect(WORKER_SRC).toContain('state.pendingTagOutcomes.push({ key: tagOutcomeKey, horizons: buildPendingOutcomeHorizons(record.at), entryPrice: price, direction: sig.direction, entryAt: record.at });');
  });
  it('гейтнато изцяло зад isMmImpulseAtrDirectionalShadowEnabled(env) - изключено по подразбиране, нищо не се строи', () => {
    const needle = 'if (isMmImpulseAtrDirectionalShadowEnabled(env)) {';
    expect(WORKER_SRC.includes(needle)).toBe(true);
  });
  it('mmImpulseAtrShadow се изчислява ЕДНОКРАТНО на тик (преди for цикъла), не във всяка итерация - нулево дублирано изчисление', () => {
    const letIdx = WORKER_SRC.indexOf('let mmImpulseAtrShadow = null;');
    const forIdx = WORKER_SRC.indexOf('for (const sig of trackedNewFired) {', letIdx);
    expect(letIdx).toBeGreaterThan(-1);
    expect(forIdx).toBeGreaterThan(letIdx);
  });
  it('directionalShadow се закача само към mm/impulseAtr записи, не към останалите 10 TAG_OUTCOME_TRACKED_TYPES типа', () => {
    expect(WORKER_SRC).toContain("if (mmImpulseAtrShadow && (sig.type === 'mm' || sig.type === 'impulseAtr')) record.directionalShadow = mmImpulseAtrShadow;");
  });
  it('wiring блокът е СЛЕД longScore/shortScore изчислението (огледално на предходния TAG_OUTCOME изолационен тест)', () => {
    const scoreIdx = WORKER_SRC.indexOf("const longScore = computeFamilyCappedScore(activeSignals, 'long');");
    const shadowIdx = WORKER_SRC.indexOf('let mmImpulseAtrShadow = null;');
    expect(scoreIdx).toBeGreaterThan(-1);
    expect(shadowIdx).toBeGreaterThan(scoreIdx);
  });
  it('reverseLongCandidate резолюционната опашка е ОТДЕЛНА от pendingTagOutcomes (собствен state масив, собствен nested-path запис)', () => {
    const tagLoopIdx = WORKER_SRC.indexOf('state.pendingTagOutcomes = stillPendingTags;');
    const reverseLoopIdx = WORKER_SRC.indexOf('state.pendingMmImpulseAtrShadowReverseLong = stillPendingReverseLong;');
    expect(tagLoopIdx).toBeGreaterThan(-1);
    expect(reverseLoopIdx).toBeGreaterThan(tagLoopIdx);
    expect(WORKER_SRC).toContain('Object.assign(rec.directionalShadow.reverseLongCandidate, updates);');
  });
  it('резолюционният цикъл НЕ презаписва вложения път, ако directionalShadow.reverseLongCandidate липсва (защита срещу записи без SHADOW данни)', () => {
    expect(WORKER_SRC).toContain('if (rec.directionalShadow?.reverseLongCandidate) {');
  });
  it('никъде в новия блок няма мрежова заявка (fetchMexcLivePrice) - mexcLivePrice е подаден опционален параметър, по подразбиране null', () => {
    const fnIdx = WORKER_SRC.indexOf('function buildMmImpulseAtrDirectionalShadow(');
    const fnEnd = WORKER_SRC.indexOf('\n}', fnIdx);
    const fnBody = WORKER_SRC.slice(fnIdx, fnEnd);
    expect(fnBody).not.toContain('fetch(');
    expect(fnBody).not.toContain('await ');
  });
  it('wiring-ът подава vpVal/vpVah: null (честно - VP value area все още не е изчислена на тая точка в scanSymbolSignals, не фабрикуваме стойност)', () => {
    expect(WORKER_SRC).toContain('symbol, at: now, price, atr5mAbs, support, resistance, vpVal: null, vpVah: null,');
  });
});

describe('/mm-impulseatr-directional-shadow endpoint', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/mm-impulseatr-directional-shadow${qs}`), env, { waitUntil() {} });

  it('401 без валиден токен', async () => {
    const res = await call({ ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' });
    expect(res.status).toBe(401);
  });
  it('500 без ALERT_STATE', async () => {
    const res = await call({ TELEMETRY_TOKEN: 'secret' }, '?token=secret');
    expect(res.status).toBe(500);
  });
  it('връща enabled:false, когато флагът не е зададен (кил суич видим в диагностиката)', async () => {
    const res = await call({ ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' }, '?token=secret');
    const body = await res.json();
    expect(body.enabled).toBe(false);
    expect(body.count).toBe(0);
  });
  it('филтрира само записи с directionalShadow != null, от mm и impulseAtr типовете', async () => {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    const mmRec = { symbol: 'AUSDT', type: 'mm', direction: 'long', at: 1000, entryPrice: 10, directionalShadow: shadow };
    const impulseAtrRec = { symbol: 'AUSDT', type: 'impulseAtr', direction: 'long', at: 1000, entryPrice: 10, directionalShadow: shadow };
    const otherRec = { symbol: 'AUSDT', type: 'flush', direction: 'long', at: 1000, entryPrice: 10, directionalShadow: null };
    const kv = makeKv({
      'tagoutcometypeidx:mm': JSON.stringify(['tagoutcome:AUSDT:1000:mm']),
      'tagoutcome:AUSDT:1000:mm': JSON.stringify(mmRec),
      'tagoutcometypeidx:impulseAtr': JSON.stringify(['tagoutcome:AUSDT:1000:impulseAtr']),
      'tagoutcome:AUSDT:1000:impulseAtr': JSON.stringify(impulseAtrRec),
      'tagoutcometypeidx:flush': JSON.stringify(['tagoutcome:AUSDT:1000:flush']),
      'tagoutcome:AUSDT:1000:flush': JSON.stringify(otherRec),
    });
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret', MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1' }, '?token=secret');
    const body = await res.json();
    expect(body.enabled).toBe(true);
    expect(body.count).toBe(2);
    expect(body.summary.independentEpisodeCount).toBe(1);
    expect(body.summary.byGroup.long_confirm).toBe(1);
  });
});
