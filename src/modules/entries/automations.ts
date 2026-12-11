import type { AutomationEntry, EntryStatus } from "../../lib/types";

/** Automation ids the Entries tab can assign. Runners plug in here later. */
export interface EntryAutomation {
  id: string;
  label: string;
  detail: string;
}

export const ENTRY_AUTOMATIONS: EntryAutomation[] = [
  {
    id: "sign-in",
    label: "Sign In",
    detail: "Sign in with the saved email and password, skip a phone prompt, and confirm Target says Hi.",
  },
  {
    id: "open-browser",
    label: "Open Browser",
    detail: "Open the account's saved Camoufox session and its cookies.",
  },
  {
    id: "enter-draw",
    label: "Enter Draw",
    detail: "Not set up yet.",
  },
];

export function automationById(id: string): EntryAutomation | undefined {
  return ENTRY_AUTOMATIONS.find((automation) => automation.id === id);
}

export function automationLabel(id: string): string {
  return automationById(id)?.label || id;
}

export function entryIdentity(entry: Pick<AutomationEntry, "site" | "accountSource" | "accountId" | "automationId">): string {
  return [
    entry.site.trim().toLowerCase(),
    entry.accountSource,
    entry.accountId,
    entry.automationId,
  ].join("|");
}

export interface EntryCounts {
  total: number;
  queued: number;
  success: number;
  failed: number;
}

export function countEntries(entries: AutomationEntry[]): EntryCounts {
  const counts: EntryCounts = { total: entries.length, queued: 0, success: 0, failed: 0 };
  for (const entry of entries) {
    counts[entry.status] += 1;
  }
  return counts;
}

export interface AutomationReportRow {
  id: string;
  label: string;
  queued: number;
  success: number;
  failed: number;
}

export function reportByAutomation(entries: AutomationEntry[]): AutomationReportRow[] {
  const rows = new Map<string, AutomationReportRow>();
  for (const entry of entries) {
    const current = rows.get(entry.automationId) ?? {
      id: entry.automationId,
      label: automationLabel(entry.automationId),
      queued: 0,
      success: 0,
      failed: 0,
    };
    current[entry.status] += 1;
    rows.set(entry.automationId, current);
  }
  return [...rows.values()].sort((left, right) => left.label.localeCompare(right.label));
}

export function applyEntryResult(
  entry: AutomationEntry,
  status: Exclude<EntryStatus, "queued">,
  message: string,
): AutomationEntry {
  const now = new Date().toISOString();
  return {
    ...entry,
    status,
    message: message.trim(),
    updatedAt: now,
    finishedAt: now,
  };
}
