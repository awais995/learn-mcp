// Vitest runs this in Node.js once, around the whole test run. The run's
// database is made in vitest.config.ts (its URL has to be known before the
// Workers runtime starts); here we only remove it when the run ends.
export default function setup(): () => Promise<void> {
  return async () => {
    const cleanup = (globalThis as { stockroomTestDbCleanup?: () => Promise<void> }).stockroomTestDbCleanup;
    await cleanup?.();
  };
}
