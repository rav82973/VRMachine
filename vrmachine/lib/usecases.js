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
    reactor: { tag: 'salt/beacon/*/custom_event_app/broken', files: ['/srv/reactor/custom_event_app.sls'] },
    state: 'custom_event_app',
    open: '/srv/salt/custom_event_app/init.sls',
    next: 'Apply the state "custom_event_app" to a minion. Then break the app on that minion with: echo down > /opt/custom-event-app/app.status. The event bus shows the "broken" event, fix.sh runs, and "recovered" follows.',
  },
};

function pick(id) {
  const useCase = Object.prototype.hasOwnProperty.call(USE_CASES, id) ? USE_CASES[id] : null;
  if (!useCase) throw bad('There is no sample use case by that name.', 404);
  return useCase;
}

// Where a file of a use case sits in the kit's states folder.
function local(statesDir, masterPath) {
  return path.join(statesDir, ...localStates.place(masterPath).parts);
}

function list(statesDir) {
  return Object.entries(USE_CASES).map(([id, useCase]) => ({
    id, label: useCase.label, about: useCase.about, files: useCase.files, state: useCase.state,
    reactor: useCase.reactor ? useCase.reactor.tag : '',
    available: useCase.files.every((file) => fs.existsSync(local(statesDir, file))),
  }));
}

// Copy the files to the master, and connect its event to its reactor file when asked to
// (that restarts salt-master). Every file is read before anything is written.
async function install(ssh, target, statesDir, id, options) {
  const useCase = pick(String(id || ''));
  const files = useCase.files.map((file) => {
    const from = local(statesDir, file);
    if (!fs.existsSync(from)) throw bad(`The kit's states folder has no ${localStates.place(file).relative}. Get the kit again, or run "git pull" in its folder.`, 409);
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

module.exports = { USE_CASES, list, install };
