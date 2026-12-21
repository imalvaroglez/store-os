import { readFile, readdir, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = resolve(scriptDirectory, "..");
const manifestPath = join(scriptDirectory, "rules-test-manifest.json");
const allowedRunners = new Set(["firestore", "functions", "functions-node", "storage"]);

export function validateRulesTestManifest(manifest, discoveredFiles) {
  const errors = [];
  if (manifest?.version !== 1) errors.push("manifest version must be 1");
  if (!Array.isArray(manifest?.suites) || manifest.suites.length === 0) {
    return { errors: [...errors, "manifest must declare at least one suite"], suites: [] };
  }

  const suites = manifest.suites;
  const counts = new Map();
  for (const suite of suites) {
    const validPath = suite?.runner === "functions-node"
      ? typeof suite.file === "string" && /^functions\/src\/[A-Za-z0-9_.-]+\.emulator\.test\.mjs$/.test(suite.file)
      : typeof suite?.file === "string" && /^src\/app\/firebase\/[A-Za-z0-9_.-]+\.test\.ts$/.test(suite.file);
    if (
      !suite ||
      !validPath ||
      suite.file.includes("..")
    ) {
      errors.push(`invalid suite file path: ${String(suite?.file)}`);
      continue;
    }
    counts.set(suite.file, (counts.get(suite.file) ?? 0) + 1);
    if (!allowedRunners.has(suite.runner)) errors.push(`${suite.file}: invalid runner ${String(suite.runner)}`);
    if (suite.required !== true) errors.push(`${suite.file}: rules suites must be mandatory`);
  }

  for (const [file, count] of counts) {
    if (count > 1) errors.push(`${file}: duplicate manifest entry`);
  }
  const discovered = new Set(discoveredFiles);
  for (const file of discovered) {
    if (!counts.has(file)) errors.push(`${file}: discovered rules suite is not declared`);
  }
  for (const file of counts.keys()) {
    if (!discovered.has(file)) errors.push(`${file}: declared mandatory suite does not exist in this tree`);
  }

  return { errors, suites };
}

export async function discoverRulesTestFiles(root = repositoryRoot) {
  const absoluteRoot = root instanceof URL ? fileURLToPath(root) : resolve(root);
  const sourceDirectory = join(absoluteRoot, "src/app/firebase");
  const files = [];
  async function visit(directory, accept) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolutePath, accept);
      else if (entry.isFile() && accept(entry.name)) {
        files.push(relative(absoluteRoot, absolutePath));
      }
    }
  }
  await visit(sourceDirectory, (name) => name.endsWith(".emulator.test.ts") ||
    name === "firestore.rules.test.ts" || /^storage\.rules(?:\.[^.]+)?\.test\.ts$/.test(name));
  const functionsSourceDirectory = join(absoluteRoot, "functions/src");
  await visit(functionsSourceDirectory, (name) => name.endsWith(".emulator.test.mjs"));
  return files.sort();
}

export async function loadAndValidateRulesTestManifest() {
  const [manifestText, discoveredFiles] = await Promise.all([
    readFile(manifestPath, "utf8"),
    discoverRulesTestFiles(),
  ]);
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${manifestPath}: ${error.message}`);
  }
  const result = validateRulesTestManifest(manifest, discoveredFiles);
  if (result.errors.length) throw new Error(result.errors.join("\n"));
  return result.suites;
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const suites = await loadAndValidateRulesTestManifest();
    if (process.argv.includes("--list")) {
      for (const suite of suites) console.log(`${suite.runner}\t${suite.file}`);
    } else {
      console.log(`RULES MANIFEST VALID: ${suites.length} mandatory suites match the current tree.`);
    }
  } catch (error) {
    console.error(`RULES MANIFEST INVALID: ${error.message}`);
    process.exitCode = 1;
  }
}
