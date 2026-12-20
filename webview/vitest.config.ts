import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    // Use jsdom's origin-scoped Storage instead of Node's process-wide globals.
    execArgv: ["--no-experimental-webstorage"],
    setupFiles: ["./tests/storage.ts"],
    // Required for @testing-library/react's automatic DOM cleanup between tests.
    globals: true,
    include: ["tests/**/*.test.{ts,tsx}"],
    // Otherwise every stylesheet reads as empty, even with ?raw.
    css: { include: [/styles(\/.*)?\.css/, /sarasa-mono-sc\/[\w-]+\/result\.css/] },
  },
});
