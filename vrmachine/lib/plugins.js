'use strict';
// Plugins: optional add-ons that are told about every record that goes into the lab's history
// (lib/history.js) and may act on it, for example by sending a mail.
//
// A plugin is a folder under vrmachine/plugins/ with a plugin.js that exports
//   id, label, about, fields, defaults,
//   check(settings, complete)          -> the cleaned settings, or it throws with the reason
//   handle(record, settings, context)  -> a promise of one line saying what was done ('' = nothing)
//   test(settings, context)            -> a promise of one line (optional)
// Every plugin is off until it is switched on in the Plugins tab. Removing its folder removes it.
//
// Settings live in <data folder>/plugins.json. Fields of type "secret" are stored there as they are and
// are never sent back to the page.

const fs = require('fs');
const path = require('path');

const ID = /^[a-z][a-z0-9-]{1,30}$/;

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function create(options) {
  const folder = options.pluginDir || path.join(__dirname, '..', 'plugins');
  const file = path.join(options.dataDir, 'plugins.json');
  const now = options.now || (() => Date.now());
  const extra = options.context || {};
  const plugins = new Map();
  const problems = [];
  const state = new Map();      // id -> { memory, last, handled, failed }

  let names = [];
  try {
    names = fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (err) {
    names = [];
  }
  for (const name of names) {
    const entry = path.join(folder, name, 'plugin.js');
    if (!fs.existsSync(entry)) continue;
    try {
      const plugin = require(entry);
      if (!plugin || !ID.test(String(plugin.id)) || typeof plugin.handle !== 'function' || typeof plugin.check !== 'function' || !Array.isArray(plugin.fields)) {
        throw new Error('it does not export id, fields, check and handle');
      }
      if (plugins.has(plugin.id)) throw new Error(`another plugin already uses the id "${plugin.id}"`);
      plugins.set(plugin.id, plugin);
      state.set(plugin.id, { memory: {}, last: null, handled: 0, failed: 0 });
    } catch (err) {
      problems.push(`The plugin in "${name}" was not loaded: ${err.message}`);
    }
  }

  function readStore() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      return {};
    }
  }

  function writeStore(store) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  function get(id) {
    const plugin = plugins.get(String(id));
    if (!plugin) throw fail(404, 'There is no plugin with that name.');
    return plugin;
  }

  function stored(plugin) {
    const saved = readStore()[plugin.id];
    const entry = saved && typeof saved === 'object' ? saved : {};
    return { enabled: entry.enabled === true, settings: Object.assign({}, plugin.defaults || {}, entry.settings && typeof entry.settings === 'object' ? entry.settings : {}) };
  }

  const secrets = (plugin) => plugin.fields.filter((field) => field.type === 'secret').map((field) => field.key);

  function describe(plugin) {
    const saved = stored(plugin);
    const shown = Object.assign({}, saved.settings);
    const secretSet = {};
    for (const key of secrets(plugin)) {
      secretSet[key] = Boolean(saved.settings[key]);
      shown[key] = '';
    }
    const run = state.get(plugin.id);
    return {
      id: plugin.id, label: plugin.label || plugin.id, about: plugin.about || '', leaves: plugin.leaves || '',
      fields: plugin.fields, enabled: saved.enabled, settings: shown, secretSet,
      canTest: typeof plugin.test === 'function',
      last: run.last, handled: run.handled, failed: run.failed,
    };
  }

  function list() {
    return { plugins: [...plugins.values()].map(describe), problems, folder: 'vrmachine/plugins' };
  }

  // save(id, { enabled, settings, clear: [secret keys to forget] })
  function save(id, body) {
    const plugin = get(id);
    const before = stored(plugin);
    const given = body && body.settings && typeof body.settings === 'object' ? body.settings : {};
    const merged = Object.assign({}, before.settings);
    const known = new Set(plugin.fields.map((field) => field.key));
    for (const [key, value] of Object.entries(given)) {
      if (!known.has(key)) continue;
      if (secrets(plugin).includes(key) && (value === '' || value === undefined || value === null)) continue;    // an empty secret field means "keep what is stored"
      merged[key] = value;
    }
    for (const key of Array.isArray(body && body.clear) ? body.clear : []) {
      if (secrets(plugin).includes(key)) merged[key] = '';
    }
    const enabled = body && typeof body.enabled === 'boolean' ? body.enabled : before.enabled;
    const clean = plugin.check(merged, enabled);
    const store = readStore();
    store[plugin.id] = { enabled, settings: clean };
    writeStore(store);
    return describe(plugin);
  }

  function context(plugin) {
    return Object.assign({ memory: state.get(plugin.id).memory, now }, extra);
  }

  function note(plugin, ok, text) {
    const run = state.get(plugin.id);
    run.last = { at: new Date(now()).toISOString(), ok, text: String(text).slice(0, 500) };
    if (ok) run.handled += 1;
    else run.failed += 1;
  }

  async function test(id) {
    const plugin = get(id);
    if (typeof plugin.test !== 'function') throw fail(400, 'This plugin has no test.');
    const saved = stored(plugin);
    try {
      const text = await plugin.test(saved.settings, context(plugin));
      note(plugin, true, text);
      return { ok: true, text, plugin: describe(plugin) };
    } catch (err) {
      note(plugin, false, err.message);
      throw fail(err.status === 400 ? 400 : 502, err.message);
    }
  }

  // Tell every plugin that is switched on about a record. Never throws: a plugin that fails must not
  // stop the history or the other plugins. Resolves to what each plugin said.
  async function dispatch(record) {
    const said = [];
    for (const plugin of plugins.values()) {
      const saved = stored(plugin);
      if (!saved.enabled) continue;
      try {
        const text = await plugin.handle(record, saved.settings, context(plugin));
        if (text) {
          note(plugin, true, text);
          said.push({ id: plugin.id, ok: true, text });
        }
      } catch (err) {
        note(plugin, false, err.message);
        said.push({ id: plugin.id, ok: false, text: err.message });
      }
    }
    return said;
  }

  return { list, save, test, dispatch, file, anyEnabled: () => [...plugins.values()].some((plugin) => stored(plugin).enabled) };
}

module.exports = { create };
