# VRMachine 1.5-Beta

VRMachine is a small Salt lab that runs on your own Windows PC, with a web
page to operate it.

[Salt](https://saltproject.io) is open-source software for running commands on
many machines at once, keeping their configuration the way you described it,
and reacting to what happens on them. VRMachine builds two Ubuntu virtual
machines for you, a Salt master and a Salt minion, connects them and tests
them. After that you do in a browser what you would otherwise do in a
terminal: run commands, write and apply state files, watch every message that
passes between the machines, and set up monitoring that acts by itself.

> **Beta software, under development.** Read
> [Status and terms of use](#status-and-terms-of-use) before you download it.
> Once you download and install VRMachine, you have accepted those terms.

## See it in action

Nine recordings, made on a test lab. The names and addresses in them are
examples. The waiting has been cut out, so Salt looks faster here than it is.
Each recording is also in the repository as an MP4 file.

### 1. A master and a minion, talking

![Recording: the two machines, a test.ping on the event bus, and a command run on the minion](docs/images/vrmachine-tour.gif)

The page shows both machines and the two open ports between them. "Send
test.ping" puts a job on the event bus and the minion's answer comes back. A
click on a row opens the full event. Then the Commands tab runs `uptime` on the
minion through `cmd.run` and shows what the minion answered.
([MP4](docs/images/vrmachine-tour.mp4))

### 2. Applying a state file to a minion

![Recording: a state is tried with a dry run and then applied to the minion](docs/images/vrmachine-apply-state.gif)

On the States tab the practice state `labtest` is opened and tried with a dry
run, which announces three changes and makes none. "Apply labtest" then does
the work, and the result reads "3 succeeded (3 changed), 0 failed": a package
installed, a folder created and a file written.
([MP4](docs/images/vrmachine-apply-state.mp4))

### 3. A web server from the Apps list

![Recording: the Apps list is opened, nginx is picked from it, and its states are saved and checked](docs/images/vrmachine-apps.gif)

In the State Builder a new formula called `web` gets its folders. In step 3
the Apps list opens and shows what it offers: nginx, Apache, MySQL,
PostgreSQL and Redis, a developer machine, Node.js and Docker. Picking nginx
puts three states into the editor. The file is saved
on the master, and "Check" lets the minion read it without running it: "No
mistakes found. "web" holds 3 states. Nothing was changed on the minion."
"Download" then saves the file to the PC as `web.yaml`. The editor colors the
YAML as it is written.
([MP4](docs/images/vrmachine-apps.mp4))

### 4. Building a state yourself: install unzip

![Recording: pkg is picked from the list of state modules, pkg.installed from its functions, unzip is typed as the package name, and the state appears in the editor](docs/images/vrmachine-build-state.gif)

A state can also be built from scratch. In step 3 of the State Builder, for a
new formula called `tools`, a click into "State module" opens the list of
every state module the minion offers. Typing `pk` narrows it to five, and
`pkg` is picked. The function list shows what `pkg` can do, and
`pkg.installed` is picked. In the form that the minion's own documentation
builds, the package name is set to `unzip` and the state is given the ID
`unzip_package`. "Add this state to the file" writes it into the editor, and
"Save to the master" stores it as `/srv/salt/tools/init.sls`:

```yaml
unzip_package:
  pkg.installed:
    - name: unzip
```

The state library was loaded before the recording started; the first time,
"Load it from the minion" in step 3 does that.
([MP4](docs/images/vrmachine-build-state.mp4))

### 5. Hardening Ubuntu with ten ready-made rules

![Recording: the Harden box is ticked, two rules are unticked, and the rest is added, checked and tried with a dry run](docs/images/vrmachine-harden.gif)

In the State Builder a formula called `secure` is created. Ticking "Harden"
lists ten hardening rules, all ticked. Two are unticked, and "Add the ticked
rules to the file" puts the other eight into the editor as colored YAML. The
file is saved and checked ("No mistakes found"), and the dry run reports
"11 would change, 9 already in place, 0 failed. Nothing was changed." Apply is
not pressed.
([MP4](docs/images/vrmachine-harden.mp4))

### 6. Catching suspicious activity

![Recording: the anomaly_watch beacon is switched on and its findings arrive on the event bus](docs/images/vrmachine-anomaly-watch.gif)

The `anomaly_watch` beacon is picked in step 4 of the State Builder, installed
on the minion and switched on by applying the state that the form writes. "Run
a harmless test" produces the first two findings on the event bus. Then four
real ones arrive with high severity: root logging in from an outside address,
a script dropped into `/tmp`, a new listening port, and a shell holding a
connection to the outside. Those four things were done on the test machine
outside the picture; the recording shows them being reported.
([MP4](docs/images/vrmachine-anomaly-watch.mp4))

### 7. A beacon of your own, and a reaction to it

![Recording: a custom beacon is created and registered, and a reactor answers its event](docs/images/vrmachine-beacon-reactor.gif)

A beacon called `site_down` is written from the recipe "A command starts to
fail, or works again", with the command `test -e /tmp/site-up`. It is
registered on the minion and switched on. In step 5 a reactor is connected to
its `failed` event, with the action "run `touch /tmp/site-up` on that minion".
Then the file is deleted on the minion, outside the picture. The event bus
shows the whole loop: the beacon reports `failed`, the master sends the
command, and the beacon reports `recovered`.
([MP4](docs/images/vrmachine-beacon-reactor.mp4))

### 8. A report of what happened, and a mail when it matters

![Recording: the e-mail plugin is set up and tested, and the Reports tab shows findings and state runs](docs/images/vrmachine-reports-mail.gif)

On the Plugins tab the e-mail plugin gets a mail server, a login, a sender and
a receiver, is switched on, and "Save and send a test" answers "The mail
server took the test mail for you@example.com". The mail server here is a test
server on the same machine. Then things happen outside the picture: a dry run
and an apply from the command line, a state that fails, an orchestration, and
two findings of the `anomaly_watch` beacon. The Reports tab shows them all:
the totals at the top, the two findings with their reasons, and every run with
its outcome, filtered by minion once. Three of these events were mailed: the
failed state and the two findings.
([MP4](docs/images/vrmachine-reports-mail.mp4))

### 9. A walk through the State Builder

![Recording: an app from the Apps list, the Harden rules, a pkg state built from the module list, a beacon for cron, and Git-Save](docs/images/vrmachine-state-builder-demo.gif)

The longest recording goes through the State Builder from start to end, at a
pace that leaves time to read. After a `test.ping` on the event bus, a new
formula called `demo` gets its folders. In step 3 the Apps list adds Apache's
three states to the editor, and "Clear" empties it again. Ticking "Harden"
lists the ten hardening rules, and "Add the ticked rules to the file" writes
all ten, sixteen states, as colored YAML.

After another clear, a state is built by hand: `pkg` from the list of state
modules, `pkg.installed` from its functions, `text` as the value type of
`name` and `cron` as the package, and, after "Show all 14 arguments",
`allow_updates` set to True:

```yaml
demo_pkg_installed:
  pkg.installed:
    - name: cron
    - allow_updates: True
```

Step 4 then makes a beacon that watches the cron service: the `service`
beacon, checking every ten seconds and reporting only when the service starts
or stops. "Create the beacon state" writes it as a new file:

```yaml
beacon_service:
  beacon.present:
    - name: service
    - save: True
    - services:
        cron:
          onchangeonly: True
    - interval: 10
```

Last, "states folder" is ticked and "Git-Save" stores the file as
`states/beacons/service.sls`, commits it and pushes it: "Pushed to the branch
"main" of the repository." The repository in the recording is a test copy.
([MP4](docs/images/vrmachine-state-builder-demo.mp4))

## What VRMachine is for

Salt is easy to read about and hard to get a feel for without two machines
that talk to each other. Setting those up by hand takes an evening, and the
first mistake in a state file usually lands on a machine you care about.
VRMachine takes both problems away. The lab is built for you and tested with
29 checks, so you start from something that is known to work. Everything
happens in virtual machines on your own PC, so nothing you break matters: one
script deletes the lab and builds it again.

It is meant for three kinds of work. The first is learning Salt by doing: you
see a job leave the master, arrive at the minion and come back. The second is
writing configuration and getting it right before it goes near a real server:
you check a state, try it with a dry run, apply it, and keep it in Git. The
third is practicing detection and response: you let a minion report that
something is wrong, and you write the rule that answers.

The lab runs real Salt, version 3008 LTS, on Ubuntu 24.04. The state, beacon
and reactor files you write in it are ordinary Salt files that you can use
outside the lab.

## The features

### The lab: two machines and the link between them

A Salt setup has a **master**, which gives the orders, and one or more
**minions**, the machines that carry them out. The minion opens the connection
to the master, on port 4505 to listen for jobs and on port 4506 to send
results back, so nothing has to listen on the minion itself. Before the master
talks to a minion it must accept that minion's key, and the traffic between
them is encrypted.

The top of the VRMachine page shows this as two cards with a line between
them. Each card has the machine's state and address, and buttons to start,
stop and restart it. The line shows whether the two ports are open and whether
the minion answers. If Windows hands out new addresses after a restart, a
"Repair link" button points the minion at the master again. A terminal as the
lab user or as root opens inside the page, on either machine.

### Running commands

The simplest thing Salt does is run a function on every machine that matches a
target. In a root terminal on the master it looks like this:

```bash
salt '*' test.ping                      # does every minion answer?
salt 'salt-minion' disk.usage           # disk space on one minion
salt 'salt-minion' cmd.run 'uptime'     # any shell command
salt 'web*' pkg.version nginx           # every minion whose name starts with "web"
```

The **Commands** tab does the same without the typing: you fill in the target,
the function and its arguments, and the answer of each minion is shown below.

### State files: describing how a machine should be

A command does something once. A **state file** describes how a machine should
be, and Salt works out what to do to get there: this package installed, this
folder present, this file with this content, this service running. Applying a
state changes only what differs, so applying it a second time changes nothing.
That makes a state safe to run again and again, and it means a state can also
repair a machine that has drifted.

This is one of the two practice states that come with the lab, shortened a
little:

```yaml
labtest_packages:
  pkg.installed:
    - pkgs:
      - tree
      - jq

labtest_directory:
  file.directory:
    - name: /opt/saltlab
    - user: root
    - group: root
    - mode: '0755'

labtest_marker_file:
  file.managed:
    - name: /opt/saltlab/managed-by-salt.txt
    - mode: '0644'
    - contents: |
        This file is managed by Salt.
        Minion: {{ grains['id'] }}
        OS: {{ grains['os'] }} {{ grains['osrelease'] }}
    - require:
      - file: labtest_directory
```

The last block shows two things worth knowing early. The words in double curly
braces are filled in on each minion from its **grains**, the facts a minion
knows about itself. And `require` sets the order: the file is only written
once its folder exists.

A dry run reports what would change and changes nothing. Applying does it:

```bash
salt 'salt-minion' state.apply labtest test=True    # dry run
salt 'salt-minion' state.apply labtest              # apply
```

In VRMachine the **States** tab lists the states on the master, shows the file
behind each one, and has a button for the dry run and one for applying. The
result comes back as a table: one row per state, saying whether it succeeded,
what it changed, and what was already in place.

### The State Builder

Writing a state by hand means knowing the name of every function and every
argument. The **State Builder** tab asks the minion for all of them once, with
their documentation, and then offers them as a form: you pick a state module
and a function, fill in the arguments, say what it depends on, and the YAML is
written into an editor next to the form. Nothing reaches the master until you
press "Save to the master", and nothing changes a minion until you press
"Apply".

The editor colors what you write: state IDs, state functions, argument
names, text, numbers, comments and Jinja each have their own color, so a
misplaced colon or a missing quote stands out.

Under the editor are the buttons in the order you would use them. **Check**
lets the minion read the file without running it, which finds mistakes in the
YAML. **Dry run** shows what would change. **Apply** runs it. **Clear** empties
the editor so you can start over, and Undo brings the text back.

Two more buttons keep a file on your own PC. **Download** saves what is in
the editor as a YAML file in your Downloads folder. **Git-Save** puts it into
the `states` folder of this repository: tick "states folder" next to the
button, press Git-Save, and the state for a formula called `web` is written
to `states/web/init.sls`. If you run VRMachine from a Git clone of the
repository, the file is committed and pushed, one commit per file, so it
shows up in the repository on GitHub. Git signs in the way it always does on
your PC; the first push may open a GitHub sign-in window.

```text
states/web/init.sls            the state "web"
states/beacons/disk.sls        a beacon state
states/orch/deploy.sls         an orchestration
states/_reactor/restart.sls    a reactor file
```

The builder also takes care of where files belong on the master. A formula,
which is one folder per thing you manage, gets its folders for states, source
files and templates when you create it, and every source file is listed with
the `salt://` address that a state uses for it. The steps run in the order you
need them: 1 folders and files, 2 map.jinja, 3 states, 4 beacons, 5 reactor,
6 orchestration.

### map.jinja: one state for every operating system

A package or a service is not called the same everywhere: Apache is `apache2`
on Ubuntu and `httpd` on Red Hat. Step 2 of the State Builder writes a
`map.jinja` file with a table of such values, one column per operating system
family, and Salt picks the right column on each minion.

In step 3, tick **Use map.jinja** and pick one of the map.jinja files on the
master from the list. Its import line goes to the top of the state file, and
its values appear as buttons: click into an argument, click
`{{ web.package }}`, and the value is in place. Any map.jinja under
`/srv/salt` can be picked, also one of another formula or one that was not
made in VRMachine. Untick the box and the import line goes again, unless the
file still uses the map's values.

```yaml
{% from "web/map.jinja" import web with context %}

web_package:
  pkg.installed:
    - name: {{ web.package }}

web_service:
  service.running:
    - name: {{ web.service }}
    - require:
      - pkg: web_package
```

### Ready-made apps

For a quick result, the **Apps** list in the State Builder puts a complete,
working state into the editor: nginx, Apache, MySQL, PostgreSQL, Redis or
Docker. Each one installs the package and keeps the service running. The web
servers also get a start page, and MySQL gets a settings file of its own. This
is the nginx one:

```yaml
nginx_package:
  pkg.installed:
    - name: nginx

nginx_start_page:
  file.managed:
    - name: /var/www/html/index.html
    - mode: '0644'
    - contents: |
        <!doctype html>
        <title>nginx on {{ grains['id'] }}</title>
        <h1>nginx is running on {{ grains['id'] }}</h1>
        <p>This page was put here by Salt.</p>
    - require:
      - pkg: nginx_package

nginx_service:
  service.running:
    - name: nginx
    - enable: True
    - require:
      - pkg: nginx_package
```

Save it, apply it, and the minion serves the page. The text in the editor is
yours to change before you save.

The list also sets up a machine to develop on. **Developer machine** installs
what a developer expects on Ubuntu, as three lists of packages you can trim
or extend: Git and everyday command-line tools, the compilers and build
tools, and Python 3 with pip, venv and pipx. **Node.js** adds the JavaScript
runtime and npm. These have no service to keep running, and they sit in one
state file with any of the servers.

```yaml
devmachine_python:
  pkg.installed:
    - pkgs:
      - python3
      - python3-pip
      - python3-venv
      - python3-dev
      - python-is-python3
      - pipx
```

### Harden: ten rules that make Ubuntu harder to break into

Next to the Apps list is a checkbox called **Harden**. Tick it and ten
hardening rules appear, all ticked. Untick the ones you do not want and press
"Add the ticked rules to the file". They land in the editor as ordinary
states, so you read them, try them with a dry run and apply them like
anything else.

1. Install security updates automatically.
2. SSH: no direct login as root.
3. SSH: fewer password tries, no empty passwords, idle sessions end.
4. Network: ignore redirects and forged addresses.
5. Kernel: hide its memory layout and its log from ordinary users.
6. Passwords: at least 12 characters, not a dictionary word.
7. Remove old network tools that send passwords unencrypted.
8. Lock down the files that hold accounts and passwords.
9. Block kernel modules that servers do not need.
10. No core dumps.

A rule is short. This is the second one, together with the check that
protects you from a typing mistake in the SSH settings: the server only reads
the new settings after `sshd -t` has accepted them.

```yaml
harden_ssh_root:
  file.managed:
    - name: /etc/ssh/sshd_config.d/00-harden-root.conf
    - mode: '0600'
    - contents: |
        PermitRootLogin no

harden_ssh_check:
  cmd.run:
    - name: sshd -t
    - onchanges:
      - file: harden_ssh_root

harden_ssh_reload:
  cmd.run:
    - name: systemctl try-reload-or-restart ssh
    - onchanges:
      - cmd: harden_ssh_check
```

The rules were chosen so that they do not lock VRMachine out of the lab:
none of them touches the firewall or switches password logins off. If your
lab logs in as root, the rule against root logins is not ticked and says why.
They follow what the common Ubuntu hardening guides ask for first. They are a
starting point, not a certified baseline, and a dry run before applying is
worth the click.

### The event bus

Everything that happens in Salt is an **event** with a tag. A job being sent
out is an event, a minion's answer is an event, and so is a minion showing its
key. The tags look like this:

```text
salt/job/<job id>/new                      the master published a job
salt/job/<job id>/ret/salt-minion          the minion's answer to it
salt/auth                                  a minion presenting its key
salt/beacon/salt-minion/service/nginx      a beacon on the minion reporting
```

The **Event bus** panel lists them as they arrive, with the direction (master
to minion, or minion to master), a short description in plain words and the
tag. One click on a row opens the full data. "Send test.ping" makes some
traffic to watch. Seeing the bus is the quickest way to understand what Salt
is doing, and it is where you see your own beacons and reactors work.

### Beacons and the reactor: machines that look after themselves

A **beacon** runs on the minion and watches something: a service, disk space,
memory, a file, logins. When it sees a change it sends an event to the master.
The **reactor** runs on the master and maps an event tag to a file that says
what to do about it. Together they make a loop: a minion notices something,
the master hears of it within seconds, and a rule decides what happens next,
with nobody at the keyboard.

Step 4 of the State Builder writes the state that switches a beacon on. This
one reports when nginx stops or starts, checking every ten seconds:

```yaml
beacon_nginx_watch:
  beacon.present:
    - name: service
    - save: True
    - services:
        nginx:
          onchangeonly: True
    - interval: 10
```

The form asks for the settings each beacon needs. **Add another argument**
adds any other setting from the beacon's documentation, such as
`disable_during_state_run: True`, as one more line of the list, with the same
value types as a state argument: text, number, True / False, a list or YAML.
Below the form, **Beacon states saved on the master** lists every file in
`/srv/salt/beacons`, the beacon it switches on, how often it checks and whether
it is switched on on the minion. **Open** puts one back in the editor, to
change it, dry-run it or apply it again.

Step 5 writes the reactor file, connects the event tag to it and restarts the
master so the rule takes effect. This reactor starts nginx on the minion that
sent the event:

```yaml
start_nginx_again:
  local.service.start:
    - tgt: {{ data['id'] }}
    - args:
      - nginx
```

```yaml
reactor:
  - 'salt/beacon/*/service/nginx':
    - /srv/reactor/start_nginx_again.sls
```

"Send a test event" fires an event of your own from the minion, so you can
watch the reaction on the event bus before anything real depends on it.

### anomaly_watch: a tripwire for suspicious activity

VRMachine comes with a beacon of its own for Ubuntu, called `anomaly_watch`.
It looks for four signs that somebody, or something, is on a machine and
should not be.

It reports **logins** that stand out: root logging in directly, a user who is
not on your list, a first login from a new address, a login from outside the
local network or outside working hours, and a burst of refused passwords from
one address. It reports when somebody **lists a sensitive folder** such as
`/root` or a user's `.ssh` folder. It reports **new or changed scripts and
programs in temp folders**, and it reads each script to say what it does:
downloads code and runs it, opens a shell over the network, hides its commands
in encoded text, sets itself up to start again, touches login keys, or wipes
logs. And it reports **outgoing connections** that look wrong, such as a shell
holding a connection to the outside, and **ports that were not open before**.

Every finding is an event with a severity, the reasons and a one-line summary:

```text
salt/beacon/salt-minion/anomaly_watch/login
    severity: high
    summary:  root logged in from 203.0.113.50: root logged in directly;
              the login came from outside the local network
```

You switch it on in step 4 of the State Builder: install it on the minions,
say what it should watch, and apply the state that the form writes. It looks
like this one, shortened here:

```yaml
beacon_anomaly_watch:
  beacon.present:
    - name: anomaly_watch
    - save: True
    - checks:
      - logins
      - browsing
      - scripts
      - connections
    - known_users:
      - demouser
    - work_hours: '07:00-19:00'
    - watch_dirs:
      - /root
      - '/home/*/.ssh'
    - script_dirs:
      - /tmp
      - /var/tmp
      - /dev/shm
    - interval: 15
```

"Run a harmless test" then lists `/root`, drops a small marked script into
`/tmp` and lets a shell try to reach an address that does not exist, so you
see the findings arrive. Because each kind of finding has its own tag, a
reactor can answer one of them, for example every login:

```yaml
note_the_login:
  local.cmd.run:
    - tgt: {{ data['id'] }}
    - args:
      - 'logger -t vrmachine "anomaly_watch reported a login"'
```

`anomaly_watch` is a tripwire for a lab, and it has limits. Its first check
only learns what is normal and reports nothing. After that it looks every few
seconds, so something that starts and ends in between is missed. It knows that
a folder was listed, not by whom. Somebody who is root on the minion can
switch it off. It does not replace auditd, an endpoint protection product or
an intrusion detection system.

### Beacons of your own

When none of Salt's beacons watches what you care about, pick **CUSTOM** in
the beacon list. A small tool writes the beacon for you from a recipe: a file
or folder that appears, disappears or changes, a command that starts to fail
or works again, a number that goes past a limit or comes back, or a network
port that stops answering or answers again. You can also paste a beacon module
you wrote yourself. Beacon modules are written in Python.

VRMachine parses the module to find mistakes, stores it on the master, hands
it to the minions and asks each one whether it can run it. If a minion cannot,
you are told why. From then on your beacon is in the list like any other, and
a reactor can answer its events. One caution: a beacon module runs as root on
every minion, and the check finds mistakes, not bad intentions. Read what you
register.

### A complete example: the Custom Event App

The repository's `states` folder holds a sample use case that puts all of
this together: an app that repairs itself. A custom beacon watches the app's
status file and sends the event `salt/beacon/<minion id>/custom_event_app/broken`
when it stops saying "ok". A reactor on the master answers by running
`fix.sh`, a script kept with the state files under
`custom_event_app/files/scripts/`, on the minion that sent the event. A
map.jinja holds the paths and the timing.

In step 1 of the State Builder, "Sample use cases" copies its seven files to
the master and connects the event to the reactor file. Apply the state
`custom_event_app` to a minion, break the app with
`echo down > /opt/custom-event-app/app.status`, and watch the event bus: the
"broken" event, the script the reactor sent, and "recovered" a few seconds
later. [states/custom_event_app/README.md](states/custom_event_app/README.md)
describes every file and how to make it your own.

### Reports: what happened in the lab

The event bus shows what is happening now. The **Reports** tab shows what has
happened: every security finding and beacon event, and every state that was
run, with the time, the minion and the outcome. VRMachine keeps its own
listener on the master's event bus for this, so the history also grows while
no page is open, and a state you apply from a terminal is listed just like one
applied from the page.

At the top are the totals for the period you pick: security findings by
severity, other beacon events, states applied, runs that failed, dry runs and
orchestrations. Below are two lists. "Security and beacon events" holds what
the beacons reported, with the reasons a finding gave and its event tag.
"States that were run" tells dry runs, applied states and failures apart and
says how many states changed something; for a failure it shows what Salt said.
You can narrow both lists to one minion and download them as a CSV file.

On the master the same history starts with ordinary commands:

```bash
salt 'salt-minion' state.apply web test=True    # listed as a dry run
salt 'salt-minion' state.apply web              # listed as applied, or as failed
salt-run state.orchestrate orch.deploy          # listed as an orchestration
```

The history is kept on your PC only, up to 5,000 entries, and "Clear the
history" removes it. It is recorded while VRMachine runs and the master is
up; what happens in between is not seen.

### Plugins: mail when something happens

A plugin is an optional add-on that is told about everything that goes into
the report. VRMachine comes with one, for **e-mail**. It is switched off until
you switch it on in the **Plugins** tab, and it is a folder of its own that
you can delete.

You name your mail server, a sender address and up to ten addresses to send
to, and you choose what is worth a mail: security findings from a severity
upwards, a state or an orchestration that failed, an unknown machine asking
to join the master, and, if you want them, every other beacon event or every
state that was applied. Dry runs are never mailed. A mail is short: what
happened, when, on which minion, the event tag, and for a finding the reasons
it stands out.

```text
Subject: [VRMachine] high: root logged in from 203.0.113.50: root logged in directly

When:    2026-12-05T10:00:00.123Z (UTC)
Where:   salt-minion
What:    security finding
Event:   salt/beacon/salt-minion/anomaly_watch/login

Why it stands out:
  - root logged in directly
  - the login came from outside the local network
```

Three things keep it safe to leave on. A limit on mails per hour stops a
noisy beacon from flooding your inbox; what is held back is counted in the
next mail and is always in the report. The password is only sent over an
encrypted connection, and if the mail server does not offer one, nothing is
sent. And "Save and send a test" tells you at once whether the server, the
login and the addresses are right.

Two things to know. The mails leave your PC for the mail server you name, so
they are the one place where facts about the lab go outside. And the password
is stored on your PC in VRMachine's data folder in readable form, so use an
app password made for this purpose, not the password of your mailbox.

### More minions and orchestration

One minion is enough to learn states. To practice targeting and ordering you
need more, so "Add a minion" creates another virtual machine with Ubuntu 22.04
or 24.04, installs Salt on it and lets the master accept its key. It gets its
own card on the page.

With several minions, **orchestration** comes into play: a file that the
master itself carries out, step by step, across the minions. Step 6 of the
State Builder writes it. This one applies the `web` state to the first minion
and moves on to the second only when the first succeeded:

```yaml
web_on_first:
  salt.state:
    - tgt: salt-minion
    - sls:
      - web

web_on_second:
  salt.state:
    - tgt: web2
    - sls:
      - web
    - require:
      - salt: web_on_first
```

```bash
salt-run state.orchestrate orch.deploy test=True    # dry run
salt-run state.orchestrate orch.deploy              # run it
```

### Git for your state files

State files are code and deserve a history. The **Git** tab makes the state
folder on the master a Git working folder and connects it to a repository of
yours. The master gets its own key, which you add to the repository as a
deploy key, so VRMachine never asks for a Git password or token. From the page
you pull the latest states and commit and push what you changed in the lab.
When a state goes wrong, the repository shows what the file said before.

### The assistant

The **Assistant** tab lets you ask in plain language, for example "how much
disk space is left on the minion?" or "do a dry run of the web state". It uses
a language model that runs on your own PC through Lemonade Server, so with the
default settings nothing about your lab is sent to an online AI service. What
the assistant knows about the lab is kept in a local file,
`vrmachine/data/environment.json`, and handed to the model with each request;
the model itself stores nothing.

The assistant is deliberately kept on a short lead. The model only names a
function, a target and arguments. VRMachine builds the one Salt command from
that, refuses what it cannot validate, such as a state that does not exist,
and sorts the command into "only reads" or "changes something". A command that
only reads may run at once. Anything that changes a minion waits until you
press "Run this change". The raw output is always shown next to the model's
summary, because small local models make mistakes.

### Which model to use

The assistant needs a small chat model that follows instructions and answers
in a fixed shape. Bigger is not better here: a model of 3 to 4 billion
parameters is quick on a laptop and leaves memory for the two
virtual machines. Download one on the Models page of Lemonade, put its name
in `llmModel` in `vrmachine.config.json` and restart VRMachine. The Model
list on the Assistant tab switches for the session, and the tab says so when
Lemonade does not have the model the config names.

| Your PC | Model in Lemonade | Why this one |
|---|---|---|
| AMD Ryzen AI 300 series or newer, on Windows | `Qwen2.5-3B-Instruct-Hybrid` (3.7 GB) | Runs on the NPU and the built-in GPU together, so the processor stays free for the virtual machines. VRMachine's own lab uses it. |
| The same, with Lemonade v2026.49.0 (late November 2026) or newer | `Qwen2.5-3B-Instruct-NPU` (4.2 GB) | That release moved to Ryzen AI 1.9 and replaced the Hybrid builds with NPU builds. It is the same Qwen2.5-3B-Instruct, built for the NPU alone. |
| A Ryzen AI PC with memory to spare | `Qwen2.5-7B-Instruct-NPU` (8.9 GB) | Slower, but better at following longer instructions. |
| Any other PC: a graphics card through Vulkan, or the processor alone | `Qwen3-4B-Instruct-2507-GGUF` (2.5 GB) or `Llama-3.2-3B-Instruct-GGUF` (2.1 GB) | llama.cpp models run on almost any hardware. |

Leave out models that Lemonade labels "reasoning", such as `Qwen3-4B-GGUF`.
They think out loud before they answer. VRMachine skips over that part, but
it makes every answer much slower. NPU and Hybrid models need Lemonade on
Windows; on other systems use a GGUF model.

## What this gives you against AI-related security threats

AI changes the picture for a server in two ways. Attackers can use it: work
that used to take time and skill, such as writing attack scripts or trying
stolen logins on many machines, can be automated, which leaves less time
between the first sign and the damage than a person needs to read an alert.
And your own AI agents can be turned against you. An agent that can run
commands does what its input leads it to do. The
[OWASP Top 10 for Agentic Applications](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/)
lists, among others, agent goal hijack (content the agent reads changes what
it does), identity and privilege abuse (the agent uses access it was never
meant to use) and supply chain vulnerabilities (a tool it loads was tampered
with).

Whichever of the two it is, a server shows the same signs: a login that does
not fit, a script that appears in a temp folder, a shell that opens a
connection to the outside, a setting that changed with no request behind it.
In this lab the first three arrive as `anomaly_watch` events at the beacon's
next check. They are kept in the report, and the e-mail plugin can tell you
about them. A reactor can answer them by itself, which matters when the attack
is faster than the person on call; what the answer is, you decide and write.
The fourth is what states are for: a dry run shows what has drifted, and
applying the state puts the machine back the way the file describes it.

The assistant shows the other half, which is how to let an AI near a server at
all. It proposes one command, the command is built and validated by ordinary
code, a person approves every change, and the model runs on your own machine.

The outcome is not a product that stops AI threats. It is a working loop of
detect, decide and respond, on real Salt, that you can watch, break and
rebuild. After working through it you will have seen what the early signs of a
misused agent or a break-in look like as events, written the rule that answers
them and watched it fire, and put a machine back into its known state from a
file. Because the files are ordinary Salt files, the practice applies to Salt
outside the lab as well.

The limits are the ones named under `anomaly_watch` above, and two more. The
lab does not read prompts or model output, and it does not know which process
belongs to an AI agent. It shows you what an agent did to the machine, not why.

## Status and terms of use

VRMachine is **software under development**. This is a beta release: features
change between versions, some things will not work, and nobody has audited it
for security.

- It is provided **as is**, with no warranty of any kind, express or implied.
  Nobody promises that it works, that it is secure, or that it fits your
  purpose.
- The author and the contributors are **not responsible and not liable for
  anything** that comes from downloading, installing or using it. That
  includes lost data, damaged or misconfigured systems, security incidents,
  downtime and cost.
- It is a tool for a lab and for learning. Do not point it at production
  systems, and do not rely on it to protect anything.
- Use the product as is, or **do not download the software**.

**Once you download and install VRMachine, you have accepted the terms above.**

Salt is a separate open-source project. Its license, documentation and support
are at [saltproject.io](https://saltproject.io).

## Installing it

You need Windows 11 Pro, because the lab uses Hyper-V, with virtualization
switched on in the PC's firmware. The two virtual machines need about 4 GB of
free memory and up to 25 GB of disk. The assistant is optional; it needs
Lemonade Server with a model downloaded in it (see "Which model to use").

**1. Get the files.** Clone this repository with Git, or download it as a zip
file (the green "Code" button on GitHub, then "Download ZIP") and extract it.
Only a clone lets Git-Save send your state files back to the repository.

**2. Set the two lab passwords.** Copy the example settings file and put your
own passwords in place of the two `CHANGE-ME` values. In PowerShell, in the
folder you extracted:

```powershell
Copy-Item vrmachine.config.example.json vrmachine.config.json
notepad vrmachine.config.json
```

```json
{
  "sshUser": "demouser",
  "sshPassword": "CHANGE-ME-lab-user-password",
  "rootPassword": "CHANGE-ME-root-password"
}
```

The file holds more settings than these three; leave the others as they are
for a first run. Git ignores this file, so your passwords are never committed.

**3. Double-click `1-Install-Prerequisites.cmd`** and approve the Windows
admin prompt. It turns on Hyper-V and installs Multipass, which creates the
virtual machines, Node, the runtime that serves the page, and Git, which Git-Save uses. Restart Windows if it
tells you to. You do this once.

**4. Double-click `2-Build-Lab.cmd`.** It creates both virtual machines,
installs Salt, connects the minion to the master and runs 29 checks. The first
run downloads the Ubuntu image and takes roughly 10 to 15 minutes.

**5. Double-click `3-Start-VRMachine.cmd`.** It starts the console and opens
http://127.0.0.1:8650 in your browser. Keep its window open while you use the
page. The page answers on your own PC only.

The Reports tab starts recording by itself. Three things to try first: press "Send test.ping" and watch the event bus;
open the States tab, pick `labtest`, and press "Dry run" and then "Apply"; and
open the State Builder, pick nginx from the Apps list, save it and apply it.

Two more launchers are in the folder. `4-Rebuild-Lab.cmd` asks for
confirmation, deletes the lab's virtual machines with everything in them and
builds the lab again. `5-Scan-For-Viruses.cmd` has Microsoft Defender scan the
folder and changes nothing.

If a step fails, it saves what it printed to a log file in the same folder,
and [If something fails](docs/reference.md#if-something-fails) lists the usual
causes.

## More detail

[docs/reference.md](docs/reference.md) has every setting, what cloud-init does
when a machine is created, each step of the State Builder, the safety notes
for the lab and the troubleshooting list.

For Salt itself, start at [saltproject.io](https://saltproject.io); the
documentation is at [docs.saltproject.io](https://docs.saltproject.io).
