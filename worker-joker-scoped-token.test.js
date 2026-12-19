// JOKER SCOPED READ TOKEN (19.12.2026) - собственикът изрично отказа общ
// втори ключ за всичките ~25 read-only endpoint-а ("не одобрявам общ втори
// ключ за всичките ~25 endpoint-а"). Поиска ключ валиден САМО за /mr-map и
// /mr-episodes, независимо отменим от TELEMETRY_TOKEN, подаден защитено
// (env secret), не в чата. Покрива isAuthorizedForJokerScopedEndpoint:
// приема или главния TELEMETRY_TOKEN (без регресия), или отделния
// JOKER_SCOPED_TOKEN - но ТОЗИ втори токен не отключва НИЩО друго (напр.
// /mr-fastlook, /mr-pool), защото env.JOKER_SCOPED_TOKEN не се чете никъде
// извън /mr-map и /mr-episodes.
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

const ENV = { TELEMETRY_TOKEN: 'main-secret', JOKER_SCOPED_TOKEN: 'joker-secret' };

describe('/mr-episodes приема JOKER_SCOPED_TOKEN наравно с TELEMETRY_TOKEN', () => {
  it('главният TELEMETRY_TOKEN продължава да работи (без регресия)', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=main-secret'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(200);
  });
  it('JOKER_SCOPED_TOKEN също отваря /mr-episodes', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=joker-secret'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(200);
  });
  it('грешен/липсващ токен -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-episodes?token=wrong'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('работи и през X-Telemetry-Token header (не само ?token=)', async () => {
    const kv = makeKv();
    const req = new Request('https://w.mock/mr-episodes', { headers: { 'X-Telemetry-Token': 'joker-secret' } });
    const res = await worker.fetch(req, { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(200);
  });
});

describe('/mr-map приема JOKER_SCOPED_TOKEN наравно с TELEMETRY_TOKEN', () => {
  it('главният TELEMETRY_TOKEN продължава да работи (без регресия)', async () => {
    const kv = makeKv({
      'mrepisode:evt-1': JSON.stringify({ id: 'evt-1', symbol: 'THEUSDT', map: { countMet: 3, updatedAt: 1000 } }),
    });
    const res = await worker.fetch(new Request('https://w.mock/mr-map?token=main-secret'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(1);
  });
  it('JOKER_SCOPED_TOKEN също отваря /mr-map и вижда същия запис по ID', async () => {
    const kv = makeKv({
      'mrepisode:evt-1': JSON.stringify({ id: 'evt-1', symbol: 'THEUSDT', map: { countMet: 3, updatedAt: 1000 } }),
    });
    const res = await worker.fetch(new Request('https://w.mock/mr-map?token=joker-secret'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.records[0].id).toBe('evt-1');
  });
  it('грешен/липсващ токен -> 401', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-map?token=wrong'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
});

describe('JOKER_SCOPED_TOKEN е СТРУКТУРНО ограничен само до /mr-map и /mr-episodes', () => {
  it('не отключва /mr-fastlook', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-fastlook?token=joker-secret&id=x'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('не отключва /sigstat', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/sigstat?token=joker-secret&symbol=BTCUSDT'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('не отключва /mr-pool', async () => {
    const kv = makeKv();
    const res = await worker.fetch(new Request('https://w.mock/mr-pool?token=joker-secret'), { ...ENV, ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(401);
  });
  it('без конфигуриран JOKER_SCOPED_TOKEN - само главният токен работи на /mr-map (без регресия при липсващ secret)', async () => {
    const kv = makeKv({
      'mrepisode:evt-1': JSON.stringify({ id: 'evt-1', symbol: 'THEUSDT', map: { countMet: 1, updatedAt: 1000 } }),
    });
    const res = await worker.fetch(new Request('https://w.mock/mr-map?token=main-secret'), { TELEMETRY_TOKEN: 'main-secret', ALERT_STATE: kv }, { waitUntil() {} });
    expect(res.status).toBe(200);
  });
});
