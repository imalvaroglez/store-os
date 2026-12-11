const successful = new Set(["success"]);

export function evaluateCiRequiredGates(input) {
  const errors = [];
  let gateState = "required";
  if (!input || input.envSelect !== "success") errors.push(`env-select=${input?.envSelect ?? "missing"}`);

  const reuseSev1 =
    input?.event === "workflow_dispatch" &&
    input.releaseProduction === "true" &&
    input.sev1Reuse === "true";
  if (input?.appChanged === "true") {
    if (reuseSev1) {
      if (input.sev1Verify !== "success") errors.push(`sev1-verify=${input.sev1Verify ?? "missing"}`);
      for (const name of ["build-test", "rules-and-e2e"]) {
        const value = name === "build-test" ? input.buildTest : input.rulesAndE2e;
        if (value !== "skipped") errors.push(`${name}=${value ?? "missing"} (expected skipped after verified reuse)`);
      }
    } else {
      for (const name of ["build-test", "rules-and-e2e"]) {
        const value = name === "build-test" ? input.buildTest : input.rulesAndE2e;
        if (!successful.has(value)) errors.push(`${name}=${value ?? "missing"}`);
      }
    }
  } else {
    gateState = "not-required";
    if (input?.appChanged !== "false") errors.push(`app-changed=${input?.appChanged ?? "missing"}`);
    for (const name of ["build-test", "rules-and-e2e"]) {
      const value = name === "build-test" ? input.buildTest : input.rulesAndE2e;
      if (value !== "skipped" && !successful.has(value)) errors.push(`${name}=${value ?? "missing"} on no-op candidate`);
    }
  }

  const status = errors.length ? "failure" : "success";
  const sha = input?.sha ?? "missing";
  const runId = input?.runId ?? "missing";
  const summary = [
    `## Required CI gates: ${status.toUpperCase()}`,
    "",
    `- Event: ${input?.event ?? "missing"}`,
    `- Candidate SHA: ${sha}`,
    `- Workflow run: ${runId}`,
    `- Gate state: ${gateState}`,
    `- build-test=${input?.buildTest ?? "missing"}`,
    `- rules-and-e2e=${input?.rulesAndE2e ?? "missing"}`,
    ...(reuseSev1 ? [`- sev1-verify=${input?.sev1Verify ?? "missing"}`] : []),
    ...(errors.length ? ["", "Blocking results:", ...errors.map((error) => `- ${error}`)] : []),
  ].join("\n");
  return { status, gateState, errors, summary };
}

if (process.argv[1] && process.argv[1].endsWith("ci-required-gates.mjs")) {
  const [, , outputPath] = process.argv;
  const { writeFile } = await import("node:fs/promises");
  const result = evaluateCiRequiredGates({
    event: process.env.CI_EVENT,
    sha: process.env.CI_SHA,
    runId: process.env.CI_RUN_ID,
    envSelect: process.env.CI_ENV_SELECT,
    appChanged: process.env.CI_APP_CHANGED,
    buildTest: process.env.CI_BUILD_TEST,
    rulesAndE2e: process.env.CI_RULES_AND_E2E,
    sev1Verify: process.env.CI_SEV1_VERIFY,
    releaseProduction: process.env.CI_RELEASE_PRODUCTION,
    sev1Reuse: process.env.CI_SEV1_REUSE,
  });
  console.log(result.summary);
  if (outputPath) await writeFile(outputPath, result.summary);
  if (result.status !== "success") process.exitCode = 1;
}
