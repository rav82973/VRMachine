'use strict';
// Tests for Git-Save: a copy of the editor's file in the kit's "states" folder, committed when that
// folder is part of a Git clone. The Git tests use a throw-away repository; nothing is pushed anywhere.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createApp } = require('../server');
const localStates = require('../lib/localstates');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-gitsave-'));
let hasGit = true;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch (err) {
  hasGit = false;
}
const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8' }).trim();

test('every file of the master has one place in the states folder', () => {
  const where = (file) => localStates.place(file).relative;
  assert.equal(where('/srv/salt/web/init.sls'), 'web/init.sls');
  assert.equal(where('/srv/salt/web/files/index.html'), 'web/files/index.html');
  assert.equal(where('/srv/salt/beacons/disk.sls'), 'beacons/disk.sls');
  assert.equal(where('/srv/salt/orch/deploy.sls'), 'orch/deploy.sls');
  assert.equal(where('/srv/salt/_beacons/site_down.py'), '_beacons/site_down.py');
  assert.equal(where('/srv/pillar/app.sls'), '_pillar/app.sls');
  assert.equal(where('/srv/reactor/restart.sls'), '_reactor/restart.sls');
  for (const wrong of ['', '/etc/passwd', '/srv/salt', '/srv/salt/../../etc/passwd', '/srv/salt/web/../../x.sls', '/srv/salt/web/.git/config', '/srv/salt/a b.sls', 'web/init.sls', '/srv/salt/web/init.sls\n/etc/x', null]) {
    assert.throws(() => localStates.place(wrong), { status: 400 }, String(wrong));
  }
});

test('outside a Git clone the file is saved and nothing is committed', { skip: !hasGit && 'git is not installed' }, async () => {
  const statesDir = path.join(fs.mkdtempSync(path.join(work, 'plain-')), 'states');
  const saved = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\r\n  test.nop: []' });
  assert.deepEqual([saved.relative, saved.changed, saved.git.state], ['states/web/init.sls', true, 'not-a-clone']);
  assert.match(saved.git.text, /not a Git clone/);
  assert.equal(fs.readFileSync(path.join(statesDir, 'web', 'init.sls'), 'utf8'), 'a:\n  test.nop: []\n');
  const again = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\n  test.nop: []\n' });
  assert.equal(again.changed, false);
  await assert.rejects(localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: '  \n' }), /editor is empty/);
  await assert.rejects(localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'x'.repeat(201 * 1024) }), /too large/);
  await assert.rejects(localStates.save({ statesDir, masterPath: '/srv/salt/../x.sls', content: 'a: 1' }), { status: 400 });
  assert.deepEqual(fs.readdirSync(statesDir), ['web']);
});

test('inside a Git clone the file is committed, once per change, and only that file', { skip: !hasGit && 'git is not installed' }, async () => {
  const repo = fs.mkdtempSync(path.join(work, 'repo-'));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repo, 'README.md'), 'kit\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'start');
  fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'work in progress\n');      // somebody's own uncommitted work
  const statesDir = path.join(repo, 'states');

  let saved = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\n  test.nop: []\n' });
  assert.equal(saved.git.state, 'committed');
  assert.match(saved.git.text, /^Committed as [0-9a-f]{7,}: "Save states\/web\/init\.sls from the State Builder"\. This clone has no remote called "origin", so nothing was pushed\.$/);
  assert.equal(git(repo, 'log', '--format=%s', '-1'), 'Save states/web/init.sls from the State Builder');
  assert.equal(git(repo, 'show', '--name-only', '--format=', 'HEAD'), 'states/web/init.sls');
  assert.match(git(repo, 'status', '--porcelain'), /^\?\? unrelated\.txt$/, 'other work in the clone is left alone');

  saved = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\n  test.nop: []\n' });
  assert.deepEqual([saved.changed, saved.git.state], [false, 'unchanged']);
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '2');

  saved = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\n  test.nop: []\nb:\n  test.nop: []\n' });
  assert.equal(saved.git.state, 'committed');
  saved = await localStates.save({ statesDir, masterPath: '/srv/reactor/restart.sls', content: 'r:\n  local.test.ping:\n    - tgt: x\n' });
  assert.equal(git(repo, 'show', '--name-only', '--format=', 'HEAD'), 'states/_reactor/restart.sls');
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '4');
  // with commit: false the file is written and Git is not asked
  saved = await localStates.save({ statesDir, masterPath: '/srv/pillar/app.sls', content: 'k: v\n', commit: false });
  assert.equal(saved.git.state, 'skipped');
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '4');
});

test('the Git-Save route writes into the states folder it was given and nowhere else', { skip: !hasGit && 'git is not installed' }, async (t) => {
  const statesDir = path.join(fs.mkdtempSync(path.join(work, 'route-')), 'states');
  const config = {
    masterVm: 'salt-master', minionVm: 'salt-minion', sshUser: 'demouser', sshPassword: 'test-only-password', rootPassword: '',
    uiPort: 0, sshPort: 22, llmBaseUrl: '', llmModel: '', keyPath: '', dataDir: fs.mkdtempSync(path.join(work, 'data-')),
  };
  const used = [];
  const app = createApp({ config, statesDir, multipass: { ACTIONS: new Set(), list: async () => [] }, ssh: { run: async (target, command) => { used.push(command); return { code: 127, stdout: '', stderr: '' }; } } });
  const port = await app.listen();
  t.after(() => app.close());
  const call = async (body, token) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/builder/git-save`, { method: 'POST', headers: { 'X-VRM-Token': token === undefined ? app.token : token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  let reply = await call({ path: '/srv/salt/secure/init.sls', content: 'harden_x:\n  test.nop: []\n' });
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.relative, reply.data.changed, reply.data.git.state], ['states/secure/init.sls', true, 'not-a-clone']);
  assert.equal(JSON.stringify(reply.data).includes(statesDir), false, 'the folder\'s full path on the PC is not sent to the page');
  assert.equal(fs.readFileSync(path.join(statesDir, 'secure', 'init.sls'), 'utf8'), 'harden_x:\n  test.nop: []\n');
  assert.equal((await call({ path: '/etc/passwd', content: 'x' })).status, 400);
  assert.equal((await call({ path: '/srv/salt/web/../../../x', content: 'x' })).status, 400);
  assert.equal((await call({ path: '/srv/salt/web/init.sls', content: '' })).status, 400);
  assert.equal((await call({ path: '/srv/salt/web/init.sls', content: 'a: 1' }, 'wrong')).status, 401);
  assert.deepEqual(fs.readdirSync(statesDir), ['secure']);
  assert.deepEqual(used, [], 'nothing is run on the master');
});

test('a clone with a repository behind it gets the commit pushed, also when the repository moved on', { skip: !hasGit && 'git is not installed' }, async () => {
  const base = fs.mkdtempSync(path.join(work, 'remote-'));
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const clone = (name) => {
    const folder = path.join(base, name);
    execFileSync('git', ['clone', '-q', origin, folder], { stdio: 'ignore' });
    git(folder, 'config', 'user.name', 'Test');
    git(folder, 'config', 'user.email', 'test@example.invalid');
    return folder;
  };
  const seed = clone('seed');
  git(seed, 'checkout', '-q', '-b', 'main');
  fs.mkdirSync(path.join(seed, 'states'));
  fs.writeFileSync(path.join(seed, 'states', 'README.md'), 'states\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'start');
  git(seed, 'push', '-q', 'origin', 'main');
  const pc = clone('pc');
  const statesDir = path.join(pc, 'states');
  const remoteLog = () => git(origin, 'log', '--format=%s', 'main').split('\n');

  let saved = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\n  test.nop: []\n' });
  assert.equal(saved.git.state, 'pushed');
  assert.match(saved.git.text, /^Committed as [0-9a-f]{7,}: "Save states\/web\/init\.sls from the State Builder"\. Pushed to the branch "main" of the repository\.$/);
  assert.deepEqual(remoteLog(), ['Save states/web/init.sls from the State Builder', 'start']);
  assert.equal(git(origin, 'show', 'main:states/web/init.sls'), 'a:\n  test.nop: []');

  // somebody else pushed in the meantime (a merged pull request, say): ours goes on top
  fs.writeFileSync(path.join(seed, 'other.txt'), 'x\n');
  git(seed, 'pull', '-q', 'origin', 'main');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'someone else');
  git(seed, 'push', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(pc, 'notes.txt'), 'my own unfinished work\n');
  saved = await localStates.save({ statesDir, masterPath: '/srv/salt/beacons/disk.sls', content: 'b:\n  test.nop: []\n' });
  assert.equal(saved.git.state, 'pushed', saved.git.text);
  assert.deepEqual(remoteLog(), ['Save states/beacons/disk.sls from the State Builder', 'someone else', 'Save states/web/init.sls from the State Builder', 'start']);
  assert.equal(fs.readFileSync(path.join(pc, 'notes.txt'), 'utf8'), 'my own unfinished work\n');
  assert.equal(git(pc, 'rev-parse', '--short', 'HEAD'), saved.git.commit);

  // the repository cannot be reached: the commit stays on the PC and goes out with the next Git-Save
  git(pc, 'remote', 'set-url', 'origin', path.join(base, 'gone.git'));
  saved = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\n  test.nop: []\nc:\n  test.nop: []\n' });
  assert.equal(saved.git.state, 'committed');
  assert.match(saved.git.text, /committed on this PC but could not be pushed/);
  git(pc, 'remote', 'set-url', 'origin', origin);
  saved = await localStates.save({ statesDir, masterPath: '/srv/salt/web/init.sls', content: 'a:\n  test.nop: []\nc:\n  test.nop: []\n' });
  assert.equal(saved.git.state, 'pushed');
  assert.match(saved.git.text, /An earlier commit was still waiting: Pushed to the branch "main"/);
  assert.equal(remoteLog().length, 5);
  // push: false keeps it local
  saved = await localStates.save({ statesDir, masterPath: '/srv/salt/x/init.sls', content: 'x: 1\n', push: false });
  assert.deepEqual([saved.git.state, remoteLog().length], ['committed', 5]);
});
