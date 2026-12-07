'use strict';
// The VRMachine assistant: a local language model served by Lemonade turns a
// plain-language request into one Salt command.
//
// "Learning the environment" means collecting facts about the lab (minions, their
// grains, the available states) into data/environment.json. Those facts are placed
// in front of the model with every request. The model itself is not retrained.

const fs = require('fs');
const path = require('path');
const salt = require('./salt');
const stateLibrary = require('./statelibrary');
const knowledge = require('./saltknowledge');

// Lemonade's OpenAI-compatible API. Newer versions listen on 13305, older ones on 8000.
const DEFAULT_URLS = ['http://localhost:13305/api/v1', 'http://localhost:8000/api/v1'];
const GRAINS = ['os', 'osrelease', 'kernelrelease', 'cpuarch', 'num_cpus', 'mem_total', 'ipv4', 'saltversion'];

// Functions that only read. The page may run these without asking first.
const READ_ONLY = new Set([
  'test.ping', 'test.version', 'grains.item', 'grains.items', 'grains.get',
  'disk.usage', 'disk.percent', 'status.uptime', 'status.meminfo', 'status.loadavg', 'status.cpuinfo',
  'status.diskusage', 'network.ip_addrs', 'network.interfaces', 'network.default_route',
  'pkg.version', 'pkg.list_upgrades', 'service.status', 'service.get_running', 'service.get_enabled',
  'cp.list_states', 'state.show_sls', 'state.show_top', 'user.list_users', 'file.file_exists',
  'file.directory_exists', 'config.get', 'saltutil.running',
]);

const CHEAT_SHEET = [
  'test.ping - check that minions answer (no args)',
  'test.version - Salt version on the minion',
  'grains.item <name> [<name>...] - facts such as os, osrelease, ipv4, num_cpus, mem_total',
  'disk.usage - disk space per mount point',
  'status.uptime, status.meminfo, status.loadavg - uptime, memory, load',
  'network.ip_addrs - IP addresses',
  'pkg.version <package> - installed version, empty when not installed',
  'pkg.install <package> / pkg.remove <package> - install or remove a package',
  'pkg.list_upgrades - packages that can be upgraded',
  'service.status <service> - whether a service runs',
  'service.start|stop|restart <service> - control a service',
  'user.list_users - user names',
  'file.file_exists <path> - true when the file exists',
  'state.show_sls <state> - show what a state would do, without running it',
  'cmd.run "<shell command>" - run a shell command as root (only when nothing above fits)',
].join('\n');

function fail(status, message) {
  const failure = new Error(message);
  failure.status = status;
  return failure;
}

async function requestJson(url, options) {
  const settings = options || {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), settings.timeoutMs || 5000);
  try {
    const response = await fetch(url, {
      method: settings.body ? 'POST' : 'GET',
      headers: settings.body ? { 'Content-Type': 'application/json' } : {},
      body: settings.body ? JSON.stringify(settings.body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('no answer in time');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Find a running Lemonade server and list its models.
async function discover(config) {
  const candidates = config.llmBaseUrl ? [String(config.llmBaseUrl).replace(/\/+$/, '')] : DEFAULT_URLS;
  let lastError = '';
  for (const baseUrl of candidates) {
    try {
      const data = await requestJson(baseUrl + '/models', { timeoutMs: 2500 });
      const models = (Array.isArray(data.data) ? data.data : []).map((item) => String(item.id)).filter(Boolean);
      return { reachable: true, baseUrl, models, error: '' };
    } catch (err) {
      lastError = `${baseUrl}: ${err.message}`;
    }
  }
  return {
    reachable: false, baseUrl: candidates[0], models: [],
    error: 'Lemonade is not answering (' + lastError + '). Start Lemonade Server, or set llmBaseUrl in vrmachine.config.json.',
  };
}

// A model by the name it was given in the config. Lemonade lists the models you added
// yourself with a "user." prefix, and case does not matter.
function findModel(models, name) {
  const wanted = String(name || '').toLowerCase();
  if (!wanted) return '';
  return models.find((id) => id.toLowerCase() === wanted) || models.find((id) => id.toLowerCase() === 'user.' + wanted) || '';
}

// The model to use: the one asked for, else the configured one (llmModel), else the first one Lemonade lists.
function pickModel(models, requested, configured) {
  if (requested && models.includes(requested)) return requested;
  if (configured) return findModel(models, configured) || configured;
  return models[0] || '';
}

// ---- learning the environment -----------------------------------------------------
function profileFile(config) {
  return path.join(config.dataDir || path.join(__dirname, '..', 'data'), 'environment.json');
}

function loadProfile(config) {
  try {
    return JSON.parse(fs.readFileSync(profileFile(config), 'utf8'));
  } catch (err) {
    return null;
  }
}

async function learn(ssh, masterTarget, config) {
  const profile = await ssh.session(masterTarget, async (exec) => {
    const version = (await exec('salt --version')).stdout.trim();
    let keys = {};
    try { keys = JSON.parse((await exec('salt-key --out=json -L')).stdout); } catch (err) { keys = {}; }
    const grainsCommand = salt.runCommand({ target: '*', fun: 'grains.item', args: GRAINS, timeout: 15 });
    let grains = {};
    try { grains = JSON.parse((await exec(grainsCommand.command, { timeoutMs: 45000 })).stdout) || {}; } catch (err) { grains = {}; }
    const listing = (await exec(
      "cd /srv/salt 2>/dev/null && for f in $(find . -type f -name '*.sls' -not -path './.git/*' | sort | head -n 25); do printf '\\n@@FILE %s\\n' \"$f\"; head -c 3000 \"$f\"; done")).stdout;
    const states = [];
    for (const block of listing.split('\n@@FILE ').slice(1)) {
      const newline = block.indexOf('\n');
      const file = block.slice(0, newline).trim();
      const found = salt.statesFromFind(file);
      if (found.length) states.push({ name: found[0].name, file: found[0].file, content: block.slice(newline + 1).trim() });
    }
    return {
      learnedAt: new Date().toISOString(),
      saltVersion: version.replace(/^salt\s+/, ''),
      minions: { accepted: keys.minions || [], pending: keys.minions_pre || [] },
      grains,
      states,
    };
  });
  fs.mkdirSync(path.dirname(profileFile(config)), { recursive: true });
  fs.writeFileSync(profileFile(config), JSON.stringify(profile, null, 2));
  return profile;
}

function describeMinion(id, grains) {
  if (!grains || typeof grains !== 'object') return `${id}: did not answer when the lab was learned`;
  const parts = [];
  if (grains.os) parts.push(`${grains.os} ${grains.osrelease || ''}`.trim());
  if (grains.kernelrelease) parts.push('kernel ' + grains.kernelrelease);
  if (grains.num_cpus) parts.push(grains.num_cpus + ' CPUs');
  if (grains.mem_total) parts.push(grains.mem_total + ' MB RAM');
  if (Array.isArray(grains.ipv4)) parts.push('IPs ' + grains.ipv4.filter((ip) => ip !== '127.0.0.1').join(', '));
  if (grains.saltversion) parts.push('Salt ' + grains.saltversion);
  return `${id}: ${parts.join(', ')}`;
}

// A short, human-readable version of the profile for the page.
function summarize(profile) {
  if (!profile) return null;
  return {
    learnedAt: profile.learnedAt,
    lines: [
      'Salt ' + (profile.saltVersion || 'version unknown'),
      'Minions: ' + (profile.minions.accepted.join(', ') || 'none accepted'),
    ].concat(profile.minions.accepted.map((id) => describeMinion(id, profile.grains[id])))
      .concat(['States: ' + (profile.states.map((item) => item.name).join(', ') || 'none')]),
  };
}

// ---- talking to the model -------------------------------------------------------------
function systemPrompt(profile, config) {
  const minion = config.minionVm;
  const facts = [];
  if (profile) {
    facts.push(`Lab facts (collected ${profile.learnedAt}):`);
    facts.push(`Salt version: ${profile.saltVersion}`);
    facts.push(`Accepted minions: ${profile.minions.accepted.join(', ') || 'none'}`);
    for (const id of profile.minions.accepted) facts.push(describeMinion(id, profile.grains[id]));
    facts.push(`States you may apply: ${profile.states.map((item) => item.name).join(', ') || 'none'}`);
    let budget = 6000;
    for (const item of profile.states) {
      if (budget <= 0) break;
      const content = item.content.slice(0, Math.min(2000, budget));
      budget -= content.length;
      facts.push(`--- state "${item.name}" (${item.file})\n${content}`);
    }
  } else {
    facts.push(`Lab facts: not collected yet. The lab has one minion called ${minion}.`);
  }
  return [
    'You are the assistant inside VRMachine, a console for a small Salt lab.',
    'You turn the user\'s request into ONE Salt command that runs on the Salt master, or you answer directly when no command is needed.',
    '',
    'Reply with ONE JSON object and nothing else:',
    '{"say": "<one or two short sentences for the user>", "action": "run" | "apply" | "none", "target": "<minion id or *>", "function": "<module.function>", "args": ["<arg>"], "state": "<state name>", "test": true | false}',
    '',
    'Rules:',
    '- "run" calls a Salt execution function on the target. Fill target, function and args.',
    '- "apply" applies one of the states listed below. Fill target, state and test (true = dry run that changes nothing).',
    '- "none" only answers. Use it for questions about Salt, or when the request is unclear (ask what is meant).',
    '- Only use minion ids and state names from the lab facts. "*" means all minions.',
    '- Prefer a specific function over cmd.run. For cmd.run, args holds exactly one string: the shell command.',
    '- You have not seen any command output. Never make up results.',
    '',
    'Functions you can use:',
    CHEAT_SHEET,
    '',
    facts.join('\n'),
    '',
    'Examples:',
    'User: is the minion up?',
    `{"say": "I will ping ${minion}.", "action": "run", "target": "${minion}", "function": "test.ping", "args": []}`,
    'User: how much disk space is left?',
    '{"say": "Checking disk usage on all minions.", "action": "run", "target": "*", "function": "disk.usage", "args": []}',
    'User: install htop on the minion',
    `{"say": "This installs the htop package on ${minion}.", "action": "run", "target": "${minion}", "function": "pkg.install", "args": ["htop"]}`,
    'User: try the webserver state without changing anything',
    `{"say": "A dry run of the webserver state on ${minion}.", "action": "apply", "target": "${minion}", "state": "webserver", "test": true}`,
    'User: what is a grain?',
    '{"say": "A grain is a fact a minion reports about itself, such as its operating system or IP address.", "action": "none"}',
  ].join('\n');
}

// Models that reason out loud put it between <think> tags; only the answer after it counts.
function stripThinking(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
}

// Pull the JSON object out of the model's answer, tolerating code fences and stray text.
function extractJson(text) {
  const clean = stripThinking(text).replace(/```(?:json)?/gi, '').trim();
  const attempts = [clean];
  const first = clean.indexOf('{');
  const last = clean.lastIndexOf('}');
  if (first !== -1 && last > first) attempts.push(clean.slice(first, last + 1));
  for (const attempt of attempts) {
    try {
      const value = JSON.parse(attempt);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch (err) {
      // try the next shape
    }
  }
  return null;
}

// Check what the model proposed and turn it into something the page can run.
function toAction(reply, profile) {
  const kind = String(reply.action || 'none').toLowerCase();
  if (kind === 'none') return { action: null, problem: '' };
  const target = typeof reply.target === 'string' && reply.target.trim() ? reply.target.trim() : '*';
  try {
    if (kind === 'run') {
      const fun = String(reply.function || '');
      const args = (Array.isArray(reply.args) ? reply.args : []).map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)));
      if (fun === 'state.apply' && args.length) {
        return toAction({ action: 'apply', target, state: args[0], test: args.some((arg) => /^test=true$/i.test(arg)) }, profile);
      }
      const built = salt.runCommand({ target, fun, args });
      return { action: { type: 'run', target, fun, args, command: built.command, readOnly: READ_ONLY.has(fun) }, problem: '' };
    }
    if (kind === 'apply') {
      const state = String(reply.state || '');
      const test = reply.test === true || /^true$/i.test(String(reply.test));
      const built = salt.applyCommand({ target, state, test });
      if (profile && profile.states.length && !profile.states.some((item) => item.name === state)) {
        return { action: null, problem: `The model asked for a state called "${state}", which is not in /srv/salt.` };
      }
      return { action: { type: 'apply', target, state, test, command: built.command, readOnly: test }, problem: '' };
    }
  } catch (err) {
    return { action: null, problem: 'The model proposed a command VRMachine cannot use: ' + err.message };
  }
  return { action: null, problem: `The model answered with an unknown action "${kind}".` };
}

async function chat(server, model, messages, maxTokens) {
  if (!server.reachable) throw fail(503, server.error);
  if (!model) throw fail(409, 'Lemonade has no models yet. Download a model in Lemonade, then try again.');
  let data;
  try {
    data = await requestJson(server.baseUrl + '/chat/completions', {
      timeoutMs: 180000,
      body: { model, messages, temperature: 0.1, max_tokens: maxTokens, stream: false },
    });
  } catch (err) {
    throw fail(502, `The model "${model}" did not answer: ${err.message}`);
  }
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  return String((choice && choice.message && choice.message.content) || '');
}

// When the request names state functions (for example "file.managed"), put their reference
// text from the state library in front of the model, so it can answer questions about them.
function stateNotes(config, prompt) {
  const lib = stateLibrary.load(config);
  let orchestration = '';
  if (knowledge.concerns('orchestration', prompt)) {
    const picked = knowledge.select('orchestration', prompt, { maxChars: 2200, maxSections: 2 });
    orchestration = '\n\nNotes on orchestration (answer questions about it with action "none"; orchestration files are written and run in the State Builder tab):\n' + picked.text;
  } else if (knowledge.concerns('beacons', prompt)) {
    const picked = knowledge.select('beacons', prompt, { maxChars: 2200, maxSections: 2 });
    orchestration = '\n\nNotes on beacons (answer questions about them with action "none"; beacon modules and beacon states are written in the State Builder tab, step 4):\n' + picked.text;
  }
  if (!lib) return orchestration;
  const named = [...new Set(String(prompt).toLowerCase().match(/[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*/g) || [])]
    .filter((name) => lib.functions[name]).slice(0, 3);
  const notes = [`\n\nState files are written in the State Builder tab. This minion offers ${Object.keys(lib.functions).length} state functions in ${Object.keys(lib.modules).length} modules.`];
  if (named.length) {
    notes.push('State functions the user named, as this minion documents them (answer questions about them with action "none"):');
    notes.push(named.map((name) => stateLibrary.card(lib, name, 500)).join('\n\n'));
  }
  return notes.join('\n') + orchestration;
}

// Turn a plain-language request into { say, action, problem, model }.
async function ask(config, body) {
  const prompt = String(body.prompt || '').trim();
  if (!prompt) throw fail(400, 'Type what you want to do.');
  if (prompt.length > 2000) throw fail(400, 'That request is too long.');
  const server = await discover(config);
  const model = pickModel(server.models, String(body.model || ''), config.llmModel);
  const profile = loadProfile(config);
  const history = (Array.isArray(body.history) ? body.history : []).slice(-6)
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string')
    .map((item) => ({ role: item.role, content: item.content.slice(0, 1500) }));
  const messages = [{ role: 'system', content: systemPrompt(profile, config) + stateNotes(config, prompt) }].concat(history, [{ role: 'user', content: prompt }]);
  const raw = await chat(server, model, messages, 900);
  const reply = extractJson(raw);
  if (!reply) {
    return { say: stripThinking(raw) || 'The model gave an empty answer.', action: null, problem: 'The model did not answer in the expected format, so nothing can be run.', model };
  }
  const checked = toAction(reply, profile);
  return { say: String(reply.say || '').trim(), action: checked.action, problem: checked.problem, model };
}

// Ask the model to put a command's output into plain words.
async function explain(config, body) {
  const server = await discover(config);
  const model = pickModel(server.models, String(body.model || ''), config.llmModel);
  const output = JSON.stringify(body.result === undefined ? null : body.result).slice(0, 5000);
  const messages = [
    { role: 'system', content: 'You explain the output of a Salt command to the user in one to three plain sentences. Use only what the output says. If it shows an error or a minion that did not answer, say so. Do not use JSON or code blocks.' },
    { role: 'user', content: `Request: ${String(body.question || '').slice(0, 1000)}\nCommand: ${String(body.command || '').slice(0, 500)}\nOutput (JSON, may be cut off): ${output}` },
  ];
  return { say: stripThinking(await chat(server, model, messages, 300)), model };
}

async function status(config) {
  const server = await discover(config);
  return {
    reachable: server.reachable,
    baseUrl: server.baseUrl,
    error: server.error,
    models: server.models,
    model: pickModel(server.models, '', config.llmModel),
    configured: config.llmModel || '',
    // llmModel names a model Lemonade does not have: say so, rather than fail on the first question
    configuredMissing: !!config.llmModel && server.reachable && !findModel(server.models, config.llmModel),
    profile: summarize(loadProfile(config)),
  };
}

module.exports = {
  status, learn, ask, explain, summarize, extractJson, toAction, pickModel, findModel, systemPrompt, READ_ONLY,
  discover, chat, stripThinking, loadProfile, stateNotes,
};
