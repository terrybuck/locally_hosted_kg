import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const root = process.cwd();
const errors = [];

function walkTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

// 1. Zero circular ES module imports across packages/*/src/**/*.ts
function checkNoCircularImports() {
  const pkgRoot = path.join(root, "packages");
  const files = [];
  for (const pkg of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (pkg.isDirectory()) {
      walkTsFiles(path.join(pkgRoot, pkg.name, "src"), files);
    }
  }

  const graph = new Map();
  for (const file of files) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
    const deps = [];
    const visit = (node) => {
      let spec = null;
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        spec = node.moduleSpecifier.text;
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        spec = node.moduleSpecifier.text;
      }
      if (spec && spec.startsWith(".")) {
        const resolvedBase = path.resolve(path.dirname(file), spec.replace(/\.js$/, ".ts"));
        if (fs.existsSync(resolvedBase)) {
          deps.push(resolvedBase);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    graph.set(file, deps);
  }

  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      const s = state.get(dep) ?? 0;
      if (s === 1) {
        const cycleStart = stack.indexOf(dep);
        const cycle = [...stack.slice(cycleStart), dep].map((f) => path.relative(root, f));
        errors.push(`Circular ES module import detected: ${cycle.join(" -> ")}`);
      } else if (s === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const file of files.sort()) {
    if ((state.get(file) ?? 0) === 0) {
      dfs(file);
    }
  }
  console.log(`[invariants] Checked ${files.length} source files for circular ES imports`);
}

// 2. Verify docker-compose.yml binds every published port strictly to 127.0.0.1:
function checkDockerComposePorts() {
  const composePath = path.join(root, "docker-compose.yml");
  if (!fs.existsSync(composePath)) {
    errors.push("docker-compose.yml not found");
    return;
  }
  const lines = fs.readFileSync(composePath, "utf8").split(/\r?\n/);
  let inPorts = false;
  let portsIndent = -1;
  let checkedPorts = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.search(/\S/);

    if (inPorts) {
      if (indent <= portsIndent && !trimmed.startsWith("-")) {
        inPorts = false;
      } else if (trimmed.startsWith("-")) {
        const binding = trimmed.slice(1).trim().replace(/^["']|["']$/g, "");
        checkedPorts++;
        if (!binding.startsWith("127.0.0.1:")) {
          errors.push(
            `docker-compose.yml:${i + 1}: published port '${binding}' must bind strictly to 127.0.0.1:`,
          );
        }
        continue;
      }
    }

    if (/^ports\s*:\s*$/.test(trimmed)) {
      inPorts = true;
      portsIndent = indent;
    }
  }

  if (checkedPorts === 0) {
    errors.push("docker-compose.yml: expected at least one published port binding");
  }
  console.log(`[invariants] Verified ${checkedPorts} published port binding(s) in docker-compose.yml`);
}

// 3. Static check verifying cypherRead invokes assertReadOnlyCypher & readOnly=true -> roQuery
function checkCypherReadInvariant() {
  const queriesPath = path.join(root, "packages/core/src/queries.ts");
  const storePath = path.join(root, "packages/core/src/store.ts");

  const queriesSf = ts.createSourceFile(
    queriesPath,
    fs.readFileSync(queriesPath, "utf8"),
    ts.ScriptTarget.ES2022,
    true,
  );

  let foundCypherRead = false;
  let invokesGuard = false;
  let invokesReadOnlyQueryRows = false;

  const inspectCypherRead = (node) => {
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(queriesSf);
      if (exprText === "assertReadOnlyCypher") {
        invokesGuard = true;
      }
      if (exprText.endsWith(".queryRows") && node.arguments.length >= 4) {
        if (node.arguments[3].kind === ts.SyntaxKind.TrueKeyword) {
          invokesReadOnlyQueryRows = true;
        }
      }
    }
    ts.forEachChild(node, inspectCypherRead);
  };

  ts.forEachChild(queriesSf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "cypherRead") {
      foundCypherRead = true;
      inspectCypherRead(node);
    }
  });

  if (!foundCypherRead) {
    errors.push("packages/core/src/queries.ts: function cypherRead not found");
  } else {
    if (!invokesGuard) {
      errors.push("cypherRead must call assertReadOnlyCypher(query)");
    }
    if (!invokesReadOnlyQueryRows) {
      errors.push("cypherRead must call store.queryRows with readOnly = true");
    }
  }

  const storeSf = ts.createSourceFile(
    storePath,
    fs.readFileSync(storePath, "utf8"),
    ts.ScriptTarget.ES2022,
    true,
  );
  let foundQueryRows = false;
  let usesRoQuery = false;

  const inspectQueryRows = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(storeSf).endsWith(".roQuery")) {
      usesRoQuery = true;
    }
    ts.forEachChild(node, inspectQueryRows);
  };

  const findQueryRows = (node) => {
    if (ts.isMethodDeclaration(node) && node.name.getText(storeSf) === "queryRows") {
      foundQueryRows = true;
      inspectQueryRows(node);
    }
    ts.forEachChild(node, findQueryRows);
  };
  findQueryRows(storeSf);

  if (!foundQueryRows || !usesRoQuery) {
    errors.push("GraphStore.queryRows must execute roQuery when readOnly is true");
  }
  console.log("[invariants] Verified cypherRead -> assertReadOnlyCypher + readOnly=true -> roQuery");
}

function validateGraphLogDir(GraphEventSchema, graphName, dirPath, relPrefix) {
  const eventsPath = path.join(dirPath, "events.jsonl");
  const snapshotPath = path.join(dirPath, "snapshot.json");
  const relEvents = `${relPrefix}/events.jsonl`;
  const relSnapshot = `${relPrefix}/snapshot.json`;

  if (!fs.existsSync(eventsPath)) {
    errors.push(`${relEvents} not found`);
    return;
  }
  if (!fs.existsSync(snapshotPath)) {
    errors.push(`${relSnapshot} not found`);
    return;
  }

  const lines = fs
    .readFileSync(eventsPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  for (let i = 0; i < lines.length; i++) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      errors.push(`${relEvents}:${i + 1}: invalid JSON (${err.message})`);
      continue;
    }
    const res = GraphEventSchema.safeParse(parsed);
    if (!res.success) {
      errors.push(`${relEvents}:${i + 1}: schema violation (${res.error.message})`);
      continue;
    }
    if (res.data.seq !== i + 1) {
      errors.push(`${relEvents}:${i + 1}: expected seq ${i + 1}, got ${res.data.seq}`);
    }
    if (res.data.graph !== graphName) {
      errors.push(`${relEvents}:${i + 1}: expected graph '${graphName}', got '${res.data.graph}'`);
    }
  }

  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  if (snapshot.last_seq !== lines.length) {
    errors.push(
      `${relSnapshot} last_seq (${snapshot.last_seq}) does not match events.jsonl count (${lines.length})`,
    );
  }
  console.log(
    `[invariants] Verified ${relEvents} (${lines.length} valid events, seq 1..${lines.length}) matches snapshot.json`,
  );
}

// 4. Verify every graph under graphs/<name>/ and repo-local .kg/ has gap-free seq 1..N, valid Zod schema, and matching snapshot.json
async function checkAllGraphLogs() {
  const schemaDistPath = path.join(root, "packages/core/dist/schema.js");
  if (!fs.existsSync(schemaDistPath)) {
    errors.push("packages/core/dist/schema.js not found — run `npm run build` before `npm run invariants`");
    return;
  }
  const { GraphEventSchema } = await import(pathToFileURL(schemaDistPath).href);

  let validatedCount = 0;

  const graphsRoot = path.join(root, "graphs");
  if (!fs.existsSync(graphsRoot)) {
    errors.push("graphs/ directory not found");
  } else {
    const graphDirs = fs
      .readdirSync(graphsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    for (const graphName of graphDirs) {
      validateGraphLogDir(
        GraphEventSchema,
        graphName,
        path.join(graphsRoot, graphName),
        `graphs/${graphName}`,
      );
      validatedCount++;
    }
  }

  const dotKgDir = path.join(root, ".kg");
  const dotKgConfig = path.join(dotKgDir, "config.json");
  if (fs.existsSync(dotKgConfig)) {
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(dotKgConfig, "utf8"));
    } catch (err) {
      errors.push(`.kg/config.json: invalid JSON (${err.message})`);
      return;
    }
    if (typeof cfg?.graph !== "string" || !cfg.graph) {
      errors.push(".kg/config.json: missing valid string 'graph' field");
      return;
    }
    validateGraphLogDir(GraphEventSchema, cfg.graph, dotKgDir, ".kg");
    validatedCount++;
  }

  if (validatedCount === 0) {
    errors.push("No graph logs found under graphs/<name>/ or .kg/");
  }
}

checkNoCircularImports();
checkDockerComposePorts();
checkCypherReadInvariant();
await checkAllGraphLogs();

if (errors.length > 0) {
  console.error(`\nInvariants gate FAILED (${errors.length} violation(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("\nInvariants gate passed (all 4 deterministic checks OK)");
