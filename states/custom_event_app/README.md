# Custom Event App

A sample use case: an app that repairs itself. A custom beacon on the minion
watches the app, sends a custom event to the master when it breaks, and a
reactor answers by running a script on that minion.

```
minion                                   master
------                                   ------
beacon custom_event_app
  reads /opt/custom-event-app/app.status
  it no longer says "ok"
        |
        |  event  salt/beacon/<minion id>/custom_event_app/broken
        +--------------------------------> reactor.conf matches the tag
                                           /srv/reactor/custom_event_app.sls
        <--------------------------------+   local.cmd.script
fix.sh runs, puts "ok" back,                 salt://custom_event_app/files/scripts/fix.sh
writes a line to the log
        |
        |  event  salt/beacon/<minion id>/custom_event_app/recovered
        +-------------------------------->  (shown on the event bus)
```

## The files

| In this repository | On the master | What it is |
|---|---|---|
| `states/custom_event_app/init.sls` | `/srv/salt/custom_event_app/init.sls` | The state: app folder, status file, settings file, and the beacon |
| `states/custom_event_app/map.jinja` | `/srv/salt/custom_event_app/map.jinja` | Paths per operating system family, the healthy text, the check interval |
| `states/custom_event_app/beacon.sls` | `/srv/salt/custom_event_app/beacon.sls` | Switches the custom beacon on, with values from map.jinja |
| `states/custom_event_app/files/scripts/fix.sh` | `/srv/salt/custom_event_app/files/scripts/fix.sh` | The repair script the reactor runs. Sample content: replace the marked part with your own repair |
| `states/custom_event_app/files/config/settings.env.jinja` | `/srv/salt/custom_event_app/files/config/settings.env.jinja` | Template of the settings file that tells fix.sh where things are |
| `states/_beacons/custom_event_app.py` | `/srv/salt/_beacons/custom_event_app.py` | The custom beacon module (Python) |
| `states/_reactor/custom_event_app.sls` | `/srv/reactor/custom_event_app.sls` | The reactor file |

## Put it on the master

**With VRMachine:** State Builder, step 1, "Sample use cases", then
"Put Custom Event App on the master". It copies the seven files and, when the
box is ticked, connects the event to the reactor file and restarts
salt-master.

**By hand:** copy the files to the paths in the table, add this to
`/etc/salt/master.d/reactor.conf` and restart salt-master:

```yaml
reactor:
  - 'salt/beacon/*/custom_event_app/broken':
    - /srv/reactor/custom_event_app.sls
```

## Try it

```bash
# on the master: set the app up on a minion and switch the beacon on
salt '<minion>' state.apply custom_event_app

# on the minion: break the app
echo down > /opt/custom-event-app/app.status

# a few seconds later it says "ok" again, and the log has a line
cat /opt/custom-event-app/app.status
cat /var/log/custom-event-app.log
```

The event bus in VRMachine shows `custom_event_app ... broken`, the
`cmd.script` the reactor sent, and `recovered`.

## Make it yours

- **What counts as broken:** the beacon compares the status file with
  `healthy_text`. Change `beacon()` in `_beacons/custom_event_app.py` to
  check anything else: a port, a process, the answer of a URL.
- **The repair:** edit the part marked SAMPLE in `fix.sh`.
- **Paths and timing:** `map.jinja`, or pillar under the key
  `custom_event_app`.

Tested on Ubuntu 24.04 with Salt 3008.6: the beacon reported the break within
its 5-second interval and fix.sh had repaired it one second later.
