'use strict';
// The e-mail plugin: sends a short mail when something happens in the lab that you asked to hear about.
// It is optional. It does nothing until it is switched on in the Plugins tab, and deleting this folder
// removes it completely.
//
// What leaves the PC: the mail itself, to the mail server you name. It holds the time, the minion's
// name, the event tag and the one-line description of the event.

const smtp = require('./smtp');

const defaults = {
  host: '',
  port: 587,
  security: 'starttls',
  user: '',
  password: '',
  from: '',
  to: '',
  findings: 'high',
  beacons: false,
  keys: true,
  failedStates: true,
  appliedStates: false,
  maxPerHour: 20,
};

const fields = [
  { key: 'host', label: 'Mail server (SMTP)', type: 'text', placeholder: 'smtp.example.com', group: 'Mail server' },
  { key: 'port', label: 'Port', type: 'number', placeholder: '587', group: 'Mail server' },
  { key: 'security', label: 'Encryption', type: 'choice', group: 'Mail server',
    options: [['starttls', 'STARTTLS (usually port 587)'], ['tls', 'TLS from the start (usually port 465)'], ['none', 'None (only for a mail server on this PC)']] },
  { key: 'user', label: 'User name (empty if the server asks for none)', type: 'text', group: 'Mail server' },
  { key: 'password', label: 'Password or app password', type: 'secret', group: 'Mail server',
    hint: 'Stored on this PC in the data folder of VRMachine, readable for anyone who can read your files. Use an app password made for this purpose, not the password of your mailbox.' },
  { key: 'from', label: 'Sender address', type: 'text', placeholder: 'lab@example.com', group: 'Addresses' },
  { key: 'to', label: 'Send to (up to 10 addresses, separated by commas)', type: 'text', placeholder: 'you@example.com', group: 'Addresses' },
  { key: 'findings', label: 'Security findings (events that carry a severity, such as those of anomaly_watch)', type: 'choice', group: 'Send a mail for',
    options: [['high', 'high only'], ['medium', 'medium and high'], ['all', 'all of them'], ['off', 'none']] },
  { key: 'failedStates', label: 'A state or an orchestration that failed', type: 'bool', group: 'Send a mail for' },
  { key: 'keys', label: 'An unknown machine asking to join the master, or a refused key', type: 'bool', group: 'Send a mail for' },
  { key: 'beacons', label: 'Every other beacon event (can be many)', type: 'bool', group: 'Send a mail for' },
  { key: 'appliedStates', label: 'Every state that was applied successfully (dry runs are never mailed)', type: 'bool', group: 'Send a mail for' },
  { key: 'maxPerHour', label: 'At most this many mails per hour', type: 'number', placeholder: '20', group: 'Send a mail for',
    hint: 'When the limit is reached the rest is held back, and the next mail says how many. The Reports tab always has everything.' },
];

function fail(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

// Clean up what the form sent. With complete = true (the plugin is being switched on, or a mail is
// about to be sent) everything a mail needs must be there.
function check(settings, complete) {
  const given = Object.assign({}, defaults, settings || {});
  const clean = {
    host: String(given.host || '').trim(),
    port: Number(given.port) || 0,
    security: String(given.security || 'starttls'),
    user: String(given.user || '').trim(),
    password: String(given.password || ''),
    from: String(given.from || '').trim(),
    to: String(given.to || '').trim(),
    findings: ['high', 'medium', 'all', 'off'].includes(given.findings) ? given.findings : 'high',
    beacons: given.beacons === true,
    keys: given.keys !== false,
    failedStates: given.failedStates !== false,
    appliedStates: given.appliedStates === true,
    maxPerHour: Math.min(200, Math.max(1, Math.round(Number(given.maxPerHour)) || defaults.maxPerHour)),
  };
  if (complete || clean.host || clean.from || clean.to) {
    if (!clean.host) throw fail('Name the mail server.');
    if (!clean.from) throw fail('Give the sender address.');
    if (!clean.to) throw fail('Give at least one address to send to.');
    const checked = smtp.checkSettings(clean);
    clean.to = checked.to.join(', ');
  }
  return clean;
}

// Why this record is worth a mail, or '' when it is not.
function wants(record, settings) {
  if (!record) return '';
  if (record.type === 'finding') {
    if (settings.findings === 'off') return '';
    if (settings.findings === 'high' && record.severity !== 'high') return '';
    if (settings.findings === 'medium' && !['high', 'medium'].includes(record.severity)) return '';
    return 'security finding';
  }
  if (record.type === 'beacon') return settings.beacons ? 'beacon event' : '';
  if (record.type === 'key') return settings.keys ? 'minion key' : '';
  if (record.type === 'state' || record.type === 'orchestration') {
    if (record.dry) return '';
    if (!record.ok) return settings.failedStates ? 'failed run' : '';
    return settings.appliedStates ? 'state run' : '';
  }
  return '';
}

function compose(record, why, held, limit) {
  const level = record.severity ? `${record.severity}: ` : '';
  const lines = [
    record.summary,
    '',
    `When:    ${record.at} (UTC)`,
    `Where:   ${record.minion || 'the master'}`,
    `What:    ${why}`,
  ];
  if (record.tag) lines.push(`Event:   ${record.tag}`);
  if (Array.isArray(record.reasons) && record.reasons.length) lines.push('', 'Why it stands out:', ...record.reasons.map((reason) => `  - ${reason}`));
  if (record.error) lines.push('', `Salt said: ${record.error}`);
  if (held) lines.push('', `${held} earlier event${held === 1 ? ' was' : 's were'} not mailed because of the limit of ${limit} mails per hour.`);
  lines.push('', 'The Reports tab of VRMachine has the full list.', '', '-- ', 'Sent by the e-mail plugin of VRMachine on your PC. Switch it off in the Plugins tab.');
  return { subject: `[VRMachine] ${level}${record.summary}`.slice(0, 180), text: lines.join('\n'), fromName: 'VRMachine' };
}

// handle(record, settings, context) -> a line saying what was done ('' = nothing to do)
// context.memory is kept by VRMachine between calls; context.now() is the clock; context.smtp holds
// options for the connection (the tests use it).
async function handle(record, settings, context) {
  const why = wants(record, settings);
  if (!why) return '';
  const memory = context.memory;
  const now = context.now();
  memory.sent = (memory.sent || []).filter((when) => now - when < 3600 * 1000);
  if (memory.sent.length >= settings.maxPerHour) {
    memory.held = (memory.held || 0) + 1;
    return `held back (the limit of ${settings.maxPerHour} mails per hour is reached): ${record.summary}`;
  }
  memory.sent.push(now);      // counted before sending, so a server that hangs cannot be flooded
  const held = memory.held || 0;
  const result = await smtp.send(check(settings, true), compose(record, why, held, settings.maxPerHour), context.smtp);
  memory.held = 0;
  return `mailed to ${result.accepted.join(', ')}: ${record.summary}`;
}

async function test(settings, context) {
  const clean = check(settings, true);
  const result = await smtp.send(clean, {
    fromName: 'VRMachine',
    subject: '[VRMachine] test mail',
    text: [
      'This is a test mail from the e-mail plugin of VRMachine.',
      '',
      'If you can read it, the mail server, the login and the addresses are right.',
      '',
      '-- ',
      'Sent by the e-mail plugin of VRMachine on your PC. Switch it off in the Plugins tab.',
    ].join('\n'),
  }, context.smtp);
  return `The mail server took the test mail for ${result.accepted.join(', ')} (${result.reply}).${result.refused ? ' Refused: ' + result.refused : ''}`;
}

module.exports = {
  id: 'email',
  label: 'E-mail',
  about: 'Sends a short mail when something happens in the lab: a security finding, a failed state, an unknown machine asking to join. You choose which.',
  leaves: 'Mails go to the mail server you name. Each holds the time, the minion\'s name, the event tag and the one-line description of the event.',
  fields, defaults, check, wants, compose, handle, test,
};
