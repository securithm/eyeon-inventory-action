'use strict';
// SPDX-License-Identifier: MIT
// eyeon for CI: sends dependency files (never source code), asks eyeon what your workspace policy says about them,
// and turns the answer into an exit code and reports. This is the only program; every CI runs this same file and
// differs only in a few lines of configuration (examples/).
//
// No npm dependencies: only Node built-ins, so nothing extra runs in your CI.
//
// Steps
//   1. GET  <api-url>/inventory/action/formats      eyeon's format table (which file names it reads) + size limits
//   2. pick files whose name is in that table       (.git always skipped; node_modules, vendor, fixtures by default)
//   3. main branch on GitHub only: the dependency graph SBOM, with the workflow token; a failure is named, not fatal
//   4. POST <api-url>/inventory/action              files + commit sha; eyeon answers right away
//      record true (main branch) also updates the inventory; a merge/pull request only gets the answer
//   5. GET  <api-url>/inventory/action/checks/<id>  while packages are being analyzed, up to wait-minutes
//
// Exit codes
//   0  passed, or an unfinished/failed check that your settings only warn about (the log and reports say which)
//   1  blocked by your workspace policy
//   2  eyeon gave no result (on-error: fail), or a setting is not valid
//   3  some packages have no result yet (on-incomplete: fail)

const fs = require('fs');
const path = require('path');
const { validateFormats, selectFiles, FormatTableError } = require('./src/select');
const { fetchSbom } = require('./src/sbom');
const { readContext } = require('./src/ci');
const { clean, command, logLines, annotations, markdown, writeReports } = require('./src/report');

const SCHEMA = 1;
const USER_AGENT = 'eyeon-ci/1';
const REQUEST_TIMEOUT_MS = 90000;
const CONCLUSIONS = ['passed', 'review', 'incomplete', 'blocked', 'nothing_to_check'];

const ctx = readContext(process.env);

// One set of options: action.yml passes INPUT_<NAME>, every other CI sets EYEON_<NAME> (project-key -> EYEON_PROJECT_KEY).
// The GitHub runner fills in action.yml defaults, so an empty value there is the user's choice (e.g. exclude: '').
function input(name, dflt = '') {
  const v = process.env[`INPUT_${name.toUpperCase()}`] ?? process.env[`EYEON_${name.toUpperCase().replace(/-/g, '_')}`];
  return v === undefined ? dflt : v.trim();
}
const bool = (s) => /^(true|1|yes)$/i.test(String(s));
const log = (s) => process.stdout.write(clean(s) + '\n');
const notice = (level, s) => (ctx.commands ? process.stdout.write(command(level, `eyeon: ${s}`) + '\n') : log(`eyeon: ${level}: ${s}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setOutput(name, value) {
  const f = process.env.GITHUB_OUTPUT;
  if (ctx.commands && f) fs.appendFileSync(f, `${name}=${clean(value)}\n`);
}

class Failure extends Error {}      // eyeon gave no result: on-error decides
class SettingError extends Error {} // the configuration itself is wrong: always exit 2

function choice(name, allowed, dflt) {
  const v = input(name, dflt) || dflt;
  if (!allowed.includes(v)) throw new SettingError(`${name} must be one of: ${allowed.join(', ')}`);
  return v;
}

function readSettings() {
  const wait = input('wait-minutes', '5') || '5';
  if (!/^\d{1,2}$/.test(wait) || Number(wait) > 60) throw new SettingError('wait-minutes must be a whole number from 0 to 60');
  const api = checkApiUrl(input('api-url', 'https://api.eyeon.io/api/v1') || 'https://api.eyeon.io/api/v1');
  if (!api) throw new SettingError('api-url must be an https:// address');
  return {
    api,
    key: input('project-key'),
    onIncomplete: choice('on-incomplete', ['warn', 'fail'], 'warn'),
    onError: choice('on-error', ['warn', 'fail'], 'warn'),
    record: choice('record', ['auto', 'true', 'false'], 'auto'),
    waitMs: Number(wait) * 60000,
    dryRun: bool(input('dry-run', 'false')),
    reportDir: input('report-dir'),
  };
}

// https only, except a local address (tests, self-hosted proxies on the runner)
function checkApiUrl(u) {
  let url;
  try {
    url = new URL(u);
  } catch (e) {
    return null;
  }
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  if (url.username || url.password) return null;
  return url.toString().replace(/\/+$/, '');
}

// A redirect would carry the key to another address: never follow one. A server that hangs must not hold the build.
const request = (url, opts = {}) =>
  fetch(url, { ...opts, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...opts.headers } });

async function getFormats(api) {
  let res;
  try {
    res = await request(`${api}/inventory/action/formats`);
  } catch (e) {
    throw new Failure('could not reach eyeon for the format table (network error)');
  }
  if (res.status !== 200) throw new Failure(`could not get the format table from eyeon (HTTP ${res.status})`);
  let body;
  try {
    body = await res.json();
  } catch (e) {
    throw new Failure('the format table from eyeon is not JSON');
  }
  try {
    return validateFormats(body);
  } catch (e) {
    if (e instanceof FormatTableError) throw new Failure(e.message);
    throw e;
  }
}

// Retry: network errors, 429 and 5xx, three attempts, honouring Retry-After up to 30 s. Other 4xx: no retry.
async function push(api, key, payload) {
  const body = JSON.stringify(payload);
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    let res;
    try {
      res = await request(`${api}/inventory/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
        body,
      });
    } catch (e) {
      last = 'network error';
      if (attempt < 3) await sleep(1000 * 4 ** (attempt - 1));
      continue;
    }
    if (res.status >= 200 && res.status < 300) return res.json().catch(() => ({}));
    let detail = '';
    try {
      const j = await res.json();
      detail = j && (j.code || j.error || j.detail) ? ` ${String(j.code || j.error || j.detail).slice(0, 120)}` : '';
    } catch (e) {
      /* no body */
    }
    last = `HTTP ${res.status}${detail}`;
    if ((res.status !== 429 && res.status < 500) || attempt === 3) break;
    const ra = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 1000 * 4 ** (attempt - 1));
  }
  throw new Failure(`eyeon did not accept the files (${last})`);
}

// Record only what is known to be the main branch: a feature branch recorded by mistake would replace the inventory.
function shouldRecord(setting) {
  if (ctx.change) return { record: false, why: 'merge or pull request' };
  if (setting !== 'auto') return { record: setting === 'true', why: `record: ${setting}` };
  if (!ctx.defaultBranch) return { record: false, why: 'this CI does not say which branch is the main one; set record to true there' };
  if (ctx.ref !== ctx.defaultBranch) return { record: false, why: `not the main branch (${ctx.defaultBranch})` };
  return { record: true, why: 'main branch' };
}

function readFiles(root, sel) {
  const files = [];
  const skipped = [...sel.skipped];
  for (const f of sel.files) {
    const buf = fs.readFileSync(path.join(root, f.path));
    const content = buf.toString('utf8');
    if (Buffer.byteLength(content) !== buf.length || content.includes('\u0000')) skipped.push({ path: f.path, reason: 'not_utf8_text' });
    else files.push({ path: f.path, content });
  }
  return { files, skipped };
}

async function graphSbom(record, table) {
  if (!bool(input('sbom', 'true'))) return { status: 'skipped', reason: 'disabled' };
  if (!record || !ctx.githubName) return { status: 'skipped', reason: 'not_applicable' };
  return fetchSbom({
    apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    repository: ctx.githubName,
    token: input('github-token'),
    maxBytes: table.limits.max_sbom_bytes,
  });
}

async function buildPayload(table, record) {
  const sel = selectFiles(ctx.root, table, {
    paths: input('paths'),
    exclude: input('exclude', 'node_modules,vendor,fixtures,__fixtures__,testdata'),
    skipFormats: input('skip-formats'),
  });
  if (sel.stopped) notice('warning', `stopped looking for files early (${sel.stopped})`);
  const { files, skipped } = readFiles(ctx.root, sel);
  const sbom = await graphSbom(record, table);
  const payload = {
    schema: SCHEMA,
    repository: ctx.repository,
    sha: ctx.sha,
    ref: ctx.ref,
    record,
    formats_version: table.version,
    files,
    skipped,
    // what eyeon may treat as "removed from the repository": only files under scope that were not sent or skipped,
    // and nothing at all when the walk stopped early (incomplete)
    scope: sel.scope,
    incomplete: sel.stopped || null,
    sbom: sbom.status === 'ok' ? { status: 'ok', document: sbom.document } : { status: sbom.status, reason: sbom.reason },
  };
  // drop files from the end until the request fits (named, not silent)
  while (Buffer.byteLength(JSON.stringify(payload)) > table.limits.max_request_bytes && payload.files.length) {
    payload.skipped.push({ path: payload.files.pop().path, reason: 'request_too_large' });
  }
  logPayload(payload, new Map(sel.files.map((f) => [f.path, f.format])), sbom);
  return payload;
}

function logPayload(payload, formatOf, sbom) {
  log(`eyeon: files to send (${payload.files.length}):`);
  for (const f of payload.files) log(`- ${f.path}  (${formatOf.get(f.path)}, ${Buffer.byteLength(f.content)} bytes)`);
  for (const s of payload.skipped) log(`- not sent: ${s.path}  (${s.reason})`);
  if (sbom.status === 'ok') log(`eyeon: dependency graph SBOM: included (${sbom.bytes} bytes)`);
  else if (sbom.status === 'unavailable') notice('warning', `dependency graph SBOM not included (${sbom.reason})`);
  setOutput('sbom', sbom.status === 'ok' ? 'included' : sbom.reason);
}

function checkOf(body) {
  const c = body && body.check;
  if (!c || !CONCLUSIONS.includes(c.conclusion) || !c.counts || !Array.isArray(c.findings)) throw new Failure('eyeon answered without a result');
  return { ...c, findings: c.findings.map((f) => ({ ...f, files: Array.isArray(f.files) ? f.files : [] })) };
}

// Ask again while packages are being analyzed. A failed poll keeps the last answer: it is "incomplete", never a pass.
async function waitForAnalysis(s, check) {
  const until = Date.now() + s.waitMs;
  let last = check;
  while (last.waiting > 0 && last.check_id && Date.now() < until) {
    const every = Math.min(Math.max(Number(last.retry_after) || 15, 1), 60) * 1000;
    log(`eyeon: ${last.waiting} packages are being analyzed, waiting (up to ${Math.ceil((until - Date.now()) / 60000)} more min)`);
    await sleep(Math.min(every, Math.max(until - Date.now(), 0)));
    try {
      const res = await request(`${s.api}/inventory/action/checks/${encodeURIComponent(last.check_id)}`, { headers: { 'X-API-Key': s.key } });
      if (res.status === 200) last = checkOf(await res.json());
      else if (res.status < 500 && res.status !== 429) {
        notice('warning', `stopped waiting for the analysis (HTTP ${res.status})`);
        break;
      }
    } catch (e) {
      log('eyeon: could not ask for the result this time');
    }
  }
  return last;
}

async function check(s) {
  if (!ctx.repository) throw new SettingError('could not read the repository name; set EYEON_REPOSITORY (server/path)');
  if (!ctx.sha) throw new SettingError('could not read the commit; set EYEON_SHA');
  if (!s.key && !s.dryRun) throw new Failure('project-key is empty. Store it as a secret; builds from forks do not receive secrets');
  const { record, why } = shouldRecord(s.record);
  log(`eyeon: ${record ? 'updating the inventory' : 'checking only, the inventory is not changed'} (${why})`);

  const table = await getFormats(s.api);
  for (const r of table.refused) notice('warning', `ignored format pattern "${r.pattern}" (${r.reason})`);
  const payload = await buildPayload(table, record);
  setOutput('files-sent', s.dryRun ? 0 : payload.files.length);
  if (s.dryRun) {
    log('eyeon: dry run, nothing was sent');
    return null;
  }
  if (!payload.files.length && !payload.skipped.length && !payload.incomplete && payload.sbom.status !== 'ok') return { conclusion: 'nothing_to_check' };
  const body = await push(s.api, s.key, payload);
  if (body.recorded) {
    log(`eyeon: inventory ${body.recorded.status}`);
    setOutput('snapshot', body.recorded.snapshot || '');
  }
  return waitForAnalysis(s, checkOf(body));
}

function publish(s, result) {
  for (const line of logLines(result)) log(line);
  if (ctx.commands) {
    for (const line of annotations(result)) process.stdout.write(line + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown(result));
  }
  setOutput('result', result.conclusion);
  if (!s.reportDir) return;
  try {
    writeReports(path.resolve(ctx.root, s.reportDir), result);
  } catch (e) {
    notice('warning', `could not write the report files (${e.code || e.message})`); // the exit code still tells the result
  }
}

function exitCode(s, conclusion) {
  if (conclusion === 'blocked') return 1;
  if (conclusion === 'not_checked') return s.onError === 'fail' ? 2 : 0;
  if (conclusion === 'incomplete') return s.onIncomplete === 'fail' ? 3 : 0;
  return 0;
}

async function run() {
  // Only where the log understands it: anywhere else this line would print the key.
  if (ctx.commands && input('project-key')) process.stdout.write(`::add-mask::${input('project-key')}\n`);
  let s;
  let result;
  try {
    s = readSettings();
    result = await check(s);
    if (!result) return;
  } catch (e) {
    if (e instanceof SettingError || !s) {
      notice('error', e.message);
      process.exitCode = 2;
      return;
    }
    result = { conclusion: 'not_checked', reason: e instanceof Failure ? e.message : `unexpected error: ${e && e.message ? e.message : e}` };
  }
  publish(s, result);
  const code = exitCode(s, result.conclusion);
  if (['incomplete', 'not_checked'].includes(result.conclusion)) {
    const setting = result.conclusion === 'incomplete' ? 'on-incomplete' : 'on-error';
    notice(code ? 'error' : 'warning', `${result.reason || 'some packages have no result yet'}. ${code ? `The build fails because ${setting} is fail` : `The build continues because ${setting} is warn; this is not a pass`}`);
  }
  process.exitCode = code;
}

run();
