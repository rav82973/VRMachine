#!/usr/bin/env python3
"""Runs the custom beacon modules that the State Builder writes.

lib/beaconmodule.js produces Python source. This test loads that source as a module and
calls validate() and beacon() the way a Salt minion does: with the settings as a list of
one-key dictionaries, once per check.

    python3 test/test_beacon_modules.py        (needs Node.js)
"""
import importlib.util
import json
import logging
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, "..", "lib", "beaconmodule.js")
CHECK = os.path.join(HERE, "..", "scripts", "beacon-check.py")
WORK = tempfile.mkdtemp(prefix="vrm-beacons-")
logging.disable(logging.CRITICAL)    # the modules log a line when a check cannot be made; not wanted in the test output


def build(function, *arguments):
    """Call one function of beaconmodule.js and return what it returns."""
    script = "const b = require(process.argv[1]); const a = JSON.parse(process.argv[2]); console.log(JSON.stringify(b[process.argv[3]](...a)));"
    proc = subprocess.run(["node", "-e", script, LIB, json.dumps(arguments), function], capture_output=True, text=True)
    if proc.returncode != 0:
        raise AssertionError(proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else "node failed")
    return json.loads(proc.stdout)


def load(name, recipe, settings):
    """Write the module to a file and import it, as the Salt loader would."""
    source = build("renderModule", {"name": name, "recipe": recipe, "settings": settings})
    path = os.path.join(WORK, name + ".py")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(source)
    spec = importlib.util.spec_from_file_location("vrm_beacon_" + name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, source


def check(name, source):
    """Run scripts/beacon-check.py the way VRMachine runs it on the master."""
    with open(CHECK, encoding="utf-8") as handle:
        script = handle.read()
    proc = subprocess.run([sys.executable, "-c", script, name, "system"], input=source, capture_output=True, text=True)
    return json.loads(proc.stdout)


def as_salt(**settings):
    """Settings the way Salt hands them to beacon(): one-key dictionaries, plus its own marker."""
    return [{key: value} for key, value in settings.items()] + [{"_beacon_name": "x"}]


class FileRecipe(unittest.TestCase):
    def test_created_changed_deleted(self):
        path = os.path.join(WORK, "watched.txt")
        module, source = load("file_watch", "file", {"path": path})
        self.assertEqual(module.__virtual__(), "file_watch")
        self.assertEqual(module.validate([]), (True, "Valid beacon configuration"))
        self.assertEqual(module.validate([{"interval": 5}, {"enabled": True}])[0], True)
        self.assertEqual(module.beacon(as_salt()), [])              # first check: only remembers
        self.assertEqual(module.beacon(as_salt()), [])              # still missing
        with open(path, "w") as handle:
            handle.write("one")
        events = module.beacon(as_salt())
        self.assertEqual([event["tag"] for event in events], ["created"])
        self.assertEqual(events[0]["path"], path)
        self.assertEqual(events[0]["kind"], "file")
        self.assertEqual(events[0]["size"], 3)
        self.assertEqual(module.beacon(as_salt()), [])              # nothing new
        with open(path, "w") as handle:
            handle.write("three more")
        self.assertEqual([event["tag"] for event in module.beacon(as_salt())], ["changed"])
        os.remove(path)
        events = module.beacon(as_salt())
        self.assertEqual(events, [{"tag": "deleted", "path": path, "change": "deleted"}])
        self.assertEqual(check("file_watch", source)["errors"], [])

    def test_settings_replace_the_defaults_and_bad_ones_are_refused(self):
        module, _ = load("file_other", "file", {"path": "/nonexistent/default"})
        other = os.path.join(WORK, "other.txt")
        self.assertEqual(module.beacon(as_salt(path=other)), [])
        with open(other, "w") as handle:
            handle.write("x")
        self.assertEqual(module.beacon(as_salt(path=other))[0]["path"], other)
        self.assertEqual(module.validate({"path": "/x"})[0], False)                      # not a list
        self.assertEqual(module.validate([{"path": "relative"}])[0], False)
        valid, message = module.validate([{"paht": "/x"}])
        self.assertFalse(valid)
        self.assertIn("paht", message)


class CommandRecipe(unittest.TestCase):
    def test_failed_and_recovered(self):
        flag = os.path.join(WORK, "service-is-up")
        open(flag, "w").close()
        command = "test -e '{}'".format(flag)
        module, source = load("svc_check", "command", {"command": command, "timeout": "5"})
        self.assertEqual(module.DEFAULTS, {"command": command, "timeout": 5, "onchangeonly": True})
        self.assertEqual(module.validate([{"interval": 10}])[0], True)
        self.assertEqual(module.beacon(as_salt()), [])              # fine at the first check: nothing to tell
        os.remove(flag)
        events = module.beacon(as_salt())
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["tag"], "failed")
        self.assertEqual(events[0]["exit_code"], 1)
        self.assertEqual(module.beacon(as_salt()), [])              # still failing, already reported
        open(flag, "w").close()
        self.assertEqual([event["tag"] for event in module.beacon(as_salt())], ["recovered"])
        self.assertEqual(module.beacon(as_salt()), [])
        self.assertEqual(check("svc_check", source)["errors"], [])

    def test_failing_at_the_first_check_is_reported_and_onchangeonly_can_be_switched_off(self):
        module, _ = load("always_bad", "command", {"command": "echo broken; exit 3", "onchangeonly": False})
        first = module.beacon(as_salt())
        self.assertEqual((first[0]["tag"], first[0]["exit_code"], first[0]["output"]), ("failed", 3, "broken"))
        self.assertEqual(module.beacon(as_salt())[0]["tag"], "failed")          # reported again at every check
        self.assertEqual(module.beacon(as_salt(onchangeonly=True)), [])         # the setting replaces the default

    def test_a_command_that_hangs_is_cut_off(self):
        module, _ = load("slow_one", "command", {"command": "sleep 5", "timeout": "1"})
        started = time.time()
        events = module.beacon(as_salt())
        self.assertLess(time.time() - started, 4)
        self.assertEqual((events[0]["tag"], events[0]["exit_code"]), ("failed", 124))
        # A pipeline leaves more than one process behind; all of them are stopped.
        piped, _ = load("slow_pipe", "command", {"command": "sleep 6 | cat", "timeout": "1"})
        started = time.time()
        self.assertEqual(piped.beacon(as_salt())[0]["exit_code"], 124)
        self.assertLess(time.time() - started, 4)
        self.assertEqual(module.validate([{"timeout": 90}])[0], False)
        self.assertEqual(module.validate([{"timeout": True}])[0], False)
        self.assertEqual(module.validate([{"command": ""}])[0], False)
        self.assertEqual(module.validate([{"onchangeonly": "yes"}])[0], False)

    def test_quotes_and_backslashes_in_a_command_survive(self):
        command = "printf '%s\\n' \"it's \\\"quoted\\\"\" '\"\"\"' caf\u00e9 | grep -q quoted"
        module, source = load("tricky", "command", {"command": command})
        self.assertEqual(module.DEFAULTS["command"], command)
        self.assertEqual(module.beacon(as_salt()), [])              # the command works
        self.assertEqual(build("parseMarker", source)["settings"]["command"], command)


class NumberRecipe(unittest.TestCase):
    def test_beyond_and_back(self):
        number = os.path.join(WORK, "number.txt")
        with open(number, "w") as handle:
            handle.write("users: 2\n")
        module, source = load("too_many", "number", {"command": "cat '{}'".format(number), "limit": "3", "direction": "above"})
        self.assertEqual(module.DEFAULTS["limit"], 3)
        self.assertEqual(module.beacon(as_salt()), [])
        with open(number, "w") as handle:
            handle.write("users: 7\n")
        events = module.beacon(as_salt())
        self.assertEqual((events[0]["tag"], events[0]["value"], events[0]["limit"]), ("beyond", 7.0, 3.0))
        self.assertEqual(module.beacon(as_salt()), [])
        with open(number, "w") as handle:
            handle.write("1.5\n")
        self.assertEqual(module.beacon(as_salt())[0]["tag"], "normal")
        with open(number, "w") as handle:
            handle.write("no number here\n")
        self.assertEqual(module.beacon(as_salt()), [])              # nothing to compare: no event, a line in the log
        self.assertEqual(check("too_many", source)["errors"], [])

    def test_below_and_bad_settings(self):
        module, _ = load("too_few", "number", {"command": "echo 4", "limit": "10.5", "direction": "below"})
        self.assertEqual(module.beacon(as_salt())[0]["tag"], "beyond")
        self.assertEqual(module.validate([{"direction": "sideways"}])[0], False)
        self.assertEqual(module.validate([{"limit": "ten"}])[0], False)
        self.assertEqual(module.validate([{"limit": 12}])[0], True)


class PortRecipe(unittest.TestCase):
    def test_down_and_up(self):
        server = socket.socket()
        server.bind(("127.0.0.1", 0))
        server.listen(4)
        port = server.getsockname()[1]
        module, source = load("web_port", "port", {"host": "127.0.0.1", "port": str(port), "timeout": "2"})
        self.assertEqual(module.DEFAULTS, {"host": "127.0.0.1", "port": port, "timeout": 2, "onchangeonly": True})
        self.assertEqual(module.beacon(as_salt()), [])              # answering at the first check
        server.close()
        self.assertEqual(module.beacon(as_salt()), [{"tag": "down", "host": "127.0.0.1", "port": port}])
        self.assertEqual(module.beacon(as_salt()), [])
        server = socket.socket()
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", port))
        server.listen(4)
        try:
            self.assertEqual(module.beacon(as_salt())[0]["tag"], "up")
        finally:
            server.close()
        self.assertEqual(module.validate([{"port": 70000}])[0], False)
        self.assertEqual(module.validate([{"port": "80"}])[0], False)
        self.assertEqual(module.validate([{"port": 443}, {"interval": 30}])[0], True)
        self.assertEqual(check("web_port", source)["errors"], [])


class BlankRecipe(unittest.TestCase):
    def test_an_empty_module_loads_and_reports_nothing(self):
        module, source = load("my_own", "blank", {})
        self.assertEqual(module.validate([{"anything": 1}])[0], True)
        self.assertEqual(module.validate("nope")[0], False)
        self.assertEqual(module.beacon(as_salt()), [])
        report = check("my_own", source)
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["warnings"], [])
        self.assertIn("beacon", report["functions"])


class Checker(unittest.TestCase):
    def test_mistakes_are_found_without_running_the_code(self):
        marker = os.path.join(WORK, "must-not-exist")
        hostile = "import os\nopen({!r}, 'w').close()\n\ndef beacon(config):\n    return []\n".format(marker)
        report = check("quiet", hostile)
        self.assertEqual(report["errors"], [])
        self.assertFalse(os.path.exists(marker), "the checker must not run the module")
        self.assertIn("validate(config)", report["warnings"][0])

        report = check("broken", "def beacon(config):\n    return [\n")
        self.assertTrue(report["errors"][0].startswith("Line "))
        self.assertIn("has no beacon(config) function", check("nothing", "x = 1\n")["errors"][0])
        self.assertIn("one argument", check("args", "def beacon():\n    return []\n")["errors"][0])
        self.assertIn("one argument", check("args", "def beacon(a, b):\n    return []\n")["errors"][0])
        self.assertEqual(check("args", "def beacon(config, extra=None):\n    return []\ndef validate(config):\n    return True, ''\n")["errors"], [])
        self.assertIn("async", check("soon", "async def beacon(config):\n    return []\n")["errors"][0])
        self.assertIn("validate()", check("val", "def beacon(config):\n    return []\ndef validate():\n    return True, ''\n")["errors"][0])
        named = check("file_name", '__virtualname__ = "other"\n\ndef beacon(config):\n    return []\n')
        self.assertIn('calls itself "other"', named["errors"][0])
        self.assertIn("Line 1", check("py2", 'print "hello"\n\ndef beacon(config):\n    return []\n')["errors"][0])

    def test_missing_libraries_are_named_only_for_salts_own_python(self):
        source = "import json\nimport surely_not_installed_xyz\ntry:\n    import also_missing_abc\nexcept ImportError:\n    pass\n\ndef beacon(config):\n    return []\n\ndef validate(config):\n    return True, ''\n"
        with open(CHECK, encoding="utf-8") as handle:
            script = handle.read()
        proc = subprocess.run([sys.executable, "-c", script, "libs", "salt"], input=source, capture_output=True, text=True)
        report = json.loads(proc.stdout)
        self.assertEqual(report["errors"], [])
        self.assertEqual(len(report["warnings"]), 1)
        self.assertIn("surely_not_installed_xyz", report["warnings"][0])
        self.assertNotIn("also_missing_abc", report["warnings"][0])     # guarded by try/except
        self.assertNotIn("json", report["warnings"][0])
        self.assertEqual(check("libs", source)["warnings"], [])           # the system's Python says nothing about Salt's libraries


if __name__ == "__main__":
    unittest.main(verbosity=1)
