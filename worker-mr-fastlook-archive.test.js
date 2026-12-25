// АРХИВ ЗА ПЪЛНОТО 24Ч НАБЛЮДЕНИЕ (находка №11а, одобрено от собственика
// 25.12.2026 - "1 запис на 5-минутен цикъл, с TTL 72 часа... Записвай
// всички разглеждани кандидати, включително тези, пропуснати заради
// капацитет. Добави timestamp, версия, цена, посока, score, критерии,
// състояние в опашката/пула, ENTRY решение и точна причина за отказ,
// когато са известни... Липсващ цикъл или непълни данни да са видими в
// отчета."; ПРЕРАБОТЕНО 26.12.2026 - "GET→merge→PUT в един KV ключ не е
// атомарно. При едновременен webhook и cron единият запис може да се
// загуби. Предпочитам отделен уникален архивен ключ за всяко извикване, с
// обединяване при четене по 5-минутен интервал и TTL 72ч. Запази точния
// час на всеки опит. Различавай празен цикъл от липсващ цикъл. Провери с
// паралелен тест, че няма загубени записи."). Покрива:
// (1) ВСЯКО извикване на runMrFastLook пише на СВОЙ уникален ключ - нулев
//     read преди write, нулев race, дори при ИСТИНСКИ едновременни извиквания.
// (2) skipped_batch_capacity кандидати влизат в архива (досега изчезваха).
// (3) Честна null пропагация - никога фабрикувани полета.
// (4) queueState от вече съществуващото candidate.active (без ново поле).
// (5) buildMrFastLookArchiveDecision - честен приоритет earlyEntry > queueShadowSignal > earlyEntryGateMiss > null.
// (6) writeMrFastLookArchiveHeartbeat/runMrFastLookBackstopForPool - heartbeat ВИНАГИ, независимо от candidateCount.
// (7) GET /mr-fastlook-archive - list+обединяване по бъкет, явни gaps (нито ключ) vs emptyCycle (heartbeat, 0 кандидата).
// (8) ПАРАЛЕЛЕН тест (Promise.all, не последователен await) - доказва нулева загуба.
import { describe, it, expect, afterEach } from 'vitest';
import worker, {
  MR_FASTLOOK_MAX_BATCH, MR_FASTLOOK_ARCHIVE_VERSION, MR_FASTLOOK_ARCHIVE_TTL_SEC,
  mrFastLookArchiveKey, mrFastLookArchiveQueueState, buildMrFastLookArchiveDecision,
  writeMrFastLookArchiveHeartbeat, listMrFastLookArchiveKeysInRange, aggregateMrFastLookArchiveBucket,
  runMrFastLook, runMrFastLookBackstopForPool,
} from './worker/worker.js';

const realFetch = globalThis.fetch;
const realNow = Date.now;
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  const putCalls = [];
  return {
    m, putCalls,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v, options) => { m.set(k, v); putCalls.push({ key: k, value: v, options: options ?? null }); },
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

function binanceKline(n, startPrice = 100, stepPct = 0) {
  return Array.from({ length: n }, (_, i) => {
    const close = startPrice * (1 + (stepPct * i) / 100);
    return [1700000000000 + i * 300000, String(close * 0.999), String(close * 1.001), String(close * 0.998), String(close), '10', 1700000300000, '1000'];
  });
}

function candidate(overrides = {}) {
  return { id: 'cand-1', symbol: 'COMPUSDT', priority: 2, kind: 'anomaly', enteredAt: 1000, lastPrice: 100, active: false, ...overrides };
}

function archiveKeysForBucket(kv, bucket) {
  return [...kv.m.keys()].filter(k => k.startsWith(`mrfastlookarchive:${bucket}:`));
}

function archiveRecordsForBucket(kv, bucket) {
  return archiveKeysForBucket(kv, bucket).map(k => JSON.parse(kv.m.get(k)));
}

describe('(A) mrFastLookArchiveQueueState - честно derived от c.active, никога фабрикуван', () => {
  it('active:true -> "active"', () => {
    expect(mrFastLookArchiveQueueState({ active: true })).toBe('active');
  });
  it('active:false -> "queued"', () => {
    expect(mrFastLookArchiveQueueState({ active: false })).toBe('queued');
  });
  it('без active поле изобщо -> null (не предполага)', () => {
    expect(mrFastLookArchiveQueueState({})).toBeNull();
    expect(mrFastLookArchiveQueueState(null)).toBeNull();
  });
});

describe('(B) buildMrFastLookArchiveDecision - приоритет earlyEntry > queueShadowSignal > earlyEntryGateMiss > null', () => {
  it('episode.earlyEntry присъства -> live_entry, посоката от самия earlyEntry', () => {
    const d = buildMrFastLookArchiveDecision({ earlyEntry: { direction: 'long' }, queueShadowSignal: { direction: 'short' } });
    expect(d).toEqual({ direction: 'long', entryDecision: 'live_entry', rejectReason: null });
  });
  it('само queueShadowSignal -> shadow_only, rejectReason от earlyEntryGateMiss ако има', () => {
    const d = buildMrFastLookArchiveDecision({ queueShadowSignal: { direction: 'short' }, earlyEntryGateMiss: { reason: 'max_chase_exceeded' } });
    expect(d).toEqual({ direction: 'short', entryDecision: 'shadow_only', rejectReason: 'max_chase_exceeded' });
  });
  it('само earlyEntryGateMiss -> no_signal, с честна direction/reason от него', () => {
    const d = buildMrFastLookArchiveDecision({ earlyEntryGateMiss: { direction: 'long', reason: 'gate_unavailable' } });
    expect(d).toEqual({ direction: 'long', entryDecision: 'no_signal', rejectReason: 'gate_unavailable' });
  });
  it('нищо населено -> no_signal, направление/причина честно null (не фабрикувани)', () => {
    const d = buildMrFastLookArchiveDecision({});
    expect(d).toEqual({ direction: null, entryDecision: 'no_signal', rejectReason: null });
  });
  it('null episode -> null (никога хвърля)', () => {
    expect(buildMrFastLookArchiveDecision(null)).toBeNull();
  });
});

describe('(C) runMrFastLook - архивен запис, УНИКАЛЕН ключ ЗА ТОВА извикване', () => {
  it('нормална партида (3 кандидата) -> ЕДИН mrfastlookarchive:{bucket}:{callId} запис за тая партида', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 1_000_000;
    const cands = [
      candidate({ id: 'a1', symbol: 'COMPUSDT' }),
      candidate({ id: 'a2', symbol: 'ESPORTSUSDT' }),
      candidate({ id: 'a3', symbol: 'COMPUSDT' }), // същия символ - dedup, пак 1 архивен запис
    ];
    await runMrFastLook(env, cands, now);
    const bucket = Math.floor(now / 300000);
    const keys = archiveKeysForBucket(kv, bucket);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^${mrFastLookArchiveKey(bucket, '')}`));
  });

  it('TTL точно 72 часа (MR_FASTLOOK_ARCHIVE_TTL_SEC), подадено като expirationTtl на put', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    await runMrFastLook(env, [candidate()], 2_000_000);
    expect(MR_FASTLOOK_ARCHIVE_TTL_SEC).toBe(72 * 3600);
    const archivePut = kv.putCalls.find(c => c.key.startsWith('mrfastlookarchive:'));
    expect(archivePut.options).toEqual({ expirationTtl: 72 * 3600 });
  });

  it('записът носи v/at/cycleBucket/callId/totalCandidates/kept/skippedCapacity коректно', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 3_000_000;
    const cands = Array.from({ length: 30 }, (_, i) => candidate({ id: `b-${i}`, symbol: `SYM${i}USDT`, priority: i % 4 }));
    await runMrFastLook(env, cands, now);
    const bucket = Math.floor(now / 300000);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    expect(rec.v).toBe(MR_FASTLOOK_ARCHIVE_VERSION);
    expect(rec.at).toBe(now);
    expect(rec.cycleBucket).toBe(bucket);
    expect(typeof rec.callId).toBe('string');
    expect(rec.totalCandidates).toBe(30);
    expect(rec.kept).toBe(MR_FASTLOOK_MAX_BATCH);
    expect(rec.skippedCapacity).toBe(5);
    expect(rec.items).toHaveLength(30);
  });

  it('ДВЕ ПОСЛЕДОВАТЕЛНИ извиквания в СЪЩИЯ 5-мин бъкет (webhook admitted + queued backstop) -> ДВА НЕЗАВИСИМИ ключа, нито един изгубен запис', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 11_000_000;
    const bucket = Math.floor(now / 300000);
    await runMrFastLook(env, [candidate({ id: 'call1-a', symbol: 'AAAUSDT' })], now);
    await runMrFastLook(env, [
      candidate({ id: 'call2-b', symbol: 'BBBUSDT' }),
      candidate({ id: 'call2-c', symbol: 'CCCUSDT' }),
    ], now + 1234);
    const recs = archiveRecordsForBucket(kv, bucket);
    expect(recs).toHaveLength(2); // ДВА НЕЗАВИСИМИ ключа за СЪЩИЯ бъкет, не 1 мерджнат
    const ids = recs.flatMap(r => r.items.map(it => it.id)).sort();
    expect(ids).toEqual(['call1-a', 'call2-b', 'call2-c']); // НИТО ЕДИН изгубен
  });

  it('без env.ALERT_STATE -> не хвърля, няма архивен запис (вече няма КЪДЕ да пише)', async () => {
    const s = await runMrFastLook({}, [candidate()], 1000);
    expect(s.processed).toBe(1);
  });

  it('празен candidates масив -> няма архивен запис изобщо (summary ранно връщане, виж guard-а в runMrFastLook)', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runMrFastLook(env, [], 1000);
    expect([...kv.m.keys()]).toHaveLength(0);
  });
});

describe('(D) runMrFastLook - архивни items по статус, честни null полета', () => {
  it('skipped_batch_capacity -> rejectReason="batch_capacity", price от lastPrice, criteria null, direction null', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 4_000_000;
    const bucket = Math.floor(now / 300000);
    const cands = Array.from({ length: 26 }, (_, i) => candidate({ id: `c-${i}`, symbol: `SYM${i}USDT`, priority: i, lastPrice: 50 + i, active: false }));
    await runMrFastLook(env, cands, now);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const skippedItems = rec.items.filter(it => it.status === 'skipped_batch_capacity');
    expect(skippedItems).toHaveLength(1); // 26 кандидата, MAX_BATCH=25 -> точно 1 пропуснат (най-нисък приоритет)
    const item = skippedItems[0];
    expect(item.rejectReason).toBe('batch_capacity');
    expect(item.criteria).toBeNull();
    expect(item.direction).toBeNull();
    expect(item.entryDecision).toBeNull();
    expect(item.queueState).toBe('queued');
    expect(item.price).toBe(50 + 25); // последният (priority=25) е пропуснатият
    expect(item.score).toBe(25);
  });

  it('status ok -> criteria населена от shared metrics, rejectReason null, queueState "active" когато c.active:true', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 5_000_000;
    const bucket = Math.floor(now / 300000);
    await runMrFastLook(env, [candidate({ id: 'ok-1', active: true })], now);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const item = rec.items.find(it => it.id === 'ok-1');
    expect(item.status).toBe('ok');
    expect(item.rejectReason).toBeNull();
    expect(item.queueState).toBe('active');
    expect(item.criteria).toEqual(expect.objectContaining({
      squeeze: expect.any(Boolean), dumpSqueeze: expect.any(Boolean),
    }));
    expect(item.price).not.toBeNull();
  });

  it('status no_data (0 използваеми свещи) -> criteria null, rejectReason "no_data"', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify([]), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 6_000_000;
    const bucket = Math.floor(now / 300000);
    await runMrFastLook(env, [candidate({ id: 'nd-1' })], now);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const item = rec.items.find(it => it.id === 'nd-1');
    expect(item.status).toBe('no_data');
    expect(item.criteria).toBeNull();
    expect(item.rejectReason).toBe('no_data');
  });

  it('status timeout -> rejectReason="timeout", criteria null', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => { const e = new Error('aborted - timeout'); throw e; };
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 7_000_000;
    const bucket = Math.floor(now / 300000);
    await runMrFastLook(env, [candidate({ id: 'to-1' })], now);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const item = rec.items.find(it => it.id === 'to-1');
    expect(item.status).toBe('timeout');
    expect(item.rejectReason).toBe('timeout');
    expect(item.criteria).toBeNull();
  });

  it('status error (не timeout) -> rejectReason носи честно пресечения error текст', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => { throw new Error('connection refused by remote host'); };
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 8_000_000;
    const bucket = Math.floor(now / 300000);
    await runMrFastLook(env, [candidate({ id: 'err-1' })], now);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const item = rec.items.find(it => it.id === 'err-1');
    expect(item.status).toBe('error');
    expect(item.rejectReason).toContain('всички 3 източника провалени');
  });
});

describe('(E) runMrFastLook - onCandidateData enrichment (direction/entryDecision/rejectReason) се прехвърля в архива', () => {
  it('callback връща {direction,entryDecision,rejectReason} -> archiveItem ги носи', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 9_000_000;
    const bucket = Math.floor(now / 300000);
    const onCandidateData = async () => ({ direction: 'long', entryDecision: 'live_entry', rejectReason: null });
    await runMrFastLook(env, [candidate({ id: 'enr-1' })], now, onCandidateData);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const item = rec.items.find(it => it.id === 'enr-1');
    expect(item.direction).toBe('long');
    expect(item.entryDecision).toBe('live_entry');
  });

  it('без callback (admitted пътя) -> direction/entryDecision честно null, не фабрикувани', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 9_500_000;
    const bucket = Math.floor(now / 300000);
    await runMrFastLook(env, [candidate({ id: 'noenr-1', active: false })], now);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const item = rec.items.find(it => it.id === 'noenr-1');
    expect(item.direction).toBeNull();
    expect(item.entryDecision).toBeNull();
    expect(item.queueState).toBe('queued'); // c.active:false -> честно "queued", без да твърди повече
  });

  it('callback хвърля -> не чупи FastLook записа нито архива, enrichment остава null', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 9_750_000;
    const bucket = Math.floor(now / 300000);
    const onCandidateData = async () => { throw new Error('boom'); };
    const summary = await runMrFastLook(env, [candidate({ id: 'throw-1' })], now, onCandidateData);
    expect(summary.ok).toBe(1);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    const item = rec.items.find(it => it.id === 'throw-1');
    expect(item.direction).toBeNull();
    expect(item.entryDecision).toBeNull();
  });
});

describe('(F) writeMrFastLookArchiveHeartbeat/runMrFastLookBackstopForPool - heartbeat ВИНАГИ, независимо от candidateCount', () => {
  it('writeMrFastLookArchiveHeartbeat директно -> heartbeat:true, candidateCount честно пренесен', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const now = 20_000_000;
    const bucket = Math.floor(now / 300000);
    await writeMrFastLookArchiveHeartbeat(env, now, 7);
    const [rec] = archiveRecordsForBucket(kv, bucket);
    expect(rec.heartbeat).toBe(true);
    expect(rec.source).toBe('cron_backstop');
    expect(rec.candidateCount).toBe(7);
    expect(rec.v).toBe(MR_FASTLOOK_ARCHIVE_VERSION);
  });

  it('без env.ALERT_STATE -> не хвърля, просто няма запис', async () => {
    await expect(writeMrFastLookArchiveHeartbeat({}, 1000, 0)).resolves.toBeUndefined();
  });

  it('runMrFastLookBackstopForPool с ПРАЗЕН пул -> heartbeat СЕ пише (candidateCount:0), ПРЕДИ фикса изобщо нямаше запис тук', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const now = 21_000_000;
    const bucket = Math.floor(now / 300000);
    const res = await runMrFastLookBackstopForPool(env, [], now);
    expect(res).toEqual({ scanned: 0, attempted: 0 });
    const recs = archiveRecordsForBucket(kv, bucket);
    expect(recs).toHaveLength(1);
    expect(recs[0].heartbeat).toBe(true);
    expect(recs[0].candidateCount).toBe(0);
  });

  it('runMrFastLookBackstopForPool с пул, но всички членове вече firstAnalysisPrice!=null -> heartbeat пак пише (0 needsFastLook), не само когато има нови', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    const now = 22_000_000;
    const bucket = Math.floor(now / 300000);
    const pool = [{ id: 'm1', symbol: 'AAAUSDT', firstAnalysisPrice: 10 }];
    await runMrFastLookBackstopForPool(env, pool, now);
    const recs = archiveRecordsForBucket(kv, bucket);
    expect(recs).toHaveLength(1);
    expect(recs[0].heartbeat).toBe(true);
    expect(recs[0].candidateCount).toBe(0);
  });
});

describe('(G) GET /mr-fastlook-archive - list+обединяване по бъкет, явни gaps vs emptyCycle, никога мълчаливо пропускане', () => {
  it('без token -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-fastlook-archive'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });

  it('since/until точно покриват 2 бъкета, единият липсва -> gaps носи точно липсващия, другия връща в records', async () => {
    const SPAN = 300000;
    const bucketA = 1000; // ще съществува
    const bucketB = 1001; // ще липсва - честно видим gap
    const atA = bucketA * SPAN;
    const kv = makeKv({
      [mrFastLookArchiveKey(bucketA, 'call-x')]: JSON.stringify({
        v: 2, at: atA, cycleBucket: bucketA, callId: 'call-x', totalCandidates: 1, kept: 1, skippedCapacity: 0,
        items: [{ id: 'x1', symbol: 'ABCUSDT', status: 'ok', price: 1.23, score: 2, direction: null, criteria: null, queueState: 'queued', entryDecision: null, rejectReason: null }],
      }),
    });
    const since = atA;
    const until = (bucketB + 1) * SPAN - 1; // покрива точно bucketA и bucketB, не повече
    const res = await worker.fetch(
      new Request(`https://w.mock/mr-fastlook-archive?token=main-secret&since=${since}&until=${until}`),
      { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' },
      { waitUntil() {} },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scannedBuckets).toBe(2);
    expect(body.recordsFound).toBe(1);
    expect(body.gapsCount).toBe(1);
    expect(body.gaps).toEqual([{ bucket: bucketB, expectedAt: bucketB * SPAN }]);
    expect(body.statusCounts.ok).toBe(1);
    expect(body.records[0].cycleBucket).toBe(bucketA);
    expect(body.records[0].emptyCycle).toBe(false);
    expect(body.records[0].calls).toEqual([{ at: atA, callId: 'call-x', heartbeat: false, candidateCount: 1 }]);
  });

  it('бъкет с heartbeat, но БЕЗ кандидати -> emptyCycle:true, РАЗЛИЧНО от gap (ключ намерен, просто нямало какво)', async () => {
    const SPAN = 300000;
    const bucket = 5000;
    const at = bucket * SPAN;
    const kv = makeKv({
      [mrFastLookArchiveKey(bucket, 'hb-1')]: JSON.stringify({
        v: 2, at, cycleBucket: bucket, callId: 'hb-1', heartbeat: true, source: 'cron_backstop', candidateCount: 0,
      }),
    });
    const res = await worker.fetch(
      new Request(`https://w.mock/mr-fastlook-archive?token=main-secret&since=${at}&until=${at}`),
      { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' },
      { waitUntil() {} },
    );
    const body = await res.json();
    expect(body.gapsCount).toBe(0); // НЕ gap - heartbeat-ът доказва, че цикълът е стигнал дотук
    expect(body.recordsFound).toBe(1);
    expect(body.emptyCycleCount).toBe(1);
    expect(body.records[0].emptyCycle).toBe(true);
    expect(body.records[0].items).toEqual([]);
  });

  it('бъкет с ДВА отделни ключа (webhook + cron heartbeat) -> обединени в ЕДИН records запис, и двата calls[] запазени', async () => {
    const SPAN = 300000;
    const bucket = 6000;
    const at1 = bucket * SPAN;
    const at2 = at1 + 1234;
    const kv = makeKv({
      [mrFastLookArchiveKey(bucket, 'call-webhook')]: JSON.stringify({
        v: 2, at: at1, cycleBucket: bucket, callId: 'call-webhook', totalCandidates: 1, kept: 1, skippedCapacity: 0,
        items: [{ id: 'w1', symbol: 'WWWUSDT', status: 'ok', price: 1, score: 1, direction: null, criteria: null, queueState: 'active', entryDecision: null, rejectReason: null }],
      }),
      [mrFastLookArchiveKey(bucket, 'call-cron-hb')]: JSON.stringify({
        v: 2, at: at2, cycleBucket: bucket, callId: 'call-cron-hb', heartbeat: true, source: 'cron_backstop', candidateCount: 0,
      }),
    });
    const res = await worker.fetch(
      new Request(`https://w.mock/mr-fastlook-archive?token=main-secret&since=${at1}&until=${at1}`),
      { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' },
      { waitUntil() {} },
    );
    const body = await res.json();
    expect(body.recordsFound).toBe(1); // ЕДИН обединен запис за бъкета, не 2
    expect(body.records[0].emptyCycle).toBe(false); // items присъства от webhook-а
    expect(body.records[0].items.map(it => it.id)).toEqual(['w1']);
    expect(body.records[0].calls).toHaveLength(2); // и двата опита запазени поотделно
    expect(body.records[0].calls.map(c => c.at).sort()).toEqual([at1, at2]);
  });

  it('нито един бъкет намерен -> records:[] и gaps покрива целия прозорец, не хвърля', async () => {
    const SPAN = 300000;
    const since = 2000 * SPAN;
    const until = 2002 * SPAN;
    const kv = makeKv();
    const res = await worker.fetch(
      new Request(`https://w.mock/mr-fastlook-archive?token=main-secret&since=${since}&until=${until}`),
      { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' },
      { waitUntil() {} },
    );
    const body = await res.json();
    expect(body.recordsFound).toBe(0);
    expect(body.gapsCount).toBe(body.scannedBuckets);
  });

  it('limit по-малък от обхвата -> truncatedByLimit:true, честно отрязва от най-стария край', async () => {
    const SPAN = 300000;
    const since = 3000 * SPAN;
    const until = 3010 * SPAN; // 11 бъкета
    const kv = makeKv();
    const res = await worker.fetch(
      new Request(`https://w.mock/mr-fastlook-archive?token=main-secret&since=${since}&until=${until}&limit=5`),
      { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' },
      { waitUntil() {} },
    );
    const body = await res.json();
    expect(body.truncatedByLimit).toBe(true);
    expect(body.scannedBuckets).toBe(5);
    expect(body.listTruncated).toBe(false); // KV scan-ът е под MAX_KEYS_SCANNED - само бъкет-лимитът отряза, не самия list()
  });

  it('listTruncated:true, когато KV namespace-ът реално надхвърля MAX_KEYS_SCANNED - честно disclosed в отговора', async () => {
    const SPAN = 300000;
    const baseBucket = 8000;
    const seed = {};
    for (let i = 0; i < 600; i++) seed[mrFastLookArchiveKey(baseBucket + i, `c${i}`)] = '{}';
    const kv = makeKv(seed);
    const res = await worker.fetch(
      new Request(`https://w.mock/mr-fastlook-archive?token=main-secret&since=${baseBucket * SPAN}&until=${(baseBucket + 599) * SPAN}`),
      { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' },
      { waitUntil() {} },
    );
    const body = await res.json();
    expect(body.listTruncated).toBe(true);
    expect(body.nextCursor).toBeTruthy();
    expect(body.unscannedCount).toBeGreaterThan(0); // бъкети над scanCompleteThroughBucket - "още непрочетено", НЕ gap
    expect(body.gaps.every(g => body.unscanned.indexOf(g.bucket) === -1)).toBe(true); // gaps и unscanned никога не се припокриват
  });

  it('четене на части през /mr-fastlook-archive endpoint-а - подаден обратно ?cursor= довършва прозореца без загуба', async () => {
    const SPAN = 300000;
    const baseBucket = 10000;
    const seed = {};
    for (let i = 0; i < 600; i++) seed[mrFastLookArchiveKey(baseBucket + i, `c${i}`)] = JSON.stringify({
      v: MR_FASTLOOK_ARCHIVE_VERSION, cycleBucket: baseBucket + i, at: (baseBucket + i) * SPAN, callId: `c${i}`,
      heartbeat: true, candidateCount: 0,
    });
    const kv = makeKv(seed);
    const url1 = `https://w.mock/mr-fastlook-archive?token=main-secret&since=${baseBucket * SPAN}&until=${(baseBucket + 599) * SPAN}&limit=600`;
    const res1 = await worker.fetch(new Request(url1), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' }, { waitUntil() {} });
    const body1 = await res1.json();
    expect(body1.listTruncated).toBe(true);
    expect(body1.unscannedCount).toBe(100); // 600 бъкета - 500 прочетени = 100 все още непрочетени

    const res2 = await worker.fetch(
      new Request(`${url1}&cursor=${encodeURIComponent(body1.nextCursor)}`),
      { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main-secret' }, { waitUntil() {} },
    );
    const body2 = await res2.json();
    expect(body2.listTruncated).toBe(false);
    // body2 само ДОВЪРШВА прозореца (10500-10599) - бъкетите 10000-10499 не
    // са пипнати ОТ ТОВА извикване (вече потвърдени от body1) - честно
    // unscanned-by-this-call, НЕ твърдим фалшива пълнота само защото ТАЗИ
    // страница вижда list_complete.
    expect(body2.unscannedCount).toBe(500);
    expect(body2.gapsCount).toBe(0);
    // обединени резултати от двете страници = всичките 600 бъкета, всеки точно веднъж, 0 gaps
    const combinedBuckets = new Set([...body1.records.map(r => r.cycleBucket), ...body2.records.map(r => r.cycleBucket)]);
    expect(combinedBuckets.size).toBe(600);
    expect(body1.gaps.length + body2.gaps.length).toBe(0);
  });
});

describe('(H) listMrFastLookArchiveKeysInRange/aggregateMrFastLookArchiveBucket - директни unit тестове', () => {
  it('listMrFastLookArchiveKeysInRange филтрира по бъкет диапазон, игнорира извън него', async () => {
    const kv = makeKv({
      [mrFastLookArchiveKey(100, 'a')]: '{}',
      [mrFastLookArchiveKey(101, 'b')]: '{}',
      [mrFastLookArchiveKey(999, 'c')]: '{}', // извън диапазона - НЕ трябва да влезе
    });
    const { keys, truncated } = await listMrFastLookArchiveKeysInRange({ ALERT_STATE: kv }, 100, 101);
    expect(keys.sort()).toEqual([mrFastLookArchiveKey(100, 'a'), mrFastLookArchiveKey(101, 'b')].sort());
    expect(truncated).toBe(false);
  });

  it('над MR_FASTLOOK_ARCHIVE_MAX_KEYS_SCANNED (500) реални ключа -> truncated:true, честно disclosed (не скрито "всичко е пълно")', async () => {
    const seed = {};
    for (let i = 0; i < 600; i++) seed[mrFastLookArchiveKey(7000 + i, `c${i}`)] = '{}';
    const kv = makeKv(seed);
    const { truncated, keys, nextCursor } = await listMrFastLookArchiveKeysInRange({ ALERT_STATE: kv }, 7000, 7599);
    expect(truncated).toBe(true);
    expect(keys.length).toBe(500);
    expect(nextCursor).toBeTruthy();
  });

  it('четене на части (собственик, 27.12.2026) - подаден обратно nextCursor продължава БЕЗ загуба/дублиране на ключове през 500-лимита', async () => {
    const seed = {};
    for (let i = 0; i < 600; i++) seed[mrFastLookArchiveKey(9000 + i, `c${i}`)] = '{}';
    const kv = makeKv(seed);
    const page1 = await listMrFastLookArchiveKeysInRange({ ALERT_STATE: kv }, 9000, 9599);
    expect(page1.truncated).toBe(true);
    const page2 = await listMrFastLookArchiveKeysInRange({ ALERT_STATE: kv }, 9000, 9599, page1.nextCursor);
    expect(page2.truncated).toBe(false); // втората страница стига до list_complete
    const allKeys = [...page1.keys, ...page2.keys].sort();
    const expected = Array.from({ length: 600 }, (_, i) => mrFastLookArchiveKey(9000 + i, `c${i}`)).sort();
    expect(allKeys).toEqual(expected); // нито един изгубен, нито един дублиран
  });

  it('aggregateMrFastLookArchiveBucket - сумира totals/items от МНОГО items-записи в бъкета', () => {
    const entries = [
      { at: 10, callId: 'c1', totalCandidates: 2, kept: 2, skippedCapacity: 0, items: [{ id: 'i1', status: 'ok' }, { id: 'i2', status: 'ok' }] },
      { at: 20, callId: 'c2', totalCandidates: 1, kept: 0, skippedCapacity: 1, items: [{ id: 'i3', status: 'skipped_batch_capacity' }] },
    ];
    const agg = aggregateMrFastLookArchiveBucket(42, entries);
    expect(agg.cycleBucket).toBe(42);
    expect(agg.totalCandidates).toBe(3);
    expect(agg.kept).toBe(2);
    expect(agg.skippedCapacity).toBe(1);
    expect(agg.items.map(i => i.id)).toEqual(['i1', 'i2', 'i3']);
    expect(agg.emptyCycle).toBe(false);
    expect(agg.calls).toHaveLength(2);
  });

  it('aggregateMrFastLookArchiveBucket - само heartbeat записи (0 items) -> emptyCycle:true', () => {
    const entries = [{ at: 10, callId: 'hb', heartbeat: true, candidateCount: 0 }];
    const agg = aggregateMrFastLookArchiveBucket(42, entries);
    expect(agg.emptyCycle).toBe(true);
    expect(agg.items).toEqual([]);
    expect(agg.totalCandidates).toBe(0);
  });
});

describe('(I) ПАРАЛЕЛЕН тест (собственик, 26.12.2026) - ДВЕ ИСТИНСКИ едновременни извиквания в СЪЩИЯ бъкет, нулева загуба', () => {
  it('Promise.all([runMrFastLook(...), runMrFastLook(...)]) в СЪЩИЯ бъкет -> и двата archiveItems наборa оцеляват непокътнати', async () => {
    const kv = makeKv();
    // Изкуствено бавен fetch (setTimeout 0) - гарантира, че ДВЕТЕ извиквания
    // реално се ПРЕПЛИТАТ (interleave) по време, не просто "последователни
    // await-и, изпълнени бързо" - точно сценарият, който би счупил стария
    // GET->merge->PUT дизайн (и двете четат "старо" състояние ПРЕДИ нито
    // едно да е писало).
    globalThis.fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    };
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 50_000_000;
    const bucket = Math.floor(now / 300000);
    const callA = runMrFastLook(env, [
      candidate({ id: 'par-a1', symbol: 'PARAUSDT' }),
      candidate({ id: 'par-a2', symbol: 'PARBUSDT' }),
    ], now);
    const callB = runMrFastLook(env, [
      candidate({ id: 'par-b1', symbol: 'PARCUSDT' }),
      candidate({ id: 'par-b2', symbol: 'PARDUSDT' }),
      candidate({ id: 'par-b3', symbol: 'PAREUSDT' }),
    ], now + 1);
    await Promise.all([callA, callB]);

    const recs = archiveRecordsForBucket(kv, bucket);
    expect(recs).toHaveLength(2); // два НЕЗАВИСИМИ ключа, нулев конфликт
    const allIds = recs.flatMap(r => r.items.map(it => it.id)).sort();
    expect(allIds).toEqual(['par-a1', 'par-a2', 'par-b1', 'par-b2', 'par-b3']); // НИТО ЕДИН изгубен
  });

  it('10 ПАРАЛЕЛНИ извиквания в СЪЩИЯ бъкет (симулира множество едновременни webhook-а) -> всичките 10 archiveItems набора оцеляват', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 2));
      return new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    };
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 60_000_000;
    const bucket = Math.floor(now / 300000);
    const calls = Array.from({ length: 10 }, (_, i) =>
      runMrFastLook(env, [candidate({ id: `multi-${i}`, symbol: `MULTI${i}USDT` })], now + i)
    );
    await Promise.all(calls);

    const recs = archiveRecordsForBucket(kv, bucket);
    expect(recs).toHaveLength(10); // 10 НЕЗАВИСИМИ ключа, нулев race
    const allIds = recs.flatMap(r => r.items.map(it => it.id)).sort();
    expect(allIds).toEqual(Array.from({ length: 10 }, (_, i) => `multi-${i}`).sort());
  });
});
