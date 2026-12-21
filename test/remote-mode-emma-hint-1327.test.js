'use strict';

// 1.3.27 — a forum user with an EMMA set "Remote charge/discharge mode" (47589) to Local
// Control, as the hint advised; the change log showed the write go through and, a minute
// later, "Mode dropdown follows the device … → Remote: Max Self-Consumption". The EMMA
// manages the battery and puts its own value back. The hint and the card now say so, and
// the setting hint says how to read the log.

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const path   = require('path');

const ROOT = path.join(__dirname, '..');
const app  = require(path.join(ROOT, 'app.json'));
const LANGS = ['en', 'de', 'nl'];

let setting;
(function find(list) { for (const s of list) { if (s.children) find(s.children); else if (s.id === 'mode_remote_dispatch') setting = s; } })(
  app.drivers.find((d) => d.id === 'luna2000_modbus').settings);
const card = app.flow.actions.find((c) => c.id === 'luna2000_set_remote_mode');
const msc  = setting.values.find((v) => v.id === '1').label;

test('setting and card name the EMMA case with the dropdown\'s own label for MSC', () => {
  for (const l of LANGS) {
    for (const [what, hint] of [['setting', setting.hint[l]], ['card', card.hint[l]]]) {
      // the label must sit in the EMMA sentence itself — the setting hint names it once more
      // further down, in the list of remote modes
      const sentence = hint.slice(hint.indexOf('EMMA')).split(/\.(\s|$)/)[0];
      assert.ok(hint.includes('EMMA') && sentence.includes(msc[l]), `${what} ${l}: "${sentence}" names "${msc[l]}"`);
    }
  }
});

test('the setting hint names the two log lines that tell refused from set back', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'mode-settings.js'), 'utf8');
  assert.match(src, /Mode dropdown follows the device/);
  assert.match(src, /Write failed \[/);
  for (const l of LANGS) {
    assert.ok(setting.hint[l].includes('"Write failed"') || setting.hint[l].includes('„Write failed“') || setting.hint[l].includes('„Write failed”'), l);
    assert.match(setting.hint[l], /Mode dropdown follows the device/, l);
  }
});

test('the EMMA sentence is only on these two, not on other settings', () => {
  const text = JSON.stringify(app);
  assert.strictEqual(text.split('Mode dropdown follows the device').length - 1, 3);
  assert.strictEqual(text.split('With an EMMA, \\"Remote: Max Self-Consumption\\"').length - 1, 2);
});

test('release: 1.3.27 with a changelog in en/de/nl, no Home Assistant', () => {
  const [a, b, c] = app.version.split('.').map(Number);
  assert.ok(a > 1 || b > 3 || (b === 3 && c >= 27), app.version);
  const log = JSON.parse(fs.readFileSync(path.join(ROOT, '.homeychangelog.json'), 'utf8'))['1.3.27'];
  for (const l of LANGS) {
    assert.ok(log && log[l], l);
    assert.doesNotMatch(log[l], /home assistant/i);
    assert.ok(log[l].includes(setting.label[l]), `${l} changelog names the setting "${setting.label[l]}"`);
  }
});
