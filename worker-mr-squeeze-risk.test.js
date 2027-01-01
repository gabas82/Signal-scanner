// MR SQUEEZE СРЕЩУ ENTRY (точка 6, 11.12.2026 - ESPORTS LONG казус, "LONG
// ENTRY срещу предупреждение за LONG SQUEEZE... предупреждението не трябва
// да остава само информативно... крайният резултат трябва да бъде обоснован:
// LONG/SHORT/WAIT/VETO... симетрично... сравни исторически случаите"). ЧИСТО
// SHADOW на тоя етап - verdict-ът се записва в MR Outcome Tracker-а (вече
// жив, т.3) за бъдеща сравнителна проверка, НЕ гейтва реално известие/VETO.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import {
  classifyMrSqueezeRisk, buildMrSqueezeRiskRationale,
  buildMrOutcomePending, buildMrOutcomeSummary,
} from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

describe('(A) classifyMrSqueezeRisk - 0-4 ескалация, никога не обръща посоката', () => {
  it("direction извън 'long'/'short' -> null", () => {
    expect(classifyMrSqueezeRisk({ direction: 'sideways' })).toBeNull();
  });

  it('нито един предупредителен сигнал -> verdict === direction (score 0)', () => {
    const r = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: false, oiDeltaPct: -1, longScore: 10, shortScore: 2, liqGravityDirection: 'long', liqGravityTier: 'confirmed' });
    expect(r.score).toBe(0);
    expect(r.verdict).toBe('long');
  });

  it('ТОЧНО 1 сигнал (само funding) -> verdict === direction (score 1, под "wait" прага)', () => {
    const r = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: true, oiDeltaPct: -5, longScore: 10, shortScore: 2, liqGravityDirection: 'long', liqGravityTier: 'confirmed' });
    expect(r.score).toBe(1);
    expect(r.verdict).toBe('long');
  });

  it("ТОЧНО 2 сигнала -> verdict='wait'", () => {
    // funding against + liq gravity against (OI пада - без 3-ти сигнал, momentum все още в полза)
    const r = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: true, oiDeltaPct: -5, longScore: 10, shortScore: 2, liqGravityDirection: 'short', liqGravityTier: 'confirmed' });
    expect(r.score).toBe(2);
    expect(r.verdict).toBe('wait');
  });

  it("3+ сигнала -> verdict='veto'", () => {
    const r = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: true, oiDeltaPct: 5, longScore: 2, shortScore: 10, liqGravityDirection: 'short', liqGravityTier: 'confirmed' });
    expect(r.score).toBe(4);
    expect(r.verdict).toBe('veto');
  });

  it('SHORT - СИМЕТРИЧНО обърнати знаци за momentumAgainst/liqGravityAgainst', () => {
    const r = classifyMrSqueezeRisk({ direction: 'short', fundingAgainstPosition: true, oiDeltaPct: 5, longScore: 10, shortScore: 2, liqGravityDirection: 'long', liqGravityTier: 'confirmed' });
    expect(r.signals.momentumAgainst).toBe(true); // longScore>shortScore е "срещу" SHORT
    expect(r.signals.liqGravityAgainst).toBe(true); // gravity 'long' е "срещу" SHORT
    expect(r.score).toBe(4);
    expect(r.verdict).toBe('veto');
  });

  it("liqGravityTier='none' -> liqGravityAgainst винаги false, независимо от посоката", () => {
    const r = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: false, oiDeltaPct: null, longScore: 5, shortScore: 5, liqGravityDirection: 'short', liqGravityTier: 'none' });
    expect(r.signals.liqGravityAgainst).toBe(false);
  });

  it('crowdGrowingAgainst изисква И funding against И oiDeltaPct>0 - нито едно само по себе си не е достатъчно', () => {
    const fundingOnly = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: true, oiDeltaPct: -3, longScore: 5, shortScore: 5, liqGravityDirection: null, liqGravityTier: 'none' });
    expect(fundingOnly.signals.crowdGrowingAgainst).toBe(false);
    const oiOnly = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: false, oiDeltaPct: 3, longScore: 5, shortScore: 5, liqGravityDirection: null, liqGravityTier: 'none' });
    expect(oiOnly.signals.crowdGrowingAgainst).toBe(false);
  });

  it('oiDeltaPct=null (липсващи данни) -> crowdGrowingAgainst=false, никога не твърди риск без база', () => {
    const r = classifyMrSqueezeRisk({ direction: 'long', fundingAgainstPosition: true, oiDeltaPct: null, longScore: 5, shortScore: 5, liqGravityDirection: null, liqGravityTier: 'none' });
    expect(r.signals.crowdGrowingAgainst).toBe(false);
  });
});

describe('(B) buildMrSqueezeRiskRationale', () => {
  it('risk=null -> null', () => {
    expect(buildMrSqueezeRiskRationale(null)).toBeNull();
  });
  it('verdict===direction -> "без значителен риск" текст', () => {
    const r = { direction: 'long', verdict: 'long', score: 0, signals: {} };
    expect(buildMrSqueezeRiskRationale(r)).toMatch(/Без значителен/);
  });
  it("verdict='wait' -> изброява точните сработили сигнали, с WAIT етикет", () => {
    const r = { direction: 'long', verdict: 'wait', score: 2, signals: { fundingAgainstPosition: true, crowdGrowingAgainst: false, liqGravityAgainst: true, momentumAgainst: false } };
    const text = buildMrSqueezeRiskRationale(r);
    expect(text).toMatch(/^WAIT/);
    expect(text).toContain('финансиране срещу посоката');
    expect(text).toContain('ликвидационен магнит срещу посоката');
    expect(text).not.toContain('OI');
    expect(text).not.toContain('моментумът');
  });
  it("verdict='veto' -> VETO етикет", () => {
    const r = { direction: 'short', verdict: 'veto', score: 4, signals: { fundingAgainstPosition: true, crowdGrowingAgainst: true, liqGravityAgainst: true, momentumAgainst: true } };
    expect(buildMrSqueezeRiskRationale(r)).toMatch(/^VETO/);
  });
});

describe('(C) buildMrOutcomePending/buildMrOutcomeSummary - squeezeVerdict wiring', () => {
  it('buildMrOutcomePending носи squeezeVerdict (null по подразбиране)', () => {
    const p1 = buildMrOutcomePending({ id: 'a', symbol: 'A', direction: 'long', mode: 'mean_reversion', entryAt: 1, entryPrice: 1, notificationSuppressed: false });
    expect(p1.squeezeVerdict).toBeNull();
    const p2 = buildMrOutcomePending({ id: 'b', symbol: 'B', direction: 'long', mode: 'mean_reversion', entryAt: 1, entryPrice: 1, notificationSuppressed: false, squeezeVerdict: 'wait' });
    expect(p2.squeezeVerdict).toBe('wait');
  });

  it("buildMrOutcomeSummary.bySqueezeVerdict - нормализира verdict===direction в 'clear', независимо от посоката", () => {
    const records = [
      { direction: 'long', squeezeVerdict: 'long', notificationSuppressed: false, results: { outcome5m: 2 } }, // clear
      { direction: 'short', squeezeVerdict: 'short', notificationSuppressed: false, results: { outcome5m: 1 } }, // СЪЩО clear (симетрично)
      { direction: 'long', squeezeVerdict: 'wait', notificationSuppressed: false, results: { outcome5m: -1 } },
      { direction: 'short', squeezeVerdict: 'veto', notificationSuppressed: false, results: { outcome5m: -3 } },
      { direction: 'long', squeezeVerdict: null, notificationSuppressed: false, results: { outcome5m: 5 } }, // без данни - НЕ в никоя кофа
    ];
    const summary = buildMrOutcomeSummary(records);
    expect(summary.bySqueezeVerdict.clear.m5.count).toBe(2);
    expect(summary.bySqueezeVerdict.wait.m5.count).toBe(1);
    expect(summary.bySqueezeVerdict.veto.m5.count).toBe(1);
    // null записът не се брои НИКЪДЕ - проверка, че не е "изтекъл" в clear по подразбиране
    const totalBucketed = summary.bySqueezeVerdict.clear.m5.count + summary.bySqueezeVerdict.wait.m5.count + summary.bySqueezeVerdict.veto.m5.count;
    expect(totalBucketed).toBe(4); // 5 общо записа, 1 без squeezeVerdict данни
  });

  it('празен масив -> bySqueezeVerdict всички нула, не хвърля', () => {
    const summary = buildMrOutcomeSummary([]);
    expect(summary.bySqueezeVerdict.clear.m5).toEqual({ count: 0, avgOutcomePct: null, winRatePct: null });
  });
});

describe('(D) wiring - структурна проверка (разположение в processMrPoolMember)', () => {
  it('squeezeRisk се смята ПРЕДИ maybeRecordMrOutcomePending, squeezeVerdict се подава коректно', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const entrySnapIdx = workerSrc.indexOf('episode.entrySnapshot = buildMrEntrySnapshot(', idx);
    expect(entrySnapIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(entrySnapIdx, entrySnapIdx + 3200);
    const squeezeIdx = block.indexOf('const squeezeRisk = experimental ? classifyMrSqueezeRisk(');
    const recordIdx = block.indexOf('await maybeRecordMrOutcomePending(env, {');
    expect(squeezeIdx).toBeGreaterThan(-1);
    expect(recordIdx).toBeGreaterThan(squeezeIdx);
    expect(block).toContain('squeezeVerdict: squeezeRisk ? squeezeRisk.verdict : null,');
  });

  it('squeezeRisk НЕ влияе на notificationSuppressed (reused непроменено, винаги изчислено от buildMrExperimentalSignal)', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    const block = workerSrc.slice(idx, idx + 36152); // 20.12.2026 QUEUE IMPULSE/TOP5 + 28.12.2026 Direction & Execution Engine MR STANDARD Telegram гейт/управленски известия + 31.12.2026 ЕТАП II ревизия т.1 (episode.earlyEntry unified arbitration candidate) + 31.12.2026 независима ревизия на 28dc534 (блокиращ проблем №1 - mrPoolUnifiedCandidates bothViable wiring) изтласкаха разстоянието допълнително - margin
    expect(block).toContain('const notificationSuppressed = !!(experimental && experimental.notificationSuppressed);');
    // squeezeRisk никъде не присъства в самата notificationSuppressed логика
    const nsIdx = block.indexOf('const notificationSuppressed = !!(experimental && experimental.notificationSuppressed);');
    const squeezeDefIdx = block.indexOf('const squeezeRisk = experimental ? classifyMrSqueezeRisk(');
    expect(squeezeDefIdx).toBeGreaterThan(nsIdx); // squeezeRisk се смята СЛЕД notificationSuppressed, не го пипа
  });
});
