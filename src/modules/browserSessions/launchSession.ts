import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../../lib/env";
import { getPythonPath } from "../../lib/browserStorage";
import { formatInvokeError } from "../../lib/formatInvokeError";
import type { Credential, ProfileSummary } from "../../lib/types";
import {
  buildAccountSessionLabel,
  emailSessionKey,
  legacySessionsForEmail,
  timezoneHintForCredentials,
  type LegacyBrowserSessionRef,
} from "./accountSessions";
import { resolveTimezoneForAccount, summarizeCamoufoxSession } from "./fingerprint";
import {
  assignNextUntriedProxy,
  formatProxyLabel,
  formatProxyServer,
  MAX_PROXY_ATTEMPTS,
  resolveProxyForAccount,
  resolveAccountStartUrl,
  type ProxyAssignments,
} from "./proxyPool";
import type {
  BrowserSessionLaunchRequest,
  BrowserSessionLaunchResult,
  CamoufoxCheckResult,
  BundledRuntimeInfo,
  ProxyEntry,
  ProxyTestResult,
} from "./types";

export interface OpenBrowserSessionOptions {
  credential: Credential;
  emailCredentials: Credential[];
  profiles: ProfileSummary[];
  proxies: ProxyEntry[];
  proxyAssignments: ProxyAssignments;
  startUrl?: string;
  pythonPath?: string;
  automation?: string;
  entryId?: string;
  loginEmail?: string;
  loginPassword?: string;
  onProxyAttempt?: (update: { attempt: number; maxAttempts: number; endpoint: string }) => void | Promise<void>;
  shouldStop?: () => boolean;
}

export interface OpenBrowserSessionOutcome {
  result: BrowserSessionLaunchResult;
  proxyAssignments: ProxyAssignments;
}

export function buildBrowserSessionLaunchRequest(
  options: OpenBrowserSessionOptions,
): BrowserSessionLaunchRequest {
  const { credential, proxies, profiles, proxyAssignments } = options;
  const emailCredentials = options.emailCredentials.length > 0 ? options.emailCredentials : [credential];
  const sessionKey = emailSessionKey(credential);
  const proxy = resolveProxyForAccount(proxies, sessionKey, proxyAssignments);
  const legacySessions: LegacyBrowserSessionRef[] = legacySessionsForEmail(emailCredentials);

  return {
    accountId: credential.id,
    accountLabel: buildAccountSessionLabel(credential),
    sessionKey,
    legacySessions,
    startUrl: options.startUrl ?? resolveAccountStartUrl(credential.site),
    automation: options.automation,
    entryId: options.entryId,
    loginEmail: options.loginEmail,
    loginPassword: options.loginPassword,
    proxyServer: proxy ? formatProxyServer(proxy) : undefined,
    timezone: resolveTimezoneForAccount(
      sessionKey,
      timezoneHintForCredentials(emailCredentials, profiles),
    ),
    locale: "en-US",
    pythonPath: options.pythonPath,
  };
}

export async function checkCamoufoxReady(pythonPath?: string): Promise<CamoufoxCheckResult> {
  if (!isTauriRuntime()) {
    return {
      ready: false,
      message: "Camoufox checks require the desktop app. Run npm run dev:app.",
    };
  }

  return invoke<CamoufoxCheckResult>("check_camoufox", {
    pythonPath: pythonPath?.trim() || undefined,
  });
}

export async function getBundledRuntimeInfo(): Promise<BundledRuntimeInfo> {
  if (!isTauriRuntime()) {
    return { available: false };
  }

  return invoke<BundledRuntimeInfo>("bundled_runtime_info");
}

export async function testProxy(proxyServer: string): Promise<ProxyTestResult> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      message: "Proxy tests require the desktop app. Run npm run dev:app.",
    };
  }

  return invoke<ProxyTestResult>("test_proxy", { proxyServer });
}

export async function stopBrowserSession(sessionId: string): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error("Browser sessions require the desktop app. Run npm run dev:app.");
  }
  await invoke("stop_browser_session", { sessionId });
}

export async function listRunningBrowserSessions(): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }

  return invoke<string[]>("list_running_browser_sessions");
}

export async function openBrowserSession(
  options: OpenBrowserSessionOptions,
): Promise<OpenBrowserSessionOutcome> {
  if (!isTauriRuntime()) {
    throw new Error("Browser sessions require the desktop app. Run npm run dev:app.");
  }

  const pythonPath = options.pythonPath ?? (await getPythonPath());
  let assignments: ProxyAssignments = { ...options.proxyAssignments };
  const triedProxyIds = new Set<string>();
  let lastError = "Proxy test failed.";

  for (let attempt = 1; attempt <= MAX_PROXY_ATTEMPTS; attempt += 1) {
    if (options.shouldStop?.()) {
      throw new Error("Stopped.");
    }
    const sessionKey = emailSessionKey(options.credential);
    const proxy = resolveProxyForAccount(options.proxies, sessionKey, assignments);
    if (!proxy) {
      throw new Error("No enabled proxy available.");
    }

    const endpoint = `${proxy.host}:${proxy.port}`;
    await options.onProxyAttempt?.({ attempt, maxAttempts: MAX_PROXY_ATTEMPTS, endpoint });
    triedProxyIds.add(proxy.id);
    const proxyServer = formatProxyServer(proxy);
    let test: ProxyTestResult;
    try {
      test = await testProxy(proxyServer);
    } catch (error) {
      test = { ok: false, message: formatInvokeError(error, "Proxy test failed.") };
    }
    if (test.ok) {
      const request = buildBrowserSessionLaunchRequest({
        ...options,
        pythonPath,
        proxyAssignments: assignments,
      });
      const result = await invoke<BrowserSessionLaunchResult>("launch_browser_session", { request });

      return {
        result: {
          ...result,
          proxyLabel: formatProxyLabel(proxy),
          fingerprintSummary: summarizeCamoufoxSession(result.fingerprintSummary),
          cookiesPersisted: result.cookiesPersisted,
        },
        proxyAssignments: assignments,
      };
    }

    lastError = test.message;

    if (attempt >= MAX_PROXY_ATTEMPTS) {
      break;
    }

    const next = assignNextUntriedProxy(
      options.proxies,
      sessionKey,
      assignments,
      triedProxyIds,
      proxy.groupId || "proxy-uncategorized",
    );
    if (!next.proxy) {
      throw new Error(proxyGiveUpMessage(triedProxyIds.size, lastError));
    }
    assignments = next.assignments;
  }

  throw new Error(proxyGiveUpMessage(triedProxyIds.size, lastError));
}

function proxyGiveUpMessage(tried: number, lastError: string): string {
  const count = `${tried} ${tried === 1 ? "proxy" : "proxies"}`;
  return `Tried ${count} and none connected. ${lastError}`;
}
