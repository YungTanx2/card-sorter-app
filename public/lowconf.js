/**
 * Low-confidence tracking shared by both run pages (Card Sorter and Set Builder): the always-on
 * counter, and the burst pause.
 *
 * Why a burst pause: on this rig misses come in STRETCHES. A run on 2026-12-12 was ~3% low
 * confidence except for two stretches at 12/40 and 16/40, with the missed cards scoring low across
 * the board, which points at the setup at that moment (light, focus, landing), not at hard cards.
 * Nobody watches an unattended run, so a stretch like that quietly sends sellable cards to bulk
 * until it ends on its own. Pausing turns it into one trip to the machine.
 *
 * Counted reasons mirror session.ts UNRECOGNIZED_REASONS: the card was not identified, as opposed
 * to identified and cheap. Set Builder never produces 'not-a-card' with a thumbnail, but counting
 * it is still right: a stretch of empty-looking frames is the same kind of problem.
 */
window.LowConf = (function () {
  'use strict';

  const UNRECOGNIZED = Object.freeze(['low-confidence', 'signal-conflict', 'not-a-card']);
  const isUnrecognized = (reason) => UNRECOGNIZED.includes(reason);

  /** Run-wide rate at which the counter turns amber: the PRD's "<10% fall to bulk unnecessarily". */
  const WARN_RATE = 0.10;
  /** ...but not off the first handful of cards, where 1 of 3 would read as 33%. */
  const WARN_MIN_CARDS = 10;

  class BurstWatch {
    /** @param {{window:number, count:number}} rule  count <= 0 (or window < count) disables it */
    constructor(rule) {
      this.window = Math.max(0, Math.floor(rule && rule.window || 0));
      this.count = Math.max(0, Math.floor(rule && rule.count || 0));
      this.recent = [];   // 1 = unrecognized, newest last; never longer than window
      this.total = 0;
      this.low = 0;
    }

    get enabled() { return this.count > 0 && this.window >= this.count; }

    /**
     * Records one card. Returns true when this card completes a burst. The recent window is then
     * cleared, so resuming gets a fresh `window` cards before it can pause again: without that,
     * the very next miss would re-trigger off the same stretch that caused the first pause.
     */
    record(reason) {
      const miss = isUnrecognized(reason) ? 1 : 0;
      this.total++;
      this.low += miss;
      if (!this.enabled) return false;
      this.recent.push(miss);
      if (this.recent.length > this.window) this.recent.shift();
      const inWindow = this.recent.reduce((a, b) => a + b, 0);
      if (this.recent.length === this.window && inWindow >= this.count) {
        this.recent = [];
        return true;
      }
      return false;
    }

    /** What the pause banner says. */
    message() {
      return `${this.count} of the last ${this.window} cards were low-confidence. Something about the ` +
        'setup has probably changed: check the lights, that the camera is still in focus, and where ' +
        'cards are landing. The last card was already routed, so Resume carries on with the next one.';
    }
  }

  /**
   * Renders the counter tile: "12" with "4%" under the label, amber once the run-wide rate passes
   * WARN_RATE. `nEl` is the tile's number, `tileEl` the tile itself.
   */
  function renderCounter(watch, nEl, tileEl, pctEl) {
    nEl.textContent = String(watch.low);
    const rate = watch.total ? watch.low / watch.total : 0;
    if (pctEl) pctEl.textContent = watch.total ? Math.round(rate * 100) + '%' : '';
    tileEl.classList.toggle('warn', watch.total >= WARN_MIN_CARDS && rate >= WARN_RATE);
  }

  return { UNRECOGNIZED, isUnrecognized, BurstWatch, renderCounter, WARN_RATE, WARN_MIN_CARDS };
})();
