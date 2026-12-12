import { describe, expect, it } from "vitest";
import {
  buildToolArguments,
  coerceValueForSchema,
  parseArgv,
  parseJsonInputObject,
} from "./args.js";
import { resolveCommandSpec } from "./commands.js";
import { KgCliError } from "./types.js";

describe("kg-cli argument parsing and schema coercion", () => {
  it("parses defaults from env and TTY state", () => {
    const nonTty = parseArgv(["frontier"], {}, false);
    expect(nonTty.command).toBe("frontier");
    expect(nonTty.global.format).toBe("compact");
    expect(nonTty.global.url).toBe("http://127.0.0.1:8787");
    expect(nonTty.global.noUpdate).toBe(false);

    const tty = parseArgv(
      ["frontier"],
      {
        KG_URL: "http://127.0.0.1:9999///",
        KG_GRAPH: "my_repo",
        KG_ACTOR: "agent:antigravity",
        KG_FORMAT: "summary",
        KG_NO_AUTO_UPDATE: "1",
      },
      true,
    );
    expect(tty.global.url).toBe("http://127.0.0.1:9999");
    expect(tty.global.graph).toBe("my_repo");
    expect(tty.global.actor).toBe("agent:antigravity");
    expect(tty.global.format).toBe("summary");
    expect(tty.global.noUpdate).toBe(true);

    const ttyDefault = parseArgv(["frontier"], { KG_FORMAT: "invalid", KG_NO_AUTO_UPDATE: "true" }, true);
    expect(ttyDefault.global.format).toBe("json");
    expect(ttyDefault.global.noUpdate).toBe(true);
  });

  it("parses global flags, short flags, inline values, repeated flags, negated flags, and -- separator", () => {
    const parsed = parseArgv(
      [
        "-u",
        "http://127.0.0.1:8888/",
        "-g=demo",
        "-a",
        "agent:copilot",
        "-r",
        "test reason",
        "--fields",
        "id, title , status",
        "--timeout=5000",
        "--dry-run",
        "--no-update",
        "--stdin",
        "upsert-action",
        "act:1",
        "-c",
        "first",
        "-c",
        "second",
        "-c",
        "third",
        "--no-include-edges",
        "--flag-only",
        "--offset",
        "-5",
        "--",
        "--literal-pos",
      ],
      {},
      false,
    );
    expect(parsed.command).toBe("upsert-action");
    expect(parsed.positionals).toEqual(["act:1", "--literal-pos"]);
    expect(parsed.global.url).toBe("http://127.0.0.1:8888");
    expect(parsed.global.graph).toBe("demo");
    expect(parsed.global.actor).toBe("agent:copilot");
    expect(parsed.global.rationale).toBe("test reason");
    expect(parsed.global.fields).toEqual(["id", "title", "status"]);
    expect(parsed.global.timeoutMs).toBe(5000);
    expect(parsed.global.dryRun).toBe(true);
    expect(parsed.global.noUpdate).toBe(true);
    expect(parsed.global.stdin).toBe(true);
    expect(parsed.flags.c).toEqual(["first", "second", "third"]);
    expect(parsed.flags["include-edges"]).toBe(false);
    expect(parsed.flags["flag-only"]).toBe(true);
    expect(parsed.flags.offset).toBe("-5");
  });

  it("handles format shortcut flags, --url, --input -, -h, -v, and invalid global values", () => {
    const expectCliErr = (fn: () => unknown, code: string, msgRe: RegExp) => {
      try {
        fn();
        throw new Error("Expected KgCliError");
      } catch (err) {
        expect(err).toBeInstanceOf(KgCliError);
        const e = err as KgCliError;
        expect(e.code).toBe(code);
        expect(e.exitCode).toBe(2);
        expect(e.message).toMatch(msgRe);
      }
    };

    expect(parseArgv(["--url", "http://127.0.0.1:7777///", "graphs"], {}, false).global.url).toBe(
      "http://127.0.0.1:7777",
    );
    expect(parseArgv(["--compact", "graphs"], {}, true).global.format).toBe("compact");
    expect(parseArgv(["--json", "graphs"], {}, false).global.format).toBe("json");
    expect(parseArgv(["--summary", "graphs"], {}, false).global.format).toBe("summary");
    expect(parseArgv(["-f", "summary", "graphs"], {}, false).global.format).toBe("summary");
    expect(parseArgv(["-i", "-", "call", "foo"], {}, false).global.input).toBe("-");
    expect(parseArgv(["call", "foo", "--file", "-"], {}, false).flags.file).toBe("-");
    expect(parseArgv(["-h"], {}, false).global.help).toBe(true);
    expect(parseArgv(["-v"], {}, false).global.version).toBe(true);
    expect(parseArgv(["--version"], {}, false).global.version).toBe(true);

    expectCliErr(() => parseArgv(["--format", "xml"], {}, false), "USAGE_ERROR", /Invalid --format/);
    expectCliErr(() => parseArgv(["--timeout", "0"], {}, false), "USAGE_ERROR", /positive integer/);
    expectCliErr(() => parseArgv(["--timeout", "abc"], {}, false), "USAGE_ERROR", /positive integer/);
    expectCliErr(() => parseArgv(["--graph"], {}, false), "USAGE_ERROR", /Missing value for flag --graph/);
  });

  it("coerces values according to JSON Schema types and rejects invalid types", () => {
    const expectValErr = (fn: () => unknown, msgRe: RegExp) => {
      try {
        fn();
        throw new Error("Expected KgCliError");
      } catch (err) {
        expect(err).toBeInstanceOf(KgCliError);
        const e = err as KgCliError;
        expect(e.code).toBe("VALIDATION_ERROR");
        expect(e.exitCode).toBe(2);
        expect(e.message).toMatch(msgRe);
      }
    };

    expect(coerceValueForSchema("ok", true, { type: "boolean" })).toBe(true);
    expect(coerceValueForSchema("ok", "true", { type: "boolean" })).toBe(true);
    expect(coerceValueForSchema("ok", "1", { type: "boolean" })).toBe(true);
    expect(coerceValueForSchema("ok", "yes", { type: "boolean" })).toBe(true);
    expect(coerceValueForSchema("ok", "false", { type: "boolean" })).toBe(false);
    expect(coerceValueForSchema("ok", "0", { type: "boolean" })).toBe(false);
    expect(coerceValueForSchema("ok", "no", { type: "boolean" })).toBe(false);
    expectValErr(() => coerceValueForSchema("ok", "maybe", { type: "boolean" }), /must be a boolean/);

    expect(coerceValueForSchema("limit", "42", { type: "integer" })).toBe(42);
    expectValErr(() => coerceValueForSchema("limit", "4.2", { type: "integer" }), /valid integer/);
    expect(coerceValueForSchema("score", "3.5", { type: ["number", "null"] })).toBe(3.5);
    expectValErr(() => coerceValueForSchema("score", "NaN", { type: "number" }), /valid number/);

    expect(coerceValueForSchema("tags", ["a", "b"], { type: "array" })).toEqual(["a", "b"]);
    expect(coerceValueForSchema("tags", '["x","y"]', { type: "array" })).toEqual(["x", "y"]);
    expect(coerceValueForSchema("tags", "a, b ,c", { type: "array" })).toEqual(["a", "b", "c"]);

    expect(coerceValueForSchema("params", { a: 1 }, { type: "object" })).toEqual({ a: 1 });
    expect(coerceValueForSchema("params", '{"a":1}', { type: "object" })).toEqual({ a: 1 });
    expectValErr(() => coerceValueForSchema("params", "[1,2]", { type: "object" }), /JSON object/);
    expectValErr(() => coerceValueForSchema("params", "{bad", { type: "object" }), /JSON object/);

    expect(coerceValueForSchema("raw", "hello")).toBe("hello");
  });

  it("parses JSON input objects and rejects non-objects or malformed JSON", () => {
    expect(parseJsonInputObject('{"id":"act:1"}', "--input")).toEqual({ id: "act:1" });
    expect(() => parseJsonInputObject("[1,2]", "--input")).toThrow(/must be a JSON object/);
    try {
      parseJsonInputObject("not-json", "--input");
    } catch (err) {
      const e = err as KgCliError;
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.exitCode).toBe(2);
      expect(e.hint).toContain("--input");
    }
  });

  it("merges positionals, flags, base JSON input, and global defaults while enforcing required fields", () => {
    const spec = resolveCommandSpec("set-status");
    expect(spec?.tool).toBe("update_action_status");
    expect(resolveCommandSpec("update_action_status")?.name).toBe("set-status");

    const parsed = parseArgv(
      ["set-status", "act:1", "done", "-e", "PR #1", "-a", "agent:ai", "-r", "Done", "-g", "demo"],
      {},
      false,
    );
    const schema = {
      type: "object",
      required: ["id", "status", "actor", "rationale"],
      properties: {
        graph: { type: "string" },
        id: { type: "string" },
        status: { type: "string" },
        evidence: { type: "string" },
        actor: { type: "string" },
        rationale: { type: "string" },
      },
    };
    const args = buildToolArguments(parsed, schema, { graph: "explicit", evidence: "overridden" }, spec);
    expect(args).toEqual({
      graph: "explicit",
      id: "act:1",
      status: "done",
      evidence: "PR #1",
      actor: "agent:ai",
      rationale: "Done",
    });

    // Does not inject graph when schema does not declare it
    const noGraphSchema = { type: "object", properties: { tag: { type: "string" } } };
    expect(buildToolArguments(parseArgv(["custom", "-g", "demo", "--tag", "x"], {}, false), noGraphSchema, {})).toEqual(
      { tag: "x" },
    );

    const missingParsed = parseArgv(["set-status", "act:1"], {}, false);
    try {
      buildToolArguments(missingParsed, schema, {}, spec);
      throw new Error("Expected error");
    } catch (err) {
      const e = err as KgCliError;
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.exitCode).toBe(2);
      expect(e.message).toContain("update_action_status");
      expect(e.hint).toContain("kg schema update_action_status");
    }
  });

  it("treats space-separated --summary as a tool value on summary-accepting write commands and maps supersede positionals", () => {
    const gateParsed = parseArgv(
      ["set-gate", "art:1", "pass", "--summary", "All gates green", "-a", "agent:ai", "-r", "CI"],
      {},
      false,
    );
    expect(gateParsed.flags.summary).toBe("All gates green");
    expect(gateParsed.global.format).toBe("compact");
    expect(gateParsed.positionals).toEqual(["art:1", "pass"]);

    const findingParsed = parseArgv(
      ["finding", "fnd:1", "act:1", "--summary", "Details here"],
      {},
      false,
    );
    expect(findingParsed.flags.summary).toBe("Details here");

    // Read commands still treat --summary as global output format
    const frontierParsed = parseArgv(["frontier", "--summary"], {}, false);
    expect(frontierParsed.global.format).toBe("summary");
    expect(frontierParsed.flags.summary).toBeUndefined();

    expect(resolveCommandSpec("supersede-action")?.positionals).toEqual(["new_action_id", "old_action_id"]);
    expect(resolveCommandSpec("propose-supersede")?.positionals).toEqual(["new_decision_id", "old_decision_id"]);
  });
});
