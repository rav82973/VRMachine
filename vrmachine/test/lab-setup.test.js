'use strict';
// Tests for tools/lab-setup.js and tools/lab-key.js. They use a fake SSH server that
// only accepts the lab key, so no VMs are needed:  npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeyPairSync } = require('crypto');
const { Server, utils } = require('ssh2');

const { runSetup, parseArgs } = require('../tools/lab-setup');
const { ensureKey } = require('../tools/lab-key');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-setup-'));
const keyPath = path.join(work, 'lab-ssh-key');
const publicKey = ensureKey(keyPath);
const allowed = utils.parseKey(publicKey);

const seen = { commands: [], inputs: {}, methods: [] };
let mode = {};    // what the fake VMs should do in the current test

function unwrap(command) {
  const prefix = "sudo -n bash -c '";
  if (!command.startsWith(prefix)) return command;
  return command.slice(prefix.length, -1).replace(/'\\''/g, "'");
}

function respond(command) {
  if (command.startsWith('cloud-init status --wait')) {
    return mode.cloudInitError ? { stdout: '....\nstatus: error\n', code: 1 } : { stdout: 'status: done\n' };
  }
  if (command.startsWith('cloud-init status --long')) return { stdout: 'status: error\nerrors:\n  - simulated module failure\n' };
  if (command.startsWith('tail -n 40')) return { stdout: 'Cloud-init v. 25 running modules:config\n' };
  if (command.includes('ROLE=master')) return { stdout: '==> Installing salt-master\n==> The master is ready\n', code: mode.masterFails ? 3 : 0 };
  if (command.includes('ROLE=minion')) return { stdout: '==> The minion is connected\n' };
  if (command.includes('bash /opt/vrmachine-lab/test-lab.sh')) return { stdout: '29 passed, 0 failed\n', code: mode.testsFail ? 1 : 0 };
  if (command.includes('/srv/salt/.git')) return { stdout: '' };
  return { stdout: '' };
}

let server;
function startFakeSsh() {
  const hostKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;
  const sshd = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      seen.methods.push(ctx.method);
      const keyMatches = ctx.method === 'publickey' && ctx.key.algo === allowed.type
        && Buffer.compare(ctx.key.data, allowed.getPublicSSH()) === 0;
      if (!keyMatches || ctx.username !== 'demouser') return ctx.reject(['publickey']);
      if (ctx.signature && allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject(['publickey']);
      return ctx.accept();
    });
    client.on('ready', () => {
      client.on('session', (acceptSession) => {
        acceptSession().on('exec', (accept, reject, info) => {
          const command = unwrap(info.command);
          const stream = accept();
          let input = '';
          stream.on('data', (chunk) => { input += chunk.toString(); });
          stream.on('end', () => {
            seen.commands.push(command);
            if (input) seen.inputs[command] = input;
            const reply = respond(command);
            if (reply.stdout) stream.write(reply.stdout);
            stream.exit(reply.code || 0);
            stream.end();
          });
        });
      });
    });
  });
  return new Promise((resolve) => sshd.listen(0, '127.0.0.1', () => resolve(sshd)));
}

function config(overrides) {
  return Object.assign({
    masterVm: 'salt-master', minionVm: 'salt-minion', sshUser: 'demouser', sshPassword: 'the-password-is-not-accepted-here',
    rootPassword: 'root-pw', sshPort: server.address().port, saltLts: '3008', keyPath,
  }, overrides);
}

async function run(extra) {
  let output = '';
  const options = Object.assign({ config: config(), masterIp: '127.0.0.1', minionIp: '127.0.0.1', retryDelayMs: 0, log: (text) => { output += text; } }, extra);
  const code = await runSetup(options);
  return { code, output };
}

test.before(async () => { server = await startFakeSsh(); });
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(work, { recursive: true, force: true });
});
test.beforeEach(() => {
  seen.commands.length = 0;
  seen.inputs = {};
  seen.methods.length = 0;
  mode = {};
});

test('lab key: created once, in OpenSSH format, and reused', () => {
  assert.match(publicKey, /^ssh-ed25519 \S+ vrmachine-lab$/);
  assert.match(fs.readFileSync(keyPath, 'utf8'), /^-----BEGIN OPENSSH PRIVATE KEY-----/);
  assert.equal(ensureKey(keyPath), publicKey);
});

test('a full build logs in with the key, copies the kit, sets up both VMs and runs the tests', async () => {
  const { code, output } = await run({ minionCreated: true });
  assert.equal(code, 0);
  assert.ok(seen.methods.includes('publickey'));

  const commands = seen.commands;
  const index = (text) => commands.findIndex((command) => command.includes(text));
  // order: login check, cloud-init, copy, publish, master, stale key, minion, tests
  assert.equal(commands[0], 'true');
  assert.ok(index('cloud-init status --wait') > 0);
  assert.ok(index("cat > '/opt/vrmachine-lab/provision.sh'") > index('cloud-init status --wait'));
  assert.ok(index('ROLE=master') > index('/srv/salt/.git'));
  assert.ok(index("salt-key -y -d 'salt-minion'") > index('ROLE=master'));
  assert.ok(index('ROLE=minion') > index('salt-key -y -d'));
  assert.ok(index('bash /opt/vrmachine-lab/test-lab.sh') > index('ROLE=minion'));

  assert.equal(commands[index('ROLE=master')],
    "env ROLE=master SALT_LTS=3008 AUTOSIGN='salt-minion' LAB_USER='demouser' LAB_PASSWORD_FILE=/opt/vrmachine-lab/lab-password ROOT_PASSWORD_FILE=/opt/vrmachine-lab/root-password bash /opt/vrmachine-lab/provision.sh 2>&1");
  assert.equal(commands[index('ROLE=minion')],
    "env ROLE=minion SALT_LTS=3008 MASTER_IP=127.0.0.1 MASTER_HOST='salt-master.mshome.net' MINION_ID='salt-minion' LAB_USER='demouser' LAB_PASSWORD_FILE=/opt/vrmachine-lab/lab-password ROOT_PASSWORD_FILE=/opt/vrmachine-lab/root-password bash /opt/vrmachine-lab/provision.sh 2>&1");
  assert.equal(commands[commands.length - 1], "env MINION_ID='salt-minion' LAB_USER='demouser' bash /opt/vrmachine-lab/test-lab.sh 2>&1");

  // files arrive intact, with Linux line endings; the password file is created private
  const provision = seen.inputs["mkdir -p '/opt/vrmachine-lab' && cat > '/opt/vrmachine-lab/provision.sh'"];
  assert.ok(provision.startsWith('#!/usr/bin/env bash'));
  assert.ok(!provision.includes('\r'));
  assert.match(seen.inputs["mkdir -p '/opt/vrmachine-lab/salt/labtest' && cat > '/opt/vrmachine-lab/salt/labtest/init.sls'"], /labtest_packages/);
  assert.ok(seen.inputs["mkdir -p '/opt/vrmachine-lab/salt/webserver' && cat > '/opt/vrmachine-lab/salt/webserver/init.sls'"]);
  assert.equal(seen.inputs["umask 077; mkdir -p '/opt/vrmachine-lab' && cat > '/opt/vrmachine-lab/root-password'"], 'root-pw\n');
  assert.equal(seen.inputs["umask 077; mkdir -p '/opt/vrmachine-lab' && cat > '/opt/vrmachine-lab/lab-password'"], 'the-password-is-not-accepted-here\n');

  // output from the VMs is shown as it happens
  assert.match(output, /==> Setting up the Salt master on salt-master/);
  assert.match(output, /==> The master is ready/);
  assert.match(output, /29 passed, 0 failed/);
  assert.ok(!output.includes('root-pw') && !output.includes('the-password-is-not-accepted-here'));
});

test('a cloud-init error is explained and the build carries on', async () => {
  mode.cloudInitError = true;
  const { code, output } = await run();
  assert.equal(code, 0);
  assert.match(output, /cloud-init on salt-master did not finish cleanly/);
  assert.match(output, /simulated module failure/);
  assert.match(output, /Last lines of \/var\/log\/cloud-init-output\.log/);
  assert.ok(seen.commands.some((command) => command.includes('ROLE=master')));
});

test('test-only copies the states and runs the tests, nothing else', async () => {
  mode.testsFail = true;
  const { code } = await run({ testOnly: true });
  assert.equal(code, 1, 'the exit code of the lab tests is passed on');
  assert.ok(!seen.commands.some((command) => command.includes('ROLE=') || command.includes('-password') || command.includes('salt-key')));
  assert.ok(seen.commands.some((command) => command.includes('/srv/salt/.git')));
});

test('a failing master setup stops the build with a clear message', async () => {
  mode.masterFails = true;
  await assert.rejects(run(), /Setting up the Salt master failed on salt-master \(exit code 3\)/);
  assert.ok(!seen.commands.some((command) => command.includes('ROLE=minion')));
});

test('when the login does not work, the message says how to look at cloud-init', async () => {
  const otherKey = path.join(work, 'other-key');
  ensureKey(otherKey);
  await assert.rejects(run({ config: config({ keyPath: otherKey }) }),
    /Could not log in to salt-master as demouser[\s\S]*multipass exec salt-master -- cloud-init status --long/);
});

test('settings are checked before anything is contacted', async () => {
  await assert.rejects(run({ config: config({ sshUser: '' }) }), /sshUser is empty/);
  await assert.rejects(run({ masterIp: 'salt-master' }), /not an IP address/);
  assert.equal(seen.commands.length, 0);
  assert.deepEqual(parseArgs(['--master-ip', '1.2.3.4', '--minion-ip', '1.2.3.5', '--test-only']),
    { testOnly: true, minionCreated: false, masterIp: '1.2.3.4', minionIp: '1.2.3.5' });
  assert.throws(() => parseArgs(['--nope']), /Unknown option/);
});
