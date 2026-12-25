import { defineConfig } from "vitest/config";

// Many of these tests build throwaway git repos and commit in them. Without this, every one of those
// commits and pushes runs the developer's own global git hooks (core.hooksPath), which on a host with a
// secret-scanning pre-commit hook costs about 0.5 s a commit. A CI runner has no global git config, so
// this also makes a local run behave as CI does. It reaches only the test processes and their children.
export default defineConfig({
  test: {
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  },
});
