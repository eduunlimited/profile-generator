import { useEffect, useMemo, useState } from "react";
import { listEntries, listImapAccounts, saveEntries } from "../../lib/api";
import { initLocalDataStore } from "../../lib/localDataStore";
import { ACCOUNT_SITES } from "../../lib/profileEmailUtils";
import type { AutomationEntry, Credential, EntryAccountSource, EntryStatus, ImapAccount } from "../../lib/types";
import { useResizableTableColumns } from "../../hooks/useResizableTableColumns";
import { ResizableTh, TableColGroup } from "../../components/ResizableTable";
import { Field } from "../../components/ui";
import {
  ENTRY_AUTOMATIONS,
  automationById,
  automationLabel,
  countEntries,
  entryIdentity,
  reportByAutomation,
} from "./automations";

interface EntriesPanelProps {
  credentials: Credential[];
}

const ENTRY_COLUMNS = ["site", "account", "source", "automation", "result", "loaded", "actions"] as const;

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

function resultLabel(status: EntryStatus): string {
  if (status === "success") return "Succeeded";
  if (status === "failed") return "Failed";
  return "Queued";
}

function formatWhen(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return "—";
  return new Date(parsed).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function EntriesPanel({ credentials }: EntriesPanelProps) {
  const [entries, setEntries] = useState<AutomationEntry[]>([]);
  const [imapAccounts, setImapAccounts] = useState<ImapAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [loadOpen, setLoadOpen] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      try {
        await initLocalDataStore();
        const [nextEntries, nextImap] = await Promise.all([listEntries(), listImapAccounts()]);
        if (!cancelled) {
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
    storageKey: "entries",
    fitKey: filtered
      .map((entry) =>
        [entry.id, entry.site, entry.accountLabel, entry.accountSource, entry.automationId, entry.status].join("\t"),
      )
      .join("\n"),
  });

  const toggleFilter = (next: EntryStatus) => {
    setStatusFilter((current) => (current === next ? "all" : next));
  };

  const handleRemove = async (entry: AutomationEntry) => {
    setBusy(true);
    setStatus(null);
    try {
      const next = entries.filter((item) => item.id !== entry.id);
      await saveEntries(next);
      setEntries(next);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not remove that entry.");
    } finally {
      setBusy(false);
    }
  };

  const handleLoaded = async (created: AutomationEntry[], skipped: number) => {
    setBusy(true);
    setStatus(null);
    try {
      const next = [...created, ...entries];
      await saveEntries(next);
      setEntries(next);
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
              Load a site and an account, then assign an automation. Each row stays queued until its
              runner finishes, then it reports succeeded or failed. Runs use the Sessions profile for
              that email.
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
            <span className="order-tile-hint">Waiting for a runner</span>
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
              <button type="button" className="btn-primary btn-compact" disabled={busy} onClick={() => setLoadOpen(true)}>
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
                    <ResizableTh columns={tableColumns} id="site">
                      Site
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="account">
                      Account
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="source">
                      Source
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="automation">
                      Automation
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="result">
                      Result
                    </ResizableTh>
                    <ResizableTh columns={tableColumns} id="loaded">
                      Loaded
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
                            ? "No entries yet. Load accounts and assign an automation."
                            : "No entries match this filter."}
                      </td>
                    </tr>
                  ) : (
                    filtered.map((entry) => (
                      <tr key={entry.id}>
                        <td>{entry.site}</td>
                        <td className="col-email" title={entry.accountLabel}>
                          {entry.accountLabel}
                        </td>
                        <td>{sourceLabel(entry.accountSource)}</td>
                        <td title={automationById(entry.automationId)?.detail}>{automationLabel(entry.automationId)}</td>
                        <td>
                          <span className={`entry-result entry-result-${entry.status}`} title={entry.message || undefined}>
                            {resultLabel(entry.status)}
                          </span>
                          {entry.message ? <span className="entry-result-message">{entry.message}</span> : null}
                        </td>
                        <td>{formatWhen(entry.createdAt)}</td>
                        <td className="col-actions">
                          <button
                            type="button"
                            className="btn-secondary btn-compact"
                            disabled={busy}
                            onClick={() => void handleRemove(entry)}
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {status ? <p className="form-status browser-sessions-status">{status}</p> : null}
      </section>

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
      setError("Choose an automation.");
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
            label="Automation"
            hint={`${automationById(automationId)?.detail ?? ""} The runner is not connected yet.`.trim()}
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
