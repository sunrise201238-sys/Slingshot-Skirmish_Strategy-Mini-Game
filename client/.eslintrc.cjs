module.exports = {
  root: true,
  env: {
    browser: true,
    es2021: true
  },
  parser: "@typescript-eslint/parser",
  parserOptions: {
    ecmaVersion: "latest",
    sourceType: "module"
  },
  plugins: ["@typescript-eslint"],
  extends: [
    "eslint:recommended",
    "plugin:@typescript-eslint/recommended",
    "plugin:import/recommended",
    "plugin:import/typescript",
    "prettier"
  ],
  settings: {
    "import/resolver": {
      typescript: {
        project: ["./tsconfig.json"]
      }
    }
  },
  rules: {
    // ESLint 8 defaults: catch bindings are not reported; `_`-prefixed args are intentional.
    "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }],
    "import/no-unresolved": ["error", { ignore: ["^@shared/"] }],
    "no-restricted-imports": [
      "error",
      {
        paths: [
          { name: "node:crypto", message: "Use portable shared hash helpers instead." },
          { name: "crypto", message: "Use portable shared hash helpers instead." }
        ]
      }
    ]
  }
};
