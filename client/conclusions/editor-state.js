// 结论编辑器的纯状态规则：只接收和返回普通数据，不接触 DOM、网络或存储。

export const SAVE_MESSAGES = Object.freeze({
  emptyText: "请写下判断。",
  emptySources: "请至少选择一条依据。",
  saving: "正在保存…",
  invalidResult: "暂时无法确认保存结果，请重试。",
  conflict: "这条结论已有更新，请打开最新版后再修订。 ",
  genericFailure: "保存失败，请重试。"
});

export function savedWithPendingMessage(version) {
  return "版本 " + version + " 已保存；还有未保存的修改，请再次保存。";
}

function normalizeText(text) {
  return text.replaceAll("\r\n", "\n");
}

export function createNewEditor({ key, instance, conclusionId, sourceIds }) {
  return {
    key,
    instance,
    conclusionId,
    baseVersion: 0,
    revisionId: conclusionId,
    text: "",
    sourceIds: [...new Set(sourceIds)],
    failedSignature: null,
    attempt: 0,
    saving: false
  };
}

export function createRevisionEditor({ key, instance, conclusionId, version, text, sourceIds }) {
  return {
    key,
    instance,
    conclusionId,
    baseVersion: version,
    revisionId: null,
    text,
    sourceIds: [...sourceIds],
    failedSignature: null,
    attempt: 0,
    saving: false
  };
}

export function setEditorText(editor, text) {
  return editor.text === text ? editor : { ...editor, text };
}

export function removeEditorSource(editor, sourceId) {
  const sourceIds = editor.sourceIds.filter(id => id !== sourceId);
  return sourceIds.length === editor.sourceIds.length ? editor : { ...editor, sourceIds };
}

export function selectEditorSources(editor, checkedIds, messageIds) {
  const checked = new Set(checkedIds);
  const kept = editor.sourceIds.filter(id => checked.has(id));
  const added = messageIds.filter(id => checked.has(id) && !editor.sourceIds.includes(id));
  return { ...editor, sourceIds: kept.concat(added) };
}

export function prepareEditorSave(editor, { nextRevisionId } = {}) {
  const text = normalizeText(editor.text);
  if (!text.trim()) return { error: SAVE_MESSAGES.emptyText };
  if (!editor.sourceIds.length) return { error: SAVE_MESSAGES.emptySources };
  const sourceIds = Object.freeze([...editor.sourceIds]);
  const signature = JSON.stringify({ text, sourceIds });
  let revisionId = editor.revisionId;
  if (!revisionId || (editor.failedSignature !== null && editor.failedSignature !== signature)) {
    revisionId = editor.baseVersion === 0 ? editor.conclusionId : nextRevisionId;
  }
  const attempt = editor.attempt + 1;
  const request = Object.freeze({
    conclusionId: editor.conclusionId,
    revisionId,
    baseVersion: editor.baseVersion,
    text,
    sourceIds
  });
  const snapshot = Object.freeze({ attempt, signature, text, sourceIds });
  return {
    editor: { ...editor, revisionId, attempt, saving: true },
    request,
    snapshot
  };
}

export function isValidSavedVersion(saved) {
  return Boolean(saved?.conclusionId) && Number.isSafeInteger(saved?.version);
}

export function isEditorUnchanged(editor, snapshot) {
  return normalizeText(editor.text) === snapshot.text &&
    editor.sourceIds.length === snapshot.sourceIds.length &&
    editor.sourceIds.every((source, index) => source === snapshot.sourceIds[index]);
}

export function clearEditorSaving(editor) {
  return editor.saving ? { ...editor, saving: false } : editor;
}

export function landSaveResponse(editor, snapshot, saved, { nextRevisionId } = {}) {
  if (editor.attempt !== snapshot.attempt) return { status: "stale" };
  if (!isValidSavedVersion(saved)) {
    return {
      status: "failed",
      editor: { ...editor, saving: false, failedSignature: snapshot.signature },
      failure: { kind: "error", message: SAVE_MESSAGES.invalidResult }
    };
  }
  if (isEditorUnchanged(editor, snapshot)) {
    return { status: "saved", editor: { ...editor, saving: false } };
  }
  return {
    status: "changed",
    editor: {
      ...editor,
      saving: false,
      baseVersion: saved.version,
      revisionId: nextRevisionId,
      failedSignature: null
    },
    saved
  };
}

export function landSaveFailure(editor, snapshot, error) {
  if (editor.attempt !== snapshot.attempt) return { status: "stale" };
  const failure = error?.status === 409
    ? { kind: "conflict", message: SAVE_MESSAGES.conflict }
    : { kind: "error", message: error?.message || SAVE_MESSAGES.genericFailure };
  return {
    status: "failed",
    editor: { ...editor, saving: false, failedSignature: snapshot.signature },
    failure
  };
}
