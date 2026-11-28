export type GwscliErrorKind =
  | 'missing_binary'
  | 'unauthenticated'
  | 'insufficient_scope'
  | 'offline'
  | 'backend_error'
  | 'timeout'
  | 'hitl_denied'
  | 'command_failed';

export interface ParsedGwscliOutput {
  readonly isError: boolean;
  readonly text: string;
  readonly data?: unknown;
  readonly errorKind?: GwscliErrorKind;
}

export interface HitlPrompt {
  readonly toolName: string;
  readonly promptText: string;
  readonly options: readonly string[];
}

export interface ClassifiedError {
  readonly errorKind: GwscliErrorKind;
  readonly message: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const extractBackendErrorText = (payload: Record<string, unknown>): string => {
  const parts: string[] = [];

  if (Array.isArray(payload.content)) {
    const contentTexts = payload.content
      .filter((item): item is { type: string; text: string } => {
        return isRecord(item) && item.type === 'text' && typeof item.text === 'string';
      })
      .map((item) => item.text.trim())
      .filter((text) => text.length > 0);
    if (contentTexts.length > 0) {
      parts.push(contentTexts.join('\n'));
    }
  } else if (typeof payload.message === 'string' && payload.message.trim().length > 0) {
    parts.push(payload.message.trim());
  }

  const meta = isRecord(payload._meta) ? payload._meta : undefined;
  const googleError = meta && isRecord(meta['google.com/error']) ? meta['google.com/error'] : undefined;

  if (googleError) {
    const headerBits: string[] = [];
    if (typeof googleError.status === 'string' && googleError.status.length > 0) {
      headerBits.push(googleError.status);
    }
    if (typeof googleError.code === 'number' || typeof googleError.code === 'string') {
      headerBits.push(`code ${String(googleError.code)}`);
    }

    const reasons: string[] = [];
    if (Array.isArray(googleError.details)) {
      for (const detail of googleError.details) {
        if (isRecord(detail) && typeof detail.reason === 'string' && detail.reason.length > 0) {
          reasons.push(detail.reason);
        }
      }
    }

    const metaSummary = [
      headerBits.length > 0 ? headerBits.join(' ') : '',
      reasons.length > 0 ? `reasons: ${reasons.join(', ')}` : '',
    ]
      .filter((segment) => segment.length > 0)
      .join(' — ');

    if (metaSummary.length > 0) {
      parts.push(metaSummary);
    }
  }

  return parts.length > 0 ? parts.join('\n') : JSON.stringify(payload);
};

export const formatMissingBinaryError = (binaryPath: string): string =>
  `gwscli binary not found at "${binaryPath}". Install gwscli on PATH, at ~/.local/bin/gwscli, or set GWSCLI_BIN.`;

export const formatTimeoutError = (timeoutMs: number): string =>
  `gwscli command timed out after ${timeoutMs}ms and was terminated.`;

export const classifyGwscliError = (
  stderr: string,
  stdout: string,
  exitCode: number | null,
): ClassifiedError => {
  const combined = [stderr.trim(), stdout.trim()].filter((s) => s.length > 0).join('\n');

  if (
    /no valid cached token found|no logged in user found|\bHTTP\s*401\b|\bunauthenticated\b/i.test(
      combined,
    )
  ) {
    const hasLoginHint = /gwscli auth login/i.test(combined);
    const guidance = hasLoginHint
      ? combined
      : `${combined}\nRun \`gwscli auth login\` in your terminal under this account's GWSCLI_CONFIG_HOME to authenticate.`;
    return { errorKind: 'unauthenticated', message: guidance };
  }

  if (
    /insufficient authentication scopes|insufficient.*scope|\bHTTP\s*403\b|\bPERMISSION_DENIED\b/i.test(
      combined,
    )
  ) {
    const guidance = `${combined}\nInsufficient OAuth scopes. Run \`gwscli auth login\` in your terminal with the required scopes (inspect scopes with gws_discover showScopes=true).`;
    return { errorKind: 'insufficient_scope', message: guidance };
  }

  if (
    /currently unavailable|failed to generate commands from the server|\b(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\b|\boffline\b/i.test(
      combined,
    )
  ) {
    const guidance = `${combined}\nRemote Google Workspace service is currently unavailable or offline.`;
    return { errorKind: 'offline', message: guidance };
  }

  return {
    errorKind: 'command_failed',
    message: combined.length > 0 ? combined : `gwscli exited with code ${exitCode ?? 'unknown'}.`,
  };
};

export const parseGwscliOutput = (
  stdout: string,
  stderr: string,
  exitCode: number | null,
): ParsedGwscliOutput => {
  const trimmedStdout = stdout.trim();
  let parsedJson: unknown;
  let hasJson = false;

  if (trimmedStdout.length > 0) {
    try {
      parsedJson = JSON.parse(trimmedStdout);
      hasJson = true;
    } catch {
      hasJson = false;
    }
  }

  if (hasJson && isRecord(parsedJson) && parsedJson.isError === true) {
    return {
      isError: true,
      text: extractBackendErrorText(parsedJson),
      data: parsedJson,
      errorKind: 'backend_error',
    };
  }

  if (exitCode === 0) {
    if (hasJson) {
      return {
        isError: false,
        text: stdout,
        data: parsedJson,
      };
    }

    return {
      isError: false,
      text: stdout,
    };
  }

  const classified = classifyGwscliError(stderr, stdout, exitCode);
  return {
    isError: true,
    text: classified.message,
    ...(hasJson ? { data: parsedJson } : {}),
    errorKind: classified.errorKind,
  };
};

const HITL_PROMPT_PATTERN =
  /Allow this app to use\s+([^\s?]+)\?[\s\S]*?approval_choice[\s\S]*?\(Options:\s*([^)]+)\)\s*:/i;

export const detectHitlPrompt = (stderrBuffer: string): HitlPrompt | null => {
  const match = HITL_PROMPT_PATTERN.exec(stderrBuffer);
  if (!match) return null;

  const toolName = match[1]?.trim() ?? '';
  if (toolName.length === 0) return null;

  const options = (match[2] ?? '')
    .split(',')
    .map((option) => option.trim())
    .filter((option) => option.length > 0);

  return {
    toolName,
    promptText: match[0].trim(),
    options,
  };
};
