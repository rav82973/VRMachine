'use strict';
// Ready-made states for common apps: the "Apps" list in step 3 of the State Builder.
//
// Each entry is a complete, small set of states that works as it is on the lab's minions
// (Ubuntu 22.04 and 24.04). Picking one adds its text to the state file in the editor;
// nothing is saved or applied until the user presses the buttons.
//
// There are two kinds. A server (nginx, MySQL, Docker ...) is a package, perhaps a file,
// and a service that is kept running. A set of tools (the developer machine, Node.js) is
// one or more lists of packages, with no service.
//
// The package names, service names and paths were checked against the Ubuntu 22.04 and
// 24.04 package archives, and the states were applied on Ubuntu 24.04 with Salt 3008.6.
// The one exception is Docker: its packages were resolved against a clean 22.04 and 24.04
// and its service file was found in the package, but the test machine already had Docker
// from docker.com, which cannot be installed next to Ubuntu's docker.io, so it was not applied.

const APPS = {
  nginx: {
    label: 'nginx (web server)',
    about: 'Installs nginx, puts a start page in place and keeps the service running.',
    next: 'After Apply, open http://<IP address of the minion>/ in a browser.',
    conflicts: ['apache'],
    why: 'Both listen on port 80 and both use /var/www/html/index.html, so one minion cannot run nginx and Apache as they are.',
    text: [
      '# ---- nginx: a web server ---------------------------------------------',
      '# Installs nginx, puts a start page in place and keeps the service',
      '# running. Written for Ubuntu and Debian.',
      '# After Apply, open http://<IP address of the minion>/',
      'nginx_package:',
      '  pkg.installed:',
      '    - name: nginx',
      '',
      'nginx_start_page:',
      '  file.managed:',
      '    - name: /var/www/html/index.html',
      "    - mode: '0644'",
      '    - contents: |',
      '        <!doctype html>',
      "        <title>nginx on {{ grains['id'] }}</title>",
      "        <h1>nginx is running on {{ grains['id'] }}</h1>",
      '        <p>This page was put here by Salt.</p>',
      '    - require:',
      '      - pkg: nginx_package',
      '',
      'nginx_service:',
      '  service.running:',
      '    - name: nginx',
      '    - enable: True',
      '    - require:',
      '      - pkg: nginx_package',
    ],
  },
  apache: {
    label: 'Apache (web server)',
    about: 'Installs Apache, puts a start page in place and keeps the service running.',
    next: 'After Apply, open http://<IP address of the minion>/ in a browser.',
    conflicts: ['nginx'],
    why: 'Both listen on port 80 and both use /var/www/html/index.html, so one minion cannot run nginx and Apache as they are.',
    text: [
      '# ---- Apache: a web server --------------------------------------------',
      '# Installs Apache, puts a start page in place and keeps the service',
      '# running. Written for Ubuntu and Debian, where the package and the',
      '# service are called apache2.',
      '# After Apply, open http://<IP address of the minion>/',
      'apache_package:',
      '  pkg.installed:',
      '    - name: apache2',
      '',
      'apache_start_page:',
      '  file.managed:',
      '    - name: /var/www/html/index.html',
      "    - mode: '0644'",
      '    - contents: |',
      '        <!doctype html>',
      "        <title>Apache on {{ grains['id'] }}</title>",
      "        <h1>Apache is running on {{ grains['id'] }}</h1>",
      '        <p>This page was put here by Salt.</p>',
      '    - require:',
      '      - pkg: apache_package',
      '',
      'apache_service:',
      '  service.running:',
      '    - name: apache2',
      '    - enable: True',
      '    - require:',
      '      - pkg: apache_package',
    ],
  },
  mysql: {
    label: 'MySQL (database server)',
    about: 'Installs MySQL, adds a settings file of your own and keeps the service running. The service restarts when the settings change.',
    next: 'After Apply, "sudo mysql" in a terminal on the minion opens the MySQL shell.',
    conflicts: [],
    text: [
      '# ---- MySQL: a database server ----------------------------------------',
      '# Installs MySQL, adds a settings file of your own and keeps the service',
      '# running. Change a value in mysql_settings and apply again: the service',
      '# restarts by itself. Written for Ubuntu.',
      '# After Apply, "sudo mysql" on the minion opens the MySQL shell.',
      'mysql_package:',
      '  pkg.installed:',
      '    - name: mysql-server',
      '',
      'mysql_settings:',
      '  file.managed:',
      '    - name: /etc/mysql/mysql.conf.d/zz-salt.cnf',
      "    - mode: '0644'",
      '    - contents: |',
      '        # Managed by Salt. Change the values in the state file.',
      '        [mysqld]',
      '        max_connections = 100',
      '    - require:',
      '      - pkg: mysql_package',
      '',
      'mysql_service:',
      '  service.running:',
      '    - name: mysql',
      '    - enable: True',
      '    - require:',
      '      - pkg: mysql_package',
      '    - watch:',
      '      - file: mysql_settings',
    ],
  },
  postgresql: {
    label: 'PostgreSQL (database server)',
    about: 'Installs PostgreSQL and keeps the service running.',
    next: 'After Apply, "sudo -u postgres psql" in a terminal on the minion opens the PostgreSQL shell.',
    conflicts: [],
    text: [
      '# ---- PostgreSQL: a database server -----------------------------------',
      '# Installs PostgreSQL and keeps the service running. Written for Ubuntu',
      '# and Debian.',
      '# After Apply, "sudo -u postgres psql" on the minion opens its shell.',
      'postgresql_package:',
      '  pkg.installed:',
      '    - name: postgresql',
      '',
      'postgresql_service:',
      '  service.running:',
      '    - name: postgresql',
      '    - enable: True',
      '    - require:',
      '      - pkg: postgresql_package',
    ],
  },
  redis: {
    label: 'Redis (in-memory data store)',
    about: 'Installs Redis and keeps the service running.',
    next: 'After Apply, "redis-cli ping" in a terminal on the minion answers PONG.',
    conflicts: [],
    text: [
      '# ---- Redis: an in-memory data store ----------------------------------',
      '# Installs Redis and keeps the service running. Written for Ubuntu and',
      '# Debian, where the package and the service are called redis-server.',
      '# After Apply, "redis-cli ping" on the minion answers PONG.',
      'redis_package:',
      '  pkg.installed:',
      '    - name: redis-server',
      '',
      'redis_service:',
      '  service.running:',
      '    - name: redis-server',
      '    - enable: True',
      '    - require:',
      '      - pkg: redis_package',
    ],
  },
  devmachine: {
    label: 'Developer machine (Git, compilers, Python, everyday tools)',
    about: 'Installs what a developer expects on Ubuntu: Git and command-line tools, the C/C++ build tools, and Python 3 with pip, venv and pipx.',
    next: 'After Apply, "git --version", "gcc --version" and "python --version" answer in a terminal on the minion. Install Python programs with pipx, and work on a project in a venv: python -m venv .venv',
    conflicts: [],
    text: [
      '# ---- Developer machine: Git, compilers, Python, everyday tools -------',
      '# Turns an Ubuntu minion into a machine to develop on. Three lists of',
      '# packages; take out the lines you do not want, or add your own.',
      '# After Apply, "git --version", "gcc --version" and "python --version"',
      '# answer on the minion.',
      'devmachine_tools:',
      '  pkg.installed:',
      '    - pkgs:',
      '      - git',
      '      - curl',
      '      - wget',
      '      - ca-certificates',
      '      - gnupg',
      '      - unzip',
      '      - zip',
      '      - rsync',
      '      - jq',
      '      - ripgrep',
      '      - tree',
      '      - htop',
      '      - tmux',
      '      - vim',
      '',
      '# Compilers and what is needed to build software from source: gcc, g++',
      '# and make (build-essential), a debugger, and the headers most builds',
      '# ask for. shellcheck finds mistakes in shell scripts.',
      'devmachine_build:',
      '  pkg.installed:',
      '    - pkgs:',
      '      - build-essential',
      '      - pkg-config',
      '      - gdb',
      '      - libssl-dev',
      '      - libffi-dev',
      '      - shellcheck',
      '',
      '# Python 3 as Ubuntu ships it. python-is-python3 makes the command',
      '# "python" work. Ubuntu keeps pip away from the system Python, so',
      '# install programs with pipx and work on a project in a venv:',
      '#   pipx install ruff        python -m venv .venv',
      'devmachine_python:',
      '  pkg.installed:',
      '    - pkgs:',
      '      - python3',
      '      - python3-pip',
      '      - python3-venv',
      '      - python3-dev',
      '      - python-is-python3',
      '      - pipx',
      '',
      '# New Git repositories start on the branch "main". An /etc/gitconfig',
      '# that is already there is left as it is (replace: False).',
      'devmachine_git_defaults:',
      '  file.managed:',
      '    - name: /etc/gitconfig',
      "    - mode: '0644'",
      '    - replace: False',
      '    - contents: |',
      '        [init]',
      '            defaultBranch = main',
      '    - require:',
      '      - pkg: devmachine_tools',
    ],
  },
  nodejs: {
    label: 'Node.js (JavaScript runtime and npm)',
    about: 'Installs Node.js and npm, in the versions Ubuntu ships.',
    next: 'After Apply, "node --version" and "npm --version" answer in a terminal on the minion.',
    conflicts: [],
    text: [
      '# ---- Node.js: JavaScript runtime and npm -----------------------------',
      '# Installs Node.js and npm in the versions Ubuntu ships: Node.js 18 on',
      '# Ubuntu 24.04, Node.js 12 on 22.04. Written for Ubuntu and Debian.',
      '# After Apply, "node --version" and "npm --version" answer on the minion.',
      'nodejs_packages:',
      '  pkg.installed:',
      '    - pkgs:',
      '      - nodejs',
      '      - npm',
    ],
  },
  docker: {
    label: 'Docker (containers)',
    about: 'Installs Docker with Compose and Buildx from Ubuntu\'s own packages and keeps the service running. Not for a machine that already has Docker from docker.com.',
    next: 'After Apply, "sudo docker run --rm hello-world" in a terminal on the minion pulls and runs a test container.',
    conflicts: [],
    text: [
      '# ---- Docker: containers ----------------------------------------------',
      "# Installs Docker from Ubuntu's own packages, with the Compose and",
      '# Buildx plugins ("docker compose", "docker buildx"), and keeps the',
      '# service running. Written for Ubuntu.',
      '# After Apply, "sudo docker run --rm hello-world" on the minion pulls',
      '# and runs a test container. Only root and members of the group',
      '# "docker" may use Docker; that group is as powerful as root.',
      '# Leave this out on a machine that has Docker from docker.com',
      '# (docker-ce): the two cannot be installed side by side.',
      'docker_package:',
      '  pkg.installed:',
      '    - name: docker.io',
      '',
      'docker_plugins:',
      '  pkg.installed:',
      '    - pkgs:',
      '      - docker-compose-v2',
      '      - docker-buildx',
      '    - require:',
      '      - pkg: docker_package',
      '',
      'docker_service:',
      '  service.running:',
      '    - name: docker',
      '    - enable: True',
      '    - require:',
      '      - pkg: docker_package',
    ],
  },
};

function bad(message, status) {
  const failure = new Error(message);
  failure.status = status || 400;
  return failure;
}

// The IDs of the states in an app's text: the lines that start a state.
function idsOf(app) {
  return app.text.filter((line) => /^[a-z][a-z0-9_]*:$/.test(line)).map((line) => line.slice(0, -1));
}

function blockOf(app) {
  return app.text.join('\n') + '\n';
}

// What the page shows in the "Apps" list.
function list() {
  return Object.entries(APPS).map(([id, app]) => ({ id, label: app.label, about: app.about, states: idsOf(app) }));
}

function hasState(content, id) {
  return new RegExp('^(?:' + id + "|'" + id + "'|\"" + id + '")\\s*:\\s*$', 'm').test(content);
}

// Add one app's states to the text of a state file.
// Returns { content, block, ids, label, next }: the new text, and what was added.
function add(current, value) {
  const id = String(value || '');
  const app = Object.prototype.hasOwnProperty.call(APPS, id) ? APPS[id] : null;
  if (!app) throw bad('Pick an app from the list.');
  let content = String(current === undefined || current === null ? '' : current).replace(/\r\n?/g, '\n');
  const ids = idsOf(app);
  const there = ids.find((item) => hasState(content, item));
  if (there) {
    throw bad(`This file already has the states for ${app.label}: the ID "${there}" is in it. Change what is there, or press Clear to start over.`, 409);
  }
  for (const other of app.conflicts) {
    if (idsOf(APPS[other]).some((item) => hasState(content, item))) {
      throw bad(`This file already installs ${APPS[other].label}. ${app.why} Keep one of them in this file, and put the other in a formula of its own for another minion.`, 409);
    }
  }
  const block = blockOf(app);
  content = content.replace(/\n*$/, '');
  content = (content ? content + '\n\n' : '') + block;
  return { content, block, ids, label: app.label, next: app.next };
}

module.exports = { APPS, list, add, idsOf, blockOf };
