# Policy Bot

> 이 브랜치는 Codex SDK 구현인 `codex/codex-sdk`다. Claude 구현은 `main`에 있으며 두 장기 브랜치는 서로 merge하지 않는다.

갱신일: 2026-08-16
상태: 프로젝트별 Teams 봇·관리자 설정 구현 완료, 운영 검증 전이라 배포 금지

## 목적

승인된 정책과 현재 backend·frontend 코드를 읽어 Teams 질문에 답하는 독립 서비스다. 정책 검토·수정·Push는 기존 `codex-error-analyzer`가 계속 소유한다.

## 결정

- 포크의 `main`은 Claude 템플릿, `codex/codex-sdk`는 `main`에서 분기한 Codex 구현이다. 기존 Codex 세부 이력은 `archive/codex-history`에 보존하며 공통 수정은 검토 후 필요한 커밋만 수동 반영한다.
- 정책·backend·frontend 원격 Git을 앱 전용 clone으로 관리한다. 다른 서비스의 working tree나 데이터 디렉터리를 공유하지 않는다.
- Codex SDK thread ID를 대화별로 저장하고 다음 질문에서 재개한다. 프로세스가 계속 살아 있어야 하는 구조로 만들지 않는다.
- Codex는 clone을 읽기만 한다. 정책 변경, commit, push, 코드 수정은 지원하지 않는다.
- 저장소 commit이 하나라도 바뀌면 기존 thread를 폐기하고 새 thread를 시작한다.
- 회사 공통 프로세스 안에서 프로젝트마다 Teams 앱·Git source·읽기 가이드를 분리한다.
- 운영 설정과 secret은 `DATA_DIR/settings.json`, 대화와 실행 상태는 SQLite에 따로 저장한다.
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
│   ├── project-settings.md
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
│   ├── settings.mjs
│   └── sessions.mjs
├── test/
│   ├── admin.test.mjs
│   ├── bot.test.mjs
│   ├── repositories.test.mjs
│   └── teams.test.mjs
├── package-lock.json
└── package.json
```

Teams 연결은 `@microsoft/teams.apps` 2.0.14를 사용한다. 활성 프로젝트마다 별도 Teams 앱 자격 증명과 `/api/messages/<project-name>` endpoint를 만들고 HTTP adapter 하나를 공유한다. 모든 프로젝트는 회사 공통 공개 endpoint 도메인과 ingress 터널 하나를 사용한다. 각 봇은 single-tenant, 조직 전체 사용자, DM과 명시적 bot mention, 영속 중복 제거, 프로젝트별 5개 병렬·50개 대기 batch를 적용한다. webhook에는 먼저 작업 시작 메시지를 보내고, 완료 후 같은 메시지를 수정한다.

## Teams 실행과 최초 설정

Node.js 22.13 이상과 Bot 전용 Codex CLI 홈이 필요하다.

```bash
npm ci
cp .env.example .env
# .env의 POLICY_BOT_CODEX_HOME을 개인 Codex 홈과 다른 절대 경로로 수정
npm run start:teams
```

설정이 없으면 Teams listener는 setup mode로 시작하고 `/health`가 `{ "ok": true, "configured": false }`를 반환한다. `http://127.0.0.1:5051/admin`에서 다음 순서로 설정한다.

1. 회사 공통 공개 endpoint 도메인과 터널 토큰을 저장한다(터널 서비스가 요구할 때만).
2. Codex 계정에서 새 ID로 device login을 완료한다.
3. URL-safe 프로젝트명과 이 봇 전용 Codex 계정을 선택하고 Teams Application(client) ID·client secret 값·Tenant ID를 입력한다.
4. 정책·backend·frontend Git source를 필요한 개수만큼 추가한다.
5. 각 source의 `Git 확인`을 눌러 tracked 파일·폴더를 다중 선택하고 읽는 조건·메모를 적는다.
6. 프로젝트를 저장하고, 재시작이 표시되는 Teams 연결 변경만 반영한 뒤 표시된 endpoint를 해당 Teams 앱에 등록한다.

프로젝트명은 소문자 영문·숫자·하이픈만 허용하며 그대로 `/api/messages/<프로젝트명>`에 연결된다. 생성 후에는 바꿀 수 없다. 활성 프로젝트는 Teams 자격 증명 세 값, 이름이 `policy`이고 역할이 `policy`인 source, 코드 source 하나 이상이 필요하다. 프로젝트명, Teams app ID, endpoint와 활성 `service/env` scope는 중복될 수 없다. 기존 프로젝트의 Git source·scope·읽기 가이드·Codex 계정과 공통 네트워크 값은 관리자 저장 즉시 다음 질문부터 적용된다. Teams 자격 증명·Tenant·endpoint, 프로젝트 활성화/비활성화, 프로젝트 추가/삭제는 Teams SDK route 수명 때문에 재시작이 필요하다. 봇 지침과 `--help` 문구도 다음 질문부터 즉시 적용된다.

설정과 secret은 mode `0600`의 `DATA_DIR/settings.json`에 저장되며 관리자 조회 API는 secret을 반환하지 않는다. 기존 `PROJECTS_FILE`과 Teams 환경변수는 설정 파일이 아직 없을 때만 한 번 가져온다. `config/projects.example.json`은 이 이전 경로와 localhost REST 개발용 예시다.

`PUBLIC_DOMAIN`은 Teams endpoint 표시에 사용한다. `TUNNEL_TOKEN`은 외부 ingress 서비스가 요구할 때만 저장하며, 현재 앱이 터널을 자동 시작하지는 않는다. 기존 환경변수 `NGROK_DOMAIN`·`NGROK_AUTHTOKEN`도 최초 설정 이전에 한해 호환한다. 터널은 외부 프로세스나 별도 컨테이너로 실행해야 한다. 상세 계약은 [프로젝트별 관리자 설정](docs/project-settings.md)을 따른다.

운영실의 `봇 지침` 탭에서 공통·프로젝트별 `--help`, AI 추가 지침, 명령 조합별 최종 프롬프트를 수정·미리보기할 수 있다. 서버의 보안·읽기 전용·JSON 응답 규칙은 고정된다. 대화 기록은 운영실 하단 목록 또는 `/admin/conversations` 전용 화면에서 프로젝트별로 필터링해 Teams 질문·실제 Codex 프롬프트·최종 답변과 처리·전달 상태를 확인한다.

Teams 질문은 기본적으로 정책서만 참조한다. 질문 앞에 `-f`를 붙이면 정책서와 모든 frontend source를, `-b`를 붙이면 정책서와 모든 backend source를 참조한다. `-f -b`와 `-b -f`는 같은 범위다. `-c <40/64자리 SHA>`는 정책 저장소의 특정 커밋을 기준으로 검토하며, 질문을 생략하면 변경 요약으로 처리한다. `-c`는 `-f`·`-b`와 조합할 수 있다. `--help`는 Codex를 실행하지 않고 사용법을 즉시 반환한다. 예약어는 Teams에서만 적용하며, 플래그를 뺀 질문 본문과 실제 전체 Codex prompt는 대화 기록에 따로 저장한다.

관리자 토큰은 선택 사항이다. 비워두면 허용된 Host의 누구나 프로젝트·계정·대화 원문을 관리할 수 있다. 기본은 loopback만 허용한다. 내부망에 공개할 때는 `POLICY_BOT_ADMIN_HOST=0.0.0.0`, `POLICY_BOT_ADMIN_ALLOWED_HOSTS`, Compose의 `POLICY_BOT_ADMIN_BIND_ADDRESS`를 명시한다. 인증이 필요하면 32바이트 이상 token을 설정한다.

```bash
openssl rand -hex 32
# 출력값을 POLICY_BOT_ADMIN_TOKEN에 저장
```

최초 기본 Codex 계정 bootstrap은 아직 수동이다.

```bash
codex_root=/absolute/path/to/policy-bot-codex-home
mkdir -p "$codex_root"
chmod 700 "$codex_root"
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login status
```

`POLICY_BOT_CODEX_ACCOUNT_ID`는 새 SQLite의 최초 기본 계정만 정하며 localhost REST와 기존 설정 이전에 사용한다. Teams 봇은 관리자 화면에서 프로젝트에 선택한 계정만 사용하고 다른 계정으로 자동 전환하지 않는다. 프로젝트 계정 변경 후 기존 Teams 대화는 계정 불일치로 실패하므로 새 대화를 시작한다.

프로젝트가 유휴 상태일 때 첫 질문에서 `data/scopes/<scope-hash>` 아래 source를 한 번 동기화해 batch commit을 고정한다. 같은 batch의 최대 5개 Codex turn은 이 commit을 함께 읽고, 다음 batch가 시작될 때만 다시 `fetch`와 원격 추적 ref의 `merge --ff-only`를 수행한다. scope hash에는 source URL·branch identity도 포함되므로 관리자에서 Git source를 바꾸면 새 scope를 자동 사용한다. 선택 경로는 Codex 탐색 우선순위이지 접근 제한은 아니다. Codex는 해당 프로젝트의 clone 전체를 읽을 수 있다. 선택 경로·읽기 가이드 경로·조건·메모가 바뀌면 context hash가 바뀌어 새 thread를 시작하며, 봇 지침 문구 변경은 다음 turn prompt에만 반영한다.

계정·대화·질문·실제 Codex 프롬프트·답변·근거·실행·Teams 전달 상태는 SQLite schema v8의 `data/sessions.sqlite`에 저장된다. 실행은 `queued → processing → succeeded/failed`로 기록하며 재시작으로 회수된 작업은 `interrupted`로 남긴다. Teams event에는 작업 시작 메시지 activity ID도 저장한다. Teams event key에는 프로젝트명, tenant, conversation, activity ID가 포함되며 이전 key도 중복 판정에 사용한다. Teams 전송 성공 후 상태 저장 전에 중단되면 `pending`이 남고 자동 재전송하지 않는다.

`SIGTERM`·`SIGINT`를 받으면 health가 503으로 바뀌고 새 질문을 중단한다. 진행 중 Git·Codex·device login 작업을 abort한 뒤 Teams와 관리자 listener를 종료한다.

## localhost REST 개발 실행

```bash
cp config/projects.example.json config/projects.json
# Git URL과 branch 수정
npm start
```

REST 서버는 `127.0.0.1:5050`에만 바인딩된다. 이 경로는 관리자 `settings.json`이 아니라 `PROJECTS_FILE`을 읽는다.

```bash
curl http://127.0.0.1:5050/health
curl -X POST http://127.0.0.1:5050/api/chat \
  -H 'content-type: application/json' \
  -d '{"service":"orders","env":"dev","conversationId":"local-test","message":"이 정책의 근거를 알려줘"}'
```

## 배포 상태

현재 배포 금지다. macOS에서는 실제 Codex sandbox preflight가 통과했지만 Docker/Linux의 bubblewrap·user namespace 동작과 image build를 검증하지 못했다. Git 토큰 인증은 구현했지만 실제 private 저장소 E2E와 Codex 로그인 자동 bootstrap은 완료되지 않았다. 실제 private 저장소, Codex, Teams 요청 서명·응답을 잇는 E2E는 실행하지 않았다.

`compose.yml`은 비-root, read-only root filesystem, capability 제거, 별도 data·Codex volume, localhost port, health check, 130초 종료 유예를 정의한다. 현재는 다음 정적 검증까지만 허용한다.

```bash
docker compose config
```

## 검증

```bash
npm test
```

2026-08-16 기준 67개 테스트가 통과한다.

## 문서

- [아키텍처](docs/architecture.md)
- [프로젝트별 관리자 설정](docs/project-settings.md)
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
