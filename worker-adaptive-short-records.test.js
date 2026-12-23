// /adaptive-short-records (25.12.2026, собственик - "искам индивидуален
// анализ на 16-те завършени сигнала и статуса на останалите 6"). Условия от
// директивата: само вече съществуващи записи (нулеви нови пазарни заявки),
// защитен достъп (СЪЩИЯТ TELEMETRY_TOKEN), филтриране по период + пагинация,
// без промени по ENTRY/VETO/режимния филтър/параметрите. Чете СЪЩИЯ собствен,
// тесен индекс (ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY) като /adaptive-short-
// diagnostics - нулево дублирано съхранение, само нов HTTP прочит отгоре.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import worker, { classifyAdaptiveShortOutcomeR, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT } from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');
const ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY = 'adaptiveShortTelemetryIndex';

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
      const list_complete = start + limit >= allKeys.length;
      return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(start + limit) };
    },
  };
}

// resolved=true по подразбиране (timeToMfeMin/timeToMaeMin попълнени - т.е.
// вече в adaptiveShort.n по /adaptive-short-diagnostics).
function makeRecord({ symbol, at, channel = 'whatsapp', resolved = true, win = true }) {
  return {
    symbol, at, decision: 'confirmed', direction: 'short', setupMode: 'adaptive_short', channel,
    triggerClose: 100, atr5m: 2, // slPct=1.5*2/100*100=3%, tpPct=2.0*2/100*100=4%
    timeToMfeMin: resolved ? 10 : null,
    timeToMaeMin: resolved ? 20 : null,
    mfe360m: resolved ? (win ? 5 : 1) : null,
    mae360m: resolved ? (win ? -1 : -5) : null,
    outcome360m: resolved ? (win ? 4 : -3) : null,
    maeBeforeMfePct: resolved ? (win ? -1 : -5) : null,
    mfeBeforeMaePct: resolved ? (win ? 5 : 1) : null,
    // firstTouch (23.12.2026) - СЕГА определя rMultiple-а (виж classifyAdaptiveShortOutcomeR) -
    // фикстурата носи надежден, съгласуван с win/loss firstTouch, за да проверява
    // реалния live път, не само старата MFE/MAE евристика.
    firstTouch: resolved ? (win ? 'tp_reached' : 'sl_breached_needs_reassessment') : null,
    firstTouchReliable: resolved ? true : false,
    firstTouchGapReason: null,
  };
}

function seedIndex(records) {
  const kv = {};
  const keys = [];
  for (const r of records) {
    const key = `telemetry:${r.symbol}:${r.at}:adaptive_short`;
    keys.push(key);
    kv[key] = JSON.stringify(r);
  }
  kv[ADAPTIVE_SHORT_TELEMETRY_INDEX_KEY] = JSON.stringify(keys);
  return kv;
}

describe('/adaptive-short-records - защитен достъп', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/adaptive-short-records${qs}`), env, { waitUntil() {} });

  it('без token -> 401', async () => {
    const kv = makeKv(seedIndex([makeRecord({ symbol: 'AAAUSDT', at: 1000 })]));
    const res = await call('', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(401);
  });
  it('грешен token -> 401', async () => {
    const kv = makeKv(seedIndex([makeRecord({ symbol: 'AAAUSDT', at: 1000 })]));
    const res = await call('?token=wrong', { ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(401);
  });
  it('без env.ALERT_STATE -> 500', async () => {
    const res = await call('?token=tok', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(500);
  });
});

describe('/adaptive-short-records - основна функционалност', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/adaptive-short-records${qs}`), env, { waitUntil() {} });
  const baseEnv = (kv) => ({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'tok' });

  it('връща СУРОВИТЕ записи от собствения индекс, най-новите първи', async () => {
    const r1 = makeRecord({ symbol: 'AAAUSDT', at: 1000 });
    const r2 = makeRecord({ symbol: 'BBBUSDT', at: 2000 });
    const kv = makeKv(seedIndex([r1, r2]));
    const res = await call('?token=tok&since=0&until=9999999999999', baseEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.records.map(r => r.symbol)).toEqual(['BBBUSDT', 'AAAUSDT']); // най-новото (at=2000) първо
  });

  it('резолвнат запис -> resolved:true + rMultiple, изчислен през СЪЩИЯ classifyAdaptiveShortOutcomeR', async () => {
    const win = makeRecord({ symbol: 'WINUSDT', at: 1000, win: true });
    const kv = makeKv(seedIndex([win]));
    const res = await call('?token=tok&since=0&until=9999999999999', baseEnv(kv));
    const body = await res.json();
    expect(body.records[0].resolved).toBe(true);
    const expectedR = classifyAdaptiveShortOutcomeR(win, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT);
    expect(body.records[0].rMultiple).toBeCloseTo(expectedR, 6);
    expect(expectedR).toBeGreaterThan(0); // печеливш случай
  });

  it('нерезолвнат запис (timeToMfeMin/timeToMaeMin липсват) -> resolved:false, rMultiple:null - точно "останалите 6"', async () => {
    const pending = makeRecord({ symbol: 'PENDUSDT', at: 1000, resolved: false });
    const kv = makeKv(seedIndex([pending]));
    const res = await call('?token=tok&since=0&until=9999999999999', baseEnv(kv));
    const body = await res.json();
    expect(body.records[0].resolved).toBe(false);
    expect(body.records[0].rMultiple).toBeNull();
  });

  it('?resolved=false -> връща САМО нерезолвнатите (директна заявка за "останалите 6")', async () => {
    const records = [
      makeRecord({ symbol: 'R1USDT', at: 1000, resolved: true }),
      makeRecord({ symbol: 'R2USDT', at: 2000, resolved: false }),
      makeRecord({ symbol: 'R3USDT', at: 3000, resolved: false }),
    ];
    const kv = makeKv(seedIndex(records));
    const res = await call('?token=tok&since=0&until=9999999999999&resolved=false', baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.records.every(r => !r.resolved)).toBe(true);
  });

  it('?resolved=true -> връща САМО резолвнатите', async () => {
    const records = [
      makeRecord({ symbol: 'R1USDT', at: 1000, resolved: true }),
      makeRecord({ symbol: 'R2USDT', at: 2000, resolved: false }),
    ];
    const kv = makeKv(seedIndex(records));
    const res = await call('?token=tok&since=0&until=9999999999999&resolved=true', baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].symbol).toBe('R1USDT');
  });

  it('?channel=whatsapp - филтрира по канал', async () => {
    const records = [
      makeRecord({ symbol: 'WAUSDT', at: 1000, channel: 'whatsapp' }),
      makeRecord({ symbol: 'TGUSDT', at: 2000, channel: 'telegram_mr' }),
    ];
    const kv = makeKv(seedIndex(records));
    const res = await call('?token=tok&since=0&until=9999999999999&channel=whatsapp', baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].symbol).toBe('WAUSDT');
  });

  it('since/until филтрира по период', async () => {
    const records = [
      makeRecord({ symbol: 'OLDUSDT', at: 1000 }),
      makeRecord({ symbol: 'NEWUSDT', at: 5000 }),
    ];
    const kv = makeKv(seedIndex(records));
    const res = await call('?token=tok&since=4000&until=9999999999999', baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].symbol).toBe('NEWUSDT');
  });

  it('пагинация: count/returnedCount/truncated/offset коректни (огледално на /telemetry)', async () => {
    const records = Array.from({ length: 7 }, (_, i) => makeRecord({ symbol: `S${i}USDT`, at: 1000 + i }));
    const kv = makeKv(seedIndex(records));
    const page1 = await (await call('?token=tok&since=0&until=9999999999999&limit=5&offset=0', baseEnv(kv))).json();
    expect(page1.count).toBe(7);
    expect(page1.returnedCount).toBe(5);
    expect(page1.truncated).toBe(true);
    const page2 = await (await call('?token=tok&since=0&until=9999999999999&limit=5&offset=5', baseEnv(kv))).json();
    expect(page2.returnedCount).toBe(2);
    expect(page2.truncated).toBe(false);
  });

  it('decision/direction филтрирани по дизайн (защитен и срещу замърсени записи от друг setupMode)', async () => {
    const good = makeRecord({ symbol: 'GOODUSDT', at: 1000 });
    const contaminated = { ...makeRecord({ symbol: 'BADUSDT', at: 2000 }), decision: 'veto' };
    const kv = makeKv(seedIndex([good, contaminated]));
    const res = await call('?token=tok&since=0&until=9999999999999', baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].symbol).toBe('GOODUSDT');
  });

  it('без ?since/?until -> разумен подразбиращ прозорец (30 дни назад), не хвърля', async () => {
    const kv = makeKv(seedIndex([makeRecord({ symbol: 'DEFUSDT', at: Date.now() })]));
    const res = await call('?token=tok', baseEnv(kv));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.since).toBeLessThan(body.until);
  });

  it('празен индекс -> count:0, records:[], не хвърля', async () => {
    const kv = makeKv({});
    const res = await call('?token=tok', baseEnv(kv));
    const body = await res.json();
    expect(body.count).toBe(0);
    expect(body.records).toEqual([]);
  });
});

describe('/adaptive-short-records - структурна проверка (нулеви нови мрежови заявки, собствен индекс, СЪЩАТА auth конвенция)', () => {
  it('ендпойнтът съществува, чете loadAdaptiveShortTelemetryRecords (НЕ споделения day-range четец)', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-records"');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 3500);
    expect(block).toContain('await loadAdaptiveShortTelemetryRecords(env, since, until)');
    expect(block).not.toContain('loadTelemetryRecordsByDayRange');
  });
  it('СЪЩАТА TELEMETRY_TOKEN auth конвенция като /telemetry и /adaptive-short-diagnostics', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-records"');
    const block = workerSrc.slice(idx, idx + 600);
    expect(block).toContain('getSuppliedTelemetryToken(request, url)');
    expect(block).toContain('env.TELEMETRY_TOKEN');
  });
  it('никакви нови изходящи мрежови заявки (нулеви допълнителни пазарни разходи) - read-only GET, без fetch()/awaitMexc/Binance извиквания в блока', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-records"');
    const nextRouteIdx = workerSrc.indexOf('path === "/telemetry-recent"', idx);
    const block = workerSrc.slice(idx, nextRouteIdx);
    expect(block).not.toMatch(/\bfetch\(/); // никакъв external fetch() вътре в блока
    expect(block).toContain('request.method === "GET"');
  });
  it('rMultiple ползва ADAPTIVE_SHORT_SL_ATR_MULT/ADAPTIVE_SHORT_TP_ATR_MULT - СЪЩИТЕ константи като /adaptive-short-diagnostics, не нови/локални прагове', () => {
    const idx = workerSrc.indexOf('path === "/adaptive-short-records"');
    const nextRouteIdx = workerSrc.indexOf('path === "/telemetry-recent"', idx);
    const block = workerSrc.slice(idx, nextRouteIdx);
    expect(block).toContain('classifyAdaptiveShortOutcomeR(r, ADAPTIVE_SHORT_SL_ATR_MULT, ADAPTIVE_SHORT_TP_ATR_MULT)');
  });
});
