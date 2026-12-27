import { Inject } from "../container/provider.ts";
import { createToken, type Token } from "../container/token.ts";
import type { Queue } from "./queue.ts";
import type { JobOptions, QueueDriver } from "./types.ts";

export interface QueueGlobalConfig {
  readonly defaultJobOptions: JobOptions;
  readonly runWorkers: boolean;
  readonly shutdownTimeoutMs: number;
}

export const QUEUE_DRIVER_TOKEN: Token<QueueDriver> = createToken<QueueDriver>(
  "MODWIRE_QUEUE_DRIVER",
);

export const QUEUE_CONFIG_TOKEN: Token<QueueGlobalConfig> =
  createToken<QueueGlobalConfig>("MODWIRE_QUEUE_CONFIG");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const namedQueueTokens = new Map<string, Token<Queue<any, any>>>();

/**
 * Returns the canonical DI token for a named `Queue<TPayload, TResult>` registered via
 * `QueueModule.register({ name })`.
 * Useful with `Test.createTestingModule().overrideProvider(getQueueToken("emails"))`.
 */
export function getQueueToken<TPayload = unknown, TResult = unknown>(
  name: string,
): Token<Queue<TPayload, TResult>> {
  let token = namedQueueTokens.get(name);
  if (!token) {
    token = createToken<Queue<TPayload, TResult>>(`MODWIRE_QUEUE:${name}`);
    namedQueueTokens.set(name, token);
  }
  return token as Token<Queue<TPayload, TResult>>;
}

/**
 * Injects a named `Queue<TPayload>` registered with `QueueModule.register({ name })`.
 */
export function InjectQueue(name: string): ParameterDecorator {
  return Inject(getQueueToken(name));
}
