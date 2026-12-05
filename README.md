# Salt lab kit with VRMachine (Windows 11 Pro, Multipass, Ubuntu 24.04)

Builds a two-VM Salt lab on your PC and gives you a small web console for it.

- `salt-master`: Ubuntu 24.04 VM running the Salt master (Salt 3008 LTS)
- `salt-minion`: Ubuntu 24.04 VM running a Salt minion. Its key is accepted
  automatically by the master.
- **VRMachine**: a local web page (http://127.0.0.1:8650) where you can see both
  VMs and the link between them, start and stop them, open root terminals,
  run Salt commands on the master and apply states to the minion. It also
  shows the live event bus, keeps the state files in Git, and has an assistant
  that turns plain-language requests into Salt commands with a local model.

Both VMs sit on Hyper-V's "Default Switch" network and talk to each other
directly. Ports 4505 and 4506 on the master are open to the minion. Kubernetes
and a CNI are not needed for this: two VMs on one virtual switch is enough.

## Quick start (three double-clicks)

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

`4-Rebuild-Lab.cmd` asks for confirmation, then deletes the lab VMs (and the
old one-VM `saltlab`, if it exists) with everything inside them, and runs the
build again. Other Multipass VMs are not touched.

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
    /srv/pillar/                       pillar: private data for minions
    /srv/reactor/<name>.sls            reactor files
    /etc/salt/master.d/reactor.conf    which event starts which reactor file

A "formula" is one folder per thing you manage, for example `web`.

### The steps

1. **Folders and files**: create a formula (its folders are made for you), then
   add source files. "Choose a file from this PC" loads a text file of up to
   200 KB into the editor; Windows line ends are converted when it is saved.
   The list shows every file with the `salt://` address a state uses for it.
2. **States**: pick a state module and function, fill in its arguments, add
   requisites (require, watch, onchanges) and add the state to the file. The
   form and the documentation come from the **state library** (below), so they
   match the Salt version on your minion.
3. **map.jinja**: a table of values per operating system family. The import
   line is added to your state file when you use a value such as
   `{{ web.package }}`.
4. **Beacons**: creates a state that switches a beacon on with
   `beacon.present` (service, diskusage, memusage, load, inotify, or any other
   beacon with its own settings). Apply it to the minion like any state.
5. **Reactor**: describes what the master does when an event arrives, writes
   the reactor file, and connects an event tag to it in `reactor.conf`.
   salt-master must restart to read that file; VRMachine does it, and puts
   the previous file back if the master does not start. "Send a test event"
   fires your own event from the minion so you can watch the reaction on the
   Event bus.

Under the editor: **Check** lets the minion read the state file without
running it (`state.show_sls`), which finds YAML and Jinja mistakes. **Dry run**
shows what would change. **Apply** runs it.

Files can only be saved under `/srv/salt`, `/srv/pillar` and `/srv/reactor`.
If `/srv/salt` is connected to Git, everything you save shows up on the Git
tab as a change to commit.

### The state library, and how Qwen uses it

"Load from the minion" asks the minion for every state module and function it
offers, with their arguments and documentation (`sys.state_argspec` and
`sys.state_doc`), and keeps the answer in `vrmachine/data/state-library.json`.
Load it again after a Salt update.

**Ask Qwen** drafts a state file, map.jinja, beacon state or reactor file from
a description in plain words, or answers a question about states. The model is
not retrained. With every request VRMachine gives it a short primer on how Salt
files are written, plus the documentation of the state functions that fit the
request, taken from the state library. A small model can only read a few pages
at a time, so VRMachine picks them and shows you which ones it picked.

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
| `4-Rebuild-Lab.cmd` | Windows | Deletes the lab VMs and builds them again (asks first) |
| `5-Scan-For-Viruses.cmd`, `Scan-For-Viruses.ps1` | Windows | Optional: Microsoft Defender scan of this folder |
| `cloud-init/` | each VM, at creation | First-boot setup: the `sshUser` account and anything you add |
| `vm/test-lab.sh` | master VM | 29 pass/fail checks; exit code 0 only when all pass |
| `salt/` | master VM (`/srv/salt`) | `top.sls` and the two practice states |
| `vrmachine/` | Windows | The console: `server.js`, `lib/`, `public/`, tests (`npm test`) |
| `vrmachine/scripts/git-states.py` | master VM | The Git helper; VRMachine sends it to the master each time it is needed |
| `vrmachine/scripts/state-library.py` | master VM | Collects the minion's state functions for the State Builder; sent to the master when the library is loaded |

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
