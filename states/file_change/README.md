# File Change

A sample use case for beacons and reactors: **`/etc/ssh/sshd_config` is kept
as a known good copy, and Salt puts it back when someone changes it.**

> **Read `map.jinja` before you apply this.** The known good file replaces the
> sshd_config of the minion. Two of its values decide who can still log in
> over SSH: `permit_root_login` and `password_authentication`. Both are `yes`
> here, so that a lab where VRMachine logs in with a password keeps working.
> For a hardened machine set `permit_root_login` to `prohibit-password` or
> `no`, and `password_authentication` to `no`, once every user who needs to
> log in has an SSH key. A wrong value there locks you out.

## How it works

1. `init.sls` writes `/etc/ssh/sshd_config` from the template
   `files/config/sshd_config.jinja`. sshd checks the new file first
   (`sshd -t`); a file it rejects is not put in place. The file that was
   there is kept on the minion under `/var/cache/salt/minion/file_backup`.
   A running sshd reads the settings again; open sessions stay open.
2. `beacon.sls` installs the Python module `pyinotify` into Salt's own
   Python (from pypi.org) and switches on Salt's **inotify** beacon under the
   name `file_change`. It watches the folder `/etc/ssh`, because editors and
   `sed -i` replace a file with a new one, which a watch on the file alone
   would miss.
3. A change sends an event with the tag
   `salt/beacon/<minion id>/file_change/<path>`; its data has the path of the
   file and what happened to it.
4. On the master, the reactor file answers only events for
   `/etc/ssh/sshd_config`: it applies the state again on the minion that sent
   the event. The file is put back, and a line is written to
   `/var/log/file-change.log` on the minion.

Salt's own write of the file is not reported as a change
(`disable_during_state_run`), so there is no loop.

## What the known good file sets

| Setting | Value |
|---|---|
| `PermitRootLogin`, `PasswordAuthentication` | from `map.jinja` (see the warning above) |
| `PubkeyAuthentication` | yes |
| `PermitEmptyPasswords`, `HostbasedAuthentication`, `KbdInteractiveAuthentication` | no |
| `IgnoreRhosts`, `StrictModes`, `UsePAM` | yes |
| `MaxAuthTries` / `LoginGraceTime` | 4 / 60 seconds |
| `MaxSessions` / `MaxStartups` | 10 / 10:30:60 |
| `X11Forwarding`, `AllowAgentForwarding`, `AllowTcpForwarding`, `PermitTunnel`, `GatewayPorts`, `PermitUserEnvironment` | no |
| `ClientAliveInterval` / `ClientAliveCountMax` | 300 / 2 (a quiet session ends after 10 minutes) |
| `LogLevel` | VERBOSE (the key used for a login is logged) |

The line `Include /etc/ssh/sshd_config.d/*.conf` stays, as on Ubuntu. sshd
uses the first value it reads, so a file in that folder wins over this file.
Set `include_dropins` to `False` in `map.jinja` to leave it out. Ciphers, key
exchange and MACs are left at the defaults of OpenSSH.

## The files

| File here | On the master | What it is |
|---|---|---|
| `init.sls` | `/srv/salt/file_change/init.sls` | The state that writes the file |
| `map.jinja` | `/srv/salt/file_change/map.jinja` | The values of the file, and what differs per operating system |
| `beacon.sls` | `/srv/salt/file_change/beacon.sls` | Installs pyinotify and switches the beacon on |
| `undo.sls` | `/srv/salt/file_change/undo.sls` | Switches the beacon off |
| `files/config/sshd_config.jinja` | `/srv/salt/file_change/files/config/sshd_config.jinja` | The known good sshd_config |
| `files/scripts/record.sh` | `/srv/salt/file_change/files/scripts/record.sh` | Writes the log line |
| `reactor/file_change.sls` | `/srv/reactor/file_change.sls` | The reactor file |

## Set it up

In VRMachine: State Builder, step 1, "Sample use cases", press
**Put File Change on the master**. Leave "Also connect the event" ticked; that
writes the reactor mapping and restarts salt-master. Nothing is applied to a
minion yet.

By hand, on the master:

```
cp -r file_change /srv/salt/
mkdir -p /srv/reactor
mv /srv/salt/file_change/reactor/file_change.sls /srv/reactor/
```

and in `/etc/salt/master.d/reactor.conf`, followed by
`systemctl restart salt-master`:

```yaml
reactor:
  - 'salt/beacon/*/file_change/*':
    - /srv/reactor/file_change.sls
```

Then apply it to a minion:

```
salt '<minion>' state.apply file_change
```

## Try it

On the minion, change the file:

```
echo "PermitEmptyPasswords yes" >> /etc/ssh/sshd_config
```

Within a few seconds the event appears on the master's event bus, the state
runs, and the line is gone again. `tail /var/log/file-change.log` shows when.
Deleting the file, replacing it, or changing its permissions is answered the
same way.

## Good to know

- The minion needs Internet access once, to install pyinotify. Without it the
  beacon state fails and says so; the file is still written.
- To change the known good file, change the template or `map.jinja` on the
  master and apply the state. Do not edit the file on the minion.
- The pattern works for any file: change `config_file` and `watch_dir` in
  `map.jinja`, the template, and the path in the reactor file.
