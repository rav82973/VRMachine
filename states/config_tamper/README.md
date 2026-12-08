# Config Tamper

A sample use case for beacons and reactors: **the SSH service is kept
switched off, and Salt switches it off again when someone starts it.**

> **Warning: this switches SSH off on the minion.** After you apply it, nobody
> can log in to that machine over SSH, and VRMachine's own SSH connection to it
> (the terminal, the checks that log in) stops working. Salt keeps working,
> because the minion talks to the master on Salt's own ports. Apply it only to
> a machine you manage through Salt, never to the Salt master, and keep the
> virtual machine's console at hand. Undo it with
> `salt '<minion>' state.apply config_tamper.undo`.

## How it works

1. `init.sls` is the baseline: the SSH service is stopped and not started at
   boot. On Ubuntu the socket `ssh.socket`, which would start SSH on the first
   connection, is stopped too.
2. `beacon.sls` switches on Salt's **service** beacon under the name
   `config_tamper`, with `onchangeonly: True`. The minion checks the service
   every 5 seconds and sends an event only when it starts or stops.
3. The event has the tag `salt/beacon/<minion id>/config_tamper/<service>` and
   says whether the service is running.
4. On the master, the reactor file reads the event. When the service is
   running, it applies the baseline again on the minion that sent the event.
   SSH is stopped within a few seconds, and a line is written to
   `/var/log/config-tamper.log` on the minion.

## The files

| File here | On the master | What it is |
|---|---|---|
| `init.sls` | `/srv/salt/config_tamper/init.sls` | The baseline state |
| `map.jinja` | `/srv/salt/config_tamper/map.jinja` | Service name per operating system (`ssh` on Ubuntu and Debian, `sshd` on the Red Hat family), check interval, log file |
| `beacon.sls` | `/srv/salt/config_tamper/beacon.sls` | Switches the beacon on |
| `undo.sls` | `/srv/salt/config_tamper/undo.sls` | Switches the beacon off and SSH on again |
| `files/scripts/record.sh` | `/srv/salt/config_tamper/files/scripts/record.sh` | Writes the log line |
| `reactor/config_tamper.sls` | `/srv/reactor/config_tamper.sls` | The reactor file |

## Set it up

In VRMachine: State Builder, step 1, "Sample use cases", press
**Put Config Tamper on the master**. Leave "Also connect the event" ticked; that
writes the reactor mapping and restarts salt-master. Nothing is applied to a
minion yet.

By hand, on the master:

```
cp -r config_tamper /srv/salt/
mkdir -p /srv/reactor
mv /srv/salt/config_tamper/reactor/config_tamper.sls /srv/reactor/
```

and in `/etc/salt/master.d/reactor.conf`, followed by
`systemctl restart salt-master`:

```yaml
reactor:
  - 'salt/beacon/*/config_tamper/*':
    - /srv/reactor/config_tamper.sls
```

Then apply the baseline to one minion:

```
salt '<minion>' state.apply config_tamper
```

## Try it

Watch the event bus on the master (`salt-run state.event pretty=True`, or the
event view in VRMachine). On the minion's console, start SSH:

```
systemctl start ssh
```

Within about 10 seconds you see an event with `running: true`, the baseline
is applied, and an event with `running: false` follows. `systemctl is-active
ssh` says `inactive` again, and `/var/log/config-tamper.log` has a new line.

## Change it

The same pattern keeps any service in a known state. Put another service
name in `map.jinja` (or in pillar under `config_tamper`), and use
`service.running` instead of `service.dead` in `init.sls` to keep a service
on instead of off; the reactor then acts on `running: false`.
