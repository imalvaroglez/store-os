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

function localMidnightUtc(day: string): Date {
  const targetUtc = Date.parse(`${day}T00:00:00.000Z`);
  let guess = targetUtc;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map(({ type, value }) => [type, value]));
    const representedUtc = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second)
    );
    guess += targetUtc - representedUtc;
  }
  return new Date(guess);
}

export function cdmxDayRange(date: Date): string {
  const today = cdmxDay(date);
  const nextDay = new Date(Date.parse(`${today}T00:00:00.000Z`) + 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return `${localMidnightUtc(today).toISOString()}..${localMidnightUtc(nextDay).toISOString()}`;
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
  const today = cdmxDay(options.now ?? new Date());
  const apiUrl = `${API_ROOT}/repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/runs`;
  const activeStatuses = ["queued", "in_progress", "waiting", "requested", "pending"];
  const activeRun = await Promise.all(activeStatuses.map(async (status) => {
    const url = new URL(apiUrl);
    url.search = new URLSearchParams({ branch: "main", status, per_page: "1" }).toString();
    const response = await fetchImpl(url, { headers });
    if (!response.ok) throw new Error(`github_runs_http_${response.status}`);
    const payload = (await response.json()) as WorkflowRunsResponse;
    if (!Array.isArray(payload.workflow_runs)) throw new Error("github_runs_invalid_response");
    return payload.workflow_runs[0];
  })).then((runs) => runs.find(Boolean));
  if (activeRun) return { outcome: "already-running", runStatus: activeRun.status };

  const created = cdmxDayRange(options.now ?? new Date());
  let attemptedToday: WorkflowRun | undefined;
  for (let page = 1; page <= 10; page += 1) {
    const url = new URL(apiUrl);
    url.search = new URLSearchParams({ branch: "main", created, per_page: "100", page: String(page) }).toString();
    const response = await fetchImpl(url, { headers });
    if (!response.ok) throw new Error(`github_runs_http_${response.status}`);
    const payload = (await response.json()) as WorkflowRunsResponse & { total_count?: number };
    if (!Array.isArray(payload.workflow_runs)) throw new Error("github_runs_invalid_response");
    if ((payload.total_count ?? 0) >= 1000) throw new Error("github_runs_pagination_limit");
    attemptedToday = payload.workflow_runs.find(
      (run) => cdmxDay(new Date(run.created_at)) === today && !isDryRun(run)
    );
    if (attemptedToday) break;
    if (payload.workflow_runs.length < 100) break;
    if (page === 10) throw new Error("github_runs_pagination_limit");
  }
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
