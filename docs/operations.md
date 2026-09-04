# Policy Bot 운영 기준

갱신일: 2026-08-16
관련 문서: [아키텍처](architecture.md), [프로젝트별 관리자 설정](project-settings.md), [구현 계획](implementation-plan.md), [다계정과 대화 저장 플로우](multi-account-conversation-storage.md)

## 설정 계약

프로젝트와 회사 공통 네트워크 값은 관리자 웹에서 입력하고 `DATA_DIR/settings.json`에 저장한다.

- 회사 공통: 공개 endpoint 도메인, 선택적 터널 토큰
- 프로젝트: 이름·활성 상태, Teams app ID·Tenant ID·client secret 값
- source: 이름, `policy/backend/frontend` 역할, Git URL, branch
- 봇 지침: 공통·프로젝트별 `--help`, 선택적 추가 지침, 명령 조합별 최종 프롬프트 미리보기
- 읽기 가이드: source별 파일·폴더 경로, 읽는 조건, 메모

`settings.json`은 mode `0600`이지만 암호화 파일은 아니다. Teams client secret과 선택적 터널 토큰이 있으므로 secret volume에 두고 안전하게 백업한다. 설정 조회는 secret 원문을 반환하지 않는다. 기존 프로젝트의 Git source·scope·읽기 가이드·Codex 계정과 공통 Git/공개 endpoint 값은 저장 즉시 다음 질문부터 hot reload된다. Teams 자격증명·Tenant·endpoint와 프로젝트 추가/삭제·활성화 변경 후에는 프로세스를 재시작한다. `봇 지침`의 공통·프로젝트별 도움말과 선택적 추가 지침은 저장 즉시 다음 질문부터 적용된다.

환경 변수나 외부 secret store에는 다음 값을 둔다.

- Git credential helper 또는 SSH agent 설정
- 개인 홈과 다른 절대 경로의 `POLICY_BOT_CODEX_HOME`
- 로컬 smoke에서만 개인 로그인을 재사용할 때 `POLICY_BOT_ALLOW_PERSONAL_CODEX_HOME_FOR_LOCAL_TEST=true`; 운영에서는 설정하지 않는다.
- 새 SQLite의 최초 기본 계정 `POLICY_BOT_CODEX_ACCOUNT_ID`
- 관리자 listener의 `POLICY_BOT_ADMIN_HOST`, `POLICY_BOT_ADMIN_PORT`, `POLICY_BOT_ADMIN_ALLOWED_HOSTS`
- 선택적인 32바이트 이상 `POLICY_BOT_ADMIN_TOKEN`

Git URL에 credential을 포함하지 않는다. 운영 원격은 HTTPS 또는 SSH를 사용한다. 임의 Git remote helper protocol은 거부하며, `file:`과 절대 경로는 로컬 테스트에만 사용한다. `.env`, `settings.json`, 실제 `config/projects.json`은 commit하지 않는다.

`config/projects.example.json`과 기존 Teams 환경변수는 최초 `settings.json` 생성 시의 이전 호환 또는 localhost REST 개발에만 사용한다. 기존 파일이 생긴 뒤 환경변수 변경으로 운영 설정을 덮어쓰지 않는다.

공개 endpoint 도메인은 화면의 Teams endpoint 계산에 사용한다. 터널 토큰은 저장만 하며 Policy Bot이 ingress를 자동 시작하지 않는다. 외부 터널 서비스·reverse proxy·sidecar를 별도로 운영한다.

현재 REST 로컬 실행은 기존 Codex CLI ChatGPT 로그인을 사용한다. Bot의 `.env`에 OpenAI API key를 만들지 않는다. Teams 실행은 보호된 전용 `CODEX_HOME` root를 요구하고 개인 Codex 홈을 거부한다. runtime wrapper는 `codex exec --ignore-user-config`와 file credential store를 강제하고, 대화에 고정된 계정의 `HOME/CODEX_HOME/CODEX_SQLITE_HOME`만 사용한다.

최초 기본 계정 로그인은 현재 수동 절차다.

```bash
codex_root=/absolute/path/to/policy-bot-codex-home
mkdir -p "$codex_root"
chmod 700 "$codex_root"
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login
env HOME="$codex_root" CODEX_HOME="$codex_root" CODEX_SQLITE_HOME="$codex_root" codex --config 'cli_auth_credentials_store="file"' login status
```

`POLICY_BOT_CODEX_ACCOUNT_ID`는 `sessions.sqlite` 생성과 기존 설정 이전에 사용한다. 이후 기본 계정은 localhost REST용으로 유지한다. Teams 봇은 프로젝트에 선택한 계정만 사용하며 기존 대화는 처음 고정된 계정을 유지한다.

최초 기본 계정 bootstrap은 아직 수동이다. 추가 계정은 관리자 웹의 device login을 사용한다. 기존 ID 재로그인은 다른 ChatGPT 계정으로 교체될 위험이 있어 막으며 새 ID를 사용한다.

## 관리자 웹

관리자 token은 선택 사항이다. 인증이 필요하면 secret store 또는 `.env`에 생성해 넣는다.

```bash
openssl rand -hex 32
# POLICY_BOT_ADMIN_TOKEN=<출력값>
```

관리자 listener는 token 유무와 관계없이 시작한다. 로컬은 `http://127.0.0.1:5051/admin`을 연다. Compose는 container에서 `0.0.0.0:5051`로 듣고 기본적으로 host의 `127.0.0.1`에만 publish한다. 내부망 공개 시 bind address와 허용 Host를 모두 지정한다. token이 없으면 허용 Host의 누구나 전체 권한을 가지므로 신뢰 가능한 관리망에서만 사용한다. mutation header와 same-origin 검사는 항상 적용한다. token은 URL·SQLite·브라우저 저장소에 남기지 않는다.

관리자 접근자는 다음 권한을 모두 가진다.

- 프로젝트·Teams·Git source·읽기 가이드·네트워크 설정
- Git 연결 확인과 tracked 파일·폴더 선택
- 추가 계정 device login
- 프로젝트별 Codex 계정 선택
- `ready/draining`과 기본 계정 변경
- Teams conversation ID, 질문·실제 Codex 프롬프트·답변 원문 조회

기본 계정 지정과 `draining` 계정의 배정 재개 직전에 계정 상태를 다시 검사하며 실패하면 상태를 바꾸지 않는다. 운영 공유 전 SSO와 관리·열람 역할을 분리한다.

## 시작 절차

1. `settings.json`을 읽는다. 파일이 없을 때만 기존 프로젝트 파일과 환경변수를 가져온다.
2. URL-safe 프로젝트명·Teams app ID·endpoint·활성 scope 중복과 필수 Teams·Git 값을 검증한다.
3. 데이터 디렉터리와 세션 파일을 열어 기본 계정과 기존 계정 고정을 읽는다.
4. 관리자 listener를 항상 시작한다.
5. 활성 프로젝트가 있으면 각 프로젝트에 지정된 Codex 계정이 저장되어 있고 `ready`인지 검증한다.
6. 검증에 성공하면 프로젝트별 Teams App route를 등록하고 공유 HTTP listener를 한 번 시작한다. 실패하면 관리자 repair mode와 health 503을 유지한다.

프로젝트가 없으면 setup mode와 health 200으로 관리자 입력을 기다린다. 초기 운영 clone은 첫 질문에서 수행된다. 관리자 `Git 확인`은 그 전에 별도 임시 shallow clone으로 연결과 tracked tree를 검사한다. 공통 Git 토큰은 HTTPS `clone`·`fetch`에만 전달한다. 전용 Codex 로그인 자동 bootstrap과 실제 private 저장소 E2E는 아직 실행하지 않았다.

## Git 갱신 규칙

- 관리자 확인은 checkout 없는 임시 shallow clone에서 일반 tracked 파일과 폴더만 최대 10,000개 열거한다. symlink·submodule은 제외하고 임시 clone은 삭제한다.
- 최초 생성은 빈 임시 경로에 clone한 뒤 최종 경로로 rename한다. 유휴 프로젝트의 첫 질문에서 batch당 한 번만 동기화하고, batch가 끝날 때까지 checkout commit을 고정한다.
- 기존 clone은 worktree root, Git common directory, remote, branch가 설정값과 같은지 먼저 확인한다.
- scope에 설정되지 않은 파일이나 잔존 저장소가 있으면 답하지 않는다.
- `fetch` 후 원격 추적 ref를 `merge --ff-only`한다.
- dirty checkout, rebase, merge, reset, 자동 충돌 해결은 금지한다.
- 일부 저장소만 갱신된 경우 해당 scope를 실패 상태로 두고 답변하지 않는다.
- 선택한 읽기 경로가 실제 source 안에 존재하고 symlink가 아닌지 확인한다.
- 성공한 전체 HEAD 묶음과 읽기 가이드 context hash만 질문 basis로 사용한다.

정책 앱과 봇이 같은 로컬 clone을 공유하지 않는다. 원격 Git만 공통 원본이다.

## 세션 운영

- 계정 ID·상태·기본값, 대화별 고정 계정, 세션 매핑과 Teams 질문·실제 Codex 프롬프트·답변·실행 상태는 로컬 persistent volume의 `sessions.sqlite`에 transaction으로 저장한다. 인증정보는 계정 홈에만 둔다. WAL, foreign key 검사, 잠금 대기를 활성화한다.
- 실행 중인 DB 파일 하나만 복사하지 않는다. 프로세스를 멈추거나 SQLite가 보장하는 백업 절차를 사용한다.
- schema v8은 v3·v4의 기존 row를 검증한 뒤 `teams_events`, 실행 상태, `codex_prompt`, `evidence`, 시작 메시지 activity ID column을 순차 transaction으로 추가한다. 배포 전 프로세스를 멈추거나 SQLite가 보장하는 방식으로 DB·WAL을 안전하게 백업한다. v1·v2는 계속 거부하고 기존 `sessions.json`은 무시한다.
- v8 DB는 v3·v4·v5·v6·v7 바이너리로 rollback할 수 없다. 코드 rollback은 이관 전 백업을 복원할 때만 수행한다.
- 현재 자동 만료·사용자 삭제 기능이 없다. Teams 운영 전 대화·turn·Codex thread·백업의 보관 기간과 삭제 범위를 정하고 함께 구현한다. Git clone은 삭제 대상이 아니다.
- 세션 저장소 손상 시 자동 초기화하지 않는다. 원본을 보존하고 서비스 준비 상태를 실패로 표시한다.

단일 프로세스가 한계인 증거가 생기기 전에는 Redis를 추가하지 않는다.

## 제한 기본값

| 항목 | 기본값 | 변경 조건 |
| --- | ---: | --- |
| 질문 길이 | 8 KiB | 실제 정상 질문이 반복 거부될 때 |
| Codex turn timeout | 1,800초(30분) | 실제 timeout 빈도와 부하 측정 후 |
| 프로젝트별 Codex 실행 | 5개 | 계정·호스트 부하가 확인될 때 조정 |
| 프로젝트별 대기 큐 | 50개 | 혼잡 빈도와 메모리 사용량 확인 후 |
| Teams 중복 event hot cache | 10분, 최대 1,000개 | 영속 claim이 기준이며 재전송 패턴 측정 후 조정 |
| Git 확인 | 동시에 1개, 결과 10,000경로 | 대형 monorepo 요구가 확인될 때 |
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

애플리케이션 로그에 미기록:

- 질문·실제 Codex 프롬프트·답변 본문·근거(SQLite 대화 기록에는 저장)
- 사용자 표시 이름과 이메일
- token, credential, Git URL
- Codex 원시 stderr

## 장애 대응

| 증상 | 조치 |
| --- | --- |
| Git 인증 실패 | credential helper를 수정하고 수동 sync 확인 |
| 관리자 `Git 확인` 502 | URL·branch와 서버 Git/SSH 인증을 확인; URL에 token을 넣지 않음 |
| 관리자 `Git 확인` 409 | 진행 중인 확인이 끝난 뒤 재시도 |
| fast-forward 불가 | 원격 branch와 설정을 확인; reset 금지 |
| 고정 계정 인증 실패 | 기존 대화는 실패 유지; 같은 ID 재로그인·계정 재배정 구현 전 수동 인증 교체 금지 |
| 추가 계정 로그인 실패 | 같은 미사용 ID로 재시도; 기존 고정 계정은 새 ID로 연결 |
| rate limit | 전체 동시 실행 수를 낮추고 재시도 간격 적용 |
| thread 재개 실패 | 해당 대화만 새 thread로 교체 |
| sessions.sqlite 손상 | 서비스 중지, DB와 WAL 파일 보존, 마지막 정상 백업 또는 수동 복구 |
| Teams 중복 이벤트 | SHA-256 event key의 SQLite claim 확인; 메모리 cache만으로 판정하지 않음 |
| 전달 상태가 `pending`에 머묾 | 자동 재전송 금지; Teams 전달 여부를 확인하고 후속 수동 resend 기능 전까지 상태 보존 |
| 전달 상태가 `delivery_failed` | 답변 기록을 보존하고 Teams 장애 확인; 자동 retry 없음 |
| Codex 계정 확인 실패 | listener를 열지 말고 해당 계정의 저장 상태와 프로젝트 배정을 확인 |
| health의 `configured: false` | 관리자 웹에서 프로젝트를 추가·활성화하고 재시작 |
| 설정 후 health 503 | 관리자 repair mode에서 Codex 계정 연결과 프로젝트 배정을 복구 후 재시작 |

## 종료 절차

`SIGTERM`·`SIGINT` 수신 시 health는 503을 반환하고 새 질문을 받지 않는다. 진행 중 Git 자식 프로세스, Codex turn, device login을 abort하고 Teams·관리자 listener를 닫은 뒤 백그라운드 작업 종료를 기다린다. Compose 종료 유예는 130초다.

## 배포와 롤백

- 현재 배포 금지다. Docker/Linux의 bubblewrap·user namespace 동작과 image build가 검증되지 않았다.
- 앱 image와 dependency lockfile을 함께 버전 관리한다.
- 배포 전 테스트, image build, read-only sandbox 확인과 `settings.json`·SQLite 안전 백업을 실행한다.
- v6 이관 후 v3·v4·v5 image만 되돌리지 않는다. 필요하면 서비스를 멈추고 이관 전 DB 백업과 호환 image를 함께 복원한다. clone volume은 삭제하지 않는다.

## 미확정 사항

- 전용 Codex 로그인 자동 bootstrap
- 실제 private 저장소·Codex·Teams 요청 서명·응답 E2E
- Docker image build와 Linux container sandbox preflight
- 실제 운영 세션 만료와 동시 실행 수는 부하 측정이 필요하다.
- 질문·답변은 SQLite에 저장된다. 실제 Teams 운영 전 보관 기간, 접근 권한, 개인정보 처리를 확정해야 한다.
- 관리자 접근은 무인증 또는 임시 단일 token 역할이다. 운영 공유 전 SSO와 관리·원문 열람 권한을 분리해야 한다.
- 저장된 터널 값으로 ingress를 자동 시작하지 않는다.
- Teams 전달 자동 retry와 관리자 수동 resend는 후속 범위다.
- 정책 Push 직후 알림이나 선제 동기화는 Q&A 안정화 후 필요성을 판단한다.
