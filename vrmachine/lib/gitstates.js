'use strict';
// Git source control for /srv/salt on the master. The work is done by
// scripts/git-states.py, which is piped to "python3 -" on the master over SSH.

const fs = require('fs');
const path = require('path');
const { sq } = require('./salt');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'git-states.py');

function fail(status, message) {
  const failure = new Error(message);
  failure.status = status;
  return failure;
}

function text(value, limit) {
  const clean = String(value === undefined || value === null ? '' : value).trim();
  if (clean.length > limit) throw fail(400, 'That value is too long.');
  return clean;
}

// run(args) executes the helper with those arguments and returns { message, status }.
async function call(ssh, target, args, timeoutMs) {
  const command = 'python3 - ' + args.map(sq).join(' ');
  const exec = await ssh.run(target, command, { input: fs.readFileSync(SCRIPT), timeoutMs: timeoutMs || 150000 });
  let reply;
  try {
    reply = JSON.parse(exec.stdout.trim());
  } catch (err) {
    throw fail(502, 'The Git helper on the master did not answer properly: ' + (exec.stderr.trim() || exec.stdout.trim() || 'no output').slice(0, 300));
  }
  if (!reply.ok) {
    const failure = fail(409, reply.error || 'The Git command failed.');
    failure.extra = { status: reply.status || null };
    throw failure;
  }
  return { message: reply.message || '', status: reply.status };
}

function status(ssh, target) {
  return call(ssh, target, ['status'], 30000);
}

function connect(ssh, target, body) {
  const url = text(body.url, 500);
  const branch = text(body.branch, 100) || 'main';
  if (!url) throw fail(400, 'Enter the repository address.');
  return call(ssh, target, ['connect', url, branch, text(body.name, 100), text(body.email, 200)]);
}

// Create the master's SSH key (if needed) so its public half can be added to the repository.
function key(ssh, target) {
  return call(ssh, target, ['key'], 30000);
}

function pull(ssh, target) {
  return call(ssh, target, ['pull']);
}

function commit(ssh, target, body) {
  const message = text(body.message, 500);
  if (!message) throw fail(400, 'Write a short commit message.');
  return call(ssh, target, ['commit', message]);
}

function disconnect(ssh, target) {
  return call(ssh, target, ['disconnect'], 30000);
}

module.exports = { status, key, connect, pull, commit, disconnect };
