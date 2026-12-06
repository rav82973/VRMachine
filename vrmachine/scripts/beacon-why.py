# Says why a minion did not load a custom beacon module.
#
# VRMachine runs this on the minion with the Python that Salt itself uses:
#
#     <python> -c "<this file>" <beacon name> [minion config file]
#
# It asks Salt's own loader for the beacon, the same way the minion does, and prints one
# line of JSON: {"loaded": true} or {"loaded": false, "reason": "..."}.
import json
import os
import sys
import warnings

warnings.simplefilter("ignore")

name = sys.argv[1]
config_file = sys.argv[2] if len(sys.argv) > 2 else "/etc/salt/minion"

try:
    import salt.config
    import salt.loader

    opts = salt.config.minion_config(config_file)
    loader = salt.loader.beacons(opts, {})
    loaded = (name + ".beacon") in loader
    reason = loader.missing_modules.get(name)
    if loaded:
        answer = {"loaded": True}
    elif not os.path.isfile(os.path.join(opts["extension_modules"], "beacons", name + ".py")):
        answer = {"loaded": False, "reason": "The file has not reached this minion."}
    elif reason is None:
        answer = {"loaded": False, "reason": "Salt found no beacon() function in it."}
    elif isinstance(reason, BaseException):
        answer = {"loaded": False, "reason": "{}: {}".format(type(reason).__name__, reason)}
    else:
        answer = {"loaded": False, "reason": str(reason)}
except Exception as err:  # pylint: disable=broad-except
    answer = {"loaded": None, "reason": "The check itself failed: {}: {}".format(type(err).__name__, err)}

print(json.dumps(answer))
