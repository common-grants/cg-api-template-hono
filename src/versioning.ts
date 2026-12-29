/**
 * CommonGrants protocol version support: version negotiation and discovery.
 *
 * Attach {@link negotiateVersion} to each protocol route's definition and read
 * `c.var.protocolVersion` in its handler. Attaching it to a router instead
 * would also run it for unknown paths, which must stay ordinary 404s.
 *
 * This module imports nothing from the rest of the template, so an existing API
 * can copy it. The rules it follows are at
 * https://commongrants.org/protocol/versioning/.
 */

import { createRoute, z } from "@hono/zod-openapi";
import { createMiddleware } from "hono/factory";
import {
  ErrorSchema,
  OkSchema,
  ProtocolVersionSchema,
  VersionConflictDetailSchema,
  VersionDiscoverySchema,
  VersionMalformedDetailSchema,
  VersionUnsupportedDetailSchema,
  type VersionErrorResponseSchema,
} from "@common-grants/sdk/schemas";

// ############################################################################
// Served versions
// ############################################################################

export const SERVED_VERSIONS = ["0.4.0", "0.5.0", "0.6.0"] as const;

export type ServedVersion = (typeof SERVED_VERSIONS)[number];

/** Served when a request doesn't name a version. */
export const DEFAULT_VERSION = "0.5.0" satisfies ServedVersion;

// ############################################################################
// Negotiation
// ############################################################################

type VersionErrorCode = "version.malformed" | "version.conflict" | "version.unsupported";

export type VersionResolution =
  { ok: true; version: ServedVersion } | { ok: false; code: VersionErrorCode; requested: string };

/** Picks the version to serve for a `CG-Version` header value. */
export function resolveVersion(header: string | undefined): VersionResolution {
  if (header === undefined) return { ok: true, version: DEFAULT_VERSION };

  // Repeated header lines arrive joined by a comma, so this covers both forms.
  if (header.includes(",")) return { ok: false, code: "version.conflict", requested: header };

  const parsed = ProtocolVersionSchema.safeParse(header.trim());
  if (!parsed.success) return { ok: false, code: "version.malformed", requested: header };

  // Any patch of a served major and minor version is served.
  const majorMinor = parsed.data.slice(0, parsed.data.lastIndexOf(".") + 1);
  const version = SERVED_VERSIONS.find(served => served.startsWith(majorMinor));
  if (version === undefined) return { ok: false, code: "version.unsupported", requested: header };
  return { ok: true, version };
}

/**
 * The absolute URL of the discovery route, on the host and path prefix of the
 * request URL. A proxy, or Hono's `.mount()`, can hide the public host or prefix.
 */
export function discoveryUrl(requestUrl: string): string {
  const { origin, pathname } = new URL(requestUrl);
  // -1 when the path is percent-encoded: Hono decodes it to match, URL doesn't.
  const prefixEnd = Math.max(pathname.lastIndexOf("/common-grants/"), 0);
  return `${origin}${pathname.slice(0, prefixEnd)}/common-grants/versions`;
}

type VersionErrorBody = z.output<typeof VersionErrorResponseSchema>;

function versionErrorBody(
  { code, requested }: Extract<VersionResolution, { ok: false }>,
  requestUrl: string
): VersionErrorBody {
  const route = {
    field: "CG-Version" as const,
    supported: [...SERVED_VERSIONS],
    defaultVersion: DEFAULT_VERSION,
    discovery: discoveryUrl(requestUrl),
  };

  switch (code) {
    case "version.malformed":
      return {
        status: 400,
        message: "The CG-Version header is malformed",
        errors: [
          {
            ...route,
            code,
            message: `"${requested}" is not a full protocol version such as ${DEFAULT_VERSION}`,
            requested,
          },
        ],
      };
    case "version.conflict":
      return {
        status: 400,
        message: "The CG-Version header has more than one value",
        errors: [{ ...route, code, message: `Send one CG-Version value. Received: ${requested}` }],
      };
    case "version.unsupported":
      return {
        status: 406,
        message: "The requested CommonGrants version is not available",
        errors: [
          {
            ...route,
            code,
            message: `Version ${requested.trim()} is not served by this API. Supported versions: ${SERVED_VERSIONS.join(", ")}`,
            requested: requested.trim(),
            scope: "deployment",
          },
        ],
      };
  }
}

/** Selects the version before request validation, or answers with a version error. */
export const negotiateVersion = createMiddleware<{
  Variables: { protocolVersion: ServedVersion };
}>(async (c, next) => {
  const resolution = resolveVersion(c.req.header("CG-Version"));
  if (!resolution.ok) {
    const status = resolution.code === "version.unsupported" ? 406 : 400;
    c.header("Vary", "CG-Version", { append: true });
    return c.json(versionErrorBody(resolution, c.req.url), status);
  }

  c.set("protocolVersion", resolution.version);
  await next();

  // Set last: Hono drops headers set earlier when a handler returns a raw Response.
  c.header("Vary", "CG-Version", { append: true });
  c.header("CG-Version-Served", resolution.version);
});

// ############################################################################
// OpenAPI documentation
// ############################################################################

/**
 * The request header for a route that uses {@link negotiateVersion}. It is a
 * plain string because the middleware, not request validation, checks it.
 */
export const VersionRequestHeaderSchema = z.object({
  "CG-Version": z
    .string()
    .optional()
    .openapi({
      description: `The protocol version to serve, one of ${SERVED_VERSIONS.join(", ")}. Defaults to ${DEFAULT_VERSION}.`,
      example: DEFAULT_VERSION,
    }),
});

const VARY_HEADER = {
  Vary: {
    description: "Tells caches that the response depends on `CG-Version`",
    schema: { type: "string" as const, example: "CG-Version" },
  },
};

const SERVED_HEADER = {
  description: "The protocol version the response was served in",
  schema: { type: "string" as const, example: DEFAULT_VERSION },
};

/** The 400 version errors. A route's own validation errors share that status. */
export const VersionBadRequestSchema = ErrorSchema.extend({
  errors: z.tuple(
    [z.discriminatedUnion("code", [VersionMalformedDetailSchema, VersionConflictDetailSchema])],
    z.unknown()
  ),
});

/** The 406 version error. */
export const VersionNotAcceptableSchema = ErrorSchema.extend({
  errors: z.tuple([VersionUnsupportedDetailSchema], z.unknown()),
});

/** Response headers to document for each kind of response. */
export const VERSION_HEADERS = {
  /** A version was selected. */
  served: { "CG-Version-Served": { ...SERVED_HEADER, required: true }, ...VARY_HEADER },
  /** A 400, which can be a version error or an ordinary validation error. */
  servedOrVersionError: {
    "CG-Version-Served": {
      ...SERVED_HEADER,
      description: `${SERVED_HEADER.description}. Not sent on version errors.`,
    },
    ...VARY_HEADER,
  },
  /** Always a version error. */
  versionError: VARY_HEADER,
};

// ############################################################################
// Discovery
// ############################################################################

/** The `data` of the discovery response. */
export const VERSION_DISCOVERY: z.output<typeof VersionDiscoverySchema> = {
  versions: [...SERVED_VERSIONS],
  defaultVersion: DEFAULT_VERSION,
};

/** Must not use {@link negotiateVersion}: discovery ignores `CG-Version`. */
export const versionsRoute = createRoute({
  method: "get",
  path: "/common-grants/versions",
  tags: ["Versions"],
  summary: "List supported versions",
  description:
    "List the protocol versions this API serves and its default version. " +
    "Ignores the `CG-Version` request header.",
  responses: {
    200: {
      description: "The protocol versions this API serves",
      content: { "application/json": { schema: OkSchema(VersionDiscoverySchema) } },
    },
  },
});
