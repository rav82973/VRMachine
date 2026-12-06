'use strict';
// "Harden" in step 2 of the State Builder: ten ready-made rules that make an Ubuntu machine harder to
// break into. Each rule is a small block of ordinary states. All are ticked at first; the user unticks
// what they do not want, and the rest is added to the state file in the editor.
//
// The rules follow what the common Ubuntu hardening guides ask for first. They are a starting point for a
// lab, not a certified baseline. Each one was chosen so that it does not lock VRMachine out of the lab.

const RULES = [
  {
    id: 'updates',
    label: 'Install security updates automatically',
    about: 'Installs unattended-upgrades and switches the daily check on, so security fixes do not wait for somebody to remember them.',
    text: [
      'harden_updates_package:',
      '  pkg.installed:',
      '    - name: unattended-upgrades',
      '',
      'harden_updates_daily:',
      '  file.managed:',
      '    - name: /etc/apt/apt.conf.d/20auto-upgrades',
      "    - mode: '0644'",
      '    - contents: |',
      '        APT::Periodic::Update-Package-Lists "1";',
      '        APT::Periodic::Unattended-Upgrade "1";',
      '    - require:',
      '      - pkg: harden_updates_package',
    ],
  },
  {
    id: 'ssh_root',
    label: 'SSH: no direct login as root',
    about: 'Root can no longer log in over SSH. People log in as themselves and use sudo, so every action has a name on it.',
    caution: 'VRMachine logs in as root in this lab (sshUser is empty), so this rule would lock it out. It is not ticked.',
    needsUser: true,
    ssh: true,
    text: [
      '# The file name starts with 00 so that it is read before other settings files.',
      'harden_ssh_root:',
      '  file.managed:',
      '    - name: /etc/ssh/sshd_config.d/00-harden-root.conf',
      "    - mode: '0600'",
      '    - contents: |',
      '        PermitRootLogin no',
    ],
  },
  {
    id: 'ssh_settings',
    label: 'SSH: fewer password tries, no empty passwords, idle sessions end',
    about: 'Four tries per connection, no accounts without a password, no X11 forwarding, a minute to log in, and a session that is silent for ten minutes is closed.',
    ssh: true,
    text: [
      'harden_ssh_settings:',
      '  file.managed:',
      '    - name: /etc/ssh/sshd_config.d/00-harden-settings.conf',
      "    - mode: '0600'",
      '    - contents: |',
      '        MaxAuthTries 4',
      '        PermitEmptyPasswords no',
      '        X11Forwarding no',
      '        LoginGraceTime 60',
      '        ClientAliveInterval 300',
      '        ClientAliveCountMax 2',
    ],
  },
  {
    id: 'network',
    label: 'Network: ignore redirects and forged addresses',
    about: 'Kernel settings that drop packets with a forged sender, refuse to be re-routed by strangers, and protect against floods of half-open connections.',
    sysctl: true,
    text: [
      'harden_network:',
      '  file.managed:',
      '    - name: /etc/sysctl.d/60-harden-network.conf',
      "    - mode: '0644'",
      '    - contents: |',
      '        net.ipv4.conf.all.rp_filter = 1',
      '        net.ipv4.conf.default.rp_filter = 1',
      '        net.ipv4.conf.all.accept_redirects = 0',
      '        net.ipv4.conf.default.accept_redirects = 0',
      '        net.ipv6.conf.all.accept_redirects = 0',
      '        net.ipv4.conf.all.send_redirects = 0',
      '        net.ipv4.conf.all.accept_source_route = 0',
      '        net.ipv4.conf.all.log_martians = 1',
      '        net.ipv4.icmp_echo_ignore_broadcasts = 1',
      '        net.ipv4.tcp_syncookies = 1',
    ],
  },
  {
    id: 'kernel',
    label: 'Kernel: hide its memory layout and its log from ordinary users',
    about: 'Randomises where programs are loaded, keeps kernel addresses and the kernel log away from ordinary users, and closes two old tricks with links in shared folders.',
    sysctl: true,
    text: [
      'harden_kernel:',
      '  file.managed:',
      '    - name: /etc/sysctl.d/60-harden-kernel.conf',
      "    - mode: '0644'",
      '    - contents: |',
      '        kernel.randomize_va_space = 2',
      '        kernel.kptr_restrict = 2',
      '        kernel.dmesg_restrict = 1',
      '        kernel.yama.ptrace_scope = 1',
      '        fs.protected_hardlinks = 1',
      '        fs.protected_symlinks = 1',
      '        fs.suid_dumpable = 0',
    ],
  },
  {
    id: 'passwords',
    label: 'Passwords: at least 12 characters, not a dictionary word',
    about: 'New passwords must be 12 characters or longer, of at least three kinds (lower case, upper case, digits, others), and not a known word. Existing passwords stay as they are.',
    text: [
      'harden_passwords_package:',
      '  pkg.installed:',
      '    - name: libpam-pwquality',
      '',
      'harden_passwords:',
      '  file.managed:',
      '    - name: /etc/security/pwquality.conf.d/50-harden.conf',
      '    - makedirs: True',
      "    - mode: '0644'",
      '    - contents: |',
      '        minlen = 12',
      '        minclass = 3',
      '        dictcheck = 1',
      '        enforce_for_root',
      '    - require:',
      '      - pkg: harden_passwords_package',
    ],
  },
  {
    id: 'legacy_tools',
    label: 'Remove old network tools that send passwords unencrypted',
    about: 'Removes telnet, the rsh tools, talk and the NIS client. SSH does all of their jobs safely.',
    text: [
      'harden_legacy_tools:',
      '  pkg.purged:',
      '    - pkgs:',
      '      - telnet',
      '      - inetutils-telnet',
      '      - rsh-client',
      '      - rsh-redone-client',
      '      - talk',
      '      - nis',
    ],
  },
  {
    id: 'file_permissions',
    label: 'Lock down the files that hold accounts and passwords',
    about: 'Sets the owner and the permissions of the account files, the SSH server settings and the scheduled-jobs folders to what they should be.',
    text: [
      '# Only files and folders that exist are touched; nothing is created.',
      '{% set files = [',
      "  ('/etc/passwd', 'root', '0644'), ('/etc/group', 'root', '0644'),",
      "  ('/etc/shadow', 'shadow', '0640'), ('/etc/gshadow', 'shadow', '0640'),",
      "  ('/etc/ssh/sshd_config', 'root', '0600'), ('/etc/crontab', 'root', '0600'),",
      '] %}',
      '{% for path, group, mode in files %}',
      'harden_file_permissions_{{ loop.index }}:',
      '  file.managed:',
      '    - name: {{ path }}',
      '    - user: root',
      '    - group: {{ group }}',
      "    - mode: '{{ mode }}'",
      '    - replace: False',
      '    - create: False',
      '{% endfor %}',
      '',
      "{% for name in ['d', 'hourly', 'daily', 'weekly', 'monthly'] %}",
      "{% if salt['file.directory_exists']('/etc/cron.' ~ name) %}",
      'harden_file_permissions_cron_{{ name }}:',
      '  file.directory:',
      '    - name: /etc/cron.{{ name }}',
      '    - user: root',
      '    - group: root',
      "    - mode: '0700'",
      '{% endif %}',
      '{% endfor %}',
    ],
  },
  {
    id: 'modules',
    label: 'Block kernel modules that servers do not need',
    about: 'Stops rarely used file systems and network protocols from being loaded. Each has had security holes, and a server that never uses them loses nothing.',
    text: [
      'harden_modules:',
      '  file.managed:',
      '    - name: /etc/modprobe.d/harden-unused.conf',
      '    - makedirs: True',
      "    - mode: '0644'",
      '    - contents: |',
      '        install cramfs /bin/false',
      '        install freevxfs /bin/false',
      '        install hfs /bin/false',
      '        install hfsplus /bin/false',
      '        install jffs2 /bin/false',
      '        install dccp /bin/false',
      '        install sctp /bin/false',
      '        install rds /bin/false',
      '        install tipc /bin/false',
    ],
  },
  {
    id: 'core_dumps',
    label: 'No core dumps',
    about: 'A crashed program no longer writes its memory to disk. Such files can hold passwords and keys.',
    text: [
      'harden_core_dumps:',
      '  file.managed:',
      '    - name: /etc/security/limits.d/60-harden-core.conf',
      "    - mode: '0644'",
      '    - contents: |',
      '        * hard core 0',
    ],
  },
];

// What several rules share: the settings are checked and loaded once, after the files are in place.
const SSH_TAIL = (ids) => [
  '# Check the SSH settings as a whole, then let the SSH server read them.',
  '# A mistake stops here, and the running server keeps its old settings.',
  'harden_ssh_check:',
  '  cmd.run:',
  '    - name: sshd -t',
  '    - onchanges:',
  ...ids.map((id) => `      - file: harden_${id}`),
  '',
  'harden_ssh_reload:',
  '  cmd.run:',
  '    - name: systemctl try-reload-or-restart ssh',
  '    - onchanges:',
  '      - cmd: harden_ssh_check',
];
const SYSCTL_TAIL = (ids) => [
  '# Load these settings now; at the next start they are read from the files.',
  '# -e skips a setting that this kernel does not have.',
  'harden_sysctl_load:',
  '  cmd.run:',
  `    - name: ${ids.map((id) => `sysctl -e -p /etc/sysctl.d/60-harden-${id}.conf`).join(' && ')}`,
  '    - onchanges:',
  ...ids.map((id) => `      - file: harden_${id}`),
];

function bad(message, status) {
  const failure = new Error(message);
  failure.status = status || 400;
  return failure;
}

// What the page shows. usesRoot: VRMachine logs in as root (no sshUser), so "no root login" would lock it out.
function list(usesRoot) {
  return RULES.map((rule) => {
    const risky = Boolean(rule.needsUser && usesRoot);
    return { id: rule.id, label: rule.label, about: rule.about, checked: !risky, caution: risky ? rule.caution : '' };
  });
}

function hasHardening(content) {
  return /^(?:harden_[a-z0-9_]+|'harden_[a-z0-9_]+'|"harden_[a-z0-9_]+")\s*:\s*$/m.test(content) || /^harden_[a-z0-9_{}. ]+:\s*$/m.test(content);
}

function build(ids) {
  const picked = RULES.filter((rule) => ids.includes(rule.id));
  const lines = [
    '# ---- Hardening for Ubuntu -------------------------------------------',
    `# ${picked.length} rule${picked.length === 1 ? '' : 's'}, picked with "Harden" in the State Builder of VRMachine.`,
    '# Try it with a dry run first. To take a rule back, delete its block',
    '# here and remove the file it wrote on the minion.',
  ];
  picked.forEach((rule, index) => {
    lines.push('', `# ${index + 1}. ${rule.label}`, ...rule.text);
  });
  const ssh = picked.filter((rule) => rule.ssh).map((rule) => rule.id);
  const sysctl = picked.filter((rule) => rule.sysctl).map((rule) => rule.id);
  if (ssh.length) lines.push('', ...SSH_TAIL(ssh));
  if (sysctl.length) lines.push('', ...SYSCTL_TAIL(sysctl));
  return lines.join('\n') + '\n';
}

// Add the picked rules to the text of a state file.
// Returns { content, block, rules: [labels], states: number of state IDs }.
function add(current, wanted) {
  const ids = [...new Set((Array.isArray(wanted) ? wanted : []).map((id) => String(id)))];
  const unknown = ids.find((id) => !RULES.some((rule) => rule.id === id));
  if (unknown !== undefined) throw bad('That is not one of the hardening rules.');
  if (!ids.length) throw bad('Tick at least one rule.');
  let content = String(current === undefined || current === null ? '' : current).replace(/\r\n?/g, '\n');
  if (hasHardening(content)) {
    throw bad('This file already holds hardening rules (states whose ID starts with "harden_"). Delete that block or press Clear, then add them again.', 409);
  }
  const block = build(ids);
  content = content.replace(/\n*$/, '');
  content = (content ? content + '\n\n' : '') + block;
  return {
    content, block,
    rules: RULES.filter((rule) => ids.includes(rule.id)).map((rule) => rule.label),
    states: block.split('\n').filter((line) => /^harden_[a-z0-9_{}. ]+:$/.test(line)).length,
  };
}

module.exports = { RULES, list, add, build, hasHardening };
