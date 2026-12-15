import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeClientIdentity } from "./client-identity.mjs";

const MAX_SHAPE_BYTES = 256 * 1024;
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
]);

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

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

export function fallbackClaudeCodeHeaders(platform = process.platform, arch = process.arch) {
  const osName = platform === "win32" ? "Windows" : platform === "darwin" ? "MacOS" : "Linux";
  return {
    "anthropic-dangerous-direct-browser-access": "true",
    "anthropic-version": "2023-06-01",
    "user-agent": "claude-cli/2.1.337 (external, cli)",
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
    if (!trimmed || trimmed.length > 2048) continue;
    headers[lower] = trimmed;
  }
  return headers;
}

function sanitizeCodexShape(raw) {
  const headers = sanitizeShapeHeaders(raw);
  if (!headers) return null;
  const identifiesCodex = [headers.originator, headers["user-agent"]].some(
    value => typeof value === "string" && /codex/i.test(value),
  );
  return identifiesCodex ? headers : null;
}

function sanitizeClaudeCodeShape(raw) {
  const headers = sanitizeShapeHeaders(raw);
  if (!headers) return null;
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
    cache.set(filePath, { missing: false, mtimeMs: stat.mtimeMs, size: stat.size, shapes });
    return { ...(shapes[normalized] || fallbackHeadersFor(normalized)) };
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (cached && cached.missing && now - cached.at < NEGATIVE_TTL_MS) {
        return fallbackHeadersFor(normalized);
      }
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
  if (identity === "codex" && typeof session === "string" && session && !/[\r\n\0]/.test(session)) {
    headers.session_id = session;
  }
  return headers;
}
