export const CLIENT_IDENTITIES = Object.freeze(["default", "codex", "claude-code"]);

export const CLIENT_IDENTITY_LABELS = Object.freeze({
  default: "默认",
  codex: "Codex",
  "claude-code": "Claude Code",
});

export const CLIENT_IDENTITY_CHOICES = Object.freeze([
  ["default", "默认"],
  ["codex", "Codex"],
  ["claude-code", "Claude Code"],
]);

export const CLIENT_IDENTITY_HELP = Object.freeze({
  default: "",
  codex: "复用 Magpie 的 Codex 身份头（同供应商“以 Codex 身份测试”），适用限制 Codex 客户端渠道。",
  "claude-code": "复用 Magpie 的 Claude Code 身份头（claude-cli / X-Stainless）并在需要时补齐 Claude Code 系统身份块，适用限制 Claude Code 客户端渠道。",
});

const defaultInvalid = message => Object.assign(new Error(message), { status: 400 });

export function normalizeClientIdentity(value, { invalid = defaultInvalid } = {}) {
  if (value === undefined || value === null || value === "") return "default";
  if (typeof value === "string" && CLIENT_IDENTITIES.includes(value)) return value;
  throw invalid("客户端身份无效");
}

export function readClientIdentity(record) {
  return typeof record?.clientIdentity === "string" && CLIENT_IDENTITIES.includes(record.clientIdentity)
    ? record.clientIdentity
    : "default";
}

export function clientIdentityField(value, options) {
  const identity = normalizeClientIdentity(value, options);
  return identity === "default" ? {} : { clientIdentity: identity };
}

export function clientIdentityLabel(value) {
  return CLIENT_IDENTITY_LABELS[readClientIdentity({ clientIdentity: value })];
}

export function clientIdentityHelp(value) {
  return CLIENT_IDENTITY_HELP[readClientIdentity({ clientIdentity: value })];
}

export function isClaudeSeriesModel(model) {
  const id = typeof model === "string" ? model : (typeof model?.id === "string" ? model.id : "");
  const rawId = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
  let shortName = typeof model === "object" && model !== null && typeof model.name === "string" ? model.name : "";
  if (shortName) {
    const provider = typeof model.providerName === "string" && model.providerName || (typeof model.provider === "string" ? model.provider : "");
    const suffix = provider ? ` · ${provider}` : "";
    if (suffix && shortName.endsWith(suffix)) shortName = shortName.slice(0, -suffix.length);
    else if (shortName === id) shortName = rawId;
  }
  return /claude/i.test(rawId) || /claude/i.test(shortName);
}

export function autoClientIdentityForModel(model) {
  return isClaudeSeriesModel(model) ? "claude-code" : "";
}
