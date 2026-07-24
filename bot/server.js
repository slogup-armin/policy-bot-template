const http = require("node:http");
const { runClaudeMessage } = require("./claude-chat");
const { handleTeamsWebhook, postNotification } = require("./teams-bot");

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(payload, null, 2));
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";

    req.on("data", (chunk) => {
      raw += chunk;
    });

    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  return raw ? JSON.parse(raw) : {};
}

async function requestHandler(req, res) {
  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, {
      ok: true,
      message: "server is ready",
    });
  }

  if (req.method === "POST" && req.url === "/api/chat") {
    try {
      const body = await readJsonBody(req);

      if (!body.message || typeof body.message !== "string" || !body.message.trim()) {
        return sendJson(res, 400, {
          ok: false,
          error: "message is required",
        });
      }

      const result = await runClaudeMessage({
        message: body.message.trim(),
        model: typeof body.model === "string" ? body.model : undefined,
      });

      return sendJson(res, 200, {
        ok: true,
        data: result,
      });
    } catch (error) {
      return sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (req.method === "POST" && req.url === "/api/webhooks/teams") {
    try {
      const rawBody = await readRawBody(req);
      // 관측성: 활동 유형/대화 ID만 기록 (본문 내용은 미기록)
      try {
        const a = JSON.parse(rawBody);
        console.log(
          `[webhook] type=${a.type} conv=${a.conversation?.id?.slice(0, 60)} from=${a.from?.name ?? "?"} mentions=${JSON.stringify(a.entities?.filter((e) => e.type === "mention")?.map((e) => e.mentioned?.name) ?? [])}`,
        );
      } catch { console.log("[webhook] unparsable body"); }
      const result = await handleTeamsWebhook(req, rawBody);
      console.log(`[webhook] responded status=${result.status}`);

      if (result.raw !== undefined) {
        res.writeHead(result.status, result.headers);
        return res.end(result.raw);
      }
      return sendJson(res, result.status, result.body);
    } catch (error) {
      return sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 내부 전용: deploy.sh가 배포 시 정책 변경 요약을 알림 채널에 게시
  if (req.method === "POST" && req.url === "/api/notify") {
    try {
      // 공유 시크릿 검증 (ngrok 공개 URL로도 도달 가능하므로 필수)
      const secret = process.env.NOTIFY_SECRET;
      if (!secret || req.headers["x-notify-secret"] !== secret) {
        return sendJson(res, 401, { ok: false, error: "unauthorized" });
      }
      const body = await readJsonBody(req);
      if (!body.text || typeof body.text !== "string" || !body.text.trim()) {
        return sendJson(res, 400, { ok: false, error: "text is required" });
      }
      await postNotification(body.text.trim());
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      return sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return sendJson(res, 404, {
    ok: false,
    error: "not found",
  });
}

const port = Number(process.env.PORT || 5050);
const host = process.env.HOST || "127.0.0.1";

http.createServer(requestHandler).listen(port, host, () => {
  console.log(`Mobis policy bot listening on http://${host}:${port}`);
});
