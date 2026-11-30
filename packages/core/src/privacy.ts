export type SensitiveDataReason =
  | 'email_address'
  | 'api_key_or_token'
  | 'jwt_token'
  | 'session_cookie'
  | 'forbidden_key'
  | 'local_file_path'
  | 'excessive_text_length';

export interface SensitiveDataFinding {
  path: string;
  reason: SensitiveDataReason;
}

export class SensitiveDataError extends Error {
  public readonly findings: SensitiveDataFinding[];

  constructor(findings: SensitiveDataFinding[]) {
    const summary = findings
      .slice(0, 5)
      .map((f) => `${f.path} (${f.reason})`)
      .join(', ');
    super(`Sensitive data blocked by zero-credential guardrail: ${summary}`);
    this.name = 'SensitiveDataError';
    this.findings = findings;
  }
}

const MAX_SAFE_STRING_LENGTH = 200;

const FORBIDDEN_NORMALIZED_KEYS = new Set([
  'email',
  'useremail',
  'accountemail',
  'cookie',
  'cookies',
  'setcookie',
  'authorization',
  'authheader',
  'password',
  'passwd',
  'secret',
  'clientsecret',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'sessionkey',
  'bearertoken',
  'oauthtoken',
  'orgname',
  'organizationname',
  'accountname',
  'prompt',
  'prompts',
  'message',
  'messages',
  'content',
  'transcript',
  'conversation',
  'filepath',
  'cwd',
  'homedir',
  'username',
]);

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

const SECRET_TOKEN_PATTERNS: RegExp[] = [
  /\bsk-ant-(?:api\d{2}-|admin\d{2}-|oat\d{2}-)?[A-Za-z0-9_-]{8,}\b/,
  /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bya29\.[0-9A-Za-z_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa)_[A-Za-z0-9_-]{12,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/i,
];

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;

const COOKIE_PATTERN =
  /(?:^|[;\s])(?:sessionKey|__Secure-next-auth\.session-token|__Host-next-auth\.csrf-token|cf_clearance|SID|HSID|SSID|SAPISID|APISID|Cookie|Set-Cookie)\s*[:=]/i;

const LOCAL_PATH_PATTERN =
  /(?:^|[\s"'`])(?:\/Users\/|\/home\/|\/private\/var\/|[A-Za-z]:\\Users\\)/;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function scanStringValue(value: string, path: string, findings: SensitiveDataFinding[]): void {
  if (value.length > MAX_SAFE_STRING_LENGTH) {
    findings.push({ path, reason: 'excessive_text_length' });
  }
  if (EMAIL_PATTERN.test(value)) {
    findings.push({ path, reason: 'email_address' });
  }
  if (JWT_PATTERN.test(value)) {
    findings.push({ path, reason: 'jwt_token' });
  }
  if (SECRET_TOKEN_PATTERNS.some((pattern) => pattern.test(value))) {
    findings.push({ path, reason: 'api_key_or_token' });
  }
  if (COOKIE_PATTERN.test(value)) {
    findings.push({ path, reason: 'session_cookie' });
  }
  if (LOCAL_PATH_PATTERN.test(value)) {
    findings.push({ path, reason: 'local_file_path' });
  }
}

export function scanForSensitiveData(
  value: unknown,
  currentPath = '$',
  findings: SensitiveDataFinding[] = [],
): SensitiveDataFinding[] {
  if (value === null || value === undefined) {
    return findings;
  }

  if (typeof value === 'string') {
    scanStringValue(value, currentPath, findings);
    return findings;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanForSensitiveData(value[i], `${currentPath}[${i}]`, findings);
    }
    return findings;
  }

  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = `${currentPath}.${key}`;
      if (FORBIDDEN_NORMALIZED_KEYS.has(normalizeKey(key))) {
        findings.push({ path: nextPath, reason: 'forbidden_key' });
      }
      scanForSensitiveData(nested, nextPath, findings);
    }
  }

  return findings;
}

export function assertNoSensitiveData(value: unknown): void {
  const findings = scanForSensitiveData(value);
  if (findings.length > 0) {
    throw new SensitiveDataError(findings);
  }
}

export function isSensitiveDataFree(value: unknown): boolean {
  return scanForSensitiveData(value).length === 0;
}

/**
 * `alex.kim@example.com` -> `al•••@example.com`: enough to tell two accounts apart on screen, never
 * the whole address (the app and the web name the signed-in account this way).
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${email.slice(0, Math.min(2, at))}•••${email.slice(at)}`;
}
