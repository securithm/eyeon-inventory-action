# CI 용 eyeon

[English](README.md) | 한국어

프로젝트는 다른 사람이 만든 오픈소스 패키지를 설치합니다. 그중에는 설치하는 순간 키를 훔치거나, 뒷문을 열거나, 파일을 망가뜨리는 악성 패키지가 섞여 있을 수 있습니다. [eyeon](https://eyeon.io) 은 패키지를 격리된 환경에서 실제로 실행해 무엇을 하는지 기록합니다.

이 도구는 eyeon 을 CI 에 연결합니다. 누군가 병합 요청(Pull Request, Merge Request)을 올리면 잠금 파일에 있는 패키지를 확인하고, 팀이 eyeon 에 정해 둔 규칙에 어긋나는 것이 있는지 알려 줍니다.

- **소스 코드는 보내지 않습니다.** 잠금 파일 같은 의존성 파일만 보냅니다.
- **따로 설치되는 것이 없습니다.** 의존성이 없는 작은 Node.js 프로그램 하나이고, 모든 CI 가 같은 프로그램을 씁니다.

## 빠른 시작 (GitHub Actions)

eyeon 계정이 필요합니다.

1. eyeon 콘솔의 **Inventory > CI 연결**에서 키를 만듭니다.
2. GitHub 저장소의 **Settings > Secrets and variables > Actions** 에 `EYEON_PROJECT_KEY` 라는 이름으로 키를 넣습니다.
3. 아래 [GitHub Actions](#github-actions) 의 파일을 저장소에 추가하고 병합 요청을 올립니다.

결과는 작업 로그에 이렇게 나옵니다.

```
eyeon: checking only, the inventory is not changed (merge or pull request)
eyeon: files to send (2):
- package-lock.json  (package-lock, 48211 bytes)
- package.json  (package-json, 912 bytes)
eyeon: Blocked by your workspace policy
eyeon: 214 packages, 1 blocked, 0 to review, 0 still being analyzed, 0 unknown, 213 allowed
- [block] npm:example-package@1.2.3: malicious behavior was observed (package-lock.json)
```

키를 만들기 전에 무엇을 보내는지 보고 싶으면 `dry-run` 을 `true` 로 두고 한 번 실행하세요.

## CI 별 설정

<!-- ci-usage:start -->
### GitHub Actions

**키 넣는 곳**: 저장소의 Settings > Secrets and variables > Actions 에 저장소 시크릿으로 넣습니다. 이름은 `EYEON_PROJECT_KEY` 입니다.

**설정** (`.github/workflows/eyeon.yml`, [`examples/github-actions.yml`](examples/github-actions.yml) 에도 있습니다):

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

**키 넣는 곳**: 프로젝트의 Settings > CI/CD > Variables 에 넣습니다. Masked 로 두고, 병합 요청 파이프라인이 읽을 수 있게 Protected 는 끕니다. 이름은 `EYEON_PROJECT_KEY` 입니다.

**설정** (`.gitlab-ci.yml`, [`examples/gitlab-ci.yml`](examples/gitlab-ci.yml) 에도 있습니다):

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

**키 넣는 곳**: 저장소의 Repository settings > Repository variables 에 Secured 를 켜서 넣습니다. 이름은 `EYEON_PROJECT_KEY` 입니다.

**설정** (`bitbucket-pipelines.yml`, [`examples/bitbucket-pipelines.yml`](examples/bitbucket-pipelines.yml) 에도 있습니다):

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

**키 넣는 곳**: Manage Jenkins > Credentials 에 Secret text 로 넣고, ID 를 이 이름으로 합니다. 이름은 `EYEON_PROJECT_KEY` 입니다.

**설정** (`Jenkinsfile`, [`examples/Jenkinsfile`](examples/Jenkinsfile) 에도 있습니다):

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

**키 넣는 곳**: CI 의 비밀 저장소에 넣고, 작업에 이 이름의 환경 변수로 보이게 합니다. 이름은 `EYEON_PROJECT_KEY` 입니다.

**설정** (셸 단계 하나, [`examples/any-ci.sh`](examples/any-ci.sh) 에도 있습니다):

```sh
# Needs Node.js 20 or later, curl and tar. Run it in the checked-out repository.
export EYEON_REPOSITORY="git.example.com/team/app"   # server and path of this repository
export EYEON_SHA="$(git rev-parse HEAD)"
export EYEON_RECORD=false                            # true only on your main branch
E=$(mktemp -d) && curl -fsSL https://github.com/securithm/eyeon-inventory-action/archive/v1.tar.gz | tar -xz -C "$E" --strip-components=1 && node "$E/index.js"
```
<!-- ci-usage:end -->

기본 브랜치 이름이 `main` 이 아니면 설정에서 바꿔 넣으세요.

## 결과의 뜻

| 결과 | 뜻 | 종료 코드 |
|---|---|---|
| `passed` | 확인한 패키지에서 악성 행위가 관측되지 않았습니다. 안전을 보장한다는 뜻은 아닙니다 | 0 |
| `review` | 막을 것은 없지만 살펴볼 신호가 있는 패키지가 있습니다 | 0 |
| `blocked` | 팀의 규칙에 어긋나는 패키지가 있습니다. 빌드가 실패합니다 | 1 |
| `incomplete` | 아직 결과가 없는 패키지나 읽지 못한 파일이 있습니다. **통과가 아닙니다** | 경고와 함께 0, `on-incomplete: fail` 이면 3 |
| `not_checked` | eyeon 의 답을 받지 못했습니다. 접속이 안 되거나 키가 없거나 거절된 경우입니다. **통과가 아닙니다** | 경고와 함께 0, `on-error: fail` 이면 2 |
| `nothing_to_check` | 의존성 파일이 없습니다 | 0 |

설정 값이 잘못되면 언제나 종료 코드 2 로 끝납니다.

**무엇을 막을지는 누가 정하나요?** 팀이 eyeon 콘솔의 Inspector 에서 정합니다. 기본값은 악성 행위가 관측된 패키지만 막는 것입니다. 특정 패키지의 정확한 버전 하나를 허용할 수도 있습니다.

**왜 결과가 없을 수 있나요?** eyeon 은 이미 가진 결과로 바로 답합니다. 처음 보는 버전은 먼저 분석해야 하고 몇 분이 걸립니다. 빌드가 얼마나 기다릴지는 `wait-minutes` 로 정합니다.

**왜 마지막 두 경우는 기본이 경고인가요?** eyeon 에 장애가 났다고 배포가 멈추면 안 되고, 큰 저장소의 첫 실행에는 처음 보는 패키지가 많을 수 있기 때문입니다. 확인되지 않은 배포가 절대 나가면 안 되는 곳에서는 `fail` 로 바꾸세요. 위의 GitLab 과 Jenkins 설정은 끝나지 않은 확인을 초록이 아니라 경고 상태로 보이게 해 두었습니다.

## 결과를 보는 곳

| CI | 보이는 곳 |
|---|---|
| GitHub Actions | 병합 요청의 주석과 작업 요약 |
| GitLab | 병합 요청의 테스트 보고서와 Code Quality 보고서 |
| Bitbucket | 파이프라인의 테스트 보고서 |
| Jenkins | 빌드의 테스트 보고서(JUnit 플러그인) |

## 설정 목록

GitHub Actions 는 입력 이름을, 그 밖의 CI 는 환경 변수를 씁니다.

<!-- ci-options:start -->
| Action 입력 | 환경 변수 | 기본값 | 뜻 |
|---|---|---|---|
| `project-key` | `EYEON_PROJECT_KEY` | (없음) | eyeon API 키. Inventory 전송 기능만 켜서 만듭니다. CI 의 비밀 저장소에 두세요. 포크에서 온 빌드는 이 값을 받지 못합니다. |
| `api-url` | `EYEON_API_URL` | `https://api.eyeon.io/api/v1` | eyeon API 주소. |
| `paths` | `EYEON_PATHS` | (없음) | 선택. 이 폴더 아래만 봅니다(쉼표나 줄바꿈으로 구분, 저장소 맨 위 기준). |
| `exclude` | `EYEON_EXCLUDE` | `node_modules,vendor,fixtures,__fixtures__,testdata` | 어디에 있든 건너뛸 폴더 이름. .git 은 늘 건너뜁니다. 빈 값이면 .git 만 건너뜁니다. |
| `skip-formats` | `EYEON_SKIP_FORMATS` | (없음) | 선택. 보내지 않을 파일 형식의 id(쉼표로 구분). id 는 dry-run 로그에서 볼 수 있습니다. |
| `sbom` | `EYEON_SBOM` | `true` | 이 저장소의 GitHub 의존성 그래프 SBOM 도 보냅니다(contents 읽기 권한 필요). |
| `github-token` | `EYEON_GITHUB_TOKEN` | `${{ github.token }}` | GitHub 에서 의존성 그래프를 읽을 때만 씁니다. eyeon 으로 보내지 않습니다. |
| `record` | `EYEON_RECORD` | `auto` | 이 빌드로 eyeon Inventory 를 갱신할지. auto = 기본 브랜치에서만, 병합 요청에서는 하지 않음. true 나 false 로 직접 정할 수 있습니다. |
| `wait-minutes` | `EYEON_WAIT_MINUTES` | `5` | 아직 분석 중인 패키지를 기다릴 시간(분, 0~60). |
| `on-incomplete` | `EYEON_ON_INCOMPLETE` | `warn` | 끝까지 결과가 없는 패키지가 있을 때. warn = 경고하고 계속, fail = 종료 코드 3. |
| `on-error` | `EYEON_ON_ERROR` | `warn` | eyeon 의 결과를 받지 못했을 때(접속 불가, 거절, 키 없음). warn = 경고하고 계속, fail = 종료 코드 2. |
| `report-dir` | `EYEON_REPORT_DIR` | (없음) | 선택. 이 폴더에 junit.xml, gl-code-quality-report.json, summary.md 를 씁니다. |
| `dry-run` | `EYEON_DRY_RUN` | `false` | 보내지 않고 무엇을 보낼지만 보여 줍니다(키가 없어도 됩니다). |
<!-- ci-options:end -->

GitHub, GitLab, Bitbucket, Jenkins 가 아닌 CI 에서는 `EYEON_REPOSITORY`(서버와 경로, 예: `git.example.com/team/app`)와 `EYEON_SHA` 도 넣고, 기본 브랜치에서는 `EYEON_RECORD=true` 로 두세요.

GitHub 출력 값: `result`, `files-sent`, `sbom`, `snapshot`.

## CI 밖으로 나가는 것

| eyeon 으로 보내는 것 | 보내지 않는 것 |
|---|---|
| 의존성 파일: 잠금 파일, 매니페스트, 패키지 이름이 적힌 몇 가지 설정 파일 | 소스 코드, `.env` 파일, 문서, 빌드 결과물 |
| GitHub 의 기본 브랜치에서: 저장소의 의존성 그래프(SBOM) | GitHub 토큰 |
| 저장소 이름, 커밋, 브랜치 이름 | 복제 주소에 든 사용자 이름이나 토큰 |

로그에는 보낸 파일이 모두 나오고, 보내지 않은 의존성 파일은 이유와 함께 나옵니다. 어떤 이름이 의존성 파일인지는 실행할 때마다 eyeon 에서 받는 목록이 정합니다.

기본 브랜치의 빌드는 eyeon 워크스페이스의 패키지 목록(Inventory)도 갱신합니다. 병합 요청은 목록을 바꾸지 않습니다.

## 보안

- **키**로 할 수 있는 일은 의존성 파일을 보내고 그 파일의 결과를 읽는 것뿐입니다. Inventory 를 읽거나 규칙을 바꾸거나 다른 eyeon 기능을 쓸 수 없습니다. 이 도구는 키를 출력하지 않고 `api-url` 로만 보냅니다.
- **포크.** 포크에서 온 병합 요청의 빌드는 키를 받지 못해 `not_checked` 로 끝납니다. 그대로 두세요. 믿을 수 없는 코드에 키를 주면 안 됩니다. GitHub 에서는 `pull_request_target` 과 포크 체크아웃을 함께 쓰지 말고, GitLab 에서는 포크의 변경을 읽어 본 뒤에 내 프로젝트에서 파이프라인을 실행하세요.
- **버전 고정.** `v1` 은 수정이 따라옵니다. 직접 검토한 코드만 실행하려면 `v1` 자리에 릴리스의 커밋 sha 전체를 넣으세요.
- **폐쇄망.** 이 저장소를 미러링하고 내려받기 주소를 바꾸세요. 실행 중에는 `api-url`(GitHub 에서는 GitHub API 도)에만 닿으면 됩니다.
- **이 저장소의 것만 쓰세요.** 공식 저장소는 `securithm/eyeon-inventory-action` 입니다. 여기서 실행하는 프로그램은 키를 받으므로, 다른 계정에 있는 사본을 실행하지 마세요.

## 라이선스

[MIT](LICENSE). Copyright (c) 2026 Securithm(시큐리즘).
