#!/usr/bin/env node
// #317: fail closed before production dispatch unless every PR in the
// release batch carries current, independent review evidence.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const ROLE_MARKERS = Object.freeze({
  code: /(?:^|\n)\s*Store-OS-Code:\s*(APPROVED|REJECTED)\s*(?:\n|$)/i,
  ux: /(?:^|\n)\s*Store-OS-UX:\s*(APPROVED|NO_APLICA|REJECTED)\s*(?:\n|$)/i,
  financial: /(?:^|\n)\s*Store-OS-Financial:\s*(APPROVED|REJECTED)\s*(?:\n|$)/i,
});
const FINANCIAL_RANK = Object.freeze({ F0: 0, F1: 1, F2: 2, F3: 3 });
const RELEASE_METADATA_FILES = new Set(["package.json", "package-lock.json", "src/releases/releases.json"]);

export function isNonProductReleasePull(files) {
  return files.length > 0 && files.every((file) => {
    const path = String(file.filename ?? file);
    return path.startsWith("docs/") || path.endsWith(".md") || RELEASE_METADATA_FILES.has(path);
  });
}

export function evaluateReleaseReviewGate(pullRequests) {
  const blockers = [];
  for (const pull of pullRequests) {
    const id = `PR #${pull.number}`;
    const author = String(pull.author ?? "").toLowerCase();
    const headSha = String(pull.headSha ?? "").toLowerCase();
    const financialClass = pull.financialClass;
    if (!/^f[0-3]$/i.test(String(financialClass ?? ""))) {
      blockers.push(`${id}: falta clasificación fin:F0–F3`);
    }

    const latestByReviewer = new Map();
    for (const review of (pull.reviews ?? []).filter((item) => String(item.commitId ?? "").toLowerCase() === headSha)) {
      const reviewer = String(review.author ?? "").toLowerCase();
      if (!reviewer) continue;
      const previous = latestByReviewer.get(reviewer);
      if (!previous || String(review.submittedAt ?? "") > String(previous.submittedAt ?? "")) latestByReviewer.set(reviewer, review);
    }
    if ([...latestByReviewer.values()].some((review) => String(review.state).toUpperCase() === "CHANGES_REQUESTED")) {
      blockers.push(`${id}: hay una solicitud de cambios vigente en el head SHA actual`);
    }

    const assigned = {};
    for (const role of ["code", "ux", "financial"]) {
      if (role === "financial" && !["F2", "F3"].includes(String(financialClass).toUpperCase())) continue;
      const matches = (pull.reviews ?? [])
        .filter((review) => String(review.commitId ?? "").toLowerCase() === headSha)
        .map((review) => ({ review, marker: String(review.body ?? "").match(ROLE_MARKERS[role]) }))
        .filter(({ marker }) => marker)
        .sort((a, b) => String(a.review.submittedAt ?? "").localeCompare(String(b.review.submittedAt ?? "")));
      const latest = matches.at(-1);
      const allowedMarker = role === "ux" ? ["APPROVED", "NO_APLICA"] : ["APPROVED"];
      if (!latest || String(latest.review.state).toUpperCase() !== "APPROVED" || !allowedMarker.includes(latest.marker[1].toUpperCase())) {
        const label = role === "code" ? "Código" : role === "ux" ? "UX" : "Integridad Financiera";
        const suffix = role === "financial" ? ` para ${String(financialClass).toUpperCase()}` : "";
        blockers.push(`${id}: falta dictamen independiente de ${label} aprobado en el head SHA actual${suffix}`);
        continue;
      }
      assigned[role] = String(latest.review.author ?? "").toLowerCase();
      if (!assigned[role] || assigned[role] === author) blockers.push(`${id}: ${role} no es independiente de Development`);
    }
    const reviewers = Object.values(assigned);
    if (new Set(reviewers).size !== reviewers.length) {
      blockers.push(`${id}: las revisiones de Código, UX e Integridad Financiera deben ser independientes`);
    }
  }
  return { eligible: blockers.length === 0, blockers };
}

function fail(message) {
  process.stderr.write(`RELEASE REVIEW GATE: BLOCKED — ${message}\n`);
  process.exit(1);
}

async function githubJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/vnd.github+json", "user-agent": "store-os-release-review-gate" },
  });
  if (!response.ok) fail(`GitHub API ${response.status} al leer evidencia pública; no se despacha.`);
  return response.json();
}

async function pullReviews(repository, number) {
  const result = [];
  for (let page = 1; ; page += 1) {
    const reviews = await githubJson(`https://api.github.com/repos/${repository}/pulls/${number}/reviews?per_page=100&page=${page}`);
    if (!Array.isArray(reviews)) fail(`PR #${number}: respuesta de revisiones inválida.`);
    result.push(...reviews);
    if (reviews.length < 100) return result;
  }
}

function mergePullNumbers(range) {
  const output = execFileSync("git", ["log", "--first-parent", "--merges", "--format=%s", range], { encoding: "utf8" });
  const subjects = output.split("\n").filter(Boolean);
  const numbers = [];
  for (const subject of subjects) {
    const match = subject.match(/^Merge pull request #(\d+)\b/);
    if (!match) fail(`no se pudo asociar el merge a una PR: ${subject}`);
    numbers.push(Number(match[1]));
  }
  return [...new Set(numbers)];
}

function linkedIssueNumbers(body) {
  return [...new Set([...String(body ?? "").matchAll(/\bRefs\s+#(\d+)\b/gi)].map((match) => Number(match[1])))];
}

async function financialClassForPull(repository, pull) {
  const classes = [];
  for (const label of pull.labels ?? []) {
    const match = String(label.name ?? label).match(/^fin:(F[0-3])$/i);
    if (match) classes.push(match[1].toUpperCase());
  }
  const issues = linkedIssueNumbers(pull.body);
  if (issues.length === 0) return null;
  for (const issueNumber of issues) {
    const issue = await githubJson(`https://api.github.com/repos/${repository}/issues/${issueNumber}`);
    const issueClasses = (issue.labels ?? []).map((label) => label.name).filter((name) => /^fin:F[0-3]$/i.test(name));
    if (issueClasses.length !== 1) return null;
    classes.push(issueClasses[0].slice(4).toUpperCase());
  }
  return classes.length ? classes.reduce((highest, current) => FINANCIAL_RANK[current] > FINANCIAL_RANK[highest] ? current : highest) : null;
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY ?? "imalvaroglez/store-os";
  const range = process.env.RELEASE_REVIEW_RANGE ?? "release/last..HEAD";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) fail("GITHUB_REPOSITORY inválido.");
  let numbers;
  try {
    numbers = mergePullNumbers(range);
  } catch (error) {
    fail(`no se pudo leer el historial del candidato: ${error.message}`);
  }
  if (numbers.length === 0) {
    process.stdout.write("RELEASE REVIEW GATE: PASS — sin PRs nuevos en el lote.\n");
    return;
  }

  const pullRequests = [];
  for (const number of numbers) {
    const pull = await githubJson(`https://api.github.com/repos/${repository}/pulls/${number}`);
    const files = await githubJson(`https://api.github.com/repos/${repository}/pulls/${number}/files?per_page=100`);
    if (!Array.isArray(files)) fail(`PR #${number}: respuesta de archivos inválida.`);
    if (isNonProductReleasePull(files)) {
      process.stdout.write(`PR #${number}: omitida del lote por contener solo documentación o metadatos de versión.\n`);
      continue;
    }
    const reviews = await pullReviews(repository, number);
    pullRequests.push({
      number,
      author: pull.user?.login,
      headSha: pull.head?.sha,
      financialClass: await financialClassForPull(repository, pull),
      reviews: reviews.map((review) => ({
        author: review.user?.login,
        state: review.state,
        commitId: review.commit_id,
        body: review.body,
        submittedAt: review.submitted_at,
      })),
    });
  }

  const result = evaluateReleaseReviewGate(pullRequests);
  if (!result.eligible) fail(result.blockers.join("; "));
  process.stdout.write(`RELEASE REVIEW GATE: PASS — ${numbers.length} PR(s), evidencia vigente sobre cada head SHA.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
