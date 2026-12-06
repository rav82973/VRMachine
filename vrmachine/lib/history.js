'use strict';
// The lab's history, for the Reports tab and for plugins: which beacon and security events arrived and
// which states were run. It is built from the master's event bus, so a state applied from a terminal
// is recorded just like one applied from the page.
//
// Records are kept in <data folder>/history.jsonl, one JSON object per line, newest last.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEEP = 5000;          // records kept; the oldest go first
const TRIM_TO = 4000;       // what is left after the file was trimmed
const STATE_FUNS = new Set(['state.apply', 'state.sls', 'state.highstate']);
const ORCH_FUNS = new Set(['runner.state.orchestrate', 'runner.state.orch', 'runner.state.sls', 'state.orchestrate', 'state.orch']);
const SEVERITIES = ['high', 'medium', 'info'];
const TYPES = ['finding', 'beacon', 'state', 'orchestration', 'key'];

const short = (value, length) => String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, length);

function stamp(event) {
  // Salt's _stamp is UTC without a zone: 2026-12-05T23:48:06.362000
  const text = typeof event.stamp === 'string' ? event.stamp : '';
  const parsed = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(text) ? Date.parse(text.slice(0, 23) + 'Z') : NaN;
  return new Date(Number.isNaN(parsed) ? Date.now() : parsed).toISOString();
}

function isDryRun(args) {
  return (Array.isArray(args) ? args : []).some((arg) => {
    if (typeof arg === 'string') return /^test=true$/i.test(arg.trim());
    return arg && typeof arg === 'object' && (arg.test === true || /^true$/i.test(String(arg.test)));
  });
}

function firstName(args) {
  const name = (Array.isArray(args) ? args : []).find((arg) => typeof arg === 'string' && !arg.includes('='));
  return name ? short(name, 120) : '';
}

// What a state run did, from the "return" of the job: how many states, how many changed, how many failed.
function countStates(result) {
  const counts = { total: 0, changed: 0, failed: 0, wouldChange: 0, error: '' };
  if (Array.isArray(result)) {    // Salt could not even read the state: a list of messages
    counts.failed = 1;
    counts.error = short(result.join(' '), 400);
    return counts;
  }
  if (!result || typeof result !== 'object') {
    counts.failed = 1;
    counts.error = short(result, 400) || 'no result';
    return counts;
  }
  for (const item of Object.values(result)) {
    if (!item || typeof item !== 'object') continue;
    counts.total += 1;
    if (item.result === false) {
      counts.failed += 1;
      if (!counts.error) counts.error = short(item.comment, 400);
    } else if (item.result === null) counts.wouldChange += 1;
    else if (item.changes && typeof item.changes === 'object' && Object.keys(item.changes).length) counts.changed += 1;
  }
  return counts;
}

// Turn an event from the bus (lib/events.js) into a record, or null when it is not history.
function classify(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
  const base = { id: crypto.randomBytes(6).toString('hex'), at: stamp(event), minion: short(event.minion, 80), tag: short(event.tag, 200) };
  let match;
  if (event.kind === 'beacon' && (match = /^salt\/beacon\/([^/]+)\/([^/]+)\/(.*)$/.exec(event.tag))) {
    const severity = SEVERITIES.includes(data.severity) ? data.severity : '';
    const what = short(match[3].replace(/\/+$/, ''), 80);
    const said = typeof data.summary === 'string' && data.summary.trim() ? short(data.summary, 400) : '';
    return Object.assign(base, {
      type: severity ? 'finding' : 'beacon',
      minion: base.minion || short(match[1], 80),
      beacon: short(match[2], 60),
      what,
      severity,
      summary: said || `${match[2]}${what ? ': ' + what : ' reported'}`,
      reasons: (Array.isArray(data.reasons) ? data.reasons : []).filter((reason) => typeof reason === 'string').slice(0, 10).map((reason) => short(reason, 200)),
    });
  }
  if (event.kind === 'return' && STATE_FUNS.has(data.fun)) {
    const dry = isDryRun(data.fun_args);
    const counts = countStates(data.return);
    const name = data.fun === 'state.highstate' ? 'highstate' : firstName(data.fun_args) || 'highstate';
    const ok = counts.failed === 0 && data.success !== false;
    const did = !counts.total
      ? 'Salt could not read the state'
      : dry
      ? `${counts.wouldChange} would change`
      : `${counts.total - counts.failed} succeeded (${counts.changed} changed), ${counts.failed} failed`;
    return Object.assign(base, {
      type: 'state', state: name, dry, ok, jid: short(data.jid, 30),
      total: counts.total, changed: counts.changed, failed: counts.failed, wouldChange: counts.wouldChange,
      severity: ok ? '' : 'high',
      summary: `${dry ? 'dry run of' : 'applied'} "${name}": ${counts.error && !counts.total ? counts.error : did}`,
      error: counts.error,
    });
  }
  if (event.kind === 'runner' && /^salt\/run\/\d+\/ret$/.test(event.tag) && ORCH_FUNS.has(data.fun)) {
    const dry = isDryRun(data.fun_args);
    const name = firstName(data.fun_args) || 'orchestration';
    const inner = data.return && typeof data.return === 'object' ? data.return : {};
    const ok = data.success !== false && inner.retcode !== 1 && (inner.retcode === undefined || inner.retcode === 0);
    return Object.assign(base, {
      type: 'orchestration', minion: 'master', state: name, dry, ok, jid: short(data.jid, 30), severity: ok ? '' : 'high',
      summary: `${dry ? 'dry run of' : 'ran'} orchestration "${name}": ${ok ? 'succeeded' : 'failed'}`,
    });
  }
  if (event.tag === 'salt/auth' && (data.act === 'pend' || data.act === 'reject')) {
    return Object.assign(base, {
      type: 'key', severity: 'medium', what: data.act,
      summary: data.act === 'pend'
        ? `the key of "${base.minion || '?'}" is waiting to be accepted: a machine the master does not know asked to join`
        : `the key of "${base.minion || '?'}" was refused`,
    });
  }
  return null;
}

function create(options) {
  const folder = options.dataDir;
  const file = path.join(folder, 'history.jsonl');
  const now = options.now || (() => Date.now());
  let records = null;
  let since = null;        // when recording started in this run of VRMachine
  const lastKey = new Map();

  function load() {
    if (records) return records;
    records = [];
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return records;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && typeof record === 'object' && TYPES.includes(record.type) && typeof record.at === 'string') records.push(record);
      } catch (err) {
        // a line that was cut off when the PC was switched off: skip it
      }
    }
    if (records.length > KEEP) records = records.slice(-TRIM_TO);
    return records;
  }

  function rewrite() {
    fs.mkdirSync(folder, { recursive: true });
    const temp = file + '.tmp';
    fs.writeFileSync(temp, records.map((record) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : ''), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  // Returns the record that was stored, or null when the event is not history.
  function record(event) {
    const item = classify(event);
    if (!item) return null;
    load();
    if (item.type === 'key') {    // a waiting minion asks again every few seconds: once per ten minutes is enough
      const key = `${item.minion}|${item.what}`;
      if (now() - (lastKey.get(key) || 0) < 10 * 60 * 1000) return null;
      lastKey.set(key, now());
    }
    records.push(item);
    try {
      if (records.length > KEEP) {
        records = records.slice(-TRIM_TO);
        rewrite();
      } else {
        fs.mkdirSync(folder, { recursive: true });
        fs.appendFileSync(file, JSON.stringify(item) + '\n', { mode: 0o600 });
      }
    } catch (err) {
      // the history is a convenience: a full disk must not stop the lab
    }
    return item;
  }

  // query({ days, type, minion, limit }): newest first, with the totals of everything that matched.
  function query(filter) {
    const wanted = filter || {};
    const days = Number(wanted.days);
    const from = Number.isFinite(days) && days > 0 ? now() - days * 24 * 3600 * 1000 : 0;
    const type = TYPES.includes(wanted.type) ? wanted.type : wanted.type === 'security' ? 'security' : wanted.type === 'runs' ? 'runs' : '';
    const minion = typeof wanted.minion === 'string' ? wanted.minion : '';
    const limit = Math.min(2000, Math.max(1, Number(wanted.limit) || 500));
    const all = load();
    const inTime = all.filter((item) => Date.parse(item.at) >= from && (!minion || item.minion === minion));
    const totals = { findingsHigh: 0, findingsMedium: 0, findingsInfo: 0, beaconEvents: 0, keyEvents: 0, statesApplied: 0, statesFailed: 0, dryRuns: 0, orchestrations: 0 };
    for (const item of inTime) {
      if (item.type === 'finding') totals[item.severity === 'high' ? 'findingsHigh' : item.severity === 'medium' ? 'findingsMedium' : 'findingsInfo'] += 1;
      else if (item.type === 'beacon') totals.beaconEvents += 1;
      else if (item.type === 'key') totals.keyEvents += 1;
      else if (item.type === 'orchestration') totals.orchestrations += 1;
      else if (item.type === 'state') {
        if (item.dry) totals.dryRuns += 1;
        else if (item.ok) totals.statesApplied += 1;
        if (!item.ok) totals.statesFailed += 1;
      }
    }
    const matches = inTime.filter((item) => {
      if (!type) return true;
      if (type === 'security') return item.type === 'finding' || item.type === 'key';
      if (type === 'runs') return item.type === 'state' || item.type === 'orchestration';
      return item.type === type;
    });
    return {
      totals,
      matched: matches.length,
      items: matches.slice(-limit).reverse(),
      minions: [...new Set(all.map((item) => item.minion).filter(Boolean))].sort(),
      stored: all.length,
      oldest: all.length ? all[0].at : null,
      since,
    };
  }

  function clear() {
    records = [];
    lastKey.clear();
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      throw new Error('The history file could not be removed: ' + err.message);
    }
    return { cleared: true };
  }

  return {
    record, query, clear, file,
    started: () => { since = since || new Date(now()).toISOString(); },
  };
}

module.exports = { create, classify, countStates, isDryRun, TYPES, STATE_FUNS };
