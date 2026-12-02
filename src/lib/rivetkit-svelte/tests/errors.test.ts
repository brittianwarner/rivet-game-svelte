import { describe, expect, test } from "vitest";
import { ActorError } from "rivetkit/client";
import {
  actorErrorCode,
  actorErrorMessage,
  getActionError,
  isActorDestroyedError,
  isActorError,
  isAuthForbiddenError,
  isAuthTokenError,
  normalizeActorError,
  parseActorError,
} from "../src/lib/errors.js";

describe("errors — isActorError structural contract", () => {
  test("accepts live RivetError/ActorError instances and valid serialized ActorErrorLike payloads", () => {
    const live = new ActorError("user", "RATE_LIMITED", "slow down", {
      statusCode: 429,
      rayId: "ray-1",
      public: true,
      metadata: { retry_after_ms: 1_000 },
      actor: { actorId: "act-1", generation: 2, key: "room-1" },
    });
    expect(isActorError(live)).toBe(true);

    const serialized = {
      __type: "RivetError" as const,
      group: "auth",
      code: "forbidden",
      message: "denied",
      statusCode: 403,
      public: false,
      rayId: "ray-2",
      actor: { actorId: "act-2", generation: 1 },
    };
    expect(isActorError(serialized)).toBe(true);
    expect(isAuthForbiddenError(serialized)).toBe(true);
    expect(parseActorError(serialized)).toEqual({
      group: "auth",
      code: "forbidden",
      fullCode: "auth.forbidden",
      message: "denied",
      metadata: undefined,
      rayId: "ray-2",
      statusCode: 403,
      isActorError: true,
    });
  });

  test("rejects malformed optional fields (statusCode, actor, actor.generation, public, rayId, name, stack, __type)", () => {
    const base = {
      group: "user",
      code: "BAD_INPUT",
      message: "bad",
    };

    expect(isActorError({ ...base, statusCode: "500" })).toBe(false);
    expect(isActorError({ ...base, statusCode: null })).toBe(false);
    expect(
      isActorError({ ...base, actor: { actorId: "a1", generation: "old" } }),
    ).toBe(false);
    expect(
      isActorError({ ...base, actor: { actorId: 123, generation: 1 } }),
    ).toBe(false);
    expect(
      isActorError({
        ...base,
        actor: { actorId: "a1", generation: 1, key: 42 },
      }),
    ).toBe(false);
    expect(isActorError({ ...base, actor: null })).toBe(false);
    expect(isActorError({ ...base, actor: ["a1", 1] })).toBe(false);
    expect(isActorError({ ...base, public: "yes" })).toBe(false);
    expect(isActorError({ ...base, rayId: 123 })).toBe(false);
    expect(isActorError({ ...base, name: 42 })).toBe(false);
    expect(isActorError({ ...base, stack: 42 })).toBe(false);
    expect(isActorError({ ...base, __type: "OtherError" })).toBe(false);

    // Malformed payloads fall back to generic error parsing (isActorError: false)
    const malformed = {
      ...base,
      statusCode: "500",
      actor: { actorId: "a1", generation: "old" },
    };
    expect(parseActorError(malformed)).toEqual({
      group: undefined,
      code: undefined,
      fullCode: undefined,
      message: "bad",
      metadata: undefined,
      rayId: undefined,
      statusCode: undefined,
      isActorError: false,
    });
    expect(actorErrorCode(malformed)).toBeUndefined();
    expect(actorErrorMessage(malformed)).toBe("bad");
  });

  test("classifies destroyed/auth helpers and normalizes valid serialized payloads", () => {
    const destroyed = { group: "actor", code: "destroyed", message: "gone" };
    const expired = { group: "auth", code: "token_expired", message: "exp" };
    expect(isActorDestroyedError(destroyed)).toBe(true);
    expect(isAuthTokenError(expired)).toBe(true);

    const normalized = normalizeActorError(destroyed);
    expect(normalized).toBeInstanceOf(Error);
    expect(isActorError(normalized)).toBe(true);
    expect(getActionError({ lastActionError: normalized })?.code).toBe(
      "destroyed",
    );
  });
});
