/**
 * Self-contained Node.js script executed inside the Alpine sandbox container
 * via `docker exec -w /workspace/<cwd> <container> node -e <script> -- <maxDepth> <maxEntries> <includeMermaid>`.
 * Produces a compact JSON topology report: directory tree, module/package nodes,
 * internal dependency edges, Mermaid flowchart, language distribution, docs, and entry points.
 */
export const SANDBOX_TOPOLOGY_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");

const maxDepth = Math.max(1, Math.min(8, Number.parseInt(process.argv[1] || "4", 10) || 4));
const maxEntries = Math.max(20, Math.min(500, Number.parseInt(process.argv[2] || "160", 10) || 160));
const includeMermaid = (process.argv[3] || "true") !== "false";

const IGNORED_DIRS = new Set([
  ".git", "node_modules", "bin", "obj", "dist", "build", "out", "target",
  ".next", ".nuxt", ".venv", "venv", "__pycache__", ".pytest_cache",
  ".idea", ".vs", ".vscode", "coverage", ".turbo", ".cache", "packages-cache",
]);

const ENTRY_NAMES = new Set([
  "program.cs", "startup.cs", "plugin.cs", "main.ts", "main.tsx", "main.js",
  "index.ts", "index.tsx", "index.js", "app.ts", "app.tsx", "server.ts",
  "main.go", "main.py", "app.py", "manage.py", "main.rs", "lib.rs",
]);

const rootDir = process.cwd();
const rootName = path.basename(rootDir);

let totalFiles = 0;
let totalDirs = 0;
let treeLinesCount = 0;
let treeTruncated = false;
const languages = Object.create(null);
const docs = [];
const entryPoints = [];
const manifestFiles = [];
const treeLines = [rootName + "/"];
const ciWorkflows = [];
const lockfiles = [];
const binarySamples = [];
const testDirs = new Set();
let hasLicense = false;
let hasSecurityMd = false;
let hasContributing = false;
let hasChangelog = false;
let hasCodeOfConduct = false;
let hasDependabot = false;
let hasRenovate = false;
let hasGitlabCi = false;
let hasDockerfile = false;
let testFileCount = 0;
let binaryFilesCount = 0;
const LOCKFILE_NAMES = new Set([
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lockb", "bun.lock",
  "cargo.lock", "go.sum", "poetry.lock", "uv.lock", "packages.lock.json",
]);
const BINARY_EXTS = new Set([".exe", ".dll", ".so", ".dylib", ".bin", ".jar", ".war"]);
const TEST_DIR_NAMES = new Set(["test", "tests", "__tests__", "spec", "specs", "e2e", "integration"]);

function safeReadDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

function walk(dir, relDir, depth, prefix) {
  const entries = safeReadDir(dir);
  const visible = entries.filter((e) => !(e.isDirectory() && IGNORED_DIRS.has(e.name)));
  for (let i = 0; i < visible.length; i++) {
    const entry = visible[i];
    const isLast = i === visible.length - 1;
    const rel = relDir ? relDir + "/" + entry.name : entry.name;
    const full = path.join(dir, entry.name);
    const branch = isLast ? "└── " : "├── ";
    const nextPrefix = prefix + (isLast ? "    " : "│   ");

    if (entry.isDirectory()) {
      totalDirs++;
      const lowerDir = entry.name.toLowerCase();
      if (TEST_DIR_NAMES.has(lowerDir) || lowerDir.endsWith(".tests") || lowerDir.endsWith("tests")) {
        if (testDirs.size < 12) testDirs.add(rel);
      }
      if (depth <= maxDepth) {
        if (treeLinesCount < maxEntries) {
          treeLines.push(prefix + branch + entry.name + "/");
          treeLinesCount++;
        } else {
          treeTruncated = true;
        }
      }
      if (depth < 8) {
        walk(full, rel, depth + 1, nextPrefix);
      }
    } else if (entry.isFile()) {
      totalFiles++;
      const lower = entry.name.toLowerCase();
      const ext = path.extname(lower) || "(no-ext)";
      languages[ext] = (languages[ext] || 0) + 1;

      if (depth === 1) {
        if (lower === "license" || lower.startsWith("license.") || lower.startsWith("license-")) hasLicense = true;
        if (lower === "security.md") hasSecurityMd = true;
        if (lower === "contributing.md") hasContributing = true;
        if (lower === "changelog.md" || lower === "history.md") hasChangelog = true;
        if (lower === "code_of_conduct.md") hasCodeOfConduct = true;
        if (lower === ".gitlab-ci.yml") hasGitlabCi = true;
        if (lower === "dockerfile" || lower.startsWith("dockerfile.") || lower === "compose.yml" || lower === "docker-compose.yml") hasDockerfile = true;
        if (lower.includes("renovate")) hasRenovate = true;
      }
      if (rel.toLowerCase() === ".github/security.md") hasSecurityMd = true;
      if (rel.toLowerCase() === ".github/contributing.md") hasContributing = true;
      if (rel.toLowerCase() === ".github/code_of_conduct.md") hasCodeOfConduct = true;
      if (rel.toLowerCase() === ".github/dependabot.yml" || rel.toLowerCase() === ".github/dependabot.yaml") hasDependabot = true;
      if (rel.toLowerCase().startsWith(".github/workflows/") && (lower.endsWith(".yml") || lower.endsWith(".yaml"))) {
        if (ciWorkflows.length < 20) {
          let triggers = [];
          let hasTestStep = false;
          let hasReleaseStep = false;
          let hasSecurityScan = false;
          try {
            const wfRaw = fs.readFileSync(full, "utf8");
            const onInline = /^on:\s*\[([^\]]+)\]/m.exec(wfRaw);
            const inlineTokens = onInline ? onInline[1].split(",").map((t) => t.trim().toLowerCase()) : [];
            if (/\bpush\s*:/m.test(wfRaw) || inlineTokens.includes("push") || /^on:\s*push\s*$/m.test(wfRaw)) triggers.push("push");
            if (/\bpull_request\s*:/m.test(wfRaw) || inlineTokens.includes("pull_request") || /^on:\s*pull_request\s*$/m.test(wfRaw)) triggers.push("pull_request");
            if (/\bschedule\s*:/m.test(wfRaw)) triggers.push("schedule");
            if (/\bworkflow_dispatch\s*:/m.test(wfRaw) || inlineTokens.includes("workflow_dispatch")) triggers.push("manual");
            if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|check|verify|ci|lint|typecheck)\b|\bpytest\b|\bcargo\s+(test|check|clippy)\b|\bgo\s+(test|vet)\b|\bdotnet\s+test\b|\bvitest\b|\bjest\b/i.test(wfRaw)) hasTestStep = true;
            if (/\brelease\b|\btag\b|\bpublish\b|\bsoftprops\/action-gh-release\b/i.test(wfRaw)) hasReleaseStep = true;
            if (/\bcodeql\b|\bscorecard\b|\btrivy\b|\bsemgrep\b|\baudit\b|\bdependabot\b/i.test(wfRaw)) hasSecurityScan = true;
          } catch {}
          ciWorkflows.push({
            file: rel,
            ...(triggers.length ? { triggers } : {}),
            hasTestStep,
            hasReleaseStep,
            hasSecurityScan,
          });
        }
      }
      if (LOCKFILE_NAMES.has(lower) && lockfiles.length < 12) {
        lockfiles.push(rel);
      }
      if (BINARY_EXTS.has(ext)) {
        binaryFilesCount++;
        if (binarySamples.length < 8) binarySamples.push(rel);
      }
      if (
        /\.(test|spec)\.[a-z0-9]+$/i.test(lower) ||
        /^test_.*\.py$/i.test(lower) ||
        /_test\.go$/i.test(lower) ||
        /tests?\.cs$/i.test(lower) ||
        rel.split("/").some((seg) => TEST_DIR_NAMES.has(seg.toLowerCase()))
      ) {
        testFileCount++;
      }

      if (
        (lower.startsWith("readme") || lower === "agents.md" || lower === "claude.md" ||
          (lower.endsWith(".md") && (rel.startsWith("docs/") || depth <= 2))) &&
        docs.length < 24
      ) {
        docs.push(rel);
      }
      if (ENTRY_NAMES.has(lower) && depth <= 4 && entryPoints.length < 24) {
        entryPoints.push(rel);
      }
      if (
        lower.endsWith(".csproj") ||
        lower === "package.json" ||
        lower === "cargo.toml" ||
        lower === "go.mod" ||
        lower === "pyproject.toml"
      ) {
        manifestFiles.push({ rel, full, lower });
      }

      if (depth <= maxDepth) {
        if (treeLinesCount < maxEntries) {
          treeLines.push(prefix + branch + entry.name);
          treeLinesCount++;
        } else {
          treeTruncated = true;
        }
      }
    }
  }
}

walk(rootDir, "", 1, "");

const modules = [];
const moduleByRelDir = new Map();
const moduleByName = new Map();

for (const mf of manifestFiles) {
  let raw = "";
  try {
    raw = fs.readFileSync(mf.full, "utf8");
  } catch {
    continue;
  }
  const dirRel = path.posix.dirname(mf.rel);
  if (mf.lower.endsWith(".csproj")) {
    const name = path.basename(mf.rel, ".csproj");
    const tfmMatch = raw.match(/<TargetFrameworks?>([^<]+)<\/TargetFrameworks?>/i);
    const outMatch = raw.match(/<OutputType>([^<]+)<\/OutputType>/i);
    const projRefs = [];
    for (const m of raw.matchAll(/<ProjectReference\s+[^>]*Include="([^"]+)"/gi)) {
      const refRel = m[1].replace(/\\/g, "/");
      projRefs.push(path.posix.basename(refRel, ".csproj"));
    }
    const pkgRefs = [];
    for (const m of raw.matchAll(/<PackageReference\s+[^>]*Include="([^"]+)"/gi)) {
      if (pkgRefs.length < 12) pkgRefs.push(m[1]);
    }
    const mod = {
      name,
      kind: "dotnet",
      path: mf.rel,
      ...(tfmMatch ? { target: tfmMatch[1].trim() } : {}),
      ...(outMatch ? { outputType: outMatch[1].trim() } : {}),
      internalDeps: [...new Set(projRefs)],
      externalDeps: pkgRefs,
    };
    modules.push(mod);
    moduleByName.set(name, mod);
    moduleByRelDir.set(dirRel, mod);
  } else if (mf.lower === "package.json") {
    try {
      const pkg = JSON.parse(raw);
      const name = pkg.name || (dirRel === "." ? rootName : dirRel);
      const allDeps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.peerDependencies || {}) });
      const mod = {
        name,
        kind: "node",
        path: mf.rel,
        ...(pkg.private ? { private: true } : {}),
        internalDeps: [],
        externalDeps: allDeps.slice(0, 12),
        _rawDeps: allDeps,
      };
      modules.push(mod);
      moduleByName.set(name, mod);
      moduleByRelDir.set(dirRel, mod);
    } catch {}
  } else if (mf.lower === "go.mod") {
    const modMatch = raw.match(/^module\s+(\S+)/m);
    const name = modMatch ? modMatch[1] : rootName;
    const mod = { name, kind: "go", path: mf.rel, internalDeps: [], externalDeps: [] };
    modules.push(mod);
    moduleByName.set(name, mod);
  } else if (mf.lower === "cargo.toml") {
    const nameMatch = raw.match(/^\s*name\s*=\s*"([^"]+)"/m);
    const name = nameMatch ? nameMatch[1] : (dirRel === "." ? rootName : dirRel);
    const mod = { name, kind: "rust", path: mf.rel, internalDeps: [], externalDeps: [] };
    modules.push(mod);
    moduleByName.set(name, mod);
  } else if (mf.lower === "pyproject.toml") {
    const nameMatch = raw.match(/^\s*name\s*=\s*"([^"]+)"/m);
    const name = nameMatch ? nameMatch[1] : rootName;
    const mod = { name, kind: "python", path: mf.rel, internalDeps: [], externalDeps: [] };
    modules.push(mod);
    moduleByName.set(name, mod);
  }
}

// Resolve internal node workspace dependencies
for (const mod of modules) {
  if (mod._rawDeps) {
    mod.internalDeps = mod._rawDeps.filter((dep) => moduleByName.has(dep) && dep !== mod.name);
    mod.externalDeps = mod._rawDeps.filter((dep) => !moduleByName.has(dep)).slice(0, 12);
    delete mod._rawDeps;
  }
}

const edges = [];
for (const mod of modules) {
  for (const dep of mod.internalDeps) {
    edges.push({ from: mod.name, to: dep });
  }
}

const topLanguages = Object.fromEntries(
  Object.entries(languages)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12),
);

const fanIn = new Map();
const fanOut = new Map();
for (const edge of edges) {
  fanOut.set(edge.from, (fanOut.get(edge.from) || 0) + 1);
  fanIn.set(edge.to, (fanIn.get(edge.to) || 0) + 1);
}
const coreModules = modules
  .map((mod) => ({
    name: mod.name,
    kind: mod.kind,
    path: mod.path,
    dependedBy: fanIn.get(mod.name) || 0,
    dependsOn: fanOut.get(mod.name) || 0,
  }))
  .sort((a, b) => b.dependedBy - a.dependedBy || b.dependsOn - a.dependsOn)
  .slice(0, 8);

let asciiTopology = undefined;
if (modules.length > 0) {
  const lines = [];
  const adj = new Map();
  for (const edge of edges) {
    const list = adj.get(edge.from) || [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }
  const ordered = [...modules]
    .sort((a, b) => (fanIn.get(a.name) || 0) - (fanIn.get(b.name) || 0) || (fanOut.get(b.name) || 0) - (fanOut.get(a.name) || 0))
    .slice(0, 24);
  for (const mod of ordered) {
    const deps = (adj.get(mod.name) || []).slice(0, 8);
    if (deps.length > 0) {
      lines.push("[" + mod.name + "] ──▶ " + deps.join(", "));
    } else {
      lines.push("[" + mod.name + "] (leaf)");
    }
  }
  asciiTopology = lines.join("\n");
}

let mermaid = undefined;
if (includeMermaid && modules.length > 0) {
  const safeId = (s) => "n_" + s.replace(/[^a-zA-Z0-9_]/g, "_");
  const lines = ["flowchart LR"];
  for (const mod of modules.slice(0, 40)) {
    const label = mod.target ? mod.name + " (" + mod.target + ")" : mod.name;
    lines.push("  " + safeId(mod.name) + '["' + label.replace(/"/g, "'") + '"]');
  }
  for (const edge of edges.slice(0, 80)) {
    lines.push("  " + safeId(edge.from) + " --> " + safeId(edge.to));
  }
  mermaid = lines.join("\n");
}

process.stdout.write(
  JSON.stringify({
    root: rootName,
    stats: {
      totalFiles,
      totalDirs,
      treeTruncated,
      languages: topLanguages,
    },
    hygiene: {
      hasLicense,
      hasSecurityMd,
      hasContributing,
      hasChangelog,
      hasCodeOfConduct,
      hasCi: ciWorkflows.length > 0 || hasGitlabCi,
      hasGitlabCi,
      ciWorkflows,
      hasTests: testFileCount > 0 || testDirs.size > 0,
      testDirs: [...testDirs],
      testFileCount,
      hasDependabot,
      hasRenovate,
      hasDockerfile,
      lockfiles,
      binaryFilesCount,
      ...(binarySamples.length ? { binarySamples } : {}),
    },
    docs,
    entryPoints,
    coreModules,
    modules: modules.slice(0, 40),
    edges: edges.slice(0, 80),
    ...(asciiTopology ? { asciiTopology } : {}),
    ...(mermaid ? { mermaid } : {}),
    tree: treeLines.join("\n"),
  }),
);
`;
