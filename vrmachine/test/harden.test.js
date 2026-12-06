'use strict';
// Tests for "Harden" in step 2 of the State Builder: ten ready-made hardening rules for Ubuntu.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createApp } = require('../server');
const hardening = require('../lib/hardening');
const apps = require('../lib/appstates');

const ALL = hardening.RULES.map((rule) => rule.id);

test('there are ten rules, all ticked, each with a plain description', () => {
  const list = hardening.list(false);
  assert.equal(list.length, 10);
  assert.deepEqual(list.map((rule) => rule.id), ['updates', 'ssh_root', 'ssh_settings', 'network', 'kernel', 'passwords', 'legacy_tools', 'file_permissions', 'modules', 'core_dumps']);
  for (const rule of list) {
    assert.ok(rule.label && rule.about.length > 40 && rule.checked === true && rule.caution === '', rule.id);
  }
  assert.equal(new Set(list.map((rule) => rule.label)).size, 10);
});

test('a lab that logs in as root does not get "no root login" ticked', () => {
  const list = hardening.list(true);
  const root = list.find((rule) => rule.id === 'ssh_root');
  assert.equal(root.checked, false);
  assert.match(root.caution, /would lock it out/);
  assert.equal(list.filter((rule) => rule.checked).length, 9);
});

test('the ticked rules become one block of states with IDs of their own', () => {
  const made = hardening.add('', ALL);
  assert.equal(made.content, made.block);
  assert.equal(made.rules.length, 10);
  assert.ok(made.block.startsWith('# ---- Hardening for Ubuntu'));
  assert.ok(made.block.endsWith('\n') && !made.block.endsWith('\n\n') && !/\t|\r/.test(made.block));
  const ids = made.block.split('\n').filter((line) => /^[a-z][A-Za-z0-9_{}. ]*:$/.test(line)).map((line) => line.slice(0, -1));
  assert.ok(ids.length >= 14 && ids.every((id) => id.startsWith('harden_')), ids.join(', '));
  assert.equal(new Set(ids).size, ids.length, 'no ID is used twice');
  assert.equal(made.states, ids.length);
  // only everyday state functions
  const used = new Set([...made.block.matchAll(/^ {2}([a-z_]+\.[a-z_]+):$/gm)].map((match) => match[1]));
  assert.deepEqual([...used].sort(), ['cmd.run', 'file.directory', 'file.managed', 'pkg.installed', 'pkg.purged']);
  // the SSH settings are checked before the server reads them, and are read before the lab's own settings file
  assert.match(made.block, /harden_ssh_check:\n {2}cmd\.run:\n {4}- name: sshd -t\n {4}- onchanges:\n {6}- file: harden_ssh_root\n {6}- file: harden_ssh_settings\n/);
  assert.match(made.block, /harden_ssh_reload:\n {2}cmd\.run:\n {4}- name: systemctl try-reload-or-restart ssh\n {4}- onchanges:\n {6}- cmd: harden_ssh_check\n/);
  assert.match(made.block, /- name: \/etc\/ssh\/sshd_config\.d\/00-harden-root\.conf\n/);
  assert.match(made.block, /sysctl -e -p \/etc\/sysctl\.d\/60-harden-network\.conf && sysctl -e -p \/etc\/sysctl\.d\/60-harden-kernel\.conf/);
  // nothing here can lock the lab out or cut its network: no firewall, no change to password logins
  assert.doesNotMatch(made.block, /PasswordAuthentication|ufw|iptables|nftables|AllowUsers|DenyUsers/);
});

test('unticked rules are left out, with the checks that belonged only to them', () => {
  const some = hardening.add('', ['updates', 'ssh_settings', 'core_dumps']);
  assert.deepEqual(some.rules, ['Install security updates automatically', 'SSH: fewer password tries, no empty passwords, idle sessions end', 'No core dumps']);
  assert.match(some.block, /^# 3 rules, picked/m);
  assert.match(some.block, /^# 1\. Install security updates automatically$/m);
  assert.match(some.block, /^# 3\. No core dumps$/m);
  assert.doesNotMatch(some.block, /harden_ssh_root|PermitRootLogin|sysctl|harden_network/);
  assert.match(some.block, /- onchanges:\n {6}- file: harden_ssh_settings\n\nharden_ssh_reload/);
  const one = hardening.add('', ['kernel']);
  assert.match(one.block, /^# 1 rule, picked/m);
  assert.doesNotMatch(one.block, /sshd|60-harden-network/);
  assert.match(one.block, /- name: sysctl -e -p \/etc\/sysctl\.d\/60-harden-kernel\.conf\n/);
  assert.deepEqual(hardening.add('', ['kernel', 'kernel']).rules.length, 1);
});

test('rules are added below what the file holds, once, and wrong requests are refused', () => {
  const start = apps.add('', 'nginx').content;
  const made = hardening.add(start.replace(/\n/g, '\r\n'), ['updates']);
  assert.ok(made.content.startsWith(start.trimEnd() + '\n\n# ---- Hardening for Ubuntu') && made.content.endsWith(made.block) && !made.content.includes('\r'));
  assert.throws(() => hardening.add(made.content, ['kernel']), (err) => err.status === 409 && /already holds hardening rules/.test(err.message));
  assert.throws(() => hardening.add("'harden_x':\n  test.nop: []\n", ['kernel']), { status: 409 });
  assert.throws(() => hardening.add('', []), /Tick at least one rule/);
  for (const wrong of [undefined, null, 'updates', {}, ['nope'], ['updates', '__proto__'], [42]]) assert.throws(() => hardening.add('', wrong), { status: 400 }, String(wrong));
});

test('the page gets the rules with the library and the states through the render route', async (t) => {
  const start = async (sshUser) => {
    const config = {
      masterVm: 'salt-master', minionVm: 'salt-minion', sshUser, sshPassword: 'test-only-password', rootPassword: 'test-only-password',
      uiPort: 0, sshPort: 22, llmBaseUrl: '', llmModel: '', keyPath: '', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-harden-')),
    };
    const used = [];
    const app = createApp({ config, multipass: { ACTIONS: new Set(), list: async () => [] }, ssh: { run: async (target, command) => { used.push(command); return { code: 127, stdout: '', stderr: '' }; } } });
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
    return { call, used };
  };
  const lab = await start('demouser');
  let reply = await lab.call('/api/builder/library');
  assert.equal(reply.data.hardening.length, 10);
  assert.ok(reply.data.hardening.every((rule) => rule.checked));
  reply = await lab.call('/api/builder/render', { kind: 'harden', current: 'a:\n  test.nop: []\n', spec: { rules: ['ssh_root', 'modules'] } });
  assert.equal(reply.status, 200);
  assert.ok(reply.data.content.startsWith('a:\n  test.nop: []\n\n# ---- Hardening for Ubuntu'));
  assert.deepEqual([reply.data.rules.length, reply.data.states], [2, 4]);
  assert.equal((await lab.call('/api/builder/render', { kind: 'harden', current: reply.data.content, spec: { rules: ['kernel'] } })).status, 409);
  assert.equal((await lab.call('/api/builder/render', { kind: 'harden', current: '', spec: { rules: [] } })).status, 400);
  assert.equal((await lab.call('/api/builder/render', { kind: 'harden', current: '', spec: {} })).status, 400);
  assert.deepEqual(lab.used, [], 'adding rules only writes text into the editor');

  const rootLab = await start('');
  reply = await rootLab.call('/api/builder/library');
  assert.deepEqual(reply.data.hardening.filter((rule) => !rule.checked).map((rule) => rule.id), ['ssh_root']);
});
