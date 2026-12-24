// ПРЕДИ ОКОНЧАТЕЛЕН DEPLOY (24.12.2026, собственик - "Преди окончателния
// DEPLOY потвърди: батч от 39+ събития се обработва надеждно под 10
// секунди; няма загубени KV записи, дублирани епизоди или конфликти при
// паралелната обработка"). Тук симулираме РЕАЛИСТИЧНА Cloudflare KV
// латентност (всяка get/put операция добавя закъснение) и измерваме
// ДЕЙСТВИТЕЛНО изминало стенно време (performance.now(), НЕ мокнат Date.now)
// за batch в реалистичен Migration Radar мащаб (виж runs.txt - 16-39
// необработени събития на час).
import { describe, it, expect, afterEach } from 'vitest';
import worker, { mrPoolPendingKey } from './worker/worker.js';

// ctx.waitUntil-ваната фонова admitMrCandidatesAndAnalyze (вика реална MEXC
// klines заявка за всеки новоприет член) тече извън самия await на
// worker.fetch() по-долу (fire-and-forget) - без мок тук би направила
// НЕИСКАНИ реални мрежови заявки по време на тест (виж established
// прецедента в worker-mr-integration.test.js:851). Връщаме бърз 503 mock,
// catch-нат вътрешно от processMrPoolMember - не влияе на измерваното време.
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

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

const SECRET = 'webhook-secret';
async function signedRequest(body) {
  const now = Date.now();
  const tsSec = Math.floor(now / 1000);
  const rawBody = JSON.stringify(body);
  const sig = await hmacHex(SECRET, `${tsSec}.${rawBody}`);
  return new Request('https://w.mock/mr-candidate', {
    method: 'POST', body: rawBody,
    headers: { 'X-MR-Timestamp': String(tsSec), 'X-MR-Signature': sig, 'Content-Type': 'application/json' },
  });
}

// Реалистична (консервативно висока) Cloudflare KV латентност на операция -
// реалните edge get/put обикновено са значително под 80ms; нарочно
// надценяваме, за да е доказателството консервативно, не оптимистично.
const KV_LATENCY_MS = 80;
function makeLatentKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  const delay = () => new Promise(r => setTimeout(r, KV_LATENCY_MS));
  return {
    m,
    get: async (k) => { await delay(); return m.has(k) ? m.get(k) : null; },
    put: async (k, v) => { await delay(); m.set(k, v); },
    delete: async (k) => { await delay(); m.delete(k); },
    list: async ({ prefix = '', cursor, limit = 1000 } = {}) => {
      await delay();
      const allKeys = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = cursor ? parseInt(cursor, 10) : 0;
      const page = allKeys.slice(start, start + limit);
      const nextStart = start + limit;
      const list_complete = nextStart >= allKeys.length;
      return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(nextStart) };
    },
  };
}

function distinctSymbolBatch(n) {
  const events = [];
  for (let i = 0; i < n; i++) {
    const sym = `PF${String(i).padStart(3, '0')}USDT`;
    events.push(sampleEvent({ id: `evt-pf-${i}`, symbols: { binance_usdm: sym }, coin: `pf${i}`, base: `PF${i}` }));
  }
  return events;
}

describe('ПРЕДИ DEPLOY (1) - batch от 39+ събития, реалистична KV латентност, под 10 секунди', () => {
  it('39 РАЗЛИЧНИ символа, по 80ms симулирана латентност на всяка KV операция -> цялостна обработка под 10с (паралелно по символ)', async () => {
    const kv = makeLatentKv();
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const events = distinctSymbolBatch(39);
    const req = await signedRequest({ schema: 'mr-event-0.1', events });
    const t0 = performance.now();
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    const elapsedMs = performance.now() - t0;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.received).toBe(39);
    expect(body.accepted).toBe(39);
    expect(body.queued).toBe(39);
    // eslint-disable-next-line no-console
    console.log(`[PREFLIGHT] 39 различни символа, ${KV_LATENCY_MS}ms/KV операция -> ${elapsedMs.toFixed(0)}ms обща обработка`);
    expect(elapsedMs).toBeLessThan(10000);
  }, 20000);

  it('42 събития (горна граница на наблюдавания backlog), 10 от които СПОДЕЛЯТ 3 символа (последователни вътре в групата си) -> все пак под 10с', async () => {
    const kv = makeLatentKv();
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const events = distinctSymbolBatch(32);
    for (let i = 0; i < 10; i++) {
      const sym = `SHARED${i % 3}USDT`;
      events.push(sampleEvent({ id: `evt-shared-${i}`, symbols: { binance_usdm: sym }, coin: `shared${i}`, base: `SH${i}` }));
    }
    const req = await signedRequest({ schema: 'mr-event-0.1', events });
    const t0 = performance.now();
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    const elapsedMs = performance.now() - t0;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.received).toBe(42);
    // eslint-disable-next-line no-console
    console.log(`[PREFLIGHT] 42 събития (3 споделени символа x по-дълга вътрешна верига), ${KV_LATENCY_MS}ms/KV операция -> ${elapsedMs.toFixed(0)}ms`);
    expect(elapsedMs).toBeLessThan(10000);
  }, 20000);
});

describe('ПРЕДИ DEPLOY (2) - без загубени KV записи, дублирани епизоди или конфликти при паралелна обработка', () => {
  it('40 РАЗЛИЧНИ символа -> ВСЕКИ получава собствен mrevent: + mrepisode: запис, никой НЕ липсва, никой НЕ е презаписан от друг символ', async () => {
    const kv = makeLatentKv();
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const events = distinctSymbolBatch(40);
    const req = await signedRequest({ schema: 'mr-event-0.1', events });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    const body = await res.json();
    expect(body).toEqual({ received: 40, accepted: 40, queued: 40 });
    for (let i = 0; i < 40; i++) {
      const id = `evt-pf-${i}`;
      const sym = `PF${String(i).padStart(3, '0')}USDT`;
      expect(kv.m.has(`mrevent:${id}`)).toBe(true);
      const episodeRaw = kv.m.get(`mrepisode:${id}`);
      expect(episodeRaw).toBeTruthy();
      expect(JSON.parse(episodeRaw).symbol).toBe(sym); // всеки епизод носи ТОЧНО своя символ, без кръстосано презаписване
      const pendingRaw = kv.m.get(mrPoolPendingKey(id));
      expect(pendingRaw).toBeTruthy();
      expect(JSON.parse(pendingRaw).symbol).toBe(sym);
    }
    // точно 40 уникални mrepisode: ключа - нито един изгубен, нито един дублиран/clobber-нат
    const episodeKeys = [...kv.m.keys()].filter(k => k.startsWith('mrepisode:'));
    expect(episodeKeys.length).toBe(40);
  });

  it('batch с 6 събития за СЪЩИЯ символ (3 различни символа x по 2 всеки), смесени в случаен ред -> и шестте обработени коректно, без загуба', async () => {
    const kv = makeLatentKv();
    globalThis.fetch = async () => new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    const events = [];
    for (let s = 0; s < 3; s++) {
      for (let dup = 0; dup < 2; dup++) {
        events.push(sampleEvent({ id: `evt-sym${s}-${dup}`, symbols: { binance_usdm: `SYM${s}USDT` }, coin: `sym${s}`, base: `SYM${s}` }));
      }
    }
    // разбъркваме реда, за да не съвпада случайно с реда на групиране
    const shuffled = [events[3], events[0], events[5], events[1], events[2], events[4]];
    const req = await signedRequest({ schema: 'mr-event-0.1', events: shuffled });
    const res = await worker.fetch(req, { ALERT_STATE: kv, MIGRATION_RADAR_SS_SECRET: SECRET }, { waitUntil() {} });
    const body = await res.json();
    expect(body.received).toBe(6);
    for (let s = 0; s < 3; s++) {
      for (let dup = 0; dup < 2; dup++) {
        expect(kv.m.has(`mrevent:evt-sym${s}-${dup}`)).toBe(true);
      }
    }
    // точно ЕДИН от двата дубликата на всеки символ печели mrpoolpending: слота (вторият е already_in по дизайн) - но НИКОГА нула
    for (let s = 0; s < 3; s++) {
      const anyPending = kv.m.has(mrPoolPendingKey(`evt-sym${s}-0`)) || kv.m.has(mrPoolPendingKey(`evt-sym${s}-1`));
      expect(anyPending).toBe(true);
    }
  });
});

// ПРЕДИ DEPLOY (3) - EARLY ENTRY ENGINE работи в реалния SHADOW цикъл "за
// всички кандидати" (собственик, 24.12.2026), не само за единичен избран
// пример - проверка на ЦЕЛИЯ пул (runMrFastLookBackstopForPool), не само
// на самата evaluateEarlyEntryShadowForMember в изолация (вече покрито в
// worker-early-entry-shadow.test.js).
import { evaluateQueueImpulseForQueuedMember, runMrFastLookBackstopForPool, loadMrEpisode, buildMrEpisodeFromEvent } from './worker/worker.js';

describe('ПРЕДИ DEPLOY (3) - EARLY ENTRY ENGINE SHADOW обхваща ВСИЧКИ queued кандидати в пула, никой не се пропуска мълчаливо', () => {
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
  it('8 различни queued кандидата (никога FastLook-нати досега) -> СЛЕД ЕДИН backstop sweep ВСЕКИ от 8-те episode-а носи earlyEntryShadow (А+Б.long+Б.short), нито един пропуснат', async () => {
    const realDateNow = Date.now, realFetch = globalThis.fetch;
    Date.now = () => FIXED_NOW;
    globalThis.fetch = fastlookRouter(100);
    try {
      const kv = makeLatentKvZero();
      const env = { ALERT_STATE: kv };
      const pool = [];
      for (let i = 0; i < 8; i++) {
        const id = `evt-pool${i}`, symbol = `POOL${i}USDT`;
        const episode = buildMrEpisodeFromEvent({ schema: 'mr-event-0.1', id, coin: `pool${i}`, base: `POOL${i}`, symbols: { binance_usdm: symbol }, signs: ['oi_jump'], score: 5, phase: 'early', price: 100, times: { first_sign: 1000, detected: 2000, sent: 3000 } }, symbol, FIXED_NOW);
        await kv.put(`mrepisode:${id}`, JSON.stringify(episode));
        pool.push({ id, symbol, active: false, lastPrice: 100, firstAnalysisPrice: null, priority: 2 });
      }
      await runMrFastLookBackstopForPool(env, pool, FIXED_NOW);
      for (let i = 0; i < 8; i++) {
        const episode = await loadMrEpisode(env, `evt-pool${i}`);
        expect(episode.earlyEntryShadow, `evt-pool${i} - earlyEntryShadow липсва`).toBeTruthy();
        expect(episode.earlyEntryShadow.a).toBeTruthy();
        expect(episode.earlyEntryShadow.b.long).toBeTruthy();
        expect(episode.earlyEntryShadow.b.short).toBeTruthy();
        // флет серия -> честен lastMiss (без импулс), НЕ signal - но полето Е записано, никога мълчаливо пропуснато
        expect(episode.earlyEntryShadow.a.lastMiss || episode.earlyEntryShadow.a.signal).toBeTruthy();
      }
    } finally {
      Date.now = realDateNow; globalThis.fetch = realFetch;
    }
  });
});

function makeLatentKvZero() {
  const m = new Map();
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
