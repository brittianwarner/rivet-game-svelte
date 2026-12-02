import { describe, expect, test, vi } from "vitest";
import { createRivetKitWithClient } from "../src/lib/rivetkit.svelte.js";

function createClient(
  resolveImpl: () => Promise<string> = () => Promise.resolve("actor-id"),
) {
  const resolve = vi.fn(resolveImpl);
  const handle = { resolve };
  const get = vi.fn(() => handle);
  const getOrCreate = vi.fn(() => handle);
  const client = {
    document: { get, getOrCreate },
  };

  return { client, get, getOrCreate, resolve };
}

describe("warmUp (compiled Svelte 5 browser env)", () => {
  test("resolves actor with getOrCreate without opening a connection", () => {
    const { client, get, getOrCreate, resolve } = createClient();
    const rivet = createRivetKitWithClient(client as never);

    rivet.warmUp({ name: "document" as never, key: "doc-1" });

    expect(getOrCreate).toHaveBeenCalledWith(["doc-1"], {});
    expect(get).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test("passes null createWithInput and createInRegion to getOrCreate", () => {
    const { client, getOrCreate } = createClient();
    const rivet = createRivetKitWithClient(client as never);

    rivet.warmUp({
      name: "document" as never,
      key: ["doc-1"],
      createWithInput: null,
      createInRegion: "atl",
    });

    expect(getOrCreate).toHaveBeenCalledWith(["doc-1"], {
      createInRegion: "atl",
      createWithInput: null,
    });
  });

  test("uses get when noCreate is requested", () => {
    const { client, get, getOrCreate, resolve } = createClient();
    const rivet = createRivetKitWithClient(client as never);

    rivet.warmUp({
      name: "document" as never,
      key: ["doc-1"],
      noCreate: true,
    });

    expect(get).toHaveBeenCalledWith(["doc-1"]);
    expect(getOrCreate).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test("deduplicates concurrent warm-ups and allows retry after completion or failure", async () => {
    let rejectResolve: ((error: Error) => void) | undefined;
    const { client, resolve } = createClient(
      () =>
        new Promise<string>((_res, rej) => {
          rejectResolve = rej;
        }),
    );
    const rivet = createRivetKitWithClient(client as never);

    rivet.warmUp({ name: "document" as never, key: ["doc-1"] });
    rivet.warmUp({ name: "document" as never, key: ["doc-1"] });
    expect(resolve).toHaveBeenCalledTimes(1);

    rejectResolve!(new Error("resolve failed"));
    await Promise.resolve();
    rivet.warmUp({ name: "document" as never, key: ["doc-1"] });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test("supports cyclic and BigInt warm-up inputs without throwing", () => {
    const { client, resolve } = createClient();
    const rivet = createRivetKitWithClient(client as never);
    const circular: { self?: unknown } = {};
    circular.self = circular;

    expect(() =>
      rivet.warmUp({
        name: "document" as never,
        key: ["doc-1"],
        createWithInput: circular,
      }),
    ).not.toThrow();
    expect(() =>
      rivet.warmUp({
        name: "document" as never,
        key: ["doc-2"],
        createWithInput: { cursor: 1n },
      }),
    ).not.toThrow();
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test("deprecated preloadActor alias still resolves and dispose blocks further warm-ups", async () => {
    const { client, getOrCreate, resolve } = createClient();
    const rivet = createRivetKitWithClient(client as never);

    rivet.preloadActor({ name: "document" as never, key: "doc-1" });
    expect(getOrCreate).toHaveBeenCalledWith(["doc-1"], {});
    expect(resolve).toHaveBeenCalledTimes(1);

    await rivet.dispose();
    rivet.warmUp({ name: "document" as never, key: "doc-2" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
