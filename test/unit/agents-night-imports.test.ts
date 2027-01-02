import "../env.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// The Follow-up agent's night writes drafts and never sends. Proved from the import graph: nothing it can reach, by a
// static import, a re-export or a dynamic import(), is a file that can send an email, a text or a push.

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../../src");

/** Every file of ours that `file` loads at run time (type-only imports are erased). Anything it can't follow throws. */
function runtimeImports(file: string): string[] {
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const add = (spec: string) => {
    if (!spec.startsWith(".")) return;
    const path = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
    assert.ok(existsSync(path), `${relative(SRC, file)} imports ${spec}, which this test can't find`);
    out.push(path);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly && ts.isStringLiteral(n.moduleSpecifier)) add(n.moduleSpecifier.text);
    if (ts.isExportDeclaration(n) && !n.isTypeOnly && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) add(n.moduleSpecifier.text);
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText(src) === "require")) {
      const arg = n.arguments[0];
      assert.ok(arg && ts.isStringLiteral(arg), `${relative(SRC, file)} has a dynamic import this test can't read`);
      add(arg.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

/** Each reachable file, with the path that leads to it. */
function reach(entry: string): Map<string, string[]> {
  const start = join(SRC, entry);
  const seen = new Map<string, string[]>([[start, [entry]]]);
  const queue = [start];
  while (queue.length) {
    const file = queue.shift()!;
    for (const next of runtimeImports(file)) {
      if (seen.has(next)) continue;
      seen.set(next, [...seen.get(file)!, relative(SRC, next)]);
      queue.push(next);
    }
  }
  return seen;
}

/** Code that sends, wherever it lives and whatever the file is called. */
const SENDS = /\b(sendEmail|sendSms|sendToDevMail|deliverMessage|deliverParentAlert|dispatchDueMessages|dispatchPush|resendBase|twilioBase|devMailUrl)\b|api\.resend\.com|api\.twilio\.com|web-push|nodemailer/;
const codeOf = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

const NIGHT = ["lib/agents/followUpStart.ts", "lib/agents/followUpNight.ts"];

test("nothing the night's code can reach sends an email, a text or a push", () => {
  for (const entry of NIGHT) {
    const files = reach(entry);
    assert.ok(files.size > 15, `the graph looks too small to trust (${files.size})`);
    for (const [file, path] of files) {
      const name = relative(SRC, file);
      assert.ok(!/^routes\//.test(name), `the night reaches a route: ${path.join(" -> ")}`);
      // env.ts only names the addresses; it holds no code that uses them.
      if (name === "env.ts") continue;
      assert.ok(!SENDS.test(codeOf(file)), `the night reaches code that sends: ${path.join(" -> ")}`);
    }
    assert.ok(!files.has(join(SRC, "lib/email.ts")));
    assert.ok(!files.has(join(SRC, "lib/agents/followUpSend.ts")));
  }
});

test("the check itself works: the approve code does reach the email file", () => {
  const files = reach("lib/agents/followUpSend.ts");
  assert.ok(files.has(join(SRC, "lib/email.ts")));
  assert.ok([...files.keys()].some((f) => SENDS.test(codeOf(f))));
});

test("the night writes agent tables only, never a message, an alert or a notification", () => {
  for (const name of ["store", "followUpFacts", "followUpRules", "followUpWriter", "followUpNight", "followUpStart"]) {
    const code = codeOf(join(SRC, `lib/agents/${name}.ts`));
    for (const m of code.matchAll(/\.from\("(\w+)"\)\s*\.(insert|update|upsert|delete)\(/g)) {
      assert.match(m[1]!, /^agent_(runs|drafts)$/, `${name}.ts writes ${m[1]}`);
    }
    for (const m of code.matchAll(/\.rpc\("(\w+)"/g)) {
      assert.ok(["acquire_job_lease", "release_job_lease", "agent_draft_put", "student_last_progress"].includes(m[1]!), `${name}.ts calls ${m[1]}`);
    }
  }
});
