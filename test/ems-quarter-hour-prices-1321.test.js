'use strict';

// 1.3.21 — issue #41: 15-minute day-ahead prices. The "Set price forecast" card took every
// value of the array as one hour, so the 96 quarter-hour prices of a Danish day were spread
// over four days and the cheap windows the EMS picked were at the wrong times. The array
// carries no times; a day's array now says its slot length by its count.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const pv = require('../lib/ems/pvForecast.js');
const price = require('../lib/ems/priceForecast.js');

const H = 3600_000;
const Q = 15 * 60_000;

function makeDevice(tz = 'UTC', extra = {}) {
  const store = {};
  return Object.assign(Object.create(null), pv, price, {
    homey: { clock: { getTimezone: () => tz } },
    log: () => {},
    setStoreValue: async (k, v) => { store[k] = v; },
    getStoreValue: async (k) => store[k],
    _getConfig: () => ({}),
    _store: store,
    _priceForecast: null,
    _priceSlotMinutes: null,
  }, extra);
}
const prices = (n, f = (i) => i / 100) => JSON.stringify(Array.from({ length: n }, (_, i) => f(i)));

test('Per\'s case: 96 prices for today are quarter hours from midnight to midnight', async () => {
  const d = makeDevice();
  const now = Date.UTC(2026, 11, 12, 14, 37);
  const midnight = Date.UTC(2026, 11, 12);
  await d._ingestPriceForecast(prices(96), 'this_day', now);
  assert.strictEqual(d._priceForecast.length, 96);
  assert.deepStrictEqual(d._priceForecast[1], { start: midnight + Q, end: midnight + 2 * Q, price: 0.01 });
  assert.strictEqual(d._priceForecast[95].end, midnight + 24 * H, 'the last price ends at midnight, not three days later');
  assert.strictEqual(d._priceForecastSummary(now).nowPrice, 0.58, '14:30–14:45 is value 58');
});

test('24 values, or a count that does not divide the day, stay hours', async () => {
  const now = Date.UTC(2026, 11, 12, 0);
  for (const n of [24, 3, 10, 97]) {
    const d = makeDevice();
    await d._ingestPriceForecast(prices(n), 'this_day', now);
    assert.strictEqual(d._priceForecast[0].end - d._priceForecast[0].start, H, `${n} values`);
  }
  const d = makeDevice();
  await d._ingestPriceForecast(prices(48), 'this_day', now);
  assert.strictEqual(d._priceForecast[0].end - d._priceForecast[0].start, 30 * 60_000, '48 values are half hours');
});

test('clock-change days: 92 and 100 quarter hours, 23 and 25 hours', async () => {
  const tz = 'Europe/Copenhagen';
  const shortDay = Date.parse('2026-03-29T12:00:00+02:00');
  const longDay = Date.parse('2026-10-25T12:00:00+01:00');
  const len = async (n, period, at) => {
    const d = makeDevice(tz);
    await d._ingestPriceForecast(prices(n), period, at);
    return (d._priceForecast[0].end - d._priceForecast[0].start) / 60_000;
  };
  assert.strictEqual(await len(92, 'this_day', shortDay), 15);
  assert.strictEqual(await len(23, 'this_day', shortDay), 60);
  assert.strictEqual(await len(100, 'this_day', longDay), 15);
  assert.strictEqual(await len(25, 'this_day', longDay), 60);
  // "tomorrow" is measured on tomorrow, not today
  assert.strictEqual(await len(100, 'tomorrow', Date.parse('2026-10-24T13:00:00+02:00')), 15);
  assert.strictEqual(await len(96, 'tomorrow', Date.parse('2026-10-24T13:00:00+02:00')), 60, '96 on a 25-hour day are not quarter hours');
  const d = makeDevice(tz);
  await d._ingestPriceForecast(prices(100), 'this_day', longDay);
  assert.strictEqual(d._priceForecast[99].end, Date.parse('2026-10-26T00:00:00+01:00'));
});

test('"next hours" takes the length of the last day array and starts at the current quarter hour', async () => {
  const now = Date.UTC(2026, 11, 12, 14, 37, 12, 345);
  const d = makeDevice();
  await d._ingestPriceForecast(prices(96), 'this_day', now);
  await d._ingestPriceForecast(JSON.stringify([9, 8]), 'next_hours', now);
  const at = (ms) => d._priceForecast.find((s) => s.start === ms);
  assert.strictEqual(at(Date.UTC(2026, 11, 12, 14, 30)).price, 9);
  assert.strictEqual(at(Date.UTC(2026, 11, 12, 14, 45)).price, 8);
  assert.strictEqual(at(Date.UTC(2026, 11, 12, 15, 0)).price, 0.6, 'the rest of the day stays');
  assert.strictEqual(d._priceForecast.length, 96);

  const fresh = makeDevice();
  await fresh._ingestPriceForecast(JSON.stringify([9, 8]), 'next_hours', now);
  assert.deepStrictEqual(fresh._priceForecast.map((s) => s.start), [Date.UTC(2026, 11, 12, 14), Date.UTC(2026, 11, 12, 15)],
    'without a day array it is hours, as before');

  const told = makeDevice();
  await told._ingestPriceForecast(JSON.stringify([9, 8]), 'next_quarter_hours', now);
  assert.deepStrictEqual(told._priceForecast.map((s) => s.start), [Date.UTC(2026, 11, 12, 14, 30), Date.UTC(2026, 11, 12, 14, 45)]);
  await told._ingestPriceForecast(JSON.stringify([7]), 'next_hours', now + 20 * 60_000);
  assert.strictEqual(told._priceForecast.find((s) => s.start === Date.UTC(2026, 11, 12, 14, 45)).price, 7,
    'the card\'s choice is remembered for a later "next hours"');
});

test('a day array of hours resets the remembered length', async () => {
  const now = Date.UTC(2026, 11, 12, 14, 37);
  const d = makeDevice();
  await d._ingestPriceForecast(prices(96), 'this_day', now);
  await d._ingestPriceForecast(prices(24), 'tomorrow', now);
  await d._ingestPriceForecast(JSON.stringify([5]), 'next_hours', now);
  const s = d._priceForecast.find((x) => x.price === 5);
  assert.deepStrictEqual([s.start, s.end], [Date.UTC(2026, 11, 12, 14), Date.UTC(2026, 11, 12, 15)]);
});

test('switching the source from hours to quarter hours leaves no hour behind', async () => {
  const now = Date.UTC(2026, 11, 12, 0);
  const d = makeDevice();
  await d._ingestPriceForecast(prices(24, () => 1), 'this_day', now);
  await d._ingestPriceForecast(prices(96, () => 2), 'this_day', now);
  assert.strictEqual(d._priceForecast.length, 96);
  assert.ok(d._priceForecast.every((s) => s.price === 2 && s.end - s.start === Q));
  await d._ingestPriceForecast(prices(24, () => 3), 'this_day', now);
  assert.strictEqual(d._priceForecast.length, 24, 'and back');
});

test('the remembered length survives a restart', async () => {
  const d = makeDevice();
  await d._ingestPriceForecast(prices(96), 'this_day', Date.UTC(2026, 11, 12, 1));
  assert.strictEqual(d._store.priceForecast.slotMinutes, 15);
  const again = makeDevice('UTC', { getStoreValue: async () => d._store.priceForecast });
  await again._restorePriceForecast();
  assert.strictEqual(again._priceSlotMinutes, 15);
  assert.strictEqual(again._priceForecast.length, 96);
});

test('the slot pickers count a quarter hour as a quarter of an hour', () => {
  const d = makeDevice();
  const t0 = Date.UTC(2026, 11, 12, 0);
  const quarters = Array.from({ length: 16 }, (_, i) => ({ start: t0 + i * Q, end: t0 + (i + 1) * Q, price: i === 5 || i === 6 || i === 9 || i === 12 ? 0.01 : 0.5 + i / 100 }));
  assert.deepStrictEqual([...d._priceSelectCheapestSlots(quarters, 1, 0, true)].sort((a, b) => a - b),
    [5, 6, 9, 12].map((i) => t0 + i * Q), 'one hour of charging = the four cheapest quarter hours');
  assert.strictEqual(d._priceSelectCheapestSlots(quarters, 0.5).size, 2);
  assert.strictEqual(d._priceSelectExpensiveSlots(quarters, 1).size, 4, 'one reserve hour = four quarter hours');
  const pre = d._priceSelectCheapestSlots(quarters, 0.5, 0.5);
  assert.deepStrictEqual([...pre].sort((a, b) => a - b), [14, 15].map((i) => t0 + i * Q), 'half an hour before the deadline = the last two');

  const hours = Array.from({ length: 6 }, (_, i) => ({ start: t0 + i * H, end: t0 + (i + 1) * H, price: i }));
  assert.strictEqual(d._priceSelectCheapestSlots(hours, 2).size, 2, 'hours as before');
  assert.strictEqual(d._priceSelectCheapestSlots([{ start: 1, price: 1 }, { start: 2, price: 2 }], 1).size, 1,
    'a slot without an end still counts as an hour');
});

test('battery plan on quarter hours: two hours of charging pick eight quarter hours, all in the cheap night', async () => {
  const tz = 'UTC';
  const now = Date.UTC(2026, 11, 12, 18);
  const d = makeDevice(tz, {
    _capacityKwhFor: () => 10,
    _pvForecastStale: () => true,
  });
  // today 18:00 onwards expensive, tomorrow 02:00–04:00 cheap
  await d._ingestPriceForecast(prices(96, () => 0.4), 'this_day', now);
  await d._ingestPriceForecast(prices(96, (i) => (i >= 8 && i < 16 ? 0.05 : 0.4)), 'tomorrow', now);
  const bd = { price_charge_enabled: true, price_target_soc: 70, price_charge_power_kw: 2.5, price_discharge_reserve_hours: 0 };
  const plan = d._batteryPriceMode(bd, 20, {}, now);
  assert.strictEqual(plan.chargeSlots.length, 8);
  assert.ok(plan.chargeSlots.every((s) => s.price === 0.05));
  assert.strictEqual(plan.chargeSlots[0].start, Date.UTC(2026, 11, 13, 2));
  assert.strictEqual(plan.chargeSlots[7].end, Date.UTC(2026, 11, 13, 4));
});

test('the card offers 15-minute "next hours" and says how the length is found', () => {
  const app = require('../app.json');
  const card = app.flow.actions.find((c) => c.id === 'ems_set_price_forecast');
  const period = card.args.find((a) => a.name === 'period');
  assert.deepStrictEqual(period.values.map((v) => v.id), ['this_day', 'tomorrow', 'next_hours', 'next_quarter_hours']);
  for (const lang of ['en', 'de', 'nl']) {
    assert.match(card.hint[lang], /96/, lang);
    assert.doesNotMatch(card.hint[lang], /hourly price array|stündliches Preis-Array|uur-array/, lang);
  }
});

test('settings: back-to-back slots read as one window at their average price', () => {
  const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');
  const src = html.match(/function _emsMergeSlots\(slots\) \{[\s\S]*?\n    \}\n/)[0];
  const merge = new Function(`${src}; return _emsMergeSlots;`)();
  const t0 = Date.UTC(2026, 11, 13, 2);
  const out = merge([
    { start: t0 + Q, end: t0 + 2 * Q, price: 0.2 },
    { start: t0, end: t0 + Q, price: 0.1 },
    { start: t0 + 4 * Q, end: t0 + 5 * Q, price: 0.3 },
  ]);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual([out[0].start, out[0].end], [t0, t0 + 2 * Q]);
  assert.ok(Math.abs(out[0].price - 0.15) < 1e-9);
  assert.strictEqual(out[1].price, 0.3);
  assert.match(html, /_emsMergeSlots\(plan\.chargeSlots\)|_fmtChargerSlotList\(plan\.chargeSlots\)/);
  assert.match(html, /return _emsMergeSlots\(slots\)\.map/);
});

test('charts show 24 hours of quarter hours, not 48 bars', () => {
  const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');
  const src = html.match(/function _emsPriceChartWindow\(slots, now\) \{[\s\S]*?\n    \}\n/)[0];
  const win = new Function(`${src}; return _emsPriceChartWindow;`)();
  const now = Date.UTC(2026, 11, 12, 14, 40);
  const t0 = Date.UTC(2026, 11, 12, 0);
  const q = Array.from({ length: 192 }, (_, i) => ({ start: t0 + i * Q, end: t0 + (i + 1) * Q, price: 1 }));
  assert.strictEqual(win(q, now).length, 97, 'the running quarter hour and 24 hours after it');
  const h = Array.from({ length: 72 }, (_, i) => ({ start: t0 + i * H, end: t0 + (i + 1) * H, price: 1 }));
  assert.strictEqual(win(h, now).length, 48);
  const widget = fs.readFileSync(path.join(__dirname, '../widgets/ems-forecast/public/index.html'), 'utf8');
  assert.match(widget, /fcFuture\.filter\(function \(s\) \{ return s\.start < nowMs \+ 24 \* 3600000; \}\)/);
});

test('release: 1.3.21 with a changelog in en/de/nl, no Home Assistant', () => {
  const app = require('../app.json');
  const [a, b, c] = app.version.split('.').map(Number);
  assert.ok(a > 1 || b > 3 || (b === 3 && c >= 21), app.version);
  const log = JSON.parse(fs.readFileSync(path.join(__dirname, '../.homeychangelog.json'), 'utf8'))['1.3.21'];
  for (const lang of ['en', 'de', 'nl']) {
    assert.ok(log && log[lang], lang);
    assert.doesNotMatch(log[lang], /home assistant/i);
  }
  assert.match(log.en, /15-minute/);
});
