# VRMachine reference

The details behind the [README](../README.md): every setting, what cloud-init
does, each step of the State Builder, the safety notes for the lab, and what
to do when something fails.

**Contents:**
[Settings](#settings-vrmachineconfigjson) ·
[cloud-init](#cloud-init) ·
[Using VRMachine](#using-vrmachine) ·
[Adding minions](#adding-minions) ·
[Git for the state files](#git-for-the-state-files) ·
[The State Builder](#the-state-builder) ·
[Reports](#reports) ·
[Plugins](#plugins) ·
[The assistant](#the-assistant-lemonade) ·
[Safety notes](#safety-notes-for-this-lab) ·
[The same steps by hand](#the-same-steps-by-hand) ·
[Virus scan](#virus-scan) ·
[Day to day](#day-to-day) ·
[If something fails](#if-something-fails)

## Settings: vrmachine.config.json

| Setting | Meaning |
|---|---|
| `masterVm`, `minionVm` | VM names (also the minion's Salt id) |
| `sshUser`, `sshPassword` | The login VRMachine uses. cloud-init creates this account on both VMs with full sudo rights. Empty `sshUser` = log in as root with `rootPassword` |
| `rootPassword` | Root password set on both VMs |
| `masterCloudInit`, `minionCloudInit` | cloud-init file applied when each VM is created |
| `uiPort` | Port of the VRMachine page |
| `llmBaseUrl` | Address of Lemonade's API. Empty = try `http://localhost:13305/api/v1`, then port 8000 |
| `llmModel` | Model the assistant uses, as Lemonade names it, for example `Qwen2.5-3B-Instruct-Hybrid`. A model added to Lemonade by hand is listed as `user.<name>`; either spelling works. Empty = the first model Lemonade lists. The README's "Which model to use" has recommendations |
| `ubuntuRelease`, `saltLts` | Ubuntu image and Salt LTS line (3008 or 3006) |
| `masterCpus`, `masterMemory`, `masterDisk`, `minion...` | VM sizes (used when a VM is created) |

After changing `rootPassword`, run `2-Build-Lab.cmd` again so the VMs get it.
After changing `sshUser`, `sshPassword` or a cloud-init file, run
`4-Rebuild-Lab.cmd`. Restart VRMachine after either.

## cloud-init

Each VM has a cloud-init file in the `cloud-init` folder (`salt-master.yaml`,
`salt-minion.yaml`). Multipass hands it to the VM when the VM is created, and
cloud-init runs it once, at first boot.

As shipped, the files do one thing: create the `sshUser` account (a member of
the `sudo` group that can become root without a password) and give it the
lab's SSH key. The word `__SSH_USER__` in the files is replaced with `sshUser`
from `vrmachine.config.json` when the VM is launched, and `__SSH_PUBLIC_KEY__`
with the lab key. Keep that user block: the build and VRMachine log in with it.

The account's password (`sshPassword`) and the setting that allows SSH logins
with a password are applied afterwards by the build (`vm/provision.sh`), not
by cloud-init. That keeps cloud-init's job small, so it has less to go wrong.

The lab key is the pair of files `lab-ssh-key` and `lab-ssh-key.pub` that the
build creates in the kit folder. The build and VRMachine log in with the key
first and fall back to the password, so they keep working even when password
logins are not ready. You still type the password yourself when you use
`ssh demouser@<vm ip>` from somewhere else.

You can add anything cloud-init supports: `packages`, `write_files`, `runcmd`
and so on (the files end with commented examples). Three rules:

- The first line must stay `#cloud-config`.
- Keep `- default` in the `users` list. It is the `ubuntu` user that Multipass
  itself needs to reach the VM.
- cloud-init runs only at creation, so run `4-Rebuild-Lab.cmd` to apply a change.

VRMachine's Cloud-init tab shows, for each VM, cloud-init's status, the
user-data it was given (passwords hidden) and the end of its output log.

## Using VRMachine

- **Machines**: state, IP address, Start / Stop / Restart, "Terminal" (a shell
  as the `sshUser` account) and "Root terminal" (the same login, then
  `sudo -i`).
- **Link between them**: whether the minion reaches the master on ports 4505
  (publish) and 4506 (returns) and answers `test.ping`. "Network checks" lists
  every check. If Windows restarts and Hyper-V hands out new IP addresses, a
  "Repair link" button appears: it points the minion at the master's new address.
- **More minions**: "Add a minion" creates another VM with Ubuntu 22.04 or
  24.04, installs salt-minion on it and lets the master accept its key (see
  "Adding minions" below). Every added minion gets its own card with
  terminals, Start / Stop / Restart and a Ping button.
- **Commands**: run any Salt function from the master, for example target `*`,
  function `cmd.run`, arguments `'ls -la /srv/salt'`.
- **States**: lists the states in `/srv/salt` on the master, shows the file,
  and runs a dry run (`test=True`) or applies the state to the minion.
- **State Builder**: builds state files, map.jinja, beacon and reactor files
  step by step, and keeps source files in the right folders (see below).
- **Keys**: accepted, waiting and rejected minion keys.
- **Terminals**: shells on either VM, in the page.
- **Cloud-init**: what cloud-init did on each VM (see above).
- **Event bus**: a live list of the events the master sees. Each row shows the
  direction (master to minion = a job being published, minion to master = a
  return or a key check), a short description and the event tag. Click a row
  for the full event data. "Send test.ping" makes some traffic to watch; the
  latest exchange also flashes on the link between the two machines.
- **Git**: source control for `/srv/salt` on the master (see below).
- **Assistant**: plain-language requests through a local Lemonade model (see below).
- **Reports**: the security and beacon events that arrived and the states that
  were run, with totals, a filter per minion and a CSV download (see below).
- **Plugins**: optional add-ons. The e-mail plugin sends a mail when something
  happens that you asked to hear about (see below).

To write your own state, use the State Builder tab. You can also do it by
hand: open a Root terminal on the master, create `/srv/salt/<name>.sls` (or
`/srv/salt/<name>/init.sls`), then press Reload on the States tab.

Two practice states are included: `labtest` (packages, a directory, a templated
file) and `webserver` (nginx with a managed page and a watched service).

## Adding minions

Press **Add a minion** under the two machine cards, give it a name (lowercase
letters, digits and dashes, for example `web2`) and pick **Ubuntu 22.04** or
**Ubuntu 24.04**. VRMachine then does what the build does for the first minion:

1. creates the VM with Multipass, using `cloud-init/salt-minion.yaml` (the lab
   account and the lab's SSH key)
2. logs in over SSH and waits for cloud-init
3. adds the name to `/etc/salt/autosign.conf` on the master, so the master
   accepts the key of exactly this minion by itself
4. runs `vm/provision.sh` on the new VM: Salt from the same LTS line as the
   rest of the lab, pointed at the master
5. checks from the master that the key is accepted and the minion answers
   `test.ping`

Allow 5 to 10 minutes. The first VM of an Ubuntu version takes longer, because
Multipass downloads that image once. You can keep using the page meanwhile;
"Details" shows the output as it arrives. If a step fails, the message says
which one. "Try again" keeps a VM that was already created and only repeats
the setup inside it.

The new minion uses the CPU, memory and disk sizes of `minionCpus`,
`minionMemory` and `minionDisk` in `vrmachine.config.json` (2 CPUs, 2G, 10G
when they are not set). Each VM needs that much room on the PC.

Once added, the minion can be picked as a target on the Commands and States
tabs and next to "Dry run" and "Apply" in the State Builder. "Repair link"
also updates the added minions.

VRMachine remembers added minions in `vrmachine/data/minions.json`.
**`4-Rebuild-Lab.cmd` deletes them** together with the master and the first
minion, because a rebuilt master has a new key they do not know. To remove a
single added minion: delete its key on the Keys tab, then run
`multipass delete --purge <name>` in a Windows terminal.

## Git for the state files

The Git tab makes `/srv/salt` on the master a Git working folder, so what you
pull is what the master serves to the minion.

1. Press "Create the SSH key". The master gets its own key pair and the page
   shows the public half.
2. Add that public key to your repository as a deploy key. On GitHub: the
   repository's Settings, Deploy keys, Add deploy key, and tick "Allow write
   access" if you want to push from the lab. (A public repository can be read
   through its `https://` address without any key.)
3. Enter the repository address (for example `git@github.com:you/salt-states.git`)
   and the branch, then press Connect.

- An empty repository receives the lab's current states as its first commit.
- A repository that already has files replaces the lab's states; a copy of the
  old folder is kept on the master as `/srv/salt.before-git-<date>`.
- "Pull latest states" brings in new commits; then apply them from the States tab.
- "Commit and push" sends changes made in the lab back to the repository.

VRMachine never asks for a Git password or token. A deploy key belongs to one
repository and stays on the master VM, which is safer than keeping an account
token in a lab whose root password is in a text file.

## The State Builder

The State Builder tab walks through the pieces of a Salt setup. Whatever you
build lands in the editor on the right first. Nothing reaches the master until
you press **Save to the master**, and nothing changes the minion until you
press **Apply**.

### Where things go on the master

    /srv/salt/<formula>/init.sls       the states; applied as "<formula>"
    /srv/salt/<formula>/map.jinja      values that differ per operating system
    /srv/salt/<formula>/files/         source files copied as they are (HTML, scripts)
                                       used in a state as salt://<formula>/files/<name>
    /srv/salt/<formula>/templates/     source files with Jinja in them
                                       used as salt://<formula>/templates/<name>
    /srv/salt/beacons/<name>.sls       states that switch beacons on; applied as "beacons.<name>"
    /srv/salt/_beacons/<name>.py       beacon modules of your own (Python); minions fetch them
                                       with saltutil.sync_beacons
    /srv/salt/orch/<name>.sls          orchestration files; run on the master as "orch.<name>"
    /srv/pillar/                       pillar: private data for minions
    /srv/reactor/<name>.sls            reactor files
    /etc/salt/master.d/reactor.conf    which event starts which reactor file

A "formula" is one folder per thing you manage, for example `web`.

### The steps

1. **Folders and files**: create a formula (its folders are made for you), then
   add source files. "Choose a file from this PC" loads a text file of up to
   200 KB into the editor; Windows line ends are converted when it is saved.
   The list shows every file with the `salt://` address a state uses for it.
2. **map.jinja**: a table of values per operating system family, such as
   the package or service name, saved as `/srv/salt/<formula>/map.jinja`.
3. **States**: for a quick start, pick an app from the **Apps** list (below)
   or tick **Harden** for ready-made hardening rules (below).
   For a state of your own, pick a state module and function, fill in its
   arguments, add requisites (require, watch, onchanges) and add the state to
   the file. The form and the documentation come from the **state library**
   (below), so they match the Salt version on your minion.
   Tick **Use map.jinja** and pick one of the map.jinja files on the master:
   its import line goes to the top of the state file, for example
   `{% from "web/map.jinja" import web with context %}`, and its values are
   listed as buttons such as `{{ web.package }}` that put the value into the
   argument you are typing. Any map.jinja under `/srv/salt` can be picked,
   also one of another formula or one that was not made here. Untick it and
   the import line goes again, unless the file still uses its values.
4. **Beacons**: creates a state that switches a beacon on with
   `beacon.present` (service, diskusage, memusage, load, inotify, or any other
   beacon with its own settings). Apply it to the minion like any state.
   **Add another argument** adds any other setting of the beacon from its
   documentation, such as `disable_during_state_run: True`, with the same
   value types as a state argument; each one becomes one more item of the
   beacon's list in the YAML. **Beacon states saved on the master** lists the
   files in `/srv/salt/beacons`, the beacon each one switches on, its
   interval and whether it is switched on on the minion; **Open** puts one in
   the editor.
   The last entry of the list, **CUSTOM**, is for a beacon of your own (below).
5. **Reactor**: describes what the master does when an event arrives, writes
   the reactor file, and connects an event tag to it in `reactor.conf`.
   salt-master must restart to read that file; VRMachine does it, and puts
   the previous file back if the master does not start. "Send a test event"
   fires your own event from the minion so you can watch the reaction on the
   Event bus.

6. **Orchestration**: lists steps the master carries out in order across
   your minions: apply states, run a function, wait until minions report
   back, or run something on the master. "Only after the step above
   succeeded" stops the rest when a step fails. For an orchestration file the
   buttons under the editor work on the master: Check uses
   `salt-run state.orchestrate_show_sls`, Dry run adds `test=True`, and
   "Run on the master" starts `salt-run state.orchestrate orch.<name>`.

The editor colors YAML and Jinja as you type (state IDs, functions, argument
names, text, numbers, comments). Python and other source files are shown
plain.

Under the editor: **Check** lets the minion read the state file without
running it (`state.show_sls`), which finds YAML and Jinja mistakes. **Dry run**
shows what would change. **Apply** runs it. With more than one minion, pick
the target next to the buttons. **Clear** empties the editor so you can start
over; the file on the master stays as it is until you save, and **Undo**
brings the text back.

### Apps: ready-made states

The **Apps** list in step 3 holds complete sets of states for
common apps. Pick one and its states go straight into the state file in the
editor, below what is already there. Then **Save to the master**, **Dry run**
and **Apply**. The list works before the state library is loaded.

| App | What its states do | After Apply |
|---|---|---|
| nginx | install `nginx`, put a start page in `/var/www/html/index.html`, keep the service running | open `http://<minion IP>/` |
| Apache | install `apache2`, put a start page in place, keep the service running | open `http://<minion IP>/` |
| MySQL | install `mysql-server`, write `/etc/mysql/mysql.conf.d/zz-salt.cnf`, keep the service running and restart it when that file changes | `sudo mysql` on the minion |
| PostgreSQL | install `postgresql`, keep the service running | `sudo -u postgres psql` on the minion |
| Redis | install `redis-server`, keep the service running | `redis-cli ping` on the minion |
| Developer machine | install three lists of packages: Git and command-line tools (`git`, `curl`, `jq`, `ripgrep`, `tmux`, `vim` ...), build tools (`build-essential`, `pkg-config`, `gdb`, `libssl-dev`, `libffi-dev`, `shellcheck`) and Python (`python3`, `python3-pip`, `python3-venv`, `python3-dev`, `python-is-python3`, `pipx`); write `/etc/gitconfig` so new repositories start on `main`, unless that file exists | `git --version`, `gcc --version`, `python --version` on the minion |
| Node.js | install `nodejs` and `npm` in the versions Ubuntu ships (Node.js 18 on 24.04, 12 on 22.04) | `node --version` on the minion |
| Docker | install `docker.io` with `docker-compose-v2` and `docker-buildx`, keep the service running. Not for a machine that already has Docker from docker.com (`docker-ce`): the two cannot be installed side by side | `sudo docker run --rm hello-world` on the minion |

- The states are written for Ubuntu (22.04 and 24.04, the lab's minions).
  Package and service names differ on other systems.
- Every ID starts with the app's name (`nginx_package`, `mysql_service`), so
  several apps fit in one file and your own states can depend on them.
- A server is a package, perhaps a file, and a service. The developer
  machine and Node.js are lists of packages with no service; take out the
  lines you do not want before you save.
- An app that is already in the file is not added twice. nginx and Apache are
  not put in the same file: both use port 80 and the same start page.
- **Undo** behind the note takes the app out again; **Clear** empties the
  editor.

### Download and Git-Save

- **Download** saves the text of the editor, saved on the master or not, as a
  file in your browser's download folder. A state is named after its formula
  and gets the ending `.yaml` (`web.yaml`, `beacons-disk.yaml`); Salt itself
  expects `.sls`, so rename it if you copy it to a master by hand. Other
  files, such as a beacon module, keep their own name.
- **Git-Save** works when the "states folder" box next to it is ticked. It
  writes the text of the editor into the `states` folder of the kit on this
  PC, under the same folders as on the master: `/srv/salt/web/init.sls`
  becomes `states/web/init.sls`, files from `/srv/pillar` go to
  `states/_pillar` and files from `/srv/reactor` to `states/_reactor`.
- If the kit is a Git clone of the repository, Git-Save then commits that one
  file with the message "Save states/... from the State Builder" and pushes
  the current branch to the repository it was cloned from (`origin`). Other
  changes in the clone are left alone. If the file is the same as in the last
  commit, nothing new is committed.
- If the repository has commits your clone does not have yet, Git-Save fetches
  them, puts your commit on top and pushes again.
- Signing in is Git's business, not VRMachine's. On Windows, Git opens a
  GitHub sign-in window at the first push and remembers it. If the note under
  the editor says Git is not signed in, run `git push` once in a terminal in
  the kit folder. A commit that could not be pushed goes out with the next
  Git-Save.
- Git must be installed; `1-Install-Prerequisites.cmd` installs it.
- If the kit came from the zip file, it is not a Git clone: the file is still
  written to the `states` folder, and the note under the editor says that
  nothing was committed.
- Read a state before you commit it. A state can hold passwords or keys, and
  those do not belong in a repository.
- This is separate from the Git tab, which keeps `/srv/salt` on the master in
  a repository of its own.

### Harden: hardening rules for Ubuntu

Tick **Harden** in step 3 and ten rules are listed, all ticked. Untick what
you do not want and press "Add the ticked rules to the file".

| Rule | What it writes on the minion |
|---|---|
| Install security updates automatically | the package `unattended-upgrades` and `/etc/apt/apt.conf.d/20auto-upgrades` |
| SSH: no direct login as root | `/etc/ssh/sshd_config.d/00-harden-root.conf` |
| SSH: fewer password tries, no empty passwords, idle sessions end | `/etc/ssh/sshd_config.d/00-harden-settings.conf` |
| Network: ignore redirects and forged addresses | `/etc/sysctl.d/60-harden-network.conf` |
| Kernel: hide its memory layout and its log | `/etc/sysctl.d/60-harden-kernel.conf` |
| Passwords: at least 12 characters, not a dictionary word | the package `libpam-pwquality` and `/etc/security/pwquality.conf.d/50-harden.conf` |
| Remove old network tools | removes telnet, the rsh tools, talk and the NIS client if they are installed |
| Lock down the files that hold accounts and passwords | owner and permissions of `/etc/passwd`, `/etc/group`, `/etc/shadow`, `/etc/gshadow`, `/etc/ssh/sshd_config`, `/etc/crontab` and the `/etc/cron.*` folders |
| Block kernel modules that servers do not need | `/etc/modprobe.d/harden-unused.conf` |
| No core dumps | `/etc/security/limits.d/60-harden-core.conf` |

- All state IDs start with `harden_`. A file that already holds such states
  does not get a second set: delete the block or press Clear first.
- With an SSH rule ticked, two more states are added: `sshd -t` checks the
  settings as a whole, and only then is the SSH server told to read them. With
  a kernel or network rule ticked, one more state loads the settings at once.
- The SSH files start with `00` so that they are read before the lab's own
  settings file (`01-vrmachine.conf`), which allows root logins.
- VRMachine logs in as the `sshUser` account and becomes root with sudo, so
  "no direct login as root" does not affect it. If `sshUser` is empty, the
  lab logs in as root and that rule is not ticked.
- Nothing here sets up a firewall or switches password logins off. Both can
  cut VRMachine off from a VM, so they are left for you to add on purpose.
- To take a rule back, delete its block from the state file and remove the
  file it wrote on the minion; for an SSH or kernel rule, restart the VM or
  reload the service afterwards.

### Sample use cases

Step 1 has a box "Sample use cases". Each one is a complete, working set of
files from the kit's `states` folder. "Put ... on the master" copies them to
their places under `/srv/salt` and `/srv/reactor`, overwriting files of the
same name there, and opens the main state file. With the box ticked it also
adds the use case's event to `/etc/salt/master.d/reactor.conf` and restarts
salt-master; an event that is already connected is left alone. Nothing is
applied to a minion.

Each file in the list is also a link. Click one and the kit's copy shows up
in the editor under its path on the master, with a line on what the file is
for. From there it is a file like any other: "Save to the master" puts it in
its folder, and for a state file Check, Dry run and Apply work once it is
saved. **Download** next to a file saves the kit's copy to this PC under its
own name, such as `fix.sh`.

| Use case | Files | Event | Then |
|---|---|---|---|
| Custom Event App | `custom_event_app/init.sls`, `map.jinja`, `beacon.sls`, `files/scripts/fix.sh`, `files/config/settings.env.jinja`, `_beacons/custom_event_app.py`, `/srv/reactor/custom_event_app.sls` | `salt/beacon/*/custom_event_app/broken` | Apply `custom_event_app`, then `echo down > /opt/custom-event-app/app.status` on the minion |

See `states/custom_event_app/README.md` for what each file does.

### A beacon of your own (CUSTOM)

When none of Salt's beacons fits, write your own. Pick **CUSTOM** in the
beacon list of step 4, name the beacon, and get its Python into the editor in
one of four ways:

- **From a recipe.** VRMachine writes the module for: a file or folder that
  appears, disappears or changes; a command that starts to fail or works
  again; a number that goes past a limit; a network port that stops answering.
  What you type becomes the module's defaults.
- **An empty module**, with everything Salt needs and notes on what to write
  where.
- **A Python file from this PC** (up to 100 KB).

Under the editor, **Check** lets Python on the master read the module without
running it: syntax mistakes, a missing `beacon(config)` function, a name that
does not match the file, a library Salt's Python does not have. **Save and
register on the minions** then does four things: it checks the module, saves
it as `/srv/salt/_beacons/<name>.py`, clears the master's list of files (the
master remembers that list for 20 seconds and would otherwise miss a new
file), and runs `salt '*' saltutil.sync_beacons`. Every minion is then asked
whether it can run the beacon. A minion that cannot is listed with the reason
Salt gives, for example a missing library.

After that the beacon is in the list like any other. Create its beacon state
and apply it. The state fetches the module first, so it also works on a
minion you add later. The beacon's events carry the tag
`salt/beacon/<minion>/<name>/<what happened>`; they show up on the Event bus,
and "React to this beacon in step 5" starts a reactor file for them.

Three things to know:

- A beacon module is Python that runs inside the minion, as root. Read code
  before you register it.
- `beacon()` must return quickly, because the minion waits for it. The recipes
  cut a command off after the time you set (30 seconds at most).
- Give a beacon an interval. Without one, Salt runs the check every second.

Files can only be saved under `/srv/salt`, `/srv/pillar` and `/srv/reactor`.
If `/srv/salt` is connected to Git, everything you save shows up on the Git
tab as a change to commit.

### anomaly_watch: a beacon for suspicious activity

`anomaly_watch` comes with VRMachine. It is a tripwire for signs that somebody
is on an Ubuntu minion who should not be. Pick it in the beacon list of
step 4:

1. **Install it on the minions** saves its Python as
   `/srv/salt/_beacons/anomaly_watch.py` on the master and hands it to every
   minion. "Read its Python" shows the code first.
2. Set what it should watch, then **Create the beacon state**, save it and
   **Apply**.
3. **Run a harmless test** lists `/root`, puts a small marked script in `/tmp`
   for a minute or two and lets a shell try to reach an address that does not
   exist. The findings show up on the Event bus.

| It watches | It reports | Event |
|---|---|---|
| Logins (`/var/log/wtmp` and the SSH server's lines in `/var/log/auth.log`) | a login of root, of a user who is not expected, a first login of a user or from a new address, a login from outside the local network or outside working hours | `login` |
| Failed logins (`/var/log/btmp`) | five or more from one address within ten minutes | `failed_logins` |
| Sensitive folders (`/root`, `/home/*/.ssh`, `/etc/ssl/private`) | somebody lists one of them | `browsing` |
| Temp folders (`/tmp`, `/var/tmp`, `/dev/shm`) | a new or changed script, batch file or program, and what the script does: downloads and runs code, opens a shell over the network, hides commands in encoded text, sets itself up to start again, touches login keys, wipes logs | `script` |
| Outgoing connections | a connection to a port that is not expected, to a port remote-control tools like, or held by a shell or a tool such as nc | `connection` |
| Listening ports | a port that was not open before | `listener` |

Every event carries `severity` (high or medium), `reasons` and a one-line
`summary`, which the Event bus shows. The tag is
`salt/beacon/<minion>/anomaly_watch/<event>`, so a reactor can act on one kind
of finding (for example `salt/beacon/*/anomaly_watch/login`) or on all of them.

What to know before you rely on it:

- The first check after the beacon starts only learns what is normal: who has
  logged in before and from where, which scripts are already there, which
  ports are open. It reports what happens after that.
- It looks every "interval" seconds (15 by default). A connection that opens
  and closes in between is not seen.
- Linux tells it that a folder was listed, not by whom. The event names who
  was logged in at that moment.
- Logins over SSH are read from `/var/log/auth.log`, so a single command over
  SSH counts as a login too. VRMachine itself logs in that way for every
  command. Those logins stay quiet, because that user has logged in from your
  PC before. If you fill in "Users who are expected to log in", keep that user
  (`demouser` in the lab) on the list.
- On a machine without `/var/log/auth.log`, only logins with a terminal are
  seen (`/var/log/wtmp`).
- It is a lab tripwire. It does not replace auditd or an intrusion detection
  system, and somebody who is root on the minion can switch it off.

### The state library, and the notes on orchestration and beacons

"Load from the minion" asks the minion for every state module and function it
offers, with their arguments and documentation (`sys.state_argspec` and
`sys.state_doc`), and keeps the answer in `vrmachine/data/state-library.json`.
Load it again after a Salt update.

The state library feeds the forms of step 3: the list of state modules, the
functions of each, and each function's arguments and documentation. The
Assistant tab also gets the documentation of the state functions a question
names.

**Orchestration** has written notes of its own: 13 short parts on how the orchestrate runner works (running and
testing, `salt.state`, `salt.function`, `salt.runner` and `salt.wheel`,
waiting for events, order and requisites, targets, Jinja, failures, reactors,
worked examples, common mistakes). They were written for Salt 3008 and checked
against its source. "Read the notes on orchestration" in step 6 shows all of
it, and the Assistant tab gets the parts that fit a question about
orchestration.

**Beacon modules** have notes of the same kind: 13 parts on where the file
lives and how minions get it, the functions Salt looks for, how the settings
arrive, the events, timing, remembering between checks, switching a beacon on,
reacting on the master, a complete example, and what to do when it does not
work. They were checked against the Salt 3008 source and against a running
Salt 3008.6 master and minion.

## Reports

The Reports tab lists what happened in the lab. VRMachine keeps one listener
of its own on the master's event bus (`salt-run state.event`) for as long as
it runs, and writes what matters to `vrmachine/data/history.jsonl`.

| It keeps | From which event | What is stored |
|---|---|---|
| Security findings | a beacon event that carries a `severity` (high, medium or info), as `anomaly_watch` sends | time, minion, beacon, kind of finding, severity, the one-line summary, up to ten reasons, the tag |
| Other beacon events | every other `salt/beacon/...` event | time, minion, beacon, what it reported, the tag |
| State runs | the minion's answer to `state.apply`, `state.sls` or `state.highstate` | time, minion, state, dry run or not, how many states ran, changed and failed, the first error |
| Orchestrations | the answer to `salt-run state.orchestrate` | time, name, dry run or not, succeeded or failed |
| Minion keys | `salt/auth` with a key that is waiting or was refused | time, the name the machine gave; at most one entry per ten minutes for the same machine |

Ordinary commands (`test.ping`, `cmd.run`, checks) are not kept.

- The tiles count everything in the chosen period; "states applied without a
  failure" and "runs that failed" do not overlap, and a failed dry run counts
  as a run that failed.
- Each list shows the newest 200 entries. "Download as CSV" has everything
  that matches the period and the minion, up to 2,000 entries.
- The history holds up to 5,000 entries; when it is full the oldest 1,000 go.
- "Clear the history" asks once more and then deletes the file.
- The pill at the top says whether the listener is connected. While the
  master is stopped it reads "Not recording" and VRMachine tries again every
  15 seconds. Events from that time are not fetched later.

## Plugins

A plugin is a folder under `vrmachine/plugins/`. VRMachine loads every plugin
it finds there when it starts, and each one is off until it is switched on in
the Plugins tab. To remove a plugin for good, delete its folder and restart
VRMachine. Settings are stored in `vrmachine/data/plugins.json`, which Git
ignores.

### The e-mail plugin

| Setting | Meaning |
|---|---|
| Mail server, port | The SMTP server that takes your mail, for example the one of your mail provider |
| Encryption | STARTTLS (the usual choice, port 587), TLS from the start (port 465), or none. "None" with a user name and password is only accepted for a mail server on this PC |
| User name, password | The login of the mail server. Leave both empty if it asks for none |
| Sender address, Send to | One sender, up to ten receivers |
| Security findings | high only, medium and high, all, or none |
| A state or an orchestration that failed | On by default |
| An unknown machine asking to join | On by default |
| Every other beacon event, every applied state | Off by default |
| At most this many mails per hour | 20 by default, at most 200 |

- **Save and send a test** saves what is on the screen and sends one test
  mail. The line below the buttons says what the mail server answered.
- The password is never shown again after saving. Leave the field empty to
  keep the stored one; "Forget the stored password" removes it.
- The certificate of the mail server is checked. A server with a certificate
  that cannot be verified gets no mail and no password.
- When the limit per hour is reached, further events are held back. The next
  mail that goes out says how many, and the Reports tab has all of them.
- If a mail cannot be sent, the Plugins tab shows the reason under "Last
  action". Nothing is queued for later; the event stays in the report.
- The plugin works with any mail server that speaks SMTP with a user name and
  password. Providers that only allow sign-in through a browser (OAuth) need
  an app password, if they offer one.

## The assistant (Lemonade)

The Assistant tab talks to Lemonade Server on this PC through its
OpenAI-compatible API. Start Lemonade and download a model in it first. The
Model list shows what Lemonade has; `llmModel` in the config picks the one
used by default. When Lemonade has no model by that name, the status at the
top of the tab says so, and the first model in the list is used until you
download it or pick another. The model stores nothing: what the assistant knows about the
lab is in `vrmachine/data/environment.json` on this PC.

- **Learn the lab**: collects the Salt version, the accepted minions, their
  system facts (OS, kernel, CPUs, memory, IP addresses) and the state files,
  and saves them to `vrmachine/data/environment.json`. These facts are given
  to the model with every request. The model itself is not retrained, so
  press "Learn again" after you add minions or states.
- **Ask**: type what you want, for example "how much disk space is left on the
  minion?" or "do a dry run of the webserver state". The model answers with
  one Salt command, which VRMachine checks before showing it.
- **Running**: commands that only read (test.ping, disk.usage, service.status,
  dry runs and similar) run straight away when the box is ticked. Anything
  that can change a minion (pkg.install, cmd.run, applying a state) waits for
  you to press "Run this change".
- After a command runs, the model sums up the output in a sentence or two. The
  raw output is always shown as well; trust that over the summary.

Small local models make mistakes: check a proposed command before you run it.

## Safety notes for this lab

- VRMachine listens on 127.0.0.1 only, so other computers cannot reach it. It
  also refuses requests that do not carry the session token of the page it
  served, so other web pages in your browser cannot drive it.
- The `sshUser` account and root can both log in to the VMs over SSH with
  the passwords from the config file, which are stored there in plain text,
  and the `sshUser` account has password-less sudo. That is fine for a lab on
  the PC's private Hyper-V network; do not reuse the passwords or this setup
  for anything real.
- Only minions whose id matches `/etc/salt/autosign.conf` on the master are
  accepted automatically (by default: the minion VM's name).
- The assistant can only propose one checked Salt command at a time, and
  commands that change something never run without your click.
- The e-mail plugin is the one part of VRMachine that sends facts about the
  lab to another computer: the mail server you name. Its password is stored in
  `vrmachine/data/plugins.json` as it is, like the lab passwords in the config
  file. Use an app password for it.
- The history in `vrmachine/data/history.jsonl` holds what the beacons
  reported, including user names and addresses from login findings. It stays
  on this PC.
- A beacon module of your own is Python that every minion runs as root.
  VRMachine parses it before it is saved, which finds mistakes, but it cannot
  judge what the code does. Nothing is registered until you press "Save and
  register on the minions".

## The same steps by hand

    Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All   # admin PowerShell, then restart
    winget install -e --id Canonical.Multipass
    winget install -e --id OpenJS.NodeJS.LTS
    powershell -ExecutionPolicy Bypass -File .\Setup-SaltLab.ps1

Then double-click `3-Start-VRMachine.cmd`.

`Setup-SaltLab.ps1 -TestOnly` copies the kit's states into the master again and
only runs the tests.

## Virus scan

Double-click **`5-Scan-For-Viruses.cmd`** to have Microsoft Defender (the
antivirus built into Windows) scan this folder. Nothing is deleted or changed.
The result is shown and saved in `virus-scan-log.txt`; the last line reads
`RESULT: CLEAN`, `THREATS FOUND` or `FAILED`.

## Day to day

    multipass list                                            # both VMs, state and IP
    multipass shell salt-master                               # a shell in the master
    multipass exec salt-master -- sudo salt '*' test.ping     # one Salt command from Windows
    multipass stop salt-master salt-minion                    # shut both down
    multipass delete --purge salt-master salt-minion          # remove both completely

If you built the earlier one-VM version of this kit, its VM is called `saltlab`
and is not used any more: `multipass delete --purge saltlab` removes it.

## If something fails

- `multipass launch` fails: check that Hyper-V is on (step 1) and that you restarted.
- The build says it could not log in to a VM: cloud-init did not create the
  account. Run `multipass exec <vm> -- cloud-init status --long` in PowerShell
  to see why (press Enter if that command seems to hang after printing).
- The minion step times out: open `setup-log.txt`. In the minion VM,
  `sudo journalctl -u salt-minion -n 50` shows why it cannot reach the master.
- Package download errors: Salt packages come from packages.broadcom.com
  (the old repo.saltproject.io is retired). The VMs need outbound HTTPS to that
  host and to github.com.
- VRMachine says a login was refused: `sshUser` / `sshPassword` in
  `vrmachine.config.json` do not match the VMs. If the VMs were created before
  those settings existed, run `4-Rebuild-Lab.cmd`.
- `multipass launch` fails right after you edited a cloud-init file: the file
  is probably not valid YAML. Check the indentation and try again.
- The link is red after a Windows restart: press "Repair link" in VRMachine.
- The Assistant tab says Lemonade is not running: start Lemonade Server. If it
  uses another port, put its address in `llmBaseUrl`.
- The assistant's answers are slow or cut off: pick a smaller model in the
  Model list, or one that runs on your GPU or NPU.
- Git says "Permission denied (publickey)": the deploy key is missing from the
  repository, or it was added without write access and you tried to push.
