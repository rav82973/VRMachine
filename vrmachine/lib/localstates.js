'use strict';
// "Git-Save" in the State Builder: keeps a copy of the file in the editor in the "states" folder of
// this kit (next to vrmachine/), which is part of the Git repository. When the kit is a Git clone, the
// copy is also committed there. Nothing is pushed: sending commits to GitHub stays with the user.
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
    execFile('git', ['-C', folder].concat(args), { timeout: (options && options.timeoutMs) || 20000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, missing: Boolean(error && error.code === 'ENOENT'), code: error ? error.code : 0, out: String(stdout || '').trim(), err: String(stderr || '').trim() });
    });
  });
}

// save({ statesDir, masterPath, content, commit }) -> { file, relative, saved, changed, git: { state, text } }
// git.state: 'committed' | 'unchanged' | 'not-a-clone' | 'no-git' | 'failed' | 'skipped'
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
    result.git = { state: 'no-git', text: 'Git is not installed on this PC, so nothing was committed.' };
    return result;
  }
  if (!inside.ok || inside.out !== 'true') {
    result.git = { state: 'not-a-clone', text: 'This folder is not a Git clone of the repository, so nothing was committed. Clone the repository and run VRMachine from the clone to have Git-Save commit for you.' };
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
  result.git = { state: 'committed', text: `Committed as ${head.out || 'a new commit'}: "${message}". It is not pushed; push from your Git tool when you are ready.`, commit: head.out };
  return result;
}

module.exports = { place, save, FOLDERS };
