<script lang="ts">
  import { untrack } from "svelte";
  import {
    createConnectionHealth,
    createRivetContext,
    type AnyActorRegistry,
  } from "../../src/lib/index.js";

  interface Props {
    requestId: string;
    endpoint: string;
    onEnterRender?: (requestId: string) => Promise<string>;
    onRendered?: (info: {
      requestId: string;
      status: string;
      healthStatus: string;
      hash: string;
      phase: string;
    }) => void;
  }

  let props: Props = $props();

  const initialId = untrack(() => props.requestId);
  const initialEndpoint = untrack(() => props.endpoint);
  const enterRender = untrack(() => props.onEnterRender);

  const ctx = createRivetContext<AnyActorRegistry>(`SsrTest_${initialId}`);
  const rivet = ctx.setup(initialEndpoint);
  const actor = rivet.useActor(() => ({
    name: "chat" as never,
    key: ["room", props.requestId],
  }));
  const health = createConnectionHealth(() => ({
    chat: actor,
  }));

  // Suspend INSIDE the awaited Svelte 5 server render so two concurrent
  // `await render(SsrHost, ...)` calls overlap inside the component body.
  const phase = enterRender ? await enterRender(initialId) : "sync";

  untrack(() => props.onRendered)?.({
    requestId: initialId,
    status: actor.connStatus,
    healthStatus: health.status,
    hash: actor.hash,
    phase,
  });
</script>

<div
  data-request={props.requestId}
  data-status={actor.connStatus}
  data-health={health.status}
  data-phase={phase}
>
  {props.requestId}:{actor.connStatus}:{phase}
</div>
