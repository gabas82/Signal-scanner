// ПЕРМАНЕНТНА СТАТИСТИКА ПО СИГНАЛ (13.12.2026, т.7-8 от директивата -
// собственикът изрично поиска SETUP/ARMED/TARGET обхванати заедно с ENTRY, за
// "forecast accuracy от самото начало"). Тества РЕАЛНИЯ worker.js (директен
// ESM import). ФАЗА 1 (сега): схема + перманентен запис (sigstat:{id}) при
// самото изпращане - никаква resolution/sweep логика тук (отделна, следваща
// стъпка, одобрена честота 5мин/нови - дневно/>7 дни). Покрива:
// (A) buildSigStatId/buildSigStatRecord - чисти функции, схема
// (B) recordSigStat/loadSigStatRecord - KV запис/четене, перманентен ключ
//     (НЕ bounded-list, за разлика от adaptiveShortFunnelIndex)
// (C) структурна проверка - всяко от 10-те реални изпращания (TARGET/SETUP/
//     ARMED/ENTRY x2 режима в WhatsApp, ADAPTIVE SHORT x2 канала, Telegram
//     MR ENTRY) извиква recordSigStat СЛЕД съответния batch.push/sendTelegram
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import {
  SIGSTAT_STAGE, buildSigStatId, buildSigStatRecord, recordSigStat, loadSigStatRecord,
  STANDARD_LOGIC_VERSION,
} from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

function makeKv(seed) {
  const store = new Map(seed ? Object.entries(seed) : []);
  return { get: vi.fn(async (k) => store.get(k) ?? null), put: vi.fn(async (k, v) => { store.set(k, v); }), _store: store };
}

describe('ПЕРМАНЕНТНА СТАТИСТИКА ПО СИГНАЛ (sigstat) - Фаза 1 (13.12.2026)', () => {
  describe('buildSigStatId / buildSigStatRecord - чисти функции', () => {
    it('id е детерминиран от symbol:at:channel:stage', () => {
      expect(buildSigStatId({ symbol: 'BTCUSDT', at: 1000, channel: 'whatsapp', stage: 'entry' })).toBe('BTCUSDT:1000:whatsapp:entry');
    });

    it('ENTRY запис носи оригиналните entry/SL/referenceLadder/individualTargets непроменливо', () => {
      const r = buildSigStatRecord({
        symbol: 'BTCUSDT', direction: 'long', channel: 'whatsapp', stage: SIGSTAT_STAGE.ENTRY, at: 1000,
        entryPrice: 100, sl: 95, referenceLadder: [102.52, 104.68, 107.16, 109.04, 116.46], individualTargets: { tp1: 110 }, mode: 'mean_reversion',
      });
      expect(r.id).toBe('BTCUSDT:1000:whatsapp:entry');
      expect(r.symbol).toBe('BTCUSDT');
      expect(r.direction).toBe('long');
      expect(r.channel).toBe('whatsapp');
      expect(r.stage).toBe('entry');
      expect(r.mode).toBe('mean_reversion');
      expect(r.entryPrice).toBe(100);
      expect(r.sl).toBe(95);
      expect(r.referenceLadder).toEqual([102.52, 104.68, 107.16, 109.04, 116.46]);
      expect(r.individualTargets).toEqual({ tp1: 110 });
    });

    it('TARGET/SETUP/ARMED записи - entry/SL/ladder остават null, когато не са подадени (все още няма входна цена)', () => {
      const r = buildSigStatRecord({ symbol: 'ETHUSDT', direction: 'short', channel: 'whatsapp', stage: SIGSTAT_STAGE.SETUP, at: 2000 });
      expect(r.entryPrice).toBeNull();
      expect(r.sl).toBeNull();
      expect(r.referenceLadder).toBeNull();
      expect(r.individualTargets).toBeNull();
    });

    it('резолюционните полета стартират в начално/празно състояние (Фаза 2 ще ги попълва, не Фаза 1)', () => {
      const r = buildSigStatRecord({ symbol: 'BTCUSDT', direction: 'long', channel: 'whatsapp', stage: SIGSTAT_STAGE.ENTRY, at: 1000, entryPrice: 100 });
      expect(r.status).toBe('pending');
      expect(r.highestTargetReached).toBeNull();
      expect(r.targetReachedAt).toEqual({});
      expect(r.slReachedAt).toBeNull();
      expect(r.mfe).toBeNull();
      expect(r.mae).toBeNull();
      expect(r.ambiguous).toBe(false);
      expect(r.dataAvailable).toBe(true);
    });

    it('SIGSTAT_STAGE покрива TARGET/SETUP/ARMED/ENTRY/ADAPTIVE_SHORT', () => {
      expect(SIGSTAT_STAGE).toEqual({ TARGET: 'target', SETUP: 'setup', ARMED: 'armed', ENTRY: 'entry', ADAPTIVE_SHORT: 'adaptive_short' });
    });

    // ПОТВЪРЖДЕНИЕ ЗА ДОСТАВКА (17.12.2026, спешна находка - собственикът
    // съобщи, че вижда потвърдени ADAPTIVE SHORT записи, но не намира самите
    // известия) - delivery носи ДИРЕКТНИЯ резултат от sendTelegram/sendWhatsApp.
    it('delivery по подразбиране е null (WhatsApp batch случаи - честно, не фалшиво потвърдено)', () => {
      const r = buildSigStatRecord({ symbol: 'BTCUSDT', direction: 'long', channel: 'whatsapp', stage: SIGSTAT_STAGE.ENTRY, at: 1000, entryPrice: 100 });
      expect(r.delivery).toBeNull();
    });
    it('delivery носи точно подадения резултат от sendTelegram/sendWhatsApp', () => {
      const r = buildSigStatRecord({
        symbol: 'BTCUSDT', direction: 'short', channel: 'telegram_mr', stage: SIGSTAT_STAGE.ADAPTIVE_SHORT, at: 1000, entryPrice: 100,
        delivery: { ok: true, status: 200, body: '{"ok":true}' },
      });
      expect(r.delivery).toEqual({ ok: true, status: 200, body: '{"ok":true}' });
    });
    it('delivery носи честно записан провал (ok:false), НЕ скрит', () => {
      const r = buildSigStatRecord({
        symbol: 'BTCUSDT', direction: 'short', channel: 'telegram_mr', stage: SIGSTAT_STAGE.ADAPTIVE_SHORT, at: 1000, entryPrice: 100,
        delivery: { ok: false, error: 'network timeout' },
      });
      expect(r.delivery).toEqual({ ok: false, error: 'network timeout' });
    });
  });

  describe('recordSigStat / loadSigStatRecord - перманентен KV запис (НЕ bounded-list)', () => {
    it('записва и чете обратно записа по собствения му ключ', async () => {
      const ALERT_STATE = makeKv();
      const record = buildSigStatRecord({ symbol: 'BTCUSDT', direction: 'long', channel: 'whatsapp', stage: SIGSTAT_STAGE.ENTRY, at: 1000, entryPrice: 100 });
      await recordSigStat({ ALERT_STATE }, record);
      expect(ALERT_STATE.put).toHaveBeenCalledWith(`sigstat:${record.id}`, JSON.stringify(record));
      const loaded = await loadSigStatRecord({ ALERT_STATE }, record.id);
      expect(loaded).toEqual(record);
    });

    it('без ALERT_STATE / липсващ ключ / повреден JSON -> null, никога не хвърля', async () => {
      await expect(recordSigStat({}, buildSigStatRecord({ symbol: 'A', channel: 'whatsapp', stage: 'entry', at: 1 }))).resolves.toBeUndefined();
      expect(await loadSigStatRecord({}, 'x')).toBeNull();
      const ALERT_STATE = makeKv();
      expect(await loadSigStatRecord({ ALERT_STATE }, 'missing')).toBeNull();
      await ALERT_STATE.put('sigstat:bad', '{invalid json');
      expect(await loadSigStatRecord({ ALERT_STATE }, 'bad')).toBeNull();
    });

    it('record без id не записва нищо (защитно)', async () => {
      const ALERT_STATE = makeKv();
      await recordSigStat({ ALERT_STATE }, { symbol: 'A' });
      expect(ALERT_STATE.put).not.toHaveBeenCalled();
    });

    it('ключовете са адресируеми по id, НЕ bounded-list (за разлика от adaptiveShortFunnelIndex)', async () => {
      const ALERT_STATE = makeKv();
      await recordSigStat({ ALERT_STATE }, buildSigStatRecord({ symbol: 'AAA', channel: 'whatsapp', stage: 'entry', at: 1, entryPrice: 1 }));
      await recordSigStat({ ALERT_STATE }, buildSigStatRecord({ symbol: 'BBB', channel: 'whatsapp', stage: 'entry', at: 2, entryPrice: 2 }));
      expect(ALERT_STATE._store.size).toBe(2);
      expect([...ALERT_STATE._store.keys()].sort()).toEqual(['sigstat:AAA:1:whatsapp:entry', 'sigstat:BBB:2:whatsapp:entry']);
    });
  });

  describe('Структурно wiring - всяко от 10-те реални изпращания записва sigstat (WhatsApp+Telegram)', () => {
    const idxWatchlist = workerSrc.indexOf('async function processWatchlistSymbol(');
    const idxMrPool = workerSrc.indexOf('async function processMrPoolMember(');

    it('TARGET (WhatsApp) - recordSigStat СЛЕД batch.push(targetLines...)', () => {
      const block = workerSrc.slice(idxWatchlist, idxWatchlist + 11400);
      const pushIdx = block.indexOf("batch.push(targetLines.join('\\n'));");
      const recIdx = block.indexOf('SIGSTAT_STAGE.TARGET');
      expect(pushIdx).toBeGreaterThan(-1);
      expect(recIdx).toBeGreaterThan(pushIdx);
    });

    it('SETUP mean_reversion (WhatsApp) - recordSigStat СЛЕД batch.push(setupLines...)', () => {
      const block = workerSrc.slice(idxWatchlist, idxWatchlist + 24200);
      const pushIdx = block.indexOf("batch.push(setupLines.join('\\n'));");
      const recIdx = block.indexOf("SIGSTAT_STAGE.SETUP, at: Date.now(), mode: 'mean_reversion'");
      expect(pushIdx).toBeGreaterThan(-1);
      expect(recIdx).toBeGreaterThan(pushIdx);
    });

    it('ARMED mean_reversion (WhatsApp) - recordSigStat СЛЕД batch.push(armedLines...)', () => {
      const block = workerSrc.slice(idxWatchlist, idxWatchlist + 25800);
      const pushIdx = block.indexOf("batch.push(armedLines.join('\\n'));");
      const recIdx = block.indexOf("SIGSTAT_STAGE.ARMED, at: Date.now(), mode: 'mean_reversion'");
      expect(pushIdx).toBeGreaterThan(-1);
      expect(recIdx).toBeGreaterThan(pushIdx);
    });

    it('ENTRY mean_reversion (WhatsApp) - recordSigStat носи entryPrice/sl/individualTargets/referenceLadder, СЛЕД batch.push(entryLines...), зад СЪЩИЯ D-tier/suppressed гейт', () => {
      // 28.12.2026, DIRECTION & EXECUTION ENGINE (т.1, MR STANDARD
      // интеграция) - прозорецът разширен (34400 -> 37000), за да побере
      // новия direction-regime гейт, вмъкнат ПРЕДИ MEAN REVERSION ENTRY рендирането.
      const block = workerSrc.slice(idxWatchlist, idxWatchlist + 39000);
      const gateIdx = block.indexOf("if (entryResult.entryQualityTier !== 'D' && !slTpForWhatsapp?.notificationSuppressed) {");
      const pushIdx = block.indexOf("batch.push(entryLines.join('\\n'));", gateIdx);
      const recIdx = block.indexOf('SIGSTAT_STAGE.ENTRY', pushIdx);
      expect(gateIdx).toBeGreaterThan(-1);
      expect(pushIdx).toBeGreaterThan(gateIdx);
      expect(recIdx).toBeGreaterThan(pushIdx);
      const recBlock = block.slice(recIdx, recIdx + 400);
      expect(recBlock).toContain('entryPrice: entryResult.triggerClose');
      expect(recBlock).toContain('sl: slTpForWhatsapp?.primarySl');
      expect(recBlock).toContain('individualTargets: slTpForWhatsapp?.tpLadder');
      expect(recBlock).toContain('referenceLadder:');
    });

    it('SETUP/ARMED/ENTRY trend_continuation (WhatsApp) - и трите имат собствен recordSigStat с mode trend_continuation', () => {
      // 28.12.2026, DIRECTION & EXECUTION ENGINE (т.1) - прозорецът разширен
      // (42700 -> 45900), виж бележката при MR recBlock по-горе - и двата
      // (MEAN REVERSION + TREND CONTINUATION) direction-regime гейта вече
      // попадат преди ENTRY SIGSTAT_STAGE записа тук.
      const block = workerSrc.slice(idxWatchlist, idxWatchlist + 48000);
      expect(block).toContain("SIGSTAT_STAGE.SETUP, at: Date.now(), mode: 'trend_continuation'");
      expect(block).toContain("SIGSTAT_STAGE.ARMED, at: Date.now(), mode: 'trend_continuation'");
      expect(block).toContain("SIGSTAT_STAGE.ENTRY, at: Date.now(), mode: 'trend_continuation'");
    });

    // СИГНАЛНО ОБОЗНАЧЕНИЕ (18.12.2026) - двата ENTRY NOW CONFIRMED известия
    // (mean_reversion и trend_continuation) завършват с buildSignalTagLine
    // STANDARD/ACTIVE ПРЕДИ batch.push, така че и двата винаги носят версия
    // + генериращ час, отделни от самия Cloudflare deploy номер.
    it('ENTRY mean_reversion и trend_continuation (WhatsApp) - entryLines съдържа buildSignalTagLine STANDARD/ACTIVE ПРЕДИ batch.push', () => {
      // 28.12.2026, DIRECTION & EXECUTION ENGINE (т.1) - прозорецът разширен
      // (42400 -> 45600), виж бележката по-горе.
      const block = workerSrc.slice(idxWatchlist, idxWatchlist + 47500);
      const tagLine = "buildSignalTagLine({ strategy: 'STANDARD', status: 'ACTIVE', version: STANDARD_LOGIC_VERSION, now: Date.now() }),";
      const firstTagIdx = block.indexOf(tagLine);
      const firstPushIdx = block.indexOf("batch.push(entryLines.join('\\n'));", firstTagIdx);
      expect(firstTagIdx).toBeGreaterThan(-1);
      expect(firstPushIdx).toBeGreaterThan(firstTagIdx);
      const secondTagIdx = block.indexOf(tagLine, firstTagIdx + tagLine.length);
      const secondPushIdx = block.indexOf("batch.push(entryLines.join('\\n'));", secondTagIdx);
      expect(secondTagIdx).toBeGreaterThan(firstPushIdx);
      expect(secondPushIdx).toBeGreaterThan(secondTagIdx);
    });

    it('ADAPTIVE SHORT (WhatsApp) - recordSigStat СЛЕД batch.push(buildAdaptiveShortMessage...)', () => {
      const pushIdx = workerSrc.indexOf('batch.push(buildAdaptiveShortMessage(');
      const recIdx = workerSrc.indexOf('SIGSTAT_STAGE.ADAPTIVE_SHORT', pushIdx);
      expect(pushIdx).toBeGreaterThan(idxWatchlist);
      expect(recIdx).toBeGreaterThan(pushIdx);
      expect(recIdx - pushIdx).toBeLessThan(500);
    });

    it('ADAPTIVE SHORT (Telegram) - recordSigStat СЛЕД sendTelegram(buildAdaptiveShortMessage...), delivery резултата се подава на sigstat записа (17.12.2026 находка)', () => {
      const block = workerSrc.slice(idxMrPool, idxMrPool + 33700);
      const sendIdx = block.indexOf('const asDeliveryResult = await sendTelegram(env, buildAdaptiveShortMessage(');
      const recIdx = block.indexOf('SIGSTAT_STAGE.ADAPTIVE_SHORT', sendIdx);
      expect(sendIdx).toBeGreaterThan(-1);
      expect(recIdx).toBeGreaterThan(sendIdx);
      expect(recIdx - sendIdx).toBeLessThan(500);
      const recBlock = block.slice(recIdx, recIdx + 300);
      expect(recBlock).toContain('delivery: asDeliveryResult');
    });

    // ПОПРАВКА (т.12, 31.12.2026) - реалният sendTelegram + recordSigStat за
    // Ф3 ENTRY вече е изместен в отделната attemptMrSignalDelivery (sigStatContext
    // се замразява при ENTRY момента в processMrPoolMember - entryPrice/sl/
    // individualTargets - виж "wiring - processMrPoolMember вика
    // attemptMrSignalDelivery..." в worker-mr-integration.test.js за
    // ENTRY->sigStatContext freeze проверката).
    it('ENTRY (Telegram MR experimental) - attemptMrSignalDelivery: recordSigStat СЛЕД await sendTelegram(env, d.text), носи referenceLadder+individualTargets+delivery', () => {
      const idx = workerSrc.indexOf('async function attemptMrSignalDelivery(');
      expect(idx).toBeGreaterThan(-1);
      const block = workerSrc.slice(idx, idx + 3200); // 1.1.2027 независима ревизия на 1f81d67 (блокиращ проблем №2 - ЧЕСТНА ГРАНИЦА коментар за 'pending' retry revalidation scope) изтласка разстоянието допълнително - margin (измерено: recIdx+500=2891)
      const sendIdx = block.indexOf('const result = await sendTelegram(env, d.text);');
      const recIdx = block.indexOf('SIGSTAT_STAGE.ENTRY', sendIdx);
      expect(sendIdx).toBeGreaterThan(-1);
      expect(recIdx).toBeGreaterThan(sendIdx);
      const recBlock = block.slice(recIdx, recIdx + 500);
      expect(recBlock).toContain('entryPrice: ctx.entryPrice');
      expect(recBlock).toContain('sl: ctx.sl');
      expect(recBlock).toContain('individualTargets: ctx.individualTargets');
      expect(recBlock).toContain('referenceLadder:');
      expect(recBlock).toContain('delivery: result');

      // sigStatContext се замразява при ENTRY детекцията, ПРЕДИ да се чака
      // доставка - entryPrice/sl/individualTargets идват от истинските
      // experimental стойности, не произволни.
      const ctxIdx = workerSrc.indexOf('episode.ss.signalDelivery = buildInitialMrSignalDelivery(text, {');
      expect(ctxIdx).toBeGreaterThan(-1);
      const ctxBlock = workerSrc.slice(ctxIdx, ctxIdx + 400);
      expect(ctxBlock).toContain('entryPrice: experimental.entryPriceBinance');
      expect(ctxBlock).toContain('sl: experimental.primarySl');
      expect(ctxBlock).toContain('individualTargets: experimental.tpLadder');
    });

    it('WhatsApp batch случаите (ADAPTIVE SHORT + ENTRY) НЕ подават delivery - честно ограничение, batch-ва се СЛЕД известието, не изпраща директно (17.12.2026)', () => {
      // 8-те WhatsApp sigstat извиквания не трябва да твърдят delivery, който нямат как да знаят в момента на batch.push.
      const whatsappSigstatCalls = [...workerSrc.matchAll(/buildSigStatRecord\(\{[^}]*channel: 'whatsapp'[\s\S]{0,300}?\}\)\)/g)];
      expect(whatsappSigstatCalls.length).toBeGreaterThan(0);
      for (const m of whatsappSigstatCalls) {
        expect(m[0]).not.toContain('delivery:');
      }
    });
  });

  describe('Експортирани за тестваемост', () => {
    it('SIGSTAT_STAGE/buildSigStatId/buildSigStatRecord/recordSigStat/loadSigStatRecord са в export блока', () => {
      expect(workerSrc).toMatch(/export\s*\{[\s\S]*?\bSIGSTAT_STAGE\b[\s\S]*?\bbuildSigStatId\b[\s\S]*?\bbuildSigStatRecord\b[\s\S]*?\brecordSigStat\b[\s\S]*?\bloadSigStatRecord\b/);
    });
  });
});
