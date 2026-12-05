'use strict';
// VRMachine - a small local console for the two-VM Salt lab.
//
//   node server.js          start on http://127.0.0.1:<uiPort>
//   node server.js --open   start and open the page in the default browser
//
// The server listens on 127.0.0.1 only. Every API call and terminal connection
// must carry a token that is created at start-up and handed to the page it serves,
// so other web pages open in the browser cannot drive the lab.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const { loadConfig } = require('./lib/config');
const realMultipass = require('./lib/multipass');
const realSsh = require('./lib/ssh');
const salt = require('./lib/salt');
const events = require('./lib/events');
const gitStates = require('./lib/gitstates');
const assistant = require('./lib/assistant');
const builder = require('./lib/statebuilder');
const stateLibrary = require('./lib/statelibrary');
const stateAssistant = require('./lib/stateassistant');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
};
const SALT_PORTS = [4505, 4506];
const HOST_NAME = /^[A-Za-z0-9.-]+$/;

function httpError(status, message) {
  const failure = new Error(message);
  failure.status = status;
  return failure;
}

function createApp(options) {
  const config = options.config;
  const multipass = options.multipass || realMultipass;
  const ssh = options.ssh || realSsh;
  const token = crypto.randomBytes(24).toString('hex');
  let port = config.uiPort;
  // The account VRMachine logs in with: sshUser when set, otherwise root.
  const loginUser = config.sshUser || 'root';
  const loginPassword = config.sshUser ? config.sshPassword : config.rootPassword;
  // The lab's SSH key (made by the build) is offered as well, so logging in does not depend on the password alone.
  let loginKey = null;
  try {
    if (config.sshUser && config.keyPath) loginKey = fs.readFileSync(config.keyPath);
  } catch (err) {
    loginKey = null;
  }

  // ---- VM lookup -----------------------------------------------------------
  let vmCache = { at: 0, list: null };

  async function listVms(fresh) {
    if (!fresh && vmCache.list && Date.now() - vmCache.at < 1500) return vmCache.list;
    const list = await multipass.list();
    vmCache = { at: Date.now(), list };
    return list;
  }

  function roleOf(name) {
    if (name === config.masterVm) return 'master';
    if (name === config.minionVm) return 'minion';
    return null;
  }

  async function overview(fresh) {
    try {
      const list = await listVms(fresh);
      const pick = (name, role) => {
        const vm = list.find((item) => item.name === name);
        return vm ? Object.assign({ role, exists: true }, vm)
          : { name, role, exists: false, state: 'Not created', ipv4: [], release: '' };
      };
      return { master: pick(config.masterVm, 'master'), minion: pick(config.minionVm, 'minion'), sshUser: loginUser, error: null };
    } catch (err) {
      const missing = (name, role) => ({ name, role, exists: false, state: 'Unknown', ipv4: [], release: '' });
      return { master: missing(config.masterVm, 'master'), minion: missing(config.minionVm, 'minion'), sshUser: loginUser, error: err.message };
    }
  }

  // Where to SSH for a lab VM. Fails with a clear message when the VM is not usable.
  async function targetFor(name) {
    if (!roleOf(name)) throw httpError(400, `'${name}' is not one of the lab VMs.`);
    const vm = (await listVms(false)).find((item) => item.name === name);
    if (!vm) throw httpError(409, `${name} does not exist yet. Run 2-Build-Lab.cmd first.`);
    if (vm.state !== 'Running') throw httpError(409, `${name} is ${vm.state.toLowerCase()}. Start it first.`);
    if (!vm.ipv4.length) throw httpError(409, `${name} has no IP address yet. Try again in a few seconds.`);
    return { name, host: vm.ipv4[0], port: config.sshPort, user: loginUser, password: loginPassword, privateKey: loginKey };
  }

  async function onMaster(command, timeoutMs) {
    return ssh.run(await targetFor(config.masterVm), command, { timeoutMs });
  }

  // ---- API handlers --------------------------------------------------------
  async function vmAction(body) {
    const name = String(body.name || '');
    const verb = String(body.action || '');
    if (!roleOf(name)) throw httpError(400, `'${name}' is not one of the lab VMs.`);
    if (!multipass.ACTIONS.has(verb)) throw httpError(400, `Unknown VM action '${verb}'.`);
    await multipass.action(name, verb);
    return overview(true);
  }

  async function saltRun(body) {
    const built = salt.runCommand({ target: body.target, fun: body.fun, args: body.args, timeout: body.timeout });
    const exec = await onMaster(built.command, (built.seconds + 30) * 1000);
    return salt.parseResult(built.command, exec);
  }

  async function saltApply(body) {
    const built = salt.applyCommand({ target: body.target, state: body.state, test: !!body.test, timeout: body.timeout });
    const exec = await onMaster(built.command, (built.seconds + 60) * 1000);
    return salt.parseResult(built.command, exec);
  }

  async function saltStates() {
    const exec = await onMaster("cd /srv/salt 2>/dev/null && find . -type f -name '*.sls' | sort", 20000);
    return { states: salt.statesFromFind(exec.stdout) };
  }

  async function saltStateFile(query) {
    const name = String(query.get('name') || '');
    const exec = await onMaster(salt.stateFileCommand(name), 20000);
    if (exec.code !== 0) throw httpError(404, `No .sls file found for state '${name}'.`);
    return { name, content: exec.stdout };
  }

  async function saltKeys() {
    const exec = await onMaster('salt-key --out=json -L', 30000);
    let data;
    try {
      data = JSON.parse(exec.stdout);
    } catch (err) {
      throw httpError(502, 'salt-key did not return JSON: ' + (exec.stderr.trim() || exec.stdout.trim()).slice(0, 300));
    }
    return {
      accepted: data.minions || [],
      pending: data.minions_pre || [],
      rejected: data.minions_rejected || [],
      denied: data.minions_denied || [],
    };
  }

  async function saltKeyAction(body) {
    const exec = await onMaster(salt.keyCommand(String(body.action || ''), String(body.id || '')), 30000);
    if (exec.code !== 0) throw httpError(502, exec.stderr.trim() || exec.stdout.trim() || 'salt-key failed.');
    return saltKeys();
  }

  // Everything the Network panel shows, gathered from both VMs.
  async function network() {
    const view = await overview(false);
    const checks = [];
    const add = (id, label, ok, detail) => checks.push({ id, label, ok, detail: detail || '' });
    const result = { master: view.master, minion: view.minion, minionMaster: '', ports: {}, ping: null, checks };

    let masterTarget = null;
    let minionTarget = null;
    try { masterTarget = await targetFor(config.masterVm); } catch (err) { add('master-vm', 'Master VM is running', false, err.message); }
    try { minionTarget = await targetFor(config.minionVm); } catch (err) { add('minion-vm', 'Minion VM is running', false, err.message); }

    if (masterTarget) {
      try {
        await ssh.session(masterTarget, async (exec) => {
          add('master-vm', 'Master VM is running', true, masterTarget.host);
          const service = (await exec('systemctl is-active salt-master')).stdout.trim();
          add('master-service', 'salt-master service is running', service === 'active', service || 'no answer');
          const listening = (await exec('ss -ltn')).stdout;
          for (const saltPort of SALT_PORTS) {
            const open = new RegExp(':' + saltPort + '\\s').test(listening);
            add('listen-' + saltPort, `Master listens on port ${saltPort}`, open, open ? '' : 'nothing is listening');
          }
          const firewall = (await exec('if command -v ufw >/dev/null 2>&1; then ufw status | head -n 1; else echo "Status: not installed"; fi')).stdout.trim();
          result.masterFirewall = firewall.replace(/^Status:\s*/, '');
          const keys = (await exec('salt-key --out=json -L')).stdout;
          let accepted = [];
          try { accepted = JSON.parse(keys).minions || []; } catch (err) { accepted = []; }
          const has = accepted.includes(config.minionVm);
          add('key', `Key of ${config.minionVm} is accepted`, has, has ? 'accepted automatically (autosign)' : 'not in the accepted list');
        });
      } catch (err) {
        add('master-ssh', 'VRMachine can log in to the master', false, err.message);
      }
    }

    if (minionTarget) {
      try {
        await ssh.session(minionTarget, async (exec) => {
          add('minion-vm', 'Minion VM is running', true, minionTarget.host);
          const service = (await exec('systemctl is-active salt-minion')).stdout.trim();
          add('minion-service', 'salt-minion service is running', service === 'active', service || 'no answer');
          const configured = (await exec("awk '/^master:/ {print $2}' /etc/salt/minion.d/lab.conf 2>/dev/null")).stdout.trim();
          result.minionMaster = configured;
          if (!configured || !HOST_NAME.test(configured)) {
            add('minion-config', 'Minion is pointed at the master', false, 'no master set in /etc/salt/minion.d/lab.conf');
            return;
          }
          for (const saltPort of SALT_PORTS) {
            const probe = `timeout 3 bash -c 'exec 3<>/dev/tcp/${configured}/${saltPort}' 2>/dev/null && echo open || echo closed`;
            const open = (await exec(probe)).stdout.trim() === 'open';
            result.ports[saltPort] = open;
            add('reach-' + saltPort, `Minion reaches ${configured} on port ${saltPort}`, open, open ? '' : 'connection failed');
          }
        });
      } catch (err) {
        add('minion-ssh', 'VRMachine can log in to the minion', false, err.message);
      }
    }

    if (masterTarget && minionTarget) {
      try {
        const built = salt.runCommand({ target: config.minionVm, fun: 'test.ping', args: [], timeout: 10 });
        const parsed = salt.parseResult(built.command, await ssh.run(masterTarget, built.command, { timeoutMs: 40000 }));
        const pong = !!(parsed.result && parsed.result[config.minionVm] === true);
        result.ping = pong;
        add('ping', 'Minion answers test.ping from the master', pong, pong ? '' : String((parsed.result && parsed.result[config.minionVm]) || parsed.stderr || 'no answer'));
      } catch (err) {
        result.ping = false;
        add('ping', 'Minion answers test.ping from the master', false, err.message);
      }
    }
    return result;
  }

  // Point the minion at the master's current IP and restart it. Needed when
  // Hyper-V hands out new addresses after Windows restarts.
  async function repairLink() {
    const masterTarget = await targetFor(config.masterVm);
    const minionTarget = await targetFor(config.minionVm);
    const command = [
      'install -d -m 755 /etc/salt/minion.d',
      `printf 'master: %s\\nid: %s\\n' ${salt.sq(masterTarget.host)} ${salt.sq(config.minionVm)} > /etc/salt/minion.d/lab.conf`,
      'systemctl restart salt-minion',
    ].join(' && ');
    const exec = await ssh.run(minionTarget, command, { timeoutMs: 60000 });
    if (exec.code !== 0) throw httpError(502, exec.stderr.trim() || 'Could not update the minion configuration.');
    return { master: masterTarget.host };
  }

  // What cloud-init did on a VM: its status, the user-data it was given, and its output log.
  async function cloudInit(query) {
    const target = await targetFor(String(query.get('vm') || ''));
    const exec = await ssh.run(target,
      'cloud-init status --long 2>&1; echo @@USERDATA; cloud-init query userdata 2>&1; echo @@LOG; tail -n 80 /var/log/cloud-init-output.log 2>&1',
      { timeoutMs: 30000 });
    const [status, rest] = (exec.stdout + '\n').split('@@USERDATA\n');
    const [userData, log] = String(rest || '').split('@@LOG\n');
    // The user-data holds the login password; do not put it on the screen.
    const masked = String(userData || '').replace(/^(\s*(?:password|passwd|plain_text_passwd|hashed_passwd)\s*:\s*).+$/gim, '$1"********"');
    return { vm: target.name, status: status.trim(), userData: masked.trim(), log: String(log || '').trim() };
  }

  // ---- State Builder --------------------------------------------------------
  function builderLibrary() {
    const library = stateLibrary.load(config);
    return {
      summary: stateLibrary.summary(library), catalog: stateLibrary.catalog(library),
      minion: config.minionVm, beacons: builder.BEACONS, requisites: builder.REQUISITES,
    };
  }

  function builderFunction(query) {
    const info = stateLibrary.describe(stateLibrary.load(config), String(query.get('name') || ''));
    if (!info) throw httpError(404, 'That state function is not in the state library. Load the library from the minion again if Salt was updated.');
    return info;
  }

  // Turn a filled-in form into the text of a file. Nothing is saved here.
  function builderRender(body) {
    const spec = body.spec && typeof body.spec === 'object' ? body.spec : {};
    const kind = String(body.kind || '');
    if (kind === 'state') return builder.addState(body.current, spec);
    if (kind === 'map') return { content: builder.renderMap(spec), path: `/srv/salt/${builder.checkFormula(spec.formula)}/map.jinja` };
    if (kind === 'reactor') {
      const content = builder.renderReactor(spec);
      return { content, path: builder.checkPath(`/srv/reactor/${String(spec.file || spec.id || '').trim()}.sls`, true).path };
    }
    if (kind === 'beacon') {
      const content = builder.renderBeacon(spec);
      const beacon = String(spec.beacon);
      return {
        content,
        path: builder.checkPath(`/srv/salt/beacons/${String(spec.name || beacon).trim()}.sls`, true).path,
        tag: (builder.BEACONS[beacon] && builder.BEACONS[beacon].tag) || `salt/beacon/*/${beacon}/*`,
      };
    }
    throw httpError(400, 'Unknown kind of file.');
  }

  // The values of an existing map.jinja, when the State Builder wrote it.
  async function builderMap(query) {
    const formula = builder.checkFormula(query.get('formula'));
    try {
      const file = await builder.readFile(ssh, await targetFor(config.masterVm), `/srv/salt/${formula}/map.jinja`);
      return { exists: true, spec: builder.parseMap(file.content) };
    } catch (err) {
      if (err.status === 404) return { exists: false, spec: null };
      throw err;
    }
  }

  // Which beacons the minion can run, and which are switched on.
  async function builderBeacons() {
    const ask = async (fun) => {
      const built = salt.runCommand({ target: config.minionVm, fun, args: ['return_yaml=False'], timeout: 20 });
      const parsed = salt.parseResult(built.command, await onMaster(built.command, 50000));
      return parsed.result ? parsed.result[config.minionVm] : null;
    };
    const available = await ask('beacons.list_available');
    const active = await ask('beacons.list');
    return {
      minion: config.minionVm,
      available: Array.isArray(available) ? available.map(String).sort() : [],
      active: active && typeof active === 'object' && !Array.isArray(active) ? active : {},
      answered: Array.isArray(available),
    };
  }

  // Let the minion read a state file without running it: catches YAML and Jinja mistakes.
  async function builderCheck(body) {
    const name = builder.stateName(builder.checkPath(String(body.path || ''), true).path);
    if (!name) throw httpError(400, 'Only state files (.sls under /srv/salt, except top.sls) can be checked this way.');
    const built = salt.runCommand({ target: config.minionVm, fun: 'state.show_sls', args: [name], timeout: 30 });
    const parsed = salt.parseResult(built.command, await onMaster(built.command, 70000));
    const answer = parsed.result ? parsed.result[config.minionVm] : undefined;
    if (Array.isArray(answer)) return { ok: false, state: name, command: built.command, errors: answer.map(String), states: [] };
    if (answer && typeof answer === 'object') {
      const states = Object.entries(answer).map(([id, low]) => {
        const module = Object.keys(low || {}).find((key) => !key.startsWith('__')) || '';
        const fun = Array.isArray(low[module]) ? low[module].find((item) => typeof item === 'string') : '';
        return { id, fun: fun ? `${module}.${fun}` : module };
      });
      return { ok: true, state: name, command: built.command, errors: [], states };
    }
    return { ok: false, state: name, command: built.command, states: [], errors: [String(answer || parsed.stderr || parsed.raw || `${config.minionVm} did not answer.`).slice(0, 2000)] };
  }

  const routes = {
    'GET /api/cloudinit': (body, query) => cloudInit(query),
    'GET /api/overview': () => overview(true),
    'POST /api/vm/action': (body) => vmAction(body),
    'GET /api/network': () => network(),
    'POST /api/network/repair': () => repairLink(),
    'POST /api/salt/run': (body) => saltRun(body),
    'POST /api/salt/apply': (body) => saltApply(body),
    'GET /api/salt/states': () => saltStates(),
    'GET /api/salt/state-file': (body, query) => saltStateFile(query),
    'GET /api/salt/keys': () => saltKeys(),
    'POST /api/salt/key': (body) => saltKeyAction(body),
    // Git source control for /srv/salt on the master
    'GET /api/git/status': async () => gitStates.status(ssh, await targetFor(config.masterVm)),
    'POST /api/git/key': async () => gitStates.key(ssh, await targetFor(config.masterVm)),
    'POST /api/git/connect': async (body) => gitStates.connect(ssh, await targetFor(config.masterVm), body),
    'POST /api/git/pull': async () => gitStates.pull(ssh, await targetFor(config.masterVm)),
    'POST /api/git/commit': async (body) => gitStates.commit(ssh, await targetFor(config.masterVm), body),
    'POST /api/git/disconnect': async () => gitStates.disconnect(ssh, await targetFor(config.masterVm)),
    // Assistant (local model served by Lemonade)
    'GET /api/assistant/status': () => assistant.status(config),
    'POST /api/assistant/learn': async () => assistant.summarize(await assistant.learn(ssh, await targetFor(config.masterVm), config)),
    'POST /api/assistant/ask': (body) => assistant.ask(config, body),
    'POST /api/assistant/explain': (body) => assistant.explain(config, body),
    // State Builder: files and folders on the master, the state library, drafts from the model
    'GET /api/builder/tree': async () => builder.tree(ssh, await targetFor(config.masterVm)),
    'POST /api/builder/scaffold': async (body) => {
      const target = await targetFor(config.masterVm);
      const made = await builder.scaffold(ssh, target, body);
      return Object.assign(await builder.tree(ssh, target), { formula: made.formula });
    },
    'GET /api/builder/file': async (body, query) => builder.readFile(ssh, await targetFor(config.masterVm), String(query.get('path') || '')),
    'POST /api/builder/file': async (body) => builder.writeFile(ssh, await targetFor(config.masterVm), String(body.path || ''), body.content),
    'GET /api/builder/library': () => builderLibrary(),
    'POST /api/builder/library': async () => {
      await stateLibrary.build(ssh, await targetFor(config.masterVm), config);
      return builderLibrary();
    },
    'GET /api/builder/function': (body, query) => builderFunction(query),
    'POST /api/builder/render': (body) => builderRender(body),
    'GET /api/builder/map': (body, query) => builderMap(query),
    'GET /api/builder/reactor': async () => builder.reactorConf(ssh, await targetFor(config.masterVm)),
    'POST /api/builder/reactor': async (body) => builder.saveReactorConf(ssh, await targetFor(config.masterVm), body.mappings),
    'GET /api/builder/beacons': () => builderBeacons(),
    'POST /api/builder/check': (body) => builderCheck(body),
    'POST /api/builder/draft': (body) => stateAssistant.draft(config, body),
    'POST /api/builder/explain': (body) => stateAssistant.explain(config, body),
  };

  // ---- HTTP plumbing -------------------------------------------------------
  function allowedHosts() {
    return [`127.0.0.1:${port}`, `localhost:${port}`];
  }

  function tokenMatches(value) {
    const given = Buffer.from(String(value || ''));
    const wanted = Buffer.from(token);
    return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
  }

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 256 * 1024) {
          reject(httpError(413, 'The request is too large.'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch (err) {
          reject(httpError(400, 'The request body is not valid JSON.'));
        }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(res, urlPath) {
    const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.normalize(path.join(PUBLIC_DIR, relative));
    if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
        return;
      }
      const headers = {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (relative === 'index.html') {
        headers['X-Frame-Options'] = 'DENY';
        headers['Content-Security-Policy'] =
          "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
          `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; frame-ancestors 'none'`;
        data = Buffer.from(data.toString('utf8').replace('__VRM_TOKEN__', token));
      }
      res.writeHead(200, headers);
      res.end(data);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      // A page on another site that points a made-up domain at 127.0.0.1 would send that domain here.
      if (!allowedHosts().includes(String(req.headers.host || ''))) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Open VRMachine at http://127.0.0.1:' + port + '/');
        return;
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') {
          res.writeHead(405).end();
          return;
        }
        serveStatic(res, decodeURIComponent(url.pathname));
        return;
      }
      if (!tokenMatches(req.headers['x-vrm-token'])) {
        sendJson(res, 401, { error: 'Reload the VRMachine page: its session token is missing or out of date.' });
        return;
      }
      const handler = routes[`${req.method} ${url.pathname}`];
      if (!handler) {
        sendJson(res, 404, { error: 'Unknown API call.' });
        return;
      }
      const body = req.method === 'POST' ? await readBody(req) : {};
      sendJson(res, 200, await handler(body, url.searchParams));
    } catch (err) {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      if (!res.headersSent) sendJson(res, status, Object.assign({ error: err.message || 'Something went wrong.' }, err.extra || {}));
      else res.end();
    }
  });

  // ---- Root terminals over WebSocket ----------------------------------------
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch (err) {
      socket.destroy();
      return;
    }
    const origins = allowedHosts().map((host) => 'http://' + host);
    const allowed = (url.pathname === '/ws/terminal' || url.pathname === '/ws/events')
      && allowedHosts().includes(String(req.headers.host || ''))
      && origins.includes(String(req.headers.origin || ''))
      && tokenMatches(url.searchParams.get('token'));
    if (!allowed) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (url.pathname === '/ws/events') eventBus(ws);
      else terminal(ws, url.searchParams);
    });
  });

  // Live Salt event bus: every event the master sees is sent to the page as JSON.
  async function eventBus(ws) {
    const send = (message) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); };
    let session = null;
    let closed = false;
    ws.on('close', () => {
      closed = true;
      if (session) session.conn.end();
    });
    try {
      session = await ssh.stream(await targetFor(config.masterVm), events.COMMAND);
    } catch (err) {
      send({ type: 'status', state: 'error', text: err.message });
      ws.close();
      return;
    }
    if (closed) {
      session.conn.end();
      return;
    }
    send({ type: 'status', state: 'listening', text: 'Listening on the master\'s event bus.' });
    session.stream.on('data', events.lineReader((event) => send({ type: 'event', event })));
    session.stream.on('close', () => {
      send({ type: 'status', state: 'ended', text: 'The event stream ended.' });
      ws.close();
      session.conn.end();
    });
    session.conn.on('error', (err) => {
      send({ type: 'status', state: 'error', text: 'Connection lost: ' + err.message });
      ws.close();
    });
  }

  async function terminal(ws, query) {
    const clamp = (value, low, high, fallback) => {
      const number = parseInt(value, 10);
      return Number.isInteger(number) ? Math.min(high, Math.max(low, number)) : fallback;
    };
    const size = { cols: clamp(query.get('cols'), 20, 400, 100), rows: clamp(query.get('rows'), 5, 200, 30) };
    const say = (text) => { if (ws.readyState === ws.OPEN) ws.send(`\r\n\x1b[33m[VRMachine] ${text}\x1b[0m\r\n`); };
    let session = null;
    let closed = false;
    ws.on('close', () => {
      closed = true;
      if (session) session.conn.end();
    });
    try {
      const target = await targetFor(String(query.get('vm') || ''));
      session = await ssh.shell(target, size, query.get('root') === '1');
    } catch (err) {
      say(err.message);
      ws.close();
      return;
    }
    if (closed) {
      session.conn.end();
      return;
    }
    const { conn, stream } = session;
    stream.on('data', (chunk) => { if (ws.readyState === ws.OPEN) ws.send(chunk); });
    stream.stderr.on('data', (chunk) => { if (ws.readyState === ws.OPEN) ws.send(chunk); });
    stream.on('close', () => {
      say('The session ended.');
      ws.close();
      conn.end();
    });
    conn.on('error', (err) => {
      say('Connection lost: ' + err.message);
      ws.close();
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch (err) {
        return;
      }
      if (message.type === 'input' && typeof message.data === 'string') {
        stream.write(message.data);
      } else if (message.type === 'resize') {
        stream.setWindow(clamp(message.rows, 5, 200, 30), clamp(message.cols, 20, 400, 100), 0, 0);
      }
    });
  }

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.uiPort, '127.0.0.1', () => {
        port = server.address().port;
        resolve(port);
      });
    });
  }

  function close() {
    for (const client of wss.clients) client.terminate();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, token, listen, close };
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  }
}

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error('VRMachine cannot start: ' + err.message);
    process.exit(1);
  }
  const app = createApp({ config });
  try {
    const port = await app.listen();
    const url = `http://127.0.0.1:${port}/`;
    console.log('');
    console.log('  VRMachine is running at ' + url);
    console.log(`  Lab VMs: ${config.masterVm} (master) and ${config.minionVm} (minion)`);
    console.log('  Keep this window open. Press Ctrl+C to stop.');
    console.log('');
    if (process.argv.includes('--open')) openBrowser(url);
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`VRMachine cannot start: port ${config.uiPort} is already in use.`);
      console.error('It may already be running: open http://127.0.0.1:' + config.uiPort + '/ or change uiPort in vrmachine.config.json.');
    } else {
      console.error('VRMachine cannot start: ' + err.message);
    }
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { createApp };
