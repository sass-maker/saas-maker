import { readFileSync } from "node:fs";
import { checkContracts, contracts, preview, registry } from "./capability-registry.mjs";

const [route, ...args] = process.argv.slice(2);
const entries = registry();
if (route) {
  console.log(JSON.stringify(preview(entries, route, args.filter(arg => arg !== "--include-gated"),
    args.includes("--include-gated")), null, 2));
} else {
  const reviewed = readFileSync(new URL("../capabilities.lock", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
  checkContracts(contracts(entries), reviewed);
  console.table(entries.map(({key, owner, dataClass, bindings}) => ({
    connection:key, owner, dataClass,
    operations:bindings ? bindings.length || "undeclared" : "external",
    tools:bindings?.length ? new Set(bindings.map(binding => binding.tool)).size : "—",
  })));
  console.log("Source contracts including staged variants. Counts are not live discovery.");
}
