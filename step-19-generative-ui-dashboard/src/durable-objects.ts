// Step 19: typed handles on this Worker's own Durable Object namespaces.
//
// cloudflare.config.ts binds USER_STATE and EVENT_HUB by name ("this
// Worker, export UserState"). The types `cf workers types` generates for a
// binding named that way are the plain DurableObjectNamespace, which doesn't
// know the class's methods (Wrangler's types did). These two helpers put the
// class back, so `userStateNamespace(env).getByName(...).getDraft()` is still
// checked by TypeScript. Nothing changes at run time.
import type { EventHub } from "./event-hub.js";
import type { UserState } from "./user-state.js";

export const userStateNamespace = (e: Env) => e.USER_STATE as unknown as DurableObjectNamespace<UserState>;
export const eventHubNamespace = (e: Env) => e.EVENT_HUB as unknown as DurableObjectNamespace<EventHub>;
