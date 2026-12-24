import tseslint from "typescript-eslint";
import eslint from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";

export default tseslint.config(
  // Global ignores
  {
    ignores: [
      "dist/",
      "node_modules/",
      ".venv/",
      "whisper.cpp/",
      "scripts/",
      "prep/",
      "renderer/tools/",
      "examples/",
      "src/compiler/grammar/msm-parser.js",
      "src/compiler/grammar/msm-parser.d.ts",
      "descript/",
      "render-box/",
      "capture/",
      "deck/",
      "scratch/",
      ".claude/",
    ],
  },

  // Base JS rules
  eslint.configs.recommended,

  // TypeScript strict + stylistic
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  // Parser options for type-aware linting
  {
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.eslint.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  // React hooks
  {
    plugins: { "react-hooks": reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },

  // Project-specific overrides
  {
    rules: {
      // Allow _ prefix for unused vars (destructuring rest patterns)
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
      // We use non-null assertions sparingly but deliberately
      "@typescript-eslint/no-non-null-assertion": "off",
      // Allow numbers and booleans in template literals (standard JS practice)
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true, allowBoolean: true }],
      // Defensive ?? after type assertions is a common pattern in this codebase
      "@typescript-eslint/no-unnecessary-condition": "off",
    },
  },

  // Test file relaxations
  {
    files: ["tests/**/*.ts", "src/**/*.test.ts", "vitest.config.ts"],
    rules: {
      // Tests use `as any` for partial mocks and untyped fixtures
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-call": "off",
    },
  },

  // Disable no-deprecated for this config file (tseslint.config is not yet replaced in v8)
  {
    files: ["eslint.config.ts"],
    rules: {
      "@typescript-eslint/no-deprecated": "off",
    },
  },

  // Prettier compat (must be last)
  eslintConfigPrettier,
);
