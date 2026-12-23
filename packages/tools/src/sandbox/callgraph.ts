/**
 * Self-contained Node.js script executed inside the workspace (host or Alpine container)
 * to trace static module import chains or symbol call chains across TS/JS, C#, Python, Go, and Rust,
 * returning a compact ASCII call/dependency diagram with file:line anchors and zero hash noise.
 */
export const SANDBOX_CALLGRAPH_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");

const payload = JSON.parse(process.argv[1] || "{}");
const entryInput = (payload.entry || "").trim().replace(/^\/+|\/+$/g, "");
const symbolInput = (payload.symbol || "").trim();
const direction = payload.direction || "downstream";
const maxDepth = Math.max(1, Math.min(5, Number(payload.maxDepth) || 3));
const maxNodes = Math.max(8, Math.min(60, Number(payload.maxNodes) || 28));

const IGNORED_DIRS = new Set([
  ".git", "node_modules", "bin", "obj", "dist", "build", "out", "target",
  ".next", ".nuxt", ".venv", "venv", "__pycache__", ".pytest_cache",
  ".idea", ".vs", ".vscode", "coverage", ".turbo", ".cache",
]);

const CODE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs",
  ".cs", ".py", ".go", ".rs",
]);

const ENTRY_BASENAMES = new Set([
  "main.ts", "main.tsx", "main.js", "index.ts", "index.js", "app.ts", "server.ts",
  "program.cs", "startup.cs", "plugin.cs", "main.go", "main.py", "app.py", "main.rs", "lib.rs",
]);

const KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "throw", "await", "new",
  "typeof", "instanceof", "import", "export", "function", "class", "const", "let", "var",
  "async", "def", "fn", "func", "pub", "public", "private", "protected", "internal",
  "static", "void", "string", "number", "boolean", "true", "false", "null", "undefined",
  "console", "log", "warn", "error", "push", "map", "filter", "reduce", "forEach", "slice",
  "join", "split", "trim", "includes", "startsWith", "endsWith", "replace", "match", "test",
  "keys", "values", "entries", "parse", "stringify", "from", "isArray", "resolve", "reject",
  "all", "set", "get", "has", "delete", "add", "length", "toString", "valueOf",
]);

const rootDir = process.cwd();
const files = [];
const fileByRel = new Map();

function walk(dir, relDir, depth) {
  if (depth > 8 || files.length >= 600) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!IGNORED_DIRS.has(e.name)) walk(path.join(dir, e.name), relDir ? relDir + "/" + e.name : e.name, depth + 1);
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase();
      if (!CODE_EXTS.has(ext)) continue;
      const rel = relDir ? relDir + "/" + e.name : e.name;
      const full = path.join(dir, e.name);
      try {
        const st = fs.statSync(full);
        if (st.size > 256 * 1024) continue;
        const text = fs.readFileSync(full, "utf8");
        const rec = { rel, ext, text, lines: text.split(/\r?\n/) };
        files.push(rec);
        fileByRel.set(rel, rec);
      } catch {}
    }
  }
}

walk(rootDir, "", 1);

function resolveImportPath(fromRel, spec) {
  if (!spec.startsWith(".")) return null;
  const baseDir = path.posix.dirname(fromRel);
  const raw = path.posix.normalize(path.posix.join(baseDir, spec));
  const stripped = raw.replace(/\.(?:js|mjs|cjs|jsx)$/, "");
  const candidates = [
    raw,
    stripped + ".ts",
    stripped + ".tsx",
    stripped + ".mts",
    stripped + ".js",
    stripped + ".mjs",
    stripped + "/index.ts",
    stripped + "/index.tsx",
    stripped + "/index.js",
    raw + ".py",
    raw + "/__init__.py",
  ];
  for (const cand of candidates) {
    if (fileByRel.has(cand)) return cand;
  }
  return null;
}

function extractFileImports(rec) {
  const deps = new Set();
  const reTs = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = reTs.exec(rec.text)) !== null) {
    const spec = m[1] || m[2];
    if (!spec) continue;
    const resolved = resolveImportPath(rec.rel, spec);
    if (resolved && resolved !== rec.rel) deps.add(resolved);
  }
  if (rec.ext === ".py") {
    const rePy = /^\s*from\s+(\.+[A-Za-z0-9_.]*)\s+import/gm;
    while ((m = rePy.exec(rec.text)) !== null) {
      const dots = m[1].match(/^\.+/)[0].length;
      const rest = m[1].slice(dots).replace(/\./g, "/");
      let base = path.posix.dirname(rec.rel);
      for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
      const target = rest ? path.posix.join(base, rest) : base;
      for (const cand of [target + ".py", target + "/__init__.py"]) {
        if (fileByRel.has(cand) && cand !== rec.rel) deps.add(cand);
      }
    }
  }
  return [...deps].sort();
}

function renderAsciiTree(roots, childrenOf, labelOf, depthLimit, nodeLimit) {
  const lines = [];
  let emitted = 0;
  let truncated = false;

  function visit(id, prefix, isLast, depth, ancestors) {
    if (emitted >= nodeLimit) {
      truncated = true;
      return;
    }
    emitted++;
    const label = labelOf(id);
    const marker = depth === 0 ? "" : prefix + (isLast ? "└── " : "├── ");
    if (ancestors.has(id)) {
      lines.push(marker + label + " (cycle)");
      return;
    }
    const nextAnc = new Set(ancestors);
    nextAnc.add(id);
    const kids = depth < depthLimit ? childrenOf(id) : [];
    const suffix = depth >= depthLimit && childrenOf(id).length > 0 ? " ..." : "";
    lines.push(marker + label + suffix);
    const childPrefix = depth === 0 ? "" : prefix + (isLast ? "    " : "│   ");
    for (let i = 0; i < kids.length; i++) {
      if (emitted >= nodeLimit) {
        truncated = true;
        break;
      }
      visit(kids[i], childPrefix, i === kids.length - 1, depth + 1, nextAnc);
    }
  }

  for (const r of roots) {
    if (emitted >= nodeLimit) {
      truncated = true;
      break;
    }
    visit(r, "", true, 0, new Set());
  }
  return { ascii: lines.join("\n"), nodes: emitted, truncated };
}

if (symbolInput) {
  // Symbol call chain mode: index function/class/method definitions across repo.
  const defs = new Map();
  const defPatterns = [
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)\s*=>/,
    /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/,
    /^\s*(?:public|private|protected|internal|static|async|override|virtual|\s)+\s+[A-Za-z0-9_<>,?\[\]]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
    /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
    /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
    /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/,
    /^\s*(?:public|private|protected|async|static|\s)*([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/,
  ];

  for (const rec of files) {
    for (let i = 0; i < rec.lines.length; i++) {
      const line = rec.lines[i];
      for (const re of defPatterns) {
        const m = re.exec(line);
        if (!m) continue;
        const name = m[1];
        if (!name || KEYWORDS.has(name) || name.length < 2) continue;
        if (!defs.has(name)) {
          // Capture a bounded body slice (~60 lines or balanced braces) to extract callees.
          const bodyLines = rec.lines.slice(i, Math.min(rec.lines.length, i + 70));
          defs.set(name, { name, file: rec.rel, line: i + 1, body: bodyLines.join("\n") });
        }
        break;
      }
    }
  }

  const allDefNames = new Set(defs.keys());
  const downstream = new Map();
  const upstream = new Map();

  for (const [name, info] of defs.entries()) {
    const callees = new Set();
    const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    let m;
    while ((m = callRe.exec(info.body)) !== null) {
      const callee = m[1];
      if (callee !== name && allDefNames.has(callee) && !KEYWORDS.has(callee)) {
        callees.add(callee);
      }
    }
    const list = [...callees].slice(0, 12);
    downstream.set(name, list);
    for (const c of list) {
      const callers = upstream.get(c) || [];
      if (callers.length < 12) callers.push(name);
      upstream.set(c, callers);
    }
  }

  const exact = defs.get(symbolInput);
  const rootSymbols = exact
    ? [exact.name]
    : [...defs.keys()].filter((k) => k.toLowerCase().includes(symbolInput.toLowerCase())).slice(0, 3);

  if (rootSymbols.length === 0) {
    process.stdout.write(JSON.stringify({
      mode: "symbol",
      symbol: symbolInput,
      found: false,
      note: "未在代码文件中定位到该符号定义，可改用 entry 追踪文件导入链或用 sandbox_code_inspect 检索",
    }));
    process.exit(0);
  }

  const labelOf = (name) => {
    const d = defs.get(name);
    return d ? name + " (" + d.file + ":" + d.line + ")" : name;
  };
  const out = {
    mode: "symbol",
    symbol: symbolInput,
    found: true,
    direction,
    roots: rootSymbols.map((n) => ({ name: n, file: defs.get(n).file, line: defs.get(n).line })),
  };
  if (direction === "downstream" || direction === "both") {
    const down = renderAsciiTree(rootSymbols, (n) => downstream.get(n) || [], labelOf, maxDepth, maxNodes);
    out.asciiDownstream = down.ascii;
    if (down.truncated) out.truncated = true;
  }
  if (direction === "upstream" || direction === "both") {
    const up = renderAsciiTree(rootSymbols, (n) => upstream.get(n) || [], labelOf, maxDepth, maxNodes);
    out.asciiUpstream = up.ascii;
    if (up.truncated) out.truncated = true;
  }
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

// Module / File import chain mode
const forward = new Map();
const backward = new Map();
for (const rec of files) {
  const deps = extractFileImports(rec);
  forward.set(rec.rel, deps);
  for (const dep of deps) {
    const list = backward.get(dep) || [];
    list.push(rec.rel);
    backward.set(dep, list);
  }
}

let roots = [];
if (entryInput) {
  if (fileByRel.has(entryInput)) {
    roots = [entryInput];
  } else {
    roots = files
      .map((f) => f.rel)
      .filter((rel) => rel === entryInput || rel.endsWith("/" + entryInput) || rel.includes(entryInput))
      .slice(0, 3);
  }
} else {
  const isTestOrExample = (rel) => /(?:^|\/)(?:tests?|specs?|__tests__|examples?|samples?|fixtures?|benchmarks?)\//i.test(rel);
  const srcFiles = files.filter((f) => !isTestOrExample(f.rel));
  const pool = srcFiles.length > 0 ? srcFiles : files;
  roots = pool
    .filter((f) => ENTRY_BASENAMES.has(path.posix.basename(f.rel).toLowerCase()) || /plugin\.cs$/i.test(f.rel))
    .sort((a, b) => (forward.get(b.rel)?.length || 0) - (forward.get(a.rel)?.length || 0))
    .slice(0, 4)
    .map((f) => f.rel);
  if (!roots.length) {
    roots = pool
      .sort((a, b) => (forward.get(b.rel)?.length || 0) - (forward.get(a.rel)?.length || 0))
      .slice(0, 3)
      .map((f) => f.rel);
  }
}

const coreFiles = [...backward.entries()]
  .map(([file, callers]) => ({ file, importedBy: callers.length, imports: (forward.get(file) || []).length }))
  .sort((a, b) => b.importedBy - a.importedBy)
  .slice(0, 8);

const out = {
  mode: "module",
  root: path.basename(rootDir),
  scannedFiles: files.length,
  direction,
  roots,
  coreFiles,
};
if (direction === "downstream" || direction === "both") {
  const down = renderAsciiTree(roots, (rel) => forward.get(rel) || [], (rel) => rel, maxDepth, maxNodes);
  out.asciiDownstream = down.ascii;
  if (down.truncated) out.truncated = true;
}
if (direction === "upstream" || direction === "both") {
  const up = renderAsciiTree(roots, (rel) => (backward.get(rel) || []).sort(), (rel) => rel, maxDepth, maxNodes);
  out.asciiUpstream = up.ascii;
  if (up.truncated) out.truncated = true;
}
process.stdout.write(JSON.stringify(out));
`;
