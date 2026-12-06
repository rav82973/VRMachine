'use strict';
// Tests for adding minions from the page, for orchestration files, and for the notes the
// language model is given. Multipass, the VMs and the model are replaced by stand-ins.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { createApp } = require('../server');
const minions = require('../lib/minions');
const builder = require('../lib/statebuilder');
const knowledge = require('../lib/saltknowledge');
const assistant = require('../lib/assistant');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-minions-'));
const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnlyExampleOnlyExampleOnlyExampleOnly vrmachine-lab';

function makeConfig(extra) {
  const dir = fs.mkdtempSync(path.join(work, 'lab-'));
  fs.writeFileSync(path.join(dir, 'lab-ssh-key'), 'not a real key, the stand-in for SSH never reads it\n');
  fs.writeFileSync(path.join(dir, 'lab-ssh-key.pub'), PUBLIC_KEY + '\n');
  return Object.assign({
    masterVm: 'salt-master', minionVm: 'salt-minion', sshUser: 'demouser', sshPassword: 'test-only-password', rootPassword: 'test-only-root',
    uiPort: 0, sshPort: 22, saltLts: '3008', llmBaseUrl: '', llmModel: '', keyPath: path.join(dir, 'lab-ssh-key'), dataDir: path.join(dir, 'data'),
  }, extra || {});
}

// Stand-ins for Multipass and for the VMs behind SSH.
function fakeLab(options) {
  const settings = Object.assign({ provisionCode: 0, keyState: 'accepted', pong: true }, options);
  const lab = {
    vms: [{ name: 'salt-master', state: 'Running', ipv4: ['10.0.0.1'], release: 'Ubuntu 24.04 LTS' }, { name: 'salt-minion', state: 'Running', ipv4: ['10.0.0.2'], release: 'Ubuntu 24.04 LTS' }],
    launches: [], commands: [], uploads: {}, actions: [], settings,
  };
  lab.multipass = {
    ACTIONS: new Set(['start', 'stop', 'restart']),
    list: async () => lab.vms.map((vm) => Object.assign({}, vm)),
    action: async (name, verb) => { lab.actions.push(`${verb} ${name}`); },
    launch: async (spec) => {
      lab.launches.push(Object.assign({ cloudInitText: fs.readFileSync(spec.cloudInit, 'utf8') }, spec));
      lab.vms.push({ name: spec.name, state: 'Running', ipv4: ['10.0.0.' + (10 + lab.vms.length)], release: `Ubuntu ${spec.release} LTS` });
    },
  };
  const reply = (stdout, code) => ({ code: code || 0, stdout: stdout || '', stderr: '' });
  lab.ssh = {
    run: async (target, command, opts) => {
      lab.commands.push({ vm: target.name, command });
      const input = opts && opts.input !== undefined ? opts.input.toString() : '';
      const emit = (text) => { if (opts && opts.onOutput) opts.onOutput(Buffer.from(text)); return reply(text); };
      if (command === 'true' || command === 'systemctl is-active --quiet salt-master') return reply('active\n');
      if (command.startsWith('cloud-init status --wait')) return emit('status: done\n');
      if (/cat > '/.test(command) && command.includes('mkdir -p')) {
        lab.uploads[`${target.name}:${/cat > '([^']+)'/.exec(command)[1]}`] = input;
        return reply();
      }
      if (command.startsWith('f=/etc/salt/autosign.conf')) return reply('1\n');
      if (command.includes('bash /opt/vrmachine-lab/provision.sh')) {
        const text = settings.provisionCode ? 'E: Unable to locate package salt-minion\n' : '==> The minion is connected\n';
        if (opts && opts.onOutput) opts.onOutput(Buffer.from(text));
        return reply(text, settings.provisionCode);
      }
      if (command === 'salt-key --out=json -L') {
        const added = lab.vms.slice(2).map((vm) => vm.name);
        return reply(JSON.stringify({ minions: ['salt-minion'].concat(settings.keyState === 'accepted' ? added : []), minions_pre: settings.keyState === 'waiting' ? added : [], minions_rejected: [], minions_denied: [] }));
      }
      if (command.startsWith('salt-key -y -a')) { settings.keyState = 'accepted'; return reply(); }
      if (command.includes(' test.ping')) return reply(JSON.stringify({ [/-- '([^']+)'/.exec(command)[1]]: settings.pong }));
      if (command.includes('grains.item')) return reply(JSON.stringify({ [/-- '([^']+)'/.exec(command)[1]]: { os: 'Ubuntu', osrelease: '22.04', saltversion: '3008.6' } }));
      if (command.includes("'state.show_sls'")) return reply(JSON.stringify({ [/-- '([^']+)'/.exec(command)[1]]: { a: { pkg: ['installed'], __sls__: 'web' } } }));
      if (command.startsWith('salt-run --out=json state.orchestrate')) return reply(settings.orchestrateOutput || '{}', settings.orchestrateCode || 0);
      return { code: 127, stdout: '', stderr: 'unexpected command: ' + command };
    },
  };
  return lab;
}

function reporter() {
  const seen = { steps: [], log: '' };
  return { seen, step: (text) => seen.steps.push(text), log: (text) => { seen.log += text; } };
}

// ---- adding a minion ------------------------------------------------------------------------------
test('names and versions are checked before anything is created', () => {
  const config = makeConfig();
  const vms = [{ name: 'salt-master', state: 'Running' }, { name: 'salt-minion', state: 'Running' }, { name: 'other-vm', state: 'Running' }];
  assert.deepEqual(minions.checkRequest(config, { name: 'web2', release: '22.04' }, vms), { name: 'web2', release: '22.04', resume: false });
  for (const name of ['', 'Web2', '2web', 'web_2', 'web-', 'a', 'web 2', 'web2;reboot', 'x'.repeat(41)]) {
    assert.throws(() => minions.checkRequest(config, { name, release: '24.04' }, vms), { status: 400 }, name);
  }
  assert.throws(() => minions.checkRequest(config, { name: 'web2', release: '20.04' }, vms), /22\.04 or Ubuntu 24\.04/);
  assert.throws(() => minions.checkRequest(config, { name: 'salt-minion', release: '24.04' }, vms), { status: 409 });
  assert.throws(() => minions.checkRequest(config, { name: 'other-vm', release: '24.04' }, vms), /was not made by VRMachine/);
  minions.remember(config, 'other-vm', '24.04');    // a VM from an attempt that did not finish may be picked up again
  assert.equal(minions.checkRequest(config, { name: 'other-vm', release: '24.04' }, vms).resume, true);
  assert.throws(() => minions.publicKey(Object.assign({}, config, { keyPath: path.join(work, 'missing') })), /Build the lab first/);
});

test('a new minion is created, set up and accepted', async () => {
  const config = makeConfig({ minionCpus: 1, minionMemory: '1G', minionDisk: '6G' });
  const lab = fakeLab();
  const job = reporter();
  const result = await minions.addMinion({ config, multipass: lab.multipass, ssh: lab.ssh, retryDelayMs: 0 }, { name: 'web2', release: '22.04', resume: false }, job);
  assert.deepEqual(result, { name: 'web2', release: '22.04', ip: '10.0.0.12', system: 'Ubuntu 22.04, Salt 3008.6' });

  // The VM: Ubuntu 22.04, sized from the settings, with the lab account and key in its cloud-init file.
  assert.equal(lab.launches.length, 1);
  const launch = lab.launches[0];
  assert.deepEqual([launch.release, launch.name, launch.cpus, launch.memory, launch.disk], ['22.04', 'web2', 1, '1G', '6G']);
  assert.ok(launch.cloudInitText.startsWith('#cloud-config'));
  assert.match(launch.cloudInitText, /- name: demouser/);
  assert.ok(launch.cloudInitText.includes(PUBLIC_KEY));
  assert.ok(!launch.cloudInitText.includes('__SSH_'));
  assert.ok(!launch.cloudInitText.includes('test-only-password'));
  assert.ok(!fs.existsSync(launch.cloudInit), 'the temporary cloud-init file is removed');

  // The master is told to accept the key before the minion starts, and an old key of that name is dropped.
  const order = lab.commands.map((item) => item.command);
  const allow = order.findIndex((command) => command.startsWith('f=/etc/salt/autosign.conf'));
  const setup = order.findIndex((command) => command.includes('provision.sh') && command.startsWith('env '));
  assert.ok(allow !== -1 && allow < setup);
  assert.equal(lab.commands[allow].vm, 'salt-master');
  assert.match(order[allow], /grep -qxF -- 'web2' "\$f" \|\| printf '%s\\n' 'web2' >> "\$f"/);
  assert.match(order[allow], /salt-key -y -d 'web2'/);

  // Salt is installed by the same script the build uses, as a minion of this master.
  assert.equal(lab.commands[setup].vm, 'web2');
  assert.match(order[setup], /^env ROLE=minion SALT_LTS=3008 MASTER_IP=10\.0\.0\.1 MASTER_HOST='salt-master\.mshome\.net' MINION_ID='web2' LAB_USER='demouser' LAB_PASSWORD_FILE=\/opt\/vrmachine-lab\/lab-password ROOT_PASSWORD_FILE=\/opt\/vrmachine-lab\/root-password bash/);
  assert.match(lab.uploads['web2:/opt/vrmachine-lab/provision.sh'], /^#!\/usr\/bin\/env bash/);
  assert.equal(lab.uploads['web2:/opt/vrmachine-lab/lab-password'], 'test-only-password\n');
  assert.ok(!order.some((command) => command.includes('test-only-password')), 'passwords never appear on a command line');

  assert.deepEqual(minions.loadRegistry(config).map((item) => `${item.name} ${item.release}`), ['web2 22.04']);
  assert.equal(job.seen.steps.length, 7);
  assert.match(job.seen.log, /accepted minion of salt-master and answers test\.ping/);
});

test('a key that is still waiting is accepted, and a failed setup can be finished later', async () => {
  const config = makeConfig();
  const waiting = fakeLab({ keyState: 'waiting' });
  await minions.addMinion({ config, multipass: waiting.multipass, ssh: waiting.ssh, retryDelayMs: 0 }, { name: 'db1', release: '24.04', resume: false }, reporter());
  assert.ok(waiting.commands.some((item) => item.vm === 'salt-master' && item.command === "salt-key -y -a 'db1'"));

  const broken = fakeLab({ provisionCode: 100 });
  const config2 = makeConfig();
  await assert.rejects(minions.addMinion({ config: config2, multipass: broken.multipass, ssh: broken.ssh, retryDelayMs: 0 }, { name: 'web3', release: '24.04', resume: false }, reporter()), /Installing salt-minion on web3 failed \(exit code 100\)/);
  assert.deepEqual(minions.loadRegistry(config2).map((item) => item.name), ['web3']);    // the VM exists, so it is remembered
  broken.settings.provisionCode = 0;
  const again = minions.checkRequest(config2, { name: 'web3', release: '24.04' }, await broken.multipass.list());
  assert.equal(again.resume, true);
  const job = reporter();
  await minions.addMinion({ config: config2, multipass: broken.multipass, ssh: broken.ssh, retryDelayMs: 0 }, again, job);
  assert.equal(broken.launches.length, 1, 'the VM is not created a second time');
  assert.match(job.seen.steps[1], /from the earlier attempt/);

  const down = fakeLab();
  down.vms[0].state = 'Stopped';
  await assert.rejects(minions.addMinion({ config: makeConfig(), multipass: down.multipass, ssh: down.ssh, retryDelayMs: 0 }, { name: 'web4', release: '24.04', resume: false }, reporter()), /salt-master is not running/);
  assert.equal(down.launches.length, 0, 'no VM is created when the master is down');
});

async function startApp(lab, config) {
  const app = createApp({ config, multipass: lab.multipass, ssh: lab.ssh, retryDelayMs: 0 });
  const port = await app.listen();
  const call = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: Object.assign({ 'X-VRM-Token': app.token }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  return { app, call };
}

test('the page starts the work, follows it, and then treats the new minion as a lab VM', async (t) => {
  const config = makeConfig();
  const lab = fakeLab();
  const { app, call } = await startApp(lab, config);
  t.after(() => app.close());

  assert.equal((await call('/api/minions', { name: 'Bad Name', release: '24.04' })).status, 400);
  assert.equal((await call('/api/minions', { name: 'web2', release: '18.04' })).status, 400);
  assert.equal((await call('/api/vm/action', { name: 'web2', action: 'restart' })).status, 400);    // not a lab VM yet

  let reply = await call('/api/minions', { name: 'web2', release: '22.04' });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.job.name, 'web2');
  assert.deepEqual(Object.keys(reply.data.releases), ['24.04', '22.04']);
  for (let i = 0; i < 100 && reply.data.job.state === 'running'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    reply = await call('/api/minions');
  }
  assert.equal(reply.data.job.state, 'done', reply.data.job.error);
  assert.ok(reply.data.job.steps.every((step) => step.state === 'done'));
  assert.equal(reply.data.job.steps.length, 7);
  assert.match(reply.data.job.log, /==> Creating the VM web2 with Ubuntu 22\.04 LTS/);
  assert.ok(!reply.data.job.log.includes('test-only-password'));
  assert.deepEqual(reply.data.added.map((item) => item.name), ['web2']);

  const overview = (await call('/api/overview')).data;
  assert.deepEqual(overview.extra.map((vm) => `${vm.name} ${vm.state} ${vm.extra}`), ['web2 Running true']);
  assert.equal((await call('/api/vm/action', { name: 'web2', action: 'restart' })).status, 200);
  assert.deepEqual(lab.actions, ['restart web2']);
  assert.equal((await call('/api/minions', { name: 'web2', release: '22.04' })).status, 200);    // finishing an existing one is allowed
  reply = await call('/api/builder/check', { path: '/srv/salt/web/init.sls', minion: 'web2' });
  assert.match(reply.data.command, /-- 'web2' 'state\.show_sls' 'web'$/);
  reply = await call('/api/builder/check', { path: '/srv/salt/web/init.sls', minion: 'salt-master' });
  assert.match(reply.data.command, /-- 'salt-minion' 'state\.show_sls' 'web'$/);
});

// ---- orchestration ----------------------------------------------------------------------------------
test('orchestration files are built from steps', () => {
  const text = builder.renderOrchestration({ name: 'deploy', steps: [
    { id: 'first', kind: 'state', target: 'salt-minion', sls: 'web' },
    { id: 'second', kind: 'state', target: 'web2', sls: 'web', batch: '1', relation: 'require' },
    { id: 'tell', kind: 'function', target: '*', fun: 'cmd.run', args: 'logger done', relation: 'onfail' },
  ] });
  assert.ok(text.endsWith([
    'first:', '  salt.state:', '    - tgt: salt-minion', '    - sls:', '      - web', '',
    'second:', '  salt.state:', '    - tgt: web2', '    - sls:', '      - web', '    - batch: 1', '    - require:', '      - salt: first', '',
    'tell:', '  salt.function:', '    - name: cmd.run', "    - tgt: '*'", '    - arg:', '      - logger done', '    - onfail:', '      - salt: second', '',
  ].join('\n')));
  assert.match(text, /salt-run state\.orchestrate orch\.deploy test=True/);
  const step = { id: 'a', kind: 'state', target: '*', sls: 'web' };
  assert.throws(() => builder.renderOrchestration({ name: 'Deploy', steps: [step] }), /name in lowercase/);
  assert.throws(() => builder.renderOrchestration({ name: 'deploy', steps: [] }), /at least one step/);
  assert.throws(() => builder.renderOrchestration({ name: 'deploy', steps: [step, step] }), /Two steps/);
  assert.throws(() => builder.renderOrchestration({ name: 'deploy', steps: [Object.assign({}, step, { relation: 'require' })] }), /first step/);
  assert.throws(() => builder.renderOrchestration({ name: 'deploy', steps: [Object.assign({}, step, { sls: '' })] }), /name the state/);
  assert.throws(() => builder.renderOrchestration({ name: 'deploy', steps: [Object.assign({}, step, { target: '' })] }), /which minions/);
  assert.throws(() => builder.renderOrchestration({ name: 'deploy', steps: [{ id: 'b', kind: 'function', target: '*', fun: 'restart' }] }), /function to run/);
  assert.throws(() => builder.renderOrchestration({ name: 'deploy', steps: [{ id: 'w', kind: 'wait', tag: 'salt/minion/*/start', ids: '' }] }), /minions to wait for/);
  assert.throws(() => builder.checkFormula('orch'), { status: 400 });
});

const RUN_OUTPUT = JSON.stringify({ 'salt-master_master': {
  'salt_|-second_|-second_|-state': { __id__: 'second', __run_num__: 1, result: false, comment: 'Run failed on minions: web2',
    changes: { out: 'highstate', ret: { web2: { 'pkg_|-a_|-a_|-installed': { result: false, changes: {} }, 'file_|-b_|-b_|-managed': { result: true, changes: { diff: 'x' } } } } } },
  'salt_|-first_|-first_|-state': { __id__: 'first', __run_num__: 0, result: true, comment: 'States ran successfully. Updating salt-minion.',
    changes: { out: 'highstate', ret: { 'salt-minion': { 'pkg_|-a_|-a_|-installed': { result: true, changes: { nginx: { new: '1.24', old: '' } } } } } } },
  'salt_|-tell_|-cmd.run_|-function': { __id__: 'tell', __run_num__: 2, result: true, comment: 'Function ran successfully.', changes: { ret: { web2: '' } } },
} });

test("the orchestrate runner's output becomes a list of steps", () => {
  const run = builder.parseOrchestration(RUN_OUTPUT);
  assert.deepEqual(run.steps.map((step) => `${step.id} ${step.fun} ${step.result}`), ['first salt.state true', 'second salt.state false', 'tell salt.function true']);
  assert.deepEqual(run.steps[1].minions, [{ name: 'web2', text: '1 failed, 1 changed, 2 states', failed: true }]);
  assert.deepEqual(run.steps[0].minions, [{ name: 'salt-minion', text: '0 failed, 1 changed, 1 states', failed: false }]);
  const shown = builder.parseOrchestration(JSON.stringify({ 'salt-master_master': { first: { salt: ['state', { tgt: '*' }], __sls__: 'orch.deploy' }, second: { salt: [{ tgt: '*' }, 'function'], __sls__: 'orch.deploy' } } }));
  assert.deepEqual(shown.steps.map((step) => `${step.id} ${step.fun} ${step.result}`), ['first salt.state null', 'second salt.function null']);
  assert.deepEqual(builder.parseOrchestration(JSON.stringify({ 'salt-master_master': ["Rendering SLS 'base:orch.deploy' failed: found character that cannot start any token"] })).errors.length, 1);
  assert.deepEqual(builder.parseOrchestration(JSON.stringify({ outputter: 'highstate', data: { m_master: { 'salt_|-a_|-a_|-state': { result: true, __run_num__: 0 } } }, retcode: 0 })).steps.length, 1);
  assert.equal(builder.parseOrchestration('salt-run: command not found').parsed, false);
  assert.equal(builder.parseOrchestration('[WARNING ] something\n' + RUN_OUTPUT).steps.length, 3);
});

test('an orchestration file is checked, dry-run and run on the master', async (t) => {
  const config = makeConfig();
  const lab = fakeLab({ orchestrateOutput: RUN_OUTPUT, orchestrateCode: 1 });
  const { app, call } = await startApp(lab, config);
  t.after(() => app.close());

  let reply = await call('/api/builder/render', { kind: 'orchestrate', spec: { name: 'deploy', steps: [{ id: 'first', kind: 'state', target: '*', sls: 'web' }] } });
  assert.equal(reply.data.path, '/srv/salt/orch/deploy.sls');

  reply = await call('/api/builder/orchestrate', { path: '/srv/salt/orch/deploy.sls', mode: 'test' });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.command, "salt-run --out=json state.orchestrate 'orch.deploy' test=True");
  assert.equal(reply.data.ok, false);
  assert.equal(reply.data.steps.length, 3);
  reply = await call('/api/builder/orchestrate', { path: '/srv/salt/orch/deploy.sls', mode: 'run' });
  assert.equal(reply.data.command, "salt-run --out=json state.orchestrate 'orch.deploy'");
  reply = await call('/api/builder/orchestrate', { path: '/srv/salt/orch/deploy.sls', mode: 'check' });
  assert.equal(reply.data.command, "salt-run --out=json state.orchestrate_show_sls 'orch.deploy'");
  assert.equal(lab.commands[lab.commands.length - 1].vm, 'salt-master');

  assert.equal((await call('/api/builder/orchestrate', { path: '/srv/salt/web/init.sls', mode: 'run' })).status, 400);
  assert.equal((await call('/api/builder/orchestrate', { path: '/srv/salt/orch/deploy.sls', mode: 'destroy' })).status, 400);
  assert.equal((await call('/api/builder/orchestrate', { path: "/srv/salt/orch/x';reboot;'.sls", mode: 'run' })).status, 400);
});

// ---- what the model is taught about orchestration ------------------------------------------------------
test('the orchestration notes are chosen to fit the request', () => {
  const topic = knowledge.topicList().find((item) => item.id === 'orchestration');
  assert.equal(topic.sections.length, 13);
  const full = knowledge.fullText('orchestration');
  for (const fact of ['salt-run state.orchestrate orch.deploy', 'state.orchestrate_show_sls', '- salt: database', 'expect_minions', 'salt/minion/*/start', 'id_list', 'kwarg', 'onfail', "salt['saltutil.runner']('manage.up')", 'runner.state.orchestrate', 'state.soft_kill']) {
    assert.ok(full.includes(fact), fact);
  }
  assert.ok(knowledge.concerns('orchestration', 'How does orchestration work?'));
  assert.ok(knowledge.concerns('orchestration', 'what does salt.function do'));
  assert.ok(knowledge.concerns('orchestration', 'restart the web servers one at a time'));
  assert.ok(!knowledge.concerns('orchestration', 'install nginx on the minion'));

  const draft = knowledge.select('orchestration', 'apply web on one minion then the other', { forDraft: true, maxChars: 6400 });
  for (const title of ['salt.state: apply states on minions', 'salt.function: run one function on minions', 'Order, requisites and stopping on failure', 'Mistakes that are easy to make']) {
    assert.ok(draft.titles.includes(title), title);
  }
  assert.ok(draft.text.length <= 6400);
  const wait = knowledge.select('orchestration', 'how do I wait until a minion is back after a reboot?', { maxChars: 4800, maxSections: 4 });
  assert.ok(wait.titles.includes('salt.wait_for_event: wait for minions to report'));
  assert.ok(wait.titles.length <= 4);
  assert.ok(knowledge.select('orchestration', 'zzz', { maxChars: 3000 }).titles.length > 0, 'a vague question still gets the basics');
});

test('the model drafts an orchestration with the notes, the minions and the state names in front of it', async (t) => {
  const answer = { text: 'Updates one minion, then the other.\n```yaml\nfirst:\n  salt.state:\n    - tgt: salt-minion\n    - sls: web\nextra:\n  pkg.installed:\n    - name: curl\nodd:\n  salt.teleport:\n    - tgt: web2\n```' };
  const seen = [];
  const model = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/models') return res.end(JSON.stringify({ data: [{ id: 'Qwen3-4B-GGUF' }] }));
      seen.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.end(JSON.stringify({ choices: [{ message: { content: answer.text } }] }));
    });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  const config = makeConfig({ llmBaseUrl: `http://127.0.0.1:${model.address().port}/api/v1` });
  const { app, call } = await startApp(fakeLab(), config);
  t.after(() => { app.close(); model.close(); });

  let reply = await call('/api/builder/draft', { kind: 'orchestrate', prompt: 'apply web on salt-minion, then on web2', minions: ['salt-minion', 'web2', 'bad name;'], states: ['web', 'labtest', 'orch.old', 'top'] });
  assert.equal(reply.status, 200);
  assert.ok(reply.data.content.startsWith('first:\n  salt.state:'));
  assert.ok(reply.data.shown.includes('Orchestration: Order, requisites and stopping on failure'));
  assert.match(reply.data.warnings.join(' | '), /salt\.teleport, which Salt does not have/);
  assert.match(reply.data.warnings.join(' | '), /pkg\.installed directly.*would run on the master itself/);
  const system = seen[0].messages[0].content;
  assert.match(system, /Task: write one orchestration file\./);
  assert.match(system, /## salt\.state: apply states on minions/);
  assert.match(system, /Minions: salt-minion, web2\n/);
  assert.match(system, /State files that exist \(use these names with "- sls:"\): web, labtest\n?/);
  assert.ok(!system.includes('bad name'));

  answer.text = 'Use salt.wait_for_event with the tag salt/minion/*/start.';
  reply = await call('/api/builder/explain', { question: 'In orchestration, how do I wait for a reboot?' });
  assert.ok(reply.data.shown.includes('Orchestration: salt.wait_for_event: wait for minions to report'));
  assert.match(seen[1].messages[0].content, /Reference notes on orchestration:/);
  assert.match(seen[1].messages[0].content, /id_list/);

  reply = await call('/api/builder/knowledge');
  assert.equal(reply.data.topics[0].id, 'orchestration');
  assert.ok(reply.data.topics[0].text.length > 8000);

  // The Assistant tab gets the notes as well when the request is about orchestration.
  assert.match(assistant.stateNotes(config, 'explain orchestration to me'), /Notes on orchestration/);
  assert.equal(assistant.stateNotes(config, 'is the minion up?'), '');
});
