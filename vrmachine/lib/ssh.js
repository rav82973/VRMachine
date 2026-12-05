'use strict';
// SSH access to the lab VMs with the login from vrmachine.config.json: either root,
// or a user with password-less sudo (the account cloud-init creates). In the second
// case every command VRMachine runs itself is passed through sudo.
// Host keys are not checked: these are throwaway lab VMs on the PC's private
// Hyper-V network, and they get new keys every time they are rebuilt.

const { Client } = require('ssh2');
const { sq } = require('./salt');

const MAX_OUTPUT = 4 * 1024 * 1024;

function friendly(err, target) {
  let message;
  if (err.level === 'client-authentication') {
    message = target.user === 'root'
      ? `${target.name}: root login was refused. Check rootPassword in vrmachine.config.json, or run 2-Build-Lab.cmd again to set it on the VM.`
      : `${target.name}: login as ${target.user} was refused. Check sshUser and sshPassword in vrmachine.config.json. The account is created by cloud-init when the VM is built, so run 4-Rebuild-Lab.cmd if the VM is older than that setting.`;
  } else if (['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(err.code) || err.level === 'client-timeout') {
    message = `${target.name}: cannot reach ${target.host} on SSH port ${target.port}. Is the VM running?`;
  } else {
    message = `${target.name}: SSH error: ${err.message}`;
  }
  const failure = new Error(message);
  failure.status = 502;
  return failure;
}

// Commands need root. When the login is another user, run them through sudo.
function elevate(target, command) {
  return target.user === 'root' ? command : 'sudo -n bash -c ' + sq(command);
}

// target: { name, host, port, user, password }
function connect(target) {
  return new Promise((resolve, reject) => {
    if (!target.password && !target.privateKey) {
      const failure = new Error(`There is no password or SSH key for ${target.user}. Check vrmachine.config.json.`);
      failure.status = 500;
      return reject(failure);
    }
    const conn = new Client();
    let settled = false;
    conn.on('ready', () => {
      settled = true;
      resolve(conn);
    });
    conn.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      finish(prompts.map(() => target.password || ''));
    });
    conn.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(friendly(err, target));
      }
    });
    conn.connect({
      host: target.host,
      port: target.port || 22,
      username: target.user,
      password: target.password || undefined,
      privateKey: target.privateKey || undefined,    // the lab key, when the kit has one
      tryKeyboard: !!target.password,
      readyTimeout: 12000,
      keepaliveInterval: 15000,
    });
  });
}

function execOn(conn, command, options) {
  const timeoutMs = (options && options.timeoutMs) || 60000;
  return new Promise((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      const failure = new Error(`The command did not finish within ${Math.round(timeoutMs / 1000)} seconds.`);
      failure.status = 504;
      reject(failure);
      conn.end();
    }, timeoutMs);
    conn.exec(command, (err, stream) => {
      if (err) {
        finished = true;
        clearTimeout(timer);
        return reject(err);
      }
      const out = [];
      const errOut = [];
      let size = 0;
      const collect = (bucket) => (chunk) => {
        // options.onOutput receives output as it arrives (used for long, chatty commands).
        if (options && options.onOutput) return options.onOutput(chunk);
        size += chunk.length;
        if (size <= MAX_OUTPUT) bucket.push(chunk);
      };
      stream.on('data', collect(out));
      stream.stderr.on('data', collect(errOut));
      // options.input is sent to the command's standard input (used to pipe helper scripts).
      stream.end(options && options.input !== undefined ? options.input : undefined);
      stream.on('close', (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({
          code: typeof code === 'number' ? code : -1,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(errOut).toString('utf8'),
          truncated: size > MAX_OUTPUT,
        });
      });
    });
  });
}

// Run one command on a VM.
async function run(target, command, options) {
  const conn = await connect(target);
  try {
    return await execOn(conn, elevate(target, command), options);
  } finally {
    conn.end();
  }
}

// Run several commands over one connection: session(target, async (exec) => { await exec('...'); })
async function session(target, fn) {
  const conn = await connect(target);
  try {
    return await fn((command, options) => execOn(conn, elevate(target, command), options));
  } finally {
    conn.end();
  }
}

// Open an interactive shell as the login user, or as root when asRoot is set
// (through "sudo -i" when the login user is not root). Resolves to { conn, stream }.
async function shell(target, size, asRoot) {
  const conn = await connect(target);
  const pty = { term: 'xterm-256color', cols: size.cols, rows: size.rows };
  return new Promise((resolve, reject) => {
    const done = (err, stream) => {
      if (err) {
        conn.end();
        return reject(friendly(err, target));
      }
      resolve({ conn, stream });
    };
    if (asRoot && target.user !== 'root') conn.exec('sudo -i', { pty }, done);
    else conn.shell(pty, done);
  });
}

// Start a long-running command and hand back its output stream: { conn, stream }.
// A terminal is requested so that the command stops when the connection closes.
async function stream(target, command) {
  const conn = await connect(target);
  return new Promise((resolve, reject) => {
    conn.exec(elevate(target, command), { pty: { term: 'dumb', cols: 4000, rows: 50 } }, (err, channel) => {
      if (err) {
        conn.end();
        return reject(friendly(err, target));
      }
      resolve({ conn, stream: channel });
    });
  });
}

module.exports = { run, session, shell, stream };
