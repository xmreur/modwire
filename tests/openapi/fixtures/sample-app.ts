import {
  Body,
  ConflictError,
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundError,
  Param,
  Post,
  Query,
  UnauthorizedError,
  UseMiddleware,
  type ModwireMiddleware,
  type NextFunction,
  type RequestContext,
} from "../../../src/index.ts";

@Injectable()
export class SampleAuthMiddleware implements ModwireMiddleware {
  async use(ctx: RequestContext, next: NextFunction): Promise<Response> {
    if (!ctx.headers.get("authorization")) {
      throw new UnauthorizedError("Missing authorization header");
    }
    return next();
  }
}

export interface Address {
  city: string;
  zip?: string;
}

export interface TreeNode {
  value: string;
  children: TreeNode[];
}

export interface User {
  id: string;
  name: string;
  role: "admin" | "member";
  bio: string | null;
  address?: Address;
}

export interface CreateUser {
  name: string;
  role: "admin" | "member";
  bio?: string | null;
}

@Controller("/users")
export class SampleUsersController {
  /**
   * List all users
   */
  @Get("/")
  async findAll(@Query("page") _page?: number): Promise<User[]> {
    return [];
  }

  @Get("/:id")
  async findOne(@Param("id") id: string): Promise<User> {
    if (id === "0") {
      throw new NotFoundError("User not found");
    }
    return { id, name: "Ada", role: "admin", bio: null };
  }

  @Post("/")
  @HttpCode(201)
  @UseMiddleware(SampleAuthMiddleware)
  async create(@Body() body: CreateUser): Promise<User> {
    if (!body.name) {
      throw new ConflictError("Duplicate user");
    }
    return { id: "1", name: body.name, role: body.role, bio: body.bio ?? null };
  }

  @Delete("/:id")
  async remove(@Param("id") _id: string): Promise<void> {}

  @Get("/tree")
  getTree(): TreeNode {
    return { value: "root", children: [] };
  }

  @Get("/tree/raw")
  rawTree(): Response {
    const node: TreeNode = { value: "root", children: [] };
    return Response.json(node);
  }
}

@Module({
  controllers: [SampleUsersController],
})
export class SampleUsersModule {}

@Module({
  prefix: "/api/v1",
  imports: [SampleUsersModule],
})
export class SampleAppModule {}
