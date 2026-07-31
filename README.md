# Policy Bot

작성일: 2026-07-31
상태: Teams·컨테이너 코드 구현 완료, 운영 검증 전이라 배포 금지

## 목적

승인된 정책과 현재 backend·frontend 코드를 읽어 Teams 질문에 답하는 독립 서비스다. 정책 검토·수정·Push는 기존 `codex-error-analyzer`가 계속 소유한다.

## 결정

- `policy-bot-template`을 포크하지 않고 새 서비스로 구현한다. 템플릿에는 라이선스가 없으므로 코드는 복사하지 않고 Teams 연동 흐름만 참고한다.
- 정책·backend·frontend 원격 Git을 앱 전용 clone으로 관리한다. 다른 서비스의 working tree나 데이터 디렉터리를 공유하지 않는다.
- Codex SDK thread ID를 대화별로 저장하고 다음 질문에서 재개한다. 프로세스가 계속 살아 있어야 하는 구조로 만들지 않는다.
- Codex는 clone을 읽기만 한다. 정책 변경, commit, push, 코드 수정은 지원하지 않는다.
- 저장소 commit이 하나라도 바뀌면 기존 thread를 폐기하고 새 thread를 시작한다.
- 단일 프로세스와 로컬 SQLite를 사용한다. 여러 replica가 필요할 때만 PostgreSQL로 바꾼다.

## 현재 구조

```text
policy-bot/
├── config/
│   └── projects.example.json
├── bin/
│   └── policy-bot-codex
├── Dockerfile
├── compose.yml
├── .env.example
├── README.md
├── docs/
│   ├── architecture.md
│   ├── implementation-plan.md
│   ├── multi-account-conversation-storage.md
│   └── operations.md
├── src/
│   ├── accounts.mjs
│   ├── server.mjs
│   ├── teams.mjs
│   ├── codex.mjs
│   ├── repositories.mjs
│   └── sessions.mjs
├── test/
│   ├── bot.test.mjs
│   ├── repositories.test.mjs
│   └── teams.test.mjs
├── package-lock.json
└── package.json
```

Teams 연결은 `@microsoft/teams.apps` 2.0.14를 사용한다. single-tenant, 사용자·팀 allowlist, DM과 명시적 bot mention, 중복 이벤트 제거, 처리 중 3건 상한을 적용한다. webhook에는 먼저 typing을 반환하고 답변은 proactive message로 전송한다.

## 로컬 실행

Node.js 22.13 이상과 로그인된 Codex CLI가 필요하다. 아래 REST 실행은 localhost 개발용이다.

```bash
npm ci
codex login status
cp config/projects.example.json config/projects.json
# config/projects.json의 Git URL과 branch 수정
npm start
```

서버는 `127.0.0.1:5050`에만 바인딩된다.
`PROJECTS_FILE` 기본값은 `config/projects.json`, `DATA_DIR` 기본값은 `data`다.
실제 프로젝트 설정은 Git에 포함되지 않는다.

```bash
curl http://127.0.0.1:5050/health
curl -X POST http://127.0.0.1:5050/api/chat \
  -H 'content-type: application/json' \
  -d '{"service":"orders","env":"dev","conversationId":"local-test","message":"이 정책의 근거를 알려줘"}'
```

`service`, `env`, 저장소 이름은 소문자 영문·숫자와 `._-`만 사용한다.
첫 질문에서 `data/scopes/<scope-hash>` 아래 정책·코드 저장소를 clone한다.
이후 질문은 `fetch`와 `pull --ff-only`가 모두 성공한 commit basis로만 답한다.
계정 목록·대화별 고정 계정·세션 매핑·질문·답변·실행 상태는 `data/sessions.sqlite`에 저장된다. 기존 `sessions.json`과 개발용 SQLite v2는 가져오지 않는다. Teams 전달 상태는 아직 저장하지 않는다. OpenAI API key는 만들지 않으며 기존 Codex CLI 로그인을 재사용한다.

Teams 프로세스는 `.env.example`의 Teams 자격 증명, 고정 `service/env`, allowlist, 개인 홈과 다른 절대 경로의 `POLICY_BOT_CODEX_HOME`을 요구한다. `POLICY_BOT_CODEX_ACCOUNT_ID`가 신규 대화의 기본 계정을 정한다. runtime wrapper는 `codex exec --ignore-user-config`와 file credential store를 강제한다. 시작 전에 기본 계정과 기존 대화에 연결된 실행 가능한 계정의 로그인 상태·sandbox를 검사한다. 실패하면 listener를 열지 않는다.

전용 로그인은 아직 자동화되지 않았다. 최초 한 번 수동으로 준비한다.

```bash
codex_root=/absolute/path/to/policy-bot-codex-home
mkdir -p "$codex_root"
chmod 700 "$codex_root"
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login status
```

추가 계정은 별도 홈에 로그인한 뒤 기본 계정 ID를 바꾸고 재시작한다. ID는 소문자 영문·숫자로 시작하고 `._-`를 포함해 64자까지다.

```bash
account_id=account-b
account_home="$codex_root/policy-bot-account-homes/$account_id"
mkdir -p "$account_home"
chmod 700 "$account_home"
env HOME="$account_home" CODEX_HOME="$account_home" CODEX_SQLITE_HOME="$account_home" codex --config 'cli_auth_credentials_store="file"' login
# .env의 POLICY_BOT_CODEX_ACCOUNT_ID=account-b 설정 후 재시작
```

기본 계정 변경은 신규 대화에만 적용된다. 기존 대화는 SQLite에 저장된 계정과 그 계정의 thread를 계속 사용하며, 인증 실패 시 다른 계정으로 자동 전환하지 않는다.

```bash
cp .env.example .env
# secret, allowlist, 전용 POLICY_BOT_CODEX_HOME 설정
npm run start:teams
```

`SIGTERM`·`SIGINT`를 받으면 health가 503으로 바뀌고 새 질문을 중단한다. 진행 중 Git·Codex 작업을 abort한 뒤 Teams listener와 백그라운드 작업을 종료한다.

## 배포 상태

현재 배포 금지다. macOS에서는 실제 Codex sandbox preflight가 통과했지만 Docker/Linux의 bubblewrap·user namespace 동작과 image build를 검증하지 못했다. private Git 인증과 Codex 로그인 자동 bootstrap은 완료되지 않았다. 실제 private 저장소, Codex, Teams 요청 서명·응답을 잇는 E2E는 실행하지 않았다.

`compose.yml`은 비-root, read-only root filesystem, capability 제거, 별도 data·Codex volume, localhost port, health check, 130초 종료 유예를 정의한다. 현재는 다음 정적 검증까지만 허용한다.

```bash
docker compose config
```

## 검증

```bash
npm test
```

2026-07-31 기준 40개 테스트가 통과한다.

## 문서

- [아키텍처](docs/architecture.md)
- [구현 계획](docs/implementation-plan.md)
- [다계정과 대화 저장 플로우](docs/multi-account-conversation-storage.md)
- [운영 기준](docs/operations.md)

## 기존 시스템과의 경계

| 기능 | 소유 서비스 |
| --- | --- |
| 정책 검토·편집·승인·Push | `codex-error-analyzer` |
| 정책·코드 기반 질의응답 | `policy-bot` |
| 원격 Git | 두 서비스가 공유하는 단일 원본 |
| 로컬 clone·세션·자격 증명 | 서비스별로 분리 |

기존 `codex-error-analyzer`의 `src/planning/repository-service.mjs`는 앱 전용 clone 패턴, `src/integrations/codex.mjs`는 Codex 실행·환경 격리·관측성의 참고 구현이다. 코드를 패키지처럼 직접 import하지 않는다.

## 외부 근거

- [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk.md): 서버에서 thread 시작·연속 실행·thread ID 재개 지원
- [Codex MCP server](https://learn.chatgpt.com/docs/mcp-server.md): Agents SDK가 필요한 복합 오케스트레이션 대안. 첫 버전에는 사용하지 않는다.
