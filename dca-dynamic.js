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
  // (1) реално структурно ниво, ако е ЗАДАДЕНО и логически в полза на позицията. Подът
  // на приемливия bounce% СКАЛИРА с реалната волатилност (ATR), не е плосък 0.5% - открито
  // при реален walk-forward тест (KOMA SHORT, 2027-01-01): структурно ниво само на 0.58%
  // над цената на добавяне, след ВЕЧЕ 13%+ неблагоприятно движение, минаваше плоския под и
  // искаше математически нереалистичен (>$200) размер за толкова плитка цел - структурна
  // цел, по-плитка от реалната ATR волатилност на инструмента, не е надеждна цел за
  // възстановяване, затова пада към ATR fallback-а по-долу.
  const atrPct = atr > 0 ? atr / addPrice * 100 : null;
  const structureMinBouncePct = atrPct != null ? Math.max(minBouncePct, atrPct) : minBouncePct;
  if (nearestStructureLevel != null && Number.isFinite(nearestStructureLevel) && nearestStructureLevel > 0) {
    const inFavor = side === 'long' ? nearestStructureLevel > addPrice : nearestStructureLevel < addPrice;
    if (inFavor) {
      const bouncePct = Math.abs(nearestStructureLevel - addPrice) / addPrice * 100;
      if (bouncePct >= structureMinBouncePct && bouncePct <= maxBouncePct) {
        return { targetAvgPrice: nearestStructureLevel, bouncePct, source: 'structure' };
      }
    }
  }
  // (2) ATR-базиран fallback - изисква РЕАЛЕН ATR, никога предположение
  if (atrPct == null) return null;
  const mult = DCA_DYNAMIC_LEVEL_ATR_MULT[Math.min(level, DCA_DYNAMIC_LEVEL_ATR_MULT.length) - 1];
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

// ─── Динамичен SL net-lock (ТЕСТОВ вариант) - от третия ОБЩ вход нататък, след
// като всички разходи са покрити, преместваме SL на цена, която заключва НЕТНА
// печалба (не просто breakeven) - "заключване на нетна печалба от третия вход
// нататък" от директивата. ВНИМАНИЕ - `level` тук брои ДОПЪЛНИТЕЛНИТЕ входове
// (ВХОД самият е level 0, DCA1=level 1, DCA2=level 2) - "третият ОБЩ вход" =
// ВХОД+DCA1+DCA2 = level 2, НЕ level 3 (level 3 би било 4-тият общ вход -開
// грешка, открита и поправена при независимата ревизия на собственика, 2027-01-01:
// при level<3 guard-а profit-lock никога не се задействаше след точно 2 добавяния,
// какъвто беше реалният KOMA SHORT walk-forward случай). Връща null, ако позицията
// все още не е на 3-тия общ вход (level<2) или нетната цел не е физически достижима.
function calcDynamicProfitLockSL({ side, level, avgPrice, totalQty, totalMarginUsd, feePct = 0, fundingAccruedUsd = 0, lockBufferPct = 0.3 }) {
  if (level < 2) return null;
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

    let dynamicSlLock = level >= 2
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

// ═══ РЕАЛЕН ИСТОРИЧЕСКИ WALK-FORWARD (т.7 от директивата, изпълнение "вариант Б") ═══
// Свещ по свещ, НИКОГА напред - candles = [[timeMs,open,high,low,close,vol], ...] реални
// борсови данни (виж test-fixtures/dca-walkforward/ - публично MEXC API, без токен/такса,
// не увеличава никакви съществуващи API лимити на проекта). fundingEvents = реални
// исторически funding записи [{settleTimeMs, fundingRate}, ...] от същия публичен API.
//
// ЕДНА обща логика за двата модела (DRY) - разликата е САМО във: (1) как се определя
// СЛЕДВАЩАТА trigger цена (старият - ФИКСИРАНА от calcDCALevelsFn, никога рcontrolebased;
// новият - ROI-rebased спрямо ТЕКУЩАТА средна, СЪЩОТО правило като вече съществуващото
// computeRoiTriggerPrice в worker.js research slой - пресъздадено тук като 3-редова чиста
// функция, за да НЕ internal-import-ваме целия Worker файл); (2) как се смята РАЗМЕРЪТ на
// добавката (старият - сляпо геометрично удвояване ×2/×4/×8 на initialMarginUsd, БЕЗ
// никаква бюджетна/ликвидационна проверка - точно както е реално кодирано; новият -
// calcQaddFromTarget върху ДИНАМИЧНО T, през всички guard-ове на buildDynamicDcaPlan).
//
// Ликвидацията е УНИВЕРСАЛНА физическа проверка (борсата ликвидира независимо кой модел
// "мисли" трейдърът) - проверява се на ВСЯКА свещ спрямо ТЕКУЩАТА (преди нов add) liqPrice,
// ПРЕДИ да се разгледа нов add на тази свещ. Затова КОМА-ефектът (планирано ниво отвъд
// ликвидацията) автоматично води до реална ликвидация по пътя, не до изкуствена проверка.
//
// "Отказът на DCA НЕ означава, че позицията е защитена" (собственика) - WAIT спира само
// БЪДЕЩИ добавки; SL/ликвидация/recovery проверките продължават на СЪЩАТА, вече отворена
// позиция до края на данните.
function calcAtrFromPastCandles(candles, uptoIndexExclusive, period = 14) {
  const start = Math.max(1, uptoIndexExclusive - period);
  if (uptoIndexExclusive - start < period) return null; // честно - недостатъчна история, не предположение
  let sum = 0, n = 0;
  for (let i = start; i < uptoIndexExclusive; i++) {
    const [, , h, l] = candles[i], prevClose = candles[i - 1][4];
    const tr = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
    sum += tr; n++;
  }
  return n > 0 ? sum / n : null;
}
function calcSwingStructureFromPastCandles(candles, uptoIndexExclusive, side, lookback = 20) {
  const start = Math.max(0, uptoIndexExclusive - lookback);
  if (uptoIndexExclusive - start < lookback) return null;
  const window = candles.slice(start, uptoIndexExclusive);
  // За LONG търсим подкрепа ПОД текущата цена (бъдеща спирка/цел на възстановяване);
  // за SHORT - съпротива НАД нея. И двете - РЕАЛНИ исторически swing точки, не фабрикувани.
  return side === 'long' ? Math.min(...window.map(c => c[3])) : Math.max(...window.map(c => c[2]));
}
// Same rule as worker.js's computeRoiTriggerPrice - reimplemented here (3 lines) instead
// of importing the whole Worker entrypoint file into this pure test module.
function calcRoiRebasedTriggerPrice(avgPrice, side, leverage, roiPct) {
  if (!(avgPrice > 0) || !(leverage > 0) || !(roiPct > 0)) return null;
  const priceMovePct = roiPct / leverage / 100;
  return side === 'long' ? avgPrice * (1 - priceMovePct) : avgPrice * (1 + priceMovePct);
}

function runDcaWalkForwardOnRealCandles({
  model, candles, entryIndex = 0, side, symbol, initialMarginUsd, leverage,
  maxTotalBudgetUsd, maxLossUsd = null, structuralSl, maxAdditionalEntries = 3,
  feePct, fundingEvents = [], slippagePct = 0, fillRatio = 1, roiTriggerPct = 40,
  atrPeriod = 14, structureLookback = 20, recoverBufferPct = 0.3,
  calcDCALevelsFn, getMaintenanceRate, calcLiquidationPrice,
}) {
  const sign = side === 'long' ? 1 : -1;
  const entryPrice = candles[entryIndex][4]; // реален close на entry свещта
  const maintenanceRate = getMaintenanceRate(symbol);
  let qty = initialMarginUsd * leverage / entryPrice, marginUsd = initialMarginUsd, avgPrice = entryPrice;
  let liqPrice = calcLiquidationPrice(entryPrice, avgPrice, marginUsd * leverage, leverage, side, maintenanceRate);
  // Защитен SL от ПЪРВИЯ вход (собственика, т.1/т.3) - максималната $ загуба се определя
  // ВЕДНЪЖ тук, от входа, и НИКОГА не расте след добавяне - независимо от размера на DCA.
  // Ако caller-ът не подаде изрично друга стойност, това е ПОДРАЗБИРАЩИЯТ СЕ (защитен по
  // подразбиране) таван - НЕ неограничен. Корекция от независимата ревизия на собственика
  // (2027-01-01) - преди тази поправка maxLossUsd=null правеше guard-а на practice изключен.
  const entryMaxLossAtSlUsd = Math.abs(entryPrice - structuralSl) / entryPrice * marginUsd * leverage;
  const effectiveMaxLossUsd = maxLossUsd != null ? maxLossUsd : entryMaxLossAtSlUsd;
  let level = 0, frozenNew = false, fundingAccruedUsd = 0, peakEquityUsd = marginUsd, maxDrawdownUsd = 0;
  let maxLossAtSlEverExceededEntryRisk = false;
  const maxLossAtSlHistory = [{ level: 0, maxLossAtSlUsd: entryMaxLossAtSlUsd }];
  const events = [{ type: 'entry', atIndex: entryIndex, price: entryPrice, addMarginUsd: initialMarginUsd, marginUsd, avgPrice, liqPrice, maxLossAtSlUsd: entryMaxLossAtSlUsd }];

  // Старият модел строи ФИКСИРАНАТА си стълбица ВЕДНЪЖ, спрямо entryPrice - нивата никога
  // не се пребазират (точно както calcDCALevels работи реално - фиксирани % от входа/DCA2).
  const oldFixedLadder = model === 'old' ? calcDCALevelsFn(entryPrice, side, symbol) : null;

  let fundingEventIdx = 0;
  let outcome = null, outcomeDetail = {};
  for (let i = entryIndex + 1; i < candles.length && !outcome; i++) {
    const [timeMs, , high, low, close] = candles[i];
    const prevTimeMs = candles[i - 1][0];

    // (1) Funding - приложи всички реални събития между предходната и тази свещ.
    while (fundingEventIdx < fundingEvents.length && fundingEvents[fundingEventIdx].settleTimeMs > prevTimeMs && fundingEvents[fundingEventIdx].settleTimeMs <= timeMs) {
      const notional = marginUsd * leverage;
      fundingAccruedUsd += notional * (fundingEvents[fundingEventIdx].fundingRate) * (side === 'long' ? 1 : -1);
      fundingEventIdx++;
    }

    // Marked-to-market equity за drawdown проследяване (честна непрекъсната крива, не само крайна точка).
    const markPnl = qty * sign * (close - avgPrice) - fundingAccruedUsd;
    const equity = marginUsd + markPnl;
    if (equity > peakEquityUsd) peakEquityUsd = equity;
    if (peakEquityUsd - equity > maxDrawdownUsd) maxDrawdownUsd = peakEquityUsd - equity;

    // (2) УНИВЕРСАЛНА физическа ликвидация - преди всичко друго, спрямо ТЕКУЩАТА liqPrice.
    const liquidated = side === 'long' ? low <= liqPrice : high >= liqPrice;
    if (liquidated) { outcome = 'liquidated'; outcomeDetail = { atIndex: i, price: liqPrice, realizedUsd: -marginUsd }; break; }

    // (3) Структурен SL - ВТОРО, никога не се разширява.
    const slHit = side === 'long' ? low <= structuralSl : high >= structuralSl;
    if (slHit) {
      const roundTripFeeUsd = (marginUsd * leverage) * (feePct / 100) * 2;
      const realizedUsd = qty * sign * (structuralSl - avgPrice) - roundTripFeeUsd - fundingAccruedUsd;
      outcome = 'structural_sl_hit'; outcomeDetail = { atIndex: i, price: structuralSl, realizedUsd }; break;
    }

    // (4) Recovery - неутрално, ЕДНАКВО правило за двата модела (честно сравнение) - пълно
    // затваряне при достигане на нетна нула + малък буфер (75/25 схемата и profit-lock SL
    // се тестват ОТДЕЛНО, не тук - собственика изрично поиска да се пазят разделно).
    const netZero = calcNetZeroAndTargetPct({ side, avgPrice, totalQty: qty, totalMarginUsd: marginUsd, feePct, fundingAccruedUsd, targetNetProfitPctOfMargin: 0 });
    const recoverPrice = side === 'long' ? netZero.netZeroPrice * (1 + recoverBufferPct / 100) : netZero.netZeroPrice * (1 - recoverBufferPct / 100);
    const recovered = side === 'long' ? high >= recoverPrice : low <= recoverPrice;
    if (recovered) {
      const realizedUsd = qty * sign * (recoverPrice - avgPrice) - fundingAccruedUsd;
      outcome = 'recovered'; outcomeDetail = { atIndex: i, price: recoverPrice, realizedUsd }; break;
    }

    // (5) Следващ DCA add - само ако НЕ сме превишили maxAdditionalEntries и (за новия модел) не сме frozen.
    if (level >= maxAdditionalEntries) continue;
    if (model === 'new' && frozenNew) continue;

    let triggerPrice, addMarginUsd, qAddForThisLevel, exceedsStatedBudget = false, waitReason = null;
    if (model === 'old') {
      const nextStep = oldFixedLadder[level + 1];
      triggerPrice = nextStep ? nextStep.levelPrice : null;
    } else {
      triggerPrice = calcRoiRebasedTriggerPrice(avgPrice, side, leverage, roiTriggerPct);
    }
    if (!(triggerPrice > 0)) continue;
    const touched = side === 'long' ? low <= triggerPrice : high >= triggerPrice;
    if (!touched) continue;
    const fillPrice = side === 'long' ? triggerPrice * (1 - slippagePct / 100) : triggerPrice * (1 + slippagePct / 100);

    if (model === 'old') {
      // Реално кодираното поведение - сляпо геометрично удвояване, БЕЗ никаква бюджетна
      // или ликвидационна проверка (calcDCALevels/production кодът няма такава).
      addMarginUsd = initialMarginUsd * Math.pow(2, level + 1);
      if (marginUsd + addMarginUsd > maxTotalBudgetUsd) exceedsStatedBudget = true; // флаг, НЕ спира добавката - честно отчетено
      qAddForThisLevel = (addMarginUsd * leverage / fillPrice) * fillRatio;
    } else {
      const atr = calcAtrFromPastCandles(candles, i, atrPeriod);
      const structureLevel = calcSwingStructureFromPastCandles(candles, i, side, structureLookback);
      const target = calcDynamicDcaTarget({ side, level: level + 1, addPrice: fillPrice, atr, nearestStructureLevel: structureLevel });
      if (!target) { frozenNew = true; waitReason = 'insufficient_data_for_target'; }
      else {
        const qAdd = calcQaddFromTarget({ Q: qty, A: avgPrice, T: target.targetAvgPrice, P: fillPrice });
        if (!(qAdd > 0)) { frozenNew = true; waitReason = 'qadd_not_solvable'; }
        else {
          addMarginUsd = (qAdd * fillPrice) / leverage;
          if (marginUsd + addMarginUsd > maxTotalBudgetUsd) { frozenNew = true; waitReason = 'insufficient_remaining_budget'; }
          else {
            const newQty = qty + qAdd * fillRatio, newMargin = marginUsd + addMarginUsd * fillRatio;
            const newAvg = (avgPrice * qty + fillPrice * qAdd * fillRatio) / newQty;
            const newLiq = calcLiquidationPrice(entryPrice, newAvg, newMargin * leverage, leverage, side, maintenanceRate);
            const beyondLiq = side === 'long' ? fillPrice <= liqPrice : fillPrice >= liqPrice;
            const beyondSl = side === 'long' ? fillPrice <= structuralSl : fillPrice >= structuralSl;
            const maxLossAtSl = Math.abs(newAvg - structuralSl) / newAvg * newMargin * leverage;
            if (beyondLiq) { frozenNew = true; waitReason = 'beyond_current_liquidation'; }
            else if (beyondSl) { frozenNew = true; waitReason = 'beyond_structural_sl'; }
            else if (maxLossAtSl > effectiveMaxLossUsd + 1e-9) { frozenNew = true; waitReason = 'would_exceed_max_loss'; }
            else { qAddForThisLevel = qAdd; }
          }
        }
      }
    }

    if (waitReason) {
      events.push({ type: 'wait', level: level + 1, atIndex: i, price: fillPrice, reason: waitReason });
      continue; // позицията НЕ се затваря - продължава да се следи нормално (собственика, т.3)
    }
    if (qAddForThisLevel > 0) {
      const addQtyActual = qAddForThisLevel * fillRatio, addMarginActual = addMarginUsd * fillRatio;
      qty += addQtyActual; marginUsd += addMarginActual;
      avgPrice = (avgPrice * (qty - addQtyActual) + fillPrice * addQtyActual) / qty;
      liqPrice = calcLiquidationPrice(entryPrice, avgPrice, marginUsd * leverage, leverage, side, maintenanceRate);
      level++;
      // Честно отчитане на РЕАЛНАТА $ загуба при (фиксирания) structuralSl СЛЕД добавянето -
      // за стария модел това НЕ е guard-нато (реалният код няма такъв guard) - показва се
      // само за да личи честно дали/колко нараства спрямо риска от самия вход (собственика, т.1/т.2).
      const maxLossAtSlUsd = Math.abs(avgPrice - structuralSl) / avgPrice * marginUsd * leverage;
      if (maxLossAtSlUsd > entryMaxLossAtSlUsd + 1e-9) maxLossAtSlEverExceededEntryRisk = true;
      maxLossAtSlHistory.push({ level, maxLossAtSlUsd });
      // Profit-lock SL (ТЕСТОВ вариант, ОТДЕЛНО отчетен, не заменя основното recovery правило
      // по-горе) - от третия ОБЩ вход нататък (level>=2 тук, виж бележката при функцията).
      const profitLockSl = model === 'new' && level >= 2
        ? calcDynamicProfitLockSL({ side, level, avgPrice, totalQty: qty, totalMarginUsd: marginUsd, feePct, fundingAccruedUsd })
        : null;
      events.push({ type: 'dca_add', level, atIndex: i, price: fillPrice, addMarginUsd: addMarginActual, marginUsd, avgPrice, liqPrice, exceedsStatedBudget, fillRatio, maxLossAtSlUsd, exceedsEntryMaxLoss: maxLossAtSlUsd > entryMaxLossAtSlUsd + 1e-9, profitLockSl });
    }
  }

  if (!outcome) {
    const lastClose = candles[candles.length - 1][4];
    const unrealizedUsd = qty * sign * (lastClose - avgPrice) - fundingAccruedUsd;
    outcome = 'still_open_no_recovery'; outcomeDetail = { atIndex: candles.length - 1, price: lastClose, unrealizedUsd };
  }

  const netZeroFinal = calcNetZeroAndTargetPct({ side, avgPrice, totalQty: qty, totalMarginUsd: marginUsd, feePct, fundingAccruedUsd });
  const netResultUsd = outcomeDetail.realizedUsd ?? outcomeDetail.unrealizedUsd ?? null;
  return {
    model, side, symbol, entryPrice, initialMarginUsd, maxTotalBudgetUsd, maxLossUsd,
    // Защитен SL от първия вход (собственика, т.1) - фиксиран риск-таван, изведен САМО от
    // входа, никога преизчисляван нагоре след добавяне. За стария модел (без реален guard)
    // maxLossAtSlHistory/maxLossAtSlEverExceededEntryRisk показват честно дали и колко реално
    // е нараснал рискът спрямо тоя фиксиран таван.
    entryMaxLossAtSlUsd, effectiveMaxLossUsd, maxLossAtSlHistory, maxLossAtSlEverExceededEntryRisk,
    // Нормализиран резултат спрямо ЕДИНИЯ И СЪЩ риск-таван (entryMaxLossAtSlUsd) - за сравнение
    // на двата модела при еднакъв допустим риск (собственика, т.2), а не по абсолютен $ резултат
    // при различно ангажиран капитал.
    netResultAsPctOfEntryMaxLoss: netResultUsd != null && entryMaxLossAtSlUsd > 0 ? (netResultUsd / entryMaxLossAtSlUsd) * 100 : null,
    outcome, outcomeDetail, events, numAdds: level, numRefusals: events.filter(e => e.type === 'wait').length,
    finalMarginUsd: marginUsd, finalAvgPrice: avgPrice, finalLiqPrice: liqPrice, maxDrawdownUsd,
    requiredPctToNetZero: netZeroFinal?.netZeroPct ?? null, fundingAccruedUsd,
    dataCoverage: { candlesAvailable: candles.length - entryIndex - 1, ranToEndOfData: outcome === 'still_open_no_recovery' },
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DCA_DYNAMIC_MAX_ADDITIONAL_ENTRIES, DCA_DYNAMIC_LEVEL_ATR_MULT,
    DCA_DYNAMIC_MIN_BOUNCE_PCT, DCA_DYNAMIC_MAX_BOUNCE_PCT,
    calcQaddFromTarget, calcDynamicDcaTarget, recalcDcaPositionFromFills,
    calcNetZeroAndTargetPct, calcDynamicProfitLockSL, buildDynamicDcaPlan,
    compareOldVsNewDcaModels,
    calcAtrFromPastCandles, calcSwingStructureFromPastCandles, calcRoiRebasedTriggerPrice,
    runDcaWalkForwardOnRealCandles,
  };
}
