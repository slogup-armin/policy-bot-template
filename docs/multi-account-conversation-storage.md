# 다계정과 대화 저장 플로우

갱신일: 2026-08-16

상태: 관리자 웹 MVP까지 구현 완료

관련 문서: [아키텍처](architecture.md), [프로젝트별 관리자 설정](project-settings.md), [구현 계획](implementation-plan.md), [운영 기준](operations.md)

## 1. 기능 요약

Teams 대화마다 Codex 계정과 thread를 고정하고 질문·실제 Codex 프롬프트·답변·실행 결과를 재시작 후에도 조회 가능하게 보존한다. 관리자는 별도 웹 화면에서 계정 상태와 대화 기록을 조회한다.

다음 개발을 나눈다.

1. 계정별 로그인 홈, 대화별 계정 고정, SQLite 영속화 — 완료
2. device login·계정 상태/기본값 변경과 대화 조회를 제공하는 관리자 웹 — 완료
3. Teams event claim·전달 상태 영속화 — 완료
4. 필요성이 확인되면 계정 재배정, 삭제, 보존 정책 실행 기능

첫 저장소는 SQLite 하나로 정한다. 단일 Bot 프로세스와 같은 백엔드를 사용하는 관리자 웹에는 충분하다. MongoDB, vector database, Redis는 넣지 않는다.

완료 조건은 다음과 같다.

- 신규 Teams 대화가 사용 가능한 Codex 계정 하나에 고정된다. — 완료
- 기본 계정이 바뀌어도 기존 대화는 기존 계정과 thread를 재개한다. — 완료
- 질문, 답변, 실패 상태가 프로세스 재시작 후에도 남는다. — 완료
- 같은 Teams event는 재시작 후에도 Codex 실행과 turn을 한 번만 만든다. — 완료
- 관리자는 `pending/delivered/delivery_failed` 전달 상태를 조회한다. — 완료
- 관리자는 Bot API를 통해 대화창별 기록과 계정 상태를 조회한다.

## 2. 사용자 유형 및 분기 기준

| 사용자 | 허용 범위 | 분기 기준 |
| --- | --- | --- |
| Teams 사용자 | 같은 tenant의 DM 또는 멘션된 대화에서 질문하고 답변 수신 | Teams 인증과 tenant 통과 |
| 관리자 | 프로젝트·계정 관리, 대화 기록 조회 | 허용된 내부 Host, 설정 시 bearer token 통과 |

Teams 신규 대화는 프로젝트에 지정한 `ready` 계정에 고정한다. localhost REST는 기본 계정을 사용한다. 기존 대화는 저장된 계정과 프로젝트 지정 계정이 같을 때만 이어간다. 자동 부하 분산과 다른 계정으로의 자동 failover는 넣지 않는다.

## 3. 전체 플로우 초안

```mermaid
flowchart TD
  T["인증된 Teams 메시지"] --> D{"SQLite event claim 존재?"}
  D -->|예| X["중복 응답 없이 종료"]
  D -->|아니오| C{"기존 대화인가?"}
  C -->|아니오| A["프로젝트의 ready 계정 고정"]
  C -->|예| P{"저장 계정과 프로젝트 계정 동일?"}
  P -->|아니오| F["실패, 새 대화 필요"]
  P -->|예| Q
  A --> Q["질문·event claim·pending 저장"]
  Q --> G["저장소 동기화와 basis 생성"]
  G --> R["고정 계정의 CODEX_HOME과 thread로 실행"]
  R --> S["답변 또는 실패 상태 저장"]
  S --> M["Teams proactive 응답"]
  M --> E["delivered 또는 delivery_failed 저장"]
  W["관리자 웹"] --> B["같은 Bot 백엔드"]
  B --> V["계정과 대화 기록 조회"]
  B --> L["새 ID로 계정 device login"]
  L --> H["계정별 CODEX_HOME 생성 후 ready 등록"]
```

프로젝트명·tenant·conversation·activity ID를 SHA-256한 event key를 질문과 같은 transaction에서 claim한다. 배포 전 생성된 project 없는 key도 함께 조회한다. SQLite에 저장하지 못하면 Codex를 실행하지 않는다. 이미 claim된 event는 재시작 후에도 Codex와 turn을 다시 만들지 않는다. 메모리의 10분·1,000건 dedupe는 hot cache다.

Codex 실행 후 Teams 전송 결과는 `delivered` 또는 `delivery_failed`로 저장한다. Teams API는 exact-once를 보장하지 않는다. 전송 성공 후 상태 저장 전에 중단되면 `pending`이 남고 자동 재전송하지 않는다. 자동 retry와 관리자 수동 resend는 후속 범위다.

프로젝트 계정 변경은 새 Teams 대화에만 적용한다. 기존 대화를 자동 이전하지 않으며 사용자는 새 대화를 시작해야 한다.

## 4. 상태 전이 초안

### 계정

| 현재 상태 | 사건 | 다음 상태 |
| --- | --- | --- |
| `login_pending` | 로그인 완료 | `ready` |
| `ready` | 신규 대화 배정 중지 | `draining` |
| `ready` | 인증 만료 | `reauth_required` |
| `draining` | 연결된 활성 대화 없음 | `disabled` |
| `reauth_required` | 미사용 계정 로그인 재시도 완료 | `ready` |

### 대화와 실행

| 대상 | 전이 |
| --- | --- |
| 대화 | `new → assigned → active → archived` |
| 실행 | `received → queued → processing → succeeded 또는 failed` (재시작 시 `interrupted`) |
| Teams 전달 | `pending → delivered 또는 delivery_failed` |

`draining` 계정은 새 대화를 받지 않지만 기존 대화는 처리한다. 인증이 끊긴 기존 계정을 다른 계정으로 자동 교체하지 않는다.

관리자 API는 `ready`와 `draining`만 직접 전환한다. device login 성공만 `reauth_required`를 `ready`로 바꾼다. 실행은 SQLite에 `queued → processing → succeeded/failed`로 저장한다. 프로세스 재시작 시 이전 `queued/processing`은 `interrupted`로 바꾸고 자동 재실행하지 않는다. Teams 전달은 별도로 `pending → delivered 또는 delivery_failed`를 저장한다.

## 5. 토큰·임시 저장·대화 저장 초안

현재 SQLite schema v8에는 Teams 대화 식별자, 질문·실제 Codex 프롬프트·답변·근거, 실행 상태, Codex thread ID, 고정 계정 ID, commit basis와 시각, SHA-256 event key, 작업 시작 메시지 activity ID와 전달 상태를 저장한다. tenant·conversation·activity 원본 묶음은 event key로 다시 저장하지 않는다.

다음 값은 SQLite에 저장하지 않는다.

- Codex 인증 파일과 token
- Teams client secret
- Git credential
- 첨부파일 binary

Teams client secret과 선택적 터널 토큰은 SQLite가 아니라 mode `0600`의 `settings.json`에 저장한다. 이 파일은 암호화되지 않으므로 별도 secret volume과 접근 통제가 필요하다. 관리자 조회 응답은 secret 원문을 반환하지 않는다.

Codex 인증과 thread 파일은 계정별 `CODEX_HOME`에 둔다. 첨부파일 지원 시 식별자와 접근 가능한 참조만 저장한다. 로그에는 질문·답변 원문을 중복 기록하지 않는다.

계정 로그인 중 device code와 확인 URL은 만료되는 임시 상태로만 유지한다. 로그인 완료 후 SQLite에는 계정 식별자와 운영 상태만 남긴다. 프로세스가 재시작되면 완료되지 않은 로그인은 복구하지 않고 다시 시작한다.

SQLite 운영 기본값은 다음과 같다.

- 로컬 persistent volume의 단일 DB 파일
- WAL mode
- foreign key 검사 활성화
- 잠금 대기 시간 설정
- DB 파일과 계정별 `CODEX_HOME`의 별도 백업
- 네트워크 공유 파일시스템에서 여러 컨테이너가 DB 파일을 공동 사용하지 않음

v3·v4 DB는 기존 row를 검증한 뒤 `teams_events`와 실행 상태를 추가하는 transaction으로 v5에 이관한다. v5 DB는 `codex_prompt` nullable column을 추가하는 transaction으로 v6에 이관하고, v6 DB는 `evidence` nullable column을 추가해 v7에 이관한다. v7 DB는 `teams_events.ack_activity_id` nullable column을 추가해 v8에 이관한다. 배포 전에 프로세스를 멈추거나 SQLite가 보장하는 방식으로 DB·WAL을 안전하게 백업한다. v1·v2는 계속 거부한다. v5·v6·v7·v8 DB는 이전 바이너리로 rollback할 수 없으므로 코드 rollback에는 이관 전 백업 복원이 필요하다.

여러 호스트나 replica가 동시에 쓰거나 고가용성이 필요해지면 PostgreSQL로 이전한다. 가변 provider metadata는 SQLite JSON 문자열 또는 PostgreSQL `JSONB`로 흡수한다.

## 6. 기존 코드·외부 응답 정합성 체크

- `src/sessions.mjs`는 계정 ID·상태·기본값, 대화별 고정 계정, 질문·실제 Codex 프롬프트·답변·근거·실행 상태, 당시 thread ID·basis, 현재 세션 매핑과 Teams event·시작 메시지 activity ID·전달 상태를 저장한다. v3·v4를 v8으로 순차 이관하고 `sessions.json`과 SQLite v1·v2 가져오기는 지원하지 않는다.
- `src/codex.mjs`는 계정마다 SDK client를 캐시하고 `HOME/CODEX_HOME/CODEX_SQLITE_HOME`을 분리한다. 전역 환경을 전환하지 않는다.
- Teams listener는 활성 프로젝트에 지정된 계정이 저장되어 있고 `ready`인지 시작 전에 확인한다. sandbox 제한은 실제 Codex 실행에 적용한다.
- `codex-error-analyzer`의 `src/integrations/codex-accounts.mjs`는 계정별 홈 생성과 device login 흐름을 참고할 수 있다. 전역 활성 계정 방식은 대화별 고정에 맞지 않으므로 가져오지 않는다.
- Teams 중복 event는 SQLite claim이 재시작 경계를 막는다. 메모리 dedupe는 hot cache다.
- 관리자 웹은 SQLite 파일에 직접 연결하지 않고 Bot 백엔드를 사용한다.
- 관리자 토큰은 선택 사항이다. 설정하면 32바이트 이상이며 URL·SQLite·브라우저 저장소에 넣지 않는다. token이 없으면 허용 Host의 모든 사용자가 계정 관리와 대화 원문 열람 권한을 가진다.
- 기존 ID 재로그인은 계정 정체성을 확인할 영속 식별자가 없어 막는다. 새 ID로 로그인해 기존 대화 고정을 보존한다.

## 7. 확인 필요한 핵심 엣지케이스

### Blocker

- 질문·답변 보존 기간, 사용자 삭제 요청, 백업 삭제 범위
- 운영 volume과 백업의 암호화·접근 주체

### Important

- DB 용량 부족이나 손상 시 신규 질문을 fail-closed 처리하고 원본을 보존하는 절차
- `pending` 또는 `delivery_failed`의 자동 retry·관리자 수동 resend 기준
- 인증 만료 계정에 고정된 기존 대화의 사용자 안내와 재로그인 절차
- 계정 삭제 전 연결된 활성 대화 확인과 `draining` 완료 조건
- Codex thread 유실 또는 basis 변경 시 같은 계정에서 새 thread를 시작하는 기록

### Reference

- 단일 writer 한계가 측정되기 전 PostgreSQL로 미리 이전하지 않는다.
- 전문검색이나 의미 검색은 관리자 사용 패턴과 데이터량이 확인된 뒤 추가한다.

## 8. 다음 단계

1. 관리자 SSO·관리/열람 역할 분리를 확정한다.
2. 대화 보존·삭제와 계정 정체성 식별자를 설계한다.
3. Teams 전달 자동 retry와 관리자 수동 resend를 설계한다.

구현 검증 기준:

- 기본 계정을 바꿔도 기존 대화의 계정과 thread가 유지된다. — 완료
- 같은 Teams event는 재시작 후에도 실행과 대화 기록을 한 번만 만든다. — 완료
- DB 쓰기 실패 시 Codex를 호출하지 않는다. — 완료
- 재시작 후 대화 기록과 계정 고정이 복구된다. — 완료
- SQLite와 로그에 인증정보가 남지 않는다. — 완료
