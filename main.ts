// Entry point for the pump.fun paper-replay bot. The grader runs
// `node main.ts`; all decisions live in SprintStrategy (strategy.ts) and the
// vendored shim owns the wire protocol.

import { runBot } from './vendor/makefun-bot.ts';
import { SprintStrategy } from './strategy.ts';

await runBot(new SprintStrategy());
