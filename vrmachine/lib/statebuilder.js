'use strict';
// State Builder: turns what is typed into the forms into Salt files (state files,
// map.jinja, reactor files, beacon states) and keeps them in the right folders on
// the master.
//
//   /srv/salt/<formula>/init.sls        the states             -> state name "<formula>"
//   /srv/salt/<formula>/map.jinja       values that differ per operating system
//   /srv/salt/<formula>/files/          source files as they are (HTML, scripts)   -> salt://<formula>/files/...
//   /srv/salt/<formula>/templates/      source files with Jinja in them            -> salt://<formula>/templates/...
//   /srv/salt/beacons/<name>.sls        states that switch beacons on              -> state name "beacons.<name>"
//   /srv/salt/orch/<name>.sls           orchestration files, run on the master     -> salt-run state.orchestrate orch.<name>
//   /srv/pillar/                        pillar data
//   /srv/reactor/<name>.sls             reactor files
//   /etc/salt/master.d/reactor.conf     which event starts which reactor file

const { sq } = require('./salt');
const beaconModule = require('./beaconmodule');

const ROOTS = [
  { id: 'states', path: '/srv/salt', label: 'States and source files. Everything here is reachable as salt://...' },
  { id: 'pillar', path: '/srv/pillar', label: 'Pillar: private data handed to minions' },
  { id: 'reactor', path: '/srv/reactor', label: 'Reactor files: what the master does when an event arrives' },
];
const REACTOR_CONF = '/etc/salt/master.d/reactor.conf';
const REACTOR_HEADER = '# Managed by the State Builder in VRMachine. It maps event tags to reactor files.';
const MAX_FILE = 200 * 1024;

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,79}$/;
const FORMULA = /^[a-z][a-z0-9_]{0,39}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,59}$/;
// Where a map.jinja sits under /srv/salt, written the way a state imports it: "web/map.jinja".
const MAP_FROM = /^(?:[a-z0-9_][a-z0-9_-]{0,59}\/){0,8}map\.jinja$/i;
const FUNCTION = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i;
const STATE_ID = /^[A-Za-z0-9_\/.][A-Za-z0-9_\/.@ -]{0,119}$/;
const EVENT_TAG = /^[A-Za-z0-9_.*?\/\[\]-]{1,200}$/;
const REQUISITES = ['require', 'watch', 'onchanges', 'onfail', 'prereq', 'listen', 'require_in', 'watch_in', 'onchanges_in', 'listen_in'];
const TYPES = ['auto', 'text', 'number', 'bool', 'list', 'yaml'];

function bad(message, status) {
  const failure = new Error(message);
  failure.status = status || 400;
  return failure;
}

// ---- paths ------------------------------------------------------------------------------
function checkPath(value, wantFile) {
  const full = String(value || '');
  if (full.length > 240) throw bad('That path is too long.');
  const root = ROOTS.find((item) => full === item.path || full.startsWith(item.path + '/'));
  if (!root) throw bad('Files can only be kept under /srv/salt, /srv/pillar or /srv/reactor.');
  const rest = full.slice(root.path.length + 1);
  const parts = rest ? rest.split('/') : [];
  if (parts.length > 8) throw bad('That folder is too deep.');
  for (const part of parts) {
    if (!SEGMENT.test(part)) throw bad(`"${part}" cannot be used as a file or folder name. Use letters, digits, dots, dashes and underscores, and do not start with a dot.`);
  }
  if (wantFile && !parts.length) throw bad('Give the file a name.');
  return { path: full, root, parts };
}

function checkFormula(value) {
  const name = String(value || '');
  if (!FORMULA.test(name)) throw bad('A formula name starts with a lowercase letter and uses only lowercase letters, digits and underscores, for example "web" or "app_server".');
  if (name === 'beacons' || name === 'top' || name === 'orch') throw bad(`"${name}" is used by the State Builder itself. Pick another name.`);
  return name;
}

// "/srv/salt/web/files/index.html" -> "salt://web/files/index.html" (empty for files outside /srv/salt)
function saltUrl(filePath) {
  return filePath.startsWith('/srv/salt/') ? 'salt://' + filePath.slice('/srv/salt/'.length) : '';
}

// "/srv/salt/web/init.sls" -> "web", "/srv/salt/beacons/disk.sls" -> "beacons.disk" (empty when it is not a state)
function stateName(filePath) {
  if (!filePath.startsWith('/srv/salt/') || !filePath.endsWith('.sls')) return '';
  let name = filePath.slice('/srv/salt/'.length, -4);
  if (name === 'top') return '';
  if (name.endsWith('/init')) name = name.slice(0, -5);
  const parts = name.split('/');
  return parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)) ? parts.join('.') : '';
}

// ---- YAML ---------------------------------------------------------------------------------
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const RESERVED = /^(true|false|yes|no|on|off|null|none|~)$/i;
// Text that YAML would read as a number, a date or a time when it is left unquoted.
const LOOKS_TYPED = /^([-+]?(\d[\d_]*\.?[\d_]*|\.\d+)([eE][-+]?\d+)?|0x[0-9a-f]+|0o?[0-7]+|\d+(:\d+)+(\.\d+)?|\d{4}-\d{1,2}-\d{1,2}.*|[-+]?\.(inf|nan))$/i;
const PLAIN = /^[A-Za-z0-9_\/.][A-Za-z0-9_\/.@+=~:%-]*( [A-Za-z0-9_\/.@+=~:%-]+)*$/;
const JINJA_ONLY = /^\{\{[^{}]*\}\}$/;

function quote(text) {
  return "'" + text.replace(/'/g, "''") + "'";
}

// One value on one line. type: auto, text, number or bool.
function scalar(value, type) {
  const text = String(value === undefined || value === null ? '' : value);
  const trimmed = text.trim();
  if (/[\r\n]/.test(text)) throw bad('A value on one line cannot contain a line break.');
  if (type === 'bool') {
    if (!/^(true|false|yes|no|on|off)$/i.test(trimmed)) throw bad(`"${text}" is not True or False.`);
    return /^(true|yes|on)$/i.test(trimmed) ? 'True' : 'False';
  }
  if (type === 'number') {
    if (!NUMBER.test(trimmed)) throw bad(`"${text}" is not a number.`);
    return trimmed;
  }
  if (JINJA_ONLY.test(trimmed)) return trimmed;    // {{ web.package }} stays as it is; Jinja fills it in before YAML is read
  if (type === 'auto') {
    if (/^(true|false)$/i.test(trimmed)) return /^true$/i.test(trimmed) ? 'True' : 'False';
    if (NUMBER.test(trimmed) && !/^[-+]?0\d/.test(trimmed)) return trimmed;    // 0644 is a file mode, not a number
  }
  if (PLAIN.test(text) && !RESERVED.test(text) && !LOOKS_TYPED.test(text) && !/:( |$)/.test(text)) return text;
  return quote(text);
}

function indent(text, spaces) {
  const pad = ' '.repeat(spaces);
  return String(text).split('\n').map((line) => (line.trim() ? pad + line : '')).join('\n');
}

function lines(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\r\n?/g, '\n').split('\n');
}

// One argument of a state: "    - name: value" in the shape its type calls for.
function renderArg(arg, pad) {
  const spaces = pad === undefined ? 4 : pad;
  const lead = ' '.repeat(spaces);
  const name = String(arg.name || '');
  if (!NAME.test(name) && !(arg.anyKey && /^[A-Za-z0-9_\/.:-]{1,120}$/.test(name))) throw bad(`"${name}" is not a valid argument name.`);
  const key = NAME.test(name) ? name : scalar(name, 'text');
  const type = TYPES.includes(arg.type) ? arg.type : 'auto';
  const raw = arg.value === undefined || arg.value === null ? '' : arg.value;
  if (type === 'list') {
    const items = (Array.isArray(raw) ? raw.map(String) : lines(raw)).map((item) => item.trim()).filter(Boolean);
    if (!items.length) return `${lead}- ${key}: []`;
    return [`${lead}- ${key}:`].concat(items.map((item) => `${lead}  - ${scalar(item, 'auto')}`)).join('\n');
  }
  if (type === 'yaml') {
    const body = lines(raw).map((line) => line.replace(/\s+$/, '')).filter((line, index, all) => line.trim() || (index > 0 && index < all.length - 1));
    if (!body.length) return `${lead}- ${key}: {}`;
    if (body.some((line) => /\t/.test(line))) throw bad(`The YAML for "${name}" contains a tab. Use spaces.`);
    const margin = Math.min(...body.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length));
    return [`${lead}- ${key}:`].concat(body.map((line) => (line.trim() ? `${lead}    ${line.slice(margin)}` : ''))).join('\n');
  }
  const text = lines(raw).join('\n').replace(/\n+$/, '');
  if (text.includes('\n')) {    // several lines of text: a block, kept exactly as typed
    if (type !== 'auto' && type !== 'text') throw bad(`"${name}" has several lines, so it must be text.`);
    return `${lead}- ${key}: |\n${indent(text, spaces + 4)}`;
  }
  return `${lead}- ${key}: ${scalar(text, type)}`;
}

// ---- state files ----------------------------------------------------------------------------
function renderState(spec) {
  const id = String((spec && spec.id) || '').trim();
  const fun = String((spec && spec.fun) || '').trim();
  if (!STATE_ID.test(id) || /[ .]$/.test(id)) throw bad('Give the state an ID: a short name such as web_package. Letters, digits, underscores, dashes, dots and slashes are allowed.');
  if (!FUNCTION.test(fun)) throw bad('Pick a state function such as pkg.installed.');
  const out = [];
  const seen = new Set();
  for (const arg of Array.isArray(spec.args) ? spec.args : []) {
    if (!arg || !String(arg.name || '').trim()) continue;
    const name = String(arg.name).trim();
    if (seen.has(name)) throw bad(`The argument "${name}" is filled in twice.`);
    if (REQUISITES.includes(name)) throw bad(`Add "${name}" under "Runs after / reacts to", not as an argument.`);
    seen.add(name);
    out.push(renderArg({ name, value: arg.value, type: arg.type }));
  }
  const groups = {};
  for (const item of Array.isArray(spec.requisites) ? spec.requisites : []) {
    if (!item || !item.type) continue;
    if (!REQUISITES.includes(item.type)) throw bad(`"${item.type}" is not a requisite VRMachine knows.`);
    const module = String(item.module || '').trim();
    const target = String(item.id || '').trim();
    if (!/^[a-z_][a-z0-9_]*$/i.test(module)) throw bad('A requisite needs the module of the other state, for example pkg, file or service (or sls for a whole state file).');
    if (!target || /[\r\n]/.test(target)) throw bad('A requisite needs the ID of the other state.');
    (groups[item.type] = groups[item.type] || []).push(`      - ${module}: ${scalar(target, 'text')}`);
  }
  for (const type of REQUISITES) {
    if (groups[type]) out.push([`    - ${type}:`].concat(groups[type]).join('\n'));
  }
  for (const key of ['onlyif', 'unless']) {
    const command = String((spec[key] === undefined || spec[key] === null) ? '' : spec[key]).trim();
    if (command) out.push(renderArg({ name: key, value: command, type: 'text' }));
  }
  const head = `${NAME.test(id) ? id : scalar(id, 'text')}:\n  ${fun}:`;
  return out.length ? `${head}\n${out.join('\n')}\n` : `${head} []\n`;
}

// The path a state imports a map.jinja by. A map is given as { from: "web/map.jinja" } or, as before, { formula: "web" }.
function mapFrom(map) {
  const from = map && map.from !== undefined && map.from !== null ? String(map.from) : `${String((map && map.formula) || '')}/map.jinja`;
  const formulaOk = (map && map.from !== undefined && map.from !== null) || FORMULA.test(String((map && map.formula) || ''));
  if (!MAP_FROM.test(from) || !formulaOk) throw bad('That map.jinja cannot be imported. Pick one under /srv/salt.');
  return from;
}

function mapVariable(map) {
  const variable = String((map && map.variable) || '');
  if (!NAME.test(variable)) throw bad('The map.jinja variable or formula name is not usable.');
  return variable;
}

function importLine(from, variable) {
  return `{% from "${from}" import ${variable} with context %}`;
}

// Lines that import something from a Jinja file: they are not a use of the variable they import.
const IMPORT_LINE = /^\s*\{%-?\s*(?:from\s+["'][^"']+["']\s+)?import\b.*$/;

// Does the text use a Jinja variable anywhere, other than in an import line?
function usesVariable(text, variable) {
  const rest = String(text || '').split('\n').filter((line) => !IMPORT_LINE.test(line)).join('\n');
  return new RegExp('\\{[{%][^}]*?\\b' + variable + '\\b').test(rest);
}

// Add one state to the text of a state file. Returns the new text and the block that was added.
function addState(current, spec) {
  const block = renderState(spec);
  let content = String(current || '').replace(/\r\n?/g, '\n');
  const id = String(spec.id).trim();
  const idLine = new RegExp('^(?:' + [id, quote(id), `"${id}"`].map((text) => text.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')).join('|') + ')\\s*:\\s*$', 'm');
  if (idLine.test(content)) throw bad(`This file already has a state with the ID "${id}". IDs must be unique, so pick another one.`, 409);
  const map = spec.map || null;
  if (map && map.variable && (map.formula || map.from)) {
    const variable = mapVariable(map);
    const line = importLine(mapFrom(map), variable);
    if (new RegExp('\\{\\{\\s*' + variable + '[.\\[]').test(block) && !content.split('\n').some((text) => text.trim() === line)) {
      content = line + '\n\n' + content.replace(/^\n+/, '');
    }
  }
  content = content.replace(/\n*$/, '');
  content = (content ? content + '\n\n' : '') + block;
  return { block, content };
}

function formulaStub(formula) {
  return [
    `# States for "${formula}". Made with the State Builder in VRMachine.`,
    '#',
    '# Source files for these states belong next to this file:',
    `#   /srv/salt/${formula}/files/       files copied as they are    ->  salt://${formula}/files/<name>`,
    `#   /srv/salt/${formula}/templates/   files with Jinja in them    ->  salt://${formula}/templates/<name>`,
    `#   /srv/salt/${formula}/map.jinja    values that differ per operating system`,
    '',
  ].join('\n');
}

// ---- map.jinja --------------------------------------------------------------------------------
function renderMap(spec) {
  const formula = checkFormula(spec.formula);
  const variable = String(spec.variable || formula);
  if (!NAME.test(variable)) throw bad('The variable name must start with a letter and use only letters, digits and underscores.');
  const grain = String(spec.grain || 'os_family');
  if (!/^[A-Za-z_][A-Za-z0-9_:]{0,59}$/.test(grain)) throw bad('That grain name cannot be used.');
  const families = (Array.isArray(spec.families) ? spec.families : []).map((item) => String(item).trim()).filter(Boolean);
  if (!families.length) throw bad('Name at least one operating system family, for example Debian.');
  if (families.some((family) => !/^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,39}$/.test(family)) || new Set(families).size !== families.length) {
    throw bad('Operating system families must be different, simple names such as Debian, RedHat or Suse.');
  }
  const fallback = String(spec.default || families[0]);
  if (!families.includes(fallback)) throw bad('The fallback must be one of the operating system families.');
  const lookup = {};
  for (const family of families) lookup[family] = {};
  let count = 0;
  for (const row of Array.isArray(spec.rows) ? spec.rows : []) {
    const key = String((row && row.key) || '').trim();
    if (!key) continue;
    if (!NAME.test(key)) throw bad(`"${key}" cannot be used as a name. Use letters, digits and underscores.`);
    if (lookup[families[0]][key] !== undefined) throw bad(`"${key}" is listed twice.`);
    count += 1;
    for (const family of families) {
      const value = String((row.values && row.values[family] !== undefined && row.values[family] !== null) ? row.values[family] : '');
      if (/[\r\n\\]/.test(value) || value.length > 500) throw bad(`The value of "${key}" for ${family} cannot contain line breaks or backslashes.`);
      lookup[family][key] = value;
    }
  }
  if (!count) throw bad('Add at least one value, for example "package".');
  const usePillar = spec.pillar !== false;
  const first = Object.keys(lookup[families[0]])[0];
  return [
    `{#- Values for the "${formula}" states that differ per operating system.`,
    '    Made with the State Builder in VRMachine.',
    '',
    `    At the top of a state file:   {% from "${formula}/map.jinja" import ${variable} with context %}`,
    `    Then use a value like this:   {{ ${variable}.${first} }}`,
    usePillar ? `    Any value can be overridden from pillar, under  ${variable}:lookup` : null,
    '-#}',
    `{% set ${variable} = salt['grains.filter_by'](${JSON.stringify(lookup, null, 4)}, grain='${grain}'${usePillar ? `, merge=salt['pillar.get']('${variable}:lookup')` : ''}, default='${fallback}') %}`,
    '',
  ].filter((line) => line !== null).join('\n');
}

// Read a map.jinja that renderMap wrote. Returns null for anything else.
function parseMap(text) {
  const match = /\{%-?\s*set\s+(\w+)\s*=\s*salt\['grains\.filter_by'\]\((\{[\s\S]*\})\s*,\s*grain='([\w:]+)'(?:\s*,\s*merge=salt\['pillar\.get'\]\('[\w:]+'\))?\s*,\s*default='([^']+)'\)\s*-?%\}/.exec(String(text || ''));
  if (!match) return null;
  let lookup;
  try {
    lookup = JSON.parse(match[2]);
  } catch (err) {
    return null;
  }
  const families = Object.keys(lookup);
  if (!families.length || families.some((family) => !lookup[family] || typeof lookup[family] !== 'object')) return null;
  const keys = [];
  for (const family of families) for (const key of Object.keys(lookup[family])) if (!keys.includes(key)) keys.push(key);
  return {
    variable: match[1],
    grain: match[3],
    default: match[4],
    pillar: /merge=salt\['pillar\.get'\]/.test(match[0]),
    families,
    rows: keys.map((key) => ({ key, values: Object.fromEntries(families.map((family) => [family, String(lookup[family][key] === undefined ? '' : lookup[family][key])])) })),
  };
}

// "Use map.jinja" in the States step: put the import line at the top of the state file.
function useMap(current, map) {
  const variable = mapVariable(map);
  const line = importLine(mapFrom(map), variable);
  const content = String(current || '').replace(/\r\n?/g, '\n');
  if (content.split('\n').some((text) => text.trim() === line)) return { content, added: false, line };
  const rest = content.replace(/^\n+/, '');
  return { content: rest ? `${line}\n\n${rest}` : `${line}\n`, added: true, line };
}

// Untick "Use map.jinja": take the import line out again, unless the file still uses the variable.
function dropMap(current, map) {
  const variable = mapVariable(map);
  const line = importLine(mapFrom(map), variable);
  const lines = String(current || '').replace(/\r\n?/g, '\n').split('\n');
  const at = lines.findIndex((text) => text.trim() === line);
  if (at < 0) return { content: lines.join('\n'), removed: false, inUse: false };
  if (usesVariable(lines.filter((text, index) => index !== at).join('\n'), variable)) return { content: lines.join('\n'), removed: false, inUse: true };
  lines.splice(at, 1);
  if (lines[at] === '') lines.splice(at, 1);    // and the blank line that followed it
  return { content: lines.join('\n'), removed: true, inUse: false };
}

// What the States step needs to know about a map.jinja on the master: how to import it, its
// variable and the names of its values. A map the State Builder wrote is read exactly; for any
// other, the variable is the "set" that is named after its folder (or the last one), and the
// names are the quoted keys that hold a plain value.
function mapInfo(filePath, text) {
  const full = checkPath(filePath, true).path;
  const found = /^\/srv\/salt\/(.+)$/.exec(full);
  if (!found || !MAP_FROM.test(found[1])) throw bad('Pick a map.jinja under /srv/salt.');
  const from = found[1];
  const spec = parseMap(text);
  if (spec) return { path: full, from, variable: spec.variable, keys: spec.rows.map((row) => row.key), madeHere: true, spec };
  const source = String(text || '');
  const folder = from.split('/').slice(-2, -1)[0] || '';
  const sets = [...source.matchAll(/\{%-?\s*set\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/g)].map((match) => match[1]);
  const variable = sets.includes(folder) ? folder : (sets[sets.length - 1] || '');
  const keys = [];
  for (const match of source.matchAll(/['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*:\s*(?=['"\d[-]|True\b|False\b|true\b|false\b|None\b|null\b)/g)) {
    if (!keys.includes(match[1]) && keys.length < 40) keys.push(match[1]);
  }
  return { path: full, from, variable: NAME.test(variable) ? variable : '', keys, madeHere: false, spec: null };
}

// ---- reactor ------------------------------------------------------------------------------------
// One reaction: what the master does when the event arrives.
function renderReactor(spec) {
  const id = String(spec.id || '').trim();
  const kind = String(spec.kind || 'local');
  const fun = String(spec.fun || '').trim();
  if (!NAME.test(id)) throw bad('Give the reaction a short name, for example apply_web_state.');
  if (!['local', 'runner', 'wheel'].includes(kind)) throw bad('A reaction is one of: local (on minions), runner (on the master) or wheel (key management).');
  if (!FUNCTION.test(fun)) throw bad('Enter the function to call, for example state.apply.');
  const out = [];
  if (kind === 'local') {
    const target = String(spec.target || '').trim();
    if (!target || /[\r\n]/.test(target)) throw bad('Say which minions should act. {{ data[\'id\'] }} means the minion that sent the event.');
    out.push(`    - tgt: ${scalar(target, 'text')}`);
    const targetType = String(spec.targetType || 'glob');
    if (!['glob', 'list', 'grain', 'pillar', 'pcre', 'compound', 'nodegroup'].includes(targetType)) throw bad('Unknown kind of target.');
    if (targetType !== 'glob') out.push(`    - tgt_type: ${targetType}`);
  }
  const args = (Array.isArray(spec.args) ? spec.args : []).filter((arg) => arg && (String(arg.name || '').trim() || String(arg.value || '').trim()));
  const named = args.filter((arg) => String(arg.name || '').trim());
  if (named.length && named.length !== args.length) throw bad('Give every argument a name (name=value), or none of them. Salt does not accept a mix in a reactor file.');
  if (args.length) {
    out.push('    - args:');
    for (const arg of args) {
      if (named.length) out.push(renderArg({ name: String(arg.name).trim(), value: arg.value, type: arg.type || 'auto' }, 6));
      else out.push(`      - ${scalar(String(arg.value).trim(), 'auto')}`);
    }
  }
  return [
    '{#- Reactor file, made with the State Builder in VRMachine.',
    '    The master runs it when an event arrives whose tag is mapped to this file in',
    `    ${REACTOR_CONF}. "data" is the event; data['id'] is the minion that sent it. -#}`,
    `${id}:`,
    `  ${kind}.${fun}:${out.length ? '' : ' []'}`,
  ].concat(out).join('\n') + '\n';
}

function checkMappings(mappings) {
  const clean = [];
  for (const item of Array.isArray(mappings) ? mappings : []) {
    const tag = String((item && item.tag) || '').trim();
    if (!EVENT_TAG.test(tag)) throw bad(`"${tag}" cannot be used as an event tag. Use letters, digits, slashes, dots, dashes, underscores and * as a wildcard.`);
    if (clean.some((entry) => entry.tag === tag)) throw bad(`The event "${tag}" is listed twice. Put all its reactor files in one entry.`);
    const files = (Array.isArray(item.files) ? item.files : []).map((file) => checkPath(file, true).path);
    if (!files.length) throw bad(`The event "${tag}" has no reactor file.`);
    if (files.some((file) => !file.startsWith('/srv/reactor/') || !file.endsWith('.sls'))) throw bad('Reactor files must be .sls files under /srv/reactor.');
    clean.push({ tag, files: [...new Set(files)] });
  }
  if (clean.length > 50) throw bad('That is more than 50 events.');
  return clean;
}

function renderReactorConf(mappings) {
  const clean = checkMappings(mappings);
  const out = [REACTOR_HEADER, '# salt-master reads this file when it starts. Change it in VRMachine, which restarts salt-master for you.'];
  if (!clean.length) return out.concat(['reactor: []', '']).join('\n');
  out.push('reactor:');
  for (const item of clean) {
    out.push(`  - '${item.tag}':`);
    for (const file of item.files) out.push(`    - ${file}`);
  }
  return out.join('\n') + '\n';
}

// Read reactor.conf. managed is false when it holds anything VRMachine did not write.
function parseReactorConf(text) {
  const mappings = [];
  let sawKey = false;
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^reactor:\s*(\[\s*\])?\s*$/.test(line) && !sawKey) { sawKey = true; continue; }
    const tag = /^  - '([^']+)':\s*$/.exec(line);
    if (tag && sawKey) { mappings.push({ tag: tag[1], files: [] }); continue; }
    const file = /^    - (\/srv\/reactor\/\S+\.sls)\s*$/.exec(line);
    if (file && mappings.length) { mappings[mappings.length - 1].files.push(file[1]); continue; }
    return { managed: false, mappings: [] };
  }
  return { managed: true, mappings };
}

// ---- beacons --------------------------------------------------------------------------------------
const BEACONS = {
  service: { label: 'A service starts or stops', tag: 'salt/beacon/*/service/*' },
  diskusage: { label: 'A disk fills up', tag: 'salt/beacon/*/diskusage/*' },
  memusage: { label: 'Memory use is high', tag: 'salt/beacon/*/memusage/*' },
  load: { label: 'The system load is high', tag: 'salt/beacon/*/load/*' },
  inotify: { label: 'A file is changed, created or deleted', tag: 'salt/beacon/*/inotify/*' },
};

function percent(value, what) {
  const text = String(value || '').trim().replace(/%$/, '');
  if (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > 100) throw bad(`${what} must be a percentage between 1 and 100.`);
  return text + '%';
}

function absolutePath(value) {
  const text = String(value || '').trim();
  if (!/^\/[A-Za-z0-9_\/.@+-]*$/.test(text)) throw bad(`"${text}" is not a path VRMachine can use. Start with / and use letters, digits, dots, dashes and underscores.`);
  return text;
}

// A list of text values as one setting of a beacon: "    - name:" and one "      - value" per line.
function textList(name, items) {
  return [`    - ${name}:`].concat(items.map((item) => `      - ${scalar(item, 'text')}`)).join('\n');
}

function folderList(value, what) {
  const items = (Array.isArray(value) ? value : lines(value)).map((item) => String(item).trim()).filter(Boolean);
  if (items.length > 30) throw bad(`${what}: that is more than 30 folders.`);
  for (const item of items) {
    if (!/^\/[A-Za-z0-9_\/.@+*-]*$/.test(item)) {
      throw bad(`${what}: "${item}" is not a folder VRMachine can use. Start with / and use letters, digits, dots, dashes and underscores; * stands for any name.`);
    }
  }
  return [...new Set(items)];
}

// The settings of the anomaly_watch beacon (it comes with VRMachine), from the form in step 4.
const ANOMALY_CHECKS = ['logins', 'browsing', 'scripts', 'connections'];
function anomalySettings(settings) {
  const asked = Array.isArray(settings.checks) ? settings.checks.map(String) : ANOMALY_CHECKS;
  const checks = ANOMALY_CHECKS.filter((name) => asked.includes(name));
  if (!checks.length) throw bad('Tick at least one thing for the beacon to watch.');
  const out = [textList('checks', checks)];
  if (checks.includes('logins')) {
    const users = String(settings.known_users === undefined || settings.known_users === null ? '' : settings.known_users).split(/[\s,]+/).filter(Boolean);
    for (const user of users) {
      if (!/^[a-z_][a-z0-9_.-]{0,31}\$?$/i.test(user)) throw bad(`"${user}" is not a user name.`);
    }
    if (users.length) out.push(textList('known_users', [...new Set(users)]));
    if (settings.allow_root_login === true) out.push('    - allow_root_login: True');
    const hours = String(settings.work_hours || '').replace(/\s+/g, '');
    if (hours) {
      const found = /^([01]?\d|2[0-3]):[0-5]\d-([01]?\d|2[0-3]):[0-5]\d$/.test(hours);
      const [from, to] = hours.split('-');
      if (!found || from === to) throw bad('Write the working hours as two times, for example 07:00-19:00.');
      out.push(`    - work_hours: ${quote(hours)}`);
    }
  }
  if (checks.includes('browsing')) {
    const folders = folderList(settings.watch_dirs, 'Folders to watch');
    if (!folders.length) throw bad('Name at least one folder whose listing should be reported, for example /root.');
    out.push(textList('watch_dirs', folders));
  }
  if (checks.includes('scripts')) {
    const folders = folderList(settings.script_dirs, 'Folders to search for scripts');
    if (!folders.length) throw bad('Name at least one folder to search for new scripts, for example /tmp.');
    out.push(textList('script_dirs', folders));
  }
  if (checks.includes('connections')) {
    const ports = String(settings.allowed_ports === undefined || settings.allowed_ports === null ? '' : settings.allowed_ports).split(/[\s,]+/).filter(Boolean);
    for (const port of ports) {
      if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw bad(`"${port}" is not a port number.`);
    }
    const numbers = [...new Set(ports.map(Number))].sort((a, b) => a - b);
    out.push(numbers.length ? ['    - allowed_ports:'].concat(numbers.map((port) => `      - ${port}`)).join('\n') : '    - allowed_ports: []');
  }
  return out;
}

// A state that switches one beacon on with beacon.present (and saves it, so it survives a restart).
function renderBeacon(spec) {
  const beacon = String(spec.beacon || '').trim();
  if (!/^[a-z_][a-z0-9_]{0,39}$/.test(beacon)) throw bad('Pick a beacon.');
  const name = String(spec.name || beacon).trim();
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) throw bad('The file name uses lowercase letters, digits and underscores, for example disk_full.');
  const out = [`    - name: ${beacon}`, '    - save: True'];
  const settings = spec.settings || {};
  if (beacon === 'service') {
    const services = lines(settings.services).map((item) => item.trim()).filter(Boolean);
    if (!services.length) throw bad('Name at least one service to watch, for example nginx.');
    out.push('    - services:');
    for (const service of services) {
      if (!/^[A-Za-z0-9_.@-]{1,80}$/.test(service)) throw bad(`"${service}" is not a service name.`);
      out.push(settings.onchangeonly === false ? `        ${service}: {}` : `        ${service}:\n          onchangeonly: True`);
    }
  } else if (beacon === 'diskusage') {
    const mounts = lines(settings.mounts).map((item) => item.trim()).filter(Boolean);
    if (!mounts.length) throw bad('Add at least one line such as "/ 90".');
    for (const line of mounts) {
      const parts = line.split(/\s+/);
      if (parts.length !== 2) throw bad(`Write each disk as a path and a percentage, for example "/ 90". Got "${line}".`);
      out.push(`    - ${absolutePath(parts[0])}: ${percent(parts[1], 'The limit for ' + parts[0])}`);
    }
  } else if (beacon === 'memusage') {
    out.push(`    - percent: ${percent(settings.percent, 'The memory limit')}`);
  } else if (beacon === 'load') {
    out.push('    - averages:');
    for (const span of ['1m', '5m', '15m']) {
      const pair = String((settings.averages && settings.averages[span]) || '').trim().split(/[\s,]+/).filter(Boolean);
      if (pair.length !== 2 || pair.some((item) => !/^\d+(\.\d+)?$/.test(item))) throw bad(`Give the ${span} load as two numbers: the low and the high limit, for example "0.0 2.0".`);
      out.push(`        ${span}:`, `          - ${pair[0]}`, `          - ${pair[1]}`);
    }
    out.push(`    - onchangeonly: ${settings.onchangeonly === false ? 'False' : 'True'}`);
  } else if (beacon === 'anomaly_watch') {
    out.push(...anomalySettings(settings));
  } else if (beacon === 'inotify') {
    const files = lines(settings.files).map((item) => item.trim()).filter(Boolean);
    if (!files.length) throw bad('Name at least one file or folder to watch.');
    const masks = (Array.isArray(settings.masks) ? settings.masks : ['modify']).filter((mask) => ['modify', 'create', 'delete', 'close_write', 'move', 'attrib'].includes(mask));
    if (!masks.length) throw bad('Pick at least one kind of change to watch for.');
    out.push('    - files:');
    for (const file of files) {
      out.push(`        ${absolutePath(file)}:`, '          mask:');
      for (const mask of masks) out.push(`            - ${mask}`);
    }
    out.push('    - disable_during_state_run: True');
  } else {
    const body = lines(settings.raw).map((line) => line.replace(/\s+$/, '')).filter((line) => line.trim());
    if (body.some((line) => /\t/.test(line))) throw bad('The settings contain a tab. Use spaces.');
    if (body.length && !body[0].startsWith('- ')) throw bad('Write the settings as a YAML list: every setting starts with "- ", as in the beacon\'s documentation.');
    for (const line of body) out.push('    ' + line);
  }
  const interval = String(settings.interval || '').trim();
  if (interval && !/^\d{1,6}$/.test(interval)) throw bad('The interval is a number of seconds.');
  // More arguments, added under "Add another argument": each one more item of the list.
  const taken = new Set(out.map((line) => (/^ {4}- ([^:\s]+):/.exec(line) || [])[1]).filter(Boolean));
  if (interval) taken.add('interval');
  const extras = Array.isArray(settings.extra) ? settings.extra : [];
  if (extras.length > 30) throw bad('That is more than 30 extra arguments.');
  for (const arg of extras) {
    const argName = String((arg && arg.name) || '').trim();
    if (!argName) continue;
    if (REQUISITES.includes(argName)) throw bad(`"${argName}" is a requisite, not a setting of the beacon. Add it in the editor.`);
    if (taken.has(argName)) throw bad(`"${argName}" is already set by the form above. Change it there, or pick another name.`);
    taken.add(argName);
    out.push(renderArg({ name: argName, value: arg.value, type: arg.type }));
  }
  if (interval) out.push(`    - interval: ${interval}`);
  // Salt 3008 cannot add a beacon that has no settings at all: beacons.add waits a minute and then fails.
  if (out.length === 2) throw bad('Give the beacon at least one setting. The interval is enough, for example 10.');
  const tag = (BEACONS[beacon] && BEACONS[beacon].tag) || `salt/beacon/*/${beacon}/*`;
  if (spec.custom || beaconModule.isBundled(beacon)) {
    // A beacon that is not part of Salt: its Python is fetched first, so the state also works on a minion that never had it.
    return [
      beaconModule.isBundled(beacon) ? `{#- Switches the "${beacon}" beacon on, which comes with VRMachine. Made with the State Builder.`
        : `{#- Switches your own beacon "${beacon}" on. Made with the State Builder in VRMachine.`,
      `    Its Python lives on the master in /srv/salt/_beacons/${beacon}.py. The first state below fetches it,`,
      '    so this file also works on a minion that has never seen the module.',
      `    Apply it to a minion:  salt '<minion>' state.apply beacons.${name}`,
      `    The minion then sends events to the master with the tag  ${tag.replace('*', '<minion id>')}`,
      '    A reactor can act on them. -#}',
      `beacon_${name}_module:`,
      '  saltutil.sync_beacons:',
      '    - saltenv: base',
      '',
      `beacon_${name}:`,
      '  beacon.present:',
    ].concat(out, ['    - require:', `      - saltutil: beacon_${name}_module`]).join('\n') + '\n';
  }
  return [
    `{#- Switches the "${beacon}" beacon on. Made with the State Builder in VRMachine.`,
    `    Apply it to a minion:  salt '<minion>' state.apply beacons.${name}`,
    `    The minion then sends events to the master with the tag  ${tag.replace('*', '<minion id>')}`,
    '    A reactor can act on them. -#}',
    `beacon_${name}:`,
    '  beacon.present:',
  ].concat(out).join('\n') + '\n';
}

// Which beacons a state file switches on: the "- name:" of each beacon.present, with its interval.
function beaconsIn(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    const head = /^(\s+)beacon\.(present|absent|enabled|disabled):\s*$/.exec(lines[i]);
    if (!head) continue;
    const item = { name: '', interval: null, how: head[2] };
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() && (line.length - line.trimStart().length) <= head[1].length) break;
      const name = /^\s+-\s+name:\s*['"]?([A-Za-z0-9_]+)['"]?\s*$/.exec(line);
      if (name && !item.name) item.name = name[1];
      const every = /^\s+-\s+interval:\s*(\d+)\s*$/.exec(line);
      if (every) item.interval = Number(every[1]);
    }
    if (item.name) found.push(item);
  }
  return found;
}

// The beacon state files saved on the master (/srv/salt/beacons/*.sls) and what each one switches on.
async function savedBeacons(ssh, target) {
  const command = "for f in /srv/salt/beacons/*.sls; do [ -f \"$f\" ] || continue; printf '\\036%s\\037' \"$f\"; head -c 65536 \"$f\"; done 2>/dev/null; true";
  const exec = await ssh.run(target, command, { timeoutMs: 20000 });
  const files = [];
  for (const chunk of String(exec.stdout || '').split('\x1e').slice(1)) {
    const cut = chunk.indexOf('\x1f');
    if (cut < 0) continue;
    const file = chunk.slice(0, cut);
    try {
      checkPath(file, true);
    } catch (err) {
      continue;    // names VRMachine will not touch
    }
    const text = chunk.slice(cut + 1);
    files.push({ path: file, state: stateName(file), beacons: beaconsIn(text), madeHere: /Made with the State Builder/.test(text) });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

// ---- orchestration --------------------------------------------------------------------------------
const TARGET_TYPES = ['glob', 'list', 'grain', 'pillar', 'pcre', 'compound', 'nodegroup'];
const RELATIONS = { require: 'require', onfail: 'onfail', onchanges: 'onchanges' };

function splitArgs(value) {
  const positional = [];
  const named = [];
  for (const line of lines(value).map((item) => item.trim()).filter(Boolean)) {
    const cut = line.indexOf('=');
    if (cut > 0 && NAME.test(line.slice(0, cut).trim())) named.push({ name: line.slice(0, cut).trim(), value: line.slice(cut + 1).trim() });
    else positional.push(line);
  }
  return { positional, named };
}

function targetLines(step) {
  const type = String(step.targetType || 'glob');
  if (!TARGET_TYPES.includes(type)) throw bad('Unknown kind of target.');
  const target = String(step.target || '').trim();
  if (!target || /[\r\n]/.test(target)) throw bad(`Step "${step.id}": say which minions it is for, for example * or web1.`);
  const out = [];
  if (type === 'list') {
    const names = target.split(',').map((item) => item.trim()).filter(Boolean);
    out.push('    - tgt:', ...names.map((item) => `      - ${scalar(item, 'text')}`), '    - tgt_type: list');
  } else {
    out.push(`    - tgt: ${scalar(target, 'text')}`);
    if (type !== 'glob') out.push(`    - tgt_type: ${type}`);
  }
  return out;
}

// An orchestration file: steps the master carries out in order, on the minions it names.
// spec: { name, steps: [{ id, kind, target, targetType, sls, highstate, batch, fun, args, tag, ids, timeout, relation }] }
function renderOrchestration(spec) {
  const name = String(spec.name || '').trim();
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) throw bad('Give the orchestration a name in lowercase letters, digits and underscores, for example deploy.');
  const steps = (Array.isArray(spec.steps) ? spec.steps : []).filter((step) => step && String(step.id || '').trim());
  if (!steps.length) throw bad('Add at least one step.');
  const seen = new Set();
  const blocks = [];
  let previous = '';
  for (const step of steps) {
    const id = String(step.id).trim();
    if (!NAME.test(id)) throw bad(`"${id}" cannot be used as a step name. Use letters, digits and underscores, for example update_web.`);
    if (seen.has(id)) throw bad(`Two steps are called "${id}". Every step needs its own name.`);
    seen.add(id);
    const out = [];
    let fun;
    if (step.kind === 'state') {
      fun = 'salt.state';
      out.push(...targetLines(step));
      const names = String(step.sls || '').split(/[\s,]+/).filter(Boolean);
      if (step.highstate) {
        out.push('    - highstate: True');
      } else {
        if (!names.length) throw bad(`Step "${id}": name the state to apply, for example web, or tick highstate.`);
        if (names.some((item) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(item))) throw bad(`Step "${id}": state names use letters, digits, dots, dashes and underscores.`);
        out.push('    - sls:', ...names.map((item) => `      - ${item}`));
      }
      const batch = String(step.batch || '').trim();
      if (batch) {
        if (!/^\d{1,4}%?$/.test(batch)) throw bad(`Step "${id}": "at a time" is a number such as 1, or a percentage such as 25%.`);
        out.push(`    - batch: ${batch.endsWith('%') ? quote(batch) : batch}`);
      }
    } else if (step.kind === 'function' || step.kind === 'runner') {
      fun = step.kind === 'function' ? 'salt.function' : 'salt.runner';
      const call = String(step.fun || '').trim();
      if (!FUNCTION.test(call)) throw bad(`Step "${id}": enter the function to run, for example ${step.kind === 'function' ? 'service.restart' : 'state.orchestrate'}.`);
      out.push(`    - name: ${call}`);
      const args = splitArgs(step.args);
      if (step.kind === 'function') {
        out.push(...targetLines(step));
        if (args.positional.length) out.push('    - arg:', ...args.positional.map((item) => `      - ${scalar(item, 'auto')}`));
        if (args.named.length) out.push('    - kwarg:', ...args.named.map((item) => `        ${item.name}: ${scalar(item.value, 'auto')}`));
      } else {
        if (args.positional.length) out.push('    - arg:', ...args.positional.map((item) => `      - ${scalar(item, 'auto')}`));
        for (const item of args.named) out.push(renderArg({ name: item.name, value: item.value, type: 'auto' }));
      }
    } else if (step.kind === 'wait') {
      fun = 'salt.wait_for_event';
      const tag = String(step.tag || '').trim();
      if (!EVENT_TAG.test(tag)) throw bad(`Step "${id}": enter the event tag to wait for, for example salt/minion/*/start.`);
      const ids = String(step.ids || '').split(/[\s,]+/).filter(Boolean);
      if (!ids.length) throw bad(`Step "${id}": name the minions to wait for.`);
      out.push(`    - name: ${scalar(tag, 'text')}`, '    - id_list:', ...ids.map((item) => `      - ${scalar(item, 'text')}`));
      const timeout = String(step.timeout || '').trim();
      if (timeout) {
        if (!/^\d{1,6}$/.test(timeout)) throw bad(`Step "${id}": the time limit is a number of seconds.`);
        out.push(`    - timeout: ${timeout}`);
      }
    } else {
      throw bad(`Step "${id}": pick what the step does.`);
    }
    const relation = String(step.relation || '');
    if (relation && relation !== 'none') {
      if (!RELATIONS[relation]) throw bad(`Step "${id}": unknown link to the step before it.`);
      if (!previous) throw bad(`Step "${id}" is the first step, so it cannot depend on a step before it.`);
      out.push(`    - ${relation}:`, `      - salt: ${previous}`);
    }
    blocks.push([`${id}:`, `  ${fun}:`].concat(out).join('\n'));
    previous = id;
  }
  return [
    `{#- Orchestration "${name}", made with the State Builder in VRMachine.`,
    '    It runs on the master and tells the minions what to do, step by step.',
    `    Run it:    salt-run state.orchestrate orch.${name}`,
    `    Dry run:   salt-run state.orchestrate orch.${name} test=True -#}`,
  ].join('\n') + '\n' + blocks.join('\n\n') + '\n';
}

// Turn what "salt-run --out=json state.orchestrate ..." printed into a list of steps.
function parseOrchestration(stdout) {
  let data;
  const text = String(stdout || '');
  try {
    data = JSON.parse(text);
  } catch (err) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    try {
      data = start !== -1 && end > start ? JSON.parse(text.slice(start, end + 1)) : null;
    } catch (inner) {
      data = null;
    }
  }
  if (!data || typeof data !== 'object') return { parsed: false, steps: [], errors: [] };
  if (data.data && typeof data.data === 'object' && 'outputter' in data) data = data.data;
  const keys = Object.keys(data);
  let body = keys.length === 1 ? data[keys[0]] : data;    // the single key is the master's own ID
  if (typeof body === 'string') return { parsed: true, steps: [], errors: [body] };
  if (Array.isArray(body)) return { parsed: true, steps: [], errors: body.map(String) };
  if (!body || typeof body !== 'object') return { parsed: false, steps: [], errors: [] };
  const steps = [];
  for (const [key, value] of Object.entries(body)) {
    if (!value || typeof value !== 'object') continue;
    if (key.includes('_|-')) {    // the result of a step that ran
      const [module, id, , fun] = key.split('_|-');
      const step = {
        id: value.__id__ || id, fun: `${module}.${fun}`, result: value.result === undefined ? null : value.result,
        comment: String(value.comment || ''), order: Number(value.__run_num__) || 0, minions: [],
      };
      const perMinion = value.changes && value.changes.ret && typeof value.changes.ret === 'object' ? value.changes.ret : null;
      if (perMinion) {
        for (const [minion, answer] of Object.entries(perMinion)) {
          if (answer && typeof answer === 'object' && !Array.isArray(answer) && Object.values(answer).some((item) => item && typeof item === 'object' && 'result' in item)) {
            const results = Object.values(answer).filter((item) => item && typeof item === 'object' && 'result' in item);
            step.minions.push({
              name: minion,
              text: `${results.filter((item) => item.result === false).length} failed, ${results.filter((item) => item.result !== false && item.changes && Object.keys(item.changes).length).length} changed, ${results.length} states`,
              failed: results.some((item) => item.result === false),
            });
          } else {
            const shown = typeof answer === 'string' ? answer : JSON.stringify(answer);
            step.minions.push({ name: minion, text: String(shown).slice(0, 300), failed: answer === false });
          }
        }
      }
      steps.push(step);
    } else {    // orchestrate_show_sls: what the file holds, nothing has run
      const module = Object.keys(value).find((name) => !name.startsWith('__')) || '';
      const fun = Array.isArray(value[module]) ? value[module].find((item) => typeof item === 'string') : '';
      steps.push({ id: key, fun: fun ? `${module}.${fun}` : module, result: null, comment: '', order: steps.length, minions: [] });
    }
  }
  steps.sort((a, b) => a.order - b.order);
  return { parsed: true, steps, errors: [] };
}

// ---- work on the master ------------------------------------------------------------------------------
async function tree(ssh, target) {
  const dirs = ROOTS.map((root) => root.path).join(' ');
  const command = `for d in ${dirs}; do if [ -d "$d" ]; then printf 'R\\t0\\t%s\\n' "$d"; find "$d" -mindepth 1 -maxdepth 9 -name .git -prune -o \\( -type f -o -type d \\) -printf '%y\\t%s\\t%p\\n'; fi; done 2>/dev/null | head -n 4000`;
  const exec = await ssh.run(target, command, { timeoutMs: 30000 });
  const present = new Set();
  const entries = [];
  for (const line of exec.stdout.split('\n')) {
    const [kind, size, full] = line.split('\t');
    if (!full) continue;
    if (kind === 'R') { present.add(full); continue; }
    try {
      checkPath(full);
    } catch (err) {
      continue;    // names VRMachine will not touch (hidden files and the like) are left out
    }
    entries.push({ path: full, type: kind === 'd' ? 'dir' : 'file', size: Number(size) || 0, url: kind === 'd' ? '' : saltUrl(full), state: kind === 'd' ? '' : stateName(full) });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const formulas = entries
    .filter((entry) => entry.type === 'dir' && /^\/srv\/salt\/[^/]+$/.test(entry.path))
    .map((entry) => entry.path.slice('/srv/salt/'.length))
    .filter((name) => FORMULA.test(name) && name !== 'beacons');
  return { roots: ROOTS.map((root) => Object.assign({ exists: present.has(root.path) }, root)), entries, formulas, reactorConf: REACTOR_CONF };
}

// Create the base folders, and the folders of one formula when a name is given.
async function scaffold(ssh, target, body) {
  const dirs = ROOTS.map((root) => root.path).concat(['/srv/salt/beacons']);
  let stub = '';
  let formula = '';
  if (body && body.formula) {
    formula = checkFormula(body.formula);
    dirs.push(`/srv/salt/${formula}/files`, `/srv/salt/${formula}/templates`);
    stub = ` && if [ ! -e ${sq(`/srv/salt/${formula}/init.sls`)} ]; then cat > ${sq(`/srv/salt/${formula}/init.sls`)}; chmod 644 ${sq(`/srv/salt/${formula}/init.sls`)}; fi`;
  }
  const command = `umask 022 && install -d -m 755 ${dirs.map(sq).join(' ')}${stub}`;
  const exec = await ssh.run(target, command, { timeoutMs: 30000, input: stub ? formulaStub(formula) : undefined });
  if (exec.code !== 0) throw bad(exec.stderr.trim() || 'The folders could not be created.', 502);
  return { formula, created: dirs };
}

async function readFile(ssh, target, filePath) {
  const checked = checkPath(filePath, true);
  const exec = await ssh.run(target, `if [ -f ${sq(checked.path)} ]; then head -c ${MAX_FILE + 1} ${sq(checked.path)}; else exit 3; fi`, { timeoutMs: 20000 });
  if (exec.code === 3) throw bad(`${checked.path} does not exist.`, 404);
  if (exec.code !== 0) throw bad(exec.stderr.trim() || 'The file could not be read.', 502);
  const tooBig = Buffer.byteLength(exec.stdout) > MAX_FILE;
  return { path: checked.path, content: tooBig ? '' : exec.stdout, tooBig, url: saltUrl(checked.path), state: stateName(checked.path) };
}

async function writeFile(ssh, target, filePath, content) {
  const checked = checkPath(filePath, true);
  if (typeof content !== 'string') throw bad('There is nothing to save.');
  // Files pasted on Windows have CRLF line ends, which break scripts and confuse YAML.
  let text = content.replace(/\r\n?/g, '\n');
  if (text.includes('\0')) throw bad('Only text files can be saved here.');
  if (text && !text.endsWith('\n')) text += '\n';
  if (Buffer.byteLength(text) > MAX_FILE) throw bad(`That file is larger than ${MAX_FILE / 1024} KB.`);
  const folder = checked.path.slice(0, checked.path.lastIndexOf('/'));
  const temp = checked.path + '.vrm-new';
  const command = `umask 022 && install -d -m 755 ${sq(folder)} && cat > ${sq(temp)} && chmod 644 ${sq(temp)} && mv -f ${sq(temp)} ${sq(checked.path)}`;
  const exec = await ssh.run(target, command, { timeoutMs: 30000, input: text });
  if (exec.code !== 0) throw bad(exec.stderr.trim() || 'The file could not be saved.', 502);
  return { path: checked.path, bytes: Buffer.byteLength(text), url: saltUrl(checked.path), state: stateName(checked.path) };
}

async function reactorConf(ssh, target) {
  const exec = await ssh.run(target, `if [ -f ${sq(REACTOR_CONF)} ]; then cat ${sq(REACTOR_CONF)}; else exit 3; fi`, { timeoutMs: 20000 });
  if (exec.code === 3) return { exists: false, managed: true, mappings: [], path: REACTOR_CONF };
  if (exec.code !== 0) throw bad(exec.stderr.trim() || 'reactor.conf could not be read.', 502);
  return Object.assign({ exists: true, path: REACTOR_CONF }, parseReactorConf(exec.stdout));
}

// Write reactor.conf and restart salt-master. If the master does not come back, the old file is restored.
async function saveReactorConf(ssh, target, mappings) {
  const clean = checkMappings(mappings);
  const current = await reactorConf(ssh, target);
  if (current.exists && !current.managed) {
    throw bad(`${REACTOR_CONF} was not written by VRMachine, so it is left alone. Edit it in a root terminal, or move it away first.`, 409);
  }
  const files = [...new Set(clean.flatMap((item) => item.files))];
  if (files.length) {
    const missing = await ssh.run(target, `for f in ${files.map(sq).join(' ')}; do [ -f "$f" ] || echo "$f"; done`, { timeoutMs: 20000 });
    if (missing.stdout.trim()) throw bad(`Save the reactor file first: ${missing.stdout.trim().split('\n').join(', ')} does not exist yet.`, 409);
  }
  const conf = sq(REACTOR_CONF);
  const command = [
    'umask 022',
    `cat > ${conf}.vrm-new || exit 1`,
    `if [ -f ${conf} ]; then cp -p ${conf} ${conf}.vrm-previous; had=1; else had=0; fi`,
    `mv -f ${conf}.vrm-new ${conf}; chmod 644 ${conf}`,
    'systemctl restart salt-master; sleep 4',
    'if systemctl is-active --quiet salt-master; then echo RESTARTED; exit 0; fi',
    `if [ "$had" = 1 ]; then mv -f ${conf}.vrm-previous ${conf}; else rm -f ${conf}; fi`,
    'systemctl restart salt-master; echo ROLLED_BACK; exit 9',
  ].join('\n');
  const exec = await ssh.run(target, command, { timeoutMs: 120000, input: renderReactorConf(clean) });
  if (exec.stdout.includes('ROLLED_BACK')) throw bad('salt-master did not start with the new reactor settings, so the previous settings were put back.', 502);
  if (!exec.stdout.includes('RESTARTED')) throw bad(exec.stderr.trim() || 'The reactor settings could not be saved.', 502);
  return { exists: true, managed: true, mappings: clean, path: REACTOR_CONF, restarted: true };
}

module.exports = {
  ROOTS, REACTOR_CONF, MAX_FILE, BEACONS, REQUISITES, TYPES,
  checkPath, checkFormula, saltUrl, stateName, scalar, renderArg, renderState, addState, formulaStub,
  renderMap, parseMap, useMap, dropMap, mapInfo, usesVariable, renderReactor, renderReactorConf, parseReactorConf, checkMappings, renderBeacon,
  renderOrchestration, parseOrchestration, TARGET_TYPES,
  tree, scaffold, readFile, writeFile, reactorConf, saveReactorConf, beaconsIn, savedBeacons,
};
