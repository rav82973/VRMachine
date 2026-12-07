'use strict';
// Tests for the State Builder: the file generators, the state library, the model helper,
// and the HTTP routes. The master is replaced by a small in-memory stand-in and the
// language model by a local HTTP server, so nothing outside this process is needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const { createApp } = require('../server');
const builder = require('../lib/statebuilder');
const library = require('../lib/statelibrary');
const stateAssistant = require('../lib/stateassistant');
const assistant = require('../lib/assistant');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-builder-'));

// What a minion would report: a handful of state functions.
const FUNCTIONS = {
  'pkg.installed': { args: ['name', 'version', 'refresh', 'pkgs'], defaults: [null, null, null], kwargs: true, doc: 'Ensure that the package is installed.\n\nname\n    The name of the package to be installed.' },
  'pkg.removed': { args: ['name'], defaults: [], kwargs: true, doc: 'Verify that a package is not installed.' },
  'file.managed': { args: ['name', 'source', 'user', 'group', 'mode', 'template', 'makedirs', 'contents'], defaults: [null, null, null, null, null, false, null], kwargs: true, doc: 'Manage a given file. The file can be copied from the master with source: salt://...' },
  'file.directory': { args: ['name', 'user', 'mode', 'makedirs'], defaults: [null, null, false], kwargs: true, doc: 'Ensure that a named directory is present.' },
  'service.running': { args: ['name', 'enable', 'reload'], defaults: [null, false], kwargs: true, doc: 'Ensure that the service is running.' },
  'cmd.run': { args: ['name', 'cwd', 'runas', 'timeout'], defaults: [null, null, 30], kwargs: true, doc: 'Run a command if certain circumstances are met.' },
  'beacon.present': { args: ['name', 'save'], defaults: [false], kwargs: true, doc: 'Ensure beacon is configured with the included beacon data.' },
};
const MODULES = { pkg: 'Installation of packages using OS package managers', file: 'Operations on regular files, special files, directories, and symlinks', service: 'Starting or restarting of services and daemons', cmd: 'Execution of arbitrary commands', beacon: 'Management of the Salt beacons' };

function writeLibrary(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state-library.json'), JSON.stringify({ builtAt: '2026-12-05T10:00:00.000Z', minion: 'salt-minion', saltVersion: '3008.6', functions: FUNCTIONS, modules: MODULES }));
}

// ---- the generators ---------------------------------------------------------------------------
test('paths outside the Salt folders, hidden names and climbing out are refused', () => {
  for (const good of ['/srv/salt/web/init.sls', '/srv/salt/web/files/index.html', '/srv/pillar/top.sls', '/srv/reactor/on_start.sls']) {
    assert.equal(builder.checkPath(good, true).path, good);
  }
  for (const wrong of ['/etc/passwd', '/srv/salt/../etc/passwd', '/srv/salt/.git/config', '/srv/salt/web/.hidden', '/srv/saltx/a', '/srv/salt/a b', "/srv/salt/a';rm", '/srv/salt/a/b/c/d/e/f/g/h/i', 'srv/salt/a', '/srv/salt/web//init.sls']) {
    assert.throws(() => builder.checkPath(wrong, true), { status: 400 }, wrong);
  }
  assert.throws(() => builder.checkPath('/srv/salt', true), /name/);
  assert.equal(builder.saltUrl('/srv/salt/web/files/index.html'), 'salt://web/files/index.html');
  assert.equal(builder.saltUrl('/srv/pillar/top.sls'), '');
  assert.equal(builder.stateName('/srv/salt/web/init.sls'), 'web');
  assert.equal(builder.stateName('/srv/salt/beacons/disk_full.sls'), 'beacons.disk_full');
  assert.equal(builder.stateName('/srv/salt/top.sls'), '');
  assert.equal(builder.stateName('/srv/salt/web/files/index.html'), '');
  assert.throws(() => builder.checkFormula('Web'), { status: 400 });
  assert.throws(() => builder.checkFormula('beacons'), { status: 400 });
});

test('values are written so that YAML reads them back as intended', () => {
  assert.equal(builder.scalar('nginx', 'auto'), 'nginx');
  assert.equal(builder.scalar('salt://web/files/index.html', 'auto'), 'salt://web/files/index.html');
  assert.equal(builder.scalar('0644', 'auto'), "'0644'");
  assert.equal(builder.scalar('8080', 'auto'), '8080');
  assert.equal(builder.scalar('8080', 'text'), "'8080'");
  assert.equal(builder.scalar('true', 'auto'), 'True');
  assert.equal(builder.scalar('yes', 'auto'), "'yes'");
  assert.equal(builder.scalar('no', 'bool'), 'False');
  assert.equal(builder.scalar("it's", 'auto'), "'it''s'");
  assert.equal(builder.scalar('a: b', 'auto'), "'a: b'");
  assert.equal(builder.scalar('', 'auto'), "''");
  assert.equal(builder.scalar('{{ web.package }}', 'auto'), '{{ web.package }}');
  assert.equal(builder.scalar('{{ web.docroot }}/index.html', 'auto'), "'{{ web.docroot }}/index.html'");
  assert.throws(() => builder.scalar('abc', 'number'), /not a number/);
  assert.throws(() => builder.scalar('maybe', 'bool'), /True or False/);
});

test('a state block has its arguments, requisites and conditions', () => {
  const text = builder.renderState({
    id: 'web_service', fun: 'service.running',
    args: [{ name: 'name', value: 'nginx' }, { name: 'enable', value: 'True', type: 'bool' }],
    requisites: [{ type: 'require', module: 'pkg', id: 'web_package' }, { type: 'watch', module: 'file', id: 'web_index' }, { type: 'watch', module: 'file', id: 'web_conf' }],
    onlyif: 'test -d /etc/nginx',
  });
  assert.equal(text, [
    'web_service:', '  service.running:', '    - name: nginx', '    - enable: True',
    '    - require:', '      - pkg: web_package', '    - watch:', '      - file: web_index', '      - file: web_conf',
    "    - onlyif: test -d /etc/nginx", '',
  ].join('\n'));
  assert.equal(builder.renderState({ id: 'gone', fun: 'pkg.removed', args: [] }), 'gone:\n  pkg.removed: []\n');
  assert.throws(() => builder.renderState({ id: '', fun: 'pkg.installed' }), /ID/);
  assert.throws(() => builder.renderState({ id: 'x', fun: 'pkg' }), /state function/);
  assert.throws(() => builder.renderState({ id: 'x', fun: 'pkg.installed', args: [{ name: 'bad name', value: 'x' }] }), /argument name/);
  assert.throws(() => builder.renderState({ id: 'x', fun: 'pkg.installed', args: [{ name: 'name', value: 'a' }, { name: 'name', value: 'b' }] }), /twice/);
  assert.throws(() => builder.renderState({ id: 'x', fun: 'pkg.installed', args: [{ name: 'require', value: 'a' }] }), /Runs after/);
  assert.throws(() => builder.renderState({ id: 'x', fun: 'pkg.installed', requisites: [{ type: 'explode', module: 'pkg', id: 'a' }] }), /requisite/);
});

test('adding a state keeps the file, refuses a repeated ID and imports map.jinja once', () => {
  const first = builder.addState('# my states\n', { id: 'web_package', fun: 'pkg.installed', args: [{ name: 'name', value: '{{ web.package }}' }], map: { formula: 'web', variable: 'web' } });
  assert.ok(first.content.startsWith('{% from "web/map.jinja" import web with context %}\n\n# my states\n\nweb_package:\n'));
  const second = builder.addState(first.content, { id: 'web_dir', fun: 'file.directory', args: [{ name: 'name', value: '{{ web.docroot }}' }], map: { formula: 'web', variable: 'web' } });
  assert.equal(second.content.split('import web with context').length - 1, 1);
  assert.ok(second.content.endsWith('web_dir:\n  file.directory:\n    - name: {{ web.docroot }}\n'));
  assert.throws(() => builder.addState(second.content, { id: 'web_dir', fun: 'file.directory', args: [] }), { status: 409 });
  const plain = builder.addState('', { id: 'tree', fun: 'pkg.installed', args: [], map: { formula: 'web', variable: 'web' } });
  assert.equal(plain.content, 'tree:\n  pkg.installed: []\n');    // no map value used, so no import line
});

test('"Use map.jinja" adds the import line once, and unticking takes it out unless its values are used', () => {
  const map = { from: 'labtest/map.jinja', variable: 'labtest' };
  const used = builder.useMap('# my states\n\na:\n  pkg.installed: []\n', map);
  assert.equal(used.added, true);
  assert.ok(used.content.startsWith('{% from "labtest/map.jinja" import labtest with context %}\n\n# my states\n'));
  assert.equal(builder.useMap(used.content, map).added, false);
  assert.equal(builder.useMap('', map).content, '{% from "labtest/map.jinja" import labtest with context %}\n');
  assert.deepEqual(builder.dropMap(used.content, map), { content: '# my states\n\na:\n  pkg.installed: []\n', removed: true, inUse: false });
  const withValue = builder.addState(used.content, { id: 'x', fun: 'pkg.installed', args: [{ name: 'name', value: '{{ labtest.package }}' }], map });
  assert.equal(withValue.content.split('import labtest with context').length - 1, 1);
  assert.deepEqual(builder.dropMap(withValue.content, map), { content: withValue.content, removed: false, inUse: true });
  assert.equal(builder.dropMap('a: b\n', map).removed, false);
  // a map in another formula's folder, or deeper, is imported by its path
  const deeper = builder.addState('', { id: 'y', fun: 'pkg.installed', args: [{ name: 'name', value: '{{ web.package }}' }], map: { from: 'apps/web/map.jinja', variable: 'web' } });
  assert.ok(deeper.content.startsWith('{% from "apps/web/map.jinja" import web with context %}\n\ny:\n'));
  assert.throws(() => builder.useMap('', { from: '../etc/map.jinja', variable: 'x' }), /cannot be imported/);
  assert.throws(() => builder.useMap('', { from: 'web/init.sls', variable: 'x' }), /cannot be imported/);
  assert.throws(() => builder.useMap('', { from: 'web/map.jinja', variable: 'x) }}' }), /not usable/);
  assert.throws(() => builder.addState('', { id: 'z', fun: 'pkg.installed', args: [], map: { formula: 'web', variable: '.*' } }), /not usable/);
});

test('a map.jinja that was not made here still gives its variable and value names', () => {
  const made = builder.renderMap({ formula: 'web', variable: 'web', families: ['Debian'], default: 'Debian', rows: [{ key: 'package', values: { Debian: 'nginx' } }, { key: 'service', values: { Debian: 'nginx' } }] });
  assert.deepEqual(builder.mapInfo('/srv/salt/web/map.jinja', made).keys, ['package', 'service']);
  assert.equal(builder.mapInfo('/srv/salt/web/map.jinja', made).madeHere, true);
  const other = "{% import_yaml 'mysql/defaults.yaml' as defaults %}\n{% set os_map = salt['grains.filter_by']({'Debian': {'server': 'mysql-server', 'port': 3306, 'enabled': True, 'config': {'bind': '0.0.0.0'}}}) %}\n{% set mysql = salt['pillar.get']('mysql', default=os_map, merge=True) %}\n";
  assert.deepEqual(builder.mapInfo('/srv/salt/db/mysql/map.jinja', other), { path: '/srv/salt/db/mysql/map.jinja', from: 'db/mysql/map.jinja', variable: 'mysql', keys: ['server', 'port', 'enabled', 'bind'], madeHere: false, spec: null });
  assert.equal(builder.mapInfo('/srv/salt/x/map.jinja', '{% set first = 1 %}{% set last = {} %}').variable, 'last');
  assert.equal(builder.mapInfo('/srv/salt/x/map.jinja', 'no jinja here').variable, '');
  assert.throws(() => builder.mapInfo('/srv/salt/web/init.sls', ''), /map\.jinja under/);
  assert.throws(() => builder.mapInfo('/srv/pillar/web/map.jinja', ''), /map\.jinja under/);
  assert.throws(() => builder.mapInfo('/srv/salt/../etc/map.jinja', ''));
});

test('a beacon takes more arguments, and the saved beacon files say what they switch on', () => {
  const text = builder.renderBeacon({ beacon: 'service', name: 'web', settings: { services: 'nginx', interval: '10', extra: [
    { name: 'disable_during_state_run', value: 'True', type: 'bool' }, { name: 'tags', value: 'web\nfront', type: 'list' }, { name: '', value: 'ignored' }] } });
  assert.ok(text.includes('    - disable_during_state_run: True\n    - tags:\n      - web\n      - front\n    - interval: 10\n'));
  assert.throws(() => builder.renderBeacon({ beacon: 'service', settings: { services: 'nginx', extra: [{ name: 'services', value: 'x' }] } }), /already set/);
  assert.throws(() => builder.renderBeacon({ beacon: 'service', settings: { services: 'nginx', interval: '5', extra: [{ name: 'interval', value: '9' }] } }), /already set/);
  assert.throws(() => builder.renderBeacon({ beacon: 'service', settings: { services: 'nginx', extra: [{ name: 'a', value: '1' }, { name: 'a', value: '2' }] } }), /already set/);
  assert.throws(() => builder.renderBeacon({ beacon: 'service', settings: { services: 'nginx', extra: [{ name: 'require', value: 'x' }] } }), /requisite/);
  assert.throws(() => builder.renderBeacon({ beacon: 'service', settings: { services: 'nginx', extra: [{ name: 'two words', value: 'x' }] } }), /not a valid argument name/);
  // the interval alone was enough before; an extra argument is enough too
  assert.ok(builder.renderBeacon({ beacon: 'status', settings: { extra: [{ name: 'time', value: 'all', type: 'list' }] } }).includes('    - time:\n      - all\n'));
  assert.deepEqual(builder.beaconsIn(text), [{ name: 'service', interval: 10, how: 'present' }]);
  assert.deepEqual(builder.beaconsIn('off:\n  beacon.absent:\n    - name: load\n'), [{ name: 'load', interval: null, how: 'absent' }]);
  assert.deepEqual(builder.beaconsIn('a:\n  pkg.installed:\n    - name: nginx\n'), []);
});

test('map.jinja can be read back into the form', () => {
  const spec = { formula: 'web', variable: 'web', families: ['Debian', 'RedHat'], default: 'Debian', rows: [{ key: 'package', values: { Debian: 'nginx', RedHat: 'nginx-core' } }] };
  const text = builder.renderMap(spec);
  assert.match(text, /\{% set web = salt\['grains\.filter_by'\]\(\{/);
  assert.match(text, /grain='os_family', merge=salt\['pillar\.get'\]\('web:lookup'\), default='Debian'\) %\}/);
  const parsed = builder.parseMap(text);
  assert.deepEqual(parsed.rows, spec.rows);
  assert.equal(parsed.pillar, true);
  assert.equal(builder.parseMap('{% set x = 1 %}'), null);
  assert.throws(() => builder.renderMap(Object.assign({}, spec, { rows: [] })), /at least one value/);
  assert.throws(() => builder.renderMap(Object.assign({}, spec, { default: 'Suse' })), /fallback/);
  assert.throws(() => builder.renderMap(Object.assign({}, spec, { rows: [{ key: 'bad key', values: {} }] })), /cannot be used as a name/);
});

test('reactor files and reactor.conf', () => {
  const text = builder.renderReactor({ id: 'apply_web', kind: 'local', fun: 'state.apply', target: "{{ data['id'] }}", args: [{ name: 'mods', value: 'web' }] });
  assert.ok(text.endsWith("apply_web:\n  local.state.apply:\n    - tgt: {{ data['id'] }}\n    - args:\n      - mods: web\n"));
  assert.throws(() => builder.renderReactor({ id: 'x', kind: 'local', fun: 'cmd.run', target: '*', args: [{ name: 'cmd', value: 'ls' }, { name: '', value: 'stray' }] }), /mix/);
  assert.throws(() => builder.renderReactor({ id: 'x', kind: 'local', fun: 'cmd.run', target: '' }), /which minions/);
  assert.throws(() => builder.renderReactor({ id: 'x', kind: 'nope', fun: 'cmd.run' }), /local/);

  const mappings = [{ tag: 'salt/minion/*/start', files: ['/srv/reactor/on_start.sls'] }];
  const conf = builder.renderReactorConf(mappings);
  assert.deepEqual(builder.parseReactorConf(conf), { managed: true, mappings });
  assert.deepEqual(builder.parseReactorConf('reactor:\n  - foo:\n    - bar\nworker_threads: 5\n'), { managed: false, mappings: [] });
  assert.throws(() => builder.renderReactorConf([{ tag: "it's", files: ['/srv/reactor/a.sls'] }]), /event tag/);
  assert.throws(() => builder.renderReactorConf([{ tag: 'a/b', files: ['/srv/salt/a.sls'] }]), /under \/srv\/reactor/);
  assert.throws(() => builder.renderReactorConf([{ tag: 'a/b', files: [] }]), /no reactor file/);
});

test('beacon states refuse settings that make no sense', () => {
  assert.match(builder.renderBeacon({ beacon: 'diskusage', name: 'disk_full', settings: { mounts: '/ 90' } }), /beacon_disk_full:\n {2}beacon\.present:\n {4}- name: diskusage\n {4}- save: True\n {4}- \/: 90%\n$/);
  assert.throws(() => builder.renderBeacon({ beacon: 'diskusage', settings: { mounts: '/ 190' } }), /percentage/);
  assert.throws(() => builder.renderBeacon({ beacon: 'service', settings: { services: '' } }), /at least one service/);
  assert.throws(() => builder.renderBeacon({ beacon: 'inotify', settings: { files: 'relative/path' } }), /not a path/);
  assert.throws(() => builder.renderBeacon({ beacon: 'load', settings: { averages: { '1m': '1' } } }), /two numbers/);
  assert.throws(() => builder.renderBeacon({ beacon: 'status', settings: { raw: 'loadavg: all' } }), /YAML list/);
  assert.throws(() => builder.renderBeacon({ beacon: 'memusage', settings: { percent: '80', interval: 'soon' } }), /interval/);
});

// ---- the state library --------------------------------------------------------------------------
test('the library describes functions, finds the fitting ones and spots unknown ones', () => {
  const lib = { builtAt: 'now', minion: 'salt-minion', saltVersion: '3008.6', functions: FUNCTIONS, modules: MODULES };
  assert.deepEqual(library.summary(lib), { builtAt: 'now', minion: 'salt-minion', saltVersion: '3008.6', modules: 5, functions: 7 });
  const info = library.describe(lib, 'file.managed');
  assert.deepEqual(info.args[0], { name: 'name', required: true, default: null, type: 'text' });
  assert.deepEqual(info.args.find((arg) => arg.name === 'makedirs'), { name: 'makedirs', required: false, default: false, type: 'bool' });
  assert.equal(library.describe(lib, 'file.nothing'), null);
  assert.equal(library.describe(lib, '../etc'), null);
  assert.deepEqual(library.catalog(lib).find((item) => item.module === 'pkg').functions, ['installed', 'removed']);

  const found = library.search(lib, 'install nginx and keep the service running, copy an html file', 6);
  for (const name of ['pkg.installed', 'service.running', 'file.managed']) assert.ok(found.includes(name), name);
  assert.equal(library.search(lib, 'how does cmd.run work', 3)[0], 'cmd.run');
  assert.match(library.card(lib, 'pkg.installed', 200), /^pkg\.installed\(name, version=null, refresh=null, pkgs=null, \*\*kwargs\)\n {4}Ensure that the package is installed\./);
  assert.deepEqual(library.unknownFunctions(lib, 'a:\n  pkg.installed:\n    - name: x\nb:\n  pkg.magic:\n    - name: y\nc:\n  local.state.apply:\n    - tgt: x\n'), ['pkg.magic']);
});

test("the model's answer is split into words and file", () => {
  const draft = stateAssistant.parseDraft('<think>hmm</think>Installs nginx.\n```yaml\nweb:\n  pkg.installed:\n    - name: nginx\n```\nDone.');
  assert.equal(draft.content, 'web:\n  pkg.installed:\n    - name: nginx\n');
  assert.equal(draft.say, 'Installs nginx. Done.');
  assert.equal(stateAssistant.parseDraft('I am not sure what you mean.').content, '');
  assert.equal(stateAssistant.parseDraft('Here:\n```\nweb:\n  pkg.installed: []').cutOff, true);
});

// ---- HTTP routes against a stand-in master ---------------------------------------------------------
function fakeMaster() {
  const master = { dirs: new Set(), files: new Map(), commands: [], rollBack: false, showSls: null, restarts: 0 };
  const quoted = (command) => [...command.matchAll(/'((?:[^']|'\\'')*)'/g)].map((match) => match[1].replace(/'\\''/g, "'"));
  const mkdirs = (dir) => { for (let d = dir; d.length > 1; d = d.slice(0, d.lastIndexOf('/')) || '/') master.dirs.add(d); };
  const json = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const reply = (stdout, code) => ({ code: code || 0, stdout: stdout || '', stderr: '' });

  master.run = async (target, command, options) => {
    master.commands.push(command);
    const input = options && options.input !== undefined ? options.input.toString() : '';
    if (command.startsWith('for d in /srv/salt')) {
      const out = [];
      for (const root of ['/srv/salt', '/srv/pillar', '/srv/reactor']) {
        if (!master.dirs.has(root)) continue;
        out.push(`R\t0\t${root}`);
        for (const dir of master.dirs) if (dir.startsWith(root + '/')) out.push(`d\t4096\t${dir}`);
        for (const [file, text] of master.files) if (file.startsWith(root + '/')) out.push(`f\t${text.length}\t${file}`);
      }
      out.push('f\t10\t/srv/salt/.git/config');    // must be left out
      return reply(out.join('\n') + '\n');
    }
    if (command.startsWith('umask 022 && install -d -m 755') && command.includes('cat > ') && command.includes('.vrm-new')) {    // save a file
      const [folder, temp, , , final] = quoted(command);
      assert.equal(temp, final + '.vrm-new');
      mkdirs(folder);
      master.files.set(final, input);
      return reply();
    }
    if (command.startsWith('umask 022 && install -d -m 755')) {    // create folders
      const names = quoted(command);
      const stubAt = command.indexOf(' && if [ ! -e ');
      const dirs = stubAt === -1 ? names : quoted(command.slice(0, stubAt));
      dirs.forEach(mkdirs);
      if (stubAt !== -1) {
        const stub = quoted(command.slice(stubAt))[0];
        if (!master.files.has(stub)) master.files.set(stub, input);
      }
      return reply();
    }
    if (command.startsWith('if [ -f ')) {    // read a file
      const file = quoted(command)[0];
      return master.files.has(file) ? reply(master.files.get(file)) : reply('', 3);
    }
    if (command.startsWith('for f in /srv/salt/beacons/*.sls')) {    // the beacon state files, each one after a marker
      return reply([...master.files].filter(([file]) => /^\/srv\/salt\/beacons\/[^/]+\.sls$/.test(file)).map(([file, text]) => `\x1e${file}\x1f${text}`).join(''));
    }
    if (command.startsWith('for f in ')) return reply(quoted(command).filter((file) => !master.files.has(file)).join('\n'));
    if (command.startsWith('umask 022\ncat > ')) {    // reactor.conf, then a restart of salt-master
      if (master.rollBack) return reply('ROLLED_BACK\n', 9);
      master.files.set('/etc/salt/master.d/reactor.conf', input);
      master.restarts += 1;
      return reply('RESTARTED\n');
    }
    if (command.startsWith("python3 - 'salt-minion'")) {
      assert.match(input, /sys\.state_argspec/);
      const z = zlib.deflateSync(Buffer.from(JSON.stringify({ functions: FUNCTIONS, modules: MODULES }))).toString('base64');
      return json({ ok: true, minion: 'salt-minion', saltVersion: '3008.6 (Test)', z });
    }
    if (command.includes("'state.show_sls'")) return json({ 'salt-minion': master.showSls });
    if (command.includes("'beacons.list_available'")) return json({ 'salt-minion': ['service', 'diskusage', 'status'] });
    if (command.includes("'beacons.list'")) return json({ 'salt-minion': { diskusage: [{ '/': '90%' }] } });
    return { code: 127, stdout: '', stderr: 'unexpected command: ' + command };
  };
  return master;
}

function fakeModel(answer) {
  const seen = { bodies: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/models') return res.end(JSON.stringify({ data: [{ id: 'Qwen3-4B-GGUF' }] }));
      seen.bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.end(JSON.stringify({ choices: [{ message: { content: answer.text } }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/api/v1` })));
}

async function startApp(master, extra) {
  const config = Object.assign({
    masterVm: 'salt-master', minionVm: 'salt-minion', sshUser: 'demouser', sshPassword: 'test-only-password', rootPassword: '',
    uiPort: 0, sshPort: 22, llmBaseUrl: '', llmModel: '', keyPath: '', dataDir: fs.mkdtempSync(path.join(work, 'data-')),
  }, extra || {});
  const multipass = {
    ACTIONS: new Set(),
    list: async () => [{ name: 'salt-master', state: 'Running', ipv4: ['10.0.0.1'], release: '' }, { name: 'salt-minion', state: 'Running', ipv4: ['10.0.0.2'], release: '' }],
  };
  const app = createApp({ config, multipass, ssh: { run: master.run } });
  const port = await app.listen();
  const call = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: Object.assign({ 'X-VRM-Token': app.token }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  return { app, call, config };
}

test('folders are created in the standard layout and files land where states can reach them', async (t) => {
  const master = fakeMaster();
  const { app, call } = await startApp(master);
  t.after(() => app.close());

  let reply = await call('/api/builder/tree');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.data.roots.map((root) => root.exists), [false, false, false]);

  reply = await call('/api/builder/scaffold', { formula: 'web' });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.formula, 'web');
  assert.deepEqual(reply.data.formulas, ['web']);
  for (const dir of ['/srv/salt/web/files', '/srv/salt/web/templates', '/srv/salt/beacons', '/srv/pillar', '/srv/reactor']) assert.ok(master.dirs.has(dir), dir);
  assert.match(master.files.get('/srv/salt/web/init.sls'), /salt:\/\/web\/files\/<name>/);
  assert.ok(!reply.data.entries.some((entry) => entry.path.includes('.git')));
  assert.equal(reply.data.entries.find((entry) => entry.path === '/srv/salt/web/init.sls').state, 'web');

  // A page pasted on Windows: CRLF becomes LF, and the reply says how a state refers to it.
  reply = await call('/api/builder/file', { path: '/srv/salt/web/files/index.html', content: '<h1>Hello</h1>\r\n<p>lab</p>' });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.url, 'salt://web/files/index.html');
  assert.equal(master.files.get('/srv/salt/web/files/index.html'), '<h1>Hello</h1>\n<p>lab</p>\n');
  reply = await call('/api/builder/file?path=' + encodeURIComponent('/srv/salt/web/files/index.html'));
  assert.equal(reply.data.content, '<h1>Hello</h1>\n<p>lab</p>\n');

  assert.equal((await call('/api/builder/file?path=' + encodeURIComponent('/srv/salt/web/missing.sls'))).status, 404);
  assert.equal((await call('/api/builder/file', { path: '/etc/cron.d/evil', content: 'x' })).status, 400);
  assert.equal((await call('/api/builder/file', { path: '/srv/salt/web/../../etc/x', content: 'x' })).status, 400);
  assert.equal((await call('/api/builder/file', { path: '/srv/salt/web/big.txt', content: 'x'.repeat(210 * 1024) })).status, 400);
  assert.equal((await call('/api/builder/scaffold', { formula: 'Bad Name' })).status, 400);
  assert.ok(!master.commands.some((command) => command.includes('/etc/cron.d')));
});

test('the state library is read from the minion and feeds the forms', async (t) => {
  const master = fakeMaster();
  const { app, call, config } = await startApp(master);
  t.after(() => app.close());

  let reply = await call('/api/builder/library');
  assert.equal(reply.data.summary, null);
  reply = await call('/api/builder/library', {});
  assert.equal(reply.status, 200);
  assert.equal(reply.data.summary.functions, 7);
  assert.equal(reply.data.summary.saltVersion, '3008.6 (Test)');
  assert.ok(fs.existsSync(path.join(config.dataDir, 'state-library.json')));
  assert.deepEqual(reply.data.catalog.map((item) => item.module), ['beacon', 'cmd', 'file', 'pkg', 'service']);

  reply = await call('/api/builder/function?name=service.running');
  assert.deepEqual(reply.data.args.map((arg) => `${arg.name}:${arg.required ? 'required' : arg.type}`), ['name:required', 'enable:text', 'reload:bool']);
  assert.equal((await call('/api/builder/function?name=nope.nothing')).status, 404);

  reply = await call('/api/builder/render', { kind: 'state', current: 'a:\n  pkg.installed: []\n', spec: { id: 'web_index', fun: 'file.managed', args: [{ name: 'name', value: '/var/www/html/index.html' }, { name: 'source', value: 'salt://web/files/index.html' }, { name: 'mode', value: '0644' }] } });
  assert.equal(reply.data.content, "a:\n  pkg.installed: []\n\nweb_index:\n  file.managed:\n    - name: /var/www/html/index.html\n    - source: salt://web/files/index.html\n    - mode: '0644'\n");
  assert.equal((await call('/api/builder/render', { kind: 'state', current: 'a:\n  pkg.installed: []\n', spec: { id: 'a', fun: 'pkg.installed' } })).status, 409);
  assert.equal((await call('/api/builder/render', { kind: 'poem', spec: {} })).status, 400);
});

test('map.jinja, beacon and reactor files get their paths, and a state file can be checked', async (t) => {
  const master = fakeMaster();
  const { app, call } = await startApp(master);
  t.after(() => app.close());
  await call('/api/builder/scaffold', { formula: 'web' });

  let reply = await call('/api/builder/map?formula=web');
  assert.deepEqual(reply.data, { exists: false, spec: null });
  reply = await call('/api/builder/render', { kind: 'map', spec: { formula: 'web', variable: 'web', families: ['Debian'], default: 'Debian', rows: [{ key: 'package', values: { Debian: 'nginx' } }] } });
  assert.equal(reply.data.path, '/srv/salt/web/map.jinja');
  await call('/api/builder/file', { path: reply.data.path, content: reply.data.content });
  reply = await call('/api/builder/map?formula=web');
  assert.equal(reply.data.spec.rows[0].values.Debian, 'nginx');
  reply = await call('/api/builder/map?path=' + encodeURIComponent('/srv/salt/web/map.jinja'));
  assert.deepEqual([reply.data.from, reply.data.variable, reply.data.keys], ['web/map.jinja', 'web', ['package']]);
  assert.equal((await call('/api/builder/map?path=' + encodeURIComponent('/srv/salt/web/init.sls'))).status, 400);
  assert.equal((await call('/api/builder/map?path=' + encodeURIComponent('/srv/salt/nope/map.jinja'))).status, 404);
  reply = await call('/api/builder/render', { kind: 'usemap', current: 'a:\n  pkg.installed: []\n', spec: { from: 'web/map.jinja', variable: 'web' } });
  assert.equal(reply.data.content, '{% from "web/map.jinja" import web with context %}\n\na:\n  pkg.installed: []\n');
  reply = await call('/api/builder/render', { kind: 'dropmap', current: reply.data.content, spec: { from: 'web/map.jinja', variable: 'web' } });
  assert.equal(reply.data.content, 'a:\n  pkg.installed: []\n');
  assert.equal((await call('/api/builder/render', { kind: 'usemap', current: '', spec: { from: '/etc/map.jinja', variable: 'web' } })).status, 400);

  reply = await call('/api/builder/render', { kind: 'beacon', spec: { beacon: 'service', name: 'web_service', settings: { services: 'nginx' } } });
  assert.equal(reply.data.path, '/srv/salt/beacons/web_service.sls');
  assert.equal(reply.data.tag, 'salt/beacon/*/service/*');
  reply = await call('/api/builder/saved-beacons');
  assert.deepEqual(reply.data.files, []);
  const made = await call('/api/builder/render', { kind: 'beacon', spec: { beacon: 'service', name: 'web_service', settings: { services: 'nginx', interval: '30' } } });
  await call('/api/builder/file', { path: made.data.path, content: made.data.content });
  master.files.set('/srv/salt/beacons/.hidden.sls', 'x');
  reply = await call('/api/builder/saved-beacons');
  assert.deepEqual(reply.data.files, [{ path: '/srv/salt/beacons/web_service.sls', state: 'beacons.web_service', beacons: [{ name: 'service', interval: 30, how: 'present' }], madeHere: true }]);
  reply = await call('/api/builder/beacons');
  assert.deepEqual(reply.data.available, ['diskusage', 'service', 'status']);
  assert.deepEqual(Object.keys(reply.data.active), ['diskusage']);

  master.showSls = { web_package: { pkg: ['installed', { name: 'nginx' }, { order: 10000 }], __sls__: 'web', __env__: 'base' } };
  reply = await call('/api/builder/check', { path: '/srv/salt/web/init.sls' });
  assert.deepEqual(reply.data.states, [{ id: 'web_package', fun: 'pkg.installed' }]);
  assert.ok(reply.data.ok);
  assert.match(reply.data.command, /'salt-minion' 'state\.show_sls' 'web'$/);
  master.showSls = ['Rendering SLS \'base:web\' failed: mapping values are not allowed here; line 3'];
  reply = await call('/api/builder/check', { path: '/srv/salt/web/init.sls' });
  assert.equal(reply.data.ok, false);
  assert.match(reply.data.errors[0], /mapping values/);
  assert.equal((await call('/api/builder/check', { path: '/srv/salt/web/files/index.html' })).status, 400);
});

test('connecting an event restarts salt-master, and a failed restart is reported', async (t) => {
  const master = fakeMaster();
  const { app, call } = await startApp(master);
  t.after(() => app.close());
  await call('/api/builder/scaffold', {});

  let reply = await call('/api/builder/reactor');
  assert.deepEqual(reply.data.mappings, []);
  assert.equal(reply.data.exists, false);

  const made = await call('/api/builder/render', { kind: 'reactor', spec: { id: 'on_start', kind: 'local', fun: 'state.apply', target: "{{ data['id'] }}", args: [{ name: 'mods', value: 'web' }] } });
  assert.equal(made.data.path, '/srv/reactor/on_start.sls');
  const mappings = [{ tag: 'salt/minion/*/start', files: [made.data.path] }];
  reply = await call('/api/builder/reactor', { mappings });
  assert.equal(reply.status, 409);                       // the reactor file is not saved yet
  assert.match(reply.data.error, /Save the reactor file first/);
  assert.equal(master.restarts, 0);

  await call('/api/builder/file', { path: made.data.path, content: made.data.content });
  reply = await call('/api/builder/reactor', { mappings });
  assert.equal(reply.status, 200);
  assert.equal(master.restarts, 1);
  assert.match(master.files.get('/etc/salt/master.d/reactor.conf'), /reactor:\n {2}- 'salt\/minion\/\*\/start':\n {4}- \/srv\/reactor\/on_start\.sls\n$/);
  assert.deepEqual((await call('/api/builder/reactor')).data.mappings, mappings);

  master.rollBack = true;
  reply = await call('/api/builder/reactor', { mappings: [] });
  assert.equal(reply.status, 502);
  assert.match(reply.data.error, /previous settings were put back/);

  master.rollBack = false;
  master.files.set('/etc/salt/master.d/reactor.conf', 'reactor:\n  - x:\n    - y\ninterface: 0.0.0.0\n');
  reply = await call('/api/builder/reactor', { mappings });
  assert.equal(reply.status, 409);                       // a file someone else wrote is left alone
  assert.equal(master.restarts, 1);
});

test('the model gets the primer and the fitting reference text, and its draft is checked', async (t) => {
  const master = fakeMaster();
  const answer = { text: 'Installs nginx and keeps it running.\n```yaml\nweb_package:\n  pkg.installed:\n    - name: nginx\nweb_magic:\n  pkg.conjured:\n    - name: x\n```' };
  const model = await fakeModel(answer);
  const { app, call, config } = await startApp(master, { llmBaseUrl: model.url });
  t.after(() => { app.close(); model.server.close(); });
  writeLibrary(config.dataDir);

  let reply = await call('/api/builder/draft', { kind: 'state', prompt: 'install nginx and keep the service running', formula: 'web', files: ['salt://web/files/index.html'], mapVariable: 'web', mapKeys: ['package'] });
  assert.equal(reply.status, 200);
  assert.equal(reply.data.model, 'Qwen3-4B-GGUF');
  assert.ok(reply.data.content.startsWith('web_package:\n  pkg.installed:'));
  assert.ok(reply.data.shown.includes('pkg.installed') && reply.data.shown.includes('service.running'));
  assert.match(reply.data.warnings.join(' '), /pkg\.conjured, which this minion does not have/);
  const system = model.seen.bodies[0].messages[0].content;
  assert.match(system, /How Salt state files \(SLS\) work/);
  assert.match(system, /service\.running\(name, enable=null, reload=false, \*\*kwargs\)/);
  assert.match(system, /salt:\/\/web\/files\/index\.html/);
  assert.match(system, /import web with context/);
  assert.ok(model.seen.bodies[0].messages[1].content.endsWith('/no_think'));

  answer.text = 'file.managed copies a file from the master to the minion.';
  reply = await call('/api/builder/explain', { question: 'what does file.managed do?' });
  assert.equal(reply.data.say, answer.text);
  assert.equal(reply.data.shown[0], 'file.managed');
  assert.match(model.seen.bodies[1].messages[0].content, /Manage a given file/);

  assert.equal((await call('/api/builder/draft', { kind: 'state', prompt: '' })).status, 400);
  assert.equal((await call('/api/builder/draft', { kind: 'novel', prompt: 'x' })).status, 400);

  // The Assistant tab also gets the reference text when a state function is named.
  assert.match(assistant.stateNotes(config, 'how do I use file.managed?'), /file\.managed\(name, source=null/);
  assert.match(assistant.stateNotes(config, 'is the minion up?'), /7 state functions in 5 modules/);
});
