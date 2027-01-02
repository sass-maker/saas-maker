// Never execute sibling code. Read Git objects for tracked source files only.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const json = path => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const owners = json("apps/mcp/capability-owners.json");
const projects = json("catalog/generated/public.json").directory;
const rules = json("apps/mcp/fleet-sources.json");

export function validate(directory, policies, connections) {
  const ids = new Set(directory.map(p => p.id));
  const bound = new Set();
  if (!ids.size || ids.size !== directory.length) throw Error("Missing or duplicate projects");
  for (const {id, repositoryUrl} of directory) {
    const rule = policies[id];
    if (!/^[a-z0-9-]+$/.test(id) || !rule || !/^[\w.-]+\/[\w.-]+$/.test(rule.repo) ||
        (repositoryUrl && repositoryUrl !== "https://github.com/" + rule.repo)) {
      throw Error(id + ": missing or incorrect source owner");
    }
    for (const [key, path] of Object.entries(rule.connections)) {
      if (connections[key]?.owner !== rule.repo || key.startsWith("gateway/") || bound.has(key) || !path) {
        throw Error(key + ": invalid or duplicate source binding");
      }
      bound.add(key);
    }
  }
  for (const id of Object.keys(policies)) if (!ids.has(id)) throw Error("Stale project " + id);
  for (const key of Object.keys(connections)) {
    if (!key.startsWith("gateway/") && !bound.has(key)) throw Error("Uncovered connection " + key);
  }
}

const source = /\.(?:[cm]?[jt]sx?|py|swift|rs|go|rb|java|kt|cs|php|scala|ex|exs|cpp|lua|dart)$/i;
const skip = /(?:^|\/)(?:__tests__|tests?|fixtures?|vendor|node_modules|dist|build|coverage|\.build|[^/]+Tests)\/|(?:^|\/)(?:tests?\.|test_|smoke\.)|[-.](?:test|fixture)-|[.-](?:test|spec|min|d)\.|(?:secret|credential|\.env|production.config)/i;
const protocol = /tools\/(?:list|call)\b/;
const registration = /\b(?:McpServer|FastMCP|ListToolsRequestSchema|CallToolRequestSchema|list_tools|registerTool|register_tool|addTool|add_tool)\b|\b(?:server|mcp)\.tool\s*\(|@\w+\.tool\s*\(/;
export function eligible(path) {
  return source.test(path) && !skip.test(path) && !path.startsWith("apps/mcp/scripts/fleet-sources");
}

export function records(id, rule, files) {
  const required = new Set([...Object.values(rule.connections), ...rule.catalogs]);
  const rows = [id + " " + rule.repo];
  for (const [key, path] of Object.entries(rule.connections)) rows.push(id + " " + key + " -> " + path);
  for (const {path, oid, text} of files) {
    if (required.delete(path) || registration.test(text)) {
      rows.push([id, path, oid].join(" "));
    } else if (protocol.test(text)) {
      // Clients can mention the protocol. Watch those lines, not unrelated UI.
      const lines = text.split("\n").filter(line => protocol.test(line)).map(line => line.trim());
      rows.push([id, path, "protocol", createHash("sha256").update(lines.join("\n")).digest("hex")].join(" "));
    }
  }
  if (required.size) throw Error(id + ": missing catalog " + [...required].join(", "));
  return rows.sort();
}

function git(repo, args, input) {
  return execFileSync("git", ["-C", repo, ...args], {
    input, maxBuffer: 128 * 1024 * 1024, timeout: 90000,
  });
}

function scan(repo, ref, remote) {
  const tree = git(repo, ["ls-tree", "-rz", ref]).toString().split("\0");
  const files = [];
  for (const line of tree) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(line);
    if (match && eligible(match[2])) files.push({path:match[2], oid:match[1]});
  }
  if (!files.length) throw Error("No source files in " + repo);
  const input = files.map(file => file.oid + "\n").join("");
  // One batch for the selected blobs, regardless of repository size.
  if (remote) git(repo, ["fetch", "--quiet", "--refetch", "--no-filter", "--no-tags", "--no-write-fetch-head", "--stdin", "origin"], input);
  const data = git(repo, ["cat-file", "--batch"], input);
  let offset = 0;
  for (const file of files) {
    const end = data.indexOf(10, offset);
    const [oid, type, size] = data.toString("ascii", offset, end).split(" ");
    if (oid !== file.oid || type !== "blob" || !/^\d+$/.test(size)) throw Error("Missing " + file.path);
    offset = end + 1 + Number(size);
    if (data[offset++] !== 10) throw Error("Incomplete " + file.path);
    file.text = data.toString("utf8", end + 1, offset - 1);
  }
  return files;
}

export function compare(actual, reviewed) {
  const before = new Set(reviewed);
  const after = new Set(actual);
  if (before.size !== reviewed.length || after.size !== actual.length) throw Error("Duplicate MCP source record");
  const changes = [...reviewed.filter(x => !after.has(x)).map(x => "- " + x),
    ...actual.filter(x => !before.has(x)).map(x => "+ " + x)];
  if (changes.length) throw Error("Review MCP source changes before editing fleet-sources.lock\n" + changes.join("\n"));
}

export function sourceChecks(ids, actual, reviewed) {
  return ids.map(id => {
    const row = {plugin:"saas-maker", id:"source-review-" + id};
    const belongs = line => line.startsWith(id + " ");
    try {
      if (!actual.some(belongs)) throw Error("Missing project");
      compare(actual.filter(belongs), reviewed.filter(belongs));
      return {...row, status:"passed"};
    } catch {
      return {...row, status:"failed", errorCode:"source_review_required"};
    }
  });
}

export function checkFleet(args, report = false) {
  validate(projects, rules, owners);
  const [mode, directory, candidate, checkout] = args;
  if (!directory || (args.length !== 2 && !(args.length === 4 && mode === "--local" && Object.hasOwn(rules, candidate))) || !["--public", "--local"].includes(mode)) throw Error("Use --local FLEET_ROOT or --public EMPTY_RUNNER_DIRECTORY");
  const local = mode === "--local";
  const paths = new Map();
  if (local) {
    const catalog = JSON.parse(readFileSync(resolve(directory, "app-health/local/fleet-owner/catalog/projects.json"), "utf8"));
    for (const p of catalog.projects.filter(p => p.lifecycle.portfolioStatus === "active")) {
      if (p.repositories.visibility === "private") {
        console.warn("Private project excluded from public review. Verify its source in private CI.");
        continue;
      }
      if (p.repositories.visibility !== "public") throw Error("Unknown project visibility");
      paths.set(p.id, p.repositories.localPath);
    }
    if (paths.size !== projects.length || projects.some(p => !paths.has(p.id))) throw Error("Active catalog differs from public projection");
  }
  const actual = [];
  for (const {id} of projects) {
    const rule = rules[id];
    const own = id === "saas-maker";
    const repo = id === candidate ? resolve(checkout) : own ? root : resolve(directory, local ? paths.get(id) : id);
    if (!own && !local) {
      git(directory, ["clone", "--bare", "--quiet", "--depth=1", "--filter=blob:none", "--branch=main",
        "https://github.com/" + rule.repo + ".git", repo]);
    }
    const ref = own || !local || id === candidate ? "HEAD" : "origin/main";
    if (local) {
      const url = git(repo, ["remote", "get-url", "origin"]).toString().trim();
      if (!url.replace(/\.git$/, "").endsWith("/" + rule.repo) && !url.replace(/\.git$/, "").endsWith(":" + rule.repo)) {
        throw Error(id + ": unexpected checkout");
      }
    }
    const rows = records(id, rule, scan(repo, ref, !own && !local));
    console.log(id, git(repo, ["rev-parse", ref]).toString().trim(), rows.length - 1 - Object.keys(rule.connections).length, "tracked files");
    actual.push(...rows);
  }
  const reviewed = readFileSync(new URL("../fleet-sources.lock", import.meta.url), "utf8").trimEnd().split("\n");
  if (report) return sourceChecks(projects.map(p => p.id), actual, reviewed);
  compare(actual.sort(), reviewed);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--report") console.log(JSON.stringify(checkFleet(["--public", process.argv[3]], true)));
  else checkFleet(process.argv.slice(2));
}
