import type { EventEnvelope, EventTransport } from "../types.ts";

/**
 * Default zero-overhead in-process `EventTransport`.
 * Local delivery is performed directly by `EventBus`.
 */
export class MemoryEventTransport implements EventTransport {
  publish(_envelope: EventEnvelope): void {
    // Local listeners are dispatched directly by EventBus
  }

  subscribe(
    _onMessage: (envelope: EventEnvelope) => void | Promise<void>,
  ): void {
    // No remote subscriptions in-process
  }

  ping(): boolean {
    return true;
  }
}
