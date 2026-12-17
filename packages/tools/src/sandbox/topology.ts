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
