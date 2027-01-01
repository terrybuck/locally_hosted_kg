import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

class FastestFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => {
      const aInt = a.moduleId.includes(".integration.") ? 1 : 0;
      const bInt = b.moduleId.includes(".integration.") ? 1 : 0;
      return aInt - bInt || a.moduleId.localeCompare(b.moduleId);
    });
  }
}

export default defineConfig({
  resolve: {
    alias: {
      "@repo-graphs/core": fileURLToPath(
        new URL("./packages/core/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    include: ["packages/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
    sequence: {
      sequencer: FastestFirstSequencer,
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "lcov"],
      include: [
        "packages/core/src/**/*.ts",
        "packages/mcp-server/src/**/*.ts",
        "packages/kg-cli/src/**/*.ts",
      ],
      exclude: [
        "**/*.test.ts",
        "packages/mcp-server/src/index.ts",
        "packages/mcp-server/src/pr-backup-sidecar.ts",
        "packages/core/src/index.ts",
        "packages/kg-cli/src/index.ts",
      ],
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 90,
        lines: 90,
      },
    },
  },
});
