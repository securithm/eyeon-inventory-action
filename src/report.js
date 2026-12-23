'use strict';
// The result, in the forms CI systems read. Nothing here decides anything: conclusion and decisions come from eyeon.
//
// Package names and paths come from files anyone who opens a merge request can write, so every form escapes them:
// a name can never become a log command, markup, or another XML element.

const fs = require('fs');
const path = require('path');

const MAX_ANNOTATIONS = 10; // GitHub shows ten of each kind per step; the summary lists the rest

const TITLE = {
  passed: 'Passed: no malicious behavior was observed in the checked packages',
  review: 'Passed with packages to review: unverified signals were seen',
  incomplete: 'Not finished: some packages have no result yet. This is not a pass',
  blocked: 'Blocked by your workspace policy',
  nothing_to_check: 'Nothing to check: no packages were found',
  not_checked: 'Not checked: eyeon gave no result. This is not a pass',
};

const STATUS_TEXT = {
  unpinned: 'no exact version in the files that were sent',
  not_analyzed: 'not analyzed (analysis limit, or not available for analysis)',
  failed: 'analysis ended without a result',
};

// control characters (new lines, terminal escapes, direction overrides) never reach a log or a file
// eslint-disable-next-line no-control-regex
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/##\[/g, '## [').slice(0, 600);
const nameOf = (f) => clean(`${f.ecosystem}:${f.name}${f.version ? `@${f.version}` : ''}`);

function why(f) {
  const seen = f.original || f.decision;
  let s;
  if (seen === 'block') s = f.source === 'osv' ? `listed as malicious in OSV (${(f.osv_ids || []).join(', ')})` : 'malicious behavior was observed';
  else if (seen === 'warn') s = 'unverified signals, malicious behavior not proven';
  else if (seen === 'pending') s = 'analysis is still running';
  else s = STATUS_TEXT[f.status] || 'could not be checked';
  if (f.rule) s += f.decision === 'block' ? '; your policy blocks this' : '; your policy does not block this';
  return clean(s);
}

function countsLine(r) {
  const c = r.counts;
  if (!c) return '';
  const parts = [`${c.total} packages`, `${c.block} blocked`, `${c.warn} to review`, `${c.pending} still being analyzed`, `${c.unknown} unknown`, `${c.allow} allowed`];
  if (r.unread_total) parts.push(`${r.unread_total} files not read`);
  const left = Object.entries(r.not_checked || {});
  if (left.length) parts.push(`entries not checked: ${left.map(([k, n]) => `${clean(k)} ${n}`).join(', ')}`);
  return parts.join(', ');
}

const headline = (r) => TITLE[r.conclusion] + (r.reason ? ` (${clean(r.reason)})` : '');

function logLines(r) {
  const out = [`eyeon: ${headline(r)}`];
  if (r.counts) out.push(`eyeon: ${countsLine(r)}`);
  for (const f of r.findings || []) out.push(`- [${f.decision}] ${nameOf(f)}: ${why(f)}${f.files.length ? ` (${clean(f.files.join(', '))})` : ''}${f.url ? ` ${clean(f.url)}` : ''}`);
  if (r.findings_omitted) out.push(`- and ${r.findings_omitted} more packages`);
  for (const u of r.unread || []) out.push(`- [not read] ${clean(u.path)} (${clean(u.reason)})`);
  return out;
}

// GitHub log commands
const cmdText = (s) => clean(s).replace(/%/g, '%25');
const cmdProp = (s) => cmdText(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const command = (level, text, file) => `::${level}${file ? ` file=${cmdProp(file)}` : ''}::${cmdText(text)}`;

function annotations(r) {
  const out = [];
  for (const [level, pick] of [['error', (f) => f.decision === 'block'], ['warning', (f) => f.decision !== 'block' && f.decision !== 'allow']]) {
    for (const f of (r.findings || []).filter(pick).slice(0, MAX_ANNOTATIONS)) out.push(command(level, `eyeon: ${nameOf(f)}: ${why(f)}`, f.files[0]));
  }
  return out;
}

const mdCell = (s) => clean(s).replace(/[\\`*_{}[\]()<>#|!~@&]/g, (c) => `&#${c.charCodeAt(0)};`);

function markdown(r) {
  const out = ['## eyeon', '', `**${mdCell(headline(r))}**`, ''];
  if (r.counts) out.push(mdCell(countsLine(r)), '');
  if ((r.findings || []).length) {
    out.push('| Result | Package | Why | File |', '|---|---|---|---|');
    for (const f of r.findings) {
      const link = /^https:\/\/[^\s()<>|"\\]+$/.test(f.url || '') ? `[${mdCell(nameOf(f))}](${f.url})` : mdCell(nameOf(f));
      out.push(`| ${mdCell(f.decision)} | ${link} | ${mdCell(why(f))} | ${mdCell(f.files.join(', '))} |`);
    }
    out.push('');
  }
  if (r.findings_omitted) out.push(`And ${r.findings_omitted} more packages.`, '');
  for (const u of r.unread || []) out.push(`- Not read: ${mdCell(u.path)} (${mdCell(u.reason)})`);
  return out.join('\n') + '\n';
}

const xml = (s) => clean(s).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

// JUnit: blocked = failure, no eyeon result at all = error, everything that is not a pass = skipped with its reason.
function junit(r) {
  const cases = [];
  const add = (name, file, body) => cases.push(`    <testcase classname="eyeon" name="${xml(name)}"${file ? ` file="${xml(file)}"` : ''}>${body}</testcase>`);
  let failures = 0;
  let errors = 0;
  let skipped = 0;
  for (const f of r.findings || []) {
    if (f.decision === 'block') {
      failures++;
      add(nameOf(f), f.files[0], `<failure message="${xml(why(f))}">${xml(f.url || '')}</failure>`);
    } else if (f.decision === 'allow') add(`${nameOf(f)}: ${why(f)}`, f.files[0], '');
    else {
      skipped++;
      add(nameOf(f), f.files[0], `<skipped message="${xml(why(f))}"/>`);
    }
  }
  for (const u of r.unread || []) {
    skipped++;
    add(`file not read: ${u.path}`, u.path, `<skipped message="${xml(u.reason)}"/>`);
  }
  if (r.conclusion === 'not_checked') {
    errors++;
    add('eyeon check', '', `<error message="${xml(headline(r))}"/>`);
  } else if (r.conclusion === 'incomplete' || r.conclusion === 'nothing_to_check') {
    skipped++;
    add('eyeon check', '', `<skipped message="${xml(headline(r))}"/>`);
  } else if (r.conclusion !== 'blocked') add(`eyeon check: ${countsLine(r)}`, '', '');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="eyeon" tests="${cases.length}" failures="${failures}" errors="${errors}" skipped="${skipped}">\n${cases.join('\n')}\n  </testsuite>\n</testsuites>\n`;
}

// GitLab Code Quality: shown in the merge request and compared with the target branch, so only new entries stand out.
const SEVERITY = { block: 'blocker', warn: 'major', unknown: 'minor', pending: 'info', allow: 'info' };

function codeQuality(r) {
  const { createHash } = require('crypto');
  return JSON.stringify((r.findings || []).filter((f) => f.files.length).map((f) => ({
    description: `eyeon: ${nameOf(f)}: ${why(f)}`,
    check_name: `eyeon-${f.decision}`,
    fingerprint: createHash('sha256').update(`${f.decision}|${nameOf(f)}|${f.files[0]}`).digest('hex'),
    severity: SEVERITY[f.decision] || 'minor',
    location: { path: clean(f.files[0]), lines: { begin: 1 } },
  })), null, 1) + '\n';
}

function writeReports(dir, r) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of [['junit.xml', junit(r)], ['gl-code-quality-report.json', codeQuality(r)], ['summary.md', markdown(r)]]) {
    const file = path.join(dir, name);
    fs.rmSync(file, { force: true }); // a link left in the repository is replaced, not followed
    fs.writeFileSync(file, text, { flag: 'wx' });
  }
}

module.exports = { clean, command, logLines, annotations, markdown, junit, codeQuality, writeReports };
