import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SAVE_MESSAGES,
  createNewEditor,
  createRevisionEditor,
  isValidSavedVersion,
  landSaveFailure,
  landSaveResponse,
  prepareEditorSave,
  removeEditorSource,
  savedWithPendingMessage,
  selectEditorSources,
  setEditorText
} from "../client/conclusions/editor-state.js";
import { saveConclusion } from "../client/conclusions/save-conclusion.js";

function newEditor(overrides = {}) {
  return createNewEditor({
    key: "new:source-a,source-b",
    instance: 1,
    conclusionId: "11111111-1111-4111-8111-111111111111",
    sourceIds: ["source-a", "source-b"],
    ...overrides
  });
}

function revisionEditor(overrides = {}) {
  return createRevisionEditor({
    key: "revision:11111111-1111-4111-8111-111111111111:2",
    instance: 2,
    conclusionId: "11111111-1111-4111-8111-111111111111",
    version: 2,
    text: "原有判断",
    sourceIds: ["source-b", "source-a"],
    ...overrides
  });
}

function idFactory(prefix = "revision") {
  let next = 0;
  const makeId = () => prefix + "-" + (++next);
  makeId.count = () => next;
  return makeId;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

function harness(editor, overrides = {}) {
  let current = editor;
  const calls = {
    setEditor: [],
    status: [],
    saveDisabled: [],
    errors: [],
    conflicts: [],
    saved: [],
    requests: [],
    refreshes: 0
  };
  const view = {
    showStatus(message) { calls.status.push(message); },
    setSaveDisabled(disabled) { calls.saveDisabled.push(disabled); },
    showError(message) { calls.errors.push(message); },
    showConflict(message, conclusionId) { calls.conflicts.push({ message, conclusionId }); }
  };
  const options = {
    editor,
    getEditor: () => current,
    setEditor: next => { current = next; calls.setEditor.push(next); },
    isMounted: () => true,
    saveRevision: async request => {
      calls.requests.push(request);
      return { version: { conclusionId: request.conclusionId, version: request.baseVersion + 1, revisionId: request.revisionId } };
    },
    refreshConclusions: async () => { calls.refreshes += 1; return true; },
    makeId: idFactory(),
    view,
    onSaved: (saved, refreshed) => { calls.saved.push({ saved, refreshed }); },
    ...overrides
  };
  return {
    calls,
    options,
    view,
    getEditor: () => current,
    setEditor: next => { current = next; },
    run: () => saveConclusion(options)
  };
}

test("R61 新结论与修订编辑器只含普通状态，首版标识和基础版本正确", () => {
  const created = newEditor({ sourceIds: ["source-a", "source-b", "source-a"] });
  assert.deepEqual(created.sourceIds, ["source-a", "source-b"]);
  assert.equal(created.baseVersion, 0);
  assert.equal(created.revisionId, created.conclusionId);
  assert.equal(created.text, "");
  assert.equal(created.saving, false);
  assert.equal(created.attempt, 0);
  assert.equal(created.failedSignature, null);

  const revision = revisionEditor();
  assert.equal(revision.baseVersion, 2);
  assert.equal(revision.revisionId, null);
  assert.equal(revision.text, "原有判断");
  assert.deepEqual(revision.sourceIds, ["source-b", "source-a"]);
  assert.equal(revision.saving, false);
});

test("R61 编辑规则不修改输入状态，来源选择保持已有顺序并追加新依据", () => {
  const editor = revisionEditor({ sourceIds: ["source-b", "source-a"] });
  const edited = setEditorText(editor, "新判断");
  assert.equal(editor.text, "原有判断");
  assert.equal(edited.text, "新判断");

  const removed = removeEditorSource(edited, "source-b");
  assert.deepEqual(edited.sourceIds, ["source-b", "source-a"]);
  assert.deepEqual(removed.sourceIds, ["source-a"]);
  assert.equal(removeEditorSource(editor, "missing"), editor);

  const selected = selectEditorSources(removed, ["source-c", "source-a"], ["source-b", "source-c", "source-a"]);
  assert.deepEqual(selected.sourceIds, ["source-a", "source-c"]);
  assert.deepEqual(removed.sourceIds, ["source-a"]);
});

test("R61 保存准备拒绝空正文与空依据，不生成请求", () => {
  assert.deepEqual(prepareEditorSave(newEditor(), { nextRevisionId: "unused" }), { error: SAVE_MESSAGES.emptyText });
  assert.deepEqual(
    prepareEditorSave(setEditorText(newEditor({ sourceIds: [] }), "只有判断"), { nextRevisionId: "unused" }),
    { error: SAVE_MESSAGES.emptySources }
  );
});

test("R61 保存准备冻结正文、按顺序复制来源并保持首版与修订标识", () => {
  const sources = ["source-b", "source-a"];
  const editor = setEditorText(newEditor({ sourceIds: sources }), "第一行\r\n第二行");
  const prepared = prepareEditorSave(editor, { nextRevisionId: "unused" });
  assert.equal(prepared.error, undefined);
  assert.equal(prepared.request.text, "第一行\n第二行");
  assert.deepEqual(prepared.request.sourceIds, ["source-b", "source-a"]);
  assert.equal(prepared.request.conclusionId, editor.conclusionId);
  assert.equal(prepared.request.revisionId, editor.conclusionId);
  assert.equal(prepared.request.baseVersion, 0);
  assert.equal(prepared.editor.saving, true);
  assert.equal(prepared.editor.attempt, 1);
  assert.ok(Object.isFrozen(prepared.request));
  assert.ok(Object.isFrozen(prepared.request.sourceIds));
  assert.ok(Object.isFrozen(prepared.snapshot));

  sources.push("source-c");
  assert.deepEqual(prepared.request.sourceIds, ["source-b", "source-a"]);
  assert.throws(() => { prepared.request.text = "被改写"; }, TypeError);
  assert.throws(() => { prepared.request.sourceIds.push("source-c"); }, TypeError);

  const revision = prepareEditorSave(revisionEditor(), { nextRevisionId: "revision-1" });
  assert.equal(revision.request.revisionId, "revision-1");
  assert.equal(revision.request.baseVersion, 2);
});

test("R61 失败重试保留失败标识，修改正文或来源顺序后生成新修订标识；首版仍用结论标识", () => {
  const revision = revisionEditor();
  const first = prepareEditorSave(revision, { nextRevisionId: "revision-1" });
  assert.equal(first.request.revisionId, "revision-1");
  const failed = landSaveFailure(first.editor, first.snapshot, new Error("网络中断"));
  assert.equal(failed.status, "failed");
  assert.equal(failed.editor.saving, false);
  assert.equal(failed.editor.failedSignature, first.snapshot.signature);
  assert.equal(failed.editor.text, "原有判断");

  const sameText = prepareEditorSave(failed.editor, { nextRevisionId: "unused-2" });
  assert.equal(sameText.request.revisionId, "revision-1");

  const edited = prepareEditorSave(setEditorText(failed.editor, "修改后的判断"), { nextRevisionId: "revision-2" });
  assert.equal(edited.request.revisionId, "revision-2");

  const reordered = prepareEditorSave({
    ...failed.editor,
    sourceIds: ["source-a", "source-b"]
  }, { nextRevisionId: "revision-3" });
  assert.equal(reordered.request.revisionId, "revision-3");

  const created = setEditorText(newEditor(), "首次尝试");
  const firstAttempt = prepareEditorSave(created, { nextRevisionId: "unused" });
  const createdFailed = landSaveFailure(firstAttempt.editor, firstAttempt.snapshot, new Error("首次失败"));
  const createdRetry = prepareEditorSave(setEditorText(createdFailed.editor, "修改后再试"), { nextRevisionId: "revision-9" });
  assert.equal(createdRetry.request.revisionId, created.conclusionId);
  assert.equal(createdRetry.request.baseVersion, 0);
});

test("R61 响应落地区分成功、保存中继续编辑、无效结果、冲突与迟到尝试", () => {
  assert.equal(isValidSavedVersion(null), false);
  assert.equal(isValidSavedVersion({ version: 1 }), false);
  assert.equal(isValidSavedVersion({ conclusionId: "c", version: 1.5 }), false);
  assert.equal(isValidSavedVersion({ conclusionId: "c", version: 1 }), true);

  const editor = setEditorText(newEditor(), "原判断");
  const prepared = prepareEditorSave(editor, { nextRevisionId: "unused" });
  const saved = { conclusionId: editor.conclusionId, version: 1, revisionId: editor.conclusionId };

  const unchanged = landSaveResponse(prepared.editor, prepared.snapshot, saved, { nextRevisionId: "unused" });
  assert.equal(unchanged.status, "saved");
  assert.equal(unchanged.editor.saving, false);

  const edited = removeEditorSource(setEditorText(prepared.editor, "保存中继续写的判断"), "source-b");
  const changed = landSaveResponse(edited, prepared.snapshot, saved, { nextRevisionId: "next-1" });
  assert.equal(changed.status, "changed");
  assert.equal(changed.editor.saving, false);
  assert.equal(changed.editor.baseVersion, 1);
  assert.equal(changed.editor.revisionId, "next-1");
  assert.equal(changed.editor.failedSignature, null);
  assert.equal(changed.editor.text, "保存中继续写的判断");
  assert.deepEqual(changed.editor.sourceIds, ["source-a"]);

  const second = prepareEditorSave(changed.editor, { nextRevisionId: "unused-2" });
  assert.equal(second.request.baseVersion, 1);
  assert.equal(second.request.revisionId, "next-1");
  assert.equal(second.request.text, "保存中继续写的判断");
  assert.deepEqual(second.request.sourceIds, ["source-a"]);
  assert.equal(second.editor.attempt, 2);

  const invalid = landSaveResponse(prepared.editor, prepared.snapshot, { version: 1 }, { nextRevisionId: "unused" });
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.failure.kind, "error");
  assert.equal(invalid.failure.message, SAVE_MESSAGES.invalidResult);
  assert.equal(invalid.editor.saving, false);
  assert.equal(invalid.editor.failedSignature, prepared.snapshot.signature);

  const conflictError = Object.assign(new Error("已有更新"), { status: 409 });
  const conflict = landSaveFailure(prepared.editor, prepared.snapshot, conflictError);
  assert.equal(conflict.status, "failed");
  assert.equal(conflict.failure.kind, "conflict");
  assert.equal(conflict.failure.message, SAVE_MESSAGES.conflict);
  assert.equal(conflict.editor.saving, false);
  assert.equal(conflict.editor.failedSignature, prepared.snapshot.signature);
  assert.equal(conflict.editor.text, "原判断");

  const fallback = landSaveFailure(prepared.editor, prepared.snapshot, new Error(""));
  assert.equal(fallback.failure.kind, "error");
  assert.equal(fallback.failure.message, SAVE_MESSAGES.genericFailure);

  assert.deepEqual(landSaveResponse({ ...prepared.editor, attempt: 9 }, prepared.snapshot, saved, { nextRevisionId: "unused" }), { status: "stale" });
  assert.deepEqual(landSaveFailure({ ...prepared.editor, attempt: 9 }, prepared.snapshot, new Error("迟到")), { status: "stale" });
});

test("R61 保存流程通过注入能力完成请求、刷新与完成回调，不依赖浏览器或网络", async () => {
  const editor = setEditorText(newEditor(), "第一版判断");
  const h = harness(editor);
  await h.run();
  assert.equal(h.calls.requests.length, 1);
  const request = h.calls.requests[0];
  assert.equal(request.conclusionId, editor.conclusionId);
  assert.equal(request.revisionId, editor.conclusionId);
  assert.equal(request.baseVersion, 0);
  assert.equal(request.text, "第一版判断");
  assert.deepEqual(request.sourceIds, ["source-a", "source-b"]);
  assert.equal(h.calls.refreshes, 1);
  assert.equal(h.calls.saved.length, 1);
  assert.equal(h.calls.saved[0].refreshed, true);
  assert.deepEqual(h.calls.status, [SAVE_MESSAGES.saving]);
  assert.deepEqual(h.calls.saveDisabled, [true]);
  assert.deepEqual(h.calls.errors, []);
  assert.deepEqual(h.calls.conflicts, []);
  assert.equal(h.calls.setEditor[0].saving, true);
});

test("R61 保存流程校验失败只更新状态，不调用服务", async () => {
  const h = harness(newEditor());
  await h.run();
  assert.equal(h.calls.requests.length, 0);
  assert.equal(h.calls.refreshes, 0);
  assert.equal(h.calls.saved.length, 0);
  assert.deepEqual(h.calls.status, [SAVE_MESSAGES.emptyText]);
  assert.equal(h.getEditor().attempt, 0);
});

test("R61 保存中继续编辑时保留修改并进入下一版本，可再次保存为第二版", async () => {
  const editor = setEditorText(newEditor(), "第一版判断");
  const gate = deferred();
  let current = editor;
  const calls = { requests: [], status: [], saveDisabled: [], saved: [], errors: [] };
  let nextId = 0;
  const options = {
    editor,
    getEditor: () => current,
    setEditor: next => { current = next; },
    isMounted: () => true,
    saveRevision: request => {
      calls.requests.push(request);
      if (calls.requests.length === 1) return gate.promise;
      return Promise.resolve({ version: { conclusionId: request.conclusionId, version: 2, revisionId: request.revisionId } });
    },
    refreshConclusions: async () => true,
    makeId: () => "generated-" + (++nextId),
    view: {
      showStatus: message => calls.status.push(message),
      setSaveDisabled: disabled => calls.saveDisabled.push(disabled),
      showError: message => calls.errors.push(message),
      showConflict: (message, conclusionId) => calls.errors.push([message, conclusionId])
    },
    onSaved: (saved, refreshed) => calls.saved.push({ saved, refreshed })
  };

  const firstRun = saveConclusion(options);
  await flush();
  assert.equal(calls.requests.length, 1);
  current = removeEditorSource(setEditorText(current, "保存中继续写的判断"), "source-b");
  gate.resolve({ version: { conclusionId: editor.conclusionId, version: 1, revisionId: editor.conclusionId } });
  await firstRun;

  assert.equal(calls.saved.length, 0);
  assert.equal(current.baseVersion, 1);
  assert.equal(current.revisionId, "generated-2");
  assert.equal(current.text, "保存中继续写的判断");
  assert.deepEqual(current.sourceIds, ["source-a"]);
  assert.equal(current.saving, false);
  assert.deepEqual(calls.status, [SAVE_MESSAGES.saving, savedWithPendingMessage(1)]);
  assert.deepEqual(calls.saveDisabled, [true, false]);

  await saveConclusion({ ...options, editor: current });
  assert.equal(calls.requests.length, 2);
  assert.equal(calls.requests[1].baseVersion, 1);
  assert.equal(calls.requests[1].revisionId, "generated-2");
  assert.equal(calls.requests[1].text, "保存中继续写的判断");
  assert.deepEqual(calls.requests[1].sourceIds, ["source-a"]);
  assert.equal(calls.saved.length, 1);
  assert.equal(calls.saved[0].saved.version, 2);
});

test("R61 保存失败后按原内容重试保留修订标识，修改内容后换用新标识；冲突保留输入", async () => {
  const editor = revisionEditor();
  let current = editor;
  const requests = [];
  const errors = [];
  const conflicts = [];
  let nextId = 0;
  const options = {
    editor,
    getEditor: () => current,
    setEditor: next => { current = next; },
    isMounted: () => true,
    saveRevision: async request => {
      requests.push(request);
      if (requests.length === 1) throw Object.assign(new Error("已有更新"), { status: 409 });
      if (requests.length === 2) throw new Error("暂时断开");
      return { version: { conclusionId: request.conclusionId, version: 3, revisionId: request.revisionId } };
    },
    refreshConclusions: async () => true,
    makeId: () => "rev-" + (++nextId),
    view: {
      showStatus() {},
      setSaveDisabled() {},
      showError: message => errors.push(message),
      showConflict: (message, conclusionId) => conflicts.push({ message, conclusionId })
    },
    onSaved() {}
  };

  await saveConclusion(options);
  assert.equal(requests[0].revisionId, "rev-1");
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].message, SAVE_MESSAGES.conflict);
  assert.equal(conflicts[0].conclusionId, editor.conclusionId);
  assert.equal(current.text, "原有判断");
  assert.equal(current.failedSignature, JSON.stringify({ text: "原有判断", sourceIds: ["source-b", "source-a"] }));

  current = setEditorText(current, "修订后的判断");
  await saveConclusion({ ...options, editor: current });
  assert.equal(requests[1].revisionId, "rev-2");
  assert.equal(errors.length, 1);

  await saveConclusion({ ...options, editor: current });
  assert.equal(requests[2].revisionId, "rev-2");
  assert.equal(requests[2].baseVersion, 2);

  current = setEditorText(current, "再次修改的判断");
  await saveConclusion({ ...options, editor: current });
  assert.equal(requests[3].revisionId, "rev-5");
});

test("R61 迟到响应不影响另一编辑器，保存中校验失败与刷新失败仍按原规则落地", async () => {
  const editorA = setEditorText(newEditor(), "A 的判断");
  const editorB = createNewEditor({
    key: "new:source-c",
    instance: 2,
    conclusionId: "22222222-2222-4222-8222-222222222222",
    sourceIds: ["source-c"]
  });
  let current = editorA;
  const gate = deferred();
  const calls = { status: [], saveDisabled: [], saved: [], refreshes: 0, errors: [], conflicts: [] };
  const options = {
    editor: editorA,
    getEditor: () => current,
    setEditor: next => { current = next; },
    isMounted: instance => instance === current?.instance,
    saveRevision: () => gate.promise,
    refreshConclusions: async () => { calls.refreshes += 1; return true; },
    makeId: () => "late",
    view: {
      showStatus: message => calls.status.push(message),
      setSaveDisabled: disabled => calls.saveDisabled.push(disabled),
      showError: message => calls.errors.push(message),
      showConflict: (message, conclusionId) => calls.conflicts.push([message, conclusionId])
    },
    onSaved: (saved, refreshed) => calls.saved.push([saved, refreshed])
  };

  const pending = saveConclusion(options);
  await flush();
  current = editorB;
  gate.resolve({ version: { conclusionId: editorA.conclusionId, version: 1, revisionId: editorA.conclusionId } });
  await pending;
  assert.equal(current, editorB);
  assert.equal(calls.refreshes, 1);
  assert.equal(calls.saved.length, 0);
  assert.deepEqual(calls.status, [SAVE_MESSAGES.saving]);
  assert.deepEqual(calls.saveDisabled, [true]);
  assert.deepEqual(calls.errors, []);

  const failedGate = deferred();
  let failedCurrent = editorA;
  const failedCalls = { status: [], saveDisabled: [], errors: [], refreshes: 0, saved: [] };
  const failedOptions = {
    editor: editorA,
    getEditor: () => failedCurrent,
    setEditor: next => { failedCurrent = next; },
    isMounted: instance => instance === failedCurrent?.instance,
    saveRevision: () => failedGate.promise,
    refreshConclusions: async () => { failedCalls.refreshes += 1; return true; },
    makeId: () => "late",
    view: {
      showStatus: message => failedCalls.status.push(message),
      setSaveDisabled: disabled => failedCalls.saveDisabled.push(disabled),
      showError: message => failedCalls.errors.push(message),
      showConflict: (message, conclusionId) => failedCalls.errors.push([message, conclusionId])
    },
    onSaved: () => failedCalls.saved.push(true)
  };
  const failedPending = saveConclusion(failedOptions);
  await flush();
  failedCurrent = editorB;
  failedGate.reject(new Error("迟到失败"));
  await failedPending;
  assert.equal(failedCurrent, editorB);
  assert.equal(failedCalls.refreshes, 0);
  assert.deepEqual(failedCalls.errors, []);
  assert.deepEqual(failedCalls.status, [SAVE_MESSAGES.saving]);

  const malformedGate = deferred();
  let malformedCurrent = setEditorText(newEditor({ instance: 3 }), "校验失败仍保留");
  const malformedCalls = { status: [], saveDisabled: [], errors: [], saved: [], refreshes: 0 };
  const malformedOptions = {
    editor: malformedCurrent,
    getEditor: () => malformedCurrent,
    setEditor: next => { malformedCurrent = next; },
    isMounted: () => true,
    saveRevision: () => malformedGate.promise,
    refreshConclusions: async () => { malformedCalls.refreshes += 1; return true; },
    makeId: () => "unused",
    view: {
      showStatus: message => malformedCalls.status.push(message),
      setSaveDisabled: disabled => malformedCalls.saveDisabled.push(disabled),
      showError: message => malformedCalls.errors.push(message),
      showConflict: () => {}
    },
    onSaved: () => malformedCalls.saved.push(true)
  };
  const malformedPending = saveConclusion(malformedOptions);
  await flush();
  malformedGate.resolve({ version: { version: 1 } });
  await malformedPending;
  assert.equal(malformedCurrent.saving, false);
  assert.equal(malformedCurrent.text, "校验失败仍保留");
  assert.equal(malformedCurrent.revisionId, malformedCurrent.conclusionId);
  assert.deepEqual(malformedCalls.errors, [SAVE_MESSAGES.invalidResult]);
  assert.deepEqual(malformedCalls.saveDisabled, [true, false]);
  assert.equal(malformedCalls.refreshes, 0);

  let refreshFailed = false;
  const refreshEditor = setEditorText(newEditor({ instance: 4 }), "刷新失败仍完成");
  let refreshCurrent = refreshEditor;
  const refreshCalls = { saved: [] };
  await saveConclusion({
    editor: refreshEditor,
    getEditor: () => refreshCurrent,
    setEditor: next => { refreshCurrent = next; },
    isMounted: () => true,
    saveRevision: async request => ({ version: { conclusionId: request.conclusionId, version: 1, revisionId: request.revisionId } }),
    refreshConclusions: async () => { refreshFailed = true; return false; },
    makeId: () => "unused",
    view: { showStatus() {}, setSaveDisabled() {}, showError() {}, showConflict() {} },
    onSaved: (saved, refreshed) => refreshCalls.saved.push({ saved, refreshed })
  });
  assert.equal(refreshFailed, true);
  assert.equal(refreshCalls.saved.length, 1);
  assert.equal(refreshCalls.saved[0].refreshed, false);
});
