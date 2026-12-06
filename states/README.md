# states

State files saved from VRMachine with **Git-Save** live here, so they are part
of this repository.

In the State Builder, tick "states folder" next to the editor and press
**Git-Save**. The file in the editor is written to this folder, and if you run
VRMachine from a Git clone of the repository it is committed as well. Nothing
is pushed for you.

| On the master | Here |
|---|---|
| `/srv/salt/web/init.sls` | `states/web/init.sls` |
| `/srv/salt/beacons/disk.sls` | `states/beacons/disk.sls` |
| `/srv/salt/orch/deploy.sls` | `states/orch/deploy.sls` |
| `/srv/pillar/app.sls` | `states/_pillar/app.sls` |
| `/srv/reactor/restart.sls` | `states/_reactor/restart.sls` |

Read a file before you commit it: a state can hold passwords or keys, and
those do not belong in a repository.
