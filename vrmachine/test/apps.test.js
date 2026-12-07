'use strict';
// Tests for the "Apps" list in step 3 of the State Builder: ready-made states for common apps
// that are added to the state file in the editor.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createApp } = require('../server');
const apps = require('../lib/appstates');
const builder = require('../lib/statebuilder');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-apps-'));

test('the list offers MySQL, Apache and nginx, each with its states', () => {
  const list = apps.list();
  assert.deepEqual(list.map((item) => item.id), ['nginx', 'apache', 'mysql', 'postgresql', 'redis', 'devmachine', 'nodejs', 'docker']);
  for (const item of list) {
    assert.ok(item.label && item.about, item.id);
    assert.ok(item.states.length >= 1, item.id);
    assert.ok(item.states.every((id) => id.startsWith(item.id + '_')), 'IDs carry the name of the app, so two apps never collide');
  }
  assert.deepEqual(list.find((item) => item.id === 'mysql').states, ['mysql_package', 'mysql_settings', 'mysql_service']);
});

const SERVERS = ['nginx', 'apache', 'mysql', 'postgresql', 'redis', 'docker'];
const TOOLS = ['devmachine', 'nodejs'];

test('every app is a block of text that fits the editor and uses everyday functions', () => {
  assert.deepEqual(Object.keys(apps.APPS).sort(), SERVERS.concat(TOOLS).sort());
  for (const [id, app] of Object.entries(apps.APPS)) {
    const block = apps.blockOf(app);
    assert.ok(block.startsWith('# ---- '), id);
    assert.ok(block.endsWith('\n') && !block.endsWith('\n\n') && !/\t|\r/.test(block), id);
    assert.ok(block.split('\n').every((line) => line.length <= 74), id + ': lines fit the editor without scrolling sideways');
    const used = [...block.matchAll(/^ {2}([a-z_]+\.[a-z_]+):$/gm)].map((match) => match[1]);
    assert.ok(used.length && used.every((fun) => ['pkg.installed', 'file.managed', 'service.running'].includes(fun)), id + ': ' + used.join(', '));
    assert.ok(used.includes('pkg.installed'), id + ' installs something');
    // every package in a list is a plain Debian package name, once
    const listed = [...block.matchAll(/^ {6}- ([^\s:]+)$/gm)].map((match) => match[1]);
    assert.ok(listed.every((name) => /^[a-z0-9][a-z0-9+.-]+$/.test(name)), id + ': ' + listed.join(' '));
    assert.equal(new Set(listed).size, listed.length, id + ': a package is listed twice');
  }
});

test('a tool set is lists of packages with no service, and the developer machine has Python', () => {
  const lists = (id) => {
    const out = {};
    let state = '';
    for (const line of apps.blockOf(apps.APPS[id]).split('\n')) {
      const head = /^([a-z][a-z0-9_]*):$/.exec(line);
      if (head) state = head[1];
      const item = /^ {6}- ([^\s:]+)$/.exec(line);
      if (item && state) (out[state] = out[state] || []).push(item[1]);
    }
    return out;
  };
  for (const id of TOOLS) assert.ok(!/service\.running/.test(apps.blockOf(apps.APPS[id])), id);
  const dev = lists('devmachine');
  assert.deepEqual(Object.keys(dev), ['devmachine_tools', 'devmachine_build', 'devmachine_python']);
  for (const name of ['git', 'curl', 'jq', 'vim']) assert.ok(dev.devmachine_tools.includes(name), name);
  for (const name of ['build-essential', 'pkg-config', 'gdb']) assert.ok(dev.devmachine_build.includes(name), name);
  // The names Ubuntu uses, checked against its 22.04 and 24.04 package archives.
  assert.deepEqual(dev.devmachine_python, ['python3', 'python3-pip', 'python3-venv', 'python3-dev', 'python-is-python3', 'pipx']);
  // /etc/gitconfig is only written when there is none
  assert.match(apps.blockOf(apps.APPS.devmachine), /devmachine_git_defaults:\n {2}file\.managed:\n {4}- name: \/etc\/gitconfig\n {4}- mode: '0644'\n {4}- replace: False\n/);
  assert.deepEqual(lists('nodejs'), { nodejs_packages: ['nodejs', 'npm'] });
  assert.deepEqual(lists('docker'), { docker_plugins: ['docker-compose-v2', 'docker-buildx'] });
  // a developer machine goes with any server in one file
  let text = apps.add('', 'devmachine').content;
  for (const other of ['nodejs', 'docker', 'nginx', 'postgresql']) text = apps.add(text, other).content;
  assert.equal(text.split('devmachine_python:').length, 2);
  assert.throws(() => apps.add(text, 'devmachine'), (err) => err.status === 409 && /already has the states for Developer machine/.test(err.message));
});

test('every server is a package, its files and a service that is kept running', () => {
  for (const id of SERVERS) {
    const block = apps.blockOf(apps.APPS[id]);
    assert.match(block, new RegExp(`^${id}_package:\\n {2}pkg\\.installed:\\n {4}- name: \\S+$`, 'm'));
    assert.match(block, new RegExp(`^${id}_service:\\n {2}service\\.running:\\n {4}- name: \\S+\\n {4}- enable: True\\n {4}- require:\\n {6}- pkg: ${id}_package$`, 'm'));
  }
  // The names Ubuntu uses, checked against its 22.04 and 24.04 package archives.
  const names = (id) => [...apps.blockOf(apps.APPS[id]).matchAll(/^ {4}- name: (\S+)$/gm)].map((match) => match[1]);
  assert.deepEqual(names('nginx'), ['nginx', '/var/www/html/index.html', 'nginx']);
  assert.deepEqual(names('apache'), ['apache2', '/var/www/html/index.html', 'apache2']);
  assert.deepEqual(names('mysql'), ['mysql-server', '/etc/mysql/mysql.conf.d/zz-salt.cnf', 'mysql']);
  assert.deepEqual(names('postgresql'), ['postgresql', 'postgresql']);
  assert.deepEqual(names('redis'), ['redis-server', 'redis-server']);
  assert.deepEqual(names('docker'), ['docker.io', 'docker']);
  assert.match(apps.blockOf(apps.APPS.mysql), /- watch:\n {6}- file: mysql_settings\n$/);
});

test('an app is added below what the file holds, once, and web servers do not share a file', () => {
  const first = apps.add('# States for "web".\r\n\r\nweb_dir:\r\n  file.directory:\r\n    - name: /opt/web\r\n', 'nginx');
  assert.ok(first.content.startsWith('# States for "web".\n\nweb_dir:\n  file.directory:\n    - name: /opt/web\n\n# ---- nginx: a web server'));
  assert.ok(first.content.endsWith(first.block) && !first.content.includes('\r'));
  assert.deepEqual(first.ids, ['nginx_package', 'nginx_start_page', 'nginx_service']);
  assert.equal(first.label, 'nginx (web server)');
  assert.match(first.next, /^After Apply, open http:/);

  const empty = apps.add('', 'redis');
  assert.equal(empty.content, empty.block);
  assert.equal(apps.add('\n\n', 'redis').content, empty.block);

  // Two apps in one file: fine when they do not get in each other's way.
  const both = apps.add(first.content, 'mysql');
  assert.ok(both.content.includes('nginx_service:') && both.content.endsWith(both.block));
  assert.equal(both.content.split('mysql_package:').length, 2);

  assert.throws(() => apps.add(both.content, 'mysql'), (err) => err.status === 409 && /already has the states for MySQL.*"mysql_package"/.test(err.message));
  assert.throws(() => apps.add(first.content, 'apache'), (err) => err.status === 409 && /already installs nginx \(web server\)\. Both listen on port 80/.test(err.message));
  assert.throws(() => apps.add(apps.add('', 'apache').content, 'nginx'), { status: 409 });
  // A state of the user's own with one of the IDs counts too, quoted or not.
  assert.throws(() => apps.add("'redis_service':\n  service.running:\n    - name: x\n", 'redis'), { status: 409 });
  for (const wrong of ['', 'kubernetes', '__proto__', 'constructor', null, undefined, 42]) assert.throws(() => apps.add('', wrong), { status: 400 }, String(wrong));
  // What is added is a state file the State Builder itself can extend.
  const more = builder.addState(first.content, { id: 'web_tools', fun: 'pkg.installed', args: [{ name: 'name', value: 'curl' }] });
  assert.ok(more.content.endsWith('web_tools:\n  pkg.installed:\n    - name: curl\n'));
  assert.throws(() => builder.addState(first.content, { id: 'nginx_service', fun: 'service.running', args: [] }), { status: 409 });
});

test('the page gets the list without a state library, and the states through the render route', async (t) => {
  const config = {
    masterVm: 'salt-master', minionVm: 'salt-minion', sshUser: 'demouser', sshPassword: 'test-only-password', rootPassword: '',
    uiPort: 0, sshPort: 22, llmBaseUrl: '', llmModel: '', keyPath: '', dataDir: fs.mkdtempSync(path.join(work, 'data-')),
  };
  const used = [];
  const ssh = { run: async (target, command) => { used.push(command); return { code: 127, stdout: '', stderr: 'no command is expected here' }; } };
  const app = createApp({ config, multipass: { ACTIONS: new Set(), list: async () => [] }, ssh });
  const port = await app.listen();
  t.after(() => app.close());
  const call = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: Object.assign({ 'X-VRM-Token': app.token }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };

  let reply = await call('/api/builder/library');
  assert.equal(reply.status, 200);
  assert.equal(reply.data.summary, null, 'no state library has been loaded');
  assert.deepEqual(reply.data.apps.map((item) => item.id), ['nginx', 'apache', 'mysql', 'postgresql', 'redis', 'devmachine', 'nodejs', 'docker']);

  reply = await call('/api/builder/render', { kind: 'app', current: 'a:\n  pkg.installed: []\n', spec: { app: 'apache' } });
  assert.equal(reply.status, 200);
  assert.ok(reply.data.content.startsWith('a:\n  pkg.installed: []\n\n# ---- Apache: a web server'));
  assert.deepEqual(reply.data.ids, ['apache_package', 'apache_start_page', 'apache_service']);
  assert.equal(reply.data.label, 'Apache (web server)');

  assert.equal((await call('/api/builder/render', { kind: 'app', current: reply.data.content, spec: { app: 'apache' } })).status, 409);
  reply = await call('/api/builder/render', { kind: 'app', current: reply.data.content, spec: { app: 'nginx' } });
  assert.equal(reply.status, 409);
  assert.match(reply.data.error, /Both listen on port 80/);
  assert.equal((await call('/api/builder/render', { kind: 'app', current: '', spec: { app: 'minecraft' } })).status, 400);
  assert.equal((await call('/api/builder/render', { kind: 'app', current: '', spec: {} })).status, 400);
  assert.deepEqual(used, [], 'nothing was run on the master: adding an app only writes text into the editor');
});
