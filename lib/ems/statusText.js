'use strict';

/**
 * The EMS status text in Homey's language (1.3.26). What the Energy Management tile and its
 * history say the EMS is doing was German in every language until then — the last part of
 * the app that was (see README, Languages). The texts live in locales/*.json under
 * ems.status; the mode ids did not change, so flows on the mode are unaffected.
 *
 * Goes through homey.__ like every other text of the app. Without a Homey that answers —
 * a unit test with a bare stub — the German template is filled in, which is what the code
 * produced before, so tests written against it keep their meaning.
 */

const de = require('../../locales/de.json');

function fill(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
}

function statusText(homey, key, vars = {}) {
  const full = `ems.status.${key}`;
  if (homey && typeof homey.__ === 'function') {
    const s = homey.__(full, vars);
    if (typeof s === 'string' && s && s !== full) return s;
  }
  const template = (de.ems && de.ems.status && de.ems.status[key]) || full;
  return fill(template, vars);
}

module.exports = { statusText };
