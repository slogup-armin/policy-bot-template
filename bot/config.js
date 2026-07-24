const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(REPO_ROOT, "bot.config.json");

const defaults = {
  botName: "정책 봇",
  shortDescription: "사내 문서 Q&A 봇. 근거 문서·섹션을 인용해 답변합니다.",
  registerPhrase: "알림채널등록",
  model: "claude-sonnet-5",
  knowledgeDir: "knowledge",
  instructionsPath: "instructions.md",
};

let cached = null;
function loadConfig() {
  if (!cached) {
    let file = {};
    try {
      file = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch {
      // config 없으면 기본값
    }
    cached = { ...defaults, ...file, REPO_ROOT };
  }
  return cached;
}

module.exports = { loadConfig, REPO_ROOT };
