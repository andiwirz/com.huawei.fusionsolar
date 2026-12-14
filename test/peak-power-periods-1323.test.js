'use strict';

// 1.3.23 — the peak shaving windows, read only. A forum user asked for a card for FusionSolar's
// "Maximum peak power setting" (register 47956); the app had never read it, so the device
// settings showed peak shaving's mode and backup SoC but not the limits they work with. The
// layout — nine bytes per window, not word-aligned — comes from wlcrs/huawei-solar-lib and was
// not checked on a battery, so this release reads and shows it, logs the raw words for the
// check, and writes nothing.

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const path   = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const app  = require(path.join(ROOT, 'app.json'));
const peak = require(path.join(ROOT, 'lib', 'peak-periods.js'));

// Packs windows exactly as the library's struct format ">H" + 14 × "HHIB" does.
function block(windows, count = windows.length) {
  const buf = Buffer.alloc(128);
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
const ALL = 0x7F;

test('the two windows from the forum screenshot read as FusionSolar shows them', () => {
  const words = block([
    { start: 8 * 60, end: 22 * 60, powerW: 5000, days: ALL },
    { start: 22 * 60, end: 8 * 60, powerW: 5000, days: ALL },
  ]);
  assert.strictEqual(peak.format(peak.decode(words)), '08:00-22:00/1234567/5 kW; 22:00-08:00/1234567/5 kW');
});

test('the windows are unpacked as bytes: the second one starts in the middle of a word', () => {
  const words = block([
    { start: 0, end: 360, powerW: 3000, days: 0b0111110 },        // Monday–Friday
    { start: 360, end: 1439, powerW: 4250, days: 0b1000001 },     // Saturday, Sunday
    { start: 0, end: 1440, powerW: 123456, days: 0b0000001 },     // Sunday only
  ]);
  // Read as three-word slots like the TOU block, the second window would be garbage.
  assert.strictEqual(peak.format(peak.decode(words)),
    '00:00-06:00/12345/3 kW; 06:00-23:59/67/4.25 kW; 00:00-24:00/7/123.456 kW');
});

test('no windows read as empty; a block no battery can hold is refused', () => {
  assert.strictEqual(peak.format(peak.decode(block([]))), '');
  assert.throws(() => peak.decode(block([], 15)), /15 windows, the maximum is 14/);
  assert.throws(() => peak.decode(block([]).slice(0, 43)), /expected 64 words, got 43/);
  assert.throws(() => peak.decode(undefined), /expected 64 words/);
  assert.strictEqual(peak.hex([1, 0xABCD]), '0001 abcd');
});

// ── the device ──────────────────────────────────────────────────────────────────

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'homey') return { Device: class {} };
  return origLoad.call(this, request, parent, isMain);
};
const Luna = require(path.join(ROOT, 'drivers', 'luna2000_modbus', 'device.js'));
Module._load = origLoad;

function battery(settings = {}) {
  const d = Object.create(Luna.prototype);
  d.settings = { peak_power_periods: '—', ...settings };
  d.settingWrites = [];
  d.logs = [];
  d.getSetting = (k) => d.settings[k];
  d.setSettings = async (o) => { d.settingWrites.push(o); Object.assign(d.settings, o); };
  d.getStoreValue = () => null;
  d.setStoreValue = async () => {};
  d.log = (...a) => d.logs.push(a.join(' '));
  d.error = d.log;
  return d;
}

test('the setting shows what the battery holds, and the raw words go to the log once', async () => {
  const d = battery();
  const words = block([{ start: 0, end: 1440, powerW: 5000, days: ALL }]);
  await d._applyPeakPeriods(words);
  await d._applyPeakPeriods(words);
  assert.deepStrictEqual(d.settingWrites, [{ peak_power_periods: '00:00-24:00/1234567/5 kW' }]);
  const read = d.logs.filter((l) => l.startsWith('Peak power windows read:'));
  assert.strictEqual(read.length, 1, d.logs.join('\n'));
  assert.ok(read[0].includes(`raw: ${peak.hex(words)}`), read[0]);
});

test('no windows show "—", a block that does not decode and one that did not arrive change nothing', async () => {
  const d = battery({ peak_power_periods: '08:00-22:00/1234567/5 kW' });
  await d._applyPeakPeriods(undefined);
  await d._applyPeakPeriods(block([], 99));
  assert.deepStrictEqual(d.settingWrites, []);
  assert.ok(d.logs.some((l) => /not understood .*99 windows.*raw: 0063/.test(l)), d.logs.join('\n'));
  await d._applyPeakPeriods(block([]));
  assert.deepStrictEqual(d.settingWrites, [{ peak_power_periods: '—' }]);
});

// Since 1.3.24 the card "Set maximum peak power" writes 47956 — the one writer. Saving the
// settings still never does: the field is a label.
test('the block is read on its own every fifth poll, and only the card writes it', () => {
  const R = require(path.join(ROOT, 'lib', 'modbus-registers.js'));
  assert.deepStrictEqual(R.LUNA2000_PEAK_REGISTERS.storageCapacityControlPeriods.slice(0, 3), [47956, 64, 'WORDS']);
  assert.ok(!Object.values(R.CONTROL_REGISTERS).some((x) => x[0] === 47956));
  const src = fs.readFileSync(path.join(ROOT, 'drivers', 'luna2000_modbus', 'device.js'), 'utf8');
  const fetch = src.slice(src.indexOf('async _fetchControl('), src.indexOf('async _applyControl('));
  assert.match(fetch, /readModbusRegisters\(address, port, modbusId, LUNA2000_PEAK_REGISTERS, \(\) => this\._writeInProgress\)/);
  assert.match(fetch, /_applyPeakPeriods\(p\.storageCapacityControlPeriods\)/);
  const writers = src.match(/write\w*\([^)]*47956/g) || [];
  assert.strictEqual(writers.length, 1, writers.join('\n'));
  const card = src.slice(src.indexOf('async _setPeakPowerFromFlow('), src.indexOf('async onUninit('));
  assert.match(card, /writeModbusRegisters\(host, port, unit, 47956, out\)/);
  assert.doesNotMatch(src, /peak_power_periods[^\n]*changedKeys|changedKeys[^\n]*peak_power_periods/);
});

test('the setting is a read-only label in the peak shaving group, in every language', () => {
  const luna = app.drivers.find((x) => x.id === 'luna2000_modbus');
  const group = luna.settings.find((g) => g.type === 'group' && g.label.en === 'Peak shaving');
  const ids = group.children.map((s) => s.id);
  assert.deepStrictEqual(ids, ['mode_capacity_control', 'capacity_control_soc', 'peak_power_periods']);
  const s = group.children[2];
  assert.strictEqual(s.type, 'label');
  const synced = { en: /Synced from the inverter/, de: /mit dem Wechselrichter synchronisiert/, nl: /met de omvormer gesynchroniseerd/ };
  for (const lang of ['en', 'de', 'nl']) {
    assert.ok(s.label[lang], lang);
    assert.match(s.hint[lang], /47956/, lang);
    assert.match(s.hint[lang], /Maximum peak power setting/, `${lang}: names the field in FusionSolar`);
    assert.match(s.hint[lang], /08:00-22:00\/1234567\/5 kW/, `${lang}: the example matches what format() writes`);
    assert.match(s.hint[lang], synced[lang], lang);
  }
});

test('release: 1.3.23 with a changelog in en/de/nl, no Home Assistant', () => {
  const [a, b, c] = app.version.split('.').map(Number);
  assert.ok(a > 1 || b > 3 || (b === 3 && c >= 23), app.version);
  const log = JSON.parse(fs.readFileSync(path.join(ROOT, '.homeychangelog.json'), 'utf8'))['1.3.23'];
  for (const lang of ['en', 'de', 'nl']) {
    assert.ok(log && log[lang], lang);
    assert.doesNotMatch(log[lang], /home assistant/i);
  }
});
