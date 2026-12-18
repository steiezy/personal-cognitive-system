export function issue(rule, file, detail, action, extra = {}) {
  return { rule, file, detail, action, ...extra };
}

export function formatIssue(item) {
  const architecture = item.architecture ? ` [${item.architecture}]` : "";
  return `[${item.rule}]${architecture} ${item.file}: ${item.detail}\n  推荐入口: ${item.action}`;
}

export class QualityError extends Error {
  constructor(issues) {
    const list = (Array.isArray(issues) ? issues : [issues]).filter(Boolean);
    super(list.map(formatIssue).join("\n"));
    this.name = "QualityError";
    this.issues = list;
  }
}
