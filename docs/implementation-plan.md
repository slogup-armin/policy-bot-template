# Policy Bot 구현 계획

작성일: 2026-07-31
관련 문서: [아키텍처](architecture.md), [운영 기준](operations.md), [다계정과 대화 저장 플로우](multi-account-conversation-storage.md)

## 성공 기준

- Teams의 같은 대화에서 두 번째 질문이 같은 Codex thread를 재개한다.
- 서버를 재시작해도 저장된 thread를 재개한다.
- 정책·backend·frontend commit 중 하나가 바뀌면 새 thread를 시작한다.
- 답변은 사용한 commit과 근거 파일을 표시한다.
- Codex turn은 read-only이고 shell/web network가 비활성화된다.
- Teams 운영 전 Bot 전용 `CODEX_HOME`으로 개인 MCP·session을 격리한다.
- Git 갱신 실패 시 오래된 checkout으로 답하지 않는다.
- 같은 대화의 동시 질문은 순서대로 한 번씩 처리한다.
- 기본 계정이 바뀌어도 기존 대화는 고정 계정과 thread를 유지한다.

## 1단계: 로컬 REST Q&A

상태: 2026-07-30 완료

파일:

- `package.json`
- `src/server.mjs`
- `src/codex.mjs`
- `src/sessions.mjs`
- `test/bot.test.mjs`

범위:

- Node.js ESM과 `@openai/codex-sdk` 사용
- `GET /health`, localhost 전용 `POST /api/chat`
- 새 thread 시작, 기존 thread 재개
- 원자적 JSON 세션 저장
- 질문 크기·timeout·빈 응답 검증
- Codex 호출을 fake로 바꿀 수 있는 단위 경계 한 곳

검증:

- 첫 질문과 후속 질문의 start/resume 호출을 테스트한다.
- 세션 파일 재로드 후 resume되는지 테스트한다.
- 손상된 세션 파일을 자동 덮어쓰지 않는지 테스트한다.

2026-07-30 검증 결과:

- `npm test`: 8개 통과
- 기존 Codex CLI ChatGPT 로그인으로 실제 SDK thread start·프로세스 재시작 후 resume 성공
- 비-Git 상위 작업공간에서 `skipGitRepoCheck` 경로 성공
- localhost 서버 시작과 `GET /health` 200 확인

## 2단계: 저장소 동기화와 basis

상태: 2026-07-30 완료

파일:

- `config/projects.example.json`
- `src/repositories.mjs`
- `test/repositories.test.mjs`
- `src/codex.mjs`
- `src/server.mjs`
- `src/sessions.mjs`

범위:

- `service/env`별 policy와 코드 저장소 정의
- 최초 clone과 이후 `fetch`, `pull --ff-only`
- 저장소 path·Git common directory 분리 검증
- 모든 HEAD로 basis 생성
- basis 변경 시 thread 교체

검증:

- 동일 basis는 thread를 유지한다.
- 저장소 하나의 HEAD만 달라져도 thread를 교체한다.
- dirty checkout, divergent branch, clone 실패를 fail-closed 처리한다.
- Git URL이나 credential이 오류 응답과 로그에 노출되지 않는다.

2026-07-30 검증 결과:

- `npm test`: 17개 통과
- 로컬 bare Git 정책·backend·frontend로 최초 clone, 같은 basis resume, frontend HEAD 변경 rotate 성공
- dirty checkout, divergent branch, 공유 Git common directory, clone 실패에서 Codex 미호출 확인
- 설정에 없는 잔존 저장소를 거부하고, URL query·fragment credential을 설정 단계에서 차단
- clone 실패 오류와 HTTP 응답에 Git URL 식별자가 노출되지 않음을 확인

## 3단계: Teams 연결

상태: 2026-07-30 구현 완료, 실제 Teams E2E 미실행

파일:

- `src/teams.mjs`
- `test/teams.test.mjs`

범위:

- single-tenant webhook 인증
- 1:1 DM과 명시적 `@mention`만 처리
- 사용자·팀 allowlist 필수
- Teams `conversationId`를 세션 키로 사용
- 동일 대화 직렬화와 전체 Codex 동시 실행 제한
- 중복 event 제거, 처리 중 3건 상한
- typing, proactive 성공 응답, 안전한 오류 응답

검증:

- 다른 tenant, 서명 실패, 빈 메시지, 과대 메시지를 거부한다.
- 중복 webhook이 답변을 두 번 만들지 않는다.
- 질문과 내부 오류가 로그나 사용자 응답에 노출되지 않는다.

2026-07-31 검증 결과:

- Teams 단위 테스트에서 tenant·allowlist·mention·중복·상한·오류 은닉을 확인했다.
- 실제 Teams app 등록, 서명된 webhook 인증, proactive 전송 E2E는 실행하지 않았다.

## 4단계: 컨테이너 운영

상태: 2026-07-31 코드 구현 완료, Docker/Linux 검증 전이라 배포 금지

파일:

- `Dockerfile`
- `compose.yml`
- `.env.example`

범위:

- 비-root 사용자
- clone·세션용 persistent volume
- 작업공간과 runtime secret 분리
- health check와 graceful shutdown
- dependency lockfile과 고정 image tag
- 시작 전 Codex sandbox fail-closed preflight
- 시작 전 계정별 Codex 로그인 상태 확인
- `--ignore-user-config` runtime wrapper와 전용 `CODEX_HOME` 인증·thread 재사용
- SIGTERM·SIGINT에서 새 요청 거부와 Git·Codex abort

검증:

- 컨테이너 재생성 후 session과 clone을 재사용한다.
- Codex turn에서 파일 쓰기와 network 접근이 차단된다.
- SIGTERM 중 새 질문을 거부하고 진행 중 요청을 제한 시간 안에 종료한다.

2026-07-31 검증 결과:

- `npm test`: 전체 32개 통과
- `docker compose config` 통과
- host Teams health 200, draining health 503 확인
- macOS의 실제 Codex sandbox preflight에서 workspace 읽기만 허용하고 workspace 쓰기, 전용 Codex 홈·외부 읽기를 차단함을 확인
- Docker image pull 단계가 완료되지 않아 image build와 Linux container preflight를 실행하지 못함
- bubblewrap·user namespace와 Compose 보안 옵션의 호환성 미검증

## 5단계: 다계정과 대화 저장

상태: 2026-07-31 관리자 웹 MVP까지 완료

상세 흐름: [다계정과 대화 저장 플로우](multi-account-conversation-storage.md)

구현 순서:

1. 세션 매핑을 신규 SQLite 저장소로 교체 — 완료, `sessions.json` 가져오기 없음
2. 계정별 `CODEX_HOME`과 신규 대화의 계정 고정 — 완료, SQLite 기본 계정 유지
3. 질문·답변·실행 상태와 Teams 전달 상태 저장 — 완료
4. device login·계정 상태/기본값 변경과 대화 조회 관리자 웹 — 완료
5. Teams event 영속 claim과 재시작 중복 방지 — 완료

SQLite는 단일 Bot 프로세스에서 사용한다. 여러 호스트나 replica가 동시에 쓰거나 고가용성이 필요해질 때 PostgreSQL로 이전한다. MongoDB와 별도 검색 저장소는 추가하지 않는다.

2026-07-31 5차 검증 결과:

- `npm test`: 전체 52개 통과
- 기본 계정 A→B 변경 후 기존 대화는 A thread 재개, 신규 대화는 B 사용 확인
- 계정별 `HOME/CODEX_HOME/CODEX_SQLITE_HOME`, client cache, 로그인 preflight 확인
- 사용 불가 고정 계정의 자동 failover 금지와 실패 기록 확인
- SQLite 재시작 재개, 성공·timeout·종료 실패 기록, 저장 실패 시 Codex 미호출 확인
- 파일 권한 `0600`, 물리·논리 손상과 미지원 schema의 fail-closed 확인
- Docker와 같은 Node 22.23 계열에서 내장 `node:sqlite` CRUD 확인
- app-server device login 완료·취소·검증 실패와 secret 미노출 확인
- 관리자 token·loopback·same-origin 경계, 계정 변경, 대화 목록·상세 확인
- v3→v4 additive migration, v1·v2 거부와 Teams event 재시작 중복 방지 확인
- 관리자 목록·상세의 `pending/delivered/delivery_failed` 표시 확인

## 이번 범위에서 제외

- 정책 변경·commit·push
- 기존 계정 ID 재로그인, 계정 삭제, 관리자 SSO·역할 분리
- Teams 전달 자동 retry와 관리자 수동 resend
- RAG·vector database
- Agents SDK·multi-agent handoff
- 여러 replica와 Redis
- SQLite 대화 원문 저장은 1~4단계 범위에서 제외하고 5단계에서 구현. Codex SDK thread 기록도 `CODEX_HOME`에 보존된다.
- 변경 알림과 예약 동기화

문서량이나 응답 지연이 실제 한계에 도달했을 때만 검색 인덱스나 요약 계층을 추가한다.

## 구현 전 확인

- [ ] 운영 정책, backend, frontend 원격 Git과 기본 branch
- [ ] `service/env`별 사용자가 열람 가능한 저장소 범위
- [ ] Teams tenant, DM·채널 사용 범위
- [x] 로컬 인증은 기존 Codex CLI ChatGPT 로그인 사용
- [x] 계정별 `CODEX_HOME`, file credential, MCP 비활성화, 시작 시 로그인 상태 확인
- [ ] 대화 보관 기간과 계정별 사용량 한도
- [ ] 배포 호스트의 Docker, Git credential helper, outbound 정책
- [ ] private Git 인증과 전용 Codex 로그인 자동 bootstrap
- [ ] 실제 private 저장소·Codex·Teams 요청 서명·응답 E2E
- [ ] Docker image build와 Linux bubblewrap·user namespace sandbox preflight
