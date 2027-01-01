// EARLY ENTRY — VOLUME SHADOW (27.12.2026) - измервания, 4 модела, проследяване,
// честна TOP5 причина и доказателства за изолация от ORIGINAL/REVERSE.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import worker, {
  EARLY_ENTRY_VOLUME_SHADOW_VERSION, EV_SHADOW_THRESHOLDS, EV_SHADOW_COHORT_PERCENTILES, EV_SHADOW_MAX_OPPORTUNITIES,
  readMrHandoffMarketCap, buildMrEpisodeFromEvent, buildEarlyEntryVolumeShadowMetrics, evaluateEarlyEntryVolumeShadowModels,
  recordEarlyEntryVolumeShadowGateCall, advanceEarlyEntryVolumeShadow, buildEarlyEntryVolumeShadowReport,
  buildTop5VolumeDiagnostics, formatTop5VolumeDiagnostics, fetchOpenInterestHistWorker,
  evaluateEarlyEntryGateLive, evaluateEarlyEntryShadowForMember, attemptEarlyEntryLivePromotion,
  evaluateTop5CandidateForEpisode, buildQueueImpulseTop5Message, detectFreshImpulseAtr,
  evaluateQueueImpulseForQueuedMember, resolveOrphanEarlyEntryOutcome, processMrPoolMember,
  isEarlyEntryVolumeShadowEnabled, armEarlyEntryVolumeShadow,
} from './worker/worker.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const ON = { EARLY_ENTRY_VOLUME_SHADOW_ENABLED: '1' }; // kill-switch включен; изключеното състояние е в (11)
const BASE = 1_800_000_000_000, SPAN = 300000;
const candle = (openTime, open, high, low, close, volume = 1000) => ({ openTime, open, high, low, close, volume });

// СЪЩАТА форма като buildMaxChaseEligibleFixture в worker-early-entry-live-gate.test.js.
function fixture({ lastVolume = 1500, inputs = {}, c15Closed } = {}) {
  const c5 = [];
  for (let i = 0; i < 76; i++) c5.push(candle(BASE + i * SPAN, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(BASE + 76 * SPAN, 100, 100.05, 99.8, 99.95, 1000));
  c5.push(candle(BASE + 77 * SPAN, 99.95, 100.05, 99.9, 100.0, 1050));
  c5.push(candle(BASE + 78 * SPAN, 100.0, 100.1, 99.95, 100.05, 1100));
  c5.push(candle(BASE + 79 * SPAN, 100.05, 100.2, 100.0, 100.2, lastVolume));
  const now = BASE + 80 * SPAN + 60000;
  return { now, marketResult: {
    price: 100.2, atr1h: 2, support: 98, resistance: null, vpVal: null, vpVah: null,
    targetDirection: 'long', targetPrice: 110, targetMagnets: [], c5Closed: c5, c15Closed,
    volumeShadowInputs: { klineSource: 'binance', ...inputs },
  } };
}
// ΔOI15м = +3%, OI = $2m; оборот15м ~ $285k -> оборот/OI ~ 0.14; taker buy 60%.
function flowInputs(now, { buy = 60, oiEnd = 103 } = {}) {
  const t0 = now - 60000 - 3 * SPAN;
  return {
    oiHist: [0, 1, 2, 3].map(i => ({ time: t0 + i * SPAN, oi: i === 3 ? oiEnd : 100, oiUsd: 2_000_000 })),
    takerHist: [{ time: now - 60000 - SPAN, buyVol: buy, sellVol: 100 - buy }],
    spotTakerHist: [{ time: now - 60000 - SPAN, buyVol: 10, sellVol: 90 }],
    fundingPct: 0.01,
  };
}
function mexcRouter(price, now, log = []) {
  return async (url) => {
    const s = String(url); log.push(s.split('?')[0]);
    if (s.includes('/contract/ticker')) return new Response(JSON.stringify({ success: true, data: { lastPrice: String(price), bid1: String(price - 0.01), ask1: String(price + 0.01), fundingRate: '0.0001', amount24: '500000', timestamp: now } }), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
}
const gateCall = (episode, marketResult, now, { fromA = true, fromB = false } = {}) => {
  const impulse = detectFreshImpulseAtr(marketResult.c5Closed, now);
  const gate = evaluateEarlyEntryGateLive({ direction: 'long', impulse, marketResult });
  armEarlyEntryVolumeShadow(ON, episode);
  recordEarlyEntryVolumeShadowGateCall(episode, { direction: 'long', fromA, fromB, impulse, gate, marketResult, now });
  return { impulse, gate };
};
const metricsFor = (opts, extra = {}) => {
  const { now, marketResult } = fixture(opts);
  if (opts?.flow) Object.assign(marketResult.volumeShadowInputs, flowInputs(now, opts.flow));
  const impulse = detectFreshImpulseAtr(marketResult.c5Closed, now);
  return { now, marketResult, m: buildEarlyEntryVolumeShadowMetrics({ direction: 'long', impulse, marketResult, now, ...extra }) };
};

describe('(1) Изолация - непроменен ORIGINAL/REVERSE код', () => {
  // sha256 (първите 16) на изходния текст на всяка функция, взети от main@12dbe2e,
  // ПРЕДИ volume shadow. Съзнателна бъдеща промяна на функцията изисква нов хеш.
  //
  // DIRECTION & EXECUTION ENGINE (28.12.2026, собственик, изрично одобрение
  // след МАГМА казус - "Очаквам... реализация на работен branch") - ЕДИНСТВЕНОТО
  // изрично одобрено изключение от тая изолация откакто бе създадена: 4-те
  // функции по-долу (detectFreshImpulseAtr/writeEarlyEntry/
  // attemptEarlyEntryConflictResolution/attemptEarlyEntryLivePromotion) вече
  // СЪЗНАТЕЛНО пипнати от resolveEarlyEntryDirectionRegime wiring-а (виж
  // коментарите там) - хешовете тук обновени към ТАЗИ нова, одобрена версия,
  // не към старата main@12dbe2e. Всички останали 19 функции в тоя списък
  // остават НЕПРОМЕНЕНИ/байт-идентични - продължават да доказват, че
  // VOLUME SHADOW/REVERSE EXPERIMENTAL изолацията е незасегната.
  const FROZEN = {
    calcMedian: '784dcacaf4691a35',
    evaluateEarlyEntryGate: '8f6c02c8a95bfd0a',
    evaluateEarlyEntryGateFlexible: '47a1ee3bb9193492',
    evaluateEarlyEntryGateLive: 'fc53db47700a0cc0',
    evaluateEarlyEntry15mStructureConfirmed: 'e6637e3b2b2ed807',
    detectFreshImpulseAtr: '229f10242f383c3a', // DIRECTION & EXECUTION ENGINE, 28.12.2026 - breakoutConfirmed+opposite
    evaluateEarlyEntryLiveEval: '22b2fb79bc1292a9',
    writeEarlyEntry: 'f1f6e9a5a40b2f8f', // DIRECTION & EXECUTION ENGINE, 28.12.2026 - directionRegime+managementPlan
    evaluateEarlyEntryIndependentAB: '221efd036d65f971',
    attemptEarlyEntryConflictResolution: '30a521018821dd82', // ЕТАП II независима ревизия, 1.1.2027 (собственик, блокиращ проблем №1) - bothViable клонът вече ВИНАГИ записва `at: now` (не наследява стар `?? now`) - ПРЕДИ тая поправка персистиращ конфликт "замразяваше" at на първия тик, processMrPoolMember-овата `at===now` свежест проверка преставаше да вижда конфликта от втория тик нататък (WAIT->SHORT въпреки bothViable)
    attemptEarlyEntryLivePromotion: 'ad8f7986926346b4', // ЕТАП II ревизия, т.1 ВТОРИ КРЪГ, 31.12.2026 (независим преглед на собственика) - MR STANDARD (result.trendEntryResult/entryResult) добавен в conflict Set-а, огледално на RELOAD, само като conflict сигнал (виж коментара в самата функция)
    attemptEarlyEntryDelivery: '4c81141b3f8add2a',
    buildEarlyEntryNotificationText: 'b0582ca4a72f886e',
    isEarlyEntryReverseExperimentalEnabled: '305d686f4679e180',
    isEarlyEntryReverseWhatsAppEnabled: '4a8f6f9db5c93a7a',
    buildReverseEarlyEntryExperimental: '29602a8c4b8e06be',
    attachReverseEarlyEntryExperimental: '626246296f612628',
    buildReverseEarlyEntryNotificationText: 'f39e593e56f9a0fa',
    attemptReverseEarlyEntryDelivery: 'd94b760cd81968e3',
    resolveReverseEarlyEntryOutcome: '806d7a8e7f1da6e1',
    hasPendingReverseOutcome: '8ed7d5f7fbf87654',
    resolveFirstTouchOutcomeGeneric: 'e7e8f69fcf015936',
    sendTelegram: '46307661bd409563', // ФИНАЛНА РЕВИЗИЯ (df948d5, независима ревизия на собственика) - sendTelegram вече парсва и валидира самото Telegram JSON тяло (ok:true+result.message_id -> 'sent'; ok:false+error_code -> 'failed'; 5xx -> 'unknown' (gateway_error label); всичко останало невалидно/неочаквано -> 'unknown' (ambiguous_response label), без status). Само transport-a промяна - изолацията на EARLY ENTRY/VOLUME SHADOW business логиката остава незасегната.
    sendWhatsApp: 'e2f7583eed676b33',
  };
  const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');
  for (const [name, hash] of Object.entries(FROZEN)) {
    it(`${name} е байт-за-байт като в main@12dbe2e`, () => {
      const m = src.match(new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`));
      expect(createHash('sha256').update(m[0].trim()).digest('hex').slice(0, 16)).toBe(hash);
    });
  }
  it('праговете на гейтовете са непроменени', () => {
    for (const line of ['EARLY_ENTRY_GATE_IMPULSE_ATR_MULT = 0.8;', 'EARLY_ENTRY_GATE_VOLUME_MEDIAN_MULT = 1.3;', 'EARLY_ENTRY_GATE_VOLUME_LOOKBACK = 20;',
      'EARLY_ENTRY_GATE_FLEX_TIER1_VOLUME_MULT = 1.30;', 'EARLY_ENTRY_GATE_FLEX_TIER2_VOLUME_MULT = 1.15;',
      'EARLY_ENTRY_GATE_LIVE_IMPULSE_ATR_MULT = 0.50;', 'EARLY_ENTRY_GATE_LIVE_VOLUME_MEDIAN_MULT = 1.00;']) expect(src).toContain(`const ${line}`);
  });
  it('SHADOW блокът не съдържа мрежа, известие, KV запис или env', () => {
    const block = src.slice(src.indexOf('const EARLY_ENTRY_VOLUME_SHADOW_VERSION'), src.indexOf('// ЖОКЕР ОДИТ Т.16 (25.12.2026, допълнение на собственика) - "EARLY ENTRY'));
    expect(block.length).toBeGreaterThan(5000);
    expect(block).not.toMatch(/fetch\w*\(|sendTelegram|sendWhatsApp|saveMrEpisode\(|ALERT_STATE|\benv\b|\bawait\b/);
  });
  for (const lastVolume of [1500, 700]) {
    it(`решение, доставка и мрежови заявки са еднакви с работещ и с чупещ се SHADOW (обем ${lastVolume})`, async () => {
      const run = async (broken) => {
        const { now, marketResult } = fixture({ lastVolume });
        const at = BASE + 79 * SPAN + 60000 + SPAN;
        const log = [];
        globalThis.fetch = mexcRouter(100.2, now, log);
        const realNow = Date.now; Date.now = () => at;
        const episode = { id: 'iso', symbol: 'ISOUSDT', ss: {} };
        if (broken) Object.defineProperty(episode, 'earlyEntryVolumeShadow', { enumerable: false, get() { throw new Error('boom'); } });
        try {
          evaluateEarlyEntryShadowForMember(episode, marketResult, now);
          armEarlyEntryVolumeShadow(ON, episode);
          await attemptEarlyEntryLivePromotion({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c', EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' }, episode, marketResult, now);
        } finally { Date.now = realNow; }
        const { earlyEntryVolumeShadow, ...rest } = broken ? { ...episode } : episode;
        return { rest: JSON.stringify(rest), log, shadow: earlyEntryVolumeShadow };
      };
      const ok = await run(false), broken = await run(true);
      expect(ok.rest).toBe(broken.rest);
      expect(ok.log).toEqual(broken.log);
      expect(ok.shadow.opportunities.length).toBeGreaterThan(0);
      if (lastVolume === 700) { expect(ok.log).toEqual([]); expect(JSON.parse(ok.rest).earlyEntry).toBeUndefined(); }
      else { expect(JSON.parse(ok.rest).earlyEntry.reverseExperimental).toBeTruthy(); }
    }, 20000);
  }
});

describe('(2) Market cap - само от MR handoff mcap_usd/mcap_at', () => {
  const now = BASE;
  it('приема ISO и unix секунди', () => {
    expect(readMrHandoffMarketCap({ mcap_usd: 5e7, mcap_at: new Date(now).toISOString() })).toEqual({ usd: 5e7, at: now, source: 'mr_handoff_mcap_usd' });
    expect(readMrHandoffMarketCap({ mcap_usd: 5e7, mcap_at: now / 1000 }).at).toBe(now);
  });
  it('липсващо/невалидно/без timestamp -> null; oi_mcap и FDV никога не се ползват', () => {
    for (const ev of [{}, { mcap_usd: null, mcap_at: now / 1000 }, { mcap_usd: 0, mcap_at: now / 1000 }, { mcap_usd: '5', mcap_at: now / 1000 }, { mcap_usd: 5e7 }, { mcap_usd: 5e7, mcap_at: 'x' },
      { oi_mcap: 0.25, oi_usd: 1e6, fdv_usd: 9e9, fully_diluted_valuation: 9e9, mcap_at: now / 1000 }]) expect(readMrHandoffMarketCap(ev)).toBeNull();
  });
  it('днешното събитие (без полетата) дава episode без нов ключ; с полетата - mrMarketCap', () => {
    const ev = { id: 'e', oi_mcap: 0.25, times: { detected: 1 } };
    expect('mrMarketCap' in buildMrEpisodeFromEvent(ev, 'XUSDT', now)).toBe(false);
    expect(buildMrEpisodeFromEvent({ ...ev, mcap_usd: 5e7, mcap_at: now / 1000 }, 'XUSDT', now).mrMarketCap.usd).toBe(5e7);
  });
  it('липсва -> null/UNKNOWN навсякъде, никога 0', () => {
    const { m } = metricsFor({ flow: {} });
    expect(m.marketCap).toMatchObject({ circulatingMarketCapUsd: null, marketCapSource: 'UNKNOWN', unknownReason: 'not_in_mr_handoff' });
    for (const f of [...Object.values(m.futures.turnoverToMcap), m.futures.oiToMcap]) expect(f).toMatchObject({ value: null, freshness: 'UNKNOWN' });
  });
  it('граница на свежест 6ч; бъдещ timestamp се отхвърля', () => {
    const { now: t } = fixture();
    const at = (age) => metricsFor({}, { mrMarketCap: { usd: 1e8, at: t - age, source: 'mr_handoff_mcap_usd' } }).m;
    const ok = at(6 * 3600000);
    expect(ok.marketCap).toMatchObject({ circulatingMarketCapUsd: 1e8, marketCapSource: 'mr_handoff_mcap_usd', marketCapAgeMin: 360, bucket: '50m_250m' });
    expect(ok.futures.turnoverToMcap.m5.value).toBeCloseTo(1500 * (100.2 + 100.0 + 100.2) / 3 / 1e8, 12);
    expect(at(6 * 3600000 + 1).marketCap).toMatchObject({ circulatingMarketCapUsd: null, marketCapSource: 'UNKNOWN', unknownReason: 'stale' });
    expect(at(-3600000).marketCap.unknownReason).toBe('timestamp_in_future');
  });
});

describe('(3) Измервания - източници, разграничаване, UNKNOWN', () => {
  it('относителният обем е точно числата на гейта', () => {
    const { m, marketResult, now } = metricsFor({ lastVolume: 700 });
    const gate = evaluateEarlyEntryGateLive({ direction: 'long', impulse: detectFreshImpulseAtr(marketResult.c5Closed, now), marketResult });
    expect(gate.reason).toBe('volume_below_live_threshold');
    expect([m.relativeVolume.lastVolume, m.relativeVolume.medianVol]).toEqual([gate.lastVolume, gate.medianVol]);
    expect(m.relativeVolume.value).toBe(0.7);
  });
  it('MEXC futures (обем в контракти) и неизвестен източник -> USD оборот UNKNOWN; MEXC spot само в spot', () => {
    for (const klineSource of ['mexc_futures', undefined]) {
      const { m } = metricsFor({ inputs: { klineSource } });
      expect(m.futures.turnoverUsd.m5.value).toBeNull(); expect(m.spot.turnoverUsd.m5.value).toBeNull();
    }
    const { m } = metricsFor({ inputs: { klineSource: 'mexc_spot' } });
    expect(m.futures.turnoverUsd.m5.value).toBeNull(); expect(m.spot.turnoverUsd.m5.value).toBeGreaterThan(0);
  });
  it('futures/spot taker са отделни; незатворен период не се ползва; остаряло OI не участва', () => {
    const { m, now, marketResult } = metricsFor({ flow: {} });
    expect(m.futures.takerBuyPct.value).toBe(60); expect(m.spot.takerBuyPct.value).toBe(10);
    marketResult.volumeShadowInputs.takerHist.push({ time: now - 60000, buyVol: 1, sellVol: 99 });
    marketResult.volumeShadowInputs.oiHist.forEach(o => { o.time -= 3600000; });
    const m2 = buildEarlyEntryVolumeShadowMetrics({ direction: 'long', impulse: detectFreshImpulseAtr(marketResult.c5Closed, now), marketResult, now });
    expect(m2.futures.takerBuyPct.value).toBe(60);
    expect(m2.futures.openInterestUsd.freshness).toBe('stale');
    expect(m2.futures.turnoverToOi.m15.value).toBeNull();
    expect(evaluateEarlyEntryVolumeShadowModels(m2, 'long').m2x).toBe('UNKNOWN');
  });
  it('дупка в свещите -> 15м оборот UNKNOWN, не занижена сума', () => {
    const { marketResult, now } = fixture();
    marketResult.c5Closed.splice(-2, 1);
    const m = buildEarlyEntryVolumeShadowMetrics({ direction: 'long', impulse: null, marketResult, now });
    expect(m.futures.turnoverUsd.m15.value).toBeNull(); expect(m.futures.turnoverUsd.m5.value).toBeGreaterThan(0);
  });
  it('fetchOpenInterestHistWorker - една заявка, oiUsd добавено, липсващо -> null', async () => {
    let n = 0;
    globalThis.fetch = async () => { n++; return new Response(JSON.stringify([{ timestamp: 1, sumOpenInterest: '10', sumOpenInterestValue: '500' }, { timestamp: 2, sumOpenInterest: '11' }])); };
    expect(await fetchOpenInterestHistWorker({ RELAY_URL: 'https://r', RELAY_TOKEN: 't' }, 'XUSDT')).toEqual([{ time: 1, oi: 10, oiUsd: 500 }, { time: 2, oi: 11, oiUsd: null }]);
    expect(n).toBe(1);
  });
});

describe('(4) Моделите - заковани прагове', () => {
  const mcap = (now) => ({ mrMarketCap: { usd: 1e8, at: now, source: 'mr_handoff_mcap_usd' } });
  const P = { 'binance_futures|50m_250m': { p60_5m: 0.0005, p60_15m: 0.001 } };
  it('праговете и празната percentile таблица са заключени към версията', () => {
    expect(EARLY_ENTRY_VOLUME_SHADOW_VERSION).toBe('evs-v1');
    expect(EV_SHADOW_THRESHOLDS).toEqual({ relVolMin: 0.6, mcapPercentileRank: 60, oiToMcapMax: 1, turnover15mToOiMin: 0.02, oiDelta15mMinPct: -2, takerDirectionalSharePct: 52 });
    expect(EV_SHADOW_COHORT_PERCENTILES).toEqual({});
  });
  it('0.70x обем: контрол FAIL, 2x/3x PASS; m1-m3 UNKNOWN без mcap и без калибрация', () => {
    const { m, now } = metricsFor({ lastVolume: 700, flow: {} });
    expect(evaluateEarlyEntryVolumeShadowModels(m, 'long')).toMatchObject({ m0: 'FAIL', m1: 'UNKNOWN', m2: 'UNKNOWN', m3: 'UNKNOWN', m2x: 'PASS', m3x: 'PASS' });
    const withCap = metricsFor({ lastVolume: 700, flow: {} }, mcap(now)).m;
    expect(evaluateEarlyEntryVolumeShadowModels(withCap, 'long').m1).toBe('UNKNOWN');
    expect(evaluateEarlyEntryVolumeShadowModels(withCap, 'long', P)).toMatchObject({ m0: 'FAIL', m1: 'PASS', m2: 'PASS', m3: 'PASS' });
  });
  it('под 0.60x всичко е FAIL дори при непозната mcap', () => {
    expect(evaluateEarlyEntryVolumeShadowModels(metricsFor({ lastVolume: 590, flow: {} }).m, 'long')).toMatchObject({ m1: 'FAIL', m2: 'FAIL', m3: 'FAIL', m2x: 'FAIL', m3x: 'FAIL' });
  });
  it('срещуположен taker спира само 3; разтоварване на OI спира 2 и 3', () => {
    expect(evaluateEarlyEntryVolumeShadowModels(metricsFor({ flow: { buy: 45 } }).m, 'long')).toMatchObject({ m2x: 'PASS', m3x: 'FAIL' });
    expect(evaluateEarlyEntryVolumeShadowModels(metricsFor({ flow: { oiEnd: 97 } }).m, 'long')).toMatchObject({ m2x: 'FAIL', m3x: 'FAIL' });
  });
  it('funding не влияе на нито един модел', () => {
    const a = metricsFor({ flow: {} }).m, b = structuredClone(a);
    b.futures.fundingPct.value = -5;
    expect(evaluateEarlyEntryVolumeShadowModels(b, 'long')).toEqual(evaluateEarlyEntryVolumeShadowModels(a, 'long'));
  });
});

describe('(5) Проследяване и отчет', () => {
  const setup = (lastVolume) => {
    const { now, marketResult } = fixture({ lastVolume });
    Object.assign(marketResult.volumeShadowInputs, flowInputs(now));
    return { now, marketResult, episode: { id: 'x', symbol: 'XUSDT', ss: {} } };
  };
  // Свещи след входа: тих път, после (по избор) TP на избрана свещ.
  const after = (marketResult, n, tpAt = null) => ({ ...marketResult, c5Closed: [...marketResult.c5Closed,
    ...Array.from({ length: n }, (_, i) => candle(BASE + (80 + i) * SPAN, 100.2, i === tpAt ? 111 : 100.4, 100.0, 100.2, 1000))] });

  it('блокиран само от обема: записан, "спасен" от 2x/3x, TP с нетно R след разход', () => {
    const { now, marketResult, episode } = setup(700);
    const { gate } = gateCall(episode, marketResult, now);
    expect(gate.eligible).toBe(false);
    const opp = episode.earlyEntryVolumeShadow.opportunities[0];
    expect(opp.reasons).toEqual({ volume_below_live_threshold: 1 });
    expect(opp.tracks.m0.lock).toBeNull(); expect(opp.tracks.m1.lock).toBeNull();
    for (const k of ['m2x', 'm3x', 'ref']) expect(opp.tracks[k].entry.at).toBe(now);
    advanceEarlyEntryVolumeShadow(ON, episode, after(marketResult, 10, 5), BASE + 90 * SPAN + 1000);
    const o = opp.tracks.m2x.outcome, en = opp.tracks.m2x.entry;
    expect(o.result).toBe('TP');
    const risk = (en.price - en.sl) / en.price * 100;
    expect(o.netR).toBeCloseTo(((en.tp - en.price) / en.price * 100 - 0.15) / risk, 2);
    expect(o.mfePct).toBeGreaterThan(5);
    const r = buildEarlyEntryVolumeShadowReport([episode], { now: BASE + 90 * SPAN });
    const g = r.groups.a_long;
    expect(g.models.m2x.saved).toMatchObject({ entries: 1, tp: 1, nNetR: 1 });
    expect(g.models.m0.allEntries.entries).toBe(0); expect(g.blockedOnlyByVolumeBaseline.entries).toBe(1);
    expect(r.groups.a_short.opportunities + r.groups.b_long.opportunities + r.groups.b_short.opportunities).toBe(0);
    expect(r.marketCapCoverage).toMatchObject({ known: 0, unknown: 1, unknownReasons: { not_in_mr_handoff: 1 } });
  });
  it('gate-passed, но отхвърлен от 3x -> "загубен"; EXPIRED чак след 360 мин', () => {
    const { now, marketResult, episode } = setup(1500);
    marketResult.volumeShadowInputs.takerHist[0] = { ...marketResult.volumeShadowInputs.takerHist[0], buyVol: 30, sellVol: 70 };
    gateCall(episode, marketResult, now);
    const t = episode.earlyEntryVolumeShadow.opportunities[0].tracks;
    advanceEarlyEntryVolumeShadow(ON, episode, after(marketResult, 60), BASE + 140 * SPAN);
    expect(t.m0.outcome).toBeNull();
    advanceEarlyEntryVolumeShadow(ON, episode, after(marketResult, 76), BASE + 156 * SPAN + 1000);
    expect(t.m0.outcome.result).toBe('EXPIRED'); expect(t.m0.outcome.netR).toBeLessThan(0);
    const m = buildEarlyEntryVolumeShadowReport([episode], { now: BASE + 157 * SPAN }).groups.a_long.models;
    expect(m.m3x.lost).toMatchObject({ entries: 1, expired: 1 }); expect(m.m3x.asConfirmation.rejected.entries).toBe(1);
    expect(m.m2x.asConfirmation.confirmed.entries).toBe(1); expect(m.m1.undeterminedVsControl).toBe(1); expect(m.m1.lost.entries).toBe(0);
  });
  it('А и Б за един импулс са отделни записи; повторен тик не създава нова възможност', () => {
    const { now, marketResult, episode } = setup(700);
    gateCall(episode, marketResult, now, { fromB: true });
    gateCall(episode, marketResult, now + 30000, { fromB: true });
    const ops = episode.earlyEntryVolumeShadow.opportunities;
    expect(ops.map(o => [o.mechanism, o.gateCalls])).toEqual([['a', 2], ['b', 2]]);
  });
  it('блокиран от импулс/структура също се записва, без вход за който и да е модел', () => {
    const { now, marketResult, episode } = setup(1500);
    const c15 = Array.from({ length: 7 }, (_, i) => candle(BASE + i * 900000, 105, 106, 104, i === 6 ? 100 : 105));
    gateCall(episode, { ...marketResult, c15Closed: c15 }, now);
    const o = episode.earlyEntryVolumeShadow.opportunities[0];
    expect(o.reasons).toEqual({ structure_opposite_15m: 1 });
    expect(Object.values(o.tracks).every(t => t.lock === null && t.entry === null)).toBe(true);
  });
  it('препълване се брои; неразрешен изход е отделно; дублиран импулс от втори episode се изключва; друга борса не резолвира', () => {
    const { now, marketResult, episode } = setup(700);
    gateCall(episode, marketResult, now);
    const store = episode.earlyEntryVolumeShadow;
    advanceEarlyEntryVolumeShadow(ON, episode, { ...after(marketResult, 10, 5), volumeShadowInputs: { klineSource: 'mexc_futures' } }, BASE + 90 * SPAN);
    expect(store.opportunities[0].tracks.m2x.outcome).toMatchObject({ result: 'UNKNOWN', netR: null });
    const twin = { ...structuredClone(episode), id: 'y' };
    const r = buildEarlyEntryVolumeShadowReport([episode, twin], { now: now + 9 * 3600000 });
    expect(r).toMatchObject({ opportunities: 1, duplicatesExcluded: 1 });
    expect(r.groups.a_long.models.m2x.saved).toMatchObject({ unknownSource: 1, noCandleCoverage: 0, tp: 0, nNetR: 0, netExpectancyR: null });
    while (store.opportunities.length < EV_SHADOW_MAX_OPPORTUNITIES) store.opportunities.unshift({ ...structuredClone(store.opportunities[0]), direction: 'short' });
    gateCall(episode, marketResult, now + 1000, { fromA: false, fromB: true });
    expect(store.droppedOpportunities).toBe(1);
  });
});

describe('(6) TOP5 - честна причина', () => {
  it('числата са тия на гейта, стигат до candidate и съобщението; решението не се променя', async () => {
    const { now, marketResult } = fixture({ lastVolume: 700 });
    globalThis.fetch = async () => { throw new Error('не трябва да има мрежа'); };
    const episode = { id: 't', symbol: 'TUSDT', ss: {}, mr: {} };
    evaluateEarlyEntryShadowForMember(episode, marketResult, now);
    await attemptEarlyEntryLivePromotion({}, episode, marketResult, now);
    expect(episode.earlyEntryGateMiss.reason).toBe('volume_below_live_threshold');
    evaluateTop5CandidateForEpisode(episode, marketResult, now);
    const tc = episode.top5Candidate;
    expect(tc.volumeDiagnostics).toMatchObject({ lastVolume: 700, medianVol: 1000, measuredRatio: 0.7, requiredRatio: 1, requiredVolume: 1000, circulatingMarketCapUsd: null, marketCapSource: 'UNKNOWN', turnoverToMcap5m: null });
    expect(episode.earlyEntry).toBeUndefined();
    const text = buildQueueImpulseTop5Message({ candidate: { ...tc, symbol: 'TUSDT', episode }, rank: 1, mexcLivePrice: null, mexcExecutionConfirmed: false, now });
    expect(text).toContain('обемът е под прага на гейта');
    expect(text).toContain('Обем (последна затворена 5м): 700 · медиана(20): 1,000 · 0.70× при нужни ≥1.00×');
    expect(text).not.toContain('капитализация');
  });
  it('строгият гейт показва 1.30x; друга причина -> null; със свежа mcap се добавя оборот/капитализация', () => {
    const { now, marketResult } = fixture({ lastVolume: 1100 });
    const d = (reason, extra) => buildTop5VolumeDiagnostics({ reason, direction: 'long', marketResult, now, ...extra });
    expect(d('volume_below_median_threshold').requiredRatio).toBe(1.3);
    expect(d('structure_opposite_15m')).toBeNull(); expect(formatTop5VolumeDiagnostics(null)).toBeNull();
    expect(formatTop5VolumeDiagnostics(d('volume_below_live_threshold', { mrMarketCap: { usd: 1e8, at: now, source: 'mr_handoff_mcap_usd' } }))).toContain('оборот 5м/капитализация: 0.110%');
  });
});

describe('(7) GET /early-entry-volume-shadow - read-only, TELEMETRY_TOKEN', () => {
  const kv = { puts: 0, async get() { return null; }, async put() { this.puts++; }, async list() { return { keys: [], list_complete: true }; } };
  const env = { ALERT_STATE: kv, TELEMETRY_TOKEN: 'main', JOKER_SCOPED_TOKEN: 'joker' };
  const call = (q) => worker.fetch(new Request(`https://w.mock/early-entry-volume-shadow${q}`), env, { waitUntil() {} });
  it('401 без токен и с joker токен; 200 с празен отчет, нула записи', async () => {
    expect((await call('')).status).toBe(401); expect((await call('?token=joker')).status).toBe(401);
    const res = await call('?token=main');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(0); expect(Object.keys(body.report.groups)).toEqual(['a_long', 'a_short', 'b_long', 'b_short']);
    expect(kv.puts).toBe(0);
  });
});

describe('(8) Дефект 1 - SHADOW-only промяна се записва през съществуващия saveMrEpisode', () => {
  const later = (n, tpAt = null) => Array.from({ length: n }, (_, i) => candle(BASE + (80 + i) * SPAN, 100.2, i === tpAt ? 111 : 100.4, 100.0, 100.2, 1000));
  const kvWith = (episode) => {
    const m = new Map([[`mrepisode:${episode.id}`, JSON.stringify(episode)]]);
    return { m, puts: [], async get(k) { return m.get(k) ?? null; }, async put(k, v) { this.puts.push(k); m.set(k, v); }, async list() { return { keys: [], list_complete: true }; } };
  };
  const blockedEpisode = (id) => {
    const { now, marketResult } = fixture({ lastVolume: 700 });
    Object.assign(marketResult.volumeShadowInputs, flowInputs(now));
    const episode = { id, symbol: `${id.toUpperCase()}USDT`, ss: {}, mr: {} };
    expect(gateCall(episode, marketResult, now).gate.reason).toBe('volume_below_live_threshold');
    return { now, marketResult, episode };
  };
  // Queued член, при който НИТО ЕДИН ORIGINAL флаг не се вдига: мех. А/Б/С вече са
  // замразени, а конфликтът А/Б е изтекъл (реалното състояние, в което гейтът не се вика).
  const frozen = (episode, now) => Object.assign(episode, {
    queueShadowSignal: { at: now },
    earlyEntryShadow: { a: { signal: { at: now, direction: 'long', minutesSinceImpulseStart: 5 }, lastMiss: null }, b: { long: { signal: { at: now }, lastMiss: null }, short: { signal: { at: now }, lastMiss: null } } },
    earlyEntryConflict: { at: now, directions: ['long', 'short'], expired: true },
  });
  // Пуска тика веднъж само за да вземе картата, после го мери при вече съвпадаща карта (changedMap=false).
  const measuredTick = async (episode, c5, at) => {
    const member = { id: episode.id, symbol: episode.symbol, active: false };
    const probe = kvWith({ ...episode, map: undefined });
    await evaluateQueueImpulseForQueuedMember({ ...ON, ALERT_STATE: probe }, member, c5, [], at, 'binance');
    const map = JSON.parse(probe.m.get(`mrepisode:${episode.id}`)).map;
    expect(map).toBeTruthy();
    const kv = kvWith({ ...episode, map });
    await evaluateQueueImpulseForQueuedMember({ ...ON, ALERT_STATE: kv }, member, c5, [], at, 'binance');
    return kv;
  };

  it('queued: всички ORIGINAL флагове false + SHADOW изход -> точно 1 запис, данните са в KV', async () => {
    const { now, marketResult, episode } = blockedEpisode('evq1');
    const kv = await measuredTick(frozen(episode, now), [...marketResult.c5Closed, ...later(11, 5)], BASE + 90 * SPAN + 1000);
    expect(kv.puts).toEqual(['mrepisode:evq1']);
    const saved = JSON.parse(kv.m.get('mrepisode:evq1'));
    expect(saved.earlyEntryVolumeShadow.opportunities[0].tracks.m2x.outcome.result).toBe('TP');
    expect(saved.earlyEntry).toBeUndefined(); expect(saved.earlyEntryGateMiss).toBeUndefined();
  });
  it('queued: нито ORIGINAL, нито SHADOW промяна -> 0 записа', async () => {
    const { now, marketResult, episode } = blockedEpisode('evq2');
    const kv = await measuredTick(frozen(episode, now), [...marketResult.c5Closed, ...later(11)], BASE + 90 * SPAN + 1000);
    expect(kv.puts).toEqual([]);
  });
  it('advance връща true и за запис, направен от гейта в СЪЩИЯ тик, и за препълване; false без промяна', () => {
    const { now, marketResult, episode } = blockedEpisode('evq3');
    expect(advanceEarlyEntryVolumeShadow(ON, episode, marketResult, now)).toBe(true);
    expect(advanceEarlyEntryVolumeShadow(ON, episode, marketResult, now)).toBe(false);
    expect(advanceEarlyEntryVolumeShadow(ON, { ss: {} }, marketResult, now)).toBe(false);
    const store = episode.earlyEntryVolumeShadow;
    while (store.opportunities.length < EV_SHADOW_MAX_OPPORTUNITIES) store.opportunities.unshift({ ...structuredClone(store.opportunities[0]), direction: 'short' });
    gateCall(episode, marketResult, now, { fromA: false, fromB: true });
    expect(store.droppedOpportunities).toBe(1);
    expect(advanceEarlyEntryVolumeShadow(ON, episode, marketResult, now)).toBe(true);
  });
  for (const [label, tpAt, puts] of [['SHADOW изход -> 1 запис', 5, 1], ['без промяна -> 0 записа', null, 0]]) {
    it(`orphan резолвър: ORIGINAL остава чакащ, ${label}; върнатият changed описва само ORIGINAL/REVERSE`, async () => {
      const { now, marketResult, episode } = blockedEpisode(`evo${puts}`);
      episode.earlyEntry = { at: now, direction: 'long', sl: 50, tp: 200 };
      const kv = kvWith(episode);
      const raw = [...marketResult.c5Closed, ...later(11, tpAt)].map(c => [c.openTime, `${c.open}`, `${c.high}`, `${c.low}`, `${c.close}`, `${c.volume}`]);
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(raw), json: async () => raw });
      const r = await resolveOrphanEarlyEntryOutcome({ ...ON, ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 't' }, episode.id, BASE + 90 * SPAN + 1000);
      expect(r).toEqual({ found: true, changed: false, originalPending: true, reversePending: false });
      expect(kv.puts.length).toBe(puts);
      const saved = JSON.parse(kv.m.get(`mrepisode:${episode.id}`));
      expect(saved.earlyEntryVolumeShadow.opportunities[0].tracks.m2x.outcome?.result ?? null).toBe(puts ? 'TP' : null);
      expect(saved.earlyEntryOutcome).toBeUndefined();
    });
  }
});

describe('(9) Дефект 2 - MaxDD по ред на затваряне; два отделни показателя', () => {
  const HORIZON = 360 * 60000;
  // Възможност за мех. А LONG с готов вход/изход на m0; `letters` е вердиктът на всеки модел.
  const opp = (i, { entryAt = BASE + i * 3600000, netR = null, result = null, firstHitAt = null, resolvedAt = null, entry = true, letters = 'PUUUPP' } = {}) => ({
    symbol: `S${i}USDT`, earlyEntryVolumeShadow: { opportunities: [{
      version: EARLY_ENTRY_VOLUME_SHADOW_VERSION, mechanism: 'a', direction: 'long', impulseStartAt: entryAt, firstEvalAt: entryAt, gateCalls: 1, reasons: {},
      evals: [{ at: entryAt, nonVolumeOk: true, verdicts: letters }], firstMetrics: null,
      tracks: entry ? { m0: { lock: { at: entryAt, verdicts: letters }, entry: { at: entryAt }, outcome: result ? { result, netR, firstHitAt, resolvedAt } : null } } : {},
    }] },
  });
  const m0 = (eps) => buildEarlyEntryVolumeShadowReport(eps, { now: BASE + 48 * 3600000 }).groups.a_long.models;

  it('вход -1R,+2R,-1R; изход -1R,-1R,+2R -> MaxDD 2R (не 1R)', () => {
    const eps = [
      opp(0, { result: 'SL', netR: -1, firstHitAt: BASE + 1 * 3600000 }),
      opp(1, { result: 'TP', netR: 2, firstHitAt: BASE + 5 * 3600000 }),
      opp(2, { result: 'SL', netR: -1, firstHitAt: BASE + 3 * 3600000 }),
    ];
    for (const order of [eps, [...eps].reverse()]) expect(m0(order).m0.allEntries).toMatchObject({ nNetR: 3, netMaxDrawdownR: 2, netTotalR: 0, netExpectancyR: 0, netWinRatePct: 33.3 });
  });
  it('EXPIRED се нарежда по края на хоризонта, не по закъснелия resolvedAt', () => {
    // Хронологично: SL(-1) @2ч, EXPIRED(-1) @6ч, TP(+2) @7ч -> 2R. По resolvedAt EXPIRED би бил последен -> 1R.
    const eps = [
      opp(0, { result: 'EXPIRED', netR: -1, resolvedAt: BASE + 30 * 3600000 }),
      opp(1, { result: 'SL', netR: -1, firstHitAt: BASE + 2 * 3600000, resolvedAt: BASE + 2 * 3600000 }),
      opp(2, { result: 'TP', netR: 2, firstHitAt: BASE + HORIZON + 3600000, resolvedAt: BASE + HORIZON + 3600000 }),
    ];
    expect(m0(eps).m0.allEntries.netMaxDrawdownR).toBe(2);
  });
  it('Win Rate/E[R] на влезли срещу на ВСИЧКИ възможности; некалибриран модел -> null, не 0%', () => {
    const eps = [
      opp(0, { result: 'TP', netR: 2, firstHitAt: BASE + 3600000 }),
      opp(1, { result: 'SL', netR: -1, firstHitAt: BASE + 2 * 3600000 }),
      opp(2, { result: 'UNCONFIRMED' }), opp(3),
      opp(4, { entry: false, letters: 'FUUUFF' }),
    ];
    const models = m0(eps);
    expect(models.m0.allEntries).toMatchObject({ entries: 4, nNetR: 2, netWinRatePct: 50, netExpectancyR: 0.5 });
    expect(models.m0.perInitialOpportunity).toEqual({ basis: 'all_initial_opportunities', opportunities: 5, reliableResults: 2, wins: 1, noEntry: 1, undeterminedVerdict: 0, entryWithoutReliableResult: 2, winRatePct: 20, expectancyR: 0.2 });
    for (const k of ['m1', 'm2', 'm3']) expect(models[k].perInitialOpportunity).toMatchObject({ undeterminedVerdict: 5, winRatePct: null, expectancyR: null });
    expect(m0([]).m0.perInitialOpportunity).toMatchObject({ opportunities: 0, winRatePct: null, expectancyR: null });
  });
});

describe('(10) Дефект 3 - изход само от същия известен източник на свещи', () => {
  const run = (entrySource, outcomeSource, tick = 0, prev = null) => {
    const { now, marketResult } = fixture({ lastVolume: 700 });
    Object.assign(marketResult.volumeShadowInputs, flowInputs(now));
    const episode = prev ?? { id: 's', symbol: 'SUSDT', ss: {} };
    if (!prev) { gateCall(episode, marketResult, now); advanceEarlyEntryVolumeShadow(ON, episode, marketResult, now); }
    const track = episode.earlyEntryVolumeShadow.opportunities[0].tracks.m2x;
    if (!prev) for (const t of Object.values(episode.earlyEntryVolumeShadow.opportunities[0].tracks)) if (t.entry) t.entry.klineSource = entrySource;
    const c5 = [...marketResult.c5Closed, ...Array.from({ length: 10 }, (_, i) => candle(BASE + (80 + i) * SPAN, 100.2, i === 5 ? 111 : 100.4, 100.0, 100.2, 1000))];
    const changed = advanceEarlyEntryVolumeShadow(ON, episode, { ...marketResult, c5Closed: c5, volumeShadowInputs: outcomeSource === null ? undefined : { klineSource: outcomeSource } }, BASE + 90 * SPAN + 1000 + tick * SPAN);
    return { episode, track, changed };
  };
  it('вход mexc_futures, следващ ред null -> UNKNOWN, не TP; outcomeKlineSource е честно null', () => {
    const { episode, track } = run('mexc_futures', null);
    expect(track.entry.klineSource).toBe('mexc_futures');
    expect(track.outcome).toEqual({ result: 'UNKNOWN', reason: 'outcome_kline_source_unknown', outcomeKlineSource: null, firstHitAt: null, resolvedAt: null, netR: null, mfePct: null, maePct: null });
    const saved = (h) => buildEarlyEntryVolumeShadowReport([episode], { now: BASE + 80 * SPAN + h * 3600000 }).groups.a_long.models.m2x.saved;
    expect(saved(1)).toMatchObject({ pending: 1, unknownSource: 0, tp: 0 });
    expect(saved(9)).toMatchObject({ pending: 0, unknownSource: 1, noCandleCoverage: 0, tp: 0, sl: 0, nNetR: 0, netWinRatePct: null });
  });
  it('несъответстващ и неизвестен източник -> UNKNOWN с реалния източник на изхода', () => {
    expect(run('mexc_futures', 'binance').track.outcome).toMatchObject({ result: 'UNKNOWN', reason: 'kline_source_mismatch', outcomeKlineSource: 'binance' });
    expect(run('unknown', 'binance').track.outcome).toMatchObject({ result: 'UNKNOWN', reason: 'entry_kline_source_unknown', outcomeKlineSource: 'binance' });
    expect(run('unknown', 'unknown').track.outcome).toMatchObject({ result: 'UNKNOWN', reason: 'outcome_kline_source_unknown', outcomeKlineSource: 'unknown' });
  });
  it('съвпадащ източник -> TP с outcomeKlineSource; UNKNOWN се преразрешава, но не се презаписва без промяна', () => {
    expect(run('mexc_futures', 'mexc_futures').track.outcome).toMatchObject({ result: 'TP', outcomeKlineSource: 'mexc_futures' });
    const { episode, changed } = run('mexc_futures', null);
    expect(changed).toBe(true);
    expect(run(null, null, 1, episode).changed).toBe(false);
    const again = run(null, 'mexc_futures', 2, episode);
    expect(again.changed).toBe(true); expect(again.track.outcome).toMatchObject({ result: 'TP', outcomeKlineSource: 'mexc_futures' });
    expect(run(null, 'binance', 3, episode).track.outcome.result).toBe('TP'); // потвърден изход не се презаписва
  });
});

describe('(11) Kill-switch EARLY_ENTRY_VOLUME_SHADOW_ENABLED - изключен по подразбиране', () => {
  const OFF = {};
  const later = (n, tpAt = null) => Array.from({ length: n }, (_, i) => candle(BASE + (80 + i) * SPAN, 100.2, i === tpAt ? 111 : 100.4, 100.0, 100.2, 1000));
  const makeKv = (episode) => {
    const m = new Map([[`mrepisode:${episode.id}`, JSON.stringify(episode)]]);
    return { m, puts: [], async get(k) { return m.get(k) ?? null; }, async put(k, v) { this.puts.push(k); m.set(k, v); }, async list() { return { keys: [], list_complete: true }; } };
  };
  // Episode с вече отворен SHADOW вход, чийто TP е в по-късните свещи.
  const withOpenShadow = (id) => {
    const { now, marketResult } = fixture({ lastVolume: 700 });
    Object.assign(marketResult.volumeShadowInputs, flowInputs(now));
    const episode = { id, symbol: 'KSUSDT', ss: {}, mr: {} };
    gateCall(episode, marketResult, now);
    expect(episode.earlyEntryVolumeShadow.opportunities[0].tracks.m2x.entry).toBeTruthy();
    return { now, marketResult, episode };
  };
  const toRaw = (cs) => cs.map(c => [c.openTime, `${c.open}`, `${c.high}`, `${c.low}`, `${c.close}`, `${c.volume}`, c.openTime + SPAN - 1, '1000', 10, '500', '500', '0']);

  it("само '1' включва", () => {
    expect(isEarlyEntryVolumeShadowEnabled(ON)).toBe(true);
    for (const v of ['true', '0', '', undefined, null]) expect(isEarlyEntryVolumeShadowEnabled({ EARLY_ENTRY_VOLUME_SHADOW_ENABLED: v })).toBe(false);
    expect(isEarlyEntryVolumeShadowEnabled(undefined)).toBe(false);
    expect(isEarlyEntryVolumeShadowEnabled({ EARLY_ENTRY_REVERSE_EXPERIMENTAL_ENABLED: '1' })).toBe(false);
  });

  it('queued, реален гейт отказ: изключен -> SHADOW не се създава; ORIGINAL данните и броят записи са същите като с включен', async () => {
    const { now, marketResult } = fixture({ lastVolume: 700 });
    const run = async (env) => {
      const kv = makeKv({ id: 'k1', symbol: 'KSUSDT', ss: {}, mr: {} });
      await evaluateQueueImpulseForQueuedMember({ ...env, ALERT_STATE: kv }, { id: 'k1', symbol: 'KSUSDT', active: false }, marketResult.c5Closed, [], now, 'binance');
      const { earlyEntryVolumeShadow, ...rest } = JSON.parse(kv.m.get('mrepisode:k1'));
      return { puts: kv.puts, rest, shadow: earlyEntryVolumeShadow };
    };
    const off = await run(OFF), on = await run(ON);
    expect(off.rest.earlyEntryGateMiss?.reason).toMatch(/_below_live_threshold$/); // гейтът реално е извикан и е отказал
    expect(off.shadow).toBeUndefined(); expect(on.shadow.opportunities.length).toBeGreaterThan(0);
    expect(off.rest).toEqual(on.rest); expect(off.puts).toEqual(on.puts);
  });

  it('съществуващи SHADOW данни: гейт запис, advance и orphan не ги променят и не пишат в KV', async () => {
    const { now, marketResult, episode } = withOpenShadow('k2');
    episode.earlyEntry = { at: now, direction: 'long', sl: 50, tp: 200 };
    const before = JSON.stringify(episode), at = BASE + 90 * SPAN + 1000;
    const c5 = [...marketResult.c5Closed, ...later(11, 5)];
    expect(advanceEarlyEntryVolumeShadow(OFF, episode, { ...marketResult, c5Closed: c5 }, at)).toBe(false);
    armEarlyEntryVolumeShadow(OFF, episode); // изключване след предишно включване на същия обект
    const impulse = detectFreshImpulseAtr(marketResult.c5Closed, BASE + 80 * SPAN + 90000);
    recordEarlyEntryVolumeShadowGateCall(episode, { direction: 'long', fromA: true, fromB: true, impulse, gate: { eligible: false }, marketResult, now: BASE + 80 * SPAN + 90000 });
    expect(JSON.stringify(episode)).toBe(before);
    globalThis.fetch = async () => new Response(JSON.stringify(toRaw(c5)), { status: 200 });
    for (const [env, puts] of [[OFF, 0], [ON, 1]]) {
      const kv = makeKv(episode);
      await resolveOrphanEarlyEntryOutcome({ ...env, ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 't' }, 'k2', at);
      expect(kv.puts.length).toBe(puts);
      if (!puts) expect(kv.m.get('mrepisode:k2')).toBe(before);
    }
  });

  it('активен пул (processMrPoolMember): изключен -> SHADOW непроменен, включен -> изходът се резолвира', async () => {
    const { marketResult, episode } = withOpenShadow('k3');
    const at = BASE + 91 * SPAN + 1000;
    const c5 = toRaw([...marketResult.c5Closed, ...later(12, 5)]);
    const flat = (interval, limit) => { const ms = { '1m': 60000, '5m': SPAN, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 }[interval] ?? 3600000;
      return toRaw(Array.from({ length: limit }, (_, i) => candle(Math.floor(at / ms) * ms - (limit - 1 - i) * ms, 100, 101, 99, 100))); };
    const realNow = Date.now; Date.now = () => at;
    globalThis.fetch = async (url) => {
      const u = new URL(String(url));
      if (u.pathname.includes('/klines')) return new Response(JSON.stringify(u.searchParams.get('interval') === '5m' ? c5 : flat(u.searchParams.get('interval'), Number(u.searchParams.get('limit')) || 100)), { status: 200 });
      return new Response(JSON.stringify({ code: -1 }), { status: 503 });
    };
    try {
      const shadows = [];
      for (const env of [OFF, ON]) {
        const kv = makeKv(episode);
        await processMrPoolMember({ ...env, ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 's' },
          { id: 'k3', symbol: 'KSUSDT', priority: 2, kind: 'anomaly', enteredAt: BASE, active: true, weakStreak: 0, setupInvalidatedCount: 0, firstAnalysisPrice: null, nextCheckAt: at }, at);
        expect(kv.puts).toContain('mrepisode:k3');
        shadows.push(JSON.parse(kv.m.get('mrepisode:k3')).earlyEntryVolumeShadow);
      }
      expect(shadows[0]).toEqual(JSON.parse(JSON.stringify(episode.earlyEntryVolumeShadow)));
      expect(shadows[1].opportunities[0].tracks.m2x.outcome.result).toBe('TP');
    } finally { Date.now = realNow; }
  }, 20000);
});

describe('(12) kvImpact - реално измерен допълнителен KV разход', () => {
  const later = (n, tpAt = null) => Array.from({ length: n }, (_, i) => candle(BASE + (80 + i) * SPAN, 100.2, i === tpAt ? 111 : 100.4, 100.0, 100.2, 1000));
  const T = BASE + 90 * SPAN + 1000, hourKey = (ms) => `${new Date(ms).toISOString().slice(0, 13)}:00Z`;
  const ids = ['w1', 'w2', 'w3'];
  const makeKv = () => {
    const m = new Map();
    return { m, puts: [], gets: [], async get(k) { this.gets.push(k); return m.get(k) ?? null; }, async put(k, v) { this.puts.push(k); m.set(k, v); }, async list() { return { keys: [], list_complete: true }; } };
  };
  // Orphan: ORIGINAL чака (sl 50/tp 200), SHADOW TP е наличен -> SHADOW-only запис.
  const seed = (kv, id, original) => {
    const { now, marketResult } = fixture({ lastVolume: 700 });
    Object.assign(marketResult.volumeShadowInputs, flowInputs(now));
    const episode = { id, symbol: 'KVUSDT', ss: {}, mr: {} };
    gateCall(episode, marketResult, now);
    episode.earlyEntry = { at: now, direction: 'long', sl: 50, tp: 200, ...original };
    kv.m.set(`mrepisode:${id}`, JSON.stringify(episode));
    const raw = [...marketResult.c5Closed, ...later(11, 5)].map(c => [c.openTime, `${c.open}`, `${c.high}`, `${c.low}`, `${c.close}`, `${c.volume}`]);
    globalThis.fetch = async () => new Response(JSON.stringify(raw), { status: 200 });
  };
  const orphan = (kv, id, at) => resolveOrphanEarlyEntryOutcome({ ...ON, ALERT_STATE: kv, RELAY_URL: 'https://relay.test', RELAY_TOKEN: 't' }, id, at);
  const stored = (kv, id) => JSON.parse(kv.m.get(`mrepisode:${id}`));
  const report = async (kv, at, env = ON) => {
    kv.m.set('mrsymidx:KVUSDT', JSON.stringify(ids));
    const realNow = Date.now; Date.now = () => at;
    try { return (await (await worker.fetch(new Request('https://w.mock/early-entry-volume-shadow?token=main&symbol=KVUSDT'), { ...env, ALERT_STATE: kv, TELEMETRY_TOKEN: 'main' }, { waitUntil() {} })).json()).kvImpact; } finally { Date.now = realNow; }
  };

  it('няколко SHADOW-only записа в един час -> верен брой и размери; нула допълнителни KV операции', async () => {
    const kv = makeKv();
    const sizes = [];
    for (const [i, id] of ids.entries()) {
      seed(kv, id);
      await orphan(kv, id, T + i * 60000);
      const { kvSaves, ...store } = stored(kv, id).earlyEntryVolumeShadow; // размерът е взет преди самия брояч
      sizes.push(JSON.stringify(store).length);
      expect(kvSaves).toEqual({ [hourKey(T)]: { saves: 1, bytes: sizes[i], maxBytes: sizes[i] } });
    }
    expect(kv.puts).toEqual(ids.map(id => `mrepisode:${id}`)); // един put на промяна, без ключ за брояча
    expect(kv.gets).toEqual(ids.map(id => `mrepisode:${id}`));
    const total = sizes.reduce((a, b) => a + b, 0), avg = Math.round(total / 3), max = Math.max(...sizes);
    // ОБЩИЯТ storage отпечатък (вкл. самия kvSaves брояч) е ПО-ГОЛЯМ от sampleSizeBytes (взет ПРЕДИ брояча) - двете НЕ съвпадат.
    const footprintSizes = ids.map(id => JSON.stringify(stored(kv, id).earlyEntryVolumeShadow).length);
    const fTotal = footprintSizes.reduce((a, b) => a + b, 0), fAvg = Math.round(fTotal / 3), fMax = Math.max(...footprintSizes);
    expect(fTotal).toBeGreaterThan(total); // доказва, че двете числа реално се различават
    expect(await report(kv, T + 300000)).toEqual({
      enabled: true, retentionHours: 12,
      byHour: { [hourKey(T)]: { shadowOnlySaves: 3, totalBytes: total, avgBytes: avg, maxBytes: max } },
      sampleSizeBytes: { samples: 3, total, avg, max },
      currentStorageFootprint: { note: expect.any(String), episodes: 3, totalBytes: fTotal, avgBytes: fAvg, maxBytes: fMax },
    });
    expect(kv.puts.length).toBe(3); // отчетът не пише
    expect((await report(kv, T + 300000, {})).enabled).toBe(false);
  });

  it('ORIGINAL промяна (със или без SHADOW в същия тик) не увеличава статистиката, но СЕ брои в storage отпечатъка', async () => {
    const kv = makeKv();
    seed(kv, 'w1', { tp: 110 }); // същата свещ затваря и ORIGINAL
    await orphan(kv, 'w1', T);
    expect(kv.puts).toEqual(['mrepisode:w1']);
    expect(stored(kv, 'w1').earlyEntryOutcome.resolved).toBe(true);
    expect(stored(kv, 'w1').earlyEntryVolumeShadow.opportunities[0].tracks.m2x.outcome.result).toBe('TP');
    expect(stored(kv, 'w1').earlyEntryVolumeShadow.kvSaves).toBeUndefined();
    const fBytes = JSON.stringify(stored(kv, 'w1').earlyEntryVolumeShadow).length;
    expect(await report(kv, T)).toEqual({
      enabled: true, retentionHours: 12, byHour: {}, sampleSizeBytes: { samples: 0, total: 0, avg: null, max: null },
      currentStorageFootprint: { note: expect.any(String), episodes: 1, totalBytes: fBytes, avgBytes: fBytes, maxBytes: fBytes },
    });
  });

  it('queued път: само SHADOW -> брои се; с промяна на картата в същия тик -> не', async () => {
    const { now, marketResult } = fixture({ lastVolume: 700 });
    Object.assign(marketResult.volumeShadowInputs, flowInputs(now));
    const episode = { id: 'w1', symbol: 'KVUSDT', ss: {}, mr: {} };
    gateCall(episode, marketResult, now);
    Object.assign(episode, { queueShadowSignal: { at: now },
      earlyEntryShadow: { a: { signal: { at: now, direction: 'long', minutesSinceImpulseStart: 5 }, lastMiss: null }, b: { long: { signal: { at: now }, lastMiss: null }, short: { signal: { at: now }, lastMiss: null } } },
      earlyEntryConflict: { at: now, directions: ['long', 'short'], expired: true } });
    const tick = async (map) => {
      const kv = makeKv(); kv.m.set('mrepisode:w1', JSON.stringify({ ...episode, map }));
      await evaluateQueueImpulseForQueuedMember({ ...ON, ALERT_STATE: kv }, { id: 'w1', symbol: 'KVUSDT', active: false }, [...marketResult.c5Closed, ...later(11, 5)], [], T, 'binance');
      expect(kv.puts).toEqual(['mrepisode:w1']);
      return stored(kv, 'w1');
    };
    const withMap = await tick(undefined);
    expect(withMap.earlyEntryVolumeShadow.kvSaves).toBeUndefined();
    expect((await tick(withMap.map)).earlyEntryVolumeShadow.kvSaves[hourKey(T)].saves).toBe(1);
  });

  it('часовете се разделят и се пазят само последните 12', async () => {
    const kv = makeKv(); seed(kv, 'w1');
    const ep = stored(kv, 'w1');
    ep.earlyEntryVolumeShadow.kvSaves = Object.fromEntries([0, 1, 11, 12, 40].map(h => [hourKey(T - h * 3600000), { saves: 2, bytes: 20, maxBytes: 15 }]));
    kv.m.set('mrepisode:w1', JSON.stringify(ep));
    expect(Object.keys((await report(kv, T)).byHour)).toEqual([11, 1, 0].map(h => hourKey(T - h * 3600000)));
    await orphan(kv, 'w1', T);
    const kvSaves = stored(kv, 'w1').earlyEntryVolumeShadow.kvSaves;
    expect(Object.keys(kvSaves).sort()).toEqual([11, 1, 0].map(h => hourKey(T - h * 3600000)));
    expect(kvSaves[hourKey(T)].saves).toBe(3);
  });
});
