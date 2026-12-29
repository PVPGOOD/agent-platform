/**
 * Self-contained Node.js script executed inside the Alpine sandbox container
 * using upstream `typescript` (TS/JS AST) and `web-tree-sitter` + `tree-sitter-wasms` (C# AST,
 * extensible to any language with a WASM grammar).
 */
export const SANDBOX_CODE_INSPECT_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");

const payload = JSON.parse(process.argv[1] || "{}");
const action = payload.action || "largest_symbols";
const targetPath = (payload.path || "").replace(/^\/+|\/+$/g, "");
const query = (payload.query || "").trim();
const kindFilter = payload.kind || "all";
const langFilter = payload.language || "auto";
const limit = Math.max(1, Math.min(100, Number(payload.limit) || 20));

const IGNORED_DIRS = new Set([
  ".git", "node_modules", "bin", "obj", "dist", "build", "out", "target",
  ".next", ".nuxt", ".venv", "venv", "__pycache__", "coverage", ".turbo", ".cache",
]);

const TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const CS_EXTS = new Set([".cs"]);

const rootDir = process.cwd();
const scanRoot = targetPath ? path.resolve(rootDir, targetPath) : rootDir;
if (!scanRoot.startsWith(rootDir)) {
  throw new Error("path 越界");
}

function collectFiles(entry) {
  const out = [];
  let st;
  try { st = fs.statSync(entry); } catch { return out; }
  if (st.isFile()) {
    const ext = path.extname(entry).toLowerCase();
    if (shouldIncludeExt(ext)) out.push(entry);
    return out;
  }
  const walk = (dir) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      if (item.isDirectory()) {
        if (!IGNORED_DIRS.has(item.name)) walk(path.join(dir, item.name));
      } else if (item.isFile()) {
        const ext = path.extname(item.name).toLowerCase();
        if (shouldIncludeExt(ext)) {
          out.push(path.join(dir, item.name));
          if (out.length >= 2500) return;
        }
      }
    }
  };
  walk(entry);
  return out;
}

function shouldIncludeExt(ext) {
  if (langFilter === "typescript") return TS_EXTS.has(ext);
  if (langFilter === "csharp") return CS_EXTS.has(ext);
  return TS_EXTS.has(ext) || CS_EXTS.has(ext);
}

const CLASS_KINDS = new Set(["class", "interface", "struct", "record", "enum", "type"]);
const FUNC_KINDS = new Set(["function", "method", "constructor"]);

function matchesKind(symKind) {
  if (kindFilter === "class") return CLASS_KINDS.has(symKind);
  if (kindFilter === "function") return FUNC_KINDS.has(symKind);
  return true;
}

function parseTsSymbols(ts, filePath, relPath, content) {
  const scriptKind = filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const symbols = [];

  const getLines = (node) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    return { startLine: start, endLine: end, lines: Math.max(1, end - start + 1) };
  };

  const visit = (node, parentName) => {
    if (ts.isClassDeclaration(node) && node.name) {
      const loc = getLines(node);
      const memberCount = node.members ? node.members.length : 0;
      symbols.push({
        name: node.name.text,
        kind: "class",
        language: "typescript",
        file: relPath,
        ...loc,
        memberCount,
        ...(parentName ? { parent: parentName } : {}),
      });
      ts.forEachChild(node, (child) => visit(child, node.name.text));
      return;
    }
    if (ts.isInterfaceDeclaration(node)) {
      const loc = getLines(node);
      symbols.push({
        name: node.name.text,
        kind: "interface",
        language: "typescript",
        file: relPath,
        ...loc,
        memberCount: node.members ? node.members.length : 0,
      });
      return;
    }
    if (ts.isEnumDeclaration(node)) {
      const loc = getLines(node);
      symbols.push({
        name: node.name.text,
        kind: "enum",
        language: "typescript",
        file: relPath,
        ...loc,
        memberCount: node.members ? node.members.length : 0,
      });
      return;
    }
    if (ts.isTypeAliasDeclaration(node)) {
      const loc = getLines(node);
      if (loc.lines >= 3 || action === "outline" || action === "find_symbol") {
        symbols.push({ name: node.name.text, kind: "type", language: "typescript", file: relPath, ...loc });
      }
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      const loc = getLines(node);
      symbols.push({
        name: node.name.text,
        kind: "function",
        language: "typescript",
        file: relPath,
        ...loc,
        ...(parentName ? { parent: parentName } : {}),
      });
      return;
    }
    if (ts.isMethodDeclaration(node) && node.name) {
      const loc = getLines(node);
      symbols.push({
        name: node.name.getText(sf),
        kind: "method",
        language: "typescript",
        file: relPath,
        ...loc,
        ...(parentName ? { parent: parentName } : {}),
      });
      return;
    }
    if (ts.isConstructorDeclaration(node)) {
      const loc = getLines(node);
      symbols.push({
        name: "constructor",
        kind: "constructor",
        language: "typescript",
        file: relPath,
        ...loc,
        ...(parentName ? { parent: parentName } : {}),
      });
      return;
    }
    if (ts.isVariableStatement(node) && !parentName) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          const loc = getLines(decl);
          symbols.push({
            name: decl.name.text,
            kind: "function",
            language: "typescript",
            file: relPath,
            ...loc,
          });
        }
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, parentName));
  };

  visit(sf, undefined);
  return symbols;
}

const CS_NODE_KIND_MAP = {
  class_declaration: "class",
  record_declaration: "record",
  struct_declaration: "struct",
  interface_declaration: "interface",
  enum_declaration: "enum",
  method_declaration: "method",
  constructor_declaration: "constructor",
};

function parseCSharpSymbols(parser, relPath, content) {
  const tree = parser.parse(content);
  const symbols = [];
  const visit = (node, parentName) => {
    const mappedKind = CS_NODE_KIND_MAP[node.type];
    if (mappedKind) {
      const nameNode = node.childForFieldName("name");
      const name = nameNode ? nameNode.text : node.type;
      const startLine = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const lines = Math.max(1, endLine - startLine + 1);
      const isContainer = CLASS_KINDS.has(mappedKind);
      let memberCount;
      if (isContainer) {
        const body = node.childForFieldName("body");
        if (body) {
          memberCount = body.namedChildren.filter((c) =>
            c.type.endsWith("_declaration") || c.type === "field_declaration" || c.type === "property_declaration"
          ).length;
        }
      }
      symbols.push({
        name,
        kind: mappedKind,
        language: "csharp",
        file: relPath,
        startLine,
        endLine,
        lines,
        ...(memberCount !== undefined ? { memberCount } : {}),
        ...(parentName ? { parent: parentName } : {}),
      });
      const nextParent = isContainer ? name : parentName;
      for (const child of node.namedChildren) {
        visit(child, nextParent);
      }
      return;
    }
    for (const child of node.namedChildren) {
      visit(child, parentName);
    }
  };
  visit(tree.rootNode, undefined);
  return symbols;
}

(async () => {
  const files = collectFiles(scanRoot);
  if (action === "references") {
    if (!query) throw new Error("references 操作需要提供 query 符号名");
    const escaped = query.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
    const re = new RegExp("\\b" + escaped + "\\b");
    const perFile = [];
    const matches = [];
    let totalMatches = 0;
    for (const full of files) {
      let content = "";
      try { content = fs.readFileSync(full, "utf8"); } catch { continue; }
      if (!content.includes(query)) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      const lines = content.split(/\r?\n/);
      let countInFile = 0;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        countInFile++;
        totalMatches++;
        if (matches.length < limit) {
          matches.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 220) });
        }
      }
      if (countInFile > 0) perFile.push({ file: rel, count: countInFile });
    }
    perFile.sort((a, b) => b.count - a.count);
    process.stdout.write(JSON.stringify({
      action,
      query,
      scannedFiles: files.length,
      scope: "代码引用，不等于定义数量",
      totalMatches,
      topFiles: perFile.slice(0, 15),
      matches,
    }));
    return;
  }

  let tsMod = null;
  let csParser = null;
  const hasTs = files.some((f) => TS_EXTS.has(path.extname(f).toLowerCase()));
  const hasCs = files.some((f) => CS_EXTS.has(path.extname(f).toLowerCase()));

  if (hasTs) {
    try {
      tsMod = require("typescript");
    } catch {
      tsMod = null;
    }
  }
  if (hasCs) {
    try {
      const Parser = require("web-tree-sitter");
      await Parser.init();
      csParser = new Parser();
      const csLang = await Parser.Language.load(
        require.resolve("tree-sitter-wasms/out/tree-sitter-c_sharp.wasm"),
      );
      csParser.setLanguage(csLang);
    } catch {
      csParser = null;
    }
  }

  function parseFallbackSymbols(relPath, content, language) {
    const symbols = [];
    const lines = content.split(/\r?\n/);
    const declRe =
      language === "csharp"
        ? /^\s*(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|async|virtual|override|extern)\s+)*(class|interface|struct|record|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/
        : /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|enum|type|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
    const arrowRe =
      /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/;
    const findBlockEnd = (startIdx) => {
      let depth = 0;
      let opened = false;
      for (let j = startIdx; j < Math.min(lines.length, startIdx + 2000); j++) {
        for (const ch of lines[j]) {
          if (ch === "{") {
            depth++;
            opened = true;
          } else if (ch === "}") {
            depth--;
            if (opened && depth <= 0) return j + 1;
          }
        }
        if (!opened && lines[j].includes(";")) return j + 1;
      }
      return startIdx + 1;
    };
    for (let i = 0; i < lines.length; i++) {
      const m = declRe.exec(lines[i]);
      if (m) {
        const kind = m[1];
        const name = m[2];
        const endLine = findBlockEnd(i);
        symbols.push({
          name,
          kind,
          language,
          file: relPath,
          startLine: i + 1,
          endLine,
          lines: Math.max(1, endLine - i),
        });
        continue;
      }
      if (language === "typescript") {
        const am = arrowRe.exec(lines[i]);
        if (am) {
          const endLine = findBlockEnd(i);
          symbols.push({
            name: am[1],
            kind: "function",
            language,
            file: relPath,
            startLine: i + 1,
            endLine,
            lines: Math.max(1, endLine - i),
          });
        }
      }
    }
    return symbols;
  }

  const allSymbols = [];
  for (const full of files) {
    let content = "";
    try { content = fs.readFileSync(full, "utf8"); } catch { continue; }
    if (content.length > 1024 * 1024) continue;
    const rel = path.relative(rootDir, full).replace(/\\/g, "/");
    const ext = path.extname(full).toLowerCase();
    try {
      if (TS_EXTS.has(ext)) {
        allSymbols.push(
          ...(tsMod ? parseTsSymbols(tsMod, full, rel, content) : parseFallbackSymbols(rel, content, "typescript")),
        );
      } else if (CS_EXTS.has(ext)) {
        allSymbols.push(
          ...(csParser ? parseCSharpSymbols(csParser, rel, content) : parseFallbackSymbols(rel, content, "csharp")),
        );
      }
    } catch {
      // skip unparseable file
    }
  }

  const filtered = allSymbols.filter((s) => matchesKind(s.kind));

  if (action === "largest_symbols") {
    filtered.sort((a, b) => b.lines - a.lines);
    process.stdout.write(JSON.stringify({
      action,
      kind: kindFilter,
      scannedFiles: files.length,
      totalSymbols: filtered.length,
      items: filtered.slice(0, limit),
    }));
    return;
  }

  if (action === "find_symbol") {
    if (!query) throw new Error("find_symbol 操作需要提供 query 符号名");
    const lower = query.toLowerCase();
    const exact = [];
    const partial = [];
    for (const s of filtered) {
      const nameLower = s.name.toLowerCase();
      if (nameLower === lower) exact.push(s);
      else if (nameLower.includes(lower)) partial.push(s);
    }
    const combined = [...exact, ...partial];
    process.stdout.write(JSON.stringify({
      action,
      query,
      scannedFiles: files.length,
      scope: "仅匹配解析出的符号定义，零命中不能排除引用、字符串或其他命名的实现。",
      totalMatches: combined.length,
      items: combined.slice(0, limit),
    }));
    return;
  }

  // outline
  const byFile = new Map();
  for (const s of filtered) {
    if (!byFile.has(s.file)) byFile.set(s.file, []);
    byFile.get(s.file).push({
      name: s.name,
      kind: s.kind,
      startLine: s.startLine,
      endLine: s.endLine,
      lines: s.lines,
      ...(s.memberCount !== undefined ? { memberCount: s.memberCount } : {}),
      ...(s.parent ? { parent: s.parent } : {}),
    });
  }
  const outlines = [...byFile.entries()].slice(0, limit).map(([file, symbols]) => ({
    file,
    symbolCount: symbols.length,
    symbols: symbols.slice(0, 60),
  }));
  process.stdout.write(JSON.stringify({
    action: "outline",
    scannedFiles: files.length,
    filesWithSymbols: byFile.size,
    outlines,
  }));
})().catch((err) => {
  process.stderr.write(String(err && err.message ? err.message : err));
  process.exit(1);
});
`;
