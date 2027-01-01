// UNIFIED DIRECTION ENGINE - ЕТАП II, т.2 (29.12.2026, собственик): "Единна
// посочна оценка преди изграждането на плана и преди R:R. Неприемлива цена
// или риск за едната посока никога не разрешава автоматично противоположната.
// Един резултат на възможност между механизмите, каналите и циклите."
//
// АРХИТЕКТУРНА КОНСТАТАЦИЯ (виж worker-unified-direction-engine.test.js -
// чистата арбитражна функция - и worker-direction-execution-engine.test.js,
// раздел (11) - wiring-ът в processWatchlistSymbol): тая гаранция вече Е
// изпълнена СТРУКТУРНО от Етап I/т.1 - resolveUnifiedDirectionRegime никога
// не чете цена/R:R (арбитрира само между structural rule candidates), и И
// ДВАТА production call site-а (processWatchlistSymbol/processMrPoolMember)
// смятат unifiedDirectionRegime/mrPoolUnifiedRegime ПРЕДИ какъвто и да е
// mexcLivePrice fetch/netRiskRewardRatio/SL-TP план. Тоя файл НЕ добавя нова
// production логика (няма пропуск за поправяне) - само НОВИ поведенчески/
// композиционни регресионни тестове, доказващи горното чрез РЕАЛНИ detector
// функции (не само ръчно построени candidate масиви, каквото
// worker-unified-direction-engine.test.js вече изчерпателно прави на чисто
// арбитражно ниво).
//
// ЧЕСТНО ЗА РАЗДЕЛ (1): опитахме buildFreshImpulseLongFixture/
// buildQuietReversalShortFixture (по-долу) първо върху ЕДИН СПОДЕЛЕН candle
// масив (точно какъвто production път подава - ereScanResult.c5Closed е
// ЕДИН масив за И ДВЕТЕ правила). Това се оказа МАТЕМАТИЧЕСКИ НЕВЪЗМОЖНО за
// тия два конкретни детектора (доказателство по-долу в коментара над
// describe (1)) - затова, точно както допуска самата задача, тук Правило 1
// (LONG) и Правило 2 (SHORT) идват от ДВА ОТДЕЛНИ, но поотделно напълно
// реалистични candle масива (всеки верифициран директно срещу реалните
// established детектори, нулево ръчно "found:true"/"breakoutConfirmed:true"
// фабрикуване) - candleFixtureLong е буквално established
// buildMaxChaseEligibleFixture() (worker-early-entry-live-gate.test.js), а
// candleFixtureShort е established buildQuietReversalFixtureShort() (СЪЩИЯ
// файл) - копирани тук локално (нова, самостоятелна тестова единица, без
// cross-file import), не преоткрити/примижени числа.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  resolveUnifiedDirectionRegime, UNIFIED_DIRECTION_RULE, UNIFIED_DIRECTION_REGIME,
  detectFreshImpulseAtr, pickImpulseForDirection,
  detectMrRegimeQuietReversal, evaluateMrRegimeStructureBreakConfirmed5m,
} from './worker/worker.js';

const RULE = UNIFIED_DIRECTION_RULE;

function candle(openTime, open, high, low, close, volume = 1000) {
  return { openTime, open, high, low, close, volume };
}

// = established buildMaxChaseEligibleFixture() (worker-early-entry-live-gate.test.js,
// мех. А, LONG) - верифицирана там с debug скрипт: импулс 0.81xATR(14,5м),
// обем 1.5x медиана, triggerLevel (предпоследна свещ, high=100.1) реално
// пробит от последната свещ (close=100.2) -> breakoutConfirmed:true.
function buildFreshImpulseLongFixture() {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 76; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(base + 76 * span, 100, 100.05, 99.8, 99.95, 1000));
  c5.push(candle(base + 77 * span, 99.95, 100.05, 99.9, 100.0, 1050));
  c5.push(candle(base + 78 * span, 100.0, 100.1, 99.95, 100.05, 1100)); // triggerLevel - предпоследна свещ, high=100.1
  c5.push(candle(base + 79 * span, 100.05, 100.2, 100.0, 100.2, 1500)); // финал - обемен скок + реален пробив
  const now = base + 79 * span + 60000;
  return { now, c5 };
}

// = established buildQuietReversalFixtureShort() (worker-early-entry-live-gate.test.js,
// мех. Б, SHORT, "Етап I.3" поправка) - свинг МАКСИМУМ, после тихо
// възстановяване надолу, финалната свещ РЕАЛНО затваря под диапазона на
// предходните 6 (evaluateMrRegimeStructureBreakConfirmed5m.brokeInDirection:true).
function buildQuietReversalShortFixture() {
  const base = 1_800_000_000_000, span = 300000;
  const c5 = [];
  for (let i = 0; i < 70; i++) c5.push(candle(base + i * span, 100, 100.3, 99.7, 100, 1000));
  c5.push(candle(base + 70 * span, 100, 100.5, 99.9, 100.4, 1200));    // свинг МАКСИМУМ
  c5.push(candle(base + 71 * span, 100.4, 100.45, 100.25, 100.3, 700));
  c5.push(candle(base + 72 * span, 100.3, 100.35, 100.1, 100.15, 1000)); // triggerLevel - предпоследна свещ, low=100.1
  c5.push(candle(base + 73 * span, 100.15, 100.2, 99.5, 99.6, 1500)); // финал - обемен скок + реален пробив
  const now = base + 73 * span + 60000;
  return { now, c5 };
}

// Мирогва ТОЧНО candidate-building кода на двата production call site-а
// (processWatchlistSymbol, worker.js ~9997-10015 / processMrPoolMember,
// ~18731-18750) - Правило 1 (IMPULSE_START) от detectFreshImpulseAtr+
// pickImpulseForDirection, Правило 2 (ACTUAL_REVERSAL) от
// detectMrRegimeQuietReversal+evaluateMrRegimeStructureBreakConfirmed5m.
function buildRealImpulseStartCandidate(c5, now, direction) {
  const picked = pickImpulseForDirection(detectFreshImpulseAtr(c5, now), direction);
  if (!picked?.breakoutConfirmed) return null;
  return { rule: RULE.IMPULSE_START, direction };
}
function buildRealActualReversalCandidate(c5, direction) {
  const reversal = detectMrRegimeQuietReversal(c5, direction);
  const structBreak = evaluateMrRegimeStructureBreakConfirmed5m({ direction, c5Closed: c5 });
  if (!(reversal.found && structBreak.brokeInDirection)) return null;
  return { rule: RULE.ACTUAL_REVERSAL, direction };
}

describe('(1) РЕАЛЕН detector-ски конфликт между Правило 1 (LONG, trend_continuation-стил пробив) и Правило 2 (SHORT, mean_reversion-стил тих обрат) -> resolveUnifiedDirectionRegime казва WAIT', () => {
  // ЧЕСТНА МАТЕМАТИЧЕСКА ПРИЧИНА ЕДИН СПОДЕЛЕН CANDLE МАСИВ ДА Е НЕВЪЗМОЖЕН
  // ЗА ТАЯ КОНКРЕТНА ДВОЙКА ДЕТЕКТОРА (проверено - не само предположено):
  // detectFreshImpulseAtr.breakoutConfirmed(LONG) изисква lastClose да е
  // СТРОГО НАД triggerCandle.high (triggerCandle = предпоследната свещ в
  // активния прозорец). Тъй като close<=high ЗА ВСЯКА свещ, това означава
  // lastClose > triggerCandle.close. Но detectMrRegimeQuietReversal(SHORT)
  // "stillMoving" проверката изисква lastClose <= prevClose, а prevClose там
  // Е БУКВАЛНО СЪЩАТА физическа свещ (confirmPart[-2] = предпоследната свещ
  // в целия списък, идентична на detectFreshImpulseAtr-овата triggerCandle,
  // щом тоя прозорец покрива последните свещи - винаги вярно тук). Двете
  // условия - lastClose > P.close (за LONG breakoutConfirmed) И lastClose <=
  // P.close (за SHORT stillMoving) - са взаимно изключващи се за ЕДНА И
  // СЪЩА последна/предпоследна двойка свещи. Затова тук, честно, Правило 1
  // и Правило 2 идват от ДВА отделни, но поотделно напълно реални detector
  // извиквания (виж header коментара по-горе) - не от един споделен масив.
  it('LONG candidate иде от РЕАЛЕН detectFreshImpulseAtr+pickImpulseForDirection резултат (breakoutConfirmed:true), не ръчно построен обект', () => {
    const { now, c5 } = buildFreshImpulseLongFixture();
    const picked = pickImpulseForDirection(detectFreshImpulseAtr(c5, now), 'long');
    expect(picked).toBeTruthy();
    expect(picked.breakoutConfirmed).toBe(true);
    expect(picked.direction).toBe('long');
  });

  it('SHORT candidate иде от РЕАЛЕН detectMrRegimeQuietReversal+evaluateMrRegimeStructureBreakConfirmed5m резултат (found:true + brokeInDirection:true), не ръчно построен обект', () => {
    const { c5 } = buildQuietReversalShortFixture();
    const reversal = detectMrRegimeQuietReversal(c5, 'short');
    const structBreak = evaluateMrRegimeStructureBreakConfirmed5m({ direction: 'short', c5Closed: c5 });
    expect(reversal.found).toBe(true);
    expect(structBreak.brokeInDirection).toBe(true);
  });

  it('двата РЕАЛНИ candidate-а (LONG от Правило 1 + SHORT от Правило 2), построени ТОЧНО както в production (unifiedCandidates.push(...)) -> resolveUnifiedDirectionRegime: WAIT, reason=opposite_direction_rule_satisfied', () => {
    const longFixture = buildFreshImpulseLongFixture();
    const shortFixture = buildQuietReversalShortFixture();
    const longCandidate = buildRealImpulseStartCandidate(longFixture.c5, longFixture.now, 'long');
    const shortCandidate = buildRealActualReversalCandidate(shortFixture.c5, 'short');
    expect(longCandidate).toEqual({ rule: RULE.IMPULSE_START, direction: 'long' });
    expect(shortCandidate).toEqual({ rule: RULE.ACTUAL_REVERSAL, direction: 'short' });

    const unifiedCandidates = [longCandidate, shortCandidate];
    const unifiedDirectionRegime = resolveUnifiedDirectionRegime({ candidates: unifiedCandidates, marketResult: {} });
    expect(unifiedDirectionRegime.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(unifiedDirectionRegime.reason).toBe('opposite_direction_rule_satisfied');
    expect(unifiedDirectionRegime.longRules).toEqual([RULE.IMPULSE_START]);
    expect(unifiedDirectionRegime.shortRules).toEqual([RULE.ACTUAL_REVERSAL]);
  });

  it('"неприемлив риск/цена за едната посока никога не разрешава автоматично противоположната" - дори при силно поддържащ поток ЗА SHORT, резултатът остава WAIT (потокът никога не арбитрира МЕЖДУ правилата, само ПОТВЪРЖДАВА/отхвърля ЕДНА вече единствена посока)', () => {
    const longFixture = buildFreshImpulseLongFixture();
    const shortFixture = buildQuietReversalShortFixture();
    const longCandidate = buildRealImpulseStartCandidate(longFixture.c5, longFixture.now, 'long');
    const shortCandidate = buildRealActualReversalCandidate(shortFixture.c5, 'short');
    const stronglyBearishFlow = { takerBuyPressure: 20, oiDeltaPct: -5, takerDelta5m: -5, takerDelta15m: -5 };
    const unifiedDirectionRegime = resolveUnifiedDirectionRegime({
      candidates: [longCandidate, shortCandidate], marketResult: stronglyBearishFlow,
    });
    expect(unifiedDirectionRegime.regime).toBe(UNIFIED_DIRECTION_REGIME.WAIT);
    expect(unifiedDirectionRegime.reason).toBe('opposite_direction_rule_satisfied');
  });
});

describe('(2) ДЕТЕРМИНИЗЪМ/ЧИСТОТА - СЪЩИТЕ candle входове -> байт-идентичен resolveUnifiedDirectionRegime резултат при повторно извикване ("едно решение между циклите", никакво скрито мутируемо състояние)', () => {
  it('извикване два пъти със СЪЩИТЕ реално изведени candidates (пресметнати НАНОВО от нулата всеки път от detectFreshImpulseAtr/detectMrRegimeQuietReversal) -> идентичен JSON резултат', () => {
    const longFixture = buildFreshImpulseLongFixture();
    const shortFixture = buildQuietReversalShortFixture();

    const run = () => {
      const longCandidate = buildRealImpulseStartCandidate(longFixture.c5, longFixture.now, 'long');
      const shortCandidate = buildRealActualReversalCandidate(shortFixture.c5, 'short');
      return resolveUnifiedDirectionRegime({ candidates: [longCandidate, shortCandidate], marketResult: {} });
    };

    const first = run();
    const second = run();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('извикване два пъти със СЪЩИЯ candidates масив И СЪЩИЯ marketResult обект (вкл. случай с единствена, непротиворечива посока + поток) -> идентичен JSON резултат', () => {
    const candidates = [{ rule: RULE.IMPULSE_START, direction: 'long' }, { rule: RULE.TREND_SECOND_CHANCE, direction: 'long' }];
    const marketResult = { takerBuyPressure: 61, oiDeltaPct: 1.2, takerDelta5m: 0.4, takerDelta15m: 0.6 };
    const first = resolveUnifiedDirectionRegime({ candidates, marketResult });
    const second = resolveUnifiedDirectionRegime({ candidates, marketResult });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.regime).toBe('long');
  });
});

describe('(3) СТРУКТУРНО ДОКАЗАТЕЛСТВО (source inspection) - в И ДВАТА production call site-а посочният арбитраж (resolveUnifiedDirectionRegime/mrPoolUnifiedRegime) е ТЕКСТУАЛНО И ПРИЧИННО ПРЕДИ каквото и да е цена/R:R изчисление (т.2 от директивата, клауза (а))', () => {
  const src = readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');
  // Реални идентификатори за "цена/риск/план" (проверени в текущия код, не
  // измислени) - mexcLivePrice/fetchMexcLivePrice (актуалната изпълнима
  // MEXC цена), netRiskRewardRatio (нетното R:R след такси,
  // buildMrExperimentalSignal/calcLiqFreedNetRrGate по-долу във файла),
  // buildMrExperimentalSignal (функцията, която реално построява SL/TP/R:R
  // плана за известието).
  const FORBIDDEN_BEFORE_REGIME = ['mexcLivePrice', 'fetchMexcLivePrice', 'netRiskRewardRatio', 'buildMrExperimentalSignal'];

  it('processWatchlistSymbol - между "const unifiedCandidates = [];" и самата "const unifiedDirectionRegime = resolveUnifiedDirectionRegime(...)" поръчка няма нито едно позоваване на цена/R:R/план', () => {
    const startIdx = src.indexOf('const unifiedCandidates = [];');
    expect(startIdx).toBeGreaterThan(-1);
    const callIdx = src.indexOf('const unifiedDirectionRegime = resolveUnifiedDirectionRegime(', startIdx);
    expect(callIdx).toBeGreaterThan(startIdx);
    const callEndIdx = src.indexOf(');', callIdx) + 2;
    expect(callEndIdx).toBeGreaterThan(callIdx);
    const block = src.slice(startIdx, callEndIdx);
    for (const name of FORBIDDEN_BEFORE_REGIME) {
      expect(block).not.toContain(name);
    }
    // ЧЕСТНО positive доказателство (не само отсъствие) - mexcLivePrice
    // ПЪРВИЯТ път се появява СЛЕД callEndIdx (реален fetch, само за
    // ПОБЕДИЛАТА посока, виж worker.js ~10048).
    const firstMexcLivePriceAfter = src.indexOf('mexcLivePrice', callEndIdx);
    expect(firstMexcLivePriceAfter).toBeGreaterThan(callEndIdx);
  });

  it('processMrPoolMember - между "let mrPoolDirectionWait = null;" и самата "const mrPoolUnifiedRegime = resolveUnifiedDirectionRegime(...)" поръчка няма нито едно позоваване на цена/R:R/план', () => {
    const startIdx = src.indexOf('let mrPoolDirectionWait = null;');
    expect(startIdx).toBeGreaterThan(-1);
    const callIdx = src.indexOf('const mrPoolUnifiedRegime = resolveUnifiedDirectionRegime(', startIdx);
    expect(callIdx).toBeGreaterThan(startIdx);
    const callEndIdx = src.indexOf(');', callIdx) + 2;
    expect(callEndIdx).toBeGreaterThan(callIdx);
    const block = src.slice(startIdx, callEndIdx);
    for (const name of FORBIDDEN_BEFORE_REGIME) {
      expect(block).not.toContain(name);
    }
    // ЧЕСТНО positive доказателство - mexcLivePrice fetch-ът за тоя път
    // (processMrPoolMember) е ПОД "if (matureEntry && episode && !episode.ss.entry
    // && !mrPoolDirectionWait)" - СЛЕД mrPoolDirectionWait решението, виж
    // worker.js ~18778.
    const firstMexcLivePriceAfter = src.indexOf('mexcLivePrice', callEndIdx);
    expect(firstMexcLivePriceAfter).toBeGreaterThan(callEndIdx);
    const matureEntryGateIdx = src.indexOf('if (matureEntry && episode && !episode.ss.entry && !episode.earlyEntry && !mrPoolDirectionWait) {', callEndIdx);
    expect(matureEntryGateIdx).toBeGreaterThan(callEndIdx);
    expect(firstMexcLivePriceAfter).toBeGreaterThan(matureEntryGateIdx);
  });
});
