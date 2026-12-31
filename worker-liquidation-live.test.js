// BINANCE LIQUIDATION LIVE (Етап 2 - реално влияние, виж доклада "Binance
// Liquidation Integration"). Тества РЕАЛНИЯ worker.js (директен ESM import).
// Покрива:
// (A) isLiqLiveEnabled - fail-closed флаг (огледален на isLiqDiagEnabled).
// (B) fetchLiquidationOrdersLive - hasData разграничава "няма данни" (relay
//     недостъпен/грешка/изключен) от "данни получени, но прозорецът е празен"
//     (легитимен нулев резултат) - виж изискването да не третираме липсата
//     на данни като потвърждение.
// (C) liqConfirmStatus - 4-те състояния (confirm/against/neutral/no_data) -
//     exhaustive проверка, никога no_data не се интерпретира като confirm.
// (D) buildTelemetryRecord - новото liqConfirm поле, обратно съвместимо
//     (по подразбиране null, когато LIQ_LIVE е изключен).
// (E) END-TO-END scanSymbolSignals:
//     - LIQ_LIVE_ENABLED ИЗКЛЮЧЕН (default) -> резултат/sigstate БАЙТ-
//       ИДЕНТИЧНИ с оригиналния worker.js (статичен snapshot отпреди тази
//       PR, виж test-fixtures/) - доказва нулева регресия за всички
//       съществуващи потребители на флага.
//     - ВКЛЮЧЕН -> calcLiquidationCascade/accumulateLiquidationGravity се
//       захранват от реални Binance relay данни; еднократен reset на
//       liqGravity при първо активиране; relay грешка/изключване НИКОГА не
//       се чете като потвърждение (hasData=false -> cascade неутрален).
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import {
  isLiqLiveEnabled, fetchLiquidationOrdersLive, liqConfirmStatus, LIQ_CONFIRM_LABELS,
  buildTelemetryRecord, scanSymbolSignals, buildLiqConfirmLine,
  calcLiquidationCascade, accumulateLiquidationGravity, calcCapitulationExhaustionComposite,
  fetchSpotKlinesWorker, classifyMomentumAgreement, buildMarketBreadthLine, MARKET_BREADTH_NOTABLE_PCT,
  getMutedSignalTagsSet, isSoloMutedSignal,
  calcLiqFreedNetRrGate, LIQ_FREED_MIN_NET_RR, calcMexcExecutionConfirmed,
} from './worker/worker.js';
const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

const realFetch = globalThis.fetch;
const realNow = Date.now;
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

describe('(A) isLiqLiveEnabled - fail-closed, огледален на isLiqDiagEnabled', () => {
  it('отсъстващ/произволен env -> false (старото поведение по подразбиране)', () => {
    expect(isLiqLiveEnabled({})).toBe(false);
    expect(isLiqLiveEnabled({ LIQ_LIVE_ENABLED: '0' })).toBe(false);
    expect(isLiqLiveEnabled({ LIQ_LIVE_ENABLED: 'true' })).toBe(false);
    expect(isLiqLiveEnabled({ LIQ_LIVE_ENABLED: '' })).toBe(false);
    expect(isLiqLiveEnabled(undefined)).toBe(false);
    expect(isLiqLiveEnabled(null)).toBe(false);
  });
  it("само точно '1' (с trim) активира", () => {
    expect(isLiqLiveEnabled({ LIQ_LIVE_ENABLED: '1' })).toBe(true);
    expect(isLiqLiveEnabled({ LIQ_LIVE_ENABLED: ' 1 ' })).toBe(true);
  });
});

describe('(B) fetchLiquidationOrdersLive - hasData разграничение', () => {
  const env = { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'relay-secret-xyz' };
  function mockRelay(status, body) {
    globalThis.fetch = async () => new Response(JSON.stringify(body), { status });
  }
  it("status 'ok' (има събития) -> hasData true, orders подадени непроменени", async () => {
    mockRelay(200, { events: [{ side: 1, usdValue: 900000, time: Date.now(), price: 100 }], coverage: { complete: true, reasons: [] } });
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(true);
    expect(r.orders).toHaveLength(1);
    expect(r.orders[0]).toMatchObject({ side: 1, usdValue: 900000 });
  });
  it("status 'empty' (0 събития в прозореца) -> hasData true - ЛЕГИТИМНИ данни, не 'липса на данни'", async () => {
    mockRelay(200, { events: [], coverage: { complete: true, reasons: [] } });
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(true);
    expect(r.orders).toEqual([]);
  });
  it('relay колекторът е изключен (503 source_disabled) -> hasData false', async () => {
    mockRelay(503, { reason: 'LIQ_COLLECTOR_ENABLED is not 1' });
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(false);
    expect(r.orders).toEqual([]);
  });
  it('HTTP грешка от relay -> hasData false', async () => {
    mockRelay(500, { error: 'boom' });
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(false);
  });
  it('мрежова грешка (fetch хвърля/timeout) -> hasData false, никога не чупи caller-а', async () => {
    globalThis.fetch = async () => { throw new Error('network down'); };
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(false);
    expect(r.orders).toEqual([]);
  });
  it('липсващ RELAY_URL/RELAY_TOKEN -> hasData false (no_relay), без мрежова заявка', async () => {
    let called = false;
    globalThis.fetch = async () => { called = true; return new Response('{}', { status: 200 }); };
    const r = await fetchLiquidationOrdersLive({}, 'BTCUSDT');
    expect(r.hasData).toBe(false);
    expect(called).toBe(false);
  });
});

describe('(C) liqConfirmStatus - 4 състояния, никога no_data -> confirm', () => {
  const bullish = { bullish: true, bearish: false };
  const bearish = { bullish: false, bearish: true };
  const neutral = { bullish: false, bearish: false };
  it('hasData=false -> винаги no_data, независимо от cascade съдържанието', () => {
    expect(liqConfirmStatus(bullish, false, 'long')).toBe('no_data');
    expect(liqConfirmStatus(bearish, false, 'short')).toBe('no_data');
    expect(liqConfirmStatus(neutral, false, 'long')).toBe('no_data');
    expect(liqConfirmStatus(null, false, 'long')).toBe('no_data');
  });
  it('cascade=null/undefined при hasData=true -> defensive no_data (никога confirm)', () => {
    expect(liqConfirmStatus(null, true, 'long')).toBe('no_data');
    expect(liqConfirmStatus(undefined, true, 'short')).toBe('no_data');
  });
  it('данни има, каскадата съвпада с посоката -> confirm', () => {
    expect(liqConfirmStatus(bullish, true, 'long')).toBe('confirm');
    expect(liqConfirmStatus(bearish, true, 'short')).toBe('confirm');
  });
  it('данни има, каскадата е в противоположна посока -> against', () => {
    expect(liqConfirmStatus(bearish, true, 'long')).toBe('against');
    expect(liqConfirmStatus(bullish, true, 'short')).toBe('against');
  });
  it('данни има, но няма каскада в нито посока -> neutral (НЕ against, НЕ confirm)', () => {
    expect(liqConfirmStatus(neutral, true, 'long')).toBe('neutral');
    expect(liqConfirmStatus(neutral, true, 'short')).toBe('neutral');
  });
  it('LIQ_CONFIRM_LABELS покрива точно 4-те състояния; no_data текстът не твърди потвърждение', () => {
    expect(Object.keys(LIQ_CONFIRM_LABELS).sort()).toEqual(['against', 'confirm', 'neutral', 'no_data']);
    expect(LIQ_CONFIRM_LABELS.no_data.toLowerCase()).not.toContain('потвърждение');
    expect(LIQ_CONFIRM_LABELS.neutral.toLowerCase()).not.toContain('потвърждение');
  });
});

describe('(D) buildTelemetryRecord - liqConfirm поле (обратно съвместимо)', () => {
  const baseArgs = {
    symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupScore: 3, setupBreakdown: {},
    armedAt: Date.now(), structRef: 100, triggerClose: 101, atr5m: 1, triggerRange: 1,
    confirmation15m: true, flowState: 'neutral', setupMode: 'mean_reversion', htfAligned: true,
  };
  it('не е подадено (LIQ_LIVE изключен) -> liqConfirm null, старите полета непроменени', () => {
    const r = buildTelemetryRecord(baseArgs);
    expect(r.liqConfirm).toBeNull();
    expect(r.htfAligned).toBe(true);
  });
  it("подадено 'confirm'/'against'/'neutral'/'no_data' -> записва се точно както е подадено", () => {
    for (const v of ['confirm', 'against', 'neutral', 'no_data']) {
      expect(buildTelemetryRecord({ ...baseArgs, liqConfirm: v }).liqConfirm).toBe(v);
    }
  });
});

describe('(E) END-TO-END scanSymbolSignals - LIQ_LIVE_ENABLED', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  function klines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      const base = 100000 + Math.sin((limit - i) / 7) * 2000 + (limit - i) * 3;
      out.push([t, String(base), String(base * 1.004), String(base * 0.996), String(base * 1.001), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
    }
    return out;
  }
  function makeKv(seed = {}) {
    const m = new Map(Object.entries(seed));
    return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, list: async () => ({ keys: [], list_complete: true }) };
  }
  // relayEvents е мутируем масив - позволява на един и същ router да връща
  // различни /liquidations отговори между последователни тикове в един тест
  // (виж тестa за "еднократен reset" и "непрекъснато натрупване" по-долу).
  function router({ relayEvents = [], relayStatus = 200, relayCalls = [] } = {}) {
    return async (url) => {
      const s = String(url);
      if (s.includes('/liquidations?')) {
        relayCalls.push(s);
        if (relayStatus !== 200) return new Response(JSON.stringify({ reason: 'disabled' }), { status: relayStatus });
        return new Response(JSON.stringify({ symbol: 'BTCUSDT', count: relayEvents.length, truncated: false, events: relayEvents, coverage: { complete: true, reasons: [], gaps: [], connected: true } }), { status: 200 });
      }
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }

  describe('флаг ИЗКЛЮЧЕН (default) - нулева регресия спрямо оригиналния worker.js', () => {
    let originalScanSymbolSignals;
    beforeAll(async () => {
      // Статичен snapshot на worker.js ТОЧНО както е бил в origin/main преди
      // тази PR (commit 47a07dc, md5 ef59bf6f... - същият код, който е
      // реално качен в production версия 101/102 на Cloudflare). Умишлено
      // НЕ използваме `git show origin/main:...` тук - CI checkout (actions/
      // checkout@v4) по подразбиране е плитък (fetch-depth: 1) и НЕ носи
      // branch/ref история, само последния commit на PR главата - "origin/
      // main" там не съществува изобщо ("fatal: invalid object name"). Статичен
      // файл прави теста hermetic - работи еднакво локално и в CI, независимо
      // от дълбочината на checkout-а.
      const mod = await import(pathToFileURL(path.resolve('test-fixtures/worker-pre-liquidation-live.mjs')).href);
      originalScanSymbolSignals = mod.scanSymbolSignals;
    });

    it('без LIQ_LIVE_ENABLED - резултат и sigstate са БАЙТ-ИДЕНТИЧНИ с origin/main', async () => {
      const relayCalls = [];
      const envBase = () => ({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'relay-secret-xyz' });

      Date.now = () => FIXED_NOW;
      globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 820000, time: FIXED_NOW - 30000, price: 99500 }], relayCalls });
      const kvOld = makeKv();
      const oldResult = await originalScanSymbolSignals({ ...envBase(), ALERT_STATE: kvOld }, 'BTCUSDT');

      Date.now = () => FIXED_NOW;
      globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 820000, time: FIXED_NOW - 30000, price: 99500 }], relayCalls });
      const kvNew = makeKv();
      const newResult = await scanSymbolSignals({ ...envBase(), ALERT_STATE: kvNew }, 'BTCUSDT');

      // Новите полета (liquidationCascade/liquidationHasData/liqLiveEnabled,
      // плюс flushFired/baseFired от CAPITULATION ALERT - виж flushCanFire/
      // baseCanFire, плюс atr1h - чисто адитивно върнато поле за MR
      // INTEGRATION-а, виж discussion-а "29.11", плюс oiCross - 2026-12-04,
      // т.2 от директивата, interpretOiPriceCross вече се смята отвътре,
      // само изложен навън, плюс capitulationExhaustionComposite - 2026-12-06,
      // собственикът одобри - вече смятани показатели, само изложени навън,
      // плюс c5Closed - 2026-12-11, т.5 follow-up, вече изтеглените свещи,
      // само изложени навън за MR СИГНАЛНА ПРЕОЦЕНКА-та, плюс fundingPct -
      // 12.12.2026, т.9/т.1 follow-up, вече изтегления fundingCycle, само
      // изложен навън за "актуална сила на тезата" re-check при преоценка)
      // са добавка към resultа - премахваме ги преди сравнение, останалото
      // трябва да е 100% същото като старата production логика.
      // плюс c1hClosed - 13.12.2026, ADAPTIVE SHORT одобрение, вече
      // изтеглените BTC 1ч свещи, само изложени навън за режимния snapshot
      // (виж calcDailyBtcRegimeSnapshot) - също чисто адитивно.
      // плюс newFiredTypes - 17.12.2026, MUTED_SIGNAL_TAGS - паралелен масив
      // от type-ове към вече съществуващия newFired (label-и), чисто адитивно.
      // плюс priceSource - 19.12.2026, MR MAP условие Г - вече изчислена
      // стойност, само изложена навън (виж export-а в scanSymbolSignals),
      // чисто адитивно.
      // плюс c15Closed - 25.12.2026, Жокер одит т.4/т.8 follow-up, "единна
      // дефиниция" на EARLY ENTRY 15м структурата - вече изтеглените 15м
      // затворени свещи (виж c15Closed декларацията в scanSymbolSignals),
      // само изложени навън, чисто адитивно (огледално на c5Closed/c1hClosed).
      // плюс volumeShadowInputs - 27.12.2026, EARLY ENTRY VOLUME SHADOW - вече
      // изтеглените OI/taker/funding серии, само изложени навън, чисто адитивно.
      // плюс targetScoreShadow - 29.12.2026, Етап I.4 (т.3 от окончателния
      // списък) - evaluateTargetExhaustionShadow/calcTargetScoreShadow, вече
      // смятан targetScore/takerFlow/c5Closed по-горе, само изложен навън
      // (огледално на oiCross/momentumAgreement идиома) - НЕ пипа `state`
      // (sigstate), затова sigstate байт-идентичността на ред 250 по-долу
      // остава непипната.
      const { liquidationCascade, liquidationHasData, liqLiveEnabled, flushFired, baseFired, atr1h, oiCross, capitulationExhaustionComposite, momentumAgreement, c5Closed, fundingPct, c1hClosed, newFiredTypes, priceSource, c15Closed, volumeShadowInputs, targetScoreShadow, ...newResultOldShape } = newResult;
      expect(JSON.stringify(newResultOldShape)).toBe(JSON.stringify(oldResult));
      expect(liqLiveEnabled).toBe(false);
      // legacy пътят (CoinGlass, без CG_API_KEY) си остава мъртъв - потвърждение,
      // не изненада от тази промяна.
      expect(liquidationCascade).toEqual({ bullish: false, bearish: false, buySumUsd: 0, sellSumUsd: 0 });
      expect(liquidationHasData).toBe(false);
      expect(kvNew.m.get('sigstate:BTCUSDT')).toBe(kvOld.m.get('sigstate:BTCUSDT'));
    });
  });

  describe('флаг ВКЛЮЧЕН - реални Binance данни захранват cascade/gravity', () => {
    function envOn(extra = {}) {
      return { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'relay-secret-xyz', LIQ_LIVE_ENABLED: '1', ...extra };
    }

    it('bullish cascade (side=1, над прага) -> liquidationCascade.bullish=true, hasData=true', async () => {
      Date.now = () => FIXED_NOW;
      globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 600000, time: FIXED_NOW - 30000, price: 99500 }] });
      const kv = makeKv();
      const result = await scanSymbolSignals(envOn({ ALERT_STATE: kv }), 'BTCUSDT');
      expect(result.liqLiveEnabled).toBe(true);
      expect(result.liquidationHasData).toBe(true);
      expect(result.liquidationCascade.bullish).toBe(true);
      expect(result.liquidationCascade.bearish).toBe(false);
      expect(result.liquidationCascade.buySumUsd).toBe(600000);
    });

    it('relay грешка/изключен (hasData=false) -> cascade НЕУТРАЛЕН, НИКОГА третиран като потвърждение', async () => {
      Date.now = () => FIXED_NOW;
      globalThis.fetch = router({ relayStatus: 503 });
      const kv = makeKv();
      const result = await scanSymbolSignals(envOn({ ALERT_STATE: kv }), 'BTCUSDT');
      expect(result.liquidationHasData).toBe(false);
      expect(result.liquidationCascade).toEqual({ bullish: false, bearish: false, buySumUsd: 0, sellSumUsd: 0 });
    });

    it('еднократен reset на liqGravity при ПЪРВОТО активиране - изчиства стар CoinGlass профил, после НЕ се повтаря', async () => {
      // Стъпка 1: симулираме стар, "мъртъв" CoinGlass liqGravity профил,
      // натрупан преди тази промяна (стари цени, флагът е бил изключен).
      const staleSigstate = JSON.stringify({ liqGravity: { buckets: { '12345': 9999999 }, lastSeenTime: 1700000000000 } });
      const kv = makeKv({ 'sigstate:BTCUSDT': staleSigstate });

      Date.now = () => FIXED_NOW;
      globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 600000, time: FIXED_NOW - 30000, price: 99500 }] });
      await scanSymbolSignals(envOn({ ALERT_STATE: kv }), 'BTCUSDT');
      let sig = JSON.parse(kv.m.get('sigstate:BTCUSDT'));
      expect(sig.liqGravityLiveReset).toBe(true);
      expect(sig.liqGravity.buckets['12345']).toBeUndefined(); // старият стойностен клъстер е изчистен
      expect(sig.liqGravity.lastSeenTime).toBe(FIXED_NOW - 30000); // новата реална ликвидация е натрупана
      const afterFirstTick = sig.liqGravity.buckets;

      // Стъпка 2: втори тик, флагът пак включен - НЕ трябва да reset-ва пак
      // (натрупването продължава, не се изтрива).
      Date.now = () => FIXED_NOW + 60000;
      globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 400000, time: FIXED_NOW + 30000, price: 99600 }] });
      await scanSymbolSignals(envOn({ ALERT_STATE: kv }), 'BTCUSDT');
      sig = JSON.parse(kv.m.get('sigstate:BTCUSDT'));
      expect(sig.liqGravity.lastSeenTime).toBe(FIXED_NOW + 30000);
      expect(Object.keys(sig.liqGravity.buckets).length).toBeGreaterThanOrEqual(Object.keys(afterFirstTick).length);
    });

    it('флаг изключен след активиране - НЕ ресетва отново (liqGravityLiveReset остава true, стар reset се пази)', async () => {
      const kv = makeKv({ 'sigstate:BTCUSDT': JSON.stringify({ liqGravity: { buckets: { '1': 100 }, lastSeenTime: 1 }, liqGravityLiveReset: true }) });
      Date.now = () => FIXED_NOW;
      globalThis.fetch = router({ relayEvents: [] });
      await scanSymbolSignals({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'x', ALERT_STATE: kv }, 'BTCUSDT'); // флагът ИЗКЛЮЧЕН тук
      const sig = JSON.parse(kv.m.get('sigstate:BTCUSDT'));
      expect(sig.liqGravity.buckets['1']).toBe(100); // непипнато - reset-ът е еднократен и вече е станал
    });
  });
});

describe('(F) buildLiqConfirmLine - WhatsApp ред (ARMED + ENTRY NOW CONFIRMED, MR и TC)', () => {
  const bullish = { bullish: true, bearish: false };
  const bearish = { bullish: false, bearish: true };
  it('флаг изключен -> винаги null, независимо от cascade/hasData (съобщението остава без ред)', () => {
    expect(buildLiqConfirmLine(false, bullish, true, 'long')).toBeNull();
    expect(buildLiqConfirmLine(false, null, false, 'short')).toBeNull();
  });
  it('флаг включен -> точният label, съответстващ на liqConfirmStatus за 4-те състояния', () => {
    expect(buildLiqConfirmLine(true, bullish, true, 'long')).toBe(LIQ_CONFIRM_LABELS.confirm);
    expect(buildLiqConfirmLine(true, bearish, true, 'long')).toBe(LIQ_CONFIRM_LABELS.against);
    expect(buildLiqConfirmLine(true, { bullish: false, bearish: false }, true, 'long')).toBe(LIQ_CONFIRM_LABELS.neutral);
    expect(buildLiqConfirmLine(true, bullish, false, 'long')).toBe(LIQ_CONFIRM_LABELS.no_data);
  });

  // Структурна проверка на wiring-а в РЕАЛНИЯ изходен код (не само функцията
  // изолирано) - доказва, че и четирите WhatsApp блока (ARMED MR/TC, ENTRY
  // CONFIRMED MR/TC) реално викат buildLiqConfirmLine с правилната посока, и
  // че редът е conditional (никога безусловен push) - запазва байт-
  // идентичността на старите съобщения при изключен флаг.
  it('ARMED (MR) вика buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, armedDirection) СЛЕД предупредителния ред', () => {
    const warnIdx = workerSrc.indexOf('⚠️ Все още НЕ Е entry - чакаме ENTRY TRIGGER (Етап 3)`,\n        ];');
    const liqCallIdx = workerSrc.indexOf('buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, armedDirection)');
    expect(warnIdx).toBeGreaterThan(-1);
    expect(liqCallIdx).toBeGreaterThan(warnIdx);
    expect(liqCallIdx).toBeLessThan(warnIdx + 400); // веднага след, не произволно по-долу във файла
  });
  it('ARMED (TC) вика buildLiqConfirmLine с trendArmedDirection', () => {
    expect(workerSrc).toContain('buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, trendArmedDirection)');
  });
  it('ENTRY NOW - CONFIRMED (MR) - entryLiqLine (от entryResult.direction) е позициониран МЕЖДУ HTF CONTEXT и BOTH QUALITY в съобщението', () => {
    expect(workerSrc).toContain('buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, entryResult.direction)');
    const htfIdx = workerSrc.indexOf('`HTF CONTEXT: ${entryResult.htfAligned ? \'✓\' : \'—\'}`,');
    const usageIdxAll = [...workerSrc.matchAll(/\.\.\.\(entryLiqLine \? \[entryLiqLine\] : \[\]\),/g)].map(m => m.index);
    const bothQualityIdx = workerSrc.indexOf('BOTH QUALITY (виж classifyBothQuality по-горе) -\n            // маркиране за ВСЯКА TC+MR same-tick');
    expect(htfIdx).toBeGreaterThan(-1);
    expect(usageIdxAll).toHaveLength(2); // MR + TC
    const mrUsageIdx = usageIdxAll.find(i => i > htfIdx);
    expect(mrUsageIdx).toBeGreaterThan(htfIdx);
    expect(bothQualityIdx).toBeGreaterThan(mrUsageIdx);
  });
  it('ENTRY NOW - CONFIRMED (TC) вика buildLiqConfirmLine с trendEntryResult.direction', () => {
    expect(workerSrc).toContain('buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, trendEntryResult.direction)');
  });
  it('и четирите call site-а подават реда УСЛОВНО (spread/if), никога безусловен push - старите съобщения остават непроменени при изключен флаг', () => {
    expect((workerSrc.match(/buildLiqConfirmLine\(liqLiveEnabled, liquidationCascade, liquidationHasData, \w+(\.\w+)?\)/g) || [])).toHaveLength(4);
    expect(workerSrc).toContain('if (armedLiqLine) armedLines.push(armedLiqLine);');
    expect(workerSrc).toContain('if (trendArmedLiqLine) trendArmedLines.push(trendArmedLiqLine);');
    expect((workerSrc.match(/\.\.\.\(entryLiqLine \? \[entryLiqLine\] : \[\]\),/g) || [])).toHaveLength(2); // MR + TC ENTRY блокове
  });
});

describe('(G) PHASE CYCLE - правилна интерпретация на Binance BUY/SELL посоката', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  function klines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      const base = 100000 + Math.sin((limit - i) / 7) * 2000 + (limit - i) * 3;
      out.push([t, String(base), String(base * 1.004), String(base * 0.996), String(base * 1.001), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
    }
    return out;
  }
  function makeKv() {
    const m = new Map();
    return { m, get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, list: async () => ({ keys: [], list_complete: true }) };
  }
  // fundingRate=0.001 -> funding=0.1 >= TOP_WATCH_FUNDING_MIN (0.06) - форсира
  // isTopWatch()=true, за да се изчисли cycleShortScore (иначе е gate-нат зад
  // TOP WATCH и винаги би бил 0, независимо от bearish каскадата).
  function router({ relayEvents = [], forceTopWatch = false } = {}) {
    return async (url) => {
      const s = String(url);
      if (s.includes('/liquidations?')) {
        return new Response(JSON.stringify({ symbol: 'BTCUSDT', count: relayEvents.length, truncated: false, events: relayEvents, coverage: { complete: true, reasons: [], gaps: [], connected: true } }), { status: 200 });
      }
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      if (forceTopWatch && s.includes('/funding')) {
        return new Response(JSON.stringify([{ fundingRate: '0.001' }]), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }
  function env(extra = {}) {
    return { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'relay-secret-xyz', LIQ_LIVE_ENABLED: '1', ...extra };
  }

  it("Binance BUY (side=1, принудително затворен SHORT -> бичи натиск) -> cascade.bullish=true -> cycleLongScore с +1 кредит спрямо baseline без ликвидация", async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [] });
    const baseline = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');

    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 600000, time: FIXED_NOW - 30000, price: 99500 }] });
    const withBuy = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');

    expect(withBuy.liquidationCascade.bullish).toBe(true);
    expect(withBuy.liquidationCascade.bearish).toBe(false);
    expect(withBuy.cycleLongScore).toBe(baseline.cycleLongScore + 1);
  });

  it("Binance SELL (side=2, принудително затворен LONG -> мечи натиск) -> cascade.bearish=true -> cycleShortScore с +1 кредит спрямо baseline (TOP WATCH форсиран)", async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [], forceTopWatch: true });
    const baseline = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');
    expect(baseline.cyclePhase).toBeDefined(); // sanity - топ watch път реално се изпълнява

    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [{ side: 2, usdValue: 600000, time: FIXED_NOW - 30000, price: 100500 }], forceTopWatch: true });
    const withSell = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');

    expect(withSell.liquidationCascade.bearish).toBe(true);
    expect(withSell.liquidationCascade.bullish).toBe(false);
    expect(withSell.cycleShortScore).toBe(baseline.cycleShortScore + 1);
  });

  it('BUY каскада НЕ дава кредит на cycleShortScore, SELL каскада НЕ дава кредит на cycleLongScore (посоката не се разменя/разлива в грешния score)', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [], forceTopWatch: true });
    const baseline = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');

    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 600000, time: FIXED_NOW - 30000, price: 99500 }], forceTopWatch: true });
    const withBuy = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');
    expect(withBuy.cycleShortScore).toBe(baseline.cycleShortScore); // непроменен - BUY не е bearish

    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [{ side: 2, usdValue: 600000, time: FIXED_NOW - 30000, price: 100500 }] });
    const withSell = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');
    const baselineNoTopWatch = await (async () => {
      Date.now = () => FIXED_NOW;
      globalThis.fetch = router({ relayEvents: [] });
      return scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');
    })();
    expect(withSell.cycleLongScore).toBe(baselineNoTopWatch.cycleLongScore); // непроменен - SELL не е bullish
  });

  it('под прага (LIQUIDATION_CASCADE_USD_MIN=500хил.) -> нито bullish, нито bearish, независимо от side', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [{ side: 1, usdValue: 100000, time: FIXED_NOW - 30000, price: 99500 }] });
    const r1 = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');
    expect(r1.liquidationCascade).toEqual({ bullish: false, bearish: false, buySumUsd: 100000, sellSumUsd: 0 });

    Date.now = () => FIXED_NOW;
    globalThis.fetch = router({ relayEvents: [{ side: 2, usdValue: 100000, time: FIXED_NOW - 30000, price: 100500 }] });
    const r2 = await scanSymbolSignals(env({ ALERT_STATE: makeKv() }), 'BTCUSDT');
    expect(r2.liquidationCascade).toEqual({ bullish: false, bearish: false, buySumUsd: 0, sellSumUsd: 100000 });
  });
});

describe('(H) Остарели/непълни данни - НИКОГА фалшиво потвърждение', () => {
  const env = { RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'relay-secret-xyz' };
  it('relay връща реални bullish събития, НО coverage.complete=false (gap по време на прозореца) -> hasData=false, liqConfirmStatus НИКОГА confirm', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      events: [{ side: 1, usdValue: 900000, time: Date.now(), price: 100 }],
      coverage: { complete: false, reasons: ['gap'], gaps: [{ from: 1, to: 2, reason: 'ws_disconnect' }], connected: true },
    }), { status: 200 });
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(false);
    expect(r.orders).toHaveLength(1); // данните се подават на CASCADE/GRAVITY (частично по-добре от нищо)
    // Дори със съдържание, което БИ дало bullish=true, confirm статусът остава no_data.
    const cascade = calcLiquidationCascade(r.orders);
    expect(cascade.bullish).toBe(true);
    expect(liqConfirmStatus(cascade, r.hasData, 'long')).toBe('no_data'); // НИКОГА 'confirm'
  });
  it('relay не е свързан (connected:false) въпреки complete:true по текст - все пак третираме стриктно само по coverage.complete', async () => {
    // defensive doc-тест: ако бъдещ relay вариант някога изпрати противоречиви
    // полета, hasData зависи ИЗРИЧНО от coverage.complete===true, не от connected.
    globalThis.fetch = async () => new Response(JSON.stringify({
      events: [{ side: 1, usdValue: 900000, time: Date.now(), price: 100 }],
      coverage: { complete: true, reasons: [], gaps: [], connected: false },
    }), { status: 200 });
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(true); // complete:true е единственият критерий, както е документирано
  });
  it('липсващо coverage поле изцяло (непознат relay формат) -> coverageComplete=null -> hasData=false, НЕ се приема за надеждно', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ events: [{ side: 1, usdValue: 900000, time: Date.now(), price: 100 }] }), { status: 200 });
    const r = await fetchLiquidationOrdersLive(env, 'BTCUSDT');
    expect(r.hasData).toBe(false);
  });
});

describe('(I) LIQUIDATION GRAVITY - акумулацията е коректна независимо от BUY/SELL side', () => {
  it('BUY и SELL поръчки в СЪЩОТО ценово кошче се натрупват заедно (клъстерната "сила" е по USD обем, не по посока - direction-ът идва от разстоянието цена/клъстер, не от side)', () => {
    const state = {};
    accumulateLiquidationGravity(state, [
      { side: 1, usdValue: 300000, time: 1000, price: 100 },
      { side: 2, usdValue: 200000, time: 2000, price: 100.001 }, // почти същата цена -> същото log-bucket
    ]);
    const buckets = Object.values(state.liqGravity.buckets);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toBe(500000); // и двете посоки допринасят за силата на клъстера
  });
  it('lastSeenTime напредва само напред, независимо от side на последната обработена поръчка', () => {
    const state = {};
    accumulateLiquidationGravity(state, [{ side: 2, usdValue: 100000, time: 5000, price: 50 }]);
    expect(state.liqGravity.lastSeenTime).toBe(5000);
    accumulateLiquidationGravity(state, [{ side: 1, usdValue: 100000, time: 3000, price: 50 }]); // по-стара от lastSeenTime
    expect(state.liqGravity.lastSeenTime).toBe(5000); // непроменено - вече обработена/по-стара поръчка, без двойно броене
    const buckets = Object.values(state.liqGravity.buckets);
    expect(buckets[0]).toBe(100000); // по-старата поръчка НЕ е добавена повторно
  });
});

describe('(J) calcLiquidationCascade - директна проверка на side -> посока конвенцията (изолирано от целия pipeline)', () => {
  it('side=1 (Binance BUY, форсирано затворен SHORT) -> bullish=true, bearish=false', () => {
    const r = calcLiquidationCascade([{ side: 1, usdValue: 600000, time: Date.now(), price: 100 }]);
    expect(r).toEqual({ bullish: true, bearish: false, buySumUsd: 600000, sellSumUsd: 0 });
  });
  it('side=2 (Binance SELL, форсирано затворен LONG) -> bearish=true, bullish=false', () => {
    const r = calcLiquidationCascade([{ side: 2, usdValue: 600000, time: Date.now(), price: 100 }]);
    expect(r).toEqual({ bullish: false, bearish: true, buySumUsd: 0, sellSumUsd: 600000 });
  });
  it('смесени side в прозореца - сумите се броят отделно по side, каскадата е bullish И bearish едновременно ако и двете минат прага', () => {
    const r = calcLiquidationCascade([
      { side: 1, usdValue: 550000, time: Date.now(), price: 100 },
      { side: 2, usdValue: 520000, time: Date.now(), price: 100 },
    ]);
    expect(r.bullish).toBe(true);
    expect(r.bearish).toBe(true);
    expect(r.buySumUsd).toBe(550000);
    expect(r.sellSumUsd).toBe(520000);
  });
});

describe('(K) CORE сигнал - "Ликв. магнит" ред (найблизкия GRAVITY клъстер, числово)', () => {
  it('редът е гейтнат зад liqLiveEnabled И изисква реално открит клъстер (clusterPrice != null)', () => {
    expect(workerSrc).toContain('if (liqLiveEnabled && liqGravityClusterPrice != null) {');
  });
  it('форматът показва цена, натрупан USD и % разстояние от liqGravityClusterPrice/Usd/DistancePct', () => {
    expect(workerSrc).toContain('🧲 Ликв. магнит: ${formatPrice(liqGravityClusterPrice)} USD (${Math.round(liqGravityClusterUsd).toLocaleString(\'en-US\')} USD, ${magnetDistance})');
  });
  it('позициониран между Long/Short реда и разделителя "──────────" в CORE съобщението', () => {
    const longShortIdx = workerSrc.indexOf('lines.push(`⚖️ Long/Short: ${longShort.longPct}% / ${longShort.shortPct}%`);');
    const magnetIdx = workerSrc.indexOf('🧲 Ликв. магнит:');
    const dividerIdx = workerSrc.indexOf("lines.push('──────────');");
    expect(longShortIdx).toBeGreaterThan(-1);
    expect(magnetIdx).toBeGreaterThan(longShortIdx);
    expect(dividerIdx).toBeGreaterThan(magnetIdx);
  });
});

// CAPITULATION/EXHAUSTION COMPOSITE (2026-12-06, собственикът одобри - "При
// значителен спад на BTC... масови ликвидации на LONG, намаляващ OI, taker
// buy pressure, стабилизиране на цената" + огледално за покачване) - 4
// вече смятани показателя, НЕ нов модул. Разграничава ДЕЙСТВИТЕЛНО
// реализирани ликвидации (calcLiquidationCascade) от прогнозни (liqGravity,
// изрично НЕ ползван тук). Липсващи данни -> null, никога true/false default.
describe('calcCapitulationExhaustionComposite (2026-12-06, т.5 от директивата - BTC capitulation/exhaustion композит)', () => {
  it('всичките 4 показателя потвърждават bullishExhaustion (capitulation) - 4/4, confirmedCount=4', () => {
    const r = calcCapitulationExhaustionComposite({
      liquidationCascade: { bullish: false, bearish: true, buySumUsd: 0, sellSumUsd: 900000 }, // масови LONG ликвидации
      liquidationHasData: true,
      oiDeltaPct: -3.5, // OI намалява
      takerDelta5m: 0.08, // buy pressure расте
      base: true, // цената се стабилизира
      distribution: false,
    });
    expect(r.bullishExhaustion).toEqual({
      massLongLiquidations: true, oiDecreasing: true, takerBuyPressureRising: true, priceStabilizing: true,
      coveredCount: 4, totalConditions: 4, confirmedCount: 4, takerBuyPressureRisingSpot: null,
    });
  });

  it('огледално - всичките 4 потвърждават bearishExhaustion (blowoff) при силно покачване', () => {
    const r = calcCapitulationExhaustionComposite({
      liquidationCascade: { bullish: true, bearish: false, buySumUsd: 800000, sellSumUsd: 0 }, // масови SHORT ликвидации
      liquidationHasData: true,
      oiDeltaPct: -2.1,
      takerDelta5m: -0.06, // sell pressure расте
      base: false,
      distribution: true,
    });
    expect(r.bearishExhaustion).toEqual({
      massShortLiquidations: true, oiDecreasing: true, takerSellPressureRising: true, priceStabilizing: true,
      coveredCount: 4, totalConditions: 4, confirmedCount: 4, takerSellPressureRisingSpot: null,
    });
  });

  it('ЛИПСВАЩИ ДАННИ (изрична директива) - liquidationHasData:false -> null, НЕ false (не отрицателен резултат само защото няма данни)', () => {
    const r = calcCapitulationExhaustionComposite({
      liquidationCascade: { bullish: false, bearish: false, buySumUsd: 0, sellSumUsd: 0 }, // би изглеждало "false", но hasData=false
      liquidationHasData: false,
      oiDeltaPct: null, takerDelta5m: null, base: false, distribution: false,
    });
    expect(r.bullishExhaustion.massLongLiquidations).toBeNull();
    expect(r.bullishExhaustion.oiDecreasing).toBeNull();
    expect(r.bullishExhaustion.takerBuyPressureRising).toBeNull();
    expect(r.bullishExhaustion.priceStabilizing).toBe(false); // base/distribution си остават boolean (винаги смятани)
    expect(r.bullishExhaustion.coveredCount).toBe(1); // само priceStabilizing - останалите 3 null
    expect(r.bullishExhaustion.confirmedCount).toBe(0);
  });

  it('частично покритие (2/4) - coveredCount/confirmedCount правят частичната картина явна, не подвеждащо пълно 4/4 или 0/4', () => {
    const r = calcCapitulationExhaustionComposite({
      liquidationCascade: { bullish: false, bearish: true, buySumUsd: 0, sellSumUsd: 600000 },
      liquidationHasData: true, // 1. confirmed
      oiDeltaPct: null, // 2. unknown - НЕ се брои
      takerDelta5m: null, // 3. unknown - НЕ се брои
      base: true, distribution: false, // 4. confirmed
    });
    expect(r.bullishExhaustion.coveredCount).toBe(2);
    expect(r.bullishExhaustion.confirmedCount).toBe(2);
    expect(r.bullishExhaustion.totalConditions).toBe(4);
  });

  it('ДЕЙСТВИТЕЛНО РЕАЛИЗИРАНИ, НЕ прогнозни - функцията чете САМО liquidationCascade (forceOrder-базиран), НИКОГА liqGravity (структурна проверка, пази от бъдеща регресия)', () => {
    const idx = workerSrc.indexOf('function calcCapitulationExhaustionComposite(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 1600);
    expect(block).toContain('liquidationCascade');
    expect(block).not.toContain('liqGravity');
    expect(block).not.toContain('accumulateLiquidationGravity');
  });

  it('wiring в scanSymbolSignals - подава takerFlow.delta5m (НЕ delta15m/delta1h), liquidationHasData (структурна проверка)', () => {
    const idx = workerSrc.indexOf('const capitulationExhaustionComposite = calcCapitulationExhaustionComposite({');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 300);
    expect(block).toContain('takerDelta5m: takerFlow.delta5m');
    expect(block).toContain('liquidationHasData');
  });

  it('bullish/bearish споделят СЪЩОТО oiDecreasing (деливъридж е директоонно-неутрален сам по себе си, контекстуализиран от останалите 3) - структурна проверка', () => {
    const idx = workerSrc.indexOf('function calcCapitulationExhaustionComposite(');
    const block = workerSrc.slice(idx, idx + 2400);
    const bullishConds = block.indexOf('bullishConds = [massLongLiquidations, oiDecreasing,');
    const bearishConds = block.indexOf('bearishConds = [massShortLiquidations, oiDecreasing,');
    expect(bullishConds).toBeGreaterThan(-1);
    expect(bearishConds).toBeGreaterThan(-1);
  });

  // SPOT TAKER FLOW (2026-12-05) - чисто добавъчно: futures-базираните
  // takerBuyPressureRising/takerSellPressureRising и coveredCount/
  // confirmedCount/totalConditions ОСТАВАТ непроменени (4 условия, futures),
  // спот полетата са observability add-on - виж discussion-а "разграничаваме
  // реалния спот натиск от спекулативното движение във фючърсите".
  it('spotTakerDelta5m положителен -> takerBuyPressureRisingSpot:true, НЕ променя futures coveredCount/confirmedCount (4 условия непроменени)', () => {
    const r = calcCapitulationExhaustionComposite({
      liquidationCascade: { bullish: false, bearish: true, buySumUsd: 0, sellSumUsd: 600000 },
      liquidationHasData: true, oiDeltaPct: -2, takerDelta5m: 5, spotTakerDelta5m: 8, base: true, distribution: false,
    });
    expect(r.bullishExhaustion.takerBuyPressureRisingSpot).toBe(true);
    expect(r.bullishExhaustion.coveredCount).toBe(4);
    expect(r.bullishExhaustion.confirmedCount).toBe(4);
    expect(r.bullishExhaustion.totalConditions).toBe(4);
  });

  it('spotTakerDelta5m липсва (null, по подразбиране) -> *Spot полетата null, НЕ false - байт-идентично поведение за всеки стар caller без параметъра', () => {
    const r = calcCapitulationExhaustionComposite({
      liquidationCascade: { bullish: false, bearish: true, buySumUsd: 0, sellSumUsd: 600000 },
      liquidationHasData: true, oiDeltaPct: -2, takerDelta5m: 5, base: true, distribution: false,
    });
    expect(r.bullishExhaustion.takerBuyPressureRisingSpot).toBeNull();
    expect(r.bearishExhaustion.takerSellPressureRisingSpot).toBeNull();
    expect(r.spotFuturesTakerAgreement).toBeNull();
    // futures-базираните условия/coverage напълно непроменени
    expect(r.bullishExhaustion.coveredCount).toBe(4);
  });

  it('futures и spot taker посоки съвпадат -> spotFuturesTakerAgreement:"agree"; разминават се -> "diverge" (точно разликата, която трябва да е видима)', () => {
    const agree = calcCapitulationExhaustionComposite({
      liquidationCascade: null, liquidationHasData: false, oiDeltaPct: null,
      takerDelta5m: 3, spotTakerDelta5m: 1.5, base: null, distribution: null,
    });
    expect(agree.spotFuturesTakerAgreement).toBe('agree');
    const diverge = calcCapitulationExhaustionComposite({
      liquidationCascade: null, liquidationHasData: false, oiDeltaPct: null,
      takerDelta5m: 3, spotTakerDelta5m: -1.5, base: null, distribution: null,
    });
    expect(diverge.spotFuturesTakerAgreement).toBe('diverge');
  });

  it('wiring в scanSymbolSignals - подава spotTakerDelta5m: spotTakerFlow.delta5m (структурна проверка)', () => {
    const idx = workerSrc.indexOf('const capitulationExhaustionComposite = calcCapitulationExhaustionComposite({');
    const block = workerSrc.slice(idx, idx + 300);
    expect(block).toContain('spotTakerDelta5m: spotTakerFlow.delta5m');
  });
});

// fetchSpotKlinesWorker (2026-12-05) - Binance SPOT klines през relay-я
// /spot-klines (PR #250) - index 5 = обем, index 9 = taker buy base volume,
// огледално на fetchTakerLongShortWorker, но за реалния спот пазар.
describe('fetchSpotKlinesWorker - парсва Binance SPOT kline масива в {time, buyVol, sellVol}', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('валиден kline отговор -> buyVol=takerBuyBaseVol (index 9), sellVol=volume-takerBuyBaseVol (index 5 - index 9)', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify([
      [1000, '1', '2', '0.5', '1.5', '100', 1299, '0', 0, '60', '0', '0'],
    ]), { status: 200 });
    const r = await fetchSpotKlinesWorker({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'tok' }, 'BTCUSDT');
    expect(r).toEqual([{ time: 1000, buyVol: 60, sellVol: 40 }]);
  });

  it('relay отговор не-ОК (напр. 503, route все още не е deploy-нат) -> null, НЕ хвърля', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 });
    const r = await fetchSpotKlinesWorker({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'tok' }, 'BTCUSDT');
    expect(r).toBeNull();
  });

  it('мрежова грешка -> null, НЕ хвърля (fail-closed, огледално на fetchTakerLongShortWorker)', async () => {
    globalThis.fetch = async () => { throw new Error('connect_rejected'); };
    const r = await fetchSpotKlinesWorker({ RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'tok' }, 'BTCUSDT');
    expect(r).toBeNull();
  });
});

// classifyMomentumAgreement (2026-12-05) - прави видимо разминаването между
// Bottom/Top Detector (calcSetupState, MEAN REVERSION) и Momentum
// (computeDirectionConfidence, SIGNAL_WEIGHTS) - ТОЧНО случая от 05.12.2026
// 03:25-03:29 (LONG SETUP, Momentum продължава SHORT). Чисто observability -
// НЕ гейт/veto, двата механизма остават напълно независими в поведението си.
describe('classifyMomentumAgreement - наблюдателно поле, НЕ гейт/veto', () => {
  it('SETUP и Momentum сочат СЪЩАТА посока -> "aligned"', () => {
    expect(classifyMomentumAgreement('long', 'long')).toBe('aligned');
    expect(classifyMomentumAgreement('short', 'short')).toBe('aligned');
  });
  it('SETUP и Momentum сочат РАЗЛИЧНА посока -> "diverging" (т. 05.12.2026 03:25-03:29 казус: LONG SETUP, Momentum SHORT)', () => {
    expect(classifyMomentumAgreement('long', 'short')).toBe('diverging');
    expect(classifyMomentumAgreement('short', 'long')).toBe('diverging');
  });
  it('няма активен SETUP -> "no_setup" (разграничено от истинско съвпадение/разминаване)', () => {
    expect(classifyMomentumAgreement(null, 'long')).toBe('no_setup');
  });
  it('Momentum няма ясна посока (longScore===shortScore) -> "no_momentum_direction"', () => {
    expect(classifyMomentumAgreement('long', null)).toBe('no_momentum_direction');
  });
  it('wiring в scanSymbolSignals - смята от setupState.direction и confidence.direction (структурна проверка)', () => {
    const idx = workerSrc.indexOf('const momentumAgreement = classifyMomentumAgreement(setupState.direction, confidence.direction);');
    expect(idx).toBeGreaterThan(-1);
  });
});

// buildMarketBreadthLine (2026-12-05, т.2 от директивата - "множество
// инструменти едновременно показват сходна промяна... без да се броят
// корелираните събития като независими потвърждения") - чисто observability
// ред към съобщенията, НЕ гейт/филтър. Лагнато с 1 тик - виж wiring-а в
// checkMarketSignals/processWatchlistSymbol (структурни проверки по-долу).
describe('buildMarketBreadthLine - пазарен breadth контекст, НЕ гейт/филтър', () => {
  it('под прага навсякъде -> null (нормален шум между символите, не пазарно-широко събитие)', () => {
    expect(buildMarketBreadthLine({ total: 35, baseCount: 5, distributionCount: 2, oiIncreasingCount: 8, oiDecreasingCount: 3 })).toBeNull();
  });

  it('base над прага (>=30%) -> споменат; distribution под прага -> НЕ споменат', () => {
    const line = buildMarketBreadthLine({ total: 35, baseCount: 24, distributionCount: 1, oiIncreasingCount: 0, oiDecreasingCount: 0 });
    expect(line).toContain('ДЪНО 24/35');
    expect(line).not.toContain('ВРЪХ');
  });

  it('няколко условия над прага едновременно -> всички се появяват в реда (т. 05.12.2026 03:25-03:29 казус: ДЪНО + OI↑ едновременно)', () => {
    const line = buildMarketBreadthLine({ total: 35, baseCount: 24, distributionCount: 0, oiIncreasingCount: 22, oiDecreasingCount: 0 });
    expect(line).toContain('ДЪНО 24/35');
    expect(line).toContain('OI↑');
  });

  it('total:0 или breadth null -> null, НЕ хвърля', () => {
    expect(buildMarketBreadthLine(null)).toBeNull();
    expect(buildMarketBreadthLine({ total: 0, baseCount: 0, distributionCount: 0, oiIncreasingCount: 0, oiDecreasingCount: 0 })).toBeNull();
  });

  it('точно на прага (MARKET_BREADTH_NOTABLE_PCT=30%) -> включен (>=,  не >)', () => {
    const line = buildMarketBreadthLine({ total: 10, baseCount: 3, distributionCount: 0, oiIncreasingCount: 0, oiDecreasingCount: 0 }, MARKET_BREADTH_NOTABLE_PCT);
    expect(line).toContain('ДЪНО 3/10');
  });
});

describe('MARKET BREADTH wiring в checkMarketSignals/processWatchlistSymbol - структурни проверки', () => {
  it('breadth само за CORE watchlist (isCoreWatchlist = watchlist === WATCHLIST), НЕ за DISCOVERY pool', () => {
    expect(workerSrc).toContain('const isCoreWatchlist = watchlist === WATCHLIST;');
  });

  it('breadthAccumulator се натрупва от capitulationExhaustionComposite.*.priceStabilizing + oiDeltaPct (вече смятани, нулев нов мрежов разход)', () => {
    const idx = workerSrc.indexOf('if (breadthAccumulator) {');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 500);
    expect(block).toContain('capitulationExhaustionComposite?.bullishExhaustion?.priceStabilizing');
    expect(block).toContain('capitulationExhaustionComposite?.bearishExhaustion?.priceStabilizing');
    expect(block).toContain('oiDeltaPct');
  });

  it('и двата processWatchlistSymbol call site-а (BTC + chunk Promise.all) подават breadthAccumulator/marketBreadthContext', () => {
    expect(workerSrc).toContain('processWatchlistSymbol(env, btcPos, btcFlowContext, batch, capitulationBudget, breadthAccumulator, marketBreadthContext)');
    expect(workerSrc).toContain('processWatchlistSymbol(env, pos, btcFlowContext, batch, capitulationBudget, breadthAccumulator, marketBreadthContext)');
  });

  it('breadth снимката се записва в KV СЛЕД края на целия watchlist loop (следващия цикъл я чете, не текущия)', () => {
    const putIdx = workerSrc.indexOf('await env.ALERT_STATE.put(MARKET_BREADTH_KV_KEY,');
    const flushIdx = workerSrc.indexOf('await flushWhatsAppBatch(env, batch);', putIdx);
    expect(putIdx).toBeGreaterThan(-1);
    expect(flushIdx).toBeGreaterThan(putIdx);
  });
});

// АКТУАЛНА ИЗПЪЛНИМА MEXC ЦЕНА В "ENTRY NOW" WHATSAPP ИЗВЕСТИЕТО (12.12.2026,
// спешен списък т.4 - "актуален изпълним вход на MEXC" за ДВАТА канала, не
// само MR/Telegram). Structural проверки (установен прецедент - виж MARKET
// BREADTH wiring по-горе) - processWatchlistSymbol е твърде мрежово-свързана
// за пряко функционално извикване в тест без обширен mock на целия
// scanSymbolSignals pipeline (установена практика в тоя файл).
describe('MEXC ИЗПЪЛНИМА ЦЕНА в ENTRY NOW CONFIRMED (12.12.2026, т.4)', () => {
  it("fetchMexcLivePrice(pos.symbol) се вика ЕДНОКРАТНО, ПРЕДИ entryLines, вътре в entryResult.status==='entry' branch-а", () => {
    const idx = workerSrc.indexOf("if (entryResult.status === 'entry') {");
    expect(idx).toBeGreaterThan(-1);
    // 25.12.2026, Жокер одит т.10 - прозорецът леко разширен (2900 -> 3100),
    // за да побере новия ?? реюз коментар по-горе.
    const block = workerSrc.slice(idx, idx + 3100);
    // fetch-ът сега реюзва вече направен mexcLivePrice от
    // calcLiqFreedNetRrGate, когато има такъв (LIQ-освободен вход) - ??
    // fallback към fetchMexcLivePrice непроменен.
    expect(block).toContain('const mexcLivePrice = entryResult.liqFreedMexcQuote ?? await fetchMexcLivePrice(pos.symbol);');
    const mexcIdx = block.indexOf('const mexcLivePrice');
    const entryLinesIdx = block.indexOf('const entryLines = [');
    expect(mexcIdx).toBeGreaterThan(-1);
    expect(entryLinesIdx).toBeGreaterThan(mexcIdx); // fetch-ът ПРЕДИ построяването на съобщението
  });

  it('entryLines условно включва MEXC реда (null-safe - липсваща цена не чупи известието)', () => {
    const idx = workerSrc.indexOf('const entryLines = [');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 700);
    expect(block).toContain("...(mexcLivePrice ? [`📍 MEXC ИЗПЪЛНИМА: ${formatPrice(mexcLivePrice.price)} USD");
  });

  it('ENTRY MISSED branch-ът (entryResult.status==="missed") НЕ вика fetchMexcLivePrice - само CONFIRMED input claims изпълнима цена', () => {
    const missedIdx = workerSrc.indexOf('const missedLines = [');
    expect(missedIdx).toBeGreaterThan(-1);
    const entryIdx = workerSrc.indexOf("if (entryResult.status === 'entry') {");
    const elseIdx = workerSrc.indexOf('} else {', entryIdx);
    expect(elseIdx).toBeGreaterThan(-1);
    expect(missedIdx).toBeGreaterThan(elseIdx); // missedLines е В else branch-а, след fetchMexcLivePrice-овия entry branch
    const elseBlock = workerSrc.slice(elseIdx, missedIdx + 300);
    expect(elseBlock).not.toContain('fetchMexcLivePrice');
  });
});

// SL/TP В "ENTRY NOW" WHATSAPP ИЗВЕСТИЕТО (12.12.2026, спешен списък т.5 -
// "потвърди, че и WhatsApp, и Telegram MR предоставят изпълним вход на
// MEXC, TP и SL, а не само актуална цена"). Преди тая промяна известието
// показваше само ENTRY + "MAX CHASE" (structRef - chase-limit референция,
// НЕ действителен стоп-лос) - реална липса, не просто визуално пропускане.
// Реюзва ИЗЦЯЛО buildMrExperimentalSignal (вече MR/Telegram-тествана SL/TP
// логика) - structural проверки, established прецедент за processWatchlistSymbol.
describe('SL/TP в ENTRY NOW CONFIRMED - MEAN REVERSION И TREND CONTINUATION (12.12.2026, т.5)', () => {
  it('MEAN REVERSION клон - slTpForWhatsapp се смята чрез buildMrExperimentalSignal, с ereScanResult като result', () => {
    const idx = workerSrc.indexOf("if (entryResult.status === 'entry') {");
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 3800);
    expect(block).toContain('const slTpForWhatsapp = buildMrExperimentalSignal({');
    expect(block).toContain("matureEntry: { mode: 'mean_reversion', direction: entryResult.direction, triggerClose: entryResult.triggerClose, structRef: entryResult.structRef }");
    expect(block).toContain('result: ereScanResult');
    const slIdx = block.indexOf('🛑 SL:');
    const tpIdx = block.indexOf('🎯 TP:');
    const rrIdx = block.indexOf('⚖️ R:R:');
    expect(slIdx).toBeGreaterThan(-1);
    expect(tpIdx).toBeGreaterThan(slIdx);
    expect(rrIdx).toBeGreaterThan(tpIdx);
  });

  it('TREND CONTINUATION клон - симетрично на MEAN REVERSION (собствен mexcLivePrice fetch, mode="trend_continuation")', () => {
    const idx = workerSrc.lastIndexOf("trendEntryResult.status === 'entry' || trendEntryResult.status === 'missed'");
    expect(idx).toBeGreaterThan(-1);
    // 28.12.2026, DIRECTION & EXECUTION ENGINE (т.1, MR STANDARD интеграция) -
    // прозорецът разширен (2400 -> 3700), за да побере новия direction-regime
    // гейт, вмъкнат ПРЕДИ оригиналното TREND CONTINUATION ENTRY рендиране.
    const block = workerSrc.slice(idx, idx + 3700);
    // Огледално на mean_reversion fetch-а по-горе.
    expect(block).toContain('const trendMexcLivePrice = trendEntryResult.liqFreedMexcQuote ?? await fetchMexcLivePrice(pos.symbol);');
    expect(block).toContain('const slTpForWhatsapp = buildMrExperimentalSignal({');
    expect(block).toContain("matureEntry: { mode: 'trend_continuation', direction: trendEntryResult.direction, triggerClose: trendEntryResult.triggerClose, structRef: trendEntryResult.structRef }");
    const slIdx = block.indexOf('🛑 SL:');
    const tpIdx = block.indexOf('🎯 TP:');
    expect(slIdx).toBeGreaterThan(-1);
    expect(tpIdx).toBeGreaterThan(slIdx);
  });

  it('SL/TP/R:R редовете са null-safe (условен spread - липсваща стойност не чупи известието)', () => {
    const idx = workerSrc.indexOf('const slTpForWhatsapp = buildMrExperimentalSignal({');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 2000);
    expect(block).toContain('...(slTpForWhatsapp?.primarySl != null ? [`🛑 SL:');
    expect(block).toContain('...(slTpForWhatsapp?.primaryTp != null ? [`🎯 TP:');
    expect(block).toContain('...(slTpForWhatsapp?.riskRewardRatio != null ? [`⚖️ R:R:');
  });
});

// ЛОКАЛЕН ИМПУЛС В ENTRY NOW WHATSAPP ИЗВЕСТИЕТО (12.12.2026, директива т.3 -
// "sparkChg1h/4h не замества реалното засичане... Довърши действителното
// интегриране на детектора в активната логика на Signal-scanner за WhatsApp
// и Telegram MR"). Реюзва ereScanResult.c5Closed (вече изтеглен от
// scanSymbolSignals - виж "т.5 follow-up" коментара, нулев нов fetch). CORE/
// Discovery нямат persistent "episode" ledger като MR, затова видимостта е в
// самото ENTRY NOW известие, симетрично MEAN REVERSION/TREND CONTINUATION.
describe('ЛОКАЛЕН ИМПУЛС В ENTRY NOW (12.12.2026, т.3 - "действителното интегриране на детектора")', () => {
  it('MEAN REVERSION клон - localImpulse смятан от detectLocalImpulseMove(ereScanResult.c5Closed, ...), условен ред само при съвпадение на посоката', () => {
    const idx = workerSrc.indexOf("if (entryResult.status === 'entry') {");
    expect(idx).toBeGreaterThan(-1);
    // 25.12.2026, Жокер одит т.10 - прозорецът леко разширен (3800 -> 4000).
    const block = workerSrc.slice(idx, idx + 4000);
    expect(block).toContain('const localImpulse = detectLocalImpulseMove(ereScanResult.c5Closed, Date.now());');
    expect(block).toContain('...(localImpulse && localImpulse.direction === entryResult.direction ? [`💥 ЛОКАЛЕН ИМПУЛС:');
  });
  it('TREND CONTINUATION клон - симетрично, localImpulse.direction сравнен срещу trendEntryResult.direction', () => {
    const idx = workerSrc.lastIndexOf("trendEntryResult.status === 'entry' || trendEntryResult.status === 'missed'");
    expect(idx).toBeGreaterThan(-1);
    // 28.12.2026, DIRECTION & EXECUTION ENGINE (т.1, MR STANDARD интеграция) -
    // прозорецът разширен (2700 -> 3900), виж коментара в теста по-горе.
    const block = workerSrc.slice(idx, idx + 3900);
    expect(block).toContain('const localImpulse = detectLocalImpulseMove(ereScanResult.c5Closed, Date.now());');
    expect(block).toContain('...(localImpulse && localImpulse.direction === trendEntryResult.direction ? [`💥 ЛОКАЛЕН ИМПУЛС:');
  });
  it('редът НЕ гейтва ENTRY - условен spread (отсъствие на импулс/несъвпадение на посоката не чупи известието)', () => {
    const idx = workerSrc.indexOf('const localImpulse = detectLocalImpulseMove(ereScanResult.c5Closed, Date.now());');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 1300);
    expect(block).toMatch(/\.\.\.\(localImpulse && localImpulse\.direction === \w+\.direction \? \[`💥/);
  });
});

// RECALL LONG - MAX CHASE/ZONE ГЕЙТ В WHATSAPP (12.12.2026, реален казус -
// "ENTRY NOW - CONFIRMED" излезе с ENTRY 0.017520 $ И MEXC 0.017540 $, и
// двете над MAX CHASE 0.017440 $). Коренът: slTpForWhatsapp
// (buildMrExperimentalSignal) ВЕЧЕ изчислява notificationSuppressed (виж
// worker-mr-integration.test.js, "RECALL LONG - реален казус 12.12" за самото
// изчисление с точните числа), но WhatsApp send-условието го НИКОГА не
// четеше - гейтваше само по entryQualityTier. Telegram MR
// (processMrPoolMember) ВЕЧЕ проверяваше коректно ("if (!notificationSuppressed
// && !duplicateSuppression.suppressed)") - затова тестовете тук покриват И
// двата канала, симетрично, както е поискано ("в WhatsApp и Telegram MR").
describe('RECALL LONG - MAX CHASE/ZONE suppression гейт на WhatsApp ENTRY NOW изпращането (12.12.2026)', () => {
  it('MEAN REVERSION клон - WhatsApp send-условието проверява И entryQualityTier, И slTpForWhatsapp.notificationSuppressed', () => {
    const idx = workerSrc.indexOf("if (entryResult.entryQualityTier !== 'D'");
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 150);
    expect(block).toContain("if (entryResult.entryQualityTier !== 'D' && !slTpForWhatsapp?.notificationSuppressed) {");
  });
  it('TREND CONTINUATION клон - симетрично, СЪЩОТО slTpForWhatsapp.notificationSuppressed четене', () => {
    const idx = workerSrc.indexOf("if (trendEntryResult.entryQualityTier !== 'D'");
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 150);
    expect(block).toContain("if (trendEntryResult.entryQualityTier !== 'D' && !slTpForWhatsapp?.notificationSuppressed) {");
  });
  // ПОПРАВКА (т.12, 31.12.2026) - реалният sendTelegram вече е изместен в
  // отделната attemptMrSignalDelivery (виж worker-mr-integration.test.js,
  // describe "attemptMrSignalDelivery..."); тук потвърждаваме само че
  // КАНАЛЪТ продължава да проверява notificationSuppressed/duplicateSuppression
  // преди да конструира episode.ss.signalDelivery (гейтваната точка).
  it('Telegram MR (processMrPoolMember) - потвърждение, че КАНАЛЪТ ВЕЧЕ проверява notificationSuppressed преди episode.ss.signalDelivery (не се нуждае от фикс, само потвърждение)', () => {
    const idx = workerSrc.indexOf('if (!notificationSuppressed && !duplicateSuppression.suppressed) {');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 850);
    expect(block).toContain('episode.ss.signalDelivery = buildInitialMrSignalDelivery(text, {');
  });
  it('гейтът е ЧИСТО добавъчен - И (not OR) с entryQualityTier, никога не праща, когато преди не би пратило', () => {
    // Регресия срещу обратна грешка (OR вместо AND би ЗАСЛАБИЛО защитата).
    expect(workerSrc).not.toContain("entryResult.entryQualityTier !== 'D' || !slTpForWhatsapp?.notificationSuppressed");
    expect(workerSrc).not.toContain("trendEntryResult.entryQualityTier !== 'D' || !slTpForWhatsapp?.notificationSuppressed");
  });
});

// (L) MUTED SIGNAL TAGS (17.12.2026 - собственикът одобри "обратим механизъм
// за ограничаване на известията", засега само за проверка на ефекта от
// заглушаване на САМОСТОЯТЕЛНИТЕ squeeze/shift сигнали - "комбинираните
// сигнали, действащите защити и статистиката остават непокътнати").
describe('(L) MUTED SIGNAL TAGS - обратим kill-switch за самостоятелни известия (17.12.2026)', () => {
  describe('getMutedSignalTagsSet - CSV binding -> Set', () => {
    it('липсващ/празен binding -> празен Set (byte-identical поведение по подразбиране)', () => {
      expect(getMutedSignalTagsSet({}).size).toBe(0);
      expect(getMutedSignalTagsSet({ MUTED_SIGNAL_TAGS: '' }).size).toBe(0);
      expect(getMutedSignalTagsSet({ MUTED_SIGNAL_TAGS: '   ' }).size).toBe(0);
      expect(getMutedSignalTagsSet(null).size).toBe(0);
    });
    it('единичен tag', () => {
      expect([...getMutedSignalTagsSet({ MUTED_SIGNAL_TAGS: 'squeeze' })]).toEqual(['squeeze']);
    });
    it('CSV с няколко tag-а, trim-ва whitespace, игнорира празни сегменти (trailing/двойна запетая)', () => {
      const set = getMutedSignalTagsSet({ MUTED_SIGNAL_TAGS: ' squeeze, shift ,, ' });
      expect([...set].sort()).toEqual(['shift', 'squeeze']);
    });
  });

  describe('isSoloMutedSignal - "самостоятелен" = ЦЕЛИЯТ newFired сет е заглушен', () => {
    const muted = new Set(['squeeze', 'shift']);
    it('празен newFiredTypes (нищо ново тоя тик) -> false, никога не спира известие без нов сигнал', () => {
      expect(isSoloMutedSignal([], muted)).toBe(false);
      expect(isSoloMutedSignal(null, muted)).toBe(false);
    });
    it('празен/липсващ mutedTags -> false (kill-switch изключен, нулево поведение)', () => {
      expect(isSoloMutedSignal(['squeeze'], new Set())).toBe(false);
      expect(isSoloMutedSignal(['squeeze'], null)).toBe(false);
    });
    it('самостоятелен заглушен tag (newFiredTypes=["squeeze"]) -> true', () => {
      expect(isSoloMutedSignal(['squeeze'], muted)).toBe(true);
    });
    it('два заглушени tag-а СЪЩИЯ тик (squeeze+shift, и двата заглушени) -> true', () => {
      expect(isSoloMutedSignal(['squeeze', 'shift'], muted)).toBe(true);
    });
    it('КОМБИНИРАН сигнал (заглушен ЗАЕДНО с незаглушен тип, напр. squeeze+impulse) -> false, "комбинираните сигнали... остават непокътнати"', () => {
      expect(isSoloMutedSignal(['squeeze', 'impulse'], muted)).toBe(false);
    });
    it('незаглушен tag сам -> false (напр. flush, изрично запазен от собственика)', () => {
      expect(isSoloMutedSignal(['flush'], muted)).toBe(false);
    });
  });

  describe('wiring - processWatchlistSymbol/scanSymbolSignals', () => {
    it('scanSymbolSignals връща newFiredTypes паралелно на newFired (адитивно поле)', () => {
      const idx = workerSrc.indexOf('newFired: newFired.map(sig => sig.label),');
      expect(idx).toBeGreaterThan(-1);
      const block = workerSrc.slice(idx, idx + 500);
      expect(block).toContain('newFiredTypes: newFired.map(sig => sig.type),');
    });
    it('нотификационният гейт в processWatchlistSymbol проверява !isSoloMutedSignal(newFiredTypes, getMutedSignalTagsSet(env)) ДОПЪЛНИТЕЛНО към newFired.length>0 && majority>=MIN_NOTIFY_SCORE (И, не ИЛИ - чисто ограничаващо, никога не праща, когато преди не би пратило)', () => {
      const idx = workerSrc.indexOf('if (newFired.length > 0 && majority >= MIN_NOTIFY_SCORE');
      expect(idx).toBeGreaterThan(-1);
      const block = workerSrc.slice(idx, idx + 250);
      expect(block).toContain('&& !isSoloMutedSignal(newFiredTypes, getMutedSignalTagsSet(env))) {');
    });
    it('destructure-ът на ereScanResult в processWatchlistSymbol включва newFiredTypes', () => {
      const idxFn = workerSrc.indexOf('async function processWatchlistSymbol(');
      const block = workerSrc.slice(idxFn, idxFn + 500);
      expect(block).toContain('const { newFired, newFiredTypes, activeFired,');
    });
  });

  describe('END-TO-END - реален scanSymbolSignals резултат носи newFiredTypes, byte-identical без MUTED_SIGNAL_TAGS', () => {
    it('newFiredTypes е масив (празен при нулев newFired за символ без данни), getMutedSignalTagsSet/isSoloMutedSignal не се включват без binding', async () => {
      globalThis.fetch = async () => new Response(JSON.stringify([]), { status: 200 });
      const kv = { get: async () => null, put: async () => {} };
      const result = await scanSymbolSignals({ ALERT_STATE: kv }, 'NODATAUSDT');
      expect(Array.isArray(result.newFiredTypes)).toBe(true);
      expect(result.newFiredTypes.length).toBe(result.newFired.length);
      expect(isSoloMutedSignal(result.newFiredTypes, getMutedSignalTagsSet({}))).toBe(false);
    });
  });
});

// LIQ-ОСВОБОДЕНИ ВХОДОВЕ - СОБСТВЕН R:R ГЕЙТ (25.12.2026, Жокер одит т.10 -
// точен цитат: "LIQ — CASCADE защитата е запазена, GRAVITY е премахнат. Но
// освободените LIQ входове минават през стария STANDARD праг за нетно R:R
// 1.0, не 1.30. При липсващо R:R той не блокира."). calcLiqFreedNetRrGate е
// чиста функция, извикана САМО когато liqFreedByExperimentalV2===true
// (scanSymbolSignals, MEAN_REVERSION и TREND_CONTINUATION блоковете) -
// директни unit тестове тук, по спецификацията от т.5 на поправката: LONG/
// SHORT × двата режима, R:R 1.29 блокиран, R:R 1.30 допустим, липсващо R:R
// блокиран, невалидна MEXC цена блокиран, CASCADE остава твърд VETO.
describe('calcLiqFreedNetRrGate (25.12.2026, Жокер одит т.10)', () => {
  const NOW = 1801000000000;
  const mexcQuoteAt = (price) => ({ price, bid: price - 0.01, ask: price + 0.01, venue: 'mexc_futures', amount24: 1e7, candleAt: NOW });

  // "Качествен сигнал" LONG фикстура (структурно SL=95, TP=110, maxChase=130,
  // costs.totalCostPct=0.1 фиксиран - само taker fee x2, без funding/spread/
  // slippage за тая фикстура) - реюзната 1-към-1 от (G) buildMrExperimentalSignal
  // по-горе в worker-mr-integration.test.js, за да не изобретяваме нова структура.
  const longResult = {
    price: 100, atr1h: 2, support: 95, resistance: 140, vpVal: 93, vpVah: 150,
    targetDirection: 'long', targetPrice: 115,
    liqGravityDirection: 'long', liqGravityClusterPrice: 120, liqGravityClusterUsd: 500000,
    targetMagnets: [{ price: 110 }],
  };
  const longBase = { direction: 'long', entryPrice: 100, structRef: 130, result: longResult, now: NOW };

  // Огледална SHORT фикстура (SL=105, TP=90, maxChase=70, СЪЩОТО costs.totalCostPct=0.1).
  const shortResult = {
    price: 100, atr1h: 2, support: 60, resistance: 105, vpVal: 50, vpVah: 107,
    targetDirection: 'short', targetPrice: 85,
    liqGravityDirection: 'short', liqGravityClusterPrice: 80, liqGravityClusterUsd: 500000,
    targetMagnets: [{ price: 90 }],
  };
  const shortBase = { direction: 'short', entryPrice: 100, structRef: 70, result: shortResult, now: NOW };

  for (const mode of ['mean_reversion', 'trend_continuation']) {
    describe(`режим: ${mode}`, () => {
      // MEXC цените по-долу са намерени чрез бисекция на самата
      // calcLiqFreedNetRrGate, така че netRiskRewardRatio да падне ТОЧНО на
      // 1.30/1.29 (прага е LIQ_FREED_MIN_NET_RR=1.30, стриктно < блокира) -
      // не произволни числа.
      it('LONG - R:R 1.29 (под прага) - блокиран, reason=liq_freed_net_rr_below_threshold', () => {
        const gate = calcLiqFreedNetRrGate({ ...longBase, mode, mexcLivePrice: mexcQuoteAt(101.41879954107026) });
        expect(gate.passed).toBe(false);
        expect(gate.reason).toBe('liq_freed_net_rr_below_threshold');
        expect(gate.netRiskRewardRatio).toBeCloseTo(1.29, 6);
        expect(gate.netRiskRewardRatio).toBeLessThan(LIQ_FREED_MIN_NET_RR);
      });
      it('LONG - R:R 1.30 (на прага) - допустим при изпълнени останали условия', () => {
        const gate = calcLiqFreedNetRrGate({ ...longBase, mode, mexcLivePrice: mexcQuoteAt(101.3903487816531) });
        expect(gate.passed).toBe(true);
        expect(gate.reason).toBeNull();
        expect(gate.netRiskRewardRatio).toBeCloseTo(1.30, 6);
        expect(gate.primarySl).toBe(95);
        expect(gate.primaryTp).toBe(110);
        expect(gate.maxChase).toBe(130);
      });
      it('SHORT - R:R 1.29 (под прага) - блокиран, reason=liq_freed_net_rr_below_threshold', () => {
        const gate = calcLiqFreedNetRrGate({ ...shortBase, mode, mexcLivePrice: mexcQuoteAt(98.57836001940808) });
        expect(gate.passed).toBe(false);
        expect(gate.reason).toBe('liq_freed_net_rr_below_threshold');
        expect(gate.netRiskRewardRatio).toBeCloseTo(1.29, 6);
      });
      it('SHORT - R:R 1.30 (на прага) - допустим при изпълнени останали условия', () => {
        const gate = calcLiqFreedNetRrGate({ ...shortBase, mode, mexcLivePrice: mexcQuoteAt(98.60686773730254) });
        expect(gate.passed).toBe(true);
        expect(gate.reason).toBeNull();
        expect(gate.netRiskRewardRatio).toBeCloseTo(1.30, 6);
        expect(gate.primarySl).toBe(105);
        expect(gate.primaryTp).toBe(90);
        expect(gate.maxChase).toBe(70);
      });
    });
  }

  // "Липсващо R:R - блокиран" (т.5) - без никаква структурна референция
  // (support/resistance/VP/target/ATR/structRef всички null), SL/TP/MAX
  // CHASE кандидатите остават празни -> нито R:R, нито вход.
  it('липсваща структурна референция -> null SL/TP/maxChase -> блокиран, reason=liq_freed_missing_sl_tp_maxchase, R:R=null', () => {
    const emptyResult = {
      price: 100, atr1h: null, support: null, resistance: null, vpVal: null, vpVah: null,
      targetDirection: null, targetPrice: null, targetMagnets: [],
    };
    const gate = calcLiqFreedNetRrGate({
      direction: 'long', mode: 'mean_reversion', entryPrice: 100, structRef: null,
      result: emptyResult, mexcLivePrice: mexcQuoteAt(100), now: NOW,
    });
    expect(gate.passed).toBe(false);
    expect(gate.reason).toBe('liq_freed_missing_sl_tp_maxchase');
    expect(gate.netRiskRewardRatio).toBeNull();
    expect(gate.primarySl).toBeNull();
    expect(gate.primaryTp).toBeNull();
    expect(gate.maxChase).toBeNull();
  });

  // "Невалидна MEXC цена - блокиран" (т.5) - реюзва СЪЩАТА
  // calcMexcExecutionConfirmed проверка като EARLY ENTRY (Жокер одит т.7),
  // покрива всеки неин неуспешен клон поотделно.
  describe('невалидна/липсваща MEXC цена -> блокиран, reason=liq_freed_mexc_price_unconfirmed', () => {
    it('mexcLivePrice===null', () => {
      const gate = calcLiqFreedNetRrGate({ ...longBase, mode: 'mean_reversion', mexcLivePrice: null });
      expect(gate.passed).toBe(false);
      expect(gate.reason).toBe('liq_freed_mexc_price_unconfirmed');
      expect(gate.netRiskRewardRatio).toBeNull();
    });
    it('грешно venue (spot, не mexc_futures)', () => {
      const gate = calcLiqFreedNetRrGate({ ...longBase, mode: 'mean_reversion', mexcLivePrice: { ...mexcQuoteAt(101), venue: 'mexc_spot' } });
      expect(gate.passed).toBe(false);
      expect(gate.reason).toBe('liq_freed_mexc_price_unconfirmed');
    });
    it('невалиден bid/ask (bid >= ask)', () => {
      const gate = calcLiqFreedNetRrGate({ ...longBase, mode: 'mean_reversion', mexcLivePrice: { ...mexcQuoteAt(101), bid: 101.5, ask: 101.0 } });
      expect(gate.passed).toBe(false);
      expect(gate.reason).toBe('liq_freed_mexc_price_unconfirmed');
    });
    it('остаряла котировка (candleAt по-стар от MR_MEXC_QUOTE_MAX_AGE_MS)', () => {
      const gate = calcLiqFreedNetRrGate({ ...longBase, mode: 'mean_reversion', mexcLivePrice: { ...mexcQuoteAt(101), candleAt: NOW - 120000 } });
      expect(gate.passed).toBe(false);
      expect(gate.reason).toBe('liq_freed_mexc_price_unconfirmed');
    });
    it('недостатъчен 24ч обем (amount24 под MR_MEXC_MIN_AMOUNT24_USDT)', () => {
      const gate = calcLiqFreedNetRrGate({ ...longBase, mode: 'mean_reversion', mexcLivePrice: { ...mexcQuoteAt(101), amount24: 1 } });
      expect(gate.passed).toBe(false);
      expect(gate.reason).toBe('liq_freed_mexc_price_unconfirmed');
    });
  });

  // "Противоположен CASCADE - VETO" (т.5) - calcLiqFreedNetRrGate НИКОГА не
  // се извиква в тоя случай: liqFreedByExperimentalV2 е дефиниран (виж
  // wiring-а по-долу) като `liqVetoV2.veto === false` - когато CASCADE
  // VETO-ва (liqVetoV2.veto===true), liqFreedByExperimentalV2 е false И
  // entryResult.status вече е 'veto' от СЪЩЕСТВУВАЩАТА (непроменена) LIQ
  // VETO V2 логика по-горе - структурно невъзможно тая функция да omekчи/
  // overwrite-не твърд CASCADE veto. Structural проверка на самия wiring,
  // огледално на established прецедент другаде в тоя файл.
  it('wiring: гейтът се вика САМО при liqFreedByExperimentalV2===true (което изисква liqVetoV2.veto===false) - CASCADE VETO е непроменен и печели', () => {
    const idxMr = workerSrc.indexOf("if (entryResult.status === 'entry' && liqFreedByExperimentalV2) {");
    const idxTc = workerSrc.indexOf("if (trendEntryResult.status === 'entry' && liqFreedByExperimentalV2) {");
    expect(idxMr).toBeGreaterThan(-1);
    expect(idxTc).toBeGreaterThan(-1);
    const defMr = workerSrc.indexOf('const liqFreedByExperimentalV2 = liqLiveEnabled &&');
    const defTc = workerSrc.indexOf('const liqFreedByExperimentalV2 = liqLiveEnabled &&', defMr + 1);
    expect(defMr).toBeGreaterThan(-1);
    expect(defTc).toBeGreaterThan(defMr);
    expect(defMr).toBeLessThan(idxMr);
    expect(defTc).toBeLessThan(idxTc);
    // дефиницията изисква liqVetoV2.veto === false - CASCADE veto (true) го изключва
    expect(workerSrc.slice(defMr, defMr + 200)).toContain('liqVetoV2.veto === false');
    expect(workerSrc.slice(defTc, defTc + 200)).toContain('liqVetoV2.veto === false');
  });
});
