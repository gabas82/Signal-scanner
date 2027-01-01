// DISCOVERY TOP5 ЗАКЛЮЧЕНИ СЛОТОВЕ - МИНИМАЛНО ДИАГНОСТИЧНО ДОПЪЛНЕНИЕ (задача
// №5, 24.12.2026, собственик - "колко време DISCOVERY TOP 5 остава без
// свободен слот... колко нови кандидати с по-висок score не са допуснати...
// има ли повторно ARMED без съществена нова ценова структура"). Чисто
// diagnostic/statistics слой - тестовете тук НЕ пипат заключването/ранкинга/
// MR/EARLY ENTRY логиката.
import { describe, it, expect } from 'vitest';
import {
  computeDiscoveryPoolUpdate, updateDiscoveryFullSlotsDiagnostic, buildMrLifecycleRearmStats,
  buildDiscoveryZeroScoreLockUpdate, updateDiscoveryZeroScoreLockDiagnostic,
  buildDiscoverySetupStagnationUpdate, updateDiscoverySetupStagnationDiagnostic,
  buildMrSetupCreatedRecord, buildMrArmedCreatedRecord, buildMrArmedResetRecord,
  DISCOVERY_POOL_MAX_SIZE, DISCOVERY_WEAK_SCORE_THRESHOLD, DISCOVERY_WEAK_TICK_LIMIT,
  updateDiscoveryPool, ARMED_EXPIRY_HOURS,
} from './worker/worker.js';

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix = '' } = {}) => {
      const keys = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
      return { keys: keys.map(name => ({ name })), list_complete: true, cursor: undefined };
    },
  };
}

const baseConfig = { maxSize: DISCOVERY_POOL_MAX_SIZE, ttlMs: 48 * 3600000, weakScoreThreshold: DISCOVERY_WEAK_SCORE_THRESHOLD, weakTickLimit: DISCOVERY_WEAK_TICK_LIMIT };

function lockedMember(symbol, score) {
  return { symbol, enteredAt: 0, weakTicks: 0, locked: true, lastScore: score, lastDirection: 'long', lastConfidence: null };
}

describe('computeDiscoveryPoolUpdate - новите openSlots/lockedSymbols/rejectedNewCandidates полета', () => {
  it('openSlots=0 и rejectedNewCandidates изброява новите кандидати, когато всички слотове са заключени', () => {
    const currentPool = Array.from({ length: DISCOVERY_POOL_MAX_SIZE }, (_, i) => lockedMember(`LOCK${i}USDT`, 0));
    const lockedSymbols = new Set(currentPool.map((m) => m.symbol));
    const scoresBySymbol = {
      NEW1USDT: { score: 5, direction: 'long', confidence: null, price: 1 },
      NEW2USDT: { score: 3, direction: 'short', confidence: null, price: 1 },
    };
    const result = computeDiscoveryPoolUpdate({ currentPool, scoresBySymbol, lockedSymbols, now: 1000, config: baseConfig });
    expect(result.openSlots).toBe(0);
    expect(result.lockedCount).toBe(DISCOVERY_POOL_MAX_SIZE);
    expect(result.lockedSymbols.sort()).toEqual(currentPool.map((m) => m.symbol).sort());
    expect(result.rejectedNewCandidates.map((c) => c.symbol).sort()).toEqual(['NEW1USDT', 'NEW2USDT']);
    expect(result.rejectedNewCandidates.find((c) => c.symbol === 'NEW1USDT').lastScore).toBe(5);
    // newPool/exited поведението остава НЕПРОМЕНЕНО - заключените пазят слота си.
    expect(result.newPool).toHaveLength(DISCOVERY_POOL_MAX_SIZE);
    expect(result.exited).toHaveLength(0);
  });

  it('openSlots>0 - новите кандидати, които се побират, НЕ се водят отхвърлени', () => {
    const currentPool = [lockedMember('LOCK0USDT', 0)];
    const lockedSymbols = new Set(['LOCK0USDT']);
    const scoresBySymbol = { NEW1USDT: { score: 5, direction: 'long', confidence: null, price: 1 } };
    const result = computeDiscoveryPoolUpdate({ currentPool, scoresBySymbol, lockedSymbols, now: 1000, config: baseConfig });
    expect(result.openSlots).toBe(DISCOVERY_POOL_MAX_SIZE - 1);
    expect(result.rejectedNewCandidates).toHaveLength(0);
    expect(result.newPool.some((m) => m.symbol === 'NEW1USDT')).toBe(true);
  });

  it('displaced (вече съществуващ, незаключен член) НЕ се смесва с rejectedNewCandidates', () => {
    const currentPool = [{ symbol: 'WEAKUSDT', enteredAt: 0, weakTicks: 0, locked: false, lastScore: 1 }];
    const lockedSymbols = new Set();
    // Запълваме всички MAX_SIZE слота с по-силни нови кандидати -> WEAKUSDT отпада като displaced.
    const scoresBySymbol = { WEAKUSDT: { score: 1, direction: 'long', confidence: null, price: 1 } };
    // DISCOVERY_POOL_MAX_SIZE+1 нови по-силни кандидати за точно DISCOVERY_POOL_MAX_SIZE отворени слота -
    // точно 1 от тях остава реално отхвърлен (нов кандидат, никога не бил pool член).
    for (let i = 0; i <= DISCOVERY_POOL_MAX_SIZE; i++) scoresBySymbol[`STRONG${i}USDT`] = { score: 10, direction: 'long', confidence: null, price: 1 };
    const result = computeDiscoveryPoolUpdate({ currentPool, scoresBySymbol, lockedSymbols, now: 1000, config: baseConfig });
    expect(result.exited.find((e) => e.symbol === 'WEAKUSDT').exitReason).toBe('displaced');
    expect(result.rejectedNewCandidates.map((c) => c.symbol)).not.toContain('WEAKUSDT');
    expect(result.rejectedNewCandidates).toHaveLength(1); // STRONG0..4 влизат (5 слота), STRONG5 остава отхвърлен
  });
});

describe('updateDiscoveryFullSlotsDiagnostic - active/archive стрийк (огледален на discoverywakeupactive)', () => {
  function fakeKv() {
    const store = new Map();
    return {
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
      _store: store,
    };
  }

  it('openSlots===0 стартира и натрупва active стрийк, пазейки максималния score на отхвърлените', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryFullSlotsDiagnostic(env, {
      openSlots: 0, lockedSymbols: ['AUSDT', 'BUSDT'],
      rejectedNewCandidates: [{ symbol: 'NEWUSDT', lastScore: 2, lastDirection: 'long' }],
    }, 1000);
    await updateDiscoveryFullSlotsDiagnostic(env, {
      openSlots: 0, lockedSymbols: ['AUSDT', 'BUSDT'],
      rejectedNewCandidates: [{ symbol: 'NEWUSDT', lastScore: 5, lastDirection: 'long' }],
    }, 2000);
    const active = JSON.parse(await kv.get('discoveryfullslotsactive'));
    expect(active.startAt).toBe(1000);
    expect(active.lastSeenAt).toBe(2000);
    expect(active.ticks).toBe(2);
    expect(active.rejectedCandidates.NEWUSDT.maxScore).toBe(5); // по-високия от двата тика, не последния
  });

  it('openSlots>0 архивира и изчиства стрийка', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryFullSlotsDiagnostic(env, { openSlots: 0, lockedSymbols: ['AUSDT'], rejectedNewCandidates: [] }, 1000);
    await updateDiscoveryFullSlotsDiagnostic(env, { openSlots: 1, lockedSymbols: ['AUSDT'], rejectedNewCandidates: [] }, 601000); // +10мин (600000ms)
    expect(await kv.get('discoveryfullslotsactive')).toBeNull();
    const archived = JSON.parse(await kv.get('discoveryfullslotsarchive:1000'));
    expect(archived.startAt).toBe(1000);
    expect(archived.endAt).toBe(601000);
    expect(archived.durationMin).toBeCloseTo(10, 5);
    expect(archived.ticks).toBe(1);
  });

  it('openSlots>0 без предходен active стрийк е no-op (не пише нищо)', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryFullSlotsDiagnostic(env, { openSlots: 2, lockedSymbols: [], rejectedNewCandidates: [] }, 1000);
    expect(kv._store.size).toBe(0);
  });
});

describe('buildMrLifecycleRearmStats - преармиране без нова структура', () => {
  it('отчита rearm само след ПЪРВОТО armed_created на посока (n-1 преходи, не n)', () => {
    const records = [
      { kind: 'armed_created', direction: 'long', at: 100, structuralReference: 10 },
      { kind: 'armed_created', direction: 'long', at: 200, structuralReference: 10 }, // непроменена структура
      { kind: 'armed_created', direction: 'long', at: 300, structuralReference: 12 }, // нова структура
    ];
    const stats = buildMrLifecycleRearmStats(records);
    expect(stats.rearmTotal).toBe(2);
    expect(stats.rearmUnchangedStruct).toBe(1);
    expect(stats.rearmUnchangedStructPct).toBe(50);
  });

  it('long и short се броят отделно, не се смесват', () => {
    const records = [
      { kind: 'armed_created', direction: 'long', at: 100, structuralReference: 10 },
      { kind: 'armed_created', direction: 'short', at: 150, structuralReference: 99 },
      { kind: 'armed_created', direction: 'long', at: 200, structuralReference: 10 },
      { kind: 'armed_created', direction: 'short', at: 250, structuralReference: 99 },
    ];
    const stats = buildMrLifecycleRearmStats(records);
    expect(stats.rearmTotal).toBe(2); // 1 long rearm + 1 short rearm
    expect(stats.rearmUnchangedStruct).toBe(2);
    expect(stats.rearmUnchangedStructPct).toBe(100);
  });

  it('нулеви/единични записи връщат честен null pct, не фиктивна 0', () => {
    expect(buildMrLifecycleRearmStats([]).rearmUnchangedStructPct).toBeNull();
    expect(buildMrLifecycleRearmStats([{ kind: 'armed_created', direction: 'long', at: 100, structuralReference: 10 }]).rearmUnchangedStructPct).toBeNull();
  });

  it('null structuralReference никога не се брои като "непроменена" - отделен rearmUnconfirmed бройник, изваден от знаменателя на pct', () => {
    const records = [
      { kind: 'armed_created', direction: 'long', at: 100, structuralReference: null },
      { kind: 'armed_created', direction: 'long', at: 200, structuralReference: null },
    ];
    const stats = buildMrLifecycleRearmStats(records);
    expect(stats.rearmTotal).toBe(1);
    expect(stats.rearmUnchangedStruct).toBe(0);
    expect(stats.rearmChangedStruct).toBe(0);
    expect(stats.rearmUnconfirmed).toBe(1);
    // ВАЖНО: pct е null (0/0 потвърдени двойки), НЕ 0% - иначе един-единствен
    // липсващ reference би изглеждал като "сигурно нова структура", а не
    // "непотвърдено" (собственик, т.2).
    expect(stats.rearmUnchangedStructPct).toBeNull();
    expect(stats.rearmUnconfirmedPct).toBe(100);
  });

  it('смесени двойки - rearmUnchangedStructPct е САМО върху ПОТВЪРДЕНИТЕ (non-null) двойки, не върху rearmTotal', () => {
    const records = [
      { kind: 'armed_created', direction: 'long', at: 100, structuralReference: 10 },
      { kind: 'armed_created', direction: 'long', at: 200, structuralReference: 10 }, // confirmed, unchanged
      { kind: 'armed_created', direction: 'long', at: 300, structuralReference: null }, // unconfirmed (пропуска се от pct)
      { kind: 'armed_created', direction: 'long', at: 400, structuralReference: 20 }, // confirmed, changed (vs null - третирано като unconfirmed)
    ];
    const stats = buildMrLifecycleRearmStats(records);
    expect(stats.rearmTotal).toBe(3);
    expect(stats.rearmUnchangedStruct).toBe(1);
    expect(stats.rearmChangedStruct).toBe(0);
    expect(stats.rearmUnconfirmed).toBe(2); // (300,null) и (400 vs предх. null)
    // Без поправката pct би бил 1/3=33.3% (занижено от липсващите данни);
    // с поправката е 1/1=100% (единствената ДВОЙКА с реално сравними стойности).
    expect(stats.rearmUnchangedStructPct).toBe(100);
  });
});

describe('buildMrSetupCreatedRecord/buildMrArmedCreatedRecord/buildMrArmedResetRecord - source tagging', () => {
  it('source="discovery_core" когато подадено explicit (kvPrefix==="sigstate" на call site-а)', () => {
    expect(buildMrSetupCreatedRecord({ symbol: 'BTCUSDT', direction: 'long', price: 1, setupScore: 5, at: 100, source: 'discovery_core' }).source).toBe('discovery_core');
    expect(buildMrArmedCreatedRecord({ symbol: 'BTCUSDT', direction: 'long', priceAtArm: 1, structuralReference: 1, atrAtArm: 1, setupAt: 1, at: 100, source: 'discovery_core' }).source).toBe('discovery_core');
    expect(buildMrArmedResetRecord({ symbol: 'BTCUSDT', direction: 'long', armedAt: 1, priceAtArm: 1, reason: 'setup_lost', price: 1, atrAtArm: 1, source: 'discovery_core' }).source).toBe('discovery_core');
  });
  it('source="migration_radar_pool" когато подадено explicit (kvPrefix==="mrsigstate" на call site-а)', () => {
    expect(buildMrArmedCreatedRecord({ symbol: 'BTCUSDT', direction: 'long', priceAtArm: 1, structuralReference: 1, atrAtArm: 1, setupAt: 1, at: 100, source: 'migration_radar_pool' }).source).toBe('migration_radar_pool');
  });
  it('source е null, не undefined, когато не е подадено (легаси records преди тая поправка)', () => {
    const rec = buildMrArmedCreatedRecord({ symbol: 'BTCUSDT', direction: 'long', priceAtArm: 1, structuralReference: 1, atrAtArm: 1, setupAt: 1, at: 100 });
    expect(rec.source).toBeNull();
    expect('source' in rec).toBe(true); // полето присъства експлицитно, не е изпуснато от JSON.stringify
  });
});

describe('buildDiscoveryZeroScoreLockUpdate - продължителност на заключване при score 0.0 (собственик, т.3)', () => {
  it('стартира нов стрийк за заключен член със score точно 0', () => {
    const { active, closed } = buildDiscoveryZeroScoreLockUpdate(null, [{ symbol: 'KERNELUSDT', locked: true, lastScore: 0 }], 1000);
    expect(active.KERNELUSDT).toEqual({ since: 1000, lastSeenAt: 1000 });
    expect(closed).toHaveLength(0);
  });

  it('score различен от точно 0 (напр. 0.5 "слаб", но не 0) НЕ стартира/продължава стрийк', () => {
    const { active } = buildDiscoveryZeroScoreLockUpdate(null, [{ symbol: 'ALABUSDT', locked: true, lastScore: 0.5 }], 1000);
    expect(active.ALABUSDT).toBeUndefined();
  });

  it('продължава съществуващ стрийк (запазва since, обновява lastSeenAt)', () => {
    const prevActive = { KERNELUSDT: { since: 1000, lastSeenAt: 1000 } };
    const { active } = buildDiscoveryZeroScoreLockUpdate(prevActive, [{ symbol: 'KERNELUSDT', locked: true, lastScore: 0 }], 2000);
    expect(active.KERNELUSDT).toEqual({ since: 1000, lastSeenAt: 2000 });
  });

  it('затваря стрийк щом score се премести ОТ точно 0 (дори леко, напр. 0.1)', () => {
    const prevActive = { KERNELUSDT: { since: 1000, lastSeenAt: 1500 } };
    const { active, closed } = buildDiscoveryZeroScoreLockUpdate(prevActive, [{ symbol: 'KERNELUSDT', locked: true, lastScore: 0.1 }], 2000);
    expect(active.KERNELUSDT).toBeUndefined();
    expect(closed).toEqual([{ symbol: 'KERNELUSDT', since: 1000, endAt: 2000, durationMin: (2000 - 1000) / 60000 }]);
  });

  it('затваря стрийк щом членът вече не е заключен (напуснал е pool-а/лок статуса)', () => {
    const prevActive = { KERNELUSDT: { since: 1000, lastSeenAt: 1500 } };
    const { active, closed } = buildDiscoveryZeroScoreLockUpdate(prevActive, [], 2000);
    expect(active.KERNELUSDT).toBeUndefined();
    expect(closed).toHaveLength(1);
    expect(closed[0].symbol).toBe('KERNELUSDT');
  });

  it('независими стрийкове за различни символи едновременно', () => {
    const { active } = buildDiscoveryZeroScoreLockUpdate(null, [
      { symbol: 'KERNELUSDT', locked: true, lastScore: 0 },
      { symbol: 'ALABUSDT', locked: true, lastScore: 0 },
    ], 1000);
    expect(Object.keys(active).sort()).toEqual(['ALABUSDT', 'KERNELUSDT']);
  });
});

describe('updateDiscoveryZeroScoreLockDiagnostic - KV wiring (активен ключ + per-символ архив)', () => {
  function fakeKv() {
    const store = new Map();
    return {
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
      _store: store,
    };
  }

  it('персистира active обекта в ЕДИН консолидиран ключ', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryZeroScoreLockDiagnostic(env, [{ symbol: 'KERNELUSDT', locked: true, lastScore: 0 }], 1000);
    const active = JSON.parse(await kv.get('discoveryzeroscorelockactive'));
    expect(active.KERNELUSDT.since).toBe(1000);
  });

  it('архивира ЗАТВОРЕН стрийк на отделен per-символ ключ, пази историята за МНОГО затваряния', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryZeroScoreLockDiagnostic(env, [{ symbol: 'KERNELUSDT', locked: true, lastScore: 0 }], 1000);
    await updateDiscoveryZeroScoreLockDiagnostic(env, [{ symbol: 'KERNELUSDT', locked: true, lastScore: 1.5 }], 601000); // score се е преместил - затваря
    const archived = JSON.parse(await kv.get('discoveryzeroscorelockarchive:KERNELUSDT:1000'));
    expect(archived.durationMin).toBeCloseTo(10, 5);
    const active = JSON.parse(await kv.get('discoveryzeroscorelockactive'));
    expect(active.KERNELUSDT).toBeUndefined();
  });
});

// ЕТАП II ревизия, т.4 SETUP (31.12.2026, собственик - "вариант 2: първо
// наблюдение и телеметрия. Не освобождаваме валиден SETUP само поради
// възраст или конкуренция за слот"). Огледално на ZERO-SCORE LOCK тестовете
// по-горе - доказва, че диагностиката е ЧИСТО observability (не пипа
// locked/eviction решението), следи КОНКРЕТНО "заключен заради SETUP, никога
// не е достигнал ARMED" продължителността.
describe('buildDiscoverySetupStagnationUpdate - продължителност на SETUP-locked слот БЕЗ нито едно ARMED (собственик, Етап II т.4, 31.12.2026)', () => {
  it('стартира нов стрийк за заключен член с активен SETUP и НИКОГА armed', () => {
    const { active, closed } = buildDiscoverySetupStagnationUpdate(null, [{ symbol: 'KERNELUSDT', locked: true }], { KERNELUSDT: { hasSetup: true, hasArmed: false } }, 1000);
    expect(active.KERNELUSDT).toEqual({ since: 1000, lastSeenAt: 1000 });
    expect(closed).toHaveLength(0);
  });

  it('член БЕЗ активен SETUP (hasSetup:false) НЕ стартира стрийк, дори ако е locked', () => {
    const { active } = buildDiscoverySetupStagnationUpdate(null, [{ symbol: 'ALABUSDT', locked: true }], { ALABUSDT: { hasSetup: false, hasArmed: false } }, 1000);
    expect(active.ALABUSDT).toBeUndefined();
  });

  it('член, КОЙТО вече е/е бил ARMED (hasArmed:true), НЕ се брои за стагниращ - доказано прогресирал, независимо колко дълго SETUP стои локиран след това', () => {
    const { active } = buildDiscoverySetupStagnationUpdate(null, [{ symbol: 'ARMEDUSDT', locked: true }], { ARMEDUSDT: { hasSetup: true, hasArmed: true } }, 1000);
    expect(active.ARMEDUSDT).toBeUndefined();
  });

  it('продължава съществуващ стрийк (запазва since, обновява lastSeenAt)', () => {
    const prevActive = { KERNELUSDT: { since: 1000, lastSeenAt: 1000 } };
    const { active } = buildDiscoverySetupStagnationUpdate(prevActive, [{ symbol: 'KERNELUSDT', locked: true }], { KERNELUSDT: { hasSetup: true, hasArmed: false } }, 2000);
    expect(active.KERNELUSDT).toEqual({ since: 1000, lastSeenAt: 2000 });
  });

  it('затваря стрийк щом членът най-после достигне ARMED (hasArmed става true)', () => {
    const prevActive = { KERNELUSDT: { since: 1000, lastSeenAt: 1500 } };
    const { active, closed } = buildDiscoverySetupStagnationUpdate(prevActive, [{ symbol: 'KERNELUSDT', locked: true }], { KERNELUSDT: { hasSetup: true, hasArmed: true } }, 2000);
    expect(active.KERNELUSDT).toBeUndefined();
    expect(closed).toEqual([{ symbol: 'KERNELUSDT', since: 1000, endAt: 2000, durationMin: (2000 - 1000) / 60000 }]);
  });

  it('затваря стрийк щом членът вече не е заключен (SETUP се е изчистил/напуснал pool-а)', () => {
    const prevActive = { KERNELUSDT: { since: 1000, lastSeenAt: 1500 } };
    const { active, closed } = buildDiscoverySetupStagnationUpdate(prevActive, [], {}, 2000);
    expect(active.KERNELUSDT).toBeUndefined();
    expect(closed).toHaveLength(1);
    expect(closed[0].symbol).toBe('KERNELUSDT');
  });

  it('независими стрийкове за различни символи едновременно', () => {
    const { active } = buildDiscoverySetupStagnationUpdate(null, [
      { symbol: 'KERNELUSDT', locked: true },
      { symbol: 'ALABUSDT', locked: true },
    ], { KERNELUSDT: { hasSetup: true, hasArmed: false }, ALABUSDT: { hasSetup: true, hasArmed: false } }, 1000);
    expect(Object.keys(active).sort()).toEqual(['ALABUSDT', 'KERNELUSDT']);
  });
});

describe('updateDiscoverySetupStagnationDiagnostic - KV wiring (активен ключ + per-символ архив, собствен namespace от ZERO-SCORE)', () => {
  function fakeKv() {
    const store = new Map();
    return {
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
      _store: store,
    };
  }

  it('персистира active обекта в ЕДИН консолидиран ключ, отделен от discoveryzeroscorelockactive', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoverySetupStagnationDiagnostic(env, [{ symbol: 'KERNELUSDT', locked: true }], { KERNELUSDT: { hasSetup: true, hasArmed: false } }, 1000);
    const active = JSON.parse(await kv.get('discoverysetupstagnationactive'));
    expect(active.KERNELUSDT.since).toBe(1000);
    expect(await kv.get('discoveryzeroscorelockactive')).toBeNull();
  });

  it('архивира ЗАТВОРЕН стрийк на отделен per-символ ключ щом членът достигне ARMED', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoverySetupStagnationDiagnostic(env, [{ symbol: 'KERNELUSDT', locked: true }], { KERNELUSDT: { hasSetup: true, hasArmed: false } }, 1000);
    await updateDiscoverySetupStagnationDiagnostic(env, [{ symbol: 'KERNELUSDT', locked: true }], { KERNELUSDT: { hasSetup: true, hasArmed: true } }, 601000); // най-после ARMED - затваря
    const archived = JSON.parse(await kv.get('discoverysetupstagnationarchive:KERNELUSDT:1000'));
    expect(archived.durationMin).toBeCloseTo(10, 5);
    const active = JSON.parse(await kv.get('discoverysetupstagnationactive'));
    expect(active.KERNELUSDT).toBeUndefined();
  });
});

// ЕТАП II, независим преглед на собственика (31.12.2026), т.4 - "Заключените
// DISCOVERY слотове се ревалидират реално, отделно от MR пула." Доказва с
// поведенчески тест (не само код-четене) двете твърдения: (1) updateDiscoveryPool
// пресмята lockedSymbols НАНОВО от живия sigstate: на ВСЕКИ извикване (НЕ
// кеширано между тиковете) - огледално на runMrPoolAnalysis/mrsigstate:
// (виж worker-mr-integration.test.js, "ЕТАП II, т.3, клауза (б)"); (2)
// loadSymbolState(env, symbol) БЕЗ трети аргумент чете 'sigstate:' - напълно
// ОТДЕЛЕН KV namespace от MR пула ('mrsigstate:'), затова DISCOVERY
// заключването е неутрално спрямо MR пула.
describe('ЕТАП II, т.4 - updateDiscoveryPool ревалидира lockedSymbols НАНОВО от живия sigstate: на всеки тик, отделно от MR пула', () => {
  it('член със слаб score, но жив sigstate.setup, остава заключен и защитен от weak-score eviction; веднага щом sigstate се изчисти, следващият тик го изгонва - без допълнителен "due" цикъл', async () => {
    const enteredAt = 1000;
    const kv = makeKv({
      discoverypool: JSON.stringify([
        { symbol: 'LOCKEDUSDT', enteredAt, weakTicks: DISCOVERY_WEAK_TICK_LIMIT - 1, locked: false, lastScore: 0 },
      ]),
      'sigstate:LOCKEDUSDT': JSON.stringify({ setup: { at: enteredAt, direction: 'long' } }),
    });
    const env = { ALERT_STATE: kv };
    // слаб score (0 < DISCOVERY_WEAK_SCORE_THRESHOLD) тоя тик - без заключване,
    // weakTicks щеше да стигне лимита и членът да бъде изгонен.
    const weakScore = { LOCKEDUSDT: { score: 0, direction: 'long', confidence: null, price: 1 } };
    await updateDiscoveryPool(env, weakScore, enteredAt + 1);
    let pool = JSON.parse(kv.m.get('discoverypool'));
    expect(pool.find(m => m.symbol === 'LOCKEDUSDT')).toBeDefined(); // жив setup -> заключен, защитен, weakTicks НЕ се брои
    expect(pool.find(m => m.symbol === 'LOCKEDUSDT').locked).toBe(true);

    // sigstate се изчиства (setup вече не е жив) - СЪЩИЯТ член, СЪЩИЯТ слаб score.
    await kv.put('sigstate:LOCKEDUSDT', JSON.stringify({}));
    await updateDiscoveryPool(env, weakScore, enteredAt + 2);
    pool = JSON.parse(kv.m.get('discoverypool'));
    expect(pool.find(m => m.symbol === 'LOCKEDUSDT')).toBeUndefined(); // веднага изгонен - weakTicks вече >= лимита от ПРЕДИШНИЯ (незаключен) тик
  });

  it('DISCOVERY заключването чете sigstate: - напълно отделен KV namespace от MR пула (mrsigstate:) - живо MR заключване НЕ заключва DISCOVERY слота на СЪЩИЯ символ', async () => {
    const enteredAt = 1000;
    const kv = makeKv({
      discoverypool: JSON.stringify([
        { symbol: 'SHAREDUSDT', enteredAt, weakTicks: 0, locked: false, lastScore: 0 },
      ]),
      // MR пула има жив setup за СЪЩИЯ символ, но в mrsigstate: - DISCOVERY не го чете.
      'mrsigstate:SHAREDUSDT': JSON.stringify({ setup: { at: enteredAt, direction: 'long' } }),
    });
    const env = { ALERT_STATE: kv };
    const weakScore = { SHAREDUSDT: { score: 0, direction: 'long', confidence: null, price: 1 } };
    // weakTicks вече на лимита-1, този тик пак слаб -> ако DISCOVERY грешно четеше MR заключването, членът щеше да остане.
    await kv.put('discoverypool', JSON.stringify([
      { symbol: 'SHAREDUSDT', enteredAt, weakTicks: DISCOVERY_WEAK_TICK_LIMIT - 1, locked: false, lastScore: 0 },
    ]));
    await updateDiscoveryPool(env, weakScore, enteredAt + 1);
    const pool = JSON.parse(kv.m.get('discoverypool'));
    expect(pool.find(m => m.symbol === 'SHAREDUSDT')).toBeUndefined(); // изгонен - MR заключването в mrsigstate: не пази DISCOVERY слота
  });

  // ПОПРАВКА (31.12.2026, независим преглед на собственика, т.4 ВТОРИ КРЪГ -
  // "автоматично освобождаване при изтекъл TTL... дори SETUP/ARMED още да
  // присъства в sigstate") - checkMarketSignals (self-clearing на armed по
  // ARMED_EXPIRY_HOURS) и updateDiscoveryPool тук се викат в ЕДИН И СЪЩ
  // Promise.all в scheduled(), без гарантиран ред - sigstate.armed може все
  // още да стои необновен в KV дори след да е надхвърлил ARMED_EXPIRY_HOURS.
  it('armed, вече надхвърлил ARMED_EXPIRY_HOURS, но все още физически присъстващ в sigstate (симулира race с checkMarketSignals) - НЕ заключва', async () => {
    const enteredAt = 1000;
    const expiredArmedAt = enteredAt - (ARMED_EXPIRY_HOURS * 3600000 + 1); // точно 1мс отвъд прага
    const kv = makeKv({
      discoverypool: JSON.stringify([
        { symbol: 'STALEARMEDUSDT', enteredAt, weakTicks: DISCOVERY_WEAK_TICK_LIMIT - 1, locked: false, lastScore: 0 },
      ]),
      // sigstate.armed физически още тук (checkMarketSignals не го е нулирал тоя тик) - но вече изтекъл по възраст.
      'sigstate:STALEARMEDUSDT': JSON.stringify({ armed: { at: expiredArmedAt, direction: 'long' } }),
    });
    const env = { ALERT_STATE: kv };
    const weakScore = { STALEARMEDUSDT: { score: 0, direction: 'long', confidence: null, price: 1 } };
    await updateDiscoveryPool(env, weakScore, enteredAt);
    const pool = JSON.parse(kv.m.get('discoverypool'));
    expect(pool.find(m => m.symbol === 'STALEARMEDUSDT')).toBeUndefined(); // изгонен - изтеклият armed не заключва, въпреки че обектът все още е в sigstate
  });

  it('armed все още В РАМКИТЕ на ARMED_EXPIRY_HOURS (не изтекъл) продължава да заключва нормално', async () => {
    const enteredAt = 1000;
    const freshArmedAt = enteredAt - (ARMED_EXPIRY_HOURS * 3600000 - 60000); // 1мин преди прага
    const kv = makeKv({
      discoverypool: JSON.stringify([
        { symbol: 'FRESHARMEDUSDT', enteredAt, weakTicks: DISCOVERY_WEAK_TICK_LIMIT - 1, locked: false, lastScore: 0 },
      ]),
      'sigstate:FRESHARMEDUSDT': JSON.stringify({ armed: { at: freshArmedAt, direction: 'long' } }),
    });
    const env = { ALERT_STATE: kv };
    const weakScore = { FRESHARMEDUSDT: { score: 0, direction: 'long', confidence: null, price: 1 } };
    await updateDiscoveryPool(env, weakScore, enteredAt);
    const pool = JSON.parse(kv.m.get('discoverypool'));
    expect(pool.find(m => m.symbol === 'FRESHARMEDUSDT')).toBeDefined(); // все още жив - заключен, защитен
    expect(pool.find(m => m.symbol === 'FRESHARMEDUSDT').locked).toBe(true);
  });
});
