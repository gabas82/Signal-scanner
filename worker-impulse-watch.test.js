// ЕДИНЕН МЕХАНИЗЪМ ЗА РАННО ЗАСИЧАНЕ НА ЛОКАЛЕН ИМПУЛС (12.12.2026, т.1 от
// спешния списък - "засичане на начални локални движения от 5-10%...
// независимо дали кандидатът идва от MR или DISCOVERY"). Тук - само чистата
// detectLocalImpulseMove функция (нулев мрежов fetch, споделена от двата
// канала). Следващите слоеве (confirmation gate, Discovery wiring, lifecycle
// diagnostics) идват в отделни, тествани стъпки (виж tasks v6-1b/c/d).
import { describe, it, expect } from 'vitest';
import {
  MR_IMPULSE_MIN_MOVE_PCT, MR_IMPULSE_LOOKBACK_MIN, detectLocalImpulseMove,
} from './worker/worker.js';

const NOW = 1_800_000_000_000;

function candle(openTime, { open, high, low, close }) {
  return { openTime, open, high, low, close, volume: 100 };
}

describe('detectLocalImpulseMove - входна валидация', () => {
  it('null/undefined candles -> null', () => {
    expect(detectLocalImpulseMove(null, NOW)).toBeNull();
    expect(detectLocalImpulseMove(undefined, NOW)).toBeNull();
  });
  it('празен масив -> null', () => {
    expect(detectLocalImpulseMove([], NOW)).toBeNull();
  });
  it('само 1 свещ в прозореца -> null (нужни са поне 2 за измерване на движение)', () => {
    const candles = [candle(NOW, { open: 1, high: 1.01, low: 0.99, close: 1 })];
    expect(detectLocalImpulseMove(candles, NOW)).toBeNull();
  });
  it('свещи извън lookback прозореца се игнорират -> под 2 валидни -> null', () => {
    const tooOld = NOW - (MR_IMPULSE_LOOKBACK_MIN + 30) * 60000;
    const candles = [
      candle(tooOld, { open: 1, high: 1.5, low: 0.5, close: 1 }),
      candle(NOW, { open: 1, high: 1.01, low: 0.99, close: 1 }),
    ];
    expect(detectLocalImpulseMove(candles, NOW)).toBeNull();
  });
});

describe('detectLocalImpulseMove - LONG движение (цена се качва от локален минимум)', () => {
  it('движение над прага (>5%) -> засича LONG, точния % от най-ниската low в прозореца', () => {
    const candles = [
      candle(NOW - 20 * 60000, { open: 1, high: 1.01, low: 1, close: 1 }),
      candle(NOW - 10 * 60000, { open: 1, high: 1.02, low: 0.99, close: 1.01 }),
      candle(NOW, { open: 1.01, high: 1.055, low: 1.01, close: 1.05 }),
    ];
    const r = detectLocalImpulseMove(candles, NOW);
    expect(r).not.toBeNull();
    expect(r.direction).toBe('long');
    expect(r.movePct).toBeCloseTo(((1.05 - 0.99) / 0.99) * 100, 5); // ≈6.06%
    expect(r.impulseStartAt).toBe(NOW - 10 * 60000); // най-ниската 'low' в прозореца
    expect(r.startPrice).toBe(0.99);
    expect(r.detectedAt).toBe(NOW);
    expect(r.lastPrice).toBe(1.05);
  });

  it('движение под прага (4.9%) -> null', () => {
    const candles = [
      candle(NOW - 10 * 60000, { open: 1, high: 1.01, low: 1, close: 1 }),
      candle(NOW, { open: 1, high: 1.05, low: 1, close: 1.049 }),
    ];
    expect(detectLocalImpulseMove(candles, NOW)).toBeNull();
  });

  it('по-голямо от прага движение (10%) -> засича с точния %', () => {
    const candles = [
      candle(NOW - 15 * 60000, { open: 1, high: 1.01, low: 1, close: 1 }),
      candle(NOW, { open: 1, high: 1.1, low: 1, close: 1.1 }),
    ];
    const r = detectLocalImpulseMove(candles, NOW);
    expect(r.direction).toBe('long');
    expect(r.movePct).toBeCloseTo(10, 5);
  });
});

describe('detectLocalImpulseMove - SHORT движение (цена пада от локален максимум)', () => {
  it('движение над прага надолу -> засича SHORT', () => {
    const candles = [
      candle(NOW - 15 * 60000, { open: 1, high: 1.1, low: 0.99, close: 1.08 }),
      candle(NOW, { open: 1.05, high: 1.06, low: 1.0, close: 1.02 }),
    ];
    const r = detectLocalImpulseMove(candles, NOW);
    expect(r).not.toBeNull();
    expect(r.direction).toBe('short');
    expect(r.movePct).toBeCloseTo(((1.1 - 1.02) / 1.1) * 100, 5);
    expect(r.impulseStartAt).toBe(NOW - 15 * 60000);
    expect(r.startPrice).toBe(1.1);
  });
});

describe('detectLocalImpulseMove - симетрия LONG/SHORT и избор на по-голямото движение', () => {
  it('движение и в двете посоки в прозореца -> избира по-голямото, без предпочитание на посока', () => {
    // надолу 6% последвано от нагоре 20% -> избира LONG (по-голямото)
    const candles = [
      candle(NOW - 20 * 60000, { open: 1, high: 1, low: 1, close: 1 }),
      candle(NOW - 10 * 60000, { open: 1, high: 1, low: 0.94, close: 0.95 }), // надолу 6% от 1.0
      candle(NOW, { open: 0.95, high: 1.128, low: 0.95, close: 1.128 }), // нагоре от 0.94 -> ~20%
    ];
    const r = detectLocalImpulseMove(candles, NOW);
    expect(r.direction).toBe('long');
  });

  it('обратно - по-голямо движение надолу -> избира SHORT (идентична логика, няма LONG bias)', () => {
    const candles = [
      candle(NOW - 20 * 60000, { open: 1, high: 1, low: 1, close: 1 }),
      candle(NOW - 10 * 60000, { open: 1, high: 1.06, low: 1, close: 1.05 }), // нагоре 6%
      candle(NOW, { open: 1.05, high: 1.06, low: 0.848, close: 0.848 }), // надолу от 1.06 -> ~20%
    ];
    const r = detectLocalImpulseMove(candles, NOW);
    expect(r.direction).toBe('short');
  });

  it('равни по размер движения (ръб случай) -> up>=down печели LONG по конструкция', () => {
    const candles = [
      candle(NOW - 10 * 60000, { open: 1, high: 1, low: 0.95, close: 1 }), // low=0.95
      candle(NOW, { open: 1, high: 1.05, low: 0.95, close: 1 }), // close=1, high=1.05
    ];
    // upMovePct = (1-0.95)/0.95*100 ≈ 5.263; downMovePct = (1.05-1)/1.05*100 ≈ 4.762
    const r = detectLocalImpulseMove(candles, NOW);
    expect(r.direction).toBe('long');
  });
});

describe('detectLocalImpulseMove - персонализируем праг/lookback (opts)', () => {
  it('opts.minMovePct override - по-нисък праг засича движение, което иначе би пропуснато', () => {
    const candles = [
      candle(NOW - 10 * 60000, { open: 1, high: 1, low: 1, close: 1 }),
      candle(NOW, { open: 1, high: 1.02, low: 1, close: 1.02 }), // 2%
    ];
    expect(detectLocalImpulseMove(candles, NOW)).toBeNull(); // под подразбиращия 5% праг
    const r = detectLocalImpulseMove(candles, NOW, { minMovePct: 1 });
    expect(r).not.toBeNull();
    expect(r.direction).toBe('long');
  });

  it('opts.lookbackMin override - по-широк прозорец вижда по-стар екстремум', () => {
    const old = NOW - 90 * 60000; // извън подразбиращия 60мин lookback
    const candles = [
      candle(old, { open: 1, high: 1, low: 0.8, close: 1 }), // low 0.8, 20% под последното close
      candle(NOW - 5 * 60000, { open: 1, high: 1, low: 0.99, close: 1 }),
      candle(NOW, { open: 1, high: 1.001, low: 0.999, close: 1 }),
    ];
    expect(detectLocalImpulseMove(candles, NOW)).toBeNull(); // старият екстремум е извън подразбиращия прозорец, в прозореца движението е <5%
    const r = detectLocalImpulseMove(candles, NOW, { lookbackMin: 120 });
    expect(r).not.toBeNull();
    expect(r.impulseStartAt).toBe(old);
  });
});

describe('MR_IMPULSE_MIN_MOVE_PCT / MR_IMPULSE_LOOKBACK_MIN - константи', () => {
  it('стойности, описани в коментара (5% праг, 60мин lookback)', () => {
    expect(MR_IMPULSE_MIN_MOVE_PCT).toBe(5);
    expect(MR_IMPULSE_LOOKBACK_MIN).toBe(60);
  });
});
