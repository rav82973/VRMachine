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
};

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

function draftPrompt(kind, lib, shown, context) {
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
  if (context.length) parts.push('', 'About this formula:', context.join('\n'));
  return parts.filter((part) => part !== '').join('\n');
}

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
  const formula = String(body.formula || '');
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
  const messages = [{ role: 'system', content: draftPrompt(kind, lib, shown, context) }];
  messages.push({
    role: 'user',
    content: (current ? `The file as it is now:\n\`\`\`\n${current.slice(0, 4000)}\n\`\`\`\nChange or extend it as follows, and return the complete new file.\n\n` : '') + prompt + assistant.noThink(model),
  });
  const raw = await assistant.chat(server, model, messages, 1500);
  const parsed = parseDraft(raw);
  const warnings = [];
  if (!parsed.content) warnings.push('The model did not return a file. Its answer is shown as it came.');
  if (parsed.cutOff) warnings.push('The answer was cut off, so the file may be incomplete.');
  if (!lib && kind === 'state') warnings.push('The state library is not loaded, so the model had no reference text. Load it from the minion for better drafts.');
  const unknown = parsed.content && kind !== 'map' ? library.unknownFunctions(lib, parsed.content) : [];
  if (unknown.length) warnings.push(`It uses ${unknown.join(', ')}, which this minion does not have. Replace ${unknown.length > 1 ? 'them' : 'it'} before saving.`);
  return { say: parsed.say, content: parsed.content, shown, warnings, model };
}

// Answer a question about states in plain words, with the fitting reference text in front of the model.
async function explain(config, body) {
  const question = String(body.question || '').trim();
  if (!question) throw fail(400, 'Type a question.');
  if (question.length > 2000) throw fail(400, 'That question is too long.');
  const lib = library.load(config);
  const server = await assistant.discover(config);
  const model = assistant.pickModel(server.models, String(body.model || ''), config.llmModel);
  const shown = library.search(lib, question, 5);
  const system = [
    'You explain Salt states to someone who is learning them. Answer in plain words, in at most eight sentences, and show one short example when it helps.',
    'Rely on the reference below for function names and arguments. If the reference does not cover the question, say what you are unsure about.',
    '',
    PRIMER,
    shown.length ? '\nReference from this minion:\n' + reference(lib, shown, 900) : '',
  ].join('\n');
  const answer = await assistant.chat(server, model, [{ role: 'system', content: system }, { role: 'user', content: question + assistant.noThink(model) }], 700);
  return { say: assistant.stripThinking(answer), shown, model, libraryLoaded: !!lib };
}

module.exports = { draft, explain, parseDraft, draftPrompt, PRIMER, KINDS };
