'use strict';
// Loads vrmachine.config.json (one folder above vrmachine/) and checks it.

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  masterVm: 'salt-master',
  minionVm: 'salt-minion',
  rootPassword: '',
  sshUser: '', // the account VRMachine logs in with; empty = root with rootPassword
  sshPassword: '',
  sshKeyFile: 'lab-ssh-key', // private key made by the build; relative to the config file's folder
  uiPort: 8650,
  sshPort: 22,
  llmBaseUrl: '', // empty = find Lemonade on its usual ports
  llmModel: '', // empty = the first Qwen model Lemonade lists
};

const VM_NAME = /^[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]$/;

function loadConfig(file) {
  const configFile = file || process.env.VRM_CONFIG || path.join(__dirname, '..', '..', 'vrmachine.config.json');
  let raw;
  try {
    raw = fs.readFileSync(configFile, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${configFile}: ${err.message}. If the file does not exist, copy vrmachine.config.example.json to vrmachine.config.json and set the two passwords in it.`);
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1); // a BOM added by a Windows editor
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${configFile} is not valid JSON: ${err.message}`);
  }
  const config = Object.assign({}, DEFAULTS, parsed);
  for (const key of ['masterVm', 'minionVm']) {
    if (typeof config[key] !== 'string' || !VM_NAME.test(config[key])) {
      throw new Error(`${key} in ${configFile} must be a VM name made of letters, digits and dashes`);
    }
  }
  if (config.masterVm === config.minionVm) {
    throw new Error('masterVm and minionVm must be two different VMs');
  }
  for (const key of ['uiPort', 'sshPort']) {
    const port = Number(config[key]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`${key} in ${configFile} must be a port number`);
    }
    config[key] = port;
  }
  for (const key of ['rootPassword', 'sshUser', 'sshPassword']) {
    if (typeof config[key] !== 'string') throw new Error(`${key} in ${configFile} must be text`);
  }
  if (config.sshUser && !/^[a-z_][a-z0-9_-]{0,31}$/.test(config.sshUser)) {
    throw new Error(`sshUser in ${configFile} must be a Linux user name`);
  }
  for (const key of ['llmBaseUrl', 'llmModel']) {
    if (typeof config[key] !== 'string') throw new Error(`${key} in ${configFile} must be text`);
  }
  if (config.llmBaseUrl && !/^https?:\/\/[A-Za-z0-9.:\[\]-]+(\/[A-Za-z0-9._~\/-]*)?$/.test(config.llmBaseUrl)) {
    throw new Error(`llmBaseUrl in ${configFile} must look like http://localhost:13305/api/v1`);
  }
  if (typeof config.sshKeyFile !== 'string') throw new Error(`sshKeyFile in ${configFile} must be text`);
  config.file = configFile;
  config.keyPath = config.sshKeyFile ? path.resolve(path.dirname(configFile), config.sshKeyFile) : '';
  return config;
}

module.exports = { loadConfig, VM_NAME };
