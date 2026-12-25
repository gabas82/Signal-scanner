// АРХИВ ЗА ПЪЛНОТО 24Ч НАБЛЮДЕНИЕ (находка №11а, одобрено от собственика
// 25.12.2026 - точен текст "1 запис на 5-минутен цикъл, с TTL 72 часа, за
// да останат данните достъпни и след края на 24-часовото наблюдение...
// Записвай всички разглеждани кандидати, включително тези, пропуснати
// заради капацитет. Добави timestamp, версия, цена, посока, score,
// критерии, състояние в опашката/пула, ENTRY решение и точна причина за
// отказ, когато са известни... Липсващ цикъл или непълни данни да са
// видими в отчета."). Покрива:
// (1) ЕДИН KV write/цикъл (не по кандидат) - виж runMrFastLook.
// (2) skipped_batch_capacity кандидати влизат в архива (досега изчезваха).
// (3) Честна null пропагация - никога фабрикувани полета.
// (4) queueState от вече съществуващото candidate.active (без ново поле).
// (5) buildMrFastLookArchiveDecision - честен приоритет earlyEntry > queueShadowSignal > earlyEntryGateMiss > null.
// (6) GET /mr-fastlook-archive - bulk bucket read, явни "липсващи цикли" (gaps), не мълчаливо пропускане.
import { describe, it, expect, afterEach } from 'vitest';
import worker, {
  MR_FASTLOOK_MAX_BATCH, MR_FASTLOOK_ARCHIVE_VERSION, MR_FASTLOOK_ARCHIVE_TTL_SEC,
  mrFastLookArchiveKey, mrFastLookArchiveQueueState, buildMrFastLookArchiveDecision,
  runMrFastLook,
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

describe('(C) runMrFastLook - архивен запис, ЕДИН per цикъл (не per кандидат)', () => {
  it('нормална партида (3 кандидата) -> ЕДИН mrfastlookarchive:{bucket} запис, не 3', async () => {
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
    const archiveKeys = [...kv.m.keys()].filter(k => k.startsWith('mrfastlookarchive:'));
    expect(archiveKeys).toHaveLength(1);
    expect(archiveKeys[0]).toBe(mrFastLookArchiveKey(Math.floor(now / 300000)));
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

  it('записът носи v/at/cycleBucket/totalCandidates/kept/skippedCapacity коректно', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(5)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 3_000_000;
    const cands = Array.from({ length: 30 }, (_, i) => candidate({ id: `b-${i}`, symbol: `SYM${i}USDT`, priority: i % 4 }));
    await runMrFastLook(env, cands, now);
    const bucket = Math.floor(now / 300000);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(bucket)));
    expect(rec.v).toBe(MR_FASTLOOK_ARCHIVE_VERSION);
    expect(rec.at).toBe(now);
    expect(rec.cycleBucket).toBe(bucket);
    expect(rec.totalCandidates).toBe(30);
    expect(rec.kept).toBe(MR_FASTLOOK_MAX_BATCH);
    expect(rec.skippedCapacity).toBe(5);
    expect(rec.items).toHaveLength(30);
  });

  it('ДВЕ независими извиквания в СЪЩИЯ 5-мин бъкет (webhook admitted + queued backstop) -> МЕРДЖ, не презапис - и двата набора items оцеляват', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 11_000_000;
    // Първо извикване (симулира webhook admitted пътя) - 1 кандидат.
    await runMrFastLook(env, [candidate({ id: 'call1-a', symbol: 'AAAUSDT' })], now);
    // Второ извикване, СЪЩИЯТ бъкет (симулира queued backstop на 5-мин cron
    // тика, паднал в същия 300000ms прозорец) - 2 РАЗЛИЧНИ кандидата.
    await runMrFastLook(env, [
      candidate({ id: 'call2-b', symbol: 'BBBUSDT' }),
      candidate({ id: 'call2-c', symbol: 'CCCUSDT' }),
    ], now + 1234);
    const archiveKeys = [...kv.m.keys()].filter(k => k.startsWith('mrfastlookarchive:'));
    expect(archiveKeys).toHaveLength(1); // пак ЕДИН KV ключ (същия бъкет), не 2
    const rec = JSON.parse(kv.m.get(archiveKeys[0]));
    const ids = rec.items.map(it => it.id).sort();
    expect(ids).toEqual(['call1-a', 'call2-b', 'call2-c']); // НИТО ЕДИН изгубен
    expect(rec.totalCandidates).toBe(3);
    expect(rec.kept).toBe(3);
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
    const cands = Array.from({ length: 26 }, (_, i) => candidate({ id: `c-${i}`, symbol: `SYM${i}USDT`, priority: i, lastPrice: 50 + i, active: false }));
    await runMrFastLook(env, cands, now);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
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
    await runMrFastLook(env, [candidate({ id: 'ok-1', active: true })], now);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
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
    await runMrFastLook(env, [candidate({ id: 'nd-1' })], now);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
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
    await runMrFastLook(env, [candidate({ id: 'to-1' })], now);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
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
    await runMrFastLook(env, [candidate({ id: 'err-1' })], now);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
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
    const onCandidateData = async () => ({ direction: 'long', entryDecision: 'live_entry', rejectReason: null });
    await runMrFastLook(env, [candidate({ id: 'enr-1' })], now, onCandidateData);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
    const item = rec.items.find(it => it.id === 'enr-1');
    expect(item.direction).toBe('long');
    expect(item.entryDecision).toBe('live_entry');
  });

  it('без callback (admitted пътя) -> direction/entryDecision честно null, не фабрикувани', async () => {
    const kv = makeKv();
    globalThis.fetch = async () => new Response(JSON.stringify(binanceKline(20)), { status: 200 });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 'tok' };
    const now = 9_500_000;
    await runMrFastLook(env, [candidate({ id: 'noenr-1', active: false })], now);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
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
    const onCandidateData = async () => { throw new Error('boom'); };
    const summary = await runMrFastLook(env, [candidate({ id: 'throw-1' })], now, onCandidateData);
    expect(summary.ok).toBe(1);
    const rec = JSON.parse(kv.m.get(mrFastLookArchiveKey(Math.floor(now / 300000))));
    const item = rec.items.find(it => it.id === 'throw-1');
    expect(item.direction).toBeNull();
    expect(item.entryDecision).toBeNull();
  });
});

describe('(F) GET /mr-fastlook-archive - bulk bucket read, явни липсващи цикли (gaps), никога мълчаливо пропускане', () => {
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
      [mrFastLookArchiveKey(bucketA)]: JSON.stringify({
        v: 1, at: atA, cycleBucket: bucketA, totalCandidates: 1, kept: 1, skippedCapacity: 0,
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
  });
});
