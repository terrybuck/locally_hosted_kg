import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const pkgDir = path.join(root, "packages", "kg-cli");
const distDir = path.join(pkgDir, "dist");
const entryFile = path.join(distDir, "index.js");
const outFile = path.join(distDir, "kg.mjs");

if (!fs.existsSync(entryFile)) {
  throw new Error(`Compiled entrypoint not found: ${entryFile}. Run tsc first.`);
}

const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const orderedFiles = [];
const visited = new Set();

function parseJs(filePath) {
  const code = fs.readFileSync(filePath, "utf8");
  return { code, sf: ts.createSourceFile(filePath, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS) };
}

function collectDeps(filePath) {
  if (visited.has(filePath)) return;
  visited.add(filePath);
  const { sf } = parseJs(filePath);
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (spec.startsWith(".")) {
        const resolved = path.resolve(path.dirname(filePath), spec);
        collectDeps(resolved);
      }
    }
  }
  orderedFiles.push(filePath);
}

collectDeps(entryFile);

// Map<moduleSpecifier, { defaultName?: string, named: Set<string> }>
const nodeImports = new Map();
const seenTopLevelNames = new Map();
const moduleChunks = [];

function recordTopLevelName(name, relFile) {
  if (!name) return;
  const prev = seenTopLevelNames.get(name);
  if (prev) {
    throw new Error(`Top-level symbol collision in kg-cli bundle: "${name}" defined in both ${prev} and ${relFile}`);
  }
  seenTopLevelNames.set(name, relFile);
}

function collectStatementNames(stmt, relFile) {
  if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
    recordTopLevelName(stmt.name.text, relFile);
  } else if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name)) {
        recordTopLevelName(decl.name.text, relFile);
      }
    }
  }
}

function addNodeImport(stmt) {
  const spec = stmt.moduleSpecifier.text;
  if (!spec.startsWith("node:")) {
    throw new Error(`kg-cli bundle must stay zero-dependency; disallowed external import "${spec}"`);
  }
  const entry = nodeImports.get(spec) ?? { defaultName: undefined, named: new Set() };
  const clause = stmt.importClause;
  if (clause?.name) {
    if (entry.defaultName && entry.defaultName !== clause.name.text) {
      throw new Error(`Conflicting default import names for ${spec}: ${entry.defaultName} vs ${clause.name.text}`);
    }
    entry.defaultName = clause.name.text;
  }
  if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    for (const el of clause.namedBindings.elements) {
      const item = el.propertyName ? `${el.propertyName.text} as ${el.name.text}` : el.name.text;
      entry.named.add(item);
    }
  }
  nodeImports.set(spec, entry);
}

function stripExportKeyword(stmt, code) {
  const raw = code.slice(stmt.getStart(), stmt.getEnd());
  const hasExport = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  return hasExport ? raw.replace(/^export\s+/, "") : raw;
}

for (const filePath of orderedFiles) {
  const relFile = path.relative(distDir, filePath).replace(/\\/g, "/");
  const { code, sf } = parseJs(filePath);
  const parts = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (!stmt.moduleSpecifier.text.startsWith(".")) {
        addNodeImport(stmt);
      }
      continue;
    }
    if (ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt)) {
      continue;
    }
    collectStatementNames(stmt, relFile);
    let text = stripExportKeyword(stmt, code);
    if (relFile === "version.js") {
      text = text.replace(
        /const KG_CLI_VERSION = "[^"]+";/,
        `const KG_CLI_VERSION = ${JSON.stringify(pkgJson.version)};`,
      );
    }
    parts.push(text);
  }
  moduleChunks.push(`// --- ${relFile} ---\n${parts.join("\n")}`);
}

const importLines = [...nodeImports.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([spec, info]) => {
    const namedPart = info.named.size > 0 ? `{ ${[...info.named].sort().join(", ")} }` : "";
    if (info.defaultName && namedPart) return `import ${info.defaultName}, ${namedPart} from "${spec}";`;
    if (info.defaultName) return `import ${info.defaultName} from "${spec}";`;
    return `import ${namedPart} from "${spec}";`;
  });

const bundle = [
  "#!/usr/bin/env node",
  `// @repo-graphs/kg-cli v${pkgJson.version} (self-contained single-file ESM bundle)`,
  ...importLines,
  "",
  ...moduleChunks,
  "",
].join("\n");

// Syntax-validate emitted ESM bundle before writing
const parsedCheck = ts.createSourceFile(outFile, bundle, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
if (parsedCheck.parseDiagnostics && parsedCheck.parseDiagnostics.length > 0) {
  throw new Error(`Bundled kg.mjs has syntax errors: ${parsedCheck.parseDiagnostics[0].messageText}`);
}

fs.writeFileSync(outFile, bundle, { mode: 0o755 });
fs.chmodSync(outFile, 0o755);
console.log(`[bundle-kg-cli] Emitted ${path.relative(root, outFile)} (${bundle.length} bytes, ${orderedFiles.length} modules)`);
