#!/usr/bin/env bash
# 문서 배포 + 변경 요약 알림
#
# 흐름: git pull → knowledge 문서 diff 요약(Claude) → 컨테이너 재빌드 → 알림 채널 게시
# 실행: ./deploy.sh          (레포 루트에서)
# 사전: bot/.env 에 ANTHROPIC_API_KEY, TEAMS_* / 루트 .env 에 NGROK_* 설정,
#       알림 대상 채널에서 "@<봇> <registerPhrase>" 1회 실행해 둘 것.
set -euo pipefail
cd "$(dirname "$0")"

# 문서 경로 = bot.config.json 의 knowledgeDir (이 밖의 변경은 알림하지 않음)
KNOWLEDGE_DIR=$(node -e "process.stdout.write(require('./bot.config.json').knowledgeDir||'knowledge')" 2>/dev/null || echo knowledge)
POLICY_PATHS=("$KNOWLEDGE_DIR")

BEFORE=$(git rev-parse HEAD)
echo "[deploy] git pull..."
git pull --ff-only
AFTER=$(git rev-parse HEAD)

CHANGED=""
if [ "$BEFORE" != "$AFTER" ]; then
  CHANGED=$(git diff --name-only "$BEFORE" "$AFTER" -- "${POLICY_PATHS[@]}")
fi

echo "[deploy] 컨테이너 재빌드..."
docker compose up -d --build

# 정책 문서 변경이 없으면 알림 생략
if [ -z "$CHANGED" ]; then
  echo "[deploy] 정책 문서 변경 없음 — 알림 생략"
  exit 0
fi

echo "[deploy] 변경 문서:"; echo "$CHANGED" | sed 's/^/  - /'

# 변경 diff (문서 본문만) — 너무 크면 앞부분만
DIFF=$(git diff "$BEFORE" "$AFTER" -- "${POLICY_PATHS[@]}" | head -c 40000)

# .env 에서 ANTHROPIC_API_KEY 로드 (값은 출력 안 함)
set -a; . bot/.env; set +a

# Claude로 한국어 변경 요약 생성 (jq로 안전하게 JSON 조립/파싱)
MODEL=$(node -e "process.stdout.write(require('./bot.config.json').model||'claude-sonnet-5')" 2>/dev/null || echo claude-sonnet-5)
PROMPT=$(printf '다음은 사내 문서(knowledge)의 git diff다. 팀 채널에 올릴 "문서 변경 알림"을 한국어로 작성하라.\n- 첫 줄: "📢 문서가 업데이트되었습니다"\n- 변경된 문서별로 무엇이 어떻게 바뀌었는지 bullet로 요약 (버전/섹션 번호가 diff에 있으면 포함)\n- 삭제/추가/수정을 구분\n- 과장 없이 사실만, 5~12줄 이내\n- diff에 없는 내용은 지어내지 말 것\n\n=== diff ===\n%s' "$DIFF")

REQ=$(jq -n --arg m "$PROMPT" --arg model "$MODEL" '{model:$model,max_tokens:1024,messages:[{role:"user",content:$m}]}')

SUMMARY=$(curl -s -m 120 https://api.anthropic.com/v1/messages \
  -H "x-api-key: ${ANTHROPIC_API_KEY}" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d "$REQ" | jq -r '.content[]? | select(.type=="text") | .text')

if [ -z "$SUMMARY" ]; then
  echo "[deploy] 요약 생성 실패 — 알림 생략"; exit 1
fi

echo "[deploy] 알림 채널에 게시..."
NOTIFY_REQ=$(jq -n --arg t "$SUMMARY" '{text:$t}')
CODE=$(curl -s -o /dev/null -w "%{http_code}" -m 30 \
  -X POST http://127.0.0.1:5050/api/notify \
  -H "content-type: application/json" \
  -H "x-notify-secret: ${NOTIFY_SECRET}" -d "$NOTIFY_REQ")

if [ "$CODE" = "200" ]; then
  echo "[deploy] ✅ 알림 게시 완료"
else
  echo "[deploy] ⚠️ 알림 게시 실패 (HTTP $CODE) — 서버 로그 확인"; exit 1
fi
