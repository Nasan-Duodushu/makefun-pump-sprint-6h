// Pump.fun 6h Paper Sprint — entrypoint. Wires the second-wave reclaim
// scalper strategy to the agent-fun/replay/v2 harness through the kit's
// vendored shim. Runs as `node /bot/main.ts` under the grader (Node strips
// the types; no build, no install).
import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy } from "./strategy.ts";

await runBot(createStrategy());
