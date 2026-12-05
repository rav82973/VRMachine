'use strict';
// The state library: every state module and state function the minion offers, with
// arguments and documentation. It is collected from the minion itself (so it matches
// the installed Salt version) by scripts/state-library.py and kept in data/state-library.json.
//
// The State Builder's forms are drawn from it, and the parts that fit a request are
// handed to the local language model as reference text.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { sq, MINION_ID } = require('./salt');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'state-library.py');
const FUNCTION = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i;

// Functions that most state files are made of. They are always part of what the model is shown.
const CORE = ['pkg.installed', 'file.managed', 'file.directory', 'service.running', 'cmd.run'];

// Everyday words -> the state modules they usually mean.
const WORDS = {
  install: ['pkg'], package: ['pkg'], packages: ['pkg'], software: ['pkg'], apt: ['pkg', 'pkgrepo'], repository: ['pkgrepo'], repo: ['pkgrepo'],
  file: ['file'], files: ['file'], copy: ['file'], template: ['file'], html: ['file'], config: ['file'], configuration: ['file'],
  folder: ['file'], directory: ['file'], symlink: ['file'], link: ['file'], line: ['file'], script: ['cmd', 'file'],
  service: ['service'], start: ['service'], restart: ['service'], enable: ['service'], running: ['service'], daemon: ['service'],
  command: ['cmd'], run: ['cmd'], shell: ['cmd'], user: ['user'], users: ['user'], account: ['user'], group: ['group'],
  cron: ['cron'], schedule: ['cron', 'schedule'], mount: ['mount'], disk: ['mount'], sysctl: ['sysctl'], kernel: ['sysctl', 'kmod'],
  host: ['host'], hosts: ['host'], hostname: ['host'], timezone: ['timezone'], git: ['git'], clone: ['git'], archive: ['archive'],
  unzip: ['archive'], tar: ['archive'], ssh: ['ssh_auth', 'ssh_known_hosts'], key: ['ssh_auth'], firewall: ['iptables', 'firewalld'],
  beacon: ['beacon'], pip: ['pip'], python: ['pip'], alternatives: ['alternatives'], locale: ['locale'], swap: ['mount'],
  environment: ['environ'], variable: ['environ'], grain: ['grains'], grains: ['grains'], event: ['event'], module: ['module'],
  nginx: ['pkg', 'service', 'file'], apache: ['pkg', 'service', 'file'], webserver: ['pkg', 'service', 'file'], website: ['pkg', 'service', 'file'],
};
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'then', 'when', 'make', 'sure', 'state', 'states', 'salt', 'minion', 'want', 'need', 'should', 'have', 'will']);

function fail(status, message) {
  const failure = new Error(message);
  failure.status = status;
  return failure;
}

function libraryFile(config) {
  return path.join(config.dataDir || path.join(__dirname, '..', 'data'), 'state-library.json');
}

let cache = { file: '', mtime: 0, library: null };

function load(config) {
  const file = libraryFile(config);
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (cache.file !== file || cache.mtime !== mtime) {
      cache = { file, mtime, library: JSON.parse(fs.readFileSync(file, 'utf8')) };
    }
    return cache.library;
  } catch (err) {
    return null;
  }
}

// Ask the minion (through the master) for its state functions and store the answer.
async function build(ssh, masterTarget, config) {
  const minion = config.minionVm;
  if (!MINION_ID.test(minion)) throw fail(400, 'The minion name in vrmachine.config.json cannot be used.');
  const exec = await ssh.run(masterTarget, 'python3 - ' + sq(minion), { input: fs.readFileSync(SCRIPT), timeoutMs: 420000 });
  let reply;
  try {
    reply = JSON.parse(exec.stdout.trim());
  } catch (err) {
    throw fail(502, 'The master did not return the list of state functions: ' + (exec.stderr.trim() || exec.stdout.trim() || 'no output').slice(0, 300));
  }
  if (!reply.ok) throw fail(502, `Could not read the state functions from ${minion}: ${reply.error || 'unknown error'}`);
  let packed;
  try {
    packed = JSON.parse(zlib.inflateSync(Buffer.from(String(reply.z), 'base64')).toString('utf8'));
  } catch (err) {
    throw fail(502, 'The list of state functions arrived damaged. Try again.');
  }
  const library = {
    builtAt: new Date().toISOString(),
    minion: reply.minion,
    saltVersion: reply.saltVersion || '',
    functions: packed.functions || {},
    modules: packed.modules || {},
  };
  fs.mkdirSync(path.dirname(libraryFile(config)), { recursive: true });
  fs.writeFileSync(libraryFile(config), JSON.stringify(library));
  cache = { file: '', mtime: 0, library: null };
  return library;
}

function summary(library) {
  if (!library) return null;
  return {
    builtAt: library.builtAt,
    minion: library.minion,
    saltVersion: library.saltVersion,
    modules: Object.keys(library.modules).length,
    functions: Object.keys(library.functions).length,
  };
}

function firstLine(text) {
  const line = String(text || '').split('\n').map((part) => part.trim()).find((part) => part && !/^[=~-]+$/.test(part));
  return (line || '').slice(0, 160);
}

// Module names with their function names, for the pick lists.
function catalog(library) {
  if (!library) return [];
  const byModule = {};
  for (const name of Object.keys(library.functions)) {
    const [module, fun] = name.split('.');
    (byModule[module] = byModule[module] || []).push(fun);
  }
  return Object.keys(byModule).sort().map((module) => ({
    module, doc: firstLine(library.modules[module]), functions: byModule[module].sort(),
  }));
}

function typeOf(value) {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return 'number';
  if (Array.isArray(value)) return 'list';
  if (value && typeof value === 'object') return 'yaml';
  return 'text';
}

// One function, ready for the form: arguments in order, with defaults and a guessed type.
function describe(library, name) {
  if (!library || !FUNCTION.test(String(name)) || !library.functions[name]) return null;
  const entry = library.functions[name];
  const args = entry.args || [];
  const defaults = entry.defaults || [];
  const offset = args.length - defaults.length;    // defaults line up with the END of the argument list
  return {
    name,
    module: name.split('.')[0],
    fun: name.split('.')[1],
    doc: entry.doc || '',
    moduleDoc: library.modules[name.split('.')[0]] || '',
    kwargs: !!entry.kwargs,
    args: args.map((arg, index) => {
      const hasDefault = index >= offset;
      const value = hasDefault ? defaults[index - offset] : undefined;
      return { name: arg, required: !hasDefault, default: hasDefault ? value : null, type: hasDefault ? typeOf(value) : 'text' };
    }),
  };
}

function signature(info, limit) {
  const shown = info.args.slice(0, limit).map((arg) => (arg.required ? arg.name : `${arg.name}=${JSON.stringify(arg.default)}`));
  if (info.args.length > limit) shown.push('...');
  if (info.kwargs) shown.push('**kwargs');
  return `${info.name}(${shown.join(', ')})`;
}

// A compact reference card for the language model.
function card(library, name, docLimit) {
  const info = describe(library, name);
  if (!info) return '';
  const limit = docLimit || 500;
  let doc = info.doc.length > limit ? info.doc.slice(0, info.doc.lastIndexOf('\n', limit) > limit / 2 ? info.doc.lastIndexOf('\n', limit) : limit) + '\n...' : info.doc;
  doc = doc.split('\n').map((line) => '    ' + line).join('\n');
  return `${signature(info, 14)}\n${doc}`;
}

// The functions that best fit a plain-language request. Simple word matching: fast, and
// it needs nothing but the library itself.
function search(library, text, limit) {
  if (!library) return [];
  const wanted = limit || 10;
  const lower = String(text || '').toLowerCase();
  const names = Object.keys(library.functions);
  const scores = new Map();
  const add = (name, points) => scores.set(name, (scores.get(name) || 0) + points);

  for (const match of lower.match(/[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*/g) || []) {
    if (library.functions[match]) add(match, 50);    // named outright, for example "file.managed"
  }
  const words = (lower.match(/[a-z][a-z0-9_]{2,}/g) || []).filter((word) => !STOP.has(word));
  const modules = new Set();
  for (const word of words) {
    for (const module of WORDS[word] || []) modules.add(module);
    if (library.modules[word] !== undefined) modules.add(word);
  }
  for (const name of names) {
    const [module, fun] = name.split('.');
    if (modules.has(module)) add(name, 4);
    for (const word of words) {
      if (fun === word) add(name, 6);
      else if (fun.includes(word) || word.includes(fun)) add(name, 2);
    }
    if (scores.has(name)) {
      const start = (library.functions[name].doc || '').slice(0, 300).toLowerCase();
      for (const word of words) if (start.includes(word)) add(name, 1);
      if (CORE.includes(name)) add(name, 3);
    }
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
  for (const name of CORE) if (library.functions[name] && !ranked.includes(name)) ranked.push(name);
  return ranked.slice(0, wanted);
}

// Which "module.function" names in a file are not known to the minion.
function unknownFunctions(library, content) {
  if (!library) return [];
  const unknown = new Set();
  for (const match of String(content).matchAll(/^\s{2,}([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s*:/gim)) {
    const name = match[1];
    if (/^(local|runner|wheel|caller)\./.test(name)) continue;    // reactor files call other kinds of functions
    if (!library.functions[name]) unknown.add(name);
  }
  return [...unknown].sort();
}

module.exports = { load, build, summary, catalog, describe, card, search, unknownFunctions, signature, CORE, FUNCTION };
