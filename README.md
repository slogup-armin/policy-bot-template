# policy-bot-template

**문서(마크다운)만 있으면 근거·버전을 인용해 답하는 Teams/REST Q&A 봇을 바로 만드는 템플릿.**
현대모비스 「모비」 봇에서 도메인 종속성을 걷어낸 재사용 스타터. 이 레포를 복사(또는 GitHub *Use this template*)해서 쓰세요.

## 무엇을 해주나

- `knowledge/` 폴더의 마크다운을 **통째로 시스템 프롬프트에 넣고 프롬프트 캐싱**으로 저렴하게 답변 (RAG·벡터DB 불필요)
- 답변마다 **근거 문서·버전 인용**, 문서에 없으면 "정의되지 않음"으로 답 (환각 억제)
- **Teams 봇** (1:1·그룹챗·채널@멘션) + **REST API** (`/api/chat`) 동시 제공
- 응답에 **토큰·예상비용(원화)** 포함
- **문서 변경 자동 알림**: `git push` → 서버에서 `./deploy.sh` → 변경 요약을 지정 Teams 채널에 게시
- 스레드 구독·알림채널을 **Redis에 영속**(재시작에도 유지)

## 30초 커스터마이즈

1. `knowledge/` 에 문서(.md) 넣기 (하위 폴더 재귀 스캔). 예시 파일은 삭제.
2. `instructions.md` 의 구분선 아래 본문을 도메인에 맞게 수정 (봇 성격·규칙).
3. `bot.config.json` 편집:
   ```json
   {
     "botName": "우리팀 봇",
     "shortDescription": "…",
     "registerPhrase": "알림채널등록",
     "model": "claude-sonnet-5",
     "knowledgeDir": "knowledge",
     "instructionsPath": "instructions.md"
   }
   ```
   코드는 건드릴 필요 없음. 이 3가지가 도메인 종속의 전부.

## 로컬 실행

```bash
cp bot/.env.example bot/.env     # 값 채우기 (아래 표)
cp .env.example .env             # ngrok 값 채우기
docker compose up -d --build
curl http://localhost:5050/health
curl -X POST http://localhost:5050/api/chat -H "content-type: application/json" \
  -d '{"message":"<문서에 있는 내용 질문>"}'
```

| 파일 | 키 | 얻는 곳 |
|---|---|---|
| `bot/.env` | `ANTHROPIC_API_KEY` | platform.claude.com → API Keys |
| | `TEAMS_APP_ID` / `_PASSWORD` / `_TENANT_ID` | 아래 Teams 등록 |
| | `NOTIFY_SECRET` | `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"` |
| `.env` | `NGROK_AUTHTOKEN` / `NGROK_DOMAIN` | dashboard.ngrok.com |

> `.env` 두 개는 `.gitignore`로 제외됨. **절대 커밋 금지.**

## Teams 등록 (핵심 함정 3가지 — 실측)

전체 절차는 처음 띄우는 사람용 프롬프트 `docs/KICKOFF_PROMPT.md` 참고. 반드시 지켜야 할 것:

1. **단일 테넌트 인증.** 개발자 포털 봇은 단일 테넌트로 동작 → `appType:"SingleTenant"` + `TEAMS_APP_TENANT_ID` 필수. (멀티테넌트로 두면 응답 발신 401)
2. **채널 무멘션 대화 = RSC 권한.** 매니페스트에 `ChannelMessage.Read.Group` / `ChatMessage.Read.Chat` 선언 + `webApplicationInfo.id`를 봇 ID와 동일하게. 이 권한은 **팀에 앱 설치 시** 활성화(멘션만으론 설치 안 됨). 전파에 시간 걸릴 수 있음.
3. **매니페스트 변경 시 버전 올려 재게시** → 관리자 승인. 팀 설치본은 제거 후 재추가로 강제 갱신.

## 운영

```bash
./deploy.sh   # git pull → 문서 변경 요약 → 재빌드 → 알림 채널 게시
```
- 알림 채널 지정(1회): 대상 채널에서 `@<봇> <registerPhrase>` → 등록.
- ⚠️ `git reset --hard` 직접 사용 금지 — gitignore된 `bot/.env`(시크릿)가 날아갈 수 있음. 배포는 `deploy.sh`만.

## 구조

```
bot.config.json        ← 도메인 설정 (이것만 바꾸면 됨)
knowledge/             ← 근거 문서 (.md, 재귀 스캔)
instructions.md        ← 봇 지침 (구분선 아래가 시스템 프롬프트)
bot/
  config.js            - bot.config.json 로더
  claude-chat.js       - Claude 호출 + 문서 로딩 + 캐싱 + 비용
  teams-bot.js         - Teams 어댑터 + 프로액티브 알림
  server.js            - /health /api/chat /api/webhooks/teams /api/notify
Dockerfile / docker-compose.yml / deploy.sh
docs/KICKOFF_PROMPT.md ← 처음 띄우는 사람이 Claude에 붙여넣는 안내 프롬프트
```

## 안 하는 게 나은 것 (YAGNI)

- **RAG/벡터DB**: 문서가 수천 페이지로 커지기 전엔 오버엔지니어링. 검색 실패 오류만 생긴다.
- **Custom GPT 자동 동기화**: 불가(knowledge 갱신 API 없음). 잦은 갱신이면 이 Teams 봇으로 일원화.
