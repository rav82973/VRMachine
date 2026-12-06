'use strict';
// Adds more minion VMs to the lab from the page.
//
// A new minion is made the same way the build makes the first one:
//   1. multipass launch <release> with the minion cloud-init file
//      (cloud-init creates the login account and installs the lab's SSH key)
//   2. log in over SSH and wait for cloud-init
//   3. tell the master to accept this minion's key (one line in /etc/salt/autosign.conf)
//   4. run vm/provision.sh on the new VM with ROLE=minion: it installs salt-minion,
//      points it at the master and waits until the master has accepted the key
//   5. check on the master that the key is accepted and the minion answers test.ping
//
// The VMs added here are remembered in data/minions.json. The page shows them, and
// 4-Rebuild-Lab.cmd deletes them together with the rest of the lab.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { sq } = require('./salt');

const RELEASES = { '24.04': 'Ubuntu 24.04 LTS', '22.04': 'Ubuntu 22.04 LTS' };
const NAME = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
const REMOTE = '/opt/vrmachine-lab';
const KIT_DIR = path.join(__dirname, '..', '..');

function fail(status, message) {
  const failure = new Error(message);
  failure.status = status;
  return failure;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- the list of added minions ---------------------------------------------------------------
function registryFile(config) {
  return path.join(config.dataDir || path.join(__dirname, '..', 'data'), 'minions.json');
}

function loadRegistry(config) {
  try {
    const data = JSON.parse(fs.readFileSync(registryFile(config), 'utf8'));
    return (Array.isArray(data.minions) ? data.minions : [])
      .filter((item) => item && NAME.test(String(item.name)))
      .map((item) => ({ name: String(item.name), release: String(item.release || ''), createdAt: String(item.createdAt || '') }));
  } catch (err) {
    return [];
  }
}

function saveRegistry(config, list) {
  fs.mkdirSync(path.dirname(registryFile(config)), { recursive: true });
  fs.writeFileSync(registryFile(config), JSON.stringify({ minions: list }, null, 2) + '\n');
}

function remember(config, name, release) {
  const list = loadRegistry(config).filter((item) => item.name !== name);
  list.push({ name, release, createdAt: new Date().toISOString() });
  saveRegistry(config, list);
}

// ---- checks before anything is created ---------------------------------------------------------
// Returns { name, release, resume }. resume is true when the VM was created by an earlier
// attempt that did not finish; then only the setup inside the VM is done again.
function checkRequest(config, body, vms) {
  const name = String((body && body.name) || '').trim();
  const release = String((body && body.release) || '');
  if (!NAME.test(name)) {
    throw fail(400, 'A minion name starts with a lowercase letter, uses lowercase letters, digits and dashes, and is 2 to 40 characters long. For example: web2');
  }
  if (!RELEASES[release]) throw fail(400, 'Choose Ubuntu 22.04 or Ubuntu 24.04.');
  if (name === config.masterVm || name === config.minionVm) throw fail(409, `${name} is already part of the lab.`);
  if (!config.sshUser) throw fail(409, 'Adding a minion needs the lab login (sshUser in vrmachine.config.json).');
  const existing = vms.find((vm) => vm.name === name);
  const known = loadRegistry(config).some((item) => item.name === name);
  if (existing && !known) throw fail(409, `A Multipass VM called ${name} already exists and was not made by VRMachine. Pick another name.`);
  if (existing && existing.state === 'Deleted') throw fail(409, `A deleted VM called ${name} still exists. Run "multipass purge" in a terminal, or pick another name.`);
  return { name, release, resume: !!existing };
}

function publicKey(config) {
  let text = '';
  try {
    text = fs.readFileSync(config.keyPath + '.pub', 'utf8').trim();
  } catch (err) {
    text = '';
  }
  if (!config.keyPath || !/^ssh-\S+ \S+/.test(text)) {
    throw fail(409, 'The lab\'s SSH key was not found. Build the lab first (2-Build-Lab.cmd); the key is made there.');
  }
  return text;
}

// The minion cloud-init file with the login name and the lab key filled in.
function renderCloudInit(config, kitDir, key) {
  const file = path.resolve(kitDir, config.minionCloudInit || 'cloud-init/salt-minion.yaml');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  } catch (err) {
    throw fail(409, `The cloud-init file ${file} was not found.`);
  }
  if (!text.startsWith('#cloud-config')) throw fail(409, `${file} must start with the line #cloud-config.`);
  for (const needed of ['__SSH_USER__', '__SSH_PUBLIC_KEY__']) {
    if (!text.includes(needed)) throw fail(409, `${file} no longer contains ${needed}. VRMachine logs in with that account and key, so keep the user block from the original file.`);
  }
  const yamlPassword = String(config.sshPassword || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return text.split('__SSH_USER__').join(config.sshUser).split('__SSH_PASSWORD__').join(yamlPassword).split('__SSH_PUBLIC_KEY__').join(key);
}

// ---- the work -------------------------------------------------------------------------------------
// env: { config, multipass, ssh, kitDir?, retryDelayMs? }   job: { step(text), log(text) }
// Resolves to { name, release, ip, system } when the minion is accepted and answers.
async function addMinion(env, request, job) {
  const { config, multipass, ssh } = env;
  const kitDir = env.kitDir || KIT_DIR;
  const delay = env.retryDelayMs === undefined ? 5000 : env.retryDelayMs;
  const { name, release, resume } = request;
  const lts = String(config.saltLts || '3008');
  if (!/^30\d\d$/.test(lts)) throw fail(409, 'saltLts in vrmachine.config.json must look like 3008 or 3006.');

  let privateKey = null;
  try {
    privateKey = fs.readFileSync(config.keyPath);
  } catch (err) {
    privateKey = null;
  }
  const target = (vmName, host) => ({ name: vmName, host, port: config.sshPort, user: config.sshUser, password: config.sshPassword, privateKey });

  async function live(vm, command, minutes) {
    let text = '';
    const result = await ssh.run(vm, command, {
      timeoutMs: (minutes || 5) * 60000,
      onOutput: (chunk) => {
        const piece = chunk.toString('utf8');
        text += piece;
        job.log(piece);
      },
    });
    if (!text && result.stdout) {    // a stand-in for SSH may return the output only at the end
      text = result.stdout;
      job.log(text);
    }
    return { code: result.code, text, stderr: result.stderr || '' };
  }

  async function upload(vm, remoteFile, content, secret) {
    const folder = remoteFile.slice(0, remoteFile.lastIndexOf('/'));
    const result = await ssh.run(vm, `${secret ? 'umask 077; ' : ''}mkdir -p ${sq(folder)} && cat > ${sq(remoteFile)}`, { input: content, timeoutMs: 60000 });
    if (result.code !== 0) throw fail(502, `Could not copy ${path.basename(remoteFile)} to ${vm.name}: ${(result.stderr || '').trim() || 'exit code ' + result.code}`);
  }

  async function addressOf(vmName, tries) {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      const vm = (await multipass.list()).find((item) => item.name === vmName);
      if (vm && vm.state === 'Running' && vm.ipv4.length) return vm.ipv4[0];
      if (attempt + 1 < tries) await pause(delay);
    }
    return '';
  }

  // 1. The lab must be up, and the key must exist, before a VM is created.
  job.step('Checking the lab');
  const key = publicKey(config);
  const masterIp = await addressOf(config.masterVm, 1);
  if (!masterIp) throw fail(409, `${config.masterVm} is not running. Start it first: a new minion needs its master.`);
  const master = target(config.masterVm, masterIp);
  const answer = await ssh.run(master, 'systemctl is-active --quiet salt-master', { timeoutMs: 30000 });
  if (answer.code !== 0) throw fail(409, `salt-master is not running on ${config.masterVm}. Build the lab first (2-Build-Lab.cmd).`);
  job.log(`The master is ${config.masterVm} at ${masterIp}.\n`);

  // 2. The VM.
  if (resume) {
    job.step(`Using the VM ${name} from the earlier attempt`);
    const vm = (await multipass.list()).find((item) => item.name === name);
    if (vm && vm.state !== 'Running') await multipass.action(name, 'start');
  } else {
    job.step(`Creating the VM ${name} with ${RELEASES[release]}`);
    job.log('Multipass downloads the Ubuntu image the first time a version is used. That can take several minutes.\n');
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vrmachine-'));
    const cloudInit = path.join(folder, 'cloud-init.yaml');
    try {
      fs.writeFileSync(cloudInit, renderCloudInit(config, kitDir, key));
      await multipass.launch({
        release, name, cloudInit,
        cpus: Number(config.minionCpus) || 2, memory: String(config.minionMemory || '2G'), disk: String(config.minionDisk || '10G'),
      });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
    remember(config, name, release);    // from here on the VM belongs to the lab, even if a later step fails
  }

  job.step('Waiting for its IP address');
  const ip = await addressOf(name, 30);
  if (!ip) throw fail(502, `${name} has no IP address yet. Check "multipass list", then press "Finish the setup".`);
  job.log(`${name} is at ${ip}.\n`);
  const minion = target(name, ip);

  // 3. Log in. The account exists once cloud-init has created it.
  job.step(`Logging in as ${config.sshUser} and waiting for cloud-init`);
  let last = '';
  let loggedIn = false;
  for (let attempt = 0; attempt < 25 && !loggedIn; attempt += 1) {
    try {
      const result = await ssh.run(minion, 'true', { timeoutMs: 20000 });
      loggedIn = result.code === 0;
      last = (result.stderr || '').trim() || `sudo did not work (exit code ${result.code})`;
    } catch (err) {
      last = err.message;
    }
    if (!loggedIn) await pause(delay);
  }
  if (!loggedIn) throw fail(502, `Could not log in to ${name} as ${config.sshUser}: ${last}`);
  const cloud = await live(minion, 'cloud-init status --wait 2>&1', 15);
  if (!/status: done/.test(cloud.text)) {
    job.log('\ncloud-init did not finish cleanly. Details:\n');
    await live(minion, 'cloud-init status --long 2>&1; tail -n 25 /var/log/cloud-init-output.log 2>&1', 2);
    job.log('\nThe setup continues, because the login works.\n');
  }

  // 4. The master accepts this name automatically. A key left over from an older VM with the same name would block it.
  job.step(`Telling ${config.masterVm} to accept the key of ${name}`);
  const allow = await ssh.run(master,
    `f=/etc/salt/autosign.conf; touch "$f" && { grep -qxF -- ${sq(name)} "$f" || printf '%s\\n' ${sq(name)} >> "$f"; } && chmod 644 "$f"; ` +
    `salt-key -y -d ${sq(name)} >/dev/null 2>&1; grep -cxF -- ${sq(name)} "$f"`, { timeoutMs: 60000 });
  if (allow.stdout.trim() !== '1') throw fail(502, `Could not add ${name} to /etc/salt/autosign.conf on ${config.masterVm}: ${(allow.stderr || '').trim() || 'unexpected answer'}`);

  // 5. Salt.
  job.step(`Installing salt-minion (Salt ${lts}) on ${name} and connecting it to the master`);
  await upload(minion, `${REMOTE}/provision.sh`, fs.readFileSync(path.join(kitDir, 'vm', 'provision.sh'), 'utf8').replace(/\r\n/g, '\n'));
  let passwordEnv = '';
  if (config.sshPassword) {
    await upload(minion, `${REMOTE}/lab-password`, config.sshPassword + '\n', true);
    passwordEnv += ` LAB_USER=${sq(config.sshUser)} LAB_PASSWORD_FILE=${REMOTE}/lab-password`;
  }
  if (config.rootPassword) {
    await upload(minion, `${REMOTE}/root-password`, config.rootPassword + '\n', true);
    passwordEnv += ` ROOT_PASSWORD_FILE=${REMOTE}/root-password`;
  }
  const setup = await live(minion,
    `env ROLE=minion SALT_LTS=${lts} MASTER_IP=${masterIp} MASTER_HOST=${sq(config.masterVm + '.mshome.net')} MINION_ID=${sq(name)}${passwordEnv} bash ${REMOTE}/provision.sh 2>&1`, 40);
  if (setup.code !== 0) throw fail(502, `Installing salt-minion on ${name} failed (exit code ${setup.code}). The last lines of the log show why.`);

  // 6. Proof from the master's side.
  job.step('Checking from the master: key accepted, minion answers');
  const keys = await ssh.run(master, 'salt-key --out=json -L', { timeoutMs: 30000 });
  let listed = {};
  try {
    listed = JSON.parse(keys.stdout);
  } catch (err) {
    listed = {};
  }
  if (!(listed.minions || []).includes(name)) {
    if ((listed.minions_pre || []).includes(name)) {
      job.log('The key was waiting, so it is accepted now.\n');
      await ssh.run(master, `salt-key -y -a ${sq(name)}`, { timeoutMs: 30000 });
    } else {
      throw fail(502, `The master does not list a key for ${name}. Open a root terminal on ${name} and look at: journalctl -u salt-minion -n 40`);
    }
  }
  let pong = false;
  for (let attempt = 0; attempt < 6 && !pong; attempt += 1) {
    const ping = await ssh.run(master, `salt --out=json --static --timeout=15 -- ${sq(name)} test.ping`, { timeoutMs: 60000 });
    try {
      pong = JSON.parse(ping.stdout)[name] === true;
    } catch (err) {
      pong = false;
    }
    if (!pong && attempt < 5) await pause(delay);
  }
  if (!pong) throw fail(502, `The key of ${name} is accepted, but the minion did not answer test.ping yet. Give it a minute, then press "Ping" on its card.`);
  let system = RELEASES[release];
  const grains = await ssh.run(master, `salt --out=json --static --timeout=15 -- ${sq(name)} grains.item os osrelease saltversion`, { timeoutMs: 60000 });
  try {
    const facts = JSON.parse(grains.stdout)[name];
    if (facts && facts.os) system = `${facts.os} ${facts.osrelease}, Salt ${facts.saltversion}`;
  } catch (err) {
    // the facts are only for show
  }
  job.log(`\n${name} is an accepted minion of ${config.masterVm} and answers test.ping (${system}).\n`);
  return { name, release, ip, system };
}

module.exports = { RELEASES, NAME, loadRegistry, saveRegistry, remember, checkRequest, renderCloudInit, publicKey, addMinion, registryFile };
