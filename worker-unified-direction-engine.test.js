// UNIFIED DIRECTION ENGINE (28.12.2026, собственик, след ликвидация по
// грешна посока - "ПРИНЦИПЪТ, КОЙТО ПРЕДЛАГАМ: АЛТЕРНАТИВНИ ПРАВИЛА, А НЕ
// НАТРУПВАНЕ НА ЗАДЪЛЖИТЕЛНИ УСЛОВИЯ") - ФАЗА 1: чиста арбитражна функция
// (resolveUnifiedDirectionRegime), тествана изолирано. Самата функция НЕ
// преценява дали дадено правило е изпълнено (това си остава established,
// непроменена работа на detectFreshImpulseAtr/detectMrRegimeQuietReversal/
// calcSecondImpulseTrigger другаде във worker.js) - тук само се проверява
// АРБИТРАЖЪТ между вече валидни candidates.
//
// ЧЕСТНО ЗА РЕАЛНИТЕ MAGMA ЧИСЛА: oiDeltaPct/takerDelta5m/takerDelta15m по-
// долу са ДОСЛОВНО същите стойности, реюзнати от worker-direction-execution-
// engine.test.js (раздел 3/4) - истинският /early-entry-shadow запис
// (episode ffeb19c0c379f2b6c865), не нови измислени числа. Симетричният
// низходящ сценарий е ИЗЦЯЛО синтетичен огледален конструкт (отрицание на
// същите реални числа) - честно обозначен като такъв, не представян за
// реален исторически случай.
import { describe, it, expect } from 'vitest';
import { resolveUnifiedDirectionRegime, UNIFIED_DIRECTION_RULE, UNIFIED_DIRECTION_REGIME } from './worker/worker.js';

const RULE = UNIFIED_DIRECTION_RULE;

describe('(1) resolveUnifiedDirectionRegime - база: нито едно правило изпълнено / едно правило / две правила, съща посока', () => {
  it('нито едно правило в candidates -> WAIT, reason=no_rule_satisfied', () => {
    const r = resolveUnifiedDirectionRegime({ candidates: [], marketResult: {} });
    expect(r.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('no_rule_satisfied');
  });

  it('едно-единствено правило (Правило 1, начало на импулс) LONG, без поточни данни -> LONG сигнал', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.IMPULSE_START, direction: 'long' }], marketResult: {},
    });
    expect(r.regime).toBe('long');
    expect(r.rules).toEqual([RULE.IMPULSE_START]);
  });

  it('две правила (Правило 1 + Правило 3), СЪЩАТА посока (LONG) -> ЕДИН сигнал, не два ("ако два валидни сценария сочат една посока - един сигнал")', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [
        { rule: RULE.IMPULSE_START, direction: 'long' },
        { rule: RULE.TREND_SECOND_CHANCE, direction: 'long' },
      ],
      marketResult: {},
    });
    expect(r.regime).toBe('long');
    expect(r.rules.sort()).toEqual([RULE.IMPULSE_START, RULE.TREND_SECOND_CHANCE].sort());
  });

  it('дублирано ЕДНО и също правило в candidates (edge-case defensive) - dedup, не фантомно "две правила"', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [
        { rule: RULE.ACTUAL_REVERSAL, direction: 'short' },
        { rule: RULE.ACTUAL_REVERSAL, direction: 'short' },
      ],
      marketResult: {},
    });
    expect(r.regime).toBe('short');
    expect(r.rules).toEqual([RULE.ACTUAL_REVERSAL]);
  });
});

describe('(2) ПРОТИВОРЕЧИЕ МЕЖДУ ПРАВИЛАТА (реалният документиран SUI конфликт кейс - mean_reversion SHORT armed + trend_continuation LONG armed едновременно) -> WAIT, НЕЗАВИСИМО от потока', () => {
  it('Правило 1 (LONG) + Правило 2 (SHORT) едновременно -> WAIT, reason=opposite_direction_rule_satisfied, "без принудителни сигнали"', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [
        { rule: RULE.IMPULSE_START, direction: 'long' },
        { rule: RULE.ACTUAL_REVERSAL, direction: 'short' },
      ],
      marketResult: {},
    });
    expect(r.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('opposite_direction_rule_satisfied');
    expect(r.longRules).toEqual([RULE.IMPULSE_START]);
    expect(r.shortRules).toEqual([RULE.ACTUAL_REVERSAL]);
  });

  it('противоречието печели дори с ИЗРИЧНО поддържащ поток за едната страна - потокът е допълнителна проверка САМО след като правилата вече сочат ЕДНА посока, не арбитър между правилата', () => {
    const marketResult = { oiDeltaPct: 5, takerDelta5m: 5, takerDelta15m: 5 }; // силно бичи - би потвърдило LONG
    const r = resolveUnifiedDirectionRegime({
      candidates: [
        { rule: RULE.IMPULSE_START, direction: 'long' },
        { rule: RULE.TREND_SECOND_CHANCE, direction: 'short' },
      ],
      marketResult,
    });
    expect(r.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('opposite_direction_rule_satisfied');
  });
});

describe('(3) MAGMA РЕГРЕСИЯ (28.12.2026, собственик, follow-up след т.1/2 - "ако абсолютният поток липсва в историческия запис, остава UNKNOWN, не конструираме стойност") - episode ffeb19c0c379f2b6c865', () => {
  const REAL_MAGMA_FLOW = { oiDeltaPct: 2.2598789151147667, takerDelta5m: 6.423231100002795, takerDelta15m: 4.072217362665164 };

  it('без поточни данни - SHORT candidate (Правило 1) влиза нормално (контролен случай)', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.IMPULSE_START, direction: 'short' }], marketResult: {},
    });
    expect(r.regime).toBe('short');
  });

  it('ЧЕСТНО: само реалните заснети MAGMA делти (БЕЗ takerBuyPressure в историческия snapshot) НЕ стигат да блокират SHORT - available:false е честен резултат (т.1/2 follow-up), не фабрикувано "contradicted_by_flow"', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.IMPULSE_START, direction: 'short' }], marketResult: REAL_MAGMA_FLOW,
    });
    expect(r.regime).toBe('short'); // делти без абсолютно ниво честно не доказват нищо
    expect(r.flow.available).toBe(false);
  });

  it('ИЛЮСТРАТИВЕН (синтетичен, НЕ реален исторически запис) - когато takerBuyPressure Е РЕАЛНО наличен (какъвто е на всеки жив тик) и категорично бичи - SHORT candidate (Правило 1) НЕ влиза, WAIT (contradicted_by_flow)', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.IMPULSE_START, direction: 'short' }], marketResult: { takerBuyPressure: 72 },
    });
    expect(r.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('contradicted_by_flow');
  });

  it('СИМЕТРИЧЕН НИЗХОДЯЩ СЦЕНАРИЙ (изцяло синтетичен огледален конструкт, НЕ реален исторически случай) - LONG candidate (Правило 1) среща огледално реално доминиращи продавачи -> WAIT', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.IMPULSE_START, direction: 'long' }], marketResult: { takerBuyPressure: 28 },
    });
    expect(r.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('contradicted_by_flow');
  });

  it('ДЕЙСТВИТЕЛЕН ОБРАТ случай (Правило 2 SHORT) среща реално доминиращи купувачи -> WAIT, идентично третиран на Правило 1 (нулева йерархия)', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.ACTUAL_REVERSAL, direction: 'short' }], marketResult: { takerBuyPressure: 65 },
    });
    expect(r.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('contradicted_by_flow');
  });
});

describe('(4) ДЕЙСТВИТЕЛЕН ОБРАТ (Правило 2) - единствен satisfied candidate, без противоречащ поток -> сигнал', () => {
  it('Правило 2 SHORT, без поточни данни -> SHORT сигнал', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.ACTUAL_REVERSAL, direction: 'short' }], marketResult: {},
    });
    expect(r.regime).toBe('short');
    expect(r.rules).toEqual([RULE.ACTUAL_REVERSAL]);
  });
});

describe('(5) ВТОРА ВЪЗМОЖНОСТ В ТРЕНДА (Правило 3, IMPULSE RELOAD) - за ПЪРВИ път третирано като пълноправна алтернатива, не изолиран, несвързан механизъм', () => {
  it('Правило 3 LONG, без поточни данни -> LONG сигнал, идентично третиран на Правило 1/2 (никаква йерархия между правилата)', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.TREND_SECOND_CHANCE, direction: 'long' }], marketResult: {},
    });
    expect(r.regime).toBe('long');
    expect(r.rules).toEqual([RULE.TREND_SECOND_CHANCE]);
  });

  it('Правило 3 SHORT среща реално противоречащ поток (реюз на established evaluateEarlyEntryFlowContext, нулева нова логика за Правило 3) -> WAIT', () => {
    const r = resolveUnifiedDirectionRegime({
      candidates: [{ rule: RULE.TREND_SECOND_CHANCE, direction: 'short' }],
      marketResult: { takerBuyPressure: 68 },
    });
    expect(r.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(r.reason).toBe('contradicted_by_flow');
  });
});
