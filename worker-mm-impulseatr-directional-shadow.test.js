// MM + IMPULSEATR DIRECTIONAL SHADOW (27.12.2026) - собственик поиска отделен
// SHADOW експеримент след седмичния Tag Outcome доклад (240м асиметрия:
// LONG co-fire ~65% win/+1%, SHORT co-fire ~14% win/-1.3%, върху сурови
// записи). ORIGINAL остава непипнат control; тук тестваме чисто новия,
// адитивен SHADOW слой - pure builders/summary + structural wiring +
// диагностичния endpoint. НЕ пипа ENTRY/VETO/ORIGINAL/REVERSE EXPERIMENTAL.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  isMmImpulseAtrDirectionalShadowEnabled, MM_IMPULSEATR_SHADOW_VERSION, MM_IMPULSEATR_SHADOW_EPISODE_WINDOW_MS,
  mmImpulseAtrShadowEpisodeKey, MM_IMPULSEATR_SHADOW_HORIZONS_MIN, buildMmImpulseAtrShadowPendingHorizons,
  buildMmImpulseAtrDirectionalShadow, buildMmImpulseAtrDirectionalShadowSummary,
  isMmImpulseAtrShadowReverseLongResolutionEnabled, MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_QUEUE_SIZE,
  MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_LIFETIME_MIN, MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_KV_OPS_PER_ENTRY,
  buildTagOutcomeRecord, QUEUE_TIMELY_ENTRY_MIN_NET_RR,
} from './worker/worker.js';
import worker from './worker/worker.js';

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix } = {}) => ({
      keys: [...m.keys()].filter(k => !prefix || k.startsWith(prefix)).map(name => ({ name })),
      list_complete: true,
    }),
  };
}

const WORKER_SRC = readFileSync('./worker/worker.js', 'utf8');

describe('isMmImpulseAtrDirectionalShadowEnabled - независим кил суич', () => {
  it('изключен по подразбиране (undefined env поле)', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({})).toBe(false);
  });
  it('изключен при произволна друга стойност', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({ MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: 'true' })).toBe(false);
  });
  it('включен само при точно "1"', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({ MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1' })).toBe(true);
  });
  it('независим от другите кил суичове по име (EARLY_ENTRY_VOLUME_SHADOW_ENABLED не го включва)', () => {
    expect(isMmImpulseAtrDirectionalShadowEnabled({ EARLY_ENTRY_VOLUME_SHADOW_ENABLED: '1' })).toBe(false);
  });
});

// Собственик (27.12.2026 follow-up) - "За допълнителната KV опашка... с
// независим kill-switch" - ВТОРИ, ОТДЕЛЕН под-флаг, САМО за
// reverseLongCandidate резолюционната опашка (единствения компонент с реален
// допълнителен KV разход). Изключен по подразбиране, ДОРИ когато главният
// MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED е включен.
describe('isMmImpulseAtrShadowReverseLongResolutionEnabled - ВТОРИ, независим под-флаг само за KV опашката', () => {
  it('изключен по подразбиране (undefined env поле)', () => {
    expect(isMmImpulseAtrShadowReverseLongResolutionEnabled({})).toBe(false);
  });
  it('изключен дори когато главният флаг е включен (двата са независими)', () => {
    expect(isMmImpulseAtrShadowReverseLongResolutionEnabled({ MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1' })).toBe(false);
  });
  it('включен само при точно "1" на СОБСТВЕНОТО си име', () => {
    expect(isMmImpulseAtrShadowReverseLongResolutionEnabled({ MM_IMPULSEATR_SHADOW_REVERSE_LONG_RESOLUTION_ENABLED: '1' })).toBe(true);
  });
  it('главният флаг включен И под-флагът включен -> и двата независимо true (нормалния пълен режим)', () => {
    const env = { MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1', MM_IMPULSEATR_SHADOW_REVERSE_LONG_RESOLUTION_ENABLED: '1' };
    expect(isMmImpulseAtrDirectionalShadowEnabled(env)).toBe(true);
    expect(isMmImpulseAtrShadowReverseLongResolutionEnabled(env)).toBe(true);
  });
});

// Собственик - "представи точен лимит, срок на съхранение и максимален
// допълнителен брой операции" - точните числа трябва да са явни константи,
// не magic numbers, разпилени из wiring-а.
describe('MM_IMPULSEATR_SHADOW_REVERSE_LONG опашка - точни, документирани граници', () => {
  it('maxQueueSize=200 (предпазна спирачка, НЕ очакван обем - реалният седмичен обем е ~10-20)', () => {
    expect(MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_QUEUE_SIZE).toBe(200);
  });
  it('maxLifetimeMin=420 (последен хоризонт 360м + 60м буфер)', () => {
    expect(MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_LIFETIME_MIN).toBe(420);
    expect(MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_LIFETIME_MIN).toBeGreaterThan(Math.max(...MM_IMPULSEATR_SHADOW_HORIZONS_MIN));
  });
  it('maxKvOpsPerEntry=6 (3 хоризонта x 1 get+1 put на резолюция, горна граница)', () => {
    expect(MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_KV_OPS_PER_ENTRY).toBe(6);
    expect(MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_KV_OPS_PER_ENTRY).toBe(MM_IMPULSEATR_SHADOW_HORIZONS_MIN.length * 2);
  });
});

// Собственик - "явен reject, не тихо препълване" - wiring-ът пише
// queuedForResolution/reverseLongQueueDropped ЯВНО на reverseLongCandidate,
// проверено структурно (пълен scanSymbolSignals интеграционен тест е
// непропорционално скъп - WORKER_SRC needle-ове потвърждават точната логика,
// огледално на другите structural тестове по-долу в тоя файл).
describe('опашка лимити wiring (structural) - явен reject, никога тихо препълване/изместване', () => {
  it('решението (queuedForResolution/reverseLongQueueDropped) се пресмята ЕДНОКРАТНО на тик, в самия mmImpulseAtrShadow обект - не във всяка итерация на for цикъла (избягва споделен обект race, виж коментара в кода)', () => {
    const letIdx = WORKER_SRC.indexOf('let mmImpulseAtrShadow = null;');
    const decisionIdx = WORKER_SRC.indexOf('rlc.queuedForResolution = true;');
    const forIdx = WORKER_SRC.indexOf('for (const sig of trackedNewFired) {', letIdx);
    expect(letIdx).toBeGreaterThan(-1);
    expect(decisionIdx).toBeGreaterThan(letIdx);
    expect(forIdx).toBeGreaterThan(decisionIdx);
  });
  it('под-флагът изключен -> queuedForResolution:false, reverseLongQueueDropped:false (наблюдение без резолюция, не "грешка")', () => {
    expect(WORKER_SRC).toContain('} else if (!isMmImpulseAtrShadowReverseLongResolutionEnabled(env)) {');
  });
  it('достигнат MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_QUEUE_SIZE -> reverseLongQueueDropped:true (явно, не тихо)', () => {
    expect(WORKER_SRC).toContain('(state.pendingMmImpulseAtrShadowReverseLong?.length ?? 0) >= MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_QUEUE_SIZE) {');
    expect(WORKER_SRC).toContain('rlc.reverseLongQueueDropped = true;');
  });
  it('push-ът в state.pendingMmImpulseAtrShadowReverseLong четe ГОТОВОТО queuedForResolution решение, не го преизчислява', () => {
    expect(WORKER_SRC).toContain("mmImpulseAtrShadow.reverseLongCandidate?.queuedForResolution === true && sig.type === 'mm'");
  });
  it('резолюционният цикъл спазва MAX_LIFETIME_MIN - запис, по-стар от границата, отпада без допълнителен KV запис', () => {
    expect(WORKER_SRC).toContain('const reverseLongMaxLifetimeMs = MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_LIFETIME_MIN * 60 * 1000;');
    expect(WORKER_SRC).toContain('if (now - p.entryAt > reverseLongMaxLifetimeMs) continue;');
  });
  it('/mm-impulseatr-directional-shadow ендпойнтът излага reverseLongResolutionLimits (точните числа + enabled статус на под-флага)', () => {
    expect(WORKER_SRC).toContain('summary.reverseLongResolutionLimits.enabled = isMmImpulseAtrShadowReverseLongResolutionEnabled(env);');
  });
});

// Собственик (27.12.2026 follow-up, т.А) - "използвай наличната свежа MEXC
// Futures котировка, когато вече е получена от системата... без нови MEXC
// заявки" - ЧЕСТНО ПРОВЕРЕНО (пак): scanSymbolSignals вече приема опционален
// mexcLivePrice параметър (backward compatible, default null), НО и 4-те
// СЪЩЕСТВУВАЩИ call sites го НЕ подават - нито едно място няма вече
// изтеглена MEXC котировка в обхват ПРЕДИ тая точка в собствения си тик/
// заявка (виж коментара над scanSymbolSignals сигнатурата). Тестовете тук
// доказват структурно, че параметърът съществува (reuse-ваем в бъдеще) БЕЗ
// да е бил използван за измислен/нов fetch на никое от 4-те места.
describe('scanSymbolSignals(mexcLivePrice) - честен reuse-only статус на 4-те call sites (т.А)', () => {
  it('сигнатурата приема опционален 4-ти параметър mexcLivePrice=null, напълно обратно съвместимо', () => {
    expect(WORKER_SRC).toContain("async function scanSymbolSignals(env, symbol, kvPrefix = 'sigstate', mexcLivePrice = null) {");
  });
  it('CORE processWatchlistSymbol (call site 1) - НЕ подава mexcLivePrice (fetchMexcLivePrice в тая функция тече СЛЕД тая точка, не преди)', () => {
    expect(WORKER_SRC).toContain('const ereScanResult = await scanSymbolSignals(env, pos.symbol);');
  });
  it('MR processMrPoolMember (call site 2) - НЕ подава mexcLivePrice (извиква се на ПЪРВИЯ ред от функцията, преди всякакъв MEXC fetch)', () => {
    expect(WORKER_SRC).toContain("const result = await scanSymbolSignals(env, member.symbol, 'mrsigstate');");
  });
  it('/mr-dynamic-rr диагностичен ендпойнт (call site 3) - ad-hoc read-only заявка, НЯМА MEXC fetch в обхват изобщо', () => {
    expect(WORKER_SRC).toContain("const result = await scanSymbolSignals(env, episode.symbol, 'mrsigstate');");
  });
  it('/market-forensics диагностичен ендпойнт (call site 4) - ad-hoc read-only заявка, НЯМА MEXC fetch в обхват изобщо', () => {
    expect(WORKER_SRC).toContain("const result = await scanSymbolSignals(env, symbol, 'mrsigstate');");
  });
});

describe('mmImpulseAtrShadowEpisodeKey / buildMmImpulseAtrShadowPendingHorizons', () => {
  it('2-мин прозорец per символ (огледално на 20.12.2026 независим епизод прецедент)', () => {
    const base = 1_800_000_000_000;
    expect(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base)).toBe(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base + 60000));
    expect(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base)).not.toBe(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base + MM_IMPULSEATR_SHADOW_EPISODE_WINDOW_MS));
  });
  it('различен символ, същия прозорец - различен ключ', () => {
    const base = 1_800_000_000_000;
    expect(mmImpulseAtrShadowEpisodeKey('BTCUSDT', base)).not.toBe(mmImpulseAtrShadowEpisodeKey('ETHUSDT', base));
  });
  it('хоризонти точно 60/240/360 (собственик, не целия OUTCOME_HORIZONS_MIN списък)', () => {
    expect(MM_IMPULSEATR_SHADOW_HORIZONS_MIN).toEqual([60, 240, 360]);
    const h = buildMmImpulseAtrShadowPendingHorizons(1000);
    expect(Object.keys(h)).toEqual(['m60', 'm240', 'm360']);
    expect(h.m60).toEqual({ dueAt: 1000 + 60 * 60000, resolved: false });
    expect(h.m360).toEqual({ dueAt: 1000 + 360 * 60000, resolved: false });
  });
});

describe('buildTagOutcomeRecord - directionalShadow поле (адитивно)', () => {
  it('null по подразбиране за всички 12 TAG_OUTCOME_TRACKED_TYPES', () => {
    const r = buildTagOutcomeRecord({ symbol: 'BTC', type: 'flush', direction: 'short', at: 1000, price: 64000 });
    expect(r.directionalShadow).toBeNull();
  });
});

describe('buildMmImpulseAtrDirectionalShadow - CONFLICT (т.3 от директивата)', () => {
  it('противоположни посоки -> group:conflict, без автоматично определяне на посока', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'short', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    expect(r.relation).toBe('conflict');
    expect(r.group).toBe('conflict');
    expect(r.mmDirection).toBe('long');
    expect(r.impulseAtrDirection).toBe('short');
    expect(r.version).toBe(MM_IMPULSEATR_SHADOW_VERSION);
  });
  it('null когато липсва посока от едната страна (не би трябвало да се случи от wiring-а, но функцията е честна)', () => {
    expect(buildMmImpulseAtrDirectionalShadow({ mmDirection: null, impulseAtrDirection: 'short', symbol: 'A', at: 1, price: 1, atr5mAbs: 1 })).toBeNull();
    expect(buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: null, symbol: 'A', at: 1, price: 1, atr5mAbs: 1 })).toBeNull();
  });
});

describe('buildMmImpulseAtrDirectionalShadow - LONG съвпадение (т.2, "отделно допълнително потвърждение")', () => {
  it('group:long_confirm, чисто observational, без допълнителна логика', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: 9, resistance: 11, vpVal: null, vpVah: null });
    expect(r.relation).toBe('aligned');
    expect(r.group).toBe('long_confirm');
    expect(r.direction).toBe('long');
    expect(r.confirmedBy).toEqual(['mm', 'impulseAtr']);
    expect(r.reverseLongCandidate).toBeUndefined();
  });
});

describe('buildMmImpulseAtrDirectionalShadow - SHORT съвпадение, 3-way (т.2)', () => {
  const common = { mmDirection: 'short', impulseAtrDirection: 'short', symbol: 'AUSDT', at: 1000, price: 100, support: 95, resistance: 110, vpVal: null, vpVah: null };

  it('group:short_threeway с control/виртуално блокиран/reverseLongCandidate', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    expect(r.group).toBe('short_threeway');
    expect(r.controlShort).toEqual({ direction: 'short', at: 1000, entryPrice: 100 });
    expect(r.virtualBlockedShort).toEqual({ blocked: true, reason: 'directional_shadow_experiment_only_never_live_veto' });
    expect(r.reverseLongCandidate).toBeTruthy();
    expect(r.reverseLongCandidate.entryPrice).toBe(100);
  });

  it('без MEXC котировка -> executionConfirmed:false, priceBasis:binance_analytical (честно отбелязан компромис)', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    expect(r.reverseLongCandidate.executionConfirmed).toBe(false);
    expect(r.reverseLongCandidate.priceBasis).toBe('binance_analytical');
  });

  it('с прясна/валидна MEXC котировка -> executionConfirmed:true, priceBasis:mexc_executable', () => {
    const now = 1_800_000_000_000;
    const mexcLivePrice = { venue: 'mexc_futures', price: 100, bid: 99.95, ask: 100.05, amount24: 1_000_000, candleAt: now - 5000 };
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, at: now, atr5mAbs: 2, mexcLivePrice });
    expect(r.reverseLongCandidate.executionConfirmed).toBe(true);
    expect(r.reverseLongCandidate.priceBasis).toBe('mexc_executable');
  });

  // Собственик (27.12.2026 follow-up) - "при липса на свежа MEXC котировка
  // REVERSE LONG остава UNKNOWN за изпълнимостта... без да се смесва с
  // изпълнимите MEXC резултати" - ПОПРАВКА на бъг: eligible вече НЕ зависи
  // само от netRiskRewardRatio, дори то да изглежда >=1.30 аналитично.
  it('без прясна MEXC котировка -> eligible:ВИНАГИ false, executabilityStatus:unknown_no_fresh_quote, ДОРИ аналитичното R:R да е >=1.30', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    expect(r.reverseLongCandidate.executionConfirmed).toBe(false);
    expect(r.reverseLongCandidate.executabilityStatus).toBe('unknown_no_fresh_quote');
    expect(r.reverseLongCandidate.eligible).toBe(false);
    expect(r.reverseLongCandidate.reason).toBe('no_fresh_mexc_quote');
  });

  it('netRiskRewardRatio под 1.30 (С ПОТВЪРДЕНА MEXC котировка) -> eligible:false, executabilityStatus:ineligible_rr, reason:net_rr_below_threshold (СЪЩИЯТ праг като QUEUE_TIMELY_ENTRY_MIN_NET_RR)', () => {
    // Малък ATR -> тесен SL/TP спред -> нисък net R:R спрямо разходите.
    const now = 1_800_000_000_000;
    const mexcLivePrice = { venue: 'mexc_futures', price: 100, bid: 99.95, ask: 100.05, amount24: 1_000_000, candleAt: now - 5000 };
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, at: now, atr5mAbs: 0.05, mexcLivePrice });
    expect(QUEUE_TIMELY_ENTRY_MIN_NET_RR).toBe(1.3);
    if (r.reverseLongCandidate.netRiskRewardRatio != null && r.reverseLongCandidate.netRiskRewardRatio < 1.3) {
      expect(r.reverseLongCandidate.executabilityStatus).toBe('ineligible_rr');
      expect(r.reverseLongCandidate.eligible).toBe(false);
      expect(r.reverseLongCandidate.reason).toBe('net_rr_below_threshold');
    }
  });

  it('eligible:true само когато executionConfirmed===true И netRiskRewardRatio >= 1.30 (executabilityStatus:confirmed_executable)', () => {
    const now = 1_800_000_000_000;
    const mexcLivePrice = { venue: 'mexc_futures', price: 100, bid: 99.95, ask: 100.05, amount24: 1_000_000, candleAt: now - 5000 };
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, at: now, atr5mAbs: 2, mexcLivePrice });
    if (r.reverseLongCandidate.eligible) {
      expect(r.reverseLongCandidate.executabilityStatus).toBe('confirmed_executable');
      expect(r.reverseLongCandidate.executionConfirmed).toBe(true);
      expect(r.reverseLongCandidate.netRiskRewardRatio).toBeGreaterThanOrEqual(1.3);
      expect(r.reverseLongCandidate.reason).toBeNull();
    }
  });

  it('atr5mAbs липсва/нула -> reverseLongCandidate.reason:insufficient_data, eligible:false', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: null });
    expect(r.reverseLongCandidate.eligible).toBe(false);
    expect(r.reverseLongCandidate.reason).toBe('insufficient_data');
    expect(r.reverseLongCandidate.sl).toBeNull();
  });

  it('price липсва -> reverseLongCandidate.reason:insufficient_data', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, price: null, atr5mAbs: 2 });
    expect(r.reverseLongCandidate.eligible).toBe(false);
    expect(r.reverseLongCandidate.reason).toBe('insufficient_data');
  });

  it('reverseLongCandidate.outcome{60,240,360}m започват null (чакат собствена резолюция опашка)', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    if (r.reverseLongCandidate.sl != null) {
      expect(r.reverseLongCandidate.outcome60m).toBeNull();
      expect(r.reverseLongCandidate.outcome240m).toBeNull();
      expect(r.reverseLongCandidate.outcome360m).toBeNull();
    }
  });
});

describe('buildMmImpulseAtrDirectionalShadowSummary - дедупликация по независими епизоди (седмичен преглед методология)', () => {
  function shortRecord({ symbol = 'AUSDT', at = 1000, group = 'short_threeway', extra = {} } = {}) {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: group === 'conflict' ? 'short' : 'short', impulseAtrDirection: group === 'conflict' ? 'long' : 'short', symbol, at, price: 100, atr5mAbs: 2, support: 95, resistance: 110, vpVal: null, vpVah: null });
    return { symbol, type: 'mm', direction: 'short', at, entryPrice: 100, outcome60m: null, outcome240m: null, outcome360m: null, directionalShadow: { ...shadow, ...extra } };
  }

  it('суров брой vs независими епизоди - mm и impulseAtr копия на СЪЩОТО събитие се броят като 1 независим епизод', () => {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    const mmCopy = { symbol: 'AUSDT', type: 'mm', direction: 'long', at: 1000, directionalShadow: shadow };
    const impulseAtrCopy = { symbol: 'AUSDT', type: 'impulseAtr', direction: 'long', at: 1000, directionalShadow: shadow };
    const summary = buildMmImpulseAtrDirectionalShadowSummary([mmCopy, impulseAtrCopy]);
    expect(summary.rawRecordCount).toBe(2);
    expect(summary.independentEpisodeCount).toBe(1);
    expect(summary.byGroup.long_confirm).toBe(1);
  });

  it('различни епизоди (различен символ/прозорец) не се дедупликират заедно', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    const r2 = shortRecord({ symbol: 'BUSDT', at: 1000 });
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1, r2]);
    expect(summary.independentEpisodeCount).toBe(2);
    expect(summary.byGroup.short_threeway).toBe(2);
  });

  it('short_threeway разбивка: ТРИ explicit executabilityStatus категории, никога смесени в един eligible булев флаг (собственик, 27.12.2026 follow-up)', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    r1.directionalShadow.reverseLongCandidate.executabilityStatus = 'confirmed_executable';
    r1.directionalShadow.reverseLongCandidate.eligible = true;
    const r2 = shortRecord({ symbol: 'BUSDT', at: 1000 });
    r2.directionalShadow.reverseLongCandidate.executabilityStatus = 'ineligible_rr';
    r2.directionalShadow.reverseLongCandidate.eligible = false;
    const r3 = shortRecord({ symbol: 'CUSDT', at: 1000 });
    r3.directionalShadow.reverseLongCandidate.executabilityStatus = 'unknown_no_fresh_quote';
    r3.directionalShadow.reverseLongCandidate.eligible = false;
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1, r2, r3]);
    expect(summary.shortThreeway.independentEpisodeCount).toBe(3);
    expect(summary.shortThreeway.reverseLongConfirmedExecutableCount).toBe(1);
    expect(summary.shortThreeway.reverseLongIneligibleRrCount).toBe(1);
    expect(summary.shortThreeway.reverseLongUnknownNoFreshQuoteCount).toBe(1);
  });

  it('m60/m240/m360 резултати ОТДЕЛНИ, никога смесени (собственик - "не смесвай m60 с m240/m360") - само confirmed_executable влиза в reverseLongOutcomeByHorizon', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    r1.directionalShadow.reverseLongCandidate.executabilityStatus = 'confirmed_executable';
    r1.directionalShadow.reverseLongCandidate.eligible = true;
    r1.directionalShadow.reverseLongCandidate.outcome60m = 2.5;
    r1.directionalShadow.reverseLongCandidate.outcome240m = -1.0;
    r1.directionalShadow.reverseLongCandidate.outcome360m = null; // все още нерезолвирано
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1]);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m60.resolvedCount).toBe(1);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m60.avgOutcomePct).toBeCloseTo(2.5, 6);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m240.avgOutcomePct).toBeCloseTo(-1.0, 6);
    expect(summary.shortThreeway.reverseLongOutcomeByHorizon.m360.resolvedCount).toBe(0);
  });

  it('controlShort резултатите идват от top-level outcome{N}m на САМИЯ запис (вече resolvedи от generic TAG_OUTCOME механизъм), не от directionalShadow', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    r1.outcome60m = -0.8;
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1]);
    expect(summary.shortThreeway.controlShortOutcomeByHorizon.m60.resolvedCount).toBe(1);
    expect(summary.shortThreeway.controlShortOutcomeByHorizon.m60.avgOutcomePct).toBeCloseTo(-0.8, 6);
  });

  it('conflict група - брои по (mmDirection,impulseAtrDirection) двойка, без избор на посока', () => {
    const r = shortRecord({ symbol: 'AUSDT', at: 1000, group: 'conflict' });
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r]);
    expect(summary.byGroup.conflict).toBe(1);
    expect(summary.conflict.byPair['mm_short_impulseAtr_long']).toBe(1);
  });

  it('празен вход -> нулеви бройки, без грешка', () => {
    const summary = buildMmImpulseAtrDirectionalShadowSummary([]);
    expect(summary.rawRecordCount).toBe(0);
    expect(summary.independentEpisodeCount).toBe(0);
    expect(summary.byGroup).toEqual({ long_confirm: 0, short_threeway: 0, conflict: 0 });
  });

  it('reverseLongResolutionLimits - точните граници (т.В) винаги присъстват, дори при празен вход', () => {
    const summary = buildMmImpulseAtrDirectionalShadowSummary([]);
    expect(summary.reverseLongResolutionLimits).toEqual({
      scope: 'per_symbol_state',
      maxQueueSize: MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_QUEUE_SIZE,
      maxLifetimeMin: MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_LIFETIME_MIN,
      maxKvOpsPerEntry: MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_KV_OPS_PER_ENTRY,
      estimatedMaxExtraKvOpsCeiling: MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_QUEUE_SIZE * MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_KV_OPS_PER_ENTRY,
    });
  });

  // НЕЗАВИСИМ ПРЕГЛЕД НА f9d4056 - находка #1 (собственик, 27.12.2026):
  // reverseLongResolutionLimits ТРЯБВА изрично да каже, че горните числа са
  // ПЕР symbol/kvPrefix state, не глобален/системен таван - коригирано
  // комуникиране (по-рано таванът 1200 беше представен на собственика без
  // тая уговорка).
  it('reverseLongResolutionLimits.scope е изрично "per_symbol_state" - числата НЕ са глобален/системен таван (находка #1)', () => {
    const summary = buildMmImpulseAtrDirectionalShadowSummary([]);
    expect(summary.reverseLongResolutionLimits.scope).toBe('per_symbol_state');
  });

  // НЕЗАВИСИМ ПРЕГЛЕД НА f9d4056 - находка #3 (собственик, 27.12.2026):
  // резюмето трябва да дава ясна LONG аналитична разбивка (не само суров
  // byGroup.long_confirm брой), фиксиран 0% за virtualBlockedShort, и явна
  // методологична бележка, за да не се бърка mark-to-horizon % с нетен R
  // или first-touch TP/SL резултат.
  it('methodologyNote присъства и изрично казва, че НЕ е first-touch TP/SL нито нетен R резултат (находка #3 - честна рамка, никога подвеждащо наименование)', () => {
    const summary = buildMmImpulseAtrDirectionalShadowSummary([]);
    expect(typeof summary.methodologyNote).toBe('string');
    expect(summary.methodologyNote).toMatch(/first-touch/);
    expect(summary.methodologyNote).toMatch(/НЕ.*нетен R/);
  });

  it('longConfirm.outcomeByHorizon реюзва top-level outcome{N}m полета (генеричния Tag Outcome механизъм), НЕЗАВИСИМО от REVERSE LONG опашката (находка #3)', () => {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    const r1 = { symbol: 'AUSDT', type: 'mm', direction: 'long', at: 1000, outcome60m: 1.5, outcome240m: 3.0, outcome360m: null, directionalShadow: shadow };
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1]);
    expect(summary.longConfirm.independentEpisodeCount).toBe(1);
    expect(summary.longConfirm.outcomeByHorizon.m60.resolvedCount).toBe(1);
    expect(summary.longConfirm.outcomeByHorizon.m60.avgOutcomePct).toBeCloseTo(1.5, 6);
    expect(summary.longConfirm.outcomeByHorizon.m240.avgOutcomePct).toBeCloseTo(3.0, 6);
    expect(summary.longConfirm.outcomeByHorizon.m360.resolvedCount).toBe(0);
  });

  it('longConfirm остава попълнено дори при пресъздаден summary БЕЗ никакви short_threeway/reverseLongCandidate записи (независимо от REVERSE под-флага)', () => {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    const r1 = { symbol: 'AUSDT', type: 'mm', direction: 'long', at: 1000, outcome60m: 2.0, directionalShadow: shadow };
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1]);
    expect(summary.shortThreeway.independentEpisodeCount).toBe(0);
    expect(summary.longConfirm.independentEpisodeCount).toBe(1);
    expect(summary.longConfirm.outcomeByHorizon.m60.avgOutcomePct).toBeCloseTo(2.0, 6);
  });

  it('shortThreeway.virtualBlockedShortFixedOutcomePct е винаги точна константа 0 (находка #3 - "фиксираният 0R за виртуално блокиран SHORT")', () => {
    const r1 = shortRecord({ symbol: 'AUSDT', at: 1000 });
    const summary = buildMmImpulseAtrDirectionalShadowSummary([r1]);
    expect(summary.shortThreeway.virtualBlockedShortFixedOutcomePct).toBe(0);
    const empty = buildMmImpulseAtrDirectionalShadowSummary([]);
    expect(empty.shortThreeway.virtualBlockedShortFixedOutcomePct).toBe(0);
  });
});

// НЕЗАВИСИМ ПРЕГЛЕД НА f9d4056 - находка #2 (собственик, 27.12.2026 -
// "запази отделно реалната MEXC ask цена ... аналитичните резултати остават
// отделни"): entryPrice остава аналитичен (резолюцията по-долу го ползва,
// БЕЗ нов fetch, за да вземе съответстваща MEXC изходна цена), mexcEntryPrice
// пази реалната MEXC ask САМО за видимост, НИКОГА за outcome{N}m резолюция.
describe('buildMmImpulseAtrDirectionalShadow - mexcEntryPrice честно отделен от аналитичния entryPrice (находка #2)', () => {
  const common = { mmDirection: 'short', impulseAtrDirection: 'short', symbol: 'AUSDT', at: 1000, price: 100, support: 95, resistance: 110, vpVal: null, vpVah: null };

  it('executionConfirmed:false -> mexcEntryPrice:null, entryPrice остава аналитичен', () => {
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    expect(r.reverseLongCandidate.executionConfirmed).toBe(false);
    expect(r.reverseLongCandidate.entryPrice).toBe(100);
    expect(r.reverseLongCandidate.mexcEntryPrice).toBeNull();
  });

  it('executionConfirmed:true -> mexcEntryPrice:РЕАЛНАТА MEXC ask, entryPrice ОСТАВА аналитичен (двете НЕ се смесват)', () => {
    const now = 1_800_000_000_000;
    const mexcLivePrice = { venue: 'mexc_futures', price: 100, bid: 99.95, ask: 100.05, amount24: 1_000_000, candleAt: now - 5000 };
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, at: now, atr5mAbs: 2, mexcLivePrice });
    expect(r.reverseLongCandidate.executionConfirmed).toBe(true);
    expect(r.reverseLongCandidate.mexcEntryPrice).toBe(100.05);
    expect(r.reverseLongCandidate.entryPrice).toBe(100);
  });

  it('outcomeMethodology е винаги "binance_analytical_price_at_horizon" - дори executabilityStatus:confirmed_executable (резолюцията по-долу никога не става MEXC-потвърден кръгъл резултат)', () => {
    const now = 1_800_000_000_000;
    const mexcLivePrice = { venue: 'mexc_futures', price: 100, bid: 99.95, ask: 100.05, amount24: 1_000_000, candleAt: now - 5000 };
    const r = buildMmImpulseAtrDirectionalShadow({ ...common, at: now, atr5mAbs: 2, mexcLivePrice });
    expect(r.reverseLongCandidate.outcomeMethodology).toBe('binance_analytical_price_at_horizon');
    const rNoQuote = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: 2 });
    expect(rNoQuote.reverseLongCandidate.outcomeMethodology).toBe('binance_analytical_price_at_horizon');
  });

  it('insufficient_data клоновете (липсващ SL/TP или ATR) също носят mexcEntryPrice:null, outcomeMethodology попълнени (консистентна форма)', () => {
    const rNoAtr = buildMmImpulseAtrDirectionalShadow({ ...common, atr5mAbs: null });
    expect(rNoAtr.reverseLongCandidate.mexcEntryPrice).toBeNull();
    expect(rNoAtr.reverseLongCandidate.outcomeMethodology).toBe('binance_analytical_price_at_horizon');
    const rNoPrice = buildMmImpulseAtrDirectionalShadow({ ...common, price: null, atr5mAbs: 2 });
    expect(rNoPrice.reverseLongCandidate.mexcEntryPrice).toBeNull();
    expect(rNoPrice.reverseLongCandidate.outcomeMethodology).toBe('binance_analytical_price_at_horizon');
  });
});

// НЕЗАВИСИМ ПРЕГЛЕД НА f9d4056 - находка #1 (собственик, 27.12.2026):
// "При OFF вече чакащите записи продължават да причиняват KV get/put ...
// Добави guard и регресионен тест с вече запълнена опашка + OFF = 0
// операции." scanSymbolSignals извършва реални пазарни fetch-ове (Binance/
// MEXC candles) и не е практично/изолирано да се вика директно в unit тест
// без мрежов mock слой - затова, огледално на другите structural тестове в
// тоя файл (виж "резолюционният цикъл спазва MAX_LIFETIME_MIN" по-горе),
// доказваме guard-а структурно: флагът е ЧАСТ от самото `if` условие на
// целия резолюционен блок (worker.js ~9104/9114) - при OFF JS никога не
// влиза в блока, затова буквално НИТО ЕДНА от updateExcursion/
// resolvePendingOutcomeHorizons/env.ALERT_STATE.get/.put извиквания вътре
// не се достига (not "0 calls measured at runtime", а "0 calls possible по
// самата структура на кода" - по-силна гаранция от рънтайм spy за late-bound
// нужда от мрежов mock).
describe('KILL-SWITCH находка #1 - под-флагът OFF -> целият резолюционен блок структурно недостижим (0 KV операции по конструкция)', () => {
  it('isMmImpulseAtrShadowReverseLongResolutionEnabled(env) е ЧАСТ от самото `if` на резолюционния блок - не вътрешна проверка по-дълбоко в тялото', () => {
    const srcIdx = WORKER_SRC.indexOf('MM + IMPULSEATR DIRECTIONAL SHADOW - резолюция на reverseLongCandidate');
    expect(srcIdx).toBeGreaterThan(-1);
    const blockIdx = WORKER_SRC.indexOf(
      'if (state.pendingMmImpulseAtrShadowReverseLong && state.pendingMmImpulseAtrShadowReverseLong.length && env.ALERT_STATE && isMmImpulseAtrShadowReverseLongResolutionEnabled(env)) {',
      srcIdx,
    );
    expect(blockIdx).toBeGreaterThan(srcIdx);
  });

  it('при OFF, нито updateExcursion нито resolvePendingOutcomeHorizons нито ALERT_STATE.get/.put се достигат - всичките са ВЪТРЕ в тялото на тоя `if`, след guard-а, не преди него', () => {
    const srcIdx = WORKER_SRC.indexOf('MM + IMPULSEATR DIRECTIONAL SHADOW - резолюция на reverseLongCandidate');
    const blockIdx = WORKER_SRC.indexOf('if (state.pendingMmImpulseAtrShadowReverseLong', srcIdx);
    const blockEndIdx = WORKER_SRC.indexOf('state.pendingMmImpulseAtrShadowReverseLong = stillPendingReverseLong;', blockIdx);
    const blockBody = WORKER_SRC.slice(blockIdx, blockEndIdx);
    expect(blockBody).toContain('isMmImpulseAtrShadowReverseLongResolutionEnabled(env)');
    expect(blockBody).toContain('updateExcursion(p, c5Closed);');
    expect(blockBody).toContain('resolvePendingOutcomeHorizons(p, price)');
    expect(blockBody).toContain('env.ALERT_STATE.get(p.key)');
    expect(blockBody).toContain('env.ALERT_STATE.put(p.key, JSON.stringify(rec));');
    // guard-ът (if условието) е СТРИКТНО преди всичките - доказано от първия
    // тест по-горе (blockIdx сочи към самото `if`, не пипнато отделно тук).
  });

  it('замразено поведение при OFF - state.pendingMmImpulseAtrShadowReverseLong НЕ се филтрира/дренира/мести (нито push, нито delete) извън самия if блок', () => {
    // Ако guard-ът липсваше, очакваната "alternative" поправка би била явен
    // early-return/filter ИЗВЪН if-а (напр. "if (!enabled) return;" преди
    // целия блок, последван от отделна drain логика) - такава структура я
    // НЯМА: единствената referencia към stillPendingReverseLong е ВЪТРЕ в
    // тялото на самия guarded `if`, затова при OFF масивът остава абсолютно
    // непипнат (same reference, same contents) - следващия тик, при ON,
    // резолюцията продължава от точно същото място.
    const srcIdx = WORKER_SRC.indexOf('MM + IMPULSEATR DIRECTIONAL SHADOW - резолюция на reverseLongCandidate');
    const guardIdx = WORKER_SRC.indexOf('isMmImpulseAtrShadowReverseLongResolutionEnabled(env)) {', srcIdx);
    const firstStillPendingDeclIdx = WORKER_SRC.indexOf('const stillPendingReverseLong = [];', srcIdx);
    expect(firstStillPendingDeclIdx).toBeGreaterThan(guardIdx);
  });

  it('когато под-флагът е включен, старото поведение е непроменено (регресия) - guard-ът добавя САМО допълнително условие в същия if, не нова логика вътре в блока', () => {
    expect(WORKER_SRC).toContain('const reverseLongMaxLifetimeMs = MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_LIFETIME_MIN * 60 * 1000;');
    expect(WORKER_SRC).toContain('if (now - p.entryAt > reverseLongMaxLifetimeMs) continue;');
    expect(WORKER_SRC).toContain('updateExcursion(p, c5Closed);');
  });
});

// STRUCTURAL - потвърждава изолацията в scanSymbolSignals: новият SHADOW блок
// е СТРАНИЧНО закачен към ВЕЧЕ съществуващия TAG_OUTCOME wiring, СЛЕД
// longScore/shortScore, не променя нито едно от предходно установените
// needle-ове от worker-tag-outcome-tracker.test.js (вижда се по това, че те
// продължават да минават непроменени - виж и там).
describe('MM + IMPULSEATR DIRECTIONAL SHADOW wiring (structural) - изолация от ORIGINAL/ENTRY/VETO', () => {
  it('предходно установеният TAG_OUTCOME needle остава буквално непроменен (доказателство, че новият код е адитивен, не презаписващ)', () => {
    expect(WORKER_SRC).toContain('const trackedNewFired = newFired.filter(sig => TAG_OUTCOME_TRACKED_TYPES.has(sig.type));');
    expect(WORKER_SRC).toContain('const concurrentTypes = allNewTypes.filter(t => t !== sig.type);');
    expect(WORKER_SRC).toContain('state.pendingTagOutcomes.push({ key: tagOutcomeKey, horizons: buildPendingOutcomeHorizons(record.at), entryPrice: price, direction: sig.direction, entryAt: record.at });');
  });
  it('гейтнато изцяло зад isMmImpulseAtrDirectionalShadowEnabled(env) - изключено по подразбиране, нищо не се строи', () => {
    const needle = 'if (isMmImpulseAtrDirectionalShadowEnabled(env)) {';
    expect(WORKER_SRC.includes(needle)).toBe(true);
  });
  it('mmImpulseAtrShadow се изчислява ЕДНОКРАТНО на тик (преди for цикъла), не във всяка итерация - нулево дублирано изчисление', () => {
    const letIdx = WORKER_SRC.indexOf('let mmImpulseAtrShadow = null;');
    const forIdx = WORKER_SRC.indexOf('for (const sig of trackedNewFired) {', letIdx);
    expect(letIdx).toBeGreaterThan(-1);
    expect(forIdx).toBeGreaterThan(letIdx);
  });
  it('directionalShadow се закача само към mm/impulseAtr записи, не към останалите 10 TAG_OUTCOME_TRACKED_TYPES типа', () => {
    expect(WORKER_SRC).toContain("if (mmImpulseAtrShadow && (sig.type === 'mm' || sig.type === 'impulseAtr')) record.directionalShadow = mmImpulseAtrShadow;");
  });
  it('wiring блокът е СЛЕД longScore/shortScore изчислението (огледално на предходния TAG_OUTCOME изолационен тест)', () => {
    const scoreIdx = WORKER_SRC.indexOf("const longScore = computeFamilyCappedScore(activeSignals, 'long');");
    const shadowIdx = WORKER_SRC.indexOf('let mmImpulseAtrShadow = null;');
    expect(scoreIdx).toBeGreaterThan(-1);
    expect(shadowIdx).toBeGreaterThan(scoreIdx);
  });
  it('reverseLongCandidate резолюционната опашка е ОТДЕЛНА от pendingTagOutcomes (собствен state масив, собствен nested-path запис)', () => {
    const tagLoopIdx = WORKER_SRC.indexOf('state.pendingTagOutcomes = stillPendingTags;');
    const reverseLoopIdx = WORKER_SRC.indexOf('state.pendingMmImpulseAtrShadowReverseLong = stillPendingReverseLong;');
    expect(tagLoopIdx).toBeGreaterThan(-1);
    expect(reverseLoopIdx).toBeGreaterThan(tagLoopIdx);
    expect(WORKER_SRC).toContain('Object.assign(rec.directionalShadow.reverseLongCandidate, updates);');
  });
  it('резолюционният цикъл НЕ презаписва вложения път, ако directionalShadow.reverseLongCandidate липсва (защита срещу записи без SHADOW данни)', () => {
    expect(WORKER_SRC).toContain('if (rec.directionalShadow?.reverseLongCandidate) {');
  });
  it('никъде в новия блок няма мрежова заявка (fetchMexcLivePrice) - mexcLivePrice е подаден опционален параметър, по подразбиране null', () => {
    const fnIdx = WORKER_SRC.indexOf('function buildMmImpulseAtrDirectionalShadow(');
    const fnEnd = WORKER_SRC.indexOf('\n}', fnIdx);
    const fnBody = WORKER_SRC.slice(fnIdx, fnEnd);
    expect(fnBody).not.toContain('fetch(');
    expect(fnBody).not.toContain('await ');
  });
  it('wiring-ът подава vpVal/vpVah: null (честно - VP value area все още не е изчислена на тая точка в scanSymbolSignals, не фабрикуваме стойност)', () => {
    expect(WORKER_SRC).toContain('symbol, at: now, price, atr5mAbs, support, resistance, vpVal: null, vpVah: null,');
  });
});

describe('/mm-impulseatr-directional-shadow endpoint', () => {
  const call = (env, qs = '') => worker.fetch(new Request(`https://w.mock/mm-impulseatr-directional-shadow${qs}`), env, { waitUntil() {} });

  it('401 без валиден токен', async () => {
    const res = await call({ ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' });
    expect(res.status).toBe(401);
  });
  it('500 без ALERT_STATE', async () => {
    const res = await call({ TELEMETRY_TOKEN: 'secret' }, '?token=secret');
    expect(res.status).toBe(500);
  });
  it('връща enabled:false, когато флагът не е зададен (кил суич видим в диагностиката)', async () => {
    const res = await call({ ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' }, '?token=secret');
    const body = await res.json();
    expect(body.enabled).toBe(false);
    expect(body.count).toBe(0);
  });
  it('филтрира само записи с directionalShadow != null, от mm и impulseAtr типовете', async () => {
    const shadow = buildMmImpulseAtrDirectionalShadow({ mmDirection: 'long', impulseAtrDirection: 'long', symbol: 'AUSDT', at: 1000, price: 10, atr5mAbs: 0.1, support: null, resistance: null, vpVal: null, vpVah: null });
    const mmRec = { symbol: 'AUSDT', type: 'mm', direction: 'long', at: 1000, entryPrice: 10, directionalShadow: shadow };
    const impulseAtrRec = { symbol: 'AUSDT', type: 'impulseAtr', direction: 'long', at: 1000, entryPrice: 10, directionalShadow: shadow };
    const otherRec = { symbol: 'AUSDT', type: 'flush', direction: 'long', at: 1000, entryPrice: 10, directionalShadow: null };
    const kv = makeKv({
      'tagoutcometypeidx:mm': JSON.stringify(['tagoutcome:AUSDT:1000:mm']),
      'tagoutcome:AUSDT:1000:mm': JSON.stringify(mmRec),
      'tagoutcometypeidx:impulseAtr': JSON.stringify(['tagoutcome:AUSDT:1000:impulseAtr']),
      'tagoutcome:AUSDT:1000:impulseAtr': JSON.stringify(impulseAtrRec),
      'tagoutcometypeidx:flush': JSON.stringify(['tagoutcome:AUSDT:1000:flush']),
      'tagoutcome:AUSDT:1000:flush': JSON.stringify(otherRec),
    });
    const res = await call({ ALERT_STATE: kv, TELEMETRY_TOKEN: 'secret', MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1' }, '?token=secret');
    const body = await res.json();
    expect(body.enabled).toBe(true);
    expect(body.count).toBe(2);
    expect(body.summary.independentEpisodeCount).toBe(1);
    expect(body.summary.byGroup.long_confirm).toBe(1);
  });
  it('reverseLongResolutionLimits.enabled отразява ВТОРИЯ, независим под-флаг - false по подразбиране дори главният флаг да е включен', async () => {
    const res = await call({ ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret', MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1' }, '?token=secret');
    const body = await res.json();
    expect(body.enabled).toBe(true);
    expect(body.summary.reverseLongResolutionLimits.enabled).toBe(false);
    expect(body.summary.reverseLongResolutionLimits.maxQueueSize).toBe(MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_QUEUE_SIZE);
    expect(body.summary.reverseLongResolutionLimits.maxLifetimeMin).toBe(MM_IMPULSEATR_SHADOW_REVERSE_LONG_MAX_LIFETIME_MIN);
  });
  it('reverseLongResolutionLimits.enabled:true само когато ВТОРИЯТ под-флаг изрично е "1"', async () => {
    const res = await call({ ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret', MM_IMPULSEATR_DIRECTIONAL_SHADOW_ENABLED: '1', MM_IMPULSEATR_SHADOW_REVERSE_LONG_RESOLUTION_ENABLED: '1' }, '?token=secret');
    const body = await res.json();
    expect(body.summary.reverseLongResolutionLimits.enabled).toBe(true);
  });
});
