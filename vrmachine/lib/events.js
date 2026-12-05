'use strict';
// Salt event bus: reads the output of "salt-run state.event" on the master
// (one "<tag> <json>" line per event) and describes each event for the UI.

const COMMAND = 'salt-run state.event';
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

function targetText(data) {
  if (Array.isArray(data.minions) && data.minions.length) return data.minions.join(', ');
  if (Array.isArray(data.tgt)) return data.tgt.join(', ');
  return String(data.tgt || '?');
}

// direction: "out" = master to minion (publish, port 4505),
//            "in"  = minion to master (returns and logins, port 4506),
//            "local" = something that happened on the master itself.
function describe(tag, data) {
  const d = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  let direction = 'local';
  let kind = 'event';
  let summary = '';
  let minion = typeof d.id === 'string' ? d.id : '';
  let match;
  if (/^salt\/job\/\d+\/new$/.test(tag)) {
    direction = 'out';
    kind = 'publish';
    summary = `${d.fun || 'job'} sent to ${targetText(d)}`;
    minion = '';
  } else if ((match = /^salt\/job\/\d+\/ret\/(.+)$/.exec(tag))) {
    direction = 'in';
    kind = 'return';
    minion = match[1];
    summary = `${minion} returned ${d.fun || 'a job'}${d.success === false ? ' (failed)' : ''}`;
  } else if (tag === 'salt/auth') {
    direction = 'in';
    kind = 'auth';
    summary = `${minion || 'a minion'} key check: ${d.act || 'unknown'}`;
  } else if (tag === 'minion_start' || /^salt\/minion\/.+\/start$/.test(tag)) {
    direction = 'in';
    kind = 'start';
    summary = `${minion || 'a minion'} started`;
  } else if ((match = /^salt\/beacon\/([^/]+)\/([^/]+)\/(.*)$/.exec(tag))) {
    // salt/beacon/<minion>/<beacon>/<what the beacon added>, for example .../site_down/failed
    direction = 'in';
    kind = 'beacon';
    minion = minion || match[1];
    summary = `beacon ${match[2]} on ${match[1]}${match[3] ? ': ' + match[3] : ' reported'}`;
    // A beacon may say in one line what it found (the anomaly_watch beacon does). That line comes first:
    // the row is short, and the tag next to it already names the minion and the kind of finding.
    if (typeof d.summary === 'string' && d.summary.trim()) {
      const level = typeof d.severity === 'string' && /^[a-z]{1,10}$/.test(d.severity) ? ` (${d.severity})` : '';
      summary = `${match[2]}${level}: ${d.summary.trim().slice(0, 300)}`;
    }
  } else if (/^salt\/beacon\//.test(tag)) {
    direction = 'in';
    kind = 'beacon';
    summary = 'beacon event';
  } else if (/^salt\/key/.test(tag)) {
    kind = 'key';
    summary = `key of ${minion || '?'}: ${d.act || 'changed'}`;
  } else if (/^salt\/run\//.test(tag)) {
    kind = 'runner';
    summary = String(d.fun || 'runner');
  } else if (/^salt\/presence\//.test(tag)) {
    kind = 'presence';
    summary = 'presence update';
  }
  return { tag, direction, kind, summary, minion, stamp: typeof d._stamp === 'string' ? d._stamp : '', data };
}

// Returns an event object, or null for lines that are not events.
function parseLine(line) {
  const text = String(line).replace(ANSI, '').trim();
  if (!text) return null;
  const split = text.search(/\s/);
  if (split < 1) return null;
  let data;
  try {
    data = JSON.parse(text.slice(split).trim());
  } catch (err) {
    return null;
  }
  const event = describe(text.slice(0, split), data);
  // The listener itself shows up as a runner job; that is noise, not lab traffic.
  if (event.kind === 'runner' && /state\.event$/.test(event.summary)) return null;
  return event;
}

// Feed it chunks of output; it calls onEvent for every complete line that is an event.
function lineReader(onEvent) {
  let pending = '';
  return (chunk) => {
    pending += chunk.toString('utf8');
    if (pending.length > 2 * 1024 * 1024) pending = '';
    let index;
    while ((index = pending.indexOf('\n')) !== -1) {
      const event = parseLine(pending.slice(0, index));
      pending = pending.slice(index + 1);
      if (event) onEvent(event);
    }
  };
}

module.exports = { COMMAND, parseLine, describe, lineReader };
