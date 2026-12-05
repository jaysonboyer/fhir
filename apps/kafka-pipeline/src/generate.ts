import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Downloads Synthea (one time) and generates synthetic patients as FHIR R4 bundles into .cache/fhir/.
// Usage: pnpm generate [population, default 50]

const cache = fileURLToPath(new URL("../.cache/", import.meta.url));
const jar = `${cache}synthea-with-dependencies.jar`;
const population = process.argv[2] ?? "50";

if (spawnSync("java", ["-version"]).error) throw new Error("Synthea needs Java 17+ on the PATH");
if (!existsSync(jar)) {
  mkdirSync(cache, { recursive: true });
  const url =
    "https://github.com/synthetichealth/synthea/releases/download/master-branch-latest/synthea-with-dependencies.jar";
  console.log("Downloading Synthea (one time, about 150 MB)...");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: ${res.status} ${url}`);
  writeFileSync(jar, Buffer.from(await res.arrayBuffer()));
}

rmSync(`${cache}fhir`, { recursive: true, force: true });
const run = spawnSync(
  "java",
  [
    "-jar",
    jar,
    "-p",
    population,
    "-s",
    "42", // fixed seed: the same patients every run
    `--exporter.baseDirectory=${cache}`,
    "--exporter.years_of_history=5",
    "--exporter.fhir.export=true",
    "--exporter.hospital.fhir.export=false",
    "--exporter.practitioner.fhir.export=false",
    "Massachusetts",
  ],
  { stdio: "inherit" },
);
if (run.status !== 0) process.exit(run.status ?? 1);
console.log(`\nBundles written to ${cache}fhir/. Next: pnpm produce`);
