#!/usr/bin/env python3
"""Collects every state module and state function a minion offers.

VRMachine's State Builder pipes this file to "python3 -" on the Salt master:

    python3 state-library.py <minion id>

It asks the minion for its state functions, their arguments and their documentation
(sys.state_argspec '*' and sys.state_doc), shortens the documentation, and prints one JSON
object. The big part is compressed so that it travels quickly over SSH:

    {"ok": true, "minion": "...", "saltVersion": "...", "z": "<base64 of zlib-compressed JSON>"}

The compressed JSON is {"functions": {"pkg.installed": {"args": [...], "defaults": [...],
"kwargs": true, "doc": "..."}}, "modules": {"pkg": "..."}}.
"""
import base64
import json
import re
import subprocess
import sys
import zlib

DOC_LIMIT = 1500
MODULE_DOC_LIMIT = 500
MINION_ID = re.compile(r"^[A-Za-z0-9._-]+$")


def ask_minion(minion, function, *arguments, timeout=120):
    """Run one Salt function on the minion and return its answer (a dictionary)."""
    command = ["salt", "--out=json", "--static", "--timeout=%d" % timeout, "--", minion, function] + list(arguments)
    proc = subprocess.run(command, capture_output=True, text=True, timeout=timeout + 90)
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        raise RuntimeError((proc.stderr or proc.stdout or "no output").strip()[-300:])
    answer = data.get(minion)
    if not isinstance(answer, dict):
        raise RuntimeError("%s did not answer %s: %s" % (minion, function, str(answer)[:200]))
    return answer


def shorten(text, limit):
    """Keep the start of a docstring, cut at a line end."""
    if not isinstance(text, str):
        return ""
    text = text.strip("\n").rstrip()
    lines = [line.rstrip() for line in text.split("\n")]
    indents = [len(line) - len(line.lstrip()) for line in lines if line.strip()]
    margin = min(indents) if indents else 0
    text = "\n".join(line[margin:] for line in lines)
    if len(text) <= limit:
        return text
    cut = text.rfind("\n", 0, limit)
    return text[: cut if cut > limit // 2 else limit].rstrip() + "\n..."


def build(minion):
    # The "*" matters: without a pattern, sys.state_argspec returns nothing at all.
    specs = ask_minion(minion, "sys.state_argspec", "*")
    docs = ask_minion(minion, "sys.state_doc")
    functions = {}
    for name, spec in specs.items():
        if not isinstance(spec, dict) or name.count(".") != 1 or name.split(".")[1].startswith("_"):
            continue
        functions[name] = {
            "args": list(spec.get("args") or []),
            "defaults": list(spec.get("defaults") or []),
            "kwargs": bool(spec.get("kwargs")),
            "doc": shorten(docs.get(name), DOC_LIMIT),
        }
    modules = {}
    for module in sorted({name.split(".")[0] for name in functions}):
        modules[module] = shorten(docs.get(module), MODULE_DOC_LIMIT)
    return {"functions": functions, "modules": modules}


def main():
    if len(sys.argv) != 2 or not MINION_ID.match(sys.argv[1]):
        print(json.dumps({"ok": False, "error": "Usage: state-library.py <minion id>"}))
        return 2
    minion = sys.argv[1]
    try:
        library = build(minion)
        version = subprocess.run(["salt", "--version"], capture_output=True, text=True, timeout=30).stdout.strip()
    except (RuntimeError, OSError, subprocess.SubprocessError) as err:
        print(json.dumps({"ok": False, "error": str(err)}))
        return 1
    if not library["functions"]:
        print(json.dumps({"ok": False, "error": "%s reported no state functions." % minion}))
        return 1
    packed = base64.b64encode(zlib.compress(json.dumps(library).encode("utf-8"), 6)).decode("ascii")
    print(json.dumps({"ok": True, "minion": minion, "saltVersion": re.sub(r"^salt\s+", "", version), "z": packed}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
