// CRAP(m) = comp^2 * (1 - cov)^3 + comp. Complexity from the TS AST, coverage from vitest's coverage-final.json.
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";

const MAX = Number(process.env.CRAP_MAX ?? 6);
const root = process.cwd();
const cov = JSON.parse(fs.readFileSync("coverage/coverage-final.json", "utf8"));

const BRANCH = new Set([
  ts.SyntaxKind.IfStatement, ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CaseClause, ts.SyntaxKind.CatchClause, ts.SyntaxKind.ConditionalExpression,
]);
const LOGICAL = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
]);
const isFn = (n) =>
  ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n) || ts.isConstructorDeclaration(n);

function complexity(fn) {
  let c = 1;
  const visit = (n) => {
    if (isFn(n)) return; // nested functions are scored separately
    if (BRANCH.has(n.kind)) c++;
    if (ts.isBinaryExpression(n) && LOGICAL.has(n.operatorToken.kind)) c++;
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(fn, visit);
  return c;
}

const rows = [];
for (const [file, data] of Object.entries(cov)) {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
  const stmts = Object.entries(data.statementMap).map(([id, loc]) => ({ loc, hit: data.s[id] > 0 }));
  const visit = (n) => {
    if (isFn(n) && n.body) {
      const start = sf.getLineAndCharacterOfPosition(n.getStart());
      const end = sf.getLineAndCharacterOfPosition(n.getEnd());
      const inside = stmts.filter(
        (s) => s.loc.start.line >= start.line + 1 && s.loc.end.line <= end.line + 1,
      );
      const covered = inside.length ? inside.filter((s) => s.hit).length / inside.length : 1;
      const comp = complexity(n);
      const crap = comp ** 2 * (1 - covered) ** 3 + comp;
      const name = (n.name && n.name.getText()) || `<anon@${start.line + 1}>`;
      rows.push({ file: path.relative(root, file), name, comp, covered, crap });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

rows.sort((a, b) => b.crap - a.crap);
for (const r of rows.slice(0, 15))
  console.log(`${r.crap.toFixed(1).padStart(6)}  cx=${r.comp}  cov=${(r.covered * 100).toFixed(0)}%  ${r.file}:${r.name}`);
const bad = rows.filter((r) => r.crap > MAX);
if (bad.length) {
  console.error(`\nCRAP gate FAILED: ${bad.length} function(s) above ${MAX}`);
  process.exit(1);
}
console.log(`\nCRAP gate passed (max allowed ${MAX}, ${rows.length} functions)`);
