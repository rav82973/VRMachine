'use strict';
// A small SMTP client: enough to hand one plain-text message to a mail server. It has no dependencies.
//
// security  "tls"       the connection is encrypted from the first byte (usually port 465)
//           "starttls"  the connection starts in the clear and is upgraded before anything else is
//                       sent (usually port 587). If the server does not offer the upgrade, nothing is sent.
//           "none"      no encryption. A password is only sent this way to this computer itself.

const net = require('net');
const tls = require('tls');
const os = require('os');
const crypto = require('crypto');

const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([A-Za-z0-9-]+\.)*[A-Za-z0-9-]+$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function fail(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function checkAddress(value, what) {
  const text = String(value || '').trim();
  if (text.length > 254 || !ADDRESS.test(text)) throw fail(`${what} is not an e-mail address: "${text.slice(0, 60)}"`);
  return text;
}

// "a@b.c, d@e.f" or a list -> a checked list of at most 10 addresses
function addressList(value) {
  const parts = (Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/)).map((part) => String(part).trim()).filter(Boolean);
  if (!parts.length) throw fail('Give at least one address to send to.');
  if (parts.length > 10) throw fail('At most 10 addresses can be mailed.');
  return [...new Set(parts.map((part) => checkAddress(part, 'The address to send to')))];
}

// One header line. Line breaks would let a text add headers of its own, so they are removed.
function headerText(value) {
  const text = String(value === undefined || value === null ? '' : value).replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200);
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  // RFC 2047: non-ASCII text in a header travels as base64 "encoded words" of at most 75 characters.
  // The text is cut between characters, never inside one.
  const words = [];
  let part = '';
  for (const char of text) {
    if (Buffer.byteLength(part + char, 'utf8') > 39) {
      words.push(part);
      part = '';
    }
    part += char;
  }
  if (part) words.push(part);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`).join('\r\n ');
}

function buildMessage(mail) {
  const body = Buffer.from(String(mail.text || '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  return [
    `From: ${mail.fromName ? headerText(mail.fromName) + ' ' : ''}<${mail.from}>`,
    `To: ${mail.to.map((address) => `<${address}>`).join(', ')}`,
    `Subject: ${headerText(mail.subject)}`,
    `Date: ${(mail.date || new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@vrmachine.invalid>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated',
    'X-Mailer: VRMachine',
    '',
    body,
  ].join('\r\n');
}

function checkSettings(settings) {
  const host = String(settings.host || '').trim();
  if (!HOST.test(host)) throw fail('The mail server must be a host name or an IP address, for example smtp.example.com.');
  const port = Number(settings.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('The port of the mail server must be a number from 1 to 65535.');
  const security = String(settings.security || 'starttls');
  if (!['tls', 'starttls', 'none'].includes(security)) throw fail('Security must be "tls", "starttls" or "none".');
  const user = String(settings.user || '');
  const password = String(settings.password || '');
  if (/[\r\n\0]/.test(user) || /[\r\n\0]/.test(password)) throw fail('The user name and the password cannot hold line breaks.');
  if (security === 'none' && (user || password) && !LOCAL_HOSTS.has(host.toLowerCase())) {
    throw fail('Without encryption the password would cross the network readable for anyone. Choose STARTTLS or TLS, or leave the user name and password empty.');
  }
  return { host, port, security, user, password, from: checkAddress(settings.from, 'The sender address'), to: addressList(settings.to) };
}

// send(settings, { subject, text }) -> { accepted: [addresses], reply: 'what the server said last' }
// options: timeoutMs, tls (extra options for the TLS connection; the tests pass their own certificate here)
function send(settings, mail, options) {
  const opts = options || {};
  let checked;
  try {
    checked = checkSettings(settings);
  } catch (err) {
    return Promise.reject(err);
  }
  const timeoutMs = opts.timeoutMs || 20000;
  const tlsOptions = Object.assign({ servername: net.isIP(checked.host) ? undefined : checked.host, minVersion: 'TLSv1.2' }, opts.tls || {});

  return new Promise((resolve, reject) => {
    let socket = null;
    let buffer = '';
    let lines = [];
    let waiting = null;      // { resolve, reject } of the reply that is expected next
    let done = false;
    let stage = 'connecting to the mail server';

    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        if (socket) socket.destroy();
        reject(error);
        return;
      }
      // Say goodbye properly, then make sure the connection does not linger.
      const open = socket;
      open.end('QUIT\r\n');
      const cut = setTimeout(() => open.destroy(), 2000);
      if (cut.unref) cut.unref();
      resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`The mail server did not answer in time (while ${stage}).`)), timeoutMs);

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 64 * 1024) return finish(new Error('The mail server sent more than expected; giving up.'));
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        lines.push(line);
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {      // "250 text" ends a reply; "250-text" continues it
          const reply = { code: Number(line.slice(0, 3)), lines, text: lines.map((item) => item.slice(4)).join(' ') };
          lines = [];
          if (waiting) {
            const next = waiting;
            waiting = null;
            next.resolve(reply);
          }
        }
      }
      return undefined;
    };
    const attach = (stream) => {
      socket = stream;
      socket.on('data', onData);
      socket.on('error', (err) => finish(new Error(`The connection to the mail server failed while ${stage}: ${err.message}`)));
      socket.on('close', () => finish(new Error(`The mail server closed the connection while ${stage}.`)));
    };
    const reply = () => new Promise((res, rej) => { waiting = { resolve: res, reject: rej }; });
    const command = async (line, what, accepted) => {
      stage = `waiting for its answer to ${what}`;
      const answer = reply();
      if (line !== null) socket.write(line + '\r\n');
      const got = await answer;
      if (!accepted.includes(got.code)) {
        throw new Error(`The mail server refused ${what}: ${got.code} ${got.text.slice(0, 300)}`);
      }
      return got;
    };
    const upgrade = () => new Promise((res, rej) => {
      stage = 'switching to an encrypted connection';
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('close');
      const plain = socket;
      plain.on('error', rej);
      const secure = tls.connect(Object.assign({ socket: plain }, tlsOptions), () => {
        plain.removeListener('error', rej);
        buffer = '';
        lines = [];
        attach(secure);
        res();
      });
      secure.once('error', rej);
    });

    const talk = async () => {
      const name = (opts.name || os.hostname() || 'vrmachine').replace(/[^A-Za-z0-9.-]/g, '') || 'vrmachine';
      await command(null, 'the connection', [220]);
      let hello = await command(`EHLO ${name}`, 'our greeting', [250]);
      if (checked.security === 'starttls') {
        if (!hello.lines.some((line) => /^250[- ]STARTTLS\b/i.test(line))) {
          throw new Error('The mail server does not offer STARTTLS on this port, so nothing was sent. Try security "TLS" with port 465.');
        }
        await command('STARTTLS', 'the switch to an encrypted connection', [220]);
        await upgrade();
        hello = await command(`EHLO ${name}`, 'our greeting on the encrypted connection', [250]);
      }
      if (checked.user || checked.password) {
        const offered = (hello.lines.find((line) => /^250[- ]AUTH\b/i.test(line)) || '').toUpperCase();
        if (/\bPLAIN\b/.test(offered)) {
          await command('AUTH PLAIN ' + Buffer.from(`\0${checked.user}\0${checked.password}`, 'utf8').toString('base64'), 'the user name and password', [235]);
        } else if (/\bLOGIN\b/.test(offered)) {
          await command('AUTH LOGIN', 'the login', [334]);
          await command(Buffer.from(checked.user, 'utf8').toString('base64'), 'the user name', [334]);
          await command(Buffer.from(checked.password, 'utf8').toString('base64'), 'the user name and password', [235]);
        } else {
          throw new Error('The mail server offers no way to log in that VRMachine knows (PLAIN or LOGIN).');
        }
      }
      await command(`MAIL FROM:<${checked.from}>`, 'the sender address', [250]);
      const accepted = [];
      let refused = '';
      for (const address of checked.to) {
        stage = 'naming the receivers';
        const answer = reply();
        socket.write(`RCPT TO:<${address}>\r\n`);
        const got = await answer;
        if (got.code === 250 || got.code === 251) accepted.push(address);
        else refused = `${address}: ${got.code} ${got.text.slice(0, 200)}`;
      }
      if (!accepted.length) throw new Error('The mail server accepted none of the receivers. ' + refused);
      await command('DATA', 'the message', [354]);
      const message = buildMessage({ from: checked.from, fromName: mail.fromName, to: checked.to, subject: mail.subject, text: mail.text, date: mail.date });
      const last = await command(message.replace(/^\./gm, '..') + '\r\n.', 'the message', [250]);
      return { accepted, refused, reply: `${last.code} ${last.text.slice(0, 200)}` };
    };

    const start = () => talk().then((value) => finish(null, value), (err) => finish(err));
    try {
      if (checked.security === 'tls') {
        attach(tls.connect(Object.assign({ host: checked.host, port: checked.port }, tlsOptions), start));
      } else {
        attach(net.connect({ host: checked.host, port: checked.port }, start));
      }
    } catch (err) {
      finish(err);
    }
  });
}

module.exports = { send, checkSettings, addressList, checkAddress, headerText, buildMessage, LOCAL_HOSTS };
