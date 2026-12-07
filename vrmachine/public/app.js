(() => {
  'use strict';

  const token = document.querySelector('meta[name="vrm-token"]').content;
  const $ = (selector) => document.querySelector(selector);

  // el('div', { class: 'x', onclick: fn }, 'text', childNode, ...)
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (key === 'disabled' || key === 'hidden') node[key] = !!value;
      else node.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  // Replace a node's children, skipping empty (null or false) entries.
  function fill(node, ...children) {
    node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  }

  async function api(path, body) {
    const options = { headers: { 'X-VRM-Token': token } };
    if (body !== undefined) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(path, options);
    } catch (err) {
      throw new Error('VRMachine is not answering. Is its window still open?');
    }
    let data = null;
    try {
      data = await response.json();
    } catch (err) {
      data = null;
    }
    if (!response.ok) throw new Error((data && data.error) || `Request failed (${response.status}).`);
    return data;
  }

  const state = { overview: null, network: null, busyVm: {}, selectedState: null, pings: {}, minionJobSeen: null };

  // ---- machines -----------------------------------------------------------------
  function loginUser() {
    return (state.overview && state.overview.sshUser) || 'root';
  }

  function statePill(vm) {
    const kind = vm.state === 'Running' ? 'pill-ok' : (vm.exists ? 'pill-warn' : 'pill-muted');
    return el('span', { class: 'pill ' + kind }, vm.state);
  }

  function renderVm(vm, into) {
    const box = into || $(vm.role === 'master' ? '#vm-master' : '#vm-minion');
    const running = vm.state === 'Running';
    const busy = state.busyVm[vm.name];
    const act = (label, action, extra) => el('button', {
      class: 'btn ' + (extra || ''), type: 'button', disabled: !vm.exists || !!busy,
      onclick: () => vmAction(vm.name, action),
    }, busy === action ? label + '...' : label);
    fill(box,
      el('div', { class: 'vm-head' },
        el('div', null,
          el('div', { class: 'vm-role' }, vm.role === 'master' ? 'Salt master' : 'Salt minion'),
          el('h2', { class: 'vm-name' }, vm.name)),
        statePill(vm)),
      el('dl', { class: 'vm-facts' },
        el('dt', null, 'IP address'), el('dd', null, vm.ipv4[0] || '-'),
        el('dt', null, 'System'), el('dd', null, vm.release || '-'),
        el('dt', null, 'Service'), el('dd', null, vm.role === 'master' ? 'salt-master' : 'salt-minion')),
      vm.exists ? null : el('p', { class: 'hint' }, vm.extra ? 'This VM no longer exists in Multipass.' : 'This VM has not been created. Run 2-Build-Lab.cmd.'),
      vm.extra ? el('div', { class: 'meta', id: 'ping-' + vm.name }, state.pings[vm.name] || '') : null,
      el('div', { class: 'vm-actions' },
        vm.extra ? el('button', { class: 'btn', type: 'button', disabled: !running, title: 'Ask the master whether this minion answers', onclick: () => pingMinion(vm.name) }, 'Ping') : null,
        loginUser() === 'root' ? null
          : el('button', { class: 'btn btn-primary', type: 'button', disabled: !running, title: `Log in as ${loginUser()}`, onclick: () => openTerminal(vm.name, false) }, 'Terminal'),
        el('button', { class: 'btn' + (loginUser() === 'root' ? ' btn-primary' : ''), type: 'button', disabled: !running, onclick: () => openTerminal(vm.name, true) }, 'Root terminal'),
        running ? act('Restart', 'restart') : act('Start', 'start'),
        running ? act('Stop', 'stop', 'btn-danger') : null));
  }

  function minionNames() {
    const view = state.overview;
    if (!view) return ['salt-minion'];
    return [view.minion.name].concat((view.extra || []).map((vm) => vm.name));
  }

  function renderOverview() {
    const view = state.overview;
    if (!view) return;
    renderVm(view.master);
    renderVm(view.minion);
    const extra = view.extra || [];
    $('#minion-none').hidden = extra.length > 0;
    fill($('#minion-cards'), extra.map((vm) => {
      const card = el('article', { class: 'vm vm-extra' });
      renderVm(vm, card);
      return card;
    }));
    fill($('#minion-names'), ['*'].concat(minionNames()).map((name) => el('option', { value: name }, name === '*' ? 'all minions' : null)));
    showBanner(view.error);
    if (!$('#state-target').value) $('#state-target').value = view.minion.name;
    if (window.VRMBuilder) window.VRMBuilder.minionsChanged();
  }

  // ---- more minions -------------------------------------------------------------
  async function pingMinion(name) {
    state.pings[name] = 'Asking the master...';
    renderOverview();
    try {
      const data = await api('/api/salt/run', { target: name, fun: 'test.ping', args: [], timeout: 10 });
      state.pings[name] = data.result && data.result[name] === true ? 'Answers test.ping. The master has accepted its key.' : 'No answer to test.ping.';
    } catch (err) {
      state.pings[name] = err.message;
    }
    renderOverview();
  }

  let minionTimer = null;

  function renderMinionJob(job) {
    const box = $('#minion-job');
    box.hidden = !job;
    if (!job) return;
    const marks = { done: 'OK', running: '...', failed: 'FAIL' };
    const title = job.state === 'running' ? `Setting up ${job.name}. You can keep using the page.`
      : job.state === 'done' ? `${job.name} is ready: an accepted minion that answers the master${job.result && job.result.system ? ' (' + job.result.system + ')' : ''}.`
        : `${job.name} could not be finished.`;
    const log = el('pre', { class: 'output minion-log' }, job.log.trim());
    fill(box,
      el('div', { class: 'minion-job-title ' + (job.state === 'failed' ? 'is-bad' : job.state === 'done' ? 'is-ok' : '') }, title),
      el('ul', { class: 'check-list minion-steps' }, job.steps.map((step) =>
        el('li', { class: step.state === 'done' ? 'is-ok' : step.state === 'failed' ? 'is-bad' : '' }, el('span', { class: 'mark' }, marks[step.state] || ''), el('span', null, step.text)))),
      job.state === 'failed' ? el('p', { class: 'minion-error' }, job.error) : null,
      job.state === 'failed' ? el('div', { class: 'vm-actions' },
        el('button', { class: 'btn btn-primary', type: 'button', onclick: () => startMinion(job.name, job.release) }, 'Try again'),
        el('span', { class: 'hint' }, 'If the VM was already created, trying again keeps it and only repeats the setup inside it.')) : null,
      el('details', { open: job.state !== 'done' }, el('summary', null, 'Details'), log),
      job.state !== 'running' ? el('button', { class: 'btn btn-small', type: 'button', onclick: () => { box.hidden = true; } }, 'Close') : null);
    log.scrollTop = log.scrollHeight;
  }

  async function watchMinionJob() {
    clearTimeout(minionTimer);
    let data;
    try {
      data = await api('/api/minions');
    } catch (err) {
      minionTimer = setTimeout(watchMinionJob, 4000);
      return;
    }
    if (data.job && (data.job.state === 'running' || state.minionJobSeen === data.job.id)) renderMinionJob(data.job);
    $('#minion-create').disabled = !!(data.job && data.job.state === 'running');
    if (data.job && data.job.state === 'running') {
      state.minionJobSeen = data.job.id;
      minionTimer = setTimeout(watchMinionJob, 2000);
    } else if (data.job && state.minionJobSeen === data.job.id) {
      state.minionJobSeen = null;    // finished: show the new machine and check the lab once more
      await refreshOverview();
      if (data.job.state === 'done') pingMinion(data.job.name);
    }
  }

  async function startMinion(name, release) {
    $('#minion-create').disabled = true;
    $('#minion-form-error').hidden = true;
    try {
      const data = await api('/api/minions', { name, release });
      state.minionJobSeen = data.job ? data.job.id : null;
      $('#minion-add').hidden = true;
      $('#minion-name').value = '';
      renderMinionJob(data.job);
      refreshOverview();
      minionTimer = setTimeout(watchMinionJob, 1500);
    } catch (err) {
      $('#minion-create').disabled = false;
      $('#minion-add').hidden = false;
      $('#minion-form-error').hidden = false;
      $('#minion-form-error').textContent = err.message;
    }
  }

  function showBanner(message) {
    const banner = $('#banner');
    banner.hidden = !message;
    banner.textContent = message || '';
  }

  async function vmAction(name, action) {
    state.busyVm[name] = action;
    renderOverview();
    try {
      state.overview = await api('/api/vm/action', { name, action });
    } catch (err) {
      showBanner(err.message);
    }
    delete state.busyVm[name];
    renderOverview();
    refreshNetwork();
    connectBus();
  }

  // ---- link and checks ------------------------------------------------------------
  function renderNetwork() {
    const net = state.network;
    const link = $('#link');
    const health = $('#health');
    if (!net) {
      link.className = 'link';
      fill(link, el('div', { class: 'link-note' }, 'Checking the link...'), trafficEl);
      return;
    }
    const port = (number, label) => {
      const known = Object.prototype.hasOwnProperty.call(net.ports, number);
      const cls = known ? (net.ports[number] ? 'is-open' : 'is-closed') : '';
      const word = known ? (net.ports[number] ? 'open' : 'blocked') : 'unknown';
      return el('div', { class: 'port ' + cls, title: `Minion to master, TCP ${number}` },
        el('span', { class: 'dot' }), el('b', null, number), `${label} · ${word}`);
    };
    const failed = net.checks.filter((check) => !check.ok);
    const up = failed.length === 0 && net.ping === true;
    const pingWord = net.ping === true ? 'test.ping answered' : (net.ping === false ? 'test.ping failed' : 'test.ping not run');
    const reachFailed = failed.some((check) => check.id.startsWith('reach-') || check.id === 'ping' || check.id === 'minion-config');
    const bothRunning = net.master.state === 'Running' && net.minion.state === 'Running';
    link.className = 'link ' + (up ? 'is-up' : 'is-down');
    fill(link,
      el('div', { class: 'link-note' }, net.minionMaster ? `minion → ${net.minionMaster}` : 'minion → master'),
      el('div', { class: 'link-ports' }, port(4505, 'publish'), port(4506, 'returns')),
      el('div', { class: 'link-note' }, pingWord),
      reachFailed && bothRunning
        ? el('button', { class: 'btn btn-small link-fix', type: 'button', onclick: repairLink, title: 'Point the minion at the master\'s current IP address and restart it' }, 'Repair link')
        : null,
      trafficEl);

    health.className = 'pill ' + (up ? 'pill-ok' : 'pill-bad');
    health.textContent = up ? 'Master and minion are talking' : `${failed.length || 1} check${failed.length === 1 ? '' : 's'} need attention`;

    $('#check-list').replaceChildren(...net.checks.map((check) =>
      el('li', { class: check.ok ? 'is-ok' : 'is-bad' },
        el('span', { class: 'mark' }, check.ok ? 'OK' : 'FAIL'),
        el('span', null, check.label, check.detail ? el('small', null, check.detail) : null))));
    if (!up) $('#checks').open = true;
  }

  async function refreshOverview() {
    try {
      state.overview = await api('/api/overview');
      renderOverview();
    } catch (err) {
      showBanner(err.message);
    }
  }

  async function refreshNetwork() {
    const health = $('#health');
    health.className = 'pill pill-muted';
    health.textContent = 'Checking the lab...';
    try {
      state.network = await api('/api/network');
      state.overview = Object.assign({}, state.overview, { master: state.network.master, minion: state.network.minion });
      renderOverview();
      renderNetwork();
    } catch (err) {
      health.className = 'pill pill-bad';
      health.textContent = 'Could not check the lab';
      showBanner(err.message);
    }
  }

  async function repairLink() {
    $('#health').textContent = 'Repairing the link...';
    try {
      await api('/api/network/repair', {});
      await new Promise((resolve) => setTimeout(resolve, 6000)); // give the minion time to reconnect
    } catch (err) {
      showBanner(err.message);
    }
    refreshNetwork();
  }

  // ---- commands ---------------------------------------------------------------------
  // Split "a 'b c' \"d e\"" into ["a", "b c", "d e"], like a shell would.
  function splitArgs(text) {
    const args = [];
    let current = '';
    let quote = null;
    let started = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) quote = null;
        else if (ch === '\\' && quote === '"' && i + 1 < text.length) { i += 1; current += text[i]; }
        else current += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        started = true;
      } else if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        current += text[i];
        started = true;
      } else if (/\s/.test(ch)) {
        if (started || current) args.push(current);
        current = '';
        started = false;
      } else {
        current += ch;
      }
    }
    if (quote) throw new Error('The arguments have an unclosed quote.');
    if (started || current) args.push(current);
    return args;
  }

  function showOutput(pre, data) {
    const isError = !data.ok;
    pre.classList.toggle('is-error', isError);
    const parts = [];
    if (data.result !== null && data.result !== undefined) parts.push(JSON.stringify(data.result, null, 2));
    if (data.raw) parts.push(data.raw.trim());
    if (data.stderr) parts.push(data.stderr);
    pre.textContent = parts.join('\n\n') || '(no output)';
  }

  async function runCommand(event) {
    if (event) event.preventDefault();
    const button = $('#run-go');
    const output = $('#run-output');
    const meta = $('#run-meta');
    let args;
    try {
      args = splitArgs($('#run-args').value);
    } catch (err) {
      output.classList.add('is-error');
      output.textContent = err.message;
      return;
    }
    button.disabled = true;
    meta.textContent = 'Running...';
    const started = performance.now();
    try {
      const data = await api('/api/salt/run', { target: $('#run-target').value, fun: $('#run-fun').value.trim(), args });
      meta.textContent = `${data.command}  ·  exit ${data.code}  ·  ${((performance.now() - started) / 1000).toFixed(1)}s`;
      showOutput(output, data);
    } catch (err) {
      meta.textContent = '';
      output.classList.add('is-error');
      output.textContent = err.message;
    }
    button.disabled = false;
  }

  const QUICK = [
    ['test.ping', '*', 'test.ping', ''],
    ['versions', '*', 'test.version', ''],
    ['os grains', '*', 'grains.item', 'os osrelease kernelrelease'],
    ['uptime', '*', 'cmd.run', 'uptime'],
    ['disk', '*', 'disk.usage', ''],
    ['ip addresses', '*', 'network.ip_addrs', ''],
    ['salt-minion service', '*', 'service.status', 'salt-minion'],
  ];

  function renderQuick() {
    $('#quick').replaceChildren(...QUICK.map(([label, target, fun, args]) =>
      el('button', {
        class: 'chip', type: 'button',
        onclick: () => {
          $('#run-target').value = target;
          $('#run-fun').value = fun;
          $('#run-args').value = args;
          runCommand();
        },
      }, label)));
  }

  // ---- states -------------------------------------------------------------------------
  async function loadStates() {
    const list = $('#state-list');
    list.replaceChildren(el('li', { class: 'hint' }, 'Loading...'));
    try {
      const data = await api('/api/salt/states');
      if (!data.states.length) {
        list.replaceChildren(el('li', { class: 'hint' }, 'No .sls files in /srv/salt yet.'));
        return;
      }
      list.replaceChildren(...data.states.map((item) =>
        el('li', null, el('button', {
          class: 'state-item' + (item.name === state.selectedState ? ' is-active' : ''), type: 'button',
          title: item.file, onclick: () => selectState(item.name),
        }, item.name))));
      if (!state.selectedState) selectState(data.states[0].name);
    } catch (err) {
      list.replaceChildren(el('li', { class: 'hint' }, err.message));
    }
  }

  async function selectState(name) {
    state.selectedState = name;
    for (const button of document.querySelectorAll('.state-item')) {
      button.classList.toggle('is-active', button.textContent === name);
    }
    $('#state-test').disabled = false;
    $('#state-apply').disabled = false;
    $('#state-apply').textContent = `Apply ${name}`;
    $('#state-file-title').textContent = `File behind "${name}"`;
    const pre = $('#state-file');
    pre.textContent = 'Loading...';
    try {
      const data = await api('/api/salt/state-file?name=' + encodeURIComponent(name));
      pre.textContent = data.content;
    } catch (err) {
      pre.textContent = err.message;
    }
  }

  // "file_|-labtest_dir_|-/opt/saltlab_|-directory" -> "file.directory"
  function stateFunction(key) {
    const parts = key.split('_|-');
    return parts.length === 4 ? `${parts[0]}.${parts[3]}` : key;
  }

  // A file diff reads better as plain text than as a JSON string.
  function changesText(changes) {
    const keys = Object.keys(changes);
    if (keys.length === 1 && keys[0] === 'diff' && typeof changes.diff === 'string') return changes.diff;
    return JSON.stringify(changes, null, 2);
  }

  function renderStateResult(data, dryRun, into) {
    const box = into || $('#state-result');
    box.replaceChildren();
    if (!data.result || typeof data.result !== 'object') {
      const pre = el('pre', { class: 'output' });
      showOutput(pre, data);
      box.append(pre);
      return;
    }
    for (const [minion, ret] of Object.entries(data.result)) {
      box.append(el('div', { class: 'result-minion' }, minion));
      if (!ret || typeof ret !== 'object' || Array.isArray(ret)) {
        box.append(el('pre', { class: 'output is-error' }, Array.isArray(ret) ? ret.join('\n') : String(ret)));
        continue;
      }
      const rows = Object.entries(ret)
        .filter(([, row]) => row && typeof row === 'object')
        .sort((a, b) => (a[1].__run_num__ || 0) - (b[1].__run_num__ || 0));
      let okCount = 0;
      let changed = 0;
      let failedCount = 0;
      const body = rows.map(([key, row]) => {
        const hasChanges = row.changes && Object.keys(row.changes).length > 0;
        let tag;
        if (row.result === false) { failedCount += 1; tag = el('span', { class: 'tag tag-bad' }, 'failed'); }
        else if (row.result === null) { changed += 1; tag = el('span', { class: 'tag tag-would' }, 'would change'); }
        else if (hasChanges) { okCount += 1; changed += 1; tag = el('span', { class: 'tag tag-changed' }, 'changed'); }
        else { okCount += 1; tag = el('span', { class: 'tag tag-ok' }, 'in place'); }
        return el('tr', null,
          el('td', null, tag),
          el('td', { class: 'mono' }, row.__id__ || key),
          el('td', { class: 'mono' }, stateFunction(key)),
          el('td', null, row.comment || '', hasChanges ? el('pre', null, changesText(row.changes)) : null));
      });
      const summary = dryRun
        ? `Dry run: ${changed} would change, ${rows.length - changed - failedCount} already in place, ${failedCount} failed. Nothing was changed.`
        : `${okCount} succeeded (${changed} changed), ${failedCount} failed.`;
      box.append(
        el('div', { class: 'result-summary' }, summary),
        el('table', { class: 'results' },
          el('thead', null, el('tr', null, el('th', null, 'Result'), el('th', null, 'ID'), el('th', null, 'Function'), el('th', null, 'Details'))),
          el('tbody', null, body)));
    }
    if (data.stderr) box.append(el('pre', { class: 'output is-error' }, data.stderr));
  }

  async function applyState(dryRun) {
    if (!state.selectedState) return;
    const meta = $('#state-meta');
    const buttons = [$('#state-test'), $('#state-apply')];
    buttons.forEach((button) => { button.disabled = true; });
    meta.textContent = dryRun ? 'Running a dry run on the minion...' : 'Applying the state...';
    $('#state-result').replaceChildren();
    const started = performance.now();
    try {
      const data = await api('/api/salt/apply', { target: $('#state-target').value, state: state.selectedState, test: dryRun });
      meta.textContent = `${data.command}  ·  exit ${data.code}  ·  ${((performance.now() - started) / 1000).toFixed(1)}s`;
      renderStateResult(data, dryRun);
    } catch (err) {
      meta.textContent = '';
      $('#state-result').replaceChildren(el('pre', { class: 'output is-error' }, err.message));
    }
    buttons.forEach((button) => { button.disabled = false; });
  }

  // ---- keys ---------------------------------------------------------------------------
  function renderKeys(data) {
    const group = (title, ids, actions) => el('div', { class: 'key-group' },
      el('h3', null, `${title} (${ids.length})`),
      ids.length ? ids.map((id) => el('div', { class: 'key-row' }, el('span', null, id),
        el('span', null, actions.map(([label, action]) =>
          el('button', { class: 'btn btn-small', type: 'button', onclick: () => keyAction(action, id) }, label)))))
        : el('div', { class: 'key-none' }, 'none'));
    $('#keys').replaceChildren(
      group('Accepted', data.accepted, [['Delete', 'delete']]),
      group('Waiting', data.pending, [['Accept', 'accept'], ['Reject', 'reject']]),
      group('Rejected', data.rejected, [['Delete', 'delete']]),
      group('Denied', data.denied, []));
  }

  async function loadKeys() {
    try {
      renderKeys(await api('/api/salt/keys'));
    } catch (err) {
      $('#keys').replaceChildren(el('div', { class: 'key-none' }, err.message));
    }
  }

  async function keyAction(action, id) {
    try {
      renderKeys(await api('/api/salt/key', { action, id }));
    } catch (err) {
      showBanner(err.message);
    }
    refreshNetwork();
  }

  // ---- tabs ---------------------------------------------------------------------------
  function showTab(name) {
    for (const tab of document.querySelectorAll('.workbench .tab')) {
      tab.classList.toggle('is-active', tab.dataset.tab === name);
    }
    for (const panel of ['commands', 'states', 'builder', 'keys', 'git', 'cloudinit', 'assistant', 'reports', 'plugins']) {
      $('#tab-' + panel).hidden = panel !== name;
    }
    if (name === 'states') loadStates();
    if (name === 'keys') loadKeys();
    if (name === 'git') gitCall('/api/git/status');
    if (name === 'assistant') loadAssistant();
    if (name === 'cloudinit') renderCloudInitPicker();
    if (name === 'builder' && window.VRMBuilder) window.VRMBuilder.show();
    if (name === 'reports' && window.VRMReports) window.VRMReports.showReports();
    if (name === 'plugins' && window.VRMReports) window.VRMReports.showPlugins();
  }

  // ---- terminals -------------------------------------------------------------------------
  const terminals = [];
  let terminalCount = 0;

  function activateTerminal(entry) {
    for (const item of terminals) {
      item.tab.classList.toggle('is-active', item === entry);
      item.pane.hidden = item !== entry;
    }
    $('#term-empty').hidden = terminals.length > 0;
    if (entry) {
      entry.fit.fit();
      entry.term.focus();
    }
  }

  function closeTerminal(entry) {
    entry.socket.close();
    entry.term.dispose();
    entry.tab.remove();
    entry.pane.remove();
    terminals.splice(terminals.indexOf(entry), 1);
    activateTerminal(terminals[terminals.length - 1] || null);
  }

  function openTerminal(vmName, asRoot) {
    const who = asRoot ? 'root' : loginUser();
    terminalCount += 1;
    const pane = el('div', { class: 'term-pane' });
    $('#term-panes').append(pane);
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace',
      fontSize: 13,
      scrollback: 5000,
      theme: { background: '#0a0d10', foreground: '#d7e0e8', cursor: '#3ddc97' },
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(pane);

    const entry = { term, fit, pane, socket: null, tab: null };
    entry.tab = el('button', { class: 'tab', type: 'button', onclick: () => activateTerminal(entry) },
      `${who}@${vmName}` + (terminalCount > 1 ? ` #${terminalCount}` : ''),
      el('span', {
        class: 'close', title: 'Close this terminal',
        onclick: (event) => { event.stopPropagation(); closeTerminal(entry); },
      }, '×'));
    $('#term-tabs').append(entry.tab);
    terminals.push(entry);
    activateTerminal(entry);

    const query = new URLSearchParams({ vm: vmName, token, cols: term.cols, rows: term.rows, root: asRoot ? '1' : '0' });
    const socket = new WebSocket(`ws://${location.host}/ws/terminal?${query}`);
    socket.binaryType = 'arraybuffer';
    entry.socket = socket;
    const send = (message) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    socket.addEventListener('message', (event) => {
      term.write(typeof event.data === 'string' ? event.data : new Uint8Array(event.data));
    });
    socket.addEventListener('close', () => term.write('\r\n\x1b[90m[disconnected]\x1b[0m\r\n'));
    term.onData((data) => send({ type: 'input', data }));
    term.onResize((size) => send({ type: 'resize', cols: size.cols, rows: size.rows }));
    pane.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  window.addEventListener('resize', () => {
    const active = terminals.find((item) => !item.pane.hidden);
    if (active) active.fit.fit();
  });

  // ---- event bus ------------------------------------------------------------------------
  const bus = { socket: null, paused: false, retry: null };
  const trafficEl = el('div', { class: 'link-traffic' }, '');
  let trafficTimer = null;

  // Flash the latest master/minion exchange on the link between the two machines.
  function showTraffic(event) {
    if (event.direction === 'local') return;
    const what = (event.data && event.data.fun) || event.kind;
    trafficEl.className = 'link-traffic is-live ' + (event.direction === 'out' ? 'is-out' : 'is-in');
    trafficEl.textContent = event.direction === 'out' ? `master → minion · ${what}` : `minion → master · ${what}`;
    clearTimeout(trafficTimer);
    trafficTimer = setTimeout(() => trafficEl.classList.remove('is-live'), 2500);
  }

  function busRow(event) {
    const time = (event.stamp.split('T')[1] || '').slice(0, 12) || new Date().toTimeString().slice(0, 8);
    const label = { out: 'master → minion', in: 'minion → master', local: 'master' }[event.direction] || 'master';
    const details = el('pre', { hidden: true }, JSON.stringify(event.data, null, 2));
    return el('div', { class: 'bus-row', 'data-direction': event.direction },
      el('button', { type: 'button', title: 'Show or hide the event data', onclick: () => { details.hidden = !details.hidden; } },
        el('span', { class: 'time' }, time),
        el('span', { class: 'dir dir-' + event.direction }, label),
        el('span', { class: 'summary', title: event.summary || event.kind }, event.summary || event.kind),
        el('span', { class: 'tag-name', title: event.tag }, event.tag)),
      details);
  }

  function busShows(direction) {
    const want = $('#bus-filter').value;
    return want === 'all' || want === direction;
  }

  function addBusEvent(event) {
    showTraffic(event);
    if (bus.paused) return;
    const list = $('#bus-list');
    const empty = list.querySelector('.bus-empty');
    if (empty) empty.remove();
    const row = busRow(event);
    row.hidden = !busShows(event.direction);
    list.prepend(row);
    while (list.children.length > 300) list.lastChild.remove();
  }

  function setBusStatus(kind, text) {
    const pill = $('#bus-status');
    pill.className = 'pill ' + kind;
    pill.textContent = text;
  }

  function connectBus() {
    clearTimeout(bus.retry);
    if (bus.socket) bus.socket.close();
    setBusStatus('pill-muted', 'Connecting...');
    const socket = new WebSocket(`ws://${location.host}/ws/events?token=${encodeURIComponent(token)}`);
    bus.socket = socket;
    socket.addEventListener('message', (message) => {
      let data;
      try {
        data = JSON.parse(message.data);
      } catch (err) {
        return;
      }
      if (data.type === 'event') addBusEvent(data.event);
      else if (data.type === 'status' && data.state === 'listening') setBusStatus('pill-ok', 'Listening');
      else if (data.type === 'status') setBusStatus('pill-warn', data.text);
    });
    socket.addEventListener('close', () => {
      if (bus.socket !== socket) return;
      if ($('#bus-status').classList.contains('pill-ok')) setBusStatus('pill-warn', 'Disconnected');
      bus.retry = setTimeout(connectBus, 15000);
    });
  }

  // ---- git ----------------------------------------------------------------------------------
  function gitField(label, id, value, placeholder, cls) {
    return el('label', { class: cls || '' }, label, el('input', { id, type: 'text', value: value || '', placeholder: placeholder || '', spellcheck: 'false' }));
  }

  function renderGit(status) {
    const body = $('#git-body');
    if (!status) return;
    if (!status.gitInstalled) {
      fill(body, el('p', { class: 'hint' }, 'git is not installed on the master. It is installed automatically when you connect a repository.'));
    }
    const keyCard = status.publicKey
      ? [el('p', null, 'For a private repository, or to push, add this public key to the repository as a deploy key. On GitHub: the repository\'s Settings, Deploy keys, Add deploy key, and tick "Allow write access".'),
        el('p', { class: 'git-key' }, status.publicKey),
        el('button', { class: 'btn btn-small', type: 'button', onclick: (event) => copyText(status.publicKey, event.target) }, 'Copy key')]
      : [el('p', null, 'A public repository needs no key: use its https:// address (read only). For a private repository, or to push, the master needs an SSH key.'),
        el('button', { class: 'btn', type: 'button', onclick: () => gitCall('/api/git/key', {}) }, 'Create the SSH key')];

    if (!status.connected) {
      fill(body, el('div', { class: 'git-grid' },
        el('div', { class: 'git-card' }, el('h3', null, '1. Give the master access'), keyCard),
        el('div', { class: 'git-card' }, el('h3', null, '2. Connect a repository'),
          el('div', { class: 'git-form' },
            gitField('Repository address', 'git-url', '', 'git@github.com:you/salt-states.git', 'wide'),
            gitField('Branch', 'git-branch', 'main'),
            gitField('Commit as (name)', 'git-name', '', 'optional'),
            gitField('Commit as (email)', 'git-email', '', 'optional', 'wide')),
          el('button', {
            class: 'btn btn-primary', type: 'button',
            onclick: () => gitCall('/api/git/connect', { url: $('#git-url').value, branch: $('#git-branch').value, name: $('#git-name').value, email: $('#git-email').value }),
          }, 'Connect'),
          el('p', { class: 'hint' }, 'If the repository is empty, the lab\'s current states become its first commit. If it already has files, /srv/salt takes them over and a copy of the old folder is kept on the master.'))));
      return;
    }
    const sync = [];
    if (status.ahead) sync.push(`${status.ahead} commit${status.ahead === 1 ? '' : 's'} to push`);
    if (status.behind) sync.push(`${status.behind} behind (as of the last pull)`);
    fill(body, el('div', { class: 'git-grid' },
      el('div', { class: 'git-card' }, el('h3', null, 'Connected'),
        el('p', { class: 'mono' }, status.remote),
        el('p', null, `Branch ${status.branch}` + (sync.length ? ' · ' + sync.join(', ') : '')),
        el('div', { class: 'git-row' },
          el('button', { class: 'btn btn-primary', type: 'button', onclick: () => gitCall('/api/git/pull', {}) }, 'Pull latest states'),
          el('button', { class: 'btn', type: 'button', onclick: () => gitCall('/api/git/disconnect', {}) }, 'Disconnect')),
        el('h3', null, `Changes in the lab (${status.changes.length})`),
        status.changes.length
          ? el('ul', { class: 'git-list' }, status.changes.map((change) => el('li', null, el('span', { class: 'mono' }, change.code), change.path)))
          : el('p', { class: 'hint' }, 'Nothing changed since the last commit.'),
        el('div', { class: 'git-row' },
          gitField('Commit message', 'git-commit-message', '', 'What changed?'),
          el('button', { class: 'btn', type: 'button', onclick: () => gitCall('/api/git/commit', { message: $('#git-commit-message').value }) }, 'Commit and push'))),
      el('div', { class: 'git-card' }, el('h3', null, 'Recent commits'),
        status.commits.length
          ? el('ul', { class: 'git-list' }, status.commits.map((commit) => el('li', null, el('span', { class: 'mono' }, commit.id), `${commit.subject} (${commit.author}, ${commit.when})`)))
          : el('p', { class: 'hint' }, 'No commits yet.'),
        el('h3', null, 'Deploy key'), keyCard,
        el('p', { class: 'hint' }, 'After a pull, open the States tab to apply the repository\'s states to the minion.'))));
  }

  async function copyText(text, button) {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
    } catch (err) {
      button.textContent = 'Select the key and copy it';
    }
  }

  async function gitCall(path, body) {
    const meta = $('#git-message');
    meta.textContent = 'Working on the master...';
    try {
      const data = await api(path, body);
      meta.textContent = data.message || '';
      renderGit(data.status);
    } catch (err) {
      meta.textContent = err.message;
    }
  }

  // ---- cloud-init ------------------------------------------------------------------------------
  function renderCloudInitPicker() {
    const view = state.overview;
    if (!view) return;
    fill($('#ci-pick'), [view.master, view.minion].concat(view.extra || []).map((vm) =>
      el('button', { class: 'btn', type: 'button', disabled: vm.state !== 'Running', onclick: () => loadCloudInit(vm.name) }, vm.name)));
  }

  async function loadCloudInit(vmName) {
    $('#ci-status').textContent = `Reading ${vmName}...`;
    $('#ci-userdata').textContent = '';
    $('#ci-log').textContent = '';
    try {
      const data = await api('/api/cloudinit?vm=' + encodeURIComponent(vmName));
      $('#ci-status').textContent = `${data.vm}\n${data.status}`;
      $('#ci-userdata').textContent = data.userData || '(none)';
      $('#ci-log').textContent = data.log || '(empty)';
    } catch (err) {
      $('#ci-status').textContent = err.message;
    }
  }

  // ---- assistant -------------------------------------------------------------------------------
  const ai = { history: [], loaded: false, busy: false };

  function renderProfile(profile) {
    const list = $('#ai-profile');
    if (!profile) {
      fill(list, el('li', null, 'Nothing yet. Press "Learn the lab" so the model knows your minions and states.'));
      $('#ai-learn').textContent = 'Learn the lab';
      return;
    }
    fill(list, profile.lines.map((line) => el('li', null, line)),
      el('li', { class: 'hint' }, 'Learned ' + new Date(profile.learnedAt).toLocaleString()));
    $('#ai-learn').textContent = 'Learn again';
  }

  async function loadAssistant() {
    const pill = $('#ai-status');
    try {
      const data = await api('/api/assistant/status');
      pill.className = 'pill ' + (data.reachable ? 'pill-ok' : 'pill-bad');
      pill.textContent = data.reachable ? `Lemonade at ${data.baseUrl.replace(/^https?:\/\//, '')}` : 'Lemonade is not running';
      const select = $('#ai-model');
      const chosen = select.value || data.model;
      fill(select, data.models.map((id) => el('option', { value: id }, id)));
      if (data.models.includes(chosen)) select.value = chosen;
      if (data.configuredMissing) {
        pill.className = 'pill pill-warn';
        pill.textContent = `Lemonade has no model "${data.configured}" (llmModel in vrmachine.config.json): download it in Lemonade, or pick one here`;
      }
      renderProfile(data.profile);
      if (!ai.loaded) {
        ai.loaded = true;
        $('#ai-knows').open = !data.profile;
        aiMessage('assistant', data.reachable
          ? 'Tell me what you want to do on the lab. I turn it into one Salt command and show it to you. Commands that change something wait for your OK.'
          : data.error);
      }
    } catch (err) {
      pill.className = 'pill pill-bad';
      pill.textContent = err.message;
    }
  }

  function aiMessage(role, text) {
    const bubble = el('div', { class: 'ai-msg ' + role }, el('div', { class: 'text' }, text));
    const log = $('#ai-log');
    log.append(bubble);
    log.scrollTop = log.scrollHeight;
    return bubble;
  }

  async function learnLab() {
    const button = $('#ai-learn');
    button.disabled = true;
    button.textContent = 'Learning...';
    try {
      renderProfile(await api('/api/assistant/learn', {}));
    } catch (err) {
      fill($('#ai-profile'), el('li', null, err.message));
      button.textContent = 'Learn the lab';
    }
    button.disabled = false;
  }

  // Run what the model proposed, show the output, then ask the model to explain it.
  async function aiRun(action, question, card) {
    const row = card.querySelector('.row');
    fill(row, el('span', { class: 'ai-hint' }, 'Running on the master...'));
    let data;
    try {
      data = action.type === 'apply'
        ? await api('/api/salt/apply', { target: action.target, state: action.state, test: action.test })
        : await api('/api/salt/run', { target: action.target, fun: action.fun, args: action.args });
    } catch (err) {
      fill(row, el('span', { class: 'note' }, err.message));
      return;
    }
    fill(row, el('span', { class: 'ai-hint' }, `Done · exit ${data.code}`));
    const output = el('pre', null);
    showOutput(output, data);
    card.append(output);
    ai.history.push({ role: 'user', content: `(VRMachine ran: ${data.command} - exit ${data.code})` });
    const explain = el('div', { class: 'explain ai-hint' }, 'Reading the result...');
    card.parentNode.append(explain);
    try {
      const answer = await api('/api/assistant/explain', {
        question, command: data.command, result: data.result !== null ? data.result : (data.raw || data.stderr), model: $('#ai-model').value,
      });
      explain.className = 'explain';
      explain.textContent = answer.say || '';
    } catch (err) {
      explain.textContent = 'The result is shown, but the model could not summarise it: ' + err.message;
    }
    $('#ai-log').scrollTop = $('#ai-log').scrollHeight;
  }

  async function aiAsk(event) {
    event.preventDefault();
    const input = $('#ai-input');
    const prompt = input.value.trim();
    if (!prompt || ai.busy) return;
    ai.busy = true;
    $('#ai-send').disabled = true;
    input.value = '';
    aiMessage('user', prompt);
    const bubble = aiMessage('assistant', 'Thinking...');
    try {
      const data = await api('/api/assistant/ask', { prompt, history: ai.history, model: $('#ai-model').value });
      bubble.querySelector('.text').textContent = data.say || (data.action ? 'Here is the command I would run.' : 'I have no answer for that.');
      ai.history.push({ role: 'user', content: prompt });
      ai.history.push({ role: 'assistant', content: (data.say || '') + (data.action ? ` [proposed: ${data.action.command}]` : '') });
      ai.history = ai.history.slice(-8);
      if (data.problem) bubble.append(el('div', { class: 'note' }, data.problem));
      if (data.action) {
        const action = data.action;
        const card = el('div', { class: 'ai-cmd' }, el('code', null, action.command), el('div', { class: 'row' }));
        bubble.append(card);
        if (action.readOnly && $('#ai-auto').checked) {
          aiRun(action, prompt, card);
        } else {
          fill(card.querySelector('.row'),
            el('button', { class: 'btn btn-primary btn-small', type: 'button', onclick: () => aiRun(action, prompt, card) }, action.readOnly ? 'Run' : 'Run this change'),
            el('button', { class: 'btn btn-small', type: 'button', onclick: () => fill(card.querySelector('.row'), el('span', { class: 'ai-hint' }, 'Not run.')) }, 'Skip'),
            action.readOnly ? null : el('span', { class: 'ai-hint' }, 'This can change the minion, so it waits for you.'));
        }
      }
    } catch (err) {
      bubble.querySelector('.text').textContent = err.message;
    }
    ai.busy = false;
    $('#ai-send').disabled = false;
    $('#ai-log').scrollTop = $('#ai-log').scrollHeight;
    input.focus();
  }

  // What the State Builder (builder.js) shares with this file.
  window.VRM = {
    $, el, fill, api, showOutput, renderStateResult, showBanner, showTab,
    minion: () => (state.overview && state.overview.minion ? state.overview.minion.name : 'salt-minion'),
    minions: minionNames,
  };

  // ---- start ----------------------------------------------------------------------------
  $('#run-form').addEventListener('submit', runCommand);
  $('#refresh').addEventListener('click', () => { refreshOverview(); refreshNetwork(); });
  $('#states-reload').addEventListener('click', loadStates);
  $('#keys-reload').addEventListener('click', loadKeys);
  $('#state-test').addEventListener('click', () => applyState(true));
  $('#state-apply').addEventListener('click', () => applyState(false));
  for (const tab of document.querySelectorAll('.workbench .tab')) {
    tab.addEventListener('click', () => showTab(tab.dataset.tab));
  }
  $('#git-reload').addEventListener('click', () => gitCall('/api/git/status'));
  $('#ai-form').addEventListener('submit', aiAsk);
  $('#ai-learn').addEventListener('click', learnLab);
  $('#bus-filter').addEventListener('change', () => {
    for (const row of document.querySelectorAll('.bus-row')) row.hidden = !busShows(row.dataset.direction);
  });
  $('#bus-clear').addEventListener('click', () => $('#bus-list').replaceChildren());
  $('#bus-pause').addEventListener('click', (event) => {
    bus.paused = !bus.paused;
    event.target.textContent = bus.paused ? 'Resume' : 'Pause';
  });
  $('#bus-ping').addEventListener('click', () => {
    api('/api/salt/run', { target: '*', fun: 'test.ping', args: [], timeout: 10 }).catch((err) => showBanner(err.message));
  });
  $('#minion-add-open').addEventListener('click', () => {
    $('#minion-add').hidden = !$('#minion-add').hidden;
    if (!$('#minion-add').hidden) $('#minion-name').focus();
  });
  $('#minion-add').addEventListener('submit', (event) => {
    event.preventDefault();
    startMinion($('#minion-name').value.trim(), $('#minion-release').value);
  });
  renderQuick();
  renderNetwork();
  connectBus();
  watchMinionJob();
  refreshOverview().then(refreshNetwork);
  setInterval(refreshNetwork, 60000);
})();
