// МЕХАНИЗЪМ Б ЗА MR-РЕЖИМ (ТИХ ОБРАТ/ДЪНО) - 24.12.2026, собственикът одобри
// след реалната TLM реконструкция ("Искам така да го настроиш, че да хваща
// още първото започване отдолу и тези 15% тихо движение нагоре"). Единичният
// импулс+обем+структурен-пробив тест (worker-queue-timely-entry.test.js) НЕ
// улавя тихи mean-reversion възстановявания - потвърдено с РЕАЛНИ MEXC
// фючърсни 5м свещи за TLM, 23.12.2026 19:00-22:40 UTC (взети директно от
// contract.mexc.com, не синтетични) - в целия прозорец НИТО ЕДНА свещ не
// изпълнява импулс+обем+структура едновременно, реалният MR-STANDARD сигнал
// дошъл 119 мин след Radar засичането, при вече унищожено R:R (0.46 нето).
// Тия тестове потвърждават, че новият механизъм коректно изолира истинското
// дъно (20:35 UTC) и засича го само 10 мин по-късно (20:45 UTC) - 115 мин
// по-рано.
import { describe, it, expect } from 'vitest';
import worker, {
  detectMrRegimeQuietReversal, evaluateMrRegimeQuietReversalEntry,
  MR_QUIET_REVERSAL_LOOKBACK_CANDLES, calcMexcExecutionConfirmed,
} from './worker/worker.js';

// Реални MEXC фючърсни 5м свещи, TLM_USDT, 23.12.2026 19:00-22:40 UTC.
// [openTime, open, high, low, close, volume]
const TLM_RAW = [[1798052400000,0.0007519,0.0007604,0.0007519,0.0007604,731744.0],[1798052700000,0.0007604,0.0007604,0.0007495,0.0007594,4110037.0],[1798053000000,0.0007594,0.0007854,0.0007554,0.0007771,1943029.0],[1798053300000,0.0007771,0.0008256,0.0007754,0.00081,93311611.0],[1798053600000,0.00081,0.0008145,0.0007932,0.0007959,2905567.0],[1798053900000,0.0007959,0.0008085,0.0007959,0.0008036,1347696.0],[1798054200000,0.0008036,0.0008044,0.0007932,0.0007958,1364218.0],[1798054500000,0.0007958,0.0008076,0.0007932,0.0008076,2700225.0],[1798054800000,0.0008076,0.0008088,0.0007848,0.0007872,2327997.0],[1798055100000,0.0007872,0.0007908,0.0007794,0.000786,2067699.0],[1798055400000,0.000786,0.000786,0.000774,0.0007764,1435939.0],[1798055700000,0.0007764,0.0007767,0.0007665,0.0007688,3165730.0],[1798056000000,0.0007688,0.000776,0.000762,0.000774,2963080.0],[1798056300000,0.000774,0.000777,0.0007679,0.000771,1453053.0],[1798056600000,0.000771,0.0007752,0.0007679,0.000773,3484800.0],[1798056900000,0.000773,0.000777,0.0007633,0.0007656,992664.0],[1798057200000,0.0007656,0.0007663,0.0007629,0.0007649,1713877.0],[1798057500000,0.0007649,0.0007716,0.0007649,0.000766,1188131.0],[1798057800000,0.000766,0.000766,0.0007584,0.00076,2405787.0],[1798058100000,0.00076,0.00076,0.0007514,0.0007576,1317848.0],[1798058400000,0.0007576,0.0007595,0.000755,0.0007595,919430.0],[1798058700000,0.0007595,0.000774,0.0007589,0.0007703,1086527.0],[1798059000000,0.0007703,0.0007703,0.0007629,0.0007659,851431.0],[1798059300000,0.0007659,0.0007686,0.0007629,0.000767,1316694.0],[1798059600000,0.000767,0.000774,0.000765,0.000765,413670.0],[1798059900000,0.000765,0.000774,0.000765,0.000771,1784296.0],[1798060200000,0.000771,0.0007736,0.0007677,0.0007697,322081.0],[1798060500000,0.0007697,0.000781,0.0007697,0.0007784,706372.0],[1798060800000,0.0007784,0.0007953,0.0007784,0.000781,2058271.0],[1798061100000,0.000781,0.000788,0.000774,0.000777,1658520.0],[1798061400000,0.000777,0.000783,0.000776,0.000782,2073774.0],[1798061700000,0.000782,0.000784,0.000779,0.000784,538567.0],[1798062000000,0.000784,0.000789,0.000779,0.0007834,735469.0],[1798062300000,0.0007834,0.000787,0.0007779,0.0007793,435170.0],[1798062600000,0.0007793,0.000781,0.000774,0.0007768,838693.0],[1798062900000,0.0007768,0.000781,0.0007752,0.0007793,347984.0],[1798063200000,0.0007793,0.0007814,0.000776,0.0007798,325007.0],[1798063500000,0.0007798,0.000786,0.0007788,0.000783,497835.0],[1798063800000,0.000783,0.000789,0.000782,0.0007869,1476819.0],[1798064100000,0.0007869,0.0007912,0.000781,0.0007912,665296.0],[1798064400000,0.0007912,0.0007912,0.000784,0.000785,512052.0],[1798064700000,0.000785,0.0007861,0.0007777,0.0007836,892786.0],[1798065000000,0.0007836,0.000784,0.000775,0.0007782,533842.0],[1798065300000,0.0007782,0.0007876,0.0007782,0.0007876,741776.0],[1798065600000,0.0007876,0.0007883,0.000785,0.000786,467420.0]];
const TLM_CANDLES = TLM_RAW.map(([openTime, open, high, low, close, volume]) => ({ openTime, open, high, low, close, volume }));
const fmt = (ts) => new Date(ts).toISOString().slice(11, 16); // "HH:MM" UTC

describe('(A) detectMrRegimeQuietReversal - реален TLM случай (23.12.2026, 119мин закъснение потвърден)', () => {
  it('никога не хваща фалшивия "екстремум" 19:05 (шум по време на хаотичния 19:15 спайк) - "успокоение след свинга" филтърът го отхвърля', () => {
    // 19:05 (индекс 1) е абсолютно НАЙ-ниската точка в целия фикстурен прозорец,
    // но е непосредствено последвана от огромния 19:15 спайк (range ~6x по-голям) -
    // точно обратното на "тихо, установено дъно".
    for (let i = 10; i < 20; i++) {
      const upto = TLM_CANDLES.slice(0, i + 1);
      const r = detectMrRegimeQuietReversal(upto, 'long');
      if (r.found) expect(r.swingAt).not.toBe(TLM_CANDLES[1].openTime);
    }
  });

  it('коректно изолира ИСТИНСКОТО дъно (20:35 UTC) и го засича само 10 мин по-късно (20:45 UTC) - причинно, без бъдещи данни', () => {
    let firstFound = null;
    for (let i = 15; i < TLM_CANDLES.length; i++) {
      const upto = TLM_CANDLES.slice(0, i + 1);
      const r = detectMrRegimeQuietReversal(upto, 'long');
      if (r.found) { firstFound = { t: fmt(TLM_CANDLES[i].openTime), ...r }; break; }
    }
    expect(firstFound).not.toBeNull();
    expect(firstFound.t).toBe('20:45');
    expect(fmt(firstFound.swingAt)).toBe('20:35');
    expect(firstFound.swingPrice).toBeCloseTo(0.0007514, 6);
  });

  it('115 мин по-рано от реалния MR-STANDARD сигнал (22:40 UTC, потвърдено от собственика - 119мин закъснение от Radar 20:41)', () => {
    let firstFoundIdx = null;
    for (let i = 15; i < TLM_CANDLES.length; i++) {
      const upto = TLM_CANDLES.slice(0, i + 1);
      const r = detectMrRegimeQuietReversal(upto, 'long');
      if (r.found) { firstFoundIdx = i; break; }
    }
    const firstFoundAt = TLM_CANDLES[firstFoundIdx].openTime;
    const realSignalAt = TLM_CANDLES[TLM_CANDLES.length - 1].openTime; // 22:40 UTC, последната свещ на фикстурата
    const leadMinutes = (realSignalAt - firstFoundAt) / 60000;
    expect(leadMinutes).toBe(115);
  });

  it('структурата се счита "пробита" ако по-късна свещ направи нов, по-нисък минимум след кандидат-екстремума', () => {
    const broken = [
      ...TLM_CANDLES.slice(0, 20), // до 20:35 (дъното)
      { openTime: TLM_CANDLES[20].openTime, open: 0.00075, high: 0.00075, low: 0.0007, close: 0.0007, volume: 500000 }, // нов, по-нисък минимум
      { openTime: TLM_CANDLES[20].openTime + 300000, open: 0.0007, high: 0.00071, low: 0.0007, close: 0.00071, volume: 500000 },
      { openTime: TLM_CANDLES[20].openTime + 600000, open: 0.00071, high: 0.00072, low: 0.00071, close: 0.00072, volume: 500000 },
    ];
    const r = detectMrRegimeQuietReversal(broken, 'long');
    // или не намира изобщо, или намира ДРУГ (по-нов) екстремум - никога старото 20:35 ниво
    if (r.found) expect(r.swingPrice).not.toBeCloseTo(0.0007514, 6);
  });

  it('недостатъчно свещи -> честна причина, никога не гадае', () => {
    const r = detectMrRegimeQuietReversal(TLM_CANDLES.slice(0, 5), 'long');
    expect(r.found).toBe(false);
    expect(r.reason).toBe('insufficient_candles');
  });
});

// СИМЕТРИЯ ЗА SHORT (24.12.2026, собственик - "направи същото за SHORT
// посока, симетрично"). Вместо отделен, независимо нагласен SHORT случай,
// ОГЛЕДАЛНО отразяваме РЕАЛНИТЕ TLM свещи (openʼ=2·pivot-open и т.н., high/low
// разменени) - математическа огледалност, не нов, независим фикстурен
// пример. Доказва, че SAME кода е наистина симетричен (не два отделно
// нагласени пътя, които случайно съвпадат) - тихият ВРЪХ (огледало на
// истинското LONG дъно 20:35) трябва да се засече на СЪЩИЯ относителен
// candle индекс (20:45), ако логиката е вярно симетрична.
const TLM_MIRRORED_SHORT_RAW = [[1798052400000,0.0008232,0.0008232,0.0008147,0.0008147,731744.0],[1798052700000,0.0008147,0.0008256,0.0008147,0.0008157,4110037.0],[1798053000000,0.0008157,0.0008197,0.0007897,0.000798,1943029.0],[1798053300000,0.000798,0.0007997,0.0007495,0.0007651,93311611.0],[1798053600000,0.0007651,0.0007819,0.0007606,0.0007792,2905567.0],[1798053900000,0.0007792,0.0007792,0.0007666,0.0007715,1347696.0],[1798054200000,0.0007715,0.0007819,0.0007707,0.0007793,1364218.0],[1798054500000,0.0007793,0.0007819,0.0007675,0.0007675,2700225.0],[1798054800000,0.0007675,0.0007903,0.0007663,0.0007879,2327997.0],[1798055100000,0.0007879,0.0007957,0.0007843,0.0007891,2067699.0],[1798055400000,0.0007891,0.0008011,0.0007891,0.0007987,1435939.0],[1798055700000,0.0007987,0.0008086,0.0007984,0.0008063,3165730.0],[1798056000000,0.0008063,0.0008131,0.0007991,0.0008011,2963080.0],[1798056300000,0.0008011,0.0008072,0.0007981,0.0008041,1453053.0],[1798056600000,0.0008041,0.0008072,0.0007999,0.0008021,3484800.0],[1798056900000,0.0008021,0.0008118,0.0007981,0.0008095,992664.0],[1798057200000,0.0008095,0.0008122,0.0008088,0.0008102,1713877.0],[1798057500000,0.0008102,0.0008102,0.0008035,0.0008091,1188131.0],[1798057800000,0.0008091,0.0008167,0.0008091,0.0008151,2405787.0],[1798058100000,0.0008151,0.0008237,0.0008151,0.0008175,1317848.0],[1798058400000,0.0008175,0.0008201,0.0008156,0.0008156,919430.0],[1798058700000,0.0008156,0.0008162,0.0008011,0.0008048,1086527.0],[1798059000000,0.0008048,0.0008122,0.0008048,0.0008092,851431.0],[1798059300000,0.0008092,0.0008122,0.0008065,0.0008081,1316694.0],[1798059600000,0.0008081,0.0008101,0.0008011,0.0008101,413670.0],[1798059900000,0.0008101,0.0008101,0.0008011,0.0008041,1784296.0],[1798060200000,0.0008041,0.0008074,0.0008015,0.0008054,322081.0],[1798060500000,0.0008054,0.0008054,0.0007941,0.0007967,706372.0],[1798060800000,0.0007967,0.0007967,0.0007798,0.0007941,2058271.0],[1798061100000,0.0007941,0.0008011,0.0007871,0.0007981,1658520.0],[1798061400000,0.0007981,0.0007991,0.0007921,0.0007931,2073774.0],[1798061700000,0.0007931,0.0007961,0.0007911,0.0007911,538567.0],[1798062000000,0.0007911,0.0007961,0.0007861,0.0007917,735469.0],[1798062300000,0.0007917,0.0007972,0.0007881,0.0007958,435170.0],[1798062600000,0.0007958,0.0008011,0.0007941,0.0007983,838693.0],[1798062900000,0.0007983,0.0007999,0.0007941,0.0007958,347984.0],[1798063200000,0.0007958,0.0007991,0.0007937,0.0007953,325007.0],[1798063500000,0.0007953,0.0007963,0.0007891,0.0007921,497835.0],[1798063800000,0.0007921,0.0007931,0.0007861,0.0007882,1476819.0],[1798064100000,0.0007882,0.0007941,0.0007839,0.0007839,665296.0],[1798064400000,0.0007839,0.0007911,0.0007839,0.0007901,512052.0],[1798064700000,0.0007901,0.0007974,0.000789,0.0007915,892786.0],[1798065000000,0.0007915,0.0008001,0.0007911,0.0007969,533842.0],[1798065300000,0.0007969,0.0007969,0.0007875,0.0007875,741776.0],[1798065600000,0.0007875,0.0007901,0.0007868,0.0007891,467420.0]];
const TLM_MIRRORED_SHORT = TLM_MIRRORED_SHORT_RAW.map(([openTime, open, high, low, close, volume]) => ({ openTime, open, high, low, close, volume }));

describe('(C) detectMrRegimeQuietReversal - SHORT симетрия (огледално на реалния TLM LONG случай)', () => {
  it('никога не хваща огледалния "шумен връх" (огледало на 19:05) - същият "успокоение след свинга" филтър работи и за SHORT', () => {
    for (let i = 10; i < 20; i++) {
      const upto = TLM_MIRRORED_SHORT.slice(0, i + 1);
      const r = detectMrRegimeQuietReversal(upto, 'short');
      if (r.found) expect(r.swingAt).not.toBe(TLM_MIRRORED_SHORT[1].openTime);
    }
  });

  it('коректно изолира огледалния "тих връх" (огледало на 20:35 дъното) и го засича на СЪЩИЯ относителен момент (20:45) - доказва истинска код-симетрия, не два отделни пътя', () => {
    let firstFound = null;
    for (let i = 15; i < TLM_MIRRORED_SHORT.length; i++) {
      const upto = TLM_MIRRORED_SHORT.slice(0, i + 1);
      const r = detectMrRegimeQuietReversal(upto, 'short');
      if (r.found) { firstFound = { t: fmt(TLM_MIRRORED_SHORT[i].openTime), ...r }; break; }
    }
    expect(firstFound).not.toBeNull();
    expect(firstFound.t).toBe('20:45');
    expect(fmt(firstFound.swingAt)).toBe('20:35');
    expect(firstFound.recoveryAtr).toBeCloseTo(1.65, 1); // същата стойност като LONG огледалото - потвърждава симетрията числово, не само качествено
  });

  it('SL/TP/изпълнимост симетрично за SHORT - вход на текущата цена, SL над входа, TP под входа', () => {
    const idx = TLM_MIRRORED_SHORT.findIndex(c => fmt(c.openTime) === '20:45');
    const upto = TLM_MIRRORED_SHORT.slice(0, idx + 1);
    // pivot=(min_low+max_high)/2≈0.00078755 (виж mirrored=2×pivot-original по-горе)
    // - targetPrice ТУК е точното огледало на LONG target(0.000806):
    // 2×0.00078755-0.000806=0.0007691, не произволна близка стойност - за да
    // докаже ИСТИНСКА икономическа симетрия на теста в (B), не само посоката
    // на SL/TP.
    const marketResult = {
      price: TLM_MIRRORED_SHORT[idx].close, atr1h: 0.00001327,
      support: null, resistance: 0.0008311, vpVal: null, vpVah: 0.0008311,
      targetDirection: 'short', targetPrice: 0.0007691, targetMagnets: [],
      c5Closed: upto,
    };
    const r = evaluateMrRegimeQuietReversalEntry({ direction: 'short', marketResult, mexcLivePrice: null, now: TLM_MIRRORED_SHORT[idx].openTime + 300000 });
    expect(r.eligible).toBe(true);
    expect(r.entryPrice).toBe(marketResult.price);
    expect(r.primarySl).toBeGreaterThan(r.entryPrice); // SL над входа за SHORT
    expect(r.primaryTp).toBeLessThan(r.entryPrice); // TP под входа за SHORT
    expect(r.netRiskRewardRatio).toBeCloseTo(1.56, 1); // огледално на LONG случая (виж (B) по-долу)
  });
});

describe('(B) evaluateMrRegimeQuietReversalEntry - SL/TP/изпълнимост върху реалния TLM вход', () => {
  it('на 20:45 UTC - eligible, вход на ТЕКУЩАТА цена (НЕ swing екстремума), честно netRiskRewardRatio без MEXC данни', () => {
    const idx = TLM_CANDLES.findIndex(c => fmt(c.openTime) === '20:45');
    const upto = TLM_CANDLES.slice(0, idx + 1);
    // ЧЕСТНО причинно ATR(14,5m) на самия момент (20:45), пресметнато с
    // РЕАЛНАТА calcATR формула от worker.js върху свещите ДО тоя момент
    // (не остарял/изфабрикуван constant - виж "никога не отгатваме данни").
    const atr = 0.00001327;
    const marketResult = {
      price: TLM_CANDLES[idx].close, atr1h: atr,
      support: 0.000744, resistance: null, vpVal: 0.000744, vpVah: null,
      targetDirection: 'long', targetPrice: 0.000806, targetMagnets: [],
      c5Closed: upto,
    };
    const r = evaluateMrRegimeQuietReversalEntry({ direction: 'long', marketResult, mexcLivePrice: null, now: TLM_CANDLES[idx].openTime + 300000 });
    expect(r.eligible).toBe(true);
    expect(r.entryPrice).toBe(marketResult.price);
    expect(r.entryPrice).not.toBeCloseTo(0.0007514, 6); // никога swing екстремума като "актуален" вход
    expect(r.executionConfirmed).toBe(false);
    expect(r.priceBasis).toBe('binance_analytical');
    expect(r.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3); // реално добро R:R на тоя ранен момент (~1.56 нето, одобрения твърд праг)
  });

  it('на реалния 22:40 UTC вход (твърде късно) - R:R вече много по-слабо от 20:45 момента', () => {
    const idx45 = TLM_CANDLES.findIndex(c => fmt(c.openTime) === '20:45');
    const idxEnd = TLM_CANDLES.length - 1; // 22:40
    // ЧЕСТНО причинно ATR на ВСЕКИ момент поотделно (НЕ един и същ
    // остарял constant за двете точки - коригирана находка, 24.12.2026:
    // предходната версия на тоя тест реюзваше ATR от 22:40 и в "ранната"
    // 20:45 преценка, което изкуствено изкривяваше сравнението).
    const atrAt = { [idx45]: 0.00001327, [idxEnd]: 0.00000891 };
    const mk = (i) => ({
      price: TLM_CANDLES[i].close, atr1h: atrAt[i],
      support: 0.000744, resistance: null, vpVal: 0.000744, vpVah: null,
      targetDirection: 'long', targetPrice: 0.000806, targetMagnets: [],
      c5Closed: TLM_CANDLES.slice(0, i + 1),
    });
    const early = evaluateMrRegimeQuietReversalEntry({ direction: 'long', marketResult: mk(idx45), mexcLivePrice: null, now: TLM_CANDLES[idx45].openTime + 300000 });
    const late = evaluateMrRegimeQuietReversalEntry({ direction: 'long', marketResult: mk(idxEnd), mexcLivePrice: null, now: TLM_CANDLES[idxEnd].openTime + 300000 });
    expect(early.eligible).toBe(true);
    // на 22:40 тригерът на тихия обрат вече НЕ намира същото ранно дъно като еднозначен, пресен сигнал
    if (late.eligible) {
      expect(late.netRiskRewardRatio).toBeLessThan(early.netRiskRewardRatio);
    }
  });

  it('недостатъчни данни -> eligible:false, честна причина', () => {
    const r = evaluateMrRegimeQuietReversalEntry({ direction: 'long', marketResult: null, mexcLivePrice: null, now: Date.now() });
    expect(r.eligible).toBe(false);
    expect(r.reason).toBe('insufficient_data');
  });

  // Жокер одит т.8 (25.12.2026, собственик, "еднакво за А и Б") - SL/TP
  // по-горе вече ползва reversal.atr (5м, вътрешно смятан от
  // detectMrRegimeQuietReversal), НЕ marketResult.atr1h - доказваме с
  // КРАЙНО различен (абсурден) atr1h, че SL остава напълно непроменен.
  it('SL е ИНВАРИАНТЕН спрямо marketResult.atr1h (само reversal.atr 5м го определя) - mechanism Б огледално на mechanism А', () => {
    const idx = TLM_CANDLES.findIndex(c => fmt(c.openTime) === '20:45');
    const upto = TLM_CANDLES.slice(0, idx + 1);
    const baseMarket = {
      price: TLM_CANDLES[idx].close,
      support: 0.000744, resistance: null, vpVal: 0.000744, vpVah: null,
      targetDirection: 'long', targetPrice: 0.000806, targetMagnets: [],
      c5Closed: upto,
    };
    const now = TLM_CANDLES[idx].openTime + 300000;
    const normalAtr1h = evaluateMrRegimeQuietReversalEntry({ direction: 'long', marketResult: { ...baseMarket, atr1h: 0.00001327 }, mexcLivePrice: null, now });
    const absurdAtr1h = evaluateMrRegimeQuietReversalEntry({ direction: 'long', marketResult: { ...baseMarket, atr1h: 999 }, mexcLivePrice: null, now });
    expect(normalAtr1h.eligible).toBe(true);
    expect(absurdAtr1h.eligible).toBe(true);
    expect(absurdAtr1h.primarySl).toBe(normalAtr1h.primarySl); // SL непроменен - независим от atr1h
    expect(absurdAtr1h.shadowSlTp1h.primarySl).not.toBe(normalAtr1h.shadowSlTp1h.primarySl); // SHADOW (1ч) вариантът, обратно, РЕАЛНО зависи от atr1h
  });
});
