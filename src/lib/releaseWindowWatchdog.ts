const REPOSITORY = "imalvaroglez/store-os";
const WORKFLOW = "release-window.yml";
const TIME_ZONE = "America/Mexico_City";
const API_ROOT = "https://api.github.com";

type WorkflowRun = {
  created_at: string;
  display_title?: string;
  event: string;
  status: string;
};

type WorkflowRunsResponse = { workflow_runs?: WorkflowRun[] };

export type WatchdogResult =
  | { outcome: "already-attempted"; runStatus: string }
  | { outcome: "already-running"; runStatus: string }
  | { outcome: "dispatched" };

export function cdmxDay(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function isDryRun(run: WorkflowRun): boolean {
  return (run.display_title ?? "").toLowerCase().endsWith("/ dry-run");
}

export async function runReleaseWindowWatchdog(options: {
  token: string;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<WatchdogResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${options.token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const runsUrl = `${API_ROOT}/repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs?branch=main&per_page=100`;
  const response = await fetchImpl(runsUrl, { headers });
  if (!response.ok) throw new Error(`github_runs_http_${response.status}`);

  const payload = (await response.json()) as WorkflowRunsResponse;
  if (!Array.isArray(payload.workflow_runs)) throw new Error("github_runs_invalid_response");

  const today = cdmxDay(options.now ?? new Date());
  const activeRun = payload.workflow_runs.find((run) =>
    ["queued", "in_progress", "waiting", "requested"].includes(run.status)
  );
  if (activeRun) return { outcome: "already-running", runStatus: activeRun.status };

  const attemptedToday = payload.workflow_runs.find(
    (run) => cdmxDay(new Date(run.created_at)) === today && !isDryRun(run)
  );
  if (attemptedToday) return { outcome: "already-attempted", runStatus: attemptedToday.status };

  const dispatchUrl = `${API_ROOT}/repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/dispatches`;
  const dispatch = await fetchImpl(dispatchUrl, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: { watchdog: "true", dry_run: "false" } }),
  });
  if (!dispatch.ok) throw new Error(`github_dispatch_http_${dispatch.status}`);

  return { outcome: "dispatched" };
}
