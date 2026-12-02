import { flushSync } from "svelte";
import { describe, expect } from "vitest";
import { createConnectionHealth } from "../src/lib/connection-health.svelte.js";
import { testWithEffect } from "../src/lib/testing/index.js";

describe("createConnectionHealth (compiled Svelte 5)", () => {
  testWithEffect("reads each source getter once per snapshot", () => {
    let statusReads = 0;
    let errorReads = 0;
    const source = {
      get connStatus() {
        statusReads += 1;
        return "connected";
      },
      get error() {
        errorReads += 1;
        return null;
      },
    };

    const health = createConnectionHealth(() => ({ chat: source }));

    expect(health.status).toBe("connected");
    expect(health.connected).toBe(1);
    expect(health.total).toBe(1);
    expect(health.unhealthy).toEqual([]);
    expect(health.actors.chat.status).toBe("connected");
    expect(statusReads).toBe(1);
    expect(errorReads).toBe(1);
  });

  testWithEffect("distinguishes connected, degraded, connecting, offline, and empty", () => {
    let chatStatus = $state("connected");
    let inboxStatus = $state("connected");
    let chatError = $state<Error | null>(null);

    const health = createConnectionHealth(() => ({
      chat: { connStatus: chatStatus, error: chatError },
      inbox: { connStatus: inboxStatus, error: null },
    }));

    expect(health.status).toBe("connected");
    expect(health.connected).toBe(2);
    expect(health.total).toBe(2);
    expect(health.unhealthy).toEqual([]);

    inboxStatus = "disconnected";
    flushSync();
    expect(health.status).toBe("degraded");
    expect(health.connected).toBe(1);
    expect(health.unhealthy).toEqual(["inbox"]);

    chatStatus = "connecting";
    flushSync();
    expect(health.status).toBe("connecting");
    expect(health.connected).toBe(0);
    expect(health.unhealthy).toEqual(["chat", "inbox"]);

    chatStatus = "disconnected";
    chatError = new Error("lost");
    flushSync();
    expect(health.status).toBe("offline");
    expect((health.actors.chat.error as Error | null)?.message).toBe("lost");

    const emptyHealth = createConnectionHealth(() => ({}) as Record<string, { connStatus: string; error: null }>);
    expect(emptyHealth.total).toBe(0);
    expect(emptyHealth.connected).toBe(0);
    expect(emptyHealth.status).toBe("connecting");
    expect(emptyHealth.unhealthy).toEqual([]);
  });

  testWithEffect(
    "F19: scalar $derived selectors suppress downstream reruns on 5 error-only updates (1 status + 1 connected vs 6 + 6 baseline)",
    () => {
      const chatStatus = $state("connected");
      let inboxStatus = $state("connected");
      let chatError = $state<Error | null>(null);

      const health = createConnectionHealth(() => ({
        chat: { connStatus: chatStatus, error: chatError },
        inbox: { connStatus: inboxStatus, error: null },
      }));

      let statusRuns = 0;
      let connectedRuns = 0;
      let totalRuns = 0;
      let actorsRuns = 0;

      $effect(() => {
        void health.status;
        statusRuns += 1;
      });
      $effect(() => {
        void health.connected;
        connectedRuns += 1;
      });
      $effect(() => {
        void health.total;
        totalRuns += 1;
      });
      $effect(() => {
        void health.actors;
        actorsRuns += 1;
      });
      flushSync();

      expect(statusRuns).toBe(1);
      expect(connectedRuns).toBe(1);
      expect(totalRuns).toBe(1);
      expect(actorsRuns).toBe(1);

      // 5 error-only updates while status/connected/total stay constant:
      for (let i = 1; i <= 5; i++) {
        chatError = new Error(`transient-${i}`);
        flushSync();
      }

      // Memoized scalar $deriveds stay at 1 execution each (down from 6 + 6 baseline).
      expect(statusRuns).toBe(1);
      expect(connectedRuns).toBe(1);
      expect(totalRuns).toBe(1);
      // Detailed actors snapshot still propagates all 5 error updates.
      expect(actorsRuns).toBe(6);
      expect((health.actors.chat.error as Error | null)?.message).toBe(
        "transient-5",
      );

      // Actual connectivity change still updates status & connected (but not total).
      inboxStatus = "disconnected";
      flushSync();
      expect(health.status).toBe("degraded");
      expect(health.connected).toBe(1);
      expect(statusRuns).toBe(2);
      expect(connectedRuns).toBe(2);
      expect(totalRuns).toBe(1);
    },
  );
});
