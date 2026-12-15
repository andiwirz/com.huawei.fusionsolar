'use strict';

// 1.3.25 — every tick of a switched-on EMS sets a mode. A forum user's EMS tile read
// "disabled" for days while the EMS was on and held his battery for the expensive hours every
// 15 seconds; the settings page said "no status". He had one charger, switched to "EMS does
// not control it", and no other devices. _evaluateEvChargers skips such a charger before it
// proposes a mode, and the mode branches in _tickBody counted every configured charger, so
// they left the mode to the charger — nothing proposed one, and the tile kept the value it
// had from a moment the EMS was off.

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const path   = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'homey') return { Device: class {}, App: class {} };
  return origLoad.call(this, request, parent, isMain);
};
const EmsDevice = require(path.join(ROOT, 'drivers', 'energy_management', 'device.js'));
Module._load = origLoad;
const app = require(path.join(ROOT, 'app.json'));

const CHARGER = (enabled) => ({ id: 'c1', name: 'Laadrobot schuur', enabled, connected: false, powerW: 0, maxAmps: 16, phases: 3 });

// One tick of _tickBody with the readings stubbed and the decisions real.
async function tick({ chargers = [], simple = [], batteries = [], priceMode = null, soc = 89, caps = {} } = {}) {
  const d = Object.create(EmsDevice.prototype);
  const cfg = { battery_devices: batteries, meter_devices: [{ id: 'm' }] };
  d.caps = { onoff: true, ems_mode: 'disabled', ems_status_text: '—', charge_now: false, ...caps };
  d.logs = [];
  d.log = (...a) => d.logs.push(a.join(' '));
  d.error = d.log;
  d._debugLog = () => {};
  d._diag = {};
  d._warmupDone = true;
  d._lastSlowRefreshAt = Date.now();
  d._lastTickAt = Date.now() - 15000;
  d._heatPumpStates = new Map(); d._boilerStates = new Map(); d._poolStates = new Map();
  d._dehumidifierStates = new Map(); d._airconStates = new Map();
  d._batteryStates = new Map();
  for (const b of batteries) d._batteryStates.set(b.id, { fullFired: false, lowFired: false, priceMode });
  d._chargerStates = new Map();
  d.homey = { flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) } };
  d._getConfig = () => cfg;
  d.getCapabilityValue = (c) => d.caps[c] ?? null;
  d.setCapabilityValue = async (c, v) => { d.caps[c] = v; };
  d.hasCapability = () => true;
  d.getSetting = (k) => (k === 'homey_api_key' ? 'key' : null);
  d._getBattery = async () => ({ soc, powerW: 0, socPerDevice: Object.fromEntries(batteries.map((b) => [b.id, soc])) });
  d._getGridW = async () => 440;
  d._getPvW = async () => 0;
  d._getChargers = async () => chargers;
  d._getSimpleDevices = async (key) => (key === 'pool_devices' ? simple : []);
  d._getHouseW = async () => 440;
  d._trackChargeSession = () => {};
  d._trackSimpleDeviceDaily = () => {};
  d._checkBatteryTriggers = async () => {};
  d._checkBatteryPriceControl = async () => {};
  d._saveBatteryStates = () => {};
  d._announceForecastGate = () => {};
  d._checkScheduler = async () => {};
  d._saveSimpleStates = () => {};
  d._saveChargerStates = () => {};
  d._evaluateExportLimit = async () => {};
  d._buildDeviceReadings = () => [];
  d._releaseCharger = () => {};
  d._triggerModeFlow = async () => {};
  d._addHistoryEvent = () => {};
  d._evaluateSimpleDevices = async () => 0;
  await d._tickBody();
  await d._flushMode();
  return d;
}

test('the forum case: one charger out of EMS control, a priced battery holding — the tile says so', async () => {
  const d = await tick({ chargers: [CHARGER(false)], batteries: [{ id: 'b1', price_charge_enabled: true }], priceMode: 'hold' });
  assert.strictEqual(d.caps.ems_mode, 'holding');
  assert.strictEqual(d.caps.ems_status_text, 'Batterie hält für teure Stunden · Bat 89%');
  assert.strictEqual(d._diag.mode, 'holding', 'the settings page read "no status"');
});

test('the battery charging from the grid, and doing nothing special', async () => {
  const charge = await tick({ chargers: [CHARGER(false)], batteries: [{ id: 'b1', price_charge_enabled: true }], priceMode: 'charge', soc: 40 });
  assert.strictEqual(charge.caps.ems_mode, 'battery_priority');
  assert.strictEqual(charge.caps.ems_status_text, 'Batterie lädt aus dem Netz (günstige Stunden) · Bat 40%');
  const normal = await tick({ chargers: [CHARGER(false)], batteries: [{ id: 'b1', price_charge_enabled: true }], priceMode: 'normal' });
  assert.strictEqual(normal.caps.ems_mode, 'holding');
  assert.strictEqual(normal.caps.ems_status_text, 'Batterie normal · Bat 89%');
});

test('one charger out of EMS control and no battery control still ends the tick with a mode', async () => {
  const d = await tick({ chargers: [CHARGER(false)] });
  assert.notStrictEqual(d.caps.ems_mode, 'disabled');
  assert.strictEqual(d.caps.ems_mode, 'holding');
  assert.strictEqual(d.caps.ems_status_text, 'kein Überschuss · Bat 89%');
});

test('a battery with price control and nothing else is configured, not "configure the EMS"', async () => {
  const d = await tick({ batteries: [{ id: 'b1', price_charge_enabled: true }], priceMode: 'hold' });
  assert.strictEqual(d.caps.ems_mode, 'holding');
  assert.match(d.caps.ems_status_text, /Batterie hält/);
  const empty = await tick({ batteries: [{ id: 'b1' }] });
  assert.strictEqual(empty.caps.ems_mode, 'not_configured', 'a battery without price control is still nothing to run');
});

test('with nothing to switch, a low battery is not reported as a device limit', async () => {
  const d = await tick({ chargers: [CHARGER(false)], soc: 30 });
  assert.strictEqual(d.caps.ems_status_text, 'kein Überschuss · Bat 30%');
  const pool = await tick({ simple: [{ id: 'p1', name: 'Pool', enabled: true }], soc: 30 });
  assert.match(pool.caps.ems_status_text, /^30% < \d+%$/, 'with a device the limit still comes first');
  assert.strictEqual(pool.caps.ems_mode, 'battery_priority');
});

test('unchanged: devices configured but idle read as before, the limits first', async () => {
  const pool = [{ id: 'p1', name: 'Pool', enabled: true }];
  const plain = await tick({ simple: pool });
  assert.strictEqual(plain.caps.ems_mode, 'holding');
  assert.strictEqual(plain.caps.ems_status_text, 'kein Überschuss · Bat 89%');
  // a priced battery in "normal" adds nothing where a device could use a surplus
  const priced = await tick({ simple: pool, batteries: [{ id: 'b1', price_charge_enabled: true }], priceMode: 'normal' });
  assert.strictEqual(priced.caps.ems_status_text, 'kein Überschuss · Bat 89%');
  // an uncontrolled charger next to the pool takes the same branch as no charger at all
  const withCharger = await tick({ simple: pool, chargers: [CHARGER(false)] });
  assert.strictEqual(withCharger.caps.ems_status_text, 'kein Überschuss · Bat 89%');
});

test('the safety net is there, and the statuses use modes the tile already knows', () => {
  const src = fs.readFileSync(path.join(ROOT, 'drivers', 'energy_management', 'device.js'), 'utf8');
  const body = src.slice(src.indexOf('async _tickBody()'), src.indexOf('  _idleStatus(cfg, battery, socStr, { nothingToSwitch = false } = {}) {'));
  assert.match(body, /if \(!this\._tickMode\) \{\s*const s = this\._idleStatus/);
  assert.match(body, /const controlled\s+= chargers\.filter\(\(c\) => c\.enabled !== false\)/);
  const ids = app.capabilities.ems_mode.values.map((v) => v.id);
  const idle = src.slice(src.indexOf('  _idleStatus(cfg, battery, socStr, { nothingToSwitch = false } = {}) {'), src.indexOf('_batteryPriceState(cfg) {'));
  for (const m of idle.match(/MODES\.[A-Z_]+/g)) {
    const id = { BATTERY_PRIORITY: 'battery_priority', HOLDING: 'holding' }[m.slice(6)];
    assert.ok(id && ids.includes(id), m);
  }
});

test('release: 1.3.25 with a changelog in en/de/nl, no Home Assistant', () => {
  const [a, b, c] = app.version.split('.').map(Number);
  assert.ok(a > 1 || b > 3 || (b === 3 && c >= 25), app.version);
  const log = JSON.parse(fs.readFileSync(path.join(ROOT, '.homeychangelog.json'), 'utf8'))['1.3.25'];
  for (const lang of ['en', 'de', 'nl']) {
    assert.ok(log && log[lang], lang);
    assert.doesNotMatch(log[lang], /home assistant/i);
  }
});

test('several batteries: charging beats holding beats normal; a battery without price control does not count', () => {
  const d = Object.create(EmsDevice.prototype);
  d._batteryStates = new Map([['a', { priceMode: 'normal' }], ['b', { priceMode: 'hold' }], ['c', { priceMode: 'charge' }]]);
  const cfg = (ids) => ({ battery_devices: ['a', 'b', 'c'].map((id) => ({ id, price_charge_enabled: ids.includes(id) })) });
  assert.strictEqual(d._batteryPriceState(cfg(['a', 'b', 'c'])), 'charge');
  assert.strictEqual(d._batteryPriceState(cfg(['a', 'b'])), 'hold');
  assert.strictEqual(d._batteryPriceState(cfg(['a'])), 'normal');
  // c left price control while charging; its stale state must not name the status
  assert.strictEqual(d._batteryPriceState(cfg(['b'])), 'hold');
  assert.strictEqual(d._batteryPriceState(cfg([])), null);
});
