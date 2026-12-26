import { App } from "./application.ts";
import { autoLoadMetadata } from "./metadata-loader.ts";
import type { AppOptions, Constructor } from "./types.ts";

export type ModwireCreateOptions = Omit<AppOptions, "module">;

/**
 * NestJS-style factory for creating and initializing a Modwire application
 * with automatic `.modwire/metadata.json` discovery.
 */
export class ModwireFactory {
  static async create(
    rootModule: Constructor,
    options: ModwireCreateOptions = {},
  ): Promise<App> {
    const metadata =
      options.metadata === false
        ? undefined
        : (options.metadata ?? (await autoLoadMetadata()));

    const app = new App({
      ...options,
      module: rootModule,
      metadata: metadata ?? false,
    });
    await app.init();
    return app;
  }
}
