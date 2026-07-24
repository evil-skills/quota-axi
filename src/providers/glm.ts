import { homedir } from "node:os";
import { join } from "node:path";
import { readCachedProvider } from "../cache.js";
import { readJsonFileResult, type JsonFileReadResult } from "../lib/fs.js";
import { clampPercent, nowIso, retryAfterToIso } from "../lib/time.js";
import type {
  AuthProviderReport,
  AuthSourceReport,
  ProviderAdapter,
  ProviderOptions,
  ProviderQuota,
  QuotaWindow,
  SourceAttempt,
} from "../types.js";
import {
  failedProvider,
  sourceNames,
  staleFromCache,
  statusFromError,
  successProvider,
  withRemaining,
} from "./common.js";

// glm is the Claude Code harness pointed at the Z.AI (Zhipu) GLM Coding Plan
// subscription under a redirected config dir (default ~/.glm). Unlike Anthropic,
// Z.AI has no OAuth: Claude Code stores a long-lived API key as
// ANTHROPIC_AUTH_TOKEN (and ANTHROPIC_BASE_URL) in settings.json `env`, and Z.AI
// exposes remaining quota through its own first-party monitor endpoint - the
// same read-only GET Z.AI's bundled `glm-plan-usage` plugin calls. The adapter
// never sends the key anywhere except that single Z.AI host.
const DEFAULT_BASE_URL = "https://api.z.ai/api/anthropic";
const QUOTA_PATH = "/api/monitor/usage/quota/limit";
const API_TIMEOUT_MS = 15_000;
const FIVE_HOUR_SECONDS = 18_000;
const SOURCE_NAME = "settings-json";

type GlmCredentials = {
  authToken: string;
  baseUrl: string;
};

type CredentialState =
  | {
      status: "available";
      credentials: GlmCredentials;
      source: AuthSourceReport;
    }
  | { status: "missing" | "invalid"; source: AuthSourceReport };

type GlmProfileLocations = {
  settingsFile: string;
};

export const glmAdapter: ProviderAdapter = {
  id: "glm",
  label: "GLM",
  fetchQuota,
  inspectAuth,
};

export async function fetchQuota(
  _options: ProviderOptions,
): Promise<ProviderQuota> {
  const attempts: SourceAttempt[] = [];
  let finalError: string;
  let retryAfter: string | undefined;

  const credentialState = readCredentialState();
  if (credentialState.status === "available") {
    attempts.push({ source: "api", status: "failed" });
    try {
      const quota = await fetchGlmQuota(credentialState.credentials);
      attempts[attempts.length - 1] = { source: "api", status: "success" };
      return successProvider({
        provider: "glm",
        label: "GLM",
        source: "api",
        plan: quota.plan,
        windows: quota.windows,
        refreshedAt: quota.refreshedAt,
        sourcesTried: sourceNames(attempts),
        attempts,
      });
    } catch (error) {
      finalError = errorMessage(error);
      attempts[attempts.length - 1] = {
        source: "api",
        status: "failed",
        error: finalError,
      };
      if (error instanceof RateLimitError) retryAfter = error.retryAfter;
    }
  } else {
    attempts.push({
      source: SOURCE_NAME,
      status: "skipped",
      error: `credentials_${credentialState.status}`,
    });
    finalError = "GLM sign-in required";
  }

  const cached = readCachedProvider("glm");
  if (cached) {
    return staleFromCache(cached, finalError, sourceNames(attempts), attempts);
  }

  return failedProvider({
    provider: "glm",
    label: "GLM",
    status: retryAfter ? "rate_limited" : statusFromError(finalError),
    error: finalError,
    retryAfter,
    sourcesTried: sourceNames(attempts),
    attempts,
  });
}

export async function inspectAuth(
  _options: ProviderOptions,
): Promise<AuthProviderReport> {
  return { provider: "glm", sources: [readCredentialState().source] };
}

// Z.AI wraps the payload as { code, msg, data: { limits: [...], level } }.
// `level` is the Coding Plan tier (e.g. "max"). Each limit carries a `type`
// discriminator and a `percentage` that is percent USED (confirmed against the
// live endpoint: currentValue/usage matches percentage, not its complement).
export function normalizeGlmQuota(raw: unknown):
  | {
      plan?: string;
      windows: QuotaWindow[];
      refreshedAt: string;
    }
  | undefined {
  const outer = objectValue(raw);
  const data = objectValue(outer?.data) ?? outer;
  const limits = data?.limits;
  if (!Array.isArray(limits)) return undefined;
  const windows: QuotaWindow[] = [];
  for (const item of limits) {
    const window = normalizeGlmLimit(item);
    if (window) windows.push(window);
  }
  const plan = stringValue(data?.level);
  // No windows and no plan means there is no usable Z.AI quota signal; do not
  // invent one.
  if (windows.length === 0 && !plan) return undefined;
  return { ...(plan ? { plan } : {}), windows, refreshedAt: nowIso() };
}

// Z.AI's own plugin labels TOKENS_LIMIT as "Token usage(5 Hour)" and TIME_LIMIT
// as "MCP usage(1 Month)"; other future limit types pass through honestly as
// unknown windows instead of being forced into a known identity.
function normalizeGlmLimit(raw: unknown): QuotaWindow | undefined {
  const item = objectValue(raw);
  if (!item) return undefined;
  const type = stringValue(item.type);
  const percentUsed = numberValue(item.percentage);
  if (type === undefined || percentUsed === undefined) return undefined;
  const resetsAt = resetIso(item.nextResetTime);

  if (type === "TOKENS_LIMIT") {
    return withRemaining({
      id: "five_hour",
      label: "session",
      kind: "session",
      percentUsed: clampPercent(percentUsed),
      resetsAt,
      windowSeconds: FIVE_HOUR_SECONDS,
    });
  }
  if (type === "TIME_LIMIT") {
    return withRemaining({
      id: "monthly",
      label: "month",
      kind: "monthly",
      percentUsed: clampPercent(percentUsed),
      resetsAt,
    });
  }
  const fallbackId = type.toLowerCase();
  return withRemaining({
    id: fallbackId,
    label: fallbackId,
    kind: "unknown",
    percentUsed: clampPercent(percentUsed),
    resetsAt,
  });
}

async function fetchGlmQuota(credentials: GlmCredentials): Promise<{
  plan?: string;
  windows: QuotaWindow[];
  refreshedAt: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const response = await fetch(quotaLimitUrl(credentials.baseUrl), {
      method: "GET",
      headers: {
        // Z.AI's monitor endpoint takes the API key raw, with no "Bearer" prefix
        // (unlike its documented /api/paas/v4 model API).
        Authorization: credentials.authToken,
        "Accept-Language": "en-US,en",
        "Content-Type": "application/json",
        accept: "application/json",
      },
      signal: controller.signal,
    });
    rejectUnusableResponse(response);
    const quota = normalizeGlmQuota(await response.json());
    if (!quota) throw new Error("GLM quota unavailable");
    return quota;
  } finally {
    clearTimeout(timer);
  }
}

function rejectUnusableResponse(response: Response): void {
  if (response.status === 401 || response.status === 403) {
    throw new Error("GLM sign-in required");
  }
  if (response.status === 429) {
    throw new RateLimitError(
      retryAfterToIso(response.headers.get("retry-after")),
    );
  }
  if (!response.ok) {
    throw new Error(`GLM quota unavailable (${response.status})`);
  }
}

export function glmSettingsFile(): string {
  return resolveGlmLocations().settingsFile;
}

function readCredentialState(
  locations = resolveGlmLocations(),
): CredentialState {
  return extractCredentialState(
    readJsonFileResult(locations.settingsFile),
    locations.settingsFile,
  );
}

function extractCredentialState(
  raw: JsonFileReadResult,
  path: string,
): CredentialState {
  if (raw.status === "missing")
    return {
      status: "missing",
      source: { source: SOURCE_NAME, path, status: "missing" },
    };
  if (raw.status === "invalid")
    return {
      status: "invalid",
      source: {
        source: SOURCE_NAME,
        path,
        status: "invalid",
        error: raw.error,
      },
    };
  const data = objectValue(raw.value);
  if (!data)
    return {
      status: "invalid",
      source: { source: SOURCE_NAME, path, status: "invalid" },
    };
  const env = objectValue(data.env);
  const authToken = stringValue(env?.ANTHROPIC_AUTH_TOKEN);
  if (!authToken)
    return {
      status: "missing",
      source: { source: SOURCE_NAME, path, status: "missing" },
    };
  return {
    status: "available",
    credentials: {
      authToken,
      baseUrl: stringValue(env?.ANTHROPIC_BASE_URL) ?? DEFAULT_BASE_URL,
    },
    source: { source: SOURCE_NAME, path, status: "available" },
  };
}

// Resolve the Z.AI config home the same way firstmate dispatches the glm
// harness: an explicit glm override wins, then the shared CLAUDE_CONFIG_DIR
// redirect, then the default ~/.glm.
function resolveGlmLocations(): GlmProfileLocations {
  const configDir = (
    process.env.FM_GLM_CLAUDE_CONFIG_DIR ??
    process.env.CLAUDE_CONFIG_DIR ??
    join(homedir(), ".glm")
  ).normalize("NFC");
  return { settingsFile: join(configDir, "settings.json") };
}

function quotaLimitUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  return `${parsed.protocol}//${parsed.host}${QUOTA_PATH}`;
}

function resetIso(value: unknown): string | undefined {
  const milliseconds = numberValue(value);
  if (milliseconds === undefined) return undefined;
  const instant = new Date(milliseconds);
  return Number.isNaN(instant.getTime()) ? undefined : instant.toISOString();
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError")
    return "GLM quota request timed out";
  return error instanceof Error ? error.message : "GLM quota unavailable";
}

class RateLimitError extends Error {
  constructor(readonly retryAfter: string | undefined) {
    super("GLM quota endpoint rate limited");
  }
}
