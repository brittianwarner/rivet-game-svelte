// Core API
export {
  createRivetKit,
  createRivetKitWithClient,
  createClient,
  PARKED_RECREATE_BASE_MS,
  PARKED_RECREATE_MAX_MS,
  PARKED_RESET_STABILITY_MS,
  FLAP_GUARD_THRESHOLD,
  MAX_TIMEOUT_CHUNK_MS,
  MAX_MINT_ATTEMPTS,
  monotonicNow,
  type RivetKit,
  type ActorState,
  type ReactiveActorHandle,
  type ActorConnStatus,
  type ActorOptions,
  type KeyedActorOptions,
  type IdActorOptions,
  type AnyActorRegistry,
  type RetryMode,
  type ParkReason,
  type AccessDeniedPolicy,
  type DisposeRivetKitOptions,
  type WarmUpActorOptions,
  type PreConnectHandle,
  // Deprecated: renamed to WarmUpActorOptions.
  type PreloadActorOptions,
  type ActionDefaults,
  type SvelteRivetKitOptions,
  type SvelteActorOptions,
} from "./rivetkit.svelte.js";

// RivetKit 3.0.6 rejects actions on a disposed connection with this error.
export { ActorConnDisposed } from "rivetkit/client";

// Context helpers
export { createRivetContext, type RivetContext } from "./context.js";

// Shared client / mixed-mode helpers
export {
  createSharedRivetKit,
  withActorParams,
  createReactiveConnection,
  type SharedRivetKitGetter,
  type ReactiveConnection,
  type ReactiveConnectionSource,
} from "./shared.svelte.js";

// Connection health
export {
  createConnectionHealth,
  type ConnectionSource,
  type ConnectionHealth,
  type ActorHealth,
  type HealthStatus,
} from "./connection-health.svelte.js";

// Opt-in live connection registry (local-dev overlays)
export {
  createConnectionInspector,
  normalizeActorKey,
  fallbackInspectorHash,
  CONNECTION_INSPECTOR_SAMPLE_KEYS,
  type ConnectionInspector,
  type ConnectionInspectorSample,
  type ConnectionInspectorReport,
} from "./connection-inspector.svelte.js";

// Error utilities
export {
  isActorError,
  parseActorError,
  isAuthForbiddenError,
  isActorDestroyedError,
  isAuthTokenError,
  actorErrorCode,
  actorErrorMessage,
  getActionError,
  type ActorErrorLike,
  type ParsedActorError,
  type ActionErrorInfo,
} from "./errors.js";

// Ecosystem-standard types (runed / melt-ui / bits-ui convention)
export type { Getter, MaybeGetter } from "./internal/types.js";
export { extract } from "./internal/extract.js";
