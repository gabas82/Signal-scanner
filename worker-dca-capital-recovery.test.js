// DCA CAPITAL RECOVERY STRATEGY - собствена независима теория (2026-11-30,
// "не ограничавай изследването до нашите предложени комбинации, очаквам
// твоята независима теория и аргументирано сравнение"). Покрива:
// (A) buildCapitalRecoveryDcaLadder - затворената формула за addAmount
//     (решена за фиксиран target bounce%), LONG/SHORT, safety freeze.
// (B) computeDcaRequiredBouncePct - LONG/SHORT знак.
// (C) compareDcaCapitalStrategies - срещу production calcDCALevels, на
//     СЪЩИТЕ trigger цени.
// (D) /dca-capital-recovery ендпойнт.
import { describe, it, expect } from 'vitest';
import {
  buildCapitalRecoveryDcaLadder, computeDcaRequiredBouncePct, compareDcaCapitalStrategies,
  calcDCALevels,
} from './worker/worker.js';
import worker from './worker/worker.js';

describe('(A) buildCapitalRecoveryDcaLadder', () => {
  it('невалиден вход -> null', () => {
    expect(buildCapitalRecoveryDcaLadder({ entryPrice: null, side: 'long', triggerPrices: [90] })).toBeNull();
    expect(buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'sideways', triggerPrices: [90] })).toBeNull();
    expect(buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'long', triggerPrices: [] })).toBeNull();
    expect(buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'long', triggerPrices: [90], targetBouncePct: 0 })).toBeNull();
  });

  it('LONG - всяко ниво постига ТОЧНО targetBouncePct bounce до breakeven', () => {
    const steps = buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'long', symbol: 'THE', triggerPrices: [80, 60], targetBouncePct: 5 });
    expect(steps).toHaveLength(3);
    expect(steps[0].step).toBe(0);
    expect(steps[0].avgPrice).toBe(100);
    expect(steps[1].requiredBouncePct).toBeCloseTo(5, 5);
    expect(steps[2].requiredBouncePct).toBeCloseTo(5, 5);
    // avgPrice след ниво 1 трябва да е ТОЧНО triggerPrice*(1+b)
    expect(steps[1].avgPrice).toBeCloseTo(80 * 1.05, 5);
    expect(steps[2].avgPrice).toBeCloseTo(60 * 1.05, 5);
  });

  it('SHORT - симетрично (avg под triggerPrice, bounce НАДОЛУ)', () => {
    const steps = buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'short', symbol: 'THE', triggerPrices: [120, 140], targetBouncePct: 5 });
    expect(steps[1].avgPrice).toBeCloseTo(120 * 0.95, 5);
    expect(steps[1].requiredBouncePct).toBeCloseTo(5, 5);
    expect(steps[2].avgPrice).toBeCloseTo(140 * 0.95, 5);
    expect(steps[2].requiredBouncePct).toBeCloseTo(5, 5);
  });

  it('addAmount расте super-линейно при дълбочина (капиталова "цена" на фиксиран bounce)', () => {
    const steps = buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'long', symbol: 'THE', triggerPrices: [80, 60, 40], targetBouncePct: 5 });
    const applicableAdds = steps.filter(s => s.applicable && s.step > 0).map(s => s.addAmount);
    for (let i = 1; i < applicableAdds.length; i++) expect(applicableAdds[i]).toBeGreaterThan(applicableAdds[i - 1]);
  });

  it('невалидна посока на trigger (над avg за LONG) -> inapplicable, не чупи-замразява', () => {
    const steps = buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'long', symbol: 'THE', triggerPrices: [110, 60], targetBouncePct: 5 });
    expect(steps[1].applicable).toBe(false);
    expect(steps[1].reason).toBe('invalid_trigger_price');
    expect(steps[2].applicable).toBe(false); // замразено - НЕ продължава след първия невалиден trigger
  });

  it('ниво отвъд structuralSl -> inapplicable, замразява следващите', () => {
    const steps = buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'long', symbol: 'THE', triggerPrices: [80, 60], targetBouncePct: 5, structuralSl: 75 });
    expect(steps[1].applicable).toBe(true); // 80 > 75, ОК
    expect(steps[2].applicable).toBe(false); // 60 <= 75 (SL)
    expect(steps[2].reason).toBe('beyond_structural_sl');
    expect(steps[2].totalUSDT).toBe(steps[1].totalUSDT); // замразено, не продължава да наслагва
  });

  it('ниво отвъд собствения liqPrice на ladder-а -> inapplicable (безопасност при голям targetBouncePct->голяма добавка)', () => {
    // Дълбок trigger веригa - на някое ниво добавката за фиксиран bounce% ще
    // избута avgPrice толкова близо до P, че liqPrice ще настигне следващия trigger.
    const steps = buildCapitalRecoveryDcaLadder({ entryPrice: 100, side: 'long', symbol: 'THE', triggerPrices: [76, 60, 39], targetBouncePct: 5 });
    const inapplicable = steps.find(s => !s.applicable && s.step > 0);
    expect(inapplicable).toBeTruthy();
    expect(inapplicable.reason).toBe('beyond_liquidation');
  });
});

describe('(B) computeDcaRequiredBouncePct', () => {
  it('невалиден вход -> null', () => {
    expect(computeDcaRequiredBouncePct(null, 100, 'long')).toBeNull();
    expect(computeDcaRequiredBouncePct(100, 0, 'long')).toBeNull();
  });
  it('LONG - avgPrice над triggerPrice', () => {
    expect(computeDcaRequiredBouncePct(105, 100, 'long')).toBeCloseTo(5, 5);
  });
  it('SHORT - avgPrice под triggerPrice', () => {
    expect(computeDcaRequiredBouncePct(95, 100, 'short')).toBeCloseTo(5, 5);
  });
});

describe('(C) compareDcaCapitalStrategies - срещу production calcDCALevels, на СЪЩИТЕ trigger цени', () => {
  it('невалиден вход -> null', () => {
    expect(compareDcaCapitalStrategies({ entryPrice: null, side: 'long' })).toBeNull();
  });

  it('връща по 1 ред за всяко от production DCA1/DCA2/DCA3 нивата, на ИДЕНТИЧНИТЕ trigger цени', () => {
    const cmp = compareDcaCapitalStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', targetBouncePct: 5 });
    const prodLadder = calcDCALevels(100, 'long', 'THE');
    expect(cmp.rows).toHaveLength(3);
    cmp.rows.forEach((row, i) => {
      expect(row.triggerPrice).toBe(prodLadder[i + 1].levelPrice);
      expect(row.production.totalUSDT).toBe(prodLadder[i + 1].totalUSDT);
    });
  });

  it('capital-recovery постига ПОСТОЯНЕН 5% bounce на всяко приложимо ниво, production bounce% РАСТЕ с дълбочината', () => {
    const cmp = compareDcaCapitalStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', targetBouncePct: 5 });
    const applicableRows = cmp.rows.filter(r => r.capitalRecovery?.applicable);
    applicableRows.forEach(r => expect(r.capitalRecovery.requiredBouncePct).toBeCloseTo(5, 4));
    expect(cmp.rows[1].production.requiredBouncePct).toBeGreaterThan(cmp.rows[0].production.requiredBouncePct);
    expect(cmp.rows[2].production.requiredBouncePct).toBeGreaterThan(cmp.rows[1].production.requiredBouncePct);
  });

  it('capital-recovery изисква РЯЗКО повече капитал от production за фиксиран малък bounce% при дълбочина (капиталовата "цена" на теорията)', () => {
    const cmp = compareDcaCapitalStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', targetBouncePct: 5 });
    expect(cmp.rows[0].capitalDeltaUsdt).toBeGreaterThan(0);
    expect(cmp.rows[1].capitalDeltaUsdt).toBeGreaterThan(cmp.rows[0].capitalDeltaUsdt);
  });

  it('по-голям targetBouncePct изисква ПО-МАЛКО капитал (обратна зависимост)', () => {
    const tight = compareDcaCapitalStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', targetBouncePct: 3 });
    const loose = compareDcaCapitalStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', targetBouncePct: 10 });
    expect(loose.rows[0].capitalRecovery.totalUSDT).toBeLessThan(tight.rows[0].capitalRecovery.totalUSDT);
  });
});

describe('(D) /dca-capital-recovery ендпойнт', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/dca-capital-recovery${qs}`), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('?entryPrice=100&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('липсващ entryPrice/side -> 400', async () => {
    expect((await call('?token=tok&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(400);
  });
  it('връща сравнението с default targetBouncePct=5', async () => {
    const res = await call('?token=tok&entryPrice=100&side=long&symbol=THEUSDT', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.targetBouncePct).toBe(5);
    expect(body.rows).toHaveLength(3);
  });
  it('приема ръчен targetBouncePct + structuralSl', async () => {
    const res = await call('?token=tok&entryPrice=100&side=long&symbol=THEUSDT&targetBouncePct=8&structuralSl=70', { TELEMETRY_TOKEN: 'tok' });
    const body = await res.json();
    expect(body.targetBouncePct).toBe(8);
    expect(body.rows.some(r => r.capitalRecovery?.applicable === false)).toBe(true);
  });
});
