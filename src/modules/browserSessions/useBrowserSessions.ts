import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { Credential, ProfileSummary } from "../../lib/types";
import { adoptEmailProxyAssignments, emailSessionKey, type EmailSessionGroup } from "./accountSessions";
import { isTauriRuntime } from "../../lib/env";
import { getPythonPath, savePythonPath } from "../../lib/browserStorage";
import { initLocalDataStore } from "../../lib/localDataStore";
import {
  checkCamoufoxReady,
  getBundledRuntimeInfo,
  listRunningBrowserSessions,
  openBrowserSession,
  stopBrowserSession,
} from "./launchSession";
import {
  assignProxyFromGroup,
  ensureProxyAssignments,
  reassignProxyForAccount,
  resolveProxyForAccount,
  type ProxyAssignments,
} from "./proxyPool";
import { parseProxyLines } from "./proxyPool";
import { nextProxyGroupSortOrder, sortProxyGroups } from "./proxyGroupUtils";
import {
  deleteProxyGroup,
  listProxies,
  listProxyAssignments,
  listProxyGroups,
  replaceProxyAssignments,
  replaceProxyPool,
  saveProxyGroup,
} from "./storage";
import type { BrowserSessionLaunchResult, BundledRuntimeInfo, CamoufoxCheckResult, ProxyEntry, ProxyGroup } from "./types";

export function useBrowserSessions() {
  const [proxies, setProxies] = useState<ProxyEntry[]>([]);
  const [proxyGroups, setProxyGroups] = useState<ProxyGroup[]>([]);
  const [proxyAssignments, setProxyAssignments] = useState<ProxyAssignments>({});
  const [pythonPath, setPythonPath] = useState("");
  const [camoufoxStatus, setCamoufoxStatus] = useState<CamoufoxCheckResult | null>(null);
  const [bundledRuntime, setBundledRuntime] = useState<BundledRuntimeInfo | null>(null);
  const [runningAccountIds, setRunningAccountIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);

  const refreshRunningSessions = useCallback(async () => {
    if (!isTauriRuntime()) {
      setRunningAccountIds(new Set());
      return;
    }
    const ids = await listRunningBrowserSessions();
    setRunningAccountIds(new Set(ids));
  }, []);

  useEffect(() => {
    void refreshRunningSessions();

    if (!isTauriRuntime()) {
      return;
    }

    const interval = window.setInterval(() => {
      void refreshRunningSessions();
    }, 2500);

    let unlisten: (() => void) | undefined;
    void listen<string>("browser-session-ended", (event) => {
      setRunningAccountIds((current) => {
        const next = new Set(current);
        next.delete(event.payload);
        return next;
      });
    }).then((dispose) => {
      unlisten = dispose;
    });

    return () => {
      window.clearInterval(interval);
      unlisten?.();
    };
  }, [refreshRunningSessions]);

  const refreshProxies = useCallback(async () => {
    setLoading(true);
    try {
      await initLocalDataStore();
      const [nextProxies, nextGroups, nextAssignments, storedPythonPath] = await Promise.all([
        listProxies(),
        listProxyGroups(),
        listProxyAssignments(),
        getPythonPath(),
      ]);
      setProxies(nextProxies);
      setProxyGroups(nextGroups);
      setProxyAssignments(nextAssignments);
      setPythonPath(storedPythonPath ?? "");
      if (isTauriRuntime()) {
        const runtime = await getBundledRuntimeInfo();
        setBundledRuntime(runtime);
        if (runtime.available) {
          const result = await checkCamoufoxReady(storedPythonPath ?? undefined);
          setCamoufoxStatus(result);
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshProxies();
  }, [refreshProxies]);

  const replaceProxies = useCallback(async (nextProxies: ProxyEntry[]) => {
    await replaceProxyPool(nextProxies);
    setProxies(nextProxies);
  }, []);

  const createProxyGroup = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) {
        throw new Error("Group name is required.");
      }
      const group: ProxyGroup = {
        id: crypto.randomUUID(),
        name: trimmed,
        createdAt: new Date().toISOString(),
        sortOrder: nextProxyGroupSortOrder(proxyGroups),
      };
      await saveProxyGroup(group);
      setProxyGroups(sortProxyGroups([...proxyGroups, group]));
      return group;
    },
    [proxyGroups],
  );

  const removeProxyGroup = useCallback(
    async (groupId: string) => {
      await deleteProxyGroup(groupId);
      const [nextProxies, nextGroups] = await Promise.all([listProxies(), listProxyGroups()]);
      setProxies(nextProxies);
      setProxyGroups(nextGroups);
    },
    [],
  );

  const importProxiesToGroup = useCallback(
    async (text: string, groupId: string) => {
      const parsed = parseProxyLines(text, groupId);
      if (parsed.length === 0) {
        throw new Error("Paste at least one valid proxy line.");
      }
      const nextProxies = [...proxies, ...parsed];
      await replaceProxyPool(nextProxies);
      setProxies(nextProxies);
      return parsed.length;
    },
    [proxies],
  );

  const toggleProxy = useCallback(
    async (proxyId: string) => {
      await replaceProxies(
        proxies.map((proxy) =>
          proxy.id === proxyId ? { ...proxy, enabled: !proxy.enabled } : proxy,
        ),
      );
    },
    [proxies, replaceProxies],
  );

  const persistAssignments = useCallback(async (nextAssignments: ProxyAssignments) => {
    await replaceProxyAssignments(nextAssignments);
    setProxyAssignments(nextAssignments);
  }, []);

  const removeProxies = useCallback(
    async (proxyIds: string[]) => {
      const drop = new Set(proxyIds);
      if (drop.size === 0) return;
      await replaceProxies(proxies.filter((proxy) => !drop.has(proxy.id)));
      const nextAssignments = Object.fromEntries(
        Object.entries(proxyAssignments).filter(([, proxyId]) => !drop.has(proxyId)),
      );
      if (Object.keys(nextAssignments).length !== Object.keys(proxyAssignments).length) {
        await persistAssignments(nextAssignments);
      }
    },
    [persistAssignments, proxies, proxyAssignments, replaceProxies],
  );

  const syncAssignments = useCallback(
    async (sessionKeys: string[], credentials: Credential[]) => {
      const adopted = adoptEmailProxyAssignments(credentials, proxyAssignments);
      const nextAssignments = ensureProxyAssignments(sessionKeys, proxies, adopted);
      const changed =
        Object.keys(nextAssignments).length !== Object.keys(proxyAssignments).length ||
        Object.entries(nextAssignments).some(([accountId, proxyId]) => proxyAssignments[accountId] !== proxyId);

      if (changed) {
        await persistAssignments(nextAssignments);
      }
      return nextAssignments;
    },
    [persistAssignments, proxies, proxyAssignments],
  );

  const getAssignedProxy = useCallback(
    (accountId: string) => resolveProxyForAccount(proxies, accountId, proxyAssignments),
    [proxies, proxyAssignments],
  );

  const assignProxyGroup = useCallback(
    async (accountId: string, groupId: string) => {
      const result = assignProxyFromGroup(proxies, accountId, proxyAssignments, groupId);
      if (result.error || !result.proxy) {
        throw new Error(result.error ?? "Could not assign a proxy from that group.");
      }
      await persistAssignments(result.assignments);
      return result.proxy;
    },
    [persistAssignments, proxies, proxyAssignments],
  );

  const assignProxyGroupMany = useCallback(
    async (accountIds: string[], groupId: string) => {
      const unique = [...new Set(accountIds)];
      let assignments = proxyAssignments;
      const assigned: ProxyEntry[] = [];
      let error: string | null = null;
      for (const accountId of unique) {
        const result = assignProxyFromGroup(proxies, accountId, assignments, groupId);
        if (result.error || !result.proxy) {
          error = result.error ?? "Could not assign a proxy from that group.";
          continue;
        }
        assignments = result.assignments;
        assigned.push(result.proxy);
      }
      if (assigned.length > 0) {
        await persistAssignments(assignments);
      }
      return { assigned, error };
    },
    [persistAssignments, proxies, proxyAssignments],
  );

  const refreshProxyForAccount = useCallback(
    async (accountId: string) => {
      const result = reassignProxyForAccount(proxies, accountId, proxyAssignments);
      if (result.error || !result.proxy) {
        throw new Error(result.error ?? "Could not reassign proxy.");
      }
      await persistAssignments(result.assignments);
      return result.proxy;
    },
    [persistAssignments, proxies, proxyAssignments],
  );

  const updatePythonPath = useCallback(async (nextPath: string) => {
    setPythonPath(nextPath);
    await savePythonPath(nextPath);
    setCamoufoxStatus(null);
  }, []);

  const setPythonPathDraft = useCallback((nextPath: string) => {
    setPythonPath(nextPath);
  }, []);

  const persistPythonPath = useCallback(async () => {
    await savePythonPath(pythonPath);
  }, [pythonPath]);

  const testCamoufox = useCallback(async () => {
    await persistPythonPath();
    const result = await checkCamoufoxReady(pythonPath);
    setCamoufoxStatus(result);
    return result;
  }, [persistPythonPath, pythonPath]);

  const openSessionForAccount = useCallback(
    async (
      credential: Credential,
      profiles: ProfileSummary[],
      group: EmailSessionGroup,
      extras?: {
        startUrl?: string;
        automation?: string;
        entryId?: string;
        loginEmail?: string;
        loginPassword?: string;
        onProxyAttempt?: (update: { attempt: number; maxAttempts: number; endpoint: string }) => void | Promise<void>;
        shouldStop?: () => boolean;
      },
    ): Promise<BrowserSessionLaunchResult> => {
      await persistPythonPath();
      const adopted = adoptEmailProxyAssignments(group.credentials, proxyAssignments);
      const { result, proxyAssignments: nextAssignments } = await openBrowserSession({
        credential,
        emailCredentials: group.credentials,
        profiles,
        proxies,
        proxyAssignments: adopted,
        pythonPath: pythonPath.trim() || undefined,
        startUrl: extras?.startUrl,
        automation: extras?.automation,
        entryId: extras?.entryId,
        loginEmail: extras?.loginEmail,
        loginPassword: extras?.loginPassword,
        onProxyAttempt: extras?.onProxyAttempt,
        shouldStop: extras?.shouldStop,
      });

      const assignmentsChanged =
        Object.keys(nextAssignments).length !== Object.keys(proxyAssignments).length ||
        Object.entries(nextAssignments).some(
          ([accountId, proxyId]) => proxyAssignments[accountId] !== proxyId,
        );

      if (assignmentsChanged) {
        await persistAssignments(nextAssignments);
      }

      setRunningAccountIds((current) => new Set(current).add(emailSessionKey(credential)));
      void refreshRunningSessions();

      return result;
    },
    [proxies, proxyAssignments, pythonPath, persistPythonPath, persistAssignments, refreshRunningSessions],
  );

  const stopSession = useCallback(async (sessionId: string) => {
    await stopBrowserSession(sessionId);
    setRunningAccountIds((current) => {
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
  }, []);

  const isAccountSessionRunning = useCallback(
    (accountId: string) => runningAccountIds.has(accountId),
    [runningAccountIds],
  );

  return {
    proxies,
    proxyGroups,
    proxyAssignments,
    pythonPath,
    camoufoxStatus,
    bundledRuntime,
    runningAccountIds,
    loading,
    refreshProxies,
    replaceProxies,
    createProxyGroup,
    removeProxyGroup,
    importProxiesToGroup,
    toggleProxy,
    removeProxies,
    syncAssignments,
    getAssignedProxy,
    assignProxyGroup,
    assignProxyGroupMany,
    refreshProxyForAccount,
    updatePythonPath,
    setPythonPathDraft,
    testCamoufox,
    openSessionForAccount,
    stopSession,
    isAccountSessionRunning,
    enabledProxyCount: proxies.filter((proxy) => proxy.enabled).length,
  };
}
