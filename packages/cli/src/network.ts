import { execFile } from 'node:child_process';
import http from 'node:http';
import tls from 'node:tls';
import type { Lang } from './ui.js';

/**
 * On a company network the browser and PowerShell reached the site and Node did not (item 94): Node
 * trusts only its own list of certificates and goes around the system's proxy. The CLI starts by
 * doing what the browser does. It adds the system's certificates (a network that inspects HTTPS puts
 * its own there) and sends through the system's proxy when the system would. Node 22.19 or 24.5 and
 * later for the first, 24.14 for the second (the apps carry 24.16); an older Node goes on as before.
 */
export function trustSystemCertificates(): void {
  if (typeof tls.setDefaultCACertificates !== 'function') return;
  try {
    tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
  } catch {
    // The system's store could not be read: Node's own list stays.
  }
}

type RunText = (cmd: string, args: string[], env?: Record<string, string>) => Promise<string | null>;

const runText: RunText = (cmd, args, env) =>
  new Promise((resolve) =>
    execFile(cmd, args, { timeout: 10_000, windowsHide: true, env: { ...process.env, ...env } }, (err, stdout) => resolve(err ? null : String(stdout))),
  );

/** macOS's proxy for `url` from `scutil --proxy`: the one set by hand (a PAC file is not read). */
export function macProxy(scutil: string, url: string): string | null {
  const kind = new URL(url).protocol === 'https:' ? 'HTTPS' : 'HTTP';
  const value = (key: string) => scutil.match(new RegExp(`\\b${kind}${key} : (\\S+)`))?.[1];
  const host = value('Proxy');
  if (value('Enable') !== '1' || !host) return null;
  return `http://${host}:${value('Port') ?? '80'}`;
}

/** The proxy the system sends `url` through, or null when it goes direct. */
export async function systemProxy(url: string, platform: NodeJS.Platform = process.platform, run: RunText = runText): Promise<string | null> {
  if (platform === 'darwin') {
    const out = await run('scutil', ['--proxy']);
    return out ? macProxy(out, url) : null;
  }
  if (platform !== 'win32') return null;
  // Windows' own answer, a PAC script and WPAD included, as the browser and PowerShell get it. The
  // address goes in an environment variable, never into the command.
  const out = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '[System.Net.WebRequest]::GetSystemWebProxy().GetProxy([Uri]$env:AIU_URL).AbsoluteUri'],
    { AIU_URL: url },
  );
  try {
    const proxy = new URL(out?.trim() ?? '');
    return proxy.host === new URL(url).host ? null : proxy.origin;
  } catch {
    return null;
  }
}

/**
 * Sends this process's requests through the proxy the environment or the system names for `server`.
 * Returns the proxy, or null when it goes direct (or this Node cannot).
 */
export async function useSystemProxy(server: string): Promise<string | null> {
  const setGlobal = (http as { setGlobalProxyFromEnv?: (env: Record<string, string>) => unknown }).setGlobalProxyFromEnv;
  const env = process.env;
  // NODE_USE_ENV_PROXY: Node already follows the environment's proxy.
  if (typeof setGlobal !== 'function' || env.NODE_USE_ENV_PROXY === '1') return null;
  const proxy = env.https_proxy || env.HTTPS_PROXY || (await systemProxy(server));
  if (!proxy) return null;
  setGlobal({
    https_proxy: proxy,
    http_proxy: env.http_proxy || env.HTTP_PROXY || proxy,
    no_proxy: env.no_proxy || env.NO_PROXY || 'localhost,127.0.0.1,::1',
  });
  return proxy;
}

/** Why a request never got an answer: what the person reads, and what the apps show (`sync-error.json`). */
export type NetworkReason = 'certificate' | 'proxy-auth' | 'dns' | 'timeout' | 'blocked';

export function networkReason(err: unknown): NetworkReason {
  let e = err as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; e && depth < 5; depth += 1, e = e.cause as typeof e) {
    const code = String(e.code ?? '');
    if (/CERT|SELF_SIGNED|UNABLE_TO_(GET_ISSUER|VERIFY)|^ERR_TLS/.test(code)) return 'certificate';
    if (/\b407\b/.test(String(e.message ?? ''))) return 'proxy-auth';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
    if (e.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code)) return 'timeout';
  }
  return 'blocked';
}

export function networkText(reason: NetworkReason, lang: Lang, host: string): string {
  const ko = {
    certificate: '보안 인증서를 확인하지 못했어요. 회사·기관 네트워크라면 보안 장비가 연결을 검사하고 있을 수 있어요.',
    'proxy-auth': `로그인이 필요한 프록시라 연결하지 못했어요. 네트워크 담당자에게 ${host} 접속을 열어 달라고 해 주세요.`,
    dns: '주소를 찾지 못했어요. 인터넷 연결을 확인해 주세요.',
    timeout: '응답이 없어요. 방화벽이나 보안 프로그램이 막고 있을 수 있어요.',
    blocked: '연결이 막혔어요. 방화벽이나 보안 프로그램이 막고 있을 수 있어요.',
  };
  const en = {
    certificate: "Couldn't verify the site's certificate. On a company network, a security device may be inspecting the connection.",
    'proxy-auth': `The network's proxy asks for a sign-in, which this can't do. Ask your network admin to allow ${host}.`,
    dns: "Couldn't look up the address. Check the internet connection.",
    timeout: 'No answer. A firewall or security program may be blocking it.',
    blocked: 'The connection was refused. A firewall or security program may be blocking it.',
  };
  return (lang === 'ko' ? ko : en)[reason];
}
