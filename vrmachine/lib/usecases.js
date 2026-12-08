'use strict';

// Sample use cases: complete sets of Salt files that come with the kit, in its "states"
// folder, and that the State Builder can put on the master in one step (step 1, "Sample
// use cases"). A use case is only a list of files; what they do is written in the files.

const fs = require('fs');
const path = require('path');
const builder = require('./statebuilder');
const localStates = require('./localstates');

function bad(message, status) {
  return Object.assign(new Error(message), { status: status || 400 });
}

const USE_CASES = {
  custom_event_app: {
    label: 'Custom Event App',
    about: 'An app that repairs itself: a custom beacon watches its status file, sends an event when it breaks, and a reactor runs fix.sh on that minion.',
    files: [
      '/srv/salt/custom_event_app/init.sls',
      '/srv/salt/custom_event_app/map.jinja',
      '/srv/salt/custom_event_app/beacon.sls',
      '/srv/salt/custom_event_app/files/config/settings.env.jinja',
      '/srv/salt/custom_event_app/files/scripts/fix.sh',
      '/srv/salt/_beacons/custom_event_app.py',
      '/srv/reactor/custom_event_app.sls',
    ],
    // What each file is, and what to do with it once it is saved on the master.
    what: {
      '/srv/salt/custom_event_app/init.sls': 'The state. Save it, then Apply sets the app up on the minion.',
      '/srv/salt/custom_event_app/map.jinja': 'Values per operating system. The states import it; it is not applied by itself.',
      '/srv/salt/custom_event_app/beacon.sls': 'Switches the beacon on. Save it, then Apply (state custom_event_app.beacon).',
      '/srv/salt/custom_event_app/files/config/settings.env.jinja': 'Template of the settings file. The state copies it to the minion.',
      '/srv/salt/custom_event_app/files/scripts/fix.sh': 'The repair script. The reactor runs it on the minion.',
      '/srv/salt/_beacons/custom_event_app.py': 'The beacon module. The beacon state fetches it to the minion.',
      '/srv/reactor/custom_event_app.sls': 'The reactor file. It stays on the master; connect its event in step 5.',
    },
    reactor: { tag: 'salt/beacon/*/custom_event_app/broken', files: ['/srv/reactor/custom_event_app.sls'] },
    state: 'custom_event_app',
    open: '/srv/salt/custom_event_app/init.sls',
    next: 'Apply the state "custom_event_app" to a minion. Then break the app on that minion with: echo down > /opt/custom-event-app/app.status. The event bus shows the "broken" event, fix.sh runs, and "recovered" follows.',
  },
  config_tamper: {
    label: 'Config Tamper',
    about: 'Keeps the SSH service switched off: the service beacon (onchangeonly) reports when it is started, and a reactor applies the baseline again. Warning: applying it switches SSH off on that minion, so SSH logins to it stop, VRMachine\'s included. Never apply it to the Salt master.',
    files: [
      '/srv/salt/config_tamper/init.sls',
      '/srv/salt/config_tamper/map.jinja',
      '/srv/salt/config_tamper/beacon.sls',
      '/srv/salt/config_tamper/undo.sls',
      '/srv/salt/config_tamper/files/scripts/record.sh',
      '/srv/reactor/config_tamper.sls',
    ],
    // This use case keeps its reactor file in its own folder.
    kit: { '/srv/reactor/config_tamper.sls': 'config_tamper/reactor/config_tamper.sls' },
    what: {
      '/srv/salt/config_tamper/init.sls': 'The baseline: SSH stopped and not started at boot. Applying it switches SSH off on the minion.',
      '/srv/salt/config_tamper/map.jinja': 'Service name per operating system, check interval, log file. The states import it.',
      '/srv/salt/config_tamper/beacon.sls': 'Switches the service beacon on, with onchangeonly. The baseline includes it.',
      '/srv/salt/config_tamper/undo.sls': 'Switches the beacon off and SSH on again (state config_tamper.undo).',
      '/srv/salt/config_tamper/files/scripts/record.sh': 'Writes a log line on the minion each time SSH had to be stopped again.',
      '/srv/reactor/config_tamper.sls': 'The reactor file. It stays on the master and applies the baseline when SSH was started.',
    },
    reactor: { tag: 'salt/beacon/*/config_tamper/*', files: ['/srv/reactor/config_tamper.sls'] },
    state: 'config_tamper',
    open: '/srv/salt/config_tamper/init.sls',
    next: 'Warning: the state "config_tamper" switches SSH off on the minion it is applied to. Apply it to a minion (never the master), then start SSH on that minion\'s console with: systemctl start ssh. The event bus shows the event, and SSH is stopped again within seconds. To undo it, apply "config_tamper.undo".',
  },
  file_change: {
    label: 'File Change',
    about: 'Keeps /etc/ssh/sshd_config as a known good, hardened copy: the inotify beacon reports a change to the file, and a reactor puts the copy back. Read map.jinja first: two values decide who can still log in.',
    files: [
      '/srv/salt/file_change/init.sls',
      '/srv/salt/file_change/map.jinja',
      '/srv/salt/file_change/beacon.sls',
      '/srv/salt/file_change/undo.sls',
      '/srv/salt/file_change/files/config/sshd_config.jinja',
      '/srv/salt/file_change/files/scripts/record.sh',
      '/srv/reactor/file_change.sls',
    ],
    kit: { '/srv/reactor/file_change.sls': 'file_change/reactor/file_change.sls' },
    what: {
      '/srv/salt/file_change/init.sls': 'The state. It writes the known good sshd_config; sshd checks the file first.',
      '/srv/salt/file_change/map.jinja': 'The values of the file. permit_root_login and password_authentication decide who can log in.',
      '/srv/salt/file_change/beacon.sls': 'Installs pyinotify and switches the inotify beacon on. The state includes it.',
      '/srv/salt/file_change/undo.sls': 'Switches the beacon off (state file_change.undo).',
      '/srv/salt/file_change/files/config/sshd_config.jinja': 'The known good sshd_config, with the standard security settings.',
      '/srv/salt/file_change/files/scripts/record.sh': 'Writes a log line on the minion each time the file was put back.',
      '/srv/reactor/file_change.sls': 'The reactor file. It stays on the master and applies the state when sshd_config changed.',
    },
    reactor: { tag: 'salt/beacon/*/file_change/*', files: ['/srv/reactor/file_change.sls'] },
    state: 'file_change',
    open: '/srv/salt/file_change/map.jinja',
    next: 'Check permit_root_login and password_authentication in map.jinja, then apply the state "file_change" to a minion. Then change the file on that minion with: echo "PermitEmptyPasswords yes" >> /etc/ssh/sshd_config. The event bus shows the event, and the line is gone again within seconds.',
  },
};

function pick(id) {
  const useCase = Object.prototype.hasOwnProperty.call(USE_CASES, id) ? USE_CASES[id] : null;
  if (!useCase) throw bad('There is no sample use case by that name.', 404);
  return useCase;
}

// Where a file sits in the kit's states folder, as a relative path. A use case can keep
// a file in its own folder ("kit"); otherwise it is where Git-Save would put it.
function relative(useCase, masterPath) {
  const own = useCase && useCase.kit && useCase.kit[masterPath];
  return own || localStates.place(masterPath).relative;
}

function local(statesDir, masterPath, useCase) {
  return path.join(statesDir, ...relative(useCase, masterPath).split('/'));
}

function list(statesDir) {
  return Object.entries(USE_CASES).map(([id, useCase]) => ({
    id, label: useCase.label, about: useCase.about, files: useCase.files, state: useCase.state, what: useCase.what || {},
    reactor: useCase.reactor ? useCase.reactor.tag : '',
    available: useCase.files.every((file) => fs.existsSync(local(statesDir, file, useCase))),
  }));
}

// Copy the files to the master, and connect its event to its reactor file when asked to
// (that restarts salt-master). Every file is read before anything is written.
async function install(ssh, target, statesDir, id, options) {
  const useCase = pick(String(id || ''));
  const files = useCase.files.map((file) => {
    const from = local(statesDir, file, useCase);
    if (!fs.existsSync(from)) throw bad(`The kit's states folder has no ${relative(useCase, file)}. Get the kit again, or run "git pull" in its folder.`, 409);
    return { path: file, content: fs.readFileSync(from, 'utf8') };
  });
  for (const file of files) await builder.writeFile(ssh, target, file.path, file.content);
  let connected = false;
  let already = false;
  if (useCase.reactor && options && options.connect) {
    const conf = await builder.reactorConf(ssh, target);
    already = conf.mappings.some((item) => item.tag === useCase.reactor.tag && useCase.reactor.files.every((file) => item.files.includes(file)));
    if (!already) {
      const mappings = conf.mappings.filter((item) => item.tag !== useCase.reactor.tag).concat([useCase.reactor]);
      await builder.saveReactorConf(ssh, target, mappings);
    }
    connected = true;
  }
  return {
    id, label: useCase.label, written: files.map((file) => file.path), connected, restarted: connected && !already,
    reactor: useCase.reactor ? useCase.reactor.tag : '', state: useCase.state, open: useCase.open, next: useCase.next,
  };
}

// One file of a use case, as the kit holds it, for the editor or a download.
function file(statesDir, id, masterPath) {
  const useCase = pick(String(id || ''));
  const wanted = String(masterPath || '');
  if (!useCase.files.includes(wanted)) throw bad(`${useCase.label} has no such file.`, 404);
  const from = local(statesDir, wanted, useCase);
  if (!fs.existsSync(from)) throw bad(`The kit's states folder has no ${relative(useCase, wanted)}. Get the kit again, or run "git pull" in its folder.`, 409);
  return { id, path: wanted, name: wanted.slice(wanted.lastIndexOf('/') + 1), relative: 'states/' + relative(useCase, wanted), content: fs.readFileSync(from, 'utf8').replace(/\r\n?/g, '\n') };
}

module.exports = { USE_CASES, list, install, file };
