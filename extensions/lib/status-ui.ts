import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { formatReviewModelDisplay, shortModelLabel, type ActiveReviewStatusInfo } from "./reviewer.ts";

export interface StatusTheme {
  fg(color: ThemeColor, text: string): string;
  bg(color: ThemeBg, text: string): string;
  bold(text: string): string;
}

const PLAIN_THEME: StatusTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
};

function resolveTheme(theme: Theme | StatusTheme | undefined): StatusTheme {
  return theme ?? PLAIN_THEME;
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

export function formatStatusPill(
  theme: Theme | StatusTheme | undefined,
  bg: ThemeBg,
  content: string,
): string {
  const t = resolveTheme(theme);
  return t.bg(bg, ` ${content} `);
}

export function formatToggleStatus(
  theme: Theme | StatusTheme | undefined,
  label: string,
  enabled: boolean,
): string {
  const t = resolveTheme(theme);
  if (enabled) {
    return formatStatusPill(
      t,
      "toolPendingBg",
      `${t.fg("success", "●")} ${t.fg("muted", label)} ${t.fg("success", "on")}`,
    );
  }
  return formatStatusPill(
    t,
    "toolPendingBg",
    `${t.fg("dim", "○")} ${t.fg("dim", label)} ${t.fg("dim", "off")}`,
  );
}

export type LiteLlmStatusState =
  | { kind: "inactive" }
  | { kind: "model"; id: string }
  | { kind: "auto" }
  | { kind: "routed"; id: string; fallback: boolean };

export function formatLiteLlmStatus(
  theme: Theme | StatusTheme | undefined,
  state: LiteLlmStatusState,
): string {
  const t = resolveTheme(theme);
  if (state.kind === "inactive") {
    return formatStatusPill(
      t,
      "toolPendingBg",
      `${t.fg("dim", "○")} ${t.fg("dim", "LiteLLM")} ${t.fg("dim", "inactive")}`,
    );
  }
  if (state.kind === "model") {
    return formatStatusPill(
      t,
      "toolPendingBg",
      `${t.fg("mdLink", "●")} ${t.fg("muted", "LiteLLM")} ${t.fg("text", state.id)}`,
    );
  }
  if (state.kind === "auto") {
    return formatStatusPill(
      t,
      "toolPendingBg",
      `${t.fg("accent", "⇄")} ${t.fg("muted", "LiteLLM")} ${t.fg("accent", "auto")}`,
    );
  }
  const arrow = `${t.fg("accent", "auto")}${t.fg("dim", " → ")}${t.fg("text", state.id)}`;
  if (state.fallback) {
    return formatStatusPill(
      t,
      "searchMatchBg",
      `${t.fg("warning", "⇄")} ${t.fg("muted", "LiteLLM")} ${arrow} ${t.fg("warning", "(fallback)")}`,
    );
  }
  return formatStatusPill(
    t,
    "toolPendingBg",
    `${t.fg("accent", "⇄")} ${t.fg("muted", "LiteLLM")} ${arrow}`,
  );
}

function formatStyledRoute(t: StatusTheme, route: string): string {
  const arrowIdx = route.indexOf(" → ");
  if (arrowIdx !== -1) {
    const left = route.slice(0, arrowIdx);
    const right = route.slice(arrowIdx + 3);
    return `${t.fg("accent", left)}${t.fg("dim", " → ")}${t.fg("text", right)}`;
  }
  return t.fg("accent", route);
}

/** Trailing " [level]" for a status pill, or "" when no level is configured. */
function thinkingBadge(t: StatusTheme, level: string | undefined): string {
  return level ? ` ${t.fg("dim", `[${level}]`)}` : "";
}

export function formatReviewerStatusPill(
  theme: Theme | StatusTheme | undefined,
  configuredModel: string | undefined,
  activeCount: number,
  activeReviews?: readonly ActiveReviewStatusInfo[],
  thinking?: string,
): string {
  const t = resolveTheme(theme);

  if (activeCount > 0) {
    const routeLabels: string[] = [];
    if (activeReviews && activeReviews.length > 0) {
      for (const item of activeReviews) {
        const requestedShort = item.requestedModel ? shortModelLabel(item.requestedModel) : undefined;
        const resolvedShort = item.resolvedModel ? shortModelLabel(item.resolvedModel) : undefined;
        const isRouted =
          Boolean(item.isRouterModel) ||
          requestedShort === "auto" ||
          Boolean(resolvedShort && requestedShort && resolvedShort !== requestedShort);
        if (isRouted) {
          const label = formatReviewModelDisplay(item.requestedModel, item.resolvedModel, item.isRouterModel);
          if (!routeLabels.includes(label)) routeLabels.push(label);
        }
      }
    }

    const prefix = `${t.fg("warning", "◉")} ${t.fg("muted", "Reviewer")}`;
    if (routeLabels.length > 0) {
      const styledRoutes = routeLabels.map((r) => formatStyledRoute(t, r)).join(t.fg("dim", ", "));
      const detail =
        activeCount > 1
          ? `${t.fg("dim", "(")}${t.fg("warning", String(activeCount))}${t.fg("dim", " · ")}${styledRoutes}${t.fg("dim", ")…")}`
          : `${t.fg("dim", "(")}${styledRoutes}${t.fg("dim", ")…")}`;
      return formatStatusPill(t, "customMessageBg", `${prefix} ${t.fg("warning", "reviewing")} ${detail}`);
    }

    const suffix =
      activeCount > 1
        ? `${t.fg("warning", "reviewing")} ${t.fg("dim", "(")}${t.fg("warning", String(activeCount))}${t.fg("dim", ")…")}`
        : t.fg("warning", "reviewing…");
    return formatStatusPill(t, "customMessageBg", `${prefix} ${suffix}`);
  }

  const label = shortModelLabel(configuredModel);
  if (!configuredModel) {
    return formatStatusPill(
      t,
      "toolPendingBg",
      `${t.fg("dim", "◎")} ${t.fg("muted", "Reviewer")} ${t.fg("dim", label)}`,
    );
  }
  if (label === "auto") {
    return formatStatusPill(
      t,
      "toolPendingBg",
      `${t.fg("accent", "◎")} ${t.fg("muted", "Reviewer")} ${t.fg("accent", "auto")}`,
    );
  }
  return formatStatusPill(
    t,
    "toolPendingBg",
    `${t.fg("mdLink", "◎")} ${t.fg("muted", "Reviewer")} ${t.fg("text", label)}${thinkingBadge(t, thinking)}`,
  );
}

export function formatAdvisorStatusPill(
  theme: Theme | StatusTheme | undefined,
  enabled: boolean,
  modelLabel: string,
  hasError = false,
  thinking?: string,
): string {
  const t = resolveTheme(theme);
  if (!enabled) {
    return formatStatusPill(
      t,
      "toolPendingBg",
      `${t.fg("dim", "○")} ${t.fg("dim", "Advisor")} ${t.fg("dim", "off")}`,
    );
  }
  const warning = hasError ? ` ${t.fg("warning", "⚠")}` : "";
  return formatStatusPill(
    t,
    "toolPendingBg",
    `${t.fg("accent", "◎")} ${t.fg("muted", "Advisor")} ${t.fg("text", modelLabel)}${thinkingBadge(t, thinking)}${warning}`,
  );
}
