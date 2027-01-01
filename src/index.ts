// Core application & context
export { App } from "./core/application.ts";
export {
  PROTECTED_CONTEXT_KEYS,
  RequestContext,
  type MatchedRouteInfo,
  type ProtectedContextKey,
  type RequestContextExtensions,
} from "./core/context.ts";
export {
  ModwireFactory,
  type ModwireCreateOptions,
} from "./core/factory.ts";
export { MetadataRegistry } from "./core/metadata.ts";

// Modules
export { Module, type ModuleOptions } from "./modules/module.ts";

// Controllers & route/parameter decorators
export {
  Controller,
  UseMiddleware,
  type ControllerOptions,
} from "./controllers/controller.ts";
export {
  Body,
  BodyLimit,
  Cookies,
  Ctx,
  Delete,
  Get,
  Head,
  Header,
  Headers,
  HttpCode,
  Options,
  Param,
  Patch,
  Post,
  Put,
  Query,
  RateLimit,
  Req,
  SkipRateLimit,
  Sse,
  UploadedFile,
  UploadedFiles,
} from "./controllers/decorators.ts";

// Dependency Injection
export {
  Inject,
  Injectable,
  Optional,
  type ClassProvider,
  type ExistingProvider,
  type FactoryInjectSpec,
  type FactoryProvider,
  type InjectableOptions,
  type Provider,
  type ValueProvider,
} from "./container/provider.ts";
export { ProviderScopes, type ProviderScope } from "./container/scopes.ts";
export { createToken, Token, type InjectionToken } from "./container/token.ts";

// Middleware
export {
  isMiddlewareClass,
  type Middleware,
  type MiddlewareClass,
  type MiddlewareInput,
  type ModwireMiddleware,
  type NextFunction,
} from "./middleware/middleware.ts";

// HTTP helpers
export {
  DEFAULT_MAX_BODY_BYTES,
  type ParseBodyOptions,
} from "./http/body.ts";
export type { CookieOptions } from "./http/cookies.ts";
export {
  DEFAULT_SSE_HEARTBEAT_COMMENT,
  DEFAULT_SSE_HEARTBEAT_MS,
  formatSseComment,
  formatSseEvent,
  type SseCleanup,
  type SseEvent,
  type SseOptions,
  type SseProducer,
  type SseStream,
} from "./http/sse.ts";
export {
  DEFAULT_UPLOAD_FIELD,
  type UploadedFileOptions,
  type UploadedFilesOptions,
} from "./http/upload.ts";

// Validation (Standard Schema v1 + JSON Schema validator)
export {
  coerceParamValue,
  createJsonSchemaValidator,
  validateWithSchema,
} from "./validation/validator.ts";

// Testing utilities
export {
  Test,
  TestingModule,
  TestingModuleBuilder,
  type OverrideProviderBuilder,
} from "./testing/testing-module.ts";

// Built-in modular utilities (Config, Logging, Security)
export {
  CONFIG_DATA_TOKEN,
  ConfigService,
  createConfigModule,
  type ConfigModuleOptions,
} from "./config/config.ts";
export {
  formatRequestLog,
  formatStartupBanner,
  isDevMode,
  type LoggingOptions,
  type RequestLogEntry,
} from "./logging/dev-logger.ts";
export {
  ConsoleLogger,
  LOGGER_TOKEN,
  requestLoggerMiddleware,
  type ConsoleLoggerOptions,
  type Logger,
  type LogLevel,
} from "./logging/logger.ts";
export {
  CacheRateLimitStore,
  corsMiddleware,
  MemoryRateLimitStore,
  rateLimitMiddleware,
  securityHeadersMiddleware,
  type CacheRateLimitStoreOptions,
  type CorsOptions,
  type MemoryRateLimitStoreOptions,
  type RateLimitAlgorithm,
  type RateLimitCacheLike,
  type RateLimitHeadersMode,
  type RateLimitHit,
  type RateLimitOptions,
  type RateLimitOverrideOptions,
  type RateLimitRouteConfig,
  type RateLimitStore,
  type RateLimitStoreOption,
  type SecurityHeadersOptions,
} from "./security/security.ts";

// OpenAPI 3.1
export {
  ApiOperation,
  ApiResponse,
  type ApiOperationOptions,
  type ApiResponseOverride,
} from "./openapi/decorators.ts";
export {
  FRAMEWORK_ERROR_SCHEMA,
  FRAMEWORK_ERROR_SCHEMA_NAME,
} from "./openapi/errors.ts";
export {
  generateOpenApiDocument,
  type OpenApiDocument,
  type OpenApiOperation,
  type OpenApiParameter,
  type OpenApiRequestBody,
  type OpenApiResponse,
} from "./openapi/generator.ts";
export {
  renderScalarHtml,
  type OpenApiDocsConfig,
  type OpenApiDocsOption,
} from "./openapi/scalar.ts";
export type {
  AnalyzerDiagnostic,
  ExtractedAppMetadata,
  ExtractedBodyMetadata,
  ExtractedErrorHint,
  ExtractedParamIn,
  ExtractedParamMetadata,
  ExtractedResponseMetadata,
  ExtractedRouteMetadata,
  JsonSchema,
  OpenApiEncoding,
  OpenApiSecurityScheme,
} from "./openapi/metadata.ts";

// Errors
export {
  AppError,
  BadRequestError,
  ConflictError,
  DependencyResolutionError,
  ForbiddenError,
  formatErrorResponse,
  HttpError,
  InternalServerError,
  MethodNotAllowedError,
  ModuleCompilationError,
  ModwireError,
  NotFoundError,
  PayloadTooLargeError,
  RouteConflictError,
  ScopeCompatibilityError,
  TooManyRequestsError,
  UnauthorizedError,
  UnprocessableEntityError,
  UnsupportedMediaTypeError,
  type FrameworkErrorBody,
} from "./core/errors.ts";

// Core types & lifecycle contracts
export type {
  AbstractConstructor,
  AppOptions,
  CompiledAppMetadata,
  Constructor,
  ErrorHandler,
  HttpMethod,
  ListenOptions,
  ModwirePlugin,
  ModwirePluginContext,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
  OpenApiOptions,
  RouteInfo,
  ServerAdapter,
  ServerHandle,
  StandardSchemaIssue,
  StandardSchemaResult,
  StandardSchemaV1,
} from "./core/types.ts";
