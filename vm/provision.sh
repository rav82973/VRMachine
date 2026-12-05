#!/usr/bin/env bash
#
# provision.sh - turn a fresh Ubuntu VM into the lab's Salt master or Salt minion.
#
# Usage:   sudo env ROLE=master bash provision.sh
#          sudo env ROLE=minion MASTER_IP=<ip> bash provision.sh
#
# Options (environment variables):
#   ROLE=master|minion          required
#   SALT_LTS=3008|3006          Salt LTS line to pin (default: 3008)
#   ROOT_PASSWORD_FILE=<path>   file whose first line is the root password to set.
#                               Root SSH password login is switched on with it.
#                               The file is deleted after use.
#   LAB_USER=<name>             the account cloud-init created (for example demouser)
#   LAB_PASSWORD_FILE=<path>    file whose first line is that account's password.
#                               SSH password login is switched on with it.
#                               The file is deleted after use.
#   master only:
#     AUTOSIGN=<pattern>        minion ids whose keys are accepted automatically
#                               (default: salt-minion*)
#   minion only:
#     MASTER_IP=<ip>            the master's current IP address
#     MASTER_HOST=<name>        the master's DNS name; used instead of the IP when it
#                               resolves to MASTER_IP (it survives IP changes)
#     MINION_ID=<id>            minion id (default: this machine's short hostname)
#
# Safe to run again: each step overwrites or re-checks its own result.

set -euo pipefail

ROLE="${ROLE:-}"
SALT_LTS="${SALT_LTS:-3008}"
ROOT_PASSWORD_FILE="${ROOT_PASSWORD_FILE:-}"
LAB_USER="${LAB_USER:-}"
LAB_PASSWORD_FILE="${LAB_PASSWORD_FILE:-}"
AUTOSIGN="${AUTOSIGN:-salt-minion*}"
MASTER_IP="${MASTER_IP:-}"
MASTER_HOST="${MASTER_HOST:-}"
MINION_ID="${MINION_ID:-$(hostname -s)}"

# Salt's packages moved from repo.saltproject.io to packages.broadcom.com.
# These are the locations the current Salt install guide uses.
KEY_URL="https://packages.broadcom.com/artifactory/api/security/keypair/SaltProjectKey/public"
SOURCES_URL="https://github.com/saltstack/salt-install-guide/releases/latest/download/salt.sources"
KEYRING="/etc/apt/keyrings/salt-archive-keyring.pgp"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_SRC="${SCRIPT_DIR}/salt"
APT_OPTS=(-y -o DPkg::Lock::Timeout=300)

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# wait_for <seconds> <what we are waiting for> <command...>
wait_for() {
    local limit="$1" what="$2" waited=0
    shift 2
    until "$@" >/dev/null 2>&1; do
        if (( waited >= limit )); then
            die "timed out after ${limit}s waiting for ${what}"
        fi
        sleep 3
        waited=$((waited + 3))
    done
}

# port_open <host> <port>   true when a TCP connection succeeds within 3 seconds
port_open() { timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }

master_listening() { [[ "$(ss -ltn)" =~ :4506[[:space:]] ]]; }

minion_accepted() {
    local out
    out="$(timeout 45 salt-call --log-level=quiet test.ping 2>/dev/null)" || true
    [[ "${out}" == *True* ]]
}

# ---------------------------------------------------------------------------
# Steps shared by both roles
# ---------------------------------------------------------------------------
# read_secret <file>   prints the first line of the file, then deletes the file
read_secret() {
    local file="$1" value
    value="$(head -n 1 "${file}")"
    rm -f -- "${file}"
    printf '%s' "${value%$'\r'}"
}

# Sets the passwords that were handed over as files and allows SSH password logins.
# cloud-init only creates the lab account; its password is set here, where a
# failure is visible and stops the build.
set_login_access() {
    local permit_root="" password changed=0
    if [[ -n "${LAB_USER}" && -n "${LAB_PASSWORD_FILE}" && -f "${LAB_PASSWORD_FILE}" ]]; then
        id "${LAB_USER}" >/dev/null 2>&1 || die "the user '${LAB_USER}' does not exist; cloud-init should have created it"
        log "Setting the password of '${LAB_USER}'"
        password="$(read_secret "${LAB_PASSWORD_FILE}")"
        [[ -n "${password}" ]] || die "the password file for '${LAB_USER}' is empty"
        printf '%s:%s\n' "${LAB_USER}" "${password}" | chpasswd
        changed=1
    fi
    if [[ -n "${ROOT_PASSWORD_FILE}" && -f "${ROOT_PASSWORD_FILE}" ]]; then
        log "Setting the root password"
        password="$(read_secret "${ROOT_PASSWORD_FILE}")"
        [[ -n "${password}" ]] || die "the root password file is empty"
        printf 'root:%s\n' "${password}" | chpasswd
        permit_root="PermitRootLogin yes"
        changed=1
    fi
    if (( ! changed )); then
        log "No password files given; passwords and SSH settings are left alone"
        return 0
    fi

    log "Allowing SSH logins with a password"
    # The 01- prefix makes this file win over the cloud image's own settings.
    install -d -m 755 /etc/ssh/sshd_config.d
    cat >/etc/ssh/sshd_config.d/01-vrmachine.conf <<EOF
# Written by provision.sh for the VRMachine lab.
PasswordAuthentication yes
${permit_root}
EOF
    sshd -t
    systemctl restart ssh
}

add_salt_repo() {
    log "Installing prerequisites"
    apt-get "${APT_OPTS[@]}" update
    apt-get "${APT_OPTS[@]}" install curl gnupg ca-certificates

    log "Adding the Salt Project package repository"
    local tmp
    tmp="$(mktemp -d)"
    install -d -m 755 /etc/apt/keyrings
    curl -fsSL --retry 3 "${KEY_URL}" -o "${tmp}/salt.key"
    if grep -qa 'BEGIN PGP PUBLIC KEY BLOCK' "${tmp}/salt.key"; then
        gpg --dearmor <"${tmp}/salt.key" >"${tmp}/salt.pgp"    # apt wants the binary form
    else
        cp "${tmp}/salt.key" "${tmp}/salt.pgp"
    fi
    install -m 644 "${tmp}/salt.pgp" "${KEYRING}"
    curl -fsSL --retry 3 "${SOURCES_URL}" -o "${tmp}/salt.sources"
    install -m 644 "${tmp}/salt.sources" /etc/apt/sources.list.d/salt.sources
    rm -rf "${tmp}"

    # Stay on one LTS line so "apt upgrade" never jumps to a new major version.
    cat >/etc/apt/preferences.d/salt-pin-1001 <<EOF
Package: salt-*
Pin: version ${SALT_LTS}.*
Pin-Priority: 1001
EOF
    apt-get "${APT_OPTS[@]}" update
}

# ---------------------------------------------------------------------------
# Master
# ---------------------------------------------------------------------------
setup_master() {
    log "Installing salt-master (${SALT_LTS} LTS)"
    apt-get "${APT_OPTS[@]}" install salt-master

    log "Configuring automatic key acceptance for minions named '${AUTOSIGN}'"
    install -d -m 755 /etc/salt/master.d
    cat >/etc/salt/master.d/lab.conf <<'EOF'
# Written by provision.sh
# A minion whose id matches a line in the autosign file has its key accepted
# automatically. Every other minion still waits for "salt-key -a".
autosign_file: /etc/salt/autosign.conf

# /srv/salt can be a Git working folder (VRMachine's Git tab). Keep .git out of
# the files the master serves to minions.
file_ignore_regex:
  - '/\.git($|/)'
EOF
    printf '%s\n' "${AUTOSIGN}" >/etc/salt/autosign.conf
    chmod 644 /etc/salt/master.d/lab.conf /etc/salt/autosign.conf

    if [[ -d "${STATE_SRC}" ]]; then
        log "Copying the sample states to /srv/salt"
        install -d -m 755 /srv/salt
        cp -r "${STATE_SRC}/." /srv/salt/
        chmod -R a+rX /srv/salt    # the master runs as the unprivileged "salt" user
    fi

    # Ubuntu cloud images ship with the firewall off. If someone turned it on,
    # keep the two Salt ports open: 4505 (publish) and 4506 (returns).
    if command -v ufw >/dev/null 2>&1 && [[ "$(ufw status)" == *"Status: active"* ]]; then
        log "Firewall is active; allowing ports 4505 and 4506"
        ufw allow 4505:4506/tcp
    fi

    log "Starting salt-master"
    systemctl enable salt-master
    systemctl restart salt-master
    wait_for 90 "salt-master to listen on port 4506" master_listening

    log "The master is ready"
    salt --version
}

# ---------------------------------------------------------------------------
# Minion
# ---------------------------------------------------------------------------
setup_minion() {
    [[ -n "${MASTER_IP}" || -n "${MASTER_HOST}" ]] || die "set MASTER_IP (and optionally MASTER_HOST) for ROLE=minion"
    [[ "${MINION_ID}" =~ ^[A-Za-z0-9._-]+$ ]] || die "MINION_ID may only contain letters, digits, dots, dashes and underscores"

    # Prefer the DNS name when it points at the master's current IP: it keeps
    # working when Hyper-V hands out new addresses after a Windows restart.
    local master_addr="${MASTER_IP}" resolved=""
    if [[ -n "${MASTER_HOST}" ]]; then
        resolved="$(getent ahostsv4 "${MASTER_HOST}" 2>/dev/null | awk 'NR==1 {print $1}')" || true
        if [[ -n "${resolved}" && ( -z "${MASTER_IP}" || "${resolved}" == "${MASTER_IP}" ) ]]; then
            master_addr="${MASTER_HOST}"
        fi
    fi
    [[ "${master_addr}" =~ ^[A-Za-z0-9.-]+$ ]] || die "the master address '${master_addr}' is not a valid host name or IP"

    log "Checking that the master (${master_addr}) is reachable on ports 4505 and 4506"
    local port
    for port in 4505 4506; do
        port_open "${master_addr}" "${port}" || die "cannot reach ${master_addr} on port ${port}; is salt-master running and the port open?"
    done

    log "Installing salt-minion (${SALT_LTS} LTS)"
    apt-get "${APT_OPTS[@]}" install salt-minion

    log "Pointing the minion at the master (minion id: ${MINION_ID})"
    install -d -m 755 /etc/salt/minion.d
    cat >/etc/salt/minion.d/lab.conf <<EOF
# Written by provision.sh
master: ${master_addr}
id: ${MINION_ID}
EOF
    # If the master VM was rebuilt it has a new key; forget the old one.
    rm -f /etc/salt/pki/minion/minion_master.pub

    log "Starting salt-minion"
    systemctl enable salt-minion
    systemctl restart salt-minion

    log "Waiting for the master to accept this minion's key automatically"
    wait_for 180 "the master to accept the key of '${MINION_ID}'" minion_accepted

    log "The minion is connected to ${master_addr}"
    salt-call --version
}

# ---------------------------------------------------------------------------
[[ ${EUID} -eq 0 ]] || die "run this script with sudo"
grep -qi '^ID=ubuntu' /etc/os-release 2>/dev/null || die "this script is written for Ubuntu"
[[ "${ROLE}" == "master" || "${ROLE}" == "minion" ]] || die "set ROLE=master or ROLE=minion"
[[ "${SALT_LTS}" =~ ^30[0-9]{2}$ ]] || die "SALT_LTS must look like 3008 or 3006"

export DEBIAN_FRONTEND=noninteractive

set_login_access
add_salt_repo
if [[ "${ROLE}" == "master" ]]; then
    setup_master
else
    setup_minion
fi
