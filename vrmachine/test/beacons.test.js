'use strict';
// Tests for beacon modules of your own (the CUSTOM entry in the State Builder's beacon step):
// the Python that is written from a recipe, the check, and saving and registering on the minions.
// The master is a small in-memory stand-in. The check of the Python itself is real: the command
// VRMachine would send to the master runs here in bash, with this machine's Python.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { createApp } = require('../server');
const builder = require('../lib/statebuilder');
const beacons = require('../lib/beaconmodule');
const knowledge = require('../lib/saltknowledge');
const stateAssistant = require('../lib/stateassistant');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-beacons-'));
const canRunPython = spawnSync('bash', ['-c', 'python3 --version'], { encoding: 'utf8' }).status === 0;
const skipPython = canRunPython ? false : 'needs bash and python3';

// ---- the generator -------------------------------------------------------------------------------
test('beacon names are safe file names and do not take a name Salt uses', () => {
  for (const good of ['site_down', 'web2', 'my_beacon_1']) assert.equal(beacons.checkName(good), good);
  for (const wrong of ['', 'a', 'Site', '1st', 'has-dash', 'has space', '../x', 'x'.repeat(41), 'café']) {
    assert.throws(() => beacons.checkName(wrong), { status: 400 }, wrong);
  }
  assert.throws(() => beacons.checkName('status'), /already has a beacon/);
  assert.throws(() => beacons.checkName('inotify'), /already has a beacon/);
  assert.throws(() => beacons.checkName('import'), /meaning of its own/);
  assert.throws(() => beacons.checkName('enabled'), /meaning of its own/);
  assert.equal(beacons.modulePath('site_down'), '/srv/salt/_beacons/site_down.py');
  assert.equal(beacons.nameFromPath('/srv/salt/_beacons/site_down.py'), 'site_down');
  assert.equal(beacons.nameFromPath('/srv/salt/_beacons/Site.py'), '');
  assert.equal(beacons.nameFromPath('/srv/salt/web/site_down.py'), '');
  assert.equal(beacons.eventTag('site_down'), 'salt/beacon/*/site_down/*');
  assert.equal(builder.checkPath('/srv/salt/_beacons/site_down.py', true).path, '/srv/salt/_beacons/site_down.py');
});

test('a recipe becomes a Python module with typed defaults and a line that says how it was made', () => {
  const text = beacons.renderModule({ name: 'site_down', recipe: 'command', settings: { command: 'systemctl is-active --quiet nginx', timeout: '5' } });
  assert.ok(text.startsWith('"""\nCustom Salt beacon "site_down".'));
  assert.match(text, /^__virtualname__ = "site_down"$/m);
  assert.match(text, /^DEFAULTS = \{\n {4}"command": "systemctl is-active --quiet nginx",\n {4}"timeout": 5,\n {4}"onchangeonly": True,\n\}$/m);
  for (const fun of ['def __virtual__():', 'def validate(config):', 'def beacon(config):', 'def _settings(config):']) assert.ok(text.includes('\n' + fun + '\n'), fun);
  assert.match(text, /salt\/beacon\/<minion id>\/site_down\/failed/);
  assert.match(text, /start_new_session=True/);
  assert.ok(text.endsWith('\n') && !text.includes('\r') && !text.includes('\t'));
  assert.deepEqual(beacons.parseMarker(text), { recipe: 'command', settings: { command: 'systemctl is-active --quiet nginx', timeout: 5, onchangeonly: true } });
  assert.deepEqual(beacons.inspect('site_down', text), { errors: [], warnings: [] });

  const port = beacons.renderModule({ name: 'web_port', recipe: 'port', settings: { port: '8080', onchangeonly: 'false' } });
  assert.match(port, /"host": "127\.0\.0\.1",\n {4}"port": 8080,\n {4}"timeout": 3,\n {4}"onchangeonly": False,/);
  const number = beacons.renderModule({ name: 'too_many', recipe: 'number', settings: { command: 'who | wc -l', limit: '2.5', direction: 'below' } });
  assert.match(number, /"direction": "below",\n {4}"limit": 2\.5,/);
  const blank = beacons.renderModule({ name: 'my_own', recipe: 'blank' });
  assert.match(blank, /Write your check here/);
  assert.deepEqual(beacons.parseMarker(blank), { recipe: 'blank', settings: {} });
  assert.equal(beacons.parseMarker('def beacon(config):\n    return []\n'), null);
  assert.equal(beacons.parseMarker('# VRMachine-beacon: {not json'), null);

  // Text typed into the form ends up inside a Python string, whatever it holds.
  const tricky = beacons.renderModule({ name: 'tricky', recipe: 'command', settings: { command: 'echo "a\\b" \'c\' """ # é' } });
  assert.ok(tricky.includes('"command": "echo \\"a\\\\b\\" \'c\' \\"\\"\\" # é",'));
});

test('values that make no sense are refused before any Python is written', () => {
  const bad = (recipe, settings, pattern) => assert.throws(() => beacons.renderModule({ name: 'x_beacon', recipe, settings }), pattern);
  bad('file', { path: 'relative/path' }, /full path/);
  bad('file', {}, /missing/);
  bad('command', { command: '' }, /missing/);
  bad('command', { command: 'line one\nline two' }, /one line/);
  bad('command', { command: 'ok', timeout: '90' }, /between 1 and 30/);
  bad('command', { command: 'ok', timeout: 'soon' }, /between 1 and 30/);
  bad('number', { command: 'echo 1', limit: 'many' }, /limit is a number/);
  bad('number', { command: 'echo 1', limit: '3', direction: 'sideways' }, /above or below/);
  bad('port', { port: '70000' }, /between 1 and 65535/);
  bad('port', { port: '80', host: 'bad host!' }, /not a host name/);
  bad('nothing', {}, /Pick what the beacon should watch/);
  assert.throws(() => beacons.renderModule({ name: 'status', recipe: 'blank' }), /already has a beacon/);
});

test('a first look at pasted Python finds what Salt would stumble over', () => {
  let found = beacons.inspect('mine', 'import os\n\nprint("hello")\n');
  assert.match(found.errors[0], /no beacon\(config\) function/);
  assert.match(found.warnings[0], /no validate\(config\) function/);
  found = beacons.inspect('mine', '__virtualname__ = "other"\n\ndef validate(config):\n    return True, ""\n\ndef beacon(config):\n    time.sleep(5)\n    while True:\n        pass\n');
  assert.match(found.errors[0], /calls itself "other"/);
  assert.equal(found.warnings.length, 2);
  assert.match(found.warnings.join(' '), /time\.sleep\(\) pauses the whole minion/);
  assert.throws(() => beacons.normalize('   \n'), /empty/);
  assert.throws(() => beacons.normalize('x'.repeat(101 * 1024)), /100 KB/);
  assert.throws(() => beacons.normalize('a\0b'), /text file/);
  assert.equal(beacons.normalize('def beacon(config):\r\n    return []'), 'def beacon(config):\n    return []\n');
});

test('the state for a beacon of your own fetches its module first, and no beacon is left without settings', () => {
  const text = builder.renderBeacon({ beacon: 'site_down', name: 'site_down', custom: true, settings: { interval: '10', raw: '- timeout: 5' } });
  assert.ok(text.endsWith([
    'beacon_site_down_module:', '  saltutil.sync_beacons:', '    - saltenv: base', '',
    'beacon_site_down:', '  beacon.present:', '    - name: site_down', '    - save: True', '    - timeout: 5', '    - interval: 10',
    '    - require:', '      - saltutil: beacon_site_down_module', '',
  ].join('\n')));
  assert.match(text, /\/srv\/salt\/_beacons\/site_down\.py/);
  // Salt 3008 cannot add a beacon with an empty list of settings (it waits a minute, then fails).
  assert.throws(() => builder.renderBeacon({ beacon: 'site_down', custom: true, settings: { raw: '' } }), /at least one setting/);
  assert.throws(() => builder.renderBeacon({ beacon: 'status', settings: {} }), /at least one setting/);
  assert.match(builder.renderBeacon({ beacon: 'status', settings: { interval: '30' } }), /- name: status\n {4}- save: True\n {4}- interval: 30\n$/);
});

test('the notes on beacon modules cover the subject and are chosen to fit the question', () => {
  const topic = knowledge.topicList().find((item) => item.id === 'beacons');
  assert.equal(topic.sections.length, 13);
  const full = knowledge.fullText('beacons');
  for (const fact of ['/srv/salt/_beacons/', 'saltutil.sync_beacons', 'fileserver.clear_file_list_cache', 'def validate(config):', 'LIST of one-key dictionaries',
    'salt/beacon/<minion id>/<beacon name>/', 'beacon.present', 'reactor.conf', '_beacon_name', 'no settings at all waits a minute']) assert.ok(full.includes(fact), fact);
  assert.ok(knowledge.concerns('beacons', 'how do I write my own beacon?'));
  assert.ok(!knowledge.concerns('beacons', 'install nginx on the minion'));
  assert.ok(!knowledge.concerns('orchestration', 'how do I write my own beacon?'));
  assert.deepEqual(knowledge.select('beacons', 'my beacon does not work', { maxChars: 4800, maxSections: 4 }).titles, ['When it does not work']);
  assert.ok(knowledge.select('beacons', 'how do I react to the event of my beacon?', { maxChars: 4800, maxSections: 4 }).titles.includes('Reacting to the beacon on the master'));
  const draft = knowledge.select('beacons', 'report when a file exists', { forDraft: true, maxChars: 5200 });
  for (const title of ['The functions Salt looks for in the module', 'How the settings arrive', 'Mistakes that are easy to make']) assert.ok(draft.titles.includes(title), title);
  assert.ok(draft.text.length <= 5400);
  // The example module in the notes is real Python that the first look accepts.
  const example = knowledge.TOPICS.beacons.sections.find((section) => section.id === 'example').text.join('\n');
  assert.deepEqual(beacons.inspect('nologin', example), { errors: [], warnings: [] });
});

test('the Event bus names the beacon and what it reported', () => {
  const events = require('../lib/events');
  let event = events.parseLine('salt/beacon/salt-minion/site_down/failed\t{"command": "x", "exit_code": 1, "id": "salt-minion", "_stamp": "2026-12-05T21:31:18.500281"}');
  assert.deepEqual([event.kind, event.direction, event.minion, event.summary], ['beacon', 'in', 'salt-minion', 'beacon site_down on salt-minion: failed']);
  event = events.parseLine('salt/beacon/web1/diskusage/\t{"diskusage": 91, "mount": "/"}');
  assert.deepEqual([event.minion, event.summary], ['web1', 'beacon diskusage on web1 reported']);
});

// ---- HTTP routes against a stand-in master ---------------------------------------------------------
function fakeMaster() {
  const master = {
    files: new Map(), commands: [], available: { 'salt-minion': ['diskusage', 'service', 'status'] }, silent: [], loads: true, why: '',
  };
  const quoted = (command) => [...command.matchAll(/'((?:[^']|'\\'')*)'/g)].map((match) => match[1].replace(/'\\''/g, "'"));
  const json = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const reply = (stdout, code) => ({ code: code || 0, stdout: stdout || '', stderr: '' });
  const answering = () => Object.keys(master.available).filter((name) => !master.silent.includes(name));

  master.run = async (target, command, options) => {
    master.commands.push(command);
    const input = options && options.input !== undefined ? options.input.toString() : '';
    if (command.startsWith('p=/opt/saltstack/salt/bin/python3; kind=salt;')) {    // the check: run it for real
      const done = spawnSync('bash', ['-c', command], { input, encoding: 'utf8' });
      return { code: done.status, stdout: done.stdout, stderr: done.stderr };
    }
    if (command.startsWith('p=/opt/saltstack/salt/bin/python3; [ -x "$p" ] || exit 3;')) {    // "why did it not load", asked on a minion
      return master.why ? json({ loaded: false, reason: master.why }) : reply('', 3);
    }
    if (command.startsWith('d=/srv/salt/_beacons;')) {    // list the modules
      const lines = [...master.files].filter(([file]) => file.startsWith('/srv/salt/_beacons/'))
        .map(([file, text]) => `F\t${file}\t${crypto.createHash('sha256').update(text).digest('hex')}\t${text.split('\n').find((line) => line.startsWith('# VRMachine-beacon: ')) || ''}`);
      return reply(lines.join('\n') + '\n');
    }
    if (command.startsWith('umask 022 && install -d -m 755') && command.includes('.vrm-new')) {    // save a file
      const names = quoted(command);
      master.files.set(names[names.length - 1], input);
      return reply();
    }
    if (command === 'salt-run fileserver.clear_file_list_cache') return reply('roots:\n    - base\n');
    if (command.includes("'saltutil.sync_beacons'")) {
      assert.match(command, /'\*' 'saltutil\.sync_beacons' 'saltenv=base'$/);
      const out = {};
      for (const name of answering()) {
        const fresh = [...master.files.keys()].filter((file) => file.startsWith('/srv/salt/_beacons/')).map((file) => 'beacons.' + beacons.nameFromPath(file));
        out[name] = fresh.filter((item) => !(master.synced || []).includes(item));
        if (master.loads) master.available[name] = [...new Set(master.available[name].concat(fresh.map((item) => item.slice(8))))].sort();
      }
      master.synced = [...master.files.keys()].map((file) => 'beacons.' + beacons.nameFromPath(file));
      return json(out);
    }
    if (command.includes("'beacons.list_available'")) return json(Object.fromEntries(answering().map((name) => [name, master.available[name]])));
    if (command.includes("'beacons.list'")) return json({ 'salt-minion': master.active || {} });
    if (command.includes("'cmd.run'")) return json({ 'salt-minion': 'made' });
    if (command.includes("'cmd.run_bg'")) return json({ 'salt-minion': { pid: 4242 } });
    return { code: 127, stdout: '', stderr: 'unexpected command: ' + command };
  };
  return master;
}

async function startApp(master, extra) {
  const config = Object.assign({
    masterVm: 'salt-master', minionVm: 'salt-minion', sshUser: 'demouser', sshPassword: 'test-only-password', rootPassword: '',
    uiPort: 0, sshPort: 22, llmBaseUrl: '', llmModel: '', keyPath: '', dataDir: fs.mkdtempSync(path.join(work, 'data-')),
  }, extra || {});
  const vms = ['salt-master', 'salt-minion', 'web2'].map((name, index) => ({ name, state: 'Running', ipv4: [`10.0.0.${index + 1}`], release: '' }));
  const app = createApp({ config, multipass: { ACTIONS: new Set(), list: async () => vms }, ssh: { run: master.run }, retryDelayMs: 0 });
  const port = await app.listen();
  const call = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: Object.assign({ 'X-VRM-Token': app.token }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  return { app, call, config };
}

test('a module is checked on the master without being run or saved', { skip: skipPython }, async (t) => {
  const master = fakeMaster();
  const { app, call } = await startApp(master);
  t.after(() => app.close());

  let reply = await call('/api/builder/render', { kind: 'beaconmodule', spec: { name: 'site_down', recipe: 'port', settings: { port: '80' } } });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.path, '/srv/salt/_beacons/site_down.py');
  assert.equal(reply.data.tag, 'salt/beacon/*/site_down/*');
  const source = reply.data.content;
  assert.equal((await call('/api/builder/render', { kind: 'beaconmodule', spec: { name: 'Bad Name', recipe: 'blank' } })).status, 400);

  reply = await call('/api/builder/beacon-module/check', { name: 'site_down', content: source });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.ok, reply.data.errors, reply.data.warnings], [true, [], []]);
  assert.ok(['__virtual__', 'validate', 'beacon'].every((fun) => reply.data.functions.includes(fun)));
  assert.match(reply.data.python, /^3\.\d+\.\d+/);

  reply = await call('/api/builder/beacon-module/check', { name: 'site_down', content: source.replace('def beacon(config):', 'def beacon(config:') });
  assert.equal(reply.data.ok, false);
  assert.match(reply.data.errors[0], /^Line \d+: /);

  // The Python holds an apostrophe and a line that would do harm: it is parsed, never run.
  const marker = path.join(work, 'must-not-exist');
  reply = await call('/api/builder/beacon-module/check', { name: 'quiet', content: `open('${marker}', 'w').close()\n\ndef beacon(config):\n    return ["it's fine"]\n` });
  assert.equal(reply.data.ok, true);
  assert.equal(reply.data.warnings.length, 1);
  assert.ok(!fs.existsSync(marker));

  assert.equal((await call('/api/builder/beacon-module/check', { name: 'status', content: source })).status, 400);
  assert.equal((await call('/api/builder/beacon-module/check', { name: 'site_down', content: '' })).status, 400);
  assert.equal(master.files.size, 0, 'a check saves nothing');
  assert.ok(!master.commands.some((command) => command.includes('sync_beacons')));
});

test('save and register: the file lands in _beacons, the master forgets its file list, the minions sync and are asked', { skip: skipPython }, async (t) => {
  const master = fakeMaster();
  const { app, call } = await startApp(master);
  t.after(() => app.close());
  const source = beacons.renderModule({ name: 'site_down', recipe: 'command', settings: { command: 'true' } });

  let reply = await call('/api/builder/beacon-module', { name: 'site_down', content: source.replace(/\n/g, '\r\n') });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.ok, reply.data.saved, reply.data.path, reply.data.tag], [true, true, '/srv/salt/_beacons/site_down.py', 'salt/beacon/*/site_down/*']);
  assert.equal(master.files.get('/srv/salt/_beacons/site_down.py'), source, 'saved with Unix line ends');
  assert.deepEqual(reply.data.minions, [{ name: 'salt-minion', answered: true, copied: true, available: true, note: 'got the new version and can run it' }]);
  const order = ['fileserver.clear_file_list_cache', "'saltutil.sync_beacons'"].map((part) => master.commands.findIndex((command) => command.includes(part)));
  const saved = master.commands.findIndex((command) => command.includes('.vrm-new'));
  assert.ok(saved !== -1 && saved < order[0] && order[0] < order[1], 'save, then clear the file list, then sync');
  assert.ok(reply.data.commands.includes('salt-run fileserver.clear_file_list_cache'));

  // The same version again: nothing to copy, still fine.
  reply = await call('/api/builder/beacon-module', { name: 'site_down', content: source });
  assert.equal(reply.data.minions[0].note, 'already had this version and can run it');

  reply = await call('/api/builder/beacons');
  assert.deepEqual(reply.data.custom.map((item) => [item.name, item.registered, item.recipe, item.settings]), [['site_down', true, 'command', ['command', 'timeout', 'onchangeonly']]]);
  assert.ok(reply.data.recipes.file && reply.data.recipes.command.fields.length === 3);
  assert.equal(reply.data.folder, '/srv/salt/_beacons');
});

test('mistakes stop the save, and a name the minions already know is refused', { skip: skipPython }, async (t) => {
  const master = fakeMaster();
  master.available['salt-minion'].push('fancy_extension');
  const { app, call } = await startApp(master);
  t.after(() => app.close());

  let reply = await call('/api/builder/beacon-module', { name: 'broken', content: 'def beacon(config)\n    return []\n' });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.saved, reply.data.ok, reply.data.minions], [false, false, []]);
  assert.match(reply.data.errors[0], /^Line 1: /);
  reply = await call('/api/builder/beacon-module', { name: 'no_function', content: 'x = 1\n' });
  assert.match(reply.data.errors[0], /no beacon\(config\) function/);
  assert.equal(master.files.size, 0);
  assert.ok(!master.commands.some((command) => command.includes('sync_beacons')));

  reply = await call('/api/builder/beacon-module', { name: 'fancy_extension', content: 'def beacon(config):\n    return []\n' });
  assert.equal(reply.status, 409);
  assert.match(reply.data.error, /already have a beacon called "fancy_extension"/);
  assert.equal(master.files.size, 0);
  assert.equal((await call('/api/builder/beacon-module', { name: 'service', content: 'def beacon(config):\n    return []\n' })).status, 400);
});

test('a minion that cannot load the module, or does not answer, is reported with the reason', { skip: skipPython }, async (t) => {
  const master = fakeMaster();
  master.loads = false;
  master.why = "ModuleNotFoundError: No module named 'requests_toolbelt'";
  master.available.web2 = ['diskusage', 'service', 'status'];
  master.silent = ['web2'];
  const { app, call, config } = await startApp(master);
  t.after(() => app.close());
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(path.join(config.dataDir, 'minions.json'), JSON.stringify({ minions: [{ name: 'web2', release: '24.04', createdAt: '2026-12-05T10:00:00.000Z' }] }));

  const reply = await call('/api/builder/beacon-module', { name: 'needs_lib', content: 'import requests_toolbelt\n\n\ndef validate(config):\n    return True, ""\n\n\ndef beacon(config):\n    return []\n' });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.saved, reply.data.ok], [true, false]);
  const [first, second] = reply.data.minions;
  assert.deepEqual([first.name, first.answered, first.copied, first.available], ['salt-minion', true, true, false]);
  assert.equal(first.note, "has the file but did not load it: ModuleNotFoundError: No module named 'requests_toolbelt'");
  assert.deepEqual([second.name, second.answered, second.available, second.note], ['web2', false, false, 'did not answer']);
  assert.equal(master.commands.filter((command) => command.includes("'beacons.list_available'")).length, 3, 'asked before, after, and once more after a pause');
});

function fakeModel(answer) {
  const seen = { bodies: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/models') return res.end(JSON.stringify({ data: [{ id: 'Qwen3-4B-GGUF' }] }));
      seen.bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.end(JSON.stringify({ choices: [{ message: { content: answer.text } }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/api/v1` })));
}

test('the model drafts a beacon module from a skeleton and the notes, and its draft gets a first look', async (t) => {
  const master = fakeMaster();
  const answer = { text: 'Reports when /etc/nologin appears.\n```python\nimport os\n\n__virtualname__ = "nologin_watch"\n_last = {}\n\ndef validate(config):\n    return True, "ok"\n\ndef beacon(config):\n    return []\n```' };
  const model = await fakeModel(answer);
  const { app, call } = await startApp(master, { llmBaseUrl: model.url });
  t.after(() => { app.close(); model.server.close(); });

  let reply = await call('/api/builder/draft', { kind: 'beaconmodule', name: 'nologin_watch', prompt: 'report when the file /etc/nologin appears' });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.name, 'nologin_watch');
  assert.ok(reply.data.content.startsWith('import os\n'));
  assert.deepEqual(reply.data.warnings, []);
  assert.ok(reply.data.shown.includes('Beacon modules of your own: The functions Salt looks for in the module'));
  const system = model.seen.bodies[0].messages[0].content;
  assert.match(system, /Task: write one custom beacon module \(a Python file\)/);
  assert.match(system, /Skeleton:\nimport logging/);
  assert.match(system, /__virtualname__ = "nologin_watch"/);
  assert.match(system, /Reference notes on beacon modules:\n## The functions Salt looks for in the module/);
  assert.match(system, /The file will be \/srv\/salt\/_beacons\/nologin_watch\.py/);
  assert.ok(!system.includes('How Salt state files (SLS) work'), 'the YAML primer is not sent for a Python file');
  assert.equal(model.seen.bodies[0].max_tokens, 2200);

  // A draft that would not work is flagged before it is registered.
  answer.text = 'Here.\n```python\n__virtualname__ = "something_else"\n\ndef check(config):\n    return []\n```';
  reply = await call('/api/builder/draft', { kind: 'beaconmodule', name: 'nologin_watch', prompt: 'report when the file /etc/nologin appears' });
  assert.match(reply.data.warnings.join(' | '), /no beacon\(config\) function.*calls itself "something_else"/);
  assert.equal((await call('/api/builder/draft', { kind: 'beaconmodule', name: 'Not Valid', prompt: 'x' })).status, 400);
  assert.equal((await call('/api/builder/draft', { kind: 'beaconmodule', name: 'status', prompt: 'x' })).status, 400);

  // Questions about beacons are answered from the notes.
  answer.text = 'It is a list of one-key dictionaries.';
  reply = await call('/api/builder/explain', { question: 'in what form does my beacon get its config settings?' });
  assert.equal(reply.data.say, answer.text);
  assert.ok(reply.data.shown.includes('Beacon modules of your own: How the settings arrive'));
  assert.match(model.seen.bodies[2].messages[0].content, /Reference notes on beacons and beacon modules:/);

  reply = await call('/api/builder/knowledge');
  assert.deepEqual(reply.data.topics.map((topic) => topic.id), ['orchestration', 'beacons']);
  assert.ok(reply.data.topics[1].text.length > 8000);
  assert.match(stateAssistant.moduleSkeleton('abc_def'), /^import logging\n[\s\S]*def beacon\(config\):[\s\S]*return events\n$/);
});

// ---- the beacon that comes with VRMachine: anomaly_watch ---------------------------------------------
test('the ready-made anomaly_watch beacon is described as its Python really is', { skip: skipPython }, () => {
  const [pack] = beacons.bundledList();
  assert.equal(pack.name, 'anomaly_watch');
  assert.equal(pack.path, '/srv/salt/_beacons/anomaly_watch.py');
  assert.equal(pack.tag, 'salt/beacon/*/anomaly_watch/*');
  assert.equal(beacons.checkName(pack.name), pack.name);
  assert.ok(beacons.isBundled('anomaly_watch') && !beacons.isBundled('site_down') && !beacons.isBundled('constructor'));
  const source = beacons.bundledSource('anomaly_watch');
  assert.ok(!source.includes('\r') && source.endsWith('\n') && Buffer.byteLength(source) < beacons.MAX_SOURCE);
  assert.equal(pack.sha, crypto.createHash('sha256').update(source).digest('hex'));
  assert.deepEqual(beacons.inspect('anomaly_watch', source), { errors: [], warnings: [] });
  assert.throws(() => beacons.bundledSource('nothing_here'), { status: 404 });

  // The form in the page starts with the module's own defaults, so the two must say the same.
  const script = 'import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location("m", sys.argv[1])\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nprint(json.dumps({"defaults": m.DEFAULTS, "checks": list(m.CHECKS), "name": m.__virtualname__}))';
  const done = spawnSync('python3', ['-c', script, path.join(__dirname, '..', 'beacons', 'anomaly_watch.py')], { encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
  const real = JSON.parse(done.stdout);
  assert.equal(real.name, 'anomaly_watch');
  assert.deepEqual(pack.defaults, real.defaults);
  assert.deepEqual(pack.checks.map(([id]) => id), real.checks);
  for (const [tag] of pack.events) assert.ok(source.includes(`salt/beacon/<minion id>/anomaly_watch/${tag} `), tag);
});

test('the form of anomaly_watch becomes a beacon state that fetches the module first', () => {
  const settings = {
    interval: '15', checks: ['connections', 'logins', 'browsing', 'scripts'], known_users: 'demouser, root', allow_root_login: true, work_hours: '07:00 - 19:00',
    watch_dirs: '/root\n/home/*/.ssh\n/root', script_dirs: '/tmp', allowed_ports: '443 22, 4505 4506 22',
  };
  const text = builder.renderBeacon({ beacon: 'anomaly_watch', name: 'anomaly_watch', settings });
  assert.ok(text.endsWith([
    'beacon_anomaly_watch_module:', '  saltutil.sync_beacons:', '    - saltenv: base', '',
    'beacon_anomaly_watch:', '  beacon.present:', '    - name: anomaly_watch', '    - save: True',
    '    - checks:', '      - logins', '      - browsing', '      - scripts', '      - connections',
    '    - known_users:', '      - demouser', '      - root', '    - allow_root_login: True', "    - work_hours: '07:00-19:00'",
    '    - watch_dirs:', '      - /root', "      - '/home/*/.ssh'", '    - script_dirs:', '      - /tmp',
    '    - allowed_ports:', '      - 22', '      - 443', '      - 4505', '      - 4506', '    - interval: 15',
    '    - require:', '      - saltutil: beacon_anomaly_watch_module', '',
  ].join('\n')));
  assert.match(text, /which comes with VRMachine/);
  // Only what belongs to the ticked checks is written.
  const small = builder.renderBeacon({ beacon: 'anomaly_watch', settings: { interval: '30', checks: ['scripts'], script_dirs: '/tmp\n/dev/shm', watch_dirs: '', allowed_ports: 'x' } });
  assert.match(small, /- checks:\n {6}- scripts\n {4}- script_dirs:\n {6}- \/tmp\n {6}- \/dev\/shm\n {4}- interval: 30\n/);
  assert.match(builder.renderBeacon({ beacon: 'anomaly_watch', settings: { interval: '30', checks: ['connections'], allowed_ports: '' } }), /- allowed_ports: \[\]\n/);
  const bad = (change, pattern) => assert.throws(() => builder.renderBeacon({ beacon: 'anomaly_watch', settings: Object.assign({}, settings, change) }), pattern);
  bad({ checks: [] }, /at least one thing/);
  bad({ checks: ['weather'] }, /at least one thing/);
  bad({ known_users: 'demo user; rm' }, /not a user name/);
  bad({ work_hours: '9 to 5' }, /working hours/);
  bad({ work_hours: '08:00-08:00' }, /working hours/);
  bad({ watch_dirs: 'root' }, /not a folder/);
  bad({ watch_dirs: '/root; rm -rf /' }, /not a folder/);
  bad({ watch_dirs: '' }, /at least one folder/);
  bad({ script_dirs: '' }, /at least one folder/);
  bad({ allowed_ports: '80 http' }, /not a port number/);
  bad({ interval: 'often' }, /interval/);
});

test('the Event bus shows what anomaly_watch found in one line', () => {
  const events = require('../lib/events');
  const event = events.parseLine('salt/beacon/salt-minion/anomaly_watch/login\t{"severity": "high", "summary": "root logged in from 203.0.113.9: root logged in directly", "id": "salt-minion"}');
  assert.equal(event.summary, 'anomaly_watch (high): root logged in from 203.0.113.9: root logged in directly');
  assert.deepEqual([event.kind, event.direction, event.minion], ['beacon', 'in', 'salt-minion']);
  assert.equal(events.parseLine('salt/beacon/salt-minion/anomaly_watch/script\t{"summary": 42}').summary, 'beacon anomaly_watch on salt-minion: script');
  assert.equal(events.parseLine('salt/beacon/salt-minion/mine/x\t{"summary": "something happened", "severity": "<b>"}').summary, 'mine: something happened');
});

test('anomaly_watch is offered in the beacon list, installed with one call, and tested harmlessly', { skip: skipPython }, async (t) => {
  const master = fakeMaster();
  const { app, call } = await startApp(master);
  t.after(() => app.close());

  let reply = await call('/api/builder/beacons');
  assert.deepEqual(reply.data.bundled.map((item) => [item.name, item.installed, item.current, item.registered, item.active]), [['anomaly_watch', false, false, false, false]]);
  assert.equal(reply.data.bundled[0].checks.length, 4);
  assert.deepEqual(reply.data.bundled[0].defaults.watch_dirs, ['/root', '/home/*/.ssh', '/etc/ssl/private']);

  reply = await call('/api/builder/beacon-module/source?name=anomaly_watch');
  assert.equal(reply.status, 200);
  assert.equal(reply.data.path, '/srv/salt/_beacons/anomaly_watch.py');
  assert.equal(reply.data.content, beacons.bundledSource('anomaly_watch'));
  assert.equal((await call('/api/builder/beacon-module/source?name=site_down')).status, 404);
  assert.equal((await call('/api/builder/beacon-module/install', { name: 'site_down' })).status, 404);
  assert.equal(master.files.size, 0);

  reply = await call('/api/builder/beacon-module/install', { name: 'anomaly_watch' });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.saved, reply.data.ok, reply.data.errors, reply.data.warnings], [true, true, [], []]);
  assert.equal(master.files.get('/srv/salt/_beacons/anomaly_watch.py'), beacons.bundledSource('anomaly_watch'));
  assert.ok(reply.data.commands.includes('salt-run fileserver.clear_file_list_cache'));

  reply = await call('/api/builder/beacons');
  assert.deepEqual(reply.data.bundled.map((item) => [item.installed, item.current, item.registered, item.active]), [[true, true, true, false]]);
  assert.deepEqual(reply.data.custom, [], 'it is not listed a second time as a module of your own');
  master.files.set('/srv/salt/_beacons/anomaly_watch.py', beacons.bundledSource('anomaly_watch') + '# changed on the master\n');
  reply = await call('/api/builder/beacons');
  assert.deepEqual([reply.data.bundled[0].installed, reply.data.bundled[0].current], [true, false]);

  // The test needs the beacon switched on; then it lists /root, drops a marked script and tries a dead address.
  reply = await call('/api/builder/beacon-module/selftest', { name: 'anomaly_watch', minion: 'salt-minion' });
  assert.equal(reply.status, 409);
  assert.match(reply.data.error, /not switched on/);
  master.active = { anomaly_watch: [{ checks: ['logins'] }, { interval: 45 }] };
  reply = await call('/api/builder/beacons');
  assert.equal(reply.data.bundled[0].active, true);
  reply = await call('/api/builder/beacon-module/selftest', { name: 'anomaly_watch', minion: 'salt-minion' });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.minion, reply.data.interval, reply.data.seconds], ['salt-minion', 45, 100]);
  assert.match(reply.data.file, /^\/tmp\/vrmachine-anomaly-test-[0-9a-f]{6}\.sh$/);    // a new name for every test
  const testFile = reply.data.file;
  const made = master.commands.find((command) => command.includes("'cmd.run'"));
  assert.ok(made.includes('rm -f /tmp/vrmachine-anomaly-test*.sh; ls /root') && made.includes(`> ${testFile}; chmod 755 ${testFile}`), made);
  assert.match(made, /ls \/root > \/dev\/null/);
  assert.match(made, /A harmless test file made by VRMachine/);
  assert.match(made, /'python_shell=True'$/);
  const later = master.commands.find((command) => command.includes("'cmd.run_bg'"));
  assert.match(later, /timeout 100 bash -c .*\/dev\/tcp\/203\.0\.113\.10\/4444.*sleep 100; rm -f \/tmp\/vrmachine-anomaly-test-[0-9a-f]{6}\.sh\)/);
  assert.ok(later.includes(`rm -f ${testFile})`), later);
  assert.equal((await call('/api/builder/beacon-module/selftest', { name: 'service', minion: 'salt-minion' })).status, 400);
  // a minion name that is not one of the lab's falls back to the lab's minion, never to an arbitrary target
  reply = await call('/api/builder/beacon-module/selftest', { name: 'anomaly_watch', minion: '*' });
  assert.equal(reply.data.minion, 'salt-minion');
});
