// DYNAMIC DCA ENGINE (директива на собственика, задача "DYNAMIC DCA ENGINE / SIGNAL-SCANNER"
// + допълнение "запази съществуващия DCA CALCULATOR... ревизирай математическия модул").
//
// НЕ заменя production calcDCALevels/calcLiquidationPrice/getMaintenanceRate (signal-logic.js) -
// те се пазят НЕПРОМЕНЕНИ като "старият фиксиран модел", сравнителен контрол в тестовете.
// Строи СЪЩО НАД вече съществуващата 2026-11-30 "DCA v2" изследователска рамка в worker.js
// (buildCapitalRecoveryDcaLadder/computeDcaRequiredBouncePct/DCA_V2_STRATEGIES/
// runDcaHistoricalWalkForward) - затворената формула там (addAmount$ от targetAvg) е
// АЛГЕБРИЧНО ИДЕНТИЧНА на поисканата тук Qadd = Q*(A-T)/(T-P):
//   addAmount$ = (C - T*Q)*P/(T-P) = Q*(A-T)*P/(T-P) = Qadd*P  (C=Q*A)
// Новото тук: (1) Qadd директно в количество, не $; (2) T се извежда ДИНАМИЧНО от
// ATR/структура/бюджет, не от фиксиран targetBouncePct%; (3) пълна параметризация
// (начален марж/ливъридж/бюджет/допустима загуба - НЕ фиксирани 10/150/3x, 150 НЕ се
// прилага автоматично върху малка сметка); (4) guard за maintenance margin/risk tier/
// mark price/такси/funding/execution buffer, WAIT при непознат параметър; (5) до 5
// допълнителни входа; (6) преизчисление по РЕАЛЕН fill (вкл. частичен); (7) net-zero/
// net+1% полета; (8) динамичен SL net-lock от 3-тия вход нататък (тестов вариант),
// 75/25 частичен изход се пази като ОТДЕЛЕН тестов вариант, не подменя нищо.
//
// Без промяна по основния сигнален двигател. Без автоматично изпълнение на ордери.

const DCA_DYNAMIC_MAX_ADDITIONAL_ENTRIES = 5;

// ─── Ядро: точната формула на собственика, в БАЗОВО КОЛИЧЕСТВО (не $) ───────
// Q = текущо количество, A = текуща средна цена, P = цена на добавяне,
// T = желана нова средна цена (строго между A и P - иначе няма смисъл/знакът излиза грешен).
function calcQaddFromTarget({ Q, A, T, P }) {
  if (!(Q > 0) || !(A > 0) || !(P > 0) || !(T > 0)) return null;
  if (P === T) return null; // деление на нула - T не може да съвпада с P
  const long = P < A; // добавяне под средната -> LONG логика; над средната -> SHORT логика
  const short = P > A;
  if (!long && !short) return null;
  // T трябва да е СТРОГО между новата цена P и текущата среда A, за да излезе Qadd>0
  // физически смислено (иначе се получава отрицателно/безсмислено количество).
  const tBetween = long ? (T > P && T < A) : (T < P && T > A);
  if (!tBetween) return null;
  const qAdd = Q * (A - T) / (T - P);
  return qAdd > 0 ? qAdd : null;
}

// ─── Динамично T (желана нова средна) - ЧЕСТНО изведено от реални пазарни данни,
// подадени от caller-а (ATR, най-близко реално структурно ниво, оставащ бюджет) -
// този модул НЕ тегли нови данни сам (без увеличаване на API лимитите). Ако
// нужните данни липсват -> null (caller-ът трябва да върне WAIT, не предположение).
//
// Приоритет: (1) реално структурно ниво (SR/VP POC/HVN) в ПОЛЗА на позицията между
// P и A, ако е подадено - target=това ниво (най-честният избор, реална пазарна цел);
// (2) ако няма структурно ниво - ATR-базирана дистанция от P, мащабирана по ниво
// (по-дълбоките нива изискват по-малък ОТНОСИТЕЛЕН bounce, защото вече носят по-голям
// обем) - bouncePct(level) = clamp(atrPct * levelAtrMult[level-1], minBouncePct, maxBouncePct).
const DCA_DYNAMIC_LEVEL_ATR_MULT = [2.5, 2.0, 1.6, 1.3, 1.1]; // до 5 нива, намаляващ множител
const DCA_DYNAMIC_MIN_BOUNCE_PCT = 0.5;
const DCA_DYNAMIC_MAX_BOUNCE_PCT = 15;

function calcDynamicDcaTarget({ side, level, addPrice, atr, nearestStructureLevel, minBouncePct = DCA_DYNAMIC_MIN_BOUNCE_PCT, maxBouncePct = DCA_DYNAMIC_MAX_BOUNCE_PCT }) {
  if ((side !== 'long' && side !== 'short') || !(addPrice > 0) || !(level >= 1)) return null;
  // (1) реално структурно ниво, ако е ЗАДАДЕНО и логически в полза на позицията
  if (nearestStructureLevel != null && Number.isFinite(nearestStructureLevel) && nearestStructureLevel > 0) {
    const inFavor = side === 'long' ? nearestStructureLevel > addPrice : nearestStructureLevel < addPrice;
    if (inFavor) {
      const bouncePct = Math.abs(nearestStructureLevel - addPrice) / addPrice * 100;
      if (bouncePct >= minBouncePct && bouncePct <= maxBouncePct) {
        return { targetAvgPrice: nearestStructureLevel, bouncePct, source: 'structure' };
      }
    }
  }
  // (2) ATR-базиран fallback - изисква РЕАЛЕН ATR, никога предположение
  if (!(atr > 0)) return null;
  const mult = DCA_DYNAMIC_LEVEL_ATR_MULT[Math.min(level, DCA_DYNAMIC_LEVEL_ATR_MULT.length) - 1];
  const atrPct = atr / addPrice * 100;
  const bouncePct = Math.min(maxBouncePct, Math.max(minBouncePct, atrPct * mult));
  const targetAvgPrice = side === 'long' ? addPrice * (1 + bouncePct / 100) : addPrice * (1 - bouncePct / 100);
  return { targetAvgPrice, bouncePct, source: 'atr' };
}

// ─── Ликвидация (СЪЩАТА проста изолирана формула като production calcLiquidationPrice,
// подадена като параметър, за да не дублираме - виж signal-logic.js/worker.js) ──────────

// ─── Преизчисление на позицията от РЕАЛНИ fill-ове (вкл. частично изпълнение) -
// source of truth е СПИСЪК от действителни (price, qty, marginUsd) записи, НЕ план. ──
function recalcDcaPositionFromFills(fills) {
  if (!Array.isArray(fills) || !fills.length) return null;
  let totalQty = 0, totalNotional = 0, totalMarginUsd = 0;
  for (const f of fills) {
    if (!(f.price > 0) || !(f.qty > 0) || !(f.marginUsd > 0)) return null;
    totalQty += f.qty;
    totalNotional += f.price * f.qty;
    totalMarginUsd += f.marginUsd;
  }
  const avgPrice = totalNotional / totalQty;
  const impliedLeverage = totalNotional / totalMarginUsd;
  return { totalQty, totalNotional, totalMarginUsd, avgPrice, impliedLeverage };
}

// ─── % движение до нетна нула (покрива такси+funding) и до нетна печалба +1%
// върху ОБЩИЯ марж (не нотионал) - и двете спрямо ТЕКУЩАТА средна/позиция. ──────────
function calcNetZeroAndTargetPct({ side, avgPrice, totalQty, totalMarginUsd, feePct = 0, fundingAccruedUsd = 0, targetNetProfitPctOfMargin = 1 }) {
  if ((side !== 'long' && side !== 'short') || !(avgPrice > 0) || !(totalQty > 0) || !(totalMarginUsd > 0)) return null;
  const totalNotional = avgPrice * totalQty;
  // Приблизителна разходна основа: вход такса + изходна такса (2 крака) върху нотионала,
  // плюс вече натрупан funding (подаден като $ - знакът му вече отразява посоката).
  const roundTripFeeUsd = totalNotional * (feePct / 100) * 2;
  const costsUsd = roundTripFeeUsd + (fundingAccruedUsd || 0);
  const targetProfitUsd = totalMarginUsd * (targetNetProfitPctOfMargin / 100);
  // Цена, при която БРУТНИЯТ PnL покрива точно costsUsd (нетна нула) / costsUsd+targetProfitUsd (нетна цел)
  const priceForPnl = (pnlUsd) => side === 'long' ? avgPrice + pnlUsd / totalQty : avgPrice - pnlUsd / totalQty;
  const netZeroPrice = priceForPnl(costsUsd);
  const netTargetPrice = priceForPnl(costsUsd + targetProfitUsd);
  const pctTo = (p) => Math.abs(p - avgPrice) / avgPrice * 100;
  return {
    netZeroPrice, netZeroPct: pctTo(netZeroPrice),
    netTargetPrice, netTargetPct: pctTo(netTargetPrice),
    costsUsd, targetProfitUsd,
  };
}

// ─── Динамичен SL net-lock (ТЕСТОВ вариант) - от 3-тия вход (level>=3) нататък,
// след като всички разходи са покрити, преместваме SL на цена, която заключва
// НЕТНА печалба (не просто breakeven) - "заключване на нетна печалба" от директивата.
// НЕ се активира преди level 3 - изрично изискване. Връща null, ако позицията все още
// не е на ниво >=3 или нетната цел не е физически достижима (caller трябва да WAIT/чака).
function calcDynamicProfitLockSL({ side, level, avgPrice, totalQty, totalMarginUsd, feePct = 0, fundingAccruedUsd = 0, lockBufferPct = 0.3 }) {
  if (level < 3) return null;
  const netZero = calcNetZeroAndTargetPct({ side, avgPrice, totalQty, totalMarginUsd, feePct, fundingAccruedUsd, targetNetProfitPctOfMargin: 0 });
  if (!netZero) return null;
  // SL леко ОТВЪД нетната нула (в посока печалба) - заключва малък, но ГАРАНТИРАНО нетен resultат.
  const slPrice = side === 'long' ? netZero.netZeroPrice * (1 + lockBufferPct / 100) : netZero.netZeroPrice * (1 - lockBufferPct / 100);
  return { slPrice, basedOnNetZeroPrice: netZero.netZeroPrice, lockBufferPct };
}

// ─── Пълният план - ГЛАВНАТА функция. Всяка стъпка е guard-нала преди да бъде
// построена; при първи неуспешен guard -> остатъкът от нивата е WAIT (замразено),
// НЕ тихо пропуснато. Никога не удължава structuralSl. Никога не минава отвъд
// текущата ликвидация. Пресмята ВСИЧКИ полета от т.4 на директивата на всяка стъпка. ──
function buildDynamicDcaPlan({
  symbol, side, entryPrice, entryQty, initialMarginUsd, leverage, maxTotalBudgetUsd, maxLossUsd,
  maxAdditionalEntries = DCA_DYNAMIC_MAX_ADDITIONAL_ENTRIES, structuralSl,
  getMaintenanceRate, calcLiquidationPrice,
  feePct, fundingRatePctPerFundingPeriod, fundingPeriodsElapsed = 0, markPrice, executionBufferPct,
  levelInputs = [], // [{ addPrice, atr, nearestStructureLevel, marketCrashed, structureInvalid }, ...] по ниво 1..N
}) {
  if (!(entryPrice > 0) || (side !== 'long' && side !== 'short')) return { action: 'WAIT', reason: 'invalid_entry' };
  if (!(initialMarginUsd > 0) || !(leverage > 0) || !(maxTotalBudgetUsd > 0)) return { action: 'WAIT', reason: 'missing_budget_params' };
  if (!(structuralSl > 0)) return { action: 'WAIT', reason: 'missing_structural_sl' };
  // "При неизвестни параметри: WAIT" - маркет-микроструктурните параметри, нужни за
  // реално изпълним сигнал (не историческо сравнение), са ЗАДЪЛЖИТЕЛНИ тук.
  const requiredLiveParams = { feePct, markPrice, executionBufferPct };
  for (const [name, v] of Object.entries(requiredLiveParams)) {
    if (v == null || !Number.isFinite(v)) return { action: 'WAIT', reason: `missing_param:${name}` };
  }
  if (fundingRatePctPerFundingPeriod == null || !Number.isFinite(fundingRatePctPerFundingPeriod)) {
    return { action: 'WAIT', reason: 'missing_param:fundingRatePctPerFundingPeriod' };
  }
  if (!getMaintenanceRate || !calcLiquidationPrice) return { action: 'WAIT', reason: 'missing_liquidation_fns' };
  const maintenanceRate = getMaintenanceRate(symbol);
  if (!(maintenanceRate > 0)) return { action: 'WAIT', reason: 'missing_maintenance_rate' };

  const qty0 = entryQty > 0 ? entryQty : initialMarginUsd * leverage / entryPrice;
  let totalQty = qty0, totalMarginUsd = initialMarginUsd, avgPrice = entryPrice;
  const entryLiq = calcLiquidationPrice(entryPrice, avgPrice, totalMarginUsd * leverage, leverage, side, maintenanceRate);
  let fundingAccruedUsd = (totalMarginUsd * leverage) * (fundingRatePctPerFundingPeriod / 100) * fundingPeriodsElapsed * (side === 'long' ? 1 : -1);

  const steps = [{
    step: 0, label: 'ВХОД', addPrice: entryPrice, addQty: qty0, addMarginUsd: initialMarginUsd,
    totalMarginUsd, remainingBudgetUsd: maxTotalBudgetUsd - totalMarginUsd,
    avgPrice, liqPriceBefore: null, liqPriceAfter: entryLiq,
    maxLossAtSlUsd: Math.abs(entryPrice - structuralSl) / entryPrice * totalMarginUsd * leverage,
    ...calcNetZeroAndTargetPct({ side, avgPrice, totalQty, totalMarginUsd, feePct, fundingAccruedUsd }),
    action: 'OK', reason: null,
  }];

  const n = Math.max(0, Math.min(maxAdditionalEntries, DCA_DYNAMIC_MAX_ADDITIONAL_ENTRIES));
  let frozen = false;
  for (let level = 1; level <= n; level++) {
    const input = levelInputs[level - 1] || {};
    const prevAvg = avgPrice, prevLiq = steps[steps.length - 1].liqPriceAfter, prevMargin = totalMarginUsd;
    if (frozen) {
      steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'frozen_after_previous_wait' });
      continue;
    }
    // Общ пазарен срив / невалидна структура -> WAIT, никакво добавяне.
    if (input.marketCrashed || input.structureInvalid) {
      frozen = true;
      steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: input.marketCrashed ? 'market_crashed' : 'structure_invalid' });
      continue;
    }
    const P = input.addPrice;
    if (!(P > 0)) { frozen = true; steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'missing_add_price' }); continue; }
    const validDirection = side === 'long' ? P < prevAvg : P > prevAvg;
    if (!validDirection) { frozen = true; steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'invalid_direction' }); continue; }
    // Никога отвъд текущата ликвидация - проверка НА ЦЕНАТА на нивото, преди всичко друго.
    const beyondLiq = side === 'long' ? P <= prevLiq : P >= prevLiq;
    if (beyondLiq) { frozen = true; steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'beyond_current_liquidation' }); continue; }
    // Structural SL - НИКОГА не се разширява; добавяне отвъд него е забранено, не пренастроено.
    const beyondSl = side === 'long' ? P <= structuralSl : P >= structuralSl;
    if (beyondSl) { frozen = true; steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'beyond_structural_sl' }); continue; }

    // Изпълнимост: execution buffer върху mark price (защита срещу stale/далечна котировка)
    const markDistancePct = Math.abs(P - markPrice) / markPrice * 100;
    if (markDistancePct > executionBufferPct) {
      frozen = true;
      steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'mark_price_execution_buffer_exceeded', markDistancePct });
      continue;
    }

    const target = calcDynamicDcaTarget({ side, level, addPrice: P, atr: input.atr, nearestStructureLevel: input.nearestStructureLevel });
    if (!target) { frozen = true; steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'insufficient_data_for_target' }); continue; }

    const qAdd = calcQaddFromTarget({ Q: totalQty, A: prevAvg, T: target.targetAvgPrice, P });
    if (!(qAdd > 0)) { frozen = true; steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'qadd_not_solvable' }); continue; }

    const addNotionalUsd = qAdd * P;
    const addMarginUsd = addNotionalUsd / leverage;
    const remainingBudgetBefore = maxTotalBudgetUsd - prevMargin;
    // Недостатъчен бюджет -> WAIT, НИКОГА не смаляваме добавката само за да я "вместим".
    if (addMarginUsd > remainingBudgetBefore) {
      frozen = true;
      steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'insufficient_remaining_budget', neededMarginUsd: addMarginUsd, remainingBudgetUsd: remainingBudgetBefore });
      continue;
    }

    const newTotalQty = totalQty + qAdd;
    const newTotalMargin = prevMargin + addMarginUsd;
    const newAvg = (prevAvg * totalQty + P * qAdd) / newTotalQty;
    const liqAfter = calcLiquidationPrice(entryPrice, newAvg, newTotalMargin * leverage, leverage, side, maintenanceRate);
    const maxLossAtSlUsd = Math.abs(newAvg - structuralSl) / newAvg * newTotalMargin * leverage;
    // Никога не увеличаваме допустимата загуба само за да вместим DCA - ако новият
    // максимален риск при SL надхвърля зададения maxLossUsd -> WAIT, не продължаваме.
    if (maxLossUsd != null && maxLossAtSlUsd > maxLossUsd) {
      frozen = true;
      steps.push({ step: level, label: `DCA ${level}`, action: 'WAIT', reason: 'would_exceed_max_loss', maxLossAtSlUsd, maxLossUsd });
      continue;
    }

    totalQty = newTotalQty; totalMarginUsd = newTotalMargin; avgPrice = newAvg;
    fundingAccruedUsd += (newTotalMargin * leverage) * (fundingRatePctPerFundingPeriod / 100) * (side === 'long' ? 1 : -1);

    let dynamicSlLock = level >= 3
      ? calcDynamicProfitLockSL({ side, level, avgPrice, totalQty, totalMarginUsd, feePct, fundingAccruedUsd })
      : null;

    steps.push({
      step: level, label: `DCA ${level}`, addPrice: P, addQty: qAdd, addMarginUsd,
      totalMarginUsd, remainingBudgetUsd: maxTotalBudgetUsd - totalMarginUsd,
      avgPrice, liqPriceBefore: prevLiq, liqPriceAfter: liqAfter,
      maxLossAtSlUsd, dcaTargetSource: target.source, dcaTargetBouncePct: target.bouncePct,
      ...calcNetZeroAndTargetPct({ side, avgPrice, totalQty, totalMarginUsd, feePct, fundingAccruedUsd }),
      dynamicSlLock,
      action: 'OK', reason: null,
    });
  }
  return { symbol, side, entryPrice, leverage, initialMarginUsd, maxTotalBudgetUsd, maxLossUsd, steps };
}

// ─── Сравнение СТАР фиксиран модел vs НОВ динамичен модел на ЕДИН и СЪЩ
// исторически сценарий (т.7 от директивата) - нетен резултат, необходимо
// възстановяване, максимална загуба, използван капитал, ликвидации, и
// случаи на отказано добавяне. Старият модел (calcDCALevels) е БЕЗУСЛОВЕН -
// винаги строи и трите нива, дори отвъд собствената си ликвидация (виж
// KOMA регресията) - затова "ликвидации"/"отказ" за него се извеждат от
// неговия ВЕЧЕ построен изход (сравнение levelPrice срещу liqPrice на
// предходното ниво), не чрез отделна WAIT логика (старият модел няма такава).
function compareOldVsNewDcaModels({
  symbol, side, entryPrice, recoverPrice, structuralSl,
  initialMarginUsd, leverage, maxTotalBudgetUsd, maxLossUsd, maxAdditionalEntries,
  getMaintenanceRate, calcLiquidationPrice, calcDCALevelsFn,
  feePct, fundingRatePctPerFundingPeriod, markPrice, executionBufferPct, levelInputs,
}) {
  const sign = side === 'long' ? 1 : -1;

  // --- СТАР модел - фиксирана стълбица, БЕЗУСЛОВНО построена (собствения ѝ дизайн) ---
  const oldSteps = calcDCALevelsFn(entryPrice, side, symbol);
  let oldLiquidatedAtLevel = null;
  for (let i = 1; i < oldSteps.length; i++) {
    const prevLiq = oldSteps[i - 1].liqPrice;
    const beyond = side === 'long' ? oldSteps[i].levelPrice <= prevLiq : oldSteps[i].levelPrice >= prevLiq;
    if (beyond) { oldLiquidatedAtLevel = oldSteps[i].step; break; }
  }
  // Ако старият модел би бил ликвидиран на ниво N преди да стигне планираната цена -
  // реалният изход спира ТАМ (последното ДОСТИЖИМО ниво), не на последното построено.
  const oldLastReachable = oldLiquidatedAtLevel != null ? oldSteps[oldLiquidatedAtLevel - 1] : oldSteps[oldSteps.length - 1];
  const oldQty = oldLastReachable.totalUSDT / oldLastReachable.avgPrice;
  const oldNetResult = oldLiquidatedAtLevel != null
    ? -oldLastReachable.totalUSDT // реална ликвидация - целият марж на последното достижимо ниво е загубен
    : oldQty * sign * (recoverPrice - oldLastReachable.avgPrice);
  const oldRequiredRecoveryPct = Math.abs(recoverPrice - oldLastReachable.avgPrice) / oldLastReachable.avgPrice * 100;
  const oldMaxLossAtSl = structuralSl != null ? Math.abs(oldLastReachable.avgPrice - structuralSl) / oldLastReachable.avgPrice * oldLastReachable.totalUSDT : null;

  // --- НОВ модел - пълният guard-нат план на подадените входове ---
  const newPlan = buildDynamicDcaPlan({
    symbol, side, entryPrice, initialMarginUsd, leverage, maxTotalBudgetUsd, maxLossUsd,
    maxAdditionalEntries, structuralSl, getMaintenanceRate, calcLiquidationPrice,
    feePct, fundingRatePctPerFundingPeriod, markPrice, executionBufferPct, levelInputs,
  });
  const newOkSteps = newPlan.steps.filter(s => s.action === 'OK');
  const newLast = newOkSteps[newOkSteps.length - 1];
  const newRefusedSteps = newPlan.steps.filter(s => s.action === 'WAIT').map(s => ({ step: s.step, reason: s.reason }));
  const newQty = newLast ? newLast.totalMarginUsd * leverage / newLast.avgPrice : null;
  const newNetResult = newLast ? newQty * sign * (recoverPrice - newLast.avgPrice) : null;
  const newRequiredRecoveryPct = newLast ? Math.abs(recoverPrice - newLast.avgPrice) / newLast.avgPrice * 100 : null;
  const newMaxLossAtSl = newLast ? newLast.maxLossAtSlUsd : null;

  return {
    symbol, side, entryPrice, recoverPrice,
    old: {
      netResult: oldNetResult, requiredRecoveryPct: oldRequiredRecoveryPct, maxLossAtSl: oldMaxLossAtSl,
      capitalUsed: oldLastReachable.totalUSDT, avgPrice: oldLastReachable.avgPrice,
      liquidatedAtLevel: oldLiquidatedAtLevel, refusedSteps: [],
    },
    dynamic: {
      netResult: newNetResult, requiredRecoveryPct: newRequiredRecoveryPct, maxLossAtSl: newMaxLossAtSl,
      capitalUsed: newLast ? newLast.totalMarginUsd : initialMarginUsd, avgPrice: newLast ? newLast.avgPrice : entryPrice,
      liquidatedAtLevel: null, refusedSteps: newRefusedSteps,
    },
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DCA_DYNAMIC_MAX_ADDITIONAL_ENTRIES, DCA_DYNAMIC_LEVEL_ATR_MULT,
    DCA_DYNAMIC_MIN_BOUNCE_PCT, DCA_DYNAMIC_MAX_BOUNCE_PCT,
    calcQaddFromTarget, calcDynamicDcaTarget, recalcDcaPositionFromFills,
    calcNetZeroAndTargetPct, calcDynamicProfitLockSL, buildDynamicDcaPlan,
    compareOldVsNewDcaModels,
  };
}
