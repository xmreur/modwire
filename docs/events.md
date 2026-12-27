# Events (`modwire/events`)

`modwire/events` provides a zero-dependency, runtime-portable typed event bus supporting **in-process** and **distributed Redis Pub/Sub** events, declarative `@OnEvent(...)` DI listeners, dot-separated wildcards (`"user.*"`, `"order.**"`, `"*"`), `emit()` / `emitSync()`, and `waitFor()`.

---

## Quick Start

1. Register `EventsModule.forRoot({ global: true, listeners: [...] })` in `AppModule`.
2. Inject `EventBus<AppEvents>` anywhere to emit typed events.
3. Decorate listener methods with `@OnEvent(...)`.

```ts
import { Injectable, Module } from "modwire";
import {
  EventBus,
  EventsModule,
  OnEvent,
  type EventMeta,
} from "modwire/events";

export interface AppEvents {
  "user.created": { userId: string; email: string };
  "note.updated": { noteId: string; title: string };
}

@Injectable()
export class AuditListener {
  constructor(private readonly audit: AuditService) {}

  @OnEvent("user.created")
  async onUserCreated(payload: AppEvents["user.created"], meta: EventMeta) {
    await this.audit.record(meta.event, payload.userId);
  }

  @OnEvent("note.*")
  onAnyNoteEvent(payload: unknown, meta: EventMeta) {
    console.log(`[${meta.source}] ${meta.event}`, payload);
  }
}

@Injectable()
export class UsersService {
  constructor(private readonly events: EventBus<AppEvents>) {}

  async createUser(email: string) {
    const user = await this.repo.create(email);
    await this.events.emit("user.created", { userId: user.id, email });
    return user;
  }
}

@Module({
  imports: [
    EventsModule.forRoot({
      global: true,
      listeners: [AuditListener],
      imports: [AuditModule],
    }),
  ],
  providers: [UsersService],
})
export class AppModule {}
```

---

## Feature Module Listeners (`EventsModule.register`)

Register additional `@OnEvent(...)` listeners inside feature modules without re-configuring the root bus:

```ts
@Module({
  imports: [
    EventsModule.register({
      listeners: [BillingListener],
      imports: [BillingModule],
    }),
  ],
})
export class BillingEventsModule {}
```

---

## Distributed Events with `RedisEventTransport`

`RedisEventTransport` has **zero third-party runtime dependencies** and works with `ioredis`, `node-redis` v4+, and `Bun.RedisClient`. Pass separate `publisher` and `subscriber` connections (required by Redis Pub/Sub):

```ts
import Redis from "ioredis";
import { EventsModule, RedisEventTransport } from "modwire/events";

EventsModule.forRoot({
  global: true,
  transport: new RedisEventTransport({
    publisher: new Redis(process.env.REDIS_URL!),
    subscriber: new Redis(process.env.REDIS_URL!),
    channelPrefix: "myapp:events:",
  }),
  listeners: [AuditListener],
});
```

Each node stamps outgoing envelopes with its own `originId`, so locally-emitted events are delivered once locally (`meta.source === "local"`) and once remotely on every other instance (`meta.source === "remote"`) without duplicate loops.

---

## `EventBus` API & Error Handling

| Method | Description |
| --- | --- |
| `emit(event, payload)` | Publish and await all matching listeners |
| `emitSync(event, payload)` | Fire-and-forget dispatch (errors isolated via `onError`, never unhandled) |
| `on(pattern, handler)` | Subscribe programmatically (returns unsubscribe function) |
| `once(pattern, handler)` | One-shot subscription |
| `off(pattern, handler?)` | Remove a specific handler or all handlers for a pattern |
| `waitFor(event, opts?)` | Await the next matching event (supports `filter` and `timeoutMs`) |
| `listenerCount(pattern?)` | Count active subscriptions |
| `ping(timeoutMs?)` | Timed transport health check `{ ok, latencyMs, error? }` |

### Wildcard Patterns
- `"*"` or `"**"` — matches all events
- `"user.*"` — matches single segment (`"user.created"`, `"user.deleted"`)
- `"order.**"` — matches any nested segments (`"order.item.added"`)

### Error Strategy
- `errorStrategy: "throw"` (default for `await emit()`): rethrows a single listener error, or `AggregateError` if multiple listeners fail.
- `errorStrategy: "ignore"`: isolates listener failures while still invoking `onError(error, meta)` if configured.

---

## Testing

Swap `EventBus` cleanly in tests using `Test.createTestingModule().overrideProvider(EventBus)`:

```ts
import { Test } from "modwire";
import { EventBus } from "modwire/events";

const spyBus = new EventBus();
const testing = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(EventBus)
  .useValue(spyBus)
  .compile();
```
