'use strict';
// Creates the lab's SSH key pair if it does not exist yet, then prints the public key.
//
//   node tools/lab-key.js [path to vrmachine.config.json]
//
// The build places the public key in the cloud-init files, so the account that
// cloud-init creates accepts this key. The build and VRMachine then log in with
// the key, which works even when password logins are not ready.

const fs = require('fs');
const { utils } = require('ssh2');
const { loadConfig } = require('../lib/config');

function ensureKey(keyPath) {
  const publicPath = keyPath + '.pub';
  if (!fs.existsSync(keyPath) || !fs.existsSync(publicPath)) {
    const pair = utils.generateKeyPairSync('ed25519', { comment: 'vrmachine-lab' });
    fs.writeFileSync(keyPath, pair.private.endsWith('\n') ? pair.private : pair.private + '\n', { mode: 0o600 });
    fs.writeFileSync(publicPath, pair.public.trim() + '\n');
  }
  return fs.readFileSync(publicPath, 'utf8').trim();
}

if (require.main === module) {
  try {
    const config = loadConfig(process.argv[2]);
    if (!config.keyPath) throw new Error('sshKeyFile is empty in vrmachine.config.json.');
    process.stdout.write(ensureKey(config.keyPath) + '\n');
  } catch (err) {
    console.error('ERROR: ' + err.message);
    process.exitCode = 1;
  }
}

module.exports = { ensureKey };
