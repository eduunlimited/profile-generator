import { credentialLoginEmail, normalizeEmailForMatch } from "../../lib/linkCredentialsByEmail";
import type { AutomationEntry, Credential, ImapAccount } from "../../lib/types";
import { emailSessionKey, groupCredentialsByEmail, type EmailSessionGroup } from "../browserSessions/accountSessions";
import { resolveAccountStartUrl } from "../browserSessions/proxyPool";

export interface EntrySessionLaunch {
  credential: Credential;
  group: EmailSessionGroup;
  automation: string;
  startUrl: string;
  loginEmail: string;
  loginPassword: string;
}

export function launchKindForEntry(entry: AutomationEntry): string | null {
  if (entry.automationId === "open-browser") {
    return "open-browser";
  }
  if (entry.automationId === "sign-in" && entry.site.trim().toLowerCase() === "target") {
    return "target-sign-in";
  }
  return null;
}

export function unsupportedEntryMessage(entry: AutomationEntry): string {
  if (entry.automationId === "sign-in") {
    return `Sign in for ${entry.site} is not set up yet.`;
  }
  if (entry.automationId === "enter-draw") {
    return "Enter Draw is not set up yet.";
  }
  return "That task is not set up yet.";
}

function emailFromLabel(label: string): string {
  const parts = label.split("·").map((part) => part.trim());
  return parts.find((part) => part.includes("@")) || parts[parts.length - 1] || label.trim();
}

function emailForEntry(entry: AutomationEntry, credentials: Credential[], imapAccounts: ImapAccount[]): string {
  if (entry.accountSource === "credential") {
    const credential = credentials.find((item) => item.id === entry.accountId);
    if (!credential) {
      throw new Error("That account is no longer saved.");
    }
    const email = normalizeEmailForMatch(credentialLoginEmail(credential));
    if (!email) {
      throw new Error("That account has no email.");
    }
    return email;
  }

  const imap = imapAccounts.find((account) => account.id === entry.accountId);
  const email = normalizeEmailForMatch(imap?.username || emailFromLabel(entry.accountLabel));
  if (!email) {
    throw new Error("That IMAP key has no email.");
  }
  return email;
}

function syntheticCredential(entry: AutomationEntry, email: string): Credential {
  return {
    id: entry.accountId,
    site: entry.site,
    username: email,
    password: "",
    categoryId: "",
    accountStatus: "good",
    notes: "",
    createdAt: entry.createdAt,
  };
}

export function sessionKeyForEntry(
  entry: AutomationEntry,
  credentials: Credential[],
  imapAccounts: ImapAccount[],
): string | null {
  try {
    return emailForEntry(entry, credentials, imapAccounts);
  } catch {
    return null;
  }
}

export function sessionLaunchForEntry(
  entry: AutomationEntry,
  credentials: Credential[],
  imapAccounts: ImapAccount[],
): EntrySessionLaunch {
  const automation = launchKindForEntry(entry);
  if (!automation) {
    throw new Error(unsupportedEntryMessage(entry));
  }

  const email = emailForEntry(entry, credentials, imapAccounts);
  const site = entry.site.trim().toLowerCase();
  const matches = credentials.filter(
    (credential) => normalizeEmailForMatch(credentialLoginEmail(credential)) === email,
  );
  const preferred =
    matches.find((credential) => credential.site.trim().toLowerCase() === site && credential.password.trim()) ??
    matches.find((credential) => credential.site.trim().toLowerCase() === site) ??
    matches.find((credential) => credential.password.trim()) ??
    matches[0] ??
    syntheticCredential(entry, email);
  const signingIn = entry.automationId === "sign-in";
  if (signingIn && !preferred.password.trim()) {
    throw new Error("That account has no password saved.");
  }
  const grouped = matches.length > 0 ? matches : [preferred];
  const group = groupCredentialsByEmail(grouped).find((item) => item.sessionKey === emailSessionKey(preferred));
  if (!group) {
    throw new Error("Could not find the saved session for that email.");
  }
  const startUrl = resolveAccountStartUrl(entry.site) ?? (signingIn ? "https://www.target.com/" : "");
  if (!startUrl) {
    throw new Error(`Open Browser does not have a page for ${entry.site}.`);
  }

  return {
    credential: preferred,
    group,
    automation,
    startUrl,
    loginEmail: email,
    loginPassword: signingIn ? preferred.password : "",
  };
}
