// MR INTEGRATION (Migration Radar → Signal-scanner, 2026-11-29) - собственикът
// одобри интеграцията (виж docs/17-mr-ss-handoff.md в gabas82/migration-radar
// за пълната спецификация, mr-event-0.1). ПРИНЦИП: MR само насочва вниманието
// (POST /mr-candidate) - SS решава САМО СИ, със СЪЩИЯ ENTRY ENGINE
// (scanSymbolSignals), дали е LONG/SHORT/нищо. Тестовете тук покриват:
// (A) HMAC подпис проверка (verifyMrSignature) - fail-closed, replay защита.
// (B) Event validation + already_in dedup (processMrCandidateEvent).
// (C) mrpool ранкиране/капацитет/adaptive interval/early-exit (чисти функции).
// (D) /mr-candidate endpoint - auth + shape + dedup.
// (E) /mr-episodes endpoint - auth + filtering + БЕЗОПАСНА пагинация (виж
//     worker-diagnostics-pagination.test.js за установения прецедент).
// (F) Изолация на sigstate - MR анализ НИКОГА не пипа sigstate: (само
//     mrsigstate:), за да не разваля DISCOVERY контролната статистика.
import { describe, it, expect, afterEach } from 'vitest';
import {
  verifyMrSignature, isValidMrEvent, mrBinanceUsdmSymbol, findMrAlreadyActive,
  computeMrRank, MR_MATURE_RANK_PENALTY, MR_FLUSH_RANK_BONUS, MR_QUEUED_PRICE_PRIORITY_BONUS, MR_QUEUED_PRICE_PRIORITY_WINDOW_MS, computeMrCheckIntervalMin, shouldMrMemberExit, computeMrPoolUpdate,
  markMrPoolRejectedDuplicates,
  loadMrPool, saveMrPool, buildMrEpisodeFromEvent, processMrCandidateEvent,
  processMrPoolMember, runMrPoolAnalysis, admitMrCandidatesAndAnalyze,
  addMrShadowEntry, runMrShadowTracking, buildMrEpisodeSummary, MR_MISSED_OPPORTUNITY_PCT_THRESHOLD,
  MR_POOL_CAPACITY, MR_POOL_MAX_AGE_MS, MR_EARLY_PHASE_MS, MR_NO_CHASE_ATR_MULT,
  MR_WEAK_STREAK_LIMIT, MR_CHECK_INTERVAL_EARLY_MIN, MR_CHECK_INTERVAL_LATE_MIN,
  MR_LOCKED_WEAK_STREAK_SHADOW_LIMITS, applyLockedWeakStreakShadow, buildLockedWeakStreakShadowSummary,
  buildMatureRunnerShadowSummary,
  MR_POOL_DEDUP_PRICE_TOLERANCE_PCT, planMrPoolDedupCleanup, planMrDuplicateSymbolSuppression,
  planMrPoolRewatchDuplicateCleanup,
  TAG_OUTCOME_FLUSH_SHADOW_LOOKBACK_MS, buildRecentFlushBySymbol, buildRecentFlushShadowSummary, tagOutcomeTypeIndexKey,
  extractMrSetupArmed, buildMrExperimentalSignal, calcPracticalEntryZone, calcDynamicMrRiskReward, sendTelegram, formatPrice, formatPracticalZoneText,
  attemptMrSignalDelivery, buildInitialMrSignalDelivery,
  isSignificantMrCandidateForLiqWatch, registerLiqWatchSymbol,
  MR_EPISODE_SYMBOL_INDEX_MAX, mrEpisodeSymbolIndexKey, appendMrEpisodeSymbolIndex, loadMrEpisodesBySymbol,
  MR_EPISODE_DAY_INDEX_MAX_PER_DAY, MR_EPISODE_DAY_RANGE_READ_MAX,
  mrEpisodeDayBucketKey, mrEpisodeDayBucketKeysInRange, appendMrEpisodeDayIndex, loadMrEpisodesByDayRange,
  saveMrEpisode, loadMrEpisode,
  resolveMrPriceScale, MR_PRICE_SCALE_CANDIDATES, MR_PRICE_SCALE_SANE_PCT_BOUND,
  rankMrShadowF, rankMrShadowFBounded, MR_SHADOW_RANK_VARIANTS, computeMrPoolShadowDiff,
  MR_SHADOW_RANK_KV_KEY, MR_SHADOW_RANK_LOG_MAX, loadMrShadowRank, saveMrShadowRank,
  applyMrShadowRankDiffs, runMrPoolShadowRank,
  MR_STARVE_BONUS_PER_SIGNAL, MR_STARVE_BONUS_MAX, MR_STARVE_BONUS_WINDOW_MS, rankMrShadowG,
  MR_FASTLOOK_RANK_MAX_AGE_MS, MR_FASTLOOK_STALE_MOVE_PCT, MR_FASTLOOK_RSI_EXTREME_LOW,
  MR_FASTLOOK_RSI_EXTREME_HIGH, MR_FASTLOOK_RANK_PENALTY, makeRankMrShadowH,
  summarizeMrShadowRankEntryOutcomes, loadMrFastLookByIds, saveMrFastLook, loadMrFastLook,
  MR_SHADOW_CAPACITY_BONUS, summarizeMrShadowRankMeasurements,
  MR_SHADOW_RANK_ANALYSIS_CHECK_MAX, summarizeMrShadowStarveRealOutcomes, compareMrShadowStarveVariants,
  classifyMrDynamicRiskStatus, buildMrEntrySnapshot, MR_VOLUME_PROFILE_LOOKBACK_DAYS, MR_PRACTICAL_ZONE_SL_EPSILON_REL,
  MR_SIGNAL_MIN_NET_RR,
  mrPoolPendingKey, writeMrPoolPending, drainMrPoolPending, mergeMissingPoolMembers, saveMrPoolSafely,
  planMrPoolOrphanRecovery, runMrPoolOrphanRecoverySweep,
  isDormantMrPoolMember, findSupersedableMrPoolMember,
  runMrFastLook, runMrFastLookBackstopForPool, MR_FASTLOOK_LATE_THRESHOLD_MS,
  attemptEarlyEntryDelivery, revalidateEarlyEntryBeforeRetry, EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS, EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS, EARLY_ENTRY_DELIVERY_EXPIRE_MS,
  SIGSTAT_STAGE,
  QUEUE_TIMELY_ENTRY_WINDOW_MIN, QUEUE_TIMELY_ENTRY_MIN_NET_RR,
  MR_FASTLOOK_MAX_BATCH, MR_FASTLOOK_AGING_THRESHOLD_MS, sortMrFastLookCandidatesWithFairness,
  mrFastLookSinceLastAttempt, mrFastLookIsOverdue,
  MR_REACCEL_ATR_MULT, shouldForceMrPoolRecheck, applyMrPoolReaccel,
  calcMrDirectionConfirmation, classifyMrMovePhase, deriveMrMatureEntry,
  evaluateMrRegimeStructureBreakConfirmed5m, MR_REGIME_5M_STRUCTURE_LOOKBACK,
  buildMrLifecycleTrace, buildDiscoveryLifecycleTrace,
  buildSignalTagLine, STANDARD_LOGIC_VERSION, MR_STANDARD_LOGIC_VERSION,
  compareQueueImpulseCandidates, rankQueueImpulseCandidates, formatQueueImpulseMexcStatus,
  buildQueueImpulseTop5Message, maybeSendQueueImpulseTop5Notification, runQueueImpulseTop5Ranking,
  evaluateQueueImpulseForMember, evaluateQueueImpulseForQueuedMember,
  evaluateTop5CandidateForEpisode, evaluateEarlyEntryShadowForMember, TOP5_SHOWABLE_MISS_REASONS, formatTop5BuildingReason,
  mapPriceSourceToCandleSource,
} from './worker/worker.js';
import worker from './worker/worker.js';
import fs from 'fs';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');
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

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function sampleEvent(overrides = {}) {
  return {
    schema: 'mr-event-0.1', id: 'evt-1', kind: 'anomaly', level: 'anomaly', priority: 2,
    upgrade_of: null, coin: 'thena', base: 'THE',
    symbols: { binance_usdm: 'THEUSDT' },
    signs: ['oi_jump'], score: 5, phase: 'early', price: 0.0324,
    times: { first_sign: 1000, detected: 2000, sent: 3000 },
    ...overrides,
  };
}

describe('(A) verifyMrSignature - HMAC-SHA256, fail-closed, replay защита', () => {
  const SECRET = 'test-mr-secret';
  it('валиден подпис + свеж timestamp -> true', async () => {
    const now = 1795900000000;
    const tsSec = Math.floor(now / 1000);
    const body = '{"schema":"mr-event-0.1","events":[]}';
    const sig = await hmacHex(SECRET, `${tsSec}.${body}`);
    expect(await verifyMrSignature({ MIGRATION_RADAR_SS_SECRET: SECRET }, String(tsSec), body, sig, now)).toBe(true);
  });
  it('липсващ MIGRATION_RADAR_SS_SECRET -> fail-closed false, дори с иначе валиден подпис', async () => {
    const now = 1795900000000;
    const tsSec = Math.floor(now / 1000);
    const body = '{}';
    const sig = await hmacHex(SECRET, `${tsSec}.${body}`);
    expect(await verifyMrSignature({}, String(tsSec), body, sig, now)).toBe(false);
  });
  it('грешен подпис -> false', async () => {
    const now = 1795900000000;
    const tsSec = Math.floor(now / 1000);
    expect(await verifyMrSignature({ MIGRATION_RADAR_SS_SECRET: SECRET }, String(tsSec), '{}', 'deadbeef', now)).toBe(false);
  });
  it('променено тяло СЛЕД подписването -> false (подписът вече не съвпада)', async () => {
    const now = 1795900000000;
    const tsSec = Math.floor(now / 1000);
    const sig = await hmacHex(SECRET, `${tsSec}.{"a":1}`);
    expect(await verifyMrSignature({ MIGRATION_RADAR_SS_SECRET: SECRET }, String(tsSec), '{"a":2}', sig, now)).toBe(false);
  });
  it('timestamp по-стар от 10 мин (replay) -> false, дори с валиден подпис за ТОЗИ timestamp', async () => {
    const now = 1795900000000;
    const oldTsSec = Math.floor(now / 1000) - 700; // >600s
    const body = '{}';
    const sig = await hmacHex(SECRET, `${oldTsSec}.${body}`);
    expect(await verifyMrSignature({ MIGRATION_RADAR_SS_SECRET: SECRET }, String(oldTsSec), body, sig, now)).toBe(false);
  });
  it('timestamp от бъдещето (>10 мин напред) -> false', async () => {
    const now = 1795900000000;
    const futureTsSec = Math.floor(now / 1000) + 700;
    const body = '{}';
    const sig = await hmacHex(SECRET, `${futureTsSec}.${body}`);
    expect(await verifyMrSignature({ MIGRATION_RADAR_SS_SECRET: SECRET }, String(futureTsSec), body, sig, now)).toBe(false);
  });
  it('нечислов/липсващ timestamp header -> false', async () => {
    expect(await verifyMrSignature({ MIGRATION_RADAR_SS_SECRET: SECRET }, 'not-a-number', '{}', 'ab', 1795900000000)).toBe(false);
    expect(await verifyMrSignature({ MIGRATION_RADAR_SS_SECRET: SECRET }, '', '{}', 'ab', 1795900000000)).toBe(false);
  });
});

describe('(B) isValidMrEvent / mrBinanceUsdmSymbol', () => {
  it('валиден event -> true', () => { expect(isValidMrEvent(sampleEvent())).toBe(true); });
  it('липсва id/symbols/priority -> false', () => {
    expect(isValidMrEvent({ ...sampleEvent(), id: undefined })).toBe(false);
    expect(isValidMrEvent({ ...sampleEvent(), symbols: undefined })).toBe(false);
    expect(isValidMrEvent({ ...sampleEvent(), priority: undefined })).toBe(false);
    expect(isValidMrEvent(null)).toBe(false);
  });
  it('mrBinanceUsdmSymbol - валиден USDT символ -> връща го; липсващ/невалиден -> null', () => {
    expect(mrBinanceUsdmSymbol(sampleEvent())).toBe('THEUSDT');
    expect(mrBinanceUsdmSymbol(sampleEvent({ symbols: {} }))).toBe(null);
    expect(mrBinanceUsdmSymbol(sampleEvent({ symbols: { binance_usdm: 'invalid!!' } }))).toBe(null);
  });
});

describe('(B) findMrAlreadyActive - дедуп спрямо CORE/DISCOVERY (спецификация т.4)', () => {
  it('символ от CORE WATCHLIST -> "core"', async () => {
    expect(await findMrAlreadyActive({ ALERT_STATE: makeKv() }, 'BTCUSDT')).toBe('core');
  });
  it('символ в discoverypool -> "discovery"', async () => {
    const kv = makeKv({ discoverypool: JSON.stringify([{ symbol: 'THEUSDT' }]) });
    expect(await findMrAlreadyActive({ ALERT_STATE: kv }, 'THEUSDT')).toBe('discovery');
  });
  it('нов, никъде незасечен символ -> null', async () => {
    const kv = makeKv({ discoverypool: JSON.stringify([{ symbol: 'OTHERUSDT' }]) });
    expect(await findMrAlreadyActive({ ALERT_STATE: kv }, 'THEUSDT')).toBe(null);
  });
  it('MR POOL DEDUP GAP ФИКС (2026-12-04, реален случай - LYNUSDT зае 2 активни слота, HYPERUSDT натрупа 3 излишни queued дубликата) - символ вече в mrpool, ОЩЕ без ENTRY -> "mrpool"', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'x', symbol: 'LYNUSDT', everHadEntry: false }]) });
    expect(await findMrAlreadyActive({ ALERT_STATE: kv }, 'LYNUSDT')).toBe('mrpool');
  });
  it('символ в mrpool, но КАТО queued (active:false) - все пак "mrpool" (дедупът не зависи от active флага, само от everHadEntry)', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'x', symbol: 'HYPERUSDT', active: false, everHadEntry: false }]) });
    expect(await findMrAlreadyActive({ ALERT_STATE: kv }, 'HYPERUSDT')).toBe('mrpool');
  });
  it('ПОПРАВКА 18.12.2026 (LUMIAUSDT/INITUSDT реален случай - 3/2 излишни активни слота) - символ в mrpool, ВЕЧЕ everHadEntry:true (узрял) -> ПАК "mrpool" (един символ = максимум един слот, без изключение)', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'x', symbol: 'HYPERUSDT', everHadEntry: true }]) });
    expect(await findMrAlreadyActive({ ALERT_STATE: kv }, 'HYPERUSDT')).toBe('mrpool');
  });
  it('CORE/DISCOVERY проверките продължават да имат приоритет пред mrpool проверката', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'x', symbol: 'THEUSDT', everHadEntry: false }]), discoverypool: JSON.stringify([{ symbol: 'THEUSDT' }]) });
    expect(await findMrAlreadyActive({ ALERT_STATE: kv }, 'THEUSDT')).toBe('discovery');
  });
});

describe('(C) computeMrRank - приоритет доминира, score+свежест като tie-break', () => {
  it('по-нисък priority (по-силен MR сигнал) винаги печели по-добър (по-нисък) rank', () => {
    const now = 1795900000000;
    const strong = { priority: 1, enteredAt: now, lastScore: 0 };
    const weak = { priority: 4, enteredAt: now, lastScore: 10 }; // дори с много по-висок SS score
    expect(computeMrRank(strong, now)).toBeLessThan(computeMrRank(weak, now));
  });
  it('в рамките на СЪЩИЯ priority, по-висок SS score подобрява (намалява) rank-а', () => {
    const now = 1795900000000;
    const a = { priority: 2, enteredAt: now, lastScore: 5 };
    const b = { priority: 2, enteredAt: now, lastScore: 0 };
    expect(computeMrRank(a, now)).toBeLessThan(computeMrRank(b, now));
  });

  describe('ANALYTICAL RUNNER - MR_MATURE_RANK_PENALTY (2026-12-04, т.1 от директивата - "освобождаването на капацитет решава достъпа до анализ") - живи данни потвърдиха 7/8 активни слота държани от узрели членове, 65 в опашка, 46.3ч най-старо чакане', () => {
    it('узрял (everHadEntry) unlocked член винаги получава по-лош (по-висок) rank от НЕузрял, независимо от priority/score предимство', () => {
      const now = 1795900000000;
      const matureButStrong = { priority: 1, enteredAt: now - 36 * 3600000, lastScore: 10, everHadEntry: true }; // силен priority+score+свежест предимство
      const freshCandidate = { priority: 4, enteredAt: now, lastScore: 0 }; // най-слабия priority, никакъв score
      expect(computeMrRank(matureButStrong, now)).toBeGreaterThan(computeMrRank(freshCandidate, now));
    });
    it('MR_MATURE_RANK_PENALTY е достатъчно голям да доминира priority*1000 диапазона (защита срещу бъдещо tuning, което случайно го намалява под значимост)', () => {
      expect(MR_MATURE_RANK_PENALTY).toBeGreaterThan(10 * 1000); // priority реалистично 1-4, 10x margin
    });
    it('comparative - computeMrPoolUpdate: ТОЧНО живият механизъм (ADAUSDT/HYPERUSDT-стил) - узрял член със слаб, но НЕнулев lastScore от стар анализ побеждава ЗАСТИНАЛ (>12ч, score 0, никога анализиран) queued кандидат СЪС СЪЩИЯ priority - penalty-то обръща изхода', () => {
      // РЕАЛНИ стойности от /mr-pool на 2026-12-04: ADAUSDT priority 4, lastScore 2,
      // 9.2ч стар (некапнат ageMin=552) -> rank=4542; GUAUSDT (queued) priority 4,
      // lastScore null/0, 18-42ч стар (капнат ageMin=720, НИКОГА анализиран, защото е
      // queued -> processMrPoolMember никога не тръгва за него) -> rank=4720. И двата
      // отдавна отвъд 12ч капа - "застинали" спрямо чист ageMin tie-break, разликата
      // идва ИЗЦЯЛО от scoreBonus-а, който queued кандидатът структурно НЕ МОЖЕ да
      // натрупа (само active членове се анализират). Без penalty: 4542 < 4720 -
      // узрелият печели ЗАВИНАГИ. С penalty: 104542 > 4720 - queued-ът влиза.
      const now = 1795900000000;
      const mature = {
        id: 'ADAUSDT', symbol: 'ADAUSDT', priority: 4, kind: 'anomaly', enteredAt: now - 20 * 3600000,
        active: true, lastScore: 2, weakStreak: 0, everHadEntry: true, everHadSetup: true,
        setupInvalidatedCount: 0, firstAnalysisPrice: 1, firstAnalysisAtr1h: 0.01,
      };
      const stuckQueued = {
        id: 'GUAUSDT', symbol: 'GUAUSDT', priority: 4, kind: 'early', enteredAt: now - 42 * 3600000,
        active: false, lastScore: null, weakStreak: 0, everHadEntry: false, everHadSetup: false,
        setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      };
      // капацитет 1, запълнен от mature -> stuckQueued се конкурира точно за този 1 слот
      const { newPool } = computeMrPoolUpdate({ currentPool: [mature, stuckQueued], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      expect(newPool.find(m => m.symbol === 'ADAUSDT').active).toBe(false); // penalty-то го измества
      expect(newPool.find(m => m.symbol === 'GUAUSDT').active).toBe(true); // 65-член-застиналата опашка вече получава шанс
    });
    it('comparative - когато НЯМА неузрели кандидати в конкуренция, узрелите unlocked членове пак получават слот (без изкуствено изхвърляне, само преразпределение)', () => {
      const now = 1795900000000;
      const mkMature = (symbol) => ({
        id: symbol, symbol, priority: 3, kind: 'anomaly', enteredAt: now - 36 * 3600000,
        active: true, lastScore: 2, weakStreak: 0, everHadEntry: true, everHadSetup: true,
        setupInvalidatedCount: 0, firstAnalysisPrice: 1, firstAnalysisAtr1h: 0.01,
      });
      const currentPool = ['AUSDT', 'BUSDT'].map(mkMature);
      const { newPool } = computeMrPoolUpdate({ currentPool, newCandidates: [], lockedSymbols: new Set(), now, capacity: 8 });
      expect(newPool.filter(m => m.active).map(m => m.symbol).sort()).toEqual(['AUSDT', 'BUSDT']);
    });
  });

  describe('FLUSH RANK BONUS (2026-12-04, т.2а от директивата - "използвай наличната историческа извадка за ОПТИМИЗИРАНЕ на MR приоритизацията", отвъд само recentFlushShadow наблюдението от PR #235)', () => {
    it('MR_FLUSH_RANK_BONUS е МНОГО под priority*1000 диапазона (флъш не може да изпревари по-силен priority)', () => {
      expect(MR_FLUSH_RANK_BONUS).toBeLessThan(1000);
    });
    it('в рамките на СЪЩИЯ priority и еднаква възраст/score, member с recentFlushShadow получава по-добър (по-нисък) rank', () => {
      const now = 1795900000000;
      const withFlush = { priority: 4, enteredAt: now, lastScore: 0, recentFlushShadow: { at: now - 1000 } };
      const withoutFlush = { priority: 4, enteredAt: now, lastScore: 0 };
      expect(computeMrRank(withFlush, now)).toBeLessThan(computeMrRank(withoutFlush, now));
    });
    it('comparative - computeMrPoolUpdate: при капацитет 1 и равен priority/score/възраст, флъш кандидатът печели слота (БЕЗ bonus би било неопределено/произволно по тай-брейк)', () => {
      const now = 1795900000000;
      const flushCandidate = {
        id: 'FLUSHUSDT', symbol: 'FLUSHUSDT', priority: 4, kind: 'early', enteredAt: now - 20 * 3600000,
        active: false, lastScore: 0, weakStreak: 0, everHadEntry: false, everHadSetup: false,
        setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
        recentFlushShadow: { at: now - 3600000 },
      };
      const quietCandidate = {
        id: 'QUIETUSDT', symbol: 'QUIETUSDT', priority: 4, kind: 'early', enteredAt: now - 20 * 3600000,
        active: true, lastScore: 0, weakStreak: 0, everHadEntry: false, everHadSetup: false,
        setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      };
      const { newPool } = computeMrPoolUpdate({ currentPool: [quietCandidate, flushCandidate], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      expect(newPool.find(m => m.symbol === 'FLUSHUSDT').active).toBe(true);
      expect(newPool.find(m => m.symbol === 'QUIETUSDT').active).toBe(false);
    });
    it('флъш bonus НЕ надвишава по-силен (по-нисък номер) priority - priority остава доминиращ', () => {
      const now = 1795900000000;
      const strongerPriorityNoFlush = { priority: 1, enteredAt: now, lastScore: 0 };
      const weakerPriorityWithFlush = { priority: 2, enteredAt: now, lastScore: 0, recentFlushShadow: { at: now - 1000 } };
      expect(computeMrRank(strongerPriorityNoFlush, now)).toBeLessThan(computeMrRank(weakerPriorityWithFlush, now));
    });
    it('узрял (everHadEntry) член с флъш си остава зад MR_MATURE_RANK_PENALTY - флъш bonus не компенсира maturePenalty', () => {
      const now = 1795900000000;
      const matureWithFlush = { priority: 4, enteredAt: now, lastScore: 0, everHadEntry: true, recentFlushShadow: { at: now - 1000 } };
      const freshNoFlush = { priority: 4, enteredAt: now, lastScore: 0 };
      expect(computeMrRank(matureWithFlush, now)).toBeGreaterThan(computeMrRank(freshNoFlush, now));
    });
  });
});

describe('(C) computeMrCheckIntervalMin - адаптивен график (спецификация т.2.6)', () => {
  it("kind==='early' -> ВИНАГИ 15 мин, независимо от възрастта", () => {
    const now = 1795900000000;
    expect(computeMrCheckIntervalMin({ kind: 'early', enteredAt: now }, now)).toBe(MR_CHECK_INTERVAL_LATE_MIN);
    expect(computeMrCheckIntervalMin({ kind: 'early', enteredAt: now - 10 * 3600000 }, now)).toBe(MR_CHECK_INTERVAL_LATE_MIN);
  });
  it('другите kind - 5 мин първите 2ч, после 15 мин', () => {
    const now = 1795900000000;
    expect(computeMrCheckIntervalMin({ kind: 'anomaly', enteredAt: now }, now)).toBe(MR_CHECK_INTERVAL_EARLY_MIN);
    expect(computeMrCheckIntervalMin({ kind: 'anomaly', enteredAt: now - (MR_EARLY_PHASE_MS - 1) }, now)).toBe(MR_CHECK_INTERVAL_EARLY_MIN);
    expect(computeMrCheckIntervalMin({ kind: 'anomaly', enteredAt: now - (MR_EARLY_PHASE_MS + 1) }, now)).toBe(MR_CHECK_INTERVAL_LATE_MIN);
  });
});

describe('(C) shouldMrMemberExit - трите exit причини + 48ч абсолютен таван', () => {
  const now = 1795900000000;
  it('48ч таван -> "max_age", дори за locked (активен SETUP/ARMED) член', () => {
    const member = { enteredAt: now - MR_POOL_MAX_AGE_MS - 1 };
    expect(shouldMrMemberExit(member, now, true)).toBe('max_age');
    expect(shouldMrMemberExit(member, now, false)).toBe('max_age');
  });
  it('locked (SETUP/ARMED активен) член под 48ч -> никога не излиза за другите причини', () => {
    const member = { enteredAt: now - 1000, everHadSetup: false, weakStreak: 99, setupInvalidatedCount: 99 };
    expect(shouldMrMemberExit(member, now, true)).toBe(null);
  });
  it('"не гоним" - цена отишла >=2xATR(1ч) БЕЗ НИКОГА SETUP -> "no_chase"', () => {
    const member = {
      enteredAt: now - 1000, everHadSetup: false,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastPrice: 100 + MR_NO_CHASE_ATR_MULT * 1,
    };
    expect(shouldMrMemberExit(member, now, false)).toBe('no_chase');
  });
  it('цена отишла далеч, НО вече е имало SETUP поне веднъж -> "не гоним" не важи', () => {
    const member = {
      enteredAt: now - 1000, everHadSetup: true,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastPrice: 110,
    };
    expect(shouldMrMemberExit(member, now, false)).toBe(null);
  });
  it('обезсилване - SETUP invalidate-нат >=2 пъти без НИКОГА entry -> "invalidated"', () => {
    const member = { enteredAt: now - 1000, everHadSetup: true, everHadEntry: false, setupInvalidatedCount: 2 };
    expect(shouldMrMemberExit(member, now, false)).toBe('invalidated');
  });
  it('поредица слаби оценки -> "weak_streak"', () => {
    const member = { enteredAt: now - 1000, everHadSetup: true, weakStreak: MR_WEAK_STREAK_LIMIT };
    expect(shouldMrMemberExit(member, now, false)).toBe('weak_streak');
  });
  it('нищо от горното -> null (продължава да се следи)', () => {
    const member = { enteredAt: now - 1000, everHadSetup: true, weakStreak: 0, setupInvalidatedCount: 0 };
    expect(shouldMrMemberExit(member, now, false)).toBe(null);
  });
});

describe('(C) computeMrPoolUpdate - капацитет/active флаг/locked защита (огледално на DISCOVERY_POOL, различна механика)', () => {
  const now = 1795900000000;

  // КАПАЦИТЕТ 8->15 (2026-12-06, собственикът - "53 от 68 никога неанализирани
  // кандидата") - потвърдено технически преди увеличението (реални Cloudflare
  // Analytics: 255/1000 subrequests, cpuTimeP50<1с, 0 грешки за 2.5ч/28 тика).
  // 15->20 (12.12.2026, "приоритетен анализ на новите... без старите да
  // блокират") - живите /mr-shadow-rank?measure=1 данни показаха CAP20
  // (капацитет +5) с реален ефект (5 спечелени слота, 4 реално анализирани),
  // срещу G (по-умно подреждане) с 0 реален ефект - капацитетът е доказаният
  // лост, виж коментара над MR_POOL_CAPACITY в worker.js.
  it('MR_POOL_CAPACITY е вече 20 (не 15)', () => {
    expect(MR_POOL_CAPACITY).toBe(20);
  });

  it(`над капацитет (${MR_POOL_CAPACITY}) - само първите ${MR_POOL_CAPACITY} по rank стават active:true, останалите active:false (queued), НИКОЙ не се изхвърля`, () => {
    const currentPool = Array.from({ length: MR_POOL_CAPACITY + 3 }, (_, i) => ({
      id: `m${i}`, symbol: `COIN${i}USDT`, priority: 2, enteredAt: now, lastScore: MR_POOL_CAPACITY + 3 - i, // по-ранните = по-силен score
    }));
    const { newPool, exited } = computeMrPoolUpdate({ currentPool, newCandidates: [], lockedSymbols: new Set(), now });
    expect(newPool.length).toBe(MR_POOL_CAPACITY + 3); // нищо не изчезва
    expect(exited.length).toBe(0);
    const activeCount = newPool.filter(m => m.active).length;
    expect(activeCount).toBe(MR_POOL_CAPACITY);
    // най-силните (най-нисък индекс, най-висок lastScore) трябва да са active
    for (let i = 0; i < MR_POOL_CAPACITY; i++) expect(newPool.find(m => m.id === `m${i}`).active).toBe(true);
    for (let i = MR_POOL_CAPACITY; i < MR_POOL_CAPACITY + 3; i++) expect(newPool.find(m => m.id === `m${i}`).active).toBe(false);
  });
  it('locked член винаги active:true, дори с лош rank - но все пак заема един от капацитетните слотове (огледално на DISCOVERY_POOL: openSlots = capacity - locked.length)', () => {
    const currentPool = [
      { id: 'locked1', symbol: 'LOCKEDUSDT', priority: 4, enteredAt: now, lastScore: 0 }, // лош rank
      ...Array.from({ length: MR_POOL_CAPACITY }, (_, i) => ({ id: `m${i}`, symbol: `COIN${i}USDT`, priority: 1, enteredAt: now, lastScore: 10 })),
    ];
    const { newPool } = computeMrPoolUpdate({ currentPool, newCandidates: [], lockedSymbols: new Set(['LOCKEDUSDT']), now });
    expect(newPool.find(m => m.id === 'locked1').active).toBe(true);
    // 1 locked + (MR_POOL_CAPACITY - 1) най-силни незаключени = точно MR_POOL_CAPACITY активни общо
    expect(newPool.filter(m => m.active).length).toBe(MR_POOL_CAPACITY);
    expect(newPool.filter(m => m.active && m.id !== 'locked1').length).toBe(MR_POOL_CAPACITY - 1);
  });
  it('нови кандидати влизат в ranking-а наравно със survivors', () => {
    const currentPool = [{ id: 'old1', symbol: 'OLDUSDT', priority: 3, enteredAt: now, lastScore: 0 }];
    const newCandidates = [{ id: 'new1', symbol: 'NEWUSDT', priority: 1, enteredAt: now, lastScore: 0 }];
    const { newPool } = computeMrPoolUpdate({ currentPool, newCandidates, lockedSymbols: new Set(), now });
    expect(newPool.length).toBe(2);
    expect(newPool.find(m => m.id === 'new1').active).toBe(true); // по-силен priority
  });
  it('explicit exit причина премахва члена от пула и се вижда в exited[]', () => {
    const currentPool = [{ id: 'dead1', symbol: 'DEADUSDT', priority: 2, enteredAt: now - MR_POOL_MAX_AGE_MS - 1, lastScore: 5 }];
    const { newPool, exited } = computeMrPoolUpdate({ currentPool, newCandidates: [], lockedSymbols: new Set(), now });
    expect(newPool.length).toBe(0);
    expect(exited).toHaveLength(1);
    expect(exited[0].exitReason).toBe('max_age');
  });

  // СИМВОЛНО ДУБЛИРАНЕ BACKSTOP (18.12.2026, реален случай - LUMIAUSDT 3
  // активни слота, INITUSDT 2, при фиксиран capacity=20) - findMrAlreadyActive
  // пази "един символ = един слот" НА ВХОД, но WAL race прозорецът (виж
  // writeMrPoolPending/drainMrPoolPending) позволява ВТОРИ независим
  // newCandidate за СЪЩИЯ символ да пристигне тук. computeMrPoolUpdate е
  // единствената обща точка и за двата извиквача (admitMrCandidatesAndAnalyze,
  // runMrPoolAnalysis), затова тук е последната линия на защита.
  describe('СИМВОЛНО ДУБЛИРАНЕ BACKSTOP (18.12.2026)', () => {
    it('newCandidate със символ, вече зает от survivor - отхвърля се в rejectedDuplicates, НЕ влиза в newPool', () => {
      const currentPool = [{ id: 'survivor1', symbol: 'DUPUSDT', priority: 2, enteredAt: now, lastScore: 0, everHadEntry: true }];
      const newCandidates = [{ id: 'new1', symbol: 'DUPUSDT', priority: 1, enteredAt: now, lastScore: 0 }];
      const { newPool, rejectedDuplicates } = computeMrPoolUpdate({ currentPool, newCandidates, lockedSymbols: new Set(), now });
      expect(newPool.map(m => m.id)).toEqual(['survivor1']);
      expect(rejectedDuplicates.map(c => c.id)).toEqual(['new1']);
    });
    it('survivor печели дори при по-силен priority на новия кандидат (запазен прогрес/история, не просто priority competition)', () => {
      const currentPool = [{ id: 'survivor1', symbol: 'DUPUSDT', priority: 3, enteredAt: now, lastScore: 0, everHadSetup: true }];
      const newCandidates = [{ id: 'new1', symbol: 'DUPUSDT', priority: 1, enteredAt: now, lastScore: 0 }];
      const { newPool, rejectedDuplicates } = computeMrPoolUpdate({ currentPool, newCandidates, lockedSymbols: new Set(), now });
      expect(newPool.find(m => m.symbol === 'DUPUSDT').id).toBe('survivor1');
      expect(rejectedDuplicates.map(c => c.id)).toEqual(['new1']);
    });
    it('два newCandidates за еднакъв, ВСЕ ОЩЕ отсъстващ символ - печели по-силният priority (по-ниско число), другият в rejectedDuplicates', () => {
      const newCandidates = [
        { id: 'weak', symbol: 'RACEUSDT', priority: 3, enteredAt: now, lastScore: 0 },
        { id: 'strong', symbol: 'RACEUSDT', priority: 1, enteredAt: now, lastScore: 0 },
      ];
      const { newPool, rejectedDuplicates } = computeMrPoolUpdate({ currentPool: [], newCandidates, lockedSymbols: new Set(), now });
      expect(newPool.map(m => m.id)).toEqual(['strong']);
      expect(rejectedDuplicates.map(c => c.id)).toEqual(['weak']);
    });
    it('еднакъв priority при състезание между newCandidates - печели по-ранният enteredAt', () => {
      const newCandidates = [
        { id: 'later', symbol: 'RACEUSDT', priority: 2, enteredAt: now + 1000, lastScore: 0 },
        { id: 'earlier', symbol: 'RACEUSDT', priority: 2, enteredAt: now, lastScore: 0 },
      ];
      const { newPool, rejectedDuplicates } = computeMrPoolUpdate({ currentPool: [], newCandidates, lockedSymbols: new Set(), now });
      expect(newPool.map(m => m.id)).toEqual(['earlier']);
      expect(rejectedDuplicates.map(c => c.id)).toEqual(['later']);
    });
    it('различни символи - никакво отхвърляне, и двата влизат', () => {
      const newCandidates = [
        { id: 'a', symbol: 'AUSDT', priority: 2, enteredAt: now, lastScore: 0 },
        { id: 'b', symbol: 'BUSDT', priority: 2, enteredAt: now, lastScore: 0 },
      ];
      const { newPool, rejectedDuplicates } = computeMrPoolUpdate({ currentPool: [], newCandidates, lockedSymbols: new Set(), now });
      expect(newPool.map(m => m.id).sort()).toEqual(['a', 'b']);
      expect(rejectedDuplicates).toHaveLength(0);
    });
  });

  describe('markMrPoolRejectedDuplicates (18.12.2026) - огледално на already_in_mrpool клона в processMrCandidateEvent', () => {
    it('queued episode - маркира already_in=mrpool, status=skipped_already_active', async () => {
      const kv = makeKv({ 'mrepisode:rej1': JSON.stringify({ id: 'rej1', symbol: 'DUPUSDT', status: 'queued', already_in: null }) });
      await markMrPoolRejectedDuplicates({ ALERT_STATE: kv }, [{ id: 'rej1', symbol: 'DUPUSDT' }], now);
      const episode = JSON.parse(kv.m.get('mrepisode:rej1'));
      expect(episode.already_in).toBe('mrpool');
      expect(episode.status).toBe('skipped_already_active');
    });
    it('episode вече mature - НЕ презаписва статуса (status монотонност, огледално на другите exit клонове)', async () => {
      const kv = makeKv({ 'mrepisode:rej2': JSON.stringify({ id: 'rej2', symbol: 'DUPUSDT', status: 'mature' }) });
      await markMrPoolRejectedDuplicates({ ALERT_STATE: kv }, [{ id: 'rej2', symbol: 'DUPUSDT' }], now);
      const episode = JSON.parse(kv.m.get('mrepisode:rej2'));
      expect(episode.status).toBe('mature');
    });
    it('липсващ episode - не хвърля грешка', async () => {
      const kv = makeKv();
      await expect(markMrPoolRejectedDuplicates({ ALERT_STATE: kv }, [{ id: 'missing', symbol: 'DUPUSDT' }], now)).resolves.toBeUndefined();
    });

    // ПОВТОРНО УСКОРЕНИЕ И ЗА BACKSTOP-А (18.12.2026, собственикът - "нов
    // самостоятелен импулс трябва да задейства преоценка в съществуващия
    // слот") - отхвърленият дубликат (WAL race, вижда computeMrPoolUpdate)
    // пак трябва да форсира преоценка на оцелелия pool член, огледално на
    // already_in_mrpool клона.
    it('отхвърлен дубликат с достатъчно движение - форсира nextCheckAt=now на оцелелия активен pool член', async () => {
      const survivor = {
        id: 'surv1', symbol: 'DUPUSDT', priority: 2, enteredAt: now - 1000, active: true,
        lastPrice: 1.0, firstAnalysisAtr1h: 0.02, nextCheckAt: now + 10 * 60000,
      };
      const kv = makeKv({ mrpool: JSON.stringify([survivor]), 'mrepisode:rej3': JSON.stringify({ id: 'rej3', symbol: 'DUPUSDT', status: 'queued' }) });
      const rejected = [{ id: 'rej3', symbol: 'DUPUSDT', lastPrice: survivor.lastPrice + MR_REACCEL_ATR_MULT * survivor.firstAnalysisAtr1h }];
      await markMrPoolRejectedDuplicates({ ALERT_STATE: kv }, rejected, now);
      const pool = JSON.parse(kv.m.get('mrpool'));
      const updated = pool.find(m => m.id === 'surv1');
      expect(updated.nextCheckAt).toBe(now);
      expect(updated.forcedRecheckAt).toBe(now);
      expect(updated.repeatSignalCount).toBe(1);
    });
    it('отхвърлен дубликат с недостатъчно движение - nextCheckAt остава непроменен', async () => {
      const survivor = {
        id: 'surv2', symbol: 'DUPUSDT', priority: 2, enteredAt: now - 1000, active: true,
        lastPrice: 1.0, firstAnalysisAtr1h: 0.02, nextCheckAt: now + 10 * 60000,
      };
      const kv = makeKv({ mrpool: JSON.stringify([survivor]), 'mrepisode:rej4': JSON.stringify({ id: 'rej4', symbol: 'DUPUSDT', status: 'queued' }) });
      const rejected = [{ id: 'rej4', symbol: 'DUPUSDT', lastPrice: survivor.lastPrice + 0.1 * survivor.firstAnalysisAtr1h }];
      await markMrPoolRejectedDuplicates({ ALERT_STATE: kv }, rejected, now);
      const pool = JSON.parse(kv.m.get('mrpool'));
      expect(pool.find(m => m.id === 'surv2').nextCheckAt).toBe(survivor.nextCheckAt);
    });
  });

  describe('applyMrPoolReaccel (18.12.2026) - СПОДЕЛЕНА екстракция, извикана от processMrCandidateEvent И markMrPoolRejectedDuplicates', () => {
    it('символ, отсъстващ от mrpool - no-op, не хвърля', async () => {
      const kv = makeKv({ mrpool: JSON.stringify([]) });
      await expect(applyMrPoolReaccel({ ALERT_STATE: kv }, 'MISSINGUSDT', 1, now)).resolves.toBeUndefined();
    });

    // ЕТАП II, т.3 (28.12.2026, собственикът - "ограничен приоритет на
    // чакащите без анализ монети при действително нов, валиден MR импулс").
    // ПРЕИМЕНУВАНО (31.12.2026, ВТОРИ КРЪГ, "приемам вариант 2") - честно
    // "предварителен ценови приоритет", НЕ "действително нов сигнал/импулс" -
    // виж пълния коментар при MR_QUEUED_PRICE_PRIORITY_BONUS в worker.js.
    describe('ОПАШКОВ ПРЕДВАРИТЕЛЕН ЦЕНОВИ ПРИОРИТЕТ (т.3)', () => {
      it('опашков член (never active, never analyzed), цена реално се е променила >= MR_FASTLOOK_STALE_MOVE_PCT% -> queuedPricePriorityUntil записан = now + MR_CHECK_INTERVAL_LATE_MIN', async () => {
        const member = { id: 'q1', symbol: 'QUSDT', priority: 2, enteredAt: now, active: false, firstAnalysisPrice: null, lastPrice: 1.0 };
        const kv = makeKv({ mrpool: JSON.stringify([member]) });
        const newPrice = 1.0 * (1 + MR_FASTLOOK_STALE_MOVE_PCT / 100); // точно на прага
        await applyMrPoolReaccel({ ALERT_STATE: kv }, 'QUSDT', newPrice, now);
        const updated = JSON.parse(kv.m.get('mrpool')).find(m => m.id === 'q1');
        expect(updated.queuedPricePriorityUntil).toBe(now + MR_CHECK_INTERVAL_LATE_MIN * 60000);
        expect(updated.repeatSignalCount).toBe(1); // observability полето продължава да расте както преди
      });
      it('опашков член - "повторно старо известие" (цена практически непроменена, под прага) -> queuedPricePriorityUntil НЕ се записва', async () => {
        const member = { id: 'q2', symbol: 'QUSDT2', priority: 2, enteredAt: now, active: false, firstAnalysisPrice: null, lastPrice: 1.0 };
        const kv = makeKv({ mrpool: JSON.stringify([member]) });
        const newPrice = 1.0 * (1 + (MR_FASTLOOK_STALE_MOVE_PCT / 100) * 0.5); // под прага
        await applyMrPoolReaccel({ ALERT_STATE: kv }, 'QUSDT2', newPrice, now);
        const updated = JSON.parse(kv.m.get('mrpool')).find(m => m.id === 'q2');
        expect(updated.queuedPricePriorityUntil).toBeUndefined();
        expect(updated.repeatSignalCount).toBe(1); // самото повторение все пак се брои, само не дава приоритет
      });
      it('ВТОРИ действително нов сигнал сравнява спрямо ПОСЛЕДНИЯ познат (lastRepeatSignalPrice), не спрямо admission цената - предпазва от "сумиране" на малки движения в едно голямо', async () => {
        const member = {
          id: 'q3', symbol: 'QUSDT3', priority: 2, enteredAt: now, active: false, firstAnalysisPrice: null,
          lastPrice: 1.0, lastRepeatSignalPrice: 1.029, // вече 2.9% над admission, под прага
        };
        const kv = makeKv({ mrpool: JSON.stringify([member]) });
        // ново движение само 0.5% над ПОСЛЕДНАТА позната (1.029) - под прага спрямо референтната, макар сборно >3% спрямо admission
        await applyMrPoolReaccel({ ALERT_STATE: kv }, 'QUSDT3', 1.029 * 1.005, now);
        const updated = JSON.parse(kv.m.get('mrpool')).find(m => m.id === 'q3');
        expect(updated.queuedPricePriorityUntil).toBeUndefined();
      });
      it('АКТИВЕН член (вече има слот) - опашковата логика изобщо не се прилага, независимо от движението (активните имат собствен shouldForceMrPoolRecheck по-горе)', async () => {
        const member = { id: 'a1', symbol: 'AUSDT', priority: 2, enteredAt: now, active: true, firstAnalysisPrice: null, lastPrice: 1.0 };
        const kv = makeKv({ mrpool: JSON.stringify([member]) });
        await applyMrPoolReaccel({ ALERT_STATE: kv }, 'AUSDT', 2.0, now); // 100% движение
        const updated = JSON.parse(kv.m.get('mrpool')).find(m => m.id === 'a1');
        expect(updated.queuedPricePriorityUntil).toBeUndefined();
      });
      it('ВЕЧЕ анализиран опашков член (firstAnalysisPrice != null) - бонус полето не се записва (вече извън обхвата на т.3, computeMrRank и без друго го гейтва)', async () => {
        const member = { id: 'q4', symbol: 'QUSDT4', priority: 2, enteredAt: now, active: false, firstAnalysisPrice: 1.0, lastPrice: 1.0 };
        const kv = makeKv({ mrpool: JSON.stringify([member]) });
        await applyMrPoolReaccel({ ALERT_STATE: kv }, 'QUSDT4', 2.0, now);
        const updated = JSON.parse(kv.m.get('mrpool')).find(m => m.id === 'q4');
        expect(updated.queuedPricePriorityUntil).toBeUndefined();
      });
    });
  });

  // ЕТАП II, т.3 - computeMrRank поведение на MR_QUEUED_PRICE_PRIORITY_BONUS
  // (виж пълния коментар при константата в worker.js). Доказва: (1) реално
  // влияе на ранга (по-добър/по-нисък номер) само докато прозорецът тече,
  // (2) изтича автоматично (не изместват постоянно останалите), (3) гейтнат
  // строго за never-analyzed опашкови членове.
  describe('computeMrRank - MR_QUEUED_PRICE_PRIORITY_BONUS (ЕТАП II, т.3)', () => {
    const base = { priority: 2, enteredAt: now, lastScore: 0, everHadEntry: false, recentFlushShadow: false, firstAnalysisPrice: null };
    it('активен прозорец (queuedPricePriorityUntil в бъдещето) -> рангът е точно с MR_QUEUED_PRICE_PRIORITY_BONUS по-добър (по-нисък) от идентичен член без бонуса', () => {
      const boosted = { ...base, queuedPricePriorityUntil: now + 1000 };
      const plain = { ...base };
      expect(computeMrRank(plain, now) - computeMrRank(boosted, now)).toBe(MR_QUEUED_PRICE_PRIORITY_BONUS);
    });
    it('прозорецът е ИЗТЕКЪЛ (now > queuedPricePriorityUntil) -> бонусът вече е 0, рангът се връща към нормалния - останалите кандидати не остават трайно изместени', () => {
      const expired = { ...base, queuedPricePriorityUntil: now - 1 };
      expect(computeMrRank(expired, now)).toBe(computeMrRank(base, now));
    });
    it('членът вече е анализиран (firstAnalysisPrice != null) - бонусът НЕ важи, дори queuedPricePriorityUntil да е в бъдещето (строго само за опашката)', () => {
      const analyzedWithStaleField = { ...base, firstAnalysisPrice: 1.0, queuedPricePriorityUntil: now + 1000 };
      expect(computeMrRank(analyzedWithStaleField, now)).toBe(computeMrRank({ ...base, firstAnalysisPrice: 1.0 }, now));
    });
    it('бонусът никога не прескача priority tier-а дори при пълна възраст(720) + флъш(200) едновременно (аналитичната граница от коментара)', () => {
      const worstCaseBoosted = { priority: 3, enteredAt: now - 720 * 60000, lastScore: 0, everHadEntry: false, recentFlushShadow: true, firstAnalysisPrice: null, queuedPricePriorityUntil: now + 1000 };
      const bestCaseLowerTier = { priority: 2, enteredAt: now, lastScore: 0, everHadEntry: false, recentFlushShadow: false, firstAnalysisPrice: null }; // priority 2, без никакви бонуси
      expect(computeMrRank(worstCaseBoosted, now)).toBeGreaterThan(computeMrRank(bestCaseLowerTier, now)); // priority 3 членът продължава да губи от priority 2
    });
  });

  // ЕТАП II, т.3 - end-to-end през computeMrPoolUpdate (РЕАЛНИЯТ ранкинг
  // call site, не само изолирана computeMrRank проверка).
  describe('computeMrPoolUpdate - "навременна проверка" за действително нов сигнал, без да стартира глад за останалите (ЕТАП II, т.3)', () => {
    it('два опашкови кандидата, еднакъв priority/възраст - само единия с действително нов сигнал печели по-добро място в unlockedMembers (следващия слот първи)', () => {
      const fresh = { id: 'fresh', symbol: 'FRESHUSDT', priority: 2, enteredAt: now, active: false, firstAnalysisPrice: null, lastScore: 0, queuedPricePriorityUntil: now + 1000 };
      const stale = { id: 'stale', symbol: 'STALEUSDT', priority: 2, enteredAt: now, active: false, firstAnalysisPrice: null, lastScore: 0 };
      const { newPool } = computeMrPoolUpdate({ currentPool: [stale, fresh], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      // capacity:1, нито едно locked - новата подредба трябва да постави fresh НАПРЕД, значи той получава единствения отворен слот
      expect(newPool.find(m => m.id === 'fresh').active).toBe(true);
      expect(newPool.find(m => m.id === 'stale').active).toBe(false);
    });
    it('след изтичане на прозореца (следващ тик), без нов сигнал - предимството изчезва, другите кандидати не остават трайно блокирани', () => {
      const wasFresh = { id: 'wasFresh', symbol: 'FRESHUSDT', priority: 2, enteredAt: now - 5000, active: false, firstAnalysisPrice: null, lastScore: 0, queuedPricePriorityUntil: now - 1 };
      const other = { id: 'other', symbol: 'OTHERUSDT', priority: 2, enteredAt: now - 5000, active: false, firstAnalysisPrice: null, lastScore: 0 };
      const { newPool } = computeMrPoolUpdate({ currentPool: [wasFresh, other], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      // еднаква възраст/priority/score, бонусът изтекъл -> computeMrRank еднакъв -> stable sort пази реда на currentPool (wasFresh пръв в масива) - показва, че НЯМА остатъчно/трайно предимство, не произволна гаранция кой печели
      expect(computeMrRank({ ...wasFresh }, now)).toBe(computeMrRank({ ...other }, now));
    });
  });
});

// ЕТАП II, т.3, клауза (б) - "своевременна ревалидация на заключените
// слотове" (28.12.2026). Код: runMrPoolAnalysis (виж коментара "const
// lockedSymbols = new Set(); for (const member of pool) {...}" вътре в
// самата функция) пресмята lockedSymbols НАНОВО, от ЖИВИЯ mrsigstate:{symbol}
// KV запис, на ВСЕКИ тик - не кешира/носи locked статус от предходен тик.
// Нулева промяна нужна - вече "своевременно" по конструкция (същия 5-мин
// такт като останалата MR pool обработка). Тестът доказва точно тая
// свежест: член, заключен (жив setup) на тик 1, оставащ над weak_streak
// лимита, НЕ излиза; веднага щом setup-ът изчезне от mrsigstate (реален
// живот между тиковете, без промяна на тестовия код), следващият тик
// веднага прилага exit-а - без изчакване на допълнителен "due" цикъл.
describe('ЕТАП II, т.3, клауза (б) - своевременна ревалидация на заключените слотове (runMrPoolAnalysis)', () => {
  it('runMrPoolAnalysis пресмята lockedSymbols НАНОВО от живия mrsigstate на всеки тик - член над weak_streak лимита излиза веднага щом setup-ът вече не е жив', async () => {
    const enteredAt = 1796400000000;
    const kv = makeKv({
      mrpool: JSON.stringify([
        { id: 'w1', symbol: 'WEAKUSDT', active: true, enteredAt, nextCheckAt: enteredAt + 10 * 60000, weakStreak: MR_WEAK_STREAK_LIMIT, lastScore: 0 },
      ]),
      'mrsigstate:WEAKUSDT': JSON.stringify({ setup: { at: enteredAt } }), // locked на тик 1
    });
    await runMrPoolAnalysis({ ALERT_STATE: kv }, enteredAt + 1);
    let pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'w1')).toBeDefined(); // locked -> weak_streak НЕ важи
    // setup-ът вече не е жив (реалният MR sigstate се е променил между тиковете)
    await kv.put('mrsigstate:WEAKUSDT', JSON.stringify({}));
    await runMrPoolAnalysis({ ALERT_STATE: kv }, enteredAt + 2);
    pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'w1')).toBeUndefined(); // веднага НЕ locked -> weak_streak exit прилага на СЛЕДВАЩИЯ тик, не чака due цикъл
  });
});

describe('(C2) LOCKED WEAK_STREAK SHADOW (2026-12-04, т.1 от директивата - "олекотено предварително наблюдение") - чисто observability, НЕ променя shouldMrMemberExit', () => {
  const now = 1795900000000;
  it('applyLockedWeakStreakShadow - locked+score:0+weakStreak под всички прагове -> без промяна', () => {
    const member = { id: 'a', weakStreak: 5, lastScore: 0 };
    const result = applyLockedWeakStreakShadow(member, true, now);
    expect(result.lockedWeakStreakShadow).toBeUndefined();
  });
  it('locked+score:0+weakStreak премина 10 (но не 15/20) -> wouldExitAt10 записан еднократно, другите не', () => {
    const member = { id: 'a', weakStreak: 12, lastScore: 0 };
    const result = applyLockedWeakStreakShadow(member, true, now);
    expect(result.lockedWeakStreakShadow).toEqual({ wouldExitAt10: now });
  });
  it('веднъж записан wouldExitAt10 НЕ се презаписва на следващ тик (еднократен timestamp)', () => {
    const member = { id: 'a', weakStreak: 12, lastScore: 0, lockedWeakStreakShadow: { wouldExitAt10: 1000 } };
    const result = applyLockedWeakStreakShadow(member, true, now + 60000);
    expect(result.lockedWeakStreakShadow.wouldExitAt10).toBe(1000); // непроменен
  });
  it('weakStreak продължава да расте - 15 и 20 се добавят на съответните тикове, без да губят wouldExitAt10', () => {
    let member = { id: 'a', weakStreak: 12, lastScore: 0 };
    member = applyLockedWeakStreakShadow(member, true, 1000);
    member = { ...member, weakStreak: 16 };
    member = applyLockedWeakStreakShadow(member, true, 2000);
    member = { ...member, weakStreak: 21 };
    member = applyLockedWeakStreakShadow(member, true, 3000);
    expect(member.lockedWeakStreakShadow).toEqual({ wouldExitAt10: 1000, wouldExitAt15: 2000, wouldExitAt20: 3000 });
  });
  it('score>0 (реално възстановяване) -> полето изцяло се маха', () => {
    const member = { id: 'a', weakStreak: 12, lastScore: 3, lockedWeakStreakShadow: { wouldExitAt10: 1000 } };
    const result = applyLockedWeakStreakShadow(member, true, now);
    expect(result.lockedWeakStreakShadow).toBeUndefined();
  });
  it('unlock (locked:false) -> полето изцяло се маха, дори с score:0', () => {
    const member = { id: 'a', weakStreak: 12, lastScore: 0, lockedWeakStreakShadow: { wouldExitAt10: 1000 } };
    const result = applyLockedWeakStreakShadow(member, false, now);
    expect(result.lockedWeakStreakShadow).toBeUndefined();
  });
  it('НЕ locked, никога не е имал shadow поле -> без промяна (не добавя ненужно поле)', () => {
    const member = { id: 'a', weakStreak: 2, lastScore: 0 };
    const result = applyLockedWeakStreakShadow(member, false, now);
    expect(result).toBe(member); // same reference - zero allocation when nothing changes
  });
  it('computeMrPoolUpdate - wiring: locked член с weakStreak над прага натрупва shadow полето, БЕЗ да бъде изхвърлен (shouldMrMemberExit продължава да връща null за locked)', () => {
    const currentPool = [{ id: 'locked1', symbol: 'LOCKEDUSDT', priority: 2, enteredAt: now, lastScore: 0, weakStreak: 20 }];
    const { newPool, exited } = computeMrPoolUpdate({ currentPool, newCandidates: [], lockedSymbols: new Set(['LOCKEDUSDT']), now });
    expect(exited).toHaveLength(0); // ВСЕ ОЩЕ не излиза - само наблюдение
    const m = newPool.find(x => x.id === 'locked1');
    expect(m.active).toBe(true);
    expect(m.lockedWeakStreakShadow).toEqual({ wouldExitAt10: now, wouldExitAt15: now, wouldExitAt20: now });
  });
  it('buildLockedWeakStreakShadowSummary - агрегира броя locked членове над всеки хипотетичен праг', () => {
    const pool = [
      { locked: true, lockedWeakStreakShadow: { wouldExitAt10: 1, wouldExitAt15: 2 } },
      { locked: true, lockedWeakStreakShadow: { wouldExitAt10: 1 } },
      { locked: true }, // locked, но под всички прагове - без shadow поле
      { locked: false, lockedWeakStreakShadow: { wouldExitAt10: 1 } }, // не locked - не се брои
    ];
    expect(buildLockedWeakStreakShadowSummary(pool)).toEqual({ pastLimit10: 2, pastLimit15: 1, pastLimit20: 0 });
  });
});

describe('(C3) ANALYTICAL RUNNER SHADOW (2026-12-04, т.3-5 от директивата - измерване ПРЕДИ решение дали matured/ENTRY епизоди трябва да освобождават слот) - чисто observability', () => {
  it('processMrPoolMember - при ПЪРВО достигане на ENTRY записва matureRunnerShadow.wouldHaveReleasedAt = now (структурна проверка на wiring-а - виж коментара над updated.everHadEntry = true)', () => {
    const fnIdx = workerSrc.indexOf('async function processMrPoolMember(');
    expect(fnIdx).toBeGreaterThan(-1);
    const everHadEntryIdx = workerSrc.indexOf('updated.everHadEntry = true;', fnIdx);
    expect(everHadEntryIdx).toBeGreaterThan(-1);
    const afterBlock = workerSrc.slice(everHadEntryIdx, everHadEntryIdx + 600);
    expect(afterBlock).toContain('updated.matureRunnerShadow = { wouldHaveReleasedAt: now };');
  });
  it('buildMatureRunnerShadowSummary - брои активни mature членове + най-стария сред тях, отделно queued бройка + най-дългото чакане', () => {
    const now = 1796400000000;
    const pool = [
      { active: true, matureRunnerShadow: { wouldHaveReleasedAt: now - 2 * 3600000 } }, // 2ч
      { active: true, matureRunnerShadow: { wouldHaveReleasedAt: now - 20 * 3600000 } }, // 20ч - най-стар
      { active: true }, // active, pre-entry - не се брои
      { active: false, enteredAt: now - 5 * 3600000 },
      { active: false, enteredAt: now - 30 * 3600000 }, // най-дълго чакащ queued
    ];
    expect(buildMatureRunnerShadowSummary(pool, now)).toEqual({
      currentlyHeldByMature: 2, oldestMatureAgeHours: 20, queuedCount: 2, oldestQueuedWaitHours: 30,
    });
  });
  it('buildMatureRunnerShadowSummary - празен пул -> нулеви стойности, без грешка', () => {
    expect(buildMatureRunnerShadowSummary([], 1796400000000)).toEqual({
      currentlyHeldByMature: 0, oldestMatureAgeHours: 0, queuedCount: 0, oldestQueuedWaitHours: 0,
    });
  });
});

describe('(D) processMrCandidateEvent - дедуп/no_binance_contract/already_in/accepted', () => {
  it('нов, валиден, никъде активен event -> "accepted" + пълен candidate обект + mrevent/mrepisode записани', async () => {
    const kv = makeKv();
    const now = 1795900000000;
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, sampleEvent(), now);
    expect(result.status).toBe('accepted');
    expect(result.binanceSymbol).toBe('THEUSDT');
    expect(result.candidate).toMatchObject({ id: 'evt-1', symbol: 'THEUSDT', priority: 2, active: false, enteredAt: now });
    expect(JSON.parse(kv.m.get('mrevent:evt-1')).status).toBe('accepted');
    expect(JSON.parse(kv.m.get('mrepisode:evt-1')).status).toBe('queued');
  });
  it('повтарящ се event.id -> "duplicate", не презаписва mrevent', async () => {
    const kv = makeKv({ 'mrevent:evt-1': JSON.stringify({ status: 'accepted' }) });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, sampleEvent(), 1795900000000);
    expect(result.status).toBe('duplicate');
  });
  it('липсва binance_usdm -> "no_binance_contract", архивира се, НЕ влиза в пула', async () => {
    const kv = makeKv();
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, sampleEvent({ symbols: {} }), 1795900000000);
    expect(result.status).toBe('no_binance_contract');
    expect(JSON.parse(kv.m.get('mrevent:evt-1')).status).toBe('no_binance_contract');
  });
  it('символ вече в CORE -> "already_in_core", mrepisode маркиран already_in=core, НЕ връща candidate', async () => {
    const kv = makeKv();
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, sampleEvent({ symbols: { binance_usdm: 'BTCUSDT' } }), 1795900000000);
    expect(result.status).toBe('already_in_core');
    expect(result.candidate).toBeUndefined();
    const episode = JSON.parse(kv.m.get('mrepisode:evt-1'));
    expect(episode.already_in).toBe('core');
    expect(episode.status).toBe('skipped_already_active');
  });
  it('MR POOL DEDUP GAP ФИКС (2026-12-04) - символ вече в mrpool, ОЩЕ без ENTRY -> "already_in_mrpool", НЕ създава втори дублиращ pool member', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'other-evt', symbol: 'THEUSDT', everHadEntry: false }]) });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, sampleEvent(), 1795900000000);
    expect(result.status).toBe('already_in_mrpool');
    expect(result.candidate).toBeUndefined();
    const episode = JSON.parse(kv.m.get('mrepisode:evt-1'));
    expect(episode.already_in).toBe('mrpool');
    expect(episode.status).toBe('skipped_already_active');
  });
  it('ПОПРАВКА 18.12.2026 - символ вече в mrpool, ВЕЧЕ everHadEntry:true (узрял) -> ПАК "already_in_mrpool" (един символ = максимум един слот, без изключение)', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'other-evt', symbol: 'THEUSDT', everHadEntry: true }]) });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, sampleEvent(), 1795900000000);
    expect(result.status).toBe('already_in_mrpool');
    expect(result.candidate).toBeUndefined();
    const episode = JSON.parse(kv.m.get('mrepisode:evt-1'));
    expect(episode.already_in).toBe('mrpool');
    expect(episode.status).toBe('skipped_already_active');
  });
});

// ПОВТОРНО УСКОРЕНИЕ (12.12.2026 follow-up, т.1 - реален AT казус, виж
// shouldForceMrPoolRecheck/wiring в processMrCandidateEvent по-горе).
describe('shouldForceMrPoolRecheck / ПОВТОРНО УСКОРЕНИЕ wiring в processMrCandidateEvent', () => {
  function activeMember(overrides = {}) {
    return {
      id: 'at-evt', symbol: 'ATUSDT', priority: 2, kind: 'anomaly', enteredAt: 1000, active: true,
      lastScore: 1, lastPrice: 1.0, weakStreak: 2, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: 1.0, firstAnalysisAtr1h: 0.02, lastCheckedAt: 2000,
      nextCheckAt: 1796000000000 + 15 * 60000, ...overrides,
    };
  }
  it('движение >= MR_REACCEL_ATR_MULT*ATR, nextCheckAt все още не due -> true', () => {
    const now = 1796000000000;
    const m = activeMember({ nextCheckAt: now + 10 * 60000 });
    expect(shouldForceMrPoolRecheck(m, m.lastPrice + MR_REACCEL_ATR_MULT * m.firstAnalysisAtr1h, now)).toBe(true);
  });
  it('СИМЕТРИЧНО - движение в ОБРАТНА посока (надолу) също задейства - честна детекция, не само в посоката на тезата', () => {
    const now = 1796000000000;
    const m = activeMember({ nextCheckAt: now + 10 * 60000 });
    expect(shouldForceMrPoolRecheck(m, m.lastPrice - MR_REACCEL_ATR_MULT * m.firstAnalysisAtr1h, now)).toBe(true);
  });
  it('движение под прага -> false', () => {
    const now = 1796000000000;
    const m = activeMember({ nextCheckAt: now + 10 * 60000 });
    expect(shouldForceMrPoolRecheck(m, m.lastPrice + 0.5 * m.firstAnalysisAtr1h, now)).toBe(false);
  });
  it('nextCheckAt вече due (<=now) -> false (форсиране не носи нищо)', () => {
    const now = 1796000000000;
    const m = activeMember({ nextCheckAt: now - 1 });
    expect(shouldForceMrPoolRecheck(m, m.lastPrice + 10 * m.firstAnalysisAtr1h, now)).toBe(false);
  });
  it('member.active=false (все още в опашката, без слот) -> false - капацитетното опашкуване е отделен въпрос', () => {
    const now = 1796000000000;
    const m = activeMember({ active: false, nextCheckAt: now + 10 * 60000 });
    expect(shouldForceMrPoolRecheck(m, m.lastPrice + 10 * m.firstAnalysisAtr1h, now)).toBe(false);
  });
  it('липсващ firstAnalysisAtr1h/lastPrice -> false, никога не хвърля', () => {
    const now = 1796000000000;
    expect(shouldForceMrPoolRecheck(activeMember({ firstAnalysisAtr1h: null, nextCheckAt: now + 1 }), 2, now)).toBe(false);
    expect(shouldForceMrPoolRecheck(activeMember({ lastPrice: null, nextCheckAt: now + 1 }), 2, now)).toBe(false);
    expect(shouldForceMrPoolRecheck(null, 2, now)).toBe(false);
  });

  it('WIRING - processMrCandidateEvent за already_in_mrpool с достатъчно движение -> форсира nextCheckAt=now на живия pool член (AT казуса)', async () => {
    const now = 1796000000000;
    const member = activeMember({ nextCheckAt: now + 10 * 60000 });
    const kv = makeKv({ mrpool: JSON.stringify([member]) });
    const event = sampleEvent({ id: 'at-second-impulse', symbols: { binance_usdm: 'ATUSDT' }, price: member.lastPrice + MR_REACCEL_ATR_MULT * member.firstAnalysisAtr1h });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, event, now);
    expect(result.status).toBe('already_in_mrpool');
    const pool = JSON.parse(kv.m.get('mrpool'));
    const updated = pool.find(m => m.id === 'at-evt');
    expect(updated.nextCheckAt).toBe(now);
    expect(updated.forcedRecheckAt).toBe(now);
  });

  it('WIRING - недостатъчно движение -> nextCheckAt остава непроменен', async () => {
    const now = 1796000000000;
    const member = activeMember({ nextCheckAt: now + 10 * 60000 });
    const kv = makeKv({ mrpool: JSON.stringify([member]) });
    const event = sampleEvent({ id: 'at-tiny-move', symbols: { binance_usdm: 'ATUSDT' }, price: member.lastPrice + 0.1 * member.firstAnalysisAtr1h });
    await processMrCandidateEvent({ ALERT_STATE: kv }, event, now);
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'at-evt').nextCheckAt).toBe(member.nextCheckAt);
  });

  it('WIRING - queued (active:false) член с голямо движение -> nextCheckAt остава непроменен (капацитетен въпрос, не тук)', async () => {
    const now = 1796000000000;
    const member = activeMember({ active: false, nextCheckAt: now + 10 * 60000 });
    const kv = makeKv({ mrpool: JSON.stringify([member]) });
    const event = sampleEvent({ id: 'at-queued-move', symbols: { binance_usdm: 'ATUSDT' }, price: member.lastPrice + 10 * member.firstAnalysisAtr1h });
    await processMrCandidateEvent({ ALERT_STATE: kv }, event, now);
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'at-evt').nextCheckAt).toBe(member.nextCheckAt);
  });
});

// SUPERSEDE DORMANT DUPLICATE (06.12, реалният PROM казус - виж
// findSupersedableMrPoolMember/isDormantMrPoolMember в worker.js). Стар,
// НИКОГА анализиран mrpool член със по-слаб priority отстъпва мястото си на
// нов, стриктно по-силен (по-ниско число) сигнал за СЪЩИЯ символ, вместо
// новия да бъде мълчаливо отхвърлен.
describe('isDormantMrPoolMember / findSupersedableMrPoolMember / SUPERSEDE DORMANT DUPLICATE wiring в processMrCandidateEvent', () => {
  function dormantMember(overrides = {}) {
    return {
      id: 'old-evt', symbol: 'PROMUSDT', priority: 3, kind: 'anomaly', enteredAt: 1000, active: false,
      lastScore: null, lastPrice: 4.365, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null,
      nextCheckAt: 1000, ...overrides,
    };
  }

  it('isDormantMrPoolMember - true за напълно недокоснат член (нулево everHadSetup/everHadEntry/firstAnalysisPrice/lastCheckedAt)', () => {
    expect(isDormantMrPoolMember(dormantMember())).toBe(true);
  });
  it('isDormantMrPoolMember - false щом ИМА поне един признак на живот (firstAnalysisPrice/lastCheckedAt/everHadSetup)', () => {
    expect(isDormantMrPoolMember(dormantMember({ firstAnalysisPrice: 4.3 }))).toBe(false);
    expect(isDormantMrPoolMember(dormantMember({ lastCheckedAt: 2000 }))).toBe(false);
    expect(isDormantMrPoolMember(dormantMember({ everHadSetup: true }))).toBe(false);
  });

  it('findSupersedableMrPoolMember - връща dormant члена, когато новия priority е СТРИКТНО по-силен (по-ниско число)', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([dormantMember()]) });
    const member = await findSupersedableMrPoolMember({ ALERT_STATE: kv }, 'PROMUSDT', 1); // priority 1 < 3
    expect(member?.id).toBe('old-evt');
  });
  it('findSupersedableMrPoolMember - null, ако новия priority НЕ е по-силен (равен или по-слаб)', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([dormantMember()]) });
    expect(await findSupersedableMrPoolMember({ ALERT_STATE: kv }, 'PROMUSDT', 3)).toBeNull(); // равен
    expect(await findSupersedableMrPoolMember({ ALERT_STATE: kv }, 'PROMUSDT', 4)).toBeNull(); // по-слаб
  });
  it('findSupersedableMrPoolMember - null, ако стария член вече е показал признак на живот (не е dormant)', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([dormantMember({ lastCheckedAt: 2000, lastScore: 1 })]) });
    expect(await findSupersedableMrPoolMember({ ALERT_STATE: kv }, 'PROMUSDT', 1)).toBeNull();
  });
  it('findSupersedableMrPoolMember - null, ако member.priority е непознат (undefined) - регресия за старото MR POOL DEDUP GAP поведение', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'other-evt', symbol: 'THEUSDT', everHadEntry: false }]) });
    expect(await findSupersedableMrPoolMember({ ALERT_STATE: kv }, 'THEUSDT', 1)).toBeNull();
  });

  it('РЕАЛНИЯТ PROM СЛУЧАЙ - по-силен priority=1 "coincidence" сигнал ЗАМЕСТВА dormant priority=3 "anomaly" член (вместо skipped_already_active), старият епизод излиза с exitReason="superseded_by_stronger_candidate", НЕ се трие от пула', async () => {
    const kv = makeKv({
      mrpool: JSON.stringify([dormantMember()]),
      'mrepisode:old-evt': JSON.stringify({
        id: 'old-evt', symbol: 'PROMUSDT', coin: 'prometeus', base: 'PROM', kind: 'anomaly', level: 'anomaly', priority: 3, signs: ['price', 'oi_z'],
        mr: { first_sign: null, detected: 1, sent: 1, price: 4.365, score: 2 },
        ss: { received: 1000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
        already_in: null, status: 'queued', exitReason: null, exitedAt: null,
      }),
    });
    const now = 1796548512546;
    const event = sampleEvent({ id: 'new-coincidence-evt', kind: 'anomaly', level: 'coincidence', priority: 1, price: 4.4765, symbols: { binance_usdm: 'PROMUSDT' } });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, event, now);
    // новия сигнал минава нормално - НЕ skipped_already_active.
    expect(result.status).toBe('accepted');
    expect(result.candidate).toMatchObject({ id: 'new-coincidence-evt', symbol: 'PROMUSDT', priority: 1 });
    // старият episode е маркиран - статус/причина/час, НЕ изтрит.
    const oldEpisode = JSON.parse(kv.m.get('mrepisode:old-evt'));
    expect(oldEpisode.status).toBe('exited');
    expect(oldEpisode.exitReason).toBe('superseded_by_stronger_candidate');
    expect(oldEpisode.exitedAt).toBe(now);
    // старият член е премахнат от mrpool (новия ВСЕ ОЩЕ не е добавен тук -
    // processMrCandidateEvent само подготвя candidate-а, admitMrCandidatesAndAnalyze
    // (отделна, вече тествана функция) прави реалното добавяне).
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'old-evt')).toBeUndefined();
  });

  it('РЕГРЕСИЯ - по-слаб или равен priority за dormant член -> старото поведение (skipped_already_active), НЕ се замества', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([dormantMember({ priority: 1 })]) }); // старият е ВЕЧЕ priority 1 - нищо не го надбива
    const event = sampleEvent({ id: 'weaker-evt', priority: 3, symbols: { binance_usdm: 'PROMUSDT' } });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, event, 2000000);
    expect(result.status).toBe('already_in_mrpool');
    expect(result.candidate).toBeUndefined();
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'old-evt')).toBeDefined(); // старият остава непипнат
  });

  it('РЕГРЕСИЯ - стар член, вече показал признак на живот (lastCheckedAt), НЕ се замества дори при по-силен нов priority - запазваме реалния прогрес', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([dormantMember({ lastCheckedAt: 1500, lastScore: 1 })]) });
    const event = sampleEvent({ id: 'stronger-but-blocked-evt', priority: 1, symbols: { binance_usdm: 'PROMUSDT' } });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, event, 2000000);
    expect(result.status).toBe('already_in_mrpool');
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'old-evt')).toBeDefined();
  });
});

describe('(E) POST /mr-candidate - HTTP ендпойнт', () => {
  const SECRET = 'webhook-secret';
  async function signedRequest(env, body) {
    const now = Date.now();
    const tsSec = Math.floor(now / 1000);
    const rawBody = JSON.stringify(body);
    const sig = await hmacHex(SECRET, `${tsSec}.${rawBody}`);
    return new Request('https://w.mock/mr-candidate', {
      method: 'POST', body: rawBody,
      headers: { 'X-MR-Timestamp': String(tsSec), 'X-MR-Signature': sig, 'Content-Type': 'application/json' },
    });
  }
  it('грешен/липсващ подпис -> 401', async () => {
    const kv = makeKv();
    const req = new Request('https://w.mock/mr-candidate', { method: 'POST', body: '{}' });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('валиден подпис, невалидно тяло (грешна schema) -> 400', async () => {
    const kv = makeKv();
    const req = await signedRequest({ ALERT_STATE: kv }, { schema: 'wrong', events: [] });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    expect(res.status).toBe(400);
  });
  it('валиден подпис + 1 валиден нов event -> 200 {received:1,accepted:1,queued:1}, ctx.waitUntil извикан', async () => {
    const kv = makeKv();
    let waitUntilCalled = false;
    const ctx = { waitUntil(p) { waitUntilCalled = true; p.catch(() => {}); } };
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const req = await signedRequest({}, { schema: 'mr-event-0.1', events: [sampleEvent()] });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ received: 1, accepted: 1, queued: 1 });
    expect(waitUntilCalled).toBe(true);
  });
  it('event вече активен в CORE -> 200 {received:1,accepted:0,queued:0}', async () => {
    const kv = makeKv();
    const req = await signedRequest({}, { schema: 'mr-event-0.1', events: [sampleEvent({ symbols: { binance_usdm: 'BTCUSDT' } })] });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    const body = await res.json();
    expect(body).toEqual({ received: 1, accepted: 0, queued: 0 });
  });

  // WAL СИНХРОННО ПРЕДИ ctx.waitUntil (12.12.2026, директива т.2 -
  // "възстановяване в рамките на съществуващия 5-минутен цикъл, без
  // допълнителни разходи") - преди тая промяна mrpoolpending:{id} се пишеше
  // САМО вътре в отложената admitMrCandidatesAndAnalyze (ctx.waitUntil
  // задача) - ако тая фонова задача въобще не стартира/не завърши (CPU
  // лимит, worker eviction), pending ключът НИКОГА не се пишеше, и
  // кандидатът ставаше видим единствено за бавния 20-мин sweep. Тестът
  // симулира ТОЧНО тая ситуация - ctx.waitUntil ПРИХВАЩА promise-а, но
  // НИКОГА не го изпълнява/await-ва (точно както при CPU-лимит/eviction на
  // фоновата задача) - и потвърждава, че mrpoolpending:{id} вече е durable
  // ВЕДНАГА след worker.fetch() да се върне, преди deferred-ия promise
  // въобще да е допрян.
  it('WAL (mrpoolpending:{id}) е durable СИНХРОННО, дори ctx.waitUntil задачата никога да не се изпълни (CPU лимит/eviction симулация)', async () => {
    const kv = makeKv();
    const deferredPromises = [];
    const ctx = { waitUntil(p) { deferredPromises.push(p); /* НИКОГА не await-ваме/изпълняваме - симулира eviction */ } };
    const req = await signedRequest({}, { schema: 'mr-event-0.1', events: [sampleEvent({ id: 'evt-wal-sync', symbols: { binance_usdm: 'WALUSDT' } })] });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ received: 1, accepted: 1, queued: 1 });
    // pending ключът е ВЕЧЕ там, независимо че deferredPromises[] никога не е изпълнен/await-нат.
    const pendingRaw = kv.m.get(mrPoolPendingKey('evt-wal-sync'));
    expect(pendingRaw).toBeTruthy();
    expect(JSON.parse(pendingRaw).symbol).toBe('WALUSDT');
  });

  // ПАРАЛЕЛИЗАЦИЯ ПО СИМВОЛ (24.12.2026, собственик - "задължително
  // отстраняваме установения проблем с предаването/приемането, ако е
  // потвърден" - потвърден с реални данни от publичния clone на
  // migration-radar: постоянен outbox backlog от 16-39 необработени
  // събития ВСЕКИ час, "0 TimeoutError" заради ПОСЛЕДОВАТЕЛНАТА обработка
  // тук, с 2-8+ KV операции на събитие). Тестовете потвърждават, че
  // group-базираната Promise.all обработка НЕ променя изхода спрямо
  // предишната чисто последователна логика - само concurrency.
  it('batch с 3 РАЗЛИЧНИ символа - всички обработени коректно (received/accepted/queued), независимо от паралелната обработка по символ', async () => {
    const kv = makeKv();
    const events = [
      sampleEvent({ id: 'evt-multi-1', symbols: { binance_usdm: 'AAAUSDT' } }),
      sampleEvent({ id: 'evt-multi-2', symbols: { binance_usdm: 'BBBUSDT' } }),
      sampleEvent({ id: 'evt-multi-3', symbols: { binance_usdm: 'CCCUSDT' } }),
    ];
    const req = await signedRequest({}, { schema: 'mr-event-0.1', events });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ received: 3, accepted: 3, queued: 3 });
    for (const sym of ['AAAUSDT', 'BBBUSDT', 'CCCUSDT']) {
      const raw = kv.m.get(mrPoolPendingKey(`evt-multi-${{ AAAUSDT: 1, BBBUSDT: 2, CCCUSDT: 3 }[sym]}`));
      expect(JSON.parse(raw).symbol).toBe(sym);
    }
  });
  it('batch с 2 събития за СЪЩИЯ символ - и двете обработени (без изгубено/дублирано събитие от групирането), всяко със собствен mrevent: запис', async () => {
    const kv = makeKv();
    const events = [
      sampleEvent({ id: 'evt-same-sym-1', symbols: { binance_usdm: 'DUPUSDT' } }),
      sampleEvent({ id: 'evt-same-sym-2', symbols: { binance_usdm: 'DUPUSDT' } }),
    ];
    const req = await signedRequest({}, { schema: 'mr-event-0.1', events });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    const body = await res.json();
    expect(body.received).toBe(2);
    expect(kv.m.has('mrevent:evt-same-sym-1')).toBe(true);
    expect(kv.m.has('mrevent:evt-same-sym-2')).toBe(true);
  });
  it('невалидни събития (без symbols/priority) не блокират обработката на валидните в същия batch', async () => {
    const kv = makeKv();
    const events = [
      { schema: 'mr-event-0.1', id: 'evt-invalid' }, // isValidMrEvent -> false
      sampleEvent({ id: 'evt-valid', symbols: { binance_usdm: 'VALIDUSDT' } }),
    ];
    const req = await signedRequest({}, { schema: 'mr-event-0.1', events });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    const body = await res.json();
    expect(body).toEqual({ received: 2, accepted: 1, queued: 1 });
  });

  // FASTLOOK СИНХРОНЕН FIX (18.12.2026 - собственикът проследи конкретен
  // кандидат от приемане до опит за запис: 0 от 9 нови mrfastlook: записа
  // след предишната "поредност" корекция от 17.12.2026). 4 емпирично
  // проверени и отхвърлени хипотези на живия Cloudflare edge (бавен relay,
  // споделен CPU/wall-time бюджет с admitMrCandidatesAndAnalyze, изчерпан
  // бюджет от дълъг синхронен преамбюл, конкурентен pileup) - във всички
  // случаи runMrFastLook завършва надеждно В ИЗОЛАЦИЯ. Единствената останала
  // разлика от реалния webhook път: ctx.waitUntil разширението не завършва
  // надеждно точно за тая инвокация. Фикс - СЪЩИЯТ принцип като
  // writeMrPoolPending по-горе (синхронен await, не само ctx.waitUntil),
  // bounded с Promise.race(8s) - runMrFastLook СТАРТИРА и СЕ IZчаква преди
  // отговора, ctx.waitUntil остава само safety-net за рядкия бавен случай.
  // Тестът симулира ТОЧНО "ctx.waitUntil никога не изпълнява/await-ва
  // promise-а" (CPU лимит/eviction, огледално на WAL теста по-горе) - и
  // потвърждава, че mrfastlook: записът пак е там ВЕДНАГА след worker.fetch()
  // да се върне, благодарение на синхронния await в самия handler, не на
  // ctx.waitUntil.
  it('mrfastlook: записът е durable СИНХРОННО дори ctx.waitUntil никога да не изпълни runMrFastLook (CPU лимит/eviction симулация, 18.12.2026 фикс)', async () => {
    const kv = makeKv();
    const klines = (() => {
      const rows = [];
      for (let i = 20; i >= 1; i--) {
        const t = Date.now() - i * 900000;
        rows.push([t, '100', '101', '99', '100.5', '1000', t + 899999, '100000', 50, '500', '50000', '0']);
      }
      return rows;
    })();
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/klines')) return new Response(JSON.stringify(klines), { status: 200 });
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
    const deferredPromises = [];
    const ctx = { waitUntil(p) { deferredPromises.push(p); /* НИКОГА не await-ваме/изпълняваме - симулира eviction */ } };
    const req = await signedRequest({}, { schema: 'mr-event-0.1', events: [sampleEvent({ id: 'evt-fastlook-sync', symbols: { binance_usdm: 'FLSYNCUSDT' } })] });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ received: 1, accepted: 1, queued: 1 });
    // mrfastlook: записът е ВЕЧЕ там, независимо че ctx.waitUntil promise-ите никога не са изпълнени/await-нати.
    const record = await loadMrFastLook({ ALERT_STATE: kv }, 'evt-fastlook-sync');
    expect(record).toBeTruthy();
    expect(record.status).toBe('ok');
  });

  // Safety-net - runMrFastLook СЪЩО е регистриран с ctx.waitUntil (не само
  // синхронно await-нат), за да довърши в рядкия случай, в който Promise.race
  // изтече преди klines отговора.
  it('wiring - runMrFastLook е регистриран И с ctx.waitUntil (safety net), И синхронно await-нат (Promise.race) ПРЕДИ отговора', () => {
    const idx = workerSrc.indexOf('const fastLookPromise = runMrFastLook(env, admitted, now)');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 500);
    expect(block).toContain('const fastLookPromise = runMrFastLook(env, admitted, now)');
    expect(block).toContain('ctx.waitUntil(fastLookPromise);');
    expect(block).toContain('await Promise.race([fastLookPromise, sleep(2500)]);');
    const raceIdx = block.indexOf('await Promise.race([fastLookPromise, sleep(2500)]);');
    const returnIdx = workerSrc.indexOf('return json({ received, accepted, queued });', idx);
    expect(raceIdx).toBeGreaterThan(-1);
    expect(returnIdx).toBeGreaterThan(idx + raceIdx);
  });
});

describe('(D2) SYMBOL INDEX (2026-12-03 - реална находка: /mr-episodes?symbol=... връщаше 0/непълни резултати за CKB/GRVT/VANA заради truncated:true scan, след като mrepisode: записите надвишиха MAX_KEYS_SCANNED=500)', () => {
  it('appendMrEpisodeSymbolIndex - създава нов индекс, dedup, FIFO капацитет', async () => {
    const kv = makeKv();
    await appendMrEpisodeSymbolIndex({ ALERT_STATE: kv }, 'CKBUSDT', 'ev-1');
    await appendMrEpisodeSymbolIndex({ ALERT_STATE: kv }, 'CKBUSDT', 'ev-2');
    await appendMrEpisodeSymbolIndex({ ALERT_STATE: kv }, 'CKBUSDT', 'ev-1'); // дублиран - игнорира се
    const list = JSON.parse(kv.m.get(mrEpisodeSymbolIndexKey('CKBUSDT')));
    expect(list).toEqual(['ev-1', 'ev-2']);
  });

  it('appendMrEpisodeSymbolIndex - при надвишен капацитет, най-старите отпадат първи (FIFO)', async () => {
    const kv = makeKv();
    for (let i = 0; i < MR_EPISODE_SYMBOL_INDEX_MAX + 5; i++) {
      await appendMrEpisodeSymbolIndex({ ALERT_STATE: kv }, 'THEUSDT', `ev-${i}`);
    }
    const list = JSON.parse(kv.m.get(mrEpisodeSymbolIndexKey('THEUSDT')));
    expect(list).toHaveLength(MR_EPISODE_SYMBOL_INDEX_MAX);
    expect(list[0]).toBe('ev-5'); // първите 5 (ev-0..ev-4) отпаднали
    expect(list[list.length - 1]).toBe(`ev-${MR_EPISODE_SYMBOL_INDEX_MAX + 4}`);
  });

  it('loadMrEpisodesBySymbol - връща пълните записи по индекса, тихо прескача изтрити', async () => {
    const kv = makeKv({
      'mrepisode:ev-1': JSON.stringify({ id: 'ev-1', symbol: 'CKBUSDT' }),
      'mrsymidx:CKBUSDT': JSON.stringify(['ev-1', 'ev-ghost']),
    });
    const episodes = await loadMrEpisodesBySymbol({ ALERT_STATE: kv }, 'CKBUSDT');
    expect(episodes).toHaveLength(1);
    expect(episodes[0].id).toBe('ev-1');
  });

  it('loadMrEpisodesBySymbol - без ALERT_STATE/символ -> []', async () => {
    expect(await loadMrEpisodesBySymbol({}, 'X')).toEqual([]);
    expect(await loadMrEpisodesBySymbol({ ALERT_STATE: makeKv() }, null)).toEqual([]);
  });

  it('processMrCandidateEvent - новоприет кандидат автоматично влиза в symbol index-а (точно CKB/GRVT/VANA сценарият)', async () => {
    const kv = makeKv();
    const event = sampleEvent({ id: 'ckb-ev-1', symbols: { binance_usdm: 'CKBUSDT' } });
    const result = await processMrCandidateEvent({ ALERT_STATE: kv }, event, 1000);
    expect(result.status).toBe('accepted');
    const indexed = await loadMrEpisodesBySymbol({ ALERT_STATE: kv }, 'CKBUSDT');
    expect(indexed).toHaveLength(1);
    expect(indexed[0].id).toBe('ckb-ev-1');
  });

  it('runMrPoolAnalysis - REWATCH child епизод също влиза в symbol index-а', async () => {
    const member = {
      id: 'orig-1', symbol: 'CKBUSDT', active: true, nextCheckAt: 999,
      enteredAt: 1000, everHadSetup: false, everHadEntry: false,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastPrice: 1000,
      weakStreak: 0, setupInvalidatedCount: 0, priority: 2, kind: 'anomaly',
    };
    const kv = makeKv({
      mrpool: JSON.stringify([member]),
      'mrepisode:orig-1': JSON.stringify({
        id: 'orig-1', symbol: 'CKBUSDT', coin: null, base: null, kind: 'anomaly', level: 'anomaly', priority: 2, signs: [],
        mr: { first_sign: null, detected: 1, sent: 2, price: 100, score: 3 },
        ss: { received: 1, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
        already_in: null, status: 'queued', exitReason: null, exitedAt: null,
      }),
    });
    Date.now = () => 2000000;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/klines')) return new Response(JSON.stringify(Array.from({ length: 60 }, (_, i) => [i, '100', '100', '100', '100', '1', i, '1', 1, '1', '1', '0'])), { status: 200 });
      return new Response('{}', { status: 503 });
    };
    // Форсираме no_chase изход - далеч от firstAnalysisPrice спрямо малък ATR.
    member.lastPrice = 1000;
    await runMrPoolAnalysis({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, 2000000);
    // Ако е квалифицирал за rewatch, child епизодът (orig-1_rewatch) трябва
    // да е влязъл в symbol index-а - оригиналът беше seed-нат директно в KV
    // (не през processMrCandidateEvent), затова не е предварително индексиран.
    const ep = JSON.parse(kv.m.get('mrepisode:orig-1'));
    if (ep.rewatchChildId) {
      const indexed = await loadMrEpisodesBySymbol({ ALERT_STATE: kv }, 'CKBUSDT');
      expect(indexed.some(e => e.id === ep.rewatchChildId)).toBe(true);
    }
  });

  it('runMrPoolAnalysis - СТАТУС МОНОТОННОСТ (2026-12-04, находка на MR RADAR одитиращия fork - FIGHT епизод с реален ENTRY бе презаписан на status=exited/exitReason=weak_streak СЛЕД ENTRY) - вече mature член, който по-късно weak_streak-не, НЕ презаписва status/exitReason/experimental - само отделно poolExitedAt/poolExitReason', async () => {
    const member = {
      id: 'mature-1', symbol: 'FIGHTUSDT', active: true, nextCheckAt: 999,
      enteredAt: 1000, everHadSetup: true, everHadEntry: true,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastPrice: 100,
      weakStreak: MR_WEAK_STREAK_LIMIT - 1, setupInvalidatedCount: 0, priority: 2, kind: 'anomaly',
    };
    const kv = makeKv({
      mrpool: JSON.stringify([member]),
      'mrepisode:mature-1': JSON.stringify({
        id: 'mature-1', symbol: 'FIGHTUSDT', coin: null, base: null, kind: 'anomaly', level: 'anomaly', priority: 2, signs: [],
        mr: { first_sign: null, detected: 1, sent: 2, price: 100, score: 3 },
        ss: {
          received: 1, first_analysis: 1,
          setup: { at: 1, price: 100, direction: 'short', mode: 'trend_continuation' },
          armed: { at: 1, price: 100, direction: 'short', mode: 'trend_continuation' },
          entry: { at: 1, price: 100, direction: 'short', mode: 'trend_continuation' },
          signal_sent: 1, vetoCount: 0, lastVeto: null,
        },
        already_in: null, status: 'mature', exitReason: null, exitedAt: null,
        experimental: { marker: 'already-computed-R:R-0.13' },
      }),
    });
    Date.now = () => 2000000;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/klines')) return new Response(JSON.stringify(Array.from({ length: 60 }, (_, i) => [i, '100', '100', '100', '100', '1', i, '1', 1, '1', '1', '0'])), { status: 200 });
      return new Response('{}', { status: 503 });
    };
    await runMrPoolAnalysis({ ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, 2000000);
    const ep = JSON.parse(kv.m.get('mrepisode:mature-1'));
    expect(ep.status).toBe('mature'); // НЕ се връща назад на 'exited'
    expect(ep.exitReason).toBeNull(); // каноничният exitReason остава непипнат
    expect(ep.exitedAt).toBeNull();
    expect(ep.experimental).toEqual({ marker: 'already-computed-R:R-0.13' }); // непипнато
    expect(ep.poolExitedAt).toBe(2000000); // нов, отделен observability маркер
    expect(ep.poolExitReason).toBe('weak_streak');
    // членът действително е напуснал mrpool (computeMrPoolUpdate поведението си остава непипнато)
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'mature-1')).toBeUndefined();
  });

  it('runMrPoolAnalysis - структурна проверка: poolExitedAt guard-ът пази от презаписване при повторни тикове (идемпотентност)', () => {
    const idx = workerSrc.indexOf("if (episode.status === 'mature')");
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 300);
    expect(block).toContain('if (episode.poolExitedAt == null) {');
  });
});

describe('(D3) POST /mr-episode-index-backfill - еднократна поддръжка за ИСТОРИЧЕСКИ епизоди отпреди symbol index-а', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-episode-index-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });

  it('индексира ВСИЧКИ съществуващи mrepisode: записи на една страница, done:true', async () => {
    const kv = makeKv({
      'mrepisode:ckb-1': JSON.stringify({ id: 'ckb-1', symbol: 'CKBUSDT' }),
      'mrepisode:grvt-1': JSON.stringify({ id: 'grvt-1', symbol: 'GRVTUSDT' }),
      'mrsymidx:UNRELATED': JSON.stringify(['x']), // различен префикс - НЕ трябва да се докосва/брои
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(2);
    expect(body.indexed).toBe(2);
    expect(body.done).toBe(true);
    expect(body.nextCursor).toBeNull();
    const ckbIndex = await loadMrEpisodesBySymbol({ ALERT_STATE: kv }, 'CKBUSDT');
    expect(ckbIndex).toHaveLength(1);
    expect(ckbIndex[0].id).toBe('ckb-1');
  });

  it('повтаря се безопасно (dedup в appendMrEpisodeSymbolIndex) - НЕ дублира при втори проход', async () => {
    const kv = makeKv({ 'mrepisode:ckb-1': JSON.stringify({ id: 'ckb-1', symbol: 'CKBUSDT' }) });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const ckbIndex = await loadMrEpisodesBySymbol({ ALERT_STATE: kv }, 'CKBUSDT');
    expect(ckbIndex).toHaveLength(1);
  });

  it('пагинира с cursor, когато страницата не е пълна (симулирано с limit в mock-а)', async () => {
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'AUSDT' }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'BUSDT' }),
    });
    const realList = kv.list.bind(kv);
    kv.list = (opts) => realList({ ...opts, limit: 1 }); // форсира множество страници
    const res1 = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});

describe('POST /mr-episode-status-regression-fix-backfill - еднократна поправка на ИСТОРИЧЕСКИ записи (2026-12-04, находка на ретроспективния fork - PR #225 фиксът не беше ретроактивен)', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-episode-status-regression-fix-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('ss.entry съществува, но status!=mature (FIGHT/VANA сигнатура) -> възстановява mature, премества стария exitReason/exitedAt в poolExitedAt/poolExitReason', async () => {
    const kv = makeKv({
      'mrepisode:fight-1': JSON.stringify({
        id: 'fight-1', symbol: 'FIGHTUSDT', status: 'exited', exitReason: 'weak_streak', exitedAt: 999,
        experimental: { marker: 'keep-me' },
        ss: { entry: { at: 1, price: 100, direction: 'short' } },
      }),
    });
    const res = await call('?token=tok&dryRun=false', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dryRun).toBe(false);
    expect(body.processed).toBe(1);
    expect(body.corrected).toBe(1);
    expect(body.affectedIds).toEqual(['fight-1']);
    const saved = JSON.parse(kv.m.get('mrepisode:fight-1'));
    expect(saved.status).toBe('mature');
    expect(saved.exitReason).toBeNull();
    expect(saved.exitedAt).toBeNull();
    expect(saved.poolExitedAt).toBe(999); // старият exitedAt - преместен, не изфабрикуван
    expect(saved.poolExitReason).toBe('weak_streak');
    expect(saved.experimental).toEqual({ marker: 'keep-me' }); // непипнато
  });
  it('вече има poolExitedAt (напр. от друг backfill) -> НЕ се презаписва', async () => {
    const kv = makeKv({
      'mrepisode:x-1': JSON.stringify({
        id: 'x-1', symbol: 'XUSDT', status: 'exited', exitReason: 'max_age', exitedAt: 999,
        poolExitedAt: 500, poolExitReason: 'dedup_cleanup',
        ss: { entry: { at: 1, price: 1, direction: 'long' } },
      }),
    });
    await call('?token=tok&dryRun=false', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const saved = JSON.parse(kv.m.get('mrepisode:x-1'));
    expect(saved.poolExitedAt).toBe(500); // непроменен
    expect(saved.poolExitReason).toBe('dedup_cleanup'); // непроменен
    expect(saved.status).toBe('mature'); // статусът все пак се възстановява
  });
  it('status вече е mature -> непипнато, не се брои като засегнато', async () => {
    const kv = makeKv({
      'mrepisode:ok-1': JSON.stringify({ id: 'ok-1', symbol: 'OKUSDT', status: 'mature', ss: { entry: { at: 1, price: 1 } } }),
    });
    const res = await call('?token=tok&dryRun=false', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.corrected).toBe(0);
    expect(body.affectedIds).toEqual([]);
  });
  it('без ss.entry (никога не е узрял) -> прескача се, дори status=exited', async () => {
    const kv = makeKv({
      'mrepisode:q-1': JSON.stringify({ id: 'q-1', symbol: 'QUSDT', status: 'exited', exitReason: 'no_chase', exitedAt: 1, ss: { entry: null } }),
    });
    const res = await call('?token=tok&dryRun=false', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.corrected).toBe(0);
    const saved = JSON.parse(kv.m.get('mrepisode:q-1'));
    expect(saved.status).toBe('exited'); // непроменен - легитимен pre-entry изход
  });
  it('по подразбиране dryRun:true - докладва, но НЕ пише', async () => {
    const kv = makeKv({
      'mrepisode:fight-1': JSON.stringify({ id: 'fight-1', symbol: 'FIGHTUSDT', status: 'exited', exitReason: 'weak_streak', exitedAt: 999, ss: { entry: { at: 1 } } }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.corrected).toBe(1);
    const saved = JSON.parse(kv.m.get('mrepisode:fight-1'));
    expect(saved.status).toBe('exited'); // непроменено - dry run
  });
  it('пагинира с cursor, когато страницата не е пълна', async () => {
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'AUSDT', status: 'exited', exitReason: 'weak_streak', ss: { entry: { at: 1 } } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'BUSDT', status: 'queued', ss: { entry: null } }),
    });
    const realList = kv.list.bind(kv);
    kv.list = (opts) => realList({ ...opts, limit: 1 });
    const res1 = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});

describe('POST /mr-episode-armed-setup-fix-backfill - еднократна поправка на ИСТОРИЧЕСКИ записи (2026-12-04, BILL SHORT казус) - без да измисля липсващи timestamps, само нулира доказано грешното поле', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-episode-armed-setup-fix-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('armed.at > entry.at -> нулира armed, увеличава armedCorrected', async () => {
    const kv = makeKv({
      'mrepisode:bill-1': JSON.stringify({
        id: 'bill-1', symbol: 'BILLUSDT',
        ss: {
          setup: { at: 100, price: 1, direction: 'short' },
          armed: { at: 900, price: 1, direction: 'short' }, // СЛЕД entry
          entry: { at: 500, price: 1, direction: 'short' },
        },
      }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(1);
    expect(body.armedCorrected).toBe(1);
    expect(body.setupCorrected).toBe(0);
    expect(body.affectedIds).toEqual(['bill-1']);
    const saved = JSON.parse(kv.m.get('mrepisode:bill-1'));
    expect(saved.ss.armed).toBeNull(); // нулиран, НЕ фабрикуван нов timestamp
    expect(saved.ss.setup).toEqual({ at: 100, price: 1, direction: 'short' }); // непипнат - бил е ПРЕДИ entry
    expect(saved.ss.entry).toEqual({ at: 500, price: 1, direction: 'short' }); // непипнат
  });
  it('setup.at > entry.at -> нулира setup, увеличава setupCorrected', async () => {
    const kv = makeKv({
      'mrepisode:x-1': JSON.stringify({ id: 'x-1', symbol: 'XUSDT', ss: { setup: { at: 900 }, armed: null, entry: { at: 500 } } }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.setupCorrected).toBe(1);
    expect(JSON.parse(kv.m.get('mrepisode:x-1')).ss.setup).toBeNull();
  });
  it('armed.at <= entry.at (нормален, незасегнат случай) -> непипнато', async () => {
    const kv = makeKv({
      'mrepisode:ok-1': JSON.stringify({ id: 'ok-1', symbol: 'OKUSDT', ss: { setup: { at: 100 }, armed: { at: 300 }, entry: { at: 500 } } }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.armedCorrected).toBe(0);
    expect(body.setupCorrected).toBe(0);
    expect(body.affectedIds).toEqual([]);
    const saved = JSON.parse(kv.m.get('mrepisode:ok-1'));
    expect(saved.ss.armed).toEqual({ at: 300 });
  });
  it('без ss.entry (не узрял) -> изцяло прескача се, дори с привидно "обратен" armed/setup ред', async () => {
    const kv = makeKv({
      'mrepisode:q-1': JSON.stringify({ id: 'q-1', symbol: 'QUSDT', ss: { setup: { at: 900 }, armed: { at: 100 }, entry: null } }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.affectedIds).toEqual([]);
  });
  it('?dryRun=true - докладва засегнатите, но НЕ пише в KV', async () => {
    const kv = makeKv({
      'mrepisode:bill-1': JSON.stringify({ id: 'bill-1', symbol: 'BILLUSDT', ss: { setup: null, armed: { at: 900 }, entry: { at: 500 } } }),
    });
    const res = await call('?token=tok&dryRun=true', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.armedCorrected).toBe(1);
    expect(body.affectedIds).toEqual(['bill-1']);
    const saved = JSON.parse(kv.m.get('mrepisode:bill-1'));
    expect(saved.ss.armed).toEqual({ at: 900 }); // НЕПРОМЕНЕН - dry run
  });
  it('пагинира с cursor, когато страницата не е пълна', async () => {
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'AUSDT', ss: { entry: null } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'BUSDT', ss: { entry: null } }),
    });
    const realList = kv.list.bind(kv);
    kv.list = (opts) => realList({ ...opts, limit: 1 });
    const res1 = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});

describe('planMrPoolDedupCleanup + POST /mr-pool-dedup-cleanup (2026-12-04, т.1 от директивата - еднократно почистване на старите дубликати ОТПРЕДИ PR #224)', () => {
  it('два pre-entry членове на СЪЩИЯ символ - пазим по-напред-ARMED-ия, премахваме другия', async () => {
    const pool = [
      { id: 'a', symbol: 'LYNUSDT', everHadEntry: false, lastCheckedAt: 1000 },
      { id: 'b', symbol: 'LYNUSDT', everHadEntry: false, lastCheckedAt: 2000 },
    ];
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'LYNUSDT', ss: { setup: { at: 1 }, armed: { at: 2 }, entry: null } }), // ARMED
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'LYNUSDT', ss: { setup: { at: 1 }, armed: null, entry: null } }), // само SETUP, по-нова
    });
    const { toRemove, groups } = await planMrPoolDedupCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([{ id: 'b', symbol: 'LYNUSDT', keptId: 'a', reason: 'duplicate_pre_entry' }]);
    expect(groups).toEqual([{ symbol: 'LYNUSDT', kept: 'a', removed: ['b'], independent: false }]);
  });
  it('два mature членове, СЪЩА посока и близка цена (<1%) - дубликат, пазим по-скоро проверения', async () => {
    const pool = [
      { id: 'a', symbol: 'HYPERUSDT', everHadEntry: true, lastCheckedAt: 1000 },
      { id: 'b', symbol: 'HYPERUSDT', everHadEntry: true, lastCheckedAt: 5000 },
    ];
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'HYPERUSDT', status: 'mature', ss: { entry: { at: 1, price: 100, direction: 'short' } } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'HYPERUSDT', status: 'mature', ss: { entry: { at: 2, price: 100.5, direction: 'short' } } }), // 0.5% разлика - в толеранса
    });
    const { toRemove, groups } = await planMrPoolDedupCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([{ id: 'a', symbol: 'HYPERUSDT', keptId: 'b', reason: 'duplicate_mature_same_signal' }]);
    expect(groups).toEqual([{ symbol: 'HYPERUSDT', kept: 'b', removed: ['a'], independent: false }]);
  });
  it('два mature членове, РАЗЛИЧНА посока - НЕЗАВИСИМИ, нищо не се премахва', async () => {
    const pool = [
      { id: 'a', symbol: 'XUSDT', everHadEntry: true },
      { id: 'b', symbol: 'XUSDT', everHadEntry: true },
    ];
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'XUSDT', status: 'mature', ss: { entry: { at: 1, price: 100, direction: 'long' } } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'XUSDT', status: 'mature', ss: { entry: { at: 2, price: 100, direction: 'short' } } }),
    });
    const { toRemove, groups } = await planMrPoolDedupCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([]);
    expect(groups.sort((g1, g2) => g1.kept.localeCompare(g2.kept))).toEqual([
      { symbol: 'XUSDT', kept: 'a', removed: [], independent: true },
      { symbol: 'XUSDT', kept: 'b', removed: [], independent: true },
    ]);
  });
  it('два mature членове, СЪЩА посока, НО ЦЕНАТА се различава над толеранса - НЕЗАВИСИМИ', async () => {
    const pool = [{ id: 'a', symbol: 'YUSDT', everHadEntry: true }, { id: 'b', symbol: 'YUSDT', everHadEntry: true }];
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'YUSDT', status: 'mature', ss: { entry: { at: 1, price: 100, direction: 'long' } } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'YUSDT', status: 'mature', ss: { entry: { at: 2, price: 110, direction: 'long' } } }), // 10% разлика
    });
    const { toRemove } = await planMrPoolDedupCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([]);
  });
  it('смесена група (1 mature + 1 pre-entry на същия символ) - пазим mature-ия ("полезното наблюдение след ENTRY")', async () => {
    const pool = [{ id: 'a', symbol: 'ZUSDT', everHadEntry: true }, { id: 'b', symbol: 'ZUSDT', everHadEntry: false }];
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'ZUSDT', status: 'mature', ss: { entry: { at: 1, price: 100, direction: 'long' } } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'ZUSDT', status: 'queued', ss: { entry: null } }),
    });
    const { toRemove } = await planMrPoolDedupCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([{ id: 'b', symbol: 'ZUSDT', keptId: 'a', reason: 'superseded_by_mature' }]);
  });
  it('по 1 член на символ - без дубликати, групи:[]', async () => {
    const pool = [{ id: 'a', symbol: 'ONLYUSDT', everHadEntry: false }];
    const kv = makeKv({ 'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'ONLYUSDT', ss: { entry: null } }) });
    const { toRemove, groups } = await planMrPoolDedupCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([]);
    expect(groups).toEqual([]);
  });

  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-pool-dedup-cleanup${qs}`, { method: 'POST' }), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('по подразбиране dryRun:true - НЕ пипа mrpool/mrepisode, връща плана', async () => {
    const pool = [{ id: 'a', symbol: 'LYNUSDT', everHadEntry: false }, { id: 'b', symbol: 'LYNUSDT', everHadEntry: false }];
    const kv = makeKv({
      mrpool: JSON.stringify(pool),
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'LYNUSDT', ss: { entry: null } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'LYNUSDT', ss: { entry: null } }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.removedCount).toBe(1);
    expect(JSON.parse(kv.m.get('mrpool'))).toHaveLength(2); // непипнато
  });
  it('?dryRun=false - реално премахва от mrpool, mature епизод пази status/experimental, задава poolExitedAt/poolExitReason', async () => {
    const pool = [
      { id: 'a', symbol: 'HYPERUSDT', everHadEntry: true, lastCheckedAt: 2000 },
      { id: 'b', symbol: 'HYPERUSDT', everHadEntry: true, lastCheckedAt: 1000 },
      { id: 'c', symbol: 'OTHERUSDT', everHadEntry: false },
    ];
    const kv = makeKv({
      mrpool: JSON.stringify(pool),
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'HYPERUSDT', status: 'mature', experimental: { marker: 'keep-me' }, ss: { entry: { at: 1, price: 100, direction: 'long' } } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'HYPERUSDT', status: 'mature', experimental: { marker: 'loser' }, ss: { entry: { at: 2, price: 100, direction: 'long' } } }),
      'mrepisode:c': JSON.stringify({ id: 'c', symbol: 'OTHERUSDT', status: 'queued', ss: { entry: null } }),
    });
    const res = await call('?token=tok&dryRun=false', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.dryRun).toBe(false);
    expect(body.removedCount).toBe(1);
    const newPool = JSON.parse(kv.m.get('mrpool'));
    expect(newPool.map(m => m.id).sort()).toEqual(['a', 'c']); // b премахнат, a и c останали
    const epB = JSON.parse(kv.m.get('mrepisode:b'));
    expect(epB.status).toBe('mature'); // НЕПРОМЕНЕН - никога не регресира
    expect(epB.experimental).toEqual({ marker: 'loser' }); // непипнато
    expect(epB.poolExitedAt).toBeTypeOf('number');
    expect(epB.poolExitReason).toBe('dedup_cleanup');
    const epA = JSON.parse(kv.m.get('mrepisode:a'));
    expect(epA.poolExitedAt).toBeUndefined(); // останал в пула - не пипнат
  });
  it('?dryRun=false - премахнат PRE-ENTRY епизод получава обичайния status=exited/exitReason=dedup_cleanup (НЕ отключва REWATCH)', async () => {
    const pool = [{ id: 'a', symbol: 'ZUSDT', everHadEntry: true }, { id: 'b', symbol: 'ZUSDT', everHadEntry: false }];
    const kv = makeKv({
      mrpool: JSON.stringify(pool),
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'ZUSDT', status: 'mature', ss: { entry: { at: 1, price: 1, direction: 'long' } } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'ZUSDT', status: 'queued', ss: { entry: null } }),
    });
    await call('?token=tok&dryRun=false', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const epB = JSON.parse(kv.m.get('mrepisode:b'));
    expect(epB.status).toBe('exited');
    expect(epB.exitReason).toBe('dedup_cleanup');
    expect(kv.m.has('mrrewatch')).toBe(false); // нищо не е влязло в REWATCH
  });
});

describe('planMrPoolRewatchDuplicateCleanup + POST /mr-pool-rewatch-cleanup (17.12.2026, одобрен приоритетен REWATCH фикс - еднократно освобождаване на вече неправомерно заетите слотове от REWATCH верига)', () => {
  it('член на mrpool, чийто episode носи rewatchOf != null - маркира се за премахване, независимо от locked/active/everHadEntry', async () => {
    const pool = [
      { id: 'cf796df79b8df432be83_rewatch_rewatch', symbol: 'TSTUSDT', active: true, locked: true, everHadEntry: true },
    ];
    const kv = makeKv({
      'mrepisode:cf796df79b8df432be83_rewatch_rewatch': JSON.stringify({ id: 'cf796df79b8df432be83_rewatch_rewatch', symbol: 'TSTUSDT', rewatchOf: 'cf796df79b8df432be83_rewatch', status: 'exited', exitReason: 'weak_streak' }),
    });
    const { toRemove } = await planMrPoolRewatchDuplicateCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([{ id: 'cf796df79b8df432be83_rewatch_rewatch', symbol: 'TSTUSDT', rewatchOf: 'cf796df79b8df432be83_rewatch', reason: 'rewatch_orphan_duplicate' }]);
  });
  it('истински, директно приет член (rewatchOf == null) - НЕ се пипа, дори за същия символ', async () => {
    const pool = [
      { id: 'real-1', symbol: 'TSTUSDT', active: true },
      { id: 'cf796df79b8df432be83_rewatch', symbol: 'TSTUSDT', active: true },
    ];
    const kv = makeKv({
      'mrepisode:real-1': JSON.stringify({ id: 'real-1', symbol: 'TSTUSDT', status: 'queued' }), // без rewatchOf
      'mrepisode:cf796df79b8df432be83_rewatch': JSON.stringify({ id: 'cf796df79b8df432be83_rewatch', symbol: 'TSTUSDT', rewatchOf: 'cf796df79b8df432be83' }),
    });
    const { toRemove } = await planMrPoolRewatchDuplicateCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([{ id: 'cf796df79b8df432be83_rewatch', symbol: 'TSTUSDT', rewatchOf: 'cf796df79b8df432be83', reason: 'rewatch_orphan_duplicate' }]);
  });
  it('без mrpool членове с rewatchOf - toRemove:[]', async () => {
    const pool = [{ id: 'a', symbol: 'AUSDT' }];
    const kv = makeKv({ 'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'AUSDT', status: 'queued' }) });
    const { toRemove } = await planMrPoolRewatchDuplicateCleanup({ ALERT_STATE: kv }, pool);
    expect(toRemove).toEqual([]);
  });

  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-pool-rewatch-cleanup${qs}`, { method: 'POST' }), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('по подразбиране dryRun:true - НЕ пипа mrpool/mrepisode, връща плана', async () => {
    const pool = [{ id: 'cf796df79b8df432be83_rewatch', symbol: 'TSTUSDT' }];
    const kv = makeKv({
      mrpool: JSON.stringify(pool),
      'mrepisode:cf796df79b8df432be83_rewatch': JSON.stringify({ id: 'cf796df79b8df432be83_rewatch', symbol: 'TSTUSDT', rewatchOf: 'cf796df79b8df432be83', status: 'queued' }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.removedCount).toBe(1);
    expect(JSON.parse(kv.m.get('mrpool'))).toHaveLength(1); // непипнато
  });
  it('?dryRun=false - реално премахва rewatch-дубликатите от mrpool, запазва mature episode непроменен с poolExitedAt/poolExitReason, освобождава pre-entry с status=exited/exitReason=rewatch_orphan_cleanup, истинският член остава', async () => {
    const pool = [
      { id: 'real-1', symbol: 'OTHERUSDT', everHadEntry: false },
      { id: 'cf796df79b8df432be83_rewatch_rewatch_rewatch', symbol: 'TSTUSDT', everHadEntry: true, locked: true, active: true },
      { id: 'cf796df79b8df432be83_rewatch', symbol: 'TSTUSDT', everHadEntry: false, active: true },
    ];
    const kv = makeKv({
      mrpool: JSON.stringify(pool),
      'mrepisode:real-1': JSON.stringify({ id: 'real-1', symbol: 'OTHERUSDT', status: 'queued' }),
      'mrepisode:cf796df79b8df432be83_rewatch_rewatch_rewatch': JSON.stringify({ id: 'cf796df79b8df432be83_rewatch_rewatch_rewatch', symbol: 'TSTUSDT', rewatchOf: 'cf796df79b8df432be83_rewatch_rewatch', status: 'mature', experimental: { marker: 'keep-me' } }),
      'mrepisode:cf796df79b8df432be83_rewatch': JSON.stringify({ id: 'cf796df79b8df432be83_rewatch', symbol: 'TSTUSDT', rewatchOf: 'cf796df79b8df432be83', status: 'queued' }),
    });
    const res = await call('?token=tok&dryRun=false', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.dryRun).toBe(false);
    expect(body.removedCount).toBe(2);
    const newPool = JSON.parse(kv.m.get('mrpool'));
    expect(newPool.map(m => m.id)).toEqual(['real-1']); // двата rewatch-дубликата премахнати, истинският остава
    const matureEp = JSON.parse(kv.m.get('mrepisode:cf796df79b8df432be83_rewatch_rewatch_rewatch'));
    expect(matureEp.status).toBe('mature'); // НЕПРОМЕНЕН - никога не регресира
    expect(matureEp.experimental).toEqual({ marker: 'keep-me' }); // непипнато
    expect(matureEp.poolExitedAt).toBeTypeOf('number');
    expect(matureEp.poolExitReason).toBe('rewatch_orphan_cleanup');
    const preEntryEp = JSON.parse(kv.m.get('mrepisode:cf796df79b8df432be83_rewatch'));
    expect(preEntryEp.status).toBe('exited');
    expect(preEntryEp.exitReason).toBe('rewatch_orphan_cleanup');
    const realEp = JSON.parse(kv.m.get('mrepisode:real-1'));
    expect(realEp.poolExitedAt).toBeUndefined(); // останал в пула - не пипнат
    expect(realEp.status).toBe('queued'); // непипнат
  });
});

describe('RECENT FLUSH SHADOW (2026-12-04, pattern-mining находка - flush таг е единствения validated силен предиктор, 69.6%/77.8% win @ 4-6ч, n=120) - чисто observability, НЕ пипа ранкинга', () => {
  it('buildRecentFlushBySymbol - намира най-скорошния flush в рамките на 6ч прозореца, игнорира по-стари', async () => {
    const now = 1796400000000;
    const indexKeys = ['tagoutcome:AUSDT:old:flush', 'tagoutcome:AUSDT:new:flush', 'tagoutcome:BUSDT:x:flush'];
    const kv = makeKv({
      [tagOutcomeTypeIndexKey('flush')]: JSON.stringify(indexKeys),
      'tagoutcome:AUSDT:old:flush': JSON.stringify({ symbol: 'AUSDT', type: 'flush', at: now - 7 * 3600000 }), // извън прозореца
      'tagoutcome:AUSDT:new:flush': JSON.stringify({ symbol: 'AUSDT', type: 'flush', at: now - 2 * 3600000 }), // в прозореца, по-скорошен
      'tagoutcome:BUSDT:x:flush': JSON.stringify({ symbol: 'BUSDT', type: 'flush', at: now - 5 * 3600000 }),
    });
    const bySymbol = await buildRecentFlushBySymbol({ ALERT_STATE: kv }, now);
    expect(bySymbol.get('AUSDT')).toBe(now - 2 * 3600000); // по-скорошният, не по-старият
    expect(bySymbol.get('BUSDT')).toBe(now - 5 * 3600000);
    expect(bySymbol.has('CUSDT')).toBe(false);
  });
  it('buildRecentFlushShadowSummary - разделя active/queued броячи', () => {
    const pool = [
      { active: true, recentFlushShadow: { at: 1 } },
      { active: false, recentFlushShadow: { at: 2 } },
      { active: true }, // без shadow - не се брои
    ];
    expect(buildRecentFlushShadowSummary(pool)).toEqual({ activeCount: 1, queuedCount: 1 });
  });
  it('runMrPoolAnalysis - wiring: член със скорошен flush на символа си получава recentFlushShadow, друг без флъш - не', async () => {
    const now = 1796400000000;
    const kv = makeKv({
      mrpool: JSON.stringify([
        { id: 'a', symbol: 'FLUSHEDUSDT', active: false, enteredAt: now, nextCheckAt: now + 1 }, // не active, няма due обработка
        { id: 'b', symbol: 'QUIETUSDT', active: false, enteredAt: now, nextCheckAt: now + 1 },
      ]),
      [tagOutcomeTypeIndexKey('flush')]: JSON.stringify(['tagoutcome:FLUSHEDUSDT:1:flush']),
      'tagoutcome:FLUSHEDUSDT:1:flush': JSON.stringify({ symbol: 'FLUSHEDUSDT', type: 'flush', at: now - 1 * 3600000 }),
    });
    await runMrPoolAnalysis({ ALERT_STATE: kv }, now);
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'a').recentFlushShadow).toEqual({ at: now - 1 * 3600000 });
    expect(pool.find(m => m.id === 'b').recentFlushShadow).toBeUndefined();
  });
  it('runMrPoolAnalysis - flush-ът остарява извън прозореца на следващ тик -> полето се маха (чист recompute, не accumulate)', async () => {
    const now = 1796400000000;
    const kv = makeKv({
      mrpool: JSON.stringify([
        { id: 'a', symbol: 'AGEDUSDT', active: false, enteredAt: now, nextCheckAt: now + 1, recentFlushShadow: { at: now - 7 * 3600000 } },
      ]),
      [tagOutcomeTypeIndexKey('flush')]: JSON.stringify(['tagoutcome:AGEDUSDT:1:flush']),
      'tagoutcome:AGEDUSDT:1:flush': JSON.stringify({ symbol: 'AGEDUSDT', type: 'flush', at: now - 7 * 3600000 }), // вече извън 6ч прозореца
    });
    await runMrPoolAnalysis({ ALERT_STATE: kv }, now);
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'a').recentFlushShadow).toBeUndefined();
  });
  it('/mr-pool - отразява recentFlushShadow агрегата в response-а, без да пипа active/queued', async () => {
    const now = 1796400000000;
    Date.now = () => now;
    const pool = [{ id: 'a', symbol: 'AUSDT', active: true, recentFlushShadow: { at: now - 1000 } }];
    const kv = makeKv({ mrpool: JSON.stringify(pool) });
    const res = await worker.fetch(new Request('https://w.mock/mr-pool?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.recentFlushShadow).toEqual({ activeCount: 1, queuedCount: 0 });
    expect(body.activeCount).toBe(1);
  });
});

describe('OI/PRICE CROSS SHADOW (2026-12-04, т.2 от директивата - "interpretOiPriceCross като допълнителен аналитичен контекст, симетрично за LONG/SHORT") - episode-ниво, пресмята се ВСЕКИ тик, чисто observability', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  function klines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      const base = 100 + Math.sin((limit - i) / 7) * 2 + (limit - i) * 0.003;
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
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 }); // OI/taker/funding/wall и т.н. - oiDeltaPct излиза null -> oiCross='unknown'
    };
  }

  it('structural - полето се пише ВЪТРЕ в if (episode) блока, ПРЕДИ ARMED/SETUP guard-а, от result.oiCross', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 18000); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine управленски известия (ЦЕЛЕВА поправка) изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) - margin
    expect(block).toContain("if (result.oiCross != null) {");
    expect(block).toContain("episode.oiPriceCrossShadow = { value: result.oiCross, at: now };");
  });

  it('scanSymbolSignals.oiCross се пренася в scanSymbolSignals-ия return (structural - виж market-forensics предшественика)', () => {
    const idx = workerSrc.indexOf('async function scanSymbolSignals(');
    expect(idx).toBeGreaterThan(-1);
    const retIdx = workerSrc.indexOf('oiCross,', idx);
    expect(retIdx).toBeGreaterThan(idx);
  });

  it('processMrPoolMember - episode получава oiPriceCrossShadow={value,at} при анализ (OI данни недостъпни в теста -> value="unknown", но полето присъства симетрично, без значение за посока)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-oicross', symbol: 'THEUSDT', priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    };
    await kv.put('mrepisode:evt-oicross', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-oicross' }), 'THEUSDT', FIXED_NOW)));
    await processMrPoolMember(env, member, FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-oicross'));
    expect(episode.oiPriceCrossShadow).toEqual({ value: 'unknown', at: FIXED_NOW });
  });

  it('processMrPoolMember - оставен queued (без setup/armed/entry) все пак получава oiPriceCrossShadow - видим още преди ENTRY (EVAA/BULLA-стил случаи)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-queued', symbol: 'QUEUEDUSDT', priority: 3, kind: 'anomaly', enteredAt: FIXED_NOW - 500000,
      active: true, lastScore: 0, lastPrice: 1, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: 1, firstAnalysisAtr1h: 0.01,
      lastCheckedAt: FIXED_NOW - 500000, nextCheckAt: FIXED_NOW,
    };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-queued' }), 'QUEUEDUSDT', FIXED_NOW - 500000);
    await kv.put('mrepisode:evt-queued', JSON.stringify(episode));
    await processMrPoolMember(env, member, FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-queued'));
    expect(saved.status).not.toBe('mature'); // никога не стигна до entry
    expect(saved.oiPriceCrossShadow).toEqual({ value: 'unknown', at: FIXED_NOW }); // пак видим - ЖИВ контекст, не само при ENTRY
  });

  it('processMrPoolMember - обновява oiPriceCrossShadow на СЛЕДВАЩ тик (recompute, не еднократен snapshot)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-recompute' }), 'THEUSDT', FIXED_NOW - 600000);
    episode.oiPriceCrossShadow = { value: 'long_continuation', at: FIXED_NOW - 600000 }; // предходен тик, друга стойност
    await kv.put('mrepisode:evt-recompute', JSON.stringify(episode));
    const member = {
      id: 'evt-recompute', symbol: 'THEUSDT', priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW - 600000,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastCheckedAt: FIXED_NOW - 600000, nextCheckAt: FIXED_NOW,
    };
    await processMrPoolMember(env, member, FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-recompute'));
    expect(saved.oiPriceCrossShadow).toEqual({ value: 'unknown', at: FIXED_NOW }); // презаписано на НОВИЯ тик, не остава старата стойност
  });
});

// REVERSE EXPERIMENTAL - ACTIVE PATH candleSource (27.12.2026, втори
// независим преглед на f51afa1, собственик - "Активният пул path НЕ
// записваше candleSource за REVERSE") - f51afa1 вече оправи ТОВА САМО за
// ORPHAN sweep-a (resolveOrphanEarlyEntryOutcome, виж reverseResolvedBefore
// там), но processMrPoolMember-ският ЖИВ active-path извикване на
// resolveReverseEarlyEntryOutcome никога не получи огледалния stamp,
// въпреки че ORIGINAL-ният съсед (earlyEntryOutcomeChangedLive) НА СЪЩОТО
// МЯСТО вече го прави. Тук - истинска интеграция през processMrPoolMember
// (не само чиста функция), за да хване реален регрес в самия wiring, не
// само в resolveReverseEarlyEntryOutcome/mapPriceSourceToCandleSource
// поотделно (и двете вече добре покрити другаде).
describe('REVERSE EXPERIMENTAL ACTIVE PATH candleSource (27.12.2026, втори независим преглед) - processMrPoolMember вече стъпква candleSource и върху REVERSE outcome, огледално на ORIGINAL', () => {
  const FIXED_NOW = 1_900_000_000_000;
  const STEP = 300000; // 5 мин, V2_CANDLE_SPAN_MS
  const ENTRY_IDX = 150; // в рамките на 200-свещовия 5m прозорец, достатъчно напред за continuity проверката
  const ENTRY_AT = FIXED_NOW - (200 - ENTRY_IDX) * STEP;
  const IV = { '5m': STEP, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  function otherIntervalKlines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      const base = 100 + Math.sin((limit - i) / 7) * 2;
      out.push([t, String(base), String(base * 1.004), String(base * 0.996), String(base * 1.001), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
    }
    return out;
  }
  // 200 плоски 5m свещи около 100, с ЕДНА пробивна свещ ДИРЕКТНО след входа
  // (ENTRY_IDX+1), чийто low (95.0) пробива structuralVariant.tp=96 за
  // REVERSE SHORT - ЧИСТ, еднозначен tp_reached (high 100.1 остава далеч под
  // sl=103, никаква двусмисленост в същата свещ).
  function fiveMinKlines() {
    const out = [];
    for (let j = 0; j < 200; j++) {
      const t = FIXED_NOW - (200 - j) * STEP;
      if (j === ENTRY_IDX + 1) {
        out.push([t, '100', '100.1', '95.0', '95.5', '1000', t + STEP - 1, '100000', 50, '500', '50000', '0']);
      } else {
        out.push([t, '100', '100.2', '99.8', '100', '1000', t + STEP - 1, '100000', 50, '500', '50000', '0']);
      }
    }
    return out;
  }
  function router() {
    return async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        const interval = u.searchParams.get('interval');
        const limit = Number(u.searchParams.get('limit'));
        const body = interval === '5m' ? fiveMinKlines() : otherIntervalKlines(interval, limit);
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (s.includes('telegram.org')) return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }
  function buildEpisode() {
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-reverse2a' }), 'REVTWOUSDT', ENTRY_AT);
    // ORIGINAL - далечни SL/TP (90/120), НИКОГА докоснати от пробивната
    // свещ (95-100.2) - остава 'active'/нерезолвиран, за да изолираме
    // проверката САМО върху REVERSE-ия stamp, без ORIGINAL странично ефект.
    episode.earlyEntry = {
      at: ENTRY_AT, direction: 'long', minutesSinceImpulseStart: 0, sl: 90, tp: 120, netRiskRewardRatio: 2,
      reverseExperimental: {
        originalOpportunityId: 'evt-reverse2a', id: 'reverse:evt-reverse2a', at: ENTRY_AT,
        originalDirection: 'long', reverseDirection: 'short', mechanism: 'a',
        reverseExecutableRefPrice: 100, reverseExecutionConfirmed: true, maxChase: null,
        mexcLivePriceSnapshot: null,
        // mirror (2a) нарочно невалиден/null SL/TP - resolveReverseEarlyEntryOutcome
        // честно го прескача (виж guard-а там), тестваме САМО structural (2b) stamp-а.
        mirrorVariant: { executable: false, reason: 'mirror_levels_invalid_at_current_price', sl: null, tp: null, netRiskRewardRatio: null, eligible: false },
        structuralVariant: { executable: true, sl: 103, tp: 96, netRiskRewardRatio: 2.0, eligible: true, structuralTargetAvailable: true },
        sentLive: false, delivery: null,
        outcome: { mirror: null, structural: null }, excursion: { mirror: null, structural: null },
      },
    };
    return episode;
  }
  function buildMember(id, symbol) {
    return {
      id, symbol, priority: 2, kind: 'anomaly', enteredAt: ENTRY_AT,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    };
  }

  it('флаг включен -> REVERSE structural се резолвира (tp_reached) И получава candleSource, огледално на ORIGINAL-ния stamp съседна редица', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret', EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' };
    await kv.put('mrepisode:evt-reverse2a', JSON.stringify(buildEpisode()));
    await processMrPoolMember(env, buildMember('evt-reverse2a', 'REVTWOUSDT'), FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-reverse2a'));
    const r = saved.earlyEntry.reverseExperimental;
    expect(r.outcome.structural?.resolved).toBe(true);
    expect(r.outcome.structural?.status).toBe('tp_reached');
    // Фиксът - structural вариантът вече носи candleSource, СЪЩИЯТ
    // mapPriceSourceToCandleSource(result.priceSource) вокабуляр като
    // ORIGINAL-ния episode.earlyEntryOutcome.candleSource.
    expect(r.outcome.structural?.candleSource).toBe(mapPriceSourceToCandleSource('binance'));
    // mirror остава честно непокоснат (null SL/TP - прескочен) - НЕ получава candleSource
    expect(r.outcome.mirror).toBeNull();
    // ORIGINAL остана нерезолвиран (далечни SL/TP) - потвърждава изолацията на теста
    expect(saved.earlyEntryOutcome).toBeUndefined();
  }, 20000);

  it('флаг изключен -> REVERSE изобщо не се резолвира (нулев странeн ефект), structural outcome остава null', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }; // без EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED
    await kv.put('mrepisode:evt-reverse2a-off', JSON.stringify(buildEpisode()));
    await processMrPoolMember(env, buildMember('evt-reverse2a-off', 'REVTWOUSDT'), FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-reverse2a-off'));
    expect(saved.earlyEntry.reverseExperimental.outcome.structural).toBeNull();
  }, 20000);
});

describe('ДИНАМИЧЕН ПРОЦЕНТЕН ШАБЛОН ЗА ПОТВЪРЖДЕНИЕ НА ПОСОКАТА - SHADOW (12.12.2026, т.1 от окончателния списък - одобрен подход: SHADOW, историческа калибрация и сравнителна оценка ПРЕДИ активно приложение)', () => {
  it('calcMrDirectionConfirmation - direction !== long/short -> null (не блокира/потвърждава нищо без ясна посока за проверка)', () => {
    expect(calcMrDirectionConfirmation({ direction: null })).toBeNull();
    expect(calcMrDirectionConfirmation({ direction: 'flat' })).toBeNull();
  });

  it('calcMrDirectionConfirmation - липсващи данни (null) НИКОГА не гласуват нито "за", нито "против" - изключват се от appliedCount', () => {
    const r = calcMrDirectionConfirmation({ direction: 'long' });
    expect(r.appliedCount).toBe(0);
    expect(r.confirmingCount).toBe(0);
    expect(r.coveragePct).toBeNull();
    expect(r.calibrated).toBe(false);
  });

  it('calcMrDirectionConfirmation - RIVER-стил контролен случай (SHORT SETUP срещу LONG Momentum) -> momentum сигналът гласува "против" (momentumAgreement=diverging)', () => {
    const r = calcMrDirectionConfirmation({
      direction: 'long', setupDirection: 'short', momentumAgreement: 'diverging',
    });
    expect(r.signals.momentum).toBe(false);
    expect(r.signals.setup).toBe(false); // setupDirection ('short') != direction ('long')
    expect(r.appliedCount).toBe(2);
    expect(r.confirmingCount).toBe(0);
    expect(r.coveragePct).toBe(0);
  });

  it('calcMrDirectionConfirmation - INJ-стил контролен случай (LONG SETUP срещу SHORT Momentum), огледално на RIVER', () => {
    const r = calcMrDirectionConfirmation({
      direction: 'short', setupDirection: 'long', momentumAgreement: 'diverging',
    });
    expect(r.signals.momentum).toBe(false);
    expect(r.signals.setup).toBe(false);
    expect(r.coveragePct).toBe(0);
  });

  it('calcMrDirectionConfirmation - пълно съгласие по всички приложими сигнали -> coveragePct=100, равнотежестно (не фабрикувана "статистическа" тежест) - ПОПРАВКА (29.12.2026, собственик) - OI вече НЕ е самостоятелен глас (само diagnostic oiParticipation), flow гласува по АБСОЛЮТНОТО НИВО (takerBuyPressure), не по делта - затова 6 гласуващи сигнала, не 7', () => {
    const r = calcMrDirectionConfirmation({
      direction: 'long', setupDirection: 'long', trendSetupDirection: 'long', momentumAgreement: 'aligned',
      oiDeltaPct: 5, takerDelta5m: 10, takerBuyPressure: 60, sparkVolRatio: 2,
      armedDirection: 'long', liqGravityDirection: 'long', liqGravityTier: 'strong',
      targetDirection: 'long', targetTier: 'watch',
    });
    expect(r.appliedCount).toBe(6);
    expect(r.confirmingCount).toBe(6);
    expect(r.coveragePct).toBe(100);
    expect(r.calibrated).toBe(false);
    expect(r.signals.oi).toBeUndefined(); // OI вече не е глас сред signals
    expect(r.oiParticipation).toBe(true); // пази се само като diagnostic
    expect(r.takerDelta).toBe(true); // суровата делта - диагностично, не глас
    expect(r.signals.flow).toBe(true); // гласува абсолютното ниво (60% > 50%)
  });
  it('calcMrDirectionConfirmation - flow БЕЗ takerBuyPressure (само делта) -> НЕ гласува (null), остава извън appliedCount - "20->30% купувачи все още не е бичи поток, щом продажбите доминират"', () => {
    const r = calcMrDirectionConfirmation({ direction: 'long', takerDelta5m: 10 });
    expect(r.signals.flow).toBeNull();
    expect(r.appliedCount).toBe(0);
    expect(r.takerDelta).toBe(true); // видимо само като diagnostic
  });
  it('calcMrDirectionConfirmation - flow точно 50% takerBuyPressure -> честен неутрален прочит (null), не глас за никоя посока', () => {
    const rLong = calcMrDirectionConfirmation({ direction: 'long', takerBuyPressure: 50 });
    const rShort = calcMrDirectionConfirmation({ direction: 'short', takerBuyPressure: 50 });
    expect(rLong.signals.flow).toBeNull();
    expect(rShort.signals.flow).toBeNull();
  });

  it('calcMrDirectionConfirmation - structure сигналът потвърждава и през armedStructureReclaimUp/LossDown, не само през armedDirection', () => {
    const rUp = calcMrDirectionConfirmation({ direction: 'long', armedStructureReclaimUp: true });
    expect(rUp.signals.structure).toBe(true);
    const rDown = calcMrDirectionConfirmation({ direction: 'short', armedStructureLossDown: true });
    expect(rDown.signals.structure).toBe(true);
  });

  it('calcMrDirectionConfirmation - liquidity сигналът потвърждава от liqGravity ИЛИ target (none/липсваща посока не броят)', () => {
    const r1 = calcMrDirectionConfirmation({ direction: 'long', liqGravityTier: 'none', liqGravityDirection: 'long' });
    expect(r1.signals.liquidity).toBe(false); // tier='none' -> не брои
    const r2 = calcMrDirectionConfirmation({ direction: 'long', targetTier: 'strong', targetDirection: 'long' });
    expect(r2.signals.liquidity).toBe(true);
  });

  it('calcMrDirectionConfirmation - funding умишлено НЕ участва (вече отделен squeeze-risk слой, виж classifyMrSqueezeRisk) - подаден fundingPct не влияе на appliedCount', () => {
    const r = calcMrDirectionConfirmation({ direction: 'long', fundingPct: -0.5 });
    expect(r.appliedCount).toBe(0);
    expect(r.signals.funding).toBeUndefined();
  });

  it('classifyMrMovePhase - без confirmation (null/без coveragePct) -> "unknown"', () => {
    expect(classifyMrMovePhase({ confirmation: null })).toBe('unknown');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: null } })).toBe('unknown');
  });

  it('ПОПРАВКА (29.12.2026 кръг 2, собственик, независим преглед) - classifyMrMovePhase - coveragePct<50 САМО по себе си (дори 0%) не доказва "reversal" - винаги "contested" без реално потвърден насрещен структурен пробив (counterStructureBreakConfirmed)', () => {
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0, signals: { structure: null } } })).toBe('contested');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 10, signals: {} } })).toBe('contested');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 24 } })).toBe('contested'); // без signals изобщо
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 25, signals: { structure: true } } })).toBe('contested'); // структурата всъщност ПОТВЪРЖДАВА, не отрича
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 40 } })).toBe('contested');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 49 } })).toBe('contested');
  });

  // ПОПРАВКА (29.12.2026 кръг 3, собственик, независим преглед на commit
  // e0dd1d2) - кръг 2 (signals.structure===false) остана погрешно - то е
  // само ЛИПСА НА СОБСТВЕНО структурно потвърждение, не доказателство за
  // НАСРЕЩЕН обрат (излизаше false И за LONG, И за SHORT едновременно при
  // armedStructureLossDown:false/armedStructureReclaimUp:false). Сега
  // 'reversal' изисква ЕДИНСТВЕНО counterStructureBreakConfirmed===true -
  // подаден от caller-а (processMrPoolMember) чрез established
  // evaluateMrRegimeStructureBreakConfirmed5m В ОБРАТНАТА посока. Старото
  // signals.structure поле вече изобщо не участва в тая функция.
  it('ПОПРАВКА (29.12.2026 кръг 3, собственик) - classifyMrMovePhase - "reversal" изисква ЕДИНСТВЕНО counterStructureBreakConfirmed===true (истински насрещен структурен пробив), signals.structure вече НЕ участва', () => {
    // signals.structure===false сам по себе си вече НЕ стига (кръг 2 бъгът) - без counterStructureBreakConfirmed остава 'contested'
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0, signals: { structure: false } } })).toBe('contested');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 49, signals: { structure: false } } })).toBe('contested');
    // явно false (оценено, но БЕЗ пробив) -> contested, не reversal
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: false })).toBe('contested');
    // липсващи данни (insufficient_5m_data -> brokeInDirection:false -> caller подава false) -> contested, никога reversal
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: null })).toBe('contested');
    // РЕАЛЕН потвърден насрещен пробив -> reversal
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: true })).toBe('reversal');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 49 }, counterStructureBreakConfirmed: true })).toBe('reversal');
    // pct>=50 (мнозинство "за") -> дори потвърден насрещен пробив не прави "reversal" (само pct<50 клонът го чете)
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 60 }, counterStructureBreakConfirmed: true, weakStreak: 0 })).toBe('continuation');
  });

  // Поведенчески тестове по изричната спецификация на собственика (29.12.2026,
  // round A): LONG изисква РЕАЛЕН структурен пробив НАДОЛУ; SHORT - НАГОРЕ;
  // липсващ/неутрален пробив -> UNKNOWN/contested, никога reversal. Директно
  // през реалната двойка от established функции (без фабрикуване на нови
  // прагове) - evaluateMrRegimeStructureBreakConfirmed5m в ОБРАТНАТА посока,
  // точно както processMrPoolMember я кара да работи.
  it('поведенчески (29.12.2026, собственик) - LONG confirmation: реален структурен пробив НАДОЛУ (SHORT посока) -> reversal; без пробив/без данни -> contested', () => {
    const lookback = MR_REGIME_5M_STRUCTURE_LOOKBACK;
    const flatCandles = Array.from({ length: lookback }, () => ({ high: 100, low: 90, close: 95 }));
    // реален break down (close под целия диапазон) -> насрещен пробив потвърден за LONG
    const brokeDown = evaluateMrRegimeStructureBreakConfirmed5m({ direction: 'short', c5Closed: [...flatCandles, { high: 91, low: 85, close: 85 }] });
    expect(brokeDown.brokeInDirection).toBe(true);
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: brokeDown.brokeInDirection === true })).toBe('reversal');
    // без пробив (close вътре в диапазона) -> contested
    const noBreak = evaluateMrRegimeStructureBreakConfirmed5m({ direction: 'short', c5Closed: [...flatCandles, { high: 96, low: 94, close: 95 }] });
    expect(noBreak.brokeInDirection).toBe(false);
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: noBreak.brokeInDirection === true })).toBe('contested');
    // без достатъчно данни (insufficient_5m_data) -> contested, никога reversal
    const noData = evaluateMrRegimeStructureBreakConfirmed5m({ direction: 'short', c5Closed: [{ high: 100, low: 90, close: 95 }] });
    expect(noData.brokeInDirection).toBe(false);
    expect(noData.reason).toBe('insufficient_5m_data');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: noData.brokeInDirection === true })).toBe('contested');
  });

  it('поведенчески (29.12.2026, собственик) - SHORT confirmation: реален структурен пробив НАГОРЕ (LONG посока) -> reversal; без пробив/без данни -> contested', () => {
    const lookback = MR_REGIME_5M_STRUCTURE_LOOKBACK;
    const flatCandles = Array.from({ length: lookback }, () => ({ high: 100, low: 90, close: 95 }));
    // реален break up (close над целия диапазон) -> насрещен пробив потвърден за SHORT
    const brokeUp = evaluateMrRegimeStructureBreakConfirmed5m({ direction: 'long', c5Closed: [...flatCandles, { high: 106, low: 101, close: 106 }] });
    expect(brokeUp.brokeInDirection).toBe(true);
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: brokeUp.brokeInDirection === true })).toBe('reversal');
    // без пробив -> contested
    const noBreak = evaluateMrRegimeStructureBreakConfirmed5m({ direction: 'long', c5Closed: [...flatCandles, { high: 96, low: 94, close: 95 }] });
    expect(noBreak.brokeInDirection).toBe(false);
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: noBreak.brokeInDirection === true })).toBe('contested');
    // без достатъчно данни -> contested, никога reversal
    const noData = evaluateMrRegimeStructureBreakConfirmed5m({ direction: 'long', c5Closed: [{ high: 100, low: 90, close: 95 }] });
    expect(noData.brokeInDirection).toBe(false);
    expect(noData.reason).toBe('insufficient_5m_data');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 0 }, counterStructureBreakConfirmed: noData.brokeInDirection === true })).toBe('contested');
  });

  it('classifyMrMovePhase - weakStreak>0 + everHadSetup -> "pullback"; weakStreak>0 + !everHadSetup -> "exhaustion"', () => {
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 80 }, weakStreak: 1, everHadSetup: true })).toBe('pullback');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 80 }, weakStreak: 1, everHadSetup: false })).toBe('exhaustion');
  });

  it('classifyMrMovePhase - без weakStreak: coveragePct>=75 -> "initial_acceleration", иначе "continuation"', () => {
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 80 }, weakStreak: 0 })).toBe('initial_acceleration');
    expect(classifyMrMovePhase({ confirmation: { coveragePct: 60 }, weakStreak: 0 })).toBe('continuation');
  });

  it('structural - новата SHADOW логика живее ВЪТРЕ в if (episode) блока на processMrPoolMember, огледално/веднага СЛЕД oiPriceCrossShadow, ПРЕДИ ARMED/SETUP guard-а', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const oiIdx = workerSrc.indexOf('episode.oiPriceCrossShadow = { value: result.oiCross, at: now };', idx);
    expect(oiIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(oiIdx, oiIdx + 3800); // 29.12.2026 кръг 3 counterStructureBreak5m изтласка разстоянието допълнително - margin
    expect(block).toContain('const dcConfirmDirection = result.direction ?? result.setupDirection ?? result.trendSetupDirection ?? null;');
    expect(block).toContain('episode.directionConfirmationShadow = { ...confirmation, phase, structureBreak5m, counterStructureBreak5m, at: now };');
  });

  it('processMrPoolMember - без определена посока (direction/setupDirection/trendSetupDirection всички null в теста) - полето directionConfirmationShadow СИМЕТРИЧНО не се пише (липсваща посока никога не се фабрикува)', async () => {
    const FIXED_NOW = 1800500000000;
    Date.now = () => FIXED_NOW;
    const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
    function klines(interval, limit) {
      const step = IV[interval] || 60000;
      const out = [];
      for (let i = limit - 1; i >= 0; i--) {
        const t = FIXED_NOW - (i + 1) * step;
        const base = 100; // напълно равна/флет серия - НЕ дава преимущество на нито една посока
        out.push([t, String(base), String(base * 1.001), String(base * 0.999), String(base), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
      }
      return out;
    }
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-dcflat', symbol: 'FLATUSDT', priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    };
    await kv.put('mrepisode:evt-dcflat', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-dcflat' }), 'FLATUSDT', FIXED_NOW)));
    await processMrPoolMember(env, member, FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-dcflat'));
    expect(episode.directionConfirmationShadow).toBeUndefined();
  });
});

// РЕАЛНО ИНТЕГРИРАНЕ НА detectLocalImpulseMove В processMrPoolMember
// (12.12.2026, директива т.3/т.1 от спешния списък - "sparkChg1h/4h не
// замества реалното засичане... Довърши действителното интегриране на
// детектора в активната логика ... за Telegram MR"). Реюзва result.c5Closed
// (вече изтеглен от scanSymbolSignals, виж "т.5 follow-up" коментара там) -
// нулев нов fetch.
describe('LOCAL IMPULSE WIRING В processMrPoolMember (12.12.2026, директива т.3 - "действителното интегриране на детектора")', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  // 5м серия с РЕАЛНО 6% покачване в ПОСЛЕДНИТЕ 60 мин (12 свещи) -
  // по-старите свещи (извън lookback прозореца) остават флет @100, за да не
  // влияят на детекцията. Другите интервали (15м/1ч/4ч/1д) остават флет -
  // не участват в detectLocalImpulseMove, само в останалата (непипната тук)
  // scanSymbolSignals логика.
  function klines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      let base = 100;
      if (interval === '5m') {
        const minutesAgo = (i + 1) * 5;
        base = minutesAgo <= 60 ? 100 + (60 - minutesAgo) / 60 * 6 : 100; // 100 -> 106 над последния час
      }
      out.push([t, String(base), String(base * 1.001), String(base * 0.999), String(base), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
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
  function freshMember(id, symbol, overrides = {}) {
    return {
      id, symbol, priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW, active: true,
      lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      lastCheckedAt: null, nextCheckAt: FIXED_NOW, ...overrides,
    };
  }

  it('structural - полето се пише ВЪТРЕ в if (episode) блока, ПРЕДИ oiPriceCrossShadow, ЕДНОКРАТНО (само ако !episode.localImpulseDetected)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const impulseIdx = workerSrc.indexOf('if (episode && !episode.localImpulseDetected) {', idx);
    expect(impulseIdx).toBeGreaterThan(idx);
    const oiIdx = workerSrc.indexOf('episode.oiPriceCrossShadow = { value: result.oiCross, at: now };', idx);
    expect(oiIdx).toBeGreaterThan(impulseIdx); // импулс детекцията е ПРЕДИ oiPriceCrossShadow
    const block = workerSrc.slice(impulseIdx, impulseIdx + 300);
    expect(block).toContain('detectLocalImpulseMove(result.c5Closed, now)');
  });

  it('реално 6% локално покачване в последния час -> episode.localImpulseDetected записан (direction=long, movePct>=5)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-impulse', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-impulse' }), 'IMPULSEUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-impulse', 'IMPULSEUSDT'), FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-impulse'));
    expect(episode.localImpulseDetected).toBeTruthy();
    expect(episode.localImpulseDetected.direction).toBe('long');
    expect(episode.localImpulseDetected.movePct).toBeGreaterThanOrEqual(5);
    expect(episode.localImpulseDetected.detectedAt).toBe(FIXED_NOW);
  });

  it('все още queued (без setup/armed/entry) - localImpulseDetected се записва и преди ENTRY (огледално на oiPriceCrossShadow прецедента)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-impulse-q', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-impulse-q' }), 'IMPULSEQUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-impulse-q', 'IMPULSEQUSDT'), FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-impulse-q'));
    expect(episode.status).not.toBe('mature');
    expect(episode.localImpulseDetected).toBeTruthy();
  });

  it('МОНОТОННОСТ - веднъж записан, localImpulseDetected НЕ се презаписва на следващ тик, дори движението да се е променило', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-mono' }), 'MONOUSDT', FIXED_NOW);
    const firstStamp = { direction: 'long', movePct: 7, impulseStartAt: FIXED_NOW - 3600000, startPrice: 90, detectedAt: FIXED_NOW - 1000, lastPrice: 96.3 };
    episode.localImpulseDetected = firstStamp;
    await kv.put('mrepisode:evt-mono', JSON.stringify(episode));
    await processMrPoolMember(env, freshMember('evt-mono', 'MONOUSDT'), FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-mono'));
    expect(saved.localImpulseDetected).toEqual(firstStamp); // непипнато, въпреки че router()-ът пак би дал нов 6% LONG
  });

  it('флет серия (без 5%+ движение) -> episode.localImpulseDetected СИМЕТРИЧНО не се пише (не се фабрикува импулс)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        const limit = Number(u.searchParams.get('limit'));
        const step = IV[u.searchParams.get('interval')] || 60000;
        const out = [];
        for (let i = limit - 1; i >= 0; i--) {
          const t = FIXED_NOW - (i + 1) * step;
          out.push([t, '100', '100.1', '99.9', '100', '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
        }
        return new Response(JSON.stringify(out), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-noimpulse', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-noimpulse' }), 'NOIMPULSEUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-noimpulse', 'NOIMPULSEUSDT'), FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-noimpulse'));
    expect(episode.localImpulseDetected).toBeUndefined();
  });
});

// EARLY ENTRY ПОКРИТИЕ НА АКТИВНИЯ MR ПУЛ (Жокер одит т.1, 25.12.2026 -
// "attemptEarlyEntryLivePromotion/evaluateEarlyEntryShadowForMember се
// извикват САМО от evaluateQueueImpulseForQueuedMember, с изричен guard
// if (member.active) return - активните members НИКОГА не достигат до
// EARLY ENTRY оценка"). Тестовете тук доказват обратното СЛЕД поправката:
// processMrPoolMember (ACTIVE пътят) вече извиква мех. А/Б SHADOW
// запис + LIVE промоция опит за всеки тик, СЪС СЪЩИЯ вече изтеглен
// scanSymbolSignals резултат (нулев нов fetch) - виж klines() router-а,
// идентичен на "LOCAL IMPULSE WIRING" прецедента по-горе.
describe('EARLY ENTRY ПОКРИТИЕ НА АКТИВНИЯ ПУЛ (Жокер одит т.1, 25.12.2026 - "активните members никога не достигат до EARLY ENTRY оценка")', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  function flatKlines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      out.push([t, '100', '100.1', '99.9', '100', '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
    }
    return out;
  }
  function router() {
    return async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(flatKlines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }
  function freshMember(id, symbol, overrides = {}) {
    return {
      id, symbol, priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW, active: true,
      lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      lastCheckedAt: null, nextCheckAt: FIXED_NOW, ...overrides,
    };
  }

  it('structural - evaluateEarlyEntryShadowForMember/attemptEarlyEntryLivePromotion се извикват ВЪТРЕ в if(episode) блока на processMrPoolMember, веднага СЛЕД resolveEarlyEntryOutcome, ПРЕДИ lastCandleHigh/lastCandleLow', () => {
    const fnIdx = workerSrc.indexOf('async function processMrPoolMember(');
    const outcomeIdx = workerSrc.indexOf('resolveEarlyEntryOutcome(episode, result, now);', fnIdx);
    expect(outcomeIdx).toBeGreaterThan(fnIdx);
    const coverageIdx = workerSrc.indexOf('evaluateEarlyEntryShadowForMember(episode, result, now);', fnIdx);
    expect(coverageIdx).toBeGreaterThan(outcomeIdx);
    const liveIdx = workerSrc.indexOf('await attemptEarlyEntryLivePromotion(env, episode, result, now);', fnIdx);
    expect(liveIdx).toBeGreaterThan(coverageIdx);
    const lastCandleIdx = workerSrc.indexOf('const lastClosed5mCandle =', fnIdx);
    expect(lastCandleIdx).toBeGreaterThan(liveIdx);
  });

  it('АКТИВЕН member (без setup/armed/entry, плосък пазар) - episode.earlyEntryShadow вече СЕ инициализира и записва честен lastMiss за мех. А и Б (ПРЕДИ поправката полето оставаше завинаги undefined за активни members)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-active-ee', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-active-ee' }), 'ACTIVEEEUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-active-ee', 'ACTIVEEEUSDT'), FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-active-ee'));
    expect(episode.earlyEntryShadow).toBeTruthy();
    expect(episode.earlyEntryShadow.a.signal).toBeNull();
    expect(typeof episode.earlyEntryShadow.a.lastMiss?.reason).toBe('string'); // плосък пазар - честен miss (конкретната причина зависи от детектора), НЕ мълчаливо пропуснат кандидат
    // мех. Б (detectMrRegimeQuietReversal) е "затишие" детектор - плоският
    // тест-пазар на практика Е точно условието, което търси (не "липса на
    // данни") - LONG страната реално замразява SHADOW сигнал.
    expect(episode.earlyEntryShadow.b.long.signal).toBeTruthy();
    expect(episode.earlyEntryShadow.b.short.lastMiss?.reason).toBe('net_rr_below_threshold');
    // ДОКАЗАТЕЛСТВО, че attemptEarlyEntryLivePromotion реално продължава
    // отвъд SHADOW записа за активен member (ПРЕДИ поправката тая функция
    // никога не се извикваше за тях) - мех. Б LONG достига до ОБЩИЯ ENTRY
    // гейт и честно отчита конкретната причина за отказ (не мълчи, не влиза).
    expect(episode.earlyEntryGateMiss).toBeTruthy();
    expect(episode.earlyEntryGateMiss.mechanism).toBe('b');
    expect(episode.earlyEntry).toBeUndefined(); // гейтът правилно отказа - нулев фалшив LIVE вход
  });

  it('episode.ss.entry вече налично (реален STANDARD ENTRY) - SHADOW guard-ът спира мех. А/Б дори за активен member (симетрично на queued пътя, нулево дублиране)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-active-entered' }), 'ACTIVEENTEREDUSDT', FIXED_NOW);
    episode.ss.entry = { direction: 'long', price: 100, at: FIXED_NOW - 60000, mode: 'mean_reversion' };
    await kv.put('mrepisode:evt-active-entered', JSON.stringify(episode));
    await processMrPoolMember(env, freshMember('evt-active-entered', 'ACTIVEENTEREDUSDT', { everHadEntry: true }), FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-active-entered'));
    expect(saved.earlyEntryShadow).toBeUndefined();
  });
});

// SHADOW СИГНАЛ ОЩЕ В ОПАШКАТА (20.12.2026, изрично поискано от собственика -
// "докато са в опашката... да излизат като сигнали, които да тестваме... в
// началото може само да се записват"). Три одобрени параметъра: праг=2%
// (MR_MISSED_OPPORTUNITY_PCT_THRESHOLD), пълен търговски план (entry zone/
// SL/TP/R:R през buildMrExperimentalSignal), всички нива/приоритети докато
// чакат. Собствен, по-нисък (2%) minMovePct override на detectLocalImpulseMove
// - НЕ същото като episode.localImpulseDetected (5%, непипнато тук).
describe('SHADOW СИГНАЛ ОЩЕ В ОПАШКАТА (20.12.2026, директива - "докато са в опашката... да излизат като сигнали... в началото може само да се записват")', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  // 5м серия с 3% покачване в последния час - НАД новия 2% праг, но ПОД
  // съществуващия 5% праг на episode.localImpulseDetected (12.12.2026
  // директивата) - доказва, че двата прага са НЕЗАВИСИМИ (не споделят гейта).
  // wick (%) контролира ширината на high/low фитила спрямо close - по подразбиране
  // 0.1% (почти плоска структура, ATR~0 -> тясна/неизгодна зона в някои тестове).
  // По-широк фитил симулира реална пазарна структура (ATR>0) за обоснован R:R.
  function klinesMove(pct, wick = 0.1) {
    return (interval, limit) => {
      const step = IV[interval] || 60000;
      const out = [];
      for (let i = limit - 1; i >= 0; i--) {
        const t = FIXED_NOW - (i + 1) * step;
        let base = 100;
        if (interval === '5m') {
          const minutesAgo = (i + 1) * 5;
          base = minutesAgo <= 60 ? 100 + (60 - minutesAgo) / 60 * pct : 100;
        }
        out.push([t, String(base), String(base * (1 + wick / 100)), String(base * (1 - wick / 100)), String(base), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
      }
      return out;
    };
  }
  function router(pct, wick = 0.1) {
    const klines = klinesMove(pct, wick);
    return async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }
  function freshMember(id, symbol, overrides = {}) {
    return {
      id, symbol, priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW, active: true,
      lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      lastCheckedAt: null, nextCheckAt: FIXED_NOW, ...overrides,
    };
  }

  it('structural - evaluateQueueImpulseForMember се извиква ВЪТРЕ в processMrPoolMember СЛЕД localImpulseDetected, ПРЕДИ MR OUTCOME TRACKER, и самата функция НЕ изпраща известие (sendTelegram/sendWhatsApp отсъстват вътре в нея)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const impulseIdx = workerSrc.indexOf('if (episode && !episode.localImpulseDetected) {', idx);
    const qsCallIdx = workerSrc.indexOf('await evaluateQueueImpulseForMember(env, episode, member, result, now);', idx);
    const outcomeIdx = workerSrc.indexOf('MR OUTCOME TRACKER (виж коментара', idx);
    expect(qsCallIdx).toBeGreaterThan(impulseIdx);
    expect(outcomeIdx).toBeGreaterThan(qsCallIdx);
    // Самата евентуираща функция (20.12.2026 рефакторинг - вече СПОДЕЛЕНА и
    // с queued пътя, виж evaluateQueueImpulseForQueuedMember) - структурно
    // проверена ОТДЕЛНО, не вътре в processMrPoolMember.
    const fnIdx = workerSrc.indexOf('async function evaluateQueueImpulseForMember(');
    expect(fnIdx).toBeGreaterThan(-1);
    const fnEnd = workerSrc.indexOf('\nasync function processMrPoolMember(', fnIdx);
    expect(fnEnd).toBeGreaterThan(fnIdx);
    const block = workerSrc.slice(fnIdx, fnEnd);
    expect(block).toContain("detectLocalImpulseMove(marketResult.c5Closed, now, { minMovePct: MR_MISSED_OPPORTUNITY_PCT_THRESHOLD })");
    expect(block).toContain('buildMrExperimentalSignal(');
    expect(block).not.toContain('sendTelegram(');
    expect(block).not.toContain('sendWhatsApp(');
  });

  it('4% локално движение с реална структура (над 2% прага, под 5% localImpulseDetected прага), обоснован (notificationSuppressed=false) вход -> episode.queueShadowSignal се записва с пълен trade plan + anomalyContext, episode.localImpulseDetected остава undefined', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router(4, 1); // 1% фитили -> ATR>0 -> admissible zone + net R:R >= 1
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-qs', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qs' }), 'QSUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-qs', 'QSUSDT'), FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-qs'));
    expect(episode.localImpulseDetected).toBeUndefined(); // 4% < 5% - старият гейт не го хваща
    expect(episode.queueImpulseNoEntry).toBeUndefined(); // обоснован вход - не е "без валиден вход"
    expect(episode.queueShadowSignal).toBeTruthy();
    expect(episode.queueShadowSignal.direction).toBe('long');
    expect(episode.queueShadowSignal.movePctAtDetection).toBeGreaterThanOrEqual(MR_MISSED_OPPORTUNITY_PCT_THRESHOLD);
    expect(typeof episode.queueShadowSignal.impulseStartAt).toBe('number'); // "свежест от началото на импулса"
    expect(episode.queueShadowSignal.experimental).toBeTruthy();
    expect(episode.queueShadowSignal.experimental.direction).toBe('long');
    expect(episode.queueShadowSignal.experimental.notificationSuppressed).toBe(false);
    // Контекст на оригиналната аномалия - id/детекция/начална цена/kind/level/phase/повторни сигнали - честно запазени.
    expect(episode.queueShadowSignal.anomalyContext.episodeId).toBe('evt-qs');
    expect(episode.queueShadowSignal.anomalyContext.kind).toBe('anomaly');
    expect(episode.queueShadowSignal.anomalyContext.initialPrice).toBe(0.0324);
    expect(episode.queueShadowSignal.anomalyContext.repeatSignalCount).toBe(0);
    expect(episode.queueShadowSignal.anomalyContext.snapshot).toBeTruthy(); // текущ OI/funding/обем контекст (buildMrEntrySnapshot)
    expect(episode.status).not.toBe('mature'); // още в опашката, НЕ зрял сигнал
  });

  it('3% локално движение, но НЕобоснован вход (netRiskRewardRatio<1 заради плоска/тясна структура) -> episode.queueImpulseNoEntry записва точната причина, queueShadowSignal НЕ се пише (без фабрикуван сигнал)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router(3, 0.1); // почти плоски фитили -> тясна/неизгодна зона
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-qsno', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qsno' }), 'QSNOUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-qsno', 'QSNOUSDT'), FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-qsno'));
    expect(episode.queueShadowSignal).toBeUndefined();
    expect(episode.queueImpulseNoEntry).toBeTruthy();
    expect(episode.queueImpulseNoEntry.direction).toBe('long');
    expect(typeof episode.queueImpulseNoEntry.reason).toBe('string');
    expect(episode.queueImpulseNoEntry.reason).not.toBe(''); // точна причина, не празно поле
    expect(episode.queueImpulseNoEntry.anomalyContext.episodeId).toBe('evt-qsno');
  });

  it('телеметрия - записва се telemetry: запис (decision=shadow_queue_test, setupMode=mr_queue_shadow) и влиза в mrsigstate.pendingOutcomes за бъдеща outcome резолюция', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router(4, 1); // обоснован вход - реален queueShadowSignal запис
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-qstel', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qstel' }), 'QSTELUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-qstel', 'QSTELUSDT'), FIXED_NOW);
    const telemetryKeys = [...kv.m.keys()].filter(k => k.startsWith('telemetry:QSTELUSDT:') && k.endsWith(':mr_queue_shadow'));
    expect(telemetryKeys.length).toBe(1);
    const record = JSON.parse(kv.m.get(telemetryKeys[0]));
    expect(record.decision).toBe('shadow_queue_test');
    expect(record.setupMode).toBe('mr_queue_shadow');
    expect(record.direction).toBe('long');
    const sigstate = JSON.parse(kv.m.get('mrsigstate:QSTELUSDT'));
    expect(sigstate.pendingOutcomes).toBeTruthy();
    expect(sigstate.pendingOutcomes.length).toBe(1);
    expect(sigstate.pendingOutcomes[0].key).toBe(telemetryKeys[0]);
    expect(sigstate.pendingOutcomes[0].direction).toBe('long');
  });

  it('МОНОТОННОСТ - веднъж записан, queueShadowSignal НЕ се презаписва/дублира на следващ тик', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router(4, 1); // обоснован вход - реален queueShadowSignal запис
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-qsmono', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qsmono' }), 'QSMONOUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-qsmono', 'QSMONOUSDT'), FIXED_NOW);
    const firstStamp = JSON.parse(kv.m.get('mrepisode:evt-qsmono')).queueShadowSignal;
    expect(firstStamp).toBeTruthy();
    await processMrPoolMember(env, freshMember('evt-qsmono', 'QSMONOUSDT'), FIXED_NOW + 60000);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-qsmono'));
    expect(episode.queueShadowSignal).toEqual(firstStamp); // непипнато на втория тик
    const telemetryKeys = [...kv.m.keys()].filter(k => k.startsWith('telemetry:QSMONOUSDT:') && k.endsWith(':mr_queue_shadow'));
    expect(telemetryKeys.length).toBe(1); // не се дублира записът
  });

  it('флет серия (без 2%+ движение) -> episode.queueShadowSignal СИМЕТРИЧНО не се пише (не се фабрикува сигнал)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router(0);
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await kv.put('mrepisode:evt-qsflat', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qsflat' }), 'QSFLATUSDT', FIXED_NOW)));
    await processMrPoolMember(env, freshMember('evt-qsflat', 'QSFLATUSDT'), FIXED_NOW);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-qsflat'));
    expect(episode.queueShadowSignal).toBeUndefined();
    const telemetryKeys = [...kv.m.keys()].filter(k => k.startsWith('telemetry:QSFLATUSDT:') && k.endsWith(':mr_queue_shadow'));
    expect(telemetryKeys.length).toBe(0);
  });

  it('вече ЗРЯЛ episode (ss.entry вече зададен) -> queueShadowSignal НЕ се пише (вече не е "в опашката")', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router(3);
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qsmature' }), 'QSMATUREUSDT', FIXED_NOW);
    episode.ss.entry = { direction: 'long', at: FIXED_NOW - 1000, price: 100, mode: 'mean_reversion' };
    episode.status = 'mature';
    await kv.put('mrepisode:evt-qsmature', JSON.stringify(episode));
    await processMrPoolMember(env, freshMember('evt-qsmature', 'QSMATUREUSDT'), FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-qsmature'));
    expect(saved.queueShadowSignal).toBeUndefined();
  });
});

// QUEUE IMPULSE + TOP 5 POTENTIAL (20.12.2026, окончателно одобрение след
// съгласие с Жокера - виж директивата 1-9 в задача #23). Разширява Task #22
// (queueShadowSignal), НЕ е нов генератор: тук тестваме (1) чистия
// компаратор/ранкинг, (2) MEXC формулировката, (3) пул-широкия
// runQueueImpulseTop5Ranking цикъл по собствените 4 критерия на
// собственика (6-ти кандидат extra-tracked, без дублирани известия на
// повторен цикъл, замразен оригинален план, нулево влияние върху
// живите ENTRY/VETO/приоритет/опашка полета).
describe('QUEUE IMPULSE + TOP 5 POTENTIAL (20.12.2026, финално одобрение след Жокер съгласие)', () => {
  const FIXED_NOW = 1800000000000;

  function sampleExperimental(overrides = {}) {
    return {
      direction: 'long', entryPriceBinance: 100, primarySl: 95, primarySlSource: 'support',
      primaryTp: 115, primaryTpSource: 'atr_fallback', invalidation: 94, maxChase: null,
      validUntil: FIXED_NOW + 3 * 3600000, validityHours: 3,
      costs: { netRiskRewardRatio: 2.0 },
      notificationSuppressed: false, notificationSuppressedReason: null,
      ...overrides,
    };
  }

  function makeQueueEpisode(id, symbol, { netRR = 2.0, impulseStartAt = FIXED_NOW - 5 * 60000, direction = 'long', experimentalOverrides = {} } = {}) {
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id }), symbol, FIXED_NOW);
    episode.queueShadowSignal = {
      at: FIXED_NOW, direction, movePctAtDetection: 3, impulseStartAt, volumeSupport: null,
      anomalyContext: {
        episodeId: id, detectedAt: 2000, initialPrice: 0.0324, kind: 'anomaly', level: 'anomaly',
        phase: null, repeatSignalCount: 0, lastRepeatSignalAt: null, snapshot: {},
      },
      experimental: sampleExperimental({ direction, costs: { netRiskRewardRatio: netRR }, ...experimentalOverrides }),
    };
    return episode;
  }

  // ПРЕРАБОТЕНО (задача №68, 27.12.2026, "TOP 5 като система за
  // предварително предупреждение") - TOP5 ранкинг/известие вече четат
  // episode.top5Candidate (established по-горе, evaluateTop5CandidateForEpisode),
  // НЕ стария queueShadowSignal (оставен непипнат - отделен backtest
  // механизъм). Тоя helper симулира "вече записано от предходен тик" -
  // самата derivация (shadow.lastMiss -> top5Candidate) има СВОЙ отделен
  // тест suite по-долу (evaluateTop5CandidateForEpisode).
  function makeTop5Episode(id, symbol, { netRR = 2.0, firstSeenAt = FIXED_NOW - 5 * 60000, lastEvaluatedAt = FIXED_NOW, direction = 'long', mechanism = 'a', reason = 'net_rr_below_threshold', entryPrice = 100, lastEvaluatedPrice = 100, atr1h = null } = {}) {
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id }), symbol, FIXED_NOW);
    episode.top5Candidate = {
      mechanism, direction, firstSeenAt, lastEvaluatedAt, reason,
      netRiskRewardRatio: netRR, entryPrice,
      // lastEvaluatedPrice - т.4 от втората проверка (28.12.2026), established
      // в evaluateTop5CandidateForEpisode - runQueueImpulseTop5Ranking вече
      // чете ТОВА поле, никога member.lastPrice.
      lastEvaluatedPrice,
      // atr1h - ЕТАП II, т.5 ТРЕТИ КРЪГ (31.12.2026) - пресен ATR, смятан
      // ЗАЕДНО с lastEvaluatedAt/lastEvaluatedPrice в evaluateTop5CandidateForEpisode
      // (НЕ member.firstAnalysisAtr1h - виж коментара в worker.js). По
      // подразбиране null (честно UNKNOWN), освен ако тестът го зададе изрично.
      atr1h,
      primarySl: direction === 'long' ? 95 : 105, primaryTp: direction === 'long' ? 115 : 85,
      minutesSinceImpulseStart: 10,
    };
    return episode;
  }

  function router(telegramCalls) {
    return async (url, options) => {
      const s = String(url);
      if (s.includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
      if (s.includes('api.telegram.org')) {
        telegramCalls.push(JSON.parse(options.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
  }

  // ПРЕРАБОТЕНО (задача №68, 27.12.2026) - candidate.impulseStartAt/
  // movePctAtDetection/volumeSupport/status вече НЕ съществуват (стария
  // queueShadowSignal-базиран модел); новия candidate.firstSeenAt/mapCountMet
  // (episode.top5Candidate-базиран, виж evaluateTop5CandidateForEpisode) -
  // виж коментара над compareQueueImpulseCandidates по-горе.
  describe('compareQueueImpulseCandidates / rankQueueImpulseCandidates - чисти функции, без KV', () => {
    // ЕТАП II, т.4 (29.12.2026, собственик - "TOP5: без участие на R:R в
    // класирането, включително tie-break") - R:R вече НЕ решава тук, дори
    // при голяма разлика - заменено от действителна близост до тригера.
    it('СЪЩИЯТ freshness бъкет и карта - R:R вече НЕ решава (дори голяма разлика), печели по-малката ATR-нормализирана дистанция до entryPrice', () => {
      const now = FIXED_NOW;
      // b има по-добро R:R (2.5 vs 1.5), но е по-далеч от своя entryPrice
      // В ATR ЕДИНИЦИ (0.4 ATR срещу 1.0 ATR) - ако R:R все още решаваше,
      // b щеше да е ПРЕДИ a.
      const a = { symbol: 'AAAUSDT', firstSeenAt: now - 5 * 60000, netRiskRewardRatio: 1.5, mapCountMet: 2, entryPrice: 100, evaluatedPrice: 102, atr1h: 5 }; // |102-100|/5 = 0.4
      const b = { symbol: 'BBBUSDT', firstSeenAt: now - 5 * 60000, netRiskRewardRatio: 2.5, mapCountMet: 2, entryPrice: 100, evaluatedPrice: 110, atr1h: 10 }; // |110-100|/10 = 1.0
      expect(compareQueueImpulseCandidates(a, b, now)).toBeLessThan(0); // a (по-близо в ATR-единици) ПРЕДИ b, въпреки по-слабото R:R
    });
    // ПОПРАВКА (31.12.2026, независим преглед на собственика, т.5 ВТОРИ КРЪГ -
    // "стоп-дистанцията е R, не ATR. Искаме сравнение в еднакви ATR единици")
    // - директно доказва ЗАЩО суровият %-от-цената е грешен между РАЗЛИЧНИ
    // символи: нискоATR символ и високоATR символ с нарочно ОБЪРНАТ
    // суров-% ред спрямо реално-ATR-нормализирания ред. atr1h тук е
    // member.firstAnalysisAtr1h (established field), НЕ стоп-дистанция.
    it('ATR-НОРМАЛИЗАЦИЯ (реален firstAnalysisAtr1h, не стоп-дистанция) между РАЗЛИЧНИ символи - по-голям суров % срещу по-висок ATR печели пред по-малък суров % срещу нисък ATR', () => {
      const now = FIXED_NOW;
      // lowAtr: само 1% суров % дистанция, НО нисък ATR (0.5) -> 1/0.5 = 2.0 ATR - ДАЛЕЧ в ATR-единици
      const lowAtr = { symbol: 'LOWATRUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 101, atr1h: 0.5 };
      // highAtr: 3% суров % дистанция (3x по-голяма), НО висок ATR (10) -> 3/10 = 0.3 ATR - БЛИЗО в ATR-единици
      const highAtr = { symbol: 'HIGHATRUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 103, atr1h: 10 };
      // Ако сравнението беше по суров %-от-цената, lowAtr (1%) щеше да е ПРЕДИ highAtr (3%) - точно обратното.
      expect(compareQueueImpulseCandidates(highAtr, lowAtr, now)).toBeLessThan(0);
    });
    it('равна дистанция до тригера -> R:R-то (дори много различно) не разграничава - пада до symbol tie-break', () => {
      const now = FIXED_NOW;
      const a = { symbol: 'AAAUSDT', firstSeenAt: now - 5 * 60000, netRiskRewardRatio: 0.1, mapCountMet: 2, entryPrice: 100, evaluatedPrice: 101, atr1h: 5 };
      const b = { symbol: 'ZZZUSDT', firstSeenAt: now - 5 * 60000, netRiskRewardRatio: 9.9, mapCountMet: 2, entryPrice: 100, evaluatedPrice: 101, atr1h: 5 };
      expect(compareQueueImpulseCandidates(a, b, now)).toBeLessThan(0); // 'AAA' < 'ZZZ', R:R-то (0.1 vs 9.9) е без значение
    });
    it('по-свеж firstSeenAt (по-млад freshness бъкет) печели ПРЕДИ близост-до-тригер сравнение, дори при по-голяма дистанция', () => {
      const now = FIXED_NOW;
      const fresh = { symbol: 'AAAUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 120, atr1h: 5 };
      const stale = { symbol: 'CCCUSDT', firstSeenAt: now - 25 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 100.1, atr1h: 5 }; // >20мин (QUEUE_TIMELY_ENTRY_WINDOW_MIN) -> друг бъкет
      expect(compareQueueImpulseCandidates(fresh, stale, now)).toBeLessThan(0);
    });
    it('липсваща дистанция до тригера (без entryPrice/ATR) винаги губи от присъстваща стойност (честно непълни данни, не фаворизирани)', () => {
      const now = FIXED_NOW;
      const withDist = { symbol: 'AAAUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 150, atr1h: 10 }; // голяма, но НАЛИЧНА дистанция (5.0 ATR)
      const noDist = { symbol: 'BBBUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: null, evaluatedPrice: 100, atr1h: 5 };
      expect(compareQueueImpulseCandidates(withDist, noDist, now)).toBeLessThan(0);
    });
    it('нулево/липсващо ATR (atr1h:0 или atr1h:null) се третира като липсваща дистанция, не като деление на нула', () => {
      const now = FIXED_NOW;
      const zeroAtr = { symbol: 'AAAUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 105, atr1h: 0 };
      const nullAtr = { symbol: 'BBBUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 105, atr1h: null };
      const withDist = { symbol: 'CCCUSDT', firstSeenAt: now - 5 * 60000, mapCountMet: 1, entryPrice: 100, evaluatedPrice: 150, atr1h: 10 };
      expect(compareQueueImpulseCandidates(withDist, zeroAtr, now)).toBeLessThan(0); // налична (макар голяма) дистанция печели пред невалидно нулево ATR
      expect(compareQueueImpulseCandidates(withDist, nullAtr, now)).toBeLessThan(0); // налична дистанция печели пред липсващо ATR
    });
    it('равна дистанция до тригера (и двете null) -> карта А/Б/В/Г завършеност тайбрейк, после symbol (детерминизъм)', () => {
      const now = FIXED_NOW;
      const a = { symbol: 'ZZZUSDT', firstSeenAt: now, mapCountMet: 3 };
      const b = { symbol: 'AAAUSDT', firstSeenAt: now, mapCountMet: 1 };
      expect(compareQueueImpulseCandidates(a, b, now)).toBeLessThan(0); // по-завършена карта печели
      const c = { symbol: 'ZZZUSDT', firstSeenAt: now, mapCountMet: 1 };
      const d = { symbol: 'AAAUSDT', firstSeenAt: now, mapCountMet: 1 };
      expect(compareQueueImpulseCandidates(c, d, now)).toBeGreaterThan(0); // всичко равно -> symbol.localeCompare ('AAA' < 'ZZZ')
    });
    it('rankQueueImpulseCandidates - сортира входния списък по действителна ATR-нормализирана близост до тригера (R:R вече без участие, дори обратен на дистанцията), НЕ запълва принудително 5 места', () => {
      const now = FIXED_NOW;
      const candidates = [
        { id: '1', symbol: 'A1USDT', firstSeenAt: now, netRiskRewardRatio: 5, entryPrice: 100, evaluatedPrice: 120, atr1h: 5 }, // най-добро R:R, но най-далеч (20/5=4.0 ATR) - трябва да е ПОСЛЕДЕН
        { id: '2', symbol: 'A2USDT', firstSeenAt: now, netRiskRewardRatio: 1, entryPrice: 100, evaluatedPrice: 101, atr1h: 5 }, // най-слабо R:R, но най-близо (1/5=0.2 ATR) - трябва да е ПЪРВИ
        { id: '3', symbol: 'A3USDT', firstSeenAt: now, netRiskRewardRatio: 2, entryPrice: 100, evaluatedPrice: 105, atr1h: 5 }, // 5/5=1.0 ATR
      ];
      const { ranked, top5 } = rankQueueImpulseCandidates(candidates, now);
      expect(ranked.map(c => c.id)).toEqual(['2', '3', '1']); // възходящо по ATR-нормализирана дистанция до тригера, R:R-то (5>2>1) е огледално обратно - доказва че не то решава
      expect(top5.length).toBe(3); // без принудително запълване до 5
    });

    // ВТОРА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.3 - "кандидат с 0/4 и R:R
    // 1.29 изпреварва 3/4 с R:R 1.20. При еднакъв freshness bucket R:R
    // реално е водещ. Картата е само tie-break... свежест, развитие и
    // оставащ потенциал трябва да имат реална тежест." Точно
    // възпроизведеният случай, поправен - картата сега решава ПРЕДИ R:R
    // (ЕТАП II, т.4, 29.12.2026 - и ПРЕДИ новата действителна близост до
    // тригера, която замести R:R изцяло).
    it('т.3 (втора проверка) - 0/4 карта с по-добро R:R НЕ трябва да изпреварва 3/4 карта с по-слабо R:R в СЪЩИЯ freshness bucket - картата решава ПРЕДИ R:R', () => {
      const now = FIXED_NOW;
      const weakerMapBetterRR = { symbol: 'WEAKUSDT', firstSeenAt: now, netRiskRewardRatio: 1.29, mapCountMet: 0 };
      const strongerMapWorseRR = { symbol: 'STRONGUSDT', firstSeenAt: now, netRiskRewardRatio: 1.20, mapCountMet: 3 };
      expect(compareQueueImpulseCandidates(strongerMapWorseRR, weakerMapBetterRR, now)).toBeLessThan(0); // 3/4 ПРЕДИ 0/4, въпреки по-слабото R:R
    });
  });

  describe('formatQueueImpulseMexcStatus - реюзва calcMexcExecutionConfirmed, без нова класификация', () => {
    it('липсваща котировка -> "няма котировка"', () => {
      expect(formatQueueImpulseMexcStatus(null, false)).toBe('няма котировка');
    });
    it('потвърдена изпълнимост -> "потвърдена (venue)"', () => {
      expect(formatQueueImpulseMexcStatus({ venue: 'mexc_futures' }, true)).toBe('потвърдена (mexc_futures)');
    });
    it('непотвърдена, с 24ч обем -> "непотвърдена (venue, 24ч обем $N)"', () => {
      expect(formatQueueImpulseMexcStatus({ venue: 'mexc_futures', amount24: 54321 }, false)).toBe('непотвърдена (mexc_futures, 24ч обем $54321)');
    });
  });

  // ПРЕРАБОТЕНО (задача №68, 27.12.2026) - чете episode.top5Candidate
  // (makeTop5Episode по-горе), НЕ стария queueShadowSignal.
  describe('runQueueImpulseTop5Ranking - пул-широк цикъл, собствените критерии на собственика', () => {
    it('6 валидни кандидата -> 5 получават Telegram (TOP 5), 6-ят СЪЩО се проследява (queueImpulseRank), БЕЗ Telegram', async () => {
      Date.now = () => FIXED_NOW;
      const telegramCalls = [];
      globalThis.fetch = router(telegramCalls);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const pool = [];
      // ЕТАП II, т.4 (29.12.2026) - нарочно ОБРАТНО на symbol/id реда спрямо
      // дистанцията до тригера (candidate 1 e НАЙ-ДАЛЕЧ, candidate 6 е
      // НАЙ-БЛИЗО), за да докаже, че подредбата идва от действителната
      // близост до тригера, не от alphabetical/id съвпадение. netRR също
      // нарочно ОБРАТНО на очаквания ранг - ако R:R все още решаваше,
      // редът щеше да е 1..6, не 6..1.
      for (let i = 1; i <= 6; i++) {
        const id = `evt-top5-${i}`, symbol = `TOP5${i}USDT`;
        // atr1h: 1 (еднакво за 6-те) - ЕТАП II, т.5 ТРЕТИ КРЪГ (31.12.2026) -
        // идва от top5Candidate.atr1h (пресен, смятан заедно с
        // lastEvaluatedPrice), НЕ member.firstAnalysisAtr1h - запазва същия
        // относителен ред, доказва реален ATR-based ranking пуска (не null fallback).
        const episode = makeTop5Episode(id, symbol, { netRR: i * 0.5, entryPrice: 100, lastEvaluatedPrice: 100 + (7 - i), atr1h: 1 });
        await kv.put(`mrepisode:${id}`, JSON.stringify(episode));
        pool.push({ id, symbol, active: true, lastPrice: 100 });
      }
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      expect(telegramCalls.length).toBe(5); // точно TOP 5, не 6
      for (let i = 1; i <= 6; i++) {
        const episode = JSON.parse(kv.m.get(`mrepisode:evt-top5-${i}`));
        expect(episode.queueImpulseRank).toBeTruthy();
        expect(episode.queueImpulseRank.rank).toBe(7 - i); // възходящо по дистанция до тригера -> обратен ранг на i
        if (i >= 2) expect(episode.queueImpulseTop5Notified).toBeTruthy(); // ранг 1..5 = i=6..2
        else expect(episode.queueImpulseTop5Notified).toBeUndefined(); // i=1 (ранг 6, най-далеч) - проследен, НЕ известен
      }
    });

    it('повторен цикъл СЪС СЪЩАТА причина -> НЕ изпраща дублирано Telegram известие', async () => {
      Date.now = () => FIXED_NOW;
      const telegramCalls = [];
      globalThis.fetch = router(telegramCalls);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const episode = makeTop5Episode('evt-dedup', 'DEDUPUSDT', { netRR: 2.0 });
      await kv.put('mrepisode:evt-dedup', JSON.stringify(episode));
      const pool = [{ id: 'evt-dedup', symbol: 'DEDUPUSDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      expect(telegramCalls.length).toBe(1);
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW + 60000); // следващ тик, нищо не се е променило
      expect(telegramCalls.length).toBe(1); // без ново известие
    });

    it('episode.top5Candidate (ENTRY/SL/TP) остава НЕПИПНАТ от ранкинг цикъла - само rank/notified wrapper полета се пишат', async () => {
      Date.now = () => FIXED_NOW;
      globalThis.fetch = router([]);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
      const episode = makeTop5Episode('evt-frozen', 'FROZENUSDT', { netRR: 1.8 });
      const frozenCandidateBefore = JSON.stringify(episode.top5Candidate);
      await kv.put('mrepisode:evt-frozen', JSON.stringify(episode));
      const pool = [{ id: 'evt-frozen', symbol: 'FROZENUSDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW + 3600000); // втори цикъл, различен час
      const saved = JSON.parse(kv.m.get('mrepisode:evt-frozen'));
      expect(JSON.stringify(saved.top5Candidate)).toBe(frozenCandidateBefore); // байт-идентичен ENTRY/SL/TP
      expect(saved.ss.entry).toBeNull(); // НЕ пипа живия ENTRY статус на episode-а
    });

    it('вече ЗРЯЛ episode (episode.ss.entry зададен) -> изключен от ранкинга (defense-in-depth, вече не е "в опашката"), без грешка', async () => {
      Date.now = () => FIXED_NOW;
      globalThis.fetch = router([]);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
      const episode = makeTop5Episode('evt-mature5', 'MATURE5USDT', { netRR: 5.0 }); // иначе щеше да спечели TOP 1
      episode.ss.entry = { direction: 'long', at: FIXED_NOW - 1000, price: 100, mode: 'mean_reversion' };
      await kv.put('mrepisode:evt-mature5', JSON.stringify(episode));
      const pool = [{ id: 'evt-mature5', symbol: 'MATURE5USDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-mature5'));
      expect(saved.queueImpulseRank).toBeUndefined(); // не участва в ранкинга - вече зрял реален сигнал
    });

    // established (т.6, 27.12.2026) - "EARLY ENTRY не изключва автоматично
    // същата възможност от TOP 5" - episode.earlyEntry вече означава "тая
    // КОНКРЕТНА възможност е била показана на собственика", огледално на
    // episode.ss.entry по-горе за реален MR ENTRY.
    it('episode.earlyEntry вече зададен (EARLY ENTRY вече показан на собственика) -> изключен от TOP5 ранкинга, без дублирано известие', async () => {
      Date.now = () => FIXED_NOW;
      const telegramCalls = [];
      globalThis.fetch = router(telegramCalls);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const episode = makeTop5Episode('evt-earlyentry', 'EARLYUSDT', { netRR: 5.0 }); // иначе щеше да спечели TOP 1
      episode.earlyEntry = { at: FIXED_NOW - 60000, direction: 'long', mechanism: 'a', entryPrice: 100, sl: 95, tp: 115 };
      await kv.put('mrepisode:evt-earlyentry', JSON.stringify(episode));
      const pool = [{ id: 'evt-earlyentry', symbol: 'EARLYUSDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-earlyentry'));
      expect(saved.queueImpulseRank).toBeUndefined(); // не участва в ранкинга - вече показана EARLY ENTRY възможност
      expect(telegramCalls.length).toBe(0); // без дублирано TOP5 известие
    });

    it('episode без top5Candidate изобщо (никога не е имало показваем пропуск) -> не участва в ранкинга, без грешка', async () => {
      Date.now = () => FIXED_NOW;
      globalThis.fetch = router([]);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-nocand' }), 'NOCANDUSDT', FIXED_NOW);
      await kv.put('mrepisode:evt-nocand', JSON.stringify(episode));
      const pool = [{ id: 'evt-nocand', symbol: 'NOCANDUSDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-nocand'));
      expect(saved.queueImpulseRank).toBeUndefined();
    });

    // ВТОРА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.1 - "mock тест: кандидат с
    // оценка отпреди 60 мин успешно стига до изпращане. Въведи реална
    // проверка на свежестта непосредствено преди класиране и известяване."
    it('т.1 (втора проверка) - top5Candidate.lastEvaluatedAt отпреди 60 мин (episode НЕ е преоценен тоя цикъл) -> ИЗКЛЮЧЕН от ранкинга/известията, не остарял TOP5', async () => {
      Date.now = () => FIXED_NOW;
      const telegramCalls = [];
      globalThis.fetch = router(telegramCalls);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const episode = makeTop5Episode('evt-stale60', 'STALE60USDT', { netRR: 5.0, lastEvaluatedAt: FIXED_NOW - 60 * 60000 }); // 60 мин стар, иначе щеше да спечели TOP 1
      await kv.put('mrepisode:evt-stale60', JSON.stringify(episode));
      const pool = [{ id: 'evt-stale60', symbol: 'STALE60USDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-stale60'));
      expect(saved.queueImpulseRank).toBeUndefined(); // ПРЕДИ поправката - участваше и дори печелеше TOP1
      expect(telegramCalls.length).toBe(0);
    });

    // ТРЕТА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.2 - "допуска оценка отпреди
    // 10 минути, въпреки че не е преоценена в настоящия цикъл. В mock тест
    // тя стигна до изпращане. Покажи само реално актуални кандидати за
    // този цикъл." 10 мин < 20-мин прозореца (предходната поправка) -
    // точно примерът, който показва защо тоя праг сам по себе си не стига -
    // "актуален за ТОЯ цикъл" изисква lastEvaluatedAt===now, не "скорошен".
    it('т.2 (трета проверка) - top5Candidate.lastEvaluatedAt отпреди 10 мин (В рамките на старите 20 мин, но НЕ преоценен ТОЯ цикъл) -> ИЗКЛЮЧЕН от ранкинга/известията', async () => {
      Date.now = () => FIXED_NOW;
      const telegramCalls = [];
      globalThis.fetch = router(telegramCalls);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const episode = makeTop5Episode('evt-stale10', 'STALE10USDT', { netRR: 5.0, lastEvaluatedAt: FIXED_NOW - 10 * 60000 }); // 10 мин стар, иначе щеше да спечели TOP1
      await kv.put('mrepisode:evt-stale10', JSON.stringify(episode));
      const pool = [{ id: 'evt-stale10', symbol: 'STALE10USDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-stale10'));
      expect(saved.queueImpulseRank).toBeUndefined(); // ПРЕДИ тая поправка - 10 мин < 20-мин прозореца, преминаваше
      expect(telegramCalls.length).toBe(0);
    });

    it('т.2 (трета проверка, контролен случай) - top5Candidate.lastEvaluatedAt === now (реално преоценен ТОЯ цикъл) -> УЧАСТВА в ранкинга/известията, не регресия', async () => {
      Date.now = () => FIXED_NOW;
      const telegramCalls = [];
      globalThis.fetch = router(telegramCalls);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const episode = makeTop5Episode('evt-fresh0', 'FRESH0USDT', { netRR: 5.0, lastEvaluatedAt: FIXED_NOW });
      await kv.put('mrepisode:evt-fresh0', JSON.stringify(episode));
      const pool = [{ id: 'evt-fresh0', symbol: 'FRESH0USDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-fresh0'));
      expect(saved.queueImpulseRank).toBeTruthy();
      expect(telegramCalls.length).toBe(1);
    });

    // Т.4 (втора проверка) - "Queued ranking използва member.lastPrice,
    // която може да е цена от първоначалната аномалия; FastLook не я
    // обновява. Покажи цената от последната реална TOP5 оценка."
    it('т.4 (втора проверка) - member.lastPrice стара/различна от реалната TOP5 оценка -> съобщението използва episode.top5Candidate.lastEvaluatedPrice, НЕ member.lastPrice', async () => {
      Date.now = () => FIXED_NOW;
      const telegramCalls = [];
      globalThis.fetch = router(telegramCalls);
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const episode = makeTop5Episode('evt-staleprice', 'STALEPRICEUSDT', { netRR: 2.0 });
      episode.top5Candidate.lastEvaluatedPrice = 123.45; // реалната цена при последната оценка
      await kv.put('mrepisode:evt-staleprice', JSON.stringify(episode));
      // member.lastPrice - стара цена от първоначалната аномалия (queued, НЕ опреснена от FastLook).
      const pool = [{ id: 'evt-staleprice', symbol: 'STALEPRICEUSDT', active: false, lastPrice: 55.0 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      expect(telegramCalls.length).toBe(1);
      expect(telegramCalls[0].text).toContain('123.45'); // реалната TOP5 оценена цена
      expect(telegramCalls[0].text).not.toContain('55'); // НЕ старата пулова цена
    });

    // ТРЕТА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.4 - "firstNotifiedAt все
    // още получава началното now на цикъла, не момента на успешната
    // доставка." Симулираме реално мрежово забавяне при sendTelegram-ия
    // await (Date.now() се "придвижва" точно когато Telegram router-ът
    // отговори) - честният delivery timestamp трябва да е ТОЗИ по-късен
    // момент, не цикловия FIXED_NOW.
    it('т.4 (трета проверка) - firstNotifiedAt/queueImpulseTop5Notified.at = РЕАЛНИЯТ delivery timestamp (СЛЕД sendTelegram await-а), не цикловия now', async () => {
      let mockNow = FIXED_NOW;
      Date.now = () => mockNow;
      const deliveredAt = FIXED_NOW + 3000; // реално мрежово забавяне (3с) при самата доставка
      globalThis.fetch = async (url, options) => {
        const s = String(url);
        if (s.includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        if (s.includes('api.telegram.org')) {
          mockNow = deliveredAt; // "мрежовото забавяне" вече е минало, Telegram ТОКУ-ЩО е потвърдил доставка
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: -1 }), { status: 503 });
      };
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'top5-chat' };
      const episode = makeTop5Episode('evt-realdeliver', 'REALDELIVERUSDT', { netRR: 2.0 });
      episode.top5History = [{
        direction: 'long', firstSeenAt: episode.top5Candidate.firstSeenAt, firstNotifiedAt: null,
        endedAt: null, endedReason: null, earlyEntryAt: null, ssEntryAt: null, version: 2, // TOP5_LOGIC_VERSION, established текуща стойност
      }];
      await kv.put('mrepisode:evt-realdeliver', JSON.stringify(episode));
      const pool = [{ id: 'evt-realdeliver', symbol: 'REALDELIVERUSDT', active: true, lastPrice: 100 }];
      await runQueueImpulseTop5Ranking(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-realdeliver'));
      expect(saved.queueImpulseTop5Notified.at).toBe(deliveredAt); // НЕ FIXED_NOW (цикловия момент)
      expect(saved.top5History[0].firstNotifiedAt).toBe(deliveredAt);
    });

    it('wiring - runMrPoolAnalysis извиква runQueueImpulseTop5Ranking в собствен try/catch, СЛЕД exited-цикъла, ПРЕДИ финалния catch (структурна проверка)', () => {
      const idx = workerSrc.indexOf('async function runMrPoolAnalysis(');
      expect(idx).toBeGreaterThan(-1);
      const callIdx = workerSrc.indexOf('await runQueueImpulseTop5Ranking(env, savedPoolState, now);', idx);
      expect(callIdx).toBeGreaterThan(idx);
      const fnEnd = workerSrc.indexOf('\nasync function ', callIdx); // следващата top-level функция
      const tailBlock = workerSrc.slice(callIdx, fnEnd > -1 ? fnEnd : callIdx + 500);
      expect(tailBlock).toContain('catch (e) { console.error(`QUEUE IMPULSE TOP 5 ranking error:');
    });
  });
});

// ЖОКЕР КОРЕКЦИЯ (20.12.2026) - 4 технически проблема, докладвани от
// собственика след проверка на commit 5ef5e82, преди DEPLOY одобрението:
// (1) QUEUE IMPULSE трябва да оценява ОЩЕ queued (без активен слот)
//     кандидати, не само active; (2) Telegram трябва да е действително
//     отделен канал (chat_id), не стария; (3) queueImpulseTop5Notified.at
//     само при потвърдена доставка, неуспех не блокира повторен опит;
//     (4) TP/SL в една свещ -> нееднозначен резултат, не произволен
//     приоритет. Всяка точка - функционален тест, не само структурен.

// evaluateTop5CandidateForEpisode (задача №68, 27.12.2026, "TOP 5 като
// система за предварително предупреждение") - директни тестове на самата
// derivация shadow.{a,b}.lastMiss -> episode.top5Candidate, виж пълния
// коментар над функцията в worker.js за контекста (ORDERUSDT/ATUSDT/SWARMSUSDT
// контролни случаи, т.6 от директивата на собственика) и емпиричната
// проверка (shadow.signal.at === earlyEntry.at, нулево изпреварване).
describe('evaluateTop5CandidateForEpisode (задача №68, 27.12.2026) - предварително предупреждение от lastMiss, не от замразения signal', () => {
  const FIXED_NOW = 1800000000000;

  function baseEpisode(id, symbol) {
    return buildMrEpisodeFromEvent(sampleEvent({ id }), symbol, FIXED_NOW);
  }

  it('показваема причина (net_rr_below_threshold) от мех. А, .at === now -> създава top5Candidate с firstSeenAt = now (ПЪРВИ път)', () => {
    const episode = baseEpisode('evt-t5-1', 'T5ONEUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108, minutesSinceImpulseStart: 7 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toEqual({
      mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW, lastEvaluatedAt: FIXED_NOW,
      // mrDetectedAt/impulseStartAt - т.2 от втората проверка (28.12.2026) -
      // отделни, честно пресметнати от episode.mr.detected (established,
      // секунди*1000) и minutesSinceImpulseStart (impulseStartAt = now - 7мин).
      mrDetectedAt: episode.mr.detected * 1000, impulseStartAt: FIXED_NOW - 7 * 60000,
      lastEvaluatedPrice: 100,
      // ЕТАП II, т.5 ТРЕТИ КРЪГ (31.12.2026) - marketResult тук няма atr1h -> честно null (UNKNOWN), не фабрикуван.
      atr1h: null,
      reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108, minutesSinceImpulseStart: 7,
    });
  });

  it('СЪЩИЯТ mechanism+direction slot на следващ тик -> firstSeenAt ЗАМРЪЗВА (т.3 "без изкуствено обновяване на началния момент"), lastEvaluatedAt се обновява', () => {
    const episode = baseEpisode('evt-t5-2', 'T5TWOUSDT');
    episode.top5Candidate = {
      mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 600000, lastEvaluatedAt: FIXED_NOW - 300000,
      reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108, minutesSinceImpulseStart: 7,
    };
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.3, entryPrice: 101, primarySl: 95, primaryTp: 109, minutesSinceImpulseStart: 12 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 101 }, FIXED_NOW);
    expect(episode.top5Candidate.firstSeenAt).toBe(FIXED_NOW - 600000); // НЕЗАМЕНЕНО
    expect(episode.top5Candidate.lastEvaluatedAt).toBe(FIXED_NOW); // обновено
    expect(episode.top5Candidate.netRiskRewardRatio).toBe(1.3); // данните се опресняват
  });

  it('смяна на mechanism/direction slot (мех. А long -> мех. Б short) -> т.5 "нова независима възможност" - firstSeenAt СЕ НУЛИРА, не продължение', () => {
    const episode = baseEpisode('evt-t5-3', 'T5THREEUSDT');
    episode.top5Candidate = {
      mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 600000, lastEvaluatedAt: FIXED_NOW - 300000,
      reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108, minutesSinceImpulseStart: 7,
    };
    episode.earlyEntryShadow = {
      a: { lastMiss: null },
      b: { long: { lastMiss: null }, short: { lastMiss: { at: FIXED_NOW, reason: 'still_volatile_after_swing', netRiskRewardRatio: null } } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(episode.top5Candidate.mechanism).toBe('b');
    expect(episode.top5Candidate.direction).toBe('short');
    expect(episode.top5Candidate.firstSeenAt).toBe(FIXED_NOW); // НОВА поява, не наследена
  });

  it('НЕ показваема причина (no_impulse_detected - нито сигнал, нито предстоящ потенциал) -> БЕЗ top5Candidate', () => {
    const episode = baseEpisode('evt-t5-4', 'T5FOURUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'no_impulse_detected', netRiskRewardRatio: null } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(false);
    expect(episode.top5Candidate).toBeUndefined();
  });

  it('lastMiss.at != now (стар, от предходен тик) -> НЕ се подхваща (не показваем ТОЯ тик)', () => {
    const episode = baseEpisode('evt-t5-5', 'T5FIVEUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW - 60000, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(false);
    expect(episode.top5Candidate).toBeUndefined();
  });

  // ЕТАП II, т.4 (29.12.2026) - R:R изрично изваден от тоя избор. a има
  // по-доброто R:R (5.0 vs 1.0), но по-слаба свежест (по-отдавнашно начало
  // на импулса, minutesSinceImpulseStart по-голямо) - ако R:R все още
  // решаваше тук, a щеше да спечели; вместо това b печели по свежест.
  it('няколко показваеми slot-а едновременно (мех. А и мех. Б long) -> по-свежият (по-малко minutesSinceImpulseStart) печели, R:R вече без участие', () => {
    const episode = baseEpisode('evt-t5-6', 'T5SIXUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 5.0, entryPrice: 100, primarySl: 95, primaryTp: 105, minutesSinceImpulseStart: 18 } },
      b: { long: { lastMiss: { at: FIXED_NOW, reason: 'still_volatile_after_swing', netRiskRewardRatio: 1.0, entryPrice: 100, primarySl: 96, primaryTp: 110, minutesSinceImpulseStart: 4 } }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(episode.top5Candidate.mechanism).toBe('b'); // 4 < 18 минути от началото на импулса - по-свежо, независимо от по-слабото R:R
  });
  it('равна свежест (minutesSinceImpulseStart) -> действителна близост на текущата цена до entryPrice решава, R:R без участие', () => {
    const episode = baseEpisode('evt-t5-6b', 'T5SIXBUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 5.0, entryPrice: 90, primarySl: 85, primaryTp: 100, minutesSinceImpulseStart: 10 } },
      b: { long: { lastMiss: { at: FIXED_NOW, reason: 'still_volatile_after_swing', netRiskRewardRatio: 1.0, entryPrice: 99, primarySl: 95, primaryTp: 110, minutesSinceImpulseStart: 10 } }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW); // текуща цена 100 - b (entryPrice 99) е много по-близо от a (entryPrice 90)
    expect(episode.top5Candidate.mechanism).toBe('b');
  });

  it('episode.ss.entry зададен (реален MR ENTRY) -> top5Candidate се премахва (т.5 "премахвай при ENTRY")', () => {
    const episode = baseEpisode('evt-t5-7', 'T5SEVENUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 60000, lastEvaluatedAt: FIXED_NOW - 60000, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    episode.ss.entry = { direction: 'long', at: FIXED_NOW, price: 100, mode: 'mean_reversion' };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull();
  });

  it('episode.earlyEntry зададен (EARLY ENTRY вече показан на собственика) -> top5Candidate се премахва', () => {
    const episode = baseEpisode('evt-t5-8', 'T5EIGHTUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 60000, lastEvaluatedAt: FIXED_NOW - 60000, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    episode.earlyEntry = { at: FIXED_NOW, direction: 'long', mechanism: 'a', entryPrice: 100, sl: 95, tp: 108 };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull();
  });

  it('изтекла валидност (QUEUE_TIMELY_ENTRY_WINDOW_MIN=20 от lastEvaluatedAt, "изчерпан потенциал") -> премахва се, И queueImpulseRank/Notified wrapper-ите се нулират (т.5 - бъдеща нова поява не е потисната от стар запис)', () => {
    const episode = baseEpisode('evt-t5-9', 'T5NINEUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 30 * 60000, lastEvaluatedAt: FIXED_NOW - 21 * 60000, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    episode.queueImpulseRank = { rank: 1, reason: 'net_rr_below_threshold', updatedAt: FIXED_NOW - 21 * 60000 };
    episode.queueImpulseTop5Notified = { rank: 1, reason: 'net_rr_below_threshold', at: FIXED_NOW - 21 * 60000 };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull();
    expect(episode.queueImpulseRank).toBeNull();
    expect(episode.queueImpulseTop5Notified).toBeNull();
  });

  it('SL пробит (sl_breached_needs_reassessment) -> обезсилено, премахва се', () => {
    const episode = baseEpisode('evt-t5-10', 'T5TENUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 60000, lastEvaluatedAt: FIXED_NOW - 60000, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 94.5, c5Closed: [{ openTime: FIXED_NOW - 300000, open: 96, high: 96.2, low: 94.4, close: 94.5, volume: 1 }] }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull();
  });

  it('TP достигнат (tp_reached - потенциалът вече се е реализирал, не е повече "предстоящ") -> премахва се', () => {
    const episode = baseEpisode('evt-t5-11', 'T5ELEVENUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 60000, lastEvaluatedAt: FIXED_NOW - 60000, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 109, c5Closed: [{ openTime: FIXED_NOW - 300000, open: 107, high: 109.2, low: 106.9, close: 109, volume: 1 }] }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull();
  });

  it('без earlyEntryShadow изобщо (никога нито един тик на evaluateEarlyEntryShadowForMember) -> без грешка, без top5Candidate', () => {
    const episode = baseEpisode('evt-t5-12', 'T5TWELVEUSDT');
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(false);
    expect(episode.top5Candidate).toBeUndefined();
  });

  // ОБЩ МЕХАНИЗЪМ (емпирично established от трите контролни случая на
  // собственика - ORDERUSDT/ATUSDT/SWARMSUSDT, 26.12.2026, виж доклада,
  // изпратен в тая сесия) - shadow.signal.at СЪВПАДА 1:1 с earlyEntry.at
  // (нулево изпреварване), докато lastMiss се опреснява на ВСЕКИ тик преди
  // това. Точните исторически lastMiss стойности за трите символа НЕ са
  // запазени никъде (полето се презаписва на всеки тик, без история) -
  // "без ретроспективно фабрикуване на възможности" - затова тук
  // представителен, не byte-идентичен фиксчър, демонстриращ самия механизъм:
  // показваем lastMiss на тик ПРЕДИ earlyEntry тика -> top5Candidate вече
  // съществува преди реалния ENTRY (нулево закъснение от самия механизъм,
  // за разлика от documented 35-мин/грешен-60-мин-прозорец лаг на стария
  // detectLocalImpulseMove път).
  it('представителен сценарий - показваем lastMiss 10 мин ПРЕДИ earlyEntry тика -> top5Candidate вече съществува преди реалния ENTRY', () => {
    const episode = baseEpisode('evt-t5-13', 'T5THIRTEENUSDT');
    const tBeforeEntry = FIXED_NOW - 10 * 60000;
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: tBeforeEntry, direction: 'short', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.15, entryPrice: 0.020070, primarySl: 0.020300, primaryTp: 0.019500, minutesSinceImpulseStart: 10 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 0.020070 }, tBeforeEntry);
    expect(episode.top5Candidate).toBeTruthy(); // показан ПРЕДИ реалния ENTRY
    expect(episode.top5Candidate.firstSeenAt).toBe(tBeforeEntry);
    // На следващия тик (реалния earlyEntry момент) - episode.earlyEntry се задава,
    // top5Candidate трябва да се премахне (вече показана реална възможност).
    episode.earlyEntry = { at: FIXED_NOW, direction: 'short', mechanism: 'a', entryPrice: 0.020070, sl: 0.020300, tp: 0.019500 };
    evaluateTop5CandidateForEpisode(episode, { price: 0.020070 }, FIXED_NOW);
    expect(episode.top5Candidate).toBeNull();
  });

  // ВТОРА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026) - 6 конкретни несъответствия,
  // всяко възпроизведено от собственика върху commit 3e9f072, всяко
  // потвърдено тук с директен regression тест.

  // Т.1 - "ОСТАРЕЛИ КАНДИДАТИ: когато следващият тик даде
  // no_impulse_detected, старият top5Candidate остава" - възпроизведено и
  // поправено: без РЕКОНФИРМАЦИЯ на СЪЩАТА посока тоя тик -> премахва се,
  // не оставя стар запис.
  it('т.1 (втора проверка) - следващ тик без показваем slot за СЪЩАТА посока (напр. no_impulse_detected) -> top5Candidate СЕ ПРЕМАХВА, не остава мълчаливо', () => {
    const episode = baseEpisode('evt-t5-14', 'T5FOURTEENUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 300000, lastEvaluatedAt: FIXED_NOW - 300000, lastEvaluatedPrice: 100, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'no_impulse_detected', netRiskRewardRatio: null } }, // импулсът вече изчезнал тоя тик
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull(); // ПРЕДИ поправката - оставаше, защото slots.length===0 излизаше рано
  });

  // Т.1 (runQueueImpulseTop5Ranking страна) - "кандидат с оценка отпреди 60
  // мин успешно стига до изпращане" - вижда се в отделния describe по-долу
  // (runQueueImpulseTop5Ranking - freshness gate).

  // Т.2 - "ЗАМРАЗЕНА СВЕЖЕСТ: при непрекъснат lastMiss кандидатът остава
  // активен и след 25 мин, защото срокът е от lastEvaluatedAt" -
  // възпроизведено: lastEvaluatedAt се опреснява ВСЕКИ тик (реконфирмиран),
  // firstSeenAt е отпреди 25 мин (>20мин QUEUE_TIMELY_ENTRY_WINDOW_MIN) ->
  // сега СЕ премахва (анкерирано на firstSeenAt, не lastEvaluatedAt).
  // ТРЕТА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.1 - "подадох един и същ
  // импулс на всеки 5 мин. На 25-ата минута кандидатът се затваря като
  // stale, но В СЪЩИЯ тик се създава отново с firstSeenAt=now... Замрази
  // истинския импулсен анкер." Поправка над предходната версия на тоя тест
  // (която НЕ слагаше mrDetectedAt/impulseStartAt на фиктурата, затова
  // случайно НЕ хващаше бъга) - СЪЩИЯТ импулс (mrDetectedAt/impulseStartAt
  // съвпадат) не бива да отваря нова поява веднага след staleness.
  it('т.1 (трета проверка) - СЪЩИЯТ импулс подаван на всеки 5 мин, кандидатът изтича като stale на 25-ата минута -> НЕ се отваря отново тоя тик (замразен импулсен анкер, без доказан нов импулс)', () => {
    const episode = baseEpisode('evt-t5-15', 'T5FIFTEENUSDT');
    const impulseStartAt = FIXED_NOW - 32 * 60000; // стабилен анкер на СЪЩИЯ импулс, established по-горе
    episode.top5Candidate = {
      mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 25 * 60000, lastEvaluatedAt: FIXED_NOW - 5 * 60000,
      lastEvaluatedPrice: 100, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108,
      mrDetectedAt: episode.mr.detected * 1000, impulseStartAt,
    };
    episode.earlyEntryShadow = {
      // СЪЩИЯТ импулс (minutesSinceImpulseStart=32 -> impulseStartAt=FIXED_NOW-32*60000, ИДЕНТИЧЕН) - реконфирмиран ТОЧНО тоя тик
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108, minutesSinceImpulseStart: 32 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true); // премахнат (removed=true), но БЕЗ заместител
    expect(episode.top5Candidate).toBeNull(); // блокирано отваряне - НЕ фабрикуван нов firstSeenAt=now
    expect(episode.top5ExpiredAnchors.long).toBe(impulseStartAt);
  });

  it('т.1 (трета проверка) - НОВ, различен импулс (друг impulseStartAt) СЛЕД изтекла поява -> разрешено честно ново отваряне, firstSeenAt=now', () => {
    const episode = baseEpisode('evt-t5-15b', 'T5FIFTEENBUSDT');
    const oldImpulseStartAt = FIXED_NOW - 40 * 60000;
    episode.top5Candidate = {
      mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 25 * 60000, lastEvaluatedAt: FIXED_NOW - 5 * 60000,
      lastEvaluatedPrice: 100, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108,
      mrDetectedAt: episode.mr.detected * 1000, impulseStartAt: oldImpulseStartAt,
    };
    episode.earlyEntryShadow = {
      // ГЕНУИННО НОВ импулс (minutesSinceImpulseStart=3, съвсем различен anchor от oldImpulseStartAt)
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 102, primarySl: 97, primaryTp: 112, minutesSinceImpulseStart: 3 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 102 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeTruthy();
    expect(episode.top5Candidate.firstSeenAt).toBe(FIXED_NOW); // честно нова поява
    expect(episode.top5Candidate.impulseStartAt).toBe(FIXED_NOW - 3 * 60000);
  });

  // Изрично БЕЗ реконфирмация тоя тик - демонстрира "честно изтекла,
  // отпаднала" версия на СЪЩИЯ сценарий (без slot да стане наличен веднага
  // СЪЩИЯ тик) - top5Candidate остава null, не замразен.
  it('т.2 (втора проверка) - изтекла поява (firstSeenAt отпреди 25 мин) БЕЗ реконфирмация тоя тик -> top5Candidate=null, без заместител', () => {
    const episode = baseEpisode('evt-t5-15b', 'T5FIFTEENBUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 25 * 60000, lastEvaluatedAt: FIXED_NOW - 300000, lastEvaluatedPrice: 100, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW); // без earlyEntryShadow
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull();
  });

  // Т.2 - "смяна на механизма или посоката не доказва самостоятелен нов
  // импулс" - смяна на МЕХАНИЗЪМ (А->Б) при СЪЩАТА посока е продължение, НЕ
  // нова поява (огледално на старите тестове по-горе, където посоката
  // СЪЩО се сменя - тук изрично САМО механизмът).
  it('т.2 (втора проверка) - смяна на МЕХАНИЗЪМ (А->Б), СЪЩАТА посока (long) -> firstSeenAt ЗАПАЗЕН, НЕ нулиран (мех. смяна сама по себе си не е нов импулс)', () => {
    const episode = baseEpisode('evt-t5-16', 'T5SIXTEENUSDT');
    episode.top5Candidate = { mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 600000, lastEvaluatedAt: FIXED_NOW - 300000, lastEvaluatedPrice: 100, reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1, entryPrice: 100, primarySl: 95, primaryTp: 108 };
    episode.earlyEntryShadow = {
      a: { lastMiss: null }, // мех. А вече не показваем тоя тик
      b: { long: { lastMiss: { at: FIXED_NOW, reason: 'still_volatile_after_swing', netRiskRewardRatio: 1.3, entryPrice: 101, primarySl: 96, primaryTp: 110 } }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 101 }, FIXED_NOW);
    expect(episode.top5Candidate.mechanism).toBe('b');
    expect(episode.top5Candidate.direction).toBe('long'); // СЪЩАТА посока
    expect(episode.top5Candidate.firstSeenAt).toBe(FIXED_NOW - 600000); // ЗАПАЗЕН, не нулиран
  });

  // Т.3 - "кандидат с обещаващ импулс, но още недостатъчен обем/
  // потвърждение на структурата" - TOP5_SHOWABLE_MISS_REASONS разширен с
  // причини, при които swing/impulse ВЕЧЕ е открит, само ЕДНО конкретно
  // условие still pending (не "нямаме данни изобщо").
  it('т.3 (втора проверка) - no_valid_sl_or_tp (импулс открит, SL/TP ОЩЕ не изчислими) -> ВЕЧЕ показваема причина', () => {
    const episode = baseEpisode('evt-t5-17', 'T5SEVENTEENUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'no_valid_sl_or_tp', netRiskRewardRatio: null } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeTruthy();
    expect(episode.top5Candidate.reason).toBe('no_valid_sl_or_tp');
  });

  // Т.3б - "Shadow .signal се замразява, дори LIVE гейтът да откаже...
  // Използвай наличните актуални FastLook/map/gate-miss данни, без промяна
  // на LIVE гейта" - episode.earlyEntryGateMiss (established,
  // attemptEarlyEntryLivePromotion - НЕ пипнат тук) се опреснява ВСЕКИ тик,
  // докато LIVE гейтът продължава да отказва, дори shadow.signal вече
  // замразен - показваме тая "чакаща гейта" възможност, БЕЗ да пипаме гейта.
  it('т.3б (втора проверка) - shadow.signal замразен (еligible), LIVE гейт ОЩЕ отказва ТОЯ тик (earlyEntryGateMiss.at===now) -> показваем "чакащ гейта" TOP5 кандидат, от вече замразения signal', () => {
    const episode = baseEpisode('evt-t5-18', 'T5EIGHTEENUSDT');
    episode.earlyEntryShadow = {
      a: { signal: { direction: 'long', at: FIXED_NOW - 600000, netRiskRewardRatio: 1.6, entryPrice: 100, primarySl: 95, primaryTp: 112, minutesSinceImpulseStart: 15 }, lastMiss: null },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    episode.earlyEntryGateMiss = { at: FIXED_NOW, direction: 'long', mechanism: 'a', reason: 'mexc_quote_stale' };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeTruthy();
    expect(episode.top5Candidate.direction).toBe('long');
    expect(episode.top5Candidate.netRiskRewardRatio).toBe(1.6); // от замразения signal, не от lastMiss
    expect(episode.top5Candidate.reason).toBe('mexc_quote_stale');
  });

  // ТРЕТА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.1 (продължение) - "свеж
  // earlyEntryGateMiss с reason=too_late се приема за TOP5 кандидат...
  // изключи терминалните причини, включително too_late." too_late значи
  // "прозорецът на тоя импулс вече изтече" - терминално, за разлика от
  // т.3б по-горе (mexc_quote_stale - все още "чакащо", не терминално).
  it('т.1 (трета проверка) - earlyEntryGateMiss.reason=too_late (терминално - прозорецът на импулса изтече) -> НЕ показваем TOP5 кандидат, дори signal-ът да е замразен', () => {
    const episode = baseEpisode('evt-t5-18b', 'T5EIGHTEENBUSDT');
    episode.earlyEntryShadow = {
      a: { signal: { direction: 'long', at: FIXED_NOW - 600000, netRiskRewardRatio: 1.6, entryPrice: 100, primarySl: 95, primaryTp: 112, minutesSinceImpulseStart: 15 }, lastMiss: null },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    episode.earlyEntryGateMiss = { at: FIXED_NOW, direction: 'long', mechanism: 'a', reason: 'too_late' };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(changed).toBe(false);
    expect(episode.top5Candidate).toBeFalsy();
  });

  // ЧЕТВЪРТА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.1 - "замразен shadow.a.
  // signal с at=T и minutesSinceImpulseStart=10 се комбинира всеки тик с
  // актуален earlyEntryGateMiss (volume_below_live_threshold). На T+25 мин
  // същият сигнал отново отваря TOP5 кандидат, защото изчисляваш
  // impulseStartAt=now-10мин, вместо signal.at-10мин. Истинският анкер е
  // T-10, а новият погрешно става T+15." Директна проверка на самото
  // изчисление (без anchor-freeze блокировка) - изолира точно бъга.
  it('т.1 (четвърта проверка) - gate-pending slot от ЗАМРАЗЕН signal.at=T, now=T+25 -> top5Candidate.impulseStartAt = signal.at-10мин (T-10), НЕ now-10мин (T+15)', () => {
    const episode = baseEpisode('evt-t5-anchor-fix1', 'T5ANCHORFIXONEUSDT');
    const T = FIXED_NOW;
    episode.earlyEntryShadow = {
      a: { signal: { direction: 'long', at: T, netRiskRewardRatio: 1.4, entryPrice: 100, primarySl: 95, primaryTp: 112, minutesSinceImpulseStart: 10 }, lastMiss: null },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const evalNow = T + 25 * 60000; // 25 мин по-късно - СЪЩИЯТ замразен signal, актуален gate-miss тоя тик
    episode.earlyEntryGateMiss = { at: evalNow, direction: 'long', mechanism: 'a', reason: 'volume_below_live_threshold' };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, evalNow);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeTruthy();
    expect(episode.top5Candidate.impulseStartAt).toBe(T - 10 * 60000); // НЕ evalNow-10*60000 (= T+15)
  });

  // Пълна репродукция на owner-ския mock тест - СЪЩИЯТ замразен signal,
  // ПРЕДИШЕН top5Candidate (анкериран на истинския T-10) вече изтекъл като
  // stale на T+25 -> anchor-freeze (established, трета проверка) трябва
  // ДА разпознае СЪЩИЯ импулс (T-10===T-10) и да блокира повторното
  // отваряне - ПРЕДИ тая поправка грешният T+15 анкер НЕ съвпадаше с
  // замразения T-10, anchor-freeze-ът пропускаше реконструкцията.
  it('т.1 (четвърта проверка) - ПЪЛНА репродукция: изтекъл top5Candidate (анкер T-10) + gate-pending slot от СЪЩИЯ замразен signal на T+25 -> anchor-freeze разпознава СЪЩИЯ импулс, НЕ отваря отново', () => {
    const episode = baseEpisode('evt-t5-anchor-fix2', 'T5ANCHORFIXTWOUSDT');
    const T = FIXED_NOW;
    const trueAnchor = T - 10 * 60000;
    episode.top5Candidate = {
      mechanism: 'a', direction: 'long', firstSeenAt: T, lastEvaluatedAt: T, lastEvaluatedPrice: 100,
      reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.4, entryPrice: 100, primarySl: 95, primaryTp: 112,
      mrDetectedAt: episode.mr.detected * 1000, impulseStartAt: trueAnchor,
    };
    episode.earlyEntryShadow = {
      a: { signal: { direction: 'long', at: T, netRiskRewardRatio: 1.4, entryPrice: 100, primarySl: 95, primaryTp: 112, minutesSinceImpulseStart: 10 }, lastMiss: null },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    const evalNow = T + 25 * 60000; // кандидатът (firstSeenAt=T) вече е 25 мин стар -> stale
    episode.earlyEntryGateMiss = { at: evalNow, direction: 'long', mechanism: 'a', reason: 'volume_below_live_threshold' };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 100 }, evalNow);
    expect(changed).toBe(true); // премахнат (stale)
    expect(episode.top5Candidate).toBeNull(); // БЛОКИРАНО повторно отваряне - СЪЩИЯТ импулс, без доказан нов
    expect(episode.top5ExpiredAnchors.long).toBe(trueAnchor);
  });

  // Т.6 - "пълна фуния" - episode.top5History трябва да записва пълния
  // жизнен цикъл (откриване, известяване, отпадане/причина, последващ
  // ENTRY), ВЪПРЕКИ изчистването на episode.top5Candidate.
  it('т.6 (втора проверка) - нова поява отваря top5History запис; отпадане (stale) затваря го с endedReason, БЕЗ да губи историята', () => {
    const episode = baseEpisode('evt-t5-19', 'T5NINETEENUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(episode.top5History).toHaveLength(1);
    expect(episode.top5History[0].endedAt).toBeNull();
    // Следващ тик (5 мин по-късно, ВСЕ ОЩЕ в 20-мин прозореца - изолира
    // !reconfirmed от отделната firstSeenAt-staleness пътека, т.2 по-горе) -
    // кандидатът отпада (no_impulse_detected, непоказваем).
    const laterNow = FIXED_NOW + 5 * 60000;
    episode.earlyEntryShadow.a.lastMiss = { at: laterNow, direction: 'long', reason: 'no_impulse_detected', netRiskRewardRatio: null };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, laterNow);
    expect(episode.top5History).toHaveLength(1); // СЪЩИЯТ запис, затворен - не нов
    expect(episode.top5History[0].endedAt).toBe(laterNow);
    expect(episode.top5History[0].endedReason).toBe('not_reconfirmed');
  });

  it('т.6 (втора проверка) - graduated чрез earlyEntry -> top5History записът се затваря с endedReason=graduated_early_entry и earlyEntryAt', () => {
    const episode = baseEpisode('evt-t5-20', 'T5TWENTYUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    episode.earlyEntry = { at: FIXED_NOW + 60000, direction: 'long', mechanism: 'a', entryPrice: 100, sl: 95, tp: 112 };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW + 60000);
    expect(episode.top5History).toHaveLength(1);
    expect(episode.top5History[0].endedReason).toBe('graduated_early_entry');
    expect(episode.top5History[0].earlyEntryAt).toBe(FIXED_NOW + 60000);
  });

  // ТРЕТА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.3 - "TOP5 LONG, успешно
  // известен, последван 5 мин по-късно от EARLY SHORT, се отчита като
  // успешното предизвестие... Провери същата посока и същия импулс, преди
  // да запишеш graduation. При смяна на посоката затвори предишния запис с
  // причина, а не като успех."
  it('т.3 (трета проверка) - TOP5 LONG отворен, после EARLY SHORT (ПРОТИВОПОЛОЖНА посока, НЕСВЪРЗАНА възможност) -> top5History записът на LONG се затваря с superseded_by_unrelated_entry, НЕ graduated_early_entry', () => {
    const episode = baseEpisode('evt-t5-21', 'T5TWENTYONEUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    expect(episode.top5Candidate.direction).toBe('long');
    // 5 мин по-късно - НЕСВЪРЗАН EARLY SHORT (обратна посока) сработва на СЪЩИЯ episode.
    episode.earlyEntry = { at: FIXED_NOW + 5 * 60000, direction: 'short', mechanism: 'a', entryPrice: 90, sl: 95, tp: 80, minutesSinceImpulseStart: 2 };
    const changed = evaluateTop5CandidateForEpisode(episode, { price: 90 }, FIXED_NOW + 5 * 60000);
    expect(changed).toBe(true);
    expect(episode.top5Candidate).toBeNull();
    expect(episode.top5History).toHaveLength(1); // СЪЩИЯТ LONG запис, затворен - не нов
    expect(episode.top5History[0].endedReason).toBe('superseded_by_unrelated_entry'); // НЕ graduated_early_entry
    expect(episode.top5History[0].earlyEntryAt).toBeNull(); // без лъжлив кредит на конверсия
  });

  it('т.3 (трета проверка) - TOP5 LONG, после EARLY LONG (СЪЩАТА посока) -> коректно graduated_early_entry (контролен случай, не регресия)', () => {
    const episode = baseEpisode('evt-t5-22', 'T5TWENTYTWOUSDT');
    episode.earlyEntryShadow = {
      a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.1 } },
      b: { long: { lastMiss: null }, short: { lastMiss: null } },
    };
    evaluateTop5CandidateForEpisode(episode, { price: 100 }, FIXED_NOW);
    episode.earlyEntry = { at: FIXED_NOW + 5 * 60000, direction: 'long', mechanism: 'a', entryPrice: 101, sl: 95, tp: 112, minutesSinceImpulseStart: 2 };
    evaluateTop5CandidateForEpisode(episode, { price: 101 }, FIXED_NOW + 5 * 60000);
    expect(episode.top5History).toHaveLength(1);
    expect(episode.top5History[0].endedReason).toBe('graduated_early_entry');
    expect(episode.top5History[0].earlyEntryAt).toBe(FIXED_NOW + 5 * 60000);
  });
});

describe('ЖОКЕР КОРЕКЦИЯ (20.12.2026) - 4 технически проблема преди DEPLOY', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000 };
  function klinesFlat(price = 100) {
    return (interval, limit) => {
      const step = IV[interval] || 60000;
      const out = [];
      for (let i = limit - 1; i >= 0; i--) {
        const t = FIXED_NOW - (i + 1) * step;
        out.push([t, String(price), String(price * 1.002), String(price * 0.998), String(price), '1000', t + step - 1, '100000', 500, '300', '30000', '0']);
      }
      return out;
    };
  }
  function fastlookRouter(price = 100) {
    const klines = klinesFlat(price);
    return async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
  }
  // 4%+ импулсна 5м серия (над 2% MR_MISSED_OPPORTUNITY_PCT_THRESHOLD прага),
  // СЪЩИЯТ формат като detectLocalImpulseMove очаква - реюзвана от няколко
  // теста по-долу (т.1 follow-up, 20.12.2026).
  function build5mImpulseCandles(now, startPrice, endPrice) {
    const candles = [];
    const steps = 12;
    for (let i = steps; i >= 0; i--) {
      const price = startPrice + (endPrice - startPrice) * ((steps - i) / steps);
      candles.push({ openTime: now - i * IV['5m'], open: price, high: price + 0.05, low: price - 0.05, close: price, volume: 1 });
    }
    return candles;
  }
  // Флет 15м серия (константно ниво ± малък range) - "достатъчно богата"
  // FastLook история (>=56 затворени свещи -> >=14 синтетични 1ч след 4x
  // агрегация -> ATR(14) смятаем) за buildQueueFastLookMarketResult.
  // `count` под 56 умишлено симулира "недостатъчни данни" (т.2 follow-up).
  function build15mFlatCandles(count, price, range, endTime) {
    const candles = [];
    for (let i = 0; i < count; i++) {
      candles.push({ openTime: endTime - (count - i) * IV['15m'], open: price, high: price + range, low: price - range, close: price, volume: 10 });
    }
    return candles;
  }

  describe('т.1 follow-up (20.12.2026, "валиден ENTRY преди получаване на слот") - buildQueueFastLookMarketResult: ATR/структурни нива от FastLook 5м/15м данни, нулева нова мрежова заявка', () => {
    it('evaluateQueueImpulseForQueuedMember - queued член (active:false) с импулсна серия през FastLook-тип свещи -> episode СЕ оценява (queueShadowSignal ИЛИ queueImpulseNoEntry), НЕ се пропуска мълчаливо', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jq1' }), 'JQ1USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jq1', JSON.stringify(episode));
      const queuedMember = { id: 'evt-jq1', symbol: 'JQ1USDT', active: false, lastPrice: 100 };
      const c5 = build5mImpulseCandles(FIXED_NOW, 100, 104);
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW);
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-jq1'));
      // ПРЕДИ тая поправка - episode НИКОГА не се пипаше тук (queued членове
      // изобщо не минаваха през processMrPoolMember) - сега И двете полета
      // отсъстващи би било регресия.
      expect(saved.queueShadowSignal || saved.queueImpulseNoEntry).toBeTruthy();
    });

    it('МР КАРТА А/Б/В/Г - РАВНИ УСЛОВИЯ queued/active (т.2, 25.12.2026 план) - queued член получава episode.map СЪЩО, не само active (computeMrMapConditions/updateMrMapFlags вече се викат и от evaluateQueueImpulseForQueuedMember)', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jqmap1' }), 'JQMAP1USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jqmap1', JSON.stringify(episode));
      const queuedMember = { id: 'evt-jqmap1', symbol: 'JQMAP1USDT', active: false, lastPrice: 100 };
      // ЖОКЕР одит (25.12.2026, собственик) - МР КАРТА Б вече ползва
      // computeMrMapImpulseCondition (detectFreshImpulseAtr >=0.50xATR +
      // обем >=1.00x медианата), НЕ старото detectLocalImpulseMove(5%).
      // 15 "исторически" свещи (извън 20-мин/4-свещния lookback прозорец)
      // с голям диапазон -> голяма ATR база; после реален пресен пробив в
      // последните 4 свещи + обем над медианата на последната свещ; +1
      // "текуща отворена" свещ накрая, която buildQueueFastLookMarketResult
      // маха (.slice(0,-1)), огледално на останалите тестове в тоя файл.
      const SPAN5M = 300000;
      const histBase = Array.from({ length: 15 }, (_, i) => ({ openTime: FIXED_NOW - (19 - i) * SPAN5M, open: 100, high: 100.1, low: 99.9, close: 100, volume: 1 }));
      const extremeC = { openTime: FIXED_NOW - 4 * SPAN5M, open: 100, high: 100.1, low: 99.9, close: 100, volume: 1 };
      const confirm1 = { openTime: FIXED_NOW - 3 * SPAN5M, open: 100, high: 105, low: 100, close: 104, volume: 1 };
      const confirm2 = { openTime: FIXED_NOW - 2 * SPAN5M, open: 104, high: 108, low: 103, close: 107, volume: 1 };
      const lastClosed = { openTime: FIXED_NOW - SPAN5M, open: 107, high: 110, low: 106, close: 109, volume: 500 };
      const stillOpen = { openTime: FIXED_NOW, open: 109, high: 109.5, low: 108.5, close: 109.2, volume: 1 };
      const c5 = [...histBase, extremeC, confirm1, confirm2, lastClosed, stillOpen];
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW);
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-jqmap1'));
      expect(saved.map).toBeTruthy();
      expect(saved.map.a.met).toBe(true); // А (RADAR) - самото съществуване на episode.mr
      expect(saved.map.b.met).toBe(true); // Б (ИМПУЛС) - пресен liveImpulse от FastLook свещите
      expect(saved.map.c.met).toBe(false); // В (SCANNER) - никога не е минал през scanSymbolSignals, честно false (без mrsigstate запис)
      expect(saved.map.d.met).toBeNull(); // Г (MEXC) - marketResult няма priceSource -> честно "нямаме данни", НЕ фабрикация
      expect(saved.map.countMet).toBe(2);
    });

    it('МР КАРТА - queued член БЕЗ реален импулс/MEXC данни -> buildQueueImpulseTop5Message показва ✓/✗/? коректно, НЕ фиксираното "----" от преди поправката', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jqmap2' }), 'JQMAP2USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jqmap2', JSON.stringify(episode));
      const queuedMember = { id: 'evt-jqmap2', symbol: 'JQMAP2USDT', active: false, lastPrice: 100 };
      const c5 = build5mImpulseCandles(FIXED_NOW, 100, 104);
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW);
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-jqmap2'));
      expect(saved.queueShadowSignal).toBeTruthy();
      const text = buildQueueImpulseTop5Message({
        candidate: { episode: saved, symbol: 'JQMAP2USDT', direction: 'long', mechanism: 'a', reason: 'net_rr_below_threshold', currentPrice: 104, firstSeenAt: FIXED_NOW, netRiskRewardRatio: 1.5, entryPrice: 100, primarySl: 95, primaryTp: 115, minutesSinceImpulseStart: 10 },
        rank: 1, mexcLivePrice: null, mexcExecutionConfirmed: false, now: FIXED_NOW,
      });
      // 4% < MR_IMPULSE_MIN_MOVE_PCT(5%) -> Б честно ✗ (не фабрикуван импулс); В ✗ (без mrsigstate); Г ? (без MEXC priceSource) -> само А ✓
      expect(text).toContain('Карта А/Б/В/Г: ✓✗✗? (1/4)');
    });

    it('МР КАРТА - episode.map изцяло отсъстващ (никога нито един тик) -> buildQueueImpulseTop5Message показва "????" (ЕДИНЕН "?" език), НЕ стария отделен "----" символ', () => {
      const fakeEpisode = {};
      const text = buildQueueImpulseTop5Message({
        candidate: { episode: fakeEpisode, symbol: 'NOMAPUSDT', direction: 'long', mechanism: 'a', reason: 'net_rr_below_threshold', currentPrice: 100, firstSeenAt: FIXED_NOW, netRiskRewardRatio: 1.5, entryPrice: 100, primarySl: 98, primaryTp: 106, minutesSinceImpulseStart: null },
        rank: 1, mexcLivePrice: null, mexcExecutionConfirmed: false, now: FIXED_NOW,
      });
      expect(text).toContain('Карта А/Б/В/Г: ???? (0/4)');
    });

    it('ВАЛИДЕН ENTRY ОТ СТРУКТУРНИ НИВА (не само ATR fallback) - FastLook 15м флет база под пробива дава реален support/ATR -> primarySl идва от "support", зоната е admissible, нетно R:R >= 1', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jq1b' }), 'JQ1BUSDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jq1b', JSON.stringify(episode));
      const queuedMember = { id: 'evt-jq1b', symbol: 'JQ1BUSDT', active: false, lastPrice: 100 };
      const c5 = build5mImpulseCandles(FIXED_NOW, 100, 104);
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW); // база ТОЧНО под пробива - реален, близък support
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-jq1b'));
      expect(saved.queueShadowSignal).toBeTruthy();
      const exp = saved.queueShadowSignal.experimental;
      expect(exp.notificationSuppressed).toBe(false);
      expect(exp.primarySl).not.toBeNull();
      expect(exp.primarySlSource).toBe('support'); // СТРУКТУРНО ниво, не atr_fallback
      expect(exp.dataQuality).not.toContain('no_atr_entry_zone_degraded'); // реален ATR от синтетични 1ч свещи
      expect(exp.dataQuality).not.toContain('sl_atr_fallback_only');
      expect(exp.practicalEntryZone.admissible).toBe(true);
      expect(exp.costs.netRiskRewardRatio).toBeGreaterThanOrEqual(1);
    });

    it('ЧЕСТНО: ГЕНУИННО недостатъчни данни (само 10 от нужните >=56 затворени 15м свещи за синтетичен ATR(14)) -> queueImpulseNoEntry с конкретна причина, НЕ фабрикуван trade plan', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jq2' }), 'JQ2USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jq2', JSON.stringify(episode));
      const queuedMember = { id: 'evt-jq2', symbol: 'JQ2USDT', active: false, lastPrice: 100 };
      const c5 = build5mImpulseCandles(FIXED_NOW, 100, 104);
      const c15 = build15mFlatCandles(10, 103, 0.3, FIXED_NOW); // под 56 -> atr1h null
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-jq2'));
      expect(saved.queueImpulseNoEntry).toBeTruthy();
      expect(typeof saved.queueImpulseNoEntry.reason).toBe('string');
      expect(saved.queueShadowSignal).toBeUndefined();
    });

    it('evaluateQueueImpulseForQueuedMember - защита active:true подаден по грешка -> връща, НИКОГА не пипа episode (само queued пътя)', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jq3' }), 'JQ3USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jq3', JSON.stringify(episode));
      const activeMember = { id: 'evt-jq3', symbol: 'JQ3USDT', active: true, lastPrice: 100 };
      const c5 = [{ openTime: FIXED_NOW, open: 104, high: 105, low: 103, close: 104, volume: 1 }];
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW);
      await evaluateQueueImpulseForQueuedMember(env, activeMember, c5, c15, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-jq3'));
      expect(saved.queueShadowSignal).toBeUndefined();
      expect(saved.queueImpulseNoEntry).toBeUndefined();
    });

    it('evaluateQueueImpulseForQueuedMember - НИКОГА не пипа самия member обект (priority/опашка остават строго непроменени)', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jq4' }), 'JQ4USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jq4', JSON.stringify(episode));
      const queuedMember = { id: 'evt-jq4', symbol: 'JQ4USDT', active: false, lastPrice: 100, priority: 2 };
      const memberBefore = JSON.stringify(queuedMember);
      const c5 = [{ openTime: FIXED_NOW, open: 104, high: 105, low: 103, close: 104, volume: 1 }];
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW);
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      expect(JSON.stringify(queuedMember)).toBe(memberBefore);
    });

    it('wiring - runMrFastLookBackstopForPool извиква QUEUE IMPULSE оценка за ОЩЕ queued член, ползвайки СЪЩИТЕ вече изтеглени FastLook свещи (нулев допълнителен мрежов fetch)', async () => {
      Date.now = () => FIXED_NOW;
      let fetchCallCount = 0;
      const router = fastlookRouter(100);
      globalThis.fetch = async (...args) => { fetchCallCount++; return router(...args); };
      const kv = makeKv();
      const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-jqw' }), 'JQWUSDT', FIXED_NOW);
      await kv.put('mrepisode:evt-jqw', JSON.stringify(episode));
      const pool = [{ id: 'evt-jqw', symbol: 'JQWUSDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];
      await runMrFastLookBackstopForPool(env, pool, FIXED_NOW);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-jqw'));
      // Флет серия (fastlookRouter(100)) - ТУК проверяваме само че FastLook
      // самият запис се е случил (wiring-ът достига функцията), не конкретен
      // резултат.
      expect(kv.m.get('mrfastlook:evt-jqw')).toBeTruthy();
      // fetchCallCount (25.12.2026, Жокер одит т.4/т.8 follow-up, "единна
      // дефиниция" - ЗАМЕСТВА старата POC/VP-разстояние targetDirection
      // проверка) - тая конкретна флет фикстура произвежда ТОЧНО 0.50xATR
      // импулс (математически артефакт на ±0.2% диапазона в klinesFlat,
      // независим от price) - старата POC-базирана структурна проверка
      // случайно го блокираше (targetDirection излизаше 'short', противно
      // на импулса), новата 15м-диапазон проверка коректно го смята
      // НЕУТРАЛЕН (lastClose вътре в диапазона на предходните 6 15м свещи).
      // Етап I.3 (29.12.2026, т.4 follow-up) - мех. Б вече ИЗРИЧНО изисква и
      // evaluateMrRegimeStructureBreakConfirmed5m.brokeInDirection (реален
      // close пробив на предходния 5м диапазон), не само detectMrRegimeQuietReversal.
      // Флетовата серия тук (klinesFlat - close е буквално КОНСТАНТЕН на всяка
      // свещ) математически НЕ може да произведе такъв пробив -> гейтът вече
      // честно СПИРА тук (WAIT), преди изобщо да стигне до живата MEXC
      // проверка - 0 дублиран mrPoolDirectionWait fetch, само 2 (FastLook
      // 5м+15м), без MEXC повикване.
      expect(fetchCallCount).toBe(2);
      expect(saved.earlyEntryGateMiss.reason).toBe('direction_engine_wait:reversal_structure_not_confirmed');
      expect(saved.earlyEntryGateMiss.mechanism).toBe('b');
    });

    // ПОПРАВКА 25.12.2026 (собственик - "FastLook backstop изключва вече
    // записаните earlyEntry... обслужвай БЕЗ нов анализ на кандидата", реален
    // случай XLM/HIVE/TUT - queued членове с вече излязъл earlyEntry и
    // неуспешна Telegram доставка, НИКОГА повторно посетени от backstop-а).
    describe('ПОПРАВКА - FastLook backstop обслужва delivery retry за queued член с ВЕЧЕ записан earlyEntry, БЕЗ нов FastLook/candidate анализ', () => {
      function deliveryRouter({ mexcPrice = 100.1, mexcOk = true, now = FIXED_NOW } = {}) {
        const calls = { klines: 0, mexc: 0, telegram: 0, whatsapp: 0 };
        const fn = async (url) => {
          const s = String(url);
          if (s.includes('/klines')) { calls.klines++; return new Response(JSON.stringify({ code: -1 }), { status: 503 }); }
          if (s.includes('/contract/ticker')) {
            calls.mexc++;
            if (!mexcOk) return new Response(JSON.stringify({ code: -1 }), { status: 503 });
            return new Response(JSON.stringify({ success: true, data: { lastPrice: String(mexcPrice), bid1: String(mexcPrice - 0.1), ask1: String(mexcPrice + 0.1), fundingRate: '0.0001', amount24: '500000', timestamp: now } }), { status: 200 });
          }
          if (s.includes('api.telegram.org')) { calls.telegram++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
          if (s.includes('api.textmebot.com')) { calls.whatsapp++; return new Response('OK', { status: 200 }); }
          return new Response(JSON.stringify({ code: -1 }), { status: 503 });
        };
        return { fn, calls };
      }
      // at = 6 мин преди `now` - отвъд EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS
      // (5 мин, retry вече позволен), minutesSinceImpulseStart=10 ->
      // impulseStartAt = now-16мин, ВСЕ ОЩЕ в 20-мин прозореца (условие 5).
      function earlyEntryEpisode(id, symbol, telegramDelivery, now, overrides = {}) {
        const at = now - 6 * 60000;
        const episode = buildMrEpisodeFromEvent(sampleEvent({ id }), symbol, at);
        episode.earlyEntry = {
          id: `${id}:long:${at}`, at, direction: 'long',
          mechanism: 'b', entryPrice: 100, sl: 95, tp: 110, maxChase: 101, netRiskRewardRatio: 1.88,
          minutesSinceImpulseStart: 10, totalCostPct: 0.1,
          delivery: { telegram: telegramDelivery, whatsapp: { status: 'sent', attempts: 1, lastAttemptAt: at, lastError: null, sentAt: at } },
          ...overrides,
        };
        return episode;
      }

      it('queued член, episode.earlyEntry.delivery.telegram="unknown" СЛЕД cooldown, условията ОЩЕ валидни -> retry изпраща, "sent", НУЛЕВ FastLook klines fetch', async () => {
        const now = FIXED_NOW;
        const { fn, calls } = deliveryRouter({ now });
        globalThis.fetch = fn;
        const kv = makeKv();
        const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tg-token', TELEGRAM_CHAT_ID: 'tg-chat', CALLMEBOT_PHONE: '+123', TEXTMEBOT_APIKEY: 'wa-key' };
        const episode = earlyEntryEpisode('evt-retry1', 'RETRY1USDT', {
          status: 'unknown', attempts: 1, lastAttemptAt: now - EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS - 1000, lastError: 'The operation was aborted', sentAt: null,
        }, now);
        await kv.put('mrepisode:evt-retry1', JSON.stringify(episode));
        await kv.put('mrfastlook:evt-retry1', JSON.stringify({ at: now - 60000 }));
        const pool = [{ id: 'evt-retry1', symbol: 'RETRY1USDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];
        await runMrFastLookBackstopForPool(env, pool, now);
        const saved = JSON.parse(kv.m.get('mrepisode:evt-retry1'));
        expect(saved.earlyEntry.delivery.telegram.status).toBe('sent');
        expect(saved.earlyEntry.delivery.telegram.attempts).toBe(2);
        expect(calls.klines).toBe(0); // нулев нов FastLook/candidate анализ
        expect(calls.mexc).toBeGreaterThanOrEqual(1); // revalidateEarlyEntryBeforeRetry
        expect(calls.telegram).toBe(1);
      });

      it('queued член, "unknown" delivery, но пазарът вече е отминал MAX CHASE -> retry НЕ изпраща, статус "expired", lastError honestly маркира причината', async () => {
        const now = FIXED_NOW;
        const { fn, calls } = deliveryRouter({ mexcPrice: 102, now }); // ask~102.1 >> maxChase 101
        globalThis.fetch = fn;
        const kv = makeKv();
        const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tg-token', TELEGRAM_CHAT_ID: 'tg-chat', CALLMEBOT_PHONE: '+123', TEXTMEBOT_APIKEY: 'wa-key' };
        const episode = earlyEntryEpisode('evt-retry2', 'RETRY2USDT', {
          status: 'unknown', attempts: 1, lastAttemptAt: now - EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS - 1000, lastError: 'The operation was aborted', sentAt: null,
        }, now);
        await kv.put('mrepisode:evt-retry2', JSON.stringify(episode));
        await kv.put('mrfastlook:evt-retry2', JSON.stringify({ at: now - 60000 }));
        const pool = [{ id: 'evt-retry2', symbol: 'RETRY2USDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];
        await runMrFastLookBackstopForPool(env, pool, now);
        const saved = JSON.parse(kv.m.get('mrepisode:evt-retry2'));
        expect(saved.earlyEntry.delivery.telegram.status).toBe('expired');
        expect(saved.earlyEntry.delivery.telegram.lastError).toBe('stale_at_retry:max_chase_exceeded');
        expect(calls.telegram).toBe(0); // никога не изпратен остарял сигнал
        expect(calls.klines).toBe(0);
      });

      it('queued член, episode.ss.entry (стандартен механизъм, НЕ earlyEntry) -> backstop-ът продължава да го пропуска изцяло, непроменено', async () => {
        const now = FIXED_NOW;
        const { fn, calls } = deliveryRouter();
        globalThis.fetch = fn;
        const kv = makeKv();
        const env = { ALERT_STATE: kv };
        const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-std1' }), 'STD1USDT', now - 20 * 60000);
        episode.ss.entry = now - 60000;
        await kv.put('mrepisode:evt-std1', JSON.stringify(episode));
        await kv.put('mrfastlook:evt-std1', JSON.stringify({ at: now - 60000 }));
        const pool = [{ id: 'evt-std1', symbol: 'STD1USDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];
        const result = await runMrFastLookBackstopForPool(env, pool, now);
        expect(result.attempted).toBe(0);
        expect(calls.klines).toBe(0);
        expect(calls.telegram).toBe(0);
      });

      describe('revalidateEarlyEntryBeforeRetry - директни unit тестове за всяко условие', () => {
        function fixtureEpisode(now, overrides = {}) {
          const at = now - 6 * 60000;
          return { symbol: 'REVALUSDT', earlyEntry: { at, direction: 'long', sl: 95, tp: 110, maxChase: 101, totalCostPct: 0.1, minutesSinceImpulseStart: 10, ...overrides } };
        }
        it('20-мин прозорец от началото на импулса изтекъл -> ok:false, reason stale_impulse_window, НУЛЕВ MEXC fetch', async () => {
          const now = FIXED_NOW;
          let mexcCalls = 0;
          globalThis.fetch = async (url) => { if (String(url).includes('/contract/ticker')) mexcCalls++; return new Response(JSON.stringify({ code: -1 }), { status: 503 }); };
          const episode = fixtureEpisode(now, { minutesSinceImpulseStart: QUEUE_TIMELY_ENTRY_WINDOW_MIN + 1 });
          const result = await revalidateEarlyEntryBeforeRetry(episode, now);
          expect(result).toEqual({ ok: false, reason: 'stale_impulse_window' });
          expect(mexcCalls).toBe(0);
        });
        it('MEXC котировка недостъпна/неизпълнима -> ok:false, reason mexc_execution_not_confirmed', async () => {
          const now = FIXED_NOW;
          globalThis.fetch = async () => new Response(JSON.stringify({ code: -1 }), { status: 503 });
          const episode = fixtureEpisode(now);
          const result = await revalidateEarlyEntryBeforeRetry(episode, now);
          expect(result).toEqual({ ok: false, reason: 'mexc_execution_not_confirmed' });
        });
        it('MAX CHASE вече отминат -> ok:false, reason max_chase_exceeded', async () => {
          const now = FIXED_NOW;
          const { fn } = deliveryRouter({ mexcPrice: 102, now }); // ask~102.1 >> maxChase 101
          globalThis.fetch = fn;
          const episode = fixtureEpisode(now);
          const result = await revalidateEarlyEntryBeforeRetry(episode, now);
          expect(result).toEqual({ ok: false, reason: 'max_chase_exceeded' });
        });
        it('нетно R:R от текущата изпълнима цена паднало под прага -> ok:false, reason net_rr_below_threshold', async () => {
          const now = FIXED_NOW;
          const { fn } = deliveryRouter({ mexcPrice: 100.1, now });
          globalThis.fetch = fn;
          // sl/tp нарочно близки до текущата цена - RR пада под QUEUE_TIMELY_ENTRY_MIN_NET_RR
          const episode = fixtureEpisode(now, { sl: 99, tp: 101, maxChase: 105 });
          const result = await revalidateEarlyEntryBeforeRetry(episode, now);
          expect(result.ok).toBe(false);
          expect(result.reason).toBe('net_rr_below_threshold');
        });
        it('всички условия минават (прозорец/MEXC/MAX CHASE/RR) -> ok:true', async () => {
          const now = FIXED_NOW;
          const { fn } = deliveryRouter({ mexcPrice: 100.1, now });
          globalThis.fetch = fn;
          const episode = fixtureEpisode(now);
          const result = await revalidateEarlyEntryBeforeRetry(episode, now);
          expect(result).toEqual({ ok: true });
        });
        // ПОПРАВКА 25.12.2026, втори кръг (собственик - "връща ok:true при
        // липсващи SL/TP/MAX CHASE. Липсващ час на импулса също заобикаля
        // срока. Това трябва да блокира доставката.") - липсваща
        // диагностика вече БЛОКИРА (fail-closed), не пропуска проверката.
        it('стар запис БЕЗ maxChase/sl/tp (legacy, отпреди тая поправка) -> ok:false, reason missing_revalidation_fields, нулев MEXC fetch (не можем да докажем валидност -> не блокираме чрез заобикаляне)', async () => {
          const now = FIXED_NOW;
          let mexcCalls = 0;
          globalThis.fetch = async (url) => { if (String(url).includes('/contract/ticker')) mexcCalls++; return new Response(JSON.stringify({ code: -1 }), { status: 503 }); };
          const episode = fixtureEpisode(now, { maxChase: null, sl: null, tp: null });
          const result = await revalidateEarlyEntryBeforeRetry(episode, now);
          expect(result).toEqual({ ok: false, reason: 'missing_revalidation_fields' });
          expect(mexcCalls).toBe(0);
        });
        it('липсващ час на импулса (minutesSinceImpulseStart:null) -> ok:false, reason missing_impulse_start, нулев MEXC fetch (не заобикаля 20-мин прозореца)', async () => {
          const now = FIXED_NOW;
          let mexcCalls = 0;
          globalThis.fetch = async (url) => { if (String(url).includes('/contract/ticker')) mexcCalls++; return new Response(JSON.stringify({ code: -1 }), { status: 503 }); };
          const episode = fixtureEpisode(now, { minutesSinceImpulseStart: null });
          const result = await revalidateEarlyEntryBeforeRetry(episode, now);
          expect(result).toEqual({ ok: false, reason: 'missing_impulse_start' });
          expect(mexcCalls).toBe(0);
        });
      });
    });
  });

  describe('т.1+2 follow-up END-TO-END (20.12.2026, "ИСКАМ работещ инструмент, който открива възможности навреме") - queued кандидат (НИКОГА active) -> импулс -> пълен виртуален ENTRY -> TOP 5 -> потвърдено публикуване', () => {
    afterEach(() => { globalThis.fetch = undefined; });

    it('queued кандидат (active:false през ЦЕЛИЯ тест) -> засечен импулс -> пълен виртуален ENTRY (SL от support, не само ATR) -> runQueueImpulseTop5Ranking го ранкира -> потвърдено публикуване в отделния Telegram канал', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'EXPERIMENTAL_CHAT' };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-e2e1' }), 'E2E1USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-e2e1', JSON.stringify(episode));
      const queuedMember = { id: 'evt-e2e1', symbol: 'E2E1USDT', active: false, lastPrice: 100 };

      // СТЪПКА 1 - QUEUE IMPULSE, докато кандидатът ОЩЕ чака слот (active:false).
      const c5 = build5mImpulseCandles(FIXED_NOW, 100, 104);
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW);
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      const afterQueueImpulse = JSON.parse(kv.m.get('mrepisode:evt-e2e1'));
      expect(afterQueueImpulse.queueShadowSignal).toBeTruthy();
      expect(afterQueueImpulse.queueShadowSignal.experimental.primarySlSource).toBe('support');
      expect(queuedMember.active).toBe(false); // ВСЕ ОЩЕ без активен слот

      // СТЪПКА 2 - TOP 5 ранкинг + Telegram доставка (currentPrice = последната
      // известна цена на queued члена, точно каквото runQueueImpulseTop5Ranking чете).
      // ПРЕРАБОТЕНО (задача №68) - episode.top5Candidate е отделен slot от
      // queueShadowSignal (established по-горе) - симулираме "предходен тик
      // вече е записал показваем building-пропуск" (собствената derivация
      // shadow.lastMiss -> top5Candidate има свой отделен тест suite).
      afterQueueImpulse.top5Candidate = {
        mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW, lastEvaluatedAt: FIXED_NOW,
        lastEvaluatedPrice: 104,
        reason: 'net_rr_below_threshold', netRiskRewardRatio: 1.5, entryPrice: 104, primarySl: 100, primaryTp: 112,
        minutesSinceImpulseStart: 10,
      };
      await kv.put('mrepisode:evt-e2e1', JSON.stringify(afterQueueImpulse));
      let telegramBody = null;
      globalThis.fetch = async (url, options) => {
        const s = String(url);
        if (s.includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        if (s.includes('api.telegram.org')) { telegramBody = JSON.parse(options.body); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
        return new Response(JSON.stringify({}), { status: 503 });
      };
      queuedMember.lastPrice = 104; // текуща цена, СЪЩАТА като entry - все още active:false
      await runQueueImpulseTop5Ranking(env, [queuedMember], FIXED_NOW);

      const afterRanking = JSON.parse(kv.m.get('mrepisode:evt-e2e1'));
      expect(afterRanking.queueImpulseRank).toBeTruthy();
      expect(afterRanking.queueImpulseRank.rank).toBe(1); // единствен кандидат -> TOP 1
      expect(afterRanking.queueImpulseTop5Notified).toBeTruthy(); // ПОТВЪРДЕНА доставка (established)
      expect(telegramBody).toBeTruthy();
      expect(telegramBody.chat_id).toBe('EXPERIMENTAL_CHAT'); // отделният канал (established)
      expect(queuedMember.active).toBe(false); // НИКОГА не е получил активен слот през целия тест
    });
  });

  describe('т.2 follow-up (20.12.2026, "реална повторна оценка") - queueImpulseNoEntry НЕ блокира повторна оценка при обновени свещи', () => {
    it('цикъл 1 - недостатъчни FastLook данни -> queueImpulseNoEntry; цикъл 2 - СЪЩИЯТ queued кандидат (active ОСТАВА false) с по-богати свещи -> достига queueShadowSignal', async () => {
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-retry2' }), 'RETRY2USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-retry2', JSON.stringify(episode));
      const queuedMember = { id: 'evt-retry2', symbol: 'RETRY2USDT', active: false, lastPrice: 100 };

      Date.now = () => FIXED_NOW;
      const c5Cycle1 = build5mImpulseCandles(FIXED_NOW, 100, 104);
      const c15Thin = build15mFlatCandles(10, 103, 0.3, FIXED_NOW); // недостатъчно за ATR
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5Cycle1, c15Thin, FIXED_NOW);
      let saved = JSON.parse(kv.m.get('mrepisode:evt-retry2'));
      expect(saved.queueImpulseNoEntry).toBeTruthy();
      expect(saved.queueShadowSignal).toBeUndefined();
      expect(queuedMember.active).toBe(false);

      const NOW2 = FIXED_NOW + 300000; // следващ тик, 5 мин по-късно
      Date.now = () => NOW2;
      const c5Cycle2 = build5mImpulseCandles(NOW2, 100, 104);
      const c15Rich = build15mFlatCandles(88, 103, 0.3, NOW2); // по-нови/по-богати свещи от СЪЩИЯ FastLook източник
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5Cycle2, c15Rich, NOW2);
      saved = JSON.parse(kv.m.get('mrepisode:evt-retry2'));
      // КЛЮЧОВАТА проверка на т.2 - предишният queueImpulseNoEntry НЕ е
      // блокирал тая втора оценка (ПРЕДИ тая поправка guard-ът щеше да върне
      // false веднага, episode-ът завинаги щеше да остане с queueImpulseNoEntry).
      expect(saved.queueShadowSignal).toBeTruthy();
      expect(queuedMember.active).toBe(false); // НИКОГА не е получил активен слот между циклите
    });

    it('wiring - runMrFastLookBackstopForPool: член с ВЕЧЕ съществуващ FastLook запис, но ОЩЕ неразрешен episode (нито queueShadowSignal, нито ss.entry) -> ПОВТОРЕН FastLook на следващия цикъл (НЕ блокиран от съществуващия mrfastlook: запис)', async () => {
      const kv = makeKv();
      const flatRouter = fastlookRouter(100);
      let fetchCallCount = 0;
      globalThis.fetch = async (...args) => { fetchCallCount++; return flatRouter(...args); };
      const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-recheck1' }), 'RECHECK1USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-recheck1', JSON.stringify(episode));
      const pool = [{ id: 'evt-recheck1', symbol: 'RECHECK1USDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];

      Date.now = () => FIXED_NOW;
      await runMrFastLookBackstopForPool(env, pool, FIXED_NOW); // цикъл 1 - флет данни, честно без резултат, НО mrfastlook: запис вече съществува
      expect(kv.m.get('mrfastlook:evt-recheck1')).toBeTruthy();
      const fetchCountAfterCycle1 = fetchCallCount;
      expect(fetchCountAfterCycle1).toBeGreaterThan(0);

      const NOW2 = FIXED_NOW + 300000;
      Date.now = () => NOW2;
      await runMrFastLookBackstopForPool(env, pool, NOW2); // цикъл 2 - episode ОЩЕ неразрешен -> трябва пак да опита FastLook
      expect(fetchCallCount).toBeGreaterThan(fetchCountAfterCycle1); // ПОВТОРЕН fetch, не пропуснат заради стария mrfastlook: запис
      globalThis.fetch = undefined;
    });

    it('wiring - runMrFastLookBackstopForPool: член с ВЕЧЕ captured queueShadowSignal И ЗАМРАЗЕН earlyEntryShadow (мех. А+Б двете посоки) -> НЕ се връща за повторен FastLook (разходът спира естествено)', async () => {
      const kv = makeKv();
      let fetchCallCount = 0;
      globalThis.fetch = async (...args) => { fetchCallCount++; return fastlookRouter(100)(...args); };
      const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-frozen2' }), 'FROZEN2USDT', FIXED_NOW);
      episode.queueShadowSignal = {
        at: FIXED_NOW, direction: 'long', movePctAtDetection: 4, impulseStartAt: FIXED_NOW, volumeSupport: null,
        anomalyContext: {}, experimental: { direction: 'long', entryPriceBinance: 100, primarySl: 95, primaryTp: 115, validUntil: FIXED_NOW + 3600000, costs: { netRiskRewardRatio: 2 }, notificationSuppressed: false },
      };
      // EARLY ENTRY ENGINE SHADOW (24.12.2026) - мех. А/Б ТРЯБВА ОЩЕ да са
      // замразени (signal != null), иначе runMrFastLookBackstopForPool вече
      // ГИ брои поотделно (виж теста веднага след тоя) и продължава да праща
      // за FastLook дори С да е замразен.
      episode.earlyEntryShadow = {
        a: { signal: { at: FIXED_NOW, direction: 'long', eligible: true }, lastMiss: null },
        b: {
          long: { signal: { at: FIXED_NOW, direction: 'long', eligible: true }, lastMiss: null },
          short: { signal: { at: FIXED_NOW, direction: 'short', eligible: true }, lastMiss: null },
        },
      };
      await kv.put('mrepisode:evt-frozen2', JSON.stringify(episode));
      await kv.put('mrfastlook:evt-frozen2', JSON.stringify({ status: 'ok', at: FIXED_NOW - 300000, symbol: 'FROZEN2USDT' }));
      const pool = [{ id: 'evt-frozen2', symbol: 'FROZEN2USDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];
      Date.now = () => FIXED_NOW;
      await runMrFastLookBackstopForPool(env, pool, FIXED_NOW);
      expect(fetchCallCount).toBe(0); // всички мех. (С+А+Б) замразени -> нулев FastLook разход
      globalThis.fetch = undefined;
    });
    it('EARLY ENTRY ENGINE SHADOW (24.12.2026) - queueShadowSignal (мех. С) замразен, НО мех. А/Б ОЩЕ не -> ПРОДЪЛЖАВА да се връща за FastLook ("проследяване на всички кандидати" не спира предсрочно)', async () => {
      const kv = makeKv();
      let fetchCallCount = 0;
      globalThis.fetch = async (...args) => { fetchCallCount++; return fastlookRouter(100)(...args); };
      const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-frozen3' }), 'FROZEN3USDT', FIXED_NOW);
      episode.queueShadowSignal = {
        at: FIXED_NOW, direction: 'long', movePctAtDetection: 4, impulseStartAt: FIXED_NOW, volumeSupport: null,
        anomalyContext: {}, experimental: { direction: 'long', entryPriceBinance: 100, primarySl: 95, primaryTp: 115, validUntil: FIXED_NOW + 3600000, costs: { netRiskRewardRatio: 2 }, notificationSuppressed: false },
      };
      // earlyEntryShadow липсва изцяло (никога оценено) - А/Б все още unresolved.
      await kv.put('mrepisode:evt-frozen3', JSON.stringify(episode));
      await kv.put('mrfastlook:evt-frozen3', JSON.stringify({ status: 'ok', at: FIXED_NOW - 300000, symbol: 'FROZEN3USDT' }));
      const pool = [{ id: 'evt-frozen3', symbol: 'FROZEN3USDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];
      Date.now = () => FIXED_NOW;
      await runMrFastLookBackstopForPool(env, pool, FIXED_NOW);
      expect(fetchCallCount).toBeGreaterThan(0); // А/Б все още unresolved -> FastLook продължава
      globalThis.fetch = undefined;
    });

    // ЖОКЕР ОДИТ Т.13, ВТОРО ДОПЪЛНЕНИЕ НА СОБСТВЕНИКА (25.12.2026) -
    // "активните и чакащите кандидати трябва да имат еднаква логика за
    // разпознаване на нов импулс след изтекла възможност" - СЪЩАТА
    // фикстура като предходния тест ("НЕ се връща за повторен FastLook"),
    // но с episode.earlyEntryConflict.expired:true - преди поправката,
    // членът би бил изключен ОЩЕ в горния guard, без шанс за
    // attemptEarlyEntryLivePromotion/maybeResetExpiredEarlyEntryOpportunity.
    it('wiring - член с ВЕЧЕ captured С+А+Б, НО с episode.earlyEntryConflict.expired:true -> ВСЕ ПАК се връща за FastLook (еднаква логика с активния пул, СЪЩИЯТ MR_FASTLOOK_MAX_BATCH таван, нулев нов тип заявка)', async () => {
      const kv = makeKv();
      let fetchCallCount = 0;
      globalThis.fetch = async (...args) => { fetchCallCount++; return fastlookRouter(100)(...args); };
      const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-expconflict' }), 'EXPCONFLICTUSDT', FIXED_NOW);
      episode.queueShadowSignal = {
        at: FIXED_NOW, direction: 'long', movePctAtDetection: 4, impulseStartAt: FIXED_NOW, volumeSupport: null,
        anomalyContext: {}, experimental: { direction: 'long', entryPriceBinance: 100, primarySl: 95, primaryTp: 115, validUntil: FIXED_NOW + 3600000, costs: { netRiskRewardRatio: 2 }, notificationSuppressed: false },
      };
      episode.earlyEntryShadow = {
        a: { signal: { at: FIXED_NOW, direction: 'long', eligible: true, minutesSinceImpulseStart: 25 }, lastMiss: null },
        b: {
          long: { signal: null, lastMiss: null },
          short: { signal: { at: FIXED_NOW - 26 * 60000, direction: 'short', eligible: true }, lastMiss: null },
        },
      };
      episode.earlyEntryConflict = { at: FIXED_NOW - 2 * 60000, directions: ['long', 'short'], expired: true };
      await kv.put('mrepisode:evt-expconflict', JSON.stringify(episode));
      await kv.put('mrfastlook:evt-expconflict', JSON.stringify({ status: 'ok', at: FIXED_NOW - 300000, symbol: 'EXPCONFLICTUSDT' }));
      const pool = [{ id: 'evt-expconflict', symbol: 'EXPCONFLICTUSDT', active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 }];
      Date.now = () => FIXED_NOW;
      await runMrFastLookBackstopForPool(env, pool, FIXED_NOW);
      // ПРЕДИ поправката - тоя член щеше да е изключен ОЩЕ в горния guard
      // (fetchCallCount===0, огледално на съседния "НЕ се връща" тест).
      expect(fetchCallCount).toBeGreaterThan(0);
    });

    it('evaluateQueueImpulseForQueuedMember - чакащ кандидат с изтекъл конфликт + ДЕЙСТВИТЕЛНО нов потвърден импулс в СЪЩИТЕ вече получени FastLook 5м свещи (нулев отделен lookup) -> освобождава opportunity-то, архивира историята', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-queued-resume' }), 'QUEUEDRESUMEUSDT', FIXED_NOW);
      const oldAnchorAt = FIXED_NOW - 25 * 60000; // >20 мин - прозорецът на 'long' вече изтекъл
      episode.earlyEntryShadow = {
        a: { signal: { at: FIXED_NOW, direction: 'long', minutesSinceImpulseStart: 25 }, lastMiss: null },
        b: { long: { signal: null, lastMiss: null }, short: { signal: { at: FIXED_NOW - 26 * 60000, direction: 'short' }, lastMiss: null } },
      };
      episode.earlyEntryConflict = { at: FIXED_NOW - 2 * 60000, directions: ['long', 'short'], expired: true };
      await kv.put('mrepisode:evt-queued-resume', JSON.stringify(episode));
      const queuedMember = { id: 'evt-queued-resume', symbol: 'QUEUEDRESUMEUSDT', active: false, lastPrice: 101.6 };
      // ДЕЙСТВИТЕЛНА корекция (>=0.5xATR от реалния synthetic 1ч ATR на
      // build15mFlatCandles по-долу) + потвърдено възобновяване СЛЕД
      // oldAnchorAt - СЪЩИТЕ c5 свещи, които FastLook И БЕЗ ТОВА тегли за
      // евентуален нов QUEUE IMPULSE опит, нулев отделен lookup само за
      // reset проверката.
      const c5 = [
        { openTime: oldAnchorAt, open: 100.8, high: 101, low: 100.5, close: 100.8, volume: 1000 },
        { openTime: oldAnchorAt + 300000, open: 100.8, high: 100.9, low: 100.0, close: 100.2, volume: 1000 }, // корекция
        { openTime: oldAnchorAt + 600000, open: 100.2, high: 101.6, low: 100.1, close: 101.5, volume: 1000 }, // възобновяване - close>101
        { openTime: oldAnchorAt + 900000, open: 101.5, high: 101.7, low: 101.4, close: 101.6, volume: 1000 },
        { openTime: oldAnchorAt + 1200000, open: 101.6, high: 101.8, low: 101.5, close: 101.7, volume: 1000 }, // "отворена" - маха се от buildQueueFastLookMarketResult
      ];
      const c15 = build15mFlatCandles(88, 101, 0.3, FIXED_NOW); // реален synthetic 1ч ATR, нулев отделен lookup
      let fetchCallCount = 0;
      globalThis.fetch = async () => { fetchCallCount++; return new Response(JSON.stringify({ code: -1 }), { status: 503 }); };
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW);
      globalThis.fetch = undefined;
      const saved = JSON.parse(kv.m.get('mrepisode:evt-queued-resume'));
      // освободено - старото изтекло 'long' opportunity вече НЕ е заклещено
      expect(saved.earlyEntryConflict == null || saved.earlyEntryConflict.expired === false).toBe(true);
      expect(saved.earlyEntryOpportunityHistory).toBeTruthy();
      expect(saved.earlyEntryOpportunityHistory.some(h => h.direction === 'long')).toBe(true);
      // ако reset-ът отвори нов LIVE гейт опит, той минава през СЪЩИЯ вече
      // позволен (мокнат) fetch - 0 МЕХАНИЧНО забранен отделен lookup е
      // нарушен само ако fetchCallCount>0 ЗА ДРУГ домейн - тук просто
      // потвърждаваме, че НЕ chrash-ва и episode се персистира коректно.
      expect(saved.id).toBe('evt-queued-resume');
    });
  });

  // ЗАДАЧА №55 (25.12.2026) - мех. Б (quiet-reversal) НИКОГА не беше
  // упражняван ПРЕЗ РЕАЛНИЯ queued вход (evaluateQueueImpulseForQueuedMember
  // -> buildQueueFastLookMarketResult), само директно върху ръчно подаден
  // marketResult в worker-early-entry-live-gate.test.js. Фикстурата по-долу
  // е верифицирана с debug скрипт (buildQueueFastLookMarketResult извикан
  // директно, преди теста) - синтетичният ATR1h/resistance идва от
  // РЕАЛНА 15м флет база (build15mFlatCandles), не хардкод.
  describe('задача №55 - мех. Б през РЕАЛНИЯ queued вход (evaluateQueueImpulseForQueuedMember), SHORT посока', () => {
    const NOTIFY_ENV_Q = { TELEGRAM_BOT_TOKEN: 'tg-token', TELEGRAM_CHAT_ID: 'tg-chat', CALLMEBOT_PHONE: '+123', TEXTMEBOT_APIKEY: 'wa-key' };
    function mexcAndNotifyRouter(price, now) {
      return async (url) => {
        const s = String(url);
        if (s.includes('/contract/ticker')) {
          return new Response(JSON.stringify({ success: true, data: { lastPrice: String(price), bid1: String(price - 0.1), ask1: String(price + 0.1), fundingRate: '0.0001', amount24: '500000', timestamp: now } }), { status: 200 });
        }
        if (s.includes('api.telegram.org')) return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
        if (s.includes('api.textmebot.com')) return new Response('OK', { status: 200 });
        return new Response(JSON.stringify({ code: -1 }), { status: 503 });
      };
    }
    // ЗАБЕЛЕЖКА: глобалният afterEach (началото на файла) вече възстановява
    // globalThis.fetch/Date.now след всеки тест - нулев допълнителен нужен тук.

    it('опашков член (active:false) - "тих обрат" SHORT в реалните FastLook 5м/15м свещи -> earlyEntry.mechanism==="b", direction==="short", доставено до двата канала', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv, ...NOTIFY_ENV_Q };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qb-short' }), 'QBSHORTUSDT', FIXED_NOW);
      await kv.put('mrepisode:evt-qb-short', JSON.stringify(episode));
      const queuedMember = { id: 'evt-qb-short', symbol: 'QBSHORTUSDT', active: false, lastPrice: 100 };
      const base = FIXED_NOW - 70 * IV['5m'];
      const c5 = [];
      for (let i = 0; i < 70; i++) c5.push({ openTime: base + i * IV['5m'], open: 100, high: 100.3, low: 99.7, close: 100, volume: 1000 });
      c5.push({ openTime: base + 70 * IV['5m'], open: 100, high: 100.5, low: 99.9, close: 100.4, volume: 1200 });    // свинг МАКСИМУМ
      c5.push({ openTime: base + 71 * IV['5m'], open: 100.4, high: 100.45, low: 100.25, close: 100.3, volume: 700 });
      c5.push({ openTime: base + 72 * IV['5m'], open: 100.3, high: 100.35, low: 100.1, close: 100.15, volume: 1000 }); // triggerLevel - low=100.1
      c5.push({ openTime: base + 73 * IV['5m'], open: 100.15, high: 100.2, low: 99.5, close: 99.6, volume: 1500 }); // финал - обемен скок + Етап I.3 реален close пробив под 99.7 (предходния 6-свещов диапазон)
      c5.push({ openTime: base + 74 * IV['5m'], open: 100.0, high: 100.05, low: 99.95, close: 100.0, volume: 10 }); // "отворена" - маха се от buildQueueFastLookMarketResult
      const now = base + 74 * IV['5m'] + 60000;
      const c15 = build15mFlatCandles(88, 100.5, 0.3, now); // 15м флет база близо до свинг МАКСИМУМА -> реален synthetic resistance над входа
      globalThis.fetch = mexcAndNotifyRouter(100.0, now);
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, now);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-qb-short'));
      expect(saved.earlyEntry).toBeTruthy();
      expect(saved.earlyEntry.mechanism).toBe('b');
      expect(saved.earlyEntry.direction).toBe('short');
      expect(saved.earlyEntry.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
      expect(saved.earlyEntry.delivery.telegram.status).toBe('sent');
      expect(saved.earlyEntry.delivery.whatsapp.status).toBe('sent');
      expect(queuedMember.active).toBe(false); // никога получил активен слот - чисто queued ENTRY
    }, 20000);

    it('без дублаж - втори FastLook тик СЛЕД вече записан earlyEntry -> НЕ презаписва/преизпраща, нулев допълнителен MEXC/Telegram/WhatsApp fetch', async () => {
      Date.now = () => FIXED_NOW;
      const kv = makeKv();
      const env = { ALERT_STATE: kv, ...NOTIFY_ENV_Q };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-qb-dedup' }), 'QBDEDUPUSDT', FIXED_NOW);
      episode.earlyEntry = {
        at: FIXED_NOW, direction: 'short', mechanism: 'b', entryPrice: 100, sl: 100.6, tp: 98.2, netRiskRewardRatio: 1.66,
        delivery: { telegram: { status: 'sent', attempts: 1, lastAttemptAt: FIXED_NOW, lastError: null, sentAt: FIXED_NOW }, whatsapp: { status: 'sent', attempts: 1, lastAttemptAt: FIXED_NOW, lastError: null, sentAt: FIXED_NOW } },
      };
      await kv.put('mrepisode:evt-qb-dedup', JSON.stringify(episode));
      const queuedMember = { id: 'evt-qb-dedup', symbol: 'QBDEDUPUSDT', active: false, lastPrice: 100 };
      const c5 = build5mImpulseCandles(FIXED_NOW, 100, 104); // съдържанието е без значение - дедуп guard-ът спира преди всякаква преоценка
      const c15 = build15mFlatCandles(88, 103, 0.3, FIXED_NOW);
      let fetchCallCount = 0;
      globalThis.fetch = async (...args) => { fetchCallCount++; return mexcAndNotifyRouter(100, FIXED_NOW)(...args); };
      await evaluateQueueImpulseForQueuedMember(env, queuedMember, c5, c15, FIXED_NOW + 60000);
      const saved = JSON.parse(kv.m.get('mrepisode:evt-qb-dedup'));
      expect(saved.earlyEntry.delivery.telegram.sentAt).toBe(FIXED_NOW); // непроменено
      expect(fetchCallCount).toBe(0); // нулев допълнителен мрежови разход при вече записан вход, дори през РЕАЛНИЯ queued вход
    });
  });

  describe('т.2 - Telegram действително отделен канал (chat_id), не стария чат', () => {
    afterEach(() => { globalThis.fetch = undefined; });

    it('maybeSendQueueImpulseTop5Notification праща към env.MR_TOP5_TELEGRAM_CHAT_ID, НЕ env.TELEGRAM_CHAT_ID', async () => {
      Date.now = () => FIXED_NOW;
      let capturedBody = null;
      globalThis.fetch = async (url, options) => {
        const s = String(url);
        if (s.includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        if (s.includes('api.telegram.org')) { capturedBody = JSON.parse(options.body); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
        return new Response(JSON.stringify({}), { status: 503 });
      };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-ch1' }), 'CH1USDT', FIXED_NOW);
      // ПРЕРАБОТЕНО (задача №68) - candidate вече четe episode.top5Candidate
      // (established), не queueShadowSignal.
      const candidate = { symbol: 'CH1USDT', direction: 'long', mechanism: 'a', reason: 'net_rr_below_threshold', currentPrice: 100, firstSeenAt: FIXED_NOW, netRiskRewardRatio: 2, entryPrice: 100, primarySl: 95, primaryTp: 115, episode };
      const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'OLD_CHAT', MR_TOP5_TELEGRAM_CHAT_ID: 'NEW_EXPERIMENTAL_CHAT' };
      await maybeSendQueueImpulseTop5Notification(env, candidate, 1, FIXED_NOW);
      expect(capturedBody.chat_id).toBe('NEW_EXPERIMENTAL_CHAT');
    });

    it('env.MR_TOP5_TELEGRAM_CHAT_ID НЕ е зададен -> НЕ праща изобщо (никога тих fallback към стария чат), записва отделна грешка', async () => {
      Date.now = () => FIXED_NOW;
      let fetchCalled = false;
      globalThis.fetch = async () => { fetchCalled = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
      const kv = makeKv();
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-ch2' }), 'CH2USDT', FIXED_NOW);
      await kv.put('mrepisode:evt-ch2', JSON.stringify(episode));
      const candidate = { symbol: 'CH2USDT', direction: 'long', mechanism: 'a', reason: 'net_rr_below_threshold', currentPrice: 100, firstSeenAt: FIXED_NOW, netRiskRewardRatio: 2, entryPrice: 100, primarySl: 95, primaryTp: 115, episode };
      const env = { ALERT_STATE: kv, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'OLD_CHAT' }; // БЕЗ MR_TOP5_TELEGRAM_CHAT_ID
      await maybeSendQueueImpulseTop5Notification(env, candidate, 1, FIXED_NOW);
      expect(fetchCalled).toBe(false); // изобщо не пробва мрежово извикване
      expect(episode.queueImpulseTop5Notified).toBeUndefined();
      expect(episode.queueImpulseTop5LastFailure).toBeTruthy();
      expect(episode.queueImpulseTop5LastFailure.delivery.ok).toBe(false);
    });
  });

  describe('т.3 - queueImpulseTop5Notified.at само при потвърдена доставка, неуспех не блокира повторен опит', () => {
    afterEach(() => { globalThis.fetch = undefined; });
    function makeCandidate(id, symbol) {
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id }), symbol, FIXED_NOW);
      return { symbol, direction: 'long', mechanism: 'a', reason: 'net_rr_below_threshold', currentPrice: 100, firstSeenAt: FIXED_NOW, netRiskRewardRatio: 2, entryPrice: 100, primarySl: 95, primaryTp: 115, episode };
    }
    it('неуспешна Telegram доставка -> queueImpulseTop5Notified ОСТАВА неустановен, queueImpulseTop5LastFailure носи грешката', async () => {
      Date.now = () => FIXED_NOW;
      globalThis.fetch = async (url) => {
        if (String(url).includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        return new Response(JSON.stringify({ ok: false, description: 'bad request' }), { status: 400 });
      };
      const candidate = makeCandidate('evt-fail1', 'FAIL1USDT');
      const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'NEW_CHAT' };
      await maybeSendQueueImpulseTop5Notification(env, candidate, 1, FIXED_NOW);
      expect(candidate.episode.queueImpulseTop5Notified).toBeUndefined();
      expect(candidate.episode.queueImpulseTop5LastFailure).toBeTruthy();
      expect(candidate.episode.queueImpulseTop5LastFailure.delivery.ok).toBe(false);
    });
    it('неуспех на цикъл N, успех на цикъл N+1 (СЪЩИЯТ ранг/причина) -> ВТОРИЯТ опит НЕ е блокиран от дедъп guard-а, queueImpulseTop5Notified се записва', async () => {
      Date.now = () => FIXED_NOW;
      const candidate = makeCandidate('evt-retry1', 'RETRY1USDT');
      const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'NEW_CHAT' };
      globalThis.fetch = async (url) => {
        if (String(url).includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        return new Response(JSON.stringify({ ok: false, description: 'timeout' }), { status: 504 });
      };
      await maybeSendQueueImpulseTop5Notification(env, candidate, 1, FIXED_NOW);
      expect(candidate.episode.queueImpulseTop5Notified).toBeUndefined();
      globalThis.fetch = async (url) => {
        if (String(url).includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };
      await maybeSendQueueImpulseTop5Notification(env, candidate, 1, FIXED_NOW + 60000); // СЪЩИЯ ранг/причина
      expect(candidate.episode.queueImpulseTop5Notified).toBeTruthy();
      expect(candidate.episode.queueImpulseTop5Notified.rank).toBe(1);
    });
    it('успешна доставка -> queueImpulseTop5Notified.at записан, ПОВТОРЕН цикъл СЪС СЪЩИЯ ранг/причина НЕ праща повторно (дедъп guard непроменен)', async () => {
      Date.now = () => FIXED_NOW;
      const candidate = makeCandidate('evt-ok1', 'OK1USDT');
      const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'NEW_CHAT' };
      let sendCount = 0;
      globalThis.fetch = async (url) => {
        if (String(url).includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        sendCount++;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };
      await maybeSendQueueImpulseTop5Notification(env, candidate, 1, FIXED_NOW);
      expect(candidate.episode.queueImpulseTop5Notified.at).toBe(FIXED_NOW);
      await maybeSendQueueImpulseTop5Notification(env, candidate, 1, FIXED_NOW + 60000);
      expect(sendCount).toBe(1); // без повторно известие
    });
  });

  // ВТОРА НЕЗАВИСИМА ПРОВЕРКА (28.12.2026), т.4 - "противоположна посока
  // при същия ранг и lastMiss причина не изпраща ново известие; само
  // промяна на ранга изпраща повторно. Дедупът трябва да е по идентичност
  // на възможността и съществена промяна, не rank+reason." Поправено -
  // дедуп ключът вече включва candidate.firstSeenAt (established -
  // еднозначен анкер за "същата възможност", нулиран при смяна на посока).
  describe('т.4 (втора проверка) - дедуп по идентичност на възможността (firstSeenAt), не само rank+reason', () => {
    afterEach(() => { globalThis.fetch = undefined; });
    it('СЪЩИЯТ ранг/причина, НО различна посока (нов firstSeenAt) -> ИЗПРАЩА ново известие, не потиснато от стария dedup запис', async () => {
      Date.now = () => FIXED_NOW;
      let sendCount = 0;
      globalThis.fetch = async (url) => {
        if (String(url).includes('api.mexc.com')) return new Response(JSON.stringify({ success: false }), { status: 200 });
        sendCount++;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-dirflip' }), 'DIRFLIPUSDT', FIXED_NOW);
      const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', MR_TOP5_TELEGRAM_CHAT_ID: 'NEW_CHAT' };
      const longCandidate = { symbol: 'DIRFLIPUSDT', direction: 'long', mechanism: 'a', reason: 'net_rr_below_threshold', firstSeenAt: FIXED_NOW, evaluatedPrice: 100, evaluatedAt: FIXED_NOW, netRiskRewardRatio: 1.2, entryPrice: 100, primarySl: 95, primaryTp: 112, episode };
      await maybeSendQueueImpulseTop5Notification(env, longCandidate, 1, FIXED_NOW); // СЪЩИЯ ранг (1), СЪЩАТА причина
      expect(sendCount).toBe(1);
      // Посоката се обръща (нова независима възможност - established в
      // evaluateTop5CandidateForEpisode, нов firstSeenAt), но СЪЩИЯТ ранг/
      // причина - старият (rank, reason)-само дедуп би потиснал ТОВА.
      const shortCandidate = { symbol: 'DIRFLIPUSDT', direction: 'short', mechanism: 'a', reason: 'net_rr_below_threshold', firstSeenAt: FIXED_NOW + 300000, evaluatedPrice: 100, evaluatedAt: FIXED_NOW + 300000, netRiskRewardRatio: 1.2, entryPrice: 100, primarySl: 105, primaryTp: 88, episode };
      await maybeSendQueueImpulseTop5Notification(env, shortCandidate, 1, FIXED_NOW + 300000);
      expect(sendCount).toBe(2); // ВТОРО известие - различна възможност (firstSeenAt), не потиснато
    });
  });

  describe('т.4 - TP/SL в една свещ -> нееднозначен резултат, не произволен приоритет', () => {
    it('classifyMrDynamicRiskStatus БЕЗ candleHigh/candleLow (съществуващите извиквания) -> БАЙТ-ИДЕНТИЧНО поведение, tpReached печели както преди', () => {
      const r = classifyMrDynamicRiskStatus({ direction: 'long', currentPrice: 116, primarySl: 95, invalidation: 94, primaryTp: 115, maxChase: null });
      expect(r.status).toBe('tp_reached');
    });
    it('candleHigh/candleLow подадени, И двете нива (SL И TP) в РАНГЕ-a на свещта -> tp_sl_ambiguous_same_candle, НЕ tp_reached по подразбиране', () => {
      // LONG: close=116 (>TP=115, самостоятелно би дало tp_reached), НО
      // candleLow=94 <= SL=95 - СЪЩАТА свещ пресича И двете нива.
      const r = classifyMrDynamicRiskStatus({
        direction: 'long', currentPrice: 116, primarySl: 95, invalidation: 90, primaryTp: 115, maxChase: null,
        candleHigh: 117, candleLow: 94,
      });
      expect(r.status).toBe('tp_sl_ambiguous_same_candle');
      expect(r.slBreached).toBe(true);
      expect(r.tpReached).toBe(true);
    });
    it('candleHigh/candleLow подадени, но САМО TP в рангето (SL извън) -> чист tp_reached, без фалшива нееднозначност', () => {
      const r = classifyMrDynamicRiskStatus({
        direction: 'long', currentPrice: 116, primarySl: 95, invalidation: 90, primaryTp: 115, maxChase: null,
        candleHigh: 117, candleLow: 110, // НЕ стига SL=95
      });
      expect(r.status).toBe('tp_reached');
    });
    it('SHORT посока, И двете нива в рангето -> СЪЩО tp_sl_ambiguous_same_candle (симетрично LONG/SHORT)', () => {
      const r = classifyMrDynamicRiskStatus({
        direction: 'short', currentPrice: 84, primarySl: 105, invalidation: 110, primaryTp: 85, maxChase: null,
        candleHigh: 106, candleLow: 83,
      });
      expect(r.status).toBe('tp_sl_ambiguous_same_candle');
    });
    it('wiring - processMrPoolMember записва member.lastCandleHigh/lastCandleLow от последната затворена 5м свещ (result.c5Closed)', async () => {
      const idx = workerSrc.indexOf('async function processMrPoolMember(');
      const anchorIdx = workerSrc.indexOf('const lastClosed5mCandle = result.c5Closed', idx);
      expect(anchorIdx).toBeGreaterThan(idx);
      const block = workerSrc.slice(anchorIdx, anchorIdx + 500);
      expect(block).toContain('lastCandleHigh: lastClosed5mCandle ? lastClosed5mCandle.high : null');
      expect(block).toContain('lastCandleLow: lastClosed5mCandle ? lastClosed5mCandle.low : null');
    });
    // ПРЕРАБОТЕНО (задача №68, 27.12.2026) - нееднозначната-свещ проверка
    // вече живее в evaluateTop5CandidateForEpisode (established по-горе,
    // четящ marketResult.c5Closed - СЪЩИТЕ вече изтеглени свещи И за active
    // (processMrPoolMember подава result), И за queued
    // (buildQueueFastLookMarketResult) - симетрично, нулев нов fetch), НЕ в
    // runQueueImpulseTop5Ranking (вече не пресмята classifyMrDynamicRiskStatus
    // изобщо - само чете вече записаното episode.top5Candidate).
    it('evaluateTop5CandidateForEpisode - И SL, И TP в рангето на последната затворена 5м свещ -> нееднозначно, top5Candidate ОСТАВА (без произволен приоритет)', () => {
      const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-amb1' }), 'AMB1USDT', FIXED_NOW);
      episode.top5Candidate = {
        mechanism: 'a', direction: 'long', firstSeenAt: FIXED_NOW - 5 * 60000, lastEvaluatedAt: FIXED_NOW - 5 * 60000,
        reason: 'net_rr_below_threshold', netRiskRewardRatio: 2, entryPrice: 100, primarySl: 95, primaryTp: 115,
        minutesSinceImpulseStart: 10,
      };
      // Реконфирмация ТОЯ тик (т.1 от втората проверка, established по-горе -
      // "при липса на нова оценка - stale/UNKNOWN" - реалният cron ВИНАГИ
      // преоценява shadow.lastMiss всеки тик, докато .signal не замръзне;
      // честният фикстур тук отразява точно тая реална ситуация, не изкуствена
      // липса на данни) - СЪЩАТА посока ('long'), за да стигнем до
      // нееднозначната-свещ проверка, не до !reconfirmed премахването.
      episode.earlyEntryShadow = {
        a: { lastMiss: { at: FIXED_NOW, direction: 'long', reason: 'net_rr_below_threshold', netRiskRewardRatio: 2, entryPrice: 100, primarySl: 95, primaryTp: 115, minutesSinceImpulseStart: 10 } },
        b: { long: { lastMiss: null }, short: { lastMiss: null } },
      };
      const marketResult = { price: 116, c5Closed: [{ openTime: FIXED_NOW - 300000, open: 100, high: 117, low: 94, close: 116, volume: 1 }] };
      const changed = evaluateTop5CandidateForEpisode(episode, marketResult, FIXED_NOW);
      expect(episode.top5Candidate).toBeTruthy(); // нееднозначно -> НЕ третирано като обезсилен
      expect(episode.top5Candidate.firstSeenAt).toBe(FIXED_NOW - 5 * 60000); // СЪЩАТА поява, не нулирана
      expect(changed).toBe(true); // преоценено тоя тик (реконфирмирано), но НЕ обезсилено от нееднозначната свещ
    });
  });
});

describe('(D4) MR EPISODE DAY INDEX (2026-12-04, находка на MR→SS ретроспективния fork) - /mr-episodes?since=&until= без symbol никога не получи хронологичен индекс', () => {
  it('mrEpisodeDayBucketKey/mrEpisodeDayBucketKeysInRange - UTC ден бъкетиране, идентично на telemetrydayidx:', () => {
    expect(mrEpisodeDayBucketKey(Date.parse('2026-12-04T10:00:00Z'))).toBe('mrepdayidx:2026-12-04');
    const keys = mrEpisodeDayBucketKeysInRange(Date.parse('2026-12-03T22:00:00Z'), Date.parse('2026-12-04T02:00:00Z'));
    expect(keys).toEqual(['mrepdayidx:2026-12-03', 'mrepdayidx:2026-12-04']);
  });
  // 25.12.2026, Жокер одит т.6 ("race condition" - две конкурентни
  // appendMrEpisodeDayIndex за РАЗЛИЧНИ episode-и в СЪЩИЯ ден можеха да си
  // изгубят взаимно записа, защото и двете правеха GET на СЪЩИЯ стар масив,
  // после PUT - последният печели, другият id изчезва трайно) - вече
  // индивидуален ключ на episode, БЕЗ GET преди PUT -> конкурентните
  // записи отиват към РАЗЛИЧНИ ключове, никога не могат да се конфликтират.
  it('appendMrEpisodeDayIndex - индивидуален ключ на episode (НЕ read-modify-write), идемпотентно при повторен append', async () => {
    const kv = makeKv({});
    await appendMrEpisodeDayIndex({ ALERT_STATE: kv }, 'new-1', 1000);
    expect(await kv.get(`${mrEpisodeDayBucketKey(1000)}:new-1`)).toBe('1');
    await appendMrEpisodeDayIndex({ ALERT_STATE: kv }, 'new-1', 1000); // повторен append - идемпотентно, без грешка
    expect(await kv.get(`${mrEpisodeDayBucketKey(1000)}:new-1`)).toBe('1');
    expect([...kv.m.keys()].filter(k => k.startsWith(mrEpisodeDayBucketKey(1000)))).toHaveLength(1);
  });
  it('appendMrEpisodeDayIndex - две "конкурентни" заявки за РАЗЛИЧНИ episode-и в СЪЩИЯ ден НЕ си губят записите (старият read-modify-write бъг е отстранен)', async () => {
    const kv = makeKv({});
    // симулира конкурентност - двете "заявки" тръгват паралелно, без да
    // изчакват една друга (Promise.all), точно сценарият, в който старата
    // GET-modify-PUT схема губеше единия запис.
    await Promise.all([
      appendMrEpisodeDayIndex({ ALERT_STATE: kv }, 'evt-a', 1000),
      appendMrEpisodeDayIndex({ ALERT_STATE: kv }, 'evt-b', 1000),
    ]);
    const prefix = `${mrEpisodeDayBucketKey(1000)}:`;
    const indexedIds = [...kv.m.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)).sort();
    expect(indexedIds).toEqual(['evt-a', 'evt-b']); // и двата запазени - нито един изгубен
  });
  it('loadMrEpisodesByDayRange - намира записи ОТВЪД MAX_KEYS_SCANNED=500 (регресионен тест за truncation фикса, огледално на tag-outcome/cluster/rotation/telemetry прецедента)', async () => {
    const seed = {};
    const day = Date.parse('2026-12-04T00:00:00Z');
    for (let i = 0; i < 600; i++) {
      seed[`mrepisode:evt-${i}`] = JSON.stringify({ id: `evt-${i}`, symbol: 'ZZZUSDT', status: 'queued', ss: { received: day + i * 1000 } });
    }
    seed[mrEpisodeDayBucketKey(day)] = JSON.stringify(Array.from({ length: 600 }, (_, i) => `evt-${i}`));
    const kv = makeKv(seed);
    const { records, truncated, totalIndexed } = await loadMrEpisodesByDayRange({ ALERT_STATE: kv }, day, day + 86400000);
    expect(records).toHaveLength(600); // > старият MAX_KEYS_SCANNED=500
    expect(truncated).toBe(false);
    expect(totalIndexed).toBe(600);
  });

  // ПОПРАВКА (27.12.2026, четвърта независима проверка, преди deploy) - "не
  // представяй 48ч day-walk като абсолютна гаранция (самият дневен list е
  // ограничен до 2000 ключа, а неговият truncated флаг не се използва)."
  // Точно - listKvKeysWithTruncation(..., MR_EPISODE_DAY_INDEX_MAX_PER_DAY)
  // вече връщаше truncated:true, щом ЕДИН ден сам по себе си има >2000
  // различни episode ID-та, но loadMrEpisodesByDayRange го ИГНОРИРАШЕ -
  // честно повдига го до собствения си truncated резултат.
  it('ЕДИН ден, сам по себе си, с >2000 различни episode ID-та (над MR_EPISODE_DAY_INDEX_MAX_PER_DAY) -> truncated:true (вече не се губи мълчаливо)', async () => {
    const seed = {};
    const day = Date.parse('2026-12-04T00:00:00Z');
    const bucketPrefix = mrEpisodeDayBucketKey(day);
    for (let i = 0; i < 2001; i++) {
      seed[`${bucketPrefix}:evt-${i}`] = '1';
      seed[`mrepisode:evt-${i}`] = JSON.stringify({ id: `evt-${i}`, symbol: 'ZZZUSDT', status: 'queued', ss: { received: day + i } });
    }
    const kv = makeKv(seed);
    const { truncated, totalIndexed } = await loadMrEpisodesByDayRange({ ALERT_STATE: kv }, day, day + 86400000);
    expect(truncated).toBe(true); // ПРЕДИ поправката: false - мълчаливо игнорирания ден-бъкет флаг
    expect(totalIndexed).toBe(2000); // capped на MR_EPISODE_DAY_INDEX_MAX_PER_DAY, не 2001
  });

  it('без бъкет за деня -> празен резултат, без грешка', async () => {
    const kv = makeKv({});
    const { records, truncated, totalIndexed } = await loadMrEpisodesByDayRange({ ALERT_STATE: kv }, 1000, 2000);
    expect(records).toEqual([]);
    expect(truncated).toBe(false);
    expect(totalIndexed).toBe(0);
  });
  it('МНОГОДНЕВНО отрязване пази ЦЕЛИЯ най-нов ден (дори "азбучно ранния" в него), реже ЦЕЛИ по-стари дни, НЕ произволно азбучно подмножество от днешния (поправка, 27.12.2026 - откритa при реален пропуснат BANDUSDT запис)', async () => {
    const dayOld = Date.parse('2026-12-03T00:00:00Z');
    const dayNew = Date.parse('2026-12-04T00:00:00Z');
    const seed = {};
    for (let i = 0; i < 10; i++) {
      seed[`mrepisode:old-${i}`] = JSON.stringify({ id: `old-${i}`, symbol: 'OLDUSDT', status: 'queued', ss: { received: dayOld + i * 1000 } });
      seed[`${mrEpisodeDayBucketKey(dayOld)}:old-${i}`] = '1';
    }
    // "aaa-newest" нарочно азбучно ПЪРВО сред днешните - старата (буг) логика
    // режеше точно такива, щом срезът паднеше по средата на днешния ден.
    const newIds = ['aaa-newest', ...Array.from({ length: 9 }, (_, i) => `zzz-${i}`)];
    for (const id of newIds) {
      seed[`mrepisode:${id}`] = JSON.stringify({ id, symbol: 'NEWUSDT', status: 'queued', ss: { received: dayNew + 1000 } });
      seed[`${mrEpisodeDayBucketKey(dayNew)}:${id}`] = '1';
    }
    const kv = makeKv(seed);
    const { records, truncated } = await loadMrEpisodesByDayRange({ ALERT_STATE: kv }, dayOld, dayNew + 86400000, 12);
    const ids = records.map(r => r.id).sort();
    expect(ids).toEqual([...newIds].sort()); // ЦЕЛИЯТ нов ден, включително aaa-newest
    expect(ids.some(id => id.startsWith('old-'))).toBe(false); // НИТО един от стария ден
    expect(truncated).toBe(true);
  });
});

describe('(D4) POST /mr-episode-day-index-backfill - еднократна поддръжка за ИСТОРИЧЕСКИ епизоди отпреди дневния индекс', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-episode-day-index-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('индексира ВСИЧКИ съществуващи mrepisode: записи по ss.received ден, done:true', async () => {
    const day = Date.parse('2026-12-04T00:00:00Z');
    const kv = makeKv({
      'mrepisode:ckb-1': JSON.stringify({ id: 'ckb-1', symbol: 'CKBUSDT', ss: { received: day + 1000 } }),
      'mrepisode:grvt-1': JSON.stringify({ id: 'grvt-1', symbol: 'GRVTUSDT', ss: { received: day + 2000 } }),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(2);
    expect(body.indexed).toBe(2);
    expect(body.done).toBe(true);
    expect(body.nextCursor).toBeNull();
    const { records } = await loadMrEpisodesByDayRange({ ALERT_STATE: kv }, day, day + 86400000);
    expect(records.map(r => r.id).sort()).toEqual(['ckb-1', 'grvt-1']);
  });
  it('повтаря се безопасно (dedup) - НЕ дублира при втори проход', async () => {
    const day = Date.parse('2026-12-04T00:00:00Z');
    const kv = makeKv({ 'mrepisode:ckb-1': JSON.stringify({ id: 'ckb-1', symbol: 'CKBUSDT', ss: { received: day + 1000 } }) });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const { records } = await loadMrEpisodesByDayRange({ ALERT_STATE: kv }, day, day + 86400000);
    expect(records).toHaveLength(1);
  });
  it('запис без ss.received -> прескача се тихо (без грешка, НЕ се индексира)', async () => {
    const kv = makeKv({ 'mrepisode:broken-1': JSON.stringify({ id: 'broken-1', symbol: 'XUSDT', ss: { received: null } }) });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.processed).toBe(1);
    expect(body.indexed).toBe(0);
  });
  it('пагинира с cursor, когато страницата не е пълна', async () => {
    const day = Date.parse('2026-12-04T00:00:00Z');
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'AUSDT', ss: { received: day + 1000 } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'BUSDT', ss: { received: day + 2000 } }),
    });
    const realList = kv.list.bind(kv);
    kv.list = (opts) => realList({ ...opts, limit: 1 });
    const res1 = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});

describe('(E) GET /mr-episodes - auth + пагинация (огледално на /discovery-episodes)', () => {
  it('без/грешен token -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('валиден token, 3 записа -> count:3, truncated:false', async () => {
    const seed = {};
    for (let i = 0; i < 3; i++) {
      seed[`mrepisode:evt-${i}`] = JSON.stringify({ id: `evt-${i}`, symbol: 'THEUSDT', status: 'queued', ss: { received: 1000 + i } });
    }
    const kv = makeKv(seed);
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(3);
    expect(body.truncated).toBe(false);
  });
  it('над 500 записа -> НЕ хвърля грешка, честно капва на 500 с truncated:true (виж worker-diagnostics-pagination.test.js прецедент)', async () => {
    const seed = {};
    for (let i = 0; i < 700; i++) {
      seed[`mrepisode:evt-${i}`] = JSON.stringify({ id: `evt-${i}`, symbol: 'THEUSDT', status: 'queued', ss: { received: 1000 + i } });
    }
    const kv = makeKv(seed);
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret&limit=500'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(500);
    expect(body.truncated).toBe(true);
  });
  it('КОНКУРЕНТНОСТ (2026-12-04, открито живо - MR RADAR таб "signal is aborted without reason", 500 ключа секвенциално отне 57.9с, над 15с клиентски timeout) - get() се извикват батчвано, не едно по едно', async () => {
    const seed = {};
    const n = 120;
    for (let i = 0; i < n; i++) {
      seed[`mrepisode:evt-${i}`] = JSON.stringify({ id: `evt-${i}`, symbol: 'THEUSDT', status: 'queued', ss: { received: 1000 + i } });
    }
    let maxConcurrent = 0, current = 0;
    const kv = makeKv(seed);
    const originalGet = kv.get.bind(kv);
    kv.get = async (k) => {
      current++; maxConcurrent = Math.max(maxConcurrent, current);
      await new Promise(r => setTimeout(r, 2));
      current--;
      return originalGet(k);
    };
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret&limit=500'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(n);
    expect(maxConcurrent).toBeGreaterThan(1); // реално паралелно, не 1 по 1
  });
  it('symbol филтър - реюзва symbol index (НЕ truncated scan, виж mrsymidx: по-долу)', async () => {
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'THEUSDT', status: 'mature', ss: { received: 1000 } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'OTHERUSDT', status: 'queued', ss: { received: 1000 } }),
      'mrsymidx:THEUSDT': JSON.stringify(['a']),
    });
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret&symbol=THEUSDT'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].id).toBe('a');
    expect(body.truncated).toBe(false); // индексиран lookup - никога truncated
  });
  it('status филтър (без symbol) - все още минава по truncated scan-а', async () => {
    const kv = makeKv({
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'THEUSDT', status: 'mature', ss: { received: 1000 } }),
      'mrepisode:b': JSON.stringify({ id: 'b', symbol: 'OTHERUSDT', status: 'queued', ss: { received: 1000 } }),
    });
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret&status=mature'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].id).toBe('a');
  });
  it('symbol index има запис, но самият mrepisode е изтрит -> тихо прескача (без грешка)', async () => {
    const kv = makeKv({ 'mrsymidx:GHOSTUSDT': JSON.stringify(['ghost']) });
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret&symbol=GHOSTUSDT'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(0);
  });
  it('връща Access-Control-Allow-Origin:* (signal-scanner.html е различен origin от worker-а)', async () => {
    const kv = makeKv();
    const resOk = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(resOk.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const res401 = await worker.fetch(new Request('https://w.mock/mr-episodes'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res401.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
  it('since+until (без symbol) - ползва дневния индекс, намира ОТВЪД 500 записа (регресионен тест за т.3 от декемврийската директива находка)', async () => {
    const seed = {};
    const day = Date.parse('2026-12-04T00:00:00Z');
    for (let i = 0; i < 600; i++) {
      seed[`mrepisode:evt-${i}`] = JSON.stringify({ id: `evt-${i}`, symbol: 'ZZZUSDT', status: 'queued', ss: { received: day + i * 1000 } });
    }
    seed[mrEpisodeDayBucketKey(day)] = JSON.stringify(Array.from({ length: 600 }, (_, i) => `evt-${i}`));
    const kv = makeKv(seed);
    const res = await worker.fetch(new Request(`https://w.mock/mr-episodes?token=secret&since=${day}&until=${day + 86400000}&limit=600`), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(600); // > старият MAX_KEYS_SCANNED=500
    expect(body.truncated).toBe(false);
  });
  it('since+until без индекс за прозореца (данни отпреди day-index деплоя) -> count:0, без грешка (не fallback към стария truncated scan)', async () => {
    const seed = {};
    for (let i = 0; i < 10; i++) {
      seed[`mrepisode:old-${i}`] = JSON.stringify({ id: `old-${i}`, symbol: 'OLDUSDT', status: 'exited', ss: { received: 1000 + i } });
    }
    const kv = makeKv(seed);
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret&since=500&until=5000'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(0);
  });
  it('само since (без until) - НЕ минава по day-range клона, стария truncated scan остава непипнат', async () => {
    const seed = {};
    for (let i = 0; i < 3; i++) {
      seed[`mrepisode:evt-${i}`] = JSON.stringify({ id: `evt-${i}`, symbol: 'THEUSDT', status: 'queued', ss: { received: 1000 + i } });
    }
    const kv = makeKv(seed);
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret&since=1000'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(3);
  });
});

describe('(E) GET /mr-pool - auth + active/queued разбивка (Ф4 нужда)', () => {
  it('без/грешен token -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-pool'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('валиден token - разделя active/queued коректно + връща capacity', async () => {
    const pool = [
      { id: 'a', symbol: 'AUSDT', active: true },
      { id: 'b', symbol: 'BUSDT', active: true },
      { id: 'c', symbol: 'CUSDT', active: false },
    ];
    const kv = makeKv({ mrpool: JSON.stringify(pool) });
    const res = await worker.fetch(new Request('https://w.mock/mr-pool?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.capacity).toBe(MR_POOL_CAPACITY);
    expect(body.activeCount).toBe(2);
    expect(body.queuedCount).toBe(1);
    expect(body.queued[0].symbol).toBe('CUSDT');
  });
  it('празен pool -> нулеви броячи, без грешка', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-pool?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.activeCount).toBe(0);
    expect(body.queuedCount).toBe(0);
  });
  it('POST /mr-pool-mature-shadow-backfill - еднократна поддръжка за ВЕЧЕ mature членове отпреди деплоя на matureRunnerShadow', async () => {
    const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-pool-mature-shadow-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);

    const pool = [
      { id: 'a', symbol: 'AUSDT', active: true, everHadEntry: true }, // вече mature, без shadow поле
      { id: 'b', symbol: 'BUSDT', active: true, everHadEntry: false }, // pre-entry - непипнат
      { id: 'c', symbol: 'CUSDT', active: false, everHadEntry: true, matureRunnerShadow: { wouldHaveReleasedAt: 500 } }, // вече има поле - непипнат
    ];
    const kv = makeKv({
      mrpool: JSON.stringify(pool),
      'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'AUSDT', ss: { entry: { at: 123456 } } }),
    });
    Date.now = () => 999999;
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(3);
    expect(body.updated).toBe(1);
    const newPool = JSON.parse(kv.m.get('mrpool'));
    expect(newPool.find(m => m.id === 'a').matureRunnerShadow).toEqual({ wouldHaveReleasedAt: 123456 }); // РЕАЛНИЯТ ss.entry.at, не now
    expect(newPool.find(m => m.id === 'b').matureRunnerShadow).toBeUndefined(); // pre-entry - непипнат
    expect(newPool.find(m => m.id === 'c').matureRunnerShadow).toEqual({ wouldHaveReleasedAt: 500 }); // непроменен
  });
  it('POST /mr-pool-mature-shadow-backfill - липсва ss.entry.at (счупен/стар episode) -> fallback към now, без грешка', async () => {
    const call = (qs, env) => worker.fetch(new Request(`https://w.mock/mr-pool-mature-shadow-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'a', symbol: 'AUSDT', active: true, everHadEntry: true }]) });
    Date.now = () => 999999;
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.updated).toBe(1);
    const newPool = JSON.parse(kv.m.get('mrpool'));
    expect(newPool[0].matureRunnerShadow).toEqual({ wouldHaveReleasedAt: 999999 });
  });
  it('lockedWeakStreakShadow summary (2026-12-04, т.1) - агрегира locked членове над хипотетичните прагове, без да влияе на active/queued', async () => {
    const pool = [
      { id: 'a', symbol: 'AUSDT', active: true, locked: true, lockedWeakStreakShadow: { wouldExitAt10: 1000, wouldExitAt15: 2000 } },
      { id: 'b', symbol: 'BUSDT', active: true, locked: false },
    ];
    const kv = makeKv({ mrpool: JSON.stringify(pool) });
    const res = await worker.fetch(new Request('https://w.mock/mr-pool?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.lockedWeakStreakShadow).toEqual({ pastLimit10: 1, pastLimit15: 1, pastLimit20: 0 });
    expect(body.activeCount).toBe(2); // непипнато от shadow полето
  });
  it('matureRunnerShadow summary (2026-12-04, т.3-5) - връща агрегат за активни mature членове + queued чакащи, без да влияе на active/queued', async () => {
    const now = 1796400000000;
    Date.now = () => now;
    const pool = [
      { id: 'a', symbol: 'AUSDT', active: true, matureRunnerShadow: { wouldHaveReleasedAt: now - 10 * 3600000 } },
      { id: 'b', symbol: 'BUSDT', active: false, enteredAt: now - 3 * 3600000 },
    ];
    const kv = makeKv({ mrpool: JSON.stringify(pool) });
    const res = await worker.fetch(new Request('https://w.mock/mr-pool?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.matureRunnerShadow).toEqual({ currentlyHeldByMature: 1, oldestMatureAgeHours: 10, queuedCount: 1, oldestQueuedWaitHours: 3 });
    expect(body.activeCount).toBe(1);
  });
  it('връща Access-Control-Allow-Origin:* (собственикът хвана "Failed to fetch" от signal-scanner.html, различен origin от worker-а - 29.11)', async () => {
    const kv = makeKv();
    const resOk = await worker.fetch(new Request('https://w.mock/mr-pool?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(resOk.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const res401 = await worker.fetch(new Request('https://w.mock/mr-pool'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res401.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});

describe('(F) processMrPoolMember - sigstate изолация (mrsigstate:, НИКОГА sigstate:)', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  function klines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      const base = 100 + Math.sin((limit - i) / 7) * 2 + (limit - i) * 0.003;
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

  it('улавя VETO (ss.vetoCount/lastVeto) от entryResult/trendEntryResult, НЕ презаписва episode.status (структурна проверка)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 24000); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 29.12.2026 Етап I.3 structureBreak5m изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) - margin
    expect(block).toContain("episode.ss.vetoCount = (episode.ss.vetoCount || 0) + 1;");
    expect(block).toContain("episode.ss.lastVeto = {");
  });

  it('episode.status никога не регресира от "mature" (GRVT регресия, поправка 29.11 - структурна проверка)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 23000); // 12.12 local impulse detection + 19.12 MR MAP wiring + 20.12 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 29.12.2026 Етап I.3 structureBreak5m изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) - margin
    expect(block).toContain("if (!episode.ss.setup && ssSetup && episode.status !== 'mature') {");
    expect(block).toContain("if (!episode.ss.armed && ssArmed && episode.status !== 'mature') {");
    const idxShadow = workerSrc.indexOf('async function runMrShadowTracking(');
    const blockShadow = workerSrc.slice(idxShadow, idxShadow + 2000);
    expect(blockShadow).toContain("if (episode.status !== 'mature') {");
    // ARMED/SETUP СЛЕД ENTRY (2026-12-04, BILL SHORT случай) - виж
    // функционалния тест по-долу в "(F) SHADOW TRACKING" - данните сами, не
    // само показания статус, вече пазят същата монотонност и тук.
    expect(blockShadow).toContain("if (!episode.ss.setup && ssSetup && episode.status !== 'mature') episode.ss.setup = { ...ssSetup, mode: ssMode };");
    expect(blockShadow).toContain("if (!episode.ss.armed && ssArmed && episode.status !== 'mature') episode.ss.armed = { ...ssArmed, mode: ssMode };");
  });

  it('BACKFILL - episode с entry от ПРЕДИ Ф3 деплоя (без experimental) получава experimental при следващ тик, без да презаписва ss.entry/signal_sent/status', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-backfill', symbol: 'THEUSDT', priority: 3, kind: 'anomaly', enteredAt: FIXED_NOW - 500000,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: true, setupInvalidatedCount: 0,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastCheckedAt: FIXED_NOW - 500000, nextCheckAt: FIXED_NOW,
    };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-backfill' }), 'THEUSDT', FIXED_NOW - 500000);
    const oldEntry = { at: FIXED_NOW - 400000, price: 99, direction: 'short', mode: 'trend_continuation' };
    episode.ss.entry = oldEntry;
    episode.ss.signal_sent = FIXED_NOW - 400000;
    episode.status = 'mature';
    await kv.put('mrepisode:evt-backfill', JSON.stringify(episode));
    await processMrPoolMember(env, member, FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-backfill'));
    expect(saved.experimental).not.toBeNull();
    expect(saved.experimental.direction).toBe('short');
    expect(saved.experimental.dataQuality).toContain('no_struct_ref_max_chase'); // structRef не е персистирал от оригиналния matureEntry
    expect(saved.ss.entry).toEqual(oldEntry); // непроменен
    expect(saved.ss.signal_sent).toBe(FIXED_NOW - 400000); // непроменен - НЕ праща повторно известие
    expect(saved.status).toBe('mature'); // непроменен
  });

  it('BACKFILL - не презаписва вече съществуващ experimental (само еднократно)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-already', symbol: 'THEUSDT', priority: 3, kind: 'anomaly', enteredAt: FIXED_NOW - 500000,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: true, setupInvalidatedCount: 0,
      firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastCheckedAt: FIXED_NOW - 500000, nextCheckAt: FIXED_NOW,
    };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-already' }), 'THEUSDT', FIXED_NOW - 500000);
    episode.ss.entry = { at: FIXED_NOW - 400000, price: 99, direction: 'short', mode: 'trend_continuation' };
    episode.status = 'mature';
    episode.experimental = { marker: 'already-computed' };
    await kv.put('mrepisode:evt-already', JSON.stringify(episode));
    await processMrPoolMember(env, member, FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-already'));
    expect(saved.experimental).toEqual({ marker: 'already-computed' });
  });

  it('scanSymbolSignals се вика с kvPrefix="mrsigstate" (структурна проверка, пази от бъдеща регресия)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 800);
    expect(block).toContain("await scanSymbolSignals(env, member.symbol, 'mrsigstate')");
  });

  it('след анализ - пише в mrsigstate:SYMBOL, НЕ пипа sigstate:SYMBOL', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-1', symbol: 'THEUSDT', priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    };
    await kv.put('mrepisode:evt-1', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent(), 'THEUSDT', FIXED_NOW)));
    const updated = await processMrPoolMember(env, member, FIXED_NOW);
    expect(kv.m.has('mrsigstate:THEUSDT')).toBe(true);
    expect(kv.m.has('sigstate:THEUSDT')).toBe(false); // КЛЮЧОВА изолация - виж спецификацията т.2.5
    expect(updated.lastPrice).not.toBeNull();
    expect(updated.firstAnalysisPrice).not.toBeNull();
    expect(updated.firstAnalysisAtr1h).toBeGreaterThan(0);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-1'));
    expect(episode.ss.first_analysis).toBe(FIXED_NOW);
  });

  it('runMrPoolAnalysis - обхожда само active членове, чиито nextCheckAt е изтекъл', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const notDue = {
      id: 'evt-notdue', symbol: 'NOTDUEUSDT', priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW - 1000,
      active: true, lastScore: 0, lastPrice: 1, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: 1, firstAnalysisAtr1h: 0.01,
      lastCheckedAt: FIXED_NOW - 1000, nextCheckAt: FIXED_NOW + 999999, // в бъдещето - НЕ е due
    };
    const due = {
      id: 'evt-due', symbol: 'DUEUSDT', priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW - 1000,
      active: true, lastScore: 0, lastPrice: 1, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      lastCheckedAt: null, nextCheckAt: FIXED_NOW - 1, // вече due
    };
    const kv = makeKv({ mrpool: JSON.stringify([notDue, due]) });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await runMrPoolAnalysis(env, FIXED_NOW);
    expect(kv.m.has('mrsigstate:DUEUSDT')).toBe(true);
    expect(kv.m.has('mrsigstate:NOTDUEUSDT')).toBe(false); // не е due -> не се анализира тоя тик
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.find(m => m.id === 'evt-due').lastCheckedAt).toBe(FIXED_NOW);
    expect(pool.find(m => m.id === 'evt-notdue').lastCheckedAt).toBe(FIXED_NOW - 1000); // непроменен
  });

  it('метрики (queueWaitMs/analysisLagMs/pctMoveWhileQueued) се записват в episode.metrics при първия анализ', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const enteredAt = FIXED_NOW - 20 * 60000; // влязъл в пула преди 20 мин
    const firstActiveAt = FIXED_NOW - 5 * 60000; // получил активен слот преди 5 мин (15 мин чакане в опашка)
    const member = {
      id: 'evt-metrics', symbol: 'THEUSDT', priority: 2, kind: 'anomaly', enteredAt, firstActiveAt,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    };
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-metrics', price: 100 }), 'THEUSDT', enteredAt);
    await kv.put('mrepisode:evt-metrics', JSON.stringify(episode));
    await processMrPoolMember(env, member, FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-metrics'));
    expect(saved.metrics.queueWaitMs).toBe(firstActiveAt - enteredAt);
    expect(saved.metrics.analysisLagMs).toBe(FIXED_NOW - firstActiveAt);
    expect(typeof saved.metrics.pctMoveWhileQueued).toBe('number'); // mr.price=100, реалната цена от klines fixture-а е различна
  });

  describe('resolveMrPriceScale - "1000LUNC/1000CHEEMS" казус (т.5 от собственика)', () => {
    it('разпознава ~1000x контрактен мащаб (1000LUNC/1000CHEEMS казуса)', () => {
      expect(resolveMrPriceScale(4.113450122468054e-05, 0.04115)).toBe(1000);
      expect(resolveMrPriceScale(2.978111949801413e-07, 0.000294)).toBe(1000);
    });

    it('разпознава ~1 000 000x мащаб (1MBABYDOGE-стил контракти)', () => {
      expect(resolveMrPriceScale(0.0000001, 0.0987)).toBe(1000000);
    });

    it('НЕ коригира, когато mr.price вече е в същия мащаб като result.price (1MBABYDOGEUSDT реалния казус - нормално движение, без мащабен проблем)', () => {
      expect(resolveMrPriceScale(100, 99.35)).toBe(1); // -0.65% реално движение, НЕ мащаб
    });

    it('НЕ коригира екстремно, но истинско движение (над MR_PRICE_SCALE_SANE_PCT_BOUND дори след опит за корекция)', () => {
      // съотношение ~1000, но корегираното "остатъчно" движение е >300% - не е просто мащаб
      expect(resolveMrPriceScale(0.0001, 0.5)).toBe(1); // ratio=5000, /1000=5 -> 400% "остатък" > bound
    });

    it('null/0/липсващи цени -> без корекция (мащаб 1)', () => {
      expect(resolveMrPriceScale(null, 100)).toBe(1);
      expect(resolveMrPriceScale(100, null)).toBe(1);
      expect(resolveMrPriceScale(0, 100)).toBe(1);
      expect(resolveMrPriceScale(-1, 100)).toBe(1);
    });
  });

  it('pctMoveWhileQueued се нормализира за "1000X"-контрактен символ, НЕ показва изкуствен ~99900% скок (1000LUNC/1000CHEEMS казус)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-1000x', symbol: '1000LUNCUSDT', priority: 3, kind: 'anomaly', enteredAt: FIXED_NOW,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    };
    // fixture-ът (klines() по-горе) дава close ~100 за ВСЕКИ символ; mr.price=0.1
    // симулира реалната 1000LUNC цена (Migration Radar, нескалирана) срещу
    // result.price~100 (нашия Binance "1000X"-контракт fetch).
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-1000x', price: 0.1 }), '1000LUNCUSDT', FIXED_NOW);
    await kv.put('mrepisode:evt-1000x', JSON.stringify(episode));
    await processMrPoolMember(env, member, FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-1000x'));
    expect(Math.abs(saved.metrics.pctMoveWhileQueued)).toBeLessThan(20); // БЕЗ фикса: ~99900%
  });

  it('pctMoveWhileQueued НЕ се разваля за "1000X"-кандидат символ, чието mr.price вече е в същия мащаб (контролен случай, пази от свръх-корекция)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const kv = makeKv();
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = {
      id: 'evt-1000x-ok', symbol: '1000LUNCUSDT', priority: 3, kind: 'anomaly', enteredAt: FIXED_NOW,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    };
    // Тук mr.price=100 - вече в СЪЩИЯ мащаб като result.price (~100) - реалния
    // 1MBABYDOGEUSDT казус. Не бива да се умножи погрешка по 1000.
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-1000x-ok', price: 100 }), '1000LUNCUSDT', FIXED_NOW);
    await kv.put('mrepisode:evt-1000x-ok', JSON.stringify(episode));
    await processMrPoolMember(env, member, FIXED_NOW);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-1000x-ok'));
    expect(Math.abs(saved.metrics.pctMoveWhileQueued)).toBeLessThan(20); // ако погрешка умножим по 1000 -> щеше да е ~-99.9%+ изкривено
  });
});

describe('(F) SHADOW TRACKING - "не дублираме анализа, но не губим информацията" (директива на собственика, 29.11)', () => {
  it('addMrShadowEntry добавя запис в mrshadow', async () => {
    const kv = makeKv();
    await addMrShadowEntry({ ALERT_STATE: kv }, 'evt-1', 'THEUSDT', 1795900000000);
    const list = JSON.parse(kv.m.get('mrshadow'));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'evt-1', symbol: 'THEUSDT', enteredAt: 1795900000000 });
  });

  it('processMrCandidateEvent вече записва в mrshadow при already_in (не само mrepisode)', async () => {
    const kv = makeKv();
    const now = 1795900000000;
    await processMrCandidateEvent({ ALERT_STATE: kv }, sampleEvent({ symbols: { binance_usdm: 'BTCUSDT' } }), now);
    const list = JSON.parse(kv.m.get('mrshadow'));
    expect(list).toHaveLength(1);
    expect(list[0].symbol).toBe('BTCUSDT');
  });

  it('runMrShadowTracking чете РЕАЛНОТО sigstate:SYMBOL (CORE/DISCOVERY, НЕ mrsigstate:) read-only - НИКОГА не вика scanSymbolSignals', async () => {
    const now = 1795900000000;
    const kv = makeKv({
      mrshadow: JSON.stringify([{ id: 'evt-1', symbol: 'THEUSDT', enteredAt: now - 1000, nextCheckAt: now - 1 }]),
      'sigstate:THEUSDT': JSON.stringify({ setup: { at: now - 500, price: 99, direction: 'long' } }),
    });
    await kv.put('mrepisode:evt-1', JSON.stringify(buildMrEpisodeFromEvent(sampleEvent(), 'THEUSDT', now - 1000)));
    await runMrShadowTracking({ ALERT_STATE: kv }, now);
    const episode = JSON.parse(kv.m.get('mrepisode:evt-1'));
    expect(episode.ss.setup).toEqual({ at: now - 500, price: 99, direction: 'long', mode: 'mean_reversion' });
    expect(episode.status).toBe('setup');
    // sigstate:THEUSDT остава НЕПРОМЕНЕН - чисто четене
    expect(JSON.parse(kv.m.get('sigstate:THEUSDT')).setup.at).toBe(now - 500);
    expect(kv.m.has('mrsigstate:THEUSDT')).toBe(false);
  });

  it('структурна проверка - runMrShadowTracking НИКОГА не вика scanSymbolSignals', () => {
    const idx = workerSrc.indexOf('async function runMrShadowTracking(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 1500);
    expect(block).not.toContain('scanSymbolSignals(');
  });

  it('ARMED/SETUP СЛЕД ENTRY (2026-12-04, BILL SHORT случай - ss.armed.at бе записан СЛЕД ss.entry.at) - вече mature episode НЕ получава ss.setup/ss.armed от по-късен, несвързан цикъл на РЕАЛНОТО sigstate:SYMBOL', async () => {
    const now = 1795900000000;
    const kv = makeKv({
      mrshadow: JSON.stringify([{ id: 'evt-bill', symbol: 'BILLUSDT', enteredAt: now - 1000, nextCheckAt: now - 1 }]),
      // НОВ, НЕСВЪРЗАН setup/armed цикъл - симулира точно BILL случая
      // (истинският armed момент не е бил хванат преди entry, затова
      // ss.setup/ss.armed са останали null, докато episode вече е mature).
      'sigstate:BILLUSDT': JSON.stringify({
        setup: { at: now - 500, price: 99, direction: 'short' },
        armed: { at: now - 100, priceAtArm: 98, direction: 'short' },
      }),
    });
    const episode = buildMrEpisodeFromEvent(sampleEvent({ id: 'evt-bill' }), 'BILLUSDT', now - 1000);
    episode.ss.entry = { at: now - 2000, price: 97, direction: 'short', mode: 'trend_continuation' };
    episode.status = 'mature';
    await kv.put('mrepisode:evt-bill', JSON.stringify(episode));
    await runMrShadowTracking({ ALERT_STATE: kv }, now);
    const saved = JSON.parse(kv.m.get('mrepisode:evt-bill'));
    expect(saved.ss.setup).toBeNull(); // НЕ се попълва от по-късен, несвързан цикъл
    expect(saved.ss.armed).toBeNull(); // НЕ се попълва от по-късен, несвързан цикъл
    expect(saved.status).toBe('mature'); // непроменен
    expect(saved.ss.entry).toEqual({ at: now - 2000, price: 97, direction: 'short', mode: 'trend_continuation' }); // непроменен
  });

  it('48ч таван - shadow запис се архивира (маха се от mrshadow), episode-ът остава с каквото е уловено', async () => {
    const now = 1795900000000;
    const kv = makeKv({
      mrshadow: JSON.stringify([{ id: 'evt-old', symbol: 'OLDUSDT', enteredAt: now - MR_POOL_MAX_AGE_MS - 1, nextCheckAt: now - 1 }]),
    });
    await runMrShadowTracking({ ALERT_STATE: kv }, now);
    expect(JSON.parse(kv.m.get('mrshadow'))).toHaveLength(0);
  });
});

describe('(F) extractMrSetupArmed - улавя setup/armed и от mean_reversion, и от trend_continuation (поправка след GRVT 29.11 - виж issue #64)', () => {
  it('връща null/null/mode:null, когато няма нито едно поле', () => {
    expect(extractMrSetupArmed({})).toEqual({ mode: null, setup: null, armed: null });
  });

  it('чете mean_reversion полетата (sigstate.setup/sigstate.armed), когато присъстват', () => {
    const r = extractMrSetupArmed({
      setup: { at: 100, price: 1, direction: 'long' },
      armed: { at: 200, priceAtArm: 1.1, direction: 'long' },
    });
    expect(r.mode).toBe('mean_reversion');
    expect(r.setup).toEqual({ at: 100, price: 1, direction: 'long' });
    expect(r.armed).toEqual({ at: 200, price: 1.1, direction: 'long' });
  });

  it('пада обратно на trend_continuation полетата (trendSetup/trendArmed), когато mean_reversion липсват - точно GRVT сценарият', () => {
    const r = extractMrSetupArmed({
      setup: null, armed: null,
      trendSetup: { at: 100, price: 0.099, direction: 'short' },
      trendArmed: { at: 150, priceAtArm: 0.0995, direction: 'short' },
    });
    expect(r.mode).toBe('trend_continuation');
    expect(r.setup).toEqual({ at: 100, price: 0.099, direction: 'short' });
    expect(r.armed).toEqual({ at: 150, price: 0.0995, direction: 'short' });
  });

  it('предпочита mean_reversion, ако и двата режима случайно са активни едновременно (bothQuality сценарий)', () => {
    const r = extractMrSetupArmed({
      setup: { at: 100, price: 1, direction: 'long' }, armed: null,
      trendSetup: { at: 90, price: 0.9, direction: 'long' }, trendArmed: null,
    });
    expect(r.mode).toBe('mean_reversion');
    expect(r.setup).toEqual({ at: 100, price: 1, direction: 'long' });
  });

  it('processMrPoolMember/runMrShadowTracking извикват extractMrSetupArmed (структурна проверка - пази от регресия към директно четене на sigstate.setup/armed)', () => {
    const idxA = workerSrc.indexOf('async function processMrPoolMember(');
    const blockA = workerSrc.slice(idxA, idxA + 21200); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 29.12.2026 кръг 3 counterStructureBreak5m изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) - margin
    expect(blockA).toContain('extractMrSetupArmed(sigstate)');
    const idxB = workerSrc.indexOf('async function runMrShadowTracking(');
    const blockB = workerSrc.slice(idxB, idxB + 1600);
    expect(blockB).toContain('extractMrSetupArmed(sigstate)');
  });
});

describe('(H) sendTelegram - отделен канал за MR → SS ЕКСПЕРИМЕНТАЛНИ известия (заявка на собственика, 30.11)', () => {
  afterEach(() => { globalThis.fetch = undefined; });

  it('без TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID -> връща ok:false, НЕ хвърля грешка', async () => {
    const res = await sendTelegram({}, 'hello');
    expect(res.ok).toBe(false);
  });

  it('праща POST към api.telegram.org/bot{TOKEN}/sendMessage с правилния chat_id/text', async () => {
    let capturedUrl = null, capturedBody = null;
    globalThis.fetch = async (url, options) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok123', TELEGRAM_CHAT_ID: '999' }, 'test message');
    expect(res.ok).toBe(true);
    expect(capturedUrl).toBe('https://api.telegram.org/bottok123/sendMessage');
    expect(capturedBody).toEqual({ chat_id: '999', text: 'test message' });
  });

  // ОТДЕЛЕН КАНАЛ (20.12.2026, Жокер корекция т.2 - "действително отделен
  // канал... а не стария чат") - опционален 3-ти chatId аргумент, СЪЩИЯТ
  // бот/токен, различна дестинация.
  it('3-ти chatId аргумент override-ва env.TELEGRAM_CHAT_ID - СЪЩИЯТ бот/токен, различна дестинация', async () => {
    let capturedBody = null;
    globalThis.fetch = async (url, options) => {
      capturedBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok123', TELEGRAM_CHAT_ID: '999' }, 'experimental', '-100777');
    expect(res.ok).toBe(true);
    expect(capturedBody).toEqual({ chat_id: '-100777', text: 'experimental' }); // НЕ '999'
  });
  it('3-ти аргумент пропуснат изцяло (2-арг. извикване, СЪЩОТО като преди тая поправка) -> default env.TELEGRAM_CHAT_ID, БАЙТ-ИДЕНТИЧНО поведение', async () => {
    let capturedBody = null;
    globalThis.fetch = async (url, options) => { capturedBody = JSON.parse(options.body); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok123', TELEGRAM_CHAT_ID: '999' }, 'x');
    expect(capturedBody.chat_id).toBe('999');
  });

  it('non-OK HTTP отговор (РЕАЛЕН Telegram JSON с error_code - потвърден отказ) -> ok:false, не хвърля', async () => {
    // error_code присъства - ФИНАЛНА РЕВИЗИЯ на df948d5 (независима ревизия
    // на собственика) - "failed" вече изисква ДОКАЗАН Telegram JSON с
    // ok:false И error_code, не само голия HTTP статус.
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'bad request' }), { status: 400 });
    const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
  });

  // ФИНАЛНА РЕВИЗИЯ на df948d5 (независима ревизия на собственика,
  // "независим тест на реалните функции") - 4 нови регресионни теста,
  // репродуциращи ТОЧНО съобщените случаи + позитивен контрол.
  describe('ФИНАЛНА РЕВИЗИЯ на df948d5 - транспортна класификация по РЕАЛНОТО съдържание на Telegram JSON тялото, не по голия HTTP статус', () => {
    // БЪГ А (собственик) - "HTTP 403/429 + HTML от прокси -> FAILED ->
    // повторен send". 403/429 с HTML тяло е прокси/WAF/rate-limiter блокада
    // ПРЕДИ Telegram, не решение НА самия Telegram - Telegram API никога не
    // връща HTML, само JSON.
    it('HTTP 403 + HTML тяло (прокси/WAF блокада, НЕ решение НА Telegram) -> "unknown", не "failed"', async () => {
      globalThis.fetch = async () => new Response('<html><body>403 Forbidden</body></html>', { status: 403, headers: { 'Content-Type': 'text/html' } });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.status).toBeUndefined(); // честно НЕ доказан отказ ОТ Telegram - без status, пада в 'unknown' downstream
      expect(res.error).toBe('ambiguous_response:HTTP 403');
    });
    it('HTTP 429 + HTML тяло (rate-limit на самия прокси, НЕ на Telegram) -> "unknown", не "failed"', async () => {
      globalThis.fetch = async () => new Response('<html>Too Many Requests</html>', { status: 429, headers: { 'Content-Type': 'text/html' } });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.status).toBeUndefined();
      expect(res.error).toBe('ambiguous_response:HTTP 429');
    });
    // БЪГ Б (собственик) - "HTTP 200 + HTML или JSON ok:false -> SENT,
    // въпреки липсата на потвърдено изпращане". Старият код четеше само
    // r.ok (HTTP-статус), НИКОГА не валидираше самото JSON тяло.
    it('HTTP 200 + HTML тяло (прокси грешна страница, никога не достига Telegram) -> "unknown", НЕ "sent"', async () => {
      globalThis.fetch = async () => new Response('<html><body>cache error</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.status).toBeUndefined();
      expect(res.error).toBe('ambiguous_response:HTTP 200');
    });
    // HTTP 200 + валиден JSON, НО ok:false - структурно НЕ би се случило от
    // самия Telegram (Telegram винаги връща non-200 статус при ok:false),
    // НО съдържанието на тялото Е валиден Telegram JSON с error_code -
    // per спецификацията на собственика ("FAILED изисква ok:false с
    // error_code", без допълнително условие за статус) - ДОКАЗАН отказ,
    // retry-ваем след ревалидация, СЪЩАТА политика като всеки друг "failed".
    it('HTTP 200 + валиден Telegram JSON ok:false+error_code (структурна аномалия, но валидно съдържание) -> "failed" (потвърден отказ по съдържание), НЕ "sent"', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'chat not found' }), { status: 200 });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.status).toBe(200);
    });
    // ПОЗИТИВЕН КОНТРОЛ - доказва, че стриктната проверка НЕ регресира
    // честния happy path.
    it('КОНТРОЛ - HTTP 200 + валиден Telegram JSON ok:true+result.message_id -> "sent", непроменено', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(true);
      expect(res.messageId).toBe(42);
    });

    // ВТОРИ КРЪГ (независим тест на 1cb9be5, собственик) - "502 + JSON
    // {ok:false,error_code:502} все още връща FAILED". Прокси пред Telegram
    // може да фабрикува JSON тяло, имитиращо Telegram формата, вграждайки
    // СОБСТВЕНИЯ си gateway статус като "error_code" - 5xx статус САМ ПО
    // СЕБЕ СИ вече доказва, че Telegram изобщо не е взел решение, независимо
    // от съдържанието на тялото. 5xx вече гейтва БЕЗУСЛОВНО, ПРЕДИ JSON
    // класификацията.
    it('HTTP 502 + фабрикуван JSON {ok:false,error_code:502} (прокси имитира Telegram формата) -> "unknown" (gateway_error), НЕ "failed"', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 502, description: 'Bad Gateway' }), { status: 502 });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.status).toBeUndefined(); // честно без status - 5xx е безусловно инфраструктурно, не решение НА Telegram
      expect(res.error).toBe('gateway_error:HTTP 502');
    });
    it('HTTP 503 + фабрикуван JSON {ok:true,result:{message_id:1}} (прокси имитира дори "успех") -> "unknown" (gateway_error), НЕ "sent"', async () => {
      // огледален контрол - дори фабрикувано "ok:true" тяло НЕ заобикаля
      // 5xx гейта, защото проверката е безусловна, ПРЕДИ JSON класификацията.
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 503 });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.error).toBe('gateway_error:HTTP 503');
    });
    // Number.isInteger (независим тест на 1cb9be5, собственик) - "изисквай
    // целочислени message_id/error_code, не просто ненулеви полета".
    it('result.message_id НЕ е цяло число (низ) -> "unknown", НЕ "sent" (ненулево не е достатъчно)', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: '12345' } }), { status: 200 });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.error).toBe('ambiguous_response:HTTP 200');
    });
    it('result.message_id е дробно число -> "unknown", НЕ "sent"', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 123.5 } }), { status: 200 });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.error).toBe('ambiguous_response:HTTP 200');
    });
    it('error_code НЕ е цяло число (булева стойност true) -> "unknown", НЕ "failed" (ненулево не е достатъчно)', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: true, description: 'x' }), { status: 400 });
      const res = await sendTelegram({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' }, 'x');
      expect(res.ok).toBe(false);
      expect(res.status).toBeUndefined();
      expect(res.error).toBe('ambiguous_response:HTTP 400');
    });
  });

  // NOTIFICATION SUPPRESSED / REWATCH WIRING (06.12, структурна проверка -
  // виж pure-функционалните тестове в "(G) buildMrExperimentalSignal" за
  // самото notificationSuppressed изчисление; тук само проверяваме, че
  // processMrPoolMember реално ГЕЙТВА sendTelegram с него и отваря REWATCH
  // в обратния случай, вместо просто да показва флага).
  // ПОПРАВКА (т.12, 31.12.2026, собственик - "signal_sent само след
  // потвърдено успешно приемане от Telegram... защита срещу дублиране") -
  // реалният sendTelegram вече НЕ е директно вътре в тоя guard - гейтът сега
  // пази КОНСТРУКЦИЯТА на персистираната delivery state машина
  // (episode.ss.signalDelivery), чиято единствена консумация е
  // attemptMrSignalDelivery (реалният sendTelegram, виж отделния describe
  // block по-долу) - вижте "signalDelivery НЕ се конструира, ако
  // notificationSuppressed/duplicateSuppression блокират" теста там за
  // доказателство, че гейтването реално блокира известието.
  it('episode.ss.signalDelivery (delivery state машината) е зад "if (!notificationSuppressed && !duplicateSuppression.suppressed)" guard (структурна проверка - гейтването реално блокира известието, не само го флагира)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 47452);  // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + т.12 (persisted signalDelivery state machine) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin

    const guardIdx = block.indexOf('if (!notificationSuppressed && !duplicateSuppression.suppressed) {');
    const deliveryIdx = block.indexOf('episode.ss.signalDelivery = buildInitialMrSignalDelivery(text, {');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(deliveryIdx).toBeGreaterThan(guardIdx);
  });
  it('notificationSuppressed=true отваря REWATCH (buildRewatchEpisode/buildRewatchListEntry/addRewatchEntry) с origin "mr_signal_not_usable", зад "!episode.rewatchChildId" guard', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 51600); // 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring + блокиращ проблем №2 - persist-before-send) - margin (включва +1800 за rewatchBlock по-долу)
    const elseIdx = block.indexOf('} else if (!episode.rewatchChildId) {');
    expect(elseIdx).toBeGreaterThan(-1);
    const rewatchBlock = block.slice(elseIdx, elseIdx + 1800);
    expect(rewatchBlock).toContain("exitReason: 'mr_signal_not_usable'");
    expect(rewatchBlock).toContain('buildRewatchEpisode(episode, rewatchId, now)');
    expect(rewatchBlock).toContain('buildRewatchListEntry(rewatchId, episode.id, pseudoExitedMember, now)');
    expect(rewatchBlock).toContain('addRewatchEntry(');
    expect(rewatchBlock).not.toContain('await sendTelegram'); // не праща известие в тоя клон
  });
  // ПОПРАВКА (т.12, 31.12.2026) - processMrPoolMember вече не вика
  // sendTelegram директно за Ф3 известието - делегира на
  // attemptMrSignalDelivery (unconditional call в края на функцията, виж
  // describe block-а по-долу), която реално прави sendTelegram(env, d.text).
  it('processMrPoolMember извиква attemptMrSignalDelivery (НЕ директен sendWhatsApp) за Ф3 известието (структурна проверка)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const fnEnd = workerSrc.indexOf('\n// ═══ MR STANDARD SIGNAL DELIVERY', idx);
    expect(fnEnd).toBeGreaterThan(idx);
    const block = workerSrc.slice(idx, fnEnd);

    expect(block).toContain('await attemptMrSignalDelivery(env, episode, now);');
    expect(block).not.toContain('await sendTelegram(env, text);');
    expect(block).not.toContain('await sendWhatsApp(env, text);');
  });
  // СИГНАЛНО ОБОЗНАЧЕНИЕ (18.12.2026) - "text" масивът завършва с
  // buildSignalTagLine ПРЕДИ .join('\n'), така че известието винаги носи
  // MR-STANDARD/EXPERIMENTAL + версия + генериращ час, отделно от самия
  // sendTelegram гейт по-горе.
  // ПОПРАВКА (т.12, 31.12.2026) - текстът вече не се подава директно на
  // sendTelegram тук - замразява се ЕДНОКРАТНО в episode.ss.signalDelivery
  // (buildInitialMrSignalDelivery(text, ...)), затова проверяваме реда
  // спрямо ТАЗИ точка на употреба, не спрямо изместения реален sendTelegram
  // (вече вътре в attemptMrSignalDelivery, отделен describe block по-долу).
  it('"text" (Ф3 известието) съдържа buildSignalTagLine с MR-STANDARD/EXPERIMENTAL ПРЕДИ .join (структурна проверка)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 47452);  // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + т.12 (persisted signalDelivery state machine) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin

    const tagIdx = block.indexOf("buildSignalTagLine({ strategy: 'MR-STANDARD', status: 'EXPERIMENTAL', version: MR_STANDARD_LOGIC_VERSION, now }),");
    const joinIdx = block.indexOf("].join('\\n');");
    const deliveryIdx = block.indexOf('episode.ss.signalDelivery = buildInitialMrSignalDelivery(text, {');
    expect(tagIdx).toBeGreaterThan(-1);
    expect(joinIdx).toBeGreaterThan(tagIdx);
    expect(deliveryIdx).toBeGreaterThan(joinIdx);
  });

  // ДУБЛИРАНИ ИЗВЕСТИЯ ЗА СЪЩИЯ СИМВОЛ (12.12.2026, спешен списък - "без
  // пропуски И дублирани сигнали" - живата проверка потвърди РЕАЛЕН случай:
  // 3 отделни STRKUSDT episode-а, възстановени от orphan sweep-а, всички
  // достигнаха ENTRY в един и същ тик и изпратиха 3 Telegram известия с
  // ИДЕНТИЧЕН timestamp).
  describe('planMrDuplicateSymbolSuppression (12.12.2026 - "без дублирани сигнали")', () => {
    it('СЪЩА посока + близка цена (в рамките на MR_POOL_DEDUP_PRICE_TOLERANCE_PCT) -> suppressed (РЕАЛНИЯТ STRKUSDT случай)', () => {
      const r = planMrDuplicateSymbolSuppression({
        selfId: 'db587adc', direction: 'short', entryPrice: 0.0405,
        otherEntriesForSymbol: [{ id: '3ae00079', entry: { direction: 'short', price: 0.0406 } }],
      });
      expect(r.suppressed).toBe(true);
      expect(r.duplicateOfId).toBe('3ae00079');
    });
    it('РАЗЛИЧНА посока -> НЕ suppressed (две отделни пазарни възможности, established принцип от planMrPoolDedupCleanup)', () => {
      const r = planMrDuplicateSymbolSuppression({
        selfId: 'a', direction: 'long', entryPrice: 1.0,
        otherEntriesForSymbol: [{ id: 'b', entry: { direction: 'short', price: 1.0 } }],
      });
      expect(r.suppressed).toBe(false);
    });
    it('СЪЩА посока, НО съществено различна цена (над толеранса) -> НЕ suppressed', () => {
      const r = planMrDuplicateSymbolSuppression({
        selfId: 'a', direction: 'long', entryPrice: 1.0,
        otherEntriesForSymbol: [{ id: 'b', entry: { direction: 'long', price: 1.05 } }], // 5% > 1% толеранс
      });
      expect(r.suppressed).toBe(false);
    });
    it('other.entry===null/undefined (ОЩЕ не е влязъл) -> пропуска се, НЕ suppressed', () => {
      const r = planMrDuplicateSymbolSuppression({
        selfId: 'a', direction: 'long', entryPrice: 1.0,
        otherEntriesForSymbol: [{ id: 'b', entry: null }],
      });
      expect(r.suppressed).toBe(false);
    });
    it('self изрично изключен от собствения си списък (selfId match -> skip)', () => {
      const r = planMrDuplicateSymbolSuppression({
        selfId: 'a', direction: 'long', entryPrice: 1.0,
        otherEntriesForSymbol: [{ id: 'a', entry: { direction: 'long', price: 1.0 } }],
      });
      expect(r.suppressed).toBe(false);
    });
    it('празен otherEntriesForSymbol -> НЕ suppressed', () => {
      expect(planMrDuplicateSymbolSuppression({ selfId: 'a', direction: 'long', entryPrice: 1.0, otherEntriesForSymbol: [] })).toEqual({ suppressed: false, duplicateOfId: null });
    });
    // ПОПРАВКА (т.12, 31.12.2026) - реалният sendTelegram вече е изместен в
    // attemptMrSignalDelivery - проверяваме реда спрямо КОНСТРУКЦИЯТА на
    // signalDelivery (гейтваната точка на употреба тук), не спрямо изместения
    // литерал.
    it('wiring - processMrPoolMember извиква planMrDuplicateSymbolSuppression ПРЕДИ конструкцията на signalDelivery, резултатът гейтва изпращането', () => {
      const idx = workerSrc.indexOf('async function processMrPoolMember(');
      const block = workerSrc.slice(idx, idx + 47452);  // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия + 29.12.2026 кръг 3 counterStructureBreak5m изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + т.12 (persisted signalDelivery state machine) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin

      const planIdx = block.indexOf('duplicateSuppression = planMrDuplicateSymbolSuppression({');
      const deliveryIdx = block.indexOf('episode.ss.signalDelivery = buildInitialMrSignalDelivery(text, {');
      expect(planIdx).toBeGreaterThan(-1);
      expect(deliveryIdx).toBeGreaterThan(planIdx);
    });
  });

  // MEXC ФОРМУЛИРОВКА (2026-12-05, собственикът - "референтна цена, с час на
  // свещта и източник", "спот да не се представя като изпълнима за
  // фючърсния контракт", "спред/funding от стар snapshot ясно обозначено",
  // "актуалност разделена от потвърдена изпълнимост") - заменя 2026-12-04
  // BILL SHORT формулировката ("изпълнима"/"оценена"), която вече твърдеше
  // изпълнимост безусловно щом имаше ЧИСЛО, независимо от venue.
  it('MEXC формулировка - винаги "референтна цена", НИКЪДЕ безусловно "изпълнима" (структурна проверка)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 45552);  // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin

    expect(block).toContain('MEXC референтна цена: ~$');
    expect(block).not.toContain('MEXC изпълнима цена:');
  });
  it('MEXC формулировка - SPOT venue явно маркиран като НЕ пряко изпълним за фючърсния контракт', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 45552);  // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin

    expect(block).toContain("referenceVenue === 'mexc_spot'");
    expect(block).toContain('друг инструмент, НЕ пряко изпълнима за фючърсния контракт');
  });
  it('MEXC формулировка - futures venue явно маркиран като потвърден за контракта', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 45552);  // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin

    expect(block).toContain("referenceVenue === 'mexc_futures'");
    expect(block).toContain('потвърдено за фючърсния контракт');
  });
  it('MEXC формулировка - спред/финансиране от стар snapshot изрично обозначени отделно от самата цена, с явна възраст в часове (12.12 т.5 follow-up)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 45552);  // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin

    expect(block).toContain('experimental.mexc.dataAgeMs != null');
    expect(block).toContain('Спред/финансиране: отпреди');
    expect(block).toContain('ПО-СТАРИ ОТ ВАЛИДНОСТТА НА СИГНАЛА');
  });

  // SQUEEZE ПОСОКА (2026-12-05, EIGEN SHORT казус - собственикът поиска изрично
  // обозначаване на посоката и явна бележка, че оценката е по MR snapshot
  // funding, не потвърдено движение) - старата неутрална формулировка
  // ("риск от squeeze" без посока) е премахната изцяло, не само допълнена.
  it('SQUEEZE формулировка - старата посока-неутрална реплика е премахната изцяло', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 35152); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin
    expect(block).not.toContain('Финансирането подсказва пренаселена позиция (риск от squeeze)');
  });
  it('SQUEEZE формулировка - SHORT вход сочи изрично SHORT SQUEEZE ↑ риск срещу SHORT ENTRY', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 42552); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin
    expect(block).toContain('⚠️ Потенциален SHORT SQUEEZE ↑ · риск срещу SHORT ENTRY');
  });
  it('SQUEEZE формулировка - LONG вход сочи изрично LONG SQUEEZE ↓ риск срещу LONG ENTRY', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 42552); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin
    expect(block).toContain('⚠️ Потенциален LONG SQUEEZE ↓ · риск срещу LONG ENTRY');
  });
  it('SQUEEZE формулировка - изрично уточнява, че оценката е по MR snapshot funding, не потвърдено движение (и за двете посоки)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 42552); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin
    expect(block).toContain('(по финансиране от MR snapshot, не потвърдено движение)');
    const occurrences = block.split('по финансиране от MR snapshot, не потвърдено движение').length - 1;
    expect(occurrences).toBe(2); // и SHORT, и LONG клона
  });
  it('SQUEEZE формулировка - избира клона по experimental.direction, не по статичен текст (структурна проверка на ternary-а)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 42552); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin
    // '⚠️ Потенциален' е уникален за самия message-array ternary (за разлика
    // от 'experimental.reversalRisk.fundingAgainstPosition', което СЪЩО се
    // среща по-рано в squeezeRisk изчислението, виж classifyMrSqueezeRisk
    // wiring-а, 11.12 - т.6).
    const squeezeIdx = block.indexOf('⚠️ Потенциален');
    expect(squeezeIdx).toBeGreaterThan(-1);
    const nearby = block.slice(squeezeIdx - 200, squeezeIdx + 300);
    expect(nearby).toContain("experimental.direction === 'short'");
  });
});

// ЕТАП II ревизия, т.12 (31.12.2026, собственик - "signal_sent се записва
// само след потвърдено успешно приемане от Telegram. Провери неуспешна
// доставка, повторен опит, timeout с неясен резултат и защита срещу
// дублиране. Без промяна на ENTRY логиката."). Директни unit тестове на
// attemptMrSignalDelivery/buildInitialMrSignalDelivery - огледално на
// established EARLY ENTRY delivery тестовете (attemptEarlyEntryDelivery),
// без да се налага пресъздаване на цялата scanSymbolSignals/matureEntry
// candle fixture-верига - episode.ss.signalDelivery е самодостатъчен вход.
describe('attemptMrSignalDelivery/buildInitialMrSignalDelivery - MR STANDARD доставка с retry (т.12, 31.12.2026)', () => {
  afterEach(() => { globalThis.fetch = undefined; });

  function makeEpisodeWithDelivery(overrides = {}) {
    const episode = { ss: { signal_sent: null } };
    episode.ss.signalDelivery = buildInitialMrSignalDelivery('тестов текст', {
      symbol: 'ABCUSDT', direction: 'long', mode: 'mean_reversion', entryPrice: 100, sl: 95, individualTargets: { tp1: 110 },
    }, overrides.at ?? 1000);
    Object.assign(episode.ss.signalDelivery, overrides);
    return episode;
  }
  // router за тестовете по-долу, които минават И през revalidateMrSignalDeliveryBeforeRetry
  // (жив MEXC contract/ticker fetch) И през sendTelegram - огледално на established
  // mexcFetchRouter (worker-early-entry-live-gate.test.js). price по подразбиране 100
  // (= entryPrice в makeEpisodeWithDelivery, над sl:95 за LONG) - "все още валиден".
  function mrDeliveryMexcRouter(price = 100, now = 1000, telegramOk = true) {
    return async (url) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) {
        return new Response(JSON.stringify({ success: true, data: { lastPrice: String(price), bid1: String(price - 0.05), ask1: String(price + 0.05), fundingRate: '0.0001', amount24: '500000', timestamp: now } }), { status: 200 });
      }
      // ok:true+result.message_id / ok:false+error_code - ФИНАЛНА РЕВИЗИЯ на
      // df948d5 (независима ревизия на собственика) - sendTelegram вече
      // валидира РЕАЛНОТО съдържание на JSON тялото, не само HTTP статуса.
      if (s.includes('api.telegram.org')) {
        return telegramOk
          ? new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
          : new Response(JSON.stringify({ ok: false, error_code: 400, description: 'bad request' }), { status: 400 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
  }

  it('потвърден успех (result.ok) -> signal_sent СЕГА получава стойност, status: "sent", sentAt записан', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    const changed = await attemptMrSignalDelivery(env, episode, 1000);
    expect(changed).toBe(true);
    expect(episode.ss.signal_sent).toBe(1000);
    expect(episode.ss.signalDelivery.status).toBe('sent');
    expect(episode.ss.signalDelivery.sentAt).toBe(1000);
    expect(episode.ss.signalDelivery.attempts).toBe(1);
  });

  it('неуспешна доставка (реален HTTP грешен отговор, "потвърден неуспех") -> status: "failed", signal_sent ОСТАВА null (НЕ лъжливо "изпратено")', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'bad request' }), { status: 400 });
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    await attemptMrSignalDelivery(env, episode, 1000);
    expect(episode.ss.signal_sent).toBeNull();
    expect(episode.ss.signalDelivery.status).toBe('failed');
    expect(episode.ss.signalDelivery.attempts).toBe(1);
    expect(episode.ss.signalDelivery.lastError).toContain('HTTP 400');
  });

  it('мрежово изключение/timeout ("неясен резултат") -> status: "unknown", signal_sent ОСТАВА null, НЕ третирано като сигурен провал ИЛИ успех', async () => {
    globalThis.fetch = async () => { throw new TypeError('The operation was aborted'); };
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    await attemptMrSignalDelivery(env, episode, 1000);
    expect(episode.ss.signal_sent).toBeNull();
    expect(episode.ss.signalDelivery.status).toBe('unknown');
  });

  // ПОПРАВКА (HOLD на 7a8d028, независима ревизия на собственика - "worker.js:
  // 251-271 и 24967-24971 третират всякакъв non-ok HTTP отговор с наличен
  // status като failed... Изолиран тест със симулиран HTTP 502 (gateway):
  // първият опит е маркиран failed, след cooldown системата изпраща
  // повторно. Това не е доказан отказ от самия Telegram. Политиката
  // изисква UNKNOWN и без retry при нееднозначен HTTP/прокси резултат;
  // retry само при ясно потвърден отказ."). Точната репродукция - 502 Bad
  // Gateway е инфраструктурна/прокси грешка, Telegram API изобщо не е
  // взел решение по заявката. ПРЕДИ тая поправка sendTelegram връщаше
  // result.status=502 за ВСЕКИ non-ok HTTP отговор без разлика -
  // classifyEarlyEntryDeliveryOutcome го маркираше 'failed' (retry-ваем),
  // въпреки че 502 не е потвърден отказ ОТ Telegram. Сега status: 'unknown',
  // а ОКОНЧАТЕЛНАТА retry политика (виж теста "unknown... НИКОГА не се
  // препраща" по-долу) гарантира нулев нов опит, НЕ просто различен label.
  it('Telegram HTTP 502 (gateway/прокси грешка, НЕ потвърден отказ ОТ Telegram) -> status: "unknown" (НЕ "failed"), и следствено НИКОГА не се препраща на retry', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response('Bad Gateway', { status: 502 });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - gateway грешка
    expect(episode.ss.signalDelivery.status).toBe('unknown'); // НЕ 'failed' - 502 не е решение на самия Telegram
    expect(episode.ss.signalDelivery.lastError).toContain('gateway_error:HTTP 502');
    expect(episode.ss.signal_sent).toBeNull();
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let telegramCalledOnRetry = false;
    globalThis.fetch = async (url) => { if (String(url).includes('api.telegram.org')) telegramCalledOnRetry = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired'); // ОКОНЧАТЕЛНА политика - 'unknown' терминализира директно
    expect(episode.ss.signalDelivery.lastError).toBe('no_retry_unconfirmed_result:unknown');
    expect(telegramCalledOnRetry).toBe(false); // нулев нов реален send след cooldown - точно репродукцията, вече затворена
    expect(episode.ss.signal_sent).toBeNull();
  });

  // КОНТРОЛ - 4xx ОСТАВА 'failed' (РЕАЛЕН application-level отговор ОТ
  // самия Telegram, ясно потвърден отказ) - САМО 5xx (gateway/прокси) се
  // третира различно. Не разширяваме обхвата отвъд точно тая разлика.
  it('КОНТРОЛ - Telegram HTTP 400 (РЕАЛЕН отговор ОТ самия Telegram, ясно потвърден отказ) остава "failed", retry-ваем след ревалидация - само 5xx се промени', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'chat not found' }), { status: 400 });
    await attemptMrSignalDelivery(env, episode, 1000);
    expect(episode.ss.signalDelivery.status).toBe('failed');
    expect(episode.ss.signalDelivery.lastError).toContain('HTTP 400');
  });

  // ФИНАЛНА РЕВИЗИЯ на df948d5 (независима ревизия на собственика, "HTTP
  // 403/429 + HTML от прокси -> FAILED -> повторен send") - огледало на
  // 502-теста по-горе, но за 4xx с HTML тяло (прокси/WAF блокада, НЕ
  // решение НА Telegram) - ПРЕДИ тая поправка 403/429 с НЯКАКЪВ status се
  // маркираше "failed" независимо от тялото, сега изисква ВАЛИДЕН Telegram
  // JSON с error_code, иначе честно "unknown", СЪЩАТА "никога retry" политика.
  it('Telegram HTTP 403 + HTML тяло (прокси/WAF блокада, НЕ потвърден отказ ОТ Telegram) -> status: "unknown" (НЕ "failed"), и следствено НИКОГА не се препраща на retry', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response('<html>403 Forbidden</html>', { status: 403, headers: { 'Content-Type': 'text/html' } });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - прокси блокада
    expect(episode.ss.signalDelivery.status).toBe('unknown'); // НЕ 'failed' - HTML тяло не е решение НА самия Telegram
    expect(episode.ss.signalDelivery.lastError).toContain('ambiguous_response:HTTP 403');
    expect(episode.ss.signal_sent).toBeNull();
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let telegramCalledOnRetry = false;
    globalThis.fetch = async (url) => { if (String(url).includes('api.telegram.org')) telegramCalledOnRetry = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired'); // ОКОНЧАТЕЛНА политика - 'unknown' терминализира директно
    expect(episode.ss.signalDelivery.lastError).toBe('no_retry_unconfirmed_result:unknown');
    expect(telegramCalledOnRetry).toBe(false); // нулев нов реален send - точно репродукцията, вече затворена
    expect(episode.ss.signal_sent).toBeNull();
  });

  // Огледален тест за HTTP 200 + JSON ok:false (БЕЗ error_code) - НЕ е
  // потвърден отказ ОТ Telegram (липсва error_code), ПРЕДИ тая поправка би
  // минало като "sent" (r.ok логика вече премахната).
  it('Telegram HTTP 200 + JSON ok:false БЕЗ error_code (невалидно/непълно съдържание) -> status: "unknown", НЕ "sent"', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, description: 'unexpected' }), { status: 200 });
    await attemptMrSignalDelivery(env, episode, 1000);
    expect(episode.ss.signalDelivery.status).toBe('unknown');
    expect(episode.ss.signal_sent).toBeNull();
  });

  // ВТОРИ КРЪГ (независим тест на 1cb9be5, собственик) - "502 + JSON
  // {ok:false,error_code:502} все още връща FAILED". Прокси фабрикува JSON
  // тяло, имитиращо Telegram формата, вграждайки собствения gateway статус
  // като "error_code" - 5xx сега гейтва БЕЗУСЛОВНО, ПРЕДИ JSON
  // класификацията, огледало на 403-HTML теста по-горе, но с ФАБРИКУВАНО
  // валидно-изглеждащо JSON тяло вместо HTML.
  it('Telegram HTTP 502 + фабрикуван JSON {ok:false,error_code:502} -> status: "unknown" (НЕ "failed"), и следствено НИКОГА не се препраща на retry', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 502, description: 'Bad Gateway' }), { status: 502 });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - прокси фабрикува Telegram-изглеждащ отказ
    expect(episode.ss.signalDelivery.status).toBe('unknown'); // НЕ 'failed' - 5xx е безусловно инфраструктурно
    expect(episode.ss.signalDelivery.lastError).toContain('gateway_error:HTTP 502');
    expect(episode.ss.signal_sent).toBeNull();
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let telegramCalledOnRetry = false;
    globalThis.fetch = async (url) => { if (String(url).includes('api.telegram.org')) telegramCalledOnRetry = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired'); // ОКОНЧАТЕЛНА политика - 'unknown' терминализира директно
    expect(episode.ss.signalDelivery.lastError).toBe('no_retry_unconfirmed_result:unknown');
    expect(telegramCalledOnRetry).toBe(false);
    expect(episode.ss.signal_sent).toBeNull();
  });

  it('ПОВТОРЕН ОПИТ - failed на предходен тик, нов тик СЛЕД cooldown-а, живата MEXC ревалидация минава (цената ОЩЕ не е преминала SL) -> реално retry-ва, успява -> signal_sent СЕГА се записва', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'bad request' }), { status: 400 });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - failed
    expect(episode.ss.signalDelivery.status).toBe('failed');
    expect(episode.ss.signal_sent).toBeNull();
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    globalThis.fetch = mrDeliveryMexcRouter(100, retryNow, true); // MEXC: цена 100, SL:95 (LONG) - ОЩЕ валидно; Telegram: ok
    const changed = await attemptMrSignalDelivery(env, episode, retryNow); // 2-ри опит, след cooldown + ревалидация - успява
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('sent');
    expect(episode.ss.signalDelivery.attempts).toBe(2);
    expect(episode.ss.signal_sent).toBe(retryNow);
  });

  it('COOLDOWN - retry ПРЕДИ EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS да изтече -> no-op (не праща повторно веднага)', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls++; return new Response(JSON.stringify({ ok: false }), { status: 400 }); };
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит
    expect(fetchCalls).toBe(1);
    const changed = await attemptMrSignalDelivery(env, episode, 1000 + 1000); // веднага след, вътре в cooldown-а
    expect(changed).toBe(false);
    expect(fetchCalls).toBe(1); // НЕ втори реален HTTP опит
  });

  it('ТАВАН НА ОПИТИТЕ (EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS) изчерпан -> спира окончателно, остава видимо в диагностиката (status не се пипа повече)', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    let now = 1000;
    for (let i = 0; i < EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS; i++) {
      now += EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
      // MEXC: цена 100 ОЩЕ валидна (SL:95, LONG); Telegram: винаги 400 -
      // всеки опит минава живата ревалидация (от 2-ри нататък), но самият
      // Telegram send продължава да се проваля.
      globalThis.fetch = mrDeliveryMexcRouter(100, now, false);
      await attemptMrSignalDelivery(env, episode, now);
    }
    expect(episode.ss.signalDelivery.attempts).toBe(EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS);
    now += EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    const changed = await attemptMrSignalDelivery(env, episode, now); // таванът вече изчерпан
    expect(changed).toBe(false);
    expect(episode.ss.signalDelivery.attempts).toBe(EARLY_ENTRY_DELIVERY_MAX_ATTEMPTS); // непроменено
    expect(episode.ss.signal_sent).toBeNull(); // честно - никога не е потвърдено изпратено
  });

  it('ЗАЩИТА СРЕЩУ ДУБЛИРАНЕ - status вече "sent" -> no-op, НЕ праща повторно, дори на изричен следващ call', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery({ status: 'sent', sentAt: 500, attempts: 1 });
    episode.ss.signal_sent = 500;
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const changed = await attemptMrSignalDelivery(env, episode, 999999);
    expect(changed).toBe(false);
    expect(fetchCalls).toBe(0); // нито един нов HTTP опит
    expect(episode.ss.signal_sent).toBe(500); // непроменено
  });

  it('episode.ss.signalDelivery липсва (стар запис отпреди поправката, или suppressed/no-op клон) -> no-op, НЕ хвърля', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = { ss: { signal_sent: null } };
    const changed = await attemptMrSignalDelivery(env, episode, 1000);
    expect(changed).toBe(false);
  });

  it('wiring - processMrPoolMember вика attemptMrSignalDelivery БЕЗУСЛОВНО на всеки тик (извън matureEntry блока), огледално на attemptEarlyEntryDelivery', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const fnEnd = workerSrc.indexOf('\n// ═══ MR STANDARD SIGNAL DELIVERY', idx);
    const block = workerSrc.slice(idx, fnEnd);
    const saveIdx = block.indexOf('if (episode) await saveMrEpisode(env, episode);');
    const retryIdx = block.indexOf('if (episode) await attemptMrSignalDelivery(env, episode, now);');
    expect(retryIdx).toBeGreaterThan(-1);
    expect(saveIdx).toBeGreaterThan(retryIdx); // retry-то се случва ПРЕДИ финалния save, за да се персистира резултатът
  });

  // ВТОРИ КРЪГ (31.12.2026, независима ревизия на собственика, блокиращ
  // проблем №2) - структурна проверка на "първият send е преди
  // персистиране" поправката: episode.ss.signalDelivery конструкцията е
  // ВЕДНАГА последвана от saveMrEpisode, ПРЕДИ безусловния
  // attemptMrSignalDelivery call в края на функцията изобщо да се случи.
  it('ПОПРАВКА - episode.ss.signalDelivery конструкцията е ВЕДНАГА последвана от saveMrEpisode (персист преди ПЪРВИЯ send), ПРЕДИ безусловния attemptMrSignalDelivery по-долу', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const fnEnd = workerSrc.indexOf('\n// ═══ MR STANDARD SIGNAL DELIVERY', idx);
    const block = workerSrc.slice(idx, fnEnd);
    const constructIdx = block.indexOf('episode.ss.signalDelivery = buildInitialMrSignalDelivery(text, {');
    const retryIdx = block.indexOf('if (episode) await attemptMrSignalDelivery(env, episode, now);');
    expect(constructIdx).toBeGreaterThan(-1);
    expect(retryIdx).toBeGreaterThan(constructIdx);
    const earlySaveIdx = block.indexOf('await saveMrEpisode(env, episode);', constructIdx);
    expect(earlySaveIdx).toBeGreaterThan(constructIdx);
    expect(earlySaveIdx).toBeLessThan(retryIdx);
  });

  // ТАВАН НА СВЕЖЕСТ (31.12.2026, собственик, блокиращ проблем №2 - "изпрати
  // същия текст отново след над 60 минути... липсва срок... преди retry").
  // Пряка репродукция на доклад ния казус - delivery обект, construct-нат
  // отдавна (d.at), все още pending/attempts:0 (закъснял/пропуснат тик) ->
  // EARLY_ENTRY_DELIVERY_EXPIRE_MS (established, reuse) спира ВСЕКИ нов send,
  // независимо от MAX_ATTEMPTS/COOLDOWN (и двата сами по себе си биха
  // позволили точно тоя сценарий).
  it('ТАВАН НА СВЕЖЕСТ (EARLY_ENTRY_DELIVERY_EXPIRE_MS, 60мин) - delivery construct-нат отдавна, все още "pending" (закъснял тик) -> "expired", НУЛЕВ нов HTTP опит, НЕ изпраща СЪЩИЯ текст след над 60 минути', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery({ at: 1000 });
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const muchLater = 1000 + EARLY_ENTRY_DELIVERY_EXPIRE_MS + 1;
    const changed = await attemptMrSignalDelivery(env, episode, muchLater);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired');
    expect(episode.ss.signal_sent).toBeNull();
    expect(fetchCalls).toBe(0); // нулев нов HTTP опит - никога не препраща остарял текст
  });

  it('ТАВАН НА СВЕЖЕСТ - 60-мин прозорецът ОЩЕ не е изтекъл -> изпраща нормално (границата не е произволно свита)', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery({ at: 1000 });
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    const stillFresh = 1000 + EARLY_ENTRY_DELIVERY_EXPIRE_MS - 1;
    const changed = await attemptMrSignalDelivery(env, episode, stillFresh);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('sent');
  });

  // РЕВАЛИДАЦИЯ ПРЕДИ RETRY (31.12.2026, собственик - "липсва ... ревалидация
  // преди retry... защита срещу повторно изпращане при UNKNOWN"). Огледално
  // на established revalidateEarlyEntryBeforeRetry - жива MEXC проверка +
  // честна "вече обезсилен от собствения SL" преценка, ПРЕДИ всеки retry на
  // failed/unknown (НЕ на самия пръв опит - established EARLY ENTRY
  // прецедент, честен компромис, документиран по-горе).
  it('РЕВАЛИДАЦИЯ ПРЕДИ RETRY - failed статус, retry след cooldown, НО живата MEXC цена вече Е преминала собствения SL (LONG) -> "expired", НЕ сляпо препраща вече обезсилена възможност', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400 }), { status: 400 });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - failed
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let telegramCalled = false;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) {
        // цена 90 < SL:95 (LONG) - сделката вече би била обезсилена
        return new Response(JSON.stringify({ success: true, data: { lastPrice: '90', bid1: '89.9', ask1: '90.1', fundingRate: '0.0001', amount24: '500000', timestamp: retryNow } }), { status: 200 });
      }
      if (s.includes('api.telegram.org')) { telegramCalled = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired');
    expect(episode.ss.signalDelivery.lastError).toContain('sl_already_invalidated');
    expect(telegramCalled).toBe(false); // НИКОГА не стигаме до самия Telegram send
    expect(episode.ss.signal_sent).toBeNull();
  });

  // ПОПРАВКА (1.1.2027, независима ревизия на собственика, блокиращ проблем
  // №2 - "При retry цената 120 премина TP 110 (ENTRY 100, SL 95), но
  // старото известие пак се изпрати. Срокът 60 мин и проверката само на SL
  // не доказват валидност."). Точната репродукция на казуса, цифра по
  // цифра - makeEpisodeWithDelivery-ов ENTRY:100/SL:95/individualTargets.tp1:110
  // (LONG) е СЪЩАТА фикстура, ползвана и от SL теста по-горе. ПРЕДИ тая
  // поправка revalidateMrSignalDeliveryBeforeRetry проверяваше ЕДИНСТВЕНО
  // SL страната - цена 120 (> TP 110, но не е пресякла SL 95) минаваше
  // "валидно" и старото известие се препращаше, въпреки че сделката вече е
  // приключила (на печалба) много преди retry-я. Първият опит тук е ДОКАЗАН
  // неуспех ('failed', реален non-ok HTTP отговор) - след ОКОНЧАТЕЛНАТА
  // политика (ЧЕТВЪРТИ КРЪГ, виж теста по-долу) само 'failed' изобщо стига
  // до тая ревалидация, 'unknown' вече не.
  it('РЕВАЛИДАЦИЯ ПРЕДИ RETRY - "failed" статус, живата MEXC цена вече Е преминала собствения TP (LONG, ENTRY:100/SL:95/TP:110, цена 120) -> "expired", НЕ сляпо препраща вече обезсилена/отдавна приключена възможност', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'bad request' }), { status: 400 });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - ДОКАЗАН неуспех
    expect(episode.ss.signalDelivery.status).toBe('failed');
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let telegramCalled = false;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) {
        // цена 120 > TP:110 (LONG), НО ОЩЕ НЕ е пресякла SL:95 - само SL
        // проверката би я пропуснала като "валидна".
        return new Response(JSON.stringify({ success: true, data: { lastPrice: '120', bid1: '119.9', ask1: '120.1', fundingRate: '0.0001', amount24: '500000', timestamp: retryNow } }), { status: 200 });
      }
      if (s.includes('api.telegram.org')) { telegramCalled = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired');
    expect(episode.ss.signalDelivery.lastError).toContain('tp_already_reached');
    expect(telegramCalled).toBe(false); // НИКОГА не стигаме до самия Telegram send
    expect(episode.ss.signal_sent).toBeNull();
  });

  // ОКОНЧАТЕЛНА ПОЛИТИКА (1.1.2027, независима ревизия на собственика,
  // ЧЕТВЪРТИ КРЪГ - "при UNKNOWN или възстановен in_flight без потвърден
  // резултат НЕ препращай автоматично. Приоритет е едно известие за една
  // възможност. Retry остава само при доказан неуспех и валиден сигнал.
  // Съзнателен компромис срещу дублиране."). ЗАМЕНЯ предходния модел
  // (трети кръг), където 'unknown' минаваше през СЪЩАТА жива MEXC
  // ревалидация като 'failed' - собственикът реши, че дори тая защита не е
  // достатъчна: неизвестен изход вече НИКОГА не води до нов реален опит за
  // send, независимо от живата ревалидация.
  it('ОКОНЧАТЕЛНА ПОЛИТИКА - "unknown" статус НИКОГА не се препраща на следващ тик - терминализира се директно в "expired", БЕЗ нов MEXC/Telegram опит', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => { throw new TypeError('The operation was aborted'); };
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - unknown
    expect(episode.ss.signalDelivery.status).toBe('unknown');
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let mexcCalled = false, telegramCalled = false;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) { mexcCalled = true; return new Response(JSON.stringify({ success: true, data: { lastPrice: '100', bid1: '99.9', ask1: '100.1', fundingRate: '0.0001', amount24: '500000', timestamp: retryNow } }), { status: 200 }); }
      if (s.includes('api.telegram.org')) { telegramCalled = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired');
    expect(episode.ss.signalDelivery.lastError).toBe('no_retry_unconfirmed_result:unknown');
    expect(mexcCalled).toBe(false); // дори живата котировка ОЩЕ валидна (цена 100) - изобщо не се проверява
    expect(telegramCalled).toBe(false); // НИКОГА не стигаме до самия Telegram send
    expect(episode.ss.signal_sent).toBeNull();
  });

  it('ОКОНЧАТЕЛНА ПОЛИТИКА - възстановен "in_flight" (прекъснат предходен опит) СЪЩО НИКОГА не се препраща - терминализира се директно', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    episode.ss.signalDelivery.status = 'in_flight'; // симулира crash-ов restart (виж теста за прекъсване по-горе)
    episode.ss.signalDelivery.attempts = 1;
    episode.ss.signalDelivery.lastAttemptAt = 1000;
    episode.ss.signalDelivery.sigStatRecordedFor = episode.ss.signalDelivery.deliveryId;
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let mexcCalled = false, telegramCalled = false;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/contract/ticker')) { mexcCalled = true; return new Response(JSON.stringify({ success: true, data: { lastPrice: '100', bid1: '99.9', ask1: '100.1', fundingRate: '0.0001', amount24: '500000', timestamp: retryNow } }), { status: 200 }); }
      if (s.includes('api.telegram.org')) { telegramCalled = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired');
    expect(episode.ss.signalDelivery.lastError).toBe('no_retry_unconfirmed_result:in_flight');
    expect(mexcCalled).toBe(false);
    expect(telegramCalled).toBe(false);
    expect(episode.ss.signal_sent).toBeNull();
  });

  it('РЕВАЛИДАЦИЯ ПРЕДИ RETRY - липсващи ctx полета (sl/entryPrice) -> fail-closed "expired", НИКОГА мълчаливо подминаване', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = { ss: { signal_sent: null } };
    episode.ss.signalDelivery = buildInitialMrSignalDelivery('тестов текст', {
      symbol: 'ABCUSDT', direction: 'long', mode: 'mean_reversion', entryPrice: null, sl: null, individualTargets: null,
    }, 1000);
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400 }), { status: 400 });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - failed
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let telegramCalled = false;
    globalThis.fetch = async (url) => { if (String(url).includes('api.telegram.org')) telegramCalled = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const changed = await attemptMrSignalDelivery(env, episode, retryNow);
    expect(changed).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('expired');
    expect(episode.ss.signalDelivery.lastError).toContain('missing_revalidation_fields');
    expect(telegramCalled).toBe(false);
  });

  // "Отделяй delivery attempts от броя уникални ENTRY" (собственик, блокиращ
  // проблем №2, т.5) - sigstat ENTRY-stage запис ЕДНОКРАТНО, само на ПЪРВИЯ
  // опит, независимо от крайния му изход - retry-ите (2-ри/3-ти) НЕ добавят
  // нов "уникален ENTRY" ред.
  it('sigstat ENTRY-stage - recordSigStat се вика ЕДНОКРАТНО (на ПЪРВИЯ опит), retry-ите НЕ добавят нов ENTRY ред', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error_code: 400 }), { status: 400 });
    await attemptMrSignalDelivery(env, episode, 1000); // 1-ви опит - failed, ENTRY записан
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    globalThis.fetch = mrDeliveryMexcRouter(100, retryNow, true);
    await attemptMrSignalDelivery(env, episode, retryNow); // 2-ри опит - успява, но НЕ втори ENTRY ред
    // recordSigStat пише ЕДИН отделен KV ключ (sigstat:{id}) на запис, не
    // общ лог (виж recordSigStat/loadSigStatRecord) - броим direct от mock
    // KV-то (env.ALERT_STATE.m, виж makeKv) колко sigstat: ключа реално
    // съществуват за тоя ENTRY.
    const sigstatKeys = [...env.ALERT_STATE.m.keys()].filter(k => k.startsWith('sigstat:'));
    const entryRecords = sigstatKeys
      .map(k => JSON.parse(env.ALERT_STATE.m.get(k)))
      .filter(r => r.stage === SIGSTAT_STAGE.ENTRY && r.symbol === 'ABCUSDT' && r.channel === 'telegram_mr');
    expect(entryRecords.length).toBe(1);
  });

  // ПРЕКЪСВАНЕ СЛЕД реален Telegram send, ПРЕДИ финалния save (1.1.2027,
  // независима ревизия, ТРЕТИ/ЧЕТВЪРТИ КРЪГ - "преди мрежовия send
  // персистирай идентификатор и статус на започнатия опит (in-flight). При
  // restart не го третирай като първи опит... дедупликирай по стабилен
  // идентификатор, не по час на retry" + ОКОНЧАТЕЛНАТА политика "възстановен
  // in_flight без потвърден резултат НЕ препращай автоматично"). ТОЧНАТА
  // репродукция - attemptMrSignalDelivery персистира status:'in_flight'/
  // attempts/sigStatRecordedFor ПРЕДИ самия sendTelegram (виж коментара над
  // buildInitialMrSignalDelivery); симулираме caller-ов крах между тоя
  // реален send (успешен) и финалния saveMrEpisode (в края на
  // processMrPoolMember) - следващият тик зарежда episode-а от РЕАЛНО
  // персистираното (само pre-send) състояние. След ЧЕТВЪРТИЯ КРЪГ
  // следващият тик вече НЕ retry-ва изобщо - 'in_flight' се терминализира
  // директно (виж ОКОНЧАТЕЛНАТА ПОЛИТИКА теста по-долу за изричната му
  // проверка) - attempts остава 1 (НЕ нов опит), sigstat остава 1 запис
  // (claim-нат при ПЪРВИЯ, реално успешен send).
  it('ПРЕКЪСВАНЕ СЛЕД успешен Telegram send, ПРЕДИ финалния save -> следващият тик чете "in_flight"/attempts:1 (НЕ "pending"/0, restart-ът НЕ е пръв опит); ОКОНЧАТЕЛНАТА политика терминализира директно, БЕЗ нов опит; sigstat ENTRY остава ЕДИН запис общо', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    const episode = makeEpisodeWithDelivery();
    episode.id = 'ep-crash-before-final-save';
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    const changed1 = await attemptMrSignalDelivery(env, episode, 1000); // реалният send УСПЯВА
    expect(changed1).toBe(true);
    expect(episode.ss.signalDelivery.status).toBe('sent'); // in-memory резултат - caller-ът (processMrPoolMember) е тоя, който НИКОГА не стига до финалния си saveMrEpisode тук (крахът симулиран точно там)
    // следващият тик зарежда РЕАЛНО персистираното КВ състояние (само
    // pre-send персиста, направен ВЪТРЕ в attemptMrSignalDelivery) - НЕ
    // in-memory episode обекта по-горе.
    const resumedEpisode = await loadMrEpisode(env, episode.id);
    expect(resumedEpisode.ss.signalDelivery.status).toBe('in_flight'); // НЕ 'pending' - точно персистираното преди send
    expect(resumedEpisode.ss.signalDelivery.attempts).toBe(1); // НЕ 0 - restart-ът не нулира брояча
    expect(resumedEpisode.ss.signalDelivery.sigStatRecordedFor).toBe(resumedEpisode.ss.signalDelivery.deliveryId); // вече claim-нат
    const retryNow = 1000 + EARLY_ENTRY_DELIVERY_RETRY_COOLDOWN_MS + 1;
    let telegramCalledOnResume = false;
    globalThis.fetch = async (url) => { if (String(url).includes('api.telegram.org')) telegramCalledOnResume = true; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const changed2 = await attemptMrSignalDelivery(env, resumedEpisode, retryNow);
    expect(changed2).toBe(true);
    expect(resumedEpisode.ss.signalDelivery.status).toBe('expired'); // ОКОНЧАТЕЛНА политика - 'in_flight' терминализира директно, никога не retry-ва
    expect(telegramCalledOnResume).toBe(false); // нулев нов реален send - приоритет "едно известие за една възможност"
    expect(resumedEpisode.ss.signalDelivery.attempts).toBe(1); // ОСТАВА 1 - терминализацията не е нов реален опит (нямаше нов send)
    const sigstatKeys = [...env.ALERT_STATE.m.keys()].filter(k => k.startsWith('sigstat:'));
    const entryRecords = sigstatKeys
      .map(k => JSON.parse(env.ALERT_STATE.m.get(k)))
      .filter(r => r.stage === SIGSTAT_STAGE.ENTRY && r.symbol === 'ABCUSDT' && r.channel === 'telegram_mr');
    expect(entryRecords.length).toBe(1); // ЕДИН sigstat ENTRY запис общо, въпреки прекъсването + retry-я
  });

  // ОСТАТЪЧЕН РИЗИК, ПО-ТЕСЕН СЛЕД ТРЕТИЯ КРЪГ - честно документиран, НЕ
  // скрит (собственик - "ако няма гарантирана идемпотентност, не обещавай
  // нулеви дубликати"). Telegram sendMessage няма собствен idempotency key -
  // при прекъсване между реалния send и persist-а на тоя РЕЗУЛТАТ,
  // следващият тик (revalidация + cooldown позволяващи) може РЕАЛНО да
  // прати СЪЩИЯ текст ВТОРИ път през Telegram (виж теста точно по-горе) -
  // тая конкретна възможност за дублиран ВЪНШЕН send остава, НЕ е затворена
  // (нито твърдим, че е). Вече ЗАТВОРЕНО от ТРЕТИЯ КРЪГ: attempts/sigstat
  // вече НЕ се бъркат с "пръв опит" при такъв restart (виж теста по-горе).
  // 60-мин ТАВАНЪТ остава backstop-ът за закъснял restart (репродукцията на
  // собственика - "изпрати... след над 60 минути") - тоя тест демонстрира
  // И двете честно, в един сценарий.
  it('ОСТАТЪЧЕН РИЗИК, честно демонстриран - нормален пръв опит, скоро след construction, реално изпраща (очаквано поведение, не бъг); СЪЩОТО delivery състояние >60 мин по-късно е блокирано от expire тавана (репродукция на доклад ния казус)', async () => {
    const env = { ALERT_STATE: makeKv(), TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: '1' };
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    const episodeSoon = makeEpisodeWithDelivery({ at: 1000 });
    const soonAfter = 1000 + 5000; // далеч под 60-мин тавана
    const changedSoon = await attemptMrSignalDelivery(env, episodeSoon, soonAfter);
    expect(changedSoon).toBe(true);
    expect(episodeSoon.ss.signalDelivery.status).toBe('sent'); // остатъчен риск - демонстриран, не скрит

    const episodeLate = makeEpisodeWithDelivery({ at: 1000 });
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls++; return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }); };
    const muchLater = 1000 + EARLY_ENTRY_DELIVERY_EXPIRE_MS + 1;
    const changedLate = await attemptMrSignalDelivery(env, episodeLate, muchLater);
    expect(changedLate).toBe(true);
    expect(episodeLate.ss.signalDelivery.status).toBe('expired');
    expect(fetchCalls).toBe(0); // нулев нов HTTP опит - точно репродукцията на собственика
  });
});

describe('(H) POST /test-telegram - диагностичен ендпойнт (собственикът поиска, 30.11, "chat not found" проверка)', () => {
  afterEach(() => { globalThis.fetch = undefined; });

  it('без/грешен token -> 401', async () => {
    const res = await worker.fetch(new Request('https://w.mock/test-telegram', { method: 'POST' }), { TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });

  it('валиден token -> вика sendTelegram с конфигурираните secrets, връща резултата', async () => {
    let capturedUrl = null;
    globalThis.fetch = async (url) => {
      capturedUrl = String(url);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const env = { TELEMETRY_TOKEN: 'secret', TELEGRAM_BOT_TOKEN: 'tok123', TELEGRAM_CHAT_ID: '999' };
    const res = await worker.fetch(new Request('https://w.mock/test-telegram?token=secret', { method: 'POST' }), env, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(capturedUrl).toBe('https://api.telegram.org/bottok123/sendMessage');
  });

  it('само POST - GET не минава', async () => {
    const res = await worker.fetch(new Request('https://w.mock/test-telegram?token=secret', { method: 'GET' }), { TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).not.toBe(200);
  });
});

describe('calcPracticalEntryZone (2026-12-04, т.4 от директивата - BILL SHORT казус, TP/invalidation падаха ВЪТРЕ в теоретичната ATR entryZone) - чисто shadow/diagnostic, симетрично LONG/SHORT', () => {
  it('SHORT - практическата зона е пресечната точка над TP и под invalidation (точно BILL SHORT числата)', () => {
    const r = calcPracticalEntryZone({
      direction: 'short', entryZone: { low: 0.004331, high: 0.004429 }, primaryTp: 0.004357, invalidation: 0.004396,
    });
    expect(r.admissible).toBe(true);
    expect(r.low).toBeCloseTo(0.004357, 8); // max(zone.low, TP)
    expect(r.high).toBeCloseTo(0.004396, 8); // min(zone.high, invalidation)
    expect(r.reason).toBeNull();
  });
  it('LONG - симетрично огледално: над invalidation и под TP', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 95, high: 105 }, primaryTp: 103, invalidation: 97,
    });
    expect(r.admissible).toBe(true);
    expect(r.low).toBe(97); // max(zone.low, invalidation)
    expect(r.high).toBe(103); // min(zone.high, TP)
  });
  it('няма допустима зона (TP и invalidation се пресичат обратно) - изрично reason, не просто null', () => {
    const r = calcPracticalEntryZone({
      direction: 'short', entryZone: { low: 100, high: 110 }, primaryTp: 108, invalidation: 102, // low(108) > high(102)
    });
    expect(r.admissible).toBe(false);
    expect(r.reason).toBe('no_admissible_range');
    expect(r.low).toBeNull();
    expect(r.high).toBeNull();
  });
  it('без entryZone -> admissible:false, reason:no_entry_zone', () => {
    expect(calcPracticalEntryZone({ direction: 'long', entryZone: null, primaryTp: 1, invalidation: 1 })).toEqual({ low: null, high: null, admissible: false, reason: 'no_entry_zone' });
  });
  it('без валидна посока -> admissible:false, reason:no_direction', () => {
    expect(calcPracticalEntryZone({ direction: null, entryZone: { low: 1, high: 2 }, primaryTp: 1, invalidation: 1 })).toEqual({ low: null, high: null, admissible: false, reason: 'no_direction' });
  });
  it('без TP/invalidation (само ATR зоната) - цялата теоретична зона остава практическа', () => {
    const r = calcPracticalEntryZone({ direction: 'short', entryZone: { low: 10, high: 20 }, primaryTp: null, invalidation: null });
    expect(r).toEqual({ low: 10, high: 20, admissible: true, reason: null, lowExclusive: false, highExclusive: false });
  });

  // т.3 от директивата (2026-12-04) - STRK SHORT/1000BONK LONG казусите, "референтната и
  // реалната входна цена изглеждат вече отвъд структурното обезсилване за съответната
  // посока". Реалните числа от собственика потвърждават: calcPracticalEntryZone ВЕЧЕ
  // хваща и двата случая правилно - проблемът не е в самото изчисление, а в това, че
  // съобщението показваше само теоретичната ATR зона (entryZone), не практическата.
  it('STRK SHORT (реалните числа) - реалният вход (0.034520) е НАД обезсилването (0.034170) -> practicalEntryZone изключва входа', () => {
    // entryZone (ATR band) под обезсилването, TP още по-ниско (SHORT иска надолу).
    const r = calcPracticalEntryZone({
      direction: 'short', entryZone: { low: 0.03380, high: 0.03460 }, primaryTp: null, invalidation: 0.034170,
    });
    expect(r.admissible).toBe(true);
    expect(r.high).toBeCloseTo(0.034170, 8); // капнато от invalidation
    expect(0.034520).toBeGreaterThan(r.high); // РЕАЛНИЯТ вход е ИЗВЪН практическата зона - точно оплакването
  });
  it('1000BONK LONG (реалните числа) - реалният вход (0.001979) е ПОД обезсилването (0.001988) -> practicalEntryZone изключва входа', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 0.001971, high: 0.001993 }, primaryTp: 0.002010, invalidation: 0.001988,
    });
    expect(r.admissible).toBe(true);
    expect(r.low).toBeCloseTo(0.001988, 8); // капнато от invalidation
    expect(0.001979).toBeLessThan(r.low); // РЕАЛНИЯТ вход е ИЗВЪН практическата зона
  });

  // SL В ПРЕСЕЧНАТА ТОЧКА (2026-12-06, т.1 от директивата - WLFI LONG казус,
  // "зоната не трябва да допуска вход на самия SL или отвъд него, независимо
  // че INVALIDATION е по-далеч"). Точните WLFI числа: zone.low=0.007618076...,
  // primarySl=0.00762 (vp_val, по-тясна граница от invalidation=0.00753) -
  // ПРЕДИ фикса зоната включваше 0.007618-0.00762 (вътре в SL).
  // (2026-12-06, независима проверка на PR #263) - БЕЗ tickSize границата е
  // буквално SL цената, БЕЗ изкуствен margin - маркирана lowExclusive:true
  // (самата цена не е допустима, но числото не е изместено произволно).
  it('WLFI LONG (реалните числа) - SL (0.00762) е по-тясна граница от invalidation (0.00753) -> изключен от зоната (exclusive, без margin)', () => {
    const r = calcPracticalEntryZone({
      direction: 'long',
      entryZone: { low: 0.007618076275606502, high: 0.007821923724393498 },
      primarySl: 0.00762, primaryTp: 0.013002, invalidation: 0.00753,
    });
    expect(r.low).toBe(0.00762); // точната SL цена, НЕ изместена
    expect(r.lowExclusive).toBe(true); // но маркирана като недопустима сама по себе си
    expect(r.admissible).toBe(true);
  });
  it('SHORT, огледално - SL (по-тясна граница) под invalidation изключва горната част на зоната (exclusive, без margin)', () => {
    const r = calcPracticalEntryZone({
      direction: 'short', entryZone: { low: 0.0670, high: 0.0690 }, primarySl: 0.0679, primaryTp: null, invalidation: 0.0879,
    });
    expect(r.high).toBe(0.0679); // точната SL цена
    expect(r.highExclusive).toBe(true);
    expect(r.admissible).toBe(true);
  });
  it('цена точно на SL - границата е точно SL (без margin), маркирана exclusive', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 100, high: 110 }, primarySl: 102, primaryTp: null, invalidation: null,
    });
    expect(r.low).toBe(102);
    expect(r.lowExclusive).toBe(true);
  });
  it('SL по-близо до входа, отколкото TP -> празна зона, reason="sl_or_beyond" (не генеричния "no_admissible_range")', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 100, high: 110 }, primarySl: 109, primaryTp: 108, invalidation: 95,
    });
    expect(r.admissible).toBe(false);
    expect(r.reason).toBe('sl_or_beyond'); // SL(109) > TP(108), без tick -> SL е причината
  });
  it('реален tickSize (ако е наличен) дава ТОЧНАТА съседна допустима цена (inclusive), не exclusive placeholder', () => {
    const withoutTick = calcPracticalEntryZone({ direction: 'long', entryZone: { low: 100, high: 110 }, primarySl: 102, primaryTp: null, invalidation: null });
    const withTick = calcPracticalEntryZone({ direction: 'long', entryZone: { low: 100, high: 110 }, primarySl: 102, primaryTp: null, invalidation: null, tickSize: 0.01 });
    expect(withoutTick.low).toBe(102);
    expect(withoutTick.lowExclusive).toBe(true);
    expect(withTick.low).toBeCloseTo(102.01, 8);
    expect(withTick.lowExclusive).toBe(false); // с реален tick SL+1тик Е допустима цена
  });

  // ЕДИНИЧНА ДОПУСТИМА КОТИРОВКА (2026-12-06, т.3 от независимата проверка
  // на PR #263) - при ИЗВЕСТЕН tick size, ако SL+1тик съвпада ТОЧНО с
  // другата граница (TP/invalidation/zone), това е ЕДНА реална допустима
  // цена - валидна зона (low===high), НЕ празна. Огледално LONG/SHORT,
  // вкл. тесни диапазони.
  it('LONG, тесен диапазон - SL+1тик съвпада точно с TP -> единична допустима котировка, НЕ празна зона', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 100, high: 110 }, primarySl: 102, primaryTp: 103, invalidation: null, tickSize: 1,
    });
    expect(r.admissible).toBe(true);
    expect(r.low).toBe(103);
    expect(r.high).toBe(103); // единична котировка
    expect(r.lowExclusive).toBe(false);
  });
  it('SHORT, тесен диапазон, огледално - SL-1тик съвпада точно с TP -> единична допустима котировка', () => {
    const r = calcPracticalEntryZone({
      direction: 'short', entryZone: { low: 90, high: 100 }, primarySl: 98, primaryTp: 97, invalidation: null, tickSize: 1,
    });
    expect(r.admissible).toBe(true);
    expect(r.low).toBe(97);
    expect(r.high).toBe(97);
    expect(r.highExclusive).toBe(false);
  });
  it('СЪЩОТО съвпадение, но БЕЗ известен tick size -> остава празна зона (exclusive граница никога не дава единична котировка)', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 100, high: 110 }, primarySl: 102, primaryTp: 102, invalidation: null,
    });
    expect(r.admissible).toBe(false);
    expect(r.reason).toBe('sl_or_beyond');
  });
  it('без primarySl (null) - поведението остава байт-идентично на старата функция (регресия), lowExclusive/highExclusive=false', () => {
    const r = calcPracticalEntryZone({ direction: 'short', entryZone: { low: 0.004331, high: 0.004429 }, primaryTp: 0.004357, invalidation: 0.004396 });
    expect(r).toEqual({ low: 0.004357, high: 0.004396, admissible: true, reason: null, lowExclusive: false, highExclusive: false });
  });

  // РАВЕНСТВО ОТ САМОТО НАЧАЛО (2026-12-06, независима проверка на PR #264) -
  // старата проверка "newLow===slExcluded && newLow>low" пропускаше случая,
  // когато entryZone.low/high ВЕЧЕ е точно равна на SL (max()/min() не я
  // "премества", защото вече е там) - lowIsBinding/highIsBinding оставаха
  // false, а те трябваше да бъдат true. Огледално LONG/SHORT.
  it('LONG - entryZone.low е ВЕЧЕ точно равна на SL (без tick) -> все пак lowExclusive:true (не само когато max() я променя)', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 102, high: 110 }, primarySl: 102, primaryTp: null, invalidation: null,
    });
    expect(r.low).toBe(102);
    expect(r.lowExclusive).toBe(true);
  });
  it('SHORT, огледално - entryZone.high е ВЕЧЕ точно равна на SL (без tick) -> highExclusive:true', () => {
    const r = calcPracticalEntryZone({
      direction: 'short', entryZone: { low: 90, high: 98 }, primarySl: 98, primaryTp: null, invalidation: null,
    });
    expect(r.high).toBe(98);
    expect(r.highExclusive).toBe(true);
  });
  it('LONG - entryZone.low ВЕЧЕ точно равна на SL+tick (известен tick) -> lowExclusive:false (реална допустима цена, не само "непроменена")', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 102.01, high: 110 }, primarySl: 102, primaryTp: null, invalidation: null, tickSize: 0.01,
    });
    expect(r.low).toBeCloseTo(102.01, 8);
    expect(r.lowExclusive).toBe(false);
  });

  // MAX CHASE СЪГЛАСУВАНЕ (06.12, реален COMP/ESPORTS казус, донесен от
  // собственика - виж коментара над calcPracticalEntryZone в worker.js за
  // пълния технически контекст). Симетрично LONG/SHORT: MAX CHASE е горна
  // граница за LONG, долна за SHORT.
  it('РЕАЛНИЯТ COMP СЛУЧАЙ - LONG зона [11.612, 11.828] е ЦЯЛА отвъд MAX CHASE (11.6) -> недопустима, reason=beyond_max_chase (преди фикса се водеше admissible:true)', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 11.611958439703288, high: 11.828041560296713 },
      primarySl: 11.1566, primaryTp: 12.7205, invalidation: 10.8, maxChase: 11.6,
    });
    expect(r.admissible).toBe(false);
    expect(r.reason).toBe('beyond_max_chase');
    expect(r.low).toBeNull();
    expect(r.high).toBeNull();
  });
  it('РЕАЛНИЯТ ESPORTS СЛУЧАЙ - LONG зона частично отвъд MAX CHASE (0.00908) -> оставащата допустима подзона е ПОД MAX CHASE, НЕ цялата оригинална зона', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 0.009016264333378404, high: 0.009243735666621594 },
      primarySl: 0.00873368, primaryTp: 0.009226970000000001, invalidation: 0.005899, maxChase: 0.00908,
    });
    expect(r.admissible).toBe(true);
    expect(r.high).toBeCloseTo(0.00908, 10); // стегнато от MAX CHASE, НЕ 0.00922697 (старото, неправилно поведение)
    expect(r.low).toBeCloseTo(0.009016264333378404, 10);
  });
  it('LONG - MAX CHASE над зоната (не binding) -> зоната остава непипната', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 99, high: 101 }, primarySl: 95, primaryTp: 110, invalidation: null, maxChase: 105,
    });
    expect(r.admissible).toBe(true);
    expect(r.low).toBe(99);
    expect(r.high).toBe(101);
  });
  it('SHORT, огледално - MAX CHASE е долна граница, зоната цялата под него -> недопустима, reason=beyond_max_chase', () => {
    const r = calcPracticalEntryZone({
      direction: 'short', entryZone: { low: 90, high: 95 }, primarySl: 100, primaryTp: 80, invalidation: null, maxChase: 96,
    });
    expect(r.admissible).toBe(false);
    expect(r.reason).toBe('beyond_max_chase');
  });
  it('без подаден maxChase (null) - непроменено поведение (регресия за всичките предишни тестове в тоя describe)', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 99, high: 101 }, primarySl: 95, primaryTp: 110, invalidation: null,
    });
    expect(r.admissible).toBe(true);
    expect(r.low).toBe(99);
    expect(r.high).toBe(101);
  });
  it('MAX CHASE не създава "единична допустима котировка" изключение (за разлика от SL+tick) - колапс до точка е недопустим', () => {
    const r = calcPracticalEntryZone({
      direction: 'long', entryZone: { low: 99, high: 101 }, primarySl: null, primaryTp: null, invalidation: null, maxChase: 99,
    });
    expect(r.admissible).toBe(false);
    expect(r.reason).toBe('beyond_max_chase');
  });
});

describe('ПРАКТИЧЕСКА ВХОДНА ЗОНА В СЪОБЩЕНИЕТО (2026-12-04, т.3 от директивата - "как вече изградената practicalEntryZone може да предотврати представянето на противоречиви входни диапазони?") - показваме я явно, вкл. ⚠️ при admissible:false', () => {
  it('structural - редът с практическата зона стои ВЕДНАГА след "Входна зона", ПРЕДИ MAX CHASE', () => {
    const idx = workerSrc.indexOf('`Входна зона: ${formatPrice(experimental.entryZone.low)}');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 2000);
    expect(block).toContain('formatPracticalZoneText(experimental.practicalEntryZone)');
    const maxChaseIdx = block.indexOf('MAX CHASE');
    const practicalIdx = block.indexOf('formatPracticalZoneText');
    expect(practicalIdx).toBeGreaterThan(-1);
    expect(practicalIdx).toBeLessThan(maxChaseIdx);
  });
});

// formatPracticalZoneText (2026-12-06, независима проверка на PR #264 -
// "известието... трябва изрично да пише 'над 0.00762', а не да включва
// самата SL цена") - директни unit тестове на самата функция.
describe('formatPracticalZoneText (2026-12-06) - изрично "над"/"под" словo за exclusive граници', () => {
  it('admissible, без exclusive граници - обикновен диапазон, без "над"/"под"', () => {
    expect(formatPracticalZoneText({ low: 100, high: 110, admissible: true, reason: null, lowExclusive: false, highExclusive: false }))
      .toBe(`Практическа зона (съгласувана с TP/SL/обезсилване): ${formatPrice(100)} - ${formatPrice(110)}`);
  });
  it('lowExclusive:true (LONG, SL граница) - "над X", не просто X', () => {
    const text = formatPracticalZoneText({ low: 0.00762, high: 0.007822, admissible: true, reason: null, lowExclusive: true, highExclusive: false });
    expect(text).toContain('над');
    expect(text).not.toMatch(/: 0\.0076200? -/); // не показва голата SL цена като обикновена долна граница
  });
  it('highExclusive:true (SHORT, SL граница) - "под Y", не просто Y', () => {
    const text = formatPracticalZoneText({ low: 0.067, high: 0.0679, admissible: true, reason: null, lowExclusive: false, highExclusive: true });
    expect(text).toContain('под');
  });
  it('admissible:false - текстът "Няма практическа входна зона", с reason', () => {
    expect(formatPracticalZoneText({ low: null, high: null, admissible: false, reason: 'sl_or_beyond' }))
      .toContain('⚠️ Няма практическа входна зона (sl_or_beyond)');
  });
  it('null zone -> null (без грешка)', () => {
    expect(formatPracticalZoneText(null)).toBeNull();
  });
});

describe('calcDynamicMrRiskReward (2026-12-04, т.5 от директивата) - динамично R:R спрямо актуална котировка, БЕЗ да презаписва оригиналния snapshot', () => {
  function sampleMatureEpisode(overrides = {}) {
    return {
      id: 'ep-1', symbol: 'HYPERUSDT', status: 'mature',
      ss: { entry: { at: 1, price: 100, direction: 'short' } },
      experimental: {
        direction: 'short', primarySl: 110, primaryTp: 90,
        costs: { totalCostPct: 0.5, netRiskRewardRatio: 1.23 },
        mexc: { executablePriceReliable: false },
      },
      ...overrides,
    };
  }
  it('връща null при липсващ experimental/entry/невалидна посока/липсващ SL-TP', () => {
    expect(calcDynamicMrRiskReward(null, { price: 100 })).toBeNull();
    expect(calcDynamicMrRiskReward({ ss: { entry: null } }, { price: 100 })).toBeNull();
    expect(calcDynamicMrRiskReward({ ss: { entry: { price: 1 } }, experimental: { direction: 'sideways', primarySl: 1, primaryTp: 1 } }, { price: 100 })).toBeNull();
    expect(calcDynamicMrRiskReward({ ss: { entry: { price: 1 } }, experimental: { direction: 'long', primarySl: null, primaryTp: 1 } }, { price: 100 })).toBeNull();
  });
  it('без текуща цена (result.price=null) -> null', () => {
    expect(calcDynamicMrRiskReward(sampleMatureEpisode(), { price: null })).toBeNull();
  });
  it('SHORT - преизчислява risk/reward спрямо ТЕКУЩАТА цена, преизползва СЪЩИТЕ SL/TP нива', () => {
    // entry беше 100, SL=110, TP=90 - текущата цена вече е 95 (движение надолу, по-близо до TP)
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode(), { price: 95 });
    expect(dyn.currentPrice).toBe(95);
    expect(dyn.riskPct).toBeCloseTo(Math.abs(95 - 110) / 95 * 100, 6); // ~15.79
    expect(dyn.rewardPct).toBeCloseTo(Math.abs(90 - 95) / 95 * 100, 6); // ~5.26
    expect(dyn.riskRewardRatio).toBeCloseTo(dyn.rewardPct / dyn.riskPct, 6);
    expect(dyn.netRiskRewardRatio).toBeCloseTo((dyn.rewardPct - 0.5) / (dyn.riskPct + 0.5), 6);
    expect(dyn.priceMovedSinceEntryPct).toBeCloseTo(-5, 6); // (95-100)/100*100
    expect(dyn.originalNetRiskRewardRatio).toBe(1.23); // непипнат оригинален snapshot
    expect(dyn.costsReused.mexcPremiumFromOriginalSnapshot).toBe(true);
    expect(dyn.costsReused.mexcSnapshotReliableAtEntry).toBe(false);
  });
  it('НЕ пипа episode обекта по никакъв начин (без мутация, без презаписване)', () => {
    const episode = sampleMatureEpisode();
    const snapshot = JSON.stringify(episode);
    calcDynamicMrRiskReward(episode, { price: 95 });
    expect(JSON.stringify(episode)).toBe(snapshot);
  });

  // СТАТУС + ЯВНА БАЗА (2026-12-06, т.2 от директивата - WLFI LONG казус,
  // "не показваме подвеждащо положително R:R вследствие на Math.abs").
  it('riskRewardBasis е винаги "live_price_vs_signal_levels" (изрично различен от Binance analytical/MEXC/fill)', () => {
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode(), { price: 95 });
    expect(dyn.riskRewardBasis).toBe('live_price_vs_signal_levels');
  });
  it('status="active", когато цената е между SL/TP/invalidation (нормален случай)', () => {
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode(), { price: 95 });
    expect(dyn.status).toBe('active');
    expect(dyn.slBreached).toBe(false);
  });
  it('status="sl_breached_needs_reassessment" -> riskPct/rewardPct/R:R стават null (НЕ подвеждащо положително R:R, независима проверка на PR #263)', () => {
    // SHORT, SL=110 - цена 115 е ОТВЪД SL (нагоре, срещу SHORT-а).
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode(), { price: 115 });
    expect(dyn.status).toBe('sl_breached_needs_reassessment');
    expect(dyn.slBreached).toBe(true);
    expect(dyn.riskPct).toBeNull();
    expect(dyn.rewardPct).toBeNull();
    expect(dyn.riskRewardRatio).toBeNull();
    expect(dyn.netRiskPct).toBeNull();
    expect(dyn.netRewardPct).toBeNull();
    expect(dyn.netRiskRewardRatio).toBeNull();
  });
  it('status="invalidation_breached" има приоритет пред sl_breached, когато и двете са вярни - R:R family също null', () => {
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode({
      experimental: { direction: 'short', primarySl: 110, primaryTp: 90, invalidation: 112, costs: {} },
    }), { price: 115 }); // отвъд SL(110) И invalidation(112)
    expect(dyn.status).toBe('invalidation_breached');
    expect(dyn.slBreached).toBe(true);
    expect(dyn.invalidationBreached).toBe(true);
    expect(dyn.riskPct).toBeNull();
    expect(dyn.riskRewardRatio).toBeNull();
  });
  it('status="tp_reached" има приоритет пред всичко останало - R:R family null (целта вече достигната, не прогноза занапред)', () => {
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode(), { price: 88 }); // SHORT TP=90, 88 е отвъд (надолу)
    expect(dyn.status).toBe('tp_reached');
    expect(dyn.tpReached).toBe(true);
    expect(dyn.riskPct).toBeNull();
    expect(dyn.rewardPct).toBeNull();
  });
  it('status="max_chase_breached", когато нищо друго не е пробито, но MAX CHASE е - R:R family null', () => {
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode({
      experimental: { direction: 'short', primarySl: 110, primaryTp: 80, maxChase: 97, costs: {} },
    }), { price: 95 }); // под maxChase(97) за SHORT = вече избягал допълнително надолу, но не SL/TP/invalidation
    expect(dyn.status).toBe('max_chase_breached');
    expect(dyn.maxChaseBreached).toBe(true);
    expect(dyn.riskPct).toBeNull();
  });
  it('status="active" - riskPct/rewardPct са знакови (не Math.abs), но съвпадат по величина с преди, щом цената е от правилната страна', () => {
    // SHORT, entry=100, SL=110, TP=90, цена=95 - между TP и SL, нормален активен случай.
    const dyn = calcDynamicMrRiskReward(sampleMatureEpisode(), { price: 95 });
    expect(dyn.status).toBe('active');
    expect(dyn.riskPct).toBeCloseTo((110 - 95) / 95 * 100, 6); // знаково: SL-price за SHORT, същата величина като Math.abs тук
    expect(dyn.rewardPct).toBeCloseTo((95 - 90) / 95 * 100, 6);
  });
});

describe('classifyMrDynamicRiskStatus (2026-12-06, т.2 от директивата - WLFI LONG казус) - знакови сравнения, НЕ Math.abs', () => {
  it('LONG - price под primarySl -> sl_breached, НЕ active (Math.abs щеше да скрие посоката)', () => {
    const r = classifyMrDynamicRiskStatus({ direction: 'long', currentPrice: 95, primarySl: 100, invalidation: 90, primaryTp: 120, maxChase: null });
    expect(r.status).toBe('sl_breached_needs_reassessment');
    expect(r.slBreached).toBe(true);
  });
  it('LONG - price точно на primarySl -> sl_breached (строго включваща граница "на самия SL")', () => {
    const r = classifyMrDynamicRiskStatus({ direction: 'long', currentPrice: 100, primarySl: 100, invalidation: 90, primaryTp: 120, maxChase: null });
    expect(r.slBreached).toBe(true);
  });
  it('SHORT - огледално: price над primarySl -> sl_breached', () => {
    const r = classifyMrDynamicRiskStatus({ direction: 'short', currentPrice: 105, primarySl: 100, invalidation: 110, primaryTp: 80, maxChase: null });
    expect(r.status).toBe('sl_breached_needs_reassessment');
  });
  it('без primarySl/invalidation/primaryTp/maxChase -> status="active", без грешка', () => {
    const r = classifyMrDynamicRiskStatus({ direction: 'long', currentPrice: 100, primarySl: null, invalidation: null, primaryTp: null, maxChase: null });
    expect(r).toEqual({ status: 'active', slBreached: false, invalidationBreached: false, tpReached: false, maxChaseBreached: false });
  });
});

describe('GET /mr-dynamic-rr (2026-12-04, т.5) - read-only ендпойнт, никога не пипа episode-а', () => {
  afterEach(() => { globalThis.fetch = undefined; });
  const flatRouter = () => async (url) => {
    const s = String(url);
    if (s.includes('/klines')) return new Response(JSON.stringify(Array.from({ length: 60 }, (_, i) => [i, '100', '100', '100', '100', '1', i, '1', 1, '1', '1', '0'])), { status: 200 });
    return new Response(JSON.stringify({ code: -1 }), { status: 503 });
  };
  it('без/грешен token -> 401', async () => {
    const res = await worker.fetch(new Request('https://w.mock/mr-dynamic-rr?id=x'), { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('без ?id= -> 400', async () => {
    const res = await worker.fetch(new Request('https://w.mock/mr-dynamic-rr?token=secret'), { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(400);
  });
  it('episode не съществува -> 404', async () => {
    const res = await worker.fetch(new Request('https://w.mock/mr-dynamic-rr?token=secret&id=ghost'), { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(404);
  });
  it('mature episode с валиден experimental -> 200, dynamic обект, episode-ът остава НЕПИПНАТ в KV', async () => {
    globalThis.fetch = flatRouter();
    const episode = {
      id: 'ep-1', symbol: 'THEUSDT', status: 'mature',
      ss: { entry: { at: 1, price: 100, direction: 'short' } },
      experimental: { direction: 'short', primarySl: 110, primaryTp: 90, costs: { totalCostPct: 0.5, netRiskRewardRatio: 1.1 }, mexc: { executablePriceReliable: false } },
    };
    const kv = makeKv({ 'mrepisode:ep-1': JSON.stringify(episode) });
    const before = kv.m.get('mrepisode:ep-1');
    const res = await worker.fetch(new Request('https://w.mock/mr-dynamic-rr?token=secret&id=ep-1'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe('ep-1');
    expect(body.symbol).toBe('THEUSDT');
    expect(body.dynamic).not.toBeNull();
    expect(body.dynamic.currentPrice).toBeTypeOf('number');
    expect(body.dynamic.originalNetRiskRewardRatio).toBe(1.1);
    expect(kv.m.get('mrepisode:ep-1')).toBe(before); // байт-идентичен, нулева мутация
  });
  it('pre-entry episode (без experimental) -> 200, dynamic:null', async () => {
    globalThis.fetch = flatRouter();
    const kv = makeKv({ 'mrepisode:ep-2': JSON.stringify({ id: 'ep-2', symbol: 'THEUSDT', status: 'queued', ss: { entry: null } }) });
    const res = await worker.fetch(new Request('https://w.mock/mr-dynamic-rr?token=secret&id=ep-2'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.dynamic).toBeNull();
  });
});

describe('GET /market-forensics (2026-12-04, "повтарящи се модели" - EVAA/BULLA) - чисто read-only dump на вече смятаните от scanSymbolSignals стойности, НЕ нова логика', () => {
  afterEach(() => { globalThis.fetch = undefined; });
  const flatRouter = () => async (url) => {
    const s = String(url);
    if (s.includes('/klines')) return new Response(JSON.stringify(Array.from({ length: 60 }, (_, i) => [i, '100', '100', '100', '100', '1', i, '1', 1, '1', '1', '0'])), { status: 200 });
    return new Response(JSON.stringify({ code: -1 }), { status: 503 });
  };
  it('без/грешен token -> 401', async () => {
    const res = await worker.fetch(new Request('https://w.mock/market-forensics?symbol=EVAAUSDT'), { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('без ?symbol= -> 400', async () => {
    const res = await worker.fetch(new Request('https://w.mock/market-forensics?token=secret'), { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(400);
  });
  it('валиден символ -> 200, result съдържа ВЕЧЕ смятаните SPARK/FlowWarming/Trap/OI/taker/liqGravity полета (структурна+shape проверка, не нова логика)', async () => {
    globalThis.fetch = flatRouter();
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/market-forensics?token=secret&symbol=EVAAUSDT'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.symbol).toBe('EVAAUSDT');
    expect(body.at).toBeTypeOf('number');
    expect(body).toHaveProperty('oiHistWide'); // по-широк прозорец (5m×25≈125мин) за 5/15/30/60/120-мин реконструкция, независим от scanSymbolSignals вътрешния limit=13
    expect(body).toHaveProperty('takerHistWide');
    const r = body.result;
    for (const field of [
      'price', 'sparkTier', 'sparkDirection', 'sparkOiDelta5m', 'sparkOiDelta15m', 'sparkOiDelta1h', 'sparkVolRatio',
      'takerBuyPressure', 'takerDelta5m', 'takerDelta15m', 'takerDelta1h',
      'flowWarmingTier', 'flowWarmingDirection', 'trapTier', 'trapDirection',
      'liqGravityTier', 'liqGravityDirection', 'liqGravityDistancePct',
      'entryResult', 'trendEntryResult',
    ]) {
      expect(r).toHaveProperty(field);
    }
  });
  it('пише в mrsigstate:SYMBOL, НИКОГА в sigstate:SYMBOL (изолация, огледално на останалата MR интеграция)', async () => {
    globalThis.fetch = flatRouter();
    const kv = makeKv();
    await worker.fetch(new Request('https://w.mock/market-forensics?token=secret&symbol=EVAAUSDT'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(kv.m.has('mrsigstate:EVAAUSDT')).toBe(true);
    expect(kv.m.has('sigstate:EVAAUSDT')).toBe(false);
  });
});

describe('(G) buildMrExperimentalSignal - Ф3 (SL/TP/invalidation/R:R/validity/costs/MEXC price)', () => {
  const NOW = 1801000000000;

  it('връща null при липсваща/невалидна посока или entryPrice', () => {
    expect(buildMrExperimentalSignal({ matureEntry: { direction: null }, result: { price: 1 }, mrEvent: null, now: NOW })).toBeNull();
    expect(buildMrExperimentalSignal({ matureEntry: { direction: 'long' }, result: { price: null }, mrEvent: null, now: NOW })).toBeNull();
  });

  // NOTIFICATION SUPPRESSED (06.12, реални COMP/ESPORTS казуси, донесени от
  // собственика - "при празна допустима зона или неизгодно R:R да няма
  // известие, представено като използваем ENTRY"). Чисто pure тестове на
  // buildMrExperimentalSignal.notificationSuppressed/Reason - wiring-а в
  // processMrPoolMember (sendTelegram vs REWATCH) само чете тия полета.
  it('РЕАЛНИЯТ COMP СЛУЧАЙ - цената вече е отвъд MAX CHASE -> notificationSuppressed=true, reason=no_admissible_entry_zone', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 95 };
    const result = {
      price: 100, atr1h: 2, support: 90, resistance: 140, vpVal: 85, vpVah: 150,
      targetDirection: 'long', targetPrice: 130, targetMagnets: [],
    };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.practicalEntryZone.admissible).toBe(false);
    expect(sig.practicalEntryZone.reason).toBe('beyond_max_chase');
    expect(sig.notificationSuppressed).toBe(true);
    expect(sig.notificationSuppressedReason).toBe('no_admissible_entry_zone');
  });
  it('РЕАЛНИЯТ ESPORTS СЛУЧАЙ - допустима зона, но нетно R:R под 1 (TP твърде близо спрямо риска) -> notificationSuppressed=true, reason=unfavorable_net_rr', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: null };
    const result = {
      price: 100, atr1h: 2, support: 95, resistance: 140, vpVal: 94, vpVah: 150,
      targetDirection: 'long', targetPrice: 101, targetMagnets: [],
    };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.practicalEntryZone.admissible).toBe(true); // зоната сама по себе си е наред
    expect(sig.costs.netRiskRewardRatio).toBeLessThan(MR_SIGNAL_MIN_NET_RR);
    expect(sig.notificationSuppressed).toBe(true);
    expect(sig.notificationSuppressedReason).toBe('unfavorable_net_rr');
  });
  it('качествен сигнал - допустима зона И добро нетно R:R -> notificationSuppressed=false', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 130 };
    const result = {
      price: 100, atr1h: 2, support: 95, resistance: 140, vpVal: 93, vpVah: 150,
      targetDirection: 'long', targetPrice: 115,
      liqGravityDirection: 'long', liqGravityClusterPrice: 120, liqGravityClusterUsd: 500000,
      targetMagnets: [{ price: 110 }],
    };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.practicalEntryZone.admissible).toBe(true);
    expect(sig.costs.netRiskRewardRatio).toBeGreaterThan(MR_SIGNAL_MIN_NET_RR);
    expect(sig.notificationSuppressed).toBe(false);
    expect(sig.notificationSuppressedReason).toBeNull();
  });

  // ПОВИШАВАНЕ НА DIRECTION CONFIRMATION ОТ SHADOW В РЕАЛЕН GATE (12.12.2026,
  // спешен списък т.4 - "без потвърждение няма вход"). Реюзва ТОЧНО
  // "качествения сигнал" фикстурата по-горе (admissible:true, добро R:R) -
  // единствената разлика е directionConfirmation.
  describe('DIRECTION CONFIRMATION GATE (12.12.2026, т.4 - "без потвърждение няма вход")', () => {
    const goodMatureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 130 };
    const goodResult = {
      price: 100, atr1h: 2, support: 95, resistance: 140, vpVal: 93, vpVah: 150,
      targetDirection: 'long', targetPrice: 115,
      liqGravityDirection: 'long', liqGravityClusterPrice: 120, liqGravityClusterUsd: 500000,
      targetMagnets: [{ price: 110 }],
    };

    it("АКТИВНО противоречие (phase='reversal', СЪЩАТА посока) -> suppressed, reason=direction_confirmation_reversal", () => {
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 1, coveragePct: 25, phase: 'reversal' };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('direction_confirmation_reversal');
    });

    it('SHORT - симетрично на LONG случая', () => {
      const matureEntry = { direction: 'short', mode: 'mean_reversion', triggerClose: 100, structRef: 70 };
      const result = {
        price: 100, atr1h: 2, support: 60, resistance: 105, vpVal: 65, vpVah: 107,
        targetDirection: 'short', targetPrice: 85,
        liqGravityDirection: 'short', liqGravityClusterPrice: 80, liqGravityClusterUsd: 500000,
        targetMagnets: [{ price: 90 }],
      };
      const directionConfirmation = { direction: 'short', appliedCount: 3, confirmingCount: 0, coveragePct: 0, phase: 'reversal' };
      const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('direction_confirmation_reversal');
    });

    it("phase='reversal', НО РАЗМИНАВАЩА СЕ посока (confirmation за 'short', вход 'long') -> НЕ suppressed", () => {
      const directionConfirmation = { direction: 'short', appliedCount: 4, confirmingCount: 1, coveragePct: 25, phase: 'reversal' };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(false);
      expect(sig.notificationSuppressedReason).toBeNull();
    });

    it("appliedCount=0 (ЛИПСА на данни, НЕ противоречие) -> НЕ suppressed ('null никога не блокира')", () => {
      const directionConfirmation = { direction: 'long', appliedCount: 0, confirmingCount: 0, coveragePct: null, phase: 'unknown' };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(false);
      expect(sig.notificationSuppressedReason).toBeNull();
    });

    it("appliedCount=1 (ЕДИНСТВЕН сигнал, phase='reversal' тривиално при n=1) -> НЕ suppressed (MR_CONFIRMATION_GATE_MIN_APPLIED=2 защита, 12.12 follow-up т.2)", () => {
      const directionConfirmation = { direction: 'long', appliedCount: 1, confirmingCount: 0, coveragePct: 0, phase: 'reversal' };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(false);
      expect(sig.notificationSuppressedReason).toBeNull();
    });

    it('appliedCount=2 (минимумът) -> вече suppressed, точно на границата', () => {
      const directionConfirmation = { direction: 'long', appliedCount: 2, confirmingCount: 0, coveragePct: 0, phase: 'reversal' };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('direction_confirmation_reversal');
    });

    it('directionConfirmation===null (изцяло липсващ) -> НЕ suppressed, непроменено старо поведение', () => {
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, directionConfirmation: null });
      expect(sig.notificationSuppressed).toBe(false);
      expect(sig.notificationSuppressedReason).toBeNull();
    });

    it("phase='continuation' (coveragePct 50-74, нито reversal нито initial_acceleration) -> НЕ suppressed", () => {
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 2, coveragePct: 50, phase: 'continuation' };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(false);
    });

    it('другите suppress причини остават с ПРИОРИТЕТ пред confirmation (zoneUnusable първо в реда)', () => {
      const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 95 };
      const result = {
        price: 100, atr1h: 2, support: 90, resistance: 140, vpVal: 85, vpVah: 150,
        targetDirection: 'long', targetPrice: 130, targetMagnets: [],
      };
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 1, coveragePct: 25, phase: 'reversal' };
      const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW, directionConfirmation });
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('no_admissible_entry_zone'); // не direction_confirmation_reversal
    });
  });

  // deriveMrMatureEntry - УСКОРЯВАЩАТА страна на т.4 (виж коментара над
  // функцията в worker.js). Чист, pure тест - wiring-а в processMrPoolMember
  // само вика функцията, не пипа логиката.
  describe('deriveMrMatureEntry (12.12.2026, т.4 - "незабавно при достатъчно потвърждение")', () => {
    it('engine ВЕЧЕ има matureEntry -> запазва се непроменено, + entrySource:"engine"', () => {
      const engineMatureEntry = { mode: 'mean_reversion', direction: 'long', triggerClose: 100, structRef: 95, status: 'entry' };
      const r = deriveMrMatureEntry({ engineMatureEntry, directionConfirmation: null, now: NOW });
      expect(r).toEqual({ ...engineMatureEntry, entrySource: 'engine' });
    });

    it("engine БЕЗ matureEntry, confirmation phase='initial_acceleration' (LONG) -> синтезира fast-path вход", () => {
      // Етап I.3 (29.12.2026, т.4 follow-up) - fast-path-ът вече изисква
      // structureBreak5m.brokeInDirection===true като твърдо условие, не
      // само coveragePct>=75 - виж коментара над deriveMrMatureEntry.
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 4, coveragePct: 100, phase: 'initial_acceleration', structureBreak5m: { brokeInDirection: true } };
      const r = deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW });
      expect(r).toEqual({
        mode: 'mean_reversion', direction: 'long', triggerClose: null, structRef: null,
        entrySource: 'confirmation_fast_path', at: NOW,
      });
    });

    it('симетрично SHORT', () => {
      const directionConfirmation = { direction: 'short', appliedCount: 3, confirmingCount: 3, coveragePct: 100, phase: 'initial_acceleration', structureBreak5m: { brokeInDirection: true } };
      const r = deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW });
      expect(r.direction).toBe('short');
      expect(r.entrySource).toBe('confirmation_fast_path');
    });

    it("phase='continuation' (под 75% праг) -> null, НЕ fast-path", () => {
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 3, coveragePct: 74, phase: 'continuation' };
      expect(deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW })).toBeNull();
    });

    it('appliedCount=0 (липса на данни) -> null, не fabrикува вход от нищо', () => {
      const directionConfirmation = { direction: 'long', appliedCount: 0, confirmingCount: 0, coveragePct: null, phase: 'unknown' };
      expect(deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW })).toBeNull();
    });

    it("appliedCount=1 (ЕДИНСТВЕН сигнал, phase='initial_acceleration' тривиално при n=1) -> null (MR_CONFIRMATION_GATE_MIN_APPLIED=2 защита)", () => {
      const directionConfirmation = { direction: 'long', appliedCount: 1, confirmingCount: 1, coveragePct: 100, phase: 'initial_acceleration' };
      expect(deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW })).toBeNull();
    });

    it('appliedCount=2 (минимумът) -> fast-path сработва, точно на границата', () => {
      const directionConfirmation = { direction: 'long', appliedCount: 2, confirmingCount: 2, coveragePct: 100, phase: 'initial_acceleration', structureBreak5m: { brokeInDirection: true } };
      const r = deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW });
      expect(r).not.toBeNull();
      expect(r.entrySource).toBe('confirmation_fast_path');
    });

    it('phase="initial_acceleration" + coveragePct>=75, НО structureBreak5m.brokeInDirection:false -> null (т.4 follow-up - fast-path изисква реален close-пробив, не само structure/liquidity глас)', () => {
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 4, coveragePct: 100, phase: 'initial_acceleration', structureBreak5m: { brokeInDirection: false } };
      expect(deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW })).toBeNull();
    });
    it('phase="initial_acceleration" + coveragePct>=75, structureBreak5m изобщо липсва (undefined) -> null (честно UNKNOWN никога не минава за потвърждение)', () => {
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 4, coveragePct: 100, phase: 'initial_acceleration' };
      expect(deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW })).toBeNull();
    });

    it('directionConfirmation===null -> null (нищо за работа)', () => {
      expect(deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation: null, now: NOW })).toBeNull();
    });

    it("phase='reversal' (под engine, НЕ fast-path - fast-path-ът работи само при initial_acceleration)", () => {
      const directionConfirmation = { direction: 'long', appliedCount: 4, confirmingCount: 0, coveragePct: 0, phase: 'reversal' };
      expect(deriveMrMatureEntry({ engineMatureEntry: null, directionConfirmation, now: NOW })).toBeNull();
    });
  });

  // РЕАЛНИЯТ SOPH LONG СЛУЧАЙ (10.12, собственикът - "MAX CHASE 0.000623 при
  // актуална MEXC референция 0.000625 и реален вход 0.0006254, зоната е
  // коригирана, но сигналът е изпратен при цена извън нея"). zoneUnusable/
  // rrUnusable по-горе покриват САМО "зоната самата по себе си е невалидна/
  // празна" - НЕ "зоната е валидна, но текущата изпълнима MEXC цена вече е
  // избягала извън нея" - именно тоя пропуск. Фикстурата тук реюзва
  // ТОЧНО "качествения сигнал" фикстурата по-горе (admissible:true, добро
  // R:R) - единствената разлика е mexcLivePrice извън зоната.
  describe('ЦЕНА ИЗВЪН PRACTICAL ZONE (10.12, реален SOPH LONG казус)', () => {
    const goodMatureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 130 };
    const goodResult = {
      price: 100, atr1h: 2, support: 95, resistance: 140, vpVal: 93, vpVah: 150,
      targetDirection: 'long', targetPrice: 115,
      liqGravityDirection: 'long', liqGravityClusterPrice: 120, liqGravityClusterUsd: 500000,
      targetMagnets: [{ price: 110 }],
    };

    it('LONG - mexcLivePrice НАД zone.high (аналог на SOPH: 0.0006247 > 0.0006233) -> notificationSuppressed=true, reason=price_outside_practical_zone', () => {
      const mexcLivePrice = { price: 101, venue: 'mexc_futures', candleAt: NOW };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, mexcLivePrice });
      expect(sig.practicalEntryZone.admissible).toBe(true); // зоната самата по себе си е наред - СЪЩИЯТ пропуск като SOPH
      expect(sig.mexc.executablePrice).toBe(101);
      expect(sig.mexc.executablePriceReliable).toBe(true);
      expect(101).toBeGreaterThan(sig.practicalEntryZone.high); // потвърждава реалния пропуск, не измислен сценарий
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('price_outside_practical_zone');
    });

    it('SHORT - mexcLivePrice ПОД zone.low (симетрично на LONG случая)', () => {
      const matureEntry = { direction: 'short', mode: 'mean_reversion', triggerClose: 100, structRef: 70 };
      const result = {
        price: 100, atr1h: 2, support: 60, resistance: 105, vpVal: 65, vpVah: 107,
        targetDirection: 'short', targetPrice: 85,
        liqGravityDirection: 'short', liqGravityClusterPrice: 80, liqGravityClusterUsd: 500000,
        targetMagnets: [{ price: 90 }],
      };
      const mexcLivePrice = { price: 99, venue: 'mexc_futures', candleAt: NOW };
      const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW, mexcLivePrice });
      expect(sig.practicalEntryZone.admissible).toBe(true);
      expect(99).toBeLessThan(sig.practicalEntryZone.low);
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('price_outside_practical_zone');
    });

    it('mexcLivePrice ВЪТРЕ в zone (нормален случай) -> notificationSuppressed остава false (регресия върху съществуващото поведение)', () => {
      const mexcLivePrice = { price: 100, venue: 'mexc_futures', candleAt: NOW }; // 100 е вътре в [99.5, 100.5]
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW, mexcLivePrice });
      expect(sig.notificationSuppressed).toBe(false);
      expect(sig.notificationSuppressedReason).toBeNull();
    });

    it('без mexcLivePrice/mrEvent (mexcExecutablePrice=null) -> липсващи данни НЕ блокират, notificationSuppressed остава false', () => {
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: null, now: NOW });
      expect(sig.mexc.executablePrice).toBeNull();
      expect(sig.notificationSuppressed).toBe(false);
    });

    it('стара/непотвърдена MEXC snapshot котировка (mexcVenueStale), дори извън зоната -> НЕ суспендира (не вярваме на ненадеждна цена да отсъди известието)', () => {
      // mrEvent.times.sent много по-стар от validityHours (4ч за mean_reversion) -> mexcVenueStale=true.
      const staleMrEvent = { times: { sent: Math.floor((NOW - 10 * 3600000) / 1000) }, venues: { mexc: { contract: true, premium: 1.0, spread: 0.001, funding: 0.0001 } } };
      const sig = buildMrExperimentalSignal({ matureEntry: goodMatureEntry, result: goodResult, mrEvent: staleMrEvent, now: NOW });
      expect(sig.dataQuality).toContain('mexc_venue_data_stale');
      expect(sig.mexc.executablePriceReliable).toBe(false);
      expect(sig.mexc.executablePrice).toBeGreaterThan(sig.practicalEntryZone.high); // наистина извън зоната по число
      expect(sig.notificationSuppressed).toBe(false); // но НЕ вярваме на тая остаряла цена да суспендира
    });
  });

  // РЕАЛНИЯТ RECALL LONG СЛУЧАЙ (12.12, WhatsApp 10:40ч, собственикът -
  // "ENTRY: 0.017520 $ / MEXC изпълнима цена: 0.017540 $ / MAX CHASE:
  // 0.017440 $ - защо 'ENTRY NOW - CONFIRMED', когато и двете цени нарушават
  // MAX CHASE?"). buildMrExperimentalSignal ВЕЧЕ изчисляваше правилно
  // notificationSuppressed=true за тоя точен случай (maxChase обвързва
  // practicalEntryZone.high=0.017440, mexcExecutablePrice=0.017540 е над
  // него) - коренът на бъга беше, че processWatchlistSymbol (WhatsApp) НИКОГА
  // не четеше тоя резултат преди да прати известието (Telegram MR вече
  // проверяваше коректно). Тестовете тук фиксират ТОЧНО тая изчислителна
  // основа с реалните числа от казуса - структурния WhatsApp send-gate фикс
  // самия (добавянето на `!slTpForWhatsapp?.notificationSuppressed`) е
  // покрит отделно в worker-liquidation-live.test.js.
  describe('RECALL LONG - реален казус 12.12 (MAX CHASE нарушение, двете цени над него)', () => {
    // support/vpVal/targetMagnets подбрани извън entryZone, за да не обвързват
    // сами зоната (СЪЩИЯТ модел като goodResult в SOPH казуса по-горе) - R:R
    // остава добро (netRR~2.7, над MR_SIGNAL_MIN_NET_RR=1), за да изолираме
    // ТОЧНО priceOutsideZone като причина, не unfavorable_net_rr.
    const recallMatureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 0.017520, structRef: 0.017440 };
    const recallResult = {
      price: 0.017520, atr1h: 0.0015, support: 0.017100, resistance: 0.017950, vpVal: 0.016900, vpVah: 0.018100,
      targetDirection: 'long', targetPrice: 0.019000,
      liqGravityDirection: 'long', liqGravityClusterPrice: 0.018900, liqGravityClusterUsd: 500000,
      targetMagnets: [{ price: 0.018720 }],
    };

    it('LONG - mexcExecutablePrice=0.017540 > maxChase-обвързаната zone.high=0.017440 -> notificationSuppressed=true, reason=price_outside_practical_zone (ТОЧНИТЕ числа от казуса)', () => {
      const mexcLivePrice = { price: 0.017540, venue: 'mexc_futures', candleAt: NOW };
      const sig = buildMrExperimentalSignal({ matureEntry: recallMatureEntry, result: recallResult, mrEvent: null, now: NOW, mexcLivePrice });
      expect(sig.practicalEntryZone.admissible).toBe(true); // зоната самата по себе си е валидна - maxChase само я свива, не я унищожава
      expect(sig.practicalEntryZone.high).toBeCloseTo(0.017440, 6); // MAX CHASE от казуса - реално обвързва горницата
      expect(sig.costs.netRiskRewardRatio).toBeGreaterThanOrEqual(1); // изолираме priceOutsideZone - R:R НЕ е причината
      expect(sig.mexc.executablePrice).toBe(0.017540);
      expect(sig.mexc.executablePriceReliable).toBe(true);
      expect(0.017540).toBeGreaterThan(sig.practicalEntryZone.high); // потвърждава реалния пропуск - и MEXC, и самият ENTRY (0.017520) са над MAX CHASE
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('price_outside_practical_zone');
    });

    it('SHORT - симетричен огледален казус (мexcExecutablePrice под maxChase-обвързаната zone.low)', () => {
      const matureEntry = { direction: 'short', mode: 'mean_reversion', triggerClose: 0.017520, structRef: 0.017600 };
      const result = {
        price: 0.017520, atr1h: 0.0015, support: 0.016900, resistance: 0.017950, vpVal: 0.016800, vpVah: 0.018100,
        targetDirection: 'short', targetPrice: 0.016200,
        liqGravityDirection: 'short', liqGravityClusterPrice: 0.016250, liqGravityClusterUsd: 500000,
        targetMagnets: [{ price: 0.016300 }],
      };
      const mexcLivePrice = { price: 0.017500, venue: 'mexc_futures', candleAt: NOW };
      const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW, mexcLivePrice });
      expect(sig.practicalEntryZone.admissible).toBe(true);
      expect(sig.practicalEntryZone.low).toBeCloseTo(0.017600, 6);
      expect(sig.costs.netRiskRewardRatio).toBeGreaterThanOrEqual(1);
      expect(0.017500).toBeLessThan(sig.practicalEntryZone.low);
      expect(sig.notificationSuppressed).toBe(true);
      expect(sig.notificationSuppressedReason).toBe('price_outside_practical_zone');
    });
  });

  it('LONG с пълни структурни нива - избира структурен SL/TP (НЕ ATR fallback), R:R положително', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 90 };
    const result = {
      price: 100, atr1h: 2,
      support: 95, resistance: 120,
      vpVal: 93, vpVah: 118,
      targetDirection: 'long', targetPrice: 110,
      liqGravityDirection: 'long', liqGravityClusterPrice: 115, liqGravityClusterUsd: 500000,
      targetMagnets: [{ price: 105 }],
    };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.direction).toBe('long');
    expect(sig.primarySlSource).not.toBe('atr_fallback');
    expect(sig.primaryTpSource).not.toBe('atr_fallback');
    expect(sig.primarySl).toBeLessThan(100);
    expect(sig.primaryTp).toBeGreaterThan(100);
    expect(sig.riskRewardRatio).toBeGreaterThan(0);
    expect(sig.maxChase).toBe(90);
    expect(sig.validityHours).toBe(4); // mean_reversion
    expect(sig.dataQuality).toContain('no_mexc_venue_data');
    // practicalEntryZone (2026-12-04, т.4; maxChase добавен 06.12) - wiring:
    // ползва СЪЩИЯ primaryTp/invalidation/maxChase, който сигналът вече е избрал.
    expect(sig.practicalEntryZone).toEqual(calcPracticalEntryZone({ direction: 'long', entryZone: sig.entryZone, primarySl: sig.primarySl, primaryTp: sig.primaryTp, invalidation: sig.invalidation, maxChase: sig.maxChase }));
  });

  it('SHORT без никакви структурни нива - пада на ATR fallback за SL/TP, флагира dataQuality', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 50, structRef: null };
    const result = { price: 50, atr1h: 1, support: null, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.primarySlSource).toBe('atr_fallback');
    expect(sig.primaryTpSource).toBe('atr_fallback');
    expect(sig.dataQuality).toEqual(expect.arrayContaining(['sl_atr_fallback_only', 'tp_atr_fallback_only', 'no_struct_ref_max_chase', 'no_mexc_venue_data']));
    expect(sig.validityHours).toBe(2); // trend_continuation
  });

  it('GRVT-стил референтен случай: SHORT след вече реализиран голям спад (resistance далеч над entry) -> extension.tier="extended", funding против позицията -> reversalRisk флаг', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 0.0998, structRef: 0.1055 };
    const result = {
      price: 0.0998, atr1h: 0.003, // alreadyMovedAtr = (0.153-0.0998)/0.003 ≈ 17.7x -> far над MR_NO_CHASE_ATR_MULT(2)
      support: 0.098, resistance: 0.153,
      vpVal: null, vpVah: null, targetDirection: null, targetPrice: null,
      liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [],
    };
    const mrEvent = { venues: { mexc: { contract: true, premium: 0.9, spread: 0.003, funding: -0.05 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.extension.tier).toBe('extended');
    expect(sig.extension.alreadyMovedAtr).toBeGreaterThan(MR_NO_CHASE_ATR_MULT);
    expect(sig.reversalRisk.fundingAgainstPosition).toBe(true); // short + funding<0
    expect(sig.mexc.executablePrice).toBeCloseTo(0.0998 * 1.009, 6);
    expect(sig.mexc.premiumPct).toBe(0.9);
    expect(sig.costs.spreadPct).toBeCloseTo(0.3, 6); // 0.003 fraction -> 0.3%
  });

  it('AKE находка (30.11) - mexc.premium взет 3.8ч преди реалния ENTRY -> mexc_venue_data_stale (validityHours за trend_continuation=2ч)', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 0.000882, structRef: 0.000881 };
    const result = { price: 0.000885, atr1h: 0.00001, support: 0.000786, resistance: null, vpVal: 0.000868, vpVah: null, targetDirection: 'long', targetPrice: 0.00104047, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 3.8 * 3600000) / 1000); // mrEvent.times.sent, секунди
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0, spread: 0.00122, funding: 0.005 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.dataQuality).toContain('mexc_venue_data_stale');
    expect(sig.mexc.dataAgeMs).toBeCloseTo(3.8 * 3600000, -3);
  });

  it('mexc данни взети ПРЕДИ изтичане на validityHours -> НЯМА mexc_venue_data_stale', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 30 * 60000) / 1000); // 30мин преди now, под 2ч validityHours
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0.1, spread: 0.001, funding: 0 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.dataQuality).not.toContain('mexc_venue_data_stale');
    expect(sig.mexc.dataAgeMs).toBeCloseTo(30 * 60000, -2);
  });

  it('без mrEvent.times.sent -> dataAgeMs null, никога не флагира mexc_venue_data_stale (само no_mexc_venue_data при липса на venue)', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 0.0998, structRef: 0.1055 };
    const result = { price: 0.0998, atr1h: 0.003, support: 0.098, resistance: 0.153, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const mrEvent = { venues: { mexc: { contract: true, premium: 0.9, spread: 0.003, funding: -0.05 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.mexc.dataAgeMs).toBe(null);
    expect(sig.dataQuality).not.toContain('mexc_venue_data_stale');
  });

  it("30.11 разширение - mexc.executablePriceReliable=false при остарели данни (НЕ крие числото, само маркира ненадеждно)", () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 3.8 * 3600000) / 1000);
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0.1, spread: 0.001, funding: 0 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.mexc.executablePriceReliable).toBe(false);
    expect(sig.mexc.executablePrice).not.toBe(null); // числото си стои, само флагирано
  });

  it('executablePriceReliable=true когато venue данните са свежи', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 10 * 60000) / 1000);
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0.1, spread: 0.001, funding: 0 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.mexc.executablePriceReliable).toBe(true);
  });

  it('без venue данни изобщо -> executablePriceReliable=false (не може да е "надеждно" без данни)', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.mexc.executablePriceReliable).toBe(false);
  });

  // MEXC LIVE PRICE (2026-12-04, т.4 от директивата - "подобри актуалността на
  // MEXC данните чрез наличните ресурси, без допълнителни разходи") - виж
  // fetchMexcLivePrice по-горе. mexcLivePrice, когато е наличен, ЗАМЕСТВА
  // стария mrEvent snapshot изцяло (dataSource/reliable), без да го чисти.
  it('mexcLivePrice наличен -> executablePrice/premiumPct идват от ЖИВАТА цена, НЕ от mrEvent.premium, dataSource="live_fetch"', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 10 * 60000) / 1000);
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0.1, spread: 0.002, funding: 0.01 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW, mexcLivePrice: { price: 101.5, venue: 'mexc_futures', candleAt: NOW - 120000 } });
    expect(sig.mexc.executablePrice).toBe(101.5);
    expect(sig.mexc.premiumPct).toBeCloseTo(1.5, 6); // (101.5-100)/100*100
    expect(sig.mexc.dataSource).toBe('live_fetch');
    expect(sig.mexc.spreadPct).toBeCloseTo(0.2, 6); // spread/funding пазени от mrEvent
    expect(sig.mexc.executablePriceReliable).toBe(true);
    expect(sig.mexc.referenceVenue).toBe('mexc_futures');
    expect(sig.mexc.referenceCandleAt).toBe(NOW - 120000);
    expect(sig.mexc.contractExecutableConfirmed).toBe(true); // futures = верния инструмент
    expect(sig.mexc.spreadFundingSource).toBe('mr_snapshot'); // spread/funding НЕ идват от живия fetch
  });
  it('КОРЕКЦИЯ (12.12 т.8 follow-up): жива futures котировка с bid/ask/fundingRate -> spread/funding от ЖИВИЯ fetch (spreadFundingSource="live_fetch", age=0), НЕ от mrEvent snapshot', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 10 * 60000) / 1000);
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0.1, spread: 0.002, funding: 0.01 } } };
    const sig = buildMrExperimentalSignal({
      matureEntry, result, mrEvent, now: NOW,
      mexcLivePrice: { price: 101.5, venue: 'mexc_futures', candleAt: NOW - 1000, bid: 101.4, ask: 101.6, fundingPct: 0.0056, amount24: 500000 },
    });
    expect(sig.mexc.spreadFundingSource).toBe('live_fetch');
    expect(sig.mexc.dataAgeMs).toBe(0); // жив - не старата snapshot-базирана възраст
    expect(sig.costs.fundingPct).toBeCloseTo(0.0056, 6); // от живата котировка, НЕ 0.01 от mrEvent
    expect(sig.mexc.spreadPct).toBeCloseTo((101.6 - 101.4) / 101.5 * 100, 6); // от bid/ask, НЕ 0.2 от mrEvent
  });
  it('жива futures котировка БЕЗ bid/ask/funding (ticker ги е върнал null) -> пада към mrEvent snapshot, непроменено', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 10 * 60000) / 1000);
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0.1, spread: 0.002, funding: 0.01 } } };
    const sig = buildMrExperimentalSignal({
      matureEntry, result, mrEvent, now: NOW,
      mexcLivePrice: { price: 101.5, venue: 'mexc_futures', candleAt: NOW - 1000, bid: null, ask: null, fundingPct: null, amount24: null },
    });
    expect(sig.mexc.spreadFundingSource).toBe('mr_snapshot');
    expect(sig.costs.fundingPct).toBeCloseTo(0.01, 6);
  });
  it('жива SPOT котировка (с bid/ask) -> spread/funding НЕ се ползват от нея (друг инструмент) - пада към snapshot', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sentAtSec = Math.floor((NOW - 10 * 60000) / 1000);
    const mrEvent = { times: { sent: sentAtSec }, venues: { mexc: { contract: true, premium: 0.1, spread: 0.002, funding: 0.01 } } };
    const sig = buildMrExperimentalSignal({
      matureEntry, result, mrEvent, now: NOW,
      mexcLivePrice: { price: 100.3, venue: 'mexc_spot', candleAt: NOW - 1000, bid: 100.2, ask: 100.4, fundingPct: null, amount24: null },
    });
    expect(sig.mexc.spreadFundingSource).toBe('mr_snapshot');
    expect(sig.costs.fundingPct).toBeCloseTo(0.01, 6);
  });
  it('mexcLivePrice от SPOT -> reliable=true (свежо число), НО contractExecutableConfirmed=false (друг инструмент, НЕ фючърсния контракт)', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 95 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: 90, vpVah: null, targetDirection: 'long', targetPrice: 110, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW, mexcLivePrice: { price: 100.3, venue: 'mexc_spot', candleAt: NOW - 60000 } });
    expect(sig.mexc.referenceVenue).toBe('mexc_spot');
    expect(sig.mexc.executablePriceReliable).toBe(true); // числото е свежо
    expect(sig.mexc.contractExecutableConfirmed).toBe(false); // но НЕ е фючърсния инструмент
  });
  it('mexcLivePrice наличен ВЪПРЕКИ остарял/липсващ mrEvent -> executablePriceReliable=true (живата цена не зависи от snapshot свежестта)', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 0.0998, structRef: 0.1055 };
    const result = { price: 0.0998, atr1h: 0.003, support: 0.098, resistance: 0.153, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW, mexcLivePrice: { price: 0.0995, venue: 'mexc_futures', candleAt: NOW - 60000 } });
    expect(sig.mexc.executablePriceReliable).toBe(true);
    expect(sig.mexc.dataSource).toBe('live_fetch');
    expect(sig.dataQuality).not.toContain('no_mexc_venue_data'); // имаме venue данни - просто от друг източник
    expect(sig.mexc.spreadFundingSource).toBe('unavailable'); // без mrEvent -> нямаме spread/funding изобщо
  });
  it('без venue/snapshot -> referenceVenue=null, spreadFundingSource="unavailable"', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 90 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.mexc.referenceVenue).toBeNull();
    expect(sig.mexc.contractExecutableConfirmed).toBe(false);
    expect(sig.mexc.spreadFundingSource).toBe('unavailable');
  });
  it('mr_snapshot path -> referenceVenue="mr_snapshot_estimate", contractExecutableConfirmed=false (реконструкция, не пряка котировка)', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 0.0998, structRef: 0.1055 };
    const result = { price: 0.0998, atr1h: 0.003, support: 0.098, resistance: 0.153, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const mrEvent = { venues: { mexc: { contract: true, premium: 0.9, spread: 0.003, funding: -0.05 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.mexc.referenceVenue).toBe('mr_snapshot_estimate');
    expect(sig.mexc.contractExecutableConfirmed).toBe(false);
    expect(sig.mexc.spreadFundingSource).toBe('mr_snapshot');
  });
  it('без mexcLivePrice (null/default) -> непроменено поведение, dataSource="mr_snapshot" при наличен venue', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 0.0998, structRef: 0.1055 };
    const result = { price: 0.0998, atr1h: 0.003, support: 0.098, resistance: 0.153, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const mrEvent = { venues: { mexc: { contract: true, premium: 0.9, spread: 0.003, funding: -0.05 } } };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now: NOW });
    expect(sig.mexc.dataSource).toBe('mr_snapshot');
    expect(sig.mexc.executablePrice).toBeCloseTo(0.0998 * 1.009, 6); // byte-identical спрямо преди т.4 фикса
  });
  it('без mexcLivePrice и без venue -> dataSource="none"', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 90 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.mexc.dataSource).toBe('none');
  });

  // WIRING в processMrPoolMember (2026-12-04, т.4) - structural, виж функционалните
  // тестове на fetchMexcLivePrice самостоятелно в worker-mexc-fallback.test.js.
  it('processMrPoolMember извиква fetchMexcLivePrice(member.symbol) ПРЕДИ buildMrExperimentalSignal, подава резултата като mexcLivePrice (ENTRY branch)', () => {
    const idx = workerSrc.indexOf("const liqRelayLiveState = await loadLiqRelayLiveState(env);\n    // MEXC LIVE PRICE");
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 700);
    expect(block).toContain('const mexcLivePrice = await fetchMexcLivePrice(member.symbol);');
    expect(block).toContain('const experimental = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now, liqRelayLiveState, mexcLivePrice, directionConfirmation: episode?.directionConfirmationShadow ?? null });');
  });
  it('BACKFILL branch (историчеки episode-и ОТПРЕДИ Ф3) НЕ вика fetchMexcLivePrice - "жива" цена ЗА МИНАЛ момент би било подвеждащо, не просто остаряло', () => {
    const idx = workerSrc.indexOf('episode.experimental = buildMrExperimentalSignal({ matureEntry: backfillEntry, result, mrEvent, now, liqRelayLiveState });');
    expect(idx).toBeGreaterThan(-1); // без mexcLivePrice подадено - defaults to null, старото поведение
  });

  it('свеж вход (малко изминато разстояние спрямо ATR) -> extension.tier="fresh"', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: null };
    const result = { price: 100, atr1h: 5, support: 98, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.extension.tier).toBe('fresh'); // (100-98)/5 = 0.4x << MR_NO_CHASE_ATR_MULT
  });

  it('няма mrEvent/venues.mexc -> mexc полета null, dataQuality съдържа no_mexc_venue_data', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 100, structRef: 90 };
    const result = { price: 100, atr1h: 2, support: 95, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.mexc.executablePrice).toBeNull();
    expect(sig.dataQuality).toContain('no_mexc_venue_data');
  });

  it('processMrPoolMember извиква buildMrExperimentalSignal и пази резултата в episode.experimental (структурна проверка)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 33552); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin
    expect(block).toContain('buildMrExperimentalSignal(');
    expect(block).toContain('episode.experimental = experimental;');
  });

  it('AKE находка (30.11) - episode.ss.entry.price е СЪЩАТА цена като experimental.entryPriceBinance (matureEntry.triggerClose), не отделен result.price (структурна проверка)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 32052); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) - margin
    expect(block).toContain('episode.ss.entry = { at: now, price: matureEntry.triggerClose ?? result.price,');
  });
});

describe('MAX CHASE / INVALIDATION / STOP LOSS разделяне (2026-12-06, собственикът одобри - STRK SHORT/1000BONK LONG/BILL SHORT казусите) - три различни понятия, вече НЕ една и съща стойност', () => {
  const NOW = 1801000000000;

  it('SHORT - invalidation = extremeRef (resistance, НАД входа), НЕ maxChase (structRef, ПОД входа) - вече две различни числа', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 100, structRef: 85 }; // maxChase ПОД входа (стар "target" reference)
    const result = { price: 100, atr1h: 2, support: 90, resistance: 112, vpVal: null, vpVah: 115, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.maxChase).toBe(85); // непроменено - structRef
    expect(sig.invalidation).toBe(112); // extremeRef (resistance), НЕ 85
    expect(sig.invalidation).not.toBe(sig.maxChase);
    expect(sig.invalidationSource).toBe('extreme_ref');
    expect(sig.invalidation).toBeGreaterThan(sig.entryPriceBinance); // над входа, коректна страна за SHORT
  });

  it('LONG - invalidation = extremeRef (support, ПОД входа), симетрично на SHORT', () => {
    const matureEntry = { direction: 'long', mode: 'trend_continuation', triggerClose: 100, structRef: 118 }; // maxChase НАД входа
    const result = { price: 100, atr1h: 2, support: 88, resistance: 105, vpVal: 85, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.maxChase).toBe(118);
    expect(sig.invalidation).toBe(88); // extremeRef (support)
    expect(sig.invalidationSource).toBe('extreme_ref');
    expect(sig.invalidation).toBeLessThan(sig.entryPriceBinance); // под входа, коректна страна за LONG
  });

  it('СТРАНА-ПРОВЕРКА - extremeRef от ГРЕШНАТА страна (resistance случайно ПОД входа за SHORT) -> discard, dataQuality флаг, fallback към primarySl с обозначен източник', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 100, structRef: 85 };
    // resistance(90) < entry(100) - нетипичен edge case (вече "пробит" resistance) - НЕ валидна strana за SHORT invalidation.
    const result = { price: 100, atr1h: 2, support: 70, resistance: 90, vpVal: null, vpVah: 95, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.dataQuality).toContain('invalidation_extreme_ref_wrong_side_discarded');
    expect(sig.invalidationSource).toBe('primary_sl_fallback');
    expect(sig.invalidation).toBe(sig.primarySl); // fallback, явно обозначен
    expect(sig.invalidation).not.toBe(90); // discard-натият resistance НЕ се използва
  });

  it('extremeRef липсва (result.resistance=null за SHORT) -> fallback към primarySl, dataQuality "no_recent_extreme_extension_unknown", НЕ "wrong_side"', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 100, structRef: 85 };
    const result = { price: 100, atr1h: 2, support: 90, resistance: null, vpVal: null, vpVah: 110, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.invalidationSource).toBe('primary_sl_fallback');
    expect(sig.invalidation).toBe(sig.primarySl);
    expect(sig.dataQuality).toContain('no_recent_extreme_extension_unknown');
    expect(sig.dataQuality).not.toContain('invalidation_extreme_ref_wrong_side_discarded');
  });

  it('и extremeRef, и primarySl липсват -> invalidation=null, dataQuality "no_invalidation_level"', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 100, structRef: 85 };
    const result = { price: 100, atr1h: 0, support: null, resistance: null, vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [] };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.primarySl).toBeNull(); // без structural candidates и без ATR (atr=0) -> наистина null
    expect(sig.invalidation).toBeNull();
    expect(sig.invalidationSource).toBeNull();
    expect(sig.dataQuality).toContain('no_invalidation_level');
  });

  it('STRK SHORT (реалните числа от собственика) - новото invalidation е НАД входа (resistance), НЕ ПОД него (старият maxChase=0.034170)', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 0.034520, structRef: 0.034170 }; // maxChase - старата, грешно ползвана стойност
    const result = {
      price: 0.034520, atr1h: 0.0003,
      support: 0.034000, resistance: 0.035200, // resistance НАД входа - истинската invalidation референция
      vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [],
    };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.maxChase).toBe(0.034170); // "MAX CHASE" остава видимо, непроменено
    expect(sig.invalidation).toBe(0.035200); // вече НЕ 0.034170
    expect(sig.invalidation).toBeGreaterThan(0.034520); // над реалния вход - разрешава "входът вече отвъд обезсилването" объркването
    expect(sig.invalidationSource).toBe('extreme_ref');
  });

  it('1000BONK LONG (реалните числа от собственика) - новото invalidation е ПОД входа (support), НЕ НАД него (старият maxChase=0.001988)', () => {
    const matureEntry = { direction: 'long', mode: 'mean_reversion', triggerClose: 0.001979, structRef: 0.001988 }; // maxChase - старата, грешно ползвана стойност
    const result = {
      price: 0.001979, atr1h: 0.00001,
      support: 0.001950, resistance: 0.002020, // support ПОД входа - истинската invalidation референция
      vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [],
    };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.maxChase).toBe(0.001988);
    expect(sig.invalidation).toBe(0.001950); // вече НЕ 0.001988
    expect(sig.invalidation).toBeLessThan(0.001979); // под реалния вход
    expect(sig.invalidationSource).toBe('extreme_ref');
  });

  it('BILL SHORT-стил (приблизителни числа от PR #230, същия порядък/посока) - практическата зона вече клампва срещу ГЕНУИННО структурния resistance, не срещу случайно съвпадаща стойност', () => {
    const matureEntry = { direction: 'short', mode: 'trend_continuation', triggerClose: 0.004380, structRef: 0.004290 };
    const result = {
      price: 0.004380, atr1h: 0.00005,
      support: 0.004250, resistance: 0.004450,
      vpVal: null, vpVah: null, targetDirection: null, targetPrice: null, liqGravityDirection: null, liqGravityClusterPrice: null, targetMagnets: [],
    };
    const sig = buildMrExperimentalSignal({ matureEntry, result, mrEvent: null, now: NOW });
    expect(sig.invalidation).toBe(0.004450); // resistance, над входа
    expect(sig.invalidationSource).toBe('extreme_ref');
    // practicalEntryZone (т.4) автоматично реюзва коригираното invalidation - никаква отделна промяна там.
    expect(sig.practicalEntryZone).toEqual(calcPracticalEntryZone({ direction: 'short', entryZone: sig.entryZone, primarySl: sig.primarySl, primaryTp: sig.primaryTp, invalidation: sig.invalidation }));
  });

  // (2026-12-06) - калибрирано след т.2 от независимата проверка на PR
  // #263: invalidation вече легитимно влиза в calcDynamicMrRiskReward (през
  // classifyMrDynamicRiskStatus, за самия СТАТУС), но ИСТИНСКИЯТ инвариант
  // от разделянето - riskPct/rewardPct НИКОГА да не се смятат спрямо
  // invalidation, само спрямо primarySl/primaryTp - си остава непроменен.
  it('calcDynamicMrRiskReward продължава да смята riskPct/rewardPct спрямо primarySl/primaryTp, НЕ invalidation (invalidation само за статус)', () => {
    const idx = workerSrc.indexOf('function calcDynamicMrRiskReward(');
    const block = workerSrc.slice(idx, idx + 1500);
    expect(block).toContain('const { direction, primarySl, primaryTp } = exp;');
    const riskPctIdx = block.indexOf('const riskPct =');
    const rewardPctIdx = block.indexOf('const rewardPct =');
    expect(riskPctIdx).toBeGreaterThan(-1);
    expect(rewardPctIdx).toBeGreaterThan(-1);
    const riskPctLine = block.slice(riskPctIdx, block.indexOf('\n', riskPctIdx));
    const rewardPctLine = block.slice(rewardPctIdx, block.indexOf('\n', rewardPctIdx));
    expect(riskPctLine).not.toContain('invalidation');
    expect(rewardPctLine).not.toContain('invalidation');
  });

  it('съобщението показва явен fallback етикет, когато invalidationSource="primary_sl_fallback"', () => {
    const idx = workerSrc.indexOf("experimental.invalidation != null");
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 400);
    expect(block).toContain("invalidationSource === 'primary_sl_fallback'");
    expect(block).toContain('fallback към SL');
  });
});

describe('(E) buildMrEpisodeSummary - агрегирана статистика за /mr-episodes', () => {
  it('брои already_in по категория + средни метрики + missed opportunity count', () => {
    const records = [
      { status: 'mature', already_in: null, metrics: { queueWaitMs: 100, analysisLagMs: 10, pctMoveWhileQueued: 3 } },
      { status: 'setup', already_in: null, metrics: { queueWaitMs: 300, analysisLagMs: 20, pctMoveWhileQueued: 0.5 } },
      { status: 'skipped_already_active', already_in: 'core', metrics: null },
      { status: 'skipped_already_active', already_in: 'discovery', metrics: null },
    ];
    const summary = buildMrEpisodeSummary(records);
    expect(summary.total).toBe(4);
    expect(summary.byStatus).toEqual({ mature: 1, setup: 1, skipped_already_active: 2 });
    expect(summary.alreadyIn).toEqual({ core: 1, discovery: 1 });
    expect(summary.queueWaitMsAvg).toBe(200);
    expect(summary.missedOpportunityCount).toBe(1); // само 3% >= MR_MISSED_OPPORTUNITY_PCT_THRESHOLD(2)
    expect(summary.missedOpportunityThresholdPct).toBe(MR_MISSED_OPPORTUNITY_PCT_THRESHOLD);
  });
  it('празен списък -> нулеви/null стойности, не хвърля грешка', () => {
    const summary = buildMrEpisodeSummary([]);
    expect(summary.total).toBe(0);
    expect(summary.queueWaitMsAvg).toBe(null);
  });
  it('вето (ss.vetoCount) - брои епизоди с поне 1 вето + общ сбор (Ф4 нужда "SETUP, ARMED, ENTRY, VETO")', () => {
    const records = [
      { status: 'armed', already_in: null, metrics: null, ss: { vetoCount: 2 } },
      { status: 'setup', already_in: null, metrics: null, ss: { vetoCount: 1 } },
      { status: 'mature', already_in: null, metrics: null, ss: { vetoCount: 0 } },
      { status: 'queued', already_in: null, metrics: null, ss: {} },
    ];
    const summary = buildMrEpisodeSummary(records);
    expect(summary.veto).toEqual({ episodeCount: 2, totalCount: 3 });
  });
});

describe('(E) GET /mr-episodes връща summary полето', () => {
  it('отговорът включва summary обект', async () => {
    const kv = makeKv({ 'mrepisode:a': JSON.stringify({ id: 'a', symbol: 'THEUSDT', status: 'mature', already_in: null, ss: { received: 1000 } }) });
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.summary).toBeDefined();
    expect(body.summary.total).toBe(1);
  });
});

// ---- (H) ДИНАМИЧНО LIQ ПОКРИТИЕ извън фиксираните 35 символа (30.11) -------
describe('isSignificantMrCandidateForLiqWatch', () => {
  it('priority 1 (coincidence) / 2 (significant) -> true', () => {
    expect(isSignificantMrCandidateForLiqWatch({ priority: 1 })).toBe(true);
    expect(isSignificantMrCandidateForLiqWatch({ priority: 2 })).toBe(true);
  });
  it('priority 3 (anomaly) / 4 (precursor) -> false', () => {
    expect(isSignificantMrCandidateForLiqWatch({ priority: 3 })).toBe(false);
    expect(isSignificantMrCandidateForLiqWatch({ priority: 4 })).toBe(false);
  });
  it('липсващ priority / null candidate -> false, не хвърля', () => {
    expect(isSignificantMrCandidateForLiqWatch({})).toBe(false);
    expect(isSignificantMrCandidateForLiqWatch(null)).toBe(false);
  });
});

describe('registerLiqWatchSymbol', () => {
  it('извиква relay /watch-symbol с правилния URL (символ + token), никога не хвърля при успех', async () => {
    const calls = [];
    globalThis.fetch = async (url) => { calls.push(String(url)); return new Response(JSON.stringify({ symbol: 'NEWCOINUSDT', added: true }), { status: 200 }); };
    await registerLiqWatchSymbol({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, 'NEWCOINUSDT');
    expect(calls).toHaveLength(1);
    const u = new URL(calls[0]);
    expect(u.pathname).toBe('/watch-symbol');
    expect(u.searchParams.get('symbol')).toBe('NEWCOINUSDT');
    expect(u.searchParams.get('token')).toBe('secret');
  });
  it('без RELAY_URL/RELAY_TOKEN -> no-op, не хвърля', async () => {
    const calls = [];
    globalThis.fetch = async (url) => { calls.push(String(url)); return new Response('{}', { status: 200 }); };
    await registerLiqWatchSymbol({}, 'X');
    expect(calls).toHaveLength(0);
  });
  it('мрежова грешка/timeout -> поглъща, никога не хвърля навън (best-effort)', async () => {
    globalThis.fetch = async () => { throw new Error('network down'); };
    await expect(registerLiqWatchSymbol({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' }, 'X')).resolves.toBeUndefined();
  });
});

describe('admitMrCandidatesAndAnalyze - регистрира LIQ покритие за значимите кандидати (30.11)', () => {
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
  it('priority 1/2 кандидат -> /watch-symbol извикан; priority 4 кандидат -> НЕ извикан', async () => {
    Date.now = () => FIXED_NOW;
    const watchCalls = [];
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/watch-symbol')) { watchCalls.push(s); return new Response('{}', { status: 200 }); }
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const kv = makeKv({});
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const candidates = [
      { id: 'sig-1', symbol: 'SIGUSDT', priority: 1, kind: 'anomaly', enteredAt: FIXED_NOW, active: false, lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW },
      { id: 'low-1', symbol: 'LOWUSDT', priority: 4, kind: 'early', enteredAt: FIXED_NOW, active: false, lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW },
    ];
    await admitMrCandidatesAndAnalyze(env, candidates, FIXED_NOW);
    expect(watchCalls).toHaveLength(1);
    expect(watchCalls[0]).toContain('symbol=SIGUSDT');
  });

  it('wires wakeWeakStreakRewatchEntries - прясно приет candidate за символ с dormant weak_streak rewatch запис го събужда', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const rewatchEntry = {
      id: 'orig-1_rewatch', originalEpisodeId: 'orig-1', symbol: 'WAKEUSDT', priority: 2, kind: 'anomaly',
      enteredAt: FIXED_NOW - 7200000, firstActiveAt: FIXED_NOW - 7200000, active: true,
      lastScore: null, lastPrice: null, lastCheckedAt: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      nextCheckAt: FIXED_NOW - 7200000, expiresAt: FIXED_NOW + 80000000,
      origin: 'weak_streak', dormant: true, retryCount: 0, lastRetryAt: null,
      baseline: { price: 100, atr1h: 1, exitedAt: FIXED_NOW - 7200000 },
    };
    const kv = makeKv({
      mrrewatch: JSON.stringify([rewatchEntry]),
      'mrepisode:orig-1_rewatch': JSON.stringify({
        id: 'orig-1_rewatch', symbol: 'WAKEUSDT', coin: null, base: null, kind: 'anomaly', level: 'anomaly', priority: 2, signs: [],
        mr: { first_sign: null, detected: 1, sent: 2, price: 100, score: 3 },
        ss: { received: FIXED_NOW - 7200000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
        already_in: null, status: 'queued', exitReason: null, exitedAt: null, rewatchOf: 'orig-1',
      }),
    });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const candidates = [
      { id: 'wake-1', symbol: 'WAKEUSDT', priority: 2, kind: 'anomaly', enteredAt: FIXED_NOW, active: false, lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: FIXED_NOW },
    ];
    await admitMrCandidatesAndAnalyze(env, candidates, FIXED_NOW);
    const list = JSON.parse(kv.m.get('mrrewatch'));
    expect(list.find(e => e.symbol === 'WAKEUSDT').retryCount).toBe(1); // cooldown-ът (7200000ms от enteredAt) е изтекъл -> реално събуждане
  });

  it('v397 - toAnalyzeNow ИЗОЛАЦИЯ: processMrPoolMember хвърля за ЕДИН кандидат (BADUSDT, мрежова грешка) - ДРУГИЯТ кандидат (OKUSDT) в СЪЩАТА партида все пак получава firstAnalysisPrice/nextCheckAt, резултатът му НЕ се губи', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('symbol=BADUSDT') && s.includes('/klines')) {
        throw new Error('simulated network failure for BADUSDT');
      }
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    const kv = makeKv({});
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    const member = (id, symbol) => ({
      id, symbol, priority: 3, kind: 'anomaly', enteredAt: FIXED_NOW, active: false,
      lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      lastCheckedAt: null, nextCheckAt: FIXED_NOW,
    });
    // BADUSDT е ПЪРВИ в партидата нарочно - преди фикса хвърлянето му щеше да
    // спре целия toAnalyzeNow цикъл И да осуети втория saveMrPoolSafely, губейки
    // и OKUSDT (който идва СЛЕД него в масива).
    const candidates = [member('bad-1', 'BADUSDT'), member('ok-1', 'OKUSDT')];
    await admitMrCandidatesAndAnalyze(env, candidates, FIXED_NOW);
    const pool = JSON.parse(kv.m.get('mrpool'));
    const bad = pool.find(m => m.id === 'bad-1');
    const ok = pool.find(m => m.id === 'ok-1');
    expect(bad.active).toBe(true); // admission-ът (първият save) е успял за двата
    expect(ok.active).toBe(true);
    expect(bad.firstAnalysisPrice).toBeNull(); // провалът не е скрит - пада на обичайния 5-мин dueActive цикъл
    expect(ok.firstAnalysisPrice).not.toBeNull(); // КЛЮЧОВА ПРОВЕРКА - резултатът на ok-1 НЕ е изгубен заради провала на bad-1
    expect(ok.nextCheckAt).not.toBe(FIXED_NOW);
  });
});

// MR POOL ADMISSION RACE FIX (06.12) - PROM/1000SATSUSDT/MERLUSDT реалният
// случай: 119 от последните 200 mrepisode записа - status='queued',
// ss.first_analysis=null, И отсъстват от живия mrpool СЪВСЕМ (не просто
// чакащи в опашката - queuedCount на живо беше 0). Виж коментара над
// writeMrPoolPending/drainMrPoolPending/saveMrPoolSafely в worker.js за
// пълния технически контекст на "lost update" race-а.
describe('MR POOL ADMISSION RACE FIX - write-ahead log (mrpoolpending:) + merge-safe save', () => {
  const FIXED_NOW = 1800000000000;
  function candidate(id, symbol, overrides = {}) {
    return {
      id, symbol, priority: 3, kind: 'anomaly', enteredAt: FIXED_NOW, active: false,
      lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      lastCheckedAt: null, nextCheckAt: FIXED_NOW, ...overrides,
    };
  }

  it('writeMrPoolPending/drainMrPoolPending - round trip: записаните кандидати се връщат като "recovered", ако липсват от currentPoolIds', async () => {
    const kv = makeKv();
    await writeMrPoolPending({ ALERT_STATE: kv }, [candidate('p1', 'PROMUSDT'), candidate('p2', 'MERLUSDT')]);
    expect(kv.m.has(mrPoolPendingKey('p1'))).toBe(true);
    expect(kv.m.has(mrPoolPendingKey('p2'))).toBe(true);
    const { recovered, staleKeys } = await drainMrPoolPending({ ALERT_STATE: kv }, new Set());
    expect(recovered.map(c => c.id).sort()).toEqual(['p1', 'p2']);
    expect(staleKeys.sort()).toEqual([mrPoolPendingKey('p1'), mrPoolPendingKey('p2')].sort());
  });

  it('drainMrPoolPending - кандидат, вече присъстващ в currentPoolIds ("бързият път" е спечелил), се връща само в staleKeys (чистене), НЕ в recovered (без дубликат)', async () => {
    const kv = makeKv();
    await writeMrPoolPending({ ALERT_STATE: kv }, [candidate('p1', 'PROMUSDT')]);
    const { recovered, staleKeys } = await drainMrPoolPending({ ALERT_STATE: kv }, new Set(['p1']));
    expect(recovered).toEqual([]);
    expect(staleKeys).toEqual([mrPoolPendingKey('p1')]);
  });

  it('mergeMissingPoolMembers - добавя членове, присъстващи САМО в freshPool (друг writer ги е добавил междувременно, отсъстват и от baseline, и от working), пренесени непипнати', () => {
    const baseline = [{ id: 'a', v: 1 }];
    const working = [{ id: 'a', v: 1 }];
    const fresh = [{ id: 'a', v: 999 }, { id: 'b', v: 2 }]; // 'a' в working печели (локалната ни версия), 'b' се осиновява
    expect(mergeMissingPoolMembers(fresh, baseline, working)).toEqual([{ id: 'a', v: 1 }, { id: 'b', v: 2 }]);
  });

  it('mergeMissingPoolMembers - член, присъстващ в baseline, но ЛЕГИТИМНО премахнат от working (напр. излязъл от пула тоя цикъл) - НЕ се връща, дори да е още във freshPool (regression за СТАТУС МОНОТОННОСТ казуса)', () => {
    const baseline = [{ id: 'exited-1', v: 1 }];
    const working = []; // нашето изчисление легитимно го е премахнало
    const fresh = [{ id: 'exited-1', v: 1 }]; // в storage-а още е старата версия - нормално, ние още не сме записали
    expect(mergeMissingPoolMembers(fresh, baseline, working)).toEqual([]);
  });

  it('saveMrPoolSafely - осиновява "a" от живия пул, записан от друг паралелен writer между нашия read и save (отсъства от baseline И working)', async () => {
    const kv = makeKv({ mrpool: JSON.stringify([{ id: 'a', symbol: 'AUSDT' }]) });
    const merged = await saveMrPoolSafely({ ALERT_STATE: kv }, [], [{ id: 'b', symbol: 'BUSDT' }]);
    expect(merged.map(m => m.id).sort()).toEqual(['a', 'b']);
    expect(JSON.parse(kv.m.get('mrpool')).map(m => m.id).sort()).toEqual(['a', 'b']);
  });

  it('РЕАЛНИЯТ PROM СЛУЧАЙ, възпроизведен детерминистично: admitMrCandidatesAndAnalyze-ова save-а бива "изтрит" от симулиран паралелен stale writer СЛЕД нея - СЛЕДВАЩИЯТ runMrPoolAnalysis тик възстановява кандидата от pending log-а, а не го губи завинаги', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    // WAL ключът вече се пише СИНХРОННО в /mr-candidate handler-а, ПРЕДИ
    // admitMrCandidatesAndAnalyze да е извикана (виж коментара там, 12.12.2026
    // директива т.2) - тук симулираме точно тая поредност директно (без
    // целия HTTP handler), както прави реалния production код.
    await writeMrPoolPending(env, [candidate('prom-1', 'PROMUSDT')]);
    await admitMrCandidatesAndAnalyze(env, [candidate('prom-1', 'PROMUSDT')], FIXED_NOW);
    // Потвърждение, че "бързият път" наистина е успял първо (contract на теста).
    expect(JSON.parse(kv.m.get('mrpool')).some(m => m.id === 'prom-1')).toBe(true);
    // СИМУЛИРАНЕ НА RACE-а - паралелен writer (напр. застъпващ се runMrPoolAnalysis
    // тик, чийто read е станал ПРЕДИ горния save) приключва СЛЕД нас и презаписва
    // mrpool без да знае за prom-1 - точно "lost update" механизмът от реалния инцидент.
    await kv.put('mrpool', JSON.stringify([]));
    expect(JSON.parse(kv.m.get('mrpool'))).toEqual([]); // контролна проверка - кандидатът е "изгубен" точно като живия PROM случай
    // Pending записът обаче е durable, независим ключ - оцелял е race-а.
    expect(kv.m.has(mrPoolPendingKey('prom-1'))).toBe(true);
    await runMrPoolAnalysis(env, FIXED_NOW + 300000);
    const poolAfter = JSON.parse(kv.m.get('mrpool'));
    expect(poolAfter.some(m => m.id === 'prom-1')).toBe(true); // ВЪЗСТАНОВЕН, не изгубен завинаги
    expect(kv.m.has(mrPoolPendingKey('prom-1'))).toBe(false); // pending ключът е изчистен след успешния drain+save
  });

  it('runMrPoolAnalysis - не прескача drain-а само защото живият пул е празен (guard-ът проверява И recovered.length)', async () => {
    const kv = makeKv();
    await writeMrPoolPending({ ALERT_STATE: kv }, [candidate('orphan-1', 'ORPHANUSDT')]);
    // mrpool key изобщо не съществува (празен пул) - без фикса (!pool.length)
    // сам би спрял тика тук, drain-ът никога не би се случил.
    await runMrPoolAnalysis({ ALERT_STATE: kv }, FIXED_NOW);
    const pool = JSON.parse(kv.m.get('mrpool') || '[]');
    expect(pool.some(m => m.id === 'orphan-1')).toBe(true);
  });
});

describe('planMrPoolOrphanRecovery - еднократно почистване на историческите жертви на admission race-а (без pending запис, създадени преди фикса)', () => {
  const NOW = 1800000000000;
  function episode(id, symbol, overrides = {}) {
    return {
      id, symbol, kind: 'early', priority: 3,
      mr: { first_sign: null, detected: 1, sent: Math.floor((NOW - 1000) / 1000), price: 1.23, score: 2 },
      ss: { received: NOW - 1000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
      already_in: null, status: 'queued', exitReason: null, exitedAt: null,
      ...overrides,
    };
  }
  it('кандидат, осиротял (отсъстващ от livePoolIds), под 48ч стар -> toRecover, с ЗАПАЗЕН оригинален enteredAt (ss.received)', () => {
    const ep = episode('orphan-1', 'PROMUSDT');
    const { toRecover, toExpire } = planMrPoolOrphanRecovery([ep], new Set(), NOW);
    expect(toExpire).toEqual([]);
    expect(toRecover).toHaveLength(1);
    expect(toRecover[0]).toMatchObject({ id: 'orphan-1', symbol: 'PROMUSDT', enteredAt: NOW - 1000, active: false });
  });
  it('кандидат, осиротял, НАД 48ч стар -> toExpire (max_age housekeeping), НЕ влиза в пула', () => {
    const ep = episode('old-1', 'OLDUSDT', { ss: { received: NOW - 49 * 3600000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null } });
    const { toRecover, toExpire } = planMrPoolOrphanRecovery([ep], new Set(), NOW);
    expect(toRecover).toEqual([]);
    expect(toExpire).toEqual([{ id: 'old-1', symbol: 'OLDUSDT', enteredAt: NOW - 49 * 3600000 }]);
  });
  it('кандидат, ВЕЧЕ присъстващ в живия пул (livePoolIds) - НЕ всъщност осиротял, прескача се изцяло', () => {
    const ep = episode('fine-1', 'FINEUSDT');
    const { toRecover, toExpire } = planMrPoolOrphanRecovery([ep], new Set(['fine-1']), NOW);
    expect(toRecover).toEqual([]);
    expect(toExpire).toEqual([]);
  });
  it('status !== "queued" или ss.first_analysis вече попълнен -> не е "осиротял", прескача се', () => {
    const matured = episode('m-1', 'MATUSDT', { status: 'mature' });
    const analyzed = episode('a-1', 'AUSDT', { ss: { received: NOW - 1000, first_analysis: NOW - 500, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null } });
    const { toRecover, toExpire } = planMrPoolOrphanRecovery([matured, analyzed], new Set(), NOW);
    expect(toRecover).toEqual([]);
    expect(toExpire).toEqual([]);
  });
  it('REWATCH ДЕТЕ (rewatchOf != null) - изглежда ИДЕНТИЧНО на осиротял кандидат (status=queued, first_analysis=null, отсъства от mrpool), но НЕ се приема - вече е проследено в mrrewatch (17.12.2026 root cause фикс)', () => {
    const rewatchChild = episode('cf796df79b8df432be83_rewatch', 'TSTUSDT', { rewatchOf: 'cf796df79b8df432be83' });
    const { toRecover, toExpire } = planMrPoolOrphanRecovery([rewatchChild], new Set(), NOW);
    expect(toRecover).toEqual([]);
    expect(toExpire).toEqual([]);
  });
  it('REWATCH ДЕТЕ, НАД 48ч стар - също се прескача изцяло (НЕ влиза в toExpire housekeeping-а, това не е негова грижа - runMrRewatchAnalysis/expiresAt управлява живота му)', () => {
    const rewatchChild = episode('old-rewatch', 'OLDUSDT', {
      rewatchOf: 'orig-1',
      ss: { received: NOW - 49 * 3600000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
    });
    const { toRecover, toExpire } = planMrPoolOrphanRecovery([rewatchChild], new Set(), NOW);
    expect(toRecover).toEqual([]);
    expect(toExpire).toEqual([]);
  });
  it('/mr-pool-orphan-recovery endpoint - dryRun=true (по подразбиране) не пипа mrpool/episode-ите, само докладва плана', async () => {
    Date.now = () => NOW;
    const ep = episode('orphan-2', 'PROMUSDT');
    const kv = makeKv({
      [mrEpisodeDayBucketKey(NOW)]: JSON.stringify(['orphan-2']),
      'mrepisode:orphan-2': JSON.stringify(ep),
    });
    const res = await worker.fetch(new Request(`https://w.mock/mr-pool-orphan-recovery?token=secret&since=${NOW - 86400000}&until=${NOW}`, { method: 'POST' }), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.recoveredCount).toBe(1);
    expect(JSON.parse(kv.m.get('mrepisode:orphan-2')).status).toBe('queued'); // непипнат
    expect(kv.m.has('mrpool')).toBe(false); // нищо не е записано в пула
  });
  it('/mr-pool-orphan-recovery endpoint - dryRun=false реално връща recoverable кандидата в mrpool и маркира просрочените episode-и exited/max_age', async () => {
    Date.now = () => NOW;
    const recoverable = episode('orphan-3', 'PROMUSDT');
    const expired = episode('old-2', 'OLDUSDT', { ss: { received: NOW - 49 * 3600000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null } });
    const kv = makeKv({
      [mrEpisodeDayBucketKey(NOW)]: JSON.stringify(['orphan-3', 'old-2']),
      'mrepisode:orphan-3': JSON.stringify(recoverable),
      'mrepisode:old-2': JSON.stringify(expired),
    });
    const res = await worker.fetch(new Request(`https://w.mock/mr-pool-orphan-recovery?token=secret&dryRun=false&since=${NOW - 86400000}&until=${NOW}`, { method: 'POST' }), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.dryRun).toBe(false);
    expect(body.recoveredCount).toBe(1);
    expect(body.expiredCount).toBe(1);
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.some(m => m.id === 'orphan-3')).toBe(true);
    expect(JSON.parse(kv.m.get('mrepisode:old-2')).status).toBe('exited');
    expect(JSON.parse(kv.m.get('mrepisode:old-2')).exitReason).toBe('max_age');
  });
});

// АВТОМАТИЧЕН PERIODIC SWEEP (12.12.2026, спешен списък т.4 - "Установи
// точната причина за прекъсването MR → SS") - живата проверка показа 303/723
// скорошни MR episode-а осиротели (получени, никога анализирани), и
// /mr-pool-orphan-recovery съществуваше само като РЪЧЕН endpoint. Тук -
// автоматизацията (runMrPoolOrphanRecoverySweep), wire-ната в scheduled().
describe('runMrPoolOrphanRecoverySweep (12.12.2026, т.4 - автоматизация на /mr-pool-orphan-recovery)', () => {
  const NOW = 1800000000000;
  function episode(id, symbol, overrides = {}) {
    return {
      id, symbol, kind: 'early', priority: 3,
      mr: { first_sign: null, detected: 1, sent: Math.floor((NOW - 1000) / 1000), price: 1.23, score: 2 },
      ss: { received: NOW - 1000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
      already_in: null, status: 'queued', exitReason: null, exitedAt: null,
      ...overrides,
    };
  }
  it('KV timestamp gate - НЕ due (под MR_POOL_ORPHAN_SWEEP_INTERVAL_MIN от последния run) -> skipped:"not_due", нищо не се пипа', async () => {
    const kv = makeKv({ mrpoolorphansweep: JSON.stringify({ at: NOW - 5 * 60000 }) });
    const r = await runMrPoolOrphanRecoverySweep(kv ? { ALERT_STATE: kv } : {}, NOW);
    expect(r).toEqual({ skipped: 'not_due' });
    expect(kv.m.has('mrpool')).toBe(false);
  });
  it('due (изтекъл интервал) - реално възстановява recoverable кандидата в mrpool, маркира просрочените exited/max_age', async () => {
    const recoverable = episode('orphan-sweep-1', 'SWEEPUSDT');
    const expired = episode('old-sweep-1', 'OLDSWEEPUSDT', { ss: { received: NOW - 49 * 3600000, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null } });
    const kv = makeKv({
      [mrEpisodeDayBucketKey(NOW)]: JSON.stringify(['orphan-sweep-1', 'old-sweep-1']),
      'mrepisode:orphan-sweep-1': JSON.stringify(recoverable),
      'mrepisode:old-sweep-1': JSON.stringify(expired),
    });
    const r = await runMrPoolOrphanRecoverySweep({ ALERT_STATE: kv }, NOW);
    expect(r.recoveredCount).toBe(1);
    expect(r.expiredCount).toBe(1);
    const pool = JSON.parse(kv.m.get('mrpool'));
    expect(pool.some(m => m.id === 'orphan-sweep-1')).toBe(true);
    expect(JSON.parse(kv.m.get('mrepisode:old-sweep-1')).status).toBe('exited');
    // gate state-ът е обновен - следващо извикване ВЕДНАГА СЛЕД това е "not_due"
    const r2 = await runMrPoolOrphanRecoverySweep({ ALERT_STATE: kv }, NOW + 1000);
    expect(r2).toEqual({ skipped: 'not_due' });
  });
  it('без env.ALERT_STATE -> skipped:"no_kv", никога не хвърля', async () => {
    const r = await runMrPoolOrphanRecoverySweep({}, NOW);
    expect(r).toEqual({ skipped: 'no_kv' });
  });
  it('first run (без предишен gate state) -> счита се due, изпълнява се', async () => {
    const recoverable = episode('orphan-sweep-2', 'SWEEP2USDT');
    const kv = makeKv({
      [mrEpisodeDayBucketKey(NOW)]: JSON.stringify(['orphan-sweep-2']),
      'mrepisode:orphan-sweep-2': JSON.stringify(recoverable),
    });
    const r = await runMrPoolOrphanRecoverySweep({ ALERT_STATE: kv }, NOW);
    expect(r.recoveredCount).toBe(1);
  });
  it('wiring - runMrPoolOrphanRecoverySweep(env) е в scheduled()-овия Promise.all списък', () => {
    expect(workerSrc).toContain('runMrPoolOrphanRecoverySweep(env)');
  });
});

// MR FASTLOOK POOL-SCAN BACKSTOP (19.12.2026) - собственикът провери реални
// нови кандидати след v393 (fastlookpending: WAL) и установи 11 от 11 без
// mrfastlook: ЗАПИС *И* без fastlookpending: запис - доказа чрез
// enteredAt/firstActiveAt сравнение, че НИТО ЕДИН от тях не мина през
// webhook синхронния fast path (единственото място, където v393 пишеше
// fastlookpending:) - всичките влязоха в пула САМО през
// drainMrPoolPending (5-мин WAL recovery) или runMrPoolOrphanRecoverySweep
// (20-мин orphan sweep), нито едното от които v393 покриваше. Поправка -
// премахва се отделния WAL; runMrFastLookBackstopForPool сканира самия
// (вече durable, споделен от И ТРИТЕ пътя) `mrpool` за членове без
// firstAnalysisPrice и без mrfastlook: запис, виж коментара в worker.js.
describe('MR FASTLOOK POOL-SCAN BACKSTOP - runMrFastLookBackstopForPool', () => {
  function poolMember(id, symbol, overrides = {}) {
    return { id, symbol, priority: 3, kind: 'anomaly', lastPrice: 1, active: false, firstAnalysisPrice: null, ...overrides };
  }

  it('член без firstAnalysisPrice и без mrfastlook: запис - runMrFastLook се пуска за него', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const pool = [poolMember('bs-1', 'BSUSDT')];
    expect(await loadMrFastLook(env, 'bs-1')).toBeNull();
    const { scanned, attempted } = await runMrFastLookBackstopForPool(env, pool, 1800000000000);
    expect(scanned).toBe(1);
    expect(attempted).toBe(1);
    // klines fetch-ът реално ще се провали в тест среда - ОК, важното е,
    // че мрfastlook: записът вече СЪЩЕСТВУВА (терминален статус).
    expect(await loadMrFastLook(env, 'bs-1')).toBeTruthy();
  });

  it('член, който ВЕЧЕ има mrfastlook: запис (webhook fast path вече е приключил) - НЕ се преповтаря (без излишен мрежов разход)', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await saveMrFastLook(env, 'bs-2', { status: 'ok', at: 1800000000000, symbol: 'BS2USDT' });
    const pool = [poolMember('bs-2', 'BS2USDT')];
    const { scanned, attempted } = await runMrFastLookBackstopForPool(env, pool, 1800000000000);
    expect(scanned).toBe(1);
    expect(attempted).toBe(0); // вече готово - нулев допълнителен разход
    const record = await loadMrFastLook(env, 'bs-2');
    expect(record.status).toBe('ok'); // непипнат, не презаписан
  });

  it('член с вече попълнен firstAnalysisPrice (анализиран нормално) - изцяло извън обхвата, не се проверява дори bulk-но', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const pool = [poolMember('bs-3', 'BS3USDT', { firstAnalysisPrice: 1.23 })];
    const { scanned, attempted } = await runMrFastLookBackstopForPool(env, pool, 1800000000000);
    expect(scanned).toBe(0);
    expect(attempted).toBe(0);
  });

  it('без env.ALERT_STATE, без pool, или празен pool -> {scanned:0, attempted:0}, никога не хвърля', async () => {
    expect(await runMrFastLookBackstopForPool({}, [poolMember('x', 'XUSDT')])).toEqual({ scanned: 0, attempted: 0 });
    const kv = makeKv();
    expect(await runMrFastLookBackstopForPool({ ALERT_STATE: kv }, [])).toEqual({ scanned: 0, attempted: 0 });
    expect(await runMrFastLookBackstopForPool({ ALERT_STATE: kv }, null)).toEqual({ scanned: 0, attempted: 0 });
  });

  it('РЕАЛНИЯТ "11 от 11" случай, възпроизведен детерминистично: кандидати, влезли в пула САМО през drainMrPoolPending/orphan sweep (НИКОГА през webhook синхронния опит) - backstop сканът все пак ги покрива', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    // Пулът вече съдържа тия членове (admitnati през recovery, НЕ през
    // webhook handler-а - runMrFastLook НИКОГА не е извикван за тях).
    const pool = [poolMember('rec-1', 'RECUSDT'), poolMember('rec-2', 'REC2USDT')];
    expect(await loadMrFastLook(env, 'rec-1')).toBeNull();
    expect(await loadMrFastLook(env, 'rec-2')).toBeNull();
    const { attempted } = await runMrFastLookBackstopForPool(env, pool, 1800000000000);
    expect(attempted).toBe(2);
    expect(await loadMrFastLook(env, 'rec-1')).toBeTruthy();
    expect(await loadMrFastLook(env, 'rec-2')).toBeTruthy();
  });

  it('wiring - runMrPoolAnalysis вика runMrFastLookBackstopForPool СЛЕД успешния saveMrPoolSafely (върху reconciled състоянието, не върху суровия newPool)', () => {
    const idx = workerSrc.indexOf('async function runMrPoolAnalysis(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 10900);
    const saveIdx = block.indexOf('const savedPoolState = await saveMrPoolSafely(env, pool, newPoolProcessed);');
    const backstopIdx = block.indexOf('await runMrFastLookBackstopForPool(env, savedPoolState, now);');
    expect(saveIdx).toBeGreaterThan(-1);
    expect(backstopIdx).toBeGreaterThan(-1);
    expect(backstopIdx).toBeGreaterThan(saveIdx);
  });

  it('честност за закъснението - mrFastLookLatencyFields: detectedAt=enteredAt, delayMs=now-enteredAt, late=true само над MR_FASTLOOK_LATE_THRESHOLD_MS', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const enteredAt = 1800000000000;
    const now = enteredAt + MR_FASTLOOK_LATE_THRESHOLD_MS + 60000; // отвъд прага
    await runMrFastLookBackstopForPool(env, [poolMember('late-1', 'LATEUSDT', { enteredAt })], now);
    const record = await loadMrFastLook(env, 'late-1');
    expect(record.detectedAt).toBe(enteredAt);
    expect(record.delayMs).toBe(MR_FASTLOOK_LATE_THRESHOLD_MS + 60000);
    expect(record.late).toBe(true);
  });

  it('честност за закъснението - в рамките на прага -> late=false', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const enteredAt = 1800000000000;
    const now = enteredAt + 1000; // 1s - нормалния webhook синхронен случай
    await runMrFastLookBackstopForPool(env, [poolMember('fresh-1', 'FRESHUSDT', { enteredAt })], now);
    const record = await loadMrFastLook(env, 'fresh-1');
    expect(record.late).toBe(false);
  });
});

// СПРАВЕДЛИВА РОТАЦИЯ НА FastLook КАНДИДАТИТЕ (Жокер одит т.15, 25.12.2026,
// точен текст на находката и поправката - виж коментара над
// MR_FASTLOOK_AGING_THRESHOLD_MS/sortMrFastLookCandidatesWithFairness в
// worker.js). Запазва 25-кандидатния таван за цикъл (т.1) НЕПРОМЕНЕН -
// тества САМО новия ред на класацията (aging/fairness, т.2/3) и честното
// отчитане на неуспешен опит (т.4). Това е ротация за АНАЛИЗ, не промяна
// на ENTRY условия - тества се директно runMrFastLook/
// sortMrFastLookCandidatesWithFairness, не решение за влизане.
describe('СПРАВЕДЛИВА РОТАЦИЯ (Жокер одит т.15, 25.12.2026) - FastLook aging/fairness', () => {
  function candidate(id, overrides = {}) {
    return { id, symbol: `${id.toUpperCase()}USDT`, priority: 3, lastPrice: 1, ...overrides };
  }

  it('т.6 (25 кандидата) - всички 25 влизат в тоя цикъл, нула пропуснати заради капацитет', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const now = 1800000000000;
    const candidates = Array.from({ length: 25 }, (_, i) => candidate(`c${i}`, { priority: i }));
    const summary = await runMrFastLook(env, candidates, now);
    expect(summary.kept).toBe(25);
    expect(summary.skippedCapacity).toBe(0);
    const records = await loadMrFastLookByIds(env, candidates.map(c => c.id));
    expect(records.size).toBe(25);
  });

  it('т.3 (50 кандидата) - кандидат, невиждан >10 мин, получава приоритет пред обичайната пазарна класация, дори при по-лош priority', () => {
    const t0 = 1800000000000;
    // Група А - "обичайни любимци": по-добър пазарен приоритет (1), НО
    // реално гледани наскоро (последен опит t0+5м - предходен цикъл).
    const groupA = Array.from({ length: 25 }, (_, i) => candidate(`fav${i}`, {
      priority: 1, enteredAt: t0, priorFastLookRecord: { lastAttemptAt: t0 + 5 * 60000, lastSuccessAt: t0 + 5 * 60000 },
    }));
    // Група Б - по-лош пазарен приоритет (5), НИКОГА реално гледани откакто
    // влязоха в опашката (t0) - "гладуващи" под старата чист priority-sort логика.
    const groupB = Array.from({ length: 25 }, (_, i) => candidate(`starved${i}`, {
      priority: 5, enteredAt: t0, priorFastLookRecord: null,
    }));
    const now = t0 + 11 * 60000; // 11 мин след t0 - над MR_FASTLOOK_AGING_THRESHOLD_MS (10 мин)
    expect(mrFastLookIsOverdue(groupA[0], now)).toBe(false); // само 6 мин от последния РЕАЛЕН опит
    expect(mrFastLookIsOverdue(groupB[0], now)).toBe(true); // 11 мин без НИКАКЪВ опит
    const sorted = sortMrFastLookCandidatesWithFairness([...groupA, ...groupB], now);
    const top25Ids = sorted.slice(0, MR_FASTLOOK_MAX_BATCH).map(c => c.id);
    expect(top25Ids).toEqual(groupB.map(c => c.id)); // гладуващите минават ПЪРВИ, въпреки по-лошия priority
  });

  it('т.6 (100 кандидата) - СЪЩАТА ротационна логика в по-голям мащаб, вкл. tie-break по "най-дълго чакащ" МЕЖДУ самите гладуващи', () => {
    const t0 = 1800000000000;
    // 75 кандидата, никога гледани - НО влезли в опашката на РАЗЛИЧНИ часове,
    // за да провери реда "най-дълго чакащия минава първи" и СРЕД самите overdue.
    const starved = Array.from({ length: 75 }, (_, i) => candidate(`s${i}`, {
      priority: 2, enteredAt: t0 - i * 60000, priorFastLookRecord: null, // s0 влязъл последен, s74 - първи (най-отдавна)
    }));
    // 25 чисто нови пристигания - отличен пазарен приоритет, НО твърде скоро за aging.
    const fresh = Array.from({ length: 25 }, (_, i) => candidate(`new${i}`, {
      priority: 1, enteredAt: t0 + 10 * 60000 + i, priorFastLookRecord: null,
    }));
    const now = t0 + 10 * 60000 + 1000; // >10 мин откакто s* влязоха, но fresh* едва влезли
    const sorted = sortMrFastLookCandidatesWithFairness([...fresh, ...starved], now);
    const top25 = sorted.slice(0, MR_FASTLOOK_MAX_BATCH);
    // Печелят 25-те НАЙ-ОТДАВНА чакащи измежду overdue (s74..s50 - най-голям since), не fresh*, не s0..s49.
    const expectedIds = starved.slice(50, 75).map(c => c.id).reverse(); // s74,s73,...,s50 (най-голям since пръв)
    expect(top25.map(c => c.id)).toEqual(expectedIds);
  });

  it('"непрекъснато нови кандидати" - дългочакащ кандидат НЕ гладува безкрайно дори при постоянен поток от по-приоритетни новодошли', () => {
    const t0 = 1800000000000;
    const longWaiter = candidate('old-1', { priority: 9, enteredAt: t0, priorFastLookRecord: null }); // влязъл първи, най-нисък пазарен приоритет
    // 30 нови (по-добър приоритет), "пристигащи" на всеки цикъл СЛЕД t0 - achieve "постоянен поток".
    const freshArrivals = Array.from({ length: 30 }, (_, i) => candidate(`fresh${i}`, {
      priority: 1, enteredAt: t0 + (i + 1) * 60000, priorFastLookRecord: null,
    }));
    const now = t0 + 11 * 60000; // >10 мин откакто old-1 чака
    const sorted = sortMrFastLookCandidatesWithFairness([longWaiter, ...freshArrivals], now);
    const top25Ids = sorted.slice(0, MR_FASTLOOK_MAX_BATCH).map(c => c.id);
    expect(top25Ids).toContain('old-1'); // печели slot въпреки 30 по-приоритетни конкуренти
  });

  it('т.4 (неуспешен анализ) - timeout/error ВСЕ ПАК обновява lastAttemptAt (осигурява ред за повторение), но НЕ lastSuccessAt (не се брои за успешен)', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const now = 1800000000000;
    await runMrFastLook(env, [candidate('fail-1')], now);
    const record = await loadMrFastLook(env, 'fail-1');
    expect(['error', 'timeout', 'no_data']).toContain(record.status);
    expect(record.status).not.toBe('ok');
    expect(record.lastAttemptAt).toBe(now); // реален опит се е случил - "ред за повторение", не вечен блок
    expect(record.lastSuccessAt ?? null).toBeNull(); // неуспешен опит не се брои за успешен
  });

  it('т.4 (пропуск заради капацитет) - НЕ Е опит: НЕ обновява lastAttemptAt/lastSuccessAt, за разлика от реален (дори неуспешен) опит', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const priorAt = 1700000000000;
    await saveMrFastLook(env, 'skip-1', { status: 'error', at: priorAt, lastAttemptAt: priorAt, lastSuccessAt: null });
    const existing = await loadMrFastLookByIds(env, ['skip-1']);
    const kept25 = Array.from({ length: MR_FASTLOOK_MAX_BATCH }, (_, i) => candidate(`fill${i}`, { priority: 1 }));
    const skipCandidate = candidate('skip-1', { priority: 9, priorFastLookRecord: existing.get('skip-1') });
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const now = priorAt + 60000; // 1 мин по-късно - достатъчно малко да НЕ е overdue
    await runMrFastLook(env, [...kept25, skipCandidate], now);
    const record = await loadMrFastLook(env, 'skip-1');
    expect(record.status).toBe('skipped_batch_capacity');
    expect(record.lastAttemptAt).toBe(priorAt); // непипнато - пропускът НЕ Е опит
    expect(record.lastSuccessAt ?? null).toBeNull();
  });

  it('т.6 (при равенство) - равен priority и равен aging статус (никой overdue) -> стабилен ред, запазва insertion order', () => {
    const now = 1800000000000;
    const candidates = Array.from({ length: 30 }, (_, i) => candidate(`eq${i}`, { priority: 3, enteredAt: now })); // since=0, никой overdue
    const sorted = sortMrFastLookCandidatesWithFairness(candidates, now);
    expect(sorted.map(c => c.id)).toEqual(candidates.map(c => c.id)); // непроменен ред
  });

  it('mrFastLookSinceLastAttempt/mrFastLookIsOverdue - честност при напълно липсващи данни (без priorFastLookRecord, без enteredAt) -> null/не-overdue, без предположения', () => {
    const c = candidate('no-data-1');
    expect(mrFastLookSinceLastAttempt(c, 1800000000000)).toBeNull();
    expect(mrFastLookIsOverdue(c, 1800000000000)).toBe(false);
  });
});

describe('MR SHADOW RANK (т.1-2 от директивата, 2026-12-05) - shadow-only F/F2 срещу реалния ранг', () => {
  function baseMember(overrides) {
    return { active: false, lastScore: null, lastPrice: null, weakStreak: 0,
      everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: 0,
      ...overrides };
  }

  it('rankMrShadowF - обръща знака на възрастта спрямо computeMrRank, но priority остава доминиращ при днешните константи', () => {
    const now = 1700000000000;
    const fresh4 = { priority: 4, enteredAt: now };
    const old4 = { priority: 4, enteredAt: now - 700 * 60000 };
    const fresh3 = { priority: 3, enteredAt: now };
    expect(rankMrShadowF(old4, now)).toBeLessThan(rankMrShadowF(fresh4, now)); // старият печели (по-нисък ранг = по-добър)
    expect(rankMrShadowF(fresh3, now)).toBeLessThan(rankMrShadowF(old4, now)); // но НЕ прескача priority=3 (gap 1000 > max бонус 720)
  });

  it('rankMrShadowFBounded - СЪЩАТА посока, но множител 1e7 прави границата структурно, не случайно, по-широка от rankMrShadowF', () => {
    const now = 1700000000000;
    const old4 = { priority: 4, enteredAt: now - 700 * 60000 };
    const fresh3 = { priority: 3, enteredAt: now };
    expect(rankMrShadowFBounded(fresh3, now)).toBeLessThan(rankMrShadowFBounded(old4, now));
    const marginF = rankMrShadowF(old4, now) - rankMrShadowF(fresh3, now);
    const marginF2 = rankMrShadowFBounded(old4, now) - rankMrShadowFBounded(fresh3, now);
    expect(marginF2).toBeGreaterThan(marginF * 1000); // 1e7 множителят дава порядъци по-голям марж
  });

  it('computeMrPoolShadowDiff - стар priority=4 печели слот под F/F2 вместо нов priority=4 (capacity=2, конкретен печели/губи пример)', () => {
    const now = 1700000000000;
    const old4 = baseMember({ id: 'old4', symbol: 'OLDUSDT', priority: 4, kind: 'early', enteredAt: now - 700 * 60000 });
    const fresh3 = baseMember({ id: 'fresh3', symbol: 'FRESH3USDT', priority: 3, kind: 'anomaly', enteredAt: now });
    const fresh4 = baseMember({ id: 'fresh4', symbol: 'FRESH4USDT', priority: 4, kind: 'early', enteredAt: now });
    const diffs = computeMrPoolShadowDiff({ currentPool: [old4, fresh3, fresh4], newCandidates: [], lockedSymbols: new Set(), now, capacity: 2 });
    for (const variantKey of ['F', 'F2']) {
      const v = diffs.filter(d => d.variant === variantKey);
      expect(v.find(d => d.id === 'old4' && d.direction === 'gained')).toBeTruthy();
      expect(v.find(d => d.id === 'fresh4' && d.direction === 'lost')).toBeTruthy();
      expect(v.find(d => d.id === 'fresh3')).toBeUndefined(); // печели и в реалността, и в shadow-а - не е diff
    }
  });

  it('computeMrPoolShadowDiff - locked (активен SETUP/ARMED) член е защитен еднакво в реалността и в shadow варианта - никога diff', () => {
    const now = 1700000000000;
    const locked4 = baseMember({ id: 'locked4', symbol: 'LOCKEDUSDT', priority: 4, kind: 'early', enteredAt: now - 1000 * 60000 });
    const f1a = baseMember({ id: 'f1a', symbol: 'F1AUSDT', priority: 1, kind: 'anomaly', enteredAt: now });
    const f1b = baseMember({ id: 'f1b', symbol: 'F1BUSDT', priority: 1, kind: 'anomaly', enteredAt: now });
    const lockedSymbols = new Set(['LOCKEDUSDT']);
    const diffs = computeMrPoolShadowDiff({ currentPool: [locked4, f1a, f1b], newCandidates: [], lockedSymbols, now, capacity: 1 });
    expect(diffs.find(d => d.id === 'locked4')).toBeUndefined();
  });

  it('applyMrShadowRankDiffs - поддържа УНИКАЛНИ печели/губи сетове по id, не брой тик-решения', () => {
    const s1 = applyMrShadowRankDiffs({ variants: {}, log: [] },
      [{ variant: 'F', id: 'a', symbol: 'AUSDT', priority: 4, kind: 'early', waitMin: 10, direction: 'gained', at: 1 }]);
    const s2 = applyMrShadowRankDiffs(s1,
      [{ variant: 'F', id: 'a', symbol: 'AUSDT', priority: 4, kind: 'early', waitMin: 20, direction: 'gained', at: 2 }]);
    expect(s2.variants.F.everGainedIds).toEqual(['a']); // без дублиране на id
    expect(s2.log).toHaveLength(2); // логът пази всеки тик-запис поотделно за инспекция
  });

  it('applyMrShadowRankDiffs - log е ограничен до MR_SHADOW_RANK_LOG_MAX, но уникалните сетове НЕ се режат', () => {
    let s = { variants: {}, log: [] };
    for (let i = 0; i < MR_SHADOW_RANK_LOG_MAX + 10; i++) {
      s = applyMrShadowRankDiffs(s, [{ variant: 'F', id: `id${i}`, symbol: 'X', priority: 4, kind: 'early', waitMin: 1, direction: 'gained', at: i }]);
    }
    expect(s.log.length).toBe(MR_SHADOW_RANK_LOG_MAX);
    expect(s.variants.F.everGainedIds.length).toBe(MR_SHADOW_RANK_LOG_MAX + 10);
  });

  it('loadMrShadowRank/saveMrShadowRank - roundtrip през KV (mrShadowRank ключ)', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await saveMrShadowRank(env, { variants: { F: { everGainedIds: ['x'], everLostIds: [] } }, log: [] });
    expect(kv.m.has(MR_SHADOW_RANK_KV_KEY)).toBe(true);
    const loaded = await loadMrShadowRank(env);
    expect(loaded.variants.F.everGainedIds).toEqual(['x']);
  });

  it('runMrPoolShadowRank - структурно НИКОГА не вика scanSymbolSignals/processMrPoolMember/saveMrPool (чисто книговодство, нулев нов анализ/разход)', () => {
    const idx = workerSrc.indexOf('async function runMrPoolShadowRank(');
    expect(idx).toBeGreaterThan(-1);
    const end = workerSrc.indexOf('\n}', idx);
    const block = workerSrc.slice(idx, end);
    expect(block).not.toContain('scanSymbolSignals');
    expect(block).not.toContain('processMrPoolMember');
    expect(block).not.toContain('saveMrPool(');
  });

  it('runMrPoolShadowRank - записва diff-и в mrShadowRank при реално разминаване', async () => {
    const now = 1700000000000;
    const old4 = baseMember({ id: 'old4', symbol: 'OLDUSDT', priority: 4, kind: 'early', enteredAt: now - 700 * 60000 });
    const fresh3 = baseMember({ id: 'fresh3', symbol: 'FRESH3USDT', priority: 3, kind: 'anomaly', enteredAt: now });
    const fresh4 = baseMember({ id: 'fresh4', symbol: 'FRESH4USDT', priority: 4, kind: 'early', enteredAt: now });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runMrPoolShadowRank(env, { currentPool: [old4, fresh3, fresh4], newCandidates: [], lockedSymbols: new Set(), now, capacity: 2 });
    const state = JSON.parse(kv.m.get(MR_SHADOW_RANK_KV_KEY));
    expect(state.variants.F.everGainedIds).toContain('old4');
    expect(state.variants.F.everLostIds).toContain('fresh4');
  });

  it('runMrPoolShadowRank - зарежда FastLook от живия KV и записва H diff-и (end-to-end wiring, не само чистите функции)', async () => {
    const now = 1700000000000;
    const olderButFresh = baseMember({ id: 'olderButFresh', symbol: 'OLDFRESHUSDT', priority: 3, kind: 'anomaly', enteredAt: now - 600 * 60000 });
    const youngButExhausted = baseMember({ id: 'youngButExhausted', symbol: 'YOUNGEXHUSDT', priority: 3, kind: 'anomaly', enteredAt: now - 500 * 60000 });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await saveMrFastLook(env, 'youngButExhausted', { status: 'ok', at: now, pctMoveSinceMrDetected: 50, confirmed: { rsi15: MR_FASTLOOK_RSI_EXTREME_HIGH } });
    await runMrPoolShadowRank(env, { currentPool: [olderButFresh, youngButExhausted], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
    const state = JSON.parse(kv.m.get(MR_SHADOW_RANK_KV_KEY));
    expect(state.variants.H.everGainedIds).toContain('olderButFresh');
    expect(state.variants.H.everLostIds).toContain('youngButExhausted');
  });

  it('runMrPoolShadowRank - НЕ пише в mrShadowRank, когато shadow решението съвпада с реалността (без разлика)', async () => {
    const now = 1700000000000;
    const a = baseMember({ id: 'a', symbol: 'AUSDT', priority: 1, kind: 'anomaly', enteredAt: now });
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runMrPoolShadowRank(env, { currentPool: [a], newCandidates: [], lockedSymbols: new Set(), now, capacity: 15 });
    expect(kv.m.has(MR_SHADOW_RANK_KV_KEY)).toBe(false);
  });

  it('wiring - runMrPoolShadowRank се вика ПРЕДИ computeMrPoolUpdate/saveMrPool в runMrPoolAnalysis и admitMrCandidatesAndAnalyze (структурна проверка)', () => {
    const idxAnalysis = workerSrc.indexOf('async function runMrPoolAnalysis(');
    const blockAnalysis = workerSrc.slice(idxAnalysis, idxAnalysis + 3600);
    const shadowPos1 = blockAnalysis.indexOf('await runMrPoolShadowRank(env,');
    const realPos1 = blockAnalysis.indexOf('const { newPool, exited, rejectedDuplicates } = computeMrPoolUpdate(');
    expect(shadowPos1).toBeGreaterThan(-1);
    expect(shadowPos1).toBeLessThan(realPos1);

    const idxAdmit = workerSrc.indexOf('async function admitMrCandidatesAndAnalyze(');
    const blockAdmit = workerSrc.slice(idxAdmit, idxAdmit + 2500);
    const shadowPos2 = blockAdmit.indexOf('await runMrPoolShadowRank(env,');
    const realPos2 = blockAdmit.indexOf('const { newPool, rejectedDuplicates } = computeMrPoolUpdate(');
    expect(shadowPos2).toBeGreaterThan(-1);
    expect(shadowPos2).toBeLessThan(realPos2);
  });

  it('computeMrPoolUpdate - без подаден rankFn използва computeMrRank по подразбиране (регресия - реалният пул остава непипнат)', () => {
    const now = 1700000000000;
    const a = baseMember({ id: 'a', symbol: 'AUSDT', priority: 2, kind: 'anomaly', enteredAt: now, lastScore: 3 });
    const resultDefault = computeMrPoolUpdate({ currentPool: [a], newCandidates: [], lockedSymbols: new Set(), now, capacity: 15 });
    const resultExplicit = computeMrPoolUpdate({ currentPool: [a], newCandidates: [], lockedSymbols: new Set(), now, capacity: 15, rankFn: computeMrRank });
    expect(resultDefault.newPool).toEqual(resultExplicit.newPool);
  });

  // #101 ПРЕДЛОЖЕНИЕ (12.12.2026 follow-up) - ескалиращ приоритет (G) +
  // динамичен капацитет (CAP20/G_CAP20), ВСИЧКИ shadow-only, виж коментара
  // над rankMrShadowG по-горе. Диагностика (AT/BTW/BREV): 19/26 реални
  // епизода никога не получиха first_analysis - exitReason показа ясно
  // priority-доминирана (не locked-доминирана) причина, затова G изисква
  // И "никога анализиран", И "свежо потвърдено движение" (repeat MR сигнал),
  // не просто възраст (за разлика от F/F2).
  describe('#101 ПРЕДЛОЖЕНИЕ - rankMrShadowG (ескалиращ приоритет при повторно чакане БЕЗ анализ + свежо движение, таван+срок, ГАРАНТИРАНО по конструкция приоритетно водене - виж коментара над функцията за поправката след откритата дупка)', () => {
    it('без repeat сигнал (lastRepeatSignalAt=null) - бонус 0, равно на priority*1e7+ageMin (без score/flush/mature)', () => {
      const now = 1700000000000;
      const m = baseMember({ priority: 3, enteredAt: now - 600 * 60000, repeatSignalCount: 5, lastRepeatSignalAt: null });
      expect(rankMrShadowG(m, now)).toBe(3 * 1e7 + 600);
    });

    it('вече анализиран (firstAnalysisPrice != null) - бонус 0, независимо от repeat сигнала ("чакане БЕЗ анализ" условие)', () => {
      const now = 1700000000000;
      const m = baseMember({ priority: 3, enteredAt: now - 600 * 60000, firstAnalysisPrice: 1.23, repeatSignalCount: 5, lastRepeatSignalAt: now - 1000 });
      expect(rankMrShadowG(m, now)).toBe(3 * 1e7 + 600);
    });

    it('свеж repeat сигнал (в прозореца) + никога анализиран - бонус приложен (repeatSignalCount*MR_STARVE_BONUS_PER_SIGNAL)', () => {
      const now = 1700000000000;
      const m = baseMember({ priority: 3, enteredAt: now - 600 * 60000, repeatSignalCount: 2, lastRepeatSignalAt: now - 1000 });
      expect(rankMrShadowG(m, now)).toBe(3 * 1e7 + 600 - 2 * MR_STARVE_BONUS_PER_SIGNAL);
    });

    it('repeat сигнал ИЗВЪН MR_STARVE_BONUS_WINDOW_MS - бонусът е изтекъл ("срок" изискването), връща се към базовия ранг', () => {
      const now = 1700000000000;
      const m = baseMember({ priority: 3, enteredAt: now - 600 * 60000, repeatSignalCount: 3, lastRepeatSignalAt: now - MR_STARVE_BONUS_WINDOW_MS - 1 });
      expect(rankMrShadowG(m, now)).toBe(3 * 1e7 + 600);
    });

    it('бонусът е ТАВАНИРАН (MR_STARVE_BONUS_MAX) - неограничен repeatSignalCount не дава неограничен бонус', () => {
      const now = 1700000000000;
      const m = baseMember({ priority: 3, enteredAt: now - 600 * 60000, repeatSignalCount: 1000, lastRepeatSignalAt: now - 1000 });
      expect(rankMrShadowG(m, now)).toBe(3 * 1e7 + 600 - MR_STARVE_BONUS_MAX);
    });

    it('бонусът остава В РАМКИТЕ на priority tier-а - никога не изпреварва по-силен (по-нисък priority номер) кандидат', () => {
      const now = 1700000000000;
      const starvedP4 = baseMember({ priority: 4, enteredAt: now - 600 * 60000, repeatSignalCount: 1000, lastRepeatSignalAt: now - 1000 });
      const freshP3 = baseMember({ priority: 3, enteredAt: now });
      expect(rankMrShadowG(starvedP4, now)).toBeGreaterThan(rankMrShadowG(freshP3, now));
    });

    // "ОСНОВНИЯТ ПРИОРИТЕТ ДА Е ВОДЕЩ" (12.12 follow-up #3) - собственика
    // донесе ТОЧНО тая двойка стойности като контратест срещу СТАРАТА
    // (счупена) формула: P3 на 4ч (ageMin=240) с ПЪЛЕН бонус даваше 2640,
    // P2 на 12ч (ageMin=720, таван, без бонус) даваше 2720 - 2640 < 2720,
    // т.е. СТАРАТА формула позволяваше P3 (по-слаб) да изпревари P2
    // (по-силен), защото ageMin(720)+bonus(600)=1320 > priority gap(1000).
    // НОВАТА (1e7 лексикографска) формула прави тая комбинация СТРУКТУРНО
    // невъзможна - проверяваме изрично точно тая двойка, не обобщен марж.
    it('"приоритетът води" - точният контратест на собственика: P3@4ч с пълен бонус СРЕЩУ P2@12ч без бонус - P2 печели (НОВАТА формула коригира дупката, която СТАРАТА (priority*1000 base) имаше: 2640<2720)', () => {
      const now = 1700000000000;
      const p3at4hFullyBoosted = baseMember({
        priority: 3, enteredAt: now - 4 * 60 * 60000, // 4ч -> ageMin=240
        repeatSignalCount: 10, lastRepeatSignalAt: now - 1000, // repeatSignalCount*150=1500 -> таваниран на 600
      });
      const p2at12hNoBoost = baseMember({
        priority: 2, enteredAt: now - 12 * 60 * 60000, // 12ч -> ageMin=720 (таван), без repeat сигнал
      });
      const gP3 = rankMrShadowG(p3at4hFullyBoosted, now);
      const gP2 = rankMrShadowG(p2at12hNoBoost, now);
      expect(gP2).toBeLessThan(gP3); // P2 (по-силен приоритет) печели слота, независимо от бонуса на P3
    });

    it('computeMrPoolShadowDiff - variant G дава слот на никога анализиран, свежо-сигнализиран кандидат вместо на по-нов, никога-сигнализиран от СЪЩИЯ priority tier', () => {
      const now = 1700000000000;
      const starved = baseMember({ id: 'starved', symbol: 'STARVEDUSDT', priority: 3, kind: 'anomaly', enteredAt: now - 600 * 60000, repeatSignalCount: 2, lastRepeatSignalAt: now - 1000 });
      const fresh = baseMember({ id: 'fresh', symbol: 'FRESHUSDT', priority: 3, kind: 'anomaly', enteredAt: now - 500 * 60000 });
      const diffs = computeMrPoolShadowDiff({ currentPool: [starved, fresh], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      const gDiffs = diffs.filter(d => d.variant === 'G');
      expect(gDiffs.find(d => d.id === 'starved' && d.direction === 'gained')).toBeTruthy();
      expect(gDiffs.find(d => d.id === 'fresh' && d.direction === 'lost')).toBeTruthy();
    });
  });

  // FASTLOOK SHADOW RANK (вариант H, 17.12.2026 - собственикът одобри SHADOW
  // режим, "липсващ или остарял FastLook запис да не наказва кандидата").
  describe('FASTLOOK SHADOW RANK (вариант H, 17.12.2026)', () => {
    function fastLook(overrides) {
      return { status: 'ok', at: 1700000000000, pctMoveSinceMrDetected: 0, confirmed: { rsi15: 50 }, ...overrides };
    }
    it('без FastLook запис изобщо (липсващ) - неутрално, равно на rankMrShadowG', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const rankFn = makeRankMrShadowH(new Map());
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now));
    });
    it('FastLook запис по-стар от MR_FASTLOOK_RANK_MAX_AGE_MS - неутрално (остарял - "да не наказва")', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const byId = new Map([['m1', fastLook({ at: now - MR_FASTLOOK_RANK_MAX_AGE_MS - 1, pctMoveSinceMrDetected: 50 })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now));
    });
    it('FastLook запис status!=="ok" (напр. timeout/no_data) - неутрално, независимо от полетата', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const byId = new Map([['m1', fastLook({ status: 'timeout', at: now, pctMoveSinceMrDetected: 50 })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now));
    });
    it('вече анализиран (firstAnalysisPrice != null) - извън обхвата на H, неутрално независимо от FastLook', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000, firstAnalysisPrice: 1.23 });
      const byId = new Map([['m1', fastLook({ at: now, pctMoveSinceMrDetected: 50 })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now));
    });
    it('свеж FastLook, движение под прага, RSI неутрален - без наказание', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const byId = new Map([['m1', fastLook({ at: now, pctMoveSinceMrDetected: MR_FASTLOOK_STALE_MOVE_PCT - 0.5, confirmed: { rsi15: 50 } })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now));
    });
    it('свеж FastLook, |pctMoveSinceMrDetected| >= прага (ОТРИЦАТЕЛНО движение също - Math.abs) - наказание MR_FASTLOOK_RANK_PENALTY', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const byId = new Map([['m1', fastLook({ at: now, pctMoveSinceMrDetected: -MR_FASTLOOK_STALE_MOVE_PCT, confirmed: { rsi15: 50 } })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now) + MR_FASTLOOK_RANK_PENALTY);
    });
    it('свеж FastLook, RSI15 в крайна зона (>=HIGH) - наказание MR_FASTLOOK_RANK_PENALTY', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const byId = new Map([['m1', fastLook({ at: now, pctMoveSinceMrDetected: 0, confirmed: { rsi15: MR_FASTLOOK_RSI_EXTREME_HIGH } })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now) + MR_FASTLOOK_RANK_PENALTY);
    });
    it('свеж FastLook, RSI15 в крайна зона (<=LOW) - наказание MR_FASTLOOK_RANK_PENALTY', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const byId = new Map([['m1', fastLook({ at: now, pctMoveSinceMrDetected: 0, confirmed: { rsi15: MR_FASTLOOK_RSI_EXTREME_LOW } })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now) + MR_FASTLOOK_RANK_PENALTY);
    });
    it('И двете условия едновременно (голямо движение И RSI екстремум) - сумарно наказание, таван 2*MR_FASTLOOK_RANK_PENALTY', () => {
      const now = 1700000000000;
      const m = baseMember({ id: 'm1', priority: 3, enteredAt: now - 600 * 60000 });
      const byId = new Map([['m1', fastLook({ at: now, pctMoveSinceMrDetected: 50, confirmed: { rsi15: MR_FASTLOOK_RSI_EXTREME_HIGH } })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(m, now)).toBe(rankMrShadowG(m, now) + 2 * MR_FASTLOOK_RANK_PENALTY);
    });
    it('наказанието остава В РАМКИТЕ на priority tier-а - никога не изпреварва по-силен (по-нисък priority номер) кандидат', () => {
      const now = 1700000000000;
      const staleP4 = baseMember({ id: 'stale', priority: 4, enteredAt: now });
      const freshP3 = baseMember({ id: 'fresh', priority: 3, enteredAt: now });
      const byId = new Map([['stale', fastLook({ at: now, pctMoveSinceMrDetected: 50, confirmed: { rsi15: MR_FASTLOOK_RSI_EXTREME_HIGH } })]]);
      const rankFn = makeRankMrShadowH(byId);
      expect(rankFn(staleP4, now)).toBeGreaterThan(rankFn(freshP3, now));
    });
    it('computeMrPoolShadowDiff с extraVariants - H дава слот на по-"свеж" кандидат вместо на по-млад, но FastLook-изчерпан, от СЪЩИЯ priority tier (базовата формула (G/computeMrRank) би дала слота на по-младия - penalty-ят на H обръща реда)', () => {
      const now = 1700000000000;
      // olderButFresh по-стар (по-висок ageMin - БЕЗ наказание под базовата формула губи от younger) -
      // youngButExhausted по-млад (по-нисък ageMin - печели под базовата формула), но FastLook-ът му
      // показва вероятно изчерпано движение -> H наказва точно него, обръщайки изхода.
      const olderButFresh = baseMember({ id: 'olderButFresh', symbol: 'OLDUSDT', priority: 3, kind: 'anomaly', enteredAt: now - 600 * 60000 });
      const youngButExhausted = baseMember({ id: 'youngButExhausted', symbol: 'YOUNGUSDT', priority: 3, kind: 'anomaly', enteredAt: now - 500 * 60000 });
      // под базовата формула (без H) по-младият (по-нисък ageMin) печели - потвърждаваме го първо.
      const real = computeMrPoolUpdate({ currentPool: [olderButFresh, youngButExhausted], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      expect(real.newPool.find(m => m.active).id).toBe('youngButExhausted');
      const byId = new Map([['youngButExhausted', fastLook({ at: now, pctMoveSinceMrDetected: 50, confirmed: { rsi15: MR_FASTLOOK_RSI_EXTREME_HIGH } })]]);
      const extraVariants = [{ key: 'H', rankFn: makeRankMrShadowH(byId) }];
      const diffs = computeMrPoolShadowDiff({ currentPool: [olderButFresh, youngButExhausted], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1, extraVariants });
      const hDiffs = diffs.filter(d => d.variant === 'H');
      expect(hDiffs.find(d => d.id === 'olderButFresh' && d.direction === 'gained')).toBeTruthy();
      expect(hDiffs.find(d => d.id === 'youngButExhausted' && d.direction === 'lost')).toBeTruthy();
      // статичните варианти (F/F2/G/CAP20/G_CAP20) остават НЕПРОМЕНЕНИ от присъствието на extraVariants -
      // нулево странично влияние (същите diffs както при извикване БЕЗ extraVariants изобщо).
      const diffsWithoutExtra = computeMrPoolShadowDiff({ currentPool: [olderButFresh, youngButExhausted], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      expect(diffs.filter(d => d.variant !== 'H')).toEqual(diffsWithoutExtra);
      expect(MR_SHADOW_RANK_VARIANTS.length).toBe(5); // статичният списък остава същия, extraVariants не го мутира
    });
    it('computeMrPoolShadowDiff без extraVariants - непроменено поведение (backward compatible, default [])', () => {
      const now = 1700000000000;
      const a = baseMember({ id: 'a', symbol: 'AUSDT', priority: 2, kind: 'anomaly', enteredAt: now });
      const diffs = computeMrPoolShadowDiff({ currentPool: [a], newCandidates: [], lockedSymbols: new Set(), now, capacity: 1 });
      expect(diffs.filter(d => d.variant === 'H').length).toBe(0);
    });
  });

  describe('loadMrFastLookByIds (bulk четене за H)', () => {
    it('връща Map само за id-та с реален FastLook запис, пропуска липсващи', async () => {
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      await saveMrFastLook(env, 'a', { status: 'ok', at: 1 });
      const byId = await loadMrFastLookByIds(env, ['a', 'b-missing']);
      expect(byId.size).toBe(1);
      expect(byId.get('a')).toEqual({ status: 'ok', at: 1 });
      expect(byId.has('b-missing')).toBe(false);
    });
    it('без ALERT_STATE/без id-та -> празна Map, без throw', async () => {
      expect((await loadMrFastLookByIds(null, ['a'])).size).toBe(0);
      expect((await loadMrFastLookByIds({ ALERT_STATE: makeKv() }, [])).size).toBe(0);
      expect((await loadMrFastLookByIds({ ALERT_STATE: makeKv() }, null)).size).toBe(0);
    });
    it('дедуплицира повторени id-та (само едно четене на уникален ключ)', async () => {
      const kv = makeKv();
      const env = { ALERT_STATE: kv };
      await saveMrFastLook(env, 'a', { status: 'ok', at: 1 });
      const byId = await loadMrFastLookByIds(env, ['a', 'a', 'a']);
      expect(byId.size).toBe(1);
    });
  });

  describe('summarizeMrShadowRankEntryOutcomes ("кои навременни ENTRY печелим и кои губим", 17.12.2026)', () => {
    it('gained id с реален ENTRY (episode.ss.entry.at) под 20 мин от received - брои се в entryUnder20Min', async () => {
      const kv = makeKv({
        'mrepisode:e1': JSON.stringify({ id: 'e1', status: 'mature', ss: { received: 1000, entry: { at: 1000 + 10 * 60000 } } }),
      });
      const env = { ALERT_STATE: kv };
      const res = await summarizeMrShadowRankEntryOutcomes(env, { everGainedIds: ['e1'], everLostIds: [] });
      expect(res.gained).toEqual({ checked: 1, reachedEntry: 1, entryUnder20Min: 1, stillWaiting: 0, expiredWithoutEntry: 0 });
      expect(res.lost).toEqual({ checked: 0, reachedEntry: 0, entryUnder20Min: 0, stillWaiting: 0, expiredWithoutEntry: 0 });
    });
    it('lost id, изтекъл (status exited) без ENTRY - брои се в expiredWithoutEntry (реален пропуснат навременен вход, ако H би го забавил)', async () => {
      const kv = makeKv({
        'mrepisode:e2': JSON.stringify({ id: 'e2', status: 'exited', ss: { received: 1000 } }),
      });
      const env = { ALERT_STATE: kv };
      const res = await summarizeMrShadowRankEntryOutcomes(env, { everGainedIds: [], everLostIds: ['e2'] });
      expect(res.lost).toEqual({ checked: 1, reachedEntry: 0, entryUnder20Min: 0, stillWaiting: 0, expiredWithoutEntry: 1 });
    });
    it('липсващ episode - тихо прескача (checked не се увеличава)', async () => {
      const env = { ALERT_STATE: makeKv() };
      const res = await summarizeMrShadowRankEntryOutcomes(env, { everGainedIds: ['ghost'], everLostIds: [] });
      expect(res.gained.checked).toBe(0);
    });
  });

  describe('#101 ПРЕДЛОЖЕНИЕ - динамичен капацитет (CAP20/G_CAP20) като ОТДЕЛЕН лост от rankFn', () => {
    it('computeMrPoolShadowDiff - вариант с capacity override (CAP20) използва СВОЯ капацитет, не подаденото на реалния пул', () => {
      const now = 1700000000000;
      const members = Array.from({ length: 25 }, (_, i) => baseMember({ id: `m${i}`, symbol: `M${i}USDT`, priority: 2, kind: 'anomaly', enteredAt: now - i * 60000 }));
      const diffs = computeMrPoolShadowDiff({ currentPool: members, newCandidates: [], lockedSymbols: new Set(), now, capacity: MR_POOL_CAPACITY });
      // CAP20 реюзва СЪЩИЯ computeMrRank като реалния пул (само capacity се
      // различава) - при еднакъв priority/ранкинг ред, реалният капацитет ->
      // +MR_SHADOW_CAPACITY_BONUS отваря ТОЧНО толкова допълнителни слота за
      // следващите кандидати по ред (чист, изолиран капацитетен ефект, без
      // намеса на rankFn преподреждане).
      const cap20Gained = diffs.filter(d => d.variant === 'CAP20' && d.direction === 'gained');
      expect(cap20Gained.length).toBe(MR_SHADOW_CAPACITY_BONUS);
      const cap20Lost = diffs.filter(d => d.variant === 'CAP20' && d.direction === 'lost');
      expect(cap20Lost.length).toBe(0); // чист капацитетен бонус - никой не ГУБИ слот спрямо реалността, само печелят допълнителни
    });

    it('MR_SHADOW_RANK_VARIANTS - G_CAP20 комбинира И двата лоста (capacity override присъства, rankFn е rankMrShadowG)', () => {
      const variant = MR_SHADOW_RANK_VARIANTS.find(v => v.key === 'G_CAP20');
      expect(variant.capacity).toBe(MR_POOL_CAPACITY + MR_SHADOW_CAPACITY_BONUS);
      expect(variant.rankFn).toBe(rankMrShadowG);
    });
  });

  describe('#101 ПРЕДЛОЖЕНИЕ - "свежо потвърдено движение" данни (processMrCandidateEvent, вече-в-mrpool клон)', () => {
    it('опашков (active:false) член ПОЛУЧАВА repeatSignalCount/lastRepeatSignalAt/lastRepeatSignalPrice, но member.lastPrice остава НЕДОКОСНАТ (12.12 follow-up #2 - отделно поле, без влияние върху no_chase/ускорението)', async () => {
      const now = 1700000000000;
      const queued = { id: 'q1', symbol: 'QUEUEDUSDT', priority: 3, kind: 'anomaly', enteredAt: now - 100000,
        active: false, lastScore: null, lastPrice: 1.0, weakStreak: 0, everHadSetup: false, everHadEntry: false,
        setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: now + 999999 };
      const kv = makeKv({ mrpool: JSON.stringify([queued]) });
      // priority:3 (СЪЩО като queued-а) - нарочно НЕ по-силен, за да НЕ влезе в
      // SUPERSEDE DORMANT DUPLICATE пътя (виж findSupersedableMrPoolMember) -
      // тук тестваме repeat-signal stamping-а, не supersede-а (отделен,
      // вече съществуващ механизъм).
      const event = sampleEvent({ id: 'evt-repeat', symbols: { binance_usdm: 'QUEUEDUSDT' }, price: 1.05, priority: 3 });
      const result = await processMrCandidateEvent({ ALERT_STATE: kv }, event, now);
      expect(result.status).toBe('already_in_mrpool');
      const pool = JSON.parse(kv.m.get('mrpool'));
      const saved = pool.find(m => m.id === 'q1');
      expect(saved.repeatSignalCount).toBe(1);
      expect(saved.lastRepeatSignalAt).toBe(now);
      expect(saved.lastRepeatSignalPrice).toBe(1.05);
      expect(saved.lastPrice).toBe(1.0); // НЕПРОМЕНЕН - MR цената НЕ бива да замърсява no_chase/ускорението
      expect(saved.active).toBe(false); // НЕ пипа реалния admission статус - чисто observability
      expect(saved.nextCheckAt).toBe(now + 999999); // queued член няма forced recheck (само active получава тая проверка)
    });

    it('активен член продължава да получава И repeatSignalCount, И (при достатъчно движение) forcedRecheckAt - непроменено + ново заедно', async () => {
      const now = 1700000000000;
      const active = { id: 'a1', symbol: 'ACTIVEUSDT', priority: 2, kind: 'anomaly', enteredAt: now - 100000,
        active: true, lastScore: 1, lastPrice: 100, weakStreak: 0, everHadSetup: false, everHadEntry: false,
        setupInvalidatedCount: 0, firstAnalysisPrice: 100, firstAnalysisAtr1h: 1, lastCheckedAt: now - 50000, nextCheckAt: now + 999999 };
      const kv = makeKv({ mrpool: JSON.stringify([active]) });
      const event = sampleEvent({ id: 'evt-repeat2', symbols: { binance_usdm: 'ACTIVEUSDT' }, price: 103 }); // >= 2*ATR движение
      await processMrCandidateEvent({ ALERT_STATE: kv }, event, now);
      const pool = JSON.parse(kv.m.get('mrpool'));
      const saved = pool.find(m => m.id === 'a1');
      expect(saved.repeatSignalCount).toBe(1);
      expect(saved.lastRepeatSignalAt).toBe(now);
      expect(saved.lastRepeatSignalPrice).toBe(103);
      expect(saved.lastPrice).toBe(100); // НЕПРОМЕНЕН - MR цената никога не пипа lastPrice, нито за active членове
      expect(saved.nextCheckAt).toBe(now); // forced recheck - непроменено поведение от v356
      expect(saved.forcedRecheckAt).toBe(now);
    });

    it('символ, който НЕ е в mrpool - нулево писане (regression guard - findIndex===-1, try/catch поглъща тихо)', async () => {
      const now = 1700000000000;
      const kv = makeKv(); // mrpool НЕ е seed-нат изобщо - core проверката трябва да отсече ПРЕДИ дори да го погледне
      const event = sampleEvent({ id: 'evt-repeat3', symbols: { binance_usdm: 'BTCUSDT' } }); // BTCUSDT е в WATCHLIST (core) - already_in_core
      const result = await processMrCandidateEvent({ ALERT_STATE: kv }, event, now);
      expect(result.status).toBe('already_in_core');
      expect(kv.m.has('mrpool')).toBe(false); // mrpool never даже прочетено/записано за core-дублиран символ
    });
  });

  describe('#101 ПРЕДЛОЖЕНИЕ - измервания (summarizeMrShadowRankMeasurements/summarizeMrShadowStarveRealOutcomes/compareMrShadowStarveVariants)', () => {
    it('summarizeMrShadowRankMeasurements - брои ПОТЕНЦИАЛНИ (proxy) gained/lost по waitMin прагове и priority<=2 (силни кандидати) сред lost', () => {
      const log = [
        { variant: 'G', id: 'a', priority: 4, waitMin: 3, direction: 'gained' },
        { variant: 'G', id: 'b', priority: 4, waitMin: 15, direction: 'gained' },
        { variant: 'G', id: 'c', priority: 4, waitMin: 45, direction: 'gained' },
        { variant: 'G', id: 'd', priority: 1, waitMin: 2, direction: 'lost' },
        { variant: 'G', id: 'e', priority: 4, waitMin: 2, direction: 'lost' },
        { variant: 'F', id: 'x', priority: 4, waitMin: 1, direction: 'gained' }, // друг вариант - не броим тук
      ];
      const s = summarizeMrShadowRankMeasurements(log, 'G');
      expect(s.potentialSlotGainCount).toBe(3);
      expect(s.potentialSlotUnder5Min).toBe(1);
      expect(s.potentialSlotUnder20Min).toBe(2);
      expect(s.lostCount).toBe(2);
      expect(s.lostStrongCandidates).toBe(1); // само 'd' (priority=1)
    });

    it('summarizeMrShadowRankMeasurements - празен/липсващ log за дадения вариант -> всички нули, не хвърля', () => {
      const zero = { potentialSlotGainCount: 0, potentialSlotUnder5Min: 0, potentialSlotUnder20Min: 0, lostCount: 0, lostStrongCandidates: 0 };
      expect(summarizeMrShadowRankMeasurements([], 'G')).toEqual(zero);
      expect(summarizeMrShadowRankMeasurements(null, 'G')).toEqual(zero);
    });

    // 12.12 follow-up #2 - "разграничавай потенциално получаване на слот...
    // от действително извършен първи пълен анализ, както и чакащите от
    // изтеклите кандидати" - summarizeMrShadowStarveRealOutcomes кръстосава
    // РЕАЛНИЯ mrepisode (ss.first_analysis/status), не diff-а.
    it('summarizeMrShadowStarveRealOutcomes - разграничава stillWaiting (status!=exited) от expiredWithoutAnalysis (status=exited, никога анализиран)', async () => {
      const kv = makeKv({
        'mrepisode:waiting': JSON.stringify({ status: 'queued', ss: { first_analysis: null, received: 1000 } }),
        'mrepisode:expired': JSON.stringify({ status: 'exited', ss: { first_analysis: null, received: 1000 } }),
        'mrepisode:analyzed': JSON.stringify({ status: 'mature', ss: { first_analysis: 1000 + 3 * 60000, received: 1000 } }),
      });
      const result = await summarizeMrShadowStarveRealOutcomes({ ALERT_STATE: kv }, ['waiting', 'expired', 'analyzed']);
      expect(result.checked).toBe(3);
      expect(result.stillWaiting).toBe(1);
      expect(result.expiredWithoutAnalysis).toBe(1);
      expect(result.neverAnalyzed).toBe(2); // stillWaiting + expiredWithoutAnalysis, обратна съвместимост
      expect(result.actualAnalyzedCount).toBe(1);
    });

    it('summarizeMrShadowStarveRealOutcomes - ДЕЙСТВИТЕЛНА латентност (ss.first_analysis - ss.received), НЕ waitMin прокси от diff-а', async () => {
      const kv = makeKv({
        'mrepisode:fast': JSON.stringify({ status: 'mature', ss: { received: 0, first_analysis: 3 * 60000 } }), // 3 мин - под 5 И под 20
        'mrepisode:medium': JSON.stringify({ status: 'mature', ss: { received: 0, first_analysis: 15 * 60000 } }), // 15 мин - само под 20
        'mrepisode:slow': JSON.stringify({ status: 'mature', ss: { received: 0, first_analysis: 45 * 60000 } }), // 45 мин - над двата прага
      });
      const result = await summarizeMrShadowStarveRealOutcomes({ ALERT_STATE: kv }, ['fast', 'medium', 'slow']);
      expect(result.actualAnalyzedCount).toBe(3);
      expect(result.actualAnalysisUnder5Min).toBe(1);
      expect(result.actualAnalysisUnder20Min).toBe(2);
    });

    it('summarizeMrShadowStarveRealOutcomes - бюджетиран до MR_SHADOW_RANK_ANALYSIS_CHECK_MAX най-скорошни ids (контрол на ресурсите)', async () => {
      const seed = {};
      const ids = [];
      for (let i = 0; i < MR_SHADOW_RANK_ANALYSIS_CHECK_MAX + 10; i++) {
        ids.push(`id${i}`);
        seed[`mrepisode:id${i}`] = JSON.stringify({ status: 'queued', ss: { first_analysis: null } });
      }
      const kv = makeKv(seed);
      const result = await summarizeMrShadowStarveRealOutcomes({ ALERT_STATE: kv }, ids);
      expect(result.checked).toBe(MR_SHADOW_RANK_ANALYSIS_CHECK_MAX);
    });

    // "СРАВНЯВАЙ G, CAP20 И G_CAP20 ... ПО УНИКАЛНИ КАНДИДАТИ, БЕЗ
    // ДУБЛИРАНЕ" - compareMrShadowStarveVariants (чисто множествено смятане,
    // без KV).
    it('compareMrShadowStarveVariants - уникален брой + разбивка по "единствен лост" (без тройно броене на споделени кандидати)', () => {
      const variants = {
        G: { everGainedIds: ['a', 'shared'] },
        CAP20: { everGainedIds: ['b', 'shared'] },
        G_CAP20: { everGainedIds: ['a', 'b', 'shared', 'combo_only'] },
      };
      const result = compareMrShadowStarveVariants(variants);
      expect(result.uniqueCandidatesHelpedByAny).toBe(4); // a, b, shared, combo_only - НЕ 2+2+4=8
      expect(result.helpedByGOnly).toBe(0); // 'a' се среща и в G_CAP20
      expect(result.helpedByCap20Only).toBe(0); // 'b' се среща и в G_CAP20
      expect(result.helpedByComboOnly).toBe(1); // само 'combo_only'
    });

    it('compareMrShadowStarveVariants - липсващи варианти/празен state -> нули, не хвърля', () => {
      expect(compareMrShadowStarveVariants({})).toEqual({ uniqueCandidatesHelpedByAny: 0, helpedByGOnly: 0, helpedByCap20Only: 0, helpedByComboOnly: 0 });
      expect(compareMrShadowStarveVariants(undefined)).toEqual({ uniqueCandidatesHelpedByAny: 0, helpedByGOnly: 0, helpedByCap20Only: 0, helpedByComboOnly: 0 });
    });

    it('/mr-shadow-rank - без ?measure=1 връща summarizeMrShadowRankMeasurements полетата И starveVariantsComparison, но НЕ прави допълнителни mrepisode четения (бюджет)', async () => {
      const kv = makeKv({
        mrShadowRank: JSON.stringify({
          variants: { G: { everGainedIds: ['g1'], everLostIds: [] } },
          log: [{ variant: 'G', id: 'g1', priority: 4, waitMin: 3, direction: 'gained' }],
        }),
      });
      const res = await worker.fetch(new Request('https://w.mock/mr-shadow-rank?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
      const body = await res.json();
      expect(body.summary.G.potentialSlotUnder5Min).toBe(1);
      expect(body.summary.G.realOutcomes).toBeUndefined();
      expect(body.starveVariantsComparison.uniqueCandidatesHelpedByAny).toBe(1);
      expect(kv.m.has('mrepisode:g1')).toBe(false); // не го прочетохме изобщо
    });

    it('/mr-shadow-rank?measure=1 - допълнително включва summary[key].realOutcomes за всеки вариант', async () => {
      const kv = makeKv({
        mrShadowRank: JSON.stringify({
          variants: { G: { everGainedIds: ['g1'], everLostIds: [] } },
          log: [],
        }),
        'mrepisode:g1': JSON.stringify({ status: 'queued', ss: { first_analysis: null } }),
      });
      const res = await worker.fetch(new Request('https://w.mock/mr-shadow-rank?token=secret&measure=1'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
      const body = await res.json();
      expect(body.summary.G.realOutcomes).toEqual({
        checked: 1, stillWaiting: 1, expiredWithoutAnalysis: 0, neverAnalyzed: 1,
        actualAnalyzedCount: 0, actualAnalysisUnder5Min: 0, actualAnalysisUnder20Min: 0,
      });
    });

    it('/mr-shadow-rank?measure=1 - за вариант H допълнително включва entryOutcomes (gained/lost ENTRY проверка), НЕ само realOutcomes', async () => {
      const kv = makeKv({
        mrShadowRank: JSON.stringify({
          variants: { H: { everGainedIds: ['hg1'], everLostIds: ['hl1'] } },
          log: [],
        }),
        'mrepisode:hg1': JSON.stringify({ status: 'mature', ss: { received: 1000, entry: { at: 1000 + 5 * 60000 } } }),
        'mrepisode:hl1': JSON.stringify({ status: 'queued', ss: { received: 2000 } }),
      });
      const res = await worker.fetch(new Request('https://w.mock/mr-shadow-rank?token=secret&measure=1'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
      const body = await res.json();
      expect(body.summary.H.entryOutcomes.gained).toEqual({ checked: 1, reachedEntry: 1, entryUnder20Min: 1, stillWaiting: 0, expiredWithoutEntry: 0 });
      expect(body.summary.H.entryOutcomes.lost).toEqual({ checked: 1, reachedEntry: 0, entryUnder20Min: 0, stillWaiting: 1, expiredWithoutEntry: 0 });
      expect(body.summary.H.realOutcomes).toBeDefined(); // H получава И общия realOutcomes (first_analysis), както всички варианти
    });
  });
});

describe('buildMrEntrySnapshot (2026-12-06, т.4 от директивата) - еднократен snapshot при ENTRY, с източник/борса/час/прозорец per field', () => {
  const NOW2 = 2000000000000;
  function sampleResult(overrides = {}) {
    return {
      price: 0.00772, oiDeltaPct: -3.5, takerDelta5m: 1200, takerDelta15m: 3400,
      sparkKey: 'long:spark', sparkDirection: 'long', sparkTier: 'spark', sparkMaxScore: 3.5,
      ...overrides,
    };
  }
  function sampleMrEvent(overrides = {}) {
    return {
      times: { detected: 1796465696, sent: 1796465713 }, // секунди - виж коментара "НИКОГА от жив фийд"
      venues: { mexc: { contract: true, funding: -0.055, spread: 0.00128, premium: 0.26 } },
      ...overrides,
    };
  }
  it('копира price/OI/takerFlow/SPARK от result, measuredAt=now (живи към самия ENTRY тик)', () => {
    const snap = buildMrEntrySnapshot({ result: sampleResult(), mrEvent: sampleMrEvent(), mexcLivePrice: null, now: NOW2 });
    expect(snap.writtenAt).toBe(NOW2);
    expect(snap.price.binance).toEqual({ price: 0.00772, venue: 'binance_futures', measuredAt: NOW2 });
    expect(snap.oi).toEqual({ deltaPct: -3.5, windowMin: 15, venue: 'binance_futures', measuredAt: NOW2 });
    expect(snap.takerFlow).toEqual({ delta5m: 1200, delta15m: 3400, venue: 'binance_futures', measuredAt: NOW2 });
    expect(snap.spark).toEqual({ key: 'long:spark', direction: 'long', tier: 'spark', maxScore: 3.5, measuredAt: NOW2 });
  });
  it('funding.measuredAt е mr.detected (стар MR snapshot), НЕ now - "записано при ENTRY не означава измерено при ENTRY"', () => {
    const snap = buildMrEntrySnapshot({ result: sampleResult(), mrEvent: sampleMrEvent(), mexcLivePrice: null, now: NOW2 });
    expect(snap.funding).toEqual({ pct: -0.055, venue: 'mexc_futures', source: 'mr_snapshot', measuredAt: 1796465696 * 1000 });
    expect(snap.funding.measuredAt).toBeLessThan(snap.writtenAt); // стойността е ПО-СТАРА от самия snapshot запис
  });
  it('mexcLivePrice наличен -> price.mexc носи venue/candleAt от самата жива котировка, measuredAt=now', () => {
    const snap = buildMrEntrySnapshot({
      result: sampleResult(), mrEvent: sampleMrEvent(),
      mexcLivePrice: { price: 0.00774, venue: 'mexc_futures', candleAt: 1796466000000 }, now: NOW2,
    });
    expect(snap.price.mexc).toEqual({ price: 0.00774, venue: 'mexc_futures', candleAt: 1796466000000, measuredAt: NOW2 });
  });
  it('mexcLivePrice=null -> price.mexc е null, явно (не фабрикуван placeholder)', () => {
    const snap = buildMrEntrySnapshot({ result: sampleResult(), mrEvent: sampleMrEvent(), mexcLivePrice: null, now: NOW2 });
    expect(snap.price.mexc).toBeNull();
  });
  it('без mrEvent/venues.mexc.funding -> funding е null, НЕ фабрикувана стойност (липсващи данни остават липсващи)', () => {
    const snap = buildMrEntrySnapshot({ result: sampleResult(), mrEvent: null, mexcLivePrice: null, now: NOW2 });
    expect(snap.funding).toBeNull();
  });
  it('без result (null полета) -> всяко под-поле пада на null, не хвърля грешка', () => {
    const snap = buildMrEntrySnapshot({ result: {}, mrEvent: null, mexcLivePrice: null, now: NOW2 });
    expect(snap.price.binance.price).toBeNull();
    expect(snap.oi.deltaPct).toBeNull();
    expect(snap.takerFlow).toEqual({ delta5m: null, delta15m: null, venue: 'binance_futures', measuredAt: NOW2 });
    expect(snap.spark).toEqual({ key: null, direction: null, tier: null, maxScore: null, measuredAt: NOW2 });
  });
});

describe('ENTRY SNAPSHOT wiring (2026-12-06) - пише се еднократно, в СЪЩИЯ момент като experimental, никога презаписване', () => {
  it('structural - episode.entrySnapshot се пише ВЕДНАГА след episode.experimental, зад "!episode.entrySnapshot" guard', () => {
    const idx = workerSrc.indexOf('episode.experimental = experimental;');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 800);
    expect(block).toContain('if (!episode.entrySnapshot) {');
    expect(block).toContain('episode.entrySnapshot = buildMrEntrySnapshot({ result, mrEvent, mexcLivePrice, now });');
  });
  it('structural - целият блок (experimental + entrySnapshot) е зад "!episode.ss.entry" - само ЕДНОКРАТНО, при реалния ENTRY момент', () => {
    const idx = workerSrc.indexOf('if (matureEntry && episode && !episode.ss.entry)');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 7400);
    expect(block).toContain('episode.entrySnapshot = buildMrEntrySnapshot');
  });

  // 12.12 follow-up #4, т.1 - directionConfirmationAtEntry: еднократен
  // snapshot на directionConfirmationShadow В МОМЕНТА на ENTRY - липсващото
  // звено за бъдещата калибрация (без него, стойността продължава да се
  // презаписва на всеки следващ тик, включително след ENTRY).
  it('structural - episode.directionConfirmationAtEntry се пише ЕДНОКРАТНО, веднага след entrySnapshot, копирайки ВЕЧЕ изчисления тоя тик directionConfirmationShadow', () => {
    const idx = workerSrc.indexOf('episode.entrySnapshot = buildMrEntrySnapshot({ result, mrEvent, mexcLivePrice, now });');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 1300);
    expect(block).toContain('if (!episode.directionConfirmationAtEntry && episode.directionConfirmationShadow) {');
    expect(block).toContain('episode.directionConfirmationAtEntry = episode.directionConfirmationShadow;');
  });

  it('structural - directionConfirmationShadow блокът (viz. oiPriceCrossShadow съседа) предхожда ENTRY блока в СЪЩАТА processMrPoolMember функция - "вече преизчислен тоя тик" предположението е вярно', () => {
    const fnIdx = workerSrc.indexOf('async function processMrPoolMember(');
    const shadowIdx = workerSrc.indexOf('episode.directionConfirmationShadow = { ...confirmation, phase, structureBreak5m, counterStructureBreak5m, at: now };', fnIdx);
    const entryIdx = workerSrc.indexOf('episode.directionConfirmationAtEntry = episode.directionConfirmationShadow;', fnIdx);
    expect(shadowIdx).toBeGreaterThan(fnIdx);
    expect(entryIdx).toBeGreaterThan(shadowIdx);
  });
});

describe('POC lookback разкриване в известието (2026-12-06, т.3 от директивата) - показваме периода, не измисляме възраст на конкретния bucket', () => {
  it('структурно - TP от vp_poc_target/hvn_magnet носи реда с прозореца (MR_VOLUME_PROFILE_LOOKBACK_DAYS=30)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 39600); // 19.12.2026 MR MAP wiring + 20.12.2026 SHADOW queue-stage сигнал + 29.12.2026 Етап I.3 structureBreak5m изтласкаха разстоянието допълнително + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) - margin
    expect(block).toContain("experimental.primaryTpSource === 'vp_poc_target' || experimental.primaryTpSource === 'hvn_magnet'");
    expect(block).toContain('TP база: исторически обемен профил');
    expect(block).toContain('${MR_VOLUME_PROFILE_LOOKBACK_DAYS}');
  });
  it('MR_VOLUME_PROFILE_LOOKBACK_DAYS=30, реюзва СЪЩИЯ прозорец, който вече захранва buildVolumeProfile', () => {
    expect(MR_VOLUME_PROFILE_LOOKBACK_DAYS).toBe(30);
    expect(workerSrc).toContain('buildVolumeProfile(c1dClosed.slice(-MR_VOLUME_PROFILE_LOOKBACK_DAYS))');
  });
});

// ПЪЛНА ПРОСЛЕДИМОСТ, И ДВАТА КАНАЛА (12.12.2026, т.3 от спешния списък -
// "начало на импулса, засичане, анализ, потвърждение или конкретна причина
// за отпадане") - buildMrLifecycleTrace/buildDiscoveryLifecycleTrace са
// ЧИСТИ проекционни функции (нулево ново изчисление/fetch), виж /lifecycle-trace
// ендпойнта по-долу.
describe('buildMrLifecycleTrace (12.12.2026, т.3 - "пълна проследимост")', () => {
  it('хронологично подредени събития от mr.*/ss.*/localImpulseDetected/duplicateSymbolEntrySuppressed/exitedAt', () => {
    const episode = {
      id: 'ev-1', symbol: 'THEUSDT', status: 'mature',
      mr: { first_sign: 100, detected: 101, sent: 102, price: 1, score: 5 },
      ss: {
        received: 102500, first_analysis: 103000,
        setup: { at: 104000, direction: 'long', mode: 'mean_reversion' },
        armed: { at: 105000, direction: 'long', mode: 'mean_reversion' },
        entry: { at: 106000, direction: 'long', price: 1.05, mode: 'mean_reversion' },
        signal_sent: 106100,
      },
      localImpulseDetected: { direction: 'long', movePct: 6.1, impulseStartAt: 101500, detectedAt: 102900, lastPrice: 1.04 },
      exitedAt: null, exitReason: null,
    };
    const trace = buildMrLifecycleTrace(episode);
    expect(trace).toEqual({
      id: 'ev-1', symbol: 'THEUSDT', channel: 'mr', status: 'mature',
      events: [
        { stage: 'mr_first_sign', at: 100000 },
        { stage: 'mr_detected', at: 101000 },
        { stage: 'mr_sent', at: 102000 },
        { stage: 'ss_received', at: 102500 },
        { stage: 'local_impulse_detected', at: 102900, impulseStartAt: 101500, direction: 'long', movePct: 6.1 },
        { stage: 'ss_first_analysis', at: 103000 },
        { stage: 'ss_setup', at: 104000, direction: 'long', mode: 'mean_reversion' },
        { stage: 'ss_armed', at: 105000, direction: 'long', mode: 'mean_reversion' },
        { stage: 'ss_entry', at: 106000, direction: 'long', price: 1.05, mode: 'mean_reversion' },
        { stage: 'signal_sent', at: 106100 },
      ],
    });
  });
  it('липсващи полета (все още queued, преди SETUP) - само ss_received присъства, НЕ се фабрикуват липсващи етапи', () => {
    const episode = { id: 'ev-2', symbol: 'QUEUEDUSDT', status: 'queued', mr: {}, ss: { received: 1000 } };
    const trace = buildMrLifecycleTrace(episode);
    expect(trace.events).toEqual([{ stage: 'ss_received', at: 1000 }]);
  });
  it('duplicateSymbolEntrySuppressed/exitedAt-exitReason се включват, когато присъстват', () => {
    const episode = {
      id: 'ev-3', symbol: 'STRKUSDT', status: 'mature', mr: {}, ss: { received: 1000 },
      duplicateSymbolEntrySuppressed: { at: 2000, duplicateOfId: 'ev-other' },
      exitedAt: 3000, exitReason: 'weak_streak',
    };
    const trace = buildMrLifecycleTrace(episode);
    expect(trace.events).toContainEqual({ stage: 'duplicate_symbol_suppressed', at: 2000, duplicateOfId: 'ev-other' });
    expect(trace.events).toContainEqual({ stage: 'exited', at: 3000, exitReason: 'weak_streak' });
  });
});

describe('buildDiscoveryLifecycleTrace (12.12.2026, т.3 - "пълна проследимост", Discovery канал)', () => {
  it('хронологично подредени събития от wakeup/discovery/setup/armed/entry/exitedAt', () => {
    const episode = {
      symbol: 'EIGENUSDT', status: 'entry_pending_outcome', enteredAt: 1000,
      wakeup: { at: 900, direction: 'short', score: 7 },
      discovery: { at: 1000, direction: 'short', activityScore: 8 },
      setup: { at: 1100, direction: 'short' },
      armed: { at: 1200, direction: 'short' },
      entry: { at: 1300, direction: 'short', price: 2.5 },
    };
    const trace = buildDiscoveryLifecycleTrace(episode);
    expect(trace).toEqual({
      symbol: 'EIGENUSDT', channel: 'discovery', enteredAt: 1000, status: 'entry_pending_outcome',
      events: [
        { stage: 'wakeup', at: 900, direction: 'short', score: 7 },
        { stage: 'discovery', at: 1000, direction: 'short', activityScore: 8 },
        { stage: 'setup', at: 1100, direction: 'short' },
        { stage: 'armed', at: 1200, direction: 'short' },
        { stage: 'entry', at: 1300, direction: 'short', price: 2.5 },
      ],
    });
  });
  it('член без wakeup (влязъл директно в pool-а) - липсва wakeup стъпка, без фабрикуване', () => {
    const episode = { symbol: 'NOWAKEUSDT', status: 'discovery', enteredAt: 500, discovery: { at: 500, direction: 'long', activityScore: 3 } };
    const trace = buildDiscoveryLifecycleTrace(episode);
    expect(trace.events).toEqual([{ stage: 'discovery', at: 500, direction: 'long', activityScore: 3 }]);
  });
});

describe('GET /lifecycle-trace (12.12.2026, т.3 - диагностичен ендпойнт, и двата канала)', () => {
  async function req(url) { return new Request(url); }
  it('липсващ/грешен token -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(await req('https://w.mock/lifecycle-trace?symbol=THEUSDT&token=wrong'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('липсващ ?symbol -> 400', async () => {
    const kv = makeKv();
    const res = await worker.fetch(await req('https://w.mock/lifecycle-trace?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(400);
  });
  it('валиден token+symbol - връща {symbol, mr:[...], discovery:[...]}, комбинирайки mrepisode: (по symbol index) и discoveryepisode: (по prefix)', async () => {
    const mrEpisode = {
      id: 'mr-ev-1', symbol: 'THEUSDT', status: 'mature', mr: { first_sign: 100 },
      ss: { received: 100500, entry: { at: 102000, direction: 'long', price: 1.1, mode: 'mean_reversion' } },
    };
    const discEpisode = {
      symbol: 'THEUSDT', status: 'discovery', enteredAt: 200000,
      discovery: { at: 200000, direction: 'long', activityScore: 5 },
    };
    const kv = makeKv({
      'mrepisode:mr-ev-1': JSON.stringify(mrEpisode),
      'mrsymidx:THEUSDT': JSON.stringify(['mr-ev-1']),
      [`discoveryepisode:THEUSDT:200000`]: JSON.stringify(discEpisode),
    });
    const res = await worker.fetch(await req('https://w.mock/lifecycle-trace?symbol=theusdt&token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.symbol).toBe('THEUSDT'); // uppercase нормализиран
    expect(body.mr).toHaveLength(1);
    expect(body.mr[0].id).toBe('mr-ev-1');
    expect(body.mr[0].events.find(e => e.stage === 'ss_entry').price).toBe(1.1);
    expect(body.discovery).toHaveLength(1);
    expect(body.discovery[0].symbol).toBe('THEUSDT');
    expect(body.discovery[0].events[0].stage).toBe('discovery');
  });
  it('символ без никакви записи в нито един канал -> {symbol, mr:[], discovery:[]}, не 404/грешка', async () => {
    const kv = makeKv();
    const res = await worker.fetch(await req('https://w.mock/lifecycle-trace?symbol=NOTHINGUSDT&token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ symbol: 'NOTHINGUSDT', mr: [], discovery: [] });
  });
});
