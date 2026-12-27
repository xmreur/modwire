import type { Constructor } from "../core/types.ts";
import type { EventListenerMetadata } from "./types.ts";

const listenerStore = new WeakMap<Constructor, EventListenerMetadata[]>();

export interface OnEventOptions {
  /** When `true`, automatically unsubscribes after handling the first matching event. */
  readonly once?: boolean;
}

export function getEventListenerMetadata(
  target: Constructor,
): readonly EventListenerMetadata[] {
  return listenerStore.get(target) ?? [];
}

/**
 * Marks a method on an `@Injectable()` class as an event listener for `pattern`
 * (supports exact names like `"user.created"` and wildcards like `"user.*"` or `"*"`).
 */
export function OnEvent(
  pattern: string,
  options: OnEventOptions = {},
): MethodDecorator {
  return (target, propertyKey) => {
    const ctor = target.constructor as Constructor;
    let list = listenerStore.get(ctor);
    if (!list) {
      list = [];
      listenerStore.set(ctor, list);
    }
    list.push({
      methodName: propertyKey,
      pattern,
      once: options.once ?? false,
    });
  };
}
