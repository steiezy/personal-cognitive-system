function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

// 结论编辑器的 DOM 边界：负责表单、来源列表、选择弹窗和保存状态渲染。
export function createConclusionEditorView({
  host,
  dialog,
  choices,
  describeSource,
  sourceOptions,
  conclusionHref,
  onTextChange,
  onRemoveSource,
  onAddSources,
  onSubmit
}) {
  let mountedInstance = null;
  let sourcesEl = null;
  let saveEl = null;
  let statusEl = null;

  function sourceRow(sourceId, instance) {
    const info = describeSource(sourceId);
    const row = node("div", "editor-source");
    const body = node("div", "editor-source-info");
    body.append(node("p", "source-excerpt", info.excerpt));
    if (info.meta !== null) body.append(node("p", "source-meta", info.meta));
    const remove = node("button", "subtle-button", "移除依据");
    remove.type = "button";
    remove.setAttribute("aria-label", info.removeLabel);
    remove.addEventListener("click", () => onRemoveSource(sourceId, instance));
    row.append(body, remove);
    return row;
  }

  function renderSources(editor) {
    if (!editor || !sourcesEl || mountedInstance !== editor.instance) return;
    if (!editor.sourceIds.length) {
      sourcesEl.replaceChildren(node("p", "editor-empty", "还没有依据，点「添加依据」选择原记录。"));
      return;
    }
    sourcesEl.replaceChildren(...editor.sourceIds.map(sourceId => sourceRow(sourceId, editor.instance)));
  }

  function openSourceDialog(editor) {
    if (!editor) return;
    const checked = new Set(editor.sourceIds);
    choices.replaceChildren(...sourceOptions().map(option => {
      const label = node("label", "source-choice");
      const input = node("input");
      input.type = "checkbox";
      input.checked = checked.has(option.id);
      input.dataset.id = option.id;
      input.setAttribute("aria-label", option.ariaLabel);
      const info = node("span", "source-choice-info");
      info.append(node("span", "source-choice-text", option.text),
        node("small", "source-choice-meta", option.meta));
      label.append(input, info);
      return label;
    }));
    dialog.showModal();
  }

  function mount(editor) {
    if (!editor) return;
    mountedInstance = editor.instance;
    host.classList.remove("empty");
    host.replaceChildren();
    const form = node("form", "conclusion-editor");
    const label = node("label", "", "判断");
    label.htmlFor = "conclusion-judgment";
    const textarea = node("textarea", "conclusion-judgment");
    textarea.id = label.htmlFor;
    textarea.rows = 5;
    textarea.maxLength = 100000;
    textarea.value = editor.text;
    textarea.placeholder = "写下你的判断…";
    textarea.addEventListener("input", () => onTextChange(textarea.value, editor.instance));
    const sourcesSection = node("section", "editor-sources-section");
    sourcesSection.append(node("h2", "conclusion-heading", "依据"));
    const nextSourcesEl = node("div", "editor-sources");
    const add = node("button", "subtle-button editor-add", "添加依据");
    add.type = "button";
    add.addEventListener("click", () => onAddSources(editor.instance));
    const save = node("button", "solid", "保存结论");
    save.type = "submit";
    const status = node("p", "conclusion-status");
    status.setAttribute("role", "alert");
    form.append(label, textarea, sourcesSection, nextSourcesEl, add, save, status);
    form.addEventListener("submit", event => {
      event.preventDefault();
      onSubmit();
    });
    host.append(form);
    sourcesEl = nextSourcesEl;
    saveEl = save;
    statusEl = status;
    renderSources(editor);
  }

  function checkedSourceIds() {
    return [...choices.querySelectorAll("input[type=checkbox]")]
      .filter(input => input.checked)
      .map(input => input.dataset.id);
  }

  function showStatus(message) {
    if (statusEl) statusEl.textContent = message;
  }

  function showError(message) {
    if (statusEl) statusEl.textContent = message;
  }

  function showConflict(message, conclusionId) {
    if (!statusEl) return;
    statusEl.replaceChildren();
    const link = node("a", "", "打开最新版");
    link.href = conclusionHref(conclusionId);
    statusEl.append(document.createTextNode(message), link);
  }

  function setSaveDisabled(disabled) {
    if (saveEl) saveEl.disabled = Boolean(disabled);
  }

  function isMounted(instance) {
    return mountedInstance === instance && Boolean(statusEl?.isConnected);
  }

  return {
    mount,
    renderSources,
    openSourceDialog,
    checkedSourceIds,
    closeSourceDialog: () => dialog.close(),
    showStatus,
    showError,
    showConflict,
    setSaveDisabled,
    isMounted
  };
}
