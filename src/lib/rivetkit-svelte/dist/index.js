// Core API
export { createRivetKit, createRivetKitWithClient, createClient, PARKED_RECREATE_BASE_MS, PARKED_RECREATE_MAX_MS, PARKED_RESET_STABILITY_MS, FLAP_GUARD_THRESHOLD, MAX_TIMEOUT_CHUNK_MS, MAX_MINT_ATTEMPTS, monotonicNow, } from "./rivetkit.svelte.js";
// RivetKit 3.0.6 rejects actions on a disposed connection with this error.
export { ActorConnDisposed } from "rivetkit/client";
// Context helpers
export { createRivetContext } from "./context.js";
// Shared client / mixed-mode helpers
export { createSharedRivetKit, withActorParams, createReactiveConnection, } from "./shared.svelte.js";
// Connection health
export { createConnectionHealth, } from "./connection-health.svelte.js";
// Opt-in live connection registry (local-dev overlays)
export { createConnectionInspector, normalizeActorKey, fallbackInspectorHash, CONNECTION_INSPECTOR_SAMPLE_KEYS, } from "./connection-inspector.svelte.js";
// Error utilities
export { isActorError, parseActorError, isAuthForbiddenError, isActorDestroyedError, isAuthTokenError, actorErrorCode, actorErrorMessage, getActionError, } from "./errors.js";
export { extract } from "./internal/extract.js";
