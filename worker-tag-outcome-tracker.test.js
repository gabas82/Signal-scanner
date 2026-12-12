// SIGNAL TAG OUTCOME TRACKER (Etap 1, наблюдателен) - виж коментара преди
// TAG_OUTCOME_TRACKED_TYPES в worker.js ("FLUSH/DUMP SQUEEZE - две фази на
// едно движение, или просто противоречиви сигнали"). Чисто observability:
// тестваме pure builders/aggregators + structural wiring в scanSymbolSignals
// + /tag-outcome-diagnostics endpoint. НЕ пипа ENTRY/VETO/scoring логика.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  TAG_OUTCOME_TRACKED_TYPES, buildTagOutcomeRecord, tagTypeKey, tagSoloKey,
  buildTagOutcomeTypeSoloBreakdown, buildTagCoFireCounts, buildTagOutcomeSummary,
  calcImpulseAtrSignal, calcMMx25Entry,
  TAG_OUTCOME_TYPE_INDEX_MAX, TAG_OUTCOME_TYPE_READ_MAX, tagOutcomeTypeIndexKey, appendTagOutcomeTypeIndex, loadTagOutcomeRecordsByType,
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

describe('TAG_OUTCOME_TRACKED_TYPES', () => {
  it('съдържа точно обсъдените в discussion-а типове (FLUSH/DUMP SQUEEZE + MM/IMPULSE+ATR случаите) плюс CAPITULATION разширението (base/distribution/shift/shiftDown/impulse, 29.11)', () => {
    expect(TAG_OUTCOME_TRACKED_TYPES).toEqual(new Set(['flush', 'blowoff', 'squeeze', 'dumpSqueeze', 'mm', 'mmX25', 'impulseAtr', 'base', 'distribution', 'shift', 'shiftDown', 'impulse']));
  });
  it('НЕ включва ENTRY/SETUP/ARMED типове - само "суровите" market-signal тагове', () => {
    expect(TAG_OUTCOME_TRACKED_TYPES.has('entry')).toBe(false);
    expect(TAG_OUTCOME_TRACKED_TYPES.has('setup')).toBe(false);
  });
});

describe('buildTagOutcomeRecord', () => {
  it('строи запис с всички outcome/mfe/mae полета null-ирани (чакат резолюция)', () => {
    const r = buildTagOutcomeRecord({ symbol: 'BTC', type: 'flush', direction: 'short', at: 1000, price: 64000, concurrentTypes: ['dumpSqueeze'] });
    expect(r).toMatchObject({ symbol: 'BTC', type: 'flush', direction: 'short', at: 1000, entryPrice: 64000, concurrentTypes: ['dumpSqueeze'] });
    expect(r.outcome5m).toBeNull();
    expect(r.outcome240m).toBeNull();
    expect(r.mfe5m).toBeNull();
    expect(r.mae60mAtr).toBeNull();
    expect(r.timeToMfeMin).toBeNull();
    expect(r.maeBeforeMfePct).toBeNull();
  });
  it('concurrentTypes по подразбиране е празен масив, не undefined/null', () => {
    const r = buildTagOutcomeRecord({ symbol: 'BTC', type: 'mm', direction: 'long', at: 1000, price: 100 });
    expect(r.concurrentTypes).toEqual([]);
  });
  it('at по подразбиране е Date.now() когато не е подаден', () => {
    const before = Date.now();
    const r = buildTagOutcomeRecord({ symbol: 'ETH', type: 'squeeze', direction: 'long', price: 2000 });
    expect(r.at).toBeGreaterThanOrEqual(before);
  });
  it('entryPrice null когато price не е подаден', () => {
    const r = buildTagOutcomeRecord({ symbol: 'ETH', type: 'blowoff', direction: 'long', at: 1000 });
    expect(r.entryPrice).toBeNull();
  });
  it('magnitude по подразбиране е null (типове без established метрика - flush/blowoff/squeeze/dumpSqueeze/mm)', () => {
    const r = buildTagOutcomeRecord({ symbol: 'BTC', type: 'flush', direction: 'short', at: 1000, price: 64000 });
    expect(r.magnitude).toBeNull();
  });
  it('magnitude се пази ТОЧНО както е подадена (impulseAtr/mmX25 - виж wiring-а в scanSymbolSignals)', () => {
    const r = buildTagOutcomeRecord({ symbol: 'BTC', type: 'impulseAtr', direction: 'long', at: 1000, price: 64000, magnitude: 0.87 });
    expect(r.magnitude).toBe(0.87);
  });
});

// МАГНИТУД-ТЕЛЕМЕТРИЯ (т.4 от директивата, 2026-11-26) - impulseAtr.atrPct/
// x25.emaDistancePct вече се смятаха в тези функции, само не се връщаха.
// Нулева нова математика/заявка - виж коментарите при самите функции.
describe('calcImpulseAtrSignal - atrPct магнитуд (без промяна в gate логиката)', () => {
  function buildFlat(n, closeStart = 100) {
    const out = [];
    for (let i = 0; i < n; i++) out.push({ open: closeStart, high: closeStart + 0.5, low: closeStart - 0.5, close: closeStart, volume: 100 });
    return out;
  }
  it('недостатъчно свещи -> atrPct:null, long/short:false (огледално на преди фикса)', () => {
    const r = calcImpulseAtrSignal(buildFlat(3));
    expect(r).toEqual({ long: false, short: false, atrPct: null });
  });
  it('atrPct е положително число, когато има достатъчно данни', () => {
    const flat = buildFlat(25);
    const r = calcImpulseAtrSignal(flat);
    expect(typeof r.atrPct).toBe('number');
    expect(r.atrPct).toBeGreaterThan(0);
  });
  it('breakout сценарий (long:true) носи и валидна atrPct стойност едновременно', () => {
    const flat = buildFlat(25);
    const breakout = { open: 100, high: 112, low: 99.5, close: 111, volume: 500 };
    const r = calcImpulseAtrSignal([...flat, breakout]);
    expect(r.long).toBe(true);
    expect(typeof r.atrPct).toBe('number');
  });
});

describe('calcMMx25Entry - emaDistancePct магнитуд (без промяна в proxyOK/long/short логиката)', () => {
  function buildTrend(dir, n = 25) {
    const out = [];
    let price = 100;
    for (let i = 0; i < n; i++) {
      price += dir === 'up' ? 0.3 : -0.3;
      out.push({ open: price, high: price + 0.2, low: price - 0.2, close: price, volume: 50 });
    }
    return out;
  }
  it('недостатъчно свещи -> ema/emaDistancePct:null', () => {
    const r = calcMMx25Entry([{ open: 1, high: 1, low: 1, close: 1, volume: 1 }]);
    expect(r).toEqual({ long: false, short: false, ema: null, emaDistancePct: null });
  });
  it('emaDistancePct е неотрицателно число (абсолютно разстояние), когато има достатъчно данни', () => {
    const r = calcMMx25Entry(buildTrend('up'));
    expect(typeof r.emaDistancePct).toBe('number');
    expect(r.emaDistancePct).toBeGreaterThanOrEqual(0);
  });
});

describe('tagTypeKey / tagSoloKey', () => {
  it('tagTypeKey връща r.type, null когато липсва', () => {
    expect(tagTypeKey({ type: 'flush' })).toBe('flush');
    expect(tagTypeKey({})).toBeNull();
  });
  it('tagSoloKey -> "solo" без concurrentTypes, "coFired" с непразен масив', () => {
    expect(tagSoloKey({ concurrentTypes: [] })).toBe('solo');
    expect(tagSoloKey({})).toBe('solo');
    expect(tagSoloKey({ concurrentTypes: ['dumpSqueeze'] })).toBe('coFired');
  });
});

describe('buildTagOutcomeTypeSoloBreakdown', () => {
  it('разделя solo/coFired записи по тип, брои коректно всеки хоризонт', () => {
    const records = [
      { type: 'flush', concurrentTypes: [], outcome5m: 1.0 },
      { type: 'flush', concurrentTypes: [], outcome5m: -0.5 },
      { type: 'flush', concurrentTypes: ['dumpSqueeze'], outcome5m: 2.0 },
    ];
    const out = buildTagOutcomeTypeSoloBreakdown(records);
    expect(out.flush.solo.m5.count).toBe(2);
    expect(out.flush.coFired.m5.count).toBe(1);
    expect(out.flush.coFired.m5.avgOutcomePct).toBe(2.0);
  });
  it('тип без записи от едната категория -> count:0 fallback, не undefined/throw', () => {
    const records = [{ type: 'mm', concurrentTypes: [], outcome5m: 1.0 }];
    const out = buildTagOutcomeTypeSoloBreakdown(records);
    expect(out.mm.coFired.m5).toEqual({ count: 0, avgOutcomePct: null, winRatePct: null });
    expect(out.mm.coFired.m240).toEqual({ count: 0, avgOutcomePct: null, winRatePct: null });
  });
  it('празен вход -> празен обект, без throw', () => {
    expect(buildTagOutcomeTypeSoloBreakdown([])).toEqual({});
  });
});

describe('buildTagCoFireCounts', () => {
  it('брои реалните co-fire двойки (type+other), отговаря директно на "теоретично срещу реално"', () => {
    const records = [
      { type: 'flush', concurrentTypes: ['dumpSqueeze'] },
      { type: 'flush', concurrentTypes: ['dumpSqueeze', 'blowoff'] },
      { type: 'mm', concurrentTypes: [] },
    ];
    const out = buildTagCoFireCounts(records);
    expect(out['flush+dumpSqueeze']).toBe(2);
    expect(out['flush+blowoff']).toBe(1);
    expect(out['mm+dumpSqueeze']).toBeUndefined();
  });
  it('без concurrentTypes никъде -> празен обект', () => {
    expect(buildTagCoFireCounts([{ type: 'mm', concurrentTypes: [] }, { type: 'flush' }])).toEqual({});
  });
});

describe('buildTagOutcomeSummary', () => {
  it('комбинира byType/bySolo/byTypeSolo/coFireCounts в един обект', () => {
    const records = [
      { type: 'flush', concurrentTypes: ['dumpSqueeze'], outcome5m: 1.0 },
      { type: 'dumpSqueeze', concurrentTypes: ['flush'], outcome5m: -1.0 },
    ];
    const summary = buildTagOutcomeSummary(records);
    expect(summary.byType.flush.m5.count).toBe(1);
    expect(summary.bySolo.coFired.m5.count).toBe(2);
    expect(summary.byTypeSolo.flush.coFired.m5.count).toBe(1);
    expect(summary.coFireCounts).toEqual({ 'flush+dumpSqueeze': 1, 'dumpSqueeze+flush': 1 });
  });
  it('празен масив -> не хвърля, връща пусти агрегати', () => {
    const summary = buildTagOutcomeSummary([]);
    expect(summary.byType).toEqual({});
    expect(summary.coFireCounts).toEqual({});
  });
});

// SANITY ПРАГ ЗА OUTCOME% (12.12.2026, активно историческо калибриране -
// реален ACNUSDT казус, 30.11: entryPrice сгрешена ~0.0032 вместо ~242,
// изчислено outcome60m стигна 7.5 МИЛИОНА % и изкриви целия avgOutcomePct за
// mmX25 в /tag-outcome-diagnostics). Тестовете тук са срещу
// buildTagOutcomeSummary (публичния агрегатор), не директно срещу
// buildOutcomeStatsForField (вътрешна, неекспортирана), за да отразят
// реалния consumer път.
describe('OUTCOME_SANITY_MAX_ABS_PCT - защита срещу corrupted outcome% (12.12.2026, ACNUSDT казус)', () => {
  it('нормални стойности (под прага) участват в avg/winRate, както преди', () => {
    const records = [
      { type: 'mmX25', concurrentTypes: [], outcome60m: 2.0 },
      { type: 'mmX25', concurrentTypes: [], outcome60m: -1.0 },
    ];
    const summary = buildTagOutcomeSummary(records);
    expect(summary.byType.mmX25.m60.count).toBe(2);
    expect(summary.byType.mmX25.m60.avgOutcomePct).toBeCloseTo(0.5, 6);
    expect(summary.byType.mmX25.m60.winRatePct).toBe(50);
  });
  it('corrupted запис (|outcome| > 90%, аналог на реалния ACNUSDT 7.5М% казус) се изключва изцяло от count/avg/winRate', () => {
    const records = [
      { type: 'mmX25', concurrentTypes: [], outcome60m: 2.0 },
      { type: 'mmX25', concurrentTypes: [], outcome60m: 7571908.75 }, // реалната ACNUSDT стойност
    ];
    const summary = buildTagOutcomeSummary(records);
    expect(summary.byType.mmX25.m60.count).toBe(1); // НЕ 2 - corrupted записът не се брои изобщо
    expect(summary.byType.mmX25.m60.avgOutcomePct).toBeCloseTo(2.0, 6); // не 3785955+ - изкривяването е премахнато
  });
  it('границата е 90% - 90 включен (участва), 90.0001 изключен', () => {
    const atLimit = buildTagOutcomeSummary([{ type: 'x', concurrentTypes: [], outcome60m: 90 }]);
    expect(atLimit.byType.x.m60.count).toBe(1);
    const overLimit = buildTagOutcomeSummary([{ type: 'x', concurrentTypes: [], outcome60m: 90.0001 }]);
    expect(overLimit.byType.x.m60.count).toBe(0);
  });
  it('симетрично за отрицателни стойности (голям негативен "outcome" също се изключва)', () => {
    const summary = buildTagOutcomeSummary([{ type: 'x', concurrentTypes: [], outcome60m: -99.998 }]);
    expect(summary.byType.x.m60.count).toBe(0);
  });
  it('правдоподобни реални екстремуми (до ~55%, наблюдавани в реалните данни за други символи) НЕ се засягат', () => {
    const summary = buildTagOutcomeSummary([{ type: 'x', concurrentTypes: [], outcome60m: 54.47 }]);
    expect(summary.byType.x.m60.count).toBe(1);
    expect(summary.byType.x.m60.avgOutcomePct).toBeCloseTo(54.47, 6);
  });
});

// STRUCTURAL - потвърждава wiring-а в scanSymbolSignals (нов pending запис
// само за TAG_OUTCOME_TRACKED_TYPES + резолюция, огледално на
// pendingOutcomes блока) директно от source-а, без да извикваме цялата
// scanSymbolSignals (изисква тежък fetch mocking) - виж (D) структурния
// подход в worker-liquidation-veto.test.js.
describe('scanSymbolSignals wiring (structural)', () => {
  it('пише pending tag-outcome запис само за newFired сигнали от TAG_OUTCOME_TRACKED_TYPES', () => {
    const needle = 'const trackedNewFired = newFired.filter(sig => TAG_OUTCOME_TRACKED_TYPES.has(sig.type));';
    expect(WORKER_SRC.includes(needle)).toBe(true);
  });
  it('concurrentTypes хваща ВСИЧКИ newFired типове в тика (не само tracked), не само tracked списъка', () => {
    const needle = 'const allNewTypes = newFired.map(sig => sig.type);';
    expect(WORKER_SRC.includes(needle)).toBe(true);
    const concurrentNeedle = 'const concurrentTypes = allNewTypes.filter(t => t !== sig.type);';
    expect(WORKER_SRC.includes(concurrentNeedle)).toBe(true);
  });
  it('резолюционният блок е огледален на pendingOutcomes (updateExcursion + resolvePendingOutcomeHorizons), преди saveSymbolState', () => {
    const needle = 'if (state.pendingTagOutcomes && state.pendingTagOutcomes.length && env.ALERT_STATE) {';
    const idx = WORKER_SRC.indexOf(needle);
    expect(idx).toBeGreaterThan(-1);
    const saveIdx = WORKER_SRC.indexOf('await saveSymbolState(env, symbol, state, kvPrefix);');
    expect(saveIdx).toBeGreaterThan(idx);
  });
  it('НЕ пипа longScore/shortScore/activeSignals - изцяло observational, нулево влияние върху WhatsApp съобщението', () => {
    // Записващият блок трябва да е СЛЕД longScore/shortScore изчислението, не преди.
    const scoreIdx = WORKER_SRC.indexOf("const longScore = computeFamilyCappedScore(activeSignals, 'long');");
    const trackerIdx = WORKER_SRC.indexOf('const trackedNewFired = newFired.filter(sig => TAG_OUTCOME_TRACKED_TYPES.has(sig.type));');
    expect(scoreIdx).toBeGreaterThan(-1);
    expect(trackerIdx).toBeGreaterThan(scoreIdx);
  });
  it('magnitude се подава от sig.magnitude към buildTagOutcomeRecord (т.4, 2026-11-26)', () => {
    expect(WORKER_SRC).toContain("buildTagOutcomeRecord({ symbol, type: sig.type, direction: sig.direction, at: now, price, concurrentTypes, magnitude: sig.magnitude });");
  });
  it('impulseAtr/mmX25 fired записите носят magnitude от съответния detector (atrPct/emaDistancePct)', () => {
    expect(WORKER_SRC).toContain("type: 'impulseAtr', magnitude: impulseAtr.atrPct");
    expect(WORKER_SRC).toContain("type: 'mmX25', magnitude: x25.emaDistancePct");
  });
  it('веднага след tagOutcomeKey put, пише и в type index-а (2026-12-03 фикс - виж appendTagOutcomeTypeIndex)', () => {
    const putIdx = WORKER_SRC.indexOf('await env.ALERT_STATE.put(tagOutcomeKey, JSON.stringify(record));');
    const appendIdx = WORKER_SRC.indexOf('await appendTagOutcomeTypeIndex(env, sig.type, tagOutcomeKey);');
    expect(putIdx).toBeGreaterThan(-1);
    expect(appendIdx).toBeGreaterThan(putIdx);
  });
});

describe('RELOAD OUTCOME TRACKING (2026-12-04, т.2б от директивата - "провери участието на IMPULSE в RELOAD, дали не показва изчерпване вместо продължение") - RELOAD се тригерва от СЪЩИЯ impulse сигнал, доказан REVERSE @ m240, но никога не е бил outcome-tracked самостоятелно', () => {
  it('reloadFired вече РЪЧНО регистрира pending tag-outcome запис (type: "reload"), reuse на СЪЩИЯ механизъм', () => {
    const idx = WORKER_SRC.indexOf('reloadFired = true;');
    expect(idx).toBeGreaterThan(-1);
    const block = WORKER_SRC.slice(idx, idx + 2200);
    expect(block).toContain("buildTagOutcomeRecord({ symbol, type: 'reload', direction: reloadDirection, at: now, price, concurrentTypes: [] });");
    expect(block).toContain("await appendTagOutcomeTypeIndex(env, 'reload', reloadTagOutcomeKey);");
    expect(block).toContain('state.pendingTagOutcomes.push({ key: reloadTagOutcomeKey,');
  });
  it('регистрацията е ВЪТРЕ в if(triggered), след state.reloadWindow=null - не променя самото reloadFired/reloadDirection изчисление по-горе', () => {
    const resetIdx = WORKER_SRC.indexOf('state.reloadWindow = null; // веднъж отключен');
    const regIdx = WORKER_SRC.indexOf("buildTagOutcomeRecord({ symbol, type: 'reload',");
    expect(resetIdx).toBeGreaterThan(-1);
    expect(regIdx).toBeGreaterThan(resetIdx);
  });
  it("'reload' НЕ е добавен в TAG_OUTCOME_TRACKED_TYPES (документирано умишлено - Set-ът гейтва само generic fired/newFired цикъла, който RELOAD не минава през)", () => {
    expect(TAG_OUTCOME_TRACKED_TYPES.has('reload')).toBe(false);
  });
  it('loadTagOutcomeRecordsByType("reload") работи независимо от TAG_OUTCOME_TRACKED_TYPES - чете по индекс ключа, не по Set-а', async () => {
    const now = 1796400000000;
    const kv = makeKv({
      [tagOutcomeTypeIndexKey('reload')]: JSON.stringify(['tagoutcome:AUSDT:1:reload']),
      'tagoutcome:AUSDT:1:reload': JSON.stringify({ symbol: 'AUSDT', type: 'reload', direction: 'long', at: now, entryPrice: 1 }),
    });
    const { records } = await loadTagOutcomeRecordsByType({ ALERT_STATE: kv }, 'reload');
    expect(records.length).toBe(1);
    expect(records[0].type).toBe('reload');
  });
});

// TYPE INDEX (2026-12-03) - виж mrsymidx/appendMrEpisodeSymbolIndex в
// worker-mr-integration.test.js за идентичния прецедент.
describe('TYPE INDEX - appendTagOutcomeTypeIndex / loadTagOutcomeRecordsByType', () => {
  it('append + lookup basic round-trip', async () => {
    const kv = makeKv();
    await appendTagOutcomeTypeIndex({ ALERT_STATE: kv }, 'flush', 'tagoutcome:BTC:1000:flush');
    const raw = await kv.get(tagOutcomeTypeIndexKey('flush'));
    expect(JSON.parse(raw)).toEqual(['tagoutcome:BTC:1000:flush']);
  });
  it('dedup - повторен append на СЪЩИЯ ключ не дублира', async () => {
    const kv = makeKv();
    await appendTagOutcomeTypeIndex({ ALERT_STATE: kv }, 'flush', 'tagoutcome:BTC:1000:flush');
    await appendTagOutcomeTypeIndex({ ALERT_STATE: kv }, 'flush', 'tagoutcome:BTC:1000:flush');
    const raw = await kv.get(tagOutcomeTypeIndexKey('flush'));
    expect(JSON.parse(raw)).toHaveLength(1);
  });
  it('FIFO cap при TAG_OUTCOME_TYPE_INDEX_MAX - пази последните, не първите', async () => {
    const kv = makeKv({ [tagOutcomeTypeIndexKey('flush')]: JSON.stringify(Array.from({ length: TAG_OUTCOME_TYPE_INDEX_MAX }, (_, i) => `k${i}`)) });
    await appendTagOutcomeTypeIndex({ ALERT_STATE: kv }, 'flush', 'kNEW');
    const ids = JSON.parse(await kv.get(tagOutcomeTypeIndexKey('flush')));
    expect(ids).toHaveLength(TAG_OUTCOME_TYPE_INDEX_MAX);
    expect(ids[ids.length - 1]).toBe('kNEW');
    expect(ids).not.toContain('k0');
  });
  it('loadTagOutcomeRecordsByType търпи "мъртви" ключове в индекса (вече изтрит/липсващ запис) - пропуска ги', async () => {
    const kv = makeKv({
      [tagOutcomeTypeIndexKey('flush')]: JSON.stringify(['tagoutcome:BTC:1000:flush', 'tagoutcome:BTC:GONE:flush']),
      'tagoutcome:BTC:1000:flush': JSON.stringify({ symbol: 'BTC', type: 'flush', at: 1000 }),
    });
    const { records, truncated } = await loadTagOutcomeRecordsByType({ ALERT_STATE: kv }, 'flush');
    expect(records).toHaveLength(1);
    expect(records[0].at).toBe(1000);
    expect(truncated).toBe(false);
  });
  it('липсващ env.ALERT_STATE/type -> празен резултат', async () => {
    expect(await loadTagOutcomeRecordsByType({}, 'flush')).toEqual({ records: [], truncated: false, totalIndexed: 0 });
    expect(await loadTagOutcomeRecordsByType({ ALERT_STATE: makeKv() }, '')).toEqual({ records: [], truncated: false, totalIndexed: 0 });
  });
  it('READ-CAP (TAG_OUTCOME_TYPE_READ_MAX) - над прага взима само последните N (най-пресни), truncated:true', async () => {
    const seed = {};
    const allKeys = [];
    for (let i = 0; i < TAG_OUTCOME_TYPE_READ_MAX + 50; i++) {
      const k = `tagoutcome:BTC:${i}:flush`;
      seed[k] = JSON.stringify({ symbol: 'BTC', type: 'flush', at: i });
      allKeys.push(k);
    }
    seed[tagOutcomeTypeIndexKey('flush')] = JSON.stringify(allKeys);
    const kv = makeKv(seed);
    const { records, truncated, totalIndexed } = await loadTagOutcomeRecordsByType({ ALERT_STATE: kv }, 'flush');
    expect(truncated).toBe(true);
    expect(totalIndexed).toBe(TAG_OUTCOME_TYPE_READ_MAX + 50);
    expect(records).toHaveLength(TAG_OUTCOME_TYPE_READ_MAX);
    expect(records[records.length - 1].at).toBe(TAG_OUTCOME_TYPE_READ_MAX + 49); // най-новия, не най-стария
  });
});

describe('/tag-outcome-diagnostics?type= - намира записи ОТВЪД първите 500 (регресионен тест за truncation фикса)', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/tag-outcome-diagnostics${qs}`), env, { waitUntil() {} });
  it('600 flush записа, индексирани - ВСИЧКИТЕ 600 се намират, truncated:false, без дублиране', async () => {
    const seed = {};
    const indexKeys = [];
    for (let i = 0; i < 600; i++) {
      const k = `tagoutcome:ETHUSDT:${1000 + i}:flush`;
      seed[k] = JSON.stringify({ symbol: 'ETHUSDT', type: 'flush', direction: 'long', at: 1000 + i, concurrentTypes: [] });
      indexKeys.push(k);
    }
    seed[tagOutcomeTypeIndexKey('flush')] = JSON.stringify(indexKeys);
    const kv = makeKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&type=flush&limit=5000');
    const body = await res.json();
    expect(body.count).toBe(600); // > старият MAX_KEYS_SCANNED=500 на no-filter клона
    expect(body.truncated).toBe(false);
    const uniqueAts = new Set(body.records.map(r => r.at));
    expect(uniqueAts.size).toBe(600); // без дублиране
  });
});

describe('/tag-outcome-diagnostics?type=&pageSize= - пагиниран исторически export (2026-12-04, т.5 от директивата)', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/tag-outcome-diagnostics${qs}`), env, { waitUntil() {} });
  function seedType(n, type = 'mmX25') {
    const seed = {};
    const indexKeys = [];
    for (let i = 0; i < n; i++) {
      const k = `tagoutcome:ETHUSDT:${1000 + i}:${type}`;
      seed[k] = JSON.stringify({ symbol: 'ETHUSDT', type, direction: 'long', at: 1000 + i, concurrentTypes: [] });
      indexKeys.push(k);
    }
    seed[tagOutcomeTypeIndexKey(type)] = JSON.stringify(indexKeys);
    return { seed, indexKeys };
  }
  it('без ?pageSize= поведението остава непипнато (стария клон, limit/summary)', async () => {
    const { seed } = seedType(10, 'flush');
    const res = await call({ ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' }, '?token=secret&type=flush');
    const body = await res.json();
    expect(body.summary).toBeTruthy();
    expect(body.done).toBeUndefined();
  });
  it('страницира ПРЕЗ целия индекс (над TAG_OUTCOME_TYPE_READ_MAX=2000) без да препрочита всичко всеки път - най-новите първи', async () => {
    const { seed } = seedType(2500, 'mmX25');
    const kv = makeKv(seed);
    const res1 = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&type=mmX25&pageSize=1000');
    const body1 = await res1.json();
    expect(body1.totalIndexed).toBe(2500);
    expect(body1.count).toBe(1000);
    expect(body1.done).toBe(false);
    expect(body1.records[0].at).toBe(1000 + 2499); // най-новия пръв
    expect(body1.nextCursor).toBe('1000');

    const res2 = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, `?token=secret&type=mmX25&pageSize=1000&cursor=${body1.nextCursor}`);
    const body2 = await res2.json();
    expect(body2.count).toBe(1000);
    expect(body2.done).toBe(false);

    const res3 = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, `?token=secret&type=mmX25&pageSize=1000&cursor=${body2.nextCursor}`);
    const body3 = await res3.json();
    expect(body3.count).toBe(500); // остатък 2500-1000-1000
    expect(body3.done).toBe(true);
    expect(body3.nextCursor).toBeNull();

    const allAts = new Set([...body1.records, ...body2.records, ...body3.records].map(r => r.at));
    expect(allAts.size).toBe(2500); // без дублиране, без пропуски през страниците
  });
  it('без индекс за type-а -> totalIndexed:0, done:true, без грешка', async () => {
    const res = await call({ ALERT_STATE: makeKv({}), TELEMETRY_TOKEN: 'secret' }, '?token=secret&type=mmX25&pageSize=500');
    const body = await res.json();
    expect(body.totalIndexed).toBe(0);
    expect(body.count).toBe(0);
    expect(body.done).toBe(true);
  });
  it('без token -> 401 дори с pageSize', async () => {
    const res = await call({ ALERT_STATE: makeKv({}), TELEMETRY_TOKEN: 'secret' }, '?type=mmX25&pageSize=500');
    expect(res.status).toBe(401);
  });
});

describe('POST /tag-outcome-type-index-backfill - еднократна поддръжка за данни отпреди фикса', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/tag-outcome-type-index-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('индексира ВСИЧКИ съществуващи tagoutcome: записи на една страница, done:true', async () => {
    const kv = makeKv({
      'tagoutcome:BTC:1000:flush': JSON.stringify({ symbol: 'BTC', type: 'flush', at: 1000 }),
      'tagoutcome:ETH:2000:mm': JSON.stringify({ symbol: 'ETH', type: 'mm', at: 2000 }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(2);
    expect(body.indexed).toBe(2);
    expect(body.done).toBe(true);
    expect(body.nextCursor).toBeNull();
    const { records: flushRecords } = await loadTagOutcomeRecordsByType({ ALERT_STATE: kv }, 'flush');
    expect(flushRecords).toHaveLength(1);
    expect(flushRecords[0].symbol).toBe('BTC');
  });
  it('повтаря се безопасно (dedup) - НЕ дублира при втори проход', async () => {
    const kv = makeKv({ 'tagoutcome:BTC:1000:flush': JSON.stringify({ symbol: 'BTC', type: 'flush', at: 1000 }) });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const { records: flushRecords } = await loadTagOutcomeRecordsByType({ ALERT_STATE: kv }, 'flush');
    expect(flushRecords).toHaveLength(1);
  });
  it('пагинира с cursor, когато страницата не е пълна', async () => {
    const m = new Map(Object.entries({
      'tagoutcome:BTC:1000:flush': JSON.stringify({ symbol: 'BTC', type: 'flush', at: 1000 }),
      'tagoutcome:ETH:2000:mm': JSON.stringify({ symbol: 'ETH', type: 'mm', at: 2000 }),
    }));
    const kv = {
      get: async (k) => (m.has(k) ? m.get(k) : null),
      put: async (k, v) => { m.set(k, v); },
      list: async ({ prefix = '', cursor } = {}) => {
        const allKeys = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
        const start = cursor ? parseInt(cursor, 10) : 0;
        const page = allKeys.slice(start, start + 1);
        const list_complete = start + 1 >= allKeys.length;
        return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(start + 1) };
      },
    };
    const res1 = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});

describe('/tag-outcome-diagnostics endpoint', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/tag-outcome-diagnostics${qs}`), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    const res = await call({ ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' });
    expect(res.status).toBe(401);
  });

  it('без ALERT_STATE конфигуриран -> 500', async () => {
    const res = await call({ TELEMETRY_TOKEN: 'secret' }, '?token=secret');
    expect(res.status).toBe(500);
  });

  it('с валиден token връща records + агрегиран summary, сортирани по at descending', async () => {
    const r1 = { symbol: 'BTC', type: 'flush', direction: 'short', at: 1000, entryPrice: 64000, concurrentTypes: [], outcome5m: 1.0 };
    const r2 = { symbol: 'BTC', type: 'dumpSqueeze', direction: 'short', at: 2000, entryPrice: 63900, concurrentTypes: ['flush'], outcome5m: -0.5 };
    const kv = makeKv({
      'tagoutcome:BTC:1000:flush': JSON.stringify(r1),
      'tagoutcome:BTC:2000:dumpSqueeze': JSON.stringify(r2),
    });
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.truncated).toBe(false);
    expect(body.records[0].at).toBe(2000);
    expect(body.records[1].at).toBe(1000);
    expect(body.summary.byType.flush.m5.count).toBe(1);
    expect(body.summary.coFireCounts).toEqual({ 'dumpSqueeze+flush': 1 });
  });

  it('?type= филтрира records през type index-а (2026-12-03 фикс), truncated:false', async () => {
    const r1 = { symbol: 'BTC', type: 'flush', direction: 'short', at: 1000, concurrentTypes: [] };
    const r2 = { symbol: 'BTC', type: 'mm', direction: 'long', at: 2000, concurrentTypes: [] };
    const kv = makeKv({
      'tagoutcome:BTC:1000:flush': JSON.stringify(r1),
      'tagoutcome:BTC:2000:mm': JSON.stringify(r2),
      [tagOutcomeTypeIndexKey('flush')]: JSON.stringify(['tagoutcome:BTC:1000:flush']),
    });
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&type=flush');
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.truncated).toBe(false);
    expect(body.records[0].type).toBe('flush');
  });

  it('?type= без индексни записи (все още небекфилнати стари данни) -> count=0, не хвърля грешка', async () => {
    const kv = makeKv({ 'tagoutcome:BTC:1000:flush': JSON.stringify({ symbol: 'BTC', type: 'flush', at: 1000, concurrentTypes: [] }) });
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&type=flush');
    const body = await res.json();
    expect(body.count).toBe(0);
  });

  it('?limit= ограничава records, но summary отразява ВСИЧКИТЕ натрупани записи (не само sample-а)', async () => {
    const seed = {};
    for (let i = 0; i < 5; i++) {
      seed[`tagoutcome:BTC:${1000 + i}:flush`] = JSON.stringify({ symbol: 'BTC', type: 'flush', direction: 'short', at: 1000 + i, concurrentTypes: [], outcome5m: 1.0 });
    }
    const kv = makeKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=2');
    const body = await res.json();
    expect(body.records.length).toBe(2);
    expect(body.truncated).toBe(true);
    expect(body.count).toBe(5);
    expect(body.summary.byType.flush.m5.count).toBe(5);
  });

  it('read-only - не пише в KV', async () => {
    const kv = makeKv({ 'tagoutcome:BTC:1000:flush': JSON.stringify({ symbol: 'BTC', type: 'flush', at: 1000, concurrentTypes: [] }) });
    let wrote = false;
    const originalPut = kv.put;
    kv.put = async (...args) => { wrote = true; return originalPut(...args); };
    await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret');
    expect(wrote).toBe(false);
  });
});
