# Testing & Plugins

## HTTP Testing via `app.fetch()`

Every Modwire app exposes the standard Fetch API interface, so HTTP tests run in milliseconds without opening sockets:

```ts
const app = await ModwireFactory.create(AppModule, { metadata: false });
const res = await app.fetch(new Request("http://localhost/api/v1/health"));
expect(res.status).toBe(200);
await app.close();
```

## Mocking Dependencies with `Test.createTestingModule()`

Override any provider anywhere in the module graph (including inside imported feature modules):

```ts
import { Test } from "modwire";

const moduleRef = await Test.createTestingModule({
  imports: [UsersModule],
})
  .overrideProvider(EmailService)
  .useValue({ send: () => "mocked" })
  .compile();

const res = await moduleRef.fetch(new Request("http://localhost/users/welcome"));
expect(res.status).toBe(200);
await moduleRef.close();
```

Supports `.useValue()`, `.useClass()`, and `.useFactory()`.

## Plugins

Extend Modwire without modifying core using `ModwirePlugin`:

```ts
const metricsPlugin: ModwirePlugin = {
  name: "metrics",
  providers: [MetricsService],
  middleware: [MetricsMiddleware],
  onInit(ctx) {
    // Runs before module compilation
  },
  extendOpenApi(doc) {
    return { ...doc, info: { ...doc.info, description: "With metrics" } };
  },
  onClose() {
    // Runs on app.close()
  },
};
```
