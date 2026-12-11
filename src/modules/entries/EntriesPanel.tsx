import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { listEntries, listImapAccounts, saveEntries } from "../../lib/api";
import { formatInvokeError } from "../../lib/formatInvokeError";
import { initLocalDataStore } from "../../lib/localDataStore";
import { isTauriRuntime } from "../../lib/env";
import { ACCOUNT_SITES } from "../../lib/profileEmailUtils";
import type { AutomationEntry, Credential, EntryAccountSource, EntryStatus, ImapAccount, ProfileSummary } from "../../lib/types";
import { useResizableTableColumns } from "../../hooks/useResizableTableColumns";
import { ResizableTh, TableColGroup } from "../../components/ResizableTable";
import { ConfirmDeleteModal } from "../../components/ConfirmDeleteModal";
import { Field } from "../../components/ui";
import { useBrowserSessions } from "../browserSessions/useBrowserSessions";
import { proxyGroupLabel, sortProxyGroups } from "../browserSessions/proxyGroupUtils";
import type { ProxyEntry, ProxyGroup } from "../browserSessions/types";
import {
  ENTRY_AUTOMATIONS,
  applyEntryResult,
  automationById,
  automationLabel,
  countEntries,
  entryIdentity,
  reportByAutomation,
} from "./automations";
import { sessionKeyForEntry, sessionLaunchForEntry } from "./startEntry";

interface EntriesPanelProps {
  credentials: Credential[];
  profiles: ProfileSummary[];
}

interface EntryAutomationEvent {
  entryId: string;
  ok: boolean;
  message: string;
}

const ENTRY_COLUMNS = ["select", "site", "account", "proxy", "automation", "status", "actions"] as const;
const MAX_OPEN_BROWSERS = 5;
const WAITING_FOR_BROWSER = "Waiting. 5 browsers are already open.";

type StatusFilter = "all" | EntryStatus;

function siteOptions(credentials: Credential[]): string[] {
  const known = new Set(ACCOUNT_SITES.map((site) => site.toLowerCase()));
  const extras = [
    ...new Set(
      credentials
        .map((credential) => credential.site.trim())
        .filter((site) => site && !known.has(site.toLowerCase())),
    ),
  ].sort((left, right) => left.localeCompare(right));
  return [...ACCOUNT_SITES, ...extras];
}

function credentialsForSite(credentials: Credential[], site: string): Credential[] {
  const needle = site.trim().toLowerCase();
  return credentials
    .filter((credential) => credential.site.trim().toLowerCase() === needle && credential.username.trim())
    .sort((left, right) => left.username.localeCompare(right.username));
}

function imapLabel(account: ImapAccount): string {
  const name = account.name.trim();
  const email = account.username.trim();
  if (name && email && name.toLowerCase() !== email.toLowerCase()) {
    return `${name} · ${email}`;
  }
  return name || email || account.id;
}

function sourceLabel(source: EntryAccountSource): string {
  return source === "imap" ? "IMAP key" : "Email + password";
}

function resultLabel(status: EntryStatus, running: boolean): string {
  if (running) return "Running";
  if (status === "success") return "Succeeded";
  if (status === "failed") return "Failed";
  return "Queued";
}

function proxyEndpoint(proxy: Pick<ProxyEntry, "host" | "port"> | null): string {
  return proxy ? `${proxy.host}:${proxy.port}` : "—";
}

export function EntriesPanel({ credentials, profiles }: EntriesPanelProps) {
  const [entries, setEntries] = useState<AutomationEntry[]>([]);
  const [imapAccounts, setImapAccounts] = useState<ImapAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [loadOpen, setLoadOpen] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [runningIds, setRunningIds] = useState<Set<string>>(new Set());
  const [openSessions, setOpenSessions] = useState<Record<string, string>>({});
  const [removeOpen, setRemoveOpen] = useState(false);
  const [proxyOpen, setProxyOpen] = useState(false);
  const entriesRef = useRef<AutomationEntry[]>([]);
  const runningSessionsRef = useRef<Record<string, string>>({});
  const stopRequestedRef = useRef<Set<string>>(new Set());
  const claimedIdsRef = useRef<Set<string>>(new Set());
  const launchQueueRef = useRef<Promise<void>>(Promise.resolve());
  const sessions = useBrowserSessions();
  const proxyGroups = useMemo(() => sortProxyGroups(sessions.proxyGroups), [sessions.proxyGroups]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      try {
        await initLocalDataStore();
        const [nextEntries, nextImap] = await Promise.all([listEntries(), listImapAccounts()]);
        if (!cancelled) {
          entriesRef.current = nextEntries;
          setEntries(nextEntries);
          setImapAccounts(nextImap);
        }
      } catch (error) {
        if (!cancelled) {
          setStatus(error instanceof Error ? error.message : "Could not load entries.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const counts = useMemo(() => countEntries(entries), [entries]);
  const automationReport = useMemo(() => reportByAutomation(entries), [entries]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (statusFilter !== "all" && entry.status !== statusFilter) return false;
      if (!needle) return true;
      return [entry.site, entry.accountLabel, sourceLabel(entry.accountSource), automationLabel(entry.automationId), entry.message]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [entries, query, statusFilter]);

  const tableColumns = useResizableTableColumns({
    columnIds: ENTRY_COLUMNS,
    lockedIds: ["select"],
    flexIds: ["account", "proxy"],
            minWidths: { select: 44, actions: 72, automation: 148 },
    maxWidths: { select: 44, actions: 96 },
    storageKey: "entries-proxy-text",
    fitKey: filtered
      .map((entry) =>
        [entry.id, entry.site, entry.accountLabel, entry.accountSource, entry.automationId, entry.status].join("\t"),
      )
      .join("\n"),
  });

  const commitEntries = async (next: AutomationEntry[]) => {
    entriesRef.current = next;
    setEntries(next);
    await saveEntries(next);
  };

  const patchEntry = async (id: string, updater: (entry: AutomationEntry) => AutomationEntry) => {
    const next = entriesRef.current.map((entry) => (entry.id === id ? updater(entry) : entry));
    await commitEntries(next);
  };

  const finishRunning = (id: string) => {
    setRunningIds((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };

  const rememberSession = (id: string, sessionId: string) => {
    runningSessionsRef.current[id] = sessionId;
    setOpenSessions((current) => ({ ...current, [id]: sessionId }));
  };

  const forgetSession = (id: string) => {
    delete runningSessionsRef.current[id];
    setOpenSessions((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const markStopped = (id: string) => {
    finishRunning(id);
    forgetSession(id);
    const current = entriesRef.current.find((entry) => entry.id === id);
    if (current?.status === "queued") {
      void patchEntry(id, (entry) =>
        entry.status === "queued"
          ? { ...entry, message: "Stopped.", updatedAt: new Date().toISOString() }
          : entry,
      );
    }
  };

  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    let unlistenProgress: (() => void) | undefined;
    let unlistenAutomation: (() => void) | undefined;
    let unlistenEnded: (() => void) | undefined;
    let cancelled = false;

    void listen<EntryAutomationEvent>("entry-automation-progress", (event) => {
      const { entryId, message } = event.payload;
      if (!entryId || !message) return;
      void patchEntry(entryId, (entry) =>
        entry.status === "queued" ? { ...entry, message, updatedAt: new Date().toISOString() } : entry,
      );
    }).then((dispose) => {
      if (cancelled) dispose();
      else unlistenProgress = dispose;
    });

    void listen<EntryAutomationEvent>("entry-automation", (event) => {
      const { entryId, ok, message } = event.payload;
      if (!entryId) return;
      if (stopRequestedRef.current.has(entryId)) {
        markStopped(entryId);
        return;
      }
      finishRunning(entryId);
      const current = entriesRef.current.find((entry) => entry.id === entryId);
      if (!current) return;
      void patchEntry(entryId, (entry) => applyEntryResult(entry, ok ? "success" : "failed", message));
    }).then((dispose) => {
      if (cancelled) dispose();
      else unlistenAutomation = dispose;
    });

    void listen<string>("browser-session-ended", (event) => {
      const sessionKey = event.payload;
      const ended = Object.entries(runningSessionsRef.current)
        .filter(([, key]) => key === sessionKey)
        .map(([id]) => id);
      for (const id of ended) {
        const stopped = stopRequestedRef.current.has(id);
        const current = entriesRef.current.find((entry) => entry.id === id);
        finishRunning(id);
        forgetSession(id);
        if (stopped) {
          if (current && current.status === "queued") {
            void patchEntry(id, (entry) =>
              entry.status === "queued"
                ? { ...entry, message: "Stopped.", updatedAt: new Date().toISOString() }
                : entry,
            );
          }
          continue;
        }
        if (current && current.status === "queued") {
          void patchEntry(id, (entry) =>
            applyEntryResult(entry, "failed", "The browser closed before Target sign in opened."),
          );
        }
      }
    }).then((dispose) => {
      if (cancelled) dispose();
      else unlistenEnded = dispose;
    });

    return () => {
      cancelled = true;
      unlistenProgress?.();
      unlistenAutomation?.();
      unlistenEnded?.();
    };
  }, []);

  const toggleFilter = (next: EntryStatus) => {
    setStatusFilter((current) => (current === next ? "all" : next));
  };

  const visibleIds = filtered.map((entry) => entry.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));

  const toggleSelected = (id: string) => {
    setSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const toggleVisible = () => {
    setSelectedIds((current) => {
      if (allVisibleSelected) {
        return current.filter((id) => !visibleIds.includes(id));
      }
      return [...new Set([...current, ...visibleIds])];
    });
  };

  const waitForBrowserSlot = async (entryId: string) => {
    let announced = false;
    while (Object.keys(runningSessionsRef.current).length >= MAX_OPEN_BROWSERS) {
      if (stopRequestedRef.current.has(entryId)) return;
      if (!announced) {
        announced = true;
        setStatus(WAITING_FOR_BROWSER);
        await patchEntry(entryId, (entry) =>
          entry.status === "queued"
            ? { ...entry, message: WAITING_FOR_BROWSER, updatedAt: new Date().toISOString() }
            : entry,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  };

  const runStartEntries = async (pending: AutomationEntry[]) => {
    let started = 0;
    setStatus(null);
    try {
      for (let index = 0; index < pending.length; index += 1) {
        const entry = pending[index];
        try {
          if (stopRequestedRef.current.has(entry.id)) {
            markStopped(entry.id);
            continue;
          }
          await waitForBrowserSlot(entry.id);
          if (stopRequestedRef.current.has(entry.id)) {
            markStopped(entry.id);
            continue;
          }
          setBusy(true);
          setStatus(`Starting ${index + 1} of ${pending.length}: ${entry.accountLabel}`);
          const launch = sessionLaunchForEntry(entry, credentials, imapAccounts);
          await patchEntry(entry.id, (current) => ({
            ...current,
            status: "queued",
            message: "Checking the proxy…",
            updatedAt: new Date().toISOString(),
            finishedAt: undefined,
          }));
          const openingBrowser = launch.automation === "open-browser";
          const result = await sessions.openSessionForAccount(launch.credential, profiles, launch.group, {
            startUrl: launch.startUrl,
            automation: openingBrowser ? undefined : launch.automation,
            entryId: entry.id,
            loginEmail: openingBrowser ? undefined : launch.loginEmail,
            loginPassword: openingBrowser ? undefined : launch.loginPassword,
            shouldStop: () => stopRequestedRef.current.has(entry.id),
            onProxyAttempt: async ({ attempt, maxAttempts, endpoint }) => {
              const message =
                attempt === 1
                  ? `Checking proxy ${endpoint}…`
                  : `Proxy failed. Trying ${endpoint} (${attempt} of ${maxAttempts})…`;
              await patchEntry(entry.id, (current) =>
                current.status === "queued" ? { ...current, message, updatedAt: new Date().toISOString() } : current,
              );
            },
          });
          rememberSession(entry.id, result.sessionId);
          if (stopRequestedRef.current.has(entry.id)) {
            await sessions.stopSession(result.sessionId);
            continue;
          }
          started += 1;
          if (openingBrowser) {
            finishRunning(entry.id);
            await patchEntry(entry.id, (current) => applyEntryResult(current, "success", "Opened the saved browser."));
          } else {
            await patchEntry(entry.id, (current) =>
              current.status === "queued"
                ? { ...current, message: "Signing in with the password.", updatedAt: new Date().toISOString() }
                : current,
            );
          }
        } catch (error) {
          if (stopRequestedRef.current.has(entry.id)) {
            markStopped(entry.id);
            continue;
          }
          finishRunning(entry.id);
          forgetSession(entry.id);
          const message = formatInvokeError(error, "Could not start that entry.");
          setStatus(message);
          await patchEntry(entry.id, (current) => applyEntryResult(current, "failed", message));
        } finally {
          claimedIdsRef.current.delete(entry.id);
          setBusy(false);
        }
      }
      if (started === pending.length) {
        setStatus(`Started ${pending.length} ${pending.length === 1 ? "entry" : "entries"}.`);
      } else if (started > 0) {
        setStatus(`Started ${started} of ${pending.length}.`);
      }
    } finally {
      setBusy(false);
    }
  };

  const startEntries = (batch: AutomationEntry[]) => {
    const pending = batch.filter(
      (entry) =>
        !runningIds.has(entry.id) &&
        !claimedIdsRef.current.has(entry.id) &&
        !runningSessionsRef.current[entry.id],
    );
    if (pending.length === 0) return;
    for (const entry of pending) {
      claimedIdsRef.current.add(entry.id);
      stopRequestedRef.current.delete(entry.id);
    }
    setRunningIds((current) => {
      const next = new Set(current);
      for (const entry of pending) next.add(entry.id);
      return next;
    });
    launchQueueRef.current = launchQueueRef.current
      .catch(() => undefined)
      .then(() => runStartEntries(pending));
  };

  const changeSelectedTasks = async (automationId: string) => {
    if (!automationId) return;
    const chosen = entriesRef.current.filter((entry) => selectedIds.includes(entry.id));
    const openIds = new Set(
      chosen.filter((entry) => runningIds.has(entry.id) || openSessions[entry.id]).map((entry) => entry.id),
    );
    const updating = new Set(chosen.filter((entry) => !openIds.has(entry.id)).map((entry) => entry.id));
    if (updating.size === 0) {
      setStatus(
        openIds.size > 0
          ? "Stop the selected entries before changing their task."
          : "Select at least one entry.",
      );
      return;
    }

    const reserved = new Set(
      entriesRef.current
        .filter((entry) => !updating.has(entry.id) && entry.status === "queued")
        .map((entry) => entryIdentity(entry)),
    );
    const now = new Date().toISOString();
    let changed = 0;
    let already = 0;
    let clashes = 0;
    const next = entriesRef.current.map((entry) => {
      if (!updating.has(entry.id)) return entry;
      if (entry.automationId === automationId) {
        already += 1;
        if (entry.status === "queued") reserved.add(entryIdentity(entry));
        return entry;
      }
      const identity = entryIdentity({ ...entry, automationId });
      if (reserved.has(identity)) {
        clashes += 1;
        return entry;
      }
      reserved.add(identity);
      changed += 1;
      return {
        ...entry,
        automationId,
        status: "queued" as const,
        message: "",
        updatedAt: now,
        finishedAt: undefined,
      };
    });

    const label = automationLabel(automationId);
    if (changed === 0) {
      setStatus(
        clashes > 0
          ? "That account is already queued for this task."
          : `Those entries are already set to ${label}.`,
      );
      return;
    }

    try {
      await commitEntries(next);
      const notes = [`Set ${changed} ${changed === 1 ? "entry" : "entries"} to ${label}.`];
      if (openIds.size > 0) {
        notes.push(
          `${openIds.size} ${openIds.size === 1 ? "entry is" : "entries are"} still open, so ${openIds.size === 1 ? "it kept" : "they kept"} the current task.`,
        );
      }
      if (clashes > 0) notes.push(`${clashes} ${clashes === 1 ? "was" : "were"} already queued for ${label}.`);
      if (already > 0) notes.push(`${already} ${already === 1 ? "was" : "were"} already ${label}.`);
      setStatus(notes.join(" "));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not change those tasks.");
    }
  };

  const changeSelectedProxies = async (groupId: string) => {
    const chosen = entriesRef.current.filter((entry) => selectedIds.includes(entry.id));
    const keys: string[] = [];
    const seen = new Set<string>();
    let openSkipped = 0;
    let missingEmail = 0;
    for (const entry of chosen) {
      const sessionKey = sessionKeyForEntry(entry, credentials, imapAccounts);
      if (!sessionKey) {
        missingEmail += 1;
        continue;
      }
      if (runningIds.has(entry.id) || openSessions[entry.id]) {
        openSkipped += 1;
        continue;
      }
      if (seen.has(sessionKey)) continue;
      seen.add(sessionKey);
      keys.push(sessionKey);
    }
    if (keys.length === 0) {
      setProxyOpen(false);
      setStatus(
        openSkipped > 0
          ? "Stop the selected entries before changing their proxy."
          : "The selected entries have no email, so a proxy cannot be assigned.",
      );
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const result = await sessions.assignProxyGroupMany(keys, groupId);
      const groupName = proxyGroupLabel(proxyGroups, groupId);
      if (result.assigned.length === 0) {
        setStatus(result.error ?? "Could not change those proxies.");
        return;
      }
      const notes = [
        `Assigned ${result.assigned.length} ${result.assigned.length === 1 ? "entry" : "entries"} to proxies from ${groupName}.`,
      ];
      if (openSkipped > 0) {
        notes.push(
          `${openSkipped} ${openSkipped === 1 ? "entry is" : "entries are"} still open, so ${openSkipped === 1 ? "it kept" : "they kept"} the current proxy.`,
        );
      }
      if (missingEmail > 0) {
        notes.push(`${missingEmail} ${missingEmail === 1 ? "entry has" : "entries have"} no email.`);
      }
      if (result.error) notes.push(result.error);
      setStatus(notes.join(" "));
      setProxyOpen(false);
    } catch (error) {
      setStatus(formatInvokeError(error, "Could not change those proxies."));
    } finally {
      setBusy(false);
    }
  };

  const stopEntry = async (entry: AutomationEntry) => {
    stopRequestedRef.current.add(entry.id);
    const sessionId = runningSessionsRef.current[entry.id];
    if (!sessionId) return;
    setStatus(null);
    try {
      await sessions.stopSession(sessionId);
    } catch (error) {
      markStopped(entry.id);
      stopRequestedRef.current.delete(entry.id);
      setStatus(formatInvokeError(error, "Could not stop that entry."));
    }
  };

  const selectedEntries = entries.filter((entry) => selectedIds.includes(entry.id));
  const selectedRunning = selectedEntries.filter(
    (entry) => runningIds.has(entry.id) || Boolean(openSessions[entry.id]),
  );

  const stopSelected = async () => {
    if (selectedRunning.length === 0) {
      setStatus("Select a running entry to stop.");
      return;
    }
    setStatus(
      `Stopping ${selectedRunning.length} ${selectedRunning.length === 1 ? "entry" : "entries"}.`,
    );
    for (const entry of selectedRunning) {
      await stopEntry(entry);
    }
  };

  const handleRemoveSelected = async () => {
    const removing = entriesRef.current.filter((entry) => selectedIds.includes(entry.id));
    if (removing.length === 0) {
      setRemoveOpen(false);
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      for (const entry of removing) {
        const sessionId = runningSessionsRef.current[entry.id];
        if (!sessionId) continue;
        stopRequestedRef.current.add(entry.id);
        try {
          await sessions.stopSession(sessionId);
        } catch {
          stopRequestedRef.current.delete(entry.id);
        }
        finishRunning(entry.id);
        forgetSession(entry.id);
      }
      const drop = new Set(removing.map((entry) => entry.id));
      await commitEntries(entriesRef.current.filter((entry) => !drop.has(entry.id)));
      setSelectedIds((current) => current.filter((id) => !drop.has(id)));
      setRemoveOpen(false);
      setStatus(`Removed ${removing.length} ${removing.length === 1 ? "entry" : "entries"}.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not remove the selected entries.");
    } finally {
      setBusy(false);
    }
  };

  const handleLoaded = async (created: AutomationEntry[], skipped: number) => {
    setBusy(true);
    setStatus(null);
    try {
      const next = [...created, ...entriesRef.current];
      await commitEntries(next);
      const automation = automationLabel(created[0]?.automationId || "");
      const site = created[0]?.site || "accounts";
      const skippedNote = skipped > 0 ? ` ${skipped} already queued.` : "";
      setStatus(
        created.length > 0
          ? `Loaded ${created.length} ${site} ${created.length === 1 ? "account" : "accounts"} for ${automation}.${skippedNote}`
          : `Those accounts are already queued${automation ? ` for ${automation}` : ""}.`,
      );
      setLoadOpen(false);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save entries.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="entries-panel">
      <section className="card browser-sessions-card">
        <div className="card-header card-header-tight">
          <div>
            <h2>Entries</h2>
            <p className="muted">
              Load a site and an account, then choose a task. Start a row, the selected
              rows, or every queued row. Stop closes that entry&apos;s browser.
            </p>
          </div>
        </div>

        <div className="entries-tiles orders-tiles" role="group" aria-label="Entry results">
          <button
            type="button"
            className={`order-tile${statusFilter === "queued" ? " is-active" : ""}`}
            onClick={() => toggleFilter("queued")}
          >
            <span className="order-tile-label">Queued</span>
            <strong className="order-tile-value">{counts.queued}</strong>
            <span className="order-tile-hint">Not started yet</span>
          </button>
          <button
            type="button"
            className={`order-tile order-tile-success${statusFilter === "success" ? " is-active" : ""}`}
            onClick={() => toggleFilter("success")}
          >
            <span className="order-tile-label">Succeeded</span>
            <strong className="order-tile-value">{counts.success}</strong>
            <span className="order-tile-hint">Automation finished</span>
          </button>
          <button
            type="button"
            className={`order-tile order-tile-danger${statusFilter === "failed" ? " is-active" : ""}`}
            onClick={() => toggleFilter("failed")}
          >
            <span className="order-tile-label">Failed</span>
            <strong className="order-tile-value">{counts.failed}</strong>
            <span className="order-tile-hint">Automation did not finish</span>
          </button>
        </div>

        {automationReport.length > 0 ? (
          <ul className="entries-report">
            {automationReport.map((row) => (
              <li key={row.id}>
                <strong>{row.label}</strong>
                <span>{row.success} succeeded</span>
                <span>{row.failed} failed</span>
                <span>{row.queued} queued</span>
              </li>
            ))}
          </ul>
        ) : null}

        <div className="browser-sessions-profiles">
          <div className="browser-sessions-profiles-header">
            <h3>Loaded accounts</h3>
            <div className="entries-toolbar-actions">
              <input
                className="table-search"
                placeholder="Search entries"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <select
                className="entry-task-select"
                aria-label="Set task for selected entries"
                value=""
                disabled={busy || selectedEntries.length === 0}
                onChange={(event) => {
                  const taskId = event.currentTarget.value;
                  event.currentTarget.value = "";
                  if (!taskId) return;
                  void changeSelectedTasks(taskId);
                }}
              >
                <option value="">Set task…</option>
                {ENTRY_AUTOMATIONS.map((automation) => (
                  <option key={automation.id} value={automation.id}>
                    {automation.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-primary btn-compact"
                disabled={busy || selectedIds.length === 0}
                onClick={() => void startEntries(entries.filter((entry) => selectedIds.includes(entry.id)))}
              >
                Start selected
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact confirm-delete-btn"
                disabled={selectedRunning.length === 0}
                onClick={() => void stopSelected()}
              >
                Stop selected
              </button>
              <button
                type="button"
                className="btn-primary btn-compact"
                disabled={busy || counts.queued === 0}
                onClick={() => void startEntries(entries.filter((entry) => entry.status === "queued"))}
              >
                Start all queued
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact"
                disabled={busy || selectedEntries.length === 0}
                onClick={() => setProxyOpen(true)}
              >
                Change Proxy
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact confirm-delete-btn"
                disabled={busy || selectedEntries.length === 0}
                onClick={() => setRemoveOpen(true)}
              >
                Remove
              </button>
              <button type="button" className="btn-secondary btn-compact" disabled={busy} onClick={() => setLoadOpen(true)}>
                Load accounts
              </button>
            </div>
          </div>

          <div className="accounts-table-wrap">
            <div className="table-scroll">
              <table
                ref={tableColumns.tableRef}
                className={`profiles-table accounts-table browser-sessions-table ${tableColumns.tableClassName}`.trim()}
              >
                <TableColGroup columns={tableColumns} />
                <thead>
                  <tr>
                    <ResizableTh columns={tableColumns} id="select" className="col-select">
                      <input
                        type="checkbox"
                        aria-label="Select visible entries"
                        checked={allVisibleSelected}
                        onChange={toggleVisible}
                      />
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="site">
                      Site
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="account">
                      Account
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="proxy">
                      Proxy
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="automation">
                      Automation Task
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="status">
                      Status
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="actions" className="col-actions">
                      Actions
                    </ResizableTh>
                  </tr>
                </thead>
                <tbody>
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={ENTRY_COLUMNS.length} className="table-empty">
                        {loading
                          ? "Loading entries…"
                          : entries.length === 0
                            ? "No entries yet. Load accounts and choose a task."
                            : "No entries match this filter."}
                      </td>
                    </tr>
                  ) : (
                    filtered.map((entry) => {
                      const active = runningIds.has(entry.id);
                      const canStop = active || Boolean(openSessions[entry.id]);
                      return (
                      <tr key={entry.id}>
                        <td className="col-select">
                          <input
                            type="checkbox"
                            aria-label={`Select ${entry.accountLabel}`}
                            checked={selectedIds.includes(entry.id)}
                            onChange={() => toggleSelected(entry.id)}
                          />
                        </td>
                        <td>{entry.site}</td>
                        <td className="col-email" title={entry.accountLabel}>
                          {entry.accountLabel}
                        </td>
                        <td>
                          {(() => {
                            const sessionKey = sessionKeyForEntry(entry, credentials, imapAccounts);
                            const proxy = sessionKey ? sessions.getAssignedProxy(sessionKey) : null;
                            const endpoint = proxyEndpoint(proxy);
                            const groupName = proxy ? proxyGroupLabel(proxyGroups, proxy.groupId) : "";
                            return (
                              <div className="entry-proxy">
                                <span className="entry-proxy-label" title={proxy ? `${endpoint} · ${groupName}` : undefined}>
                                  {endpoint}
                                </span>
                                {groupName ? <span className="entry-proxy-group">{groupName}</span> : null}
                              </div>
                            );
                          })()}
                        </td>
                        <td title={automationById(entry.automationId)?.detail}>{automationLabel(entry.automationId)}</td>
                        <td>
                          <span
                            className={`entry-result entry-result-${active ? "running" : entry.status}`}
                            title={entry.message || undefined}
                          >
                            {resultLabel(entry.status, active)}
                          </span>
                          {entry.message ? <span className="entry-result-message">{entry.message}</span> : null}
                        </td>
                        <td className="col-actions">
                          <button
                            type="button"
                            className={`btn-compact${canStop ? " btn-secondary confirm-delete-btn" : " btn-primary"}`}
                            disabled={!canStop && busy}
                            onClick={() => void (canStop ? stopEntry(entry) : startEntries([entry]))}
                          >
                            {canStop ? "Stop" : "Start"}
                          </button>
                        </td>
                      </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {status ? <p className="form-status browser-sessions-status">{status}</p> : null}
      </section>

      <ConfirmDeleteModal
        open={removeOpen}
        title="Remove entries"
        message={
          selectedRunning.length > 0
            ? `Remove ${selectedEntries.length} selected ${selectedEntries.length === 1 ? "entry" : "entries"}? Browsers for running entries will close.`
            : `Remove ${selectedEntries.length} selected ${selectedEntries.length === 1 ? "entry" : "entries"}?`
        }
        confirmLabel="Remove"
        busy={busy}
        onClose={() => setRemoveOpen(false)}
        onConfirm={() => void handleRemoveSelected()}
      />

      <ChangeProxyModal
        open={proxyOpen}
        groups={proxyGroups}
        count={selectedEntries.length}
        busy={busy}
        onClose={() => setProxyOpen(false)}
        onConfirm={(groupId) => void changeSelectedProxies(groupId)}
      />

      {loadOpen ? (
        <LoadEntriesModal
          credentials={credentials}
          imapAccounts={imapAccounts}
          entries={entries}
          busy={busy}
          onClose={() => setLoadOpen(false)}
          onLoad={(created, skipped) => void handleLoaded(created, skipped)}
        />
      ) : null}
    </div>
  );
}

interface ChangeProxyModalProps {
  open: boolean;
  groups: ProxyGroup[];
  count: number;
  busy: boolean;
  onClose: () => void;
  onConfirm: (groupId: string) => void;
}

function ChangeProxyModal({ open, groups, count, busy, onClose, onConfirm }: ChangeProxyModalProps) {
  const [groupId, setGroupId] = useState(groups[0]?.id ?? "");

  useEffect(() => {
    if (open) setGroupId(groups[0]?.id ?? "");
  }, [open, groups]);

  if (!open) return null;

  const noun = count === 1 ? "entry" : "entries";

  return (
    <div className="modal-overlay">
      <div className="modal-dialog modal-dialog-sm" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <strong>Change proxy</strong>
        </div>
        <div className="modal-body">
          <p className="confirm-delete-message">
            Assign a proxy from one group to {count} selected {noun}. Each account gets its own unused proxy.
            Entries with an open browser keep their current proxy.
          </p>
          <Field label="Proxy group">
            <select
              aria-label="Proxy group"
              value={groupId}
              disabled={busy || groups.length === 0}
              onChange={(event) => setGroupId(event.target.value)}
            >
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="button-row compact">
            <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={busy || !groupId}
              onClick={() => onConfirm(groupId)}
            >
              Change proxy
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

interface LoadEntriesModalProps {
  credentials: Credential[];
  imapAccounts: ImapAccount[];
  entries: AutomationEntry[];
  busy: boolean;
  onClose: () => void;
  onLoad: (created: AutomationEntry[], skipped: number) => void;
}

function LoadEntriesModal({ credentials, imapAccounts, entries, busy, onClose, onLoad }: LoadEntriesModalProps) {
  const sites = useMemo(() => siteOptions(credentials), [credentials]);
  const [site, setSite] = useState(sites[0] ?? "Target");
  const [source, setSource] = useState<EntryAccountSource>("credential");
  const [automationId, setAutomationId] = useState(ENTRY_AUTOMATIONS[0]?.id ?? "");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const accounts = useMemo(() => {
    if (source === "imap") {
      return imapAccounts.map((account) => ({ id: account.id, label: imapLabel(account) }));
    }
    return credentialsForSite(credentials, site).map((credential) => ({
      id: credential.id,
      label: credential.username.trim(),
    }));
  }, [credentials, imapAccounts, site, source]);

  useEffect(() => {
    setSelectedIds([]);
    setError(null);
  }, [site, source]);

  const allSelected = accounts.length > 0 && accounts.every((account) => selectedIds.includes(account.id));

  const toggleAccount = (id: string) => {
    setSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const toggleAll = () => {
    setSelectedIds(allSelected ? [] : accounts.map((account) => account.id));
  };

  const handleLoad = () => {
    if (!site.trim()) {
      setError("Choose a site.");
      return;
    }
    if (!automationId) {
      setError("Choose a task.");
      return;
    }
    if (selectedIds.length === 0) {
      setError("Select at least one account.");
      return;
    }

    const queued = new Set(
      entries.filter((entry) => entry.status === "queued").map((entry) => entryIdentity(entry)),
    );
    const now = new Date().toISOString();
    const created: AutomationEntry[] = [];
    let skipped = 0;
    for (const id of selectedIds) {
      const account = accounts.find((item) => item.id === id);
      if (!account) continue;
      const draft = {
        site: site.trim(),
        accountSource: source,
        accountId: id,
        automationId,
      };
      if (queued.has(entryIdentity(draft))) {
        skipped += 1;
        continue;
      }
      created.push({
        ...draft,
        id: crypto.randomUUID(),
        accountLabel: account.label,
        status: "queued",
        message: "",
        createdAt: now,
        updatedAt: now,
      });
    }
    onLoad(created, skipped);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-dialog" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <strong>Load accounts</strong>
          <button type="button" className="tool-btn tool-btn-cyan" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="modal-body">
          <Field label="Site">
            <select value={site} onChange={(event) => setSite(event.target.value)}>
              {sites.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Account source">
            <div className="entries-source-toggle" role="group" aria-label="Account source">
              <button
                type="button"
                className={source === "credential" ? "is-active" : undefined}
                onClick={() => setSource("credential")}
              >
                Email + password
              </button>
              <button
                type="button"
                className={source === "imap" ? "is-active" : undefined}
                onClick={() => setSource("imap")}
              >
                IMAP key
              </button>
            </div>
          </Field>
          <Field
            label="Automation Task"
            hint={automationById(automationId)?.detail}
          >
            <select value={automationId} onChange={(event) => setAutomationId(event.target.value)}>
              {ENTRY_AUTOMATIONS.map((automation) => (
                <option key={automation.id} value={automation.id}>
                  {automation.label}
                </option>
              ))}
            </select>
          </Field>
          <div className="entries-account-block">
            <div className="entries-account-heading">
              <span>{source === "imap" ? "IMAP keys" : `${site} accounts`}</span>
              {accounts.length > 0 ? (
                <button type="button" className="btn-secondary btn-compact" onClick={toggleAll}>
                  {allSelected ? "Clear" : "Select all"}
                </button>
              ) : null}
            </div>
            {accounts.length === 0 ? (
              <p className="muted entries-account-empty">
                {source === "imap"
                  ? "No IMAP keys yet. Add one under Mail."
                  : `No ${site} email and password saved. Add it on Accounts.`}
              </p>
            ) : (
              <div className="entries-account-list">
                {accounts.map((account) => (
                  <label key={account.id} className="entries-account-option">
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(account.id)}
                      onChange={() => toggleAccount(account.id)}
                    />
                    <span>{account.label}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          {error ? <p className="status-inline">{error}</p> : null}
          <div className="button-row compact">
            <button type="button" className="btn-primary" disabled={busy || accounts.length === 0} onClick={handleLoad}>
              {busy ? "Loading…" : "Load"}
            </button>
            <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
