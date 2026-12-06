'use strict';
// "Git-Save" in the State Builder: keeps a copy of the file in the editor in the "states" folder of
// this kit (next to vrmachine/), which is part of the Git repository. When the kit is a Git clone, the
// copy is also committed there and pushed to the repository it was cloned from (origin), so the state
// ends up on GitHub. Git signs in the way it always does on this PC; VRMachine never sees a password.
//
//   /srv/salt/web/init.sls      ->  states/web/init.sls
//   /srv/pillar/secrets.sls     ->  states/_pillar/secrets.sls
//   /srv/reactor/restart.sls    ->  states/_reactor/restart.sls

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const builder = require('./statebuilder');

const FOLDERS = { '/srv/salt': '', '/srv/pillar': '_pillar', '/srv/reactor': '_reactor' };

function bad(message, status) {
  const failure = new Error(message);
  failure.status = status || 400;
  return failure;
}

// Where a file of the master belongs in the states folder: { relative: 'web/init.sls', parts: [...] }
function place(masterPath) {
  const checked = builder.checkPath(masterPath, true);
  const prefix = FOLDERS[checked.root.path];
  if (prefix === undefined) throw bad('Only files under /srv/salt, /srv/pillar and /srv/reactor can be kept in the states folder.');
  const parts = (prefix ? [prefix] : []).concat(checked.parts);
  return { relative: parts.join('/'), parts };
}

function git(folder, args, options) {
  return new Promise((resolve) => {
    // GIT_TERMINAL_PROMPT=0: Git must never wait for an answer in a console nobody is looking at.
    const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' });
    execFile('git', ['-C', folder].concat(args), { timeout: (options && options.timeoutMs) || 20000, windowsHide: true, maxBuffer: 1024 * 1024, env }, (error, stdout, stderr) => {
      resolve({ ok: !error, missing: Boolean(error && error.code === 'ENOENT'), code: error ? error.code : 0, out: String(stdout || '').trim(), err: String(stderr || '').trim() });
    });
  });
}

// Send what is committed to the repository the clone came from. Returns { pushed, text }.
async function publish(folder) {
  const remotes = await git(folder, ['remote']);
  if (!remotes.out.split(/\s+/).includes('origin')) {
    return { pushed: false, text: 'This clone has no remote called "origin", so nothing was pushed.' };
  }
  const branch = (await git(folder, ['rev-parse', '--abbrev-ref', 'HEAD'])).out;
  if (!branch || branch === 'HEAD') return { pushed: false, text: 'The clone is not on a branch, so nothing was pushed.' };
  let push = await git(folder, ['push', 'origin', `HEAD:refs/heads/${branch}`], { timeoutMs: 120000 });
  if (!push.ok && /rejected|non-fast-forward|fetch first/i.test(push.err)) {
    // The repository has commits this clone does not have yet: fetch them, put ours on top, try again.
    const pull = await git(folder, ['pull', '--rebase', '--autostash', 'origin', branch], { timeoutMs: 120000 });
    if (!pull.ok) {
      await git(folder, ['rebase', '--abort']);
      return { pushed: false, text: `The repository has newer commits, and they could not be combined with yours automatically. Run "git pull" in the kit folder, then press Git-Save again. Git said: ${(pull.err || pull.out).slice(0, 200)}` };
    }
    push = await git(folder, ['push', 'origin', `HEAD:refs/heads/${branch}`], { timeoutMs: 120000 });
  }
  if (push.ok) return { pushed: true, branch, text: `Pushed to the branch "${branch}" of the repository.` };
  const why = (push.err || push.out).replace(/\s+/g, ' ').slice(0, 300);
  const signIn = /auth|credential|terminal prompts disabled|could not read Username|403|401|denied/i.test(why);
  return {
    pushed: false,
    text: signIn
      ? 'It is committed on this PC but not pushed, because Git is not signed in to the repository. Open a terminal in the kit folder, run "git push" once and sign in; after that Git-Save pushes by itself.'
      : `It is committed on this PC but could not be pushed. Git said: ${why}`,
  };
}

// save({ statesDir, masterPath, content, commit, push }) -> { file, relative, saved, changed, git: { state, text } }
// git.state: 'pushed' | 'committed' (not pushed) | 'unchanged' | 'not-a-clone' | 'no-git' | 'failed' | 'skipped'
async function save(options) {
  const statesDir = path.resolve(options.statesDir);
  const spot = place(options.masterPath);
  const text = String(options.content === undefined || options.content === null ? '' : options.content).replace(/\r\n?/g, '\n');
  if (!text.trim()) throw bad('The editor is empty. There is nothing to save.');
  if (Buffer.byteLength(text, 'utf8') > builder.MAX_FILE) throw bad('The file is too large for the states folder (more than 200 KB).');
  const file = path.resolve(statesDir, ...spot.parts);
  if (file !== statesDir && !file.startsWith(statesDir + path.sep)) throw bad('That path leaves the states folder.');
  let before = null;
  try {
    before = fs.readFileSync(file, 'utf8');
  } catch (err) {
    before = null;
  }
  const final = text.endsWith('\n') ? text : text + '\n';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, final);
  } catch (err) {
    throw bad('The file could not be written to the states folder: ' + err.message, 500);
  }
  const result = { file, relative: 'states/' + spot.relative, saved: true, changed: before !== final, git: { state: 'skipped', text: '' } };
  if (options.commit === false) return result;

  const inside = await git(statesDir, ['rev-parse', '--is-inside-work-tree']);
  if (inside.missing) {
    result.git = { state: 'no-git', text: 'Git is not installed on this PC, so nothing was committed. Run 1-Install-Prerequisites.cmd, which installs it, and start VRMachine again.' };
    return result;
  }
  if (!inside.ok || inside.out !== 'true') {
    result.git = { state: 'not-a-clone', text: 'This folder is not a Git clone of the repository, so nothing was committed. Clone the repository and run VRMachine from the clone to have Git-Save commit and push for you.' };
    return result;
  }
  const added = await git(statesDir, ['add', '--', file]);
  if (!added.ok) {
    result.git = { state: 'failed', text: 'Git could not add the file: ' + (added.err || added.out).slice(0, 300) };
    return result;
  }
  const staged = await git(statesDir, ['diff', '--cached', '--quiet', '--', file]);
  if (staged.ok) {      // exit code 0: nothing differs from the last commit
    result.git = { state: 'unchanged', text: 'Git already has this version of the file; nothing new to commit.' };
    if (options.push === false) return result;
    // An earlier Git-Save may have committed without getting through to the repository: send it now.
    const ahead = await git(statesDir, ['rev-list', '--count', '@{upstream}..HEAD']);
    if (ahead.ok && Number(ahead.out) > 0) {
      const sent = await publish(statesDir);
      result.git = { state: sent.pushed ? 'pushed' : 'unchanged', text: `Git already has this version of the file. ${sent.pushed ? 'An earlier commit was still waiting: ' + sent.text : sent.text}` };
    }
    return result;
  }
  const message = `Save ${result.relative} from the State Builder`;
  const committed = await git(statesDir, ['commit', '-m', message, '--', file]);
  if (!committed.ok) {
    const why = (committed.err || committed.out).slice(0, 400);
    result.git = { state: 'failed', text: /user\.(name|email)|identity/i.test(why)
      ? 'Git does not know who you are yet, so it did not commit. Run "git config user.name" and "git config user.email" once, then press Git-Save again.'
      : 'Git could not commit the file: ' + why };
    return result;
  }
  const head = await git(statesDir, ['rev-parse', '--short', 'HEAD']);
  const done = `Committed as ${head.out || 'a new commit'}: "${message}".`;
  if (options.push === false) {
    result.git = { state: 'committed', text: `${done} It is not pushed.`, commit: head.out };
    return result;
  }
  const sent = await publish(statesDir);
  const after = await git(statesDir, ['rev-parse', '--short', 'HEAD']);
  result.git = { state: sent.pushed ? 'pushed' : 'committed', text: `${sent.pushed ? done.replace(head.out, after.out || head.out) : done} ${sent.text}`, commit: after.out || head.out };
  return result;
}

module.exports = { place, save, FOLDERS };
