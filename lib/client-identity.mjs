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
  "claude-code": "复用 Magpie 的 Claude Code 身份头（claude-cli / X-Stainless），适用限制 Claude Code 客户端渠道。",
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
