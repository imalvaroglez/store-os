const TIME_ZONE = "America/Mexico_City";

function localDay(value) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));
}

function localMidnightUtc(day) {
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

export function utcRangeForLocalDay(day) {
  const nextDay = new Date(Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return `${localMidnightUtc(day).toISOString()}..${localMidnightUtc(nextDay).toISOString()}`;
}

export function decideAutomaticRun({ runs, currentRunId, today }) {
  if (!Array.isArray(runs) || !currentRunId || !today) return { outcome: "invalid" };

  const attempts = runs.filter((run) => {
    if (String(run.databaseId) === String(currentRunId)) return true;
    if ((run.displayTitle ?? "").toLowerCase().endsWith("/ dry-run")) return false;
    return localDay(run.createdAt) === today;
  });
  const currentRun = attempts.find((run) => String(run.databaseId) === String(currentRunId));
  if (!currentRun) return { outcome: "invalid" };

  attempts.sort((left, right) => {
    const byTime = new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime();
    return byTime || Number(left.databaseId) - Number(right.databaseId);
  });
  const first = attempts[0];
  if (String(first.databaseId) !== String(currentRunId)) {
    return { outcome: "duplicate", runId: first.databaseId };
  }
  return { outcome: "proceed" };
}

export function decideAutomaticPages({ pages, currentRunId, today }) {
  if (!Array.isArray(pages) || pages.some((page) => page.total_count >= 1000)) {
    return { outcome: "invalid" };
  }
  return decideAutomaticRun({
    runs: pages.flatMap((page) => page.workflow_runs ?? []),
    currentRunId,
    today,
  });
}

if (process.argv[2] === "--range") {
  try {
    console.log(utcRangeForLocalDay(process.env.LOCAL_DAY));
  } catch {
    console.error("No se pudo calcular el rango de día local.");
    process.exitCode = 1;
  }
} else if (process.env.RUNS_JSON !== undefined) {
  let result;
  try {
    const pages = JSON.parse(process.env.RUNS_JSON);
    result = decideAutomaticPages({
      pages,
      currentRunId: process.env.CURRENT_RUN_ID,
      today: process.env.LOCAL_DAY,
    });
  } catch {
    result = { outcome: "invalid" };
  }

  if (result.outcome === "duplicate") {
    console.log(`duplicate:${result.runId}`);
    process.exitCode = 7;
  } else if (result.outcome === "proceed") {
    console.log("proceed");
  } else {
    console.error("No se pudo verificar el historial de intentos automáticos.");
    process.exitCode = 1;
  }
}
