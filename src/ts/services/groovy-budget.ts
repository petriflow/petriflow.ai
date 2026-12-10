/** Characters of Groovy source one request may send to the compiler, shared across all its documents. */
export class GroovyBudget {
  used = 0;

  constructor(readonly maxChars: number) {}

  /** Adds `chars` to the budget; returns false, without adding, when that would exceed the limit. */
  tryConsume(chars: number): boolean {
    if (this.used + chars > this.maxChars) return false;
    this.used += chars;
    return true;
  }

  get remaining(): number {
    return this.maxChars - this.used;
  }
}
