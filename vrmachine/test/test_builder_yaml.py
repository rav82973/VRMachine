#!/usr/bin/env python3
"""Checks the files the State Builder writes with the same tools Salt uses to read them.

The builder (lib/statebuilder.js) produces text. This test renders that text with Jinja2
and parses it with PyYAML, then compares the result with what was asked for.

    python3 test/test_builder_yaml.py        (needs Node.js, PyYAML and Jinja2)
"""
import json
import os
import subprocess
import sys
import unittest

try:
    import jinja2
    import yaml
except ImportError:    # pragma: no cover
    print("SKIPPED: this test needs PyYAML and Jinja2 (pip install pyyaml jinja2)")
    sys.exit(0)

HERE = os.path.dirname(os.path.abspath(__file__))
BUILDER = os.path.join(HERE, "..", "lib", "statebuilder.js")


def build(function, *arguments):
    """Call one function of statebuilder.js and return what it returns."""
    script = "const b = require(process.argv[1]); const a = JSON.parse(process.argv[2]); console.log(JSON.stringify(b[process.argv[3]](...a)));"
    proc = subprocess.run(["node", "-e", script, BUILDER, json.dumps(arguments), function], capture_output=True, text=True)
    if proc.returncode != 0:
        raise AssertionError(proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else "node failed")
    return json.loads(proc.stdout)


def filter_by(lookup, grain="os_family", merge=None, default="default", base=None):
    """What salt['grains.filter_by'] does, for a Debian minion."""
    chosen = dict(lookup.get("Debian", lookup.get(default, {})))
    if merge:
        chosen.update(merge)
    return chosen


class Loader(jinja2.BaseLoader):
    def __init__(self, files):
        self.files = files

    def get_source(self, environment, template):
        if template not in self.files:
            raise jinja2.TemplateNotFound(template)
        return self.files[template], template, lambda: True


def render(text, files=None, **context):
    env = jinja2.Environment(loader=Loader(files or {}), undefined=jinja2.StrictUndefined)
    salt = {"grains.filter_by": filter_by, "pillar.get": lambda key, default="": default}
    return env.from_string(text).render(salt=salt, grains={"os_family": "Debian"}, pillar={}, **context)


def load(text, files=None, **context):
    return yaml.safe_load(render(text, files, **context))


def arguments(state):
    """[{'name': 'x'}, {'require': [...]}] -> {'name': 'x', 'require': [...]}"""
    merged = {}
    for item in state:
        merged.update(item)
    return merged


class StateFiles(unittest.TestCase):
    def test_values_keep_their_types(self):
        text = build("renderState", {
            "id": "web_index", "fun": "file.managed",
            "args": [
                {"name": "name", "value": "/var/www/html/index.html"},
                {"name": "source", "value": "salt://web/files/index.html"},
                {"name": "mode", "value": "0644"},
                {"name": "makedirs", "value": "true", "type": "bool"},
                {"name": "backup", "value": "false"},
                {"name": "retry", "value": "3"},
                {"name": "user", "value": "root"},
                {"name": "comment", "value": "yes"},
                {"name": "when", "value": "12:30"},
                {"name": "version", "value": "1.24.0"},
                {"name": "note", "value": "it's: tricky # text"},
                {"name": "empty", "value": ""},
                {"name": "contents", "value": "line one\nline two: with colon\n  indented"},
                {"name": "pkgs", "type": "list", "value": "nginx\ncurl\n8080\n"},
                {"name": "context", "type": "yaml", "value": "port: 80\nnames:\n  - a\n  - b"},
            ],
            "requisites": [{"type": "require", "module": "pkg", "id": "web_package"}, {"type": "watch", "module": "file", "id": "/etc/nginx/nginx.conf"}],
            "unless": "test -f /tmp/skip && echo 'no'",
        })
        data = load(text)
        self.assertEqual(list(data), ["web_index"])
        args = arguments(data["web_index"]["file.managed"])
        self.assertEqual(args["name"], "/var/www/html/index.html")
        self.assertEqual(args["source"], "salt://web/files/index.html")
        self.assertEqual(args["mode"], "0644")
        self.assertIs(args["makedirs"], True)
        self.assertIs(args["backup"], False)
        self.assertEqual(args["retry"], 3)
        self.assertEqual(args["user"], "root")
        self.assertEqual(args["comment"], "yes")        # stays text, is not turned into True
        self.assertEqual(args["when"], "12:30")         # stays text, is not turned into a number
        self.assertEqual(args["version"], "1.24.0")
        self.assertEqual(args["note"], "it's: tricky # text")
        self.assertEqual(args["empty"], "")
        self.assertEqual(args["contents"], "line one\nline two: with colon\n  indented\n")
        self.assertEqual(args["pkgs"], ["nginx", "curl", 8080])
        self.assertEqual(args["context"], {"port": 80, "names": ["a", "b"]})
        self.assertEqual(args["require"], [{"pkg": "web_package"}])
        self.assertEqual(args["watch"], [{"file": "/etc/nginx/nginx.conf"}])
        self.assertEqual(args["unless"], "test -f /tmp/skip && echo 'no'")

    def test_state_without_arguments_and_path_as_id(self):
        data = load(build("renderState", {"id": "/etc/motd", "fun": "file.absent", "args": []}))
        self.assertEqual(data, {"/etc/motd": {"file.absent": []}})

    def test_map_values_reach_the_state(self):
        map_text = build("renderMap", {
            "formula": "web", "variable": "web", "families": ["Debian", "RedHat"], "default": "Debian",
            "rows": [{"key": "package", "values": {"Debian": "nginx", "RedHat": "nginx-core"}},
                     {"key": "docroot", "values": {"Debian": "/var/www/html", "RedHat": "/usr/share/nginx/html"}},
                     {"key": "quote", "values": {"Debian": "say \"hi\"", "RedHat": ""}}],
        })
        self.assertEqual(render(map_text).strip(), "")    # a map file prints nothing by itself
        added = build("addState", "# my states\n", {
            "id": "web_package", "fun": "pkg.installed", "map": {"formula": "web", "variable": "web"},
            "args": [{"name": "name", "value": "{{ web.package }}"}],
        })
        second = build("addState", added["content"], {
            "id": "web_index", "fun": "file.managed", "map": {"formula": "web", "variable": "web"},
            "args": [{"name": "name", "value": "{{ web.docroot }}/index.html"}, {"name": "contents", "value": "{{ web.quote }}"}],
            "requisites": [{"type": "require", "module": "pkg", "id": "web_package"}],
        })
        content = second["content"]
        self.assertEqual(content.count('{% from "web/map.jinja" import web with context %}'), 1)
        data = load(content, files={"web/map.jinja": map_text})
        self.assertEqual(arguments(data["web_package"]["pkg.installed"])["name"], "nginx")
        index = arguments(data["web_index"]["file.managed"])
        self.assertEqual(index["name"], "/var/www/html/index.html")
        self.assertEqual(index["contents"], 'say "hi"')
        self.assertEqual(index["require"], [{"pkg": "web_package"}])

    def test_a_map_from_another_folder_reaches_the_state(self):
        """"Use map.jinja" with a map of another formula: the import line and a value it gives."""
        map_text = build("renderMap", {
            "formula": "common", "variable": "common", "families": ["Debian"], "default": "Debian",
            "rows": [{"key": "editor", "values": {"Debian": "vim-nox"}}],
        })
        used = build("useMap", "# my states\n", {"from": "common/map.jinja", "variable": "common"})
        added = build("addState", used["content"], {
            "id": "editor", "fun": "pkg.installed", "map": {"from": "common/map.jinja", "variable": "common"},
            "args": [{"name": "name", "value": "{{ common.editor }}"}],
        })
        self.assertEqual(added["content"].count('{% from "common/map.jinja" import common with context %}'), 1)
        data = load(added["content"], files={"common/map.jinja": map_text})
        self.assertEqual(arguments(data["editor"]["pkg.installed"])["name"], "vim-nox")
        dropped = build("dropMap", used["content"], {"from": "common/map.jinja", "variable": "common"})
        self.assertEqual(dropped["content"], "# my states\n")

    def test_map_round_trip(self):
        spec = {"formula": "db", "variable": "db", "grain": "os_family", "families": ["Debian", "Suse"], "default": "Suse", "pillar": False,
                "rows": [{"key": "service", "values": {"Debian": "postgresql", "Suse": "postgresql"}}]}
        parsed = build("parseMap", build("renderMap", spec))
        self.assertEqual(parsed["variable"], "db")
        self.assertEqual(parsed["families"], ["Debian", "Suse"])
        self.assertEqual(parsed["default"], "Suse")
        self.assertIs(parsed["pillar"], False)
        self.assertEqual(parsed["rows"], spec["rows"])


class ReactorFiles(unittest.TestCase):
    def test_local_reaction(self):
        text = build("renderReactor", {"id": "apply_web", "kind": "local", "fun": "state.apply", "target": "{{ data['id'] }}",
                                        "args": [{"name": "mods", "value": "web"}, {"name": "test", "value": "true"}]})
        data = load(text, data={"id": "salt-minion"}, tag="salt/minion/salt-minion/start")
        self.assertEqual(data, {"apply_web": {"local.state.apply": [{"tgt": "salt-minion"}, {"args": [{"mods": "web"}, {"test": True}]}]}})

    def test_runner_and_grain_target(self):
        runner = load(build("renderReactor", {"id": "orchestrate", "kind": "runner", "fun": "state.orchestrate", "args": [{"name": "mods", "value": "orch.deploy"}]}), data={})
        self.assertEqual(runner, {"orchestrate": {"runner.state.orchestrate": [{"args": [{"mods": "orch.deploy"}]}]}})
        local = load(build("renderReactor", {"id": "ping_debian", "kind": "local", "fun": "test.ping", "target": "os_family:Debian", "targetType": "grain"}), data={})
        self.assertEqual(local, {"ping_debian": {"local.test.ping": [{"tgt": "os_family:Debian"}, {"tgt_type": "grain"}]}})

    def test_reactor_conf(self):
        mappings = [{"tag": "salt/minion/*/start", "files": ["/srv/reactor/minion_start.sls"]},
                    {"tag": "salt/beacon/*/inotify//etc/motd", "files": ["/srv/reactor/a.sls", "/srv/reactor/b.sls"]}]
        text = build("renderReactorConf", mappings)
        self.assertEqual(yaml.safe_load(text), {"reactor": [{"salt/minion/*/start": ["/srv/reactor/minion_start.sls"]},
                                                            {"salt/beacon/*/inotify//etc/motd": ["/srv/reactor/a.sls", "/srv/reactor/b.sls"]}]})
        self.assertEqual(build("parseReactorConf", text), {"managed": True, "mappings": mappings})
        self.assertEqual(yaml.safe_load(build("renderReactorConf", [])), {"reactor": []})


class BeaconFiles(unittest.TestCase):
    def beacon(self, spec):
        data = load(build("renderBeacon", spec))
        (state_id, body), = data.items()
        return state_id, body["beacon.present"]

    def test_service(self):
        state_id, args = self.beacon({"beacon": "service", "name": "web_service", "settings": {"services": "nginx\nssh", "interval": "30"}})
        self.assertEqual(state_id, "beacon_web_service")
        self.assertEqual(args, [{"name": "service"}, {"save": True},
                                {"services": {"nginx": {"onchangeonly": True}, "ssh": {"onchangeonly": True}}}, {"interval": 30}])

    def test_diskusage_memusage_load_inotify(self):
        _, disk = self.beacon({"beacon": "diskusage", "name": "disk_full", "settings": {"mounts": "/ 90\n/var 80%"}})
        self.assertEqual(disk[2:], [{"/": "90%"}, {"/var": "80%"}])
        _, memory = self.beacon({"beacon": "memusage", "settings": {"percent": "80"}})
        self.assertEqual(memory[2:], [{"percent": "80%"}])
        _, load_args = self.beacon({"beacon": "load", "settings": {"averages": {"1m": "0.0 2.0", "5m": "0.0 1.5", "15m": "0.1, 1.0"}}})
        self.assertEqual(load_args[2:], [{"averages": {"1m": [0.0, 2.0], "5m": [0.0, 1.5], "15m": [0.1, 1.0]}}, {"onchangeonly": True}])
        _, watch = self.beacon({"beacon": "inotify", "name": "motd", "settings": {"files": "/etc/motd", "masks": ["modify", "delete"]}})
        self.assertEqual(watch[2:], [{"files": {"/etc/motd": {"mask": ["modify", "delete"]}}}, {"disable_during_state_run": True}])

    def test_other_beacon_with_own_settings(self):
        _, args = self.beacon({"beacon": "status", "name": "status", "settings": {"raw": "- loadavg:\n    - all\n- time:\n    - all", "interval": "60"}})
        self.assertEqual(args[2:], [{"loadavg": ["all"]}, {"time": ["all"]}, {"interval": 60}])


    def test_more_arguments_keep_their_types(self):
        _, args = self.beacon({"beacon": "service", "name": "web", "settings": {"services": "nginx", "interval": "10", "extra": [
            {"name": "disable_during_state_run", "value": "True", "type": "bool"},
            {"name": "delay", "value": "30", "type": "number"},
            {"name": "label", "value": "front end: web", "type": "text"},
            {"name": "tags", "value": "web\nfront", "type": "list"},
            {"name": "limits", "value": "low: 1\nhigh: 5", "type": "yaml"}]}})
        data = arguments(args)
        self.assertIs(data["disable_during_state_run"], True)
        self.assertEqual(data["delay"], 30)
        self.assertEqual(data["label"], "front end: web")
        self.assertEqual(data["tags"], ["web", "front"])
        self.assertEqual(data["limits"], {"low": 1, "high": 5})
        self.assertEqual(data["interval"], 10)


class OrchestrationFiles(unittest.TestCase):
    def test_steps_targets_and_links(self):
        text = build("renderOrchestration", {"name": "deploy", "steps": [
            {"id": "database", "kind": "state", "target": "db*", "sls": "postgres"},
            {"id": "application", "kind": "state", "target": "web1, web2", "targetType": "list", "sls": "web app.config", "batch": "1", "relation": "require"},
            {"id": "everything", "kind": "state", "target": "os_family:Debian", "targetType": "grain", "highstate": True, "batch": "25%"},
            {"id": "restart", "kind": "function", "target": "*", "fun": "cmd.run", "args": "systemctl restart app\nrunas=root\ntimeout=30", "relation": "onchanges"},
            {"id": "wait_back", "kind": "wait", "tag": "salt/minion/*/start", "ids": "web1 web2", "timeout": "600", "relation": "require"},
            {"id": "part_two", "kind": "runner", "fun": "state.orchestrate", "args": "mods=orch.part_two", "relation": "require"},
            {"id": "warn", "kind": "function", "target": "{{ pillar['who'] }}", "fun": "cmd.run", "args": "logger \"it failed\"", "relation": "onfail"},
        ]})
        env = jinja2.Environment(undefined=jinja2.StrictUndefined)
        data = yaml.safe_load(env.from_string(text).render(pillar={"who": "web1"}))
        self.assertEqual(list(data), ["database", "application", "everything", "restart", "wait_back", "part_two", "warn"])
        self.assertEqual(data["database"], {"salt.state": [{"tgt": "db*"}, {"sls": ["postgres"]}]})
        self.assertEqual(data["application"], {"salt.state": [{"tgt": ["web1", "web2"]}, {"tgt_type": "list"}, {"sls": ["web", "app.config"]}, {"batch": 1},
                                                              {"require": [{"salt": "database"}]}]})
        self.assertEqual(data["everything"], {"salt.state": [{"tgt": "os_family:Debian"}, {"tgt_type": "grain"}, {"highstate": True}, {"batch": "25%"}]})
        self.assertEqual(data["restart"], {"salt.function": [{"name": "cmd.run"}, {"tgt": "*"}, {"arg": ["systemctl restart app"]},
                                                             {"kwarg": {"runas": "root", "timeout": 30}}, {"onchanges": [{"salt": "everything"}]}]})
        self.assertEqual(data["wait_back"], {"salt.wait_for_event": [{"name": "salt/minion/*/start"}, {"id_list": ["web1", "web2"]}, {"timeout": 600},
                                                                     {"require": [{"salt": "restart"}]}]})
        self.assertEqual(data["part_two"], {"salt.runner": [{"name": "state.orchestrate"}, {"mods": "orch.part_two"}, {"require": [{"salt": "wait_back"}]}]})
        self.assertEqual(data["warn"], {"salt.function": [{"name": "cmd.run"}, {"tgt": "web1"}, {"arg": ['logger "it failed"']}, {"onfail": [{"salt": "part_two"}]}]})


class OrchestrationNotes(unittest.TestCase):
    """Every example in the notes the model is given must itself be valid YAML after Jinja."""

    def test_examples_in_the_notes_parse(self):
        script = "const k = require(process.argv[1]); console.log(JSON.stringify(k.TOPICS.orchestration.sections.map((s) => ({id: s.id, text: s.text}))));"
        proc = subprocess.run(["node", "-e", script, os.path.join(HERE, "..", "lib", "saltknowledge.js")], capture_output=True, text=True, check=True)
        checked = 0
        for section in json.loads(proc.stdout):
            block = []
            for line in section["text"] + [""]:
                looks_like_yaml = bool(line) and (line[0].isalpha() or line[0] in " {#") and not line.startswith(("Arguments", "Here ", "It ", "A ", "An ", "The ", "Use ", "Only ", "To ", "So ", "Jinja ", "Minion ", "Put ", "Run ", "Dry ", "See ", "Pass ", "Other ", "Steps ", "Inside ", "Common ", "salt.", "event_id", "require ", "onchanges ", "onfail ", "failhard", "parallel", "tgt_type ", "batch:"))
                is_example = looks_like_yaml and (line.startswith(("  ", "{%", "#")) or line.rstrip().endswith(":"))
                if is_example:
                    block.append(line)
                    continue
                if len(block) >= 3 and any(part.strip().startswith("salt.") or part.strip().startswith("runner.") for part in block):
                    margin = min(len(part) - len(part.lstrip()) for part in block if part.strip())
                    text = "\n".join(part[margin:] for part in block)
                    env = jinja2.Environment()
                    rendered = env.from_string(text).render(pillar={"minion": "web3"}, data={"id": "web3"}, salt={"saltutil.runner": lambda *a, **k: ["web1", "web2"]})
                    parsed = yaml.safe_load(rendered)
                    self.assertIsInstance(parsed, dict, section["id"] + ": " + text[:60])
                    for step_id, body in parsed.items():
                        self.assertIsInstance(body, dict, "%s: step %s" % (section["id"], step_id))
                        for function, arguments in body.items():
                            self.assertRegex(function, r"^(salt|runner)\.[a-z_.]+$")
                            self.assertIsInstance(arguments, list, "%s: %s" % (section["id"], function))
                    checked += 1
                block = []
        self.assertGreaterEqual(checked, 8)


class ReadyMadeApps(unittest.TestCase):
    """The states behind the "Apps" list (lib/appstates.js), read the way a minion reads them."""

    APPS = os.path.join(HERE, "..", "lib", "appstates.js")

    def call(self, function, *arguments):
        script = "const b = require(process.argv[1]); const a = JSON.parse(process.argv[2]); console.log(JSON.stringify(b[process.argv[3]](...a)));"
        proc = subprocess.run(["node", "-e", script, self.APPS, json.dumps(arguments), function], capture_output=True, text=True)
        if proc.returncode != 0:
            raise AssertionError(proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else "node failed")
        return json.loads(proc.stdout)

    def test_every_app_is_valid_yaml_with_requisites_that_exist(self):
        listed = self.call("list")
        self.assertEqual([item["id"] for item in listed], ["nginx", "apache", "mysql", "postgresql", "redis", "devmachine", "nodejs", "docker"])
        for item in listed:
            made = self.call("add", "", item["id"])
            parsed = yaml.safe_load(jinja2.Environment(undefined=jinja2.StrictUndefined).from_string(made["content"]).render(grains={"id": "web1"}))
            self.assertEqual(list(parsed), item["states"], item["id"])
            for state_id, body in parsed.items():
                self.assertEqual(len(body), 1, state_id)
                (function, items), = body.items()
                self.assertIn(function, ("pkg.installed", "file.managed", "service.running"), state_id)
                args = arguments(items)
                if "pkgs" in args:      # a list of packages; the state ID serves as the name
                    self.assertEqual(function, "pkg.installed", state_id)
                    self.assertTrue(args["pkgs"] and all(isinstance(name, str) for name in args["pkgs"]), state_id)
                    self.assertNotIn("name", args, state_id)
                else:
                    self.assertIsInstance(args["name"], str, state_id)
                for kind in ("require", "watch"):
                    for link in args.get(kind, []):
                        (module, target), = link.items()
                        self.assertIn(target, parsed, "%s: %s names a state that is not there" % (state_id, kind))
                        self.assertTrue(list(parsed[target])[0].startswith(module + "."), "%s: %s: %s is not a %s state" % (state_id, kind, target, module))
                if function == "service.running":
                    self.assertIs(args["enable"], True, state_id)
                if function == "file.managed":
                    self.assertEqual(args["mode"], "0644", state_id)       # text, not the number 644
                    self.assertTrue(args["contents"].endswith("\n") and len(args["contents"]) > 20, state_id)

    def test_the_pages_and_settings_are_what_the_apps_expect(self):
        def state(app, state_id):
            made = self.call("add", "", app)
            parsed = yaml.safe_load(jinja2.Environment().from_string(made["content"]).render(grains={"id": "web1"}))
            return arguments(list(parsed[state_id].values())[0])

        page = state("nginx", "nginx_start_page")["contents"]
        self.assertIn("<h1>nginx is running on web1</h1>", page)               # the minion's own name is filled in
        self.assertTrue(page.startswith("<!doctype html>\n"))
        self.assertIn("<h1>Apache is running on web1</h1>", state("apache", "apache_start_page")["contents"])
        settings = state("mysql", "mysql_settings")
        self.assertEqual(settings["name"], "/etc/mysql/mysql.conf.d/zz-salt.cnf")
        lines = [line for line in settings["contents"].splitlines() if not line.startswith("#")]
        self.assertEqual(lines, ["[mysqld]", "max_connections = 100"])
        self.assertEqual(state("mysql", "mysql_service")["watch"], [{"file": "mysql_settings"}])

    def test_the_developer_machine_reads_as_three_package_lists_and_a_file(self):
        made = self.call("add", "", "devmachine")
        parsed = yaml.safe_load(jinja2.Environment(undefined=jinja2.StrictUndefined).from_string(made["content"]).render(grains={"id": "dev1"}))
        self.assertEqual(list(parsed), ["devmachine_tools", "devmachine_build", "devmachine_python", "devmachine_git_defaults"])
        python = arguments(parsed["devmachine_python"]["pkg.installed"])["pkgs"]
        self.assertEqual(python, ["python3", "python3-pip", "python3-venv", "python3-dev", "python-is-python3", "pipx"])
        self.assertIn("build-essential", arguments(parsed["devmachine_build"]["pkg.installed"])["pkgs"])
        git = arguments(parsed["devmachine_git_defaults"]["file.managed"])
        self.assertIs(git["replace"], False)
        self.assertEqual(git["contents"], "[init]\n    defaultBranch = main\n")
        self.assertEqual(git["require"], [{"pkg": "devmachine_tools"}])

    def test_two_apps_in_one_file_still_parse(self):
        text = self.call("add", self.call("add", "# my states\n", "nginx")["content"], "mysql")["content"]
        parsed = yaml.safe_load(jinja2.Environment().from_string(text).render(grains={"id": "web1"}))
        self.assertEqual(list(parsed), ["nginx_package", "nginx_start_page", "nginx_service", "mysql_package", "mysql_settings", "mysql_service"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
