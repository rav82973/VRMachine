'use strict';
// Tests for the sample use cases: the files in the kit's states folder, and putting them on the master.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const useCases = require('../lib/usecases');
const builder = require('../lib/statebuilder');

const STATES = path.join(__dirname, '..', '..', 'states');

// A stand-in master: remembers the files written to it and its reactor.conf.
function fakeMaster() {
  const master = { files: new Map(), conf: null, restarts: 0, commands: [] };
  master.ssh = {
    run: async (target, command, options) => {
      master.commands.push(command);
      const reply = (stdout, code) => ({ code: code || 0, stdout: stdout || '', stderr: '' });
      if (command.includes('systemctl') || command.includes('salt-master')) {
        if (options && typeof options.input === 'string') master.conf = options.input;
        master.restarts += 1;
        return reply('RESTARTED\n');
      }
      if (command.startsWith('if [ -f ')) return master.conf === null ? reply('', 3) : reply(master.conf);
      if (command.startsWith('for f in ')) return reply('');
      const written = /cat > '([^']+)\.vrm-new'/.exec(command);
      if (written) {
        master.files.set(written[1], options.input);
        return reply('');
      }
      return reply('');
    },
  };
  return master;
}

test('the Custom Event App is complete in the states folder', () => {
  const listed = useCases.list(STATES);
  assert.deepEqual(listed.map((item) => [item.id, item.label, item.available]),
    [['custom_event_app', 'Custom Event App', true], ['config_tamper', 'Config Tamper', true], ['file_change', 'File Change', true]]);
  const item = listed[0];
  assert.equal(item.reactor, 'salt/beacon/*/custom_event_app/broken');
  for (const wanted of ['init.sls', 'map.jinja', 'beacon.sls', 'files/scripts/fix.sh']) assert.ok(item.files.includes('/srv/salt/custom_event_app/' + wanted), wanted);
  assert.ok(item.files.includes('/srv/salt/_beacons/custom_event_app.py') && item.files.includes('/srv/reactor/custom_event_app.sls'));
  for (const file of item.files) builder.checkPath(file, true);    // every path is one the State Builder may write
  const read = (relative) => fs.readFileSync(path.join(STATES, relative), 'utf8');
  // the pieces refer to each other by the right names
  assert.match(read('custom_event_app/init.sls'), /\{% from "custom_event_app\/map\.jinja" import custom_event_app with context %\}/);
  assert.match(read('custom_event_app/beacon.sls'), /beacon\.present:\n {4}- name: custom_event_app\n/);
  assert.match(read('_beacons/custom_event_app.py'), /__virtualname__ = "custom_event_app"[\s\S]*def validate\(config\)[\s\S]*def beacon\(config\)/);
  assert.match(read('_reactor/custom_event_app.sls'), /local\.cmd\.script:\n {4}- tgt: \{\{ data\['id'\] \}\}\n {4}- args:\n {6}- source: salt:\/\/custom_event_app\/files\/scripts\/fix\.sh\n/);
  const script = read('custom_event_app/files/scripts/fix.sh');
  assert.ok(script.startsWith('#!/bin/sh\n') && !script.includes('\r'));
  // nothing in the sample is a secret or points at a real machine
  for (const file of item.files) assert.ok(!/password|token|BEGIN [A-Z ]*PRIVATE KEY|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/i.test(fs.readFileSync(path.join(STATES, ...require('../lib/localstates').place(file).parts), 'utf8')), file);
});

test('a use case is copied to the master, and its event is connected once', async () => {
  const master = fakeMaster();
  let made = await useCases.install(master.ssh, {}, STATES, 'custom_event_app', { connect: false });
  assert.equal(made.written.length, 7);
  assert.deepEqual([made.connected, made.restarted, master.restarts], [false, false, 0]);
  assert.equal(master.files.get('/srv/salt/custom_event_app/files/scripts/fix.sh'), fs.readFileSync(path.join(STATES, 'custom_event_app/files/scripts/fix.sh'), 'utf8'));
  assert.ok(master.files.has('/srv/reactor/custom_event_app.sls') && master.files.has('/srv/salt/_beacons/custom_event_app.py'));

  made = await useCases.install(master.ssh, {}, STATES, 'custom_event_app', { connect: true });
  assert.deepEqual([made.connected, made.restarted, master.restarts], [true, true, 1]);
  assert.match(master.conf, /- 'salt\/beacon\/\*\/custom_event_app\/broken':\n {4}- \/srv\/reactor\/custom_event_app\.sls/);
  // again: already connected, so the master is left running
  made = await useCases.install(master.ssh, {}, STATES, 'custom_event_app', { connect: true });
  assert.deepEqual([made.connected, made.restarted, master.restarts], [true, false, 1]);
  assert.match(made.next, /echo down > \/opt\/custom-event-app\/app\.status/);
});

test('one file of a use case can be read for the editor or a download, and nothing else', () => {
  const got = useCases.file(STATES, 'custom_event_app', '/srv/salt/custom_event_app/files/scripts/fix.sh');
  assert.deepEqual([got.name, got.relative, got.path], ['fix.sh', 'states/custom_event_app/files/scripts/fix.sh', '/srv/salt/custom_event_app/files/scripts/fix.sh']);
  assert.ok(got.content.startsWith('#!/bin/sh\n'));
  assert.equal(useCases.file(STATES, 'custom_event_app', '/srv/reactor/custom_event_app.sls').relative, 'states/_reactor/custom_event_app.sls');
  const listed = useCases.list(STATES)[0];
  for (const file of listed.files) assert.ok(listed.what[file], file + ' is explained');
  for (const wrong of ['/srv/salt/top.sls', '/srv/salt/custom_event_app/../../etc/passwd', '../README.md', '', 'C:\\Windows\\win.ini']) {
    assert.throws(() => useCases.file(STATES, 'custom_event_app', wrong), (err) => err.status === 404, wrong);
  }
  assert.throws(() => useCases.file(STATES, 'nope', '/srv/salt/custom_event_app/init.sls'), (err) => err.status === 404);
});

test('Config Tamper and File Change keep every file in their own folder, the reactor file too', async () => {
  const read = (relative) => fs.readFileSync(path.join(STATES, relative), 'utf8');
  const listed = useCases.list(STATES);
  for (const id of ['config_tamper', 'file_change']) {
    const item = listed.find((entry) => entry.id === id);
    assert.equal(item.available, true);
    assert.equal(item.reactor, `salt/beacon/*/${id}/*`);
    for (const file of item.files) {
      builder.checkPath(file, true);
      assert.ok(item.what[file], file + ' is explained');
      const got = useCases.file(STATES, id, file);
      assert.ok(got.relative.startsWith(`states/${id}/`), got.relative);   // nothing outside its folder
      assert.ok(!got.content.includes('\r') && !/BEGIN [A-Z ]*PRIVATE KEY|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(got.content), file);
    }
    // every file in the folder, the README aside, is part of the use case
    const inFolder = [];
    const walk = (dir, prefix) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name), prefix + entry.name + '/') : inFolder.push(prefix + entry.name)));
    walk(path.join(STATES, id), '');
    assert.deepEqual(inFolder.filter((name) => name !== 'README.md').sort(), item.files.map((file) => useCases.file(STATES, id, file).relative.slice(`states/${id}/`.length)).sort());
    assert.equal(useCases.file(STATES, id, `/srv/reactor/${id}.sls`).relative, `states/${id}/reactor/${id}.sls`);
    assert.match(read(`${id}/reactor/${id}.sls`), new RegExp(`local\\.state\\.apply:\\n {4}- tgt: \\{\\{ data\\['id'\\] \\}\\}\\n {4}- args:\\n {6}- mods: ${id}\\n`));
    assert.match(read(`${id}/beacon.sls`), new RegExp(`beacon\\.present:\\n {4}- name: ${id}\\n {4}- save: True\\n {4}- beacon_module: (service|inotify)\\n`));
    assert.match(read(`${id}/init.sls`), new RegExp(`\\{% from "${id}/map\\.jinja" import ${id} with context %\\}[\\s\\S]*include:\\n {2}- ${id}\\.beacon\\n`));
    assert.ok(read(`${id}/files/scripts/record.sh`).startsWith('#!/bin/sh\n'));
    assert.match(read(`${id}/README.md`), /Warning|Read `map\.jinja` before/);
  }
  // Config Tamper: the service beacon with onchangeonly; the reactor acts only when the service runs; SSH kept off
  assert.match(read('config_tamper/beacon.sls'), /- services:\n {8}\{\{ config_tamper\.service \}\}:\n {10}onchangeonly: True\n/);
  assert.match(read('config_tamper/reactor/config_tamper.sls'), /data\.get\(service, \{\}\)\.get\('running'\)/);
  assert.match(read('config_tamper/init.sls'), /service\.dead:\n {4}- name: \{\{ config_tamper\.service \}\}\n {4}- enable: False\n/);
  assert.match(useCases.USE_CASES.config_tamper.about + useCases.USE_CASES.config_tamper.next, /switches SSH off[\s\S]*[Nn]ever[\s\S]*master/);
  // File Change: inotify on the folder; the reactor answers sshd_config only; sshd checks the file before it is used
  assert.match(read('file_change/beacon.sls'), /- files:\n {8}\{\{ file_change\.watch_dir \}\}:\n {10}mask:\n[\s\S]*- disable_during_state_run: True\n/);
  assert.match(read('file_change/reactor/file_change.sls'), /data\.get\('path'\) == '\/etc\/ssh\/sshd_config'/);
  assert.match(read('file_change/init.sls'), /- check_cmd: \/usr\/sbin\/sshd -t -f\n/);
  const config = read('file_change/files/config/sshd_config.jinja');
  for (const line of ['PermitEmptyPasswords no', 'X11Forwarding no', 'HostbasedAuthentication no', 'IgnoreRhosts yes', 'MaxAuthTries {{ ssh.max_auth_tries }}', 'PermitRootLogin {{ ssh.permit_root_login }}', 'PasswordAuthentication {{ ssh.password_authentication }}', 'LogLevel VERBOSE']) {
    assert.ok(config.includes('\n' + line + '\n'), line);
  }
  // the lab logs in with a password, so the defaults must not lock it out
  assert.match(read('file_change/map.jinja'), /'permit_root_login': 'yes',\n {4}'password_authentication': 'yes',/);

  // on the master the reactor file goes to /srv/reactor, and each event gets its own mapping
  const master = fakeMaster();
  for (const id of ['config_tamper', 'file_change']) {
    const made = await useCases.install(master.ssh, {}, STATES, id, { connect: true });
    assert.equal(made.connected, true);
    assert.equal(master.files.get(`/srv/reactor/${id}.sls`), read(`${id}/reactor/${id}.sls`));
    assert.ok(![...master.files.keys()].some((name) => name.includes('/reactor/') && name.startsWith('/srv/salt/')));
  }
  assert.match(master.conf, /- 'salt\/beacon\/\*\/config_tamper\/\*':\n {4}- \/srv\/reactor\/config_tamper\.sls\n[\s\S]*- 'salt\/beacon\/\*\/file_change\/\*':\n {4}- \/srv\/reactor\/file_change\.sls/);
});

test('an unknown use case, or one whose files are missing, writes nothing', async () => {
  const master = fakeMaster();
  await assert.rejects(useCases.install(master.ssh, {}, STATES, 'nope', {}), (err) => err.status === 404);
  await assert.rejects(useCases.install(master.ssh, {}, STATES, '__proto__', {}), (err) => err.status === 404);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-usecase-'));
  assert.equal(useCases.list(empty)[0].available, false);
  await assert.rejects(useCases.install(master.ssh, {}, empty, 'custom_event_app', { connect: true }), (err) => err.status === 409 && /states folder has no custom_event_app\/init\.sls/.test(err.message));
  assert.equal(master.files.size, 0);
  assert.equal(master.restarts, 0);
});
