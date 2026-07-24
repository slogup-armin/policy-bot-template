const { runClaudeMessage } = require("./claude-chat");
const { loadConfig } = require("./config");

const cfg = loadConfig();

// Azure Bot 등록 후 .env에 채울 값들 — 없으면 웹훅이 503으로 안내
// 개발자 포털 생성 봇은 단일 테넌트로 등록됨 (실측: botframework.com 토큰 401, 자사 테넌트 토큰 201)
const REQUIRED_ENV = ["TEAMS_APP_ID", "TEAMS_APP_PASSWORD", "TEAMS_APP_TENANT_ID"];

const NOTIFY_CHANNEL_KEY = "notify:channel"; // Redis에 저장되는 알림 대상 채널 ID
const REGISTER_PHRASE = cfg.registerPhrase; // 채널에서 @봇 + 이 문구 → 그 채널을 알림 대상으로 등록

let sharedBot = null;
let sharedRedis = null;

// 알림 채널 ID 저장/조회용 Redis 클라이언트 (봇 상태와 같은 REDIS_URL 재사용)
async function getRedis() {
  if (!sharedRedis) {
    const { createClient } = await import("redis");
    const client = createClient({ url: process.env.REDIS_URL });
    client.on("error", () => {});
    await client.connect();
    sharedRedis = client;
  }
  return sharedRedis;
}

function missingTeamsEnv() {
  return REQUIRED_ENV.filter((name) => !process.env[name]);
}

async function getTeamsBot() {
  if (!sharedBot) {
    sharedBot = (async () => {
      // chat 패키지는 ESM 전용 → 동적 import
      const [{ Chat }, { createTeamsAdapter }, { createRedisState }] = await Promise.all([
        import("chat"),
        import("@chat-adapter/teams"),
        import("@chat-adapter/state-redis"),
      ]);

      const bot = new Chat({
        userName: cfg.botName,
        adapters: {
          // TEAMS_APP_ID / TEAMS_APP_PASSWORD / TEAMS_APP_TENANT_ID env를 자동 사용
          teams: createTeamsAdapter({ appType: "SingleTenant" }),
        },
        // Redis 영구 상태 — 재시작해도 스레드 구독 유지 (REDIS_URL env 사용)
        state: createRedisState(),
        dedupeTtlMs: 600_000,
      });

      async function answer(thread, message) {
        try {
          console.log(`[bot] answering thread=${thread.id.slice(0, 50)} text="${message.text?.slice(0, 40)}"`);
          await thread.startTyping();
          const result = await runClaudeMessage({ message: message.text });
          await thread.post(result.response);
          console.log(`[bot] answered (${result.usage.output_tokens} tokens, ${result.usage.estimated_cost?.krw}원)`);
        } catch (error) {
          console.error(`[bot] answer failed: ${error.message}`);
          await thread.post(`답변 생성 중 오류가 발생했습니다: ${error.message}`);
        }
      }

      bot.onDirectMessage(async (thread, message) => {
        console.log("[bot] onDirectMessage");
        await thread.subscribe();
        await answer(thread, message);
      });

      bot.onNewMention(async (thread, message) => {
        // "@모비 알림채널등록" → 이 채널을 정책 변경 알림 대상으로 등록
        if ((message.text || "").includes(REGISTER_PHRASE)) {
          const channelId = thread.channel.id;
          const redis = await getRedis();
          await redis.set(NOTIFY_CHANNEL_KEY, channelId);
          console.log(`[bot] notify channel registered: ${channelId.slice(0, 40)}`);
          await thread.post("이 채널을 문서 변경 알림 채널로 등록했습니다. 앞으로 문서가 배포되면 변경 요약을 여기에 게시합니다.");
          return;
        }
        console.log("[bot] onNewMention → subscribe");
        await thread.subscribe();
        await answer(thread, message);
      });

      bot.onSubscribedMessage(async (thread, message) => {
        console.log("[bot] onSubscribedMessage");
        await answer(thread, message);
      });

      return bot;
    })();
  }
  return sharedBot;
}

// node http (req, rawBody) → 웹 표준 Request → Chat SDK 웹훅 핸들러
async function handleTeamsWebhook(req, rawBody) {
  const missing = missingTeamsEnv();
  if (missing.length > 0) {
    return {
      status: 503,
      body: {
        ok: false,
        error: `Teams 연동 미설정 — bot/.env에 다음 값을 추가하세요: ${missing.join(", ")} (docs/teams-setup.md 참고)`,
      },
    };
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }

  const webRequest = new Request(`http://127.0.0.1${req.url}`, {
    method: "POST",
    headers,
    body: rawBody,
  });

  const bot = await getTeamsBot();
  const response = await bot.webhooks.teams(webRequest);

  return {
    status: response.status,
    raw: await response.text(),
    headers: Object.fromEntries(response.headers.entries()),
  };
}

// 등록된 알림 채널에 프로액티브 게시 (배포 시 deploy.sh가 /api/notify로 호출)
async function postNotification(text) {
  const missing = missingTeamsEnv();
  if (missing.length > 0) {
    throw new Error(`Teams 연동 미설정: ${missing.join(", ")}`);
  }
  const redis = await getRedis();
  const channelId = await redis.get(NOTIFY_CHANNEL_KEY);
  if (!channelId) {
    throw new Error(`알림 채널 미등록 — 대상 채널에서 "@모비 ${REGISTER_PHRASE}" 를 먼저 실행하세요`);
  }
  const bot = await getTeamsBot();
  await bot.channel(channelId).post(text);
  console.log(`[bot] notification posted to ${channelId.slice(0, 40)}`);
}

module.exports = { handleTeamsWebhook, postNotification };
