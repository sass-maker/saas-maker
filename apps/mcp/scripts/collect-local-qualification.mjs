import { readFile, rename, writeFile } from "node:fs/promises";
import { collectLocalQualification, redactLocalQualification } from "./local-qualification.mjs";

if (process.env.FLEET_MCP_LOCAL_QUALIFICATION === "enabled") {
  const receiptPath = process.argv[2];
  if (!receiptPath || process.argv.length !== 3) throw new Error("Monitor receipt path required");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  receipt.localQualification = redactLocalQualification(await collectLocalQualification());
  const temporaryPath = receiptPath + ".qualification.tmp";
  await writeFile(temporaryPath, JSON.stringify(receipt));
  await rename(temporaryPath, receiptPath);
  console.log("Collected MCP CI qualification for", receipt.localQualification.length, "device-local adapters");
}
