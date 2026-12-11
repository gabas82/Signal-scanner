// ============================================================================
// Cloudflare Worker: orange-grass-d809
// ============================================================================
// 1) HTTP proxy (fetch handler) - непроменена функционалност спрямо оригинала,
//    само ключовете вече се четат от Worker Secrets (env.*), не са hardcoded в
//    кода. Signal-scanner/football.html го викат за Yahoo/football-data.org/
//    api-sports.io/CoinGlass, за да не са ключовете видими в клиентския JS.
// 2) Cron известия (scheduled handler) - следи личен watchlist за DCA нива и
//    праща WhatsApp съобщение през CallMeBot (безплатно, без Twilio/Meta акаунт)
//    когато цената пресече ниво. Виж README.md в тази папка за setup стъпките
//    (secrets, KV binding, Cron Trigger, CallMeBot активация).
// ============================================================================

// ---- Личен watchlist -------------------------------------------------------
// symbol винаги е нужен (Binance формат, напр. 'BTCUSDT'). ВСЕКИ запис се следи
// за пазарни сигнали (WARMING/HOT/SUPER, MM LONG/SHORT/x25, FLUSH/BASE/SQUEEZE/
// SHIFT/IMPULSE) - за това entryPrice/side НЕ са нужни. Добавяш ги само ако
// искаш и DCA известия за конкретна твоя позиция в тази монета.
const WATCHLIST = [
  { symbol: 'BTCUSDT' },
  { symbol: 'ETHUSDT' },
  { symbol: 'SOLUSDT' },
  { symbol: 'LTCUSDT' },
  { symbol: 'SUIUSDT' },
  { symbol: 'APTUSDT' },
  { symbol: 'INJUSDT' },
  { symbol: 'HYPEUSDT' },
  { symbol: 'RIVERUSDT' },
  { symbol: 'TAOUSDT' },
  { symbol: 'ZECUSDT' },
  { symbol: 'ONDOUSDT' },
  { symbol: 'WLDUSDT' },
  { symbol: 'OPUSDT' },
  { symbol: 'ARKMUSDT' },
  { symbol: 'BNBUSDT' },
  { symbol: 'XRPUSDT' },
  { symbol: 'LINKUSDT' },
  { symbol: 'NEARUSDT' },
  { symbol: 'ETCUSDT' },
  { symbol: 'AAVEUSDT' },
  { symbol: 'RENDERUSDT' },
  { symbol: 'ALGOUSDT' },
  { symbol: 'SEIUSDT' },
  { symbol: 'ARBUSDT' },
  { symbol: 'JUPUSDT' },
  { symbol: 'ENAUSDT' },
  { symbol: 'PENDLEUSDT' },
  { symbol: 'WIFUSDT' },
  { symbol: '1000PEPEUSDT' }, // Binance Futures няма 'PEPEUSDT' - цената на PEPE е твърде малка, борсата търгува контракт за 1000 token-а наведнъж
  { symbol: 'DOGEUSDT' },
  { symbol: 'AVAXUSDT' },
  { symbol: 'FETUSDT' },
  { symbol: 'UBUSDT' },
  { symbol: 'KASUSDT' },
];

// ROTATION TRACKER - копие на BASE_SYMBOLS от signal-scanner.html (НЕ
// WATCHLIST по-горе - различен списък, различна цел). Dashboard-ът показва
// base+gainers+high-volume+trending, не фиксирания WhatsApp watchlist.
// Трябва да се поддържа РЪЧНО синхронизиран с клиентския BASE_SYMBOLS, ако
// той се промени - виж diffRotationMembership по-долу за пълния контекст.
const BASE_ROTATION_SYMBOLS = [
  'BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','XRPUSDT',
  'DOGEUSDT','ADAUSDT','AVAXUSDT','LINKUSDT','DOTUSDT',
  'NEARUSDT','LTCUSDT','UNIUSDT','AAVEUSDT','INJUSDT',
  'SUIUSDT','APTUSDT','ARBUSDT','WLDUSDT','ENAUSDT',
  'FETUSDT','RENDERUSDT','ATOMUSDT','TIAUSDT','ONDOUSDT',
  'HYPEUSDT','TAOUSDT','ETCUSDT','VVVUSDT',
  'RIVERUSDT','TONUSDT','TWTUSDT','AIXBTUSDT','MNTUSDT',
  'SAHARAUSDT','RAVEUSDT',
];

const DCA_ALERT_COOLDOWN_MS = 24 * 3600000; // не повтаря едно и също DCA ниво по-често от 24ч

// Ръчно зададени ценови зони за наблюдение - "RECLAIM/REJECTION" известие,
// когато 15м свещ или затвори НАД зоната (reclaim - бичи сигнал, зоната е
// "превзета" отгоре), или цената я тества (докосва high >= levelLow), но
// свещта пак затваря ПОД нея (rejection - мечи сигнал, зоната отблъсква).
// За разлика от WATCHLIST (следи ВСИЧКИ пазарни сигнали автоматично за всяка
// монета), тук ти сам решаваш кое ниво те интересува В МОМЕНТА - добавяш/
// махаш редове тук при нужда (label е само за четимост в известието).
const PRICE_LEVELS_WATCHLIST = [
  { symbol: 'ALGOUSDT', levelLow: 0.1038, levelHigh: 0.1042, label: 'ключова зона' },
];

// ---- DCA логика - byte-identical копие от signal-logic.js -----------------
// (calcDCALevels и директните му зависимости; Worker-ът е single-file dashboard
// проект, затова не internal import-ва signal-logic.js директно - ако promptнеш
// DCA формулата в signal-logic.js, огледай промяната и тук.)
const DCA_LEVERAGE = 3;
const DCA_ENTRY = 10;
const MAJOR_COINS = new Set(['BTC','ETH','SOL','BNB','XRP','DOGE','LTC']);
const SEMI_MAJOR_COINS = new Set(['ADA','AVAX','LINK','DOT','UNI','ATOM','NEAR','SUI','APT','AAVE','ARB','TON','ETC']);
const MAINTENANCE_RATE_MAJOR = 0.004;
const MAINTENANCE_RATE_SEMI = 0.0065;
const MAINTENANCE_RATE_MINOR = 0.01;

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

// ---- TextMeBot WhatsApp helper ----------------------------------------------
// Заменя CallMeBot (виж git history) - CallMeBot изчерпа безплатния си лимит
// съобщения ("0 messages left") и оттогава сайтът/плащанията им бяха постоянно
// счупени (сървърна MySQL грешка), затова минаваме на TextMeBot. env.CALLMEBOT_PHONE
// пази старото си име нарочно (същият номер, само за да не се дублира secret-а
// с ново име) - вижда се и в TEXTMEBOT_APIKEY, единственият нов secret тук.
// Връща диагностика (ok/status/body) вместо да гълта резултата.
// Логването на неуспешен HTTP отговор (добавено по-рано - виж git history)
// разкри реалната причина зад известия, които просто не пристигаха: TextMeBot
// отговаря с HTTP 403 "There is currently a limit of 1 messages per 5 seconds
// to prevent a ban from whatsapp".
const WHATSAPP_MIN_INTERVAL_MS = 12000; // буфер над обявения лимит от 5 сек (вдигнат от 6000 - Observability показа системни 403 на ВСЕКИ първи опит, на ~12с интервали: lastWhatsAppSendAt се обновява и на неуспешни опити, retry-ят с +6с обикновено успяваше тихо, но следващото съобщение пак стартираше само с 6с буфер и пак падаше - 6с явно не стигаше като margin)
const WHATSAPP_RATE_LIMIT_RETRY_MS = 6000; // допълнително изчакване преди retry при HTTP 403 rate-limit (вместо да губим съобщението тихо)
const WHATSAPP_MAX_RATE_LIMIT_RETRIES = 2; // до 2 допълнителни опита при повторен 403 rate-limit
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Потвърдено от Cloudflare логовете: scheduled() изпълнения увисват до
// "exceededWallTime" (~15 мин), защото нито едно fetch() в целия файл нямаше
// timeout - ако един external API (relay/TextMeBot/CoinGlass) не отговори,
// целият cron run виси безкрайно вместо да продължи към следващия символ.
const FETCH_TIMEOUT_MS = 15000;
async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// РЕАЛЕН БЪГ, потвърден директно от Cloudflare логовете (две HTTP 403 грешки
// със ЕДИН и същ requestId - значи от ЕДНА и съща scheduled() инвокация):
// първият опит за throttle ("прочети lastWhatsAppSendAt -> изчакай -> запиши
// lastWhatsAppSendAt") НЕ е атомарен. scheduled() пуска checkDcaLevels/
// checkMarketSignals/checkMacroSqueeze ПАРАЛЕЛНО (Promise.all) - всеки може
// да вика sendWhatsApp независимо. Две паралелни извиквания можеха да
// прочетат СЪЩИЯ стар timestamp, преди което и да е от тях да го обнови,
// да изчакат еднакво, и да пратят почти едновременно въпреки "throttle-а".
// Поправка: sendWhatsApp СИНХРОННО се "закача" към единна module-scope
// опашка (whatsAppChain) веднага при извикване, ПРЕДИ какъвто и да е await -
// JS е single-threaded, затова четенето+презаписването на whatsAppChain в
// една синхронна стъпка е атомарно дори при "паралелни" (Promise.all)
// извиквания, гарантирайки истинска сериализация на ВСИЧКИ изпращания,
// независимо от кой от трите извикващи потока идват.
let lastWhatsAppSendAt = 0;
let whatsAppChain = Promise.resolve();
function sendWhatsApp(env, text) {
  const p = whatsAppChain.then(() => sendWhatsAppSerialized(env, text));
  // .catch тук пази опашката жива - грешка на едно съобщение не бива да
  // блокира/чупи чакащите след него в опашката.
  whatsAppChain = p.catch(() => {});
  return p;
}

async function sendWhatsAppSerialized(env, text) {
  if (!env.CALLMEBOT_PHONE || !env.TEXTMEBOT_APIKEY) {
    console.error('TextMeBot secrets not set - skipping notification');
    return { ok: false, error: 'CALLMEBOT_PHONE/TEXTMEBOT_APIKEY not set' };
  }
  const waitMs = WHATSAPP_MIN_INTERVAL_MS - (Date.now() - lastWhatsAppSendAt);
  if (waitMs > 0) await sleep(waitMs);
  const url = `https://api.textmebot.com/send.php?recipient=${encodeURIComponent(env.CALLMEBOT_PHONE)}&apikey=${encodeURIComponent(env.TEXTMEBOT_APIKEY)}&text=${encodeURIComponent(text)}`;
  // Ретрай за HTTP 403 "limit of 1 messages per 5 seconds", HTTP 409 (recipient
  // conflict - виж по-долу) и мрежови/timeout изключения - потвърдено от
  // Observability логовете (02:58:06-39 бърст): AbortError (FETCH_TIMEOUT_MS
  // изтекъл client-side) последван от HTTP 409 "Recipient's Phone number
  // conflict" на следващото съобщение - timeout-ът при НАС не значи, че
  // TextMeBot също е прекъснал заявката; тя вероятно продължава да се
  // обработва при тях, и следващият опит към СЪЩИЯ recipient се удря в
  // "вече в процес на обработка" конфликт. Преди просто губехме съобщението
  // тихо (само console.error, без retry за нито един от трите случая).
  for (let attempt = 0; attempt <= WHATSAPP_MAX_RATE_LIMIT_RETRIES; attempt++) {
    lastWhatsAppSendAt = Date.now();
    try {
      const r = await fetchWithTimeout(url);
      const body = await r.text();
      if (r.ok) return { ok: true, status: r.status, body: body.slice(0, 500) };
      // Досега неуспешен HTTP отговор от TextMeBot (напр. изчерпан лимит, невалиден
      // recipient, изтекла връзка) минаваше напълно тихо - връщаше се {ok:false,...},
      // но НИКЪДЕ не се логваше, за разлика от мрежово изключение (catch по-долу).
      console.error(`TextMeBot non-OK response: HTTP ${r.status}: ${body.slice(0, 300)}`);
      const isRateLimit = r.status === 403 && /limit of \d+ messages? per \d+ seconds?/i.test(body);
      const isConflict = r.status === 409;
      if ((isRateLimit || isConflict) && attempt < WHATSAPP_MAX_RATE_LIMIT_RETRIES) {
        await sleep(WHATSAPP_RATE_LIMIT_RETRY_MS);
        continue;
      }
      return { ok: false, status: r.status, body: body.slice(0, 500) };
    } catch (e) {
      console.error('TextMeBot send error:', e);
      if (attempt < WHATSAPP_MAX_RATE_LIMIT_RETRIES) {
        await sleep(WHATSAPP_RATE_LIMIT_RETRY_MS);
        continue;
      }
      return { ok: false, error: e.message };
    }
  }
}

// ---- TELEGRAM - отделен канал за MR → SS ЕКСПЕРИМЕНТАЛНИ известия ----------
// Собственикът поиска (30.11) отделен канал от обичайния WhatsApp поток на
// CORE/DISCOVERY известия - експерименталните MR сигнали се губеха/смесваха
// там и трябваше да се търсят в скрола. Telegram Bot API (прост POST
// sendMessage) - БЕЗ sendWhatsApp-ия сериализационен опашка/throttle
// механизъм (той съществува заради специфичния TextMeBot "1 съобщение/5с"
// лимит; Telegram Bot API позволява много по-висок throughput за единичен
// бот/чат, затова няма нужда от същата сложност тук).
async function sendTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.error('Telegram secrets not set - skipping notification');
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set' };
  }
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  try {
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
    });
    const body = await r.text();
    if (r.ok) return { ok: true, status: r.status, body: body.slice(0, 500) };
    console.error(`Telegram non-OK response: HTTP ${r.status}: ${body.slice(0, 300)}`);
    return { ok: false, status: r.status, body: body.slice(0, 300) };
  } catch (e) {
    console.error(`Telegram send error: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

// Observability потвърди 160 TextMeBot 403 "rate limit" грешки за 1 час, явно
// обемен проблем (не само мрежов jitter) - при волатилен пазар processWatchlistSymbol
// (виж по-долу) може да натрупа 15+ отделни известия от различни символи в
// ЕДИН тик. Вместо всеки сигнал да праща отделно HTTP извикване (дори
// коректно сериализирани на 6с едно от друго), ги групираме в по-малко,
// по-големи съобщения - точно каквото TextMeBot сам предлага в грешката си
// ("group them into one message"). batch е ЛОКАЛЕН масив (подаден от
// извикващия, не module-scope) - виж бележката при checkMarketSignals защо.
const WHATSAPP_BATCH_MAX_CHARS = 3000; // запас под типичния WhatsApp/TextMeBot лимит за дължина на съобщение
const WHATSAPP_BATCH_MAX_SIGNALS = 2; // макс. сигнала в едно комбинирано съобщение, за да остане четимо
const WHATSAPP_BATCH_SEPARATOR = '\n\n━━━━━━━━━━\n\n';
async function flushWhatsAppBatch(env, batch) {
  if (batch.length === 0) return;
  const chunks = [];
  let current = '';
  let currentCount = 0;
  for (const text of batch) {
    const candidate = current ? current + WHATSAPP_BATCH_SEPARATOR + text : text;
    const wouldOverflow = current
      && (candidate.length > WHATSAPP_BATCH_MAX_CHARS || currentCount >= WHATSAPP_BATCH_MAX_SIGNALS);
    if (wouldOverflow) {
      chunks.push(current);
      current = text;
      currentCount = 1;
    } else {
      current = candidate;
      currentCount += 1;
    }
  }
  if (current) chunks.push(current);
  for (const chunk of chunks) {
    await sendWhatsApp(env, chunk);
  }
}

// ============================================================================
// Пазарни сигнали (без нужда от твоя позиция) - byte-identical копия на
// съответните pure функции от signal-logic.js: Capitulation Suite (FLUSH/BASE/
// SQUEEZE/SHIFT/IMPULSE) + WARMING Gate (WARM/HOT/SUPER + 4Ч обем + Dump
// Cascade) + MM WARMING→IMPULSE + MM x25. Виж бележката при DCA секцията по-горе
// за причината за дублиране вместо import.
// ============================================================================
function calcSMA(closes, period) {
  if (closes.length < period) return null;
  return closes.slice(-period).reduce((a,b) => a+b, 0) / period;
}

// Wilder RMA изглаждане (alpha = 1/period), не обикновена SMA на последните
// `period` разлики - TradingView ta.rsi() ползва точно тази смяна и носи
// напред цялата история с експоненциално затихващо тегло, докато старата
// версия гледаше само последния прозорец без памет отвъд него (реален пример:
// Worker RSI 28.8 vs TradingView RSI 30.3 на един и същ момент). За масив с
// точно period+1 стойности резултатът е идентичен на старата SMA версия
// (само seed стъпката, без допълнително изглаждане). Byte-identical копие на
// същата промяна в signal-logic.js.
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

// PRIORITY 4 от финалния анализ - линейна O(n) версия вместо предишната
// O(n^2): старата имплементация викаше calcRSI(closes.slice(0, i + 1), period)
// за ВСЯКА позиция, което означава пълно преизчисляване на Wilder RMA
// изглаждането от началото на масива на всеки индекс (нарастващо quadratic
// с по-голямата история от PRIORITY 3/т.8 - 200-500 свещи вместо 20-60).
// Тук seed стъпката (avgGain/avgLoss от closes[1..period]) се прави ВЕДНЪЖ,
// после Wilder RMA се пренася напред инкрементално - същата рекурсия като
// calcRSI по-горе, само изчислена веднъж, не преповторена за всеки индекс.
// Резултатът е byte-identical на старата версия (проверено с === сравнение
// на всеки индекс за няколко дължини/периода в отделен sanity скрипт) -
// самата Wilder формула не е променена, само начинът на изчисление.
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
// на старата SMA версия (само seed, без допълнително изглаждане). Byte-identical
// копие на същата промяна в signal-logic.js.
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

// `emaDistancePct` в резултата (т.4 от директивата, 2026-11-26) - разстоянието
// между цената и EMA в момента на сигнала, вече смятано (`ema`) тук -
// допълнителен "магнитуд на разширение" показател, нулева нова математика в
// gate/long/short логиката по-долу.
function calcMMx25Entry(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, atrLen = opts.atrLen ?? 14, emaLen = opts.emaLen ?? 20;
  const proxyVolX = opts.proxyVolX ?? 2.5, proxyATRX = opts.proxyATRX ?? 1.8;
  const n = candles.length;
  const minLen = Math.max(volLen, atrLen, emaLen) + 1;
  if (n < minLen) return { long: false, short: false, ema: null, emaDistancePct: null };
  const emaSeries = calcEMASeries(candles.map(c => c.close), emaLen);
  const ema = emaSeries[n - 1];
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  const atr = calcATR(candles, atrLen);
  const last = candles[n - 1];
  if (ema == null || volMA == null || atr == null) return { long: false, short: false, ema: null, emaDistancePct: null };
  const proxyOK = last.volume <= volMA * proxyVolX && (last.high - last.low) <= atr * proxyATRX;
  const emaDistancePct = ema > 0 ? Math.abs(last.close - ema) / ema * 100 : null;
  return { long: last.close > ema && proxyOK, short: last.close < ema && proxyOK, ema, proxyOK, emaDistancePct };
}

// ─── "Mario – Build-Up Detector + EMA Filter" ────────────────────────────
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

function calc4hTwoBarTrend(candles) {
  const n = candles.length;
  if (n < 2) return { bull: false, bear: false };
  const last = candles[n-1], prev = candles[n-2];
  return { bull: last.close > last.open && prev.close > prev.open, bear: last.close < last.open && prev.close < prev.open };
}

function calcATRExpansion(candles, opts = {}) {
  const atrLen = opts.atrLen ?? 14, lookback = opts.lookback ?? 2;
  const currentAtr = calcATR(candles, atrLen);
  const smoothedAtr = calcSmoothedATR(candles, atrLen, lookback);
  if (currentAtr == null || smoothedAtr == null) return false;
  return currentAtr > smoothedAtr;
}

// ─── "Mario – MM-OSC Entry Companion" ────────────────────────────────────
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

function calcMMOscPullbackZone(osc, direction, opts = {}) {
  const rePullLo = opts.rePullLo ?? 48, rePullHi = opts.rePullHi ?? 55;
  if (osc == null) return false;
  if (direction === 1) return osc >= rePullLo && osc <= rePullHi;
  if (direction === -1) return osc <= (100 - rePullLo) && osc >= (100 - rePullHi);
  return false;
}

// ─── "Mario IMPULSE + CONFIRMED + GAP FILTER + BTC.D FILTER" (само IMPULSE и
// CONFIRMED - Gap/BTC.D филтрите изискват данни, които Binance API не дава) ──
// `atrPct` в резултата (т.4 от директивата, 2026-11-26 - TAG OUTCOME TRACKER
// магнитуд-телеметрия) - вече изчислена стойност в ТАЗИ функция, връщана
// ДОПЪЛНИТЕЛНО към long/short, БЕЗ нова математика/заявка. Нулева промяна в
// gate/volatilityOK/long/short логиката по-долу.
function calcImpulseAtrSignal(candles, opts = {}) {
  const volLen = opts.volLen ?? 20, impulseVolMult = opts.impulseVolMult ?? 2.5;
  const impulseBodyPct = opts.impulseBodyPct ?? 0.6;
  const atrLen = opts.atrLen ?? 14, atrMinPct = opts.atrMinPct ?? 0.15, atrMaxPct = opts.atrMaxPct ?? 3.0;
  const n = candles.length;
  if (n < Math.max(volLen, atrLen) + 2) return { long: false, short: false, atrPct: null };
  const volMA = calcSMA(candles.map(c => c.volume), volLen);
  const atr = calcATR(candles, atrLen);
  if (volMA == null || atr == null) return { long: false, short: false, atrPct: null };
  const last = candles[n - 1], prev = candles[n - 2];
  const atrPct = atr / last.close * 100;
  const volatilityOK = atrPct >= atrMinPct && atrPct <= atrMaxPct;
  const rng = Math.max(last.high - last.low, 1e-9);
  const impulseCandle = Math.abs(last.close - last.open) / rng >= impulseBodyPct;
  const impulseVol = last.volume >= volMA * impulseVolMult;
  const gate = impulseCandle && impulseVol && volatilityOK;
  return { long: gate && last.close > prev.high, short: gate && last.close < prev.low, atrPct };
}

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

function klinesToCandles(klines) {
  return (klines||[]).map(k => ({ openTime: k[0], open: parseFloat(k[1]), high: parseFloat(k[2]), low: parseFloat(k[3]), close: parseFloat(k[4]), volume: parseFloat(k[5]) }));
}

// ---- Cooldown/ARM state - в браузъра живее в module-scope обекти (survive
// while the tab is open); тук ВСЯКО cron извикване е нов isolate, затова
// състоянието се пази в KV между извикванията (по символ, JSON blob).
const WARMING_COOLDOWN_MIN = { warm: 60, hot: 60, super: 120, superDown: 120 };
const WARMING_BOOST_HOURS = 4;
const WARMING_BOOST_PCT = 0.10;
const WARMING_DUMP_EASE = 0.85;
const MM_ARM_MINUTES = 90;
const MM_COOLDOWN_MIN = 30;
const MM_X25_COOLDOWN_MIN = 30;
// Минимална % промяна на цената спрямо предходния MM/MM x25 fire, за да се
// позволи ОБРЪЩАНЕ на посоката преди пълния cooldown да е изтекъл. Без това
// s.dir !== direction пропускаше flip веднага, независимо от цената - реален
// случай: MM x25 LONG на SOL @76.11, после MM x25 SHORT @76.06 15 мин по-късно
// (практически същата цена) - двоен "100% увереност" сигнал в двете посоки
// насред застоял диапазон (whipsaw), не истинско обръщане на тренда.
const MM_FLIP_MIN_MOVE_PCT = 0.5;
// Същата защита, но за WARMING/HOT/SUPER: `warmingTierAllowed` имаше същия
// корен бъг като старото mmCanFire - `s.dir !== direction` пропускаше
// cooldown-а при ВСЯКО обръщане на посоката, независимо от движението на
// цената (напр. WARMING ▲ последвано от WARMING ▼ 5-10 мин по-късно на
// практически същата цена - двоен подвеждащ сигнал в двете посоки).
const WARMING_FLIP_MIN_MOVE_PCT = 0.5;

function warmingTierAllowed(state, tier, direction, price) {
  const s = state.warmingCooldown?.[tier];
  if (!s) return true;
  const cooledDown = (Date.now() - s.at) >= WARMING_COOLDOWN_MIN[tier] * 60000;
  if (cooledDown) return true;
  if (s.dir === direction) return false;
  if (s.price == null || price == null) return true;
  const movePct = Math.abs((price - s.price) / s.price) * 100;
  return movePct >= WARMING_FLIP_MIN_MOVE_PCT;
}
function markWarmingFired(state, tier, direction, price) {
  if (!state.warmingCooldown) state.warmingCooldown = {};
  state.warmingCooldown[tier] = { at: Date.now(), dir: direction, price };
}
function mmCanFire(state, key, direction, coolMin, price) {
  const s = state.mmCooldown?.[key];
  if (!s) return true;
  const cooledDown = (Date.now() - s.at) >= coolMin * 60000;
  if (cooledDown) return true;
  if (s.dir === direction) return false;
  if (s.price == null || price == null) return true;
  const movePct = Math.abs((price - s.price) / s.price) * 100;
  return movePct >= MM_FLIP_MIN_MOVE_PCT;
}
function markMMFired(state, key, direction, price) {
  if (!state.mmCooldown) state.mmCooldown = {};
  state.mmCooldown[key] = { at: Date.now(), dir: direction, price };
}

// CONFIRMED/структурните детектори (SHIFT/SHIFT▼/IMPULSE/IMPULSE+ATR/CONFIRMED/
// BUILD-UP CONFIRMED/PRE-IMPULSE) пазят openTime на затворената свещ, която ги
// е задействала - "1 сигнал на затворена свещ": ако condition-ът остане верен
// през целия прозорец и след него на СЪЩАТА свещ, вече не препраща втори път;
// нова свещ (нов openTime) веднага отключва нов сигнал. tagCanFire/markTagFired
// се ползват САМО за тези - LIVE детекторите вместо това ползват
// isNewLiveEvent/markLiveSeen по-долу (виж бележката там).
const SIGNAL_REPEAT_COOLDOWN_MIN = 20;
function tagCanFire(state, label, candleOpenTime) {
  const s = state.tagCooldown?.[label];
  if (!s) return true;
  const sAt = typeof s === 'number' ? s : s.at;
  const sCandleOpenTime = typeof s === 'number' ? undefined : s.candleOpenTime;
  if (candleOpenTime != null && sCandleOpenTime != null) {
    return sCandleOpenTime !== candleOpenTime;
  }
  return (Date.now() - sAt) >= SIGNAL_REPEAT_COOLDOWN_MIN * 60000;
}
function markTagFired(state, label, candleOpenTime) {
  if (!state.tagCooldown) state.tagCooldown = {};
  state.tagCooldown[label] = candleOpenTime != null ? { at: Date.now(), candleOpenTime } : Date.now();
}

// LIVE детектори (FLUSH/BASE/DISTRIBUTION/SQUEEZE/DUMP SQUEEZE/EARLY BUILD-UP/
// WARMING/HOT/SUPER/SUPER DOWN/MM/MM x25/MM-OSC - всички, които НЕ подават
// candleOpenTime) преди ползваха същия плосък 20-мин cooldown като по-горе -
// проблем: ако condition-ът остане непрекъснато вярно повече от 20 мин (напр.
// SUPER LONG активен 13:00->13:20 без прекъсване), 20-мин таймера просто
// изтичаше и сигналът се връщаше обратно в newFired, макар нищо ново реално
// да не се е случило - комбинирано с Active Signal Memory това можеше да
// прати ВТОРО WhatsApp известие за същото продължаващо състояние (виж
// PRIORITY 1 от финалния анализ). Сега вместо "мина ли Х минути", следим
// НЕПРЕКЪСНАТОСТ на присъствието: state.liveSignalState[label].lastSeenAt се
// опреснява на ВСЕКИ тик, докато condition-ът е верен (за да не изтече
// паметта на активното доказателство - виж updateActiveSignals по-долу, което
// вече получава ВСИЧКИ текущо-верни LIVE сигнали, не само новите). Само ако
// мине повече от LIVE_PRESENCE_GAP_MS (толерира 1 пропуснат/забавен 5-мин cron
// тик) БЕЗ да е бил виждан, следващото му появяване се брои за NEW EVENT.
const LIVE_PRESENCE_GAP_MS = 12 * 60000;
function isNewLiveEvent(state, label, now) {
  const s = state.liveSignalState?.[label];
  if (!s) return true;
  return (now - s.lastSeenAt) > LIVE_PRESENCE_GAP_MS;
}
function markLiveSeen(state, label, now) {
  if (!state.liveSignalState) state.liveSignalState = {};
  state.liveSignalState[label] = { lastSeenAt: now };
}

// ═══ ROTATION TRACKER - следи ДИНАМИЧНАТА listа от монети на dashboard-а
// (base watchlist + top gainers + top OI + trending, обем >1M филтър, виж
// loadAll() в signal-scanner.html) - различно от фиксирания 35-символен
// WATCHLIST по-горе, който следим за WhatsApp известия. Чисто observational,
// не пипа ENTRY/VETO/CAPITULATION логиката никъде.
//
// Подредбата (rank) в dashboard-а зависи от сложна комбинация от сигнали
// (calcSignal/calcSetupQuality/oiFlip - само в клиентския JS). Вместо да
// дублираме цялата тази логика в Worker-а, подреждаме по vol24 низходящо -
// разумно приближение, не пиксел-перфектно копие на визуалния ред.
//
// Състояние: ЕДИН малък обект { [symbol]: {enteredAt, entryPrice, entryRank,
// peakRank, maxPrice, minPrice, sourceTags, lastSeenAt} }, презаписван на
// всеки cron тик (огледално на state.liveSignalState) - НЕ пишем отделен KV
// запис на тик за всяка монета (42 монети * 288 тика/ден би било ненужно
// много записи за нещо, което не се налага да е толкова гранулярно).
// Финализиран запис (telemetry:-стил, подобен на останалите persist patterns
// в този файл) се пише само когато монета РЕАЛНО излезе от листата - виж
// LIVE_PRESENCE_GAP_MS (толеранс за 1 пропуснат/забавен тик, за да не броим
// секундно мигане като "излязла->влязла" събитие).
const ROTATION_OUTCOME_HORIZONS_MIN = [60, 240, 1440]; // 1ч / 4ч / 24ч след излизане

function rankRotationCandidates(coins) {
  return [...coins].sort((a, b) => (b.vol24 || 0) - (a.vol24 || 0));
}

// Изгражда "чакащите" 1ч/4ч/24ч хоризонта за един нов финализиран rotation
// запис - огледално на buildPendingOutcomeHorizons по-долу, но по-кратък
// списък (тук няма MFE/MAE excursion tracking, само raw % промяна).
function buildPendingRotationHorizons(exitedAt) {
  const horizons = {};
  for (const m of ROTATION_OUTCOME_HORIZONS_MIN) horizons[`m${m}`] = { dueAt: exitedAt + m * 60000, resolved: false };
  return horizons;
}

// Raw % промяна спрямо цената при излизане - БЕЗ посока (за разлика от
// calcOutcomePct), защото "ротацията" не е LONG/SHORT залог, а наблюдение
// какво прави цената, след като монетата спре да е "на прожектор".
function calcRotationOutcomePct(exitPrice, laterPrice) {
  if (exitPrice == null || laterPrice == null || !(exitPrice > 0)) return null;
  return (laterPrice - exitPrice) / exitPrice * 100;
}

// Сравнява предишното активно състояние срещу текущия тик selection (вече
// вкл. vol24>1M филтъра и ранкнат по rankRotationCandidates) и връща
// {activeState, exitedRecords} - activeState е новото състояние за запис,
// exitedRecords са финализираните (само что РЕАЛНО излезлите, не просто
// пропуснат тик) записи, готови за persist + pending horizons.
function diffRotationMembership(prevActive, currentRanked, now) {
  const active = {};
  const currentBySymbol = new Map(currentRanked.map((c, idx) => [c.symbol, { ...c, rank: idx }]));

  // 1) Текущо видимите монети - нови влизания или опреснено присъствие.
  for (const [symbol, c] of currentBySymbol) {
    const prev = prevActive[symbol];
    if (!prev) {
      active[symbol] = {
        enteredAt: now, entryPrice: c.price, entryRank: c.rank,
        peakRank: c.rank, maxPrice: c.price, minPrice: c.price, lastPrice: c.price,
        sourceTags: c.sourceTags || [], lastSeenAt: now,
      };
    } else {
      active[symbol] = {
        ...prev,
        peakRank: Math.min(prev.peakRank, c.rank),
        maxPrice: Math.max(prev.maxPrice, c.price),
        minPrice: Math.min(prev.minPrice, c.price),
        lastPrice: c.price,
        sourceTags: c.sourceTags || prev.sourceTags,
        lastSeenAt: now,
      };
    }
  }

  // 2) Предишно активни, вече невидими монети - проверяваме GAP толеранса
  // преди да ги броим за реално излезли (вместо просто пропуснат тик).
  const exitedRecords = [];
  for (const [symbol, prev] of Object.entries(prevActive)) {
    if (currentBySymbol.has(symbol)) continue;
    if (now - prev.lastSeenAt <= LIVE_PRESENCE_GAP_MS) {
      active[symbol] = prev; // още в толеранс-прозореца - пазим го, не го трием
      continue;
    }
    exitedRecords.push({
      symbol, enteredAt: prev.enteredAt, exitedAt: prev.lastSeenAt,
      durationMin: (prev.lastSeenAt - prev.enteredAt) / 60000,
      entryPrice: prev.entryPrice, exitPrice: prev.lastPrice,
      entryRank: prev.entryRank, peakRank: prev.peakRank,
      maxPrice: prev.maxPrice, minPrice: prev.minPrice,
      sourceTags: prev.sourceTags,
      horizons: buildPendingRotationHorizons(prev.lastSeenAt),
      outcome60m: null, outcome240m: null, outcome1440m: null,
    });
  }
  return { activeState: active, exitedRecords };
}

// Резолвира ГОТОВИТЕ (due) хоризонти на ЕДИН pending rotation запис спрямо
// текущата цена на монетата (currentPrice - подадена отделно, защото монетата
// вече не е в активния rotation fetch batch, та трябва самостоятелен lookup
// за нея, докато изчакваме хоризонтите ѝ). Огледално на
// resolvePendingOutcomeHorizons по-горе, но по-опростено (без MFE/MAE).
function resolvePendingRotationOutcomes(pending, currentPrice, now = Date.now()) {
  const updates = {};
  let allResolved = true;
  if (!pending.horizons || typeof pending.horizons !== 'object') return { updates, allResolved: true };
  for (const field of Object.keys(pending.horizons)) {
    const h = pending.horizons[field];
    if (h.resolved) continue;
    if (now >= h.dueAt && currentPrice != null) {
      const suffix = field.slice(1);
      updates[`outcome${suffix}m`] = calcRotationOutcomePct(pending.exitPrice, currentPrice);
      h.resolved = true;
    } else {
      allResolved = false;
    }
  }
  return { updates, allResolved };
}

// Чисти селектори, огледални на fetchTopGainers/fetchTopOI в
// signal-scanner.html (СЪЩИТЕ прагове) - работят върху bulk /ticker24hr
// отговора (вече изтеглян от Discovery Radar през relay-я, виж
// fetchMarketWideTicker24hrWorker). "OI" в клиентското име е подвеждащо -
// това всъщност е high-volume филтър, не реално Open Interest - затова тук
// функцията се казва коректно.
function selectHighMoveSymbols(bulkTicker) {
  if (!Array.isArray(bulkTicker)) return [];
  return bulkTicker
    .filter(t => t.symbol?.endsWith('USDT') && parseFloat(t.priceChangePercent) > 5 && parseFloat(t.quoteVolume) > 5000000)
    .sort((a, b) => parseFloat(b.priceChangePercent) - parseFloat(a.priceChangePercent))
    .slice(0, 15)
    .map(t => t.symbol);
}
function selectHighVolumeSymbols(bulkTicker) {
  if (!Array.isArray(bulkTicker)) return [];
  return bulkTicker
    .filter(t => t.symbol?.endsWith('USDT') && parseFloat(t.quoteVolume) > 100000000)
    .sort((a, b) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume))
    .slice(0, 10)
    .map(t => t.symbol);
}

// Изгражда ротационните кандидати от bulk ticker-а: base+gainers+high-volume
// (БЕЗ CoinGecko "trending" - отделен API, релеят не го покрива; оповестено
// опростяване спрямо клиента, виж discussion-а), dedup + slice(0,45) +
// vol24>1M филтър - СЪЩИЯ модел като loadAll() в signal-scanner.html.
function buildRotationCandidates(bulkTicker) {
  if (!Array.isArray(bulkTicker)) return [];
  const gainers = selectHighMoveSymbols(bulkTicker);
  const highVol = selectHighVolumeSymbols(bulkTicker);
  const gainerSet = new Set(gainers), highVolSet = new Set(highVol), baseSet = new Set(BASE_ROTATION_SYMBOLS);
  const combined = [...new Set([...BASE_ROTATION_SYMBOLS, ...gainers, ...highVol])].slice(0, 45);
  const bySymbol = new Map(bulkTicker.filter(t => typeof t.symbol === 'string').map(t => [t.symbol, t]));
  const out = [];
  for (const symbol of combined) {
    const t = bySymbol.get(symbol);
    if (!t) continue;
    const price = parseFloat(t.lastPrice), vol24 = parseFloat(t.quoteVolume), chg24 = parseFloat(t.priceChangePercent);
    if (!(vol24 > 1000000) || !Number.isFinite(price)) continue;
    const sourceTags = [];
    if (baseSet.has(symbol)) sourceTags.push('base');
    if (gainerSet.has(symbol)) sourceTags.push('gainer');
    if (highVolSet.has(symbol)) sourceTags.push('highVolume');
    out.push({ symbol, price, vol24, chg24, sourceTags });
  }
  return out;
}

const ROTATION_STATE_KEY = 'rotation:active';
const ROTATION_PENDING_KEY = 'rotation:pending';

// ROTATION_RECORD_RETENTION_DAYS (т.6 от директивата, 2026-11-26) - устойчиво
// решение срещу "периодично вдигане на MAX_KEYS_SCANNED", вместо само по-висок
// таван: KV `expiration` на всеки rotation: запис, анкерирано към enteredAt
// (НЕ към момента на записа/препис - виж коментара при rotationRecordExpiration
// по-долу) - Cloudflare автоматично ги трие след 14 дни, БЕЗ отделна cleanup
// задача. 14 дни >> максималния нужен прозорец (24ч резолюция на последния
// хоризонт + 24ч digest look-back = 48ч, с голям margin) - rotation:
// обемът вече не расте неограничено с времето, стабилизира се около
// ~2-седмичния churn rate, независимо колко дълго работи проекта.
const ROTATION_RECORD_RETENTION_DAYS = 14;
// Absolute `expiration` (UNIX секунди), НЕ `expirationTtl` (относително "сега +
// N") - записът се пренаписва МНОГОКРАТНО (при всеки резолвнат хоризонт, виж
// wiring-а по-долу), а `expirationTtl` би RESET-вал изтичането при всеки
// препис (вечно "плъзгащ се" prozorec, никога реално не изтича). `expiration`
// остава закотвено към оригиналния enteredAt независимо колко пъти записът е
// презаписан.
function rotationRecordExpiration(enteredAt) {
  return Math.floor(enteredAt / 1000) + ROTATION_RECORD_RETENTION_DAYS * 86400;
}

// CHRONOLOGICAL INDEX (2026-12-03) - виж CLUSTER_EVENT_INDEX_KEY за
// идентичния прецедент/обяснение. `rotation:{symbol}:{enteredAt}` сортира
// лексикографски по символ, не по време. Записан ЕДНОКРАТНО при изход (виж
// wiring-а в trackCoinRotation по-долу) - последващите хоризонт-резолюции
// презаписват СЪЩИЯ ключ, не нов, затова append-ът в индекса остава
// idempotent (dedup чрез includes проверка).
const ROTATION_EVENT_INDEX_KEY = 'rotationeventindex';
const ROTATION_EVENT_INDEX_MAX = 10000;
const ROTATION_EVENT_READ_MAX = 2000;
async function appendRotationEventIndex(env, key) {
  if (!env.ALERT_STATE || !key) return;
  const raw = await env.ALERT_STATE.get(ROTATION_EVENT_INDEX_KEY);
  let keys = raw ? JSON.parse(raw) : [];
  if (keys.includes(key)) return;
  keys.push(key);
  if (keys.length > ROTATION_EVENT_INDEX_MAX) keys = keys.slice(keys.length - ROTATION_EVENT_INDEX_MAX);
  await env.ALERT_STATE.put(ROTATION_EVENT_INDEX_KEY, JSON.stringify(keys));
}
async function loadRotationEventsFromIndex(env, maxRecords = ROTATION_EVENT_READ_MAX) {
  if (!env.ALERT_STATE) return { records: [], truncated: false, totalIndexed: 0 };
  const raw = await env.ALERT_STATE.get(ROTATION_EVENT_INDEX_KEY);
  const allKeys = raw ? JSON.parse(raw) : [];
  const truncated = allKeys.length > maxRecords;
  const keys = truncated ? allKeys.slice(allKeys.length - maxRecords) : allKeys;
  // CONCURRENCY FIX (2026-12-04) - виж fetchKeysBatched (дефинирана по-долу,
  // function hoisting прави извикването тук безопасно) - секвенциален
  // .get() на хиляди ключове доведе до живи timeout-и/502 на идентични
  // loaders (виж /tc-lifecycle/loadTelemetryRecordsByDayRange инцидента).
  const raws = await fetchKeysBatched(env, keys);
  const records = [];
  for (const raw2 of raws) {
    if (!raw2) continue;
    try { records.push(JSON.parse(raw2)); } catch (e) { /* damaged record - skip */ }
  }
  return { records, truncated, totalIndexed: allKeys.length };
}

// Главен cron tick за rotation tracker-а - чисто observational, успоредно на
// (не вътре в) checkMarketSignals/Discovery Radar. Пази state в СЪЩИЯ вече
// бинднат ALERT_STATE KV namespace, нови rotation:* ключове - без нова
// инфраструктура. Финализираните записи (rotation:{symbol}:{enteredAt}) се
// пишат при излизане и се допълват прогресивно, докато всички 1ч/4ч/24ч
// хоризонта резолвират (виж resolvePendingRotationOutcomes).
async function trackCoinRotation(env) {
  try {
    if (!env.ALERT_STATE || !env.RELAY_URL) return;
    const bulk = await fetchMarketWideTicker24hrWorker(env);
    const candidates = buildRotationCandidates(bulk);
    const ranked = rankRotationCandidates(candidates);
    const now = Date.now();

    const rawActive = await env.ALERT_STATE.get(ROTATION_STATE_KEY);
    const prevActive = rawActive ? JSON.parse(rawActive) : {};
    const { activeState, exitedRecords } = diffRotationMembership(prevActive, ranked, now);
    await env.ALERT_STATE.put(ROTATION_STATE_KEY, JSON.stringify(activeState));

    const rawPending = await env.ALERT_STATE.get(ROTATION_PENDING_KEY);
    let pending = rawPending ? JSON.parse(rawPending) : [];

    for (const record of exitedRecords) {
      const key = `rotation:${record.symbol}:${record.enteredAt}`;
      await env.ALERT_STATE.put(key, JSON.stringify(record), { expiration: rotationRecordExpiration(record.enteredAt) });
      await appendRotationEventIndex(env, key);
      pending.push({ symbol: record.symbol, enteredAt: record.enteredAt, exitPrice: record.exitPrice, horizons: record.horizons });
    }

    const bulkPriceBySymbol = new Map(bulk.filter(t => typeof t.symbol === 'string').map(t => [t.symbol, parseFloat(t.lastPrice)]));
    const stillPending = [];
    for (const p of pending) {
      const currentPrice = bulkPriceBySymbol.get(p.symbol) ?? null;
      const { updates, allResolved } = resolvePendingRotationOutcomes(p, currentPrice, now);
      if (Object.keys(updates).length > 0) {
        const key = `rotation:${p.symbol}:${p.enteredAt}`;
        const raw = await env.ALERT_STATE.get(key);
        if (raw) await env.ALERT_STATE.put(key, JSON.stringify({ ...JSON.parse(raw), ...updates }), { expiration: rotationRecordExpiration(p.enteredAt) });
      }
      if (!allResolved) stillPending.push(p);
    }
    await env.ALERT_STATE.put(ROTATION_PENDING_KEY, JSON.stringify(stillPending));
  } catch (e) {
    console.error('trackCoinRotation error:', e);
  }
}

// ═══ ROTATION TRACKER - дневен дайджест (WhatsApp, СЪЩИЯ доказан канал като
// останалите известия - виж sendWhatsApp). Веднъж на ~24ч (гейтнато през
// rotation:digest:lastSentAt в ALERT_STATE, огледално на
// DISCOVERY_RADAR_INTERVAL_MIN gating patterns по-долу) обобщава излезлите
// от листата монети през последните 24ч - колко време са стояли, движение
// на цената докато са били вътре, резултат след изход (ако вече резолвнат).
const ROTATION_DIGEST_INTERVAL_MS = 24 * 3600000;

function filterRecentRotationExits(records, sinceMs) {
  return records.filter(r => r && typeof r.exitedAt === 'number' && r.exitedAt >= sinceMs);
}

function formatRotationOutcome(pct) {
  if (pct == null) return 'изчаква';
  return (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%';
}

// `truncated` (VETO RETROSPECTIVE STAGE 2, т.6, 2026-11-26) - когато
// listKvKeysWithTruncation е отрязал rotation: записите на
// ROTATION_DIGEST_MAX_KEYS_SCANNED, дайджестът трябва ЯВНО да го каже в
// самото WhatsApp съобщение - console.warn (виж wiring-а по-долу) се вижда
// само в Cloudflare Observability логове, никой не ги следи ежедневно, но
// пропуснат отчет без видимо предупреждение е точно сценарият, който
// потребителят изрично поиска да НЕ се повтаря.
function buildRotationDigestMessage(records, truncated = false) {
  if (records.length === 0) {
    return '🔄 РОТАЦИЯ (24ч): нито една монета не напусна dashboard листата - стабилен състав.';
  }
  const sorted = [...records].sort((a, b) => b.exitedAt - a.exitedAt);
  const lines = [`🔄 РОТАЦИЯ (24ч): ${records.length} ${records.length === 1 ? 'монета напусна' : 'монети напуснаха'} dashboard листата`];
  for (const r of sorted.slice(0, 15)) {
    const whileListedPct = calcRotationOutcomePct(r.entryPrice, r.exitPrice);
    const durationH = (r.durationMin / 60).toFixed(1);
    lines.push(`• ${r.symbol}: ${durationH}ч в листата, ${formatRotationOutcome(whileListedPct)} докато вътре, 1ч след изход: ${formatRotationOutcome(r.outcome60m)}`);
  }
  if (records.length > 15) lines.push(`… и още ${records.length - 15}`);
  if (truncated) lines.push(`⚠️ ВНИМАНИЕ: rotation: записите надхвърлиха ${ROTATION_DIGEST_MAX_KEYS_SCANNED} - този дайджест може да пропуска скорошни записи.`);
  return lines.join('\n');
}

function shouldSendDailyRotationDigest(lastSentAt, now) {
  return !lastSentAt || (now - lastSentAt) >= ROTATION_DIGEST_INTERVAL_MS;
}

const ROTATION_DIGEST_LAST_SENT_KEY = 'rotation:digest:lastSentAt';

// ROTATION_DIGEST_MAX_KEYS_SCANNED - виж listKvKeysWithTruncation по-долу и
// discussion-а "ПАГИНАЦИОНЕН ПРОБЛЕМ в maybeSendDailyRotationDigest" (2026-11-26)
// - ИДЕНТИЧЕН бъг клас като /cluster-diagnostics и т.н. ПРЕДИ PR #175/#176
// (един нешгардиран env.ALERT_STATE.list({prefix}) + N индивидуални .get()
// извиквания -> Cloudflare subrequest лимит (~1000/invocation), виж
// production incident-а). Реално производствено количество rotation: записи
// при писането на фикса: 792 (виж CF KV direct count) - 900 оставя разумен
// margin СЕГА, но НЕ е "безопасен за всякога" таван: за разлика от 4-те
// /*-diagnostics ендпойнта (HTTP, truncated:true видимо в response-а), тук
// digest-ът тръгва от CRON (ctx.waitUntil), никой не чете JSON отговор ->
// console.warn по-долу е ЕДИНСТВЕНИЯТ начин truncation-ът да се забележи
// (Cloudflare Observability -> Logs). При truncation - rotation:{symbol}:
// {enteredAt} key form means KV list() връща лексикографски по SYMBOL first,
// т.е. truncation би отрязал систематично символи "по-нататък в азбуката",
// НЕ произволна извадка - приемлив компромис само защото 900 >> 792 (виж
// discussion-а защо по-нисък таван като 500 - достатъчен за другите 4
// ендпойнта - би ПОДРЯЗАЛ реални данни тук ДНЕС).
const ROTATION_DIGEST_MAX_KEYS_SCANNED = 900;
// 0.85 -> предупреждение при 765+ записа (viz. 792 реални към 2026-11-26,
// вече над този праг - съзнателно, за да демонстрира веднага предупреждението
// при следващия реален cron fire, не само в тестовете).
const ROTATION_DIGEST_NEAR_LIMIT_RATIO = 0.85;

async function maybeSendDailyRotationDigest(env) {
  try {
    if (!env.ALERT_STATE) return;
    const rawLastSent = await env.ALERT_STATE.get(ROTATION_DIGEST_LAST_SENT_KEY);
    const lastSentAt = rawLastSent ? parseInt(rawLastSent, 10) : null;
    const now = Date.now();
    if (!shouldSendDailyRotationDigest(lastSentAt, now)) return;

    const { keys, truncated } = await listKvKeysWithTruncation(env.ALERT_STATE, 'rotation:', ROTATION_DIGEST_MAX_KEYS_SCANNED);
    if (truncated) {
      console.warn(`maybeSendDailyRotationDigest: rotation: keys truncated at ${ROTATION_DIGEST_MAX_KEYS_SCANNED} - дневният дайджест може да пропусне записи, виж коментара при ROTATION_DIGEST_MAX_KEYS_SCANNED`);
    } else if (keys.length >= ROTATION_DIGEST_MAX_KEYS_SCANNED * ROTATION_DIGEST_NEAR_LIMIT_RATIO) {
      // "ПОЧТИ достигнат лимит" - предупреждение ПРЕДИ реално да се отрязват
      // записи (виж discussion-а, 2026-11-26: 792/900 вече е близо до
      // капацитета) - дава видим прозорец да се вдигне MAX_KEYS_SCANNED,
      // преди дайджестът реално да започне да пропуска записи.
      console.warn(`maybeSendDailyRotationDigest: rotation: keys ${keys.length}/${ROTATION_DIGEST_MAX_KEYS_SCANNED} (≥${Math.round(ROTATION_DIGEST_NEAR_LIMIT_RATIO * 100)}%) - наближава лимита, виж коментара при ROTATION_DIGEST_MAX_KEYS_SCANNED`);
    }
    const recordKeys = keys.map(k => k.name).filter(name => name.split(':').length >= 3);
    const records = (await Promise.all(recordKeys.map(k => env.ALERT_STATE.get(k)))).filter(Boolean).map(r => JSON.parse(r));
    const recent = filterRecentRotationExits(records, now - ROTATION_DIGEST_INTERVAL_MS);

    await sendWhatsApp(env, buildRotationDigestMessage(recent, truncated));
    await env.ALERT_STATE.put(ROTATION_DIGEST_LAST_SENT_KEY, String(now));
  } catch (e) {
    console.error('maybeSendDailyRotationDigest error:', e);
  }
}

// "Mario – Build-Up Detector + EMA Filter" - Early Build-Up на 1ч отваря 18ч
// прозорец за 4ч Confirm, а Confirm + разширяващ се ATR дава Pre-Impulse.
const BUILDUP_MAX_HOURS = 18;
const BUILDUP_COOLDOWN_HOURS = 5;

function buildUpCanArm(state) {
  const s = state.buildUpCooldown;
  if (!s) return true;
  return (Date.now() - s.at) >= BUILDUP_COOLDOWN_HOURS * 3600000;
}
function markBuildUpArmed(state) {
  state.buildUpCooldown = { at: Date.now() };
}

// "Mario – MM-OSC Entry Companion" - RE-ENTRY прозорец/cooldown, огледален на
// mmOscState/mmOscCanFire/markMMOscFired от signal-scanner.html, но върху KV state.
const MMOSC_REWINDOW_MIN = 90;
const MMOSC_COOLDOWN_MIN = 100;

function mmOscCanFire(state, dir) {
  const s = state.mmOscCooldown?.[dir];
  if (!s) return true;
  return (Date.now() - s.at) >= MMOSC_COOLDOWN_MIN * 60000;
}
function markMMOscFired(state, dir) {
  if (!state.mmOscCooldown) state.mmOscCooldown = {};
  state.mmOscCooldown[dir] = { at: Date.now() };
}

// Binance блокира Cloudflare Workers-ите на ниво WAF (HTTP 403) - затова
// заявките минават през малкия relay сървър на DigitalOcean (виж relay/README.md),
// не директно към fapi.binance.com. RELAY_URL/RELAY_TOKEN са Worker Secrets.
async function fetchKlinesWorker(env, symbol, interval, limit) {
  const r = await fetchWithTimeout(`${env.RELAY_URL}/klines?symbol=${symbol}&interval=${interval}&limit=${limit}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
  const bodyText = await r.text();
  if (!r.ok) {
    throw new Error(`Relay klines ${symbol} ${interval} -> HTTP ${r.status}: ${bodyText.slice(0, 300)}`);
  }
  try {
    return JSON.parse(bodyText);
  } catch (e) {
    throw new Error(`Relay klines ${symbol} ${interval} -> non-JSON response (status ${r.status}): ${bodyText.slice(0, 300)}`);
  }
}

// Долен/горен диапазон на последните `lookback` 1ч свещи - проста прокси мярка
// за близка съпротива/подкрепа (не Fibonacci/pivot точки, само swing high/low).
function calcSupportResistance(candles, lookback = 20) {
  if (!candles.length) return { support: null, resistance: null };
  const window = candles.slice(-lookback);
  return {
    resistance: Math.max(...window.map(c => c.high)),
    support: Math.min(...window.map(c => c.low)),
  };
}

// Съотношение дълги/къси позиции (Binance "Top Trader"/"Global" account ratio,
// 1ч период) - през relay-я по същата причина като klines/ticker. Връща null
// при грешка/липсващи данни, за да не чупи известието заради спомагателна инфо.
async function fetchLongShortWorker(env, symbol) {
  try {
    const r = await fetchWithTimeout(`${env.RELAY_URL}/longshort?symbol=${symbol}&period=1h&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    if (!r.ok) return null;
    const data = await r.json();
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry) return null;
    const longFrac = parseFloat(entry.longAccount), shortFrac = parseFloat(entry.shortAccount);
    if (!isFinite(longFrac) || !isFinite(shortFrac)) return null;
    return { longPct: (longFrac * 100).toFixed(1), shortPct: (shortFrac * 100).toFixed(1) };
  } catch (e) {
    return null;
  }
}

// Funding rate (Binance USDT-M futures) - през relay-я по същата причина като
// klines/ticker/longshort. Връща процент (fundingRate*100, напр. 0.075 значи
// 0.075%), byte-identical единица на coin.funding в signal-scanner.html
// (`parseFloat(fundR[0].fundingRate)*100`). Връща null при грешка/липсващи
// данни, за да не чупи checkMacroSqueeze заради спомагателна инфо.
async function fetchFundingWorker(env, symbol) {
  try {
    const r = await fetchWithTimeout(`${env.RELAY_URL}/funding?symbol=${symbol}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    if (!r.ok) return null;
    const data = await r.json();
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry) return null;
    const funding = parseFloat(entry.fundingRate);
    if (!isFinite(funding)) return null;
    return funding * 100;
  } catch (e) {
    return null;
  }
}

// Скорошни ликвидационни каскади (CoinGlass API - вече платен, CG_API_KEY
// secret вече съществува за проксито в fetch() handler-а по-долу). Пряко
// извикване, БЕЗ DigitalOcean relay - CoinGlass, за разлика от Binance, не
// блокира Cloudflare Workers IP-та на ниво WAF (виж съществуващия CoinGlass
// proxy път в fetch() handler-а - вика се директно, без relay, вече години).
// "side" в отговора: 1=Buy (SHORT позиции са били принудително ликвидирани ->
// форсирано купуване -> бичи натиск), 2=Sell (LONG позиции ликвидирани ->
// форсирана продажба -> мечи натиск) - огледално на CoinGlass конвенцията.
// ВАЖНО: точните query параметри и имена на полета в отговора са изведени
// САМО от публичната CoinGlass документация (docs.coinglass.com/reference/
// liquidation-order) - тази среда няма достъп до външни домейни, за да ги
// тества на живо. Прагът LIQUIDATION_CASCADE_USD_MIN е първоначална преценка,
// не калибрирана с реални данни - очаква се наблюдение и евентуална корекция
// след deploy (вижда се и в PR описанието).
// ПОПРАВКА (IDEA 08): `min_liquidation_amount` е ЗАДЪЛЖИТЕЛЕН query параметър
// според документацията, но липсваше досега - добавен с ниска стойност (1
// USD), за да не филтрира реално нищо, само да удовлетвори изискването.
// `price` полето вече също се извлича - нужно е за LIQUIDATION GRAVITY
// (виж по-долу), CASCADE логиката по-долу не го е ползвала и продължава да
// не го ползва.
async function fetchLiquidationOrdersWorker(env, symbol) {
  try {
    const r = await fetchWithTimeout(`https://open-api-v4.coinglass.com/api/futures/liquidation/order?symbol=${symbol}&exchange=Binance&min_liquidation_amount=1`, {
      headers: { 'CG-API-KEY': env.CG_API_KEY },
    });
    if (!r.ok) return null;
    const json = await r.json();
    const data = Array.isArray(json?.data) ? json.data : null;
    if (!data) return null;
    return data
      .map(d => ({ side: Number(d.side), usdValue: parseFloat(d.usd_value), time: Number(d.time), price: parseFloat(d.price) }))
      .filter(d => isFinite(d.usdValue) && isFinite(d.time));
  } catch (e) {
    return null;
  }
}
const LIQUIDATION_LOOKBACK_MIN = 15;
const LIQUIDATION_CASCADE_USD_MIN = 500000; // 500хил. USD - първоначален праг, нужна калибрация с реални данни
function calcLiquidationCascade(orders, opts = {}) {
  const lookbackMin = opts.lookbackMin ?? LIQUIDATION_LOOKBACK_MIN;
  const usdMin = opts.usdMin ?? LIQUIDATION_CASCADE_USD_MIN;
  if (!orders || !orders.length) return { bullish: false, bearish: false, buySumUsd: 0, sellSumUsd: 0 };
  const cutoff = Date.now() - lookbackMin * 60000;
  let buySumUsd = 0, sellSumUsd = 0;
  for (const o of orders) {
    if (o.time < cutoff) continue;
    if (o.side === 1) buySumUsd += o.usdValue;
    else if (o.side === 2) sellSumUsd += o.usdValue;
  }
  return { bullish: buySumUsd >= usdMin, bearish: sellSumUsd >= usdMin, buySumUsd, sellSumUsd };
}

// ═══ CAPITULATION/EXHAUSTION COMPOSITE (2026-12-06, одобрено от собственика)
// ═══════════════════════════════════════════════════════════════════════════
// Комбинира 4 вече смятани показателя (НЕ нов модул, нулев допълнителен
// мрежов разход - всичките вече се смятат за всеки символ в scanSymbolSignals,
// виж call site-а там) - за "значителен спад -> продажбите се изчерпват"
// (bullishExhaustion) И симетрично "силно покачване -> покупките се
// изчерпват" (bearishExhaustion):
//   1. МАСОВИ ЛИКВИДАЦИИ - calcLiquidationCascade. ИЗРИЧНО ДЕЙСТВИТЕЛНО
//      РЕАЛИЗИРАНИ (от реални forceOrder събития), НЕ прогнозна/очаквана
//      каскада - за прогнозната страна виж liqGravity/accumulateLiquidation
//      Gravity другаде ("къде БИХА могли да се задействат ликвидации" - това
//      е отделен, предиктивен концепт, съзнателно НЕ ползван тук, по изрична
//      директива "разграничаваме прогнозните от действително реализираните").
//   2. OI ДЕЛТА - намаляващ OI (деливъридж/затваряне на позиции).
//   3. FUTURES TAKER-FLOW DELTA - изрично FUTURES proxy (Binance futures
//      taker buy/sell ratio), НЕ спот поток - спот все още няма източник в
//      тоя Worker (виж discussion-а за data-api.binance.vision).
//   4. BASE/DISTRIBUTION SIGNAL - "цената се стабилизира въпреки
//      продължаващия натиск" (bullDiv+vol dry+RSI recover за base, огледално
//      за distribution) - вече смятан, само за CAPITULATION ALERT извикван.
// ЛИПСВАЩИ ДАННИ (изрична директива "не се броят нито като потвърждение,
// нито като отрицателен резултат") - всяко под-условие е true/false/null,
// НИКОГА default към едното или другото. coveredCount/totalConditions прави
// частичната картина явна (напр. 2/4, не подвеждащо 0/4 или фалшиво пълно
// 4/4). Чисто observability - контекст, НЕ veto/гейт, симетрично LONG/SHORT.
// spotTakerDelta5m (2026-12-05, собственикът поиска "разграничаваме реалния
// спот натиск от спекулативното движение във фючърсите", след разширяването
// на relay-я с /spot-klines) - ЧИСТО ДОБАВЪЧНО: takerBuyPressureRising/
// takerSellPressureRising (futures, т.3 по-горе) остават НЕПРОМЕНЕНИ,
// coveredCount/totalConditions/confirmedCount продължават да броят ТОЧНО
// същите 4 futures-базирани условия (нулева промяна в съществуващия
// coverage/score за никой съществуващ caller). Спот полетата са чисто
// observability add-on - *Spot вариантите на двете посоки + agreement флаг
// (съвпада ли спот с futures посоката, или реалния спот пазар изостава от
// фючърсната спекулация - точно разликата, която потребителят поиска да се
// направи видима). null при липсващи спот данни (relay/Binance spot
// недостъпни) - никога default към false/true.
function calcCapitulationExhaustionComposite({ liquidationCascade, liquidationHasData, oiDeltaPct, takerDelta5m, spotTakerDelta5m = null, base, distribution }) {
  const massLongLiquidations = liquidationHasData ? !!(liquidationCascade && liquidationCascade.bearish) : null;
  const massShortLiquidations = liquidationHasData ? !!(liquidationCascade && liquidationCascade.bullish) : null;
  const oiDecreasing = oiDeltaPct != null ? oiDeltaPct < 0 : null;
  const takerBuyPressureRising = takerDelta5m != null ? takerDelta5m > 0 : null;
  const takerSellPressureRising = takerDelta5m != null ? takerDelta5m < 0 : null;
  const takerBuyPressureRisingSpot = spotTakerDelta5m != null ? spotTakerDelta5m > 0 : null;
  const takerSellPressureRisingSpot = spotTakerDelta5m != null ? spotTakerDelta5m < 0 : null;
  const spotFuturesTakerAgreement = (takerBuyPressureRising != null && takerBuyPressureRisingSpot != null)
    ? (takerBuyPressureRising === takerBuyPressureRisingSpot ? 'agree' : 'diverge')
    : null;
  const priceStabilizingBullish = typeof base === 'boolean' ? base : null;
  const priceStabilizingBearish = typeof distribution === 'boolean' ? distribution : null;

  const countCoverage = (conds) => {
    const covered = conds.filter(c => c != null);
    const confirmed = covered.filter(c => c === true);
    return { coveredCount: covered.length, totalConditions: conds.length, confirmedCount: confirmed.length };
  };
  const bullishConds = [massLongLiquidations, oiDecreasing, takerBuyPressureRising, priceStabilizingBullish];
  const bearishConds = [massShortLiquidations, oiDecreasing, takerSellPressureRising, priceStabilizingBearish];

  return {
    bullishExhaustion: {
      massLongLiquidations, oiDecreasing, takerBuyPressureRising, priceStabilizing: priceStabilizingBullish,
      ...countCoverage(bullishConds), takerBuyPressureRisingSpot,
    },
    bearishExhaustion: {
      massShortLiquidations, oiDecreasing, takerSellPressureRising, priceStabilizing: priceStabilizingBearish,
      ...countCoverage(bearishConds), takerSellPressureRisingSpot,
    },
    spotFuturesTakerAgreement,
  };
}

// ═══ "SPARK" - ранно откриване ПРЕДИ импулса ═══════════════════════════════
// ВАЖНО: НЕ е същото като съществуващия "🚀 PRE-IMPULSE" таг по-долу (Etap 3
// от Build-Up Detector-а) - онзи е ПОСЛЕДНАТА стъпка от вече потвърден 4ч
// build-up (build-up confirm + ATR expansion), тук говорим за много по-ранен
// момент - ПРЕДИ дори Early Build-Up да се задейства, докато капиталът/
// позиционирането тепърва започват да се променят (OI/обем ускоряват,
// докато цената още не е направила голямо движение). Именуваме го SPARK, за
// да не се бърка с вече съществуващото значение на PRE-IMPULSE.
// Byte-identical копие на функциите от signal-logic.js (Scanner UI) - същата
// конвенция както при цялата останала PHASE CYCLE ENGINE логика по-долу.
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

function calcPriceChangePct(candles, barsBack = 1) {
  const n = candles.length;
  if (n < barsBack + 1) return null;
  const now = candles[n - 1].close, prev = candles[n - 1 - barsBack].close;
  if (!prev) return null;
  return ((now - prev) / prev) * 100;
}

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

const SPARK_FUNDING_EXTREME = 0.05;
function calcSqueezeCondition({ funding, priceUp, oiUp, volUp }) {
  if (funding == null) return { bullish: false, bearish: false };
  const bullish = funding <= -SPARK_FUNDING_EXTREME && priceUp && oiUp && volUp;
  const bearish = funding >= SPARK_FUNDING_EXTREME && !priceUp && oiUp && volUp;
  return { bullish, bearish };
}

const SPARK_EXTENSION_1H_PCT = 20;
const SPARK_EXTENSION_4H_PCT = 35;
function calcPriceExtension(chg1h, chg4h) {
  const extendedUp = (chg1h != null && chg1h >= SPARK_EXTENSION_1H_PCT) || (chg4h != null && chg4h >= SPARK_EXTENSION_4H_PCT);
  const extendedDown = (chg1h != null && chg1h <= -SPARK_EXTENSION_1H_PCT) || (chg4h != null && chg4h <= -SPARK_EXTENSION_4H_PCT);
  return { extended: extendedUp || extendedDown, extendedUp, extendedDown };
}

const SPARK_OI_THRESHOLD = { major: 3, semi: 5, minor: 8 };
const SPARK_VOL_RATIO_THRESHOLD = { major: 1.3, semi: 1.5, minor: 1.8 };
function getSparkCoinTier(symbol) {
  if (MAJOR_COINS.has(symbol)) return 'major';
  if (SEMI_MAJOR_COINS.has(symbol)) return 'semi';
  return 'minor';
}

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

// ═══ IDEA 07 - "RELATIVE FLOW" (BTC-independent flow) ═══════════════════════
// Разграничава "монетата се събужда сама" от "монетата просто следва BTC".
// Изцяло построен ВЪРХУ вече изчисления SPARK hard-factor gate (виж
// calcSparkScore/getSparkTier по-горе) - нула нови мрежови заявки/данни:
// BTC-ят вече минава през същия SPARK скан като всяка друга монета от
// WATCHLIST (виж checkMarketSignals по-долу), само реюзваме неговия резултат
// за сравнение. SHADOW MODE - изцяло информативно, не гейтва/блокира нищо
// съществуващо. Byte-identical копие на функцията от signal-logic.js.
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
// buyVol/sellVol за периода (не суровен trader account ratio, какъвто е
// globalLongShortAccountRatio по-горе). Изцяло нов, отделен слой - засега само
// смята и връща данните (виж fetchTakerLongShortWorker и scanSymbolSignals
// по-долу), не гейтва/сменя нищо съществуващо. Byte-identical копие на
// функциите от signal-logic.js.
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
// Taker buy/sell обем (Binance futures/data/takerlongshortRatio) - през
// relay-я по същата причина като klines/ticker/funding/openinterest. Връща
// масив {time, buyVol, sellVol} във възходящ хронологичен ред (най-новото
// последно), или null при грешка/липсващи данни - огледално на
// fetchOpenInterestHistWorker по-долу.
async function fetchTakerLongShortWorker(env, symbol, period = '5m', limit = 13) {
  try {
    const r = await fetchWithTimeout(`${env.RELAY_URL}/takerlongshort?symbol=${symbol}&period=${period}&limit=${limit}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    if (!r.ok) return null;
    const data = await r.json();
    if (!Array.isArray(data) || !data.length) return null;
    return data.map(d => ({ time: d.timestamp, buyVol: parseFloat(d.buyVol), sellVol: parseFloat(d.sellVol) })).filter(d => isFinite(d.buyVol) && isFinite(d.sellVol));
  } catch (e) {
    return null;
  }
}

// Binance SPOT klines (data-api.binance.vision през relay-я /spot-klines,
// PR #250, 2026-12-05) - за истински спот taker buy/sell delta, за
// разлика от fetchTakerLongShortWorker по-горе (FUTURES-only). Binance
// kline формат: index 5 = обем (base asset), index 9 = "taker buy base
// asset volume" (агресивни купувачи) - sellVol = volume - takerBuyVol.
// Връща СЪЩАТА {time, buyVol, sellVol} форма като fetchTakerLongShortWorker,
// за да може calcTakerFlowDelta да се преизползва байт-идентично за спот
// поток (виж calcSpotTakerFlowDelta extraction по-долу) - нулева нова логика.
async function fetchSpotKlinesWorker(env, symbol, interval = '5m', limit = 13) {
  try {
    const r = await fetchWithTimeout(`${env.RELAY_URL}/spot-klines?symbol=${symbol}&interval=${interval}&limit=${limit}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    if (!r.ok) return null;
    const data = await r.json();
    if (!Array.isArray(data) || !data.length) return null;
    return data.map(k => {
      const volume = parseFloat(k[5]);
      const takerBuyVol = parseFloat(k[9]);
      if (!isFinite(volume) || !isFinite(takerBuyVol)) return null;
      return { time: k[0], buyVol: takerBuyVol, sellVol: volume - takerBuyVol };
    }).filter(Boolean);
  } catch (e) {
    return null;
  }
}

// ═══ IDEA 05 - "FLOW WARMING" (Position Flow / Impulse Fuel Engine) ═══════════
// Ранно предупреждение ПРЕДИ SPARK/официалния IMPULSE да са се задействали.
// SPARK (виж calcSparkScore по-горе) вече гледа OI ускорение И обемно
// ускорение поотделно (ИЛИ едно от двете е достатъчно за hard factor), но
// никога taker CVD. Тук изискваме ДВОЕН, едновременен твърд фактор - OI
// ускорение И taker buy/sell CVD ускорение (calcTakerFlowDelta по-горе) в
// СЪЩАТА посока - по-строго от SPARK нарочно, за да хване по-рано точно
// комбинацията "капиталът/агресивният поток вече се събужда заедно", преди
// да е събрала достатъчно "меки" точки, за да мине SPARK прага. Byte-identical
// копие на функциите от signal-logic.js.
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
// известието по-долу. Byte-identical копие на функциите от signal-logic.js.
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

const TRAP_TAKER_DELTA_THRESHOLD = 2;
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
function getTrapTier(score, hasHardFactor) {
  if (!hasHardFactor) return 'none';
  if (score >= 4) return 'confirmed';
  if (score >= 3) return 'watch';
  return 'none';
}

// ═══ IDEA 06 - "IMPULSE RELOAD / SECOND-ENTRY ENGINE" ═══════════════════════
// Решава "изпуснах първия вход" - IMPULSE -> контролиран pullback -> FLOW
// RELOAD (обем спада, CVD се обръща обратно в посоката на импулса) -> SECOND
// IMPULSE trigger (reclaim на micro-high/low + обем + CVD потвърждение).
// ИЗРИЧНО НЕ Е DCA модул (виж спецификацията) - RELOAD е НОВ, независим
// сигнал за вход, не осредняване на съществуваща позиция. "IMPULSE MEMORY" -
// за разлика от обикновения candleTime cooldown на IMPULSE тага по-горе (той
// само пречи на повторно известие за СЪЩИЯ impulse), тук изрично ПАЗИМ
// impulse-а "жив" в state.reloadWindow вместо да го забравяме веднага, точно
// за да хванем евентуален ВТОРИ вход. Изцяло Worker-only (виж прецедента с
// PHASE CYCLE ENGINE по-горе - state machine, специфична за WhatsApp cron
// потока, не част от browser Scanner UI-то, затова не се мирори в
// signal-logic.js/signal-scanner.html).
const RELOAD_MAX_HOURS = 12; // ако pullback+reload не се случат в тоя прозорец, забравяме impulse-а
const RELOAD_PULLBACK_MIN_PCT = 0.5; // под това е шум, не истински pullback
const RELOAD_PULLBACK_MAX_PCT = 8; // над това вече не е "контролиран" - инвалидира прозореца
const RELOAD_VOL_CONFIRM_RATIO = 1.3; // първоначална преценка, нужна калибрация с реални данни

function calcReloadPullbackPct(dir, extremePrice, price) {
  if (extremePrice == null || price == null || !extremePrice) return null;
  return dir === 1 ? ((extremePrice - price) / extremePrice) * 100 : ((price - extremePrice) / extremePrice) * 100;
}
// Веднъж открит истински pullback (pullbackPct >= MIN), "замразяваме" фазата -
// extremePrice спира да следва движението (виж wiring-а в scanSymbolSignals)
// и става фиксираният micro-high/low, който SECOND IMPULSE трябва да reclaim-не.
function calcReloadPhaseTransition({ phase, pullbackPct }) {
  if (phase === 'tracking' && pullbackPct != null && pullbackPct >= RELOAD_PULLBACK_MIN_PCT) return 'pullback';
  return phase;
}
function calcReloadInvalidated(pullbackPct) {
  return pullbackPct != null && pullbackPct > RELOAD_PULLBACK_MAX_PCT;
}
// SECOND IMPULSE trigger - reclaim на замразения micro-high/low + обем + CVD
// потвърждение, САМО след като реално сме преминали през 'pullback' фаза
// (не позволява да гръмне направо от 'tracking', без изобщо да е имало pullback).
function calcSecondImpulseTrigger({ phase, dir, extremePrice, price, volAccel, takerDelta5m }) {
  if (phase !== 'pullback' || extremePrice == null || price == null) return false;
  const reclaimed = dir === 1 ? price > extremePrice : price < extremePrice;
  const volConfirm = volAccel != null && volAccel.ratio != null && volAccel.ratio >= RELOAD_VOL_CONFIRM_RATIO;
  const cvdConfirm = dir === 1 ? (takerDelta5m != null && takerDelta5m > 0) : (takerDelta5m != null && takerDelta5m < 0);
  return reclaimed && volConfirm && cvdConfirm;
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

const TARGET_LABELS = {
  none: null,
  watch: '🎯 TARGET WATCH',
  strong: '🎯 TARGET STRONG',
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

// ═══ HYSTERESIS (анти-flapping буфер) ═══════════════════════════════════════
// Общ помощник за ВСИЧКИ score-базирани детектори (TARGET/TRAP/AUCTION/
// MIGRATION/FLOW WARMING/LIQUIDATION GRAVITY) - без него дребно колебание на
// score-а точно около границата на tier (напр. TARGET distancePct 10.0% ->
// 9.8%, score 4 -> 3) сменя key-я (long:strong -> long:watch) и предизвиква
// НОВО известие само на минути разстояние, макар посоката да е СЪЩАТА (реален
// случай, видян в production). Правило: смяна на key ВИНАГИ пали известие
// ВЕДНАГА, АКО посоката (direction) също се е сменила (long<->short е
// съществена промяна, не шум) - но ако посоката е СЪЩАТА, а само tier/score-ът
// е трепнал, изчакваме поне HYSTERESIS_COOLDOWN_MIN минути от последното
// известие на този детектор, преди да позволим ново.
const HYSTERESIS_COOLDOWN_MIN = 30;
function canFireWithHysteresis(entry, key, direction, cooldownMin = HYSTERESIS_COOLDOWN_MIN) {
  if (key === 'none') return false;
  if (!entry || entry.key == null) return true;
  if (entry.key === key) return false;
  if (entry.direction !== direction) return true;
  return (Date.now() - entry.at) >= cooldownMin * 60000;
}

// TARGET - огледално на flowWarmingCanFire/markFlowWarmingFired по-горе (LIVE-
// style, без candleTime - key е чисто direction:tier, защото профилът се мени
// бавно, веднъж на затворен ден), собствен KV state ключ (state.target).
function targetCanFire(state, key, direction) {
  return canFireWithHysteresis(state.target, key, direction);
}
function markTargetFired(state, key, direction) {
  state.target = { key, direction, at: Date.now() };
}

// CAPITULATION ALERT (FLUSH/BASE) - двата "ядро" детектора на capitulation suite
// (виж calcFlushSignal/calcBaseSignal по-горе) вече допринасят точки в LONG/
// SHORT резултата (SIGNAL_WEIGHTS.flush/base = 1.25, под MIN_NOTIFY_SCORE =
// 2.5), затова сам FLUSH/BASE, без друг съпровождащ сигнал, никога не
// пораждаше собствено известие - оставаше "невидим" в WhatsApp.
//
// НЕ е canFireWithHysteresis/liqGravityCanFire (ключ+посока там трябва РЕАЛНО
// да варират, за да "избяга" от "entry.key === key -> false" клаузата -
// GRAVITY работи, защото tier/посока действително се менят с цената; FLUSH/
// BASE обаче имат ФИКСИРАНИ клюс='flush'/посока='long' завинаги, затова
// същата функция би блокирала ПЕРМАНЕНТНО след първия fire, не за cooldown
// прозореца - потвърдено с директна симулация преди този commit). Вместо това:
// явен edge-detection (гърми САМО на прехода "не е било активно -> станало
// активно", не докато едно и също продължаващо събитие си остава true тик
// след тик) + истински time-based cooldown (пази от бърз flap, ако условието
// трепти true/false на границата на прага за няколко поредни тика).
// state.flushActive/state.baseActive се обновяват БЕЗУСЛОВНО всеки тик (виж
// call site-а по-долу) - именно затова edge-detection-ът остава верен дори
// между отделни извиквания на scanSymbolSignals.
const CAPITULATION_COOLDOWN_MIN = 30;
function flushCanFire(state) {
  if (state.flushActive) return false; // продължаващо събитие - вече известено
  const last = state.flushFired;
  return !last || (Date.now() - last.at) >= CAPITULATION_COOLDOWN_MIN * 60000;
}
function markFlushFired(state) {
  state.flushFired = { at: Date.now() };
}
function baseCanFire(state) {
  if (state.baseActive) return false;
  const last = state.baseFired;
  return !last || (Date.now() - last.at) >= CAPITULATION_COOLDOWN_MIN * 60000;
}
function markBaseFired(state) {
  state.baseFired = { at: Date.now() };
}

// Претоварна защита: при волатилен пазар FLUSH/BASE биха могли да се задействат
// за много от 35-те символа В ЕДИН тик (hysteresis-ът по-горе предпазва от
// ПОВТОРНИ известия за едно и също продължаващо събитие, но не лимитира КОЛКО
// РАЗЛИЧНИ символа могат да гръмнат едновременно). flushWhatsAppBatch групира
// по WHATSAPP_BATCH_MAX_SIGNALS=2 на съобщение, всяко сериализирано на
// WHATSAPP_MIN_INTERVAL_MS=12с - 35 сигнала би отнело ~3.5мин само за тях,
// над другите известия от същия тик, с риск да не събере с 5-минутния cron
// интервал. Затова капваме пълните известия на тик и обобщаваме остатъка в
// ЕДНО съобщение, вместо да спрем да ги броим за cooldown (виж capitulationBudget
// в checkMarketSignals/processWatchlistSymbol по-долу) - маркираме fired
// независимо от бюджета, за да не се преизпраща същото събитие следващ тик.
const CAPITULATION_ALERT_MAX_PER_TICK = 6;
// Чист helper (лесен за unit тест без мокване на цял tick) - true = бюджетът
// има място, пълното известие трябва да се пусне в batch; false = лимитът е
// достигнат, label е добавен в overflow за обобщеното известие.
function admitCapitulationAlert(capitulationBudget, label) {
  if (capitulationBudget.count < CAPITULATION_ALERT_MAX_PER_TICK) {
    capitulationBudget.count += 1;
    return true;
  }
  capitulationBudget.overflow.push(label);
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

// AUCTION - огледално на flowWarmingCanFire/markFlowWarmingFired по-горе (LIVE-
// style, без candleTime), собствен KV state ключ (state.auction).
function auctionCanFire(state, key, direction) {
  return canFireWithHysteresis(state.auction, key, direction);
}
function markAuctionFired(state, key, direction) {
  state.auction = { key, direction, at: Date.now() };
}

// ═══ AUTO VAH/VAL STRUCTURE DETECTOR ═══════════════════════════════════════════
// Автоматично следи VAH/VAL (от Volume Profile Engine по-горе, вече изчислени
// за ВСЯКА монета) за ВСИЧКИТЕ 23 WATCHLIST монети - БЕЗ ръчно въвеждане (за
// разлика от PRICE_LEVELS_WATCHLIST по-долу, който остава отделен модул за
// специфични ръчни нива). Чисто structure/price-based - OI/CVD НЕ са hard
// factor тук (за разлика от TRAP/AUCTION/MIGRATION) - самият reclaim/rejection
// на VAH/VAL Е структурното потвърждение. Изцяло независим от TARGET - двата
// НЕ се гейтват едно друго; комбинацията им (напр. TARGET SHORT + VAH
// REJECTION) е чисто информационна конвергенция, наблюдавана в известията.
//
// 4 събития: VAH RECLAIM/REJECTION, VAL RECLAIM/REJECTION - и двете нива се
// "атакуват" САМО откъм страната, от която цената идва (виж бележките при
// calcVahValStructureEvent) - WICK ≠ SIGNAL, изисква се CONFIRMED close отвъд
// нивото (VAHVAL_CONFIRM_BUFFER_PCT буфер, не просто минимално прекосяване).
//
// Anti-spam: "armed/re-arm" state machine, не candleTime dedup (chop около
// нивото би дал различен candleTime на всяка свещ и пак би спамил) - веднъж
// произведено събитие, detector-ът се "обезоръжава" (armed=false) и чака ЕДНО
// от: (а) цената да се отдалечи достатъчно (VAHVAL_REARM_DISTANCE_PCT), (б)
// cooldown да изтече (VAHVAL_REARM_COOLDOWN_MIN), или (в) самото ниво да се
// измести структурно (>=1%, Volume Profile-ът се обновява дневно) - преди да
// позволи ново събитие на СЪЩОТО ниво.
//
// Timeframe: ползва последната затворена 15м свещ (c15Closed, вече изтеглена
// за структурните тагове) - нарочно изолирано в call site-а по-долу, лесно
// сменяемо с c1hClosed/c4hClosed, ако бъде решено по-късно след наблюдение.
const VAHVAL_CONFIRM_BUFFER_PCT = 0.15; // % отвъд нивото, нужен за "потвърден" close
const VAHVAL_REARM_DISTANCE_PCT = 1.5; // % отдалечаване от нивото -> re-arm
const VAHVAL_REARM_COOLDOWN_MIN = 60; // алтернативно: толкова минути от последното събитие -> re-arm

// Обновява/връща резултат за ЕДНО ниво (VAH или VAL) - вика се 2 пъти
// (веднъж за VAH, веднъж за VAL) от scanSymbolSignals по-долу. `entry` е
// state.vahStruct/state.valStruct - мутира се directly (огледално на
// reloadWindow другаде в този файл).
function calcVahValStructureEvent(entry, candle, level) {
  if (!candle || level == null || !(level > 0)) return { fired: false };
  const bufferAbs = level * VAHVAL_CONFIRM_BUFFER_PCT / 100;
  const confirmedAbove = candle.close > level + bufferAbs;
  const confirmedBelow = candle.close < level - bufferAbs;
  const distancePct = Math.abs(candle.close - level) / level * 100;

  if (entry.side == null) {
    // Първо наблюдение за тази монета+ниво - само baseline, без събитие.
    entry.side = confirmedAbove ? 'above' : 'below';
    entry.lastLevel = level;
    return { fired: false };
  }

  if (!entry.armed) {
    const levelShifted = entry.lastLevel != null && Math.abs(level - entry.lastLevel) / entry.lastLevel * 100 >= 1;
    const movedAway = distancePct >= VAHVAL_REARM_DISTANCE_PCT;
    const cooledDown = entry.lastEventAt != null && (Date.now() - entry.lastEventAt) >= VAHVAL_REARM_COOLDOWN_MIN * 60000;
    if (levelShifted || movedAway || cooledDown) entry.armed = true;
  }

  let fired = false, eventType = null;
  if (entry.side === 'below') {
    if (confirmedAbove) {
      if (entry.armed) { fired = true; eventType = 'reclaim'; entry.armed = false; entry.lastEventAt = Date.now(); }
      entry.side = 'above';
    } else if (candle.high >= level && entry.armed) {
      fired = true; eventType = 'rejection'; entry.armed = false; entry.lastEventAt = Date.now();
    }
  } else {
    // Огледално на клона по-горе (bug fix - преди тук НИКОГА не палеше събитие,
    // дори armed, само тих "give-back" reset на side): confirmedBelow с armed
    // -> BREAKDOWN (потвърден пробив надолу, SHORT), огледално на reclaim;
    // low докосва нивото без потвърждение -> BOUNCE (неуспешна атака отгоре,
    // LONG), огледално на rejection.
    if (confirmedBelow) {
      if (entry.armed) { fired = true; eventType = 'breakdown'; entry.armed = false; entry.lastEventAt = Date.now(); }
      entry.side = 'below';
    } else if (candle.low <= level && entry.armed) {
      fired = true; eventType = 'bounce'; entry.armed = false; entry.lastEventAt = Date.now();
    }
  }
  entry.lastLevel = level;
  // Пази последния РЕАЛЕН eventType (не се трие при give-back/тихи тикове) -
  // ползва се от SETUP слоя (ENTRY ENGINE, виж по-долу) за да знае "текущата
  // структурна позиция" на нивото, не само моментния tick, в който е паднало.
  if (fired) entry.lastEventType = eventType;

  return fired ? { fired: true, eventType, level, distancePct } : { fired: false };
}

const VAHVAL_LABELS = {
  'vah:reclaim': '📈 VAH RECLAIM',
  'vah:rejection': '📉 VAH REJECTION',
  'vah:breakdown': '📉 VAH BREAKDOWN',
  'vah:bounce': '📈 VAH BOUNCE',
  'val:reclaim': '📈 VAL RECLAIM',
  'val:rejection': '📉 VAL REJECTION',
  'val:breakdown': '📉 VAL BREAKDOWN',
  'val:bounce': '📈 VAL BOUNCE',
};

// ═══ ENTRY ENGINE - ЕТАП 1: "SETUP" ═════════════════════════════════════════════
// Пълна поредица: 🎯 TARGET ("има цел") -> 👀 SETUP ("наблюдавай") -> ⚡ ARMED
// ("подготвя се") -> 🔥 ENTRY CONFIRMED ("ТОВА Е ВХОД") -> exit management.
// SETUP е ПЪРВИЯТ слой - НЕ Е entry, само "тази монета вече заслужава внимание
// в LONG/SHORT посока". База (задължителна): TARGET (tier != none) + VAH/VAL
// structure alignment в СЪЩАТА посока (viж vahvalEventDirection по-долу) -
// двете заедно са ДОСТАТЪЧНИ за SETUP. TRAP/AUCTION QUALITY/VALUE MIGRATION
// са ДОПЪЛНИТЕЛНИ quality/score фактори, НЕ hard gate - липсата им не отменя
// SETUP (потвърдено изрично с потребителя - не искаме over-gate на този слой,
// истинското филтриране идва в по-късните етапи ARMED/ENTRY TRIGGER).
function vahvalEventDirection(eventType) {
  if (eventType === 'reclaim' || eventType === 'bounce') return 'long';
  if (eventType === 'rejection' || eventType === 'breakdown') return 'short';
  return null;
}

// Връща { direction, score, breakdown } - direction е null, ако базата
// (TARGET + VAH/VAL alignment) не е изпълнена (= няма SETUP). score е 2-5:
// 2 винаги (базата), +1 за всеки допълнителен фактор в СЪЩАТА посока.
function calcSetupState({
  targetDirection, targetTier, vahLastEventType, valLastEventType,
  trapDirection, trapTier, auctionDirection, auctionTier, migrationDirection, migrationTier,
}) {
  if (targetTier === 'none' || !targetDirection) return { direction: null, score: 0, breakdown: {} };
  const vahDir = vahvalEventDirection(vahLastEventType);
  const valDir = vahvalEventDirection(valLastEventType);
  if (vahDir !== targetDirection && valDir !== targetDirection) return { direction: null, score: 0, breakdown: {} };

  const direction = targetDirection;
  const breakdown = {
    trap: trapTier !== 'none' && trapDirection === direction,
    auction: auctionTier !== 'none' && auctionDirection === direction,
    migration: migrationTier !== 'none' && migrationDirection === direction,
  };
  let score = 2; // TARGET + VAH/VAL база
  if (breakdown.trap) score++;
  if (breakdown.auction) score++;
  if (breakdown.migration) score++;
  return { direction, score, breakdown };
}

// Anti-spam: НЕ е score/tier дребно колебание (виж canFireWithHysteresis по-
// горе) - SETUP е по-скоро БИНАРНО "включено/изключено" събитие. Затова
// firing логиката е нарочно по-проста: пали САМО при нова активация (от
// изключено -> включено) или при смяна на посоката - НЕ при промяна на
// quality score-а, докато посоката остава същата (score-ът е чисто
// информационен, виж бележката при calcSetupState). Когато SETUP стане
// неактивен, state.setup изрично се изчиства - следваща активация в СЪЩАТА
// посока по-късно ще пали НАНОВО (за разлика от canFireWithHysteresis, където
// същия key никога не пали пак - тук искаме точно обратното).
function setupCanFire(state, direction) {
  if (!direction) return false;
  return !state.setup || state.setup.direction !== direction;
}
function markSetupFired(state, direction, score, price) {
  // MR RE-ARM DIAGNOSTIC TELEMETRY - reArmCount/lastArmStructRef живеят на
  // episode (state.setup) ниво и се нулират тук при ВСЯКО ново markSetupFired
  // (нов episode или смяна на посока) - виж wiring-а в ARM формирането
  // по-долу. Чисто diagnostic state, не участва в SETUP/ARMED/ENTRY решения.
  state.setup = { direction, score, at: Date.now(), price: price ?? null, reArmCount: 0, lastArmStructRef: null };
}

// ═══ TREND CONTINUATION SETUP (втори, независим SETUP режим) ═══════════════════
// Огледално на calcSetupState по-горе (MEAN REVERSION), но с ОБърнати роли:
// direction driver-ът тук е computeDirectionConfidence().direction/.confident
// (вече съществуващата SIGNAL_WEIGHTS/ACTIVE SIGNAL MEMORY тегловна система,
// вижда TREND CONTINUATION-ите РАНО - виж SUI 42-screen анализа) - TARGET
// НЕ участва тук изобщо (остава чист mean-reversion detector, недокоснат).
// TRAP/AUCTION/MIGRATION остават score-only quality фактори, точно както при
// MEAN REVERSION - никаква нова логика за тях, само reuse.
// Mandatory gate: confident (= вече съществуващите ratioOK ÷4 И enoughScore
// ≥MIN_TP_SCORE) - НУЛА нови прагове, точно механизмът, който реално хвана
// SUI LONG рано в производствените данни.
function calcTrendContinuationSetupState({
  direction, confident,
  trapDirection, trapTier, auctionDirection, auctionTier, migrationDirection, migrationTier,
}) {
  if (!confident || !direction) return { direction: null, score: 0, breakdown: {} };
  const breakdown = {
    trap: trapTier !== 'none' && trapDirection === direction,
    auction: auctionTier !== 'none' && auctionDirection === direction,
    migration: migrationTier !== 'none' && migrationDirection === direction,
  };
  let score = 2; // confident direction majority база (огледално на TARGET+VAH/VAL база=2 при MEAN REVERSION)
  if (breakdown.trap) score++;
  if (breakdown.auction) score++;
  if (breakdown.migration) score++;
  return { direction, score, breakdown };
}

// Edge-triggered fire/mark - byte-for-byte огледално на setupCanFire/
// markSetupFired по-горе, но върху ОТДЕЛЕН state.trendSetup слот - НЕ пипа
// state.setup (MEAN REVERSION), за да могат двата режима да останат
// едновременно активни в противоположни посоки (виж SUI конфликт кейса:
// TARGET SHORT + TREND CONTINUATION LONG едновременно, часове наред).
function trendSetupCanFire(state, direction) {
  if (!direction) return false;
  return !state.trendSetup || state.trendSetup.direction !== direction;
}
function markTrendSetupFired(state, direction, score, price) {
  state.trendSetup = { direction, score, at: Date.now(), price: price ?? null };
}

// ═══ ENTRY ENGINE - ЕТАП 2: "ARMED" ══════════════════════════════════════════════
// Чисто structure/price-action - БЕЗ momentum/CVD/OI (те остават за ENTRY
// TRIGGER, Етап 3). Non-repainting N-bar fractal swing detection на 5м:
// свещ `i` се потвърждава като swing high/low едва когато `i+N` вече е
// затворена - "сега" винаги гледа назад, никога напред (виж
// updateSwingStructure по-долу). ARMED gate е sticky - веднъж достигнат,
// остава активен докато SETUP не се деактивира/смени посока, или изтече
// ARMED_EXPIRY_HOURS (виж wiring-а в scanSymbolSignals).
const SWING_FRACTAL_N = 2; // свещи от всяка страна, нужни за потвърждение на pivot
const SWING_MIN_AMPLITUDE_PCT = 0.3; // минимална амплитуда - филтрира плоски/незначителни pivot-и
const STRUCTURE_BREAK_BUFFER_PCT = 0.15; // confirmed close буфер (WICK != SIGNAL, огледално на VAHVAL_CONFIRM_BUFFER_PCT)
const ARMED_EXPIRY_HOURS = 6; // ARMED изтича, ако ENTRY TRIGGER не дойде до толкова часа - първоначална преценка

function isSwingHigh(candles, i, n) {
  const h = candles[i].high;
  for (let k = i - n; k <= i + n; k++) { if (k !== i && candles[k].high >= h) return false; }
  return true;
}
function isSwingLow(candles, i, n) {
  const l = candles[i].low;
  for (let k = i - n; k <= i + n; k++) { if (k !== i && candles[k].low <= l) return false; }
  return true;
}
function swingAmplitudePct(candles, i, n, isHigh) {
  if (isHigh) {
    let minLow = Infinity;
    for (let k = i - n; k <= i + n; k++) { if (k !== i) minLow = Math.min(minLow, candles[k].low); }
    return (candles[i].high - minLow) / candles[i].high * 100;
  }
  let maxHigh = -Infinity;
  for (let k = i - n; k <= i + n; k++) { if (k !== i) maxHigh = Math.max(maxHigh, candles[k].high); }
  return (maxHigh - candles[i].low) / candles[i].low * 100;
}

// Обработва ВСИЧКИ новопотвърдими pivot кандидати от последната обработена
// свещ насам (state.swingStruct.lastCheckedTime) - всеки кандидат се
// обработва ТОЧНО ВЕДНЪЖ между тиковете, никога повторно. Мутира `entry`
// directly (огледално на reloadWindow/vahStruct другаде в този файл).
function updateSwingStructure(entry, candles) {
  const n = SWING_FRACTAL_N;
  if (!Array.isArray(candles) || candles.length < 2 * n + 1) return;
  const maxCheckableIndex = candles.length - 1 - n;
  let startIndex = n;
  if (entry.lastCheckedTime != null) {
    const foundIdx = candles.findIndex(c => c.openTime === entry.lastCheckedTime);
    if (foundIdx !== -1) startIndex = foundIdx + 1;
  }
  for (let i = startIndex; i <= maxCheckableIndex; i++) {
    if (i - n < 0) continue;
    if (isSwingHigh(candles, i, n) && swingAmplitudePct(candles, i, n, true) >= SWING_MIN_AMPLITUDE_PCT) {
      entry.prevSwingHigh = entry.lastSwingHigh;
      entry.lastSwingHigh = { price: candles[i].high, time: candles[i].openTime };
    }
    if (isSwingLow(candles, i, n) && swingAmplitudePct(candles, i, n, false) >= SWING_MIN_AMPLITUDE_PCT) {
      entry.prevSwingLow = entry.lastSwingLow;
      entry.lastSwingLow = { price: candles[i].low, time: candles[i].openTime };
    }
    entry.lastCheckedTime = candles[i].openTime;
  }
}

function calcLowerHigh(entry) {
  return !!(entry.lastSwingHigh && entry.prevSwingHigh && entry.lastSwingHigh.price < entry.prevSwingHigh.price);
}
function calcHigherLow(entry) {
  return !!(entry.lastSwingLow && entry.prevSwingLow && entry.lastSwingLow.price > entry.prevSwingLow.price);
}
// "Loss of structure" (SHORT) / "reclaim" (LONG) - CONFIRMED 5м close отвъд
// последния потвърден swing low/high + буфер - wick сам по себе си е само
// sweep/информация, не structure break (виж дискусията).
function calcStructureLossDown(entry, lastClosedCandle) {
  if (!entry.lastSwingLow || !lastClosedCandle) return false;
  return lastClosedCandle.close < entry.lastSwingLow.price * (1 - STRUCTURE_BREAK_BUFFER_PCT / 100);
}
function calcStructureReclaimUp(entry, lastClosedCandle) {
  if (!entry.lastSwingHigh || !lastClosedCandle) return false;
  return lastClosedCandle.close > entry.lastSwingHigh.price * (1 + STRUCTURE_BREAK_BUFFER_PCT / 100);
}

// ARMED gate - чисто структурен: SETUP посока + (lowerHigh/higherLow ИЛИ
// structure loss/reclaim). Връща 'long'/'short', ако условието е изпълнено
// точно СЕГА (wiring-ът решава дали да армира/остане sticky - виж по-долу).
function calcArmedTrigger(setupDirection, swingEntry, lastClosedCandle) {
  if (setupDirection === 'short') {
    return (calcLowerHigh(swingEntry) || calcStructureLossDown(swingEntry, lastClosedCandle)) ? 'short' : null;
  }
  if (setupDirection === 'long') {
    return (calcHigherLow(swingEntry) || calcStructureReclaimUp(swingEntry, lastClosedCandle)) ? 'long' : null;
  }
  return null;
}

// MR RE-ARM DIAGNOSTIC TELEMETRY (diagnostic-only, виж discussion-а "дали
// многократните ENTRY известия са полезни или шум") - ЧИСТО observational
// replay на ТОЧНО СЪЩИЯ приоритет като calcArmedTrigger по-горе (fresh pivot
// проверен ПЪРВО, structure break/reclaim ВТОРО, огледално на `||`
// short-circuit реда там) - calcArmedTrigger остава БАЙТ-ИДЕНТИЧНА, нищо тук
// не влияе на fire gate-а. Вика се САМО след като calcArmedTrigger вече е
// върнала non-null за тоя tick (виж wiring-а в scanSymbolSignals) - връща
// null само в defensive случая, в който нито едно от двете условия не се
// повтаря вярно (не би трябвало да се случи, но не гадаем).
function calcArmedTriggerSource(setupDirection, swingEntry, lastClosedCandle) {
  if (setupDirection === 'short') {
    if (calcLowerHigh(swingEntry)) return 'fresh_pivot';
    if (calcStructureLossDown(swingEntry, lastClosedCandle)) return 'structure_break';
    return null;
  }
  if (setupDirection === 'long') {
    if (calcHigherLow(swingEntry)) return 'fresh_pivot';
    if (calcStructureReclaimUp(swingEntry, lastClosedCandle)) return 'structure_break';
    return null;
  }
  return null;
}

// ═══ ENTRY ENGINE - ЕТАП 3: "ENTRY TRIGGER" ══════════════════════════════════════
// Последният преход: ARMED -> 🔥 ENTRY CONFIRMED (или ⚠️ MISSED). 5м = execution
// (самата trigger свещ), 15м = само non-contradiction филтър (не самостоятелен
// trigger), 1ч/4ч = контекст (score boost, не hard gate) - виж дискусията.
const TRIGGER_MIN_RANGE_ATR_MULTIPLE = 0.5; // trigger/15м свещта трябва да е поне толкова × ATR range - филтрира doji/шум
const CHASE_MAX_ATR_MULTIPLE = 1.5; // ако trigger close е по-далеч от структурната референция с толкова × ATR -> MISSED

// Trigger свещ: CONFIRMED close в посоката (не wick) + истинско тяло спрямо
// ATR (не doji-шум).
function isTriggerCandle(candle, direction, atr) {
  if (!candle || !(atr > 0)) return false;
  if (candle.high - candle.low < atr * TRIGGER_MIN_RANGE_ATR_MULTIPLE) return false;
  return direction === 'short' ? candle.close < candle.open : candle.close > candle.open;
}
// 15м "противоречи" = силна свещ (истинско тяло спрямо 15м ATR) в ОБРАТНАТА
// посока - не изисква собствен trigger, само не бива да е активно против нас.
function contradicts15m(candle15, direction, atr15) {
  if (!candle15 || !(atr15 > 0)) return false;
  if (candle15.high - candle15.low < atr15 * TRIGGER_MIN_RANGE_ATR_MULTIPLE) return false;
  return direction === 'short' ? candle15.close > candle15.open : candle15.close < candle15.open;
}
// CHASE PROTECTION - структурната референция (currentSwingReference) вече по
// конструкция НЕ гони цената по време на силен едностранен импулс (fractal-ът
// изисква истинска пауза от 2 свещи от двете страни, за да потвърди нов swing
// - виж дискусията) - remove risk от overfit чрез фиксирана % дистанция,
// вместо това ATR-relative (адаптира се към волатилността на всяка монета).
function isTooExtended(triggerClose, structRef, atr) {
  if (structRef == null || !(atr > 0)) return false;
  return Math.abs(triggerClose - structRef) > atr * CHASE_MAX_ATR_MULTIPLE;
}

// FLOW - асиметрична логика (потвърдена с потребителя): supportive -> +1
// score; neutral (нито един от двата детектора активен) -> не влияе; opposing
// (TRAP/FLOW WARMING с hard factor в ОБРАТНАТА посока) -> temporary VETO -
// НЕ чупи ARMED, просто не пали ENTRY този тик (изчаква следващ тик/trigger).
// Реюзва вече калибрираните TRAP/FLOW WARMING прагове - без нови "магически"
// OI%/CVD% граници.
function calcFlowVeto({ direction, flowWarmingDirection, flowWarmingTier, trapDirection, trapTier }) {
  return (flowWarmingTier !== 'none' && flowWarmingDirection !== direction) ||
    (trapTier !== 'none' && trapDirection !== direction);
}
function calcFlowBoost({ direction, flowWarmingDirection, flowWarmingTier, trapDirection, trapTier }) {
  return (flowWarmingTier !== 'none' && flowWarmingDirection === direction) ||
    (trapTier !== 'none' && trapDirection === direction);
}

// Обединява всичко - връща { status: 'none'|'veto'|'missed'|'entry', ... }.
// 'veto' е ДИАГНОСТИЧНО отделен от 'none' (виж TELEMETRY по-долу) - самото
// поведение е идентично на преди (не пали ENTRY, не консумира ARMED), само
// етикетът е по-конкретен за наблюдение. ENTRY SCORE 2 (STRUCTURE+TRIGGER
// база, гарантирани щом статусът е 'entry') + до 3 boost точки (15м
// confirmation, FLOW, HTF context) - същата рамка като SETUP score-а.
// liqVeto (виж calcLiqVeto по-горе) - BINANCE LIQUIDATION LIVE, ЕТАП 3 -
// огледално на flowVeto, подава се ВЕЧЕ изчислено от caller-а (false при
// изключен LIQ_LIVE_ENABLED - нулева промяна). vetoSource в резултата - само
// observability (кой от двата независими veto източника е сработил).
function calcEntryTrigger({ direction, candle5m, atr5m, candle15m, atr15m, structRef, flowVeto, flowBoost, htfAligned, liqVeto = false }) {
  if (!isTriggerCandle(candle5m, direction, atr5m)) return { status: 'none' };
  if (flowVeto || liqVeto) {
    const vetoSource = flowVeto && liqVeto ? 'both' : flowVeto ? 'flow' : 'liq';
    return { status: 'veto', triggerClose: candle5m.close, structRef, vetoSource };
  }
  if (isTooExtended(candle5m.close, structRef, atr5m)) {
    return { status: 'missed', triggerClose: candle5m.close, structRef };
  }
  const confirmation15m = !contradicts15m(candle15m, direction, atr15m);
  const score = 2 + (confirmation15m ? 1 : 0) + (flowBoost ? 1 : 0) + (htfAligned ? 1 : 0);
  return { status: 'entry', score, confirmation15m, flowBoost, htfAligned, triggerClose: candle5m.close, structRef };
}

// ═══ ENTRY ENGINE - TELEMETRY (диагностика, НЕ променя ENTRY логиката) ═════════
// Записва структурирани данни за всяко ENTRY CONFIRMED/MISSED/VETO събитие,
// плюс outcome на НЯКОЛКО хоризонта (+5м/+15м/+30м/+60м, виж
// buildPendingOutcomeHorizons/resolvePendingOutcomeHorizons по-долу) - изцяло
// observability слой, не участва в score/gate решенията по-горе. Собствен KV
// namespace (telemetry:), не се чете обратно от ENTRY логиката.
//
// Диагностичен въпрос: двата SETUP режима (MEAN REVERSION/TREND CONTINUATION)
// може да имат различен "правилен" outcome прозорец - +15м може да пасва на
// единия, но да е твърде рано/късно за другия. Всичките 4 хоризонта се смятат
// от ЕДНА и съща вече изтеглена `price` (виж wiring-а в scanSymbolSignals) -
// БЕЗ никакви нови мрежови заявки, само по-нататъшно изчакване на съществуващия
// tick цикъл.
// PR #113-след (4h хоризонт, предпазлив първи стъпка - виж discussion-а: само
// 240, 1d (1440) се добавя по-късно след наблюдение на state размера) - виж
// бележката при state.pendingOutcomes в scanSymbolSignals за защо това НЕ е
// козметична промяна (pending записите вече стоят в state до 4ч вместо 1ч).
// VETO RETROSPECTIVE STAGE 2 (2026-11-26, одобрено от потребителя след Stage 1
// correlation анализа) - добавени 120 и 360 - нужни за VETO/CONFIRM/SOFTENED
// хоризонтното наблюдение. Споделена между ВСИЧКИ pending-outcome потребители
// (ENTRY telemetry, TAG OUTCOME TRACKER, TREND OBSERVATION TRACKER) - нулева
// допълнителна мрежова заявка (виж коментара по-горе - резолюцията пътува на
// гръба на вече изтеглената `price` на всеки tick), само по-дълго state
// задържане (до 6ч вместо 4ч) и малко по-голям KV JSON размер.
const OUTCOME_HORIZONS_MIN = [5, 15, 30, 60, 120, 240, 360];

// Изгражда "чакащите" хоризонти за един нов telemetry запис - чист pure
// helper, извикван веднъж при confirmed/missed решение (виж wiring-а).
function buildPendingOutcomeHorizons(recordAt) {
  const horizons = {};
  for (const m of OUTCOME_HORIZONS_MIN) horizons[`m${m}`] = { dueAt: recordAt + m * 60000, resolved: false };
  return horizons;
}

// Резолвира ГОТОВИТЕ (due) хоризонти на ЕДИН pending outcome запис спрямо
// текущата вече изтеглена `price` - връща { updates, allResolved }. Мутира
// pending.horizons[...].resolved на място (огледално на updateSwingStructure/
// markSetupFired другаде в този файл - установен прецедент за state мутация).
// `now` е explicit параметър (default Date.now()) единствено за да остане
// тестваема - реалният call site не подава нищо различно от текущото време.
// PR #103 - на всеки резолвнат хоризонт добавя и snapshot на running MFE/MAE
// (виж updateExcursion по-долу, който трябва да се извика ПРЕДИ тази функция
// на всеки tick) - "какъв е бил максималният favorable/adverse excursion ДО
// момента на този хоризонт". При ПОСЛЕДНия резолвнат хоризонт (allResolved)
// добавя и финалните timeToMfeMin/timeToMaeMin/maeBeforeMfePct/mfeBeforeMaePct.
function resolvePendingOutcomeHorizons(pending, price, now = Date.now()) {
  const updates = {};
  let allResolved = true;
  // Defensive guard - легаси pendingOutcomes записи отпреди `horizons` полето
  // (или всякакви други повредени/непълни записи) нямат pending.horizons и
  // преди тази проверка гърмяха с "Cannot convert undefined or null to
  // object" на Object.keys(undefined) - crash-ът се случваше ПРЕДИ
  // saveSymbolState() в scanSymbolSignals, затова state никога не се
  // записваше за целия tick (включително несвързани мутации по-рано в
  // същия tick, напр. TC ARMED reset) - виж discussion-а. Третираме такъв
  // запис като приключил (allResolved=true, updates={}), за да се
  // премахне от state.pendingOutcomes на следващия ред (stillPending),
  // вместо да блокира целия scan за символа безкрайно.
  if (!pending.horizons || typeof pending.horizons !== 'object') return { updates, allResolved };
  for (const field of Object.keys(pending.horizons)) {
    const h = pending.horizons[field];
    if (h.resolved) continue;
    if (now >= h.dueAt && price != null) {
      const suffix = field.slice(1);
      updates[`outcome${suffix}m`] = calcOutcomePct(pending.direction, pending.entryPrice, price);
      updates[`mfe${suffix}m`] = pending.mfePct ?? null;
      updates[`mae${suffix}m`] = pending.maePct ?? null;
      if (pending.atr5m > 0) {
        updates[`mfe${suffix}mAtr`] = pctExcursionToAtrRatio(pending.mfePct, pending.entryPrice, pending.atr5m);
        updates[`mae${suffix}mAtr`] = pctExcursionToAtrRatio(pending.maePct, pending.entryPrice, pending.atr5m);
      }
      h.resolved = true;
    } else {
      allResolved = false;
    }
  }
  if (allResolved) {
    updates.timeToMfeMin = (pending.entryAt != null && pending.mfeAt != null) ? (pending.mfeAt - pending.entryAt) / 60000 : null;
    updates.timeToMaeMin = (pending.entryAt != null && pending.maeAt != null) ? (pending.maeAt - pending.entryAt) / 60000 : null;
    updates.maeBeforeMfePct = pending.maeBeforeMfePct ?? null;
    updates.mfeBeforeMaePct = pending.mfeBeforeMaePct ?? null;
  }
  return { updates, allResolved };
}

function calcFlowState(flowVeto, flowBoost) {
  if (flowVeto) return 'opposing';
  if (flowBoost) return 'supportive';
  return 'neutral';
}

function buildTelemetryRecord({
  symbol, direction, decision, setupScore, setupBreakdown, armedAt, structRef,
  triggerClose, atr5m, triggerRange, confirmation15m, flowState,
  trapTier, trapDirection, flowWarmingTier, flowWarmingDirection, entryScore,
  setupMode, htfAligned, bothQuality,
  timeFromArmMin, pctMoveFromArm, atrMoveFromArm, setupAt,
  targetScore, targetTier, targetDirection,
  reArmCount, triggerSource, structuralReferenceAtArm, structRefUnchanged,
  liqConfirm, vetoSource, liqSoftVetoed,
  liqGravityTier, liqGravityDirection, liqGravityDistancePct, liqCascadeBuyUsd, liqCascadeSellUsd,
  htfTrend4h, priceSource, momentumAgreement,
}) {
  const chaseDistance = (structRef != null && triggerClose != null) ? Math.abs(triggerClose - structRef) : null;
  const chaseDistanceAtrRatio = (atr5m > 0 && chaseDistance != null) ? chaseDistance / atr5m : null;
  const entryQuality = classifyEntryQuality({ setupMode, chaseDistanceAtrRatio, htfAligned, confirmation15m });
  return {
    symbol, direction, decision, at: Date.now(),
    setupScore, setupBreakdown, armedAt,
    // OBSERVATION - директна lifecycle връзка към SETUP episode-а (виж
    // state.setup.at за MEAN REVERSION / state.trendArmed.setupAt за TREND
    // CONTINUATION - и двата вече съществуват като стабилен идентификатор,
    // непроменен през re-arm циклите на СЪЩИЯ directional episode - виж
    // markSetupFired/markTrendSetupFired по-горе). Само за FIRST vs RE-ENTRY
    // анализ - НЕ се чете обратно от SETUP/ARMED/ENTRY логиката. null-safe -
    // стари записи без него остават валидни, просто без episode linkage.
    setupAt: setupAt ?? null,
    episodeId: setupAt != null ? `${symbol}_${setupMode}_${direction}_${setupAt}` : null,
    structRef, triggerClose, atr5m,
    triggerRangeAtrRatio: (atr5m > 0 && triggerRange != null) ? triggerRange / atr5m : null,
    chaseDistance,
    chaseDistanceAtrRatio,
    confirmation15m: confirmation15m ?? null, flowState,
    trapTier: trapTier ?? 'none', trapDirection: trapDirection ?? null,
    flowWarmingTier: flowWarmingTier ?? 'none', flowWarmingDirection: flowWarmingDirection ?? null,
    entryScore: entryScore ?? null,
    // MEAN REVERSION (TARGET+VAH/VAL) vs TREND CONTINUATION (confident direction
    // majority) - виж calcSetupState/calcTrendContinuationSetupState по-горе.
    // Задължително подадено от call site-а (не се предполага default), за да не
    // се скрие случайно неправилна стойност.
    setupMode,
    // MOMENTUM AGREEMENT (2026-12-05, виж classifyMomentumAgreement по-горе) -
    // ЕДНА и съща, per-tick стойност за ОБА setupMode записа (сравнява MEAN
    // REVERSION SETUP посоката с Momentum/SIGNAL_WEIGHTS посоката - виж
    // call site-овете по-долу) - позволява retrospective сравнение на
    // ENTRY/MISSED/VETO изходи при 'aligned' срещу 'diverging' през вече
    // съществуващия Tag Outcome Tracker, БЕЗ нова telemetry инфраструктура.
    // Observability-only - НЕ участва в decision логиката по-горе.
    momentumAgreement: momentumAgreement ?? null,
    // HTF CONTEXT (Stage 3 trend4h/emaFilter alignment) - само за entryResult.
    // status==='entry' calcEntryTrigger връща htfAligned; за missed/veto няма
    // (никога не се изчислява confirmation15m score-а дотам) - оставаме null,
    // не се предполага false, за да различаваме "не се е стигнало до проверка"
    // от "проверено и НЕ съвпада".
    htfAligned: htfAligned ?? null,
    // BINANCE LIQUIDATION LIVE (виж liqConfirmStatus по-горе) - 'confirm' |
    // 'against' | 'neutral' | 'no_data' | null (LIQ_LIVE_ENABLED изключен -
    // не е изчислявано изобщо). Observability-only, за бъдеща калибрация
    // (виж доклада "Binance Liquidation Integration - Етап 2") - не участва
    // в decision/score логиката по-горе.
    liqConfirm: liqConfirm ?? null,
    // LIQ_CONTEXT_UNAVAILABLE (виж isLiqContextUnavailable по-горе) - true
    // само когато ЦЕЛИЯТ запис пада в потвърден relay-outage прозорец.
    // Observability-only, за статистическо разделяне - НЕ влияе на decision.
    liqContextUnavailable: isLiqContextUnavailable(Date.now()),
    // BINANCE LIQUIDATION LIVE - ЕТАП 3 (виж calcLiqVeto/calcEntryTrigger
    // по-горе) - 'flow' | 'liq' | 'both' | null, само когато decision='veto'.
    // Разграничава кой veto източник реално е спрял входа - за бъдещ анализ
    // на ефективността на новия Binance-базиран filter.
    vetoSource: vetoSource ?? null,
    // LIQ VETO СМЕКЧАВАНЕ (виж calcLiqVetoDetail по-горе) - true само когато
    // ENTRY-то е преминало ИМЕННО защото GRAVITY/watch veto-то е било
    // смекчено (не е хард veto инак) - за бъдещ анализ дали смекчаването
    // реално помага (сравнение срещу старото поведение чрез LIQ_SOFTENED лог).
    liqSoftVetoed: liqSoftVetoed === true,
    // ПАЗАРЕН РЕЖИМ CONTEXT (VETO RETROSPECTIVE, точка 4 от директивата от
    // 2026-11-26) - снимка на вече изчислените (в СЪЩИЯ тик, без нови заявки)
    // gravity/cascade стойности, ВИДИМИ до сега единствено в ефимерните
    // LIQ_VETO/LIQ_CONFIRM/LIQ_PASS/LIQ_SOFTENED console.log редове (виж
    // wiring-а по-долу) - никога персистирани в telemetry: записа. Чисто
    // observability, за бъдеща сегментация по режим - НЕ участва в
    // VETO/CONFIRM/score логиката. htfTrend4h - широк тренд контекст
    // ('bull'/'bear'/'neutral'), реюзва вече изчисления trend4h/emaFilter
    // (виж htfAligned по-горе), БЕЗ нова математика.
    liqGravityTier: liqGravityTier ?? 'none', liqGravityDirection: liqGravityDirection ?? null,
    liqGravityDistancePct: liqGravityDistancePct ?? null,
    liqCascadeBuyUsd: liqCascadeBuyUsd ?? null, liqCascadeSellUsd: liqCascadeSellUsd ?? null,
    htfTrend4h: htfTrend4h ?? null,
    outcome5m: null, outcome15m: null, outcome30m: null, outcome60m: null, outcome240m: null, // попълват се по-късно от resolvePendingOutcomeHorizons/wiring-а в scanSymbolSignals
    // PR #103 PATH DIAGNOSTICS (MFE/MAE) - попълват се по-късно от
    // updateExcursion/resolvePendingOutcomeHorizons, огледално на outcome{X}m.
    mfe5m: null, mae5m: null, mfe5mAtr: null, mae5mAtr: null,
    mfe15m: null, mae15m: null, mfe15mAtr: null, mae15mAtr: null,
    mfe30m: null, mae30m: null, mfe30mAtr: null, mae30mAtr: null,
    mfe60m: null, mae60m: null, mfe60mAtr: null, mae60mAtr: null,
    // 2ч хоризонт (VETO RETROSPECTIVE STAGE 2, 2026-11-26)
    outcome120m: null,
    mfe120m: null, mae120m: null, mfe120mAtr: null, mae120mAtr: null,
    // 4ч хоризонт (виж discussion-а - предпазлива първа стъпка, 1d остава за по-късно)
    mfe240m: null, mae240m: null, mfe240mAtr: null, mae240mAtr: null,
    // 6ч хоризонт (VETO RETROSPECTIVE STAGE 2, 2026-11-26) - съвпада с лаговете
    // от 2.5-4.5ч, установени в Stage 1 анализа за liq-базирани TC VETO.
    outcome360m: null,
    mfe360m: null, mae360m: null, mfe360mAtr: null, mae360mAtr: null,
    timeToMfeMin: null, timeToMaeMin: null, maeBeforeMfePct: null, mfeBeforeMaePct: null,
    // PR #104 - BOTH QUALITY (виж classifyBothQuality по-долу) - null освен
    // когато TC и MR произведат ENTRY В СЪЩИЯ tick ('normal'/'degraded').
    bothQuality: bothQuality ?? null,
    // OBSERVATION-ONLY ENTRY QUALITY SCORE (виж classifyEntryQuality по-долу) -
    // производно от вече изчислените по-горе chaseDistanceAtrRatio/htfAligned/
    // confirmation15m/setupMode. null само ако setupMode не е разпознат.
    entryQualityScore: entryQuality ? entryQuality.score : null,
    // liqSoftVetoed -> принудително 'D' (огледално на PR #119 D-tier WhatsApp
    // suppression по-долу) - "понижаване на confidence вместо твърд veto",
    // точно формулировката от доклада - сигналът влиза и се проследява
    // (telemetry/pending outcomes), но не стига до WhatsApp като силен сигнал.
    entryQualityTier: liqSoftVetoed === true ? 'D' : (entryQuality ? entryQuality.tier : null),
    // PR #105 - TC LIFECYCLE TELEMETRY (виж buildTcArmedResetRecord по-долу) -
    // само за TREND CONTINUATION call site-а (MR никога не ги подава, остават
    // null) - ARMED -> ENTRY EVALUATION latency/move контекст.
    timeFromArmMin: timeFromArmMin ?? null, pctMoveFromArm: pctMoveFromArm ?? null,
    atrMoveFromArm: atrMoveFromArm ?? null,
    // DIAGNOSTIC-ONLY (виж discussion-а: "TARGET SCORE в WhatsApp съобщение
    // същото ли е като ENTRY SCORE") - текущата TARGET (POC distance/strength,
    // виж calcTargetScore по-горе) стойност В МОМЕНТА на ENTRY evaluation-а
    // (СЪЩИЯ tick), за да проверим дали корелира с CONFIRMED резултатите.
    // НЕ се чете обратно от ENTRY ENGINE логиката - чисто наблюдение.
    targetScore: targetScore ?? null, targetTier: targetTier ?? null,
    targetDirection: targetDirection ?? null,
    // MR RE-ARM DIAGNOSTIC TELEMETRY (виж calcArmedTriggerSource/wiring-а в
    // scanSymbolSignals по-горе) - само за MEAN REVERSION call site-а (TC
    // никога не ги подава, остават null) - чисто observation за дали
    // многократните ENTRY в рамките на един episodeId са реално нова
    // структура или повторно прекосяване на статично ниво. НЕ влияят на
    // SETUP/ARMED/ENTRY/fire gate логиката никъде.
    reArmCount: reArmCount ?? null, triggerSource: triggerSource ?? null,
    structuralReferenceAtArm: structuralReferenceAtArm ?? null,
    structRefUnchanged: structRefUnchanged ?? null,
    // MEXC РЕЗЕРВЕН ИЗТОЧНИК (2026-11-28) - 'binance' (по подразбиране) |
    // 'mexc_futures' | 'mexc_spot', виж fetchAllKlinesForSymbol по-долу.
    // Observability-only - НЕ участва в ENTRY/VETO логиката, само за бъдеща
    // сегментация (дали сигнали върху MEXC-данни се държат различно).
    priceSource: priceSource ?? 'binance',
  };
}

// Outcome спрямо ПОСОКАТА: положителен % = цената се е движила В очакваната
// посока (SHORT -> надолу е "добър" outcome), огледално за LONG.
function calcOutcomePct(direction, entryPrice, laterPrice) {
  if (entryPrice == null || laterPrice == null || !(entryPrice > 0)) return null;
  const rawPct = (laterPrice - entryPrice) / entryPrice * 100;
  return direction === 'short' ? -rawPct : rawPct;
}

// PR #103 - PATH DIAGNOSTICS (MFE/MAE, diagnostic-only). Конвертира % excursion
// в ATR-нормализирано разстояние - реюзвано за mfe/mae{X}mAtr снапшотите.
function pctExcursionToAtrRatio(pct, entryPrice, atr) {
  if (pct == null || entryPrice == null || !(atr > 0)) return null;
  const priceDelta = Math.abs((pct / 100) * entryPrice);
  return priceDelta / atr;
}

// ═══ SIGNAL TAG OUTCOME TRACKER (наблюдателен, Етап 1, 2026-11-19) ══════════
// Отговаря на конкретния въпрос от discussion-а "FLUSH+DUMP SQUEEZE
// едновременно - две фази на едно движение, или просто противоречиви
// сигнали": за всеки ГЕНУИННО нов (newFired, виж wiring-а в
// scanSymbolSignals) сигнал от TAG_OUTCOME_TRACKED_TYPES по-долу, записва
// pending outcome запис (5/15/30/60/240м хоризонти + MFE/MAE) - СЪЩИЯТ,
// вече доказан механизъм като ENTRY ENGINE телеметрията по-горе
// (buildPendingOutcomeHorizons/resolvePendingOutcomeHorizons/updateExcursion),
// само приложен към "суровите" market-signal тагове вместо към SETUP/ARMED/
// ENTRY епизодите. Изцяло observability - НЕ participва в longScore/
// shortScore/WhatsApp съобщението, никога не блокира нищо съществуващо.
// Нарочно само шепа типове (не всичките 20+ тага), за да остане KV обемът
// малък, докато не докажем реалната диагностична стойност - виж списъка на
// явно обсъдените припокривания (FLUSH/BLOWOFF/SQUEEZE/DUMP SQUEEZE) плюс
// MM/MM x25/IMPULSE+ATR (вторият, по-малко спешен случай от discussion-а).
// РАЗШИРЕНО (CAPITULATION upgrade, 29.11) - добавени base/distribution/shift/
// shiftDown/impulse: точно флагманските "ДЪНО"/"ВРЪХ" реверсивни сигнали от
// CAPITULATION таба (BASE/DISTRIBUTION получават видим бадж за силата на
// дивергенцията им на дашборда) никога не са имали реална outcome проверка -
// wiring-ът по-долу е напълно генеричен спрямо типа, затова това е чисто
// адитивно разширение, нулев риск за ENTRY/VETO.
const TAG_OUTCOME_TRACKED_TYPES = new Set(['flush', 'blowoff', 'squeeze', 'dumpSqueeze', 'mm', 'mmX25', 'impulseAtr', 'base', 'distribution', 'shift', 'shiftDown', 'impulse']);
// 'reload' НЕ е в тоя Set - RELOAD (IDEA 06) не минава през generic fired/
// newFired цикъла по-долу (own state machine, виж state.reloadWindow), затова
// се регистрира РЪЧНО на собственото си място (виж "RELOAD OUTCOME TRACKING"
// коментара при reloadFired по-долу), реюзвайки СЪЩИТЕ buildTagOutcomeRecord/
// appendTagOutcomeTypeIndex/pendingTagOutcomes - добавянето му тук не би
// направило нищо (Set-ът гейтва само generic цикъла), само би подвело бъдещ
// читател.
// concurrentTypes - ВСИЧКИ останали newFired типове (от произволен тип, не
// само от TAG_OUTCOME_TRACKED_TYPES) в СЪЩИЯ тик за тази монета, независимо
// от посока - именно тук се вижда дали FLUSH и DUMP SQUEEZE реално се
// задействат едновременно на практика (виж buildTagCoFireCounts по-долу),
// а не само теоретично от условията им.
// `magnitude` (т.4 от директивата, 2026-11-26 - impulseAtr/mmX25 магнитуд-
// телеметрия) - СТОЙНОСТТА В МОМЕНТА НА ЗАДЕЙСТВАНЕТО (impulseAtr.atrPct /
// x25.emaDistancePct, виж calcImpulseAtrSignal/calcMMx25Entry по-горе),
// подадена директно от sig обекта в wiring-а по-долу - НЕ преизчислена
// по-късно (при резолюция на хоризонтите), за да отразява точно условията
// при самото фалиране. null за типове без established магнитуд метрика
// (flush/blowoff/squeeze/dumpSqueeze/mm) - не измисляме нова само за тях.
function buildTagOutcomeRecord({ symbol, type, direction, at, price, concurrentTypes, magnitude }) {
  return {
    symbol, type, direction, at: at ?? Date.now(), entryPrice: price ?? null,
    concurrentTypes: concurrentTypes ?? [], magnitude: magnitude ?? null,
    outcome5m: null, outcome15m: null, outcome30m: null, outcome60m: null, outcome120m: null, outcome240m: null, outcome360m: null,
    mfe5m: null, mae5m: null, mfe5mAtr: null, mae5mAtr: null,
    mfe15m: null, mae15m: null, mfe15mAtr: null, mae15mAtr: null,
    mfe30m: null, mae30m: null, mfe30mAtr: null, mae30mAtr: null,
    mfe60m: null, mae60m: null, mfe60mAtr: null, mae60mAtr: null,
    mfe120m: null, mae120m: null, mfe120mAtr: null, mae120mAtr: null,
    mfe240m: null, mae240m: null, mfe240mAtr: null, mae240mAtr: null,
    mfe360m: null, mae360m: null, mfe360mAtr: null, mae360mAtr: null,
    timeToMfeMin: null, timeToMaeMin: null, maeBeforeMfePct: null, mfeBeforeMaePct: null,
  };
}

// TYPE INDEX (2026-12-03, собственик одобри след находката с /mr-episodes
// truncation бъга - виж mrsymidx/appendMrEpisodeSymbolIndex по-горе за
// идентичния прецедент). `/tag-outcome-diagnostics?type=X` скенираше
// "tagoutcome:" (всички символи заедно) през listKvKeysWithTruncation
// (MAX_KEYS_SCANNED=500), после филтрираше по type В ПАМЕТТА - при реално
// 2118+ записа (над 500) конкретен type може изцяло да падне извън
// лексикографски-първите 500 сканирани ключа -> грешно нисък/нулев брой,
// точно същия бъг клас като CKB/GRVT/VANA случая. Отделен `tagoutcometypeidx:
// {type}` индекс (различен префикс - НЕ се засича от самото сканиране на
// "tagoutcome:") решава това за filtered заявките; no-filter клона остава
// непипнат (същия "list everything" tradeoff, приет вече за /mr-episodes).
const TAG_OUTCOME_TYPE_INDEX_MAX = 20000; // достатъчно щедро за години растеж - само низове-ключове, не цели записи
// READ-CAP (2026-12-03, открито при живо изпълнение - mmX25/impulseAtr имат
// хиляди записи, timeout при опит да се .get() всеки един в едно извикване).
// Съхранeният индекс остава щедър (TAG_OUTCOME_TYPE_INDEX_MAX), но ЧЕТЕНЕТО
// за диагностика взима само последните TAG_OUTCOME_TYPE_READ_MAX (най-
// пресни - индексът расте chronologically, append на края) - честен,
// детерминиран срез по време, НЕ произволна лексикографска извадка като
// старият бъг.
const TAG_OUTCOME_TYPE_READ_MAX = 2000;
function tagOutcomeTypeIndexKey(type) {
  return `tagoutcometypeidx:${type}`;
}
async function appendTagOutcomeTypeIndex(env, type, tagOutcomeKey) {
  if (!env.ALERT_STATE || !type || !tagOutcomeKey) return;
  const key = tagOutcomeTypeIndexKey(type);
  const raw = await env.ALERT_STATE.get(key);
  let keys = raw ? JSON.parse(raw) : [];
  if (keys.includes(tagOutcomeKey)) return;
  keys.push(tagOutcomeKey);
  if (keys.length > TAG_OUTCOME_TYPE_INDEX_MAX) keys = keys.slice(keys.length - TAG_OUTCOME_TYPE_INDEX_MAX);
  await env.ALERT_STATE.put(key, JSON.stringify(keys));
}
async function loadTagOutcomeRecordsByType(env, type, maxRecords = TAG_OUTCOME_TYPE_READ_MAX) {
  if (!env.ALERT_STATE || !type) return { records: [], truncated: false, totalIndexed: 0 };
  const raw = await env.ALERT_STATE.get(tagOutcomeTypeIndexKey(type));
  const allKeys = raw ? JSON.parse(raw) : [];
  const truncated = allKeys.length > maxRecords;
  const keys = truncated ? allKeys.slice(allKeys.length - maxRecords) : allKeys;
  // CONCURRENCY FIX (2026-12-04) - виж loadRotationEventsFromIndex по-горе и
  // fetchKeysBatched по-долу - живо потвърдено (mmX25 заявка отне 246с
  // секвенциално, вместо секунди батчвано).
  const raws = await fetchKeysBatched(env, keys);
  const records = [];
  for (const raw2 of raws) {
    if (!raw2) continue;
    try { records.push(JSON.parse(raw2)); } catch (e) { /* damaged record - skip */ }
  }
  return { records, truncated, totalIndexed: allKeys.length };
}

// ═══ PR #105 - TC LIFECYCLE TELEMETRY (diagnostic-only) ═══════════════════════
// Отговаря на въпроса "КЪДЕ се губят TC сигналите между SETUP -> ARMED ->
// ENTRY?" (виж discussion-а за BTC 05:40/05:45 повторно ARMED). Само
// TREND CONTINUATION - НЕ пипа MEAN REVERSION, НЕ пипа execution логиката
// (calcTrendContinuationSetupState/calcArmedTrigger/calcEntryTrigger остават
// байт-идентични - виж wiring-а в scanSymbolSignals). Собствен KV namespace
// (tclifecycle:), никога не се чете обратно от ARMED/ENTRY логиката - чист
// append-only recorder.
// `at` параметър (PR #141 review fix - TIMESTAMP IDENTITY): по подразбиране
// Date.now() (стар behavior, запазен за backward compatibility), но
// caller-ът в scanSymbolSignals подава ИЗРИЧНО state.trendSetup.at/
// state.trendArmed.at - СЪЩАТА стойност, вече записана в state обекта
// секунди по-рано в тоя тик - вместо да позволи тук да се извика ВТОРИ,
// независим Date.now(). Преди фикса двете извиквания (едно в
// markTrendSetupFired/ARMED assignment-а, едно тук) можеха теоретично да
// върнат различни milliseconds, което чупеше identity-matching-а в новите
// conversion/diagnostic функции по-долу (виж tcSetupKey/tcArmedKey). Нулева
// промяна в кога реално се случва SETUP/ARMED решението - само ГАРАНТИРА,
// че lifecycle записът и state обектът записват ЕДНА И СЪЩА стойност.
function buildTcSetupCreatedRecord({ symbol, direction, price, setupScore, confidenceMajority, at }) {
  return {
    kind: 'setup_created', symbol, direction, at: at ?? Date.now(),
    price: price ?? null, setupScore: setupScore ?? null,
    confidenceMajority: confidenceMajority ?? null,
  };
}
function buildTcArmedCreatedRecord({ symbol, direction, priceAtArm, structuralReference, atrAtArm, setupAt, at }) {
  return {
    kind: 'armed_created', symbol, direction, at: at ?? Date.now(),
    priceAtArm: priceAtArm ?? null, structuralReference: structuralReference ?? null,
    atrAtArm: (atrAtArm > 0) ? atrAtArm : null, setupAt: setupAt ?? null,
  };
}
// reason: 'confidence_lost'|'direction_changed'|'expired_6h'|'entry_confirmed'|
// 'entry_missed' - виж discussion-а защо точно тия 5 (единствените реални
// клонове, при които state.trendArmed се нулира в кода). pctMoveFromArm/
// atrMoveFromArm реюзват СЪЩАТА calcOutcomePct/pctExcursionToAtrRatio формула
// като MFE/MAE (PR #103) - без нова математика. `at` опционален параметър
// (symmetric с SETUP/ARMED builders по-горе, за тестируемост) - armed_reset
// събитието е сам по себе си "моментът на reset", няма по-ранен canonical
// state timestamp, с който да се синхронизира, затова Date.now() тук остава
// коректен fallback, не bug.
function buildTcArmedResetRecord({ symbol, direction, armedAt, priceAtArm, reason, price, atrAtArm, at }) {
  const resolvedAt = at ?? Date.now();
  const armedDurationMin = (armedAt != null) ? (resolvedAt - armedAt) / 60000 : null;
  const pctMoveFromArm = calcOutcomePct(direction, priceAtArm, price);
  const atrMoveFromArm = pctExcursionToAtrRatio(pctMoveFromArm, priceAtArm, atrAtArm);
  return {
    kind: 'armed_reset', symbol, direction, at: resolvedAt, armedAt: armedAt ?? null, reason,
    price: price ?? null, armedDurationMin, pctMoveFromArm, atrMoveFromArm,
  };
}

// ═══ MR LIFECYCLE TELEMETRY (2026-11-26, VETO RETROSPECTIVE STAGE 1 директива)
// ═══════════════════════════════════════════════════════════════════════════
// Byte-идентичен подход на PR #105 TC LIFECYCLE TELEMETRY по-горе
// (buildTcSetupCreatedRecord/buildTcArmedCreatedRecord/buildTcArmedResetRecord),
// приложен към MEAN REVERSION (state.setup/state.armed) вместо TREND
// CONTINUATION (state.trendSetup/state.trendArmed). Затваря установения blind
// spot от Stage 1 VETO correlation анализа: MR нямаше SETUP/ARMED-ниво записи
// за епизоди, които никога не достигат decision (confirmed/missed/veto) -
// само TC имаше tclifecycle:, затова MR-опозиционната корелация в Stage 1 беше
// практически невидима (near-0% "никога не реагира" - артефакт на липсващи
// данни, не реална находка). Собствен KV namespace (mrlifecycle:), diagnostic-
// only - никога не се чете обратно от SETUP/ARMED/ENTRY логиката никъде, не
// променя праговете/scoring/VETO решенията на MEAN REVERSION механизма.
// setupScore тук идва от calcSetupState (TARGET+VAH/VAL base), НЯМА TC-ов
// confidenceMajority еквивалент - MR няма "confidence" концепция.
function buildMrSetupCreatedRecord({ symbol, direction, price, setupScore, at }) {
  return {
    kind: 'setup_created', symbol, direction, at: at ?? Date.now(),
    price: price ?? null, setupScore: setupScore ?? null,
  };
}
function buildMrArmedCreatedRecord({ symbol, direction, priceAtArm, structuralReference, atrAtArm, setupAt, at }) {
  return {
    kind: 'armed_created', symbol, direction, at: at ?? Date.now(),
    priceAtArm: priceAtArm ?? null, structuralReference: structuralReference ?? null,
    atrAtArm: (atrAtArm > 0) ? atrAtArm : null, setupAt: setupAt ?? null,
  };
}
// reason: 'setup_lost'|'direction_changed'|'expired_6h'|'entry_confirmed'|
// 'entry_missed' - огледално на buildTcArmedResetRecord по-горе, с ЕДИНСТВЕНА
// разлика: 'confidence_lost' (TC, computeDirectionConfidence) -> 'setup_lost'
// (MR, TARGET+VAH/VAL условието вече не е изпълнено) - различен механизъм,
// същата семантика ("driver-ът изчезна").
function buildMrArmedResetRecord({ symbol, direction, armedAt, priceAtArm, reason, price, atrAtArm, at }) {
  const resolvedAt = at ?? Date.now();
  const armedDurationMin = (armedAt != null) ? (resolvedAt - armedAt) / 60000 : null;
  const pctMoveFromArm = calcOutcomePct(direction, priceAtArm, price);
  const atrMoveFromArm = pctExcursionToAtrRatio(pctMoveFromArm, priceAtArm, atrAtArm);
  return {
    kind: 'armed_reset', symbol, direction, at: resolvedAt, armedAt: armedAt ?? null, reason,
    price: price ?? null, armedDurationMin, pctMoveFromArm, atrMoveFromArm,
  };
}

// Актуализира running MFE/MAE на ЕДИН pending outcome, използвайки вече
// изтеглената последна затворена 5м свещ (candle.high/candle.low) - БЕЗ нова
// мрежова заявка (виж wiring-а в scanSymbolSignals - reuse-ва c5Closed, което
// вече е изтеглено за ATR/структура по-горе в същия tick). Direction-aware:
// LONG използва candle.high за favorable/candle.low за adverse (обратно за
// SHORT) - реюзва СЪЩАТА calcOutcomePct формула, само върху high/low вместо
// единична price точка. Мутира pending на място (established прецедент - виж
// resolvePendingOutcomeHorizons/updateSwingStructure другаде в тоя файл).
// mfePct/maePct тръгват от 0 ("никакво движение все още"), НЕ от -Infinity -
// ако цената никога не тръгне в дадена посока, съответната excursion остава 0,
// не null. maeBeforeMfePct/mfeBeforeMaePct (RETRACE BEFORE MOVE, PR #103 т.3)
// пазят СУРОВАТА стойност на "другата" excursion В МОМЕНТА на всеки нов
// екстремум - без нов threshold, само наблюдение.
// VETO RETROSPECTIVE STAGE 2, т.2 (2026-11-26) - приема МАСИВ от затворени
// свещи (не една единствена), за да остане коректна при прекъсване/забавяне
// на скан цикъла: ако даден tick пропусне няколко 5м свещи (напр. Cloudflare
// invocation забавяне/грешка - виж "whatsAppChain" инцидента по-долу в
// scheduled()), преди фикса само ПОСЛЕДНАТА свещ се проверяваше за excursion -
// екстремумите в пропуснатите междинни свещи се губеха завинаги за MFE/MAE,
// въпреки че самите свещи си стоят напълно налични (c5Closed носи 200 свещи
// назад, ~16.7ч - далеко над дори новия 360мин/6ч хоризонт). `lastExcursionCandleTime`
// (persisted на pending обекта) пази cursor-а - всеки извикване обработва
// само свещите СЛЕД него (или след entryAt при първо извикване), без да
// преизчислява вече обходени - нулева допълнителна мрежова заявка, само
// честен обход на вече изтегленото.
function updateExcursion(pending, candles, now = Date.now()) {
  const list = Array.isArray(candles) ? candles : (candles ? [candles] : []);
  if (!list.length || pending.entryPrice == null) return;
  if (pending.mfePct == null) pending.mfePct = 0;
  if (pending.maePct == null) pending.maePct = 0;
  const sinceTime = pending.lastExcursionCandleTime ?? (pending.entryAt != null ? pending.entryAt - 1 : -Infinity);
  for (const candle of list) {
    if (!candle || candle.high == null || candle.low == null) continue;
    if (candle.openTime != null && candle.openTime <= sinceTime) continue; // вече обходена/преди entry
    const at = candle.openTime ?? now;
    const favorablePrice = pending.direction === 'short' ? candle.low : candle.high;
    const adversePrice = pending.direction === 'short' ? candle.high : candle.low;
    const favorablePct = calcOutcomePct(pending.direction, pending.entryPrice, favorablePrice);
    const adversePct = calcOutcomePct(pending.direction, pending.entryPrice, adversePrice);
    if (favorablePct != null && favorablePct > pending.mfePct) {
      pending.mfePct = favorablePct;
      pending.mfeAt = at;
      pending.maeBeforeMfePct = pending.maePct;
      // bestPrice (2026-12-11, т.5 follow-up) - АБСОЛЮТНАТА цена зад mfePct,
      // чисто добавъчно поле (нулева промяна за никой съществуващ caller,
      // които не го четат) - позволява caller-и (виж classifyMrPathStatus)
      // да сравнят директно срещу абсолютни SL/TP/invalidation нива, без да
      // обръщат calcOutcomePct формулата.
      pending.bestPrice = favorablePrice;
    }
    if (adversePct != null && adversePct < pending.maePct) {
      pending.maePct = adversePct;
      pending.maeAt = at;
      pending.mfeBeforeMaePct = pending.mfePct;
      pending.worstPrice = adversePrice;
    }
    if (candle.openTime != null) pending.lastExcursionCandleTime = candle.openTime;
  }
}

// Агрегира вече заредени/филтрирани telemetry записи (чисто in-memory, БЕЗ
// KV достъп тук - виж /telemetry ендпойнта в fetch() handler-а по-долу) -
// брой по decision/symbol/direction, среден ENTRY SCORE, среден
// chaseDistance/ATR, outcome статистика (win rate = дял записи с
// положителен outcome15m).
// Помощен агрегатор за "decision бройки + outcome статистика" по произволен
// ключ (entryScore/confirmation15m/flowState) - огледално на основната outcome
// логика в buildTelemetrySummary, само parametrized по bucket key, за да не се
// дублира изчислението на win rate/avgOutcomePct на 3 места.
function makeOutcomeBucket() {
  // softened (2026-12-04) - ВИНАГИ подмножество на confirmed (виж
  // calcLiqVetoDetail - SOFTENED никога не е собствена decision стойност),
  // пазен отделно само за да се вижда "колко от confirmed са благодарение
  // на смекчено veto", без да пипа confirmed самото броене.
  return { confirmed: 0, missed: 0, veto: 0, softened: 0, outcome: { count: 0, avgOutcomePct: null, winRatePct: null }, _sum: 0, _count: 0, _wins: 0 };
}
function addToOutcomeBucket(bucket, r) {
  if (r.decision === 'confirmed' || r.decision === 'missed' || r.decision === 'veto') bucket[r.decision]++;
  if (r.decision === 'confirmed' && r.liqSoftVetoed === true) bucket.softened++;
  if (r.outcome15m != null) {
    bucket._sum += r.outcome15m; bucket._count++;
    if (r.outcome15m > 0) bucket._wins++;
  }
}
function finalizeOutcomeBucket(bucket) {
  if (bucket._count) {
    bucket.outcome.count = bucket._count;
    bucket.outcome.avgOutcomePct = bucket._sum / bucket._count;
    bucket.outcome.winRatePct = (bucket._wins / bucket._count) * 100;
  }
  delete bucket._sum; delete bucket._count; delete bucket._wins;
  return bucket;
}

// Diagnostic-only разширение (виж discussion за 100% SHORT bias/-0.071% avg
// outcome) - breakdown по entryScore/confirmation15m/flowState, за да
// локализираме ОТКЪДЕ идва bias-ът, БЕЗ да пипаме ENTRY ENGINE механиката.
// Чисто observability, наблюдение над вече записаните полета - никакви нови
// KV четения тук (виж /telemetry ендпойнта, records вече е зареден там).
// Общ pure builder за "breakdown по произволен ключ" (виж byEntryScore/
// byFlowState по-горе - вече установен образец) - keyFn(record) връща bucket
// ключ (string) или null/undefined за "пропусни записа". allowedKeys предварително
// инициализира тези бъкети дори при 0 записи (за да не липсват от JSON
// отговора), но keyFn може да върне и НЕсписъчен (динамичен) ключ - напр.
// setupScore стойностите.
function buildKeyedOutcomeBreakdown(records, keyFn, allowedKeys = []) {
  const out = {};
  for (const k of allowedKeys) out[k] = makeOutcomeBucket();
  for (const r of records) {
    const k = keyFn(r);
    if (k == null) continue;
    if (!out[k]) out[k] = makeOutcomeBucket();
    addToOutcomeBucket(out[k], r);
  }
  for (const k of Object.keys(out)) finalizeOutcomeBucket(out[k]);
  return out;
}
function directionKey(r) { return (r.direction === 'long' || r.direction === 'short') ? r.direction : null; }
function symbolKey(r) { return r.symbol || null; }
function setupScoreKey(r) { return r.setupScore != null ? String(r.setupScore) : null; }
function confirmation15mKey(r) { return (r.confirmation15m === true || r.confirmation15m === false) ? String(r.confirmation15m) : null; }
// 'none' покрива и исторически записи отпреди добавянето на htfAligned полето
// (винаги undefined за тях) - "не сме проверили", различно от "проверено и не съвпада".
function htfAlignedKey(r) { return r.htfAligned === true ? 'aligned' : r.htfAligned === false ? 'notAligned' : 'none'; }
function setupModeKey(r) { return (r.setupMode === 'mean_reversion' || r.setupMode === 'trend_continuation') ? r.setupMode : null; }
// DIAGNOSTIC-ONLY (виж discussion-а: TARGET SCORE/tier от calcTargetScore,
// записан В МОМЕНТА на ENTRY evaluation-а - проверка дали корелира с
// CONFIRMED резултатите, преди евентуално да се ползва в ENTRY логиката).
function targetTierKey(r) { return (r.targetTier === 'none' || r.targetTier === 'watch' || r.targetTier === 'strong') ? r.targetTier : null; }
// PR #102 т.1 - entryScore (ENTRY TRIGGER-ово качество) е ОТДЕЛНО поле от
// setupScore (SETUP-ово качество) - вече съществуващият setupScoreKey не го
// покрива. Липсващ entryScore (missed/veto нямат) -> null, пропуска се.
function entryScoreKey(r) { return r.entryScore != null ? String(r.entryScore) : null; }
// Естествено срещащи се TRAP/AUCTION/MIGRATION комбинации (виж заявката т.1) -
// НЕ предварително изброени (за разлика от allowedKeys другаде) - само реално
// съществуващите комбинации се появяват като ключове, останалите просто липсват.
function setupBreakdownComboKey(r) {
  const b = r.setupBreakdown;
  if (!b || typeof b !== 'object') return null;
  const parts = [];
  if (b.trap) parts.push('trap');
  if (b.auction) parts.push('auction');
  if (b.migration) parts.push('migration');
  return parts.length ? parts.join('+') : 'base_only';
}
// CHASE_MAX_ATR_MULTIPLE (вече съществуващ Stage 3 chase-protection праг) се
// реюзва тук САМО като описателна bucket граница - диагностика, не нов gate.
function chaseDistanceBucketKey(r) {
  const ratio = r.chaseDistanceAtrRatio;
  if (ratio == null) return null;
  if (ratio < 0.5) return 'lt0_5';
  if (ratio < 1.0) return 'from0_5to1';
  if (ratio < CHASE_MAX_ATR_MULTIPLE) return 'from1to1_5';
  return 'gte1_5';
}
// PR #104 - BOTH QUALITY (виж classifyBothQuality по-горе) - null за записи,
// които не са част от same-tick BOTH ENTRY ('normal'/'degraded' само тогава).
function bothQualityKey(r) { return (r.bothQuality === 'normal' || r.bothQuality === 'degraded') ? r.bothQuality : null; }
// OBSERVATION-ONLY ENTRY QUALITY (виж classifyEntryQuality по-долу) - null,
// само ако setupMode не е разпознат (никога не би трябвало да се случи).
function entryQualityTierKey(r) { return r.entryQualityTier ?? null; }
// Диагностичен въпрос: "confirmation15m=false бие true - навсякъде ли, или
// само при конкретна комбинация?" - добавя 4-те разреза directly ВЪТРЕ в
// вече изчисления true/false бъкет (мутира на място).
function attachConfirmation15mCrossBreakdowns(bucket, records) {
  bucket.bySetupMode = buildKeyedOutcomeBreakdown(records, setupModeKey, ['mean_reversion', 'trend_continuation']);
  bucket.byDirection = buildKeyedOutcomeBreakdown(records, directionKey, ['long', 'short']);
  bucket.bySetupScore = buildKeyedOutcomeBreakdown(records, setupScoreKey);
  bucket.byHtfAligned = buildKeyedOutcomeBreakdown(records, htfAlignedKey, ['aligned', 'notAligned', 'none']);
  return bucket;
}
// Диагностичен въпрос: "HTF alignment ефектът (виж byHtfAligned по-горе,
// обратен по посока между MR и TC) стабилен ли е по символ, или е noise от
// 1-2 символа?" - вложено bySymbol ВЪТРЕ във вече изчисления aligned/
// notAligned/none бъкет (мутира на място, огледално на
// attachConfirmation15mCrossBreakdowns по-горе).
function attachHtfAlignedSymbolBreakdown(htfAlignedBucket, records) {
  for (const key of Object.keys(htfAlignedBucket)) {
    const groupRecords = records.filter((r) => htfAlignedKey(r) === key);
    htfAlignedBucket[key].bySymbol = buildKeyedOutcomeBreakdown(groupRecords, symbolKey);
  }
  return htfAlignedBucket;
}
// Диагностичен breakdown СПЕЦИФИЧНО за TREND CONTINUATION (и огледално MEAN
// REVERSION, за симетрия) - direction/quality/confirmation15m/HTF/chase-distance,
// всичко вече записано в telemetry записите, БЕЗ нов fetch.
function attachSetupModeCrossBreakdowns(bucket, records) {
  bucket.byDirection = buildKeyedOutcomeBreakdown(records, directionKey, ['long', 'short']);
  bucket.bySetupScore = buildKeyedOutcomeBreakdown(records, setupScoreKey);
  bucket.byConfirmation15m = buildKeyedOutcomeBreakdown(records, confirmation15mKey, ['true', 'false']);
  bucket.byHtfAligned = buildKeyedOutcomeBreakdown(records, htfAlignedKey, ['aligned', 'notAligned', 'none']);
  attachHtfAlignedSymbolBreakdown(bucket.byHtfAligned, records);
  bucket.byChaseDistanceBucket = buildKeyedOutcomeBreakdown(records, chaseDistanceBucketKey, ['lt0_5', 'from0_5to1', 'from1to1_5', 'gte1_5']);
  return bucket;
}
// PR #101 т.4 - двойно вложен cross-breakdown (setupMode вече филтрирано от
// call site-а по-долу) - outerKeyFn/innerKeyFn реюзват вече съществуващите
// confirmation15mKey/htfAlignedKey. Диагностичен въпрос: "apparent
// confirmation15m ефектът composition bias ли е от HTF (или обратно)?"
function buildDoubleNestedBreakdown(records, outerKeyFn, outerKeys, innerKeyFn, innerKeys) {
  const out = {};
  for (const ok of outerKeys) out[ok] = buildKeyedOutcomeBreakdown(records.filter((r) => outerKeyFn(r) === ok), innerKeyFn, innerKeys);
  return out;
}

// avg/win-rate за произволно outcome поле (outcome5m/15m/30m/60m) - реюзвано
// за outcomeByHorizon по-долу, за да не дублираме 4 пъти същото броене.
function buildOutcomeStatsForField(records, field) {
  let sum = 0, count = 0, wins = 0;
  for (const r of records) {
    const v = r[field];
    if (v != null) { sum += v; count++; if (v > 0) wins++; }
  }
  return { count, avgOutcomePct: count ? sum / count : null, winRatePct: count ? (wins / count) * 100 : null };
}

// PR #102 т.1 - групира records по keyFn, после смята count/avgOutcomePct/
// winRatePct на всеки хоризонт (m5/15/30/60) за всяка група - общ builder,
// реюзван от всички измерения на ENTRY SCORE DECOMPOSITION по-долу.
function buildFieldHorizonBreakdown(records, keyFn) {
  const groups = {};
  for (const r of records) {
    const k = keyFn(r);
    if (k == null) continue;
    if (!groups[k]) groups[k] = [];
    groups[k].push(r);
  }
  const out = {};
  for (const k of Object.keys(groups)) {
    out[k] = {};
    for (const m of OUTCOME_HORIZONS_MIN) out[k][`m${m}`] = buildOutcomeStatsForField(groups[k], `outcome${m}m`);
  }
  return out;
}

// SIGNAL TAG OUTCOME TRACKER - диагностични агрегатори (виж
// buildTagOutcomeRecord по-горе). tagTypeKey/tagSoloKey реюзват
// buildFieldHorizonBreakdown директно (без нова аритметика) - keyFn-овете
// са единствената разлика спрямо ENTRY SCORE DECOMPOSITION по-горе.
function tagTypeKey(r) { return r.type ?? null; }
function tagSoloKey(r) { return (r.concurrentTypes && r.concurrentTypes.length) ? 'coFired' : 'solo'; }
// За всеки тип - отделна solo/coFired разбивка (виж discussion-а: "FLUSH сам
// срещу FLUSH+DUMP SQUEEZE заедно - реално различен forward outcome ли
// имат"). Филтрираме, после пак пускаме buildFieldHorizonBreakdown с keyFn,
// който връща константа - реюзва СЪЩАТА count/avgOutcomePct/winRatePct
// аритметика, не дублира ръчно броене.
function buildTagOutcomeTypeSoloBreakdown(records) {
  const types = [...new Set(records.map(r => r.type).filter(Boolean))];
  const out = {};
  for (const t of types) {
    const forType = records.filter(r => r.type === t);
    out[t] = {
      solo: buildFieldHorizonBreakdown(forType.filter(r => tagSoloKey(r) === 'solo'), () => 'all').all
        ?? { m5: { count: 0, avgOutcomePct: null, winRatePct: null }, m15: { count: 0, avgOutcomePct: null, winRatePct: null }, m30: { count: 0, avgOutcomePct: null, winRatePct: null }, m60: { count: 0, avgOutcomePct: null, winRatePct: null }, m240: { count: 0, avgOutcomePct: null, winRatePct: null } },
      coFired: buildFieldHorizonBreakdown(forType.filter(r => tagSoloKey(r) === 'coFired'), () => 'all').all
        ?? { m5: { count: 0, avgOutcomePct: null, winRatePct: null }, m15: { count: 0, avgOutcomePct: null, winRatePct: null }, m30: { count: 0, avgOutcomePct: null, winRatePct: null }, m60: { count: 0, avgOutcomePct: null, winRatePct: null }, m240: { count: 0, avgOutcomePct: null, winRatePct: null } },
    };
  }
  return out;
}
// Чиста честотна таблица "type+concurrentType -> колко пъти реално се е
// случило заедно" - отговаря директно на "теоретично се припокриват, но
// колко често реално" без да чакаме достатъчно outcome данни за статистика.
function buildTagCoFireCounts(records) {
  const counts = {};
  for (const r of records) {
    if (!r.concurrentTypes || !r.concurrentTypes.length) continue;
    for (const other of r.concurrentTypes) {
      const key = `${r.type}+${other}`;
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  return counts;
}
function buildTagOutcomeSummary(records) {
  return {
    byType: buildFieldHorizonBreakdown(records, tagTypeKey),
    bySolo: buildFieldHorizonBreakdown(records, tagSoloKey),
    byTypeSolo: buildTagOutcomeTypeSoloBreakdown(records),
    coFireCounts: buildTagCoFireCounts(records),
  };
}

// ═══ TREND BALANCE OBSERVATION TRACKER (наблюдателен, Етап 2, 2026-11-20) ═══
// Отговаря на discussion-а "EVAA - POC сочи SHORT, но трендът сочи LONG":
// ⚖️ ТРЕНД БАЛАНС/🎯 TREND TARGET/📊 ИСТОРИЧЕСКИ POC (signal-logic.js,
// signal-scanner.html) се изчисляват ИЗЦЯЛО на клиента (goldenCross изисква
// 200+ дни история, momentum изисква 24ч тикер данни - Worker-ът НЕ тегли
// нищо от двете за всеки сканиран символ). Вместо да дублираме тази логика
// сървърно (Вариант А, отхвърлен - виж discussion-а), клиентът докладва
// ГОТОВ снимък САМО при реална промяна (виж shouldRecordTrendObservation в
// signal-logic.js - не всеки тик), а Worker-ът само записва + резолвира
// резултати, реюзвайки СЪЩИЯ доказан механизъм като SIGNAL TAG OUTCOME
// TRACKER по-горе (buildPendingOutcomeHorizons/resolvePendingOutcomeHorizons/
// updateExcursion). Изцяло observability - НЕ пипа ENTRY/VETO/longScore/
// shortScore/ТРЕНД БАЛАНС клиентската формула никъде.
// direction тук е ОБЩАТА посока на наблюдението (longSharePct>=50 -> 'long'),
// не отделна за trendTarget/historicalPoc - затова hit detection-ът по-долу
// пази СОБСТВЕНА direction за всяка от двете цели (могат да сочат различни
// посоки, виж точно EVAA случая).
function buildTrendObservationRecord({
  symbol, price, at, direction,
  goldenCross, ls, ss, crossPct, momentumPct, magnetPct, longSharePct,
  magnetAboveCount, magnetBelowCount,
  magnetNearestAboveDistancePct, magnetNearestAboveStrengthPct,
  magnetNearestBelowDistancePct, magnetNearestBelowStrengthPct,
  trendTargetPrice, trendTargetTier, trendTargetDirection, trendTargetDistancePct,
  historicalPocPrice, historicalPocTier, historicalPocDirection, historicalPocDistancePct,
}) {
  return {
    symbol, at: at ?? Date.now(), entryPrice: price ?? null, direction: direction ?? null,
    goldenCross: goldenCross ?? null, ls: ls ?? null, ss: ss ?? null,
    crossPct: crossPct ?? null, momentumPct: momentumPct ?? null, magnetPct: magnetPct ?? null,
    longSharePct: longSharePct ?? null,
    // "няма магнит над цената" (magnetAboveCount:0) и "силен магнит под
    // цената" (magnetBelowCount>0, висок strengthPct) НЕ са едно и също,
    // въпреки че и двете дърпат magnetPct надолу - виж discussion-а.
    magnetAboveCount: magnetAboveCount ?? 0, magnetBelowCount: magnetBelowCount ?? 0,
    magnetNearestAboveDistancePct: magnetNearestAboveDistancePct ?? null,
    magnetNearestAboveStrengthPct: magnetNearestAboveStrengthPct ?? null,
    magnetNearestBelowDistancePct: magnetNearestBelowDistancePct ?? null,
    magnetNearestBelowStrengthPct: magnetNearestBelowStrengthPct ?? null,
    trendTargetPrice: trendTargetPrice ?? null, trendTargetTier: trendTargetTier ?? null,
    trendTargetDirection: trendTargetDirection ?? null, trendTargetDistancePct: trendTargetDistancePct ?? null,
    historicalPocPrice: historicalPocPrice ?? null, historicalPocTier: historicalPocTier ?? null,
    historicalPocDirection: historicalPocDirection ?? null, historicalPocDistancePct: historicalPocDistancePct ?? null,
    outcome5m: null, outcome15m: null, outcome30m: null, outcome60m: null, outcome120m: null, outcome240m: null, outcome360m: null,
    mfe5m: null, mae5m: null, mfe5mAtr: null, mae5mAtr: null,
    mfe15m: null, mae15m: null, mfe15mAtr: null, mae15mAtr: null,
    mfe30m: null, mae30m: null, mfe30mAtr: null, mae30mAtr: null,
    mfe60m: null, mae60m: null, mfe60mAtr: null, mae60mAtr: null,
    mfe120m: null, mae120m: null, mfe120mAtr: null, mae120mAtr: null,
    mfe240m: null, mae240m: null, mfe240mAtr: null, mae240mAtr: null,
    mfe360m: null, mae360m: null, mfe360mAtr: null, mae360mAtr: null,
    timeToMfeMin: null, timeToMaeMin: null, maeBeforeMfePct: null, mfeBeforeMaePct: null,
    // "Удари ли се" целта (виж resolveTargetHits по-долу) - ОТДЕЛНО от
    // outcome%-овете на фиксираните хоризонти, защото "достигане на точно
    // ниво" и "% движение след X минути" отговарят на различни въпроси.
    trendTargetHit: false, trendTargetHitAt: null,
    historicalPocHit: false, historicalPocHitAt: null,
  };
}

// Проверява дали ценово ниво (свещ high/low) е "ударило" дадена цел -
// direction-aware: LONG цел се удря отгоре (candle.high >= targetPrice),
// SHORT - отдолу (candle.low <= targetPrice). Мутира pending.*Hit/*HitAt НА
// МЯСТО (огледално на updateExcursion по-горе) - веднъж ударена, остава
// ударена (idempotent, никога не се "отударя").
// PR #170 review, т.2 - ДВЕ корекции за точност:
// (а) candle.openTime < pending.entryAt -> пропускаме я ИЗЦЯЛО, дори ако
//     частично застъпва entryAt - свещ, започнала ПРЕДИ наблюдението, може
//     нивото да е докоснала преди то изобщо да е записано (виж discussion-а
//     "EVAA"). Цената на това: ~до 5 мин "сляпо петно" точно след запис,
//     съзнателно приет компромис - честна липса на данни е по-добра от
//     подвеждащо ранен "удар".
// (б) *HitAt = closeTime на свещта (пазарни данни), НЕ Date.now() на cron
//     тика - вторият може да изостава с минути от реалния пазарен момент.
//     Все още е ПРИБЛИЗИТЕЛНА стойност (знаем само "в рамките на тази
//     5-минутна свещ", не точната секунда) - честно отразено в коментара,
//     не представено като по-точно, отколкото е.
function resolveTargetHits(pending, candle) {
  if (!candle || candle.high == null || candle.low == null || candle.openTime == null) return;
  if (pending.entryAt != null && candle.openTime < pending.entryAt) return;
  const approxHitAt = candle.openTime + 5 * 60000;
  if (!pending.trendTargetHit && pending.trendTargetPrice != null && pending.trendTargetDirection) {
    const hit = pending.trendTargetDirection === 'long' ? candle.high >= pending.trendTargetPrice : candle.low <= pending.trendTargetPrice;
    if (hit) { pending.trendTargetHit = true; pending.trendTargetHitAt = approxHitAt; }
  }
  if (!pending.historicalPocHit && pending.historicalPocPrice != null && pending.historicalPocDirection) {
    const hit = pending.historicalPocDirection === 'long' ? candle.high >= pending.historicalPocPrice : candle.low <= pending.historicalPocPrice;
    if (hit) { pending.historicalPocHit = true; pending.historicalPocHitAt = approxHitAt; }
  }
}

// Валидира тялото на /trend-observation POST-а (виж endpoint-а в fetch()
// handler-а по-долу) - ЕДИНСТВЕНАТА защита срещу невалидни/malформирани
// данни, тъй като endpoint-ът нарочно НЯМА таен token (публичен клиентски
// JS не може да го скрие - виж CoinGlass/football прецедента). Символният
// формат (не WATCHLIST exact-match) - скенерът покрива динамична вселена от
// монети (топ по обем), не фиксиран списък.
const TREND_OBS_SYMBOL_RE = /^[A-Z0-9]{2,20}USDT$/;
const TREND_OBS_VALID_TIERS = new Set(['none', 'watch', 'strong']);
function isValidTrendObservationPayload(p) {
  if (!p || typeof p !== 'object') return false;
  if (typeof p.symbol !== 'string' || !TREND_OBS_SYMBOL_RE.test(p.symbol)) return false;
  if (!(typeof p.price === 'number' && p.price > 0 && Number.isFinite(p.price))) return false;
  if (!(typeof p.longSharePct === 'number' && p.longSharePct >= 0 && p.longSharePct <= 100)) return false;
  if (p.goldenCross !== true && p.goldenCross !== false && p.goldenCross !== null) return false;
  if (typeof p.ls !== 'number' || typeof p.ss !== 'number' || p.ls < 0 || p.ss < 0) return false;
  if (p.trendTargetTier != null && !TREND_OBS_VALID_TIERS.has(p.trendTargetTier)) return false;
  if (p.historicalPocTier != null && !TREND_OBS_VALID_TIERS.has(p.historicalPocTier)) return false;
  if (p.trendTargetPrice != null && !(typeof p.trendTargetPrice === 'number' && p.trendTargetPrice > 0)) return false;
  if (p.historicalPocPrice != null && !(typeof p.historicalPocPrice === 'number' && p.historicalPocPrice > 0)) return false;
  if (p.trendTargetDirection != null && p.trendTargetDirection !== 'long' && p.trendTargetDirection !== 'short') return false;
  if (p.historicalPocDirection != null && p.historicalPocDirection !== 'long' && p.historicalPocDirection !== 'short') return false;
  return true;
}

// Лек rate limit (без нова платена услуга - само KV, вече ползван навсякъде
// в проекта) - per-IP брояч в 1-минутен "bucket" ключ, TTL 120s (достатъчно
// за expiry дори при леко закъснял следващ request). Fail-OPEN при липсваща
// инфраструктура/IP - никога не блокираме легитимно наблюдение заради това.
const TREND_OBS_RATE_LIMIT_PER_MIN = 20;
async function checkTrendObservationRateLimit(env, ip) {
  if (!env.ALERT_STATE || !ip) return true;
  const bucket = Math.floor(Date.now() / 60000);
  const key = `trendobsrate:${ip}:${bucket}`;
  const raw = await env.ALERT_STATE.get(key);
  const count = raw ? parseInt(raw, 10) : 0;
  if (count >= TREND_OBS_RATE_LIMIT_PER_MIN) return false;
  await env.ALERT_STATE.put(key, String(count + 1), { expirationTtl: 120 });
  return true;
}

// Дедупликация per-символ (защита в дълбочина ОТВЪД клиентския debounce в
// shouldRecordTrendObservation - виж signal-logic.js) - не толкова строга,
// колкото клиентския 5-минутен праг, колкото просто "не по-често от"
// граница, в случай че клиентската логика бъде заобиколена/сгрешена.
const TREND_OBS_DEDUP_MS = 4 * 60 * 1000;
async function isTrendObservationDuplicate(env, symbol, now = Date.now()) {
  if (!env.ALERT_STATE) return false;
  const raw = await env.ALERT_STATE.get(`trendobslast:${symbol}`);
  if (!raw) return false;
  const lastAt = parseInt(raw, 10);
  return Number.isFinite(lastAt) && (now - lastAt) < TREND_OBS_DEDUP_MS;
}

// Диагностични агрегатори (виж /trend-observation-diagnostics по-долу) -
// пряко отговарят на обсъдените аналитични въпроси: "удари ли се
// Trend Target/Historical POC", "по-добре ли се представя тренда, когато
// има (срещу няма) HVN магнит в посоката му".
function trendObsHasTrendTargetKey(r) { return (r.trendTargetTier && r.trendTargetTier !== 'none') ? 'withTrendTarget' : 'noTrendTarget'; }
function trendObsMagnetAboveKey(r) { return (r.magnetAboveCount || 0) > 0 ? 'hasMagnetAbove' : 'noMagnetAbove'; }
function buildTrendObservationHitStats(records, priceField, hitField, hitAtField) {
  const withTarget = records.filter(r => r[priceField] != null);
  const hits = withTarget.filter(r => r[hitField] === true);
  const hitTimes = hits.map(r => (r[hitAtField] - r.at) / 60000).filter(v => Number.isFinite(v));
  return {
    count: withTarget.length,
    hitCount: hits.length,
    hitRatePct: withTarget.length ? (hits.length / withTarget.length) * 100 : null,
    avgTimeToHitMin: hitTimes.length ? hitTimes.reduce((a, b) => a + b, 0) / hitTimes.length : null,
  };
}
function buildTrendObservationSummary(records) {
  return {
    overall: buildFieldHorizonBreakdown(records, () => 'all'),
    byTrendTargetPresence: buildFieldHorizonBreakdown(records, trendObsHasTrendTargetKey),
    byMagnetAbovePresence: buildFieldHorizonBreakdown(records, trendObsMagnetAboveKey),
    trendTargetHitStats: buildTrendObservationHitStats(records, 'trendTargetPrice', 'trendTargetHit', 'trendTargetHitAt'),
    historicalPocHitStats: buildTrendObservationHitStats(records, 'historicalPocPrice', 'historicalPocHit', 'historicalPocHitAt'),
  };
}
// Едно "разрезно гнездо" (direction/entryScore/setupBreakdown/confirmation15m/
// htfAligned), всяко по m5/15/30/60 - реюзвано и за "overall", и за bySetupMode
// по-долу (виж заявката: "Ефектът еднакъв ли е при TC и MR?").
function buildEntryScoreDecompositionGroup(records) {
  return {
    byDirection: buildFieldHorizonBreakdown(records, directionKey),
    byEntryScore: buildFieldHorizonBreakdown(records, entryScoreKey),
    bySetupBreakdown: buildFieldHorizonBreakdown(records, setupBreakdownComboKey),
    byConfirmation15m: buildFieldHorizonBreakdown(records, confirmation15mKey),
    byHtfAligned: buildFieldHorizonBreakdown(records, htfAlignedKey),
  };
}
// ENTRY SCORE DECOMPOSITION (PR #102 т.1, diagnostic-only) - САМО confirmed
// (виж заявката: "Разбий confirmed ENTRY резултатите"). "overall" дава общата
// картина, "bySetupMode" я разделя на MEAN REVERSION/TREND CONTINUATION, за да
// проверим дали наблюдаваната entryScore inverse correlation е еднаква и при
// двата режима, или е специфична за единия.
function buildEntryScoreDecomposition(records) {
  const confirmed = records.filter((r) => r.decision === 'confirmed');
  const mr = confirmed.filter((r) => r.setupMode === 'mean_reversion');
  const tc = confirmed.filter((r) => r.setupMode === 'trend_continuation');
  return {
    overall: buildEntryScoreDecompositionGroup(confirmed),
    bySetupMode: {
      mean_reversion: buildEntryScoreDecompositionGroup(mr),
      trend_continuation: buildEntryScoreDecompositionGroup(tc),
    },
  };
}

// ============================================================================
// PR #103 - SIGNAL PATH / EXCURSION DIAGNOSTICS (MFE/MAE). Diagnostic-only -
// вижда КАКВО се случва по пътя между ENTRY и всеки хоризонт (виж
// updateExcursion/resolvePendingOutcomeHorizons по-горе за самото попълване
// на mfe{X}m/mae{X}m/mfe{X}mAtr/mae{X}mAtr/timeToMfeMin/timeToMaeMin/
// maeBeforeMfePct/mfeBeforeMaePct полетата). Никаква промяна на execution -
// само нов разрез върху вече записаните пътища.
// ============================================================================

// count/avg/median на MFE и MAE (+ ATR-нормализирани версии, ако налични) за
// ЕДИН хоризонт ("5"/"15"/"30"/"60") върху подадени records. Median реюзва
// вече съществуващия calcPercentile (Discovery lifetime stats по-долу в
// файла) - важен е, защото единични големи движения могат да изкривят average
// (виж заявката т.5).
function buildExcursionStatsForHorizon(records, horizonSuffix) {
  const mfeValues = records.map((r) => r[`mfe${horizonSuffix}m`]).filter((v) => v != null);
  const maeValues = records.map((r) => r[`mae${horizonSuffix}m`]).filter((v) => v != null);
  const atrMfeValues = records.map((r) => r[`mfe${horizonSuffix}mAtr`]).filter((v) => v != null);
  const atrMaeValues = records.map((r) => r[`mae${horizonSuffix}mAtr`]).filter((v) => v != null);
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const median = (arr) => (arr.length ? calcPercentile([...arr].sort((a, b) => a - b), 50) : null);
  return {
    count: mfeValues.length,
    avgMfePct: avg(mfeValues), medianMfePct: median(mfeValues),
    avgMaePct: avg(maeValues), medianMaePct: median(maeValues),
    avgMfeAtr: atrMfeValues.length ? avg(atrMfeValues) : null,
    avgMaeAtr: atrMaeValues.length ? avg(atrMaeValues) : null,
  };
}
// TIME TO MFE/MAE (PR #103 т.2) + RETRACE BEFORE MOVE (т.3) - единични стойности
// на запис (не по хоризонт - "кога общо е достигнат крайният екстремум"),
// затова е отделен сиблинг на m5/15/30/60, не част от тях.
function buildExcursionTiming(records) {
  const timeToMfe = records.map((r) => r.timeToMfeMin).filter((v) => v != null);
  const timeToMae = records.map((r) => r.timeToMaeMin).filter((v) => v != null);
  const maeBeforeMfe = records.map((r) => r.maeBeforeMfePct).filter((v) => v != null);
  const mfeBeforeMae = records.map((r) => r.mfeBeforeMaePct).filter((v) => v != null);
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  return {
    count: timeToMfe.length,
    avgTimeToMfeMin: avg(timeToMfe), avgTimeToMaeMin: avg(timeToMae),
    avgMaeBeforeMfePct: avg(maeBeforeMfe), avgMfeBeforeMaePct: avg(mfeBeforeMae),
  };
}
// Едно пълно "excursion гнездо" (m5/15/30/60 + timing) - реюзвано навсякъде по-долу.
function buildExcursionGroup(records) {
  const out = { timing: buildExcursionTiming(records) };
  for (const m of OUTCOME_HORIZONS_MIN) out[`m${m}`] = buildExcursionStatsForHorizon(records, String(m));
  return out;
}
// Групира по keyFn(record), после смята excursion гнездо на всяка група -
// огледално на buildFieldHorizonBreakdown, само върху MFE/MAE вместо outcome.
function buildKeyedExcursionBreakdown(records, keyFn) {
  const groups = {};
  for (const r of records) {
    const k = keyFn(r);
    if (k == null) continue;
    if (!groups[k]) groups[k] = [];
    groups[k].push(r);
  }
  const out = {};
  for (const k of Object.keys(groups)) out[k] = buildExcursionGroup(groups[k]);
  return out;
}
// modeOverlap excursion разрез (tcOnly/mrOnly/both + both.bySameDirection/
// byOppositeDirection) - реюзва вече съществуващите classifyModeOverlap/
// buildModeOverlapPairs/directionRelationKey (PR #101/#102), БЕЗ да дублира
// matching логиката.
function buildExcursionModeOverlapBreakdown(records) {
  const classifications = classifyModeOverlap(records);
  const groups = { tcOnly: [], mrOnly: [], both: [] };
  records.forEach((r, i) => {
    const c = classifications[i];
    if (c === 'both') groups.both.push(r);
    else if (c === 'mr_only') groups.mrOnly.push(r);
    else if (c === 'tc_only') groups.tcOnly.push(r);
  });
  const out = {
    tcOnly: buildExcursionGroup(groups.tcOnly),
    mrOnly: buildExcursionGroup(groups.mrOnly),
    both: buildExcursionGroup(groups.both),
  };
  const pairs = buildModeOverlapPairs(records);
  const sameIdx = new Set(), oppIdx = new Set();
  for (const p of pairs) {
    const rel = directionRelationKey(p);
    if (rel === 'same_direction') { sameIdx.add(p.mrIdx); sameIdx.add(p.tcIdx); }
    else if (rel === 'opposite_direction') { oppIdx.add(p.mrIdx); oppIdx.add(p.tcIdx); }
  }
  out.both.bySameDirection = buildExcursionGroup(records.filter((_, i) => sameIdx.has(i)));
  out.both.byOppositeDirection = buildExcursionGroup(records.filter((_, i) => oppIdx.has(i)));
  return out;
}
// SIGNAL PATH / EXCURSION DIAGNOSTICS (PR #103, diagnostic-only) - CONFIRMED и
// MISSED (chase-protection counterfactual) СТРОГО отделени (виж заявката т.6 -
// "без смесване с CONFIRMED"). За MISSED основният разрез е chaseDistanceAtrRatio
// bucket-ите - целта НЕ е да докажем, че MISSED е трябвало да е ENTRY, а да
// видим какво реално се случва СЛЕД отказа (продължава ли движението, връща
// ли се, колко е adverse/favorable excursion, след колко време).
function buildPathDiagnostics(records) {
  const confirmed = records.filter((r) => r.decision === 'confirmed');
  const missed = records.filter((r) => r.decision === 'missed');
  return {
    confirmed: {
      overall: buildExcursionGroup(confirmed),
      bySetupMode: buildKeyedExcursionBreakdown(confirmed, setupModeKey),
      byDirection: buildKeyedExcursionBreakdown(confirmed, directionKey),
      byEntryScore: buildKeyedExcursionBreakdown(confirmed, entryScoreKey),
      bySetupBreakdown: buildKeyedExcursionBreakdown(confirmed, setupBreakdownComboKey),
      byConfirmation15m: buildKeyedExcursionBreakdown(confirmed, confirmation15mKey),
      byHtfAligned: buildKeyedExcursionBreakdown(confirmed, htfAlignedKey),
      byModeOverlap: buildExcursionModeOverlapBreakdown(confirmed),
      byChaseDistanceBucket: buildKeyedExcursionBreakdown(confirmed, chaseDistanceBucketKey),
    },
    missed: {
      overall: buildExcursionGroup(missed),
      byChaseDistanceBucket: buildKeyedExcursionBreakdown(missed, chaseDistanceBucketKey),
    },
  };
}

// PR #101 - TC/MR OVERLAP CLASSIFICATION (diagnostic-only, виж заявката т.3).
// MEAN REVERSION и TREND CONTINUATION са напълно независими state slots (виж
// PR #98) - НЯМА tie-breaker/dedup в execution логиката. Но за статистиката
// трябва да знаем дали два записа (различен setupMode, СЪЩИЯ symbol) отразяват
// ДВА независими пазарни събития, или ЕДНО и СЪЩО (двата engine-a оценяват
// СЪЩАТА 5м свещ на СЪЩИЯ cron tick - в такъв случай `at` timestamp-ите им са
// на практика идентични, милисекунди разлика, не произволно близки).
// MODE_OVERLAP_WINDOW_MS е WIDE достатъчно да хване тази "същ tick" близост,
// но тесен достатъчно (много по-малък от 5-мин cron интервала) да не слее
// два реално различни tick-а един в друг.
const MODE_OVERLAP_WINDOW_MS = 60000;
// Намира ВСИЧКИ MR/TC двойки в close time window (виж MODE_OVERLAP_WINDOW_MS
// по-горе) - споделено между classifyModeOverlap (per-record класификация) и
// buildModeOverlapDirectionDecomposition (PR #102, детайлна разбивка на BOTH).
// Връща индексите (не само референции) - позволява classifyModeOverlap да
// маркира точно тия записи в overlapIdx Set-а по-долу.
function buildModeOverlapPairs(records) {
  const bySymbol = {};
  records.forEach((r, i) => {
    if (r.setupMode !== 'mean_reversion' && r.setupMode !== 'trend_continuation') return;
    if (!bySymbol[r.symbol]) bySymbol[r.symbol] = [];
    bySymbol[r.symbol].push(i);
  });
  const pairs = [];
  for (const symbol of Object.keys(bySymbol)) {
    const idxs = bySymbol[symbol];
    const mrIdxs = idxs.filter((i) => records[i].setupMode === 'mean_reversion');
    const tcIdxs = idxs.filter((i) => records[i].setupMode === 'trend_continuation');
    for (const mi of mrIdxs) {
      for (const ti of tcIdxs) {
        if (Math.abs(records[mi].at - records[ti].at) <= MODE_OVERLAP_WINDOW_MS) {
          pairs.push({ mrIdx: mi, tcIdx: ti, mr: records[mi], tc: records[ti] });
        }
      }
    }
  }
  return pairs;
}
function classifyModeOverlap(records) {
  const pairs = buildModeOverlapPairs(records);
  const overlapIdx = new Set();
  for (const p of pairs) { overlapIdx.add(p.mrIdx); overlapIdx.add(p.tcIdx); }
  return records.map((r, i) => {
    if (r.setupMode !== 'mean_reversion' && r.setupMode !== 'trend_continuation') return null;
    if (overlapIdx.has(i)) return 'both';
    return r.setupMode === 'mean_reversion' ? 'mr_only' : 'tc_only';
  });
}
// PR #102 т.2 - разбивка на BOTH по directionRelation (same_direction/
// opposite_direction) + TC score×MR score / HTF relation / confirmation15m
// relation - диагностика ЗАЩО BOTH bucket-ът е толкова слаб. Diagnostic-only:
// НЕ dedup, НЕ филтър, НЕ warning в известията, НЕ пипа TC/MR state machines.
function directionRelationKey(pair) {
  if (pair.mr.direction == null || pair.tc.direction == null) return null;
  return pair.mr.direction === pair.tc.direction ? 'same_direction' : 'opposite_direction';
}
function htfRelationKey(pair) {
  if (pair.tc.htfAligned == null || pair.mr.htfAligned == null) return 'unknown';
  return pair.tc.htfAligned === pair.mr.htfAligned ? 'same' : 'different';
}
function confirmation15mRelationKey(pair) {
  if (pair.tc.confirmation15m == null || pair.mr.confirmation15m == null) return 'unknown';
  return pair.tc.confirmation15m === pair.mr.confirmation15m ? 'same' : 'different';
}
function scoreComboKey(pair) {
  if (pair.tc.setupScore == null || pair.mr.setupScore == null) return null;
  return `tc${pair.tc.setupScore}_mr${pair.mr.setupScore}`;
}
// PR #104 - BOTH QUALITY: LIVE аналог на историческия findings (виж
// scoreComboKey по-горе) - modeOverlap=both + scoreCombo=tc3_mr3 е бил
// многократно потвърден като най-слабата BOTH подгрупа. Само маркиране
// (alert text + telemetry поле) - НЕ hard veto, TC/MR execution логиката
// (entryResult/trendEntryResult/state machines) остава напълно непроменена.
// tc2_mr2 и всички останали комбинации -> 'normal' (незасегнати от заявката).
function classifyBothQuality(mrSetupScore, tcSetupScore) {
  if (mrSetupScore == null || tcSetupScore == null) return null;
  return (mrSetupScore === 3 && tcSetupScore === 3) ? 'degraded' : 'normal';
}
// OBSERVATION-ONLY ENTRY QUALITY SCORE - произлиза САМО от вече съществуващи
// telemetry полета (chaseDistanceAtrRatio/htfAligned/confirmation15m/
// setupMode), калибрирано от натрупаните /telemetry summary агрегати към
// 2026-09-27 (~1800-2000 evaluations на снапшот):
//   - chaseDistanceAtrRatio bucket (виж chaseDistanceBucketKey по-горе) е
//     най-консистентният разделител, наблюдаван досега: TC lt0_5 ->
//     avgOutcomePct ~+0.14/+0.16%, TC gte1_5 -> ~-0.09/-0.12% (MR показва
//     същата посока, по-слабо изразена).
//   - htfAligned=true корелира с по-добър outcome при TREND CONTINUATION
//     (aligned бъкетът последователно над notAligned/none в TC breakdown-а),
//     почти плоско при MEAN REVERSION.
//   - confirmation15m=true ПАРАДОКСАЛНО показва ПО-НИСЪК winRatePct от false
//     във ВСЕКИ досегашен снапшот (~42-44% срещу ~47-49%) - затова тук носи
//     лек ОТРИЦАТЕЛЕН принос, нарочно обратно на наивното очакване.
//   - setupMode базата отразява постоянната разлика: MEAN REVERSION
//     последователно ~49-50% winRatePct срещу TREND CONTINUATION ~43-44%.
// Теглата са малки, именувани константи - нарочно, за да могат лесно да се
// прекалибрират при по-голяма forward извадка (виж разговора от 2026-09-27),
// без да се пипа функцията структурно. Диагностика/observability САМО - НЕ
// се чете обратно от SETUP/ARMED/ENTRY логиката, thresholds, scoring, chase
// protection, FLOW veto или WhatsApp gating.
const ENTRY_QUALITY_WEIGHTS = {
  setupModeBase: { mean_reversion: 50, trend_continuation: 44 },
  chaseDistanceBucket: { lt0_5: 8, from0_5to1: 2, from1to1_5: -3, gte1_5: -10 },
  // HTF alignment ефектът е ОБРАТЕН по посока между MR и TC (виж
  // bySetupMode.<mode>.byHtfAligned.<group>.bySymbol diagnostic-а от PR #123)
  // - при MR aligned исторически по-добър и консистентен по символ, при TC
  // notAligned системно по-добър (ALGOUSDT/1000PEPEUSDT/AAVEUSDT) - вече не е
  // еднакво тегло за двата мода.
  htfAlignedTrueBySetupMode: { mean_reversion: 3, trend_continuation: -1 },
  htfAlignedFalseBySetupMode: { mean_reversion: -1, trend_continuation: 1 },
  confirmation15mTrue: -2, confirmation15mFalse: 2,
};
function classifyEntryQuality({ setupMode, chaseDistanceAtrRatio, htfAligned, confirmation15m }) {
  const base = ENTRY_QUALITY_WEIGHTS.setupModeBase[setupMode];
  if (base == null) return null;
  let score = base;
  const bucket = chaseDistanceBucketKey({ chaseDistanceAtrRatio });
  if (bucket != null) score += ENTRY_QUALITY_WEIGHTS.chaseDistanceBucket[bucket];
  if (htfAligned === true) score += ENTRY_QUALITY_WEIGHTS.htfAlignedTrueBySetupMode[setupMode];
  else if (htfAligned === false) score += ENTRY_QUALITY_WEIGHTS.htfAlignedFalseBySetupMode[setupMode];
  if (confirmation15m === true) score += ENTRY_QUALITY_WEIGHTS.confirmation15mTrue;
  else if (confirmation15m === false) score += ENTRY_QUALITY_WEIGHTS.confirmation15mFalse;
  score = Math.max(0, Math.min(100, score));
  const tier = score >= 55 ? 'A' : score >= 45 ? 'B' : score >= 35 ? 'C' : 'D';
  return { score, tier };
}
// Групира ПОДАДЕНИТЕ pairs по keyFn(pair) - за всяка група взима и двете
// страни (mr И tc записа) на всяка двойка, после смята count/avgOutcomePct/
// winRatePct на всеки хоризонт - огледално на buildFieldHorizonBreakdown
// по-горе, само че ключът се извлича от ДВОЙКАТА, не от единичен record.
function buildPairGroupBreakdown(pairs, records, keyFn) {
  const groups = {};
  for (const p of pairs) {
    const k = keyFn(p);
    if (k == null) continue;
    if (!groups[k]) groups[k] = new Set();
    groups[k].add(p.mrIdx); groups[k].add(p.tcIdx);
  }
  const out = {};
  for (const k of Object.keys(groups)) {
    const recs = records.filter((_, i) => groups[k].has(i));
    out[k] = {};
    for (const m of OUTCOME_HORIZONS_MIN) out[k][`m${m}`] = buildOutcomeStatsForField(recs, `outcome${m}m`);
  }
  return out;
}
function buildModeOverlapDirectionDecomposition(records) {
  const pairs = buildModeOverlapPairs(records);
  const relations = pairs.map(directionRelationKey);
  return {
    totalPairs: pairs.length,
    sameDirectionPairs: relations.filter((r) => r === 'same_direction').length,
    oppositeDirectionPairs: relations.filter((r) => r === 'opposite_direction').length,
    byDirectionRelation: buildPairGroupBreakdown(pairs, records, directionRelationKey),
    byScoreCombo: buildPairGroupBreakdown(pairs, records, scoreComboKey),
    byHtfRelation: buildPairGroupBreakdown(pairs, records, htfRelationKey),
    byConfirmation15mRelation: buildPairGroupBreakdown(pairs, records, confirmation15mRelationKey),
    // Суров per-pair контекст (виж заявката) - за директна инспекция в JSON-а,
    // без да се налага ръчно кръстосване на записите.
    pairs: pairs.map((p) => ({
      symbol: p.mr.symbol,
      directionRelation: directionRelationKey(p),
      tcDirection: p.tc.direction ?? null, mrDirection: p.mr.direction ?? null,
      tcSetupScore: p.tc.setupScore ?? null, mrSetupScore: p.mr.setupScore ?? null,
      tcConfirmation15m: p.tc.confirmation15m ?? null, mrConfirmation15m: p.mr.confirmation15m ?? null,
      tcHtfAligned: p.tc.htfAligned ?? null, mrHtfAligned: p.mr.htfAligned ?? null,
    })),
  };
}
// Обобщава modeOverlap класификацията в count/avgOutcomePct/winRatePct
// (+ по m5/m15/m30/m60) за трите групи - изцяло върху вече изчислената
// класификация по-горе, БЕЗ нов KV достъп.
function buildModeOverlapSummary(records) {
  const classifications = classifyModeOverlap(records);
  const groups = { tcOnly: [], mrOnly: [], both: [] };
  records.forEach((r, i) => {
    const c = classifications[i];
    if (c === 'both') groups.both.push(r);
    else if (c === 'mr_only') groups.mrOnly.push(r);
    else if (c === 'tc_only') groups.tcOnly.push(r);
  });
  const out = {};
  for (const key of Object.keys(groups)) {
    out[key] = buildOutcomeStatsForField(groups[key], 'outcome15m');
    out[key].byHorizon = {};
    for (const m of OUTCOME_HORIZONS_MIN) out[key].byHorizon[`m${m}`] = buildOutcomeStatsForField(groups[key], `outcome${m}m`);
  }
  out.both.directionDecomposition = buildModeOverlapDirectionDecomposition(records);
  return out;
}

// PR #101 т.5 - разширява една outcomeByHorizon.<mode> клетка с
// byConfirmation15m/byHtfAligned/byEntryScore (count/avgOutcomePct/
// winRatePct стойности, реюзвайки buildOutcomeStatsForField) - за да видим
// КОГА (на кой хоризонт) се появява ефектът от даден фактор, не само ДАЛИ.
function buildHorizonBreakdown(records, field) {
  const entryScores = [...new Set(records.map((r) => r.entryScore).filter((v) => v != null))];
  const byEntryScore = {};
  for (const s of entryScores) byEntryScore[String(s)] = buildOutcomeStatsForField(records.filter((r) => r.entryScore === s), field);
  return {
    ...buildOutcomeStatsForField(records, field),
    byConfirmation15m: {
      true: buildOutcomeStatsForField(records.filter((r) => r.confirmation15m === true), field),
      false: buildOutcomeStatsForField(records.filter((r) => r.confirmation15m === false), field),
    },
    byHtfAligned: {
      aligned: buildOutcomeStatsForField(records.filter((r) => r.htfAligned === true), field),
      notAligned: buildOutcomeStatsForField(records.filter((r) => r.htfAligned === false), field),
      none: buildOutcomeStatsForField(records.filter((r) => r.htfAligned == null), field),
    },
    byEntryScore,
  };
}

// EPISODE-LEVEL AGGREGATION (diagnostic-only, виж discussion-а "episode
// clustering" - UAI/AAVE случаите, при които стотици ENTRY записи
// принадлежат на шепа дълго-живеещи episode-и) - ДОПЪЛНИТЕЛЕН изглед,
// НЕ заменя buildTelemetrySummary по-горе/по-долу. Групира по episodeId
// (вече съществуващо поле от buildTelemetryRecord), избира ХРОНОЛОГИЧНО
// ПЪРВИЯ запис на всеки episode (по `at`) и смята outcome статистика САМО
// върху тая first-fire подмножина - реюзва buildOutcomeStatsForField (виж
// по-горе), което вече филтрира null СТОЙНОСТИ на ВСЕКИ отделен хоризонт
// поотделно - pending (still-null) хоризонти на скорошни first-fire записи
// автоматично не замърсяват резолвнатите, нищо допълнително не е нужно тук.
// Записи с episodeId=null (легаси ARMED state отпреди episodeId wiring-а,
// виж discussion-а) се броят отделно в unknownEpisode, изключени от
// uniqueEpisodeCount - не можем да гарантираме уникалност без identifier.
// OBSERVATION-ONLY: episode-ите тук НЕ са твърдени за независими пазарни
// възможности (ranking/selection bias остава недоказан за независимост,
// виж discussion-а) - чисто count/outcome агрегация.
function buildEpisodeSummary(records, truncated) {
  const byEpisode = {};
  let unknownCount = 0;
  for (const r of records) {
    if (r.episodeId == null) { unknownCount++; continue; }
    if (!byEpisode[r.episodeId]) byEpisode[r.episodeId] = [];
    byEpisode[r.episodeId].push(r);
  }
  const episodeIds = Object.keys(byEpisode);
  const firesPerEpisodeCounts = episodeIds.map((id) => byEpisode[id].length);
  const firstFireRecords = episodeIds.map((id) => {
    const group = byEpisode[id];
    return group.reduce((earliest, r) => (r.at < earliest.at ? r : earliest), group[0]);
  });
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const median = (arr) => (arr.length ? calcPercentile([...arr].sort((a, b) => a - b), 50) : null);
  const firstFireOutcomeByHorizon = {};
  for (const m of OUTCOME_HORIZONS_MIN) {
    firstFireOutcomeByHorizon[`m${m}`] = buildOutcomeStatsForField(firstFireRecords, `outcome${m}m`);
  }
  return {
    recordsAnalyzed: records.length,
    // Копие на top-level truncated флага (виж /telemetry wiring-а) - за да е
    // episodeSummary самодостатъчен за четене, без кръстосано препращане към
    // горното ниво на отговора (debug данните често се копират изолирано).
    truncated: !!truncated,
    uniqueEpisodeCount: episodeIds.length,
    firesPerEpisode: {
      avg: avg(firesPerEpisodeCounts), median: median(firesPerEpisodeCounts),
      min: firesPerEpisodeCounts.length ? Math.min(...firesPerEpisodeCounts) : null,
      max: firesPerEpisodeCounts.length ? Math.max(...firesPerEpisodeCounts) : null,
    },
    firstFireOutcome: firstFireOutcomeByHorizon,
    unknownEpisode: { count: unknownCount },
  };
}

// ═══ TELEMETRY RECENT INDEX (2026-11-30, одобрено от собственика - "лек
// хронологичен индекс за последните N записа, без сканиране на цялата KV
// история") ═══════════════════════════════════════════════════════════════
// Проблем, установен тази нощ: /telemetry?since=... трябва да прочете ВСЕКИ
// ключ под telemetry: префикса (или под telemetry:{symbol}: за даден
// символ), защото since/until филтрите се прилагат СЛЕД fetch-а на всяка
// стойност - за символи с продължителна (седмици) история това означава
// хиляди KV четения само за да се намерят последните няколко записа, и опира
// или в MAX_KEYS_SCANNED (връща стари, лексикографски първи записи вместо
// скорошни) или в самия CPU/wall-time лимит на Worker-а (timeout).
//
// Решение: отделен, МАЛЪК KV ключ (не ново пространство, само ЕДИН ключ),
// пазещ последните TELEMETRY_RECENT_INDEX_MAX записа като леки "показалци"
// (не целия record) - append-on-write, cap на дължината. Историческите
// пълни telemetry: записи НЕ се пипат/трият - индексът е ДОПЪЛНИТЕЛЕН бърз
// path, не замества ги. Съзнателен компромис: при конкурентни записи на
// различни символи в същия тик (Promise.all) last-write-wins може да изгуби
// отделен индексен запис - приемливо, защото индексът е observability-only
// бърз path, НЕ единствен източник на истина (пълният telemetry: запис за
// същото решение си стои непокътнат).
const TELEMETRY_RECENT_INDEX_KEY = 'telemetry:recent:index';
const TELEMETRY_RECENT_INDEX_MAX = 300;

// Чиста функция - малък "показалец" обект от вече построен telemetry record.
function buildRecentTelemetryIndexEntry(record) {
  return {
    symbol: record.symbol, direction: record.direction, decision: record.decision,
    setupMode: record.setupMode, at: record.at,
    liqConfirm: record.liqConfirm ?? null, liqContextUnavailable: record.liqContextUnavailable === true,
    vetoSource: record.vetoSource ?? null,
    // SOFTENED (2026-12-04, собственик одобри разграничаване на VETO/CONFIRM/
    // SOFTENED в /tc-lifecycle) - SOFTENED никога не е собствена decision
    // стойност (виж calcLiqVetoDetail) - винаги е CONFIRMED с liqSoftVetoed
    // true. Пазим го тук отделно, за да не се налага да се извежда отново
    // от decision всеки път.
    softened: record.liqSoftVetoed === true,
  };
}

// TELEMETRY DAY INDEX (2026-12-04, собственик одобри хронологично индексиране
// на VETO/CONFIRM/SOFTENED след cluster/rotation прецедента). `telemetry:
// {symbol}:{at}:{setupMode}` сортира по символ, не по време - "/tc-lifecycle"
// без ?symbol= скенира плоския `telemetry:` префикс (MAX_KEYS_SCANNED=2000,
// живо потвърдено truncated:true). За разлика от mrsymidx/tagoutcometypeidx
// (единичен ключ по entity), тук бъкетираме по UTC ДЕН - "статистика за
// различни исторически периоди" изисква да може да се изброят само дните в
// поискания диапазон (евтино, пропорционално на поискания период), вместо да
// се скенира всичко. Записва се ЕДНОКРАТНО при създаване (decision/setupMode/
// liqSoftVetoed никога не се мутират след записа - само outcome/mfe/mae
// полетата се update-ват по-късно, върху СЪЩИЯ ключ - виж find в
// resolvePendingOutcomeHorizons wiring-а).
const TELEMETRY_DAY_INDEX_PREFIX = 'telemetrydayidx:';
const TELEMETRY_DAY_INDEX_MAX_PER_DAY = 5000; // щедро - realna дневна обем е далеко под това
const TELEMETRY_DAY_RANGE_READ_MAX = 3000; // капак на ОБЩО записи, върнати за поискан диапазон
function telemetryDayBucketKey(atMs) {
  return `${TELEMETRY_DAY_INDEX_PREFIX}${new Date(atMs).toISOString().slice(0, 10)}`;
}
function telemetryDayBucketKeysInRange(sinceMs, untilMs) {
  const keys = [];
  const start = new Date(new Date(sinceMs).toISOString().slice(0, 10) + 'T00:00:00.000Z');
  const end = new Date(new Date(untilMs).toISOString().slice(0, 10) + 'T00:00:00.000Z');
  for (let d = start; d <= end; d = new Date(d.getTime() + 86400000)) {
    keys.push(`${TELEMETRY_DAY_INDEX_PREFIX}${d.toISOString().slice(0, 10)}`);
  }
  return keys;
}
async function appendTelemetryDayIndex(env, telemetryKey, atMs) {
  if (!env?.ALERT_STATE || !telemetryKey || atMs == null) return;
  const bucketKey = telemetryDayBucketKey(atMs);
  const raw = await env.ALERT_STATE.get(bucketKey);
  let keys = raw ? JSON.parse(raw) : [];
  if (keys.includes(telemetryKey)) return;
  keys.push(telemetryKey);
  if (keys.length > TELEMETRY_DAY_INDEX_MAX_PER_DAY) keys = keys.slice(keys.length - TELEMETRY_DAY_INDEX_MAX_PER_DAY);
  await env.ALERT_STATE.put(bucketKey, JSON.stringify(keys));
}
// Зарежда telemetry: записите за [sinceMs, untilMs] през дневните бъкети -
// честен truncated (TELEMETRY_DAY_RANGE_READ_MAX), без да разчита на
// лексикографски ред. Reconciliation (processed срещу индексирани) - виж
// /telemetry-day-index-backfill по-долу.
// CONCURRENCY FIX (2026-12-04, открито при живо изпълнение - 1h прозорец
// вече направи 502 след 300с/5мин wall clock) - СЕКВЕНЦИАЛНИ await get() в
// for-цикъл означава n*~150ms латентност (всеки .get() чака предишния) -
// при 3000 ключа това е 450+ секунди, далеко над практическия timeout.
// Worker-ите поддържат МНОЖЕСТВО паралелни subrequests - батчваме през
// Promise.all на TELEMETRY_DAY_RANGE_BATCH_SIZE наведнъж вместо едно по едно,
// пази wall clock пропорционален на n/batchSize, не на n.
const TELEMETRY_DAY_RANGE_BATCH_SIZE = 50;
async function fetchKeysBatched(env, keys, batchSize = TELEMETRY_DAY_RANGE_BATCH_SIZE) {
  const out = [];
  for (let i = 0; i < keys.length; i += batchSize) {
    const batch = keys.slice(i, i + batchSize);
    const raws = await Promise.all(batch.map(k => env.ALERT_STATE.get(k)));
    for (let j = 0; j < raws.length; j++) out.push(raws[j]);
  }
  return out;
}
async function loadTelemetryRecordsByDayRange(env, sinceMs, untilMs, maxRecords = TELEMETRY_DAY_RANGE_READ_MAX) {
  if (!env?.ALERT_STATE || sinceMs == null || untilMs == null) return { records: [], truncated: false, totalIndexed: 0 };
  const bucketKeys = telemetryDayBucketKeysInRange(sinceMs, untilMs);
  const bucketRaws = await fetchKeysBatched(env, bucketKeys);
  let allKeys = [];
  for (const raw of bucketRaws) {
    if (!raw) continue;
    try { allKeys = allKeys.concat(JSON.parse(raw)); } catch (e) { /* damaged bucket - skip */ }
  }
  const totalIndexed = allKeys.length;
  const truncated = totalIndexed > maxRecords;
  const keys = truncated ? allKeys.slice(allKeys.length - maxRecords) : allKeys;
  const recordRaws = await fetchKeysBatched(env, keys);
  const records = [];
  for (const raw2 of recordRaws) {
    if (!raw2) continue;
    try {
      const rec = JSON.parse(raw2);
      if (rec.at >= sinceMs && rec.at <= untilMs) records.push(rec);
    } catch (e) { /* damaged record - skip */ }
  }
  return { records, truncated, totalIndexed };
}

// СЕРИАЛИЗАЦИЯ (30.11, проверка по директива на собственика - "загубени
// записи при конкурентни обновявания") - read-modify-write на ЕДИН KV ключ
// от МНОГО символи паралелно (Promise.all в scheduled(), виж checkMarketSignals
// и т.н.) е класическа race condition: два паралелни append-а четат СЪЩИЯ
// стар списък, всеки добавя своя запис, последният write "печели" и трие
// добавката на другия. Огледално на whatsAppChain по-горе (confirmed реален
// бъг там, 2026-11-xx) - синхронно закачане към module-scope опашка ВЕДНАГА
// при извикване, ПРЕДИ какъвто и да е await, сериализира ВСИЧКИ append-и в
// рамките на ЕДНА scheduled() инвокация (JS е single-threaded, затова самото
// закачане е атомарно). НЕ решава risk между ДВЕ отделни invocations (рядко,
// само при overlap отвъд cron интервала) - приемливо за observability индекс.
let telemetryRecentIndexChain = Promise.resolve();
function appendRecentTelemetryIndex(env, record) {
  const p = telemetryRecentIndexChain.then(() => appendRecentTelemetryIndexSerialized(env, record));
  telemetryRecentIndexChain = p.catch(() => {});
  return p;
}
async function appendRecentTelemetryIndexSerialized(env, record) {
  try {
    if (!env?.ALERT_STATE) return;
    const raw = await env.ALERT_STATE.get(TELEMETRY_RECENT_INDEX_KEY);
    const list = raw ? JSON.parse(raw) : [];
    list.unshift(buildRecentTelemetryIndexEntry(record));
    if (list.length > TELEMETRY_RECENT_INDEX_MAX) list.length = TELEMETRY_RECENT_INDEX_MAX;
    await env.ALERT_STATE.put(TELEMETRY_RECENT_INDEX_KEY, JSON.stringify(list));
  } catch (e) {
    // observability-only - никога не хвърля навън (огледално на другите diagnostics helper-и).
  }
  try {
    if (!env?.ALERT_STATE || !record.symbol || record.at == null || !record.setupMode) return;
    const telemetryKey = `telemetry:${record.symbol}:${record.at}:${record.setupMode}`;
    await appendTelemetryDayIndex(env, telemetryKey, record.at);
  } catch (e) {
    // observability-only - никога не хвърля навън.
  }
}

function buildTelemetrySummary(records) {
  const summary = {
    totalConfirmed: 0, totalMissed: 0, totalVeto: 0, totalSoftened: 0,
    bySymbol: {},
    byDirection: { long: { confirmed: 0, missed: 0, veto: 0 }, short: { confirmed: 0, missed: 0, veto: 0 } },
    avgEntryScore: null, avgChaseDistanceAtrRatio: null,
    outcome: { count: 0, avgOutcomePct: null, winRatePct: null },
    byEntryScore: {},
    byConfirmation15m: { true: makeOutcomeBucket(), false: makeOutcomeBucket() },
    byFlowState: {},
    bySetupMode: { mean_reversion: makeOutcomeBucket(), trend_continuation: makeOutcomeBucket() },
  };
  let scoreSum = 0, scoreCount = 0, chaseSum = 0, chaseCount = 0, outcomeSum = 0, outcomeCount = 0, outcomeWins = 0;
  for (const r of records) {
    const bucket = r.decision === 'confirmed' ? 'totalConfirmed' : r.decision === 'missed' ? 'totalMissed' : r.decision === 'veto' ? 'totalVeto' : null;
    if (bucket) summary[bucket]++;
    if (r.decision === 'confirmed' && r.liqSoftVetoed === true) summary.totalSoftened++;
    if (!summary.bySymbol[r.symbol]) summary.bySymbol[r.symbol] = { confirmed: 0, missed: 0, veto: 0 };
    if (r.decision === 'confirmed' || r.decision === 'missed' || r.decision === 'veto') summary.bySymbol[r.symbol][r.decision]++;
    if ((r.direction === 'long' || r.direction === 'short') && (r.decision === 'confirmed' || r.decision === 'missed' || r.decision === 'veto')) {
      summary.byDirection[r.direction][r.decision]++;
    }
    if (r.decision === 'confirmed' && r.entryScore != null) { scoreSum += r.entryScore; scoreCount++; }
    if (r.chaseDistanceAtrRatio != null) { chaseSum += r.chaseDistanceAtrRatio; chaseCount++; }
    if (r.outcome15m != null) { outcomeSum += r.outcome15m; outcomeCount++; if (r.outcome15m > 0) outcomeWins++; }

    if (r.entryScore != null) {
      if (!summary.byEntryScore[r.entryScore]) summary.byEntryScore[r.entryScore] = makeOutcomeBucket();
      addToOutcomeBucket(summary.byEntryScore[r.entryScore], r);
    }
    if (r.confirmation15m === true || r.confirmation15m === false) {
      addToOutcomeBucket(summary.byConfirmation15m[String(r.confirmation15m)], r);
    }
    if (r.flowState) {
      if (!summary.byFlowState[r.flowState]) summary.byFlowState[r.flowState] = makeOutcomeBucket();
      addToOutcomeBucket(summary.byFlowState[r.flowState], r);
    }
    if (r.setupMode === 'mean_reversion' || r.setupMode === 'trend_continuation') {
      addToOutcomeBucket(summary.bySetupMode[r.setupMode], r);
    }
  }
  if (scoreCount) summary.avgEntryScore = scoreSum / scoreCount;
  if (chaseCount) summary.avgChaseDistanceAtrRatio = chaseSum / chaseCount;
  if (outcomeCount) {
    summary.outcome.count = outcomeCount;
    summary.outcome.avgOutcomePct = outcomeSum / outcomeCount;
    summary.outcome.winRatePct = (outcomeWins / outcomeCount) * 100;
  }
  for (const key of Object.keys(summary.byEntryScore)) finalizeOutcomeBucket(summary.byEntryScore[key]);
  finalizeOutcomeBucket(summary.byConfirmation15m.true);
  finalizeOutcomeBucket(summary.byConfirmation15m.false);
  for (const key of Object.keys(summary.byFlowState)) finalizeOutcomeBucket(summary.byFlowState[key]);
  finalizeOutcomeBucket(summary.bySetupMode.mean_reversion);
  finalizeOutcomeBucket(summary.bySetupMode.trend_continuation);

  // Diagnostic cross-breakdowns (виж заявката: "откъде идва confirmation15m
  // аномалията" + "TREND CONTINUATION breakdown") - изцяло върху вече
  // изчислените в паметта `records`, БЕЗ нови KV четения.
  const true15Records = records.filter((r) => r.confirmation15m === true);
  const false15Records = records.filter((r) => r.confirmation15m === false);
  attachConfirmation15mCrossBreakdowns(summary.byConfirmation15m.true, true15Records);
  attachConfirmation15mCrossBreakdowns(summary.byConfirmation15m.false, false15Records);

  const meanReversionRecords = records.filter((r) => r.setupMode === 'mean_reversion');
  const trendContinuationRecords = records.filter((r) => r.setupMode === 'trend_continuation');
  attachSetupModeCrossBreakdowns(summary.bySetupMode.mean_reversion, meanReversionRecords);
  attachSetupModeCrossBreakdowns(summary.bySetupMode.trend_continuation, trendContinuationRecords);

  // Multi-horizon outcome (виж заявката: "+15м може да пасва на единия режим,
  // не и на другия") - reuse-ва вече записаните outcome5m/15m/30m/60m полета,
  // без нов fetch. PR #101 т.5 - вложено разширение bySetupMode.<mode> с
  // byConfirmation15m/byHtfAligned/byEntryScore, за да видим НЕ само дали
  // фактор има ефект, а КОГА (на кой хоризонт) ефектът се появява.
  summary.outcomeByHorizon = {};
  for (const m of OUTCOME_HORIZONS_MIN) {
    const field = `outcome${m}m`;
    summary.outcomeByHorizon[`m${m}`] = {
      overall: buildOutcomeStatsForField(records, field),
      bySetupMode: {
        mean_reversion: buildHorizonBreakdown(meanReversionRecords, field),
        trend_continuation: buildHorizonBreakdown(trendContinuationRecords, field),
      },
    };
  }

  // PR #101 т.3 - TC/MR OVERLAP (виж classifyModeOverlap/buildModeOverlapSummary
  // по-горе) - diagnostic-only, не пипа execution logic-ата. Разширено в
  // PR #102 т.2 с modeOverlap.both.directionDecomposition (same/opposite
  // direction, TC×MR score, HTF/confirmation15m relation).
  summary.modeOverlap = buildModeOverlapSummary(records);

  // DIAGNOSTIC-ONLY (виж discussion-а: "TARGET SCORE в WhatsApp съобщение
  // същото ли е като ENTRY SCORE, и може ли да помогне за по-прецизен вход")
  // - targetTier (none/watch/strong) записан В МОМЕНТА на ENTRY evaluation-а
  // (виж targetScore/targetTier полетата в buildTelemetryRecord по-горе),
  // breakdown по confirmed/missed/veto + outcome статистика. Чисто
  // observability - targetTier/targetScore НЕ участват в ENTRY решението.
  summary.byTargetTier = buildKeyedOutcomeBreakdown(records, targetTierKey, ['none', 'watch', 'strong']);

  // PR #102 т.1 - ENTRY SCORE DECOMPOSITION (виж buildEntryScoreDecomposition
  // по-горе) - defensere: КОЙ компонент (trap/auction/migration/confirmation15m/
  // htfAligned/direction) обяснява наблюдаваната entryScore inverse correlation.
  summary.entryScoreDecomposition = buildEntryScoreDecomposition(records);

  // PR #101 т.4 - setupMode -> confirmation15m -> HTF и обратно setupMode ->
  // HTF -> confirmation15m (виж buildDoubleNestedBreakdown по-горе) - "apparent
  // confirmation15m ефектът composition bias ли е от HTF, или обратно?"
  summary.setupModeConfirmation15mByHtf = {
    mean_reversion: buildDoubleNestedBreakdown(meanReversionRecords, confirmation15mKey, ['true', 'false'], htfAlignedKey, ['aligned', 'notAligned', 'none']),
    trend_continuation: buildDoubleNestedBreakdown(trendContinuationRecords, confirmation15mKey, ['true', 'false'], htfAlignedKey, ['aligned', 'notAligned', 'none']),
  };
  summary.setupModeHtfByConfirmation15m = {
    mean_reversion: buildDoubleNestedBreakdown(meanReversionRecords, htfAlignedKey, ['aligned', 'notAligned', 'none'], confirmation15mKey, ['true', 'false']),
    trend_continuation: buildDoubleNestedBreakdown(trendContinuationRecords, htfAlignedKey, ['aligned', 'notAligned', 'none'], confirmation15mKey, ['true', 'false']),
  };

  // PR #103 - SIGNAL PATH / EXCURSION DIAGNOSTICS (виж buildPathDiagnostics
  // по-горе) - MFE/MAE path профил на CONFIRMED и MISSED, диагностика на
  // причината зад m15/m60 inverse correlation-а от PR #102.
  summary.pathDiagnostics = buildPathDiagnostics(records);

  // PR #104 - BOTH QUALITY (виж classifyBothQuality/bothQualityKey по-горе) -
  // измерва РЕАЛНИЯ ефект от живото маркиране: NORMAL (both, не tc3_mr3) vs
  // DEGRADED (both, tc3_mr3) изход по m5/m15/m30/m60. Само записите от MOMEHTA
  // на деплоя нататък ще имат непразно bothQuality (виж wiring-а в
  // scanSymbolSignals) - исторически записи остават null, не се реконструират.
  summary.bothQualityStats = buildFieldHorizonBreakdown(records, bothQualityKey);
  // OBSERVATION-ONLY ENTRY QUALITY SCORE (виж classifyEntryQuality по-горе) -
  // A/B/C/D tier breakdown по m5/m15/m30/m60, за проверка дали score-ът
  // реално разделя win rate-а, докато се трупа по-голяма forward извадка.
  summary.entryQualityStats = buildFieldHorizonBreakdown(records, entryQualityTierKey);
  return summary;
}

// ═══ PR #105 - TC LIFECYCLE TELEMETRY SUMMARY (viж buildTcSetupCreatedRecord/
// buildTcArmedCreatedRecord/buildTcArmedResetRecord по-горе) - прост funnel
// SETUP -> ARMED -> RE-ARM/RESET -> ENTRY EVALUATION -> CONFIRMED/MISSED/VETO,
// за да отговорим "КЪДЕ се губят TC сигналите?" (A: няма trigger свещ / B:
// chase protection / C: FLOW veto / D: confidence flicker / E: чака твърде
// дълго). Diagnostic-only - изцяло върху вече записаните records, БЕЗ нов fetch.

// resetByReason - динамични ключове (само реално срещнатите reasons, огледално
// на setupBreakdownComboKey другаде в тоя файл) - 'confidence_lost'/
// 'direction_changed'/'expired_6h'/'entry_confirmed'/'entry_missed' са
// ЕДИНСТВЕНИТЕ реални клонове в кода (виж wiring-а в scanSymbolSignals).
function buildTcResetByReason(resetRecords) {
  const out = {};
  for (const r of resetRecords) {
    if (!r.reason) continue;
    out[r.reason] = (out[r.reason] || 0) + 1;
  }
  return out;
}

// RE-ARM (виж заявката: "колко пъти symbol+direction се ARMED-ва повторно" +
// "времето между re-arm") - derived ИЗЦЯЛО от armed_created записите,
// сортирани по symbol+direction+timestamp - без нов "episode id" state
// (потвърдено с потребителя: TC SETUP се нулира на СЪЩОТО условие като TC
// ARMED, затова "по-голям episode" не съществува като стабилно състояние в
// кода - това е НАЙ-ДОБРИЯТ proxy, не изкуствена дефиниция).
function buildTcReArmStats(armedCreatedRecords) {
  const bySymbolDirection = {};
  for (const r of armedCreatedRecords) {
    const key = `${r.symbol}_${r.direction}`;
    if (!bySymbolDirection[key]) bySymbolDirection[key] = [];
    bySymbolDirection[key].push(r.at);
  }
  let reArmCount = 0;
  const allGapsMin = [];
  const bySymbolDirectionOut = {};
  for (const key of Object.keys(bySymbolDirection)) {
    const times = bySymbolDirection[key].slice().sort((a, b) => a - b);
    const gapsMin = [];
    for (let i = 1; i < times.length; i++) gapsMin.push((times[i] - times[i - 1]) / 60000);
    reArmCount += gapsMin.length;
    allGapsMin.push(...gapsMin);
    bySymbolDirectionOut[key] = { armedCount: times.length, reArmCount: gapsMin.length, gapsMin };
  }
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const median = (arr) => (arr.length ? calcPercentile([...arr].sort((a, b) => a - b), 50) : null);
  return {
    reArmCount, avgReArmGapMin: avg(allGapsMin), medianReArmGapMin: median(allGapsMin),
    bySymbolDirection: bySymbolDirectionOut,
  };
}

// Latency buckets ARMED -> ENTRY evaluation (виж заявката) - на база
// timeFromArmMin, вече записан на ENTRY EVALUATION записите (PR #105
// buildTelemetryRecord разширение). null timeFromArmMin (легаси записи отпреди
// деплоя) не участва в никой bucket - не се реконструира.
const TC_ARM_TO_ENTRY_LATENCY_BUCKETS = ['lt1min', 'from1to5min', 'from5to10min', 'from10to30min', 'from30to60min', 'gte60min'];
function tcArmToEntryLatencyBucketKey(timeFromArmMin) {
  if (timeFromArmMin == null) return null;
  if (timeFromArmMin < 1) return 'lt1min';
  if (timeFromArmMin < 5) return 'from1to5min';
  if (timeFromArmMin < 10) return 'from5to10min';
  if (timeFromArmMin < 30) return 'from10to30min';
  if (timeFromArmMin < 60) return 'from30to60min';
  return 'gte60min';
}
function buildTcLatencyBucketStats(records) {
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const pctVals = records.map((r) => r.pctMoveFromArm).filter((v) => v != null);
  const atrVals = records.map((r) => r.atrMoveFromArm).filter((v) => v != null);
  return {
    count: records.length,
    confirmed: records.filter((r) => r.decision === 'confirmed').length,
    missed: records.filter((r) => r.decision === 'missed').length,
    veto: records.filter((r) => r.decision === 'veto').length,
    avgPctMoveFromArm: avg(pctVals), avgAtrMoveFromArm: avg(atrVals),
  };
}
function buildTcLatencyBuckets(tcEntryRecords) {
  const groups = {};
  for (const r of tcEntryRecords) {
    const k = tcArmToEntryLatencyBucketKey(r.timeFromArmMin);
    if (k == null) continue;
    if (!groups[k]) groups[k] = [];
    groups[k].push(r);
  }
  const out = {};
  for (const k of TC_ARM_TO_ENTRY_LATENCY_BUCKETS) out[k] = buildTcLatencyBucketStats(groups[k] || []);
  return out;
}

// Главният funnel - tcEntryRecords = вече съществуващите telemetry: записи,
// филтрирани по setupMode='trend_continuation' (ENTRY EVALUATION - CONFIRMED/
// MISSED/VETO), lifecycleRecords = новите tclifecycle: записи (setup_created/
// armed_created/armed_reset). armedAt свързва ENTRY EVALUATION към неговия
// ARMED епизод (вече съществуващо поле, виж buildTelemetryRecord).
function buildTcLifecycleSummary(lifecycleRecords, tcEntryRecords) {
  const setupCreatedRecords = lifecycleRecords.filter((r) => r.kind === 'setup_created');
  const armedCreatedRecords = lifecycleRecords.filter((r) => r.kind === 'armed_created');
  const resetRecords = lifecycleRecords.filter((r) => r.kind === 'armed_reset');

  const confirmed = tcEntryRecords.filter((r) => r.decision === 'confirmed').length;
  const missed = tcEntryRecords.filter((r) => r.decision === 'missed').length;
  const vetoRecords = tcEntryRecords.filter((r) => r.decision === 'veto');
  const veto = vetoRecords.length;
  // episodesWithVeto (уникални ARMED епизоди с >=1 VETO) vs rawVetoEvaluations
  // (общ брой VETO evaluation-и) - VETO НЕ е терминален за епизода (виж
  // discussion-а), затова двете НЕ съвпадат automatически.
  const episodesWithVeto = new Set(vetoRecords.map((r) => `${r.symbol}|${r.armedAt}`)).size;
  const avgVetoPerVetoEpisode = episodesWithVeto ? veto / episodesWithVeto : null;
  const armedEpisodesReachingEvaluation = new Set(tcEntryRecords.map((r) => `${r.symbol}|${r.armedAt}`)).size;

  const armedCreatedCount = armedCreatedRecords.length;
  const setupCreatedCount = setupCreatedRecords.length;
  const pct = (num, den) => (den ? (num / den) * 100 : null);

  return {
    setupCreated: setupCreatedCount,
    armedCreated: armedCreatedCount,
    reArm: buildTcReArmStats(armedCreatedRecords),
    resetByReason: buildTcResetByReason(resetRecords),
    entryEvaluation: {
      total: tcEntryRecords.length, confirmed, missed, veto,
      episodesWithVeto, rawVetoEvaluations: veto, avgVetoPerVetoEpisode,
      armedEpisodesReachingEvaluation,
    },
    conversionPct: {
      setupToArmedPct: pct(armedCreatedCount, setupCreatedCount),
      armedToAnyEvaluationPct: pct(armedEpisodesReachingEvaluation, armedCreatedCount),
      armedToConfirmedPct: pct(confirmed, armedCreatedCount),
      armedToMissedPct: pct(missed, armedCreatedCount),
      armedToVetoEpisodePct: pct(episodesWithVeto, armedCreatedCount),
    },
    latencyBuckets: buildTcLatencyBuckets(tcEntryRecords),
  };
}

// ═══ ENTRY TELEMETRY INTEGRITY AUDIT (ЕТАП 1, diagnostic-only) ═══════════════
// Разграничава три различни "conversion" понятия, вместо едно event ratio,
// което може да надвиши 100% (виж discussion-а "setupToArmedPct: 607.9%").
// СТАРИТЕ conversionPct полета в buildTcLifecycleSummary по-горе остават
// byte-идентични - тук САМО се добавят нови, ясно именувани полета. Никое
// съществуващо поле не се премахва/преименува/променя смислово.
//
// EVENT RATIO (вече съществува като conversionPct.* по-горе) - брой събития
// / брой други събития, БЕЗ dedup по episode - МОЖЕ да надвиши 100%, защото
// един SETUP може да произведе много ARMED събития (re-arm, виж
// buildTcReArmStats). Полезен за "колко често се случва X спрямо Y", НЕ за
// "какъв дял от уникалните SETUP-и стигат до ARMED".
//
// COMPOSITE KEY HELPERS (PR #141 review fix) - предишната версия ключуваше
// SETUP/ARMED samo по `at`, без symbol/direction. Две различни монети (или
// LONG+SHORT на СЪЩАТА монета), случили се на идентичен millisecond
// timestamp, щяха технически да се слеят в един "unique SETUP"/episode.
// Малко вероятно, но напълно възможно (35-symbol watchlist, споделен cron
// tick) - composite ключ премахва риска напълно, без да променя смисъла при
// нормални (не-колизионни) данни.
function tcSetupKey(symbol, direction, at) { return `${symbol}|${direction}|${at}`; }
function tcArmedKey(symbol, direction, at) { return `${symbol}|${direction}|${at}`; }
// Огледално на episodeId конвенцията в buildTelemetryRecord по-горе
// (`${symbol}_${setupMode}_${direction}_${setupAt}`) - тук setupMode е
// ВИНАГИ 'trend_continuation', защото lifecycleRecords/armedCreatedRecords
// идват изключително от tclifecycle: namespace-а (виж
// TC_LIFECYCLE_AGGREGATION_POPULATION по-долу).
function tcEpisodeKey(symbol, direction, setupAt) { return `${symbol}_trend_continuation_${direction}_${setupAt}`; }

// UNIQUE CONVERSION - брой уникални SETUP моменти (по symbol+direction+at),
// достигнали поне едно ARMED (свързано чрез armed_created.setupAt), делено
// на общия брой уникални SETUP моменти. Винаги 0-100%.
//
// PR #141 review fix: разчита на това, че `at` на SETUP CREATED lifecycle
// записа е КАНОНИЧНИЯТ state.trendSetup.at (виж buildTcSetupCreatedRecord/
// markTrendSetupFired wiring-а в scanSymbolSignals - подаден изрично като
// `at` параметър, НЕ отделен Date.now() извикване) - затова съвпада byte-by-
// byte с armed_created.setupAt (копие на СЪЩАТА state.trendSetup.at
// стойност), вместо да разчита на две независими Date.now() извиквания да
// върнат идентичен millisecond (ненадеждно).
function buildTcUniqueConversion(setupCreatedRecords, armedCreatedRecords) {
  const uniqueSetupKeys = new Set(setupCreatedRecords.map((r) => tcSetupKey(r.symbol, r.direction, r.at)));
  const armedSetupKeys = new Set(
    armedCreatedRecords
      .filter((r) => r.setupAt != null)
      .map((r) => tcSetupKey(r.symbol, r.direction, r.setupAt))
  );
  let reachedArmed = 0;
  for (const key of uniqueSetupKeys) { if (armedSetupKeys.has(key)) reachedArmed++; }
  return {
    uniqueSetupCount: uniqueSetupKeys.size,
    uniqueSetupReachedArmedCount: reachedArmed,
    uniqueSetupToArmedPct: uniqueSetupKeys.size ? (reachedArmed / uniqueSetupKeys.size) * 100 : null,
  };
}

// EPISODE CONVERSION - брой ARMED episode-и (уникални по symbol+direction+
// setupAt, точната episodeId конвенция от buildTelemetryRecord), стигнали
// поне 1 CONFIRMED evaluation, делено на общия брой допустими ARMED
// episode-и (с поне 1 ARMED CREATED и известен setupAt). Винаги 0-100%.
//
// PR #141 review fix: вместо да свързва CONFIRMED evaluation обратно към
// своя ARMED episode чрез `armedAt === armed_created.at` (крехко - две
// независими Date.now() извиквания), ползва директно ВЕЧЕ коректно
// построеното `episodeId` поле на самия entry record (buildTelemetryRecord
// го смята от setupAt/direction/symbol/setupMode - виж по-горе), сравнено
// срещу eligible episode ключове, построени по СЪЩАТА конвенция от ARMED
// CREATED записите. Нулева зависимост от timestamp identity между две
// отделни builder извиквания.
function buildTcEpisodeConversion(armedCreatedRecords, tcEntryRecords) {
  const eligibleEpisodes = new Set();
  for (const r of armedCreatedRecords) {
    if (r.setupAt == null) continue;
    eligibleEpisodes.add(tcEpisodeKey(r.symbol, r.direction, r.setupAt));
  }
  const confirmedEpisodes = new Set();
  for (const r of tcEntryRecords) {
    if (r.decision !== 'confirmed') continue;
    if (r.episodeId == null) continue;
    if (eligibleEpisodes.has(r.episodeId)) confirmedEpisodes.add(r.episodeId);
  }
  return {
    eligibleEpisodeCount: eligibleEpisodes.size,
    confirmedEpisodeCount: confirmedEpisodes.size,
    episodeConfirmedPct: eligibleEpisodes.size ? (confirmedEpisodes.size / eligibleEpisodes.size) * 100 : null,
  };
}
function buildTcConversionMetrics(setupCreatedRecords, armedCreatedRecords, tcEntryRecords) {
  return {
    unique: buildTcUniqueConversion(setupCreatedRecords, armedCreatedRecords),
    episode: buildTcEpisodeConversion(armedCreatedRecords, tcEntryRecords),
  };
}

// MISSING EPISODE IDS (PR #141 review fix, изискано в оригиналната задача,
// пропуснато в първата версия) - episodeId-та на ARMED episode-и, чийто
// SETUP CREATED запис НЕ присъства в текущо сканирания lifecycle прозорец
// (truncation/retention граница) - lineage пропуск, различен от
// nullEpisodeIdCount (който мери ENTRY EVALUATION записи без episodeId).
// Дедупликирано, bounded от самия MAX_KEYS_SCANNED таван на caller-а.
function buildTcMissingEpisodeIds(setupCreatedRecords, armedCreatedRecords) {
  const knownSetupKeys = new Set(setupCreatedRecords.map((r) => tcSetupKey(r.symbol, r.direction, r.at)));
  const missing = [];
  const seen = new Set();
  for (const r of armedCreatedRecords) {
    if (r.setupAt == null) continue;
    if (knownSetupKeys.has(tcSetupKey(r.symbol, r.direction, r.setupAt))) continue;
    const episodeId = tcEpisodeKey(r.symbol, r.direction, r.setupAt);
    if (seen.has(episodeId)) continue;
    seen.add(episodeId);
    missing.push(episodeId);
  }
  return missing;
}

// COHORT COMPLETENESS (PR #141 review fix, допълнена по втория review pass
// - FINAL REVIEW CORRECTION) - 0-100% conversion не означава автоматично
// статистически валиден denominator, И ПО-ВАЖНО: "KV сканирането е
// завършено" (list_complete:true) НЕ означава автоматично, че SETUP ->
// ARMED -> ENTRY връзките са действително проследими. Двете са РАЗЛИЧНИ
// понятия:
//
// SCAN COMPLETENESS - дали KV .list() е изчерпал всички страници
// (!lifecycleTruncated && !telemetryTruncated). KV може напълно честно да
// докладва "прочетох всичко, което съществува под тоя prefix в момента" и
// въпреки това SETUP записът на даден ARMED episode да е изтекъл/изтрит от
// retention политика по-рано (KV без TTL проблем тук, но структурно
// възможно при бъдещи промени) - сканирането е "пълно", но lineage-ът НЕ е.
//
// LINEAGE COMPLETENESS - дали SETUP -> ARMED -> ENTRY връзките, видими В
// ТЕКУЩО сканираните записи, се затварят коректно - 0 missingEpisodeIds, 0
// unmatchedEvaluationCount, 0 nullEpisodeIdCount. Ако някое от тях е >0,
// cohortStatus НЕ бива да твърди "complete", дори при scanComplete:true.
//
// Връща {status, scanComplete, lineageComplete} - status е удобен единичен
// consumer-facing флаг, но scanComplete/lineageComplete по-долу остават
// явно разграничени (никога не се сливат в едно булево).
function buildTcCohortStatus({ scanTruncated, setupCreatedRecords, armedCreatedRecords, missingEpisodeIds, unmatchedEvaluationCount, nullEpisodeIdCount }) {
  const scanComplete = !scanTruncated;
  const lineageComplete = missingEpisodeIds.length === 0 && unmatchedEvaluationCount === 0 && nullEpisodeIdCount === 0;
  let status;
  if (!scanComplete) status = 'partial_truncated_scan_window';
  else if (!setupCreatedRecords.length && !armedCreatedRecords.length) status = 'insufficient_data';
  else if (!lineageComplete) status = 'scan_complete_lineage_incomplete';
  else status = 'complete_within_scanned_window';
  return { status, scanComplete, lineageComplete };
}

// KV PAGINATED LIST С ЧЕСТНА TRUNCATION ПРОВЕРКА (PR #141 review fix -
// TRUNCATION DETECTION). Старата inline логика на всеки debug ендпойнт
// смяташе `truncated = keys.length > maxKeysScanned` - при ТОЧНО
// maxKeysScanned прочетени ключа, докато KV.list() твърди list_complete:
// false (т.е. реално има още страници), тая проверка връщаше `false`
// (подвеждащо "dataset е пълен"). Коректната проверка е дали КV никога не е
// докладвал list_complete:true - честно отразява "има ли ОЩЕ данни отвъд
// прочетеното", не само "колко сме прочели". Използвана само от /telemetry
// и /tc-lifecycle (ЕТАП 1 обхват) - другите debug ендпойнти (discovery-*)
// остават с предишната inline логика, извън обхвата на тоя одит.
async function listKvKeysWithTruncation(kv, prefix, maxKeysScanned) {
  let keys = [];
  let cursor;
  let listComplete = false;
  do {
    const listResult = await kv.list({ prefix, cursor, limit: 1000 });
    keys.push(...listResult.keys);
    listComplete = !!listResult.list_complete;
    cursor = listComplete ? undefined : listResult.cursor;
  } while (cursor && keys.length < maxKeysScanned);
  const truncated = !listComplete || keys.length > maxKeysScanned;
  return { keys: keys.slice(0, maxKeysScanned), truncated };
}

// TV_ALERT_TOKEN - coordinated rotation support (2026-11-26), огледално на
// RELAY_TOKEN_PREV в relay/server.js. env.TV_ALERT_TOKEN_PREV (по избор) -
// ВРЕМЕННО приет ВТОРИ валиден token по време на ротация: (1) деплойва се
// TV_ALERT_TOKEN=нов + TV_ALERT_TOKEN_PREV=стар (Worker-ът приема и двата);
// (2) TradingView webhook URL-ът се обновява да праща новия token; (3) след
// потвърждение, TV_ALERT_TOKEN_PREV се маха. Празно по подразбиране - нулева
// промяна в поведението, докато не бъде изрично зададено. Споделена между
// /tv-alert и /tv-cme-gap (и двата използват СЪЩИЯ TV_ALERT_TOKEN).
function isValidTvAlertToken(supplied, expected, expectedPrev) {
  if (!expected) return false; // fail-closed - виж коментара при call site-овете
  if (supplied === expected) return true;
  if (expectedPrev && supplied === expectedPrev) return true;
  return false;
}

// TELEMETRY_TOKEN - приема токена и през X-Telemetry-Token header (за
// автоматизирани клиенти, за да не стои в URL/query string), освен
// досегашния ?token= query param. Чисто адитивно - query параметърът
// продължава да работи точно както преди, никоя от проверките по-долу не е
// разхлабена. Header-ът има приоритет само ако е непразен.
function getSuppliedTelemetryToken(request, url) {
  const headerToken = (request.headers.get("X-Telemetry-Token") || "").trim();
  if (headerToken) return headerToken;
  return (url.searchParams.get("token") || "").trim();
}

// ═══ MEXC ДИАГНОСТИКА (т.3 от директивата 2026-11-26) ═══════════════════════
// Отговаря на конкретния въпрос "достижим ли е MEXC Spot/Futures ОТ САМАТА
// Cloudflare Workers edge мрежа" - sandbox средата на тая conversation НЯМА
// достъп до api.mexc.com/contract.mexc.com (отделен network allowlist, виж
// discussion-а), което казва нищо за Worker-а самия (различна мрежа изцяло,
// точно както fapi.binance.com случая - виж relay/README.md). Публични
// ticker ендпойнти - БЕЗ търговски API ключ, няма нужда от нова secret.
// Нарочно само 2 леки заявки (spot+futures), БЕЗ retry/loop/KV запис -
// "ограничено потребление на ресурси", чисто еднократна проба при GET заявка,
// не cron-вързана. 5s timeout на всяка - никога да не увисне целия Worker
// request заради бавен/неотговарящ upstream.
const MEXC_DIAG_SPOT_URL = 'https://api.mexc.com/api/v3/ticker/price?symbol=BTCUSDT';
// FUTURES - НЯКОЛКО кандидата (2026-11-27 research) - MEXC смени futures REST
// домейна от contract.mexc.com към api.mexc.com на 19.01.2026 (WebSocket-ът
// остава на contract.mexc.com, НЕ REST-ът), а futures endpoint-ите по принцип
// следват path-param конвенция ({symbol} в самия URL path), не query param
// (?symbol=) като spot/Binance-стил - вижда се от документираните
// fair_price/{symbol} примери. Нито едно от трите не е потвърдено лично
// (sandbox-ът няма достъп до mexc.com) - затова тестваме и трите наведнъж,
// за да получим пълна картина от ЕДИН /mexc-diag извикване от Cloudflare
// edge, вместо няколко deploy-test цикъла.
const MEXC_DIAG_FUTURES_CANDIDATES = [
  { label: 'futures_old_host_query', url: 'https://contract.mexc.com/api/v1/contract/ticker?symbol=BTC_USDT' },
  { label: 'futures_new_host_query', url: 'https://api.mexc.com/api/v1/contract/ticker?symbol=BTC_USDT' },
  { label: 'futures_new_host_path', url: 'https://api.mexc.com/api/v1/contract/ticker/BTC_USDT' },
];
// KLINE ДИАГНОСТИКА (2026-11-28) - ticker ендпойнтите по-горе потвърдиха
// reachability, но pipeline fallback-ът се нуждае от РЕАЛНИ candles, не
// ticker. Официалната документация е противоречива/непотвърдена откъм
// точен host+стил за futures klines (виж discussion-а - ticker изненадващо
// се оказа query-param, не path-param, въпреки документираните fair_price/
// {symbol} примери) - затова същият "тествай няколко кандидата наведнъж"
// подход, вместо да се гради продукционен парсър върху непотвърдена форма
// на отговора. limit=3 - минимален товар, само за да видим РЕАЛНАТА форма
// на отговора (field order/имена), не за реални данни все още.
const MEXC_DIAG_SPOT_KLINE_URL = 'https://api.mexc.com/api/v3/klines?symbol=BTCUSDT&interval=60m&limit=3';
const MEXC_DIAG_FUTURES_KLINE_CANDIDATES = [
  { label: 'futures_kline_new_host_path', url: 'https://api.mexc.com/api/v1/contract/kline/BTC_USDT?interval=Min60' },
  { label: 'futures_kline_old_host_path', url: 'https://contract.mexc.com/api/v1/contract/kline/BTC_USDT?interval=Min60' },
  { label: 'futures_kline_new_host_query', url: 'https://api.mexc.com/api/v1/contract/kline?symbol=BTC_USDT&interval=Min60' },
];
const MEXC_DIAG_TIMEOUT_MS = 5000;

async function fetchMexcDiagEndpoint(targetUrl, label, fetchImpl = fetch) {
  const startedAt = Date.now();
  try {
    const res = await fetchImpl(targetUrl, { signal: AbortSignal.timeout(MEXC_DIAG_TIMEOUT_MS) });
    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    let sample = null;
    try { sample = JSON.parse(text); } catch (e) { /* не-JSON отговор - пазим суровия текст по-долу */ }
    return {
      label, url: targetUrl, reachable: true, httpStatus: res.status, latencyMs,
      sample: sample ?? text.slice(0, 300),
    };
  } catch (e) {
    // AbortSignal.timeout хвърля DOMException 'TimeoutError' - разграничаваме
    // я от истинска network грешка (DNS/TLS/connection refused), за да личи в
    // отговора КАКЪВ тип недостъпност е (бавен upstream срещу истински блок).
    const isTimeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return {
      label, url: targetUrl, reachable: false, latencyMs: Date.now() - startedAt,
      error: isTimeout ? 'timeout' : String((e && e.message) || e),
    };
  }
}

// Чиста orchestration функция (inject-ваем fetchImpl за тестваемост, виж
// discussion-а - НЕ прави реална мрежова заявка в unit тестовете).
async function runMexcDiagProbe(fetchImpl = fetch) {
  const futuresKlineCount = MEXC_DIAG_FUTURES_KLINE_CANDIDATES.length;
  const [spot, spotKline, ...rest] = await Promise.all([
    fetchMexcDiagEndpoint(MEXC_DIAG_SPOT_URL, 'spot', fetchImpl),
    fetchMexcDiagEndpoint(MEXC_DIAG_SPOT_KLINE_URL, 'spot_kline', fetchImpl),
    ...MEXC_DIAG_FUTURES_CANDIDATES.map(c => fetchMexcDiagEndpoint(c.url, c.label, fetchImpl)),
    ...MEXC_DIAG_FUTURES_KLINE_CANDIDATES.map(c => fetchMexcDiagEndpoint(c.url, c.label, fetchImpl)),
  ]);
  const futuresCandidates = rest.slice(0, rest.length - futuresKlineCount);
  const futuresKlineCandidates = rest.slice(rest.length - futuresKlineCount);
  return { at: Date.now(), spot, spotKline, futuresCandidates, futuresKlineCandidates };
}

// ═══ MEXC РЕЗЕРВЕН ЦЕНОВИ ИЗТОЧНИК (2026-11-28) ══════════════════════════════
// Пълен fallback в ЦЕЛИЯ сигнален pipeline (изрично одобрено) - когато
// fetchKlinesWorker (Binance Futures през relay-я) хвърли грешка за даден
// символ (напр. символ без Binance Futures листинг), scanSymbolSignals вече
// пада към MEXC - първо futures (огледално на Binance Futures по природа на
// данните, което остава в съгласие с останалите futures-specific показатели
// в движка - funding/OI/ликвидации), после MEXC spot, вместо символът да
// остане напълно несканиран този тик (установеният дефицит).
//
// Реалните форми на отговора (потвърдени през /mexc-diag, 2026-11-28, НЕ по
// документация, която при ticker-а се оказа грешна за host/стил):
// - SPOT (/api/v3/klines): array-of-arrays, Binance-съвместим ред
//   [openTime_ms, open, high, low, close, volume, closeTime_ms, quoteVolume] -
//   klinesToCandles() го консумира БЕЗ адаптер.
// - FUTURES (/api/v1/contract/kline/{symbol}, path-param стил - ЗА РАЗЛИКА
//   от ticker-а, който е query-param): обект с ПАРАЛЕЛНИ масиви
//   {time:[секунди],realOpen:[],realHigh:[],realLow:[],realClose:[],vol:[]}.
//   realOpen/realClose/realHigh/realLow (реални сделкови цени), НЕ
//   open/close/high/low (index price-базирани) - избрани нарочно за
//   съответствие с обичайната candlestick семантика. `time` е в СЕКУНДИ (за
//   разлика от Binance/MEXC spot - ms), затова *1000 при конверсия.
const MEXC_FETCH_TIMEOUT_MS = 8000;
const MEXC_INTERVAL_SECONDS = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const MEXC_SPOT_INTERVAL_MAP = { '5m': '5m', '15m': '15m', '1h': '60m', '4h': '4h', '1d': '1d' };
const MEXC_FUTURES_INTERVAL_MAP = { '5m': 'Min5', '15m': 'Min15', '1h': 'Min60', '4h': 'Hour4', '1d': 'Day1' };

// Системата борави изключително с *USDT символи (виж навсякъде другаде
// 'BTCUSDT' стил) - MEXC futures изисква подчертавка пред quote валутата.
function toMexcFuturesSymbol(symbol) {
  return symbol.endsWith('USDT') ? `${symbol.slice(0, -4)}_USDT` : symbol;
}

async function fetchMexcSpotKlinesRaw(symbol, interval, limit, fetchImpl = fetch) {
  const mexcInterval = MEXC_SPOT_INTERVAL_MAP[interval];
  const url = `https://api.mexc.com/api/v3/klines?symbol=${symbol}&interval=${mexcInterval}&limit=${limit}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(MEXC_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`MEXC spot klines ${symbol} ${interval} -> HTTP ${res.status}`);
  const json = await res.json();
  if (!Array.isArray(json)) throw new Error(`MEXC spot klines ${symbol} ${interval} -> invalid response (not an array)`);
  return json; // директно Binance-съвместим array-of-arrays - без адаптер.
}

async function fetchMexcFuturesKlinesRaw(symbol, interval, limit, fetchImpl = fetch) {
  const mexcInterval = MEXC_FUTURES_INTERVAL_MAP[interval];
  const mexcSymbol = toMexcFuturesSymbol(symbol);
  const intervalSec = MEXC_INTERVAL_SECONDS[interval];
  // `start` ограничава обема на отговора (без него MEXC връща ЦЯЛАТА история
  // на символа - виж /mexc-diag пробата, хиляди свещи) - +10% буфер над
  // нужния limit, за да покрие евентуални пропуснати/липсващи свещи.
  const start = Math.floor(Date.now() / 1000) - Math.ceil(intervalSec * limit * 1.1);
  const url = `https://api.mexc.com/api/v1/contract/kline/${mexcSymbol}?interval=${mexcInterval}&start=${start}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(MEXC_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`MEXC futures klines ${symbol} ${interval} -> HTTP ${res.status}`);
  const json = await res.json();
  const data = json && json.data;
  if (!json || json.success !== true || !data || !Array.isArray(data.time)) {
    throw new Error(`MEXC futures klines ${symbol} ${interval} -> invalid response`);
  }
  const klines = data.time.map((t, i) => [
    t * 1000, data.realOpen[i], data.realHigh[i], data.realLow[i], data.realClose[i], data.vol[i],
  ]);
  return klines.slice(-limit); // последните `limit` - най-новите, както Binance limit семантиката.
}

// ORCHESTRATOR - извиква Binance (fetchKlinesWorker) за ВСИЧКИТЕ 5 интервала
// наведнъж, и само при провал (Promise.all reject - липсващ Binance Futures
// листинг е най-честата причина) пада към MEXC futures, после MEXC spot.
// Нарочно ВСИЧКИТЕ 5 интервала се пренасочват заедно (не поотделно) - при
// Binance провал причината е почти винаги на ниво символ (не липсва 5m, а
// символът изобщо не съществува там), затова предпочитаме консистентен единен
// източник за целия тик пред смесени данни от различни борси в СЪЩИЯ тик.
async function fetchAllKlinesForSymbol(env, symbol, fetchImpl = fetch) {
  try {
    const [k15, k5, k1h, k4h, k1d] = await Promise.all([
      fetchKlinesWorker(env, symbol, '15m', 200),
      fetchKlinesWorker(env, symbol, '5m', 200),
      fetchKlinesWorker(env, symbol, '1h', 250),
      fetchKlinesWorker(env, symbol, '4h', 500),
      fetchKlinesWorker(env, symbol, '1d', 200),
    ]);
    return { k15, k5, k1h, k4h, k1d, priceSource: 'binance' };
  } catch (binanceErr) {
    try {
      const [k15, k5, k1h, k4h, k1d] = await Promise.all([
        fetchMexcFuturesKlinesRaw(symbol, '15m', 200, fetchImpl),
        fetchMexcFuturesKlinesRaw(symbol, '5m', 200, fetchImpl),
        fetchMexcFuturesKlinesRaw(symbol, '1h', 250, fetchImpl),
        fetchMexcFuturesKlinesRaw(symbol, '4h', 500, fetchImpl),
        fetchMexcFuturesKlinesRaw(symbol, '1d', 200, fetchImpl),
      ]);
      return { k15, k5, k1h, k4h, k1d, priceSource: 'mexc_futures' };
    } catch (mexcFuturesErr) {
      const [k15, k5, k1h, k4h, k1d] = await Promise.all([
        fetchMexcSpotKlinesRaw(symbol, '15m', 200, fetchImpl),
        fetchMexcSpotKlinesRaw(symbol, '5m', 200, fetchImpl),
        fetchMexcSpotKlinesRaw(symbol, '1h', 250, fetchImpl),
        fetchMexcSpotKlinesRaw(symbol, '4h', 500, fetchImpl),
        fetchMexcSpotKlinesRaw(symbol, '1d', 200, fetchImpl),
      ]);
      return { k15, k5, k1h, k4h, k1d, priceSource: 'mexc_spot' };
      // ако и тук хвърли - пропагира нагоре, СЪЩОТО поведение както преди
      // тази промяна (processWatchlistSymbol-овия try/catch пропуска символа
      // този тик) - не въвеждаме нов failure mode, само нов fallback слой.
    }
  }
}

// COVERAGE RANGE - най-ранния/най-късния `at` timestamp сред сканираните
// записи. Чисто observational - показва какъв времеви прозорец реално
// покрива текущата (евентуално truncated) извадка.
function buildCoverageRange(records) {
  if (!records.length) return { coverageStart: null, coverageEnd: null };
  let min = records[0].at, max = records[0].at;
  for (const r of records) {
    if (r.at < min) min = r.at;
    if (r.at > max) max = r.at;
  }
  return { coverageStart: min, coverageEnd: max };
}

// POSSIBLE DUPLICATE EVENT DETECTION (diagnostic-only, НЕ dedup/merge логика -
// re-arm качеството е отделна бъдеща задача) - флагира lifecycle събития за
// СЪЩИЯ symbol+direction+kind, случили се подозрително близо едно до друго
// (под прага по-долу). Технически МОЖЕ да е реален бърз re-arm, но е толкова
// близо до нормалния cron tick интервал, че overlapping/retried invocation е
// поне толкова вероятно обяснение (виж discussion-а "1000PEPEUSDT
// concentration" - наблюдавани gaps от части от секундата). Не премахва и не
// слива записи - само брои ги за видимост.
const DUPLICATE_EVENT_GAP_MS = 5000;
function countPossibleDuplicateEvents(lifecycleRecords, thresholdMs = DUPLICATE_EVENT_GAP_MS) {
  const byKey = {};
  for (const r of lifecycleRecords) {
    const key = `${r.symbol}|${r.direction}|${r.kind}`;
    if (!byKey[key]) byKey[key] = [];
    byKey[key].push(r.at);
  }
  let count = 0;
  for (const key of Object.keys(byKey)) {
    const times = byKey[key].slice().sort((a, b) => a - b);
    for (let i = 1; i < times.length; i++) {
      if (times[i] - times[i - 1] < thresholdMs) count++;
    }
  }
  return count;
}

// UNMATCHED EVALUATION COUNT - ENTRY EVALUATION записи (tcEntryRecords), чийто
// symbol+direction+armedAt НЕ съвпада с symbol+direction+`at` на нито един
// ARMED CREATED запис в ТЕКУЩО сканирания прозорец. Директно обяснява защо
// armedToAnyEvaluationPct (виж buildTcLifecycleSummary по-горе) може да
// надвиши 100%: двете KV namespaces (tclifecycle:/telemetry:) се сканират
// НЕЗАВИСИМО, всяка със собствен MAX_KEYS_SCANNED таван - evaluation за
// ARMED епизод, чийто armed_created попадне извън единия прозорец (но не и
// другия), се брои тук.
//
// PR #141 review fix: composite key (symbol+direction+at), не само `at` -
// избягва cross-symbol/cross-direction колизии при идентичен millisecond
// timestamp. Разчита на канонично синхронизирания state.trendArmed.at (виж
// tcSetupKey/buildTcUniqueConversion коментара по-горе за same fix класа).
function countUnmatchedEvaluations(armedCreatedRecords, tcEntryRecords) {
  const knownArmedKeys = new Set(armedCreatedRecords.map((r) => tcArmedKey(r.symbol, r.direction, r.at)));
  let count = 0;
  for (const r of tcEntryRecords) {
    if (r.armedAt == null) continue;
    if (!knownArmedKeys.has(tcArmedKey(r.symbol, r.direction, r.armedAt))) count++;
  }
  return count;
}

// MISSING LATENCY COUNT - ENTRY EVALUATION записи, изключени от ВСИЧКИ latency
// bucket-и (виж buildTcLatencyBuckets по-горе), защото timeFromArmMin е null -
// легаси записи отпреди PR #105 деплоя (виж коментара при
// TC_ARM_TO_ENTRY_LATENCY_BUCKETS по-горе: "не се реконструира"). Директно
// обяснява "982 observations от 1026 evaluations" разликата.
function countMissingLatency(tcEntryRecords) {
  return tcEntryRecords.filter((r) => r.timeFromArmMin == null).length;
}

// AGGREGATION POPULATION - чиста документация-като-данни (виж discussion-а:
// лесно се чете /tc-lifecycle резултата като "целия Entry Engine", докато той
// е ИЗКЛЮЧИТЕЛНО TREND CONTINUATION - MEAN REVERSION живее само в /telemetry,
// разпознаваем по setupMode:'mean_reversion'). Нулева логика, само описание
// за consumer-а на JSON отговора.
const TC_LIFECYCLE_AGGREGATION_POPULATION = {
  lifecycle: "trend_continuation ONLY (tclifecycle: namespace) - mean_reversion SETUP/ARMED/RESET не се записва тук",
  entryEvaluation: "trend_continuation ONLY (telemetry: записи, филтрирани по ':trend_continuation' суфикс)",
  note: 'За mean_reversion виж /telemetry endpoint-а директно (setupMode==="mean_reversion")',
};

function buildTcIntegrityDiagnostics(lifecycleRecords, tcEntryRecords, lifecycleTruncated, telemetryTruncated) {
  const setupCreatedRecords = lifecycleRecords.filter((r) => r.kind === 'setup_created');
  const armedCreatedRecords = lifecycleRecords.filter((r) => r.kind === 'armed_created');
  // Смятани ЕДИН път тук, после реюзвани И от buildTcCohortStatus, И от
  // върнатия обект по-долу - избягва разминаване между "какво решава
  // cohortStatus" и "какво вижда consumer-ът" (FINAL REVIEW CORRECTION).
  const nullEpisodeIdCount = tcEntryRecords.filter((r) => r.episodeId == null).length;
  const missingEpisodeIds = buildTcMissingEpisodeIds(setupCreatedRecords, armedCreatedRecords);
  const unmatchedEvaluationCount = countUnmatchedEvaluations(armedCreatedRecords, tcEntryRecords);
  const cohort = buildTcCohortStatus({
    scanTruncated: !!lifecycleTruncated || !!telemetryTruncated,
    setupCreatedRecords, armedCreatedRecords,
    missingEpisodeIds, unmatchedEvaluationCount, nullEpisodeIdCount,
  });
  return {
    recordsReturned: lifecycleRecords.length,
    // KV .list() не дава надежден общ брой отвъд вече сканираното - не се
    // измисля стойност (insufficient_data правило).
    recordsAvailable: null,
    isTruncated: { lifecycle: !!lifecycleTruncated, entryEvaluation: !!telemetryTruncated },
    // PR #141 review fix - виж buildTcCohortStatus по-горе: 0-100%
    // conversionMetrics по-долу остава ВЯРНО смятан дори при truncation
    // (composite keys, не inflated event ratio), но денoминаторът може да е
    // частичен - cohortStatus прави това явно, вместо да подвежда consumer-а
    // да приема partial window като "цялата история". cohortScanComplete/
    // cohortLineageComplete стоят РАЗГРАНИЧЕНИ (FINAL REVIEW CORRECTION) -
    // scan завършен ≠ lineage проследим.
    cohortStatus: cohort.status,
    cohortScanComplete: cohort.scanComplete,
    cohortLineageComplete: cohort.lineageComplete,
    ...buildCoverageRange(lifecycleRecords),
    nullEpisodeIdCount,
    missingEpisodeIds,
    duplicateEventCount: countPossibleDuplicateEvents(lifecycleRecords),
    missingLatencyCount: countMissingLatency(tcEntryRecords),
    unmatchedEvaluationCount,
    aggregationPopulation: TC_LIFECYCLE_AGGREGATION_POPULATION,
    conversionMetrics: buildTcConversionMetrics(setupCreatedRecords, armedCreatedRecords, tcEntryRecords),
  };
}

// /telemetry sibling на buildTcIntegrityDiagnostics по-горе (ЕТАП 1) - покрива
// ВСИЧКИ decision записи (mean_reversion + trend_continuation + veto), не само
// TC. setupModeMissingCount - записи с непознато/липсващо setupMode (нито
// 'mean_reversion', нито 'trend_continuation') - легаси записи отпреди
// setupMode полето, виж discussion-а.
function buildTelemetryIntegrityDiagnostics(records, truncated) {
  return {
    ...buildCoverageRange(records),
    isTruncated: !!truncated,
    setupModeMissingCount: records.filter((r) => r.setupMode !== 'mean_reversion' && r.setupMode !== 'trend_continuation').length,
  };
}

// ENTRY ENGINE STAGE DIRECTION COUNTS - diagnostic-only брояч на LONG/SHORT
// разпределението на SETUP/ARMED (не само терминалния ENTRY, виж
// buildTelemetryRecord по-горе) - единствения начин да разберем дали SHORT
// bias-ът е upstream (липсва LONG още при SETUP) или се филтрира едва на
// ENTRY TRIGGER (Stage 3) гейта. Чист pure reducer - KV wiring-ът е в
// scanSymbolSignals (виж "STAGE DIRECTION COUNTS" коментара там), best-effort
// и напълно изолиран от CORE (никога не хвърля нагоре).
function incrementStageDirectionCount(counts, stage, direction) {
  const base = (counts && typeof counts === 'object') ? counts : {};
  const prevSetup = (base.setup && typeof base.setup === 'object') ? base.setup : {};
  const prevArmed = (base.armed && typeof base.armed === 'object') ? base.armed : {};
  const next = {
    setup: { long: prevSetup.long || 0, short: prevSetup.short || 0 },
    armed: { long: prevArmed.long || 0, short: prevArmed.short || 0 },
  };
  if ((stage === 'setup' || stage === 'armed') && (direction === 'long' || direction === 'short')) {
    next[stage][direction]++;
  }
  return next;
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

// VALUE MIGRATION - огледално на auctionCanFire/markAuctionFired по-горе (LIVE-
// style, без candleTime), собствен KV state ключ (state.migration).
function migrationCanFire(state, key, direction) {
  return canFireWithHysteresis(state.migration, key, direction);
}
function markMigrationFired(state, key, direction) {
  state.migration = { key, direction, at: Date.now() };
}

// ═══ IDEA 08 - "LIQUIDATION GRAVITY" ═══════════════════════════════════════════
// Worker-only (огледално на IDEA 06/PHASE CYCLE ENGINE прецедент - виж git
// history) - за разлика от Volume Profile Engine (строи се НАНОВО всеки тик от
// вече изтеглени свещи), тук профилът се НАТРУПВА постоянно в KV между
// тиковете, месеци напред. Причината: Binance klines може да се преизтеглят
// назад по всяко време (история), но CoinGlass `/liquidation/order` връща само
// последните 7 дни И максимум 200 записа на заявка - НЯМА начин да се построи
// профил еднократно от миналото, той расте единствено напред във времето,
// натрупвайки новите ликвидации тик по тик (виж accumulateLiquidationGravity).
// Затова профилът структурно не може да съществува извън persistent KV state -
// UI-то (signal-scanner.html) няма собствено персистентно съхранение и не се
// мирorира там, същата логика като PHASE CYCLE/RELOAD.
//
// Логаритмични (не линейни) ценови кошчета - за разлика от Volume Profile
// buckets (фиксиран линеен диапазон от ЕДНА моментна снимка свещи), тук
// профилът обхваща месеци движение на цената без предварително известен
// диапазон, затова процентно-базирано (log-scale) кошче е единственият начин
// да остане смислено сравним, докато цената се движи през времето.
const LIQ_GRAVITY_BUCKET_PCT = 0.005; // 0.5% логаритмична ширина на кошче
const LIQ_GRAVITY_PROXIMITY_PCT = 2; // "наближава" клъстер = под 2% разстояние - първоначална преценка, нужна калибрация
const LIQ_GRAVITY_CLUSTER_MIN_USD = 2000000; // 2 млн. USD натрупани в кошче = "силен" клъстер - първоначална преценка, нужна калибрация

function priceToLiqBucket(price) {
  if (!(price > 0)) return null;
  return Math.round(Math.log(price) / Math.log(1 + LIQ_GRAVITY_BUCKET_PCT));
}
function liqBucketToPrice(bucketIndex) {
  return Math.pow(1 + LIQ_GRAVITY_BUCKET_PCT, bucketIndex);
}

// Натрупва само НОВИТЕ поръчки (o.time > lastSeenTime) в state.liqGravity.buckets
// - вика се веднъж на тик, БЕЗ да пресмята нищо наново, само добавя delta.
// Мутира state directly (както buildUpWindow/reloadWindow другаде в този файл).
function accumulateLiquidationGravity(state, orders) {
  if (!state.liqGravity) state.liqGravity = { buckets: {}, lastSeenTime: 0 };
  const g = state.liqGravity;
  if (!Array.isArray(orders)) return;
  let maxTime = g.lastSeenTime;
  for (const o of orders) {
    if (!(o.time > g.lastSeenTime) || !(o.price > 0) || !(o.usdValue > 0)) continue;
    const bucket = priceToLiqBucket(o.price);
    if (bucket == null) continue;
    g.buckets[bucket] = (g.buckets[bucket] || 0) + o.usdValue;
    if (o.time > maxTime) maxTime = o.time;
  }
  g.lastSeenTime = maxTime;
}

// Намира най-близкия "силен" клъстер (кошче с натрупан USD обем >= usdMin) до
// текущата цена - null, ако profile-ът е празен или няма нито едно кошче над прага.
function findNearestLiquidationCluster(state, price, opts = {}) {
  const usdMin = opts.usdMin ?? LIQ_GRAVITY_CLUSTER_MIN_USD;
  const g = state?.liqGravity;
  if (!g || !g.buckets || price == null) return null;
  let best = null, bestDist = Infinity;
  for (const key of Object.keys(g.buckets)) {
    const usd = g.buckets[key];
    if (usd < usdMin) continue;
    const bucketPrice = liqBucketToPrice(Number(key));
    const dist = Math.abs(bucketPrice - price);
    if (dist < bestDist) { bestDist = dist; best = { price: bucketPrice, usd }; }
  }
  return best;
}

// Score 0-4: hard factor (OI/CVD потвърждение на посоката) гейтва tier-а
// изцяло (виж getLiquidationGravityTier) - огледално на TRAP/AUCTION/MIGRATION.
function calcLiquidationGravityScore({ price, cluster, oiDeltaPct, takerDelta, volAccel }) {
  if (price == null || !(price > 0) || !cluster) {
    return { longScore: 0, shortScore: 0, hasHardFactorLong: false, hasHardFactorShort: false, distancePct: null, clusterPrice: null, clusterUsd: null };
  }
  const distancePct = ((cluster.price - price) / price) * 100;
  const absDistance = Math.abs(distancePct);
  const isNear = absDistance <= LIQ_GRAVITY_PROXIMITY_PCT;
  const direction = distancePct > 0 ? 'long' : 'short'; // клъстер НАД цената -> цената приближава го отдолу (LONG посока на движение натам)

  const oiConfirmLong = oiDeltaPct != null && oiDeltaPct > 0;
  const oiConfirmShort = oiDeltaPct != null && oiDeltaPct < 0;
  const cvdConfirmLong = takerDelta != null && takerDelta > 0;
  const cvdConfirmShort = takerDelta != null && takerDelta < 0;
  const volOK = volAccel != null && volAccel.tier !== 'none';

  const hasHardFactorLong = isNear && direction === 'long' && (oiConfirmLong || cvdConfirmLong);
  const hasHardFactorShort = isNear && direction === 'short' && (oiConfirmShort || cvdConfirmShort);

  let longScore = 0, shortScore = 0;
  if (isNear && direction === 'long') longScore += 2;
  if (isNear && direction === 'short') shortScore += 2;
  if (volOK) { longScore++; shortScore++; }
  if (cluster.usd >= LIQ_GRAVITY_CLUSTER_MIN_USD * 2) { if (direction === 'long') longScore++; if (direction === 'short') shortScore++; }

  return { longScore, shortScore, hasHardFactorLong, hasHardFactorShort, distancePct, clusterPrice: cluster.price, clusterUsd: cluster.usd };
}

const LIQ_GRAVITY_LABELS = {
  none: null,
  watch: '🧲 LIQUIDATION GRAVITY WATCH',
  confirmed: '🧲 LIQUIDATION GRAVITY CONFIRMED',
};
// Максимален score е 4 (2т посока+близост + 1т обем + 1т особено силен клъстер), огледално на getTrapTier по-горе.
function getLiquidationGravityTier(score, hasHardFactor) {
  if (!hasHardFactor) return 'none';
  if (score >= 4) return 'confirmed';
  if (score >= 3) return 'watch';
  return 'none';
}

// LIQUIDATION GRAVITY - огледално на auctionCanFire/markAuctionFired по-горе
// (LIVE-style, без candleTime), собствен KV state ключ (state.liqGravityFired -
// различен от state.liqGravity по-горе, който пази самия натрупан профил).
function liqGravityCanFire(state, key, direction) {
  return canFireWithHysteresis(state.liqGravityFired, key, direction);
}
function markLiqGravityFired(state, key, direction) {
  state.liqGravityFired = { key, direction, at: Date.now() };
}

// Чист helper (лесен за unit тест) за PUBLIC GRAVITY SNAPSHOT - виж call
// site-а в scanSymbolSignals и /liq-gravity-public endpoint-а по-долу.
// direction тук е ЗНАКЪТ на distancePct директно (клъстер НАД цената ->
// цената вероятно се тегли НАГОРЕ натам = 'long'), а НЕ liqGravityDirection
// (която е резултат от longScore>=shortScore сравнение и е безсмислена,
// когато cluster е null и двата score-а са 0).
function buildLiqGravityPublicSnapshot({ tier, distancePct, clusterPrice, clusterUsd, price }) {
  if (clusterPrice == null) return undefined;
  return {
    tier, direction: distancePct > 0 ? 'long' : 'short', distancePct, clusterPrice, clusterUsd, price, at: Date.now(),
  };
}

// ═══ LIQUIDATION CLUSTER OUTCOME TRACKER ═══════════════════════════════════════
// (виж discussion-а "клъстер срещу контролна група, статистическо предимство")
// Observational-only, напълно отделен от production GRAVITY пътя - само
// READ-peek на вече съществуващия state.liqGravity.buckets профил (виж IDEA
// 08 по-горе), НИКОГА writes там. Собствен KV namespace (clustertrack:/
// clusterevent:, виж wiring-а по-долу в бъдещ Stage 2) - нулево въздействие
// върху sigstate:/liqGravityPublic/liqGravityFired/calcLiqVeto/ENTRY/VETO.
//
// originTag fresh/legacy = КЪДЕ са се случили ИСТОРИЧЕСКИ ликвидации на дадено
// ценово ниво - НЕ прогноза за бъдещи ликвидации. liqGravity.buckets никога
// не се нулира, затова при ПЪРВОТО пускане (без съществуващ ledger) всяко
// кошче, което вече е над прага, се маркира 'legacy' (originKnown:false,
// истинското му раждане е неизвестно). Само кошче, пресичащо прага СЛЕД тази
// baseline снимка, се брои за 'fresh' (originKnown:true, точен bornAt).
const CLUSTER_TRACK_PROXIMITY_PCT = LIQ_GRAVITY_PROXIMITY_PCT; // СЪЩИЯТ 2% радиус като production GRAVITY detection - клъстер срещу контрола остават сравними "ябълки с ябълки"
const CLUSTER_TRACK_NEGLIGIBLE_RATIO = 0.1; // кошче под 10% от прага = "очевидно празно" -> контролна страна
const CLUSTER_TRACK_WATCH_RATIO = 0.5; // следим "наближаващи" кошчета (>=50% от прага) само за formation latency - не всяко нулево кошче
const CLUSTER_TRACK_MAX_AGE_DAYS = 30;
const CLUSTER_TRACK_MAX_AGE_MS = CLUSTER_TRACK_MAX_AGE_DAYS * 24 * 3600000;

// Еднократна baseline снимка (само когато НЯМА съществуващ ledger) - всички
// кошчета ВЕЧЕ над прага влизат като 'legacy', БЕЗ births (не submit-ваме
// лъжливи "fresh" събития само защото за първи път четем стар профил).
function buildClusterLedgerBaseline(buckets) {
  const ledger = {};
  for (const [bucketKey, usd] of Object.entries(buckets || {})) {
    if (usd >= LIQ_GRAVITY_CLUSTER_MIN_USD) {
      ledger[bucketKey] = {
        originTag: 'legacy', originKnown: false, firstNonZeroAt: null,
        bornAt: null, bornUsd: usd, birthLatencyMin: null, lastUsd: usd,
      };
    }
  }
  return ledger;
}

// Обновява ledger-а на тик спрямо текущите buckets. Връща {ledger, births} -
// births = САМО кошчета, пресекли прага ЗА ПЪРВИ ПЪТ СЛЕД baseline (fresh).
// birthLatencyMin (точка 1 от уточненията) се смята само ако кошчето вече е
// било наблюдавано под прага (firstNonZeroAt е known) - иначе null (честно
// "не е наблюдавано", не предположение).
function updateClusterLedger(prevLedger, buckets, now) {
  const ledger = { ...prevLedger };
  const births = [];
  for (const [bucketKey, usd] of Object.entries(buckets || {})) {
    const entry = ledger[bucketKey];
    if (!entry) {
      if (usd >= LIQ_GRAVITY_CLUSTER_MIN_USD) {
        ledger[bucketKey] = {
          originTag: 'fresh', originKnown: true, firstNonZeroAt: null,
          bornAt: now, bornUsd: usd, birthLatencyMin: null, lastUsd: usd,
        };
        births.push({ bucketKey, bornAt: now, bornUsd: usd, birthLatencyMin: null });
      } else if (usd >= LIQ_GRAVITY_CLUSTER_MIN_USD * CLUSTER_TRACK_WATCH_RATIO) {
        ledger[bucketKey] = {
          originTag: null, originKnown: true, firstNonZeroAt: now,
          bornAt: null, bornUsd: null, birthLatencyMin: null, lastUsd: usd,
        };
      }
      continue; // под watch прага - не си струва да следим (евтин ledger)
    }
    // ВАЖНО: само 'watch'-зона записи (originTag null - наблюдавани под прага,
    // още некласифицирани) могат да се "повишат" до fresh. 'legacy' записи
    // (от baseline, bornAt също null, но originTag='legacy') НИКОГА не се
    // прекласифицират - иначе baseline клъстер би станал лъжливо "fresh" на
    // следващия тик, само защото пак е над прага (виж точка 1 от уточненията).
    if (entry.originTag == null && usd >= LIQ_GRAVITY_CLUSTER_MIN_USD) {
      const birthLatencyMin = entry.firstNonZeroAt != null ? (now - entry.firstNonZeroAt) / 60000 : null;
      ledger[bucketKey] = {
        ...entry, originTag: 'fresh', originKnown: true,
        bornAt: now, bornUsd: usd, birthLatencyMin, lastUsd: usd,
      };
      births.push({ bucketKey, bornAt: now, bornUsd: usd, birthLatencyMin });
    } else {
      ledger[bucketKey] = { ...entry, lastUsd: usd };
    }
  }
  return { ledger, births };
}

// За дадена страна ('above'|'below' спрямо текущата цена) връща ДВЕ
// независими селекции - { cluster, control } - всяка или null. Огледално на
// findNearestLiquidationCluster по-горе, но разделя на клъстер/контрола
// СИМЕТРИЧНО (точка 3 от уточненията): едно и също търсене (радиус, страна),
// само прагът за квалификация се различава. Сивата зона между
// CLUSTER_TRACK_NEGLIGIBLE_RATIO и 100% от прага НАРОЧНО не се брои за нищо -
// не искаме изкуствено предимство за никоя от двете групи.
function selectTrackedLevelForSide(buckets, price, side) {
  if (!buckets || price == null || !(price > 0)) return { cluster: null, control: null };
  const maxDist = price * (CLUSTER_TRACK_PROXIMITY_PCT / 100);
  let bestCluster = null, bestClusterDist = Infinity;
  let bestControl = null, bestControlDist = Infinity;
  for (const key of Object.keys(buckets)) {
    const usd = buckets[key];
    const bucketPrice = liqBucketToPrice(Number(key));
    const signedDist = bucketPrice - price;
    const bucketSide = signedDist > 0 ? 'above' : (signedDist < 0 ? 'below' : null);
    if (bucketSide !== side) continue;
    const absDist = Math.abs(signedDist);
    if (absDist > maxDist) continue;
    if (usd >= LIQ_GRAVITY_CLUSTER_MIN_USD) {
      if (absDist < bestClusterDist) { bestClusterDist = absDist; bestCluster = { bucketKey: key, usd, price: bucketPrice }; }
    } else if (usd < LIQ_GRAVITY_CLUSTER_MIN_USD * CLUSTER_TRACK_NEGLIGIBLE_RATIO) {
      if (absDist < bestControlDist) { bestControlDist = absDist; bestControl = { bucketKey: key, usd, price: bucketPrice }; }
    }
  }
  return { cluster: bestCluster, control: bestControl };
}

// Отваря нов "слот" (cluster или control) за една страна - фиксира
// levelPrice/bucketKey за ЦЕЛИЯ живот на слота (не пре-селектираме "по-добър"
// bucket, докато слот е отворен - избягва flip-flop и държи точно 1 слот на
// side+kind, виж точка 5 от уточненията - максимум 4 слота общо на символ).
function openLevelLifecycle({ symbol, side, kind, selection, ledgerEntry, now, price }) {
  const base = {
    symbol, kind, side, bucketKey: selection.bucketKey, levelPrice: selection.price,
    openedAt: now, lastObservedAt: now, lastObservedPrice: price,
    phase: 'none', firstApproachAt: null, firstTouchAt: null,
    peakProximityPct: Math.abs((price - selection.price) / selection.price * 100),
    closedAt: null, closePrice: null, closeReason: null, bouncedAt: null,
    currentUsd: selection.usd,
  };
  if (kind !== 'cluster') {
    return { ...base, originTag: null, originKnown: null, bornAt: null, bornUsd: null, birthLatencyMin: null };
  }
  return {
    ...base,
    originTag: ledgerEntry?.originTag ?? 'legacy',
    originKnown: ledgerEntry?.originKnown ?? false,
    bornAt: ledgerEntry?.bornAt ?? null,
    bornUsd: ledgerEntry?.bornUsd ?? selection.usd,
    birthLatencyMin: ledgerEntry?.birthLatencyMin ?? null,
  };
}

// Единствената state-machine стъпка за един отворен слот - основава се
// ИЗКЛЮЧИТЕЛНО на реално наблюдаваната цена на този тик (точка 2 от
// уточненията): 'touched' се отчита само ако цената РЕАЛНО е паднала в
// кошчето на нивото; пробив без наблюдавано docosване по-рано е 'broken_gap'
// (пропуснат между тикове), пробив СЛЕД наблюдавано 'touched' е
// 'broken_confirmed'. 'bounced' се отчита само ако слотът вече е бил в
// approaching/touched фаза и после реално се е отдалечил извън зоната, без
// пробив. Нищо не се "довъобразява" за това, което е станало между тиковете.
function stepLevelLifecycle(slot, observedPrice, now) {
  if (!slot || slot.closedAt != null) return slot;
  const levelPrice = slot.levelPrice;
  const distPct = (observedPrice - levelPrice) / levelPrice * 100;
  // Закръглено до 2 знака - избягва KV WRITE само заради незначим float шум
  // в наблюдаваната цена, без да губи реалната прецизност на разстоянието
  // (виж уточнение 4/5 - минимален KV budget).
  const absDistPct = Math.round(Math.abs(distPct) * 100) / 100;
  const inBucket = priceToLiqBucket(observedPrice) === priceToLiqBucket(levelPrice);
  // slot.side = страната на НИВОТО спрямо цената ПРИ отваряне ('above' =
  // нивото е над цената) -> цената тръгва от ОБРАТНАТА страна на самото ниво.
  // "Пробив" = знакът на (цена - ниво) се обръща спрямо това начално
  // очакване - НЕ спрямо последния тик (виж уточнение 2).
  const expectedSign = slot.side === 'above' ? -1 : 1;
  const currSign = distPct > 0 ? 1 : (distPct < 0 ? -1 : expectedSign);
  const peakImproved = slot.peakProximityPct == null || absDistPct < slot.peakProximityPct;
  const peak = (s) => (peakImproved ? { peakProximityPct: absDistPct } : {});

  // Докосване (реално наблюдавано попадане в кошчето на нивото) има приоритет
  // пред break-проверката - докато цената е В кошчето на нивото, тя е "на"
  // нивото, не "отвъд" него, независимо от дребен знак шум на границата.
  if (inBucket) {
    if (slot.phase === 'touched' && slot.firstTouchAt != null && !peakImproved) return slot; // вече стабилно touched - нищо ново за запис
    return {
      ...slot, ...peak(slot), phase: 'touched',
      firstTouchAt: slot.firstTouchAt ?? now, firstApproachAt: slot.firstApproachAt ?? now,
      lastObservedAt: now, lastObservedPrice: observedPrice,
    };
  }

  if (currSign !== expectedSign) {
    return {
      ...slot, ...peak(slot), closedAt: now, closePrice: observedPrice,
      closeReason: slot.phase === 'touched' ? 'broken_confirmed' : 'broken_gap',
      lastObservedAt: now, lastObservedPrice: observedPrice,
    };
  }

  if (absDistPct <= CLUSTER_TRACK_PROXIMITY_PCT) {
    if ((slot.phase === 'approaching' || slot.phase === 'touched') && slot.firstApproachAt != null && !peakImproved) return slot; // стабилно приближение - нищо ново
    return {
      ...slot, ...peak(slot), phase: slot.phase === 'touched' ? 'touched' : 'approaching',
      firstApproachAt: slot.firstApproachAt ?? now,
      lastObservedAt: now, lastObservedPrice: observedPrice,
    };
  }

  if (slot.phase === 'approaching' || slot.phase === 'touched') {
    return {
      ...slot, ...peak(slot), closedAt: now, closePrice: observedPrice,
      closeReason: 'bounced', bouncedAt: now,
      lastObservedAt: now, lastObservedPrice: observedPrice,
    };
  }
  return slot; // далеч, никога не е приближавала - нищо ново за запис
}

function isLevelLifecycleExpired(slot, now) {
  return !!slot && slot.closedAt == null && (now - slot.openedAt) >= CLUSTER_TRACK_MAX_AGE_MS;
}
function expireLevelLifecycle(slot, now) {
  return { ...slot, closedAt: now, closePrice: slot.lastObservedPrice ?? null, closeReason: 'expired' };
}

// Финализира затворен слот за persist - добавя durationMin, иначе byte-same
// на слота (всички milestone timestamps вече са в него).
function finalizeClusterLifecycleRecord(slot) {
  return { ...slot, durationMin: slot.closedAt != null ? (slot.closedAt - slot.openedAt) / 60000 : null };
}

// Главната чиста функция за ЕДИН символ на ЕДИН тик - не прави I/O. Взема
// предишното tracker състояние (ledger + до 4 отворени слота) + текущите
// liqGravity.buckets (READ-peek, никога мутация) + текущата цена, връща
// новото състояние + новородени кошчета (births) + финализирани (затворени
// този тик) lifecycle записи, готови за persist в Stage 2.
function advanceClusterTracking(prevState, symbol, buckets, price, now) {
  // prevState (не placeholder {ledger:{},slots:{}}) - невалидна цена с ПРАЗНО
  // предходно състояние не бива да създава какво да е за запис (виж
  // trackSymbolClusterOutcome - null nextState изрично пропуска write).
  if (!(price > 0)) return { nextState: prevState, births: [], closedRecords: [] };

  const isFirstRun = !prevState;
  const prevLedger = prevState?.ledger || {};
  const { ledger, births } = isFirstRun
    ? { ledger: buildClusterLedgerBaseline(buckets), births: [] }
    : updateClusterLedger(prevLedger, buckets, now);

  const prevSlots = prevState?.slots || {};
  const nextSlots = {};
  const closedRecords = [];

  for (const side of ['above', 'below']) {
    const selection = selectTrackedLevelForSide(buckets, price, side);
    for (const kind of ['cluster', 'control']) {
      const slotKey = `${side}_${kind}`;
      let slot = prevSlots[slotKey] || null;
      if (slot) {
        slot = stepLevelLifecycle(slot, price, now);
        if (slot.closedAt == null && isLevelLifecycleExpired(slot, now)) slot = expireLevelLifecycle(slot, now);
        if (slot.closedAt != null) {
          closedRecords.push(finalizeClusterLifecycleRecord(slot));
          slot = null;
        }
      }
      if (!slot) {
        const sel = selection[kind];
        if (sel) {
          const ledgerEntry = kind === 'cluster' ? ledger[sel.bucketKey] : null;
          slot = openLevelLifecycle({ symbol, side, kind, selection: sel, ledgerEntry, now, price });
        }
      }
      nextSlots[slotKey] = slot;
    }
  }

  return { nextState: { ledger, slots: nextSlots }, births, closedRecords };
}

// Stage 2 - KV wiring. ЕДИН KV ключ на символ (`clustertrack:<symbol>`) пази
// ledger-а + до 4 отворени слота - НЕ отделен запис на тик (виж точка 4/5 от
// уточненията). WRITE само ако сериализираното съдържание РЕАЛНО се е
// променило (read-modify-write в рамките на ЕДНО извикване на
// scanSymbolSignals за този символ - виж call site-а по-долу - никога два
// пъти в една инвокация, огледално на liqdiag:/sigstate: прецедента).
// Финализирани (затворени този тик) lifecycle записи се пишат по ЕДИН
// отделен KV ключ всеки - рядко събитие, НЕ на всеки тик.
const CLUSTER_TRACK_KV_PREFIX = 'clustertrack:';
const CLUSTER_EVENT_KV_PREFIX = 'clusterevent:';
function clusterTrackKey(symbol) { return `${CLUSTER_TRACK_KV_PREFIX}${symbol}`; }
function clusterEventKey(record) { return `${CLUSTER_EVENT_KV_PREFIX}${record.symbol}:${record.openedAt}:${record.side}_${record.kind}`; }

// CHRONOLOGICAL INDEX (2026-12-03, собственик одобри след tagoutcome/
// mr-episodes прецедентите). `clusterevent:{symbol}:{openedAt}:...` сортира
// лексикографски по SYMBOL първо, НЕ по време - "последните 500" от un-
// индексиран scan са произволна 500-ка от символи, започващи рано по
// азбучен ред, не действително последните по closedAt. Отделен append-only
// глобален индекс (пише се ЕДНОКРАТНО при създаване на записа, ключът не се
// презаписва по-късно) дава истинска хронология без да разчита на
// лексикографски ред. FIFO капнат на CLUSTER_EVENT_INDEX_MAX (съхранение),
// четенето през CLUSTER_EVENT_READ_MAX (по-малко, за да остане бързо).
const CLUSTER_EVENT_INDEX_KEY = 'clustereventindex';
const CLUSTER_EVENT_INDEX_MAX = 10000;
const CLUSTER_EVENT_READ_MAX = 2000;
async function appendClusterEventIndex(env, key) {
  if (!env.ALERT_STATE || !key) return;
  const raw = await env.ALERT_STATE.get(CLUSTER_EVENT_INDEX_KEY);
  let keys = raw ? JSON.parse(raw) : [];
  if (keys.includes(key)) return;
  keys.push(key);
  if (keys.length > CLUSTER_EVENT_INDEX_MAX) keys = keys.slice(keys.length - CLUSTER_EVENT_INDEX_MAX);
  await env.ALERT_STATE.put(CLUSTER_EVENT_INDEX_KEY, JSON.stringify(keys));
}
async function loadClusterEventsFromIndex(env, maxRecords = CLUSTER_EVENT_READ_MAX) {
  if (!env.ALERT_STATE) return { records: [], truncated: false, totalIndexed: 0 };
  const raw = await env.ALERT_STATE.get(CLUSTER_EVENT_INDEX_KEY);
  const allKeys = raw ? JSON.parse(raw) : [];
  const truncated = allKeys.length > maxRecords;
  const keys = truncated ? allKeys.slice(allKeys.length - maxRecords) : allKeys;
  // CONCURRENCY FIX (2026-12-04) - виж loadRotationEventsFromIndex по-горе.
  const raws = await fetchKeysBatched(env, keys);
  const records = [];
  for (const raw2 of raws) {
    if (!raw2) continue;
    try { records.push(JSON.parse(raw2)); } catch (e) { /* damaged record - skip */ }
  }
  return { records, truncated, totalIndexed: allKeys.length };
}

// Извиква се от scanSymbolSignals (виж wiring-а там, редом до
// runLiqShadowDiagnostics) - САМО READ-peek на liqGravity.buckets, подадени
// отвън като обикновен обект (НЕ самия `state`). Никога не хвърля - грешка
// тук е изолирана и не може да прекъсне ENTRY/VETO пътя (огледално на
// runLiqShadowDiagnostics по-долу).
async function trackSymbolClusterOutcome(env, symbol, buckets, price, now = Date.now()) {
  try {
    if (!env?.ALERT_STATE) return null;
    const key = clusterTrackKey(symbol);
    const raw = await env.ALERT_STATE.get(key);
    const prevState = raw ? JSON.parse(raw) : null;
    const { nextState, closedRecords } = advanceClusterTracking(prevState, symbol, buckets, price, now);
    if (nextState != null) {
      const nextRaw = JSON.stringify(nextState);
      if (nextRaw !== raw) await env.ALERT_STATE.put(key, nextRaw);
    }
    for (const record of closedRecords) {
      const key = clusterEventKey(record);
      await env.ALERT_STATE.put(key, JSON.stringify(record));
      await appendClusterEventIndex(env, key);
    }
    return { nextState, closedRecords };
  } catch (e) {
    console.error('trackSymbolClusterOutcome error:', e);
    return null;
  }
}

// Stage 3 - АНАЛИЗ (чиста логика, без I/O, без wiring никъде - викана е РЪЧНО
// по-късно, когато има достатъчно натрупани `clusterevent:*` записи, виж
// discussion-а "клъстер срещу контролна група"). Взема вече извлечени
// затворени lifecycle записи (напр. от `/cluster-diagnostics` `closed`
// масива) и смята дали клъстер (срещу контрола) и fresh (срещу legacy)
// наистина се различават по изход - БЕЗ да пипа production state/KV/cron.
//
// Под този брой затворени случаи в група - резултата носи lowSample:true,
// за да не вадим категорични изводи от шепа наблюдения (виж уточнението за
// "без прибързани заключения").
const CLUSTER_OUTCOME_MIN_SAMPLE = 20;
const CLUSTER_OUTCOME_REASONS = ['broken_gap', 'broken_confirmed', 'bounced', 'expired'];

// Честотно разпределение на изходите + средни стойности за ЕДНА група затворени
// записи - чист агрегат, огледален на buildOutcomeStatsForField/buildLiqDiagSummary
// по-горе (same "брой + rate + lowSample" прецедент).
function buildOutcomeRateStats(records) {
  const list = Array.isArray(records) ? records : [];
  const n = list.length;
  const counts = Object.fromEntries(CLUSTER_OUTCOME_REASONS.map(r => [r, 0]));
  let durationSum = 0, durationCount = 0;
  let peakSum = 0, peakCount = 0;
  for (const r of list) {
    if (r && CLUSTER_OUTCOME_REASONS.includes(r.closeReason)) counts[r.closeReason]++;
    if (r && typeof r.durationMin === 'number') { durationSum += r.durationMin; durationCount++; }
    if (r && typeof r.peakProximityPct === 'number') { peakSum += r.peakProximityPct; peakCount++; }
  }
  const rates = Object.fromEntries(CLUSTER_OUTCOME_REASONS.map(r => [r, n > 0 ? counts[r] / n : null]));
  return {
    sampleSize: n,
    lowSample: n < CLUSTER_OUTCOME_MIN_SAMPLE,
    counts, rates,
    avgDurationMin: durationCount > 0 ? durationSum / durationCount : null,
    avgPeakProximityPct: peakCount > 0 ? peakSum / peakCount : null,
  };
}

// Разделя затворените записи на cluster_fresh / cluster_legacy / control -
// 'control' записите нямат originTag (винаги null, виж openLevelLifecycle),
// затова не се делят на fresh/legacy. Непознат/липсващ originTag на cluster
// запис пада в cluster_legacy (консервативно - "неизвестен произход", никога
// невярно отчетен като "fresh").
function groupClusterOutcomeRecords(records) {
  const groups = { cluster_fresh: [], cluster_legacy: [], control: [] };
  for (const r of (Array.isArray(records) ? records : [])) {
    if (!r) continue;
    if (r.kind === 'control') groups.control.push(r);
    else if (r.kind === 'cluster') groups[r.originTag === 'fresh' ? 'cluster_fresh' : 'cluster_legacy'].push(r);
  }
  return groups;
}

function buildClusterOutcomeSummary(records) {
  const groups = groupClusterOutcomeRecords(records);
  return Object.fromEntries(Object.entries(groups).map(([key, recs]) => [key, buildOutcomeRateStats(recs)]));
}

// Сравнява две вече изчислени групи (buildOutcomeRateStats резултати) -
// разлика rate по rate + lowConfidence, щом ЕДИН от двата sample-а е под
// CLUSTER_OUTCOME_MIN_SAMPLE (виж уточнението - не вадим извод от малка извадка).
function compareOutcomeGroups(a, b, labels = {}) {
  const rateDiff = Object.fromEntries(CLUSTER_OUTCOME_REASONS.map(r => [
    r, (a.rates[r] == null || b.rates[r] == null) ? null : a.rates[r] - b.rates[r],
  ]));
  return {
    labelA: labels.labelA ?? null, labelB: labels.labelB ?? null,
    sampleSizeA: a.sampleSize, sampleSizeB: b.sampleSize,
    lowConfidence: a.lowSample || b.lowSample,
    rateDiff,
  };
}

// Главната входна точка за Етап 3 - взема СУРОВ списък затворени lifecycle
// записи (напр. combined `closed` от /cluster-diagnostics за произволен брой
// символи) и връща пълната разбивка + двете сравнения, които интересуват:
// клъстер-срещу-контрола и fresh-срещу-legacy (само вътре в cluster групата).
function buildClusterVsControlComparison(records) {
  const breakdown = buildClusterOutcomeSummary(records);
  const clusterAll = buildOutcomeRateStats((Array.isArray(records) ? records : []).filter(r => r?.kind === 'cluster'));
  return {
    breakdown,
    clusterVsControl: compareOutcomeGroups(clusterAll, breakdown.control, { labelA: 'cluster', labelB: 'control' }),
    freshVsLegacy: compareOutcomeGroups(breakdown.cluster_fresh, breakdown.cluster_legacy, { labelA: 'fresh', labelB: 'legacy' }),
  };
}

// ═══ CME GAP TRACKER ════════════════════════════════════════════════════════
// TradingView webhook (виж discussion-а за TV_ALERT_TOKEN/CME_DL:BTC1!/ETH1!,
// 4h таймфрейм) - два plain-text алерта на символ: "CME GAP ENTERED" и
// "CME GAP FILLED", с формат:
//   CME GAP ENTERED — {{ticker}}
//   Price: {{close}}
//   Time: {{time}}
// Чисто observational, Stage 1 (само логика, без wiring/KV/endpoint). За
// разлика от Cluster Tracker-а, тук НЕ строим собствена price-sampling state
// machine - доверяваме се директно на TradingView за ENTERED/FILLED прехода,
// само сдвояваме двете събития във времето и смятаме резултат.

// Извлича {type, ticker, symbol, price, at} от суровото plain-text тяло на
// webhook-а. `[\s\S]*?` (не `.`) между групите, защото текстът е на 3 реда.
// Връща null при каквото и да е несъответствие - fail-closed, никога не
// хвърля грешка нагоре.
function parseCmeGapAlertText(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/CME GAP (ENTERED|FILLED)\s*[—-]\s*(\S+)[\s\S]*?Price:\s*([\d.]+)[\s\S]*?Time:\s*(\S+)/i);
  if (!m) return null;
  const [, rawType, rawTicker, priceStr, timeStr] = m;
  const price = parseFloat(priceStr);
  const at = Date.parse(timeStr);
  if (!Number.isFinite(price) || !Number.isFinite(at)) return null;
  return {
    type: rawType.toUpperCase() === 'ENTERED' ? 'entered' : 'filled',
    ticker: rawTicker, symbol: normalizeCmeGapSymbol(rawTicker), price, at,
  };
}

// CME_DL:BTC1! -> 'BTC', CME_DL:ETH1! -> 'ETH' - само за по-четливи известия/
// ключове, суровият ticker се пази отделно в събитието/записа.
function normalizeCmeGapSymbol(ticker) {
  if (typeof ticker !== 'string') return ticker;
  return ticker.replace(/^CME_DL:/i, '').replace(/1!$/, '');
}

function openCmeGapRecord(event) {
  return { ticker: event.ticker, symbol: event.symbol, enteredAt: event.at, enterPrice: event.price };
}

// `openRecord` е null, когато FILLED дойде без наблюдаван предходен ENTERED
// (напр. първото събитие след стартиране на следенето) - записваме честно
// enteredAt/enterPrice:null, originKnown:false (огледално на "legacy" в
// Cluster Tracker-а), вместо да губим записа или да го преправим.
function finalizeCmeGapRecord(openRecord, event, closeReason) {
  const enteredAt = openRecord ? openRecord.enteredAt : null;
  const enterPrice = openRecord ? openRecord.enterPrice : null;
  return {
    ticker: event.ticker, symbol: event.symbol,
    enteredAt, enterPrice, originKnown: enteredAt != null,
    filledAt: event.at, fillPrice: event.price,
    durationMin: enteredAt != null ? (event.at - enteredAt) / 60000 : null,
    closeReason,
  };
}

// Главната чиста стъпка за ЕДИН символ - взема предходния отворен запис (или
// null) + новото събитие, връща новия отворен запис + евентуални финализирани
// записи (огледално на diffRotationMembership/advanceClusterTracking по дух,
// много по-просто тук защото ENTERED/FILLED вече идват готови от TradingView).
function handleCmeGapEvent(prevOpen, event) {
  if (!event) return { nextOpen: prevOpen ?? null, closedRecords: [] };
  if (event.type === 'entered') {
    const closedRecords = prevOpen
      // Нов ENTERED, докато предходният още не е FILLED - затваряме стария
      // честно като 'superseded' (НЕ го губим тихо, виж принципа по-горе).
      ? [finalizeCmeGapRecord(prevOpen, event, 'superseded')]
      : [];
    return { nextOpen: openCmeGapRecord(event), closedRecords };
  }
  return { nextOpen: null, closedRecords: [finalizeCmeGapRecord(prevOpen, event, 'filled')] };
}

// Текст за незабавното известие (виж "и двете" решението - WhatsApp веднага
// + запис за по-късен анализ). Чиста функция, не вика sendWhatsApp директно.
function buildCmeGapAlertMessage(event) {
  const label = event.type === 'entered' ? '🟡 CME GAP ENTERED' : '✅ CME GAP FILLED';
  return `${label}\n${event.symbol} (${event.ticker})\nЦена: ${event.price}\n${new Date(event.at).toISOString()}`;
}

// Stage 2 - KV wiring. ЕДИН отворен запис на символ (`cmegap:<symbol>`,
// изтрит щом се затвори) + ЕДИН отделен KV ключ на всеки финализиран запис
// (`cmegapevent:<symbol>:<filledAt>`) - рядко събитие (на всеки webhook, НЕ
// на тик), огледално на `clustertrack:`/`clusterevent:` именуването.
const CME_GAP_KV_PREFIX = 'cmegap:';
const CME_GAP_EVENT_KV_PREFIX = 'cmegapevent:';
function cmeGapOpenKey(symbol) { return `${CME_GAP_KV_PREFIX}${symbol}`; }
function cmeGapEventKey(record) { return `${CME_GAP_EVENT_KV_PREFIX}${record.symbol}:${record.filledAt}`; }

// Главната orchestration функция, викана от /tv-cme-gap по-долу - връща
// {ok:false} при невалиден текст (webhook endpoint-ът връща 400), иначе праща
// WhatsApp известието ВИНАГИ (дори ако KV записът се провали - виж точка
// "и двете" от решението: известието е критичният път, записът за анализ е
// best-effort, грешка там никога не бива да скрие реално известие).
async function processCmeGapWebhook(env, rawText) {
  const event = parseCmeGapAlertText(rawText);
  if (!event) return { ok: false, error: 'invalid_payload' };
  try {
    if (env?.ALERT_STATE) {
      const key = cmeGapOpenKey(event.symbol);
      const raw = await env.ALERT_STATE.get(key);
      const prevOpen = raw ? JSON.parse(raw) : null;
      const { nextOpen, closedRecords } = handleCmeGapEvent(prevOpen, event);
      if (nextOpen) await env.ALERT_STATE.put(key, JSON.stringify(nextOpen));
      else await env.ALERT_STATE.delete(key);
      for (const record of closedRecords) {
        await env.ALERT_STATE.put(cmeGapEventKey(record), JSON.stringify(record));
      }
    }
  } catch (e) {
    console.error('processCmeGapWebhook KV error:', e);
  }
  const cmResult = await sendWhatsApp(env, buildCmeGapAlertMessage(event));
  return { ok: true, event, callmebot: cmResult };
}

// ═══ COINGLASS LIQUIDATION DIAGNOSTICS (SHADOW, diagnostic-only) ════════════════
// Диагностика на `/futures/liquidation/order` интеграцията (виж доклада
// "CoinGlass liquidation/order - symbol diagnostics"). ПРИНЦИПИ:
// (1) ИЗКЛЮЧЕНО по подразбиране - нищо не се изпълнява, освен ако
//     env.LIQ_DIAG_ENABLED === '1' (Cloudflare var). Deploy без този var =
//     нулева промяна в поведението.
// (2) НЕ пипа legacy пътя: fetchLiquidationOrdersWorker/calcLiquidationCascade/
//     accumulateLiquidationGravity и техните входове/изходи към PHASE CYCLE и
//     LIQUIDATION GRAVITY известието остават byte-identical. Shadow gravity
//     профилът живее в ОТДЕЛЕН обект, никога в state.liqGravity.
// (3) НЕ влияе на SETUP/ARMED/ENTRY, PHASE CYCLE score-а, нито праща известия.
// (4) Пише САМО в собствен KV prefix `liqdiag:` (отделен от `sigstate:` и
//     `telemetry:`), чете се единствено от /liq-diagnostics ендпойнта.
// (5) API ключът НИКОГА не се записва/връща - пазим само code/msg/count/coin.
// LIQ_CONTEXT_UNAVAILABLE (2026-11-30, директива на собственика след RELAY_TOKEN
// 401 инцидента) - append-only регистър на ПОТВЪРДЕНИ продължителни прозорци,
// в които relay-ят е бил недостъпен/с непълно покритие. САМО за маркиране при
// статистически анализ ("пазим всички сигнали, не ги трием/смесваме със
// статистиката при пълен контекст") - НИКОГА не пипа ENTRY/VETO/SETUP/ARMED
// логиката. Добавяме нов запис при всеки бъдещ потвърден инцидент; старите
// никога не се трият/презаписват.
const KNOWN_LIQ_OUTAGE_WINDOWS = [
  // RELAY_TOKEN mismatch след env var ротация - виж "LIQ relay 401" инцидента,
  // открит в 12ч доклада от собственика. Край = първият потвърден
  // coverageComplete:true след фикса (деплой на версия f2a33935).
  { startMs: Date.parse('2026-11-29T22:45:00Z'), endMs: Date.parse('2026-11-30T07:36:00Z'), reason: 'relay_token_mismatch_401' },
];
// liveState (по избор, 2026-11-30 - директива "маркирай докато е активно, не
// само ръчно добавен прозорец после") - {downSince, alerted} снимка от
// checkLiqRelayHealth's KV състояние (liqRelayHealth:v1), подадена от
// извикващия (чиста функция - не прави собствено KV четене). Когато
// alerted===true (вече потвърден, streak-базиран LIQ_RELAY_DOWN), всеки
// timestamp >= downSince се третира като LIQ_CONTEXT_UNAVAILABLE В РЕАЛНО
// ВРЕМЕ, без да чака ръчното добавяне на нов запис в KNOWN_LIQ_OUTAGE_WINDOWS
// след приключване на инцидента.
function isLiqContextUnavailable(timestampMs, liveState = null) {
  if (timestampMs == null || !Number.isFinite(timestampMs)) return false;
  if (liveState?.alerted === true && liveState.downSince != null && timestampMs >= liveState.downSince) return true;
  return KNOWN_LIQ_OUTAGE_WINDOWS.some(w => timestampMs >= w.startMs && timestampMs <= w.endMs);
}

const LIQ_DIAG_KV_PREFIX = 'liqdiag:';
const LIQ_DIAG_LOOKBACK_MS = 20 * 60000; // 15-мин CASCADE прозорец + запас за cron jitter
const LIQ_DIAG_MAX_EVENTS = 200;
const LIQ_DIAG_MAX_TIMELINE = 288; // ~24ч при 5-мин cron - за time-join с /telemetry записите
// Хистограма на 15-мин сумите (USD) - за калибриране на LIQUIDATION_CASCADE_USD_MIN.
const LIQ_DIAG_USD_BINS = [0, 10000, 50000, 100000, 250000, 500000, 1000000, 2500000, 5000000];
// Символи, при които махането на "USDT" НЕ дава CoinGlass монетата. НЕПОТВЪРДЕНО
// с реален отговор - затова toCoinGlassCoin() връща verified:false за тях и
// диагностиката ги отчита отделно, докато не се види реален `base_asset`.
const LIQ_DIAG_COIN_OVERRIDES = { '1000PEPEUSDT': 'PEPE' };

function isLiqDiagEnabled(env) {
  return String(env?.LIQ_DIAG_ENABLED ?? '').trim() === '1';
}

// Binance USDT-M pair -> CoinGlass coin (`symbol` параметърът на
// /liquidation/order е монета, напр. BTC; двойка BTCUSDT връща празен масив).
function toCoinGlassCoin(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (LIQ_DIAG_COIN_OVERRIDES[s]) return { coin: LIQ_DIAG_COIN_OVERRIDES[s], verified: false, rule: 'override' };
  if (/^\d+[A-Z]+USDT$/.test(s)) return { coin: s.replace(/USDT$/, '').replace(/^\d+/, ''), verified: false, rule: 'numeric_prefix' };
  if (s.endsWith('USDT') && s.length > 4) return { coin: s.slice(0, -4), verified: true, rule: 'strip_usdt' };
  return { coin: s, verified: false, rule: 'passthrough' };
}

// Класифицира CoinGlass отговор. CoinGlass връща HTTP 200 и при грешки -
// реалният статус е в json.code ("0" = успех). Legacy кодът гледа само r.ok
// и Array.isArray(json.data), затова 'empty', 'api_error', 'bad_shape' и
// 'network'/'timeout' там се сливат в [] или null.
function classifyCoinGlassLiqResponse({ httpStatus = null, json = undefined, error = null, hasKey = true } = {}) {
  if (!hasKey) return { status: 'no_key', code: null, msg: null, count: 0 };
  if (error) {
    const isTimeout = error.name === 'AbortError' || /abort|timeout/i.test(String(error.message || ''));
    return { status: isTimeout ? 'timeout' : 'network', code: null, msg: String(error.message || error.name || 'error').slice(0, 200), count: 0 };
  }
  if (httpStatus != null && (httpStatus < 200 || httpStatus >= 300)) {
    return { status: 'http_error', code: json?.code != null ? String(json.code) : null, msg: json?.msg ? String(json.msg).slice(0, 200) : null, count: 0, httpStatus };
  }
  if (json === undefined || json === null || typeof json !== 'object') return { status: 'parse_error', code: null, msg: null, count: 0, httpStatus };
  const code = json.code != null ? String(json.code) : null;
  const msg = json.msg != null ? String(json.msg).slice(0, 200) : null;
  if (code !== '0') return { status: 'api_error', code, msg, count: 0, httpStatus };
  if (!Array.isArray(json.data)) return { status: 'bad_shape', code, msg, count: 0, httpStatus };
  return { status: json.data.length ? 'ok' : 'empty', code, msg, count: json.data.length, httpStatus };
}

// Същата нормализация като legacy fetchLiquidationOrdersWorker + pair/exchange
// за диагностика (при symbol=BTC отговорът може да включва и други BTC двойки
// на Binance, напр. USDC/COIN-M - отчита се в pairCounts).
function normalizeLiqDiagOrders(data) {
  if (!Array.isArray(data)) return [];
  return data
    .map(d => ({ side: Number(d.side), usdValue: parseFloat(d.usd_value), time: Number(d.time), price: parseFloat(d.price), pair: d.symbol != null ? String(d.symbol) : null, baseAsset: d.base_asset != null ? String(d.base_asset) : null }))
    .filter(d => isFinite(d.usdValue) && isFinite(d.time));
}

function buildLiqDiagUrl(coin, { startTime, minAmount = 1, exchange = 'Binance' } = {}) {
  const p = new URLSearchParams({ symbol: coin, exchange, min_liquidation_amount: String(minAmount) });
  if (startTime != null) p.set('start_time', String(startTime));
  return `https://open-api-v4.coinglass.com/api/futures/liquidation/order?${p.toString()}`;
}

// Един shadow fetch с ПРАВИЛНИЯ coin символ и ограничен прозорец (start_time) -
// legacy заявката не подава start_time и при правилен символ би теглила 7 дни.
async function fetchLiquidationOrdersDiag(env, symbol, { now = Date.now(), lookbackMs = LIQ_DIAG_LOOKBACK_MS, minAmount = 1, coinOverride = null, fetchImpl = null } = {}) {
  const mapping = coinOverride ? { coin: coinOverride, verified: false, rule: 'probe_override' } : toCoinGlassCoin(symbol);
  const startTime = lookbackMs != null ? now - lookbackMs : null;
  const meta = { symbol, coin: mapping.coin, coinVerified: mapping.verified, coinRule: mapping.rule, startTime, minAmount, at: now };
  if (!env?.CG_API_KEY) return { ...meta, ...classifyCoinGlassLiqResponse({ hasKey: false }), orders: [], latencyMs: 0 };
  const t0 = Date.now();
  try {
    const doFetch = fetchImpl || fetchWithTimeout;
    const r = await doFetch(buildLiqDiagUrl(mapping.coin, { startTime, minAmount }), { headers: { 'CG-API-KEY': env.CG_API_KEY } });
    let json;
    try { json = await r.json(); } catch (e) { json = undefined; }
    const cls = classifyCoinGlassLiqResponse({ httpStatus: r.status, json });
    const orders = cls.status === 'ok' ? normalizeLiqDiagOrders(json.data) : [];
    return { ...meta, ...cls, orders, latencyMs: Date.now() - t0 };
  } catch (error) {
    return { ...meta, ...classifyCoinGlassLiqResponse({ error }), orders: [], latencyMs: Date.now() - t0 };
  }
}

// ─── BINANCE forceOrder ПРЕЗ RELAY (shadow източник, заместител на CoinGlass) ───
// relay/liquidation-collector.js държи 1 WebSocket към Binance !forceOrder@arr
// и сервира /liquidations?symbol=&since=&token= (RELAY_TOKEN, като /klines).
// Символът е директно Binance двойката (без coin карта); `side` е в същата
// конвенция като legacy calcLiquidationCascade (1 = принудително BUY = SHORT
// ликвидирани, 2 = принудително SELL = LONG ликвидирани). `coverage` казва дали
// relay-ят е бил свързан през целия поискан прозорец (gaps/рестарт).
// Връща същата форма като fetchLiquidationOrdersDiag -> applyLiqShadowStep.
async function fetchLiquidationOrdersRelayDiag(env, symbol, { now = Date.now(), lookbackMs = LIQ_DIAG_LOOKBACK_MS, fetchImpl = null } = {}) {
  const startTime = now - lookbackMs;
  const meta = { source: 'relay', symbol, coin: symbol, coinVerified: true, coinRule: 'relay_pair', startTime, minAmount: null, at: now };
  const blank = (status, extra = {}) => ({ ...meta, status, code: null, msg: null, count: 0, orders: [], latencyMs: 0, coverageComplete: null, coverageReasons: [], ...extra });
  if (!env?.RELAY_URL || !env?.RELAY_TOKEN) return blank('no_relay');
  const t0 = Date.now();
  try {
    const doFetch = fetchImpl || fetchWithTimeout;
    const r = await doFetch(`${env.RELAY_URL}/liquidations?symbol=${encodeURIComponent(symbol)}&since=${startTime}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    let json;
    try { json = await r.json(); } catch (e) { json = undefined; }
    const latencyMs = Date.now() - t0;
    if (r.status === 503) return blank('source_disabled', { httpStatus: 503, msg: json?.reason ? String(json.reason).slice(0, 200) : null, latencyMs });
    if (r.status < 200 || r.status >= 300) return blank('http_error', { httpStatus: r.status, msg: json?.error ? String(json.error).slice(0, 200) : null, latencyMs });
    if (!json || typeof json !== 'object') return blank('parse_error', { httpStatus: r.status, latencyMs });
    if (!Array.isArray(json.events)) return blank('bad_shape', { httpStatus: r.status, latencyMs });
    const orders = json.events
      .map(e => ({ side: Number(e.side), usdValue: parseFloat(e.usdValue), time: Number(e.time), price: parseFloat(e.price), pair: symbol, baseAsset: null }))
      .filter(d => (d.side === 1 || d.side === 2) && isFinite(d.usdValue) && isFinite(d.time));
    const cov = json.coverage && typeof json.coverage === 'object' ? json.coverage : null;
    return {
      ...meta, status: orders.length ? 'ok' : 'empty', code: null, msg: null, httpStatus: r.status,
      count: orders.length, orders, latencyMs, relayTruncated: !!json.truncated,
      coverageComplete: cov ? cov.complete === true : null,
      coverageReasons: cov && Array.isArray(cov.reasons) ? cov.reasons.slice(0, 10).map(String) : [],
    };
  } catch (error) {
    const isTimeout = error?.name === 'AbortError' || /abort|timeout/i.test(String(error?.message || ''));
    return blank(isTimeout ? 'timeout' : 'network', { msg: String(error?.message || error?.name || 'error').slice(0, 200), latencyMs: Date.now() - t0 });
  }
}

// Shadow източник: env.LIQ_DIAG_SOURCE = 'relay' (по подразбиране - CoinGlass
// абонаментът е изтекъл) | 'coinglass'. Важи САМО при LIQ_DIAG_ENABLED=1.
function getLiqDiagSource(env) {
  const s = String(env?.LIQ_DIAG_SOURCE ?? '').trim().toLowerCase();
  return s === 'coinglass' ? 'coinglass' : 'relay';
}
function fetchLiquidationOrdersShadow(env, symbol, opts = {}) {
  return getLiqDiagSource(env) === 'coinglass'
    ? fetchLiquidationOrdersDiag(env, symbol, opts)
    : fetchLiquidationOrdersRelayDiag(env, symbol, opts);
}

// ═══ BINANCE LIQUIDATION LIVE (реално влияние, виж доклада "Binance
// Liquidation Integration - Етап 2") ════════════════════════════════════════
// ПРИНЦИПИ (огледални на shadow модула по-горе, но тук ДЕЙСТВИТЕЛНО заменя
// legacy CoinGlass източника, вместо да го наблюдава отстрани):
// (1) ИЗКЛЮЧЕНО по подразбиране - env.LIQ_LIVE_ENABLED === '1' (отделен флаг
//     от LIQ_DIAG_ENABLED - shadow диагностиката остава недокосната).
// (2) calcLiquidationCascade/accumulateLiquidationGravity НЕ се пипат - само
//     входният liquidationOrders масив идва от Binance relay вместо CoinGlass.
// (3) В тази стъпка НЕ влияе на SETUP/ARMED/ENTRY score/gate логиката - само
//     информативен WhatsApp ред + telemetry полета (виж liqConfirmStatus).
function isLiqLiveEnabled(env) {
  return String(env?.LIQ_LIVE_ENABLED ?? '').trim() === '1';
}

// Реюзва fetchLiquidationOrdersRelayDiag (вече тествана shadow функция) -
// идентична {side,usdValue,time,price} форма, side конвенция 1=Buy/2=Sell
// огледална на CoinGlass (виж relay/liquidation-collector.js). hasData
// разграничава "relay недостъпен/грешка/остарели данни" от "данни получени,
// надеждни, прозорецът може просто да е празен" - вижда се в caller-а чрез
// liqConfirmStatus по-долу. СТРОГО изискване: освен status ok/empty, трябва
// И coverageComplete === true (не false, не null/непознато) - непълно
// покритие (relay gap/прекъсване точно по време на заявения прозорец, виж
// relay/liquidation-collector.js:coverage()) означава, че реални ликвидации
// може да липсват от отговора - НИКОГА не го третираме като надеждна основа
// за confirm/against (виж изискването "остарели данни не водят до фалшиво
// потвърждение"). orders се подават на calcLiquidationCascade/
// accumulateLiquidationGravity НЕЗАВИСИМО от hasData - частични данни остават
// по-добри от нищо за самото натрупване/score, огледално на legacy
// поведението (CoinGlass никога не е имало concept за "coverage" изобщо).
async function fetchLiquidationOrdersLive(env, symbol) {
  const result = await fetchLiquidationOrdersRelayDiag(env, symbol);
  const hasData = (result.status === 'ok' || result.status === 'empty') && result.coverageComplete === true;
  return { orders: result.orders, hasData };
}

// Разграничава 4 отделни състояния - НИКОГА не показва "няма данни" като
// потвърждение (confirm). cascade е вече изчисленият calcLiquidationCascade()
// резултат ({bullish,bearish}), direction е armed/entry посоката за сравнение.
//   'no_data'  - relay недостъпен/грешка/изключен - липсва реална информация.
//   'neutral'  - данни получени, но нито bullish, нито bearish каскада.
//   'confirm'  - каскадата е в СЪЩАТА посока като direction.
//   'against'  - каскадата е в ПРОТИВОПОЛОЖНАТА посока.
function liqConfirmStatus(cascade, hasData, direction) {
  if (!hasData || !cascade) return 'no_data';
  const sameDirection = (direction === 'long' && cascade.bullish) || (direction === 'short' && cascade.bearish);
  if (sameDirection) return 'confirm';
  const oppositeDirection = (direction === 'long' && cascade.bearish) || (direction === 'short' && cascade.bullish);
  if (oppositeDirection) return 'against';
  return 'neutral';
}
const LIQ_CONFIRM_LABELS = {
  confirm: 'LIQ: ✓ потвърждение (Binance)',
  against: 'LIQ: ✗ против (Binance)',
  neutral: 'LIQ: — неутрално',
  no_data: 'LIQ: — няма данни',
};

// Единствената точка, от която ARMED/ENTRY WhatsApp съобщенията (и MR, и TC
// варианта - виж 4-те call site-а в processWatchlistSymbol) вземат новия LIQ
// ред - връща null при изключен флаг (caller-ът НЕ добавя ред, съобщението
// остава байт-идентично на старото), иначе точно един от 4-те label-а по-горе.
function buildLiqConfirmLine(liqLiveEnabled, cascade, hasData, direction) {
  if (!liqLiveEnabled) return null;
  return LIQ_CONFIRM_LABELS[liqConfirmStatus(cascade, hasData, direction)];
}

// ═══ BINANCE LIQUIDATION LIVE - ЕТАП 3 (реално влияние върху ENTRY) ═════════
// Комбинира ДВАТА независими Binance-базирани сигнала в един veto за ENTRY
// TRIGGER-а, огледално на calcFlowVeto (opposing -> temporary veto, НЕ чупи
// ARMED, просто не пали ENTRY този тик):
//   (1) CASCADE против - последните 15мин принудителни ликвидации (виж
//       calcLiquidationCascade) са в ПРОТИВОПОЛОЖНА посока. Изисква
//       hasData===true (никога veto от липсващи/остарели relay данни - виж
//       liqConfirmStatus по-горе, същия принцип).
//   (2) GRAVITY против - цената е близо до вече калибриран силен исторически
//       клъстер (WATCH/CONFIRMED tier, виж getLiquidationGravityTier) В
//       ПРОТИВОПОЛОЖНА посока - "магнитът" тегли натам, не към нашата посока.
//       Gravity профилът е дълготраен accumulated state (не еднотиков), затова
//       НЕ се гейтва от текущия тик-ов hasData - собственият му hasHardFactor
//       праг (OI/CVD потвърждение) вече е калибрацията за надеждност.
// СМЕКЧАВАНЕ (12ч LIQ доклад предложение #1, 2026-11-19 - одобрено от
// потребителя съзнателно въпреки малка извадка, n=14, вместо препоръчителното
// изчакване на 2-3 дни повече данни - виж discussion-а): извадката показа, че
// при TREND_CONTINUATION, GRAVITY против В ПО-СЛАБИЯ 'watch' tier, 10/14
// блокирани шортове реално биха печелили на 30m (ср. MFE +0.64% срещу MAE
// -0.37%) - пазарът продължава в посоката на тренда въпреки "магнита".
// CASCADE остава ТВЪРД veto ВИНАГИ (15мин форсиран поток - текущо събитие,
// не статичен клъстер). GRAVITY в по-силния 'confirmed' tier остава ТВЪРД
// veto - смекчава се само най-слабият tier. MEAN REVERSION НЕ се пипа
// (доклад предложение #2 - "запази както е", там VETO работи отлично: 0/8
// блокирани сделки биха печелили).
function calcLiqVetoDetail({ direction, cascade, hasData, gravityDirection, gravityTier, setupMode }) {
  const cascadeAgainst = hasData === true && liqConfirmStatus(cascade, hasData, direction) === 'against';
  const gravityAgainst = gravityTier !== 'none' && gravityDirection != null && gravityDirection !== direction;
  const softened = setupMode === 'trend_continuation' && !cascadeAgainst && gravityAgainst && gravityTier === 'watch';
  return { veto: cascadeAgainst || (gravityAgainst && !softened), softened };
}
function calcLiqVeto(args) {
  return calcLiqVetoDetail(args).veto;
}

function liqDiagUsdBin(usd) {
  let idx = 0;
  for (let i = 0; i < LIQ_DIAG_USD_BINS.length; i++) if (usd >= LIQ_DIAG_USD_BINS[i]) idx = i;
  return String(LIQ_DIAG_USD_BINS[idx]);
}

// Детекция на вероятно отрязан отговор: много записи, а най-старият е
// значително по-нов от start_time (т.е. API-то не е върнало целия прозорец).
function detectLiqDiagTruncation(orders, startTime) {
  if (!orders.length || startTime == null) return false;
  let oldest = Infinity;
  for (const o of orders) if (o.time < oldest) oldest = o.time;
  return orders.length >= 200 && oldest > startTime + 60000;
}

function emptyLiqDiagState() {
  return {
    v: 1, createdAt: null, updatedAt: null,
    counts: {}, last: null, lastOkAt: null, maxCount: 0, truncatedSuspectCount: 0,
    pairCounts: {}, baseAssets: {},
    shadowGravity: { buckets: {}, lastSeenTime: 0 },
    coverageIncompleteCount: 0, coverageReasons: {}, sources: {},
    cascadeHist: { buy: {}, sell: {} },
    cascadeMax: { buy: 0, sell: 0 },
    prevShadow: { cascadeBull: false, cascadeBear: false, gravityKey: 'none' },
    events: [], timeline: [],
  };
}

// Чиста (без I/O) shadow стъпка: взема предишния diag state + резултата от
// fetchLiquidationOrdersDiag + пазарния контекст и връща НОВ diag state.
// Реизползва СЪЩИТЕ production функции/прагове (calcLiquidationCascade,
// accumulateLiquidationGravity, findNearestLiquidationCluster,
// calcLiquidationGravityScore, getLiquidationGravityTier), така че показва
// точно какво БИ направил production при реални данни - но само го записва.
function applyLiqShadowStep(prevDiag, fetchResult, { price = null, oiDeltaPct = null, takerDelta = null, volAccel = null, legacyBuyUsd = 0, legacySellUsd = 0 } = {}) {
  const d = prevDiag && prevDiag.v === 1 ? JSON.parse(JSON.stringify(prevDiag)) : emptyLiqDiagState();
  const now = fetchResult.at ?? Date.now();
  if (!d.createdAt) d.createdAt = now;
  d.updatedAt = now;
  d.counts[fetchResult.status] = (d.counts[fetchResult.status] || 0) + 1;
  const truncatedSuspect = fetchResult.relayTruncated === true || (fetchResult.status === 'ok' && fetchResult.source !== 'relay' && detectLiqDiagTruncation(fetchResult.orders, fetchResult.startTime));
  if (truncatedSuspect) d.truncatedSuspectCount++;
  const source = fetchResult.source || 'coinglass';
  if (!d.sources) d.sources = {};
  d.sources[source] = (d.sources[source] || 0) + 1;
  const coverageComplete = fetchResult.coverageComplete ?? null;
  if (coverageComplete === false) {
    d.coverageIncompleteCount = (d.coverageIncompleteCount || 0) + 1;
    if (!d.coverageReasons) d.coverageReasons = {};
    for (const r of fetchResult.coverageReasons || []) d.coverageReasons[r] = (d.coverageReasons[r] || 0) + 1;
  }
  d.last = {
    at: now, status: fetchResult.status, code: fetchResult.code ?? null, msg: fetchResult.msg ?? null,
    httpStatus: fetchResult.httpStatus ?? null, count: fetchResult.count ?? 0, coin: fetchResult.coin,
    coinVerified: !!fetchResult.coinVerified, coinRule: fetchResult.coinRule, latencyMs: fetchResult.latencyMs ?? null, truncatedSuspect,
    source, coverageComplete, coverageReasons: fetchResult.coverageReasons || [],
  };
  if (fetchResult.status === 'ok') d.lastOkAt = now;
  if ((fetchResult.count || 0) > d.maxCount) d.maxCount = fetchResult.count;
  const orders = fetchResult.orders || [];
  for (const o of orders) {
    if (o.pair) d.pairCounts[o.pair] = (d.pairCounts[o.pair] || 0) + 1;
    if (o.baseAsset) d.baseAssets[o.baseAsset] = (d.baseAssets[o.baseAsset] || 0) + 1;
  }

  // Shadow CASCADE - същата функция и праг като production.
  const usable = fetchResult.status === 'ok' || fetchResult.status === 'empty';
  const cascade = calcLiquidationCascade(orders);
  if (usable) {
    const bb = liqDiagUsdBin(cascade.buySumUsd), sb = liqDiagUsdBin(cascade.sellSumUsd);
    d.cascadeHist.buy[bb] = (d.cascadeHist.buy[bb] || 0) + 1;
    d.cascadeHist.sell[sb] = (d.cascadeHist.sell[sb] || 0) + 1;
    if (cascade.buySumUsd > d.cascadeMax.buy) d.cascadeMax.buy = cascade.buySumUsd;
    if (cascade.sellSumUsd > d.cascadeMax.sell) d.cascadeMax.sell = cascade.sellSumUsd;
  }

  // Shadow GRAVITY - в ОТДЕЛЕН wrapper обект, никога в реалния state.
  const shadowWrap = { liqGravity: d.shadowGravity };
  if (usable) accumulateLiquidationGravity(shadowWrap, orders);
  d.shadowGravity = shadowWrap.liqGravity;
  const cluster = findNearestLiquidationCluster(shadowWrap, price);
  const gScore = calcLiquidationGravityScore({ price, cluster, oiDeltaPct, takerDelta, volAccel });
  const gDir = gScore.longScore >= gScore.shortScore ? 'long' : 'short';
  const gMax = Math.max(gScore.longScore, gScore.shortScore);
  const gHard = gDir === 'long' ? gScore.hasHardFactorLong : gScore.hasHardFactorShort;
  const gTier = getLiquidationGravityTier(gMax, gHard);
  const gKey = gTier !== 'none' ? `${gDir}:${gTier}` : 'none';

  // "Would-fire" събития - само при преход (rising edge), за измерване на
  // качеството по-късно (forward return от `price`), БЕЗ известия.
  const pushEvent = (ev) => { d.events.push(ev); if (d.events.length > LIQ_DIAG_MAX_EVENTS) d.events.splice(0, d.events.length - LIQ_DIAG_MAX_EVENTS); };
  if (usable && cascade.bullish && !d.prevShadow.cascadeBull) pushEvent({ at: now, kind: 'cascade', direction: 'long', price, side1Usd: cascade.buySumUsd, side2Usd: cascade.sellSumUsd });
  if (usable && cascade.bearish && !d.prevShadow.cascadeBear) pushEvent({ at: now, kind: 'cascade', direction: 'short', price, side1Usd: cascade.buySumUsd, side2Usd: cascade.sellSumUsd });
  if (gKey !== 'none' && gKey !== d.prevShadow.gravityKey) pushEvent({ at: now, kind: 'gravity', direction: gDir, tier: gTier, score: gMax, price, clusterPrice: gScore.clusterPrice, clusterUsd: gScore.clusterUsd, distancePct: gScore.distancePct });
  d.prevShadow = { cascadeBull: usable ? cascade.bullish : d.prevShadow.cascadeBull, cascadeBear: usable ? cascade.bearish : d.prevShadow.cascadeBear, gravityKey: gKey };

  d.timeline.push({
    at: now, status: fetchResult.status, source, coverageComplete, price,
    side1Usd15m: usable ? Math.round(cascade.buySumUsd) : null, side2Usd15m: usable ? Math.round(cascade.sellSumUsd) : null,
    legacySide1Usd15m: Math.round(legacyBuyUsd || 0), legacySide2Usd15m: Math.round(legacySellUsd || 0),
    gravityTier: gTier, gravityDistancePct: gScore.distancePct != null ? Math.round(gScore.distancePct * 100) / 100 : null,
  });
  if (d.timeline.length > LIQ_DIAG_MAX_TIMELINE) d.timeline.splice(0, d.timeline.length - LIQ_DIAG_MAX_TIMELINE);

  return { diag: d, shadow: { cascade, gravity: { tier: gTier, direction: gDir, score: gMax, cluster } } };
}

async function loadLiqDiagState(env, symbol) {
  if (!env?.ALERT_STATE) return null;
  const raw = await env.ALERT_STATE.get(`${LIQ_DIAG_KV_PREFIX}${symbol}`);
  return raw ? JSON.parse(raw) : null;
}
async function saveLiqDiagState(env, symbol, diag) {
  if (!env?.ALERT_STATE) return;
  await env.ALERT_STATE.put(`${LIQ_DIAG_KV_PREFIX}${symbol}`, JSON.stringify(diag));
}

// Целият shadow цикъл за един символ. НИКОГА не хвърля - диагностиката не
// може да прекъсне scanSymbolSignals.
async function runLiqShadowDiagnostics(env, symbol, fetchPromise, ctx) {
  try {
    const fetchResult = await fetchPromise;
    if (!fetchResult) return null;
    const prev = await loadLiqDiagState(env, symbol);
    const { diag } = applyLiqShadowStep(prev, fetchResult, ctx);
    await saveLiqDiagState(env, symbol, diag);
    return diag;
  } catch (e) {
    return null;
  }
}

// Агрегат за /liq-diagnostics - чиста функция (без KV), тества се директно.
function buildLiqDiagSummary(entries) {
  const bySymbol = {};
  const totals = {};
  const neverOk = [], unverifiedCoins = [], withEvents = [];
  for (const { symbol, diag } of entries) {
    if (!diag) { bySymbol[symbol] = null; neverOk.push(symbol); continue; }
    for (const [k, v] of Object.entries(diag.counts || {})) totals[k] = (totals[k] || 0) + v;
    if (!diag.lastOkAt) neverOk.push(symbol);
    if (diag.last && !diag.last.coinVerified) unverifiedCoins.push({ symbol, coin: diag.last.coin, baseAssets: diag.baseAssets });
    const evCount = (diag.events || []).length;
    if (evCount) withEvents.push({ symbol, events: evCount });
    bySymbol[symbol] = {
      last: diag.last, counts: diag.counts, lastOkAt: diag.lastOkAt, maxCount: diag.maxCount,
      truncatedSuspectCount: diag.truncatedSuspectCount, pairCounts: diag.pairCounts, baseAssets: diag.baseAssets,
      sources: diag.sources || {}, coverageIncompleteCount: diag.coverageIncompleteCount || 0, coverageReasons: diag.coverageReasons || {},
      cascadeMax: diag.cascadeMax, cascadeHist: diag.cascadeHist,
      gravityBuckets: Object.keys(diag.shadowGravity?.buckets || {}).length,
      gravityLastSeenTime: diag.shadowGravity?.lastSeenTime ?? 0,
      events: evCount,
    };
  }
  return { symbols: entries.length, totals, neverOk, unverifiedCoins, withEvents, bySymbol };
}

// Ръчна проба (само през /liq-diagnostics/probe, с token): сравнява legacy
// заявката (pair, 1:1 с production) срещу coin заявката за ЕДИН символ.
// coin пробата е с min_liquidation_amount=100000 (документиран таван 200
// записа) и 60-мин прозорец - лека. Без ключ в изхода.
async function runLiqDiagProbe(env, symbol, { coinOverride = null, fetchImpl = null, now = Date.now() } = {}) {
  const strip = (r) => { const { orders, ...rest } = r; return { ...rest, sample: orders.slice(0, 3) }; };
  // legacy: pair (BTCUSDT) + min=1 като production; 60-мин прозорец вместо
  // 7-дневния default, за да е лека дори ако pair-ът неочаквано върне данни.
  const legacy = await fetchLiquidationOrdersDiag(env, symbol, { now, lookbackMs: 60 * 60000, minAmount: 1, coinOverride: symbol, fetchImpl });
  const coin = await fetchLiquidationOrdersDiag(env, symbol, { now, lookbackMs: 60 * 60000, minAmount: 100000, coinOverride, fetchImpl });
  let verdict = 'inconclusive';
  if (legacy.status === 'empty' && coin.status === 'ok') verdict = 'symbol_format_bug_confirmed';
  else if (legacy.status === 'api_error' || coin.status === 'api_error') verdict = 'api_error_plan_or_auth';
  else if (legacy.status === 'ok') verdict = 'legacy_pair_returns_data';
  else if (legacy.status === 'empty' && coin.status === 'empty') verdict = 'both_empty_quiet_market_or_other';
  return { symbol, verdict, legacy: strip(legacy), coin: strip(coin) };
}

// ═══ LIQ_RELAY_DOWN / LIQ_RELAY_RECOVERED - автоматично предупреждение
// (2026-11-30, директива на собственика след RELAY_TOKEN 401 инцидента -
// "трябва ни известие, не ръчно откриване 8ч+ по-късно") ═══════════════════
// НАРОЧНО ИЗВЪН shadow-диагностичния модул по-горе (виж guard теста "shadow
// модулът... не праща известия") - тази функция Е нов, самостоятелен alerting
// слой, не част от observability-only контракта на shadow диагностиката.
// Чиста функция: класифицира ЕДИН scheduled() тик като "down" (>=80% от
// WATCHLIST символите в http_error/timeout/network - не разчита на нито една
// нова fetch заявка, само вече записаното в liqdiag: KV от обичайния scan).
const LIQ_RELAY_DOWN_FRACTION_THRESHOLD = 0.8;
function classifyLiqRelayHealthTick(entries) {
  const withLast = entries.filter(e => e?.diag?.last);
  const total = withLast.length;
  const badStatuses = new Set(['http_error', 'timeout', 'network']);
  const badSymbols = withLast.filter(e => badStatuses.has(e.diag.last.status)).map(e => e.symbol);
  const bad = badSymbols.length;
  return { down: total > 0 && (bad / total) >= LIQ_RELAY_DOWN_FRACTION_THRESHOLD, total, bad, badSymbols };
}

// Streak-базирано (не единичен лош тик) - 3 последователни "down" тика
// (~15мин при 5-мин cron) преди да пратим LIQ_RELAY_DOWN, за да не вдигаме
// фалшива тревога от еднократен blip. Известява ЕДНЪЖ при down, ЕДНЪЖ при
// възстановяване (не на всеки следващ тик) - състоянието живее в ALERT_STATE.
const LIQ_RELAY_DOWN_STREAK_THRESHOLD = 3;
const LIQ_RELAY_HEALTH_KV_KEY = 'liqRelayHealth:v1';
async function checkLiqRelayHealth(env) {
  try {
    if (!isLiqDiagEnabled(env) || !env?.ALERT_STATE) return;
    const symbols = WATCHLIST.map(w => w.symbol);
    const entries = await Promise.all(symbols.map(async symbol => ({ symbol, diag: await loadLiqDiagState(env, symbol) })));
    const tick = classifyLiqRelayHealthTick(entries);
    const raw = await env.ALERT_STATE.get(LIQ_RELAY_HEALTH_KV_KEY);
    const state = raw ? JSON.parse(raw) : { streak: 0, alerted: false, downSince: null };
    if (tick.down) {
      state.streak = (state.streak || 0) + 1;
      if (!state.downSince) state.downSince = Date.now();
      if (state.streak >= LIQ_RELAY_DOWN_STREAK_THRESHOLD && !state.alerted) {
        await sendWhatsApp(env, `🚨 LIQ_RELAY_DOWN: ${tick.bad}/${tick.total} символа без валиден отговор от relay-я от ${new Date(state.downSince).toISOString()}. VETO/CONFIRM/SOFTENED работят с no_data fallback (без фалшиво потвърждение), но без реален LIQ контекст.`);
        state.alerted = true;
      }
    } else {
      if (state.alerted) {
        const downSince = state.downSince;
        await sendWhatsApp(env, `✅ LIQ_RELAY_RECOVERED: relay-ят отговаря нормално отново (${tick.total - tick.bad}/${tick.total} символа). Прекъсване: ${downSince ? new Date(downSince).toISOString() : '?'} → ${new Date().toISOString()}.`);
      }
      state.streak = 0;
      state.alerted = false;
      state.downSince = null;
    }
    await env.ALERT_STATE.put(LIQ_RELAY_HEALTH_KV_KEY, JSON.stringify(state));
  } catch (e) {
    // diagnostics-only - никога не хвърля навън (огледално на runLiqShadowDiagnostics).
  }
}

// Леко, read-only extraction на ЖИВОТО {downSince, alerted} състояние (виж
// checkLiqRelayHealth по-горе) - за подаване в isLiqContextUnavailable's
// liveState параметър, без да дублираме логиката за класификация тук. Никога
// не хвърля - връща null при липса/грешка (isLiqContextUnavailable третира
// null liveState като "само статичния регистър").
async function loadLiqRelayLiveState(env) {
  try {
    if (!env?.ALERT_STATE) return null;
    const raw = await env.ALERT_STATE.get(LIQ_RELAY_HEALTH_KV_KEY);
    if (!raw) return null;
    const state = JSON.parse(raw);
    return { downSince: state.downSince ?? null, alerted: state.alerted === true };
  } catch (e) {
    return null;
  }
}

// ============================================================================
// PHASE CYCLE ENGINE - "ПРЕДЛОЖЕНИЕ: ДВА ОТДЕЛНИ РЕЖИМА ЗА ТЪРГОВИЯ (IMPULSE
// HUNTER + EXHAUSTION/TOP HUNTER)". Изцяло нов, отделен слой ВЪРХУ съществуващия
// LONG/SHORT точков резултат (SIGNAL_WEIGHTS/SIGNAL_FAMILY_MAX/computeDirectionConfidence
// по-горе НЕ са пипнати с нищо тук) - класифицира монетата в една от 11 фази на
// пазарния цикъл (WARMING → LONG WATCH/SETUP → STRONG LONG → OVERHEATED/NO CHASE →
// TOP WATCH → SHORT WATCH/SETUP → STRONG SHORT → BREAKDOWN → пак компресия/
// WARMING), вместо просто LONG/SHORT/MIXED. Праща СОБСТВЕНО, отделно WhatsApp
// известие само при РЕАЛНА смяна на фазата (виж cyclePhaseCanFire по-долу) -
// не участва в MIN_NOTIFY_SCORE/newFired на checkMarketSignals.
// Четири нови типа данни, които Worker-ът не тегли никъде другаде досега:
// Open Interest история, order book Buy/Sell стени, 24ч % промяна, ликвидации.

// Open Interest история (Binance futures/data/openInterestHist) - за "OI Δ15m"
// от предложението (секция E: OI трябва да се чете СПРЯМО цената, не самостоятелно).
// Връща масив {time, oi} във възходящ хронологичен ред (най-новото последно),
// или null при грешка/липсващи данни.
async function fetchOpenInterestHistWorker(env, symbol, period = '5m', limit = 6) {
  try {
    const r = await fetchWithTimeout(`${env.RELAY_URL}/openinterest?symbol=${symbol}&period=${period}&limit=${limit}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    if (!r.ok) return null;
    const data = await r.json();
    if (!Array.isArray(data) || !data.length) return null;
    return data.map(d => ({ time: d.timestamp, oi: parseFloat(d.sumOpenInterest) })).filter(d => isFinite(d.oi));
  } catch (e) {
    return null;
  }
}
// % промяна на OI за последните `lookback` периода (по подразбиране 3x5м=15м,
// точно "OI Δ15m" от предложението). null ако няма достатъчно история.
function calcOiDeltaPct(oiHist, lookback = 3) {
  if (!oiHist || oiHist.length < lookback + 1) return null;
  const now = oiHist[oiHist.length - 1].oi;
  const prev = oiHist[oiHist.length - 1 - lookback].oi;
  if (!prev) return null;
  return ((now - prev) / prev) * 100;
}

// Order book Buy/Sell стени (Binance futures/v1/depth) - PRIORITY F от предложението
// ("ORDER BOOK WALL FILTER"): само стени в разумно разстояние (по подразбиране
// 15%) от текущата цена се броят - далечни стени на +100%/+200% не трябва да
// влияят на локалния bias (реалният проблем, докладван при AIXBT). Връща null
// при грешка/липсващи данни, за да не чупи PHASE CYCLE заради спомагателна инфо.
const ORDER_BOOK_WALL_MAX_DISTANCE_PCT = 15;
async function fetchOrderBookWallsWorker(env, symbol, price) {
  try {
    const r = await fetchWithTimeout(`${env.RELAY_URL}/depth?symbol=${symbol}&limit=500&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    if (!r.ok) return null;
    const data = await r.json();
    if (!Array.isArray(data.bids) || !Array.isArray(data.asks) || price == null) return null;
    const inRange = ([p]) => Math.abs((parseFloat(p) - price) / price * 100) <= ORDER_BOOK_WALL_MAX_DISTANCE_PCT;
    const buyWallUsd = data.bids.filter(inRange).reduce((sum, [p, q]) => sum + parseFloat(p) * parseFloat(q), 0);
    const sellWallUsd = data.asks.filter(inRange).reduce((sum, [p, q]) => sum + parseFloat(p) * parseFloat(q), 0);
    return { buyWallUsd, sellWallUsd };
  } catch (e) {
    return null;
  }
}

// 24ч % промяна (Binance futures/v1/ticker/24hr) - за OVERHEATED/NO CHASE
// детектора (секция C от предложението). Връща null при грешка/липсващи данни.
async function fetch24hChangeWorker(env, symbol) {
  try {
    const r = await fetchWithTimeout(`${env.RELAY_URL}/ticker24hr?symbol=${symbol}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
    if (!r.ok) return null;
    const data = await r.json();
    const chg = parseFloat(data.priceChangePercent);
    return isFinite(chg) ? chg : null;
  } catch (e) {
    return null;
  }
}

// Секция E от предложението - "OI ТРЯБВА ДА СЕ ТЪЛКУВА СПРЯМО ЦЕНАТА": не
// ползваме OI Δ самостоятелно, само в комбинация с посоката на цената.
// PRICE↑+OI↑ = продължение; PRICE↑+OI↓ = възможно изчерпване (затваряния);
// PRICE↓+OI↑ = SHORT продължение; PRICE↓+OI↓ = flush/exhaustion (ликвидации).
const OI_DELTA_SIGNIFICANT_PCT = 2; // праг под който Δ се смята за шум, не реална промяна
function interpretOiPriceCross(priceUp, oiDeltaPct) {
  if (oiDeltaPct == null) return 'unknown';
  if (Math.abs(oiDeltaPct) < OI_DELTA_SIGNIFICANT_PCT) return 'flat';
  const oiUp = oiDeltaPct > 0;
  if (priceUp && oiUp) return 'long_continuation';
  if (priceUp && !oiUp) return 'long_exhaustion_risk';
  if (!priceUp && oiUp) return 'short_continuation';
  return 'long_flush_or_exhaustion';
}

// "DEATH X" от предложението - Death Cross на дневна база (EMA50 пресича ЛОЛУ
// EMA200) като ЕДНОКРАТНО СЪБИТИЕ (crossunder), не просто "текущ bear режим"
// (за това вече си имаме calcEmaTrendFilter.bear по-горе - steady-state режим,
// не самото пресичане). candles трябва да са ЗАТВОРЕНИ дневни свещи.
function calcDeathCross(candles, opts = {}) {
  const fastLen = opts.fastLen ?? 50, slowLen = opts.slowLen ?? 200;
  const closes = candles.map(c => c.close);
  const fastSeries = calcEMASeries(closes, fastLen);
  const slowSeries = calcEMASeries(closes, slowLen);
  const n = candles.length;
  const f0 = fastSeries[n - 1], f1 = fastSeries[n - 2], s0 = slowSeries[n - 1], s1 = slowSeries[n - 2];
  if (f0 == null || f1 == null || s0 == null || s1 == null) return false;
  return f1 >= s1 && f0 < s0;
}

// Секция C от предложението - "OVERHEATED / NO CHASE": прекомерен 24ч/7д ръст
// САМ ПО СЕБЕ СИ не е SHORT сигнал, но комбиниран с голямо разстояние от EMA50
// (дневна) блокира нови LONG входове, без все още да е потвърдено обръщане.
// chg7d се смята от вече наличните дневни свещи (без нужда от допълнителна
// заявка) - close сега срещу close преди 7 затворени дневни свещи.
const OVERHEATED_CHG24H_PCT = 15;
const OVERHEATED_CHG7D_PCT = 40;
const OVERHEATED_EMA_DISTANCE_PCT = 12;
function calcChg7dPct(candles1dClosed) {
  const n = candles1dClosed.length;
  if (n < 8) return null;
  const now = candles1dClosed[n - 1].close, prev = candles1dClosed[n - 8].close;
  if (!prev) return null;
  return ((now - prev) / prev) * 100;
}
function calcOverheated(chg24h, chg7d, price, ema50d) {
  const bigMove = (chg24h != null && chg24h >= OVERHEATED_CHG24H_PCT) || (chg7d != null && chg7d >= OVERHEATED_CHG7D_PCT);
  if (!bigMove) return false;
  if (ema50d == null || price == null || ema50d <= 0) return false;
  return ((price - ema50d) / ema50d) * 100 >= OVERHEATED_EMA_DISTANCE_PCT;
}

// Секция B - "TOP WATCH фактори" (gate преди да броим SHORT CONFIRMATION):
// прекалено положителен funding ИЛИ прекалено презареден Long/Short към LONG
// ИЛИ вече установен OVERHEATED - кое да е от трите отваря TOP WATCH прозореца.
const TOP_WATCH_FUNDING_MIN = 0.06; // същия праг като MACRO_SQUEEZE_FUNDING_MIN
const TOP_WATCH_LONGPCT_MIN = 65;
function isTopWatch(overheated, funding, longPct) {
  return overheated || (funding != null && funding >= TOP_WATCH_FUNDING_MIN) || (longPct != null && longPct >= TOP_WATCH_LONGPCT_MIN);
}

// Секция F - Sell стена трябва да доминира с разумен марж (не само 51%/49%),
// за да се брои като реален SHORT confirmation фактор, огледално на
// calcWallBias/DOMINANCE_RATIO=1.5 в signal-logic.js.
const WALL_DOMINANCE_RATIO = 1.5;

// MACD (12,26,9) bullish/bearish crossover на ДНЕВНА база - исторически бичи
// crossover на MACD линията срещу сигналната линия е бил надежден сигнал за
// край на мечи цикъл и начало на нов възходящ (напр. BTC 2012 - MACD bullish
// crossover, последван от рали $5→$283). Индикаторът е чисто математически,
// НЕ BTC-специфичен - смята се еднакво за всяка монета от watchlist-а.
// BTC-специфично е само конкретният брой дни между цикли (произлиза от
// halving-а, който altcoins нямат собствен еквивалент на) - затова тук
// НЕ хардкодваме никакъв брой дни, само самото пресичане (crossover/
// crossunder като еднократно събитие, не steady-state режим - огледално на
// calcDeathCross по-горе). candles трябва да са ЗАТВОРЕНИ дневни свещи.
function calcMACDCrossover(candles, opts = {}) {
  const fastLen = opts.fastLen ?? 12, slowLen = opts.slowLen ?? 26, signalLen = opts.signalLen ?? 9;
  const n = candles.length;
  if (n < slowLen + signalLen + 1) return { bullish: false, bearish: false };
  const closes = candles.map(c => c.close);
  const fastSeries = calcEMASeries(closes, fastLen);
  const slowSeries = calcEMASeries(closes, slowLen);
  const macdSeries = fastSeries.map((f, i) => (f == null || slowSeries[i] == null) ? null : f - slowSeries[i]);
  const firstValid = macdSeries.findIndex(v => v != null);
  if (firstValid === -1) return { bullish: false, bearish: false };
  // calcEMASeries очаква масив от числа без null-ове - подаваме само валидната
  // опашка на MACD линията (от firstValid нататък), после подравняваме обратно
  // с leading null-ове, за да пазим същите индекси като macdSeries.
  const macdValid = macdSeries.slice(firstValid);
  const signalValid = calcEMASeries(macdValid, signalLen);
  const signalSeries = new Array(firstValid).fill(null).concat(signalValid);
  const m0 = macdSeries[n - 1], m1 = macdSeries[n - 2];
  const s0 = signalSeries[n - 1], s1 = signalSeries[n - 2];
  if (m0 == null || m1 == null || s0 == null || s1 == null) return { bullish: false, bearish: false };
  return { bullish: m1 <= s1 && m0 > s0, bearish: m1 >= s1 && m0 < s0 };
}

// LONG_SCORE (Секция A "IMPULSE HUNTER") - 9 точки, подбрани от предложението
// с приоритет на вече съществуващи, тествани детектори (WARMING/EARLY BUILD-UP/
// BUILD-UP CONFIRMED/PRE-IMPULSE/4H CLUSTER вече покриват COMPRESSION/CASCADE
// имплицитно - COMPRESSION е вграден гейт в calcWarmingTier, 4H CLUSTER UP е
// calc4HBigVolume). Новите данни (OI, funding, wall bias, MACD, ликвидационни
// каскади) добавят 4 допълнителни точки. Скàлата на изхода следва предложението
// (0-2=NEUTRAL, 3=WATCH, 4=SETUP, 5+=STRONG) - абсолютните прагове не са
// преизчислени за новия максимум от 9 (вместо 7), умишлено: по-лесно
// достигане на STRONG с допълнителните фактори е приемливо, не грешка.
function calcCycleLongScore({ warmDirectionUp, earlyLong, buildUpConfirmLong, preImpulseLong, bigVol4hUp, oiCross, fundingOK, wallBiasLong, macdBullishCross, liquidationCascadeBullish }) {
  let score = 0;
  if (warmDirectionUp) score++;
  if (earlyLong) score++;
  if (buildUpConfirmLong) score++;
  if (preImpulseLong) score++;
  if (bigVol4hUp) score++;
  if (oiCross === 'long_continuation') score++;
  if (fundingOK && wallBiasLong) score++;
  if (macdBullishCross) score++;
  if (liquidationCascadeBullish) score++;
  return score;
}
// SHORT_SCORE (Секция B "EXHAUSTION/TOP HUNTER") - оценява се САМО когато
// isTopWatch() вече е true (виж checkMarketSignals/scanSymbolSignals по-долу) -
// огледално на предложението, където SHORT CONFIRMATION идва СЛЕД TOP WATCH.
// 9 точки (7 от предложението + MACD bearish crossunder + ликвидационна каскада,
// огледално на LONG_SCORE).
function calcCycleShortScore({ deathCross, dmaBear, oiReversal, bearishStructureActive, sellWallDominant, longOverloaded, structuralShortConfirm, macdBearishCross, liquidationCascadeBearish }) {
  let score = 0;
  if (deathCross) score++;
  if (dmaBear) score++;
  if (oiReversal) score++;
  if (bearishStructureActive) score++;
  if (sellWallDominant) score++;
  if (longOverloaded) score++;
  if (structuralShortConfirm) score++;
  if (macdBearishCross) score++;
  if (liquidationCascadeBearish) score++;
  return score;
}

// Секция G - крайният изход на картата (11 фази вместо просто LONG/SHORT/
// NEUTRAL). Изчислява се НАНОВО всеки тик от текущите резултати (не строга
// последователност от предишната фаза) - по-устойчиво от строг state machine,
// който може да "заседне"; секция D диаграмата се получава естествено, защото
// прагът на всяка следваща фаза е по-строг от предишната.
const PHASE_LABELS = {
  WARMING: '🟡 WARMING',
  LONG_WATCH: '🟢 LONG WATCH',
  LONG_SETUP: '🟢 LONG SETUP',
  STRONG_LONG: '🚀 STRONG LONG',
  OVERHEATED_NO_CHASE: '🔥 OVERHEATED — NO CHASE',
  TOP_WATCH: '👀 TOP WATCH',
  SHORT_WATCH: '🔴 SHORT WATCH',
  SHORT_SETUP: '🔴 SHORT SETUP',
  STRONG_SHORT: '💥 STRONG SHORT',
  BREAKDOWN: '💥 BREAKDOWN',
  NEUTRAL: '⚪ NEUTRAL / NO TRADE',
};
function computeCyclePhase({ longScore, shortScore, overheated, topWatch, warmTierActive, breakdownConfirmed }) {
  if (topWatch && shortScore >= 5 && breakdownConfirmed) return 'BREAKDOWN';
  if (topWatch && shortScore >= 5) return 'STRONG_SHORT';
  if (topWatch && shortScore >= 4) return 'SHORT_SETUP';
  if (topWatch && shortScore >= 3) return 'SHORT_WATCH';
  if (topWatch) return 'TOP_WATCH';
  if (overheated) return 'OVERHEATED_NO_CHASE';
  if (longScore >= 5) return 'STRONG_LONG';
  if (longScore >= 4) return 'LONG_SETUP';
  if (longScore >= 3) return 'LONG_WATCH';
  if (warmTierActive) return 'WARMING';
  return 'NEUTRAL';
}

// Известие само при РЕАЛНА смяна на фазата (не при всеки тик, докато е в
// същата фаза - иначе спам). ВАЖНО - НЯМА допълнителен времеви cooldown тук:
// първи опит с плосък 60-мин cooldown погрешно блокираше и ЛЕГИТИМНА бърза
// прогресия през фазите (напр. WARMING→LONG_WATCH→LONG_SETUP→STRONG_LONG за
// 15-20 мин при истински бърз импулс - точно сценарият, който "IMPULSE HUNTER"
// цели да хване рано), не само нежелано флип-флопване. Всеки от 9-те входни
// фактора вече си има собствен cooldown/хистерезис по-горе (WARMING/EARLY
// BUILD-UP/и т.н.), затова резкия tick-to-tick "флип-флоп" на самата ФАЗА е
// естествено рядък - не е нужен допълнителен таймер тук.
function cyclePhaseCanFire(state, newPhase) {
  return state.cycle?.phase !== newPhase;
}
function markCyclePhase(state, newPhase) {
  state.cycle = { phase: newPhase, at: Date.now() };
}

// SPARK - огледално на cyclePhaseCanFire/markCyclePhase по-горе. key е
// `${direction}:${tier}` (напр. "long:strongSpark"), или 'none' когато
// score<3 или монетата е extended (виж calcPriceExtension) - firing само на
// ГЕНУИННА промяна към нов активен SPARK сигнал, никога при изчистване.
function sparkCanFire(state, key) {
  return key !== 'none' && state.spark?.key !== key;
}
// sparkHistoryChanged (2026-12-05, Вариант Б от директивата - "регистрираме
// и действителното излизане от активно SPARK състояние") - ОТДЕЛНА от
// sparkCanFire нарочно: sparkCanFire остава байт-идентична и продължава да
// пази ИЗВЕСТИЯТА (WhatsApp) от спам - никога не пали за 'none' (не пращаме
// известие "спря да бъде SPARK"). Тук обаче искаме историята (state.spark)
// да НАПРАВИ разлика между "никога нямаше запис" и "доказано отпаднал от
// активен статус" - затова тази проверка НЯМА ограничението key !== 'none'.
// Вика се ВИНАГИ, когато key реално се различава от последния запис
// (включително при отпадане към 'none'), независимо от sparkCanFire/
// известията по-горе - двата механизма остават напълно разделени.
function sparkHistoryChanged(state, key) {
  // Пазим "Непроменено състояние - без излишни KV записи": монета, която
  // никога не е имала запис И продължава да е 'none', няма какво да запише.
  if (!state.spark && key === 'none') return false;
  return state.spark?.key !== key;
}
// prevKey (2026-12-05, т.1 от директивата - "NEW/STRENGTHENING/WEAKENING/
// UNCHANGED/смяна на посоката") - пази предходния key В СЪЩИЯ запис (нулев
// нов KV namespace), за да може /spark-state по-долу да изведе категорията
// на промяната, а `at` остава точния момент на САМАТА промяна (не на
// клиентското презареждане). От Вариант Б насам markSparkFired се вика през
// sparkHistoryChanged (не sparkCanFire) - затова `key` МОЖЕ вече да бъде
// 'none' тук (реално отпадане от активен статус), което прави prevKey='none'
// за следващата активация разпознаваемо като доказан NONE->SPARK преход
// (виж classifySparkChange в signal-logic.js) - разграничено от "никога
// нямаше запис" (prevKey===null, "Няма предишни данни").
function markSparkFired(state, key) {
  const prevKey = state.spark ? state.spark.key : null;
  state.spark = { key, prevKey, at: Date.now() };
}

// FLOW WARMING - огледално на sparkCanFire/markSparkFired по-горе, собствен
// KV state ключ (state.flowWarming, не state.spark) - собствено, независимо
// известие, огледално на SPARK/🔮 ЦИКЪЛ.
function flowWarmingCanFire(state, key, direction) {
  return canFireWithHysteresis(state.flowWarming, key, direction);
}
function markFlowWarmingFired(state, key, direction) {
  state.flowWarming = { key, direction, at: Date.now() };
}

// TRAP - огледално на flowWarmingCanFire/markFlowWarmingFired по-горе,
// собствен KV state ключ (state.trap).
function trapCanFire(state, key, direction) {
  return canFireWithHysteresis(state.trap, key, direction);
}
function markTrapFired(state, key, direction) {
  state.trap = { key, direction, at: Date.now() };
}

// WhatsApp/Android понякога разпознава "$" залепено директно за низ от цифри
// като телефонен/тракинг номер и чупи и визуализацията, и copy-paste (изяжда
// водещи символи - напр. "$65061.30" стана "5061.30", "$0.3520" стана
// ".3520" в реални тествани известия). toLocaleString слага разделител по
// хиляди, който чупи непрекъснатата поредица от цифри; "$" вече не е залепен
// директно за числото в известията (виж checkMarketSignals/checkDcaLevels).
// АДАПТИВНА ТОЧНОСТ ЗА МНОГО МАЛКИ ЦЕНИ (2026-12-06, 1000SATS SHORT казус -
// "всички основни нива изписани като 0.000007") - фиксираните 6 десетични за
// p<1 бяха достатъчни за обичайните монети (0.0001-1), но за токени от
// порядъка 1e-6..1e-8 (1000SATS-стил) 6 decimals показват САМО 1-2 значещи
// цифри - entry/SL/TP/invalidation/MAX CHASE (генуинно различни числа)
// закръглят до ЕДНА И СЪЩА показана стойност. БЕЗ нова заявка/tick size
// fetch (собственикът поиска "когато е наличен" - все още нямаме източник) -
// чист алгоритмичен fix, добавя 2 нови прага САМО под 0.0001, съществуващото
// поведение за >=0.0001 остава байт-идентично (виж тестовете).
function formatPrice(p) {
  if (p == null) return null;
  const decimals = p >= 100 ? 2 : p >= 1 ? 4 : p >= 0.0001 ? 6 : p >= 0.000001 ? 8 : 10;
  return p.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

// TP % стълба, извлечена от външен VIP сигнален канал (Cornix формат): техните
// Target 1/3/4/5/7 се мапват към нашите TP1-TP5 (по изрично желание - нямаме
// втори вход/stop loss тук, защото вече имаме собствена DCA стратегия за това).
// Процентите са осреднени от два реални техни сигнала (ETH и MNT), които се
// оказаха с почти идентична %-дистанция от входа въпреки различната монета -
// значи каналът използва фиксирана относителна стълба, не абсолютни нива.
const TP_PCTS = [1.26, 2.34, 3.58, 4.52, 8.23];

function calcTakeProfitLevels(price, direction) {
  return TP_PCTS.map(pct => direction === 'long' ? price * (1 + pct / 100) : price * (1 - pct / 100));
}

// Колко пъти по-голям трябва да е точковият резултат на мнозинството спрямо
// малцинството, за да покажем посока+TP с увереност вместо предупреждение за
// смесени сигнали. 4 означава напр. 4:1 или 8:2 минава, 3:2 или 2:1 - не
// (само в известието се показва %-но разпределение). Прагът остава 4, но
// вече сравнява ТЕГЛОВНИ точки (виж SIGNAL_WEIGHTS/SIGNAL_FAMILY_MAX по-долу),
// не суров брой сигнали - иначе 1 слаб EARLY BUILD-UP (0.5т) срещу 1 силен
// CONFIRMED (2.0т) щеше да се брои 1:1 наравно, макар CONFIRMED да е 4х
// по-силно доказателство.
const DIRECTION_CONFIDENCE_RATIO = 4;
// Всеки сигнал носи собствена тежест вместо да брои за "1" - по-слаб/ранен
// сигнал (EARLY BUILD-UP/WARMING) тежи по-малко от структурно потвърждение
// (CONFIRMED/PRE-IMPULSE). Числата са по подадената спецификация; не пипай
// без нови натрупани реални резултати.
const SIGNAL_WEIGHTS = {
  flush: 1.25, blowoff: 1.25, base: 1.25, distribution: 1.25,
  squeeze: 1.00, dumpSqueeze: 1.00,
  shift: 1.25, shiftDown: 1.25,
  impulse: 1.75, impulseAtr: 2.00,
  earlyBuildUp: 0.50, buildUpConfirmed: 2.00, preImpulse: 2.50,
  warming: 0.50, hot: 1.00, super: 1.50, superDown: 1.50,
  mm: 1.50, mmX25: 1.75, mmOscBest: 1.50, mmOscRe: 1.25,
  confirmed: 2.00,
};
// Колко минути даден сигнал остава "активен" в ACTIVE SIGNAL MEMORY (виж
// updateActiveSignals/getActiveSignals по-долу) - LIVE детектори по-кратко
// (60 мин), структурни/по-бавни таймфреймове по-дълго (90 мин на 1ч/15м база,
// 240 мин = 4ч за BUILD-UP CONFIRMED/PRE-IMPULSE, които стъпват на 4ч свещи).
const SIGNAL_MEMORY_MINUTES = {
  warming: 60, hot: 60, super: 60, superDown: 60,
  mm: 60, mmX25: 60, mmOscBest: 60, mmOscRe: 60,
  impulse: 60, impulseAtr: 60,
  shift: 90, shiftDown: 90, confirmed: 90,
  earlyBuildUp: 90,
  buildUpConfirmed: 240, preImpulse: 240,
  flush: 90, blowoff: 90, base: 90, distribution: 90,
  squeeze: 60, dumpSqueeze: 60,
};
// Корелирани семейства - няколко детектора от едно и също семейство често
// реагират на СЪЩОТО реално движение (volume/ATR/EMA/candle body/breakout),
// затова не се сумират безкрайно, а се ограничават с таван на семейство: една
// силна зелена свещ, която пали и SUPER, и MM, и MM x25 едновременно, не е 3
// напълно независими доказателства, а 1 силно движение, видяно през 3 лещи.
// EARLY BUILD-UP умишлено няма семейство (family: null по-долу) - той е
// единственият тригер на отделната, защитена Build-Up верига (не пипана в
// тази промяна) и не ползва общите volume/ATR данни на Family A.
const SIGNAL_FAMILY_MAX = {
  volumeMomentum: 1.50, // WARMING/HOT/SUPER/SUPER DOWN/SQUEEZE/DUMP SQUEEZE
  mmEngine: 2.00,        // MM/MM x25/MM-OSC BEST/MM-OSC RE-ENTRY
  impulseFamily: 2.00,   // IMPULSE/IMPULSE+ATR
  structure: 3.00,       // SHIFT/BUILD-UP CONFIRMED/CONFIRMED/PRE-IMPULSE
  extreme: 2.00,         // FLUSH/BASE/BLOWOFF/DISTRIBUTION
};
// Сумира теглата на всички newFired сигнали в дадена посока, ограничавайки
// всяко семейство до неговия таван, преди да ги събере - сигнали БЕЗ family
// (EARLY BUILD-UP) се броят изцяло, без таван.
function computeFamilyCappedScore(signals, direction) {
  const byFamily = {};
  let uncapped = 0;
  for (const sig of signals) {
    if (sig.direction !== direction) continue;
    if (sig.family) byFamily[sig.family] = (byFamily[sig.family] || 0) + sig.weight;
    else uncapped += sig.weight;
  }
  let total = uncapped;
  for (const family in byFamily) total += Math.min(byFamily[family], SIGNAL_FAMILY_MAX[family]);
  return total;
}

// ACTIVE SIGNAL MEMORY - преди тази промяна longScore/shortScore се смятаха
// само от newFired (тик по тик), затова последователно развиващо се движение
// (WARMING @13:00 -> MM @13:05 -> CONFIRMED @13:15) никога не се комбинираше
// в общ резултат - всеки сигнал сам пали cooldown-а си и излиза от newFired
// на следващите тикове, преди да успее да се "срещне" с останалите. Сега
// всеки нов сигнал се пази в state.activeSignals (keyed по label, за dedup -
// повторен fire на СЪЩИЯ label просто обновява timestamp/expiresAt, не се
// трупа многократно), с изтичане според типа му (SIGNAL_MEMORY_MINUTES).
// longScore/shortScore се смятат от ВСИЧКИ още неизтекли активни сигнали (нови
// + запомнени), но family caps продължават да важат непроменени - паметта не
// заобикаля SIGNAL_FAMILY_MAX. Разни посоки (LONG memory + нов SHORT сигнал)
// НЕ се трият автоматично една друга - и двете участват в computeDirectionConfidence,
// за да могат да покажат СМЕСЕНИ СИГНАЛИ коректно.
function updateActiveSignals(state, newFired) {
  if (!state.activeSignals) state.activeSignals = {};
  const now = Date.now();
  for (const sig of newFired) {
    const minutes = SIGNAL_MEMORY_MINUTES[sig.type] ?? SIGNAL_REPEAT_COOLDOWN_MIN;
    state.activeSignals[sig.label] = {
      label: sig.label, direction: sig.direction, weight: sig.weight, family: sig.family,
      at: now, expiresAt: now + minutes * 60000,
    };
  }
}
// Връща масив от още неизтеклите активни сигнали (за computeFamilyCappedScore)
// и същевременно чисти изтеклите записи от state (не растат безкрайно в KV).
function getActiveSignals(state) {
  if (!state.activeSignals) return [];
  const now = Date.now();
  const active = [];
  for (const label in state.activeSignals) {
    const s = state.activeSignals[label];
    if (s.expiresAt > now) active.push(s);
    else delete state.activeSignals[label];
  }
  return active;
}
// Заменя старото MIN_TP_CONFIRMATION_HITS (брой сигнали) - сега сравнява
// точковия резултат на мнозинството, не суров брой сигнали (виж SIGNAL_WEIGHTS/
// SIGNAL_FAMILY_MAX по-горе). При праг 3.0 НИТО ЕДИН единичен сигнал - дори
// най-силният, PRE-IMPULSE (2.50) - не може сам да отключи TP; винаги трябва
// комбинация от поне два (нов + активен от паметта), чиято обща family-capped
// сума достига 3.0 (напр. CONFIRMED 2.00 + HOT 1.00, или PRE-IMPULSE 2.50 +
// EARLY BUILD-UP 0.50). Все пак прагът е СЪЩЕСТВЕНО по-нисък от старата система,
// където всеки отделен сигнал (слаб или силен) се брояха еднакво като "1 сигнал"
// и трябваше да се съберат МНОГО повече на брой, за да минат.
const MIN_TP_SCORE = 3.0;
// Отделен, по-нисък праг само за ДАЛИ изобщо да пратим WhatsApp известие -
// самотен слаб/ранен сигнал (WARMING/EARLY BUILD-UP 0.5т, MM 1.5т, MM x25
// 1.75т) вече не праща цяло известие (с цена/съпротива/подкрепа/Long-Short)
// сам по себе си - реален случай, докладван от потребителя: ~100 известия
// от 10ч насам, повечето под този праг, чист шум. WARMING/EARLY BUILD-UP си
// остават "рано предупреждение" - продължават да се смятат/пазят в KV
// cooldown-а нормално, само НЕ пращат известие, докато не се съберат с още
// нещо (или сами по себе си не достигнат по-силен сигнал като CONFIRMED/
// PRE-IMPULSE, 2.0-2.5т). Различен от MIN_TP_SCORE (3.0), който само решава
// дали TP1-5 се показват В известие, което вече се праща.
const MIN_NOTIFY_SCORE = 2.5;

function computeDirectionConfidence(longScore, shortScore) {
  const total = longScore + shortScore;
  const longPct = total ? Math.round((longScore / total) * 100) : 0;
  const shortPct = total ? 100 - longPct : 0;
  const majority = Math.max(longScore, shortScore);
  const minority = Math.min(longScore, shortScore);
  const ratioOK = total > 0 && (minority === 0 || majority >= minority * DIRECTION_CONFIDENCE_RATIO);
  const enoughScore = majority >= MIN_TP_SCORE;
  const confident = ratioOK && enoughScore;
  const direction = longScore === shortScore ? null : (longScore > shortScore ? 'long' : 'short');
  return { direction, confident, longPct, shortPct, longScore, shortScore, total, majority, ratioOK, enoughScore };
}

// MOMENTUM AGREEMENT (2026-12-05, собственикът поиска видимост на
// взаимодействието между Bottom/Top Detector (calcSetupState - TARGET+VAH/
// VAL, MEAN REVERSION) и Momentum (computeDirectionConfidence по-горе,
// SIGNAL_WEIGHTS/family-capped резултат) - двата режима работят напълно
// независимо по дизайн (виж discussion-а за SUI конфликт кейса: TARGET
// SHORT + TREND CONTINUATION LONG едновременно, часове наред - умишлено, за
// да не доминира автоматично единия механизъм) - затова тук НЕ ги сливаме и
// НЕ добавяме нов гейт/veto, само правим разминаването ВИДИМО като отделно,
// чисто observability поле (точно случая от 05.12.2026 03:25-03:29 - LONG
// SETUP на BTC/BNB/UNI/... докато Momentum продължава SHORT). 'no_setup'/
// 'no_momentum_direction' разграничени изрично от 'aligned'/'diverging' -
// никога default към едното.
function classifyMomentumAgreement(setupDirection, momentumDirection) {
  if (!setupDirection) return 'no_setup';
  if (!momentumDirection) return 'no_momentum_direction';
  return setupDirection === momentumDirection ? 'aligned' : 'diverging';
}

// kvPrefix (по избор, default 'sigstate' - 100% същото поведение за всеки
// съществуващ caller) - MR INTEGRATION (29.11, виж discussion-а "MR→SS
// независимост на статистиката") подава 'mrsigstate' за кандидатите от
// Migration Radar пула, за да НЕ споделя cooldown/SETUP/ARMED състояние със
// CORE/DISCOVERY - иначе MR-driven анализ би променил sigstate, което по-късно
// DISCOVERY вижда за СЪЩИЯ символ, развалящ контролната статистика "би ли я
// открил SS сам". Телеметрията (telemetry:/tagoutcome:/tclifecycle:) остава
// СПОДЕЛЕНА (неадресирана тук) - изолацията е само за sigstate.
async function loadSymbolState(env, symbol, kvPrefix = 'sigstate') {
  if (!env.ALERT_STATE) return {};
  const raw = await env.ALERT_STATE.get(`${kvPrefix}:${symbol}`);
  return raw ? JSON.parse(raw) : {};
}
async function saveSymbolState(env, symbol, state, kvPrefix = 'sigstate') {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(`${kvPrefix}:${symbol}`, JSON.stringify(state));
}

// Сканира един символ, обновява/пази неговото cooldown+ACTIVE SIGNAL MEMORY
// състояние в KV, и връща { newFired, activeFired, ... } - newFired са
// етикетите на ГЕНУИННО новите събития този тик (нова затворена свещ за
// структурните тагове, ново появяване/реокуряне за LIVE тагове - виж
// tagCanFire/isNewLiveEvent по-горе; празен масив = "нищо ново тази
// обиколка"); activeFired са ВСИЧКИ още неизтекли активни сигнали (текущо
// верни ОТ ТОЗИ тик, нови И продължаващи, + запомнени от предишни тикове),
// от които реално се смятат longScore/shortScore.
// kvPrefix (по избор, default 'sigstate') - виж бележката при
// loadSymbolState/saveSymbolState по-горе. Подаден чак дотук от
// checkMarketSignals -> processWatchlistSymbol -> тук, за да позволи на MR
// INTEGRATION-а собствен, изолиран sigstate namespace (mrsigstate) - 100%
// същото поведение за всеки съществуващ caller (CORE/DISCOVERY), които не го подават.
async function scanSymbolSignals(env, symbol, kvPrefix = 'sigstate') {
  // т.8 от анализа - увеличена история (от 60/40/60/210/20) за по-стабилно
  // Wilder RSI/ATR "warm-up" (Wilder RMA носи затихваща памет от ЦЯЛАТА
  // подадена история, не само последния period+1 прозорец - колкото повече
  // свещи назад, толкова по-близо до TradingView стойността за същия момент)
  // и по-стабилни EMA20/EMA50/EMA200. Самите Wilder формули (calcRSI/calcATR)
  // НЕ са пипнати тук - само броят подадени свещи. MEXC fallback (2026-11-28,
  // виж fetchAllKlinesForSymbol по-горе) - прозрачно за останалата логика тук,
  // klinesToCandles() получава РАВНОЗНАЧЕН array-of-arrays независимо от
  // реалния източник.
  const { k15, k5, k1h, k4h, k1d, priceSource } = await fetchAllKlinesForSymbol(env, symbol);
  const c15 = klinesToCandles(k15), c5 = klinesToCandles(k5), c1h = klinesToCandles(k1h);
  const c4h = klinesToCandles(k4h), c1d = klinesToCandles(k1d);
  // CONFIRMED/структурни детектори (SHIFT/SHIFT▼/IMPULSE/IMPULSE+ATR/CONFIRMED/
  // BUILD-UP CONFIRMED/PRE-IMPULSE) трябва да гледат само последната ЗАТВОРЕНА
  // свещ, за да не се появяват/изчезват насред текущата незатворена свещ.
  // EARLY/LIVE детекторите (EARLY BUILD-UP, WARMING/HOT/SUPER, MM/MM x25/MM-OSC)
  // остават на живите candles (c1h/c5/c15) - целта им е ранно предупреждение.
  const c15Closed = c15.slice(0, -1);
  const c5Closed = c5.slice(0, -1);
  const c1hClosed = c1h.slice(0, -1);
  const c4hClosed = c4h.slice(0, -1);
  const c1dClosed = c1d.slice(0, -1); // за PHASE CYCLE ENGINE (Death Cross/50 DMA/chg7d) по-долу

  const rsi4h = c4h.length ? calcRSI(c4h.map(x=>x.close), 14) : null;
  const rsi1d = c1d.length ? calcRSI(c1d.map(x=>x.close), 14) : null;
  const htfExtreme = rsi4h!=null && rsi1d!=null && rsi4h<35 && rsi1d<35;
  const htfOverbought = rsi4h!=null && rsi1d!=null && rsi4h>65 && rsi1d>65;

  const flush = calcFlushSignal(c15, htfExtreme);
  const blowoff = calcBlowoffSignal(c15, htfOverbought);
  const base = calcBaseSignal(c1h, htfExtreme);
  const distribution = calcDistributionSignal(c1h, htfOverbought);
  const squeeze = calcSqueezeSignal(c5);
  const dumpSqueeze = calcDumpSqueezeSignal(c5);
  const shift = calcShiftSignal(c1hClosed);
  const shiftDown = calcShiftDownSignal(c1hClosed);
  const impulse = calcImpulseSignal(c1hClosed, flush);
  // openTime на съответната затворена свещ за всеки CONFIRMED/структурен таг -
  // ползва се от tagCanFire/markTagFired за "1 сигнал на затворена свещ" (виж
  // бележката там). LIVE таговете по-долу не пращат candleTime.
  const shiftCandleTime = c1hClosed.length ? c1hClosed[c1hClosed.length - 1].openTime : null;
  const confirmedCandleTime = c15Closed.length ? c15Closed[c15Closed.length - 1].openTime : null;
  const impulseAtrCandleTime = c5Closed.length ? c5Closed[c5Closed.length - 1].openTime : null;
  const buildUpCandleTime = c4hClosed.length ? c4hClosed[c4hClosed.length - 1].openTime : null;

  const state = await loadSymbolState(env, symbol, kvPrefix);
  // ATR(1ч) - чисто адитивно връщано поле (виж return-а по-долу), нужно на MR
  // INTEGRATION-а за адаптивния "не гоним" early-exit (>2xATR без SETUP, виж
  // discussion-а) - реюзва СЪЩИТЕ вече изтеглени c1hClosed свещи, БЕЗ нова
  // мрежова заявка. Никой съществуващ caller не чете полето -> нулева промяна
  // в поведението за CORE/DISCOVERY.
  const atr1h = calcATR(c1hClosed, 14);

  // CAPITULATION ALERT (виж flushCanFire/baseCanFire по-горе) - собствено
  // известие за FLUSH/BASE, независимо от majority/MIN_NOTIFY_SCORE гейта на
  // главното известие по-долу. Не влияе на flush/base boolean-а нито на
  // longScore/shortScore - само маркира state при реално изпращане.
  // ВАЖНО: flushCanFire/baseCanFire четат state.flushActive/baseActive ОТ
  // ПРЕДИШНИЯ тик (edge-detection) - затова проверката е ПРЕДИ презаписа на
  // *Active по-долу, не след него.
  const flushFired = flush && flushCanFire(state);
  const baseFired = base && baseCanFire(state);
  if (flushFired) markFlushFired(state);
  if (baseFired) markBaseFired(state);
  // || undefined (не просто `= flush`) - JSON.stringify пропуска undefined
  // полета, затова state за символ, който никога не е имал FLUSH/BASE, остава
  // напълно непроменен (нула бойлърплейт за вечно-false флагове в KV).
  state.flushActive = flush || undefined;
  state.baseActive = base || undefined;

  const early = calcBuildUpEarly(c1h);
  // т.9 - early.long и early.short теоретично могат да са ВЕДНЪЖ и двете true
  // (независими условия), при което старото `dir: early.long ? 1 : -1` тихо
  // предпочиташе LONG без основание. Сега арминг на Build-Up прозореца става
  // само при ЕДНОЗНАЧНА посока (long !== short) - EARLY BUILD-UP сигналите
  // по-долу (fired.push) продължават да излизат и в двете посоки нормално,
  // само самият прозорец не се арм-ва в двусмисления случай.
  if ((early.long !== early.short) && buildUpCanArm(state)) {
    state.buildUpWindow = { until: Date.now() + BUILDUP_MAX_HOURS * 3600000, dir: early.long ? 1 : -1 };
    markBuildUpArmed(state);
  }
  const buildUpWindow = state.buildUpWindow;
  const withinBuildUpWindow = !!buildUpWindow && Date.now() < buildUpWindow.until;
  const trend4h = calc4hTwoBarTrend(c4hClosed);
  const emaFilter = calcEmaTrendFilter(c4hClosed);
  const buildUpConfirmLong = withinBuildUpWindow && buildUpWindow.dir === 1 && trend4h.bull && emaFilter.bull;
  const buildUpConfirmShort = withinBuildUpWindow && buildUpWindow.dir === -1 && trend4h.bear && emaFilter.bear;
  if (buildUpConfirmLong || buildUpConfirmShort) state.buildUpWindow = null;
  const buildUpAtrExpanding = calcATRExpansion(c4hClosed);
  const preImpulseLong = buildUpConfirmLong && buildUpAtrExpanding;
  const preImpulseShort = buildUpConfirmShort && buildUpAtrExpanding;

  const bigVol4h = calc4HBigVolume(c4h);
  if (bigVol4h.active) {
    const dirVal = bigVol4h.direction === 'up' ? 1 : -1;
    state.warmingBoost = { until: Date.now() + WARMING_BOOST_HOURS*3600000, dir: dirVal };
  }
  const boost = state.warmingBoost;
  const boostActive = !!boost && Date.now() < boost.until;
  // Directional Warming Boost (PRIORITY 2 от финалния анализ) - boostActive
  // сам по себе си не казва НИЩО за посоката на текущото движение, само че
  // ИМА активен 4H BIG VOLUME boost в НЯКАКВА посока (boost.dir). Старият код
  // прилагаше easeFactor безусловно щом boostActive е true, независимо дали
  // boost.dir съвпада с посоката на свещта, която calcWarmingTier/superDownDump
  // всъщност оценяват в момента - 4H BIG VOLUME UP можеше да улесни прага и за
  // WARMING/SUPER DOWN движение, което е нелогично (up обем не би трябвало да
  // прави down движенията по-лесни за отключване). Директната посока на
  // ТЕКУЩАТА последна 1ч свещ се смята тук по същата формула като вътре в
  // calcWarmingTier (last.close > last.open), за да може easeFactor да се
  // прецени ПРЕДИ извикването - warmingPreviewDirection винаги съвпада с
  // warming.direction по-долу, защото е точно същото сравнение върху същата
  // свещ.
  const warmingLastCandle = c1h.length ? c1h[c1h.length - 1] : null;
  const warmingPreviewDirection = warmingLastCandle
    ? (warmingLastCandle.close > warmingLastCandle.open ? 'up' : warmingLastCandle.close < warmingLastCandle.open ? 'down' : 'flat')
    : 'flat';
  const boostMatchesDirection = boostActive && (
    (boost.dir === 1 && warmingPreviewDirection === 'up') ||
    (boost.dir === -1 && warmingPreviewDirection === 'down')
  );
  const easeFactor = boostMatchesDirection ? (1 - WARMING_BOOST_PCT) : 1;
  const dumpCascade = calcDumpCascade(c15);
  const warming = calcWarmingTier(c1h, { easeFactor });
  const warmPrice = c1h.length ? c1h[c1h.length - 1].close : null;
  // SUPER DOWN (DUMP) приоритет (т.10) - проверяваме ПЪРВО, с ОТДЕЛЕН cooldown
  // ключ ('superDown', не 'super'). Старият ред проверяваше/палеше нормалния
  // SUPER тир ПЪРВИ, който маркираше cooldown ключ 'super' с dir='down' В
  // СЪЩИЯ тик, преди superDownDump въобще да е бил проверен - warmingTierAllowed
  // за 'super'/'down' веднага виждаше s.dir === direction и връщаше false, така
  // че DUMP вариантът структурно никога не можеше да гръмне заедно с нормален
  // SUPER▼ на едно и също движение (споделен cooldown ключ = race). Сега DUMP
  // се проверява първо на собствен ключ, и ако гръмне, потиска нормалния
  // SUPER за СЪЩОТО движение (super+down) - не и HOT/WARM, които остават
  // независими и могат да гърмят паралелно с DUMP нормално.
  const compressOK = warming.atrPct != null && warming.atrPct <= 0.75;
  const superDownDump = dumpCascade.active && warming.direction === 'down' && compressOK
    && warming.volX != null && warming.volX >= (3.0 * easeFactor * WARMING_DUMP_EASE)
    && warmingTierAllowed(state, 'superDown', 'down', warmPrice);
  if (superDownDump) markWarmingFired(state, 'superDown', 'down', warmPrice);

  let warmTier = 'none';
  const superSuppressedByDump = superDownDump && warming.tier === 'super' && warming.direction === 'down';
  if (warming.tier !== 'none' && !superSuppressedByDump && warmingTierAllowed(state, warming.tier, warming.direction, warmPrice)) {
    warmTier = warming.tier;
    markWarmingFired(state, warming.tier, warming.direction, warmPrice);
  }

  const ctx15 = calcWarmingContext(c15);
  if (ctx15.warming) state.mmArm = { until: Date.now() + MM_ARM_MINUTES * 60000 };
  const armed = !!state.mmArm && Date.now() < state.mmArm.until;
  const entry5 = calcEntryImpulse(c5);
  const x25 = calcMMx25Entry(c5);
  const mmPrice = c5.length ? c5[c5.length - 1].close : null;
  let mmLong = false, mmShort = false, mmX25Long = false, mmX25Short = false;
  if (armed && ctx15.biasLong && entry5.impulseUp && mmCanFire(state, 'mm', 1, MM_COOLDOWN_MIN, mmPrice)) { mmLong = true; markMMFired(state, 'mm', 1, mmPrice); }
  if (armed && ctx15.biasShort && entry5.impulseDn && mmCanFire(state, 'mm', -1, MM_COOLDOWN_MIN, mmPrice)) { mmShort = true; markMMFired(state, 'mm', -1, mmPrice); }
  if (armed && ctx15.biasLong && x25.long && mmCanFire(state, 'x25', 1, MM_X25_COOLDOWN_MIN, mmPrice)) { mmX25Long = true; markMMFired(state, 'x25', 1, mmPrice); }
  if (armed && ctx15.biasShort && x25.short && mmCanFire(state, 'x25', -1, MM_X25_COOLDOWN_MIN, mmPrice)) { mmX25Short = true; markMMFired(state, 'x25', -1, mmPrice); }

  const oscEntry = calcMMOscEntry(c5);
  const oscS = state.mmOsc || {};
  const oscInWindow = !!oscS.windowUntil && Date.now() < oscS.windowUntil;
  if (oscInWindow && oscS.dir === 1 && calcMMOscPullbackZone(oscEntry.osc, 1)) oscS.sawPullback = true;
  if (oscInWindow && oscS.dir === -1 && calcMMOscPullbackZone(oscEntry.osc, -1)) oscS.sawPullback = true;
  const oscRawLong = oscEntry.long && mmOscCanFire(state, 'long');
  const oscRawShort = oscEntry.short && mmOscCanFire(state, 'short');
  const oscReLong = oscRawLong && oscInWindow && oscS.dir === 1 && oscS.sawPullback;
  const oscReShort = oscRawShort && oscInWindow && oscS.dir === -1 && oscS.sawPullback;
  const oscBestLong = oscRawLong && !oscReLong;
  const oscBestShort = oscRawShort && !oscReShort;
  if (oscRawLong) { markMMOscFired(state, 'long'); oscS.dir = 1; oscS.windowUntil = Date.now() + MMOSC_REWINDOW_MIN * 60000; oscS.sawPullback = false; }
  if (oscRawShort) { markMMOscFired(state, 'short'); oscS.dir = -1; oscS.windowUntil = Date.now() + MMOSC_REWINDOW_MIN * 60000; oscS.sawPullback = false; }
  state.mmOsc = oscS;

  const impulseAtr = calcImpulseAtrSignal(c5Closed);
  const confirmed = calcConfirmedSignal(c15Closed, c1hClosed);

  // fired е масив от {label, direction, weight, family, candleTime, type} обекти -
  // direction/weight/family тук са ИЗТОЧНИКЪТ на истината за приноса на всеки
  // сигнал в LONG/SHORT точковия резултат (не се извежда чрез повторно
  // парсене на текста на label по-долу); type сочи към SIGNAL_MEMORY_MINUTES
  // (виж ACTIVE SIGNAL MEMORY по-горе). longScore/shortScore НЕ се смятат
  // тук - смятат се по-долу, от activeSignals (текущо-верни ОТ ТОЗИ тик +
  // още неизтекли стари сигнали от паметта), след като fired се раздели на
  // CLOSED (tagCanFire) и LIVE (isNewLiveEvent) - виж бележките там.
  const fired = [];
  if (flush) fired.push({ label: '💥 FLUSH', direction: 'long', weight: SIGNAL_WEIGHTS.flush, family: 'extreme', type: 'flush' });
  if (blowoff) fired.push({ label: '🔥 BLOWOFF', direction: 'short', weight: SIGNAL_WEIGHTS.blowoff, family: 'extreme', type: 'blowoff' });
  if (base) fired.push({ label: '🔵 BASE', direction: 'long', weight: SIGNAL_WEIGHTS.base, family: 'extreme', type: 'base' });
  if (distribution) fired.push({ label: '🟠 DISTRIBUTION', direction: 'short', weight: SIGNAL_WEIGHTS.distribution, family: 'extreme', type: 'distribution' });
  if (squeeze) fired.push({ label: '🟣 SQUEEZE', direction: 'long', weight: SIGNAL_WEIGHTS.squeeze, family: 'volumeMomentum', type: 'squeeze' });
  if (dumpSqueeze) fired.push({ label: '🟣 DUMP SQUEEZE', direction: 'short', weight: SIGNAL_WEIGHTS.dumpSqueeze, family: 'volumeMomentum', type: 'dumpSqueeze' });
  if (shift) fired.push({ label: '🟠 SHIFT', direction: 'long', weight: SIGNAL_WEIGHTS.shift, family: 'structure', candleTime: shiftCandleTime, type: 'shift' });
  if (shiftDown) fired.push({ label: '🟠 SHIFT ▼', direction: 'short', weight: SIGNAL_WEIGHTS.shiftDown, family: 'structure', candleTime: shiftCandleTime, type: 'shiftDown' });
  if (impulse.long) fired.push({ label: '🟢 IMPULSE LONG', direction: 'long', weight: SIGNAL_WEIGHTS.impulse, family: 'impulseFamily', candleTime: shiftCandleTime, type: 'impulse' });
  if (impulse.short) fired.push({ label: '🔴 IMPULSE SHORT', direction: 'short', weight: SIGNAL_WEIGHTS.impulse, family: 'impulseFamily', candleTime: shiftCandleTime, type: 'impulse' });
  // т.9 продължение - buildUpCanArm по-горе вече пази арминга на Build-Up
  // прозореца от двусмисления случай early.long===early.short===true, но
  // самите EARLY BUILD-UP▲/▼ сигнали по-долу бяха независими if-ове и
  // продължаваха да могат да гръмнат ЕДНОВРЕМЕННО в такъв случай - реално
  // наблюдавано в известие за INJ (choppy/свиващ се пазар), добавяйки 0.50т
  // едновременно в LONG и SHORT без реално основание (двете "ранни
  // предупреждения" са взаимно противоречиви, не независими доказателства).
  // Сега EARLY BUILD-UP гърми само при еднозначна посока, като арминга.
  const earlyUnambiguous = early.long !== early.short;
  if (earlyUnambiguous && early.long) fired.push({ label: '🟡 EARLY BUILD-UP ▲', direction: 'long', weight: SIGNAL_WEIGHTS.earlyBuildUp, family: null, type: 'earlyBuildUp' });
  if (earlyUnambiguous && early.short) fired.push({ label: '🟡 EARLY BUILD-UP ▼', direction: 'short', weight: SIGNAL_WEIGHTS.earlyBuildUp, family: null, type: 'earlyBuildUp' });
  if (buildUpConfirmLong) fired.push({ label: '🟢 BUILD-UP CONFIRMED ▲', direction: 'long', weight: SIGNAL_WEIGHTS.buildUpConfirmed, family: 'structure', candleTime: buildUpCandleTime, type: 'buildUpConfirmed' });
  if (buildUpConfirmShort) fired.push({ label: '🔴 BUILD-UP CONFIRMED ▼', direction: 'short', weight: SIGNAL_WEIGHTS.buildUpConfirmed, family: 'structure', candleTime: buildUpCandleTime, type: 'buildUpConfirmed' });
  if (preImpulseLong) fired.push({ label: '🚀 PRE-IMPULSE ▲', direction: 'long', weight: SIGNAL_WEIGHTS.preImpulse, family: 'structure', candleTime: buildUpCandleTime, type: 'preImpulse' });
  if (preImpulseShort) fired.push({ label: '💥 PRE-IMPULSE ▼', direction: 'short', weight: SIGNAL_WEIGHTS.preImpulse, family: 'structure', candleTime: buildUpCandleTime, type: 'preImpulse' });
  if (warmTier === 'warm') fired.push({ label: `🔵 WARMING ${warming.direction === 'up' ? '▲' : '▼'}`, direction: warming.direction === 'up' ? 'long' : 'short', weight: SIGNAL_WEIGHTS.warming, family: 'volumeMomentum', type: 'warming' });
  if (warmTier === 'hot') fired.push({ label: `🟠 HOT ${warming.direction === 'up' ? '▲' : '▼'}`, direction: warming.direction === 'up' ? 'long' : 'short', weight: SIGNAL_WEIGHTS.hot, family: 'volumeMomentum', type: 'hot' });
  if (warmTier === 'super') fired.push({ label: `${warming.direction === 'up' ? '🟢' : '🔴'} SUPER ${warming.direction === 'up' ? '▲' : '▼'}`, direction: warming.direction === 'up' ? 'long' : 'short', weight: SIGNAL_WEIGHTS.super, family: 'volumeMomentum', type: 'super' });
  if (superDownDump) fired.push({ label: '🚨 SUPER DOWN (DUMP)', direction: 'short', weight: SIGNAL_WEIGHTS.superDown, family: 'volumeMomentum', type: 'superDown' });
  if (mmLong) fired.push({ label: '🟢 MM LONG', direction: 'long', weight: SIGNAL_WEIGHTS.mm, family: 'mmEngine', type: 'mm' });
  if (mmShort) fired.push({ label: '🔴 MM SHORT', direction: 'short', weight: SIGNAL_WEIGHTS.mm, family: 'mmEngine', type: 'mm' });
  if (mmX25Long) fired.push({ label: '💎 MM x25 LONG', direction: 'long', weight: SIGNAL_WEIGHTS.mmX25, family: 'mmEngine', type: 'mmX25', magnitude: x25.emaDistancePct });
  if (mmX25Short) fired.push({ label: '💀 MM x25 SHORT', direction: 'short', weight: SIGNAL_WEIGHTS.mmX25, family: 'mmEngine', type: 'mmX25', magnitude: x25.emaDistancePct });
  if (oscBestLong) fired.push({ label: '🟢▲ MM-OSC BEST LONG', direction: 'long', weight: SIGNAL_WEIGHTS.mmOscBest, family: 'mmEngine', type: 'mmOscBest' });
  if (oscBestShort) fired.push({ label: '🔴▼ MM-OSC BEST SHORT', direction: 'short', weight: SIGNAL_WEIGHTS.mmOscBest, family: 'mmEngine', type: 'mmOscBest' });
  if (oscReLong) fired.push({ label: '🟢△ MM-OSC RE-LONG', direction: 'long', weight: SIGNAL_WEIGHTS.mmOscRe, family: 'mmEngine', type: 'mmOscRe' });
  if (oscReShort) fired.push({ label: '🔴▽ MM-OSC RE-SHORT', direction: 'short', weight: SIGNAL_WEIGHTS.mmOscRe, family: 'mmEngine', type: 'mmOscRe' });
  if (impulseAtr.long) fired.push({ label: '⚡ IMPULSE+ATR ▲', direction: 'long', weight: SIGNAL_WEIGHTS.impulseAtr, family: 'impulseFamily', candleTime: impulseAtrCandleTime, type: 'impulseAtr', magnitude: impulseAtr.atrPct });
  if (impulseAtr.short) fired.push({ label: '⚡ IMPULSE+ATR ▼', direction: 'short', weight: SIGNAL_WEIGHTS.impulseAtr, family: 'impulseFamily', candleTime: impulseAtrCandleTime, type: 'impulseAtr', magnitude: impulseAtr.atrPct });
  if (confirmed.long) fired.push({ label: '✅ CONFIRMED ▲', direction: 'long', weight: SIGNAL_WEIGHTS.confirmed, family: 'structure', candleTime: confirmedCandleTime, type: 'confirmed' });
  if (confirmed.short) fired.push({ label: '✅ CONFIRMED ▼', direction: 'short', weight: SIGNAL_WEIGHTS.confirmed, family: 'structure', candleTime: confirmedCandleTime, type: 'confirmed' });

  // Разделяне CLOSED-CANDLE (candleTime != null) от LIVE (candleTime == null) -
  // всеки тип ползва собствения си "ново ли е събитието" механизъм (виж
  // бележките при tagCanFire и isNewLiveEvent по-горе).
  const now = Date.now();
  const closedFiredRaw = fired.filter(sig => sig.candleTime != null);
  const liveFiredRaw = fired.filter(sig => sig.candleTime == null);

  const newClosedFired = closedFiredRaw.filter(sig => tagCanFire(state, sig.label, sig.candleTime));
  newClosedFired.forEach(sig => markTagFired(state, sig.label, sig.candleTime));

  // ВСЕКИ текущо-верен LIVE сигнал опреснява присъствието си (markLiveSeen),
  // независимо дали е ново или продължаващо събитие - иначе isNewLiveEvent
  // никога няма как да "знае", че сигналът е бил непрекъснато активен.
  const newLiveFired = liveFiredRaw.filter(sig => isNewLiveEvent(state, sig.label, now));
  liveFiredRaw.forEach(sig => markLiveSeen(state, sig.label, now));

  // newFired = само ГЕНУИННО нови събития (нова затворена свещ за структурните,
  // ново появяване/реокуряне за LIVE) - това е единственият източник за "има
  // ли изобщо нов сигнал" (виж checkMarketSignals), а не просто "минаха Х мин".
  const newFired = [...newClosedFired, ...newLiveFired];

  // ACTIVE SIGNAL MEMORY (виж updateActiveSignals/getActiveSignals по-горе) -
  // longScore/shortScore се смятат от ВСИЧКИ още неизтекли активни сигнали
  // (текущо-верни ОТ ТОЗИ тик, нови И продължаващи, + запомнени от предишни
  // тикове), не само от newFired - за да могат последователни сигнали
  // (WARMING -> MM -> CONFIRMED) реално да се съберат в общ резултат, и за да
  // не изтича паметта на едно продължаващо LIVE доказателство само защото не
  // се брои за "ново" (виж isNewLiveEvent по-горе).
  updateActiveSignals(state, [...newClosedFired, ...liveFiredRaw]);
  const activeSignals = getActiveSignals(state);
  const longScore = computeFamilyCappedScore(activeSignals, 'long');
  const shortScore = computeFamilyCappedScore(activeSignals, 'short');

  const price = c5.length ? c5[c5.length - 1].close : null;
  const { support, resistance } = calcSupportResistance(c1h, 20);
  const confidence = computeDirectionConfidence(longScore, shortScore);

  // SIGNAL TAG OUTCOME TRACKER - пише нов pending запис за всеки ГЕНУИННО нов
  // (newFired) сигнал от TAG_OUTCOME_TRACKED_TYPES (виж коментара при
  // buildTagOutcomeRecord по-горе). Reuse-ва вече изчисления `price`/`now` -
  // БЕЗ нова мрежова заявка. concurrentTypes хваща ВСИЧКИ останали newFired
  // типове в тоя тик (не само tracked), за да видим реалната co-fire честота.
  if (env.ALERT_STATE && price != null) {
    const trackedNewFired = newFired.filter(sig => TAG_OUTCOME_TRACKED_TYPES.has(sig.type));
    if (trackedNewFired.length) {
      if (!state.pendingTagOutcomes) state.pendingTagOutcomes = [];
      const allNewTypes = newFired.map(sig => sig.type);
      for (const sig of trackedNewFired) {
        const concurrentTypes = allNewTypes.filter(t => t !== sig.type);
        const record = buildTagOutcomeRecord({ symbol, type: sig.type, direction: sig.direction, at: now, price, concurrentTypes, magnitude: sig.magnitude });
        const tagOutcomeKey = `tagoutcome:${symbol}:${record.at}:${sig.type}`;
        await env.ALERT_STATE.put(tagOutcomeKey, JSON.stringify(record));
        await appendTagOutcomeTypeIndex(env, sig.type, tagOutcomeKey);
        state.pendingTagOutcomes.push({ key: tagOutcomeKey, horizons: buildPendingOutcomeHorizons(record.at), entryPrice: price, direction: sig.direction, entryAt: record.at });
      }
    }
  }

  // ---- PHASE CYCLE ENGINE (виж дефинициите на константите/функциите по-горе,
  // непосредствено след fetchFundingWorker) - реюзва вече изчислените в тази
  // функция detektori (warmTier/warming/bigVol4h/early/buildUpConfirmLong-Short/
  // preImpulseLong-Short/confirmed/shiftDown), само 5 нови паралелни заявки за
  // данните, които Worker-ът не тегли никъде другаде (OI/order book/24ч/
  // Long-Short/funding - последните две вече се теглят от checkMacroSqueeze за
  // друга цел, тук е отделно извикване, огледално на съществуващия прецедент).
  // НЕ променя по никакъв начин longScore/shortScore/confidence по-горе.
  // COINGLASS LIQUIDATION DIAGNOSTICS (shadow) - стартира паралелно с
  // Promise.all по-долу, САМО при env.LIQ_DIAG_ENABLED === '1'. Legacy
  // liquidationOrders заявката остава непроменена.
  const liqDiagFetchPromise = isLiqDiagEnabled(env) ? fetchLiquidationOrdersShadow(env, symbol).catch(() => null) : null;
  // BINANCE LIQUIDATION LIVE (виж isLiqLiveEnabled/fetchLiquidationOrdersLive
  // по-горе) - САМО при env.LIQ_LIVE_ENABLED === '1' заменя мъртвия CoinGlass
  // източник (fetchLiquidationOrdersWorker, CG_API_KEY липсва) с реалните
  // Binance forceOrder данни от DigitalOcean relay-я. calcLiquidationCascade/
  // accumulateLiquidationGravity по-долу остават напълно непроменени - само
  // входният масив вече идва от друг източник. liqLiveEnabled=false (default)
  // -> liquidationFetch идва от legacy пътя, байт-идентично на старото поведение.
  const liqLiveEnabled = isLiqLiveEnabled(env);
  const [oiHist, wallsRaw, chg24h, longShortCycle, fundingCycle, liquidationFetch, takerHist, spotKlinesHist] = await Promise.all([
    fetchOpenInterestHistWorker(env, symbol, '5m', 13),
    fetchOrderBookWallsWorker(env, symbol, price),
    fetch24hChangeWorker(env, symbol),
    fetchLongShortWorker(env, symbol),
    fetchFundingWorker(env, symbol),
    liqLiveEnabled ? fetchLiquidationOrdersLive(env, symbol) : fetchLiquidationOrdersWorker(env, symbol).then(orders => ({ orders, hasData: orders != null })),
    fetchTakerLongShortWorker(env, symbol, '5m', 13),
    fetchSpotKlinesWorker(env, symbol, '5m', 13),
  ]);
  const liquidationOrders = liquidationFetch.orders;
  // hasData разграничава "няма данни" (relay недостъпен/грешка/изключен) от
  // "данни има, но прозорецът е празен/без каскада" (легитимен неутрален
  // резултат) - виж liqConfirmStatus по-долу и изискването да не третираме
  // липсата на данни като потвърждение.
  const liquidationHasData = liquidationFetch.hasData;
  const oiDeltaPct = calcOiDeltaPct(oiHist);
  const oiCross = interpretOiPriceCross(warming.direction === 'up', oiDeltaPct);
  const wallBiasLong = !!wallsRaw && wallsRaw.buyWallUsd > wallsRaw.sellWallUsd;
  const sellWallDominant = !!wallsRaw && wallsRaw.sellWallUsd >= wallsRaw.buyWallUsd * WALL_DOMINANCE_RATIO;
  const chg7d = calcChg7dPct(c1dClosed);
  const ema50dSeries = calcEMASeries(c1dClosed.map(x => x.close), 50);
  const ema50d = ema50dSeries.length ? ema50dSeries[ema50dSeries.length - 1] : null;
  const overheated = calcOverheated(chg24h, chg7d, price, ema50d);
  const cycleLongPct = longShortCycle ? parseFloat(longShortCycle.longPct) : null;
  const topWatch = isTopWatch(overheated, fundingCycle, cycleLongPct);
  const fundingOK = fundingCycle == null || fundingCycle < TOP_WATCH_FUNDING_MIN;
  const deathCross = c1dClosed.length ? calcDeathCross(c1dClosed) : false;
  const dmaBear = calcEmaTrendFilter(c1dClosed).bear;
  const bearishStructureActive = (warmTier !== 'none' && warming.direction === 'down') || buildUpConfirmShort || preImpulseShort;
  const structuralShortConfirm = shiftDown || confirmed.short;
  const oiReversal = oiCross === 'short_continuation' || oiCross === 'long_exhaustion_risk';
  const macdCross = c1dClosed.length ? calcMACDCrossover(c1dClosed) : { bullish: false, bearish: false };
  const liquidationCascade = calcLiquidationCascade(liquidationOrders);

  const cycleLongScore = calcCycleLongScore({
    warmDirectionUp: warmTier !== 'none' && warming.direction === 'up',
    earlyLong: early.long,
    buildUpConfirmLong, preImpulseLong,
    bigVol4hUp: bigVol4h.active && bigVol4h.direction === 'up',
    oiCross, fundingOK, wallBiasLong,
    macdBullishCross: macdCross.bullish,
    liquidationCascadeBullish: liquidationCascade.bullish,
  });
  // SHORT_SCORE се смята САМО ако вече сме в TOP WATCH (секция B от
  // предложението - SHORT CONFIRMATION идва СЛЕД TOP WATCH gate-а, не преди).
  const cycleShortScore = topWatch ? calcCycleShortScore({
    deathCross, dmaBear, oiReversal, bearishStructureActive, sellWallDominant,
    longOverloaded: cycleLongPct != null && cycleLongPct >= TOP_WATCH_LONGPCT_MIN,
    structuralShortConfirm, macdBearishCross: macdCross.bearish,
    liquidationCascadeBearish: liquidationCascade.bearish,
  }) : 0;
  const cyclePhase = computeCyclePhase({
    longScore: cycleLongScore, shortScore: cycleShortScore, overheated, topWatch,
    warmTierActive: warmTier !== 'none',
    breakdownConfirmed: structuralShortConfirm,
  });
  const cyclePhaseChanged = cyclePhaseCanFire(state, cyclePhase);
  if (cyclePhaseChanged) markCyclePhase(state, cyclePhase);

  // ---- SPARK (виж дефинициите непосредствено след calcLiquidationCascade по-
  // горе) - реюзва вече изчислените в тази функция c1h/c4h (LIVE, за най-бърза
  // реакция - същата конвенция както WARMING/Early Build-Up), trend4h,
  // wallBiasLong/sellWallDominant, fundingCycle, и същия oiHist fetch (вече
  // разширен на limit=13 по-горе, за да не се прави отделна мрежова заявка).
  // НЕ променя по никакъв начин cycleLongScore/cycleShortScore/cyclePhase.
  // РЕАЛЕН БЪГ (открит при тестване на FLOW WARMING) - getSparkCoinTier
  // (викана вътре в calcSparkScore/calcFlowWarmingScore) очаква "чист" символ
  // без USDT наставка (MAJOR_COINS/SEMI_MAJOR_COINS съдържат 'BTC', 'ETH' и
  // т.н., НЕ 'BTCUSDT'), но `symbol` тук е пълният watchlist символ
  // ('BTCUSDT') - `MAJOR_COINS.has('BTCUSDT')` винаги е false, затова ВСЯКА
  // монета (включително BTC) тихо падаше в 'minor' tier (най-строгите
  // прагове: 8% OI/1.8x обем вместо 3%/1.3x за major). В Scanner UI
  // (signal-scanner.html) този бъг го няма - там вече се подава coin.symbol
  // (чист, без USDT). Поправка: чистим наставката ТУК, преди двете
  // извиквания по-долу - byte-identical принцип не важи тук, защото UI-то
  // никога не е имало бъга, само Worker-ът трябваше да го наследи погрешно.
  const symbolNoUsdt = symbol.replace('USDT', '');
  const oiMulti = calcOiMultiDelta(oiHist);
  const volAccel = calcVolAcceleration(c1h, c4h);
  const sparkChg1h = calcPriceChangePct(c1h, 1);
  const sparkChg4h = calcPriceChangePct(c4h, 1);
  const sparkStructureShift = calcStructureShift(c1h);
  const sparkWallBias = wallBiasLong ? 'long' : sellWallDominant ? 'short' : null;
  const sparkHtfAligned = trend4h.bull ? 'long' : trend4h.bear ? 'short' : null;
  const sparkSqueeze = calcSqueezeCondition({
    funding: fundingCycle, priceUp: sparkChg1h != null && sparkChg1h > 0,
    oiUp: oiMulti.delta15m != null && oiMulti.delta15m > 0, volUp: volAccel.tier !== 'none',
  });
  const sparkExtension = calcPriceExtension(sparkChg1h, sparkChg4h);
  const sparkScore = calcSparkScore({
    symbol: symbolNoUsdt, oiDelta15m: oiMulti.delta15m, volAccel, chg1h: sparkChg1h,
    structureShift: sparkStructureShift, squeeze: sparkSqueeze,
    wallBias: sparkWallBias, htfAligned: sparkHtfAligned,
  });
  const sparkDirection = sparkScore.longScore >= sparkScore.shortScore ? 'long' : 'short';
  const sparkMaxScore = Math.max(sparkScore.longScore, sparkScore.shortScore);
  // Задължителен твърд фактор (виж бележката при calcSparkScore) - реално
  // наблюдавани SPARK известия достигаха 4/7+ САМО от "меки", direction-
  // neutral фактори (priceCompressed + структура/wall/HTF), докато OI/VOL
  // ускорението изобщо не се е задействало - чист шум по време на тих пазар.
  const sparkHasHardFactor = sparkDirection === 'long' ? sparkScore.hasHardFactorLong : sparkScore.hasHardFactorShort;
  const sparkTier = getSparkTier(sparkMaxScore, sparkHasHardFactor);
  // т.8 от предложението - "3/7 показва в скенера, 4/7 задейства alert" -
  // WhatsApp известие пали само от 4/7 нагоре (spark/strongSpark/highProbability/
  // extreme), НЕ на 3/7 (earlyWatch). getSparkTier вече връща 'none', ако
  // sparkHasHardFactor е false, но проверяваме и тук изрично за защита.
  const sparkKey = (sparkMaxScore >= 4 && sparkHasHardFactor && !sparkExtension.extended) ? `${sparkDirection}:${sparkTier}` : 'none';
  const sparkFired = sparkCanFire(state, sparkKey);
  // Вариант Б (2026-12-05) - историята (markSparkFired) се обновява през
  // sparkHistoryChanged, НЕ през sparkFired/sparkCanFire - sparkFired
  // продължава да управлява САМО известията, байт-идентично на преди.
  if (sparkHistoryChanged(state, sparkKey)) markSparkFired(state, sparkKey);

  // Taker buy/sell обем (виж calcTakerFlowDelta по-горе) - засега само се
  // смята и връща, не участва в sparkKey/sparkFired/cyclePhase - инфраструктура
  // за предстоящите IDEA 01/05/06 детектори (виж git history за плана).
  const takerFlow = calcTakerFlowDelta(takerHist);
  // SPOT TAKER FLOW (2026-12-05) - calcTakerFlowDelta преизползван байт-
  // идентично върху spotKlinesHist (виж fetchSpotKlinesWorker по-горе) -
  // истински спот buy/sell delta, за разлика от takerFlow по-горе (futures).
  const spotTakerFlow = calcTakerFlowDelta(spotKlinesHist);
  // CAPITULATION/EXHAUSTION COMPOSITE (2026-12-06) - виж дефиницията на
  // calcCapitulationExhaustionComposite по-горе - реюзва ВСИЧКИ вече смятани
  // по-горе стойности (liquidationCascade/liquidationHasData/oiDeltaPct/
  // takerFlow.delta5m/spotTakerFlow.delta5m/base/distribution), нулева нова
  // заявка (spotKlinesHist вече изтеглен в Promise.all по-горе).
  const capitulationExhaustionComposite = calcCapitulationExhaustionComposite({
    liquidationCascade, liquidationHasData, oiDeltaPct, takerDelta5m: takerFlow.delta5m,
    spotTakerDelta5m: spotTakerFlow.delta5m, base, distribution,
  });

  // ---- FLOW WARMING (виж дефинициите непосредствено след fetchTakerLongShortWorker
  // по-горе) - реюзва вече изчислените oiMulti/volAccel/sparkChg1h (нула нови
  // мрежови заявки), собствено, независимо известие/cooldown от SPARK.
  const flowWarmingScore = calcFlowWarmingScore({
    symbol: symbolNoUsdt, oiDelta15m: oiMulti.delta15m, takerDelta15m: takerFlow.delta15m,
    volAccel, chg1h: sparkChg1h,
  });
  const flowWarmingDirection = flowWarmingScore.longScore >= flowWarmingScore.shortScore ? 'long' : 'short';
  const flowWarmingMaxScore = Math.max(flowWarmingScore.longScore, flowWarmingScore.shortScore);
  const flowWarmingHasHardFactor = flowWarmingDirection === 'long' ? flowWarmingScore.hasHardFactorLong : flowWarmingScore.hasHardFactorShort;
  const flowWarmingTier = getFlowWarmingTier(flowWarmingMaxScore, flowWarmingHasHardFactor);
  const flowWarmingKey = (flowWarmingMaxScore >= 3 && flowWarmingHasHardFactor) ? `${flowWarmingDirection}:${flowWarmingTier}` : 'none';
  const flowWarmingFired = flowWarmingCanFire(state, flowWarmingKey, flowWarmingDirection);
  if (flowWarmingFired) markFlowWarmingFired(state, flowWarmingKey, flowWarmingDirection);

  // ---- TRAP (IDEA 01, виж дефинициите непосредствено след
  // fetchTakerLongShortWorker по-горе) - реюзва вече изчислените c1hClosed
  // (sweep detection на затворена свещ, огледално на SHIFT/CONFIRMED),
  // oiDeltaPct/volAccel/takerFlow - нула нови мрежови заявки.
  const sweep = calcLiquiditySweep(c1hClosed);
  const trapScore = calcTrapScore({
    symbol: symbolNoUsdt, sweepBullish: sweep.bullish, sweepBearish: sweep.bearish,
    takerBuyPressure: takerFlow.buyPressureNow, takerDelta5m: takerFlow.delta5m,
    oiDeltaPct, volAccel,
  });
  const trapDirection = trapScore.longScore >= trapScore.shortScore ? 'long' : 'short';
  const trapMaxScore = Math.max(trapScore.longScore, trapScore.shortScore);
  const trapHasHardFactor = trapDirection === 'long' ? trapScore.hasHardFactorLong : trapScore.hasHardFactorShort;
  const trapTier = getTrapTier(trapMaxScore, trapHasHardFactor);
  // "Жива" снимка на ТЕКУЩИЯ TRAP статус - за разлика от state.trap по-долу
  // (hysteresis-гейтнат "кога за последно гръмна известието"), това поле се
  // презаписва на ВСЕКИ tick, независимо дали е имало ново известие - чисто
  // диагностично, четено само от Discovery TOP списъка (виж
  // buildDiscoveryTopListMessage) за 🪤 маркировка. Никой threshold/gate не
  // го чете обратно.
  state.trapSnapshot = { tier: trapTier, direction: trapDirection, at: Date.now() };
  // sweep candleTime (последната затворена 1ч свещ) - собствен key компонент,
  // за да не се повтори известието на СЪЩАТА затворена свещ (огледално на
  // candleTime конвенцията за структурните тагове, но с key вместо label).
  const trapCandleTime = c1hClosed.length ? c1hClosed[c1hClosed.length - 1].openTime : null;
  const trapKey = (trapMaxScore >= 3 && trapHasHardFactor) ? `${trapDirection}:${trapTier}:${trapCandleTime}` : 'none';
  const trapFired = trapCanFire(state, trapKey, trapDirection);
  if (trapFired) markTrapFired(state, trapKey, trapDirection);

  // ---- RELOAD (IDEA 06, виж дефинициите непосредствено след getTrapTier
  // по-горе) - реюзва вече изчислените impulse/price/volAccel/takerFlow, нула
  // нови мрежови заявки. IMPULSE MEMORY (state.reloadWindow) е независима от
  // sparkKey/flowWarmingKey/trapKey - собствено, изцяло отделно известие.
  if (impulse.long || impulse.short) {
    const dir = impulse.long ? 1 : -1;
    const existing = state.reloadWindow;
    // Ре-армираме САМО ако няма активен прозорец, той е изтекъл, или новият
    // impulse е в ПРОТИВОПОЛОЖНА посока (flip) - ако вече следим impulse в
    // СЪЩАТА посока, не нулираме прогреса му (pullback фазата) на всеки тик.
    if (!existing || Date.now() >= existing.until || existing.dir !== dir) {
      state.reloadWindow = { dir, extremePrice: price, until: Date.now() + RELOAD_MAX_HOURS * 3600000, phase: 'tracking' };
    }
  }
  const reloadWindow = state.reloadWindow;
  const reloadActive = !!reloadWindow && Date.now() < reloadWindow.until;
  let reloadFired = false, reloadDirection = null;
  if (reloadActive && price != null) {
    // Докато сме във фаза 'tracking', extremePrice продължава да следва
    // движението (нов екстремум) - "замръзва" чак когато реален pullback
    // е засечен (виж calcReloadPhaseTransition).
    if (reloadWindow.phase === 'tracking') {
      if (reloadWindow.dir === 1 && price > reloadWindow.extremePrice) reloadWindow.extremePrice = price;
      if (reloadWindow.dir === -1 && price < reloadWindow.extremePrice) reloadWindow.extremePrice = price;
    }
    const pullbackPct = calcReloadPullbackPct(reloadWindow.dir, reloadWindow.extremePrice, price);
    if (calcReloadInvalidated(pullbackPct)) {
      // Pullback-ът стана твърде дълбок - вече не е "контролиран" (IDEA 06
      // изрично НЕ Е DCA модул) - забравяме impulse-а изцяло.
      state.reloadWindow = null;
    } else {
      reloadWindow.phase = calcReloadPhaseTransition({ phase: reloadWindow.phase, pullbackPct });
      const triggered = calcSecondImpulseTrigger({
        phase: reloadWindow.phase, dir: reloadWindow.dir, extremePrice: reloadWindow.extremePrice,
        price, volAccel, takerDelta5m: takerFlow.delta5m,
      });
      if (triggered) {
        reloadFired = true;
        reloadDirection = reloadWindow.dir === 1 ? 'long' : 'short';
        state.reloadWindow = null; // веднъж отключен, забравяме - следващ RELOAD изисква нов IMPULSE
        // RELOAD OUTCOME TRACKING (2026-12-04, т.2б от директивата - "провери
        // участието на IMPULSE в RELOAD, дали при определени условия не
        // показва изчерпване вместо продължение") - RELOAD се тригерва ОТ
        // СЪЩИЯ impulse сигнал, който TAG_OUTCOME_TRACKED_TYPES вече показа
        // като REVERSE индикатор (18.3% win @ m240, n=69) - RELOAD никога не
        // е бил регистриран в tag-outcome механизма (RELOAD не минава през
        // fired/newFired масива по-горе, собствен state machine). Без тая
        // регистрация нямаме НИКАКВИ реални данни дали филтрите на RELOAD
        // (controlled pullback + vol/CVD потвърждение) компенсират тая
        // слабост на суровия impulse сигнал, или просто я пренасят напред.
        // Reuse-ва ТОЧНО същия механизъм (buildTagOutcomeRecord/
        // appendTagOutcomeTypeIndex/pendingTagOutcomes) като всеки друг
        // tracked тип - НЕ нов модул, нулев допълнителен мрежов разход
        // (price/now вече изчислени по-горе). Чисто observability - НЕ
        // пипа самото RELOAD известие/поведение по-горе.
        if (env.ALERT_STATE && price != null) {
          if (!state.pendingTagOutcomes) state.pendingTagOutcomes = [];
          const reloadRecord = buildTagOutcomeRecord({ symbol, type: 'reload', direction: reloadDirection, at: now, price, concurrentTypes: [] });
          const reloadTagOutcomeKey = `tagoutcome:${symbol}:${reloadRecord.at}:reload`;
          await env.ALERT_STATE.put(reloadTagOutcomeKey, JSON.stringify(reloadRecord));
          await appendTagOutcomeTypeIndex(env, 'reload', reloadTagOutcomeKey);
          state.pendingTagOutcomes.push({ key: reloadTagOutcomeKey, horizons: buildPendingOutcomeHorizons(reloadRecord.at), entryPrice: price, direction: reloadDirection, entryAt: reloadRecord.at });
        }
      }
    }
  }

  // ===================== VOLUME PROFILE ENGINE (обща основа за идеи 02/03/04) ==
  // Строи се от вече изтеглените 200 дневни свещи (c1dClosed) - БЕЗ никакви
  // допълнителни мрежови заявки/subrequests. Прозорец от последните 30
  // затворени дни ("месечен" профил) - разумен баланс между актуалност и
  // достатъчно данни за стабилен POC/Value Area. Резултатите засега само се
  // връщат - следващите идеи (02/03/04) ще ги ползват за target/destination
  // score и т.н., затова НЕ участват все още в checkMarketSignals по-долу.
  const volumeProfile = buildVolumeProfile(c1dClosed.slice(-MR_VOLUME_PROFILE_LOOKBACK_DAYS));
  const vpPoc = calcPOC(volumeProfile);
  const vpValueArea = calcValueArea(volumeProfile);
  const vpNodes = getHVNLVN(volumeProfile);

  // IDEA 02 - "TARGET / DESTINATION SCORE" (виж calcTargetScore по-горе) -
  // изцяло отделно известие, огледално на FLOW WARMING/TRAP. Строи се directly
  // върху горния Volume Profile - POC е целта, HVN nodes-ите по-долу са само
  // информативни допълнителни магнити (не влизат в score-а).
  const targetScore = calcTargetScore({ price, poc: vpPoc, profileTotalVolume: volumeProfile?.totalVolume });
  const targetTier = getTargetTier(targetScore.score, targetScore.distancePct);
  const targetKey = targetTier !== 'none' ? `${targetScore.direction}:${targetTier}` : 'none';
  const targetFired = targetCanFire(state, targetKey, targetScore.direction);
  if (targetFired) markTargetFired(state, targetKey, targetScore.direction);
  const targetMagnets = findNearestMagnets(price, targetScore.direction, targetScore.targetPrice, vpNodes.hvn);

  // IDEA 03 - "AUCTION QUALITY" (виж calcAuctionQualityScore по-горе) -
  // изцяло отделно известие, огледално на TRAP (ИМА hard factor изискване,
  // за разлика от TARGET по-горе - потвърдено с потребителя).
  const auctionScore = calcAuctionQualityScore({
    poc: vpPoc, vah: vpValueArea ? vpValueArea.vah : null, val: vpValueArea ? vpValueArea.val : null,
    oiDeltaPct, takerDelta: takerFlow.delta5m, volAccel,
  });
  const auctionDirection = auctionScore.longScore >= auctionScore.shortScore ? 'long' : 'short';
  const auctionMaxScore = Math.max(auctionScore.longScore, auctionScore.shortScore);
  const auctionHasHardFactor = auctionDirection === 'long' ? auctionScore.hasHardFactorLong : auctionScore.hasHardFactorShort;
  const auctionTier = getAuctionQualityTier(auctionMaxScore, auctionHasHardFactor);
  const auctionKey = auctionTier !== 'none' ? `${auctionDirection}:${auctionTier}` : 'none';
  const auctionFired = auctionCanFire(state, auctionKey, auctionDirection);
  if (auctionFired) markAuctionFired(state, auctionKey, auctionDirection);

  // AUTO VAH/VAL STRUCTURE DETECTOR (виж calcVahValStructureEvent по-горе) -
  // изцяло независим от TARGET/AUCTION - реизползва вече изтеглената c15Closed
  // (структурен таймфрейм, лесно сменяем) и вече изчисления vpValueArea -
  // БЕЗ никакви допълнителни мрежови заявки.
  if (!state.vahStruct) state.vahStruct = {};
  if (!state.valStruct) state.valStruct = {};
  const structCandle = c15Closed.length ? c15Closed[c15Closed.length - 1] : null;
  const vahEvent = calcVahValStructureEvent(state.vahStruct, structCandle, vpValueArea ? vpValueArea.vah : null);
  const valEvent = calcVahValStructureEvent(state.valStruct, structCandle, vpValueArea ? vpValueArea.val : null);

  // IDEA 04 - "VALUE MIGRATION" (виж calcValueMigrationScore по-горе) -
  // изцяло отделно известие, огледално на TRAP/AUCTION. Строи се от c1h (ЖИВИ
  // свещи, включително недовършената текуща - "днес" нарочно е незавършеният
  // ден, виж спецификацията) - БЕЗ никакви допълнителни мрежови заявки.
  const { today: migrationToday, yesterday: migrationYesterday } = getTodayYesterdayCandles(c1h);
  const migrationScore = calcValueMigrationScore({
    todayCandles: migrationToday, yesterdayCandles: migrationYesterday,
    oiDeltaPct, takerDelta: takerFlow.delta5m, volAccel,
  });
  const migrationDirection = migrationScore.longScore >= migrationScore.shortScore ? 'long' : 'short';
  const migrationMaxScore = Math.max(migrationScore.longScore, migrationScore.shortScore);
  const migrationHasHardFactor = migrationDirection === 'long' ? migrationScore.hasHardFactorLong : migrationScore.hasHardFactorShort;
  const migrationTier = getValueMigrationTier(migrationMaxScore, migrationHasHardFactor);
  const migrationKey = migrationTier !== 'none' ? `${migrationDirection}:${migrationTier}` : 'none';
  const migrationFired = migrationCanFire(state, migrationKey, migrationDirection);
  if (migrationFired) markMigrationFired(state, migrationKey, migrationDirection);

  // BINANCE LIQUIDATION LIVE - еднократен reset на вече натрупания
  // liqGravity профил при ПЪРВОТО активиране на LIQ_LIVE_ENABLED за този
  // символ - предпазва от смесване на стари "мъртви" CoinGlass клъстери
  // (цени от седмици/месеци, вече ирелевантни - виж доклада) с нови реални
  // Binance натрупвания. state.liqGravityLiveReset се пази persisted в KV -
  // гарантира, че reset-ът става ТОЧНО веднъж, дори флагът да се изключва и
  // включва повторно впоследствие. НЕ пипа нищо друго в state.
  if (liqLiveEnabled && !state.liqGravityLiveReset) {
    state.liqGravity = { buckets: {}, lastSeenTime: 0 };
    state.liqGravityLiveReset = true;
  }
  // IDEA 08 - "LIQUIDATION GRAVITY" (виж calcLiquidationGravityScore по-горе) -
  // изцяло отделно известие, огледално на TRAP/AUCTION/MIGRATION. Реизползва
  // liquidationOrders (вече изтеглени по-горе за LIQUIDATION CASCADE) - БЕЗ
  // никакви допълнителни мрежови заявки. Натрупва delta-та в state, после
  // проверява дали цената наближава вече идентифициран силен клъстер.
  accumulateLiquidationGravity(state, liquidationOrders);
  const liqCluster = findNearestLiquidationCluster(state, price);
  const liqGravityScore = calcLiquidationGravityScore({ price, cluster: liqCluster, oiDeltaPct, takerDelta: takerFlow.delta5m, volAccel });
  const liqGravityDirection = liqGravityScore.longScore >= liqGravityScore.shortScore ? 'long' : 'short';
  const liqGravityMaxScore = Math.max(liqGravityScore.longScore, liqGravityScore.shortScore);
  const liqGravityHasHardFactor = liqGravityDirection === 'long' ? liqGravityScore.hasHardFactorLong : liqGravityScore.hasHardFactorShort;
  const liqGravityTier = getLiquidationGravityTier(liqGravityMaxScore, liqGravityHasHardFactor);
  const liqGravityKey = liqGravityTier !== 'none' ? `${liqGravityDirection}:${liqGravityTier}` : 'none';
  const liqGravityFired = liqGravityCanFire(state, liqGravityKey, liqGravityDirection);
  if (liqGravityFired) markLiqGravityFired(state, liqGravityKey, liqGravityDirection);
  // PUBLIC GRAVITY SNAPSHOT (виж /liq-gravity-public по-долу, buildLiqGravityPublicSnapshot) -
  // лека, read-only снимка на най-близкия идентифициран клъстер за dashboard-а
  // (gabas82.github.io) - НЕЗАВИСИМА от tier/hasHardFactor гейта (watch/
  // confirmed изисква OI/CVD потвърждение за WhatsApp известие; тук показваме
  // суровия клъстер+посока щом изобщо има кошче над LIQ_GRAVITY_CLUSTER_MIN_USD,
  // независимо дали покрива hasHardFactor прага). `|| undefined` - когато
  // няма клъстер (clusterPrice null), JSON.stringify пропуска полето изцяло,
  // затова baseline/никога-не-намерен случая остава byte-identical в sigstate.
  state.liqGravityPublic = buildLiqGravityPublicSnapshot({
    tier: liqGravityTier, distancePct: liqGravityScore.distancePct,
    clusterPrice: liqGravityScore.clusterPrice, clusterUsd: liqGravityScore.clusterUsd, price,
  });
  // COINGLASS LIQUIDATION DIAGNOSTICS (shadow) - само записва в `liqdiag:`
  // KV; не чете/пише `state`, не влияе на никоя стойност в този return.
  if (liqDiagFetchPromise) {
    await runLiqShadowDiagnostics(env, symbol, liqDiagFetchPromise, {
      price, oiDeltaPct, takerDelta: takerFlow.delta5m, volAccel,
      legacyBuyUsd: liquidationCascade.buySumUsd, legacySellUsd: liquidationCascade.sellSumUsd,
    });
  }
  // LIQUIDATION CLUSTER OUTCOME TRACKER (виж discussion-а "клъстер срещу
  // контролна група") - само READ-peek на state.liqGravity.buckets (вече
  // актуализиран от accumulateLiquidationGravity по-горе), пише в собствен
  // `clustertrack:`/`clusterevent:` KV namespace. Не чете/пише `state`, не
  // влияе на никоя стойност в този return - огледално на shadow диагностиката
  // точно над този ред.
  await trackSymbolClusterOutcome(env, symbol, state.liqGravity?.buckets, price);

  // ENTRY ENGINE - ЕТАП 1: "SETUP" (виж calcSetupState по-горе) - реюзва вече
  // изчислените TARGET/VAH/VAL/TRAP/AUCTION/MIGRATION резултати по-горе, БЕЗ
  // никакви допълнителни мрежови заявки.
  const setupState = calcSetupState({
    targetDirection: targetScore.direction, targetTier,
    vahLastEventType: state.vahStruct.lastEventType, valLastEventType: state.valStruct.lastEventType,
    trapDirection, trapTier, auctionDirection, auctionTier, migrationDirection, migrationTier,
  });
  const setupFired = setupCanFire(state, setupState.direction);
  if (setupFired) markSetupFired(state, setupState.direction, setupState.score, price);
  // MOMENTUM AGREEMENT (виж classifyMomentumAgreement по-горе) - чисто
  // observability, сравнява setupState.direction (MEAN REVERSION SETUP) с
  // confidence.direction (Momentum/SIGNAL_WEIGHTS) - и двата вече смятани.
  const momentumAgreement = classifyMomentumAgreement(setupState.direction, confidence.direction);
  // MR LIFECYCLE TELEMETRY (2026-11-26, VETO RETROSPECTIVE Stage 1 директива) -
  // SETUP CREATED, огледално на TC LIFECYCLE TELEMETRY (buildTcSetupCreatedRecord
  // по-горе) - затваря установения blind spot: MR нямаше SETUP/ARMED-ниво
  // записи за епизоди, които никога не достигат decision. Собствен KV
  // namespace (mrlifecycle:), diagnostic-only - никога не се чете обратно от
  // SETUP/ARMED/ENTRY логиката никъде.
  if (setupFired && env.ALERT_STATE) {
    const mrSetupRecord = buildMrSetupCreatedRecord({
      symbol, direction: setupState.direction, price,
      setupScore: setupState.score, at: state.setup ? state.setup.at : null,
    });
    await env.ALERT_STATE.put(`mrlifecycle:${symbol}:${mrSetupRecord.at}:setup_created`, JSON.stringify(mrSetupRecord));
  }
  if (!setupState.direction) state.setup = null; // деактивирано - следваща активация ще пали НАНОВО

  // STAGE DIRECTION COUNTS (diagnostic-only, виж incrementStageDirectionCount
  // по-горе) - best-effort read-modify-write на ЕДИН споделен KV brojач,
  // изолиран в try/catch - failure тук НИКОГА не бива да чупи SETUP/ARMED/
  // ENTRY логиката по-долу.
  if (setupFired && env.ALERT_STATE) {
    try {
      const raw = await env.ALERT_STATE.get('entryenginestagecounts');
      const counts = incrementStageDirectionCount(raw ? JSON.parse(raw) : null, 'setup', setupState.direction);
      await env.ALERT_STATE.put('entryenginestagecounts', JSON.stringify(counts));
    } catch (e) { /* observability only - никога не бива да чупи CORE */ }
  }

  // ENTRY ENGINE - ЕТАП 2: "ARMED" (виж calcArmedTrigger по-горе) - чисто
  // structure/price-action, БЕЗ momentum/CVD/OI (за Етап 3). Реюзва вече
  // изтеглената c5Closed - БЕЗ нови мрежови заявки. ARMED е sticky - веднъж
  // достигнат, остава активен докато SETUP не се деактивира/смени посока
  // (проверката по-долу), или изтече ARMED_EXPIRY_HOURS.
  if (!state.swingStruct) state.swingStruct = {};
  updateSwingStructure(state.swingStruct, c5Closed);
  // MR LIFECYCLE TELEMETRY: ARMED RESET (setup_lost/direction_changed) - пазим
  // СТАРИЯ state.armed ПРЕДИ да го нулираме (огледално на prevTrendArmed в TC
  // блока по-долу) - byte-идентично поведение на предишната единична проверка.
  const prevArmed = state.armed;
  // byte-идентично на оригиналното условие по-долу (`!setupState.direction ||
  // (state.armed && state.armed.direction !== setupState.direction)`) - viz
  // regression guard-а в worker-liquidation-live.test.js: state.armed трябва
  // да стане ИЗРИЧНО null тук, дори когато prevArmed вече е null/undefined
  // (иначе JSON.stringify ИЗПУСКА полето изцяло, вместо да сериализира null).
  const armedShouldReset = !setupState.direction || (prevArmed && prevArmed.direction !== setupState.direction);
  let armedResetReason = null;
  if (prevArmed) {
    if (!setupState.direction) armedResetReason = 'setup_lost';
    else if (prevArmed.direction !== setupState.direction) armedResetReason = 'direction_changed';
  }
  if (armedShouldReset) {
    state.armed = null; // SETUP деактивиран или смени посока -> RESET към IDLE
    if (armedResetReason && env.ALERT_STATE) {
      const resetRecord = buildMrArmedResetRecord({
        symbol, direction: prevArmed.direction, armedAt: prevArmed.at,
        priceAtArm: prevArmed.priceAtArm, reason: armedResetReason, price,
        atrAtArm: prevArmed.atrAtArm,
      });
      await env.ALERT_STATE.put(`mrlifecycle:${symbol}:${resetRecord.at}:armed_reset`, JSON.stringify(resetRecord));
    }
  }
  if (state.armed && (Date.now() - state.armed.at) >= ARMED_EXPIRY_HOURS * 3600000) {
    // MR LIFECYCLE TELEMETRY: ARMED RESET (expired_6h)
    if (env.ALERT_STATE) {
      const expiredRecord = buildMrArmedResetRecord({
        symbol, direction: state.armed.direction, armedAt: state.armed.at,
        priceAtArm: state.armed.priceAtArm, reason: 'expired_6h', price,
        atrAtArm: state.armed.atrAtArm,
      });
      await env.ALERT_STATE.put(`mrlifecycle:${symbol}:${expiredRecord.at}:armed_reset`, JSON.stringify(expiredRecord));
    }
    state.armed = null; // expiry - твърде стар ARMED без дошъл ENTRY TRIGGER
  }
  let armedFired = false;
  if (setupState.direction && !state.armed) {
    const lastClosed5m = c5Closed.length ? c5Closed[c5Closed.length - 1] : null;
    const armedDirection = calcArmedTrigger(setupState.direction, state.swingStruct, lastClosed5m);
    if (armedDirection) {
      // priceAtArm е ЧИСТО информационен (за контекст в известията) - НЕ
      // участва в chase protection (виж calcEntryTrigger/isTooExtended по-горе
      // и дискусията защо currentSwingReference е правилната референция).
      // MR RE-ARM DIAGNOSTIC TELEMETRY (виж calcArmedTriggerSource по-горе и
      // discussion-а "дали многократните ENTRY известия са полезни или шум")
      // - calcArmedTrigger вече е решил (ред по-горе, непроменен) дали да
      // армираме; тук САМО наблюдаваме КОЙ клон е избран и дали структурата
      // е същата като предходния ARM в тоя episode. Нищо от това не участва
      // в самото ARM решение (виж условие 7 - no influence on fire gate).
      const triggerSource = calcArmedTriggerSource(setupState.direction, state.swingStruct, lastClosed5m);
      const structuralReferenceAtArm = armedDirection === 'short'
        ? (state.swingStruct.lastSwingLow ? state.swingStruct.lastSwingLow.price : null)
        : (state.swingStruct.lastSwingHigh ? state.swingStruct.lastSwingHigh.price : null);
      // state.setup е гарантирано non-null тук (setupState.direction е truthy
      // - виж проверката по-горе, което значи markSetupFired вече е минал или
      // state.setup вече съществува от предходен tick); defensive fallback
      // само за стари persisted state обекти отпреди тая промяна, в случай че
      // reArmCount/lastArmStructRef липсват - виж markSetupFired по-горе.
      const prevArmStructRef = (state.setup && state.setup.lastArmStructRef != null) ? state.setup.lastArmStructRef : null;
      const structRefUnchanged = (prevArmStructRef != null && structuralReferenceAtArm != null)
        ? (structuralReferenceAtArm === prevArmStructRef)
        : null;
      if (state.setup) {
        state.setup.lastArmStructRef = structuralReferenceAtArm;
        state.setup.reArmCount = (state.setup.reArmCount ?? 0) + 1;
      }
      // MR LIFECYCLE TELEMETRY - atrAtArm четено ТУК (вече наличните c5Closed,
      // БЕЗ нова мрежова заявка), огледално на TC-то (виж atr5mAtArm по-долу) -
      // пазено на state.armed за реюз при ARMED RESET записите по-долу.
      const atr5mAtArmMr = calcATR(c5Closed, 14);
      state.armed = {
        direction: armedDirection, at: Date.now(), priceAtArm: price,
        triggerSource, structuralReferenceAtArm, structRefUnchanged,
        reArmCount: state.setup ? state.setup.reArmCount : null,
        atrAtArm: (atr5mAtArmMr > 0) ? atr5mAtArmMr : null,
      };
      armedFired = true;
      if (env.ALERT_STATE) {
        const mrArmedRecord = buildMrArmedCreatedRecord({
          symbol, direction: armedDirection, priceAtArm: price,
          structuralReference: structuralReferenceAtArm, atrAtArm: atr5mAtArmMr,
          setupAt: state.setup ? state.setup.at : null, at: state.armed.at,
        });
        await env.ALERT_STATE.put(`mrlifecycle:${symbol}:${mrArmedRecord.at}:armed_created`, JSON.stringify(mrArmedRecord));
      }
      // STAGE DIRECTION COUNTS (diagnostic-only) - виж коментара при SETUP по-горе.
      if (env.ALERT_STATE) {
        try {
          const raw = await env.ALERT_STATE.get('entryenginestagecounts');
          const counts = incrementStageDirectionCount(raw ? JSON.parse(raw) : null, 'armed', armedDirection);
          await env.ALERT_STATE.put('entryenginestagecounts', JSON.stringify(counts));
        } catch (e) { /* observability only - никога не бива да чупи CORE */ }
      }
    }
  }
  const armedDirection = state.armed ? state.armed.direction : null;
  const armedLowerHigh = calcLowerHigh(state.swingStruct);
  const armedHigherLow = calcHigherLow(state.swingStruct);
  const armedStructureLossDown = calcStructureLossDown(state.swingStruct, c5Closed.length ? c5Closed[c5Closed.length - 1] : null);
  const armedStructureReclaimUp = calcStructureReclaimUp(state.swingStruct, c5Closed.length ? c5Closed[c5Closed.length - 1] : null);

  // ENTRY ENGINE - ЕТАП 3: "ENTRY TRIGGER" (виж calcEntryTrigger по-горе) -
  // изчислява се САМО докато ARMED е активен. Реюзва вече изтеглените c5Closed/
  // c15Closed + вече изчислените FLOW WARMING/TRAP/trend4h/emaFilter - БЕЗ нови
  // мрежови заявки. ENTRY/MISSED консумират ARMED (сядат в state.armed=null) -
  // едностранно събитие на епизод, огледално на самия state machine дизайн.
  let entryResult = { status: 'none' };
  // PR #104 - BOTH QUALITY: пази record.at на MR telemetry записа от ТОЗИ tick
  // (ако е създаден), за да може TC блокът по-долу да го patch-не с bothQuality,
  // ако TC СЪЩО влезе в ENTRY в СЪЩИЯ tick (виж classifyBothQuality по-горе).
  let mrTelemetryRecordAt = null;
  if (state.armed) {
    const entryDirection = state.armed.direction;
    const atr5m = calcATR(c5Closed, 14);
    const atr15m = calcATR(c15Closed, 14);
    const structRef = entryDirection === 'short'
      ? (state.swingStruct.lastSwingLow ? state.swingStruct.lastSwingLow.price : null)
      : (state.swingStruct.lastSwingHigh ? state.swingStruct.lastSwingHigh.price : null);
    const flowVeto = calcFlowVeto({ direction: entryDirection, flowWarmingDirection, flowWarmingTier, trapDirection, trapTier });
    const flowBoost = calcFlowBoost({ direction: entryDirection, flowWarmingDirection, flowWarmingTier, trapDirection, trapTier });
    const htfAligned = entryDirection === 'long' ? (trend4h.bull || emaFilter.bull) : (trend4h.bear || emaFilter.bear);
    // BINANCE LIQUIDATION LIVE - ЕТАП 3 (виж calcLiqVeto по-горе) - изрично
    // false при изключен LIQ_LIVE_ENABLED, нулева промяна в тоя случай.
    const liqVeto = liqLiveEnabled
      ? calcLiqVeto({ direction: entryDirection, cascade: liquidationCascade, hasData: liquidationHasData, gravityDirection: liqGravityDirection, gravityTier: liqGravityTier })
      : false;
    const lastClosed5mCandle = c5Closed.length ? c5Closed[c5Closed.length - 1] : null;
    entryResult = calcEntryTrigger({
      direction: entryDirection,
      candle5m: lastClosed5mCandle, atr5m,
      candle15m: c15Closed.length ? c15Closed[c15Closed.length - 1] : null, atr15m,
      structRef, flowVeto, flowBoost, htfAligned, liqVeto,
    });
    // TELEMETRY - записва се за entry/missed/veto (виж buildTelemetryRecord
    // по-горе), НЕЗАВИСИМО от гейт логиката по-долу - чисто observability.
    if (entryResult.status === 'entry' || entryResult.status === 'missed' || entryResult.status === 'veto') {
      const decision = entryResult.status === 'entry' ? 'confirmed' : entryResult.status;
      const record = buildTelemetryRecord({
        symbol, direction: entryDirection, decision,
        setupScore: setupState.score, setupBreakdown: setupState.breakdown,
        armedAt: state.armed.at,
        structRef: entryResult.structRef ?? structRef,
        triggerClose: entryResult.triggerClose, atr5m,
        triggerRange: lastClosed5mCandle ? (lastClosed5mCandle.high - lastClosed5mCandle.low) : null,
        confirmation15m: entryResult.confirmation15m,
        flowState: calcFlowState(flowVeto, flowBoost),
        trapTier, trapDirection, flowWarmingTier, flowWarmingDirection,
        entryScore: entryResult.score,
        setupMode: 'mean_reversion', htfAligned: entryResult.htfAligned,
        setupAt: state.setup ? state.setup.at : null,
        momentumAgreement,
        targetScore: targetScore.score, targetTier, targetDirection: targetScore.direction,
        // MR RE-ARM DIAGNOSTIC TELEMETRY (виж wiring-а в ARM формирането
        // по-горе) - четени от state.armed, стампвани тук преди state.armed
        // да бъде консумиран (null-нат) по-долу при entry/missed резолюция.
        reArmCount: state.armed.reArmCount, triggerSource: state.armed.triggerSource,
        structuralReferenceAtArm: state.armed.structuralReferenceAtArm,
        structRefUnchanged: state.armed.structRefUnchanged,
        liqConfirm: liqLiveEnabled ? liqConfirmStatus(liquidationCascade, liquidationHasData, entryDirection) : null,
        vetoSource: entryResult.vetoSource,
        // ПАЗАРЕН РЕЖИМ CONTEXT (виж коментара при buildTelemetryRecord по-горе) -
        // вече изчислени по-рано в тика стойности, нулева нова математика.
        liqGravityTier, liqGravityDirection, liqGravityDistancePct: liqGravityScore.distancePct,
        liqCascadeBuyUsd: liquidationCascade.buySumUsd, liqCascadeSellUsd: liquidationCascade.sellSumUsd,
        htfTrend4h: trend4h.bull ? 'bull' : (trend4h.bear ? 'bear' : 'neutral'),
        priceSource,
      });
      // OBSERVABILITY-ONLY (наблюдателен период, Binance Liquidation Etap 3) -
      // console.log при liqVeto, видимо на живо в Cloudflare Observability →
      // Logs, НЕЗАВИСИМО от KV telemetry записа по-горе (не го заменя, не
      // променя decision/score логиката).
      // gravityDistancePct/cascadeBuyUsd/cascadeSellUsd - доклад предложение #3
      // (2026-11-19) - виж огледалния коментар в TREND CONTINUATION блока по-долу.
      if (decision === 'veto' && record.vetoSource !== 'flow') {
        console.log(`LIQ_VETO mean_reversion ${symbol} ${entryDirection} vetoSource=${record.vetoSource} liqConfirm=${record.liqConfirm} gravityTier=${liqGravityTier ?? 'none'} gravityDir=${liqGravityDirection ?? null} gravityDistancePct=${liqGravityScore.distancePct ?? null} cascadeBuyUsd=${Math.round(liquidationCascade.buySumUsd ?? 0)} cascadeSellUsd=${Math.round(liquidationCascade.sellSumUsd ?? 0)} price=${price}`);
      }
      // OBSERVABILITY-ONLY, огледално на LIQ_VETO по-горе - ТОЧНО за реално
      // потвърдени записи (liqConfirm === 'confirm' - каскадата в СЪЩАТА
      // посока), не просто "не е no_data" - доклад предложение #4 (2026-11-22):
      // старото условие пускаше тук и 'neutral' (LIQ данни има, но без посока),
      // разводнявайки анализа (~94% от старите CONFIRM записи без реален LIQ
      // сигнал). 'neutral'/'against' минават през LIQ_PASS по-долу вместо.
      if (decision === 'confirmed' && record.liqConfirm === 'confirm') {
        console.log(`LIQ_CONFIRM mean_reversion ${symbol} ${entryDirection} liqConfirm=${record.liqConfirm} gravityTier=${liqGravityTier ?? 'none'} gravityDir=${liqGravityDirection ?? null} gravityDistancePct=${liqGravityScore.distancePct ?? null} cascadeBuyUsd=${Math.round(liquidationCascade.buySumUsd ?? 0)} cascadeSellUsd=${Math.round(liquidationCascade.sellSumUsd ?? 0)} price=${price}`);
      }
      // LIQ_PASS - доклад предложение #4 (2026-11-22) - отделен needle за
      // ENTRY записи БЕЗ реален LIQ сигнал в тяхна полза (liqConfirm 'neutral'
      // или 'against', но не са vetoe-нати), за да не се бъркат с истинските
      // LIQ_CONFIRM случаи в бъдещия анализ.
      if (decision === 'confirmed' && record.liqConfirm != null && record.liqConfirm !== 'no_data' && record.liqConfirm !== 'confirm') {
        console.log(`LIQ_PASS mean_reversion ${symbol} ${entryDirection} liqConfirm=${record.liqConfirm} gravityTier=${liqGravityTier ?? 'none'} gravityDir=${liqGravityDirection ?? null} gravityDistancePct=${liqGravityScore.distancePct ?? null} cascadeBuyUsd=${Math.round(liquidationCascade.buySumUsd ?? 0)} cascadeSellUsd=${Math.round(liquidationCascade.sellSumUsd ?? 0)} price=${price}`);
      }
      entryResult.entryQualityScore = record.entryQualityScore;
      entryResult.entryQualityTier = record.entryQualityTier;
      mrTelemetryRecordAt = record.at; // PR #104 - виж коментара при декларацията по-горе
      if (env.ALERT_STATE) {
        // setupMode-суфикс в KV ключа - предпазва от презаписване, ако
        // MEAN REVERSION и TREND CONTINUATION произведат telemetry запис за
        // СЪЩИЯ symbol в СЪЩАТА милисекунда (record.at) - виж паралелния
        // TREND CONTINUATION блок по-долу.
        const telemetryKey = `telemetry:${symbol}:${record.at}:${record.setupMode}`;
        await env.ALERT_STATE.put(telemetryKey, JSON.stringify(record));
        await appendRecentTelemetryIndex(env, record);
        // VETO RETROSPECTIVE STAGE 2 (2026-11-26) - VETO решенията СЪЩО влизат
        // в pendingOutcomes от тук нататък (досега само confirmed/missed).
        // `direction` остава БЛОКИРАНАТА посока (entryDirection) - mfe{X}m/
        // mfe{X}mAtr проследява движение В ТАЗИ посока (щеше ли блокираната
        // сделка да е печеливша), а mae{X}m/mae{X}mAtr - движение В
        // ПРОТИВОПОЛОЖНАТА посока (огледално, виж calcOutcomePct/
        // updateExcursion по-горе: adverse за една посока = favorable за
        // обратната) - ЕДИН съществуващ механизъм вече покрива "движение в
        // двете посоки", без нов паралелен tracking. entryPrice =
        // record.triggerClose - цената в момента на VETO evaluation-а (не
        // реална сделка).
        if (decision === 'confirmed' || decision === 'missed' || decision === 'veto') {
          if (!state.pendingOutcomes) state.pendingOutcomes = [];
          state.pendingOutcomes.push({
            key: telemetryKey, horizons: buildPendingOutcomeHorizons(record.at),
            entryPrice: record.triggerClose, direction: entryDirection,
            entryAt: record.at, atr5m, // PR #103 PATH DIAGNOSTICS (MFE/MAE) - виж updateExcursion
          });
        }
      }
    }
    if (entryResult.status === 'entry' || entryResult.status === 'missed') {
      entryResult.direction = entryDirection;
      entryResult.priceAtArm = state.armed.priceAtArm; // само за контекст в известието
      // MR LIFECYCLE TELEMETRY: ARMED RESET (entry_confirmed/entry_missed) -
      // виж коментара при buildMrArmedResetRecord по-горе. Смята се ТУК, ПРЕДИ
      // state.armed да бъде нулиран 2 реда по-долу.
      if (env.ALERT_STATE) {
        const mrTimeFromArmMin = (Date.now() - state.armed.at) / 60000;
        const mrPctMoveFromArm = calcOutcomePct(entryDirection, state.armed.priceAtArm, entryResult.triggerClose);
        const mrAtrMoveFromArm = pctExcursionToAtrRatio(mrPctMoveFromArm, state.armed.priceAtArm, state.armed.atrAtArm);
        const mrTerminalReason = entryResult.status === 'entry' ? 'entry_confirmed' : 'entry_missed';
        const mrTerminalResetRecord = {
          kind: 'armed_reset', symbol, direction: entryDirection, at: Date.now(),
          armedAt: state.armed.at, reason: mrTerminalReason,
          price: entryResult.triggerClose, armedDurationMin: mrTimeFromArmMin,
          pctMoveFromArm: mrPctMoveFromArm, atrMoveFromArm: mrAtrMoveFromArm,
        };
        await env.ALERT_STATE.put(`mrlifecycle:${symbol}:${mrTerminalResetRecord.at}:armed_reset`, JSON.stringify(mrTerminalResetRecord));
      }
      state.armed = null; // епизодът приключва (ENTRY или MISSED) - ново SETUP->ARMED е нужно за следващ опит
    }
  }

  // ═══ TREND CONTINUATION SETUP/ARMED/ENTRY (виж calcTrendContinuationSetupState
  // по-горе) - огледален wiring на MEAN REVERSION блока по-горе, върху ОТДЕЛНИ
  // state слотове (state.trendSetup/state.trendArmed), с реюзвани СЪЩИТЕ
  // calcArmedTrigger/calcEntryTrigger pure функции (без дублирана логика).
  // Никога не пипа state.setup/state.armed/entryResult (MEAN REVERSION) -
  // двата режима могат да са едновременно активни, дори в противоположни
  // посоки (документиран SUI случай: TARGET SHORT + TREND CONTINUATION LONG
  // едновременно, часове наред).
  const trendSetupState = calcTrendContinuationSetupState({
    direction: confidence.direction, confident: confidence.confident,
    trapDirection, trapTier, auctionDirection, auctionTier, migrationDirection, migrationTier,
  });
  const trendSetupFired = trendSetupCanFire(state, trendSetupState.direction);
  if (trendSetupFired) markTrendSetupFired(state, trendSetupState.direction, trendSetupState.score, price);
  // PR #105 - TC LIFECYCLE TELEMETRY: SETUP CREATED - на СЪЩИЯ edge-trigger
  // момент като WhatsApp SETUP известието (trendSetupFired), diagnostic-only.
  if (trendSetupFired && env.ALERT_STATE) {
    const tcSetupRecord = buildTcSetupCreatedRecord({
      symbol, direction: trendSetupState.direction, price,
      setupScore: trendSetupState.score, confidenceMajority: confidence.majority,
      // PR #141 review fix (TIMESTAMP IDENTITY) - канoничният timestamp,
      // вече записан в state.trendSetup.at от markTrendSetupFired() 1 ред
      // по-горе, НЕ нов независим Date.now() извикване.
      at: state.trendSetup ? state.trendSetup.at : null,
    });
    await env.ALERT_STATE.put(`tclifecycle:${symbol}:${tcSetupRecord.at}:setup_created`, JSON.stringify(tcSetupRecord));
  }
  if (!trendSetupState.direction) state.trendSetup = null;

  // PR #105 - TC LIFECYCLE TELEMETRY: ARMED RESET (confidence_lost/
  // direction_changed) - пазим СТАРИЯ state.trendArmed ПРЕДИ да го нулираме,
  // за да запишем armedDurationMin/pctMoveFromArm/atrMoveFromArm за епизода,
  // който приключва тук. trendArmedResetReason се смята ПЪРВО, после се
  // прилага reset-а - byte-идентично поведение на предишното единично if
  // (state.trendArmed завършва null в двата случая), само добавя diagnostic
  // reason преди мутацията.
  const prevTrendArmed = state.trendArmed;
  let trendArmedResetReason = null;
  if (prevTrendArmed) {
    if (!trendSetupState.direction) trendArmedResetReason = 'confidence_lost';
    else if (prevTrendArmed.direction !== trendSetupState.direction) trendArmedResetReason = 'direction_changed';
  }
  if (trendArmedResetReason) {
    state.trendArmed = null;
    if (env.ALERT_STATE) {
      const resetRecord = buildTcArmedResetRecord({
        symbol, direction: prevTrendArmed.direction, armedAt: prevTrendArmed.at,
        priceAtArm: prevTrendArmed.priceAtArm, reason: trendArmedResetReason, price,
        atrAtArm: prevTrendArmed.atrAtArm,
      });
      await env.ALERT_STATE.put(`tclifecycle:${symbol}:${resetRecord.at}:armed_reset`, JSON.stringify(resetRecord));
    }
  }
  if (state.trendArmed && (Date.now() - state.trendArmed.at) >= ARMED_EXPIRY_HOURS * 3600000) {
    // PR #105 - TC LIFECYCLE TELEMETRY: ARMED RESET (expired_6h)
    if (env.ALERT_STATE) {
      const expiredRecord = buildTcArmedResetRecord({
        symbol, direction: state.trendArmed.direction, armedAt: state.trendArmed.at,
        priceAtArm: state.trendArmed.priceAtArm, reason: 'expired_6h', price,
        atrAtArm: state.trendArmed.atrAtArm,
      });
      await env.ALERT_STATE.put(`tclifecycle:${symbol}:${expiredRecord.at}:armed_reset`, JSON.stringify(expiredRecord));
    }
    state.trendArmed = null;
  }
  let trendArmedFired = false;
  if (trendSetupState.direction && !state.trendArmed) {
    const lastClosed5mForTrend = c5Closed.length ? c5Closed[c5Closed.length - 1] : null;
    const trendArmedDirectionCandidate = calcArmedTrigger(trendSetupState.direction, state.swingStruct, lastClosed5mForTrend);
    if (trendArmedDirectionCandidate) {
      // PR #105 - TC LIFECYCLE TELEMETRY: ATRAtArm/structuralReference - четем
      // вече наличните c5Closed/state.swingStruct малко по-рано от обичайното
      // (иначе се смятат чак в ENTRY TRIGGER блока по-долу) - чисто
      // преместване на READ, БЕЗ нова мрежова заявка, БЕЗ промяна на
      // ARMED/ENTRY логиката.
      const atr5mAtArm = calcATR(c5Closed, 14);
      const structuralReferenceAtArm = trendArmedDirectionCandidate === 'short'
        ? (state.swingStruct.lastSwingLow ? state.swingStruct.lastSwingLow.price : null)
        : (state.swingStruct.lastSwingHigh ? state.swingStruct.lastSwingHigh.price : null);
      // TELEMETRY INTEGRITY FIX (виж "ENTRY TELEMETRY INTEGRITY" одита) -
      // state.trendArmed.setupAt липсваше тук, въпреки че СЪЩАТА стойност
      // (state.trendSetup.at) вече се подаваше коректно на
      // buildTcArmedCreatedRecord() 2 реда по-долу за tclifecycle: записа.
      // Резултат: редът, който чете state.trendArmed.setupAt при ENTRY
      // EVALUATION (виж "setupAt: state.trendArmed.setupAt" по-долу в тоя
      // файл), винаги четеше undefined -> episodeId винаги null за ВСИЧКИ
      // trend_continuation telemetry записи (потвърдено с production
      // /telemetry данни: unknownEpisode.count доминиран от TC записи).
      // Чисто diagnostic поле - НЕ се чете от никоя SETUP/ARMED/ENTRY gate
      // логика (state.trendArmed.setupAt не участва в calcArmedTrigger/
      // calcEntryTrigger/trendArmedResetReason по-долу) - нулева промяна в
      // ENTRY ENGINE решенията.
      state.trendArmed = {
        direction: trendArmedDirectionCandidate, at: Date.now(), priceAtArm: price,
        atrAtArm: (atr5mAtArm > 0) ? atr5mAtArm : null, // PR #105 - чисто информационен, виж коментара по-горе
        setupAt: state.trendSetup ? state.trendSetup.at : null,
      };
      trendArmedFired = true;
      if (env.ALERT_STATE) {
        const armedRecord = buildTcArmedCreatedRecord({
          symbol, direction: trendArmedDirectionCandidate, priceAtArm: price,
          structuralReference: structuralReferenceAtArm, atrAtArm: atr5mAtArm,
          setupAt: state.trendSetup ? state.trendSetup.at : null,
          // PR #141 review fix (TIMESTAMP IDENTITY) - канoничният timestamp,
          // вече записан в state.trendArmed.at няколко реда по-горе, НЕ нов
          // независим Date.now() извикване (виж коментара по-горе за
          // пълния root cause).
          at: state.trendArmed.at,
        });
        await env.ALERT_STATE.put(`tclifecycle:${symbol}:${armedRecord.at}:armed_created`, JSON.stringify(armedRecord));
      }
    }
  }
  const trendArmedDirection = state.trendArmed ? state.trendArmed.direction : null;

  let trendEntryResult = { status: 'none' };
  if (state.trendArmed) {
    const entryDirection = state.trendArmed.direction;
    const atr5m = calcATR(c5Closed, 14);
    const atr15m = calcATR(c15Closed, 14);
    const structRef = entryDirection === 'short'
      ? (state.swingStruct.lastSwingLow ? state.swingStruct.lastSwingLow.price : null)
      : (state.swingStruct.lastSwingHigh ? state.swingStruct.lastSwingHigh.price : null);
    const flowVeto = calcFlowVeto({ direction: entryDirection, flowWarmingDirection, flowWarmingTier, trapDirection, trapTier });
    const flowBoost = calcFlowBoost({ direction: entryDirection, flowWarmingDirection, flowWarmingTier, trapDirection, trapTier });
    const htfAligned = entryDirection === 'long' ? (trend4h.bull || emaFilter.bull) : (trend4h.bear || emaFilter.bear);
    // calcLiqVetoDetail (не голият calcLiqVeto) - само тук (TC), за да вземем
    // softened флага за смекчаването (виж коментара при calcLiqVetoDetail).
    const liqVetoDetail = liqLiveEnabled
      ? calcLiqVetoDetail({ direction: entryDirection, cascade: liquidationCascade, hasData: liquidationHasData, gravityDirection: liqGravityDirection, gravityTier: liqGravityTier, setupMode: 'trend_continuation' })
      : { veto: false, softened: false };
    const liqVeto = liqVetoDetail.veto;
    const lastClosed5mCandle = c5Closed.length ? c5Closed[c5Closed.length - 1] : null;
    trendEntryResult = calcEntryTrigger({
      direction: entryDirection,
      candle5m: lastClosed5mCandle, atr5m,
      candle15m: c15Closed.length ? c15Closed[c15Closed.length - 1] : null, atr15m,
      structRef, flowVeto, flowBoost, htfAligned, liqVeto,
    });
    // PR #105 - TC LIFECYCLE TELEMETRY: смята се веднага след calcEntryTrigger,
    // СПОДЕЛЕНО между ENTRY EVALUATION записа по-долу и терминалния ARMED
    // RESET запис (entry_confirmed/entry_missed, виж по-долу) - една смятана
    // стойност, реюзвана, а не дублирана математика. null за status:'none'
    // (няма evaluation този tick).
    let tcTimeFromArmMin = null, tcPctMoveFromArm = null, tcAtrMoveFromArm = null;
    if (trendEntryResult.status !== 'none') {
      tcTimeFromArmMin = (Date.now() - state.trendArmed.at) / 60000;
      tcPctMoveFromArm = calcOutcomePct(entryDirection, state.trendArmed.priceAtArm, trendEntryResult.triggerClose);
      tcAtrMoveFromArm = pctExcursionToAtrRatio(tcPctMoveFromArm, state.trendArmed.priceAtArm, state.trendArmed.atrAtArm);
    }
    // PR #104 - BOTH QUALITY: по тук entryResult (MEAN REVERSION) е ВЕЧЕ
    // напълно финализиран (блокът по-горе завърши) - можем безопасно да
    // проверим дали TC СЪЩО влиза в ENTRY в СЪЩИЯ tick (винаги в
    // MODE_OVERLAP_WINDOW_MS - виж коментара при константата). Само
    // маркиране - НЕ hard veto, entryResult/trendEntryResult статусите по-горе
    // остават непроменени.
    const bothEntryThisTick = entryResult.status === 'entry' && trendEntryResult.status === 'entry';
    const bothQuality = bothEntryThisTick ? classifyBothQuality(setupState.score, trendSetupState.score) : null;
    if (bothEntryThisTick) {
      entryResult.bothQuality = bothQuality;
      trendEntryResult.bothQuality = bothQuality;
    }
    if (trendEntryResult.status === 'entry' || trendEntryResult.status === 'missed' || trendEntryResult.status === 'veto') {
      const decision = trendEntryResult.status === 'entry' ? 'confirmed' : trendEntryResult.status;
      const record = buildTelemetryRecord({
        symbol, direction: entryDirection, decision,
        setupScore: trendSetupState.score, setupBreakdown: trendSetupState.breakdown,
        armedAt: state.trendArmed.at,
        structRef: trendEntryResult.structRef ?? structRef,
        triggerClose: trendEntryResult.triggerClose, atr5m,
        triggerRange: lastClosed5mCandle ? (lastClosed5mCandle.high - lastClosed5mCandle.low) : null,
        confirmation15m: trendEntryResult.confirmation15m,
        flowState: calcFlowState(flowVeto, flowBoost),
        trapTier, trapDirection, flowWarmingTier, flowWarmingDirection,
        entryScore: trendEntryResult.score,
        setupMode: 'trend_continuation', htfAligned: trendEntryResult.htfAligned,
        bothQuality, momentumAgreement,
        timeFromArmMin: tcTimeFromArmMin, pctMoveFromArm: tcPctMoveFromArm, atrMoveFromArm: tcAtrMoveFromArm,
        setupAt: state.trendArmed.setupAt,
        targetScore: targetScore.score, targetTier, targetDirection: targetScore.direction,
        liqConfirm: liqLiveEnabled ? liqConfirmStatus(liquidationCascade, liquidationHasData, entryDirection) : null,
        vetoSource: trendEntryResult.vetoSource,
        liqSoftVetoed: liqVetoDetail.softened,
        // ПАЗАРЕН РЕЖИМ CONTEXT (виж коментара при buildTelemetryRecord по-горе) -
        // вече изчислени по-рано в тика стойности, нулева нова математика.
        liqGravityTier, liqGravityDirection, liqGravityDistancePct: liqGravityScore.distancePct,
        liqCascadeBuyUsd: liquidationCascade.buySumUsd, liqCascadeSellUsd: liquidationCascade.sellSumUsd,
        htfTrend4h: trend4h.bull ? 'bull' : (trend4h.bear ? 'bear' : 'neutral'),
        priceSource,
      });
      // OBSERVABILITY-ONLY (наблюдателен период, Binance Liquidation Etap 3) -
      // виж огледалния коментар в MEAN REVERSION блока по-горе. gravityDistancePct/
      // cascadeBuyUsd/cascadeSellUsd - доклад предложение #3 (2026-11-19) - числови
      // стойности за бъдещ анализ на реалния праг, при който confirm=confirm
      // реално подобрява резултата (виж calcLiqVetoDetail за gravityDistancePct
      // контекста, calcLiquidationCascade за buySumUsd/sellSumUsd).
      if (decision === 'veto' && record.vetoSource !== 'flow') {
        console.log(`LIQ_VETO trend_continuation ${symbol} ${entryDirection} vetoSource=${record.vetoSource} liqConfirm=${record.liqConfirm} gravityTier=${liqGravityTier ?? 'none'} gravityDir=${liqGravityDirection ?? null} gravityDistancePct=${liqGravityScore.distancePct ?? null} cascadeBuyUsd=${Math.round(liquidationCascade.buySumUsd ?? 0)} cascadeSellUsd=${Math.round(liquidationCascade.sellSumUsd ?? 0)} price=${price}`);
      }
      // OBSERVABILITY-ONLY - виж огледалния коментар в MEAN REVERSION блока по-горе.
      if (decision === 'confirmed' && record.liqConfirm === 'confirm') {
        console.log(`LIQ_CONFIRM trend_continuation ${symbol} ${entryDirection} liqConfirm=${record.liqConfirm} gravityTier=${liqGravityTier ?? 'none'} gravityDir=${liqGravityDirection ?? null} gravityDistancePct=${liqGravityScore.distancePct ?? null} cascadeBuyUsd=${Math.round(liquidationCascade.buySumUsd ?? 0)} cascadeSellUsd=${Math.round(liquidationCascade.sellSumUsd ?? 0)} price=${price}`);
      }
      // LIQ_PASS - виж огледалния коментар в MEAN REVERSION блока по-горе.
      if (decision === 'confirmed' && record.liqConfirm != null && record.liqConfirm !== 'no_data' && record.liqConfirm !== 'confirm') {
        console.log(`LIQ_PASS trend_continuation ${symbol} ${entryDirection} liqConfirm=${record.liqConfirm} gravityTier=${liqGravityTier ?? 'none'} gravityDir=${liqGravityDirection ?? null} gravityDistancePct=${liqGravityScore.distancePct ?? null} cascadeBuyUsd=${Math.round(liquidationCascade.buySumUsd ?? 0)} cascadeSellUsd=${Math.round(liquidationCascade.sellSumUsd ?? 0)} price=${price}`);
      }
      // LIQ_SOFTENED - доклад предложение #1 (2026-11-19) - отделен needle от
      // LIQ_VETO/LIQ_CONFIRM нарочно (не споделя префикс с нито едно от двете),
      // за да не се обърка бъдещият 12ч анализ - маркира ИМЕННО случаите, в
      // които ENTRY е преминал само защото GRAVITY/watch veto-то е било
      // смекчено (виж calcLiqVetoDetail) - за да можем да сравним дали
      // смекчаването реално помага.
      if (decision === 'confirmed' && liqVetoDetail.softened) {
        console.log(`LIQ_SOFTENED trend_continuation ${symbol} ${entryDirection} gravityTier=${liqGravityTier ?? 'none'} gravityDir=${liqGravityDirection ?? null} gravityDistancePct=${liqGravityScore.distancePct ?? null} cascadeBuyUsd=${Math.round(liquidationCascade.buySumUsd ?? 0)} cascadeSellUsd=${Math.round(liquidationCascade.sellSumUsd ?? 0)} price=${price}`);
      }
      trendEntryResult.entryQualityScore = record.entryQualityScore;
      trendEntryResult.entryQualityTier = record.entryQualityTier;
      if (env.ALERT_STATE) {
        const telemetryKey = `telemetry:${symbol}:${record.at}:${record.setupMode}`;
        await env.ALERT_STATE.put(telemetryKey, JSON.stringify(record));
        await appendRecentTelemetryIndex(env, record);
        // VETO RETROSPECTIVE STAGE 2 (2026-11-26) - VETO решенията СЪЩО влизат
        // в pendingOutcomes от тук нататък (досега само confirmed/missed).
        // `direction` остава БЛОКИРАНАТА посока (entryDirection) - mfe{X}m/
        // mfe{X}mAtr проследява движение В ТАЗИ посока (щеше ли блокираната
        // сделка да е печеливша), а mae{X}m/mae{X}mAtr - движение В
        // ПРОТИВОПОЛОЖНАТА посока (огледално, виж calcOutcomePct/
        // updateExcursion по-горе: adverse за една посока = favorable за
        // обратната) - ЕДИН съществуващ механизъм вече покрива "движение в
        // двете посоки", без нов паралелен tracking. entryPrice =
        // record.triggerClose - цената в момента на VETO evaluation-а (не
        // реална сделка).
        if (decision === 'confirmed' || decision === 'missed' || decision === 'veto') {
          if (!state.pendingOutcomes) state.pendingOutcomes = [];
          state.pendingOutcomes.push({
            key: telemetryKey, horizons: buildPendingOutcomeHorizons(record.at),
            entryPrice: record.triggerClose, direction: entryDirection,
            entryAt: record.at, atr5m, // PR #103 PATH DIAGNOSTICS (MFE/MAE) - виж updateExcursion
          });
        }
        // PR #104 - MR записът (по-горе) е бил записан ПРЕДИ да знаем дали TC
        // СЪЩО ще влезе - patch-ваме го тук със същия bothQuality (fetch-merge-
        // put, огледално на resolvePendingOutcomeHorizons wiring-а по-долу).
        if (bothEntryThisTick && mrTelemetryRecordAt != null) {
          const mrTelemetryKey = `telemetry:${symbol}:${mrTelemetryRecordAt}:mean_reversion`;
          const rawMr = await env.ALERT_STATE.get(mrTelemetryKey);
          if (rawMr) {
            const mrRecord = JSON.parse(rawMr);
            mrRecord.bothQuality = bothQuality;
            await env.ALERT_STATE.put(mrTelemetryKey, JSON.stringify(mrRecord));
          }
        }
      }
    }
    if (trendEntryResult.status === 'entry' || trendEntryResult.status === 'missed') {
      trendEntryResult.direction = entryDirection;
      trendEntryResult.priceAtArm = state.trendArmed.priceAtArm; // само за контекст в известието
      // PR #105 - TC LIFECYCLE TELEMETRY: ARMED RESET (entry_confirmed/
      // entry_missed) - реюзва tcTimeFromArmMin/tcPctMoveFromArm/
      // tcAtrMoveFromArm, вече изчислени по-горе - без дублирана математика,
      // за да съвпадат точно с ENTRY EVALUATION записа за същия момент.
      if (env.ALERT_STATE) {
        const terminalReason = trendEntryResult.status === 'entry' ? 'entry_confirmed' : 'entry_missed';
        const terminalResetRecord = {
          kind: 'armed_reset', symbol, direction: entryDirection, at: Date.now(),
          armedAt: state.trendArmed.at, reason: terminalReason,
          price: trendEntryResult.triggerClose, armedDurationMin: tcTimeFromArmMin,
          pctMoveFromArm: tcPctMoveFromArm, atrMoveFromArm: tcAtrMoveFromArm,
        };
        await env.ALERT_STATE.put(`tclifecycle:${symbol}:${terminalResetRecord.at}:armed_reset`, JSON.stringify(terminalResetRecord));
      }
      state.trendArmed = null; // само СВОЯ слот - state.armed (MEAN REVERSION) остава непокътнат
    }
  }

  // TELEMETRY - довършва "чакащите" outcome записи (+5м/+15м/+30м/+60м
  // хоризонти, виж resolvePendingOutcomeHorizons по-горе) за ТАЗИ монета,
  // реюзвайки вече изчислената `price` от тази обиколка - БЕЗ никакви
  // допълнителни мрежови заявки. Изцяло observability, не влияе на ENTRY.
  if (state.pendingOutcomes && state.pendingOutcomes.length && env.ALERT_STATE) {
    const stillPending = [];
    // PR #103 PATH DIAGNOSTICS (MFE/MAE) - вече изтеглените затворени 5м
    // свещи на ТАЗИ монета/tick (БЕЗ нова мрежова заявка), за да актуализираме
    // running MFE/MAE на всеки pending outcome ПРЕДИ да проверим кои хоризонти
    // са due (виж updateExcursion по-горе). ЦЕЛИЯТ c5Closed (не само
    // последната свещ) - виж коментара при updateExcursion за защо: гарантира
    // покритие при прекъснат/забавен scan цикъл (lastExcursionCandleTime
    // cursor-ът на pending обекта пази кои вече са обходени).
    for (const p of state.pendingOutcomes) {
      updateExcursion(p, c5Closed);
      const { updates, allResolved } = resolvePendingOutcomeHorizons(p, price);
      if (Object.keys(updates).length) {
        const raw = await env.ALERT_STATE.get(p.key);
        if (raw) {
          const rec = JSON.parse(raw);
          Object.assign(rec, updates);
          await env.ALERT_STATE.put(p.key, JSON.stringify(rec));
        }
      }
      if (!allResolved) stillPending.push(p);
    }
    state.pendingOutcomes = stillPending;
  }

  // SIGNAL TAG OUTCOME TRACKER - довършва чакащите tag-outcome записи,
  // огледално на pendingOutcomes резолюцията точно по-горе (виж
  // buildTagOutcomeRecord по-горе за контекста).
  if (state.pendingTagOutcomes && state.pendingTagOutcomes.length && env.ALERT_STATE) {
    const stillPendingTags = [];
    for (const p of state.pendingTagOutcomes) {
      updateExcursion(p, c5Closed);
      const { updates, allResolved } = resolvePendingOutcomeHorizons(p, price);
      if (Object.keys(updates).length) {
        const raw = await env.ALERT_STATE.get(p.key);
        if (raw) {
          const rec = JSON.parse(raw);
          Object.assign(rec, updates);
          await env.ALERT_STATE.put(p.key, JSON.stringify(rec));
        }
      }
      if (!allResolved) stillPendingTags.push(p);
    }
    state.pendingTagOutcomes = stillPendingTags;
  }

  // TREND BALANCE OBSERVATION TRACKER - довършва чакащите наблюдения,
  // записани от /trend-observation POST-а (виж buildTrendObservationRecord
  // по-горе) - огледално на pendingTagOutcomes резолюцията точно по-горе,
  // плюс resolveTargetHits за "удари ли се Trend Target/Historical POC".
  // PR #170 review, т.3 ("изолация от основното сканиране") - ДВУНИВОВ
  // try/catch: вътрешният пази ЕДИН повреден pending запис (връща се в
  // stillPendingTrendObs за следващ опит, вместо тихо да изчезне), външният
  // е последна защита - дори напълно неочаквана грешка тук НИКОГА не трябва
  // да попречи на saveSymbolState() по-долу да се изпълни за символа.
  if (state.pendingTrendObservations && state.pendingTrendObservations.length && env.ALERT_STATE) {
    try {
      const stillPendingTrendObs = [];
      for (const p of state.pendingTrendObservations) {
        try {
          updateExcursion(p, c5Closed);
          const wasTrendTargetHit = p.trendTargetHit, wasHistoricalPocHit = p.historicalPocHit;
          // resolveTargetHits е idempotent (guard-нато от !pending.xHit) и
          // entryAt-aware - обхождаме ВСИЧКИТЕ налични свещи (не само
          // последната), огледално на updateExcursion по-горе, за да не
          // изгубим "удар" на ниво, станал в свещ от пропуснат/забавен tick.
          for (const candle of c5Closed) resolveTargetHits(p, candle);
          const { updates, allResolved } = resolvePendingOutcomeHorizons(p, price);
          if (!wasTrendTargetHit && p.trendTargetHit) { updates.trendTargetHit = true; updates.trendTargetHitAt = p.trendTargetHitAt; }
          if (!wasHistoricalPocHit && p.historicalPocHit) { updates.historicalPocHit = true; updates.historicalPocHitAt = p.historicalPocHitAt; }
          if (Object.keys(updates).length) {
            const raw = await env.ALERT_STATE.get(p.key);
            if (raw) {
              try {
                const rec = JSON.parse(raw);
                Object.assign(rec, updates);
                await env.ALERT_STATE.put(p.key, JSON.stringify(rec));
              } catch (e) { /* повреден KV запис - пропускаме записа, pending-а остава за следващ опит */ }
            }
          }
          if (!allResolved) stillPendingTrendObs.push(p);
        } catch (e) {
          stillPendingTrendObs.push(p); // не изхвърляме pending-а заради неочаквана грешка
        }
      }
      state.pendingTrendObservations = stillPendingTrendObs;
    } catch (e) { /* виж коментара по-горе - никога не пипа scanSymbolSignals за символа */ }
  }

  await saveSymbolState(env, symbol, state, kvPrefix);

  return {
    newFired: newFired.map(sig => sig.label),
    atr1h,
    activeFired: activeSignals.map(sig => sig.label),
    price, support, resistance, ...confidence,
    cyclePhase, cyclePhaseChanged, cycleLongScore, cycleShortScore,
    sparkKey, sparkFired, sparkDirection, sparkTier, sparkMaxScore,
    sparkOiDelta5m: oiMulti.delta5m, sparkOiDelta15m: oiMulti.delta15m, sparkOiDelta1h: oiMulti.delta1h,
    sparkVolRatio: volAccel.ratio, sparkChg1h, sparkChg4h, sparkExtended: sparkExtension.extended,
    takerBuyPressure: takerFlow.buyPressureNow, takerDelta5m: takerFlow.delta5m,
    takerDelta15m: takerFlow.delta15m, takerDelta1h: takerFlow.delta1h,
    flowWarmingKey, flowWarmingFired, flowWarmingDirection, flowWarmingTier, flowWarmingMaxScore,
    trapFired, trapDirection, trapTier, trapMaxScore, oiDeltaPct,
    // ЖИВО funding (12.12.2026, т.9 follow-up - "актуална сила на тезата" за
    // преоценката) - fundingCycle е вече изтеглен по-горе (Promise.all,
    // fetchFundingWorker) за fundingOK/topWatch/sparkSqueeze - нулева нова
    // мрежова заявка, само видимост навън. Позволява fresh re-check на
    // funding-срещу-посоката при преоценка (виж maybeRunMrRevaluation по-
    // долу), вместо замръзналата ENTRY-time стойност в experimental.
    fundingPct: fundingCycle,
    reloadFired, reloadDirection,
    vpPoc: vpPoc ? vpPoc.price : null,
    vpVah: vpValueArea ? vpValueArea.vah : null,
    vpVal: vpValueArea ? vpValueArea.val : null,
    vpHvn: vpNodes.hvn, vpLvn: vpNodes.lvn,
    targetFired, targetTier, targetDirection: targetScore.direction, targetScore: targetScore.score,
    targetDistancePct: targetScore.distancePct, targetLevelStrengthPct: targetScore.levelStrengthPct,
    targetPrice: targetScore.targetPrice, targetMagnets,
    auctionFired, auctionTier, auctionDirection, auctionMaxScore,
    auctionWidthPct: auctionScore.widthPct, auctionSkewRatio: auctionScore.skewRatio,
    migrationFired, migrationTier, migrationDirection, migrationMaxScore,
    migrationPct: migrationScore.migrationPct, migrationTodayPoc: migrationScore.todayPoc, migrationYesterdayPoc: migrationScore.yesterdayPoc,
    liqGravityFired, liqGravityTier, liqGravityDirection, liqGravityMaxScore,
    liqGravityDistancePct: liqGravityScore.distancePct, liqGravityClusterPrice: liqGravityScore.clusterPrice, liqGravityClusterUsd: liqGravityScore.clusterUsd,
    flushFired, baseFired,
    vahEvent, valEvent,
    setupFired, setupDirection: setupState.direction, setupScore: setupState.score, setupBreakdown: setupState.breakdown,
    momentumAgreement,
    armedFired, armedDirection, armedLowerHigh, armedHigherLow, armedStructureLossDown, armedStructureReclaimUp,
    entryResult,
    trendSetupFired, trendSetupDirection: trendSetupState.direction, trendSetupScore: trendSetupState.score, trendSetupBreakdown: trendSetupState.breakdown,
    trendArmedFired, trendArmedDirection,
    trendEntryResult,
    // BINANCE LIQUIDATION LIVE - подадени само за информативния WhatsApp ред
    // и telemetry (виж liqConfirmStatus) - liqLiveEnabled=false -> caller-ът
    // не ги ползва изобщо, съобщенията остават байт-идентично на старите.
    liquidationCascade, liquidationHasData, liqLiveEnabled,
    // OI/PRICE CROSS (2026-12-04, т.2 от директивата - "interpretOiPriceCross
    // като допълнителен аналитичен контекст, симетрично за LONG/SHORT") - вече
    // смятан по-горе (виж interpretOiPriceCross/oiCross), но само за PHASE
    // CYCLE ENGINE score-а - никога не бе изложен навън. Чисто добавъчно
    // поле, симетрично по дизайн (самата функция не гледа посока на сигнала,
    // само цена/OI) - не нова логика, само видимост.
    oiCross,
    // CAPITULATION/EXHAUSTION COMPOSITE (2026-12-06, собственикът одобри -
    // ликвидационна каскада [реализирана]/OI делта/futures taker-flow
    // delta/base-distribution signal) - виж calcCapitulationExhaustionComposite
    // по-горе. Чисто observability контекст, симетрично LONG/SHORT, НЕ
    // veto/гейт - никой съществуващ caller не го чете.
    capitulationExhaustionComposite,
    // c5Closed (2026-12-11, т.5 follow-up - "провери цялото ценово развитие
    // между ENTRY и преоценката, MFE/MAE") - вече изтеглените 5м затворени
    // свещи (~200, 16.7ч назад) - нулево ново мрежово извикване, само
    // видимост навън за MR СИГНАЛНА ПРЕОЦЕНКА-та (виж classifyMrPathStatus
    // по-долу), която иначе няма достъп до нищо отвъд последната close цена.
    c5Closed,
  };
}

// ---- Пазарни сигнали следене (извиква се от scheduled()) -------------------
// За разлика от checkDcaLevels(), сканира ВСИЧКИ записи от WATCHLIST -
// entryPrice/side не са нужни тук (следим монетата, не конкретна позиция).
// btcFlowContextOverride (DISCOVERY RADAR - Stage E) - опционален, добавен
// БЕЗ да пипа стария call site (checkMarketSignals(env) от CORE си остава
// байт-идентичен по поведение). Позволява на DISCOVERY-driven извикването
// (различен watchlist, БЕЗ BTCUSDT в него - виж updateDiscoveryPromotion) да
// преизползва ПОСЛЕДНИЯ реален BTC контекст от CORE-ния run (виж
// persistBtcFlowContext по-долу), вместо да пада на neutral default само
// защото BTCUSDT никога не е позиция 0 в pool-а.
// Извлечена от checkMarketSignals (виж по-долу) - реалния scan + всички
// независими известия за ЕДИН символ в едно cron изпълнение, байт-идентична
// логика на преди рефакторинга (виж discussion-а: 35 символа последователно
// удряха Cloudflare-овия wall-time лимит за scheduled(), ~24с wall само за
// ~180мс реален CPU - чисто мрежово чакане). btcFlowContext се подава и се
// връща (опреснен само когато pos е BTCUSDT) - позволява на checkMarketSignals
// да обработи BTC последователно първи, а останалите паралелно на партиди.
// sendWhatsApp вече е безопасен при паралелни извиквания (виж whatsAppChain
// по-горе) - scheduled() вече пуска 6-те top-level задачи паралелно без
// проблем за точно същата причина.
// MARKET BREADTH (2026-12-05, т.2 от директивата - "множество инструменти
// едновременно показват сходна промяна... без да се броят корелираните
// събития като независими потвърждения") - ЧИСТО observability ред,
// добавян към съществуващо известие, НЕ нов гейт/филтър и НЕ променя
// longScore/shortScore/newFired никъде. Лагнато с 1 тик (виж wiring-а в
// checkMarketSignals по-долу - breadthAccumulator се пълни ПРЕЗ текущия
// тик, но marketBreadthContext, което четат съобщенията, е от ПРЕДХОДНИЯ -
// избягва двупроходна обработка на watchlist-а, която би нарушила
// внимателно калибрираната Cloudflare wall-time батчинг стратегия, виж
// SYMBOL_CHUNK_SIZE discussion-а). thresholdPct - под този %, разминаването
// между символите е нормален шум, не пазарно-широко събитие.
const MARKET_BREADTH_NOTABLE_PCT = 30;
function buildMarketBreadthLine(breadth, thresholdPct = MARKET_BREADTH_NOTABLE_PCT) {
  if (!breadth || !breadth.total) return null;
  const pct = (count) => Math.round((count / breadth.total) * 100);
  const parts = [];
  if (pct(breadth.baseCount) >= thresholdPct) parts.push(`ДЪНО ${breadth.baseCount}/${breadth.total} (${pct(breadth.baseCount)}%)`);
  if (pct(breadth.distributionCount) >= thresholdPct) parts.push(`ВРЪХ ${breadth.distributionCount}/${breadth.total} (${pct(breadth.distributionCount)}%)`);
  if (pct(breadth.oiIncreasingCount) >= thresholdPct) parts.push(`OI↑ ${pct(breadth.oiIncreasingCount)}%`);
  if (pct(breadth.oiDecreasingCount) >= thresholdPct) parts.push(`OI↓ ${pct(breadth.oiDecreasingCount)}%`);
  if (!parts.length) return null;
  return `🌐 Пазарен контекст (предх. тик): ${parts.join(', ')} - вероятно общопазарно, не изолирано за тази монета`;
}
async function processWatchlistSymbol(env, pos, btcFlowContext, batch, capitulationBudget, breadthAccumulator = null, marketBreadthContext = null) {
    try {
      const ereScanResult = await scanSymbolSignals(env, pos.symbol);
      const { newFired, activeFired, price, support, resistance, direction, longPct, shortPct, longScore, shortScore, majority, ratioOK, enoughScore, cyclePhase, cyclePhaseChanged, cycleLongScore, cycleShortScore, sparkKey, sparkFired, sparkDirection, sparkTier, sparkMaxScore, sparkOiDelta5m, sparkOiDelta15m, sparkOiDelta1h, sparkVolRatio, sparkChg1h, takerDelta5m, takerDelta15m, flowWarmingFired, flowWarmingDirection, flowWarmingTier, flowWarmingMaxScore, trapFired, trapDirection, trapTier, trapMaxScore, oiDeltaPct, reloadFired, reloadDirection, targetFired, targetTier, targetDirection, targetScore, targetDistancePct, targetLevelStrengthPct, targetPrice, targetMagnets, auctionFired, auctionTier, auctionDirection, auctionMaxScore, auctionWidthPct, auctionSkewRatio, migrationFired, migrationTier, migrationDirection, migrationMaxScore, migrationPct, migrationTodayPoc, migrationYesterdayPoc, liqGravityFired, liqGravityTier, liqGravityDirection, liqGravityMaxScore, liqGravityDistancePct, liqGravityClusterPrice, liqGravityClusterUsd, flushFired, baseFired, vahEvent, valEvent, setupFired, setupDirection, setupScore, setupBreakdown, armedFired, armedDirection, armedLowerHigh, armedHigherLow, armedStructureLossDown, armedStructureReclaimUp, entryResult, trendSetupFired, trendSetupDirection, trendSetupScore, trendSetupBreakdown, trendArmedFired, trendArmedDirection, trendEntryResult, liquidationCascade, liquidationHasData, liqLiveEnabled, capitulationExhaustionComposite } = ereScanResult;
      // EXTREME REVERSAL ENGINE v0.1 (виж коментара над runExtremeReversalPrediction
      // по-горе) - SHADOW, изолирано, нулев нов fetch (ereScanResult вече е
      // смятан по-горе за тоя тик). Собствен try/catch вече вътре в самата
      // функция - дефанзивно обвит тук отново, за да е АБСОЛЮТНО невъзможно
      // ERE да прекъсне съществуващия WATCHLIST поток, дори при неочакван throw.
      try { await runExtremeReversalPrediction(env, pos.symbol, ereScanResult, Date.now()); } catch (e) { /* виж коментара - никога не пипа останалата логика */ }
      if (pos.symbol === 'BTCUSDT') {
        btcFlowContext = {
          hasHardFactor: sparkTier !== 'none', direction: sparkDirection,
          oiDelta15m: sparkOiDelta15m, volRatio: sparkVolRatio,
        };
        if (env.ALERT_STATE) await env.ALERT_STATE.put('btcflowcontext', JSON.stringify(btcFlowContext));
      }
      // ПАЗАРЕН BREADTH КОНТЕКСТ (2026-12-05, т.2 от директивата) - само
      // натрупване в споделения accumulator (виж wiring-а в checkMarketSignals
      // по-долу) от вече смятани за ТОЗИ символ стойности (oiDeltaPct,
      // capitulationExhaustionComposite.*.priceStabilizing = base/distribution) -
      // нулева нова мрежова заявка. breadthAccumulator е null за DISCOVERY
      // watchlist-а (виж isCoreWatchlist в checkMarketSignals) - breadth има
      // смисъл само за пълния 35-символен CORE watchlist.
      if (breadthAccumulator) {
        breadthAccumulator.total++;
        if (capitulationExhaustionComposite?.bullishExhaustion?.priceStabilizing === true) breadthAccumulator.baseCount++;
        if (capitulationExhaustionComposite?.bearishExhaustion?.priceStabilizing === true) breadthAccumulator.distributionCount++;
        if (oiDeltaPct != null && oiDeltaPct > 0) breadthAccumulator.oiIncreasingCount++;
        if (oiDeltaPct != null && oiDeltaPct < 0) breadthAccumulator.oiDecreasingCount++;
      }
      // MIN_NOTIFY_SCORE - самотен слаб сигнал вече не праща цяло известие,
      // само защото нещо е "активно" (виж бележката при MIN_NOTIFY_SCORE).
      // ACTIVE SIGNAL MEMORY (т.4 от спецификацията) - стари сигнали от паметта
      // могат да УСИЛЯТ резултата (влизат в longScore/shortScore чрез
      // activeFired), но САМИ по себе си НЕ могат да породят ново известие -
      // задължително трябва да има поне един НОВ сигнал (newFired) в този тик.
      if (newFired.length > 0 && majority >= MIN_NOTIFY_SCORE) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const longShort = await fetchLongShortWorker(env, pos.symbol);
        const lines = [`🔥 ${symbolNoUsdt}`];
        if (price != null) lines.push(`💰 Цена: ${formatPrice(price)} USD`);
        // Три ясни състояния (виж спецификацията, т.13, вече на точкова база -
        // виж SIGNAL_WEIGHTS/SIGNAL_FAMILY_MAX): A) ясна посока + достатъчно
        // точки (>= MIN_TP_SCORE) -> Посока+Сигнали%+Точки+TP1-5; B) ясна
        // посока, но под MIN_TP_SCORE -> същото без TP, вместо това
        // предупреждение; C) смесени сигнали (ratio не минава) -> "СМЕСЕНИ
        // СИГНАЛИ", без TP. "% от сигналите"/"100% увереност" НЕ се пише
        // никъде - процентът е ясно надписан "Сигнали: LONG X% / SHORT Y%",
        // не вероятност за успех.
        if (direction && ratioOK) {
          // т.3 от директивата (05.12.2026) - "нужно е да се вижда какво
          // описва всяка [оценка]" - "Посока" идва ИЗРИЧНО от Моментум/
          // SIGNAL_WEIGHTS (свещен модел, 5м тик), НЕ от SETUP/ARMED/ENTRY
          // (TARGET+VAH/VAL, структурен) - двете могат легитимно да сочат
          // различни посоки (виж classifyMomentumAgreement) - суфиксът прави
          // явно, че това само по себе си не е потвърден вход.
          lines.push(`📍 Моментум: ${direction === 'long' ? 'LONG 🔵' : 'SHORT 🔴'} (свещен модел, само контекст - не е вход сам по себе си)`);
          lines.push(`📊 Сигнали: LONG ${longPct}% / SHORT ${shortPct}%`);
          lines.push(`✅ Точки: ${longScore.toFixed(2)} LONG / ${shortScore.toFixed(2)} SHORT`);
          if (enoughScore) {
            if (price != null) {
              calcTakeProfitLevels(price, direction).forEach((tp, i) => lines.push(`🎯 TP${i + 1}: ${formatPrice(tp)} USD`));
            }
          } else {
            lines.push(`⚠️ Само ${majority.toFixed(2)} точки — TP не се показва`);
          }
        } else {
          lines.push(`⚠️ СМЕСЕНИ СИГНАЛИ`);
          lines.push(`📊 Сигнали: LONG ${longPct}% / SHORT ${shortPct}%`);
          lines.push(`✅ Точки: ${longScore.toFixed(2)} LONG / ${shortScore.toFixed(2)} SHORT`);
        }
        if (resistance != null) lines.push(`🔺 Съпротива: ${formatPrice(resistance)} USD`);
        if (support != null) lines.push(`🔻 Подкрепа: ${formatPrice(support)} USD`);
        if (longShort) lines.push(`⚖️ Long/Short: ${longShort.longPct}% / ${longShort.shortPct}%`);
        // BINANCE LIQUIDATION LIVE - най-близкият реален ликвидационен клъстер
        // ("магнит", виж findNearestLiquidationCluster/calcLiquidationGravityScore
        // по-горе) - преизчислява се всеки тик спрямо ТЕКУЩАТА цена, затова
        // автоматично се обновява при нов сигнал или след достигане/отдалечаване
        // от магнита. Гейтнато зад liqLiveEnabled (false -> редът липсва изцяло,
        // байт-идентично на старото съобщение) - иначе само при реално открит
        // клъстер (clusterPrice != null), не празен placeholder.
        if (liqLiveEnabled && liqGravityClusterPrice != null) {
          const magnetDistance = liqGravityDistancePct == null ? '--' : (liqGravityDistancePct > 0 ? '+' : '') + liqGravityDistancePct.toFixed(1) + '%';
          lines.push(`🧲 Ликв. магнит: ${formatPrice(liqGravityClusterPrice)} USD (${Math.round(liqGravityClusterUsd).toLocaleString('en-US')} USD, ${magnetDistance})`);
        }
        const breadthLine = buildMarketBreadthLine(marketBreadthContext);
        if (breadthLine) lines.push(breadthLine);
        lines.push('──────────');
        // Две отделни секции (т.17) - "Нов сигнал" е ПРИЧИНАТА за това известие
        // точно сега; "Активни потвърждения" са по-стари сигнали от паметта
        // (виж ACTIVE SIGNAL MEMORY), които все още усилват точковия резултат,
        // но сами не биха пратили известие - за да е ясно кое е новото.
        lines.push('🆕 Нов сигнал:');
        lines.push(...newFired);
        const previouslyActive = activeFired.filter(label => !newFired.includes(label));
        if (previouslyActive.length > 0) {
          lines.push('🧠 Активни потвърждения:');
          lines.push(...previouslyActive);
        }
        batch.push(lines.join('\n'));
      }
      // IDEA 02 - "TARGET / DESTINATION SCORE" (виж calcTargetScore по-горе) -
      // изцяло отделно известие, огледално на FLOW WARMING/TRAP. POC е целта
      // (mean-reversion магнит), HVN nodes-ите по пътя са само информативни
      // допълнителни магнити - НЕ влизат в score-а. Score-ът е чисто
      // разстояние+сила на нивото, БЕЗ OI/CVD hard factor изискване (потвърдено
      // изрично с потребителя - виж дискусията за идея 02).
      if (targetFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
        const targetLines = [
          `${TARGET_LABELS[targetTier]} ${symbolNoUsdt} ${targetDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `TARGET SCORE: ${targetScore}/5`,
          `POC (цел): ${formatPrice(targetPrice)} USD · Разстояние: ${fmtPct(targetDistancePct)}`,
          `Сила на нивото: ${targetLevelStrengthPct != null ? targetLevelStrengthPct.toFixed(1) + '%' : '--'} от обема`,
        ];
        if (targetMagnets.length) {
          targetLines.push(`Магнити по пътя: ${targetMagnets.map(m => formatPrice(m.price)).join(' → ')}`);
        }
        targetLines.push(`⚠️ Ориентировъчна цел (mean-reversion) - НЕ Е entry сигнал`);
        batch.push(targetLines.join('\n'));
      }
      // IDEA 03 - "AUCTION QUALITY" (виж calcAuctionQualityScore по-горе) -
      // изцяло отделно известие, огледално на TRAP. Тясна+скосена Value Area,
      // потвърдена от OI/CVD в посоката на скоса - "IMBALANCED/TREND" пазар,
      // не двупосочен/balanced.
      if (auctionFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
        const auctionLines = [
          `${AUCTION_LABELS[auctionTier]} ${symbolNoUsdt} ${auctionDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `AUCTION SCORE: ${auctionMaxScore}/4`,
          `Value Area ширина: ${auctionWidthPct != null ? auctionWidthPct.toFixed(1) + '%' : '--'} от POC · Skew: ${auctionSkewRatio != null ? (auctionSkewRatio * 200).toFixed(0) + '%' : '--'}`,
          `OI: ${fmtPct(oiDeltaPct)} · CVD (taker) 5м: ${fmtPct(takerDelta5m)}`,
          `⚠️ Тесен/скосен профил - вероятен trend режим, НЕ Е entry сигнал сам по себе си`,
        ];
        batch.push(auctionLines.join('\n'));
      }
      // IDEA 04 - "VALUE MIGRATION" (виж calcValueMigrationScore по-горе) -
      // изцяло отделно известие, огледално на TRAP/AUCTION. Сравнява POC на
      // днешния (незавършен) профил с вчерашния (затворен), потвърдено от
      // OI/CVD в посоката на миграцията.
      if (migrationFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
        const migrationLines = [
          `${MIGRATION_LABELS[migrationTier]} ${symbolNoUsdt} ${migrationDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `VALUE MIGRATION SCORE: ${migrationMaxScore}/4`,
          `Вчерашен POC: ${formatPrice(migrationYesterdayPoc)} USD → Днешен POC: ${formatPrice(migrationTodayPoc)} USD (${fmtPct(migrationPct)})`,
          `OI: ${fmtPct(oiDeltaPct)} · CVD (taker) 5м: ${fmtPct(takerDelta5m)}`,
          `⚠️ Value migration - НЕ Е entry сигнал сам по себе си`,
        ];
        batch.push(migrationLines.join('\n'));
      }
      // IDEA 08 - "LIQUIDATION GRAVITY" (виж calcLiquidationGravityScore
      // по-горе) - изцяло отделно известие, огледално на TRAP/AUCTION/
      // MIGRATION. Профилът е ХИПОТЕЗА за тестване (натрупан от реални
      // станали ликвидации, НЕ прогнозен heatmap) - дали цена, отдалечена от
      // зона с много исторически ликвидации, се връща пак там, предстои да
      // видим емпирично.
      if (liqGravityFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
        const liqGravityLines = [
          `${LIQ_GRAVITY_LABELS[liqGravityTier]} ${symbolNoUsdt} ${liqGravityDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `LIQUIDATION GRAVITY SCORE: ${liqGravityMaxScore}/4`,
          `Клъстер: ${formatPrice(liqGravityClusterPrice)} USD (${liqGravityClusterUsd != null ? Math.round(liqGravityClusterUsd).toLocaleString('en-US') : '--'} USD натрупани) · Разстояние: ${fmtPct(liqGravityDistancePct)}`,
          `OI: ${fmtPct(oiDeltaPct)} · CVD (taker) 5м: ${fmtPct(takerDelta5m)}`,
          `⚠️ Хипотеза за тестване (историческа ликвидационна зона) - НЕ Е entry сигнал`,
        ];
        batch.push(liqGravityLines.join('\n'));
      }
      // CAPITULATION ALERT (виж flushCanFire/baseCanFire по-горе) - изцяло
      // отделно известие, огледално на TRAP/AUCTION/MIGRATION/GRAVITY по-горе.
      // FLUSH/BASE вече допринасят точки в главния LONG/SHORT резултат
      // (SIGNAL_WEIGHTS.flush/base), но сами (без друг съпровождащ сигнал)
      // никога не крачеха над MIN_NOTIFY_SCORE за собствено известие - затова
      // това известие не зависи от majority/MIN_NOTIFY_SCORE гейта.
      if (flushFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        if (admitCapitulationAlert(capitulationBudget, `${symbolNoUsdt} FLUSH`)) {
          batch.push([
            `💥 CAPITULATION FLUSH ${symbolNoUsdt}`,
            price != null ? `Цена: ${formatPrice(price)} USD` : null,
            `⚠️ Панична разпродажба (RSI 15м < 25 + обем/диапазон spike) - исторически често маркира временно дъно, НЕ Е entry сигнал сам по себе си`,
          ].filter(Boolean).join('\n'));
        }
      }
      if (baseFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        if (admitCapitulationAlert(capitulationBudget, `${symbolNoUsdt} BASE`)) {
          batch.push([
            `🔵 CAPITULATION BASE ${symbolNoUsdt}`,
            price != null ? `Цена: ${formatPrice(price)} USD` : null,
            `⚠️ Базиране със скрита бичи дивергенция след спад (1ч) - НЕ Е entry сигнал сам по себе си`,
          ].filter(Boolean).join('\n'));
        }
      }
      // AUTO VAH/VAL STRUCTURE DETECTOR (виж calcVahValStructureEvent по-горе) -
      // изцяло отделни известия, независими от TARGET (не се гейтват едно
      // друго). Ако TARGET има активен tier за същата монета, показваме го
      // информативно - конвергенцията (напр. TARGET SHORT + VAH REJECTION) е
      // точно комбинацията, която си заслужава наблюдение (виж дискусията).
      const symbolNoUsdt = pos.symbol.replace('USDT', '');
      const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
      for (const [ev, levelName] of [[vahEvent, 'VAH'], [valEvent, 'VAL']]) {
        if (!ev.fired) continue;
        const labelKey = `${levelName.toLowerCase()}:${ev.eventType}`;
        const lines = [
          `${VAHVAL_LABELS[labelKey]} ${symbolNoUsdt}`,
          `${levelName} ниво: ${formatPrice(ev.level)} USD · Разстояние при close: ${ev.distancePct.toFixed(2)}%`,
          `OI: ${fmtPct(oiDeltaPct)} · CVD (taker) 5м: ${fmtPct(takerDelta5m)}`,
        ];
        if (targetTier !== 'none') {
          lines.push(`🎯 TARGET: ${targetDirection === 'long' ? 'LONG' : 'SHORT'} ${targetTier.toUpperCase()} (за същата монета)`);
        }
        lines.push(`⚠️ Структурно събитие - НЕ Е entry сигнал сам по себе си`);
        batch.push(lines.join('\n'));
      }
      // ENTRY ENGINE - ЕТАП 1: "SETUP" (виж calcSetupState по-горе) - ПЪРВИЯТ
      // слой от последователността TARGET -> SETUP -> ARMED -> ENTRY
      // CONFIRMED. Все още НЕ Е entry - означава само "тази монета вече
      // заслужава внимание". Пали САМО при нова активация/смяна на посоката
      // (виж setupCanFire), не при промяна на quality score-а.
      if (setupFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const b = setupBreakdown;
        const setupLines = [
          `👀 SETUP ${setupDirection === 'long' ? 'LONG' : 'SHORT'} ${symbolNoUsdt}`,
          `Base: TARGET + VAH/VAL ${setupDirection === 'long' ? 'reclaim' : 'rejection'} ✓`,
          `TRAP: ${b.trap ? '✓' : '—'}`,
          `AUCTION QUALITY: ${b.auction ? '✓' : '—'}`,
          `VALUE MIGRATION: ${b.migration ? '✓' : '—'}`,
          `SETUP QUALITY: ${setupScore}/5`,
          `⚠️ Все още НЕ Е entry - следи за развитие (Етап 2: ARMED)`,
        ];
        batch.push(setupLines.join('\n'));
      }
      // ENTRY ENGINE - ЕТАП 2: "ARMED" (виж calcArmedTrigger по-горе) - чисто
      // структурно, sticky (не трепка при всяка промяна на swing точките).
      // Все още НЕ Е entry - чакаме ENTRY TRIGGER (Етап 3).
      if (armedFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const reasons = [];
        if (armedDirection === 'short') {
          if (armedLowerHigh) reasons.push('Lower High потвърден');
          if (armedStructureLossDown) reasons.push('Structure loss (5м close под swing low)');
        } else {
          if (armedHigherLow) reasons.push('Higher Low потвърден');
          if (armedStructureReclaimUp) reasons.push('Structure reclaim (5м close над swing high)');
        }
        const armedLines = [
          `⚡ ARMED ${armedDirection === 'long' ? 'LONG' : 'SHORT'} ${symbolNoUsdt}`,
          reasons.join(' + '),
          `⚠️ Все още НЕ Е entry - чакаме ENTRY TRIGGER (Етап 3)`,
        ];
        // BINANCE LIQUIDATION LIVE - само информативно (виж liqConfirmStatus
        // по-горе), НЕ влияе на ARMED решението. liqLiveEnabled=false ->
        // редът не се добавя изобщо, съобщението остава байт-идентично.
        const armedLiqLine = buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, armedDirection);
        if (armedLiqLine) armedLines.push(armedLiqLine);
        batch.push(armedLines.join('\n'));
      }
      // ENTRY ENGINE - ЕТАП 3: "ENTRY TRIGGER" (виж calcEntryTrigger по-горе) -
      // финалният преход: 🔥 ENTRY CONFIRMED ("ТОВА Е ВХОД") или ⚠️ ENTRY
      // MISSED (посоката е вярна, но цената вече е избягала твърде далеч от
      // структурата - WAIT RETEST, бъдещ Етап 4).
      if (entryResult.status === 'entry' || entryResult.status === 'missed') {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const dirLabel = entryResult.direction === 'long' ? 'LONG' : 'SHORT';
        if (entryResult.status === 'entry') {
          // Козметично форматиране (по искане на потребителя) - целта е
          // финалният ENTRY CONFIRMED да се набива на очи сред останалите
          // WhatsApp известия (SETUP/ARMED/PHASE CYCLE и т.н.), защото това е
          // единственият момент с конкретна входна цена за forward тестване.
          // Данните вътре са same - само визуалният layout е нов.
          const entryLiqLine = buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, entryResult.direction);
          const entryLines = [
            `🚨🚨🚨 ENTRY NOW — CONFIRMED 🚨🚨🚨`,
            ``,
            `🔥 ${symbolNoUsdt}`,
            entryResult.direction === 'long' ? '🔵 LONG' : '🔴 SHORT',
            ``,
            `🔄 MODE: MEAN REVERSION`,
            ``,
            `💰 ENTRY: ${formatPrice(entryResult.triggerClose)} USD`,
            `⭐ ENTRY SCORE: ${entryResult.score}/5`,
            ``,
            `5M TRIGGER: ✓`,
            `15M CONFIRMATION: ${entryResult.confirmation15m ? '✓' : '—'}`,
            `FLOW: ${entryResult.flowBoost ? '✓' : '—'}`,
            `HTF CONTEXT: ${entryResult.htfAligned ? '✓' : '—'}`,
            // BINANCE LIQUIDATION LIVE - само информативно (виж
            // liqConfirmStatus по-горе), НЕ влияе на ENTRY SCORE/QUALITY TIER
            // в тази стъпка. liqLiveEnabled=false -> редът липсва изцяло.
            ...(entryLiqLine ? [entryLiqLine] : []),
            // PR #104/#119 - BOTH QUALITY (виж classifyBothQuality по-горе) -
            // маркиране за ВСЯКА TC+MR same-tick BOTH комбинация (не само
            // tc3_mr3) - данните показват, че всички both комбинации
            // исторически се представят по-добре от самостоятелните TC/MR.
            ...(entryResult.bothQuality != null ? [``, `🌟 BOTH QUALITY: ${entryResult.bothQuality === 'degraded' ? 'DEGRADED (tc3_mr3)' : 'NORMAL'} (TC+MR едновременно на символа)`] : []),
            ``,
            // PR #112 - ENTRY QUALITY TIER (виж classifyEntryQuality по-горе) -
            // observation-only score/tier, показан тук само информативно (НЕ
            // гейт/филтър на кои сигнали се пращат - decision логиката е same).
            `🏆 QUALITY TIER: ${entryResult.entryQualityTier ?? '—'} (score ${entryResult.entryQualityScore ?? '—'})`,
            ``,
            `⚠️ MAX CHASE: ${formatPrice(entryResult.structRef)} USD`,
          ];
          // PR #119 - D-tier confirmed входове исторически се представят
          // по-слабо (виж entryQualityStats) - НЕ се пращат в WhatsApp, но
          // ENTRY decision/telemetry логиката по-горе е напълно непроменена
          // (записът вече е в records/pending outcomes независимо от това).
          if (entryResult.entryQualityTier !== 'D') {
            batch.push(entryLines.join('\n'));
          }
        } else {
          const missedLines = [
            `⚠️ ENTRY MISSED ${symbolNoUsdt}`,
            dirLabel,
            `Цената вече е твърде отдалечена от структурата (${formatPrice(entryResult.structRef)} USD)`,
            `Trigger close: ${formatPrice(entryResult.triggerClose)} USD`,
            `WAIT RETEST`,
          ];
          batch.push(missedLines.join('\n'));
        }
      }
      // TREND CONTINUATION SETUP/ARMED/ENTRY - огледални известия на MEAN
      // REVERSION блоковете по-горе, но управлявани от НАПЪЛНО отделни booleans
      // (trendSetupFired/trendArmedFired/trendEntryResult) - структурно не могат
      // да потиснат/overwrite-нат известие на противоположния mode, защото не
      // споделят hysteresis/cooldown state с mean_reversion блоковете.
      if (trendSetupFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const b = trendSetupBreakdown;
        const trendSetupLines = [
          `👀 SETUP ${trendSetupDirection === 'long' ? 'LONG' : 'SHORT'} ${symbolNoUsdt} (TREND CONTINUATION)`,
          `Base: confident direction majority ✓`,
          `TRAP: ${b.trap ? '✓' : '—'}`,
          `AUCTION QUALITY: ${b.auction ? '✓' : '—'}`,
          `VALUE MIGRATION: ${b.migration ? '✓' : '—'}`,
          `SETUP QUALITY: ${trendSetupScore}/5`,
          `⚠️ Все още НЕ Е entry - следи за развитие (Етап 2: ARMED)`,
        ];
        batch.push(trendSetupLines.join('\n'));
      }
      if (trendArmedFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const trendArmedLines = [
          `⚡ ARMED ${trendArmedDirection === 'long' ? 'LONG' : 'SHORT'} ${symbolNoUsdt} (TREND CONTINUATION)`,
          `⚠️ Все още НЕ Е entry - чакаме ENTRY TRIGGER (Етап 3)`,
        ];
        const trendArmedLiqLine = buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, trendArmedDirection);
        if (trendArmedLiqLine) trendArmedLines.push(trendArmedLiqLine);
        batch.push(trendArmedLines.join('\n'));
      }
      if (trendEntryResult.status === 'entry' || trendEntryResult.status === 'missed') {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const dirLabel = trendEntryResult.direction === 'long' ? 'LONG' : 'SHORT';
        if (trendEntryResult.status === 'entry') {
          // Козметично форматиране (виж бележката при mean_reversion ENTRY
          // CONFIRMED по-горе) - огледално, само MODE-редът е различен.
          const entryLiqLine = buildLiqConfirmLine(liqLiveEnabled, liquidationCascade, liquidationHasData, trendEntryResult.direction);
          const entryLines = [
            `🚨🚨🚨 ENTRY NOW — CONFIRMED 🚨🚨🚨`,
            ``,
            `🔥 ${symbolNoUsdt}`,
            trendEntryResult.direction === 'long' ? '🔵 LONG' : '🔴 SHORT',
            ``,
            `📈 MODE: TREND CONTINUATION`,
            ``,
            `💰 ENTRY: ${formatPrice(trendEntryResult.triggerClose)} USD`,
            `⭐ ENTRY SCORE: ${trendEntryResult.score}/5`,
            ``,
            `5M TRIGGER: ✓`,
            `15M CONFIRMATION: ${trendEntryResult.confirmation15m ? '✓' : '—'}`,
            `FLOW: ${trendEntryResult.flowBoost ? '✓' : '—'}`,
            `HTF CONTEXT: ${trendEntryResult.htfAligned ? '✓' : '—'}`,
            // BINANCE LIQUIDATION LIVE - виж бележката при mean_reversion ENTRY по-горе.
            ...(entryLiqLine ? [entryLiqLine] : []),
            // PR #104/#119 - BOTH QUALITY (виж classifyBothQuality по-горе) -
            // маркиране за ВСЯКА TC+MR same-tick BOTH комбинация (не само
            // tc3_mr3) - данните показват, че всички both комбинации
            // исторически се представят по-добре от самостоятелните TC/MR.
            ...(trendEntryResult.bothQuality != null ? [``, `🌟 BOTH QUALITY: ${trendEntryResult.bothQuality === 'degraded' ? 'DEGRADED (tc3_mr3)' : 'NORMAL'} (TC+MR едновременно на символа)`] : []),
            ``,
            // PR #112 - ENTRY QUALITY TIER (виж classifyEntryQuality по-горе) -
            // observation-only score/tier, показан тук само информативно (НЕ
            // гейт/филтър на кои сигнали се пращат - decision логиката е same).
            `🏆 QUALITY TIER: ${trendEntryResult.entryQualityTier ?? '—'} (score ${trendEntryResult.entryQualityScore ?? '—'})`,
            ``,
            `⚠️ MAX CHASE: ${formatPrice(trendEntryResult.structRef)} USD`,
          ];
          // PR #119 - D-tier confirmed входове исторически се представят
          // по-слабо (виж entryQualityStats) - НЕ се пращат в WhatsApp, но
          // ENTRY decision/telemetry логиката по-горе е напълно непроменена
          // (записът вече е в records/pending outcomes независимо от това).
          if (trendEntryResult.entryQualityTier !== 'D') {
            batch.push(entryLines.join('\n'));
          }
        } else {
          const missedLines = [
            `⚠️ ENTRY MISSED ${symbolNoUsdt} (TREND CONTINUATION)`,
            dirLabel,
            `Цената вече е твърде отдалечена от структурата (${formatPrice(trendEntryResult.structRef)} USD)`,
            `Trigger close: ${formatPrice(trendEntryResult.triggerClose)} USD`,
            `WAIT RETEST`,
          ];
          batch.push(missedLines.join('\n'));
        }
      }
      // PHASE CYCLE ENGINE - изцяло отделно известие от горното, независимо
      // от MIN_NOTIFY_SCORE/newFired на класическия LONG/SHORT поток. Праща се
      // САМО при реална смяна на фазата (виж cyclePhaseCanFire в scanSymbolSignals).
      if (cyclePhaseChanged) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const cycleLines = [
          `🔮 ЦИКЪЛ: ${symbolNoUsdt}`,
          `Фаза: ${PHASE_LABELS[cyclePhase]}`,
          `LONG SCORE: ${cycleLongScore}/9`,
          `SHORT SCORE: ${cycleShortScore}/9`,
        ];
        batch.push(cycleLines.join('\n'));
      }
      // SPARK - ранно откриване ПРЕДИ импулса (виж бележката при
      // calcSparkScore по-горе). Изцяло отделно известие, огледално на
      // "🔮 ЦИКЪЛ" - праща се САМО при нов/променен активен SPARK сигнал
      // (sparkFired, виж sparkCanFire), никога при изчистване ('none' не
      // може да е sparkKey, който предизвиква firing - виж scanSymbolSignals).
      if (sparkFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
        // IDEA 07 - "RELATIVE FLOW" - добавен ред към вече съществуващото SPARK
        // известие (не ново отделно съобщение, за да не създава нов спам поток -
        // виж git history за коментара за EARLY WATCH спама). SHADOW MODE -
        // чисто информативно, не влияе на sparkFired/sparkKey firing логиката.
        const relativeFlow = calcRelativeFlow({
          coinHasHardFactor: sparkTier !== 'none', coinDirection: sparkDirection,
          btcHasHardFactor: btcFlowContext.hasHardFactor, btcDirection: btcFlowContext.direction,
          coinOiDelta15m: sparkOiDelta15m, btcOiDelta15m: btcFlowContext.oiDelta15m,
          coinVolRatio: sparkVolRatio, btcVolRatio: btcFlowContext.volRatio,
        });
        const sparkLines = [
          `${SPARK_LABELS[sparkTier]} ${symbolNoUsdt} ${sparkDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `SPARK SCORE: ${sparkMaxScore}/7`,
          `OI 5м: ${fmtPct(sparkOiDelta5m)} · OI 15м: ${fmtPct(sparkOiDelta15m)} · OI 1ч: ${fmtPct(sparkOiDelta1h)}`,
          `VOL 1ч/4ч ср.: ${sparkVolRatio != null ? sparkVolRatio.toFixed(2) + 'x' : '--'} · Цена 1ч: ${fmtPct(sparkChg1h)}`,
        ];
        if (RELATIVE_FLOW_LABELS[relativeFlow.classification]) {
          sparkLines.push(`${RELATIVE_FLOW_LABELS[relativeFlow.classification]} спрямо BTC`);
        }
        sparkLines.push(`⚠️ Все още НЕ Е entry - следи за развитие`);
        batch.push(sparkLines.join('\n'));
      }
      // FLOW WARMING (IDEA 05, виж calcFlowWarmingScore по-горе) - изцяло
      // отделно известие, огледално на SPARK/"🔮 ЦИКЪЛ" - праща се САМО при
      // нов/променен активен flow warming сигнал (flowWarmingFired, виж
      // flowWarmingCanFire), независимо от sparkFired/sparkKey - целта е да
      // хване монети, при които OI+CVD вече ускоряват заедно, ПРЕДИ SPARK
      // да е събрал достатъчно "меки" точки, за да гръмне.
      if (flowWarmingFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
        const flowWarmingLines = [
          `${FLOW_WARMING_LABELS[flowWarmingTier]} ${symbolNoUsdt} ${flowWarmingDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `FLOW WARMING SCORE: ${flowWarmingMaxScore}/4`,
          `OI 15м: ${fmtPct(sparkOiDelta15m)} · CVD (taker) 15м: ${fmtPct(takerDelta15m)}`,
          `VOL 1ч/4ч ср.: ${sparkVolRatio != null ? sparkVolRatio.toFixed(2) + 'x' : '--'} · Цена 1ч: ${fmtPct(sparkChg1h)}`,
          `⚠️ Все още НЕ Е entry - следи за развитие`,
        ];
        batch.push(flowWarmingLines.join('\n'));
        // Лека diagnostic telemetry бройка (виж discussion-а - колко често
        // реално прекосява прага FLOW WARMING, особено за major монети) -
        // СЪЩИЯ гейт като самото известие (flowWarmingFired, hysteresis-
        // гейтнат edge-trigger), не пресмята нищо допълнително, нула нови
        // мрежови заявки. Собствен try/catch - грешка тук не бива да спира
        // самото известие по-горе (вече е в batch-а).
        if (env.ALERT_STATE) {
          try {
            const flowWarmingEventRecord = {
              symbol: pos.symbol, direction: flowWarmingDirection, tier: flowWarmingTier,
              score: flowWarmingMaxScore, oiDelta15m: sparkOiDelta15m, takerDelta15m,
              volRatio: sparkVolRatio, chg1h: sparkChg1h, coinTier: getSparkCoinTier(symbolNoUsdt),
              // Цената от СЪЩИЯ market snapshot (последната затворена 5м свещ,
              // виж `price` в scanSymbolSignals), вече изчислена - нула нови
              // мрежови заявки. Валидирана (краен, положителен number) - при
              // невалидна стойност пазим null, НЕ блокираме известието по-горе
              // (то вече е в batch-а, независимо от тази проверка). За бъдеща
              // FLOW WARMING -> SETUP -> ARMED -> ENTRY съпоставка (lead time
              // + % движение на цената) - виж discussion-а.
              price: (Number.isFinite(price) && price > 0) ? price : null,
              at: Date.now(),
            };
            await env.ALERT_STATE.put(`flowwarmingevent:${pos.symbol}:${flowWarmingEventRecord.at}`, JSON.stringify(flowWarmingEventRecord));
          } catch (e) { console.error(`FLOW WARMING event telemetry write error: ${e.message}`); }
        }
      }
      // TRAP (IDEA 01, виж calcTrapScore по-горе) - изцяло отделно известие,
      // огледално на SPARK/FLOW WARMING. ИЗРИЧНО НЕ Е entry сигнал (виж
      // предупредителния ред по-долу) - само ранно предупреждение за
      // потенциален капан (sweep + reclaim + CVD поглъщане на противоположния
      // агресивен поток) - потвърждаването/невалидирането му идва от
      // следващото реално движение, не от самия TRAP сигнал.
      if (trapFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const fmtPct = v => v == null ? '--' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
        const trapLines = [
          `${TRAP_LABELS[trapTier]} ${symbolNoUsdt} ${trapDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `TRAP SCORE: ${trapMaxScore}/4`,
          `OI: ${fmtPct(oiDeltaPct)} · CVD (taker) 5м: ${fmtPct(takerDelta5m)}`,
          `⚠️ САМО ранно предупреждение - НЕ Е entry сигнал, изчакай потвърждение`,
        ];
        batch.push(trapLines.join('\n'));
      }
      // RELOAD (IDEA 06, виж calcSecondImpulseTrigger по-горе) - изцяло
      // отделно известие. За разлика от SPARK/FLOW WARMING/TRAP, това е
      // реален, независим сигнал за ВТОРИ вход (не DCA, не просто watch) -
      // IMPULSE MEMORY (state.reloadWindow) вече е потвърдила контролиран
      // pullback + reclaim + обем + CVD преди да гръмне.
      if (reloadFired) {
        const symbolNoUsdt = pos.symbol.replace('USDT', '');
        const reloadLines = [
          `🔁 RELOAD ${symbolNoUsdt} ${reloadDirection === 'long' ? '▲ LONG' : '▼ SHORT'}`,
          `Втори вход след контролиран pullback (IMPULSE MEMORY)`,
        ];
        if (price != null) reloadLines.push(`Цена: ${formatPrice(price)} USD`);
        reloadLines.push(`⚠️ Провери графиката преди вход - независим сигнал, не DCA`);
        batch.push(reloadLines.join('\n'));
      }
    } catch (e) { console.error(`Signal scan error for ${pos.symbol}: ${e.message}`); }
  return btcFlowContext;
}

// IDEA 07 - "RELATIVE FLOW" (виж calcRelativeFlow по-горе) - BTC трябва да се
// обработи ПРЕДИ останалите (резултатът му се преизползва от тях в СЪЩИЯ тик,
// виж processWatchlistSymbol по-горе) - затова винаги първо, последователно,
// сам. Останалите символи вече НЕ са задължени да чакат един друг (единствената
// реална зависимост беше BTC), затова се обработват паралелно на партиди -
// виж SYMBOL_CHUNK_SIZE по-долу защо партиди, не всички наведнъж.
const MARKET_BREADTH_KV_KEY = 'market:breadth';
async function checkMarketSignals(env, watchlist = WATCHLIST, btcFlowContextOverride = null) {
  let btcFlowContext = btcFlowContextOverride || { hasHardFactor: false, direction: 'long', oiDelta15m: null, volRatio: null };
  const btcPos = watchlist.find((p) => p.symbol === 'BTCUSDT');
  const restPositions = btcPos ? watchlist.filter((p) => p.symbol !== 'BTCUSDT') : watchlist;
  // MARKET BREADTH - само за CORE watchlist-а (не DISCOVERY pool-а, виж
  // runDiscoveryFullAnalysis call site-а по-долу - различен, по-малък и
  // по-нестабилен набор символи, "пазарно-широк" контекст няма смисъл там).
  // marketBreadthContext е от ПРЕДХОДНИЯ цикъл (1 тик лаг, виж discussion-а
  // при buildMarketBreadthLine по-горе); breadthAccumulator се пълни СЕГА и
  // се записва след края на целия watchlist loop по-долу.
  const isCoreWatchlist = watchlist === WATCHLIST;
  let marketBreadthContext = null;
  if (isCoreWatchlist && env.ALERT_STATE) {
    try {
      const raw = await env.ALERT_STATE.get(MARKET_BREADTH_KV_KEY);
      if (raw) marketBreadthContext = JSON.parse(raw);
    } catch (e) { marketBreadthContext = null; }
  }
  const breadthAccumulator = isCoreWatchlist ? { total: 0, baseCount: 0, distributionCount: 0, oiIncreasingCount: 0, oiDecreasingCount: 0 } : null;
  // batch - локален за ТОВА извикване на checkMarketSignals (НЕ module-scope),
  // защото runDiscoveryFullAnalysis вика checkMarketSignals ВТОРИ път (за
  // pool watchlist-а) паралелно на този основен извикване (виж Promise.all в
  // scheduled()) - споделен масив би разбъркал известията на двете отделни
  // извиквания. Виж flushWhatsAppBatch по-горе защо изобщо батчваме.
  const batch = [];
  // capitulationBudget - споделен с batch (виж бележката по-горе защо batch е
  // локален, не module-scope) - лимитира пълните CAPITULATION известия на ТОЗИ
  // tick до CAPITULATION_ALERT_MAX_PER_TICK; остатъкът отива в overflow и се
  // сумира в едно известие по-долу вместо да залее WhatsApp опашката.
  const capitulationBudget = { count: 0, overflow: [] };
  if (btcPos) {
    btcFlowContext = await processWatchlistSymbol(env, btcPos, btcFlowContext, batch, capitulationBudget, breadthAccumulator, marketBreadthContext);
  }
  // SYMBOL_CHUNK_SIZE - предпазливо избран (виж discussion-а) - паралелизира
  // символите на малки партиди вместо "всички наведнъж", за да не претовари
  // env.RELAY_URL с рязък burst от конкурентни заявки (всеки символ прави ~12
  // fetch-а към релея в 2 вълни). Може да се вдигне по-късно след наблюдение.
  const SYMBOL_CHUNK_SIZE = 6;
  for (let i = 0; i < restPositions.length; i += SYMBOL_CHUNK_SIZE) {
    const chunk = restPositions.slice(i, i + SYMBOL_CHUNK_SIZE);
    await Promise.all(chunk.map((pos) => processWatchlistSymbol(env, pos, btcFlowContext, batch, capitulationBudget, breadthAccumulator, marketBreadthContext)));
  }
  if (capitulationBudget.overflow.length > 0) {
    batch.push([
      `💥🔵 CAPITULATION: още ${capitulationBudget.overflow.length} сигнала този тик`,
      capitulationBudget.overflow.join(', '),
      `⚠️ Лимит ${CAPITULATION_ALERT_MAX_PER_TICK} пълни известия/тик (претоварна защита) - виж логове за детайли`,
    ].join('\n'));
  }
  // MARKET BREADTH - запис на ТОЗИ цикъл след края на целия watchlist loop,
  // прочита се от СЛЕДВАЩИЯ цикъл (виж marketBreadthContext по-горе).
  if (breadthAccumulator && env.ALERT_STATE) {
    await env.ALERT_STATE.put(MARKET_BREADTH_KV_KEY, JSON.stringify({ ...breadthAccumulator, at: Date.now() }));
  }
  await flushWhatsAppBatch(env, batch);
}

// ---- Macro SQUEEZE следене (извиква се от scheduled()) ---------------------
// Вариант 2 от предложението "ПРЕДЛОЖЕНИЯ ЗА СЛЕДВАЩА АКТУАЛИЗАЦИЯ" (Priority 1,
// FINAL STATE ENGINE) - Scanner UI (calcSignal() в signal-logic.js) и Worker-ът
// мерят фундаментално различни неща (macro/funding-базирано срещу candle-
// детектори + SIGNAL_WEIGHTS), затова пълно обединяване в единна логика не е
// прост рефакторинг (виж PR #56). Вместо да пипаме съществуващите детектори/
// SIGNAL_WEIGHTS/SIGNAL_FAMILY_MAX/cooldown-и, Worker-ът получава ТОЧНО СЪЩАТА
// SQUEEZE проверка като Scanner UI-то (funding rate + балансирани Long/Short
// позиции), напълно отделна и независима от съществуващия LONG/SHORT поток -
// собствен KV state ключ (macrosqueeze:SYMBOL, не sigstate:SYMBOL), собствен
// cooldown, собствено WhatsApp известие. НЕ участва в MIN_NOTIFY_SCORE/
// newFired/longScore/shortScore на checkMarketSignals по-горе.
const MACRO_SQUEEZE_FUNDING_MIN = 0.06; // същия праг като calcSignal() в signal-logic.js:570
const MACRO_SQUEEZE_BALANCE_MAX_DEV = 15; // |longPct-50| < 15, същия праг
// Funding rate се обновява на Binance на всеки 8ч, а не при всеки 5-мин cron
// тик - 4ч cooldown е достатъчен да не спамва многократно, докато условието
// остане вярно между две funding обновявания.
const MACRO_SQUEEZE_COOLDOWN_MIN = 240;

function macroSqueezeCanFire(state) {
  const s = state.macroSqueezeCooldown;
  if (!s) return true;
  return (Date.now() - s.at) >= MACRO_SQUEEZE_COOLDOWN_MIN * 60000;
}
function markMacroSqueezeFired(state) {
  state.macroSqueezeCooldown = { at: Date.now() };
}
async function loadMacroSqueezeState(env, symbol) {
  if (!env.ALERT_STATE) return {};
  const raw = await env.ALERT_STATE.get(`macrosqueeze:${symbol}`);
  return raw ? JSON.parse(raw) : {};
}
async function saveMacroSqueezeState(env, symbol, state) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(`macrosqueeze:${symbol}`, JSON.stringify(state));
}

async function checkMacroSqueeze(env, watchlist = WATCHLIST) {
  for (const pos of watchlist) {
    try {
      const [funding, longShort] = await Promise.all([
        fetchFundingWorker(env, pos.symbol),
        fetchLongShortWorker(env, pos.symbol),
      ]);
      if (funding == null || !longShort) continue;
      const longPct = parseFloat(longShort.longPct);
      const isSqueeze = funding > MACRO_SQUEEZE_FUNDING_MIN && Math.abs(longPct - 50) < MACRO_SQUEEZE_BALANCE_MAX_DEV;
      if (!isSqueeze) continue;
      const state = await loadMacroSqueezeState(env, pos.symbol);
      if (!macroSqueezeCanFire(state)) continue;
      const symbolNoUsdt = pos.symbol.replace('USDT', '');
      const lines = [
        '🟡 SQUEEZE',
        symbolNoUsdt,
        `⚡ Funding: ${funding.toFixed(4)}%`,
        `⚖️ Long/Short: ${longShort.longPct}% / ${longShort.shortPct}%`,
        '──────────',
        'Натрупване/напрежение (екстремен funding + балансирани позиции), без ясна LONG/SHORT посока още',
      ];
      await sendWhatsApp(env, lines.join('\n'));
      markMacroSqueezeFired(state);
      await saveMacroSqueezeState(env, pos.symbol, state);
    } catch (e) { console.error(`Macro squeeze check error for ${pos.symbol}: ${e.message}`); }
  }
}

// ---- DCA ниво следене (извиква се от scheduled()) --------------------------
async function checkDcaLevels(env, watchlist = WATCHLIST) {
  for (const pos of watchlist) {
    if (!pos.entryPrice || !pos.side) continue;
    try {
      const r = await fetchWithTimeout(`${env.RELAY_URL}/ticker?symbol=${pos.symbol}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
      const d = await r.json();
      const price = parseFloat(d.price);
      if (!price) continue;
      const symbolNoUsdt = pos.symbol.replace('USDT','');
      const steps = calcDCALevels(pos.entryPrice, pos.side, symbolNoUsdt);
      for (const step of steps) {
        if (step.step === 0) continue; // ВХОД е референтна точка, не тригер
        const crossed = pos.side === 'long' ? price <= step.levelPrice : price >= step.levelPrice;
        if (!crossed) continue;
        const kvKey = `dca:${pos.symbol}:${step.step}`;
        const last = env.ALERT_STATE ? await env.ALERT_STATE.get(kvKey) : null;
        if (last && (Date.now() - parseInt(last, 10)) < DCA_ALERT_COOLDOWN_MS) continue;
        const dirLabel = pos.side === 'long' ? 'LONG' : 'SHORT';
        await sendWhatsApp(env, `📉 ${symbolNoUsdt} (${dirLabel}) достигна ${step.label}\nЦена: ${formatPrice(price)} USD\nНиво: ${formatPrice(step.levelPrice)} USD\nСредна цена след ниво: ${formatPrice(step.avgPrice)} USD`);
        if (env.ALERT_STATE) await env.ALERT_STATE.put(kvKey, String(Date.now()));
      }
    } catch (e) { console.error(`DCA check error for ${pos.symbol}: ${e.message}`); }
  }
}

// Класифицира реакция на ЕДНА (последната затворена) 15м свещ спрямо
// зададена ръчна зона [levelLow, levelHigh] - виж бележката при
// PRICE_LEVELS_WATCHLIST по-горе за пълния контекст на 'reclaim'/'rejection'.
function calcLevelReaction(candle, levelLow, levelHigh) {
  if (!candle || levelLow == null || levelHigh == null) return 'none';
  if (candle.close > levelHigh) return 'reclaim';
  if (candle.high >= levelLow && candle.close < levelLow) return 'rejection';
  return 'none';
}

// Чете последно записаното PRICE LEVEL състояние от KV. Поддържа и стария
// формат (`reaction:openTime`, plain string) за backward-compat веднага след
// deploy - връща само reaction частта, timestamp-ът не участва в dedup-а.
function parsePriceLevelState(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.reaction === 'string') return parsed.reaction;
  } catch (e) { /* стар формат - "reaction:openTime" plain string */ }
  const legacyMatch = /^(reclaim|rejection)/.exec(raw);
  return legacyMatch ? legacyMatch[1] : null;
}

// State-transition dedup (НЕ cooldown) - известие само при РЕАЛНА смяна на
// състоянието спрямо последно записаното, независимо колко свещи е траяло:
// NEUTRAL/REJECTION -> RECLAIM = SEND, RECLAIM -> RECLAIM = NO SEND,
// RECLAIM -> REJECTION = SEND, REJECTION -> REJECTION = NO SEND,
// REJECTION -> RECLAIM = SEND. Cooldown умишлено не се ползва - той само би
// скрил проблема и след изтичането му непроменено състояние пак би пратило.
function shouldNotifyPriceLevel(lastReaction, reaction) {
  return lastReaction !== reaction;
}

// ---- Ръчни ценови нива следене (извиква се от scheduled()) -----------------
// Worker-only (огледално на checkDcaLevels по-горе - собствен KV namespace
// `pricelevel:`, НЕ споделя `sigstate:` с scanSymbolSignals, за да няма race
// condition между двете паралелни ctx.waitUntil извиквания в scheduled()).
async function checkPriceLevels(env, watchlist = PRICE_LEVELS_WATCHLIST) {
  for (const lvl of watchlist) {
    try {
      const k15 = await fetchKlinesWorker(env, lvl.symbol, '15m', 3);
      const c15 = klinesToCandles(k15);
      const c15Closed = c15.slice(0, -1);
      if (!c15Closed.length) continue;
      const lastClosed = c15Closed[c15Closed.length - 1];
      const reaction = calcLevelReaction(lastClosed, lvl.levelLow, lvl.levelHigh);
      if (reaction === 'none') continue;
      const kvKey = `pricelevel:${lvl.symbol}:${lvl.levelLow}`;
      const stored = env.ALERT_STATE ? await env.ALERT_STATE.get(kvKey) : null;
      const lastReaction = parsePriceLevelState(stored);
      if (!shouldNotifyPriceLevel(lastReaction, reaction)) continue; // същото състояние - вече известено
      const symbolNoUsdt = lvl.symbol.replace('USDT', '');
      const label = lvl.label || 'зона';
      const zoneStr = `${formatPrice(lvl.levelLow)}–${formatPrice(lvl.levelHigh)} USD`;
      const lines = reaction === 'reclaim'
        ? [`🟩 RECLAIM ${symbolNoUsdt}`, `15м свещ затвори НАД ${label} (${zoneStr})`, `Close: ${formatPrice(lastClosed.close)} USD`]
        : [`🟥 REJECTION ${symbolNoUsdt}`, `Цената тества ${label} (${zoneStr}), но 15м свещ затвори обратно под нея`, `Close: ${formatPrice(lastClosed.close)} USD`];
      await sendWhatsApp(env, lines.join('\n'));
      // timestamp-ът (openTime на свещта) се пази само за бъдещ анализ - не
      // участва в dedup решението (виж shouldNotifyPriceLevel по-горе).
      if (env.ALERT_STATE) await env.ALERT_STATE.put(kvKey, JSON.stringify({ reaction, at: lastClosed.openTime }));
    } catch (e) { console.error(`Price level check error for ${lvl.symbol}: ${e.message}`); }
  }
}

// ---- DISCOVERY RADAR (Stage B) - чисти scoring функции ---------------------
// Архитектура (обсъдена в чата, не тук): отделен, ВРЕМЕНЕН pre-filter слой
// преди CORE WATCHLIST - сканира целия пазар евтино (relay bulk /ticker24hr,
// виж Stage A), намира до 6 кандидата с необичайна/ускоряваща се активност,
// и само за тях пуска пълния (скъп) анализ (scanSymbolSignals/checkMarketSignals
// - непроменени). CORE WATCHLIST, ENTRY ENGINE и всички съществуващи прагове
// НЕ се пипат тук. Тая секция е Stage B: САМО чисти функции, БЕЗ wiring в
// scheduled() - снемане на bulk данни, KV persistence и cron интеграция идват
// в следващи Stages (C+).
//
// Договорка за реда на извикване (виж пълния конвейер в Stage C):
//   1. metrics     = calcDiscoverySnapshotMetrics(prevSnapshot, currSnapshot)
//   2. activity    = calcDiscoveryActivityScore(metrics, oldBaseline)   <- oldBaseline е ПРЕДИ тоя tick
//   3. direction   = calcDiscoveryDirection(metrics)
//   4. confidence  = calcDiscoveryConfidence(metrics, oldBaseline, direction)
//   5. newBaseline = updateDiscoveryBaseline(oldBaseline, metrics, direction) <- пази се за следващия tick
//
// v1 умишлено НЕ ползва funding/premiumIndex (виж чата - orязан scope) и
// умишлено няма "финални" калибрирани прагове - константите по-долу са
// начална точка за калибрация след реална telemetry, не постоянни стойности.
const DISCOVERY_BASELINE_EMA_ALPHA = 0.3; // тежест на новия tick в rolling средната на монетата
const DISCOVERY_MIN_BASELINE_TICKS = 3; // под толкова тикове baseline-ът се счита за "все още узряващ"
const DISCOVERY_ACTIVITY_MAX_SCORE = 5;

// Сурови delta метрики между ДВА последователни bulk /ticker24hr snapshot-а
// за ЕДНА монета. Нищо стателно, нищо мрежово - чисто аритметика. curr.high/
// curr.low са rolling 24ч стойности (не "интервален" high/low), затова
// newHigh/newLow тук значат "точно в тоя snapshot е зададен НОВ 24ч екстремум"
// - директен, чист сигнал за "накъде точно сега", без нужда от допълнителни
// заявки за истински интервален range.
function calcDiscoverySnapshotMetrics(prev, curr) {
  if (!prev || !curr) return null;
  const volumeDelta = curr.quoteVolume - prev.quoteVolume;
  const countDelta = curr.count - prev.count;
  const priceDeltaPct = prev.price > 0 ? ((curr.price - prev.price) / prev.price) * 100 : 0;
  const rangePct = curr.price > 0 ? ((curr.high - curr.low) / curr.price) * 100 : 0;
  const newHigh = curr.high > prev.high;
  const newLow = curr.low < prev.low;
  return { volumeDelta, countDelta, priceDeltaPct, rangePct, newHigh, newLow };
}

// Пази rolling (EMA) собствена база на монетата - volumeRatio/countRatio се
// смятат СПРЯМО СОБСТВЕНАТА история на монетата, никога спрямо други монети
// (малка монета никога не може честно да се сравнява по абсолютен обем с
// BTC). Извиква се СЛЕД score/direction/confidence за тоя tick (виж
// договорката по-горе) - връща НОВИЯ baseline за следващия tick, не мутира
// подадения.
function updateDiscoveryBaseline(baseline, metrics, direction) {
  const b = baseline || {
    ticks: 0, avgVolumeDelta: 0, avgCountDelta: 0, avgRangePct: 0,
    lastVolumeDelta: null, lastRangePct: null, prevRangePct: null, lastDirection: null,
  };
  if (!metrics) return b;
  const volumeDeltaClamped = Math.max(0, metrics.volumeDelta);
  const countDeltaClamped = Math.max(0, metrics.countDelta);
  const alpha = b.ticks === 0 ? 1 : DISCOVERY_BASELINE_EMA_ALPHA; // първи tick - директно сядане, не EMA
  return {
    ticks: b.ticks + 1,
    avgVolumeDelta: b.avgVolumeDelta + alpha * (volumeDeltaClamped - b.avgVolumeDelta),
    avgCountDelta: b.avgCountDelta + alpha * (countDeltaClamped - b.avgCountDelta),
    avgRangePct: b.avgRangePct + alpha * (metrics.rangePct - b.avgRangePct),
    lastVolumeDelta: volumeDeltaClamped,
    prevRangePct: b.lastRangePct,
    lastRangePct: metrics.rangePct,
    lastDirection: direction,
  };
}

// DISCOVERY ACTIVITY SCORE - "колко необичайна/ускоряваща се е активността",
// НЕ посока. volumeRatio/countRatio = тоя tick спрямо СОБСТВЕНАТА rolling
// средна (null, ако baseline-ът още няма история). acceleration = тоя tick
// delta-та е по-голяма от ПРЕДИШНАТА delta (втора производна - истинско
// ускорение, не просто "голямо е"). compressionExpansion = диапазонът се е
// свивал (baseline.prevRangePct -> baseline.lastRangePct) и СЕГА се разширява
// (baseline.lastRangePct -> metrics.rangePct) - класическата "coiled spring"
// сигнатура.
function calcDiscoveryActivityScore(metrics, baseline) {
  if (!metrics) {
    return {
      score: 0, acceleration: false, compressionExpansion: false,
      wasCompressing: false, nowExpanding: false, volumeRatio: null, countRatio: null,
    };
  }
  const hasBaseline = !!(baseline && baseline.ticks > 0);
  const volumeRatio = hasBaseline && baseline.avgVolumeDelta > 0
    ? Math.max(0, metrics.volumeDelta) / baseline.avgVolumeDelta : null;
  const countRatio = hasBaseline && baseline.avgCountDelta > 0
    ? Math.max(0, metrics.countDelta) / baseline.avgCountDelta : null;
  const acceleration = !!(hasBaseline && baseline.lastVolumeDelta != null && baseline.lastVolumeDelta > 0
    && metrics.volumeDelta > baseline.lastVolumeDelta);
  // Разбити на отделни полета (не само крайния compressionExpansion boolean) -
  // telemetry-то трябва да пази СУРОВИТЕ trigger metrics, за да можем после да
  // разберем ЗАЩО дадена монета е получила дадения score, не само колко е бил.
  const wasCompressing = !!(hasBaseline && baseline.lastRangePct != null && baseline.prevRangePct != null
    && baseline.lastRangePct < baseline.prevRangePct);
  const nowExpanding = !!(hasBaseline && baseline.lastRangePct != null && metrics.rangePct > baseline.lastRangePct);
  const compressionExpansion = wasCompressing && nowExpanding;

  let score = 0;
  if (volumeRatio != null) score += Math.min(2, volumeRatio);
  if (countRatio != null) score += Math.min(1, countRatio * 0.5);
  if (acceleration) score += 1;
  if (compressionExpansion) score += 1;
  score = Math.min(DISCOVERY_ACTIVITY_MAX_SCORE, score);

  return { score, acceleration, compressionExpansion, wasCompressing, nowExpanding, volumeRatio, countRatio };
}

// DISCOVERY DIRECTION - LONG/SHORT/NEUTRAL. Умишлено НЕ от priceChangePercent
// сам по себе си - изисква посоката на цената в СЪЩИЯ прозорец да СЪВПАДА с
// коя страна на диапазона се е разширила (нов high при качване, нов low при
// падане). Ако не съвпадат (или няма ясен нов екстремум) -> NEUTRAL, валидна
// класификация сама по себе си (BUILD-UP без ясна посока още).
function calcDiscoveryDirection(metrics) {
  if (!metrics) return 'neutral';
  const priceUp = metrics.priceDeltaPct > 0;
  const priceDown = metrics.priceDeltaPct < 0;
  if (priceUp && metrics.newHigh && !metrics.newLow) return 'long';
  if (priceDown && metrics.newLow && !metrics.newHigh) return 'short';
  return 'neutral';
}

// DISCOVERY CONFIDENCE (0-1) - колко убедителна е класификацията, НЕЗАВИСИМО
// от Activity Score. v1 умишлено БЕЗ funding модификатор (виж чата - orязан
// scope, funding идва по-късно като допълнение). Фактори: (а) достатъчно
// история за да имаме доверие в baseline-а, (б) посоката е ясна (не neutral),
// (в) наказание, ако посоката точно СЕГА се е обърнала спрямо предишния
// snapshot (флип-флоп = ниско доверие дори при висок Activity).
function calcDiscoveryConfidence(metrics, baseline, direction) {
  if (!metrics) return 0;
  let confidence = 0;
  const hasEnoughHistory = !!(baseline && baseline.ticks >= DISCOVERY_MIN_BASELINE_TICKS);
  if (hasEnoughHistory) confidence += 0.4;
  if (direction !== 'neutral') confidence += 0.3;
  const priorDirection = baseline ? baseline.lastDirection : null;
  const flipped = !!(priorDirection && direction !== 'neutral' && priorDirection !== 'neutral' && priorDirection !== direction);
  if (flipped) confidence -= 0.3;
  return Math.max(0, Math.min(1, confidence));
}

// ---- DISCOVERY RADAR (Stage C) - bulk fetch + 15-мин gate + persistence ---
// Свързва Stage B чистите функции с реални данни: relay bulk /ticker24hr
// (Stage A - целия пазар в 1 заявка) + KV persistence на snapshot/baseline
// състоянието на монета. Пуска се на ВСЕКИ CORE cron tick (5 мин), но
// вътрешно е no-op освен на всеки ~3-ти тик (DISCOVERY_RADAR_INTERVAL_MIN) -
// същия KV-timestamp gate патерн като HYSTERESIS_COOLDOWN_MIN/
// VAHVAL_REARM_COOLDOWN_MIN. Все още БЕЗ pool ranking/eviction (Stage D) и
// БЕЗ FULL ANALYSIS wiring (Stage E) - тук само сканираме и пазим score-овете.
const DISCOVERY_RADAR_INTERVAL_MIN = 15; // v1 начална точка - виж чата (5м прекалено шумно за rolling 24ч delta, 30м прекалено бавно)

async function fetchMarketWideTicker24hrWorker(env) {
  const r = await fetchWithTimeout(`${env.RELAY_URL}/ticker24hr?token=${encodeURIComponent(env.RELAY_TOKEN)}`);
  if (!r.ok) throw new Error(`bulk /ticker24hr HTTP ${r.status}`);
  return await r.json();
}

// Филтрира bulk отговора до DISCOVERY "вселената": само USDT-M perpetual (без
// quarterly/delivery контракти, разпознаваеми по "_" в символа), без монетите
// вече в CORE WATCHLIST (те си имат пълно 24/7 покритие - DISCOVERY е само за
// ОСТАНАЛИЯ пазар). Пропуска редове с невалидни/липсващи числови полета, без
// throw.
function filterDiscoveryUniverse(bulkTicker, coreSymbols) {
  const coreSet = new Set(coreSymbols);
  const bySymbol = {};
  if (!Array.isArray(bulkTicker)) return bySymbol;
  for (const t of bulkTicker) {
    if (!t || typeof t.symbol !== 'string') continue;
    if (!t.symbol.endsWith('USDT') || t.symbol.includes('_')) continue;
    if (coreSet.has(t.symbol)) continue;
    const price = parseFloat(t.lastPrice);
    const quoteVolume = parseFloat(t.quoteVolume);
    const count = parseFloat(t.count);
    const high = parseFloat(t.highPrice);
    const low = parseFloat(t.lowPrice);
    if (![price, quoteVolume, count, high, low].every(Number.isFinite)) continue;
    bySymbol[t.symbol] = { price, quoteVolume, count, high, low };
  }
  return bySymbol;
}

// Чиста функция: открива символи, присъстващи в текущия universe snapshot, но
// отсъстващи в предишния (~DISCOVERY_RADAR_INTERVAL_MIN мин по-рано) - т.е.
// нов listing на борсата. isFirstSnapshot пази от фалшив "всичко е ново" flood
// при самия първи tick (когато изобщо няма предишен snapshot). maxFlood пази
// от временен glitch на борсата/relay (масово изчезване+връщане на символи в
// bulk отговора не би трябвало да се третира като истински listing бум).
function detectNewDiscoveryListings(prevBySymbol, currBySymbol, isFirstSnapshot, maxFlood = 10) {
  if (isFirstSnapshot) return [];
  const prevSet = new Set(Object.keys(prevBySymbol || {}));
  const newSymbols = Object.keys(currBySymbol || {}).filter((s) => !prevSet.has(s));
  if (newSymbols.length > maxFlood) return [];
  return newSymbols;
}

// Чиста функция: форматира WhatsApp известие за новооткрити listing-и. null
// при празен списък (без известие).
function buildNewListingMessage(newSymbols, currBySymbol) {
  if (!newSymbols.length) return null;
  const lines = ['🆕 НОВ LISTING ОТКРИТ'];
  for (const symbol of newSymbols) {
    const price = currBySymbol[symbol]?.price;
    const priceStr = Number.isFinite(price) ? price : '--';
    lines.push(`${symbol} - цена ${priceStr}`);
  }
  return lines.join('\n');
}

// Гейтнато обновяване (извиква се от scheduled() на всеки CORE тик, но реално
// работи само на ~DISCOVERY_RADAR_INTERVAL_MIN мин). Собствени KV ключове
// (discoverysnapshot/discoverybaseline/discoveryscores) - не споделя нищо със
// sigstate:/pricelevel:/macrosqueeze:, за да няма race condition. Собствен
// try/catch на най-горно ниво - грешка тук (напр. relay недостъпен) не бива
// да чупи error видимостта на другите, вече работещи проверки в Promise.all.
async function updateDiscoverySnapshotState(env, watchlist = WATCHLIST) {
  try {
    if (!env.ALERT_STATE || !env.RELAY_URL) return;
    const rawState = await env.ALERT_STATE.get('discoverysnapshot');
    const state = rawState ? JSON.parse(rawState) : { at: 0, bySymbol: {} };
    const now = Date.now();
    if (now - state.at < DISCOVERY_RADAR_INTERVAL_MIN * 60000) return; // още не е време

    const bulk = await fetchMarketWideTicker24hrWorker(env);
    const coreSymbols = watchlist.map((w) => w.symbol);
    const currBySymbol = filterDiscoveryUniverse(bulk, coreSymbols);

    const newListings = detectNewDiscoveryListings(state.bySymbol, currBySymbol, state.at === 0);
    const newListingMessage = buildNewListingMessage(newListings, currBySymbol);
    if (newListingMessage) await sendWhatsApp(env, newListingMessage);

    const rawBaseline = await env.ALERT_STATE.get('discoverybaseline');
    const baselines = rawBaseline ? JSON.parse(rawBaseline) : {};

    const newBaselines = {};
    const newScores = {};
    for (const [symbol, curr] of Object.entries(currBySymbol)) {
      const prev = state.bySymbol[symbol];
      const metrics = calcDiscoverySnapshotMetrics(prev, curr);
      const oldBaseline = baselines[symbol] || null;
      const direction = calcDiscoveryDirection(metrics);
      if (metrics) {
        const activity = calcDiscoveryActivityScore(metrics, oldBaseline);
        const confidence = calcDiscoveryConfidence(metrics, oldBaseline, direction);
        newScores[symbol] = {
          score: activity.score, acceleration: activity.acceleration, compressionExpansion: activity.compressionExpansion,
          wasCompressing: activity.wasCompressing, nowExpanding: activity.nowExpanding,
          volumeRatio: activity.volumeRatio, countRatio: activity.countRatio,
          direction, confidence, price: curr.price, at: now,
        };
      }
      newBaselines[symbol] = updateDiscoveryBaseline(oldBaseline, metrics, direction);
    }

    await env.ALERT_STATE.put('discoverysnapshot', JSON.stringify({ at: now, bySymbol: currBySymbol }));
    await env.ALERT_STATE.put('discoverybaseline', JSON.stringify(newBaselines));
    await env.ALERT_STATE.put('discoveryscores', JSON.stringify(newScores));

    // FIRST QUALIFYING WAKE-UP (Етап 2, виж updateDiscoveryWakeups по-горе) -
    // ФАЗА A, ПРЕДИ pool ъпдейта - за да може computeDiscoveryPoolUpdate да
    // знае (през wakeupBySymbol) кои от днешните нови pool кандидати вече имат
    // по-ранно "будене", и да стампира immutable снимката му. null при грешка
    // (виж коментара в updateDiscoveryWakeups) - {} подадено на pool-а,
    // финализацията по-долу се прескача изцяло, за да не презапише
    // discoverywakeupactive с грешни данни.
    const wakeupActiveAfterPhaseA = await updateDiscoveryWakeups(env, newScores, now);

    // Pool-ъпдейтът тръгва СЛЕД като score-овете вече са трайно записани по-горе
    // (дори ако тук долу гръмне нещо, score-овете за тоя tick не се губят) - и
    // само когато реално е имало нов radar tick (не на всеки 5-мин CORE tick),
    // за да не брои weakTicks/TTL по-често от истинския ~15-мин radar interval.
    const { newPool } = await updateDiscoveryPool(env, newScores, now, wakeupActiveAfterPhaseA || {});

    // ФАЗА B, СЛЕД pool ъпдейта - затваря wake-up наблюденията, промотирани в
    // pool-а тоя тик (discovery_promoted), и пише финалния discoverywakeupactive.
    // Прескача се изцяло, ако Фаза A е гръмнала (wakeupActiveAfterPhaseA===null) -
    // виж бележката по-горе.
    if (wakeupActiveAfterPhaseA) {
      await finalizeDiscoveryWakeupPromotions(env, wakeupActiveAfterPhaseA, newPool || [], now);
    }
  } catch (e) { console.error(`DISCOVERY RADAR snapshot update error: ${e.message}`); }
}

// ---- DISCOVERY RADAR (Stage D) - pool ranking/eviction ---------------------
// Управлява DISCOVERY_POOL (макс. DISCOVERY_POOL_MAX_SIZE монети): ranking по
// Activity Score (не "първите намерени"), TTL + weak-score eviction, и твърда
// защита - монета с активно ENTRY ENGINE състояние (SETUP или ARMED, виж
// sigstate:{symbol}) НЕ може да отпадне нито от TTL, нито от слаб score, нито
// от ranking displacement. FULL ANALYSIS (Stage E, виж runDiscoveryFullAnalysis
// по-долу) Е wire-нат в scheduled() - pool членовете РЕАЛНО минават през
// пълната SETUP/ARMED/ENTRY верига на всеки CORE tick, защитата тук вече
// активно пази реални, не само синтетични sigstate записи.
const DISCOVERY_POOL_MAX_SIZE = 5; // намалено от 6 - по-фокусиран pool върху най-силните кандидати
const DISCOVERY_POOL_TTL_MS = 48 * 3600000; // 48ч - начална точка (виж чата), не финална
const DISCOVERY_WEAK_SCORE_THRESHOLD = 1; // Activity Score под това ниво се брои "слаб" tick
const DISCOVERY_WEAK_TICK_LIMIT = 4; // толкова ПОРЕДНИ слаби тика (~1ч при 15-мин radar interval) -> eviction

// Твърдата защита - "заключена" монета (активен SETUP или ARMED) никога не
// отпада, независимо от TTL/score/ranking. sigstate е точно това, което
// loadSymbolState(env, symbol) връща (виж по-горе) - state.setup/state.armed
// са обекти при активно състояние, null иначе.
function isDiscoveryPoolMemberLocked(sigstate) {
  return !!(sigstate && (sigstate.setup || sigstate.armed));
}

// Чиста orchestrator функция - взима текущия pool + тазтиковите score-ове +
// кои symbol-и в pool-а са заключени, връща новия pool + списък изгонени (с
// причина). Три отделни, независими начина за напускане на pool-а:
//   - 'ttl_expired'  - изтекъл TTL (само НЕзаключени)
//   - 'weak_score'   - DISCOVERY_WEAK_TICK_LIMIT поредни слаби тика (само НЕзаключени)
//   - 'displaced'    - нов/друг кандидат с по-висок Activity Score е заел
//                      мястото му при ranking-а (само НЕзаключени, и само за
//                      кандидати, които РЕАЛНО вече са били в pool-а - нов
//                      кандидат, който просто не е бил избран тоя tick, не се
//                      брои за "изгонен", защото никога не е влизал)
// Заключените членове ВИНАГИ пазят слота си - остатъчният капацитет
// (maxSize - брой заключени) се конкурира само измежду НЕзаключените
// оцелели + новите кандидати, ранкирани по Activity Score низходящо.
function computeDiscoveryPoolUpdate({ currentPool, scoresBySymbol, lockedSymbols, now, config, wakeupBySymbol = {} }) {
  const isLocked = (symbol) => !!(lockedSymbols && lockedSymbols.has(symbol));

  const ttlSurvivors = [];
  const ttlOrWeakExited = [];
  for (const member of currentPool) {
    const scoreEntry = scoresBySymbol[member.symbol];
    if (isLocked(member.symbol)) {
      ttlSurvivors.push({
        ...member, locked: true,
        lastScore: scoreEntry ? scoreEntry.score : member.lastScore,
        lastDirection: scoreEntry ? scoreEntry.direction : member.lastDirection,
        lastConfidence: scoreEntry ? scoreEntry.confidence : member.lastConfidence,
      });
      continue;
    }
    const isWeakTick = !scoreEntry || scoreEntry.score < config.weakScoreThreshold;
    const refreshed = {
      ...member, locked: false,
      weakTicks: isWeakTick ? (member.weakTicks || 0) + 1 : 0,
      lastScore: scoreEntry ? scoreEntry.score : member.lastScore,
      lastDirection: scoreEntry ? scoreEntry.direction : member.lastDirection,
      lastConfidence: scoreEntry ? scoreEntry.confidence : member.lastConfidence,
    };
    if (now - member.enteredAt >= config.ttlMs) { ttlOrWeakExited.push({ ...refreshed, exitReason: 'ttl_expired' }); continue; }
    if (refreshed.weakTicks >= config.weakTickLimit) { ttlOrWeakExited.push({ ...refreshed, exitReason: 'weak_score' }); continue; }
    ttlSurvivors.push(refreshed);
  }

  const lockedMembers = ttlSurvivors.filter((m) => m.locked);
  const unlockedSurvivors = ttlSurvivors.filter((m) => !m.locked);
  const survivorSymbols = new Set(ttlSurvivors.map((m) => m.symbol));
  // Символ, изгонен ТОЧНО тоя tick (TTL/weak-score), НЕ бива веднага да се
  // третира като "нов кандидат" само защото пак присъства в scoresBySymbol -
  // иначе TTL/weak-score изгонването реално никога не се случва, докато
  // score-ът му е достатъчно добър за ranking-а.
  const justExitedSymbols = new Set(ttlOrWeakExited.map((m) => m.symbol));
  const newCandidates = Object.keys(scoresBySymbol)
    .filter((symbol) => !survivorSymbols.has(symbol) && !isLocked(symbol) && !justExitedSymbols.has(symbol))
    .map((symbol) => ({
      symbol, enteredAt: now, weakTicks: 0, locked: false,
      lastScore: scoresBySymbol[symbol].score, lastDirection: scoresBySymbol[symbol].direction,
      lastConfidence: scoresBySymbol[symbol].confidence,
      // Immutable "снимка" от МОМЕНТА на влизане в pool-а (за разлика от
      // last* по-горе, които се презаписват всеки tick) - DISCOVERY EPISODE
      // TELEMETRY (Stage F) се нуждае от ОРИГИНАЛНАТА цена/score/посока/
      // увереност, не от най-скорошните.
      discoveryPrice: scoresBySymbol[symbol].price, discoveryScore: scoresBySymbol[symbol].score,
      discoveryDirection: scoresBySymbol[symbol].direction, discoveryConfidence: scoresBySymbol[symbol].confidence,
      // FIRST QUALIFYING WAKE-UP (Етап 2, виж updateDiscoveryWakeupState по-долу) -
      // ако символът влиза в pool-а с вече активно wake-up наблюдение, пазим
      // immutable снимка на МОМЕНТА на първото пресичане на qualifying прага
      // (може да е много по-рано от самия pool entry) - wakeupBySymbol вече е
      // изчислен ПРЕДИ тоя tick's updateDiscoveryPool извикване (виж
      // updateDiscoverySnapshotState). null, ако символът няма активно
      // wake-up (влязъл директно в pool-а без засечено "будене").
      wakeupAt: wakeupBySymbol[symbol] ? wakeupBySymbol[symbol].firstQualifyingAt : null,
      wakeupPrice: wakeupBySymbol[symbol] ? wakeupBySymbol[symbol].firstQualifyingPrice : null,
      wakeupScore: wakeupBySymbol[symbol] ? wakeupBySymbol[symbol].initialScore : null,
      wakeupConfidence: wakeupBySymbol[symbol] ? wakeupBySymbol[symbol].confidence : null,
    }));

  const openSlots = Math.max(0, config.maxSize - lockedMembers.length);
  const ranked = [...unlockedSurvivors, ...newCandidates]
    .sort((a, b) => (b.lastScore ?? -Infinity) - (a.lastScore ?? -Infinity));
  // RANK TRACKING (diagnostic-only, не участва в ranking-а самия) - 1-based
  // позиция СЛЕД тазтиковия ranking + предишната позиция (null за нов член),
  // за да виждаме движение #5->#2 и т.н. при периодичния TOP списък.
  const kept = ranked.slice(0, openSlots).map((m, idx) => ({ ...m, prevRank: m.rank ?? null, rank: idx + 1 }));
  const displaced = ranked.slice(openSlots)
    .filter((m) => unlockedSurvivors.includes(m))
    .map((m) => ({ ...m, exitReason: 'displaced' }));

  return { newPool: [...lockedMembers, ...kept], exited: [...ttlOrWeakExited, ...displaced] };
}

// Форматира периодичния TOP списък (виж updateDiscoveryPool по-долу) -
// pool-ът вече Е сортиран по rank (1 = най-висок Activity Score), locked
// членове (виж isDiscoveryPoolMemberLocked - реално активни с wire-натия
// Stage E, не само синтетично тествани) се показват последни, без rank
// movement (не участват в ranking-а).
// trapBySymbol - { symbol: { tier, direction } } снимка от state.trapSnapshot
// (виж scanSymbolSignals) за текущите pool членове - ЧИСТО диагностична
// 🪤 маркировка до монети с активен TRAP WATCH/CONFIRMED В МОМЕНТА на
// снимката. Не участва в ranking/eviction/score по никакъв начин - само
// визуално съпоставя вече съществуващото TRAP известие с TOP списъка.
// lockedDirectionBySymbol - { symbol: 'long'|'short' } РЕАЛНАТА SETUP/ARMED
// посока (от sigstate.armed/setup.direction) САМО за заключените членове -
// за разлика от m.lastDirection (Discovery-ниво calcDiscoveryDirection,
// нарочно строга/рядко извън "neutral"), това е точно посоката, показана в
// самите ARMED/ENTRY известия. НЕзаключените продължават да ползват
// m.lastDirection непроменено - за тях "neutral" си е коректна информация
// (все още няма ясен пробив), не заместваме нищо.
function buildDiscoveryTopListMessage(pool, trapBySymbol = {}, lockedDirectionBySymbol = {}) {
  if (!pool.length) return null;
  const unlockedSorted = pool.filter((m) => !m.locked).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
  // Заключените НЕ се конкурират за слот (виж computeDiscoveryPoolUpdate),
  // затова никога не получават rank/prevRank там - тук само ги подреждаме
  // ПОМЕЖДУ СИ по същата вече съществуваща Activity Score (lastScore, освежава
  // се всеки tick независимо от lock статуса) за показна номерация,
  // продължаваща от незаключените - БЕЗ движение (↑/↓/🆕), защото реда им
  // помежду им не се следи tick-to-tick като при незаключените.
  const lockedSorted = pool.filter((m) => m.locked).sort((a, b) => (b.lastScore ?? -Infinity) - (a.lastScore ?? -Infinity));
  const lines = [`📡 DISCOVERY TOP ${pool.length}`];
  const trapSuffix = (symbol) => {
    const trap = trapBySymbol[symbol];
    if (!trap || (trap.tier !== 'watch' && trap.tier !== 'confirmed')) return '';
    return ` 🪤 TRAP ${trap.direction === 'long' ? '▲' : '▼'}`;
  };
  const dirIcon = (direction) => (direction === 'long' ? '🟢' : direction === 'short' ? '🔴' : '⚪');
  for (const m of unlockedSorted) {
    let movement;
    if (m.prevRank == null) movement = '🆕 нов';
    else if (m.rank < m.prevRank) movement = `↑ от #${m.prevRank}`;
    else if (m.rank > m.prevRank) movement = `↓ от #${m.prevRank}`;
    else movement = '→ без промяна';
    const score = m.lastScore != null ? m.lastScore.toFixed(1) : '--';
    lines.push(`#${m.rank} ${dirIcon(m.lastDirection)} ${m.symbol.replace('USDT', '')} - score ${score} (${movement})${trapSuffix(m.symbol)}`);
  }
  lockedSorted.forEach((m, idx) => {
    const num = unlockedSorted.length + idx + 1;
    const score = m.lastScore != null ? m.lastScore.toFixed(1) : '--';
    const direction = lockedDirectionBySymbol[m.symbol] ?? m.lastDirection;
    lines.push(`#${num} 🔒 ${dirIcon(direction)} ${m.symbol.replace('USDT', '')} - score ${score} (заключен слот - активен SETUP/ARMED)${trapSuffix(m.symbol)}`);
  });
  return lines.join('\n');
}

// Wiring: чете/пише discoverypool в KV, чете sigstate само за текущите (макс.
// DISCOVERY_POOL_MAX_SIZE) pool членове, за да прецени locked статуса им -
// собствен try/catch, за да не завлече вече записаните score-ове по-горе,
// ако тук нещо гръмне.
// wakeupBySymbol (Етап 2, default {} - запазва 100% стария сигнатура/behavior
// за всеки съществуващ caller/тест, който не го подава) - само за immutable
// снимка на новите pool кандидати (виж computeDiscoveryPoolUpdate по-горе),
// не участва в ranking/eviction логиката по никакъв начин.
async function updateDiscoveryPool(env, scoresBySymbol, now = Date.now(), wakeupBySymbol = {}) {
  if (!env.ALERT_STATE) return { newPool: null, exited: [] };
  try {
    const rawPool = await env.ALERT_STATE.get('discoverypool');
    const currentPool = rawPool ? JSON.parse(rawPool) : [];

    const lockedSymbols = new Set();
    const trapBySymbol = {};
    const lockedDirectionBySymbol = {};
    for (const member of currentPool) {
      const sigstate = await loadSymbolState(env, member.symbol);
      if (isDiscoveryPoolMemberLocked(sigstate)) {
        lockedSymbols.add(member.symbol);
        // ARMED е по-напреднал етап от SETUP - предпочитаме посоката му, щом я има.
        const direction = sigstate.armed?.direction ?? sigstate.setup?.direction;
        if (direction) lockedDirectionBySymbol[member.symbol] = direction;
      }
      if (sigstate && sigstate.trapSnapshot) trapBySymbol[member.symbol] = sigstate.trapSnapshot;
    }

    const { newPool, exited } = computeDiscoveryPoolUpdate({
      currentPool, scoresBySymbol, lockedSymbols, now, wakeupBySymbol,
      config: {
        maxSize: DISCOVERY_POOL_MAX_SIZE, ttlMs: DISCOVERY_POOL_TTL_MS,
        weakScoreThreshold: DISCOVERY_WEAK_SCORE_THRESHOLD, weakTickLimit: DISCOVERY_WEAK_TICK_LIMIT,
      },
    });

    await env.ALERT_STATE.put('discoverypool', JSON.stringify(newPool));
    if (exited.length) {
      console.log(`DISCOVERY RADAR pool exits: ${exited.map((e) => `${e.symbol}(${e.exitReason})`).join(', ')}`);
      await markDiscoveryEpisodesExited(env, exited, now);
    }
    // Периодичен TOP списък (виж discussion-а - rank + движение #5->#2 и т.н.)
    // Пуска се само тук, на реалния ~DISCOVERY_RADAR_INTERVAL_MIN gate (НЕ на
    // всеки 5-мин CORE tick) - едно известие на radar tick, не на watchlist tick.
    const topListMessage = buildDiscoveryTopListMessage(newPool, trapBySymbol, lockedDirectionBySymbol);
    if (topListMessage) await sendWhatsApp(env, topListMessage);
    return { newPool, exited };
  } catch (e) { console.error(`DISCOVERY RADAR pool update error: ${e.message}`); return { newPool: null, exited: [] }; }
}

// ---- DISCOVERY RADAR (Stage D.5) - FIRST QUALIFYING WAKE-UP ---------------
// Етап 2 (виж discussion-а "EARLY DISCOVERY -> MARKET INTENT") - открива
// МОМЕНТА, в който символ, ОЩЕ извън DISCOVERY_POOL (Stage D), за ПЪРВИ път
// пресича вече съществуващия DISCOVERY_WEAK_SCORE_THRESHOLD (>=, СЪЩАТА
// граница като "не-слаб" тик в computeDiscoveryPoolUpdate по-горе - БЕЗ нов
// праг). Собствен KV ключ (discoverywakeupactive - един консолидиран обект,
// огледално на discoverypool), собствен try/catch - диагностична грешка тук
// НЕ бива да прекъсва Discovery Radar-а (виж updateDiscoverySnapshotState
// wiring-а по-долу). ЧИСТО observability - нищо по-долу/по-горе не чете тия
// записи обратно, нулево влияние върху SETUP/ARMED/ENTRY/scoring/cooldown.
//
// LOOK-AHEAD BIAS - firstQualifyingAt е РЕАЛНИЯТ Date.now() в момента на тоя
// radar tick (forward-only, никога не се "връща назад"). maxFavorablePct/
// maxAdversePct се смятат САМО от scoresBySymbol[symbol].price (lastPrice,
// семплиран на всеки ~15-мин тик) - НИКОГА от борсовия 24ч high/low (виж
// filterDiscoveryUniverse) - last price би замърсил "наблюдавано от
// wake-up-а насам" с екстремум ОТПРЕДИ firstQualifyingAt. Следствие: тия
// стойности НЕ са intrabar high/low, а дискретни ~15-мин снимки.
//
// Чиста функция - direction-aware % движение спрямо firstQualifyingPrice.
// За 'short' wake-up "favorable" е спад (знакът се обръща). За 'neutral'
// (calcDiscoveryDirection може да върне 'neutral') няма implied посока за
// търговия - третира се по конвенция като 'long' (favorable=нагоре), само
// етикет за агрегация, НЕ предположение за бъдещо движение (виж Уточнение №5).
function calcWakeupMovePct(direction, firstPrice, currentPrice) {
  if (!(firstPrice > 0) || !Number.isFinite(currentPrice)) return null;
  const rawPct = ((currentPrice - firstPrice) / firstPrice) * 100;
  return direction === 'short' ? -rawPct : rawPct;
}

// Чиста reducer функция, огледална на computeDiscoveryPoolUpdate по-горе -
// приема текущия активен wake-up блок + тазтиковите Discovery score-ове,
// връща новия активен блок + списък затворени (ttl_expired/weak_score).
// discovery_promoted затваряне НЕ е тук - изисква newPool-а от
// updateDiscoveryPool, който на тоя етап още не съществува (виж
// closeWakeupsPromotedToPool + wiring-а в updateDiscoverySnapshotState).
function updateDiscoveryWakeupState(activeBySymbol, scoresBySymbol, now, config) {
  const active = { ...(activeBySymbol || {}) };
  const closed = [];
  for (const symbol of Object.keys(active)) {
    const entry = active[symbol];
    const scoreEntry = scoresBySymbol[symbol];
    const qualifies = !!scoreEntry && scoreEntry.score >= config.weakScoreThreshold;
    const updated = { ...entry };
    if (qualifies) {
      updated.weakTicks = 0;
      updated.lastPrice = scoreEntry.price;
      const movePct = calcWakeupMovePct(entry.direction, entry.firstQualifyingPrice, scoreEntry.price);
      if (movePct != null) {
        if (updated.maxFavorablePct == null || movePct > updated.maxFavorablePct) {
          updated.maxFavorablePct = movePct; updated.maxFavorableAt = now;
        }
        if (updated.maxAdversePct == null || movePct < updated.maxAdversePct) {
          updated.maxAdversePct = movePct; updated.maxAdverseAt = now;
        }
      }
    } else {
      updated.weakTicks = (entry.weakTicks || 0) + 1;
      if (scoreEntry) updated.lastPrice = scoreEntry.price;
    }
    // TTL проверката е ПЪРВА - дори ако символът точно тоя тик ОЩЕ qualifies
    // (weakTicks вече е 0 по-горе), 48ч капът затваря наблюдението и (виж
    // новите qualifying по-долу) веднага отваря НОВО, прясно "будене" - съзнателно,
    // bounds размера на ЕДНО наблюдение, не губи продължаващата активност.
    if (now - entry.firstQualifyingAt >= config.ttlMs) {
      closed.push({ symbol, entry: updated, closeReason: 'ttl_expired' });
      delete active[symbol];
      continue;
    }
    if (updated.weakTicks >= config.weakTickLimit) {
      closed.push({ symbol, entry: updated, closeReason: 'weak_score' });
      delete active[symbol];
      continue;
    }
    active[symbol] = updated;
  }
  for (const [symbol, scoreEntry] of Object.entries(scoresBySymbol)) {
    if (active[symbol]) continue; // вече активен (или току-що презатворен и презастартиран по-долу е friendly fire - виж бележката за TTL по-горе)
    if (scoreEntry.score >= config.weakScoreThreshold) {
      active[symbol] = {
        symbol, firstQualifyingAt: now, firstQualifyingPrice: scoreEntry.price,
        initialScore: scoreEntry.score, direction: scoreEntry.direction, confidence: scoreEntry.confidence,
        weakTicks: 0, lastPrice: scoreEntry.price,
        maxFavorablePct: 0, maxFavorableAt: now, maxAdversePct: 0, maxAdverseAt: now,
      };
    }
  }
  return { active, closed };
}

// DISCOVERY PROMOTION затваряне - СЛЕД updateDiscoveryPool (нуждае се от
// newPool-а). Чиста функция - символ с активно wake-up наблюдение, който вече
// присъства в newPool, се третира като "промотиран" (единствения начин да е
// нов pool член е computeDiscoveryPoolUpdate по-горе, който вече е консумирал
// снимката му през wakeupBySymbol - виж wiring-а).
function closeWakeupsPromotedToPool(activeBySymbol, newPool, now) {
  const active = { ...(activeBySymbol || {}) };
  const closed = [];
  const poolSymbols = new Set((newPool || []).map((m) => m.symbol));
  for (const symbol of Object.keys(active)) {
    if (poolSymbols.has(symbol)) {
      closed.push({ symbol, entry: active[symbol], closeReason: 'discovery_promoted' });
      delete active[symbol];
    }
  }
  return { active, closed };
}

// Чист builder - трайният архивен запис (виж Уточнение №1 - "неуспешните
// wake-up наблюдения не изчезват без следа"). Не дублира firstQualifyingPrice
// екстремум цени - maxFavorablePct/maxAdversePct + firstQualifyingPrice +
// direction са достатъчни за реконструкция (price = firstQualifyingPrice *
// (1 + signedPct/100), виж calcWakeupMovePct за знаковата конвенция).
function buildWakeupArchiveRecord(entry, closedAt, closeReason, reachedDiscoveryPool) {
  return {
    symbol: entry.symbol, firstQualifyingAt: entry.firstQualifyingAt, firstQualifyingPrice: entry.firstQualifyingPrice,
    initialScore: entry.initialScore, direction: entry.direction, confidence: entry.confidence,
    closedAt, closeReason, reachedDiscoveryPool,
    observedMovement: {
      maxFavorablePct: entry.maxFavorablePct, maxFavorableAt: entry.maxFavorableAt,
      maxAdversePct: entry.maxAdversePct, maxAdverseAt: entry.maxAdverseAt,
      lastPrice: entry.lastPrice,
    },
  };
}

// Чист summary builder за /discovery-wakeup ендпойнта по-долу - само
// механични брояци (closeReason/reachedDiscoveryPool/direction), БЕЗ
// SUCCESSFUL/FAILED/EXPIRED етикети (виж Уточнение №5 - "първо наблюдения,
// после закономерности" - тия категории изискват праг за "значимо движение",
// който съзнателно не въвеждаме тук, преди да имаме реални данни за калибрация).
function buildDiscoveryWakeupSummary(archiveRecords, truncated) {
  const summary = {
    recordsAnalyzed: archiveRecords.length, truncated: !!truncated,
    byCloseReason: { ttl_expired: 0, weak_score: 0, discovery_promoted: 0 },
    byReachedDiscoveryPool: { true: 0, false: 0 },
    byDirection: { long: 0, short: 0, neutral: 0 },
  };
  for (const r of archiveRecords) {
    if (summary.byCloseReason[r.closeReason] != null) summary.byCloseReason[r.closeReason]++;
    const reachedKey = r.reachedDiscoveryPool ? 'true' : 'false';
    summary.byReachedDiscoveryPool[reachedKey]++;
    if (summary.byDirection[r.direction] != null) summary.byDirection[r.direction]++;
  }
  return summary;
}

// Пише архивните записи за затворените wake-up-и (един KV ключ per случай,
// discoverywakeuparchive:{symbol}:{firstQualifyingAt} - firstQualifyingAt е
// episode-ID-то, огледално на discoveryepisode:{symbol}:{enteredAt}).
// Неуспешен PUT (виж заданието "при неуспешен archive PUT активният запис не
// бива да бъде окончателно премахнат") - връща списъка на НЕуспешните, за да
// може caller-ът да ги върне обратно в active блока за повторен опит на
// следващия тик (той самия ОЩЕ не е записал нищо на тоя етап).
async function archiveClosedWakeups(env, closedList, reachedDiscoveryPool) {
  const failed = [];
  for (const c of closedList) {
    try {
      const key = `discoverywakeuparchive:${c.symbol}:${c.entry.firstQualifyingAt}`;
      const record = buildWakeupArchiveRecord(c.entry, Date.now(), c.closeReason, reachedDiscoveryPool);
      await env.ALERT_STATE.put(key, JSON.stringify(record));
    } catch (e) {
      console.error(`DISCOVERY WAKEUP archive error for ${c.symbol}: ${e.message}`);
      failed.push(c);
    }
  }
  return failed;
}

// Фаза A (ПРЕДИ updateDiscoveryPool) - чете discoverywakeupactive, прилага
// updateDiscoveryWakeupState (нови qualifying + ttl/weak_score затваряния),
// архивира затворените. Връща null при грешка (вместо {}) - caller-ът НЕ
// бива да запише празен/грешен blob върху вече натрупаните активни
// наблюдения само защото тая стъпка е гръмнала (виж discussion-а "диагностична
// грешка не бива да изтрива KV състояние").
async function updateDiscoveryWakeups(env, scoresBySymbol, now) {
  if (!env.ALERT_STATE) return null;
  try {
    const raw = await env.ALERT_STATE.get('discoverywakeupactive');
    const currentActive = raw ? JSON.parse(raw) : {};
    const { active, closed } = updateDiscoveryWakeupState(currentActive, scoresBySymbol, now, {
      weakScoreThreshold: DISCOVERY_WEAK_SCORE_THRESHOLD, weakTickLimit: DISCOVERY_WEAK_TICK_LIMIT, ttlMs: DISCOVERY_POOL_TTL_MS,
    });
    const failed = await archiveClosedWakeups(env, closed, false);
    for (const f of failed) active[f.symbol] = f.entry;
    return active;
  } catch (e) { console.error(`DISCOVERY WAKEUP update error: ${e.message}`); return null; }
}

// Фаза B (СЛЕД updateDiscoveryPool) - затваря промотираните, архивира ги,
// и пише ЕДИНСТВЕНИЯ финален PUT на discoverywakeupactive за тоя тик (един
// GET + един PUT на целия тик, независимо от броя активни наблюдения -
// виж Уточнение №4/KV разходи).
async function finalizeDiscoveryWakeupPromotions(env, activeAfterPhaseA, newPool, now) {
  if (!env.ALERT_STATE) return;
  try {
    const { active, closed } = closeWakeupsPromotedToPool(activeAfterPhaseA, newPool, now);
    const failed = await archiveClosedWakeups(env, closed, true);
    for (const f of failed) active[f.symbol] = f.entry;
    await env.ALERT_STATE.put('discoverywakeupactive', JSON.stringify(active));
  } catch (e) { console.error(`DISCOVERY WAKEUP promotion finalize error: ${e.message}`); }
}

// Пренася Stage D-то вече изчислено exited[] (ttl_expired/weak_score/
// displaced) в съответните discoveryepisode: записи - НЕ пипа
// computeDiscoveryPoolUpdate/ranking-а по никакъв начин, само чете резултата
// му. Именуването се мапва към точно трите стойности от заявката
// (ttl_expired -> "ttl", останалите непроменени). Собствен try/catch на
// символ - счупен episode запис не бива да развали останалите.
const DISCOVERY_EXIT_REASON_MAP = { ttl_expired: 'ttl', weak_score: 'weak_score', displaced: 'displaced' };
async function markDiscoveryEpisodesExited(env, exitedMembers, now) {
  for (const m of exitedMembers) {
    try {
      const episodeKey = `discoveryepisode:${m.symbol}:${m.enteredAt}`;
      const raw = await env.ALERT_STATE.get(episodeKey);
      if (!raw) continue; // episode-ът още не е бил създаден (FULL ANALYSIS не е стигнал до тая монета) - няма какво да маркираме
      const episode = JSON.parse(raw);
      const mappedReason = DISCOVERY_EXIT_REASON_MAP[m.exitReason] || m.exitReason;
      const updated = applyDiscoveryEpisodeExit(episode, mappedReason, now);
      if (updated !== episode) await env.ALERT_STATE.put(episodeKey, JSON.stringify(updated));
    } catch (e) { console.error(`DISCOVERY RADAR episode exit marking error for ${m.symbol}: ${e.message}`); }
  }
}

// ---- DISCOVERY RADAR (Stage E) - FULL ANALYSIS wiring ----------------------
// Пуска СЪЩАТА, напълно непроменена checkMarketSignals/scanSymbolSignals
// верига (TARGET/TRAP/AUCTION/MIGRATION/VAH-VAL/CYCLE/SPARK/ENTRY ENGINE) за
// текущите DISCOVERY_POOL членове - нулев нов логически риск, само различен
// watchlist подаден. За разлика от updateDiscoverySnapshotState/
// updateDiscoveryPool (гейтнати на ~15 мин), тук се пуска на ВСЕКИ CORE cron
// tick (5 мин) - членството в pool-а се решава рядко (Stage D), но веднъж
// избрана, монетата се следи със СЪЩАТА честота като CORE WATCHLIST, за да не
// изостава ENTRY ENGINE прецизността ѝ (5м trigger candle, 15м confirmation).
// Приема, че pool-ът МОЖЕ да е до ~5 мин остарял спрямо последния Stage D
// ъпдейт (двете вървят паралелно в Promise.all, не последователно) - дребно,
// самокоригиращо се разминаване на следващия tick, приемливо на фона на
// вече съществуващата ~5-мин "davност" на BTC контекста по-долу.
async function runDiscoveryFullAnalysis(env, watchlist = WATCHLIST) {
  try {
    if (!env.ALERT_STATE) return;
    const rawPool = await env.ALERT_STATE.get('discoverypool');
    const pool = rawPool ? JSON.parse(rawPool) : [];
    if (!pool.length) return;
    // Explicit dedup guard (defense-in-depth) - filterDiscoveryUniverse (Stage
    // C) вече изключва CORE символите при влизане в pool-а, но тук пак
    // филтрираме - за да не разчитаме СИГУРНОСТТА "един symbol никога не се
    // анализира два пъти в един цикъл" единствено на коректността на друг,
    // по-раншен stage. Дори ако CORE WATCHLIST/pool-ът се разминат по някаква
    // бъдеща причина, тоя ред гарантира нулево дублиране тук и сега.
    const coreSymbols = new Set(watchlist.map((w) => w.symbol));
    const dedupedPool = pool.filter((m) => !coreSymbols.has(m.symbol));
    if (!dedupedPool.length) return;
    const rawBtc = await env.ALERT_STATE.get('btcflowcontext');
    const btcFlowContext = rawBtc ? JSON.parse(rawBtc) : null; // null -> checkMarketSignals пада на neutral default (виж по-горе)
    const poolWatchlist = dedupedPool.map((m) => ({ symbol: m.symbol }));
    await checkMarketSignals(env, poolWatchlist, btcFlowContext);
    // Stage F - ХРОНОЛОГИЧНО СЛЕД FULL ANALYSIS по-горе (не отделен Promise.all
    // запис), за да вижда най-пресните sigstate/telemetry от тик-а, който
    // току-що приключи, вместо да рискува ~5-мин race condition.
    await updateDiscoveryEpisodes(env, dedupedPool);
  } catch (e) { console.error(`DISCOVERY RADAR full analysis error: ${e.message}`); }
}

// ---- DISCOVERY RADAR (Stage F) - discovery episode telemetry --------------
// Свързва целия lifecycle DISCOVERY -> SETUP -> ARMED -> ENTRY -> OUTCOME в
// ЕДНО проследимо "episode" гнездо на symbol (собствен KV namespace
// discoveryepisode:{symbol}:{enteredAt} - enteredAt е и episode ID, и
// DISCOVERY timestamp-а, вече пазен от Stage D pool member-а). ЧИСТО
// telemetry - нито един праг/gate/notification по-горе не чете тия записи
// обратно. Всички данни идват от вече съществуващи, вече изчислени
// източници - НУЛА нови мрежови заявки:
//   - discovery: discoveryPrice/discoveryScore/discoveryDirection/
//     discoveryConfidence от самия pool member (Stage D, вече immutable)
//   - setup: sigstate.setup.{at,price} - price добавен в markSetupFired
//     по-горе (чисто описателно поле, никой threshold/gate не го чете)
//   - armed: sigstate.armed.{at,priceAtArm} - priceAtArm вече съществуваше
//     отпреди (ENTRY TRIGGER контекст), само го четем тук
//   - entry/outcome: съществуващият telemetry:{symbol}:{at} запис
//     (buildTelemetryRecord/finalizePendingOutcomes по-горе) - четем го, не
//     го променяме

// Първи (най-ранен) SETUP след DISCOVERY - еднократно, никога не се презаписва.
// liveActivityScore/liveConfidence (PR #101) - member.lastScore/lastConfidence
// от discoverypool (Stage D), които вече се преизчисляват на ВСЕКИ tick за
// ranking-а - НЕ е ново изчисление само за telemetry, само четем вече
// съществуваща "жива" стойност в момента на SETUP-а (за разлика от
// discovery.activityScore, който е immutable снимка от МОМЕНТА на влизане в pool-а).
function applyDiscoveryEpisodeSetup(episode, sigstate, liveActivityScore, liveConfidence) {
  if (episode.setup || !sigstate || !sigstate.setup) return episode;
  const at = sigstate.setup.at;
  const setupPrice = sigstate.setup.price ?? null;
  const leadTimeSetupMin = (at - episode.discovery.at) / 60000;
  const pctMoveToSetup = (setupPrice != null && episode.discovery.price > 0)
    ? ((setupPrice - episode.discovery.price) / episode.discovery.price) * 100 : null;
  return {
    ...episode, setup: { at, price: setupPrice },
    derived: {
      ...episode.derived, leadTimeSetupMin, pctMoveToSetup,
      activityScoreAtSetup: liveActivityScore ?? null,
      confidenceAtSetup: liveConfidence ?? null,
    },
    status: 'setup',
  };
}

// Първи (най-ранен) ARMED след DISCOVERY - еднократно, никога не се презаписва.
function applyDiscoveryEpisodeArmed(episode, sigstate) {
  if (episode.armed || !sigstate || !sigstate.armed) return episode;
  const at = sigstate.armed.at;
  const armedPrice = sigstate.armed.priceAtArm ?? null;
  const leadTimeArmedMin = (at - episode.discovery.at) / 60000;
  const pctMoveToArmed = (armedPrice != null && episode.discovery.price > 0)
    ? ((armedPrice - episode.discovery.price) / episode.discovery.price) * 100 : null;
  return {
    ...episode, armed: { at, price: armedPrice },
    derived: { ...episode.derived, leadTimeArmedMin, pctMoveToArmed },
    status: 'armed',
  };
}

// Първо ENTRY/MISSED/VETO телеметрично събитие след DISCOVERY - еднократно.
// ATR-нормализираният price travel (atrMoveToEntry) се смята САМО тук, защото
// atr5m е вече изчислен и записан в СЪЩЕСТВУВАЩИЯ telemetry запис - никакъв
// нов fetch, точно за SETUP/ARMED нямаме готов ATR под ръка, затова там няма
// ATR-нормализирана метрика (умишлено, виж заявката).
// liveActivityScore/liveConfidence (PR #101) - виж коментара при
// applyDiscoveryEpisodeSetup по-горе, идентична логика тук за ENTRY момента.
function applyDiscoveryEpisodeEntry(episode, entryTelemetryRecord, liveActivityScore, liveConfidence) {
  if (episode.entry || !entryTelemetryRecord) return episode;
  const {
    at, decision, triggerClose: entryPrice, entryScore, atr5m, chaseDistanceAtrRatio,
    outcome5m, outcome15m, outcome30m, outcome60m, outcome240m, setupMode, episodeId,
  } = entryTelemetryRecord;
  const leadTimeEntryMin = (at - episode.discovery.at) / 60000;
  const pctMoveToEntry = (entryPrice != null && episode.discovery.price > 0)
    ? ((entryPrice - episode.discovery.price) / episode.discovery.price) * 100 : null;
  const atrMoveToEntry = (atr5m > 0 && entryPrice != null && episode.discovery.price != null)
    ? Math.abs(entryPrice - episode.discovery.price) / atr5m : null;
  return {
    ...episode,
    entry: {
      at, price: entryPrice, decision, entryScore: entryScore ?? null,
      atr5m: atr5m ?? null, chaseDistanceAtrRatio: chaseDistanceAtrRatio ?? null,
      // Multi-horizon (PR #101, огледално на основната ENTRY telemetry) -
      // всичките пет тръгват null тук (outcome механизмът ги попълва по-
      // късно, виж applyDiscoveryEpisodeOutcome по-долу), пазени ОТДЕЛНО по
      // decision (confirmed срещу missed) чрез самото entry.decision поле -
      // никога не се смесват в агрегацията (виж buildDiscoveryEpisodeSummary).
      // outcome240m (4ч) добавен по-късно (виж discussion-а) - 1d остава за след наблюдение.
      outcome5m: outcome5m ?? null, outcome15m: outcome15m ?? null,
      outcome30m: outcome30m ?? null, outcome60m: outcome60m ?? null,
      outcome240m: outcome240m ?? null,
      // Пазим setupMode, за да можем по-късно да пресъздадем ТОЧНИЯ KV ключ
      // (telemetry:{symbol}:{at}:{setupMode}, виж updateDiscoveryEpisodes по-долу)
      // - иначе outcome refresh-ът никога няма да намери записа.
      setupMode: setupMode ?? null,
      // DISCOVERY -> CORE LINK (виж discussion-а "episode clustering") -
      // entryTelemetryRecord вече носи episodeId (buildTelemetryRecord
      // по-горе) - четем го директно тук, нулево ново изчисление/заявка.
      // Еднократно, никога не се презаписва (огледално на entry по-горе) -
      // еднозначен линк към ENTRY ENGINE episode-а (виж discussion-а за
      // edge cases при повторен Discovery pool entry/нов CORE episode).
      entryEpisodeId: episodeId ?? null,
    },
    derived: {
      ...episode.derived, leadTimeEntryMin, pctMoveToEntry, atrMoveToEntry,
      activityScoreAtEntry: liveActivityScore ?? null,
      confidenceAtEntry: liveConfidence ?? null,
    },
    // 'veto' няма смислен outcome за измерване (нищо не е отворено) - завършваме
    // епизода веднага. 'confirmed' И 'missed' (PR #101 - missed е "counterfactual
    // chase" наблюдение, вече проследено от resolvePendingOutcomeHorizons/wiring-а
    // в scanSymbolSignals) чакат съществуващия multi-horizon outcome механизъм.
    status: (decision === 'confirmed' || decision === 'missed') ? 'entry_pending_outcome' : 'complete',
  };
}

// Опреснява outcome5m/15m/30m/60m/240m от СЪЩИЯ вече записан entry telemetry
// запис, веднъж щом съществуващият multi-horizon outcome механизъм
// (resolvePendingOutcomeHorizons/wiring-а в scanSymbolSignals) ги попълни -
// чисто четене, никаква нова логика за самите outcome стойности. Episode-ът
// минава в 'complete' едва след като ВСИЧКИТЕ 5 хоризонта са резолвнати
// (outcome240m последен) - до тогава остава 'entry_pending_outcome', за да
// продължи updateDiscoveryEpisodes да го опреснява.
function applyDiscoveryEpisodeOutcome(episode, freshRecord) {
  if (!episode.entry || (episode.entry.decision !== 'confirmed' && episode.entry.decision !== 'missed') || !freshRecord) {
    return episode;
  }
  const entry = { ...episode.entry };
  let changed = false;
  for (const field of ['outcome5m', 'outcome15m', 'outcome30m', 'outcome60m', 'outcome240m']) {
    if (entry[field] == null && freshRecord[field] != null) { entry[field] = freshRecord[field]; changed = true; }
  }
  if (!changed) return episode;
  const allResolved = entry.outcome5m != null && entry.outcome15m != null && entry.outcome30m != null
    && entry.outcome60m != null && entry.outcome240m != null;
  return { ...episode, entry, status: allResolved ? 'complete' : episode.status };
}

// Маркира КОГА и ЗАЩО символът реално е напуснал DISCOVERY_POOL (Stage D
// eviction) - чисто описателно поле, ОРТОГОНАЛНО на setup/armed/entry
// прогреса (виж classifyDiscoveryEpisodePoolStatus по-долу за точно как се
// разделят "напусна БЕЗ прогрес" от "прогресира, ПОСЛЕ напусна"). Еднократно
// - не презаписва вече маркиран exit. НЕ променя ranking/eviction логиката
// на Stage D по никакъв начин - само чете вече изчисления resultat оттам.
function applyDiscoveryEpisodeExit(episode, exitReason, now) {
  if (episode.exitedAt != null) return episode;
  return { ...episode, exitedAt: now, exitReason };
}

// Разделя episode-ите на точно трите категории от заявката:
//   - 'progressed'          - стигнал поне SETUP (независимо дали после е
//                              напуснал pool-а - прогресът НЕ се отменя от exit)
//   - 'exited_before_setup'  - напуснал pool-а БЕЗ никога да стигне SETUP
//   - 'active'               - все още в pool-а, все още има шанс
function classifyDiscoveryEpisodePoolStatus(episode) {
  if (episode.setup || episode.armed || episode.entry) return 'progressed';
  if (episode.exitedAt != null) return 'exited_before_setup';
  return 'active';
}

// Построява НАЧАЛНИЯ episode запис от pool member-а (Stage D discoveryPrice/
// discoveryScore/discoveryDirection/discoveryConfidence - immutable снимка
// от момента на влизане в pool-а).
function buildDiscoveryEpisode(poolMember) {
  return {
    symbol: poolMember.symbol,
    enteredAt: poolMember.enteredAt,
    discovery: {
      at: poolMember.enteredAt, price: poolMember.discoveryPrice ?? null,
      activityScore: poolMember.discoveryScore ?? null, direction: poolMember.discoveryDirection ?? null,
      confidence: poolMember.discoveryConfidence ?? null,
    },
    setup: null, armed: null, entry: null,
    // FIRST QUALIFYING WAKE-UP (Етап 2) - immutable снимка на момента, в
    // който символът ПЪРВО пресякъл DISCOVERY_WEAK_SCORE_THRESHOLD, ПРЕДИ да
    // влезе в pool-а (poolMember.wakeupAt - виж computeDiscoveryPoolUpdate/
    // wakeupBySymbol stamping-а по-горе). null, ако символът е влязъл в
    // pool-а директно, без предходно засечено "будене" (напр. qualifying
    // прага пресечен в СЪЩИЯ тик, в който pool-ът има свободен слот).
    wakeup: poolMember.wakeupAt != null ? {
      at: poolMember.wakeupAt, price: poolMember.wakeupPrice ?? null,
      score: poolMember.wakeupScore ?? null, confidence: poolMember.wakeupConfidence ?? null,
    } : null,
    // activityScoreAtDiscovery/confidenceAtDiscovery (PR #101) - чист alias на
    // discovery.activityScore/confidence по-горе, държан и тук за да живеят
    // ВСИЧКИТЕ "At*" evolution снимки (Discovery/Setup/Entry) в ЕДНО общо
    // гнездо (derived) - прави delta изчисленията в buildDiscoveryEpisodeSummary
    // еднообразни, без нужда да четем от две различни места.
    derived: {
      activityScoreAtDiscovery: poolMember.discoveryScore ?? null,
      confidenceAtDiscovery: poolMember.discoveryConfidence ?? null,
    },
    status: 'discovery',
  };
}

// Намира ПЪРВИЯ (най-ранен) telemetry:{symbol}:* запис с at >= sinceAt - без
// да тегли стойностите на всички кандидати, само листва ключовете (евтино),
// сортира по вградения в самия ключ timestamp, после чете САМО избрания.
// ПАГИНАЦИОНЕН ФИКС (2026-11-27, същ. бъг клас като PR #175/#176) - старата
// версия правеше ЕДИН .list() без cursor (Cloudflare подразбиране: 1000
// ключа/страница). При 130 283+ telemetry: записа на ~35 символа (средно
// ~3700/символ, реално разпределени нееднородно - активните монети лесно
// надхвърлят 1000) това означаваше: ако истинският пръв match (at >= sinceAt)
// се пада ОТВЪД първите 1000 лексикографски ключа за този символ, функцията
// тихо връщаше null, въпреки че match-ът реално съществува - сериен bug,
// не хипотетичен (discovery episode linking разчита на тая функция). Keys
// са `telemetry:{symbol}:{at}:{setupMode}` - `at` като 13-цифрен ms
// timestamp string, лексикографски ред == хронологичен (без leading-zero
// проблем в обозримия хоризонт), затова страниците са вътрешно сортирани -
// ПЪРВАТА страница, съдържаща match, съдържа ВСИЧКИ хронологично най-рано
// match-ващи записи (нищо по-рано не може да се появи в по-късна страница).
// Early-exit веднага щом страница с match се намери - без нужда да се
// сканира ЦЯЛАТА история на символа, само до точката на първото съвпадение.
// MAX_PAGES - безопасен таван (200 страници = до 200 000 ключа сканирани,
// само .list() извиквания, НЕ .get() - далеко под subrequest лимита дори в
// най-лошия случай "никога няма match").
async function findFirstEntryTelemetryRecord(env, symbol, sinceAt) {
  const prefix = `telemetry:${symbol}:`;
  const MAX_PAGES = 200;
  let cursor, listComplete = false, pages = 0;
  while (!listComplete && pages < MAX_PAGES) {
    const listResult = await env.ALERT_STATE.list({ prefix, cursor, limit: 1000 });
    pages++;
    const candidates = (listResult.keys || [])
      .map((k) => ({ name: k.name, at: parseInt(k.name.split(':')[2], 10) }))
      .filter((c) => Number.isFinite(c.at) && c.at >= sinceAt)
      .sort((a, b) => a.at - b.at);
    if (candidates.length) {
      const raw = await env.ALERT_STATE.get(candidates[0].name);
      return raw ? JSON.parse(raw) : null;
    }
    listComplete = !!listResult.list_complete;
    cursor = listComplete ? undefined : listResult.cursor;
  }
  return null;
}

// Wiring: за всеки текущ (дедупликиран, виж runDiscoveryFullAnalysis) pool
// член - зарежда/създава episode-а, напредва setup/armed от sigstate,
// намира/опреснява entry+outcome от съществуващия telemetry:. Собствен
// try/catch НА СИМВОЛ (един счупен episode не бива да спре останалите).
async function updateDiscoveryEpisodes(env, pool) {
  if (!env.ALERT_STATE || !pool || !pool.length) return;
  for (const member of pool) {
    try {
      const episodeKey = `discoveryepisode:${member.symbol}:${member.enteredAt}`;
      const rawEpisode = await env.ALERT_STATE.get(episodeKey);
      let episode = rawEpisode ? JSON.parse(rawEpisode) : buildDiscoveryEpisode(member);
      if (episode.status === 'complete') continue;

      const sigstate = await loadSymbolState(env, member.symbol);
      episode = applyDiscoveryEpisodeSetup(episode, sigstate, member.lastScore, member.lastConfidence);
      episode = applyDiscoveryEpisodeArmed(episode, sigstate);

      if (!episode.entry) {
        const entryRecord = await findFirstEntryTelemetryRecord(env, member.symbol, episode.discovery.at);
        episode = applyDiscoveryEpisodeEntry(episode, entryRecord, member.lastScore, member.lastConfidence);
      } else if (episode.status === 'entry_pending_outcome' && episode.entry.setupMode) {
        // Bug fix: telemetry KV ключът вече включва setupMode суфикс (виж
        // PR #98) - без него този GET винаги връщаше null и outcome-ът никога
        // не се опресняваше за episode-и, чийто entry е бил записан след тази
        // промяна. Стари episode-и без записан entry.setupMode (отпреди фикса)
        // остават permanently pending - приемливо, самоограничаващо се (виж
        // прецедента с "phantom active" episode-и от миграции по-рано).
        const rawTelemetry = await env.ALERT_STATE.get(`telemetry:${member.symbol}:${episode.entry.at}:${episode.entry.setupMode}`);
        const freshRecord = rawTelemetry ? JSON.parse(rawTelemetry) : null;
        episode = applyDiscoveryEpisodeOutcome(episode, freshRecord);
      }

      await env.ALERT_STATE.put(episodeKey, JSON.stringify(episode));
    } catch (e) { console.error(`DISCOVERY RADAR episode update error for ${member.symbol}: ${e.message}`); }
  }
}

// Lifetime (мин) на ЕДИН episode, изчислен само за вече напуснали pool-а
// (exitedAt зададен) - чисто описателна метрика, никаква логика не я чете
// обратно.
function calcDiscoveryEpisodeLifetimeMin(episode) {
  if (episode.exitedAt == null || episode.enteredAt == null) return null;
  return (episode.exitedAt - episode.enteredAt) / 60000;
}

// Стандартна линейна интерполация - sortedValues ТРЯБВА да е вече сортиран
// възходящо. Връща null за празен масив.
function calcPercentile(sortedValues, p) {
  if (!sortedValues.length) return null;
  const idx = (p / 100) * (sortedValues.length - 1);
  const lower = Math.floor(idx), upper = Math.ceil(idx);
  if (lower === upper) return sortedValues[lower];
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * (idx - lower);
}

// avg/median/p25/p75 на масив от lifetimeMin стойности - null полета при
// празен вход (без throw).
function calcLifetimeStats(lifetimes) {
  if (!lifetimes.length) return { avgLifetimeMin: null, medianLifetimeMin: null, p25LifetimeMin: null, p75LifetimeMin: null };
  const sorted = [...lifetimes].sort((a, b) => a - b);
  return {
    avgLifetimeMin: lifetimes.reduce((a, b) => a + b, 0) / lifetimes.length,
    medianLifetimeMin: calcPercentile(sorted, 50),
    p25LifetimeMin: calcPercentile(sorted, 25),
    p75LifetimeMin: calcPercentile(sorted, 75),
  };
}

// Средни Stage B discovery-time метрики (activityScore/confidence) +
// direction разпределение за подадена група episode-и - реюзвано за
// progressedVsDisplaced по-долу.
function summarizeDiscoveryGroup(episodes) {
  let activityScoreSum = 0, activityScoreCount = 0, confidenceSum = 0, confidenceCount = 0;
  const byDirection = { long: 0, short: 0, neutral: 0 };
  for (const ep of episodes) {
    const disc = ep.discovery || {};
    if (disc.activityScore != null) { activityScoreSum += disc.activityScore; activityScoreCount++; }
    if (disc.confidence != null) { confidenceSum += disc.confidence; confidenceCount++; }
    if (byDirection[disc.direction] != null) byDirection[disc.direction]++;
  }
  return {
    count: episodes.length,
    avgActivityScore: activityScoreCount ? activityScoreSum / activityScoreCount : null,
    avgConfidence: confidenceCount ? confidenceSum / confidenceCount : null,
    byDirection,
  };
}

// avg/win-rate за произволно entry.<field> измежду подадените episode-и -
// огледално на buildOutcomeStatsForField (телеметрия по-горе), само че четено
// от episode.entry вместо direct record полета - реюзвано за outcomeByHorizon
// по-долу (PR #101).
function buildDiscoveryOutcomeStatsForField(episodes, field) {
  let sum = 0, count = 0, wins = 0;
  for (const ep of episodes) {
    const v = ep.entry ? ep.entry[field] : null;
    if (v != null) { sum += v; count++; if (v > 0) wins++; }
  }
  return { count, avgOutcomePct: count ? sum / count : null, winRatePct: count ? (wins / count) * 100 : null };
}

// Агрегира вече заредени/филтрирани discoveryepisode: записи (чисто
// in-memory, БЕЗ KV достъп тук - виж /discovery-episodes ендпойнта по-долу),
// огледално на buildTelemetrySummary по-горе.
function buildDiscoveryEpisodeSummary(episodes) {
  const summary = {
    total: episodes.length,
    byStatus: { discovery: 0, setup: 0, armed: 0, entry_pending_outcome: 0, complete: 0 },
    // Отговаря директно на хипотезата от заявката - "active" все още има
    // шанс, "exited_before_setup" е напуснал pool-а БЕЗ прогрес (виж
    // classifyDiscoveryEpisodePoolStatus по-горе), "progressed" стигнал е
    // поне SETUP (прогресът НЕ се отменя от по-късен pool exit).
    byPoolStatus: { active: 0, exited_before_setup: 0, progressed: 0 },
    byExitReason: { ttl: 0, weak_score: 0, displaced: 0 }, // само измежду exited_before_setup
    bySymbol: {},
    avgLeadTimeSetupMin: null, avgLeadTimeArmedMin: null, avgLeadTimeEntryMin: null,
    avgPctMoveToSetup: null, avgPctMoveToArmed: null, avgPctMoveToEntry: null,
    avgAtrMoveToEntry: null,
    outcome: { count: 0, avgOutcomePct: null, winRatePct: null },
    // Колко реално време (мин) е получил един DISCOVERY кандидат, преди да
    // напусне pool-а БЕЗ да стигне SETUP - само измежду exited_before_setup
    // (не и "прогресирал, после напуснал" - за тях въпросът "получи ли
    // достатъчно време" вече е неактуален, стигнал е SETUP). Чисто
    // observability - НЕ участва в ranking/eviction/thresholds.
    lifetime: {
      avgLifetimeMin: null, medianLifetimeMin: null, p25LifetimeMin: null, p75LifetimeMin: null,
      byExitReason: { ttl: null, weak_score: null, displaced: null },
    },
  };
  const acc = {
    leadSetup: [], leadArmed: [], leadEntry: [], pctSetup: [], pctArmed: [], pctEntry: [], atrEntry: [], outcomes: [],
    lifetimesAll: [], lifetimesByReason: { ttl: [], weak_score: [], displaced: [] },
  };
  for (const ep of episodes) {
    if (summary.byStatus[ep.status] != null) summary.byStatus[ep.status]++;
    const poolStatus = classifyDiscoveryEpisodePoolStatus(ep);
    summary.byPoolStatus[poolStatus]++;
    if (poolStatus === 'exited_before_setup') {
      if (summary.byExitReason[ep.exitReason] != null) summary.byExitReason[ep.exitReason]++;
      const lifetimeMin = calcDiscoveryEpisodeLifetimeMin(ep);
      if (lifetimeMin != null) {
        acc.lifetimesAll.push(lifetimeMin);
        if (acc.lifetimesByReason[ep.exitReason]) acc.lifetimesByReason[ep.exitReason].push(lifetimeMin);
      }
    }
    summary.bySymbol[ep.symbol] = (summary.bySymbol[ep.symbol] || 0) + 1;
    const d = ep.derived || {};
    if (d.leadTimeSetupMin != null) acc.leadSetup.push(d.leadTimeSetupMin);
    if (d.leadTimeArmedMin != null) acc.leadArmed.push(d.leadTimeArmedMin);
    if (d.leadTimeEntryMin != null) acc.leadEntry.push(d.leadTimeEntryMin);
    if (d.pctMoveToSetup != null) acc.pctSetup.push(d.pctMoveToSetup);
    if (d.pctMoveToArmed != null) acc.pctArmed.push(d.pctMoveToArmed);
    if (d.pctMoveToEntry != null) acc.pctEntry.push(d.pctMoveToEntry);
    if (d.atrMoveToEntry != null) acc.atrEntry.push(d.atrMoveToEntry);
    if (ep.entry && ep.entry.decision === 'confirmed' && ep.entry.outcome15m != null) acc.outcomes.push(ep.entry.outcome15m);
  }
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  summary.avgLeadTimeSetupMin = avg(acc.leadSetup);
  summary.avgLeadTimeArmedMin = avg(acc.leadArmed);
  summary.avgLeadTimeEntryMin = avg(acc.leadEntry);
  summary.avgPctMoveToSetup = avg(acc.pctSetup);
  summary.avgPctMoveToArmed = avg(acc.pctArmed);
  summary.avgPctMoveToEntry = avg(acc.pctEntry);
  summary.avgAtrMoveToEntry = avg(acc.atrEntry);
  summary.outcome.count = acc.outcomes.length;
  summary.outcome.avgOutcomePct = avg(acc.outcomes);
  summary.outcome.winRatePct = acc.outcomes.length ? (acc.outcomes.filter((o) => o > 0).length / acc.outcomes.length) * 100 : null;
  summary.lifetime = {
    ...calcLifetimeStats(acc.lifetimesAll),
    byExitReason: {
      ttl: calcLifetimeStats(acc.lifetimesByReason.ttl),
      weak_score: calcLifetimeStats(acc.lifetimesByReason.weak_score),
      displaced: calcLifetimeStats(acc.lifetimesByReason.displaced),
    },
  };

  // Диагностично сравнение "какво отличава progressed кандидатите от масата
  // displaced" (виж заявката) - по Stage B discovery-time метрики
  // (activityScore/direction/confidence, immutable снимка от buildDiscoveryEpisode)
  // + собствения timing profil на всяка група. НЕ участва в ranking/eviction -
  // чисто наблюдение върху вече записаните episode данни.
  const progressedEpisodes = episodes.filter((ep) => classifyDiscoveryEpisodePoolStatus(ep) === 'progressed');
  const displacedEpisodes = episodes.filter((ep) => classifyDiscoveryEpisodePoolStatus(ep) === 'exited_before_setup' && ep.exitReason === 'displaced');
  // PR #101 - "не стартовият Activity Score, а ЕВОЛЮЦИЯТА му" (виж заявката):
  // delta = стойността В МОМЕНТА на SETUP/ENTRY минус discovery-time снимката,
  // само за episode-и, които реално са стигнали дотам (derived.activityScoreAtSetup/
  // AtEntry идват от applyDiscoveryEpisodeSetup/Entry по-горе, вече "живи"
  // member.lastScore/lastConfidence стойности от discoverypool - без ново изчисление).
  const avgDelta = (eps, filterField, atField, baseField) => avg(
    eps.filter((ep) => ep[filterField]).map((ep) => {
      const d = ep.derived || {};
      return (d[atField] != null && d[baseField] != null) ? d[atField] - d[baseField] : null;
    }).filter((v) => v != null)
  );
  summary.progressedVsDisplaced = {
    progressed: {
      ...summarizeDiscoveryGroup(progressedEpisodes),
      avgLeadTimeSetupMin: avg(progressedEpisodes.map((ep) => (ep.derived || {}).leadTimeSetupMin).filter((v) => v != null)),
      avgDeltaActivityDiscoveryToSetup: avgDelta(progressedEpisodes, 'setup', 'activityScoreAtSetup', 'activityScoreAtDiscovery'),
      avgDeltaConfidenceDiscoveryToSetup: avgDelta(progressedEpisodes, 'setup', 'confidenceAtSetup', 'confidenceAtDiscovery'),
      avgDeltaActivityDiscoveryToEntry: avgDelta(progressedEpisodes, 'entry', 'activityScoreAtEntry', 'activityScoreAtDiscovery'),
      avgDeltaConfidenceDiscoveryToEntry: avgDelta(progressedEpisodes, 'entry', 'confidenceAtEntry', 'confidenceAtDiscovery'),
    },
    displaced: {
      ...summarizeDiscoveryGroup(displacedEpisodes),
      avgLifetimeMin: avg(displacedEpisodes.map((ep) => calcDiscoveryEpisodeLifetimeMin(ep)).filter((v) => v != null)),
    },
  };

  // Multi-horizon Discovery ENTRY outcome (PR #101, огледално на
  // outcomeByHorizon в buildTelemetrySummary) - CONFIRMED и MISSED (counterfactual
  // chase наблюдение) държани СТРОГО отделно, за да не се смесват в
  // агрегацията (виж заявката т.1).
  const confirmedEntryEpisodes = episodes.filter((ep) => ep.entry && ep.entry.decision === 'confirmed');
  const missedEntryEpisodes = episodes.filter((ep) => ep.entry && ep.entry.decision === 'missed');
  summary.outcomeByHorizon = { confirmed: {}, missed: {} };
  for (const m of OUTCOME_HORIZONS_MIN) {
    const field = `outcome${m}m`;
    summary.outcomeByHorizon.confirmed[`m${m}`] = buildDiscoveryOutcomeStatsForField(confirmedEntryEpisodes, field);
    summary.outcomeByHorizon.missed[`m${m}`] = buildDiscoveryOutcomeStatsForField(missedEntryEpisodes, field);
  }
  return summary;
}

// Агрегира вече заредени/филтрирани flowwarmingevent: записи (чисто
// in-memory, БЕЗ KV достъп тук - виж /flow-warming-events ендпойнта по-долу).
// Чисто diagnostic - целта е да отговори дали FLOW WARMING прагът
// (виж calcFlowWarmingScore/getFlowWarmingTier) е прекалено строг за major
// монети (BTC/ETH), преди да го разхлабваме на сляпо.
function buildFlowWarmingSummary(records) {
  const summary = {
    total: records.length,
    byTier: { warming: 0, leader: 0 },
    byDirection: { long: 0, short: 0 },
    byCoinTier: { major: 0, semi: 0, minor: 0 },
    bySymbol: {},
    avgScore: null,
  };
  let scoreSum = 0, scoreCount = 0;
  for (const r of records) {
    if (summary.byTier[r.tier] != null) summary.byTier[r.tier]++;
    if (summary.byDirection[r.direction] != null) summary.byDirection[r.direction]++;
    if (summary.byCoinTier[r.coinTier] != null) summary.byCoinTier[r.coinTier]++;
    summary.bySymbol[r.symbol] = (summary.bySymbol[r.symbol] || 0) + 1;
    if (typeof r.score === 'number') { scoreSum += r.score; scoreCount++; }
  }
  summary.avgScore = scoreCount ? +(scoreSum / scoreCount).toFixed(2) : null;
  return summary;
}

export {
  calcDCALevels, checkDcaLevels, checkPriceLevels, sendWhatsApp, sendTelegram, scanSymbolSignals, checkMarketSignals, checkMacroSqueeze,
  updateDiscoverySnapshotState, runDiscoveryFullAnalysis,
  // ЕТАП 1 - ENTRY TELEMETRY INTEGRITY AUDIT - изложени само за unit тестове
  // (виж worker-entry-telemetry-integrity.test.js), НЕ се ползват от друг
  // производствен код извън worker.js самия.
  buildTelemetryRecord, buildTcSetupCreatedRecord, buildTcArmedCreatedRecord, buildTcArmedResetRecord,
  // VETO RETROSPECTIVE STAGE 2 (2026-11-26) - изложени само за unit тестове.
  OUTCOME_HORIZONS_MIN, buildPendingOutcomeHorizons, resolvePendingOutcomeHorizons, updateExcursion,
  // MEXC ДИАГНОСТИКА (2026-11-26) - изложени само за unit тестове.
  fetchMexcDiagEndpoint, runMexcDiagProbe, MEXC_DIAG_SPOT_URL, MEXC_DIAG_FUTURES_CANDIDATES,
  MEXC_DIAG_SPOT_KLINE_URL, MEXC_DIAG_FUTURES_KLINE_CANDIDATES,
  // MEXC РЕЗЕРВЕН ЦЕНОВИ ИЗТОЧНИК (2026-11-28) - изложени само за unit тестове.
  toMexcFuturesSymbol, fetchMexcSpotKlinesRaw, fetchMexcFuturesKlinesRaw, fetchAllKlinesForSymbol,
  MEXC_SPOT_INTERVAL_MAP, MEXC_FUTURES_INTERVAL_MAP, MEXC_INTERVAL_SECONDS,
  // TV_ALERT_TOKEN coordinated rotation (2026-11-26) - изложени само за unit тестове.
  isValidTvAlertToken,
  // MR LIFECYCLE TELEMETRY (2026-11-26) - изложени само за unit тестове.
  buildMrSetupCreatedRecord, buildMrArmedCreatedRecord, buildMrArmedResetRecord,
  buildTcLifecycleSummary, buildTcReArmStats, buildTcLatencyBuckets, buildTcResetByReason,
  buildTelemetrySummary, buildEpisodeSummary,
  buildTcConversionMetrics, buildCoverageRange, countPossibleDuplicateEvents,
  countUnmatchedEvaluations, countMissingLatency, buildTcIntegrityDiagnostics,
  buildTelemetryIntegrityDiagnostics,
  // PR #141 review fix - изложени само за unit тестове.
  buildTcMissingEpisodeIds, buildTcCohortStatus, listKvKeysWithTruncation,
  // COINGLASS LIQUIDATION DIAGNOSTICS - изложени само за unit тестове.
  fetchLiquidationOrdersWorker, calcLiquidationCascade, calcCapitulationExhaustionComposite, accumulateLiquidationGravity,
  fetchSpotKlinesWorker, classifyMomentumAgreement, buildMarketBreadthLine, MARKET_BREADTH_NOTABLE_PCT, MARKET_BREADTH_KV_KEY,
  sparkCanFire, markSparkFired, sparkHistoryChanged, loadSymbolState, saveSymbolState,
  findNearestLiquidationCluster, calcLiquidationGravityScore, getLiquidationGravityTier,
  isLiqDiagEnabled, toCoinGlassCoin, classifyCoinGlassLiqResponse, normalizeLiqDiagOrders,
  buildLiqDiagUrl, fetchLiquidationOrdersDiag, detectLiqDiagTruncation, applyLiqShadowStep,
  runLiqShadowDiagnostics, buildLiqDiagSummary, runLiqDiagProbe, WATCHLIST,
  fetchLiquidationOrdersRelayDiag, getLiqDiagSource, fetchLiquidationOrdersShadow,
  loadLiqDiagState, saveLiqDiagState,
  // LIQ_RELAY_DOWN / LIQ_CONTEXT_UNAVAILABLE - изложени само за unit тестове.
  isLiqContextUnavailable, KNOWN_LIQ_OUTAGE_WINDOWS, classifyLiqRelayHealthTick,
  checkLiqRelayHealth, LIQ_RELAY_HEALTH_KV_KEY, LIQ_RELAY_DOWN_FRACTION_THRESHOLD,
  LIQ_RELAY_DOWN_STREAK_THRESHOLD, loadLiqRelayLiveState,
  isSignificantMrCandidateForLiqWatch, registerLiqWatchSymbol,
  // TELEMETRY RECENT INDEX - изложени само за unit тестове.
  TELEMETRY_RECENT_INDEX_KEY, TELEMETRY_RECENT_INDEX_MAX,
  TELEMETRY_DAY_INDEX_PREFIX, TELEMETRY_DAY_INDEX_MAX_PER_DAY, TELEMETRY_DAY_RANGE_READ_MAX,
  telemetryDayBucketKey, telemetryDayBucketKeysInRange, appendTelemetryDayIndex, loadTelemetryRecordsByDayRange,
  TELEMETRY_DAY_RANGE_BATCH_SIZE, fetchKeysBatched,
  buildRecentTelemetryIndexEntry, appendRecentTelemetryIndex,
  // BINANCE LIQUIDATION LIVE - изложени само за unit тестове.
  isLiqLiveEnabled, fetchLiquidationOrdersLive, liqConfirmStatus, LIQ_CONFIRM_LABELS,
  buildLiqConfirmLine, calcLiqVeto, calcLiqVetoDetail,
  // ENTRY ENGINE core - изложени само за unit тестове (виж calcLiqVeto wiring-а).
  calcFlowVeto, calcFlowBoost, calcEntryTrigger,
  // CAPITULATION ALERT (FLUSH/BASE hysteresis + претоварна защита) - изложени
  // само за unit тестове.
  flushCanFire, markFlushFired, baseCanFire, markBaseFired,
  CAPITULATION_ALERT_MAX_PER_TICK, admitCapitulationAlert,
  // PUBLIC GRAVITY SNAPSHOT (/liq-gravity-public) - изложен само за unit тестове.
  buildLiqGravityPublicSnapshot,
  // ROTATION TRACKER - изложени само за unit тестове.
  ROTATION_OUTCOME_HORIZONS_MIN, rankRotationCandidates, buildPendingRotationHorizons,
  ROTATION_RECORD_RETENTION_DAYS, rotationRecordExpiration,
  calcRotationOutcomePct, diffRotationMembership, resolvePendingRotationOutcomes,
  BASE_ROTATION_SYMBOLS, selectHighMoveSymbols, selectHighVolumeSymbols,
  buildRotationCandidates, trackCoinRotation, ROTATION_STATE_KEY, ROTATION_PENDING_KEY,
  ROTATION_EVENT_INDEX_KEY, ROTATION_EVENT_INDEX_MAX, ROTATION_EVENT_READ_MAX,
  appendRotationEventIndex, loadRotationEventsFromIndex,
  filterRecentRotationExits, buildRotationDigestMessage, shouldSendDailyRotationDigest,
  maybeSendDailyRotationDigest, ROTATION_DIGEST_LAST_SENT_KEY, ROTATION_DIGEST_INTERVAL_MS,
  ROTATION_DIGEST_MAX_KEYS_SCANNED, ROTATION_DIGEST_NEAR_LIMIT_RATIO,
  // LIQUIDATION CLUSTER OUTCOME TRACKER - изложени само за unit тестове.
  CLUSTER_TRACK_PROXIMITY_PCT, CLUSTER_TRACK_NEGLIGIBLE_RATIO, CLUSTER_TRACK_WATCH_RATIO,
  CLUSTER_TRACK_MAX_AGE_MS, buildClusterLedgerBaseline, updateClusterLedger,
  selectTrackedLevelForSide, openLevelLifecycle, stepLevelLifecycle, isLevelLifecycleExpired,
  expireLevelLifecycle, finalizeClusterLifecycleRecord, advanceClusterTracking,
  priceToLiqBucket, liqBucketToPrice,
  CLUSTER_TRACK_KV_PREFIX, CLUSTER_EVENT_KV_PREFIX, clusterTrackKey, clusterEventKey,
  CLUSTER_EVENT_INDEX_KEY, CLUSTER_EVENT_INDEX_MAX, CLUSTER_EVENT_READ_MAX,
  appendClusterEventIndex, loadClusterEventsFromIndex,
  trackSymbolClusterOutcome, findFirstEntryTelemetryRecord,
  // Stage 3 - АНАЛИЗ - изложени само за unit тестове.
  CLUSTER_OUTCOME_MIN_SAMPLE, CLUSTER_OUTCOME_REASONS, buildOutcomeRateStats,
  groupClusterOutcomeRecords, buildClusterOutcomeSummary, compareOutcomeGroups,
  buildClusterVsControlComparison,
  // CME GAP TRACKER - изложени само за unit тестове.
  parseCmeGapAlertText, normalizeCmeGapSymbol, openCmeGapRecord, finalizeCmeGapRecord,
  handleCmeGapEvent, buildCmeGapAlertMessage,
  CME_GAP_KV_PREFIX, CME_GAP_EVENT_KV_PREFIX, cmeGapOpenKey, cmeGapEventKey,
  processCmeGapWebhook,
  // SIGNAL TAG OUTCOME TRACKER (Step 1, observational) - изложени само за
  // unit тестове.
  TAG_OUTCOME_TRACKED_TYPES, buildTagOutcomeRecord, tagTypeKey, tagSoloKey,
  calcImpulseAtrSignal, calcMMx25Entry,
  buildTagOutcomeTypeSoloBreakdown, buildTagCoFireCounts, buildTagOutcomeSummary,
  TAG_OUTCOME_TYPE_INDEX_MAX, TAG_OUTCOME_TYPE_READ_MAX, tagOutcomeTypeIndexKey, appendTagOutcomeTypeIndex, loadTagOutcomeRecordsByType,
  // TREND BALANCE OBSERVATION TRACKER (Etап 2, observational) - изложени
  // само за unit тестове.
  buildTrendObservationRecord, resolveTargetHits, isValidTrendObservationPayload,
  checkTrendObservationRateLimit, isTrendObservationDuplicate,
  trendObsHasTrendTargetKey, trendObsMagnetAboveKey, buildTrendObservationHitStats,
  buildTrendObservationSummary, TREND_OBS_SYMBOL_RE, TREND_OBS_VALID_TIERS,
  TREND_OBS_RATE_LIMIT_PER_MIN, TREND_OBS_DEDUP_MS,
  // MR INTEGRATION (Migration Radar → Signal-scanner) - изложени само за
  // unit тестове.
  MR_POOL_CAPACITY, MR_POOL_MAX_AGE_MS, MR_REPLAY_WINDOW_SEC,
  MR_CHECK_INTERVAL_EARLY_MIN, MR_CHECK_INTERVAL_LATE_MIN, MR_EARLY_PHASE_MS,
  MR_NO_CHASE_ATR_MULT, MR_WEAK_STREAK_LIMIT, MR_WEAK_SCORE_THRESHOLD,
  MR_LOCKED_WEAK_STREAK_SHADOW_LIMITS, applyLockedWeakStreakShadow, buildLockedWeakStreakShadowSummary,
  buildMatureRunnerShadowSummary,
  MR_POOL_DEDUP_PRICE_TOLERANCE_PCT, planMrPoolDedupCleanup,
  TAG_OUTCOME_FLUSH_SHADOW_LOOKBACK_MS, buildRecentFlushBySymbol, buildRecentFlushShadowSummary,
  verifyMrSignature, isValidMrEvent, mrBinanceUsdmSymbol, findMrAlreadyActive,
  computeMrRank, MR_MATURE_RANK_PENALTY, MR_FLUSH_RANK_BONUS, computeMrCheckIntervalMin, shouldMrMemberExit, computeMrPoolUpdate,
  loadMrPool, saveMrPool, buildMrEpisodeFromEvent, saveMrEpisode, loadMrEpisode,
  MR_EPISODE_SYMBOL_INDEX_MAX, mrEpisodeSymbolIndexKey, appendMrEpisodeSymbolIndex, loadMrEpisodesBySymbol,
  MR_EPISODE_DAY_INDEX_PREFIX, MR_EPISODE_DAY_INDEX_MAX_PER_DAY, MR_EPISODE_DAY_RANGE_READ_MAX,
  mrEpisodeDayBucketKey, mrEpisodeDayBucketKeysInRange, appendMrEpisodeDayIndex, loadMrEpisodesByDayRange,
  processMrCandidateEvent, processMrPoolMember, runMrPoolAnalysis, admitMrCandidatesAndAnalyze,
  resolveMrPriceScale, MR_PRICE_SCALE_CANDIDATES, MR_PRICE_SCALE_SANE_PCT_BOUND,
  rankMrShadowF, rankMrShadowFBounded, MR_SHADOW_RANK_VARIANTS, computeMrPoolShadowDiff,
  MR_SHADOW_RANK_KV_KEY, MR_SHADOW_RANK_LOG_MAX, loadMrShadowRank, saveMrShadowRank,
  applyMrShadowRankDiffs, runMrPoolShadowRank,
  addMrShadowEntry, runMrShadowTracking, buildMrEpisodeSummary, MR_MISSED_OPPORTUNITY_PCT_THRESHOLD,
  extractMrSetupArmed, buildMrExperimentalSignal, fetchMexcLivePrice, formatPrice, calcPracticalEntryZone, calcDynamicMrRiskReward,
  classifyMrDynamicRiskStatus, buildMrEntrySnapshot, MR_VOLUME_PROFILE_LOOKBACK_DAYS, formatPracticalZoneText,
  MR_SIGNAL_SL_ATR_MULT, MR_SIGNAL_TP_ATR_MULT, MR_SIGNAL_ENTRY_ZONE_ATR_MULT,
  MR_SIGNAL_VALID_HOURS, MR_SIGNAL_TAKER_FEE_PCT_ESTIMATE, MR_SIGNAL_MIN_NET_RR,
  // MR POOL ADMISSION RACE FIX (06.12) - изложени само за unit тестове.
  mrPoolPendingKey, writeMrPoolPending, drainMrPoolPending, mergeMissingPoolMembers, saveMrPoolSafely,
  planMrPoolOrphanRecovery,
  isDormantMrPoolMember, findSupersedableMrPoolMember,
  // MR FASTLOOK v0 (Предложение 1, 10.12.2026) - изложени само за unit тестове.
  MR_FASTLOOK_MAX_BATCH, mrFastLookKey, saveMrFastLook, loadMrFastLook,
  fetchFastLookKlines, computeMrFastLookSharedMetrics, computeMrFastLookForCandidate,
  runMrFastLook,
  // EXTREME REVERSAL ENGINE (ERE) v0.1 (10.12.2026) - изложени само за unit тестове.
  ERE_MAX_AGE_MS, ERE_ZONE_ATR_FALLBACK_MULT, ERE_POTENTIAL_TIERS, classifyErePotentialTier,
  computeEreDirectionPrediction, computeExtremeReversalPrediction,
  erePredictionKey, loadErePrediction, saveErePrediction, buildEreRevaluation, runExtremeReversalPrediction,
  buildEreOutcomePending, resolveEreOutcomePending, buildEreOutcomeSummary,
  // MR OUTCOME TRACKER (точка 3, 11.12.2026) - изложени само за unit тестове.
  classifyMrSqueezeRisk, buildMrSqueezeRiskRationale,
  mrOutcomeKey, loadMrOutcome, saveMrOutcome, buildMrOutcomePending,
  maybeRecordMrOutcomePending, maybeResolveMrOutcome, buildMrOutcomeSummary,
  // MR INTERVAL SHADOW B (точка 1, 11.12.2026) - изложени само за unit тестове.
  computeMrShadowCheckIntervalB, computeMrIntervalShadowDiff, applyMrIntervalShadowAdvance,
  MR_INTERVAL_SHADOW_B_KV_KEY, MR_INTERVAL_SHADOW_B_LOG_MAX, loadMrIntervalShadowB, saveMrIntervalShadowB,
  runMrIntervalShadowDiff, maybeRecordMrIntervalShadowCatch, buildMrIntervalShadowSummary,
  // MR СИГНАЛНА ПРЕОЦЕНКА (точка 9, 11.12.2026) - изложени само за unit тестове.
  classifyMrRevaluationVerdict, MR_REVALUATION_MOVE_FRACTION_THRESHOLD, buildMrRevaluationRationale,
  calcMrRevaluationRiskReward, classifyMrPathStatus, resolveMrRevaluationEffectiveStatus,
  buildMrRevaluationRecord, mrRevaluationKey, loadMrRevaluation, saveMrRevaluation,
  buildMrRevaluationMessage, maybeRunMrRevaluation, buildMrRevaluationSummary,
  // MR REWATCH/RE-ARM - изложени само за unit тестове.
  MR_REWATCH_CAPACITY, MR_REWATCH_CHECK_INTERVAL_MIN, MR_REWATCH_MAX_AGE_MS,
  MR_REWATCH_WEAK_STREAK_COOLDOWN_MS, MR_REWATCH_WEAK_STREAK_MAX_RETRIES,
  shouldEnterRewatch, buildRewatchListEntry, buildRewatchEpisode,
  loadMrRewatchList, saveMrRewatchList, addRewatchEntry, runMrRewatchAnalysis,
  wakeWeakStreakRewatchEntries,
  // DCA RESEARCH EXTENSION - изложени само за unit тестове (НЕ закачени към
  // live Ф3 известието - виж discussion-а за избор на notional).
  buildDcaResearchVariants, annotateDcaLadderSafety,
  // DCA CAPITAL RECOVERY STRATEGY (собствена независима теория) - изложени
  // само за unit тестове и /dca-capital-recovery.
  buildCapitalRecoveryDcaLadder, computeDcaRequiredBouncePct, compareDcaCapitalStrategies,
  // DCA PnL-RECOVERY COMPARISON FRAMEWORK v2 - изложени само за unit тестове
  // и /dca-pnl-recovery-compare.
  computeRoiTriggerPrice, simulateDcaPnlRecovery, compareDcaPnlRecoveryStrategies,
  DCA_V2_STRATEGIES, DCA2_ROI_TRIGGER_PCT, DCA2_MIN_PROFIT_BUFFER_PCT, DCA2_TOTAL_BUDGET_MULT,
  DCA2_SUGGESTED_PROGRESSIVE_BOUNCE, simulateDcaPortfolio, compareDcaPortfolioStrategies,
  runDcaHistoricalWalkForward, backtestDcaStrategiesOnEpisode,
  // TP1/TP2/TP3 + RUNNER + dynamic trailing stop (експериментално) -
  // изложени за unit тестове и исторически симулации; tpLadder/runnerPlan са
  // вече закачени (чисто допълнително поле) към buildMrExperimentalSignal.
  TP_LADDER_SPLIT_PCT, RUNNER_TRAIL_ATR_MULT, RUNNER_ACTIVATION_LEVEL,
  buildTpLadder, buildRunnerPlan, simulateSingleTp, simulateTpLadderRunner,
  // §8 - SL политика след частично затваряне - изложени за unit тестове и
  // /tp-sl-policy-compare.
  computeProtectiveSlPct, simulateTpLadderRunnerWithSlPolicy, compareSlPoliciesAfterPartialClose,
};

// Transport mitigation (виж discussion-а "Provider rate-limit root-cause
// анализ" - football.html Dashboard-ова страна) - Cloudflare Observability
// потвърди реален cluster от 3 идентични /apisports/fixtures?live=all заявки
// в рамките на <2s, стигащи до Worker-а (вкл. поне веднъж от трафик, който
// НЕ носи сигнатурата на Dashboard-а самия - utm_source параметър, който
// football.html никога не добавя). Worker-ът дотогава нямаше НИКАКЪВ
// caching/inflight dedup - всяка входяща заявка (от кой да е caller -
// Dashboard таб, устройство, external hit) тригерваше независим реален
// upstream fetch. `apisportsLiveAllInflightPromise` е ЕДИНСТВЕНОТО ново
// module-level състояние - single-flight lock, СКОПиран изключително до
// /fixtures?live=all branch-а по-долу (виж fetch()). НЕ е доказан root-cause
// fix - само защитно намалява реалния upstream call rate за near-duplicate
// заявки в кратък прозорец, независимо от произхода им.
let apisportsLiveAllInflightPromise = null;

// ═══ MR INTEGRATION (Migration Radar → Signal-scanner, 2026-11-29) ══════════
// Собственикът одобри (29.11) интеграция с отделния проект Migration Radar
// (MR, repo gabas82/migration-radar) - виж docs/17-mr-ss-handoff.md там за
// пълната спецификация (mr-event-0.1). ПРИНЦИП: MR само насочва вниманието
// (POST /mr-candidate по-долу) - SS решава САМО СИ, със СЪЩИЯ ENTRY ENGINE
// (scanSymbolSignals), дали е LONG/SHORT/нищо. Нулев допир до CORE WATCHLIST/
// DISCOVERY RADAR/ENTRY ENGINE логиката по-горе - само нов, успореден пул
// (mrpool) + собствен sigstate namespace (mrsigstate: - виж kvPrefix
// параметъра на loadSymbolState/saveSymbolState/scanSymbolSignals по-горе),
// за да НЕ размества cooldown/SETUP/ARMED състоянието, което DISCOVERY по-късно
// би видяло за същия символ (контролна статистика "би ли я открил SS сам").
// КАПАЦИТЕТ 8->15 (2026-12-06, собственикът - "53 от 68 никога неанализирани
// кандидата") - преди увеличението проверих реални Cloudflare Analytics
// данни за последните 2.5ч/28 тика: subrequests стабилно 255/тик (25.5% от
// ~1000 лимита на Workers), cpuTimeP50 под 1с (далеч под paid-plan бюджета),
// 0 грешки. Дори консервативна оценка за +7 активни слота (~12 заявки/
// scanSymbolSignals всеки - viж fetchAllKlinesForSymbol+вътрешния Promise.all)
// добавя ~84 subrequests - остава под 50% натоварване. wallTime варира силно
// (70-532с) заради upstream латентност (Binance/MEXC/relay), НЕ заради брой
// заявки - реален, но независим от тая промяна фактор, следи се паралелно.
const MR_POOL_CAPACITY = 15; // "без твърд таван": над това candidates чакат в опашка (active:false), не се изхвърлят
const MR_POOL_MAX_AGE_MS = 48 * 3600000; // абсолютен таван - важи дори за locked (активен SETUP/ARMED) членове, виж спецификацията т.2.6
const MR_REPLAY_WINDOW_SEC = 600; // 10 мин - защита от повторно пращане на подписано тяло
const MR_CHECK_INTERVAL_EARLY_MIN = 5; // първите 2ч
const MR_CHECK_INTERVAL_LATE_MIN = 15; // 2ч-12ч, и докато остава locked (SETUP/ARMED), до 48ч таван
const MR_EARLY_PHASE_MS = 2 * 3600000;
const MR_NO_CHASE_ATR_MULT = 2; // "не гоним" - цената отишла >2xATR(1ч) без НИКОГА да е имало SETUP
const MR_WEAK_STREAK_LIMIT = 6; // поредни тикове с score под прага -> ранен край (огледално на DISCOVERY_WEAK_TICK_LIMIT, но по-щедро - MR кандидатите тръгват от външен сигнал, не от собствен SS score)
const MR_WEAK_SCORE_THRESHOLD = 1;

// LOCKED WEAK_STREAK SHADOW (2026-12-04, т.1 от декемврийската директива -
// "олекотено предварително наблюдение" на капацитета, находка на LOCKED
// shadow-дизайн fork-а) - shouldMrMemberExit връща `null` за locked членове
// (ss.setup/armed активни в mrsigstate) ПРЕДИ дори да провери weakStreak
// срещу MR_WEAK_STREAK_LIMIT - locked членове са напълно имунизирани от
// weak_streak exit, независимо колко висок е weakStreak. Живо потвърдено
// (04.12): 2/8 активни слота (LYNUSDT x2) с weakStreak 7-8, над
// MR_WEAK_STREAK_LIMIT=6, остават active заради isLocked guard-а - държат
// слот от 169+ опашка. ЧИСТО НАБЛЮДАТЕЛНО - НЕ променя shouldMrMemberExit,
// НЕ изхвърля никого. Три ПАРАЛЕЛНИ хипотетични прага (не един избран
// предварително) - sample-ът е твърде малък (в момента 2 случая) за
// статистическа увереност по кой точно праг би бил правилен, ако изобщо
// някога се реши да стане реален (отделна, бъдеща, доказателствена стъпка -
// "без промяна на аналитичните прагове преди доказателства").
const MR_LOCKED_WEAK_STREAK_SHADOW_LIMITS = [10, 15, 20];
// Пише се ЕДНОКРАТНО в member.lockedWeakStreakShadow (персистиран със
// съществуващия saveMrPool - НЕ нов KV namespace/endpoint, нулев нов
// read/write) - timestamp-ът на тика, в който weakStreak ПЪРВИ ПЪТ премина
// съответния хипотетичен праг, докато членът остава locked+score:0.
// Нулира се (полето изцяло се маха) при реално възстановяване (unlock или
// score>0) - "ако имаше праг X, членът щеше да е излязъл на тик Y" остава
// валидно само за ТЕКУЩАТА непрекъсната locked+score:0 серия, не натрупва
// грешни сигнали от минали, вече приключени серии.
function applyLockedWeakStreakShadow(member, locked, now) {
  if (locked && (member.lastScore || 0) === 0) {
    const existing = member.lockedWeakStreakShadow;
    const shadow = { ...existing };
    let changed = false;
    for (const limit of MR_LOCKED_WEAK_STREAK_SHADOW_LIMITS) {
      const key = `wouldExitAt${limit}`;
      if (shadow[key] == null && (member.weakStreak || 0) >= limit) { shadow[key] = now; changed = true; }
    }
    return changed ? { ...member, lockedWeakStreakShadow: shadow } : member;
  }
  if (member.lockedWeakStreakShadow) {
    const { lockedWeakStreakShadow, ...rest } = member;
    return rest;
  }
  return member;
}
function buildLockedWeakStreakShadowSummary(pool) {
  const summary = {};
  for (const limit of MR_LOCKED_WEAK_STREAK_SHADOW_LIMITS) {
    summary[`pastLimit${limit}`] = pool.filter(m => m.locked && m.lockedWeakStreakShadow && m.lockedWeakStreakShadow[`wouldExitAt${limit}`] != null).length;
  }
  return summary;
}

// ANALYTICAL RUNNER SHADOW SUMMARY (2026-12-04) - виж коментара над
// updated.matureRunnerShadow в processMrPoolMember по-горе. Чисто
// observability агрегат за /mr-pool - "колко бихме спестили, ако Runner-ът
// съществуваше", computed при четене (не персистиран отделно).
function buildMatureRunnerShadowSummary(pool, now) {
  const activeMature = pool.filter(m => m.active && m.matureRunnerShadow);
  const queued = pool.filter(m => !m.active);
  const oldestMatureAgeMs = activeMature.length
    ? Math.max(...activeMature.map(m => now - m.matureRunnerShadow.wouldHaveReleasedAt))
    : 0;
  const oldestQueuedWaitMs = queued.length
    ? Math.max(...queued.map(m => now - m.enteredAt))
    : 0;
  return {
    currentlyHeldByMature: activeMature.length,
    oldestMatureAgeHours: Math.round((oldestMatureAgeMs / 3600000) * 10) / 10,
    queuedCount: queued.length,
    oldestQueuedWaitHours: Math.round((oldestQueuedWaitMs / 3600000) * 10) / 10,
  };
}

// RECENT FLUSH SHADOW (2026-12-04, виж коментара над извикването в
// runMrPoolAnalysis) - 'flush' е единственият validated силен предиктор
// (69.6%/77.8% win @ 4-6ч, n=120, вече тагнат В РЕАЛНО ВРЕМЕ исторически -
// нулев lookahead риск) измежду наличните tag-outcome типове. Прозорецът е
// избран да съвпада с този validated хоризонт - по-стар flush вече няма
// доказана предиктивна сила тук.
const TAG_OUTCOME_FLUSH_SHADOW_LOOKBACK_MS = 6 * 3600000;
async function buildRecentFlushBySymbol(env, now) {
  const { records } = await loadTagOutcomeRecordsByType(env, 'flush');
  const bySymbol = new Map();
  for (const r of records) {
    if (!r.symbol || r.at == null) continue;
    if (now - r.at > TAG_OUTCOME_FLUSH_SHADOW_LOOKBACK_MS) continue;
    const existing = bySymbol.get(r.symbol);
    if (existing == null || r.at > existing) bySymbol.set(r.symbol, r.at);
  }
  return bySymbol;
}
function buildRecentFlushShadowSummary(pool) {
  const withFlush = pool.filter(m => m.recentFlushShadow);
  return {
    activeCount: withFlush.filter(m => m.active).length,
    queuedCount: withFlush.filter(m => !m.active).length,
  };
}

// HMAC-SHA256 подпис проверка (X-MR-Timestamp + "." + сурово тяло) - виж
// спецификацията т.1. Fail-closed: липсващ MIGRATION_RADAR_SS_SECRET или
// подпис/timestamp несъответствие -> false. Timing-safe сравнение на hex
// низовете (байт по байт, не "early exit" `===`) - подписът е таен материал,
// за разлика от обикновените token сравнения другаде във файла (isValidTvAlertToken).
function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function bufferToHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function verifyMrSignature(env, timestampHeader, rawBody, suppliedSignatureHex, now = Date.now()) {
  const secret = (env.MIGRATION_RADAR_SS_SECRET || '').trim();
  if (!secret) return false; // fail-closed - виж коментара при isValidTvAlertToken по-горе за установения прецедент
  const timestampSec = Number(timestampHeader);
  if (!Number.isFinite(timestampSec)) return false;
  if (Math.abs(now / 1000 - timestampSec) > MR_REPLAY_WINDOW_SEC) return false;
  if (typeof suppliedSignatureHex !== 'string' || !suppliedSignatureHex) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestampSec}.${rawBody}`));
  return timingSafeEqualHex(bufferToHex(sig).toLowerCase(), suppliedSignatureHex.trim().toLowerCase());
}

// Валидира само формата, нужен на SS, за да реши прием/анализ - МНОГО по-тясно
// от пълната mr-event-0.1 схема (MR пази пълната си валидация от своя страна).
function isValidMrEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (!event.id || typeof event.id !== 'string') return false;
  if (!event.symbols || typeof event.symbols !== 'object') return false;
  if (!event.priority || typeof event.priority !== 'number') return false;
  return true;
}
function mrBinanceUsdmSymbol(event) {
  const s = event.symbols && event.symbols.binance_usdm;
  return (typeof s === 'string' && /^[A-Z0-9]{2,20}USDT?$/.test(s)) ? s : null;
}

// ---- MR INTEGRATION - вече активен другаде (без дублиране, спецификация т.4) --
async function findMrAlreadyActive(env, symbol) {
  if (WATCHLIST.some(w => w.symbol === symbol)) return 'core';
  if (env.ALERT_STATE) {
    try {
      const rawPool = await env.ALERT_STATE.get('discoverypool');
      const pool = rawPool ? JSON.parse(rawPool) : [];
      if (pool.some(m => m.symbol === symbol)) return 'discovery';
    } catch (e) { /* не блокира mr-candidate обработката заради счупен discoverypool запис */ }
    // MR POOL DEDUP GAP (2026-12-04, собственикът донесе реален случай -
    // LYNUSDT зае ДВА отделни активни слота едновременно, HYPERUSDT натрупа 3
    // излишни queued дубликата) - findMrAlreadyActive никога не проверяваше
    // собствения ни mrpool, само core(WATCHLIST)/discovery. runMrRewatchAnalysis
    // вече имаше ОТДЕЛНА локална поправка за REWATCH пътя (mrPoolSymbols там),
    // но processMrCandidateEvent (ОСНОВНИЯТ вход за нови MR кандидати) никога
    // не я получи - нов event за символ, вече анализиран от предишен mrpool
    // член, минаваше напълно необезпокоявано.
    // Проверяваме САМО ПРЕДИ-ENTRY членове (!everHadEntry) - втори независим
    // опит за символ, чийто ПРЕДИШЕН mrpool член ВЕЧЕ е узрял (mature/
    // everHadEntry) е отделен, все още нерешен архитектурен въпрос (виж
    // декемврийската директива т.3-5, "Analytical Runner" - дали узрели
    // епизоди трябва да продължават да заемат "already active" статус за
    // символа си) - умишлено НЕ се блокира тук, само недвусмисленото
    // разхищение (паралелен дублиращ анализ на символ, чийто ПРЕДИШЕН опит
    // ВЕЧЕ активно тече, преди дори да стигне ENTRY) се предотвратява.
    try {
      const rawMrPool = await env.ALERT_STATE.get('mrpool');
      const mrPool = rawMrPool ? JSON.parse(rawMrPool) : [];
      if (mrPool.some(m => m.symbol === symbol && !m.everHadEntry)) return 'mrpool';
    } catch (e) { /* не блокира mr-candidate обработката заради счупен mrpool запис */ }
  }
  return null;
}

// SUPERSEDE DORMANT DUPLICATE (06.12, собственикът донесе реален PROM казус
// - MR изпрати НОВ, по-силен priority=1 "coincidence" сигнал за символ, чийто
// ПРЕДИШЕН mrpool член (priority=3 "anomaly", възстановен от
// /mr-pool-orphan-recovery по-рано тоя ден) никога не бе анализиран - findMrAlreadyActive
// видя "вече има PROM в mrpool" и мълчаливо отхвърли по-силния сигнал, точно
// обратното на целта "по-ранни и по-надеждни сигнали, без отслабване на
// защитите"). ЧИСТО bounded upgrade - НЕ пипа CORE/DISCOVERY проверките, НЕ
// пипа член, който вече е показал ПОНЕ един признак на живот (lastCheckedAt/
// firstAnalysisPrice/SETUP) - само "същия символ, НИКОГА докоснат от анализ,
// и новия сигнал е СТРИКТНО по-силен приоритет (по-ниско число)" отстъпва
// мястото си. ENTRY/VETO логиката изобщо не се пипа - само КОЙ епизод заема
// "слота" преди анализа да е започнал.
function isDormantMrPoolMember(member) {
  return !member.everHadSetup && !member.everHadEntry
    && member.firstAnalysisPrice == null && member.lastCheckedAt == null;
}
async function findSupersedableMrPoolMember(env, symbol, newPriority) {
  if (!env.ALERT_STATE || newPriority == null) return null;
  try {
    const rawMrPool = await env.ALERT_STATE.get('mrpool');
    const mrPool = rawMrPool ? JSON.parse(rawMrPool) : [];
    const member = mrPool.find(m => m.symbol === symbol && !m.everHadEntry);
    if (!member || !isDormantMrPoolMember(member)) return null;
    if (member.priority == null || !(newPriority < member.priority)) return null;
    return member;
  } catch (e) { return null; }
}

// ---- MR INTEGRATION - mrpool ранкиране/капацитет (чиста функция) -----------
// Приоритет 1 = най-силен (съвпадение A+B) - виж спецификацията т.1. Ниският
// rank печели активен слот. ПЪРВА ВЕРСИЯ на формулата (виж export-ите по-долу -
// изрично изложена за единични тестове/бъдещо тюнинг с MR сесията, не е
// фиксирана завинаги): priority доминира, score-ът на SS (веднъж изчислен)
// леко измества нагоре по-силните кандидати в рамките на същия priority tier,
// свежестта (ageMin, капнато на 12ч) е финалният tie-break.
//
// ANALYTICAL RUNNER (2026-12-04, т.1 от директивата - "освобождаването на
// капацитет решава достъпа до анализ") - buildMatureRunnerShadowSummary
// (виж по-долу) потвърди на живи данни: 7/8 активни слота държани от ВЕЧЕ
// узрели (everHadEntry) членове, 65 в опашка, най-старото чакане 46.3ч.
// Корен: computeMrRank пре-сортира unlockedMembers ВСЕКИ тик, но нищо не
// пенализира член, който вече е дал ENTRY - узрял член продължава да
// печели ранга си (priority/score/age) срещу чисто нови кандидати
// неограничено. MR_MATURE_RANK_PENALTY измества САМО вече узрелите
// unlocked членове (locked, т.е. с живо setup/armed В МОМЕНТА, са и преди,
// и сега извън тая конкуренция - виж computeMrPoolUpdate) зад всеки
// неузрял кандидат независимо от priority/score - достатъчно голямо да
// доминира priority*1000 диапазона, но член НЕ се изхвърля от пула и пак
// получава слот, щом опашката от неузрели кандидати се изчерпи (чисто
// преразпределение на капацитета, не загуба на видимост - /mr-dynamic-rr
// може да презареди свежа цена за всеки епизод по заявка, без слот).
const MR_MATURE_RANK_PENALTY = 100000;
// FLUSH RANK BONUS (2026-12-04, т.2а от директивата - "използвай наличната
// историческа извадка за ОПТИМИЗИРАНЕ на MR приоритизацията", отвъд само
// shadow наблюдението от PR #235) - 'flush' е единственият validated силен
// предиктор измежду tag-outcome типовете (69.6%/77.8% win @ 4-6ч, n=120,
// виж recentFlushShadow по-горе). member.recentFlushShadow вече е merge-нат
// на пула ПРЕДИ computeMrPoolUpdate (виж runMrPoolAnalysis) - реюзваме
// СЪЩОТО поле, никакви нови заявки/изчисления тук. Магнитудът (200) е
// умишлено МНОГО под priority*1000 диапазона - флъш дава предимство само
// в рамките на същия priority tier (tie-break преди score/age), НЕ го
// позволява да изпревари по-силен (по-нисък priority номер) кандидат без
// флъш - priority си остава доминиращият сигнал.
const MR_FLUSH_RANK_BONUS = 200;
function computeMrRank(member, now) {
  const ageMin = Math.min((now - member.enteredAt) / 60000, 720);
  const scoreBonus = (member.lastScore ?? 0) * 5;
  const maturePenalty = member.everHadEntry ? MR_MATURE_RANK_PENALTY : 0;
  const flushBonus = member.recentFlushShadow ? MR_FLUSH_RANK_BONUS : 0;
  return member.priority * 1000 + ageMin - scoreBonus + maturePenalty - flushBonus;
}

// SHADOW RANK ВАРИАНТИ (2026-12-05, т.1 от директивата - "Вариант F — само в
// shadow режим... сравняваме на един и същ тик сегашното подреждане с F и F
// с ограничен възрастов бонус в рамките на същия приоритет"). ЧИСТИ функции,
// НЕ заместват computeMrRank - подадени само като rankFn параметър на
// computeMrPoolUpdate В SHADOW ИЗЧИСЛЕНИЕТО по-долу (computeMrPoolShadowDiff),
// никога на реалния пул. Произлиза от офлайн сравнителния тест (т.2/5-1083
// исторически кандидата) - там единствен подобри общото покритие (+3.6%) и
// драстично намали чакането на EARLY (887->95 мин p90) без да пипа priority
// 1/2 покритието - но при само ~69% съвпадение с реалните изходи приемаме го
// "перспективен, не доказан" (собственика) - затова живо SHADOW, не реален
// ранг.
//
// F: знакът на възрастовия член обърнат спрямо computeMrRank - чакането
// ПОМАГА, не вреди. При днешните константи (maxAgeMin=720 < priority gap
// 1000) математически НЕ може да прескочи priority tier - но тая граница е
// СЛУЧАЙНА последица от константите, не гарантирана по конструкция.
function rankMrShadowF(member, now) {
  const ageMin = Math.min((now - member.enteredAt) / 60000, 720);
  return member.priority * 1000 - ageMin;
}
// F2: СЪЩАТА идея, но ГАРАНТИРАНА по конструкция (лексикографско подреждане
// priority после -ageMin, чрез множител 1e7 >> всякакъв възможен ageMin) -
// възрастовият бонус структурно НЕ МОЖЕ да прескочи priority tier, независимо
// от бъдещи промени в константите. Точно разликата, която собственика поиска
// да видим "на един и същ тик" срещу F.
function rankMrShadowFBounded(member, now) {
  const ageMin = Math.min((now - member.enteredAt) / 60000, 720);
  return member.priority * 1e7 - ageMin;
}

const MR_SHADOW_RANK_VARIANTS = [
  { key: 'F', rankFn: rankMrShadowF },
  { key: 'F2', rankFn: rankMrShadowFBounded },
];

// Диф МЕЖДУ реалното решение (computeMrPoolUpdate с computeMrRank, вече
// изчислено от caller-а) и всеки shadow вариант - връща САМО различията
// (кой печели/губи слот), НЕ пълното пренаписване на пула. "locked" защитата
// (активен SETUP/ARMED) е безусловна И в реалността, И във shadow варианта
// (computeMrPoolUpdate я прилага ПРЕДИ rankFn сортирането) - затова locked
// членове НИКОГА не се появяват в diff-а, независимо от rankFn.
function computeMrPoolShadowDiff({ currentPool, newCandidates, lockedSymbols, now, capacity = MR_POOL_CAPACITY }) {
  const real = computeMrPoolUpdate({ currentPool, newCandidates, lockedSymbols, now, capacity });
  const realActiveIds = new Set(real.newPool.filter(m => m.active).map(m => m.id));
  const byId = new Map(real.newPool.map(m => [m.id, m]));
  const diffs = [];
  for (const variant of MR_SHADOW_RANK_VARIANTS) {
    const shadow = computeMrPoolUpdate({ currentPool, newCandidates, lockedSymbols, now, capacity, rankFn: variant.rankFn });
    const shadowActiveIds = new Set(shadow.newPool.filter(m => m.active).map(m => m.id));
    const shadowById = new Map(shadow.newPool.map(m => [m.id, m]));
    for (const id of shadowActiveIds) {
      if (realActiveIds.has(id)) continue; // печели слот САМО в shadow-а
      const m = shadowById.get(id);
      diffs.push({ variant: variant.key, id, symbol: m.symbol, priority: m.priority, kind: m.kind,
        waitMin: Math.round((now - m.enteredAt) / 60000), direction: 'gained', at: now });
    }
    for (const id of realActiveIds) {
      if (shadowActiveIds.has(id)) continue; // печели слот САМО в реалността (губи при shadow-а)
      const m = byId.get(id);
      diffs.push({ variant: variant.key, id, symbol: m.symbol, priority: m.priority, kind: m.kind,
        waitMin: Math.round((now - m.enteredAt) / 60000), direction: 'lost', at: now });
    }
  }
  return diffs;
}

const MR_SHADOW_RANK_KV_KEY = 'mrShadowRank';
const MR_SHADOW_RANK_LOG_MAX = 200; // ограничен лог за инспекция - уникалните печели/губи сетове растат отделно, без таван
async function loadMrShadowRank(env) {
  if (!env.ALERT_STATE) return { variants: {}, log: [] };
  const raw = await env.ALERT_STATE.get(MR_SHADOW_RANK_KV_KEY);
  return raw ? JSON.parse(raw) : { variants: {}, log: [] };
}
async function saveMrShadowRank(env, state) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(MR_SHADOW_RANK_KV_KEY, JSON.stringify(state));
}
// Записва ТОЛКОВА diffs (виж т.2 от директивата "записваме само различията"),
// поддържайки УНИКАЛНИ печели/губи сетове по id (не брой тик-решения - виж
// "брой уникални кандидати... не само брой различни решения по тикове").
// ЧИСТА книговодна функция - НИКОГА не вика scanSymbolSignals/processMrPoolMember,
// НИКОГА не пипа mrpool/mrepisode/mrsigstate - само собствения си KV запис.
function applyMrShadowRankDiffs(state, diffs) {
  const next = { variants: { ...state.variants }, log: [...(state.log || [])] };
  for (const d of diffs) {
    const v = next.variants[d.variant] || { everGainedIds: [], everLostIds: [] };
    const gained = new Set(v.everGainedIds);
    const lost = new Set(v.everLostIds);
    if (d.direction === 'gained') gained.add(d.id); else lost.add(d.id);
    next.variants[d.variant] = { everGainedIds: [...gained], everLostIds: [...lost] };
  }
  next.log = [...next.log, ...diffs].slice(-MR_SHADOW_RANK_LOG_MAX);
  return next;
}
async function runMrPoolShadowRank(env, { currentPool, newCandidates, lockedSymbols, now, capacity = MR_POOL_CAPACITY }) {
  try {
    const diffs = computeMrPoolShadowDiff({ currentPool, newCandidates, lockedSymbols, now, capacity });
    if (!diffs.length) return;
    const state = await loadMrShadowRank(env);
    await saveMrShadowRank(env, applyMrShadowRankDiffs(state, diffs));
  } catch (e) { console.error(`MR SHADOW RANK error: ${e.message}`); }
}

// kind==='early' (най-слабия MR tier, под прага) - ВИНАГИ лек режим (15 мин),
// независимо от възрастта - виж спецификацията т.2.6.
function computeMrCheckIntervalMin(member, now) {
  if (member.kind === 'early') return MR_CHECK_INTERVAL_LATE_MIN;
  return (now - member.enteredAt) < MR_EARLY_PHASE_MS ? MR_CHECK_INTERVAL_EARLY_MIN : MR_CHECK_INTERVAL_LATE_MIN;
}

// ---- INTERVAL SHADOW (ВАРИАНТ B, 11.12.2026 - "Variant B продължава към
// практическа SHADOW проверка при реалния аналитичен капацитет", собственика)
// - офлайн симулацията (quality_compare.js, Dec 2-11 исторически dataset)
// вече потвърди 90.1%/2.2%/7.7% caught-in-time/late/never срещу BASELINE
// 85.7%/3.3%/11.0% (+4.2% анализ извиквания). Тук - СЪЩАТА интервална
// функция, но срещу ЖИВИЯ, текущ пул, на всеки реален тик, вместо срещу
// историческа реконструкция.
//
// ЗАЩО НЕ извикваме допълнителен scanSymbolSignals тук - scanSymbolSignals
// пише в СПОДЕЛЕНИ ключове, НЕ изолирани по kvPrefix (tagoutcome:/telemetry:/
// mrlifecycle:/entryenginestagecounts, виж reviewed-ия код по-горе) - "shadow"
// тик на друг kvPrefix би ЗАПИСАЛ дублирани събития в Tag Outcome Tracker/MR
// Outcome Tracker изворите (собственика изрично иска "запазваме натрупаните
// данни", без изкривяване на вече валидираните извадки, напр. flush n=120).
// Затова тук е ЧИСТО observational върху САМОТО pool/schedule книговодство -
// НИКОГА не пипа scanSymbolSignals/известия/истинския nextCheckAt/ранкинга.
//
// Две допълващи се, живи мерки:
// 1. "extra" (computeMrIntervalShadowDiff/runMrIntervalShadowDiff) - реалният
//    ДОПЪЛНИТЕЛЕН capacity разход, който Variant B би консумирал НА ТОЯ ЖИВ
//    ТИК (членове, за които Variant B би поискал анализ, а реалният график -
//    не) - действителна бройка на ЖИВАТА пул композиция, не офлайн оценка.
// 2. "catch delay" (maybeRecordMrIntervalShadowCatch, извикано от
//    processMrPoolMember) - при РЕАЛНОТО първо хващане на setup/armed за
//    kind='early' член, бележи закъснението (now - firstActiveAt) спрямо
//    firstActiveAt - >5 мин значи Variant B е ИМАЛ технически шанс (виж
//    ограничението по-долу) да провери по-рано.
//
// ОГРАНИЧЕНИЕ (изрично, за честност пред собственика): "технически шанс", НЕ
// доказано по-рано хващане - без реален по-ранен scan не знаем дали
// структурното условие е било видимо и в по-ранния shadow момент. Само
// натрупването във времето на 2-те мерки по-горе дава практическа преценка.
function computeMrShadowCheckIntervalB(member, now) {
  if (member.kind === 'early') {
    const sinceActive = now - (member.firstActiveAt ?? now);
    return sinceActive < 15 * 60000 ? MR_CHECK_INTERVAL_EARLY_MIN : MR_CHECK_INTERVAL_LATE_MIN;
  }
  return (now - member.enteredAt) < MR_EARLY_PHASE_MS ? MR_CHECK_INTERVAL_EARLY_MIN : MR_CHECK_INTERVAL_LATE_MIN;
}

// ЧИСТА diff функция - връща shadowDueIds (ВСИЧКИ active членове, за които
// Variant B би поискал анализ тоя тик, независимо дали реалният график СЪЩО
// го иска) и extra (ПОДМНОЖЕСТВОТО, за които РЕАЛНИЯТ график НЕ го иска -
// точната "извънредна" консумация, която Variant B добавя). dueActiveIds е
// точно множеството, което runMrPoolAnalysis вече смята за реалния due тик -
// подадено отвън, за да няма разминаване по кой `now`/pool снимка се ползва.
function computeMrIntervalShadowDiff(pool, dueActiveIds, now) {
  const shadowDueIds = new Set();
  const extra = [];
  for (const m of pool) {
    if (!m.active) continue;
    const shadowNextCheckAt = m.shadowNextCheckAtB ?? m.firstActiveAt ?? m.enteredAt;
    if (now < shadowNextCheckAt) continue;
    shadowDueIds.add(m.id);
    if (!dueActiveIds.has(m.id)) extra.push({ id: m.id, symbol: m.symbol, kind: m.kind, at: now });
  }
  return { shadowDueIds, extra };
}

// Напредва shadowNextCheckAtB САМО за членовете от shadowDueIds (огледално на
// как реалният nextCheckAt се напредва само за dueActive по-долу в
// runMrPoolAnalysis) - за останалите полета връща члена НЕПРОМЕНЕН (same
// reference), за да не разваля ненужно shallow-equality проверки другаде.
function applyMrIntervalShadowAdvance(pool, shadowDueIds, now) {
  if (!shadowDueIds.size) return pool;
  return pool.map(m => shadowDueIds.has(m.id)
    ? { ...m, shadowNextCheckAtB: now + computeMrShadowCheckIntervalB(m, now) * 60000 }
    : m);
}

const MR_INTERVAL_SHADOW_B_KV_KEY = 'mrIntervalShadowB';
const MR_INTERVAL_SHADOW_B_LOG_MAX = 300; // ограничен лог за инспекция - кумулативните брояч/catches растат отделно
async function loadMrIntervalShadowB(env) {
  if (!env.ALERT_STATE) return { extraAnalysisCount: 0, catches: [], log: [] };
  const raw = await env.ALERT_STATE.get(MR_INTERVAL_SHADOW_B_KV_KEY);
  return raw ? JSON.parse(raw) : { extraAnalysisCount: 0, catches: [], log: [] };
}
async function saveMrIntervalShadowB(env, state) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(MR_INTERVAL_SHADOW_B_KV_KEY, JSON.stringify(state));
}
// Орестратор (виж runMrPoolShadowRank по-горе за огледалния прецедент) -
// ЧИСТО книговодно, НИКОГА не хвърля навън (defensive try/catch), НИКОГА не
// вика scanSymbolSignals/processMrPoolMember.
async function runMrIntervalShadowDiff(env, extra) {
  if (!extra.length) return;
  try {
    const state = await loadMrIntervalShadowB(env);
    state.extraAnalysisCount = (state.extraAnalysisCount || 0) + extra.length;
    state.log = [...(state.log || []), ...extra].slice(-MR_INTERVAL_SHADOW_B_LOG_MAX);
    await saveMrIntervalShadowB(env, state);
  } catch (e) { console.error(`MR INTERVAL SHADOW B diff error: ${e.message}`); }
}
// Извикано от processMrPoolMember ПРИ ПЪРВОТО реално хващане на setup/armed
// за kind='early' член (виж hasSetupOrArmed/!member.everHadSetup guard там) -
// бележи закъснението СПРЯМО firstActiveAt, за да видим живо колко от
// реалните EARLY хващания падат В прозореца (5-15 мин), който Variant B
// допълнително покрива, а реалната 15-мин честота НЕ.
async function maybeRecordMrIntervalShadowCatch(env, member, now) {
  if (member.kind !== 'early' || member.firstActiveAt == null) return;
  try {
    const delayMin = Math.round((now - member.firstActiveAt) / 60000);
    const state = await loadMrIntervalShadowB(env);
    state.catches = [...(state.catches || []), { id: member.id, symbol: member.symbol, delayMin, at: now }].slice(-MR_INTERVAL_SHADOW_B_LOG_MAX);
    await saveMrIntervalShadowB(env, state);
  } catch (e) { console.error(`MR INTERVAL SHADOW B catch error: ${e.message}`); }
}
function buildMrIntervalShadowSummary(state) {
  const catches = state.catches || [];
  const caughtWithin5min = catches.filter(c => c.delayMin <= 5).length;
  const caughtInVariantBWindow6to15min = catches.filter(c => c.delayMin > 5 && c.delayMin <= 15).length;
  const caughtBeyond15min = catches.filter(c => c.delayMin > 15).length;
  return {
    extraAnalysisCount: state.extraAnalysisCount || 0,
    catchCount: catches.length,
    caughtWithin5min, caughtInVariantBWindow6to15min, caughtBeyond15min,
  };
}

// Три early-exit причини от спецификацията т.6: "не гоним" (>2xATR без НИКОГА
// да е имало SETUP), "обезсилване" (SETUP е стартирал и бил invalidate-нат от
// самия Entry Engine state machine ≥2 пъти, без нито веднъж да стигне ENTRY -
// member.setupInvalidatedCount, инкрементиран в processMrPoolMember по-долу),
// "поредица слаби оценки" (MR_WEAK_STREAK_LIMIT поредни тика под прага).
// 48ч таванът (MR_POOL_MAX_AGE_MS) е АБСОЛЮТЕН - важи дори за locked членове
// (виж спецификацията т.2.6 "най-много до 48 ч"), затова се проверява ПРЕДИ
// isLocked guard-а, за разлика от DISCOVERY_POOL дизайна, където locked
// членовете са напълно имунизирани (виж computeDiscoveryPoolUpdate по-горе).
function shouldMrMemberExit(member, now, isLocked) {
  if (now - member.enteredAt >= MR_POOL_MAX_AGE_MS) return 'max_age';
  if (isLocked) return null;
  if (!member.everHadSetup && member.firstAnalysisPrice != null && member.firstAnalysisAtr1h > 0 && member.lastPrice != null) {
    const movedAtr = Math.abs(member.lastPrice - member.firstAnalysisPrice) / member.firstAnalysisAtr1h;
    if (movedAtr >= MR_NO_CHASE_ATR_MULT) return 'no_chase';
  }
  if ((member.setupInvalidatedCount || 0) >= 2 && !member.everHadEntry) return 'invalidated';
  if ((member.weakStreak || 0) >= MR_WEAK_STREAK_LIMIT) return 'weak_streak';
  return null;
}

// Орестратор, огледален на computeDiscoveryPoolUpdate по-горе, но с различна
// механика (виж коментарите по-горе защо): без TTL/score-ranking eviction на
// самите queued кандидати - само explicit exit причини по-горе премахват
// член от пула; capacity-то решава САМО active:true/false (queued членове
// остават в пула, "не се изхвърлят", виж спецификацията т.2.3).
function computeMrPoolUpdate({ currentPool, newCandidates, lockedSymbols, now, capacity = MR_POOL_CAPACITY, rankFn = computeMrRank }) {
  const isLocked = (symbol) => !!(lockedSymbols && lockedSymbols.has(symbol));
  const survivors = [];
  const exited = [];
  for (const member of currentPool) {
    const locked = isLocked(member.symbol);
    const exitReason = shouldMrMemberExit(member, now, locked);
    if (exitReason) { exited.push({ ...member, locked, exitReason }); continue; }
    survivors.push(applyLockedWeakStreakShadow({ ...member, locked }, locked, now));
  }
  const pool = [...survivors, ...newCandidates.map((c) => {
    const locked = isLocked(c.symbol);
    return applyLockedWeakStreakShadow({ ...c, locked }, locked, now);
  })];
  const lockedMembers = pool.filter(m => m.locked);
  // rankFn (по подразбиране computeMrRank, НЕПРОМЕНЕНО поведение за реалния
  // пул) - параметризирано единствено за да обслужи SHADOW RANK сравнението
  // по-долу (computeMrPoolShadowDiff), без да дублира partition логиката тук.
  // locked членовете (активен SETUP/ARMED) са извън тая конкуренция И преди,
  // и след тая промяна - защитата им е безусловна, независимо от rankFn.
  const unlockedMembers = pool.filter(m => !m.locked)
    .sort((a, b) => rankFn(a, now) - rankFn(b, now));
  const openSlots = Math.max(0, capacity - lockedMembers.length);
  // firstActiveAt - еднократен timestamp (виж директивата на собственика
  // "измерваме реалното време в опашката... при необходимост ще оптимизираме
  // капацитета") - маркира МОМЕНТА, в който членът за ПЪРВИ път получава
  // активен слот. Заедно с enteredAt дава queueWaitMs (виж processMrPoolMember/
  // admitMrCandidatesAndAnalyze по-долу, където се ползва за episode.metrics).
  const stampActive = (m, isActive) => (isActive && m.firstActiveAt == null)
    ? { ...m, active: true, firstActiveAt: now }
    : { ...m, active: isActive };
  const newPool = [
    ...lockedMembers.map(m => stampActive(m, true)),
    ...unlockedMembers.map((m, idx) => stampActive(m, idx < openSlots)),
  ];
  return { newPool, exited };
}

// MRPOOL ADMISSION WRITE-AHEAD LOG (06.12, собственикът поиска отстраняване
// на "PROM queued, без активен запис в MR pool" - пълният одит показа 119 от
// последните 200 скорошни кандидата в СЪЩАТА съдба: status='queued',
// ss.first_analysis=null, И липсва от живия mrpool съвсем - не просто
// изчакващи в опашката (queuedCount на живо беше 0, а не 119).
//
// КОРЕН НА ПРОБЛЕМА: admitMrCandidatesAndAnalyze (webhook, по кандидат) И
// runMrPoolAnalysis (периодичен тик) правят НЕЗАЩИТЕН read-modify-write на
// ЕДИН споделен 'mrpool' KV ключ - без заключване/CAS. Ако runMrPoolAnalysis
// (който може да отнеме секунди - processMrPoolMember прави реални fetch-и
// за всеки active член) прочете пула ПРЕДИ webhook-ът да е записал новия
// кандидат, после webhook-ът запише своя newPool, а СЛЕД това
// runMrPoolAnalysis довърши и запише СВОЯ newPool (пресметнат от стар read,
// без новия кандидат) - webhook-ът записа се ГУБИ мълчаливо, без грешка.
// Обратното (webhook записва последно) също губи runMrPoolAnalysis-ова
// актуализация. Точно тоя "lost update" обяснява защо само 2 члена (от
// капацитет 15) оцеляваха активни в живия пул, докато episode записите за
// останалите 119 си стоят "queued" завинаги.
//
// ФИКС (durable backstop, НЕ CAS/lock - Workers KV няма такъв примитив, а
// Durable Object би била нова инфраструктура/разход, неодобрена):
// admitMrCandidatesAndAnalyze ПЪРВО пише ВСЕКИ admitted кандидат на свой
// СОБСТВЕН KV ключ (mrpoolpending:{id} - независим PUT, без read-modify-
// write, затова НЕ може да се загуби в same-key race), ПРЕДИ да опита
// обичайния "бърз път" (непроменена логика/ранкинг по-долу - "незабавен
// анализ" спецификацията остава същата за uncontested случая). Ако бързият
// път спечели competition-а, кандидатът влиза в mrpool веднага, точно както
// досега. Ако ГО ЗАГУБИ (презаписан мълчаливо) - следващият runMrPoolAnalysis
// тик (виж drainMrPoolPending wiring-а там) ГАРАНТИРАНО го намира (защото
// pending ключът му е durable, независим) и го добавя като newCandidate,
// със ЗАПАЗЕН оригинален enteredAt - queueWaitMs/ранкинг остават коректни,
// само първият реален анализ се отлага с до ~един тик (минути, не "никога").
// ЗЕРО промяна на computeMrPoolUpdate/ранкинг/capacity логиката - чисто
// durability backstop.
function mrPoolPendingKey(id) {
  return `mrpoolpending:${id}`;
}
async function writeMrPoolPending(env, candidates) {
  if (!env.ALERT_STATE || !candidates.length) return;
  await Promise.all(candidates.map(c => env.ALERT_STATE.put(mrPoolPendingKey(c.id), JSON.stringify(c))));
}
// currentPoolIds - members ВЕЧЕ в живия пул (бързия път е спечелил за тях) -
// техните pending ключове само се чистят (staleKeys), НЕ се преповтарят като
// newCandidate (би създало дубликат със същия id в pool масива).
async function drainMrPoolPending(env, currentPoolIds) {
  if (!env.ALERT_STATE) return { recovered: [], staleKeys: [] };
  let allKeys = [];
  let cursor;
  do {
    const listResult = await env.ALERT_STATE.list({ prefix: 'mrpoolpending:', cursor, limit: 1000 });
    allKeys.push(...listResult.keys);
    cursor = listResult.list_complete ? undefined : listResult.cursor;
  } while (cursor);
  const recovered = [];
  const staleKeys = [];
  for (const k of allKeys) {
    const id = k.name.slice('mrpoolpending:'.length);
    staleKeys.push(k.name); // и спечелените, и възстановените се чистят СЛЕД успешен save - виж wiring-а.
    if (currentPoolIds.has(id)) continue;
    const raw = await env.ALERT_STATE.get(k.name);
    if (!raw) continue;
    try { recovered.push(JSON.parse(raw)); } catch (e) { /* повреден запис - изхвърляме, не блокираме дрейна */ }
  }
  return { recovered, staleKeys };
}

// ДОПЪЛНИТЕЛНА защита (defense-in-depth, покрай pending write-ahead log-а
// по-горе) - преди всеки saveMrPool, преизчита живия пул и "осинови" членове,
// които ВЕЧЕ са там, но липсват от нашия локално пресметнат пул (друг
// паралелен writer ги е добавил МЕЖДУ нашия read и тоя save) - пренасят се
// НЕПИПНАТИ, вместо да изчезнат при overwrite. НЕ решава обратния случай
// (поле на member, присъстващ И в двата пула, обновено от другия writer -
// нашата локална версия печели за тоя член тоя цикъл) - но тоя случай е
// самолечим на следващия тик (member пак се анализира), за разлика от изцяло
// изгубен нов кандидат, затова pending log-ът по-горе остава основната
// защита за НЕГО.
// baselinePool - пулът, прочетен ПРЕДИ нашето изчисление (ПРЕДИ
// computeMrPoolUpdate) - нужен, за да различим "член, КОЙТО СМЕ премахнали
// НАПРАВО ние тоя цикъл" (присъства в baseline, липсва от working - ЛЕГИТИМНО
// премахване, НЕ го връщаме) от "член, добавен от ДРУГ паралелен writer
// между нашия read и тоя save" (липсва и от baseline, И от working -
// действително нов, осиновяваме го). Без baseline, mergeMissingPoolMembers
// би върнал ВСЕКИ легитимно излязъл член (напр. weak_streak/max_age изход) -
// точно обратното на целта (виж regression теста "СТАТУС МОНОТОННОСТ").
function mergeMissingPoolMembers(freshPool, baselinePool, workingPool) {
  const baselineIds = new Set(baselinePool.map(m => m.id));
  const workingIds = new Set(workingPool.map(m => m.id));
  const missing = freshPool.filter(m => !baselineIds.has(m.id) && !workingIds.has(m.id));
  return missing.length ? [...workingPool, ...missing] : workingPool;
}
async function saveMrPoolSafely(env, baselinePool, workingPool) {
  const fresh = await loadMrPool(env);
  const merged = mergeMissingPoolMembers(fresh, baselinePool, workingPool);
  await saveMrPool(env, merged);
  return merged;
}

async function loadMrPool(env) {
  if (!env.ALERT_STATE) return [];
  const raw = await env.ALERT_STATE.get('mrpool');
  return raw ? JSON.parse(raw) : [];
}
async function saveMrPool(env, pool) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put('mrpool', JSON.stringify(pool));
}

// MR POOL DEDUP CLEANUP (2026-12-04, т.1 от директивата - еднократно
// почистване на старите дубликати ОТПРЕДИ PR #224) - собственикът изрично
// поиска избора на "кой остава" да отчита АКТУАЛНОСТ, SETUP/ARMED/ENTRY
// прогрес И НЕЗАВИСИМОСТТА на епизодите, не само най-новия enteredAt.
// Независимост: двама mature (ss.entry) членове на СЪЩИЯ символ с различна
// посока ИЛИ съществено различна входна цена (над MR_POOL_DEDUP_PRICE_
// TOLERANCE_PCT) представляват ДВЕ отделни пазарни възможности, НЕ дубликат
// - и двата се пазят, само се докладват. Иначе (еднаква посока+близка
// цена, или всички pre-entry) - избираме ЕДИН да остане: mature > pre-entry
// (пазим "полезното наблюдение след ENTRY"), после ARMED > SETUP > нищо
// (прогрес), после най-скоро проверен/влязъл (актуалност). Губещите се
// премахват от mrpool - mrepisode: записите, сигналите и резултатите
// остават НЕПИПНАТИ (виж /mr-pool-dedup-cleanup по-долу за това как се
// отразява излизането върху самия episode).
const MR_POOL_DEDUP_PRICE_TOLERANCE_PCT = 1;
async function planMrPoolDedupCleanup(env, pool) {
  const bySymbol = new Map();
  for (const m of pool) {
    if (!bySymbol.has(m.symbol)) bySymbol.set(m.symbol, []);
    bySymbol.get(m.symbol).push(m);
  }
  const toRemove = [];
  const groups = [];
  const stageRank = (episode) => episode?.ss?.armed ? 2 : episode?.ss?.setup ? 1 : 0;
  const actuality = (member) => member.lastCheckedAt ?? member.enteredAt ?? 0;
  for (const [symbol, members] of bySymbol) {
    if (members.length < 2) continue;
    const items = [];
    for (const m of members) {
      const episode = await loadMrEpisode(env, m.id);
      items.push({ member: m, episode, entry: episode?.ss?.entry ?? null });
    }
    const matureItems = items.filter(x => x.entry);
    const preEntryItems = items.filter(x => !x.entry);
    // Клъстеризираме САМО mature членовете по независимост (посока + цена в
    // рамките на толеранса) - различна посока/далечна цена = ДВЕ отделни
    // пазарни възможности, не дубликат (виж коментара над функцията).
    const matureClusters = [];
    for (const item of matureItems) {
      const match = matureClusters.find(c =>
        c.representativeEntry.direction === item.entry.direction &&
        c.representativeEntry.price > 0 &&
        Math.abs(item.entry.price - c.representativeEntry.price) / c.representativeEntry.price * 100 <= MR_POOL_DEDUP_PRICE_TOLERANCE_PCT);
      if (match) match.items.push(item);
      else matureClusters.push({ items: [item], representativeEntry: item.entry });
    }
    const survivorsPerCluster = [];
    for (const cluster of matureClusters) {
      const sorted = [...cluster.items].sort((a, b) => actuality(b.member) - actuality(a.member));
      const keep = sorted[0];
      const losers = sorted.slice(1);
      for (const loser of losers) toRemove.push({ id: loser.member.id, symbol, keptId: keep.member.id, reason: 'duplicate_mature_same_signal' });
      if (losers.length > 0) groups.push({ symbol, kept: keep.member.id, removed: losers.map(x => x.member.id), independent: false });
      survivorsPerCluster.push(keep);
    }
    if (matureClusters.length > 1) {
      for (const survivor of survivorsPerCluster) groups.push({ symbol, kept: survivor.member.id, removed: [], independent: true });
    }
    if (matureClusters.length > 0) {
      // Pre-entry членове на символ, който ВЕЧЕ има mature сигнал - излишни
      // ("запазваме историята и полезното наблюдение след ENTRY" - mature-ия
      // се пази, не-узрелите сиблинги вече не добавят стойност).
      const primaryKeep = survivorsPerCluster[0];
      for (const item of preEntryItems) toRemove.push({ id: item.member.id, symbol, keptId: primaryKeep.member.id, reason: 'superseded_by_mature' });
      if (preEntryItems.length > 0) groups.push({ symbol, kept: primaryKeep.member.id, removed: preEntryItems.map(x => x.member.id), independent: false });
    } else if (preEntryItems.length > 1) {
      const sorted = [...preEntryItems].sort((a, b) => {
        const rankDiff = stageRank(b.episode) - stageRank(a.episode);
        return rankDiff !== 0 ? rankDiff : actuality(b.member) - actuality(a.member);
      });
      const keep = sorted[0];
      const losers = sorted.slice(1);
      for (const loser of losers) toRemove.push({ id: loser.member.id, symbol, keptId: keep.member.id, reason: 'duplicate_pre_entry' });
      groups.push({ symbol, kept: keep.member.id, removed: losers.map(x => x.member.id), independent: false });
    }
  }
  return { toRemove, groups };
}

// MR POOL ORPHAN RECOVERY (06.12, еднократно почистване на историческите
// жертви на race-а - виж коментара над writeMrPoolPending/drainMrPoolPending
// по-горе за пълния технически контекст). Одитът (/mr-episodes последните
// 200 записа) показа 119 episode-а със status='queued'/ss.first_analysis=
// null, ВСИЧКИ отсъстващи от живия mrpool съвсем - бъдещите admission-и вече
// се самолекуват (pending log), но тия ИСТОРИЧЕСКИ жертви нямат pending
// запис (създадени преди фикса) и биха си стояли "queued" завинаги без тая
// еднократна стъпка. Чиста функция - episode с age >= MR_POOL_MAX_AGE_MS се
// третира като вече просрочен (щеше да излезе с 'max_age', ако въобще беше
// влязъл в пула) - само housekeeping на episode статуса, НЕ влиза в пула.
// По-младите се връщат в пула като обикновен newCandidate (ТОЧНО същия
// candidate shape като processMrCandidateEvent) - минават през нормалния
// ранкинг/capacity, никакъв специален "прескок на реда".
function planMrPoolOrphanRecovery(episodes, livePoolIds, now, maxAgeMs = MR_POOL_MAX_AGE_MS) {
  const toRecover = [];
  const toExpire = [];
  for (const ep of episodes) {
    if (ep.status !== 'queued') continue;
    if ((ep.ss?.first_analysis ?? null) != null) continue;
    if (livePoolIds.has(ep.id)) continue; // не е всъщност осиротял - бързият път го е приел нормално.
    const enteredAt = ep.ss?.received ?? (ep.mr?.sent != null ? ep.mr.sent * 1000 : null);
    if (enteredAt == null) continue; // без надежден timestamp - не пипаме, housekeeping-ът не е сигурен достатъчно.
    if (now - enteredAt >= maxAgeMs) {
      toExpire.push({ id: ep.id, symbol: ep.symbol, enteredAt });
    } else {
      toRecover.push({
        id: ep.id, symbol: ep.symbol, kind: ep.kind ?? null, priority: ep.priority,
        enteredAt, active: false, lastScore: null, lastPrice: ep.mr?.price ?? null,
        weakStreak: 0, everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
        firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: now,
      });
    }
  }
  return { toRecover, toExpire };
}

// ═══ MR REWATCH/RE-ARM (2026-11-30, директива на собственика след EUL
// случая - "NO_CHASE да забранява преследването на цената, но да не
// прекратява окончателно наблюдението") ════════════════════════════════════
// ПРИНЦИПИ (одобрени от собственика):
// (1) Прилага се САМО за no_chase изходи БЕЗ нито един SETUP до момента
//     (точно EUL случая - движението изпреварва анализа, не Entry Engine-ът
//     го е разгледал и отхвърлил - виж shouldEnterRewatch по-долу).
// (2) Отделен, капацитет-декуплиран "пул" (собствен KV ключ `mrrewatch`,
//     НЕ пипа mrpool/MR_POOL_CAPACITY=8) - rewatch кандидатите НЕ се борят
//     за капацитет с активните/нови MR кандидати.
// (3) НУЛЕВА нова detection логика - всеки due rewatch член минава през
//     СЪЩИЯ processMrPoolMember(env, member, now), което вече реюзва
//     scanSymbolSignals('mrsigstate') + целия SETUP/ARMED/ENTRY/Ф3 път.
//     Re-admission-ът е само ВРЕМЕВА възможност за нов поглед - решението
//     дали условията наистина са узрели си остава 100% на Entry Engine-а
//     (без автоматично отваряне на позиция, без нов изфабрикуван "change
//     score").
// (4) Двупосочно - matureEntry/Entry Engine-ът решава LONG/SHORT наново,
//     напълно независимо от посоката на оригиналното "прегонено" движение.
// (5) Ограничен жизнен цикъл (MR_REWATCH_MAX_AGE_MS, по-кратък от MR_POOL_
//     MAX_AGE_MS) + отделен капацитет (MR_REWATCH_CAPACITY) - "без
//     безкрайни цикли": `shouldEnterRewatch` се вика САМО от runMrPoolAnalysis
//     (основния pool-изход), НИКОГА от самия rewatch тик - структурно
//     гарантира "най-много ЕДИН rewatch цикъл на оригинален епизод".
// (6) Нов, отделен child епизод (rewatchOf линк) - оригиналният епизод си
//     пази историята ("exited"/"no_chase") непокътната, виж спецификацията
//     "пазим натрупаните данни".
// (7) findMrAlreadyActive проверка преди всеки re-check - "без дублирани
//     входове", ако символът вече е активен другаде (core/discovery/mrpool).
const MR_REWATCH_CAPACITY = 20;
const MR_REWATCH_CHECK_INTERVAL_MIN = MR_CHECK_INTERVAL_LATE_MIN; // реюз на съществуващата по-бавна cadence (15мин), без нова magic константа
const MR_REWATCH_MAX_AGE_MS = 24 * 3600000; // половината от MR_POOL_MAX_AGE_MS(48ч) - по-кратък, изрично ограничен прозорец
// WEAK_STREAK REWATCH (2026-11-30, директива на собственика - "разграничи
// слаб В МОМЕНТА кандидат от окончателно изгубил потенциал, но с контролирана
// експериментална логика" - виж wakeWeakStreakRewatchEntries по-долу).
// MR_REWATCH_WEAK_STREAK_COOLDOWN_MS=1ч - реюз на MR cron cadence (вижте
// handoff.py/issue #64 discussion-а: MR праща batch-ове на hourly tick), не
// изфабрикуван праг - по-кратък cooldown не би хванал нищо ново от MR.
const MR_REWATCH_WEAK_STREAK_COOLDOWN_MS = 3600000;
const MR_REWATCH_WEAK_STREAK_MAX_RETRIES = 2; // "ограничен брой повторни опити"

// Чиста функция - кога изход от основния пул квалифицира за rewatch.
// Разширено 30.11 (отворен въпрос на собственика) - вече и 'invalidated'
// изходи (SETUP/ARMED е имало, но Entry Engine state machine-ът сам го е
// нулирал >=2 пъти без ENTRY) - "ако последващата пазарна структура
// оправдава нова оценка". НЕ въвеждаме нов "структурна промяна" score тук -
// same принцип както при no_chase: не гейтваме с изфабрикуван праг, просто
// даваме на Entry Engine нов, ограничен прозорец да прецени САМ (виж
// runMrRewatchAnalysis - същата scanSymbolSignals/processMrPoolMember пътека).
// Разширено 30.11 (втора директива - "одобрявам разширяването на REWATCH и
// за weak_streak, но с контролирана експериментална логика") - за разлика от
// no_chase/invalidated, weak_streak rewatch ВЛИЗА dormant (виж
// buildRewatchListEntry) - НЕ тръгва да тиктака веднага, чака РЕАЛЕН нов MR
// сигнал за същия символ (wakeWeakStreakRewatchEntries), вместо да
// прахосва ресурс в блайнд повторен анализ на вече показал се като слаб
// кандидат.
function shouldEnterRewatch(exitedMember) {
  if (exitedMember.everHadEntry) return false; // никога, ако вече е стигнало до реален ENTRY
  if (exitedMember.exitReason === 'no_chase') return !exitedMember.everHadSetup;
  if (exitedMember.exitReason === 'invalidated') return !!exitedMember.everHadSetup;
  if (exitedMember.exitReason === 'weak_streak') return true;
  return false;
}

// Чист "member"-shaped обект, съвместим директно с processMrPoolMember -
// нулева нова обработваща логика, само ново място за влизане в нея.
// `origin` (по подразбиране exitedMember.exitReason) определя dormant-а -
// weak_streak влиза "заспал" (viz. runMrRewatchAnalysis/
// wakeWeakStreakRewatchEntries), no_chase/invalidated продължават да
// тиктакат веднага, точно както досега.
function buildRewatchListEntry(rewatchEpisodeId, originalEpisodeId, exitedMember, now) {
  const origin = exitedMember.exitReason ?? null;
  const dormant = origin === 'weak_streak';
  // weak_streak произход - ПАЗИ weakStreak-а (вече >= MR_WEAK_STREAK_LIMIT,
  // точно защо е излязъл) - събуждане с ОЩЕ един слаб тик трябва веднага пак
  // да препотвърди weak_streak (не тръгва от 0, което би изглеждало като
  // "подновяване" след само ЕДИН слаб поглед). no_chase/invalidated нулират
  // (непроменено поведение) - тези произходи не са ЗА score history.
  const weakStreak = origin === 'weak_streak' ? (exitedMember.weakStreak || 0) : 0;
  return {
    id: rewatchEpisodeId, originalEpisodeId, symbol: exitedMember.symbol,
    priority: exitedMember.priority, kind: exitedMember.kind,
    enteredAt: now, firstActiveAt: now, active: true,
    lastScore: null, lastPrice: null, lastCheckedAt: null, weakStreak,
    everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
    firstAnalysisPrice: null, firstAnalysisAtr1h: null,
    nextCheckAt: now, expiresAt: now + MR_REWATCH_MAX_AGE_MS,
    origin, dormant, retryCount: 0, lastRetryAt: null,
    // baseline - само observability (виж runMrRewatchAnalysis) - НЕ гейтва
    // дали се прави re-check, само пази "откъде тръгнахме" за бъдещ анализ.
    baseline: { price: exitedMember.lastPrice ?? null, atr1h: exitedMember.firstAnalysisAtr1h ?? null, exitedAt: now },
  };
}

// Нов, ОТДЕЛЕН child епизод - виж принцип (6) по-горе. Пази пълния
// оригинален MR context (mr.*, coin/base/signs) за справка, собствено ss
// жизнено поле, rewatchOf линк за проследимост в двете посоки.
function buildRewatchEpisode(originalEpisode, rewatchEpisodeId, now) {
  return {
    id: rewatchEpisodeId, symbol: originalEpisode.symbol, coin: originalEpisode.coin, base: originalEpisode.base,
    kind: originalEpisode.kind, level: originalEpisode.level, priority: originalEpisode.priority,
    signs: originalEpisode.signs, mr: { ...originalEpisode.mr },
    ss: { received: now, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
    already_in: null, status: 'queued', exitReason: null, exitedAt: null,
    rewatchOf: originalEpisode.id,
  };
}

async function loadMrRewatchList(env) {
  if (!env.ALERT_STATE) return [];
  const raw = await env.ALERT_STATE.get('mrrewatch');
  return raw ? JSON.parse(raw) : [];
}
async function saveMrRewatchList(env, list) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put('mrrewatch', JSON.stringify(list));
}

// Чиста функция - капацитет + "без дублирани входове" (вече има rewatch за
// СЪЩИЯ оригинален епизод -> игнорира тихо, НЕ презаписва).
function addRewatchEntry(currentList, newEntry, capacity = MR_REWATCH_CAPACITY) {
  if (currentList.some(e => e.originalEpisodeId === newEntry.originalEpisodeId)) return currentList;
  if (currentList.length >= capacity) return currentList;
  return [...currentList, newEntry];
}

// Орестратор за scheduled() - огледален на runMrPoolAnalysis, но върху
// mrrewatch списъка (НЕ mrpool), със собствени капацитет/живот/cooldown
// правила. API разход = ТОЧНО 1 scanSymbolSignals извикване на due член,
// същото като при обикновен активен pool член - без нови fetch функции.
async function runMrRewatchAnalysis(env, now = Date.now()) {
  if (!env.ALERT_STATE) return;
  try {
    let list = await loadMrRewatchList(env);
    if (!list.length) return;
    // findMrAlreadyActive проверява само core(WATCHLIST)/discovery - НЕ
    // собствения ни mrpool, затова го четем отделно тук ("без дублирани
    // входове" трябва да включва и активните MR кандидати, не само CORE/
    // DISCOVERY).
    const mrPoolSymbols = new Set((await loadMrPool(env)).filter(m => m.active).map(m => m.symbol));
    const survivors = [];
    for (const entry of list) {
      if (now >= entry.expiresAt) {
        const ep = await loadMrEpisode(env, entry.id);
        if (ep && ep.status !== 'mature' && !ep.exitReason) { ep.status = 'exited'; ep.exitReason = 'rewatch_expired'; ep.exitedAt = now; await saveMrEpisode(env, ep); }
        continue; // изтекъл жизнен цикъл - премахва се от списъка, НЕ влиза пак (виж принцип 5).
      }
      // Dormant (weak_streak произход) - НЕ тиктака на таймер, чака РЕАЛЕН
      // нов MR сигнал (wakeWeakStreakRewatchEntries, викан от
      // admitMrCandidatesAndAnalyze) - "контрол на ресурсите", без блайнд
      // повторен анализ на вече показал се като слаб кандидат.
      if (entry.dormant) { survivors.push(entry); continue; }
      if (now < (entry.nextCheckAt ?? 0)) { survivors.push(entry); continue; }
      const alreadyIn = mrPoolSymbols.has(entry.symbol) ? 'mrpool' : await findMrAlreadyActive(env, entry.symbol);
      if (alreadyIn) {
        const ep = await loadMrEpisode(env, entry.id);
        if (ep && ep.status !== 'mature' && !ep.exitReason) { ep.status = 'exited'; ep.exitReason = `already_in_${alreadyIn}`; ep.exitedAt = now; await saveMrEpisode(env, ep); }
        continue; // "без дублирани входове" - символът вече е активен другаде.
      }
      const sigstate = await loadSymbolState(env, entry.symbol, 'mrsigstate');
      const locked = !!(sigstate.setup || sigstate.armed || sigstate.trendSetup || sigstate.trendArmed);
      const updated = await processMrPoolMember(env, entry, now);
      if (updated.everHadEntry) continue; // узрял - episode вече 'mature', излиза от rewatch обвивката.
      const exitReason = shouldMrMemberExit(updated, now, locked);
      if (exitReason) {
        const ep = await loadMrEpisode(env, entry.id);
        if (ep && ep.status !== 'mature' && !ep.exitReason) { ep.status = 'exited'; ep.exitReason = exitReason; ep.exitedAt = now; await saveMrEpisode(env, ep); }
        continue;
      }
      updated.nextCheckAt = now + MR_REWATCH_CHECK_INTERVAL_MIN * 60000;
      survivors.push(updated);
    }
    await saveMrRewatchList(env, survivors);
  } catch (e) { console.error(`MR REWATCH analysis error: ${e.message}`); }
}

// "Събуждане" на dormant weak_streak rewatch записи при РЕАЛЕН нов MR сигнал
// за същия символ (директива на собственика - "допускай условно повторно
// наблюдение при продължаващи значими MR аномалии... повторно засилване на
// OI/funding/оборот/ценови импулс... нова структура" - самият факт, че MR
// праща НОВО събитие за символа, Е потвърждението на всичко това: MR вече
// е приложил своя detection логика и е решил да го маркира отново - ние не
// преизмисляме отделна OI/funding проверка тук). Викана от
// admitMrCandidatesAndAnalyze за ВСЕКИ прясно приет batch - API разход =
// ТОЧНО 1 допълнително scanSymbolSignals извикване НА СЪБУДЕН запис (не на
// всеки dormant запис всеки тик, точно обратното на блайнд polling-а).
// Bounded: cooldown (MR_REWATCH_WEAK_STREAK_COOLDOWN_MS) + ограничен брой
// опити (MR_REWATCH_WEAK_STREAK_MAX_RETRIES) - "без безкрайни цикли".
async function wakeWeakStreakRewatchEntries(env, candidates, now = Date.now()) {
  if (!env.ALERT_STATE || !candidates?.length) return;
  try {
    const list = await loadMrRewatchList(env);
    const dormantBySymbol = new Map(list.filter(e => e.dormant).map(e => [e.symbol, e]));
    if (!dormantBySymbol.size) return;
    let changed = false;
    const next = [];
    for (const entry of list) {
      if (!entry.dormant || !dormantBySymbol.has(entry.symbol) || dormantBySymbol.get(entry.symbol) !== entry) { next.push(entry); continue; }
      const candidate = candidates.find(c => c.symbol === entry.symbol);
      if (!candidate) { next.push(entry); continue; }
      changed = true;
      const cooldownOk = now - (entry.lastRetryAt ?? entry.enteredAt) >= MR_REWATCH_WEAK_STREAK_COOLDOWN_MS;
      if (!cooldownOk) { next.push(entry); continue; } // прясен сигнал, но cooldown-ът още не е изтекъл - остава dormant, без харчене на API извикване.
      if (entry.retryCount >= MR_REWATCH_WEAK_STREAK_MAX_RETRIES) {
        const ep = await loadMrEpisode(env, entry.id);
        if (ep && ep.status !== 'mature' && !ep.exitReason) { ep.status = 'exited'; ep.exitReason = 'rewatch_weak_streak_retries_exhausted'; ep.exitedAt = now; await saveMrEpisode(env, ep); }
        continue; // "ограничен брой повторни опити" - изчерпан, изпада от rewatch (окончателно изгубил потенциал).
      }
      const woken = { ...entry, dormant: false, retryCount: entry.retryCount + 1, lastRetryAt: now };
      const updated = await processMrPoolMember(env, woken, now);
      if (updated.everHadEntry) continue; // узрял - вече 'mature', излиза от rewatch обвивката.
      // СЪЩАТА locked проверка като основния rewatch тик (runMrRewatchAnalysis)
      // - ако току-що събуденият поглед веднага доведе до SETUP/ARMED, не
      // позволяваме weak_streak/no_chase/invalidated да го изхвърлят на
      // същия дъх.
      const sigstate = await loadSymbolState(env, entry.symbol, 'mrsigstate');
      const locked = !!(sigstate.setup || sigstate.armed || sigstate.trendSetup || sigstate.trendArmed);
      const exitReason = shouldMrMemberExit(updated, now, locked);
      if (exitReason === 'weak_streak') {
        // Веднага пак weak_streak на СЪЩИЯ поглед - все още слаб В МОМЕНТА,
        // връща се dormant, чака следващ реален сигнал (bounded от
        // retryCount по-горе).
        next.push({ ...updated, dormant: true, retryCount: woken.retryCount, lastRetryAt: woken.lastRetryAt });
        continue;
      }
      if (exitReason) {
        // Друг изход (no_chase/invalidated/max_age) - следва СЪЩИТЕ принципи
        // като обикновен rewatch изход (виж runMrPoolAnalysis) - структурно
        // "най-много един допълнителен цикъл".
        const ep = await loadMrEpisode(env, entry.id);
        if (ep && ep.status !== 'mature' && !ep.exitReason) { ep.status = 'exited'; ep.exitReason = exitReason; ep.exitedAt = now; await saveMrEpisode(env, ep); }
        continue;
      }
      // Няма изход - РЕАЛЕН знак на живот (score>=1, weakStreak нулиран, или
      // поне не е стигнал пак лимита) - преминава в НОРМАЛЕН, активно
      // тиктакащ rewatch запис (точно като no_chase/invalidated), вместо пак
      // да заспи - заслужил е истински продължен поглед, не само еднократен.
      next.push({ ...updated, dormant: false, retryCount: woken.retryCount, lastRetryAt: woken.lastRetryAt, nextCheckAt: now + MR_REWATCH_CHECK_INTERVAL_MIN * 60000 });
    }
    if (changed) await saveMrRewatchList(env, next);
  } catch (e) { console.error(`MR REWATCH weak_streak wake error: ${e.message}`); }
}

// ---- MR INTEGRATION - mrepisode telemetry (огледално на discoveryepisode) --
function buildMrEpisodeFromEvent(event, binanceSymbol, now) {
  return {
    id: event.id, symbol: binanceSymbol, coin: event.coin ?? null, base: event.base ?? null,
    kind: event.kind ?? null, level: event.level ?? null, priority: event.priority ?? null,
    signs: event.signs ?? null,
    mr: {
      first_sign: event.times?.first_sign ?? null,
      detected: event.times?.detected ?? null,
      sent: event.times?.sent ?? null,
      price: event.price ?? null, score: event.score ?? null,
    },
    ss: { received: now, first_analysis: null, setup: null, armed: null, entry: null, signal_sent: null, vetoCount: 0, lastVeto: null },
    already_in: null, status: 'queued', exitReason: null, exitedAt: null,
  };
}
async function saveMrEpisode(env, episode) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(`mrepisode:${episode.id}`, JSON.stringify(episode));
}
async function loadMrEpisode(env, id) {
  if (!env.ALERT_STATE) return null;
  const raw = await env.ALERT_STATE.get(`mrepisode:${id}`);
  return raw ? JSON.parse(raw) : null;
}

// SYMBOL INDEX (2026-12-03, РЕАЛНА находка - собственикът донесе реални
// Telegram съобщения за CKB/GRVT/VANA, но /mr-episodes?symbol=... връщаше
// 0/непълни резултати заради truncated:true - mrepisode: записите вече
// надвишават MAX_KEYS_SCANNED=500, а KV .list() връща ключовете в
// лексикографски, НЕ хронологичен ред, затова конкретен символ може изцяло
// да падне извън "първите 500" без никаква връзка с реалното съществуване
// на записа). ЧИСТО добавъчен, O(1) lookup механизъм ПО СИМВОЛ - НЕ пипа
// съществуващата mrepisode:/mrevent: схема. Нарочно ДРУГ префикс
// (`mrsymidx:`, НЕ `mrepisode:...`) - да не влиза в СЪЩИЯ listKvKeysWithTruncation
// scan по-долу (би го замърсил/утежнил допълнително). Пишем САМО при
// СЪЗДАВАНЕ на нов епизод (processMrCandidateEvent/REWATCH child), НЕ при
// всяко следващо saveMrEpisode обновление - за да не утроим KV четене/запис
// на всеки тик (виж "контрол на ресурсите").
const MR_EPISODE_SYMBOL_INDEX_MAX = 30; // достатъчно за ВСИЧКИ независими опити на един символ досега наблюдавани (YB=3, FIGHT/EVAA и т.н.) - FIFO, най-старите отпадат първи
function mrEpisodeSymbolIndexKey(symbol) {
  return `mrsymidx:${symbol}`;
}
async function appendMrEpisodeSymbolIndex(env, symbol, episodeId) {
  if (!env.ALERT_STATE || !symbol || !episodeId) return;
  const key = mrEpisodeSymbolIndexKey(symbol);
  const raw = await env.ALERT_STATE.get(key);
  let ids = raw ? JSON.parse(raw) : [];
  if (ids.includes(episodeId)) return;
  ids.push(episodeId);
  if (ids.length > MR_EPISODE_SYMBOL_INDEX_MAX) ids = ids.slice(ids.length - MR_EPISODE_SYMBOL_INDEX_MAX);
  await env.ALERT_STATE.put(key, JSON.stringify(ids));
}
async function loadMrEpisodesBySymbol(env, symbol) {
  if (!env.ALERT_STATE || !symbol) return [];
  const raw = await env.ALERT_STATE.get(mrEpisodeSymbolIndexKey(symbol));
  const ids = raw ? JSON.parse(raw) : [];
  const episodes = [];
  for (const id of ids) {
    const ep = await loadMrEpisode(env, id);
    if (ep) episodes.push(ep);
  }
  return episodes;
}

// DAY INDEX (2026-12-04, находка на MR→SS 24/48/72ч ретроспективния fork,
// т.3 от декемврийската директива) - /mr-episodes?since=&until= (БЕЗ
// ?symbol=) никога не получи хронологичен индекс като telemetry/cluster/
// rotation/tag-outcome по-горе - продължава да скенира "mrepisode:" плоско
// (MAX_KEYS_SCANNED=500, лексикографски по id, НЕ по време) и филтрира
// since/until СЛЕД сканирането, в паметта. Емпирично потвърдено: since=7
// дни назад връща точно 500 (същия таван като без филтър изобщо) - без
// гаранция, че точно тия 500 са пълната популация в прозореца. Същия клас
// поправка, същия модел като telemetrydayidx: бъкетираме по UTC ден на
// `ss.received` (МОМЕНТЪТ на създаване - никога не се мутира после, само
// ss.setup/armed/entry/... се обновяват върху СЪЩИЯ mrepisode: ключ).
const MR_EPISODE_DAY_INDEX_PREFIX = 'mrepdayidx:';
const MR_EPISODE_DAY_INDEX_MAX_PER_DAY = 2000; // щедро - реален дневен обем е далеко под това
const MR_EPISODE_DAY_RANGE_READ_MAX = 3000;
function mrEpisodeDayBucketKey(atMs) {
  return `${MR_EPISODE_DAY_INDEX_PREFIX}${new Date(atMs).toISOString().slice(0, 10)}`;
}
function mrEpisodeDayBucketKeysInRange(sinceMs, untilMs) {
  const keys = [];
  const start = new Date(new Date(sinceMs).toISOString().slice(0, 10) + 'T00:00:00.000Z');
  const end = new Date(new Date(untilMs).toISOString().slice(0, 10) + 'T00:00:00.000Z');
  for (let d = start; d <= end; d = new Date(d.getTime() + 86400000)) {
    keys.push(`${MR_EPISODE_DAY_INDEX_PREFIX}${d.toISOString().slice(0, 10)}`);
  }
  return keys;
}
async function appendMrEpisodeDayIndex(env, episodeId, atMs) {
  if (!env?.ALERT_STATE || !episodeId || atMs == null) return;
  const bucketKey = mrEpisodeDayBucketKey(atMs);
  const raw = await env.ALERT_STATE.get(bucketKey);
  let ids = raw ? JSON.parse(raw) : [];
  if (ids.includes(episodeId)) return;
  ids.push(episodeId);
  if (ids.length > MR_EPISODE_DAY_INDEX_MAX_PER_DAY) ids = ids.slice(ids.length - MR_EPISODE_DAY_INDEX_MAX_PER_DAY);
  await env.ALERT_STATE.put(bucketKey, JSON.stringify(ids));
}
async function loadMrEpisodesByDayRange(env, sinceMs, untilMs, maxRecords = MR_EPISODE_DAY_RANGE_READ_MAX) {
  if (!env?.ALERT_STATE || sinceMs == null || untilMs == null) return { records: [], truncated: false, totalIndexed: 0 };
  const bucketKeys = mrEpisodeDayBucketKeysInRange(sinceMs, untilMs);
  const bucketRaws = await fetchKeysBatched(env, bucketKeys);
  let allIds = [];
  for (const raw of bucketRaws) {
    if (!raw) continue;
    try { allIds = allIds.concat(JSON.parse(raw)); } catch (e) { /* damaged bucket - skip */ }
  }
  const totalIndexed = allIds.length;
  const truncated = totalIndexed > maxRecords;
  const ids = truncated ? allIds.slice(allIds.length - maxRecords) : allIds;
  const recordRaws = await fetchKeysBatched(env, ids.map(id => `mrepisode:${id}`));
  const records = [];
  for (const raw2 of recordRaws) {
    if (!raw2) continue;
    try { records.push(JSON.parse(raw2)); } catch (e) { /* damaged record - skip */ }
  }
  return { records, truncated, totalIndexed };
}

// ---- MR INTEGRATION - приемане на нови кандидати от /mr-candidate ----------
// Дедуп по event.id (виж спецификацията т.2.1 "повтарящ се id не се обработва
// втори път") - собствен mrevent:{id} архивен запис за ВСЕКИ получен event,
// независимо дали е приет за анализ. upgrade_of (по-високо ниво за вече
// известена монета) се третира като нов event.id (ново mrevent/mrepisode) -
// MR страната отговаря за решението кога праща upgrade_of (виж спецификацията
// т.1 "Повторения"), SS само приема каквото получи.
async function processMrCandidateEvent(env, event, now) {
  if (!env.ALERT_STATE) return { status: 'no_kv' };
  const existingRaw = await env.ALERT_STATE.get(`mrevent:${event.id}`);
  if (existingRaw) return { status: 'duplicate' };
  const binanceSymbol = mrBinanceUsdmSymbol(event);
  if (!binanceSymbol) {
    await env.ALERT_STATE.put(`mrevent:${event.id}`, JSON.stringify({ ...event, receivedAt: now, status: 'no_binance_contract' }));
    return { status: 'no_binance_contract' };
  }
  const alreadyIn = await findMrAlreadyActive(env, binanceSymbol);
  if (alreadyIn) {
    // SUPERSEDE DORMANT DUPLICATE (виж findSupersedableMrPoolMember по-горе)
    // - само за alreadyIn==='mrpool', само ако старият член е ИЗЦЯЛО
    // недокоснат от анализ И новия сигнал е стриктно по-силен приоритет.
    // CORE/DISCOVERY случаите (alreadyIn !== 'mrpool') винаги следват
    // обичайния skip-клон по-долу - тия системи са извън обхвата на тая
    // поправка.
    const supersedable = alreadyIn === 'mrpool'
      ? await findSupersedableMrPoolMember(env, binanceSymbol, event.priority)
      : null;
    if (supersedable) {
      const oldEpisode = await loadMrEpisode(env, supersedable.id);
      if (oldEpisode && oldEpisode.status !== 'mature' && oldEpisode.status !== 'exited') {
        oldEpisode.status = 'exited';
        oldEpisode.exitReason = 'superseded_by_stronger_candidate';
        oldEpisode.exitedAt = now;
        await saveMrEpisode(env, oldEpisode);
      }
      const poolBeforeSupersede = await loadMrPool(env);
      const poolWithoutDormant = poolBeforeSupersede.filter(m => m.id !== supersedable.id);
      await saveMrPoolSafely(env, poolBeforeSupersede, poolWithoutDormant);
      // продължава НАПРЕД (НЕ early return) - новия сигнал минава по
      // обичайния accept клон по-долу, точно както ако символът въобще не
      // бе присъствал в mrpool.
    } else {
      await env.ALERT_STATE.put(`mrevent:${event.id}`, JSON.stringify({ ...event, receivedAt: now, status: `already_in_${alreadyIn}` }));
      const episode = buildMrEpisodeFromEvent(event, binanceSymbol, now);
      episode.already_in = alreadyIn;
      episode.status = 'skipped_already_active';
      await saveMrEpisode(env, episode);
      await appendMrEpisodeSymbolIndex(env, binanceSymbol, episode.id);
      await appendMrEpisodeDayIndex(env, episode.id, episode.ss.received);
      // SHADOW TRACKING (директива на собственика, 29.11) - "не дублираме
      // анализа, но не трябва да губим информацията за съвпадението, времето
      // на откриване от всяка система и последващото развитие" - виж
      // runMrShadowTracking по-долу: read-only snapshot на ВЕЧЕ съществуващото
      // sigstate:{symbol} (CORE/DISCOVERY-ното, НЕ mrsigstate:) - нулев нов
      // анализ, нулева нова мрежова заявка.
      await addMrShadowEntry(env, event.id, binanceSymbol, now);
      return { status: `already_in_${alreadyIn}` };
    }
  }
  await env.ALERT_STATE.put(`mrevent:${event.id}`, JSON.stringify({ ...event, receivedAt: now, status: 'accepted' }));
  await saveMrEpisode(env, buildMrEpisodeFromEvent(event, binanceSymbol, now));
  await appendMrEpisodeSymbolIndex(env, binanceSymbol, event.id);
  await appendMrEpisodeDayIndex(env, event.id, now);
  return {
    status: 'accepted', binanceSymbol,
    candidate: {
      id: event.id, symbol: binanceSymbol, kind: event.kind ?? null, priority: event.priority,
      enteredAt: now, active: false, lastScore: null, lastPrice: event.price ?? null,
      weakStreak: 0, everHadSetup: false, everHadEntry: false, setupInvalidatedCount: 0,
      firstAnalysisPrice: null, firstAnalysisAtr1h: null, lastCheckedAt: null, nextCheckAt: now,
    },
  };
}

// ---- MR INTEGRATION - setup/armed capture (mean_reversion ИЛИ trend_continuation) -
// ПОПРАВКА (30.11, по бележка на собственика след GRVT теста) - episode.ss.setup/
// armed четеше САМО sigstate.setup/sigstate.armed (mean_reversion state machine-а).
// GRVT мина по TREND CONTINUATION пътя (state.trendSetup/state.trendArmed - ОТДЕЛНИ
// полета, виж calcTrendContinuationSetupState/calcEntryTrigger по-горе), затова
// episode.ss.setup/armed останаха null въпреки реален entry - това беше пропуск в
// улавянето на телеметрия, НЕ "директен преход без междинни състояния": вътрешно
// Entry Engine-ът МИНАВА през trendSetup→trendArmed→entry и за двата режима,
// просто episode builder-ът не четеше вторите имена на полетата. Фиксът е чисто
// допълнително улавяне (четем, не пишем в sigstate; Entry Engine логиката изобщо
// не е пипната) - предпочита mean_reversion, ако и двата режима случайно са
// активни едновременно (виж "bothQuality"/"TC+MR едновременно" другаде във файла).
function extractMrSetupArmed(sigstate) {
  if (sigstate.setup || sigstate.armed) {
    return {
      mode: 'mean_reversion',
      setup: sigstate.setup ? { at: sigstate.setup.at, price: sigstate.setup.price ?? null, direction: sigstate.setup.direction ?? null } : null,
      armed: sigstate.armed ? { at: sigstate.armed.at, price: sigstate.armed.priceAtArm ?? null, direction: sigstate.armed.direction ?? null } : null,
    };
  }
  if (sigstate.trendSetup || sigstate.trendArmed) {
    return {
      mode: 'trend_continuation',
      setup: sigstate.trendSetup ? { at: sigstate.trendSetup.at, price: sigstate.trendSetup.price ?? null, direction: sigstate.trendSetup.direction ?? null } : null,
      armed: sigstate.trendArmed ? { at: sigstate.trendArmed.at, price: sigstate.trendArmed.priceAtArm ?? null, direction: sigstate.trendArmed.direction ?? null } : null,
    };
  }
  return { mode: null, setup: null, armed: null };
}

// ---- MR INTEGRATION - Ф3: ЕКСПЕРИМЕНТАЛЕН МОДУЛ ЗА ЗРЯЛ СИГНАЛ -------------
// Директива на собственика (29.11, след успешния GRVT end-to-end тест) -
// посока LONG/SHORT (САМО от Entry Engine, виж коментара над
// processMrPoolMember - НИКОГА преизмисляна тук), входна цена/зона, MAX CHASE,
// SL/TP/ниво на обезсилване ОТ РЕАЛНИ НИВА (order-book стени/ликвидационни
// магнити/POC/VAH/VAL/swing high-low - виж scanSymbolSignals-ия вече изчислен
// vpPoc/vpVah/vpVal/liqGravityClusterPrice/support/resistance/targetMagnets -
// НУЛЕВИ нови мрежови заявки, чисто синтез на вече получени данни), R:R,
// валидност, такси/финансиране/спред/приплъзване, разлика между аналитичната
// Binance цена (от scanSymbolSignals) и изпълнимата MEXC цена (от
// mrevent.venues.mexc - РЕАЛНИ per-venue данни, подадени още при приемането на
// събитието, виж processMrCandidateEvent/buildMrEpisodeFromEvent). ЧИСТО
// аналитичен/телеметричен слой върху ВЕЧЕ взетото решение - НЕ участва в Entry
// Engine-а и не отваря позиции (виж "🧪 MR → SS ЕКСПЕРИМЕНТАЛЕН" по-долу).
//
// Праговете по-долу (SL/TP ATR множители, входна зона, валидност, такса
// оценка) са ПЪРВОНАЧАЛНИ/ЕКСПЕРИМЕНТАЛНИ - изрично по директива "сравняваме
// различните варианти експериментално, без преждевременно фиксиране на
// прагове": функцията връща ВСИЧКИ реални кандидати за SL/TP (slVariants/
// tpVariants), не само избраната "primary" двойка - калибрирането предстои да
// се обсъди в issue #64 след натрупване на практически резултати.
const MR_SIGNAL_SL_ATR_MULT = 1.0;
const MR_SIGNAL_TP_ATR_MULT = 3.0;
const MR_SIGNAL_ENTRY_ZONE_ATR_MULT = 0.25;
// VOLUME PROFILE LOOKBACK (2026-12-06, WLFI LONG казус - "показваме периода,
// от който е изчислен историческият POC") - вече СЪЩЕСТВУВАЩИЯ прозорец
// (виж buildVolumeProfile(c1dClosed.slice(-N)) в scanSymbolSignals), просто
// извлечен в именувана константа, за да се показва изрично при vp_poc_target/
// hvn_magnet TP - НЕ смята възраст на КОНКРЕТНИЯ POC bucket (би изисквало
// buildVolumeProfile да пази per-bucket timestamp - отделна бъдеща стъпка,
// не тая).
const MR_VOLUME_PROFILE_LOOKBACK_DAYS = 30;
const MR_SIGNAL_VALID_HOURS = { mean_reversion: 4, trend_continuation: 2 };
// MEXC USDM taker fee - статична оценка (НЕ fetch-ната на живо от борсата),
// виж dataQuality:'fee_estimate_static_not_live' по-долу - честна флагировка.
const MR_SIGNAL_TAKER_FEE_PCT_ESTIMATE = 0.05;
// MIN NET R:R ЗА "ИЗПОЛЗВАЕМ" ВХОД (06.12, реален ESPORTS казус - нетно R:R
// 0.24 (риск 4.34%, печалба 1.06%) бе показано като обикновен ENTRY без
// никакво разграничение от качествен вход). Праг 1 ("печалбата да е поне
// равна на риска, нето след разходи") - най-простата, защитима граница
// "не изпращаме сигнал с обърната/равна на нулата очаквана полза", не
// изфабрикуван висок таван. Използва СЕ само за гейтването на известието
// (виж wiring-а в processMrPoolMember) - НЕ пипа риск/R:R изчисленията
// самите, НЕ пипа ENTRY/VETO.
const MR_SIGNAL_MIN_NET_RR = 1;

// ═══ DCA RESEARCH EXTENSION (2026-11-30, директива на собственика -
// "изследователски варианти, не задължителни входни нива") ═══════════════════
// НАД съществуващия calcDCALevels/calcLiquidationPrice/getMaintenanceRate
// (виж началото на файла - byte-identical копие от signal-logic.js, вече
// използвано от production DCA таба на dashboard-а) - НЕ ги променя/пипа.
// Добавя само: (1) сравнение на ДВА алтернативни definition-а за ПЪРВОТО DCA
// ниво - "-40% ROI при ×3 ливъридж" (DCA_LEVERAGE, вече съществуваща
// константа) срещу "-40% директно ценово движение" (числово СЪЩОТО като
// вече съществуващото DCA2 ниво в calcDCALevels, [0.24, 0.40]); (2) safety
// анотация ВЪРХУ вече построена стълбица (calcDCALevels-ов изход) - R:R
// спрямо подаден primaryTp + "applicable" флаг, никога отвъд структурен SL
// или реалния liqPrice на СЪЩОТО ниво - calcDCALevels самото НЯМА тази
// проверка (строи фиксирани 3 нива безусловно), тук само я добавяме отгоре.
function buildDcaResearchVariants({ entryPrice, side, symbol, structuralSl = null, primaryTp = null }) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short')) return null;
  const maintenanceRate = getMaintenanceRate(symbol);
  const variant = (dropPct, isRoi) => {
    const priceMovePct = isRoi ? dropPct / DCA_LEVERAGE : dropPct;
    const triggerPrice = side === 'long' ? entryPrice * (1 - priceMovePct / 100) : entryPrice * (1 + priceMovePct / 100);
    const addAmount = DCA_ENTRY * 2; // огледално на calcDCALevels-ия DCA1 добавка (DCA_ENTRY*2^1)
    const totalUSDT = DCA_ENTRY + addAmount;
    const totalQty = DCA_ENTRY / entryPrice + addAmount / triggerPrice;
    const avgPrice = totalUSDT / totalQty;
    const liqPrice = calcLiquidationPrice(entryPrice, avgPrice, totalUSDT, DCA_LEVERAGE, side, maintenanceRate);
    const beyondSl = structuralSl != null && (side === 'long' ? triggerPrice <= structuralSl : triggerPrice >= structuralSl);
    const beyondLiq = side === 'long' ? triggerPrice <= liqPrice : triggerPrice >= liqPrice;
    const riskPct = structuralSl != null ? Math.abs(avgPrice - structuralSl) / avgPrice * 100 : null;
    const rewardPct = primaryTp != null ? Math.abs(primaryTp - avgPrice) / avgPrice * 100 : null;
    return {
      triggerPct: dropPct, triggerType: isRoi ? 'roi' : 'price', priceMovePct,
      triggerPrice, addAmount, totalUSDT, avgPrice, liqPrice,
      applicable: !(beyondSl || beyondLiq),
      reason: beyondSl ? 'beyond_structural_sl' : beyondLiq ? 'beyond_liquidation' : null,
      riskPct, rewardPct, riskRewardRatio: (riskPct > 0 && rewardPct != null) ? rewardPct / riskPct : null,
    };
  };
  return {
    side, entryPrice, leverage: DCA_LEVERAGE, maintenanceRate,
    roi40pctAt3x: variant(40, true), price40pct: variant(40, false),
  };
}

// Анотира ВЕЧЕ построена calcDCALevels стълбица - добавя applicable/reason/
// R:R след факта, БЕЗ да променя levelPrice/addAmount/avgPrice/liqPrice на
// нито едно съществуващо стъпало.
function annotateDcaLadderSafety(steps, { structuralSl = null, primaryTp = null, side } = {}) {
  return steps.map(s => {
    if (s.step === 0) return { ...s, applicable: true, reason: null, riskPct: null, rewardPct: null, riskRewardRatio: null };
    const beyondSl = structuralSl != null && (side === 'long' ? s.levelPrice <= structuralSl : s.levelPrice >= structuralSl);
    const beyondLiq = side === 'long' ? s.levelPrice <= s.liqPrice : s.levelPrice >= s.liqPrice;
    const riskPct = structuralSl != null ? Math.abs(s.avgPrice - structuralSl) / s.avgPrice * 100 : null;
    const rewardPct = primaryTp != null ? Math.abs(primaryTp - s.avgPrice) / s.avgPrice * 100 : null;
    return {
      ...s, applicable: !(beyondSl || beyondLiq),
      reason: beyondSl ? 'beyond_structural_sl' : beyondLiq ? 'beyond_liquidation' : null,
      riskPct, rewardPct, riskRewardRatio: (riskPct > 0 && rewardPct != null) ? rewardPct / riskPct : null,
    };
  });
}

// ═══ DCA CAPITAL RECOVERY STRATEGY - СОБСТВЕНА независима теория (2026-11-30,
// изрична директива: "не ограничавай изследването до нашите предложени
// комбинации, очаквам твоята независима теория и аргументирано сравнение") ═══
// Строи НАД вече съществуващия calcDCALevels/calcLiquidationPrice/
// getMaintenanceRate/DCA_ENTRY/DCA_LEVERAGE - НЕ ги променя/дублира.
//
// ПРОБЛЕМ с production ladder-а (calcDCALevels): РАЗМЕРЪТ на всяко ниво е
// ФИКСИРАН предварително (геометрично удвояване 1x/2x/4x/8x) - какъв bounce%
// е нужен за breakeven на средната цена е РЕЗУЛТАТ, не контролирана цел, и
// расте неконтролируемо при по-дълбок спад (виж compareDcaCapitalStrategies
// по-долу за конкретните числа).
//
// ТЕОРИЯТА ТУК обръща логиката: ФИКСИРАМЕ предварително избран целеви
// bounce% (targetBouncePct) нужен за breakeven на новата средна цена - и
// РЕШАВАМЕ (затворена формула, извод по-долу) за нужния addAmount в $ на
// всяко ниво, вместо да го фиксираме. "Капиталово ВЪЗСТАНОВЯВАНЕ" тук
// буквално значи: контролиран, ПОСТОЯНЕН bounce праг за връщане на капитала
// на breakeven при ВСЯКО ниво - без значение колко дълбоко е паднала цената
// - вместо неконтролирано растящо изискване, или неограничено растящ капитал.
//
// Извод на формулата: позиция C=totalUSDT, Q=totalQty (avg=C/Q). Ново ниво
// се задейства на цена P (P<avg LONG / P>avg SHORT) с добавка A$. Целим нова
// средна avg' такава, че bounce от P до avg' = точно targetBouncePct (b):
//   LONG:  avg' = P*(1+b)      (bounce НАГОРЕ от новия P до breakeven)
//   SHORT: avg' = P*(1-b)      (bounce НАДОЛУ от новия P до breakeven)
// avg' = (C+A)/(Q+A/P)  =>  A*(avg'/P - 1) = C - avg'*Q
//   =>  A = (C - avg'*Q) / (avg'/P - 1)
// (Формулата е ЕДНА И СЪЩА за LONG/SHORT - знакът на avg'/P-1 автоматично
// излиза правилен от начина, по който е избрано avg' по-горе - проверено с
// unit тестове и за двете посоки.)
//
// Безопасност (изрична директива - "не допускаме усредняване отвъд валидния
// стоп или ликвидационната граница; ако условията не позволяват безопасно
// DCA, системата трябва да го обозначи като неприложимо") - СЪЩАТА проверка
// като annotateDcaLadderSafety по-горе: ниво отвъд structuralSl ИЛИ отвъд
// вече построения liqPrice -> applicable:false, спира да наслагва нататък
// (замразява на последното валидно състояние).
function buildCapitalRecoveryDcaLadder({ entryPrice, side, symbol, triggerPrices, targetBouncePct = 5, structuralSl = null }) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short') || !Array.isArray(triggerPrices) || !triggerPrices.length) return null;
  if (!(targetBouncePct > 0)) return null;
  const maintenanceRate = getMaintenanceRate(symbol);
  const b = targetBouncePct / 100;
  let totalUSDT = DCA_ENTRY, totalQty = DCA_ENTRY / entryPrice, frozen = false;
  const entryLiq = calcLiquidationPrice(entryPrice, entryPrice, totalUSDT, DCA_LEVERAGE, side, maintenanceRate);
  const steps = [{
    step: 0, label: 'ВХОД', triggerPrice: entryPrice, addAmount: DCA_ENTRY, totalUSDT,
    avgPrice: entryPrice, liqPrice: entryLiq, requiredBouncePct: 0,
    capitalMultiple: 1, applicable: true, reason: null,
  }];

  for (let i = 0; i < triggerPrices.length; i++) {
    const P = triggerPrices[i];
    const prevAvg = totalUSDT / totalQty;
    const prevLiq = steps[steps.length - 1].liqPrice;
    const validDirection = Number.isFinite(P) && P > 0 && (side === 'long' ? P < prevAvg : P > prevAvg);
    const beyondSl = structuralSl != null && (side === 'long' ? P <= structuralSl : P >= structuralSl);
    const beyondLiq = side === 'long' ? P <= prevLiq : P >= prevLiq;
    if (frozen || !validDirection || beyondSl || beyondLiq) {
      frozen = true;
      steps.push({
        step: i + 1, label: `CR ${i + 1}`, triggerPrice: P, addAmount: 0, totalUSDT,
        avgPrice: prevAvg, liqPrice: prevLiq, requiredBouncePct: null,
        capitalMultiple: totalUSDT / DCA_ENTRY, applicable: false,
        reason: !validDirection ? 'invalid_trigger_price' : beyondSl ? 'beyond_structural_sl' : 'beyond_liquidation',
      });
      continue;
    }
    const targetAvg = side === 'long' ? P * (1 + b) : P * (1 - b);
    const addAmount = (totalUSDT - targetAvg * totalQty) / (targetAvg / P - 1);
    totalUSDT += addAmount;
    totalQty += addAmount / P;
    const avgPrice = totalUSDT / totalQty;
    const liqPrice = calcLiquidationPrice(entryPrice, avgPrice, totalUSDT, DCA_LEVERAGE, side, maintenanceRate);
    steps.push({
      step: i + 1, label: `CR ${i + 1}`, triggerPrice: P, addAmount, totalUSDT, avgPrice, liqPrice,
      requiredBouncePct: computeDcaRequiredBouncePct(avgPrice, P, side),
      capitalMultiple: totalUSDT / DCA_ENTRY, applicable: true, reason: null,
    });
  }
  return steps;
}

// Bounce% нужен от `triggerPrice` до `avgPrice` за breakeven - за LONG
// avgPrice е НАД triggerPrice (чакаме цената да се вдигне обратно), за SHORT
// е под (чакаме да падне обратно). Ползвана и от production сравнението
// по-долу (calcDCALevels самото НЕ го смята).
function computeDcaRequiredBouncePct(avgPrice, triggerPrice, side) {
  if (!(avgPrice > 0) || !(triggerPrice > 0)) return null;
  return side === 'long' ? (avgPrice / triggerPrice - 1) * 100 : (1 - avgPrice / triggerPrice) * 100;
}

// Сравнение НА СЪЩИТЕ trigger цени (production calcDCALevels-ови DCA1/DCA2/
// DCA3 нива) - production геометрично удвояване (1x/2x/4x/8x, bounce% РЕЗУЛТАТ)
// срещу capital-recovery (addAmount РЕШЕН, bounce% ЦЕЛ) - "аргументирано
// сравнение на резултатите" по изричната директива.
function compareDcaCapitalStrategies({ entryPrice, side, symbol, structuralSl = null, targetBouncePct = 5 }) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short')) return null;
  const productionSteps = calcDCALevels(entryPrice, side, symbol);
  const triggerPrices = productionSteps.slice(1).map(s => s.levelPrice);
  const recoverySteps = buildCapitalRecoveryDcaLadder({ entryPrice, side, symbol, triggerPrices, targetBouncePct, structuralSl });
  const rows = productionSteps.slice(1).map((prod, i) => {
    const rec = recoverySteps ? recoverySteps[i + 1] : null;
    return {
      level: i + 1, triggerPrice: prod.levelPrice,
      production: {
        addAmount: prod.addAmount, totalUSDT: prod.totalUSDT, avgPrice: prod.avgPrice,
        requiredBouncePct: computeDcaRequiredBouncePct(prod.avgPrice, prod.levelPrice, side),
        capitalMultiple: prod.totalUSDT / DCA_ENTRY,
      },
      capitalRecovery: rec && {
        addAmount: rec.addAmount, totalUSDT: rec.totalUSDT, avgPrice: rec.avgPrice,
        requiredBouncePct: rec.requiredBouncePct, capitalMultiple: rec.capitalMultiple,
        applicable: rec.applicable, reason: rec.reason,
      },
      capitalDeltaUsdt: rec ? rec.totalUSDT - prod.totalUSDT : null,
    };
  });
  return { entryPrice, side, symbol: symbol || null, targetBouncePct, rows };
}

// ═══ DCA PnL-RECOVERY COMPARISON FRAMEWORK v2 (2026-11-30, директива на
// собственика - надграждане на v284 "DCA Capital Recovery Strategy") ════════
// Строи НАД calcLiquidationPrice/getMaintenanceRate/DCA_LEVERAGE/
// buildCapitalRecoveryDcaLadder/computeDcaRequiredBouncePct (v284) - НЕ ги
// дублира. Три нови идеи по изричната директива:
//
// (1) ЕДНАКЪВ trigger за ВСИЧКИ стратегии - computeRoiTriggerPrice смята
//     "-40% ROI при текущия ливъридж" спрямо ТЕКУЩАТА средна цена (не
//     спрямо оригиналния вход) - собственикът поиска точно "DCA2 и DCA3 да
//     бъдат математически оптимизирани, а не предварително фиксирани".
//     Това прави сравнението честно - четирите стратегии се различават
//     САМО по РАЗМЕРА на добавката, никога по WHERE/кога тя се задейства.
// (2) ЧЕТИРИ сравними РАЗМЕР-стратегии (DCA_V2_STRATEGIES) - production
//     удвояване / фиксирани reverse-progressive дялове (3 варианта) /
//     v284 fixed-bounce closed-form (вече с МАСИВ от targetBouncePct -
//     различен праг на всяко ниво, точка 5 от директивата) / капитал-
//     ограничена комбинация (C-формулата, но тавана ограничен от общ
//     капиталов бюджет).
// (3) ЧАСТИЧНО ЗАТВАРЯНЕ + преизчисление (simulateDcaPnlRecovery) -
//     "най-важното допълнение": при достигане на положителен PnL (малък
//     буфер над чист breakeven) затваря 50% от позицията, освобождава
//     маржин, преизчислява оставащо количество/средна/ликвидация. Два
//     семейства сценарии чрез recoverThroughLevel: възстановяване СЛЕД
//     DCA1 директно, ИЛИ цената стига DCA2/DCA3 БЕЗ никакъв междинен
//     отскок и ВЕДНЪГА след това ниво идва възстановяването - точно
//     двата сценария от директивата.
//
// Portfolio-ниво (1/4/6/10 позиции), реален исторически тест с MEXC такси/
// slippage, и TP1/TP2/TP3+RUNNER SL interaction - следващи стъпки (виж
// доклада до собственика - твърде голям обем за еднократна промяна).
const DCA2_ROI_TRIGGER_PCT = 40; // СЪЩИЯТ "-40% ROI" праг като buildDcaResearchVariants.roi40pctAt3x (v284), приложен СПРЯМО ТЕКУЩАТА средна на всяко следващо ниво
const DCA2_MIN_PROFIT_BUFFER_PCT = 0.3; // малък буфер над чист breakeven - PnL="положителен", не просто 0
const DCA2_TOTAL_BUDGET_MULT = 10; // фиксиран общ капиталов таван за B/D стратегиите (baseMargin*10) - 10% дял на ВХОД-а, огледално на B-дяловите варианти

// Trigger цена спрямо ПОДАДЕНАТА средна (прилага се и на ВХОД->DCA1, и на
// всяко следващо ниво спрямо НОВАТА средна - това прави DCA2/DCA3 "мат.
// оптимизирани", не предварително фиксирани проценти от оригиналния вход).
function computeRoiTriggerPrice(avgPrice, side, leverage, roiPct) {
  if (!(avgPrice > 0) || !(leverage > 0) || !(roiPct > 0)) return null;
  const priceMovePct = roiPct / leverage / 100;
  return side === 'long' ? avgPrice * (1 - priceMovePct) : avgPrice * (1 + priceMovePct);
}

// --- Стратегия A: production-стил геометрично удвояване (2x/4x/8x margin,
// огледално на calcDCALevels-овите addAmount множители) -------------------
function dcaSizeProductionDoubling({ level, baseMargin }) {
  return baseMargin * Math.pow(2, level);
}

// --- Стратегия B: фиксирани reverse-progressive дялове от ОБЩ капиталов
// бюджет (ВХОД е ПЪРВИЯТ дял, остатъкът обслужва DCA1/DCA2/DCA3) - размерът
// на добавката е ФИКСИРАН предварително, независим от trigger разстоянието.
const DCA2_B_SHARE_VARIANTS = {
  b1_10_45_25_20: [0.10, 0.45, 0.25, 0.20],
  b2_10_50_25_15: [0.10, 0.50, 0.25, 0.15],
  b3_10_60_20_10: [0.10, 0.60, 0.20, 0.10],
};
function makeDcaSizeFixedAllocation(shares) {
  return ({ level, baseMargin }) => (baseMargin / shares[0]) * shares[level];
}

// --- Стратегия C: v284 fixed-bounce closed-form (виж buildCapitalRecoveryDcaLadder
// извода) - сега с МАСИВ targetBouncePctByLevel (различен праг на всяко
// ниво, т.5 от директивата), изразена през margin (notional=margin*leverage,
// leverage константа през цялата позиция -> формулата е структурно
// идентична на v284, само margin-скалирана).
function dcaSizeFixedBounceRecovery({ level, prevAvg, prevTotalMargin, prevTotalQty, triggerPrice, leverage, side, targetBouncePctByLevel }) {
  const bouncePct = targetBouncePctByLevel[level - 1] ?? targetBouncePctByLevel[targetBouncePctByLevel.length - 1];
  if (!(bouncePct > 0) || !(triggerPrice > 0)) return null;
  const b = bouncePct / 100;
  const targetAvg = side === 'long' ? triggerPrice * (1 + b) : triggerPrice * (1 - b);
  const prevTotalNotional = prevTotalMargin * leverage;
  const denom = targetAvg / triggerPrice - 1;
  if (!denom) return null;
  const addNotional = (prevTotalNotional - targetAvg * prevTotalQty) / denom;
  return addNotional > 0 ? addNotional / leverage : null;
}

// --- Стратегия D: комбинирана - С-формулата, ограничена от ФИКСИРАН общ
// капиталов таван (приоритет - да не изчерпва бюджета рано, "приоритетно
// освобождаване на средства след DCA1").
function dcaSizeCappedCombined(ctx) {
  const ideal = dcaSizeFixedBounceRecovery(ctx);
  if (ideal == null) return null;
  const totalBudget = ctx.baseMargin * (ctx.totalBudgetMult ?? DCA2_TOTAL_BUDGET_MULT);
  const remainingBudget = totalBudget - ctx.prevTotalMargin;
  if (!(remainingBudget > 0)) return null;
  return Math.min(ideal, remainingBudget);
}

// --- Стратегия E: хибрид B3+D (2026-11-30, директива на собственика -
// "комбиниран вариант между B3 и D") - С-формулата (ideal bounce-target
// размер), ограничена от B3-овия дял за ТОВА КОНКРЕТНО ниво (фиксиран
// таван на ниво, не споделен намаляващ пул като D) - различно поведение от
// D при неравен разход между нивата.
function makeDcaSizeHybridShareCapped(shares) {
  return (ctx) => {
    const ideal = dcaSizeFixedBounceRecovery(ctx);
    if (ideal == null) return null;
    const totalBudget = ctx.baseMargin / shares[0];
    const levelCap = totalBudget * shares[ctx.level];
    return Math.min(ideal, levelCap);
  };
}

// Начални хипотези за НЕ-еднакъв целеви отскок по нива (директива на
// собственика, "DCA1: 1.5-2.5%, DCA2: 3-4%, DCA3: 4-6%") - САМО примерен
// default, НЕ фиксиран задължителен параметър - всеки caller може да подаде
// собствен targetBouncePctByLevel масив.
const DCA2_SUGGESTED_PROGRESSIVE_BOUNCE = [2, 3.5, 5];

const DCA_V2_STRATEGIES = {
  a_production_doubling: dcaSizeProductionDoubling,
  b1_10_45_25_20: makeDcaSizeFixedAllocation(DCA2_B_SHARE_VARIANTS.b1_10_45_25_20),
  b2_10_50_25_15: makeDcaSizeFixedAllocation(DCA2_B_SHARE_VARIANTS.b2_10_50_25_15),
  b3_10_60_20_10: makeDcaSizeFixedAllocation(DCA2_B_SHARE_VARIANTS.b3_10_60_20_10),
  c_fixed_bounce_recovery: dcaSizeFixedBounceRecovery,
  d_capped_combined: dcaSizeCappedCombined,
  e_hybrid_b3_d: makeDcaSizeHybridShareCapped(DCA2_B_SHARE_VARIANTS.b3_10_60_20_10),
};

// Пълна симулация на ЕДНА стратегия - до `recoverThroughLevel` DCA нива
// (без междинен отскок преди това ниво), после частично затваряне 50% при
// достигане на положителен PnL (малък буфер над breakeven) - "най-важното
// допълнение" от директивата. Безопасност - СЪЩАТА като v284 (никога отвъд
// structuralSl/собствения liqPrice).
function simulateDcaPnlRecovery({
  entryPrice, side, symbol, baseMargin, leverage = DCA_LEVERAGE, strategyKey,
  targetBouncePctByLevel = [5, 5, 5], structuralSl = null, recoverThroughLevel = 1,
  totalBudgetMult = DCA2_TOTAL_BUDGET_MULT, roiTriggerPct = DCA2_ROI_TRIGGER_PCT,
  minProfitBufferPct = DCA2_MIN_PROFIT_BUFFER_PCT,
}) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short') || !(baseMargin > 0) || !(leverage > 0)) return null;
  const sizeFn = DCA_V2_STRATEGIES[strategyKey];
  if (!sizeFn) return null;
  const maintenanceRate = getMaintenanceRate(symbol);
  let totalMargin = baseMargin, totalQty = (baseMargin * leverage) / entryPrice, avgPrice = entryPrice, frozen = false;
  const levels = [{
    level: 0, label: 'ВХОД', triggerPrice: entryPrice, addMargin: baseMargin, totalMargin, avgPrice,
    liqPrice: calcLiquidationPrice(entryPrice, avgPrice, totalMargin * leverage, leverage, side, maintenanceRate),
    requiredBouncePct: 0, applicable: true, reason: null,
  }];

  const targetLevels = Math.max(1, Math.min(3, recoverThroughLevel));
  for (let level = 1; level <= targetLevels; level++) {
    const prevAvg = avgPrice, prevLiq = levels[levels.length - 1].liqPrice;
    const triggerPrice = computeRoiTriggerPrice(prevAvg, side, leverage, roiTriggerPct);
    const beyondSl = structuralSl != null && triggerPrice != null && (side === 'long' ? triggerPrice <= structuralSl : triggerPrice >= structuralSl);
    const beyondLiq = triggerPrice != null && (side === 'long' ? triggerPrice <= prevLiq : triggerPrice >= prevLiq);
    if (frozen || !(triggerPrice > 0) || beyondSl || beyondLiq) {
      const reason = frozen ? levels[levels.length - 1].reason : (!(triggerPrice > 0) ? 'invalid_trigger_price' : beyondSl ? 'beyond_structural_sl' : 'beyond_liquidation');
      frozen = true;
      levels.push({ level, label: `DCA ${level}`, triggerPrice, addMargin: 0, totalMargin, avgPrice: prevAvg, liqPrice: prevLiq, requiredBouncePct: null, applicable: false, reason });
      continue;
    }
    const addMargin = sizeFn({ level, baseMargin, prevAvg, prevTotalMargin: totalMargin, prevTotalQty: totalQty, triggerPrice, leverage, side, targetBouncePctByLevel, totalBudgetMult });
    if (!(addMargin > 0)) {
      frozen = true;
      levels.push({ level, label: `DCA ${level}`, triggerPrice, addMargin: 0, totalMargin, avgPrice: prevAvg, liqPrice: prevLiq, requiredBouncePct: null, applicable: false, reason: 'zero_or_negative_add' });
      continue;
    }
    const addNotional = addMargin * leverage;
    totalMargin += addMargin;
    totalQty += addNotional / triggerPrice;
    avgPrice = (totalMargin * leverage) / totalQty;
    const liqPrice = calcLiquidationPrice(entryPrice, avgPrice, totalMargin * leverage, leverage, side, maintenanceRate);
    levels.push({
      level, label: `DCA ${level}`, triggerPrice, addMargin, totalMargin, avgPrice, liqPrice,
      requiredBouncePct: computeDcaRequiredBouncePct(avgPrice, triggerPrice, side), applicable: true, reason: null,
    });
  }

  const last = levels[levels.length - 1];
  let recovery = null;
  if (last.applicable) {
    const recoverPrice = side === 'long' ? last.avgPrice * (1 + minProfitBufferPct / 100) : last.avgPrice * (1 - minProfitBufferPct / 100);
    const closedQty = totalQty * 0.5;
    const realizedPnl = closedQty * (side === 'long' ? (recoverPrice - last.avgPrice) : (last.avgPrice - recoverPrice));
    const freedMargin = (closedQty * last.avgPrice) / leverage;
    recovery = {
      recoverPrice, requiredBouncePctFromLastTrigger: last.requiredBouncePct,
      closedQty, realizedPnl, freedMargin,
      remainingQty: totalQty - closedQty, remainingMargin: totalMargin - freedMargin,
      remainingAvgPrice: last.avgPrice, remainingLiqPrice: last.liqPrice,
    };
  }
  return { strategyKey, side, entryPrice, baseMargin, leverage, recoverThroughLevel: targetLevels, levels, recovery, frozen };
}

// Сравнение на всичките DCA_V2_STRATEGIES, при ЕДНАКВИ входни условия
// (margin 5/10, LONG/SHORT, до 3 нива, recoverThroughLevel 1/2/3) -
// "сравнителна таблица" от т.9 на директивата.
function compareDcaPnlRecoveryStrategies({ entryPrice, side, symbol, baseMargins = [5, 10], structuralSl = null, targetBouncePctByLevel = [5, 5, 5], totalBudgetMult = DCA2_TOTAL_BUDGET_MULT }) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short')) return null;
  const rows = [];
  for (const baseMargin of baseMargins) {
    for (const recoverThroughLevel of [1, 2, 3]) {
      for (const strategyKey of Object.keys(DCA_V2_STRATEGIES)) {
        rows.push({
          baseMargin, recoverThroughLevel, strategyKey,
          sim: simulateDcaPnlRecovery({ entryPrice, side, symbol, baseMargin, strategyKey, targetBouncePctByLevel, structuralSl, recoverThroughLevel, totalBudgetMult }),
        });
      }
    }
  }
  return { entryPrice, side, symbol: symbol || null, targetBouncePctByLevel, rows };
}

// ═══ DCA ПОРТФЕЙЛЕН АНАЛИЗ §6 (2026-11-30, директива на собственика -
// "сравнение на всички стратегии при 1/4/6/10 едновременно отворени
// позиции") ═══════════════════════════════════════════════════════════════
// Чисто агрегиращ слой НАД simulateDcaPnlRecovery - ПОВТАРЯ (не дублира) СЪЩАТА
// per-position симулация N пъти, после смята портфейлни метрики. Не въвежда
// нов случаен/статистически модел на цената (нямаме спецификация за такъв) -
// детерминистичен sweep по `recoveredFraction` (0..1, дял от позициите, които
// УСПЯВАТ да се възстановят на `adverseLevels`-то ниво) вместо измислена
// вероятностна симулация.
//
// "Освободен маржин" НЕ се брои като "реализирана печалба" (изрична
// директива) - двете се пазят в отделни полета навсякъде по-долу.
function simulateDcaPortfolio({
  numPositions, baseMargin, leverage = DCA_LEVERAGE, side, entryPrice, symbol,
  strategyKey, targetBouncePctByLevel = [5, 5, 5], structuralSl = null,
  adverseLevels = 3, recoveredFraction = 0, totalCapitalPool = null, totalBudgetMult = DCA2_TOTAL_BUDGET_MULT,
}) {
  if (!(numPositions > 0) || !(entryPrice > 0) || (side !== 'long' && side !== 'short')) return null;
  const recoveredCount = Math.round(numPositions * Math.min(1, Math.max(0, recoveredFraction)));
  const positions = [];
  for (let i = 0; i < numPositions; i++) {
    const sim = simulateDcaPnlRecovery({ entryPrice, side, symbol, baseMargin, leverage, strategyKey, targetBouncePctByLevel, structuralSl, recoverThroughLevel: adverseLevels, totalBudgetMult });
    positions.push({ recovered: i < recoveredCount, sim });
  }

  let totalCapitalCommitted = 0, totalFreedMargin = 0, totalRealizedPnl = 0, totalUnrealizedPnl = 0;
  let liquidationRiskCount = 0, recoveredLevelsSum = 0, recoveredCountActual = 0;
  for (const { recovered, sim } of positions) {
    if (!sim) continue;
    const last = sim.levels[sim.levels.length - 1];
    if (!last.applicable) liquidationRiskCount++;
    if (recovered && sim.recovery) {
      // Възстановена позиция - капиталът, оставащ ОТВОРЕН е remainingMargin
      // (freedMargin вече е освободен, не "ангажиран"), печалбата е РЕАЛИЗИРАНА.
      totalCapitalCommitted += sim.recovery.remainingMargin;
      totalFreedMargin += sim.recovery.freedMargin;
      totalRealizedPnl += sim.recovery.realizedPnl;
      recoveredLevelsSum += sim.recoverThroughLevel;
      recoveredCountActual++;
    } else {
      // Все още неблагоприятна/отворена позиция - ЦЕЛИЯТ margin е ангажиран,
      // PnL е НЕреализиран (отрицателен, при цена = последния DCA trigger).
      totalCapitalCommitted += last.totalMargin;
      const sign = side === 'long' ? 1 : -1;
      const totalQty = (last.totalMargin * leverage) / last.avgPrice;
      totalUnrealizedPnl += totalQty * sign * (last.triggerPrice - last.avgPrice);
    }
  }
  const maxDrawdownUsd = -totalUnrealizedPnl > 0 ? -totalUnrealizedPnl : 0; // неблагоприятните позиции - загуба в $ при последния trigger
  const capitalExhausted = totalCapitalPool != null && totalCapitalCommitted > totalCapitalPool;
  const freeCapitalAfterReserve = totalCapitalPool != null ? totalCapitalPool - totalCapitalCommitted : null;

  return {
    numPositions, strategyKey, baseMargin, side, adverseLevels, recoveredFraction, recoveredCount: recoveredCountActual,
    totalCapitalCommitted, totalFreedMargin, totalRealizedPnl, totalUnrealizedPnl, maxDrawdownUsd,
    liquidationRiskCount, liquidationRiskPct: (liquidationRiskCount / numPositions) * 100,
    avgRecoveredLevel: recoveredCountActual > 0 ? recoveredLevelsSum / recoveredCountActual : null,
    totalCapitalPool, capitalExhausted, freeCapitalAfterReserve,
    capitalEfficiency: totalCapitalCommitted > 0 ? (totalRealizedPnl + totalFreedMargin) / totalCapitalCommitted : null,
  };
}

// Сравнение на всички DCA_V2_STRATEGIES при 1/4/6/10 позиции, margin 5/10,
// LONG/SHORT, sweep по recoveredFraction (0/0.25/0.5/0.75/1, "всички
// неблагоприятни" до "всички се възстановяват") - вместо нито единично
// предположение.
function compareDcaPortfolioStrategies({ entryPrice, side, symbol, baseMargins = [5, 10], portfolioSizes = [1, 4, 6, 10], adverseLevels = 3, structuralSl = null, targetBouncePctByLevel = [5, 5, 5], totalCapitalPool = null }) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short')) return null;
  const recoveredFractions = [0, 0.25, 0.5, 0.75, 1];
  const rows = [];
  for (const baseMargin of baseMargins) {
    for (const numPositions of portfolioSizes) {
      for (const recoveredFraction of recoveredFractions) {
        for (const strategyKey of Object.keys(DCA_V2_STRATEGIES)) {
          rows.push({
            baseMargin, numPositions, recoveredFraction, strategyKey,
            portfolio: simulateDcaPortfolio({ numPositions, baseMargin, side, entryPrice, symbol, strategyKey, targetBouncePctByLevel, structuralSl, adverseLevels, recoveredFraction, totalCapitalPool }),
          });
        }
      }
    }
  }
  return { entryPrice, side, symbol: symbol || null, adverseLevels, targetBouncePctByLevel, rows };
}

// ═══ DCA РЕАЛЕН ИСТОРИЧЕСКИ WALK-FORWARD ТЕСТ §7 (2026-11-30, директива на
// собственика - "реална последователност на движенията... не фабрикувана
// ценова серия... без future lookahead") ═══════════════════════════════════
// Чиста функция - приема РЕАЛНИ свещи (вече изтеглени от caller-а, виж
// backtestDcaStrategiesOnEpisode по-долу - fetchKlinesWorker, СЪЩИЯТ relay
// passthrough като /tp-ladder-compare), минава ПОСЛЕДОВАТЕЛНО свещ по свещ
// (НИКОГА не поглежда напред) - trigger/recovery се проверяват в РЕАЛНИЯ
// ред, в който биха се случили. structuralSl е ФИКСИРАН вход - НИКОГА не се
// разширява, за да "побере" допълнителни нива (изрична директива).
function runDcaHistoricalWalkForward({
  candles, entryIndex = 0, entryPrice, side, symbol, baseMargin, leverage = DCA_LEVERAGE,
  strategyKey, targetBouncePctByLevel = [5, 5, 5], structuralSl = null, totalBudgetMult = DCA2_TOTAL_BUDGET_MULT,
  roiTriggerPct = DCA2_ROI_TRIGGER_PCT, minProfitBufferPct = DCA2_MIN_PROFIT_BUFFER_PCT,
  includeCosts = false, feePctPerLeg = MR_SIGNAL_TAKER_FEE_PCT_ESTIMATE, slippagePctEstimate = 0.05,
  minOrderNotionalUsd = null,
}) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short') || !(baseMargin > 0) || !candles?.length) return null;
  const sizeFn = DCA_V2_STRATEGIES[strategyKey];
  if (!sizeFn) return null;
  const maintenanceRate = getMaintenanceRate(symbol);
  const sign = side === 'long' ? 1 : -1;
  const costPctRoundTrip = includeCosts ? (feePctPerLeg * 2 + slippagePctEstimate) : 0;

  let totalMargin = baseMargin, totalQty = (baseMargin * leverage) / entryPrice, avgPrice = entryPrice, level = 0;
  let triggerPrice = computeRoiTriggerPrice(avgPrice, side, leverage, roiTriggerPct);
  let liqPrice = calcLiquidationPrice(entryPrice, avgPrice, totalMargin * leverage, leverage, side, maintenanceRate);
  const events = [{ type: 'entry', level: 0, atIndex: entryIndex, atTime: candles[entryIndex]?.[0] ?? null, price: entryPrice, addMargin: baseMargin, totalMargin, avgPrice, liqPrice }];

  for (let i = entryIndex + 1; i < candles.length; i++) {
    const c = candles[i];
    const high = Number(c[2]), low = Number(c[3]), time = c[0];

    // Структурен SL - ПЪРВО (никога не разширяван), преди DCA/recovery проверки.
    const slHit = structuralSl != null && (side === 'long' ? low <= structuralSl : high >= structuralSl);
    if (slHit) {
      const exitPrice = structuralSl;
      const realizedPnl = totalQty * sign * (exitPrice - avgPrice) - (includeCosts ? (totalQty * avgPrice * costPctRoundTrip / 100) : 0);
      events.push({ type: 'structural_sl_hit', level, atIndex: i, atTime: time, price: exitPrice, realizedPnl });
      return { strategyKey, side, entryPrice, baseMargin, leverage, outcome: 'structural_sl_hit', events, finalRealizedPnl: realizedPnl, finalFreedMargin: totalMargin, recoveredAtIndex: null, recoveredAtTime: null };
    }

    // Възстановяване (положителен PnL буфер над breakeven) - проверено ПРЕДИ
    // следващото DCA ниво (ако цената бие recovery-то, никога не стигаме до
    // ненужна допълнителна добавка).
    const recoverPrice = side === 'long' ? avgPrice * (1 + minProfitBufferPct / 100) : avgPrice * (1 - minProfitBufferPct / 100);
    const recoveryHit = side === 'long' ? high >= recoverPrice : low <= recoverPrice;
    if (recoveryHit) {
      const closedQty = totalQty * 0.5;
      const realizedPnl = closedQty * sign * (recoverPrice - avgPrice) - (includeCosts ? (closedQty * avgPrice * costPctRoundTrip / 100) : 0);
      const freedMargin = (closedQty * avgPrice) / leverage;
      events.push({ type: 'recovery_partial_close', level, atIndex: i, atTime: time, price: recoverPrice, closedQty, realizedPnl, freedMargin, remainingQty: totalQty - closedQty, remainingMargin: totalMargin - freedMargin });
      return {
        strategyKey, side, entryPrice, baseMargin, leverage, outcome: 'recovered', events,
        finalRealizedPnl: realizedPnl, finalFreedMargin: freedMargin,
        recoveredAtIndex: i, recoveredAtTime: time, candlesToRecovery: i - entryIndex,
      };
    }

    // Следващо DCA ниво - до 3 допълнителни.
    if (level < 3 && triggerPrice != null) {
      const triggerHit = side === 'long' ? low <= triggerPrice : high >= triggerPrice;
      if (triggerHit) {
        const nextLevel = level + 1;
        const beyondLiq = side === 'long' ? triggerPrice <= liqPrice : triggerPrice >= liqPrice;
        if (beyondLiq) {
          events.push({ type: 'frozen', level: nextLevel, atIndex: i, atTime: time, price: triggerPrice, reason: 'beyond_liquidation' });
          return { strategyKey, side, entryPrice, baseMargin, leverage, outcome: 'frozen_beyond_liquidation', events, finalRealizedPnl: null, finalFreedMargin: 0, recoveredAtIndex: null, recoveredAtTime: null };
        }
        const addMargin = sizeFn({ level: nextLevel, baseMargin, prevAvg: avgPrice, prevTotalMargin: totalMargin, prevTotalQty: totalQty, triggerPrice, leverage, side, targetBouncePctByLevel, totalBudgetMult });
        if (!(addMargin > 0)) {
          events.push({ type: 'frozen', level: nextLevel, atIndex: i, atTime: time, price: triggerPrice, reason: 'zero_or_negative_add' });
          return { strategyKey, side, entryPrice, baseMargin, leverage, outcome: 'frozen_zero_add', events, finalRealizedPnl: null, finalFreedMargin: 0, recoveredAtIndex: null, recoveredAtTime: null };
        }
        const addNotional = addMargin * leverage;
        if (minOrderNotionalUsd != null && addNotional < minOrderNotionalUsd) {
          events.push({ type: 'frozen', level: nextLevel, atIndex: i, atTime: time, price: triggerPrice, reason: 'below_min_order_size', addNotional });
          return { strategyKey, side, entryPrice, baseMargin, leverage, outcome: 'frozen_below_min_order_size', events, finalRealizedPnl: null, finalFreedMargin: 0, recoveredAtIndex: null, recoveredAtTime: null };
        }
        totalMargin += addMargin;
        totalQty += addNotional / triggerPrice;
        avgPrice = (totalMargin * leverage) / totalQty;
        liqPrice = calcLiquidationPrice(entryPrice, avgPrice, totalMargin * leverage, leverage, side, maintenanceRate);
        level = nextLevel;
        events.push({ type: 'dca_add', level, atIndex: i, atTime: time, price: triggerPrice, addMargin, totalMargin, avgPrice, liqPrice });
        triggerPrice = level < 3 ? computeRoiTriggerPrice(avgPrice, side, leverage, roiTriggerPct) : null;
      }
    }
  }

  // Свещите свършиха, без възстановяване/SL - позицията остава отворена.
  const lastPrice = Number(candles[candles.length - 1][4]);
  const unrealizedPnl = totalQty * sign * (lastPrice - avgPrice);
  return {
    strategyKey, side, entryPrice, baseMargin, leverage, outcome: 'still_open', events,
    finalRealizedPnl: null, finalFreedMargin: 0, unrealizedPnl, recoveredAtIndex: null, recoveredAtTime: null,
  };
}

// Удобна обвивка - РЕАЛЕН mrepisode (entry/SL/symbol - виж /mr-episodes) +
// РЕАЛНИ свещи (fetchKlinesWorker, relay passthrough) - сравнява всички
// DCA_V2_STRATEGIES walk-forward, без future lookahead.
async function backtestDcaStrategiesOnEpisode(env, { episode, interval = '15m', limit = 500, baseMargin = 10, targetBouncePctByLevel = [5, 5, 5], includeCosts = false, minOrderNotionalUsd = null }) {
  if (!episode?.ss?.entry || !episode?.experimental) return null;
  const symbol = episode.symbol;
  const entryPrice = episode.ss.entry.price;
  const side = episode.ss.entry.direction;
  const structuralSl = episode.experimental.primarySl ?? null;
  const klineSymbol = symbol.endsWith('USDT') ? symbol : `${symbol}USDT`;
  const raw = await fetchKlinesWorker(env, klineSymbol, interval, limit);
  const candles = raw.map(k => [k[0], Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4])]);
  // entryIndex=0 - реална ограничeние на този ендпойнт: само ПОСЛЕДНИТЕ
  // `limit` свещи СЕГА са достъпни (relay-ят не archivира историята отвъд
  // това), затова walk-forward тръгва от началото на изтегления прозорец,
  // НЕ от реалния entry timestamp (episode.ss.entry.at) - честно флагирано
  // в отговора (candlesCoverFullHistory=false, когато прозорецът е по-кратък
  // от времето между entry и сега).
  const coversFullHistory = candles.length && candles[0][0] <= episode.ss.entry.at;
  const results = {};
  for (const strategyKey of Object.keys(DCA_V2_STRATEGIES)) {
    results[strategyKey] = runDcaHistoricalWalkForward({ candles, entryIndex: 0, entryPrice, side, symbol, baseMargin, strategyKey, targetBouncePctByLevel, structuralSl, includeCosts, minOrderNotionalUsd });
  }
  return { episodeId: episode.id, symbol, entryPrice, side, structuralSl, candlesUsed: candles.length, coversFullHistory, baseMargin, includeCosts, results };
}

// ═══ TP1/TP2/TP3 + RUNNER с динамичен TRAILING STOP (2026-11-30, директива
// на собственика - "експериментален режим", "не искам изкуствено ограничаване
// на потенциала при движения като EVAA/FIGHT/EUL") ═══════════════════════════
// ЧИСТИ функции, НАД вече изчислените tpVariants в buildMrExperimentalSignal
// (vp_poc_target/hvn_magnet/liq_gravity/atr_fallback) - НЕ нова detection
// логика, НЕ пипа primaryTp/риск гейтовете там. Вместо ЕДИН TP, частично
// затваряне на до 3 последователни реални структурни нива + остатък
// ("runner") на ATR-базиран trailing stop след TP2 - за движения, които
// продължават отвъд видимите структурни цели. Shadow/experimental - само
// план/симулация, никога реална позиция.
const TP_LADDER_SPLIT_PCT = [40, 35, 25]; // дял от позицията на TP1/TP2/TP3 - конвенция за управление на риска, не нов ценови праг
const RUNNER_TRAIL_ATR_MULT = 2.0; // trailing дистанция от extremum-а СЛЕД активация - реюзва ATR, не нов ценови праг
const RUNNER_ACTIVATION_LEVEL = 2; // trailing се активира СЛЕД TP ниво #2 (index 1)

// Строи до 3 TP нива от вече наличните кандидати (sort по разстояние,
// dedup в рамките на 5% от ATR) - липсващите по-далечни нива се допълват
// като ATR разширения ОТ ПОСЛЕДНОТО реално ниво (synthetic:true, честно
// маркирано), вместо да спрем на по-малко от 3.
function buildTpLadder({ tpVariants, entryPrice, direction, atr }) {
  if (!(entryPrice > 0) || (direction !== 'long' && direction !== 'short') || !tpVariants?.length) return null;
  const sign = direction === 'long' ? 1 : -1;
  const sorted = [...tpVariants].sort((a, b) => sign * (a.price - b.price));
  const unique = [];
  for (const c of sorted) {
    if (!unique.some(u => Math.abs(u.price - c.price) < (atr > 0 ? atr * 0.05 : 0))) unique.push(c);
  }
  const levels = [];
  for (let i = 0; i < 3; i++) {
    if (unique[i]) { levels.push({ price: unique[i].price, source: unique[i].source, synthetic: false }); continue; }
    const prevPrice = levels.length ? levels[levels.length - 1].price : entryPrice;
    const price = atr > 0 ? prevPrice + sign * atr * 1.5 : null;
    levels.push({ price, source: 'atr_extension', synthetic: true });
  }
  return levels.map((lvl, i) => ({
    level: i + 1, price: lvl.price, source: lvl.source, synthetic: lvl.synthetic,
    closePct: TP_LADDER_SPLIT_PCT[i],
    rewardPct: lvl.price != null ? Math.abs(lvl.price - entryPrice) / entryPrice * 100 : null,
  }));
}

// Плана за остатъка (100% - TP1% - TP2%) след активационното ниво - чисто
// описателен обект, НЕ изпълнява нищо сам по себе си (виж simulateTpLadderRunner
// по-долу за реалната пътна симулация спрямо исторически свещи).
function buildRunnerPlan({ tpLadder, atr }) {
  if (!tpLadder || tpLadder.length < RUNNER_ACTIVATION_LEVEL) return null;
  const activationLevel = tpLadder[RUNNER_ACTIVATION_LEVEL - 1];
  const remainingPct = 100 - TP_LADDER_SPLIT_PCT.slice(0, RUNNER_ACTIVATION_LEVEL).reduce((a, b) => a + b, 0);
  return {
    activationPrice: activationLevel.price, activationLevel: RUNNER_ACTIVATION_LEVEL,
    trailAtrMult: RUNNER_TRAIL_ATR_MULT, remainingPct, atr,
  };
}

// Симулира ЕДИНИЧЕН TP (оригиналната Ф3 логика) срещу исторически свещи
// (klines-формат редове [time,open,high,low,close,...]) - затваря ЦЯЛАТА
// позиция на SL ИЛИ TP, което дойде първо. rMultiple = реализиран % / риск %.
function simulateSingleTp({ candles, entryPrice, direction, slPrice, tpPrice }) {
  if (!(entryPrice > 0) || !(slPrice > 0) || !(tpPrice > 0)) return null;
  const riskPct = Math.abs(entryPrice - slPrice) / entryPrice * 100;
  for (const c of candles) {
    const high = Number(c[2]), low = Number(c[3]);
    const slHit = direction === 'long' ? low <= slPrice : high >= slPrice;
    const tpHit = direction === 'long' ? high >= tpPrice : low <= tpPrice;
    if (slHit && tpHit) return { outcome: 'ambiguous_same_candle', realizedPct: null, rMultiple: null };
    if (slHit) return { outcome: 'sl', realizedPct: -riskPct, rMultiple: -1 };
    if (tpHit) {
      const realizedPct = Math.abs(tpPrice - entryPrice) / entryPrice * 100;
      return { outcome: 'tp', realizedPct, rMultiple: riskPct > 0 ? realizedPct / riskPct : null };
    }
  }
  return { outcome: 'open', realizedPct: null, rMultiple: null };
}

// Симулира TP ladder + runner trailing stop срещу СЪЩИТЕ свещи, СЪЩИЯ SL
// (еднакъв общ риск спрямо simulateSingleTp - за честно сравнение). Частично
// затваря при всяко TP ниво по ред; след RUNNER_ACTIVATION_LEVEL - ATR
// trailing за остатъка, БЕЗ фиксиран горен таван.
function simulateTpLadderRunner({ candles, entryPrice, direction, slPrice, tpLadder, atr, trailAtrMult = RUNNER_TRAIL_ATR_MULT, activationLevel = RUNNER_ACTIVATION_LEVEL }) {
  if (!(entryPrice > 0) || !(slPrice > 0) || !tpLadder?.length) return null;
  const sign = direction === 'long' ? 1 : -1;
  const riskPct = Math.abs(entryPrice - slPrice) / entryPrice * 100;
  let remainingPct = 100, realizedWeightedPct = 0, levelIdx = 0, runnerActive = false, extremum = entryPrice;
  for (const c of candles) {
    const high = Number(c[2]), low = Number(c[3]);
    const slHit = direction === 'long' ? low <= slPrice : high >= slPrice;
    if (slHit && remainingPct > 0) {
      realizedWeightedPct += (remainingPct / 100) * -riskPct;
      return { outcome: 'sl_before_full_ladder', realizedPct: realizedWeightedPct, rMultiple: riskPct > 0 ? realizedWeightedPct / riskPct : null, levelsHit: levelIdx };
    }
    while (levelIdx < tpLadder.length && remainingPct > 0) {
      const lvl = tpLadder[levelIdx];
      if (lvl.price == null) break;
      const hit = direction === 'long' ? high >= lvl.price : low <= lvl.price;
      if (!hit) break;
      // Пресмята % директно от lvl.price (НЕ разчита на предварително
      // изчислено lvl.rewardPct) - симулацията приема произволно построена
      // стълба (напр. ръчно подадена при историческо тестване), не само
      // точния изход на buildTpLadder.
      const lvlPct = sign * (lvl.price - entryPrice) / entryPrice * 100;
      realizedWeightedPct += (lvl.closePct / 100) * lvlPct;
      remainingPct -= lvl.closePct;
      levelIdx++;
      if (levelIdx === activationLevel) runnerActive = true;
    }
    if (remainingPct <= 0) return { outcome: 'ladder_fully_closed', realizedPct: realizedWeightedPct, rMultiple: riskPct > 0 ? realizedWeightedPct / riskPct : null, levelsHit: levelIdx };
    if (runnerActive && atr > 0) {
      extremum = direction === 'long' ? Math.max(extremum, high) : Math.min(extremum, low);
      const trailStop = direction === 'long' ? extremum - trailAtrMult * atr : extremum + trailAtrMult * atr;
      const trailHit = direction === 'long' ? low <= trailStop : high >= trailStop;
      if (trailHit) {
        const runnerRealizedPct = sign * (trailStop - entryPrice) / entryPrice * 100;
        realizedWeightedPct += (remainingPct / 100) * runnerRealizedPct;
        return { outcome: 'runner_trailed_out', realizedPct: realizedWeightedPct, rMultiple: riskPct > 0 ? realizedWeightedPct / riskPct : null, levelsHit: levelIdx };
      }
    }
  }
  return { outcome: 'open', realizedPct: realizedWeightedPct, rMultiple: riskPct > 0 ? realizedWeightedPct / riskPct : null, levelsHit: levelIdx, remainingPct };
}

// ═══ §8 - SL ЗАЩИТА СЛЕД ЧАСТИЧНО ЗАТВАРЯНЕ (2026-11-30, директива на
// собственика - STO референтен случай: TP1 удари печалба, после остатъкът
// (60%) удари НЕПРОМЕНЕНИЯ оригинален SL, резултат - ОБЩА загуба). НАД
// вече съществуващия simulateTpLadderRunner (buildTpLadder/buildRunnerPlan,
// v283) - НЕ го променя (остава base case 'original'), добавя САМО
// алтернативни SL политики ЗА ОСТАТЪКА, прилагани СЛЕД всяко частично
// затваряне (TP ниво):
//   'original'  - SL остава непроменен (ТОЧНОТО съществуващо поведение).
//   'breakeven' - SL се мести на входната цена.
//   'dynamic'   - SL се РЕШАВА (затворена формула) така, че дори
//                 остатъкът да удари SL, ОБЩИЯТ %PnL (вече реализиран +
//                 хипотетичен на остатъка) остава >= protectionFloorPct
//                 (default 0 - "не допускаме обща загуба СЛЕД частична
//                 печалба", точно STO проблемът).
function computeProtectiveSlPct({ realizedWeightedPct, remainingPct, protectionFloorPct = 0 }) {
  if (!(remainingPct > 0)) return null;
  return (protectionFloorPct - realizedWeightedPct) * 100 / remainingPct;
}

function simulateTpLadderRunnerWithSlPolicy({ candles, entryPrice, direction, slPrice, tpLadder, atr, trailAtrMult = RUNNER_TRAIL_ATR_MULT, activationLevel = RUNNER_ACTIVATION_LEVEL, slPolicy = 'original', protectionFloorPct = 0 }) {
  if (!(entryPrice > 0) || !(slPrice > 0) || !tpLadder?.length) return null;
  const sign = direction === 'long' ? 1 : -1;
  let remainingPct = 100, realizedWeightedPct = 0, levelIdx = 0, runnerActive = false, extremum = entryPrice;
  let effectiveSlPrice = slPrice;
  const slAdjustments = [];
  const recomputeSl = () => {
    if (slPolicy === 'breakeven') {
      effectiveSlPrice = entryPrice;
    } else if (slPolicy === 'dynamic') {
      const neededPct = computeProtectiveSlPct({ realizedWeightedPct, remainingPct, protectionFloorPct });
      effectiveSlPrice = neededPct != null ? entryPrice * (1 + sign * neededPct / 100) : slPrice;
    }
    slAdjustments.push({ afterLevel: levelIdx, effectiveSlPrice });
  };

  for (const c of candles) {
    const high = Number(c[2]), low = Number(c[3]);
    const slHit = direction === 'long' ? low <= effectiveSlPrice : high >= effectiveSlPrice;
    if (slHit && remainingPct > 0) {
      const exitPct = sign * (effectiveSlPrice - entryPrice) / entryPrice * 100;
      realizedWeightedPct += (remainingPct / 100) * exitPct;
      return { outcome: 'sl_before_full_ladder', realizedPct: realizedWeightedPct, levelsHit: levelIdx, slPolicy, effectiveSlPriceAtExit: effectiveSlPrice, slAdjustments };
    }
    while (levelIdx < tpLadder.length && remainingPct > 0) {
      const lvl = tpLadder[levelIdx];
      if (lvl.price == null) break;
      const hit = direction === 'long' ? high >= lvl.price : low <= lvl.price;
      if (!hit) break;
      const lvlPct = sign * (lvl.price - entryPrice) / entryPrice * 100;
      realizedWeightedPct += (lvl.closePct / 100) * lvlPct;
      remainingPct -= lvl.closePct;
      levelIdx++;
      if (levelIdx === activationLevel) runnerActive = true;
      recomputeSl();
    }
    if (remainingPct <= 0) return { outcome: 'ladder_fully_closed', realizedPct: realizedWeightedPct, levelsHit: levelIdx, slPolicy, slAdjustments };
    if (runnerActive && atr > 0) {
      extremum = direction === 'long' ? Math.max(extremum, high) : Math.min(extremum, low);
      const trailStop = direction === 'long' ? extremum - trailAtrMult * atr : extremum + trailAtrMult * atr;
      const trailHit = direction === 'long' ? low <= trailStop : high >= trailStop;
      if (trailHit) {
        const runnerRealizedPct = sign * (trailStop - entryPrice) / entryPrice * 100;
        realizedWeightedPct += (remainingPct / 100) * runnerRealizedPct;
        return { outcome: 'runner_trailed_out', realizedPct: realizedWeightedPct, levelsHit: levelIdx, slPolicy, slAdjustments };
      }
    }
  }
  return { outcome: 'open', realizedPct: realizedWeightedPct, levelsHit: levelIdx, remainingPct, slPolicy, slAdjustments };
}

// Сравнение на трите SL политики, при ИДЕНТИЧНИ candles/entry/SL/ladder -
// "аргументирано сравнение" за §8.
function compareSlPoliciesAfterPartialClose({ candles, entryPrice, direction, slPrice, tpLadder, atr, trailAtrMult = RUNNER_TRAIL_ATR_MULT, activationLevel = RUNNER_ACTIVATION_LEVEL, protectionFloorPct = 0 }) {
  if (!(entryPrice > 0) || !(slPrice > 0) || !tpLadder?.length) return null;
  const results = {};
  for (const slPolicy of ['original', 'breakeven', 'dynamic']) {
    results[slPolicy] = simulateTpLadderRunnerWithSlPolicy({ candles, entryPrice, direction, slPrice, tpLadder, atr, trailAtrMult, activationLevel, slPolicy, protectionFloorPct });
  }
  return { entryPrice, direction, slPrice, protectionFloorPct, results };
}

// PRACTICAL ENTRY ZONE (2026-12-04, т.4 от директивата - BILL SHORT казус,
// TP/invalidation падаха ВЪТРЕ в теоретичната ATR entryZone) - entryZone е
// чисто ATR-базирана лента, НЕЗАВИСИМА от структурните TP/invalidation
// нива (виж коментара над buildMrExperimentalSignal) - затова геометрично
// може да препокрива цел/обезсилване. ЧИСТО shadow/diagnostic поле - НЕ
// пипа самата entryZone или admission логиката (потвърдено от диагностиката,
// реалната R:R сметка ползва само triggerClose, не entryZone). Симетрично
// LONG/SHORT: "практически допустимо" = онази част от теоретичната зона,
// която е СЛЕД TP (целта още не е постигната) И ПРЕДИ invalidation (все
// още не е обезсилено) И ПРЕДИ SL (2026-12-06, WLFI LONG казус - "зоната
// не трябва да допуска вход на самия SL или отвъд него") - за SHORT това е
// над TP и под invalidation/SL, за LONG - обратно. Ако пресечната точка е
// празна/обратна, няма допустима зона - изрично флагирано (reason), не
// просто null без обяснение; "Няма практическа входна зона" текстът по-долу.
// SL ИЗКЛЮЧВАНЕ (2026-12-06, независима проверка на PR #263 - "премахни
// изкуствения 0.01% margin... без реален tick size строга отворена
// граница, без произволно изместване на цената") - БЕЗ tickSize НЕ
// изместваме числото изкуствено - границата е буквално самата SL цена,
// маркирана exclusive (не допустима сама по себе си, виж lowExclusive/
// highExclusive по-долу). САМО с реален tickSize (подаден параметър,
// готов за бъдещ caller - никой още не го подава, нулева нова заявка)
// изчисляваме ТОЧНАТА съседна допустима цена (SL+/-1 тик) и тя вече Е
// допустима сама по себе си (inclusive).
// БЪДЕЩА БЕЛЕЖКА (2026-12-06, независима проверка на PR #264) - когато
// реален tickSize стане наличен, "SL+/-1 тик" тук предполага, че самата SL
// цена вече лежи ТОЧНО върху борсовата решетка. Структурни нива (support/
// resistance/VWAP и др.) обикновено НЕ са тик-подравнени - бъдещата
// реализация трябва първо да подравни/закръгли самата SL цена към
// решетката (за LONG нагоре, за SHORT надолу - "излизане извън решетката"
// никога не бива да я приближава), преди да добавя/изважда един тик.
// ЕДИНИЧНА КОТИРОВКА (т.3 от проверката) - когато SL+tick съвпада ТОЧНО с
// другата граница (TP/invalidation/entryZone), това е ЕДНА реална
// допустима цена, не празна зона - admissible само в тоя специален случай
// позволява low===high, НИКОГА при exclusive (без tick) граница.
function calcPracticalEntryZone({ direction, entryZone, primarySl, primaryTp, invalidation, maxChase = null, tickSize = null }) {
  if (!entryZone || entryZone.low == null || entryZone.high == null) return { low: null, high: null, admissible: false, reason: 'no_entry_zone' };
  if (direction !== 'long' && direction !== 'short') return { low: null, high: null, admissible: false, reason: 'no_direction' };
  const slKnownTick = tickSize != null && tickSize > 0;
  const slExcluded = primarySl != null
    ? (slKnownTick ? (direction === 'long' ? primarySl + tickSize : primarySl - tickSize) : primarySl)
    : null;
  let low = entryZone.low, high = entryZone.high, slIsBindingLow = false, slIsBindingHigh = false;
  if (direction === 'short') {
    if (primaryTp != null) low = Math.max(low, primaryTp);
    const ceilCandidates = [invalidation, slExcluded].filter(v => v != null);
    if (ceilCandidates.length) {
      const newHigh = Math.min(high, ...ceilCandidates);
      // == (не < high) - независима проверка на PR #264: SL е binding и
      // когато ПЪРВОНАЧАЛНАТА entryZone.high вече е ТОЧНО равна на SL -
      // не само когато max()/min() реално я е "преместила".
      if (slExcluded != null && newHigh === slExcluded) slIsBindingHigh = true;
      high = newHigh;
    }
  } else {
    const floorCandidates = [invalidation, slExcluded].filter(v => v != null);
    if (floorCandidates.length) {
      const newLow = Math.max(low, ...floorCandidates);
      if (slExcluded != null && newLow === slExcluded) slIsBindingLow = true;
      low = newLow;
    }
    if (primaryTp != null) high = Math.min(high, primaryTp);
  }
  // MAX CHASE СЪГЛАСУВАНЕ (06.12, реален COMP/ESPORTS казус, донесен от
  // собственика - COMP: практическата зона [11.612, 11.828] беше ЦЯЛА
  // отвъд MAX CHASE (11.6), въпреки това се водеше admissible:true и ENTRY
  // излезе; ESPORTS: реалната входна цена (0.00913) беше над MAX CHASE
  // (0.00908), а зоната - никога пресечена с него - показваше технически
  // "допустим" диапазон, несъгласуван с предупреждението за MAX CHASE в
  // СЪЩОТО известие). calcPracticalEntryZone досега пресичаше само със SL/
  // TP/обезсилване, никога с maxChase - показваното предупреждение
  // ("⚠️ MAX CHASE: ...") оставаше чисто информативно, без връзка с
  // "допустимата" зона до него. Симетрично LONG/SHORT: MAX CHASE е горна
  // граница за LONG (не гоним цена над него), долна за SHORT. Без tick-size
  // изключение тук (за разлика от SL по-горе) - maxChase е структурна
  // референция, не борсова цена - при колапс до/под точка зоната е просто
  // недопустима, никога "единична допустима котировка".
  let maxChaseBinding = false;
  if (maxChase != null) {
    if (direction === 'long' && maxChase < high) { high = maxChase; maxChaseBinding = true; }
    else if (direction === 'short' && maxChase > low) { low = maxChase; maxChaseBinding = true; }
  }
  // Единичната-допустима-котировка изключение: само когато SL границата е
  // ИЗВЕСТЕН ТИК (inclusive, реална цена) И тя точно се допира до другата
  // граница - НИКОГА когато SL границата е exclusive (без tick size), и
  // НИКОГА когато maxChase е свил зоната (виж коментара по-горе).
  const singleQuoteValid = !maxChaseBinding && (slIsBindingLow || slIsBindingHigh) && slKnownTick && low === high;
  if (!(low < high) && !singleQuoteValid) {
    const reason = maxChaseBinding ? 'beyond_max_chase'
      : (slIsBindingLow || slIsBindingHigh) ? 'sl_or_beyond' : 'no_admissible_range';
    return { low: null, high: null, admissible: false, reason };
  }
  return {
    low, high, admissible: true, reason: null,
    lowExclusive: direction === 'long' && slIsBindingLow && !slKnownTick,
    highExclusive: direction === 'short' && slIsBindingHigh && !slKnownTick,
  };
}

// ИЗРИЧНО EXCLUSIVE СЛОВО (2026-12-06, независима проверка на PR #264 -
// "известието... трябва изрично да пише 'над 0.00762', а не да включва
// самата SL цена") - lowExclusive/highExclusive (виж calcPracticalEntryZone
// по-горе) показват КОГА границата е самата SL цена (недопустима сама по
// себе си), не просто число - текстът трябва да отрази разликата, не само
// да покаже границата като обикновена цена. lowExclusive и highExclusive
// никога не са едновременно true (зависят от посоката), затова не се
// нуждаем от допълнителна логика за комбиниране на двете.
function formatPracticalZoneText(zone) {
  if (!zone) return null;
  if (!zone.admissible) {
    const explain = zone.reason === 'beyond_max_chase'
      ? 'цената вече е отвъд MAX CHASE за тази посока'
      : 'възможно е цената вече да е отвъд SL/обезсилването за тази посока';
    return `⚠️ Няма практическа входна зона (${zone.reason ?? 'unknown'}) - ${explain}`;
  }
  const lowStr = zone.lowExclusive ? `над ${formatPrice(zone.low)}` : formatPrice(zone.low);
  const highStr = zone.highExclusive ? `под ${formatPrice(zone.high)}` : formatPrice(zone.high);
  return `Практическа зона (съгласувана с TP/SL/обезсилване): ${lowStr} - ${highStr}`;
}

// MEXC LIVE PRICE AT ENTRY (2026-12-04, т.4 от директивата - "подобри
// актуалността на MEXC данните чрез наличните ресурси, без допълнителни
// разходи") - mrEvent.venues.mexc е ЕДНОКРАТЕН snapshot от МОМЕНТА НА MR
// ДЕТЕКЦИЯ (виж mexcVenueAgeMs/mexcVenueStale по-долу в
// buildMrExperimentalSignal), не от реалния ENTRY момент, който може да
// дойде часове по-късно (AKE случая: ~3.8ч). Вече имаме ПОТВЪРДЕНА работеща
// MEXC REST достъпност от Worker edge-а (виж fetchMexcFuturesKlinesRaw/
// fetchMexcSpotKlinesRaw, task "MEXC fallback price source") - реюзваме
// СЪЩИТЕ функции тук (limit=1, futures първо, после spot - огледално на
// fetchAllKlinesForSymbol-ия ред), само ЕДНОКРАТНО при реален ENTRY (не на
// всеки тик) - нулев допълнителен recurring мрежов разход. Никога не
// хвърля - ENTRY известието не бива да зависи от достъпността на тая
// добавка (виж вика в processMrPoolMember по-долу, graceful fallback към
// стария mrEvent snapshot при null).
// ПОДОБРЕНО ПРЕДСТАВЯНЕ (2026-12-05, собственикът - "показваната информация
// да отговаря точно на наличните данни", БЕЗ нова заявка/входна логика) -
// връщаме и venue ('mexc_futures'/'mexc_spot') И candleAt (отворянето на
// самата 5м свещ, от която идва close-ът) - СЪЩИТЕ две заявки по-долу вече ги
// носят в отговора си, просто ги чели по-горе само частично (само close).
// Позволява съобщението да покаже "референтна цена (фючърси/спот, свещ в
// HH:MM)" вместо имплицитно да претендира фючърсна изпълнимост за спот цена.
async function fetchMexcLivePrice(symbol, fetchImpl = fetch) {
  try {
    const futuresKlines = await fetchMexcFuturesKlinesRaw(symbol, '5m', 1, fetchImpl);
    if (Array.isArray(futuresKlines) && futuresKlines.length) {
      const last = futuresKlines[futuresKlines.length - 1];
      const close = parseFloat(last[4]);
      if (Number.isFinite(close) && close > 0) return { price: close, venue: 'mexc_futures', candleAt: last[0] };
    }
  } catch (e) { /* пада към spot по-долу */ }
  try {
    const spotKlines = await fetchMexcSpotKlinesRaw(symbol, '5m', 1, fetchImpl);
    if (Array.isArray(spotKlines) && spotKlines.length) {
      const last = spotKlines[spotKlines.length - 1];
      const close = parseFloat(last[4]);
      if (Number.isFinite(close) && close > 0) return { price: close, venue: 'mexc_spot', candleAt: last[0] };
    }
  } catch (e) { /* няма MEXC данни - fallback към stale snapshot в buildMrExperimentalSignal */ }
  return null;
}

// ENTRY SNAPSHOT (2026-12-06, т.4 от директивата) - еднократен запис на
// цена/OI/Funding/CVD-Taker Flow/SPARK състояние В МОМЕНТА НА ENTRY, с
// източник/борса/час/прозорец за всяко поле, когато са известни. ЧИСТО
// копиране на СТОЙНОСТИ, ВЕЧЕ изчислени от СЪЩИЯ scanSymbolSignals тик
// (result) и СЪЩИЯ mrEvent/mexcLivePrice, вече извлечени от caller-а (виж
// processMrPoolMember) - нулева нова мрежова заявка. Напълно отделно от
// rolling oiPriceCrossShadow (който се ПРЕЗАПИСВА всеки тик) - тук пишем
// ЕДНОКРАТНО, при самия ENTRY, никога повторно (виж wiring-а по-долу -
// guard-нато зад "!episode.entrySnapshot").
// "Записано при ENTRY не означава непременно измерено при ENTRY" - funding
// идва от mrEvent (стар MR snapshot от момента на детекция, mr.detected),
// докато price/OI/CVD/SPARK идват от СЪЩИЯ жив тик като самия ENTRY -
// measuredAt разграничава това явно за всяко поле поотделно.
function buildMrEntrySnapshot({ result, mrEvent, mexcLivePrice, now }) {
  const mexcVenue = mrEvent?.venues?.mexc ?? null;
  const mrDetectedAtMs = mrEvent?.times?.detected != null ? mrEvent.times.detected * 1000 : null;
  return {
    writtenAt: now,
    price: {
      binance: { price: result?.price ?? null, venue: 'binance_futures', measuredAt: now },
      mexc: mexcLivePrice
        ? { price: mexcLivePrice.price, venue: mexcLivePrice.venue, candleAt: mexcLivePrice.candleAt ?? null, measuredAt: now }
        : null,
    },
    oi: { deltaPct: result?.oiDeltaPct ?? null, windowMin: 15, venue: 'binance_futures', measuredAt: now },
    // funding ВИНАГИ от mr_snapshot (виж коментара при mexcSpreadFundingSource
    // по-горе - "НИКОГА от жив фийд") - measuredAt тук е mr.detected, НЕ now.
    funding: mexcVenue?.funding != null
      ? { pct: mexcVenue.funding, venue: 'mexc_futures', source: 'mr_snapshot', measuredAt: mrDetectedAtMs }
      : null,
    takerFlow: { delta5m: result?.takerDelta5m ?? null, delta15m: result?.takerDelta15m ?? null, venue: 'binance_futures', measuredAt: now },
    spark: {
      key: result?.sparkKey ?? null, direction: result?.sparkDirection ?? null,
      tier: result?.sparkTier ?? null, maxScore: result?.sparkMaxScore ?? null, measuredAt: now,
    },
  };
}

function buildMrExperimentalSignal({ matureEntry, result, mrEvent, now, liqRelayLiveState = null, mexcLivePrice = null }) {
  const direction = matureEntry.direction;
  if (direction !== 'long' && direction !== 'short') return null;
  const entryPrice = matureEntry.triggerClose ?? result.price;
  if (entryPrice == null) return null;
  const sign = direction === 'long' ? 1 : -1;
  const atr = result.atr1h;
  const dataQuality = [];

  const entryZone = (atr > 0)
    ? { low: entryPrice - MR_SIGNAL_ENTRY_ZONE_ATR_MULT * atr, high: entryPrice + MR_SIGNAL_ENTRY_ZONE_ATR_MULT * atr }
    : { low: entryPrice, high: entryPrice };
  if (!(atr > 0)) dataQuality.push('no_atr_entry_zone_degraded');

  const maxChase = matureEntry.structRef ?? null;
  if (maxChase == null) dataQuality.push('no_struct_ref_max_chase');

  // SL кандидати (срещу посоката) - реални структурни нива + ATR fallback,
  // винаги наличен (виж коментара над функцията - "сравняваме варианти").
  const slCandidates = [];
  const pushSl = (price, source) => { if (price != null && Number.isFinite(price) && sign * (entryPrice - price) > 0) slCandidates.push({ price, source }); };
  if (direction === 'long') { pushSl(result.support, 'support'); pushSl(result.vpVal, 'vp_val'); }
  else { pushSl(result.resistance, 'resistance'); pushSl(result.vpVah, 'vp_vah'); }
  if (atr > 0) pushSl(entryPrice - sign * MR_SIGNAL_SL_ATR_MULT * atr, 'atr_fallback');
  const structuralSl = slCandidates.filter(c => c.source !== 'atr_fallback').sort((a, b) => sign * (b.price - a.price));
  const primarySl = structuralSl[0] || slCandidates.find(c => c.source === 'atr_fallback') || null;
  if (!structuralSl.length) dataQuality.push('sl_atr_fallback_only');

  // TP кандидати (по посока) - vp POC target / liq gravity магнит / HVN
  // магнити по пътя / ATR fallback.
  const tpCandidates = [];
  const pushTp = (price, source, extra) => { if (price != null && Number.isFinite(price) && sign * (price - entryPrice) > 0) tpCandidates.push({ price, source, ...extra }); };
  if (result.targetDirection === direction) pushTp(result.targetPrice, 'vp_poc_target');
  if (result.liqGravityDirection === direction) pushTp(result.liqGravityClusterPrice, 'liq_gravity', { usd: result.liqGravityClusterUsd });
  for (const m of (result.targetMagnets || [])) pushTp(m.price, 'hvn_magnet');
  if (atr > 0) pushTp(entryPrice + sign * MR_SIGNAL_TP_ATR_MULT * atr, 'atr_fallback');
  const structuralTp = tpCandidates.filter(c => c.source !== 'atr_fallback').sort((a, b) => sign * (a.price - b.price));
  const primaryTp = structuralTp[0] || tpCandidates.find(c => c.source === 'atr_fallback') || null;
  if (!structuralTp.length) dataQuality.push('tp_atr_fallback_only');

  // ЗАКЪСНЯЛ ВХОД / ИЗЧЕРПАН ИМПУЛС (добавено по конкретна бележка на
  // собственика, 29.11, GRVT референтен случай - виж 5-те MEXC графики в
  // discussion-а: SHORT сигналът дойде след ВЕЧЕ реализиран голям спад,
  // 8 мин по-късно цената вече отскачаше обратно). Сравнява ВЕЧЕ изминатото
  // разстояние от последния близък екстремум (resistance/support, 20ч
  // прозорец - СЪЩИЯТ, който Entry Engine-ът вече ползва другаде, НЕ нов
  // lookback) до entry спрямо ATR - ПРЕИЗПОЛЗВА MR_NO_CHASE_ATR_MULT (вече
  // съществуващ праг на pool ниво за "не гоним"), НЕ нов изфабрикуван праг.
  // Чисто информативно поле (extensionTier) - НЕ veto/гейт, само за преценка
  // "остатъчен потенциал" vs "риск от рязко обръщане" при сравнение на варианти.
  const extremeRef = direction === 'short' ? result.resistance : result.support;
  const alreadyMovedPct = (extremeRef != null && extremeRef > 0) ? Math.abs((entryPrice - extremeRef) / extremeRef) * 100 : null;
  const alreadyMovedAtr = (extremeRef != null && atr > 0) ? Math.abs(entryPrice - extremeRef) / atr : null;
  const extensionTier = alreadyMovedAtr != null ? (alreadyMovedAtr >= MR_NO_CHASE_ATR_MULT ? 'extended' : 'fresh') : null;
  if (extremeRef == null) dataQuality.push('no_recent_extreme_extension_unknown');

  // ОБЕЗСИЛВАНЕ = extremeRef, НЕ maxChase (2026-12-06, собственикът одобри
  // разделянето на трите понятия - STRK SHORT/1000BONK LONG/BILL казусите).
  // Коренът на объркването: maxChase (structRef) за SHORT е lastSwingLow -
  // референтна точка ПОД входа (целта на reversion-а, ползвана pre-entry от
  // isTooExtended за "не гоним вече приключило движение"), докато
  // ОБЕЗСИЛВАНЕТО на тезата логично трябва да е на ПРОТИВОПОЛОЖНАТА страна
  // (над входа за SHORT - ако цената затвори обратно над структурата,
  // тезата "reversion от връх" е грешна). extremeRef (resistance за SHORT,
  // support за LONG) вече е ТОЧНО тая противоположна референция - само
  // преизползваме, никакъв нов индикатор.
  //
  // СТРАНА-ПРОВЕРКА (изрично поискана) - extremeRef трябва действително да е
  // над входа за SHORT / под входа за LONG. Ако НЕ е (нетипичен edge case -
  // напр. support/resistance прозорецът вече е "изпреварен" от самата
  // ценова динамика), НЕ представяме числото като валидно структурно
  // обезсилване - пада към primarySl, с явно обозначен източник
  // (invalidationSource), вместо тихо да показваме грешно-странично ниво.
  const extremeRefValidSide = extremeRef != null && sign * (entryPrice - extremeRef) > 0;
  if (extremeRef != null && !extremeRefValidSide) dataQuality.push('invalidation_extreme_ref_wrong_side_discarded');
  let invalidation = null, invalidationSource = null;
  if (extremeRefValidSide) {
    invalidation = extremeRef;
    invalidationSource = 'extreme_ref';
  } else if (primarySl) {
    invalidation = primarySl.price;
    invalidationSource = 'primary_sl_fallback';
  }
  if (invalidation == null) dataQuality.push('no_invalidation_level');

  const riskPct = primarySl ? Math.abs(entryPrice - primarySl.price) / entryPrice * 100 : null;
  const rewardPct = primaryTp ? Math.abs(primaryTp.price - entryPrice) / entryPrice * 100 : null;
  const riskRewardRatio = (riskPct != null && rewardPct != null && riskPct > 0) ? rewardPct / riskPct : null;

  const validityHours = MR_SIGNAL_VALID_HOURS[matureEntry.mode] ?? 3;
  const validUntil = now + validityHours * 3600000;

  // БИНАНС (аналитична) СРЕЩУ MEXC (изпълнима) ЦЕНА - РЕАЛНИ per-venue данни от
  // mrevent.venues.mexc (spread/premium/funding - виж MR спецификацията), НЕ
  // оценка/предположение.
  const mexcVenue = mrEvent?.venues?.mexc ?? null;
  let mexcExecutablePrice = null, mexcPremiumPct = null, mexcSpreadPct = null, mexcFundingPct = null, mexcDataSource = 'none';
  // ЖИВА MEXC ЦЕНА (2026-12-04, т.4) - предпочитана пред стария snapshot,
  // виж fetchMexcLivePrice по-горе - директно измерена ПРИ самия ENTRY
  // момент, не реконструирана от стара премия. spread/funding (ако ги има)
  // остават от mrEvent - живият kline fetch ги не носи (виж mexcSpreadFunding
  // Source по-долу - изрично отбелязваме това, не само мълчаливо го носим).
  const mexcLiveAvailable = mexcLivePrice != null && mexcLivePrice.price != null && mexcLivePrice.price > 0;
  // РЕФЕРЕНТНА ЦЕНА, НЕ "ИЗПЪЛНИМА" (2026-12-05, собственикът - "спот цената
  // да не се представя като изпълнима за фючърсния контракт", "разграничаваме
  // актуалността от потвърдената изпълнимост") - mexcReferenceVenue казва
  // ТОЧНО от какво идва числото (futures/spot/стар snapshot estimate), а
  // mexcContractExecutableConfirmed е ОТДЕЛЕН флаг от свежестта
  // (executablePriceReliable по-долу) - вярно само когато имаме ЖИВА futures
  // котировка (същия инструмент, който анализът всъщност следи); спот е
  // различен инструмент (basis риск), а стария snapshot е реконструкция -
  // никое от двете не е "потвърдена изпълнимост", дори ако е свежо/налично.
  let mexcReferenceVenue = null, mexcReferenceCandleAt = null, mexcContractExecutableConfirmed = false;
  if (mexcLiveAvailable) {
    mexcExecutablePrice = mexcLivePrice.price;
    mexcPremiumPct = ((mexcLivePrice.price - entryPrice) / entryPrice) * 100;
    mexcSpreadPct = (mexcVenue && mexcVenue.spread != null) ? mexcVenue.spread * 100 : null;
    mexcFundingPct = (mexcVenue && mexcVenue.funding != null) ? mexcVenue.funding : null;
    mexcDataSource = 'live_fetch';
    mexcReferenceVenue = mexcLivePrice.venue; // 'mexc_futures' | 'mexc_spot'
    mexcReferenceCandleAt = mexcLivePrice.candleAt ?? null;
    mexcContractExecutableConfirmed = mexcLivePrice.venue === 'mexc_futures';
  } else if (mexcVenue && mexcVenue.contract) {
    mexcPremiumPct = mexcVenue.premium ?? null;
    mexcSpreadPct = mexcVenue.spread != null ? mexcVenue.spread * 100 : null;
    mexcFundingPct = mexcVenue.funding ?? null;
    mexcExecutablePrice = mexcPremiumPct != null ? entryPrice * (1 + mexcPremiumPct / 100) : null;
    mexcDataSource = 'mr_snapshot';
    mexcReferenceVenue = 'mr_snapshot_estimate'; // реконструкция от стара премия, НЕ пряка котировка
  } else {
    dataQuality.push('no_mexc_venue_data');
  }
  // spread/funding НИКОГА не идват от живия kline fetch (той носи само close) -
  // ВИНАГИ от mrEvent (ако го има), дори когато самата ЦЕНА е жива - честно
  // обозначаваме тая разлика, вместо да изглежда all-or-nothing свежо.
  const mexcSpreadFundingSource = (mexcSpreadPct != null || mexcFundingPct != null) ? 'mr_snapshot' : 'unavailable';
  // СВЕЖЕСТ на MEXC venue данните (находка от AKE случая, 30.11 - собственикът
  // отбеляза, че premium/spread идват от mrEvent.venues.mexc, снимка от МОМЕНТА
  // НА ДЕТЕКЦИЯ - mrEvent.times.sent, секунди), а не от момента на реалния
  // ENTRY (`now`), който може да дойде часове по-късно (AKE: ~3.8ч). Честен
  // observability флаг, реюзва СЪЩИЯ validityHours праг, вече дефиниран за
  // самия сигнал - НЕ нов изфабрикуван праг.
  const mexcVenueAgeMs = mrEvent?.times?.sent != null ? now - mrEvent.times.sent * 1000 : null;
  const mexcVenueStale = mexcVenueAgeMs != null && mexcVenueAgeMs > validityHours * 3600000;
  if (mexcVenueStale) dataQuality.push('mexc_venue_data_stale');
  // ПО-СИЛНО от observability флага по-горе (30.11, изрична директива -
  // "проверка на актуалността на MEXC цените, ПРЕДИ да бъдат използвани за
  // изпълними входове и R:R") - executablePriceReliable=false НЕ скрива
  // числото (пазим го за прозрачност), но явно маркира, че не бива да се
  // трети като текущо изпълнима цена. true само когато ИМАМЕ venue данни И
  // те не са остарели.
  // (2026-12-05, собственикът - "разграничаваме актуалността на котировката
  // от потвърдената изпълнимост") - ТОВА поле отговаря САМО на "колко свежо/
  // надеждно е самото ЧИСЛО" (актуалност), НЕ на "е ли точно фючърсния
  // контракт" (виж mexcContractExecutableConfirmed по-горе - отделен флаг).
  // Жива СПОТ цена напр. е reliable=true (свежа, числото е вярно за спот),
  // но contractExecutableConfirmed=false (друг инструмент от фючърсния,
  // basis риск) - двете вече не са един и същ булев отговор.
  const mexcExecutablePriceReliable = mexcLiveAvailable || (mexcVenue != null && mexcVenue.contract === true && !mexcVenueStale);

  const slippagePctEstimate = mexcSpreadPct != null ? mexcSpreadPct / 2 : null;
  if (slippagePctEstimate == null) dataQuality.push('slippage_estimate_unavailable');
  dataQuality.push('fee_estimate_static_not_live');
  const totalCostPct = MR_SIGNAL_TAKER_FEE_PCT_ESTIMATE * 2 + (mexcSpreadPct || 0) + (slippagePctEstimate || 0);
  const netRewardPct = rewardPct != null ? rewardPct - totalCostPct : null;
  const netRiskPct = riskPct != null ? riskPct + totalCostPct : null;
  const netRiskRewardRatio = (netRewardPct != null && netRiskPct != null && netRiskPct > 0) ? netRewardPct / netRiskPct : null;

  // "ТЪЛПА"/CROWDING - риск от рязко обръщане (squeeze): реално financing
  // (mexcFundingPct, виж по-горе) в посока, която предполага ПРЕКАЛЕНО много
  // участници вече на същата страна - знаков тест, БЕЗ изфабрикуван праг за
  // величина (виж директивата "без преждевременно фиксиране на прагове").
  // SHORT + отрицателно финансиране = шортовете плащат лонговете = вече
  // пренаселен шорт -> по-висок риск от squeeze нагоре (точно GRVT риска).
  const fundingAgainstPosition = mexcFundingPct != null
    ? (direction === 'short' ? mexcFundingPct < 0 : mexcFundingPct > 0)
    : null;

  const liqContextUnavailable = isLiqContextUnavailable(now, liqRelayLiveState);
  if (liqContextUnavailable) dataQuality.push('liq_context_unavailable');

  // TP1/TP2/TP3 + RUNNER (експериментално, 30.11 - "не искам изкуствено
  // ограничаване на потенциала" при устойчиви импулси като EVAA/FIGHT/EUL).
  // ЧИСТО ДОПЪЛНИТЕЛНО поле - НЕ заменя primaryTp/riskRewardRatio по-горе,
  // които остават единствената база за текущите veto/гейт решения.
  const tpLadder = buildTpLadder({ tpVariants: tpCandidates, entryPrice, direction, atr });
  const runnerPlan = tpLadder ? buildRunnerPlan({ tpLadder, atr }) : null;
  const practicalEntryZone = calcPracticalEntryZone({ direction, entryZone, primarySl: primarySl ? primarySl.price : null, primaryTp: primaryTp ? primaryTp.price : null, invalidation, maxChase });

  // НЕ-ИЗПОЛЗВАЕМ ВХОД (06.12, реални COMP/ESPORTS казуси, донесени от
  // собственика - "при празна допустима зона или неизгодно R:R да няма
  // известие, представено като използваем ENTRY"). Чисто изчислено тук
  // (pure, директно тестваемо), caller-ят (processMrPoolMember) само ЧЕТЕ
  // notificationSuppressed, за да реши дали да прати Telegram известието
  // или да отвори REWATCH наблюдение. Два независими, обективни признака:
  // (1) practicalEntryZone.admissible===false (вкл. 'beyond_max_chase' след
  //     днешния фикс по-горе - COMP казус); (2) netRiskRewardRatio ПОЗНАТО
  //     число под MR_SIGNAL_MIN_NET_RR (ESPORTS - 0.24). null (липсващи
  //     данни) НИКОГА не блокира - отсъствие на данни не е доказателство за
  //     лош сигнал (виж isMrExperimentalExpired за същия защитен принцип).
  const zoneUnusable = !practicalEntryZone.admissible;
  const rrUnusable = netRiskRewardRatio != null && netRiskRewardRatio < MR_SIGNAL_MIN_NET_RR;
  // ЦЕНА ИЗВЪН PRACTICAL ZONE ПРИ САМИЯ МОМЕНТ НА СИГНАЛА (10.12, реален SOPH
  // LONG казус - zone [0.00062144, 0.0006233] admissible:true (zoneUnusable
  // горе проверява само "съществува ли НЯКАКЪВ допустим диапазон", НЕ дали
  // текущата изпълнима цена е В него), но mexcExecutablePrice=0.0006247 -
  // вече над high. Известието представяше сигнала като незабавно изпълним
  // ENTRY, докато реално цената вече е избягала отвъд зоната - СЪЩИЯТ клас
  // проблем като COMP/ESPORTS (06.12), само че зоната тук НЕ е празна,
  // просто вече не покрива текущата цена. Проверка СПРЯМО АКТУАЛНАТА
  // ИЗПЪЛНИМА MEXC ЦЕНА (не Binance entryPriceBinance - MEXC е реалната
  // изпълнима борса за позицията), ЦЯЛАТА зона (low И high, не само MAX
  // CHASE страната), симетрично LONG/SHORT. Само когато MEXC цената е
  // РЕАЛНО надеждна (mexcExecutablePriceReliable) - стара/непотвърдена
  // котировка не бива да суспендира известие заради собствената си
  // неточност (същия принцип като "null никога не блокира" по-долу).
  // Suppress-ът (reuse на СЪЩИЯ notificationSuppressed/REWATCH механизъм,
  // НЕ нов) естествено разграничава "незабавно изпълним" (цена В зоната -
  // известие веднага) от "условен" (цена извън зоната - REWATCH продължава
  // да следи, а СЛЕДВАЩОТО processMrPoolMember извикване през
  // runMrRewatchAnalysis автоматично пресмята experimental отново и праща
  // известие, АКО/КОГАТО цената се върне в зоната - никакъв нов trigger път).
  const priceOutsideZone = !zoneUnusable && mexcExecutablePrice != null && mexcExecutablePriceReliable === true
    && (mexcExecutablePrice > practicalEntryZone.high || mexcExecutablePrice < practicalEntryZone.low);
  const notificationSuppressed = zoneUnusable || rrUnusable || priceOutsideZone;
  const notificationSuppressedReason = zoneUnusable ? 'no_admissible_entry_zone'
    : rrUnusable ? 'unfavorable_net_rr'
    : priceOutsideZone ? 'price_outside_practical_zone'
    : null;

  return {
    direction, mode: matureEntry.mode,
    entryPriceBinance: entryPrice, entryZone, practicalEntryZone, maxChase, invalidation, invalidationSource,
    slVariants: slCandidates, tpVariants: tpCandidates,
    primarySl: primarySl ? primarySl.price : null, primarySlSource: primarySl ? primarySl.source : null,
    primaryTp: primaryTp ? primaryTp.price : null, primaryTpSource: primaryTp ? primaryTp.source : null,
    riskRewardRatio, riskPct, rewardPct,
    // ИЗРИЧНА БАЗА (виж calcDynamicMrRiskReward.riskRewardBasis за живата
    // версия) - R:R тук е ВИНАГИ спрямо entryPrice (triggerClose - Binance
    // аналитичната цена В МОМЕНТА НА СИГНАЛА), никога спрямо MEXC
    // референтна или действителен fill (действителен fill не се записва
    // никъде автоматично в системата днес).
    riskRewardBasis: 'binance_analytical',
    tpLadder, runnerPlan,
    extension: { alreadyMovedPct, alreadyMovedAtr, extremeRef, tier: extensionTier },
    reversalRisk: { fundingAgainstPosition },
    validUntil, validityHours,
    costs: {
      feePctPerLeg: MR_SIGNAL_TAKER_FEE_PCT_ESTIMATE, fundingPct: mexcFundingPct, spreadPct: mexcSpreadPct,
      slippagePctEstimate, totalCostPct, netRiskRewardRatio, netRewardPct, netRiskPct,
    },
    mexc: {
      executablePrice: mexcExecutablePrice, premiumPct: mexcPremiumPct, spreadPct: mexcSpreadPct,
      dataAgeMs: mexcVenueAgeMs, executablePriceReliable: mexcExecutablePriceReliable, dataSource: mexcDataSource,
      referenceVenue: mexcReferenceVenue, referenceCandleAt: mexcReferenceCandleAt,
      contractExecutableConfirmed: mexcContractExecutableConfirmed, spreadFundingSource: mexcSpreadFundingSource,
    },
    liqContextUnavailable,
    dataQuality,
    notificationSuppressed, notificationSuppressedReason,
  };
}

// DYNAMIC NET R:R (2026-12-04, т.5 от директивата) - "запазваме оригиналното
// R:R за историческата статистика. Проучи допълнително динамично R:R
// спрямо актуална, надеждна котировка, без презаписване на оригиналния
// сигнал." - потвърдено от диагностиката: `episode.experimental` е
// еднократен snapshot, никога не се презаписва след buildMrExperimentalSignal
// (виж BACKFILL тестовете по-горе) - тая функция НИКОГА не пипа episode-а,
// само ЧЕТЕ и смята отделно. "Надеждна актуална котировка" = ЖИВАТА Binance
// цена (scanSymbolSignals винаги я взима прясно, за разлика от mrEvent.
// venues.mexc, което е еднократна снимка от момента на детекция и никога
// не се обновява - честно НЕ се представя като "обновено", costsReused
// флагира това изрично). Преизползва СЪЩИТЕ SL/TP нива, вече избрани в
// оригиналния сигнал (primarySl/primaryTp) - НЕ преизчислява нова структура,
// само "ако влизахме СЕГА, при тия вече избрани нива, какво би било R:R".
// Чиста функция (огледално на buildMrExperimentalSignal по-горе) - `result`
// идва ВЕЧЕ изваден от повикващия (виж /mr-dynamic-rr по-долу), нулево
// скрито мрежово извикване тук.
// СТАТУС (2026-12-06, WLFI LONG казус - "не показваме подвеждащо
// положително R:R вследствие на Math.abs") - знакови сравнения спрямо
// посоката, НЕ Math.abs: Math.abs дава положително число за riskPct
// дори когато currentPrice вече е ОТВЪД primarySl (грешната страна) -
// скрива точно състоянието, което искаме да покажем. Приоритет при
// съвпадение (напр. цена отвъд и SL, и invalidation едновременно):
// tp_reached > invalidation_breached > sl_breached > max_chase_breached >
// active - по-тежкото структурно състояние печели.
// ВАЖНО РАЗГРАНИЧЕНИЕ: "цената СЕГА (последна проверена свещ) е отвъд SL"
// НЕ е "стопът е бил задействан" - нямаме tick-ниво данни, само периодични
// close цени от scanSymbolSignals - истинско изпълнение/slippage остава
// непознато. status тук е наблюдение на текущо състояние, не исторически
// trigger факт.
function classifyMrDynamicRiskStatus({ direction, currentPrice, primarySl, invalidation, primaryTp, maxChase }) {
  const sign = direction === 'long' ? 1 : -1;
  // "Достигнат ИЛИ преминат" (т.2 от директивата) - <=0, не само <0: точно
  // на нивото се брои за достигнат, не само отвъд него.
  const slBreached = primarySl != null && sign * (currentPrice - primarySl) <= 0;
  const invalidationBreached = invalidation != null && sign * (currentPrice - invalidation) <= 0;
  const tpReached = primaryTp != null && sign * (currentPrice - primaryTp) >= 0;
  // MAX CHASE е В ПОСОКАТА на входа (вече избягал допълнително преди/след
  // ENTRY) - отделно от SL/invalidation/TP риск-стълбицата, не ѝ замества приоритета.
  const maxChaseBreached = maxChase != null && sign * (currentPrice - maxChase) > 0;
  if (tpReached) return { status: 'tp_reached', slBreached, invalidationBreached, tpReached, maxChaseBreached };
  if (invalidationBreached) return { status: 'invalidation_breached', slBreached, invalidationBreached, tpReached, maxChaseBreached };
  if (slBreached) return { status: 'sl_breached_needs_reassessment', slBreached, invalidationBreached, tpReached, maxChaseBreached };
  if (maxChaseBreached) return { status: 'max_chase_breached', slBreached, invalidationBreached, tpReached, maxChaseBreached };
  return { status: 'active', slBreached, invalidationBreached, tpReached, maxChaseBreached };
}

function calcDynamicMrRiskReward(episode, result) {
  if (!episode || !episode.experimental || !episode.ss?.entry) return null;
  const exp = episode.experimental;
  const { direction, primarySl, primaryTp } = exp;
  if ((direction !== 'long' && direction !== 'short') || primarySl == null || primaryTp == null) return null;
  const currentPrice = result?.price;
  if (currentPrice == null) return null;
  const statusInfo = classifyMrDynamicRiskStatus({
    direction, currentPrice, primarySl, invalidation: exp.invalidation ?? null, primaryTp, maxChase: exp.maxChase ?? null,
  });
  // ЗНАКОВИ, НЕ Math.abs (2026-12-06, независима проверка на PR #263 -
  // "при status, различен от active, да няма подвеждащо приложимо
  // положително R:R... маркирай неприложимите стойности като null/N-A").
  // Положително = разстоянието все още е В ПРАВИЛНАТА посока (нормален
  // активен случай); отрицателно би значело нивото вече е пробито - но
  // при status!=='active' цялата R:R family пада на null, status/breach
  // флаговете (винаги върнати) обясняват защо.
  const isActive = statusInfo.status === 'active';
  const riskPct = isActive
    ? (direction === 'long' ? (currentPrice - primarySl) / currentPrice * 100 : (primarySl - currentPrice) / currentPrice * 100)
    : null;
  const rewardPct = isActive
    ? (direction === 'long' ? (primaryTp - currentPrice) / currentPrice * 100 : (currentPrice - primaryTp) / currentPrice * 100)
    : null;
  const riskRewardRatio = (isActive && riskPct > 0) ? rewardPct / riskPct : null;
  const totalCostPct = exp.costs?.totalCostPct ?? null;
  const netRewardPct = (isActive && totalCostPct != null) ? rewardPct - totalCostPct : null;
  const netRiskPct = (isActive && totalCostPct != null) ? riskPct + totalCostPct : null;
  const netRiskRewardRatio = (netRiskPct != null && netRiskPct > 0) ? netRewardPct / netRiskPct : null;
  const entryPrice = episode.ss.entry.price;
  const priceMovedSinceEntryPct = (entryPrice != null && entryPrice > 0) ? (currentPrice - entryPrice) / entryPrice * 100 : null;
  return {
    ...statusInfo,
    currentPrice, priceMovedSinceEntryPct,
    riskPct, rewardPct, riskRewardRatio,
    netRiskPct, netRewardPct, netRiskRewardRatio,
    originalNetRiskRewardRatio: exp.costs?.netRiskRewardRatio ?? null,
    // ИЗРИЧНА БАЗА (2026-12-06, WLFI LONG казус - "спрямо коя цена е
    // изчислено R:R") - тая функция винаги смята спрямо ЖИВАТА currentPrice
    // и вече избраните SL/TP от оригиналния сигнал - НЕ Binance
    // аналитичната цена при сигнала (виж experimental.riskRewardBasis за
    // тая), НЕ MEXC референтна, НЕ действителен fill (не се записва никъде
    // автоматично в системата днес - честно отсъствие, не предположение).
    riskRewardBasis: 'live_price_vs_signal_levels',
    costsReused: {
      totalCostPct,
      mexcPremiumFromOriginalSnapshot: true, // няма живо извличане на MEXC премия - преизползва СЪЩИЯ разходен модел от момента на ENTRY
      mexcSnapshotReliableAtEntry: exp.mexc?.executablePriceReliable ?? null,
    },
  };
}

// ---- MR СИГНАЛНА ПРЕОЦЕНКА (т.9, 11.12.2026 - "четиричасовата преоценка...
// своевременно обезсилване при установена невалидност преди този срок...
// Първоначалният ENTRY snapshot остава непроменяем... не изпращай
// дублиращи ENTRY сигнали") - реюзва calcDynamicMrRiskReward 1:1 (виж
// по-горе, вече смята status/riskPct/rewardPct/netRiskRewardRatio спрямо
// ЖИВАТА цена и ВЕЧЕ избраните SL/TP нива) - тук само ДОБАВЯ верждикт
// (strengthened/valid/weakened/invalidated), еднократни известия и
// append-only история, в ИЗОЛИРАН KV namespace (mrrevaluation:{id}) -
// НИКОГА не пипа mrepisode:/episode.ss.entry/episode.entrySnapshot/
// episode.experimental - "непроменяем" по конструкция, не по конвенция.
//
// Два независими тригера, огледално на изричната заявка ("преоценка СЛЕД
// 4ч" + "своевременно обезсилване... ПРЕДИ този срок"):
// (1) 'early_resolution' - статусът ВЕЧЕ е tp_reached/invalidation_breached/
//     sl_breached_needs_reassessment (виж classifyMrDynamicRiskStatus) -
//     проверява се на ВСЕКИ тик (нулево чакане до 4ч), еднократно.
// (2) 'deadline' - validUntil (ВЕЧЕ съществуващото поле от experimental,
//     4ч за mean_reversion/2ч за trend_continuation - виж MR_SIGNAL_VALID_
//     HOURS - реюзва СЪЩИЯ праг, не нов "твърдо 4ч" магически номер) е
//     изтекъл, БЕЗ да е имало early_resolution - еднократно.
// И двата guard-нати "не повтаряй" чрез вече съществуващите записи в
// revaluations[] (same convention като ERE's immutable-initial/append).
//
// САМО за ДЕЙСТВИТЕЛНО ИЗПРАТЕНИ сигнали (episode.ss.signal_sent != null) -
// суспендиран (REWATCH-pending) сигнал никога не е бил "издаден" на
// собственика, затова не получава преоценка на вече несъществуващо
// известие.
// КОРЕКЦИЯ (11.12.2026, реални SOPH/AVAAI/ESPORTS преоценки сутринта - "липсват
// числови стойности за риск и потенциал, при непроменени SL/TP") - коренът:
// calcDynamicMrRiskReward (установена функция, виж по-горе) умишлено връща
// null за riskPct/rewardPct при ВСЯКО non-'active' състояние, вкл.
// max_chase_breached (WLFI казус, PR #263). Проблемът: MAX CHASE (pre-entry
// "не гоним" праг) обикновено седи МНОГО близо до самата входна цена (виж
// calcPracticalEntryZone) - потвърдено с реалните числа на собственика
// (AVAAI: MAX CHASE 0.007788 срещу вход 0.007815; ESPORTS: MAX CHASE
// 0.007898 срещу вход 0.007889) - затова ПОЧТИ ВСЯКА позиция, която не е
// веднага стопирана, технически го "пробива" само след минимално
// благоприятно движение. max_chase_breached СЛЕД ENTRY не е провал на
// тезата (за разлика от invalidation/SL) - просто "вече не е свеж вход".
// Поправката е ЛОКАЛНА за преоценката (нов helper по-долу) -
// calcDynamicMrRiskReward/WLFI поведението другаде (/mr-dynamic-rr) остава
// изрично непипнато.
function calcMrRevaluationRiskReward({ direction, currentPrice, primarySl, primaryTp, totalCostPct }) {
  if (currentPrice == null || primarySl == null || primaryTp == null) return null;
  const riskPct = direction === 'long' ? (currentPrice - primarySl) / currentPrice * 100 : (primarySl - currentPrice) / currentPrice * 100;
  const rewardPct = direction === 'long' ? (primaryTp - currentPrice) / currentPrice * 100 : (currentPrice - primaryTp) / currentPrice * 100;
  const riskRewardRatio = riskPct > 0 ? rewardPct / riskPct : null;
  const netRewardPct = totalCostPct != null ? rewardPct - totalCostPct : null;
  const netRiskPct = totalCostPct != null ? riskPct + totalCostPct : null;
  const netRiskRewardRatio = (netRiskPct != null && netRiskPct > 0) ? netRewardPct / netRiskPct : null;
  return { riskPct, rewardPct, riskRewardRatio, netRiskPct, netRewardPct, netRiskRewardRatio };
}

// РЕД НА ДОСТИГАНЕ (12.12.2026 follow-up - "кое е достигнато първо, TP или
// SL/INVALIDATION, е задължително да установим") - ЗАМЕНЯ предишната
// bestPrice/worstPrice extremum-базирана версия (PR #277), която игнорираше
// РЕДА: "worst-ever печели безусловно" означаваше, че TP, достигнат ПЪРВИ,
// последван по-късно от SL пробив, се отчиташе като обезсилен губещ сигнал,
// въпреки че тезата вече беше реализирана успешно преди SL въобще да се
// пробие - точно обратното на поисканото "ако първо е достигнат TP,
// последващото достигане на SL не трябва да превръща успешния сигнал в
// губещ".
// Обходва свещите ПОРЕДНО (openTime ascending, само свещи СЛЕД entryAt -
// същата конвенция като resolveTargetHits по-горе), спира на ПЪРВАТА свещ,
// която докосва adverse (SL ИЛИ invalidation) и/или favorable (TP) ниво:
// - само favorable -> 'tp_reached' (по-късен adverse вече не се гледа - спряли сме)
// - само adverse -> 'invalidation_breached'/'sl_breached_needs_reassessment'
//   (по-късно възстановяване на цената вече не се гледа - СТИКИ, изрично поискано)
// - И ДВЕТЕ в ЕДНА И СЪЩА 5-мин свещ -> 'unconfirmed_sequence' - честно "не
//   знаем кое е първо" (същия принцип като approxHitAt коментара в
//   resolveTargetHits - знаем само "в рамките на тая свещ", не точната
//   секунда); ВАЖНО за достоверността на историческата статистика и
//   сравнителните тестове - НЕ отгатваме накъдето "изглежда по-вероятно".
// Нищо докоснато по целия път -> 'active' (живия статус решава - active/max_chase_breached).
function classifyMrPathStatus({ direction, candles, entryAt, primarySl, invalidation, primaryTp }) {
  const list = Array.isArray(candles) ? candles : [];
  for (const candle of list) {
    if (!candle || candle.high == null || candle.low == null || candle.openTime == null) continue;
    if (entryAt != null && candle.openTime < entryAt) continue;
    const adversePrice = direction === 'short' ? candle.high : candle.low;
    const favorablePrice = direction === 'short' ? candle.low : candle.high;
    const adverseCheck = classifyMrDynamicRiskStatus({ direction, currentPrice: adversePrice, primarySl, invalidation, primaryTp: null, maxChase: null });
    const favorableCheck = classifyMrDynamicRiskStatus({ direction, currentPrice: favorablePrice, primarySl: null, invalidation: null, primaryTp, maxChase: null });
    const adverseHit = adverseCheck.invalidationBreached || adverseCheck.slBreached;
    const favorableHit = favorableCheck.tpReached;
    if (adverseHit && favorableHit) return { status: 'unconfirmed_sequence', firstHitAt: candle.openTime };
    if (adverseHit) return { status: adverseCheck.invalidationBreached ? 'invalidation_breached' : 'sl_breached_needs_reassessment', firstHitAt: candle.openTime };
    if (favorableHit) return { status: 'tp_reached', firstHitAt: candle.openTime };
  }
  return { status: 'active', firstHitAt: null };
}
// Съчетава ЖИВИЯ статус (спрямо текущата цена) с пътя (спрямо целия изминат
// диапазон, вече РЕД-ов осъзнат - виж classifyMrPathStatus по-горе) - пътят
// е АВТОРИТЕТЕН щом нещо НЯКОГА е било докоснато (вкл. unconfirmed_sequence -
// самата неяснота също е "вече се случи", не бива да се подменя от текущата
// моментна снимка); само когато по пътя нищо не е докоснато ('active'),
// падаме на живия статус (active/max_chase_breached - виж
// calcMrRevaluationRiskReward по-горе защо max_chase_breached вече получава
// реални числа, не null).
function resolveMrRevaluationEffectiveStatus(liveStatus, pathStatus) {
  if (pathStatus !== 'active') return pathStatus;
  return liveStatus;
}

function classifyMrRevaluationVerdict(effectiveStatus, priceMovedSinceEntryPct, exp) {
  if (effectiveStatus == null) return null;
  // НЕПОТВЪРДЕНА ПОСЛЕДОВАТЕЛНОСТ (12.12.2026 follow-up) - TP и SL/
  // обезсилване докоснати в ЕДНА И СЪЩА 5-мин свещ (виж classifyMrPathStatus
  // по-горе) - честно "не знаем" вместо произволно отгатване на страна,
  // ПРЕДИ проверка на tp_reached/invalidated по-долу.
  if (effectiveStatus === 'unconfirmed_sequence') return 'unconfirmed_sequence';
  if (effectiveStatus === 'tp_reached') return 'strengthened';
  if (effectiveStatus === 'invalidation_breached' || effectiveStatus === 'sl_breached_needs_reassessment') return 'invalidated';
  // active ИЛИ max_chase_breached (позицията вече е отворена - MAX CHASE
  // важи само за НОВИ входове, не постфактум) - сравняваме спрямо
  // ОРИГИНАЛНИЯ риск разстояние (exp.riskPct, вече избран при ENTRY), а не
  // спрямо фиксиран % магически номер - различен за всеки символ по
  // конструкция (ATR-производна скала, не плосък праг).
  const sign = exp.direction === 'long' ? 1 : -1;
  const originalRiskPct = exp.riskPct;
  // "Недостатъчни данни" НИКОГА не твърди подобрение/влошаване (виж
  // establишения принцип "null никога не блокира/потвърждава" другаде в
  // тоя файл) - пада на 'valid' (неутрално), не на произволна страна.
  if (priceMovedSinceEntryPct == null || !(originalRiskPct > 0)) return 'valid';
  const moveFraction = (sign * priceMovedSinceEntryPct) / originalRiskPct;
  if (moveFraction >= MR_REVALUATION_MOVE_FRACTION_THRESHOLD) return 'strengthened';
  if (moveFraction <= -MR_REVALUATION_MOVE_FRACTION_THRESHOLD) return 'weakened';
  return 'valid';
}
// Четвърт от ОРИГИНАЛНИЯ SL риск разстояние, изминат В ПОЛЗА/СРЕЩУ посоката
// на входа - структурно производна скала (различна за всеки сигнал по
// неговия собствен риск), не фиксиран % еднакъв за всички монети.
const MR_REVALUATION_MOVE_FRACTION_THRESHOLD = 0.25;

function buildMrRevaluationRationale(effectiveStatus, verdict, pathOverrode) {
  if (effectiveStatus === 'unconfirmed_sequence') {
    return 'TP и SL/обезсилване са достигнати в рамките на ЕДНА И СЪЩА 5-минутна свещ - поредността не може да се определи еднозначно с наличните данни. Маркирано като непотвърдена последователност, за да не изкривява историческата статистика.';
  }
  if (effectiveStatus === 'tp_reached') {
    return pathOverrode
      ? 'Целта (TP) е достигната ПЪРВА (преди евентуален по-късен SL/обезсилване по пътя) - сигналът остава успешен, независимо от последващо движение на цената.'
      : 'Целта (TP) е достигната или надвишена.';
  }
  if (effectiveStatus === 'invalidation_breached') {
    return pathOverrode
      ? 'Цената е достигнала/преминала нивото на обезсилване МЕЖДУВРЕМЕННО (между ENTRY и преоценката) - обезсилването остава в сила, независимо от последващо връщане на цената.'
      : 'Цената е достигнала/преминала нивото на структурно обезсилване на тезата.';
  }
  if (effectiveStatus === 'sl_breached_needs_reassessment') {
    return pathOverrode
      ? 'Цената е достигнала/преминала оригиналния SL МЕЖДУВРЕМЕННО - позицията изисква преоценка, независимо от последващо връщане.'
      : 'Цената е достигнала/преминала оригиналния SL - позицията изисква преоценка.';
  }
  // ВАЖНО (12.12.2026 follow-up) - тук говорим ИЗКЛЮЧИТЕЛНО за механичната
  // промяна в оставащия риск/потенциал спрямо ФИКСИРАНИТЕ SL/TP нива,
  // предизвикана от движение на цената - НЕ за преоценка на самата
  // аналитична теза (виж thesisCheck/buildMrSqueezeRiskRationale в
  // maybeRunMrRevaluation по-долу - отделно, независимо поле точно затова).
  if (verdict === 'strengthened') return 'Цената се е придвижила в полза на позицията спрямо входа - оставащият риск/потенциал (R:R) се подобрява. Това НЕ е самостоятелна преоценка на силата на тезата - виж отделния ред за нея.';
  if (verdict === 'weakened') return 'Цената се е придвижила срещу позицията спрямо входа - оставащият риск/потенциал (R:R) се влошава. Това НЕ е самостоятелна преоценка на силата на тезата - виж отделния ред за нея.';
  return 'Цената е в рамките на нормалните граници спрямо входа - без съществена промяна в оставащия риск/потенциал.';
}

function buildMrRevaluationRecord({ effectiveStatus, currentPrice, priceMovedSinceEntryPct, riskReward, originalNetRiskRewardRatio, mfePct, maePct, pathOverrode, verdict, thesisCheck, now, trigger }) {
  return {
    at: now, trigger, verdict, status: effectiveStatus,
    currentPrice, priceMovedSinceEntryPct,
    remainingRiskPct: riskReward ? riskReward.riskPct : null,
    remainingRewardPct: riskReward ? riskReward.rewardPct : null,
    netRiskRewardRatio: riskReward ? riskReward.netRiskRewardRatio : null,
    originalNetRiskRewardRatio,
    mfePct: mfePct ?? null, maePct: maePct ?? null, pathOverrode: !!pathOverrode,
    // thesisCheck (12.12.2026 follow-up, т.1 - "актуална сила на
    // аналитичната теза" ОТДЕЛНО от самото ценово движение) - fresh re-run
    // на classifyMrSqueezeRisk (точка 6, вече shipнат механизъм) с ЖИВИ
    // funding/OI/momentum/liq gravity данни от текущия тик, НЕ с ENTRY-time
    // замръзналите стойности - виж maybeRunMrRevaluation по-долу.
    thesisCheck: thesisCheck ? { direction: thesisCheck.direction, verdict: thesisCheck.verdict, score: thesisCheck.score, signals: thesisCheck.signals } : null,
    rationale: buildMrRevaluationRationale(effectiveStatus, verdict, pathOverrode),
  };
}

function mrRevaluationKey(id) { return `mrrevaluation:${id}`; }
async function loadMrRevaluation(env, id) {
  if (!env.ALERT_STATE) return { id, revaluations: [] };
  const raw = await env.ALERT_STATE.get(mrRevaluationKey(id));
  return raw ? JSON.parse(raw) : { id, revaluations: [] };
}
async function saveMrRevaluation(env, id, state) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(mrRevaluationKey(id), JSON.stringify(state));
}

// ПРЕИМЕНУВАНИ (12.12.2026 follow-up, т.1 - "благоприятното движение на
// цената не означава автоматично засилване на СИГНАЛА") - старите етикети
// ("СИГНАЛЪТ СЕ ЗАСИЛВА/ОТСЛАБВА") внушаваха преценка за самата теза, докато
// verdict тук е ЧИСТО механична последица от движение на цената спрямо
// фиксирани SL/TP нива - преименувано, за да не се бърка с thesisCheck
// (отделното, действително re-оценяващо тезата поле - виж по-долу).
const MR_REVALUATION_VERDICT_LABEL = {
  strengthened: '📈 ЦЕНАТА В ПОЛЗА - ПОДОБРЕН ОСТАВАЩ R:R',
  valid: '✅ БЕЗ СЪЩЕСТВЕНА ПРОМЯНА В ОСТАВАЩИЯ R:R',
  weakened: '📉 ЦЕНАТА СРЕЩУ - НАМАЛЕН ОСТАВАЩ R:R',
  invalidated: '❌ СИГНАЛЪТ Е ОБЕЗСИЛЕН',
  unconfirmed_sequence: '⚠️ НЕПОТВЪРДЕНА ПОСЛЕДОВАТЕЛНОСТ (TP/SL в една свещ)',
};
function buildMrRevaluationMessage({ symbol, direction, mode, record }) {
  const dirLabel = direction === 'long' ? 'LONG' : 'SHORT';
  const triggerLabel = record.trigger === 'early_resolution' ? '(установено преди 4ч/2ч срока)' : '(планова преоценка на валидността)';
  const lines = [
    `🔄 ПРЕОЦЕНКА НА MR СИГНАЛ ${triggerLabel}`,
    `${symbol} ${dirLabel} (${mode === 'mean_reversion' ? 'mean reversion' : 'trend continuation'})`,
    MR_REVALUATION_VERDICT_LABEL[record.verdict] || record.verdict,
    `Текуща цена: $${formatPrice(record.currentPrice)}`,
    record.priceMovedSinceEntryPct != null ? `Движение от ENTRY: ${record.priceMovedSinceEntryPct >= 0 ? '+' : ''}${record.priceMovedSinceEntryPct.toFixed(2)}%` : null,
    record.remainingRiskPct != null ? `Оставащ риск до SL: ${record.remainingRiskPct.toFixed(2)}%` : '⚠️ Риск: виж статус (ниво вече достигнато/преминато)',
    record.remainingRewardPct != null ? `Оставащ потенциал до TP: ${record.remainingRewardPct.toFixed(2)}%` : '⚠️ Потенциал: виж статус',
    record.netRiskRewardRatio != null
      ? `Текущо нето R:R: ${record.netRiskRewardRatio.toFixed(2)} (при вход: ${record.originalNetRiskRewardRatio != null ? record.originalNetRiskRewardRatio.toFixed(2) : '—'})`
      : null,
    (record.mfePct != null || record.maePct != null)
      ? `Междинно развитие (от ENTRY до сега): max благоприятно ${record.mfePct != null ? (record.mfePct >= 0 ? '+' : '') + record.mfePct.toFixed(2) + '%' : '—'} · max неблагоприятно ${record.maePct != null ? (record.maePct >= 0 ? '+' : '') + record.maePct.toFixed(2) + '%' : '—'} (до ~16.7ч назад)`
      : null,
    // АКТУАЛНА СИЛА НА ТЕЗАТА (12.12.2026 follow-up, т.1) - ОТДЕЛЕН ред от
    // горното "движение на цената" - re-run на СЪЩАТА squeeze-verdict
    // функция (точка 6) с ЖИВИ данни, виж thesisCheck в buildMrRevaluationRecord.
    record.thesisCheck ? `🧭 Актуална сила на тезата: ${buildMrSqueezeRiskRationale(record.thesisCheck)}` : null,
    `ℹ️ ${record.rationale}`,
    'Първоначалният ENTRY не се променя - това е допълнителна преоценка, не нов сигнал.',
  ].filter(Boolean);
  return lines.join('\n');
}

// Орестратор - извиква се от processMrPoolMember, ВЪТРЕ в СЪЩИЯ guard и със
// СЪЩИЯ вече изтеглен `result` като maybeResolveMrOutcome (виж по-долу) -
// нулев нов мрежов разход (вкл. result.c5Closed за path анализа по-горе).
// Defensive try/catch - грешка тук никога не бива да пречи на останалата
// ENTRY/OUTCOME логика.
async function maybeRunMrRevaluation(env, episode, result, now) {
  if (!episode || !episode.ss?.entry || !episode.experimental || episode.ss.signal_sent == null) return;
  try {
    const dynamicRR = calcDynamicMrRiskReward(episode, result);
    if (!dynamicRR) return;
    const exp = episode.experimental;
    const entry = episode.ss.entry;

    // ЦЕЛИЯТ ПЪТ ОТ ENTRY ДОСЕГА (виж classifyMrPathStatus по-горе) - прясно
    // пресметнат всеки път от c5Closed (НЕ персистиран между тикове - 200
    // свещи далеко надхвърлят 4ч/2ч валидността, виж discussion-а за
    // честното ограничение извън тоя хоризонт). MFE/MAE (display само) си
    // остава extremum-базирано (updateExcursion) - РЕДЪТ на TP/SL достигане
    // (classifyMrPathStatus) е ОТДЕЛЕН, последователен обход на СЪЩИТЕ свещи.
    const pathPending = { direction: exp.direction, entryPrice: entry.price, entryAt: entry.at, mfePct: 0, maePct: 0 };
    updateExcursion(pathPending, result.c5Closed, now);
    const pathResult = classifyMrPathStatus({
      direction: exp.direction, candles: result.c5Closed, entryAt: entry.at,
      primarySl: exp.primarySl, invalidation: exp.invalidation, primaryTp: exp.primaryTp,
    });
    const effectiveStatus = resolveMrRevaluationEffectiveStatus(dynamicRR.status, pathResult.status);
    const pathOverrode = effectiveStatus !== dynamicRR.status && pathResult.status !== 'active';

    const state = await loadMrRevaluation(env, episode.id);
    const revaluations = state.revaluations || [];
    const hasEarlyResolution = revaluations.some(r => r.trigger === 'early_resolution');
    const hasDeadline = revaluations.some(r => r.trigger === 'deadline');
    const isResolvedStatus = effectiveStatus === 'tp_reached' || effectiveStatus === 'invalidation_breached'
      || effectiveStatus === 'sl_breached_needs_reassessment' || effectiveStatus === 'unconfirmed_sequence';
    let trigger = null;
    if (isResolvedStatus && !hasEarlyResolution) trigger = 'early_resolution';
    else if (!isResolvedStatus && !hasDeadline && !hasEarlyResolution && exp.validUntil != null && now >= exp.validUntil) trigger = 'deadline';
    if (!trigger) return;

    // riskReward - реални числа за active/max_chase_breached (виж
    // calcMrRevaluationRiskReward по-горе за коя поправка е), null за
    // резолвирани състояния (tp/invalidation/sl/unconfirmed_sequence - вече
    // няма "оставащ" потенциал/риск да се показва).
    const riskReward = (effectiveStatus === 'active' || effectiveStatus === 'max_chase_breached')
      ? calcMrRevaluationRiskReward({ direction: exp.direction, currentPrice: dynamicRR.currentPrice, primarySl: exp.primarySl, primaryTp: exp.primaryTp, totalCostPct: exp.costs?.totalCostPct ?? null })
      : null;
    const verdict = classifyMrRevaluationVerdict(effectiveStatus, dynamicRR.priceMovedSinceEntryPct, exp);
    // АКТУАЛНА СИЛА НА ТЕЗАТА (12.12.2026 follow-up, т.1) - ОТДЕЛНО от
    // verdict-а по-горе (който е ЧИСТО движение на цената спрямо
    // фиксираните SL/TP). Re-run на СЪЩАТА classifyMrSqueezeRisk (точка 6),
    // но с ЖИВИ данни от текущия тик (result.cycleLongScore/cycleShortScore/
    // oiDeltaPct/liqGravity*, result.fundingPct - виж новото поле по-горе),
    // НЕ ENTRY-time замръзналите exp.reversalRisk/mexc стойности - "силата
    // на тезата" трябва да е преценена СЕГА, не само "как се е движила цената".
    const fundingAgainstPositionNow = result.fundingPct != null
      ? (exp.direction === 'short' ? result.fundingPct < 0 : result.fundingPct > 0)
      : null;
    const thesisCheck = classifyMrSqueezeRisk({
      direction: exp.direction, fundingAgainstPosition: fundingAgainstPositionNow,
      oiDeltaPct: result.oiDeltaPct, longScore: result.cycleLongScore, shortScore: result.cycleShortScore,
      liqGravityDirection: result.liqGravityDirection, liqGravityTier: result.liqGravityTier,
    });
    const record = buildMrRevaluationRecord({
      effectiveStatus, currentPrice: dynamicRR.currentPrice, priceMovedSinceEntryPct: dynamicRR.priceMovedSinceEntryPct,
      riskReward, originalNetRiskRewardRatio: dynamicRR.originalNetRiskRewardRatio,
      mfePct: pathPending.mfePct, maePct: pathPending.maePct, pathOverrode, verdict, thesisCheck, now, trigger,
    });
    const next = {
      id: episode.id, symbol: episode.symbol, direction: exp.direction, mode: exp.mode,
      startedAt: state.startedAt ?? entry.at, revaluations: [...revaluations, record],
    };
    await saveMrRevaluation(env, episode.id, next);
    await sendTelegram(env, buildMrRevaluationMessage({ symbol: episode.symbol, direction: exp.direction, mode: exp.mode, record }));
  } catch (e) { console.error(`MR REVALUATION error: ${e.message}`); }
}

// Обобщение по ПОСЛЕДНИЯ верждикт за всеки епизод (не по брой записи - един
// епизод може да има и 'deadline', и по-късно 'early_resolution') - за
// /mr-revaluation-diagnostics по-долу.
function buildMrRevaluationSummary(records) {
  const byVerdict = {};
  for (const r of records) {
    const revals = r.revaluations || [];
    if (!revals.length) continue;
    const latest = revals[revals.length - 1];
    byVerdict[latest.verdict] = (byVerdict[latest.verdict] || 0) + 1;
  }
  return { total: records.length, byVerdict };
}

// PRICE SCALE NORMALIZATION (2026-12-05, т.5 от собственика - "1000LUNC/
// 1000CHEEMS" казус) - откри се в реални /mr-episodes данни: pctMoveWhileQueued
// показваше ~99900%/~98600% за тия два символа. Причина - Binance търгува
// "1000X"/"1MX" контракти за монети с твърде ниска цена (1000SATS/1000BONK/
// 1000PEPE/1000LUNC/1000CHEEMS/1MBABYDOGE и др., виж коментара при WATCHLIST
// '1000PEPEUSDT' - "борсата търгува контракт за 1000 token-а наведнъж"),
// чиято котирана цена е цената на 1000 (или 1 000 000) токена, не на 1.
// episode.mr.price (от Migration Radar) и result.price (нашия собствен fetch,
// виж по-долу) понякога идват в РАЗЛИЧЕН мащаб за същия символ - но НЕ винаги:
// 1MBABYDOGEUSDT в реалните данни няма тоя проблем (MR вече е в същия мащаб
// като нашия fetch там). Затова корекцията е DATA-DRIVEN (кой множител от
// познатите Binance конвенции приближава съотношението result/mrPrice до 1),
// НЕ твърдо приписана по име на символа - статичен "1000-префикс -> ÷1000"
// би развалил коректни случаи като 1MBABYDOGEUSDT. Засяга САМО диагностичната
// pctMoveWhileQueued метрика (единственото място, където mr.price и
// result.price се сравняват директно - виж грепа по workerSrc) - НИКАКВА
// ENTRY/SL/TP/ранг логика не ползва mr.price, затова няма риск за реалните
// решения, само за статистиката/отчетността.
const MR_PRICE_SCALE_CANDIDATES = [1000, 1000000];
const MR_PRICE_SCALE_SANE_PCT_BOUND = 300; // над това дори корегирано движение не е "просто мащаб" - приемаме го за истинско (екстремно) движение
function resolveMrPriceScale(mrPrice, resultPrice) {
  if (mrPrice == null || mrPrice <= 0 || resultPrice == null || resultPrice <= 0) return 1;
  const ratio = resultPrice / mrPrice;
  let best = { mult: 1, logDiff: Math.abs(Math.log(ratio)) };
  for (const mult of MR_PRICE_SCALE_CANDIDATES) {
    const logDiff = Math.abs(Math.log(ratio / mult));
    if (logDiff < best.logDiff) best = { mult, logDiff };
  }
  if (best.mult === 1) return 1;
  const correctedPct = Math.abs((ratio / best.mult - 1) * 100);
  return correctedPct <= MR_PRICE_SCALE_SANE_PCT_BOUND ? best.mult : 1;
}

// ---- MR INTEGRATION - анализ на ЕДИН pool член (ENTRY ENGINE, mrsigstate) --
// Вика scanSymbolSignals ДИРЕКТНО (НЕ processWatchlistSymbol) - MR кандидатите
// НЕ минават през обичайния CORE WhatsApp batch/известия (виж спецификацията
// т.2.8 "отделно от обичайните известия на SS") - собствено известие по-долу,
// само при зрял сигнал (entryResult/trendEntryResult.status === 'entry',
// точно каквото ENTRY ENGINE нарича "CONFIRMED" другаде във файла - виж
// decision = entryResult.status === 'entry' ? 'confirmed' : ... по-горе).
// Посоката идва САМО от entryResult/trendEntryResult (Entry Engine) - НИКОГА
// от MR (виж спецификацията т.3 "посока от Entry Engine, никога от MR").
async function processMrPoolMember(env, member, now) {
  const episode = await loadMrEpisode(env, member.id);
  const result = await scanSymbolSignals(env, member.symbol, 'mrsigstate');
  // MR OUTCOME TRACKER (виж коментара над maybeResolveMrOutcome по-горе) - на
  // ВСЕКИ тик за episode с вече записан ENTRY (вкл. много тикове след самия
  // ENTRY, докато MATURE RUNNER SHADOW продължава да следи), резолвира due
  // хоризонтите срещу ТОЧНО тая вече изтеглена result.price - нулев нов fetch.
  if (episode && episode.ss && episode.ss.entry) {
    await maybeResolveMrOutcome(env, member.id, result.price, now);
    // MR СИГНАЛНА ПРЕОЦЕНКА (т.9, виж коментара над maybeRunMrRevaluation
    // по-горе) - СЪЩИЯТ guard, СЪЩИЯТ вече изтеглен `result` - нулев нов fetch.
    await maybeRunMrRevaluation(env, episode, result, now);
  }
  const updated = { ...member, lastPrice: result.price, lastCheckedAt: now };
  updated.lastScore = Math.max(result.longScore || 0, result.shortScore || 0);
  updated.weakStreak = updated.lastScore < MR_WEAK_SCORE_THRESHOLD ? (member.weakStreak || 0) + 1 : 0;
  if (updated.firstAnalysisPrice == null) {
    updated.firstAnalysisPrice = result.price;
    updated.firstAnalysisAtr1h = result.atr1h;
    if (episode) {
      episode.ss.first_analysis = now;
      // МЕТРИКИ по директивата на собственика (29.11) - "измерваме реалното
      // време в опашката, времето до първия анализ и пропуснатите/закъснелите
      // възможности". queueWaitMs - колко е чакал за активен слот (0, ако е
      // получил слот веднага); analysisLagMs - между активирането и реалния
      // анализ (очаквано ~0, виж admitMrCandidatesAndAnalyze/runMrPoolAnalysis
      // - анализът тръгва СЪЩИЯ тик, в който членът стане active); pctMoveWhile
      // Queued - движение на цената от MR засичането до първия ни поглед -
      // количествена "цена на чакането" (положително/отрицателно спрямо
      // блокираната от MR посока не е известно тук - просто % промяна).
      const firstActiveAt = member.firstActiveAt ?? now;
      const mrPrice = episode.mr.price;
      // МАЩАБНА НОРМАЛИЗАЦИЯ (виж resolveMrPriceScale/коментара по-горе) -
      // mrPriceScaled е mrPrice, коригирана да е в СЪЩИЯ мащаб като result.price,
      // само ако данните действително го изискват (DATA-DRIVEN, не по име).
      const mrPriceScale = resolveMrPriceScale(mrPrice, result.price);
      const mrPriceScaled = mrPrice != null ? mrPrice * mrPriceScale : null;
      episode.metrics = {
        queueWaitMs: firstActiveAt - member.enteredAt,
        analysisLagMs: now - firstActiveAt,
        pctMoveWhileQueued: (mrPriceScaled != null && mrPriceScaled > 0 && result.price != null)
          ? ((result.price - mrPriceScaled) / mrPriceScaled) * 100 : null,
      };
    }
  }

  // sigstate (mrsigstate: namespace) - четем СЛЕД scanSymbolSignals по-горе,
  // за да видим ТОЧНО състоянието, което тоя тик произведе (setup/armed/null).
  const sigstate = await loadSymbolState(env, member.symbol, 'mrsigstate');
  const hasSetupOrArmed = !!(sigstate.setup || sigstate.armed || sigstate.trendSetup || sigstate.trendArmed);
  // INTERVAL SHADOW B (виж коментара над computeMrShadowCheckIntervalB по-горе)
  // - ПЪРВОТО реално хващане (member.everHadSetup е ОЩЕ false ТУК, преди реда
  // отдолу го сложи true) - честит момент да бележим закъснението спрямо
  // firstActiveAt, преди да изгубим тая разлика.
  if (hasSetupOrArmed && !member.everHadSetup) {
    await maybeRecordMrIntervalShadowCatch(env, member, now);
  }
  if (hasSetupOrArmed) updated.everHadSetup = true;
  // invalidation detection - SETUP/ARMED е имало предишен тик (everHadSetup),
  // но сега пак е null, БЕЗ entry да се е случил между двете - Entry Engine
  // state machine-ът сам е invalidate-нал/нулирал SETUP/ARMED (виж
  // discussion-а "структурна невалидация" другаде във файла).
  if (member.everHadSetup && !hasSetupOrArmed && !member.everHadEntry) {
    updated.setupInvalidatedCount = (member.setupInvalidatedCount || 0) + 1;
  }

  if (episode) {
    // OI/PRICE CROSS SHADOW (2026-12-04, т.2 от директивата - "допълнителен
    // аналитичен контекст, симетрично за LONG/SHORT") - result.oiCross (виж
    // interpretOiPriceCross/export-а по-горе) вече се смята всеки тик, нулев
    // нов мрежов разход. Пресмята се ПРИ ВСЕКИ тик (не само при ENTRY) - за
    // разлика от experimental (еднократен snapshot), това е ЖИВ контекст,
    // видим дори докато кандидатът е още queued/setup/armed - точно къде е
    // полезен за EVAA/BULLA-стил случаи (капацитетно блокирани, никога
    // стигнали до ENTRY). Чисто observability - НЕ пипа weakStreak/exit/
    // ранкинг логиката.
    if (result.oiCross != null) {
      episode.oiPriceCrossShadow = { value: result.oiCross, at: now };
    }
    const { mode: ssMode, setup: ssSetup, armed: ssArmed } = extractMrSetupArmed(sigstate);
    // МОНОТОННОСТ НА СТАТУСА (поправка 29.11, открита при GRVT - "проследяваме
    // цялото му развитие" по директива на собственика) - episode.status НЕ
    // бива да се връща назад от 'mature'. GRVT вече имаше entry ОТПРЕДИ тоя
    // fix (sigstate.setup/armed бяха null поради trend_continuation бъга),
    // затова първият тик СЛЕД деплоя на extractMrSetupArmed хвана "нов"
    // setup/armed и презаписа status обратно на 'armed' - чисто регресия на
    // показания статус, entry/experimental данните си стояха непипнати.
    // ARMED/SETUP СЛЕД ENTRY (2026-12-04, собственикът донесе BILL SHORT
    // случая - ss.armed.at бе ЗАПИСАН СЛЕД ss.entry.at) - горният коментар
    // ("МОНОТОННОСТ НА СТАТУСА") пази само episode.status от връщане назад,
    // НЕ самите ss.setup/ss.armed ПОЛЕТА - ако истинският armed момент не е
    // бил хванат ПРЕДИ entry (entry engine-ът може да изчисти sigstate.armed
    // в същия цикъл, в който влиза), а СПОДЕЛЕНИЯТ mrsigstate по-късно пак
    // покаже setup/armed (ново, НЕСВЪРЗАНО обстоятелство на същия символ),
    // guard-ът "!episode.ss.setup"/"!episode.ss.armed" е все още истина и
    // кодът пише ЧУЖД, по-късен timestamp в СТАРИЯ, вече узрял епизод.
    // Добавено "&& episode.status !== 'mature'" - същия принцип като статуса
    // по-горе, приложен и върху самите данни, не само показания статус.
    if (!episode.ss.setup && ssSetup && episode.status !== 'mature') {
      episode.ss.setup = { ...ssSetup, mode: ssMode };
      episode.status = 'setup';
    }
    if (!episode.ss.armed && ssArmed && episode.status !== 'mature') {
      episode.ss.armed = { ...ssArmed, mode: ssMode };
      episode.status = 'armed';
    }
    // VETO (Ф4 нужда - собственикът изрично поиска "SETUP, ARMED, ENTRY, VETO
    // и приключени епизоди" видими в новия MR таб) - entryResult/trendEntryResult
    // status==='veto' е ВРЕМЕНЕН блок на trigger-а (flow/liq veto), НЕ финално
    // изваждане от пула - episode.status умишлено НЕ се презаписва (setup/armed
    // state machine-ът продължава да живее, следващ тик пак може да confirm-не),
    // само брояч+последен детайл за observability.
    const vetoResult = (result.entryResult && result.entryResult.status === 'veto') ? { mode: 'mean_reversion', ...result.entryResult }
      : (result.trendEntryResult && result.trendEntryResult.status === 'veto') ? { mode: 'trend_continuation', ...result.trendEntryResult }
      : null;
    if (vetoResult) {
      episode.ss.vetoCount = (episode.ss.vetoCount || 0) + 1;
      episode.ss.lastVeto = { at: now, direction: vetoResult.direction ?? null, mode: vetoResult.mode, vetoSource: vetoResult.vetoSource ?? null };
    }
  }

  // ЗРЯЛ СИГНАЛ - entryResult (mean_reversion) или trendEntryResult (trend
  // continuation), status==='entry' - виж коментара над функцията. mrTelemetry
  // записите (telemetry:{symbol}:...) вече са написани от scanSymbolSignals
  // по-горе (споделена телеметрия, виж discussion-а "независимост само за
  // sigstate") - тук само детектираме момента за собственото WhatsApp известие.
  const matureEntry = (result.entryResult && result.entryResult.status === 'entry') ? { mode: 'mean_reversion', ...result.entryResult }
    : (result.trendEntryResult && result.trendEntryResult.status === 'entry') ? { mode: 'trend_continuation', ...result.trendEntryResult }
    : null;
  if (matureEntry && episode && !episode.ss.entry) {
    updated.everHadEntry = true;
    // ANALYTICAL RUNNER SHADOW (2026-12-04, т.3-5) - виж buildMatureRunnerShadowSummary по-горе. Чисто observability.
    updated.matureRunnerShadow = { wouldHaveReleasedAt: now };
    // AKE находка (30.11) - entry.price = същата цена като experimental.entryPriceBinance (triggerClose), не отделен result.price snapshot.
    episode.ss.entry = { at: now, price: matureEntry.triggerClose ?? result.price, direction: matureEntry.direction ?? null, mode: matureEntry.mode };
    episode.status = 'mature';
    const symbolNoUsdt = member.symbol.replace('USDT', '');
    const dirIcon = matureEntry.direction === 'long' ? '🟢 LONG' : '🔴 SHORT';
    // Ф3 - ЕКСПЕРИМЕНТАЛЕН МОДУЛ ЗА ЗРЯЛ СИГНАЛ (виж buildMrExperimentalSignal
    // по-горе) - mrevent е нужен САМО тук (venues.mexc за Binance-vs-MEXC
    // ценовото разграничение), 1 допълнителен KV read, само при зрял сигнал.
    let mrEvent = null;
    if (env.ALERT_STATE) {
      const rawEvent = await env.ALERT_STATE.get(`mrevent:${member.id}`);
      if (rawEvent) { try { mrEvent = JSON.parse(rawEvent); } catch (e) { mrEvent = null; } }
    }
    const liqRelayLiveState = await loadLiqRelayLiveState(env);
    // MEXC LIVE PRICE (2026-12-04, т.4 от директивата) - виж fetchMexcLivePrice
    // по-горе - еднократен опит ПРИ самия ENTRY, никога не хвърля (null при
    // провал -> buildMrExperimentalSignal пада обратно към стария mrEvent
    // snapshot, напълно непроменено поведение).
    const mexcLivePrice = await fetchMexcLivePrice(member.symbol);
    const experimental = buildMrExperimentalSignal({ matureEntry, result, mrEvent, now, liqRelayLiveState, mexcLivePrice });
    // НЕ-ИЗПОЛЗВАЕМ ВХОД (06.12, реални COMP/ESPORTS казуси) - вече изцяло
    // изчислено в buildMrExperimentalSignal (notificationSuppressed/Reason,
    // виж коментара там) - тук само четем, за да решим известие срещу REWATCH.
    const notificationSuppressed = !!(experimental && experimental.notificationSuppressed);
    episode.experimental = experimental;
    // ENTRY SNAPSHOT (виж buildMrEntrySnapshot по-горе) - пише се ЕДНОКРАТНО
    // тук, в СЪЩИЯ момент като experimental (първия и единствен реален
    // ENTRY за тоя episode - целия блок е зад "!episode.ss.entry" guard-а
    // по-горе) - defensive "!episode.entrySnapshot" пази от презаписване
    // дори при бъдещо пренареждане на кода.
    if (!episode.entrySnapshot) {
      episode.entrySnapshot = buildMrEntrySnapshot({ result, mrEvent, mexcLivePrice, now });
    }
    // MR SQUEEZE СРЕЩУ ENTRY (точка 6, виж коментара над classifyMrSqueezeRisk
    // по-горе) - ЧИСТО SHADOW verdict, нулев нов fetch (reuse на result/
    // experimental, вече смятани тоя тик) - записва се в MR Outcome Tracker-а
    // по-долу за бъдещо сравнение, НЕ гейтва notificationSuppressed/VETO.
    // КОРЕКЦИЯ (12.12.2026) - result.longScore/result.shortScore никога не са
    // съществували на result (виж scanSymbolSignals return-а - реалните
    // полета са cycleLongScore/cycleShortScore) - undefined падаше тихо на
    // 0 вътре в classifyMrSqueezeRisk (?? 0), затова momentumAgainst НИКОГА
    // не се е задействал от shipване-то на тая функция (v351) насам -
    // squeezeVerdict-ът реално е работил само с 3 от 4 сигнала досега.
    const squeezeRisk = experimental ? classifyMrSqueezeRisk({
      direction: experimental.direction, fundingAgainstPosition: experimental.reversalRisk.fundingAgainstPosition,
      oiDeltaPct: result.oiDeltaPct, longScore: result.cycleLongScore, shortScore: result.cycleShortScore,
      liqGravityDirection: result.liqGravityDirection, liqGravityTier: result.liqGravityTier,
    }) : null;
    // MR OUTCOME TRACKER - записва ЕДНОКРАТНО (виж maybeRecordMrOutcomePending
    // по-горе) в СЪЩИЯ момент като entrySnapshot - собствен, изолиран
    // mroutcome:{id} запис, нулев нов fetch (reuse на вече смятания result/
    // notificationSuppressed по-долу).
    await maybeRecordMrOutcomePending(env, {
      id: episode.id, symbol: member.symbol, direction: episode.ss.entry.direction, mode: episode.ss.entry.mode,
      entryAt: episode.ss.entry.at, entryPrice: episode.ss.entry.price,
      notificationSuppressed, notificationSuppressedReason: experimental ? experimental.notificationSuppressedReason : null,
      squeezeVerdict: squeezeRisk ? squeezeRisk.verdict : null,
    });
    const text = [
      '🧪 MR → SS ЕКСПЕРИМЕНТАЛЕН',
      `${symbolNoUsdt} - ${dirIcon}`,
      `Цена (Binance): $${formatPrice(result.price)}`,
      `Режим: ${matureEntry.mode === 'trend_continuation' ? 'TREND CONTINUATION' : 'MEAN REVERSION'}`,
      `MR приоритет: ${member.priority} · kind: ${member.kind ?? '?'}`,
      ...(experimental ? [
        '',
        `Входна зона: ${formatPrice(experimental.entryZone.low)} - ${formatPrice(experimental.entryZone.high)}`,
        // ПРАКТИЧЕСКА ВХОДНА ЗОНА (2026-12-04, т.3 от директивата - STRK/
        // 1000BONK казус, "как вече изградената practicalEntryZone може да
        // предотврати представянето на противоречиви входни диапазони?") -
        // calcPracticalEntryZone (виж по-горе) вече смяташе пресечната точка
        // между ATR входната зона и TP/обезсилването при КАЖДО узряло
        // съобщение - само никога не беше показана. Входната зона по-горе е
        // ЧИСТО ATR band, без връзка с TP/обезсилването - затова можеше да
        // съдържа цени, вече отвъд структурното обезсилване за посоката
        // (точно STRK/1000BONK). Показваме я явно, вкл. явно предупреждение
        // при admissible:false - НЕ пресмятаме нищо ново, само излагаме.
        // (2026-12-06, WLFI LONG казус) - зоната вече включва SL в
        // пресечната точка (виж calcPracticalEntryZone), не само TP/
        // обезсилване - текстът на съобщението отразява и трите, вкл.
        // exclusive словото ("над"/"под") виж formatPracticalZoneText.
        formatPracticalZoneText(experimental.practicalEntryZone),
        experimental.maxChase != null ? `⚠️ MAX CHASE: ${formatPrice(experimental.maxChase)}` : null,
        experimental.primarySl != null ? `🛑 SL: ${formatPrice(experimental.primarySl)} (${experimental.primarySlSource})` : null,
        experimental.primaryTp != null ? `🎯 TP: ${formatPrice(experimental.primaryTp)} (${experimental.primaryTpSource})` : null,
        // (2026-12-06, WLFI LONG казус - "показваме периода, от който е
        // изчислен историческият POC") - само статичния прозорец (винаги
        // 30 дни, вече известно), НЕ възрастта на конкретния POC bucket
        // (виж коментара при MR_VOLUME_PROFILE_LOOKBACK_DAYS - отделна бъдеща стъпка).
        (experimental.primaryTpSource === 'vp_poc_target' || experimental.primaryTpSource === 'hvn_magnet')
          ? `ℹ️ TP база: исторически обемен профил (последните ${MR_VOLUME_PROFILE_LOOKBACK_DAYS} дни) - далечна цел, не автоматично невалидна, но не потвърдена спрямо валидността на сигнала`
          : null,
        // ИЗРИЧЕН ИЗТОЧНИК (2026-12-06) - "fallback към primarySl, но с ясно
        // обозначаване на източника" - extreme_ref (нормален случай) срещу
        // primary_sl_fallback (extremeRef липсва/грешна страна - виж
        // extremeRefValidSide по-горе), за да не изглежда идентично с SL-а
        // без обяснение защо.
        experimental.invalidation != null
          ? `❌ Обезсилване: ${formatPrice(experimental.invalidation)}${experimental.invalidationSource === 'primary_sl_fallback' ? ' (fallback към SL - структурно ниво липсва/грешна страна)' : ''}`
          : null,
        experimental.riskRewardRatio != null ? `R:R: ${experimental.riskRewardRatio.toFixed(2)} (нето след такси: ${experimental.costs.netRiskRewardRatio != null ? experimental.costs.netRiskRewardRatio.toFixed(2) : '—'}; спрямо Binance аналитична цена $${formatPrice(experimental.entryPriceBinance)}, не MEXC/действителен fill)` : null,
        `Валидност: ${experimental.validityHours}ч`,
        experimental.extension.tier ? `Разширение: ${experimental.extension.tier === 'extended' ? '⚠️ ВЕЧЕ ИЗТЕГЛЕН (' + experimental.extension.alreadyMovedAtr.toFixed(1) + 'x ATR)' : 'свеж (' + experimental.extension.alreadyMovedAtr.toFixed(1) + 'x ATR)'}` : null,
        // ПОСОКА НА SQUEEZE РИСКА (2026-12-05, EIGEN SHORT казус - собственикът
        // поиска изрично обозначаване) - fundingAgainstPosition (виж
        // изчислението по-горе) по конструкция винаги значи "риск СРЕЩУ
        // текущата посока на входа" - за SHORT това е ЕДИНСТВЕНО нагоре
        // (SHORT SQUEEZE), за LONG ЕДИНСТВЕНО надолу (LONG SQUEEZE). Явно
        // отбелязваме, че оценката е от funding в MR snapshot-а (виж
        // mexcSpreadFundingSource по-горе - НИКОГА от жив фийд), НЕ от
        // потвърдено ценово движение - чиста формулировка, нулева промяна в
        // данните/логиката зад fundingAgainstPosition.
        experimental.reversalRisk.fundingAgainstPosition
          ? (experimental.direction === 'short'
              ? '⚠️ Потенциален SHORT SQUEEZE ↑ · риск срещу SHORT ENTRY (по финансиране от MR snapshot, не потвърдено движение)'
              : '⚠️ Потенциален LONG SQUEEZE ↓ · риск срещу LONG ENTRY (по финансиране от MR snapshot, не потвърдено движение)')
          : null,
        // SQUEEZE VERDICT (точка 6, 11.12 - виж коментара над
        // classifyMrSqueezeRisk по-горе) - обоснован, многофакторен verdict
        // (funding+OI+liq gravity+momentum), ВСЕ ОЩЕ SHADOW - не блокира
        // известието, явно отбелязано като такова, докато не се натрупа
        // достатъчна реална сравнителна извадка в /mr-outcome-diagnostics.
        (squeezeRisk && squeezeRisk.verdict !== squeezeRisk.direction)
          ? `🧭 SQUEEZE VERDICT (SHADOW, все още не блокира): ${squeezeRisk.verdict.toUpperCase()} (${squeezeRisk.score}/4) - ${buildMrSqueezeRiskRationale(squeezeRisk)}`
          : null,
        // MEXC ФОРМУЛИРОВКА (2026-12-04 BILL SHORT, 2026-12-05 собственикът -
        // "референтна цена с час на свещта и източник", "спот да не се
        // представя като изпълнима за фючърсния контракт", "спред/funding от
        // стар snapshot - ясно обозначено", "актуалност разделена от
        // потвърдена изпълнимост"). "Изпълнима" вече НИКЪДЕ не се твърди
        // безусловно - винаги "референтна", с явния venue/час/confirmed флаг.
        experimental.mexc.executablePrice != null
          ? [
              `MEXC референтна цена: ~$${formatPrice(experimental.mexc.executablePrice)} (премия ${experimental.mexc.premiumPct?.toFixed(2)}%)`,
              experimental.mexc.referenceVenue === 'mexc_futures'
                ? `Източник: MEXC ФЮЧЪРСИ, свещ ${new Date(experimental.mexc.referenceCandleAt).toISOString().slice(11, 16)} UTC - потвърдено за фючърсния контракт`
                : experimental.mexc.referenceVenue === 'mexc_spot'
                  ? `Източник: MEXC СПОТ, свещ ${new Date(experimental.mexc.referenceCandleAt).toISOString().slice(11, 16)} UTC - ⚠️ друг инструмент, НЕ пряко изпълнима за фючърсния контракт`
                  : `Източник: по-стар MR snapshot (премия от момента на детекция, не жива котировка)`,
              experimental.mexc.executablePriceReliable === false ? '⚠️ Остаряла снимка - актуалността непотвърдена' : null,
              // ВЪЗРАСТ НА ДАННИТЕ (12.12.2026, т.5 follow-up - "когато данните
              // са остарели, показвай възрастта им, никога не представяй
              // остарели данни като свежи") - преди само булев флаг
              // (executablePriceReliable=false), сега изричен брой часове,
              // винаги когато имаме mexcVenueAgeMs (не само при stale) - честна
              // видимост, не само "да/не".
              experimental.mexc.dataAgeMs != null
                ? `Спред/финансиране: отпреди ${(experimental.mexc.dataAgeMs / 3600000).toFixed(1)}ч (от MR snapshot-а, не обновени живо заедно с цената)${experimental.mexc.dataAgeMs > experimental.validityHours * 3600000 ? ' ⚠️ ПО-СТАРИ ОТ ВАЛИДНОСТТА НА СИГНАЛА - НЕ се приемат за свежи' : ''}`
                : null,
            ].filter(Boolean).join('\n')
          : 'MEXC цена: няма данни',
        experimental.dataQuality.length ? `🔎 ${experimental.dataQuality.join(', ')}` : null,
      ].filter(Boolean) : []),
    ].join('\n');
    if (!notificationSuppressed) {
      episode.ss.signal_sent = now;
      // TELEGRAM, НЕ sendWhatsApp - отделен канал по изрична заявка на
      // собственика (30.11), за да не се губят/смесват с обичайните CORE/
      // DISCOVERY WhatsApp известия.
      await sendTelegram(env, text);
    } else if (!episode.rewatchChildId) {
      // НАБЛЮДЕНИЕ ЗА НОВА ВХОДНА ВЪЗМОЖНОСТ (06.12, изрична заявка на
      // собственика - "при перспективни, но закъснели сигнали да се
      // запазва наблюдението за нова входна възможност"). Реюзваме СЪЩИТЕ
      // REWATCH функции като no_chase пътя по-долу (buildRewatchEpisode/
      // buildRewatchListEntry/addRewatchEntry) - нов, отделен origin
      // ('mr_signal_not_usable'), НЕ shouldEnterRewatch (тя изрично връща
      // false щом everHadEntry е true - правилно за "истински пропуснат
      // ENTRY", но тук реалният Entry Engine Е засякъл вход, само
      // екперименталният слой го определи като неизползваем за
      // представяне - различен случай, затова отделен, явен trigger тук,
      // без да пипаме shouldEnterRewatch-ия контракт/тестове).
      const rewatchId = `${episode.id}_rewatch`;
      episode.rewatchChildId = rewatchId;
      const pseudoExitedMember = { ...updated, exitReason: 'mr_signal_not_usable' };
      await saveMrEpisode(env, buildRewatchEpisode(episode, rewatchId, now));
      await appendMrEpisodeSymbolIndex(env, member.symbol, rewatchId);
      await appendMrEpisodeDayIndex(env, rewatchId, now);
      const rewatchList = await loadMrRewatchList(env);
      await saveMrRewatchList(env, addRewatchEntry(rewatchList, buildRewatchListEntry(rewatchId, episode.id, pseudoExitedMember, now)));
    }
  } else if (episode && episode.ss.entry && !episode.experimental) {
    // BACKFILL (поправка 29.11, GRVT референтен случай) - episode-ът вече е
    // узрял ПРЕДИ Ф3 да е deploy-нат (entry е записан, но episode.experimental
    // никога не е бил изчислен - matureEntry-то по-горе е null, защото
    // entryResult/trendEntryResult вече не показват 'entry' на следващи тикове,
    // само в МОМЕНТА на самото съзряване). Еднократно допълва experimental от
    // ТЕКУЩИ данни (вече получени от scanSymbolSignals по-горе, нулева нова
    // заявка) - НЕ пипа ss.entry/signal_sent/status, НЕ праща повторно
    // известие. structRef не е запазен от оригиналния matureEntry (само
    // price/direction/mode персистират в ss.entry) - затова null тук,
    // честно флагирано от buildMrExperimentalSignal като dataQuality.
    const backfillEntry = { direction: episode.ss.entry.direction, mode: episode.ss.entry.mode, triggerClose: episode.ss.entry.price, structRef: null };
    let mrEvent = null;
    if (env.ALERT_STATE) {
      const rawEvent = await env.ALERT_STATE.get(`mrevent:${member.id}`);
      if (rawEvent) { try { mrEvent = JSON.parse(rawEvent); } catch (e) { mrEvent = null; } }
    }
    const liqRelayLiveState = await loadLiqRelayLiveState(env);
    episode.experimental = buildMrExperimentalSignal({ matureEntry: backfillEntry, result, mrEvent, now, liqRelayLiveState });
  }

  if (episode) await saveMrEpisode(env, episode);
  return updated;
}

// ---- MR INTEGRATION - tick orchestrator (извиква се от scheduled()) -------
// На ВСЕКИ CORE cron tick (5 мин) - вътрешната adaptive gate
// (computeMrCheckIntervalMin, nextCheckAt) решава кои active членове РЕАЛНО
// се анализират тоя тик, огледално на DISCOVERY RADAR Stage E (виж
// runDiscoveryFullAnalysis по-горе за същия "pool-ът решава членство рядко,
// анализът тече на CORE честота" принцип) - само тук gate-ът е per-member
// (5/15 мин), не фиксиран за целия pool.
async function runMrPoolAnalysis(env, now = Date.now()) {
  if (!env.ALERT_STATE) return;
  try {
    const pool = await loadMrPool(env);
    // PENDING DRAIN (виж drainMrPoolPending/writeMrPoolPending по-горе) -
    // ПРЕДИ ранния return по-долу, иначе кандидат, чийто "бърз път" е загубил
    // race-а СЪЩО когато живият пул е бил празен (напр. всичко е узряло/
    // излязло между тиковете), никога не би бил възстановен.
    const currentPoolIds = new Set(pool.map(m => m.id));
    const { recovered, staleKeys } = await drainMrPoolPending(env, currentPoolIds);
    if (!pool.length && !recovered.length) return;

    const lockedSymbols = new Set();
    for (const member of pool) {
      const sigstate = await loadSymbolState(env, member.symbol, 'mrsigstate');
      if (sigstate.setup || sigstate.armed) lockedSymbols.add(member.symbol);
    }

    const dueActive = pool.filter(m => m.active && now >= (m.nextCheckAt ?? 0));
    // INTERVAL SHADOW B (виж коментара над computeMrShadowCheckIntervalB
    // по-горе) - смята се СРЕЩУ ТОЧНО dueActive-множеството на РЕАЛНИЯ график
    // (преди то да бъде консумирано от processMrPoolMember по-долу), за
    // коректно "на един и същ тик" сравнение, огледално на SHADOW RANK-а.
    const dueActiveIds = new Set(dueActive.map(m => m.id));
    const { shadowDueIds, extra: intervalShadowExtra } = computeMrIntervalShadowDiff(pool, dueActiveIds, now);
    await runMrIntervalShadowDiff(env, intervalShadowExtra);
    const processed = new Map();
    for (const member of dueActive) {
      const updated = await processMrPoolMember(env, member, now);
      updated.nextCheckAt = now + computeMrCheckIntervalMin(updated, now) * 60000;
      processed.set(member.id, updated);
    }
    const mergedPoolRaw = pool.map(m => processed.get(m.id) || m);
    const mergedPool = applyMrIntervalShadowAdvance(mergedPoolRaw, shadowDueIds, now);

    // RECENT FLUSH SHADOW (2026-12-04, т. "повтарящи се модели" - находка на
    // pattern-mining fork-а: tag 'flush' е ЕДИНСТВЕНИЯТ validated силен
    // предиктор в наличната tag-outcome история - 69.6%/77.8% win rate @
    // 4-6ч хоризонт, n=120, устойчив независимо от co-fire партньори).
    // ЧИСТО shadow наблюдение - НЕ пипа computeMrRank/приоритизацията.
    // Преизползва СЪЩЕСТВУВАЩИЯ loadTagOutcomeRecordsByType индекс (вече
    // построен тая сесия) - нулев нов мрежов разход, само няколко KV reads.
    const recentFlushBySymbol = await buildRecentFlushBySymbol(env, now);
    const mergedPoolWithFlushShadow = mergedPool.map(m => {
      const flushAt = recentFlushBySymbol.get(m.symbol);
      if (flushAt == null) {
        if (m.recentFlushShadow) { const { recentFlushShadow, ...rest } = m; return rest; }
        return m;
      }
      return { ...m, recentFlushShadow: { at: flushAt } };
    });

    // SHADOW RANK (виж computeMrPoolShadowDiff по-горе) - ПРЕДИ реалния
    // computeMrPoolUpdate да консумира mergedPoolWithFlushShadow (currentPool
    // параметърът не се мутира от самата функция, но извикваме shadow-а с
    // ТОЧНО същите входове за коректно "на един и същ тик" сравнение).
    await runMrPoolShadowRank(env, { currentPool: mergedPoolWithFlushShadow, newCandidates: recovered, lockedSymbols, now });
    const { newPool, exited } = computeMrPoolUpdate({ currentPool: mergedPoolWithFlushShadow, newCandidates: recovered, lockedSymbols, now });
    await saveMrPoolSafely(env, pool, newPool);
    // Чистим pending ключовете САМО СЛЕД успешен save по-горе (ако save-ът
    // хвърли, catch-ът по-долу прескача delete-а - ключовете остават за
    // следващ опит, НЕ губим нищо при грешка).
    if (staleKeys.length) {
      await Promise.all(staleKeys.map(k => env.ALERT_STATE.delete(k)));
    }
    for (const m of exited) {
      const episode = await loadMrEpisode(env, m.id);
      if (!episode) continue;
      // STATUS МОНОТОННОСТ (2026-12-04, находка на MR RADAR одитиращия fork
      // - FIGHT епизод с реален ENTRY/experimental бе презаписан на
      // status='exited', exitReason='weak_streak' СЛЕД като вече бе mature,
      // защото pool членът продължил да живее и по-късно weak_streak-нал,
      // изкривявайки exitReason статистиките - същия принцип "status НЕ
      // бива да се връща назад от mature" вече е приложен за setup/armed
      // по-горе (виж коментара "МОНОТОННОСТ НА СТАТУСА"), но никога не бе
      // приложен тук). ss.entry/status='mature'/experimental остават
      // непипнати - само отделно поле (НЕ exitReason) бележи кога
      // pool-следенето е приключило, без да губи факта, че е узрял.
      if (episode.status === 'mature') {
        if (episode.poolExitedAt == null) {
          episode.poolExitedAt = now;
          episode.poolExitReason = m.exitReason;
          await saveMrEpisode(env, episode);
        }
        continue;
      }
      if (episode.status !== 'exited') {
        episode.status = 'exited'; episode.exitReason = m.exitReason; episode.exitedAt = now;
        // REWATCH/RE-ARM (виж секцията по-горе) - само no_chase изходи БЕЗ
        // нито един SETUP (shouldEnterRewatch), само от ТОЗИ изход от
        // основния пул - структурно гарантира "най-много веднъж".
        if (shouldEnterRewatch(m)) {
          const rewatchId = `${m.id}_rewatch`;
          episode.rewatchChildId = rewatchId;
          await saveMrEpisode(env, buildRewatchEpisode(episode, rewatchId, now));
          await appendMrEpisodeSymbolIndex(env, episode.symbol, rewatchId);
          await appendMrEpisodeDayIndex(env, rewatchId, now);
          const list = await loadMrRewatchList(env);
          await saveMrRewatchList(env, addRewatchEntry(list, buildRewatchListEntry(rewatchId, m.id, m, now)));
        }
        await saveMrEpisode(env, episode);
      }
    }
  } catch (e) { console.error(`MR INTEGRATION pool analysis error: ${e.message}`); }
}

// Добавя новоприетите /mr-candidate кандидати към mrpool (ranking+capacity
// веднага, виж computeMrPoolUpdate) - извиква се от ctx.waitUntil на самия
// webhook handler, НЕ чака следващия CORE tick (виж спецификацията т.2.2
// "незабавен анализ"). Самият ПЪРВИ анализ на новоприетите (за да видим
// first_analysis колкото се може по-рано) се пуска веднага след add-а.
// ДИНАМИЧНО LIQ ПОКРИТИЕ извън фиксираните 35 символа (2026-11-30, собственикът
// поиска - "за най-значимите MR кандидати, без необосновано увеличение на API
// разходите"). ЗЕРО нов мрежов разход - !forceOrder@arr вече носи ВСИЧКИ
// символи, relay-ят само разширява кой филтър да задържи (виж addWatchSymbol в
// relay/liquidation-collector.js). "Най-значими" реюзва СЪЩОТО priority
// кодиране, което MR вече праща (1=coincidence, 2=significant - виж
// LEVEL_PRIORITY в handoff.py) - НЕ нов изфабрикуван праг. Еднократен
// best-effort POST при ПЪРВОТО приемане на кандидата - никога retry/poll,
// никога не блокира pool admission-а (виж wiring-а по-долу - паралелно,
// изхвърлени грешки).
function isSignificantMrCandidateForLiqWatch(candidate) {
  return candidate?.priority != null && candidate.priority <= 2;
}
async function registerLiqWatchSymbol(env, symbol) {
  try {
    if (!env?.RELAY_URL || !env?.RELAY_TOKEN) return;
    await fetchWithTimeout(`${env.RELAY_URL}/watch-symbol?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(env.RELAY_TOKEN)}`);
  } catch (e) {
    // best-effort - никога не хвърля навън, никога не блокира MR admission-а.
  }
}

async function admitMrCandidatesAndAnalyze(env, candidates, now = Date.now()) {
  if (!env.ALERT_STATE || !candidates.length) return;
  try {
    // WRITE-AHEAD LOG ПЪРВО (виж коментара над writeMrPoolPending/
    // drainMrPoolPending по-горе) - durable, независим от race-а по-долу.
    // Ако "бързият път" (computeMrPoolUpdate+save по-долу) загуби
    // competition-а с паралелен writer, следващият runMrPoolAnalysis тик
    // гарантирано възстановява кандидата от тия ключове.
    await writeMrPoolPending(env, candidates);
    const toWatch = candidates.filter(isSignificantMrCandidateForLiqWatch);
    if (toWatch.length) await Promise.all(toWatch.map(c => registerLiqWatchSymbol(env, c.symbol)));
    // WEAK_STREAK REWATCH wake (виж секцията по-горе) - прясно пристигнал MR
    // сигнал за символ с dormant weak_streak rewatch запис го "събужда"
    // (bounded cooldown/retries) - НЕЗАВИСИМО от обикновената нова-episode
    // администрация по-долу (двете съществуват паралелно - "сравни
    // експерименталния вариант с оригиналната логика").
    await wakeWeakStreakRewatchEntries(env, candidates, now);
    const pool = await loadMrPool(env);
    const lockedSymbols = new Set();
    for (const member of pool) {
      const sigstate = await loadSymbolState(env, member.symbol, 'mrsigstate');
      if (sigstate.setup || sigstate.armed) lockedSymbols.add(member.symbol);
    }
    await runMrPoolShadowRank(env, { currentPool: pool, newCandidates: candidates, lockedSymbols, now });
    const { newPool } = computeMrPoolUpdate({ currentPool: pool, newCandidates: candidates, lockedSymbols, now });
    const savedPool = await saveMrPoolSafely(env, pool, newPool);
    const admittedIds = new Set(candidates.map(c => c.id));
    // Пропускаме анализ, ако кандидатът изобщо не оцеля в savedPool (race -
    // mergeMissingPoolMembers не би го премахнал, той си е в newPool; реална
    // причина само ако някой друг writer го е изхвърлил между save-а по-горе
    // и тук - крайно рядко, но processMrPoolMember изисква реален member обект).
    const savedById = new Map(savedPool.map(m => [m.id, m]));
    const toAnalyzeNow = newPool.filter(m => admittedIds.has(m.id) && m.active && savedById.has(m.id));
    const processed = [];
    for (const member of toAnalyzeNow) {
      const updated = await processMrPoolMember(env, member, now);
      updated.nextCheckAt = now + computeMrCheckIntervalMin(updated, now) * 60000;
      processed.push(updated);
    }
    if (processed.length) {
      const byId = new Map(processed.map(m => [m.id, m]));
      await saveMrPoolSafely(env, savedPool, savedPool.map(m => byId.get(m.id) || m));
    }
  } catch (e) { console.error(`MR INTEGRATION candidate admission error: ${e.message}`); }
}

// ---- MR INTEGRATION - FASTLOOK v0 (Предложение 1, одобрено от собственика
// 10.12.2026 "Одобрявам концепцията за FastLook v0... Разрешавам локална
// реализация и локални тестове") - ЧИСТО диагностична функционалност на тоя
// етап: отговаря на "колко бързо МОЖЕМ да погледнем нов MR кандидат", НЕ влияе
// на computeMrPoolUpdate/ранкинга/активните слотове/известията. Условията на
// собственика (номерирани по писмото му):
//
// (1) ИЗОЛАЦИЯ ОТ РЕАЛНИЯ АНАЛИЗ - FastLook НИКОГА не чете и не пише
// mrepisode:{id}/mrsigstate:{symbol}/sigstate:{symbol}/mrpool. Собствен,
// напълно отделен KV namespace (mrfastlook:{id}) - структурно невъзможно да
// се конкурира с processMrPoolMember/admitMrCandidatesAndAnalyze-ия
// read-modify-write на episode-а, защото никога не докосва същия ключ.
// (2) MAX_BATCH - кандидати над MR_FASTLOOK_MAX_BATCH изрично се маркират
// status='skipped_batch_capacity' (не просто се пропускат мълчаливо) - влизат
// в покритието като позната, преброена причина.
// (3) РЕАЛЕН РАЗХОД - всяко извикване на fetchFastLookKlines лови точно
// опитите (Binance -> MEXC futures -> MEXC spot), за да може runMrFastLook да
// върне истински requestAttempts брой (вкл. неуспешни/fallback), не само
// "успешни".
// (4) ЖИВА/ПОТВЪРДЕНА ГРАНИЦА - sharedMetrics.live носи ПОСЛЕДНАТА (евентуално
// незатворена) 5m/15m свещ (текуща цена, без да чакаме затваряне), докато
// sharedMetrics.confirmed носи САМО затворени 15m свещи (RSI/ATR/% промяна) -
// изрично разделени полета, никога смесени.
// (5) DEDUP ПО СИМВОЛ - kline fetch + sharedMetrics се смятат ЕДНЪЖ на символ
// в рамките на партидата (пестим мрежов разход при дубли като COMP-кейса), но
// pctMoveSinceMrDetected се смята ПООТДЕЛНО за всеки episode (всеки има свое
// mr.price/lastPrice).
// (6) ИЗОЛАЦИОНЕН ТЕСТ - виж worker-mr-fastlook.test.js: доказва byte-for-byte
// същия mrpool/известия/KV отпечатък със и без FastLook.
//
// FastLook НЕ е заместител на processMrPoolMember/scanSymbolSignals - само
// 5m/15m (2 заявки/символ, не 5), чисти изчисления (calcSqueezeSignal/
// calcDumpSqueezeSignal/calcRSI/calcATR/calcPriceChangePct - всички вече
// съществуващи, преизползвани), БЕЗ sigstate/mrsigstate изобщо.
const MR_FASTLOOK_MAX_BATCH = 25;

function mrFastLookKey(id) {
  return `mrfastlook:${id}`;
}
async function saveMrFastLook(env, id, data) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(mrFastLookKey(id), JSON.stringify(data));
}
async function loadMrFastLook(env, id) {
  if (!env.ALERT_STATE) return null;
  const raw = await env.ALERT_STATE.get(mrFastLookKey(id));
  return raw ? JSON.parse(raw) : null;
}

// fetchFastLookKlines - СЪЩАТА 3-степенна fallback верига като
// fetchAllKlinesForSymbol (виж по-горе), но САМО 5m/15m (2 заявки на степен,
// не 5) - всеки опит (успешен или не) се логва в `attempts`, за да можем
// реално да измерим request/fallback разхода (условие 3), не само крайния
// резултат.
async function fetchFastLookKlines(env, symbol, fetchImpl = fetch) {
  const attempts = [];
  const tiers = [
    { source: 'binance', fn: (interval) => fetchKlinesWorker(env, symbol, interval, 200) },
    { source: 'mexc_futures', fn: (interval) => fetchMexcFuturesKlinesRaw(symbol, interval, 200, fetchImpl) },
    { source: 'mexc_spot', fn: (interval) => fetchMexcSpotKlinesRaw(symbol, interval, 200, fetchImpl) },
  ];
  for (const tier of tiers) {
    const startedAt = Date.now();
    try {
      const [k5, k15] = await Promise.all([tier.fn('5m'), tier.fn('15m')]);
      attempts.push({ source: tier.source, ok: true, ms: Date.now() - startedAt, requests: 2 });
      return { k5, k15, priceSource: tier.source, attempts };
    } catch (e) {
      attempts.push({ source: tier.source, ok: false, ms: Date.now() - startedAt, requests: 2, error: String(e && e.message || e).slice(0, 200) });
    }
  }
  const err = new Error(`fastlook klines ${symbol} - всички 3 източника провалени`);
  err.attempts = attempts;
  err.isFastLookFetchFailure = true;
  throw err;
}

// Чисти изчисления - виж условие (4) по-горе за живо/потвърдено разделянето.
// squeeze/dumpSqueeze на ЖИВИ c5 (конвенция, идентична с scanSymbolSignals -
// "ранните/live детекторите остават на живите candles"); RSI/ATR/% промяна
// само на ЗАТВОРЕНИ c15 (стабилност, не "мига" насред незатворена свещ).
function computeMrFastLookSharedMetrics({ k5, k15, priceSource }) {
  const c5 = klinesToCandles(k5);
  const c15 = klinesToCandles(k15);
  const c15Closed = c15.slice(0, -1);
  const lastC5 = c5.length ? c5[c5.length - 1] : null;
  const lastC15 = c15.length ? c15[c15.length - 1] : null;
  const lastClosed15 = c15Closed.length ? c15Closed[c15Closed.length - 1] : null;
  return {
    dataSource: priceSource,
    price: lastC5 ? lastC5.close : (lastC15 ? lastC15.close : null),
    live: {
      c5OpenTime: lastC5 ? lastC5.openTime : null,
      c5Close: lastC5 ? lastC5.close : null,
      c15OpenTime: lastC15 ? lastC15.openTime : null,
      c15Close: lastC15 ? lastC15.close : null,
      squeeze: c5.length ? calcSqueezeSignal(c5) : false,
      dumpSqueeze: c5.length ? calcDumpSqueezeSignal(c5) : false,
    },
    confirmed: {
      closedCandleOpenTime: lastClosed15 ? lastClosed15.openTime : null,
      rsi15: c15Closed.length ? calcRSI(c15Closed.map(c => c.close), 14) : null,
      atr15: c15Closed.length ? calcATR(c15Closed, 14) : null,
      priceChangePct15m: c15Closed.length ? calcPriceChangePct(c15Closed, 1) : null,
    },
  };
}

// Условие (5) - споделените пазарни изчисления идват непроменени от
// sharedMetrics; pctMoveSinceMrDetected е ЕДИНСТВЕНОТО поле, смятано
// ПООТДЕЛНО за всеки episode (различен mrPrice дори при общ символ).
function computeMrFastLookForCandidate(sharedMetrics, mrPrice) {
  const pctMoveSinceMrDetected = (mrPrice != null && mrPrice > 0 && sharedMetrics.price != null)
    ? ((sharedMetrics.price - mrPrice) / mrPrice) * 100 : null;
  return { ...sharedMetrics, mrPrice, pctMoveSinceMrDetected };
}

// Оркестратор - НЕ тръгва от mrpool/episode, а директно от `candidates[]`
// (точните обекти, връщани от processMrCandidateEvent - вече носят symbol,
// priority, lastPrice=event.price), затова изобщо не чете episode записа
// (виж условие 1). Групира по символ за dedup (условие 5), капва партидата
// на MR_FASTLOOK_MAX_BATCH по приоритет (условие 2 - по-ниско число = по-
// значим, виж isSignificantMrCandidateForLiqWatch конвенцията), пише ВСЕКИ
// резултат (вкл. skipped/timeout/error) в собствения mrfastlook:{id} запис.
// Никога не хвърля навън - виж catch по-долу, mirror на другите ctx.waitUntil
// background функции в тоя файл.
async function runMrFastLook(env, candidates, now = Date.now()) {
  const summary = {
    processed: candidates ? candidates.length : 0, kept: 0, skippedCapacity: 0,
    ok: 0, timeout: 0, error: 0, noData: 0,
    uniqueSymbolsFetched: 0, requestAttempts: 0, kvWrites: 0, durationMs: 0,
  };
  if (!env.ALERT_STATE || !candidates || !candidates.length) return summary;
  const startedAt = Date.now();
  try {
    const sorted = candidates.slice().sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    const kept = sorted.slice(0, MR_FASTLOOK_MAX_BATCH);
    const skipped = sorted.slice(MR_FASTLOOK_MAX_BATCH);
    summary.kept = kept.length;
    summary.skippedCapacity = skipped.length;

    await Promise.all(skipped.map(c => {
      summary.kvWrites++;
      return saveMrFastLook(env, c.id, {
        status: 'skipped_batch_capacity', at: now, symbol: c.symbol,
        batchSize: candidates.length, maxBatch: MR_FASTLOOK_MAX_BATCH,
      });
    }));

    const bySymbol = new Map();
    for (const c of kept) {
      if (!bySymbol.has(c.symbol)) bySymbol.set(c.symbol, []);
      bySymbol.get(c.symbol).push(c);
    }
    summary.uniqueSymbolsFetched = bySymbol.size;

    await Promise.all(Array.from(bySymbol.entries()).map(async ([symbol, group]) => {
      const groupIds = group.map(c => c.id);
      try {
        const fetched = await fetchFastLookKlines(env, symbol);
        summary.requestAttempts += fetched.attempts.reduce((n, a) => n + (a.requests || 0), 0);
        const shared = computeMrFastLookSharedMetrics(fetched);
        // NO_DATA (условие "недостъпни данни") - fetch-ът технически успя
        // (HTTP 200), но върна 0 използваеми свещи (напр. delisted/нов символ
        // без история) - различно от timeout/error, затова отделен статус/
        // брояч, не просто "ok" с празни полета.
        const hasData = shared.price != null;
        await Promise.all(group.map(c => {
          if (hasData) summary.ok++; else summary.noData++;
          summary.kvWrites++;
          const record = computeMrFastLookForCandidate(shared, c.lastPrice ?? null);
          return saveMrFastLook(env, c.id, {
            status: hasData ? 'ok' : 'no_data', at: now, symbol, attempts: fetched.attempts,
            dedup: groupIds.length > 1 ? { sharedFetchWithIds: groupIds.filter(id => id !== c.id) } : null,
            ...record,
          });
        }));
      } catch (e) {
        const attempts = e && e.attempts ? e.attempts : [];
        summary.requestAttempts += attempts.reduce((n, a) => n + (a.requests || 0), 0);
        // Класификацията гледа ПОСЛЕДНИЯ (най-меродавния) опит - ако И ТОЙ
        // е timeout/abort, значи всичката верига е изчерпана по тая причина,
        // не случайна HTTP грешка (viz fetchFastLookKlines - error.message е
        // обобщен текст, не носи реалната причина, затова гледаме attempts).
        const lastAttemptErr = attempts.length ? String(attempts[attempts.length - 1].error || '') : '';
        const isTimeout = /timeout|aborted/i.test(lastAttemptErr) || /timeout|aborted/i.test(String(e && e.message || ''));
        await Promise.all(group.map(c => {
          if (isTimeout) summary.timeout++; else summary.error++;
          summary.kvWrites++;
          return saveMrFastLook(env, c.id, {
            status: isTimeout ? 'timeout' : 'error', at: now, symbol,
            attempts, error: String(e && e.message || e).slice(0, 300),
          });
        }));
      }
    }));
  } catch (e) {
    console.error(`MR INTEGRATION fastlook error: ${e.message}`);
  }
  summary.durationMs = Date.now() - startedAt;
  return summary;
}

// ---- EXTREME REVERSAL ENGINE (ERE) v0.1 (одобрено от собственика 10.12.2026
// "Разрешавам изграждането на първата функционална версия в SHADOW режим") -
// Двупосочен (bottom/top) математически прогнозен слой, който КОМБИНИРА вече
// съществуващи, вече смятани за всеки символ резултати (capitulationExhaustion
// Composite/vpVal/vpVah/liqGravity*/atr1h/armedDirection/trendArmedDirection,
// виж scanSymbolSignals по-горе) - НУЛЕВ нов мрежов fetch, НУЛЕВО пипане на
// sigstate/mrsigstate/ENTRY/VETO/рангове/funding прагове/F-F2 shadow.
//
// ИЗОЛАЦИЯ (същия принцип като mrfastlook: по-горе) - собствен KV namespace
// (erepredict:{symbol}), никога не чете/пише sigstate:/mrsigstate:/mrepisode:/
// mrpool. Извикан САМО от processWatchlistSymbol (CORE WATCHLIST, 34 символа) -
// v0.1 умишлено НЕ пипа DISCOVERY/MR пътищата, за да е блок-радиусът
// абсолютно нулев за тях; разширение към тях е бъдещо, отделно решение.
//
// ЧЕСТНОСТ ЗА ВЕРОЯТНОСТИТЕ (изрично изискване, 10.12 follow-up - "Не
// използваме измислени вероятности... при недостатъчни данни - некалибрирано")
// - v0.1 НИКОГА не връща измислено число за probability/timeHorizon. И двете
// полета са явно null + статус 'uncalibrated'/'unknown', докато не съществува
// реален исторически backtest на САМИТЕ ERE прогнози (точно затова record-ва
// immutable първоначалната прогноза + revaluations - началото на бъдещия
// calibration pipeline, не самия pipeline). Монотонността "по-далечна цел <=
// вероятност на по-близка" е спазена тривиално (няма измислени probability
// числа въобще на тоя етап).
const ERE_MAX_AGE_MS = MR_POOL_MAX_AGE_MS; // реюз на съществуващия 48ч праг, не нов
const ERE_ZONE_ATR_FALLBACK_MULT = MR_NO_CHASE_ATR_MULT; // реюз на съществуващия "не гоним" множител (2x), не нов
const ERE_POTENTIAL_TIERS = [0, 3, 5, 8, 10, 15, 20, 30, 40, 50]; // СЪЩАТА скала, поискана и за MR FastLook

function classifyErePotentialTier(distancePct) {
  if (distancePct == null) return null;
  return ERE_POTENTIAL_TIERS.filter(t => distancePct >= t).pop() ?? 0;
}

// Еднопосочна чиста прогноза (bottom ИЛИ top) - виж computeExtremeReversalPrediction
// по-долу за двупосочния wrapper. Зоната идва от SЪЩАТА "структурно ниво ->
// liquidity magnet -> ATR fallback" йерархия, вече установена в
// buildMrExperimentalSignal-овия SL/TP избор (primarySl/primaryTp) - не ново
// изобретено правило, само приложено към bottom/top контекста.
function computeEreDirectionPrediction({ direction, price, atr1h, structuralLevel, liqDirection, liqClusterPrice, exhaustion, trendOpposesDirection }) {
  if (price == null || (direction !== 'bottom' && direction !== 'top')) return null;
  const sign = direction === 'bottom' ? -1 : 1; // bottom: зоната е ПОД текущата цена; top: НАД
  const dataQuality = [];
  const liqAgrees = liqClusterPrice != null
    && ((direction === 'bottom' && liqDirection === 'long') || (direction === 'top' && liqDirection === 'short'));
  // "ahead" - нивото е от ПРАВИЛНАТА страна (все още непреминато); "passed" -
  // нивото е от ПРОТИВНАТА страна (цената вече го е пробила в посоката на
  // търсеното обръщане - СТАРОТО ниво е "изгоряло", не просто игнорирано).
  // Приоритет структурно -> ликвидност -> ATR fallback (СЪЩАТА йерархия
  // като SL/TP избора в buildMrExperimentalSignal) - НЕ непременно
  // най-близкото ниво, явен, проверим избор, не "магическо" претегляне.
  const candidates = [];
  if (structuralLevel != null) candidates.push({ price: structuralLevel, source: direction === 'bottom' ? 'vp_val' : 'vp_vah' });
  if (liqAgrees) candidates.push({ price: liqClusterPrice, source: 'liq_gravity' });
  let zoneAnchor = null, zoneSource = null, passedAnchor = null, passedSource = null;
  for (const c of candidates) {
    const ahead = sign * (c.price - price) > 0;
    if (ahead) { zoneAnchor = c.price; zoneSource = c.source; break; }
    if (passedAnchor == null) { passedAnchor = c.price; passedSource = c.source; } // запазваме НАЙ-БЛИЗКОТО пробито ниво
  }
  let passedByCandidate = false;
  if (zoneAnchor == null && passedAnchor != null) {
    zoneAnchor = passedAnchor; zoneSource = passedSource; passedByCandidate = true;
  } else if (zoneAnchor == null && atr1h > 0) {
    zoneAnchor = price + sign * ERE_ZONE_ATR_FALLBACK_MULT * atr1h;
    zoneSource = 'atr_fallback';
    dataQuality.push('zone_atr_fallback_only');
  }
  if (zoneAnchor == null) {
    dataQuality.push('no_zone_reference');
    return { direction, zone: null, distancePct: null, potentialTier: null, state: 'unknown', liquidityAgreement: liqAgrees, dataQuality };
  }
  const distancePct = Math.abs((zoneAnchor - price) / price) * 100;
  // ATR fallback-ът (price + sign*mult*atr1h) е МАТЕМАТИЧЕСКИ ГАРАНТИРАНО
  // винаги "напред" спрямо price (проверено - sign*(price-zoneAnchor) е
  // винаги отрицателно за atr_fallback), затова "passed" никога не би могло
  // да дойде от самата ATR формула. "zoneSource !== 'atr_fallback'" тук е
  // ЧИСТО defensive - пази инварианта изрично и четимо, ако формулата на
  // fallback-а някога се промени, вместо да разчита мълчаливо на тая
  // аритметична гаранция.
  const alreadyPassed = passedByCandidate || (zoneSource !== 'atr_fallback' && sign * (price - zoneAnchor) > 0);
  const confirmedCount = exhaustion ? exhaustion.confirmedCount : null;
  const coveredCount = exhaustion ? exhaustion.coveredCount : null;
  let state;
  if (alreadyPassed) state = 'passed';
  else if (confirmedCount != null && coveredCount >= 2 && confirmedCount >= Math.ceil(coveredCount * 0.75)) state = 'approaching';
  else if (confirmedCount != null && confirmedCount > 0) state = 'forming';
  else state = 'unknown';
  if (confirmedCount == null) dataQuality.push('no_exhaustion_signal_coverage');
  return {
    direction,
    zone: { low: Math.min(price, zoneAnchor), high: Math.max(price, zoneAnchor), anchor: zoneAnchor, source: zoneSource },
    distancePct, potentialTier: classifyErePotentialTier(distancePct), state,
    liquidityAgreement: liqAgrees,
    conflictingTrend: !!trendOpposesDirection,
    maxAdverseMove: (atr1h > 0) ? { estimatePct: (atr1h / price) * 100, basis: 'atr_heuristic' } : null,
    // ЧЕСТНОСТ (виж коментара над секцията) - НИКОГА измислено число.
    probability: null, probabilityStatus: 'uncalibrated',
    timeHorizon: null, timeHorizonStatus: 'unknown',
    dataQuality,
  };
}

// Двупосочен wrapper - приема ДИРЕКТНО вече смятания scanResult (НЕ прави
// никакъв собствен fetch). trendOpposesDirection реюзва armedDirection/
// trendArmedDirection (вече смятани за ENTRY ENGINE нуждите) - ако Entry
// Engine-ът вече вижда ARMED в посока, която противоречи на очакваното
// обръщане, флагираме го явно (не блокираме, само показваме конфликта).
function computeExtremeReversalPrediction({ symbol, scanResult, now }) {
  if (!scanResult || scanResult.price == null) return null;
  const {
    price, atr1h, vpVal, vpVah, liqGravityDirection, liqGravityClusterPrice,
    capitulationExhaustionComposite, armedDirection, trendArmedDirection,
  } = scanResult;
  const bottom = computeEreDirectionPrediction({
    direction: 'bottom', price, atr1h, structuralLevel: vpVal,
    liqDirection: liqGravityDirection, liqClusterPrice: liqGravityClusterPrice,
    exhaustion: capitulationExhaustionComposite ? capitulationExhaustionComposite.bullishExhaustion : null,
    trendOpposesDirection: armedDirection === 'short' || trendArmedDirection === 'short',
  });
  const top = computeEreDirectionPrediction({
    direction: 'top', price, atr1h, structuralLevel: vpVah,
    liqDirection: liqGravityDirection, liqClusterPrice: liqGravityClusterPrice,
    exhaustion: capitulationExhaustionComposite ? capitulationExhaustionComposite.bearishExhaustion : null,
    trendOpposesDirection: armedDirection === 'long' || trendArmedDirection === 'long',
  });
  return { symbol, at: now, price, bottom, top };
}

// ERE OUTCOME TRACKER (точка 2, 11.12.2026 - "автоматично измерване на
// прогнозната точност... при недостатъчни данни не използваме измислени
// вероятности") - ПЪРВАТА необходима стъпка преди каквато и да е реална
// калибрация на probability/timeHorizon (виж честната 'uncalibrated'/
// 'unknown' маркировка по-горе) - без РЕАЛНИ, натрупани във времето
// резултати "стигна ли цената прогнозната зона" няма база за калибрация,
// само измислено число. Тук се строи ТАЗИ база (измерва реалната честота
// на достигане на зоната на различни хоризонти), НЕ самата калибрация
// (следваща, отделна стъпка, след натрупване на достатъчна извадка).
//
// Реюзва buildPendingOutcomeHorizons (виж по-горе, OUTCOME_HORIZONS_MIN,
// споделен с MR/TAG/TREND OBSERVATION tracker-ите) само за timestamp
// скелета (dueAt) - самата резолюция тук е ERE-специфична (containment в
// зоната, не директен %), затова не resolvePendingOutcomeHorizons директно.
//
// Нулев нов мрежов разход - резолвира се срещу ВЕЧЕ изтеглената
// scanResult.price (същия тик като самата ERE прогноза/revaluation). Пази
// се ВЪТРЕ в СЪЩИЯ erepredict:{symbol} запис (ново поле `outcome`) - без
// нов KV namespace, максимален реюз на immutable-initial/append-only
// структурата. ERE_MAX_AGE_MS (48ч) >> max OUTCOME_HORIZONS_MIN (360мин=6ч)
// - всички хоризонти се резолвират далеко преди цикълът да бъде презаписан
// от нов initial, затова няма риск от недовършена резолюция.
function buildEreOutcomePending(directionPrediction, now) {
  if (!directionPrediction || !directionPrediction.zone || directionPrediction.state === 'passed') return null;
  return {
    zoneLow: directionPrediction.zone.low, zoneHigh: directionPrediction.zone.high,
    horizons: buildPendingOutcomeHorizons(now), zoneReachedAt: null,
  };
}
// Мутира `pending` на място (установен прецедент - виж resolvePendingOutcomeHorizons
// по-горе). "zoneReachedByThen" е STICKY - веднъж достигнала зоната, остава
// true за всички ПО-КЪСНИ хоризонти (отговаря точно на "вероятност ЦЕНАТА ДА
// Е СТИГНАЛА зоната ДОТУК", не "цената е В зоната В ТОЧНО тоя момент").
function resolveEreOutcomePending(pending, price, now = Date.now()) {
  if (!pending || !pending.horizons) return;
  if (price != null && pending.zoneReachedAt == null && price >= pending.zoneLow && price <= pending.zoneHigh) {
    pending.zoneReachedAt = now;
  }
  for (const field of Object.keys(pending.horizons)) {
    const h = pending.horizons[field];
    if (h.resolved || now < h.dueAt) continue;
    h.resolved = true;
    h.zoneReachedByThen = pending.zoneReachedAt != null;
  }
}
// Обобщение по хоризонт - % от ВСИЧКИ прогнози (bottom+top заедно - и двете
// са симетрични по конструкция, не разделяме освен ако бъдещ анализ покаже
// реална разлика), за които тоя хоризонт вече е резолвиран И зоната е била
// достигната дотогава. resolvedCount отделно от tracked - различни
// хоризонти могат да имат различен брой РЕЗОЛВИРАНИ (не всички) записи.
function buildEreOutcomeSummary(records) {
  const byHorizon = {};
  for (const m of OUTCOME_HORIZONS_MIN) byHorizon[`m${m}`] = { resolvedCount: 0, zoneReachedCount: 0 };
  let tracked = 0;
  for (const r of records) {
    for (const dir of ['bottom', 'top']) {
      const pending = r.outcome ? r.outcome[dir] : null;
      if (!pending) continue;
      tracked++;
      for (const field of Object.keys(byHorizon)) {
        const h = pending.horizons ? pending.horizons[field] : null;
        if (!h || !h.resolved) continue;
        byHorizon[field].resolvedCount++;
        if (h.zoneReachedByThen) byHorizon[field].zoneReachedCount++;
      }
    }
  }
  const byHorizonPct = {};
  for (const field of Object.keys(byHorizon)) {
    const { resolvedCount, zoneReachedCount } = byHorizon[field];
    byHorizonPct[field] = {
      resolvedCount, zoneReachedCount,
      zoneReachedPct: resolvedCount > 0 ? (zoneReachedCount / resolvedCount) * 100 : null,
    };
  }
  return { trackedPredictions: tracked, byHorizon: byHorizonPct };
}

function erePredictionKey(symbol) {
  return `erepredict:${symbol}`;
}
async function loadErePrediction(env, symbol) {
  if (!env.ALERT_STATE) return null;
  const raw = await env.ALERT_STATE.get(erePredictionKey(symbol));
  return raw ? JSON.parse(raw) : null;
}
async function saveErePrediction(env, symbol, data) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(erePredictionKey(symbol), JSON.stringify(data));
}

// Непроменяем "initial" запис + append-only "revaluations[]" (условие на
// собственика - "непроменяем първоначален прогнозен запис... динамични
// актуализации... автоматично съпоставяне на прогнозата с действителното
// развитие"). Записът остава "отворен" (продължава да се ъпдейтва) до
// ERE_MAX_AGE_MS - след това следващото извикване започва НОВ initial запис
// (старият остава в KV до естествения TTL/презапис, пази се историята на
// приключения прогнозен цикъл, виж revaluations[] вътре в него).
function buildEreRevaluation(prediction, now) {
  return { at: now, price: prediction.price, bottom: prediction.bottom, top: prediction.top };
}
async function runExtremeReversalPrediction(env, symbol, scanResult, now = Date.now()) {
  try {
    if (!env.ALERT_STATE) return;
    const prediction = computeExtremeReversalPrediction({ symbol, scanResult, now });
    if (!prediction) return;
    const existing = await loadErePrediction(env, symbol);
    if (!existing || (now - existing.initial.at) >= ERE_MAX_AGE_MS) {
      await saveErePrediction(env, symbol, {
        symbol, startedAt: now, initial: prediction, revaluations: [],
        outcome: { bottom: buildEreOutcomePending(prediction.bottom, now), top: buildEreOutcomePending(prediction.top, now) },
      });
      return;
    }
    if (existing.outcome?.bottom) resolveEreOutcomePending(existing.outcome.bottom, scanResult.price, now);
    if (existing.outcome?.top) resolveEreOutcomePending(existing.outcome.top, scanResult.price, now);
    existing.revaluations.push(buildEreRevaluation(prediction, now));
    await saveErePrediction(env, symbol, existing);
  } catch (e) { console.error(`ERE v0.1 prediction error: ${e.message}`); }
}

// ---- MR OUTCOME TRACKER (точка 3, 11.12.2026 - "конкретно математическо
// решение, сравнителна проверка" за R:R/ATR прагове) - реалният пропуск,
// открит при анализа: нямаме ПОСЛЕДВАЩО (след ENTRY) наблюдение на реалните
// MR сигнали, затова всяка промяна на MR_SIGNAL_MIN_NET_RR/MR_NO_CHASE_ATR_
// MULT е необоснована - нямаме доказателство дали по-строг праг РЕАЛНО би
// подобрил изхода, само колко известия би суспендирал (виж доклада).
//
// Реюзва 1:1 СЪЩАТА обща инфраструктура като Tag Outcome Tracker
// (OUTCOME_HORIZONS_MIN/buildPendingOutcomeHorizons/resolvePendingOutcome
// Horizons/calcOutcomePct, всички вече съществуващи по-горе) - НЕ ново
// изобретена логика за резолюция, само нов, изолиран caller.
//
// ИЗОЛАЦИЯ (същия принцип като mrfastlook:/erepredict:) - собствен KV
// namespace (mroutcome:{id}), никога не пипа sigstate:/mrsigstate: (резолюцията
// тук чете САМО вече изтеглената result.price от processMrPoolMember-овия
// собствен scanSymbolSignals извикване - нулев нов мрежов fetch, нулево
// писане в чуждо state). Записва се ЕДНОКРАТНО (immutable pending shape) при
// самия ENTRY момент; resolvePendingOutcomeHorizons само МУТИРА хоризонтите
// на СЪЩИЯ запис на място (established прецедент другаде във файла) - не
// презаписва entryPrice/direction/at.
// ---- MR SQUEEZE СРЕЩУ ENTRY (точка 6, 11.12.2026 - ESPORTS LONG казус,
// "LONG ENTRY срещу предупреждение за LONG SQUEEZE... предупреждението не
// трябва да остава само информативно... крайният резултат трябва да бъде
// обоснован: LONG/SHORT/WAIT/VETO... симетрично в двете посоки... сравни
// исторически случаите") - ЧИСТО SHADOW на тоя етап (НЕ гейтва известия/
// VETO реално - виж discussion-а защо: нулева реална историческа проверка
// още, а собственикът изрично иска "сравни... преди блокиране"). Записва
// verdict-а ВЪТРЕ в СЪЩИЯ MR Outcome Tracker запис (точка 3, вече жив) -
// щом реалните резултати се натрупат, buildMrOutcomeSummary по-долу вече
// разделя win rate по verdict, точно сравнението, което собственика поиска,
// без да чака нова инфраструктура.
//
// ЧЕТИРИ НЕЗАВИСИМИ (reused, нулев нов мрежов разход) предупредителни
// сигнала, всеки струва 1 точка - ескалация по БРОЙ съгласни сигнали
// (същия идиом като calcAltRadarScore - виж по-горе - 0-4 condition count,
// не изфабрикуван единен праг):
// - fundingAgainstPosition (вече смятан в buildMrExperimentalSignal) -
//   "тълпата" вече плаща в посока срещу входа.
// - crowdGrowingAgainst - горното, ПЛЮС oiDeltaPct>0 (отворения интерес
//   РАСТЕ, не просто стар/отслабващ "тълпа" - по-лош признак от самия факт
//   на funding сам по себе си).
// - liqGravityAgainst - калибрираният ликвидационен магнит (вече смятан) е
//   в ПРОТИВОПОЛОЖНА посока.
// - momentumAgainst - живият longScore/shortScore (вече смятан) вече
//   фаворизира противоположната посока В ТОЗИ ТИК.
// score>=3 -> 'veto' (3-4 независими сигнала едновременно); score===2 ->
// 'wait'; score<=1 -> самата посока на входа (явно "продължава"), НИКОГА
// не обръща посоката - само ескалира предпазливост към СЪЩЕСТВУВАЩИЯ сигнал.
function classifyMrSqueezeRisk({ direction, fundingAgainstPosition, oiDeltaPct, longScore, shortScore, liqGravityDirection, liqGravityTier }) {
  if (direction !== 'long' && direction !== 'short') return null;
  const momentumAgainst = direction === 'long' ? (shortScore ?? 0) > (longScore ?? 0) : (longScore ?? 0) > (shortScore ?? 0);
  const liqGravityAgainst = liqGravityTier != null && liqGravityTier !== 'none' && liqGravityDirection != null && liqGravityDirection !== direction;
  const crowdGrowingAgainst = fundingAgainstPosition === true && oiDeltaPct != null && oiDeltaPct > 0;
  const signals = { fundingAgainstPosition: fundingAgainstPosition === true, crowdGrowingAgainst, liqGravityAgainst, momentumAgainst };
  const score = Object.values(signals).filter(Boolean).length;
  const verdict = score >= 3 ? 'veto' : score >= 2 ? 'wait' : direction;
  return { direction, score, verdict, signals };
}
function buildMrSqueezeRiskRationale(risk) {
  if (!risk) return null;
  if (risk.verdict === risk.direction) return 'Без значителен squeeze риск срещу посоката на входа.';
  const parts = [];
  if (risk.signals.fundingAgainstPosition) parts.push('финансиране срещу посоката');
  if (risk.signals.crowdGrowingAgainst) parts.push('нараства OI в противоположна посока');
  if (risk.signals.liqGravityAgainst) parts.push('ликвидационен магнит срещу посоката');
  if (risk.signals.momentumAgainst) parts.push('моментумът вече е срещу посоката');
  const label = risk.verdict === 'veto' ? 'VETO' : 'WAIT';
  return `${label} - ${parts.join(', ')}.`;
}

function mrOutcomeKey(id) {
  return `mroutcome:${id}`;
}
async function loadMrOutcome(env, id) {
  if (!env.ALERT_STATE) return null;
  const raw = await env.ALERT_STATE.get(mrOutcomeKey(id));
  return raw ? JSON.parse(raw) : null;
}
async function saveMrOutcome(env, id, data) {
  if (!env.ALERT_STATE) return;
  await env.ALERT_STATE.put(mrOutcomeKey(id), JSON.stringify(data));
}

// Пише ЕДНОКРАТНО, при самия ENTRY момент (caller-ят гарантира еднократност -
// виж "!episode.ss.entry" guard-а в processMrPoolMember). notificationSuppressed
// се пази явно - позволява да сравним изхода на ИЗПРАТЕНИТЕ срещу
// СУСПЕНДИРАНИТЕ (SOPH-тип) сигнали поотделно, не само обединени.
function buildMrOutcomePending({ id, symbol, direction, mode, entryAt, entryPrice, notificationSuppressed, notificationSuppressedReason, squeezeVerdict }) {
  return {
    id, symbol, direction, mode, entryAt, entryPrice,
    notificationSuppressed: !!notificationSuppressed, notificationSuppressedReason: notificationSuppressedReason ?? null,
    squeezeVerdict: squeezeVerdict ?? null,
    horizons: buildPendingOutcomeHorizons(entryAt),
    results: {},
  };
}
async function maybeRecordMrOutcomePending(env, { id, symbol, direction, mode, entryAt, entryPrice, notificationSuppressed, notificationSuppressedReason, squeezeVerdict }) {
  if (!env.ALERT_STATE) return;
  const existing = await loadMrOutcome(env, id);
  if (existing) return; // immutable - никога не презаписва вече съществуващ pending
  await saveMrOutcome(env, id, buildMrOutcomePending({ id, symbol, direction, mode, entryAt, entryPrice, notificationSuppressed, notificationSuppressedReason, squeezeVerdict }));
}

// Извиква се на ВСЕКИ processMrPoolMember тик за episode, който вече има
// ss.entry (вкл. тикове дълго след самия ENTRY - "MATURE RUNNER SHADOW"
// members продължават да се проверяват, виж коментара там) - price е вече
// изтеглена от caller-а (result.price), нулев нов мрежов разход.
async function maybeResolveMrOutcome(env, id, price, now = Date.now()) {
  try {
    if (!env.ALERT_STATE) return;
    const pending = await loadMrOutcome(env, id);
    if (!pending) return;
    const { updates, allResolved } = resolvePendingOutcomeHorizons(pending, price, now);
    Object.assign(pending.results, updates);
    if (allResolved) pending.closedAt = now;
    await saveMrOutcome(env, id, pending);
  } catch (e) { console.error(`MR OUTCOME TRACKER resolve error: ${e.message}`); }
}

// Обобщение по хоризонт, разделено sent/suppressed (условие от доклада по
// т.3 - "сравняваме изхода на изпратените срещу суспендираните поотделно") -
// именно ТУЙ обобщение е предпоставката да валидираме бъдещо повдигане на
// MR_SIGNAL_MIN_NET_RR/MR_NO_CHASE_ATR_MULT с реални данни, не само с
// pre-entry изчисления (виж доклада - до момента нямаше тая видимост).
function buildMrOutcomeSummary(records) {
  const bucket = (filterFn) => {
    const out = {};
    for (const h of OUTCOME_HORIZONS_MIN) {
      const vals = records.filter(filterFn).map(r => r.results && r.results[`outcome${h}m`]).filter(v => v != null);
      out[`m${h}`] = vals.length
        ? { count: vals.length, avgOutcomePct: vals.reduce((a, b) => a + b, 0) / vals.length, winRatePct: 100 * vals.filter(v => v > 0).length / vals.length }
        : { count: 0, avgOutcomePct: null, winRatePct: null };
    }
    return out;
  };
  // bySqueezeVerdict (точка 6, 11.12 - "сравни исторически случаите... преди
  // блокиране") - 'clear' нормализира verdict===direction (изрично "без
  // squeeze риск") в ЕДНА кофа, независимо дали посоката е long/short - тук
  // ни интересува рисковия клас, не самата посока. Записите отпреди тая
  // промяна (squeezeVerdict===null) не попадат в НИКОЯ кофа - честно "няма
  // данни", не грешно класифицирани като 'clear'.
  const squeezeBucket = (verdictFilter) => bucket(r => {
    if (r.squeezeVerdict == null) return false;
    const normalized = r.squeezeVerdict === r.direction ? 'clear' : r.squeezeVerdict;
    return normalized === verdictFilter;
  });
  return {
    total: records.length,
    all: bucket(() => true),
    sent: bucket(r => !r.notificationSuppressed),
    suppressed: bucket(r => r.notificationSuppressed),
    bySqueezeVerdict: { clear: squeezeBucket('clear'), wait: squeezeBucket('wait'), veto: squeezeBucket('veto') },
  };
}

// ---- MR INTEGRATION - SHADOW TRACKING (директива на собственика, 29.11) ---
// "Когато MR подаде монета, вече в CORE/DISCOVERY, не дублираме анализа, но
// не трябва да губим информацията за съвпадението, времето на откриване от
// всяка система и последващото развитие." - mrshadow (аналогичен на mrpool,
// но МНОГО по-лек масив) пази кои mrepisode:-и чакат read-only snapshot на
// вече съществуващото sigstate:{symbol} (CORE/DISCOVERY-ното, БЕЗ mrsigstate:
// префикс тук - нарочно четем реалното състояние, не MR-овото изолирано) -
// нулев нов анализ (scanSymbolSignals НИКОГА не се вика оттук), нулева нова
// мрежова заявка. 48ч таван (MR_POOL_MAX_AGE_MS), огледално на mrpool.
// ОГРАНИЧЕНИЕ (документирано съзнателно, виж discussion-а с MR сесията,
// issue #64 в migration-radar): улавяме setup/armed timing (евтино, O(1)
// четене), но НЕ финалния ENTRY/MISSED/VETO резултат за shadow-натите
// символи - това би изисквало неограничено сканиране на telemetry: записи за
// ПОСТОЯННО следени CORE символи (точно класът бъг от SUBREQUEST LIMIT
// HOTFIX-а, виж worker-diagnostics-pagination.test.js) - готови сме да го
// добавим с rate-limited lookup, ако изследването му даде достатъчна стойност.
async function addMrShadowEntry(env, id, symbol, now) {
  if (!env.ALERT_STATE) return;
  const raw = await env.ALERT_STATE.get('mrshadow');
  const list = raw ? JSON.parse(raw) : [];
  list.push({ id, symbol, enteredAt: now, nextCheckAt: now });
  await env.ALERT_STATE.put('mrshadow', JSON.stringify(list));
}
async function runMrShadowTracking(env, now = Date.now()) {
  if (!env.ALERT_STATE) return;
  try {
    const raw = await env.ALERT_STATE.get('mrshadow');
    const shadowList = raw ? JSON.parse(raw) : [];
    if (!shadowList.length) return;
    const survivors = [];
    for (const entry of shadowList) {
      if (now - entry.enteredAt >= MR_POOL_MAX_AGE_MS) continue; // архивирано - episode-ът пази каквото сме уловили дотук
      if (now < (entry.nextCheckAt ?? 0)) { survivors.push(entry); continue; }
      const sigstate = await loadSymbolState(env, entry.symbol); // default 'sigstate' - ЧЕТЕМ реалното CORE/DISCOVERY състояние, НЕ пишем никъде
      const episode = await loadMrEpisode(env, entry.id);
      if (episode) {
        const { setup: ssSetup, armed: ssArmed, mode: ssMode } = extractMrSetupArmed(sigstate);
        // ARMED/SETUP СЛЕД ENTRY (2026-12-04) - виж идентичния коментар и
        // фикс в processMrPoolMember по-горе (BILL SHORT случая) - същия
        // пропуск съществуваше и тук: данните се пишеха независимо от
        // episode.status, само показаният статус беше пазен.
        if (!episode.ss.setup && ssSetup && episode.status !== 'mature') episode.ss.setup = { ...ssSetup, mode: ssMode };
        if (!episode.ss.armed && ssArmed && episode.status !== 'mature') episode.ss.armed = { ...ssArmed, mode: ssMode };
        // Монотонност на статуса - виж идентичния коментар в processMrPoolMember.
        if (episode.status !== 'mature') {
          if (ssArmed) episode.status = 'armed';
          else if (ssSetup) episode.status = 'setup';
        }
        await saveMrEpisode(env, episode);
      }
      survivors.push({ ...entry, nextCheckAt: now + MR_CHECK_INTERVAL_LATE_MIN * 60000 });
    }
    await env.ALERT_STATE.put('mrshadow', JSON.stringify(survivors));
  } catch (e) { console.error(`MR INTEGRATION shadow tracking error: ${e.message}`); }
}

// ---- MR INTEGRATION - /mr-episodes обобщена статистика ---------------------
// Директива на собственика (29.11) - "нека измерваме реалното време в
// опашката, времето до първия анализ и броя на пропуснатите/закъснелите
// възможности" - агрегира episode.metrics (виж processMrPoolMember) + already_in
// разпределението. missedOpportunity прагът (2%) е ПЪРВА версия, не фиксиран -
// виж discussion-а с MR сесията (issue #64) за финалната стойност.
const MR_MISSED_OPPORTUNITY_PCT_THRESHOLD = 2;
function buildMrEpisodeSummary(records) {
  const byStatus = {};
  let alreadyInCore = 0, alreadyInDiscovery = 0;
  let vetoedEpisodeCount = 0, totalVetoCount = 0;
  const queueWaits = [], analysisLags = [], pctMoves = [];
  for (const r of records) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    if (r.already_in === 'core') alreadyInCore++;
    else if (r.already_in === 'discovery') alreadyInDiscovery++;
    if (r.ss && r.ss.vetoCount) { vetoedEpisodeCount++; totalVetoCount += r.ss.vetoCount; }
    if (r.metrics) {
      if (r.metrics.queueWaitMs != null) queueWaits.push(r.metrics.queueWaitMs);
      if (r.metrics.analysisLagMs != null) analysisLags.push(r.metrics.analysisLagMs);
      if (r.metrics.pctMoveWhileQueued != null) pctMoves.push(r.metrics.pctMoveWhileQueued);
    }
  }
  const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  return {
    total: records.length, byStatus,
    alreadyIn: { core: alreadyInCore, discovery: alreadyInDiscovery },
    veto: { episodeCount: vetoedEpisodeCount, totalCount: totalVetoCount },
    queueWaitMsAvg: avg(queueWaits), analysisLagMsAvg: avg(analysisLags),
    pctMoveWhileQueuedAvg: avg(pctMoves),
    missedOpportunityCount: pctMoves.filter(v => Math.abs(v) >= MR_MISSED_OPPORTUNITY_PCT_THRESHOLD).length,
    missedOpportunityThresholdPct: MR_MISSED_OPPORTUNITY_PCT_THRESHOLD,
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const search = url.search;

    if (path.startsWith("/yahoo/")) {
      const symbol = path.replace("/yahoo/", "");
      // interval/range подадени от клиента (SP500 Golden/Death Cross проекция
      // има нужда от ~2г дневни + ~10г седмични свещи за 50/200 DMA/WMA, не само
      // текущата цена) - whitelist вместо pass-through, за да не превърнем
      // proxy-то в отворен relay към произволни Yahoo chart заявки.
      const ALLOWED_YAHOO_INTERVALS = ['1d', '1wk'];
      const ALLOWED_YAHOO_RANGES = ['1d', '2y', '10y'];
      const reqInterval = url.searchParams.get("interval");
      const reqRange = url.searchParams.get("range");
      const interval = ALLOWED_YAHOO_INTERVALS.includes(reqInterval) ? reqInterval : '1d';
      const range = ALLOWED_YAHOO_RANGES.includes(reqRange) ? reqRange : '1d';
      const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=${interval}&range=${range}`;
      const response = await fetch(yahooUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0",
          "Accept": "application/json"
        }
      });
      const data = await response.json();
      return new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    // Whitelist за /football/ (PRIORITY 3 от финалния анализ): без него ВСЕКИ
    // path зад /football/ минаваше директно към football-data.org с нашия
    // FOOTBALL_DATA_TOKEN - всеки, който знае Worker URL-а, можеше да го
    // ползва като безплатен прокси и да изразходва квотата ни (аналогично на
    // вече фиксираната CoinGlass дупка). Токен (PROXY_TOKEN) НЕ е добавен
    // умишлено - football.html е публична страница на gabas82.github.io,
    // токен, вграден в публичен клиентски JS, се вижда веднага през
    // view-source и не крие нищо реално (същата причина, поради която
    // CoinGlass защитата по-долу също е чист whitelist, не token). Пътищата
    // тук са изведени директно от реалната употреба в football.html.
    const ALLOWED_FOOTBALL_PATHS = ['/competitions/', '/matches'];
    if (path.startsWith("/football/")) {
      const footballPath = path.replace("/football", "");
      if (!ALLOWED_FOOTBALL_PATHS.some(p => footballPath.startsWith(p))) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" }
        });
      }
      const footballUrl = `https://api.football-data.org/v4${footballPath}${search}`;
      const response = await fetch(footballUrl, {
        headers: {
          "X-Auth-Token": env.FOOTBALL_DATA_TOKEN
        }
      });
      const data = await response.json();
      return new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    // Whitelist за /apisports/ - същата причина/подход като /football/ по-горе.
    const ALLOWED_APISPORTS_PATHS = ['/fixtures', '/players/', '/standings'];
    if (path.startsWith("/apisports/")) {
      const apiPath = path.replace("/apisports", "");
      if (!ALLOWED_APISPORTS_PATHS.some(p => apiPath.startsWith(p))) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" }
        });
      }

      // Transport mitigation (виж коментара при apisportsLiveAllInflightPromise
      // по-горе) - СТРИКТНО скопирана до /fixtures?live=all, нищо друго под
      // /apisports/ не минава през тоя клон. Cache identity е canonical
      // upstream URL (без tracking/други query параметри от входящата
      // заявка - виж discussion-а "tracking параметри не трябва да създават
      // отделен cache entry"), не raw incoming request URL.
      if (apiPath === '/fixtures' && url.searchParams.get('live') === 'all') {
        const canonicalLiveAllUrl = 'https://v3.football.api-sports.io/fixtures?live=all';
        const cacheKey = new Request(canonicalLiveAllUrl, { method: 'GET' });
        const cache = caches.default;
        const cachedResponse = await cache.match(cacheKey);
        if (cachedResponse) return cachedResponse;

        if (!apisportsLiveAllInflightPromise) {
          apisportsLiveAllInflightPromise = (async () => {
            try {
              const response = await fetch(canonicalLiveAllUrl, {
                headers: { "x-apisports-key": env.APISPORTS_KEY }
              });
              const data = await response.json();
              // Огледално на вече доказания detection сигнал в apiFetchAS()
              // (football.html) - api-sports.io връща HTTP 200 дори при
              // достигнат лимит, с {"errors":{...}} тяло. Cache-ваме
              // ИЗКЛЮЧИТЕЛНО успешен отговор (празен errors обект/масив) -
              // provider грешка (rateLimit или друга) никога не влиза в
              // cache-а и никога не удължава TTL-а.
              const hasProviderError = !!(data && data.errors && Object.keys(data.errors).length);
              // PRE-MERGE корекция (виж discussion-а "transient/anomalous
              // zero response caching риск") - production наблюдение (6 live
              // мача -> 0 -> 0 -> 6 отново, без user interaction) доказа, че
              // upstream МОЖЕ да върне легитимен-изглеждащ `errors:[],
              // results:0, response:[]` временно, дори докато реално има live
              // мачове. `results:0` е структурно НЕРАЗЛИЧИМО от "наистина
              // няма live мачове в момента" - НЯМА надежден начин да се
              // различат без heuristic/hindsight (сравнение с предишно
              // известно състояние), което изрично не въвеждаме. Затова: НЕ
              // кешираме НИКАКВА нула, независимо от причината - единна,
              // uniform проверка, не "detection" на anomaly. Иначе 1
              // transient/anomalous нула би се споделяла към ВСИЧКИ caller-и
              // за 15s (cache-ът е shared между tabove/устройства), вместо да
              // си остане изолирана за 1 caller, 1 момент, каквото е pre-
              // mitigation поведението. Legitimate нула (действително няма
              // live мачове) просто губи cache защитата - всеки caller пак
              // прави собствена upstream заявка, точно както преди тая цяла
              // задача - нулева промяна в коректността, само по-малко
              // защитено от clustering през тия периоди.
              const hasLiveMatches = Array.isArray(data && data.response) && data.response.length > 0;
              if (!hasProviderError && hasLiveMatches) {
                const toCache = new Response(JSON.stringify(data), {
                  headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "max-age=15"
                  }
                });
                await cache.put(cacheKey, toCache);
              }
              return data;
            } finally {
              apisportsLiveAllInflightPromise = null;
            }
          })();
        }
        const data = await apisportsLiveAllInflightPromise;
        return new Response(JSON.stringify(data), {
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*"
          }
        });
      }

      const apiUrl = `https://v3.football.api-sports.io${apiPath}${search}`;
      const response = await fetch(apiUrl, {
        headers: {
          "x-apisports-key": env.APISPORTS_KEY
        }
      });
      const data = await response.json();
      return new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    // MR INTEGRATION (виж секцията по-горе) - POST /mr-candidate, HMAC подпис
    // (X-MR-Timestamp + X-MR-Signature), виж verifyMrSignature. Веднага 200
    // {received, accepted, queued} (спецификация т.2.1) - истинският анализ
    // тръгва СЛЕД отговора, през ctx.waitUntil (т.2.2 "незабавен анализ",
    // без да чака следващия cron tick).
    if (path === "/mr-candidate" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      const rawBody = await request.text();
      const timestampHeader = request.headers.get("X-MR-Timestamp") || "";
      const suppliedSignature = request.headers.get("X-MR-Signature") || "";
      if (!(await verifyMrSignature(env, timestampHeader, rawBody, suppliedSignature))) {
        return json({ error: "Unauthorized" }, 401);
      }
      let payload;
      try { payload = JSON.parse(rawBody); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
      if (payload?.schema !== "mr-event-0.1" || !Array.isArray(payload.events)) {
        return json({ error: "Invalid payload - expected {schema:'mr-event-0.1', events:[...]}" }, 400);
      }
      const now = Date.now();
      let received = 0, accepted = 0, queued = 0;
      const admitted = [];
      for (const event of payload.events) {
        received++;
        if (!isValidMrEvent(event)) continue;
        const result = await processMrCandidateEvent(env, event, now);
        if (result.status === "accepted") {
          accepted++;
          admitted.push(result.candidate);
        }
      }
      queued = admitted.length;
      if (admitted.length && ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(admitMrCandidatesAndAnalyze(env, admitted, now));
        // FASTLOOK v0 (виж коментара над runMrFastLook по-горе) - отделен
        // ctx.waitUntil, напълно изолиран от admitMrCandidatesAndAnalyze
        // (собствен KV namespace, никога не чете/пише episode/mrsigstate/
        // mrpool) - webhook отговорът по-долу остава незасегнат.
        ctx.waitUntil(runMrFastLook(env, admitted, now));
      }
      return json({ received, accepted, queued });
    }

    // ARMED/SETUP СЛЕД ENTRY - ЕДНОКРАТНА ПОПРАВКА НА ИСТОРИЧЕСКИ ЗАПИСИ
    // (2026-12-04, BILL SHORT казус - виж коментара над фикса в
    // processMrPoolMember/runMrShadowTracking по-горе) - записи ОТПРЕДИ тоя
    // фикс могат вече да носят ss.armed/ss.setup с timestamp СЛЕД ss.entry.at
    // (чужд, несвързан по-късен цикъл на споделения sigstate). Собственикът
    // изрично поиска "без да измисляш липсващи timestamps" - затова НЕ се
    // опитваме да възстановим истинския оригинален armed/setup момент (той е
    // безвъзвратно изгубен), само НУЛИРАМЕ доказано грешното поле. ЕДНА
    // страница на извикване (виж MAX_KEYS_SCANNED прецедента), ?dryRun=true
    // показва какво БИ се променило, без реално да пише.
    if (path === "/mr-episode-armed-setup-fix-backfill" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const cursor = url.searchParams.get("cursor") || undefined;
      const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "1000", 10) || 1000, 1000);
      const dryRun = url.searchParams.get("dryRun") === "true";
      const listResult = await env.ALERT_STATE.list({ prefix: "mrepisode:", cursor, limit: pageSize });
      let processed = 0, armedCorrected = 0, setupCorrected = 0;
      const affected = [];
      for (const k of listResult.keys) {
        processed++;
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        if (!rec.ss || !rec.ss.entry) continue;
        let changed = false;
        if (rec.ss.armed && rec.ss.armed.at > rec.ss.entry.at) { rec.ss.armed = null; armedCorrected++; changed = true; }
        if (rec.ss.setup && rec.ss.setup.at > rec.ss.entry.at) { rec.ss.setup = null; setupCorrected++; changed = true; }
        if (changed) {
          affected.push(rec.id);
          if (!dryRun) await env.ALERT_STATE.put(k.name, JSON.stringify(rec));
        }
      }
      const done = !!listResult.list_complete;
      return json({ dryRun, processed, armedCorrected, setupCorrected, affectedIds: affected, done, nextCursor: done ? null : listResult.cursor });
    }

    // STATUS РЕГРЕСИЯ СЛЕД ENTRY - ЕДНОКРАТНА ПОПРАВКА НА ИСТОРИЧЕСКИ ЗАПИСИ
    // (2026-12-04, находка на ретроспективния fork - PR #225 поправи
    // runMrPoolAnalysis да НЕ презаписва status='exited'/exitReason=
    // 'weak_streak' върху вече matured епизод (FIGHT/VANA случая), НО
    // фиксът не е ретроактивен - записи ОТПРЕДИ деплоя му (v305) останаха
    // с грешен status, изкривявайки exitReason статистиките (потвърдено:
    // 9/54 "weak_streak" изхода в 72ч прозореца реално имат ss.entry).
    // НЕ фабрикуваме нищо - ss.entry вече СЪЩЕСТВУВА в записа (реален факт),
    // само възстановяваме status='mature' от него, по СЪЩИЯ модел като
    // forward-фикса: старият exitReason/exitedAt се премества в
    // poolExitedAt/poolExitReason (ако още няма), канонечните полета се
    // изчистват. ЕДНА страница на извикване, ?dryRun=true по подразбиране
    // (виж /mr-pool-dedup-cleanup прецедента) - изисква ?dryRun=false за
    // реално прилагане.
    if (path === "/mr-episode-status-regression-fix-backfill" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const cursor = url.searchParams.get("cursor") || undefined;
      const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "1000", 10) || 1000, 1000);
      const dryRun = url.searchParams.get("dryRun") !== "false";
      const listResult = await env.ALERT_STATE.list({ prefix: "mrepisode:", cursor, limit: pageSize });
      let processed = 0, corrected = 0;
      const affected = [];
      for (const k of listResult.keys) {
        processed++;
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        if (!rec.ss || !rec.ss.entry || rec.status === 'mature') continue;
        affected.push(rec.id);
        if (!dryRun) {
          if (rec.poolExitedAt == null) {
            rec.poolExitedAt = rec.exitedAt ?? null;
            rec.poolExitReason = rec.exitReason ?? null;
          }
          rec.status = 'mature';
          rec.exitReason = null;
          rec.exitedAt = null;
          await env.ALERT_STATE.put(k.name, JSON.stringify(rec));
        }
        corrected++;
      }
      const done = !!listResult.list_complete;
      return json({ dryRun, processed, corrected, affectedIds: affected, done, nextCursor: done ? null : listResult.cursor });
    }

    // MR INTEGRATION - GET /mr-episodes?token=TELEMETRY_TOKEN, огледално на
    // /discovery-episodes по-горе - само за четене, MR страната го ползва за
    // собственото си изследване (спецификация т.2.9).
    if (path === "/mr-episodes" && request.method === "GET") {
      // CORS (добавено 29.11, Ф4 - собственикът съобщи "Failed to fetch" от
      // MR RADAR таба) - signal-scanner.html е на gabas82.github.io, различен
      // origin от самия worker - браузърният fetch() изисква
      // Access-Control-Allow-Origin на ВСЕКИ отговор (вкл. 401), иначе
      // хвърля генерична "Failed to fetch" грешка, дори заявката технически
      // да е минала. Токенът продължава да пази съдържанието - CORS само
      // позволява на браузъра да ПРОЧЕТЕ отговора.
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const statusFilter = url.searchParams.get("status");
      const since = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : null;
      const until = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : null;
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 500);

      let rawRecords, truncated;
      if (symbolFilter) {
        // SYMBOL INDEX (2026-12-03, реална находка - виж коментара над
        // appendMrEpisodeSymbolIndex) - точен O(1) lookup по символ, НЕ
        // truncated scan - никога не пропуска реален запис заради обем.
        rawRecords = await loadMrEpisodesBySymbol(env, symbolFilter);
        truncated = false;
      } else if (since != null && until != null) {
        // DAY INDEX (2026-12-04) - виж коментара над appendMrEpisodeDayIndex -
        // since+until без symbol вече ползва хронологичния дневен индекс
        // вместо лексикографски MAX_KEYS_SCANNED=500 скан - честен труncated
        // спрямо реалния обем в поискания прозорец, не произволна извадка.
        const byRange = await loadMrEpisodesByDayRange(env, since, until);
        rawRecords = byRange.records;
        truncated = byRange.truncated;
      } else {
        // Без symbol - неизбежен truncated scan (виж worker-diagnostics-
        // pagination.test.js, SUBREQUEST LIMIT HOTFIX) - Cloudflare капва
        // ~1000 subrequests/invocation, 500 е доказаният безопасен марж.
        const MAX_KEYS_SCANNED = 500;
        const { keys: allKeys, truncated: scanTruncated } = await listKvKeysWithTruncation(env.ALERT_STATE, "mrepisode:", MAX_KEYS_SCANNED);
        truncated = scanTruncated;
        // CONCURRENCY FIX (2026-12-04, открито живо - MR RADAR таб хвърляше
        // "signal is aborted without reason", клиентският FETCH_TIMEOUT_MS=
        // 15000 изтичаше, защото тази секвенциална сканираща верига вече
        // отнемаше 57.9с за 500 ключа. Виж fetchKeysBatched по-горе - същия
        // фикс, вече приложен другаде тази сесия.
        const raws = await fetchKeysBatched(env, allKeys.map(k => k.name));
        rawRecords = [];
        for (const raw of raws) {
          if (!raw) continue;
          try { rawRecords.push(JSON.parse(raw)); } catch (e) { continue; }
        }
      }

      const records = rawRecords.filter((rec) => {
        if (statusFilter && rec.status !== statusFilter) return false;
        const receivedAt = rec.ss ? rec.ss.received : null;
        if (since != null && (receivedAt == null || receivedAt < since)) return false;
        if (until != null && (receivedAt == null || receivedAt > until)) return false;
        return true;
      });
      records.sort((a, b) => (b.ss ? b.ss.received : 0) - (a.ss ? a.ss.received : 0));

      return new Response(JSON.stringify({
        count: records.length, truncated,
        records: records.slice(0, limit),
        summary: buildMrEpisodeSummary(records),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // DYNAMIC NET R:R (2026-12-04, т.5) - виж коментара над
    // calcDynamicMrRiskReward по-горе - read-only диагностичен ендпойнт,
    // НИКОГА не пипа episode-а. 1 живо scanSymbolSignals извикване на
    // заявка (същия разход като обикновен pool тик) - НЕ е закачен към
    // scheduled(), само ad-hoc при изрична заявка.
    if (path === "/mr-dynamic-rr" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const id = url.searchParams.get("id");
      if (!id) {
        return new Response(JSON.stringify({ error: "missing id" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const episode = await loadMrEpisode(env, id);
      if (!episode) {
        return new Response(JSON.stringify({ error: "episode not found" }), {
          status: 404, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const result = await scanSymbolSignals(env, episode.symbol, 'mrsigstate');
      const dynamic = calcDynamicMrRiskReward(episode, result);
      return new Response(JSON.stringify({
        id, symbol: episode.symbol, status: episode.status, dynamic,
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // MARKET FORENSICS (2026-12-04, т. "повтарящи се модели от реализирани
    // движения" - EVAA/BULLA казусите) - собственикът изрично поиска НЕ нов
    // модул, само извличане на вече налични данни. scanSymbolSignals вече
    // смята ВСИЧКО нужно (OI/обем/цена делти на 5m/15m/1h, taker buy/sell
    // delta 5m/15m/1h, FlowWarming/Trap/SPARK, liquidity gravity/cascade,
    // setup/armed/entry за MR и TC) - просто никога не го връща навън по
    // HTTP. Тоя ендпойнт НЕ добавя нова логика/изчисление - чист read-only
    // dump на СЪЩИЯ `result`, който вече тече през нормалния анализ цикъл.
    // kvPrefix='mrsigstate' (виж /mr-dynamic-rr по-горе) - НИКОГА не пипа
    // истинското CORE/DISCOVERY sigstate:, независимо дали символът вече е
    // в CORE WATCHLIST.
    if (path === "/market-forensics" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const symbol = (url.searchParams.get("symbol") || "").trim();
      if (!symbol) {
        return new Response(JSON.stringify({ error: "missing symbol" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const result = await scanSymbolSignals(env, symbol, 'mrsigstate');
      // ПО-ШИРОК ПРОЗОРЕЦ ЗА OI/TAKER ИСТОРИЯ (2026-12-04) - scanSymbolSignals
      // вътрешно вика fetchOpenInterestHistWorker/fetchTakerLongShortWorker с
      // limit=13 (5m×13=65мин) - недостатъчно за поискания 120-мин прозорец.
      // ОТДЕЛНИ, допълнителни извиквания на СЪЩИТЕ вече съществуващи функции
      // с по-голям limit, САМО тук (scanSymbolSignals остава байт-идентичен,
      // нулев риск за производствената Entry Engine логика) - за "5/15/30/
      // 60/120 мин преди" реконструкция, нужно е индексиране по timestamp,
      // не само "сега минус N" (виж коментара над ендпойнта).
      const [oiHistWide, takerHistWide] = await Promise.all([
        fetchOpenInterestHistWorker(env, symbol, '5m', 25),
        fetchTakerLongShortWorker(env, symbol, '5m', 25),
      ]);
      return new Response(JSON.stringify({ symbol, at: Date.now(), result, oiHistWide, takerHistWide }), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // SYMBOL INDEX BACKFILL (2026-12-03, еднократна поддръжка) - символният
    // индекс (виж appendMrEpisodeSymbolIndex по-горе) се пише само при НОВИ
    // епизоди напред във времето - реалните CKB/GRVT/VANA епизоди, които
    // собственикът донесе (реални Telegram съобщения), са ОТПРЕДИ деплоя на
    // индекса, затова остават извън него, докато не се backfill-нат веднъж.
    // ЕДНА страница (до 1000 ключа) на извикване - бюджетирано спрямо
    // Cloudflare subrequest лимита (виж MAX_KEYS_SCANNED коментара по-горе) -
    // викан ПОВТОРНО с връщания cursor, докато done:true. Еднократна
    // поддръжка, НЕ периодична задача - не е закачена към scheduled().
    if (path === "/mr-episode-index-backfill" && request.method === "POST") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const cursor = url.searchParams.get("cursor") || undefined;
      const listResult = await env.ALERT_STATE.list({ prefix: "mrepisode:", cursor, limit: 1000 });
      let processed = 0, indexed = 0;
      for (const k of listResult.keys) {
        processed++;
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        if (!rec.symbol || !rec.id) continue;
        await appendMrEpisodeSymbolIndex(env, rec.symbol, rec.id);
        indexed++;
      }
      const done = !!listResult.list_complete;
      return new Response(JSON.stringify({
        processed, indexed, done, nextCursor: done ? null : listResult.cursor,
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // DAY INDEX BACKFILL (2026-12-04, еднократна поддръжка) - аналогично на
    // /mr-episode-index-backfill по-горе и /telemetry-day-index-backfill -
    // appendMrEpisodeDayIndex пише само за НОВИ епизоди напред във времето -
    // всички съществуващи остават извън дневните бъкети, докато не се
    // backfill-нат веднъж. ЕДНА страница (до 1000 ключа) на извикване, викан
    // ПОВТОРНО с връщания cursor, докато done:true.
    if (path === "/mr-episode-day-index-backfill" && request.method === "POST") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const cursor = url.searchParams.get("cursor") || undefined;
      const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "1000", 10) || 1000, 1000);
      const listResult = await env.ALERT_STATE.list({ prefix: "mrepisode:", cursor, limit: pageSize });
      let processed = 0, indexed = 0;
      const keysByDayBucket = new Map();
      for (const k of listResult.keys) {
        processed++;
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        const atMs = rec.ss ? rec.ss.received : null;
        if (!rec.id || atMs == null) continue;
        const bucketKey = mrEpisodeDayBucketKey(atMs);
        if (!keysByDayBucket.has(bucketKey)) keysByDayBucket.set(bucketKey, []);
        keysByDayBucket.get(bucketKey).push(rec.id);
        indexed++;
      }
      for (const [bucketKey, newIds] of keysByDayBucket) {
        const raw = await env.ALERT_STATE.get(bucketKey);
        let existing = raw ? JSON.parse(raw) : [];
        const existingSet = new Set(existing);
        for (const id of newIds) if (!existingSet.has(id)) { existing.push(id); existingSet.add(id); }
        if (existing.length > MR_EPISODE_DAY_INDEX_MAX_PER_DAY) existing = existing.slice(existing.length - MR_EPISODE_DAY_INDEX_MAX_PER_DAY);
        await env.ALERT_STATE.put(bucketKey, JSON.stringify(existing));
      }
      const done = !!listResult.list_complete;
      return new Response(JSON.stringify({
        processed, indexed, done, nextCursor: done ? null : listResult.cursor,
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // MR INTEGRATION - GET /mr-pool?token=TELEMETRY_TOKEN - Ф4 нуждата от
    // "активно наблюдавани/чакащи в опашката" (виж signal-scanner.html новия MR
    // таб) - mrpool е ЕДИН KV ключ (единичен JSON масив, НЕ 500-ключово
    // сканиране като /mr-episodes по-горе), затова нулева пагинация тук -
    // огледална TELEMETRY_TOKEN защита на останалите диагностични ендпойнти.
    if (path === "/mr-pool" && request.method === "GET") {
      // CORS - виж идентичния коментар при /mr-episodes по-горе.
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const pool = await loadMrPool(env);
      const active = pool.filter(m => m.active);
      const queued = pool.filter(m => !m.active);
      return new Response(JSON.stringify({
        capacity: MR_POOL_CAPACITY,
        activeCount: active.length, queuedCount: queued.length,
        active, queued,
        // LOCKED WEAK_STREAK SHADOW (2026-12-04, т.1) - виж коментара над
        // applyLockedWeakStreakShadow по-горе - чисто observability, НЕ
        // влияе на active/queued разпределението по-горе.
        lockedWeakStreakShadow: buildLockedWeakStreakShadowSummary(pool),
        // ANALYTICAL RUNNER SHADOW (2026-12-04, т.3-5) - виж коментара над
        // buildMatureRunnerShadowSummary по-горе - чисто observability.
        matureRunnerShadow: buildMatureRunnerShadowSummary(pool, Date.now()),
        // RECENT FLUSH SHADOW (2026-12-04, pattern-mining находка) - виж
        // коментара над buildRecentFlushBySymbol по-горе - чисто
        // observability, НЕ влияе на ранкинга/приоритизацията.
        recentFlushShadow: buildRecentFlushShadowSummary(pool),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // EXTREME REVERSAL ENGINE (ERE) v0.1 - диагностичен, read-only ендпойнт
    // (виж коментара над runExtremeReversalPrediction по-горе за пълния
    // дизайн/изолация). ?symbol=XXXUSDT връща само тоя запис; без параметър -
    // до 200 най-скорошни (по initial.at), за да не претовари отговора.
    if (path === "/ere-predictions" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      if (symbolFilter) {
        const record = await loadErePrediction(env, symbolFilter);
        return new Response(JSON.stringify({ count: record ? 1 : 0, records: record ? [record] : [] }),
          { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
      }
      const { keys } = await env.ALERT_STATE.list({ prefix: "erepredict:", limit: 200 });
      const raws = await fetchKeysBatched(env, keys.map(k => k.name));
      const records = [];
      for (const raw of raws) {
        if (!raw) continue;
        try { records.push(JSON.parse(raw)); } catch (e) { continue; }
      }
      records.sort((a, b) => (b.initial ? b.initial.at : 0) - (a.initial ? a.initial.at : 0));
      // outcomeSummary (т.2, 11.12 - виж коментара над buildEreOutcomePending
      // по-горе) - реюзва СЪЩИЯ вече изтеглен records масив, нулев нов KV read.
      return new Response(JSON.stringify({ count: records.length, outcomeSummary: buildEreOutcomeSummary(records), records }),
        { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // MR OUTCOME TRACKER (т.3, 11.12.2026) - диагностичен, read-only ендпойнт.
    // ?symbol= връща суровите записи за тоя символ; без параметър - обобщение
    // по хоризонт (sent/suppressed), виж buildMrOutcomeSummary по-горе.
    if (path === "/mr-outcome-diagnostics" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const { keys } = await env.ALERT_STATE.list({ prefix: "mroutcome:", limit: 200 });
      const raws = await fetchKeysBatched(env, keys.map(k => k.name));
      const records = [];
      for (const raw of raws) {
        if (!raw) continue;
        try { records.push(JSON.parse(raw)); } catch (e) { continue; }
      }
      if (symbolFilter) {
        const filtered = records.filter(r => r.symbol === symbolFilter);
        return new Response(JSON.stringify({ count: filtered.length, records: filtered }),
          { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
      }
      return new Response(JSON.stringify({ count: records.length, summary: buildMrOutcomeSummary(records) }),
        { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // MR INTERVAL SHADOW B (Вариант B, 11.12.2026) - диагностичен, read-only
    // ендпойнт. Виж коментара над computeMrShadowCheckIntervalB по-горе за
    // пълния дизайн/ограничения. ЕДИН KV ключ (нулева пагинация, виж /mr-pool/
    // /mr-shadow-rank-diagnostics за огледалния прецедент) - summary по
    // подразбиране, ?raw=1 за пълния лог+catches масив.
    if (path === "/mr-interval-shadow-diagnostics" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const state = await loadMrIntervalShadowB(env);
      if (url.searchParams.get("raw") === "1") {
        return new Response(JSON.stringify(state),
          { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
      }
      return new Response(JSON.stringify(buildMrIntervalShadowSummary(state)),
        { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // MR СИГНАЛНА ПРЕОЦЕНКА (точка 9, 11.12.2026) - диагностичен, read-only
    // ендпойнт. Виж коментара над maybeRunMrRevaluation по-горе за пълния
    // дизайн. ?id= връща суровия запис за тоя епизод; без параметър - до 200
    // най-скорошни (по startedAt) + обобщение по последен верджикт.
    if (path === "/mr-revaluation-diagnostics" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const idFilter = url.searchParams.get("id");
      if (idFilter) {
        const record = await loadMrRevaluation(env, idFilter);
        return new Response(JSON.stringify({ count: record.revaluations?.length ? 1 : 0, records: record.revaluations?.length ? [record] : [] }),
          { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
      }
      const { keys } = await env.ALERT_STATE.list({ prefix: "mrrevaluation:", limit: 200 });
      const raws = await fetchKeysBatched(env, keys.map(k => k.name));
      const records = [];
      for (const raw of raws) {
        if (!raw) continue;
        try { records.push(JSON.parse(raw)); } catch (e) { continue; }
      }
      records.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      return new Response(JSON.stringify({ count: records.length, summary: buildMrRevaluationSummary(records), records }),
        { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // MATURE RUNNER SHADOW BACKFILL (2026-12-04, еднократна поддръжка) -
    // matureRunnerShadow (виж коментара над buildMatureRunnerShadowSummary и
    // updated.everHadEntry = true по-горе) се пише само при ПЪРВОТО
    // достигане на ENTRY напред във времето - членове, вече mature ОТПРЕДИ
    // деплоя (4/8 активни слота в живата проверка, виж директивата т.3-5),
    // никога повторно не минават през matureEntry блока (ss.entry вече
    // съществува), затова polето им остава празно завинаги без този
    // еднократен backfill. mrpool е ЕДИН KV ключ (нулева пагинация, виж
    // /mr-pool по-горе) - читаме episode-а само за членове с everHadEntry,
    // ползваме РЕАЛНИЯ ss.entry.at (не now) - честно отразява кога
    // ДЕЙСТВИТЕЛНО е узрял, не момента на backfill-а.
    if (path === "/mr-pool-mature-shadow-backfill" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const now = Date.now();
      const pool = await loadMrPool(env);
      let updated = 0;
      const newPool = [];
      for (const m of pool) {
        if (m.everHadEntry && !m.matureRunnerShadow) {
          const episode = await loadMrEpisode(env, m.id);
          const wouldHaveReleasedAt = episode?.ss?.entry?.at ?? now;
          newPool.push({ ...m, matureRunnerShadow: { wouldHaveReleasedAt } });
          updated++;
        } else {
          newPool.push(m);
        }
      }
      if (updated > 0) await saveMrPool(env, newPool);
      return json({ processed: pool.length, updated });
    }

    // MR POOL DEDUP CLEANUP (2026-12-04, т.1 от директивата - еднократно
    // почистване на старите дубликати ОТПРЕДИ PR #224) - виж коментара над
    // planMrPoolDedupCleanup по-горе за избора "кой остава" (актуалност +
    // SETUP/ARMED/ENTRY прогрес + независимост на епизодите). mrpool е ЕДИН
    // KV ключ (нулева пагинация, виж /mr-pool по-горе). ?dryRun=true (по
    // подразбиране true - "преди това направи dry-run" - изрично искане
    // ?dryRun=false за реално прилагане) показва плана без да пипа пула.
    // mrepisode: записите (сигнали/резултати) НИКОГА не се трият - само
    // излизат от mrpool; mature епизоди пазят status/experimental непипнати
    // (виж poolExitedAt прецедента), pre-entry излизат с обичайния
    // status='exited'/exitReason='dedup_cleanup' (НЕ отключва REWATCH -
    // shouldEnterRewatch не разпознава тая причина).
    if (path === "/mr-pool-dedup-cleanup" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const dryRun = url.searchParams.get("dryRun") !== "false";
      const now = Date.now();
      const pool = await loadMrPool(env);
      const { toRemove, groups } = await planMrPoolDedupCleanup(env, pool);
      if (!dryRun && toRemove.length > 0) {
        const removeIds = new Set(toRemove.map(r => r.id));
        const newPool = pool.filter(m => !removeIds.has(m.id));
        await saveMrPool(env, newPool);
        for (const r of toRemove) {
          const episode = await loadMrEpisode(env, r.id);
          if (!episode) continue;
          if (episode.status === 'mature') {
            if (episode.poolExitedAt == null) {
              episode.poolExitedAt = now; episode.poolExitReason = 'dedup_cleanup';
              await saveMrEpisode(env, episode);
            }
          } else if (episode.status !== 'exited') {
            episode.status = 'exited'; episode.exitReason = 'dedup_cleanup'; episode.exitedAt = now;
            await saveMrEpisode(env, episode);
          }
        }
      }
      return json({ dryRun, poolSizeBefore: pool.length, removedCount: toRemove.length, removed: toRemove, groups });
    }

    // MR POOL ORPHAN RECOVERY (06.12, виж planMrPoolOrphanRecovery по-горе за
    // пълния контекст) - еднократна ръчна стъпка за ИСТОРИЧЕСКИТЕ жертви на
    // admission race-а (създадени преди write-ahead log фикса, затова без
    // pending запис, затова не биха се самолекували на следващия тик).
    // ?dryRun=true (по подразбиране) показва плана без да пипа пула/episode-ите.
    // ?since/?until (ms epoch) - прозорец за сканиране на mrepisode: (ден
    // индекс, виж /mr-episodes); по подразбиране последните 4 дни (над
    // MR_POOL_MAX_AGE_MS=48ч таван - достатъчно да хване всичко, което все
    // още БИ било recoverable).
    if (path === "/mr-pool-orphan-recovery" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const dryRun = url.searchParams.get("dryRun") !== "false";
      const now = Date.now();
      const until = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : now;
      const since = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : until - 4 * 24 * 3600000;
      const byRange = await loadMrEpisodesByDayRange(env, since, until);
      const pool = await loadMrPool(env);
      const livePoolIds = new Set(pool.map(m => m.id));
      const { toRecover, toExpire } = planMrPoolOrphanRecovery(byRange.records, livePoolIds, now);
      if (!dryRun) {
        if (toRecover.length) {
          const lockedSymbols = new Set();
          for (const member of pool) {
            const sigstate = await loadSymbolState(env, member.symbol, 'mrsigstate');
            if (sigstate.setup || sigstate.armed) lockedSymbols.add(member.symbol);
          }
          const { newPool } = computeMrPoolUpdate({ currentPool: pool, newCandidates: toRecover, lockedSymbols, now });
          await saveMrPoolSafely(env, pool, newPool);
        }
        for (const r of toExpire) {
          const episode = await loadMrEpisode(env, r.id);
          if (!episode || episode.status === 'mature' || episode.status === 'exited') continue;
          episode.status = 'exited'; episode.exitReason = 'max_age'; episode.exitedAt = now;
          await saveMrEpisode(env, episode);
        }
      }
      return json({
        dryRun, scanned: byRange.records.length, scannedTruncated: byRange.truncated ?? false,
        recoveredCount: toRecover.length, recovered: toRecover.map(r => ({ id: r.id, symbol: r.symbol })),
        expiredCount: toExpire.length, expired: toExpire,
      });
    }

    // MR REWATCH/RE-ARM - read-only, огледален на /mr-pool по-горе.
    if (path === "/mr-rewatch" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const list = await loadMrRewatchList(env);
      return new Response(JSON.stringify({
        capacity: MR_REWATCH_CAPACITY, count: list.length, entries: list,
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // DCA RESEARCH - РЪЧЕН изследователски калкулатор (2026-11-30, директива
    // на собственика). Read-only, не пипа никакви KV данни, никаква
    // production логика - над вече съществуващия calcDCALevels/
    // calcLiquidationPrice (виж началото на файла, вече ползван от DCA таба
    // на dashboard-а) - НЕ ги променя. Връща (1) пряко сравнение на двата
    // именувани варианта за ПЪРВОТО DCA ниво ("-40% ROI @×3" срещу "-40%
    // реално ценово движение") и (2) safety-анотираната пълна 3-нивова
    // production стълбица (applicable/R:R спрямо подаден structuralSl/primaryTp).
    if (path === "/dca-calc" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const num = (name, def = null) => { const v = url.searchParams.get(name); return v != null && v !== "" ? Number(v) : def; };
      const entryPrice = num("entryPrice"), side = (url.searchParams.get("side") || "").toLowerCase();
      const symbol = (url.searchParams.get("symbol") || "").toUpperCase().replace("USDT", "");
      const structuralSl = num("structuralSl"), primaryTp = num("primaryTp");
      if (!(entryPrice > 0) || (side !== "long" && side !== "short")) {
        return new Response(JSON.stringify({ error: "entryPrice (>0) and side (long|short) required" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const fullLadder = calcDCALevels(entryPrice, side, symbol);
      return new Response(JSON.stringify({
        input: { entryPrice, side, symbol: symbol || null, structuralSl, primaryTp },
        firstLevelVariants: buildDcaResearchVariants({ entryPrice, side, symbol, structuralSl, primaryTp }),
        fullLadder: annotateDcaLadderSafety(fullLadder, { structuralSl, primaryTp, side }),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // DCA CAPITAL RECOVERY - сравнение срещу production ladder-а (2026-11-30,
    // "твоя независима теория и аргументирано сравнение"). Read-only, не
    // пипа KV. targetBouncePct по избор (default 5%).
    if (path === "/dca-capital-recovery" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const num = (name, def = null) => { const v = url.searchParams.get(name); return v != null && v !== "" ? Number(v) : def; };
      const entryPrice = num("entryPrice"), side = (url.searchParams.get("side") || "").toLowerCase();
      const symbol = (url.searchParams.get("symbol") || "").toUpperCase().replace("USDT", "");
      const structuralSl = num("structuralSl"), targetBouncePct = num("targetBouncePct", 5);
      if (!(entryPrice > 0) || (side !== "long" && side !== "short")) {
        return new Response(JSON.stringify({ error: "entryPrice (>0) and side (long|short) required" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const comparison = compareDcaCapitalStrategies({ entryPrice, side, symbol, structuralSl, targetBouncePct });
      return new Response(JSON.stringify(comparison), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // DCA PnL-RECOVERY COMPARISON v2 - сравнителна таблица (margin 5/10,
    // LONG/SHORT, A/B1-3/C/D стратегии, recoverThroughLevel 1/2/3).
    if (path === "/dca-pnl-recovery-compare" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const num = (name, def = null) => { const v = url.searchParams.get(name); return v != null && v !== "" ? Number(v) : def; };
      const entryPrice = num("entryPrice"), side = (url.searchParams.get("side") || "").toLowerCase();
      const symbol = (url.searchParams.get("symbol") || "").toUpperCase().replace("USDT", "");
      const structuralSl = num("structuralSl");
      const baseMarginsRaw = url.searchParams.get("baseMargins");
      const baseMargins = baseMarginsRaw ? baseMarginsRaw.split(",").map(Number).filter(n => n > 0) : [5, 10];
      const bounceRaw = url.searchParams.get("targetBouncePctByLevel");
      let targetBouncePctByLevel = [5, 5, 5];
      if (bounceRaw) { try { const parsed = bounceRaw.split(",").map(Number); if (parsed.every(n => n > 0)) targetBouncePctByLevel = parsed; } catch (e) {} }
      if (!(entryPrice > 0) || (side !== "long" && side !== "short")) {
        return new Response(JSON.stringify({ error: "entryPrice (>0) and side (long|short) required" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const comparison = compareDcaPnlRecoveryStrategies({ entryPrice, side, symbol, baseMargins, structuralSl, targetBouncePctByLevel });
      return new Response(JSON.stringify(comparison), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // DCA ПОРТФЕЙЛЕН АНАЛИЗ §6 - сравнение при 1/4/6/10 позиции (margin 5/10,
    // sweep по recoveredFraction 0/0.25/0.5/0.75/1).
    if (path === "/dca-portfolio-compare" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const num = (name, def = null) => { const v = url.searchParams.get(name); return v != null && v !== "" ? Number(v) : def; };
      const entryPrice = num("entryPrice"), side = (url.searchParams.get("side") || "").toLowerCase();
      const symbol = (url.searchParams.get("symbol") || "").toUpperCase().replace("USDT", "");
      const structuralSl = num("structuralSl"), adverseLevels = num("adverseLevels", 3), totalCapitalPool = num("totalCapitalPool");
      const baseMarginsRaw = url.searchParams.get("baseMargins");
      const baseMargins = baseMarginsRaw ? baseMarginsRaw.split(",").map(Number).filter(n => n > 0) : [5, 10];
      const sizesRaw = url.searchParams.get("portfolioSizes");
      const portfolioSizes = sizesRaw ? sizesRaw.split(",").map(Number).filter(n => n > 0) : [1, 4, 6, 10];
      const bounceRaw = url.searchParams.get("targetBouncePctByLevel");
      let targetBouncePctByLevel = [5, 5, 5];
      if (bounceRaw) { try { const parsed = bounceRaw.split(",").map(Number); if (parsed.every(n => n > 0)) targetBouncePctByLevel = parsed; } catch (e) {} }
      if (!(entryPrice > 0) || (side !== "long" && side !== "short")) {
        return new Response(JSON.stringify({ error: "entryPrice (>0) and side (long|short) required" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const comparison = compareDcaPortfolioStrategies({ entryPrice, side, symbol, baseMargins, portfolioSizes, adverseLevels, structuralSl, targetBouncePctByLevel, totalCapitalPool });
      return new Response(JSON.stringify(comparison), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // DCA РЕАЛЕН ИСТОРИЧЕСКИ WALK-FORWARD ТЕСТ §7 - GET /dca-historical-
    // backtest?episodeId=... - реюзва РЕАЛНИЯ mrepisode (entry/SL) + РЕАЛНИ
    // свещи (fetchKlinesWorker), сравнява всички DCA_V2_STRATEGIES walk-
    // forward, без future lookahead.
    if (path === "/dca-historical-backtest" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const episodeId = url.searchParams.get("episodeId");
      if (!episodeId) {
        return new Response(JSON.stringify({ error: "episodeId required" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const raw = env.ALERT_STATE ? await env.ALERT_STATE.get(`mrepisode:${episodeId}`) : null;
      if (!raw) {
        return new Response(JSON.stringify({ error: `episode ${episodeId} not found` }), {
          status: 404, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const episode = JSON.parse(raw);
      if (!episode.experimental || !episode.ss?.entry) {
        return new Response(JSON.stringify({ error: `episode ${episodeId} has no mature experimental entry yet` }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const num = (name, def = null) => { const v = url.searchParams.get(name); return v != null && v !== "" ? Number(v) : def; };
      const baseMargin = num("baseMargin", 10);
      const includeCosts = url.searchParams.get("includeCosts") === "true";
      const minOrderNotionalUsd = num("minOrderNotionalUsd");
      const bounceRaw = url.searchParams.get("targetBouncePctByLevel");
      let targetBouncePctByLevel = [5, 5, 5];
      if (bounceRaw) { try { const parsed = bounceRaw.split(",").map(Number); if (parsed.every(n => n > 0)) targetBouncePctByLevel = parsed; } catch (e) {} }
      let result;
      try {
        result = await backtestDcaStrategiesOnEpisode(env, { episode, baseMargin, targetBouncePctByLevel, includeCosts, minOrderNotionalUsd });
      } catch (e) {
        return new Response(JSON.stringify({ error: "klines fetch failed", detail: String(e?.message || e) }), {
          status: 502, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      return new Response(JSON.stringify(result), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders }
      });
    }

    // TP ЛАДЕР/RUNNER - СРАВНЕНИЕ СРЕЩУ ЕДИНИЧНА TP (2026-11-30, директива на
    // собственика - "сравни новата логика срещу оригинален единичен TP при
    // ИДЕНТИЧНИ входни данни, същ общ риск, СЛЕД разходи"). Read-only, не
    // пипа KV, никаква production логика. С `episodeId` - реюзва РЕАЛНИТЕ
    // записани входни данни (entry price/direction/SL/TP варианти/costs) на
    // вече узрял MR епизод (виж /mr-episodes), вместо ръчно подадени - за
    // EUL/EVAA/FIGHT и останалите референтни случаи. Реалните свещи идват
    // СЪЩО през вече съществуващия fetchKlinesWorker (relay passthrough към
    // Binance) - НЕ фабрикувана ценова серия.
    if (path === "/tp-ladder-compare" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const num = (name) => { const v = url.searchParams.get(name); return v != null && v !== "" ? Number(v) : null; };
      const episodeId = url.searchParams.get("episodeId");
      const interval = url.searchParams.get("interval") || "15m";
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "200", 10) || 200, 500);
      let symbol, entryPrice, direction, slPrice, tpVariants, atr, costsTotalPct = 0;
      if (episodeId) {
        const raw = env.ALERT_STATE ? await env.ALERT_STATE.get(`mrepisode:${episodeId}`) : null;
        if (!raw) {
          return new Response(JSON.stringify({ error: `episode ${episodeId} not found` }), {
            status: 404, headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }
        const ep = JSON.parse(raw);
        if (!ep.experimental || !ep.ss?.entry) {
          return new Response(JSON.stringify({ error: `episode ${episodeId} has no mature experimental entry yet` }), {
            status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }
        symbol = ep.symbol;
        entryPrice = ep.ss.entry.price;
        direction = ep.ss.entry.direction;
        slPrice = ep.experimental.primarySl;
        tpVariants = ep.experimental.tpVariants || [];
        const zone = ep.experimental.entryZone;
        atr = (zone && zone.high > zone.low) ? (zone.high - zone.low) / (2 * MR_SIGNAL_ENTRY_ZONE_ATR_MULT) : 0;
        costsTotalPct = ep.experimental.costs?.totalCostPct || 0;
      } else {
        symbol = (url.searchParams.get("symbol") || "").toUpperCase();
        entryPrice = num("entryPrice");
        direction = (url.searchParams.get("direction") || "").toLowerCase();
        slPrice = num("slPrice");
        atr = num("atr") || 0;
        const tpRaw = url.searchParams.get("tpVariants");
        try { tpVariants = tpRaw ? JSON.parse(tpRaw) : []; } catch (e) { tpVariants = []; }
      }
      if (!symbol || !(entryPrice > 0) || (direction !== "long" && direction !== "short") || !(slPrice > 0)) {
        return new Response(JSON.stringify({ error: "symbol, entryPrice(>0), direction(long|short), slPrice(>0) required - directly, or via episodeId" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const klineSymbol = symbol.endsWith("USDT") ? symbol : `${symbol}USDT`;
      let candles;
      try {
        const raw = await fetchKlinesWorker(env, klineSymbol, interval, limit);
        candles = raw.map(k => [k[0], Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4])]);
      } catch (e) {
        return new Response(JSON.stringify({ error: "klines fetch failed", detail: String(e?.message || e) }), {
          status: 502, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const tpLadder = buildTpLadder({ tpVariants, entryPrice, direction, atr });
      const primaryTp = (tpVariants && tpVariants[0] && tpVariants[0].price != null) ? tpVariants[0].price : (tpLadder ? tpLadder[0].price : null);
      const single = primaryTp != null ? simulateSingleTp({ candles, entryPrice, direction, slPrice, tpPrice: primaryTp }) : null;
      const ladder = tpLadder ? simulateTpLadderRunner({ candles, entryPrice, direction, slPrice, tpLadder, atr }) : null;
      // Разходите (totalCostPct, виж buildMrExperimentalSignal) са round-trip
      // оценка за ЕДНА двойка вход/изход - прилагаме СИМЕТРИЧНО на двата
      // сценария за apples-to-apples сравнение; НЕ моделираме допълнителна
      // такса за всяко отделно частично затваряне на ладера (пренебрежимо
      // спрямо целта на сравнението - виж коментара над ендпойнта).
      const afterCosts = (pct) => (pct != null ? pct - costsTotalPct : null);
      return new Response(JSON.stringify({
        input: { symbol, entryPrice, direction, slPrice, atr, primaryTp, costsTotalPct, candlesUsed: candles.length, episodeId: episodeId || null },
        tpLadder,
        single: single ? { ...single, realizedPctAfterCosts: afterCosts(single.realizedPct) } : null,
        ladder: ladder ? { ...ladder, realizedPctAfterCosts: afterCosts(ladder.realizedPct) } : null,
        improvement: (single?.realizedPct != null && ladder?.realizedPct != null) ? {
          rawPctDelta: ladder.realizedPct - single.realizedPct,
          afterCostsPctDelta: afterCosts(ladder.realizedPct) - afterCosts(single.realizedPct),
        } : null,
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // §8 - SL ПОЛИТИКА СЛЕД ЧАСТИЧНО ЗАТВАРЯНЕ - СРАВНЕНИЕ (2026-11-30, STO
    // референтен случай). Огледално на /tp-ladder-compare по-горе -
    // episodeId реюзва РЕАЛНИЯ запис, или ръчни параметри; реални свещи през
    // fetchKlinesWorker.
    if (path === "/tp-sl-policy-compare" && request.method === "GET") {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const num = (name, def = null) => { const v = url.searchParams.get(name); return v != null && v !== "" ? Number(v) : def; };
      const episodeId = url.searchParams.get("episodeId");
      const interval = url.searchParams.get("interval") || "15m";
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "200", 10) || 200, 500);
      const protectionFloorPct = num("protectionFloorPct", 0);
      let symbol, entryPrice, direction, slPrice, tpVariants, atr;
      if (episodeId) {
        const raw = env.ALERT_STATE ? await env.ALERT_STATE.get(`mrepisode:${episodeId}`) : null;
        if (!raw) {
          return new Response(JSON.stringify({ error: `episode ${episodeId} not found` }), {
            status: 404, headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }
        const ep = JSON.parse(raw);
        if (!ep.experimental || !ep.ss?.entry) {
          return new Response(JSON.stringify({ error: `episode ${episodeId} has no mature experimental entry yet` }), {
            status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }
        symbol = ep.symbol;
        entryPrice = ep.ss.entry.price;
        direction = ep.ss.entry.direction;
        slPrice = ep.experimental.primarySl;
        tpVariants = ep.experimental.tpVariants || [];
        const zone = ep.experimental.entryZone;
        atr = (zone && zone.high > zone.low) ? (zone.high - zone.low) / (2 * MR_SIGNAL_ENTRY_ZONE_ATR_MULT) : 0;
      } else {
        symbol = (url.searchParams.get("symbol") || "").toUpperCase();
        entryPrice = num("entryPrice");
        direction = (url.searchParams.get("direction") || "").toLowerCase();
        slPrice = num("slPrice");
        atr = num("atr") || 0;
        const tpRaw = url.searchParams.get("tpVariants");
        try { tpVariants = tpRaw ? JSON.parse(tpRaw) : []; } catch (e) { tpVariants = []; }
      }
      if (!symbol || !(entryPrice > 0) || (direction !== "long" && direction !== "short") || !(slPrice > 0)) {
        return new Response(JSON.stringify({ error: "symbol, entryPrice(>0), direction(long|short), slPrice(>0) required - directly, or via episodeId" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const klineSymbol = symbol.endsWith("USDT") ? symbol : `${symbol}USDT`;
      let candles;
      try {
        const raw = await fetchKlinesWorker(env, klineSymbol, interval, limit);
        candles = raw.map(k => [k[0], Number(k[1]), Number(k[2]), Number(k[3]), Number(k[4])]);
      } catch (e) {
        return new Response(JSON.stringify({ error: "klines fetch failed", detail: String(e?.message || e) }), {
          status: 502, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const tpLadder = buildTpLadder({ tpVariants, entryPrice, direction, atr });
      if (!tpLadder) {
        return new Response(JSON.stringify({ error: "could not build a TP ladder from the given tpVariants/atr" }), {
          status: 400, headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
      const comparison = compareSlPoliciesAfterPartialClose({ candles, entryPrice, direction, slPrice, tpLadder, atr, protectionFloorPct });
      return new Response(JSON.stringify({
        ...comparison, symbol, candlesUsed: candles.length, episodeId: episodeId || null, tpLadder,
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders } });
    }

    // MR INTEGRATION - POST /test-telegram?token=TELEMETRY_TOKEN - еднократна
    // диагностика на TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID конфигурацията
    // (собственикът поиска, 30.11, след "chat not found" при ръчен тест) -
    // вика РЕАЛНИЯ sendTelegram с вече конфигурираните secrets, БЕЗ да ги
    // разкрива никъде - връща само sendTelegram-ия {ok, status, body/error}.
    if (path === "/test-telegram" && request.method === "POST") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      const result = await sendTelegram(env, '🧪 Тестово съобщение от Signal-scanner (/test-telegram) - ако виждаш това, Telegram каналът работи коректно.');
      return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
    }

    if (path === "/tv-alert" && (request.method === "POST" || request.method === "GET")) {
      const suppliedToken = (url.searchParams.get("token") || "").trim();
      const expectedToken = (env.TV_ALERT_TOKEN || "").trim();
      const expectedTokenPrev = (env.TV_ALERT_TOKEN_PREV || "").trim();
      // fail-closed: ако TV_ALERT_TOKEN secret-ът липсва, expectedToken е "" и
      // старата проверка `expectedToken && ...` се прескачаше изцяло, пускайки
      // всякакви заявки без токен. Сега липсващ secret също отказва достъп.
      if (!isValidTvAlertToken(suppliedToken, expectedToken, expectedTokenPrev)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" }
        });
      }
      // GET - за ръчно тестване директно от адресната лента на браузъра (query params
      // вместо JSON тяло). Реалният TradingView webhook винаги праща POST с JSON.
      let payload;
      if (request.method === "GET") {
        payload = Object.fromEntries(url.searchParams.entries());
      } else {
        try {
          payload = JSON.parse(await request.text());
        } catch (e) {
          return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
            status: 400,
            headers: { "Content-Type": "application/json" }
          });
        }
      }
      const val = (v, digits) => v == null ? "?" : (digits != null ? Number(v).toFixed(digits) : v);
      const text = `🔭 ALT CYCLE RADAR\nФаза: ${payload.phase || "?"}\nScore: ${val(payload.score, 1)}/100\n\n`
        + `BTC.D: ${val(payload.btcD, 2)}%\nALT/BTC: ${val(payload.altBtc, 4)}\n`
        + `Breadth 30/60/90: ${val(payload.breadth30, 0)}/${val(payload.breadth60, 0)}/${val(payload.breadth90, 0)}\n\n`
        + `Дата: ${payload.time || "?"}`;
      const cmResult = await sendWhatsApp(env, text);
      return new Response(JSON.stringify({ ok: true, callmebot: cmResult }), { headers: { "Content-Type": "application/json" } });
    }

    // CME GAP TRACKER webhook - огледално на /tv-alert по-горе (СЪЩИЯ
    // TV_ALERT_TOKEN, не е нужен нов secret), но тялото е PLAIN TEXT (3 реда),
    // не JSON - виж parseCmeGapAlertText/processCmeGapWebhook по-горе за
    // пълния формат и KV wiring-а.
    if (path === "/tv-cme-gap" && (request.method === "POST" || request.method === "GET")) {
      const suppliedToken = (url.searchParams.get("token") || "").trim();
      const expectedToken = (env.TV_ALERT_TOKEN || "").trim();
      const expectedTokenPrev = (env.TV_ALERT_TOKEN_PREV || "").trim();
      if (!isValidTvAlertToken(suppliedToken, expectedToken, expectedTokenPrev)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" }
        });
      }
      // GET - за ръчно тестване (?text=<url-encoded 3-редов текст>), огледално
      // на /tv-alert GET-а по-горе. Реалният TradingView webhook винаги праща POST.
      const rawText = request.method === "GET" ? (url.searchParams.get("text") || "") : await request.text();
      const result = await processCmeGapWebhook(env, rawText);
      if (!result.ok) {
        return new Response(JSON.stringify({ error: "Invalid alert text" }), {
          status: 400,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ ok: true, callmebot: result.callmebot }), { headers: { "Content-Type": "application/json" } });
    }

    // ENTRY ENGINE TELEMETRY - read-only debug ендпойнт (виж buildTelemetrySummary
    // по-горе). Fail-closed token auth (TELEMETRY_TOKEN secret), огледално на
    // /tv-alert по-горе. Чисто READ - никакво управление/промяна на прагове,
    // само извличане на вече натрупаните telemetry: KV записи за анализ.
    // COINGLASS LIQUIDATION DIAGNOSTICS - read-only (KV `liqdiag:`), + ръчна
    // проба за ЕДИН символ от WATCHLIST. Същата TELEMETRY_TOKEN защита.
    // API ключът никога не се връща.
    if ((path === "/liq-diagnostics" || path === "/liq-diagnostics/probe") && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      const watch = WATCHLIST.map(w => w.symbol);
      const symbolParam = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      if (symbolParam && !watch.includes(symbolParam)) return json({ error: "symbol not in WATCHLIST" }, 400);
      if (path === "/liq-diagnostics/probe") {
        if (!symbolParam) return json({ error: "symbol required" }, 400);
        if ((url.searchParams.get("source") || "").trim().toLowerCase() === "relay") {
          const { orders, ...rest } = await fetchLiquidationOrdersRelayDiag(env, symbolParam);
          return json({ symbol: symbolParam, source: "relay", ...rest, sample: orders.slice(0, 3) });
        }
        const coinParam = (url.searchParams.get("coin") || "").trim().toUpperCase();
        if (coinParam && !/^[A-Z0-9]{1,20}$/.test(coinParam)) return json({ error: "invalid coin" }, 400);
        return json(await runLiqDiagProbe(env, symbolParam, { coinOverride: coinParam || null }));
      }
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const symbols = symbolParam ? [symbolParam] : watch;
      const entries = await Promise.all(symbols.map(async symbol => ({ symbol, diag: await loadLiqDiagState(env, symbol) })));
      const summary = buildLiqDiagSummary(entries);
      summary.enabled = isLiqDiagEnabled(env);
      summary.source = getLiqDiagSource(env);
      if (url.searchParams.get("full") === "1") summary.raw = Object.fromEntries(entries.map(e => [e.symbol, e.diag]));
      return json(summary);
    }
    // MEXC ДИАГНОСТИКА (т.3, 2026-11-26) - read-only, token-gated като
    // /liq-diagnostics. Виж runMexcDiagProbe по-горе - само 2 леки, публични
    // ticker заявки (без търговски API ключ), БЕЗ KV запис/cron връзка.
    if (path === "/mexc-diag" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      return json(await runMexcDiagProbe());
    }

    // MEXC SYMBOL CHECK (2026-12-06, 1000SATS SHORT казус - "всички основни
    // нива изписани като 0.000007, контрактът не беше открит в MEXC") -
    // /mexc-diag по-горе е HARDCODED на BTCUSDT, нямаше начин да проверим
    // ПРОИЗВОЛЕН символ живо. Reuse-ва ТОЧНО същите, вече потвърдени работещи
    // функции (fetchMexcFuturesKlinesRaw/fetchMexcSpotKlinesRaw), но връща
    // ДЕТАЙЛИ и за двете (не само първия успешен като fetchMexcLivePrice) -
    // за да видим ИМЕННО дали futures контракта за символа съществува, с
    // каква действителна цена/мащаб, или грешката (напр. "символ не
    // съществува" vs "грешен формат"). Без token - fail-closed, огледално на
    // /mexc-diag. Нулев recurring разход - само при явна GET заявка.
    if (path === "/mexc-symbol-check" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      if (!symbol) return json({ error: "missing symbol" }, 400);
      const probe = async (label, fn) => {
        try {
          const klines = await fn(symbol, '5m', 2);
          const last = Array.isArray(klines) && klines.length ? klines[klines.length - 1] : null;
          return { label, ok: true, candleCount: Array.isArray(klines) ? klines.length : 0, lastCandle: last };
        } catch (e) {
          return { label, ok: false, error: String((e && e.message) || e) };
        }
      };
      const [futures, spot] = await Promise.all([
        probe('mexc_futures', fetchMexcFuturesKlinesRaw),
        probe('mexc_spot', fetchMexcSpotKlinesRaw),
      ]);
      const livePrice = await fetchMexcLivePrice(symbol);
      return json({ symbol, mexcFuturesSymbol: toMexcFuturesSymbol(symbol), futures, spot, fetchMexcLivePriceResult: livePrice, formatPriceSample: formatPrice(livePrice?.price ?? null) });
    }

    // EXTERNAL SOURCE REACHABILITY (2026-12-06, собственикът предложи ETF
    // (farside.co.uk)/CryptoQuant за on-chain данни) - sandbox средата на
    // тая conversation НЯМА достъп до farside.co.uk/cryptoquant.com
    // (отделен network allowlist, виж discussion-а - същия случай като
    // api.mexc.com по-рано), което казва нищо за Worker-а самия (различна
    // мрежа изцяло). Reuse на fetchMexcDiagEndpoint (напълно generic - НЕ
    // MEXC-специфична логика вътре) - фиксиран allowlist от хостове (НЕ
    // произволен URL - избягва да стане общ open-fetch proxy), само GET,
    // read-only, нулев KV/recurring разход.
    const EXTERNAL_SOURCE_DIAG_URLS = {
      farside_etf: 'https://farside.co.uk/bitcoin-etf-flow-all-data/',
      cryptoquant_apis: 'https://www.cryptoquant.com/apis',
      binance_spot_ticker: 'https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT',
      binance_spot_klines: 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&limit=2',
    };
    if (path === "/external-source-check" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      const results = await Promise.all(
        Object.entries(EXTERNAL_SOURCE_DIAG_URLS).map(([label, u]) => fetchMexcDiagEndpoint(u, label))
      );
      return json({ at: Date.now(), results });
    }

    // RELAY LIVE DIAGNOSTIC (2026-12-05, собственикът поиска живо потвърждение
    // след разширяването на DO relay-я с /spot-ticker и /spot-klines - "провери
    // след деплоя както новите spot endpoints, така и досегашните futures
    // endpoints"). Reuse на fetchMexcDiagEndpoint (напълно generic). Token-ът
    // за самия relay (RELAY_TOKEN) НИКОГА не се echo-ва в отговора - url полето
    // се редактира преди връщане, за да не изтече тайната в API отговора.
    if (path === "/relay-diag" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.RELAY_URL || !env.RELAY_TOKEN) return json({ error: "relay not configured" }, 500);
      const symbol = (url.searchParams.get("symbol") || "BTCUSDT").trim().toUpperCase();
      const relayToken = encodeURIComponent(env.RELAY_TOKEN);
      const RELAY_DIAG_PATHS = {
        futures_klines: `/klines?symbol=${symbol}&interval=5m&limit=2&token=${relayToken}`,
        futures_ticker: `/ticker?symbol=${symbol}&token=${relayToken}`,
        futures_ticker24hr: `/ticker24hr?symbol=${symbol}&token=${relayToken}`,
        futures_funding: `/funding?symbol=${symbol}&token=${relayToken}`,
        futures_longshort: `/longshort?symbol=${symbol}&period=1h&token=${relayToken}`,
        futures_openinterest: `/openinterest?symbol=${symbol}&period=5m&limit=2&token=${relayToken}`,
        futures_takerlongshort: `/takerlongshort?symbol=${symbol}&period=5m&limit=2&token=${relayToken}`,
        futures_depth: `/depth?symbol=${symbol}&limit=5&token=${relayToken}`,
        spot_ticker: `/spot-ticker?symbol=${symbol}&token=${relayToken}`,
        spot_klines: `/spot-klines?symbol=${symbol}&interval=5m&limit=2&token=${relayToken}`,
      };
      const results = await Promise.all(
        Object.entries(RELAY_DIAG_PATHS).map(([label, p]) => fetchMexcDiagEndpoint(`${env.RELAY_URL}${p}`, label))
      );
      const redacted = results.map(r => ({ ...r, url: r.url.replace(/token=[^&]+/, 'token=***') }));
      return json({ at: Date.now(), symbol, results: redacted });
    }
    // SPARK STATE (2026-12-05, т.1 от директивата - "NEW/STRENGTHENING/
    // WEAKENING/UNCHANGED/смяна на посоката, часът да е на самата промяна")
    // - read-only, излага вече пазения per-символ state.spark (key/prevKey/at,
    // виж markSparkFired по-горе) за целия watchlist (или подаден списък) -
    // нулева нова логика/мрежов разход, само видимост на вече съществуващ
    // KV запис. SPARK табът (signal-scanner.html) го чете ЕДНОКРАТНО отгоре
    // на собственото си клиентско пресмятане, за да изведе категорията на
    // промяната с точния час, вместо часа на презареждането на страницата.
    if (path === "/spark-state" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      const symbolsParam = url.searchParams.get("symbols");
      const symbols = symbolsParam
        ? symbolsParam.split(",").map(s => s.trim().toUpperCase()).filter(Boolean)
        : WATCHLIST.map(w => w.symbol);
      const results = await Promise.all(symbols.map(async (symbol) => {
        const state = await loadSymbolState(env, symbol);
        return { symbol, spark: state.spark ?? null };
      }));
      return json({ at: Date.now(), results });
    }
    // MR SHADOW RANK (2026-12-05, т.1-2 от директивата - "вариант F само в
    // shadow режим... записваме само различията") - read-only инспекция на
    // mrShadowRank (виж computeMrPoolShadowDiff/runMrPoolShadowRank по-горе).
    // НЕ пипа mrpool/mrepisode/mrsigstate - чисто диагностичен прочит.
    if (path === "/mr-shadow-rank" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      const state = await loadMrShadowRank(env);
      const summary = {};
      for (const [key, v] of Object.entries(state.variants || {})) {
        summary[key] = { uniqueGained: (v.everGainedIds || []).length, uniqueLost: (v.everLostIds || []).length };
      }
      return json({ at: Date.now(), summary, variants: state.variants, log: state.log });
    }
    // CHRONOLOGICAL INDEX BACKFILL-И (2026-12-03, еднократна поддръжка) -
    // аналогично на /mr-episode-index-backfill и /tag-outcome-type-index-
    // backfill: append-ът на новия хронологичен индекс важи само за НОВИ
    // rotation:/clusterevent: записи напред във времето - съществуващите
    // остават извън него, докато не се backfill-нат веднъж. ЕДНА страница
    // (до 1000 ключа) на извикване, викан ПОВТОРНО с връщания cursor, докато
    // done:true. Еднократна поддръжка, НЕ е закачена към scheduled(). За
    // разлика от tag-outcome backfill-а, тук индексът е ЕДИН глобален (не по
    // тип) - събираме ключовете в паметта и правим ЕДНО get+put общо на
    // страница (не per-record), избягва subrequest fan-out бъга от PR #213.
    if (path === "/rotation-event-index-backfill" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const cursor = url.searchParams.get("cursor") || undefined;
      const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "1000", 10) || 1000, 1000);
      const listResult = await env.ALERT_STATE.list({ prefix: "rotation:", cursor, limit: pageSize });
      const recordKeys = listResult.keys.map(k => k.name).filter(name => name.split(":").length >= 3);
      const processed = listResult.keys.length;
      const raw = await env.ALERT_STATE.get(ROTATION_EVENT_INDEX_KEY);
      let existing = raw ? JSON.parse(raw) : [];
      const existingSet = new Set(existing);
      let indexed = 0;
      for (const k of recordKeys) {
        if (!existingSet.has(k)) { existing.push(k); existingSet.add(k); indexed++; }
      }
      if (existing.length > ROTATION_EVENT_INDEX_MAX) existing = existing.slice(existing.length - ROTATION_EVENT_INDEX_MAX);
      await env.ALERT_STATE.put(ROTATION_EVENT_INDEX_KEY, JSON.stringify(existing));
      const done = !!listResult.list_complete;
      return json({ processed, indexed, done, nextCursor: done ? null : listResult.cursor });
    }
    if (path === "/cluster-event-index-backfill" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const cursor = url.searchParams.get("cursor") || undefined;
      const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "1000", 10) || 1000, 1000);
      const listResult = await env.ALERT_STATE.list({ prefix: CLUSTER_EVENT_KV_PREFIX, cursor, limit: pageSize });
      const processed = listResult.keys.length;
      const raw = await env.ALERT_STATE.get(CLUSTER_EVENT_INDEX_KEY);
      let existing = raw ? JSON.parse(raw) : [];
      const existingSet = new Set(existing);
      let indexed = 0;
      for (const k of listResult.keys) {
        if (!existingSet.has(k.name)) { existing.push(k.name); existingSet.add(k.name); indexed++; }
      }
      if (existing.length > CLUSTER_EVENT_INDEX_MAX) existing = existing.slice(existing.length - CLUSTER_EVENT_INDEX_MAX);
      await env.ALERT_STATE.put(CLUSTER_EVENT_INDEX_KEY, JSON.stringify(existing));
      const done = !!listResult.list_complete;
      return json({ processed, indexed, done, nextCursor: done ? null : listResult.cursor });
    }
    // ROTATION TRACKER diagnostics - read-only, token-gated като /liq-diagnostics.
    // Показва текущо активните монети в динамичната dashboard листа + вече
    // финализирани ротационни записи (влязла/излязла/резултат).
    if (path === "/rotation-diagnostics" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const rawActive = await env.ALERT_STATE.get(ROTATION_STATE_KEY);
      const active = rawActive ? JSON.parse(rawActive) : {};
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "200", 10) || 200, 1000);
      // CHRONOLOGICAL INDEX FIX (2026-12-03) - виж ROTATION_EVENT_INDEX_KEY
      // по-горе. Старият `listKvKeysWithTruncation(..., "rotation:", 500)`
      // сортираше лексикографски по символ, не по време - "последните 500"
      // не бяха действително последните. Индексът е append-ordered по
      // истинско време на изход, truncated вече честно отразява READ-CAP-а
      // (ROTATION_EVENT_READ_MAX), не произволен лексикографски срез.
      const { records, truncated: listTruncated } = await loadRotationEventsFromIndex(env);
      records.sort((a, b) => b.exitedAt - a.exitedAt);
      return json({
        activeCount: Object.keys(active).length,
        active,
        exitedCount: records.length,
        truncated: listTruncated || records.length > limit,
        exited: records.slice(0, limit),
      });
    }
    // LIQUIDATION CLUSTER OUTCOME TRACKER diagnostics - read-only,
    // token-gated като /rotation-diagnostics. Показва за даден символ (или за
    // всички от WATCHLIST) текущо отворените слота (clustertrack:<symbol>) +
    // вече финализирани lifecycle записи (clusterevent:*) - за собствена
    // проверка на данните, виж discussion-а "клъстер срещу контролна група".
    if (path === "/cluster-diagnostics" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const symbolParam = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      const symbols = symbolParam ? [symbolParam] : WATCHLIST.map(p => p.symbol);
      const trackedEntries = await Promise.all(symbols.map(async symbol => {
        const raw = await env.ALERT_STATE.get(clusterTrackKey(symbol));
        return { symbol, state: raw ? JSON.parse(raw) : null };
      }));
      const openCount = trackedEntries.reduce((n, e) => n + Object.values(e.state?.slots || {}).filter(Boolean).length, 0);
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "200", 10) || 200, 1000);
      // CHRONOLOGICAL INDEX FIX (2026-12-03) - виж CLUSTER_EVENT_INDEX_KEY
      // по-горе. Старото `clusterevent:{symbol}:...` сортира по символ, не
      // по closedAt - "последните 500" лексикографски не бяха действително
      // последните (потвърдено: 6467+ реални записа, виж по-ранния коментар
      // от 24.11.2026). Индексът пази истинска хронология на запис.
      const { records, truncated: listTruncated } = await loadClusterEventsFromIndex(env);
      records.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
      return json({
        openCount,
        tracked: Object.fromEntries(trackedEntries.map(e => [e.symbol, e.state])),
        closedCount: records.length,
        truncated: listTruncated || records.length > limit,
        closed: records.slice(0, limit),
      });
    }
    // CME GAP TRACKER diagnostics - read-only, token-gated като /cluster-diagnostics.
    // Показва текущо отворените гапове (BTC/ETH, ако изобщо има) + вече
    // финализираните (filled/superseded) записи.
    if (path === "/cme-gap-diagnostics" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const openEntries = await Promise.all(['BTC', 'ETH'].map(async symbol => {
        const raw = await env.ALERT_STATE.get(cmeGapOpenKey(symbol));
        return [symbol, raw ? JSON.parse(raw) : null];
      }));
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "200", 10) || 200, 1000);
      // PAGINATION FIX (2026-11-25) - виж listKvKeysWithTruncation по-горе,
      // същия клас поправка като /cluster-diagnostics//tag-outcome-diagnostics
      // (CME гаповете са рядко събитие, малко вероятно да надхвърлят 1000, но
      // поправяме за консистентност - без риск, евтино).
      // SUBREQUEST LIMIT HOTFIX (2026-11-25) - 500 вместо 2000, виж
      // коментара в /cluster-diagnostics по-горе (всеки .get() = 1 Worker
      // subrequest, Cloudflare капва ~1000/invocation).
      const MAX_KEYS_SCANNED = 500;
      const { keys, truncated: listTruncated } = await listKvKeysWithTruncation(env.ALERT_STATE, CME_GAP_EVENT_KV_PREFIX, MAX_KEYS_SCANNED);
      const records = (await Promise.all(keys.map(k => env.ALERT_STATE.get(k.name)))).filter(Boolean).map(r => JSON.parse(r));
      records.sort((a, b) => (b.filledAt || 0) - (a.filledAt || 0));
      return json({
        open: Object.fromEntries(openEntries),
        closedCount: records.length,
        truncated: listTruncated || records.length > limit,
        closed: records.slice(0, limit),
      });
    }
    // SIGNAL TAG OUTCOME TRACKER diagnostics - read-only, token-gated като
    // /cme-gap-diagnostics. Показва записите от buildTagOutcomeRecord
    // (tagoutcome: KV prefix) + агрегирания buildTagOutcomeSummary (виж
    // discussion-а "FLUSH/DUMP SQUEEZE - две фази или противоречие").
    // Опционален ?type= филтър (напр. flush) за по-малки отговори.
    if (path === "/tag-outcome-diagnostics" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const typeParam = (url.searchParams.get("type") || "").trim();
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "2000", 10) || 2000, 5000);
      // TYPE INDEX FIX (2026-12-03) - виж appendTagOutcomeTypeIndex/
      // loadTagOutcomeRecordsByType по-горе (същия клас поправка като
      // mrsymidx/appendMrEpisodeSymbolIndex за /mr-episodes). С ?type= вече
      // ползваме директния индекс - винаги ПЪЛНИЯТ набор за този type,
      // truncated честно отразява READ-CAP-а (TAG_OUTCOME_TYPE_READ_MAX,
      // виж коментара там) - при под 2000 записа за дадения type (на
      // практика всички освен mmX25/impulseAtr в момента) е false. БЕЗ
      // ?type= поведението остава непипнато (същия "list everything"
      // tradeoff, приет вече за /mr-episodes no-filter клона) - виж старите
      // коментари по-долу за историята на MAX_KEYS_SCANNED=500.
      // PAGINATED HISTORICAL EXPORT (2026-12-04) - т.5 от декемврийската
      // директива: "довърши пагинирания исторически експорт". TAG_OUTCOME_TYPE_
      // READ_MAX=2000 по-горе капва нормалната диагностична четене на последните
      // 2000 - за пълен исторически износ (mmX25/impulseAtr имат хиляди записи)
      // клиентът подава ?pageSize= -> отделен клон, преизползва ВЕЧЕ заредения
      // allKeys масив (един .get() на самия индекс) за O(1) слайсване на
      // страници вместо да препрочита целия набор при всяка страница. cursor е
      // прост числов offset от най-новия край (индексът расте хронологично,
      // append на края) - детерминиран, без KV list() cursor усложнения.
      if (typeParam && url.searchParams.has("pageSize")) {
        const pageSize = Math.min(Math.max(parseInt(url.searchParams.get("pageSize"), 10) || 500, 1), 2000);
        const offset = Math.max(parseInt(url.searchParams.get("cursor") || "0", 10) || 0, 0);
        const idxRaw = await env.ALERT_STATE.get(tagOutcomeTypeIndexKey(typeParam));
        const allKeys = idxRaw ? JSON.parse(idxRaw) : [];
        const totalIndexed = allKeys.length;
        const endFromEnd = Math.min(offset + pageSize, totalIndexed);
        const sliceStart = Math.max(totalIndexed - endFromEnd, 0);
        const sliceEnd = Math.max(totalIndexed - offset, 0);
        const pageKeys = allKeys.slice(sliceStart, sliceEnd).reverse(); // най-новите първи в страницата
        const raws = await fetchKeysBatched(env, pageKeys);
        const pageRecords = [];
        for (const r of raws) {
          if (!r) continue;
          try { pageRecords.push(JSON.parse(r)); } catch (e) { /* damaged record - skip */ }
        }
        const done = endFromEnd >= totalIndexed;
        return json({
          count: pageRecords.length,
          totalIndexed,
          done,
          nextCursor: done ? null : String(endFromEnd),
          records: pageRecords,
        });
      }
      let records, listTruncated;
      if (typeParam) {
        const byType = await loadTagOutcomeRecordsByType(env, typeParam);
        records = byType.records;
        listTruncated = byType.truncated;
      } else {
        // PAGINATION FIX (2026-11-25) - виж listKvKeysWithTruncation по-горе -
        // единична list({prefix}) заявка спира мълчаливо при 1000 ключа (KV
        // лимит на страница), в лексикографски, НЕ хронологичен ред. Потвърдено
        // с реални данни: 2118 действителни tagoutcome: записа срещу само 1000
        // видими преди тази поправка (виж седмичния преглед, 22.11.2026) -
        // buildTagOutcomeSummary по-долу вече реално смята от ПЪЛНИЯ набор, не
        // от произволна лексикографска част от него.
        // SUBREQUEST LIMIT HOTFIX (2026-11-25) - 500 вместо 10000, виж
        // коментара в /cluster-diagnostics по-горе - 2118 едновременни .get()
        // извиквания също биха надхвърлили Cloudflare subrequest лимита.
        const MAX_KEYS_SCANNED = 500;
        const { keys, truncated } = await listKvKeysWithTruncation(env.ALERT_STATE, "tagoutcome:", MAX_KEYS_SCANNED);
        records = (await Promise.all(keys.map(k => env.ALERT_STATE.get(k.name)))).filter(Boolean).map(r => JSON.parse(r));
        listTruncated = truncated;
      }
      records.sort((a, b) => (b.at || 0) - (a.at || 0));
      return json({
        count: records.length,
        truncated: listTruncated || records.length > limit,
        summary: buildTagOutcomeSummary(records),
        records: records.slice(0, limit),
      });
    }
    // TYPE INDEX BACKFILL (2026-12-03, еднократна поддръжка) - аналогично на
    // /mr-episode-index-backfill по-долу: `appendTagOutcomeTypeIndex` пише
    // само за НОВИ tagoutcome: записи напред във времето - съществуващите
    // 2118+ записи отпреди фикса остават извън индекса, докато не се
    // backfill-нат веднъж. ЕДНА страница (до 1000 ключа) на извикване,
    // викан ПОВТОРНО с връщания cursor, докато done:true. Еднократна
    // поддръжка, НЕ е закачена към scheduled().
    if (path === "/tag-outcome-type-index-backfill" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      // SUBREQUEST FAN-OUT FIX (2026-12-03, открито при живо изпълнение -
      // error code 1101) - извикване на appendTagOutcomeTypeIndex ПО ЗАПИС
      // прави собствен get+put на СПОДЕЛЕН индекс (напр. 'flush') за ВСЕКИ
      // от стотиците записи от същия тип в страницата - пренаписва целия
      // растящ масив всеки път, вместо веднъж накрая. Събираме ключовете по
      // тип в паметта, после ЕДНО get+put на тип общо за цялата страница
      // (най-много 12 типа - TAG_OUTCOME_TRACKED_TYPES).
      const cursor = url.searchParams.get("cursor") || undefined;
      const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "1000", 10) || 1000, 1000);
      const listResult = await env.ALERT_STATE.list({ prefix: "tagoutcome:", cursor, limit: pageSize });
      let processed = 0, indexed = 0;
      const keysByType = new Map();
      for (const k of listResult.keys) {
        processed++;
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        if (!rec.type) continue;
        if (!keysByType.has(rec.type)) keysByType.set(rec.type, []);
        keysByType.get(rec.type).push(k.name);
        indexed++;
      }
      for (const [type, newKeys] of keysByType) {
        const idxKey = tagOutcomeTypeIndexKey(type);
        const raw = await env.ALERT_STATE.get(idxKey);
        let existing = raw ? JSON.parse(raw) : [];
        const existingSet = new Set(existing);
        for (const k of newKeys) if (!existingSet.has(k)) { existing.push(k); existingSet.add(k); }
        if (existing.length > TAG_OUTCOME_TYPE_INDEX_MAX) existing = existing.slice(existing.length - TAG_OUTCOME_TYPE_INDEX_MAX);
        await env.ALERT_STATE.put(idxKey, JSON.stringify(existing));
      }
      const done = !!listResult.list_complete;
      return json({ processed, indexed, done, nextCursor: done ? null : listResult.cursor });
    }
    // TREND BALANCE OBSERVATION TRACKER - записващ endpoint (виж
    // buildTrendObservationRecord по-горе, discussion-а "EVAA"). Нарочно БЕЗ
    // таен token (публичен клиентски JS не може да го скрие - виж CoinGlass/
    // football прецедента по-горе) - защитата е валидация+rate limit+dedup.
    // Грешка тук НЕ трябва да пипа основното сканиране никога - изцяло
    // самостоятелен handler, извикван само от signal-scanner.html, никога от
    // scanSymbolSignals/scheduled().
    // CORS (PR #170 review) - signal-scanner.html е на gabas82.github.io,
    // друг origin от Worker-а, и праща Content-Type: application/json ->
    // браузърът винаги прави OPTIONS preflight преди истинския POST. Без
    // двете по-долу (OPTIONS handler + заглавие на самия POST отговор)
    // заявката би била блокирана тихо от браузъра, независимо че unit
    // тестовете (fetch() директно, без браузърния CORS слой) минават чисто.
    if (path === "/trend-observation" && request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }
    if (path === "/trend-observation" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      let payload;
      try { payload = await request.json(); } catch (e) { return json({ error: "Invalid JSON" }, 400); }
      if (!isValidTrendObservationPayload(payload)) return json({ error: "Invalid payload" }, 400);
      const ip = request.headers.get("CF-Connecting-IP") || "";
      const rateOk = await checkTrendObservationRateLimit(env, ip);
      if (!rateOk) return json({ error: "Rate limit exceeded" }, 429);
      const now = Date.now();
      if (await isTrendObservationDuplicate(env, payload.symbol, now)) return json({ ok: true, deduped: true });
      const direction = payload.longSharePct >= 50 ? 'long' : 'short';
      const record = buildTrendObservationRecord({ ...payload, at: now, direction });
      const key = `trendobs:${payload.symbol}:${now}`;
      await env.ALERT_STATE.put(key, JSON.stringify(record));
      await env.ALERT_STATE.put(`trendobslast:${payload.symbol}`, String(now), { expirationTtl: 86400 });
      const state = await loadSymbolState(env, payload.symbol);
      if (!state.pendingTrendObservations) state.pendingTrendObservations = [];
      state.pendingTrendObservations.push({
        key, horizons: buildPendingOutcomeHorizons(now), entryPrice: payload.price, direction, entryAt: now,
        trendTargetPrice: payload.trendTargetPrice ?? null, trendTargetDirection: payload.trendTargetDirection ?? null,
        historicalPocPrice: payload.historicalPocPrice ?? null, historicalPocDirection: payload.historicalPocDirection ?? null,
        trendTargetHit: false, trendTargetHitAt: null, historicalPocHit: false, historicalPocHitAt: null,
      });
      await saveSymbolState(env, payload.symbol, state);
      return json({ ok: true });
    }
    // TREND BALANCE OBSERVATION TRACKER diagnostics - read-only, token-gated
    // като /tag-outcome-diagnostics. summary смята СЕ от пълния (непресят)
    // набор записи, дори когато ?limit= връща по-малка извадка от records.
    // PR #170 review, т.4 - listKvKeysWithTruncation (вече ползван от
    // /telemetry и /tc-lifecycle, виж бележката при функцията) вместо еднa
    // страница list() - KV.list() връща макс. 1000 ключа на страница; при
    // >1000 натрупани записа единична заявка би върнала само ЧАСТ (по
    // лексикографски ред на ключа, не по време), давайки подвеждаща,
    // непредставителна статистика без явно обозначение. `truncated` сега
    // честно отразява И реалната KV пагинация, не само ?limit= среза.
    if (path === "/trend-observation-diagnostics" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "500", 10) || 500, 2000);
      const MAX_KEYS_SCANNED = 5000;
      const { keys, truncated: listTruncated } = await listKvKeysWithTruncation(env.ALERT_STATE, "trendobs:", MAX_KEYS_SCANNED);
      const records = [];
      for (const k of keys) {
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        try { records.push(JSON.parse(raw)); } catch (e) { continue; }
      }
      records.sort((a, b) => (b.at || 0) - (a.at || 0));
      return json({
        count: records.length,
        truncated: listTruncated || records.length > limit,
        summary: buildTrendObservationSummary(records),
        records: records.slice(0, limit),
      });
    }
    // PUBLIC GRAVITY (виж buildLiqGravityPublicSnapshot по-горе) - ЕДИНСТВЕНИЯТ
    // read-only endpoint БЕЗ TELEMETRY_TOKEN, нарочно: няма тайна/търговска
    // логика вътре, само вече публично изчислена посока+разстояние до
    // клъстер от реални Binance ликвидации - за gabas82.github.io dashboard-а
    // (виж discussion-a "WLD картата/market maker ликвидност"). НЕ вика
    // scanSymbolSignals наново (би било бавно/дублирало cron работата и
    // странично би пипало hysteresis state) - само чете вече записаната
    // snapshot от последния cron тик (виж call site-а в scanSymbolSignals).
    if (path === "/liq-gravity-public" && request.method === "GET") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const watch = WATCHLIST.map(w => w.symbol);
      const entries = await Promise.all(watch.map(async symbol => {
        const state = await loadSymbolState(env, symbol);
        return [symbol, state.liqGravityPublic || null];
      }));
      const clusters = Object.fromEntries(entries.filter(([, g]) => g != null));
      return json({ updatedSymbols: Object.keys(clusters).length, totalSymbols: watch.length, clusters });
    }
    if (path === "/telemetry" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json" }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const decisionFilter = url.searchParams.get("decision"); // confirmed|missed|veto
      const directionFilter = url.searchParams.get("direction"); // long|short
      const since = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : null;
      const until = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : null;
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 500);
      const MAX_KEYS_SCANNED = 2000; // безопасен таван - предпазва от прекалено скъпа заявка

      // DAY-RANGE FIX (2026-12-04, собственик одобри - същия truncation бъг
      // клас като /tc-lifecycle, PR #216: лексикографски по символ скан, не
      // хронологичен) - с ?since=&until= и БЕЗ ?symbol= минаваме през
      // telemetrydayidx:{ден} индекса (loadTelemetryRecordsByDayRange, вече
      // построен за /tc-lifecycle) вместо плоския truncated scan. Със
      // ?symbol= старото поведение остава непипнато - префиксът вече
      // ограничава до конкретния символ, безопасно по дизайн.
      const useDayRange = since != null && until != null && !symbolFilter;
      const records = [];
      let truncated;
      if (useDayRange) {
        const { records: dayRecords, truncated: dayTruncated } = await loadTelemetryRecordsByDayRange(env, since, until);
        truncated = dayTruncated;
        for (const rec of dayRecords) {
          if (decisionFilter && rec.decision !== decisionFilter) continue;
          if (directionFilter && rec.direction !== directionFilter) continue;
          records.push(rec);
        }
      } else {
        const prefix = symbolFilter ? `telemetry:${symbolFilter}:` : "telemetry:";
        // PR #141 review fix (TRUNCATION DETECTION) - виж listKvKeysWithTruncation
        // по-горе за защо `keys.length > MAX_KEYS_SCANNED` самостоятелно не е
        // достатъчно.
        const scanResult = await listKvKeysWithTruncation(env.ALERT_STATE, prefix, MAX_KEYS_SCANNED);
        truncated = scanResult.truncated;
        // CONCURRENCY FIX (2026-12-04) - виж fetchKeysBatched по-горе.
        const raws = await fetchKeysBatched(env, scanResult.keys.map(k => k.name));
        for (const raw of raws) {
          if (!raw) continue;
          let rec;
          try { rec = JSON.parse(raw); } catch (e) { continue; }
          if (decisionFilter && rec.decision !== decisionFilter) continue;
          if (directionFilter && rec.direction !== directionFilter) continue;
          if (since != null && rec.at < since) continue;
          if (until != null && rec.at > until) continue;
          records.push(rec);
        }
      }
      records.sort((a, b) => b.at - a.at); // най-новите първи

      // STAGE DIRECTION COUNTS (diagnostic-only, виж incrementStageDirectionCount
      // по-горе) - LONG/SHORT разпределение ОЩЕ при SETUP/ARMED, не само при
      // терминалния ENTRY (records по-горе) - локализира дали SHORT bias-ът е
      // upstream или идва едва от Stage 3 (ENTRY TRIGGER) гейта.
      let stageDirectionCounts = { setup: { long: 0, short: 0 }, armed: { long: 0, short: 0 } };
      try {
        const rawCounts = await env.ALERT_STATE.get('entryenginestagecounts');
        if (rawCounts) stageDirectionCounts = JSON.parse(rawCounts);
      } catch (e) { /* observability only */ }

      return new Response(JSON.stringify({
        count: records.length, truncated,
        records: records.slice(0, limit),
        summary: buildTelemetrySummary(records),
        // EPISODE-LEVEL AGGREGATION (виж buildEpisodeSummary по-горе) -
        // ДОПЪЛНИТЕЛЕН изглед, не заменя summary по-горе.
        episodeSummary: buildEpisodeSummary(records, truncated),
        stageDirectionCounts,
        // ЕТАП 1 - ENTRY TELEMETRY INTEGRITY AUDIT (diagnostic-only) -
        // ДОПЪЛНИТЕЛЕН изглед, не заменя/променя summary/episodeSummary по-горе.
        diagnostics: buildTelemetryIntegrityDiagnostics(records, truncated),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    // TELEMETRY RECENT INDEX (виж appendRecentTelemetryIndex по-горе) - бърз
    // path за "последните N записа" без пълно KV сканиране (решава timeout-а,
    // установен при опит да се провери /telemetry?since=... след тазвечерния
    // LIQ relay инцидент). Чете ЕДИН малък KV ключ, филтрира in-memory - няма
    // MAX_KEYS_SCANNED риск. Индексът пази само ПОКАЗАЛЦИ (не пълния record);
    // за пълните полета (setupBreakdown, chaseDistance, и т.н.) ползвай
    // /telemetry със symbol+since, вече по-леко при тесен диапазон.
    if (path === "/telemetry-recent" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json" }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const decisionFilter = url.searchParams.get("decision");
      const directionFilter = url.searchParams.get("direction");
      const since = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : null;
      const until = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : null;
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, TELEMETRY_RECENT_INDEX_MAX);
      const raw = await env.ALERT_STATE.get(TELEMETRY_RECENT_INDEX_KEY);
      const all = raw ? JSON.parse(raw) : [];
      const filtered = all.filter(e =>
        (!symbolFilter || e.symbol === symbolFilter) &&
        (!decisionFilter || e.decision === decisionFilter) &&
        (!directionFilter || e.direction === directionFilter) &&
        (since == null || e.at >= since) &&
        (until == null || e.at <= until));
      return new Response(JSON.stringify({
        indexLength: all.length, indexCapacity: TELEMETRY_RECENT_INDEX_MAX,
        count: filtered.length, entries: filtered.slice(0, limit),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    // TELEMETRY DAY INDEX BACKFILL (2026-12-04, еднократна поддръжка) -
    // аналогично на другите 4 backfill-а: appendTelemetryDayIndex пише само
    // за НОВИ telemetry: записи напред във времето - историческите остават
    // извън дневните бъкети, докато не се backfill-нат веднъж. Reconciliation
    // (т.6 от директивата) - `processed` срещу сумата на дневните бъкет
    // дължини открива разминавания.
    if (path === "/telemetry-day-index-backfill" && request.method === "POST") {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "Unauthorized" }, 401);
      if (!env.ALERT_STATE) return json({ error: "ALERT_STATE not configured" }, 500);
      const cursor = url.searchParams.get("cursor") || undefined;
      const pageSize = Math.min(parseInt(url.searchParams.get("pageSize") || "1000", 10) || 1000, 1000);
      const listResult = await env.ALERT_STATE.list({ prefix: "telemetry:", cursor, limit: pageSize });
      let processed = 0, indexed = 0;
      const keysByDayBucket = new Map();
      for (const k of listResult.keys) {
        processed++;
        const parts = k.name.split(":");
        const at = Number(parts[2]); // telemetry:{symbol}:{at}:{setupMode}
        if (!Number.isFinite(at)) continue;
        const bucketKey = telemetryDayBucketKey(at);
        if (!keysByDayBucket.has(bucketKey)) keysByDayBucket.set(bucketKey, []);
        keysByDayBucket.get(bucketKey).push(k.name);
        indexed++;
      }
      for (const [bucketKey, newKeys] of keysByDayBucket) {
        const raw = await env.ALERT_STATE.get(bucketKey);
        let existing = raw ? JSON.parse(raw) : [];
        const existingSet = new Set(existing);
        for (const k of newKeys) if (!existingSet.has(k)) { existing.push(k); existingSet.add(k); }
        if (existing.length > TELEMETRY_DAY_INDEX_MAX_PER_DAY) existing = existing.slice(existing.length - TELEMETRY_DAY_INDEX_MAX_PER_DAY);
        await env.ALERT_STATE.put(bucketKey, JSON.stringify(existing));
      }
      const done = !!listResult.list_complete;
      return json({ processed, indexed, done, nextCursor: done ? null : listResult.cursor });
    }
    // PR #105 - TC LIFECYCLE TELEMETRY: read-only debug ендпойнт (виж
    // buildTcLifecycleSummary по-горе). Огледален на /telemetry по-горе -
    // същия TELEMETRY_TOKEN, същия MAX_KEYS_SCANNED таван, същия fail-closed
    // auth. Комбинира ДВЕ KV namespaces: tclifecycle: (setup_created/
    // armed_created/armed_reset, нови в PR #105) + telemetry: филтрирано по
    // setupMode='trend_continuation' (вече съществуващите ENTRY EVALUATION
    // записи, разширени в PR #105 с timeFromArmMin/pctMoveFromArm/
    // atrMoveFromArm). Чисто READ - никаква промяна на ARMED/ENTRY логиката.
    if (path === "/tc-lifecycle" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json" }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 500);
      const MAX_KEYS_SCANNED = 2000;
      // DAY-RANGE FIX (2026-12-04, собственик одобри "статистика за различни
      // исторически периоди" + "разграничаване MR/TC") - виж
      // loadTelemetryRecordsByDayRange по-горе. Без ?since=/?until= старото
      // поведение остава БАЙТ-ЗА-БАЙТ непипнато (default last-2000 flat scan,
      // само trend_continuation) - нищо не се чупи за вече съществуващи
      // извиквачи. С since/until - честен хронологичен диапазон през дневния
      // индекс, БЕЗ хардкоднат trend_continuation филтър (MR вече пише
      // telemetry: записи успоредно - виж setupMode полето), плюс
      // допълнителен `telemetrySummary` (bySetupMode/totalSoftened) отгоре
      // на вече съществуващия TC-специфичен `summary`.
      const sinceParam = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : null;
      const untilParam = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : null;
      const useDayRange = sinceParam != null && untilParam != null && !symbolFilter;

      const lifecyclePrefix = symbolFilter ? `tclifecycle:${symbolFilter}:` : "tclifecycle:";
      // PR #141 review fix (TRUNCATION DETECTION) - виж listKvKeysWithTruncation
      // по-горе.
      const { keys: lifecycleKeys, truncated: lifecycleTruncated } =
        await listKvKeysWithTruncation(env.ALERT_STATE, lifecyclePrefix, MAX_KEYS_SCANNED);
      // CONCURRENCY FIX (2026-12-04) - виж fetchKeysBatched/
      // TELEMETRY_DAY_RANGE_BATCH_SIZE по-горе за пълния контекст (открито
      // при живо изпълнение - 1ч since/until прозорец отне 248с, въпреки че
      // самите telemetry: записи там бяха само десетки - истинското гърло
      // беше ТОЗИ, непипнат тогава, секвенциален fetch, който тича на ВСЯКО
      // извикване на /tc-lifecycle, независимо от since/until).
      const lifecycleRaws = await fetchKeysBatched(env, lifecycleKeys.map(k => k.name));
      const lifecycleRecords = [];
      for (const raw of lifecycleRaws) {
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        lifecycleRecords.push(rec);
      }
      lifecycleRecords.sort((a, b) => b.at - a.at);

      let tcEntryRecords, telemetryTruncated, allSetupModeRecords = null;
      if (useDayRange) {
        const { records: dayRecords, truncated: dayTruncated } = await loadTelemetryRecordsByDayRange(env, sinceParam, untilParam);
        allSetupModeRecords = dayRecords;
        tcEntryRecords = dayRecords.filter(r => r.setupMode === 'trend_continuation');
        telemetryTruncated = dayTruncated;
      } else {
        // Реюзва вече съществуващите telemetry: записи (ENTRY EVALUATION), само
        // trend_continuation - без duplicate storage на CONFIRMED/MISSED/VETO
        // данните, които вече живеят в /telemetry.
        const telemetryPrefix = symbolFilter ? `telemetry:${symbolFilter}:` : "telemetry:";
        // PR #141 review fix (TRUNCATION DETECTION) - виж listKvKeysWithTruncation
        // по-горе.
        const { keys: telemetryKeys, truncated: scanTruncated } =
          await listKvKeysWithTruncation(env.ALERT_STATE, telemetryPrefix, MAX_KEYS_SCANNED);
        // CONCURRENCY FIX (2026-12-04) - виж fetchKeysBatched по-горе.
        const tcKeyNames = telemetryKeys.map(k => k.name).filter(name => name.endsWith(':trend_continuation'));
        const tcRaws = await fetchKeysBatched(env, tcKeyNames);
        tcEntryRecords = [];
        for (const raw of tcRaws) {
          if (!raw) continue;
          let rec;
          try { rec = JSON.parse(raw); } catch (e) { continue; }
          tcEntryRecords.push(rec);
        }
        telemetryTruncated = scanTruncated;
      }

      return new Response(JSON.stringify({
        lifecycleCount: lifecycleRecords.length, lifecycleTruncated,
        entryEvaluationCount: tcEntryRecords.length, telemetryTruncated,
        records: lifecycleRecords.slice(0, limit),
        summary: buildTcLifecycleSummary(lifecycleRecords, tcEntryRecords),
        // MR/TC РАЗГРАНИЧЕНИЕ + SOFTENED (само на since/until пътя, виж по-горе) -
        // ДОПЪЛНИТЕЛЕН изглед, не заменя TC-специфичния `summary`.
        telemetrySummary: allSetupModeRecords ? buildTelemetrySummary(allSetupModeRecords) : null,
        // ЕТАП 1 - ENTRY TELEMETRY INTEGRITY AUDIT (diagnostic-only, виж
        // buildTcIntegrityDiagnostics по-горе) - ДОПЪЛНИТЕЛЕН изглед, не
        // заменя/променя summary по-горе.
        diagnostics: buildTcIntegrityDiagnostics(lifecycleRecords, tcEntryRecords, lifecycleTruncated, telemetryTruncated),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    // DISCOVERY RADAR - discoveryepisode: read-only debug ендпойнт (Stage F
    // companion, виж buildDiscoveryEpisodeSummary по-горе). Огледален на
    // /telemetry по-горе - същия TELEMETRY_TOKEN, същия fail-closed auth,
    // същия MAX_KEYS_SCANNED таван. Чисто READ - никакво управление на pool/
    // episode състоянието тук.
    if (path === "/discovery-episodes" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json" }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const statusFilter = url.searchParams.get("status"); // discovery|setup|armed|entry_pending_outcome|complete
      const since = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : null;
      const until = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : null;
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 500);
      const MAX_KEYS_SCANNED = 2000;

      const prefix = symbolFilter ? `discoveryepisode:${symbolFilter}:` : "discoveryepisode:";
      let allKeys = [];
      let cursor;
      do {
        const listResult = await env.ALERT_STATE.list({ prefix, cursor, limit: 1000 });
        allKeys.push(...listResult.keys);
        cursor = listResult.list_complete ? undefined : listResult.cursor;
      } while (cursor && allKeys.length < MAX_KEYS_SCANNED);
      const truncated = allKeys.length > MAX_KEYS_SCANNED;
      allKeys = allKeys.slice(0, MAX_KEYS_SCANNED);

      const records = [];
      for (const k of allKeys) {
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        if (statusFilter && rec.status !== statusFilter) continue;
        const discoveredAt = rec.discovery ? rec.discovery.at : null;
        if (since != null && (discoveredAt == null || discoveredAt < since)) continue;
        if (until != null && (discoveredAt == null || discoveredAt > until)) continue;
        records.push(rec);
      }
      records.sort((a, b) => (b.discovery ? b.discovery.at : 0) - (a.discovery ? a.discovery.at : 0)); // най-новите първи

      return new Response(JSON.stringify({
        count: records.length, truncated,
        records: records.slice(0, limit),
        summary: buildDiscoveryEpisodeSummary(records),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    // FIRST QUALIFYING WAKE-UP - read-only debug ендпойнт (Етап 2, виж
    // updateDiscoveryWakeups/buildDiscoveryWakeupSummary по-горе). Огледален
    // на /discovery-episodes по-горе - същия TELEMETRY_TOKEN, същия
    // fail-closed auth, същия MAX_KEYS_SCANNED таван. Показва и активните
    // (discoverywakeupactive - един консолидиран обект, няма truncation риск
    // там отделно от самия MAX_KEYS_SCANNED капан на архива), и архивираните
    // (discoverywakeuparchive:) наблюдения - изрично разделени в отговора, за
    // да не се бъркат "в момента будни" с "вече приключени".
    if (path === "/discovery-wakeup" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json" }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const since = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : null;
      const until = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : null;
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 500);
      const MAX_KEYS_SCANNED = 2000;

      let active = {};
      try {
        const rawActive = await env.ALERT_STATE.get('discoverywakeupactive');
        active = rawActive ? JSON.parse(rawActive) : {};
      } catch (e) { /* observability only */ }
      let activeEntries = Object.values(active);
      if (symbolFilter) activeEntries = activeEntries.filter((e) => e.symbol === symbolFilter);
      if (since != null) activeEntries = activeEntries.filter((e) => e.firstQualifyingAt >= since);
      if (until != null) activeEntries = activeEntries.filter((e) => e.firstQualifyingAt <= until);
      activeEntries.sort((a, b) => b.firstQualifyingAt - a.firstQualifyingAt);

      const archivePrefix = symbolFilter ? `discoverywakeuparchive:${symbolFilter}:` : "discoverywakeuparchive:";
      let allKeys = [];
      let cursor;
      do {
        const listResult = await env.ALERT_STATE.list({ prefix: archivePrefix, cursor, limit: 1000 });
        allKeys.push(...listResult.keys);
        cursor = listResult.list_complete ? undefined : listResult.cursor;
      } while (cursor && allKeys.length < MAX_KEYS_SCANNED);
      const truncated = allKeys.length > MAX_KEYS_SCANNED;
      allKeys = allKeys.slice(0, MAX_KEYS_SCANNED);

      const archiveRecords = [];
      for (const k of allKeys) {
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        if (since != null && rec.firstQualifyingAt < since) continue;
        if (until != null && rec.firstQualifyingAt > until) continue;
        archiveRecords.push(rec);
      }
      archiveRecords.sort((a, b) => b.closedAt - a.closedAt); // най-новите първи

      return new Response(JSON.stringify({
        active: { count: activeEntries.length, records: activeEntries.slice(0, limit) },
        archive: {
          count: archiveRecords.length, truncated,
          records: archiveRecords.slice(0, limit),
          summary: buildDiscoveryWakeupSummary(archiveRecords, truncated),
        },
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    // FLOW WARMING EVENTS - read-only debug ендпойнт (виж buildFlowWarmingSummary
    // по-горе) - диагностична бройка колко често FLOW WARMING реално прекосява
    // прага си (flowwarmingevent: KV записи, същия гейт като самото известие).
    // Огледален на /discovery-episodes по-горе - същия TELEMETRY_TOKEN, същия
    // MAX_KEYS_SCANNED таван, същия fail-closed auth. Чисто READ - никаква
    // промяна на FLOW WARMING прага/логиката тук.
    if (path === "/flow-warming-events" && request.method === "GET") {
      const suppliedToken = getSuppliedTelemetryToken(request, url);
      const expectedToken = (env.TELEMETRY_TOKEN || "").trim();
      if (!expectedToken || suppliedToken !== expectedToken) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if (!env.ALERT_STATE) {
        return new Response(JSON.stringify({ error: "ALERT_STATE not configured" }), {
          status: 500, headers: { "Content-Type": "application/json" }
        });
      }
      const symbolFilter = url.searchParams.get("symbol");
      const since = url.searchParams.get("since") ? Number(url.searchParams.get("since")) : null;
      const until = url.searchParams.get("until") ? Number(url.searchParams.get("until")) : null;
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 500);
      const MAX_KEYS_SCANNED = 2000;

      const prefix = symbolFilter ? `flowwarmingevent:${symbolFilter}:` : "flowwarmingevent:";
      let allKeys = [];
      let cursor;
      do {
        const listResult = await env.ALERT_STATE.list({ prefix, cursor, limit: 1000 });
        allKeys.push(...listResult.keys);
        cursor = listResult.list_complete ? undefined : listResult.cursor;
      } while (cursor && allKeys.length < MAX_KEYS_SCANNED);
      const truncated = allKeys.length > MAX_KEYS_SCANNED;
      allKeys = allKeys.slice(0, MAX_KEYS_SCANNED);

      const records = [];
      for (const k of allKeys) {
        const raw = await env.ALERT_STATE.get(k.name);
        if (!raw) continue;
        let rec;
        try { rec = JSON.parse(raw); } catch (e) { continue; }
        if (since != null && rec.at < since) continue;
        if (until != null && rec.at > until) continue;
        records.push(rec);
      }
      records.sort((a, b) => b.at - a.at); // най-новите първи

      return new Response(JSON.stringify({
        count: records.length, truncated,
        records: records.slice(0, limit),
        summary: buildFlowWarmingSummary(records),
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    // Whitelist за CoinGlass прокси-то: без него ВСЕКИ path, който не съвпадне
    // с /yahoo, /football, /apisports, /tv-alert по-горе, минаваше директно
    // към CoinGlass с нашия платен CG_API_KEY - всеки, който знае Worker URL-а,
    // можеше да го ползва като безплатен прокси и да изразходва квотата ни.
    // В момента никой активен клиент (signal-scanner.html/football.html) не
    // ползва тази прокси функция (OI данните минават директно през Binance),
    // затова списъкът е празен - добави тук конкретни пътища, ако някога
    // потрябва отново реален CoinGlass proxy caller.
    const ALLOWED_COINGLASS_PATHS = [];
    if (!ALLOWED_COINGLASS_PATHS.some(p => path.startsWith(p))) {
      return new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
        headers: { "Content-Type": "application/json" }
      });
    }
    const target = "https://open-api-v4.coinglass.com" + path + search;
    const response = await fetch(target, {
      method: request.method,
      headers: {
        "Content-Type": "application/json",
        "CG-API-KEY": env.CG_API_KEY
      }
    });
    const data = await response.json();
    return new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      }
    });
  },

  async scheduled(event, env, ctx) {
    // Cloudflare може да преизползва "топъл" isolate между отделни scheduled()
    // извиквания - ако предишна инвокация бъде убита (wall-time/CPU лимит)
    // точно докато чака вътре в sendWhatsAppSerialized (await sleep/fetch),
    // нейната Promise увисва завинаги. whatsAppChain (module-scope, виж по-горе)
    // наследява тази увиснала Promise и ВСИЧКИ бъдещи sendWhatsApp() извиквания
    // (във всеки следващ тик) чакат зад нея - завинаги (потвърдено от
    // Observability: пълна тишина във WhatsApp + exception на всеки тик, точно
    // след бурст от 15+ известия). Ресетваме веригата в началото на ВСЯКА нова
    // инвокация, за да не наследява потенциално увиснала Promise от предишна -
    // lastWhatsAppSendAt (обикновено число, не Promise/IO обект) остава както си
    // е, за да пази реалното темпо между тиковете.
    whatsAppChain = Promise.resolve();
    // Огледално на whatsAppChain по-горе - виж appendRecentTelemetryIndex.
    telemetryRecentIndexChain = Promise.resolve();
    ctx.waitUntil(Promise.all([checkDcaLevels(env), checkMarketSignals(env), checkMacroSqueeze(env), checkPriceLevels(env), updateDiscoverySnapshotState(env), runDiscoveryFullAnalysis(env), trackCoinRotation(env).then(() => maybeSendDailyRotationDigest(env)), runMrPoolAnalysis(env), runMrShadowTracking(env), checkLiqRelayHealth(env), runMrRewatchAnalysis(env)]));
  }
};
