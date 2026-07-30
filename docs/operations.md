# Policy Bot 운영 기준

작성일: 2026-07-30
관련 문서: [아키텍처](architecture.md), [구현 계획](implementation-plan.md)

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
- 내부 REST bearer token

Git URL에 credential을 포함하지 않는다. 운영 원격은 HTTPS 또는 SSH를 사용한다. 임의 Git remote helper protocol은 거부하며, `file:`과 절대 경로는 로컬 테스트에만 사용한다. `.env`와 실제 프로젝트 설정은 commit하지 않는다.

현재 로컬 실행은 기존 Codex CLI ChatGPT 로그인을 사용한다. Bot의 `.env`에 OpenAI API key를 만들지 않는다. 이 방식은 localhost 테스트 전용이다. Teams 연결 전 보호된 전용 `CODEX_HOME`을 만들고 개인 MCP·plugin 설정을 포함하지 않는다.

## 시작 절차

1. 설정 schema와 중복 `service/env`를 검증한다.
2. 데이터 디렉터리 권한과 세션 파일을 검증한다.
3. HTTP listener를 시작한다.

초기 clone과 Codex 인증 확인은 첫 질문에서 수행된다. 운영 준비 점검에서는 모든 scope를 질문으로 미리 확인해 Git 인증·용량·Codex 로그인 문제를 배포 전에 찾는다.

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

- 세션 저장은 임시 파일 작성, `fsync`, rename 순서로 원자화한다.
- 현재 자동 만료가 없다. Teams 연결 전 mapping과 Codex thread 기록의 보관 기간을 정한다.
- 만료 세션은 thread ID 매핑만 제거한다. Git clone은 제거하지 않는다.
- 세션 저장소 손상 시 자동 초기화하지 않는다. 원본을 보존하고 서비스 준비 상태를 실패로 표시한다.
- 사용자 요청이 있으면 해당 대화의 thread 매핑만 삭제한다.

단일 프로세스가 한계인 증거가 생기기 전에는 Redis를 추가하지 않는다.

## 제한 기본값

| 항목 | 기본값 | 변경 조건 |
| --- | ---: | --- |
| 질문 길이 | 8 KiB | 실제 정상 질문이 반복 거부될 때 |
| Codex turn timeout | 120초 | 저장소 규모별 측정 후 |
| scope별 Codex 실행 | 1개 | immutable checkout이 필요해질 때 재설계 |
| scope별 대기열 | 2단계 제한 없음 | Teams 연결 전 상한 추가 |
| 전체 Codex 동시 실행 | 2단계 제한 없음 | Teams 연결 전 4개부터 측정 |
| 세션 만료 | 미구현 | Teams 연결 전 보관 정책 결정 |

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
| Codex 인증 실패 | 전용 인증 상태 확인; Teams에 일반 오류만 반환 |
| rate limit | 전체 동시 실행 수를 낮추고 재시도 간격 적용 |
| thread 재개 실패 | 해당 대화만 새 thread로 교체 |
| sessions.json 손상 | 서비스 중지, 파일 보존, 마지막 정상 백업 또는 수동 복구 |
| Teams 중복 이벤트 | webhook event ID dedupe 상태 확인 |

## 배포와 롤백

- 앱 image와 dependency lockfile을 함께 버전 관리한다.
- 배포 전 테스트, image build, read-only sandbox 확인을 실행한다.
- 롤백은 이전 image로만 수행한다. clone이나 세션 volume을 자동 삭제하지 않는다.
- schema 변경이 필요해지면 이전 버전이 읽을 수 있는지 먼저 검증한다.

## 미확정 사항

- 실제 운영 세션 만료와 동시 실행 수는 부하 측정이 필요하다.
- 감사 목적으로 질문·답변 보관이 필요하면 보관 기간, 접근 권한, 개인정보 처리를 별도 결정해야 한다.
- 정책 Push 직후 알림이나 선제 동기화는 Q&A 안정화 후 필요성을 판단한다.
