'use strict';

// Three DC-side energy counters on the SUN2000 Modbus driver (1.3.28). Run: node --test
//
// Asked for by a user comparing the app with FusionSolar's inverter history export: "Total PV
// yield" (32108) and "MPPT 1/2 DC cumulative energy" (32212/32214). What must hold: a row
// appears only for a counter the inverter really reports, a missing value never overwrites a
// reading, an inverter without the MPPT registers loses nothing else, and Homey Energy keeps
// reading the AC counter.

const Module = require('module');
const _origLoad = Module._load;

let answer = () => ({});
let asked  = [];

Module._load = function (request, parent, isMain) {
  if (request === 'homey') return { Device: class {} };
  if (request === '../../lib/modbus-client') {
    return {
      ...realClient,
      readModbusRegisters: async (host, port, unitId, registers) => {
        asked.push(Object.keys(registers));
        const { values = {}, refused = [], error } = answer(registers);
        if (error) throw error;
        const out = {};
        for (const n of Object.keys(registers)) out[n] = values[n] ?? null;
        Object.defineProperty(out, 'unread', { value: new Set() });
        Object.defineProperty(out, 'refusedByDevice', { value: new Set(refused) });
        return out;
      },
    };
  }
  return _origLoad.call(this, request, parent, isMain);
};

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const path   = require('path');

const R          = require('../lib/modbus-registers.js');
const realClient = require('../lib/modbus-client.js');
const SunDevice  = require('../drivers/sun2000_modbus/device.js');

const app    = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app.json'), 'utf8'));
const driver = app.drivers.find((d) => d.id === 'sun2000_modbus');
const CAPS   = ['meter_power.pv_total', 'meter_power.mppt1', 'meter_power.mppt2'];

function makeDevice(caps = {}) {
  const d = Object.create(SunDevice.prototype);
  Object.assign(d, {
    caps, logs: [], added: [], failed: [],
    _fetchInProgress: false, _writeInProgress: false, _failureCount: 0,
    _prevDeviceStatus: null, _controlPollCounter: 4, _pvStringCount: null,
    log: (...a) => d.logs.push(a.join(' ')),
    error: (...a) => d.logs.push(a.join(' ')),
    getName: () => 'Inverter',
    getSetting: (k) => ({ address: '10.0.0.5', port: 502, modbus_id: 1, enable_timeline_notifications: false }[k]),
    getAvailable: () => true,
    setAvailable: async () => {},
    setUnavailable: async (m) => { d.failed.push(m); },
    hasCapability: (c) => c in d.caps,
    getCapabilityValue: (c) => d.caps[c] ?? null,
    getCapabilities: () => Object.keys(d.caps),
    setCapabilityValue: async (c, v) => { d.caps[c] = v; },
    addCapability: async (c) => { d.added.push(c); d.caps[c] = null; },
    removeCapability: async (c) => { delete d.caps[c]; },
    _fetchPowerMeter: async () => {},
    _fetchControl: async () => {},
    _trackPower: () => {},
    homey: { __: (k) => k, flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) } },
  });
  asked = [];
  return d;
}

const never = () => false;
const mppt  = (d) => d._fetchMpptEnergy('10.0.0.5', 502, 1, never);
const mpptReads = () => asked.filter((n) => n.some((x) => /^mppt\dDcEnergy$/.test(x)));

// ── registers ────────────────────────────────────────────────────────────────

test('the MPPT counters sit at 32212 and 32214, in kWh with a gain of 100', async () => {
  assert.deepStrictEqual(R.MPPT_ENERGY_REGISTERS.mppt1DcEnergy, [32212, 2, 'UINT32', 'MPPT 1 DC Energy (kWh)', -2]);
  assert.deepStrictEqual(R.MPPT_ENERGY_REGISTERS.mppt2DcEnergy, [32214, 2, 'UINT32', 'MPPT 2 DC Energy (kWh)', -2]);
  const raw = 1234567;
  const mem = { 32212: raw >>> 16, 32213: raw & 0xFFFF, 32214: 0, 32215: 4200 };
  const data = await realClient.readRegisters(R.MPPT_ENERGY_REGISTERS, {
    async readHoldingRegisters(start, count) {
      const buf = Buffer.alloc(count * 2);
      for (let i = 0; i < count; i++) buf.writeUInt16BE(mem[start + i] ?? 0, i * 2);
      return { response: { body: { valuesAsBuffer: buf } } };
    },
  });
  assert.strictEqual(data.mppt1DcEnergy, 12345.67);
  assert.strictEqual(data.mppt2DcEnergy, 42);
});

test('they are not part of the main poll, where a refusal would cost the neighbours', () => {
  const main = new Set(Object.values(R.REGISTERS).map((d) => d[0]));
  for (const def of Object.values(R.MPPT_ENERGY_REGISTERS)) assert.ok(!main.has(def[0]));
});

// ── a whole poll ─────────────────────────────────────────────────────────────

test('a poll adds and fills all three rows, beside an unchanged AC yield', async () => {
  answer = () => ({ values: { inputPower: 3000, accumulatedYieldEnergy: 9000.5, totalDcInputEnergy: 10250.25, mppt1DcEnergy: 6000.1, mppt2DcEnergy: 4250.15 } });
  const d = makeDevice({ measure_power: 0, meter_power: 9000 });
  await d._fetchAndUpdate();
  assert.deepStrictEqual(CAPS.map((c) => d.caps[c]), [10250.25, 6000.1, 4250.15]);
  assert.strictEqual(d.caps.meter_power, 9000.5);
});

test('the MPPT counters are read every fifth poll, not every one', async () => {
  answer = () => ({ values: { inputPower: 1, mppt1DcEnergy: 1, mppt2DcEnergy: 1 } });
  const d = makeDevice({ measure_power: 0 });
  for (let i = 0; i < 6; i++) await d._fetchAndUpdate();
  assert.strictEqual(mpptReads().length, 2);
});

test('an inverter without the MPPT registers keeps its poll', async () => {
  answer = (regs) => ('mppt1DcEnergy' in regs
    ? { refused: ['mppt1DcEnergy', 'mppt2DcEnergy'] }
    : { values: { inputPower: 3000, accumulatedYieldEnergy: 9000 } });
  const d = makeDevice({ measure_power: 0, meter_power: 0 });
  await d._fetchAndUpdate();
  assert.strictEqual(d.caps.measure_power, 3000);
  assert.strictEqual(d._failureCount, 0);
  assert.deepStrictEqual(d.added, []);
});

// ── when there is no value ───────────────────────────────────────────────────

test('no value, zero and the no-value markers add no row and overwrite nothing', async () => {
  for (const v of [null, undefined, NaN, 0, 0x7FFFFFFF / 100, 0xFFFFFFFF / 100]) {
    const fresh = makeDevice();
    await fresh._publishDcEnergy('meter_power.pv_total', v);
    assert.deepStrictEqual(fresh.added, [], `${v} added a row`);
    const kept = makeDevice({ 'meter_power.pv_total': 500 });
    await kept._publishDcEnergy('meter_power.pv_total', v);
    assert.strictEqual(kept.caps['meter_power.pv_total'], 500, `${v} replaced the reading`);
  }
});

test('one tracker only: the refused one is dropped, the other goes on being read', async () => {
  answer = () => ({ values: { mppt1DcEnergy: 77 }, refused: ['mppt2DcEnergy'] });
  const d = makeDevice();
  await mppt(d);
  await mppt(d);
  assert.deepStrictEqual(asked, [['mppt1DcEnergy', 'mppt2DcEnergy'], ['mppt1DcEnergy']]);
  assert.deepStrictEqual(d.added, ['meter_power.mppt1']);
});

test('refused registers are asked again after six hours, not before', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 25) });
  answer = () => ({ refused: ['mppt1DcEnergy', 'mppt2DcEnergy'] });
  const d = makeDevice();
  await mppt(d);
  t.mock.timers.tick(5 * 3600e3);
  await mppt(d);
  assert.strictEqual(asked.length, 1);
  t.mock.timers.tick(1 * 3600e3 + 1);
  await mppt(d);
  assert.strictEqual(asked.length, 2);
});

test('silence pauses after three attempts, but never once they have answered', async () => {
  const silent = () => ({ error: Object.assign(new Error('silent'), { modbusSilent: true }) });
  answer = silent;
  const d = makeDevice();
  for (let i = 0; i < 6; i++) await mppt(d);
  assert.strictEqual(asked.length, 3);

  const seen = makeDevice();
  answer = () => ({ values: { mppt1DcEnergy: 5, mppt2DcEnergy: 6 } });
  await mppt(seen);
  answer = silent;
  for (let i = 0; i < 6; i++) await mppt(seen);
  assert.strictEqual(asked.length, 7);
  assert.strictEqual(seen.caps['meter_power.mppt1'], 5);
});

test('a waiting write goes first', async () => {
  const d = makeDevice();
  await d._fetchMpptEnergy('10.0.0.5', 502, 1, () => true);
  assert.strictEqual(asked.length, 0);
});

// ── manifest ─────────────────────────────────────────────────────────────────

test('each counter has a title in three languages and is not promised at pairing', () => {
  const titles = new Set();
  for (const cap of [...CAPS, 'meter_power']) {
    const { title } = driver.capabilitiesOptions[cap];
    for (const l of ['en', 'de', 'nl']) assert.ok(title[l], `${cap}: no ${l} title`);
    titles.add(title.en);
  }
  assert.strictEqual(titles.size, 4);
  for (const cap of CAPS) assert.ok(!driver.capabilities.includes(cap));
});

test('the changelog names the counters as the tile does, and Homey Energy stays put', () => {
  assert.strictEqual(driver.energy.meterPowerExportedCapability, 'meter_power');
  const log = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.homeychangelog.json'), 'utf8'))['1.3.28'];
  for (const l of ['en', 'de', 'nl']) {
    for (const cap of [...CAPS, 'meter_power']) {
      assert.ok(log[l].includes(driver.capabilitiesOptions[cap].title[l]), `${l}: ${cap}`);
    }
  }
});
