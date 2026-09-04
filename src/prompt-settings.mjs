const MAX_PROMPT_TEXT_BYTES = 8 * 1024;
const DEFAULT_CODEX_MODEL = "gpt-5.6-luna";
const CODEX_MODEL_OPTIONS = Object.freeze([
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
]);
const DEFAULT_CODEX_REASONING_EFFORT = "high";
const CODEX_REASONING_EFFORTS_BY_MODEL = Object.freeze({
  "gpt-5.6-luna": Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  "gpt-5.6-sol": Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  "gpt-5.6-terra": Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  "gpt-5.5": Object.freeze(["none", "low", "medium", "high", "xhigh"]),
  "gpt-5.4": Object.freeze(["none", "low", "medium", "high", "xhigh"]),
  "gpt-5.4-mini": Object.freeze(["none", "low", "medium", "high", "xhigh"]),
});
const CODEX_REASONING_EFFORT_OPTIONS = Object.freeze([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function reasoningEffortOptionsForModel(model) {
  return CODEX_REASONING_EFFORTS_BY_MODEL[model] || CODEX_REASONING_EFFORT_OPTIONS;
}

function normalizeCodexReasoningEffort(value, model = DEFAULT_CODEX_MODEL) {
  const candidate = value === undefined || value === null ? "" : String(value).trim();
  const options = reasoningEffortOptionsForModel(model);
  return options.includes(candidate)
    ? candidate
    : DEFAULT_CODEX_REASONING_EFFORT;
}

const DEFAULT_HELP_MESSAGE = [
  "**사용법**",
  "채널·그룹 대화에서는 봇을 멘션한 뒤 아래 명령을 입력합니다. `@bot`은 예시 표기입니다.",
  "",
  "**기본 질문**",
  "- `@bot --help`",
  "  이 도움말을 표시합니다.",
  "- `@bot <질문>`",
  "  정책서를 기준으로 정책과 동작을 설명합니다.",
  "",
  "**코드 함께 확인**",
  "- `@bot -f <질문>`",
  "  정책서와 frontend 로직을 함께 확인합니다.",
  "- `@bot -b <질문>`",
  "  정책서와 backend 로직을 함께 확인합니다.",
  "- `@bot -f -b <질문>`",
  "  정책서와 frontend·backend 로직을 함께 확인합니다.",
  "",
  "**정책 커밋 검토 (관리용)**",
  "- `@bot -c <commit SHA>`",
  "  해당 정책 커밋의 변경 내용을 정리합니다.",
  "- `@bot -c <commit SHA> <질문>`",
  "  해당 정책 커밋을 기준으로 질문에 답합니다.",
  "",
  "**질문 예시**",
  "- `@bot 회원가입 정책과 현재 동작이 어떻게 연결되는지 설명해줘`",
].join("\n");

function helpMessage(helpText = DEFAULT_HELP_MESSAGE, projectHelpAppendix = "") {
  const base = String(helpText || DEFAULT_HELP_MESSAGE).trim();
  const appendix = String(projectHelpAppendix || "").trim();
  return appendix
    ? `${base}\n\n**이 프로젝트 추가 안내**\n${appendix}`
    : base;
}

export {
  CODEX_MODEL_OPTIONS,
  CODEX_REASONING_EFFORTS_BY_MODEL,
  CODEX_REASONING_EFFORT_OPTIONS,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_REASONING_EFFORT,
  DEFAULT_HELP_MESSAGE,
  MAX_PROMPT_TEXT_BYTES,
  normalizeCodexReasoningEffort,
  reasoningEffortOptionsForModel,
  helpMessage,
};
