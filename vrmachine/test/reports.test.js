'use strict';
// Tests for the history behind the Reports tab, the plugin host and the e-mail plugin.
// The mail tests talk to a small SMTP server that runs inside the test; no mail leaves this machine.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const tls = require('tls');
const path = require('path');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');

const { createApp } = require('../server');
const events = require('../lib/events');
const historyLog = require('../lib/history');
const pluginHost = require('../lib/plugins');
const smtp = require('../plugins/email/smtp');
const email = require('../plugins/email/plugin');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-reports-'));
const dataDir = () => fs.mkdtempSync(path.join(work, 'data-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await sleep(15);
  }
  throw new Error('timed out waiting for ' + what);
}

// ---- sample events, in the form "salt-run state.event" prints them --------------------------
const line = (tag, data) => `${tag}\t${JSON.stringify(data)}`;
const LOGIN = line('salt/beacon/salt-minion/anomaly_watch/login', {
  check: 'logins', severity: 'high', user: 'root', source: '203.0.113.50',
  reasons: ['root logged in directly', 'the login came from outside the local network'],
  summary: 'root logged in from 203.0.113.50: root logged in directly; the login came from outside the local network',
  id: 'salt-minion', _stamp: '2026-12-05T10:00:00.123456',
});
const BROWSING = line('salt/beacon/salt-minion/anomaly_watch/browsing', { severity: 'medium', summary: '/root was listed. Logged in: nobody', reasons: ['the folder was listed'], id: 'salt-minion', _stamp: '2026-12-05T10:00:05.000000' });
const SERVICE = line('salt/beacon/web2/service/nginx', { nginx: { running: false }, service_name: 'nginx', id: 'web2', _stamp: '2026-12-05T10:01:00.000000' });
const APPLIED = line('salt/job/20261205100200000000/ret/salt-minion', {
  cmd: '_return', id: 'salt-minion', fun: 'state.apply', fun_args: ['web'], jid: '20261205100200000000', success: true, retcode: 0,
  return: {
    'pkg_|-nginx_package_|-nginx_|-installed': { result: true, changes: {}, comment: 'All specified packages are already installed' },
    'file_|-nginx_start_page_|-/var/www/html/index.html_|-managed': { result: true, changes: { diff: 'New file' }, comment: 'updated' },
  },
  _stamp: '2026-12-05T10:02:00.000000',
});
const DRY = line('salt/job/20261205100300000000/ret/salt-minion', {
  id: 'salt-minion', fun: 'state.apply', fun_args: ['web', { test: true }], jid: '20261205100300000000', success: true, retcode: 0,
  return: { 'file_|-a_|-a_|-managed': { result: null, changes: {}, comment: 'would be created' }, 'pkg_|-b_|-b_|-installed': { result: true, changes: {} } },
  _stamp: '2026-12-05T10:03:00.000000',
});
const FAILED = line('salt/job/20261205100400000000/ret/web2', {
  id: 'web2', fun: 'state.sls', fun_args: ['db', 'test=False'], jid: '20261205100400000000', success: false, retcode: 2,
  return: { 'pkg_|-db_|-nosuchpackage_|-installed': { result: false, changes: {}, comment: 'Package nosuchpackage not found' }, 'file_|-x_|-x_|-managed': { result: true, changes: {} } },
  _stamp: '2026-12-05T10:04:00.000000',
});
const UNREADABLE = line('salt/job/20261205100500000000/ret/web2', { id: 'web2', fun: 'state.apply', fun_args: ['broken'], success: false, retcode: 1, return: ['Rendering SLS broken failed: mapping values are not allowed here'], _stamp: '2026-12-05T10:05:00.000000' });
const ORCH = line('salt/run/20261205100600000000/ret', { fun: 'runner.state.orchestrate', fun_args: ['orch.deploy'], jid: '20261205100600000000', success: true, return: { data: {}, outputter: 'highstate', retcode: 0 }, _stamp: '2026-12-05T10:06:00.000000' });
const PENDING = line('salt/auth', { result: true, act: 'pend', id: 'stranger', pub: '-----BEGIN PUBLIC KEY-----', _stamp: '2026-12-05T10:07:00.000000' });
const NOISE = [
  line('salt/job/20261205100800000000/new', { fun: 'test.ping', tgt: '*', minions: ['salt-minion'], _stamp: '2026-12-05T10:08:00.000000' }),
  line('salt/job/20261205100800000000/ret/salt-minion', { id: 'salt-minion', fun: 'test.ping', return: true, success: true, _stamp: '2026-12-05T10:08:00.100000' }),
  line('salt/auth', { act: 'accept', id: 'salt-minion', result: true, _stamp: '2026-12-05T10:08:01.000000' }),
  line('salt/job/20261205100900000000/ret/salt-minion', { id: 'salt-minion', fun: 'state.show_sls', fun_args: ['web'], return: {}, success: true, _stamp: '2026-12-05T10:09:00.000000' }),
  line('salt/run/20261205101000000000/ret', { fun: 'runner.fileserver.clear_file_list_cache', return: true, success: true, _stamp: '2026-12-05T10:10:00.000000' }),
];
const parse = (text) => events.parseLine(text);
const MIDDAY = Date.parse('2026-12-05T12:00:00Z');

test('the history keeps beacon events, findings, state runs and unknown keys, and nothing else', () => {
  const kinds = [LOGIN, BROWSING, SERVICE, APPLIED, DRY, FAILED, UNREADABLE, ORCH, PENDING].map((text) => historyLog.classify(parse(text)));
  assert.deepEqual(kinds.map((item) => item.type), ['finding', 'finding', 'beacon', 'state', 'state', 'state', 'state', 'orchestration', 'key']);
  for (const text of NOISE) assert.equal(historyLog.classify(parse(text)), null, text.slice(0, 60));
  assert.equal(historyLog.classify(null), null);

  const [login, browsing, service, applied, dry, failed, unreadable, orch, pending] = kinds;
  assert.deepEqual([login.at, login.minion, login.beacon, login.what, login.severity], ['2026-12-05T10:00:00.123Z', 'salt-minion', 'anomaly_watch', 'login', 'high']);
  assert.deepEqual(login.reasons, ['root logged in directly', 'the login came from outside the local network']);
  assert.equal(browsing.severity, 'medium');
  assert.deepEqual([service.minion, service.beacon, service.severity, service.summary], ['web2', 'service', '', 'service: nginx']);
  assert.deepEqual([applied.state, applied.dry, applied.ok, applied.total, applied.changed, applied.failed], ['web', false, true, 2, 1, 0]);
  assert.equal(applied.summary, 'applied "web": 2 succeeded (1 changed), 0 failed');
  assert.deepEqual([dry.dry, dry.ok, dry.wouldChange, dry.summary], [true, true, 1, 'dry run of "web": 1 would change']);
  assert.deepEqual([failed.state, failed.dry, failed.ok, failed.failed, failed.severity, failed.error], ['db', false, false, 1, 'high', 'Package nosuchpackage not found']);
  assert.equal(failed.summary, 'applied "db": 1 succeeded (0 changed), 1 failed');
  assert.deepEqual([unreadable.ok, unreadable.summary], [false, 'applied "broken": Rendering SLS broken failed: mapping values are not allowed here']);
  assert.deepEqual([orch.state, orch.ok, orch.minion, orch.summary], ['orch.deploy', true, 'master', 'ran orchestration "orch.deploy": succeeded']);
  assert.deepEqual([pending.minion, pending.severity, pending.what], ['stranger', 'medium', 'pend']);
  // What a beacon says is cut to size and never trusted as a severity.
  const odd = historyLog.classify(parse(line('salt/beacon/m/x/y', { severity: '<b>', summary: 'a'.repeat(2000), reasons: 'not a list' })));
  assert.deepEqual([odd.type, odd.severity, odd.summary.length, odd.reasons], ['beacon', '', 400, []]);
});

test('the history is stored on disk, survives a restart, and can be filtered and cleared', () => {
  const folder = dataDir();
  let clock = MIDDAY;
  const first = historyLog.create({ dataDir: folder, now: () => clock });
  for (const text of [LOGIN, BROWSING, SERVICE, APPLIED, DRY, FAILED, ORCH, PENDING, ...NOISE]) first.record(parse(text));
  assert.equal(first.record(parse(PENDING)), null, 'a waiting key that asks again within ten minutes is one entry');
  clock += 11 * 60 * 1000;
  assert.ok(first.record(parse(PENDING)));
  assert.equal(fs.readFileSync(first.file, 'utf8').trim().split('\n').length, 9);
  if (process.platform !== 'win32') assert.equal(fs.statSync(first.file).mode & 0o077, 0, 'only the owner can read the history');
  fs.appendFileSync(first.file, '{"type": "state", "at": "2026-12-05T1');      // a line cut off by a power loss

  const again = historyLog.create({ dataDir: folder, now: () => clock });
  const all = again.query({});
  assert.equal(all.stored, 9);
  assert.deepEqual(all.totals, { findingsHigh: 1, findingsMedium: 1, findingsInfo: 0, beaconEvents: 1, keyEvents: 2, statesApplied: 1, statesFailed: 1, dryRuns: 1, orchestrations: 1 });
  assert.equal(all.items[0].type, 'key', 'newest first');
  assert.deepEqual(all.minions, ['master', 'salt-minion', 'stranger', 'web2']);
  assert.equal(all.oldest, '2026-12-05T10:00:00.123Z');
  assert.deepEqual(again.query({ type: 'security' }).items.map((item) => item.type), ['key', 'key', 'finding', 'finding']);
  assert.deepEqual(again.query({ type: 'runs' }).items.map((item) => item.state), ['orch.deploy', 'db', 'web', 'web']);
  assert.deepEqual(again.query({ minion: 'web2' }).items.map((item) => item.type), ['state', 'beacon']);
  assert.equal(again.query({ minion: 'web2' }).totals.statesFailed, 1);
  assert.equal(again.query({ limit: 2 }).items.length, 2);
  assert.equal(again.query({ limit: 2 }).matched, 9);
  // "the last day" is counted from now: two days later nothing is left in it, but everything is still stored
  clock += 2 * 24 * 3600 * 1000;
  assert.equal(again.query({ days: 1 }).items.length, 0);
  assert.equal(again.query({ days: 7 }).items.length, 9);
  assert.equal(again.query({ days: 0 }).items.length, 9);

  assert.deepEqual(again.clear(), { cleared: true });
  assert.equal(again.query({}).stored, 0);
  assert.equal(fs.existsSync(again.file), false);
  assert.equal(historyLog.create({ dataDir: folder }).query({}).stored, 0);
});

test('the history never grows past its limit', () => {
  const log = historyLog.create({ dataDir: dataDir() });
  const event = parse(SERVICE);
  for (let i = 0; i < 5005; i += 1) log.record(event);
  const stored = log.query({ days: 0 }).stored;
  assert.ok(stored > 3990 && stored <= 5000, String(stored));
  assert.equal(fs.readFileSync(log.file, 'utf8').trim().split('\n').length, stored);
});

// ---- a stand-in mail server -------------------------------------------------------------
let certificate = null;
try {
  const key = path.join(work, 'key.pem');
  const cert = path.join(work, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  certificate = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
} catch (err) {
  certificate = null;
}

// options: tls (encrypted from the start), starttls (offer the upgrade), auth ('PLAIN' | 'LOGIN' | ''),
// user, password, refuse (addresses the server does not take), silent (never answer)
function mailServer(options) {
  const opts = Object.assign({ auth: '', user: 'lab', password: 'app-password-for-tests' }, options);
  const got = { mails: [], commands: [], secure: [], logins: 0 };
  const serve = (socket, secure, greet) => {
    if (opts.silent) return;
    let buffer = '';
    let mail = null;
    let inData = false;
    let loginStep = 0;
    let loginUser = '';
    let authed = !opts.auth;
    const say = (text) => socket.write(text + '\r\n');
    const hello = () => {
      const lines = ['250-test.invalid', '250-SIZE 1000000'];
      if (opts.starttls && !secure) lines.push('250-STARTTLS');
      if (opts.auth && (secure || !opts.starttls)) lines.push('250-AUTH ' + opts.auth);
      lines.push('250 OK');
      say(lines.join('\r\n'));
    };
    if (greet !== false) say('220 test.invalid ready');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const text = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (text === '.') {
            inData = false;
            got.mails.push(Object.assign(mail, { secure }));
            mail = null;
            say('250 queued as TEST1');
          } else mail.data += (text.startsWith('..') ? text.slice(1) : text) + '\r\n';
          continue;
        }
        if (loginStep === 1) { loginUser = Buffer.from(text, 'base64').toString(); loginStep = 2; say('334 UGFzc3dvcmQ6'); continue; }
        if (loginStep === 2) {
          loginStep = 0;
          authed = loginUser === opts.user && Buffer.from(text, 'base64').toString() === opts.password;
          got.logins += 1;
          say(authed ? '235 welcome' : '535 wrong user name or password');
          continue;
        }
        got.commands.push(/^AUTH PLAIN /.test(text) ? 'AUTH PLAIN (hidden)' : text);
        got.secure.push(secure);
        const verb = text.split(' ')[0].toUpperCase();
        if (verb === 'EHLO') hello();
        else if (verb === 'STARTTLS' && opts.starttls && !secure) {
          say('220 go ahead');
          socket.removeAllListeners('data');
          const upgraded = new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext(certificate) });
          serve(upgraded, true, false);      // the same conversation goes on, encrypted, without a new greeting
          return;
        } else if (verb === 'AUTH' && /^AUTH PLAIN /.test(text)) {
          const parts = Buffer.from(text.slice(11), 'base64').toString().split('\0');
          authed = parts[1] === opts.user && parts[2] === opts.password;
          got.logins += 1;
          say(authed ? '235 welcome' : '535 wrong user name or password');
        } else if (text === 'AUTH LOGIN') { loginStep = 1; say('334 VXNlcm5hbWU6'); }
        else if (verb === 'MAIL') {
          if (!authed) say('530 log in first');
          else { mail = { from: text, to: [], data: '' }; say('250 sender ok'); }
        } else if (verb === 'RCPT') {
          const address = /<(.+)>/.exec(text)[1];
          if ((opts.refuse || []).includes(address)) say('550 no such mailbox here');
          else { mail.to.push(address); say('250 receiver ok'); }
        } else if (verb === 'DATA') { inData = true; say('354 end with a dot'); }
        else if (verb === 'QUIT') { say('221 bye'); socket.end(); }
        else say('500 what?');
      }
    });
  };
  const server = opts.tls ? tls.createServer(certificate, (socket) => serve(socket, true)) : net.createServer((socket) => serve(socket, false));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ got, port: server.address().port, close: () => new Promise((done) => { server.close(done); if (server.closeAllConnections) server.closeAllConnections(); }) })));
}

const body = (mail) => Buffer.from(mail.data.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
const header = (mail, name) => (new RegExp(`^${name}: (.*(?:\\r\\n .*)*)`, 'mi').exec(mail.data.split('\r\n\r\n')[0]) || [])[1];
const base = (port, more) => Object.assign({ host: '127.0.0.1', port, security: 'none', from: 'lab@example.com', to: 'you@example.com' }, more);

test('a mail is handed to a mail server, with its text and headers intact', async (t) => {
  const server = await mailServer({});
  t.after(server.close);
  const text = 'First line\n.a line that starts with a dot\nUmlauts: äöü, a long line: ' + 'x'.repeat(300) + '\n';
  const result = await smtp.send(base(server.port, { to: 'you@example.com, second@example.org' }), { subject: 'Grüße: a subject with ünicode that is long enough to need more than one encoded word', text, fromName: 'VRMachine' });
  assert.deepEqual(result.accepted, ['you@example.com', 'second@example.org']);
  assert.match(result.reply, /^250 queued/);
  const mail = server.got.mails[0];
  assert.equal(mail.from, 'MAIL FROM:<lab@example.com>');
  assert.deepEqual(mail.to, ['you@example.com', 'second@example.org']);
  assert.equal(body(mail), text.replace(/\n/g, '\r\n'));
  assert.equal(header(mail, 'From'), 'VRMachine <lab@example.com>');
  assert.equal(header(mail, 'To'), '<you@example.com>, <second@example.org>');
  const subject = header(mail, 'Subject').split(/\r\n /).map((word) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(word)[1], 'base64').toString('utf8')).join('');
  assert.equal(subject, 'Grüße: a subject with ünicode that is long enough to need more than one encoded word');
  assert.ok(mail.data.split('\r\n').every((row) => row.length <= 78), 'no line is longer than mail allows');
  assert.match(mail.data, /^Content-Transfer-Encoding: base64$/m);
  await until(() => server.got.commands.includes('QUIT'), 'the goodbye');
  assert.deepEqual(server.got.commands.filter((command) => !/^EHLO /.test(command)), ['MAIL FROM:<lab@example.com>', 'RCPT TO:<you@example.com>', 'RCPT TO:<second@example.org>', 'DATA', 'QUIT']);
});

test('text cannot add headers or commands of its own', async (t) => {
  const server = await mailServer({});
  t.after(server.close);
  await smtp.send(base(server.port), { subject: 'one\r\nBcc: thief@example.com\r\n\r\nbody', text: 'x\r\n.\r\nMAIL FROM:<a@b.c>' });
  const mail = server.got.mails[0];
  assert.equal(server.got.mails.length, 1);
  assert.equal(header(mail, 'Bcc'), undefined);
  assert.equal(header(mail, 'Subject'), 'one Bcc: thief@example.com body');
  assert.equal(body(mail), 'x\r\n.\r\nMAIL FROM:<a@b.c>');
  for (const wrong of ['a@b.c\r\nRCPT TO:<x@y.z>', 'no-at-sign', 'a b@c.d', '<a@b.c>', 'a@b.c>', '']) {
    await assert.rejects(smtp.send(base(server.port, { to: wrong }), { subject: 's', text: 't' }), { status: 400 }, wrong);
    await assert.rejects(smtp.send(base(server.port, { from: wrong }), { subject: 's', text: 't' }), { status: 400 }, wrong);
  }
  await assert.rejects(smtp.send(base(server.port, { host: 'bad host\r\n' }), { subject: 's', text: 't' }), /host name/);
  await assert.rejects(smtp.send(base(0), { subject: 's', text: 't' }), /port/);
  await assert.rejects(smtp.send(base(server.port, { to: Array.from({ length: 11 }, (v, i) => `u${i}@example.com`).join(',') }), { subject: 's', text: 't' }), /At most 10/);
  assert.equal(server.got.mails.length, 1, 'none of the refused mails reached the server');
});

test('a password is only sent over an encrypted connection', async (t) => {
  const plain = await mailServer({ auth: 'PLAIN' });
  t.after(plain.close);
  // to another computer, in the clear: refused before anything is sent
  await assert.rejects(smtp.send(base(25, { host: 'smtp.example.com', user: 'lab', password: 'x' }), { subject: 's', text: 't' }), /Without encryption the password/);
  // a server that does not offer STARTTLS: nothing is sent, not even the user name
  await assert.rejects(smtp.send(base(plain.port, { security: 'starttls', user: 'lab', password: 'app-password-for-tests' }), { subject: 's', text: 't' }), /does not offer STARTTLS/);
  assert.equal(plain.got.logins, 0);
  assert.equal(plain.got.mails.length, 0);
  // a mail server on this computer itself may be used without encryption
  const local = await smtp.send(base(plain.port, { user: 'lab', password: 'app-password-for-tests' }), { subject: 's', text: 't' });
  assert.deepEqual(local.accepted, ['you@example.com']);
  await assert.rejects(smtp.send(base(plain.port, { user: 'lab', password: 'wrong' }), { subject: 's', text: 't' }), /refused the user name and password: 535/);
});

test('STARTTLS and TLS connections log in and deliver, and a certificate that cannot be checked stops the mail', { skip: !certificate && 'openssl is not installed' }, async (t) => {
  const upgrade = await mailServer({ starttls: true, auth: 'LOGIN PLAIN' });
  const direct = await mailServer({ tls: true, auth: 'LOGIN' });
  t.after(upgrade.close);
  t.after(direct.close);
  const trust = { tls: { ca: certificate.cert } };
  const login = { host: 'localhost', user: 'lab', password: 'app-password-for-tests' };

  let result = await smtp.send(base(upgrade.port, Object.assign({ security: 'starttls' }, login)), { subject: 'over starttls', text: 'hello' }, trust);
  assert.deepEqual(result.accepted, ['you@example.com']);
  assert.equal(upgrade.got.mails[0].secure, true);
  const authAt = upgrade.got.commands.indexOf('AUTH PLAIN (hidden)');
  assert.ok(authAt > upgrade.got.commands.indexOf('STARTTLS') && upgrade.got.secure[authAt] === true, 'the login travels after the upgrade');

  result = await smtp.send(base(direct.port, Object.assign({ security: 'tls' }, login)), { subject: 'over tls', text: 'hello' }, trust);
  assert.deepEqual(result.accepted, ['you@example.com']);
  assert.equal(direct.got.logins, 1, 'AUTH LOGIN is used when PLAIN is not offered');
  assert.equal(body(direct.got.mails[0]), 'hello');

  // without the certificate being trusted nothing is sent
  await assert.rejects(smtp.send(base(direct.port, Object.assign({ security: 'tls' }, login)), { subject: 's', text: 't' }), /certificate|self.signed/i);
  await assert.rejects(smtp.send(base(upgrade.port, Object.assign({ security: 'starttls' }, login)), { subject: 's', text: 't' }), /certificate|self.signed/i);
  assert.equal(direct.got.mails.length, 1);
  assert.equal(upgrade.got.mails.length, 1);
  assert.equal(upgrade.got.logins, 1, 'no password was sent to a server whose certificate did not check out');
});

test('a server that refuses, hangs or goes away gives a clear reason', async (t) => {
  const picky = await mailServer({ refuse: ['gone@example.com'] });
  const silent = await mailServer({ silent: true });
  t.after(picky.close);
  t.after(silent.close);
  const some = await smtp.send(base(picky.port, { to: 'gone@example.com, you@example.com' }), { subject: 's', text: 't' });
  assert.deepEqual(some.accepted, ['you@example.com']);
  assert.match(some.refused, /gone@example\.com: 550/);
  await assert.rejects(smtp.send(base(picky.port, { to: 'gone@example.com' }), { subject: 's', text: 't' }), /accepted none of the receivers.*550 no such mailbox/);
  await assert.rejects(smtp.send(base(silent.port), { subject: 's', text: 't' }, { timeoutMs: 150 }), /did not answer in time/);
  const closed = await mailServer({});
  await closed.close();
  await assert.rejects(smtp.send(base(closed.port), { subject: 's', text: 't' }), /connection to the mail server failed/);
});

// ---- the e-mail plugin --------------------------------------------------------------------
const record = (text) => historyLog.classify(parse(text));

test('the e-mail plugin mails what was asked for and nothing else', () => {
  const on = email.check({ host: 'smtp.example.com', from: 'lab@example.com', to: 'you@example.com' }, true);
  assert.deepEqual([on.port, on.security, on.findings, on.failedStates, on.keys, on.beacons, on.appliedStates, on.maxPerHour], [587, 'starttls', 'high', true, true, false, false, 20]);
  const wanted = (settings) => [LOGIN, BROWSING, SERVICE, APPLIED, DRY, FAILED, ORCH, PENDING].map((text) => email.wants(record(text), Object.assign({}, on, settings)) !== '');
  //                                      login  browse service applied dry    failed orch   pending
  assert.deepEqual(wanted({}),            [true, false, false, false, false, true, false, true]);
  assert.deepEqual(wanted({ findings: 'medium' }), [true, true, false, false, false, true, false, true]);
  assert.deepEqual(wanted({ findings: 'off', keys: false, failedStates: false }), [false, false, false, false, false, false, false, false]);
  assert.deepEqual(wanted({ beacons: true, appliedStates: true }), [true, false, true, true, false, true, true, true]);
  assert.equal(email.wants(null, on), '');

  const mail = email.compose(record(LOGIN), 'security finding', 3, 20);
  assert.equal(mail.subject, '[VRMachine] high: root logged in from 203.0.113.50: root logged in directly; the login came from outside the local network');
  assert.match(mail.text, /When: {4}2026-12-05T10:00:00\.123Z \(UTC\)\nWhere: {3}salt-minion\n/);
  assert.match(mail.text, /Event: {3}salt\/beacon\/salt-minion\/anomaly_watch\/login/);
  assert.match(mail.text, /Why it stands out:\n {2}- root logged in directly\n {2}- the login came from outside the local network/);
  assert.match(mail.text, /3 earlier events were not mailed because of the limit of 20 mails per hour\./);
  assert.match(email.compose(record(FAILED), 'failed run', 0, 20).text, /Salt said: Package nosuchpackage not found/);

  // settings: nothing is required while the plugin is off and empty; everything is when it is switched on
  assert.doesNotThrow(() => email.check({}, false));
  assert.throws(() => email.check({}, true), /Name the mail server/);
  assert.throws(() => email.check({ host: 'smtp.example.com', from: 'lab@example.com' }, true), /at least one address/);
  assert.throws(() => email.check({ host: 'smtp.example.com', from: 'nope', to: 'you@example.com' }, false), /sender address is not an e-mail address/);
  assert.throws(() => email.check({ host: 'smtp.example.com', from: 'a@b.c', to: 'you@example.com', security: 'none', user: 'u', password: 'p' }, true), /Without encryption/);
  assert.equal(email.check({ host: 'h.example', from: 'a@b.c', to: 'x@y.z;  x@y.z , q@r.s', maxPerHour: 9999 }, true).to, 'x@y.z, q@r.s');
  assert.equal(email.check({ maxPerHour: 9999 }, false).maxPerHour, 200);
});

test('the plugin host keeps settings and secrets, limits the mails and survives a failing plugin', async (t) => {
  const server = await mailServer({ auth: 'PLAIN' });
  t.after(server.close);
  const folder = dataDir();
  let clock = MIDDAY;
  const host = pluginHost.create({ dataDir: folder, now: () => clock });
  let listed = host.list();
  assert.deepEqual(listed.plugins.map((plugin) => [plugin.id, plugin.enabled, plugin.canTest]), [['email', false, true]]);
  assert.deepEqual(listed.problems, []);
  assert.equal(host.anyEnabled(), false);
  assert.deepEqual(await host.dispatch(record(LOGIN)), [], 'a plugin that is off is not told anything');

  assert.throws(() => host.save('email', { enabled: true, settings: {} }), /Name the mail server/);
  assert.throws(() => host.save('nope', {}), { status: 404 });
  const settings = { host: '127.0.0.1', port: server.port, security: 'none', user: 'lab', password: 'app-password-for-tests', from: 'lab@example.com', to: 'you@example.com', maxPerHour: 2, unknown: 'dropped' };
  let saved = host.save('email', { enabled: true, settings });
  assert.equal(saved.enabled, true);
  assert.equal(saved.settings.password, '', 'the password is never sent back');
  assert.deepEqual(saved.secretSet, { password: true });
  assert.equal(JSON.stringify(host.list()).includes('app-password-for-tests'), false);
  const stored = JSON.parse(fs.readFileSync(host.file, 'utf8'));
  assert.equal(stored.email.settings.password, 'app-password-for-tests');
  assert.equal(stored.email.settings.unknown, undefined);
  if (process.platform !== 'win32') assert.equal(fs.statSync(host.file).mode & 0o077, 0, 'only the owner can read the settings');
  // saving again with an empty password field keeps the stored one; "clear" forgets it
  saved = host.save('email', { settings: Object.assign({}, settings, { password: '', maxPerHour: 2 }) });
  assert.equal(JSON.parse(fs.readFileSync(host.file, 'utf8')).email.settings.password, 'app-password-for-tests');

  const test1 = await host.test('email');
  assert.match(test1.text, /took the test mail for you@example\.com \(250 queued/);
  assert.equal(server.got.mails.length, 1);

  // two mails an hour: the third finding is held back and the next mail says so
  assert.match((await host.dispatch(record(LOGIN)))[0].text, /^mailed to you@example\.com: root logged in/);
  assert.deepEqual(await host.dispatch(record(BROWSING)), [], 'medium findings were not asked for');
  assert.match((await host.dispatch(record(FAILED)))[0].text, /^mailed to/);
  assert.match((await host.dispatch(record(LOGIN)))[0].text, /^held back \(the limit of 2 mails per hour/);
  assert.equal(server.got.mails.length, 3);
  clock += 61 * 60 * 1000;
  await host.dispatch(record(LOGIN));
  assert.equal(server.got.mails.length, 4);
  assert.match(body(server.got.mails[3]), /1 earlier event was not mailed because of the limit of 2 mails per hour\./);
  assert.match(header(server.got.mails[1], 'Subject'), /^\[VRMachine\] high: root logged in from 203\.0\.113\.50/);
  listed = host.list().plugins[0];
  assert.equal(listed.last.ok, true);
  assert.ok(listed.handled >= 4);

  // the mail server goes away: the failure is noted, nothing is thrown
  await server.close();
  clock += 61 * 60 * 1000;
  const said = await host.dispatch(record(LOGIN));
  assert.deepEqual([said[0].ok, /mail server/.test(said[0].text)], [false, true]);
  assert.equal(host.list().plugins[0].last.ok, false);
  await assert.rejects(host.test('email'), { status: 502 });

  host.save('email', { clear: ['password', 'host'] });
  const after = JSON.parse(fs.readFileSync(host.file, 'utf8')).email.settings;
  assert.deepEqual([after.password, after.host], ['', '127.0.0.1'], 'only secrets can be cleared this way');
  host.save('email', { enabled: false });
  assert.deepEqual(await host.dispatch(record(LOGIN)), []);

  // a broken plugin folder is reported and does not stop the others
  const pluginDir = fs.mkdtempSync(path.join(work, 'plugins-'));
  fs.mkdirSync(path.join(pluginDir, 'broken'));
  fs.writeFileSync(path.join(pluginDir, 'broken', 'plugin.js'), 'module.exports = { id: "broken" };');
  fs.mkdirSync(path.join(pluginDir, 'notes'));
  fs.writeFileSync(path.join(pluginDir, 'notes', 'plugin.js'), 'const seen = []; module.exports = { id: "notes", fields: [], check: (s) => s, seen, handle: async (record) => { seen.push(record.type); if (record.type === "key") throw new Error("boom"); return "noted"; } };');
  fs.mkdirSync(path.join(pluginDir, 'empty'));
  const other = pluginHost.create({ dataDir: dataDir(), pluginDir });
  assert.deepEqual(other.list().plugins.map((plugin) => plugin.id), ['notes']);
  assert.match(other.list().problems[0], /The plugin in "broken" was not loaded/);
  other.save('notes', { enabled: true });
  assert.deepEqual(await other.dispatch(record(LOGIN)), [{ id: 'notes', ok: true, text: 'noted' }]);
  assert.deepEqual(await other.dispatch(record(PENDING)), [{ id: 'notes', ok: false, text: 'boom' }]);
  assert.equal(pluginHost.create({ dataDir: dataDir(), pluginDir: path.join(work, 'no-such-folder') }).list().plugins.length, 0);
});

// ---- the server: listener, routes ---------------------------------------------------------
test('the server records the event bus, serves the report and tells the plugins', async (t) => {
  const mail = await mailServer({});
  t.after(mail.close);
  const config = {
    masterVm: 'salt-master', minionVm: 'salt-minion', sshUser: 'demouser', sshPassword: 'test-only-password', rootPassword: '',
    uiPort: 0, sshPort: 22, llmBaseUrl: '', llmModel: '', keyPath: '', dataDir: dataDir(),
  };
  const streams = [];
  let masterUp = false;
  const ssh = {
    run: async () => ({ code: 127, stdout: '', stderr: 'no command is expected here' }),
    stream: async (target, command) => {
      if (!masterUp) throw new Error('connect ECONNREFUSED');
      const stream = new EventEmitter();
      const conn = new EventEmitter();
      conn.end = () => { conn.ended = true; };
      streams.push({ target, command, stream, conn });
      return { conn, stream };
    },
  };
  const vms = [{ name: 'salt-master', state: 'Running', ipv4: ['192.0.2.10'] }, { name: 'salt-minion', state: 'Running', ipv4: ['192.0.2.11'] }];
  const app = createApp({ config, multipass: { ACTIONS: new Set(), list: async () => vms }, ssh, watchRetryMs: 20, now: () => MIDDAY });
  const port = await app.listen();
  t.after(() => app.close());
  const call = async (route, body, token) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: Object.assign({ 'X-VRM-Token': token === undefined ? app.token : token }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };

  let reply = await call('/api/reports');
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.data.recording.state, reply.data.stored, reply.data.items.length], ['off', 0, 0]);
  assert.equal((await call('/api/reports', undefined, 'wrong')).status, 401);
  assert.equal((await call('/api/plugins', undefined, '')).status, 401);

  // the master is down when VRMachine starts: the listener waits and tries again
  await app.watch();
  reply = await call('/api/reports');
  assert.equal(reply.data.recording.state, 'waiting');
  assert.match(reply.data.recording.text, /master cannot be reached/);
  masterUp = true;
  await until(() => streams.length === 1, 'the listener to connect');
  assert.deepEqual([streams[0].command, streams[0].target.host], ['salt-run state.event', '192.0.2.10']);
  reply = await call('/api/reports');
  assert.equal(reply.data.recording.state, 'recording');
  assert.equal(reply.data.since, new Date(MIDDAY).toISOString());

  // switch the mail plugin on through the API
  reply = await call('/api/plugins');
  assert.deepEqual(reply.data.plugins.map((plugin) => [plugin.id, plugin.enabled]), [['email', false]]);
  reply = await call('/api/plugins/save', { id: 'email', enabled: true, settings: { host: '127.0.0.1', port: mail.port, security: 'none', from: 'lab@example.com', to: 'you@example.com' } });
  assert.deepEqual([reply.status, reply.data.enabled], [200, true]);
  assert.equal((await call('/api/plugins/save', { id: 'email', enabled: true, settings: { to: 'not an address' } })).status, 400);
  reply = await call('/api/plugins/test', { id: 'email' });
  assert.equal(reply.status, 200);
  assert.match(reply.data.text, /took the test mail/);

  // events arrive in pieces, as they do over SSH
  const text = [LOGIN, BROWSING, APPLIED, ...NOISE, DRY, FAILED, SERVICE].join('\r\n') + '\r\n';
  streams[0].stream.emit('data', Buffer.from(text.slice(0, 700)));
  streams[0].stream.emit('data', Buffer.from(text.slice(700)));
  await until(() => mail.got.mails.length === 3, 'the mails for the login and the failed state');
  reply = await call('/api/reports?days=7');
  assert.deepEqual(reply.data.items.map((item) => item.type), ['beacon', 'state', 'state', 'state', 'finding', 'finding']);
  assert.deepEqual(reply.data.totals, { findingsHigh: 1, findingsMedium: 1, findingsInfo: 0, beaconEvents: 1, keyEvents: 0, statesApplied: 1, statesFailed: 1, dryRuns: 1, orchestrations: 0 });
  assert.deepEqual((await call('/api/reports?type=security')).data.items.map((item) => item.what), ['browsing', 'login']);
  assert.deepEqual((await call('/api/reports?minion=web2')).data.items.map((item) => item.type), ['beacon', 'state']);
  assert.deepEqual(mail.got.mails.slice(1).map((item) => /^Subject: (.*)$/m.exec(item.data)[1].slice(0, 40)), ['[VRMachine] high: root logged in from 20', '[VRMachine] high: applied "db": 1 succee']);

  // the connection drops: the listener says so, comes back, and keeps recording
  streams[0].stream.emit('close');
  assert.equal(streams[0].conn.ended, true);
  await until(() => streams.length === 2, 'the listener to reconnect');
  streams[1].stream.emit('data', Buffer.from(ORCH + '\n'));
  await until(() => app.history.query({}).stored === 7, 'the orchestration to be recorded');

  assert.equal((await call('/api/reports/clear', {})).status, 400, 'clearing needs the confirmation');
  assert.deepEqual((await call('/api/reports/clear', { confirm: true })).data, { cleared: true });
  assert.equal((await call('/api/reports')).data.stored, 0);

  await app.close();
  assert.equal(streams[1].conn.ended, true, 'closing VRMachine ends the listener');
  await sleep(60);
  assert.equal(streams.length, 2, 'and it does not come back');
});
