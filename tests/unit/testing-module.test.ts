import { describe, expect, test } from "bun:test";
import {
  Controller,
  Get,
  Injectable,
  Module,
  Test,
} from "../../src/index.ts";

describe("Test.createTestingModule() & overrideProvider()", () => {
  test("overrides a provider inside an imported feature module with useValue, useClass, and useFactory", async () => {
    @Injectable()
    class EmailService {
      send(to: string): string {
        return `real-email:${to}`;
      }
    }

    @Injectable()
    class UsersService {
      constructor(private readonly email: EmailService) {}
      welcome(name: string) {
        return this.email.send(name);
      }
    }

    @Controller("/users")
    class UsersController {
      constructor(private readonly users: UsersService) {}

      @Get("/welcome")
      welcome() {
        return { sent: this.users.welcome("ada@example.com") };
      }
    }

    @Module({
      providers: [EmailService, UsersService],
      controllers: [UsersController],
      exports: [UsersService],
    })
    class UsersModule {}

    // 1. overrideProvider().useValue()
    const mod1 = await Test.createTestingModule({
      imports: [UsersModule],
    })
      .overrideProvider(EmailService)
      .useValue({
        send: (to: string) => `mock-email:${to}`,
      })
      .compile();

    const res1 = await mod1.fetch(new Request("http://localhost/users/welcome"));
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ sent: "mock-email:ada@example.com" });
    expect(mod1.get(UsersService).welcome("bob")).toBe("mock-email:bob");
    await mod1.close();

    // 2. overrideProvider().useClass() + createApp()
    @Injectable()
    class FakeEmailService {
      send(to: string) {
        return `fake-class:${to}`;
      }
    }

    const mod2 = await Test.createTestingModule({
      imports: [UsersModule],
    })
      .overrideProvider(EmailService)
      .useClass(FakeEmailService)
      .compile();

    const app2 = mod2.createApp({ prefix: "/api" });
    await app2.init();
    const res2 = await app2.fetch(
      new Request("http://localhost/api/users/welcome"),
    );
    expect(await res2.json()).toEqual({ sent: "fake-class:ada@example.com" });
    await app2.close();
    await mod2.close();

    // 3. overrideProvider().useFactory()
    const mod3 = await Test.createTestingModule({
      imports: [UsersModule],
    })
      .overrideProvider(EmailService)
      .useFactory(() => ({
        send: (to: string) => `factory:${to}`,
      }))
      .compile();

    const res3 = await mod3.fetch(new Request("http://localhost/users/welcome"));
    expect(await res3.json()).toEqual({ sent: "factory:ada@example.com" });
    await mod3.close();
  });
});
