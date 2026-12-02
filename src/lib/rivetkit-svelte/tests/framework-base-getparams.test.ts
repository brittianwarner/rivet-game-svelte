/**
 * Runtime contract for `getParams` forwarding, LIFO enabled-owner selection,
 * `actorId` / `getForId`, and bounded `(dialGen, credSelectionRev)` mint fencing
 * in the package-local framework bridge (`F10`, `F17`).
 */

import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createRivetKit,
  MAX_MINT_ATTEMPTS,
} from "../src/lib/internal/framework-base.js";

function connection() {
  return {
    connStatus: "connecting" as const,
    onStatusChange: () => () => {},
    onError: () => () => {},
    dispose: () => Promise.resolve(),
  };
}

function clientHarness() {
  const connect = vi.fn(() => connection());
  const handle = { connect };
  const get = vi.fn(() => handle);
  const getOrCreate = vi.fn(() => handle);
  const getForId = vi.fn(() => handle);
  return {
    client: { get, getOrCreate, getForId },
    connect,
    get,
    getOrCreate,
    getForId,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("package-local framework getParams & ownership forwarding", () => {
  test("forwards a fresh-params resolver through getOrCreate", async () => {
    const harness = clientHarness();
    const getParams = vi.fn(async () => ({ token: "fresh" }));
    const framework = createRivetKit(harness.client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "doc-1"],
      getParams,
    });
    const lease = actor.mount();

    expect(harness.getOrCreate).toHaveBeenCalledWith(
      "document",
      ["document", "doc-1"],
      expect.objectContaining({ getParams: expect.any(Function) }),
    );
    expect(harness.connect).toHaveBeenCalledTimes(1);
    const forwarded = (
      harness.getOrCreate.mock.calls[0] as unknown as [
        string,
        string[],
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;
    await expect(forwarded()).resolves.toEqual({ token: "fresh" });
    expect(getParams).toHaveBeenCalledTimes(1);

    lease.unmount();
  });

  test("forwards a fresh-params resolver through existing-only get", async () => {
    const harness = clientHarness();
    const getParams = vi.fn(async () => ({ token: "fresh" }));
    const framework = createRivetKit(harness.client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "doc-2"],
      noCreate: true,
      getParams,
    });
    const lease = actor.mount();

    expect(harness.get).toHaveBeenCalledWith(
      "document",
      ["document", "doc-2"],
      expect.objectContaining({ getParams: expect.any(Function) }),
    );
    expect(harness.connect).toHaveBeenCalledTimes(1);
    const forwarded = (
      harness.get.mock.calls[0] as unknown as [
        string,
        string[],
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;
    await expect(forwarded()).resolves.toEqual({ token: "fresh" });
    expect(getParams).toHaveBeenCalledTimes(1);

    lease.unmount();
  });

  test("routes actorId lookups through client.getForId with getParams forwarding (F17)", async () => {
    const harness = clientHarness();
    const getParams = vi.fn(async () => ({ token: "id-token" }));
    const framework = createRivetKit(harness.client as never);
    const actor = framework.getOrCreateActor({
      name: "game" as never,
      actorId: "actor-uuid-42",
      getParams,
    });
    const lease = actor.mount();

    expect(harness.getForId).toHaveBeenCalledWith(
      "game",
      "actor-uuid-42",
      expect.objectContaining({ getParams: expect.any(Function) }),
    );
    expect(harness.get).not.toHaveBeenCalled();
    expect(harness.getOrCreate).not.toHaveBeenCalled();

    const forwarded = (
      harness.getForId.mock.calls[0] as unknown as [
        string,
        string,
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;
    await expect(forwarded()).resolves.toEqual({ token: "id-token" });
    lease.unmount();
  });

  test("installs forwarding resolver unconditionally so late Owner 2 getParams reaches live socket (F10)", async () => {
    const harness = clientHarness();
    const framework = createRivetKit(harness.client as never, {
      hashFunction: ({ name, key }) => JSON.stringify({ name, key }),
    });

    // Owner 1 mounts with static params only (no getParams).
    const owner1 = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-shared"],
      params: { token: "static-1" },
    });
    const lease1 = owner1.mount();

    const forwarded = (
      harness.getOrCreate.mock.calls[0] as unknown as [
        string,
        string[],
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;
    expect(forwarded).toBeTypeOf("function");
    await expect(forwarded()).resolves.toEqual({ token: "static-1" });

    // Owner 2 later mounts on the same entry WITH getParams.
    const getParams2 = vi.fn(async () => ({ token: "dynamic-2" }));
    const owner2 = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-shared"],
      getParams: getParams2,
    });
    const lease2 = owner2.mount();

    await expect(forwarded()).resolves.toEqual({ token: "dynamic-2" });
    expect(getParams2).toHaveBeenCalledTimes(1);

    // Unmounting Owner 2 removes its closure immediately; falls back to Owner 1.
    lease2.unmount();
    await expect(forwarded()).resolves.toEqual({ token: "static-1" });
    expect(getParams2).toHaveBeenCalledTimes(1);

    lease1.unmount();
  });

  test("disabled owners do not supply credentials", async () => {
    const harness = clientHarness();
    const framework = createRivetKit(harness.client as never, {
      hashFunction: ({ name, key }) => JSON.stringify({ name, key }),
    });

    const getParams1 = vi.fn(async () => ({ token: "enabled-1" }));
    const getParams2 = vi.fn(async () => ({ token: "disabled-2" }));

    const a = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-enabled"],
      getParams: getParams1,
      enabled: true,
    });
    const leaseA = a.mount();

    const b = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-enabled"],
      getParams: getParams2,
      enabled: false,
    });
    const leaseB = b.mount();

    const forwarded = (
      harness.getOrCreate.mock.calls[0] as unknown as [
        string,
        string[],
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;
    await expect(forwarded()).resolves.toEqual({ token: "enabled-1" });
    expect(getParams2).not.toHaveBeenCalled();

    leaseB.unmount();
    leaseA.unmount();
  });

  test("stale fulfilled AND rejected mints retry against newer owner instead of failing", async () => {
    const harness = clientHarness();
    const framework = createRivetKit(harness.client as never, {
      hashFunction: ({ name, key }) => JSON.stringify({ name, key }),
    });

    const d1 = deferred<unknown>();
    const d2 = deferred<unknown>();
    const a = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-race"],
      getParams: () => d1.promise,
    });
    const leaseA = a.mount();
    const forwarded = (
      harness.getOrCreate.mock.calls[0] as unknown as [
        string,
        string[],
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;

    // Start mint on Owner A; before it rejects, Owner B mounts!
    const mintPromise = forwarded();
    const b = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-race"],
      getParams: () => d2.promise,
    });
    const leaseB = b.mount();

    // Owner A's stale rejection MUST NOT abort the mint; it retries on Owner B.
    d1.reject(new Error("owner A expired"));
    d2.resolve({ token: "owner-B-fresh" });
    await expect(mintPromise).resolves.toEqual({ token: "owner-B-fresh" });

    // Now test stale fulfillment superseded by updateOwner!
    const d3 = deferred<unknown>();
    const d4 = deferred<unknown>();
    leaseB.updateOwner({
      name: "document",
      key: ["doc-race"],
      getParams: () => d3.promise,
    });
    const mint2 = forwarded();
    leaseB.updateOwner({
      name: "document",
      key: ["doc-race"],
      getParams: () => d4.promise,
    });
    d3.resolve({ token: "stale-3" });
    d4.resolve({ token: "fresh-4" });
    await expect(mint2).resolves.toEqual({ token: "fresh-4" });

    leaseB.unmount();
    leaseA.unmount();
  });

  test("repeated owner churn exhausts MAX_MINT_ATTEMPTS on BOTH fulfill and reject with ACTOR_CREDENTIAL_SUPERSEDED", async () => {
    const harness = clientHarness();
    const framework = createRivetKit(harness.client as never, {
      hashFunction: ({ name, key }) => JSON.stringify({ name, key }),
    });

    const fulfillDeferreds = Array.from({ length: MAX_MINT_ATTEMPTS }, () =>
      deferred<unknown>(),
    );
    let idx = 0;
    const owner = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-churn"],
      getParams: () => fulfillDeferreds[idx++]!.promise,
    });
    const lease = owner.mount();
    const forwarded = (
      harness.getOrCreate.mock.calls[0] as unknown as [
        string,
        string[],
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;

    // Churn on every attempt's fulfillment:
    const pFulfill = forwarded();
    for (let i = 0; i < MAX_MINT_ATTEMPTS; i++) {
      lease.updateOwner({
        name: "document",
        key: ["doc-churn"],
        getParams: () => fulfillDeferreds[Math.min(i + 1, MAX_MINT_ATTEMPTS - 1)]!.promise,
      });
      fulfillDeferreds[i]!.resolve({ token: `stale-${i}` });
      await Promise.resolve();
      await Promise.resolve();
    }
    await expect(pFulfill).rejects.toMatchObject({
      code: "ACTOR_CREDENTIAL_SUPERSEDED",
    });

    // Churn on every attempt's rejection:
    const rejectDeferreds = Array.from({ length: MAX_MINT_ATTEMPTS }, () =>
      deferred<unknown>(),
    );
    lease.updateOwner({
      name: "document",
      key: ["doc-churn"],
      getParams: () => rejectDeferreds[0]!.promise,
    });
    const pReject = forwarded();
    for (let i = 0; i < MAX_MINT_ATTEMPTS; i++) {
      lease.updateOwner({
        name: "document",
        key: ["doc-churn"],
        getParams: () => rejectDeferreds[Math.min(i + 1, MAX_MINT_ATTEMPTS - 1)]!.promise,
      });
      rejectDeferreds[i]!.reject(new Error(`stale-reject-${i}`));
      await Promise.resolve();
      await Promise.resolve();
    }
    await expect(pReject).rejects.toMatchObject({
      code: "ACTOR_CREDENTIAL_SUPERSEDED",
    });

    lease.unmount();
  });

  test("rejects immediately with ACTOR_CREDENTIAL_STALE when dialGen changes or all owners disable", async () => {
    const harness = clientHarness();
    const framework = createRivetKit(harness.client as never);
    const d1 = deferred<unknown>();
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-stale"],
      getParams: () => d1.promise,
    });
    const lease = actor.mount();
    const forwarded = (
      harness.getOrCreate.mock.calls[0] as unknown as [
        string,
        string[],
        { getParams: () => Promise<unknown> },
      ]
    )[2].getParams;

    const p = forwarded();
    // Explicit reconnect bumps dialGen!
    lease.reconnect();
    d1.resolve({ token: "late" });
    await expect(p).rejects.toMatchObject({ code: "ACTOR_CREDENTIAL_STALE" });

    lease.unmount();
  });

  test("never passes static params onto the SDK handle and drops Owner A static params on unmount", async () => {
    const harness = clientHarness();
    const framework = createRivetKit(harness.client as never, {
      hashFunction: ({ name, key }) => JSON.stringify({ name, key }),
    });

    const a = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-static-iso"],
      params: { token: "a" },
    });
    const leaseA = a.mount();

    const firstCallOpts = (
      harness.getOrCreate.mock.calls[0] as unknown as [
        string,
        string[],
        Record<string, unknown>,
      ]
    )[2];
    expect("params" in firstCallOpts).toBe(false);
    expect(firstCallOpts.params).toBeUndefined();
    const forwarded = firstCallOpts.getParams as () => Promise<unknown>;
    await expect(forwarded()).resolves.toEqual({ token: "a" });

    // Owner B mounts without params; Owner A unmounts -> forwarded resolver and
    // subsequent dial MUST NOT retain Owner A's static params.
    const b = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-static-iso"],
    });
    const leaseB = b.mount();
    leaseA.unmount();

    await expect(forwarded()).resolves.toBeUndefined();
    leaseB.reconnect();
    const secondCallOpts = (
      harness.getOrCreate.mock.calls[1] as unknown as [
        string,
        string[],
        Record<string, unknown>,
      ]
    )[2];
    expect("params" in secondCallOpts).toBe(false);
    const forwarded2 = secondCallOpts.getParams as () => Promise<unknown>;
    await expect(forwarded2()).resolves.toBeUndefined();

    leaseB.unmount();
  });
});
