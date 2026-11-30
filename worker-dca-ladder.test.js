// DCA RESEARCH EXTENSION (2026-11-30, директива на собственика - "изследователски
// варианти, не задължителни входни нива"). Строи НАД вече съществуващия
// calcDCALevels/calcLiquidationPrice/getMaintenanceRate (byte-identical копие
// от signal-logic.js, вече използван от production DCA таба на dashboard-а) -
// НЕ ги променя. Покрива:
// (A) buildDcaResearchVariants - двата именувани варианта за ПЪРВОТО DCA
//     ниво ("-40% ROI @×3" срещу "-40% реално ценово движение"), LONG/SHORT,
//     "applicable:false" отвъд структурен SL/liq.
// (B) annotateDcaLadderSafety - safety-анотация ВЪРХУ реалния production
//     изход на calcDCALevels, без да го променя.
// (C) /dca-calc ендпойнт - auth, форма на отговора.
import { describe, it, expect } from 'vitest';
import {
  calcDCALevels, buildDcaResearchVariants, annotateDcaLadderSafety,
} from './worker/worker.js';
import worker from './worker/worker.js';

describe('(A) buildDcaResearchVariants', () => {
  it("LONG - 'roi' вариант движи цената -40%/leverage(3x)=-13.33%, 'price' вариант движи -40% директно", () => {
    const v = buildDcaResearchVariants({ entryPrice: 100, side: 'long', symbol: 'THE' });
    expect(v.roi40pctAt3x.priceMovePct).toBeCloseTo(40 / 3, 6);
    expect(v.roi40pctAt3x.triggerPrice).toBeCloseTo(100 * (1 - 40 / 3 / 100), 6);
    expect(v.price40pct.priceMovePct).toBe(40);
    expect(v.price40pct.triggerPrice).toBeCloseTo(60, 6);
  });
  it('SHORT - триггерите са НАГОРЕ (движение срещу позицията)', () => {
    const v = buildDcaResearchVariants({ entryPrice: 100, side: 'short', symbol: 'THE' });
    expect(v.roi40pctAt3x.triggerPrice).toBeGreaterThan(100);
    expect(v.price40pct.triggerPrice).toBeCloseTo(140, 6);
  });
  it('и двата варианта дават avgPrice/liqPrice/riskRewardRatio, различни помежду си', () => {
    const v = buildDcaResearchVariants({ entryPrice: 100, side: 'long', symbol: 'THE', structuralSl: 10, primaryTp: 150 });
    expect(v.roi40pctAt3x.avgPrice).toBeGreaterThan(v.roi40pctAt3x.triggerPrice);
    expect(v.roi40pctAt3x.avgPrice).not.toBeCloseTo(v.price40pct.avgPrice, 2);
    expect(v.roi40pctAt3x.riskRewardRatio).toBeGreaterThan(0);
    expect(v.price40pct.riskRewardRatio).toBeGreaterThan(0);
  });
  it('ниво отвъд структурния SL -> applicable:false, reason beyond_structural_sl', () => {
    // price40pct: trigger=60; SL=65 (над 60 за LONG) -> отвъд SL
    const v = buildDcaResearchVariants({ entryPrice: 100, side: 'long', symbol: 'THE', structuralSl: 65 });
    expect(v.price40pct.applicable).toBe(false);
    expect(v.price40pct.reason).toBe('beyond_structural_sl');
  });
  it('без structuralSl/primaryTp -> риск/R:R полета null, но все пак applicable спрямо liq', () => {
    const v = buildDcaResearchVariants({ entryPrice: 100, side: 'long', symbol: 'THE' });
    expect(v.price40pct.riskPct).toBe(null);
    expect(v.price40pct.rewardPct).toBe(null);
    expect(v.price40pct.riskRewardRatio).toBe(null);
  });
  it('невалиден вход (entryPrice<=0 / лоша side) -> null', () => {
    expect(buildDcaResearchVariants({ entryPrice: 0, side: 'long', symbol: 'THE' })).toBe(null);
    expect(buildDcaResearchVariants({ entryPrice: 100, side: 'sideways', symbol: 'THE' })).toBe(null);
  });
});

describe('(B) annotateDcaLadderSafety - над реалния production calcDCALevels изход', () => {
  it('НЕ променя levelPrice/addAmount/avgPrice/liqPrice на нито едно стъпало', () => {
    const steps = calcDCALevels(100, 'long', 'THE');
    const annotated = annotateDcaLadderSafety(steps, { side: 'long' });
    annotated.forEach((a, i) => {
      expect(a.levelPrice).toBe(steps[i].levelPrice);
      expect(a.addAmount).toBe(steps[i].addAmount);
      expect(a.avgPrice).toBe(steps[i].avgPrice);
      expect(a.liqPrice).toBe(steps[i].liqPrice);
    });
  });
  it('ВХОД (step 0) винаги applicable:true', () => {
    const steps = calcDCALevels(100, 'long', 'THE');
    const annotated = annotateDcaLadderSafety(steps, { side: 'long', structuralSl: 99999 });
    expect(annotated[0].applicable).toBe(true);
  });
  it('structuralSl над DCA2 нивото (LONG) -> DCA2/DCA3 се маркират неприложими', () => {
    const steps = calcDCALevels(100, 'long', 'THE'); // DCA1=76, DCA2=60, DCA3=~39
    const annotated = annotateDcaLadderSafety(steps, { side: 'long', structuralSl: 65 });
    const dca1 = annotated.find(s => s.label === 'DCA 1');
    const dca2 = annotated.find(s => s.label === 'DCA 2');
    expect(dca1.applicable).toBe(true); // 76 > 65
    expect(dca2.applicable).toBe(false); // 60 <= 65
    expect(dca2.reason).toBe('beyond_structural_sl');
  });
  it('с подаден primaryTp -> R:R изчислен за applicable стъпала', () => {
    const steps = calcDCALevels(100, 'long', 'THE');
    const annotated = annotateDcaLadderSafety(steps, { side: 'long', structuralSl: 10, primaryTp: 150 });
    const dca1 = annotated.find(s => s.label === 'DCA 1');
    expect(dca1.riskRewardRatio).toBeGreaterThan(0);
  });
  it('SHORT - structuralSl под нивата маркира ги неприложими симетрично', () => {
    const steps = calcDCALevels(100, 'short', 'THE'); // DCA1=124, DCA2=140, DCA3=~189
    const annotated = annotateDcaLadderSafety(steps, { side: 'short', structuralSl: 135 });
    const dca1 = annotated.find(s => s.label === 'DCA 1');
    const dca2 = annotated.find(s => s.label === 'DCA 2');
    expect(dca1.applicable).toBe(true); // 124 < 135
    expect(dca2.applicable).toBe(false); // 140 >= 135
  });
});

describe('(C) /dca-calc ендпойнт', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/dca-calc${qs}`), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('?entryPrice=100&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
    expect((await call('?token=bad&entryPrice=100&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('липсващ/невалиден entryPrice или side -> 400', async () => {
    expect((await call('?token=tok&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(400);
    expect((await call('?token=tok&entryPrice=100&side=sideways', { TELEMETRY_TOKEN: 'tok' })).status).toBe(400);
  });
  it('връща firstLevelVariants + safety-анотирана fullLadder', async () => {
    const res = await call('?token=tok&entryPrice=100&side=long&symbol=THEUSDT&structuralSl=40&primaryTp=150', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.firstLevelVariants.roi40pctAt3x).toBeTruthy();
    expect(body.firstLevelVariants.price40pct).toBeTruthy();
    expect(body.fullLadder).toHaveLength(4); // ВХОД + DCA1 + DCA2 + DCA3
    expect(body.fullLadder.every(s => 'applicable' in s)).toBe(true);
  });
});
