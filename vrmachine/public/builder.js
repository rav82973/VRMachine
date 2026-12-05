(() => {
  'use strict';
  // The State Builder tab. It walks through the pieces of a Salt setup:
  //   1 folders and source files  2 states  3 map.jinja  4 beacons  5 reactor  + drafts from the local model
  // Everything that is built lands in the editor first; nothing reaches the master until "Save" is pressed.

  const { $, el, fill, api, renderStateResult } = window.VRM;
  const minion = () => window.VRM.minion();
  const pane = () => $('#sb-pane');

  const sb = {
    loaded: false, step: 'folders', tree: null, formula: '', lib: null, map: null,
    file: null,          // { path, saved } - saved is the text on the master, or null for a file that is not there yet
    info: null,          // the state function shown in step 2
    lastValue: null,     // the value box that had the cursor last (chips insert text there)
    reactorTag: '',      // handed from the beacon step to the reactor step
    beacons: null,
  };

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
    $('#sb-url').textContent = !file ? '' : state ? `state name: ${state}` : saltUrl(file.path);
    $('#sb-save').disabled = !file;
    for (const id of ['#sb-check', '#sb-dry', '#sb-apply']) $(id).disabled = !state;
    $('#sb-apply').textContent = state ? `Apply to ${minion()}` : 'Apply';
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
      if (saved.state) next = `Its state name is "${saved.state}". Next: Check, then Dry run.`;
      else if (saved.path.startsWith('/srv/reactor/')) next = 'Next: connect an event to it in step 5.';
      else if (saved.path.endsWith('/map.jinja')) next = 'Next: use its values in step 2.';
      else if (saved.url) next = `Use it in a state as ${saved.url}`;
      note(`Saved ${saved.path}. ${next}`);
      await loadTree();
      if (saved.path.endsWith('/map.jinja')) await loadMap();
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

  async function check() {
    if (!(await ensureSaved())) return;
    const box = $('#sb-result');
    note('The minion is reading the file...');
    try {
      const data = await api('/api/builder/check', { path: sb.file.path });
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
    const state = stateName(sb.file.path);
    note(dryRun ? 'Running a dry run on the minion...' : 'Applying the state...');
    try {
      const data = await api('/api/salt/apply', { target: minion(), state, test: dryRun });
      note(`${data.command}  ·  exit ${data.code}`);
      renderStateResult(data, dryRun, $('#sb-result'));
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
            note(`Created /srv/salt/${made.formula} with files/ and templates/. Next: add source files here, or go to step 2.`);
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

  // ---- step 2: states -------------------------------------------------------------------------------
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
    const values = (sb.map && sb.map.spec ? sb.map.spec.rows.map((row) => `{{ ${sb.map.spec.variable}.${row.key} }}`) : []).concat(sourceFiles());
    const insert = (text) => {
      const box = sb.lastValue && document.contains(sb.lastValue) ? sb.lastValue : args.querySelector('.sb-val');
      if (!box || box.tagName === 'SELECT') return;
      box.value = (box.value ? box.value : '') + text;
      box.dispatchEvent(new Event('input'));
      box.focus();
    };
    fill(host,
      el('details', { class: 'sb-doc', open: true }, el('summary', null, `What ${info.name} does (from the minion's own documentation)`), el('pre', { class: 'output output-file' }, info.doc || 'No documentation.')),
      el('div', { class: 'git-row' }, field('ID of this state (unique in the file)', textInput({ id: 'sb-id', value: id }))),
      el('div', { class: 'panel-title sb-gap' }, `Arguments of ${info.name}`),
      el('p', { class: 'hint' }, 'Tick the arguments you want to set. Unticked arguments keep their default.'),
      args,
      el('div', { class: 'git-row' },
        hidden ? el('button', { class: 'btn btn-small', type: 'button', onclick: (event) => { for (const row of rows) row.hidden = false; event.target.remove(); } }, `Show all ${info.args.length} arguments`) : null,
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => args.append(argRow({ name: '', custom: true, required: true, default: null, type: 'text' }, true)) }, 'Add another argument')),
      values.length ? el('div', { class: 'sb-chips' }, el('span', { class: 'hint' }, 'Click to insert into the value you are typing: '),
        values.map((text) => el('button', { class: 'chip', type: 'button', onclick: () => insert(text) }, text))) : null,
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
      map: sb.map && sb.map.spec ? { formula: sb.formula, variable: sb.map.spec.variable } : null,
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

  async function paneState() {
    if (!sb.lib || !sb.lib.summary) return fill(pane(), needLibrary());
    if (!sb.formula) return fill(pane(), needFormula());
    const target = await stateTarget();
    if (sb.step !== 'state') return;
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
      steps('Pick a state module and one of its functions.', 'Fill in the arguments. The form comes from the minion, so it matches your Salt version.', 'Add the state to the file, repeat for more states, then save, check and dry-run on the right.'),
      el('p', { class: 'hint' }, 'States are added to ', code(target || 'the open state file'), '.'),
      el('div', { class: 'sb-chips' }, el('span', { class: 'hint' }, 'Common: '), common.map(([m, f, label]) =>
        el('button', { class: 'chip', type: 'button', onclick: () => { module.value = m; pickModule(m, f); } }, label))),
      el('datalist', { id: 'sb-modules' }, catalog.map((item) => el('option', { value: item.module }, item.doc))),
      el('div', { class: 'git-row' }, field(`State module (${catalog.length} on ${sb.lib.summary.minion})`, module), field('Function', fun)),
      about, host);
  }

  // ---- step 3: map.jinja ------------------------------------------------------------------------------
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
      steps('List the values that differ between operating systems: package names, service names, paths.', 'Create map.jinja and save it.', `In step 2, use the values as {{ ${spec.variable}.package }}. The import line is added to the state file for you.`),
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
              openDraft(made.path, made.content, 'map.jinja is in the editor. Press "Save to the master", then use its values in step 2.');
            } catch (err) {
              note(err.message, true);
            }
          },
        }, existing ? 'Rebuild map.jinja' : 'Create map.jinja')),
      el('p', { class: 'hint' }, `Your minion is Ubuntu, which belongs to the Debian family. Check any minion with: salt '*' grains.item os_family`));
  }

  // ---- step 4: beacons ----------------------------------------------------------------------------------
  function beaconFields(beacon) {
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
    else settings.raw = value('#sb-b-raw');
    return settings;
  }

  function paneBeacon() {
    const known = (sb.lib && sb.lib.beacons) || { service: { label: 'A service starts or stops' } };
    const live = sb.beacons;
    const others = live ? live.available.filter((name) => !known[name]) : [];
    const pick = choice({ id: 'sb-beacon' }, Object.entries(known).map(([name, item]) => [name, `${name} - ${item.label}`]).concat(others.map((name) => [name, `${name} (fill in its own settings)`])));
    const name = textInput({ id: 'sb-b-name', value: pick.value });
    const fields = el('div', { id: 'sb-b-fields' });
    const warn = el('p', { class: 'sb-warn' });
    const draw = () => {
      fill(fields, beaconFields(pick.value));
      name.value = pick.value;
      const missing = live && live.answered && !live.available.includes(pick.value);
      warn.hidden = !missing;
      warn.textContent = missing ? `${live.minion} cannot run the "${pick.value}" beacon yet. ` +
        (pick.value === 'inotify' ? 'It needs the pyinotify module: run "salt-pip install pyinotify" on the minion, then "systemctl restart salt-minion".' : 'It needs an extra Python module on the minion.') : '';
    };
    pick.addEventListener('change', draw);
    const active = live ? Object.keys(live.active).filter((key) => key !== 'enabled') : [];
    let lastTag = '';
    fill(pane(),
      steps('A beacon runs on the minion and sends an event to the master when something happens.', 'Create the beacon state, save it, and apply it to the minion (Dry run, then Apply).', 'In step 5, tell the master what to do when the event arrives.'),
      el('div', { class: 'git-row' }, field('Beacon', pick), field('File name (under /srv/salt/beacons)', name), field('Check every (seconds, optional)', textInput({ id: 'sb-b-interval', placeholder: '30' }))),
      warn, fields,
      el('div', { class: 'git-row' },
        el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: async () => {
            try {
              const made = await api('/api/builder/render', { kind: 'beacon', spec: { beacon: pick.value, name: name.value.trim(), settings: beaconSettings(pick.value) } });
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
        }, 'React to this beacon in step 5')),
      el('div', { class: 'panel-title sb-gap' }, `Beacons on ${minion()} `, el('button', { class: 'btn btn-small', type: 'button', onclick: () => loadBeacons(true) }, live ? 'Reload' : 'Ask the minion')),
      !live ? el('p', { class: 'hint' }, 'Not asked yet.')
        : !live.answered ? el('p', { class: 'sb-warn' }, 'The minion did not answer.')
          : el('p', { class: 'hint' }, 'Switched on: ', active.length ? active.join(', ') : 'none', ' · Available: ', live.available.join(', ')));
    draw();
  }

  async function loadBeacons(redraw) {
    try {
      sb.beacons = await api('/api/builder/beacons');
    } catch (err) {
      sb.beacons = null;
      note(err.message, true);
    }
    if (redraw && sb.step === 'beacon') render();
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
      el('datalist', { id: 'sb-r-tags' }, EVENTS.map(([value, label]) => el('option', { value }, label))),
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
  }

  // ---- drafts and answers from the local model ----------------------------------------------------------------
  async function paneQwen() {
    const summary = sb.lib && sb.lib.summary;
    const status = el('span', { class: 'pill pill-muted' }, 'Looking for Lemonade...');
    const model = el('select', { id: 'sb-q-model' });
    const mode = choice({ id: 'sb-q-mode' }, [['state', 'Draft a state file'], ['map', 'Draft a map.jinja'], ['beacon', 'Draft a beacon state'], ['reactor', 'Draft a reactor file'], ['explain', 'Answer a question about states']]);
    const name = textInput({ id: 'sb-q-name', value: 'draft', placeholder: 'file name' });
    const nameField = field('File name (beacon or reactor)', name);
    const ask = areaInput({ id: 'sb-q-ask', rows: '4', placeholder: 'For example: install nginx, put salt://web/files/index.html in /var/www/html and keep the service running. Restart it when the page changes.' });
    const change = el('input', { type: 'checkbox', id: 'sb-q-change' });
    const changeLabel = el('label', { class: 'inline check' }, change, ' Let Qwen rewrite the file that is open in the editor (otherwise its draft is added below what is there)');
    const out = el('div', { class: 'sb-answer' });
    const send = el('button', { class: 'btn btn-primary', type: 'button' }, 'Draft it');
    const sync = () => {
      nameField.hidden = !['beacon', 'reactor'].includes(mode.value);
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
        if ((kind === 'state' || kind === 'map') && !sb.formula) throw new Error('Create a formula first (step 1).');
        let before = '';
        if (kind === 'state') {
          path = await stateTarget();
          if (!path) return fill(out);
          before = editorText();
        }
        const mapSpec = sb.map && sb.map.spec;
        const answer = await busy(send, 'Drafting...', () => api('/api/builder/draft', {
          kind, prompt: ask.value, model: model.value, formula: sb.formula, files: sourceFiles(),
          mapVariable: mapSpec ? mapSpec.variable : '', mapKeys: mapSpec ? mapSpec.rows.map((row) => row.key) : [],
          current: kind === 'state' && change.checked ? before : '',
        }));
        const real = before.split('\n').some((line) => line.trim() && !line.trim().startsWith('#'));
        const text = kind === 'state' && !change.checked && real ? before.replace(/\n*$/, '\n\n') + answer.content : answer.content;
        if (answer.content) openDraft(path, text, 'Qwen\'s draft is in the editor. Read it before you save: a model can be wrong. Then Check and Dry run.');
        fill(out, el('div', { class: 'sb-say' }, answer.say || (answer.content ? 'Here is a draft.' : 'No draft came back.')),
          answer.warnings.map((warning) => el('p', { class: 'sb-warn' }, warning)),
          answer.shown.length ? el('p', { class: 'hint' }, 'Reference text Qwen was given: ' + answer.shown.join(', ')) : null);
      } catch (err) {
        fill(out, el('p', { class: 'sb-bad' }, err.message));
      }
    });
    fill(pane(),
      el('div', { class: 'sb-box' },
        el('div', { class: 'panel-title' }, 'How Qwen knows about states'),
        el('p', null, 'The model is not retrained. With every request VRMachine hands it a short primer on how Salt files are written, plus the documentation of the state functions that fit your request.'),
        el('p', null, summary
          ? `That documentation comes from the state library: ${summary.functions} functions in ${summary.modules} modules, read from ${summary.minion} (Salt ${summary.saltVersion}) on ${new Date(summary.builtAt).toLocaleString()}.`
          : 'The state library is not loaded yet, so Qwen has only the primer. Load it for much better drafts.'),
        el('button', { class: 'btn btn-small', type: 'button', onclick: buildLibrary }, summary ? 'Read the library from the minion again' : 'Load the state library from the minion')),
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
    for (const button of document.querySelectorAll('.sb-step')) button.classList.toggle('is-active', button.dataset.step === sb.step);
    sb.lastValue = null;
    if (sb.step === 'folders') paneFolders();
    else if (sb.step === 'state') paneState();
    else if (sb.step === 'map') paneMap();
    else if (sb.step === 'beacon') { paneBeacon(); if (!sb.beacons) loadBeacons(true); }
    else if (sb.step === 'reactor') paneReactor();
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
  $('#sb-save').addEventListener('click', save);
  $('#sb-check').addEventListener('click', check);
  $('#sb-dry').addEventListener('click', () => run(true));
  $('#sb-apply').addEventListener('click', () => run(false));
  window.addEventListener('beforeunload', (event) => {
    if (isDirty()) event.preventDefault();
  });

  window.VRMBuilder = { show };
})();
