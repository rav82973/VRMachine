'use strict';
// Builds the salt command lines that run on the master, and reads their JSON output.

const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/;
const STATE_NAME = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const MINION_ID = /^[A-Za-z0-9._-]+$/;

function bad(message) {
  const failure = new Error(message);
  failure.status = 400;
  return failure;
}

// Quote one argument for a POSIX shell.
function sq(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function checkTarget(target) {
  if (typeof target !== 'string' || !target.trim()) throw bad('Enter a target, for example * or salt-minion.');
  if (target.length > 200) throw bad('The target is too long.');
  if (target.startsWith('-')) throw bad('The target cannot start with a dash.');
  return target.trim();
}

function checkTimeout(value, fallback) {
  const seconds = Number(value === undefined ? fallback : value);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 900) throw bad('The timeout must be between 1 and 900 seconds.');
  return seconds;
}

// salt '<target>' <function> [args...]
function runCommand({ target, fun, args, timeout }) {
  const cleanTarget = checkTarget(target);
  if (typeof fun !== 'string' || !FUNCTION_NAME.test(fun)) {
    throw bad('Enter a Salt function such as test.ping or cmd.run.');
  }
  const list = Array.isArray(args) ? args : [];
  if (list.length > 40 || list.some((arg) => typeof arg !== 'string' || arg.length > 4000)) {
    throw bad('Too many arguments, or an argument is too long.');
  }
  const seconds = checkTimeout(timeout, 30);
  // "--" keeps arguments that start with a dash from being read as salt options.
  const parts = ['salt', '--out=json', '--static', `--timeout=${seconds}`, '--', sq(cleanTarget), sq(fun)].concat(list.map(sq));
  return { command: parts.join(' '), seconds };
}

// salt '<target>' state.apply <state> [test=True]
function applyCommand({ target, state, test, timeout }) {
  if (typeof state !== 'string' || !STATE_NAME.test(state)) {
    throw bad('Pick a state to apply.');
  }
  const args = [state];
  if (test) args.push('test=True');
  return runCommand({ target, fun: 'state.apply', args, timeout: timeout === undefined ? 300 : timeout });
}

// "./web/nginx.sls" -> "web.nginx", "./labtest/init.sls" -> "labtest". top.sls is skipped.
function statesFromFind(stdout) {
  const states = [];
  for (const line of String(stdout).split('\n')) {
    let file = line.trim().replace(/^\.\//, '');
    if (!file.endsWith('.sls')) continue;
    let name = file.slice(0, -4);
    if (name === 'top') continue;
    if (name.endsWith('/init')) name = name.slice(0, -5);
    name = name.split('/').join('.');
    if (STATE_NAME.test(name)) states.push({ name, file: '/srv/salt/' + file });
  }
  states.sort((a, b) => a.name.localeCompare(b.name));
  return states;
}

// Shell snippet that prints the .sls file behind a state name.
function stateFileCommand(name) {
  if (typeof name !== 'string' || !STATE_NAME.test(name)) throw bad('Unknown state name.');
  const base = '/srv/salt/' + name.split('.').join('/');
  return `if [ -f ${sq(base + '.sls')} ]; then cat ${sq(base + '.sls')}; elif [ -f ${sq(base + '/init.sls')} ]; then cat ${sq(base + '/init.sls')}; else exit 3; fi`;
}

function keyCommand(action, id) {
  const flags = { accept: '-a', delete: '-d', reject: '-r' };
  if (!flags[action]) throw bad('Unknown key action.');
  if (typeof id !== 'string' || !MINION_ID.test(id)) throw bad('That is not a valid minion id.');
  return `salt-key -y ${flags[action]} ${sq(id)}`;
}

// Turn the result of an SSH command that ran salt into what the UI shows.
function parseResult(command, exec) {
  let result = null;
  let parsed = false;
  const text = exec.stdout.trim();
  if (text) {
    try {
      result = JSON.parse(text);
      parsed = true;
    } catch (err) {
      parsed = false;
    }
  }
  return {
    ok: exec.code === 0 && parsed,
    code: exec.code,
    command,
    result,
    raw: parsed ? '' : exec.stdout,
    stderr: exec.stderr.trim(),
  };
}

module.exports = {
  sq, runCommand, applyCommand, statesFromFind, stateFileCommand, keyCommand, parseResult, MINION_ID,
};
