# states

State files saved from VRMachine with **Git-Save** live here, so they are part
of this repository.

In the State Builder, tick "states folder" next to the editor and press
**Git-Save**. The file in the editor is written to this folder, and if you run
VRMachine from a Git clone of the repository it is committed and pushed.

| On the master | Here |
|---|---|
| `/srv/salt/web/init.sls` | `states/web/init.sls` |
| `/srv/salt/beacons/disk.sls` | `states/beacons/disk.sls` |
| `/srv/salt/orch/deploy.sls` | `states/orch/deploy.sls` |
| `/srv/pillar/app.sls` | `states/_pillar/app.sls` |
| `/srv/reactor/restart.sls` | `states/_reactor/restart.sls` |
| `/srv/salt/_beacons/mine.py` | `states/_beacons/mine.py` |

## Sample use cases

| Use case | What it shows | Start here |
|---|---|---|
| **Custom Event App** | A custom beacon sends a custom event, and a reactor runs `fix.sh` from the state files on the minion that sent it. With a state file, a map.jinja, the beacon module and the reactor file. | [custom_event_app/README.md](custom_event_app/README.md) |
| **Config Tamper** | Salt's service beacon with `onchangeonly` reports that the SSH service was started, and a reactor applies the baseline again, which keeps SSH switched off. **Switches SSH off on the minion; read its README first.** | [config_tamper/README.md](config_tamper/README.md) |
| **File Change** | Salt's inotify beacon reports a change to `/etc/ssh/sshd_config`, and a reactor puts a known good, hardened copy back. | [file_change/README.md](file_change/README.md) |

Step 1 of the State Builder puts a sample use case on the master in one
click ("Sample use cases").

Config Tamper and File Change keep all their files in their own folder,
the reactor file too (`reactor/`). On the master a reactor file belongs in
`/srv/reactor`; the State Builder puts it there.

Read a file before you commit it: a state can hold passwords or keys, and
those do not belong in a repository.
