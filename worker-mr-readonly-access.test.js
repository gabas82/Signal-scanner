// READ-ONLY ДОСТЪП ЗА "JOKER" (19.12.2026, собственикът поиска read-only
// видимост до Radar/Scanner записите, за да не препраща всяка аномалия
// ръчно). Покрива двата НОВИ ендпойнта, добавени за тая цел:
// /mr-fastlook (досега FastLook нямаше НИКАКЪВ read ендпойнт) и /sigstat
// (досега CORE канала нямаше НИКАКЪВ начин SETUP/ARMED/ENTRY да се видят
// отвън). Огледално на /mr-episodes/discovery-episodes auth+shape тестовете.
import { describe, it, expect } from 'vitest';
import worker from './worker/worker.js';

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix = '', cursor, limit = 1000 } = {}) => {
      const allKeys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? parseInt(cursor, 10) : 0;
      const page = allKeys.slice(start, start + limit);
      const nextStart = start + limit;
      const list_complete = nextStart >= allKeys.length;
      return { keys: page.map((name) => ({ name })), list_complete, cursor: list_complete ? undefined : String(nextStart) };
    },
  };
}

describe('GET /mr-fastlook', () => {
  it('без/грешен token -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-fastlook?id=x'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('нито id, нито symbol -> 400', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-fastlook?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(400);
  });
  it('?id=X връща ТОЧНО тоя FastLook запис (същия id като mrepisode:{id})', async () => {
    const kv = makeKv({
      'mrfastlook:evt-1': JSON.stringify({ status: 'ok', at: 1000, dataSource: 'binance', pctMoveSinceMrDetected: 2.5 }),
    });
    const res = await worker.fetch(new Request('https://w.mock/mr-fastlook?token=secret&id=evt-1'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe('evt-1');
    expect(body.record.dataSource).toBe('binance');
  });
  it('?id=X за несъществуващ запис -> record:null, НЕ грешка ("нямаме данни" != отказ)', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-fastlook?token=secret&id=missing'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.record).toBeNull();
  });
  it('?symbol=X връща всички episode-и на символа + техния FastLook (или null), свързани по id', async () => {
    const kv = makeKv({
      'mrepisode:evt-1': JSON.stringify({ id: 'evt-1', symbol: 'THEUSDT', status: 'queued' }),
      'mrepisode:evt-2': JSON.stringify({ id: 'evt-2', symbol: 'THEUSDT', status: 'setup' }),
      'mrsymidx:THEUSDT': JSON.stringify(['evt-1', 'evt-2']),
      'mrfastlook:evt-1': JSON.stringify({ status: 'ok', at: 1000 }),
      // evt-2 никога не е имал FastLook запис (напр. скипнат заради batch капацитет)
    });
    const res = await worker.fetch(new Request('https://w.mock/mr-fastlook?token=secret&symbol=THEUSDT'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    const byId = Object.fromEntries(body.records.map((r) => [r.id, r.record]));
    expect(byId['evt-1'].status).toBe('ok');
    expect(byId['evt-2']).toBeNull();
  });
});

describe('GET /sigstat', () => {
  it('без/грешен token -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/sigstat?symbol=THEUSDT'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('без symbol -> 400 (prefix scan изисква symbol, няма общ индекс)', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/sigstat?token=secret'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(400);
  });
  it('връща всички sigstat записи за символа, най-новите първи', async () => {
    const kv = makeKv({
      'sigstat:THEUSDT:1000:core:setup': JSON.stringify({ id: 'THEUSDT:1000:core:setup', symbol: 'THEUSDT', channel: 'core', stage: 'setup', sentAt: 1000 }),
      'sigstat:THEUSDT:2000:core:armed': JSON.stringify({ id: 'THEUSDT:2000:core:armed', symbol: 'THEUSDT', channel: 'core', stage: 'armed', sentAt: 2000 }),
      'sigstat:OTHERUSDT:1500:core:setup': JSON.stringify({ id: 'OTHERUSDT:1500:core:setup', symbol: 'OTHERUSDT', channel: 'core', stage: 'setup', sentAt: 1500 }),
    });
    const res = await worker.fetch(new Request('https://w.mock/sigstat?token=secret&symbol=THEUSDT'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.records[0].stage).toBe('armed'); // по-новото първо
    expect(body.records[1].stage).toBe('setup');
    expect(body.records.every((r) => r.symbol === 'THEUSDT')).toBe(true); // OTHERUSDT изключен
  });
  it('channel/stage/since/until филтри', async () => {
    const kv = makeKv({
      'sigstat:THEUSDT:1000:core:setup': JSON.stringify({ symbol: 'THEUSDT', channel: 'core', stage: 'setup', sentAt: 1000 }),
      'sigstat:THEUSDT:2000:mr:setup': JSON.stringify({ symbol: 'THEUSDT', channel: 'mr', stage: 'setup', sentAt: 2000 }),
      'sigstat:THEUSDT:3000:core:armed': JSON.stringify({ symbol: 'THEUSDT', channel: 'core', stage: 'armed', sentAt: 3000 }),
    });
    const res = await worker.fetch(new Request('https://w.mock/sigstat?token=secret&symbol=THEUSDT&channel=core&stage=setup'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].sentAt).toBe(1000);

    const res2 = await worker.fetch(new Request('https://w.mock/sigstat?token=secret&symbol=THEUSDT&since=1500'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body2 = await res2.json();
    expect(body2.count).toBe(2); // mr:setup@2000 + core:armed@3000
  });
  it('над MAX_KEYS_SCANNED -> честно truncated:true, не хвърля грешка', async () => {
    const seed = {};
    for (let i = 0; i < 2100; i++) {
      seed[`sigstat:THEUSDT:${1000 + i}:core:setup`] = JSON.stringify({ symbol: 'THEUSDT', channel: 'core', stage: 'setup', sentAt: 1000 + i });
    }
    const kv = makeKv(seed);
    const res = await worker.fetch(new Request('https://w.mock/sigstat?token=secret&symbol=THEUSDT&limit=500'), { ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret' }, { waitUntil() {} });
    const body = await res.json();
    expect(body.truncated).toBe(true);
    expect(body.records.length).toBe(500);
  });
});
