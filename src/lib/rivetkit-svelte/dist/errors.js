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
import { ActorError } from "rivetkit/client";
function isTypedErrorTag(value) {
    return value === "RivetError" || value === "ActorError";
}
function isValidActorMeta(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const actor = value;
    if (typeof actor.actorId !== "string")
        return false;
    if (typeof actor.generation !== "number")
        return false;
    if ("key" in actor &&
        actor.key !== undefined &&
        typeof actor.key !== "string") {
        return false;
    }
    return true;
}
function isStructuralActorError(err) {
    if (typeof err !== "object" || err === null)
        return false;
    const candidate = err;
    if (typeof candidate.group !== "string" ||
        candidate.group.length === 0 ||
        typeof candidate.code !== "string" ||
        candidate.code.length === 0 ||
        typeof candidate.message !== "string") {
        return false;
    }
    if ("name" in candidate &&
        candidate.name !== undefined &&
        typeof candidate.name !== "string") {
        return false;
    }
    if ("stack" in candidate &&
        candidate.stack !== undefined &&
        typeof candidate.stack !== "string") {
        return false;
    }
    if ("rayId" in candidate &&
        candidate.rayId !== undefined &&
        typeof candidate.rayId !== "string") {
        return false;
    }
    if ("public" in candidate &&
        candidate.public !== undefined &&
        typeof candidate.public !== "boolean") {
        return false;
    }
    if ("statusCode" in candidate &&
        candidate.statusCode !== undefined &&
        typeof candidate.statusCode !== "number") {
        return false;
    }
    if ("actor" in candidate &&
        candidate.actor !== undefined &&
        !isValidActorMeta(candidate.actor)) {
        return false;
    }
    if ("__type" in candidate &&
        candidate.__type !== undefined &&
        !isTypedErrorTag(candidate.__type)) {
        return false;
    }
    return true;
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
export function isActorError(err) {
    if (typeof err !== "object" || err === null)
        return false;
    const guard = ActorError?.isActorError;
    if (typeof guard === "function") {
        try {
            if (guard(err)) {
                return isStructuralActorError(err);
            }
        }
        catch {
            // Fall through to structural guard.
        }
    }
    return isStructuralActorError(err);
}
/**
 * Unified structural parser for actor and generic errors.
 *
 * Returns `null` for `null` / `undefined`. For generic `Error` values—even if
 * they carry an arbitrary `.code` property (such as `"ECONNRESET"` or
 * `"ACTOR_DISCONNECTED"`)—`isActorError` is `false` and `group`/`code`/`fullCode`
 * remain `undefined`.
 */
export function parseActorError(err) {
    if (err == null)
        return null;
    if (isActorError(err)) {
        const group = err.group;
        const code = err.code;
        const message = typeof err.message === "string" && err.message.length > 0
            ? err.message
            : undefined;
        return {
            group,
            code,
            fullCode: `${group}.${code}`,
            message,
            metadata: err.metadata,
            rayId: typeof err.rayId === "string" ? err.rayId : undefined,
            statusCode: typeof err.statusCode === "number" ? err.statusCode : undefined,
            isActorError: true,
        };
    }
    const message = actorErrorMessage(err);
    return {
        group: undefined,
        code: undefined,
        fullCode: undefined,
        message,
        metadata: undefined,
        rayId: undefined,
        statusCode: undefined,
        isActorError: false,
    };
}
/**
 * Normalize an unknown thrown/rejected value into an `Error` instance while
 * preserving structured RivetKit error fields (`group`, `code`, `metadata`,
 * `rayId`, `statusCode`, `__type`, `public`, `actor`) on plain serialized
 * payloads.
 *
 * @internal
 */
export function normalizeActorError(err) {
    if (err instanceof Error)
        return err;
    if (isActorError(err)) {
        const wrapped = new Error(err.message || `${err.group}.${err.code}`);
        Object.assign(wrapped, {
            ...(err.__type !== undefined ? { __type: err.__type } : {}),
            group: err.group,
            code: err.code,
            ...(err.metadata !== undefined ? { metadata: err.metadata } : {}),
            ...(err.rayId !== undefined ? { rayId: err.rayId } : {}),
            ...(err.public !== undefined ? { public: err.public } : {}),
            ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
            ...(err.actor !== undefined ? { actor: err.actor } : {}),
        });
        return wrapped;
    }
    if (typeof err === "object" && err !== null && "message" in err) {
        const msg = err.message;
        if (typeof msg === "string") {
            const wrapped = new Error(msg);
            const code = err.code;
            if (typeof code === "string") {
                wrapped.code = code;
            }
            return wrapped;
        }
    }
    return new Error(String(err));
}
/**
 * Return `true` when `err` is a structured RivetKit `auth.forbidden` error
 * (e.g. a refused subscription or access check).
 */
export function isAuthForbiddenError(err) {
    const parsed = parseActorError(err);
    return (parsed !== null &&
        parsed.isActorError &&
        parsed.group === "auth" &&
        parsed.code === "forbidden");
}
/**
 * Return `true` when `err` is a structured RivetKit `actor.destroyed` error.
 */
export function isActorDestroyedError(err) {
    const parsed = parseActorError(err);
    return (parsed !== null &&
        parsed.isActorError &&
        parsed.group === "actor" &&
        parsed.code === "destroyed");
}
/**
 * Return `true` when `err` is a structured RivetKit `auth.invalid_token` or
 * `auth.token_expired` error.
 */
export function isAuthTokenError(err) {
    const parsed = parseActorError(err);
    return (parsed !== null &&
        parsed.isActorError &&
        parsed.group === "auth" &&
        (parsed.code === "invalid_token" || parsed.code === "token_expired"));
}
/**
 * Extract the machine-readable error code from an error, if it's an ActorError.
 * Returns `undefined` for generic `Error` instances (even if they carry a `.code`).
 */
export function actorErrorCode(err) {
    const parsed = parseActorError(err);
    return parsed?.isActorError ? parsed.code : undefined;
}
/**
 * Extract the human-readable error message from an error.
 * Works for both `ActorError` (message = UserError's first argument)
 * and generic `Error` instances.
 *
 * Returns `undefined` for null/undefined input.
 */
export function actorErrorMessage(err) {
    if (!err)
        return undefined;
    if (typeof err === "object" && "message" in err) {
        const message = err.message;
        return typeof message === "string" && message ? message : undefined;
    }
    return undefined;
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
export function getActionError(handle) {
    const parsed = parseActorError(handle.lastActionError);
    if (!parsed)
        return null;
    return {
        message: parsed.message,
        code: parsed.code,
        isActorError: parsed.isActorError,
        ...(parsed.group !== undefined ? { group: parsed.group } : {}),
        ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
    };
}
