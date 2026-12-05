const TIME_ZONE = "America/Mexico_City";

function localDay(value) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));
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

if (process.env.RUNS_JSON !== undefined) {
  let result;
  try {
    result = decideAutomaticRun({
      runs: JSON.parse(process.env.RUNS_JSON),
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
