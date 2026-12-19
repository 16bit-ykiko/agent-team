import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    // Required for @testing-library/react's automatic DOM cleanup between tests.
    globals: true,
    include: ["tests/**/*.test.{ts,tsx}"],
    // Otherwise every stylesheet reads as empty, even with ?raw.
    css: { include: [/styles(\/.*)?\.css/, /sarasa-mono-sc\/[\w-]+\/result\.css/] },
  },
});
