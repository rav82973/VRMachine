#!/usr/bin/env node
'use strict';
// Test double for the multipass command. State lives in the JSON file named by FAKE_MP_STATE.

const fs = require('fs');

const file = process.env.FAKE_MP_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const [command, name] = process.argv.slice(2);

if (command === 'list') {
  process.stdout.write(JSON.stringify({ list: state.vms }));
} else if (['start', 'stop', 'restart'].includes(command)) {
  const vm = state.vms.find((item) => item.name === name);
  if (!vm) {
    process.stderr.write(`instance "${name}" does not exist\n`);
    process.exit(2);
  }
  vm.state = command === 'stop' ? 'Stopped' : 'Running';
  vm.ipv4 = command === 'stop' ? [] : ['127.0.0.1'];
  fs.writeFileSync(file, JSON.stringify(state));
} else {
  process.stderr.write('unknown command\n');
  process.exit(1);
}
