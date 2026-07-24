import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeGlmQuota } from "../../src/providers/glm.js";

const fixtureDir = join(import.meta.dirname, "..", "fixtures", "glm");

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalXdgCacheHome = process.env.XDG_CACHE_HOME;
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalFmGlmClaudeConfigDir = process.env.FM_GLM_CLAUDE_CONFIG_DIR;
let tempDir: string | undefined;

beforeEach(() => {
  vi.resetModules();
  // The host may run inside the glm harness with CLAUDE_CONFIG_DIR=~/.glm
  // pointing at a real Z.AI key, so clear both redirects for deterministic
  // isolation before each test sets the one it needs.
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.FM_GLM_CLAUDE_CONFIG_DIR;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalXdgCacheHome;
  if (originalClaudeConfigDir === undefined)
    delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalFmGlmClaudeConfigDir === undefined)
    delete process.env.FM_GLM_CLAUDE_CONFIG_DIR;
  else process.env.FM_GLM_CLAUDE_CONFIG_DIR = originalFmGlmClaudeConfigDir;
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

function useTempHome(): string {
  tempDir = mkdtempSync(join(tmpdir(), "quota-axi-home-"));
  process.env.HOME = tempDir;
  process.env.USERPROFILE = tempDir;
  process.env.XDG_CACHE_HOME = join(tempDir, "cache");
  return tempDir;
}

function writeGlmSettings(
  configDir: string,
  env: Record<string, string>,
): string {
  mkdirSync(configDir, { recursive: true });
  const settingsFile = join(configDir, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ env }));
  return settingsFile;
}

function quotaResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("GLM quota parsing", () => {
  it("normalizes the Z.AI monitor payload into session and monthly windows", () => {
    const raw = JSON.parse(
      readFileSync(join(fixtureDir, "quota-limit.json"), "utf8"),
    ) as unknown;
    const result = normalizeGlmQuota(raw);

    expect(result?.plan).toBe("max");
    expect(result?.windows).toMatchObject([
      {
        id: "monthly",
        label: "month",
        kind: "monthly",
        percentUsed: 2,
        percentRemaining: 98,
        resetsAt: new Date(1_786_060_894_980).toISOString(),
      },
      {
        id: "five_hour",
        label: "session",
        kind: "session",
        percentUsed: 1,
        percentRemaining: 99,
        resetsAt: new Date(1_784_921_681_027).toISOString(),
        windowSeconds: 18_000,
      },
    ]);
  });

  it("treats the Z.AI percentage as percent-used, not remaining", () => {
    const result = normalizeGlmQuota({
      data: {
        limits: [{ type: "TOKENS_LIMIT", percentage: 25 }],
        level: "pro",
      },
    });
    expect(result?.windows[0]).toMatchObject({
      percentUsed: 25,
      percentRemaining: 75,
    });
  });

  it("passes unfamiliar limit types through as honest unknown windows", () => {
    const result = normalizeGlmQuota({
      data: {
        limits: [{ type: "WEEKLY_LIMIT", percentage: 40 }],
        level: "max",
      },
    });
    expect(result?.windows[0]).toMatchObject({
      id: "weekly_limit",
      kind: "unknown",
      percentUsed: 40,
      percentRemaining: 60,
    });
  });

  it("returns undefined when the payload has no limits and no plan tier", () => {
    expect(normalizeGlmQuota({ data: { limits: [] } })).toBeUndefined();
    expect(normalizeGlmQuota({ data: {} })).toBeUndefined();
    expect(normalizeGlmQuota({})).toBeUndefined();
    expect(normalizeGlmQuota(undefined)).toBeUndefined();
  });
});

describe("GLM credential resolution and quota fetch", () => {
  it("reads the Z.AI key from CLAUDE_CONFIG_DIR/settings.json and reports fresh quota", async () => {
    const home = useTempHome();
    const configDir = join(home, "managed-glm");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const settingsFile = writeGlmSettings(configDir, {
      ANTHROPIC_AUTH_TOKEN: "raw-zai-key",
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
    });
    const fetchMock = vi.fn(async () =>
      quotaResponse({
        data: {
          limits: [{ type: "TOKENS_LIMIT", percentage: 12 }],
          level: "pro",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchQuota, inspectAuth, glmSettingsFile } =
      await import("../../src/providers/glm.js");
    const auth = await inspectAuth({ allowKeychainPrompt: false });
    const result = await fetchQuota({ allowKeychainPrompt: false });

    expect(glmSettingsFile()).toBe(settingsFile);
    expect(auth.sources[0]).toMatchObject({
      source: "settings-json",
      path: settingsFile,
      status: "available",
    });
    expect(result.state.status).toBe("fresh");
    expect(result.source).toBe("api");
    expect(result.plan).toBe("pro");
    expect(result.windows[0]).toMatchObject({
      id: "five_hour",
      percentUsed: 12,
      percentRemaining: 88,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.z.ai/api/monitor/usage/quota/limit",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "raw-zai-key" }),
      }),
    );
  });

  it("prefers FM_GLM_CLAUDE_CONFIG_DIR over CLAUDE_CONFIG_DIR", async () => {
    const home = useTempHome();
    const defaultDir = join(home, ".glm");
    const overrideDir = join(home, "override-glm");
    writeGlmSettings(defaultDir, { ANTHROPIC_AUTH_TOKEN: "default-key" });
    writeGlmSettings(overrideDir, { ANTHROPIC_AUTH_TOKEN: "override-key" });
    process.env.CLAUDE_CONFIG_DIR = defaultDir;
    process.env.FM_GLM_CLAUDE_CONFIG_DIR = overrideDir;
    const fetchMock = vi.fn(async () =>
      quotaResponse({
        data: {
          limits: [{ type: "TOKENS_LIMIT", percentage: 5 }],
          level: "max",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchQuota, glmSettingsFile } =
      await import("../../src/providers/glm.js");
    const result = await fetchQuota({ allowKeychainPrompt: false });

    expect(glmSettingsFile()).toBe(join(overrideDir, "settings.json"));
    expect(result.state.status).toBe("fresh");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "override-key" }),
      }),
    );
  });

  it("defaults to ~/.glm when no config-dir override is set", async () => {
    const home = useTempHome();
    const glmDir = join(home, ".glm");
    writeGlmSettings(glmDir, { ANTHROPIC_AUTH_TOKEN: "default-key" });

    const { glmSettingsFile } = await import("../../src/providers/glm.js");
    expect(glmSettingsFile()).toBe(join(glmDir, "settings.json"));
  });

  it("derives the monitor URL from a non-default ANTHROPIC_BASE_URL host", async () => {
    const home = useTempHome();
    const configDir = join(home, "glm");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    writeGlmSettings(configDir, {
      ANTHROPIC_AUTH_TOKEN: "raw-zai-key",
      ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/paas/v4",
    });
    const fetchMock = vi.fn(async () =>
      quotaResponse({
        data: {
          limits: [{ type: "TOKENS_LIMIT", percentage: 3 }],
          level: "max",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchQuota } = await import("../../src/providers/glm.js");
    await fetchQuota({ allowKeychainPrompt: false });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("sends the auth token raw, without a Bearer prefix", async () => {
    const home = useTempHome();
    const configDir = join(home, "glm");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    writeGlmSettings(configDir, { ANTHROPIC_AUTH_TOKEN: "id.secret" });
    const fetchMock = vi.fn(async () =>
      quotaResponse({ data: { limits: [], level: "max" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { fetchQuota } = await import("../../src/providers/glm.js");
    await fetchQuota({ allowKeychainPrompt: false });

    const call = fetchMock.mock.calls[0]?.[1] as
      | { headers?: Record<string, string> }
      | undefined;
    expect(call?.headers?.Authorization).toBe("id.secret");
  });

  it("surfaces a missing settings.json as auth_required", async () => {
    const home = useTempHome();
    process.env.CLAUDE_CONFIG_DIR = join(home, "no-glm");

    const { fetchQuota, inspectAuth } =
      await import("../../src/providers/glm.js");
    const auth = await inspectAuth({ allowKeychainPrompt: false });
    const result = await fetchQuota({ allowKeychainPrompt: false });

    expect(auth.sources[0]).toMatchObject({
      source: "settings-json",
      status: "missing",
    });
    expect(result.state.status).toBe("auth_required");
    expect(result.attempts).toContainEqual({
      source: "settings-json",
      status: "skipped",
      error: "credentials_missing",
    });
  });

  it("surfaces a settings.json without ANTHROPIC_AUTH_TOKEN as auth_required", async () => {
    const home = useTempHome();
    const configDir = join(home, "glm");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    writeGlmSettings(configDir, {
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
    });

    const { fetchQuota } = await import("../../src/providers/glm.js");
    const result = await fetchQuota({ allowKeychainPrompt: false });

    expect(result.state.status).toBe("auth_required");
  });

  it("surfaces malformed settings.json as invalid auth", async () => {
    const home = useTempHome();
    const configDir = join(home, "glm");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "settings.json"), "{not-json");

    const { inspectAuth } = await import("../../src/providers/glm.js");
    const result = await inspectAuth({ allowKeychainPrompt: false });

    expect(result.sources[0]).toMatchObject({
      source: "settings-json",
      status: "invalid",
      error: "json_parse_error",
    });
  });

  it("reports auth_required when Z.AI rejects the key with 401", async () => {
    const home = useTempHome();
    const configDir = join(home, "glm");
    process.env.CLAUDE_CONFIG_DIR = configDir;
    writeGlmSettings(configDir, { ANTHROPIC_AUTH_TOKEN: "bad-key" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );

    const { fetchQuota } = await import("../../src/providers/glm.js");
    const result = await fetchQuota({ allowKeychainPrompt: false });

    expect(result.state.status).toBe("auth_required");
    expect(result.attempts).toContainEqual({
      source: "api",
      status: "failed",
      error: "GLM sign-in required",
    });
  });
});
