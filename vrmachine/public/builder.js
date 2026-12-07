(() => {
  'use strict';
  // The State Builder tab. It walks through the pieces of a Salt setup:
  //   1 folders and source files  2 map.jinja  3 states  4 beacons  5 reactor  + drafts from the local model
  // Everything that is built lands in the editor first; nothing reaches the master until "Save" is pressed.

  const { $, el, fill, api, renderStateResult } = window.VRM;
  const minion = () => window.VRM.minion();
  const pane = () => $('#sb-pane');

  const sb = {
    loaded: false, step: 'folders', tree: null, formula: '', lib: null, map: null,
    file: null,          // { path, saved } - saved is the text on the master, or null for a file that is not there yet
    info: null,          // the state function shown in step 2
    lastValue: null,     // the value box that had the cursor last (chips insert text there)
    drawn: 0,            // counts how often the left side was drawn
    reactorTag: '',      // handed from the beacon step to the reactor step
    beacons: null,
    pickBeacon: '',      // the beacon to show when the beacon step is drawn next
    askName: '',         // handed to the Ask Qwen step: the name of the file to draft
  };

  const CUSTOM = '+custom';    // the "write your own" entry of the beacon list; cannot be a beacon's name
  const BEACON_NAME = /^[a-z][a-z0-9_]{1,39}$/;

  // ---- small helpers -------------------------------------------------------------------------
  function saltUrl(path) {
    return path.startsWith('/srv/salt/') ? 'salt://' + path.slice('/srv/salt/'.length) : '';
  }

  function stateName(path) {
    if (!path.startsWith('/srv/salt/') || !path.endsWith('.sls')) return '';
    let name = path.slice('/srv/salt/'.length, -4);
    if (name === 'top') return '';
    if (name.endsWith('/init')) name = name.slice(0, -5);
    const parts = name.split('/');
    return parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)) ? parts.join('.') : '';
  }

  function note(text, isBad) {
    const box = $('#sb-note');
    box.textContent = text || '';
    box.classList.toggle('sb-bad', !!isBad);
  }

  function field(label, control, cls) {
    return el('label', { class: cls || null }, label, control);
  }

  function textInput(props) {
    return el('input', Object.assign({ type: 'text', spellcheck: 'false', autocomplete: 'off' }, props));
  }

  function choice(props, options, selected) {
    const node = el('select', props, options.map(([value, label]) => el('option', { value }, label)));
    if (selected !== undefined && options.some(([value]) => value === selected)) node.value = selected;
    return node;
  }

  function areaInput(props) {
    return el('textarea', Object.assign({ spellcheck: 'false', rows: '3' }, props));
  }

  function steps(...items) {
    return el('ol', { class: 'sb-how' }, items.map((item) => el('li', null, item)));
  }

  function code(text) {
    return el('code', null, text);
  }

  async function busy(button, label, work) {
    const old = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try {
      return await work();
    } finally {
      button.disabled = false;
      button.textContent = old;
    }
  }

  // ---- the editor -----------------------------------------------------------------------------
  function editorText() {
    return $('#sb-text').value;
  }

  function isDirty() {
    return !!sb.file && editorText() !== (sb.file.saved === null ? '' : sb.file.saved) && !(sb.file.saved === null && !editorText().trim());
  }

  // ---- keeping a file on this PC: Download, and Git-Save into the repository's states folder ----
  function downloadName(file) {
    // /srv/salt/web/init.sls -> web.yaml ; /srv/salt/beacons/disk.sls -> beacons-disk.yaml ; other files keep their name
    const parts = file.path.split('/').slice(3);
    const last = parts[parts.length - 1];
    if (!/\.sls$/.test(last)) return parts.join('-');
    const stem = last === 'init.sls' ? parts.slice(0, -1) : parts.slice(0, -1).concat(last.replace(/\.sls$/, ''));
    return (stem.join('-') || 'state') + '.yaml';
  }

  function downloadFile() {
    if (!sb.file || !editorText().trim()) return;
    const name = downloadName(sb.file);
    const text = editorText().replace(/\r\n?/g, '\n');
    const link = el('a', { href: URL.createObjectURL(new Blob([text.endsWith('\n') ? text : text + '\n'], { type: 'application/yaml;charset=utf-8' })), download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    note(`Downloaded as ${name}. It holds what is in the editor now, saved or not.${/\.yaml$/.test(name) ? ' Salt itself expects the ending .sls; rename it if you copy it to a master by hand.' : ''}`);
  }

  async function gitSave() {
    if (!sb.file || !$('#sb-git-check').checked) return;
    try {
      const data = await busy($('#sb-git-save'), 'Saving...', () => api('/api/builder/git-save', { path: sb.file.path, content: editorText() }));
      note(`${data.changed ? 'Saved' : 'Already saved'} as ${data.relative} in the repository folder on this PC. ${data.git.text}`, data.git.state === 'failed');
    } catch (err) {
      note(err.message, true);
    }
  }

  // ---- colors in the editor --------------------------------------------------------------
  // The editor is a plain text box. A second layer under it shows the same text in color; the text of
  // the box itself is see-through. YAML and Jinja are colored; other files (Python, HTML) stay plain.
  const esc = (text) => text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));
  const span = (cls, text) => (text ? `<span class="${cls}">${esc(text)}</span>` : '');

  function colorValue(text) {
    // what follows a key or a list dash: a string, a number, a word such as True, or plain text
    let out = '';
    let rest = text;
    while (rest) {
      let match;
      if ((match = /^(\s+)/.exec(rest))) out += match[1];
      else if ((match = /^#.*$/.exec(rest)) && (rest === text.trimStart() || /\s$/.test(text.slice(0, text.length - rest.length)))) out += span('y-com', match[0]);
      else if ((match = /^\{\{.*?\}\}|^\{%.*?%\}|^\{#.*?#\}/.exec(rest))) out += span('y-jinja', match[0]);
      else if ((match = /^'(?:[^']|'')*'|^"(?:[^"\\]|\\.)*"/.exec(rest))) out += span('y-str', match[0]);
      else if ((match = /^(?:True|False|true|false|yes|no|null|None|~)(?=\s|$)/.exec(rest))) out += span('y-const', match[0]);
      else if ((match = /^-?\d+(?:\.\d+)?%?(?=\s|$)/.exec(rest))) out += span('y-num', match[0]);
      else if ((match = /^[|>][+-]?(?=\s|$)/.exec(rest))) out += span('y-punct', match[0]);
      else if ((match = /^[^\s{#'"]+|^./.exec(rest))) out += esc(match[0]);
      rest = rest.slice(match[0].length);
    }
    return out;
  }

  function colorYaml(text) {
    const out = [];
    let block = -1;          // inside "contents: |": the indent of the key that started it
    let comment = false;     // inside a Jinja comment that runs over several lines
    for (const line of text.split('\n')) {
      const indent = line.length - line.trimStart().length;
      if (comment) {
        out.push(span('y-com', line));
        if (line.includes('#}')) comment = false;
        continue;
      }
      if (block >= 0) {
        if (!line.trim() || indent > block) {
          out.push(line.replace(/(\{\{.*?\}\})|([^{]+|\{)/g, (all, jinja, plain) => (jinja ? span('y-jinja', jinja) : span('y-str', plain))));
          continue;
        }
        block = -1;
      }
      const trimmed = line.trimStart();
      if (trimmed.startsWith('{#') && !trimmed.includes('#}')) {
        comment = true;
        out.push(span('y-com', line));
        continue;
      }
      if (trimmed.startsWith('#')) {
        out.push(span('y-com', line));
        continue;
      }
      if (/^\{[%#]/.test(trimmed) && /[%#]\}\s*$/.test(trimmed)) {
        out.push(line.slice(0, indent) + span(trimmed.startsWith('{#') ? 'y-com' : 'y-jinja', trimmed));
        continue;
      }
      const match = /^(\s*)(- )?((?:'[^']*'|"[^"]*"|[^\s#:'"-][^:#]*?|\{\{.*?\}\}[^:#]*?|[^\s#:'"]*\{\{.*?\}\}[^:#]*?))(:)(\s.*|)$/.exec(line);
      if (match) {
        const [, lead, dash, key, colon, value] = match;
        const cls = !lead && !dash ? 'y-id' : /^[a-z_]+\.[a-z_]+$/.test(key) && !dash ? 'y-fun' : 'y-key';
        const name = key.replace(/(\{\{.*?\}\})|([^{]+|\{)/g, (all, jinja, plain) => (jinja ? span('y-jinja', jinja) : span(cls, plain)));
        out.push(lead + span('y-punct', dash || '') + name + span('y-punct', colon) + colorValue(value));
        if (/^\s*[|>][+-]?\s*$/.test(value)) block = indent + (dash ? 2 : 0);
        continue;
      }
      const item = /^(\s*)(- ?)(.*)$/.exec(line);
      out.push(item && (item[2] === '- ' || !item[3]) ? item[1] + span('y-punct', item[2]) + colorValue(item[3]) : colorValue(line));
    }
    return out.join('\n');
  }

  const colors = { text: null, path: null };
  function paintEditor() {
    const box = $('#sb-text');
    const layer = $('#sb-colors');
    if (!box || !layer) return;
    const path = sb.file ? sb.file.path : '';
    if (box.value !== colors.text || path !== colors.path) {
      colors.text = box.value;
      colors.path = path;
      const yaml = !path || /\.(sls|ya?ml|conf)$/.test(path) || /map\.jinja$/.test(path);
      // The extra line break at the end keeps the last line of the layer as tall as the box's.
      layer.innerHTML = (yaml ? colorYaml(box.value) : esc(box.value)) + '\n';
    }
    layer.scrollTop = box.scrollTop;
    layer.scrollLeft = box.scrollLeft;
  }
  window.VRM.colorYaml = colorYaml;

  function refreshEditor() {
    const file = sb.file;
    const state = file ? stateName(file.path) : '';
    let label = 'No file open';
    if (file) {
      label = file.path;
      if (file.saved === null) label += file.replaces ? '   (replaces the file on the master when saved)' : '   (new - not saved yet)';
      else if (editorText() !== file.saved) label += '   (changed - not saved yet)';
    }
    $('#sb-path').textContent = label;
    const orch = isOrchestration(file);
    const module = beaconModuleName(file);
    $('#sb-url').textContent = !file ? '' : module ? `your own beacon "${module}": ${saltUrl(file.path)}`
      : orch ? `orchestration: salt-run state.orchestrate ${state}` : state ? `state name: ${state}` : saltUrl(file.path);
    $('#sb-save').disabled = !file;
    $('#sb-save').classList.toggle('btn-primary', !module);    // for a beacon module, "Save and register" is the main button
    $('#sb-check').disabled = !state && !module;
    $('#sb-check').title = module ? 'Python on the master reads the module without running it. Finds syntax mistakes and missing functions.'
      : 'The minion reads the state file without running it. Finds YAML and Jinja mistakes.';
    for (const id of ['#sb-dry', '#sb-apply']) {
      $(id).disabled = !state;
      $(id).hidden = !!module;
    }
    $('#sb-register').hidden = !module;
    $('#sb-clear').disabled = !file || !editorText();
    $('#sb-download').disabled = !file || !editorText().trim();
    $('#sb-git-save').disabled = !file || !editorText().trim() || !$('#sb-git-check').checked;
    $('#sb-apply').textContent = orch ? 'Run on the master' : 'Apply';
    $('#sb-target-label').hidden = !state || orch;
  }

  // "/srv/salt/_beacons/site_down.py" -> "site_down": the Python of a beacon of your own
  function beaconModuleName(file) {
    const match = file ? /^\/srv\/salt\/_beacons\/([a-z][a-z0-9_]{1,39})\.py$/.exec(file.path) : null;
    return match ? match[1] : '';
  }

  // An Undo button behind the note: puts back the text the editor held before the last action.
  function offerUndo(path, text, after) {
    $('#sb-note').append(' ', el('button', {
      class: 'btn btn-small', type: 'button', id: 'sb-undo',
      onclick: () => {
        if (!sb.file || sb.file.path !== path) return note('Another file is open now, so the text was not put back.', true);
        $('#sb-text').value = text;
        refreshEditor();
        note('The text is back.');
        if (after) after();
      },
    }, 'Undo'));
  }

  // Empty the editor to start over. The file on the master is not touched, and Undo brings the text back.
  function clearEditor() {
    if (!sb.file || !editorText()) return;
    const kept = { path: sb.file.path, text: editorText() };
    const again = () => { if (sb.step === 'state' && sb.file && stateName(sb.file.path)) render(); };    // the state form counts the states in the editor
    $('#sb-text').value = '';
    $('#sb-result').replaceChildren();
    refreshEditor();
    note(sb.file.saved === null ? 'The editor is empty. Build the file again with the steps on the left.'
      : 'The editor is empty. The file on the master stays as it is until you save.');
    offerUndo(kept.path, kept.text, again);
    again();
    $('#sb-text').focus();
  }

  function isOrchestration(file) {
    return !!file && stateName(file.path).startsWith('orch.');
  }

  // The minions a state can be applied to. Called again when a minion is added.
  function minionsChanged() {
    const select = $('#sb-target');
    const keep = select.value;
    const names = window.VRM.minions();
    fill(select, names.map((name) => el('option', { value: name }, name)).concat(names.length > 1 ? [el('option', { value: '*' }, 'all minions')] : []));
    select.value = names.includes(keep) || (keep === '*' && names.length > 1) ? keep : names[0];
  }

  function orchestrationResult(data) {
    const box = $('#sb-result');
    const words = { check: 'Checked', test: 'Dry run', run: 'Run' };
    if (data.errors.length) {
      return fill(box, el('div', { class: 'result-summary sb-bad' }, 'The master could not use this orchestration file:'), el('pre', { class: 'output is-error' }, data.errors.join('\n')));
    }
    const failed = data.steps.filter((step) => step.result === false).length;
    const summary = data.mode === 'check'
      ? `No mistakes found. "${data.name}" holds ${data.steps.length} step${data.steps.length === 1 ? '' : 's'}. Nothing was run.`
      : `${words[data.mode]}: ${data.steps.length} step${data.steps.length === 1 ? '' : 's'}, ${failed} failed.${data.mode === 'test' ? ' Nothing was changed.' : ''}`;
    const pill = (step) => {
      if (data.mode === 'check') return el('span', { class: 'pill pill-muted' }, 'step');
      if (step.result === false) return el('span', { class: 'pill pill-bad' }, 'failed');
      if (step.result === null) return el('span', { class: 'pill pill-warn' }, 'would run');
      return el('span', { class: 'pill pill-ok' }, 'ok');
    };
    fill(box,
      el('div', { class: 'result-summary ' + (failed ? 'sb-bad' : 'sb-good') }, summary),
      el('table', { class: 'results' },
        el('thead', null, el('tr', null, el('th', null, 'Result'), el('th', null, 'Step'), el('th', null, 'Does'), el('th', null, 'Details'))),
        el('tbody', null, data.steps.map((step) => el('tr', null,
          el('td', null, pill(step)), el('td', { class: 'mono' }, step.id), el('td', { class: 'mono' }, step.fun),
          el('td', null, step.comment, step.minions.filter((item) => item.text || item.failed).map((item) => el('div', { class: item.failed ? 'sb-bad' : 'hint' }, `${item.name}: ${item.text || 'failed'}`))))))));
  }

  async function orchestrate(mode) {
    const words = { check: 'The master is reading the file...', test: 'Dry run of the orchestration on the master...', run: 'Running the orchestration. This can take a while...' };
    note(words[mode]);
    try {
      const data = await api('/api/builder/orchestrate', { path: sb.file.path, mode });
      note(data.command);
      orchestrationResult(data);
    } catch (err) {
      note(err.message, true);
    }
  }

  function mayLeave(path) {
    if (!sb.file || sb.file.path === path || !isDirty()) return true;
    return window.confirm(`${sb.file.path} has changes that are not saved. Leave them behind?`);
  }

  function setFile(file, text) {
    sb.file = file;
    $('#sb-text').value = text;
    $('#sb-result').replaceChildren();
    refreshEditor();
  }

  async function openFile(path) {
    if (!mayLeave(path)) return false;
    try {
      const file = await api('/api/builder/file?path=' + encodeURIComponent(path));
      if (file.tooBig) {
        note(`${path} is too large to edit here.`, true);
        return false;
      }
      setFile({ path: file.path, saved: file.content }, file.content);
      note('');
      return true;
    } catch (err) {
      note(err.message, true);
      return false;
    }
  }

  // Put text that was just built into the editor, for a file that may or may not exist yet.
  function openDraft(path, text, message) {
    if (!mayLeave(path)) return false;
    const same = sb.file && sb.file.path === path;
    const exists = !!(sb.tree && sb.tree.entries.some((entry) => entry.path === path));
    setFile({ path, saved: same ? sb.file.saved : null, replaces: !same && exists }, text);
    note(message || 'Read it, change what you like, then press "Save to the master".');
    return true;
  }

  async function save() {
    if (!sb.file) return false;
    try {
      const saved = await api('/api/builder/file', { path: sb.file.path, content: editorText() });
      let text = editorText().replace(/\r\n?/g, '\n');
      if (text && !text.endsWith('\n')) text += '\n';
      sb.file = { path: saved.path, saved: text };
      $('#sb-text').value = text;
      refreshEditor();
      let next = '';
      if (saved.state && saved.state.startsWith('orch.')) next = `It runs on the master as "${saved.state}". Next: Check, then Dry run.`;
      else if (saved.state) next = `Its state name is "${saved.state}". Next: Check, then Dry run.`;
      else if (saved.path.startsWith('/srv/reactor/')) next = 'Next: connect an event to it in step 5.';
      else if (saved.path.endsWith('/map.jinja')) next = 'Next: in step 3, tick "Use map.jinja" and pick this file to use its values in your states.';
      else if (beaconModuleName(saved)) next = 'The minions do not have it yet: press "Save and register on the minions".';
      else if (saved.url) next = `Use it in a state as ${saved.url}`;
      note(`Saved ${saved.path}. ${next}`);
      await loadTree();
      if (saved.path.endsWith('/map.jinja')) await loadMap();
      if (saved.path.startsWith('/srv/salt/beacons/') && sb.refreshSavedBeacons) sb.refreshSavedBeacons();
      return true;
    } catch (err) {
      note(err.message, true);
      return false;
    }
  }

  async function ensureSaved() {
    if (!sb.file) return false;
    if (sb.file.saved !== null && sb.file.saved === editorText()) return true;
    return save();
  }

  // What the check of a beacon module found: mistakes, and things worth knowing.
  function moduleFindings(data) {
    return [data.errors.length ? el('ul', { class: 'sb-list sb-bad' }, data.errors.map((text) => el('li', null, text))) : null]
      .concat(data.warnings.map((text) => el('p', { class: 'sb-warn' }, text)));
  }

  async function checkModule() {
    const name = beaconModuleName(sb.file);
    note('Python on the master is reading the module...');
    try {
      const data = await api('/api/builder/beacon-module/check', { name, content: editorText() });
      note(`Read with Python ${data.python} on the master. Nothing was run or saved.`);
      const used = ['__virtual__', 'validate', 'beacon'].filter((fun) => data.functions.includes(fun));
      fill($('#sb-result'),
        el('div', { class: 'result-summary ' + (data.ok ? 'sb-good' : 'sb-bad') }, data.ok
          ? `No mistakes found. Salt will use ${used.map((fun) => fun + '()').join(', ')}.`
          : 'Python found mistakes in this module:'),
        moduleFindings(data));
    } catch (err) {
      note(err.message, true);
    }
  }

  // What saving and registering a beacon module led to: which minions can run it now.
  function registerResult(data, name, withNext) {
    if (!data.saved) return [el('div', { class: 'result-summary sb-bad' }, 'Python found mistakes in this module:')].concat(moduleFindings(data));
    const able = data.minions.filter((item) => item.available).length;
    const many = data.minions.length === 1 ? '' : 's';
    return [
      el('div', { class: 'result-summary ' + (data.ok ? 'sb-good' : 'sb-bad') }, data.ok
        ? `"${name}" is registered: ${able} of ${data.minions.length} minion${many} can run it.`
        : `"${name}" is saved on the master, but ${data.minions.length - able} of ${data.minions.length} minion${many} cannot run it yet.`),
      el('table', { class: 'results' },
        el('thead', null, el('tr', null, el('th', null, 'Result'), el('th', null, 'Minion'), el('th', null, 'Details'))),
        el('tbody', null, data.minions.map((item) => el('tr', null,
          el('td', null, el('span', { class: 'pill ' + (item.available ? 'pill-ok' : 'pill-bad') }, item.available ? 'ready' : 'not ready')),
          el('td', { class: 'mono' }, item.name), el('td', null, el('pre', null, item.note)))))),
    ].concat(moduleFindings(data), data.ok && withNext ? [el('div', { class: 'git-row' },
      el('button', { class: 'btn btn-primary', type: 'button', id: 'sb-switch-on', onclick: () => { sb.pickBeacon = name; go('beacon'); } }, 'Next: switch it on (create its beacon state)'),
      el('span', { class: 'hint' }, `Its events will carry the tag ${data.tag.replace('*', '<minion>').replace('*', '<what happened>')}`))] : []);
  }

  // Check the module, save it in /srv/salt/_beacons on the master and hand it to the minions.
  async function registerModule() {
    const name = beaconModuleName(sb.file);
    if (!name) return;
    const box = $('#sb-result');
    note('Checking the module, saving it on the master and handing it to the minions. This takes a few seconds...');
    const drawn = sb.drawn;    // to tell whether the left side is still the one the button was pressed on
    try {
      const data = await busy($('#sb-register'), 'Registering...', async () => {
        const reply = await api('/api/builder/beacon-module', { name, content: editorText() });
        if (reply.saved) {    // the lists on the left are brought up to date before the result is shown
          await loadTree();
          await loadBeacons(false);
        }
        return reply;
      });
      if (!data.saved) {
        note('The module has mistakes, so it was not saved.', true);
        return fill(box, el('div', { class: 'result-summary sb-bad' }, 'Python found mistakes in this module:'), moduleFindings(data));
      }
      let text = editorText().replace(/\r\n?/g, '\n');
      if (text && !text.endsWith('\n')) text += '\n';
      sb.file = { path: data.path, saved: text };
      $('#sb-text').value = text;
      refreshEditor();
      note(`Saved ${data.path} and ran saltutil.sync_beacons on all minions.`, !data.ok);
      fill(box, registerResult(data, name, true));
      if (sb.step === 'beacon' && sb.drawn === drawn) {    // show the new beacon in the list, unless the user has moved on meanwhile
        sb.pickBeacon = data.ok ? name : CUSTOM;
        render();
      }
    } catch (err) {
      note(err.message, true);
    }
  }

  async function check() {
    if (beaconModuleName(sb.file)) return checkModule();
    if (!(await ensureSaved())) return;
    if (isOrchestration(sb.file)) return orchestrate('check');
    const box = $('#sb-result');
    note('The minion is reading the file...');
    try {
      const data = await api('/api/builder/check', { path: sb.file.path, minion: $('#sb-target').value });
      if (data.ok) {
        note(`${data.command}`);
        fill(box, el('div', { class: 'result-summary sb-good' }, `No mistakes found. "${data.state}" holds ${data.states.length} state${data.states.length === 1 ? '' : 's'}. Nothing was changed on the minion.`),
          el('ul', { class: 'sb-list' }, data.states.map((item) => el('li', { class: 'mono' }, `${item.id}  ->  ${item.fun}`))));
      } else {
        note(`${data.command}`);
        fill(box, el('div', { class: 'result-summary sb-bad' }, 'The minion could not read this state file:'), el('pre', { class: 'output is-error' }, data.errors.join('\n')));
      }
    } catch (err) {
      note(err.message, true);
    }
  }

  async function run(dryRun) {
    if (!(await ensureSaved())) return;
    if (isOrchestration(sb.file)) return orchestrate(dryRun ? 'test' : 'run');
    const state = stateName(sb.file.path);
    const target = $('#sb-target').value || minion();
    note(dryRun ? `Running a dry run on ${target === '*' ? 'all minions' : target}...` : `Applying the state to ${target === '*' ? 'all minions' : target}...`);
    try {
      const data = await api('/api/salt/apply', { target, state, test: dryRun });
      note(`${data.command}  ·  exit ${data.code}`);
      renderStateResult(data, dryRun, $('#sb-result'));
      if (!dryRun && state.startsWith('beacons.')) {    // a beacon was switched on or changed: show that on the left
        await loadBeacons(false);
        if (sb.step === 'beacon' && sb.refreshBeaconStatus) sb.refreshBeaconStatus();
      }
    } catch (err) {
      note(err.message, true);
    }
  }

  // ---- loading ------------------------------------------------------------------------------------
  async function loadTree() {
    try {
      sb.tree = await api('/api/builder/tree');
    } catch (err) {
      sb.tree = null;
      fill(pane(), el('p', { class: 'sb-bad' }, err.message));
      return;
    }
    const select = $('#sb-formula');
    if (!sb.tree.formulas.includes(sb.formula)) sb.formula = sb.tree.formulas[0] || '';
    fill(select, sb.tree.formulas.length ? sb.tree.formulas.map((name) => el('option', { value: name }, name)) : el('option', { value: '' }, 'none yet'));
    select.value = sb.formula;
    refreshEditor();
    if (sb.step === 'folders') render();
  }

  function showLibrary() {
    const pill = $('#sb-lib');
    const summary = sb.lib && sb.lib.summary;
    pill.className = 'pill ' + (summary ? 'pill-ok' : 'pill-warn');
    pill.textContent = summary
      ? `State library: ${summary.functions} functions in ${summary.modules} modules (${summary.minion}, Salt ${summary.saltVersion})`
      : 'State library: not loaded yet';
    $('#sb-lib-load').textContent = summary ? 'Reload' : 'Load from the minion';
  }

  async function loadLibrary() {
    try {
      sb.lib = await api('/api/builder/library');
    } catch (err) {
      sb.lib = null;
    }
    showLibrary();
  }

  async function buildLibrary() {
    const pill = $('#sb-lib');
    pill.className = 'pill pill-muted';
    pill.textContent = 'State library: reading every state function from the minion (up to a minute)...';
    try {
      sb.lib = await busy($('#sb-lib-load'), 'Reading...', () => api('/api/builder/library', {}));
      showLibrary();
    } catch (err) {
      showLibrary();
      pill.className = 'pill pill-bad';
      pill.textContent = err.message;
    }
    render();
  }

  async function loadMap() {
    sb.map = null;
    if (!sb.formula) return;
    try {
      const data = await api('/api/builder/map?formula=' + encodeURIComponent(sb.formula));
      sb.map = data;
    } catch (err) {
      sb.map = null;
    }
  }

  function needLibrary() {
    return el('div', { class: 'sb-box' },
      el('p', null, 'This step needs the state library: the list of every state module and function the minion offers, with their arguments and documentation.'),
      el('button', { class: 'btn btn-primary', type: 'button', onclick: buildLibrary }, 'Load it from the minion'),
      el('p', { class: 'hint' }, `VRMachine asks ${minion()} once and keeps the answer on this PC. Load it again after a Salt update.`));
  }

  function needFormula() {
    return el('div', { class: 'sb-box' }, el('p', null, 'Create a formula first: a folder that holds one set of states and its source files.'),
      el('button', { class: 'btn', type: 'button', onclick: () => go('folders') }, 'Go to step 1'));
  }

  // Files of the current formula that states can use as a source.
  function sourceFiles() {
    if (!sb.tree || !sb.formula) return [];
    const prefix = `/srv/salt/${sb.formula}/`;
    return sb.tree.entries.filter((entry) => entry.type === 'file' && entry.path.startsWith(prefix) && /\/(files|templates)\//.test(entry.path)).map((entry) => entry.url);
  }

  // ---- step 1: folders and files --------------------------------------------------------------------
  function paneFolders() {
    const tree = sb.tree;
    if (!tree) return fill(pane(), el('p', { class: 'hint' }, 'Loading the folders from the master...'));
    const f = sb.formula || '<formula>';
    const layout = el('div', { class: 'sb-box' },
      el('div', { class: 'panel-title' }, 'Where things go on the master'),
      el('table', { class: 'sb-layout' }, el('tbody', null, [
        [`/srv/salt/${f}/init.sls`, `the states; applied as "${f}"`],
        [`/srv/salt/${f}/files/`, `source files copied as they are: HTML pages, scripts. Used as salt://${f}/files/<name>`],
        [`/srv/salt/${f}/templates/`, `source files with Jinja in them. Used as salt://${f}/templates/<name>`],
        [`/srv/salt/${f}/map.jinja`, 'values that differ per operating system'],
        ['/srv/salt/beacons/', 'states that switch beacons on'],
        ['/srv/pillar/', 'pillar: private data for minions'],
        ['/srv/reactor/', 'reactor files: what the master does when an event arrives'],
      ].map(([path, what]) => el('tr', null, el('td', { class: 'mono' }, path), el('td', null, what))))));

    const newName = textInput({ id: 'sb-new-name', placeholder: 'for example: web' });
    const create = el('div', { class: 'git-row' },
      field('New formula', newName),
      el('button', {
        class: 'btn btn-primary', type: 'button',
        onclick: async (event) => {
          try {
            const made = await busy(event.target, 'Creating...', () => api('/api/builder/scaffold', { formula: newName.value.trim() }));
            sb.tree = made;
            sb.formula = made.formula;
            await loadTree();
            await loadMap();
            await openFile(`/srv/salt/${made.formula}/init.sls`);
            note(`Created /srv/salt/${made.formula} with files/ and templates/. Next: add source files here, list values per operating system in step 2 (map.jinja), or add states in step 3.`);
          } catch (err) {
            note(err.message, true);
          }
        },
      }, 'Create its folders'),
      el('button', {
        class: 'btn', type: 'button', title: 'Creates /srv/salt, /srv/salt/beacons, /srv/pillar and /srv/reactor when they are missing',
        onclick: async (event) => {
          try {
            sb.tree = await busy(event.target, 'Creating...', () => api('/api/builder/scaffold', {}));
            await loadTree();
            note('The base folders are in place.');
          } catch (err) {
            note(err.message, true);
          }
        },
      }, 'Create the base folders only'));

    // Add a source file: from this PC, or empty.
    const folders = tree.entries.filter((entry) => entry.type === 'dir').map((entry) => entry.path)
      .concat(tree.roots.filter((root) => root.exists).map((root) => root.path));
    const preferred = [`/srv/salt/${sb.formula}/files`, `/srv/salt/${sb.formula}/templates`].filter((path) => folders.includes(path));
    const ordered = preferred.concat(folders.filter((path) => !preferred.includes(path)).sort());
    const folder = choice({ id: 'sb-add-folder' }, ordered.map((path) => [path, path]));
    const name = textInput({ id: 'sb-add-name', placeholder: 'index.html' });
    const picker = el('input', { type: 'file', id: 'sb-add-pick', hidden: true });
    const target = () => {
      const file = name.value.trim() || (picker.files[0] ? picker.files[0].name : '');
      if (!file) throw new Error('Give the file a name.');
      return `${folder.value}/${file}`;
    };
    picker.addEventListener('change', () => {
      const chosen = picker.files[0];
      if (!chosen) return;
      if (chosen.size > 200 * 1024) return note(`${chosen.name} is larger than 200 KB. Copy large files to the master another way.`, true);
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result);
        if (text.includes('\u0000')) return note(`${chosen.name} is not a text file. Only text files (HTML, scripts, configuration) can be added here.`, true);
        try {
          openDraft(target(), text, `Loaded ${chosen.name} from this PC. Press "Save to the master" to store it.`);
        } catch (err) {
          note(err.message, true);
        }
        picker.value = '';
      };
      reader.readAsText(chosen);
    });
    const add = ordered.length ? el('div', { class: 'git-row' },
      field('Add a source file to', folder), field('File name', name), picker,
      el('button', { class: 'btn', type: 'button', onclick: () => picker.click() }, 'Choose a file from this PC'),
      el('button', {
        class: 'btn', type: 'button',
        onclick: () => {
          try {
            openDraft(target(), '', 'Type or paste the content, then press "Save to the master".');
            $('#sb-text').focus();
          } catch (err) {
            note(err.message, true);
          }
        },
      }, 'Start an empty file')) : el('p', { class: 'hint' }, 'Create the folders first.');

    const rows = [];
    for (const root of tree.roots) {
      rows.push(el('div', { class: 'sb-root' }, el('b', { class: 'mono' }, root.path + '/'), el('span', { class: 'hint' }, root.exists ? root.label : 'not created yet')));
      for (const entry of tree.entries.filter((item) => item.path.startsWith(root.path + '/'))) {
        const depth = entry.path.slice(root.path.length + 1).split('/').length;
        const base = entry.path.split('/').pop();
        const active = sb.file && sb.file.path === entry.path ? ' is-active' : '';
        rows.push(el('div', { class: 'sb-entry', style: `padding-left:${depth * 18}px` },
          entry.type === 'dir' ? el('span', { class: 'sb-dir mono' }, base + '/')
            : el('button', { class: 'sb-open mono' + active, type: 'button', title: 'Open in the editor', onclick: () => openFile(entry.path).then(render) }, base),
          entry.state ? el('span', { class: 'hint' }, `state "${entry.state}"`) : null,
          !entry.state && entry.url && /\/(files|templates)\//.test(entry.path) ? el('span', { class: 'hint mono' }, entry.url) : null));
      }
    }
    fill(pane(),
      steps('Create a formula: one folder per thing you manage, such as "web".', 'Put its source files (HTML pages, scripts, configuration) into files/ or templates/.', 'Click a file to open it in the editor on the right.'),
      layout, create, add,
      el('div', { class: 'panel-title sb-gap' }, 'On the master now ', el('button', { class: 'btn btn-small', type: 'button', onclick: loadTree }, 'Reload')),
      el('div', { class: 'sb-tree' }, rows),
      el('p', { class: 'hint' }, 'If /srv/salt is connected to Git (Git tab), every file you save here shows up there as a change to commit.'));
  }

  // ---- step 3: states -------------------------------------------------------------------------------
  const VALUE_TYPES = [['auto', 'automatic'], ['text', 'text'], ['lines', 'text, several lines'], ['number', 'number'], ['bool', 'True / False'], ['list', 'list, one per line'], ['yaml', 'YAML']];

  function valueControl(type, value) {
    if (type === 'bool') return choice({ class: 'sb-val' }, [['True', 'True'], ['False', 'False']], /^true$/i.test(String(value)) ? 'True' : 'False');
    if (type === 'lines' || type === 'list' || type === 'yaml') return areaInput({ class: 'sb-val' }, );
    return textInput({ class: 'sb-val' });
  }

  function argRow(arg, shown) {
    const startType = arg.type === 'bool' ? 'bool' : arg.type === 'number' ? 'number' : arg.type === 'list' ? 'list' : arg.type === 'yaml' ? 'yaml' : 'auto';
    const use = el('input', { type: 'checkbox', class: 'sb-use' });
    use.checked = !!arg.required;
    const type = choice({ class: 'sb-type' }, VALUE_TYPES, startType);
    const slot = el('span', { class: 'sb-slot' });
    const place = () => {
      const old = slot.querySelector('.sb-val');
      const control = valueControl(type.value, arg.default);
      if (old && old.value && type.value !== 'bool') control.value = old.value;
      control.addEventListener('input', () => { use.checked = true; });
      control.addEventListener('change', () => { use.checked = true; });
      control.addEventListener('focus', () => { sb.lastValue = control; });
      fill(slot, control);
    };
    type.addEventListener('change', place);
    place();
    const hint = arg.required ? 'required' : arg.custom ? '' : `default: ${arg.default === null ? 'None' : JSON.stringify(arg.default)}`;
    const nameBox = arg.custom ? textInput({ class: 'sb-argname', placeholder: 'argument name' }) : null;
    return el('div', { class: 'sb-arg', 'data-name': arg.name || '', hidden: !shown },
      el('label', { class: 'inline check' }, use, nameBox || el('span', { class: 'mono' }, arg.name)), type, slot, el('span', { class: 'hint' }, hint));
  }

  function statesInEditor() {
    const found = [];
    const pattern = /^(['"]?)([^\s#'"{][^:\n]*?)\1:\s*\n\s{2,}([a-z_][a-z0-9_]*)\.[a-z_][a-z0-9_]*:/gim;
    for (const match of editorText().matchAll(pattern)) found.push({ id: match[2].trim(), module: match[3] });
    return found;
  }

  function requisiteRow(types) {
    const row = el('div', { class: 'sb-req' },
      choice({ class: 'sb-req-type' }, types.map((type) => [type, type])),
      textInput({ class: 'sb-req-module', placeholder: 'module, e.g. pkg', list: 'sb-req-modules' }),
      textInput({ class: 'sb-req-id', placeholder: 'ID of the other state', list: 'sb-req-ids' }),
      el('button', { class: 'btn btn-small', type: 'button', onclick: () => row.remove() }, 'Remove'));
    row.querySelector('.sb-req-id').addEventListener('change', (event) => {
      const known = statesInEditor().find((item) => item.id === event.target.value.trim());
      const module = row.querySelector('.sb-req-module');
      if (known && !module.value.trim()) module.value = known.module;
    });
    return row;
  }

  async function stateTarget() {
    const openState = sb.file && sb.file.path.startsWith('/srv/salt/') && sb.file.path.endsWith('.sls') && !sb.file.path.endsWith('/top.sls');
    if (openState) return sb.file.path;
    const path = `/srv/salt/${sb.formula}/init.sls`;
    if (!(await openFile(path))) openDraft(path, '', '');
    return sb.file && sb.file.path === path ? path : '';
  }

  async function showFunction(name, host) {
    fill(host, el('p', { class: 'hint' }, 'Loading...'));
    let info;
    try {
      info = await api('/api/builder/function?name=' + encodeURIComponent(name));
    } catch (err) {
      return fill(host, el('p', { class: 'sb-bad' }, err.message));
    }
    sb.info = info;
    const existing = statesInEditor();
    let id = `${sb.formula}_${info.module}_${info.fun}`;
    for (let n = 2; existing.some((item) => item.id === id); n += 1) id = `${sb.formula}_${info.module}_${info.fun}_${n}`;
    const firstShown = Math.max(6, info.args.filter((arg) => arg.required).length);
    const rows = info.args.map((arg, index) => argRow(arg, arg.required || index < firstShown));
    const hidden = rows.filter((row) => row.hidden).length;
    const args = el('div', { class: 'sb-args' }, rows);
    const types = (sb.lib && sb.lib.requisites) || ['require', 'watch', 'onchanges'];
    const reqs = el('div', { class: 'sb-reqs' });
    fill(host,
      el('details', { class: 'sb-doc', open: true }, el('summary', null, `What ${info.name} does (from the minion's own documentation)`), el('pre', { class: 'output output-file' }, info.doc || 'No documentation.')),
      el('div', { class: 'git-row' }, field('ID of this state (unique in the file)', textInput({ id: 'sb-id', value: id }))),
      el('div', { class: 'panel-title sb-gap' }, `Arguments of ${info.name}`),
      el('p', { class: 'hint' }, 'Tick the arguments you want to set. Unticked arguments keep their default.'),
      args,
      el('div', { class: 'git-row' },
        hidden ? el('button', { class: 'btn btn-small', type: 'button', onclick: (event) => { for (const row of rows) row.hidden = false; event.target.remove(); } }, `Show all ${info.args.length} arguments`) : null,
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => args.append(argRow({ name: '', custom: true, required: true, default: null, type: 'text' }, true)) }, 'Add another argument')),
      el('div', { class: 'sb-chips', id: 'sb-value-chips' }, valueChips()),
      el('div', { class: 'panel-title sb-gap' }, 'Runs after / reacts to another state (optional)'),
      el('datalist', { id: 'sb-req-ids' }, existing.map((item) => el('option', { value: item.id }, `${item.module}: ${item.id}`))),
      el('datalist', { id: 'sb-req-modules' }, [...new Set(existing.map((item) => item.module).concat(['sls']))].map((module) => el('option', { value: module }))),
      reqs,
      el('div', { class: 'git-row' },
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => reqs.append(requisiteRow(types)) }, 'Add a requisite'),
        el('span', { class: 'hint' }, 'require = run after it · watch = also react when it changed · onchanges = run only if it changed')),
      el('div', { class: 'git-row' },
        field('Skip when this command succeeds (unless)', textInput({ id: 'sb-unless', placeholder: 'optional shell command' })),
        field('Run only when this command succeeds (onlyif)', textInput({ id: 'sb-onlyif', placeholder: 'optional shell command' }))),
      el('div', { class: 'git-row' }, el('button', { class: 'btn btn-primary', id: 'sb-add-state', type: 'button', onclick: addState }, 'Add this state to the file')));
  }

  async function addState() {
    const target = await stateTarget();
    if (!target || !sb.info) return;
    const args = [];
    for (const row of pane().querySelectorAll('.sb-arg')) {
      if (!row.querySelector('.sb-use').checked) continue;
      const custom = row.querySelector('.sb-argname');
      const type = row.querySelector('.sb-type').value;
      args.push({ name: custom ? custom.value.trim() : row.dataset.name, value: row.querySelector('.sb-val').value, type: type === 'lines' ? 'text' : type });
    }
    const requisites = [...pane().querySelectorAll('.sb-req')].map((row) => ({
      type: row.querySelector('.sb-req-type').value, module: row.querySelector('.sb-req-module').value.trim(), id: row.querySelector('.sb-req-id').value.trim(),
    })).filter((item) => item.module || item.id);
    const spec = {
      id: $('#sb-id').value.trim(), fun: sb.info.name, args, requisites, unless: $('#sb-unless').value, onlyif: $('#sb-onlyif').value,
      map: sb.useMap && sb.useMap.variable ? { from: sb.useMap.from, variable: sb.useMap.variable }
        : sb.map && sb.map.spec ? { formula: sb.formula, variable: sb.map.spec.variable } : null,
    };
    try {
      const made = await api('/api/builder/render', { kind: 'state', current: editorText(), spec });
      openDraft(target, made.content, `Added "${spec.id}" to the editor. Add more states, or press "Save to the master", then Check and Dry run.`);
      $('#sb-text').scrollTop = $('#sb-text').scrollHeight;
      showFunction(sb.info.name, $('#sb-function'));    // a fresh form, with a new ID and the new state in the requisite list
    } catch (err) {
      note(err.message, true);
    }
  }

  // The states that are in the editor now, for the lists a requisite is picked from.
  function refreshRequisiteLists() {
    const ids = $('#sb-req-ids');
    const modules = $('#sb-req-modules');
    if (!ids || !modules) return;
    const existing = statesInEditor();
    fill(ids, existing.map((item) => el('option', { value: item.id }, `${item.module}: ${item.id}`)));
    fill(modules, [...new Set(existing.map((item) => item.module).concat(['sls']))].map((module) => el('option', { value: module })));
  }

  // Add the ready-made states of one app to the state file in the editor.
  async function addApp(id) {
    const target = await stateTarget();
    if (!target) return;
    const before = editorText();
    try {
      const made = await api('/api/builder/render', { kind: 'app', current: before, spec: { app: id } });
      if (!openDraft(target, made.content, '')) return;
      const box = $('#sb-text');    // show the new states from their first line
      const line = made.content.slice(0, made.content.lastIndexOf(made.block)).split('\n').length - 1;
      box.scrollTop = Math.max(0, line * (parseFloat(getComputedStyle(box).lineHeight) || 18) - 6);
      note(`Added ${made.label}: ${made.ids.length === 1 ? '1 state is' : made.ids.length + ' states are'} in the editor. Press "Save to the master", then Dry run and Apply. ${made.next}`);
      offerUndo(target, before, refreshRequisiteLists);
      refreshRequisiteLists();
    } catch (err) {
      note(err.message, true);
    }
  }

  // "Harden": ten ready-made hardening rules for Ubuntu. Ticking the box shows them, all ticked; the
  // user unticks what they do not want and adds the rest to the file. It needs no state library.
  async function addHardening(ids) {
    const target = await stateTarget();
    if (!target) return;
    const before = editorText();
    try {
      const made = await api('/api/builder/render', { kind: 'harden', current: before, spec: { rules: ids } });
      if (!openDraft(target, made.content, '')) return;
      const box = $('#sb-text');
      const line = made.content.slice(0, made.content.lastIndexOf(made.block)).split('\n').length - 1;
      box.scrollTop = Math.max(0, line * (parseFloat(getComputedStyle(box).lineHeight) || 18) - 6);
      note(`Added ${made.rules.length} hardening rule${made.rules.length === 1 ? '' : 's'} (${made.states} states). Press "Save to the master", then Dry run to see what would change, then Apply.`);
      offerUndo(target, before, refreshRequisiteLists);
      refreshRequisiteLists();
    } catch (err) {
      note(err.message, true);
    }
  }

  function hardenRow() {
    const rules = (sb.lib && sb.lib.hardening) || [];
    if (!rules.length) return null;
    const list = el('div', { class: 'sb-harden-list', id: 'sb-harden-list', hidden: !sb.harden });
    const count = el('span', { class: 'hint', id: 'sb-harden-count' });
    const boxes = rules.map((rule) => el('input', { type: 'checkbox', class: 'sb-harden-rule', value: rule.id, checked: rule.checked ? '' : null }));
    const add = el('button', {
      class: 'btn btn-primary', type: 'button', id: 'sb-harden-add',
      onclick: () => addHardening(boxes.filter((box) => box.checked).map((box) => box.value)),
    }, 'Add the ticked rules to the file');
    const recount = () => {
      const ticked = boxes.filter((box) => box.checked).length;
      count.textContent = `${ticked} of ${rules.length} rules ticked`;
      add.disabled = !ticked;
    };
    boxes.forEach((box) => box.addEventListener('change', recount));
    const all = (value) => el('button', { class: 'btn btn-small', type: 'button', onclick: () => { boxes.forEach((box) => { box.checked = value; }); recount(); } }, value ? 'Tick all' : 'Untick all');
    fill(list,
      rules.map((rule, index) => el('label', { class: 'sb-harden-item' }, boxes[index],
        el('span', {},
          el('span', { class: 'sb-harden-name' }, `${index + 1}. ${rule.label}`),
          el('span', { class: 'hint' }, rule.about),
          rule.caution ? el('span', { class: 'hint sb-harden-caution' }, rule.caution) : null))),
      el('div', { class: 'sb-harden-actions' }, add, count, all(true), all(false)));
    recount();
    const toggle = el('input', { type: 'checkbox', id: 'sb-harden', checked: sb.harden ? '' : null });
    toggle.addEventListener('change', () => {
      sb.harden = toggle.checked;
      list.hidden = !toggle.checked;
    });
    return el('div', { class: 'sb-apps sb-harden' },
      el('label', { class: 'sb-harden-toggle' }, toggle, el('span', {}, el('strong', {}, 'Harden'),
        el('span', { class: 'hint' }, ` Add the ${rules.length} most common hardening rules for Ubuntu to this state file. Untick the ones you do not want.`))),
      list);
  }

  // The "Apps" list: complete sets of states for common apps. It needs no state library.
  function appsRow() {
    const apps = (sb.lib && sb.lib.apps) || [];
    if (!apps.length) return null;
    const pick = choice({ id: 'sb-apps' }, [['', 'Add a ready-made app...']].concat(apps.map((app) => [app.id, app.label])));
    pick.addEventListener('change', async () => {
      const id = pick.value;
      if (!id) return;
      pick.disabled = true;
      await addApp(id);
      pick.disabled = false;
      pick.value = '';    // back to the first line, ready for the next app
    });
    return el('div', { class: 'git-row sb-apps' }, field('Apps', pick),
      el('span', { class: 'hint' }, 'Pick an app and its states go straight into the file on the right: packages, settings and services, written for Ubuntu. Servers, a developer machine, Node.js and Docker.'));
  }

  // ---- "Use map.jinja" in step 3 -------------------------------------------------------------------------
  const MAP_PATH = /^\/srv\/salt\/(?:[^/]+\/)*map\.jinja$/;

  // The map.jinja files on the master.
  function mapFiles() {
    return sb.tree ? sb.tree.entries.filter((entry) => entry.type === 'file' && MAP_PATH.test(entry.path)).map((entry) => entry.path) : [];
  }

  // The map.jinja files a state file imports, as paths on the master.
  function importedMaps(text) {
    return [...String(text || '').matchAll(/^\s*\{%-?\s*from\s+["']([^"']*map\.jinja)["']\s+import\s+([A-Za-z_]\w*)/gm)]
      .map((match) => ({ path: '/srv/salt/' + match[1], variable: match[2] }));
  }

  // Put a value (a map value, a salt:// file) into the argument that was typed in last.
  function insertValue(text) {
    const box = sb.lastValue && document.contains(sb.lastValue) ? sb.lastValue : $('#sb-function .sb-val');
    if (!box || box.tagName === 'SELECT') return note('Pick a state function and click into the value of an argument first.', true);
    box.value = (box.value ? box.value : '') + text;
    box.dispatchEvent(new Event('input'));
    box.focus();
  }

  // The values that can go into an argument: those of the map.jinja in use, and the formula's source files.
  function valueChips() {
    const map = sb.useMap && sb.useMap.variable ? sb.useMap.keys.map((key) => `{{ ${sb.useMap.variable}.${key} }}`) : [];
    const values = map.concat(sourceFiles());
    return values.length ? [el('span', { class: 'hint' }, 'Click to insert into the value you are typing: ')]    // flat: el and fill unpack one level
      .concat(values.map((text) => el('button', { class: 'chip', type: 'button', onclick: () => insertValue(text) }, text))) : [];
  }

  function mapRow() {
    const files = mapFiles();
    const imported = importedMaps(editorText()).find((item) => files.includes(item.path));
    const own = `/srv/salt/${sb.formula}/map.jinja`;
    const use = el('input', { type: 'checkbox', id: 'sb-usemap', checked: imported ? '' : null });
    const pick = choice({ id: 'sb-map-file' }, files.map((file) => [file, file.slice('/srv/salt/'.length)]));
    pick.value = imported ? imported.path : files.includes(own) ? own : (files[0] || '');
    const values = el('div', { class: 'sb-chips', id: 'sb-map-values' });
    const body = el('div', { class: 'sb-usemap-body', hidden: !imported },
      el('div', { class: 'git-row' }, field('map.jinja on the master', pick)), values);
    if (!imported) sb.useMap = null;
    const drawValues = () => {
      const info = sb.useMap;
      fill(values, info ? [el('span', { class: 'hint' }, `${info.from} gives its values as ${info.variable}. Click one to put it into the argument you are typing: `)]
        .concat(info.keys.length ? info.keys.map((key) => el('button', { class: 'chip', type: 'button', onclick: () => insertValue(`{{ ${info.variable}.${key} }}`) }, `{{ ${info.variable}.${key} }}`))
          : [el('span', { class: 'hint' }, 'VRMachine cannot list its names; write them as ', code(`{{ ${info.variable}.<name> }}`), '.')]) : null);
      const chips = $('#sb-value-chips');
      if (chips) fill(chips, valueChips());
    };
    const read = (path) => api('/api/builder/map?path=' + encodeURIComponent(path));
    // Import the map: the line goes to the top of the state file in the editor.
    const take = async (path) => {
      const target = await stateTarget();
      if (!target) return false;
      try {
        const info = await read(path);
        if (!info.variable) {
          note(`${info.from} has no {% set name = ... %} line, so a state cannot import values from it. Open it in the editor to see what it holds.`, true);
          return false;
        }
        const made = await api('/api/builder/render', { kind: 'usemap', current: editorText(), spec: { from: info.from, variable: info.variable } });
        sb.useMap = info;
        const example = `{{ ${info.variable}.${info.keys[0] || '<name>'} }}`;
        openDraft(target, made.content, (made.added ? `Added the import line for ${info.from} at the top of the file.` : `The file imports ${info.from} already.`) +
          ` Use its values in the arguments, for example ${example}.`);
        return true;
      } catch (err) {
        note(err.message, true);
        return false;
      }
    };
    // Untick: the import line goes again, unless the file uses the map's values.
    const drop = async (info) => {
      if (!info) return true;
      try {
        const made = await api('/api/builder/render', { kind: 'dropmap', current: editorText(), spec: { from: info.from, variable: info.variable } });
        if (made.inUse) {
          note(`The import line for ${info.from} stays: the file uses ${info.variable} values. Take those out of the file first.`, true);
          return false;
        }
        if (made.removed && sb.file) {
          $('#sb-text').value = made.content;
          refreshEditor();
          note(`Took the import line for ${info.from} out of the file.`);
        }
        return true;
      } catch (err) {
        note(err.message, true);
        return false;
      }
    };
    use.addEventListener('change', async () => {
      use.disabled = true;
      if (use.checked) {
        if (!pick.value) {
          use.checked = false;
          note('There is no map.jinja on the master yet. Make one in step 2.', true);
        } else if (!(await take(pick.value))) {
          use.checked = false;
        }
      } else if (await drop(sb.useMap)) {
        sb.useMap = null;
      } else {
        use.checked = true;
      }
      use.disabled = false;
      body.hidden = !use.checked;
      drawValues();
    });
    pick.addEventListener('change', async () => {
      if (!use.checked) return;
      const before = sb.useMap;
      if (before && before.path === pick.value) return;
      pick.disabled = true;
      if (before) await drop(before);    // a map whose values are in use keeps its import line; a file may import several
      if (!(await take(pick.value)) && before) {
        sb.useMap = before;
        pick.value = before.path;
      }
      pick.disabled = false;
      drawValues();
    });
    if (imported && (!sb.useMap || sb.useMap.path !== imported.path)) {
      read(imported.path).then((info) => { sb.useMap = info; drawValues(); }).catch(() => {});
    }
    drawValues();
    return el('div', { class: 'sb-apps sb-harden sb-usemap' },
      el('label', { class: 'sb-harden-toggle' }, use, el('span', {}, el('strong', {}, 'Use map.jinja'),
        el('span', { class: 'hint' }, files.length ? ' Import values that differ per operating system from a map.jinja on the master, and use them in the arguments.'
          : ' There is no map.jinja on the master yet. Make one in step 2, then pick it here.'))),
      body);
  }

  async function paneState() {
    if (!sb.formula) return fill(pane(), needFormula());
    const target = await stateTarget();
    if (sb.step !== 'state') return;
    if (!sb.lib || !sb.lib.summary) {    // the apps work without the state library; the form for single states needs it
      return fill(pane(), el('p', { class: 'hint' }, 'States are added to ', code(target || 'the open state file'), '.'), mapRow(), appsRow(), hardenRow(), needLibrary());
    }
    const catalog = sb.lib.catalog;
    const module = textInput({ id: 'sb-module', list: 'sb-modules', placeholder: 'type to search: pkg, file, service ...' });
    const fun = choice({ id: 'sb-fun' }, [['', 'pick a module first']]);
    const about = el('span', { class: 'hint' });
    const host = el('div', { id: 'sb-function' });
    let shownModule = null;
    const pickModule = (value, wanted) => {
      if (value === shownModule && !wanted) return;    // already on screen; drawing it again would wipe what was typed
      shownModule = value;
      const entry = catalog.find((item) => item.module === value);
      about.textContent = entry ? entry.doc : (value ? 'No such state module on this minion.' : '');
      fill(fun, entry ? entry.functions.map((name) => el('option', { value: name }, `${entry.module}.${name}`)) : el('option', { value: '' }, 'pick a module first'));
      if (entry) {
        if (wanted && entry.functions.includes(wanted)) fun.value = wanted;
        showFunction(`${entry.module}.${fun.value}`, host);
      } else {
        fill(host);
      }
    };
    module.addEventListener('change', () => pickModule(module.value.trim()));
    module.addEventListener('input', () => {    // show the form as soon as a full module name is typed or picked
      if (catalog.some((item) => item.module === module.value.trim())) pickModule(module.value.trim());
    });
    fun.addEventListener('change', () => { if (fun.value) showFunction(`${module.value.trim()}.${fun.value}`, host); });
    const common = [['pkg', 'installed', 'Install a package'], ['file', 'managed', 'Put a file in place'], ['file', 'directory', 'Create a folder'], ['service', 'running', 'Keep a service running'], ['cmd', 'run', 'Run a command'], ['user', 'present', 'Create a user']]
      .filter(([m, f]) => catalog.some((item) => item.module === m && item.functions.includes(f)));
    fill(pane(),
      steps('For a quick start, pick an app: its states are ready to save and apply. Or pick a state module and one of its functions.', 'Fill in the arguments. The form comes from the minion, so it matches your Salt version.', 'Add the state to the file, repeat for more states, then save, check and dry-run on the right.'),
      el('p', { class: 'hint' }, 'States are added to ', code(target || 'the open state file'), '.'),
      mapRow(),
      appsRow(),
      hardenRow(),
      el('div', { class: 'sb-chips' }, el('span', { class: 'hint' }, 'Common: '), common.map(([m, f, label]) =>
        el('button', { class: 'chip', type: 'button', onclick: () => { module.value = m; pickModule(m, f); } }, label))),
      el('datalist', { id: 'sb-modules' }, catalog.map((item) => el('option', { value: item.module }, item.doc))),
      el('div', { class: 'git-row' }, field(`State module (${catalog.length} on ${sb.lib.summary.minion})`, module), field('Function', fun)),
      about, host);
  }

  // ---- step 2: map.jinja ------------------------------------------------------------------------------
  function paneMap() {
    if (!sb.formula) return fill(pane(), needFormula());
    const existing = sb.map && sb.map.spec;
    const spec = existing || { variable: sb.formula, grain: 'os_family', families: ['Debian', 'RedHat'], default: 'Debian', pillar: true,
      rows: [{ key: 'package', values: {} }, { key: 'service', values: {} }] };
    const variable = textInput({ id: 'sb-map-var', value: spec.variable });
    const families = textInput({ id: 'sb-map-families', value: spec.families.join(', ') });
    const fallback = choice({ id: 'sb-map-default' }, spec.families.map((name) => [name, name]), spec.default);
    const pillar = el('input', { type: 'checkbox', id: 'sb-map-pillar' });
    pillar.checked = spec.pillar !== false;
    const table = el('div', { class: 'sb-map' });
    const listed = () => families.value.split(',').map((name) => name.trim()).filter(Boolean);
    const current = () => [...table.querySelectorAll('.sb-map-row:not(.sb-map-head)')].map((row) => ({
      key: row.querySelector('.sb-map-key').value.trim(),
      values: Object.fromEntries([...row.querySelectorAll('.sb-map-val')].map((box) => [box.dataset.family, box.value])),
    }));
    const draw = (rows) => {
      const names = listed();
      fill(table,
        el('div', { class: 'sb-map-row sb-map-head' }, el('span', null, 'Name'), names.map((name) => el('span', null, `Value on ${name}`))),
        rows.map((row) => el('div', { class: 'sb-map-row' },
          textInput({ class: 'sb-map-key', value: row.key, placeholder: 'name, e.g. package' }),
          names.map((name) => textInput({ class: 'sb-map-val', 'data-family': name, value: (row.values && row.values[name]) || '' })))));
      const keep = fallback.value;
      fill(fallback, names.map((name) => el('option', { value: name }, name)));
      if (names.includes(keep)) fallback.value = keep;
    };
    families.addEventListener('change', () => draw(current().filter((row) => row.key || Object.values(row.values).some(Boolean))));
    draw(spec.rows);
    fill(pane(),
      steps('List the values that differ between operating systems: package names, service names, paths.', 'Create map.jinja and save it.', `In step 3, tick "Use map.jinja" and pick this file: the import line goes into the state file, and its values, such as {{ ${spec.variable}.package }}, are a click away.`),
      sb.map && sb.map.exists && !existing ? el('p', { class: 'sb-warn' }, `/srv/salt/${sb.formula}/map.jinja exists but was not made here, so its values cannot be shown in this form. `,
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => openFile(`/srv/salt/${sb.formula}/map.jinja`) }, 'Open it in the editor')) : null,
      el('div', { class: 'git-row' },
        field('Variable name used in states', variable),
        field('Operating system families (os_family grain)', families),
        field('Use this one for any other system', fallback)),
      el('label', { class: 'inline check' }, pillar, ' Let pillar override any value (under ', el('span', { class: 'mono' }, `${spec.variable}:lookup`), ')'),
      el('div', { class: 'panel-title sb-gap' }, 'Values'),
      table,
      el('div', { class: 'git-row' },
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => draw(current().concat([{ key: '', values: {} }])) }, 'Add a value'),
        el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: async () => {
            try {
              const made = await api('/api/builder/render', { kind: 'map', spec: {
                formula: sb.formula, variable: variable.value.trim(), grain: 'os_family', families: listed(), default: fallback.value, pillar: pillar.checked, rows: current(),
              } });
              openDraft(made.path, made.content, 'map.jinja is in the editor. Press "Save to the master", then use its values in step 3.');
            } catch (err) {
              note(err.message, true);
            }
          },
        }, existing ? 'Rebuild map.jinja' : 'Create map.jinja')),
      el('p', { class: 'hint' }, `Your minion is Ubuntu, which belongs to the Debian family. Check any minion with: salt '*' grains.item os_family`));
  }

  // ---- step 4: beacons ----------------------------------------------------------------------------------
  function beaconFields(beacon, own) {
    if (beacon === 'service') {
      return [field('Services to watch, one per line', areaInput({ id: 'sb-b-services', placeholder: 'nginx' })),
        el('label', { class: 'inline check' }, Object.assign(el('input', { type: 'checkbox', id: 'sb-b-changes' }), { checked: true }), ' Only report when a service starts or stops')];
    }
    if (beacon === 'diskusage') return [field('One line per disk: mount point and the percentage that is too full', areaInput({ id: 'sb-b-mounts', placeholder: '/ 90' }))];
    if (beacon === 'memusage') return [field('Report when memory use is above (percent)', textInput({ id: 'sb-b-percent', value: '80' }))];
    if (beacon === 'load') {
      return [el('div', { class: 'git-row' },
        field('1 minute load: low and high limit', textInput({ id: 'sb-b-1m', value: '0.0 2.0' })),
        field('5 minutes', textInput({ id: 'sb-b-5m', value: '0.0 1.5' })),
        field('15 minutes', textInput({ id: 'sb-b-15m', value: '0.1 1.0' })))];
    }
    if (beacon === 'inotify') {
      return [field('Files or folders to watch, one per line', areaInput({ id: 'sb-b-files', placeholder: '/var/www/html/index.html' })),
        el('div', { class: 'git-row' }, ['modify', 'create', 'delete', 'close_write'].map((mask) =>
          el('label', { class: 'inline check' }, Object.assign(el('input', { type: 'checkbox', class: 'sb-b-mask', value: mask }), { checked: mask === 'modify' }), ' ' + mask)))];
    }
    if (own) {    // a beacon of your own: the values written in its Python are used unless a setting replaces them
      const names = own.settings || [];
      return [field(names.length ? `Settings that replace the ones written in the module (optional). It knows: ${names.join(', ')}` : 'Settings for your beacon, as a YAML list (optional)',
        areaInput({ id: 'sb-b-raw', rows: '3', placeholder: names.length ? `- ${names[names.length > 1 ? 1 : 0]}: value` : '- setting: value' }))];
    }
    return [field('Settings as a YAML list, as the beacon\'s documentation shows them', areaInput({ id: 'sb-b-raw', rows: '5', placeholder: '- setting: value' }))];
  }

  function beaconSettings(beacon) {
    const value = (id) => ($(id) ? $(id).value : '');
    const settings = { interval: value('#sb-b-interval') };
    if (beacon === 'service') Object.assign(settings, { services: value('#sb-b-services'), onchangeonly: $('#sb-b-changes').checked });
    else if (beacon === 'diskusage') settings.mounts = value('#sb-b-mounts');
    else if (beacon === 'memusage') settings.percent = value('#sb-b-percent');
    else if (beacon === 'load') settings.averages = { '1m': value('#sb-b-1m'), '5m': value('#sb-b-5m'), '15m': value('#sb-b-15m') };
    else if (beacon === 'inotify') Object.assign(settings, { files: value('#sb-b-files'), masks: [...document.querySelectorAll('.sb-b-mask')].filter((box) => box.checked).map((box) => box.value) });
    else if (beacon === 'anomaly_watch' && $('#sb-a-watch')) {
      Object.assign(settings, {
        checks: [...document.querySelectorAll('.sb-a-check')].filter((box) => box.checked).map((box) => box.value),
        known_users: value('#sb-a-users'), work_hours: value('#sb-a-hours'), allow_root_login: $('#sb-a-root').checked,
        watch_dirs: value('#sb-a-watch'), script_dirs: value('#sb-a-scripts'), allowed_ports: value('#sb-a-ports'),
      });
    }
    else settings.raw = value('#sb-b-raw');
    // "Add another argument": more items for the beacon's list of settings
    settings.extra = [...document.querySelectorAll('#sb-b-extra .sb-arg')].filter((row) => row.querySelector('.sb-use').checked).map((row) => {
      const type = row.querySelector('.sb-type').value;
      return { name: row.querySelector('.sb-argname').value.trim(), value: row.querySelector('.sb-val').value, type: type === 'lines' ? 'text' : type };
    }).filter((item) => item.name);
    return settings;
  }

  // Settings most beacons understand, offered when an argument is added. Any other name can be typed.
  const BEACON_EXTRAS = [
    ['disable_during_state_run', 'do not run while a state is being applied'],
    ['emitatstartup', 'send an event when the minion starts'],
    ['onchangeonly', 'send an event only when something changed'],
    ['beacon_module', 'run another beacon module under this name'],
  ];

  // The beacon state files saved on the master, read again (after a save, or with Reload).
  async function loadSavedBeacons() {
    try {
      sb.savedBeacons = await api('/api/builder/saved-beacons');
    } catch (err) {
      sb.savedBeacons = { error: err.message, files: [] };
    }
    if (sb.drawSavedBeacons) sb.drawSavedBeacons();
  }

  // ---- step 4, the CUSTOM entry: a beacon module of your own ---------------------------------------------
  function recipeControl(item) {
    if (item.type === 'bool') {
      const box = el('input', { type: 'checkbox', class: 'sb-c-val', 'data-key': item.key });
      box.checked = item.value !== false;
      return el('label', { class: 'inline check' }, box, ' ' + item.label);
    }
    if (item.type === 'choice') return field(item.label, choice({ class: 'sb-c-val', 'data-key': item.key }, item.options, item.value));
    return field(item.label, textInput({ class: 'sb-c-val', 'data-key': item.key, value: item.value || '', placeholder: item.placeholder || '' }));
  }

  function customBeaconTool(live, showBeacon) {
    const recipes = (live && live.recipes) || {};
    const mine = (live && live.custom) || [];
    const folder = (live && live.folder) || '/srv/salt/_beacons';
    const name = textInput({ id: 'sb-c-name', placeholder: 'for example: site_down', value: beaconModuleName(sb.file) });
    const how = choice({ id: 'sb-c-how' }, [
      ['recipe', 'Let VRMachine write the Python from a recipe'],
      ['empty', 'Start with an empty module and write it myself'],
      ['file', 'Add a Python file from this PC'],
      ['qwen', 'Ask Qwen to write it'],
    ]);
    const body = el('div', { id: 'sb-c-body' });
    const notes = el('div');
    const wanted = () => {
      const value = name.value.trim();
      if (!BEACON_NAME.test(value)) throw new Error('Name the beacon first: lowercase letters, digits and underscores, starting with a letter, for example site_down.');
      return value;
    };
    const intoEditor = async (spec, message) => {
      try {
        const made = await api('/api/builder/render', { kind: 'beaconmodule', spec: Object.assign({ name: wanted() }, spec) });
        openDraft(made.path, made.content, message);
      } catch (err) {
        note(err.message, true);
      }
    };
    const picker = el('input', { type: 'file', id: 'sb-c-pick', accept: '.py,text/x-python,text/plain', hidden: true });
    picker.addEventListener('change', () => {
      const chosen = picker.files[0];
      if (!chosen) return;
      if (chosen.size > 100 * 1024) return note(`${chosen.name} is larger than 100 KB.`, true);
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result);
        picker.value = '';
        if (text.includes('\u0000')) return note(`${chosen.name} is not a text file.`, true);
        if (!name.value.trim()) {    // take the name the module gives itself, or the file's name
          const own = /^__virtualname__\s*=\s*['"]([a-z][a-z0-9_]*)['"]/m.exec(text);
          name.value = own ? own[1] : chosen.name.replace(/\.py$/i, '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '');
        }
        try {
          openDraft(`${folder}/${wanted()}.py`, text, `Loaded ${chosen.name} from this PC. Press "Check", then "Save and register on the minions".`);
        } catch (err) {
          note(err.message, true);
        }
      };
      reader.readAsText(chosen);
    });
    const drawBody = () => {
      if (how.value === 'recipe') {
        const keys = Object.keys(recipes).filter((key) => key !== 'blank');
        const recipe = choice({ id: 'sb-c-recipe' }, keys.map((key) => [key, recipes[key].label]));
        const fields = el('div', { id: 'sb-c-fields' });
        const drawFields = () => {
          const item = recipes[recipe.value] || { fields: [], events: [] };
          fill(fields, el('div', { class: 'git-row' }, item.fields.map(recipeControl)),
            el('p', { class: 'hint' }, 'It will send: ', item.events.flatMap(([tag, meaning], index) => [index ? ' · ' : '', code(tag), ` when ${meaning}`])));
        };
        recipe.addEventListener('change', drawFields);
        drawFields();
        fill(body, keys.length ? [
          el('div', { class: 'git-row' }, field('What should the beacon watch', recipe)), fields,
          el('div', { class: 'git-row' }, el('button', {
            class: 'btn btn-primary', type: 'button', id: 'sb-c-write',
            onclick: () => intoEditor({
              recipe: recipe.value,
              settings: Object.fromEntries([...fields.querySelectorAll('.sb-c-val')].map((box) => [box.dataset.key, box.type === 'checkbox' ? box.checked : box.value])),
            }, 'The Python is in the editor. Read it, then press "Save and register on the minions".'),
          }, 'Write the module')),
        ] : el('p', { class: 'hint' }, 'The recipes are still loading. Press "Ask the minion" below.'));
      } else if (how.value === 'empty') {
        fill(body, el('p', { class: 'hint' }, 'You get a module with everything Salt needs and an empty beacon() function, with notes on what to write where.'),
          el('div', { class: 'git-row' }, el('button', {
            class: 'btn btn-primary', type: 'button', id: 'sb-c-empty',
            onclick: () => intoEditor({ recipe: 'blank', settings: {} }, 'Write your check in beacon(), or paste your own Python over all of it. Then press "Check".'),
          }, 'Start the module')));
      } else if (how.value === 'file') {
        fill(body, el('p', { class: 'hint' }, 'The file needs a beacon(config) function that returns a list of dictionaries. Its text lands in the editor; nothing is saved yet.'),
          el('div', { class: 'git-row' }, picker, el('button', { class: 'btn btn-primary', type: 'button', onclick: () => picker.click() }, 'Choose a .py file from this PC')));
      } else {
        fill(body, el('p', { class: 'hint' }, 'Qwen drafts the Python from your description. It gets a skeleton and the notes on beacon modules. Read the draft with care: it is code that will run on your minions.'),
          el('div', { class: 'git-row' }, el('button', {
            class: 'btn btn-primary', type: 'button',
            onclick: () => {
              try {
                sb.askName = wanted();
                sb.askMode = 'beaconmodule';
                go('qwen');
              } catch (err) {
                note(err.message, true);
              }
            },
          }, 'Describe it to Qwen')));
      }
    };
    how.addEventListener('change', drawBody);
    drawBody();
    return [
      steps('Name the beacon and get its Python into the editor: from a recipe, from your own file, or as a draft by Qwen.',
        '"Check" reads it on the master without running it. Change what you like.',
        `"Save and register on the minions" stores it in ${folder} on the master and hands it to every minion. Then switch it on here, and react to its events in step 5.`),
      el('div', { class: 'git-row' }, field('Name of the beacon (also the name of the .py file)', name), field('Where the Python comes from', how)),
      body,
      el('div', { class: 'panel-title sb-gap' }, `Your beacon modules on the master (${folder})`),
      !mine.length ? el('p', { class: 'hint' }, 'None yet.')
        : el('div', { class: 'sb-tree' }, mine.map((item) => el('div', { class: 'sb-entry' },
          el('button', { class: 'sb-open mono', type: 'button', title: 'Open the Python in the editor', onclick: () => openFile(item.path) }, item.name + '.py'),
          el('span', { class: 'pill ' + (item.registered ? 'pill-ok' : 'pill-warn') }, item.registered ? `${live.minion} can run it` : `not on ${live.minion} yet`),
          item.recipe && recipes[item.recipe] ? el('span', { class: 'hint' }, recipes[item.recipe].label) : null,
          item.registered ? el('button', { class: 'btn btn-small', type: 'button', onclick: () => showBeacon(item.name) }, 'Switch it on') : null))),
      el('p', { class: 'hint' }, 'A beacon module is Python that runs inside the minion, as root. Register only code you have read. Added a minion later? Applying the beacon state brings the module along.'),
      el('div', { class: 'git-row' }, el('button', { class: 'btn btn-small', type: 'button', onclick: () => showNotes(notes, 'beacons') }, 'Read the notes on beacon modules')),
      notes,
    ];
  }

  // ---- step 4: a beacon that comes with VRMachine (anomaly_watch) --------------------------------------
  // The form for its settings. The values it starts with are the ones the module itself uses.
  function bundledFields(item) {
    const start = item.defaults;
    const tick = (id, label) => {
      const box = el('input', { type: 'checkbox', class: 'sb-a-check', value: id });
      box.checked = start.checks.includes(id);
      return el('div', null, el('label', { class: 'inline check' }, box, ' ' + label));
    };
    const root = el('input', { type: 'checkbox', id: 'sb-a-root' });
    root.checked = start.allow_root_login === true;
    return [
      el('div', { class: 'panel-title sb-gap' }, 'What it should watch'),
      ...item.checks.map(([id, label]) => tick(id, label)),
      el('div', { class: 'git-row sb-gap' },
        field('Users who are expected to log in (optional). Any other login is reported. VRMachine logs in for every command, so keep its user on the list.', textInput({ id: 'sb-a-users', placeholder: 'for example: demouser' })),
        field('Working hours (optional). A login outside is reported.', textInput({ id: 'sb-a-hours', placeholder: '07:00-19:00' }))),
      el('label', { class: 'inline check' }, root, ' A direct login of root is normal here: do not report it for that alone'),
      field('Folders whose listing is reported, one per line (* stands for any name)', Object.assign(areaInput({ id: 'sb-a-watch' }), { value: start.watch_dirs.join('\n') })),
      field('Folders that are searched for new scripts, one per line', Object.assign(areaInput({ id: 'sb-a-scripts' }), { value: start.script_dirs.join('\n') })),
      field('Ports an outgoing connection may go to without being reported', textInput({ id: 'sb-a-ports', value: start.allowed_ports.join(' ') })),
      el('p', { class: 'hint' }, 'It sends: ', item.events.flatMap(([tag, meaning], index) => [index ? ' · ' : '', code(tag), ` (${meaning})`]),
        '. Each event says how serious it is and why it stands out.'),
    ];
  }

  // Where the ready-made beacon stands (installed? on the minion? switched on?) and the buttons that go with it.
  function bundledStatus(item, live) {
    const ready = item.installed && item.registered;
    const state = !item.installed ? ['pill-warn', 'not installed yet']
      : !item.registered ? ['pill-warn', `on the master, but not on ${live.minion} yet`]
        : !item.current ? ['pill-warn', 'installed, but not the version that comes with this kit']
          : item.active ? ['pill-ok', `switched on on ${live.minion}`] : ['pill-ok', `installed: ${live.minion} can run it`];
    const install = async (event) => {
      const drawn = sb.drawn;
      note('Saving the beacon on the master and handing it to the minions. This takes a few seconds...');
      try {
        const data = await busy(event.target, 'Installing...', async () => {
          const reply = await api('/api/builder/beacon-module/install', { name: item.name });
          if (reply.saved) {
            await loadTree();
            await loadBeacons(false);
          }
          return reply;
        });
        note(data.saved ? `Saved ${data.path} and ran saltutil.sync_beacons on all minions.` : 'The beacon could not be saved.', !data.ok);
        fill($('#sb-result'), registerResult(data, item.name, false));
        if (data.saved && sb.file && sb.file.path === data.path && sb.kitText === editorText()) {    // the editor shows exactly what was installed
          sb.file = { path: data.path, saved: editorText() };
          refreshEditor();
        }
        if (sb.step === 'beacon' && sb.drawn === drawn) {
          sb.pickBeacon = item.name;
          render();
        }
      } catch (err) {
        note(err.message, true);
      }
    };
    return el('div', { class: 'sb-box' },
      el('p', null, item.about),
      el('div', { class: 'git-row' },
        el('span', { class: 'pill ' + state[0], id: 'sb-a-state' }, state[1]),
        el('button', { class: 'btn' + (ready && item.current ? '' : ' btn-primary'), type: 'button', id: 'sb-a-install', onclick: install },
          !item.installed ? 'Install it on the minions' : item.current ? 'Install it again' : "Install this kit's version"),
        el('button', {
          class: 'btn', type: 'button', id: 'sb-a-read',
          onclick: async () => {
            if (item.installed) return openFile(item.path);
            try {
              const source = await api('/api/builder/beacon-module/source?name=' + encodeURIComponent(item.name));
              if (openDraft(source.path, source.content, 'This is the Python of the beacon as it comes with VRMachine. "Install it on the minions" on the left puts it in place.')) sb.kitText = editorText();
            } catch (err) {
              note(err.message, true);
            }
          },
        }, 'Read its Python'),
        el('button', {
          class: 'btn', type: 'button', id: 'sb-a-test', disabled: !item.active,
          title: item.active ? 'Lists /root, puts a small script in /tmp for a while and lets a shell try to reach an address that does not exist'
            : 'Create the beacon state and apply it first',
          onclick: async (event) => {
            try {
              const data = await busy(event.target, 'Starting...', () => api('/api/builder/beacon-module/selftest', { name: item.name, minion: minion() }));
              note(`Test started on ${data.minion}. Within about ${data.interval + 5} seconds the Event bus should show three events of anomaly_watch: browsing (/root was listed), `
                + `script (${data.file}) and connection (bash trying to reach 203.0.113.10, an address that does not exist). The test file removes itself after a minute or two.`);
            } catch (err) {
              note(err.message, true);
            }
          },
        }, 'Run a harmless test')),
      ready ? null : el('p', { class: 'hint' }, `Installing saves its Python as ${item.path} on the master and hands it to every minion. It is Python that runs as root on the minions; "Read its Python" shows it first.`));
  }

  function paneBeacon() {
    const known = (sb.lib && sb.lib.beacons) || { service: { label: 'A service starts or stops' } };
    const live = sb.beacons;
    const mine = (live && live.custom) || [];
    const packs = (live && live.bundled) || [];    // beacons that come with VRMachine
    const isMine = (beacon) => mine.some((item) => item.name === beacon);
    const others = live ? live.available.filter((name) => !known[name] && !isMine(name) && !packs.some((item) => item.name === name)) : [];
    const options = Object.entries(known).map(([name, item]) => [name, `${name} - ${item.label}`])
      .concat(packs.map((item) => [item.name, `${item.name} - ${item.label} (comes with VRMachine)`]))
      .concat(mine.map((item) => [item.name, `${item.name} - your own beacon${item.registered ? '' : ' (not registered yet)'}`]))
      .concat(others.map((name) => [name, `${name} (fill in its own settings)`]))
      .concat([[CUSTOM, 'CUSTOM - write or add a beacon module of your own']]);
    const pick = choice({ id: 'sb-beacon' }, options, sb.pickBeacon || undefined);
    sb.pickBeacon = '';
    const name = textInput({ id: 'sb-b-name', value: pick.value });
    const interval = textInput({ id: 'sb-b-interval', placeholder: '30' });
    const fields = el('div', { id: 'sb-b-fields' });
    const warn = el('p', { class: 'sb-warn' });
    const status = el('div', { id: 'sb-b-status' });
    const extras = el('div', { class: 'sb-b-extra', id: 'sb-b-extra' });
    const addExtra = () => {
      const row = argRow({ name: '', custom: true, required: true, default: null, type: 'text' }, true);
      const nameBox = row.querySelector('.sb-argname');
      nameBox.setAttribute('list', 'sb-b-extra-names');
      nameBox.placeholder = 'setting name';
      row.lastChild.replaceWith(el('button', { class: 'btn btn-small', type: 'button', onclick: () => row.remove() }, 'Remove'));
      extras.append(row);
      nameBox.focus();
      return row;
    };
    sb.addBeaconExtra = addExtra;
    const saved = el('div', { class: 'sb-saved', id: 'sb-b-saved' });
    sb.drawSavedBeacons = () => {
      if (!document.contains(saved)) return;
      const list = sb.savedBeacons;
      if (!list) return fill(saved, el('p', { class: 'hint' }, 'Reading /srv/salt/beacons on the master...'));
      if (list.error) return fill(saved, el('p', { class: 'sb-bad' }, list.error));
      if (!list.files.length) return fill(saved, el('p', { class: 'hint' }, 'None yet. Create a beacon state above and press "Save to the master".'));
      const on = live && live.answered ? Object.keys(live.active || {}) : null;
      fill(saved, list.files.map((file) => el('div', { class: 'sb-saved-row' },
        el('span', { class: 'mono' }, file.path.slice('/srv/salt/'.length)),
        el('span', { class: 'hint' }, file.beacons.length
          ? file.beacons.map((item) => `${item.how === 'present' ? '' : item.how + ': '}${item.name}${item.interval ? `, every ${item.interval} s` : ''}${on ? (on.includes(item.name) ? ', switched on' : ', not switched on') : ''}`).join(' · ')
          : 'switches no beacon on'),
        el('span', { class: 'hint' }, `state ${file.state}`),
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => openFile(file.path) }, 'Open'))));
    };
    sb.refreshSavedBeacons = loadSavedBeacons;
    const normal = el('div', { id: 'sb-b-normal' });
    const tool = el('div', { id: 'sb-b-custom' });
    const showBeacon = (beacon) => { pick.value = beacon; draw(); };
    const draw = () => {
      const custom = pick.value === CUSTOM;
      normal.hidden = custom;
      tool.hidden = !custom;
      if (custom) return fill(tool, customBeaconTool(live, showBeacon));
      fill(tool);
      const own = mine.find((item) => item.name === pick.value);
      const pack = packs.find((item) => item.name === pick.value);
      fill(status, pack ? bundledStatus(pack, live) : null);
      fill(fields, pack ? bundledFields(pack) : beaconFields(pick.value, own));
      if (extras.dataset.beacon !== pick.value) fill(extras);    // the extra arguments belong to the beacon they were added for
      extras.dataset.beacon = pick.value;
      name.value = pick.value;
      if (own && !interval.value.trim()) interval.value = '10';    // without an interval Salt would run the check every second
      if (pack) interval.value = interval.value.trim() || String(pack.interval);
      const missing = !pack && live && live.answered && !live.available.includes(pick.value);
      warn.hidden = !missing;
      if (!missing) return;
      if (own) {
        fill(warn, `"${pick.value}" is saved on the master, but ${live.minion} does not have it yet. `,
          el('button', { class: 'btn btn-small', type: 'button', onclick: () => openFile(own.path) }, 'Open it'), ' and press "Save and register on the minions".');
      } else {
        warn.textContent = `${live.minion} cannot run the "${pick.value}" beacon yet. ` +
          (pick.value === 'inotify' ? 'It needs the pyinotify module: run "salt-pip install pyinotify" on the minion, then "systemctl restart salt-minion".' : 'It needs an extra Python module on the minion.');
      }
    };
    pick.addEventListener('change', draw);
    // After a beacon state was applied: bring the status of a ready-made beacon up to date without touching the form.
    sb.refreshBeaconStatus = () => {
      const fresh = sb.beacons && (sb.beacons.bundled || []).find((item) => item.name === pick.value);
      if (fresh && document.contains(status)) fill(status, bundledStatus(fresh, sb.beacons));
    };
    const active = live ? Object.keys(live.active).filter((key) => key !== 'enabled') : [];
    let lastTag = '';
    fill(normal,
      status,
      el('div', { class: 'git-row' }, field('File name (under /srv/salt/beacons)', name), field('Check every (seconds)', interval)),
      warn, fields,
      el('div', { class: 'panel-title sb-gap' }, 'More arguments (optional)'),
      el('p', { class: 'hint' }, 'Any other setting of this beacon, from its documentation. Each one becomes one more line of its list in the YAML.'),
      el('datalist', { id: 'sb-b-extra-names' }, BEACON_EXTRAS.map(([value, label]) => el('option', { value }, label))),
      extras,
      el('div', { class: 'git-row' }, el('button', { class: 'btn btn-small', type: 'button', id: 'sb-b-add-arg', onclick: addExtra }, 'Add another argument')),
      el('div', { class: 'git-row' },
        el('button', {
          class: 'btn btn-primary', type: 'button', id: 'sb-b-create',
          onclick: async () => {
            try {
              const made = await api('/api/builder/render', { kind: 'beacon', spec: { beacon: pick.value, name: name.value.trim(), custom: isMine(pick.value), settings: beaconSettings(pick.value) } });
              lastTag = made.tag;
              openDraft(made.path, made.content, `The beacon state is in the editor. Save it, then Dry run and Apply. Its events carry the tag ${made.tag}`);
            } catch (err) {
              note(err.message, true);
            }
          },
        }, 'Create the beacon state'),
        el('button', {
          class: 'btn', type: 'button',
          onclick: () => {
            sb.reactorTag = lastTag || (known[pick.value] && known[pick.value].tag) || `salt/beacon/*/${pick.value}/*`;
            go('reactor');
          },
        }, 'React to this beacon in step 5')));
    fill(pane(),
      steps('A beacon runs on the minion and sends an event to the master when something happens.', 'Create the beacon state, save it, and apply it to the minion (Dry run, then Apply).', 'In step 5, tell the master what to do when the event arrives.'),
      el('div', { class: 'git-row' }, field('Beacon', pick)),
      normal, tool,
      el('div', { class: 'panel-title sb-gap' }, 'Beacon states saved on the master ',
        el('button', { class: 'btn btn-small', type: 'button', id: 'sb-b-saved-reload', onclick: loadSavedBeacons }, 'Reload')),
      saved,
      el('div', { class: 'panel-title sb-gap' }, `Beacons on ${minion()} `, el('button', { class: 'btn btn-small', type: 'button', onclick: () => loadBeacons(true) }, live ? 'Reload' : 'Ask the minion')),
      !live ? el('p', { class: 'hint' }, 'Not asked yet.')
        : !live.answered ? el('p', { class: 'sb-warn' }, 'The minion did not answer.')
          : el('p', { class: 'hint' }, 'Switched on: ', active.length ? active.join(', ') : 'none', ' · Available: ', live.available.join(', ')));
    draw();
    sb.drawSavedBeacons();
    loadSavedBeacons();
  }

  // What is typed into the beacon form, so a redraw (the minion answered) can put it back.
  function keepBeaconForm() {
    const fields = [...document.querySelectorAll('#sb-b-normal [id]')].filter((node) => /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName))
      .map((node) => ({ id: node.id, value: node.value, checked: node.checked }));
    const extras = [...document.querySelectorAll('#sb-b-extra .sb-arg')].map((row) => ({
      name: row.querySelector('.sb-argname').value, type: row.querySelector('.sb-type').value, value: row.querySelector('.sb-val').value, use: row.querySelector('.sb-use').checked,
    }));
    const beacon = $('#sb-beacon') ? $('#sb-beacon').value : '';
    return () => {
      if (!$('#sb-beacon') || $('#sb-beacon').value !== beacon) return;
      for (const item of fields) {
        const node = document.getElementById(item.id);
        if (!node || node.id === 'sb-beacon') continue;
        if (node.type === 'checkbox') node.checked = item.checked;
        else node.value = item.value;
      }
      for (const item of extras) {
        if (!sb.addBeaconExtra) break;
        const row = sb.addBeaconExtra();
        row.querySelector('.sb-argname').value = item.name;
        row.querySelector('.sb-type').value = item.type;
        row.querySelector('.sb-type').dispatchEvent(new Event('change'));
        row.querySelector('.sb-val').value = item.value;
        row.querySelector('.sb-use').checked = item.use;
      }
    };
  }

  async function loadBeacons(redraw) {
    try {
      sb.beacons = await api('/api/builder/beacons');
    } catch (err) {
      sb.beacons = null;
      note(err.message, true);
    }
    if (redraw && sb.step === 'beacon') {
      if ($('#sb-beacon')) sb.pickBeacon = $('#sb-beacon').value;    // stay on the beacon that is picked
      const restore = keepBeaconForm();    // and keep what was typed while the minion was answering
      render();
      restore();
    }
  }

  // ---- step 5: reactor ------------------------------------------------------------------------------------
  const EVENTS = [
    ['salt/minion/*/start', 'a minion starts or reconnects'],
    ['salt/auth', 'a minion asks to be accepted'],
    ['salt/job/*/ret/*', 'a minion returns the result of a job'],
    ['salt/beacon/*/service/*', 'beacon: a service started or stopped'],
    ['salt/beacon/*/diskusage/*', 'beacon: a disk is filling up'],
    ['salt/beacon/*/inotify/*', 'beacon: a watched file changed'],
    ['vrmachine/test', 'your own event, sent with event.send'],
  ];

  function parseArgs(text) {
    return String(text).split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const cut = line.indexOf('=');
      return cut > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, cut).trim()) ? { name: line.slice(0, cut).trim(), value: line.slice(cut + 1).trim() } : { name: '', value: line };
    });
  }

  // The events of beacons that are not part of Salt: your own modules and the ones that come with VRMachine.
  function ownBeaconEvents() {
    const live = sb.beacons || {};
    return (live.bundled || []).map((item) => [item.tag, `beacon ${item.name} (comes with VRMachine)`])
      .concat((live.bundled || []).flatMap((item) => item.events.map(([tag, meaning]) => [item.tag.replace(/\*$/, tag), `${item.name}: ${meaning}`])))
      .concat((live.custom || []).map((item) => [item.tag, `your own beacon: ${item.name}`]));
  }

  async function paneReactor() {
    fill(pane(), el('p', { class: 'hint' }, 'Reading the reactor settings from the master...'));
    let conf;
    try {
      conf = await api('/api/builder/reactor');
    } catch (err) {
      return fill(pane(), el('p', { class: 'sb-bad' }, err.message));
    }
    if (sb.step !== 'reactor') return;
    const formula = sb.formula || 'web';
    const presets = {
      apply: ['Apply a state on the minion that sent the event', 'local', 'state.apply', "{{ data['id'] }}", `mods=${formula}`],
      restart: ['Restart a service on that minion', 'local', 'service.restart', "{{ data['id'] }}", 'name=nginx'],
      command: ['Run a command on that minion', 'local', 'cmd.run', "{{ data['id'] }}", 'cmd=logger "VRMachine reactor saw an event"'],
      orchestrate: ['Run an orchestration on the master', 'runner', 'state.orchestrate', '', 'mods=orch.deploy'],
    };
    const tag = textInput({ id: 'sb-r-tag', list: 'sb-r-tags', value: sb.reactorTag || 'salt/minion/*/start' });
    sb.reactorTag = '';
    const name = textInput({ id: 'sb-r-name', value: 'on_event' });
    const preset = choice({ id: 'sb-r-preset' }, Object.entries(presets).map(([key, item]) => [key, item[0]]));
    const kind = choice({ id: 'sb-r-kind' }, [['local', 'local - a function on minions'], ['runner', 'runner - a function on the master'], ['wheel', 'wheel - key management on the master']]);
    const fun = textInput({ id: 'sb-r-fun' });
    const target = textInput({ id: 'sb-r-target' });
    const args = areaInput({ id: 'sb-r-args', placeholder: 'one per line: name=value' });
    const usePreset = () => {
      const item = presets[preset.value];
      kind.value = item[1];
      fun.value = item[2];
      target.value = item[3];
      args.value = item[4];
      target.disabled = kind.value !== 'local';
    };
    preset.addEventListener('change', usePreset);
    kind.addEventListener('change', () => { target.disabled = kind.value !== 'local'; });
    usePreset();
    const filePath = () => `/srv/reactor/${name.value.trim()}.sls`;
    const list = el('div', { id: 'sb-r-list' });
    const saveMappings = async (button, mappings, done) => {
      try {
        conf = await busy(button, 'Restarting salt-master...', () => api('/api/builder/reactor', { mappings }));
        note(done + ' salt-master was restarted; the minion reconnects within half a minute.');
        drawList();
      } catch (err) {
        note(err.message, true);
      }
    };
    const drawList = () => fill(list, !conf.managed
      ? el('p', { class: 'sb-warn' }, `${conf.path} was not written by VRMachine, so it is left alone. Edit it in a root terminal on the master.`)
      : !conf.mappings.length ? el('p', { class: 'hint' }, 'No event is connected to a reactor file yet.')
        : el('div', { class: 'sb-tree' }, conf.mappings.map((item) => el('div', { class: 'sb-entry' },
          el('span', { class: 'mono' }, item.tag), el('span', { class: 'hint' }, ' starts '),
          item.files.map((file) => el('button', { class: 'sb-open mono', type: 'button', onclick: () => openFile(file) }, file.split('/').pop())),
          el('button', {
            class: 'btn btn-small btn-danger', type: 'button',
            onclick: (event) => saveMappings(event.target, conf.mappings.filter((other) => other.tag !== item.tag), `Disconnected ${item.tag}.`),
          }, 'Disconnect')))));
    drawList();
    fill(pane(),
      steps('Pick the event to react to. The Event bus above shows the tags as they happen.', 'Describe the reaction, create the reactor file and save it.', 'Connect the event to the file. salt-master must restart to pick that up.'),
      el('datalist', { id: 'sb-r-tags' }, EVENTS.concat(ownBeaconEvents()).map(([value, label]) => el('option', { value }, label))),
      el('div', { class: 'git-row' }, field('Event tag (* matches anything)', tag), field('Name of the reaction (also the file name)', name)),
      el('div', { class: 'git-row' }, field('What should happen', preset), field('Kind', kind)),
      el('div', { class: 'git-row' }, field('Function', fun), field('On which minions (for "local")', target)),
      field('Arguments of the function, one per line as name=value', args),
      el('p', { class: 'hint' }, "{{ data['id'] }} is the minion that sent the event. Use the function's own argument names: state.apply takes mods, cmd.run takes cmd, service.restart takes name. ",
        el('button', {
          class: 'btn btn-small', type: 'button', title: 'Asks the minion which arguments this function takes',
          onclick: async (event) => {
            const name = fun.value.trim();
            if (kind.value === 'wheel') return note('Wheel functions cannot be looked up this way. key.accept, key.reject and key.delete take match=<minion id>.');
            try {
              const data = await busy(event.target, 'Asking...', () => api('/api/salt/run', { target: minion(), fun: kind.value === 'runner' ? 'sys.runner_argspec' : 'sys.argspec', args: [name], timeout: 20 }));
              const spec = data.result && data.result[minion()] && data.result[minion()][name];
              if (!spec) return note(`${minion()} does not know a ${kind.value === 'runner' ? 'runner' : 'function'} called "${name}".`, true);
              const names = spec.args || [];
              const defaults = spec.defaults || [];
              const shown = names.map((arg, index) => (index < names.length - defaults.length ? arg : `${arg}=${JSON.stringify(defaults[index - (names.length - defaults.length)])}`));
              note(`${name}(${shown.join(', ')}${spec.kwargs ? ', **kwargs' : ''})`);
            } catch (err) {
              note(err.message, true);
            }
          },
        }, 'Show the arguments of this function')),
      el('div', { class: 'git-row' },
        el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: async () => {
            try {
              const made = await api('/api/builder/render', { kind: 'reactor', spec: { id: name.value.trim(), kind: kind.value, fun: fun.value.trim(), target: target.value, args: parseArgs(args.value) } });
              openDraft(made.path, made.content, 'The reactor file is in the editor. Press "Save to the master", then connect the event to it.');
            } catch (err) {
              note(err.message, true);
            }
          },
        }, 'Create the reactor file'),
        el('button', {
          class: 'btn', type: 'button', disabled: !conf.managed,
          onclick: async (event) => {
            const path = filePath();
            if (sb.file && sb.file.path === path && !(await ensureSaved())) return;
            const mappings = conf.mappings.map((item) => ({ tag: item.tag, files: item.files.slice() }));
            const found = mappings.find((item) => item.tag === tag.value.trim());
            if (found) { if (!found.files.includes(path)) found.files.push(path); } else mappings.push({ tag: tag.value.trim(), files: [path] });
            saveMappings(event.target, mappings, `Connected ${tag.value.trim()} to ${path}.`);
          },
        }, 'Connect the event to this file and restart salt-master'),
        el('button', {
          class: 'btn', type: 'button', title: 'Sends this event from the minion, so you can watch the reaction on the Event bus',
          onclick: async () => {
            const value = tag.value.trim();
            if (/[*?\[]/.test(value)) return note('A test event needs an exact tag without *. For example vrmachine/test.', true);
            try {
              const data = await api('/api/salt/run', { target: minion(), fun: 'event.send', args: [value] });
              note(data.ok ? `Sent "${value}" from ${minion()}. Watch the Event bus above.` : (data.stderr || 'The event could not be sent.'), !data.ok);
            } catch (err) {
              note(err.message, true);
            }
          },
        }, 'Send a test event')),
      el('div', { class: 'panel-title sb-gap' }, `Connected events (${conf.path})`),
      list);
    if (!sb.beacons) {    // beacons of your own belong in the list of events to pick from; fetch them without holding the page up
      loadBeacons(false).then(() => {
        const tags = $('#sb-r-tags');
        if (tags) for (const [value, label] of ownBeaconEvents()) tags.append(el('option', { value }, label));
      });
    }
  }

  // ---- step 6: orchestration ----------------------------------------------------------------------------------
  const STEP_KINDS = [['state', 'Apply states on minions'], ['function', 'Run one function on minions'], ['wait', 'Wait until minions report back'], ['runner', 'Run something on the master']];
  const LINKS = [['none', 'runs in any case'], ['require', 'only after the step above succeeded'], ['onchanges', 'only if the step above changed something'], ['onfail', 'only if the step above failed']];

  function stepRow(number, preset) {
    const start = Object.assign({ id: `step_${number}`, kind: 'state', target: '*', sls: '', fun: '', args: '', tag: 'salt/minion/*/start', ids: '', batch: '', relation: number > 1 ? 'require' : 'none' }, preset);
    const kind = choice({ class: 'sb-o-kind' }, STEP_KINDS, start.kind);
    const detail = el('div', { class: 'sb-o-detail' });
    const draw = () => {
      const target = field('On which minions', textInput({ class: 'sb-o-target', list: 'minion-names', value: start.target }));
      if (kind.value === 'state') {
        fill(detail, el('div', { class: 'git-row' }, target,
          field('States to apply (names, separated by spaces)', textInput({ class: 'sb-o-sls', list: 'sb-o-states', value: start.sls, placeholder: 'web' })),
          field('How many minions at a time (optional)', textInput({ class: 'sb-o-batch', value: start.batch, placeholder: 'all at once' }))));
      } else if (kind.value === 'function') {
        fill(detail, el('div', { class: 'git-row' }, target, field('Function', textInput({ class: 'sb-o-fun', value: start.fun, placeholder: 'service.restart' }))),
          field('Arguments, one per line (name=value for named ones)', areaInput({ class: 'sb-o-args', rows: '2', placeholder: 'nginx' })));
      } else if (kind.value === 'wait') {
        fill(detail, el('div', { class: 'git-row' },
          field('Event tag to wait for', textInput({ class: 'sb-o-tag', value: start.tag })),
          field('Minions that must report (separated by spaces)', textInput({ class: 'sb-o-ids', value: start.ids, placeholder: window.VRM.minions().join(' ') })),
          field('Give up after (seconds)', textInput({ class: 'sb-o-timeout', placeholder: '300' }))));
      } else {
        fill(detail, el('div', { class: 'git-row' }, field('Runner function', textInput({ class: 'sb-o-fun', value: start.fun, placeholder: 'state.orchestrate' }))),
          field('Arguments, one per line as name=value', areaInput({ class: 'sb-o-args', rows: '2', placeholder: 'mods=orch.part_two' })));
      }
      const args = detail.querySelector('.sb-o-args');
      if (args) args.value = start.args;
    };
    kind.addEventListener('change', draw);
    draw();
    const row = el('div', { class: 'sb-box sb-o-step' },
      el('div', { class: 'git-row' },
        field('Name of the step', textInput({ class: 'sb-o-id', value: start.id })),
        field('What it does', kind),
        field('When', choice({ class: 'sb-o-link' }, LINKS, start.relation)),
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => row.remove() }, 'Remove')),
      detail);
    return row;
  }

  function readSteps() {
    const value = (row, cls) => (row.querySelector(cls) ? row.querySelector(cls).value : '');
    return [...pane().querySelectorAll('.sb-o-step')].map((row) => {
      const target = value(row, '.sb-o-target').trim();
      return {
        id: value(row, '.sb-o-id').trim(), kind: value(row, '.sb-o-kind'), relation: value(row, '.sb-o-link'),
        target, targetType: target.includes(',') ? 'list' : 'glob',
        sls: value(row, '.sb-o-sls'), batch: value(row, '.sb-o-batch'), fun: value(row, '.sb-o-fun'), args: value(row, '.sb-o-args'),
        tag: value(row, '.sb-o-tag'), ids: value(row, '.sb-o-ids'), timeout: value(row, '.sb-o-timeout'),
      };
    });
  }

  function stateNames() {
    return sb.tree ? sb.tree.entries.filter((entry) => entry.state && !entry.state.startsWith('orch.')).map((entry) => entry.state) : [];
  }

  // The written notes the model is given, to read in the page. only: one subject, or all of them.
  async function showNotes(host, only) {
    try {
      const data = await api('/api/builder/knowledge');
      const topics = data.topics.filter((topic) => !only || topic.id === only);
      fill(host, topics.map((topic) => el('details', { class: 'sb-doc', open: topics.length === 1 },
        el('summary', null, `${topic.title}: the notes Qwen is given (${topic.sections.length} parts)`), el('pre', { class: 'output output-file sb-notes' }, topic.text))));
    } catch (err) {
      fill(host, el('p', { class: 'sb-bad' }, err.message));
    }
  }

  function paneOrch() {
    const names = window.VRM.minions();
    const name = textInput({ id: 'sb-o-name', value: 'deploy' });
    const list = el('div', { id: 'sb-o-steps' });
    const first = sb.formula || (stateNames()[0] || 'web');
    if (names.length > 1) {
      list.append(stepRow(1, { id: `update_${names[0].replace(/[^A-Za-z0-9]/g, '_')}`, target: names[0], sls: first }),
        stepRow(2, { id: `update_${names[1].replace(/[^A-Za-z0-9]/g, '_')}`, target: names[1], sls: first }));
    } else {
      list.append(stepRow(1, { id: 'apply_states', target: names[0], sls: first }),
        stepRow(2, { id: 'report', kind: 'function', target: names[0], fun: 'cmd.run', args: 'logger "orchestration finished"' }));
    }
    const notes = el('div');
    fill(pane(),
      steps('An orchestration runs on the master and tells the minions what to do, in the order you set.', 'List the steps. "Only after the step above succeeded" stops the rest when something fails.', 'Create the file, save it, then Check and Dry run on the right. "Run on the master" starts it.'),
      names.length < 2 ? el('p', { class: 'hint' }, 'Orchestration is most useful with more than one minion. Add one under "More minions" at the top of the page.') : null,
      el('datalist', { id: 'sb-o-states' }, stateNames().map((state) => el('option', { value: state }))),
      el('div', { class: 'git-row' }, field('Name of the orchestration (file under /srv/salt/orch)', name)),
      list,
      el('div', { class: 'git-row' },
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => list.append(stepRow(list.children.length + 1)) }, 'Add a step'),
        el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: async () => {
            try {
              const made = await api('/api/builder/render', { kind: 'orchestrate', spec: { name: name.value.trim(), steps: readSteps() } });
              openDraft(made.path, made.content, 'The orchestration file is in the editor. Press "Save to the master", then Check and Dry run.');
            } catch (err) {
              note(err.message, true);
            }
          },
        }, 'Create the orchestration file'),
        el('button', { class: 'btn', type: 'button', onclick: () => { sb.askMode = 'orchestrate'; go('qwen'); } }, 'Ask Qwen to draft one'),
        el('button', { class: 'btn', type: 'button', onclick: () => showNotes(notes, 'orchestration') }, 'Read the notes on orchestration')),
      notes);
  }

  // ---- drafts and answers from the local model ----------------------------------------------------------------
  async function paneQwen() {
    const summary = sb.lib && sb.lib.summary;
    const status = el('span', { class: 'pill pill-muted' }, 'Looking for Lemonade...');
    const model = el('select', { id: 'sb-q-model' });
    const mode = choice({ id: 'sb-q-mode' }, [['state', 'Draft a state file'], ['map', 'Draft a map.jinja'], ['beacon', 'Draft a beacon state'], ['beaconmodule', 'Draft a beacon module of your own (Python)'], ['reactor', 'Draft a reactor file'], ['orchestrate', 'Draft an orchestration file'], ['explain', 'Answer a question about states, orchestration or beacons']], sb.askMode || 'state');
    sb.askMode = '';
    const name = textInput({ id: 'sb-q-name', value: sb.askName || 'draft', placeholder: 'file name' });
    sb.askName = '';
    const nameField = field('File name', name);
    const statePlaceholder = 'For example: install nginx, put salt://web/files/index.html in /var/www/html and keep the service running. Restart it when the page changes.';
    const ask = areaInput({ id: 'sb-q-ask', rows: '4', placeholder: statePlaceholder });
    const change = el('input', { type: 'checkbox', id: 'sb-q-change' });
    const changeLabel = el('label', { class: 'inline check' }, change, ' Let Qwen rewrite the file that is open in the editor (otherwise its draft is added below what is there)');
    const out = el('div', { class: 'sb-answer' });
    const send = el('button', { class: 'btn btn-primary', type: 'button' }, 'Draft it');
    const sync = () => {
      nameField.hidden = !['beacon', 'beaconmodule', 'reactor', 'orchestrate'].includes(mode.value);
      ask.placeholder = mode.value === 'orchestrate'
        ? `For example: apply the web state on ${window.VRM.minions().join(', then on ')}, one after the other, and stop if a step fails.`
        : mode.value === 'beaconmodule' ? 'For example: report when the file /etc/nologin appears, and again when it is gone.'
          : mode.value === 'explain' ? 'For example: how do I wait for a minion to come back after a reboot?' : statePlaceholder;
      changeLabel.hidden = mode.value !== 'state';
      send.textContent = mode.value === 'explain' ? 'Ask' : 'Draft it';
    };
    mode.addEventListener('change', sync);
    sync();
    send.addEventListener('click', async () => {
      const kind = mode.value;
      fill(out, el('p', { class: 'hint' }, 'Qwen is working. A small local model can take a minute...'));
      try {
        if (kind === 'explain') {
          const answer = await busy(send, 'Thinking...', () => api('/api/builder/explain', { question: ask.value, model: model.value }));
          return fill(out, el('div', { class: 'sb-say' }, answer.say || 'No answer.'),
            answer.shown.length ? el('p', { class: 'hint' }, 'Reference text Qwen was given: ' + answer.shown.join(', ')) : null);
        }
        let path = `/srv/salt/${sb.formula}/init.sls`;
        if (kind === 'map') path = `/srv/salt/${sb.formula}/map.jinja`;
        if (kind === 'beacon') path = `/srv/salt/beacons/${name.value.trim()}.sls`;
        if (kind === 'reactor') path = `/srv/reactor/${name.value.trim()}.sls`;
        if (kind === 'orchestrate') path = `/srv/salt/orch/${name.value.trim()}.sls`;
        if (kind === 'beaconmodule') {
          if (!BEACON_NAME.test(name.value.trim())) throw new Error('Name the beacon in lowercase letters, digits and underscores, starting with a letter, for example site_down.');
          path = `/srv/salt/_beacons/${name.value.trim()}.py`;
        }
        if ((kind === 'state' || kind === 'map') && !sb.formula) throw new Error('Create a formula first (step 1).');
        let before = '';
        if (kind === 'state') {
          path = await stateTarget();
          if (!path) return fill(out);
          before = editorText();
        }
        const mapSpec = sb.map && sb.map.spec;
        const answer = await busy(send, 'Drafting...', () => api('/api/builder/draft', {
          kind, prompt: ask.value, model: model.value, name: name.value.trim(), formula: sb.formula, files: sourceFiles(), minions: window.VRM.minions(), states: stateNames(),
          mapVariable: mapSpec ? mapSpec.variable : '', mapKeys: mapSpec ? mapSpec.rows.map((row) => row.key) : [],
          current: kind === 'state' && change.checked ? before : '',
        }));
        const real = before.split('\n').some((line) => line.trim() && !line.trim().startsWith('#'));
        const text = kind === 'state' && !change.checked && real ? before.replace(/\n*$/, '\n\n') + answer.content : answer.content;
        if (answer.content) {
          openDraft(path, text, kind === 'beaconmodule'
            ? 'Qwen\'s draft is in the editor. Read every line before you register it: a model can be wrong, and this code will run on your minions. "Check" finds syntax mistakes.'
            : 'Qwen\'s draft is in the editor. Read it before you save: a model can be wrong. Then Check and Dry run.');
        }
        fill(out, el('div', { class: 'sb-say' }, answer.say || (answer.content ? 'Here is a draft.' : 'No draft came back.')),
          answer.warnings.map((warning) => el('p', { class: 'sb-warn' }, warning)),
          answer.shown.length ? el('p', { class: 'hint' }, 'Reference text Qwen was given: ' + answer.shown.join(', ')) : null);
      } catch (err) {
        fill(out, el('p', { class: 'sb-bad' }, err.message));
      }
    });
    fill(pane(),
      el('div', { class: 'sb-box' },
        el('div', { class: 'panel-title' }, 'What Qwen has been taught'),
        el('p', null, 'The model is not retrained. With every request VRMachine hands it the pages that fit: a short primer on how Salt files are written, the documentation of the state functions that match, and, for orchestration and for beacon modules of your own, the fitting parts of two sets of notes written for Salt 3008.'),
        el('p', null, summary
          ? `That documentation comes from the state library: ${summary.functions} functions in ${summary.modules} modules, read from ${summary.minion} (Salt ${summary.saltVersion}) on ${new Date(summary.builtAt).toLocaleString()}.`
          : 'The state library is not loaded yet, so Qwen has only the primer. Load it for much better drafts.'),
        el('div', { class: 'git-row' },
          el('button', { class: 'btn btn-small', type: 'button', onclick: buildLibrary }, summary ? 'Read the library from the minion again' : 'Load the state library from the minion'),
          el('button', { class: 'btn btn-small', type: 'button', onclick: () => showNotes(out) }, 'Read the notes Qwen is given'))),
      el('div', { class: 'git-row' }, status, el('label', { class: 'inline' }, 'Model', model)),
      el('div', { class: 'git-row' }, field('What do you want', mode), nameField),
      field('Describe it in plain words', ask), changeLabel,
      el('div', { class: 'git-row' }, send, el('span', { class: 'hint' }, 'A draft only lands in the editor. Nothing is saved or applied until you press the buttons yourself.')),
      out);
    try {
      const data = await api('/api/assistant/status');
      status.className = 'pill ' + (data.reachable ? 'pill-ok' : 'pill-bad');
      status.textContent = data.reachable ? `Lemonade at ${data.baseUrl.replace(/^https?:\/\//, '')}` : 'Lemonade is not running';
      fill(model, data.models.map((id) => el('option', { value: id }, id)));
      if (data.models.includes(data.model)) model.value = data.model;
      if (!data.reachable) fill(out, el('p', { class: 'sb-warn' }, data.error));
    } catch (err) {
      status.className = 'pill pill-bad';
      status.textContent = err.message;
    }
  }

  // ---- steps ---------------------------------------------------------------------------------------------
  function render() {
    sb.drawn += 1;
    for (const button of document.querySelectorAll('.sb-step')) button.classList.toggle('is-active', button.dataset.step === sb.step);
    sb.lastValue = null;
    if (sb.step === 'folders') paneFolders();
    else if (sb.step === 'state') paneState();
    else if (sb.step === 'map') paneMap();
    else if (sb.step === 'beacon') { paneBeacon(); if (!sb.beacons) loadBeacons(true); }
    else if (sb.step === 'reactor') paneReactor();
    else if (sb.step === 'orch') paneOrch();
    else paneQwen();
  }

  function go(step) {
    sb.step = step;
    render();
  }

  async function show() {
    if (sb.loaded) return loadTree();
    sb.loaded = true;
    render();
    await Promise.all([loadTree(), loadLibrary()]);
    await loadMap();
    render();
  }

  for (const button of document.querySelectorAll('.sb-step')) button.addEventListener('click', () => go(button.dataset.step));
  $('#sb-formula').addEventListener('change', async (event) => {
    sb.formula = event.target.value;
    await loadMap();
    render();
  });
  $('#sb-new').addEventListener('click', () => {
    go('folders');
    const box = $('#sb-new-name');
    if (box) box.focus();
  });
  $('#sb-lib-load').addEventListener('click', buildLibrary);
  $('#sb-text').addEventListener('input', refreshEditor);
  $('#sb-text').addEventListener('input', paintEditor);
  $('#sb-text').addEventListener('scroll', paintEditor);
  setInterval(paintEditor, 250);      // the text is also set by the buttons, which fire no event
  paintEditor();
  $('#sb-save').addEventListener('click', save);
  $('#sb-check').addEventListener('click', check);
  $('#sb-dry').addEventListener('click', () => run(true));
  $('#sb-apply').addEventListener('click', () => run(false));
  $('#sb-register').addEventListener('click', registerModule);
  $('#sb-clear').addEventListener('click', clearEditor);
  $('#sb-download').addEventListener('click', downloadFile);
  $('#sb-git-save').addEventListener('click', gitSave);
  $('#sb-git-check').addEventListener('change', refreshEditor);
  window.addEventListener('beforeunload', (event) => {
    if (isDirty()) event.preventDefault();
  });

  minionsChanged();
  window.VRMBuilder = { show, minionsChanged };
})();
