import { readFile, rename, writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectLocalQualification, redactLocalQualification } from "./local-qualification.mjs";

// Run only in the unprivileged monitor job. A source outage must not
// suppress the independently collected runtime observations.
function collectSourceReview() {
  try {
    if (!process.env.RUNNER_TEMP) throw Error("Missing runner directory");
    // The ephemeral runner owns this directory and discards it after the job.
    const directory = mkdtempSync(join(process.env.RUNNER_TEMP, "fleet-review-"));
    const script = fileURLToPath(new URL("fleet-sources.mjs", import.meta.url));
    const output = execFileSync(process.execPath, [script, "--report", directory], {
      encoding:"utf8", timeout:180000, env:{...process.env,GIT_TERMINAL_PROMPT:"0"},
    });
    return JSON.parse(output.trim().split("\n").at(-1));
  } catch {
    console.warn("::warning::Fleet source review unavailable");
    return [];
  }
}

export function appendSourceChecks(receipt, checks) {
  if (receipt.checks.length + checks.length > 180) {
    console.warn("::warning::Fleet source checks omitted to preserve the complete runtime receipt within collector capacity");
    return;
  }
  for (const check of checks) {
    receipt.checks.push(check);
    receipt.summary[check.status]++;
    receipt.summary.total++;
    if (check.status === "failed") receipt.ok = false;
  }
}

export async function appendLocalQualification(receiptPath, options) {
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  receipt.localQualification = redactLocalQualification(await collectLocalQualification(options));
  if (options?.sourceReview) appendSourceChecks(receipt, collectSourceReview());
  const temporaryPath = receiptPath + ".qualification.tmp";
  await writeFile(temporaryPath, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  await rename(temporaryPath, receiptPath);
  return receipt.localQualification.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href &&
    process.env.FLEET_MCP_LOCAL_QUALIFICATION === "enabled") {
  const receiptPath = process.argv[2];
  if (!receiptPath || process.argv.length !== 3) throw new Error("Monitor receipt path required");
  const count = await appendLocalQualification(receiptPath, {sourceReview: process.env.GITHUB_ACTIONS === "true"});
  console.log("Collected MCP CI qualification for", count, "device-local adapters");
}
