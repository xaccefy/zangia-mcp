import { AuthRequiredError, ToolInputError, ZangiaApiError } from "../zangia/client.js";
import { isRecord } from "../zangia/guards.js";

export interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export const WRITE_IDEMPOTENT = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const SENSITIVE_KEY = /token|password|passwd|secret|authorization|cookie/i;

/** Strip credential-looking keys from every tool payload, including raw upstream responses. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  if (isRecord(value)) {
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) continue;
      clean[key] = redactSecrets(item, depth + 1);
    }
    return clean;
  }
  return value;
}

/** Keep upstream error text useful but bounded and free of control characters. */
export function sanitizeMessage(message: string, maxLength = 500): string {
  const cleaned = message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned;
}

export function jsonResult(data: unknown): ToolTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(redactSecrets(data), null, 2) }],
  };
}

export function errorResult(error: unknown): ToolTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(redactSecrets(errorPayload(error)), null, 2) }],
    isError: true,
  };
}

export async function handle(fn: () => Promise<unknown>): Promise<ToolTextResult> {
  try {
    return jsonResult(await fn());
  } catch (error) {
    return errorResult(error);
  }
}

export function errorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof ToolInputError) {
    return { error: { code: "INVALID_INPUT", message: sanitizeMessage(error.message) } };
  }
  if (error instanceof AuthRequiredError) {
    return {
      error: { code: "AUTH_REQUIRED", message: sanitizeMessage(error.message) },
      hint: error.hint,
    };
  }
  if (error instanceof ZangiaApiError) {
    // Upstream error bodies are not returned: they can contain session fields or attacker-controlled text.
    const payload: Record<string, unknown> = {
      error: {
        code: error.code ?? "ZANGIA_API_ERROR",
        message: sanitizeMessage(error.message),
        ...(error.status !== undefined ? { status: error.status } : {}),
      },
    };
    if (error.status === 401) {
      payload.hint =
        "The Zangia session is missing or expired. Configure ZANGIA_USERNAME and ZANGIA_PASSWORD (or a fresh ZANGIA_TOKEN) and retry.";
    } else if (error.status === 402) {
      payload.hint =
        "This feature needs Zangia AI/Plus quota. Check remaining usage with zangia_cv_ai action='usage' or Zangia Plus status with zangia_account_overview.";
    } else if (error.status === 403) {
      payload.hint = "The account may not have permission or an active Zangia Plus subscription for this action.";
    }
    return payload;
  }
  const message = error instanceof Error ? error.message : String(error);
  return { error: { code: "INTERNAL_ERROR", message: sanitizeMessage(message) } };
}
