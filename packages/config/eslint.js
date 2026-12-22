// Shared ESLint flat config for Atlas TypeScript workspaces.
// Usage in a workspace `eslint.config.js`:
//   import { createConfig } from "@atlas/config/eslint";
//   export default createConfig({ tsconfigRootDir: import.meta.dirname });
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

/**
 * @param {{ tsconfigRootDir: string }} options
 */
export function createConfig({ tsconfigRootDir }) {
  return defineConfig(
    globalIgnores(["dist/", "coverage/", ".turbo/", "node_modules/"]),
    js.configs.recommended,
    {
      files: ["**/*.ts", "**/*.mts", "**/*.cts"],
      extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
      languageOptions: {
        parserOptions: { projectService: true, tsconfigRootDir },
        globals: { ...globals.node },
      },
      rules: {
        // PROJECT.md §8: avoid `any`; prefer `unknown` + validation.
        "@typescript-eslint/no-explicit-any": "error",
        "@typescript-eslint/consistent-type-imports": "error",
        "@typescript-eslint/no-floating-promises": "error",
        "@typescript-eslint/no-unused-vars": [
          "error",
          { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
        ],
        "no-console": "error",
      },
    },
    {
      // Tests may assert presence with `!`; a wrong assumption fails the test loudly.
      files: ["**/*.test.ts", "tests/**/*.ts"],
      rules: { "@typescript-eslint/no-non-null-assertion": "off" },
    },
    {
      files: ["**/*.js", "**/*.mjs"],
      languageOptions: { globals: { ...globals.node } },
    },
    prettier,
  );
}
