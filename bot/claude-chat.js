const fs = require("node:fs");
const path = require("node:path");
const { loadConfig, REPO_ROOT } = require("./config");

const cfg = loadConfig();
const KNOWLEDGE_DIR = path.join(REPO_ROOT, cfg.knowledgeDir);
const INSTRUCTIONS_PATH = path.join(REPO_ROOT, cfg.instructionsPath);
const DEFAULT_MODEL = cfg.model;

// USD per 1M tokens — 표준 단가 기준(프로모션 미반영, 보수적). 새 모델 추가 시 여기에.
const PRICING = {
  "claude-sonnet-5": { input: 3, output: 15 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};
// ponytail: 환율 고정 대략치 — 정밀해야 하면 환율 API로 교체
const KRW_PER_USD = 1400;

let sharedClient = null;

async function getClient() {
  if (!sharedClient) {
    // ANTHROPIC_API_KEY 환경변수(또는 ant auth login 프로필)를 자동 사용
    sharedClient = import("@anthropic-ai/sdk").then(
      ({ default: Anthropic }) => new Anthropic(),
    );
  }
  return sharedClient;
}

// knowledge 디렉터리의 .md 파일 재귀 수집
function listKnowledgeFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listKnowledgeFiles(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
  }
  return out.sort(); // 순서 고정 → 프롬프트 캐시 적중
}

// instructions.md에서 구분선(---) 사이 본문만 추출 (헤더 설명 제거). 구분선 없으면 전체 사용.
function loadInstructions() {
  const raw = fs.readFileSync(INSTRUCTIONS_PATH, "utf8");
  const parts = raw.split(/\n---\n?/);
  const body = parts
    .slice(1)
    .map((p) => p.trim())
    .filter(Boolean)
    .join("\n\n");
  return body || raw;
}

// 문서 전체를 시스템 프롬프트에 포함 — 파일 불변 시 바이트 동일 → 프롬프트 캐시 적중
function buildSystem() {
  const docs = listKnowledgeFiles(KNOWLEDGE_DIR)
    .map((abs) => {
      const name = path.basename(abs, ".md");
      const content = fs.readFileSync(abs, "utf8");
      return `<document name="${name}">\n${content}\n</document>`;
    })
    .join("\n\n");

  return [
    {
      type: "text",
      text: `${loadInstructions()}\n\n# 문서 원문\n\n${docs}`,
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  ];
}

function extractText(response) {
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  if (!text) {
    throw new Error(`Claude returned no text (stop_reason: ${response.stop_reason})`);
  }
  return text;
}

function estimateCost(model, usage) {
  const price = PRICING[model];
  if (!price) return null;
  const usd =
    (usage.input_tokens * price.input +
      (usage.cache_read_input_tokens ?? 0) * price.input * 0.1 +
      (usage.cache_creation_input_tokens ?? 0) * price.input * 2 +
      usage.output_tokens * price.output) /
    1_000_000;
  return { usd: Number(usd.toFixed(6)), krw: Math.round(usd * KRW_PER_USD) };
}

async function runClaudeMessage(params) {
  const client = await getClient();
  const model = params.model || DEFAULT_MODEL;

  const response = await client.messages.create({
    model,
    max_tokens: 4096,
    thinking: { type: "adaptive" },
    system: buildSystem(),
    messages: [{ role: "user", content: params.message }],
  });

  const usage = {
    input_tokens: response.usage.input_tokens,
    cache_read_input_tokens: response.usage.cache_read_input_tokens,
    cache_creation_input_tokens: response.usage.cache_creation_input_tokens,
    output_tokens: response.usage.output_tokens,
  };

  return {
    response: extractText(response),
    usage: { model, ...usage, estimated_cost: estimateCost(model, usage) },
  };
}

module.exports = { runClaudeMessage };
