'use strict';
// Which repository files may leave the runner.
//
// The file list is NOT in this program. It comes from eyeon's format table (the same table
// eyeon's own parser uses), fetched at run time from `GET <api-url>/inventory/action/formats`. A file is sent
// only if one of that table's patterns matches it. Everything else, source code included, stays.
//
// Matching (the same rules as eyeon's own parser):
//   * names          the file's base name, ignoring case
//   * globs          the file's base name, ignoring case; "*" = any run of characters, "?" = one character
//   * path_suffixes  the end of the file's path, ignoring case (whole segments)
//   * the first format in table order that matches wins
// A pattern that is too broad (only wildcards and dots, "/" in a name or glob, "[", "..", absolute) is refused by
// name, so a bad table can never turn into "send everything".

const fs = require('fs');
const path = require('path');

const MAX_WALK_ENTRIES = 300000; // stop walking huge trees (named, not silent)

class FormatTableError extends Error {}

function globRegex(glob) {
  let re = '';
  for (const ch of glob) {
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

const WILD = /[*?]/;

// kind: "name" | "glob" | "path_suffix". Returns a reason string, or null when the pattern is acceptable.
function checkPattern(p, kind) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 200) return 'not_a_string';
  if (p.startsWith('/') || p.includes('\\') || p.includes('[') || p.includes(']')) return 'absolute_backslash_or_bracket';
  const segs = p.split('/');
  if (segs.some((x) => x === '' || x === '.' || x === '..')) return 'bad_segment';
  if (kind !== 'path_suffix' && segs.length > 1) return 'slash_in_name';
  if (kind === 'path_suffix' && segs.length < 2) return 'suffix_without_folder';
  if (kind !== 'glob' && WILD.test(p)) return 'wildcard_outside_glob';
  // the last segment must name something: at least one character that is not a wildcard or a dot
  if (!/[^*?.]/.test(segs[segs.length - 1])) return 'too_broad';
  return null;
}

// Validate the table response. Returns {version, formats: [{id, names:Set, globs:[RegExp], suffixes:[], maxBytes}], limits, refused}.
function validateFormats(table) {
  if (!table || typeof table !== 'object') throw new FormatTableError('format table: not an object');
  if (!Array.isArray(table.formats) || table.formats.length === 0) {
    throw new FormatTableError('format table: "formats" is missing or empty');
  }
  const limits = table.limits || {};
  for (const k of ['max_files', 'max_request_bytes', 'max_sbom_bytes']) {
    if (!Number.isInteger(limits[k]) || limits[k] <= 0) {
      throw new FormatTableError(`format table: limit "${k}" is missing`);
    }
  }
  const out = [];
  const refused = [];
  for (const f of table.formats) {
    const id = f && typeof f.id === 'string' ? f.id : '?';
    if (!f || !Number.isInteger(f.max_bytes) || f.max_bytes <= 0) {
      refused.push({ format: id, pattern: '(max_bytes)', reason: 'max_bytes_missing' });
      continue;
    }
    const fmt = { id, names: new Set(), globs: [], suffixes: [], maxBytes: f.max_bytes };
    const take = (list, kind, add) => {
      for (const p of Array.isArray(list) ? list : []) {
        const why = checkPattern(p, kind);
        if (why) refused.push({ format: id, pattern: String(p), reason: why });
        else add(p.toLowerCase());
      }
    };
    take(f.names, 'name', (p) => fmt.names.add(p));
    take(f.globs, 'glob', (p) => fmt.globs.push(globRegex(p)));
    take(f.path_suffixes, 'path_suffix', (p) => fmt.suffixes.push(p));
    if (fmt.names.size || fmt.globs.length || fmt.suffixes.length) out.push(fmt);
  }
  if (out.length === 0) {
    const why = [...new Set(refused.map((r) => r.reason))].join(', ') || 'none listed';
    throw new FormatTableError(`format table: no usable pattern (refused: ${why})`);
  }
  return { version: String(table.version || ''), formats: out, limits, refused };
}

// relPath uses "/" separators. Returns the matching format object, or null.
function matchFormat(relPath, formats) {
  const low = relPath.toLowerCase();
  const base = low.slice(low.lastIndexOf('/') + 1);
  for (const f of formats) {
    if (f.names.has(base) || f.globs.some((re) => re.test(base)) || f.suffixes.some((x) => low === x || low.endsWith('/' + x))) {
      return f;
    }
  }
  return null;
}

function splitList(s) {
  return String(s || '')
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function normPrefix(p) {
  return p.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

// Walk the repository and pick the files to send.
//   root      repository checkout
//   table     validateFormats() result
//   opts      { paths: string, exclude: string, skipFormats: string (format ids from the table) }
// Returns { files: [{path, format, size}], skipped: [{path, reason}], stopped: reason|null, scope: [prefix] }
function selectFiles(root, table, opts = {}) {
  const prefixes = splitList(opts.paths).map(normPrefix).filter((p) => p && !p.split('/').includes('..'));
  const excluded = new Set(['.git', ...splitList(opts.exclude)]);
  const skipFormats = new Set(splitList(opts.skipFormats));
  const files = [];
  const skipped = [];
  let walked = 0;
  let stopped = null;

  const inScope = (rel) => prefixes.length === 0 || prefixes.some((p) => rel === p || rel.startsWith(p + '/'));
  const mayContain = (relDir) =>
    prefixes.length === 0 || prefixes.some((p) => relDir === '' || p === relDir || p.startsWith(relDir + '/') || relDir.startsWith(p + '/'));

  const stack = [''];
  while (stack.length) {
    const relDir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
    } catch (e) {
      skipped.push({ path: relDir || '.', reason: 'unreadable_dir' });
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (++walked > MAX_WALK_ENTRIES) {
        stopped = 'walk_limit';
        break;
      }
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      if (ent.isSymbolicLink()) {
        // never follow links: a link can point outside the repository
        if (matchFormat(rel, table.formats)) skipped.push({ path: rel, reason: 'symlink' });
        continue;
      }
      if (ent.isDirectory()) {
        if (excluded.has(ent.name)) continue;
        if (mayContain(rel)) stack.push(rel);
        continue;
      }
      if (!ent.isFile()) continue;
      const fmt = matchFormat(rel, table.formats);
      if (!fmt || !inScope(rel)) continue;
      const format = fmt.id;
      if (skipFormats.has(format)) {
        skipped.push({ path: rel, reason: 'format_skipped_by_input' });
        continue;
      }
      const size = fs.statSync(path.join(root, rel)).size;
      if (size > fmt.maxBytes) {
        skipped.push({ path: rel, reason: 'file_too_large' });
        continue;
      }
      files.push({ path: rel, format, size });
    }
    if (stopped) break;
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length > table.limits.max_files) {
    for (const f of files.splice(table.limits.max_files)) skipped.push({ path: f.path, reason: 'too_many_files' });
  }
  return { files, skipped, stopped, scope: prefixes };
}

module.exports = { validateFormats, selectFiles, matchFormat, checkPattern, FormatTableError, splitList };
