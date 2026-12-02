import type {
  AccessDeniedPolicy,
  ActionDefaults,
  ActorErrorLike,
  AnyActorRegistry,
  ParkReason,
  ParsedActorError,
  RetryMode,
  RivetContext,
  RivetKit,
  SvelteRivetKitOptions,
} from "../lib/index.js";
import {
  createRivetKitWithClient,
  isActorDestroyedError,
  isAuthForbiddenError,
  isAuthTokenError,
  parseActorError,
  withActorParams,
} from "../lib/index.js";
import type { Client } from "rivetkit/client";

type IsAny<T> = 0 extends 1 & T ? true : false;
type ExpectFalse<T extends false> = T;

const accessPolicy: AccessDeniedPolicy = "backoff";
const clientOptions = {
  actionDefaults: { timeout: 5_000, timeoutByAction: { getSnapshot: 1_000 } },
  connectionInspector: true,
  onAccessDenied: accessPolicy,
  parkedResetStabilityMs: 15_000,
  flapGuardThreshold: 3,
  onConnectionError: (_error: Error) => {},
} satisfies SvelteRivetKitOptions<AnyActorRegistry>;

export function configureContext(
  context: RivetContext<AnyActorRegistry>,
): RivetKit<AnyActorRegistry> {
  return context.setup(undefined, clientOptions);
}

export function configureActor(rivet: RivetKit<AnyActorRegistry>): void {
  const keyed = rivet.createReactiveActor({
    name: "chat" as never,
    key: ["room-1"],
    actionDefaults: { guardConnection: true },
    onConnectionError: (_error: Error) => {},
  });
  const byId = rivet.createReactiveActor({
    name: "chat" as never,
    actorId: "actor-123",
  });
  const _retryMode: RetryMode = keyed.retryMode;
  const _parkReason: ParkReason | null = keyed.parkReason;
  const _attemptError: Error | null = keyed.attemptError;
  const _retryAfterUntilMs: number | null = keyed.retryAfterUntilMs;
  void [_retryMode, _parkReason, _attemptError, _retryAfterUntilMs, byId];
  rivet.wakeParked();
  void rivet.dispose({ timeoutMs: 2_000 });
}

const client = {} as Client<AnyActorRegistry>;
const directRivet = createRivetKitWithClient<AnyActorRegistry>(client);
type DirectFactoryResultIsNotAny = ExpectFalse<IsAny<typeof directRivet>>;

// A direct factory call must expose the declared RivetKit surface, not `any`.
void directRivet.connectionInspector;
// @ts-expect-error Unknown properties must not pass through an `any` result.
void directRivet.notPartOfRivetKit;

const getActorOptions = withActorParams<AnyActorRegistry, never>(
  {
    name: "chat" as never,
    key: ["room-1"],
    actionDefaults: { guardConnection: true },
  },
  { token: "secret" },
);
const preservedActionDefaults: ActionDefaults | undefined =
  getActorOptions().actionDefaults;

// Serialized cross-realm actor errors are structural and need not be Error instances.
const serializedActorError: ActorErrorLike = {
  __type: "RivetError",
  group: "user",
  code: "FORBIDDEN",
  message: "Not allowed",
};

const parsedError: ParsedActorError | null = parseActorError(serializedActorError);
const _predicates: boolean[] = [
  isAuthForbiddenError(serializedActorError),
  isActorDestroyedError(serializedActorError),
  isAuthTokenError(serializedActorError),
];

void (0 as unknown as DirectFactoryResultIsNotAny);
void preservedActionDefaults;
void serializedActorError;
void parsedError;
void _predicates;
