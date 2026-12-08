'use strict';

// EMS history + timeline notifications. Mixed into EmsDevice.prototype; `this` is
// the device instance. See drivers/energy_management/device.js.
const { EMS_HISTORY_MAX } = require('./constants');

module.exports = {

  /**
   * Books a tick the loop could not run because the previous one was still going.
   *
   * Lives here rather than inline in _tick() so it can be tested at all — device.js needs
   * the `homey` module and never loads in the test process. It also belongs with the other
   * "tell the user something happened" code: the counting is trivial, the judgement of
   * when to speak up is not.
   *
   * One skip is a single slow tick and harmless. Two in a row means the running tick has
   * outlasted two whole intervals, so the loop has stopped keeping time — that is worth a
   * word. Throttled to once an hour, because while the cause persists this fires every
   * other tick and a notification every 30 s would bury the timeline it means to warn in.
   *
   * @returns {boolean} true when this skip crossed the threshold and was announced
   */
  _noteTickSkip(tickMs, now = Date.now()) {
    this._diag.tickSkipped += 1;
    this._consecSkips = (this._consecSkips || 0) + 1;
    if (this._consecSkips !== 2) return false;

    // The running tick's own elapsed time and phase are the only figures that explain the
    // overrun, and the only ones available while it is still running. avg and max are
    // written when a tick FINISHES, so they describe every tick except the guilty one —
    // a five-minute tick was once announced as "max 1755 ms", which sent us looking in
    // the wrong place entirely.
    const runningMs = this._tickStartedAt ? now - this._tickStartedAt : null;
    const running = runningMs !== null ? `${Math.round(runningMs / 1000)}s` : 'unknown';
    this.log(`[EMS] tick overrun — 2 skipped in a row `
      + `(running ${running} in phase "${this._tickPhase || 'unknown'}", `
      + `interval ${tickMs} ms, avg ${this._diag.avgTickMs} ms over completed ticks)`);
    if (this._lastOverrunNotify && (now - this._lastOverrunNotify) <= 60 * 60_000) return false;
    this._lastOverrunNotify = now;
    this._postNotification('ems.notify.tickOverrun', { maxMs: this._diag.maxTickMs, intervalMs: tickMs });
    return true;
  },

  // Takes a locale key, not a sentence: the text follows Homey's language. Until 1.3.20 the
  // five EMS messages were German sentences in the code and reached a Dutch timeline as
  // "Batterie niedrig" (issue #39). The other drivers already went through homey.__().
  _postNotification(key, vars = {}) {
    if (!this.getSetting('enable_timeline_notifications')) return;
    const excerpt = this.homey.__(key, vars);
    this.homey.notifications.createNotification({ excerpt })
      .catch((e) => this.log(`[EMS] notification: ${e.message}`));
  },

  _addHistoryEvent(type, event, label, deviceId = null) {
    this._emsHistory.push({ ts: Date.now(), type, event, label, deviceId });
    if (this._emsHistory.length > EMS_HISTORY_MAX) this._emsHistory.splice(0, this._emsHistory.length - EMS_HISTORY_MAX);
    // Persist mode/device/system events, but coalesce bursts: one tick can add several
    // (mode + device start/stop), and writing the whole array to settings on each one is
    // wasteful. Debounce to a single write ~2 s after the last event. (Charger events are
    // saved periodically from the tick loop.)
    if (type === 'mode' || type === 'device' || type === 'system') this._scheduleHistorySave();
  },

  _scheduleHistorySave() {
    if (this._historySaveTimer) return; // a save is already pending
    this._historySaveTimer = this.homey.setTimeout(() => {
      this._historySaveTimer = null;
      this._saveHistory();
    }, 2000);
  },

  // Cancel any pending debounced save and persist immediately (call on shutdown).
  _flushHistorySave() {
    if (this._historySaveTimer) { this.homey.clearTimeout(this._historySaveTimer); this._historySaveTimer = null; }
    this._saveHistory();
  },

  _saveHistory() {
    this.homey.settings.set('ems_history', this._emsHistory.slice(-EMS_HISTORY_MAX));
  },

  getEmsHistory() {
    // Return shallow clones of the entries — the caller (settings UI via the API)
    // must not be able to mutate the EMS's live history objects by reference.
    return this._emsHistory.slice(-EMS_HISTORY_MAX).map((e) => ({ ...e }));
  },

};
