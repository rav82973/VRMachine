# VRMachine 1.5-Beta: a Salt lab on your PC, with a web console

VRMachine builds a small [Salt](https://saltproject.io) lab on a Windows 11 Pro
PC and gives you a web page to run it from. It creates two Ubuntu virtual
machines, a Salt master and a Salt minion, connects them and tests the result.
From the page you run Salt commands, write and apply state files, watch the
event bus, and set up monitoring that reacts by itself. The Salt terms used
here (state, event bus, beacon, reactor) are explained under
[How Salt works](#how-salt-works-the-parts-vrmachine-uses).

> **Beta software, under development.** Read
> [Status and terms of use](#status-and-terms-of-use) before you download it.
> Once you download and install VRMachine, you have accepted those terms.

![VRMachine: both machines, the link between them and the live event bus](docs/images/vrmachine-overview.png)

**Contents:**
[What you get](#what-you-get) ·
[Status and terms of use](#status-and-terms-of-use) ·
[See it](#see-it) ·
[What you can use it for](#what-you-can-use-it-for) ·
[Benefits](#benefits) ·
[How Salt works](#how-salt-works-the-parts-vrmachine-uses) ·
[AI-related security threats](#ai-related-security-threats-what-this-lab-helps-with) ·
[New in 1.5-Beta](#new-in-15-beta) ·
[Quick start](#quick-start-three-double-clicks) ·
[Settings](#settings-vrmachineconfigjson) ·
[Using VRMachine](#using-vrmachine) ·
[The State Builder](#the-state-builder) ·
[The assistant](#the-assistant-lemonade-and-a-qwen-model) ·
[Safety notes](#safety-notes-for-this-lab) ·
[If something fails](#if-something-fails)

## What you get

- `salt-master`: an Ubuntu 24.04 VM running the Salt master (Salt 3008 LTS).
- `salt-minion`: an Ubuntu 24.04 VM running a Salt minion. The master accepts
  its key automatically.
- **VRMachine**: a local web page (http://127.0.0.1:8650) where you see both
  VMs and the link between them, start and stop them, open root terminals,
  run Salt commands on the master and apply states to the minion. It also
  shows the live event bus, builds state, beacon and reactor files step by
  step, can keep the state files in a Git repository that you connect, and
  has an assistant that turns plain-language requests into Salt commands
  with a model that runs on your own PC.

You need Windows 11 Pro (for Hyper-V) with virtualization switched on in the
PC's firmware, and room for the two VMs: about 4 GB of free memory and up to
25 GB of disk. By default each VM gets 2 CPUs and 2 GB of memory, with 15 GB
of disk for the master and 10 GB for the minion. The setup turns on Hyper-V
(Windows may ask for a restart) and installs Multipass, which creates the
VMs, and Node.js, which runs the page. The assistant is optional. It needs
Lemonade Server, a program that runs language models on your PC, with a Qwen
model.

Both VMs sit on Hyper-V's "Default Switch" network and talk to each other
directly. Ports 4505 and 4506 on the master are open to the minion. Kubernetes
and a CNI are not needed for this: two VMs on one virtual switch is enough.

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

## See it

The pictures come from a test lab. The names and addresses in them are
examples.

**Apply a state and read the result.** Every state reports what it did, what
it changed and what was already in place.

![The result table after a state was applied to the minion](docs/images/vrmachine-run-state.png)

**Ready-made states.** The Apps list in the State Builder puts a working state
for nginx, Apache, MySQL, PostgreSQL or Redis into the editor.

![State Builder, step 2: the nginx state from the Apps list in the editor](docs/images/vrmachine-state-builder-apps.png)

**A beacon that looks for suspicious activity.** `anomaly_watch` comes with
VRMachine. The form on the left writes the beacon state on the right.

![State Builder, step 4: the anomaly_watch beacon with its settings and the generated state](docs/images/vrmachine-beacon-anomaly.png)

**What it found, live on the event bus.** A login of root from outside, a
script dropped into `/tmp`, a shell connecting out and a new listening port.

![The event bus showing anomaly_watch findings with their severity](docs/images/vrmachine-event-bus-findings.png)

### Applying a state file to a minion

![Screen recording: a state file is saved on the master, tried with a dry run and applied to the minion](docs/images/vrmachine-apply-state.gif)

The recording runs for about 20 seconds and shows the State Builder: a new
formula called `web`, nginx picked from the Apps list, **Save to the master**,
**Dry run** (one change announced), then **Apply** on `salt-minion`, ending on
"3 succeeded (1 changed), 0 failed". It was made on a test machine that has no
systemd, which is why Salt notes "Running in OFFLINE mode" in the last row. On
a lab VM that row says whether the service was started or was already running.

[The same recording as an MP4 file](docs/images/vrmachine-apply-state.mp4).

## What you can use it for

| You want to | In VRMachine |
|---|---|
| **Learn Salt by doing.** See a master and a minion work without a cloud account or a spare server. | Build the lab, press "Send test.ping" and watch the job go out and the answer come back on the event bus. Open a root terminal on either VM from the page. |
| **Write a state file and get it right before it goes near a real server.** | State Builder, step 2: pick the functions, press Check, then Dry run (`test=True`) to see what would change, then Apply. The Git tab keeps the files in a repository you connect. |
| **Get an application running quickly.** | Pick nginx, Apache, MySQL, PostgreSQL or Redis from the Apps list, save and apply. Each state installs the package and keeps the service running. The web servers also get a start page, and MySQL a settings file of its own. |
| **Make servers fix themselves.** Something stops, and it is started again without you. | Step 4 creates a beacon (for example `service`, which reports a stopped service). Step 5 writes the reactor that answers the beacon's event, for example by applying a state that you wrote for it. |
| **Practice detection and response.** | Switch on `anomaly_watch`, press "Run a harmless test" and see the findings arrive. Then write a reactor for `salt/beacon/*/anomaly_watch/login` and decide what the master should do. |
| **Work across several machines in order.** | "Add a minion" creates another Ubuntu 22.04 or 24.04 VM and joins it to the master. Step 6 writes an orchestration file that runs steps on the minions one after another. |
| **Watch for something no built-in beacon covers.** | Pick CUSTOM in the beacon list. A small tool writes the Python for a file, a command, a number or a port, or you paste your own. VRMachine parses it for mistakes, stores it on the master and registers it on the minions. It cannot judge what the code does, and a beacon module runs as root on every minion, so read it first. |
| **Ask in plain language, and stay in control.** | The Assistant turns a request into one Salt command with a local Qwen model. Commands that only read may run at once. Anything that changes a minion waits for your click. |

## Benefits

- **A working lab from three scripts.** You double-click them in order. The
  build creates the VMs, installs Salt, connects the minion and runs 29
  checks, so you start from something that is known to work.
- **It is real Salt.** The lab runs Salt 3008 LTS on Ubuntu. The state,
  beacon and reactor files you write here are ordinary Salt files that you
  can use outside the lab.
- **You see what Salt is doing.** The event bus shows every job, return, key
  check and beacon event as it happens, with the full data one click away.
- **Fast to a result.** Ready-made app states, a beacon and reactor builder,
  and a Clear button to start over. You write less YAML by hand and still read
  all of it.
- **The buttons follow the careful order.** Check, Dry run, Apply. Nothing
  forces a dry run, but it is one click away, and Git keeps the history of
  the state files once you connect a repository.
- **You can break it.** The lab is VMs on your own PC. One script deletes
  them, the minions you added included, and builds the lab again.
- **The console stays on your PC.** The page listens on 127.0.0.1 only. With
  the default settings the assistant talks to a model on your own PC, so the
  facts about your lab are not sent to an online AI service. The VMs do
  download Ubuntu and Salt packages from the internet, and Git sends your
  state files to the repository you connect.

## How Salt works: the parts VRMachine uses

[Salt](https://saltproject.io) is open-source software, written in Python, for
running commands on many machines at once, keeping their configuration in a
known state, and reacting to events. The documentation is at
[docs.saltproject.io](https://docs.saltproject.io). This is the short version
of what the lab uses.

| Part | What it is | Where you meet it in VRMachine |
|---|---|---|
| **Master and minion** | The master gives the orders. A minion is an agent on each managed machine. The minion opens the connections to the master, so nothing has to listen on the minion. | The two machine cards |
| **Ports 4505 and 4506** | On 4505 the master publishes jobs to all minions, and each minion decides whether a job is meant for it. On 4506 minions send their results back and fetch files and data. The default transport is ZeroMQ. | "Link between them" and "Network checks" |
| **Keys** | Every minion has a key pair. The master must accept a minion's public key before it talks to it, and the traffic between them is encrypted. | The Keys tab. The lab accepts the keys of its own minions by name (`autosign.conf`); everything else waits. |
| **Remote execution** | `salt '<target>' <module>.<function> <arguments>` runs a function on every minion that matches the target, for example `salt '*' test.ping` or `salt 'web*' pkg.version nginx`. | The Commands tab |
| **States** | A state file (`.sls`, YAML with optional Jinja) describes how a machine should be: this package installed, this file with this content, this service running. Applying it changes only what differs, so it is safe to apply again. Requisites such as `require` and `watch` set the order and restart a service when its file changes. | The States tab and State Builder step 2. The files live in `/srv/salt` on the master. |
| **Dry run** | `state.apply <name> test=True` reports what would change and changes nothing. | The "Dry run" button |
| **Grains and map.jinja** | Grains are facts a minion knows about itself, such as its operating system. A `map.jinja` file uses them to pick the right package or service name for each system. | State Builder step 3 |
| **Event bus** | Everything that happens is an event with a tag, for example `salt/job/<id>/ret/<minion>` for a job's result or `salt/auth` for a key check. | The Event bus panel |
| **Beacons** | A beacon runs on the minion, watches something (a service, disk space, a file, logins) and sends an event to the master when it sees a change. Your own beacon modules go into `/srv/salt/_beacons` and are handed to the minions with `saltutil.sync_beacons`. | State Builder step 4 |
| **Reactor** | The reactor runs on the master. It maps an event tag to a file that says what to do: run a command, apply a state, start an orchestration. | State Builder step 5 |
| **Orchestration** | `salt-run state.orchestrate` runs from the master and drives several minions in a set order, for example the database first and the web servers after it. | State Builder step 6 |

Beacons, the event bus and the reactor together make a loop: a minion notices
something, the master hears about it within seconds, and a rule decides what
happens next. Much of what follows about security rests on that loop.

Salt publishes long-term support (LTS) releases. The lab installs the 3008 LTS
line; you can set another line in `vrmachine.config.json`.

## AI-related security threats: what this lab helps with

AI changes the picture for a server in two ways.

1. **Attackers can use it.** Work that used to take time and skill, such as
   writing attack scripts or trying stolen logins on many machines, can be
   automated. That leaves less time between the first sign and the damage
   than a person needs to read an alert.
2. **Your own AI agents can be turned against you.** An agent that can run
   commands does what its input leads it to do. The
   [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/)
   lists, among others, agent goal hijack (content the agent reads changes
   what it does), identity and privilege abuse (the agent uses access it was
   never meant to use) and supply chain vulnerabilities (a tool or plugin it
   loads was tampered with).

Whichever of the two it is, a server shows the same signs: a login that does
not fit, a script that appears in a temp folder, a shell that opens a
connection to the outside, a setting that changed with no request behind it.
In this lab the first three arrive as events that a rule can answer, and a
dry run of your states finds the fourth.

| Threat | What it looks like on the machine | What you can do in the lab |
|---|---|---|
| An agent, or an attacker steering one, runs commands it should not | A new script in `/tmp` that downloads and runs code, a shell with a connection to the outside, a port that was not open before | `anomaly_watch` reports what it sees at its next check (every 15 seconds by default), with a severity and the reasons |
| Stolen or misused logins | Root logs in directly, an unknown user logs in, a login comes from a new address or outside working hours, many passwords are refused | The `login` and `failed_logins` events of `anomaly_watch` |
| Attacks that move faster than people | Minutes pass between the alert and the person who reads it | A reactor answers the event by itself: step 5 maps `salt/beacon/*/anomaly_watch/*` to an action. What the action is, you decide and write, for example a state that stops a service or locks an account. None comes with the kit |
| Changes nobody asked for | A settings file, a package or a service is not as it should be | States describe how the machine should be. A dry run shows what has drifted, applying the state puts it back, and Git shows what the file said before |
| An AI operator with too much freedom | A model runs whatever it comes up with | The assistant is built the other way round. The model only names a function, a target and arguments. VRMachine builds the one command from that, refuses what it cannot validate (a state that does not exist, for example) and sorts it by a fixed list into "only reads" or "changes something". Anything that changes a minion waits for a person to press "Run this change". The raw output is always shown next to the model's summary |
| Lab data leaving for an online AI service | Host names, addresses and settings end up in somebody else's logs | With the default settings the assistant uses a model on your own PC, and the page answers on 127.0.0.1 only |
| AI-written automation that nobody read | A generated script goes straight to every server | "Check" parses a state or a beacon module and finds mistakes in it, "Dry run" shows what a state would change before you apply it, and with a Git repository connected a change can be reviewed and undone. None of this judges what the code does: read it |

**The outcome.** You do not get a product that stops AI threats. You get a
working loop of detect, decide and respond, on real Salt, that you can watch,
break and rebuild. After working through it you will have:

- seen what the early signs of a misused agent or a break-in look like as
  events, with real data in them;
- written the rule that answers them, and watched it fire;
- put a machine back into its known state from a file;
- used an AI assistant that proposes while a person approves every change,
  which is one way to let an agent near a server.

The beacon, reactor and state files you write are ordinary Salt files, so the
practice applies to Salt outside the lab as well.

**Limits, so nobody is misled.** `anomaly_watch` is a tripwire for a lab on
Ubuntu. Its first check only learns what is normal and reports nothing. After
that it looks every few seconds, so something that starts and ends in between
is missed. It knows that a folder was listed, not by whom. Somebody who is
root on the minion can switch it off. It does not
read prompts or model output, it does not know which process belongs to an AI
agent, and it does not replace auditd, an endpoint protection product or an
intrusion detection system.

## New in 1.5-Beta

- **Add a minion** from the page: Ubuntu 22.04 or 24.04, Salt installed, key
  accepted by the master.
- **Orchestration**: step 6 of the State Builder, and detailed notes on
  orchestration that the assistant's model is given.
- **Apps**: ready-made states for nginx, Apache, MySQL, PostgreSQL and Redis.
- **CUSTOM beacons**: write or paste a beacon module in Python, check it,
  store it on the master and register it on the minions. Reactors can answer
  its events.
- **anomaly_watch**: a beacon for Ubuntu that reports suspicious logins and
  bursts of failed logins, listings of sensitive folders, new scripts in temp
  folders, outgoing connections that stand out and new listening ports. It
  comes with a harmless test.
- **Notes on beacon modules** for the assistant's model, next to the notes on
  orchestration.
- **Clear**: empties the editor so you can start over, with an undo.

## Quick start (three double-clicks)

Once you download and install VRMachine, you have accepted the
[terms of use](#status-and-terms-of-use).

If you got this kit from the Git repository, first copy
`vrmachine.config.example.json` to `vrmachine.config.json` and replace the two
`CHANGE-ME` passwords with your own. That file is listed in `.gitignore`, so
your passwords are never committed. (The zip version of the kit already
contains the file.)

1. `1-Install-Prerequisites.cmd` - approve the Windows admin prompt. It turns on
   Hyper-V and installs Multipass and Node.js. Restart Windows if it tells you
   to. You only do this once.
2. `2-Build-Lab.cmd` - creates both VMs (applying their cloud-init files),
   installs Salt, connects the minion and runs 29 tests. The first run
   downloads the Ubuntu image and takes roughly 10 to 15 minutes. Safe to run
   again.

   If the lab VMs already exist from an earlier version of this kit, use
   `4-Rebuild-Lab.cmd` instead: it deletes them and builds them again, which
   is the only way to apply cloud-init to them.
3. `3-Start-VRMachine.cmd` - starts the console and opens it in your browser.
   Keep its window open while you use it.

`4-Rebuild-Lab.cmd` asks for confirmation, then deletes the lab VMs (also the
minions you added in VRMachine, and the old one-VM `saltlab`, if it exists)
with everything inside them, and runs the build again with one master and one
minion. Other Multipass VMs are not touched.

Steps 1, 2 and 4 save what they print to `prereq-log.txt` and `setup-log.txt` in
this folder. If something fails, that log is what to share.

## Settings: vrmachine.config.json

| Setting | Meaning |
|---|---|
| `masterVm`, `minionVm` | VM names (also the minion's Salt id) |
| `sshUser`, `sshPassword` | The login VRMachine uses. cloud-init creates this account on both VMs with full sudo rights. Empty `sshUser` = log in as root with `rootPassword` |
| `rootPassword` | Root password set on both VMs |
| `masterCloudInit`, `minionCloudInit` | cloud-init file applied when each VM is created |
| `uiPort` | Port of the VRMachine page |
| `llmBaseUrl` | Address of Lemonade's API. Empty = try `http://localhost:13305/api/v1`, then port 8000 |
| `llmModel` | Model the assistant uses. Empty = the first Qwen model Lemonade lists |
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
2. **States**: for a quick start, pick an app from the **Apps** list (below).
   For a state of your own, pick a state module and function, fill in its
   arguments, add requisites (require, watch, onchanges) and add the state to
   the file. The form and the documentation come from the **state library**
   (below), so they match the Salt version on your minion.
3. **map.jinja**: a table of values per operating system family. The import
   line is added to your state file when you use a value such as
   `{{ web.package }}`.
4. **Beacons**: creates a state that switches a beacon on with
   `beacon.present` (service, diskusage, memusage, load, inotify, or any other
   beacon with its own settings). Apply it to the minion like any state.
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

Under the editor: **Check** lets the minion read the state file without
running it (`state.show_sls`), which finds YAML and Jinja mistakes. **Dry run**
shows what would change. **Apply** runs it. With more than one minion, pick
the target next to the buttons. **Clear** empties the editor so you can start
over; the file on the master stays as it is until you save, and **Undo**
brings the text back.

### Apps: ready-made states

The **Apps** list at the top of step 2 holds complete sets of states for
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

- The states are written for Ubuntu (22.04 and 24.04, the lab's minions).
  Package and service names differ on other systems.
- Every ID starts with the app's name (`nginx_package`, `mysql_service`), so
  several apps fit in one file and your own states can depend on them.
- An app that is already in the file is not added twice. nginx and Apache are
  not put in the same file: both use port 80 and the same start page.
- **Undo** behind the note takes the app out again; **Clear** empties the
  editor.

To add an app of your own to the list, add an entry to
`vrmachine/lib/appstates.js` and restart VRMachine.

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
- **A draft by Qwen**, from a description in plain words.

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
  before you register it, a draft by Qwen above all.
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

### The state library, and how Qwen uses it

"Load from the minion" asks the minion for every state module and function it
offers, with their arguments and documentation (`sys.state_argspec` and
`sys.state_doc`), and keeps the answer in `vrmachine/data/state-library.json`.
Load it again after a Salt update.

**Ask Qwen** drafts a state file, map.jinja, beacon state, beacon module or
reactor file from a description in plain words, or answers a question about
states. The model is
not retrained. With every request VRMachine gives it a short primer on how Salt
files are written, plus the documentation of the state functions that fit the
request, taken from the state library. A small model can only read a few pages
at a time, so VRMachine picks them and shows you which ones it picked.

**Orchestration** is taught the same way, from written notes instead of the
state library: 13 short parts on how the orchestrate runner works (running and
testing, `salt.state`, `salt.function`, `salt.runner` and `salt.wheel`,
waiting for events, order and requisites, targets, Jinja, failures, reactors,
worked examples, common mistakes). They were written for Salt 3008 and checked
against its source. For a draft VRMachine hands Qwen the parts every
orchestration needs plus the ones your request touches, along with the names
of your minions and state files; for a question, the parts that fit it. "Read
the notes on orchestration" shows all of it, so you can learn from the same
text.

**Beacon modules** have notes of the same kind: 13 parts on where the file
lives and how minions get it, the functions Salt looks for, how the settings
arrive, the events, timing, remembering between checks, switching a beacon on,
reacting on the master, a complete example, and what to do when it does not
work. They were checked against the Salt 3008 source and against a running
Salt 3008.6 master and minion. For a draft Qwen also gets the empty module as
a skeleton to fill in.

A draft only lands in the editor. VRMachine warns when a draft uses a function
the minion does not have. Read it, then Check and Dry run before you apply it:
a local model can be wrong.

## The assistant (Lemonade and a Qwen model)

The Assistant tab talks to Lemonade Server on this PC through its
OpenAI-compatible API. Start Lemonade and download a Qwen model in it first.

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
- A beacon module of your own is Python that every minion runs as root.
  VRMachine parses it before it is saved, which finds mistakes, but it cannot
  judge what the code does. Nothing is registered until you press "Save and
  register on the minions".

## The same steps by hand

    Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All   # admin PowerShell, then restart
    winget install -e --id Canonical.Multipass
    winget install -e --id OpenJS.NodeJS.LTS
    powershell -ExecutionPolicy Bypass -File .\Setup-SaltLab.ps1
    cd vrmachine; node server.js --open

`Setup-SaltLab.ps1 -TestOnly` copies the kit's states into the master again and
only runs the tests.

## What is in the kit

| Path | Runs on | What it does |
|---|---|---|
| `1-Install-Prerequisites.cmd`, `Install-Prerequisites.ps1` | Windows (admin) | Hyper-V, Multipass, Node.js |
| `2-Build-Lab.cmd`, `Setup-SaltLab.ps1` | Windows | Creates both VMs with Multipass, then hands over to `vrmachine/tools/lab-setup.js` |
| `vrmachine/tools/lab-setup.js` | Windows | Sets up Salt inside the VMs over SSH and runs the tests (it does not use `multipass exec`, which can hang on Windows) |
| `3-Start-VRMachine.cmd` | Windows | Starts the VRMachine server and opens the page |
| `vrmachine.config.json` | Windows | Settings for the lab and the console |
| `vm/provision.sh` | each VM | Root password and SSH, Salt repository, master or minion setup |
| `4-Rebuild-Lab.cmd` | Windows | Deletes the lab VMs, added minions included, and builds the lab again (asks first) |
| `5-Scan-For-Viruses.cmd`, `Scan-For-Viruses.ps1` | Windows | Optional: Microsoft Defender scan of this folder |
| `cloud-init/` | each VM, at creation | First-boot setup: the `sshUser` account and anything you add |
| `vm/test-lab.sh` | master VM | 29 pass/fail checks; exit code 0 only when all pass |
| `salt/` | master VM (`/srv/salt`) | `top.sls` and the two practice states |
| `vrmachine/` | Windows | The console: `server.js`, `lib/`, `public/`, tests (`npm test`) |
| `vrmachine/scripts/git-states.py` | master VM | The Git helper; VRMachine sends it to the master each time it is needed |
| `vrmachine/lib/minions.js` | Windows | Adds minions from the page |
| `vrmachine/lib/saltknowledge.js` | Windows | The notes on orchestration and on beacon modules that the model is given |
| `vrmachine/lib/beaconmodule.js` | Windows | Writes beacon modules from recipes and registers them |
| `vrmachine/lib/appstates.js` | Windows | The ready-made states behind the Apps list |
| `vrmachine/beacons/anomaly_watch.py` | every minion | The anomaly_watch beacon; VRMachine saves it on the master, which hands it to the minions |
| `vrmachine/scripts/beacon-check.py` | master VM | Parses a beacon module without running it; sent to the master for every check |
| `vrmachine/scripts/beacon-why.py` | a minion VM | Asks Salt's loader why a beacon module did not load; sent only when a minion cannot run a module |
| `vrmachine/scripts/state-library.py` | master VM | Collects the minion's state functions for the State Builder; sent to the master when the library is loaded |
| `docs/images/` | nowhere | The screenshots and the screen recording shown in this README |
| `.codesecure-allow` | nowhere | Findings of the security scan that were checked and accepted, each with the reason |

VRMachine's libraries are included (also in the Git repository), so nothing is downloaded when it starts:
ssh2 1.17.0 and ws 8.23.1 in `vrmachine/node_modules`, xterm.js 6.0.0 in
`vrmachine/public/vendor`. The files in `node_modules` are the same as the
packages on the npm registry, with one file left out: `ssh2/util/pagent.exe`,
a helper for PuTTY's key agent that VRMachine never uses. The kit therefore
contains no compiled programs at all.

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
