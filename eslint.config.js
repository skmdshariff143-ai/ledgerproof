import js from "@eslint/js";
import globals from "globals";

// ESLint's recommended rules for the API (Node) and the web app (browser, JSX).
// Plain ESLint cannot see that a component is used in JSX, so capitalised names are not reported as unused.
export default [
  { ignores: ["**/node_modules/", "**/dist/", ".claude/", ".claude-flow/", ".swarm/", ".playwright-mcp/"] },
  js.configs.recommended,
  {
    files: ["api/**/*.js", "eslint.config.js", "web/vite.config.js"],
    languageOptions: { ecmaVersion: 2024, sourceType: "module", globals: globals.node },
    // Express recognises an error handler by its four parameters, so `next` must be declared even when unused.
    rules: { "no-unused-vars": ["error", { argsIgnorePattern: "^next$" }] },
  },
  {
    files: ["web/src/**/*.{js,jsx}"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, __API_URL__: "readonly" },
    },
    rules: { "no-unused-vars": ["error", { varsIgnorePattern: "^[A-Z]" }] },
  },
];
