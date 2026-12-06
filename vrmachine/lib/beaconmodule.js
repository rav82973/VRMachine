'use strict';
// Custom beacon modules: Python files of your own that a minion runs as a beacon.
//
//   /srv/salt/_beacons/<name>.py     on the master (salt://_beacons/<name>.py)
//   salt '*' saltutil.sync_beacons   copies them to the minions and reloads their beacons
//
// This file writes such a module from a recipe, checks one that was pasted in, and lists
// the ones on the master. Switching a beacon on stays the job of the beacon state
// (beacon.present), which lib/statebuilder.js writes.
//
// Checked against the Salt 3008 source (salt/beacons/__init__.py, salt/modules/saltutil.py):
// - Salt calls validate(config) and then beacon(config); config is a list of one-key dictionaries.
// - beacon() returns a list of dictionaries. Each becomes one event with the tag
//   salt/beacon/<minion id>/<beacon name>/ plus the dictionary's own "tag" value.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sq } = require('./salt');

const FOLDER = '/srv/salt/_beacons';
const NAME = /^[a-z][a-z0-9_]{1,39}$/;
const MAX_SOURCE = 100 * 1024;
const MARKER = '# VRMachine-beacon: ';
const CHECK_SCRIPT = path.join(__dirname, '..', 'scripts', 'beacon-check.py');
const WHY_SCRIPT = path.join(__dirname, '..', 'scripts', 'beacon-why.py');
const SALT_PYTHON = '/opt/saltstack/salt/bin/python3';

// Beacons that come with Salt. A module of your own with one of these names would replace it.
const BUILT_IN = ['adb', 'aix_account', 'avahi_announce', 'bonjour_announce', 'btmp', 'cert_info', 'diskusage', 'glxinfo', 'haproxy', 'inotify',
  'journald', 'load', 'log', 'log_beacon', 'memusage', 'napalm', 'network_info', 'network_settings', 'pkg', 'proxy_example', 'ps', 'salt_monitor',
  'salt_proxy', 'sensehat', 'service', 'sh', 'smartos_imgadm', 'smartos_vmadm', 'status', 'swapusage', 'telegram_bot_msg', 'twilio_txt_msg',
  'watchdog', 'wtmp'];
const PYTHON_WORDS = ['and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'type', 'while',
  'with', 'yield'];
// Names Salt gives a meaning of its own inside the "beacons" settings.
const SALT_WORDS = ['enabled', 'beacon', 'beacons', 'init'];

// ---- beacon modules that come with VRMachine ----------------------------------------------------
// Their Python lives in the kit's "beacons" folder. "Install" saves it on the master and hands it
// to the minions, exactly like a module of your own. "defaults" mirror the DEFAULTS in the Python
// (a test compares the two), so the form in the page starts with the values the module uses.
const BUNDLED_FOLDER = path.join(__dirname, '..', 'beacons');
const BUNDLED = {
  anomaly_watch: {
    label: 'Suspicious activity on Ubuntu: logins, folder browsing, new scripts, connections',
    about: 'A tripwire for signs of an intruder. It reports logins that stand out, sensitive folders that are listed, scripts that appear in temp folders, and outgoing connections or new listening ports that look wrong.',
    file: 'anomaly_watch.py',
    interval: 15,
    checks: [
      ['logins', 'Logins that stand out (root, a new user or address, from outside, outside working hours) and bursts of failed logins'],
      ['browsing', 'Somebody lists a sensitive folder'],
      ['scripts', 'A script or program appears or changes in a temp folder'],
      ['connections', 'An outgoing connection that looks wrong, or a new listening port'],
    ],
    events: [
      ['login', 'a login that stands out'], ['failed_logins', 'many failed logins from one address'], ['browsing', 'a watched folder was listed'],
      ['script', 'a script or program appeared or changed'], ['connection', 'an outgoing connection that stands out'], ['listener', 'a new listening port'],
    ],
    defaults: {
      checks: ['logins', 'browsing', 'scripts', 'connections'],
      known_users: [],
      allow_root_login: false,
      report_all_logins: false,
      work_hours: '',
      failed_login_limit: 5,
      trusted_networks: [],
      watch_dirs: ['/root', '/home/*/.ssh', '/etc/ssl/private'],
      script_dirs: ['/tmp', '/var/tmp', '/dev/shm'],
      script_depth: 2,
      ignore_files: ['/tmp/__salt.tmp.*', '/tmp/systemd-private-*', '/var/tmp/systemd-private-*', '/tmp/snap-private-tmp'],
      allowed_ports: [22, 53, 80, 123, 443, 4505, 4506],
      ignore_private: true,
      wtmp_file: '/var/log/wtmp',
      btmp_file: '/var/log/btmp',
      auth_log: '/var/log/auth.log',
    },
  },
};

function isBundled(name) {
  return Object.prototype.hasOwnProperty.call(BUNDLED, String(name));
}

// The Python of a module that comes with VRMachine, with Unix line ends.
function bundledSource(name) {
  if (!isBundled(name)) throw bad('VRMachine has no ready-made beacon with that name.', 404);
  return fs.readFileSync(path.join(BUNDLED_FOLDER, BUNDLED[name].file), 'utf8').replace(/\r\n?/g, '\n');
}

function fingerprint(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// What the page shows for the ready-made beacons.
function bundledList() {
  return Object.entries(BUNDLED).map(([name, item]) => ({
    name, label: item.label, about: item.about, interval: item.interval, checks: item.checks, events: item.events, defaults: item.defaults,
    path: `${FOLDER}/${name}.py`, tag: eventTag(name), sha: fingerprint(bundledSource(name)),
  }));
}

function bad(message, status) {
  const failure = new Error(message);
  failure.status = status || 400;
  return failure;
}

function checkName(value) {
  const name = String(value || '').trim();
  if (!NAME.test(name)) {
    throw bad('Name the beacon in lowercase letters, digits and underscores, starting with a letter, for example site_down. It becomes the name of the Python file.');
  }
  if (PYTHON_WORDS.includes(name) || SALT_WORDS.includes(name)) throw bad(`"${name}" has a meaning of its own in Python or Salt. Pick another name.`);
  if (BUILT_IN.includes(name)) throw bad(`Salt already has a beacon called "${name}". A module of your own with that name would replace it, so pick another name.`);
  return name;
}

function modulePath(name) {
  return `${FOLDER}/${checkName(name)}.py`;
}

// "/srv/salt/_beacons/site_down.py" -> "site_down" (empty for any other path)
function nameFromPath(filePath) {
  const match = /^\/srv\/salt\/_beacons\/([a-z][a-z0-9_]{1,39})\.py$/.exec(String(filePath || ''));
  return match ? match[1] : '';
}

function eventTag(name) {
  return `salt/beacon/*/${name}/*`;
}

// ---- recipes ---------------------------------------------------------------------------------
// What the form shows for each recipe. "fields" are the values the module is written with;
// they become its DEFAULTS, and the beacon's settings can replace them later.
const RECIPES = {
  file: {
    label: 'A file or folder appears, disappears or changes',
    fields: [{ key: 'path', label: 'File or folder to watch (full path on the minion)', placeholder: '/var/www/html/index.html' }],
    events: [['created', 'it was not there at the last check and is there now'], ['deleted', 'it was there and is gone'], ['changed', 'its size or time of last change is different']],
  },
  command: {
    label: 'A command starts to fail, or works again',
    fields: [
      { key: 'command', label: 'Command to run on the minion (it succeeds while all is well)', placeholder: 'systemctl is-active --quiet nginx' },
      { key: 'timeout', label: 'Give up after (seconds, at most 30)', value: '10' },
      { key: 'onchangeonly', label: 'Report only when it changes', type: 'bool', value: true },
    ],
    events: [['failed', 'the command ended with an error (or took too long)'], ['recovered', 'the command works again']],
  },
  number: {
    label: 'A number goes past a limit, or comes back',
    fields: [
      { key: 'command', label: 'Command that prints a number', placeholder: 'who | wc -l' },
      { key: 'direction', label: 'Report when the number is', type: 'choice', options: [['above', 'above the limit'], ['below', 'below the limit']], value: 'above' },
      { key: 'limit', label: 'Limit', placeholder: '3' },
      { key: 'timeout', label: 'Give up after (seconds, at most 30)', value: '10' },
      { key: 'onchangeonly', label: 'Report only when it changes', type: 'bool', value: true },
    ],
    events: [['beyond', 'the number went past the limit'], ['normal', 'the number is back on the good side of the limit']],
  },
  port: {
    label: 'A network port stops answering, or answers again',
    fields: [
      { key: 'host', label: 'Host name or IP address, as seen from the minion', value: '127.0.0.1' },
      { key: 'port', label: 'Port', placeholder: '80' },
      { key: 'timeout', label: 'Give up after (seconds, at most 30)', value: '3' },
      { key: 'onchangeonly', label: 'Report only when it changes', type: 'bool', value: true },
    ],
    events: [['down', 'nothing answers on the port'], ['up', 'the port answers again']],
  },
  blank: {
    label: 'An empty module, to write the check yourself',
    fields: [],
    events: [['<tag>', 'whatever "tag" value your beacon() puts in the dictionaries it returns']],
  },
};

function oneLine(value, what, limit) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (!text) throw bad(`${what} is missing.`);
  if (text.length > limit) throw bad(`${what} is longer than ${limit} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(text)) throw bad(`${what} must be on one line, without tabs or other control characters.`);
  return text;
}

function seconds(value, fallback) {
  const text = String(value === undefined || value === null || value === '' ? fallback : value).trim();
  if (!/^\d{1,2}(\.\d)?$/.test(text) || Number(text) <= 0 || Number(text) > 30) {
    throw bad('The time limit is a number of seconds between 1 and 30. The check runs inside the minion, so it must be short.');
  }
  return Number(text);
}

function truth(value) {
  return !(value === false || /^(false|no|off|0)$/i.test(String(value)));
}

// The values a recipe is written with, checked and in the type Python needs.
function cleanSettings(recipe, input) {
  const given = input && typeof input === 'object' ? input : {};
  if (recipe === 'file') {
    const where = oneLine(given.path, 'The file or folder to watch', 300);
    if (!where.startsWith('/')) throw bad('Give the full path, starting with /, for example /var/www/html/index.html.');
    return { path: where };
  }
  if (recipe === 'command') {
    return { command: oneLine(given.command, 'The command', 500), timeout: seconds(given.timeout, 10), onchangeonly: truth(given.onchangeonly) };
  }
  if (recipe === 'number') {
    const limit = String(given.limit === undefined || given.limit === null ? '' : given.limit).trim();
    if (!/^-?\d{1,12}(\.\d{1,6})?$/.test(limit)) throw bad('The limit is a number, for example 3 or 85.5.');
    const direction = String(given.direction || 'above');
    if (direction !== 'above' && direction !== 'below') throw bad('Report when the number is above or below the limit.');
    return { command: oneLine(given.command, 'The command', 500), direction, limit: Number(limit), timeout: seconds(given.timeout, 10), onchangeonly: truth(given.onchangeonly) };
  }
  if (recipe === 'port') {
    const host = oneLine(given.host || '127.0.0.1', 'The host', 253);
    if (!/^[A-Za-z0-9]([A-Za-z0-9.:-]*[A-Za-z0-9])?$/.test(host)) throw bad(`"${host}" is not a host name or IP address.`);
    const port = String(given.port === undefined || given.port === null ? '' : given.port).trim();
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw bad('The port is a number between 1 and 65535.');
    return { host, port: Number(port), timeout: seconds(given.timeout, 3), onchangeonly: truth(given.onchangeonly) };
  }
  if (recipe === 'blank') return {};
  throw bad('Pick what the beacon should watch.');
}

// ---- writing Python ---------------------------------------------------------------------------
// One value as Python source. A JSON string is also a valid Python string.
function py(value) {
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw bad('That number cannot be used.');
    return String(value);
  }
  return JSON.stringify(String(value));
}

const RUN_HELPER = [
  'def _run(command, timeout):',
  '    """Run the command in a shell. Returns (exit code, the last part of what it printed)."""',
  '    try:',
  '        process = subprocess.Popen(',
  '            command, shell=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True',
  '        )',
  '    except OSError as err:',
  '        return 127, str(err)',
  '    try:',
  '        output = process.communicate(timeout=timeout)[0]',
  '    except subprocess.TimeoutExpired:',
  '        try:',
  '            os.killpg(process.pid, signal.SIGKILL)  # the shell and everything it started',
  '        except OSError:',
  '            pass',
  '        process.communicate()',
  '        return 124, "no answer within {} seconds".format(timeout)',
  '    return process.returncode, output.decode("utf-8", "replace").strip()[-500:]',
];

const REPORT_HELPER = [
  'def _report(key, bad, onchangeonly):',
  '    """Is there something to tell the master? Yes when trouble starts and when it ends,',
  '    and, with onchangeonly switched off, at every check while it lasts."""',
  '    was_bad = _last.get(key)  # None at the first check after the beacon was loaded',
  '    _last[key] = bad',
  '    if bad:',
  '        return not was_bad or not onchangeonly',
  '    return bool(was_bad)',
];

const TIMEOUT_CHECK = [
  '    if not _is_number(settings["timeout"]) or not 0 < settings["timeout"] <= 30:',
  '        return False, "timeout must be a number of seconds between 1 and 30."',
  '    if not isinstance(settings["onchangeonly"], bool):',
  '        return False, "onchangeonly must be True or False."',
];

// The parts of a module that differ per recipe.
function recipeParts(recipe, name) {
  if (recipe === 'file') {
    return {
      imports: ['os', 'stat'],
      what: ['Looks at one file or folder at every check and tells the master when it', 'appears, disappears or changes (size or time of last change).'],
      settings: [['path', 'the file or folder to watch']],
      checks: [
        '    if not isinstance(settings["path"], str) or not settings["path"].startswith("/"):',
        `        return False, "The ${name} beacon needs a path that starts with /."`,
      ],
      helpers: [[
        'def _look(path):',
        '    """What the path looks like now: None when it is missing, else (kind, size, time of last change)."""',
        '    try:',
        '        info = os.stat(path)',
        '    except OSError:',
        '        return None',
        '    return ("folder" if stat.S_ISDIR(info.st_mode) else "file", info.st_size, int(info.st_mtime))',
      ]],
      body: [
        '    path = settings["path"]',
        '    now = _look(path)',
        '    if path not in _last:  # the first check after the beacon was loaded: only remember',
        '        _last[path] = now',
        '        return []',
        '    before = _last[path]',
        '    _last[path] = now',
        '    if now == before:',
        '        return []',
        '    if before is None:',
        '        change = "created"',
        '    elif now is None:',
        '        change = "deleted"',
        '    else:',
        '        change = "changed"',
        '    event = {"tag": change, "path": path, "change": change}',
        '    if now is not None:',
        '        event.update({"kind": now[0], "size": now[1], "modified": now[2]})',
        '    return [event]',
      ],
    };
  }
  if (recipe === 'command') {
    return {
      imports: ['os', 'signal', 'subprocess'],
      what: ['Runs a command on the minion at every check. It tells the master when the', 'command starts to fail and when it works again.'],
      settings: [['command', 'the command; exit code 0 means all is well'], ['timeout', 'seconds to wait for the command (at most 30)'], ['onchangeonly', 'True: report only a change. False: report at every check while it fails']],
      checks: [
        '    if not isinstance(settings["command"], str) or not settings["command"].strip():',
        `        return False, "The ${name} beacon needs a command."`,
      ].concat(TIMEOUT_CHECK),
      helpers: [RUN_HELPER, REPORT_HELPER],
      body: [
        '    command = settings["command"]',
        '    code, output = _run(command, settings["timeout"])',
        '    failing = code != 0',
        '    if not _report(command, failing, settings["onchangeonly"]):',
        '        return []',
        '    return [{"tag": "failed" if failing else "recovered", "command": command, "exit_code": code, "output": output}]',
      ],
    };
  }
  if (recipe === 'number') {
    return {
      imports: ['os', 're', 'signal', 'subprocess'],
      what: ['Runs a command that prints a number at every check. It tells the master when', 'the number goes past the limit and when it is back to normal.'],
      settings: [['command', 'the command; the first number it prints is used'], ['direction', '"above" or "below": the side of the limit that is trouble'], ['limit', 'the limit'],
        ['timeout', 'seconds to wait for the command (at most 30)'], ['onchangeonly', 'True: report only a change. False: report at every check while past the limit']],
      checks: [
        '    if not isinstance(settings["command"], str) or not settings["command"].strip():',
        `        return False, "The ${name} beacon needs a command."`,
        '    if not _is_number(settings["limit"]):',
        '        return False, "limit must be a number."',
        '    if settings["direction"] not in ("above", "below"):',
        '        return False, "direction must be above or below."',
      ].concat(TIMEOUT_CHECK),
      helpers: [RUN_HELPER, REPORT_HELPER],
      body: [
        '    command = settings["command"]',
        '    code, output = _run(command, settings["timeout"])',
        '    found = re.search(r"-?\\d+(?:\\.\\d+)?", output)',
        '    if code != 0 or not found:',
        '        log.warning("The %s beacon got no number from its command (exit code %s): %s", __virtualname__, code, output)',
        '        return []',
        '    value = float(found.group(0))',
        '    limit = float(settings["limit"])',
        '    beyond = value > limit if settings["direction"] == "above" else value < limit',
        '    if not _report(command, beyond, settings["onchangeonly"]):',
        '        return []',
        '    return [{',
        '        "tag": "beyond" if beyond else "normal",',
        '        "value": value,',
        '        "limit": limit,',
        '        "direction": settings["direction"],',
        '        "command": command,',
        '    }]',
      ],
    };
  }
  if (recipe === 'port') {
    return {
      imports: ['socket'],
      what: ['Tries to connect to a network port at every check. It tells the master when', 'the port stops answering and when it answers again.'],
      settings: [['host', 'host name or IP address, as seen from the minion'], ['port', 'the port number'], ['timeout', 'seconds to wait for an answer (at most 30)'],
        ['onchangeonly', 'True: report only a change. False: report at every check while it is down']],
      checks: [
        '    if not isinstance(settings["host"], str) or not settings["host"].strip():',
        `        return False, "The ${name} beacon needs a host."`,
        '    if not isinstance(settings["port"], int) or isinstance(settings["port"], bool) or not 0 < settings["port"] < 65536:',
        '        return False, "port must be a number between 1 and 65535."',
      ].concat(TIMEOUT_CHECK),
      helpers: [[
        'def _answers(host, port, timeout):',
        '    """True when something accepts a connection on the port."""',
        '    try:',
        '        with socket.create_connection((host, port), timeout=timeout):',
        '            return True',
        '    except OSError:',
        '        return False',
      ], REPORT_HELPER],
      body: [
        '    host = settings["host"]',
        '    port = settings["port"]',
        '    down = not _answers(host, port, settings["timeout"])',
        '    if not _report("{}:{}".format(host, port), down, settings["onchangeonly"]):',
        '        return []',
        '    return [{"tag": "down" if down else "up", "host": host, "port": port}]',
      ],
    };
  }
  return {    // blank
    imports: [],
    what: ['Nothing yet. Write your check in beacon() below.'],
    settings: [['(yours)', 'add the settings your check needs to DEFAULTS']],
    checks: [],
    helpers: [],
    body: [
      '    events = []',
      '    # Write your check here. An example that reports while a file exists:',
      '    #',
      '    #     import os                     (put imports at the top of the file)',
      '    #     if os.path.exists(settings["path"]):',
      '    #         events.append({"tag": "found", "path": settings["path"]})',
      '    #',
      '    # Every dictionary in the list becomes one event on the master. Its "tag" value is',
      `    # added to the end of the event tag:  salt/beacon/<minion id>/${name}/<tag>`,
      '    # Use _last to remember something until the next check.',
      '    return events',
    ],
  };
}

// The Python source of a beacon module. spec: { name, recipe, settings }
function renderModule(spec) {
  const name = checkName(spec && spec.name);
  const recipe = String((spec && spec.recipe) || '');
  if (!RECIPES[recipe]) throw bad('Pick what the beacon should watch.');
  const settings = cleanSettings(recipe, spec.settings);
  const parts = recipeParts(recipe, name);
  const keys = Object.keys(settings);
  const width = Math.max(14, ...parts.settings.map(([key]) => key.length + 2));
  const out = [
    '"""',
    `Custom Salt beacon "${name}". Written with the State Builder in VRMachine.`,
    '',
    'What it does',
    ...parts.what.map((line) => '    ' + line),
    '',
    'Events it sends to the master',
    ...RECIPES[recipe].events.map(([tag, meaning]) => `    salt/beacon/<minion id>/${name}/${tag}`.padEnd(46 + name.length) + meaning),
    '',
    'Settings (they replace the DEFAULTS below)',
    ...parts.settings.map(([key, meaning]) => ('    ' + key).padEnd(width + 4) + meaning),
    '    interval'.padEnd(width + 4) + 'seconds between two checks. Without it Salt checks every second.',
    '',
    'How Salt uses this file',
    `    It lives on the master as ${FOLDER}/${name}.py (salt://_beacons/${name}.py).`,
    "    Minions fetch it with:  salt '*' saltutil.sync_beacons",
    '    It is switched on with the beacon.present state, or under "beacons" in the minion\'s settings.',
    '    Salt calls validate() with the settings, then beacon() at every check.',
    '    beacon() runs inside the minion itself, so it has to return quickly.',
    '"""',
    MARKER + JSON.stringify({ recipe, settings }),
    '',
    'import logging',
    ...parts.imports.map((item) => 'import ' + item),
    '',
    'log = logging.getLogger(__name__)',
    '',
    `__virtualname__ = "${name}"`,
    '',
    '# Used when the settings of the beacon do not say otherwise.',
  ];
  if (keys.length) out.push('DEFAULTS = {', ...keys.map((key) => `    ${py(key)}: ${py(settings[key])},`), '}');
  else out.push('DEFAULTS = {', '    # "path": "/tmp/example",', '}');
  out.push(
    '',
    '# Settings that Salt itself reads or adds. validate() lets them pass.',
    'SALT_SETTINGS = ("interval", "enabled", "run_once", "disable_during_state_run", "beacon_module", "_beacon_name")',
    '',
    '# What the previous check found. Kept for as long as the minion has this module loaded.',
    '_last = {}',
    '',
    '',
    'def __virtual__():',
    '    """Tell Salt the name of this beacon. Returning False instead would switch it off."""',
    '    return __virtualname__',
    '',
    '',
    'def _settings(config):',
    '    """Salt passes the settings as a list of one-key dictionaries. Merge them over DEFAULTS."""',
    '    merged = dict(DEFAULTS)',
    '    for item in config:',
    '        if isinstance(item, dict):',
    '            merged.update(item)',
    '    return merged',
    '',
    '',
    'def _is_number(value):',
    '    return isinstance(value, (int, float)) and not isinstance(value, bool)',
    '',
    '',
    'def validate(config):',
    '    """Check the settings. Salt expects two values back: True or False, and a message."""',
    '    if not isinstance(config, list):',
    `        return False, "The settings of the ${name} beacon must be a list."`,
  );
  if (recipe !== 'blank') {
    out.push(
      '    settings = _settings(config)',
      '    unknown = sorted(str(key) for key in settings if key not in DEFAULTS and key not in SALT_SETTINGS)',
      '    if unknown:',
      `        return False, "The ${name} beacon does not know these settings: " + ", ".join(unknown)`,
      ...parts.checks,
    );
  }
  out.push('    return True, "Valid beacon configuration"');
  for (const helper of parts.helpers) out.push('', '', ...helper);
  out.push(
    '',
    '',
    'def beacon(config):',
    '    """Salt calls this at every check. Return a list of events; an empty list means nothing to report."""',
    '    settings = _settings(config)',
    ...parts.body,
    '',
  );
  return out.join('\n');
}

// The "# VRMachine-beacon: {...}" line of a module written here: { recipe, settings } or null.
function parseMarker(text) {
  const line = String(text || '').split('\n').find((item) => item.startsWith(MARKER));
  if (!line) return null;
  try {
    const data = JSON.parse(line.slice(MARKER.length));
    if (!data || typeof data !== 'object' || !RECIPES[data.recipe]) return null;
    const settings = data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings) ? data.settings : {};
    return { recipe: data.recipe, settings };
  } catch (err) {
    return null;
  }
}

function normalize(content) {
  if (typeof content !== 'string') throw bad('There is no Python to save.');
  let text = content.replace(/\r\n?/g, '\n');
  if (text.includes('\0')) throw bad('A beacon module is a Python text file.');
  if (text && !text.endsWith('\n')) text += '\n';
  if (!text.trim()) throw bad('The module is empty. Write it from a recipe, or paste your Python into the editor first.');
  if (Buffer.byteLength(text) > MAX_SOURCE) throw bad(`A beacon module can be ${MAX_SOURCE / 1024} KB at most.`);
  return text;
}

// A first look at the text, without the master. Returns { errors, warnings }.
function inspect(name, content) {
  const text = String(content || '').replace(/\r\n?/g, '\n');
  const errors = [];
  const warnings = [];
  if (!/^def beacon\s*\(/m.test(text)) {
    errors.push('The module has no beacon(config) function. Salt calls beacon(config) at every check; it returns a list of dictionaries, one per event.');
  }
  if (!/^def validate\s*\(/m.test(text)) warnings.push('There is no validate(config) function, so Salt will accept any settings for this beacon (and say so in the minion log).');
  const virtual = /^__virtualname__\s*=\s*(['"])([^'"]*)\1/m.exec(text);
  if (virtual && virtual[2] !== name) {
    errors.push(`The module calls itself "${virtual[2]}" (__virtualname__), but the file would be ${name}.py. Use the same name for both.`);
  }
  if (/^\s*time\.sleep\s*\(/m.test(text)) warnings.push('time.sleep() pauses the whole minion, because beacon() runs inside it. Use the "interval" setting to check less often.');
  if (/^\s*while\s+True\s*:/m.test(text)) warnings.push('A "while True" loop must end quickly: beacon() runs inside the minion and Salt calls it again at the next check.');
  return { errors, warnings };
}

// ---- work on the master -------------------------------------------------------------------------
// Parse the module with the Python that Salt itself uses, without running it.
// Returns { ok, errors, warnings, functions, python }.
async function check(ssh, target, value, content) {
  const name = checkName(value);
  const text = normalize(content);
  const first = inspect(name, text);
  const script = fs.readFileSync(CHECK_SCRIPT, 'utf8');
  const command = `p=${SALT_PYTHON}; kind=salt; if [ ! -x "$p" ]; then p=python3; kind=system; fi; "$p" -c ${sq(script)} ${sq(name)} "$kind"`;
  const exec = await ssh.run(target, command, { timeoutMs: 30000, input: text });
  let reply;
  try {
    reply = JSON.parse(exec.stdout.trim());
  } catch (err) {
    throw bad('The Python check on the master did not answer properly: ' + (exec.stderr.trim() || exec.stdout.trim() || 'no output').slice(0, 300), 502);
  }
  // The master's answer is the precise one. The first look adds what Python's parser has no opinion on.
  const errors = (Array.isArray(reply.errors) ? reply.errors.map(String) : []);
  const warnings = (Array.isArray(reply.warnings) ? reply.warnings.map(String) : []);
  if (!errors.length) {
    for (const item of first.errors) if (!errors.some((known) => known.slice(0, 30) === item.slice(0, 30))) errors.push(item);
  }
  for (const item of first.warnings) if (!warnings.some((known) => known.slice(0, 30) === item.slice(0, 30))) warnings.push(item);
  return { ok: errors.length === 0, name, errors, warnings, functions: Array.isArray(reply.functions) ? reply.functions : [], python: String(reply.python || '') };
}

// Ask a minion why it did not load a beacon module. target is the minion's VM.
// Salt's own loader gives the reason: a missing library, an error in the file, or what __virtual__() said.
// Returns the reason as text, or '' when it cannot be found out.
async function why(ssh, target, value) {
  const name = checkName(value);
  const script = fs.readFileSync(WHY_SCRIPT, 'utf8');
  const command = `p=${SALT_PYTHON}; [ -x "$p" ] || exit 3; "$p" -c ${sq(script)} ${sq(name)} 2>/dev/null`;
  const exec = await ssh.run(target, command, { timeoutMs: 60000 });
  try {
    const reply = JSON.parse(exec.stdout.trim().split('\n').pop());
    if (reply.loaded === false && reply.reason) return String(reply.reason).slice(0, 600);
  } catch (err) {
    return '';
  }
  return '';
}

// The custom beacon modules on the master.
async function list(ssh, target) {
  const command = `d=${FOLDER}; [ -d "$d" ] || exit 0; for f in "$d"/*.py; do [ -f "$f" ] || continue; printf 'F\\t%s\\t%s\\t' "$f" "$(sha256sum < "$f" | cut -c1-64)"; grep -m1 '^${MARKER}' "$f" || echo; done`;
  const exec = await ssh.run(target, command, { timeoutMs: 20000 });
  if (exec.code !== 0) throw bad(exec.stderr.trim() || 'The beacon modules on the master could not be listed.', 502);
  const modules = [];
  for (const line of exec.stdout.split('\n')) {
    const [kind, file, sha, marker] = line.split('\t');
    if (kind !== 'F') continue;
    const name = nameFromPath(file);
    if (!name) continue;    // a file VRMachine would not have named this way; left alone
    const made = parseMarker(marker || '');
    modules.push({
      name, path: file, url: `salt://_beacons/${name}.py`, tag: eventTag(name), sha: /^[0-9a-f]{64}$/.test(sha || '') ? sha : '',
      recipe: made ? made.recipe : '', settings: made ? Object.keys(made.settings) : [],
    });
  }
  modules.sort((a, b) => a.name.localeCompare(b.name));
  return modules;
}

module.exports = {
  FOLDER, MAX_SOURCE, RECIPES, BUILT_IN, BUNDLED,
  isBundled, bundledSource, bundledList, fingerprint,
  checkName, modulePath, nameFromPath, eventTag, cleanSettings, renderModule, parseMarker, normalize, inspect, check, why, list,
};
