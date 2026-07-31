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
├── public/
│   ├── admin.html
│   ├── admin.css
│   └── admin.js
├── src/
│   ├── accounts.mjs
│   ├── admin.mjs
│   ├── device-login.mjs
│   ├── server.mjs
│   ├── teams.mjs
│   ├── codex.mjs
│   ├── repositories.mjs
│   └── sessions.mjs
├── test/
│   ├── admin.test.mjs
│   ├── bot.test.mjs
│   ├── repositories.test.mjs
│   └── teams.test.mjs
├── package-lock.json
└── package.json
```

Teams 연결은 `@microsoft/teams.apps` 2.0.14를 사용한다. single-tenant, 사용자·팀 allowlist, DM과 명시적 bot mention, 영속 중복 제거, 처리 중 3건 상한을 적용한다. webhook에는 먼저 typing을 반환하고 답변은 proactive message로 전송한다.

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
계정 목록·대화별 고정 계정·세션 매핑·질문·답변·실행 상태와 Teams event·전달 상태는 SQLite schema v4의 `data/sessions.sqlite`에 저장된다. v3는 `teams_events`를 추가하는 방식으로 v4로 이관하고 v1·v2는 계속 거부한다. 배포 전에 안전하게 백업해야 하며 v4 DB는 v3 바이너리로 rollback할 수 없다. 기존 `sessions.json`은 가져오지 않는다. OpenAI API key는 만들지 않으며 기존 Codex CLI 로그인을 재사용한다.

Teams event는 tenant·conversation·activity ID를 SHA-256한 key로 SQLite에 claim한다. 같은 event는 재시작 후에도 Codex와 turn을 다시 만들지 않는다. 메모리의 10분·1,000건 dedupe는 hot cache일 뿐 영속 claim이 기준이다. 전달 상태 `pending`, `delivered`, `delivery_failed`는 관리자 웹에 표시한다.

Teams API는 exact-once 전송을 보장하지 않는다. 전송 성공 후 상태 저장 전에 중단되면 `pending`이 남으며 자동 재전송하지 않는다. 자동 retry와 수동 resend는 후속 범위다.

Teams 프로세스는 `.env.example`의 Teams 자격 증명, 고정 `service/env`, allowlist, 개인 홈과 다른 절대 경로의 `POLICY_BOT_CODEX_HOME`을 요구한다. `POLICY_BOT_CODEX_ACCOUNT_ID`는 새 `sessions.sqlite`의 최초 기본 계정만 정한다. 이후 기본값은 관리자 웹에서 바꾸고 SQLite에 유지한다. runtime wrapper는 `codex exec --ignore-user-config`와 file credential store를 강제한다. 시작 전에 저장된 기본 계정과 기존 대화에 연결된 실행 가능한 계정의 로그인 상태·sandbox를 검사한다. 실패하면 listener를 열지 않는다.

최초 기본 계정 로그인 bootstrap은 아직 자동화되지 않았다. 최초 한 번 수동으로 준비한다.

```bash
codex_root=/absolute/path/to/policy-bot-codex-home
mkdir -p "$codex_root"
chmod 700 "$codex_root"
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login status
```

최초 기본 계정은 위 수동 절차가 필요하다. 이후 `.env`에 32바이트 이상의 `POLICY_BOT_ADMIN_TOKEN`을 설정하면 `http://127.0.0.1:5051/admin`에서 추가 계정 device login, 기본 계정·배정 상태 변경, 대화 원문 조회를 할 수 있다.

```bash
openssl rand -hex 32
# 출력값을 .env의 POLICY_BOT_ADMIN_TOKEN에 저장 후 시작
```

관리자 토큰 보유자는 모든 질문·답변 원문, Teams 전달 상태와 계정 제어 권한을 가진다. 토큰은 URL·SQLite·브라우저 저장소에 넣지 않는다. 기본 지정과 배정 재개 전 로그인·sandbox를 다시 검사한다. 계정 ID는 소문자 영문·숫자로 시작하고 `._-`를 포함해 64자까지다. 기존 계정의 같은 ID 재로그인은 다른 ChatGPT 계정으로 바뀌는 위험 때문에 막는다. 다시 연결할 때는 새 ID를 사용한다.

기본 계정 변경은 신규 대화에만 적용된다. 기존 대화는 SQLite에 저장된 계정과 그 계정의 thread를 계속 사용하며, 인증 실패 시 다른 계정으로 자동 전환하지 않는다.

```bash
cp .env.example .env
# secret, allowlist, 전용 POLICY_BOT_CODEX_HOME 설정
npm run start:teams
```

`SIGTERM`·`SIGINT`를 받으면 health가 503으로 바뀌고 새 질문을 중단한다. 진행 중 Git·Codex·device login 작업을 abort한 뒤 Teams와 관리자 listener를 종료한다.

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

2026-07-31 기준 52개 테스트가 통과한다.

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
- [Codex app-server](https://learn.chatgpt.com/docs/app-server.md): 웹 device-code 로그인과 계정 상태 확인에 구조화 RPC 사용
- [Codex MCP server](https://learn.chatgpt.com/docs/mcp-server.md): Agents SDK가 필요한 복합 오케스트레이션 대안. 첫 버전에는 사용하지 않는다.
