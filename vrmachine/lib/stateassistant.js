'use strict';
// Lets the local language model (a Qwen model served by Lemonade) help in the State Builder.
//
// "Teaching" the model works like handing it a manual. The model is not retrained. A short
// primer on how Salt files are written goes in front of every request, together with the
// reference text of the state functions that fit the request. That text comes from the state
// library, which was read from the minion itself, so it matches the installed Salt version.
// A small model can only read a few pages at a time, so VRMachine picks the pages.

const assistant = require('./assistant');
const library = require('./statelibrary');
const knowledge = require('./saltknowledge');
const beaconModule = require('./beaconmodule');

const PRIMER = [
  'How Salt state files (SLS) work:',
  '- A state file is YAML. Each state is a block: an ID (unique within the file), then "module.function:", then a list of arguments.',
  '    web_package:',
  '      pkg.installed:',
  '        - name: nginx',
  '- Every argument is a list item "- key: value". Write booleans as True or False. Quote file modes: \'0644\'.',
  '- Dependencies are arguments too, called requisites. They name another state as "<module>: <ID>":',
  '    - require:            run only after that state succeeded',
  '      - pkg: web_package',
  '    - watch:              like require, and also react when that state changed something (service.running restarts the service)',
  '      - file: web_index',
  '    - onchanges:          run only when that state changed something',
  '    - unless: <command>   skip this state when the shell command succeeds;  - onlyif: <command>  run it only when the command succeeds',
  '- Files kept on the master under /srv/salt are addressed as salt://<path below /srv/salt>, for example salt://web/files/index.html.',
  '  file.managed with "- source: salt://..." copies such a file to the minion. Add "- template: jinja" when the source file contains Jinja.',
  '- Jinja is filled in before the YAML is read: {{ grains[\'os_family\'] }}, {{ pillar.get(\'key\', \'default\') }}, {% if ... %} ... {% endif %}.',
  '- Values that differ per operating system live in map.jinja. Import it on the first line of the state file and use its values:',
  '    {% from "web/map.jinja" import web with context %}',
  '    ... - name: {{ web.package }}',
  '- Use only functions and arguments that appear in the reference below. Never invent an argument.',
].join('\n');

const KINDS = {
  state: {
    label: 'state file',
    rules: [
      'Write one complete Salt state file.',
      'Give every state a short, unique ID in lower case with underscores.',
      'Add requisites so the states run in a sensible order (for example a service that watches its configuration file).',
    ],
  },
  map: {
    label: 'map.jinja',
    rules: [
      'Write one map.jinja file in exactly this shape, with one entry per operating system family (the os_family grain: Debian, RedHat, Suse, Arch ...):',
      '{% set NAME = salt[\'grains.filter_by\']({',
      '    "Debian": {"package": "nginx", "service": "nginx"},',
      '    "RedHat": {"package": "nginx", "service": "nginx"}',
      '}, grain=\'os_family\', merge=salt[\'pillar.get\'](\'NAME:lookup\'), default=\'Debian\') %}',
      'Use the same keys for every family. Values are plain text in double quotes.',
    ],
  },
  reactor: {
    label: 'reactor file',
    rules: [
      'Write one Salt reactor file. The master runs it when a matching event arrives. Jinja sees "tag" (the event tag) and "data" (the event); data[\'id\'] is the minion that sent it.',
      'A reactor file holds one block: an ID, then one of',
      '  local.<module.function>:   run an execution function on minions; needs "- tgt:" and takes "- args:" as a list of "- name: value"',
      '  runner.<module.function>:  run a runner on the master; takes "- args:"',
      '  wheel.<module.function>:   key management on the master; takes "- args:"',
      'Example:',
      '  apply_web:',
      '    local.state.apply:',
      '      - tgt: {{ data[\'id\'] }}',
      '      - args:',
      '        - mods: web',
      'Reactor files cannot use requisites, onlyif or unless. Keep it to one reaction.',
    ],
  },
  orchestrate: {
    label: 'orchestration file',
    rules: [
      'Write one complete Salt orchestration file. It runs on the master and tells minions what to do, step by step.',
      'Every step is a block: an ID in lower case with underscores, then one of salt.state, salt.function, salt.runner, salt.wheel or salt.wait_for_event, then its arguments.',
      'Use only the minions and the state names listed under "About this lab". Link the steps with "- require:" and "- salt: <ID>" so a failure stops what depends on it.',
      'Do not put ordinary state functions such as pkg.installed in this file.',
    ],
  },
  beacon: {
    label: 'beacon state',
    rules: [
      'Write one Salt state file that switches a beacon on with the beacon.present state. The ID is free; "- name:" is the beacon; "- save: True" keeps it after a restart; the beacon\'s own settings follow as further list items.',
      'Examples of settings: service: "- services:" with one key per service; diskusage: "- /: 90%"; memusage: "- percent: 80%"; inotify: "- files:" with a path and a "mask" list, plus "- disable_during_state_run: True".',
      'Example:',
      '  beacon_web_service:',
      '    beacon.present:',
      '      - name: service',
      '      - save: True',
      '      - services:',
      '          nginx:',
      '            onchangeonly: True',
      '      - interval: 30',
    ],
  },
  beaconmodule: {
    label: 'custom beacon module (a Python file)',
    rules: [
      'Write one complete Python file: a custom Salt beacon module. A minion loads it and calls beacon(config) at every check. The file is Python, not YAML.',
      'Start from the skeleton below. Keep every function and its name. Put the values the check needs in DEFAULTS, check them in validate(), and write the check in beacon().',
      'beacon(config) returns a list of dictionaries: one per event, each with a short "tag" such as "found" or "gone". Return [] when there is nothing to report.',
      'Report only a change: remember what the last check found in _last and compare. At the first check, remember and return [].',
      'Use only the Python standard library, imported at the top of the file. No print, no time.sleep, no endless loop. A command gets a timeout of a few seconds.',
    ],
  },
};

// What the model starts from when it drafts a beacon module: the empty module, without its long introduction.
function moduleSkeleton(name) {
  return beaconModule.renderModule({ name, recipe: 'blank', settings: {} })
    .replace(/^"""[\s\S]*?"""\n/, '').replace(/^# VRMachine-beacon: .*\n/m, '').replace(/^\n+/, '');
}

function fail(status, message) {
  const failure = new Error(message);
  failure.status = status;
  return failure;
}

function reference(lib, names, docLimit) {
  return names.map((name) => library.card(lib, name, docLimit)).filter(Boolean).join('\n\n');
}

// Take the model's answer apart: the explanation, and the file inside the first code block.
function parseDraft(raw) {
  const text = assistant.stripThinking(raw);
  const fence = /```[A-Za-z0-9_+-]*[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?```/.exec(text);
  if (!fence) {
    const open = /```[A-Za-z0-9_+-]*[ \t]*\r?\n([\s\S]+)$/.exec(text);    // the answer was cut off before the closing fence
    if (!open) return { say: text.trim(), content: '' };
    return { say: text.slice(0, open.index).trim(), content: open[1].replace(/\s+$/, '') + '\n', cutOff: true };
  }
  const say = (text.slice(0, fence.index) + ' ' + text.slice(fence.index + fence[0].length)).replace(/\s+/g, ' ').trim();
  return { say, content: fence[1].replace(/\s+$/, '') + '\n' };
}

function draftPrompt(kind, lib, shown, context, notes, extra) {
  const more = extra || {};
  const parts = [
    `You write Salt files for a small lab (Salt ${lib ? lib.saltVersion : 'version unknown'}; the minion runs Ubuntu).`,
    `Task: write one ${KINDS[kind].label}.`,
    '',
    'Answer in exactly this form: first one or two short sentences that say what the file does, then the complete file inside one code block (three backticks). No other code blocks.',
    '',
    kind === 'state' || kind === 'beacon' ? PRIMER : '',
    KINDS[kind].rules.join('\n'),
  ];
  if (shown.length) parts.push('', 'Reference: the state functions that fit this request, as this minion documents them:', reference(lib, shown, 600));
  if (more.skeleton) parts.push('', 'Skeleton:', more.skeleton);
  if (notes) parts.push('', more.notesTitle || 'Reference notes on orchestration:', notes);
  if (context.length) parts.push('', kind === 'orchestrate' ? 'About this lab:' : kind === 'beaconmodule' ? 'About this beacon:' : 'About this formula:', context.join('\n'));
  return parts.filter((part) => part !== '').join('\n');
}

const ORCHESTRATION_STEPS = ['salt.state', 'salt.function', 'salt.runner', 'salt.wheel', 'salt.wait_for_event', 'salt.parallel_runners'];

// Ask the model for a draft. Nothing is saved: the page shows the text for review.
async function draft(config, body) {
  const kind = String(body.kind || 'state');
  if (!KINDS[kind]) throw fail(400, 'Unknown kind of file.');
  const prompt = String(body.prompt || '').trim();
  if (!prompt) throw fail(400, 'Describe what the file should do.');
  if (prompt.length > 3000) throw fail(400, 'That description is too long.');
  const lib = library.load(config);
  const server = await assistant.discover(config);
  const model = assistant.pickModel(server.models, String(body.model || ''), config.llmModel);

  const shown = kind === 'state' ? library.search(lib, prompt, 8) : (kind === 'beacon' && lib && lib.functions['beacon.present'] ? ['beacon.present'] : []);
  const context = [];
  const topic = kind === 'orchestrate' ? 'orchestration' : kind === 'beaconmodule' ? 'beacons' : '';
  const picked = topic ? knowledge.select(topic, prompt, { forDraft: true, maxChars: kind === 'orchestrate' ? 6400 : 5200 }) : { titles: [], text: '' };
  const extra = {};
  let moduleName = '';
  if (kind === 'beaconmodule') {
    moduleName = beaconModule.checkName(body.name);
    extra.skeleton = moduleSkeleton(moduleName);
    extra.notesTitle = 'Reference notes on beacon modules:';
    context.push(`The beacon is called "${moduleName}". The file will be /srv/salt/_beacons/${moduleName}.py. Keep __virtualname__ = "${moduleName}".`);
  }
  if (kind === 'orchestrate') {
    const names = (list) => (Array.isArray(list) ? list : []).filter((item) => typeof item === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(item)).slice(0, 40);
    const minionNames = names(body.minions);
    const stateNames = names(body.states).filter((item) => !item.startsWith('orch.') && item !== 'top');
    if (minionNames.length) context.push('Minions: ' + minionNames.join(', '));
    if (stateNames.length) context.push('State files that exist (use these names with "- sls:"): ' + stateNames.join(', '));
  }
  const formula = kind === 'orchestrate' || kind === 'beaconmodule' ? '' : String(body.formula || '');
  if (formula && /^[a-z][a-z0-9_]*$/.test(formula)) {
    context.push(`The formula is called "${formula}"; its files live in /srv/salt/${formula}/ (salt://${formula}/...).`);
    const files = (Array.isArray(body.files) ? body.files : []).filter((item) => typeof item === 'string' && item.startsWith('salt://')).slice(0, 30);
    if (files.length) context.push('Source files that already exist: ' + files.join(', '));
    if (body.mapVariable && /^\w+$/.test(String(body.mapVariable))) {
      context.push(`It has a map.jinja. Import it with {% from "${formula}/map.jinja" import ${body.mapVariable} with context %} and use {{ ${body.mapVariable}.<key> }}.` +
        (Array.isArray(body.mapKeys) && body.mapKeys.length ? ` Keys: ${body.mapKeys.filter((key) => /^\w+$/.test(String(key))).join(', ')}.` : ''));
    }
  }
  const current = String(body.current || '').trim();
  const messages = [{ role: 'system', content: draftPrompt(kind, lib, shown, context, picked.text, extra) }];
  messages.push({
    role: 'user',
    content: (current ? `The file as it is now:\n\`\`\`\n${current.slice(0, 4000)}\n\`\`\`\nChange or extend it as follows, and return the complete new file.\n\n` : '') + prompt + assistant.noThink(model),
  });
  const raw = await assistant.chat(server, model, messages, kind === 'beaconmodule' ? 2200 : 1500);
  const parsed = parseDraft(raw);
  const warnings = [];
  if (!parsed.content) warnings.push('The model did not return a file. Its answer is shown as it came.');
  if (parsed.cutOff) warnings.push('The answer was cut off, so the file may be incomplete.');
  if (!lib && kind === 'state') warnings.push('The state library is not loaded, so the model had no reference text. Load it from the minion for better drafts.');
  if (kind === 'orchestrate' && parsed.content) {
    const used = [...new Set([...parsed.content.matchAll(/^\s{2,}([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\s*:/gim)].map((match) => match[1]))];
    const made = used.filter((name) => name.startsWith('salt.') && !ORCHESTRATION_STEPS.includes(name));
    const local = used.filter((name) => !name.startsWith('salt.'));
    if (made.length) warnings.push(`It uses ${made.join(', ')}, which Salt does not have. The steps are ${ORCHESTRATION_STEPS.slice(0, 5).join(', ')}.`);
    if (local.length) warnings.push(`It uses ${local.join(', ')} directly. In an orchestration file that would run on the master itself. Put it in a state file and call that with salt.state.`);
    if (!used.length) warnings.push('No salt.* step was found in the draft.');
  } else if (kind === 'beaconmodule') {
    if (parsed.content) {    // a first look at the Python; "Check" in the editor asks Python on the master
      const found = beaconModule.inspect(moduleName, parsed.content);
      warnings.push(...found.errors, ...found.warnings);
      if (!/^__virtualname__\s*=/m.test(parsed.content)) warnings.push(`The draft does not set __virtualname__. Add:  __virtualname__ = "${moduleName}"`);
    }
  } else {
    const unknown = parsed.content && kind !== 'map' ? library.unknownFunctions(lib, parsed.content) : [];
    if (unknown.length) warnings.push(`It uses ${unknown.join(', ')}, which this minion does not have. Replace ${unknown.length > 1 ? 'them' : 'it'} before saving.`);
  }
  const topicTitle = topic ? knowledge.TOPICS[topic].title : '';
  return { say: parsed.say, content: parsed.content, shown: shown.concat(picked.titles.map((title) => `${topicTitle}: ${title}`)), warnings, model, name: moduleName };
}

// Answer a question about states in plain words, with the fitting reference text in front of the model.
async function explain(config, body) {
  const question = String(body.question || '').trim();
  if (!question) throw fail(400, 'Type a question.');
  if (question.length > 2000) throw fail(400, 'That question is too long.');
  const lib = library.load(config);
  const server = await assistant.discover(config);
  const model = assistant.pickModel(server.models, String(body.model || ''), config.llmModel);
  // A subject with written notes (orchestration, beacon modules) is answered from those notes.
  const topic = ['orchestration', 'beacons'].find((id) => knowledge.concerns(id, question)) || '';
  const picked = topic ? knowledge.select(topic, question, { maxChars: 4800, maxSections: 4 }) : { titles: [], text: '' };
  const topicTitle = topic ? knowledge.TOPICS[topic].title : '';
  const shown = topic ? [] : library.search(lib, question, 5);
  const system = [
    'You explain Salt to someone who is learning it. Answer in plain words, in at most ten sentences, and show one short example when it helps.',
    'Rely on the reference below for function names and arguments. If the reference does not cover the question, say what you are unsure about.',
    '',
    topic ? `Reference notes on ${topic === 'orchestration' ? 'orchestration' : 'beacons and beacon modules'}:\n` + picked.text : PRIMER,
    shown.length ? '\nReference from this minion:\n' + reference(lib, shown, 900) : '',
  ].join('\n');
  const answer = await assistant.chat(server, model, [{ role: 'system', content: system }, { role: 'user', content: question + assistant.noThink(model) }], 800);
  return { say: assistant.stripThinking(answer), shown: shown.concat(picked.titles.map((title) => `${topicTitle}: ${title}`)), model, libraryLoaded: !!lib };
}

module.exports = { draft, explain, parseDraft, draftPrompt, moduleSkeleton, PRIMER, KINDS, ORCHESTRATION_STEPS };
