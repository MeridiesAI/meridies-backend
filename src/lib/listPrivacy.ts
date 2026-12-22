/**
 * Keeping a student's sensitive list-form answers where they belong (list builder v2, spec
 * docs/superpowers/specs/2026-12-15-list-builder-v2.md, "Changes after review", must-fix 6).
 *
 * The household income range and the support services a student asked for live in student_list_private_answers
 * (20261222000003): the student and their primary counselor only. Scoring may use them, but they must never reach a
 * learning log row, a model prompt or a written reason. Logs keep only the weights they produced, under parameter
 * names (`net_cost`, `support`), never under these answer names.
 *
 *   assertNoSensitive  before a row is logged or a payload is sent to a model: any key named like a sensitive
 *                      answer, at any depth, refuses the whole thing (SensitiveDataError, code "sensitive_data").
 *                      The message names where and the key path, never the value.
 *   reasonMentionsSensitive  after the model writes a reason: true when the text talks about income or a support
 *                      need, and the reason is dropped. Coarse on purpose: a dropped reason costs one line, a kept one
 *                      could tell a parent or a collaborator something the student told only their counselor.
 *
 * Pure: no I/O.
 */

export const SENSITIVE_KEYS: ReadonlySet<string> = new Set(["incomeBand", "income_band", "supportServices", "support_services"]);

const MAX_DEPTH = 20;

export class SensitiveDataError extends Error {
  readonly code = "sensitive_data";
  constructor(where: string, path: string) {
    super(`Sensitive list answer refused in ${where} (at ${path})`);
    this.name = "SensitiveDataError";
  }
}

/** The dotted path of the first sensitive key anywhere in `value` (objects, arrays, Maps), else null. Cycle-safe. */
export function findSensitive(value: unknown): string | null {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, path: string, depth: number): string | null => {
    if (v === null || typeof v !== "object" || depth > MAX_DEPTH) return null;
    if (seen.has(v)) return null;
    seen.add(v);
    const entries: [string, unknown][] = v instanceof Map ? [...v.entries()].map(([k, x]) => [String(k), x]) : Array.isArray(v) ? v.map((x, i) => [String(i), x]) : Object.entries(v);
    for (const [k, x] of entries) {
      const here = path ? `${path}.${k}` : k;
      if (!Array.isArray(v) && SENSITIVE_KEYS.has(k)) return here;
      const found = walk(x, here, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(value, "", 0);
}

export function assertNoSensitive(value: unknown, where: string): void {
  const path = findSensitive(value);
  if (path) throw new SensitiveDataError(where, path);
}

const SENSITIVE_TEXT =
  /\b(income|salary|household earn\w*|can(?:'|’|no)t afford|low[- ]income|first[- ]gen\w*|disab\w*|mental[- ]health|anxiety|depress\w*|adhd|autis\w*|(?<!(?:physical|occupational|speech|respiratory|recreational|music|art|massage|radiation) )therap\w*|counseling services|learning (?:support|difference)s?|accommodations?)\b/i;

export function reasonMentionsSensitive(text: string): boolean {
  return SENSITIVE_TEXT.test(text);
}
