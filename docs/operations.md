# Policy Bot 운영 기준

작성일: 2026-07-31
관련 문서: [아키텍처](architecture.md), [구현 계획](implementation-plan.md), [다계정과 대화 저장 플로우](multi-account-conversation-storage.md)

## 설정 계약

설정은 공개 프로젝트 매핑과 secret을 분리한다.

프로젝트 설정에 둘 값:

- `service`, `env`
- policy 저장소 URL, branch
- backend·frontend 저장소 이름, URL, branch

형식은 [`config/projects.example.json`](../config/projects.example.json)을 따른다.
실제 `config/projects.json`은 Git에서 제외한다. `service`, `env`, 저장소 이름은 소문자 영문·숫자와 `._-`만 허용한다.

환경 변수나 secret store에 둘 값:

- Git credential
- Teams app ID, tenant ID, client secret
- Teams 고정 `service/env`, 허용 사용자·팀 ID
- 개인 홈과 다른 절대 경로의 `POLICY_BOT_CODEX_HOME`
- 새 SQLite의 최초 기본 계정 `POLICY_BOT_CODEX_ACCOUNT_ID`
- 관리자 listener의 `POLICY_BOT_ADMIN_HOST`, `POLICY_BOT_ADMIN_PORT`
- 32바이트 이상 관리자 secret `POLICY_BOT_ADMIN_TOKEN`

Git URL에 credential을 포함하지 않는다. 운영 원격은 HTTPS 또는 SSH를 사용한다. 임의 Git remote helper protocol은 거부하며, `file:`과 절대 경로는 로컬 테스트에만 사용한다. `.env`와 실제 프로젝트 설정은 commit하지 않는다.

현재 REST 로컬 실행은 기존 Codex CLI ChatGPT 로그인을 사용한다. Bot의 `.env`에 OpenAI API key를 만들지 않는다. Teams 실행은 보호된 전용 `CODEX_HOME` root를 요구하고 개인 Codex 홈을 거부한다. runtime wrapper는 `codex exec --ignore-user-config`와 file credential store를 강제하고, 대화에 고정된 계정의 `HOME/CODEX_HOME/CODEX_SQLITE_HOME`만 사용한다.

최초 기본 계정 로그인은 현재 수동 절차다.

```bash
codex_root=/absolute/path/to/policy-bot-codex-home
mkdir -p "$codex_root"
chmod 700 "$codex_root"
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login status
```

`POLICY_BOT_CODEX_ACCOUNT_ID`는 `sessions.sqlite` 생성 시에만 사용한다. 이후 기본 계정은 관리자 웹에서 바꾸며 재시작 후에도 SQLite 값이 유지된다. 기존 대화는 원래 계정을 유지한다.

최초 기본 계정 bootstrap은 아직 수동이다. 추가 계정은 관리자 웹의 device login을 사용한다. 기존 ID 재로그인은 다른 ChatGPT 계정으로 교체될 위험이 있어 막으며 새 ID를 사용한다.

## 관리자 웹

관리자 token을 생성해 secret store 또는 `.env`에 넣고 프로세스를 시작한다.

```bash
openssl rand -hex 32
# POLICY_BOT_ADMIN_TOKEN=<출력값>
```

토큰이 없으면 관리자 listener를 시작하지 않는다. 로컬은 `http://127.0.0.1:5051/admin`을 연다. Compose는 container에서 `0.0.0.0:5051`로 듣지만 host의 `127.0.0.1`에만 publish한다. 관리자 API는 loopback Host, bearer token, mutation header와 same-origin을 모두 검사한다. 토큰은 URL·SQLite·브라우저 저장소에 남지 않는다. 기본 계정 지정과 `draining` 계정의 배정 재개 직전에 로그인·sandbox를 다시 검사하며 실패하면 상태를 바꾸지 않는다.

관리자 토큰 하나가 다음 권한을 모두 가진다.

- 추가 계정 device login
- `ready/draining`과 기본 계정 변경
- Teams conversation ID, 질문·답변 원문 조회

운영 공유 전 SSO와 관리·열람 역할을 분리한다.

## 시작 절차

1. 설정 schema와 중복 `service/env`를 검증한다.
2. 데이터 디렉터리와 세션 파일을 열어 기본 계정과 기존 계정 고정을 읽는다.
3. 저장된 기본 계정과 기존 대화에 연결된 실행 가능한 계정의 로그인·sandbox를 검증한다.
4. 관리자 token이 있으면 관리자 listener를 시작한다.
5. Teams HTTP listener를 시작한다.

초기 clone은 첫 질문에서 수행된다. private Git credential과 전용 Codex 로그인 자동 bootstrap은 아직 없으며 실제 private 저장소 E2E도 실행하지 않았다.

## Git 갱신 규칙

- 최초 생성은 빈 임시 경로에 clone한 뒤 최종 경로로 rename한다.
- 기존 clone은 worktree root, Git common directory, remote, branch가 설정값과 같은지 먼저 확인한다.
- scope에 설정되지 않은 파일이나 잔존 저장소가 있으면 답하지 않는다.
- `fetch` 후 `pull --ff-only`만 허용한다.
- dirty checkout, rebase, merge, reset, 자동 충돌 해결은 금지한다.
- 일부 저장소만 갱신된 경우 해당 scope를 실패 상태로 두고 답변하지 않는다.
- 성공한 전체 HEAD 묶음만 질문 basis로 사용한다.

정책 앱과 봇이 같은 로컬 clone을 공유하지 않는다. 원격 Git만 공통 원본이다.

## 세션 운영

- 계정 ID·상태·기본값, 대화별 고정 계정, 세션 매핑과 질문·답변·실행 상태는 로컬 persistent volume의 `sessions.sqlite`에 transaction으로 저장한다. 인증정보는 계정 홈에만 둔다. WAL, foreign key 검사, 잠금 대기를 활성화한다.
- 실행 중인 DB 파일 하나만 복사하지 않는다. 프로세스를 멈추거나 SQLite가 보장하는 백업 절차를 사용한다.
- schema v4는 v3의 기존 row를 검증한 뒤 `teams_events`만 transaction으로 추가한다. 배포 전 프로세스를 멈추거나 SQLite가 보장하는 방식으로 DB·WAL을 안전하게 백업한다. v1·v2는 계속 거부하고 기존 `sessions.json`은 무시한다.
- v4 DB는 v3 바이너리로 rollback할 수 없다. 코드 rollback은 이관 전 백업을 복원할 때만 수행한다.
- 현재 자동 만료·사용자 삭제 기능이 없다. Teams 운영 전 대화·turn·Codex thread·백업의 보관 기간과 삭제 범위를 정하고 함께 구현한다. Git clone은 삭제 대상이 아니다.
- 세션 저장소 손상 시 자동 초기화하지 않는다. 원본을 보존하고 서비스 준비 상태를 실패로 표시한다.

단일 프로세스가 한계인 증거가 생기기 전에는 Redis를 추가하지 않는다.

## 제한 기본값

| 항목 | 기본값 | 변경 조건 |
| --- | ---: | --- |
| 질문 길이 | 8 KiB | 실제 정상 질문이 반복 거부될 때 |
| Codex turn timeout | 120초 | 저장소 규모별 측정 후 |
| scope별 Codex 실행 | 1개 | immutable checkout이 필요해질 때 재설계 |
| Teams 처리 중 요청 | 프로세스당 3개 | 부하 측정 후 |
| Teams 중복 event hot cache | 10분, 최대 1,000개 | 영속 claim이 기준이며 재전송 패턴 측정 후 조정 |
| 세션 만료 | 미구현 | Teams 운영 전 보관 정책 결정 |

물리 호스트와 API 한도에 따라 동시 실행 수는 조정 가능하게 둔다.

## 로그

기록:

- timestamp, request ID
- `service/env`
- 해시한 conversation ID
- 저장소 commit basis
- start/resume/rotate 여부
- 실행 시간, 상태, 안전한 오류 분류
- 가능하면 Codex usage 요약

미기록:

- 질문·답변 본문
- 사용자 표시 이름과 이메일
- token, credential, Git URL
- Codex 원시 stderr

## 장애 대응

| 증상 | 조치 |
| --- | --- |
| Git 인증 실패 | credential helper를 수정하고 수동 sync 확인 |
| fast-forward 불가 | 원격 branch와 설정을 확인; reset 금지 |
| 고정 계정 인증 실패 | 기존 대화는 실패 유지; 같은 ID 재로그인·계정 재배정 구현 전 수동 인증 교체 금지 |
| 추가 계정 로그인 실패 | 같은 미사용 ID로 재시도; 기존 고정 계정은 새 ID로 연결 |
| rate limit | 전체 동시 실행 수를 낮추고 재시도 간격 적용 |
| thread 재개 실패 | 해당 대화만 새 thread로 교체 |
| sessions.sqlite 손상 | 서비스 중지, DB와 WAL 파일 보존, 마지막 정상 백업 또는 수동 복구 |
| Teams 중복 이벤트 | SHA-256 event key의 SQLite claim 확인; 메모리 cache만으로 판정하지 않음 |
| 전달 상태가 `pending`에 머묾 | 자동 재전송 금지; Teams 전달 여부를 확인하고 후속 수동 resend 기능 전까지 상태 보존 |
| 전달 상태가 `delivery_failed` | 답변 기록을 보존하고 Teams 장애 확인; 자동 retry 없음 |
| sandbox preflight 실패 | listener를 열지 말고 Docker user namespace·bubblewrap·permission profile 확인 |

## 종료 절차

`SIGTERM`·`SIGINT` 수신 시 health는 503을 반환하고 새 질문을 받지 않는다. 진행 중 Git 자식 프로세스, Codex turn, device login을 abort하고 Teams·관리자 listener를 닫은 뒤 백그라운드 작업 종료를 기다린다. Compose 종료 유예는 130초다.

## 배포와 롤백

- 현재 배포 금지다. Docker/Linux의 bubblewrap·user namespace 동작과 image build가 검증되지 않았다.
- 앱 image와 dependency lockfile을 함께 버전 관리한다.
- 배포 전 테스트, image build, read-only sandbox 확인과 SQLite 안전 백업을 실행한다.
- v4 이관 후 v3 image만 되돌리지 않는다. 필요하면 서비스를 멈추고 이관 전 DB 백업과 v3 image를 함께 복원한다. clone volume은 삭제하지 않는다.

## 미확정 사항

- private Git credential과 전용 Codex 로그인 자동 bootstrap
- 실제 private 저장소·Codex·Teams 요청 서명·응답 E2E
- Docker image build와 Linux container sandbox preflight
- 실제 운영 세션 만료와 동시 실행 수는 부하 측정이 필요하다.
- 질문·답변은 SQLite에 저장된다. 실제 Teams 운영 전 보관 기간, 접근 권한, 개인정보 처리를 확정해야 한다.
- 관리자 token은 임시 단일 역할이다. 운영 공유 전 SSO와 관리·원문 열람 권한을 분리해야 한다.
- Teams 전달 자동 retry와 관리자 수동 resend는 후속 범위다.
- 정책 Push 직후 알림이나 선제 동기화는 Q&A 안정화 후 필요성을 판단한다.
