export type AutomaticRun = {
  createdAt: string;
  databaseId: number | string;
  displayTitle?: string;
};

export type AutomaticRunDecision =
  | { outcome: "proceed" }
  | { outcome: "duplicate"; runId: number | string }
  | { outcome: "invalid" };

export function decideAutomaticRun(input: {
  runs: AutomaticRun[];
  currentRunId: number | string;
  today: string;
}): AutomaticRunDecision;
