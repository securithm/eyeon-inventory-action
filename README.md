# eyeon for CI

English | [한국어](README.ko.md)

Your project installs open source packages written by other people. Sometimes one of them is malicious: it steals keys, opens a back door, or damages files the moment it is installed. [eyeon](https://eyeon.io) runs packages in an isolated sandbox and records what they really do.

This tool connects eyeon to your CI. When someone opens a pull request (or merge request), it looks at the packages in your lock files and tells you whether any of them breaks the rules your team set in eyeon.

- **Your source code is never sent.** Only dependency files such as lock files are.
- **Nothing extra is installed.** It is one small Node.js program with no dependencies, and every CI runs the same one.

## Quick start (GitHub Actions)

You need an eyeon account.

1. In the eyeon console, open **Inventory > Connect CI** and create a key.
2. In your GitHub repository, open **Settings > Secrets and variables > Actions** and save the key as `EYEON_PROJECT_KEY`.
3. Add the file shown under [GitHub Actions](#github-actions) to your repository and open a pull request.

The result appears in the job log, like this:

```
eyeon: checking only, the inventory is not changed (merge or pull request)
eyeon: files to send (2):
- package-lock.json  (package-lock, 48211 bytes)
- package.json  (package-json, 912 bytes)
eyeon: Blocked by your workspace policy
eyeon: 214 packages, 1 blocked, 0 to review, 0 still being analyzed, 0 unknown, 213 allowed
- [block] npm:example-package@1.2.3: malicious behavior was observed (package-lock.json)
```

To see what would be sent before you create a key, run it once with `dry-run` set to `true`.

## Set it up in your CI

<!-- ci-usage:start -->
### GitHub Actions

**Where to put the key**: In the repository, open Settings > Secrets and variables > Actions and add it as a repository secret. Name it `EYEON_PROJECT_KEY`.

**Configuration** (`.github/workflows/eyeon.yml`, also in [`examples/github-actions.yml`](examples/github-actions.yml)):

```yaml
name: eyeon
on:
  push:
    branches: [main]
  pull_request:
permissions:
  contents: read
jobs:
  eyeon:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: securithm/eyeon-inventory-action@v1
        with:
          project-key: ${{ secrets.EYEON_PROJECT_KEY }}
```

### GitLab CI/CD

**Where to put the key**: In the project, open Settings > CI/CD > Variables. Set it to Masked and turn off Protected, so merge request pipelines can read it. Name it `EYEON_PROJECT_KEY`.

**Configuration** (`.gitlab-ci.yml`, also in [`examples/gitlab-ci.yml`](examples/gitlab-ci.yml)):

```yaml
eyeon:
  stage: test
  image: node:24-alpine
  variables:
    EYEON_REPORT_DIR: eyeon-report
    EYEON_ON_INCOMPLETE: fail
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  script:
    - E=$(mktemp -d) && wget -qO- https://github.com/securithm/eyeon-inventory-action/archive/v1.tar.gz | tar -xz -C "$E" --strip-components=1 && node "$E/index.js"
  allow_failure:
    exit_codes: [3]        # analysis not finished: shown as a warning, not as passed
  artifacts:
    when: always
    paths: [eyeon-report/]
    reports:
      junit: eyeon-report/junit.xml
      codequality: eyeon-report/gl-code-quality-report.json
```

### Bitbucket Pipelines

**Where to put the key**: In the repository, open Repository settings > Repository variables and add it with Secured turned on. Name it `EYEON_PROJECT_KEY`.

**Configuration** (`bitbucket-pipelines.yml`, also in [`examples/bitbucket-pipelines.yml`](examples/bitbucket-pipelines.yml)):

```yaml
definitions:
  steps:
    - step: &eyeon
        name: eyeon
        image: node:24-alpine
        script:
          - export EYEON_REPORT_DIR=test-results
          - if [ -z "$BITBUCKET_PR_ID" ]; then export EYEON_RECORD=true; fi
          - E=$(mktemp -d) && wget -qO- https://github.com/securithm/eyeon-inventory-action/archive/v1.tar.gz | tar -xz -C "$E" --strip-components=1 && node "$E/index.js"
pipelines:
  pull-requests:
    '**':
      - step: *eyeon
  branches:
    main:
      - step: *eyeon
```

### Jenkins

**Where to put the key**: In Manage Jenkins > Credentials, add it as Secret text and use this name as the ID. Name it `EYEON_PROJECT_KEY`.

**Configuration** (`Jenkinsfile`, also in [`examples/Jenkinsfile`](examples/Jenkinsfile)):

```groovy
pipeline {
  agent any
  stages {
    stage('eyeon') {
      agent { docker { image 'node:24-alpine' } }
      environment {
        EYEON_PROJECT_KEY = credentials('EYEON_PROJECT_KEY')
        EYEON_REPORT_DIR = 'eyeon-report'
        EYEON_ON_INCOMPLETE = 'fail'
        EYEON_RECORD = "${env.BRANCH_NAME == 'main'}"
      }
      steps {
        script {
          def code = sh(returnStatus: true, script: '''
            E=$(mktemp -d) && wget -qO- https://github.com/securithm/eyeon-inventory-action/archive/v1.tar.gz | tar -xz -C "$E" --strip-components=1 && node "$E/index.js"
          ''')
          if (code == 3) { unstable('eyeon: analysis not finished') }
          else if (code != 0) { error("eyeon: exit code ${code}") }
        }
      }
      post {
        always { junit allowEmptyResults: true, testResults: 'eyeon-report/junit.xml' }
      }
    }
  }
}
```

### Shell (CI)

**Where to put the key**: Add it to your CI's secret store and expose it to the job as an environment variable with this name. Name it `EYEON_PROJECT_KEY`.

**Configuration** (one shell step, also in [`examples/any-ci.sh`](examples/any-ci.sh)):

```sh
# Needs Node.js 20 or later, curl and tar. Run it in the checked-out repository.
export EYEON_REPOSITORY="git.example.com/team/app"   # server and path of this repository
export EYEON_SHA="$(git rev-parse HEAD)"
export EYEON_RECORD=false                            # true only on your main branch
E=$(mktemp -d) && curl -fsSL https://github.com/securithm/eyeon-inventory-action/archive/v1.tar.gz | tar -xz -C "$E" --strip-components=1 && node "$E/index.js"
```
<!-- ci-usage:end -->

If your main branch is not called `main`, change that name in the configuration.

## What the results mean

| Result | Meaning | Exit code |
|---|---|---|
| `passed` | No malicious behavior was observed in the checked packages. This is not a guarantee of safety | 0 |
| `review` | Nothing is blocked, but some packages showed signals worth a look | 0 |
| `blocked` | At least one package breaks your team's rules. The build fails | 1 |
| `incomplete` | Some packages have no result yet, or a file could not be read. **This is not a pass** | 0 with a warning, or 3 with `on-incomplete: fail` |
| `not_checked` | eyeon gave no answer: it was unreachable, or the key was missing or rejected. **This is not a pass** | 0 with a warning, or 2 with `on-error: fail` |
| `nothing_to_check` | No dependency files were found | 0 |

A setting with an invalid value always ends with exit code 2.

**Who decides what is blocked?** Your team, in the eyeon console under Inspector. By default only packages with observed malicious behavior are blocked. You can also allow one exact version of a package there.

**Why can a result be missing?** eyeon answers right away from results it already has. A version it has never seen is analyzed first, which takes a few minutes. `wait-minutes` sets how long the build waits.

**Why do the last two only warn by default?** An outage at eyeon should not stop your releases, and the first run of a large repository can contain many packages eyeon has never seen. Set them to `fail` when a release must never go out unchecked. The GitLab and Jenkins configurations above already show an unfinished check as a warning state instead of a green one.

## Where to look

| CI | Where the result shows up |
|---|---|
| GitHub Actions | Notes in the pull request and the job summary |
| GitLab | Test and Code Quality reports in the merge request |
| Bitbucket | Test report of the pipeline |
| Jenkins | Test report of the build (JUnit plugin) |

## Settings

GitHub Actions uses the input names. Every other CI uses the environment variables.

<!-- ci-options:start -->
| Action input | Environment variable | Default | Meaning |
|---|---|---|---|
| `project-key` | `EYEON_PROJECT_KEY` | (none) | eyeon API key with only the Inventory push feature (create it in the eyeon console). Store it as a repository secret. Builds from forks do not receive it. |
| `api-url` | `EYEON_API_URL` | `https://api.eyeon.io/api/v1` | eyeon API base address. |
| `paths` | `EYEON_PATHS` | (none) | Optional. Only look under these directories (comma or newline separated, relative to the repository root). |
| `exclude` | `EYEON_EXCLUDE` | `node_modules,vendor,fixtures,__fixtures__,testdata` | Directory names to skip anywhere in the tree. .git is always skipped. Set to an empty string to skip only .git. |
| `skip-formats` | `EYEON_SKIP_FORMATS` | (none) | Optional. Format ids from eyeon's format table to leave out (comma separated). The log shows each file's format id with dry-run. |
| `sbom` | `EYEON_SBOM` | `true` | Also send the GitHub dependency graph SBOM of this repository (needs permissions contents read). |
| `github-token` | `EYEON_GITHUB_TOKEN` | `${{ github.token }}` | Token used only to read the dependency graph SBOM from GitHub. It is never sent to eyeon. |
| `record` | `EYEON_RECORD` | `auto` | Update the eyeon inventory from this build. auto = only on the main branch, never on a pull request. true or false to decide yourself. |
| `wait-minutes` | `EYEON_WAIT_MINUTES` | `5` | How long to wait for packages that are still being analyzed (0 to 60). |
| `on-incomplete` | `EYEON_ON_INCOMPLETE` | `warn` | What to do when some packages still have no result. warn = the build continues with a warning, fail = exit code 3. |
| `on-error` | `EYEON_ON_ERROR` | `warn` | What to do when eyeon gives no result (unreachable, rejected, no key). warn = the build continues with a warning, fail = exit code 2. |
| `report-dir` | `EYEON_REPORT_DIR` | (none) | Optional. Write junit.xml, gl-code-quality-report.json and summary.md to this directory. |
| `dry-run` | `EYEON_DRY_RUN` | `false` | List what would be sent without sending anything (no project key needed). |
<!-- ci-options:end -->

In a CI other than GitHub, GitLab, Bitbucket and Jenkins, also set `EYEON_REPOSITORY` (server and path, for example `git.example.com/team/app`) and `EYEON_SHA`, and set `EYEON_RECORD=true` on the main branch.

GitHub outputs: `result`, `files-sent`, `sbom`, `snapshot`.

## What leaves your CI

| Sent to eyeon | Never sent |
|---|---|
| Dependency files: lock files, manifests, and a few settings files that name packages | Source code, `.env` files, documents, build output |
| On GitHub, from the main branch: the repository's dependency graph (SBOM) | Your GitHub token |
| Repository name, commit, branch name | User names or tokens in the clone address |

The log lists every file that was sent, and every dependency file that was not sent with the reason. Which file names count as dependency files is a list the tool gets from eyeon on every run.

Builds of your main branch also update the package list (Inventory) in your eyeon workspace. Pull requests never change it.

## Security

- **The key** can send dependency files and read the result for those files. It cannot read your inventory, change your rules, or use any other eyeon feature. The tool never prints it and sends it only to `api-url`.
- **Forks.** Builds of pull requests from forks do not receive the key, so they end as `not_checked`. Keep it that way: do not give the key to code you do not trust. On GitHub, do not combine `pull_request_target` with a checkout of the fork. On GitLab, read a fork's changes before running its pipeline in your project.
- **Pin the version.** `v1` receives fixes. To run exactly the code you reviewed, replace `v1` with the full commit sha of a release.
- **Closed networks.** Mirror this repository and change the download address. While it runs, the tool only needs to reach `api-url` (and the GitHub API on GitHub).
- **Use this repository only.** The official source is `securithm/eyeon-inventory-action`. Do not run a copy from another account: whatever you run here receives your key.

## License

[MIT](LICENSE). Copyright (c) 2026 Securithm.
