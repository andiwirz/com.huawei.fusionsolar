'use strict';

// 1.3.26 — the EMS status text follows Homey's language. What the Energy Management tile and
// its history say the EMS is doing was German on every Homey — a Dutch forum user's tile read
// "Batterie hält für teure Stunden" after 1.3.25. It was the last German part of the app (README,
// Languages). The texts are locale keys under ems.status now, looked up through homey.__() in
// lib/ems/statusText.js; the mode ids did not change.
//
// Run: node --test

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const path   = require('path');
const Module = require('module');

const ROOT   = path.join(__dirname, '..');
const LANGS  = ['en', 'de', 'nl'];
const locale = Object.fromEntries(LANGS.map((l) => [l, require(path.join(ROOT, 'locales', `${l}.json`))]));
const { statusText } = require(path.join(ROOT, 'lib', 'ems', 'statusText.js'));
const simple = require(path.join(ROOT, 'lib', 'ems', 'simpleDevices.js'));
const app = require(path.join(ROOT, 'app.json'));

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'homey') return { Device: class {}, App: class {} };
  return origLoad.call(this, request, parent, isMain);
};
const EmsDevice = require(path.join(ROOT, 'drivers', 'energy_management', 'device.js'));
Module._load = origLoad;

const FILES = ['drivers/energy_management/device.js', 'lib/ems/chargerControl.js', 'lib/ems/simpleDevices.js'];
const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const placeholders = (s) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
const KEYS = Object.keys(locale.de.ems.status);

// What Homey's __() does: look the key up, fill {{name}} placeholders.
function homeyFor(lang) {
  return {
    __: (key, vars = {}) => {
      const s = key.split('.').reduce((o, k) => (o ? o[k] : undefined), locale[lang]);
      if (typeof s !== 'string') return key; // Homey shows the bare key when one is missing
      return s.replace(/\{\{(\w+)\}\}/g, (_m, v) => String(vars[v]));
    },
    flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) },
  };
}

// One tick of _tickBody with the readings stubbed and the decisions real (as in the 1.3.25 test).
async function tick(lang, { chargers = [], batteries = [], priceMode = null, soc = 89, caps = {} } = {}) {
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
  d.homey = homeyFor(lang);
  d._getConfig = () => cfg;
  d.getCapabilityValue = (c) => d.caps[c] ?? null;
  d.setCapabilityValue = async (c, v) => { d.caps[c] = v; };
  d.hasCapability = () => true;
  d.getSetting = (k) => (k === 'homey_api_key' ? 'key' : null);
  d._getBattery = async () => ({ soc, powerW: 0, socPerDevice: Object.fromEntries(batteries.map((b) => [b.id, soc])) });
  d._getGridW = async () => 440;
  d._getPvW = async () => 0;
  d._getChargers = async () => chargers;
  d._getSimpleDevices = async () => [];
  d._getHouseW = async () => 440;
  for (const f of ['_trackChargeSession', '_trackSimpleDeviceDaily', '_saveBatteryStates', '_announceForecastGate',
    '_saveSimpleStates', '_saveChargerStates', '_releaseCharger', '_addHistoryEvent']) d[f] = () => {};
  for (const f of ['_checkBatteryTriggers', '_checkBatteryPriceControl', '_checkScheduler', '_evaluateExportLimit',
    '_triggerModeFlow']) d[f] = async () => {};
  d._buildDeviceReadings = () => [];
  d._evaluateSimpleDevices = async () => 0;
  d._chargerStop = async () => {};
  await d._tickBody();
  await d._flushMode();
  return d;
}

const PRICED = [{ id: 'b1', price_charge_enabled: true }];
const CHARGER = (enabled, extra = {}) => ({ id: 'c1', name: 'Laadrobot schuur', enabled, connected: false, powerW: 0,
  minAmps: 6, maxAmps: 16, phases: 3, chargeMode: 'solar', ...extra });

test('the forum case: a battery held for the expensive hours, on a Dutch and an English Homey', async () => {
  const nl = await tick('nl', { chargers: [CHARGER(false)], batteries: PRICED, priceMode: 'hold' });
  assert.strictEqual(nl.caps.ems_mode, 'holding');
  assert.strictEqual(nl.caps.ems_status_text, 'Batterij vastgehouden voor de dure uren · Bat 89%');
  const en = await tick('en', { chargers: [CHARGER(false)], batteries: PRICED, priceMode: 'hold' });
  assert.strictEqual(en.caps.ems_status_text, 'Battery held for the expensive hours · Bat 89%');
  const de = await tick('de', { chargers: [CHARGER(false)], batteries: PRICED, priceMode: 'hold' });
  assert.strictEqual(de.caps.ems_status_text, 'Batterie hält für teure Stunden · Bat 89%', 'German unchanged');
});

test('the charger texts go through the locale too', async () => {
  const noEv = await tick('en', { chargers: [CHARGER(true)], caps: { charge_now: true } });
  assert.strictEqual(noEv.caps.ems_mode, 'idle');
  assert.strictEqual(noEv.caps.ems_status_text, 'no EV connected · Bat 89%');
  const idle = await tick('nl', { chargers: [CHARGER(true)] });
  assert.strictEqual(idle.caps.ems_status_text, 'geen overschot · Bat 89%');
});

test('"n devices active" counts in the language, singular and plural', () => {
  const run = (lang, n) => {
    const on = new Map(Array.from({ length: n }, (_, i) => [`p${i}`, { isOn: true }]));
    const d = Object.assign({ homey: homeyFor(lang), _simpleStateMaps: () => ({ pool: on }) }, { _simpleActive: simple._simpleActive });
    return d._simpleActive({ pool: [...on.keys()].map((id) => ({ id, enabled: true })) }, ' · Bat 50%').text;
  };
  assert.strictEqual(run('en', 1), '1 device active · Bat 50%');
  assert.strictEqual(run('en', 2), '2 devices active · Bat 50%');
  assert.strictEqual(run('nl', 2), '2 apparaten actief · Bat 50%');
  assert.strictEqual(run('de', 1), '1 Gerät aktiv · Bat 50%');
  assert.strictEqual(run('de', 3), '3 Geräte aktiv · Bat 50%');
});

test('without a Homey that answers, the German text comes out — as before 1.3.26', () => {
  assert.strictEqual(statusText(null, 'noSurplus', { suffix: ' · Bat 5%' }), 'kein Überschuss · Bat 5%');
  assert.strictEqual(statusText({}, 'batteryNormal'), 'Batterie normal', 'a missing placeholder is left empty');
  assert.strictEqual(statusText({ __: (k) => k }, 'surplusW', { w: 300, suffix: '' }), '300 W Überschuss',
    'a Homey that only echoes the key falls back');
  assert.strictEqual(statusText(homeyFor('en'), 'surplusW', { w: 300, suffix: '' }), '300 W surplus');
});

test('every status key exists in en, de and nl, with the same placeholders', () => {
  assert.ok(KEYS.length >= 30, `${KEYS.length} keys`);
  for (const l of LANGS) {
    assert.deepStrictEqual(Object.keys(locale[l].ems.status).sort(), [...KEYS].sort(), l);
    for (const k of KEYS) {
      const s = locale[l].ems.status[k];
      assert.ok(typeof s === 'string' && s.trim(), `${l} ${k}`);
      assert.deepStrictEqual(placeholders(s), placeholders(locale.de.ems.status[k]), `${l} ${k}`);
    }
  }
});

test('the code uses every key, and every key it names exists', () => {
  const code = FILES.map(src).join('\n');
  const named = new Set([...code.matchAll(/statusText\(this\.homey, '(\w+)'/g)].map((m) => m[1]));
  // keys chosen by a ternary: `count === 1 ? 'xOne' : 'xMany'`, and the prefixes
  for (const m of code.matchAll(/'(\w+(?:One|Many)|prefix\w+)'/g)) named.add(m[1]);
  for (const k of named) assert.ok(KEYS.includes(k), `code names ${k}, the locale has no such key`);
  for (const k of KEYS) assert.ok(named.has(k), `${k} is in the locale but no code uses it`);
});

test('no German status sentence is left in the EMS code', () => {
  const GERMAN = /Überschuss|Ladeziel|Abstecken|Niedertarif|kein EV|Immer laden|Akku voll|Gerät|Batterie |Prognose-Sperre|Orange Budget|Tick-Fehler|Netzstrom|Konfiguriere|\bLader\b|Fahrzeug|Netzzähler|API-Schlüssel|wartet|günstig/;
  for (const f of FILES) {
    src(f).split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      assert.doesNotMatch(line, GERMAN, `${f}:${i + 1}`);
    });
  }
});

test('README no longer lists the status text as German', () => {
  const readme = src('README.md');
  assert.doesNotMatch(readme, /status text[^.]*is German in every language/);
  assert.match(readme, /status text[^.]*follows Homey's language\s+since 1\.3\.26/);
});

test('release: 1.3.26 with a changelog in en/de/nl, no Home Assistant', () => {
  const [a, b, c] = app.version.split('.').map(Number);
  assert.ok(a > 1 || b > 3 || (b === 3 && c >= 26), app.version);
  const log = JSON.parse(src('.homeychangelog.json'))['1.3.26'];
  for (const lang of LANGS) {
    assert.ok(log && log[lang], lang);
    assert.doesNotMatch(log[lang], /home assistant/i);
  }
});
