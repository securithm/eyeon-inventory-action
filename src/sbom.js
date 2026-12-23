'use strict';
// GitHub dependency graph SBOM (SPDX JSON), fetched in the customer's own CI with the workflow token.
// eyeon never calls GitHub for this: the request runs here, with the customer's token, and only the
// resulting document is sent.
//
// GitHub closed the old synchronous export (GET .../dependency-graph/sbom) on 2026-11-13 and replaced it
// with an asynchronous pair: generate-report (201 + sbom_url) → fetch-report (202 while processing,
// 302 to a temporary download URL when done). We use the new pair and fall back to the old export only
// when generate-report answers 404, for GitHub Enterprise Server versions that still have it.
//
// Every failure is returned by name ({status: "unavailable", reason}); the caller keeps going.

const request = (url, opts) => fetch(url, { ...opts, signal: AbortSignal.timeout(30000) }); // a hanging server must not hold the build
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ghHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'eyeon-inventory-action',
  };
}

async function readLimited(res, maxBytes) {
  const len = Number(res.headers.get('content-length') || 0);
  if (len > maxBytes) return { tooLarge: true };
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) return { tooLarge: true };
  return { text: buf.toString('utf8') };
}

function asSpdx(doc) {
  // the old export wraps the document as {"sbom": {...}}
  const d = doc && doc.sbom && typeof doc.sbom === 'object' ? doc.sbom : doc;
  if (!d || typeof d !== 'object' || !String(d.spdxVersion || '').startsWith('SPDX-2')) return null;
  return d;
}

// opts: { apiUrl, repository, token, maxBytes, pollIntervalMs, pollMax }
async function fetchSbom(opts) {
  const { apiUrl, repository, token, maxBytes } = opts;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const pollMax = opts.pollMax ?? 45;
  if (!token) return { status: 'unavailable', reason: 'no_token' };
  if (!repository) return { status: 'unavailable', reason: 'no_repository' };
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${repository}/dependency-graph/sbom`;
  const headers = ghHeaders(token);

  try {
    const gen = await request(`${base}/generate-report`, { headers });
    if (gen.status === 404) return await legacyExport(base, headers, maxBytes);
    if (gen.status !== 201 && gen.status !== 200) return { status: 'unavailable', reason: `http_${gen.status}` };
    const body = await gen.json().catch(() => ({}));
    const sbomUrl = body && body.sbom_url;
    if (typeof sbomUrl !== 'string' || !sbomUrl.startsWith(apiUrl.replace(/\/+$/, '') + '/')) {
      return { status: 'unavailable', reason: 'bad_report_url' };
    }
    for (let i = 0; i < pollMax; i++) {
      const r = await request(sbomUrl, { headers, redirect: 'manual' });
      if (r.status === 202) {
        await sleep(pollIntervalMs);
        continue;
      }
      if (r.status === 302 || r.status === 301 || r.status === 307) {
        const loc = r.headers.get('location');
        if (!loc || (!loc.startsWith('https://') && !loc.startsWith(apiUrl))) return { status: 'unavailable', reason: 'bad_download_url' };
        // the download URL is pre-signed: no Authorization header goes to it
        const dl = await request(loc, { headers: { 'User-Agent': 'eyeon-inventory-action' } });
        if (dl.status !== 200) return { status: 'unavailable', reason: `download_http_${dl.status}` };
        return parseDoc(await readLimited(dl, maxBytes));
      }
      if (r.status === 200) return parseDoc(await readLimited(r, maxBytes));
      return { status: 'unavailable', reason: `http_${r.status}` };
    }
    return { status: 'unavailable', reason: 'report_timeout' };
  } catch (e) {
    return { status: 'unavailable', reason: 'network_error' };
  }
}

async function legacyExport(base, headers, maxBytes) {
  const r = await request(base, { headers });
  if (r.status !== 200) return { status: 'unavailable', reason: `http_${r.status}` };
  return parseDoc(await readLimited(r, maxBytes));
}

function parseDoc(read) {
  if (read.tooLarge) return { status: 'unavailable', reason: 'sbom_too_large' };
  let doc;
  try {
    doc = JSON.parse(read.text);
  } catch (e) {
    return { status: 'unavailable', reason: 'not_json' };
  }
  const spdx = asSpdx(doc);
  if (!spdx) return { status: 'unavailable', reason: 'not_spdx' };
  return { status: 'ok', document: spdx, bytes: Buffer.byteLength(read.text) };
}

module.exports = { fetchSbom };
