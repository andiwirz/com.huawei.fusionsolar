'use strict';

/**
 * The battery's peak shaving windows — "Maximum peak power setting" in FusionSolar — from
 * register 47956 (64 words), shown read-only in the device settings (1.3.23).
 *
 * Layout as wlcrs/huawei-solar-lib reads it (register_definitions/periods.py,
 * PeakSettingPeriodRegisters, struct format "H" + 14 × "HHIB", big-endian, no padding):
 * a word with the number of windows, then 14 slots of NINE bytes — start and end in minutes
 * since midnight (u16 each), the peak power in W (u32), and one byte with the days,
 * bit 0 = Sunday … bit 6 = Saturday. 2 + 14 × 9 = 128 bytes = 64 words.
 *
 * Nine bytes per slot means the slots do not sit on word boundaries: slot 1 starts in the
 * middle of a word. That is why the block is unpacked as bytes here, not as words like the
 * TOU windows. The layout is taken from that library; 1.3.23 only read it, and a forum user
 * confirmed it against FusionSolar (two windows, 08:00-22:00 and 22:00-08:00, 5 kW each, read
 * back exactly). That check also showed that FusionSolar stores a window across midnight with
 * its end before its start — the library's own validation (every day covered 00:00-24:00 in
 * sorted order) would refuse exactly that, so it is not copied here.
 *
 * Writing (1.3.24) changes the power only: withPower() patches the four power bytes of each
 * window in the block the battery returned and leaves every other byte as it was, so times,
 * days and unused slots go back exactly as the battery holds them.
 */

const MAX_PERIODS = 14;
const WORDS = 64;
const SLOT_BYTES = 9;

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// days[0] is Sunday, as in the register; the text says Sunday last, as 7 — same as the TOU field.
function daysToText(days) {
  let out = '';
  for (let d = 1; d <= 7; d++) if (days[d % 7]) out += String(d);
  return out;
}

/** 64 register words → windows. Throws on a block of the wrong size or a count no battery holds. */
function decode(words) {
  if (!Array.isArray(words) || words.length < WORDS) {
    throw new Error(`expected ${WORDS} words, got ${Array.isArray(words) ? words.length : typeof words}`);
  }
  const buf = Buffer.alloc(WORDS * 2);
  for (let i = 0; i < WORDS; i++) buf.writeUInt16BE(words[i] & 0xFFFF, i * 2);
  const count = buf.readUInt16BE(0);
  if (count > MAX_PERIODS) throw new Error(`device reports ${count} windows, the maximum is ${MAX_PERIODS}`);
  const periods = [];
  for (let i = 0; i < count; i++) {
    const o = 2 + i * SLOT_BYTES;
    const bits = buf.readUInt8(o + 8);
    periods.push({
      start:  buf.readUInt16BE(o),
      end:    buf.readUInt16BE(o + 2),
      powerW: buf.readUInt32BE(o + 4),
      days:   Array.from({ length: 7 }, (_, d) => (bits & (1 << d)) !== 0),
    });
  }
  return periods;
}

// 5000 → "5 kW", 4250 → "4.25 kW": FusionSolar shows kW, and so does this.
const kw = (w) => `${Number((w / 1000).toFixed(3))} kW`;

/**
 * Windows → the text the setting shows. A label shows one line, so the windows are joined
 * with "; ". Each reads like a TOU window with the power in place of + or -:
 * 08:00-22:00/1234567/5 kW. Shown as the battery holds it — a window that runs past midnight
 * keeps its end before its start. No windows → empty.
 */
function format(periods) {
  return periods.map((p) => `${hhmm(p.start)}-${hhmm(p.end)}/${daysToText(p.days)}/${kw(p.powerW)}`).join('; ');
}

/**
 * The block the battery returned, with every window's power set to `watts` and nothing else
 * changed. Throws on a block that does not decode, or one with no windows — there is nothing
 * to set a limit on.
 */
function withPower(words, watts) {
  const periods = decode(words);
  if (!periods.length) throw new Error('no windows');
  if (!Number.isInteger(watts) || watts < 0 || watts > 0xFFFFFFFF) throw new Error(`power ${watts} W out of range`);
  const buf = Buffer.alloc(WORDS * 2);
  for (let i = 0; i < WORDS; i++) buf.writeUInt16BE(words[i] & 0xFFFF, i * 2);
  for (let i = 0; i < periods.length; i++) buf.writeUInt32BE(watts, 2 + i * SLOT_BYTES + 4);
  return Array.from({ length: WORDS }, (_, i) => buf.readUInt16BE(i * 2));
}

/** The raw words as hex, for the log — the check on the layout above. */
function hex(words) {
  return (words || []).map((w) => (w & 0xFFFF).toString(16).padStart(4, '0')).join(' ');
}

module.exports = { MAX_PERIODS, WORDS, SLOT_BYTES, decode, format, withPower, hex };
