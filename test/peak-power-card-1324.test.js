'use strict';

// 1.3.24 — the card "Set maximum peak power". 1.3.23 read the peak shaving windows (register
// 47956) and a forum user confirmed them against FusionSolar: 08:00-22:00 and 22:00-08:00,
// 5 kW each. The card changes the limit only. It patches the power bytes of the block the
// battery returned and leaves every other byte alone — the window across midnight is stored
// with its end before its start, which a rebuilt block under the library's own rules would
// have refused.

const test   = require('node:test');
const assert = require('node:assert');
const path   = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const app  = require(path.join(ROOT, 'app.json'));
const peak = require(path.join(ROOT, 'lib', 'peak-periods.js'));

function block(windows, count = windows.length, fill = null) {
  const buf = Buffer.alloc(128);
  if (fill !== null) buf.fill(fill);
  buf.writeUInt16BE(count, 0);
  windows.forEach((w, i) => {
    const o = 2 + i * 9;
    buf.writeUInt16BE(w.start, o);
    buf.writeUInt16BE(w.end, o + 2);
    buf.writeUInt32BE(w.powerW, o + 4);
    buf.writeUInt8(w.days, o + 8);
  });
  return Array.from({ length: 64 }, (_, i) => buf.readUInt16BE(i * 2));
}
const bytes = (words) => Buffer.from(words.flatMap((w) => [w >> 8, w & 0xFF]));
const DANNY = [
  { start: 8 * 60, end: 22 * 60, powerW: 5000, days: 0x7F },
  { start: 22 * 60, end: 8 * 60, powerW: 5000, days: 0x7F },
];

test('withPower changes the power bytes of each window and nothing else', () => {
  const before = block(DANNY, 2, 0xA5); // unused slots full of something, as a battery might leave them
  const after = peak.withPower(before, 4500);
  assert.strictEqual(peak.format(peak.decode(after)), '08:00-22:00/1234567/4.5 kW; 22:00-08:00/1234567/4.5 kW');
  const a = bytes(before);
  const b = bytes(after);
  const changed = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) changed.push(i);
  // window 0 power at bytes 6–9, window 1 at 15–18; 5000 → 4500 differs in the low two bytes
  assert.ok(changed.every((i) => (i >= 6 && i <= 9) || (i >= 15 && i <= 18)), `changed bytes ${changed}`);
  assert.ok(changed.length > 0);
});

test('withPower refuses a block with no windows or a power out of range', () => {
  assert.throws(() => peak.withPower(block([]), 5000), /no windows/);
  assert.throws(() => peak.withPower(block(DANNY), -1), /out of range/);
  assert.throws(() => peak.withPower(block(DANNY), 1.5), /out of range/);
});

// ── the card ──────────────────────────────────────────────────────────────────

let reads = [];
let writes = [];
let readResult = null;   // words to return, an Error to throw, or undefined for "not answered"
let refuse = null;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'homey') return { Device: class {} };
  if (request === '../../lib/modbus-client') {
    const real = origLoad.call(this, request, parent, isMain);
    return {
      ...real,
      readModbusRegisters: async (host, port, unit, map) => {
        reads.push([host, port, unit, Object.values(map)[0][0]]);
        if (readResult instanceof Error) throw readResult;
        return { storageCapacityControlPeriods: readResult };
      },
      writeModbusRegisters: async (host, port, unit, reg, words) => {
        writes.push([reg, words]);
        if (refuse) throw refuse;
      },
    };
  }
  return origLoad.call(this, request, parent, isMain);
};
const Luna = require(path.join(ROOT, 'drivers', 'luna2000_modbus', 'device.js'));
Module._load = origLoad;

const EN = require(path.join(ROOT, 'locales', 'en.json'));
const tr = (k) => k.split('.').reduce((o, p) => (o ? o[p] : undefined), EN) || k;

function battery(settings = {}) {
  const d = Object.create(Luna.prototype);
  d.settings = { address: '192.0.2.1', port: 502, modbus_id: 1, peak_power_periods: '08:00-22:00/1234567/5 kW; 22:00-08:00/1234567/5 kW', ...settings };
  d.settingWrites = [];
  d.logs = [];
  d.listeners = {};
  const card = (id) => ({
    registerRunListener(fn) { d.listeners[id] = fn; return this; },
    registerArgumentAutocompleteListener() { return this; },
    trigger: async () => {},
  });
  d.homey = {
    __: tr,
    flow: { getActionCard: card, getConditionCard: card, getDeviceTriggerCard: card, getTriggerCard: card },
    notifications: { createNotification: async () => {} },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  };
  d.getSetting = (k) => d.settings[k];
  d.getSettings = () => ({ ...d.settings });
  d.setSettings = async (o) => { d.settingWrites.push(o); Object.assign(d.settings, o); };
  d.getCapabilityValue = () => null;
  d.hasCapability = () => true;
  d._set = async () => {};
  d.getStoreValue = () => null;
  d.setStoreValue = async () => {};
  d.log = (...a) => d.logs.push(a.join(' '));
  d.error = d.log;
  d._controlPollCounter = 0;
  d._registerFlowActions();
  return d;
}
const run = (d, args) => d.listeners.luna2000_set_peak_power({ ...args, device: d }, {});
const reset = (words) => { reads = []; writes = []; readResult = words; refuse = null; };

test('the card reads the windows fresh, writes the new limit, and the setting follows', async () => {
  const before = block(DANNY);
  reset(before);
  const d = battery();
  await run(d, { power: 4.25 });
  assert.deepStrictEqual(reads, [['192.0.2.1', 502, 1, 47956]]);
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0][0], 47956);
  assert.deepStrictEqual(writes[0][1], peak.withPower(before, 4250));
  assert.deepStrictEqual(d.settingWrites, [{ peak_power_periods: '08:00-22:00/1234567/4.25 kW; 22:00-08:00/1234567/4.25 kW' }]);
  assert.strictEqual(d._writeInProgress, false);
  assert.strictEqual(d._controlPollCounter, 4, 'read back with the next poll');
  assert.ok(d.logs.some((l) => l.includes('Write OK     [peak power → reg 47956]')), d.logs.join('\n'));
});

test('a refused write fails the flow with the reason, and the setting keeps the old limit', async () => {
  reset(block(DANNY));
  refuse = new Error('Modbus exception 3: Illegal data value');
  const d = battery();
  await assert.rejects(run(d, { power: 9 }), (err) => err.message.startsWith('The maximum peak power could not be written (Modbus exception 3')
    && err.message.includes('keeps its previous limit'));
  assert.deepStrictEqual(d.settingWrites, []);
  assert.strictEqual(d._writeInProgress, false);
});

test('nothing is written when the windows cannot be read, are not answered, or do not decode', async () => {
  const cases = [
    [new Error('Req timed out'), /\(Req timed out\)/],
    [undefined, /\(register 47956 not answered\)/], // the reason says what happened, not "expected 64 words"
    [block([], 99), /99 windows/],
  ];
  for (const [r, reason] of cases) {
    reset(r);
    const d = battery();
    await assert.rejects(run(d, { power: 5 }), /could not be read from the battery .*Nothing was written/);
    await assert.rejects(run(d, { power: 5 }), reason);
    assert.deepStrictEqual(writes, []);
  }
});

test('with no windows set the card says to set them in FusionSolar first', async () => {
  reset(block([]));
  const d = battery();
  await assert.rejects(run(d, { power: 5 }), /holds no peak shaving windows\. Set them in the FusionSolar app first/);
  assert.deepStrictEqual(writes, []);
});

test('the same limit is not written again; a value that is no power is refused before any read', async () => {
  reset(block(DANNY));
  const d = battery({ peak_power_periods: '—' });
  await run(d, { power: 5 });
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual(d.settingWrites, [{ peak_power_periods: '08:00-22:00/1234567/5 kW; 22:00-08:00/1234567/5 kW' }]);
  for (const power of [-1, 'abc', NaN]) {
    reset(block(DANNY));
    await assert.rejects(run(battery(), { power }), /must be a number of kW/);
    assert.deepStrictEqual(reads, []);
  }
});

test('the card is in the manifest for the Modbus battery, in every language', () => {
  const card = app.flow.actions.find((c) => c.id === 'luna2000_set_peak_power');
  assert.ok(card);
  const dev = card.args.find((a) => a.type === 'device');
  assert.strictEqual(dev.filter, 'driver_id=luna2000_modbus');
  const power = card.args.find((a) => a.name === 'power');
  assert.deepStrictEqual([power.type, power.min, power.max], ['number', 0, 1000]);
  for (const lang of ['en', 'de', 'nl']) {
    assert.match(card.titleFormatted[lang], /\[\[power\]\] kW/);
    assert.match(card.hint[lang], /47956/);
    assert.match(card.hint[lang], /Maximum peak power setting/);
    const loc = require(path.join(ROOT, 'locales', `${lang}.json`)).modbus.peak;
    for (const k of ['badPower', 'readFailed', 'noWindows', 'writeFailed']) assert.ok(loc[k], `${lang} ${k}`);
    assert.match(loc.readFailed, /\{\{error\}\}/);
    assert.match(loc.writeFailed, /\{\{error\}\}/);
  }
  // The setting and the mode card point at the new card rather than saying the app never writes the limits.
  const luna = app.drivers.find((x) => x.id === 'luna2000_modbus');
  const flat = (l) => l.flatMap((x) => (x.type === 'group' ? flat(x.children) : [x]));
  const mode = flat(luna.settings).find((s) => s.id === 'mode_capacity_control');
  assert.doesNotMatch(mode.hint.en, /does not write them/);
  assert.match(mode.hint.en, /Set maximum peak power/);
});

test('release: 1.3.24 with a changelog in en/de/nl, no Home Assistant', () => {
  const fs = require('fs');
  const [a, b, c] = app.version.split('.').map(Number);
  assert.ok(a > 1 || b > 3 || (b === 3 && c >= 24), app.version);
  const log = JSON.parse(fs.readFileSync(path.join(ROOT, '.homeychangelog.json'), 'utf8'))['1.3.24'];
  for (const lang of ['en', 'de', 'nl']) {
    assert.ok(log && log[lang], lang);
    assert.doesNotMatch(log[lang], /home assistant/i);
  }
});
