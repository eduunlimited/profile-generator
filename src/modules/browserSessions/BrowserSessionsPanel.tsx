import { useEffect, useMemo, useState } from "react";
import { formatInvokeError } from "../../lib/formatInvokeError";
import type { Credential, ProfileSummary } from "../../lib/types";
import { useResizableTableColumns } from "../../hooks/useResizableTableColumns";
import { ResizableTh, TableColGroup } from "../../components/ResizableTable";
import {
  emailSessionIsRunning,
  formatLinkedProfilesForCredentials,
  groupCredentialsByEmail,
  type EmailSessionGroup,
} from "./accountSessions";
import { formatProxyLabel } from "./proxyPool";
import { ProxyPoolModal } from "./ProxyPoolModal";
import { useBrowserSessions } from "./useBrowserSessions";

interface BrowserSessionsPanelProps {
  credentials: Credential[];
  profiles: ProfileSummary[];
}

const SESSION_TABLE_COLUMNS = ["email", "sites", "profile", "proxy", "session"] as const;

function ProxyRefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M13.5 8a5.5 5.5 0 0 1-9.2 4.02l.72-.72A4.5 4.5 0 1 0 8 3.5V1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8 1.5 5.5 4 8 6.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function BrowserSessionsPanel({ credentials, profiles }: BrowserSessionsPanelProps) {
  const {
    proxies,
    proxyGroups,
    syncAssignments,
    getAssignedProxy,
    refreshProxyForAccount,
    openSessionForAccount,
    runningAccountIds,
    enabledProxyCount,
    loading,
    pythonPath,
    camoufoxStatus,
    bundledRuntime,
    setPythonPathDraft,
    testCamoufox,
    createProxyGroup,
    removeProxyGroup,
    importProxiesToGroup,
    toggleProxy,
    removeProxies,
  } = useBrowserSessions();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [testingCamoufox, setTestingCamoufox] = useState(false);
  const [proxyModalOpen, setProxyModalOpen] = useState(false);
  const [showSetup, setShowSetup] = useState(false);

  const sessionGroups = useMemo(() => groupCredentialsByEmail(credentials), [credentials]);
  const sessionKeys = useMemo(() => sessionGroups.map((group) => group.sessionKey), [sessionGroups]);

  useEffect(() => {
    if (loading || sessionKeys.length === 0) {
      return;
    }
    void syncAssignments(sessionKeys, credentials);
  }, [credentials, loading, proxies, sessionKeys, syncAssignments]);

  const filteredGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return sessionGroups;
    }
    return sessionGroups.filter((group) => {
      const linked = formatLinkedProfilesForCredentials(group.credentials, profiles);
      const sites = group.credentials.map((credential) => credential.site).join(" ");
      return [group.email, sites, linked].some((value) => value.toLowerCase().includes(needle));
    });
  }, [profiles, query, sessionGroups]);

  const sessionTableColumns = useResizableTableColumns({
    columnIds: SESSION_TABLE_COLUMNS,
    storageKey: "browser-sessions-email",
    fitKey: filteredGroups
      .map((group) =>
        [
          group.sessionKey,
          group.email,
          group.credentials.map((credential) => credential.site).join(","),
          formatLinkedProfilesForCredentials(group.credentials, profiles),
          (() => {
            const proxy = getAssignedProxy(group.sessionKey);
            return proxy ? formatProxyLabel(proxy) : "";
          })(),
          emailSessionIsRunning(group, runningAccountIds) ? "running" : "",
        ].join("\t"),
      )
      .join("\n"),
  });

  const handleRefreshProxy = async (sessionKey: string, email: string) => {
    setRefreshingId(sessionKey);
    setStatus(null);
    try {
      const proxy = await refreshProxyForAccount(sessionKey);
      setStatus(`Reassigned ${email} to ${formatProxyLabel(proxy)}.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not reassign proxy.");
    } finally {
      setRefreshingId(null);
    }
  };

  const handleTestCamoufox = async () => {
    setTestingCamoufox(true);
    setStatus(null);
    try {
      const result = await testCamoufox();
      setStatus(result.message);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not check Camoufox.");
    } finally {
      setTestingCamoufox(false);
    }
  };

  const handleOpenSession = async (credential: Credential, group: EmailSessionGroup) => {
    if (enabledProxyCount === 0) {
      setStatus("Add at least one enabled proxy before opening a session.");
      return;
    }

    setLaunchingId(credential.id);
    setStatus(null);
    try {
      const result = await openSessionForAccount(credential, profiles, group);
      const proxyHint = result.proxyLabel ? ` via ${result.proxyLabel}` : "";
      setStatus(
        `Opened ${credential.site} for ${group.email}${proxyHint}. Target and Walmart for this email share one device and one cookie jar. Close the window with X to save cookies.`,
      );
    } catch (error) {
      setStatus(formatInvokeError(error, "Could not open browser session."));
    } finally {
      setLaunchingId(null);
    }
  };

  const runBusy = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="browser-sessions-panel">
      <section className="card browser-sessions-card">
        <div className="card-header card-header-tight">
          <div>
            <h2>Browser sessions</h2>
            <p className="muted">
              One Camoufox profile per email. Target and Walmart for that login share the proxy,
              the device fingerprint, and the cookies. Closing the window saves cookies, and the
              next open loads that same profile.
            </p>
          </div>
        </div>

        <div className="browser-sessions-toolbar">
          <div className="browser-sessions-toolbar-left">
            <button
              type="button"
              className="btn-secondary btn-compact"
              onClick={() => setShowSetup((value) => !value)}
            >
              {showSetup ? "Hide setup" : "Camoufox setup"}
            </button>
            <span className="muted browser-sessions-proxy-summary">
              {loading
                ? "Loading proxies…"
                : `${enabledProxyCount} enabled / ${proxies.length} saved proxies`}
            </span>
          </div>
          <button
            type="button"
            className="btn-primary btn-compact"
            onClick={() => setProxyModalOpen(true)}
          >
            Manage proxies
          </button>
        </div>

        {showSetup ? (
          <section className="browser-sessions-setup">
            {bundledRuntime?.available ? (
              <p className="muted browser-sessions-hint">
                Using bundled Camoufox runtime
                {bundledRuntime.pythonPath ? (
                  <>
                    {" "}
                    (<code>{bundledRuntime.pythonPath}</code>)
                  </>
                ) : null}
                . No manual Python setup required in the installed app.
              </p>
            ) : (
              <p className="muted browser-sessions-hint">
                One-time setup: <code>pip install -r requirements-camoufox.txt</code> then{" "}
                <code>python -m camoufox fetch</code>
              </p>
            )}
            {!bundledRuntime?.available ? (
              <label className="browser-sessions-field">
                <span>Python path</span>
                <input
                  type="text"
                  value={pythonPath}
                  placeholder="Leave blank for python / .venv"
                  onChange={(event) => setPythonPathDraft(event.target.value)}
                />
              </label>
            ) : null}
            <div className="browser-sessions-proxy-actions">
              <button
                type="button"
                className="btn-secondary btn-compact"
                disabled={busy || testingCamoufox}
                onClick={() => void handleTestCamoufox()}
              >
                {testingCamoufox ? "Testing…" : "Test Camoufox"}
              </button>
              {camoufoxStatus ? (
                <span className={camoufoxStatus.ready ? "text-ok" : "text-bad"}>
                  {camoufoxStatus.ready ? "Ready" : "Not ready"}
                </span>
              ) : null}
            </div>
          </section>
        ) : null}

        <section className="browser-sessions-profiles">
          <div className="browser-sessions-profiles-header">
            <h3>Email sessions</h3>
            <input
              className="table-search"
              placeholder="Search emails"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          {enabledProxyCount === 0 ? (
            <p className="browser-sessions-proxy-required">
              Add at least one enabled proxy via Manage proxies before Open will work.
            </p>
          ) : null}

          <div className="accounts-table-wrap">
            <div className="table-scroll">
              <table
                ref={sessionTableColumns.tableRef}
                className={`profiles-table accounts-table browser-sessions-table ${sessionTableColumns.tableClassName}`.trim()}
              >
                <TableColGroup columns={sessionTableColumns} />
                <thead>
                  <tr>
                    <ResizableTh columns={sessionTableColumns} id="email">
                      Email
                    </ResizableTh>
                    <ResizableTh columns={sessionTableColumns} id="sites">
                      Sites
                    </ResizableTh>
                    <ResizableTh columns={sessionTableColumns} id="profile">
                      Linked profile
                    </ResizableTh>
                    <ResizableTh columns={sessionTableColumns} id="proxy">
                      Assigned proxy
                    </ResizableTh>
                    <ResizableTh columns={sessionTableColumns} id="session" className="col-actions">
                      Session
                    </ResizableTh>
                  </tr>
                </thead>
                <tbody>
                  {filteredGroups.length === 0 ? (
                    <tr>
                      <td colSpan={SESSION_TABLE_COLUMNS.length} className="table-empty">
                        {credentials.length === 0
                          ? "No accounts yet. Add accounts on the Accounts tab."
                          : "No emails match your search."}
                      </td>
                    </tr>
                  ) : (
                    filteredGroups.map((group) => {
                      const proxy = getAssignedProxy(group.sessionKey);
                      const linkedProfile = formatLinkedProfilesForCredentials(group.credentials, profiles);
                      const isRunning = emailSessionIsRunning(group, runningAccountIds);
                      const sites = group.credentials.map((credential) => credential.site).filter(Boolean).join(", ");
                      return (
                        <tr
                          key={group.sessionKey}
                          className={isRunning ? "browser-session-row-running" : undefined}
                        >
                          <td className="col-email">{group.email || "—"}</td>
                          <td>{sites || "—"}</td>
                          <td className="col-profile" title={linkedProfile}>
                            {linkedProfile}
                          </td>
                          <td>
                            <div className="browser-sessions-proxy-cell">
                              <span title={proxy ? formatProxyLabel(proxy) : undefined}>
                                {proxy ? formatProxyLabel(proxy) : "—"}
                              </span>
                              <button
                                type="button"
                                className="proxy-refresh-btn"
                                title="Reassign to an unused proxy"
                                aria-label={`Reassign proxy for ${group.email}`}
                                disabled={
                                  busy ||
                                  enabledProxyCount === 0 ||
                                  refreshingId === group.sessionKey
                                }
                                onClick={() => void handleRefreshProxy(group.sessionKey, group.email)}
                              >
                                <ProxyRefreshIcon />
                              </button>
                            </div>
                          </td>
                          <td className="col-actions">
                            <div className="browser-sessions-action-cell">
                              {isRunning ? (
                                <span className="browser-session-status running">Running</span>
                              ) : null}
                              {group.credentials.map((credential) => {
                                const isStarting = launchingId === credential.id;
                                const label = group.credentials.length > 1 ? credential.site || "Open" : "Open";
                                return (
                                  <button
                                    key={credential.id}
                                    type="button"
                                    className="btn-secondary btn-compact"
                                    title={
                                      enabledProxyCount === 0
                                        ? "Add at least one enabled proxy first"
                                        : isRunning
                                          ? "Camoufox is already open for this email"
                                          : `Open ${credential.site || "this site"} with this email's saved browser`
                                    }
                                    disabled={
                                      busy ||
                                      enabledProxyCount === 0 ||
                                      launchingId !== null ||
                                      isRunning
                                    }
                                    onClick={() => void handleOpenSession(credential, group)}
                                  >
                                    {isStarting ? "Starting…" : label}
                                  </button>
                                );
                              })}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {status ? <p className="form-status browser-sessions-status">{status}</p> : null}
      </section>

      <ProxyPoolModal
        open={proxyModalOpen}
        busy={busy}
        proxies={proxies}
        groups={proxyGroups}
        onClose={() => setProxyModalOpen(false)}
        onCreateGroup={async (name) => {
          setBusy(true);
          try {
            const group = await createProxyGroup(name);
            return group.id;
          } finally {
            setBusy(false);
          }
        }}
        onDeleteGroup={(groupId) => runBusy(() => removeProxyGroup(groupId))}
        onImportProxies={async (text, groupId) => {
          setBusy(true);
          try {
            return await importProxiesToGroup(text, groupId);
          } finally {
            setBusy(false);
          }
        }}
        onToggleProxy={(proxyId) => runBusy(() => toggleProxy(proxyId))}
        onRemoveProxies={(proxyIds) => runBusy(() => removeProxies(proxyIds))}
      />
    </div>
  );
}
