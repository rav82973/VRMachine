"""
Custom Event App beacon: watches the app's status file.

It sends one event when the app breaks and one when it is healthy again,
not one on every check:

    salt/beacon/<minion id>/custom_event_app/broken
    salt/beacon/<minion id>/custom_event_app/recovered

Settings (from custom_event_app/beacon.sls):

    status_file    the file to read
    healthy_text   what the file says while the app is healthy
    interval       seconds between checks
"""
import os

__virtualname__ = "custom_event_app"

# What the last check found, kept between checks: True, False or None (first check).
_LAST = {"healthy": None}


def __virtual__():
    return __virtualname__


def _settings(config):
    """Salt hands a beacon its settings as a list of one-key dictionaries."""
    merged = {}
    for item in config if isinstance(config, list) else [config]:
        if isinstance(item, dict):
            merged.update(item)
    return merged


def validate(config):
    settings = _settings(config)
    if not settings.get("status_file"):
        return False, "custom_event_app needs a status_file."
    return True, "Valid beacon configuration"


def _read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            return handle.read(200).strip()
    except OSError:
        return None


def beacon(config):
    settings = _settings(config)
    path = settings["status_file"]
    wanted = str(settings.get("healthy_text", "ok"))
    found = _read(path)
    healthy = found == wanted
    before = _LAST["healthy"]
    _LAST["healthy"] = healthy
    # Report a change only. On the first check a healthy app is not news; a broken one is.
    if healthy == before or (before is None and healthy):
        return []
    return [{
        "tag": "recovered" if healthy else "broken",
        "status_file": path,
        "found": "(no file)" if found is None else found,
        "wanted": wanted,
        "exists": os.path.exists(path),
    }]
