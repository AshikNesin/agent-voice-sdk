/** Shared error base. Every error the SDK throws in app code is a VoiceError. */
export class VoiceError extends Error {
  override readonly name: string = "VoiceError";
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** An option or session value the chosen adapter cannot honour. Thrown before any network call. */
export class VoiceValidationError extends VoiceError {
  override readonly name = "VoiceValidationError";
  readonly path: string | undefined;

  constructor(message: string, path?: string) {
    super("validation", message);
    this.path = path;
  }
}

/** Shared codes across providers. */
export type VoiceErrorCode =
  | "bad_key"
  | "no_credit"
  | "rate_limited"
  | "session_limit"
  | "connection_failed"
  | "refused"
  | "provider_error";

/**
 * A provider failure. `started` is false only when the adapter is certain the
 * provider did not begin a billable session, which is the only case fallback is safe.
 */
export class VoiceAdapterError extends VoiceError {
  override readonly name = "VoiceAdapterError";
  override readonly code: VoiceErrorCode;
  readonly adapter: string;
  override readonly cause: unknown;
  readonly started: boolean;

  constructor(input: { adapter: string; code: VoiceErrorCode; message: string; cause?: unknown; started?: boolean }) {
    super(input.code, input.message, { cause: input.cause });
    this.code = input.code;
    this.adapter = input.adapter;
    this.cause = input.cause;
    this.started = input.started ?? false;
  }
}

export type MicErrorCode = "permission_denied" | "no_device" | "busy" | "unsupported";

export class VoiceMicError extends VoiceError {
  override readonly name = "VoiceMicError";
  readonly micCode: MicErrorCode;

  constructor(micCode: MicErrorCode, message: string) {
    super(micCode, message);
    this.micCode = micCode;
  }
}

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(Bearer|Token|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(key|token|secret|password)["']?\s*[:=]\s*["']?[^\s"',}]{8,}/gi,
];

/** Remove secrets from text that may reach a browser or a log. */
export function redact(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]");
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out;
}

/** A provider payload with secrets removed, for the `raw` field on events. */
export function scrubRaw(raw: unknown, secrets: readonly (string | undefined)[]): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(redact(JSON.stringify(raw), secrets));
  } catch {
    return undefined;
  }
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** Pull a secret out of a thrown error so its message can be cleaned. */
export function scrubError(error: unknown, secrets: readonly (string | undefined)[] = []): string {
  return redact(errorText(error), secrets).slice(0, 400);
}
