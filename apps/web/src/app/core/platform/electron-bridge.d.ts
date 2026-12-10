import type { PlatformBridge } from "@dude-devtools/contracts/shared/models/platform-bridge.model";
declare global { interface Window { readonly dude?: PlatformBridge; } }
export {};
