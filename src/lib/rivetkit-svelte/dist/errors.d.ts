/**
 * Actor Error Utilities
 *
 * Helpers for inspecting errors from actor actions and connections. The
 * `@rivetkit/svelte` action middleware normalizes errors to `Error` instances
 * while preserving structured RivetKit fields (`group`, `code`, `metadata`,
 * `rayId`, `statusCode`, `__type`) from `ActorError` / `RivetError` values.
 *
 * These utilities let consumers discriminate structured RivetKit errors from
 * generic `Error` instances without importing `rivetkit/client` directly.
 *
 * @module
 */
/** Serializable shape recognized by RivetKit's actor-error guard. */
export interface ActorErrorLike {
    /** Optional runtime discriminator; modern RivetKit uses `RivetError`. */
    __type?: "RivetError" | "ActorError";
    /** Optional Error name when backed by an `Error` instance. */
    name?: string;
    /** Error family (`user`, `actor`, `auth`, `client`, `guard`, and so on). */
    group: string;
    /** Machine-readable failure code. */
    code: string;
    /** Human-readable failure message. */
    message: string;
    /** Optional stack trace when backed by an `Error` instance. */
    stack?: string;
    /** Optional structured details safe for the caller. */
    metadata?: unknown;
    /** Optional request identifier used to correlate the error with engine logs. */
    rayId?: string;
    /** Whether the error is safe to expose outside the actor runtime. */
    public?: boolean;
    /** Optional HTTP status override associated with the error. */
    statusCode?: number;
    /** Actor generation that was handling work when the error was produced. */
    actor?: {
        actorId: string;
        generation: number;
        key?: string;
    };
}
/** Normalized structural representation produced by {@link parseActorError}. */
export interface ParsedActorError {
    /** Error family (`user`, `auth`, `actor`, `guard`, etc.) for actor errors. */
    group: string | undefined;
    /** Machine-readable failure code for actor errors (`undefined` for generic errors). */
    code: string | undefined;
    /** Qualified `group.code` identifier (e.g. `"auth.token_expired"`), or `undefined`. */
    fullCode: string | undefined;
    /** Human-readable failure message, or `undefined` when empty/absent. */
    message: string | undefined;
    /** Optional structured metadata attached to an actor error. */
    metadata: unknown;
    /** Optional request identifier correlating the error with engine logs. */
    rayId: string | undefined;
    /** Optional HTTP status code associated with the error. */
    statusCode: number | undefined;
    /** Whether the input matched a structured RivetKit actor error. */
    isActorError: boolean;
}
/**
 * Type guard: is the value a structured RivetKit `ActorError` / `RivetError`?
 *
 * Works across live `RivetError` / `ActorError` instances (including RivetKit
 * `2.2.1` where `ActorError.isActorError` is absent), cross-realm `Error`
 * subclasses, and plain serialized `{ __type: "RivetError" | "ActorError", ... }`
 * payloads. Narrows truthfully to {@link ActorErrorLike} by validating every
 * typed optional field (`name`, `stack`, `rayId`, `public`, `statusCode`,
 * `actor`, `__type`) rather than assuming an `Error` prototype or leaving
 * mismatched runtime types unchecked.
 */
export declare function isActorError(err: unknown): err is ActorErrorLike;
/**
 * Unified structural parser for actor and generic errors.
 *
 * Returns `null` for `null` / `undefined`. For generic `Error` values—even if
 * they carry an arbitrary `.code` property (such as `"ECONNRESET"` or
 * `"ACTOR_DISCONNECTED"`)—`isActorError` is `false` and `group`/`code`/`fullCode`
 * remain `undefined`.
 */
export declare function parseActorError(err: unknown): ParsedActorError | null;
/**
 * Normalize an unknown thrown/rejected value into an `Error` instance while
 * preserving structured RivetKit error fields (`group`, `code`, `metadata`,
 * `rayId`, `statusCode`, `__type`, `public`, `actor`) on plain serialized
 * payloads.
 *
 * @internal
 */
export declare function normalizeActorError(err: unknown): Error;
/**
 * Return `true` when `err` is a structured RivetKit `auth.forbidden` error
 * (e.g. a refused subscription or access check).
 */
export declare function isAuthForbiddenError(err: unknown): boolean;
/**
 * Return `true` when `err` is a structured RivetKit `actor.destroyed` error.
 */
export declare function isActorDestroyedError(err: unknown): boolean;
/**
 * Return `true` when `err` is a structured RivetKit `auth.invalid_token` or
 * `auth.token_expired` error.
 */
export declare function isAuthTokenError(err: unknown): boolean;
/**
 * Extract the machine-readable error code from an error, if it's an ActorError.
 * Returns `undefined` for generic `Error` instances (even if they carry a `.code`).
 */
export declare function actorErrorCode(err: unknown): string | undefined;
/**
 * Extract the human-readable error message from an error.
 * Works for both `ActorError` (message = UserError's first argument)
 * and generic `Error` instances.
 *
 * Returns `undefined` for null/undefined input.
 */
export declare function actorErrorMessage(err: unknown): string | undefined;
/**
 * Structured error info extracted from an actor handle's `lastActionError`.
 */
export interface ActionErrorInfo {
    /** Human-readable error message. */
    message: string | undefined;
    /** Machine-readable error code (only present for `ActorError`). */
    code: string | undefined;
    /** Error family (present when `isActorError` is `true`). */
    group?: string | undefined;
    /** Optional structured metadata attached to an `ActorError`. */
    metadata?: unknown;
    /** Whether this is an `ActorError` (from a `UserError` throw on the server). */
    isActorError: boolean;
}
/**
 * Extract structured error info from any actor handle's `lastActionError`.
 *
 * Thin compatibility adapter over {@link parseActorError}. Returns `null`
 * when there is no error.
 *
 * @example
 * ```typescript
 * const error = getActionError(threadHandle);
 * if (error) {
 *   showToast(error.message ?? "Something went wrong");
 *   if (error.code === "RATE_LIMITED") retryLater();
 * }
 * ```
 */
export declare function getActionError(handle: {
    lastActionError: unknown;
}): ActionErrorInfo | null;
//# sourceMappingURL=errors.d.ts.map