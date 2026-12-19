import {
  SAVE_MESSAGES,
  clearEditorSaving,
  isValidSavedVersion,
  landSaveFailure,
  landSaveResponse,
  prepareEditorSave,
  savedWithPendingMessage
} from "./editor-state.js";

// 通过显式注入的能力调用服务并更新视图，不直接访问 DOM、网络或存储。
export async function saveConclusion({
  editor,
  getEditor,
  setEditor,
  isMounted,
  saveRevision,
  refreshConclusions,
  makeId,
  view,
  onSaved
}) {
  if (!editor || editor.saving) return;
  const nextRevisionId = makeId();
  const prepared = prepareEditorSave(editor, { nextRevisionId });
  if (prepared.error) {
    view.showStatus(prepared.error);
    return;
  }
  const instance = editor.instance;
  const live = () => {
    const current = getEditor();
    return current && current.instance === instance ? current : null;
  };
  setEditor(prepared.editor);
  view.setSaveDisabled(true);
  view.showStatus(SAVE_MESSAGES.saving);
  try {
    const data = await saveRevision(prepared.request);
    const current = live();
    if (current && current.attempt !== prepared.snapshot.attempt) return;
    if (current) setEditor(clearEditorSaving(current));
    const saved = data?.version;
    if (!isValidSavedVersion(saved)) {
      throw new Error(SAVE_MESSAGES.invalidResult);
    }
    if (!current || !isMounted(instance)) {
      await refreshConclusions();
      return;
    }
    const refreshed = await refreshConclusions();
    const after = live();
    if (!after || after.attempt !== prepared.snapshot.attempt || !isMounted(instance)) return;
    const landed = landSaveResponse(after, prepared.snapshot, saved, { nextRevisionId: makeId() });
    if (landed.status === "stale") return;
    if (landed.status === "failed") {
      setEditor(landed.editor);
      if (!isMounted(instance)) return;
      view.setSaveDisabled(false);
      view.showError(landed.failure.message);
      return;
    }
    if (landed.status === "changed") {
      setEditor(landed.editor);
      view.setSaveDisabled(false);
      view.showStatus(savedWithPendingMessage(saved.version));
      return;
    }
    setEditor(landed.editor);
    onSaved(saved, refreshed);
  } catch (error) {
    const current = live();
    if (!current) return;
    const failure = error && typeof error === "object"
      ? { status: error.status, message: error.message }
      : {};
    const landed = landSaveFailure(current, prepared.snapshot, failure);
    if (landed.status !== "failed") return;
    setEditor(landed.editor);
    if (!isMounted(instance)) return;
    view.setSaveDisabled(false);
    if (landed.failure.kind === "conflict") {
      view.showConflict(landed.failure.message, editor.conclusionId);
    } else {
      view.showError(landed.failure.message);
    }
  }
}
