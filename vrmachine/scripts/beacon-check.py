# Checks a custom Salt beacon module without running it.
#
# VRMachine runs this on the master with the Python that Salt itself uses, hands the
# module's source over on standard input, and reads one line of JSON back:
#
#     <python> -c "<this file>" <beacon name> <salt|system>   < module.py
#
# The source is only parsed (ast.parse). Nothing in it is executed.
import ast
import importlib.util
import json
import sys

name = sys.argv[1] if len(sys.argv) > 1 else "beacon"
kind = sys.argv[2] if len(sys.argv) > 2 else "system"
source = sys.stdin.read()

errors = []
warnings = []
functions = {}
imports = []
virtual = None
tree = None

try:
    tree = ast.parse(source, filename=name + ".py")
except SyntaxError as err:
    shown = (err.text or "").strip()
    errors.append("Line {}: {}{}".format(err.lineno, err.msg, "  ->  " + shown if shown else ""))
except ValueError as err:
    errors.append("Python cannot read this file: {}".format(err))

if tree is not None:
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            spec = node.args
            total = len(spec.posonlyargs) + len(spec.args)
            functions[node.name] = {
                "line": node.lineno,
                "most": None if spec.vararg else total,
                "least": total - len(spec.defaults),
                "async": isinstance(node, ast.AsyncFunctionDef),
            }
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "__virtualname__":
                    if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                        virtual = node.value.value
        elif isinstance(node, ast.Import):
            imports.extend(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            imports.append(node.module.split(".")[0])

    def takes_one(info):
        return info["least"] <= 1 and (info["most"] is None or info["most"] >= 1)

    found = functions.get("beacon")
    if found is None:
        errors.append(
            "The module has no beacon(config) function. Salt calls beacon(config) at every check; "
            "it returns a list of dictionaries, one per event."
        )
    elif found["async"]:
        errors.append("Line {}: beacon() cannot be an async function. Salt calls it directly.".format(found["line"]))
    elif not takes_one(found):
        errors.append("Line {}: beacon() must take one argument, the settings:  def beacon(config):".format(found["line"]))

    found = functions.get("validate")
    if found is None:
        warnings.append(
            "There is no validate(config) function, so Salt will accept any settings for this beacon "
            "(and say so in the minion log)."
        )
    elif found["async"] or not takes_one(found):
        errors.append("Line {}: validate() must be a plain function with one argument:  def validate(config):".format(found["line"]))

    if virtual is not None and virtual != name:
        errors.append(
            'The module calls itself "{}" (__virtualname__), but the file would be {}.py. '
            "Use the same name for both.".format(virtual, name)
        )

    # Modules imported at the top that Salt's own Python does not have. An import inside
    # try/except is left alone: that is how a module copes with a missing library.
    if kind == "salt":
        missing = []
        for module in sorted(set(imports)):
            try:
                if importlib.util.find_spec(module) is None:
                    missing.append(module)
            except (ImportError, ValueError):
                missing.append(module)
        if missing:
            warnings.append(
                "Salt's Python on the master has no module called {}. If the minions lack it too, "
                "the beacon will not load there.".format(", ".join(missing))
            )

print(json.dumps({
    "errors": errors,
    "warnings": warnings,
    "functions": sorted(functions),
    "python": "{}.{}.{}".format(*sys.version_info[:3]) + (" (Salt's own)" if kind == "salt" else ""),
}))
