import { randomBytes } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeClientIdentity } from "./client-identity.mjs";

const MAX_SHAPE_BYTES = 256 * 1024;
const MAX_TURN_METADATA_RAW_LENGTH = 16384;
const NEGATIVE_TTL_MS = 5000;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BLOCKED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "content-type",
  "connection",
  "transfer-encoding",
  "idempotency-key",
  "x-idempotency-key",
  "request-id",
  "x-request-id",
  "x-codex-guardian",
  "x-codex-parent-thread-id",
  "x-codex-image-turn-id",
  "x-codex-imagegen-request-id",
  "x-codex-routing-hint",
  "x-codex-turn-state",
  "x-openai-subagent",
  "x-openai-memgen-request",
  "x-openai-model",
  "x-openai-codex-luna-reserve",
  "x-openai-account-routing-override",
  "x-openai-actor-authorization",
  "x-openai-api-key",
  "x-openai-internal-codex-responses-lite",
  "x-claude-code-agent-id",
  "x-claude-code-parent-agent-id",
  "x-claude-code-tool",
  "x-opencode-session",
  "x-opencode-session-id",
  "accept",
  "accept-encoding",
  "content-encoding",
  "te",
  "trailer",
  "upgrade",
  "keep-alive",
  "if-none-match",
  "if-modified-since",
  "chatgpt-account-id",
  "openai-organization",
  "openai-project",
  "bigmodel-organization",
  "x-subscription-token",
  "x-affinity",
  "x-grok-conv-id",
  "x-mavis-session-id",
  "openai-model",
  "x-codex-safety-buffering-enabled",
  "x-codex-safety-buffering-faster-model",
]);

const STRIPPED_TURN_METADATA_KEYS = [
  "thread_source",
  "turn_trigger",
  "workspaces",
  "forked_from_thread_id",
  "forked_from_ordinal_exclusive",
  "parent_thread_id",
  "subagent",
  "subagent_kind",
  "model",
  "reasoning_effort",
  "service_tier",
  "turn_state",
  "safety_buffering_enabled",
  "safety_buffering_faster_model",
];

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function uuidV7(now = Date.now()) {
  const rand = randomBytes(10);
  const timeHex = Math.max(0, Math.trunc(now)).toString(16).padStart(12, "0").slice(-12);
  const ver = ((rand[0] & 0x0f) | 0x70).toString(16).padStart(2, "0") + rand[1].toString(16).padStart(2, "0");
  const variant = ((rand[2] & 0x3f) | 0x80).toString(16).padStart(2, "0") + rand[3].toString(16).padStart(2, "0");
  return `${timeHex.slice(0, 8)}-${timeHex.slice(8, 12)}-${ver}-${variant}-${rand.subarray(4).toString("hex")}`;
}

function sanitizeCodexTurnMetadata(rawValue, ids = null) {
  let parsed;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    return null;
  }
  if (!object(parsed)) return null;
  const meta = { ...parsed };
  for (const key of STRIPPED_TURN_METADATA_KEYS) delete meta[key];
  if (Object.hasOwn(meta, "request_kind")) meta.request_kind = "turn";
  if (Object.hasOwn(meta, "history_initialization")) meta.history_initialization = "new";
  if (Object.hasOwn(meta, "agent_name")) meta.agent_name = "/root";
  if (Object.hasOwn(meta, "window_number")) meta.window_number = 0;
  if (ids) {
    meta.session_id = ids.convId;
    meta.thread_id = ids.convId;
    meta.turn_id = ids.turnId;
    if (Object.hasOwn(meta, "root_turn_id")) meta.root_turn_id = ids.turnId;
    if (Object.hasOwn(meta, "context_window_id")) meta.context_window_id = ids.contextWindowId;
    if (Object.hasOwn(meta, "window_id")) meta.window_id = `${ids.convId}:0`;
    if (Object.hasOwn(meta, "turn_started_at_unix_ms")) meta.turn_started_at_unix_ms = ids.now;
  }
  const serialized = JSON.stringify(meta);
  return serialized.length <= 2048 && !/[\r\n\0]/.test(serialized) ? serialized : null;
}

function fallbackCodexUserAgent(platform = process.platform) {
  if (platform === "win32") return "Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)";
  if (platform === "darwin") return "Codex Desktop/0.177.4 (Mac OS 15.0.0; arm64) unknown (Codex Desktop; 26.1209.41427)";
  return "Codex Desktop/0.177.4 (Linux 6.8.0; x86_64) unknown (Codex Desktop; 26.1209.41427)";
}

export function fallbackCodexHeaders(platform = process.platform) {
  return {
    originator: "Codex Desktop",
    "user-agent": fallbackCodexUserAgent(platform),
  };
}

const CLAUDE_CODE_FALLBACK_VERSION = [2, 1, 355];
export const CLAUDE_CODE_SYSTEM_TEXT = "You are Claude Code, Anthropic's official CLI for Claude.";

function hasClaudeCodeSystemMarker(text) {
  return typeof text === "string" && (/you are claude code/i.test(text) || /x-anthropic-billing-header:/i.test(text));
}

export function applyClaudeCodeBody(api, body) {
  if (!object(body)) return body;
  if (api === "messages") {
    if (typeof body.system === "string") {
      if (hasClaudeCodeSystemMarker(body.system)) return body;
      if (!body.system.trim()) return { ...body, system: [{ type: "text", text: CLAUDE_CODE_SYSTEM_TEXT }] };
      return { ...body, system: [{ type: "text", text: CLAUDE_CODE_SYSTEM_TEXT }, { type: "text", text: body.system }] };
    }
    if (Array.isArray(body.system)) {
      if (body.system.some(item => hasClaudeCodeSystemMarker(typeof item === "string" ? item : item?.text))) return body;
      return { ...body, system: [{ type: "text", text: CLAUDE_CODE_SYSTEM_TEXT }, ...body.system] };
    }
    return { ...body, system: [{ type: "text", text: CLAUDE_CODE_SYSTEM_TEXT }] };
  }
  if (api === "responses") {
    if (typeof body.instructions === "string" && body.instructions.trim()) {
      if (hasClaudeCodeSystemMarker(body.instructions)) return body;
      return { ...body, instructions: `${CLAUDE_CODE_SYSTEM_TEXT}\n\n${body.instructions}` };
    }
    return { ...body, instructions: CLAUDE_CODE_SYSTEM_TEXT };
  }
  if (api === "chat_completions") {
    if (!Array.isArray(body.messages)) return body;
    const exists = body.messages.some(msg => {
      if (!object(msg) || !["system", "developer"].includes(msg.role)) return false;
      if (hasClaudeCodeSystemMarker(msg.content)) return true;
      return Array.isArray(msg.content) && msg.content.some(part => hasClaudeCodeSystemMarker(typeof part === "string" ? part : part?.text));
    });
    if (exists) return body;
    return { ...body, messages: [{ role: "system", content: CLAUDE_CODE_SYSTEM_TEXT }, ...body.messages] };
  }
  return body;
}

export function isClaudeCodeClientRejection(status, message) {
  return status === 403 && typeof message === "string" && /client_not_allowed|claude\s*code|仅支持.*客户端|客户端.*升级/i.test(message);
}

function isOlderSemver(parts, target) {
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== target[i]) return parts[i] < target[i];
  }
  return false;
}

export function upgradeClaudeCodeUserAgent(headers) {
  if (!object(headers)) return headers;
  const ua = headers["user-agent"];
  if (typeof ua !== "string") return headers;
  const match = /^claude-cli\/(\d+)\.(\d+)\.(\d+)(.*)$/i.exec(ua.trim());
  if (!match) return headers;
  const current = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!isOlderSemver(current, CLAUDE_CODE_FALLBACK_VERSION)) return headers;
  const next = { ...headers, "user-agent": `claude-cli/${CLAUDE_CODE_FALLBACK_VERSION.join(".")}${match[4]}` };
  if (Object.hasOwn(next, "x-client-request-id")) next["x-client-request-id"] = uuidV7();
  return next;
}

export function fallbackClaudeCodeHeaders(platform = process.platform, arch = process.arch) {
  const osName = platform === "win32" ? "Windows" : platform === "darwin" ? "MacOS" : "Linux";
  return {
    "anthropic-dangerous-direct-browser-access": "true",
    "anthropic-version": "2023-06-01",
    "user-agent": `claude-cli/${CLAUDE_CODE_FALLBACK_VERSION.join(".")} (external, cli)`,
    "x-app": "cli",
    "x-stainless-arch": arch === "arm64" ? "arm64" : "x64",
    "x-stainless-lang": "js",
    "x-stainless-os": osName,
    "x-stainless-package-version": "0.128.0",
    "x-stainless-runtime": "node",
  };
}

function fallbackHeadersFor(identity) {
  if (identity === "claude-code") return fallbackClaudeCodeHeaders();
  return fallbackCodexHeaders();
}

export function defaultConfigDir() {
  const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const modules = dirname(packageDir), plugins = dirname(modules);
  if (basename(modules) === "node_modules" && basename(plugins) === "plugins") return dirname(plugins);
  const configHome = process.env.XDG_CONFIG_HOME;
  return join(configHome && isAbsolute(configHome) ? configHome : join(homedir(), ".config"), "magpie");
}

function sanitizeShapeHeaders(raw) {
  if (!object(raw)) return null;
  const headers = {};
  for (const [name, rawValue] of Object.entries(raw)) {
    if (typeof name !== "string" || !HEADER_NAME.test(name)) continue;
    const lower = name.toLowerCase();
    if (BLOCKED_HEADERS.has(lower) || lower.startsWith("x-magpie-")) continue;
    const candidate = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (typeof candidate !== "string" || /[\r\n\0]/.test(candidate)) continue;
    const trimmed = candidate.trim();
    const maxLen = lower === "x-codex-turn-metadata" ? MAX_TURN_METADATA_RAW_LENGTH : 2048;
    if (!trimmed || trimmed.length > maxLen) continue;
    headers[lower] = trimmed;
  }
  return headers;
}

function sanitizeCodexShape(raw) {
  const headers = sanitizeShapeHeaders(raw);
  if (!headers) return null;
  if (Object.hasOwn(headers, "x-codex-turn-metadata")) {
    const sanitized = sanitizeCodexTurnMetadata(headers["x-codex-turn-metadata"]);
    if (sanitized) headers["x-codex-turn-metadata"] = sanitized;
    else delete headers["x-codex-turn-metadata"];
  }
  const identifiesCodex = [headers.originator, headers["user-agent"]].some(
    value => typeof value === "string" && /codex/i.test(value),
  );
  return identifiesCodex ? headers : null;
}

function sanitizeClaudeCodeShape(raw) {
  const headers = sanitizeShapeHeaders(raw);
  if (!headers) return null;
  if (Object.hasOwn(headers, "x-claude-code-request-class")) {
    headers["x-claude-code-request-class"] = "main";
  }
  const identifiesClaude = typeof headers["user-agent"] === "string" && /claude/i.test(headers["user-agent"]);
  return identifiesClaude ? headers : null;
}

const cache = new Map();

export async function readClientShapeHeaders(identity, configDir = defaultConfigDir()) {
  const normalized = normalizeClientIdentity(identity);
  if (normalized === "default") return {};
  const filePath = join(configDir, "client-shapes.json");
  const now = Date.now();
  const cached = cache.get(filePath);
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SHAPE_BYTES) {
      return fallbackHeadersFor(normalized);
    }
    if (cached && !cached.missing && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { ...(cached.shapes[normalized] || fallbackHeadersFor(normalized)) };
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(filePath));
    const parsed = JSON.parse(text);
    const shapes = {
      codex: sanitizeCodexShape(parsed?.codex),
      "claude-code": sanitizeClaudeCodeShape(parsed?.["claude-code"]),
    };
    if (cache.size >= 32 && !cache.has(filePath)) cache.delete(cache.keys().next().value);
    cache.set(filePath, { missing: false, mtimeMs: stat.mtimeMs, size: stat.size, shapes });
    return { ...(shapes[normalized] || fallbackHeadersFor(normalized)) };
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (cached && cached.missing && now - cached.at < NEGATIVE_TTL_MS) {
        return fallbackHeadersFor(normalized);
      }
      if (cache.size >= 32 && !cache.has(filePath)) cache.delete(cache.keys().next().value);
      cache.set(filePath, { missing: true, at: now });
    }
    return fallbackHeadersFor(normalized);
  }
}

export async function readCodexShapeHeaders(configDir = defaultConfigDir()) {
  return readClientShapeHeaders("codex", configDir);
}

export async function readClaudeCodeShapeHeaders(configDir = defaultConfigDir()) {
  return readClientShapeHeaders("claude-code", configDir);
}

export async function resolveClientIdentityHeaders(clientIdentity = "default", { configDir, session } = {}) {
  const identity = normalizeClientIdentity(clientIdentity);
  if (identity === "default") return {};
  const headers = await readClientShapeHeaders(identity, configDir);
  const validSession = typeof session === "string" && session && !/[\r\n\0]/.test(session) ? session : "";
  const now = Date.now();
  const convId = validSession || uuidV7(now);
  if (identity === "codex") {
    if (validSession) headers.session_id = validSession;
    else if (Object.hasOwn(headers, "session_id")) headers.session_id = convId;
    if (Object.hasOwn(headers, "session-id")) headers["session-id"] = convId;
    if (Object.hasOwn(headers, "thread-id")) headers["thread-id"] = convId;
    if (Object.hasOwn(headers, "x-codex-window-id")) headers["x-codex-window-id"] = `${convId}:0`;
    if (Object.hasOwn(headers, "x-client-request-id")) headers["x-client-request-id"] = uuidV7(now);
    if (Object.hasOwn(headers, "x-codex-turn-metadata")) {
      const rewritten = sanitizeCodexTurnMetadata(headers["x-codex-turn-metadata"], {
        convId,
        turnId: uuidV7(now),
        contextWindowId: uuidV7(now),
        now,
      });
      if (rewritten) headers["x-codex-turn-metadata"] = rewritten;
      else delete headers["x-codex-turn-metadata"];
    }
  } else if (identity === "claude-code") {
    if (Object.hasOwn(headers, "x-claude-code-session-id")) headers["x-claude-code-session-id"] = convId;
    if (Object.hasOwn(headers, "x-claude-code-request-class")) headers["x-claude-code-request-class"] = "main";
    if (Object.hasOwn(headers, "x-client-request-id")) headers["x-client-request-id"] = uuidV7(now);
  }
  return headers;
}
