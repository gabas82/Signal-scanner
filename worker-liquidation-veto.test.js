// BINANCE LIQUIDATION LIVE - ЕТАП 3 (реално влияние върху ENTRY, виж доклада
// "Binance Liquidation Integration"). Тества РЕАЛНИЯ worker.js (директен ESM
// import). За разлика от Етап 1/2 (чисто информативни), тук ENTRY TRIGGER-ът
// реално може да бъде блокиран (veto) от силен Binance CASCADE или GRAVITY
// сигнал в противоположна посока - огледално на съществуващия flowVeto модел.
// Покрива:
// (A) calcLiqVeto - комбинира CASCADE (изисква hasData) и GRAVITY (не изисква
//     per-tick hasData - дълготраен профил) - НИКОГА veto от липсващи данни.
// (B) calcEntryTrigger - liqVeto wiring (самостоятелно, заедно с flowVeto,
//     vetoSource diagnostics), регресия когато liqVeto=false/омиссия.
// (C) buildTelemetryRecord - новото vetoSource поле.
// (D) Структурна проверка на wiring-а в РЕАЛНИЯ source - и MR, и TC ENTRY
//     TRIGGER блоковете изчисляват liqVeto гейтнато зад liqLiveEnabled и го
//     подават на calcEntryTrigger.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import {
  calcLiqVeto, calcLiqVetoDetail, calcLiqVetoExperimentalV2, calcFlowVeto, calcFlowBoost, calcEntryTrigger, buildTelemetryRecord,
} from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

describe('(A) calcLiqVeto - CASCADE + GRAVITY, никога от липсващи данни', () => {
  const bullish = { bullish: true, bearish: false };
  const bearish = { bullish: false, bearish: true };
  const neutral = { bullish: false, bearish: false };

  it('CASCADE против посоката + hasData=true -> veto', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: bearish, hasData: true, gravityDirection: null, gravityTier: 'none' })).toBe(true);
    expect(calcLiqVeto({ direction: 'short', cascade: bullish, hasData: true, gravityDirection: null, gravityTier: 'none' })).toBe(true);
  });
  it('CASCADE против посоката, НО hasData=false -> НЕ veto (никога от липсващи данни)', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: bearish, hasData: false, gravityDirection: null, gravityTier: 'none' })).toBe(false);
  });
  it('CASCADE потвърждава или неутрален -> НЕ veto (само противоречие блокира)', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: bullish, hasData: true, gravityDirection: null, gravityTier: 'none' })).toBe(false);
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: null, gravityTier: 'none' })).toBe(false);
  });
  it('GRAVITY tier активен (watch/confirmed) + посоката на клъстера е противоположна -> veto, НЕЗАВИСИМО от hasData', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: false, gravityDirection: 'short', gravityTier: 'watch' })).toBe(true);
    expect(calcLiqVeto({ direction: 'short', cascade: neutral, hasData: true, gravityDirection: 'long', gravityTier: 'confirmed' })).toBe(true);
  });
  it("GRAVITY tier='none' -> НЕ veto, дори посоката формално да не съвпада", () => {
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'none' })).toBe(false);
  });
  it('GRAVITY посока същата като ENTRY посоката -> НЕ veto (confirm, не against)', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'long', gravityTier: 'confirmed' })).toBe(false);
  });
  it('GRAVITY direction=null (няма профил) -> defensive, НЕ veto', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: null, gravityTier: 'watch' })).toBe(false);
  });
  it('и двата едновременно против -> veto (OR, не double-count)', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: bearish, hasData: true, gravityDirection: 'short', gravityTier: 'confirmed' })).toBe(true);
  });
  it('нищо не е против -> няма veto', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'long', gravityTier: 'watch' })).toBe(false);
  });
});

// (A2) СМЕКЧАВАНЕ (12ч LIQ доклад предложение #1, 2026-11-19) - calcLiqVetoDetail
// (не голият calcLiqVeto) - само TREND_CONTINUATION + GRAVITY против в
// по-слабия 'watch' tier (БЕЗ cascadeAgainst) минава (veto:false, softened:true).
// CASCADE остава твърд veto винаги. GRAVITY 'confirmed' tier остава твърд veto.
// MEAN REVERSION (или setupMode изобщо неподаден) - непроменено поведение.
describe('(A2) calcLiqVetoDetail - СМЕКЧАВАНЕ за TREND_CONTINUATION + GRAVITY watch', () => {
  const neutral = { bullish: false, bearish: false };
  const bearish = { bullish: false, bearish: true };

  it("trend_continuation + GRAVITY против в 'watch' tier, БЕЗ cascade -> veto:false, softened:true", () => {
    const r = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', setupMode: 'trend_continuation' });
    expect(r).toEqual({ veto: false, softened: true });
  });
  it("trend_continuation + GRAVITY против в 'confirmed' tier -> остава ТВЪРД veto (само watch се смекчава)", () => {
    const r = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'confirmed', setupMode: 'trend_continuation' });
    expect(r).toEqual({ veto: true, softened: false });
  });
  it('trend_continuation + CASCADE против (hasData=true) + GRAVITY watch против -> остава ТВЪРД veto (cascade печели)', () => {
    const r = calcLiqVetoDetail({ direction: 'long', cascade: bearish, hasData: true, gravityDirection: 'short', gravityTier: 'watch', setupMode: 'trend_continuation' });
    expect(r).toEqual({ veto: true, softened: false });
  });
  it("mean_reversion + GRAVITY против в 'watch' tier -> НЕ се смекчава (доклад предложение #2 - запазено непроменено)", () => {
    const r = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', setupMode: 'mean_reversion' });
    expect(r).toEqual({ veto: true, softened: false });
  });
  it('setupMode неподаден (стари call-сайтове) -> твърд veto, никаква промяна в поведението', () => {
    const r = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch' });
    expect(r).toEqual({ veto: true, softened: false });
  });
  it('trend_continuation + GRAVITY watch, НО посоката съвпада (не е against) -> veto:false, softened:false (няма какво да се смекчава)', () => {
    const r = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'long', gravityTier: 'watch', setupMode: 'trend_continuation' });
    expect(r).toEqual({ veto: false, softened: false });
  });
  it('calcLiqVeto (голият boolean wrapper) връща точно .veto от calcLiqVetoDetail - включително в softened случая', () => {
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', setupMode: 'trend_continuation' })).toBe(false);
  });
});

// (A3) calcLiqVetoExperimentalV2 (25.12.2026, собственик, "ОКОНЧАТЕЛНО
// ОДОБРЕН ВАРИАНТ 2") - GRAVITY спира да бъде самостоятелна причина за veto.
// Единствено CASCADE-against (hasData===true) произвежда veto:true - във
// ВСИЧКИ случаи, в които старата calcLiqVeto/calcLiqVetoDetail би veto-нала
// само заради GRAVITY (всеки tier - watch, confirmed), новата функция НЕ
// блокира. CASCADE-against поведението остава идентично на старата логика.
describe('(A3) calcLiqVetoExperimentalV2 - GRAVITY вече НЕ е самостоятелен veto', () => {
  const neutral = { bullish: false, bearish: false };
  const bearish = { bullish: false, bearish: true };
  const bullish = { bullish: true, bearish: false };

  it('CASCADE против (hasData=true) -> veto:true, независимо от GRAVITY (огледално на старата логика)', () => {
    expect(calcLiqVetoExperimentalV2({ direction: 'long', cascade: bearish, hasData: true })).toEqual({ veto: true, cascadeAgainst: true, dataAvailable: true });
    expect(calcLiqVetoExperimentalV2({ direction: 'short', cascade: bullish, hasData: true })).toEqual({ veto: true, cascadeAgainst: true, dataAvailable: true });
  });
  it('CASCADE против, НО hasData=false -> veto:false (никога veto от липсващи данни, огледално на старата логика)', () => {
    expect(calcLiqVetoExperimentalV2({ direction: 'long', cascade: bearish, hasData: false })).toEqual({ veto: false, cascadeAgainst: false, dataAvailable: false });
  });
  it('GRAVITY confirmed-tier против, БЕЗ cascade -> veto:false (ТОЧНО случаят, който старата calcLiqVeto би veto-нала твърдо)', () => {
    const r = calcLiqVetoExperimentalV2({ direction: 'long', cascade: neutral, hasData: true });
    expect(r).toEqual({ veto: false, cascadeAgainst: false, dataAvailable: true });
    // Контраст: същите условия + gravityDirection/gravityTier биха veto-нали в старата calcLiqVeto.
    expect(calcLiqVeto({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'confirmed' })).toBe(true);
  });
  it('GRAVITY watch-tier против, БЕЗ cascade -> veto:false (mean_reversion/adaptive_short никога не го смекчаваха преди)', () => {
    const r = calcLiqVetoExperimentalV2({ direction: 'long', cascade: neutral, hasData: true });
    expect(r.veto).toBe(false);
  });
  it('нито CASCADE, нито GRAVITY против -> veto:false, cascadeAgainst:false', () => {
    expect(calcLiqVetoExperimentalV2({ direction: 'long', cascade: bullish, hasData: true })).toEqual({ veto: false, cascadeAgainst: false, dataAvailable: true });
  });
  // ЖОКЕР ОДИТ Т.29 (25.12.2026, допълнение на собственика) - "Липсата на
  // данни не е равнозначна на липса на противоположен риск... Отчитай
  // UNKNOWN отделно от потвърдена липса на риск." dataAvailable отличава
  // hasData!==true (UNKNOWN) от истински проверено hasData===true,cascade
  // не-против (потвърдена липса на риск) - И ДВАТА дават veto:false,
  // cascadeAgainst:false идентично (НУЛЕВА нова блокираща логика), само
  // diagnostic-полето ги различава.
  it('т.29 - hasData=false (UNKNOWN) срещу hasData=true,cascade не-против (потвърдено чисто) -> еднакъв veto:false, РАЗЛИЧНО dataAvailable', () => {
    const unknown = calcLiqVetoExperimentalV2({ direction: 'long', cascade: bearish, hasData: false });
    const confirmedClear = calcLiqVetoExperimentalV2({ direction: 'long', cascade: bullish, hasData: true });
    expect(unknown.veto).toBe(false);
    expect(confirmedClear.veto).toBe(false);
    expect(unknown.dataAvailable).toBe(false);
    expect(confirmedClear.dataAvailable).toBe(true);
  });
  it('т.29 - hasData=null -> dataAvailable:false (не самото булево null), veto непроменено false', () => {
    const r = calcLiqVetoExperimentalV2({ direction: 'long', cascade: bearish, hasData: null });
    expect(r).toEqual({ veto: false, cascadeAgainst: false, dataAvailable: false });
  });
});

describe('(B) calcEntryTrigger - liqVeto wiring, vetoSource diagnostics', () => {
  const candle5m = { open: 100, close: 97, high: 100.5, low: 96.5 }; // силна bearish свещ
  const atr5m = 1; // range=4 >= 0.5*atr - валидна trigger свещ
  const base = { direction: 'short', candle5m, atr5m, candle15m: null, atr15m: 1, structRef: 96, flowBoost: false, htfAligned: false };

  it('liqVeto=true (flowVeto=false) -> status veto, vetoSource=liq', () => {
    const r = calcEntryTrigger({ ...base, flowVeto: false, liqVeto: true });
    expect(r.status).toBe('veto');
    expect(r.vetoSource).toBe('liq');
  });
  it('flowVeto=true (liqVeto=false) -> status veto, vetoSource=flow (регресия - старото поведение непроменено)', () => {
    const r = calcEntryTrigger({ ...base, flowVeto: true, liqVeto: false });
    expect(r.status).toBe('veto');
    expect(r.vetoSource).toBe('flow');
  });
  it('и двата true -> vetoSource=both', () => {
    const r = calcEntryTrigger({ ...base, flowVeto: true, liqVeto: true });
    expect(r.status).toBe('veto');
    expect(r.vetoSource).toBe('both');
  });
  it('и двата false -> нормално ENTRY (непроменено спрямо преди Етап 3)', () => {
    const r = calcEntryTrigger({ ...base, flowVeto: false, liqVeto: false });
    expect(r.status).toBe('entry');
    expect(r.vetoSource).toBeUndefined();
  });
  it('liqVeto изрично пропуснат (стари call-сайтове/тестове без параметъра) -> default false, никаква промяна', () => {
    const { liqVeto, ...noLiqParam } = base;
    const r = calcEntryTrigger({ ...noLiqParam, flowVeto: false });
    expect(r.status).toBe('entry');
  });
});

describe('(C) buildTelemetryRecord - vetoSource поле', () => {
  const baseArgs = {
    symbol: 'BTCUSDT', direction: 'short', decision: 'veto', setupScore: 3, setupBreakdown: {},
    armedAt: Date.now(), structRef: 90, triggerClose: 88, atr5m: 1, triggerRange: 1,
    confirmation15m: null, flowState: 'neutral', setupMode: 'mean_reversion', htfAligned: null,
  };
  it('не е подадено -> vetoSource null', () => {
    expect(buildTelemetryRecord(baseArgs).vetoSource).toBeNull();
  });
  it("подадено 'liq'/'flow'/'both' -> записва се точно както е подадено", () => {
    for (const v of ['liq', 'flow', 'both']) {
      expect(buildTelemetryRecord({ ...baseArgs, vetoSource: v }).vetoSource).toBe(v);
    }
  });
  it('liqSoftVetoed неподадено -> default false (не undefined/null)', () => {
    expect(buildTelemetryRecord(baseArgs).liqSoftVetoed).toBe(false);
  });
  it("liqSoftVetoed:true -> entryQualityTier принудително 'D' (score непроменен) - доклад предложение #1, 'понижаване на confidence вместо твърд veto'", () => {
    const tcArgs = {
      symbol: 'BTCUSDT', direction: 'long', decision: 'confirmed', setupScore: 3, setupBreakdown: {},
      armedAt: Date.now(), structRef: 90, triggerClose: 90.2, atr5m: 1, triggerRange: 1,
      confirmation15m: null, flowState: 'neutral', setupMode: 'trend_continuation', htfAligned: null,
    };
    const normal = buildTelemetryRecord(tcArgs);
    expect(normal.entryQualityTier).toBe('B'); // sanity - без liqSoftVetoed, нормален tier (не D)
    expect(normal.liqSoftVetoed).toBe(false);
    const softened = buildTelemetryRecord({ ...tcArgs, liqSoftVetoed: true });
    expect(softened.entryQualityTier).toBe('D');
    expect(softened.entryQualityScore).toBe(normal.entryQualityScore);
    expect(softened.liqSoftVetoed).toBe(true);
  });
  // СУРОВИ GRAVITY ПОЛЕТА (12.12.2026, одобрено от собственика - "разширяване
  // на телеметрията със суровите Gravity Distance, Cluster USD..., включително
  // за случаите, които не достигат текущите прагове", за бъдеща калибрация на
  // LIQ_GRAVITY_PROXIMITY_PCT/LIQ_GRAVITY_CLUSTER_MIN_USD). Чисто observability
  // - НЕ участват в tier/veto решението, което е вече тествано другаде.
  it('liqGravityClusterUsd/liqGravityRawDistancePct/liqGravityRawClusterUsd неподадени -> default null', () => {
    const r = buildTelemetryRecord(baseArgs);
    expect(r.liqGravityClusterUsd).toBeNull();
    expect(r.liqGravityRawDistancePct).toBeNull();
    expect(r.liqGravityRawClusterUsd).toBeNull();
  });
  it('подадени -> записват се точно както са подадени, независимо от liqGravityTier/liqGravityDistancePct', () => {
    const r = buildTelemetryRecord({
      ...baseArgs, liqGravityTier: 'none', liqGravityDistancePct: null,
      liqGravityClusterUsd: 1850000, liqGravityRawDistancePct: 4.2, liqGravityRawClusterUsd: 1850000,
    });
    expect(r.liqGravityTier).toBe('none'); // потвърждава - суровите полета НЕ променят съществуващото tier поведение
    expect(r.liqGravityDistancePct).toBeNull();
    expect(r.liqGravityClusterUsd).toBe(1850000);
    expect(r.liqGravityRawDistancePct).toBe(4.2);
    expect(r.liqGravityRawClusterUsd).toBe(1850000);
  });
});

describe('(D) Структурна проверка на wiring-а в РЕАЛНИЯ source (MR + TC ENTRY TRIGGER)', () => {
  it('MR и TC call-сайтовете пазят голия calcLiqVeto/calcLiqVetoDetail БАЙТ-ИДЕНТИЧНИ, вече чисто SHADOW (25.12.2026, "ОКОНЧАТЕЛНО ОДОБРЕН ВАРИАНТ 2")', () => {
    const matches = workerSrc.match(/const liqVetoOldWouldVeto = liqLiveEnabled\s*\n\s*\? calcLiqVeto\(\{[^}]+\}\)\s*\n\s*: false;/g) || [];
    expect(matches).toHaveLength(1); // MR - старата логика пазена за SHADOW сравнение
  });
  it('MR и TC call-сайтовете изчисляват живото liqVeto през calcLiqVetoExperimentalV2 (GRAVITY вече не самостоятелен veto)', () => {
    const matches = [...workerSrc.matchAll(/calcLiqVetoExperimentalV2\(\{ direction: entryDirection, cascade: liquidationCascade, hasData: liquidationHasData \}\)/g)];
    expect(matches).toHaveLength(2); // по едно за MR и TC
  });
  it('TC call-сайтът изчислява liqVetoDetail през calcLiqVetoDetail със setupMode: trend_continuation (доклад предложение #1 - смекчаване)', () => {
    const matches = workerSrc.match(/const liqVetoDetail = liqLiveEnabled\s*\n\s*\? calcLiqVetoDetail\(\{[^}]*setupMode: 'trend_continuation'[^}]*\}\)\s*\n\s*: \{ veto: false, softened: false \};/g) || [];
    expect(matches).toHaveLength(1);
  });
  it('и двата calcEntryTrigger извиквания подават liqVeto параметъра', () => {
    const matches = [...workerSrc.matchAll(/structRef, flowVeto, flowBoost, htfAligned, liqVeto,/g)];
    expect(matches).toHaveLength(2);
  });
  it('и двата buildTelemetryRecord извиквания подават vetoSource от съответния entryResult/trendEntryResult', () => {
    expect(workerSrc).toContain('vetoSource: entryResult.vetoSource,');
    expect(workerSrc).toContain('vetoSource: trendEntryResult.vetoSource,');
  });
  it('TC buildTelemetryRecord подава liqSoftVetoed от liqVetoDetail.softened (MR НЕ го подава - никога не се смекчава)', () => {
    expect(workerSrc).toContain('liqSoftVetoed: liqVetoDetail.softened,');
  });
  it("LIQ_SOFTENED лог съществува, с отделен needle от LIQ_VETO/LIQ_CONFIRM (без споделен префикс - за да не обърка 12ч анализа)", () => {
    expect(workerSrc).toContain('LIQ_SOFTENED trend_continuation');
    expect(workerSrc).not.toContain('LIQ_VETO_SOFTENED');
    expect(workerSrc).not.toContain('LIQ_CONFIRM_SOFTENED');
  });
  it('LIQ_VETO/LIQ_CONFIRM/LIQ_PASS/LIQ_SOFTENED/LIQ_FREED_V2 логовете включват gravityDistancePct/cascadeBuyUsd/cascadeSellUsd - 9 реда общо', () => {
    // MR veto, MR confirm, MR pass, TC veto, TC confirm, TC pass (доклад
    // предложение #3/#4, 2026-11-22 - виж "LIQ_PASS" discussion-а) + TC
    // softened (доклад предложение #6, 2026-11-21) + MR/TC LIQ_FREED_V2
    // (25.12.2026, "ОКОНЧАТЕЛНО ОДОБРЕН ВАРИАНТ 2").
    const matches = [...workerSrc.matchAll(/gravityDistancePct=\$\{liqGravityScore\.distancePct[^}]*\}.*cascadeBuyUsd=.*cascadeSellUsd=/g)];
    expect(matches).toHaveLength(9);
  });
  it('LIQ_SOFTENED логът конкретно включва cascadeBuyUsd/cascadeSellUsd (доклад предложение #6)', () => {
    expect(workerSrc).toMatch(/LIQ_SOFTENED trend_continuation.*cascadeBuyUsd=.*cascadeSellUsd=/);
  });
  it('всичките 9 LIQ_* needle-а включват price=${price} (доклад предложение #3, 2026-11-22 - futures-only символи без spot история)', () => {
    const matches = [...workerSrc.matchAll(/cascadeSellUsd=\$\{Math\.round\(liquidationCascade\.sellSumUsd \?\? 0\)\} price=\$\{price\}/g)];
    expect(matches).toHaveLength(9);
  });
  it('LIQ_CONFIRM логва САМО при реално потвърждение (liqConfirm === "confirm"), не просто "не е no_data" (доклад предложение #4, 2026-11-22)', () => {
    const matches = [...workerSrc.matchAll(/if \(decision === 'confirmed' && record\.liqConfirm === 'confirm'\) \{/g)];
    expect(matches).toHaveLength(2); // MR + TC
    // Старото, разводняващо условие вече не трябва да съществува никъде.
    expect(workerSrc).not.toContain("record.liqConfirm != null && record.liqConfirm !== 'no_data') {\n        console.log(`LIQ_CONFIRM");
  });
  it('LIQ_PASS съществува като ОТДЕЛЕН needle за "neutral"/"against" CONFIRMED записи (доклад предложение #4, 2026-11-22)', () => {
    expect(workerSrc).toContain('LIQ_PASS mean_reversion');
    expect(workerSrc).toContain('LIQ_PASS trend_continuation');
    const matches = [...workerSrc.matchAll(/if \(decision === 'confirmed' && record\.liqConfirm != null && record\.liqConfirm !== 'no_data' && record\.liqConfirm !== 'confirm'\) \{/g)];
    expect(matches).toHaveLength(2); // MR + TC
  });
  // СУРОВО GRAVITY ИЗВИКВАНЕ С usdMin:0 (12.12.2026, одобрено от собственика)
  // - чисто диагностично, реюзва СЪЩАТА функция/state - потвърждаваме, че
  // съществува, веднъж, преди живото (филтрирано) извикване, и НЕ подменя
  // liqCluster/liqGravityScore, използвани за реалното tier/veto решение.
  it('паралелно usdMin:0 извикване съществува, СЛЕД живото (филтрирано по LIQ_GRAVITY_CLUSTER_MIN_USD) извикване', () => {
    const liveIdx = workerSrc.indexOf('const liqCluster = findNearestLiquidationCluster(state, price);');
    expect(liveIdx).toBeGreaterThan(-1);
    const rawIdx = workerSrc.indexOf('const liqGravityRawCluster = findNearestLiquidationCluster(state, price, { usdMin: 0 });', liveIdx);
    expect(rawIdx).toBeGreaterThan(liveIdx);
    const rawScoreIdx = workerSrc.indexOf('const liqGravityRawScore = calcLiquidationGravityScore({ price, cluster: liqGravityRawCluster,', rawIdx);
    expect(rawScoreIdx).toBeGreaterThan(rawIdx);
  });
  it('и двата buildTelemetryRecord извиквания подават liqGravityClusterUsd/liqGravityRawDistancePct/liqGravityRawClusterUsd', () => {
    const matches = [...workerSrc.matchAll(/liqGravityClusterUsd: liqGravityScore\.clusterUsd,\s*\n\s*liqGravityRawDistancePct: liqGravityRawScore\.distancePct, liqGravityRawClusterUsd: liqGravityRawScore\.clusterUsd,/g)];
    expect(matches).toHaveLength(2); // MR + TC
  });

  // (D2) LIQ — ОКОНЧАТЕЛНО ОДОБРЕН ВАРИАНТ 2 (25.12.2026) - GRAVITY вече не
  // самостоятелен veto в MR/TC; ADAPTIVE_SHORT изрично ИЗКЛЮЧЕН от тая
  // промяна ("т.5 от одобрението" - критична защита, виж коментара при
  // evaluateAdaptiveShortCandidate) - пази живия calcLiqVetoDetail с
  // setupMode: 'adaptive_short' непроменен, НЕ минава на calcLiqVetoExperimentalV2.
  it('ADAPTIVE_SHORT НЕ е пипнат от ВАРИАНТ 2 - calcLiqVetoDetail остава живото решение там (критична защита, "т.5")', () => {
    const idx = workerSrc.indexOf("setupMode: 'adaptive_short' })");
    expect(idx).toBeGreaterThan(-1);
    const adaptiveShortBlock = workerSrc.slice(idx - 300, idx + 300);
    expect(adaptiveShortBlock).not.toContain('calcLiqVetoExperimentalV2');
    expect(adaptiveShortBlock).toContain('calcLiqVetoDetail');
  });
  it('calcLiqVetoExperimentalV2 се ИЗВИКВА ТОЧНО 2 пъти в живия код (MR + TC), никога за adaptive_short (3-тото съвпадение е самата дефиниция)', () => {
    const matches = [...workerSrc.matchAll(/\? calcLiqVetoExperimentalV2\(\{/g)];
    expect(matches).toHaveLength(2);
  });
  it('liqFreedByExperimentalV2 - MR и TC и двата го изчисляват (oldWouldVeto && !newVeto) и го подават към buildTelemetryRecord', () => {
    const matches = [...workerSrc.matchAll(/const liqFreedByExperimentalV2 = liqLiveEnabled && liqVeto(?:OldWouldVeto|Detail\.veto) === true && liqVetoV2\.veto === false;/g)];
    expect(matches).toHaveLength(2);
    const telemetryMatches = [...workerSrc.matchAll(/\n {8}liqVetoV2, liqFreedByExperimentalV2,\n/g)];
    expect(telemetryMatches).toHaveLength(2);
  });
  it('"LIQ EXPERIMENTAL" тагът присъства и в MR, и в TC entryLines, условно само при liqFreedByExperimentalV2 - без отделно известие', () => {
    const matches = [...workerSrc.matchAll(/\.\.\.\(entryResult\.liqFreedByExperimentalV2 \? \[`🧪 LIQ EXPERIMENTAL[^\]]+\] : \[\]\),|\.\.\.\(trendEntryResult\.liqFreedByExperimentalV2 \? \[`🧪 LIQ EXPERIMENTAL[^\]]+\] : \[\]\),/g)];
    expect(matches).toHaveLength(2); // MR + TC, по една линия всяка, в СЪЩОТО известие (не ново batch.push)
  });
  it('старата calcLiqVeto/calcLiqVetoDetail логика остава напълно изчислена (SHADOW), НЕ изтрита - за сравнение по т.3 от одобрението', () => {
    expect(workerSrc).toContain('const liqVetoOldWouldVeto = liqLiveEnabled');
    expect(workerSrc).toContain('const liqVetoDetail = liqLiveEnabled');
  });
});
