// LIQ SOFTENED - SHADOW ЕКСПЕРИМЕНТ (19.12.2026, т.3 от директивата: "Внедри
// експериментален вариант на SOFTENED с минимална gravity дистанция 0,12%, в
// паралелен SHADOW режим, за сравнение с настоящата логика"). Покрива
// calcLiqSoftenedShadowExperiment - ЧИСТО SHADOW, никога не влиза в
// calcLiqVeto/calcLiqVetoDetail (живата логика, т.4 - "запази действащите
// правила, докато експерименталният вариант покаже реално предимство").
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { calcLiqVetoDetail, calcLiqSoftenedShadowExperiment } from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

const bullish = { bullish: true, bearish: false };
const neutral = { bullish: false, bearish: false };

describe('calcLiqSoftenedShadowExperiment - разлика срещу живата calcLiqVetoDetail', () => {
  it('watch tier, НО |gravityDistancePct| < 0.12% -> shadow НЕ би смекчил (би veto-нал), докато живата логика смекчава', () => {
    const live = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', setupMode: 'trend_continuation' });
    expect(live.softened).toBe(true);
    expect(live.veto).toBe(false);

    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', gravityDistancePct: 0.05, setupMode: 'trend_continuation' });
    expect(shadow.wouldSoften).toBe(false);
    expect(shadow.wouldVeto).toBe(true);
  });

  it('watch tier И |gravityDistancePct| >= 0.12% -> shadow СЪЩО смекчава, съгласен с живата логика', () => {
    const live = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', setupMode: 'trend_continuation' });
    expect(live.softened).toBe(true);

    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', gravityDistancePct: 0.12, setupMode: 'trend_continuation' });
    expect(shadow.wouldSoften).toBe(true);
    expect(shadow.wouldVeto).toBe(false);
  });

  it('границата е included (0.12 точно минава, не стриктно по-голямо)', () => {
    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'short', cascade: neutral, hasData: true, gravityDirection: 'long', gravityTier: 'watch', gravityDistancePct: -0.12, setupMode: 'trend_continuation' });
    expect(shadow.wouldSoften).toBe(true);
  });

  it('отрицателна дистанция под прага (abs стойност) -> НЕ смекчава', () => {
    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'short', cascade: neutral, hasData: true, gravityDirection: 'long', gravityTier: 'watch', gravityDistancePct: -0.08, setupMode: 'trend_continuation' });
    expect(shadow.wouldSoften).toBe(false);
    expect(shadow.wouldVeto).toBe(true);
  });

  it('gravityDistancePct=null (липсващи данни) -> НЕ смекчава ("нямаме данни" никога не минава прага)', () => {
    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', gravityDistancePct: null, setupMode: 'trend_continuation' });
    expect(shadow.wouldSoften).toBe(false);
    expect(shadow.wouldVeto).toBe(true);
  });

  it('confirmed tier (по-силен от watch) никога не се смекчава нито живо, нито shadow - твърд veto и в двата', () => {
    const live = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'confirmed', setupMode: 'trend_continuation' });
    expect(live.softened).toBe(false);
    expect(live.veto).toBe(true);

    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'confirmed', gravityDistancePct: 5, setupMode: 'trend_continuation' });
    expect(shadow.wouldSoften).toBe(false);
    expect(shadow.wouldVeto).toBe(true);
  });

  it('CASCADE против - твърд veto ВИНАГИ, дистанцията не го спасява (shadow)', () => {
    const bearishCascade = { bullish: false, bearish: true };
    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'long', cascade: bearishCascade, hasData: true, gravityDirection: 'short', gravityTier: 'watch', gravityDistancePct: 10, setupMode: 'trend_continuation' });
    expect(shadow.wouldVeto).toBe(true);
    expect(shadow.wouldSoften).toBe(false);
  });

  it('mean_reversion setupMode - shadow никога не смекчава (огледално на живата логика - само TREND CONTINUATION)', () => {
    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: 'short', gravityTier: 'watch', gravityDistancePct: 5, setupMode: 'mean_reversion' });
    expect(shadow.wouldSoften).toBe(false);
  });

  it('adaptive_short setupMode - shadow никога не смекчава (огледално на живата логика)', () => {
    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'short', cascade: neutral, hasData: true, gravityDirection: 'long', gravityTier: 'watch', gravityDistancePct: 5, setupMode: 'adaptive_short' });
    expect(shadow.wouldSoften).toBe(false);
  });

  it('няма gravity против посоката (gravityTier none) -> нито veto, нито softened в нито един вариант', () => {
    const live = calcLiqVetoDetail({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: null, gravityTier: 'none', setupMode: 'trend_continuation' });
    expect(live.veto).toBe(false);
    expect(live.softened).toBe(false);
    const shadow = calcLiqSoftenedShadowExperiment({ direction: 'long', cascade: neutral, hasData: true, gravityDirection: null, gravityTier: 'none', gravityDistancePct: null, setupMode: 'trend_continuation' });
    expect(shadow.wouldVeto).toBe(false);
    expect(shadow.wouldSoften).toBe(false);
  });
});

describe('SHADOW експериментът НИКОГА не променя живата логика (структурна проверка на source-а)', () => {
  it('calcLiqVeto/calcLiqVetoDetail дефинициите не реферират calcLiqSoftenedShadowExperiment или LIQ_SOFTENED_SHADOW_MIN_DISTANCE_PCT', () => {
    const liqVetoDetailSrc = workerSrc.slice(
      workerSrc.indexOf('function calcLiqVetoDetail'),
      workerSrc.indexOf('function calcLiqVeto('),
    );
    expect(liqVetoDetailSrc).not.toMatch(/calcLiqSoftenedShadowExperiment|LIQ_SOFTENED_SHADOW_MIN_DISTANCE_PCT/);
  });
  it('calcEntryTrigger wiring-ът на TREND CONTINUATION взема liqVeto от calcLiqVetoExperimentalV2 (liqVetoV2.veto), НЕ от liqSoftenedShadow012 или liqVetoDetail (25.12.2026, "ОКОНЧАТЕЛНО ОДОБРЕН ВАРИАНТ 2")', () => {
    const idx = workerSrc.indexOf("const liqVetoV2 = liqLiveEnabled\n      ? calcLiqVetoExperimentalV2({ direction: entryDirection, cascade: liquidationCascade, hasData: liquidationHasData })\n      : { veto: false, cascadeAgainst: false, dataAvailable: null };\n    const liqVeto = liqVetoV2.veto;");
    expect(idx).toBeGreaterThan(-1);
  });
});
