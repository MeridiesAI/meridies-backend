// Is this pull request safe to merge? Several people, each with their own Claude, merge into main, and main deploys.
//   npm run merge-check -- 85    check PR 85 of this repo by hand
//   --migrations                 only the migration numbers of what's checked out (meridies-match runs this on every PR)
//   --hook                       Claude Code runs this before every shell command (.claude/settings.json); it stops
//                                a merge that fails the check, and any push straight to main
// Blocks: PR not built on the latest main, checks not green, bad migration numbers.
// Only warns: another recent open PR that touches the same files.
//
// The same file is in meridies-match, meridies-app, meridies-backend, meridies-landing and meridies-demo, because one
// session often works across them. Its tests are in meridies-match (lib/merge-check.test.ts): change it there, then copy it.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The checks each repo must have green (the job names in its workflows). Any other check that ran must not be red.
// docsSkip: its workflow doesn't run when only docs change.
const REPOS = {
  "meridies-match": { checks: ["types", "lint", "tests", "build", "migrations"] },
  "meridies-landing": { checks: ["types", "lint", "tests", "build"] },
  "meridies-app": { checks: ["Typecheck, lint, build, E2E + a11y (signed out)"], docsSkip: true },
  "meridies-demo": { checks: ["Typecheck, lint, checks", "Cloudflare Pages"], docsSkip: true }, // only Cloudflare builds it
  "meridies-backend": {
    checks: ["Typecheck, build, unit tests, workflow lint", "Migrations + RLS persona suite (local Supabase)"],
    docsSkip: true,
  },
};
const MIGRATIONS = "supabase/migrations";
const RECENT_DAYS = 30; // older open PRs are left out of the overlap warning

const run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
const git = (...args) => run("git", args);
const lines = (text) => text.split("\n").filter(Boolean);

// ---- Migration numbers. People number them by hand, so two branches can pick the same one, or one that sorts before
// what the live database already has: either way `supabase db push` stops, after the code has already deployed.

const version = (path) => path.split("/").pop().split("_")[0];

/** What's wrong with a branch's migrations, given the files already on main. Empty means fine. */
export function migrationProblems(onMain, changes) {
  const taken = new Map(onMain.map((p) => [version(p), p]));
  const newest = [...taken.keys()].sort().at(-1) ?? "";
  const seen = new Map();
  const problems = [];
  for (const { status, path } of changes) {
    const v = version(path);
    if (status !== "A") {
      problems.push(`${path} is already on main, so it can't be edited, renamed or deleted. Add a new migration instead.`);
    } else if (taken.has(v)) {
      problems.push(`${path} has the same number as ${taken.get(v)}. Rename it to a number after ${newest}.`);
    } else if (seen.has(v)) {
      problems.push(`${path} has the same number as ${seen.get(v)}. Give one of them a later number.`);
    } else if (v < newest) {
      problems.push(`${path} is numbered before main's newest (${newest}). Rename it to a later number.`);
    }
    seen.set(v, path);
  }
  return problems;
}

/** New migrations in two open branches that share a number. */
export const sharedNumbers = (a, b) => a.map(version).filter((v) => b.map(version).includes(v));

function migrationChanges(ref) {
  return lines(git("diff", "--no-renames", "--name-status", `origin/main...${ref}`, "--", `${MIGRATIONS}/*.sql`)).map((l) => {
    const [status, path] = l.split("\t");
    return { status, path };
  });
}
const checkMigrations = (ref) =>
  migrationProblems(
    lines(git("ls-tree", "--name-only", "origin/main", `${MIGRATIONS}/`)).filter((p) => p.endsWith(".sql")),
    migrationChanges(ref),
  );

// ---- GitHub's checks.

/** What's not green. `rollup` is gh's statusCheckRollup; a re-run leaves the older result in it, so the newest counts. */
export function checkProblems(rollup, required, mayBeMissing = false) {
  const latest = new Map();
  for (const c of [...rollup].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))) {
    latest.set(c.name ?? c.context, c.conclusion || c.state || "PENDING");
  }
  const problems = [];
  for (const name of required) {
    if (!latest.has(name)) {
      if (!mayBeMissing) problems.push(`The "${name}" check has not run.`);
    } else if (latest.get(name) === "SKIPPED") {
      problems.push(`The "${name}" check was skipped, so it hasn't been tested.`);
    }
  }
  for (const [name, result] of latest) {
    if (["PENDING", "EXPECTED"].includes(result)) problems.push(`The "${name}" check is still running.`);
    else if (!["SUCCESS", "SKIPPED", "NEUTRAL"].includes(result)) problems.push(`The "${name}" check failed.`);
  }
  return problems;
}

// ---- The whole check, run inside a clone of the repo.

/** Files that would conflict if the two were merged. */
function conflicts(a, b) {
  const r = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", a, b], { encoding: "utf8" });
  if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr || "git merge-tree failed (it needs git 2.38 or later)");
  return r.status === 1 ? lines(r.stdout).slice(1) : [];
}

const repoName = (text) => text.replace(/\.git$/, "").split(/[/:]/).pop().toLowerCase();
function repoHere() {
  try {
    return repoName(git("remote", "get-url", "origin"));
  } catch {
    return ""; // not a git folder
  }
}

function checkPr(number, { checks, docsSkip }) {
  const problems = [];
  const notes = [];
  const pr = JSON.parse(run("gh", ["pr", "view", number, "--json", "number,state,isDraft,baseRefName,headRefOid,statusCheckRollup"]));
  if (pr.state !== "OPEN") return { problems: [`PR #${pr.number} is ${pr.state.toLowerCase()}, not open.`], notes };
  if (pr.baseRefName !== "main") return { problems, notes }; // not going live

  const since = Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000;
  const others = JSON.parse(run("gh", ["pr", "list", "--limit", "50", "--json", "number,title,author,baseRefName,updatedAt"]))
    .filter((o) => o.number !== pr.number && o.baseRefName === "main" && Date.parse(o.updatedAt) > since);
  const ref = (n) => `refs/merge-check/${n}`;
  git("fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main",
    ...[pr, ...others].map((p) => `+refs/pull/${p.number}/head:${ref(p.number)}`));
  const head = pr.headRefOid;
  const files = (r) => lines(git("diff", "--name-only", `origin/main...${r}`));
  const mine = files(head);

  if (pr.isDraft) problems.push("It is still a draft.");
  const behind = Number(git("rev-list", "--count", `${head}..origin/main`));
  if (behind) {
    const clash = conflicts("origin/main", head);
    problems.push(`It is ${behind} commit${behind === 1 ? "" : "s"} behind main. Run "git fetch origin && git merge origin/main" on its branch, push, and wait for the checks.` +
      (clash.length ? ` These files conflict; keep everyone's changes: ${clash.join(", ")}.` : ""));
  }
  const docsOnly = mine.every((f) => f.endsWith(".md") || f.startsWith("docs/"));
  problems.push(...checkProblems(pr.statusCheckRollup, checks, docsSkip && docsOnly));
  problems.push(...checkMigrations(head));

  const added = (r) => migrationChanges(r).filter((c) => c.status === "A").map((c) => c.path);
  for (const o of others) {
    const shared = files(ref(o.number)).filter((f) => mine.includes(f));
    const numbers = sharedNumbers(added(head), added(ref(o.number)));
    if (!shared.length && !numbers.length) continue;
    const clash = conflicts(head, ref(o.number)).filter((f) => mine.includes(f));
    notes.push(`#${o.number} by ${o.author.login} ("${o.title}") also changes: ${shared.join(", ") || "no shared files"}.` +
      (clash.length ? ` Will conflict in: ${clash.join(", ")}.` : "") +
      (numbers.length ? ` Same migration number: ${numbers.join(", ")}.` : ""));
  }
  return { problems, notes };
}

function report({ problems, notes }, repo, number) {
  return [
    `${repo} PR #${number}: ${problems.length ? "do not merge yet." : "safe to merge."}`,
    ...problems.map((p) => `  - ${p}`),
    ...(notes.length ? ["Heads-up, other open work overlaps (tell the user before merging):", ...notes.map((n) => `  - ${n}`)] : []),
  ].join("\n");
}

// ---- The Claude Code hook.

/**
 * The merges and pushes in a shell command, each with the folder it runs in. Text inside quotes and heredocs (commit
 * messages, searches) is not a command.
 * shortcut: reads the command as text, so a merge hidden inside a script gets past; GitHub's own branch rules are the real lock
 */
export function findActions(command, cwd) {
  const text = command
    .replace(/\\\n/g, " ")
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, "$3")
    .replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, a, b) => (/^[\w@%+=:,./~$-]*$/.test(a ?? b) ? (a ?? b) : "_"));
  const actions = [];
  let dir = cwd;
  const go = (to) => resolve(dir, to.replace(/^(~|\$HOME)(?=\/|$)/, homedir()));
  for (const part of text.split(/[;&|\n()]+/)) {
    const words = part.trim().split(/\s+/);
    while (/^(\w+=.*|do|then|else|time|command|env|sudo|!|\{)$/.test(words[0] ?? "")) words.shift();
    const [cmd, ...rest] = words;
    if (cmd === "cd" && rest[0]) dir = go(rest[0]);
    if (cmd === "git") {
      const at = rest[0] === "-C" ? go(rest.splice(0, 2)[1]) : dir;
      if (rest[0] === "push") {
        const targets = rest.slice(1).filter((w) => !w.startsWith("-") && !/^\d?>/.test(w));
        actions.push({
          kind: "push",
          dir: at,
          toMain: targets.slice(1).some((t) => /^\+?(.*:)?(refs\/heads\/)?main$/.test(t)),
          bare: targets.length < 2 || targets.slice(1).includes("HEAD"), // goes to the current branch
        });
      }
    }
    if (cmd !== "gh") continue;
    if (rest[0] === "pr" && rest[1] === "merge") {
      const url = rest.find((w) => /\/pull\/\d+/.test(w));
      const flag = rest.findIndex((w) => /^(-R|--repo)(=|$)/.test(w));
      const repo = url ? url.split("/pull/")[0] : flag < 0 ? "" : rest[flag].split("=")[1] || rest[flag + 1] || "";
      const number = url ? url.match(/\/pull\/(\d+)/)[1] : rest.slice(2).find((w) => /^#?\d+$/.test(w))?.replace("#", "");
      actions.push({ kind: "merge", dir, repo: repo && repoName(repo), number });
    }
    const api = rest[0] === "api" && rest.join(" ").match(/repos\/[^/\s]+\/([^/\s]+)\/pulls\/(\d+)\/merge\b/);
    if (api) actions.push({ kind: "merge", dir, repo: repoName(api[1]), number: api[2] });
  }
  return actions;
}

const block = (text) => {
  console.error(text);
  process.exit(2); // Claude Code: 2 stops the command and shows Claude this text
};

function hook() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const notes = [];
  for (const action of findActions(input.tool_input?.command ?? "", input.cwd ?? process.cwd())) {
    try {
      process.chdir(action.dir);
    } catch {
      if (action.kind === "push" || (action.repo && !REPOS[action.repo])) continue;
      block(`Can't tell which repo this merge is for (no folder ${action.dir}). Run it from the repo's folder.`);
    }
    const here = repoHere();
    if (action.kind === "push") {
      if (REPOS[here] && (action.toMain || (action.bare && git("branch", "--show-current") === "main"))) {
        block("Don't push straight to main: it deploys with no checks. Push a branch and open a pull request.");
      }
      continue;
    }
    const repo = action.repo || here;
    if (!REPOS[repo]) continue; // not one of ours
    if (repo !== here) block(`This merges in ${repo}, but the command runs in ${here || "another folder"}. cd into a clone of ${repo} first, so it can be checked.`);
    if (!action.number) block('Name the pull request by number, like "gh pr merge 85", so it can be checked first.');
    const result = checkPr(action.number, REPOS[repo]);
    const text = report(result, repo, action.number);
    if (result.problems.length) block(text);
    if (result.notes.length) notes.push(text);
  }
  if (notes.length) {
    const text = notes.join("\n");
    console.log(JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } }));
  }
}

function main(arg) {
  if (arg === "--hook") return hook();
  if (arg === "--migrations") {
    const problems = checkMigrations("HEAD");
    console.log(problems.length ? problems.join("\n") : "Migration numbers are fine.");
    process.exitCode = problems.length ? 1 : 0;
    return;
  }
  const repo = repoHere();
  if (!/^\d+$/.test(arg ?? "") || !REPOS[repo]) {
    console.error("Usage: npm run merge-check -- <pull request number>");
    process.exitCode = 1;
    return;
  }
  const result = checkPr(arg, REPOS[repo]);
  console.log(report(result, repo, arg));
  process.exitCode = result.problems.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv[2]);
  } catch (e) {
    // Can't tell whether it's safe (offline, not logged in to gh): stop rather than guess.
    block(`The merge check could not run: ${e.stderr || e.message}`);
  }
}
