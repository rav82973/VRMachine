'use strict';
// What the local language model is taught beyond the state library: written notes on
// one subject at a time. The model is not retrained. The notes that fit a request are put
// in front of it with that request, and the same notes can be read in the page.
//
// The orchestration notes were checked against the Salt 3008 source
// (salt/states/saltmod.py, salt/runners/state.py, salt/modules/saltutil.py).
// The notes on beacon modules were checked against the Salt 3008 source (salt/beacons/__init__.py,
// salt/modules/beacons.py, salt/modules/saltutil.py, salt/loader/lazy.py) and against a running
// Salt 3008.6 master and minion.

const ORCHESTRATION = [
  {
    id: 'what', title: 'What orchestration is', core: true,
    words: ['why', 'difference', 'highstate', 'overview', 'purpose', 'introduction', 'basics', 'meaning', 'versus'],
    text: [
      'A normal state run happens on one minion, and that minion knows nothing about the others.',
      'Orchestration is a state run that happens on the MASTER. It tells minions what to do, in an order you set: first the database server, then the web servers, then the load balancer.',
      'An orchestration file is an ordinary SLS file under /srv/salt. By habit it lives in /srv/salt/orch/, so /srv/salt/orch/deploy.sls is called "orch.deploy".',
      'Inside it you use the salt.* state functions. Each one is a step: salt.state (apply states on minions), salt.function (run one function on minions), salt.runner and salt.wheel (run something on the master), salt.wait_for_event (wait until minions report back).',
      'Use highstate or state.apply when every minion can be set up on its own. Use orchestration when the order between machines matters, or when a step on one machine depends on the result on another.',
    ],
  },
  {
    id: 'run', title: 'Running, testing and passing data', core: true,
    words: ['run', 'start', 'command', 'salt-run', 'test', 'dry', 'pillar', 'pass', 'data', 'show', 'check', 'cli', 'saltenv'],
    text: [
      'Run it on the master with the orchestrate runner:   salt-run state.orchestrate orch.deploy      (state.orch is the short name)',
      'Dry run:   salt-run state.orchestrate orch.deploy test=True      salt.state steps run on the minions in test mode; salt.function, salt.runner and salt.wheel steps only report that they would run.',
      'See the steps without running anything (finds YAML and Jinja mistakes):   salt-run state.orchestrate_show_sls orch.deploy',
      'Pass data in:   salt-run state.orchestrate orch.deploy pillar=\'{"version": "1.4"}\'      and read it in the file as {{ pillar[\'version\'] }} or {{ salt[\'pillar.get\'](\'version\', \'1.0\') }}.',
      'Other arguments of the runner: saltenv (default base), pillarenv, exclude.',
      'The command ends with a non-zero exit code when a step failed. The run is a job on the master: its events have the tags salt/run/<jid>/new and salt/run/<jid>/ret, and salt-run jobs.lookup_jid <jid> shows the result again.',
    ],
  },
  {
    id: 'state', title: 'salt.state: apply states on minions', core: true,
    words: ['salt.state', 'apply', 'sls', 'highstate', 'states', 'top', 'batch', 'rolling', 'expect_minions', 'fail_minions', 'allow_fail', 'queue', 'concurrent', 'subset'],
    text: [
      'web_servers:',
      '  salt.state:',
      '    - tgt: \'web*\'',
      '    - sls:',
      '      - nginx',
      '      - app',
      'Arguments:',
      '  tgt            which minions (required). tgt_type says how to read it; the default is glob.',
      '  sls            one state name or a list.   highstate: True   runs the minion\'s highstate instead.   top: <file>   runs that top file.',
      '  test           True or False, passed to the state run. Left out, a test=True on the command line is used.',
      '  pillar         a dictionary handed to the state run on the minions.     saltenv, pillarenv   which environment.',
      '  expect_minions default True: the step fails when a targeted minion does not answer.',
      '  fail_minions   a list of minions that are allowed to fail.     allow_fail   how many minions may fail before the step counts as failed.',
      '  batch          run on a few minions at a time, for example 1 or \'25%\' (a rolling change).     subset   use only this many of the targeted minions, picked at random.',
      '  queue          True: wait when another state run is busy on the minion, instead of failing.     concurrent   True lets state runs overlap; only safe when they cannot touch the same things.',
      '  timeout        seconds to wait for the minions.     failhard   stop on the first failing state.',
      'The "name" of a salt.state step is only a label; the ID is used when it is left out.',
    ],
  },
  {
    id: 'function', title: 'salt.function: run one function on minions', core: true,
    words: ['salt.function', 'function', 'cmd.run', 'command', 'restart', 'service', 'arg', 'kwarg', 'reboot', 'execute', 'fail_function'],
    text: [
      'restart_app:',
      '  salt.function:',
      '    - name: service.restart',
      '    - tgt: \'web*\'',
      '    - arg:',
      '      - myapp',
      'Here "name" is the function to run, so always write it. Arguments:',
      '  tgt, tgt_type   which minions, as for salt.state.',
      '  arg             a LIST of positional arguments.     kwarg   a DICTIONARY of named arguments, for example   - kwarg: {cmd: \'uptime\', runas: \'www-data\'}',
      '  expect_minions  default False here.     fail_minions   minions that may fail.     fail_function   a function that judges each minion\'s return as True or False.',
      '  timeout, batch, subset   as for salt.state.',
      'A minion counts as failed when the function returns a non-zero exit code or False. With test=True the step only reports that it would run.',
    ],
  },
  {
    id: 'master', title: 'salt.runner and salt.wheel: work on the master', core: true,
    words: ['salt.runner', 'salt.wheel', 'runner', 'wheel', 'master', 'key', 'accept', 'nested', 'another', 'parallel', 'parallel_runners', 'manage.up', 'http'],
    text: [
      'salt.runner runs a runner on the master. "name" is the runner; its arguments follow as more list items:',
      '  run_part_two:',
      '    salt.runner:',
      '      - name: state.orchestrate',
      '      - mods: orch.part_two            # this is how one orchestration starts another',
      'Arguments can also be given as   - arg: [..]   and   - kwarg: {..}.   Other useful runners: manage.up (which minions answer), cache.clear_all, http.query.',
      'salt.wheel manages keys and master settings:',
      '  accept_new_minion:',
      '    salt.wheel:',
      '      - name: key.accept',
      '      - match: web3',
      'salt.parallel_runners starts several runners at the same time, each in its own thread:',
      '  both_halves:',
      '    salt.parallel_runners:',
      '      - runners:',
      '          first:',
      '            - name: state.orchestrate',
      '            - kwarg:',
      '                mods: orch.site_a',
      '          second:',
      '            - name: state.orchestrate',
      '            - kwarg:',
      '                mods: orch.site_b',
      'Only run things in parallel that touch different minions.',
    ],
  },
  {
    id: 'wait', title: 'salt.wait_for_event: wait for minions to report',
    words: ['wait', 'wait_for_event', 'event', 'reboot', 'start', 'reconnect', 'timeout', 'id_list', 'until'],
    text: [
      'wait_for_restart:',
      '  salt.wait_for_event:',
      '    - name: salt/minion/*/start',
      '    - id_list:',
      '      - web1',
      '      - web2',
      '    - timeout: 600',
      '    - require:',
      '      - salt: reboot_web',
      'It blocks until every ID in id_list has appeared in an event whose tag matches "name" (* matches anything), or fails after "timeout" seconds (default 300).',
      'event_id (default id) is the key in the event data that holds the ID. The typical use is after a reboot: salt/minion/<id>/start is sent when a minion has reconnected.',
    ],
  },
  {
    id: 'order', title: 'Order, requisites and stopping on failure', core: true,
    words: ['order', 'require', 'requisite', 'onfail', 'onchanges', 'watch', 'sequence', 'after', 'before', 'failhard', 'fail', 'stop', 'depends', 'parallel', 'step'],
    text: [
      'Steps run from top to bottom, one after the other.',
      'A step that fails does NOT stop the steps below it, unless they depend on it. Say so with a requisite. Every orchestration step belongs to the "salt" module, so a requisite is written   - salt: <ID of the other step>:',
      '  app:',
      '    salt.state:',
      '      - tgt: \'app*\'',
      '      - sls: app',
      '      - require:',
      '        - salt: database',
      'require      run only after that step succeeded.',
      'onchanges    run only when that step changed something.',
      'onfail       run only when that step failed; use it for a rollback or a warning.',
      'failhard: True   on a step stops the whole run when that step fails.',
      'parallel: True   on a step starts it and moves on to the next step without waiting for it to finish.',
    ],
  },
  {
    id: 'target', title: 'Choosing minions',
    words: ['target', 'tgt', 'tgt_type', 'glob', 'grain', 'list', 'compound', 'nodegroup', 'minions', 'which', 'select', 'pillar'],
    text: [
      'tgt_type decides how tgt is read:',
      '  glob (default)   \'web*\'  \'*\'  \'web1\'            list   [web1, web2]  or  \'web1,web2\'',
      '  grain            \'os_family:Debian\'               pillar \'role:web\'',
      '  compound         \'G@os_family:Debian and web*\'    nodegroup   a group named in the master configuration      pcre   a regular expression',
      'Put quotes around a target that starts with * or contains a colon and a space.',
      'batch: 1 goes through the minions one at a time; batch: \'25%\' a quarter at a time. subset: 2 picks two of them at random.',
    ],
  },
  {
    id: 'jinja', title: 'Jinja and data in an orchestration file',
    words: ['jinja', 'loop', 'for', 'grains', 'pillar', 'template', 'variable', 'data', 'render', 'each', 'saltutil.runner', 'mine'],
    text: [
      'The file is rendered once, on the master, before the first step runs.',
      'So "grains" are the master\'s own grains, not a minion\'s, and "pillar" is the master\'s pillar plus whatever was passed with pillar=... on the command line.',
      'Jinja cannot see what an earlier step returned, because all Jinja is finished before any step starts. Use requisites for "do this after that", and a nested orchestration (salt.runner with state.orchestrate) when later steps need fresh facts.',
      'To loop over minions, ask a runner while the file is rendered:',
      '  {% for minion in salt[\'saltutil.runner\'](\'manage.up\') %}',
      '  update_{{ minion }}:',
      '    salt.state:',
      '      - tgt: {{ minion }}',
      '      - sls: app',
      '  {% endfor %}',
      'Minion grains are available from the master\'s cache:   salt[\'saltutil.runner\'](\'cache.grains\', tgt=\'web*\')',
    ],
  },
  {
    id: 'failure', title: 'What counts as a failure, and reading the result',
    words: ['fail', 'failure', 'error', 'result', 'retcode', 'exit', 'output', 'return', 'debug', 'wrong', 'respond', 'answer', 'timeout', 'happens', 'broken', 'pause', 'kill'],
    text: [
      'A salt.state step fails when a targeted minion does not answer (expect_minions), or when a state on any minion fails. Minions listed in fail_minions, or up to allow_fail of them, may fail without failing the step.',
      'A salt.function step fails when a minion returns a non-zero exit code or False.',
      'salt.runner and salt.wheel fail when the function raises an error or returns one.',
      'The result lists every step with result (True, False, or None in a dry run), a comment, and what changed. For salt.state the changes hold the full state result of each minion.',
      'Common causes: the target matches no minion; a minion is switched off; "The function state.apply is running" (another state run is busy; use queue: True); the wait for an answer was too short (raise timeout).',
      'A long run can be controlled from another terminal:   salt-run state.pause <jid>    salt-run state.resume <jid>    salt-run state.soft_kill <jid>   (stops after the step that is running).',
    ],
  },
  {
    id: 'reactor', title: 'Starting an orchestration from an event',
    words: ['reactor', 'trigger', 'automatic', 'automatically', 'beacon', 'react', 'arrives'],
    text: [
      'A reactor file can start an orchestration when an event arrives. Keep the reactor file short and put the real work in the orchestration:',
      '  start_deploy:',
      '    runner.state.orchestrate:',
      '      - args:',
      '        - mods: orch.deploy',
      '        - pillar:',
      '            minion: {{ data[\'id\'] }}',
      'The orchestration reads the value as {{ pillar[\'minion\'] }}.',
      'The event tag is connected to the reactor file in /etc/salt/master.d/reactor.conf, and salt-master must be restarted after that file changes.',
    ],
  },
  {
    id: 'patterns', title: 'Worked examples',
    words: ['example', 'examples', 'pattern', 'deploy', 'rolling', 'database', 'bootstrap', 'new', 'upgrade', 'sample', 'show'],
    text: [
      '# Database first, then the application, then tell someone.',
      'database:',
      '  salt.state:',
      '    - tgt: \'db*\'',
      '    - sls: postgres',
      'application:',
      '  salt.state:',
      '    - tgt: \'app*\'',
      '    - sls: app',
      '    - batch: 1                 # one server at a time',
      '    - require:',
      '      - salt: database',
      'announce:',
      '  salt.function:',
      '    - name: cmd.run',
      '    - tgt: \'app*\'',
      '    - arg:',
      '      - logger "deploy finished"',
      '    - require:',
      '      - salt: application',
      'rollback_notice:',
      '  salt.function:',
      '    - name: cmd.run',
      '    - tgt: \'app*\'',
      '    - arg:',
      '      - logger "deploy FAILED"',
      '    - onfail:',
      '      - salt: application',
      '',
      '# Bring a new minion into service: accept its key, wait until it has connected, set it up.',
      'accept_key:',
      '  salt.wheel:',
      '    - name: key.accept',
      '    - match: {{ pillar[\'minion\'] }}',
      'wait_until_up:',
      '  salt.wait_for_event:',
      '    - name: salt/minion/*/start',
      '    - id_list:',
      '      - {{ pillar[\'minion\'] }}',
      '    - require:',
      '      - salt: accept_key',
      'first_setup:',
      '  salt.state:',
      '    - tgt: {{ pillar[\'minion\'] }}',
      '    - highstate: True',
      '    - require:',
      '      - salt: wait_until_up',
    ],
  },
  {
    id: 'pitfalls', title: 'Mistakes that are easy to make', core: true,
    words: ['mistake', 'mistakes', 'pitfall', 'wrong', 'common', 'problem', 'tips', 'careful', 'gotcha'],
    text: [
      '- Writing a requisite as "- state: x" or "- pkg: x". In an orchestration file it is always "- salt: <ID>".',
      '- Leaving out tgt on salt.state or salt.function. Leaving out "- name:" on salt.function.',
      '- Using plain state functions (pkg.installed, file.managed) in an orchestration file. They would run on the master itself. Put them in a normal state file and call that with salt.state.',
      '- Expecting later steps to be skipped after a failure without a require between them.',
      '- Expecting minion grains or earlier results inside Jinja. The file is rendered on the master before anything runs.',
      '- Giving salt.function its arguments as a dictionary under arg. arg is a list; kwarg is the dictionary.',
      '- Running it with "salt" instead of "salt-run". Orchestration is a runner: salt-run state.orchestrate orch.<name>.',
    ],
  },
];

const BEACONS = [
  {
    id: 'what', title: 'What a beacon is, and when to write your own', core: true,
    words: ['difference', 'overview', 'purpose', 'introduction', 'basics', 'meaning', 'custom', 'own', 'builtin'],
    text: [
      'A beacon is a small check that runs on a minion, over and over. When it finds something worth telling, it sends an event to the master. A reactor on the master can act on that event.',
      'Salt comes with beacons for common things: service (a service starts or stops), diskusage, memusage, load, inotify (a file changes), ps, log, status, network_info and more. Use one of those when it fits.',
      'Write your own when none fits: a command of yours fails, a number your application prints goes past a limit, a port stops answering, a file of a certain kind turns up.',
      'A beacon of your own is one Python file, a "beacon module". Salt needs two things from it: a function beacon(config) that returns what to report, and, to check the settings, a function validate(config).',
    ],
  },
  {
    id: 'files', title: 'Where the module lives and how minions get it', core: true,
    words: ['where', 'folder', 'directory', 'path', '_beacons', 'sync', 'sync_beacons', 'saltutil', 'register', 'copy', 'distribute', 'cache', 'extmods', 'remove', 'delete', 'list_available'],
    text: [
      'On the master the file goes into the _beacons folder of the state tree:   /srv/salt/_beacons/site_down.py      (salt://_beacons/site_down.py)',
      'The file name is the name of the beacon: site_down.py is the beacon "site_down".',
      'Minions fetch it with:   salt \'*\' saltutil.sync_beacons      The answer lists what was copied, for example ["beacons.site_down"], or [] when the minion already had this version. The minion then reloads its beacons.',
      'saltutil.sync_all does the same for every kind of custom module. On the minion the copy lives in /var/cache/salt/minion/extmods/beacons/.',
      'The master remembers its list of files for 20 seconds (fileserver_list_cache_time). A sync right after saving a new file can miss it. Clear the list first:   salt-run fileserver.clear_file_list_cache',
      'Check that a minion has it:   salt \'*\' beacons.list_available      The name must be in the list.',
      'A state can fetch the module too, so a new minion gets it when the beacon is switched on:',
      '  fetch_beacons:',
      '    saltutil.sync_beacons:',
      '      - saltenv: base',
      'Delete the file on the master and sync again, and it is removed from the minions.',
    ],
  },
  {
    id: 'functions', title: 'The functions Salt looks for in the module', core: true,
    words: ['function', 'functions', 'validate', '__virtual__', '__virtualname__', 'virtual', 'close', 'skeleton', 'structure', 'write', 'python', 'def', 'return'],
    text: [
      '__virtualname__ = "site_down"      the name of the beacon. Keep it the same as the file name.',
      'def __virtual__():      return __virtualname__ to offer the beacon. Return (False, "reason") to switch it off on this minion, for example when a library is missing.',
      'def validate(config):      called before the beacon is used. Return two values: True or False, and a message. Without it Salt accepts any settings and writes a warning to the minion log.',
      'def beacon(config):      called at every check. Return a list of dictionaries. Each dictionary becomes one event. Return [] when there is nothing to report.',
      'def close(config):      optional. Called when the beacons are reloaded, to release what the module holds open.',
      'A module without a beacon() function is not a beacon: it will not show up in beacons.list_available.',
      'Only import what Salt\'s own Python has. The standard library is always there. Put an import that may be missing inside try/except and let __virtual__() return False when it is.',
    ],
  },
  {
    id: 'config', title: 'How the settings arrive', core: true,
    words: ['config', 'settings', 'configuration', 'arguments', 'options', 'list', 'dictionary', 'dict', 'interval', 'enabled', 'run_once', 'beacon_module', 'disable_during_state_run', 'defaults'],
    text: [
      'config is a LIST of one-key dictionaries, in the order they were written:   [{"path": "/etc/hosts"}, {"interval": 30}]',
      'Merge them into one dictionary first:',
      '    settings = {}',
      '    for item in config:',
      '        if isinstance(item, dict):',
      '            settings.update(item)',
      'Salt reads some settings itself, and validate() must let them pass: interval (seconds between checks), enabled, run_once (send once, then switch off), disable_during_state_run, beacon_module (run this module under another name, so one module can be switched on twice with different settings).',
      'When beacon() is called, Salt has added one more item, {"_beacon_name": "<name>"}, and has taken interval out.',
      'Values keep the type YAML gave them: 30 is a number, "30" is text, True is a boolean. Check the types in validate().',
    ],
  },
  {
    id: 'events', title: 'The events a beacon sends',
    words: ['event', 'events', 'tag', 'tags', 'data', 'bus', 'payload', 'fire', 'send', 'report', '_stamp'],
    text: [
      'Every dictionary that beacon() returns becomes one event on the master. Its tag is',
      '    salt/beacon/<minion id>/<beacon name>/',
      'and when the dictionary has a "tag" key, that value is taken out and added to the end:   {"tag": "failed", "code": 3}   ->   salt/beacon/web1/site_down/failed',
      'The rest of the dictionary is the event\'s data. Salt adds "id" (the minion) and "_stamp" (the time):   {"code": 3, "id": "web1", "_stamp": "2026-12-05T21:31:18.500281+00:00"}',
      'Keep the data small and plain: text, numbers, booleans, short lists.',
      'Watch the events on the master:   salt-run state.event pretty=True      (the Event bus in VRMachine shows the same).',
      'If beacon() raises an exception, the minion log says "Unable to start <name> beacon" and nothing of yours is sent for that check.',
    ],
  },
  {
    id: 'timing', title: 'How often it runs, and why it must be quick', core: true,
    words: ['interval', 'often', 'frequency', 'second', 'seconds', 'slow', 'fast', 'quick', 'block', 'blocks', 'hang', 'sleep', 'timeout', 'loop', 'loop_interval', 'performance'],
    text: [
      'The minion runs its beacons in its own main loop, once per second (loop_interval), unless the beacon has an interval:   - interval: 30   means every 30 seconds.',
      'Give every beacon of your own an interval. Once per second is rarely needed, and it floods the event bus when the beacon reports every time.',
      'beacon() runs INSIDE the minion. While it runs, the minion does nothing else. So: no time.sleep(), no endless loop, no waiting on the network without a timeout, no command without a timeout.',
      'Running a command: use subprocess with a timeout of a few seconds, and stop the command when the time is up.',
    ],
  },
  {
    id: 'memory', title: 'Remembering between checks, and reporting only a change',
    words: ['remember', 'state', 'previous', 'last', 'change', 'changes', 'changed', 'onchangeonly', 'once', 'repeat', 'duplicate', 'flood', 'variable', 'global'],
    text: [
      'A beacon that reports at every check floods the master. Most beacons should report only when something CHANGES.',
      'Keep what the last check found in a variable of the module, and compare:',
      '    _last = {}',
      '    def beacon(config):',
      '        now = os.path.exists("/tmp/flag")',
      '        before = _last.get("flag")',
      '        _last["flag"] = now',
      '        if now == before or before is None:',
      '            return []',
      '        return [{"tag": "appeared" if now else "gone"}]',
      'The variable lives as long as the minion keeps the module loaded. It starts empty again when the minion restarts and when the beacons are reloaded (after a sync, or when a beacon is added or changed). Decide what the first check should do: usually remember and stay quiet, or report only trouble.',
      'Built-in beacons call this setting onchangeonly. Offer the same name in your own.',
    ],
  },
  {
    id: 'helpers', title: 'What Salt hands to the module',
    words: ['__salt__', '__grains__', '__opts__', 'grains', 'execution', 'cmd.run', 'log', 'logging', 'logger', 'dunder', 'helpers'],
    text: [
      'Inside the module these names exist without importing anything:',
      '  __salt__      the execution functions:   __salt__["cmd.run_all"]("uptime")   or   __salt__["service.status"]("nginx")',
      '  __grains__    facts about the minion:   __grains__["os_family"]',
      '  __opts__      the minion\'s configuration:   __opts__["id"]',
      'They exist only when Salt has loaded the file. A module that uses plain Python (os, subprocess, socket) can also be tried on its own.',
      'Write to the minion log with the logging module:   log = logging.getLogger(__name__)   then   log.warning("...")   Do not print.',
    ],
  },
  {
    id: 'enable', title: 'Switching the beacon on', core: true,
    words: ['enable', 'switch', 'activate', 'configure', 'present', 'beacon.present', 'beacons.add', 'beacons.list', 'beacons.delete', 'save', 'beacons.conf', 'pillar', 'state', 'disable', 'absent'],
    text: [
      'Having the module is not enough: a beacon runs only when it is switched on with settings. The usual way is a state:',
      '  beacon_site_down:',
      '    beacon.present:',
      '      - name: site_down',
      '      - save: True',
      '      - interval: 30',
      '      - command: systemctl is-active --quiet nginx',
      'name is the beacon. save: True writes it to /etc/salt/minion.d/beacons.conf so it survives a restart. Every other item is a setting for the module.',
      'Give at least one setting; the interval is enough. In Salt 3008 a beacon.present with no settings at all waits a minute and then fails.',
      'The module must be on the minion first (beacons.list_available), or the state answers: Beacon "site_down" is not available.',
      'By hand:   salt web1 beacons.add site_down \'[{"interval": 30}]\'      salt web1 beacons.list      salt web1 beacons.delete site_down      salt web1 beacons.save',
      'beacon.absent removes it in a state. beacons.disable_beacon and beacons.enable_beacon pause and resume one beacon.',
      'Beacons can also be written under "beacons:" in the minion\'s configuration or in pillar, in the same list form.',
    ],
  },
  {
    id: 'reactor', title: 'Reacting to the beacon on the master',
    words: ['reactor', 'react', 'reaction', 'respond', 'response', 'master', 'reactor.conf', 'orchestrate', 'restart', 'action', 'handle'],
    text: [
      'On the master, /etc/salt/master.d/reactor.conf maps event tags to reactor files. * matches anything:',
      '  reactor:',
      '    - \'salt/beacon/*/site_down/failed\':',
      '      - /srv/reactor/restart_site.sls',
      'salt-master must be restarted after this file changes.',
      'The reactor file says what to do. "data" is the event: data[\'id\'] is the minion that sent it, and the keys your beacon returned are there too (data[\'code\']).',
      '  restart_site:',
      '    local.service.restart:',
      '      - tgt: {{ data[\'id\'] }}',
      '      - args:',
      '        - name: nginx',
      'Map the exact tag you want to react to (.../failed), or the whole beacon (salt/beacon/*/site_down/*) and look at the tag inside the file: {% if tag.endswith(\'/failed\') %}.',
      'Reactions run for EVERY matching event. A beacon that reports at every check starts the reaction at every check, so let the beacon report changes only.',
    ],
  },
  {
    id: 'example', title: 'A complete small module',
    words: ['example', 'sample', 'complete', 'full', 'template', 'show', 'code'],
    text: [
      '"""Reports when the file /etc/nologin appears and when it is gone again."""',
      'import logging',
      'import os',
      '',
      'log = logging.getLogger(__name__)',
      '__virtualname__ = "nologin"',
      'DEFAULTS = {"path": "/etc/nologin"}',
      '_last = {}',
      '',
      'def __virtual__():',
      '    return __virtualname__',
      '',
      'def _settings(config):',
      '    merged = dict(DEFAULTS)',
      '    for item in config:',
      '        if isinstance(item, dict):',
      '            merged.update(item)',
      '    return merged',
      '',
      'def validate(config):',
      '    if not isinstance(config, list):',
      '        return False, "The settings of the nologin beacon must be a list."',
      '    if not str(_settings(config)["path"]).startswith("/"):',
      '        return False, "path must start with /."',
      '    return True, "Valid beacon configuration"',
      '',
      'def beacon(config):',
      '    path = _settings(config)["path"]',
      '    there = os.path.exists(path)',
      '    before = _last.get(path)',
      '    _last[path] = there',
      '    if before is None or there == before:',
      '        return []',
      '    return [{"tag": "appeared" if there else "gone", "path": path}]',
    ],
  },
  {
    id: 'debug', title: 'When it does not work',
    words: ['debug', 'error', 'errors', 'fail', 'fails', 'broken', 'wrong', 'missing', 'available', 'list_available', 'beacons.list_available', 'load', 'loaded', 'nothing', 'log', 'troubleshoot', 'problem', 'why', 'invalid', 'work', 'working'],
    text: [
      'Not in beacons.list_available: the minion has no such file (sync again; clear the master\'s file list first), or it could not load it. The reasons: a syntax error or an error at the top of the file (the minion log, /var/log/salt/minion, says "Failed to import beacons <name>"), a library that is not there (logged only at debug level), __virtual__() returned False, or there is no beacon() function.',
      'In the list but no events: is it switched on (beacons.list)? Is the interval long? Does beacon() return [] because nothing changed? Did validate() refuse the settings (the log says "Beacon <name> configuration invalid, not running")? Did beacon() raise an exception (the log says "Unable to start <name> beacon")?',
      'After changing the module, sync again. The minion reloads its beacons, and what the module remembered is forgotten.',
      'Try the logic outside Salt first when it uses plain Python: import the file, call validate([...]) and beacon([...]) with a list of one-key dictionaries, and look at what comes back.',
      'Events arrive but nothing reacts: compare the tag on the event bus with the tag in reactor.conf letter by letter, and restart salt-master after changing reactor.conf.',
    ],
  },
  {
    id: 'pitfalls', title: 'Mistakes that are easy to make', core: true,
    words: ['mistake', 'mistakes', 'pitfall', 'wrong', 'common', 'problem', 'tips', 'careful', 'gotcha', 'avoid'],
    text: [
      '- Treating config as a dictionary. It is a list of one-key dictionaries; merge it first.',
      '- Returning one dictionary, a string or None from beacon(). It must return a list (an empty one is fine).',
      '- Returning a single value from validate(). It returns two: True or False, and a message.',
      '- Refusing "interval" or "enabled" in validate(). Those are Salt\'s own settings and are part of the list it checks.',
      '- No interval, so the check runs every second and reports every second.',
      '- Sleeping or waiting inside beacon(). The whole minion waits with it.',
      '- A different name in __virtualname__ than the file name. Salt then knows the beacon by the name in the file, and the state that names the file finds nothing.',
      '- Saving the file and syncing in the same second. The master\'s file list may be up to 20 seconds old.',
      '- Forgetting that the module runs as root on every minion it is synced to. Read code before you register it.',
    ],
  },
];

const TOPICS = {
  orchestration: {
    title: 'Orchestration',
    about: 'How the master coordinates work across several minions: the orchestrate runner and the salt.* state functions.',
    sections: ORCHESTRATION,
    trigger: /orchestrat|salt\.(state|function|runner|wheel|wait_for_event|parallel_runners)|state\.orch|salt-run|across (the |all |several )?minions|one at a time|one after (the |an)?other|rolling (update|upgrade|restart|change|deploy)/i,
    // The sections a draft cannot do without, most important first.
    drafting: ['state', 'function', 'order', 'pitfalls'],
    later: ['master', 'run'],
  },
  beacons: {
    title: 'Beacon modules of your own',
    about: 'How to write a custom beacon in Python, get it to the minions, switch it on and react to its events.',
    sections: BEACONS,
    trigger: /beacon|sync_beacons|validate\(config\)/i,
    // Words every question on this subject holds; they say nothing about which part is meant.
    ignore: ['beacon', 'beacons', 'salt', 'module', 'minion'],
    drafting: ['functions', 'config', 'timing', 'memory', 'pitfalls'],
    later: ['events', 'helpers'],
  },
};

function topicList() {
  return Object.entries(TOPICS).map(([id, topic]) => ({
    id, title: topic.title, about: topic.about,
    sections: topic.sections.map((section) => ({ id: section.id, title: section.title })),
  }));
}

function sectionText(section) {
  return `## ${section.title}\n${section.text.join('\n')}`;
}

// The whole of one topic, for reading in the page.
function fullText(topicId) {
  const topic = TOPICS[topicId];
  return topic ? topic.sections.map(sectionText).join('\n\n') : '';
}

// Does this request concern the topic?
function concerns(topicId, text) {
  const topic = TOPICS[topicId];
  return !!topic && topic.trigger.test(String(text || ''));
}

// The sections that fit a request, limited to about maxChars characters (and maxSections sections).
// forDraft: the sections every draft needs come first, then the ones the request asks about,
// then the rest of the basics while there is room.
// Returns { titles: [...], text }.
function select(topicId, text, options) {
  const topic = TOPICS[topicId];
  if (!topic) return { titles: [], text: '' };
  const settings = Object.assign({ forDraft: false, maxChars: 6000, maxSections: 99 }, options);
  const words = new Set(String(text || '').toLowerCase().match(/[a-z][a-z0-9_.]{2,}/g) || []);
  for (const word of topic.ignore || []) words.delete(word);
  const scored = topic.sections.map((section, index) => {
    let score = 0;
    for (const key of section.words) {
      // "fails" and "failed" count for "fail"; "rebooting" for "reboot".
      const hit = [...words].some((word) => word === key || (word.length >= 4 && key.length >= 4 && (word.startsWith(key) || key.startsWith(word))));
      if (hit) score += key.includes('.') ? 4 : 2;
    }
    for (const word of words) if (word.length > 5 && section.title.toLowerCase().includes(word)) score += 1;
    return { section, index, score };
  });
  const byId = (id) => scored.find((item) => item.section.id === id);
  const wanted = scored.filter((item) => item.score > 1).sort((a, b) => b.score - a.score || a.index - b.index);
  let ordered;
  if (settings.forDraft) ordered = topic.drafting.map(byId).concat(wanted, topic.later.map(byId));
  else ordered = wanted.length ? wanted : scored.filter((item) => item.section.core);
  const chosen = [];
  let size = 0;
  for (const item of ordered) {
    if (!item || chosen.includes(item) || chosen.length >= settings.maxSections) continue;
    const block = sectionText(item.section);
    if (chosen.length && size + block.length > settings.maxChars) continue;
    chosen.push(item);
    size += block.length;
  }
  chosen.sort((a, b) => a.index - b.index);
  return { titles: chosen.map((item) => item.section.title), text: chosen.map((item) => sectionText(item.section)).join('\n\n') };
}

module.exports = { TOPICS, topicList, fullText, concerns, select };
