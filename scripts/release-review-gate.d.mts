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

export function isNonProductReleasePull(files: Array<string | { filename?: string }>): boolean;

export function linkedIssueNumbers(body: string): number[];

export function financialClassForPullData(
  pull: { labels?: Array<string | { name?: string }>; body?: string },
  issueMap: Map<number, { labels?: Array<string | { name?: string }> }>,
): string | null;
