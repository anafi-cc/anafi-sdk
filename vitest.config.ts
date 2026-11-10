import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Half the cores at most: vitest's default of one worker per core,
    // times several agents and worktrees, leaves a dev machine unusable.
    maxWorkers: "50%",
    minWorkers: 1,
  },
});
