export interface ReleaseReview {
  author: string;
  reviewId: number;
  state: string;
  commitId: string;
  body: string;
  submittedAt: string;
  sessionId?: string | null;
}

export interface ReleasePullRequest {
  number: number;
  author: string;
  headSha: string;
  financialClass: string | null;
  developmentSessionId?: string | null;
  reviews: ReleaseReview[];
}

export function evaluateReleaseReviewGate(pullRequests: ReleasePullRequest[]): {
  eligible: boolean;
  blockers: string[];
};

export function isNonProductReleasePull(files: Array<string | { filename?: string; status?: string }>): boolean;

export function financialClassesFromReview(body: string): string[];

export function dedupeMergedPulls<T extends { number: number }>(entries: T[]): T[];

export function validateDirectCommits(commits: Array<{
  sha: string;
  files: Array<string | { filename?: string; status?: string }>;
}>): void;

export function mergedPulls(
  range: string,
  cwd?: string,
): Array<{ number: number; mergeSha: string; headSha: string }>;

export function changedFilesFromNameStatus(output: string): Array<{ status: string; filename: string }>;

export function linkedIssueNumbers(body: string): number[];

export function financialClassForPullData(
  pull: { labels?: Array<string | { name?: string }>; body?: string },
  issueMap: Map<number, { labels?: Array<string | { name?: string }> }>,
): string | null;

export interface CiRunEvidence {
  id: number;
  name: string;
  path: string;
  status: string;
  conclusion: string;
  head_sha: string;
  html_url?: string;
}

export function verifyExactShaCiEvidence(input: {
  sha: string;
  runs: CiRunEvidence[];
  jobsByRunId: Record<string, Array<{ name: string; conclusion: string | null }>>;
}): { ok: boolean; reasons: string[]; evidence?: string };
