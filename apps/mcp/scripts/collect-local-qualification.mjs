import { readFile, rename, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { collectLocalQualification, redactLocalQualification } from "./local-qualification.mjs";

export async function appendLocalQualification(receiptPath, options) {
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  receipt.localQualification = redactLocalQualification(await collectLocalQualification(options));
  const temporaryPath = receiptPath + ".qualification.tmp";
  await writeFile(temporaryPath, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  await rename(temporaryPath, receiptPath);
  return receipt.localQualification.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href &&
    process.env.FLEET_MCP_LOCAL_QUALIFICATION === "enabled") {
  const receiptPath = process.argv[2];
  if (!receiptPath || process.argv.length !== 3) throw new Error("Monitor receipt path required");
  const count = await appendLocalQualification(receiptPath);
  console.log("Collected MCP CI qualification for", count, "device-local adapters");
}
