#!/usr/bin/env node
// #317: fail closed before production dispatch unless every PR in the
// release batch carries current, separately recorded review evidence.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const ROLE_MARKERS = Object.freeze({
  code: /^[ \t]*Store-OS-Code:[ \t]*(APPROVED|REJECTED)[ \t]*\r?$/gim,
  ux: /^[ \t]*Store-OS-UX:[ \t]*(APPROVED|NO_APLICA|REJECTED)[ \t]*\r?$/gim,
  financial: /^[ \t]*Store-OS-Financial:[ \t]*(APPROVED|REJECTED)[ \t]*\r?$/gim,
  release: /^[ \t]*Store-OS-Release:[ \t]*(APPROVED|REJECTED)[ \t]*\r?$/gim,
});
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REVIEW_SESSION_MARKER = /(?:^|\n)\s*Store-OS-Session:\s*([0-9a-f-]{36})\s*(?:\n|$)/i;
const DEVELOPMENT_SESSION_MARKER = /(?:^|\n)\s*Store-OS-Development-Session:\s*([0-9a-f-]{36})\s*(?:\n|$)/i;
const FINANCIAL_CLASS_MARKER = /(?:^|\n)[ \t]*Store-OS-Financial-Class:[ \t]*(F[0-3])[ \t]*(?=\r?\n|$)/gi;
const UX_NOT_APPLICABLE_JUSTIFICATION = /(?:^|\n)[ \t]*Justificación:[ \t]*([^\r\n]+)[ \t]*(?:\n|$)/i;
const FINANCIAL_RANK = Object.freeze({ F0: 0, F1: 1, F2: 2, F3: 3 });
const RELEASE_METADATA_FILES = new Set(["package.json", "package-lock.json", "src/releases/releases.json"]);

export function isNonProductReleasePull(files) {
  return files.length > 0 && files.every((file) => {
    const path = String(file.filename ?? file);
    return path.startsWith("docs/") || path.endsWith(".md") || RELEASE_METADATA_FILES.has(path);
  });
}

export function financialClassesFromReview(body) {
  return [...String(body ?? "").matchAll(FINANCIAL_CLASS_MARKER)].map((match) => match[1].toUpperCase());
}

function roleMarkersFromReview(body, role) {
  return [...String(body ?? "").matchAll(ROLE_MARKERS[role])].map((match) => match[1].toUpperCase());
}

export function dedupeMergedPulls(entries) {
  const latestByNumber = new Map();
  // `git log` emits newest first; keep the first merge encountered for each PR.
  for (const entry of entries) if (!latestByNumber.has(entry.number)) latestByNumber.set(entry.number, entry);
  return [...latestByNumber.values()];
}

export function validateDirectCommits(commits) {
  for (const commit of commits) {
    if (!isNonProductReleasePull(commit.files)) {
      throw new Error(`commits directos no autorizados: ${commit.sha} contiene archivos fuera de la lista permitida de documentación/metadatos.`);
    }
  }
}

export function changedFilesFromNameStatus(output) {
  const tokens = String(output).split("\0").filter(Boolean);
  const files = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    const pathCount = /^[RC]/.test(status) ? 2 : 1;
    for (let pathIndex = 0; pathIndex < pathCount; pathIndex += 1) {
      const filename = tokens[index++];
      if (!filename) throw new Error(`salida name-status incompleta para ${status}`);
      files.push({ status, filename });
    }
  }
  return files;
}

export function linkedIssueNumbers(body) {
  const issues = [];
  for (const line of String(body ?? "").matchAll(/\bRefs\s+([^\r\n]+)/gi)) {
    for (const number of line[1].matchAll(/#(\d+)\b/g)) issues.push(Number(number[1]));
  }
  return [...new Set(issues)];
}

function sessionIdFromBody(body, marker) {
  const match = String(body ?? "").match(marker);
  const sessionId = match?.[1]?.toLowerCase() ?? null;
  return sessionId && SESSION_ID_RE.test(sessionId) ? sessionId : null;
}

export function financialClassForPullData(pull, issueMap) {
  const pullClasses = (pull.labels ?? []).map((label) => String(label.name ?? label)).filter((name) => /^fin:F[0-3]$/i.test(name));
  const issueNumbers = linkedIssueNumbers(pull.body);
  if (pullClasses.length !== 1 || issueNumbers.length === 0) return null;
  const classes = [];
  for (const issueNumber of issueNumbers) {
    const issue = issueMap.get(issueNumber);
    if (!issue) return null;
    const issueClasses = (issue.labels ?? []).map((label) => String(label.name ?? label)).filter((name) => /^fin:F[0-3]$/i.test(name));
    if (issueClasses.length !== 1) return null;
    classes.push(issueClasses[0].slice(4).toUpperCase());
  }
  const highest = classes.reduce((current, next) => FINANCIAL_RANK[next] > FINANCIAL_RANK[current] ? next : current);
  const pullClass = pullClasses[0].slice(4).toUpperCase();
  return pullClass === highest ? highest : null;
}

export function evaluateReleaseReviewGate(pullRequests) {
  const blockers = [];
  for (const pull of pullRequests) {
    const id = `PR #${pull.number}`;
    const headSha = String(pull.headSha ?? "").toLowerCase();
    const financialClass = pull.financialClass;
    const developmentSessionId = String(pull.developmentSessionId ?? "").toLowerCase();
    if (!SESSION_ID_RE.test(developmentSessionId)) {
      blockers.push(`${id}: falta sesión de Development verificable en el handoff`);
    }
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
    const assignedSessions = {};
    for (const role of ["code", "ux", "financial", "release"]) {
      if (role === "financial" && !["F2", "F3"].includes(String(financialClass).toUpperCase())) continue;
      const matches = (pull.reviews ?? [])
        .filter((review) => String(review.commitId ?? "").toLowerCase() === headSha)
        .map((review) => {
          const markers = roleMarkersFromReview(review.body, role);
          return {
            review,
            marker: markers.length === 1 ? markers[0] : null,
            duplicateMarker: markers.length > 1,
            financialClasses: financialClassesFromReview(review.body),
          };
        })
        .filter(({ marker, duplicateMarker, financialClasses }) => {
          if (duplicateMarker) blockers.push(`${id}: una review contiene marcadores duplicados o contradictorios para ${role}`);
          return marker && (role !== "financial" || (financialClasses.length === 1 && financialClasses[0] === String(financialClass).toUpperCase()));
        })
        .sort((a, b) => String(a.review.submittedAt ?? "").localeCompare(String(b.review.submittedAt ?? "")));
      const latest = matches.at(-1);
      const allowedMarker = role === "ux" ? ["APPROVED", "NO_APLICA"] : ["APPROVED"];
      // GitHub rejects APPROVE on the PR owner's account even when the review
      // comes from a separate authorized session. The handoff verifies session
      // identity; here COMMENTED is acceptable only with an explicit role marker.
      const reviewState = String(latest?.review.state ?? "").toUpperCase();
      if (!latest || !["APPROVED", "COMMENTED"].includes(reviewState) || !allowedMarker.includes(latest.marker)) {
        const label = role === "code" ? "Código" : role === "ux" ? "UX" : role === "financial" ? "Integridad Financiera" : "Release";
        const suffix = role === "financial" ? ` para ${String(financialClass).toUpperCase()}` : "";
        blockers.push(`${id}: falta dictamen de ${label} aprobado en el head SHA actual${suffix}`);
        continue;
      }
      if (role === "ux" && latest.marker === "NO_APLICA" && !String(latest.review.body ?? "").match(UX_NOT_APPLICABLE_JUSTIFICATION)?.[1]?.trim()) {
        blockers.push(`${id}: UX NO_APLICA requiere una justificación en el dictamen vigente`);
      }
      const sessionId = latest.review.sessionId;
      if (!SESSION_ID_RE.test(String(sessionId ?? ""))) {
        blockers.push(`${id}: falta sesión verificable en el dictamen ${role}`);
        continue;
      }
      assigned[role] = latest.review.reviewId;
      assignedSessions[role] = sessionId.toLowerCase();
      if (assigned[role] === null || assigned[role] === undefined) blockers.push(`${id}: falta ID verificable de la review ${role}`);
    }
    if (SESSION_ID_RE.test(developmentSessionId) && Object.values(assignedSessions).includes(developmentSessionId)) {
      blockers.push(`${id}: la sesión de Development debe ser distinta de todas las sesiones revisoras`);
    }
    if (new Set(Object.values(assignedSessions)).size !== Object.values(assignedSessions).length) {
      blockers.push(`${id}: Code, UX, Integridad Financiera y Release requieren sesiones distintas`);
    }
    const reviewIds = Object.values(assigned);
    if (new Set(reviewIds).size !== reviewIds.length) {
      blockers.push(`${id}: Código, UX e Integridad Financiera deben quedar en reviews separadas`);
    }
  }
  return { eligible: blockers.length === 0, blockers };
}

function fail(message) {
  process.stderr.write(`RELEASE REVIEW GATE: BLOCKED — ${message}\n`);
  process.exit(1);
}

// #851 (wired into #317): complete-CI evidence per EXACT head SHA. A run of
// "PR guards" alone must never qualify — that confusion is the demonstrated
// defect class (#841 near-miss). Same contract as scripts/check-exact-sha-ci.cjs;
// fail closed on missing/ambiguous/failed evidence. Unknown is never green.
const CI_WORKFLOW_NAME = "CI";
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
const CI_REQUIRED_JOBS = ["build-test", "rules-and-e2e"];

export function verifyExactShaCiEvidence({ sha, runs, jobsByRunId }) {
  const reasons = [];
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) reasons.push(`head SHA inválido para evidencia CI: "${sha}"`);
  const qualifying = (runs ?? []).filter((run) =>
    run.head_sha === sha && run.name === CI_WORKFLOW_NAME && run.path === CI_WORKFLOW_PATH
    && run.status === "completed" && run.conclusion === "success");
  if (qualifying.length === 0) {
    reasons.push(`sin corrida completada y exitosa de "${CI_WORKFLOW_NAME}" (${CI_WORKFLOW_PATH}) para ${sha} — los runs de "PR guards" NO acreditan CI`);
    return { ok: false, reasons };
  }
  for (const run of qualifying) {
    const jobs = jobsByRunId[run.id] ?? [];
    const blocking = [];
    for (const required of CI_REQUIRED_JOBS) {
      const matches = jobs.filter((job) => job.name === required);
      if (matches.length === 0) blocking.push(`sin job ${required}`);
      else if (matches.length > 1) blocking.push(`${required} duplicado (${matches.length})`);
      else if (matches[0].conclusion !== "success") blocking.push(`${required}=${matches[0].conclusion}`);
    }
    if (blocking.length === 0) return { ok: true, reasons: [], evidence: `run ${run.id}: ${CI_REQUIRED_JOBS.join(" y ")} en success — ${run.html_url ?? ""}` };
    reasons.push(`run ${run.id} no acredita: ${blocking.join(" · ")}`);
  }
  return { ok: false, reasons };
}

async function jobsForRun(repository, runId) {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const chunk = await githubJson(`https://api.github.com/repos/${repository}/actions/runs/${runId}/jobs?per_page=100&page=${page}`);
    if (!Array.isArray(chunk.jobs)) fail(`run ${runId}: respuesta de jobs inválida.`);
    jobs.push(...chunk.jobs);
    if (chunk.jobs.length < 100) return jobs;
  }
}

async function requireExactShaCi(repository, headSha, label) {
  const runs = await githubJson(`https://api.github.com/repos/${repository}/actions/runs?head_sha=${headSha}&per_page=100`);
  if (!Array.isArray(runs.workflow_runs)) fail(`${label}: respuesta de corridas inválida.`);
  const jobsByRunId = {};
  for (const run of runs.workflow_runs.filter((run) => run.name === CI_WORKFLOW_NAME && run.path === CI_WORKFLOW_PATH && run.head_sha === headSha)) {
    jobsByRunId[run.id] = await jobsForRun(repository, run.id);
  }
  const verdict = verifyExactShaCiEvidence({ sha: headSha, runs: runs.workflow_runs, jobsByRunId });
  if (!verdict.ok) fail(`${label} (${headSha}): evidencia CI incompleta — ${verdict.reasons.join("; ")}`);
  process.stdout.write(`${label}: CI completo del SHA exacto ✔ ${verdict.evidence}\n`);
}

async function githubJson(url) {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "store-os-release-review-gate",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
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

export function mergedPulls(range, cwd) {
  const gitOpts = { encoding: "utf8", ...(cwd ? { cwd } : {}) };
  const output = execFileSync("git", ["log", "--first-parent", "--merges", "--format=%H%x09%P%x09%s", range], gitOpts);
  const entries = [];
  for (const line of output.split("\n").filter(Boolean)) {
    const [mergeSha, parentText, subject] = line.split("\t");
    const match = subject?.match(/^Merge pull request #(\d+)\b/);
    const parents = parentText?.split(" ") ?? [];
    if (!match || parents.length !== 2) fail(`no se pudo asociar el merge a una PR/head SHA: ${line}`);
    entries.push({ number: Number(match[1]), mergeSha, headSha: parents[1] });
  }
  const directCommits = execFileSync("git", ["log", "--first-parent", "--no-merges", "--format=%H", range], gitOpts).trim().split("\n").filter(Boolean).map((sha) => ({
    sha,
    files: changedFilesFromNameStatus(execFileSync("git", ["diff", "--name-status", "--find-renames", "-z", `${sha}^`, sha], gitOpts)),
  }));
  validateDirectCommits(directCommits);
  return dedupeMergedPulls(entries);
}

function filesChangedByMerge(mergeSha) {
  const output = execFileSync("git", ["diff", "--name-status", "--find-renames", "-z", `${mergeSha}^1`, mergeSha], { encoding: "utf8" });
  return changedFilesFromNameStatus(output);
}

async function issueSnapshot(repository, pullEntries) {
  const issueMap = new Map();
  let required = new Set(pullEntries.map((entry) => entry.number));
  for (let page = 1; page <= 10; page += 1) {
    const items = await githubJson(`https://api.github.com/repos/${repository}/issues?state=all&per_page=100&sort=updated&direction=desc&page=${page}`);
    if (!Array.isArray(items)) fail("la respuesta del índice de issues/PRs es inválida.");
    for (const item of items) issueMap.set(item.number, item);
    for (const entry of pullEntries) {
      const pull = issueMap.get(entry.number);
      if (pull?.pull_request) for (const number of linkedIssueNumbers(pull.body)) required.add(number);
    }
    if ([...required].every((number) => issueMap.has(number))) return issueMap;
    if (items.length < 100) break;
  }
  const missing = [...required].filter((number) => !issueMap.has(number));
  fail(`el índice público no contiene referencias necesarias: ${missing.map((n) => `#${n}`).join(", ") || "faltan PRs fusionadas"}.`);
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY ?? "imalvaroglez/store-os";
  const range = process.env.RELEASE_REVIEW_RANGE ?? "release/last..HEAD";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) fail("GITHUB_REPOSITORY inválido.");
  let pulls;
  try {
    pulls = mergedPulls(range);
  } catch (error) {
    fail(`no se pudo leer el historial del candidato: ${error.message}`);
  }
  if (pulls.length === 0) {
    process.stdout.write("RELEASE REVIEW GATE: PASS — sin PRs nuevos en el lote.\n");
    return;
  }

  const productPulls = [];
  for (const pull of pulls) {
    const files = filesChangedByMerge(pull.mergeSha);
    if (isNonProductReleasePull(files)) {
      process.stdout.write(`PR #${pull.number}: omitida del lote por contener solo documentación o metadatos de versión.\n`);
      continue;
    }
    productPulls.push(pull);
  }
  if (productPulls.length === 0) {
    process.stdout.write("RELEASE REVIEW GATE: PASS — solo documentación o metadatos de versión.\n");
    return;
  }

  const issueMap = await issueSnapshot(repository, productPulls);
  for (const mergedPull of productPulls) {
    const pull = issueMap.get(mergedPull.number);
    if (!pull?.pull_request) fail(`PR #${mergedPull.number}: no aparece como PR fusionada en GitHub.`);
    const reviews = await pullReviews(repository, mergedPull.number);
    const result = evaluateReleaseReviewGate([{
      number: mergedPull.number,
      headSha: mergedPull.headSha,
      financialClass: financialClassForPullData(pull, issueMap),
      developmentSessionId: sessionIdFromBody(pull.body, DEVELOPMENT_SESSION_MARKER),
      reviews: reviews.map((review) => ({
        author: review.user?.login,
        reviewId: review.id,
        state: review.state,
        commitId: review.commit_id,
        body: review.body,
        submittedAt: review.submitted_at,
        sessionId: sessionIdFromBody(review.body, REVIEW_SESSION_MARKER),
      })),
    }]);
    if (!result.eligible) fail(result.blockers.join("; "));
    // #851 wiring: beyond review verdicts, the head SHA itself must carry a
    // complete green CI run — mechanically unreachable to approve a story on
    // PR-guards evidence alone.
    await requireExactShaCi(repository, mergedPull.headSha, `PR #${mergedPull.number}`);
  }

  process.stdout.write(`RELEASE REVIEW GATE: PASS — ${productPulls.length} PR(s), evidencia vigente sobre cada head SHA.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
