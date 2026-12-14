'use strict';

// 1.3.22 — the two peak shaving cards wait for the battery. Both fired the write and returned
// at once, so a value the battery refused reached the log only and the flow read "done"; a
// forum user changed peak shaving and its backup SoC by flow, saw nothing change in
// FusionSolar, and had no way to tell from Homey whether the battery took them. The cards'
// titles said "capacity control", which nobody looking for "peak shaving" finds.

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const path   = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const app  = require(path.join(ROOT, 'app.json'));

let writes = [];
let refuse = null;           // an Error to throw from the next write, or null
let release = null;          // resolves a write held open by `hold`
let hold = false;
const writer = async (host, port, unit, reg, value) => {
  writes.push([reg, value]);
  if (hold) await new Promise((r) => { release = r; });
  if (refuse) throw refuse;
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'homey') return { Device: class {} };
  if (request === '../../lib/modbus-client') {
    const real = origLoad.call(this, request, parent, isMain);
    return { ...real, writeModbusRegister: writer, writeModbusU32: writer };
  }
  return origLoad.call(this, request, parent, isMain);
};
const Luna = require(path.join(ROOT, 'drivers', 'luna2000_modbus', 'device.js'));
Module._load = origLoad;

function battery(settings = {}) {
  const d = Object.create(Luna.prototype);
  d.settings = { address: '192.0.2.1', port: 502, modbus_id: 1, mode_capacity_control: '0', capacity_control_soc: 50, ...settings };
  d.settingWrites = [];
  d.logs = [];
  d.listeners = {};
  const card = (id) => ({
    registerRunListener(fn) { d.listeners[id] = fn; return this; },
    registerArgumentAutocompleteListener() { return this; },
    trigger: async () => {},
  });
  d.homey = {
    __: (k) => k,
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
  d.error = (...a) => d.logs.push(a.map((x) => String(x && x.message ? x.message : x)).join(' '));
  d._registerFlowActions();
  return d;
}
const run = (d, id, args) => d.listeners[id]({ ...args, device: d }, {});

test('the mode card writes 47954 and the device setting follows', async () => {
  writes = []; refuse = null; hold = false;
  const d = battery();
  await run(d, 'luna2000_set_capacity_control_mode', { mode: '1' });
  assert.deepStrictEqual(writes, [[47954, 1]]);
  assert.deepStrictEqual(d.settingWrites, [{ mode_capacity_control: '1' }]);
  assert.ok(d.logs.includes('Set peak shaving mode: 1 written'), d.logs.join('\n'));
  assert.strictEqual(d._writeInProgress, false);
});

test('the SoC card writes 47955 in tenths, whole percent, and the setting follows', async () => {
  writes = []; refuse = null; hold = false;
  const d = battery();
  await run(d, 'luna2000_set_capacity_control_soc', { target_soc: 70 });
  await run(d, 'luna2000_set_capacity_control_soc', { target_soc: 37.6 });
  await run(d, 'luna2000_set_capacity_control_soc', { target_soc: 140 });
  assert.deepStrictEqual(writes, [[47955, 700], [47955, 380], [47955, 1000]]);
  assert.deepStrictEqual(d.settingWrites, [{ capacity_control_soc: 70 }, { capacity_control_soc: 38 }, { capacity_control_soc: 100 }]);
});

test('a value the battery refuses fails the flow with the register and the reason', async () => {
  writes = []; hold = false;
  refuse = new Error('Modbus exception 2: Illegal data address');
  const d = battery();
  await assert.rejects(run(d, 'luna2000_set_capacity_control_mode', { mode: '2' }),
    /Set peak shaving mode: 2 failed \(register 47954\): Modbus exception 2/);
  await assert.rejects(run(d, 'luna2000_set_capacity_control_soc', { target_soc: 30 }),
    /failed \(register 47955\)/);
  assert.deepStrictEqual(d.settingWrites, [], 'a refused value is not shown as set');
  assert.strictEqual(d._writeInProgress, false);
  refuse = null;
});

test('the card is not done before the battery has answered', async () => {
  writes = []; refuse = null; hold = true;
  const d = battery();
  let done = false;
  const p = run(d, 'luna2000_set_capacity_control_soc', { target_soc: 20 }).then(() => { done = true; });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.strictEqual(done, false, 'the card returned while the write was still open');
  assert.strictEqual(d._writeInProgress, true);
  hold = false; release();
  await p;
  assert.strictEqual(done, true);
});

test('an unchanged setting is not written again', async () => {
  writes = []; refuse = null; hold = false;
  const d = battery({ mode_capacity_control: '1', capacity_control_soc: 70 });
  await run(d, 'luna2000_set_capacity_control_mode', { mode: '1' });
  await run(d, 'luna2000_set_capacity_control_soc', { target_soc: 70 });
  assert.strictEqual(writes.length, 2, 'the battery is still written — Homey may be out of date');
  assert.deepStrictEqual(d.settingWrites, []);
});

test('the card titles say "peak shaving" the way the device settings do, in every language', () => {
  const card = (id) => app.flow.actions.find((c) => c.id === id);
  const mode = card('luna2000_set_capacity_control_mode');
  const soc = card('luna2000_set_capacity_control_soc');
  const words = { en: /peak shaving/i, de: /Lastspitzenkappung/, nl: /piekafvlakking/i };
  for (const lang of ['en', 'de', 'nl']) {
    for (const c of [mode, soc]) {
      assert.match(c.title[lang], words[lang], `${c.id} ${lang}`);
      assert.match(c.titleFormatted[lang], words[lang], `${c.id} ${lang}`);
      assert.doesNotMatch(c.title[lang], /capacity control|Kapazitätssteuerung|capaciteitsregeling/i, `${c.id} ${lang}`);
      assert.match(c.hint[lang], /FusionSolar/, `${c.id} ${lang}: names the field in FusionSolar`);
    }
    assert.match(mode.titleFormatted[lang], /\[\[mode\]\]/);
    assert.match(soc.titleFormatted[lang], /\[\[target_soc\]\]/);
  }
  assert.match(soc.hint.en, /Backup power SOC for peak shaving/);
  assert.match(mode.hint.en, /fails with the reason/);
});

test('release: 1.3.22 with a changelog in en/de/nl, no Home Assistant', () => {
  const [a, b, c] = app.version.split('.').map(Number);
  assert.ok(a > 1 || b > 3 || (b === 3 && c >= 22), app.version);
  const log = JSON.parse(fs.readFileSync(path.join(ROOT, '.homeychangelog.json'), 'utf8'))['1.3.22'];
  for (const lang of ['en', 'de', 'nl']) {
    assert.ok(log && log[lang], lang);
    assert.doesNotMatch(log[lang], /home assistant/i);
  }
});
