// т.30 (28.12.2026, собственик, "ЦЯЛОСТНА РЕВИЗИЯ..." final plan, ЕТАП I.2) -
// structuralShortConfirm/structuralLongConfirm вдигнати от "1 от 9 гласа"
// (вътре в calcCycleShortScore/calcCycleLongScore) до ЗАДЪЛЖИТЕЛНО условие
// за STRONG_SHORT/SHORT_SETUP (огледално STRONG_LONG/LONG_SETUP), не само
// за BREAKDOWN, както беше досега. Критерий за приемане (буквално от плана):
// "5 производни фактора без structural confirm -> не STRONG_SHORT".
//
// ЧЕСТНО: тъй като breakdownConfirmed подавания аргумент на computeCyclePhase
// Е structuralShortConfirm (идентична стойност, виж извикването в worker.js),
// STRONG_SHORT/STRONG_LONG като ОТДЕЛНИ от BREAKDOWN фази стават практически
// непостижими резултат от тая поправка - разкрито изрично в теста по-долу,
// не скрито. Не въвеждам нов, по-строг критерий за самия BREAKDOWN тук -
// извън одобрения обхват на т.30.
import { describe, it, expect } from 'vitest';
import { calcCycleLongScore, calcCycleShortScore, computeCyclePhase } from './worker/worker.js';

describe('(1) calcCycleShortScore/calcCycleLongScore - structuralConfirm участва като фактор (established за SHORT, НОВ аналог за LONG)', () => {
  it('SHORT: structuralShortConfirm:false -> score НЕ включва тая точка', () => {
    const withStruct = calcCycleShortScore({ deathCross: true, dmaBear: true, oiReversal: true, bearishStructureActive: true, sellWallDominant: true, longOverloaded: false, structuralShortConfirm: true, macdBearishCross: false, liquidationCascadeBearish: false });
    const withoutStruct = calcCycleShortScore({ deathCross: true, dmaBear: true, oiReversal: true, bearishStructureActive: true, sellWallDominant: true, longOverloaded: false, structuralShortConfirm: false, macdBearishCross: false, liquidationCascadeBearish: false });
    expect(withStruct).toBe(withoutStruct + 1);
  });
  it('LONG (нов аналог) - structuralLongConfirm:true добавя точно 1 точка, огледално на SHORT', () => {
    const withStruct = calcCycleLongScore({ warmDirectionUp: true, earlyLong: true, buildUpConfirmLong: true, preImpulseLong: true, bigVol4hUp: false, oiCross: 'none', fundingOK: false, wallBiasLong: false, macdBullishCross: false, liquidationCascadeBullish: false, structuralLongConfirm: true });
    const withoutStruct = calcCycleLongScore({ warmDirectionUp: true, earlyLong: true, buildUpConfirmLong: true, preImpulseLong: true, bigVol4hUp: false, oiCross: 'none', fundingOK: false, wallBiasLong: false, macdBullishCross: false, liquidationCascadeBullish: false, structuralLongConfirm: false });
    expect(withStruct).toBe(withoutStruct + 1);
  });
});

describe('(2) computeCyclePhase - SHORT: structuralShortConfirm вече ЗАДЪЛЖИТЕЛЕН за STRONG_SHORT/SHORT_SETUP, не само BREAKDOWN (т.30)', () => {
  it('КРИТЕРИЙ ОТ ПЛАНА: shortScore=5, ВСИЧКИ 5 производни фактора (без нито един структурен) -> НЕ STRONG_SHORT (пада до SHORT_WATCH)', () => {
    const phase = computeCyclePhase({
      longScore: 0, shortScore: 5, overheated: false, topWatch: true, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false,
    });
    expect(phase).not.toBe('STRONG_SHORT');
    expect(phase).not.toBe('BREAKDOWN');
    expect(phase).toBe('SHORT_WATCH');
  });
  it('shortScore=4 без structural -> НЕ SHORT_SETUP (пада до SHORT_WATCH)', () => {
    const phase = computeCyclePhase({
      longScore: 0, shortScore: 4, overheated: false, topWatch: true, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false,
    });
    expect(phase).toBe('SHORT_WATCH');
  });
  it('shortScore=5 + structuralShortConfirm:true -> BREAKDOWN (breakdownConfirmed е ИДЕНТИЧНА стойност на structuralShortConfirm в реалния call site - честно документирано в worker.js)', () => {
    const phase = computeCyclePhase({
      longScore: 0, shortScore: 5, overheated: false, topWatch: true, warmTierActive: false,
      breakdownConfirmed: true, structuralShortConfirm: true, structuralLongConfirm: false,
    });
    expect(phase).toBe('BREAKDOWN');
  });
  it('shortScore=4 + structuralShortConfirm:true, breakdownConfirmed:false (score под BREAKDOWN прага) -> SHORT_SETUP', () => {
    const phase = computeCyclePhase({
      longScore: 0, shortScore: 4, overheated: false, topWatch: true, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: true, structuralLongConfirm: false,
    });
    expect(phase).toBe('SHORT_SETUP');
  });
  it('shortScore=3 (под SETUP прага) -> SHORT_WATCH остава НЕГЕЙТНАТО ниво (established, непроменено)', () => {
    const phase = computeCyclePhase({
      longScore: 0, shortScore: 3, overheated: false, topWatch: true, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false,
    });
    expect(phase).toBe('SHORT_WATCH');
  });
});

describe('(3) computeCyclePhase - LONG аналог: structuralLongConfirm ЗАДЪЛЖИТЕЛЕН за STRONG_LONG/LONG_SETUP (симетрия с SHORT)', () => {
  it('КРИТЕРИЙ ОТ ПЛАНА (огледален): longScore=5, ВСИЧКИ 5 производни фактора без структурен -> НЕ STRONG_LONG (пада до LONG_WATCH)', () => {
    const phase = computeCyclePhase({
      longScore: 5, shortScore: 0, overheated: false, topWatch: false, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false,
    });
    expect(phase).not.toBe('STRONG_LONG');
    expect(phase).toBe('LONG_WATCH');
  });
  it('longScore=4 без structural -> НЕ LONG_SETUP (пада до LONG_WATCH)', () => {
    const phase = computeCyclePhase({
      longScore: 4, shortScore: 0, overheated: false, topWatch: false, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false,
    });
    expect(phase).toBe('LONG_WATCH');
  });
  it('longScore=5 + structuralLongConfirm:true -> STRONG_LONG', () => {
    const phase = computeCyclePhase({
      longScore: 5, shortScore: 0, overheated: false, topWatch: false, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: true,
    });
    expect(phase).toBe('STRONG_LONG');
  });
  it('longScore=4 + structuralLongConfirm:true -> LONG_SETUP', () => {
    const phase = computeCyclePhase({
      longScore: 4, shortScore: 0, overheated: false, topWatch: false, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: true,
    });
    expect(phase).toBe('LONG_SETUP');
  });
  it('longScore=3 (под SETUP прага) -> LONG_WATCH остава негейтнато ниво (established, непроменено)', () => {
    const phase = computeCyclePhase({
      longScore: 3, shortScore: 0, overheated: false, topWatch: false, warmTierActive: false,
      breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false,
    });
    expect(phase).toBe('LONG_WATCH');
  });
});

describe('(4) computeCyclePhase - established поведение ИЗВЪН т.30 остава непроменено (TOP_WATCH/OVERHEATED/WARMING/NEUTRAL)', () => {
  it('topWatch:true, shortScore<3 -> TOP_WATCH (непроменено)', () => {
    expect(computeCyclePhase({ longScore: 0, shortScore: 1, overheated: false, topWatch: true, warmTierActive: false, breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false })).toBe('TOP_WATCH');
  });
  it('overheated:true (без topWatch) -> OVERHEATED_NO_CHASE (непроменено)', () => {
    expect(computeCyclePhase({ longScore: 5, shortScore: 0, overheated: true, topWatch: false, warmTierActive: false, breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: true })).toBe('OVERHEATED_NO_CHASE');
  });
  it('warmTierActive:true, нищо друго -> WARMING (непроменено)', () => {
    expect(computeCyclePhase({ longScore: 0, shortScore: 0, overheated: false, topWatch: false, warmTierActive: true, breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false })).toBe('WARMING');
  });
  it('нищо активно -> NEUTRAL (непроменено)', () => {
    expect(computeCyclePhase({ longScore: 0, shortScore: 0, overheated: false, topWatch: false, warmTierActive: false, breakdownConfirmed: false, structuralShortConfirm: false, structuralLongConfirm: false })).toBe('NEUTRAL');
  });
});
