import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    projects: [
      { extends: true, test: { name: "unit", include: ["src/**/*.test.ts"] } },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/**/*.integration.test.ts"],
          // Container start-up and the first image build are slow.
          testTimeout: 60_000,
          hookTimeout: 600_000,
        },
      },
    ],
  },
});
