'use strict';

// 1.3.20 — issue #39: on a Dutch Homey the EMS timeline said "EMS: Batterie niedrig — 3%".
// The five EMS notifications were German sentences in the code. They are locale keys now,
// looked up in _postNotification through homey.__(), like every other driver's messages.
//
// Run: node --test

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const path   = require('path');

const ROOT    = path.join(__dirname, '..');
const LANGS   = ['en', 'de', 'nl'];
const locale  = Object.fromEntries(LANGS.map((l) => [l, require(path.join(ROOT, 'locales', `${l}.json`))]));
const history = require(path.join(ROOT, 'lib', 'ems', 'history.js'));

const KEYS = ['batteryFull', 'batteryLow', 'deviceStarted', 'deviceStopped', 'priceForecastStale', 'tickOverrun'];
const CALLERS = ['lib/ems/simpleDevices.js', 'lib/ems/priceForecast.js', 'lib/ems/history.js', 'drivers/energy_management/device.js'];
const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const placeholders = (s) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

// What Homey's __() does: look the key up, fill {{name}} placeholders.
function homeyFor(lang, sink) {
  return {
    __: (key, vars = {}) => {
      const s = key.split('.').reduce((o, k) => (o ? o[k] : undefined), locale[lang]);
      if (typeof s !== 'string') return key; // Homey shows the bare key when one is missing
      return s.replace(/\{\{(\w+)\}\}/g, (_m, v) => String(vars[v]));
    },
    notifications: { createNotification: async ({ excerpt }) => { sink.push(excerpt); } },
  };
}

function emsDevice(lang, { enabled = true } = {}) {
  const sent = [];
  const d = { sent, logs: [], log: (m) => d.logs.push(m), getSetting: () => enabled, homey: homeyFor(lang, sent) };
  return Object.assign(d, history);
}

test('the field case: battery low on a Dutch Homey is posted in Dutch', () => {
  const d = emsDevice('nl');
  d._postNotification('ems.notify.batteryLow', { soc: 3 });
  assert.deepStrictEqual(d.sent, ['EMS: Batterij bijna leeg — 3%']);
});

test('each language gets its own sentence, with the values filled in', () => {
  const out = {};
  for (const l of LANGS) {
    const d = emsDevice(l);
    d._postNotification('ems.notify.deviceStarted', { name: 'Pool' });
    out[l] = d.sent[0];
  }
  assert.deepStrictEqual(out, { en: 'EMS: Pool started', de: 'EMS: Pool gestartet', nl: 'EMS: Pool gestart' });
});

test('every EMS notification exists in en, de and nl, with the same placeholders', () => {
  for (const k of KEYS) {
    const en = locale.en.ems?.notify?.[k];
    assert.strictEqual(typeof en, 'string', `en ${k}`);
    for (const l of LANGS) {
      const s = locale[l].ems?.notify?.[k];
      assert.strictEqual(typeof s, 'string', `${l} ${k}`);
      assert.deepStrictEqual(placeholders(s), placeholders(en), `${l} ${k}: placeholders differ`);
    }
  }
});

test('the Dutch and English texts are not German', () => {
  for (const l of ['en', 'nl']) {
    for (const k of KEYS) {
      assert.doesNotMatch(locale[l].ems.notify[k], /Batterie|gestartet|gestoppt|Preisprognose|überlastet|niedrig/, `${l} ${k}`);
    }
  }
});

test('every key the code posts exists, and no caller passes a ready-made sentence any more', () => {
  const used = new Set();
  let calls = 0;
  for (const f of CALLERS) {
    const s = src(f);
    for (const m of s.matchAll(/this\._postNotification\(([^\n]*)\);/g)) {
      calls++;
      assert.doesNotMatch(m[1], /^`|^"|^'EMS/, `${f}: ${m[1]}`);
      for (const k of m[1].matchAll(/'ems\.notify\.(\w+)'/g)) used.add(k[1]);
    }
  }
  assert.strictEqual(calls, 5, 'five occasions post to the timeline');
  assert.deepStrictEqual([...used].sort(), [...KEYS].sort());
});

test('switched off, nothing is posted and nothing is translated', () => {
  const d = emsDevice('nl', { enabled: false });
  let looked = 0;
  const __ = d.homey.__;
  d.homey.__ = (...a) => { looked++; return __(...a); };
  d._postNotification('ems.notify.batteryLow', { soc: 3 });
  assert.deepStrictEqual(d.sent, []);
  assert.strictEqual(looked, 0);
});

test('the overrun warning goes through the locale too', () => {
  const d = emsDevice('en');
  d._diag = { tickSkipped: 0, avgTickMs: 400, maxTickMs: 9000 };
  d._noteTickSkip(15000);
  d._noteTickSkip(15000);
  assert.deepStrictEqual(d.sent, ['EMS: Control loop overloaded — one run takes up to 9000 ms, the interval is 15000 ms']);
});

test('the release: version 1.3.20 or later, the change in the changelog in every language', () => {
  const app = require(path.join(ROOT, 'app.json'));
  const [ma, mi, pa] = app.version.split('.').map(Number);
  assert.ok(ma * 1e6 + mi * 1e3 + pa >= 1003020, app.version);
  const log = require(path.join(ROOT, '.homeychangelog.json'))['1.3.20'];
  assert.ok(log, 'no changelog entry for 1.3.20');
  for (const l of LANGS) assert.ok(log[l] && log[l].length > 40, l);
  assert.doesNotMatch(JSON.stringify(log), /Home Assistant/);
});
