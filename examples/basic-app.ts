import {
  App,
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundError,
  Param,
  Post,
  type Middleware,
} from "../src/index.ts";

interface User {
  id: string;
  name: string;
}

const requestLogger: Middleware = async (ctx, next) => {
  const start = performance.now();
  const res = await next();
  const ms = (performance.now() - start).toFixed(2);
  console.log(`[modwire] ${ctx.method} ${ctx.url.pathname} -> ${res.status} (${ms}ms)`);
  return res;
};

@Injectable()
class UsersService {
  private readonly users = new Map<string, User>([
    ["1", { id: "1", name: "Ada Lovelace" }],
  ]);

  findAll(): User[] {
    return [...this.users.values()];
  }

  findOne(id: string): User {
    const user = this.users.get(id);
    if (!user) throw new NotFoundError(`User "${id}" not found`);
    return user;
  }

  create(name: string): User {
    const id = String(this.users.size + 1);
    const user: User = { id, name };
    this.users.set(id, user);
    return user;
  }
}

@Controller("/users")
class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get("/")
  findAll() {
    return this.users.findAll();
  }

  @Get("/:id")
  findOne(@Param("id") id: string) {
    return this.users.findOne(id);
  }

  @Post("/")
  @HttpCode(201)
  create(@Body() body: { name: string }) {
    return this.users.create(body.name);
  }
}

@Module({
  controllers: [UsersController],
  providers: [UsersService],
})
class UsersModule {}

@Module({
  prefix: "/api/v1",
  imports: [UsersModule],
})
class AppModule {}

const app = new App({
  module: AppModule,
  middleware: [requestLogger],
});

await app.init();

console.log("Registered routes:", app.getRoutes());

const r1 = await app.fetch(new Request("http://localhost/api/v1/users"));
console.log("GET /api/v1/users:", r1.status, await r1.json());

const r2 = await app.fetch(
  new Request("http://localhost/api/v1/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Grace Hopper" }),
  }),
);
console.log("POST /api/v1/users:", r2.status, await r2.json());

const r3 = await app.fetch(new Request("http://localhost/api/v1/users/999"));
console.log("GET /api/v1/users/999:", r3.status, await r3.json());

await app.close();
