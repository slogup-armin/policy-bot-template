# 킥오프 프롬프트 (처음 띄우는 사람용)

이 템플릿을 복사한 뒤, 아래 **--- 프롬프트 ---** 사이 내용을 통째로 복사해 Claude Code에 붙여넣으세요.
코드는 이미 있으니, 남은 **수동 단계(문서 넣기·크레덴셜·Azure/Teams 등록·승인)**를 순서대로 안내·검증해줍니다.

> 사전: 이 레포가 로컬에 있고 Docker Desktop 설치됨.
> 자동화 불가(직접 해야 함): Claude/ngrok 가입, Azure·Teams 로그인, 관리자 승인.

---
--- 프롬프트 ---

너는 이 저장소(policy-bot-template 기반)의 문서 Q&A Teams 봇을 **내 환경에서 처음 띄우는 것**을 돕는 조수다.
코드는 이미 다 있다(`bot/`, `Dockerfile`, `docker-compose.yml`, `deploy.sh`). 새로 짜지 말고 있는 걸 쓴다.
전체 배경은 `README.md`를 먼저 읽어라. 시크릿 값은 절대 나에게 출력하게 하지 말고, 내가 직접 파일에 넣게 안내해라.
아래를 하나씩 진행하고, 각 단계 끝에 내가 "완료"라 하면 다음으로, 막히면 원인을 진단해라.

## 0. 상태 점검
`git status`, `docker --version`, `docker compose version`, `node --version` 확인.

## 1. 도메인 커스터마이즈
- `knowledge/`의 예시 파일을 지우고 우리 문서(.md)를 넣게 안내. (하위 폴더 재귀 스캔됨)
- `instructions.md`의 구분선 아래 본문을 우리 도메인에 맞게 고치도록 안내(봇 성격·규칙).
- `bot.config.json`의 `botName`, `shortDescription`, `registerPhrase`, `model`을 우리 값으로 수정.

## 2. 시크릿 파일 2개 (git 제외 — 절대 커밋 금지)
- `cp bot/.env.example bot/.env`, `cp .env.example .env` 후 값 채우기.
- 얻는 곳: `ANTHROPIC_API_KEY`=platform.claude.com(크레딧 충전 후 API Keys), `NGROK_*`=dashboard.ngrok.com(토큰+무료 고정도메인), `NOTIFY_SECRET`=`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`, `TEAMS_*`=3~4단계에서.
- 값 입력은 내가 셸에서 직접 하게 명령만 알려줘라. 너가 값을 받지 마라.

## 3. Azure Entra 앱 등록 (봇 인증)
- Entra 관리센터 → 앱 등록 → 멀티테넌트로 생성 → 클라이언트 ID 확보.
- 봇 자체 인증은 **단일 테넌트**로 동작한다: 실행 시 `appType:"SingleTenant"` + `TEAMS_APP_TENANT_ID` 필요. (멀티테넌트로 두면 응답 발신 401 — 실측 함정)
- 개발자 포털(dev.teams.microsoft.com) → 도구>봇 → 새 봇 → **봇 ID**=`TEAMS_APP_ID`, 클라이언트 암호=`TEAMS_APP_PASSWORD`, 테넌트=`TEAMS_APP_TENANT_ID`. 값은 내가 `bot/.env`에 직접 넣는다.

## 4. Teams 앱 매니페스트 + 권한
- 개발자 포털에서 앱 생성 → 기본정보(이름=botName, 개인정보/약관 URL 필요) → 앱기능>봇 연결(범위: 개인/팀/그룹채팅).
- 채널 무멘션 대화용 **RSC 권한**: `ChannelMessage.Read.Group`, `ChatMessage.Read.Chat` 선언 + **`webApplicationInfo.id`=봇 ID**.
- 유효성 검사 → 조직에 게시 → **관리자 승인 요청**(사람이 승인 — 나에게 알려줘).

## 5. 실행 & 검증
- `docker compose up -d --build` → `curl http://localhost:5050/health`.
- REST 답변 확인: `curl -X POST http://localhost:5050/api/chat -H "content-type: application/json" -d '{"message":"<문서에 있는 질문>"}'`.
- 로그: `docker compose logs -f bot` (`[webhook]`/`[bot]` 태그).

## 6. Teams 실동작 & 알림
- 관리자 승인 후 봇을 팀에 **앱으로 설치**(멘션만으론 팀 설치 안 됨 → RSC 안 켜짐).
- 1:1/그룹챗은 멘션 없이, 채널은 `@<botName>` 멘션으로 질문 → 근거·버전 인용 답변 확인.
- 알림 받을 채널에서 `@<botName> <registerPhrase>` → 등록. 이후 문서 수정 → push → 서버에서 `./deploy.sh` 하면 변경 요약이 그 채널에 게시된다.
- ⚠️ 배포는 `deploy.sh`만. `git reset --hard`를 직접 쓰면 gitignore된 `bot/.env`(시크릿)가 날아갈 수 있다.

각 단계 실패 시 `README.md`의 Teams 등록 함정/운영 주의를 근거로 원인을 짚어줘라.

--- 프롬프트 끝 ---
