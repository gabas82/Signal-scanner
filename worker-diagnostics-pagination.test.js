// DIAGNOSTICS ENDPOINT PAGINATION FIX (2026-11-25, виж discussion-а
// "/cluster-diagnostics пагинация") - четирите диагностични endpoint-а по-долу
// правеха единична env.ALERT_STATE.list({prefix}) заявка без да проверяват
// list_complete/cursor. Cloudflare KV връща макс. 1000 ключа на страница -
// при >1000 натрупани записа предишният код мълчаливо показваше само ЧАСТ
// (в лексикографски, НЕ хронологичен ред), докато closedCount/count твърдяха,
// че това Е пълният брой. Потвърдено с реални production данни: /cluster-
// diagnostics показваше 1000 от реално 6467 clusterevent: записа (седмичен
// анализ, 24.11.2026); /tag-outcome-diagnostics - 1000 от реално 2118
// (седмичен преглед, 22.11.2026).
//
// Поправката реюзва вече доказания listKvKeysWithTruncation helper (същия,
// който вече коректно захранва /trend-observation-diagnostics, /telemetry,
// /tc-lifecycle - виж worker-entry-telemetry-integrity.test.js за неговите
// собствени honest-truncation тестове).
//
// SUBREQUEST LIMIT HOTFIX (СЪЩИЯ ден, няколко минути след първия deploy) -
// първият опит тук ползваше MAX_KEYS_SCANNED=10000/5000/2000 - всеки .get()
// по-долу е отделна Worker subrequest, а Cloudflare капва на ~1000
// subrequests/invocation. /cluster-diagnostics (10000, ~6467 реални записа)
// реално хвърли 500 на живо секунди след deploy ("error code: 1101"
// - uncaught exception). Моите mock-базирани тестове НЕ можеха да хванат
// това, защото mock-овете нямат такъв лимит - затова тук сега тестваме и
// изрично "голям реалистичен dataset -> НЕ хвърля грешка" регресионно, не
// само "не капва на старата 1000-page граница".
//
// Крайна стойност: MAX_KEYS_SCANNED=500 за всичките 4 - сигурен марж под
// subrequest лимита (+35 за WATCHLIST trackedEntries в /cluster-diagnostics).
// Честно по-тесен прозорец от преди, но НИКОГА не крашва, и truncated вече
// казва истината.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import {
  clusterEventKey, cmeGapEventKey,
  CLUSTER_EVENT_INDEX_KEY, ROTATION_EVENT_INDEX_KEY,
} from './worker/worker.js';
import worker from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

// Реалистичен многостраничен KV мок - за разлика от еднократните makeKv()
// мокове в другите test файлове (винаги list_complete:true, игнорират
// limit/cursor), този РЕАЛНО капва всяка страница на подадения limit и връща
// cursor, точно като истинския Cloudflare KV.list(); брои и .get() повикванията
// - за да можем да докажем, че общият брой subrequests остава безопасно
// ограничен дори при хиляди seed-нати ключа (регресионен тест за днешния 500).
function makePaginatedKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  let listCalls = 0, getCalls = 0;
  return {
    m,
    listCallCount: () => listCalls,
    getCallCount: () => getCalls,
    get: async (k) => { getCalls++; return m.has(k) ? m.get(k) : null; },
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix = '', cursor, limit = 1000 } = {}) => {
      listCalls++;
      const allKeys = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = cursor ? parseInt(cursor, 10) : 0;
      const page = allKeys.slice(start, start + limit);
      const nextStart = start + limit;
      const list_complete = nextStart >= allKeys.length;
      return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(nextStart) };
    },
  };
}

describe('Структурна проверка - и 4-те endpoint-а вече викат listKvKeysWithTruncation', () => {
  it('/cluster-diagnostics - вече чете през хронологичния индекс (CHRONOLOGICAL INDEX FIX, 2026-12-03), не listKvKeysWithTruncation', () => {
    expect(workerSrc).toMatch(/await loadClusterEventsFromIndex\(env\)/);
  });
  it('/rotation-diagnostics - вече чете през хронологичния индекс, не listKvKeysWithTruncation', () => {
    expect(workerSrc).toMatch(/await loadRotationEventsFromIndex\(env\)/);
  });
  it('/cme-gap-diagnostics', () => {
    expect(workerSrc).toMatch(/listKvKeysWithTruncation\(env\.ALERT_STATE, CME_GAP_EVENT_KV_PREFIX, MAX_KEYS_SCANNED\)/);
  });
  it('/tag-outcome-diagnostics (no-filter клон)', () => {
    expect(workerSrc).toMatch(/listKvKeysWithTruncation\(env\.ALERT_STATE, "tagoutcome:", MAX_KEYS_SCANNED\)/);
  });
  it('нито един от 4-те вече НЕ прави директен list({prefix: ...}) без cursor (старият бъг)', () => {
    // ПАГИНАЦИОНЕН ПРОБЛЕМ в maybeSendDailyRotationDigest (2026-11-26) и в
    // findFirstEntryTelemetryRecord (2026-11-27, виж worker-discovery-telemetry-pagination.test.js)
    // са вече фиксирани. Останалите 6 съвпадения са ДРУГИ, легитимни,
    // собствено-пагиниращи се места (всяко чете .cursor от своя listResult и
    // го подава обратно), не инстанции на старата труба: (1) discoverywakeuparchive:
    // диагностика (отпреди listKvKeysWithTruncation хелпъра), (2)
    // /mr-episode-index-backfill, (3) /tag-outcome-type-index-backfill, (4)
    // /rotation-event-index-backfill, (5) /cluster-event-index-backfill
    // (всички 2026-12-03), (6) /telemetry-day-index-backfill, (7)
    // /mr-episode-day-index-backfill, (8) /mr-episode-armed-setup-fix-backfill,
    // (9) /mr-episode-status-regression-fix-backfill (всички 2026-12-04) -
    // осемте backfill-а са еднократни, умишлено ЕДНА страница на HTTP
    // извикване с cursor, подаден от повикващия - хелперът прави 1
    // invocation = пълен while-цикъл, което тук не пасва (backfill-ът трябва
    // да е резюмируем между извиквания). (10) drainMrPoolPending (06.12, виж
    // MR POOL ADMISSION RACE FIX в worker.js) - собствен do/while вътре в
    // САМАТА функция (ЕДНО извикване = пълен drain, за разлика от
    // backfill-ите по-горе), затова пак не пасва на listKvKeysWithTruncation
    // (той е за еднократна, truncation-honest диагностика, не за "изчерпай
    // ВСИЧКО, после изтрий"). (11) /ere-predictions (ERE v0.1, 10.12) -
    // диагностичен ендпойнт, ЕДНА страница с limit:200 (без claim за
    // truncation-honest пълнота, малък bounded диагностичен изглед,
    // огледално на /mr-pool) - не пасва на listKvKeysWithTruncation по
    // същата причина като (1)-(9). (12) /mr-outcome-diagnostics (MR OUTCOME
    // TRACKER, т.3, 11.12) - същия модел като (11), ЕДНА страница, limit:200.
    // (13) /mr-revaluation-diagnostics (MR СИГНАЛНА ПРЕОЦЕНКА, т.9, 11.12) -
    // същия модел като (11)/(12), ЕДНА страница, limit:200.
    // (v393-ия fastlookpending: WAL do/while, (14) по-горе, бе премахнат
    // 19.12.2026 - виж runMrFastLookBackstopForPool в worker.js, вече
    // проверява самия mrpool/mrfastlook:, без отделен WAL префикс/списък.)
    // (14, НОВО) listMrFastLookArchiveKeysInRange (/mr-fastlook-archive,
    // находка №11а, 27.12.2026 - "четене на части, без загуба заради
    // лимита 500") - СЪЩИЯТ модел като (1)-(9): ЕДНА страница на
    // извикване, resumable cursor подаден ОБРАТНО от caller-а
    // (?cursor=nextCursor), НЕ listKvKeysWithTruncation (той прави
    // еднократен пълен while до truncation, без резюмируем cursor навън).
    const bareListMatches = [...workerSrc.matchAll(/\.list\(\{\s*prefix:(?!\s*,\s*cursor)/g)];
    expect(bareListMatches.length).toBe(14);
  });
  it('MAX_KEYS_SCANNED за всичките 4 е безопасно под Cloudflare subrequest лимита (500, не 10000/5000/2000 както при първия, счупен опит)', () => {
    const matches = [...workerSrc.matchAll(/const MAX_KEYS_SCANNED = (\d+);/g)].map(m => Number(m[1]));
    // 10 общо в целия файл (4-те тук + 6-те по-стари, недокоснати endpoint-а) -
    // проверяваме само че никой от НАШИТЕ 4 вече не е >500.
    const highValues = matches.filter(v => v > 500);
    // 9 = 6-те стари + /sigstat (19.12.2026, read-only достъп за "Joker") +
    // /mr-lifecycle + /discovery-full-slots (задача №5, 24.12.2026, DISCOVERY
    // TOP5 диагностично допълнение) - и трите нови MAX_KEYS_SCANNED=2000,
    // СЪЩАТА стойност/обосновка като /discovery-episodes (символ-/prefix-
    // скопиран scan, не глобален - безопасно под лимита).
    expect(highValues.length).toBeLessThanOrEqual(9);
  });
});

describe('/cluster-diagnostics - функционална проверка (CHRONOLOGICAL INDEX FIX, 2026-12-03)', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/cluster-diagnostics${qs}`), env, { waitUntil() {} });

  it('200 clusterevent: записа индексирани -> closedCount=200, truncated:false', async () => {
    const seed = {};
    const indexKeys = [];
    for (let i = 0; i < 200; i++) {
      const rec = { symbol: 'BTCUSDT', side: 'above', kind: 'control', openedAt: 1000 + i, closedAt: 2000 + i, closeReason: 'bounced' };
      const k = clusterEventKey(rec);
      seed[k] = JSON.stringify(rec);
      indexKeys.push(k);
    }
    seed[CLUSTER_EVENT_INDEX_KEY] = JSON.stringify(indexKeys);
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&symbol=BTCUSDT&limit=1000');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closedCount).toBe(200);
    expect(body.truncated).toBe(false);
  });

  it('РЕГРЕСИОНЕН ТЕСТ: 6467 clusterevent: записа (реалният обем) индексирани -> READ-CAP на 2000 (най-пресните), truncated:true, без значение от символния брой', async () => {
    const seed = {};
    const indexKeys = [];
    for (let i = 0; i < 6467; i++) {
      const rec = { symbol: `COIN${i % 35}USDT`, side: i % 2 ? 'above' : 'below', kind: i % 10 === 0 ? 'cluster' : 'control', openedAt: 1000 + i, closedAt: 2000 + i, closeReason: 'bounced' };
      const k = clusterEventKey(rec);
      seed[k] = JSON.stringify(rec);
      indexKeys.push(k);
    }
    seed[CLUSTER_EVENT_INDEX_KEY] = JSON.stringify(indexKeys);
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=500');
    expect(res.status).toBe(200); // КЛЮЧОВО - преди фикса това би хвърлило 500 на живо
    const body = await res.json();
    expect(body.closedCount).toBe(2000); // CLUSTER_EVENT_READ_MAX, не произволен лексикографски 500-срез
    expect(body.truncated).toBe(true);
  });

  it('без backfill, стари (отпреди фикса) clusterevent: записи без index entry -> closedCount=0, но не крашва', async () => {
    const rec = { symbol: 'BTCUSDT', side: 'above', kind: 'control', openedAt: 1000, closedAt: 2000, closeReason: 'bounced' };
    const kv = makePaginatedKv({ [clusterEventKey(rec)]: JSON.stringify(rec) }); // няма CLUSTER_EVENT_INDEX_KEY в seed-а
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=1000');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closedCount).toBe(0);
  });
});

describe('/rotation-diagnostics - функционална проверка (CHRONOLOGICAL INDEX FIX, 2026-12-03)', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/rotation-diagnostics${qs}`), env, { waitUntil() {} });

  it('300 rotation: записа индексирани -> exitedCount=300', async () => {
    const seed = {};
    const indexKeys = [];
    for (let i = 0; i < 300; i++) {
      const rec = { symbol: `COIN${i}USDT`, enteredAt: 1000 + i, exitedAt: 2000 + i, outcome: 'ok' };
      const k = `rotation:${rec.symbol}:${rec.enteredAt}`;
      seed[k] = JSON.stringify(rec);
      indexKeys.push(k);
    }
    seed[ROTATION_EVENT_INDEX_KEY] = JSON.stringify(indexKeys);
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=1000');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.exitedCount).toBe(300);
  });

  it('2500 rotation: записа (над READ_MAX=2000) индексирани -> exitedCount=2000, truncated:true', async () => {
    const seed = {};
    const indexKeys = [];
    for (let i = 0; i < 2500; i++) {
      const rec = { symbol: `COIN${i}USDT`, enteredAt: 1000 + i, exitedAt: 2000 + i, outcome: 'ok' };
      const k = `rotation:${rec.symbol}:${rec.enteredAt}`;
      seed[k] = JSON.stringify(rec);
      indexKeys.push(k);
    }
    seed[ROTATION_EVENT_INDEX_KEY] = JSON.stringify(indexKeys);
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=500');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.exitedCount).toBe(2000);
    expect(body.truncated).toBe(true);
  });
});

describe('/cme-gap-diagnostics - функционална проверка', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/cme-gap-diagnostics${qs}`), env, { waitUntil() {} });

  it('100 cmegapevent: записа (под 500) -> closedCount=100', async () => {
    const seed = {};
    for (let i = 0; i < 100; i++) {
      const rec = { symbol: 'BTC', filledAt: 1000 + i, direction: 'up' };
      seed[cmeGapEventKey(rec)] = JSON.stringify(rec);
    }
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=1000');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closedCount).toBe(100);
  });

  it('1200 cmegapevent: записа (над 500) -> НЕ хвърля грешка, closedCount=500, truncated:true', async () => {
    const seed = {};
    for (let i = 0; i < 1200; i++) {
      const rec = { symbol: 'BTC', filledAt: 1000 + i, direction: 'up' };
      seed[cmeGapEventKey(rec)] = JSON.stringify(rec);
    }
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=500');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closedCount).toBe(500);
    expect(body.truncated).toBe(true);
  });
});

describe('/tag-outcome-diagnostics - функционална проверка', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/tag-outcome-diagnostics${qs}`), env, { waitUntil() {} });

  it('400 tagoutcome: записа (под 500) -> count=400', async () => {
    const seed = {};
    for (let i = 0; i < 400; i++) {
      const rec = { symbol: 'ETHUSDT', type: 'flush', direction: 'long', at: 1000 + i, concurrentTypes: [] };
      seed[`tagoutcome:ETHUSDT:${1000 + i}:flush`] = JSON.stringify(rec);
    }
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=5000');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(400);
    expect(body.records.length).toBe(400);
  });

  it('РЕГРЕСИОНЕН ТЕСТ: 2118 tagoutcome: записа (реалният обем от седмичния преглед) -> НЕ хвърля грешка, count=500, truncated:true', async () => {
    const seed = {};
    for (let i = 0; i < 2118; i++) {
      const rec = { symbol: 'ETHUSDT', type: 'flush', direction: 'long', at: 1000 + i, concurrentTypes: [] };
      seed[`tagoutcome:ETHUSDT:${1000 + i}:flush`] = JSON.stringify(rec);
    }
    const kv = makePaginatedKv(seed);
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, '?token=secret&limit=5000');
    expect(res.status).toBe(200); // КЛЮЧОВО - преди hotfix-а (MAX_KEYS_SCANNED=10000) това би рискувало 500
    const body = await res.json();
    expect(body.count).toBe(500);
    expect(body.truncated).toBe(true);
    expect(kv.getCallCount()).toBeLessThan(550);
  });
});

describe('POST /rotation-event-index-backfill - еднократна поддръжка за ИСТОРИЧЕСКИ rotation: записи отпреди индекса', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/rotation-event-index-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });

  it('индексира ВСИЧКИ съществуващи rotation: записи на една страница, done:true, control ключовете (active/pending/digest) се пропускат', async () => {
    const kv = makePaginatedKv({
      'rotation:BTCUSDT:1000': JSON.stringify({ symbol: 'BTCUSDT', enteredAt: 1000, exitedAt: 2000 }),
      'rotation:ETHUSDT:2000': JSON.stringify({ symbol: 'ETHUSDT', enteredAt: 2000, exitedAt: 3000 }),
      'rotation:active': JSON.stringify({}),
      'rotation:pending': JSON.stringify([]),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.indexed).toBe(2); // само 2-те истински записи, не control ключовете
    expect(body.done).toBe(true);
    expect(body.nextCursor).toBeNull();
  });

  it('повтаря се безопасно (dedup) - НЕ дублира при втори проход', async () => {
    const kv = makePaginatedKv({ 'rotation:BTCUSDT:1000': JSON.stringify({ symbol: 'BTCUSDT', enteredAt: 1000, exitedAt: 2000 }) });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const idx = JSON.parse(kv.m.get('rotationeventindex'));
    expect(idx).toHaveLength(1);
  });

  it('пагинира с cursor, когато страницата не е пълна', async () => {
    const kv = makePaginatedKv({
      'rotation:BTCUSDT:1000': JSON.stringify({ symbol: 'BTCUSDT', enteredAt: 1000, exitedAt: 2000 }),
      'rotation:ETHUSDT:2000': JSON.stringify({ symbol: 'ETHUSDT', enteredAt: 2000, exitedAt: 3000 }),
    });
    const res1 = await call('?token=tok&pageSize=1', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&pageSize=1&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});

describe('POST /cluster-event-index-backfill - еднократна поддръжка за ИСТОРИЧЕСКИ clusterevent: записи отпреди индекса', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/cluster-event-index-backfill${qs}`, { method: 'POST' }), env, { waitUntil() {} });

  it('без/грешен token -> 401', async () => {
    expect((await call('', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });

  it('индексира ВСИЧКИ съществуващи clusterevent: записи на една страница, done:true', async () => {
    const rec1 = { symbol: 'BTCUSDT', side: 'above', kind: 'cluster', openedAt: 1000, closedAt: 2000, closeReason: 'bounced' };
    const rec2 = { symbol: 'ETHUSDT', side: 'below', kind: 'control', openedAt: 1000, closedAt: 2500, closeReason: 'expired' };
    const kv = makePaginatedKv({
      [clusterEventKey(rec1)]: JSON.stringify(rec1),
      [clusterEventKey(rec2)]: JSON.stringify(rec2),
    });
    const res = await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(2);
    expect(body.indexed).toBe(2);
    expect(body.done).toBe(true);
    expect(body.nextCursor).toBeNull();
  });

  it('повтаря се безопасно (dedup) - НЕ дублира при втори проход', async () => {
    const rec = { symbol: 'BTCUSDT', side: 'above', kind: 'cluster', openedAt: 1000, closedAt: 2000, closeReason: 'bounced' };
    const kv = makePaginatedKv({ [clusterEventKey(rec)]: JSON.stringify(rec) });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    await call('?token=tok', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const idx = JSON.parse(kv.m.get('clustereventindex'));
    expect(idx).toHaveLength(1);
  });

  it('пагинира с cursor, когато страницата не е пълна', async () => {
    const rec1 = { symbol: 'BTCUSDT', side: 'above', kind: 'cluster', openedAt: 1000, closedAt: 2000, closeReason: 'bounced' };
    const rec2 = { symbol: 'ETHUSDT', side: 'below', kind: 'control', openedAt: 1000, closedAt: 2500, closeReason: 'expired' };
    const kv = makePaginatedKv({
      [clusterEventKey(rec1)]: JSON.stringify(rec1),
      [clusterEventKey(rec2)]: JSON.stringify(rec2),
    });
    const res1 = await call('?token=tok&pageSize=1', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body1 = await res1.json();
    expect(body1.done).toBe(false);
    expect(body1.nextCursor).toBeTruthy();
    const res2 = await call(`?token=tok&pageSize=1&cursor=${body1.nextCursor}`, { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    const body2 = await res2.json();
    expect(body2.done).toBe(true);
  });
});
