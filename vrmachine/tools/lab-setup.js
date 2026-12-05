'use strict';
// Sets up Salt inside the two lab VMs and runs the lab tests.
//
//   node tools/lab-setup.js --master-ip <ip> --minion-ip <ip> [--test-only] [--minion-created] [--config <file>]
//
// Setup-SaltLab.ps1 creates the VMs with Multipass and then calls this tool. It
// talks to the VMs over SSH as the account that cloud-init created (sshUser),
// using the lab key or the password, and becomes root with sudo. It does not
// use "multipass exec", which can stop responding on Windows.

const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../lib/config');
const realSsh = require('../lib/ssh');
const { sq } = require('../lib/salt');

const KIT_DIR = path.join(__dirname, '..', '..');
const REMOTE = '/opt/vrmachine-lab';
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function listFiles(dir, prefix) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...listFiles(path.join(dir, entry.name), relative));
    else if (entry.isFile()) found.push(relative);
  }
  return found.sort();
}

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// options: { config, masterIp, minionIp, testOnly, minionCreated, kitDir, ssh, log, retryDelayMs }
// Resolves to the exit code of the lab tests (0 = everything passed).
async function runSetup(options) {
  const config = options.config;
  const ssh = options.ssh || realSsh;
  const kitDir = options.kitDir || KIT_DIR;
  const log = options.log || ((text) => process.stdout.write(text));
  const step = (text) => log(`\n==> ${text}\n`);
  const master = config.masterVm;
  const minion = config.minionVm;
  const lts = String(config.saltLts || '3008');

  if (!config.sshUser) {
    throw new Error('sshUser is empty in vrmachine.config.json. The build logs in with the account that cloud-init creates.');
  }
  if (!/^30\d\d$/.test(lts)) throw new Error('saltLts in vrmachine.config.json must look like 3008 or 3006.');
  for (const ip of [options.masterIp, options.minionIp]) {
    if (!IPV4.test(String(ip || ''))) throw new Error(`'${ip}' is not an IP address.`);
  }

  let key = null;
  try {
    if (config.keyPath) key = fs.readFileSync(config.keyPath);
  } catch (err) {
    key = null;
  }
  const target = (name, host) => ({ name, host, port: config.sshPort, user: config.sshUser, password: config.sshPassword, privateKey: key });
  const masterVm = target(master, options.masterIp);
  const minionVm = target(minion, options.minionIp);

  // Run a command as root and show its output while it runs. Resolves to { code, text }.
  async function live(vm, command, minutes) {
    let text = '';
    const result = await ssh.run(vm, command, {
      timeoutMs: (minutes || 5) * 60000,
      onOutput: (chunk) => {
        const piece = chunk.toString('utf8');
        text += piece;
        log(piece);
      },
    });
    if (text && !text.endsWith('\n')) log('\n');
    return { code: result.code, text };
  }

  async function mustRun(vm, command, what, minutes) {
    const result = await live(vm, command, minutes);
    if (result.code !== 0) throw new Error(`${what} failed on ${vm.name} (exit code ${result.code}). See the output above.`);
  }

  async function upload(vm, remoteFile, content, secret) {
    const folder = remoteFile.slice(0, remoteFile.lastIndexOf('/'));
    const command = `${secret ? 'umask 077; ' : ''}mkdir -p ${sq(folder)} && cat > ${sq(remoteFile)}`;
    const result = await ssh.run(vm, command, { input: content, timeoutMs: 60000 });
    if (result.code !== 0) throw new Error(`Could not copy ${path.basename(remoteFile)} to ${vm.name}: ${result.stderr.trim() || 'exit code ' + result.code}`);
  }

  // The account exists once cloud-init has created it, so allow some time for that.
  async function waitForLogin(vm) {
    let last = '';
    for (let attempt = 0; attempt < 25; attempt += 1) {
      try {
        const result = await ssh.run(vm, 'true', { timeoutMs: 20000 });
        if (result.code === 0) return;
        last = result.stderr.trim() || `sudo did not work (exit code ${result.code})`;
      } catch (err) {
        last = err.message;
      }
      await sleep(options.retryDelayMs === undefined ? 5000 : options.retryDelayMs);
    }
    throw new Error(
      `Could not log in to ${vm.name} as ${config.sshUser} with root rights: ${last}\n` +
      'cloud-init creates this account when the VM is created. To see what cloud-init did, run this in PowerShell:\n' +
      `    multipass exec ${vm.name} -- cloud-init status --long`);
  }

  async function checkCloudInit(vm) {
    const result = await live(vm, 'cloud-init status --wait 2>&1', 15);
    if (/status: done/.test(result.text)) return;
    log(`\ncloud-init on ${vm.name} did not finish cleanly. Details:\n`);
    await live(vm, 'cloud-init status --long 2>&1', 2);
    log('\nLast lines of /var/log/cloud-init-output.log:\n');
    await live(vm, 'tail -n 40 /var/log/cloud-init-output.log 2>&1', 2);
    log(`\nThe build continues, because the login works. The test "cloud-init finished without errors" will fail for ${vm.name} until this is fixed.\n`);
  }

  step(`Logging in to ${master} (${options.masterIp}) and ${minion} (${options.minionIp}) as ${config.sshUser}`);
  await waitForLogin(masterVm);
  await waitForLogin(minionVm);
  log('Both logins work.\n');

  step('Waiting for cloud-init to finish on both VMs');
  await checkCloudInit(masterVm);
  await checkCloudInit(minionVm);

  step('Copying the scripts and states into the VMs');
  const provision = readText(path.join(kitDir, 'vm', 'provision.sh'));
  await upload(masterVm, `${REMOTE}/provision.sh`, provision);
  await upload(masterVm, `${REMOTE}/test-lab.sh`, readText(path.join(kitDir, 'vm', 'test-lab.sh')));
  await upload(minionVm, `${REMOTE}/provision.sh`, provision);
  await ssh.run(masterVm, `rm -rf ${REMOTE}/salt`, { timeoutMs: 30000 });
  const states = listFiles(path.join(kitDir, 'salt'), '');
  for (const file of states) {
    await upload(masterVm, `${REMOTE}/salt/${file}`, readText(path.join(kitDir, 'salt', file)));
  }
  log(`Copied ${states.length} state file${states.length === 1 ? '' : 's'}.\n`);
  // Publish the kit's states, unless /srv/salt is under Git: then the repository decides what is there.
  await mustRun(masterVm,
    `if [ -d /srv/salt/.git ]; then echo "/srv/salt is a Git folder, so the kit's states were not copied over it."; ` +
    `else mkdir -p /srv/salt && cp -r ${REMOTE}/salt/. /srv/salt/ && chmod -R a+rX /srv/salt; fi`, 'Publishing the states');

  if (!options.testOnly) {
    // Passwords travel as files, not on a command line. provision.sh deletes them after use.
    let passwordEnv = '';
    if (config.sshPassword) {
      await upload(masterVm, `${REMOTE}/lab-password`, config.sshPassword + '\n', true);
      await upload(minionVm, `${REMOTE}/lab-password`, config.sshPassword + '\n', true);
      passwordEnv += ` LAB_USER=${sq(config.sshUser)} LAB_PASSWORD_FILE=${REMOTE}/lab-password`;
    }
    if (config.rootPassword) {
      await upload(masterVm, `${REMOTE}/root-password`, config.rootPassword + '\n', true);
      await upload(minionVm, `${REMOTE}/root-password`, config.rootPassword + '\n', true);
      passwordEnv += ` ROOT_PASSWORD_FILE=${REMOTE}/root-password`;
    }

    step(`Setting up the Salt master on ${master} (Salt ${lts} LTS). This takes a few minutes.`);
    await mustRun(masterVm, `env ROLE=master SALT_LTS=${lts} AUTOSIGN=${sq(minion)}${passwordEnv} bash ${REMOTE}/provision.sh 2>&1`, 'Setting up the Salt master', 40);

    if (options.minionCreated) {
      // A rebuilt minion has a new key; an old accepted key with the same name would block it.
      await ssh.run(masterVm, `salt-key -y -d ${sq(minion)}`, { timeoutMs: 60000 });
    }

    step(`Setting up the Salt minion on ${minion} and connecting it to the master at ${options.masterIp}`);
    await mustRun(minionVm,
      `env ROLE=minion SALT_LTS=${lts} MASTER_IP=${options.masterIp} MASTER_HOST=${sq(master + '.mshome.net')} MINION_ID=${sq(minion)}${passwordEnv} bash ${REMOTE}/provision.sh 2>&1`,
      'Setting up the Salt minion', 40);
  }

  step('Running the lab tests on the master');
  const tests = await live(masterVm, `env MINION_ID=${sq(minion)} LAB_USER=${sq(config.sshUser)} bash ${REMOTE}/test-lab.sh 2>&1`, 20);
  return tests.code;
}

function parseArgs(argv) {
  const options = { testOnly: false, minionCreated: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--test-only') options.testOnly = true;
    else if (arg === '--minion-created') options.minionCreated = true;
    else if (arg === '--master-ip') options.masterIp = argv[++i];
    else if (arg === '--minion-ip') options.minionIp = argv[++i];
    else if (arg === '--config') options.configFile = argv[++i];
    else throw new Error(`Unknown option ${arg}`);
  }
  return options;
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    options.config = loadConfig(options.configFile);
    process.exitCode = await runSetup(options);
  } catch (err) {
    process.stdout.write(`\nERROR: ${err.message}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = { runSetup, parseArgs };
