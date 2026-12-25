// MR MAP - ЖИВА КАРТА (19.12.2026, собственикът поиска "жива карта, която
// се попълва автоматично за новите епизоди" - 4 НЕЗАВИСИМИ условия А/Б/В/Г).
// Тук - само чистите computeMrMapConditions/updateMrMapFlags функции
// (нулев мрежов fetch). Проверява: независимост на условията, динамична
// обратимост (3/4 -> 2/4), запазена история с час+източник, "няма данни"
// (met=null) различно от "false", и че картата никога не презаписва
// Scanner-ското ENTRY/VETO (чисто observability поле, не се докосва никъде
// другаде в тия тестове - само wiring-ът проверява independence от тях).
import { describe, it, expect } from 'vitest';
import {
  computeMrMapConditions, updateMrMapFlags, MR_MAP_HISTORY_MAX, computeMrMapImpulseCondition,
} from './worker/worker.js';

const NOW = 1_800_000_000_000;
const SPAN = 300000;

function baseEpisode(overrides = {}) {
  return {
    id: 'TESTUSDT_123', symbol: 'TESTUSDT',
    mr: { first_sign: NOW - 60000, detected: NOW - 30000, sent: NOW - 20000, price: 1.0, score: 3 },
    ...overrides,
  };
}
function baseResult(overrides = {}) {
  return { priceSource: 'binance', setupDirection: null, trendSetupDirection: null, ...overrides };
}
// Флет 5м серия, недостатъчна/ирелевантна за реален импулс - condition Б
// трябва честно да остане met=false за тях (тестовете А/В/Г не я проверяват).
function flatCandles(n = 20, price = 1.0) {
  return Array.from({ length: n }, (_, i) => ({ openTime: NOW - (n - i) * SPAN, open: price, high: price + 0.001, low: price - 0.001, close: price, volume: 100 }));
}
// Реален пресен импулс, покриващ ОДОБРЕНИТЕ критерии (25.12.2026, собственик
// - "0.50×ATR и 1.00× медиана") - 15 флет свещи (ATR база) + екстремум +
// силно движение (>>0.50xATR) + обем над медианата на последната свещ.
function impulseCandles() {
  const base = flatCandles(15, 1.0); // ATR база ~0.002
  const extreme = { openTime: NOW - 4 * SPAN, open: 1.0, high: 1.001, low: 0.999, close: 1.0, volume: 100 };
  const confirm1 = { openTime: NOW - 3 * SPAN, open: 1.0, high: 1.05, low: 1.0, close: 1.04, volume: 100 };
  const confirm2 = { openTime: NOW - 2 * SPAN, open: 1.04, high: 1.08, low: 1.03, close: 1.07, volume: 100 };
  const last = { openTime: NOW - SPAN, open: 1.07, high: 1.1, low: 1.06, close: 1.09, volume: 500 }; // обем 5x медианата
  return [...base, extreme, confirm1, confirm2, last];
}

describe('computeMrMapConditions - А (RADAR)', () => {
  it('episode с mr.detected -> met=true', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult(), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.a.met).toBe(true);
    expect(r.a.detail.detectedAt).toBe(NOW - 30000);
  });
  it('без episode -> met=false (не null - липсата на самия episode не е "няма данни", а отсъствие)', () => {
    const r = computeMrMapConditions({ episode: null, result: baseResult(), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.a.met).toBe(false);
  });
});

// ЖОКЕР ОДИТ - МР КАРТА Б (25.12.2026, собственик - "потвърди, че
// одобрените 0.50×ATR и 1.00× медиана са приложени, без стария
// задължителен праг 5%") - заменя detectLocalImpulseMove (фиксиран % праг)
// с computeMrMapImpulseCondition (detectFreshImpulseAtr + обемна медиана).
describe('computeMrMapConditions - Б (ИМПУЛС, одобрени критерии 0.50xATR + 1.00x медиана) - независимо от episode.localImpulseDetected', () => {
  it('реален пресен импулс (>=0.50xATR движение + обем >=1.00x медианата) -> met=true, с посока+детайли', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult(), hasSetupOrArmed: false, c5Closed: impulseCandles(), now: NOW });
    expect(r.b.met).toBe(true);
    expect(r.b.detail.direction).toBe('long');
    expect(r.b.source).toContain('0.50xATR');
  });
  it('напълно плоски свещи (нулев диапазон, ATR=0) -> met=false, не се влияе от episode.localImpulseDetected', () => {
    const episode = baseEpisode({ localImpulseDetected: { direction: 'long', movePct: 7, impulseStartAt: NOW - 900000, detectedAt: NOW - 900000 } });
    const zeroRange = Array.from({ length: 20 }, (_, i) => ({ openTime: NOW - (20 - i) * SPAN, open: 1.0, high: 1.0, low: 1.0, close: 1.0, volume: 100 }));
    const r = computeMrMapConditions({ episode, result: baseResult(), hasSetupOrArmed: false, c5Closed: zeroRange, now: NOW });
    expect(r.b.met).toBe(false);
    expect(r.b.detail).toBeNull();
  });
  it('движение под 0.50xATR (скорошното 20-мин движение е малко спрямо по-голямата историческа волатилност) -> met=false, дори с достатъчен обем', () => {
    // 15 "исторически" свещи (ИЗВЪН 20-мин/4-свещния lookback прозорец на
    // detectFreshImpulseAtr) с ГОЛЯМ истински диапазон -> голям ATR база.
    const hist = Array.from({ length: 15 }, (_, i) => {
      const t = NOW - (19 - i) * SPAN, up = i % 2 === 0;
      return { openTime: t, open: 1.0, high: up ? 1.05 : 1.0, low: up ? 1.0 : 0.95, close: up ? 1.04 : 0.96, volume: 100 };
    });
    // 4 скорошни свещи (В lookback прозореца) с МАЛЪК диапазон -> малко
    // движение спрямо голямата историческа ATR база.
    const recent = [
      { openTime: NOW - 3 * SPAN, open: 1.0, high: 1.001, low: 0.999, close: 1.0, volume: 100 },
      { openTime: NOW - 2 * SPAN, open: 1.0, high: 1.0015, low: 0.9995, close: 1.001, volume: 100 },
      { openTime: NOW - SPAN, open: 1.001, high: 1.002, low: 1.0, close: 1.0015, volume: 100 },
      { openTime: NOW, open: 1.0015, high: 1.003, low: 1.001, close: 1.002, volume: 500 }, // достатъчен обем
    ];
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult(), hasSetupOrArmed: false, c5Closed: [...hist, ...recent], now: NOW });
    expect(r.b.met).toBe(false);
  });
  it('силно движение, НО обем под медианата -> met=false (и двете условия са задължителни)', () => {
    const base = flatCandles(15, 1.0);
    const extreme = { openTime: NOW - 4 * SPAN, open: 1.0, high: 1.001, low: 0.999, close: 1.0, volume: 100 };
    const confirm1 = { openTime: NOW - 3 * SPAN, open: 1.0, high: 1.05, low: 1.0, close: 1.04, volume: 100 };
    const confirm2 = { openTime: NOW - 2 * SPAN, open: 1.04, high: 1.08, low: 1.03, close: 1.07, volume: 100 };
    const last = { openTime: NOW - SPAN, open: 1.07, high: 1.1, low: 1.06, close: 1.09, volume: 50 }; // обем ПОД медианата
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult(), hasSetupOrArmed: false, c5Closed: [...base, extreme, confirm1, confirm2, last], now: NOW });
    expect(r.b.met).toBe(false);
  });
  it('computeMrMapImpulseCondition - чистата функция, честен met=false при недостатъчна история (не хвърля)', () => {
    expect(computeMrMapImpulseCondition([], NOW)).toEqual({ met: false, detail: null });
    expect(computeMrMapImpulseCondition(null, NOW)).toEqual({ met: false, detail: null });
  });
});

describe('computeMrMapConditions - В (SCANNER структура/SETUP)', () => {
  it('hasSetupOrArmed=true -> met=true, с mode', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult({ trendSetupDirection: 'long' }), hasSetupOrArmed: true, c5Closed: [], now: NOW });
    expect(r.c.met).toBe(true);
    expect(r.c.detail.mode).toBe('trend_continuation');
  });
  it('hasSetupOrArmed=false -> met=false', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult(), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.c.met).toBe(false);
  });
});

describe('computeMrMapConditions - Г (MEXC котировка+ликвидност)', () => {
  it('priceSource mexc_futures -> met=true', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult({ priceSource: 'mexc_futures' }), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.d.met).toBe(true);
    expect(r.d.detail.liquidityForSize).toBe('unknown');
  });
  it('priceSource mexc_spot -> met=true', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult({ priceSource: 'mexc_spot' }), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.d.met).toBe(true);
  });
  it('priceSource binance (прясна котировка съществува, но НЕ е MEXC-специфична) -> met=null, НЕ false ("няма данни" != "условието не е изпълнено")', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult({ priceSource: 'binance' }), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.d.met).toBeNull();
  });
  it('priceSource липсва изцяло -> met=null', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult({ priceSource: undefined }), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.d.met).toBeNull();
  });
  it('истинска дълбочина на книгата никога не се представя като позната', () => {
    const r = computeMrMapConditions({ episode: baseEpisode(), result: baseResult({ priceSource: 'mexc_futures' }), hasSetupOrArmed: false, c5Closed: [], now: NOW });
    expect(r.d.detail.liquidityForSize).toBe('unknown');
  });
});

describe('updateMrMapFlags - динамична обратимост (3/4 -> 2/4) и история', () => {
  it('първи тик: всички флипове се записват в историята с from=null', () => {
    const conditions = {
      a: { met: true, detail: null, source: 'x' }, b: { met: true, detail: null, source: 'x' },
      c: { met: false, detail: null, source: 'x' }, d: { met: null, detail: null, source: 'x' },
    };
    const map = updateMrMapFlags(null, conditions, NOW);
    expect(map.countMet).toBe(2); // само a+b -> true; d=null не се брои нито като true, нито като false
    expect(map.a.since).toBe(NOW);
    expect(map.history.length).toBe(4);
    expect(map.history.every(h => h.from === null)).toBe(true);
  });

  it('следващ тик без промяна: историята не расте, since остава стабилен, at се опреснява', () => {
    const conditions = {
      a: { met: true, detail: null, source: 'x' }, b: { met: true, detail: null, source: 'x' },
      c: { met: false, detail: null, source: 'x' }, d: { met: null, detail: null, source: 'x' },
    };
    const map1 = updateMrMapFlags(null, conditions, NOW);
    const episode = { map: map1 };
    const map2 = updateMrMapFlags(episode, conditions, NOW + 60000);
    expect(map2.history.length).toBe(4); // без нови флипове
    expect(map2.a.since).toBe(NOW); // непроменено since
    expect(map2.a.at).toBe(NOW + 60000); // опреснен at
  });

  it('3/4 -> 2/4: условие В пада обратно (SETUP invalidated) - картата регресира, НЕ остава монотонно "ever true"', () => {
    const t1 = {
      a: { met: true, detail: null, source: 'x' }, b: { met: true, detail: null, source: 'x' },
      c: { met: true, detail: null, source: 'x' }, d: { met: null, detail: null, source: 'x' },
    };
    const map1 = updateMrMapFlags(null, t1, NOW);
    expect(map1.countMet).toBe(3);

    const t2 = { ...t1, c: { met: false, detail: null, source: 'x' } };
    const episode = { map: map1 };
    const map2 = updateMrMapFlags(episode, t2, NOW + 120000);
    expect(map2.countMet).toBe(2);
    expect(map2.c.met).toBe(false);
    expect(map2.c.since).toBe(NOW + 120000); // флипнало точно тоя тик
    const lastHistoryEntry = map2.history[map2.history.length - 1];
    expect(lastHistoryEntry).toEqual({ flag: 'c', from: true, to: false, at: NOW + 120000 });
  });

  it('4/4 -> 3/4 и обратно пак 4/4: и двата флипа се пазят в историята (без прескачане)', () => {
    const allTrue = {
      a: { met: true, detail: null, source: 'x' }, b: { met: true, detail: null, source: 'x' },
      c: { met: true, detail: null, source: 'x' }, d: { met: true, detail: null, source: 'x' },
    };
    const map1 = updateMrMapFlags(null, allTrue, NOW);
    expect(map1.countMet).toBe(4);

    const dDropped = { ...allTrue, d: { met: null, detail: null, source: 'x' } };
    const map2 = updateMrMapFlags({ map: map1 }, dDropped, NOW + 60000);
    expect(map2.countMet).toBe(3);

    const map3 = updateMrMapFlags({ map: map2 }, allTrue, NOW + 120000);
    expect(map3.countMet).toBe(4);
    expect(map3.history.filter(h => h.flag === 'd').length).toBe(3); // init->true, true->null, null->true
  });

  it('историята е капната до MR_MAP_HISTORY_MAX - не расте неограничено', () => {
    let episode = null;
    let toggle = true;
    for (let i = 0; i < MR_MAP_HISTORY_MAX + 20; i++) {
      toggle = !toggle;
      const conditions = {
        a: { met: toggle, detail: null, source: 'x' }, b: { met: true, detail: null, source: 'x' },
        c: { met: true, detail: null, source: 'x' }, d: { met: true, detail: null, source: 'x' },
      };
      const map = updateMrMapFlags(episode, conditions, NOW + i * 1000);
      episode = { map };
    }
    expect(episode.map.history.length).toBeLessThanOrEqual(MR_MAP_HISTORY_MAX);
  });

  it('updatedAt се опреснява всеки тик', () => {
    const conditions = {
      a: { met: true, detail: null, source: 'x' }, b: { met: true, detail: null, source: 'x' },
      c: { met: true, detail: null, source: 'x' }, d: { met: true, detail: null, source: 'x' },
    };
    const map1 = updateMrMapFlags(null, conditions, NOW);
    const map2 = updateMrMapFlags({ map: map1 }, conditions, NOW + 5000);
    expect(map1.updatedAt).toBe(NOW);
    expect(map2.updatedAt).toBe(NOW + 5000);
  });
});
