import { defineConfig } from "vite";

// The app is served from https://<user>.github.io/facet/ on GitHub Pages,
// so production builds (and `vite preview` of them) use the repo name as
// their base path. The dev server stays at the root.
export default defineConfig(({ command, isPreview }) => ({
  base: command === "build" || isPreview ? "/facet/" : "/",
  build: {
    target: "es2022",
  },
}));
