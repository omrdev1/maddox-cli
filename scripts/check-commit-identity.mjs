#!/usr/bin/env node
// Enforces public-repo GitHub noreply commit identity by rejecting commits
// authored or committed with blocked personal/company emails (hello@grafikui.com).
//
// Usage:
//   node scripts/check-commit-identity.mjs [git-range]
//   node scripts/check-commit-identity.mjs --range <git-range>
//   node scripts/check-commit-identity.mjs --stdin   # reads "<sha>\t<author>\t<committer>\t<subject>" lines

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";

const BLOCKED_EMAILS = new Set(["hello@grafikui.com"]);
const ZERO_SHA = "0000000000000000000000000000000000000000";

function git(args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitExists(ref) {
  if (!ref || ref === ZERO_SHA) return false;
  try {
    git(["cat-file", "-e", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function revParse(ref) {
  try {
    return git(["rev-parse", "--verify", "--quiet", ref]);
  } catch {
    return null;
  }
}

function resolveRange(cliRange, env) {
  if (cliRange) return cliRange;
  if (env.COMMIT_RANGE) return env.COMMIT_RANGE;

  if (env.GITHUB_EVENT_NAME === "pull_request") {
    if (commitExists(env.PR_BASE_SHA) && commitExists(env.PR_HEAD_SHA)) {
      return `${env.PR_BASE_SHA}..${env.PR_HEAD_SHA}`;
    }
    if (env.GITHUB_BASE_REF && commitExists(`origin/${env.GITHUB_BASE_REF}`)) {
      return `origin/${env.GITHUB_BASE_REF}..HEAD`;
    }
  }

  if (env.GITHUB_EVENT_NAME === "push") {
    const after = env.PUSH_AFTER_SHA || "HEAD";
    if (commitExists(env.PUSH_BEFORE_SHA) && commitExists(after)) {
      return `${env.PUSH_BEFORE_SHA}..${after}`;
    }
  }

  const originMain = revParse("origin/main");
  const head = revParse("HEAD");
  if (originMain && head && originMain !== head) {
    return "origin/main..HEAD";
  }

  if (commitExists("HEAD~1")) {
    return "HEAD~1..HEAD";
  }

  return "HEAD";
}

export function parseCommitLines(raw) {
  const commits = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) {
      throw new Error(
        `Invalid commit line (expected "<sha>\\t<authorEmail>\\t<committerEmail>[\\t<subject>]"): ${line}`
      );
    }
    const [sha, authorEmail, committerEmail, ...subjectParts] = parts;
    commits.push({
      sha: sha.trim(),
      authorEmail: authorEmail.trim(),
      committerEmail: committerEmail.trim(),
      subject: subjectParts.join("\t").trim(),
    });
  }
  return commits;
}

export function findBlockedCommits(commits) {
  const violations = [];
  for (const commit of commits) {
    const authorBlocked = BLOCKED_EMAILS.has(commit.authorEmail.toLowerCase());
    const committerBlocked = BLOCKED_EMAILS.has(commit.committerEmail.toLowerCase());
    if (authorBlocked || committerBlocked) {
      violations.push({
        ...commit,
        authorBlocked,
        committerBlocked,
      });
    }
  }
  return violations;
}

function parseArgs(argv) {
  let useStdin = false;
  let range = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--stdin") {
      useStdin = true;
    } else if (arg === "--range") {
      range = argv[++i] ?? null;
      if (!range) {
        throw new Error("Missing value for --range");
      }
    } else if (!arg.startsWith("-")) {
      range = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { useStdin, range };
}

function main() {
  const { useStdin, range: cliRange } = parseArgs(process.argv.slice(2));

  let raw;
  let label;
  if (useStdin) {
    raw = readFileSync(0, "utf8");
    label = "stdin";
  } else {
    const range = resolveRange(cliRange, process.env);
    raw = git(["log", "--format=%H%x09%ae%x09%ce%x09%s", range]);
    label = range;
  }

  const commits = parseCommitLines(raw);
  const violations = findBlockedCommits(commits);

  if (violations.length > 0) {
    console.error(
      `Commit identity check failed: found ${violations.length} commit(s) using a blocked email (${[...BLOCKED_EMAILS].join(", ")}):`
    );
    for (const v of violations) {
      const fields = [];
      if (v.authorBlocked) fields.push(`author=${v.authorEmail}`);
      if (v.committerBlocked) fields.push(`committer=${v.committerEmail}`);
      const shortSha = v.sha.slice(0, 12);
      const subjectSuffix = v.subject ? ` "${v.subject}"` : "";
      console.error(`  - ${shortSha}${subjectSuffix} (${fields.join(", ")})`);
    }
    console.error(
      "Use a GitHub noreply email (e.g. git config user.email \"<id>+<username>@users.noreply.github.com\") and rewrite the offending commit(s)."
    );
    process.exit(1);
  }

  console.log(
    `Commit identity check passed (${commits.length} commit(s) inspected in ${label}).`
  );
}

main();
