import { billedAddressLines, billingAddressLines, billingFullName, resolveProfileDisplayName } from "./profileNameUtils";
import { billingSameAsShipping, cardHolderSameAsShipping, shippingAddressForProfile, shippingFullName } from "./profileUtils";
import { normalizeProfile } from "./profileEmailUtils";
import { formatUsPhone } from "./phoneUtils";
import { parseCardNumberDigits, profileHasPaymentCard, resolveCreditCardProfileLabel } from "./creditCardUtils";
import { normalizeMasterProfile, sortMasterProfiles } from "./masterProfileUtils";
import { normalizeCredential, type StoredCredential } from "./credentialUtils";
import { normalizeCreditCard, type StoredCreditCard } from "./creditCardUtils";
import { normalizePoolEmail, type StoredPoolEmail } from "./emailPoolUtils";
import {
  createUncategorizedEmailCategory,
  sortEmailCategories,
  EMAIL_UNCATEGORIZED_CATEGORY_ID,
} from "./emailCategoryUtils";
import { RETIRED_BUILTIN_JIG_IDS } from "./presets";
import { createUncategorizedCategory, sortAccountCategories, UNCATEGORIZED_CATEGORY_ID } from "./accountCategoryUtils";
import {
  createUncategorizedCardCategory,
  sortCardCategories,
  CARD_UNCATEGORIZED_CATEGORY_ID,
} from "./cardCategoryUtils";
import {
  createMissingProfileGroup,
  createUngroupedProfileGroup,
  profileGroupId,
  sortProfileGroups,
  PROFILE_UNGROUPED_GROUP_ID,
} from "./profileGroupUtils";
import { foldStoredImapMessages, STORED_BODY_LIMIT, toStoredImapHeaders } from "./imapInbox";
import { detectCarrier, isUsableTracking, normalizeTracking } from "./orderEmail/carrier";
import { canonicalizeOrderId, orderRecordId } from "./orderEmail/classify";
import { finalizeParsedOrder, upsertParsedOrders } from "./orderEmail/merge";
import { repairUtf8Mojibake } from "./orderEmail/parse";
import {
  ensureDataKey,
  flushLocalDataWrites,
  readCachedMap,
  removeLegacyStorageKey,
  writeCachedMap,
  writePackagedDataFile,
} from "./localDataStore";
import type {
  AccountCategory,
  AutomationEntry,
  CardCategory,
  Credential,
  CreditCard,
  EmailCategory,
  ExportTemplate,
  ImapAccount,
  ImapSettings,
  JigPreset,
  MasterProfile,
  PoolEmail,
  Profile,
  ProfileGroup,
  ProfileSummary,
  StoredImapMessage,
  OrderAddress,
  OrderAnalysisRecord,
  OrderEvent,
  OrderPayment,
  OrderRetailer,
  ParsedOrder,
} from "./types";
import type { ProxyEntry, ProxyGroup } from "../modules/browserSessions/types";
import {
  PROXY_UNCATEGORIZED_GROUP_ID,
  createUncategorizedProxyGroup,
  sortProxyGroups,
} from "../modules/browserSessions/proxyGroupUtils";

const KEYS = {
  profiles: "profile-generator:profiles",
  jigPresets: "profile-generator:jig-presets",
  exportTemplates: "profile-generator:export-templates",
  masterProfiles: "profile-generator:master-profiles",
  masterProfileLegacy: "profile-generator:master-profile",
  creditCards: "profile-generator:credit-cards",
  credentials: "profile-generator:credentials",
  accountCategories: "profile-generator:account-categories",
  cardCategories: "profile-generator:card-categories",
  poolEmails: "profile-generator:pool-emails",
  emailCategories: "profile-generator:email-categories",
  profileGroups: "profile-generator:profile-groups",
  profileCategories: "profile-generator:profile-categories",
  proxyPool: "profile-generator:proxy-pool",
  proxyGroups: "profile-generator:proxy-groups",
  proxyAssignments: "profile-generator:proxy-assignments",
  entries: "profile-generator:entries",
  imapSettings: "profile-generator:imap-settings",
  imapMail: "profile-generator:imap-mail",
  orders: "profile-generator:orders",
  dismissedOrders: "profile-generator:dismissed-orders",
  geocodioSettings: "profile-generator:geocodio-settings",
  openaiSettings: "profile-generator:openai-settings",
  orderAnalysis: "profile-generator:order-analysis",
  ordersApi: "profile-generator:orders-api",
  pythonPath: "profile-generator:python-path",
} as const;

function readMap<T>(key: string): Record<string, T> {
  return readCachedMap<T>(key);
}

function writeMap<T>(key: string, value: Record<string, T>) {
  void writeCachedMap(key, value);
}

async function persistMap(): Promise<void> {
  await flushLocalDataWrites();
}

function readCredentialsMap(): Record<string, Credential> {
  const stored = readMap<StoredCredential>(KEYS.credentials);
  return Object.fromEntries(Object.entries(stored).map(([id, credential]) => [id, normalizeCredential(credential)]));
}

function readCreditCardsMap(): Record<string, CreditCard> {
  const stored = readMap<StoredCreditCard>(KEYS.creditCards);
  return Object.fromEntries(Object.entries(stored).map(([id, card]) => [id, normalizeCreditCard(card)]));
}

function readPoolEmailsMap(): Record<string, PoolEmail> {
  const stored = readMap<StoredPoolEmail>(KEYS.poolEmails);
  return Object.fromEntries(Object.entries(stored).map(([id, email]) => [id, normalizePoolEmail(email)]));
}

function maskCardNumber(number: string): string {
  const digits = number.replace(/\D/g, "");
  if (digits.length < 4) return digits;
  return `...${digits.slice(-4)}`;
}

function profileSummary(profile: Profile, cards: Record<string, CreditCard>, creds: Record<string, Credential>): ProfileSummary {
  const cardList = Object.values(cards);
  const payment = profile.payment;
  const sites =
    profile.accountSite?.trim() ||
    (profile.credentialIds ?? [])
      .map((id) => creds[id]?.site)
      .filter(Boolean)
      .join(", ");
  const displayName = resolveProfileDisplayName(profile);
  const billingName = billingFullName(profile);
  const shippingAddress = shippingAddressForProfile(profile);
  const addressLines = billingAddressLines(profile);
  const billedLines = billedAddressLines(profile);
  const profileEmail = profile.email?.trim() || profile.logins[0]?.email?.trim() || "";
  const hasPaymentCard = profileHasPaymentCard(profile);

  return {
    id: profile.id,
    name: displayName,
    email: profileEmail,
    city: shippingAddress.city,
    state: shippingAddress.state,
    postalCode: shippingAddress.postalCode,
    billingFullName: billingName,
    billingEmail: profileEmail,
    billingPhone: formatUsPhone(profile.phone ?? ""),
    billingAddressLine1: addressLines.line1,
    billingAddressLine2: addressLines.line2,
    billingAddressLine3: addressLines.line3,
    shippingFullName: shippingFullName(profile),
    billedAddressLine1: billedLines.line1,
    billedAddressLine2: billedLines.line2,
    billedAddressLine3: billedLines.line3,
    billingSameAsShipping: billingSameAsShipping(profile),
    cardHolderSameAsShipping: cardHolderSameAsShipping(profile),
    cardNumberMasked: hasPaymentCard ? maskCardNumber(payment.number) : "",
    cardBrand: hasPaymentCard && payment.brand.trim() ? payment.brand : "",
    accounts: sites || "None",
    accountSite: profile.accountSite?.trim() ?? "",
    masterProfileId: profile.masterProfileId,
    jigPresetName: profile.jigPresetName,
    nameJigPresetName: profile.nameJigPresetName,
    addressJigPresetName: profile.addressJigPresetName,
    creditCardLabel: resolveCreditCardProfileLabel(profile, cardList),
    creditCardId: profile.creditCardId,
    emailPoolId: profile.emailPoolId,
    paymentNumber: parseCardNumberDigits(payment.number),
    credentialSites: sites || undefined,
    credentialIds: profile.credentialIds ?? [],
    groupId: profileGroupId(profile),
    categoryId: profileGroupId(profile),
    accountStatus: profile.accountStatus === "not_good" ? "not_good" : "good",
    notes: profile.notes ?? "",
    createdAt: profile.createdAt,
    addressCheckStatus: profile.addressCheck?.status,
    addressCheckMessage: profile.addressCheck?.message,
    addressCheckDisplayLabel: profile.addressCheck?.displayLabel,
    addressMasterMatch: profile.addressCheck?.masterMatch,
  };
}

export async function summarizeProfiles(profiles: Profile[]): Promise<ProfileSummary[]> {
  const cards = readCreditCardsMap();
  const creds = readCredentialsMap();
  return profiles.map((profile) =>
    profileSummary(
      normalizeProfile({
        ...profile,
        credentialIds: profile.credentialIds ?? [],
      }),
      cards,
      creds,
    ),
  );
}

export async function listProfiles(): Promise<ProfileSummary[]> {
  await ensureDataKey(KEYS.profiles);
  repairOrphanProfileGroupIds();
  await persistMap();
  return summarizeProfiles(Object.values(readMap<Profile>(KEYS.profiles)));
}

export async function getProfile(id: string): Promise<Profile> {
  await ensureDataKey(KEYS.profiles);
  const profile = readMap<Profile>(KEYS.profiles)[id];
  if (!profile) throw new Error("Profile not found.");
  return normalizeProfile({
    ...profile,
    credentialIds: profile.credentialIds ?? [],
  });
}

export async function saveProfile(profile: Profile): Promise<void> {
  await ensureDataKey(KEYS.profiles);
  const profiles = readMap<Profile>(KEYS.profiles);
  const normalized = normalizeProfile({
    ...profile,
    groupId: profileGroupId(profile),
  });
  ensureProfileGroupRecord(normalized.groupId);
  profiles[normalized.id] = normalized;
  writeMap(KEYS.profiles, profiles);
  await persistMap();
}

export async function saveProfiles(profilesToSave: Profile[]): Promise<void> {
  await ensureDataKey(KEYS.profiles);
  const profiles = readMap<Profile>(KEYS.profiles);
  for (const profile of profilesToSave) {
    const normalized = normalizeProfile({
      ...profile,
      groupId: profileGroupId(profile),
    });
    ensureProfileGroupRecord(normalized.groupId);
    profiles[normalized.id] = normalized;
  }
  writeMap(KEYS.profiles, profiles);
  await persistMap();
}

export async function deleteProfile(id: string): Promise<void> {
  await ensureDataKey(KEYS.profiles);
  const profiles = readMap<Profile>(KEYS.profiles);
  delete profiles[id];
  writeMap(KEYS.profiles, profiles);
  await persistMap();
}

export async function loadAllProfiles(): Promise<Profile[]> {
  await ensureDataKey(KEYS.profiles);
  const profiles = Object.values(readMap<Profile>(KEYS.profiles));
  return profiles.map((profile) =>
    normalizeProfile({
      ...profile,
      credentialIds: profile.credentialIds ?? [],
    }),
  );
}

export async function replaceAllProfiles(profilesToRestore: Profile[]): Promise<void> {
  await ensureDataKey(KEYS.profiles);
  const profiles: Record<string, Profile> = {};
  for (const profile of profilesToRestore) {
    const normalized = normalizeProfile({
      ...profile,
      credentialIds: profile.credentialIds ?? [],
      groupId: profileGroupId(profile),
    });
    ensureProfileGroupRecord(normalized.groupId);
    profiles[normalized.id] = normalized;
  }
  writeMap(KEYS.profiles, profiles);
  await persistMap();
}

export async function listJigPresets(): Promise<JigPreset[]> {
  return Object.values(readMap<JigPreset>(KEYS.jigPresets));
}

export async function saveJigPreset(preset: JigPreset): Promise<void> {
  const presets = readMap<JigPreset>(KEYS.jigPresets);
  presets[preset.id] = preset;
  writeMap(KEYS.jigPresets, presets);
  await persistMap();
}

export async function deleteJigPreset(id: string): Promise<void> {
  const presets = readMap<JigPreset>(KEYS.jigPresets);
  delete presets[id];
  writeMap(KEYS.jigPresets, presets);
  await persistMap();
}

export async function listExportTemplates(): Promise<ExportTemplate[]> {
  return Object.values(readMap<ExportTemplate>(KEYS.exportTemplates));
}

export async function saveExportTemplate(template: ExportTemplate): Promise<void> {
  const templates = readMap<ExportTemplate>(KEYS.exportTemplates);
  templates[template.id] = template;
  writeMap(KEYS.exportTemplates, templates);
  await persistMap();
}

export async function deleteExportTemplate(id: string): Promise<void> {
  const templates = readMap<ExportTemplate>(KEYS.exportTemplates);
  delete templates[id];
  writeMap(KEYS.exportTemplates, templates);
  await persistMap();
}

export async function replaceAllJigPresets(presetsToRestore: JigPreset[]): Promise<void> {
  const presets: Record<string, JigPreset> = {};
  for (const preset of presetsToRestore) {
    if (preset?.id) presets[preset.id] = preset;
  }
  writeMap(KEYS.jigPresets, presets);
  await persistMap();
}

export async function replaceAllExportTemplates(templatesToRestore: ExportTemplate[]): Promise<void> {
  const templates: Record<string, ExportTemplate> = {};
  for (const template of templatesToRestore) {
    if (template?.id) templates[template.id] = template;
  }
  writeMap(KEYS.exportTemplates, templates);
  await persistMap();
}

export async function replaceAllOrderAnalysis(recordsToRestore: OrderAnalysisRecord[]): Promise<void> {
  const map: Record<string, OrderAnalysisRecord> = {};
  for (const record of recordsToRestore) {
    const normalized = normalizeOrderAnalysis(record);
    if (normalized) map[analysisStorageKey(normalized.site, normalized.email)] = normalized;
  }
  writeMap(KEYS.orderAnalysis, map);
  await persistMap();
}

export async function seedDefaults(
  jigPresets: JigPreset[],
  exportTemplates: ExportTemplate[],
): Promise<void> {
  const storedPresets = readMap<JigPreset>(KEYS.jigPresets);
  let presetsChanged = false;

  for (const id of RETIRED_BUILTIN_JIG_IDS) {
    if (storedPresets[id]) {
      delete storedPresets[id];
      presetsChanged = true;
    }
  }

  for (const preset of jigPresets) {
    const existing = storedPresets[preset.id];
    if (
      !existing ||
      existing.name !== preset.name ||
      (existing.description ?? "") !== (preset.description ?? "")
    ) {
      storedPresets[preset.id] = preset;
      presetsChanged = true;
    }
  }

  if (presetsChanged || Object.keys(storedPresets).length === 0) {
    writeMap(KEYS.jigPresets, storedPresets);
  }

  if (Object.keys(readMap<ExportTemplate>(KEYS.exportTemplates)).length === 0) {
    const templates = readMap<ExportTemplate>(KEYS.exportTemplates);
    for (const template of exportTemplates) templates[template.id] = template;
    writeMap(KEYS.exportTemplates, templates);
  }

  ensureAccountCategoriesStored();
  ensureCardCategoriesStored();
  ensureEmailCategoriesStored();
  readProfileGroupsMap();
  await persistMap();
}

function readAccountCategoriesMap(): Record<string, AccountCategory> {
  return readMap<AccountCategory>(KEYS.accountCategories);
}

function ensureAccountCategoriesStored(): void {
  readAccountCategoriesMap();
}

function ensureCategoryRecord(categoryId: string): void {
  const categories = readAccountCategoriesMap();
  if (categories[categoryId]) {
    return;
  }
  if (categoryId === UNCATEGORIZED_CATEGORY_ID) {
    categories[categoryId] = createUncategorizedCategory();
    writeMap(KEYS.accountCategories, categories);
  }
}

export async function listAccountCategories(): Promise<AccountCategory[]> {
  return sortAccountCategories(Object.values(readAccountCategoriesMap()));
}

export async function saveAccountCategory(category: AccountCategory): Promise<void> {
  const categories = readAccountCategoriesMap();
  categories[category.id] = category;
  writeMap(KEYS.accountCategories, categories);
  await persistMap();
}

export async function reorderAccountCategories(orderedIds: string[]): Promise<void> {
  const categories = readAccountCategoriesMap();
  let changed = false;

  orderedIds.forEach((id, index) => {
    const category = categories[id];
    if (!category || category.sortOrder === index) {
      return;
    }
    categories[id] = { ...category, sortOrder: index };
    changed = true;
  });

  if (changed) {
    writeMap(KEYS.accountCategories, categories);
    await persistMap();
  }
}

export async function deleteAccountCategory(id: string): Promise<void> {
  const categories = readAccountCategoriesMap();
  if (!categories[id]) {
    return;
  }

  const accountCount = Object.values(readCredentialsMap()).filter(
    (credential) => (credential.categoryId || UNCATEGORIZED_CATEGORY_ID) === id,
  ).length;
  if (accountCount > 0) {
    throw new Error("Cannot delete a category that still has accounts.");
  }

  delete categories[id];
  writeMap(KEYS.accountCategories, categories);
  await persistMap();
}

function readCardCategoriesMap(): Record<string, CardCategory> {
  return readMap<CardCategory>(KEYS.cardCategories);
}

function ensureCardCategoriesStored(): void {
  readCardCategoriesMap();
}

function ensureCardCategoryRecord(categoryId: string): void {
  const categories = readCardCategoriesMap();
  if (categories[categoryId]) {
    return;
  }
  if (categoryId === CARD_UNCATEGORIZED_CATEGORY_ID) {
    categories[categoryId] = createUncategorizedCardCategory();
    writeMap(KEYS.cardCategories, categories);
    return;
  }
  categories[categoryId] = {
    id: categoryId,
    name: "Missing category",
    createdAt: new Date(0).toISOString(),
  };
  writeMap(KEYS.cardCategories, categories);
}

function resolveStoredCardCategoryId(categoryId: string): string {
  return categoryId?.trim() || CARD_UNCATEGORIZED_CATEGORY_ID;
}

function repairOrphanCardCategoryIds(): void {
  const categories = readCardCategoriesMap();
  const cards = readMap<StoredCreditCard>(KEYS.creditCards);
  let cardsChanged = false;
  let categoriesChanged = false;
  let needsUncategorized = false;

  for (const [id, card] of Object.entries(cards)) {
    const categoryId = card.categoryId?.trim() || CARD_UNCATEGORIZED_CATEGORY_ID;
    if (categoryId === CARD_UNCATEGORIZED_CATEGORY_ID) {
      if (card.categoryId !== CARD_UNCATEGORIZED_CATEGORY_ID) {
        cards[id] = { ...card, categoryId: CARD_UNCATEGORIZED_CATEGORY_ID };
        cardsChanged = true;
      }
      needsUncategorized = true;
      continue;
    }
    if (!categories[categoryId]) {
      categories[categoryId] = {
        id: categoryId,
        name: "Missing category",
        createdAt: new Date(0).toISOString(),
      };
      categoriesChanged = true;
    }
  }

  if (cardsChanged) {
    writeMap(KEYS.creditCards, cards);
  }
  if (categoriesChanged) {
    writeMap(KEYS.cardCategories, categories);
  }
  if (needsUncategorized) {
    ensureCardCategoryRecord(CARD_UNCATEGORIZED_CATEGORY_ID);
  }
}

export async function listCardCategories(): Promise<CardCategory[]> {
  repairOrphanCardCategoryIds();
  await persistMap();
  return sortCardCategories(Object.values(readCardCategoriesMap()));
}

export async function saveCardCategory(category: CardCategory): Promise<void> {
  const categories = readCardCategoriesMap();
  categories[category.id] = category;
  writeMap(KEYS.cardCategories, categories);
  await persistMap();
}

export async function reorderCardCategories(orderedIds: string[]): Promise<void> {
  const categories = readCardCategoriesMap();
  let changed = false;

  orderedIds.forEach((id, index) => {
    const category = categories[id];
    if (!category || category.sortOrder === index) {
      return;
    }
    categories[id] = { ...category, sortOrder: index };
    changed = true;
  });

  if (changed) {
    writeMap(KEYS.cardCategories, categories);
    await persistMap();
  }
}

export async function deleteCardCategory(id: string): Promise<void> {
  const categories = readCardCategoriesMap();
  if (!categories[id]) {
    return;
  }

  const cardCount = Object.values(readCreditCardsMap()).filter(
    (card) => (card.categoryId || CARD_UNCATEGORIZED_CATEGORY_ID) === id,
  ).length;
  if (cardCount > 0) {
    throw new Error("Cannot delete a category that still has cards.");
  }

  delete categories[id];
  writeMap(KEYS.cardCategories, categories);
  await persistMap();
}

function readEmailCategoriesMap(): Record<string, EmailCategory> {
  return readMap<EmailCategory>(KEYS.emailCategories);
}

function ensureEmailCategoriesStored(): void {
  readEmailCategoriesMap();
}

function ensureEmailCategoryRecord(categoryId: string): void {
  const categories = readEmailCategoriesMap();
  if (categories[categoryId]) {
    return;
  }
  if (categoryId === EMAIL_UNCATEGORIZED_CATEGORY_ID) {
    categories[categoryId] = createUncategorizedEmailCategory();
    writeMap(KEYS.emailCategories, categories);
    return;
  }
  categories[categoryId] = {
    id: categoryId,
    name: "Missing category",
    createdAt: new Date(0).toISOString(),
  };
  writeMap(KEYS.emailCategories, categories);
}

function resolveStoredEmailCategoryId(categoryId: string): string {
  return categoryId?.trim() || EMAIL_UNCATEGORIZED_CATEGORY_ID;
}

function repairOrphanEmailCategoryIds(): void {
  const categories = readEmailCategoriesMap();
  const emails = readPoolEmailsMap();
  let emailsChanged = false;
  let categoriesChanged = false;
  let needsUncategorized = false;

  for (const [id, email] of Object.entries(emails)) {
    const categoryId = email.categoryId?.trim() || EMAIL_UNCATEGORIZED_CATEGORY_ID;
    if (categoryId === EMAIL_UNCATEGORIZED_CATEGORY_ID) {
      if (email.categoryId !== EMAIL_UNCATEGORIZED_CATEGORY_ID) {
        emails[id] = { ...email, categoryId: EMAIL_UNCATEGORIZED_CATEGORY_ID };
        emailsChanged = true;
      }
      needsUncategorized = true;
      continue;
    }
    if (!categories[categoryId]) {
      categories[categoryId] = {
        id: categoryId,
        name: "Missing category",
        createdAt: new Date(0).toISOString(),
      };
      categoriesChanged = true;
    }
  }

  if (emailsChanged) {
    writeMap(KEYS.poolEmails, emails);
  }
  if (categoriesChanged) {
    writeMap(KEYS.emailCategories, categories);
  }
  if (needsUncategorized) {
    ensureEmailCategoryRecord(EMAIL_UNCATEGORIZED_CATEGORY_ID);
  }
}

export async function listEmailCategories(): Promise<EmailCategory[]> {
  repairOrphanEmailCategoryIds();
  await persistMap();
  return sortEmailCategories(Object.values(readEmailCategoriesMap()));
}

export async function saveEmailCategory(category: EmailCategory): Promise<void> {
  const categories = readEmailCategoriesMap();
  categories[category.id] = category;
  writeMap(KEYS.emailCategories, categories);
  await persistMap();
}

export async function reorderEmailCategories(orderedIds: string[]): Promise<void> {
  const categories = readEmailCategoriesMap();
  let changed = false;

  orderedIds.forEach((id, index) => {
    const category = categories[id];
    if (!category || category.sortOrder === index) {
      return;
    }
    categories[id] = { ...category, sortOrder: index };
    changed = true;
  });

  if (changed) {
    writeMap(KEYS.emailCategories, categories);
    await persistMap();
  }
}

export async function deleteEmailCategory(id: string): Promise<void> {
  const categories = readEmailCategoriesMap();
  if (!categories[id]) {
    return;
  }

  const emailCount = Object.values(readPoolEmailsMap()).filter(
    (email) => (email.categoryId || EMAIL_UNCATEGORIZED_CATEGORY_ID) === id,
  ).length;
  if (emailCount > 0) {
    throw new Error("Cannot delete a category that still has emails.");
  }

  delete categories[id];
  writeMap(KEYS.emailCategories, categories);
  await persistMap();
}

function readProfileGroupsMap(): Record<string, ProfileGroup> {
  const current = readMap<ProfileGroup>(KEYS.profileGroups);
  if (Object.keys(current).length > 0) {
    return current;
  }
  const legacy = readMap<ProfileGroup>(KEYS.profileCategories);
  if (Object.keys(legacy).length > 0) {
    writeMap(KEYS.profileGroups, legacy);
    return legacy;
  }
  return current;
}

function ensureProfileGroupRecord(groupId: string): void {
  const groups = readProfileGroupsMap();
  if (groups[groupId]) {
    return;
  }
  if (groupId === PROFILE_UNGROUPED_GROUP_ID) {
    groups[groupId] = createUngroupedProfileGroup();
    writeMap(KEYS.profileGroups, groups);
    return;
  }
  groups[groupId] = createMissingProfileGroup(groupId);
  writeMap(KEYS.profileGroups, groups);
}

function repairOrphanProfileGroupIds(): void {
  const groups = readProfileGroupsMap();
  const profiles = readMap<Profile>(KEYS.profiles);
  let profilesChanged = false;
  let groupsChanged = false;
  let needsUngrouped = false;

  for (const [id, profile] of Object.entries(profiles)) {
    const groupId = profileGroupId(profile);
    if (groupId === PROFILE_UNGROUPED_GROUP_ID) {
      if (profile.groupId !== PROFILE_UNGROUPED_GROUP_ID || profile.categoryId !== PROFILE_UNGROUPED_GROUP_ID) {
        profiles[id] = { ...profile, groupId: PROFILE_UNGROUPED_GROUP_ID, categoryId: PROFILE_UNGROUPED_GROUP_ID };
        profilesChanged = true;
      }
      needsUngrouped = true;
      continue;
    }
    if (profile.groupId !== groupId || profile.categoryId !== groupId) {
      profiles[id] = { ...profile, groupId, categoryId: groupId };
      profilesChanged = true;
    }
    if (!groups[groupId]) {
      groups[groupId] = createMissingProfileGroup(groupId);
      groupsChanged = true;
    }
  }

  if (profilesChanged) {
    writeMap(KEYS.profiles, profiles);
  }
  if (groupsChanged) {
    writeMap(KEYS.profileGroups, groups);
  }
  if (needsUngrouped) {
    ensureProfileGroupRecord(PROFILE_UNGROUPED_GROUP_ID);
  }
}

export async function listProfileCategories(): Promise<ProfileGroup[]> {
  return listProfileGroups();
}

export async function listProfileGroups(): Promise<ProfileGroup[]> {
  repairOrphanProfileGroupIds();
  await persistMap();
  return sortProfileGroups(Object.values(readProfileGroupsMap()));
}

export async function saveProfileCategory(category: ProfileGroup): Promise<void> {
  return saveProfileGroup(category);
}

export async function saveProfileGroup(group: ProfileGroup): Promise<void> {
  const groups = readProfileGroupsMap();
  groups[group.id] = group;
  writeMap(KEYS.profileGroups, groups);
  await persistMap();
}

export async function reorderProfileCategories(orderedIds: string[]): Promise<void> {
  return reorderProfileGroups(orderedIds);
}

export async function reorderProfileGroups(orderedIds: string[]): Promise<void> {
  const groups = readProfileGroupsMap();
  let changed = false;

  orderedIds.forEach((id, index) => {
    const group = groups[id];
    if (!group || group.sortOrder === index) {
      return;
    }
    groups[id] = { ...group, sortOrder: index };
    changed = true;
  });

  if (changed) {
    writeMap(KEYS.profileGroups, groups);
    await persistMap();
  }
}

export async function deleteProfileCategory(id: string): Promise<void> {
  return deleteProfileGroup(id);
}

export async function deleteProfileGroup(id: string): Promise<void> {
  const groups = readProfileGroupsMap();
  if (!groups[id]) {
    return;
  }

  const profileCount = Object.values(readMap<Profile>(KEYS.profiles)).filter(
    (profile) => profileGroupId(profile) === id,
  ).length;
  if (profileCount > 0) {
    throw new Error("Cannot delete a group that still has profiles.");
  }

  delete groups[id];
  writeMap(KEYS.profileGroups, groups);
  await persistMap();
}

function migrateMasterProfilesMap(): Record<string, MasterProfile> {
  let map = readMap<MasterProfile>(KEYS.masterProfiles);
  if (Object.keys(map).length > 0) {
    return map;
  }

  const legacyRaw = localStorage.getItem(KEYS.masterProfileLegacy);
  if (!legacyRaw) {
    return map;
  }

  try {
    const legacy = normalizeMasterProfile(JSON.parse(legacyRaw) as Partial<MasterProfile>);
    map = { [legacy.id]: legacy };
    removeLegacyStorageKey(KEYS.masterProfileLegacy);
    writeMap(KEYS.masterProfiles, map);
  } catch {
    map = {};
  }

  return map;
}

export async function listMasterProfiles(): Promise<MasterProfile[]> {
  const map = migrateMasterProfilesMap();
  return sortMasterProfiles(Object.values(map).map((master) => normalizeMasterProfile(master)));
}

export async function saveMasterProfile(master: MasterProfile): Promise<void> {
  const normalized = normalizeMasterProfile(master);
  const map = migrateMasterProfilesMap();
  map[normalized.id] = normalized;
  writeMap(KEYS.masterProfiles, map);
  await persistMap();
}

export async function deleteMasterProfile(id: string): Promise<void> {
  const map = migrateMasterProfilesMap();
  delete map[id];
  writeMap(KEYS.masterProfiles, map);
  await persistMap();
}

export async function replaceAllMasterProfiles(mastersToRestore: MasterProfile[]): Promise<void> {
  const map: Record<string, MasterProfile> = {};
  for (const master of mastersToRestore) {
    const normalized = normalizeMasterProfile(master);
    map[normalized.id] = normalized;
  }
  writeMap(KEYS.masterProfiles, map);
  await persistMap();
}

export async function listCreditCards(): Promise<CreditCard[]> {
  await ensureDataKey(KEYS.creditCards);
  repairOrphanCardCategoryIds();
  await persistMap();
  return Object.values(readCreditCardsMap());
}

export async function saveCreditCard(card: CreditCard): Promise<void> {
  await ensureDataKey(KEYS.creditCards);
  const normalized = normalizeCreditCard({
    ...card,
    categoryId: resolveStoredCardCategoryId(card.categoryId),
  });
  ensureCardCategoryRecord(normalized.categoryId);
  const cards = readCreditCardsMap();
  cards[normalized.id] = normalized;
  writeMap(KEYS.creditCards, cards);
  await persistMap();
}

export async function deleteCreditCard(id: string): Promise<void> {
  await ensureDataKey(KEYS.creditCards);
  const cards = readCreditCardsMap();
  delete cards[id];
  writeMap(KEYS.creditCards, cards);
  await persistMap();
}

export async function importCreditCards(cardsToImport: CreditCard[]): Promise<void> {
  await ensureDataKey(KEYS.creditCards);
  const cards = readCreditCardsMap();
  for (const card of cardsToImport) {
    const normalized = normalizeCreditCard({
      ...card,
      categoryId: resolveStoredCardCategoryId(card.categoryId),
    });
    ensureCardCategoryRecord(normalized.categoryId);
    cards[normalized.id] = normalized;
  }
  writeMap(KEYS.creditCards, cards);
  await persistMap();
}

export async function replaceAllCreditCards(cardsToRestore: CreditCard[]): Promise<void> {
  await ensureDataKey(KEYS.creditCards);
  const cards: Record<string, CreditCard> = {};
  for (const card of cardsToRestore) {
    const normalized = normalizeCreditCard({
      ...card,
      categoryId: resolveStoredCardCategoryId(card.categoryId),
    });
    ensureCardCategoryRecord(normalized.categoryId);
    cards[normalized.id] = normalized;
  }
  writeMap(KEYS.creditCards, cards);
  await persistMap();
}

export async function listPoolEmails(): Promise<PoolEmail[]> {
  repairOrphanEmailCategoryIds();
  await persistMap();
  return Object.values(readPoolEmailsMap());
}

export async function savePoolEmail(email: PoolEmail): Promise<void> {
  const normalized = normalizePoolEmail({
    ...email,
    categoryId: resolveStoredEmailCategoryId(email.categoryId),
  });
  ensureEmailCategoryRecord(normalized.categoryId);
  const emails = readPoolEmailsMap();
  emails[normalized.id] = normalized;
  writeMap(KEYS.poolEmails, emails);
  await persistMap();
}

export async function deletePoolEmail(id: string): Promise<void> {
  const emails = readPoolEmailsMap();
  delete emails[id];
  writeMap(KEYS.poolEmails, emails);
  await persistMap();
}

export async function importPoolEmails(emailsToImport: PoolEmail[]): Promise<void> {
  const emails = readPoolEmailsMap();
  for (const email of emailsToImport) {
    const normalized = normalizePoolEmail({
      ...email,
      categoryId: resolveStoredEmailCategoryId(email.categoryId),
    });
    ensureEmailCategoryRecord(normalized.categoryId);
    emails[normalized.id] = normalized;
  }
  writeMap(KEYS.poolEmails, emails);
  await persistMap();
}

export async function replaceAllPoolEmails(emailsToRestore: PoolEmail[]): Promise<void> {
  const emails: Record<string, PoolEmail> = {};
  for (const email of emailsToRestore) {
    const normalized = normalizePoolEmail({
      ...email,
      categoryId: resolveStoredEmailCategoryId(email.categoryId),
    });
    ensureEmailCategoryRecord(normalized.categoryId);
    emails[normalized.id] = normalized;
  }
  writeMap(KEYS.poolEmails, emails);
  await persistMap();
}

export async function listCredentials(): Promise<Credential[]> {
  return Object.values(readCredentialsMap());
}

export async function saveCredential(credential: Credential): Promise<void> {
  const normalized = normalizeCredential(credential);
  ensureCategoryRecord(normalized.categoryId);
  const creds = readCredentialsMap();
  creds[normalized.id] = normalized;
  writeMap(KEYS.credentials, creds);
  await persistMap();
}

export async function deleteCredential(id: string): Promise<void> {
  const creds = readCredentialsMap();
  delete creds[id];
  writeMap(KEYS.credentials, creds);
  await persistMap();
}

export async function importCredentials(credentialsToImport: Credential[]): Promise<void> {
  const creds = readCredentialsMap();
  for (const credential of credentialsToImport) {
    const normalized = normalizeCredential(credential);
    ensureCategoryRecord(normalized.categoryId);
    creds[normalized.id] = normalized;
  }
  writeMap(KEYS.credentials, creds);
  await persistMap();
}

export async function replaceAllCredentials(credentialsToRestore: Credential[]): Promise<void> {
  const creds: Record<string, Credential> = {};
  for (const credential of credentialsToRestore) {
    const normalized = normalizeCredential(credential);
    ensureCategoryRecord(normalized.categoryId);
    creds[normalized.id] = normalized;
  }
  writeMap(KEYS.credentials, creds);
  await persistMap();
}

function normalizeProxyEntry(proxy: ProxyEntry): ProxyEntry {
  return {
    ...proxy,
    groupId: proxy.groupId || PROXY_UNCATEGORIZED_GROUP_ID,
    label: proxy.label?.trim() || undefined,
    host: proxy.host.trim(),
    username: proxy.username?.trim() || undefined,
    password: proxy.password?.trim() || undefined,
    protocol: proxy.protocol ?? "http",
    enabled: proxy.enabled !== false,
  };
}

function readProxyGroupsMap(): Record<string, ProxyGroup> {
  const stored = readMap<ProxyGroup>(KEYS.proxyGroups);
  if (!stored[PROXY_UNCATEGORIZED_GROUP_ID]) {
    stored[PROXY_UNCATEGORIZED_GROUP_ID] = createUncategorizedProxyGroup();
    writeMap(KEYS.proxyGroups, stored);
  }
  return stored;
}

export async function listProxyGroups(): Promise<ProxyGroup[]> {
  const groups = sortProxyGroups(Object.values(readProxyGroupsMap()));
  await persistMap();
  return groups;
}

export async function saveProxyGroups(groups: ProxyGroup[]): Promise<void> {
  const map = Object.fromEntries(groups.map((group) => [group.id, group]));
  if (!map[PROXY_UNCATEGORIZED_GROUP_ID]) {
    map[PROXY_UNCATEGORIZED_GROUP_ID] =
      readProxyGroupsMap()[PROXY_UNCATEGORIZED_GROUP_ID] ?? createUncategorizedProxyGroup();
  }
  writeMap(KEYS.proxyGroups, map);
  await persistMap();
}

export async function saveProxyGroup(group: ProxyGroup): Promise<void> {
  const groups = readProxyGroupsMap();
  groups[group.id] = group;
  writeMap(KEYS.proxyGroups, groups);
  await persistMap();
}

export async function deleteProxyGroup(id: string): Promise<void> {
  if (id === PROXY_UNCATEGORIZED_GROUP_ID) {
    throw new Error("Cannot delete the default proxy group.");
  }

  const groups = readProxyGroupsMap();
  if (!groups[id]) {
    return;
  }

  const proxies = readMap<ProxyEntry>(KEYS.proxyPool);
  for (const proxy of Object.values(proxies)) {
    if ((proxy.groupId || PROXY_UNCATEGORIZED_GROUP_ID) === id) {
      const normalized = normalizeProxyEntry(proxy);
      normalized.groupId = PROXY_UNCATEGORIZED_GROUP_ID;
      proxies[normalized.id] = normalized;
    }
  }
  writeMap(KEYS.proxyPool, proxies);

  delete groups[id];
  writeMap(KEYS.proxyGroups, groups);
  await persistMap();
}

export async function listProxies(): Promise<ProxyEntry[]> {
  const stored = readMap<ProxyEntry>(KEYS.proxyPool);
  return Object.values(stored)
    .map(normalizeProxyEntry)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

const ENTRY_SOURCES = new Set<AutomationEntry["accountSource"]>(["credential", "imap"]);
const ENTRY_STATUSES = new Set<AutomationEntry["status"]>(["queued", "success", "failed"]);

function normalizeAutomationEntry(raw: Partial<AutomationEntry> | null | undefined): AutomationEntry | null {
  if (!raw?.id || !raw.site?.trim() || !raw.accountId?.trim() || !raw.automationId?.trim()) {
    return null;
  }
  if (!raw.accountSource || !ENTRY_SOURCES.has(raw.accountSource)) {
    return null;
  }
  const createdAt = raw.createdAt?.trim() || new Date().toISOString();
  return {
    id: raw.id,
    site: raw.site.trim(),
    accountSource: raw.accountSource,
    accountId: raw.accountId.trim(),
    accountLabel: raw.accountLabel?.trim() || raw.accountId.trim(),
    automationId: raw.automationId.trim(),
    status: raw.status && ENTRY_STATUSES.has(raw.status) ? raw.status : "queued",
    message: raw.message?.trim() || "",
    createdAt,
    updatedAt: raw.updatedAt?.trim() || createdAt,
    finishedAt: raw.finishedAt?.trim() || undefined,
  };
}

export async function listEntries(): Promise<AutomationEntry[]> {
  await ensureDataKey(KEYS.entries);
  return Object.values(readMap<Partial<AutomationEntry>>(KEYS.entries))
    .map((entry) => normalizeAutomationEntry(entry))
    .filter((entry): entry is AutomationEntry => entry !== null)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function saveEntries(entries: AutomationEntry[]): Promise<void> {
  const map: Record<string, AutomationEntry> = {};
  for (const entry of entries) {
    const normalized = normalizeAutomationEntry(entry);
    if (normalized) map[normalized.id] = normalized;
  }
  writeMap(KEYS.entries, map);
  await persistMap();
}

export async function saveProxies(proxies: ProxyEntry[]): Promise<void> {
  const map = Object.fromEntries(proxies.map((proxy) => [proxy.id, normalizeProxyEntry(proxy)]));
  writeMap(KEYS.proxyPool, map);
  await persistMap();
}

export async function importProxies(proxiesToImport: ProxyEntry[]): Promise<void> {
  const stored = readMap<ProxyEntry>(KEYS.proxyPool);
  for (const proxy of proxiesToImport) {
    const normalized = normalizeProxyEntry(proxy);
    stored[normalized.id] = normalized;
  }
  writeMap(KEYS.proxyPool, stored);
  await persistMap();
}

export async function deleteProxy(id: string): Promise<void> {
  const stored = readMap<ProxyEntry>(KEYS.proxyPool);
  delete stored[id];
  writeMap(KEYS.proxyPool, stored);

  const assignments = readMap<string>(KEYS.proxyAssignments);
  let assignmentsChanged = false;
  for (const [accountId, proxyId] of Object.entries(assignments)) {
    if (proxyId === id) {
      delete assignments[accountId];
      assignmentsChanged = true;
    }
  }
  if (assignmentsChanged) {
    writeMap(KEYS.proxyAssignments, assignments);
  }
  await persistMap();
}

export async function listProxyAssignments(): Promise<Record<string, string>> {
  return readMap<string>(KEYS.proxyAssignments);
}

export async function saveProxyAssignments(assignments: Record<string, string>): Promise<void> {
  writeMap(KEYS.proxyAssignments, assignments);
  await persistMap();
}

export async function getPythonPath(): Promise<string | undefined> {
  const stored = localStorage.getItem(KEYS.pythonPath)?.trim();
  return stored || undefined;
}

export async function savePythonPath(pythonPath: string): Promise<void> {
  const trimmed = pythonPath.trim();
  if (trimmed) {
    localStorage.setItem(KEYS.pythonPath, trimmed);
  } else {
    localStorage.removeItem(KEYS.pythonPath);
  }
}

function normalizeImapAccount(id: string, raw: Partial<ImapAccount> & Partial<ImapSettings>): ImapAccount | null {
  const host = raw.host?.trim() ?? "";
  const username = raw.username?.trim() ?? "";
  if (!host && !username && !raw.password) return null;
  return {
    id: raw.id?.trim() || id,
    name: raw.name?.trim() || username || host || "IMAP key",
    host,
    port: Number.isFinite(raw.port) && (raw.port ?? 0) > 0 ? Number(raw.port) : 993,
    username,
    password: raw.password ?? "",
    mailbox: raw.mailbox?.trim() || "INBOX",
    createdAt: raw.createdAt || new Date().toISOString(),
    lastFetchedAt: raw.lastFetchedAt,
  };
}

function readImapAccountsMap(): Record<string, ImapAccount> {
  const stored = readMap<Partial<ImapAccount> & Partial<ImapSettings>>(KEYS.imapSettings);
  const accounts: Record<string, ImapAccount> = {};
  for (const [id, raw] of Object.entries(stored)) {
    const account = normalizeImapAccount(id, raw ?? {});
    if (account) accounts[account.id] = account;
  }
  return accounts;
}

export async function listImapAccounts(): Promise<ImapAccount[]> {
  await ensureDataKey(KEYS.imapSettings);
  return Object.values(readImapAccountsMap()).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
}

export async function saveImapAccount(account: ImapAccount): Promise<void> {
  const normalized = normalizeImapAccount(account.id, account);
  if (!normalized) return;
  const accounts = readImapAccountsMap();
  accounts[normalized.id] = normalized;
  writeMap(KEYS.imapSettings, accounts);
  await persistMap();
}

export async function deleteImapAccount(id: string): Promise<void> {
  const accounts = readImapAccountsMap();
  delete accounts[id];
  writeMap(KEYS.imapSettings, accounts);
  const mail = readMap<StoredImapMessage[]>(KEYS.imapMail);
  delete mail[id];
  writeMap(KEYS.imapMail, mail);
  await persistMap();
}

export async function getImapMail(accountId: string): Promise<StoredImapMessage[]> {
  await ensureDataKey(KEYS.imapMail);
  const stored = readMap<StoredImapMessage[]>(KEYS.imapMail)[accountId] ?? [];
  return foldStoredImapMessages(
    stored.map((message) => ({
      ...toStoredImapHeaders(message, message.fetchedAt),
      dateMs: Number.isFinite(message.dateMs) ? message.dateMs : toStoredImapHeaders(message).dateMs,
    })),
  ).sort((a, b) => b.dateMs - a.dateMs || b.uid - a.uid);
}

export async function saveImapMail(accountId: string, messages: StoredImapMessage[]): Promise<void> {
  await ensureDataKey(KEYS.imapMail);
  const mail = readMap<StoredImapMessage[]>(KEYS.imapMail);
  mail[accountId] = foldStoredImapMessages(
    messages.map((message) => toStoredImapHeaders(message, message.fetchedAt)),
  );
  writeMap(KEYS.imapMail, mail);
  await persistMap();
}

export async function compactImapMailIfNeeded(): Promise<void> {
  await ensureDataKey(KEYS.imapMail);
  const mail = readMap<StoredImapMessage[]>(KEYS.imapMail);
  let changed = false;
  const next: Record<string, StoredImapMessage[]> = {};
  for (const [id, messages] of Object.entries(mail)) {
    const list = Array.isArray(messages) ? messages : [];
    const folded = foldStoredImapMessages(
      list.map((message) => toStoredImapHeaders(message, message.fetchedAt)),
    ).sort((a, b) => b.dateMs - a.dateMs || b.uid - a.uid);
    if (
      folded.length !== list.length ||
      list.some(
        (message) => Boolean(message.htmlBody?.trim()) || (message.body?.length ?? 0) > STORED_BODY_LIMIT,
      )
    ) {
      changed = true;
    }
    next[id] = folded;
  }
  if (!changed) return;
  writeMap(KEYS.imapMail, next);
  await persistMap();
}

function normalizeOrderPayment(raw: Partial<OrderPayment> | undefined): OrderPayment | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const last4 = raw.last4?.replace(/\D/g, "").slice(-4);
  const brand = raw.brand?.trim() || undefined;
  const rawText = raw.raw?.trim() || (brand && last4 ? `${brand} *${last4}` : last4 ? `*${last4}` : "");
  if (!rawText) return undefined;
  return {
    brand,
    last4: last4 && last4.length === 4 ? last4 : undefined,
    raw: rawText,
  };
}

function normalizeOrderAddress(raw: Partial<OrderAddress> | undefined): OrderAddress | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const name = raw.name?.trim() || undefined;
  const line1 = raw.line1?.trim() || undefined;
  const line2 = raw.line2?.trim() || undefined;
  const city = raw.city?.trim() || undefined;
  const state = raw.state?.trim().toUpperCase() || undefined;
  const postalCode = raw.postalCode?.trim() || undefined;
  const source = raw.source === "pickup" || raw.source === "shipping" ? raw.source : undefined;
  const lastLine = city && state && postalCode ? `${city}, ${state} ${postalCode}` : undefined;
  const rawText =
    raw.raw?.trim() ||
    [name, line1, line2, lastLine].filter(Boolean).join("\n");
  if (!rawText && !line1 && !city) return undefined;
  return { name, line1, line2, city, state, postalCode, source, raw: rawText };
}

function normalizeParsedOrder(raw: Partial<ParsedOrder> & { id?: string }): ParsedOrder | null {
  const retailer: OrderRetailer =
    raw.retailer === "walmart" || raw.retailer === "pokemon-center" ? raw.retailer : "target";
  const orderId = canonicalizeOrderId(raw.orderId ?? "") || canonicalizeOrderId(raw.id ?? "");
  if (!orderId) return null;
  const id = orderRecordId(retailer, orderId);
  const events = Array.isArray(raw.events)
    ? raw.events.filter((event) => event && event.uid && event.kind && event.accountId)
    : [];
  if (!events.some((event) => event.kind === "placed")) return null;
  return finalizeParsedOrder({
    id,
    retailer,
    orderId,
    status:
      raw.status === "cancelled" ||
      raw.status === "manual_cancel" ||
      raw.status === "delivered" ||
      raw.status === "picked_up" ||
      raw.status === "shipped"
        ? raw.status
        : "placed",
    fulfillment: raw.fulfillment === "pickup" || raw.fulfillment === "delivery" ? raw.fulfillment : undefined,
    total: typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : undefined,
    currency: raw.currency?.trim() || (raw.total != null ? "USD" : undefined),
    trackingNumber: raw.trackingNumber?.trim() || undefined,
    carrier:
      raw.carrier === "fedex" || raw.carrier === "ups" || raw.carrier === "usps" ? raw.carrier : undefined,
    expectedDelivery: /^\d{4}-\d{2}-\d{2}$/.test(raw.expectedDelivery ?? "") ? raw.expectedDelivery : undefined,
    expectedDeliveryAt: raw.expectedDeliveryAt?.trim() || undefined,
    expectedDeliverySource:
      raw.expectedDeliverySource === "carrier" ||
      raw.expectedDeliverySource === "email" ||
      raw.expectedDeliverySource === "17track"
        ? raw.expectedDeliverySource
        : undefined,
    items: (() => {
      const items = Array.isArray(raw.items)
        ? raw.items
            .map((item) => ({
              name: repairUtf8Mojibake(String(item?.name ?? "").trim()),
              quantity: Number(item?.quantity),
              price:
                typeof item?.price === "number" && Number.isFinite(item.price) && item.price > 0
                  ? item.price
                  : undefined,
            }))
            .filter((item) => item.name.length > 0 && Number.isFinite(item.quantity) && item.quantity > 0)
        : [];
      return items.length > 0 ? items : undefined;
    })(),
    recipientEmail: raw.recipientEmail?.trim() || undefined,
    shippingAddress: normalizeOrderAddress(raw.shippingAddress),
    payment: normalizeOrderPayment(raw.payment),
    profileId: raw.profileId?.trim() || undefined,
    profileName: raw.profileName?.trim() || undefined,
    cancelReason: raw.cancelReason?.trim() || undefined,
    events,
    placedAt: raw.placedAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || new Date().toISOString(),
  });
}

function dismissedOrderIds(): Set<string> {
  const stored = readMap<string>(KEYS.dismissedOrders);
  return new Set(Object.keys(stored).filter((id) => id.trim().length > 0));
}

function omitDismissedOrders(orders: ParsedOrder[]): ParsedOrder[] {
  const dismissed = dismissedOrderIds();
  if (dismissed.size === 0) return orders;
  return orders.filter((order) => !dismissed.has(order.id));
}

export async function withoutDismissedOrders(orders: ParsedOrder[]): Promise<ParsedOrder[]> {
  await ensureDataKey(KEYS.dismissedOrders);
  return omitDismissedOrders(orders);
}

function writeOrderMap(orders: ParsedOrder[]): void {
  const map: Record<string, ParsedOrder> = {};
  for (const order of orders) map[order.id] = order;
  writeMap(KEYS.orders, map);
}

async function publishOrderFiles(): Promise<void> {
  await writePackagedDataFile(KEYS.orders);
  await writePackagedDataFile(KEYS.dismissedOrders);
}

export async function listOrders(): Promise<ParsedOrder[]> {
  await ensureDataKey(KEYS.orders);
  await ensureDataKey(KEYS.dismissedOrders);
  const orders = Object.values(readMap<Partial<ParsedOrder>>(KEYS.orders))
    .map((raw) => normalizeParsedOrder(raw ?? {}))
    .filter((order): order is ParsedOrder => order != null);
  return omitDismissedOrders(upsertParsedOrders([], orders));
}

export async function saveOrders(orders: ParsedOrder[]): Promise<ParsedOrder[]> {
  await ensureDataKey(KEYS.dismissedOrders);
  const folded = omitDismissedOrders(
    upsertParsedOrders(
      [],
      orders.map((raw) => normalizeParsedOrder(raw)).filter((order): order is ParsedOrder => order != null),
    ),
  );
  writeOrderMap(folded);
  await persistMap();
  await publishOrderFiles();
  return omitDismissedOrders(
    Object.values(readMap<ParsedOrder>(KEYS.orders)).filter((order): order is ParsedOrder => order != null),
  );
}

const MANUAL_SHIPMENT_STATUSES = ["shipped", "delivered", "picked_up"] as const;
type ManualShipmentStatus = (typeof MANUAL_SHIPMENT_STATUSES)[number];

function manualStatusUid(orderId: string): number {
  let hash = 0;
  for (const char of orderId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return 1_610_000_000 + (hash % 80_000_000);
}

function manualStatusMessageId(orderId: string): string {
  return `manual:status:${orderId}`;
}

export async function updateOrderShipment(
  id: string,
  patch: { status: ManualShipmentStatus; trackingNumber?: string },
): Promise<ParsedOrder[]> {
  await ensureDataKey(KEYS.orders);
  await ensureDataKey(KEYS.dismissedOrders);
  const current = await listOrders();
  const target = current.find((order) => order.id === id);
  if (!target) throw new Error("That order is no longer recorded.");
  if (target.status === "cancelled" || target.status === "manual_cancel") {
    throw new Error("Cancelled orders stay unchanged.");
  }
  if (!MANUAL_SHIPMENT_STATUSES.includes(patch.status)) {
    throw new Error("Choose Shipped, Delivered, or Picked up.");
  }
  const typed = (patch.trackingNumber ?? "").trim();
  const tracking = typed ? normalizeTracking(typed) : "";
  if (typed && !isUsableTracking(tracking)) {
    throw new Error("Enter a full tracking number, or leave tracking blank.");
  }
  const now = new Date();
  const accountId = target.events.find((event) => event.accountId)?.accountId || "manual";
  const label =
    patch.status === "picked_up" ? "Marked picked up" : patch.status === "delivered" ? "Marked delivered" : "Marked shipped";
  const manualEvent: OrderEvent = {
    kind: patch.status,
    accountId,
    uid: manualStatusUid(target.id),
    messageId: manualStatusMessageId(target.id),
    subject: label,
    date: now.toISOString(),
    dateMs: now.getTime(),
  };
  const trackingNumber = tracking || target.trackingNumber;
  const nextOrder = finalizeParsedOrder({
    ...target,
    trackingNumber,
    carrier: detectCarrier(trackingNumber) ?? target.carrier,
    fulfillment: patch.status === "picked_up" ? "pickup" : target.fulfillment === "pickup" ? "pickup" : "delivery",
    events: [...target.events.filter((event) => event.messageId !== manualEvent.messageId), manualEvent],
    updatedAt: now.toISOString(),
  });
  const next = current.map((order) => (order.id === target.id ? nextOrder : order));
  writeOrderMap(next);
  await persistMap();
  await publishOrderFiles();
  return omitDismissedOrders(await listOrders());
}

export async function deletePlacedOrder(id: string): Promise<ParsedOrder[]> {
  await ensureDataKey(KEYS.orders);
  await ensureDataKey(KEYS.dismissedOrders);
  const current = await listOrders();
  const target = current.find((order) => order.id === id);
  if (!target || target.status !== "placed") {
    throw new Error("Only orders shown as Placed can be deleted.");
  }
  const dismissed = readMap<string>(KEYS.dismissedOrders);
  dismissed[target.id] = new Date().toISOString();
  writeMap(KEYS.dismissedOrders, dismissed);
  const next = current.filter((order) => order.id !== target.id);
  writeOrderMap(next);
  await persistMap();
  await publishOrderFiles();
  return next;
}

export async function getGeocodioSettings(): Promise<import("./types").GeocodioSettings> {
  await ensureDataKey(KEYS.geocodioSettings);
  const stored = readMap<string>(KEYS.geocodioSettings);
  return { apiKey: (stored.apiKey ?? "").trim() };
}

export async function saveGeocodioSettings(settings: import("./types").GeocodioSettings): Promise<void> {
  writeMap(KEYS.geocodioSettings, { apiKey: settings.apiKey.trim() });
  await persistMap();
}

export async function getOpenAiSettings(): Promise<import("./types").OpenAiSettings> {
  await ensureDataKey(KEYS.openaiSettings);
  const stored = readMap<string>(KEYS.openaiSettings);
  return { apiKey: (stored.apiKey ?? "").trim() };
}

export async function saveOpenAiSettings(settings: import("./types").OpenAiSettings): Promise<void> {
  writeMap(KEYS.openaiSettings, { apiKey: settings.apiKey.trim() });
  await persistMap();
}

export async function getOrdersApiSettings(): Promise<import("./ordersApi").OrdersApiSettings> {
  await ensureDataKey(KEYS.ordersApi);
  const stored = readMap<string>(KEYS.ordersApi);
  return {
    enabled: stored.enabled === "true",
    token: (stored.token ?? "").trim(),
  };
}

export async function saveOrdersApiSettings(settings: import("./ordersApi").OrdersApiSettings): Promise<void> {
  writeMap(KEYS.ordersApi, {
    enabled: settings.enabled ? "true" : "false",
    token: settings.token.trim(),
  });
  await persistMap();
  await writePackagedDataFile(KEYS.ordersApi);
}

export async function publishOrdersApiSettings(): Promise<void> {
  await ensureDataKey(KEYS.ordersApi);
  await ensureDataKey(KEYS.orders);
  await ensureDataKey(KEYS.dismissedOrders);
  await writePackagedDataFile(KEYS.ordersApi);
  await publishOrderFiles();
}

function analysisStorageKey(site: string, email: string): string {
  return `${site}:${email.trim().toLowerCase()}`;
}

function normalizeOrderAnalysis(raw: Partial<OrderAnalysisRecord> | undefined): OrderAnalysisRecord | null {
  if (!raw) return null;
  const site = raw.site;
  const email = raw.email?.trim().toLowerCase() ?? "";
  const display = raw.result?.display?.trim() ?? "";
  if (site !== "target" && site !== "walmart" && site !== "pokemon-center") return null;
  if (!email || !display) return null;
  const cancelledAtCount = Number(raw.cancelledAtCount);
  const promptVersion = Number(raw.promptVersion);
  return {
    site,
    email,
    cancelledAtCount: Number.isFinite(cancelledAtCount) ? cancelledAtCount : 0,
    analyzedAt: raw.analyzedAt?.trim() || new Date().toISOString(),
    promptVersion: Number.isFinite(promptVersion) && promptVersion > 0 ? promptVersion : undefined,
    result: {
      display,
      severity: raw.result?.severity === "low" || raw.result?.severity === "high" ? raw.result.severity : "med",
      causes: Array.isArray(raw.result?.causes) ? raw.result.causes : [],
      confidence: typeof raw.result?.confidence === "number" ? raw.result.confidence : 0.5,
      action: raw.result?.action?.trim() || "",
      notes: raw.result?.notes?.trim() || undefined,
    },
  };
}

export async function listOrderAnalysis(): Promise<OrderAnalysisRecord[]> {
  await ensureDataKey(KEYS.orderAnalysis);
  return Object.values(readMap<Partial<OrderAnalysisRecord>>(KEYS.orderAnalysis))
    .map((raw) => normalizeOrderAnalysis(raw))
    .filter((record): record is OrderAnalysisRecord => record != null);
}

export async function upsertOrderAnalysis(record: OrderAnalysisRecord): Promise<void> {
  await ensureDataKey(KEYS.orderAnalysis);
  const normalized = normalizeOrderAnalysis(record);
  if (!normalized) return;
  const map = readMap<OrderAnalysisRecord>(KEYS.orderAnalysis);
  map[analysisStorageKey(normalized.site, normalized.email)] = normalized;
  writeMap(KEYS.orderAnalysis, map);
  await persistMap();
}
