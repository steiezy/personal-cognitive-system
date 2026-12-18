export class ReleaseError extends Error {
  constructor(rule, detail, action = "") {
    super(detail);
    this.name = "ReleaseError";
    this.rule = rule;
    this.detail = detail;
    this.action = action;
  }

  format() {
    const action = this.action ? `\n  推荐入口: ${this.action}` : "";
    return `[${this.rule}] ${this.detail}${action}`;
  }
}

export function releaseFail(rule, detail, action) {
  throw new ReleaseError(rule, detail, action);
}
