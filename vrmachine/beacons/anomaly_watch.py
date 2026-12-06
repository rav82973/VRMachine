"""
Salt beacon "anomaly_watch": signs that someone is on an Ubuntu machine who should not be.
It comes with VRMachine (State Builder, step 4).

What it watches
    logins        a login that stands out: root, a user who is not expected, a first login of
                  a user or from a new address, a login from outside the local network or
                  outside working hours; and a burst of failed logins from one address.
                  Logins are read from /var/log/wtmp (logins with a terminal) and from
                  /var/log/auth.log (every login over SSH, also one that runs a single command)
    browsing      somebody lists a sensitive folder such as /root or a user's .ssh folder
    scripts       a new or changed script (or program) in a temp folder such as /tmp, with a
                  look at what it does: download and run, remote shell, hidden commands ...
    connections   an outgoing connection that stands out: to an unusual port, held by a shell
                  or a network tool; and a new listening port

Events it sends to the master
    salt/beacon/<minion id>/anomaly_watch/login           a login that stands out
    salt/beacon/<minion id>/anomaly_watch/failed_logins   many failed logins from one address
    salt/beacon/<minion id>/anomaly_watch/browsing        a watched folder was listed
    salt/beacon/<minion id>/anomaly_watch/script          a script or program appeared or changed
    salt/beacon/<minion id>/anomaly_watch/connection      an outgoing connection that stands out
    salt/beacon/<minion id>/anomaly_watch/listener        a new listening port
    Every event has "severity" (high or medium), "reasons" (why it stands out) and "summary"
    (one line to read).

Settings (they replace the DEFAULTS below)
    checks              which of the four to run
    known_users         when given: a login of any other user is reported
    allow_root_login    True: a login of root is not reported for that alone
    report_all_logins   True: every login is reported, also one that does not stand out
    work_hours          "07:00-19:00": a login outside these hours is reported
    failed_login_limit  failed logins from one address within 10 minutes that count as a burst
    trusted_networks    addresses that count as local, besides the private ranges
    watch_dirs          folders whose listing is reported (* is allowed)
    script_dirs         folders that are searched for new scripts (* is allowed)
    script_depth        how many levels below those folders are searched
    ignore_files        files and folders that are skipped (* is allowed)
    allowed_ports       ports an outgoing connection may go to without being reported
    ignore_private      True: connections and logins inside the local network do not stand out
    interval            seconds between two checks. Without it Salt checks every second.

What it cannot do
    It looks every "interval" seconds, so a connection that opens and closes in between is not
    seen. Listing a folder is noticed, but Linux does not say who did it; the event names who
    was logged in. It is a tripwire for a lab, not a replacement for auditd or an intrusion
    detection system.

How Salt uses this file
    It lives on the master as /srv/salt/_beacons/anomaly_watch.py and reaches the minions with
    salt '*' saltutil.sync_beacons. It uses only Python's standard library.
"""

import ctypes
import fnmatch
import glob
import ipaddress
import logging
import os
import pwd
import re
import struct
import subprocess
import sys
import time

log = logging.getLogger(__name__)

__virtualname__ = "anomaly_watch"

CHECKS = ("logins", "browsing", "scripts", "connections")

# Used when the settings of the beacon do not say otherwise.
DEFAULTS = {
    "checks": ["logins", "browsing", "scripts", "connections"],
    "known_users": [],
    "allow_root_login": False,
    "report_all_logins": False,
    "work_hours": "",
    "failed_login_limit": 5,
    "trusted_networks": [],
    "watch_dirs": ["/root", "/home/*/.ssh", "/etc/ssl/private"],
    "script_dirs": ["/tmp", "/var/tmp", "/dev/shm"],
    "script_depth": 2,
    "ignore_files": ["/tmp/__salt.tmp.*", "/tmp/systemd-private-*", "/var/tmp/systemd-private-*", "/tmp/snap-private-tmp"],
    "allowed_ports": [22, 53, 80, 123, 443, 4505, 4506],
    "ignore_private": True,
    "wtmp_file": "/var/log/wtmp",
    "btmp_file": "/var/log/btmp",
    "auth_log": "/var/log/auth.log",
}

# Settings that Salt itself reads or adds. validate() lets them pass.
SALT_SETTINGS = ("interval", "enabled", "run_once", "disable_during_state_run", "beacon_module", "_beacon_name")

# What the previous checks found. Kept for as long as the minion has this module loaded.
_state = {}

MAX_EVENTS = 40          # per check of the beacon; more than that is summed up in one event
FAILED_WINDOW = 600      # seconds in which failed logins are counted together
FORGET_AFTER = 600       # seconds after which a connection that is gone may be reported again
SCAN_SECONDS = 2.0       # the search for scripts stops after this long
SCAN_FILES = 5000        # ... or after this many files

PRIVATE = [ipaddress.ip_network(net) for net in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10",
    "::1/128", "fc00::/7", "fe80::/10",
)]

# Programs that have no business holding a connection to the outside: a shell with a socket
# is what a remote shell looks like.
SHELLS = {"sh", "bash", "dash", "zsh", "ksh", "csh", "tcsh", "fish", "nc", "ncat", "netcat", "nc.openbsd", "nc.traditional", "socat", "telnet"}
# Ports that remote-control tools and chat-controlled malware like to use.
ODD_PORTS = {1337, 4444, 4445, 5555, 6666, 6667, 6697, 9001, 12345, 31337}

SCRIPT_ENDINGS = {".sh", ".bash", ".zsh", ".ksh", ".csh", ".py", ".pl", ".rb", ".php", ".lua", ".awk"}
WINDOWS_ENDINGS = {".bat", ".cmd", ".ps1", ".vbs"}

# What a script does that makes it stand out. Each entry: the reason to report, and how to spot it.
SCRIPT_SIGNS = [
    ("downloads code and runs it",
     re.compile(rb"\b(curl|wget)\b[^\n|;]*\|\s*(sudo\s+)?(ba|da|z)?sh\b|\b(curl|wget)\b[^\n]*\s(-o|-O|>)\s*\S+[^\n]*(;|&&|\n)[^\n]*\bchmod\s+\+x", re.I)),
    ("opens a shell over the network",
     re.compile(rb"/dev/(tcp|udp)/|\b(nc|ncat|netcat)\b[^\n]*\s-[a-z]*e\b|\bsocat\b[^\n]*\bexec:|\bbash\s+-i\b|\bpty\.spawn\b|\bos\.dup2\s*\(", re.I)),
    ("hides its commands in encoded text",
     re.compile(rb"\bbase64\s+(-d|--decode)\b[^\n]*\|\s*(ba|da|z)?sh\b|\beval\b[^\n]*\bbase64\b|\bb64decode\b[^\n]*\bexec\b|\bexec\b[^\n]*\bb64decode\b", re.I)),
    ("sets itself up to start again (cron, systemd or a login file)",
     re.compile(rb"\bcrontab\s+-|/etc/cron\.|/var/spool/cron|/etc/rc\.local|\bsystemctl\s+enable\b|/etc/systemd/system/|>>\s*\S*\.(bashrc|profile)\b", re.I)),
    ("touches login keys or password files",
     re.compile(rb"authorized_keys|/etc/shadow|/etc/sudoers|\bid_(rsa|ed25519|ecdsa)\b", re.I)),
    ("wipes logs or the command history",
     re.compile(rb"\bhistory\s+-c\b|\bunset\s+HISTFILE\b|\bHISTSIZE=0\b|>\s*/var/log/\S|\brm\s+(-\w+\s+)*/var/log\b|\bshred\b", re.I)),
]

# One record of /var/log/wtmp, /var/log/btmp and /run/utmp (384 bytes on 64-bit Linux).
_RECORD = struct.Struct("hi32s4s32s256shhiii4i20s")
USER_PROCESS = 7

IN_OPEN = 0x00000020
IN_ISDIR = 0x40000000
IN_ONLYDIR = 0x01000000
IN_IGNORED = 0x00008000
IN_Q_OVERFLOW = 0x00004000
IN_NONBLOCK = 0o4000
IN_CLOEXEC = 0o2000000


def __virtual__():
    """Tell Salt the name of this beacon. It reads Linux files, so it is offered on Linux only."""
    if not sys.platform.startswith("linux"):
        return False, "The anomaly_watch beacon works on Linux only."
    return __virtualname__


def _settings(config):
    """Salt passes the settings as a list of one-key dictionaries. Merge them over DEFAULTS."""
    merged = dict(DEFAULTS)
    for item in config:
        if isinstance(item, dict):
            merged.update(item)
    return merged


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _is_text_list(value):
    return isinstance(value, list) and all(isinstance(item, str) and item.strip() for item in value)


def _hours(text):
    """ "07:00-19:00" -> (420, 1140) in minutes of the day. None when it is not written that way."""
    found = re.match(r"^\s*([01]?\d|2[0-3]):([0-5]\d)\s*-\s*([01]?\d|2[0-3]):([0-5]\d)\s*$", str(text))
    if not found:
        return None
    start = int(found.group(1)) * 60 + int(found.group(2))
    end = int(found.group(3)) * 60 + int(found.group(4))
    return (start, end) if start != end else None


def validate(config):
    """Check the settings. Salt expects two values back: True or False, and a message."""
    if not isinstance(config, list):
        return False, "The settings of the anomaly_watch beacon must be a list."
    settings = _settings(config)
    unknown = sorted(str(key) for key in settings if key not in DEFAULTS and key not in SALT_SETTINGS)
    if unknown:
        return False, "The anomaly_watch beacon does not know these settings: " + ", ".join(unknown)
    checks = settings["checks"]
    if not isinstance(checks, list) or not checks or any(item not in CHECKS for item in checks):
        return False, "checks must be a list with one or more of: " + ", ".join(CHECKS)
    for key in ("known_users", "trusted_networks", "watch_dirs", "script_dirs", "ignore_files"):
        if not _is_text_list(settings[key]):
            return False, "{} must be a list of text values.".format(key)
    for key in ("watch_dirs", "script_dirs"):
        if any(not item.startswith("/") for item in settings[key]):
            return False, "Every entry of {} must be a full path that starts with /.".format(key)
    for key in ("allow_root_login", "report_all_logins", "ignore_private"):
        if not isinstance(settings[key], bool):
            return False, "{} must be True or False.".format(key)
    if settings["work_hours"] not in ("", None) and _hours(settings["work_hours"]) is None:
        return False, 'work_hours must look like "07:00-19:00".'
    if not isinstance(settings["failed_login_limit"], int) or isinstance(settings["failed_login_limit"], bool) or settings["failed_login_limit"] < 1:
        return False, "failed_login_limit must be a whole number, 1 or more."
    if not isinstance(settings["script_depth"], int) or isinstance(settings["script_depth"], bool) or not 1 <= settings["script_depth"] <= 5:
        return False, "script_depth must be a whole number between 1 and 5."
    ports = settings["allowed_ports"]
    if not isinstance(ports, list) or any(not isinstance(port, int) or isinstance(port, bool) or not 0 < port < 65536 for port in ports):
        return False, "allowed_ports must be a list of port numbers."
    for item in settings["trusted_networks"]:
        try:
            ipaddress.ip_network(item, strict=False)
        except ValueError:
            return False, "trusted_networks: {} is not an address or a network such as 203.0.113.0/24.".format(item)
    for key in ("wtmp_file", "btmp_file", "auth_log"):
        if not isinstance(settings[key], str) or not settings[key].startswith("/"):
            return False, "{} must be a full path.".format(key)
    return True, "Valid beacon configuration"


# ---- addresses ----------------------------------------------------------------------------
def _local_address(address, settings):
    """True when the address belongs to this machine's own network (or is trusted)."""
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    if ip.version == 6 and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    networks = list(PRIVATE) if settings["ignore_private"] else []
    for item in settings["trusted_networks"]:
        try:
            networks.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            continue
    return any(ip.version == net.version and ip in net for net in networks)


# ---- login records ------------------------------------------------------------------------
def _text(raw):
    return raw.split(b"\0", 1)[0].decode("utf-8", "replace").strip()


def _source(host, address):
    """Where a login came from: the address in the record, else the host name, else the console."""
    packed = struct.pack("4i", *address)
    if any(packed[4:]):
        return str(ipaddress.IPv6Address(packed))
    if any(packed[:4]):
        return str(ipaddress.IPv4Address(packed[:4]))
    return host or "console"


def _read_records(path, offset):
    """The login records of a file from offset on. Returns (records, the offset behind them)."""
    records = []
    try:
        size = os.path.getsize(path)
    except OSError:
        return records, 0
    if size < offset:    # the file was rotated: start at its beginning
        offset = 0
    position = offset
    with open(path, "rb") as handle:
        handle.seek(offset)
        for _ in range(200):    # at most a million records per check
            data = handle.read(_RECORD.size * 5000)
            usable = len(data) - len(data) % _RECORD.size
            for start in range(0, usable, _RECORD.size):
                fields = _RECORD.unpack_from(data, start)
                host = _text(fields[5])
                records.append({
                    "type": fields[0], "pid": fields[1], "line": _text(fields[2]), "user": _text(fields[4]),
                    "time": fields[9], "source": _source(host, fields[11:15]),
                })
            position += usable
            if usable < _RECORD.size * 5000:
                break
    return records, position


def _file_id(path):
    try:
        return os.stat(path).st_ino
    except OSError:
        return None


def _logged_in():
    """Who is logged in right now, as "user from address", for events that cannot name a culprit."""
    people = []
    for record in _read_records("/run/utmp", 0)[0]:
        if record["type"] == USER_PROCESS and record["user"] and os.path.exists("/proc/{}".format(record["pid"])):
            entry = "{} from {}".format(record["user"], record["source"])
            if entry not in people:
                people.append(entry)
    return people[:10]


# "... sshd[812]: Accepted password for alice from 10.0.0.5 port 51234 ssh2", in either date format of syslog
_ACCEPTED = re.compile(r"\bsshd(?:-session)?\[\d+\]: Accepted (\S+) for (\S+) from (\S+) port \d+")


def _read_lines(path, offset):
    """The whole lines of a text log from offset on. Returns (lines, the offset behind them)."""
    try:
        size = os.path.getsize(path)
    except OSError:
        return [], 0
    if size < offset:    # the file was rotated: start at its beginning
        offset = 0
    start = max(offset, size - 4 * 1024 * 1024)    # never more than the last 4 MB at once
    try:
        with open(path, "rb") as handle:
            handle.seek(start)
            data = handle.read(size - start)
    except OSError:
        return [], offset
    whole = data.rfind(b"\n") + 1
    return data[:whole].decode("utf-8", "replace").splitlines(), start + whole


def _ssh_logins(lines):
    """The logins that sshd wrote to the log: (user, where from, how)."""
    found = []
    for line in lines:
        match = _ACCEPTED.search(line)
        if match:
            found.append((match.group(2), match.group(3), "ssh, " + match.group(1)))
    return found


def _check_logins(settings, events, now):
    path = settings["wtmp_file"]
    log_path = settings["auth_log"]
    state = _state.get("logins")
    if state is None:    # the first check: learn who has logged in before, and from where
        known = set()
        for record in _read_records(path + ".1", 0)[0]:
            if record["type"] == USER_PROCESS and record["user"]:
                known.add((record["user"], record["source"]))
        records, offset = _read_records(path, 0)
        for record in records:
            if record["type"] == USER_PROCESS and record["user"]:
                known.add((record["user"], record["source"]))
        for user, source, _how in _ssh_logins(_read_lines(log_path + ".1", 0)[0]):
            known.add((user, source))
        lines, log_offset = _read_lines(log_path, 0)
        for user, source, _how in _ssh_logins(lines):
            known.add((user, source))
        _state["logins"] = {"offset": offset, "file": _file_id(path), "log_offset": log_offset, "log_file": _file_id(log_path), "known": known, "round": 0, "unmatched": []}
        return
    if _file_id(path) != state["file"]:    # a new file took its place
        state["offset"] = 0
        state["file"] = _file_id(path)
    if _file_id(log_path) != state["log_file"]:
        state["log_offset"] = 0
        state["log_file"] = _file_id(log_path)
    records, state["offset"] = _read_records(path, state["offset"])
    lines, state["log_offset"] = _read_lines(log_path, state["log_offset"])
    # Every login as (user, where from, terminal, when, how, which file). A login over SSH with a
    # terminal is in both files. It counts once: a login in one file is paired with the same user from
    # the same place in the other file, when the two were seen in this check or in the one before.
    logins = [(user, source, "", now, how, "log") for user, source, how in _ssh_logins(lines)]
    logins += [(record["user"], record["source"], record["line"], record["time"], "terminal", "wtmp")
               for record in records if record["type"] == USER_PROCESS and record["user"]]
    hours = _hours(settings["work_hours"]) if settings["work_hours"] else None
    state["round"] += 1
    state["unmatched"] = [item for item in state["unmatched"] if item[3] >= state["round"] - 1]
    for user, source, terminal, when, how, origin in logins:
        twin = next((item for item in state["unmatched"] if item[:2] == (user, source) and item[2] != origin), None)
        if twin:
            state["unmatched"].remove(twin)
            continue
        state["unmatched"].append((user, source, origin, state["round"]))
        strong = []
        weak = []
        if user == "root" and not settings["allow_root_login"]:
            strong.append("root logged in directly")
        if settings["known_users"] and user not in settings["known_users"]:
            strong.append("{} is not on the list of expected users".format(user))
        if source != "console" and not _local_address(source, settings):
            strong.append("the login came from outside the local network")
        if (user, source) not in state["known"]:
            seen_before = any(name == user for name, _ in state["known"])
            weak.append("first login of this user from this address" if seen_before else "first login of this user")
        if hours:
            moment = time.localtime(when)
            minute = moment.tm_hour * 60 + moment.tm_min
            inside = hours[0] <= minute < hours[1] if hours[0] < hours[1] else (minute >= hours[0] or minute < hours[1])
            if not inside:
                weak.append("outside the hours {}".format(settings["work_hours"]))
        state["known"].add((user, source))
        reasons = strong + weak
        if not reasons and not settings["report_all_logins"]:
            continue
        events.append({
            "tag": "login", "check": "logins", "severity": "high" if strong else "medium" if weak else "info",
            "user": user, "source": source, "terminal": terminal, "how": how, "time": int(when), "reasons": reasons,
            "summary": "{} logged in from {}{}".format(user, source, ": " + "; ".join(reasons) if reasons else ""),
        })


def _check_failed_logins(settings, events, now):
    path = settings["btmp_file"]
    state = _state.get("failed")
    if state is None:    # the first check: what failed before the beacon started is not news
        _state["failed"] = {"offset": _read_records(path, 0)[1], "file": _file_id(path), "hits": {}, "quiet_until": {}}
        return
    if _file_id(path) != state["file"]:
        state["offset"] = 0
        state["file"] = _file_id(path)
    records, state["offset"] = _read_records(path, state["offset"])
    for record in records:
        if record["user"] or record["source"] != "console":
            state["hits"].setdefault(record["source"], []).append((record["time"], record["user"] or "?", record["pid"]))
    limit = settings["failed_login_limit"]
    for source in list(state["hits"]):
        recent = [hit for hit in state["hits"][source] if hit[0] >= now - FAILED_WINDOW]
        if not recent:
            del state["hits"][source]
            continue
        state["hits"][source] = recent
        # sshd writes two records for one refused password, so a login process and a user count once
        count = len({(hit[2], hit[1]) for hit in recent})
        if count < limit or now < state["quiet_until"].get(source, 0):
            continue
        state["quiet_until"][source] = now + FAILED_WINDOW    # one report per burst
        users = sorted({hit[1] for hit in recent})
        what = "1 failed login" if count == 1 else "{} failed logins".format(count)
        events.append({
            "tag": "failed_logins", "check": "logins", "severity": "high",
            "source": source, "count": count, "users": users[:10], "minutes": FAILED_WINDOW // 60,
            "reasons": ["{} within {} minutes from one address".format(what, FAILED_WINDOW // 60)],
            "summary": "{} from {} (users tried: {})".format(what, source, ", ".join(users[:5])),
        })
    for source in [key for key, until in state["quiet_until"].items() if until < now]:
        del state["quiet_until"][source]


# ---- folders that are listed -------------------------------------------------------------
def _watcher():
    """The inotify handle of this beacon: Linux tells it when a watched folder is opened."""
    watcher = _state.get("watcher")
    if watcher is None:
        watcher = {"fd": -1, "libc": None, "paths": {}, "numbers": {}, "next_refresh": 0}
        try:
            libc = ctypes.CDLL("libc.so.6", use_errno=True)
            fd = libc.inotify_init1(IN_NONBLOCK | IN_CLOEXEC)
            if fd >= 0:
                watcher.update({"fd": fd, "libc": libc})
            else:
                log.warning("The anomaly_watch beacon cannot watch folders: inotify is not available (error %s).", ctypes.get_errno())
        except (OSError, AttributeError) as err:
            log.warning("The anomaly_watch beacon cannot watch folders: %s", err)
        _state["watcher"] = watcher
    return watcher


def _drain(watcher):
    """Everything Linux has queued for us since the last look: a list of (watch number, mask, name)."""
    found = []
    data = b""
    for _ in range(64):
        try:
            chunk = os.read(watcher["fd"], 65536)
        except (BlockingIOError, InterruptedError):
            break
        except OSError:
            break
        if not chunk:
            break
        data += chunk
    position = 0
    while position + 16 <= len(data):
        number, mask, _cookie, length = struct.unpack_from("iIII", data, position)
        name = data[position + 16:position + 16 + length].split(b"\0", 1)[0].decode("utf-8", "replace")
        position += 16 + length
        found.append((number, mask, name))
    return found


def _refresh_watches(watcher, settings):
    """Watch the folders the settings name now. Folders can appear later, such as a new user's .ssh."""
    wanted = set()
    for pattern in settings["watch_dirs"]:
        for path in glob.glob(pattern):
            if os.path.isdir(path):
                wanted.add(path.rstrip("/") or "/")
    for path in wanted - set(watcher["paths"]):
        number = watcher["libc"].inotify_add_watch(watcher["fd"], path.encode("utf-8", "surrogateescape"), IN_OPEN | IN_ONLYDIR)
        if number >= 0:
            watcher["paths"][path] = number
            watcher["numbers"][number] = path
        else:
            log.warning("The anomaly_watch beacon cannot watch %s (error %s).", path, ctypes.get_errno())
    for path in set(watcher["paths"]) - wanted:
        number = watcher["paths"].pop(path)
        watcher["numbers"].pop(number, None)
        watcher["libc"].inotify_rm_watch(watcher["fd"], number)
    # Finding the folders may have opened a watched one. That was this beacon, not a visitor.
    _drain(watcher)


def _check_browsing(settings, events, now):
    watcher = _watcher()
    if watcher["fd"] < 0:
        return
    listed = set()    # Linux merges equal events that arrive together, so there is no point in counting
    for number, mask, name in _drain(watcher):
        if mask & IN_Q_OVERFLOW:
            log.warning("The anomaly_watch beacon missed some folder activity: too much at once.")
        if mask & IN_IGNORED:    # the folder is gone
            path = watcher["numbers"].pop(number, None)
            watcher["paths"].pop(path, None)
            continue
        if not (mask & IN_OPEN and mask & IN_ISDIR):    # only folders that were opened: that is a listing
            continue
        base = watcher["numbers"].get(number)
        if base is None:
            continue
        listed.add(os.path.join(base, name) if name else base)
    if now >= watcher["next_refresh"]:
        _refresh_watches(watcher, settings)
        watcher["next_refresh"] = now + 60
    own = _state.get("searched", set())    # folders this beacon opens itself when it looks for scripts
    people = None
    for path in sorted(listed):
        if path in own:
            continue
        if people is None:
            people = _logged_in()
        events.append({
            "tag": "browsing", "check": "browsing", "severity": "medium", "path": path, "logged_in": people,
            "reasons": ["the folder was listed"],
            "summary": "{} was listed. Logged in: {}".format(path, ", ".join(people) or "nobody"),
        })


def close(config):
    """Salt calls this when it reloads its beacons: give the inotify handle back."""
    watcher = _state.pop("watcher", None)
    if watcher and watcher["fd"] >= 0:
        try:
            os.close(watcher["fd"])
        except OSError:
            pass


# ---- scripts that appear -------------------------------------------------------------------
def _search(settings):
    """Every file in the script folders, down to script_depth levels: {path: stat result}."""
    found = {}
    searched = set()
    stop_at = time.monotonic() + SCAN_SECONDS
    ignore = settings["ignore_files"]

    def walk(folder, levels):
        if time.monotonic() > stop_at or len(found) >= SCAN_FILES:
            return
        searched.add(folder)
        try:
            entries = list(os.scandir(folder))
        except OSError:
            return
        for entry in entries:
            if any(fnmatch.fnmatch(entry.path, pattern) for pattern in ignore):
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    if levels > 1:
                        walk(entry.path, levels - 1)
                elif entry.is_file(follow_symlinks=False):
                    found[entry.path] = entry.stat(follow_symlinks=False)
            except OSError:
                continue

    for pattern in settings["script_dirs"]:
        for folder in sorted(glob.glob(pattern)):
            if os.path.isdir(folder) and not os.path.islink(folder):
                walk(folder.rstrip("/") or "/", settings["script_depth"])
    return found, searched


def _look_at(path, info):
    """Is this file a script or a program, and does it do things that stand out?
    Returns (kind, reasons that are strong, reasons that are weak), or None for any other file."""
    try:
        handle = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except OSError:
        return None
    try:
        head = os.read(handle, 16384)
    except OSError:
        head = b""
    finally:
        os.close(handle)
    name = os.path.basename(path)
    ending = os.path.splitext(name)[1].lower()
    runnable = bool(info.st_mode & 0o111)
    strong = []
    weak = []
    if head.startswith(b"#!") or ending in SCRIPT_ENDINGS:
        kind = "script"
    elif ending in WINDOWS_ENDINGS:
        kind = "script"
        weak.append("a Windows script on a Linux machine")
    elif head.startswith(b"\x7fELF") and runnable:
        kind = "program"
        strong.append("a program that can be run was put in this folder")
    else:
        return None
    if kind == "script":
        for reason, sign in SCRIPT_SIGNS:
            if sign.search(head):
                strong.append(reason)
        if runnable:
            weak.append("it can be run")
    if name.startswith("."):
        (strong if runnable else weak).append("it is a hidden file")
    return kind, strong, weak


def _owner(uid):
    try:
        return pwd.getpwuid(uid).pw_name
    except KeyError:
        return str(uid)


def _check_scripts(settings, events, now):
    found, searched = _search(settings)
    _state["searched"] = searched
    seen = {path: (info.st_mtime_ns, info.st_size, info.st_mode) for path, info in found.items()}
    before = _state.get("files")
    _state["files"] = seen
    if before is None:    # the first check: what is there already is not news
        return
    reported = 0
    for path in sorted(seen):
        if before.get(path) == seen[path]:
            continue
        verdict = _look_at(path, found[path])
        if verdict is None:
            continue
        reported += 1
        if reported > 20:
            continue
        kind, strong, weak = verdict
        change = "changed" if path in before else "new"
        reasons = strong + weak
        events.append({
            "tag": "script", "check": "scripts", "severity": "high" if strong else "medium",
            "path": path, "kind": kind, "change": change, "owner": _owner(found[path].st_uid), "size": found[path].st_size,
            "executable": bool(found[path].st_mode & 0o111), "reasons": reasons,
            "summary": "{} {} {} (owner {}){}".format(change, kind, path, _owner(found[path].st_uid), ": " + "; ".join(reasons) if reasons else ""),
        })
    if reported > 20:
        events.append({
            "tag": "script", "check": "scripts", "severity": "high", "more": reported - 20,
            "reasons": ["many scripts appeared at once"], "summary": "{} more new or changed scripts were not listed one by one".format(reported - 20),
        })


# ---- connections ----------------------------------------------------------------------------
def _sockets():
    """What "ss" knows about TCP sockets, one dictionary per line. None when ss cannot be run."""
    try:
        done = subprocess.run(["ss", "-H", "-n", "-t", "-a", "-p"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired) as err:
        if not _state.get("ss_warned"):
            log.warning("The anomaly_watch beacon cannot look at connections: %s", err)
            _state["ss_warned"] = True
        return None
    return _parse_sockets(done.stdout.decode("utf-8", "replace"))


def _split_address(text):
    address, _, port = text.rpartition(":")
    address = address.strip("[]").split("%", 1)[0]
    return address, int(port) if port.isdigit() else 0


def _parse_sockets(text):
    sockets = []
    for line in text.splitlines():
        parts = line.split(None, 5)
        if len(parts) < 5:
            continue
        local, local_port = _split_address(parts[3])
        remote, remote_port = _split_address(parts[4])
        users = re.findall(r'\("([^"]+)",pid=(\d+)', parts[5]) if len(parts) > 5 else []
        sockets.append({
            "state": parts[0], "local": local, "local_port": local_port, "remote": remote, "remote_port": remote_port,
            "process": users[0][0] if users else "", "pid": int(users[0][1]) if users else 0,
            "processes": sorted({name for name, _ in users}),
        })
    return sockets


def _check_connections(settings, events, now):
    sockets = _sockets()
    if sockets is None:
        return
    listening = [item for item in sockets if item["state"] == "LISTEN"]
    ports = {item["local_port"] for item in listening}

    # A port that was not open before.
    known = _state.get("listeners")
    current = {(item["local_port"], item["process"]) for item in listening}
    if known is None:    # the first check: what listens already is not news
        _state["listeners"] = set(current)
    else:
        for item in listening:
            key = (item["local_port"], item["process"])
            if key in known:
                continue
            known.add(key)
            tool = item["process"] in SHELLS
            odd = item["local_port"] in ODD_PORTS
            inside_only = item["local"].startswith("127.") or item["local"] == "::1"
            if inside_only and not tool and not odd:
                continue    # reachable from this machine only, and nothing odd about it
            reasons = ["a new listening port"]
            if tool:
                reasons.append("a shell or network tool ({}) opened it".format(item["process"]))
            if odd:
                reasons.append("port {} is a favourite of remote-control tools".format(item["local_port"]))
            events.append({
                "tag": "listener", "check": "connections", "severity": "high" if tool or odd else "medium",
                "port": item["local_port"], "address": item["local"], "process": item["process"] or "unknown", "pid": item["pid"], "reasons": reasons,
                "summary": "{} listens on port {} now{}".format(item["process"] or "an unknown program", item["local_port"], ": " + "; ".join(reasons[1:]) if reasons[1:] else ""),
            })

    # Connections from this machine to somewhere else.
    seen = _state.setdefault("connections", {})
    for item in sockets:
        if item["state"] not in ("ESTAB", "SYN-SENT") or item["local_port"] in ports or not item["remote_port"]:
            continue
        if _local_address(item["remote"], settings):
            continue
        strong = []
        weak = []
        tools = [name for name in item["processes"] if name in SHELLS]
        if tools:
            strong.append("a shell or network tool ({}) holds the connection".format(tools[0]))
        if item["remote_port"] in ODD_PORTS:
            strong.append("port {} is a favourite of remote-control tools".format(item["remote_port"]))
        if item["remote_port"] not in settings["allowed_ports"]:
            weak.append("port {} is not on the list of expected ports".format(item["remote_port"]))
        if not strong and not weak:
            continue
        key = (item["process"], item["remote"], item["remote_port"])
        first_time = key not in seen
        seen[key] = now
        if not first_time:
            continue
        reasons = strong + weak
        trying = item["state"] == "SYN-SENT"
        holder = tools[0] if tools else item["process"]    # several programs can share a connection: name the shell when one is among them
        events.append({
            "tag": "connection", "check": "connections", "severity": "high" if strong else "medium",
            "process": holder or "unknown", "processes": item["processes"], "pid": item["pid"], "remote": item["remote"], "port": item["remote_port"],
            "state": "trying to connect" if trying else "connected", "reasons": reasons,
            "summary": "{} {} {} port {}: {}".format(holder or "an unknown program", "is trying to reach" if trying else "is connected to", item["remote"], item["remote_port"], "; ".join(reasons)),
        })
    for key in [key for key, last in seen.items() if last < now - FORGET_AFTER]:
        del seen[key]


# ---- the beacon -------------------------------------------------------------------------------
def beacon(config):
    """Salt calls this at every check. Return a list of events; an empty list means nothing to report."""
    settings = _settings(config)
    now = time.time()
    events = []
    steps = (
        ("logins", _check_logins), ("logins", _check_failed_logins),
        ("scripts", _check_scripts), ("browsing", _check_browsing), ("connections", _check_connections),
    )
    for name, check in steps:
        if name not in settings["checks"]:
            continue
        try:
            check(settings, events, now)
        except Exception as err:  # pylint: disable=broad-except
            # One check that fails must not silence the others.
            log.error("The %s check of the anomaly_watch beacon failed: %s", name, err, exc_info=True)
    if len(events) > MAX_EVENTS:
        dropped = len(events) - MAX_EVENTS
        events = events[:MAX_EVENTS]
        events.append({"tag": "more", "severity": "high", "dropped": dropped, "reasons": ["too much at once"], "summary": "{} more findings were left out of this check".format(dropped)})
    return events
