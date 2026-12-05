#!/usr/bin/env bash
#
# test-lab.sh - smoke tests for the two-VM Salt lab. Run it on the master VM.
#
# Usage:   sudo bash test-lab.sh
# Options (environment variables):
#   MINION_ID=<name>     minion to test (default: salt-minion)
#   LAB_USER=<name>      login created by cloud-init; adds checks for it on both VMs
#   SALT_TIMEOUT=<sec>   how long each salt call waits for the minion (default: 30)
#
# Exit code: 0 when every test passes, 1 when any test fails, 2 when it cannot start.
# That makes it usable as a CI step later.

# shellcheck disable=SC2329    # the t_* functions are called through run_test
set -uo pipefail    # no "-e" on purpose: one failing test must not stop the run

MINION_ID="${MINION_ID:-salt-minion}"
SALT_TIMEOUT="${SALT_TIMEOUT:-30}"
LAB_USER="${LAB_USER:-}"
STATE="labtest"
MANAGED_FILE="/opt/saltlab/managed-by-salt.txt"

[[ ${EUID} -eq 0 ]] || { echo "ERROR: run this script with sudo" >&2; exit 2; }

PY="$(command -v python3 || true)"
[[ -n "${PY}" ]] || PY="/opt/saltstack/salt/bin/python3"    # Salt ships its own Python
[[ -x "${PY}" ]] || { echo "ERROR: python3 not found" >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
OUT="${WORK}/out.json"
ERR="${WORK}/err.txt"
CHECKER="${WORK}/check.py"

# ---------------------------------------------------------------------------
# Python helper: reads the JSON that salt printed and checks one expectation.
# ---------------------------------------------------------------------------
cat >"${CHECKER}" <<'PYEOF'
import json
import sys


def fail(message):
    print(message)
    sys.exit(1)


def state_rows(ret):
    """Return the per-state results, failing if any state did not succeed."""
    if not isinstance(ret, dict) or not ret:
        fail("the state run returned no per-state results: %r" % (ret,))
    rows = [row for row in ret.values() if isinstance(row, dict)]
    bad = [row for row in rows if row.get("result") is not True]
    if bad or len(rows) != len(ret):
        lines = ["state %s failed: %s" % (row.get("__id__", "?"), row.get("comment", "")) for row in bad]
        fail("\n".join(lines) or "unexpected state output: %r" % (ret,))
    return rows


def main():
    mode, path, minion = sys.argv[1:4]
    extra = sys.argv[4:]
    with open(path) as handle:
        text = handle.read()
    try:
        data = json.loads(text)
    except ValueError:
        fail("expected JSON from salt, got: %s" % (text.strip()[:300] or "<nothing>"))
    if not isinstance(data, dict):
        fail("unexpected salt output: %r" % (data,))

    if mode == "accepted":    # output of: salt-key --out=json -L ("minions" = accepted keys)
        if minion not in data.get("minions", []):
            fail("the key for %s is not accepted; salt-key shows %r" % (minion, data))
        return

    if minion not in data:
        fail("no return from minion %s; salt printed %r" % (minion, data))
    ret = data[minion]

    if mode == "value":       # print the minion's answer, for use in a later test
        print(ret)
    elif mode == "true":
        if ret is not True:
            fail("expected True, got %r" % (ret,))
    elif mode == "equals":
        if str(ret).strip() != extra[0]:
            fail("expected %r, got %r" % (extra[0], ret))
    elif mode == "nonempty":
        if not str(ret).strip() or isinstance(ret, (dict, list)):
            fail("expected a value, got %r" % (ret,))
    elif mode == "contains":
        if not isinstance(ret, list) or extra[0] not in ret:
            fail("%r not found in %r" % (extra[0], ret))
    elif mode == "result-true":    # modules that answer {"result": true, "comment": "..."}
        if not isinstance(ret, dict) or ret.get("result") is not True:
            fail("expected result true, got %r" % (ret,))
    elif mode == "state-ok":
        state_rows(ret)
    elif mode == "state-changed":
        changed = [row.get("__id__", "?") for row in state_rows(ret) if row.get("changes")]
        if len(changed) != int(extra[0]):
            fail("expected %s changed state(s), got %d: %s" % (extra[0], len(changed), ", ".join(changed) or "none"))
    else:
        fail("unknown check mode %r" % (mode,))


main()
PYEOF

# ---------------------------------------------------------------------------
# Tiny test framework
# ---------------------------------------------------------------------------
passed=0
failed=0

section() { printf '\n%s\n' "$1"; }

# run_test "<description>" <command...>   PASS when the command exits 0
run_test() {
    local desc="$1" detail
    shift
    if detail="$("$@" 2>&1)"; then
        passed=$((passed + 1))
        printf '  PASS  %s\n' "${desc}"
    else
        failed=$((failed + 1))
        printf '  FAIL  %s\n' "${desc}"
        if [[ -n "${detail}" ]]; then
            printf '%s\n' "${detail}" | tail -n 5 | sed 's/^/          /'
        fi
        return 1
    fi
}

# salt_fn <function> [args...]   run it on the minion; the JSON answer lands in ${OUT}
salt_fn() {
    salt --out=json --static --timeout="${SALT_TIMEOUT}" "${MINION_ID}" "$@" >"${OUT}" 2>"${ERR}"
    return 0    # salt's own exit code is ignored; expect() judges the answer
}

# expect <mode> [value]   check ${OUT} with the Python helper
expect() {
    if [[ ! -s "${OUT}" ]]; then
        echo "salt printed nothing. stderr was:"
        cat "${ERR}"
        return 1
    fi
    "${PY}" "${CHECKER}" "$1" "${OUT}" "${MINION_ID}" "${@:2}"
}

# sshd_allows_root   reads "sshd -T" output on stdin
sshd_allows_root() {
    local cfg
    cfg="$(cat)"
    [[ "${cfg}" == *"permitrootlogin yes"* && "${cfg}" == *"passwordauthentication yes"* ]]
}

# ---------------------------------------------------------------------------
# The tests
# ---------------------------------------------------------------------------
# Master VM (this machine)
t_cli()            { command -v salt salt-key salt-run >/dev/null; }
t_active()         { systemctl is-active --quiet "$1"; }
t_enabled()        { systemctl is-enabled --quiet "$1"; }
t_port()           { [[ "$(ss -ltn)" =~ :${1}[[:space:]] ]]; }
t_autosign()       { grep -q '^autosign_file:' /etc/salt/master.d/lab.conf && [[ -s /etc/salt/autosign.conf ]]; }
t_root_pw_local()  { [[ "$(passwd -S root | awk '{print $2}')" == "P" ]]; }
t_root_ssh_local() { sshd -T 2>/dev/null | sshd_allows_root; }

# The login that cloud-init creates (only checked when LAB_USER is set)
t_cloudinit_local()  { [[ "$(cloud-init status 2>/dev/null)" == *"status: done"* ]]; }
t_user_pw_local()    { [[ "$(passwd -S "${LAB_USER}" | awk '{print $2}')" == "P" ]]; }
t_user_sudo_local()  { sudo -n -u "${LAB_USER}" sudo -n true; }    # the user can become root without a password
t_cloudinit_minion() { salt_fn cmd.run "cloud-init status | grep -c 'status. done'"; expect equals 1; }
t_user_pw_minion()   { salt_fn cmd.run "passwd -S ${LAB_USER} | awk '{print \$2}'"; expect equals P; }
t_user_sudo_minion() { salt_fn cmd.run "sudo -n -u ${LAB_USER} sudo -n true && echo ok"; expect equals ok; }

# Minion VM (through Salt)
t_key()            { salt-key --out=json -L >"${OUT}" 2>"${ERR}"; expect accepted; }
t_ping()           { salt_fn test.ping; expect true; }
t_versions()       { local v; v="$(salt --version | awk '{print $2}')"; salt_fn test.version; expect equals "${v}"; }
t_grain_os()       { salt_fn grains.get os; expect equals Ubuntu; }
t_cmd_run()        { salt_fn cmd.run 'echo salt-lab-ok'; expect equals salt-lab-ok; }
t_link() {    # the minion opens a TCP connection to the master address it is configured with
    local master
    salt_fn config.get master
    master="$(expect value)" || { echo "${master}"; return 1; }
    salt_fn network.connect "${master}" "$1"
    expect result-true
}
t_root_pw_minion()  { salt_fn cmd.run "passwd -S root | awk '{print \$2}'"; expect equals P; }
t_root_ssh_minion() { salt_fn cmd.run "sshd -T 2>/dev/null | grep -Ec '^(permitrootlogin|passwordauthentication) yes\$'"; expect equals 2; }

# States
t_fileserver()     { salt_fn cp.list_states; expect contains "${STATE}"; }
t_apply()          { salt_fn state.apply "${STATE}"; expect state-ok; }
t_idempotent()     { salt_fn state.apply "${STATE}"; expect state-changed 0; }
t_package()        { salt_fn pkg.version tree; expect nonempty; }
t_file() {
    salt_fn cmd.run "grep -q 'managed by Salt' ${MANAGED_FILE} && grep -q 'Minion:[[:space:]]${MINION_ID}' ${MANAGED_FILE} && echo ok"
    expect equals ok
}
t_drift() {
    salt_fn cmd.run "echo 'edited by hand' > ${MANAGED_FILE}"
    salt_fn state.apply "${STATE}"
    expect state-changed 1 && t_file
}

echo "Salt lab smoke tests (master: $(hostname -s), minion: ${MINION_ID})"

section "Master VM"
run_test "salt, salt-key and salt-run are on the PATH" t_cli
run_test "salt-master service is running" t_active salt-master
run_test "salt-master starts at boot" t_enabled salt-master
run_test "master listens on port 4505 (publish)" t_port 4505
run_test "master listens on port 4506 (returns)" t_port 4506
run_test "automatic key acceptance is configured" t_autosign
run_test "root has a password" t_root_pw_local
run_test "root can log in over SSH with a password" t_root_ssh_local
if [[ -n "${LAB_USER}" ]]; then
    run_test "cloud-init finished without errors" t_cloudinit_local
    run_test "user '${LAB_USER}' has a password" t_user_pw_local
    run_test "user '${LAB_USER}' has full sudo rights" t_user_sudo_local
fi

section "Minion VM"
run_test "minion key was accepted on the master" t_key
minion_up=1
run_test "minion answers test.ping" t_ping || minion_up=0

if (( minion_up )); then
    run_test "master and minion run the same Salt version" t_versions
    run_test "grains work (os is Ubuntu)" t_grain_os
    run_test "remote execution works (cmd.run)" t_cmd_run
    run_test "minion reaches the master on port 4505" t_link 4505
    run_test "minion reaches the master on port 4506" t_link 4506
    run_test "root has a password" t_root_pw_minion
    run_test "root can log in over SSH with a password" t_root_ssh_minion
    if [[ -n "${LAB_USER}" ]]; then
        run_test "cloud-init finished without errors" t_cloudinit_minion
        run_test "user '${LAB_USER}' has a password" t_user_pw_minion
        run_test "user '${LAB_USER}' has full sudo rights" t_user_sudo_minion
    fi

    section "States (applied to the minion through the master)"
    run_test "master serves the '${STATE}' state" t_fileserver
    run_test "state.apply ${STATE} succeeds" t_apply
    run_test "second run changes nothing (idempotent)" t_idempotent
    run_test "package from the state is installed (tree)" t_package
    run_test "managed file has the expected content" t_file
    run_test "Salt repairs a hand-edited file (drift)" t_drift
else
    section "States"
    echo "  SKIP  the minion does not answer, so the remaining tests were not run"
fi

printf '\n%d passed, %d failed\n' "${passed}" "${failed}"
if (( failed > 0 )); then
    exit 1
fi
exit 0
