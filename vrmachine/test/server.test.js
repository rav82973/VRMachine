'use strict';
// Tests for the VRMachine server. They use a fake multipass command and an
// in-process fake SSH server, so no VMs are needed:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeyPairSync } = require('crypto');
const { Server } = require('ssh2');
const WebSocket = require('ws');

const { createApp } = require('../server');
const salt = require('../lib/salt');
const { loadConfig } = require('../lib/config');
const events = require('../lib/events');
const assistant = require('../lib/assistant');
const http = require('http');

const PASSWORD = 'test-only-password';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-test-'));
const stateFile = path.join(work, 'multipass.json');

function resetVms() {
  fs.writeFileSync(stateFile, JSON.stringify({
    vms: [
      { name: 'salt-master', state: 'Running', ipv4: ['127.0.0.1'], release: 'Ubuntu 24.04 LTS' },
      { name: 'salt-minion', state: 'Running', ipv4: ['127.0.0.1'], release: 'Ubuntu 24.04 LTS' },
      { name: 'something-else', state: 'Running', ipv4: ['127.0.0.9'], release: 'Ubuntu 22.04 LTS' },
    ],
  }));
}

// ---- fake SSH server ---------------------------------------------------------
const seen = { commands: [], raw: [], user: '', pty: null, resizes: [], stdin: '' };

// VRMachine wraps commands in "sudo -n bash -c '...'" when it does not log in as root.
function unwrap(command) {
  const prefix = "sudo -n bash -c '";
  if (!command.startsWith(prefix)) return command;
  return command.slice(prefix.length, -1).replace(/'\\''/g, "'");
}
let linkOpen = true;
let gitFails = false;

const EVENT_LINES = [
  'salt/run/20261204120000000000/new\t{"fun": "runner.state.event", "jid": "20261204120000000000", "_stamp": "2026-12-04T12:00:00.000000"}',
  'salt/job/20261204120001000000/new\t{"jid": "20261204120001000000", "tgt_type": "glob", "tgt": "*", "fun": "test.ping", "arg": [], "minions": ["salt-minion"], "_stamp": "2026-12-04T12:00:01.100000"}',
  'salt/job/20261204120001000000/ret/salt-minion\t{"cmd": "_return", "id": "salt-minion", "success": true, "return": true, "retcode": 0, "jid": "20261204120001000000", "fun": "test.ping", "_stamp": "2026-12-04T12:00:01.300000"}',
  'this line is not an event',
  'salt/auth\t{"result": true, "act": "accept", "id": "salt-minion", "pub": "-----BEGIN PUBLIC KEY-----", "_stamp": "2026-12-04T12:00:02.000000"}',
];

const GIT_STATUS = { gitInstalled: true, connected: true, remote: 'git@github.com:you/salt-states.git', branch: 'main', publicKey: 'ssh-ed25519 AAAATEST vrmachine@salt-master', changes: [{ code: '??', path: 'new.sls' }], ahead: 0, behind: 1, commits: [{ id: 'abc1234', author: 'Sam', when: '2 hours ago', subject: 'Add web state' }], folder: '/srv/salt' };

function respond(command) {
  const json = (value) => ({ stdout: JSON.stringify(value) });
  if (command.includes('@@USERDATA')) {
    return { stdout: 'status: done\nextended_status: done\n@@USERDATA\n#cloud-config\nusers:\n  - default\n  - name: demouser\nchpasswd:\n  users:\n    - name: demouser\n      password: "example-secret-value"\n@@LOG\nCloud-init v. 24.4 finished at Fri, 04 Dec 2026\n' };
  }
  if (command.startsWith('python3 - ')) {
    if (gitFails) return json({ ok: false, error: 'Could not reach the repository: Permission denied (publickey).', status: Object.assign({}, GIT_STATUS, { connected: false }) });
    return json({ ok: true, message: command.includes("'pull'") ? 'Already up to date.' : '', status: GIT_STATUS });
  }
  if (command === 'salt --version') return { stdout: 'salt 3008.6 (Test)\n' };
  if (command.includes("'grains.item'")) return json({ 'salt-minion': { os: 'Ubuntu', osrelease: '24.04', kernelrelease: '6.8.0-49-generic', num_cpus: 2, mem_total: 1963, ipv4: ['127.0.0.1', '192.168.64.12'], saltversion: '3008.6' } });
  if (command.includes('@@FILE')) return { stdout: '\n@@FILE ./labtest/init.sls\nlabtest_packages:\n  pkg.installed: []\n\n@@FILE ./top.sls\nbase: {}\n\n@@FILE ./webserver/init.sls\nwebserver_package:\n  pkg.installed: []\n' };
  if (command.startsWith('salt-key --out=json')) return json({ minions: ['salt-minion'], minions_pre: ['stray'], minions_rejected: [], minions_denied: [] });
  if (command.startsWith('salt-key -y')) return { stdout: 'ok\n' };
  if (command.includes("'state.apply'")) {
    return json({ 'salt-minion': { 'file_|-x_|-/tmp/x_|-managed': { __id__: 'x', result: true, changes: {}, comment: 'ok', __run_num__: 0 } } });
  }
  if (command.includes("'test.ping'")) return json({ 'salt-minion': true });
  if (command.includes("'cmd.run'")) return json({ 'salt-minion': 'hello' });
  if (command.includes("'boom.fail'")) return { stdout: 'not json', stderr: 'salt blew up', code: 1 };
  if (command.includes('find . -type f')) return { stdout: './labtest/init.sls\n./top.sls\n./web/nginx.sls\n./notes.txt\n' };
  if (command.includes("'/srv/salt/labtest.sls'")) return { stdout: 'labtest_dir:\n  file.directory: []\n' };
  if (command.includes("'/srv/salt/missing.sls'")) return { code: 3 };
  if (command === 'systemctl is-active salt-master' || command === 'systemctl is-active salt-minion') return { stdout: 'active\n' };
  if (command === 'ss -ltn') return { stdout: 'LISTEN 0 1000 0.0.0.0:4505 0.0.0.0:*\nLISTEN 0 1000 0.0.0.0:4506 0.0.0.0:*\n' };
  if (command.includes('ufw status')) return { stdout: 'Status: inactive\n' };
  if (command.startsWith("awk '/^master:/")) return { stdout: 'salt-master.mshome.net\n' };
  if (command.includes('/dev/tcp/')) return { stdout: linkOpen ? 'open\n' : 'closed\n' };
  if (command.includes('systemctl restart salt-minion')) return { stdout: '' };
  return { stderr: 'fake ssh: unexpected command: ' + command, code: 127 };
}

function startFakeSsh() {
  const hostKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      seen.user = ctx.username;
      if (ctx.method === 'password' && ['root', 'demouser'].includes(ctx.username) && ctx.password === PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (acceptSession) => {
        const session = acceptSession();
        session.on('pty', (accept, reject, info) => { seen.pty = info; if (accept) accept(); });
        session.on('window-change', (accept, reject, info) => { seen.resizes.push(info); if (accept) accept(); });
        session.on('exec', (accept, reject, info) => {
          seen.raw.push(info.command);
          const command = unwrap(info.command);
          seen.commands.push(command);
          const stream = accept();
          if (command === 'sudo -i') {    // a root terminal opened by a non-root login
            stream.write('root@fake:~# ');
            stream.on('data', (chunk) => stream.write('echo:' + chunk.toString()));
            return;
          }
          if (command === 'salt-run state.event') {
            stream.write(EVENT_LINES.join('\r\n') + '\r\n');    // stays open, like the real command
            return;
          }
          seen.stdin = '';
          stream.on('data', (chunk) => { seen.stdin += chunk.toString(); });
          const reply = respond(command);
          if (reply.stdout) stream.write(reply.stdout);
          if (reply.stderr) stream.stderr.write(reply.stderr);
          stream.exit(reply.code || 0);
          stream.end();
        });
        session.on('shell', (accept) => {
          const stream = accept();
          stream.write('demouser@fake:~$ ');
          stream.on('data', (chunk) => stream.write('echo:' + chunk.toString()));
        });
      });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---- fake Lemonade server --------------------------------------------------------------
let llmServer;
let llmRequests = [];
let llmAnswer = '';

function startFakeLlm() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/models') {
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'Llama-3.2-1B-Instruct-Hybrid' }, { id: 'Phi-3.5-Mini-Instruct-GGUF' }] }));
      } else if (req.url === '/api/v1/chat/completions') {
        llmRequests.push(JSON.parse(body));
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: llmAnswer } }] }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---- shared set-up -------------------------------------------------------------
let sshServer;
let app;
let base;
let port;

async function startApp(overrides) {
  const config = Object.assign({
    masterVm: 'salt-master', minionVm: 'salt-minion', rootPassword: 'not-used-when-sshUser-is-set', sshUser: 'demouser', sshPassword: PASSWORD,
    uiPort: 0, sshPort: sshServer.address().port,
    llmBaseUrl: `http://127.0.0.1:${llmServer.address().port}/api/v1`, llmModel: '', dataDir: path.join(work, 'data'),
  }, overrides);
  const instance = createApp({ config });
  const listenPort = await instance.listen();
  return { instance, listenPort };
}

function api(pathname, options) {
  const settings = Object.assign({ method: 'GET', token: app.token }, options);
  const headers = {};
  if (settings.token) headers['X-VRM-Token'] = settings.token;
  let body;
  if (settings.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(settings.body);
  }
  return fetch(base + pathname, { method: settings.method, headers, body }).then(async (res) => ({ status: res.status, data: await res.json() }));
}

test.before(async () => {
  resetVms();
  process.env.VRM_MULTIPASS = path.join(__dirname, 'fake-multipass.js');
  process.env.FAKE_MP_STATE = stateFile;
  sshServer = await startFakeSsh();
  llmServer = await startFakeLlm();
  const started = await startApp();
  app = started.instance;
  port = started.listenPort;
  base = `http://127.0.0.1:${port}`;
});

test.after(async () => {
  await app.close();
  await new Promise((resolve) => sshServer.close(resolve));
  await new Promise((resolve) => llmServer.close(resolve));
  fs.rmSync(work, { recursive: true, force: true });
});

test.beforeEach(() => {
  seen.commands.length = 0;
  seen.raw.length = 0;
  linkOpen = true;
  gitFails = false;
  llmRequests = [];
});

// ---- page and access control -----------------------------------------------------
test('serves the page with the session token and security headers', async () => {
  const res = await fetch(base + '/');
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(html.includes(app.token));
  assert.ok(!html.includes('__VRM_TOKEN__'));
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
});

test('the page and the README name the version that package.json carries', () => {
  // package.json holds the version in npm's form (1.5.0-beta); people read it as 1.5-Beta.
  const version = require('../package.json').version;
  const match = /^(\d+)\.(\d+)\.\d+(?:-([a-z]+))?$/.exec(version);
  assert.ok(match, version);
  const shown = `${match[1]}.${match[2]}${match[3] ? '-' + match[3][0].toUpperCase() + match[3].slice(1) : ''}`;
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(page.includes(`Salt lab console &middot; ${shown}<`), `the page header should show ${shown}`);
  const readme = fs.readFileSync(path.join(__dirname, '..', '..', 'README.md'), 'utf8');
  assert.ok(readme.split('\n')[0].includes(shown), `the README title should name ${shown}`);
});

test('serves the bundled terminal library and refuses path tricks', async () => {
  assert.equal((await fetch(base + '/vendor/xterm.js')).status, 200);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  const sneaky = await fetch(base + '/..%2f..%2fserver.js');
  assert.ok([403, 404].includes(sneaky.status));
  assert.ok(!(await sneaky.text()).includes('createApp'));
});

test('rejects requests that arrive under another host name', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = require('http').request({ host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example:' + port } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('API calls need the token', async () => {
  assert.equal((await api('/api/overview', { token: null })).status, 401);
  assert.equal((await api('/api/overview', { token: 'x'.repeat(48) })).status, 401);
  assert.equal((await api('/api/nope')).status, 404);
});

// ---- VMs ---------------------------------------------------------------------------
test('overview shows the two lab VMs with their roles', async () => {
  const { status, data } = await api('/api/overview');
  assert.equal(status, 200);
  assert.equal(data.error, null);
  assert.deepEqual([data.master.name, data.master.role, data.master.state], ['salt-master', 'master', 'Running']);
  assert.deepEqual([data.minion.name, data.minion.role, data.minion.ipv4[0]], ['salt-minion', 'minion', '127.0.0.1']);
  assert.equal(data.sshUser, 'demouser');
});

test('stopping and starting a VM goes through multipass', async () => {
  let res = await api('/api/vm/action', { method: 'POST', body: { name: 'salt-minion', action: 'stop' } });
  assert.equal(res.status, 200);
  assert.equal(res.data.minion.state, 'Stopped');
  res = await api('/api/salt/run', { method: 'POST', body: { target: '*', fun: 'test.ping' } });
  assert.equal(res.status, 200, 'the master is still up, so salt commands still run');
  res = await api('/api/vm/action', { method: 'POST', body: { name: 'salt-minion', action: 'start' } });
  assert.equal(res.data.minion.state, 'Running');
});

test('VM actions are limited to the lab VMs and to start, stop, restart', async () => {
  assert.equal((await api('/api/vm/action', { method: 'POST', body: { name: 'something-else', action: 'stop' } })).status, 400);
  assert.equal((await api('/api/vm/action', { method: 'POST', body: { name: 'salt-master', action: 'delete' } })).status, 400);
});

test('a stopped master gives a clear message instead of an SSH error', async () => {
  await api('/api/vm/action', { method: 'POST', body: { name: 'salt-master', action: 'stop' } });
  const res = await api('/api/salt/keys');
  assert.equal(res.status, 409);
  assert.match(res.data.error, /salt-master is stopped/);
  await api('/api/vm/action', { method: 'POST', body: { name: 'salt-master', action: 'start' } });
});

test('reports a missing multipass command without crashing', async () => {
  const saved = process.env.VRM_MULTIPASS;
  process.env.VRM_MULTIPASS = path.join(work, 'no-such-multipass');
  try {
    const { status, data } = await api('/api/overview');
    assert.equal(status, 200);
    assert.match(data.error, /multipass command was not found/);
  } finally {
    process.env.VRM_MULTIPASS = saved;
  }
});

// ---- Salt ----------------------------------------------------------------------------
test('salt run quotes every argument and returns the parsed answer', async () => {
  const { status, data } = await api('/api/salt/run', {
    method: 'POST',
    body: { target: 'salt-minion', fun: 'cmd.run', args: ["echo it's; rm -rf / $(id)", '-la'], timeout: 20 },
  });
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.deepEqual(data.result, { 'salt-minion': 'hello' });
  assert.equal(seen.commands[0],
    "salt --out=json --static --timeout=20 -- 'salt-minion' 'cmd.run' 'echo it'\\''s; rm -rf / $(id)' '-la'");
});

test('salt run refuses odd function names and targets', async () => {
  const post = (body) => api('/api/salt/run', { method: 'POST', body });
  assert.equal((await post({ target: '*', fun: 'test.ping; reboot' })).status, 400);
  assert.equal((await post({ target: '*', fun: 'ping' })).status, 400);
  assert.equal((await post({ target: '--help', fun: 'test.ping' })).status, 400);
  assert.equal((await post({ target: '', fun: 'test.ping' })).status, 400);
  assert.equal((await post({ target: '*', fun: 'test.ping', timeout: 100000 })).status, 400);
  assert.equal(seen.commands.length, 0);
});

test('salt errors come back as text instead of failing the request', async () => {
  const { status, data } = await api('/api/salt/run', { method: 'POST', body: { target: '*', fun: 'boom.fail' } });
  assert.equal(status, 200);
  assert.equal(data.ok, false);
  assert.equal(data.code, 1);
  assert.equal(data.raw, 'not json');
  assert.equal(data.stderr, 'salt blew up');
});

test('lists states from /srv/salt and reads a state file', async () => {
  const list = await api('/api/salt/states');
  assert.deepEqual(list.data.states.map((item) => item.name), ['labtest', 'web.nginx']);
  const file = await api('/api/salt/state-file?name=labtest');
  assert.match(file.data.content, /file\.directory/);
  assert.equal((await api('/api/salt/state-file?name=missing')).status, 404);
  assert.equal((await api('/api/salt/state-file?name=..%2Fetc%2Fshadow')).status, 400);
});

test('apply runs state.apply, with test=True for a dry run', async () => {
  let res = await api('/api/salt/apply', { method: 'POST', body: { target: 'salt-minion', state: 'labtest', test: true } });
  assert.equal(res.data.ok, true);
  assert.equal(seen.commands[0], "salt --out=json --static --timeout=300 -- 'salt-minion' 'state.apply' 'labtest' 'test=True'");
  res = await api('/api/salt/apply', { method: 'POST', body: { target: 'salt-minion', state: 'web.nginx' } });
  assert.equal(seen.commands[1], "salt --out=json --static --timeout=300 -- 'salt-minion' 'state.apply' 'web.nginx'");
  assert.equal((await api('/api/salt/apply', { method: 'POST', body: { target: '*', state: 'a b' } })).status, 400);
});

test('lists keys and accepts a pending one', async () => {
  const keys = await api('/api/salt/keys');
  assert.deepEqual(keys.data, { accepted: ['salt-minion'], pending: ['stray'], rejected: [], denied: [] });
  const res = await api('/api/salt/key', { method: 'POST', body: { action: 'accept', id: 'stray' } });
  assert.equal(res.status, 200);
  assert.equal(seen.commands[1], "salt-key -y -a 'stray'");
  assert.equal((await api('/api/salt/key', { method: 'POST', body: { action: 'accept', id: 'x; id' } })).status, 400);
  assert.equal((await api('/api/salt/key', { method: 'POST', body: { action: 'purge', id: 'stray' } })).status, 400);
});

// ---- network -----------------------------------------------------------------------------
test('network view reports the link between minion and master', async () => {
  const { status, data } = await api('/api/network');
  assert.equal(status, 200);
  assert.equal(data.minionMaster, 'salt-master.mshome.net');
  assert.deepEqual(data.ports, { 4505: true, 4506: true });
  assert.equal(data.ping, true);
  const failed = data.checks.filter((check) => !check.ok);
  assert.deepEqual(failed, []);
  assert.ok(data.checks.length >= 10);
});

test('network view flags closed ports', async () => {
  linkOpen = false;
  const { data } = await api('/api/network');
  assert.deepEqual(data.ports, { 4505: false, 4506: false });
  assert.deepEqual(data.checks.filter((check) => !check.ok).map((check) => check.id), ['reach-4505', 'reach-4506']);
});

test('repair points the minion at the current master IP', async () => {
  const { status, data } = await api('/api/network/repair', { method: 'POST', body: {} });
  assert.equal(status, 200);
  assert.equal(data.master, '127.0.0.1');
  assert.match(seen.commands[0], /printf 'master: %s\\nid: %s\\n' '127\.0\.0\.1' 'salt-minion' > \/etc\/salt\/minion\.d\/lab\.conf && systemctl restart salt-minion$/);
});

test('a wrong password is explained', async () => {
  const other = await startApp({ sshPassword: 'wrong' });
  try {
    const res = await fetch(`http://127.0.0.1:${other.listenPort}/api/salt/keys`, { headers: { 'X-VRM-Token': other.instance.token } });
    const data = await res.json();
    assert.equal(res.status, 502);
    assert.match(data.error, /login as demouser was refused/);
  } finally {
    await other.instance.close();
  }
});

// ---- terminals ----------------------------------------------------------------------------
function openTerminal(query, origin) {
  return new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?${query}`, { origin: origin || base });
}

test('terminal: a shell as the login user is bridged both ways and resizes', async () => {
  const ws = openTerminal(`vm=salt-master&token=${app.token}&cols=120&rows=40`);
  let received = '';
  ws.on('message', (data) => { received += data.toString(); });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const until = async (text) => {
    for (let i = 0; i < 100 && !received.includes(text); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(received.includes(text), `expected "${text}" in "${received}"`);
  };
  await until('demouser@fake:~$ ');
  assert.deepEqual([seen.pty.cols, seen.pty.rows, seen.pty.term], [120, 40, 'xterm-256color']);
  ws.send(JSON.stringify({ type: 'input', data: 'whoami\r' }));
  await until('echo:whoami\r');
  ws.send(JSON.stringify({ type: 'resize', cols: 90, rows: 25 }));
  for (let i = 0; i < 100 && !seen.resizes.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([seen.resizes[0].cols, seen.resizes[0].rows], [90, 25]);
  ws.close();
});

test('terminal: refused without the token, from another origin, or for another VM', async () => {
  const outcome = (ws) => new Promise((resolve) => {
    let text = '';
    ws.on('message', (data) => { text += data.toString(); });
    ws.on('unexpected-response', (req, res) => resolve('http ' + res.statusCode));
    ws.on('close', () => resolve('closed: ' + text));
    ws.on('error', () => {});
  });
  assert.equal(await outcome(openTerminal('vm=salt-master&token=nope')), 'http 403');
  assert.equal(await outcome(openTerminal(`vm=salt-master&token=${app.token}`, 'http://evil.example')), 'http 403');
  assert.match(await outcome(openTerminal(`vm=something-else&token=${app.token}`)), /not one of the lab VMs/);
});

// ---- helpers ---------------------------------------------------------------------------------
test('shell quoting and state name mapping', () => {
  assert.equal(salt.sq("a'b"), "'a'\\''b'");
  assert.deepEqual(salt.statesFromFind('./a.sls\n./b/init.sls\n./c/d/e.sls\n./top.sls\n').map((item) => item.name), ['a', 'b', 'c.d.e']);
});

test('config file: BOM is tolerated and bad values are explained', () => {
  const file = path.join(work, 'config.json');
  fs.writeFileSync(file, '﻿{"rootPassword":"x","uiPort":9000}');
  const config = loadConfig(file);
  assert.deepEqual([config.masterVm, config.minionVm, config.uiPort, config.sshPort], ['salt-master', 'salt-minion', 9000, 22]);
  fs.writeFileSync(file, '{"masterVm":"bad name"}');
  assert.throws(() => loadConfig(file), /masterVm/);
  fs.writeFileSync(file, '{oops');
  assert.throws(() => loadConfig(file), /not valid JSON/);
});

// ---- event bus -------------------------------------------------------------------------------
test('event bus: events from the master are streamed and described', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${app.token}`, { origin: base });
  const messages = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  for (let i = 0; i < 100 && messages.length < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  ws.close();
  assert.deepEqual(messages[0], { type: 'status', state: 'listening', text: "Listening on the master's event bus." });
  const got = messages.slice(1).map((message) => [message.event.kind, message.event.direction, message.event.summary]);
  assert.deepEqual(got, [
    ['publish', 'out', 'test.ping sent to salt-minion'],
    ['return', 'in', 'salt-minion returned test.ping'],
    ['auth', 'in', 'salt-minion key check: accept'],
  ]);
  assert.equal(messages[2].event.data.return, true);
  assert.equal(seen.commands[0], 'salt-run state.event');
});

test('event bus: refused without the token', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=bad`, { origin: base });
  const status = await new Promise((resolve) => {
    ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  assert.equal(status, 403);
});

test('event lines are parsed; noise and non-events are dropped', () => {
  assert.equal(events.parseLine('not an event'), null);
  assert.equal(events.parseLine(EVENT_LINES[0]), null, 'the listener\'s own runner job is hidden');
  const failed = events.parseLine('salt/job/1/ret/web01 {"id": "web01", "fun": "state.apply", "success": false}');
  assert.deepEqual([failed.kind, failed.minion, failed.summary], ['return', 'web01', 'web01 returned state.apply (failed)']);
  const seenEvents = [];
  const read = events.lineReader((event) => seenEvents.push(event.tag));
  read(Buffer.from('salt/auth {"id": "a", "act"'));
  read(Buffer.from(': "pend"}\r\nminion_start {"id": "a"}\n'));
  assert.deepEqual(seenEvents, ['salt/auth', 'minion_start']);
});

// ---- git --------------------------------------------------------------------------------------
test('git: status, connect, pull and commit run the helper on the master', async () => {
  let res = await api('/api/git/status');
  assert.equal(res.status, 200);
  assert.equal(res.data.status.remote, 'git@github.com:you/salt-states.git');
  assert.equal(seen.commands[0], "python3 - 'status'");
  assert.match(seen.stdin, /VRMachine helper: Git source control/);

  res = await api('/api/git/connect', { method: 'POST', body: { url: ' git@github.com:you/salt-states.git ', branch: '', name: "Sam O'Neil", email: 'sam@example.invalid' } });
  assert.equal(res.status, 200);
  assert.equal(seen.commands[1], "python3 - 'connect' 'git@github.com:you/salt-states.git' 'main' 'Sam O'\\''Neil' 'sam@example.invalid'");

  res = await api('/api/git/pull', { method: 'POST', body: {} });
  assert.equal(res.data.message, 'Already up to date.');
  res = await api('/api/git/commit', { method: 'POST', body: { message: 'Tune the web state' } });
  assert.equal(seen.commands[3], "python3 - 'commit' 'Tune the web state'");
  assert.equal((await api('/api/git/commit', { method: 'POST', body: { message: ' ' } })).status, 400);
  assert.equal((await api('/api/git/connect', { method: 'POST', body: { url: '' } })).status, 400);
});

test('git: a failure from the repository is passed on with the current status', async () => {
  gitFails = true;
  const res = await api('/api/git/connect', { method: 'POST', body: { url: 'git@github.com:you/private.git', branch: 'main' } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /Permission denied/);
  assert.equal(res.data.status.connected, false);
});

// ---- assistant -----------------------------------------------------------------------------------
test('assistant: finds Lemonade, takes the first model it lists, and learns the lab', async () => {
  let res = await api('/api/assistant/status');
  assert.equal(res.data.reachable, true);
  assert.deepEqual(res.data.models, ['Llama-3.2-1B-Instruct-Hybrid', 'Phi-3.5-Mini-Instruct-GGUF']);
  assert.equal(res.data.model, 'Llama-3.2-1B-Instruct-Hybrid');
  assert.equal(res.data.profile, null);
  assert.equal(res.data.configuredMissing, false);
  // llmModel names a model Lemonade has (case does not matter), or one it does not have
  const lemonade = `http://127.0.0.1:${llmServer.address().port}/api/v1`;
  const there = await assistant.status({ llmBaseUrl: lemonade, llmModel: 'phi-3.5-mini-instruct-gguf', dataDir: path.join(work, 'data') });
  assert.deepEqual([there.model, there.configuredMissing], ['Phi-3.5-Mini-Instruct-GGUF', false]);
  const missing = await assistant.status({ llmBaseUrl: lemonade, llmModel: 'Qwen2.5-3B-Instruct-Hybrid', dataDir: path.join(work, 'data') });
  assert.deepEqual([missing.model, missing.configured, missing.configuredMissing], ['Qwen2.5-3B-Instruct-Hybrid', 'Qwen2.5-3B-Instruct-Hybrid', true]);

  res = await api('/api/assistant/learn', { method: 'POST', body: {} });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.lines, [
    'Salt 3008.6 (Test)',
    'Minions: salt-minion',
    'salt-minion: Ubuntu 24.04, kernel 6.8.0-49-generic, 2 CPUs, 1963 MB RAM, IPs 192.168.64.12, Salt 3008.6',
    'States: labtest, webserver',
  ]);
  const saved = JSON.parse(fs.readFileSync(path.join(work, 'data', 'environment.json'), 'utf8'));
  assert.match(saved.states[0].content, /pkg\.installed/);
  assert.ok((await api('/api/assistant/status')).data.profile.learnedAt);
});

test('assistant: a request becomes a checked Salt command', async () => {
  llmAnswer = '<think>The user wants disk info.</think>\n```json\n{"say": "Checking disk usage.", "action": "run", "target": "salt-minion", "function": "disk.usage", "args": []}\n```';
  let res = await api('/api/assistant/ask', { method: 'POST', body: { prompt: 'how full is the disk on the minion?', history: [{ role: 'user', content: 'hi' }, { role: 'system', content: 'ignored' }] } });
  assert.equal(res.status, 200);
  assert.equal(res.data.say, 'Checking disk usage.');
  assert.deepEqual(res.data.action, { type: 'run', target: 'salt-minion', fun: 'disk.usage', args: [], command: "salt --out=json --static --timeout=30 -- 'salt-minion' 'disk.usage'", readOnly: true });
  const sent = llmRequests[0];
  assert.equal(sent.model, 'Llama-3.2-1B-Instruct-Hybrid');
  assert.deepEqual(sent.messages.map((message) => message.role), ['system', 'user', 'user']);
  assert.match(sent.messages[0].content, /States you may apply: labtest, webserver/);
  assert.match(sent.messages[0].content, /salt-minion: Ubuntu 24\.04/);

  llmAnswer = '{"say": "Installing htop.", "action": "run", "target": "salt-minion", "function": "pkg.install", "args": ["htop"]}';
  res = await api('/api/assistant/ask', { method: 'POST', body: { prompt: 'install htop' } });
  assert.equal(res.data.action.readOnly, false);

  llmAnswer = '{"say": "Dry run.", "action": "apply", "target": "salt-minion", "state": "webserver", "test": true}';
  res = await api('/api/assistant/ask', { method: 'POST', body: { prompt: 'try the webserver state' } });
  assert.deepEqual([res.data.action.type, res.data.action.state, res.data.action.test, res.data.action.readOnly], ['apply', 'webserver', true, true]);

  llmAnswer = '{"say": "Applying.", "action": "run", "target": "*", "function": "state.apply", "args": ["labtest"]}';
  res = await api('/api/assistant/ask', { method: 'POST', body: { prompt: 'apply labtest' } });
  assert.deepEqual([res.data.action.type, res.data.action.state, res.data.action.test, res.data.action.readOnly], ['apply', 'labtest', false, false]);
});

test('assistant: unusable answers never become commands', async () => {
  const ask = async (answer) => {
    llmAnswer = answer;
    return (await api('/api/assistant/ask', { method: 'POST', body: { prompt: 'do something' } })).data;
  };
  let data = await ask('Sure! I would run salt * test.ping for you.');
  assert.equal(data.action, null);
  assert.match(data.problem, /expected format/);
  data = await ask('{"say": "x", "action": "run", "target": "*", "function": "test.ping; reboot", "args": []}');
  assert.equal(data.action, null);
  assert.match(data.problem, /cannot use/);
  data = await ask('{"say": "x", "action": "apply", "target": "*", "state": "made-up-state", "test": false}');
  assert.equal(data.action, null);
  assert.match(data.problem, /not in \/srv\/salt/);
  data = await ask('{"say": "A grain is a fact about a minion.", "action": "none"}');
  assert.deepEqual([data.say, data.action, data.problem], ['A grain is a fact about a minion.', null, '']);
  assert.equal((await api('/api/assistant/ask', { method: 'POST', body: { prompt: '' } })).status, 400);
});

test('assistant: explains a result, and says so when Lemonade is not running', async () => {
  llmAnswer = 'The root disk on salt-minion is 31% full.';
  const res = await api('/api/assistant/explain', { method: 'POST', body: { question: 'disk?', command: 'salt ...', result: { 'salt-minion': { '/': { capacity: '31%' } } } } });
  assert.equal(res.data.say, 'The root disk on salt-minion is 31% full.');
  assert.match(llmRequests[0].messages[1].content, /"capacity":"31%"/);

  const other = await startApp({ llmBaseUrl: 'http://127.0.0.1:9/api/v1' });
  try {
    const call = (pathname, options) => fetch(`http://127.0.0.1:${other.listenPort}${pathname}`, Object.assign({ headers: { 'X-VRM-Token': other.instance.token, 'Content-Type': 'application/json' } }, options));
    const status = await (await call('/api/assistant/status')).json();
    assert.equal(status.reachable, false);
    assert.match(status.error, /Lemonade is not answering/);
    const asked = await call('/api/assistant/ask', { method: 'POST', body: JSON.stringify({ prompt: 'ping' }) });
    assert.equal(asked.status, 503);
  } finally {
    await other.instance.close();
  }
});

test('assistant helpers: JSON extraction and model choice', () => {
  assert.deepEqual(assistant.extractJson('thinking...</think> {"action": "none", "say": "hi"} trailing'), { action: 'none', say: 'hi' });
  assert.equal(assistant.extractJson('no json here'), null);
  assert.equal(assistant.pickModel(['a', 'b'], '', ''), 'a');
  assert.equal(assistant.pickModel(['a', 'b'], 'b', ''), 'b');
  assert.equal(assistant.pickModel(['a', 'b'], '', 'configured-model'), 'configured-model');
  // a model added in Lemonade by hand is listed as user.<name>; the config may leave the prefix out
  assert.equal(assistant.pickModel(['Qwen2.5-3B-Instruct-NPU', 'user.Qwen2.5-3B-Instruct-Hybrid'], '', 'Qwen2.5-3B-Instruct-Hybrid'), 'user.Qwen2.5-3B-Instruct-Hybrid');
  assert.equal(assistant.pickModel(['qwen2.5-3b-instruct-hybrid'], '', 'Qwen2.5-3B-Instruct-Hybrid'), 'qwen2.5-3b-instruct-hybrid');
  assert.equal(assistant.findModel(['a'], 'missing'), '');
  assert.equal(assistant.pickModel(['a'], 'missing', 'configured-model'), 'configured-model');
  assert.equal(assistant.pickModel([], '', ''), '');
});

// ---- logins, sudo and cloud-init ------------------------------------------------------------------
test('with a non-root login every command goes through sudo', async () => {
  await api('/api/salt/run', { method: 'POST', body: { target: '*', fun: 'cmd.run', args: ["echo it's"] } });
  assert.equal(seen.user, 'demouser');
  assert.equal(seen.raw[0], "sudo -n bash -c 'salt --out=json --static --timeout=30 -- '\\''*'\\'' '\\''cmd.run'\\'' '\\''echo it'\\''\\'\\'''\\''s'\\'''");
  assert.equal(seen.commands[0], "salt --out=json --static --timeout=30 -- '*' 'cmd.run' 'echo it'\\''s'");
});

test('without sshUser VRMachine logs in as root and uses no sudo', async () => {
  const other = await startApp({ sshUser: '', sshPassword: '', rootPassword: PASSWORD });
  try {
    const res = await fetch(`http://127.0.0.1:${other.listenPort}/api/salt/keys`, { headers: { 'X-VRM-Token': other.instance.token } });
    assert.equal(res.status, 200);
    assert.equal(seen.user, 'root');
    assert.equal(seen.raw[0], 'salt-key --out=json -L');
    const overview = await (await fetch(`http://127.0.0.1:${other.listenPort}/api/overview`, { headers: { 'X-VRM-Token': other.instance.token } })).json();
    assert.equal(overview.sshUser, 'root');
  } finally {
    await other.instance.close();
  }
});

test('terminal: a root terminal is opened through sudo', async () => {
  const ws = openTerminal(`vm=salt-minion&token=${app.token}&root=1`);
  let received = '';
  ws.on('message', (data) => { received += data.toString(); });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  for (let i = 0; i < 100 && !received.includes('root@fake:~# '); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(received.includes('root@fake:~# '), received);
  assert.equal(seen.raw[0], 'sudo -i');
  ws.send(JSON.stringify({ type: 'input', data: 'id\r' }));
  for (let i = 0; i < 100 && !received.includes('echo:id'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(received.includes('echo:id'));
  ws.close();
});

test('cloud-init view shows status, user-data without passwords, and the log', async () => {
  const { status, data } = await api('/api/cloudinit?vm=salt-minion');
  assert.equal(status, 200);
  assert.equal(data.vm, 'salt-minion');
  assert.match(data.status, /^status: done/);
  assert.match(data.userData, /name: demouser/);
  assert.match(data.userData, /password: "\*{8}"/);
  assert.ok(!JSON.stringify(data).includes('example-secret-value'));
  assert.match(data.log, /finished at/);
  assert.equal((await api('/api/cloudinit?vm=something-else')).status, 400);
});
