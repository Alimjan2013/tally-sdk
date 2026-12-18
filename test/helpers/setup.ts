// Every test runs with the shared core frozen (core/db/core.ts): code that changes a loaded core in place
// would change it for other requests too, so here it throws instead.
(globalThis as { __tallyFreezeCore?: boolean }).__tallyFreezeCore = true;
