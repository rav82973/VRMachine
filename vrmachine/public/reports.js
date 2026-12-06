(() => {
  'use strict';
  // The Reports tab (what happened in the lab) and the Plugins tab (optional add-ons such as e-mail).

  const { $, el, fill, api } = window.VRM;

  const pill = (kind, text, id) => el('span', { class: `pill pill-${kind}`, id: id || null }, text);
  const when = (iso) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString([], { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  async function busy(button, label, work) {
    const text = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try {
      return await work();
    } finally {
      button.disabled = false;
      button.textContent = text;
    }
  }

  // ---- Reports ---------------------------------------------------------------------------
  const rp = { days: '7', minion: '', data: null };
  const PERIODS = [['1', 'the last 24 hours'], ['7', 'the last 7 days'], ['30', 'the last 30 days'], ['0', 'everything stored']];
  const LEVEL = { high: 'tag-bad', medium: 'tag-would', info: 'tag-changed' };
  const KIND = { finding: 'security finding', beacon: 'beacon event', key: 'minion key', state: 'state', orchestration: 'orchestration' };

  function tile(count, label, tone, id) {
    return el('div', { class: `rp-tile${count && tone ? ' rp-' + tone : ''}`, id },
      el('div', { class: 'rp-count' }, String(count)),
      el('div', { class: 'rp-label' }, label));
  }

  function eventRow(item) {
    const level = item.severity ? el('span', { class: 'tag ' + (LEVEL[item.severity] || '') }, item.severity) : el('span', { class: 'tag' }, 'event');
    return el('tr', { class: 'rp-row', 'data-type': item.type },
      el('td', { class: 'mono' }, when(item.at)),
      el('td', {}, level),
      el('td', { class: 'mono' }, item.minion || '-'),
      el('td', { class: 'mono' }, item.type === 'key' ? 'key' : item.beacon || '-'),
      el('td', {},
        el('div', {}, item.summary),
        item.reasons && item.reasons.length > 1 ? el('div', { class: 'hint' }, item.reasons.join(' · ')) : null,
        el('div', { class: 'hint mono' }, item.tag)));
  }

  function runRow(item) {
    const result = item.dry
      ? el('span', { class: 'tag ' + (item.ok ? 'tag-would' : 'tag-bad') }, item.ok ? 'dry run' : 'dry run failed')
      : el('span', { class: 'tag ' + (item.ok ? 'tag-ok' : 'tag-bad') }, item.ok ? 'succeeded' : 'failed');
    const did = item.type === 'orchestration'
      ? 'orchestration'
      : !item.total ? 'Salt could not read the state'
        : item.dry ? `${item.wouldChange} would change of ${item.total}` : `${item.total - item.failed} of ${item.total} succeeded, ${item.changed} changed`;
    return el('tr', { class: 'rp-row', 'data-type': item.type },
      el('td', { class: 'mono' }, when(item.at)),
      el('td', {}, result),
      el('td', { class: 'mono' }, item.minion || '-'),
      el('td', { class: 'mono' }, item.state || '-'),
      el('td', {}, el('div', {}, did), item.error ? el('div', { class: 'hint' }, item.error) : null));
  }

  function table(id, heads, rows, empty) {
    if (!rows.length) return el('p', { class: 'hint rp-empty', id }, empty);
    const shown = rows.slice(0, 200);
    return el('div', {},
      el('table', { class: 'results rp-table', id }, el('thead', {}, el('tr', {}, heads.map((head) => el('th', {}, head)))), el('tbody', {}, shown)),
      rows.length > shown.length ? el('p', { class: 'hint' }, `Showing the newest ${shown.length} of ${rows.length}. "Download as CSV" has them all.`) : null);
  }

  function csv(items) {
    // A cell that starts with = + - or @ would be run as a formula by a spreadsheet: it gets a quote in front.
    const cell = (value) => {
      let text = String(value === undefined || value === null ? '' : value);
      if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
      return '"' + text.replace(/"/g, '""') + '"';
    };
    const lines = [['time (UTC)', 'kind', 'severity', 'result', 'minion', 'beacon or state', 'summary', 'event tag'].map(cell).join(',')];
    for (const item of items) {
      const result = item.type === 'state' || item.type === 'orchestration' ? (item.dry ? 'dry run' : item.ok ? 'succeeded' : 'failed') : '';
      lines.push([item.at, KIND[item.type] || item.type, item.severity || '', result, item.minion, item.beacon || item.state || '', item.summary, item.tag].map(cell).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }

  function download() {
    if (!rp.data) return;
    const link = el('a', { href: URL.createObjectURL(new Blob([csv(rp.data.items)], { type: 'text/csv;charset=utf-8' })), download: `vrmachine-report-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  }

  function renderReports() {
    const host = $('#reports-body');
    const data = rp.data;
    const recording = data.recording || { state: 'off', text: '' };
    const select = (id, options, value, change) => el('select', { id, onchange: change }, options.map(([key, text]) => el('option', { value: key, selected: key === value ? '' : null }, text)));
    const events = data.items.filter((item) => item.type === 'finding' || item.type === 'beacon' || item.type === 'key');
    const runs = data.items.filter((item) => item.type === 'state' || item.type === 'orchestration');
    const totals = data.totals;
    const note = el('span', { class: 'hint', id: 'rp-note' });

    fill(host,
      el('div', { class: 'rp-bar' },
        pill(recording.state === 'recording' ? 'ok' : recording.state === 'waiting' ? 'warn' : 'muted', recording.state === 'recording' ? 'Recording' : recording.state === 'waiting' ? 'Not recording' : 'Off', 'rp-recording'),
        el('span', { class: 'hint rp-grow' }, recording.text + (data.oldest ? ` The oldest entry is from ${when(data.oldest)}.` : '')),
        el('label', { class: 'rp-pick' }, 'Show', select('rp-days', PERIODS, rp.days, (event) => { rp.days = event.target.value; loadReports(); })),
        el('label', { class: 'rp-pick' }, 'Minion', select('rp-minion', [['', 'all']].concat(data.minions.map((name) => [name, name])), rp.minion, (event) => { rp.minion = event.target.value; loadReports(); })),
        el('button', { class: 'btn', type: 'button', id: 'rp-refresh', onclick: loadReports }, 'Refresh'),
        el('button', { class: 'btn', type: 'button', id: 'rp-csv', disabled: !data.items.length, onclick: download }, 'Download as CSV'),
        el('button', {
          class: 'btn btn-danger', type: 'button', id: 'rp-clear', disabled: !data.stored,
          onclick: async (event) => {
            if (event.target.dataset.armed !== '1') {      // the first click asks, the second one does it
              event.target.dataset.armed = '1';
              event.target.textContent = `Really delete all ${data.stored} entries?`;
              setTimeout(() => { if (event.target.isConnected) { event.target.dataset.armed = ''; event.target.textContent = 'Clear the history'; } }, 6000);
              return;
            }
            try {
              await api('/api/reports/clear', { confirm: true });
              await loadReports();
            } catch (err) {
              note.textContent = err.message;
            }
          },
        }, 'Clear the history')),
      note,
      el('div', { class: 'rp-tiles' },
        tile(totals.findingsHigh, 'security findings, high', 'bad', 'rp-t-high'),
        tile(totals.findingsMedium + totals.keyEvents, 'security findings, medium', 'warn', 'rp-t-medium'),
        tile(totals.beaconEvents + totals.findingsInfo, 'other beacon events', '', 'rp-t-beacon'),
        tile(totals.statesApplied, 'states applied without a failure', 'ok', 'rp-t-applied'),
        tile(totals.statesFailed, 'runs that failed', 'bad', 'rp-t-failed'),
        tile(totals.dryRuns, 'dry runs', '', 'rp-t-dry'),
        tile(totals.orchestrations, 'orchestrations', '', 'rp-t-orch')),
      el('div', { class: 'panel-title' }, 'Security and beacon events'),
      table('rp-events', ['When', 'Severity', 'Minion', 'Beacon', 'What happened'], events.map(eventRow),
        'Nothing in this period. Beacon events show up here once a beacon is switched on in the State Builder (step 4); the anomaly_watch beacon adds security findings.'),
      el('div', { class: 'panel-title' }, 'States that were run'),
      table('rp-runs', ['When', 'Result', 'Minion', 'State', 'What it did'], runs.map(runRow),
        'No state was run in this period. Dry runs and applied states are listed here, also the ones started from a terminal.'),
      el('p', { class: 'hint' }, 'The history is kept on this PC only, in the data folder of VRMachine, up to 5,000 entries. It is recorded while VRMachine runs and the master is up; what happens in between is not seen.'));
  }

  async function loadReports() {
    const host = $('#reports-body');
    try {
      rp.data = await api(`/api/reports?days=${encodeURIComponent(rp.days)}&minion=${encodeURIComponent(rp.minion)}&limit=2000`);
      renderReports();
    } catch (err) {
      fill(host, el('p', { class: 'hint' }, err.message));
    }
  }

  // ---- Plugins ---------------------------------------------------------------------------
  function control(plugin, field) {
    const id = `pl-${plugin.id}-${field.key}`;
    const value = plugin.settings[field.key];
    if (field.type === 'bool') {
      return el('label', { class: 'pl-check' }, el('input', { type: 'checkbox', id, checked: value === true ? '' : null }), field.label);
    }
    let input;
    if (field.type === 'choice') {
      input = el('select', { id }, field.options.map(([key, text]) => el('option', { value: key, selected: key === value ? '' : null }, text)));
    } else if (field.type === 'secret') {
      input = el('input', { type: 'password', id, autocomplete: 'new-password', spellcheck: 'false', placeholder: plugin.secretSet[field.key] ? 'stored - leave empty to keep it' : '' });
    } else {
      input = el('input', { type: field.type === 'number' ? 'number' : 'text', id, spellcheck: 'false', autocomplete: 'off', placeholder: field.placeholder || '', value: value === undefined || value === null ? '' : String(value) });
    }
    return el('label', { class: 'pl-field' }, field.label, input, field.hint ? el('span', { class: 'hint' }, field.hint) : null);
  }

  function collect(plugin) {
    const settings = {};
    for (const field of plugin.fields) {
      const node = $(`#pl-${plugin.id}-${field.key}`);
      if (!node) continue;
      settings[field.key] = field.type === 'bool' ? node.checked : field.type === 'number' ? Number(node.value) : node.value;
    }
    return settings;
  }

  function pluginCard(plugin) {
    const groups = [];
    for (const field of plugin.fields) {
      const name = field.group || 'Settings';
      let group = groups.find((item) => item.name === name);
      if (!group) groups.push(group = { name, fields: [] });
      group.fields.push(field);
    }
    const note = el('p', { class: 'meta', id: `pl-${plugin.id}-note` });
    const say = (text, bad) => { note.textContent = text; note.classList.toggle('is-bad', !!bad); };
    const enabled = el('input', { type: 'checkbox', id: `pl-${plugin.id}-enabled`, checked: plugin.enabled ? '' : null });
    const save = async (button, extra) => {
      try {
        const data = await busy(button, 'Saving...', () => api('/api/plugins/save', Object.assign({ id: plugin.id, enabled: enabled.checked, settings: collect(plugin) }, extra || {})));
        Object.assign(plugin, data);
        await loadPlugins();
        const fresh = $(`#pl-${plugin.id}-note`);
        if (fresh) fresh.textContent = data.enabled ? 'Saved. The plugin is switched on.' : 'Saved. The plugin is switched off.';
        return true;
      } catch (err) {
        say(err.message, true);
        return false;
      }
    };
    const last = plugin.last
      ? el('p', { class: 'hint', id: `pl-${plugin.id}-last` }, `Last action (${when(plugin.last.at)}): ${plugin.last.ok ? '' : 'failed - '}${plugin.last.text}`)
      : el('p', { class: 'hint', id: `pl-${plugin.id}-last` }, 'It has not done anything since VRMachine started.');
    return el('div', { class: 'pl-card', id: `pl-${plugin.id}` },
      el('div', { class: 'pl-head' },
        el('div', { class: 'pl-title' }, plugin.label),
        pill(plugin.enabled ? 'ok' : 'muted', plugin.enabled ? 'switched on' : 'switched off', `pl-${plugin.id}-state`)),
      el('p', {}, plugin.about),
      plugin.leaves ? el('p', { class: 'hint' }, 'What leaves this PC: ' + plugin.leaves) : null,
      el('label', { class: 'pl-check pl-enable' }, enabled, 'Switch this plugin on'),
      groups.map((group) => el('fieldset', { class: 'pl-group' }, el('legend', {}, group.name), el('div', { class: 'pl-grid' }, group.fields.map((field) => control(plugin, field))))),
      el('div', { class: 'pl-actions' },
        el('button', { class: 'btn btn-primary', type: 'button', id: `pl-${plugin.id}-save`, onclick: (event) => save(event.target) }, 'Save'),
        plugin.canTest ? el('button', {
          class: 'btn', type: 'button', id: `pl-${plugin.id}-test`,
          onclick: async (event) => {
            const button = event.target;
            if (!(await save($(`#pl-${plugin.id}-save`)))) return;      // test what is on the screen, not an older version
            const again = $(`#pl-${plugin.id}-test`) || button;
            const line = $(`#pl-${plugin.id}-note`);
            try {
              const data = await busy(again, 'Sending...', () => api('/api/plugins/test', { id: plugin.id }));
              line.textContent = data.text;
              line.classList.remove('is-bad');
            } catch (err) {
              line.textContent = err.message;
              line.classList.add('is-bad');
            }
          },
        }, 'Save and send a test') : null,
        Object.values(plugin.secretSet).some(Boolean) ? el('button', {
          class: 'btn', type: 'button', id: `pl-${plugin.id}-forget`,
          onclick: (event) => save(event.target, { clear: Object.keys(plugin.secretSet) }),
        }, 'Forget the stored password') : null),
      note,
      last);
  }

  async function loadPlugins() {
    const host = $('#plugins-body');
    try {
      const data = await api('/api/plugins');
      fill(host,
        el('p', { class: 'hint' }, `Plugins are optional add-ons. Each one is off until you switch it on here, and each is a folder under ${data.folder} that can be deleted. A plugin is told about everything that goes into the Reports tab.`),
        data.problems.map((text) => el('p', { class: 'meta is-bad' }, text)),
        data.plugins.length ? data.plugins.map(pluginCard) : el('p', { class: 'hint', id: 'pl-none' }, 'No plugin is installed.'));
    } catch (err) {
      fill(host, el('p', { class: 'hint' }, err.message));
    }
  }

  window.VRMReports = { showReports: loadReports, showPlugins: loadPlugins };
})();
