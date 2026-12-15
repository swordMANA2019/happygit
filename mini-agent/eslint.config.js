// ESLint 9 flat config（零外部依赖）
// 项目没有 typescript-eslint parser，TS 由 tsc 负责类型检查；这里只 lint JS 资源。
export default [
  {
    files: ["**/*.js", "**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        // Node
        process: "readonly", console: "readonly", Buffer: "readonly",
        __dirname: "readonly", __filename: "readonly", require: "readonly", module: "readonly", exports: "readonly",
        setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly",
        URL: "readonly", URLSearchParams: "readonly", TextEncoder: "readonly", TextDecoder: "readonly",
        AbortController: "readonly", AbortSignal: "readonly", Event: "readonly", EventTarget: "readonly",
        fetch: "readonly", Response: "readonly", Request: "readonly", Headers: "readonly",
        // Browser (app.js)
        window: "readonly", document: "readonly", navigator: "readonly", location: "readonly", history: "readonly",
        localStorage: "readonly", sessionStorage: "readonly",
        alert: "readonly", confirm: "readonly", prompt: "readonly",
        requestAnimationFrame: "readonly", cancelAnimationFrame: "readonly",
        EventSource: "readonly", WebSocket: "readonly", FileReader: "readonly", Blob: "readonly", File: "readonly",
        HTMLElement: "readonly", Node: "readonly", Element: "readonly",
        getComputedStyle: "readonly", MutationObserver: "readonly", ResizeObserver: "readonly",
        atob: "readonly", btoa: "readonly", crypto: "readonly", performance: "readonly",
      },
    },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
      "no-undef": "error",
      "no-unreachable": "error",
      "no-dupe-keys": "error",
      "no-duplicate-case": "error",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-constant-condition": ["error", { checkLoops: false }],
      "no-extra-semi": "error",
      "no-func-assign": "error",
      "no-inner-declarations": "error",
      "no-irregular-whitespace": "error",
      "no-obj-calls": "error",
      "no-sparse-arrays": "error",
      "no-unexpected-multiline": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-var": "error",
      "prefer-const": ["error", { destructuring: "any" }],
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
    },
  },
  {
    ignores: [
      "dist/**", "node_modules/**", "packages/*/dist/**", "packages/*/node_modules/**",
      ".agent/**", "*.generated.ts",
    ],
  },
];
