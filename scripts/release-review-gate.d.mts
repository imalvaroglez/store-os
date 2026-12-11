export interface ReleaseReview {
  author: string;
  reviewId: number;
  state: string;
  commitId: string;
  body: string;
  submittedAt: string;
}

export interface ReleasePullRequest {
  number: number;
  author: string;
  headSha: string;
  financialClass: string | null;
  reviews: ReleaseReview[];
}

export function evaluateReleaseReviewGate(pullRequests: ReleasePullRequest[]): {
  eligible: boolean;
  blockers: string[];
};

export function isNonProductReleasePull(files: Array<string | { filename?: string }>): boolean;
