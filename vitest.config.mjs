import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    environmentOptions: {
      jsdom: { url: "http://localhost/testpage" },
    },
    include: ["tests/*.test.mjs"],
  },
});
