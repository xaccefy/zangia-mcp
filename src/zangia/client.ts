import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "./guards.js";

export const DEFAULT_API_BASE = "https://hr-api.zangia.mn/api";
export const SITE_ORIGIN = "https://www.zangia.mn";

export interface ZangiaConfig {
  apiBase: string;
  username?: string;
  password?: string;
  token?: string;
  sessionFile: string;
  uploadDir: string;
  timeoutMs: number;
  aiTimeoutMs: number;
  fetchImpl: typeof fetch;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ZangiaConfig {
  const username = clean(env.ZANGIA_USERNAME ?? env.ZANGIA_EMAIL ?? env.ZANGIA_PHONE);
  const password = clean(env.ZANGIA_PASSWORD);
  const token = clean(env.ZANGIA_TOKEN);
  const apiBase = normalizeApiBase(clean(env.ZANGIA_API_BASE) ?? DEFAULT_API_BASE);
  const sessionFile = expandHome(
    clean(env.ZANGIA_SESSION_FILE) ?? join(homedir(), ".config", "zangia-mcp", "session.json"),
  );
  const uploadDir = expandHome(
    clean(env.ZANGIA_UPLOAD_DIR) ?? join(homedir(), ".config", "zangia-mcp", "uploads"),
  );

  return {
    apiBase,
    username,
    password,
    token,
    sessionFile,
    uploadDir,
    timeoutMs: positiveInt(env.ZANGIA_TIMEOUT_MS, 30_000),
    aiTimeoutMs: positiveInt(env.ZANGIA_AI_TIMEOUT_MS, 160_000),
    fetchImpl: fetch,
  };
}

/** Only HTTPS endpoints (or loopback HTTP for local tests) are allowed to receive credentials. */
export function normalizeApiBase(raw: string): string {
  const value = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("ZANGIA_API_BASE must be a valid URL.");
  }
  if (url.username || url.password) {
    throw new Error("ZANGIA_API_BASE must not contain credentials.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(
      "ZANGIA_API_BASE must use https:// (http:// is allowed only for localhost/127.0.0.1 tests).",
    );
  }
  return value;
}

export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export class ZangiaApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(message: string, options: { status?: number; code?: string; details?: unknown } = {}) {
    super(message);
    this.name = "ZangiaApiError";
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
  }
}

export class AuthRequiredError extends Error {
  readonly hint: string;

  constructor(message: string, hint: string) {
    super(message);
    this.name = "AuthRequiredError";
    this.hint = hint;
  }
}

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type AuthMode = "none" | "optional" | "required";

export interface RequestOptions {
  query?: Record<string, unknown>;
  body?: unknown;
  form?: FormData;
  auth?: AuthMode;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

interface SessionFile {
  token?: string;
  username?: string;
  savedAt?: string;
}

const AUTH_HINT =
  "Set ZANGIA_USERNAME and ZANGIA_PASSWORD (or ZANGIA_TOKEN) in the MCP server environment, then retry. " +
  "You can create or recover credentials at https://www.zangia.mn/account/login.";

export class ZangiaClient {
  readonly config: ZangiaConfig;
  private token?: string;
  private loginPromise?: Promise<string>;
  private reloginDisabled = false;

  constructor(config: Partial<ZangiaConfig> = {}) {
    const base = loadConfig();
    this.config = { ...base, ...config };
    this.config.apiBase = normalizeApiBase(this.config.apiBase);
    this.config.sessionFile = expandHome(this.config.sessionFile);
    this.config.uploadDir = expandHome(this.config.uploadDir);
    if (!this.config.fetchImpl) this.config.fetchImpl = fetch;

    if (this.config.token) {
      this.token = this.config.token;
    } else {
      const saved = this.readSession();
      if (saved) this.token = saved;
    }
  }

  get apiBase(): string {
    return this.config.apiBase;
  }

  hasCredentials(): boolean {
    return Boolean(this.config.username && this.config.password);
  }

  /** Remove cached token and refuse automatic re-login (used after a password change). */
  disableRelogin(): void {
    this.reloginDisabled = true;
    this.token = undefined;
    this.removeSession();
  }

  async request<T = unknown>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
    const auth = options.auth ?? "none";
    let token: string | undefined;

    if (auth === "required") {
      token = await this.getToken();
    } else if (auth === "optional") {
      token = await this.tryGetToken();
    }

    try {
      return await this.send<T>(method, path, options, token);
    } catch (error) {
      if (
        auth !== "none" &&
        error instanceof ZangiaApiError &&
        error.status === 401
      ) {
        if (auth === "optional" && token) {
          // Prefer refreshing so optional-auth data such as job.isApplicant stays accurate;
          // fall back to anonymous access when no usable credentials exist.
          if (this.hasCredentials() && !this.reloginDisabled) {
            try {
              const refreshed = await this.refreshToken(token);
              return await this.send<T>(method, path, options, refreshed);
            } catch {
              // Fall through to anonymous access for public endpoints.
            }
          }
          return this.send<T>(method, path, options, undefined);
        }
        if (auth === "required") {
          const refreshed = await this.refreshToken(token);
          return this.send<T>(method, path, options, refreshed);
        }
      }
      throw error;
    }
  }

  async getToken(): Promise<string> {
    if (this.token) return this.token;
    return this.login();
  }

  async tryGetToken(): Promise<string | undefined> {
    if (this.token) return this.token;
    if (!this.hasCredentials() || this.reloginDisabled) return undefined;
    try {
      return await this.login();
    } catch {
      return undefined;
    }
  }

  private async refreshToken(failedToken: string | undefined): Promise<string> {
    if (this.reloginDisabled) {
      throw new AuthRequiredError(
        "Zangia rejected the current session token and automatic re-login is disabled after a password change.",
        "Update ZANGIA_PASSWORD in the MCP server environment with the new password and restart the server.",
      );
    }
    if (!this.hasCredentials()) {
      throw new AuthRequiredError(
        "Zangia rejected the session token (401) and no ZANGIA_USERNAME/ZANGIA_PASSWORD are configured for re-login.",
        AUTH_HINT,
      );
    }
    // Another in-flight request may already have refreshed the session.
    if (this.token && this.token !== failedToken) return this.token;
    // If the token came from ZANGIA_TOKEN, fall back to username/password once.
    if (failedToken === this.token) this.token = undefined;
    return this.login();
  }

  private login(): Promise<string> {
    if (this.reloginDisabled) {
      return Promise.reject(
        new AuthRequiredError(
          "Automatic login is disabled because the account password was changed in this session.",
          "Update ZANGIA_PASSWORD in the MCP server environment and restart the server.",
        ),
      );
    }
    if (!this.hasCredentials()) {
      return Promise.reject(
        new AuthRequiredError(
          "Zangia account authentication is required for this tool, but no credentials are configured.",
          AUTH_HINT,
        ),
      );
    }
    if (!this.loginPromise) {
      this.loginPromise = this.performLogin().finally(() => {
        this.loginPromise = undefined;
      });
    }
    return this.loginPromise;
  }

  private async performLogin(): Promise<string> {
    const payload = await this.send<unknown>(
      "POST",
      "/auth/signin",
      {
        body: {
          username: this.config.username,
          password: this.config.password,
          type: "user",
        },
      },
      undefined,
    );
    const token = extractToken(payload);
    if (!token) {
      throw new AuthRequiredError(
        "Zangia sign-in succeeded but no token was present in the response.",
        "Check that the ZANGIA_USERNAME belongs to a job-seeker account (not an employer/HR account).",
      );
    }
    this.token = token;
    this.writeSession(token);
    return token;
  }

  private async send<T>(
    method: HttpMethod,
    path: string,
    options: RequestOptions,
    token: string | undefined,
  ): Promise<T> {
    const url = new URL(this.config.apiBase + ensureLeadingSlash(path));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      appendQuery(url, key, value);
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      Origin: SITE_ORIGIN,
      Referer: `${SITE_ORIGIN}/`,
      "User-Agent": "zangia-mcp/1.0.0",
      ...(options.headers ?? {}),
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    let body: string | FormData | undefined;
    if (options.form) {
      body = options.form;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.config.fetchImpl(url, {
        method,
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? this.config.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ZangiaApiError(`Could not reach Zangia API: ${message}`, { code: "NETWORK_ERROR" });
    }

    const text = await response.text();
    const parsed = parseBody(text, response.headers.get("content-type") ?? "");

    if (!response.ok) {
      const message = extractErrorMessage(parsed, response.status);
      const code =
        parsed && typeof parsed === "object" && "code" in parsed && typeof parsed.code === "string"
          ? parsed.code
          : undefined;
      throw new ZangiaApiError(message, {
        status: response.status,
        code,
        details: parsed && typeof parsed === "object" ? parsed : text.slice(0, 500),
      });
    }

    if (parsed === undefined) {
      throw new ZangiaApiError("Zangia API returned an empty response.", { status: response.status });
    }
    return parsed as T;
  }

  private readSession(): string | undefined {
    try {
      if (!existsSync(this.config.sessionFile)) return undefined;
      const raw = readFileSync(this.config.sessionFile, "utf8");
      const parsed = JSON.parse(raw) as SessionFile;
      if (typeof parsed.token !== "string" || !parsed.token.trim()) return undefined;
      // A cached token is only valid for the account it was issued to.
      if (this.config.username && parsed.username !== this.config.username) return undefined;
      return parsed.token;
    } catch {
      return undefined;
    }
  }

  private writeSession(token: string): void {
    try {
      const file = this.config.sessionFile;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const data: SessionFile = { token, username: this.config.username, savedAt: new Date().toISOString() };
      writeFileSync(file, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
      chmodSync(file, 0o600);
    } catch {
      // A read-only home directory should not break authentication; keep the token in memory only.
    }
  }

  private removeSession(): void {
    try {
      if (existsSync(this.config.sessionFile)) rmSync(this.config.sessionFile, { force: true });
    } catch {
      // Best effort only.
    }
  }
}

export function extractToken(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  const candidates = [
    record.token,
    record.accessToken,
    record.access_token,
    isRecord(record.data) ? record.data.token : undefined,
    isRecord(record.data) ? record.data.accessToken : undefined,
    isRecord(record.data) && isRecord(record.data.data) ? record.data.data.token : undefined,
    isRecord(record.data) && isRecord(record.data.data) ? record.data.data.accessToken : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

export function unwrapData<T = unknown>(payload: unknown): T {
  if (isRecord(payload) && "data" in payload) return payload.data as T;
  return payload as T;
}

function ensureLeadingSlash(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

function appendQuery(url: URL, key: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    const joined = value
      .filter((item) => item !== undefined && item !== null && item !== "")
      .map((item) => String(item))
      .join(",");
    if (joined) url.searchParams.set(key, joined);
    return;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) url.searchParams.set(key, trimmed);
    return;
  }
  if (typeof value === "boolean") {
    url.searchParams.set(key, value ? "1" : "0");
    return;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) url.searchParams.set(key, String(value));
    return;
  }
  url.searchParams.set(key, String(value));
}

function parseBody(text: string, contentType: string): unknown {
  if (!text) return undefined;
  if (contentType.includes("json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function extractErrorMessage(body: unknown, status: number): string {
  if (typeof body === "string" && body.trim()) return body.trim().slice(0, 500);
  if (isRecord(body)) {
    if (typeof body.message === "string" && body.message.trim()) return body.message.trim();
    if (Array.isArray(body.errors)) {
      const first = body.errors[0];
      if (typeof first === "string") return first;
      if (isRecord(first)) {
        if (typeof first.message === "string") return first.message;
        if (typeof first.title === "string") return first.title;
      }
    }
    if (isRecord(body.errors)) {
      for (const value of Object.values(body.errors)) {
        if (Array.isArray(value) && typeof value[0] === "string") return value[0];
      }
    }
  }
  return `Zangia API request failed with HTTP ${status}.`;
}
