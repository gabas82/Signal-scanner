// Извлечена чиста бизнес логика от signal-scanner.html, за да може да се тества
// самостоятелно (Node/Vitest) и същевременно да се ползва непроменена в браузъра
// чрез <script src="signal-logic.js"> (класически script, споделя глобалния scope).

const DCA_LEVERAGE = 3;
const DCA_ENTRY = 10;
// Три нива на maintenance margin tier, доближаващи реалните Binance Futures margin tiers по дълбочина на ликвидност:
// MAJOR (най-дълбок order book) -> SEMI (средна капитализация/ликвидност) -> MINOR (по-малки/волатилни/нишови)
const MAJOR_COINS = new Set(['BTC','ETH','SOL','BNB','XRP','DOGE','LTC']);
const SEMI_MAJOR_COINS = new Set(['ADA','AVAX','LINK','DOT','UNI','ATOM','NEAR','SUI','APT','AAVE','ARB','TON','ETC']);
const MAINTENANCE_RATE_MAJOR = 0.004;
const MAINTENANCE_RATE_SEMI = 0.0065; // полу-мейджъри: по-плитка книга от топ 7, но все пак ликвидни
const MAINTENANCE_RATE_MINOR = 0.01; // по-волатилни/нискокапитализирани монети - по-висок реален margin tier

const SYMBOL_MAP = {'MATIC':'POL','TIAO':'TIA'};
function fixSymbol(s) { return (SYMBOL_MAP[s] || s) + 'USDT'; }

// Пресъздава логиката на потребителски Pine Script индикатор "Mario – ALT Radar
// Symbols" в JS: 4 условия (BTC.D пада / TOTAL3 расте / OTHERS расте / ALT-BTC
// расте спрямо своя 5-дневен SMA), сборувани в резултат 0-4, който определя
// PRESSURE/EXPANSION/SEASON нивото. SMA(null) означава недостатъчно история
// (все още) - условието просто не се брои, вместо да гърми.
//
// Всяко условие изисква отклонението от SMA да е поне stdMult (по подразбиране
// 0.5) стандартни отклонения на същия 5-дневен прозорец - без този праг чист
// пазарен шум (+0.01% над средната) в страничен/"мъртъв" пазар лъжливо
// покриваше и 4-те условия едновременно (реален случай: BTC.D/TOTAL3/OTHERS
// на части от процента над своите SMA, докато пазарът реално не мърда).
// Стандартното отклонение (не фиксиран %) се самонагласява за всеки показател -
// BTC.D се движи в процентни пунктове, TOTAL3/OTHERS в милиарди долари.
function calcAltRadarScore(btcD, total3, others, altBtc, btcDSma, total3Sma, othersSma, altBtcSma, btcDStd, total3Std, othersStd, altBtcStd, opts) {
  const stdMult = opts?.stdMult ?? 0.5;
  let score = 0;
  if (btcDSma != null && btcDStd != null && (btcDSma - btcD) > stdMult * btcDStd) score++;
  if (total3Sma != null && total3Std != null && (total3 - total3Sma) > stdMult * total3Std) score++;
  if (othersSma != null && othersStd != null && (others - othersSma) > stdMult * othersStd) score++;
  if (altBtcSma != null && altBtcStd != null && (altBtc - altBtcSma) > stdMult * altBtcStd) score++;
  return score;
}

function calcAltRadarSignal(score, pressureMin, expansionMin, seasonMin) {
  const pMin = pressureMin ?? 2, eMin = expansionMin ?? 3, sMin = seasonMin ?? 4;
  if (score >= sMin) return 'season';
  if (score >= eMin) return 'expansion';
  if (score >= pMin) return 'pressure';
  return 'none';
}

function calcSMA(closes, period) {
  if (closes.length < period) return null;
  return closes.slice(-period).reduce((a,b) => a+b, 0) / period;
}

// ═══ MA CROSS ПРОЕКЦИЯ ПРИ ПОСТОЯННА ЦЕНА ══════════════════════════════════
// (виж discussion-а "Death Cross проекция" - идея, взета от Telegram пост с
// дневна+седмична SMA50/SMA200 прогноза). ЧИСТО математическа екстраполация
// на вече познатата SMA формула, при предположение че цената "замръзва" на
// последното реално затваряне - НЕ е прогноза за цената, само за това какво
// би станало на самите индикатори, ако движение изобщо няма.

// Разширява реалната история с `extraSteps` копия на последното затваряне -
// основата, върху която се симулира всяка бъдеща стъпка.
function buildProjectedSeries(closes, extraSteps) {
  const lastClose = closes[closes.length - 1];
  return closes.concat(Array(extraSteps).fill(lastClose));
}

// SMA в даден индекс на вече разширен series (не самия calcSMA, защото той
// винаги гледа последните N елемента на целия масив - тук ни трябва SMA В
// КОНКРЕТЕН минал/бъдещ момент, не само "последните N").
function smaAt(series, endIndexInclusive, period) {
  if (endIndexInclusive - period + 1 < 0) return null;
  let sum = 0;
  for (let i = endIndexInclusive - period + 1; i <= endIndexInclusive; i++) sum += series[i];
  return sum / period;
}

// Симулира напред (ден по ден / седмица по седмица, според гранулярността на
// `closes`) докато SMA(shortPeriod) пресече SMA(longPeriod) - при
// предположение за постоянна бъдеща цена. Връща
// {stepsAhead, direction:'golden'|'death', fromState} при намерено
// пресичане в рамките на `maxStepsAhead`, иначе null (недостатъчно история,
// текущите SMA вече са точно равни - двусмислено, или няма пресичане в
// прозореца).
function projectMACrossDate(closes, shortPeriod, longPeriod, maxStepsAhead) {
  if (!Array.isArray(closes) || closes.length < longPeriod) return null;
  const series = buildProjectedSeries(closes, maxStepsAhead);
  const baseIndex = closes.length - 1;
  const shortNow = smaAt(series, baseIndex, shortPeriod);
  const longNow = smaAt(series, baseIndex, longPeriod);
  if (shortNow == null || longNow == null) return null;
  const startState = shortNow > longNow ? 'golden' : (shortNow < longNow ? 'death' : 'flat');
  if (startState === 'flat') return null;
  const direction = startState === 'golden' ? 'death' : 'golden';
  for (let k = 1; k <= maxStepsAhead; k++) {
    const idx = baseIndex + k;
    const s = smaAt(series, idx, shortPeriod);
    const l = smaAt(series, idx, longPeriod);
    const state = s > l ? 'golden' : (s < l ? 'death' : 'flat');
    if (state !== startState) return { stepsAhead: k, direction, fromState: startState };
  }
  return null;
}

// Огледално на projectMACrossDate по-горе, но НАЗАД вместо напред - сканира
// РЕАЛНАТА (не прогнозната) история за ПОСЛЕДНАТА смяна на GOLDEN/DEATH
// състоянието, за да покажем ясно "пресичането вече настъпи на дата X", вместо
// само мълчаливо да сменим цвета на бейджа (виж discussion-а "искам да е ясно,
// че е настъпил даден Death Cross"). `stepsAgo` е колко свещи назад от
// последната е станала смяната (0 = на самата последна свещ).
function findLastMACross(closes, shortPeriod, longPeriod) {
  if (!Array.isArray(closes) || closes.length < longPeriod + 1) return null;
  let lastFlipIndex = null, lastFlipDirection = null, prevState = null;
  for (let i = longPeriod - 1; i < closes.length; i++) {
    const s = smaAt(closes, i, shortPeriod);
    const l = smaAt(closes, i, longPeriod);
    if (s == null || l == null) continue;
    const state = s > l ? 'golden' : (s < l ? 'death' : 'flat');
    if (state === 'flat') continue;
    if (prevState && state !== prevState) { lastFlipIndex = i; lastFlipDirection = state; }
    prevState = state;
  }
  if (lastFlipIndex == null) return null;
  return { stepsAgo: (closes.length - 1) - lastFlipIndex, direction: lastFlipDirection };
}

// ETH/BTC RATIO SERIES (за ETH/BTC Golden/Death Cross - виж discussion-а "ETH
// спрямо BTC"): findLastMACross/projectMACrossDate по-горе работят върху
// произволен масив close цени, значи същата логика важи директно и върху
// ratio (closeA/closeB) вместо чиста цена - просто трябва двата масива
// klines да се подравнят по openTime, защото Binance понякога връща леко
// различен брой свещи за двата символа (fetch в различни моменти).
function buildRatioSeries(klinesA, klinesB) {
  if (!Array.isArray(klinesA) || !Array.isArray(klinesB)) return [];
  const closeByTimeB = new Map();
  for (const k of klinesB) closeByTimeB.set(k[0], parseFloat(k[4]));
  const pairs = [];
  for (const k of klinesA) {
    const closeB = closeByTimeB.get(k[0]);
    if (closeB == null || closeB === 0) continue;
    pairs.push([k[0], parseFloat(k[4]) / closeB]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs.map(p => p[1]);
}

function calcStdDev(closes, period) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const mean = slice.reduce((a,b) => a+b, 0) / period;
  const variance = slice.reduce((a,b) => a + (b-mean)*(b-mean), 0) / period;
  return Math.sqrt(variance);
}

// Wilder RMA изглаждане (alpha = 1/period), не обикновена SMA на последните
// `period` разлики - TradingView ta.rsi() ползва точно тази смяна и носи
// напред цялата история с експоненциално затихващо тегло, докато старата
// версия гледаше само последния прозорец без памет отвъд него (реален пример:
// Worker RSI 28.8 vs TradingView RSI 30.3 на един и същ момент). За масив с
// точно period+1 стойности резултатът е идентичен на старата SMA версия
// (само seed стъпката, без допълнително изглаждане) - границите/edge case
// тестовете затова остават непроменени.
function calcRSI(closes, period) {
  const n = closes.length;
  if (n < period + 1) return null;
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff; else avgLoss += Math.abs(diff);
  }
  avgGain /= period; avgLoss /= period;
  for (let i = period + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - (100 / (1 + avgGain / avgLoss));
}

// Масив от RSI стойности (същата Wilder RMA формула като calcRSI, за
// консистентност) - по една на всяка позиция >= period, null преди това.
// Нужен е за сигнали, които сравняват RSI на текущата спрямо по-стари свещи
// (bullish divergence), не само последната стойност.
//
// Линейна O(n) версия вместо предишната O(n^2) (byte-identical копие на
// същата оптимизация в worker.js) - старата имплементация викаше
// calcRSI(closes.slice(0, i + 1), period) за ВСЯКА позиция, което означава
// пълно преизчисляване на Wilder RMA изглаждането от началото на масива на
// всеки индекс. Тук seed стъпката (avgGain/avgLoss от closes[1..period]) се
// прави ВЕДНЪЖ, после Wilder RMA се пренася напред инкрементално - същата
// рекурсия като calcRSI, само изчислена веднъж, не преповторена за всеки
// индекс. Резултатът е byte-identical на старата версия - самата Wilder
// формула не е променена, само начинът на изчисление.
function calcRSISeries(closes, period) {
  const n = closes.length;
  const series = new Array(n).fill(null);
  if (n < period + 1) return series;
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff; else avgLoss += Math.abs(diff);
  }
  avgGain /= period; avgLoss /= period;
  series[period] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
  for (let i = period + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    series[i] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
  }
  return series;
}

// Масив от EMA стойности (стандартна експоненциална формула, seed-ната със SMA
// на първите `period` затваряния) - нужен за crossover детекция (SHIFT сигнала).
function calcEMASeries(closes, period) {
  if (closes.length < period) return new Array(closes.length).fill(null);
  const series = new Array(closes.length).fill(null);
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  series[period - 1] = ema;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
    series[i] = ema;
  }
  return series;
}

// ─── "Mario – Capitulation Suite" (личен Pine Script индикатор на потребителя) ───
// Пресъздава FLUSH/BASE/SQUEEZE/SHIFT/IMPULSE сигналите му в чист JS върху масив
// от свещи {open,high,low,close,volume} (най-стара -> най-нова). "Cooldown"-ът от
// оригинала (не повтаряй сигнал N свещи след предишния) е изпуснат нарочно - тук
// само показваме дали условието е вярно на последната свещ, без anti-spam логика
// за push известия, каквато TradingView алармите имат.

// FLUSH: капитулационен flush - екстремно ниска RSI + вол spike + голям диапазон +
// мечка свещ, филтрирано по HTF (4ч+1д RSI) oversold, за да не хваща шум.
function calcFlushSignal(candles, htfExtreme, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, rsiFlushLevel = opts.rsiFlushLevel ?? 25;
  const volLen = opts.volLen ?? 20, volFlushMult = opts.volFlushMult ?? 2.5;
  const rangeLen = opts.rangeLen ?? 20, rangeMult = opts.rangeMult ?? 2.0;
  const useHTFFilter = opts.useHTFFilter ?? true;
  const n = candles.length;
  if (n < Math.max(rsiLen, volLen, rangeLen) + 1) return false;
  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);
  const ranges = candles.map(c => c.high - c.low);
  const rsi = calcRSISeries(closes, rsiLen)[n - 1];
  const volMA = calcSMA(volumes, volLen);
  const rangeMA = calcSMA(ranges, rangeLen);
  if (rsi == null || volMA == null || rangeMA == null) return false;
  const last = candles[n - 1];
  const volSpike = last.volume > volMA * volFlushMult;
  const rangeSpike = (last.high - last.low) > rangeMA * rangeMult;
  const bearCandle = last.close < last.open;
  const htfFilter = useHTFFilter ? htfExtreme : true;
  return rsi < rsiFlushLevel && volSpike && rangeSpike && bearCandle && htfFilter;
}

// BLOWOFF: огледалната версия на FLUSH при връх - екстремно висока RSI + вол spike +
// голям диапазон + бичи свещ, филтрирано по HTF overbought (mirror на FLUSH-ия oversold).
function calcBlowoffSignal(candles, htfOverbought, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, rsiBlowoffLevel = opts.rsiBlowoffLevel ?? 75;
  const volLen = opts.volLen ?? 20, volFlushMult = opts.volFlushMult ?? 2.5;
  const rangeLen = opts.rangeLen ?? 20, rangeMult = opts.rangeMult ?? 2.0;
  const useHTFFilter = opts.useHTFFilter ?? true;
  const n = candles.length;
  if (n < Math.max(rsiLen, volLen, rangeLen) + 1) return false;
  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);
  const ranges = candles.map(c => c.high - c.low);
  const rsi = calcRSISeries(closes, rsiLen)[n - 1];
  const volMA = calcSMA(volumes, volLen);
  const rangeMA = calcSMA(ranges, rangeLen);
  if (rsi == null || volMA == null || rangeMA == null) return false;
  const last = candles[n - 1];
  const volSpike = last.volume > volMA * volFlushMult;
  const rangeSpike = (last.high - last.low) > rangeMA * rangeMult;
  const bullCandle = last.close > last.open;
  const htfFilter = useHTFFilter ? htfOverbought : true;
  return rsi > rsiBlowoffLevel && volSpike && rangeSpike && bullCandle && htfFilter;
}

// BASE: скрита bullish дивергенция (цената прави по-ниско дъно, RSI прави по-високо
// дъно) + сух обем + малък диапазон + RSI се възстановява над базовото ниво.
function calcBaseSignal(candles, htfExtreme, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, rsiBaseLevel = opts.rsiBaseLevel ?? 35;
  const volLen = opts.volLen ?? 20, volDryMult = opts.volDryMult ?? 0.8;
  const rangeLen = opts.rangeLen ?? 20;
  const useHTFFilter = opts.useHTFFilter ?? true;
  const n = candles.length;
  if (n < Math.max(rsiLen, volLen, rangeLen) + 11) return false;
  const closes = candles.map(c => c.close);
  const lows = candles.map(c => c.low);
  const volumes = candles.map(c => c.volume);
  const ranges = candles.map(c => c.high - c.low);
  const rsiSeries = calcRSISeries(closes, rsiLen);
  const volMA = calcSMA(volumes, volLen);
  const rangeMA = calcSMA(ranges, rangeLen);
  const rsi = rsiSeries[n - 1], rsi5 = rsiSeries[n - 6], rsi10 = rsiSeries[n - 11];
  if (rsi == null || rsi5 == null || rsi10 == null || volMA == null || rangeMA == null) return false;
  const priceLowerLow = lows[n - 1] < lows[n - 6] && lows[n - 6] < lows[n - 11];
  const rsiHigherLow = rsi > rsi5 && rsi5 > rsi10;
  const bullDiv = priceLowerLow && rsiHigherLow;
  const last = candles[n - 1];
  const volDry = last.volume < volMA * volDryMult;
  const smallRange = (last.high - last.low) < rangeMA;
  const rsiRecover = rsi > rsiBaseLevel;
  const htfFilter = useHTFFilter ? htfExtreme : true;
  return bullDiv && volDry && smallRange && rsiRecover && htfFilter;
}

// Сила на "скритата" bullish дивергенция зад BASE сигнала - колкото по-голяма, толкова
// по-убедителен е моделът "втори, по-нисък под, но с отслабващ низходящ момент" (RSI
// расте докато цената пада). Само за РАНЖИРАНЕ на вече активни BASE монети - не заменя
// самия calcBaseSignal boolean gate.
function calcBaseDivergenceStrength(candles, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14;
  const n = candles.length;
  if (n < rsiLen + 11) return { score: 0, priceDropPct: 0, rsiGain: 0 };
  const closes = candles.map(c => c.close);
  const lows = candles.map(c => c.low);
  const rsiSeries = calcRSISeries(closes, rsiLen);
  const rsi = rsiSeries[n - 1], rsi10 = rsiSeries[n - 11];
  const lowNow = lows[n - 1], lowThen = lows[n - 11];
  if (rsi == null || rsi10 == null || lowThen <= 0) return { score: 0, priceDropPct: 0, rsiGain: 0 };
  const priceDropPct = Math.max(0, (lowThen - lowNow) / lowThen * 100);
  const rsiGain = Math.max(0, rsi - rsi10);
  return { score: priceDropPct + rsiGain, priceDropPct, rsiGain };
}

// Сила на "скритата" bearish дивергенция зад DISTRIBUTION сигнала - огледална
// на calcBaseDivergenceStrength по-горе ("по-висок връх, но с отслабващ
// възходящ момент" - RSI пада докато цената расте). Само за показване на
// относителната сила на вече активен DISTRIBUTION - не заменя calcDistributionSignal.
function calcDistributionDivergenceStrength(candles, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14;
  const n = candles.length;
  if (n < rsiLen + 11) return { score: 0, priceRisePct: 0, rsiDrop: 0 };
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const rsiSeries = calcRSISeries(closes, rsiLen);
  const rsi = rsiSeries[n - 1], rsi10 = rsiSeries[n - 11];
  const highNow = highs[n - 1], highThen = highs[n - 11];
  if (rsi == null || rsi10 == null || highThen <= 0) return { score: 0, priceRisePct: 0, rsiDrop: 0 };
  const priceRisePct = Math.max(0, (highNow - highThen) / highThen * 100);
  const rsiDrop = Math.max(0, rsi10 - rsi);
  return { score: priceRisePct + rsiDrop, priceRisePct, rsiDrop };
}

// DISTRIBUTION: огледалната версия на BASE при връх - скрита bearish дивергенция
// (цената прави по-високо връх, RSI прави по-нисък връх) + сух обем + малък
// диапазон + RSI се отдръпва под "top" нивото + HTF overbought филтър.
function calcDistributionSignal(candles, htfOverbought, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, rsiTopLevel = opts.rsiTopLevel ?? 65;
  const volLen = opts.volLen ?? 20, volDryMult = opts.volDryMult ?? 0.8;
  const rangeLen = opts.rangeLen ?? 20;
  const useHTFFilter = opts.useHTFFilter ?? true;
  const n = candles.length;
  if (n < Math.max(rsiLen, volLen, rangeLen) + 11) return false;
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const volumes = candles.map(c => c.volume);
  const ranges = candles.map(c => c.high - c.low);
  const rsiSeries = calcRSISeries(closes, rsiLen);
  const volMA = calcSMA(volumes, volLen);
  const rangeMA = calcSMA(ranges, rangeLen);
  const rsi = rsiSeries[n - 1], rsi5 = rsiSeries[n - 6], rsi10 = rsiSeries[n - 11];
  if (rsi == null || rsi5 == null || rsi10 == null || volMA == null || rangeMA == null) return false;
  const priceHigherHigh = highs[n - 1] > highs[n - 6] && highs[n - 6] > highs[n - 11];
  const rsiLowerHigh = rsi < rsi5 && rsi5 < rsi10;
  const bearDiv = priceHigherHigh && rsiLowerHigh;
  const last = candles[n - 1];
  const volDry = last.volume < volMA * volDryMult;
  const smallRange = (last.high - last.low) < rangeMA;
  const rsiRetreat = rsi < rsiTopLevel;
  const htfFilter = useHTFFilter ? htfOverbought : true;
  return bearDiv && volDry && smallRange && rsiRetreat && htfFilter;
}

// SQUEEZE: бичи свещ + вол spike (сама сила като FLUSH прага) + RSI над 40 - типично
// кратък шорт-скуийз изблик.
function calcSqueezeSignal(candles, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, volLen = opts.volLen ?? 20, volFlushMult = opts.volFlushMult ?? 2.5;
  const n = candles.length;
  if (n < Math.max(rsiLen, volLen) + 1) return false;
  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);
  const rsi = calcRSISeries(closes, rsiLen)[n - 1];
  const volMA = calcSMA(volumes, volLen);
  if (rsi == null || volMA == null) return false;
  const last = candles[n - 1];
  const bullCandle = last.close > last.open;
  const volSpike = last.volume > volMA * volFlushMult;
  return bullCandle && volSpike && rsi > 40;
}

// DUMP SQUEEZE: огледалната версия на SQUEEZE при връх - мечка свещ + вол spike
// (same сила като SQUEEZE прага) + RSI под 60 - типично кратък "long squeeze"
// изблик надолу (последно влезлите на дълго биват изхвърлени).
function calcDumpSqueezeSignal(candles, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, volLen = opts.volLen ?? 20, volFlushMult = opts.volFlushMult ?? 2.5;
  const n = candles.length;
  if (n < Math.max(rsiLen, volLen) + 1) return false;
  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);
  const rsi = calcRSISeries(closes, rsiLen)[n - 1];
  const volMA = calcSMA(volumes, volLen);
  if (rsi == null || volMA == null) return false;
  const last = candles[n - 1];
  const bearCandle = last.close < last.open;
  const volSpike = last.volume > volMA * volFlushMult;
  return bearCandle && volSpike && rsi < 60;
}

// SHIFT: бърз EMA пресича нагоре бавния EMA + RSI над 45 - смяна на тренда нагоре.
function calcShiftSignal(candles, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, emaFastLen = opts.emaFastLen ?? 20, emaSlowLen = opts.emaSlowLen ?? 50;
  const n = candles.length;
  if (n < emaSlowLen + 1) return false;
  const closes = candles.map(c => c.close);
  const rsi = calcRSISeries(closes, rsiLen)[n - 1];
  const emaFastSeries = calcEMASeries(closes, emaFastLen);
  const emaSlowSeries = calcEMASeries(closes, emaSlowLen);
  const fNow = emaFastSeries[n - 1], fPrev = emaFastSeries[n - 2];
  const sNow = emaSlowSeries[n - 1], sPrev = emaSlowSeries[n - 2];
  if (rsi == null || fNow == null || fPrev == null || sNow == null || sPrev == null) return false;
  const crossover = fPrev <= sPrev && fNow > sNow;
  return crossover && rsi > 45;
}

// SHIFT DOWN: огледалната версия на SHIFT при връх - бърз EMA пресича надолу
// бавния EMA + RSI под 55 - смяна на тренда надолу.
function calcShiftDownSignal(candles, opts = {}) {
  const rsiLen = opts.rsiLen ?? 14, emaFastLen = opts.emaFastLen ?? 20, emaSlowLen = opts.emaSlowLen ?? 50;
  const n = candles.length;
  if (n < emaSlowLen + 1) return false;
  const closes = candles.map(c => c.close);
  const rsi = calcRSISeries(closes, rsiLen)[n - 1];
  const emaFastSeries = calcEMASeries(closes, emaFastLen);
  const emaSlowSeries = calcEMASeries(closes, emaSlowLen);
  const fNow = emaFastSeries[n - 1], fPrev = emaFastSeries[n - 2];
  const sNow = emaSlowSeries[n - 1], sPrev = emaSlowSeries[n - 2];
  if (rsi == null || fNow == null || fPrev == null || sNow == null || sPrev == null) return false;
  const crossunder = fPrev >= sPrev && fNow < sNow;
  return crossunder && rsi < 55;
}

// IMPULSE LONG/SHORT: тясна предходна свещ (компресия) + вол build-up + пробив на
// 10-свещния хай/лоу - ранен импулс в посока на пробива. Потиска се, ако FLUSH вече
// е активен на същата свещ (за да не се двоят сигналите).
function calcImpulseSignal(candles, flushActive, opts = {}) {
  const volLen = opts.volLen ?? 20, volImpulseMult = opts.volImpulseMult ?? 1.8;
  const rangeLen = opts.rangeLen ?? 20;
  const n = candles.length;
  if (n < Math.max(volLen, rangeLen, 10) + 2) return { long: false, short: false };
  const volumes = candles.map(c => c.volume);
  const ranges = candles.map(c => c.high - c.low);
  const volMA = calcSMA(volumes, volLen);
  const rangeMA = calcSMA(ranges, rangeLen);
  if (volMA == null || rangeMA == null) return { long: false, short: false };
  const prev = candles[n - 2], last = candles[n - 1];
  const tightRangePrev = (prev.high - prev.low) < rangeMA * 0.7;
  const volBuild = last.volume > volMA * volImpulseMult;
  const window = candles.slice(n - 11, n - 1);
  const highest10 = Math.max(...window.map(c => c.high));
  const lowest10 = Math.min(...window.map(c => c.low));
  const breakHigh = last.close > highest10;
  const breakLow = last.close < lowest10;
  return {
    long: tightRangePrev && volBuild && breakHigh && !flushActive,
    short: tightRangePrev && volBuild && breakLow && !flushActive,
  };
}

// ─── "Mario WARMING Gate + SUPER Override" (личен Pine Script индикатор) ─────
// True Range / ATR (проста SMA версия, за консистентност с останалите
// приближени индикатори в приложението - не истинската Wilder RMA).
function calcTrueRangeSeries(candles) {
  return candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
}
// Wilder RMA на True Range (същото изглаждане като calcRSI по-горе, а не
// плъзгаща SMA само на последния прозорец) - за да съвпада с TradingView
// ta.atr(). При масив с точно `period` TR стойности резултатът е идентичен
// на старата SMA версия (само seed, без допълнително изглаждане).
function calcATR(candles, period) {
  const tr = calcTrueRangeSeries(candles);
  const n = tr.length;
  if (n < period) return null;
  let atr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < n; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
  }
  return atr;
}

// Оценява волуменния "warming" tier на последната свещ (1H по подразбиране в
// оригинала): WARMING/HOT/SUPER спрямо обемната MA, само ако диапазонът е
// компресиран (ATR% <= праг) - т.е. "затишие преди буря". easeFactor<1 обхваща
// "Boost Window" ефекта (по-лесно задействане за няколко часа след голям 4Ч обем).
function calcWarmingTier(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, atrLen = opts.atrLen ?? 20;
  const atrPctMax = opts.atrPctMax ?? 0.75;
  const useCompression = opts.useCompression ?? true;
  const easeFactor = opts.easeFactor ?? 1;
  const warm1 = (opts.warm1x ?? 1.5) * easeFactor;
  const warm2 = (opts.warm2x ?? 2.0) * easeFactor;
  const warm3 = (opts.warm3x ?? 3.0) * easeFactor;
  const n = candles.length;
  if (n < Math.max(volLen, atrLen) + 1) return { tier: 'none', volX: null, atrPct: null, direction: 'flat' };
  const volumes = candles.map(c => c.volume);
  const volMA = calcSMA(volumes, volLen);
  const atr = calcATR(candles, atrLen);
  const last = candles[n - 1];
  if (volMA == null || atr == null) return { tier: 'none', volX: null, atrPct: null, direction: 'flat' };
  const volX = volMA > 0 ? last.volume / volMA : 0;
  const atrPct = (atr / last.close) * 100;
  const compressOK = !useCompression || atrPct <= atrPctMax;
  const direction = last.close > last.open ? 'up' : last.close < last.open ? 'down' : 'flat';
  let tier = 'none';
  if (compressOK && direction !== 'flat') {
    if (volX >= warm3) tier = 'super';
    else if (volX >= warm2) tier = 'hot';
    else if (volX >= warm1) tier = 'warm';
  }
  return { tier, volX, atrPct, direction };
}

// 4Ч "голям обем" потвърждение - независимо от компресията, само посока + spike.
function calc4HBigVolume(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, threshold = opts.threshold ?? 2.5;
  const n = candles.length;
  if (n < volLen + 1) return { active: false, direction: 'flat', volX: null };
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  if (volMA == null) return { active: false, direction: 'flat', volX: null };
  const last = candles[n - 1];
  const volX = volMA > 0 ? last.volume / volMA : 0;
  const direction = last.close > last.open ? 'up' : last.close < last.open ? 'down' : 'flat';
  return { active: volX >= threshold && direction !== 'flat', direction, volX };
}

// Dump Cascade (15м): брои "силно червени" свещи (тяло >= dumpBodyPctMin % от
// диапазона) сред последните dumpBars - >= dumpMinCount означава каскаден срив.
function calcDumpCascade(candles, opts = {}) {
  const dumpBars = opts.dumpBars ?? 3, dumpMinCount = opts.dumpMinCount ?? 2;
  const dumpBodyPctMin = opts.dumpBodyPctMin ?? 60;
  const n = candles.length;
  if (n < dumpBars) return { active: false, redCount: 0 };
  let redCount = 0;
  for (let i = n - dumpBars; i < n; i++) {
    const c = candles[i];
    const range = Math.max(c.high - c.low, 1e-9);
    const bodyPct = (Math.abs(c.close - c.open) / range) * 100;
    if (c.close < c.open && bodyPct >= dumpBodyPctMin) redCount++;
  }
  return { active: redCount >= dumpMinCount, redCount };
}

// Обемно-претеглен посочен натиск (сума на (close-open)*volume) над последните `len`
// свещи - положителен => купувачите доминират по обем, отрицателен => продавачите.
function calcVolumePressure(candles, len) {
  const n = candles.length;
  if (n < len) return { press: 0, biasLong: false, biasShort: false };
  let press = 0;
  for (let i = n - len; i < n; i++) {
    const c = candles[i];
    press += (c.close - c.open) * c.volume;
  }
  return { press, biasLong: press > 0, biasShort: press < 0 };
}

// 15м контекст за "MM WARMING→IMPULSE": обемен spike + растящ обем (warmBars
// последователни свещи) + ATR компресия => отваря ARM прозорец за entry на по-нисък TF.
function calcWarmingContext(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, atrLen = opts.atrLen ?? 14;
  const warmVolX = opts.warmVolX ?? 1.6, warmBars = opts.warmBars ?? 3;
  const useComp = opts.useComp ?? true, atrPctMax = opts.atrPctMax ?? 1.2;
  const pressLen = opts.pressLen ?? 6;
  const n = candles.length;
  const minLen = Math.max(volLen, atrLen, pressLen) + warmBars + 1;
  if (n < minLen) return { warming: false, biasLong: false, biasShort: false, volX: null, atrPct: null };

  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  const atr = calcATR(candles, atrLen);
  const last = candles[n - 1];
  if (volMA == null || atr == null) return { warming: false, biasLong: false, biasShort: false, volX: null, atrPct: null };

  const volX = volMA > 0 ? last.volume / volMA : 0;
  const atrPct = (atr / last.close) * 100;
  const compOK = !useComp || atrPct <= atrPctMax;

  let riseCount = 0;
  for (let i = 0; i < warmBars; i++) {
    const cur = candles[n - 1 - i];
    const prev = candles[n - 2 - i];
    if (cur.volume > prev.volume) riseCount++;
  }
  const volRise = riseCount >= (warmBars - 1);

  const { biasLong, biasShort } = calcVolumePressure(candles, pressLen);
  const warming = volX >= warmVolX && volRise && compOK;
  return { warming, biasLong, biasShort, volX, atrPct };
}

// 5м impulse entry: обемен spike + голямо тяло + пробив на предходния high/low.
function calcEntryImpulse(candles, opts = {}) {
  const volLen = opts.volLen ?? 20;
  const impVolX = opts.impVolX ?? 2.2;
  const bodyPctMin = opts.bodyPctMin ?? 0.55;
  const n = candles.length;
  if (n < volLen + 2) return { impulseUp: false, impulseDn: false, volX: null, bodyPct: null };
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  if (volMA == null) return { impulseUp: false, impulseDn: false, volX: null, bodyPct: null };
  const last = candles[n - 1], prev = candles[n - 2];
  const range = Math.max(last.high - last.low, 1e-9);
  const bodyPct = Math.abs(last.close - last.open) / range;
  const volX = volMA > 0 ? last.volume / volMA : 0;
  const impulseVolOK = volX >= impVolX;
  const impulseBodyOK = bodyPct >= bodyPctMin;
  const impulseUp = impulseVolOK && impulseBodyOK && last.close > prev.high && last.close > last.open;
  const impulseDn = impulseVolOK && impulseBodyOK && last.close < prev.low && last.close < last.open;
  return { impulseUp, impulseDn, volX, bodyPct };
}

// "MM x25" - по-безопасен/по-тесен вход: EMA тренд филтър + анти-спайк проверка
// (обемът/диапазонът да НЕ е екстремен, за разлика от impulse entry-то).
function calcMMx25Entry(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, atrLen = opts.atrLen ?? 14, emaLen = opts.emaLen ?? 20;
  const proxyVolX = opts.proxyVolX ?? 2.5, proxyATRX = opts.proxyATRX ?? 1.8;
  const n = candles.length;
  const minLen = Math.max(volLen, atrLen, emaLen) + 1;
  if (n < minLen) return { long: false, short: false, ema: null };
  const emaSeries = calcEMASeries(candles.map(c => c.close), emaLen);
  const ema = emaSeries[n - 1];
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  const atr = calcATR(candles, atrLen);
  const last = candles[n - 1];
  if (ema == null || volMA == null || atr == null) return { long: false, short: false, ema: null };
  const proxyOK = last.volume <= volMA * proxyVolX && (last.high - last.low) <= atr * proxyATRX;
  return { long: last.close > ema && proxyOK, short: last.close < ema && proxyOK, ema, proxyOK };
}

function detectBottom(coin) {
  let score = 0;
  if (Math.abs(coin.funding) < 0.03) score++;
  if (coin.oiDelta > 1) score++;
  if (coin.chg24 < -5) score++;
  if (coin.longPct < 45) score++;
  if (coin.pctFromAtl !== null && coin.pctFromAtl < 100) score += 2;
  return score >= 3;
}

function detectTop(coin) {
  let score = 0;
  if (coin.funding > 0.08) score += 2;
  if (coin.oiDelta < -1) score++;
  if (coin.chg24 > 10) score++;
  if (coin.longPct > 70) score += 2;
  if (coin.pctFromAth !== null && coin.pctFromAth > -15) score += 2;
  return score >= 4;
}

function calcSignal(coin) {
  let ls = 0, ss = 0;
  if (coin.chg24 >= 10) ls += 3; else if (coin.chg24 >= 5) ls += 2; else if (coin.chg24 >= 2) ls += 1;
  else if (coin.chg24 <= -10) ss += 3; else if (coin.chg24 <= -5) ss += 2; else if (coin.chg24 <= -2) ss += 1;
  if (coin.longPct >= 65) ls += 2; else if (coin.longPct >= 58) ls += 1;
  else if (coin.shortPct >= 55) ss += 1; else if (coin.shortPct >= 65) ss += 2;
  if (coin.funding < -0.01) ls += 1; else if (coin.funding > 0.08) ss += 2; else if (coin.funding > 0.05) ss += 1; else if (coin.funding > 0.03) ss += 1;
  if (coin.vol24 > 1000000000) ls += 1; else if (coin.vol24 > 500000000) ls += 1;
  if (coin.isTrending && coin.chg24 > 0) ls += 1; if (coin.isTrending && coin.chg24 < 0) ss += 1;
  if (coin.liqBias === 'long') ls += 1; if (coin.liqBias === 'short') ss += 1;
  if (coin.funding > 0.06 && Math.abs(coin.longPct - 50) < 15) return {signal:'SQUEEZE',ls,ss};
  if (ls >= 3) return {signal:'LONG',ls,ss}; if (ss >= 3) return {signal:'SHORT',ls,ss};
  if (ls >= 2 && ls > ss) return {signal:'LONG',ls,ss}; if (ss >= 2 && ss > ls) return {signal:'SHORT',ls,ss};
  return {signal:'NEUTRAL',ls,ss};
}

// Оценява дали близък голям ликвидационен клъстер (от вече показвания в
// "🔴 ЛИК НИВА" CoinGlass heatmap) действа като "магнит" за цената — честа
// пазарна интуиция е, че цената се тегли към зони с натрупани ликвидации.
// above/below: масиви {price, amount}, каквито връща getLiqNearPrice() -
// above = зони НАД текущата цена (предимно шорт ликвидации, дърпат нагоре),
// below = зони ПОД текущата цена (предимно лонг ликвидации, дърпат надолу).
// Сигналът се брои само ако едната страна ясно доминира (>=1.5x) И най-близката
// ѝ зона е достатъчно близо (<=8% от цената), за да е реалистично "достижима".
function calcLiquidityBias(above, below, price) {
  const sumAmt = arr => (arr || []).reduce((s, l) => s + (l.amount || 0), 0);
  const nearestPct = l => (l && price) ? Math.abs((l.price - price) / price) * 100 : Infinity;
  const aboveAmt = sumAmt(above), belowAmt = sumAmt(below);
  const nearestAbovePct = nearestPct(above && above[0]);
  const nearestBelowPct = nearestPct(below && below[0]);
  const NEAR_THRESHOLD_PCT = 8;
  const DOMINANCE_RATIO = 1.5;
  if (aboveAmt <= 0 && belowAmt <= 0) return { bias: 'neutral', aboveAmt, belowAmt };
  if (aboveAmt >= belowAmt * DOMINANCE_RATIO && nearestAbovePct <= NEAR_THRESHOLD_PCT) {
    return { bias: 'long', aboveAmt, belowAmt };
  }
  if (belowAmt >= aboveAmt * DOMINANCE_RATIO && nearestBelowPct <= NEAR_THRESHOLD_PCT) {
    return { bias: 'short', aboveAmt, belowAmt };
  }
  return { bias: 'neutral', aboveAmt, belowAmt };
}

// Наклон от вече работещите (безплатни) Binance order book "стени" - алтернатива
// на calcLiquidityBias(), тъй като CoinGlass liquidation heatmap-ът се оказа
// заключен зад по-висок платен план (CoinGlass връща {"code":"401","msg":"Upgrade
// plan"}) и никога не връща реални данни. ВАЖНО: логиката тук е ОБРАТНА на
// calcLiquidityBias - стена е подкрепа/съпротива (repel), не ликвидационен магнит
// (attract): голяма и близка Buy Wall (подкрепа) под цената -> бичи наклон;
// голяма и близка Sell Wall (съпротива) над цената -> мечи наклон.
// buyWall/sellWall: {price, usd} или null/undefined, каквито връща fetchOrderBookWalls().
function calcWallBias(buyWall, sellWall, price) {
  const nearestPct = w => (w && price) ? Math.abs((w.price - price) / price) * 100 : Infinity;
  const buyAmt = buyWall ? (buyWall.usd || 0) : 0;
  const sellAmt = sellWall ? (sellWall.usd || 0) : 0;
  const NEAR_THRESHOLD_PCT = 8;
  const DOMINANCE_RATIO = 1.5;
  if (buyAmt <= 0 && sellAmt <= 0) return { bias: 'neutral', buyAmt, sellAmt };
  if (buyAmt >= sellAmt * DOMINANCE_RATIO && nearestPct(buyWall) <= NEAR_THRESHOLD_PCT) {
    return { bias: 'long', buyAmt, sellAmt };
  }
  if (sellAmt >= buyAmt * DOMINANCE_RATIO && nearestPct(sellWall) <= NEAR_THRESHOLD_PCT) {
    return { bias: 'short', buyAmt, sellAmt };
  }
  return { bias: 'neutral', buyAmt, sellAmt };
}

function calcSetupQuality(coin) {
  const sig = calcSignal(coin);
  let longPts = 0, shortPts = 0;
  if (coin.funding < 0) longPts++;
  if (coin.longPct < 45) longPts++;
  if (coin.oiDelta > 2) longPts++;
  if (sig.signal === 'LONG') longPts++;
  if (coin.goldenCross === true) longPts++;
  if (detectBottom(coin)) longPts++;
  if (coin.liqBias === 'long') longPts++;
  if (coin.funding > 0.08) shortPts++;
  if (coin.longPct > 70) shortPts++;
  if (coin.chg24 > 5 && coin.oiDelta < 0) shortPts++;
  if (sig.signal === 'SHORT') shortPts++;
  if (coin.goldenCross === false) shortPts++;
  if (detectTop(coin)) shortPts++;
  if (coin.liqBias === 'short') shortPts++;
  const pts = Math.max(longPts, shortPts);
  const side = longPts >= shortPts ? 'long' : 'short';
  if (pts >= 4) return {grade:'setup', side, pts, label: side==='long' ? '🟢 ЛОНГ SETUP' : '🔴 ШОРТ SETUP'};
  if (pts >= 2) return {grade:'watch', side, pts, label:'🟡 НАБЛЮДАВАЙ'};
  return {grade:'none', side, pts, label:null};
}

// ЕДИНИЧЕН МОБИЛЕН РЕД (2026-12-05, т.3 от директивата - "UNI: възможен
// отскок срещу 4h тренда · няма потвърден вход") - сравнява ДВЕ вече смятани
// независими оценки на СЪЩАТА карта: calcSetupQuality (блендинг от funding/
// longPct/OI/goldenCross/detectBottom-Top/liqBias - структурна/макро оценка)
// срещу sig.ls/sig.ss от calcSignal (точковата оценка зад цветните точки на
// картата, виж dotClass в renderCard). Точно случая BTC/SOL: SETUP таг сочи
// една посока, докато цветните точки (sig.ls/ss) показват друга - двете НЕ
// се сливат тук, само се прави явно разминаването им. null, ако SETUP/
// НАБЛЮДАВАЙ изобщо не е активен (нищо интересно за докладване).
function buildCardSummaryLine(symbol, sig, setup) {
  if (!setup || setup.grade === 'none') return null;
  const sigDir = sig.ls >= sig.ss ? 'long' : 'short';
  const setupLabel = setup.side === 'long' ? 'LONG' : 'SHORT';
  const sigLabel = sigDir === 'long' ? 'LONG' : 'SHORT';
  if (setup.side !== sigDir) {
    return `${symbol}: SETUP ${setupLabel} (структурна оценка) срещу Моментум ${sigLabel} (точкова оценка) · няма потвърден вход`;
  }
  return `${symbol}: SETUP ${setupLabel} и Моментум съгласни (${sigLabel}) · контекст, не потвърден вход`;
}

function isManipulable(coin) { return coin.vol24 < 30000000 || coin.oi < 3000000; }

function formatNum(n) {
  if (!n && n!==0) return '--';
  if (n>=1e9) return (n/1e9).toFixed(2)+'B'; if (n>=1e6) return (n/1e6).toFixed(1)+'M';
  if (n>=1e3) return (n/1e3).toFixed(1)+'K'; return n.toFixed(2);
}

// Единна функция за форматиране на цена (премахнато дублирането с предишната formatP).
// АДАПТИВНА ТОЧНОСТ ЗА МНОГО МАЛКИ ЦЕНИ (2026-12-06, 1000SATS казус - виж
// огледалния коментар над formatPrice в worker/worker.js) - съществуващото
// поведение за p>=0.0001 остава непроменено, само добавени 2 нови прага
// под него, за да не закръглят различни нива до еднаква показана стойност.
function formatPrice(p) {
  if (!p) return '--';
  if (p>=10000) return p.toLocaleString('en',{maximumFractionDigits:0}); if (p>=1000) return p.toLocaleString('en',{maximumFractionDigits:1});
  if (p>=1) return p.toFixed(4);
  if (p>=0.0001) return p.toFixed(6);
  if (p>=0.000001) return p.toFixed(8);
  return p.toFixed(10);
}

function formatOIDelta(delta) {
  if (!delta) return '<span style="color:var(--text2)">--</span>';
  return `<span style="color:${delta>0?'var(--green)':'var(--red)'}">${delta>0?'▲':'▼'}${Math.abs(delta).toFixed(2)}%</span>`;
}

// Maintenance margin rate, диференциран по тип монета в 3 нива (приближение на реалните Binance margin tiers):
// мейджъри с най-дълбока ликвидност -> нисък rate; полу-мейджъри -> среден rate;
// по-малки/волатилни монети -> по-консервативен (по-висок) rate, за да не показва калкулаторът
// оптимистична (по-далечна) ликвидационна цена за тях.
function getMaintenanceRate(symbol) {
  if (MAJOR_COINS.has(symbol)) return MAINTENANCE_RATE_MAJOR;
  if (SEMI_MAJOR_COINS.has(symbol)) return MAINTENANCE_RATE_SEMI;
  return MAINTENANCE_RATE_MINOR;
}

function calcLiquidationPrice(entryPrice, avgPrice, totalSize, leverage, side, maintenanceRate) {
  return side==='long' ? avgPrice*(1-(1/leverage)+maintenanceRate) : avgPrice*(1+(1/leverage)-maintenanceRate);
}

function calcDCALevels(entryPrice, side, symbol) {
  const maintenanceRate = getMaintenanceRate(symbol);
  const steps = [];
  const entryLiq = calcLiquidationPrice(entryPrice, entryPrice, DCA_ENTRY, DCA_LEVERAGE, side, maintenanceRate);
  steps.push({step:0,label:'ВХОД',addAmount:DCA_ENTRY,totalUSDT:DCA_ENTRY,levelPrice:entryPrice,avgPrice:entryPrice,liqPrice:entryLiq,safeOrder:null,pctFromEntry:0});
  let totalUSDT=DCA_ENTRY, totalQty=DCA_ENTRY/entryPrice;
  let dca2LevelPrice = null;
  [0.24,0.40].forEach((drop,i) => {
    const addAmount=DCA_ENTRY*Math.pow(2,i+1);
    const levelPrice=side==='long'?entryPrice*(1-drop):entryPrice*(1+drop);
    if (i===1) dca2LevelPrice = levelPrice;
    totalUSDT+=addAmount; totalQty+=addAmount/levelPrice;
    const avgPrice=totalUSDT/totalQty;
    const liqPrice=calcLiquidationPrice(entryPrice,avgPrice,totalUSDT,DCA_LEVERAGE,side,maintenanceRate);
    steps.push({step:i+1,label:`DCA ${i+1}`,addAmount,totalUSDT,levelPrice,avgPrice,liqPrice,safeOrder:side==='long'?liqPrice*1.02:liqPrice*0.98,pctFromEntry:drop*100});
  });
  const dca3Amount=DCA_ENTRY*8;
  const dca3Price=side==='long'?dca2LevelPrice*(1-0.35):dca2LevelPrice*(1+0.35);
  totalUSDT+=dca3Amount; totalQty+=dca3Amount/dca3Price;
  const dca3Avg=totalUSDT/totalQty;
  const dca3Liq=calcLiquidationPrice(entryPrice,dca3Avg,totalUSDT,DCA_LEVERAGE,side,maintenanceRate);
  steps.push({step:3,label:'DCA 3 · ПОСЛЕДЕН БУФЕР (-35% от DCA 2)',addAmount:dca3Amount,totalUSDT,levelPrice:dca3Price,avgPrice:dca3Avg,liqPrice:dca3Liq,safeOrder:side==='long'?dca3Liq*1.02:dca3Liq*0.98,pctFromEntry:Math.abs((dca3Price-entryPrice)/entryPrice*100)});
  return steps;
}

// ─── "Mario – Build-Up Detector + EMA Filter" (личен Pine Script индикатор) ───
// Три етапа: (1) Early Build-Up на 1ч - тих натиск в една посока + компресия
// на волатилността спрямо собствената ѝ скорошна средна + обем все още не е
// напълно пресъхнал; (2) 4ч Confirm - два поредни 4ч свещи в посоката +
// EMA50>EMA200 (и растящ EMA50) филтър, в рамките на времеви прозорец от
// early сигнала; (3) Pre-Impulse - потвърденият сигнал + разширяващ се ATR
// (спрямо съвсем скорошната си средна) - най-силният, финален тригер.

// Изглаждане на ATR спрямо собствената му скорошна средна (за lowVolatility/
// atrExpansion проверките) - пресмята ATR на всяка от последните `lookback`
// свещи и ги осреднява.
function calcSmoothedATR(candles, atrLen, lookback) {
  const n = candles.length;
  let sum = 0, count = 0;
  for (let i = 0; i < lookback; i++) {
    const end = n - i;
    if (end < atrLen) break;
    const v = calcATR(candles.slice(0, end), atrLen);
    if (v != null) { sum += v; count++; }
  }
  return count > 0 ? sum / count : null;
}

// Etap 1 (1ч): тих build-up в една посока - мнозинство свещи в тази посока +
// "накъсани" higher lows / lower highs + ATR под собствената си скорошна
// средна (компресия) + обемът все още не е напълно пресъхнал.
function calcBuildUpEarly(candles, opts = {}) {
  const earlyBars = opts.earlyBars ?? 6, atrLen = opts.atrLen ?? 14, volLen = opts.volLen ?? 20;
  const atrLooseMult = opts.atrLooseMult ?? 1.3, volStableMult = opts.volStableMult ?? 0.8;
  const n = candles.length;
  if (n < Math.max(atrLen, volLen) + earlyBars + 3) return { long: false, short: false };
  const last = candles.slice(n - earlyBars);
  let bullCount = 0, bearCount = 0;
  for (const c of last) { if (c.close > c.open) bullCount++; if (c.close < c.open) bearCount++; }
  const higherLows = candles[n-1].low > candles[n-2].low || candles[n-2].low > candles[n-3].low;
  const lowerHighs = candles[n-1].high < candles[n-2].high || candles[n-2].high < candles[n-3].high;
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  const volStable = volMA != null && candles[n-1].volume >= volMA * volStableMult;
  const currentAtr = calcATR(candles, atrLen);
  const smoothedAtr = calcSmoothedATR(candles, atrLen, earlyBars);
  const lowVolatility = currentAtr != null && smoothedAtr != null && currentAtr < smoothedAtr * atrLooseMult;
  const long = bullCount >= earlyBars / 2 && higherLows && lowVolatility && volStable;
  const short = bearCount >= earlyBars / 2 && lowerHighs && lowVolatility && volStable;
  return { long, short };
}

// EMA филтър (по подразбиране 4ч в оригинала): EMA fast > slow И fast расте (bull),
// или обратното (bear). Изисква candles.length >= slowLen (200 по подразбиране),
// за разлика от останалите сигнали в приложението - виж fetchKlines лимита за 4ч.
function calcEmaTrendFilter(candles, opts = {}) {
  const fastLen = opts.fastLen ?? 50, slowLen = opts.slowLen ?? 200;
  const closes = candles.map(c => c.close);
  const fastSeries = calcEMASeries(closes, fastLen);
  const slowSeries = calcEMASeries(closes, slowLen);
  const n = candles.length;
  const fNow = fastSeries[n-1], fPrev = fastSeries[n-2], sNow = slowSeries[n-1];
  if (fNow == null || fPrev == null || sNow == null) return { bull: false, bear: false };
  return { bull: fNow > sNow && fNow > fPrev, bear: fNow < sNow && fNow < fPrev };
}

// Etap 2 (4ч): последните 2 свещи И двете в същата посока - "потвърждение"
// на build-up-а с реално ценово движение подир него.
function calc4hTwoBarTrend(candles) {
  const n = candles.length;
  if (n < 2) return { bull: false, bear: false };
  const last = candles[n-1], prev = candles[n-2];
  return { bull: last.close > last.open && prev.close > prev.open, bear: last.close < last.open && prev.close < prev.open };
}

// Etap 3: ATR над съвсем скорошната си средна (по подразбиране 2 свещи) -
// диапазонът вече се разширява, типично за начало на истински импулс.
function calcATRExpansion(candles, opts = {}) {
  const atrLen = opts.atrLen ?? 14, lookback = opts.lookback ?? 2;
  const currentAtr = calcATR(candles, atrLen);
  const smoothedAtr = calcSmoothedATR(candles, atrLen, lookback);
  if (currentAtr == null || smoothedAtr == null) return false;
  return currentAtr > smoothedAtr;
}

// ─── "MM-OSC Entry Companion" (личен Pine Script индикатор) ─────────────────
// Осцилатор 0-100: комбинира ценов натиск спрямо бързата EMA, едносвещен
// моментум и обемен boost, всичко нормализирано през ATR и притиснато през
// tanh (JS вградената Math.tanh). Прилага се на 5м (същия таймфрейм като MM
// входовете, тъй като е "Entry Companion" към MM системата - не е зададен
// изрично таймфрейм в оригинала, той е "текущия чарт").
function calcMMOscValue(candles, opts = {}) {
  const atrLen = opts.atrLen ?? 14, emaFastLen = opts.emaFastLen ?? 20, emaSlowLen = opts.emaSlowLen ?? 50;
  const n = candles.length;
  if (n < Math.max(atrLen, emaSlowLen) + 2) return null;
  const closes = candles.map(c => c.close);
  const emaFast = calcEMASeries(closes, emaFastLen)[n - 1];
  const atr = calcATR(candles, atrLen);
  if (emaFast == null || atr == null || atr === 0) return null;
  const last = candles[n - 1], prev = candles[n - 2];
  const pressure = (last.close - emaFast) / atr;
  const momentum = (last.close - prev.close) / atr;
  const raw = pressure * 0.85 + momentum * 0.85;
  const osc = 50 + 50 * Math.tanh(raw);
  return Math.max(0, Math.min(100, osc));
}

// "BEST ENTRY": осцилаторът пресича прага НАГОРЕ (long) или НАДОЛУ (short) +
// EMA20/50 режим в същата посока + достатъчен обем/тяло на последната свещ.
// Връща и `osc` стойността (нужна на orchestration слоя за RE-ENTRY pullback
// проверката) - самата RE-ENTRY/cooldown/прозорец логика е stateful и живее
// извън тази чиста функция (виж mmOscState в signal-scanner.html/worker.js).
function calcMMOscEntry(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, volMin = opts.volMin ?? 1.2, bodyMin = opts.bodyMin ?? 0.55;
  const entryUp = opts.entryUp ?? 55, entryDn = opts.entryDn ?? 45;
  const emaFastLen = opts.emaFastLen ?? 20, emaSlowLen = opts.emaSlowLen ?? 50;
  const n = candles.length;
  const oscNow = calcMMOscValue(candles, opts);
  const oscPrev = n > 1 ? calcMMOscValue(candles.slice(0, n - 1), opts) : null;
  if (oscNow == null || oscPrev == null) return { long: false, short: false, osc: oscNow };
  const closes = candles.map(c => c.close);
  const emaF = calcEMASeries(closes, emaFastLen)[n - 1];
  const emaS = calcEMASeries(closes, emaSlowLen)[n - 1];
  if (emaF == null || emaS == null) return { long: false, short: false, osc: oscNow };
  const regimeUp = emaF > emaS, regimeDown = emaF < emaS;
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  const last = candles[n - 1];
  const volX = volMA != null && volMA > 0 ? last.volume / volMA : 0;
  const rng = Math.max(last.high - last.low, 1e-9);
  const bodyPct = Math.abs(last.close - last.open) / rng;
  const baseOK = volX >= volMin && bodyPct >= bodyMin;
  const crossover = oscPrev <= entryUp && oscNow > entryUp;
  const crossunder = oscPrev >= entryDn && oscNow < entryDn;
  return {
    long: baseOK && regimeUp && crossover,
    short: baseOK && regimeDown && crossunder,
    osc: oscNow,
  };
}

// RE-ENTRY pullback зона: осцилаторът се е върнал в неутрална зона (48-55 за
// long, огледално 45-52 за short) след предходен вход - "чист" ретест преди
// евентуален повторен сигнал в СЪЩАТА посока в рамките на прозореца.
function calcMMOscPullbackZone(osc, direction, opts = {}) {
  const rePullLo = opts.rePullLo ?? 48, rePullHi = opts.rePullHi ?? 55;
  if (osc == null) return false;
  if (direction === 1) return osc >= rePullLo && osc <= rePullHi;
  if (direction === -1) return osc <= (100 - rePullLo) && osc >= (100 - rePullHi);
  return false;
}

// ─── "Mario IMPULSE + CONFIRMED + GAP FILTER + BTC.D FILTER" (личен Pine Script
// индикатор) ─────────────────────────────────────────────────────────────────
// Пренесени са само IMPULSE и CONFIRMED - CME Gap филтърът (CME:BTC1! фючърсен
// gap) и BTC.D филтърът (CRYPTOCAP:BTC.D EMA) изискват данни, които Binance API
// не дава (CME фючърси / почасова история на доминацията), затова са пропуснати.

// IMPULSE+ATR: пробив на предходния бар (close > prev.high / < prev.low) +
// голямо тяло на свещта + обемен спайк, ПЛЮС нов ATR% "здравословен диапазон"
// филтър (нито твърде тихо, нито екстремна волатилност) - разлика спрямо
// съществуващия calcEntryImpulse, който няма ATR% гейт.
function calcImpulseAtrSignal(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, impulseVolMult = opts.impulseVolMult ?? 2.5;
  const impulseBodyPct = opts.impulseBodyPct ?? 0.6;
  const atrLen = opts.atrLen ?? 14, atrMinPct = opts.atrMinPct ?? 0.15, atrMaxPct = opts.atrMaxPct ?? 3.0;
  const n = candles.length;
  if (n < Math.max(volLen, atrLen) + 2) return { long: false, short: false };
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  const atr = calcATR(candles, atrLen);
  if (volMA == null || atr == null) return { long: false, short: false };
  const last = candles[n - 1], prev = candles[n - 2];
  const atrPct = atr / last.close * 100;
  const volatilityOK = atrPct >= atrMinPct && atrPct <= atrMaxPct;
  const rng = Math.max(last.high - last.low, 1e-9);
  const impulseCandle = Math.abs(last.close - last.open) / rng >= impulseBodyPct;
  const impulseVol = last.volume >= volMA * impulseVolMult;
  const gate = impulseCandle && impulseVol && volatilityOK;
  return { long: gate && last.close > prev.high, short: gate && last.close < prev.low };
}

// CONFIRMED: на HTF (по подразбиране 15м) цената пресича обратно EMA20, докато
// EMA20>EMA50 (bullish pullback continuation) / огледално за short, ПЛЮС по
// избор HTF Regime Sync - 1ч EMA20/EMA50 да сочат същата посока. И двата
// таймфрейма вече се тегли за WARMING Gate/Build-Up Detector, без нов fetch.
function calcConfirmedSignal(candles15, candles1h, opts = {}) {
  const emaFastLen = opts.emaFastLen ?? 20, emaMidLen = opts.emaMidLen ?? 50;
  const useHTFRegime = opts.useHTFRegime ?? true;
  const n15 = candles15.length;
  if (n15 < emaMidLen + 2) return { long: false, short: false };
  const closes15 = candles15.map(c => c.close);
  const ema20Series = calcEMASeries(closes15, emaFastLen);
  const ema50Series = calcEMASeries(closes15, emaMidLen);
  const ema20 = ema20Series[n15 - 1], ema20Prev = ema20Series[n15 - 2], ema50 = ema50Series[n15 - 1];
  const close = closes15[n15 - 1], closePrev = closes15[n15 - 2];
  if (ema20 == null || ema20Prev == null || ema50 == null) return { long: false, short: false };
  const crossover = closePrev <= ema20Prev && close > ema20;
  const crossunder = closePrev >= ema20Prev && close < ema20;
  const pullbackLong = crossover && ema20 > ema50;
  const pullbackShort = crossunder && ema20 < ema50;
  let htfBull = true, htfBear = true;
  if (useHTFRegime) {
    const n1h = candles1h.length;
    if (n1h < emaMidLen + 1) return { long: false, short: false };
    const closes1h = candles1h.map(c => c.close);
    const regEma20 = calcEMASeries(closes1h, emaFastLen)[n1h - 1];
    const regEma50 = calcEMASeries(closes1h, emaMidLen)[n1h - 1];
    if (regEma20 == null || regEma50 == null) return { long: false, short: false };
    htfBull = regEma20 > regEma50;
    htfBear = regEma20 < regEma50;
  }
  return { long: pullbackLong && htfBull, short: pullbackShort && htfBear };
}

// ═══ "SPARK" - ранно откриване ПРЕДИ импулса ═══════════════════════════════
// ВАЖНО: НЕ е същото като съществуващия "🚀 PRE-IMPULSE" таг по-горе (Etap 3
// от Build-Up Detector-а) - онзи е ПОСЛЕДНАТА стъпка от вече потвърден 4ч
// build-up (build-up confirm + ATR expansion), тук говорим за много по-ранен
// момент - ПРЕДИ дори Early Build-Up да се задейства, докато капиталът/
// позиционирането тепърва започват да се променят (OI/обем ускоряват,
// докато цената още не е направила голямо движение). Именуваме го SPARK, за
// да не се бърка с вече съществуващото значение на PRE-IMPULSE.
// Изцяло допълнителен слой - не променя нито един съществуващ детектор/score.

// Мулти-грануларна OI % промяна (5m/15m/1h) от ЕДНА OI история с period=5m -
// вместо 3 отделни заявки, изчисляваме и трите delta от един series (5m = 1
// период назад, 15m = 3 периода назад, 1h = 12 периода назад). oiHist е масив
// {time, oi} във възходящ хронологичен ред (най-новото последно).
function calcOiMultiDelta(oiHist) {
  const n = oiHist ? oiHist.length : 0;
  const deltaAt = (lookback) => {
    if (n < lookback + 1) return null;
    const now = oiHist[n - 1].oi, prev = oiHist[n - 1 - lookback].oi;
    if (!prev) return null;
    return ((now - prev) / prev) * 100;
  };
  return { delta5m: deltaAt(1), delta15m: deltaAt(3), delta1h: deltaAt(12) };
}

// Volume acceleration - обемът на последната 1ч свещ спрямо средния обем на
// последните `avgLen` 4ч свещи. За разлика от VOL SPIKE (който гледа скок
// СЛЕД събитието), тук търсим ускоряване, докато цената още е сравнително
// спокойна - виж calcSparkScore/priceCompressed по-долу.
function calcVolAcceleration(candles1h, candles4h, opts = {}) {
  const avgLen = opts.avgLen ?? 20;
  if (!candles1h.length || candles4h.length < avgLen) return { ratio: null, tier: 'none' };
  const vol1h = candles1h[candles1h.length - 1].volume;
  const vol4hAvg = calcSMA(candles4h.map(c => c.volume), avgLen);
  if (vol4hAvg == null || vol4hAvg <= 0) return { ratio: null, tier: 'none' };
  const ratio = vol1h / vol4hAvg;
  let tier = 'none';
  if (ratio >= 2.0) tier = 'expansion';
  else if (ratio >= 1.5) tier = 'strong';
  else if (ratio >= 1.2) tier = 'buildup';
  return { ratio, tier };
}

// Обща % промяна на цената за последните `barsBack` свещи от дадения масив -
// reuse-ва се и за price compression проверката (1ч), и за Price Extension
// филтъра (1ч и 4ч, виж calcPriceExtension по-долу).
function calcPriceChangePct(candles, barsBack = 1) {
  const n = candles.length;
  if (n < barsBack + 1) return null;
  const now = candles[n - 1].close, prev = candles[n - 1 - barsBack].close;
  if (!prev) return null;
  return ((now - prev) / prev) * 100;
}

// Ранно структурно обръщане - EMA20 reclaim (LONG) / загуба на EMA20 (SHORT)
// + начало на higher-low (LONG) / lower-high (SHORT) структура, огледално на
// higherLows/lowerHighs проверката в calcBuildUpEarly по-горе, само че само
// върху EMA20 (не изисква пълния Build-Up прозорец) - за да хване реакцията
// много по-рано от calcShiftSignal (EMA20 пресича EMA50).
function calcStructureShift(candles, opts = {}) {
  const emaLen = opts.emaLen ?? 20;
  const n = candles.length;
  if (n < emaLen + 4) return { long: false, short: false };
  const closes = candles.map(c => c.close);
  const emaSeries = calcEMASeries(closes, emaLen);
  const emaNow = emaSeries[n - 1], emaPrev = emaSeries[n - 2];
  if (emaNow == null || emaPrev == null) return { long: false, short: false };
  const last = candles[n - 1];
  const reclaim = last.close > emaNow && emaNow > emaPrev;
  const lose = last.close < emaNow && emaNow < emaPrev;
  const higherLowsStructure = candles[n-1].low > candles[n-2].low || candles[n-2].low > candles[n-3].low;
  const lowerHighsStructure = candles[n-1].high < candles[n-2].high || candles[n-2].high < candles[n-3].high;
  return { long: reclaim && higherLowsStructure, short: lose && lowerHighsStructure };
}

// Секция 6 от предложението - funding участва само като ДОПЪЛНИТЕЛЕН фактор,
// НЕ като самостоятелен тригер: силно отрицателен funding + цена нагоре + OI
// нагоре + обем нагоре = вероятен SHORT SQUEEZE (бичи); огледално за LONG
// SQUEEZE (положителен funding + цена надолу + OI нагоре + обем нагоре).
const SPARK_FUNDING_EXTREME = 0.05;
function calcSqueezeCondition({ funding, priceUp, oiUp, volUp }) {
  if (funding == null) return { bullish: false, bearish: false };
  const bullish = funding <= -SPARK_FUNDING_EXTREME && priceUp && oiUp && volUp;
  const bearish = funding >= SPARK_FUNDING_EXTREME && !priceUp && oiUp && volUp;
  return { bullish, bearish };
}

// Секция 9 от предложението - защита от "chase": ако монетата вече е +20% за
// 1ч или +35% за 4ч (в която и да е посока), вече не е "ранна" - SPARK не
// бива да я маркира като такава, независимо от останалите фактори.
const SPARK_EXTENSION_1H_PCT = 20;
const SPARK_EXTENSION_4H_PCT = 35;
function calcPriceExtension(chg1h, chg4h) {
  const extendedUp = (chg1h != null && chg1h >= SPARK_EXTENSION_1H_PCT) || (chg4h != null && chg4h >= SPARK_EXTENSION_4H_PCT);
  const extendedDown = (chg1h != null && chg1h <= -SPARK_EXTENSION_1H_PCT) || (chg4h != null && chg4h <= -SPARK_EXTENSION_4H_PCT);
  return { extended: extendedUp || extendedDown, extendedUp, extendedDown };
}

// Адаптивни прагове по категория монета (Точка 2 от предложението) - reuse-ва
// вече съществуващите MAJOR_COINS/SEMI_MAJOR_COINS сетове, досега ползвани
// само за DCA margin tier (виж getMaintenanceRate по-горе). +3% OI Δ15m при
// BTC не е същото като +3% при нискокап altcoin - по-малките монети имат
// по-шумно/по-волатилно OI, затова прагът им нарочно е по-висок.
const SPARK_OI_THRESHOLD = { major: 3, semi: 5, minor: 8 };
const SPARK_VOL_RATIO_THRESHOLD = { major: 1.3, semi: 1.5, minor: 1.8 };
function getSparkCoinTier(symbol) {
  if (MAJOR_COINS.has(symbol)) return 'major';
  if (SEMI_MAJOR_COINS.has(symbol)) return 'semi';
  return 'minor';
}

// SPARK SCORE (0-7 на всяка посока) - комбинира 7-те независими фактора от
// предложението, нито един от които не е сам по себе си задължителен -
// изчислява се НАНОВО всеки път от текущите данни, огледално на подхода в
// PHASE CYCLE ENGINE (worker.js). volAccel/priceCompressed нарочно се броят
// и в двете посоки - те са посочно-неутрални предусловия (просто казват "нещо
// се ускорява/цената още не е избягала"), самата посока идва от OI знака,
// structureShift, squeeze и wallBias/htfAligned.
function calcSparkScore({ symbol, oiDelta15m, volAccel, chg1h, structureShift, squeeze, wallBias, htfAligned }) {
  const tier = getSparkCoinTier(symbol);
  const oiThreshold = SPARK_OI_THRESHOLD[tier];
  const volThreshold = SPARK_VOL_RATIO_THRESHOLD[tier];

  const oiAccelUp = oiDelta15m != null && oiDelta15m >= oiThreshold;
  const oiAccelDown = oiDelta15m != null && oiDelta15m <= -oiThreshold;
  const volAccelOK = volAccel != null && volAccel.ratio != null && volAccel.ratio >= volThreshold;
  const priceCompressed = chg1h != null && Math.abs(chg1h) <= 4;

  let longScore = 0, shortScore = 0;
  if (oiAccelUp) longScore++;
  if (oiAccelDown) shortScore++;
  if (volAccelOK) { longScore++; shortScore++; }
  if (priceCompressed) { longScore++; shortScore++; }
  if (structureShift?.long) longScore++;
  if (structureShift?.short) shortScore++;
  if (squeeze?.bullish) longScore++;
  if (squeeze?.bearish) shortScore++;
  if (wallBias === 'long') longScore++;
  if (wallBias === 'short') shortScore++;
  if (htfAligned === 'long') longScore++;
  if (htfAligned === 'short') shortScore++;

  // Задължителен "твърд" фактор - реално наблюдавани SPARK известия (виж git
  // history) достигаха 4/7+ САМО от "меки", direction-neutral фактори
  // (priceCompressed + структура/wall/HTF), докато OI и обем изобщо не бяха
  // ускорили - чист шум по време на тих пазар. Сега score-ът се брои
  // нормално (за диагностика/показване), но getSparkTier по-долу отказва да
  // класифицира каквото и да е като SPARK, ако нито OI, нито обемното
  // ускорение реално са се задействали в тази посока.
  const hasHardFactorLong = oiAccelUp || volAccelOK;
  const hasHardFactorShort = oiAccelDown || volAccelOK;

  return { longScore, shortScore, hasHardFactorLong, hasHardFactorShort };
}

// Точки 3 и 8 от предложението - ранните нива се показват от 3/7 нагоре
// (не чакаме 6/7 или 7/7, иначе пак виждаме монетата след движението).
const SPARK_LABELS = {
  none: null,
  earlyWatch: '👀 EARLY WATCH',
  spark: '🟡 SPARK',
  strongSpark: '🟠 STRONG SPARK',
  highProbability: '🔥 HIGH PROBABILITY',
  extreme: '🚨 EXTREME SETUP',
};
function getSparkTier(score, hasHardFactor) {
  if (!hasHardFactor) return 'none';
  if (score >= 7) return 'extreme';
  if (score >= 6) return 'highProbability';
  if (score >= 5) return 'strongSpark';
  if (score >= 4) return 'spark';
  if (score >= 3) return 'earlyWatch';
  return 'none';
}

// SPARK CHANGE CLASSIFICATION (2026-12-05, т.1 от директивата - "NEW/
// STRENGTHENING/WEAKENING/UNCHANGED/смяна на посоката, часът да е на самата
// промяна") - чисто ПОКАЗВАНЕ на вече пазения сървърен запис (worker.js
// state.spark {key, prevKey, at}, виж /spark-state endpoint-а), НЕ дублира
// SPARK score/tier логиката тук - key/prevKey идват директно от сървъра,
// тази функция само ги интерпретира за UI. key/prevKey формат: "посока:tier"
// (напр. "long:spark") или "none"/null (без активен кандидат/без запис).
const SPARK_TIER_ORDER = ['none', 'earlyWatch', 'spark', 'strongSpark', 'highProbability', 'extreme'];
const SPARK_CHANGE_LABELS = {
  new: '🆕 НОВ', strengthening: '📈 УСИЛВА СЕ', weakening: '📉 ОТСЛАБВА',
  unchanged: '⏺ БЕЗ ПРОМЯНА',
  // "смяна на посоката" - изрично НЕ "обръщане"/"reversal" (виж discussion-а
  // "последното не означава потвърдено обръщане на цената").
  flipped: '🔄 СМЯНА НА ПОСОКАТА',
  // "Няма предишни данни" (2026-12-05, Вариант А+Б) - РАЗГРАНИЧЕНО от 'new':
  // 'new' сега изисква ДОКАЗАН преход none->активен (prevKey реално показва
  // 'none', виж sparkHistoryChanged в worker.js); тук просто няма изобщо
  // предишен запис (първи път виждаме тази монета) - не гадаем кое от двете е.
  no_history: 'ℹ️ Няма предишни данни',
};
function parseSparkKey(key) {
  if (!key || key === 'none') return { direction: null, tier: 'none' };
  const [direction, tier] = key.split(':');
  return { direction, tier };
}
function classifySparkChange(key, prevKey) {
  const cur = parseSparkKey(key);
  if (cur.tier === 'none') return 'none';
  if (prevKey == null) return 'no_history';
  const prev = parseSparkKey(prevKey);
  if (prev.tier === 'none') return 'new';
  if (prev.direction !== cur.direction) return 'flipped';
  const prevIdx = SPARK_TIER_ORDER.indexOf(prev.tier);
  const curIdx = SPARK_TIER_ORDER.indexOf(cur.tier);
  if (curIdx > prevIdx) return 'strengthening';
  if (curIdx < prevIdx) return 'weakening';
  return 'unchanged';
}

// ВАРИАНТ А - ВЪЗРАСТ НА ПРОМЯНАТА (2026-12-05) - прагът важи САМО за
// приоритет в подредбата/броячите, НИКОГА за самия етикет/час - "възраст на
// промяната ≠ текущо аналитично състояние" (изрична директива). Остарялите
// промени не се преименуват на UNCHANGED - просто спират да изместват
// по-актуалните нагоре.
const SPARK_CHANGE_FRESHNESS_MS = 25 * 60 * 1000;
function isSparkChangeFresh(sparkStateAt, now = Date.now()) {
  return sparkStateAt != null && (now - sparkStateAt) <= SPARK_CHANGE_FRESHNESS_MS;
}

// "Последна отчетена промяна: усилване, 14:12" - за остарели промени (извън
// прага), вместо подвеждащото сегашно време "📈 УСИЛВА СЕ · 47мин преди",
// което звучи като случващо се точно сега. Часът е местно време на браузъра
// (мобилен изглед), не UTC - собственикът гледа от телефона си.
const SPARK_CHANGE_VERB = {
  new: 'нов кандидат', strengthening: 'усилване', weakening: 'отслабване', flipped: 'смяна на посоката',
};
function formatClockTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
// formatRelative - по избор injected функция (напр. mrAgo от signal-scanner.html)
// за "· 2мин преди" опашката при ПРЕСНИ промени - signal-logic.js остава
// чист/тестваем, без да import-ва HTML-специфични helper-и.
function buildSparkChangeBadgeText(sparkChange, sparkStateAt, now = Date.now(), formatRelative = null) {
  if (sparkChange === 'no_history') return SPARK_CHANGE_LABELS.no_history;
  if (sparkChange == null || sparkChange === 'none' || sparkChange === 'unknown') return null;
  const label = SPARK_CHANGE_LABELS[sparkChange];
  if (!label) return null;
  if (isSparkChangeFresh(sparkStateAt, now)) {
    const rel = typeof formatRelative === 'function' ? formatRelative(sparkStateAt) : null;
    return rel ? `${label} · ${rel}` : label;
  }
  const verb = SPARK_CHANGE_VERB[sparkChange] || sparkChange;
  return `Последна отчетена промяна: ${verb}, ${formatClockTime(sparkStateAt)}`;
}

// ═══ IDEA 07 - "RELATIVE FLOW" (BTC-independent flow) ═══════════════════════
// Разграничава "монетата се събужда сама" от "монетата просто следва BTC".
// Изцяло построен ВЪРХУ вече изчисления SPARK hard-factor gate (виж
// calcSparkScore/getSparkTier по-горе) - нула нови мрежови заявки/данни:
// BTC-ят вече минава през същия SPARK скан като всяка друга монета от
// watchlist-а, само реюзваме неговия резултат за сравнение. SHADOW MODE -
// изцяло информативно, не гейтва/блокира нищо съществуващо.
const RELATIVE_FLOW_LABELS = {
  none: null,
  coinSpecific: '🎯 COIN-SPECIFIC',
  marketDriven: '🌊 MARKET-DRIVEN',
  mixed: '↔️ MIXED',
};
function calcRelativeFlow({ coinHasHardFactor, coinDirection, btcHasHardFactor, btcDirection, coinOiDelta15m, btcOiDelta15m, coinVolRatio, btcVolRatio }) {
  if (!coinHasHardFactor) {
    return { classification: 'none', oiDivergence: null, volDivergence: null };
  }
  const oiDivergence = (coinOiDelta15m ?? 0) - (btcOiDelta15m ?? 0);
  const volDivergence = (coinVolRatio ?? 0) - (btcVolRatio ?? 0);
  let classification;
  if (!btcHasHardFactor) classification = 'coinSpecific';
  else if (btcDirection === coinDirection) classification = 'marketDriven';
  else classification = 'mixed';
  return { classification, oiDivergence, volDivergence };
}

// ═══ TAKER BUY/SELL ОБЕМ - "CVD/Delta proxy" (инфраструктура за IDEA 01/05/06) ═
// Binance klines дават само комбиниран обем (buy+sell слети) - без разбивка
// не може да се различи "агресивно купуване" от "агресивна продажба", а точно
// това търсят IDEA 01 (Absorption/Trap), IDEA 05 (Flow Warming) и IDEA 06
// (Reload/Second Entry). futures/data/takerlongshortRatio е най-близкият
// безплатен Binance proxy до истинско CVD/Delta - връща агресивен taker
// buyVol/sellVol за периода (не suровен trader account ratio, какъвто е
// globalLongShortAccountRatio по-горе). Изцяло нов, отделен слой - засега само
// смята и връща данните (виж fetchTakerLongShortWorker в worker.js), не гейтва/
// сменя нищо съществуващо.
function calcTakerBuyPressure(entry) {
  if (!entry) return null;
  const total = entry.buyVol + entry.sellVol;
  if (!total) return null;
  return (entry.buyVol / total) * 100;
}
// Мулти-грануларна delta на taker buy pressure (5m/15m/1h), огледално на
// calcOiMultiDelta по-горе - от ЕДНА история с period=5m смятаме и трите delta
// (5m = 1 период назад, 15m = 3 периода назад, 1h = 12 периода назад).
// Ускоряващ се buyPressure БЕЗ пропорционално движение на цената е точно
// "абсорбция"/"flow warming" сигналът, който IDEA 01/05 търсят.
function calcTakerFlowDelta(takerHist) {
  const n = takerHist ? takerHist.length : 0;
  const now = n ? calcTakerBuyPressure(takerHist[n - 1]) : null;
  const deltaAt = (lookback) => {
    if (n < lookback + 1 || now == null) return null;
    const prev = calcTakerBuyPressure(takerHist[n - 1 - lookback]);
    if (prev == null) return null;
    return now - prev;
  };
  return { buyPressureNow: now, delta5m: deltaAt(1), delta15m: deltaAt(3), delta1h: deltaAt(12) };
}

// ═══ IDEA 05 - "FLOW WARMING" (Position Flow / Impulse Fuel Engine) ═══════════
// Ранно предупреждение ПРЕДИ SPARK/официалния IMPULSE да са се задействали.
// SPARK (виж calcSparkScore по-горе) вече гледа OI ускорение И обемно
// ускорение поотделно (ИЛИ едно от двете е достатъчно за hard factor), но
// никога taker CVD. Тук изискваме ДВОЕН, едновременен твърд фактор - OI
// ускорение И taker buy/sell CVD ускорение (calcTakerFlowDelta по-горе) в
// СЪЩАТА посока - по-строго от SPARK нарочно, за да хване по-рано точно
// комбинацията "капиталът/агресивният поток вече се събужда заедно", преди
// да е събрала достатъчно "меки" точки, за да мине SPARK прага.
const FLOW_WARMING_TAKER_DELTA_THRESHOLD = 3; // пунктове (% buy pressure delta за 15м)
function calcFlowWarmingScore({ symbol, oiDelta15m, takerDelta15m, volAccel, chg1h }) {
  const tier = getSparkCoinTier(symbol);
  const oiThreshold = SPARK_OI_THRESHOLD[tier];
  const volThreshold = SPARK_VOL_RATIO_THRESHOLD[tier];
  const oiAccelUp = oiDelta15m != null && oiDelta15m >= oiThreshold;
  const oiAccelDown = oiDelta15m != null && oiDelta15m <= -oiThreshold;
  const takerAccelUp = takerDelta15m != null && takerDelta15m >= FLOW_WARMING_TAKER_DELTA_THRESHOLD;
  const takerAccelDown = takerDelta15m != null && takerDelta15m <= -FLOW_WARMING_TAKER_DELTA_THRESHOLD;
  const volAccelOK = volAccel != null && volAccel.ratio != null && volAccel.ratio >= volThreshold;
  const priceCompressed = chg1h != null && Math.abs(chg1h) <= 4;

  let longScore = 0, shortScore = 0;
  if (oiAccelUp && takerAccelUp) longScore += 2;
  if (oiAccelDown && takerAccelDown) shortScore += 2;
  if (volAccelOK) { longScore++; shortScore++; }
  if (priceCompressed) { longScore++; shortScore++; }

  // Твърд фактор тук е ДВОЙНО условие (за разлика от SPARK-овия hasHardFactor,
  // който е "ИЛИ") - изисква OI И CVD едновременно да ускоряват в СЪЩАТА
  // посока, не поотделно. Именно тази комбинация е новото спрямо SPARK.
  const hasHardFactorLong = oiAccelUp && takerAccelUp;
  const hasHardFactorShort = oiAccelDown && takerAccelDown;
  return { longScore, shortScore, hasHardFactorLong, hasHardFactorShort };
}
const FLOW_WARMING_LABELS = {
  none: null,
  warming: '🌡️ FLOW WARMING',
  leader: '🔥 EARLY FLOW LEADER',
};
// Максимален score е 4 (2т от двойния твърд фактор + 1т обем + 1т компресия).
function getFlowWarmingTier(score, hasHardFactor) {
  if (!hasHardFactor) return 'none';
  if (score >= 4) return 'leader';
  if (score >= 3) return 'warming';
  return 'none';
}

// ═══ IDEA 01 - "ABSORPTION / TRAP GATE" (PRE-IMPULSE) ═══════════════════════
// Търси "капан" за трейдъри на грешната страна - цена помита близка
// swing high/low (ликвидиране на стопове/лимитни поръчки на грешната страна),
// но веднага се "reclaim"-ва (SFP - Swing Failure Pattern), докато агресивният
// (taker CVD) поток в посоката на помитането е бил ПОГЪЛНАТ, не е продължил.
// ВАЖНО (изрично изискване на предложението): това е САМО ранно
// предупреждение/watch - НЕ автоматичен entry сигнал, виж TRAP_LABELS и
// известието по-долу.
// Liquidity sweep - последната ЗАТВОРЕНА свещ помита lowest low/highest high
// на предходните `lookback` свещи (БЕЗ самата себе си), но затваря обратно
// В рамките на стария диапазон, в посока противоположна на помитането
// (bullish reclaim след sweep надолу, bearish reclaim след sweep нагоре).
function calcLiquiditySweep(candles, opts = {}) {
  const lookback = opts.lookback ?? 20;
  const n = candles.length;
  if (n < lookback + 2) return { bullish: false, bearish: false, lowestLow: null, highestHigh: null };
  const last = candles[n - 1];
  const window = candles.slice(n - 1 - lookback, n - 1);
  const lowestLow = Math.min(...window.map(c => c.low));
  const highestHigh = Math.max(...window.map(c => c.high));
  const bullish = last.low < lowestLow && last.close > lowestLow && last.close > last.open;
  const bearish = last.high > highestHigh && last.close < highestHigh && last.close < last.open;
  return { bullish, bearish, lowestLow, highestHigh };
}

// Колко пункта разлика в taker buy pressure (calcTakerFlowDelta по-горе) се
// смята за реално "поглъщане" на противоположния агресивен поток по време на
// sweep-а - по-нисък от FLOW_WARMING_TAKER_DELTA_THRESHOLD нарочно (тук
// търсим бърза, локална промяна около самия sweep, не по-широко 15м ускорение).
const TRAP_TAKER_DELTA_THRESHOLD = 2;
// TRAP SCORE - изисква sweep+reclaim (calcLiquiditySweep) КАТО ЗАДЪЛЖИТЕЛНА
// основа, потвърдена от CVD ("буйърите/селърите вече доминират в obратната
// посока на sweep-а точно СЕГА") - именно комбинацията sweep + CVD поглъщане
// е твърдият фактор (hasHardFactor), не поотделно. OI (не се затваря по време
// на движението - реално натрупване, не чист liquidation wick) и обемно
// ускорение (calcVolAcceleration) са допълнителни, незадължителни потвърждения.
function calcTrapScore({ symbol, sweepBullish, sweepBearish, takerBuyPressure, takerDelta5m, oiDeltaPct, volAccel }) {
  const tier = getSparkCoinTier(symbol);
  const volThreshold = SPARK_VOL_RATIO_THRESHOLD[tier];
  const bullishAbsorbed = sweepBullish && ((takerBuyPressure != null && takerBuyPressure >= 50) || (takerDelta5m != null && takerDelta5m >= TRAP_TAKER_DELTA_THRESHOLD));
  const bearishAbsorbed = sweepBearish && ((takerBuyPressure != null && takerBuyPressure <= 50) || (takerDelta5m != null && takerDelta5m <= -TRAP_TAKER_DELTA_THRESHOLD));
  const oiHeld = oiDeltaPct != null && oiDeltaPct >= 0;
  const volAccelOK = volAccel != null && volAccel.ratio != null && volAccel.ratio >= volThreshold;

  let longScore = 0, shortScore = 0;
  if (bullishAbsorbed) longScore += 2;
  if (bearishAbsorbed) shortScore += 2;
  if (oiHeld) { longScore++; shortScore++; }
  if (volAccelOK) { longScore++; shortScore++; }

  return { longScore, shortScore, hasHardFactorLong: bullishAbsorbed, hasHardFactorShort: bearishAbsorbed };
}
const TRAP_LABELS = {
  none: null,
  watch: '🪤 TRAP WATCH',
  confirmed: '🪤 TRAP CONFIRMED',
};
// Максимален score е 4 (2т sweep+CVD поглъщане + 1т OI + 1т обем), огледално
// на getFlowWarmingTier по-горе.
function getTrapTier(score, hasHardFactor) {
  if (!hasHardFactor) return 'none';
  if (score >= 4) return 'confirmed';
  if (score >= 3) return 'watch';
  return 'none';
}

// ===================== VOLUME PROFILE ENGINE (обща основа за идеи 02/03/04) =====================
// Истински tick-ниво Volume Profile не е възможен през безплатните Binance REST
// ендпойнти (няма нито volume-profile, нито историческо orderbook API - само
// klines с общ обем на цялата свещ). Затова тук строим ПРИБЛИЖЕНИЕ: обемът на
// всяка свещ се разпределя пропорционално по ценовите нива, които тя покрива
// (high-low диапазонът ѝ), и се натрупва в bucketCount равни ценови кошчета през
// целия подаден прозорец от свещи (напр. последните 30 дневни затворени свещи -
// избора кои свещи и колко назад е на извикващия код, не на тази функция).
function buildVolumeProfile(candles, opts = {}) {
  const bucketCount = opts.bucketCount || 50;
  if (!Array.isArray(candles) || candles.length === 0) return null;
  let rangeLow = Infinity, rangeHigh = -Infinity;
  for (const c of candles) {
    if (c.low < rangeLow) rangeLow = c.low;
    if (c.high > rangeHigh) rangeHigh = c.high;
  }
  if (!(rangeHigh > rangeLow)) return null;
  const bucketSize = (rangeHigh - rangeLow) / bucketCount;
  const buckets = [];
  for (let i = 0; i < bucketCount; i++) {
    buckets.push({ priceLow: rangeLow + i * bucketSize, priceHigh: rangeLow + (i + 1) * bucketSize, volume: 0 });
  }
  for (const c of candles) {
    const vol = c.volume || 0;
    if (!(vol > 0)) continue;
    const cRange = c.high - c.low;
    if (!(cRange > 0)) {
      // Свещ без диапазон (high===low) - целият ѝ обем отива в единственото
      // кошче, което съдържа тази цена.
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((c.high - rangeLow) / bucketSize)));
      buckets[idx].volume += vol;
      continue;
    }
    for (const b of buckets) {
      const overlapLow = Math.max(c.low, b.priceLow);
      const overlapHigh = Math.min(c.high, b.priceHigh);
      if (overlapHigh > overlapLow) {
        b.volume += vol * ((overlapHigh - overlapLow) / cRange);
      }
    }
  }
  const totalVolume = buckets.reduce((s, b) => s + b.volume, 0);
  return { buckets, rangeLow, rangeHigh, bucketSize, totalVolume };
}

// POC (Point of Control) - ценовото ниво (среда на кошчето) с най-голям натрупан обем.
function calcPOC(profile) {
  if (!profile || !profile.buckets || profile.buckets.length === 0) return null;
  let best = profile.buckets[0];
  for (const b of profile.buckets) if (b.volume > best.volume) best = b;
  return { price: (best.priceLow + best.priceHigh) / 2, priceLow: best.priceLow, priceHigh: best.priceHigh, volume: best.volume };
}

// Value Area (VAH/VAL) - стандартният "разширяване от POC навън" алгоритъм:
// тръгва се от кошчето на POC и се добавя по-обемното от двете съседни кошчета
// (ляво/дясно), докато покритият обем стигне targetPct (по подразбиране 70% -
// класическата стойност за volume/market profile) от общия обем на профила.
function calcValueArea(profile, opts = {}) {
  const targetPct = opts.targetPct || 0.70;
  if (!profile || !profile.buckets || profile.buckets.length === 0) return null;
  const buckets = profile.buckets;
  const totalVolume = profile.totalVolume || buckets.reduce((s, b) => s + b.volume, 0);
  if (!(totalVolume > 0)) return null;
  let pocIdx = 0;
  for (let i = 1; i < buckets.length; i++) if (buckets[i].volume > buckets[pocIdx].volume) pocIdx = i;
  let loIdx = pocIdx, hiIdx = pocIdx;
  let covered = buckets[pocIdx].volume;
  const target = totalVolume * targetPct;
  while (covered < target && (loIdx > 0 || hiIdx < buckets.length - 1)) {
    const volLo = loIdx > 0 ? buckets[loIdx - 1].volume : -1;
    const volHi = hiIdx < buckets.length - 1 ? buckets[hiIdx + 1].volume : -1;
    if (volHi >= volLo) { hiIdx++; covered += buckets[hiIdx].volume; }
    else { loIdx--; covered += buckets[loIdx].volume; }
  }
  return { val: buckets[loIdx].priceLow, vah: buckets[hiIdx].priceHigh, coveredPct: covered / totalVolume };
}

// HVN (High Volume Node) / LVN (Low Volume Node) - локални върхове/долини в
// профила спрямо средния обем на кошче. HVN = зони на приемане на цената
// ("магнити" - идея 02 ще ги ползва за target/destination score), LVN = зони на
// отхвърляне (пазарът обикновено минава бързо през тях, "празноти" в профила).
function getHVNLVN(profile) {
  if (!profile || !profile.buckets || profile.buckets.length < 3) return { hvn: [], lvn: [] };
  const buckets = profile.buckets;
  const avgVolume = profile.totalVolume / buckets.length;
  const hvn = [], lvn = [];
  for (let i = 1; i < buckets.length - 1; i++) {
    const prev = buckets[i - 1].volume, cur = buckets[i].volume, next = buckets[i + 1].volume;
    const mid = (buckets[i].priceLow + buckets[i].priceHigh) / 2;
    if (cur > prev && cur > next && cur > avgVolume) hvn.push({ price: mid, volume: cur });
    else if (cur < prev && cur < next && cur < avgVolume) lvn.push({ price: mid, volume: cur });
  }
  return { hvn, lvn };
}

// ═══ IDEA 02 - "TARGET / DESTINATION SCORE" ═══════════════════════════════════
// POC-ът от Volume Profile Engine (виж по-горе) е ОСНОВНАТА цел - "магнит", към
// който пазарът обичайно се връща (mean-reversion) след достатъчно отдалечаване
// от него. HVN зоните са ДОПЪЛНИТЕЛНИ магнити по пътя - чисто информативни,
// НЕ участват в score-а. Score-ът е нарочно САМО разстояние+сила на нивото (БЕЗ
// OI/CVD hard factor изискване, за разлика от TRAP/FLOW WARMING) - потвърден с
// потребителя.
const TARGET_MIN_DISTANCE_PCT = 3; // под това % разстояние от POC няма смисъл от "цел" - вече е твърде близо

function calcTargetDistancePct(price, targetPrice) {
  if (price == null || targetPrice == null || !(price > 0)) return null;
  return ((targetPrice - price) / price) * 100;
}

// Score 0-5: до 3т за разстояние (колкото по-отдалечена е цената от POC, толкова
// по-силен обратен "пул"), до 2т за силата на самия POC (какъв дял държи от
// целия обем на профила - по-голям дял = по-ясно изразен, по-надежден магнит).
function calcTargetScore({ price, poc, profileTotalVolume }) {
  if (price == null || !poc || poc.price == null) {
    return { score: 0, direction: null, distancePct: null, levelStrengthPct: null, targetPrice: null };
  }
  const distancePct = calcTargetDistancePct(price, poc.price);
  const absDistance = Math.abs(distancePct);
  const direction = distancePct > 0 ? 'long' : 'short'; // POC над цената -> очакван "пул" нагоре (LONG); под цената -> надолу (SHORT)
  const levelStrengthPct = (profileTotalVolume != null && profileTotalVolume > 0) ? (poc.volume / profileTotalVolume) * 100 : null;

  let distancePts = 0;
  if (absDistance >= 10) distancePts = 3;
  else if (absDistance >= 6) distancePts = 2;
  else if (absDistance >= TARGET_MIN_DISTANCE_PCT) distancePts = 1;

  let strengthPts = 0;
  if (levelStrengthPct != null) {
    if (levelStrengthPct >= 8) strengthPts = 2;
    else if (levelStrengthPct >= 4) strengthPts = 1;
  }

  return { score: distancePts + strengthPts, direction, distancePct, levelStrengthPct, targetPrice: poc.price };
}

// 📊 (не 🎯) + "ИСТОРИЧЕСКИ" - нарочно преименувано (виж discussion-а "EVAA"):
// това е mean-reversion към СТАРИЯ POC, чисто контекстуална информация, не
// активна търговска цел - 🎯 вече е запазено изключително за TREND_TARGET_LABELS
// по-долу, за да няма визуално дублиране между двете.
const TARGET_LABELS = {
  none: null,
  watch: '📊 ИСТОРИЧЕСКИ POC',
  strong: '📊 ИСТОРИЧЕСКИ POC (силен)',
};
// TREND TARGET (виж calcTrendBalance/getTrendDirection по-горе) - активният,
// trend-aligned ориентир (НЕ mean-reversion) - показва се само когато Golden/
// Death Cross И моментум реално съвпадат (виж wiring-а в signal-scanner.html).
const TREND_TARGET_LABELS = {
  none: null,
  watch: '🎯 TREND TARGET',
  strong: '🎯 TREND TARGET',
};
// Изисква ЯВНО минимално разстояние (TARGET_MIN_DISTANCE_PCT) - под него цената
// е твърде близо до POC, за да има смисъл от "цел" (вече почти е стигнала).
function getTargetTier(score, distancePct) {
  if (distancePct == null || Math.abs(distancePct) < TARGET_MIN_DISTANCE_PCT) return 'none';
  if (score >= 4) return 'strong';
  if (score >= 2) return 'watch';
  return 'none';
}

// Намира най-близките HVN "магнити" ПО ПЪТЯ към POC (строго между текущата цена
// и целта, в правилната посока) - чисто информативни, НЕ влизат в score-а.
function findNearestMagnets(price, direction, targetPrice, hvnList = [], limit = 2) {
  if (price == null || !direction || targetPrice == null || !Array.isArray(hvnList)) return [];
  const relevant = hvnList.filter(n => direction === 'long'
    ? (n.price > price && n.price <= targetPrice)
    : (n.price < price && n.price >= targetPrice));
  relevant.sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price));
  return relevant.slice(0, limit);
}

// ═══ TREND TARGET / ТРЕНД БАЛАНС (виж discussion-а "EVAA - POC сочи SHORT,
// но трендът/моментумът сочат LONG") ═══════════════════════════════════════
// Проблем: calcTargetScore по-горе винаги връща mean-reversion посока ЧИСТО
// от позицията на историческия POC спрямо цената - коректно изчислено, но
// след рязка смяна на режима (напр. силен pump) POC-ът носи инерция от
// СТАРия, вече ирелевантен обхват и подвежда, ако трендът реално продължава.
// Решение (съвместно решен дизайн с потребителя): НЕ заменяме/скриваме POC-а
// (остава видим като "исторически" контекст - виж targetBanner в
// signal-scanner.html), а ДОБАВЯМЕ отделен TREND TARGET - най-близкия HVN
// магнит В ПОСОКАТА на тренда, само когато Golden/Death Cross И МОМЕНТУМ
// (L/S от calcSignal) реално съвпадат. При разминаване - null (никаква
// изкуствена цел), запазва се предпазливото "НЕ Е entry сигнал" поведение.

// null при неизвестен cross (goldenCross == null) - никога не гадаем посока
// от липсваща информация. Използва СУРОВОТО ls/ss съотношение (не
// calcSignal() категорията LONG/SHORT/NEUTRAL/SQUEEZE), за да отразява
// реалната сила, не само прага - виж calcTrendBalance по-долу. Равен
// моментум (вкл. L:0/S:0) -> null, НЕ "long" по подразбиране - при реално
// равенство няма потвърдена посока, дори Cross-ът сам по себе си да сочи
// нещо (PR #169 review - "L:2/S:2 не би трябвало да активира TREND TARGET").
function getTrendDirection(goldenCross, ls, ss) {
  if (goldenCross == null) return null;
  const lsVal = ls || 0, ssVal = ss || 0;
  if (lsVal === ssVal) return null;
  const crossDir = goldenCross ? 'long' : 'short';
  const momentumDir = lsVal > ssVal ? 'long' : 'short';
  return crossDir === momentumDir ? crossDir : null;
}

// Най-близкият HVN СТРОГО в дадената посока (без горна граница като
// findNearestMagnets - тук търсим произволен "следващ" магнит, не магнити
// по пътя към вече известна цел).
function findNearestHvnInDirection(price, direction, hvnList = []) {
  if (price == null || !direction || !Array.isArray(hvnList)) return null;
  const relevant = hvnList.filter(n => direction === 'long' ? n.price > price : n.price < price);
  if (!relevant.length) return null;
  relevant.sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price));
  return relevant[0];
}

// Тегловен LONG/SHORT дял от HVN "магнитите" спрямо текущата цена - за
// ТРЕНД БАЛАНС-а по-долу (точка Б от discussion-а: не само БРОЙ магнити,
// а тегло = сила на нивото (% от общия обем) * близост (по-близки магнити
// тежат повече за краткосрочно движение - обратно на mean-reversion
// логиката на calcTargetScore, където по-далечен POC = по-силен "пул").
// Връща 50/50 при липса на данни - неутрално, не фаворизира посока.
// РАЗШИРЕНО за Etап 2 (сървърна телеметрия, виж discussion-а "EVAA") -
// освен дяловете, връща и СУРОВАТА структура (брой/най-близък магнит/сила
// от всяка страна), за да различаваме ПОСЛЕ "няма магнит над цената"
// (липса на данни) от "силен магнит под цената" (реално доказателство за
// SHORT натиск) - двете водят до нисък longSharePct, но имат РАЗЛИЧЕН смисъл.
function calcMagnetBalance(price, hvnList, profileTotalVolume) {
  const empty = {
    longSharePct: 50, shortSharePct: 50, aboveCount: 0, belowCount: 0,
    nearestAbove: null, nearestBelow: null,
  };
  if (price == null || !(price > 0) || !Array.isArray(hvnList) || !hvnList.length || !(profileTotalVolume > 0)) {
    return empty;
  }
  let longWeight = 0, shortWeight = 0, aboveCount = 0, belowCount = 0;
  let nearestAbove = null, nearestBelow = null;
  for (const node of hvnList) {
    if (node.price == null || node.volume == null) continue;
    const distancePct = Math.abs((node.price - price) / price) * 100;
    const strengthPct = (node.volume / profileTotalVolume) * 100;
    const tierMultiplier = distancePct <= 5 ? 1 : distancePct <= 15 ? 0.6 : 0.3;
    const weight = strengthPct * tierMultiplier;
    if (node.price > price) {
      longWeight += weight; aboveCount++;
      if (!nearestAbove || distancePct < nearestAbove.distancePct) nearestAbove = { distancePct, strengthPct };
    } else if (node.price < price) {
      shortWeight += weight; belowCount++;
      if (!nearestBelow || distancePct < nearestBelow.distancePct) nearestBelow = { distancePct, strengthPct };
    }
  }
  const total = longWeight + shortWeight;
  const longSharePct = total > 0 ? (longWeight / total) * 100 : 50;
  return { longSharePct, shortSharePct: 100 - longSharePct, aboveCount, belowCount, nearestAbove, nearestBelow };
}

// ТРЕНД БАЛАНС - прозрачна ТЕГЛОВНА оценка (НЕ статистически валидирана
// вероятност - виж discussion-а), средно от 3 НЕЗАВИСИМИ по механизъм
// компонента (дългосрочна структура / краткосрочен ценови натиск / обемна
// структура), за да не се "дублират" изкуствено: Golden/Death Cross (бинарно
// 0/100), моментум (СУРОВО ls/ss съотношение - отразява сила, не само
// посока), HVN магнитен баланс (виж calcMagnetBalance по-горе). При липса на
// cross/моментум данни съответният компонент пада на 50 (неутрален), не
// изключва цялата формула.
function calcTrendBalance({ goldenCross, ls, ss, price, hvnList, profileTotalVolume }) {
  const crossPct = goldenCross === true ? 100 : goldenCross === false ? 0 : 50;
  const totalLS = (ls || 0) + (ss || 0);
  const momentumPct = totalLS > 0 ? ((ls || 0) / totalLS) * 100 : 50;
  const magnet = calcMagnetBalance(price, hvnList, profileTotalVolume);
  const longSharePct = (crossPct + momentumPct + magnet.longSharePct) / 3;
  return {
    longSharePct, shortSharePct: 100 - longSharePct, crossPct, momentumPct, magnetPct: magnet.longSharePct,
    // Пълната магнитна структура (Etап 2 телеметрия) - виж бележката при
    // calcMagnetBalance: "няма магнит" и "силен магнит в обратна посока" НЕ
    // са едно и също, въпреки че и двете дърпат magnetPct надолу.
    magnetAboveCount: magnet.aboveCount, magnetBelowCount: magnet.belowCount,
    magnetNearestAbove: magnet.nearestAbove, magnetNearestBelow: magnet.nearestBelow,
  };
}

// Решава КОГА клиентът праща наблюдение към Worker-а (Etап 2 телеметрия,
// discussion-а "EVAA" уточнение 1) - НЕ само при смяна на LONG/SHORT
// посоката: първо наблюдение на монетата, съществена промяна на ТРЕНД
// БАЛАНСА (вкл. смяна на страната през средата, дори под прага за delta),
// или промяна в броя HVN магнити от която и да е страна. `last` е
// последният РЕАЛНО записан снимок за символа (null при първо наблюдение) -
// чиста функция, не пипа мрежа/състояние. MIN_INTERVAL_MS пести обем при
// бързи повторни рендъри, без да блокира реални, по-редки промени.
const TREND_OBS_BALANCE_DELTA_PCT = 10;
const TREND_OBS_MIN_INTERVAL_MS = 5 * 60 * 1000;
function shouldRecordTrendObservation(last, current, now = Date.now()) {
  if (!current) return false;
  if (!last) return true;
  if (now - (last.at || 0) < TREND_OBS_MIN_INTERVAL_MS) return false;
  const balanceDelta = Math.abs(current.longSharePct - last.longSharePct);
  if (balanceDelta >= TREND_OBS_BALANCE_DELTA_PCT) return true;
  if ((current.longSharePct >= 50) !== (last.longSharePct >= 50)) return true;
  if (current.magnetAboveCount !== last.magnetAboveCount) return true;
  if (current.magnetBelowCount !== last.magnetBelowCount) return true;
  return false;
}

// ═══ IDEA 03 - "AUCTION QUALITY" ═══════════════════════════════════════════════
// Оценява БАЛАНСА на Value Area от Volume Profile Engine (виж по-горе): широка/
// тясна (ширина спрямо POC цената) и симетрична/скосена (къде седи POC вътре
// във VAL..VAH). Тясна + скосена Value Area = "IMBALANCED/TREND" пазар - едната
// страна доминира, автентично двупосочно наддаване е спряло. За разлика от
// IDEA 02 (чисто структурно), тук ИМА hard factor изискване (OI и/или CVD да
// потвърждават посоката на скоса) - потвърдено с потребителя.
const AUCTION_NARROW_WIDTH_PCT = 6; // Value Area под 6% от POC цената = "тясна"
const AUCTION_SKEW_THRESHOLD = 0.15; // |skewRatio| >= 0.15 (от -0.5..+0.5 обхват) = достатъчно скосена от центъра

// skewRatio: -0.5 (POC точно на VAL) .. 0 (POC точно по средата, симетрично) .. +0.5 (POC точно на VAH).
function calcAuctionQualityScore({ poc, vah, val, oiDeltaPct, takerDelta, volAccel }) {
  if (!poc || poc.price == null || vah == null || val == null || !(vah > val) || !(poc.price > 0)) {
    return { longScore: 0, shortScore: 0, hasHardFactorLong: false, hasHardFactorShort: false, widthPct: null, skewRatio: null };
  }
  const widthPct = ((vah - val) / poc.price) * 100;
  const skewRatio = (poc.price - val) / (vah - val) - 0.5;
  const isNarrow = widthPct < AUCTION_NARROW_WIDTH_PCT;
  const isSkewedLong = skewRatio >= AUCTION_SKEW_THRESHOLD; // POC изместен към VAH - купувачите защитават високите нива
  const isSkewedShort = skewRatio <= -AUCTION_SKEW_THRESHOLD; // POC изместен към VAL - продавачите защитават ниските нива

  const oiConfirmLong = oiDeltaPct != null && oiDeltaPct > 0;
  const oiConfirmShort = oiDeltaPct != null && oiDeltaPct < 0;
  const cvdConfirmLong = takerDelta != null && takerDelta > 0;
  const cvdConfirmShort = takerDelta != null && takerDelta < 0;
  const volOK = volAccel != null && volAccel.tier !== 'none';

  const hasHardFactorLong = isNarrow && isSkewedLong && (oiConfirmLong || cvdConfirmLong);
  const hasHardFactorShort = isNarrow && isSkewedShort && (oiConfirmShort || cvdConfirmShort);

  let longScore = 0, shortScore = 0;
  if (isNarrow) { longScore++; shortScore++; }
  if (isSkewedLong) longScore += 2;
  if (isSkewedShort) shortScore += 2;
  if (volOK) { longScore++; shortScore++; }

  return { longScore, shortScore, hasHardFactorLong, hasHardFactorShort, widthPct, skewRatio };
}

const AUCTION_LABELS = {
  none: null,
  watch: '⚖️ AUCTION WATCH',
  confirmed: '⚖️ AUCTION CONFIRMED',
};
// Максимален score е 4 (1т тясна + 2т скос + 1т обем), огледално на getTrapTier по-горе.
function getAuctionQualityTier(score, hasHardFactor) {
  if (!hasHardFactor) return 'none';
  if (score >= 4) return 'confirmed';
  if (score >= 3) return 'watch';
  return 'none';
}

// ═══ IDEA 04 - "VALUE MIGRATION" ═══════════════════════════════════════════════
// Сравнява POC на ВЧЕРАШНИЯ (затворен) дневен профил с POC на ДНЕШНИЯ (все още
// незавършен) дневен профил, построени от 1ч свещи - миграция на POC нагоре/
// надолу през деня е ранен индикатор, че пазарът приема нова "справедлива цена"
// (value), не просто шум около старата. ИМА hard factor изискване (OI/CVD да
// потвърждават посоката на миграцията) - потвърдено с потребителя, огледално
// на TRAP/AUCTION.
const MIGRATION_MIN_PCT = 1; // под това % разлика между двата POC - шум, не истинска миграция
const MIGRATION_MIN_CANDLES = 3; // минимум свещи за "днес", преди да има смисъл от сравнение

// Разделя подадените 1ч свещи по UTC календарен ден (openTime в ms) - връща Map
// от "YYYY-MM-DD" -> масив свещи, само за съответния ден.
function splitCandlesByUtcDay(candles) {
  const map = new Map();
  if (!Array.isArray(candles)) return map;
  for (const c of candles) {
    if (c.openTime == null) continue;
    const dayKey = new Date(c.openTime).toISOString().slice(0, 10);
    if (!map.has(dayKey)) map.set(dayKey, []);
    map.get(dayKey).push(c);
  }
  return map;
}

// Взима свещите за "днес" (последния наличен UTC ден в данните) и "вчера"
// (предходния) - последните 2 УНИКАЛНИ дни в подадения масив, не системния
// часовник директно (детерминирано, работи еднакво и в тестове).
function getTodayYesterdayCandles(candles) {
  const byDay = splitCandlesByUtcDay(candles);
  const days = Array.from(byDay.keys()).sort();
  if (days.length < 2) return { today: [], yesterday: [] };
  return { today: byDay.get(days[days.length - 1]) || [], yesterday: byDay.get(days[days.length - 2]) || [] };
}

// Score 0-4: hard factor (OI/CVD потвърждение на посоката) гейтва tier-а изцяло
// (виж getValueMigrationTier) - огледално на TRAP/AUCTION.
function calcValueMigrationScore({ todayCandles, yesterdayCandles, oiDeltaPct, takerDelta, volAccel }) {
  if (!Array.isArray(todayCandles) || todayCandles.length < MIGRATION_MIN_CANDLES ||
      !Array.isArray(yesterdayCandles) || yesterdayCandles.length === 0) {
    return { longScore: 0, shortScore: 0, hasHardFactorLong: false, hasHardFactorShort: false, migrationPct: null, todayPoc: null, yesterdayPoc: null };
  }
  const todayPoc = calcPOC(buildVolumeProfile(todayCandles));
  const yesterdayPoc = calcPOC(buildVolumeProfile(yesterdayCandles));
  if (!todayPoc || !yesterdayPoc || !(yesterdayPoc.price > 0)) {
    return { longScore: 0, shortScore: 0, hasHardFactorLong: false, hasHardFactorShort: false, migrationPct: null, todayPoc: null, yesterdayPoc: null };
  }
  const migrationPct = ((todayPoc.price - yesterdayPoc.price) / yesterdayPoc.price) * 100;
  const absMigration = Math.abs(migrationPct);
  const migratingUp = migrationPct >= MIGRATION_MIN_PCT;
  const migratingDown = migrationPct <= -MIGRATION_MIN_PCT;

  const oiConfirmLong = oiDeltaPct != null && oiDeltaPct > 0;
  const oiConfirmShort = oiDeltaPct != null && oiDeltaPct < 0;
  const cvdConfirmLong = takerDelta != null && takerDelta > 0;
  const cvdConfirmShort = takerDelta != null && takerDelta < 0;
  const volOK = volAccel != null && volAccel.tier !== 'none';

  const hasHardFactorLong = migratingUp && (oiConfirmLong || cvdConfirmLong);
  const hasHardFactorShort = migratingDown && (oiConfirmShort || cvdConfirmShort);

  let longScore = 0, shortScore = 0;
  if (migratingUp) longScore += 2;
  if (migratingDown) shortScore += 2;
  if (absMigration >= MIGRATION_MIN_PCT * 3) { if (migratingUp) longScore++; if (migratingDown) shortScore++; }
  if (volOK) { longScore++; shortScore++; }

  return { longScore, shortScore, hasHardFactorLong, hasHardFactorShort, migrationPct, todayPoc: todayPoc.price, yesterdayPoc: yesterdayPoc.price };
}

const MIGRATION_LABELS = {
  none: null,
  watch: '🔀 VALUE MIGRATION WATCH',
  confirmed: '🔀 VALUE MIGRATION CONFIRMED',
};
// Максимален score е 4 (2т посока + 1т силна миграция + 1т обем), огледално на getTrapTier по-горе.
function getValueMigrationTier(score, hasHardFactor) {
  if (!hasHardFactor) return 'none';
  if (score >= 4) return 'confirmed';
  if (score >= 3) return 'watch';
  return 'none';
}

// Табове със собствен тежък скан (loadFilter200/loadCapitulation/loadSpark),
// които пишат директно в main-content и НЕ минават през renderList() - тя не ги
// разпознава и би презаписала резултатите им с "няма монети". Единен източник
// на истината за кои табове спадат тук, ползван и от isSpecialTab() (пази от
// презаписване при auto-refresh), и от loadAll() (кой handler да викне) в
// signal-scanner.html.
function isScanNowTab(filter) {
  return filter === 'filter200' || filter === 'capitulation' || filter === 'spark' || filter === 'mrradar';
}

// ТОП 200+ таб - geckoCoins е подреден по market_cap_desc, значи idx е рангът
// минус 1. Етикетът на таба ("ТОП 200-500 монети") изключва топ 200 по пазарна
// капитализация, затова прагът е FILTER200_MIN_RANK_IDX (200), не 50 - старата
// стойност пропускаше ранг 51-200 в резултатите въпреки етикета.
const FILTER200_MIN_RANK_IDX = 200;
const FILTER200_ATH_DROP_PCT = -80;
function isDeepAthDropCandidate(idx, athChangePct) {
  return idx >= FILTER200_MIN_RANK_IDX && athChangePct != null && athChangePct <= FILTER200_ATH_DROP_PCT;
}

// MR RADAR "ЗРЕЛИ ЕКСПЕРИМЕНТАЛНИ СИГНАЛИ" - потвърден дефект (06.12, живата
// проверка на собственика на 11 показани сигнала показа ВСИЧКИ 11 вече
// изтекли по validUntil, 21.6-67.6ч стари при validityHours 2-4) -
// matureEpisodes = episodes.filter(r => r.experimental) никога не четеше
// experimental.validUntil, затова изтекли сигнали се показваха наравно с
// актуалните, без никакво разграничение. Чиста функция - разделя вече
// филтрираните (r.experimental truthy) епизоди на активни/изтекли по текущия
// момент. null validUntil (не би трябвало да се случва, но защитно) се води
// "активен" - по-безопасно е да го покажем, отколкото тихо да го скрием.
function isMrExperimentalExpired(experimental, now) {
  if (!experimental || experimental.validUntil == null) return false;
  return now > experimental.validUntil;
}
function splitMrMatureEpisodes(matureEpisodes, now) {
  const active = [], expired = [];
  for (const r of matureEpisodes) {
    (isMrExperimentalExpired(r.experimental, now) ? expired : active).push(r);
  }
  return { active, expired };
}

// fetchCoinData() в signal-scanner.html пресъздава allCoins обекта за всяка монета
// при всеки refresh цикъл, преди loadAthAtlAsync() да е имал шанс да презареди
// бавните (rate-limited) CoinGecko ATH/ATL/MCap данни за тази монета. Без това,
// картите мигат към "зареждане..." всеки цикъл, дори за монети с вече известни
// стойности - виж бележката при loadAthAtlAsync(). prevCoin е записът за същия
// symbol от allCoins преди презаписа му (или null/undefined при първо зареждане).
function carryForwardCoinExtras(prevCoin) {
  return {
    pctFromAth: prevCoin?.pctFromAth ?? null,
    pctFromAtl: prevCoin?.pctFromAtl ?? null,
    ath: prevCoin?.ath ?? null,
    atl: prevCoin?.atl ?? null,
    marketCap: prevCoin?.marketCap ?? null,
  };
}

// Огледално на carryForwardCoinExtras, но за goldenCross/vol1h/vol4h - същият
// бъг клас: loadKlinesAsync() ги рефилва последователно (200ms/монета,
// Binance klines), докато fetchCoinData() ги нулираше на всеки цикъл, значи
// "50 DMA"/"VOL 1H"/"VOL 4H AVG" мигаха към "..." всеки refresh.
function carryForwardKlineExtras(prevCoin) {
  return {
    goldenCross: prevCoin?.goldenCross ?? null,
    vol1h: prevCoin?.vol1h ?? null,
    vol4h: prevCoin?.vol4h ?? null,
  };
}

// В браузъра (класически <script>) горните декларации стават глобални и се ползват
// directly от signal-scanner.html. В Node (Vitest) ги правим достъпни през module.exports.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DCA_LEVERAGE, DCA_ENTRY, MAJOR_COINS, SEMI_MAJOR_COINS,
    MAINTENANCE_RATE_MAJOR, MAINTENANCE_RATE_SEMI, MAINTENANCE_RATE_MINOR,
    SYMBOL_MAP, fixSymbol, calcSMA, calcStdDev, calcRSI, detectBottom, detectTop,
    buildProjectedSeries, smaAt, projectMACrossDate, findLastMACross, buildRatioSeries,
    calcSignal, calcSetupQuality, buildCardSummaryLine, calcLiquidityBias, calcWallBias, calcAltRadarScore, calcAltRadarSignal,
    calcRSISeries, calcEMASeries, calcFlushSignal, calcBaseSignal, calcBaseDivergenceStrength, calcSqueezeSignal, calcShiftSignal, calcImpulseSignal,
    calcBlowoffSignal, calcDistributionSignal, calcDistributionDivergenceStrength, calcDumpSqueezeSignal, calcShiftDownSignal,
    calcATR, calcTrueRangeSeries, calcWarmingTier, calc4HBigVolume, calcDumpCascade,
    calcVolumePressure, calcWarmingContext, calcEntryImpulse, calcMMx25Entry,
    calcSmoothedATR, calcBuildUpEarly, calcEmaTrendFilter, calc4hTwoBarTrend, calcATRExpansion,
    calcMMOscValue, calcMMOscEntry, calcMMOscPullbackZone,
    calcImpulseAtrSignal, calcConfirmedSignal,
    isManipulable, formatNum, formatPrice,
    formatOIDelta, getMaintenanceRate, calcLiquidationPrice, calcDCALevels,
    calcOiMultiDelta, calcVolAcceleration, calcPriceChangePct, calcStructureShift,
    calcSqueezeCondition, calcPriceExtension, getSparkCoinTier, calcSparkScore,
    getSparkTier, SPARK_LABELS, SPARK_OI_THRESHOLD, SPARK_VOL_RATIO_THRESHOLD,
    classifySparkChange, parseSparkKey, SPARK_TIER_ORDER, SPARK_CHANGE_LABELS,
    isSparkChangeFresh, buildSparkChangeBadgeText, SPARK_CHANGE_FRESHNESS_MS, SPARK_CHANGE_VERB, formatClockTime,
    SPARK_FUNDING_EXTREME, SPARK_EXTENSION_1H_PCT, SPARK_EXTENSION_4H_PCT,
    calcRelativeFlow, RELATIVE_FLOW_LABELS,
    calcTakerBuyPressure, calcTakerFlowDelta,
    calcFlowWarmingScore, getFlowWarmingTier, FLOW_WARMING_LABELS, FLOW_WARMING_TAKER_DELTA_THRESHOLD,
    calcLiquiditySweep, calcTrapScore, getTrapTier, TRAP_LABELS, TRAP_TAKER_DELTA_THRESHOLD,
    buildVolumeProfile, calcPOC, calcValueArea, getHVNLVN,
    calcTargetDistancePct, calcTargetScore, getTargetTier, findNearestMagnets, TARGET_LABELS, TARGET_MIN_DISTANCE_PCT,
    getTrendDirection, findNearestHvnInDirection, calcMagnetBalance, calcTrendBalance, TREND_TARGET_LABELS,
    shouldRecordTrendObservation, TREND_OBS_BALANCE_DELTA_PCT, TREND_OBS_MIN_INTERVAL_MS,
    calcAuctionQualityScore, getAuctionQualityTier, AUCTION_LABELS, AUCTION_NARROW_WIDTH_PCT, AUCTION_SKEW_THRESHOLD,
    splitCandlesByUtcDay, getTodayYesterdayCandles, calcValueMigrationScore, getValueMigrationTier,
    MIGRATION_LABELS, MIGRATION_MIN_PCT, MIGRATION_MIN_CANDLES,
    carryForwardCoinExtras, isScanNowTab, carryForwardKlineExtras,
    isDeepAthDropCandidate, FILTER200_MIN_RANK_IDX, FILTER200_ATH_DROP_PCT,
    isMrExperimentalExpired, splitMrMatureEpisodes
  };
}
