import {
  credentialLoginEmail,
  normalizeEmailForMatch,
  profilesMatchingCredential,
} from "../../lib/linkCredentialsByEmail";
import { formatLinkedProfileNames } from "../../lib/profileNameUtils";
import type { Credential, ProfileSummary } from "../../lib/types";
import type { ProxyAssignments } from "./proxyPool";

export interface AccountSessionContext {
  credential: Credential;
  linkedProfiles: ProfileSummary[];
  timezoneHint?: string;
}

export function buildAccountSessionContext(
  credential: Credential,
  profiles: ProfileSummary[],
): AccountSessionContext {
  const linkedProfiles = profilesMatchingCredential(credential, profiles);
  return {
    credential,
    linkedProfiles,
    timezoneHint: linkedProfiles[0]?.state,
  };
}

export function formatLinkedProfilesForAccount(
  credential: Credential,
  profiles: ProfileSummary[],
): string {
  const linked = profilesMatchingCredential(credential, profiles);
  if (linked.length === 0) {
    return "—";
  }
  return formatLinkedProfileNames(linked.map((profile) => profile.name));
}

export function buildAccountSessionLabel(credential: Credential): string {
  const site = credential.site.trim() || "account";
  const user = credential.username.trim().split("@")[0] || credential.username.trim() || "user";
  return `${site}-${user}`.slice(0, 48);
}

/** One browser profile per login email. Retailers for that email share it. */
export function emailSessionKey(credential: Credential): string {
  const email = normalizeEmailForMatch(credentialLoginEmail(credential));
  return email || `account:${credential.id}`;
}

export interface EmailSessionGroup {
  sessionKey: string;
  email: string;
  credentials: Credential[];
}

export interface LegacyBrowserSessionRef {
  accountId: string;
  accountLabel: string;
}

export function groupCredentialsByEmail(credentials: Credential[]): EmailSessionGroup[] {
  const groups = new Map<string, Credential[]>();
  for (const credential of credentials) {
    const key = emailSessionKey(credential);
    const list = groups.get(key) ?? [];
    list.push(credential);
    groups.set(key, list);
  }

  return [...groups.entries()]
    .map(([sessionKey, grouped]) => {
      const credentialsForEmail = [...grouped].sort((left, right) =>
        left.site.localeCompare(right.site),
      );
      const email =
        credentialsForEmail.map((credential) => credentialLoginEmail(credential)).find((value) => value.trim()) ||
        sessionKey;
      return { sessionKey, email, credentials: credentialsForEmail };
    })
    .sort((left, right) => left.email.localeCompare(right.email));
}

export function legacySessionsForEmail(credentials: Credential[]): LegacyBrowserSessionRef[] {
  return credentials.map((credential) => ({
    accountId: credential.id,
    accountLabel: buildAccountSessionLabel(credential),
  }));
}

export function formatLinkedProfilesForCredentials(
  credentials: Credential[],
  profiles: ProfileSummary[],
): string {
  const names = credentials.flatMap((credential) =>
    profilesMatchingCredential(credential, profiles).map((profile) => profile.name),
  );
  const unique = [...new Set(names)];
  if (unique.length === 0) {
    return "—";
  }
  return formatLinkedProfileNames(unique);
}

export function timezoneHintForCredentials(
  credentials: Credential[],
  profiles: ProfileSummary[],
): string | undefined {
  for (const credential of credentials) {
    const hint = profilesMatchingCredential(credential, profiles)[0]?.state;
    if (hint?.trim()) {
      return hint;
    }
  }
  return undefined;
}

/** Keep the proxy already assigned to one of this email's retailer logins. */
export function adoptEmailProxyAssignments(
  credentials: Credential[],
  assignments: ProxyAssignments,
): ProxyAssignments {
  let changed = false;
  const next: ProxyAssignments = { ...assignments };
  for (const group of groupCredentialsByEmail(credentials)) {
    if (next[group.sessionKey]) {
      continue;
    }
    const legacyProxyId = group.credentials
      .map((credential) => assignments[credential.id])
      .find((proxyId): proxyId is string => Boolean(proxyId));
    if (!legacyProxyId) {
      continue;
    }
    next[group.sessionKey] = legacyProxyId;
    changed = true;
  }
  return changed ? next : assignments;
}

export function emailSessionIsRunning(
  group: EmailSessionGroup,
  runningIds: ReadonlySet<string>,
): boolean {
  if (runningIds.has(group.sessionKey)) {
    return true;
  }
  return group.credentials.some((credential) => runningIds.has(credential.id));
}
