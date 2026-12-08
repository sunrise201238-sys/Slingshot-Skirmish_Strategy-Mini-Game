// Resolve tsconfig.json next to this file, not in the directory ESLint runs from.
const path = require("path");

module.exports = {
  root: true,
  env: {
    node: true,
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
        project: path.join(__dirname, "tsconfig.json")
      }
    }
  },
  rules: {
    // ESLint 8 defaults: catch bindings are not reported; `_`-prefixed args are intentional.
    "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }],
    // TypeScript already checks default vs named exports; this rule flags the
    // documented `express.static` usage.
    "import/no-named-as-default-member": "off",
    "import/no-unresolved": ["error", { ignore: ["^@shared/"] }]
  }
};
