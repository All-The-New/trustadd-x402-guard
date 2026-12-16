// Kept in step with package.json by tests/version.test.ts. Read at build time, not from disk, so the guard
// also runs where there is no file system (edge runtimes, browsers).
export const VERSION = "0.1.0";
