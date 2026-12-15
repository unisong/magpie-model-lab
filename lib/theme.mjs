export const THEME_MODES = Object.freeze(["auto", "light", "dark"]);

export const THEME_MODE_LABELS = Object.freeze({
  auto: "跟随系统",
  light: "浅色",
  dark: "深色",
});

export const THEME_MODE_CHOICES = Object.freeze([
  ["auto", "跟随系统（默认）"],
  ["light", "固定浅色"],
  ["dark", "固定深色"],
]);

const defaultInvalid = message => Object.assign(new Error(message), { status: 400 });

export function normalizeThemeMode(value, { invalid = defaultInvalid } = {}) {
  if (value === undefined || value === null || value === "") return "auto";
  if (typeof value === "string" && THEME_MODES.includes(value)) return value;
  throw invalid("主题设置无效");
}

export function resolveEffectiveDark(mode, { autoDark = false } = {}) {
  if (mode === "dark") return true;
  if (mode === "light") return false;
  return Boolean(autoDark);
}

export function nextThemeMode(mode, { autoDark = false } = {}) {
  const current = THEME_MODES.includes(mode) ? mode : "auto";
  if (autoDark) {
    return current === "auto" ? "light" : current === "light" ? "dark" : "auto";
  }
  return current === "auto" ? "dark" : current === "dark" ? "light" : "auto";
}

export function themeButtonLabel(mode, { dark = false, autoDark = dark } = {}) {
  const current = THEME_MODES.includes(mode) ? mode : "auto";
  const next = nextThemeMode(current, { autoDark });
  const nextLabel = THEME_MODE_LABELS[next];
  if (current === "auto") {
    return `主题：跟随系统（当前${dark ? "深色" : "浅色"}），点击切换为${nextLabel}`;
  }
  return `主题：固定${THEME_MODE_LABELS[current]}，点击切换为${nextLabel}`;
}
