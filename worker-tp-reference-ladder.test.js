// TP1-TP5 ОБЩА РЕФЕРЕНТНА СТЪЛБИЦА - актуализация (директива 13.12.2026,
// собственикът установи при BTC и RENDER сигналите от 13.12.2026 11:45-11:46
// практически идентична %-дистанция до петте нива с предишната VIP-канал
// стълба). Нови фиксирани проценти (ПРЕДИ ливъридж, симетрично LONG/SHORT от
// входната цена): TP1 2.52%, TP2 4.68%, TP3 7.16%, TP4 9.04%, TP5 16.46%.
// Тества РЕАЛНИЯ worker.js (директен ESM import). Покрива:
// (A) TP_PCTS/calcTakeProfitLevels - точни нови стойности, LONG/SHORT симетрия
// (B) WhatsApp wiring (processWatchlistSymbol) - непроменено (вече съществуващо)
// (C) Telegram wiring (buildMrExperimentalSignal текст в processMrPoolMember) -
//     нов, явно надписан ред "Обща референтна стълбица TP1-TP5", отделен от
//     индивидуалния primaryTp
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { TP_PCTS, calcTakeProfitLevels } from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

describe('TP1-TP5 обща референтна стълбица (13.12.2026)', () => {
  describe('TP_PCTS / calcTakeProfitLevels', () => {
    it('носи точно новите 5 процента, в ред', () => {
      expect(TP_PCTS).toEqual([2.52, 4.68, 7.16, 9.04, 16.46]);
    });

    it('LONG - всяко ниво е над входната цена с точния процент', () => {
      const levels = calcTakeProfitLevels(100, 'long');
      [102.52, 104.68, 107.16, 109.04, 116.46].forEach((expected, i) => expect(levels[i]).toBeCloseTo(expected, 6));
    });

    it('SHORT - всяко ниво е под входната цена със същия процент (симетрично)', () => {
      const levels = calcTakeProfitLevels(100, 'short');
      [97.48, 95.32, 92.84, 90.96, 83.54].forEach((expected, i) => expect(levels[i]).toBeCloseTo(expected, 6));
    });

    it('стълбицата е монотонно нарастваща по %-дистанция от входа (TP1<TP2<...<TP5)', () => {
      const longLevels = calcTakeProfitLevels(100, 'long');
      for (let i = 1; i < longLevels.length; i++) expect(longLevels[i]).toBeGreaterThan(longLevels[i - 1]);
      const shortLevels = calcTakeProfitLevels(100, 'short');
      for (let i = 1; i < shortLevels.length; i++) expect(shortLevels[i]).toBeLessThan(shortLevels[i - 1]);
    });

    it('х3 ливъридж математическият еквивалент е точно 3х %-дистанцията (само мащаб, не нов принос)', () => {
      const atLeverage = TP_PCTS.map(p => p * 3);
      expect(atLeverage.map(p => Number(p.toFixed(2)))).toEqual([7.56, 14.04, 21.48, 27.12, 49.38]);
    });

    it('работи еднакво за различни монети (BTC-мащаб цена vs RENDER-мащаб цена) - фиксирана относителна стълба', () => {
      const btcLevels = calcTakeProfitLevels(90000, 'long');
      const renderLevels = calcTakeProfitLevels(4, 'long');
      const btcPct = btcLevels.map(p => (p - 90000) / 90000 * 100);
      const renderPct = renderLevels.map(p => (p - 4) / 4 * 100);
      btcPct.forEach((p, i) => expect(p).toBeCloseTo(renderPct[i], 6));
    });
  });

  describe('WhatsApp wiring (processWatchlistSymbol) - непроменено', () => {
    it('calcTakeProfitLevels се вика на всяко място, където показваме общата референтна стълбица', () => {
      const calls = (workerSrc.match(/(?<!function )calcTakeProfitLevels\(/g) || []).length;
      // WhatsApp TP1-5 ред + Telegram MR референтен ред + 3x referenceLadder в
      // sigstat записите (MR WhatsApp ENTRY, trend WhatsApp ENTRY, Telegram MR ENTRY).
      expect(calls).toBe(5);
    });

    it('WhatsApp редът остава TP${i+1}: formatPrice(tp) USD', () => {
      expect(workerSrc).toContain('calcTakeProfitLevels(price, direction).forEach((tp, i) => lines.push(`🎯 TP${i + 1}: ${formatPrice(tp)} USD`))');
    });
  });

  describe('Telegram wiring (buildMrExperimentalSignal/processMrPoolMember) - нов ред', () => {
    it('новият ред извиква calcTakeProfitLevels(entryPriceBinance, direction), явно надписан "Обща референтна стълбица"', () => {
      expect(workerSrc).toContain("`📐 Обща референтна стълбица TP1-TP5: ${calcTakeProfitLevels(experimental.entryPriceBinance, experimental.direction)");
    });

    it('новият ред е ДОПЪЛНИТЕЛЕН - не заменя/пипа съществуващия primaryTp ред', () => {
      expect(workerSrc).toContain('experimental.primaryTp != null ? `🎯 TP: ${formatPrice(experimental.primaryTp)} (${experimental.primaryTpSource})` : null,');
    });

    it('форматира всяко ниво с имената TP1..TP5, разделени с " · "', () => {
      const entryPrice = 100;
      const direction = 'long';
      const levels = calcTakeProfitLevels(entryPrice, direction);
      const rendered = levels.map((tp, i) => `TP${i + 1} ${tp}`).join(' · ');
      const parts = rendered.split(' · ');
      expect(parts).toHaveLength(5);
      [102.52, 104.68, 107.16, 109.04, 116.46].forEach((expected, i) => {
        expect(parts[i].startsWith(`TP${i + 1} `)).toBe(true);
        expect(Number(parts[i].split(' ')[1])).toBeCloseTo(expected, 6);
      });
    });
  });

  describe('Експортирани за тестваемост', () => {
    it('TP_PCTS и calcTakeProfitLevels са изложени в export блока', () => {
      expect(workerSrc).toMatch(/export\s*\{[\s\S]*?\bTP_PCTS\b[\s\S]*?\bcalcTakeProfitLevels\b/);
    });
  });
});
