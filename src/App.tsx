import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AppNav } from "./components/AppNav";

import { EpgsAppIcon, EpgsLogo } from "./components/EpgsBrand";

import { CreditCardsPanel } from "./components/CreditCardsPanel";

import { EmailsPanel } from "./components/EmailsPanel";

import { CredentialsPanel } from "./components/CredentialsPanel";

import { ConfirmDeleteModal } from "./components/ConfirmDeleteModal";

import { DevModeBanner } from "./components/DevModeBanner";

import { ExportModal } from "./components/ExportModal";

import { GenerateModal } from "./components/GenerateModal";

import { AssignCardsModal } from "./components/AssignCardsModal";

import { AssignEmailsModal } from "./components/AssignEmailsModal";

import { MassDistributeModal } from "./components/MassDistributeModal";

import { RejigModal } from "./components/RejigModal";

import { JigPresetsPanel } from "./components/JigPresetsPanel";

import { MasterProfileModal } from "./components/MasterProfileModal";

import { ProfilesPanel } from "./components/ProfilesPanel";

import { MailPanel } from "./components/MailPanel";

import { OrdersPanel } from "./components/OrdersPanel";

import { OrderPerformancePanel } from "./components/OrderPerformancePanel";

import { SettingsPanel } from "./components/SettingsPanel";

import { LicenseGate, useAppUpdateChecks } from "./components/LicenseGate";

import { BrowserSessionsPanel } from "./modules/browserSessions";

import { EntriesPanel } from "./modules/entries";

import { useAppData } from "./hooks/useAppData";

import { useConfirmDelete } from "./hooks/useConfirmDelete";

import { formatLinkedProfileNames } from "./lib/profileNameUtils";

import { profilesMatchingCredential } from "./lib/linkCredentialsByEmail";

import { profilesMatchingCard } from "./lib/creditCardUtils";

import { profilesMatchingEmail } from "./lib/emailPoolUtils";

import type { AppTab, MasterProfile } from "./lib/types";

const TAB_CONTEXT: Record<AppTab, { title: string; hint: string }> = {
  profiles: { title: "Jig Profiles", hint: "Master parents · generate · re-jig · export" },
  master: { title: "Master Profiles", hint: "Parent addresses · source of truth" },
  cards: { title: "Credit Cards", hint: "Pool · assign · categories" },
  emails: { title: "Emails", hint: "Pool · assign · categories" },
  credentials: { title: "Accounts", hint: "Credentials · site links" },
  mail: { title: "Mail", hint: "Stored inbox" },
  orders: { title: "Orders", hint: "Confirmations · shipment · cancel" },
  performance: { title: "Order Performance", hint: "Last 5 orders · per email" },
  jigs: { title: "Jig Presets", hint: "Name · address · export rules" },
  sessions: { title: "Browser Sessions", hint: "Account pool · Camoufox · cookies" },
  entries: { title: "Entries", hint: "Load accounts · assign automation · results" },
  settings: { title: "Settings", hint: "API keys · app settings" },
};

import { createEmptyMasterProfile, masterProfileLabel } from "./lib/masterProfileUtils";

import "./App.css";



function AppContent() {

  const {

    profiles,

    jigPresets,

    exportTemplates,

    masterProfiles,

    creditCards,

    cardCategories,

    poolEmails,

    emailCategories,

    profileCategories,

    credentials,

    accountCategories,

    loading,

    error,

    createProfilesFromMaster,

    rejigProfilesFromMaster,

    assignCards,

    unassignCards,

    assignEmails,

    unassignEmails,

    massDistributeProfiles,

    loadProfile,

    saveProfilesBatch,
    importProfiles,

    verifyAddresses,
    addressVerifyBusy,
    addressJobKind,
    addressJobStatus,
    addressJobTone,
    geocodioConfigured,
    markGeocodioConfigured,

    updateMasterProfile,

    removeMasterProfile,

    removeProfiles,

    canUndoLastAction,

    lastActionLabel,

    recordLastAction,

    updateLastActionLabel,

    undoLastAction,

    upsertCreditCard,

    removeCreditCard,

    importCards,

    upsertCardCategory,

    removeCardCategory,

    reorderCardCategoryOrder,

    upsertPoolEmail,

    removePoolEmail,

    importEmails,

    upsertEmailCategory,

    removeEmailCategory,

    reorderEmailCategoryOrder,

    upsertProfileCategory,

    removeProfileCategory,

    reorderProfileCategoryOrder,

    upsertCredential,

    removeCredential,

    importCreds,

    upsertAccountCategory,

    removeAccountCategory,

    reorderAccountCategoryOrder,

    upsertJigPreset,

    upsertExportTemplate,

  } = useAppData();



  const [activeTab, setActiveTab] = useState<AppTab>("profiles");
  const [mailTabOpened, setMailTabOpened] = useState(false);
  const [performanceTabOpened, setPerformanceTabOpened] = useState(false);

  const [selectedProfileIds, setSelectedProfileIds] = useState<string[]>([]);

  const [showMasterEditor, setShowMasterEditor] = useState(false);

  const [showGenerateModal, setShowGenerateModal] = useState(false);

  const [showRejigModal, setShowRejigModal] = useState(false);

  const [showAssignCardsModal, setShowAssignCardsModal] = useState(false);

  const [assignLockedProfileIds, setAssignLockedProfileIds] = useState<string[] | undefined>();

  const [assignLockedCreditCardIds, setAssignLockedCreditCardIds] = useState<string[] | undefined>();

  const [showAssignEmailsModal, setShowAssignEmailsModal] = useState(false);

  const [assignLockedEmailIds, setAssignLockedEmailIds] = useState<string[] | undefined>();

  const [activeMasterId, setActiveMasterId] = useState<string | null>(null);

  const [editingMasterId, setEditingMasterId] = useState<string | null>(null);

  const [generateMasterId, setGenerateMasterId] = useState<string | null>(null);

  const [generateMasterIds, setGenerateMasterIds] = useState<string[]>([]);

  const [isCreatingMaster, setIsCreatingMaster] = useState(false);

  const [createMasterGroupId, setCreateMasterGroupId] = useState<string | null>(null);

  const [focusProfileGroupId, setFocusProfileGroupId] = useState<string | null>(null);

  const [focusSidebarMasterId, setFocusSidebarMasterId] = useState<string | null>(null);

  const createMasterLockRef = useRef(false);

  const [masterDraft, setMasterDraft] = useState<MasterProfile | null>(null);

  const [showMassDistributeModal, setShowMassDistributeModal] = useState(false);

  const [showExportModal, setShowExportModal] = useState(false);

  const [exportProfileIds, setExportProfileIds] = useState<string[]>([]);

  const {
    pending: undoConfirm,
    busy: undoConfirmBusy,
    askConfirm: askUndoConfirm,
    closeConfirm: closeUndoConfirm,
    acceptConfirm: acceptUndoConfirm,
  } = useConfirmDelete();



  useEffect(() => {

    if (masterProfiles.length === 0) {

      setActiveMasterId(null);

      return;

    }

    setActiveMasterId((current) =>

      current && masterProfiles.some((master) => master.id === current) ? current : masterProfiles[0].id,

    );

  }, [masterProfiles]);



  const activeMaster = useMemo(

    () => masterProfiles.find((master) => master.id === activeMasterId) ?? masterProfiles[0] ?? null,

    [masterProfiles, activeMasterId],

  );



  const editingMaster = useMemo(

    () =>

      masterProfiles.find((master) => master.id === editingMasterId) ??

      activeMaster ??

      null,

    [masterProfiles, editingMasterId, activeMaster],

  );



  useEffect(() => {

    if (!showMasterEditor && editingMaster) {

      setMasterDraft(editingMaster);

    }

  }, [editingMaster, showMasterEditor]);



  const openMasterEditor = (masterId: string) => {

    const master = masterProfiles.find((item) => item.id === masterId);

    if (!master) return;

    createMasterLockRef.current = false;

    setIsCreatingMaster(false);

    setEditingMasterId(masterId);

    setActiveMasterId(masterId);

    setShowMasterEditor(true);

    setMasterDraft(master);

  };



  const closeMasterEditor = () => {

    setShowMasterEditor(false);

    createMasterLockRef.current = false;

    if (isCreatingMaster) {

      setIsCreatingMaster(false);

      setCreateMasterGroupId(null);

      setMasterDraft(null);

      setEditingMasterId(null);

    }

  };



  const handleCreateMaster = (groupId?: string) => {

    if (createMasterLockRef.current || (showMasterEditor && isCreatingMaster)) {

      return;

    }

    createMasterLockRef.current = true;

    const master = createEmptyMasterProfile();

    setIsCreatingMaster(true);

    setCreateMasterGroupId(groupId ?? null);

    setEditingMasterId(null);

    setMasterDraft(master);

    setShowMasterEditor(true);

  };



  const handleSaveMaster = async (master: MasterProfile, groupId?: string) => {

    const isNew = isCreatingMaster;

    await updateMasterProfile(master);

    if (isNew) {

      setIsCreatingMaster(false);

      createMasterLockRef.current = false;

      setCreateMasterGroupId(null);

      setShowMasterEditor(false);

      setMasterDraft(null);

      setEditingMasterId(null);

      if (groupId) {

        setFocusProfileGroupId(groupId);

        setFocusSidebarMasterId(master.id);

        openGenerateModal([master.id], groupId);

      } else {

        setActiveMasterId(master.id);

      }

      return;

    }

    setMasterDraft(master);

  };



  const handleDeleteMaster = async (id: string) => {
    await removeMasterProfile(id);
    createMasterLockRef.current = false;
    setIsCreatingMaster(false);
    if (editingMasterId === id) {
      setShowMasterEditor(false);
      setEditingMasterId(null);
      setMasterDraft(null);
    }
    if (activeMasterId === id) {
      setActiveMasterId(null);
    }
  };

  const [generateCategoryId, setGenerateCategoryId] = useState<string | null>(null);

  const openGenerateModal = (masterIds: string | string[], categoryId?: string) => {

    const ids = (Array.isArray(masterIds) ? masterIds : [masterIds]).filter(Boolean);

    setGenerateMasterIds(ids);

    setGenerateMasterId(ids[0] ?? null);

    setGenerateCategoryId(categoryId ?? null);

    if (categoryId) {

      for (const id of ids) {

        const master = masterProfiles.find((item) => item.id === id);

        if (master && !master.groupId?.trim()) {

          void updateMasterProfile({ ...master, groupId: categoryId });

        }

      }

    }

    if (ids.length === 1 && !categoryId) setActiveMasterId(ids[0]);

    setShowGenerateModal(true);

  };



  const profileLabelForCredential = (credentialId: string) => {
    const credential = credentials.find((item) => item.id === credentialId);
    if (!credential) return "—";
    return formatLinkedProfileNames(
      profilesMatchingCredential(credential, profiles).map((profile) => profile.name),
    );
  };



  const profileLabelForCard = (cardId: string) => {
    const card = creditCards.find((item) => item.id === cardId);
    if (!card) return "—";
    return formatLinkedProfileNames(profilesMatchingCard(card, profiles).map((profile) => profile.name));
  };

  const profileLabelForEmail = (emailId: string) => {
    const email = poolEmails.find((item) => item.id === emailId);
    if (!email) return "—";
    return formatLinkedProfileNames(profilesMatchingEmail(email, profiles).map((profile) => profile.name));
  };






  const rejigIds = selectedProfileIds;



  const distributeProfileIds = useMemo(() => {

    if (rejigIds.length === 0) return [];

    const selectedSet = new Set(rejigIds);

    return profiles.filter((profile) => selectedSet.has(profile.id)).map((profile) => profile.id);

  }, [profiles, rejigIds]);



  const openAssignCardsFromProfiles = () => {

    setAssignLockedProfileIds(distributeProfileIds.length > 0 ? distributeProfileIds : rejigIds);

    setAssignLockedCreditCardIds(undefined);

    setShowAssignCardsModal(true);

  };



  const openAssignCardsFromCardsTab = (creditCardIds: string[]) => {

    setAssignLockedProfileIds(undefined);

    setAssignLockedCreditCardIds(creditCardIds);

    setShowAssignCardsModal(true);

  };



  const openAssignEmailsFromProfiles = () => {

    setAssignLockedProfileIds(distributeProfileIds.length > 0 ? distributeProfileIds : rejigIds);

    setAssignLockedEmailIds(undefined);

    setShowAssignEmailsModal(true);

  };



  const openAssignEmailsFromEmailsTab = (emailIds: string[]) => {

    setAssignLockedProfileIds(undefined);

    setAssignLockedEmailIds(emailIds);

    setShowAssignEmailsModal(true);

  };

  const handleUndoLast = () => {
    if (!canUndoLastAction || !lastActionLabel) {
      return;
    }
    askUndoConfirm({
      title: "Undo last action",
      message: `Undo "${lastActionLabel}"? The app will restore profiles, cards, accounts, and masters to how they were before that action.`,
      confirmLabel: "Undo last",
      onConfirm: async () => {
        await undoLastAction();
      },
    });
  };



  const closeAssignCardsModal = () => {

    setShowAssignCardsModal(false);

    setAssignLockedProfileIds(undefined);

    setAssignLockedCreditCardIds(undefined);

  };

  const closeAssignEmailsModal = () => {
    setShowAssignEmailsModal(false);
    setAssignLockedProfileIds(undefined);
    setAssignLockedEmailIds(undefined);
  };



  const handleSelectedProfileIdsChange = useCallback((ids: string[]) => {

    setSelectedProfileIds((current) => {

      if (current.length === ids.length && current.every((id, index) => id === ids[index])) {

        return current;

      }

      return ids;

    });

  }, []);



  return (

    <div className="app-root">

      <AppNav
        activeTab={activeTab}
        onTabChange={(tab) => {
          if (tab === "mail") setMailTabOpened(true);
          if (tab === "performance") setPerformanceTabOpened(true);
          setActiveTab(tab);
        }}
      />



      <div className="app-body">

        <div className="app-content">

          <header className="app-titlebar">

            <div className="app-titlebar-brand">

              <EpgsAppIcon size={38} className="app-titlebar-icon" />

              <div className="app-titlebar-copy">

                <EpgsLogo showVersion />

                <p className="app-titlebar-context">

                  <span className="app-titlebar-context-module">{TAB_CONTEXT[activeTab].title}</span>

                  <span className="app-titlebar-context-sep" aria-hidden="true">

                    ·

                  </span>

                  <span className="app-titlebar-context-hint">{TAB_CONTEXT[activeTab].hint}</span>

                </p>

              </div>

            </div>

            <div className="app-titlebar-status">

              {loading ? <span className="status-pill">Loading</span> : null}

              {error ? <span className="status-pill error">{error}</span> : null}

              {lastActionLabel ? (
                <span className="app-titlebar-last-action" title={lastActionLabel}>
                  Last: {lastActionLabel}
                </span>
              ) : null}

              <button
                type="button"
                className="btn-secondary btn-compact app-titlebar-undo"
                disabled={!canUndoLastAction}
                title={
                  canUndoLastAction && lastActionLabel
                    ? `Undo: ${lastActionLabel}`
                    : "Nothing to undo"
                }
                onClick={handleUndoLast}
              >
                Undo last
              </button>

            </div>

          </header>



          <div className={`profiles-panel${activeTab === "profiles" ? "" : " is-tab-hidden"}`}>

              <ProfilesPanel

                profiles={profiles}

                categories={profileCategories}

                masterProfiles={masterProfiles}

                activeMasterId={activeMasterId}

                onActiveMasterChange={setActiveMasterId}

                onLoadProfile={loadProfile}

                onSaveProfiles={saveProfilesBatch}

                onImportProfiles={importProfiles}

                onDeleteProfiles={removeProfiles}

                onVerifyAddresses={verifyAddresses}

                addressVerifyBusy={addressVerifyBusy}

                addressJobKind={addressJobKind}

                addressJobStatus={addressJobStatus}

                addressJobTone={addressJobTone}

                geocodioConfigured={geocodioConfigured}

                onSaveCategory={upsertProfileCategory}

                onDeleteCategory={removeProfileCategory}

                onReorderCategories={reorderProfileCategoryOrder}

                onSelectedIdsChange={handleSelectedProfileIdsChange}

                onCreateMaster={handleCreateMaster}

                createMasterDisabled={showMasterEditor && isCreatingMaster}

                focusGroupId={focusProfileGroupId}

                focusMasterId={focusSidebarMasterId}

                onFocusGroupConsumed={() => {

                  setFocusProfileGroupId(null);

                  setFocusSidebarMasterId(null);

                }}

                onOpenMaster={openMasterEditor}

                onDeleteMaster={handleDeleteMaster}

                onGenerate={openGenerateModal}

                onRejig={() => setShowRejigModal(true)}

                onAssignCards={openAssignCardsFromProfiles}

                onUnassignCards={unassignCards}

                onAssignEmails={openAssignEmailsFromProfiles}

                onUnassignEmails={unassignEmails}

                onLastAction={updateLastActionLabel}

                onMassDistribute={() => setShowMassDistributeModal(true)}

                onExport={(ids) => {

                  setExportProfileIds(ids);

                  setShowExportModal(true);

                }}

                creditCards={creditCards}

                poolEmails={poolEmails}

                credentials={credentials}

              />

              <GenerateModal

                open={showGenerateModal}

                masterProfiles={masterProfiles}

                initialMasterId={generateMasterId ?? activeMasterId}

                initialMasterIds={generateMasterIds.length > 0 ? generateMasterIds : undefined}

                initialCategoryId={generateCategoryId}

                profileCategories={profileCategories}

                jigPresets={jigPresets}

                creditCards={creditCards}

                cardCategories={cardCategories}

                poolEmails={poolEmails}

                emailCategories={emailCategories}

                profiles={profiles}

                credentials={credentials}

                onSaveCategory={upsertProfileCategory}

                onClose={() => setShowGenerateModal(false)}

                onGenerate={createProfilesFromMaster}

                onSuccess={(count, masterIds) => {

                  const names = masterIds
                    .map((id) => masterProfiles.find((item) => item.id === id))
                    .filter((master): master is NonNullable<typeof master> => Boolean(master))
                    .map((master) => masterProfileLabel(master));

                  updateLastActionLabel(

                    `Created ${count} jig profile(s) under ${names.join(" + ") || "master"}.`,

                  );

                  setShowGenerateModal(false);

                }}

              />

              <RejigModal

                open={showRejigModal}

                profileIds={rejigIds}

                profiles={profiles}

                masterProfiles={masterProfiles}

                jigPresets={jigPresets}

                geocodioConfigured={geocodioConfigured}

                addressJobStatus={addressJobStatus}

                onClose={() => setShowRejigModal(false)}

                onRejig={rejigProfilesFromMaster}

                onSuccess={(result) => {

                  if (result.message) {

                    updateLastActionLabel(result.message);

                  } else if (result.failedCount > 0) {

                    updateLastActionLabel(

                      `Re-jigged ${result.updatedCount} profile(s). ${result.failedCount} could not get a street line 1 under the 3-per-category limit.`,

                    );

                  } else {

                    updateLastActionLabel(`Re-jigged ${result.updatedCount} profile(s).`);

                  }

                  setShowRejigModal(false);

                }}

              />

          </div>



          {activeTab === "cards" ? (

            <div className="cards-panel">

              <CreditCardsPanel

                cards={creditCards}

                categories={cardCategories}

                profileLabelForCard={profileLabelForCard}

                onSave={upsertCreditCard}

                onDelete={removeCreditCard}

                onImport={importCards}

                onSaveCategory={upsertCardCategory}

                onDeleteCategory={removeCardCategory}

                onReorderCategories={reorderCardCategoryOrder}

                onAssignSelected={openAssignCardsFromCardsTab}

              />

            </div>

          ) : null}



          {activeTab === "emails" ? (

            <div className="cards-panel">

              <EmailsPanel

                emails={poolEmails}

                categories={emailCategories}

                profileLabelForEmail={profileLabelForEmail}

                onSave={upsertPoolEmail}

                onDelete={removePoolEmail}

                onImport={importEmails}

                onSaveCategory={upsertEmailCategory}

                onDeleteCategory={removeEmailCategory}

                onReorderCategories={reorderEmailCategoryOrder}

                onAssignSelected={openAssignEmailsFromEmailsTab}

              />

            </div>

          ) : null}



          {activeTab === "credentials" ? (

            <div className="accounts-panel">

              <CredentialsPanel

                credentials={credentials}

                categories={accountCategories}

                profileLabelForCredential={profileLabelForCredential}

                onSave={upsertCredential}

                onDelete={removeCredential}

                onImport={importCreds}

                onSaveCategory={upsertAccountCategory}

                onDeleteCategory={removeAccountCategory}

                onReorderCategories={reorderAccountCategoryOrder}

              />

            </div>

          ) : null}



          {activeTab === "mail" || mailTabOpened ? (
            <div className={`accounts-panel${activeTab === "mail" ? "" : " is-tab-hidden"}`}>
              <MailPanel profiles={profiles} />
            </div>
          ) : null}

          <div className={`accounts-panel${activeTab === "orders" ? "" : " is-tab-hidden"}`}>
            <OrdersPanel
              profiles={profiles}
              masterProfiles={masterProfiles}
              poolEmails={poolEmails}
              cards={creditCards}
            />
          </div>

          {activeTab === "performance" || performanceTabOpened ? (
            <div className={`accounts-panel${activeTab === "performance" ? "" : " is-tab-hidden"}`}>
              <OrderPerformancePanel
                profiles={profiles}
                poolEmails={poolEmails}
                cards={creditCards}
                active={activeTab === "performance"}
              />
            </div>
          ) : null}

          {activeTab === "sessions" ? (

            <BrowserSessionsPanel credentials={credentials} profiles={profiles} />

          ) : null}

          {activeTab === "entries" ? (
            <EntriesPanel credentials={credentials} profiles={profiles} />
          ) : null}



          {activeTab === "settings" ? (
            <div className="panel-scroll">
              <SettingsPanel onGeocodioConfiguredChange={markGeocodioConfigured} />
            </div>
          ) : null}

          {activeTab === "jigs" ? (

            <div className="panel-scroll">

              <JigPresetsPanel presets={jigPresets} onSave={upsertJigPreset} />

            </div>

          ) : null}



          <ExportModal
            open={showExportModal}
            selectedProfileIds={exportProfileIds}
            exportTemplates={exportTemplates}
            masterProfiles={masterProfiles}
            profileCategories={profileCategories}
            onClose={() => setShowExportModal(false)}
            onSaveTemplate={upsertExportTemplate}
            onLastAction={recordLastAction}
          />



          <AssignCardsModal

            open={showAssignCardsModal}

            cards={creditCards}

            cardCategories={cardCategories}

            profiles={profiles}

            masterProfiles={masterProfiles}

            lockedProfileIds={assignLockedProfileIds}

            lockedCreditCardIds={assignLockedCreditCardIds}

            onClose={closeAssignCardsModal}

            onAssign={assignCards}

            onSuccess={(count) => {

              updateLastActionLabel(`Assigned cards to ${count} profile(s).`);

              closeAssignCardsModal();

            }}

          />



          <AssignEmailsModal

            open={showAssignEmailsModal}

            emails={poolEmails}

            emailCategories={emailCategories}

            profiles={profiles}

            masterProfiles={masterProfiles}

            lockedProfileIds={assignLockedProfileIds}

            lockedEmailIds={assignLockedEmailIds}

            onClose={closeAssignEmailsModal}

            onAssign={assignEmails}

            onSuccess={(count) => {

              updateLastActionLabel(`Assigned emails to ${count} profile(s).`);

              closeAssignEmailsModal();

            }}

          />



          <MassDistributeModal

            open={showMassDistributeModal}

            profileIds={distributeProfileIds}

            onClose={() => setShowMassDistributeModal(false)}

            onDistribute={massDistributeProfiles}

            onSuccess={(result) => {

              updateLastActionLabel(result.message);

              setShowMassDistributeModal(false);

            }}

          />



          <MasterProfileModal
            open={showMasterEditor && Boolean(masterDraft)}
            isNew={isCreatingMaster}
            master={masterDraft!}
            profileGroups={profileCategories}
            initialGroupId={createMasterGroupId}
            childCount={
              editingMasterId
                ? profiles.filter((profile) => profile.masterProfileId === editingMasterId).length
                : 0
            }
            onChange={setMasterDraft}
            onSave={handleSaveMaster}
            onSaveGroup={upsertProfileCategory}
            onDelete={
              editingMasterId && !isCreatingMaster
                ? async () => {
                    await handleDeleteMaster(editingMasterId);
                  }
                : undefined
            }
            onClose={closeMasterEditor}
          />



          <DevModeBanner />

          <ConfirmDeleteModal
            open={Boolean(undoConfirm)}
            title={undoConfirm?.title ?? "Undo last action"}
            message={undoConfirm?.message ?? ""}
            confirmLabel={undoConfirm?.confirmLabel ?? "Undo last"}
            busy={undoConfirmBusy}
            onClose={closeUndoConfirm}
            onConfirm={acceptUndoConfirm}
          />

        </div>

      </div>

    </div>

  );

}



function App() {
  useAppUpdateChecks();
  return (
    <LicenseGate>
      <AppContent />
    </LicenseGate>
  );
}

export default App;


