'use strict';
// What this build is, read from the CI's own environment variables.
//
// One row per CI, and only names of variables: nothing else in this program asks which CI it runs in, and eyeon is
// never told. Any other CI sets EYEON_REPOSITORY, EYEON_SHA and EYEON_RECORD itself; those also win over a row.
//
//   repository     "owner/name" on github.com, otherwise "server/path"
//   change         a merge/pull request build: ask for the result, never record it as the repository's inventory
//   defaultBranch  the repository's main branch, when the CI says what it is

const fs = require('fs');

const ROWS = [
  {
    marker: 'GITHUB_ACTIONS', url: ['GITHUB_SERVER_URL', 'GITHUB_REPOSITORY'], sha: 'GITHUB_SHA', ref: 'GITHUB_REF_NAME',
    root: 'GITHUB_WORKSPACE', change: (e) => /^(pull_request|merge_group)/.test(e.GITHUB_EVENT_NAME || ''),
    defaultBranch: (e) => githubDefaultBranch(e.GITHUB_EVENT_PATH), commands: true,
  },
  {
    marker: 'GITLAB_CI', url: ['CI_PROJECT_URL'], sha: 'CI_COMMIT_SHA', ref: 'CI_COMMIT_REF_NAME', root: 'CI_PROJECT_DIR',
    change: (e) => Boolean(e.CI_MERGE_REQUEST_IID), defaultBranch: (e) => e.CI_DEFAULT_BRANCH,
  },
  {
    marker: 'BITBUCKET_BUILD_NUMBER', url: ['BITBUCKET_GIT_HTTP_ORIGIN'], sha: 'BITBUCKET_COMMIT', ref: 'BITBUCKET_BRANCH',
    root: 'BITBUCKET_CLONE_DIR', change: (e) => Boolean(e.BITBUCKET_PR_ID), defaultBranch: () => '',
  },
  {
    marker: 'JENKINS_URL', url: ['GIT_URL'], sha: 'GIT_COMMIT', ref: 'BRANCH_NAME', root: 'WORKSPACE',
    change: (e) => Boolean(e.CHANGE_ID), defaultBranch: (e) => (e.BRANCH_IS_PRIMARY === 'true' ? e.BRANCH_NAME : ''),
  },
];

function githubDefaultBranch(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).repository.default_branch || '';
  } catch (e) {
    return '';
  }
}

// A clone address may carry a user name or token (https://user:token@server/path): only server and path are kept.
function repositoryName(raw) {
  let s = String(raw || '').trim();
  const scp = /^[^/@\s]+@([^/:\s]+):(?!\/)(.+)$/.exec(s); // git@server:path
  if (scp) s = `${scp[1]}/${scp[2]}`;
  else if (s.includes('://')) {
    try {
      const u = new URL(s);
      s = (u.protocol === 'ssh:' ? u.hostname : u.host) + u.pathname;
    } catch (e) {
      return '';
    }
  } else if (s.includes('@')) return '';
  s = s.replace(/\/+$/, '').replace(/\.git$/, '');
  return s.replace(/^github\.com\//i, '');
}

function readContext(env) {
  const row = ROWS.find((r) => env[r.marker]) || null;
  const get = (name) => (row && env[row[name]]) || '';
  const parts = row ? row.url.map((k) => env[k] || '') : [];
  const url = parts.length && parts.every(Boolean) ? parts.join('/') : '';
  return {
    repository: repositoryName(env.EYEON_REPOSITORY || url),
    sha: env.EYEON_SHA || get('sha'),
    ref: env.EYEON_REF || get('ref'),
    root: get('root') || process.cwd(),
    change: row ? row.change(env) : false,
    defaultBranch: row ? row.defaultBranch(env) || '' : '',
    // this CI reads "::error::" lines and step summaries from the log (others would only print them, a key mask included)
    commands: Boolean(row && row.commands),
    // name of the repository in GitHub's own API, for the dependency graph
    githubName: row && row.commands ? env.GITHUB_REPOSITORY || '' : '',
  };
}

module.exports = { readContext, repositoryName };
