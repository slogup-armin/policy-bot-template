# 프로젝트별 관리자 설정

갱신일: 2026-09-01
상태: 구현 완료, 실제 private Git·Teams E2E 전

관련 문서: [README](../README.md), [아키텍처](architecture.md), [운영 기준](operations.md)

## 저장 위치와 적용 시점

관리자 웹의 프로젝트·네트워크 설정은 `DATA_DIR/settings.json`에 mode `0600`으로 저장한다. Teams client secret과 ngrok authtoken도 이 파일에 있으므로 `sessions.sqlite`와 별도로 secret처럼 백업·보호한다. 조회 API와 화면은 secret 원문을 반환하지 않고 설정 여부만 표시한다.

설정 추가·수정·삭제는 저장 즉시 파일에 반영되지만 실행 중 Teams App과 Codex repository manager는 바꾸지 않는다. 프로세스를 재시작해야 적용된다. 동적 route 제거와 Teams SDK credential 교체는 지원하지 않는다.

설정 파일이 없을 때만 기존 `PROJECTS_FILE`과 다음 환경변수를 한 번 가져온다.

- `TEAMS_APP_ID` 또는 `CLIENT_ID`
- `TEAMS_PASSWORD` 또는 `CLIENT_SECRET`
- `TEAMS_TENANT_ID` 또는 `TENANT_ID`
- `TEAMS_ALLOWED_USERS`, `TEAMS_ALLOWED_TEAMS`
- `TEAMS_SERVICE`, `TEAMS_ENV`
- `NGROK_DOMAIN`, `NGROK_AUTHTOKEN`
- `POLICY_BOT_CODEX_ACCOUNT_ID` 또는 기본값 `default`

기존 `service/env`와 단일 `/api/messages` endpoint는 이전 시 유지한다. 이미 `settings.json`이 있으면 환경변수로 덮어쓰지 않는다.

## 관리자 접근

기본 URL은 `http://127.0.0.1:5051/admin`이다. `POLICY_BOT_ADMIN_TOKEN`은 선택 사항이다.

- token 없음: 허용된 Host에서 인증 없이 전체 관리 가능
- token 있음: 32~256바이트 bearer token 필요
- 모든 변경: 전용 mutation header와 same-origin 검사 필요
- 기본 허용 Host: `127.0.0.1`, `localhost`, `[::1]`
- 내부 hostname/IP: `POLICY_BOT_ADMIN_ALLOWED_HOSTS`에 쉼표로 추가

내부망이라는 이유만으로 안전한 것은 아니다. 이 화면은 Teams secret, Git 연결, Codex 계정, 모든 질문·답변 원문을 다룬다. 신뢰 가능한 관리망 밖에 공개하지 않는다. SSO와 역할 분리는 후속 범위다.

## 회사 공통 네트워크 값

| 필드 | 용도 | 현재 동작 |
| --- | --- | --- |
| ngrok domain | 모든 프로젝트가 공유하는 Teams ingress | `https://<domain>/api/messages/<project-name>` 표시 |
| ngrok authtoken | 향후 tunnel 실행 또는 외부 운영에 사용할 secret | 암호화되지 않은 설정 파일에 저장, 조회 시 마스킹 |

ngrok domain·authtoken·tunnel은 회사 공통 하나다. 각 Teams 앱은 같은 domain의 서로 다른 프로젝트명 path를 사용한다. 현재 Policy Bot은 ngrok 프로세스를 시작하거나 설정하지 않는다. 외부 ngrok CLI·서비스·sidecar가 Teams port로 tunnel을 열어야 한다. domain은 `https://`를 포함해 입력할 수 있으며 저장 시 scheme은 제거된다. path는 입력하지 않는다.

## 프로젝트 필드

| 구역 | 필드 | 규칙 |
| --- | --- | --- |
| 기본 | 프로젝트명 | 소문자 영문·숫자·하이픈, endpoint와 기본 `service`에 사용 |
| Codex | 계정 | device login을 완료한 프로젝트 전용 계정 ID, 활성화 시 필수 |
| Teams | Application(client) ID | Entra 애플리케이션 UUID |
| Teams | Client secret 값 | secret ID가 아닌 생성 시 표시된 값 |
| Teams | Tenant ID | single tenant UUID |
| Git source | 이름 | 프로젝트 안에서 고유, 기본 정책 source는 `policy` |
| Git source | 역할 | `policy`, `backend`, `frontend` |
| Git source | URL·branch | credential 없는 HTTPS·SSH URL과 branch |
| 읽기 가이드 | 공통 지침 | 정책과 코드 우선순위 등 구조화된 첫 지시 |
| 읽기 가이드 | source·경로 | Codex가 먼저 볼 tracked 파일 또는 폴더 |
| 읽기 가이드 | 읽는 조건·메모 | 질문 유형과 문서 의미 |

프로젝트명은 그대로 `/api/messages/<프로젝트명>` path가 되며 생성 후에는 바꿀 수 없다. 기존 별도 표시명은 읽을 때 URL-safe 프로젝트명으로 통합된다. 활성 프로젝트에는 `policy` 역할의 `policy` source와 코드 source가 하나 이상 있어야 한다. backend와 frontend는 각각 여러 개 둘 수 있다. 프로젝트명, Teams app ID, endpoint, 활성 scope는 중복될 수 없다.

## Git 확인과 경로 선택

`Git 확인`은 저장 전에도 URL과 branch를 검사한다.

1. 서버의 기존 Git/SSH credential 환경으로 임시 shallow clone을 만든다.
2. checkout 없이 `HEAD`의 tracked tree만 읽는다.
3. 일반 파일과 그 상위 폴더를 최대 10,000개 반환한다.
4. symlink와 submodule은 선택 목록에서 제외한다.
5. 임시 clone을 삭제한다.

화면은 폴더를 접고 펼치는 tree로 표시한다. 검색 결과는 최대 500개와 그 상위 폴더를 펼쳐 보여준다. source마다 파일·폴더를 여러 개 고르고 각 경로에 선택적인 읽는 조건·메모를 적을 수 있다. 선택 반영 시 같은 source의 확인된 경로만 추가·해제한다. 결과가 잘렸거나 현재 tree에 없는 기존 수동 경로는 자동 삭제하지 않는다.

프로젝트 편집 화면은 저장될 읽기 가이드가 실제 질문 prompt의 `관리자 탐색 인덱스`에 들어가는 형태를 미리 보여준다. 질문 시점에 정해지는 commit과 사용자 질문은 placeholder로 표시한다.

선택 경로는 접근 제어가 아니라 탐색 인덱스다. Codex sandbox는 프로젝트 작업공간 전체를 읽을 수 있다. 실제 질문 전 전체 source를 다시 동기화하고 선택 경로가 clone 안에 존재하며 symlink가 아닌지 검사한다. 하나라도 잘못되면 답하지 않는다.

공통 지침·역할·경로·읽는 조건·메모를 정규화해 context hash를 만든다. 이 값이 바뀌면 Git commit이 같아도 기존 Codex thread를 재개하지 않고 새 thread를 시작한다.

## 프로젝트별 Teams 실행

활성 프로젝트마다 Teams SDK `App` 하나를 만들고 다음 값을 명시한다.

- 프로젝트에 선택한 Codex 계정
- 프로젝트의 App ID, client secret, Tenant ID
- 프로젝트명으로 만든 `/api/messages/<project-name>`
- Teams는 tenant 인증으로 조직 전체 사용자를 허용하며, 채널·그룹에서는 봇 mention을 요구한다.
- 프로젝트의 `service/env` scope

모든 App은 회사 공통 ngrok tunnel, HTTP adapter와 port 하나를 공유한다. 같은 Teams activity가 다른 프로젝트 endpoint로 들어와도 event key에 프로젝트명이 포함되어 서로 충돌하지 않는다. 신규 대화는 프로젝트 계정에 고정되며 해당 계정이 준비되지 않았거나 기존 대화의 고정 계정과 다르면 다른 계정으로 넘기지 않고 실패한다. 프로젝트 계정을 바꾼 뒤에는 새 Teams 대화를 시작한다.

Teams 예약어는 질문 맨 앞에서만 인식한다. 플래그가 없으면 정책서만, `-f`는 정책서와 모든 frontend source, `-b`는 정책서와 모든 backend source, `-f -b`는 세 범위를 참조한다. `-c <40/64자리 SHA>`는 정책 저장소의 특정 커밋을 기준으로 검토하고 질문을 생략하면 변경 요약으로 처리한다. `-c`는 `-f`·`-b`와 조합할 수 있다. 순서는 무관하며 `-fb`는 지원하지 않는다. `--help`, 미지원 플래그, 질문 없는 플래그, 잘못된 `-c` 입력은 Codex를 호출하지 않고 즉시 안내한다. 예약어 범위는 turn마다 적용하지만 Teams 대화의 기존 Codex thread는 계속 재개한다.

설정된 프로젝트가 없으면 setup mode와 health 200으로 관리자 설정을 기다린다. 프로젝트가 있지만 Codex preflight가 실패하면 repair mode와 health 503으로 Teams 봇을 열지 않는다.

## 현재 제한

- 설정 변경은 재시작 후 적용
- ngrok 자동 실행 없음
- 공통 Git 토큰은 secret 설정 파일에 저장하며 관리자 API에는 설정 여부만 노출
- 토큰은 HTTPS `clone`·`fetch`에만 askpass로 전달하며 저장소 URL·Codex prompt에는 포함하지 않음
- 선택 경로는 읽기 우선순위이며 source 전체 접근을 제한하지 않음
- 관리자 SSO·권한 분리·감사 로그 없음
- 실제 private Git, ngrok, Teams 서명 요청, proactive 답변까지의 E2E 미실행
