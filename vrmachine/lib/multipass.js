'use strict';
// Thin wrapper around the multipass command line (list, start, stop, restart).

const { execFile } = require('child_process');

const ACTIONS = new Set(['start', 'stop', 'restart']);

function binary() {
  return process.env.VRM_MULTIPASS || 'multipass';
}

function run(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(binary(), args, { timeout: timeoutMs || 120000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          let message;
          if (err.code === 'ENOENT') {
            message = 'The multipass command was not found. Run 1-Install-Prerequisites.cmd, then start VRMachine again.';
          } else if (err.killed) {
            message = `multipass ${args.join(' ')} took too long and was stopped.`;
          } else {
            message = (String(stderr).trim() || err.message).split('\n').slice(-3).join(' ');
          }
          const failure = new Error(message);
          failure.status = 502;
          return reject(failure);
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      });
  });
}

// Returns [{ name, state, ipv4: [..], release }]
async function list() {
  const { stdout } = await run(['list', '--format', 'json'], 30000);
  let data;
  try {
    data = JSON.parse(stdout);
  } catch (err) {
    const failure = new Error('multipass list did not return JSON: ' + stdout.slice(0, 200));
    failure.status = 502;
    throw failure;
  }
  return (data.list || []).map((vm) => ({
    name: String(vm.name),
    state: String(vm.state || 'Unknown'),
    ipv4: Array.isArray(vm.ipv4) ? vm.ipv4.map(String) : [],
    release: String(vm.release || ''),
  }));
}

async function action(name, verb) {
  if (!ACTIONS.has(verb)) {
    const failure = new Error(`Unknown VM action '${verb}'`);
    failure.status = 400;
    throw failure;
  }
  await run([verb, name], 300000);
}

module.exports = { list, action, ACTIONS };
