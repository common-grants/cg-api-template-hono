import { request as httpRequest } from "node:http";
import { serve } from "@hono/node-server";
import { VersionDiscoverySchema, VersionErrorResponseSchema } from "@common-grants/sdk/schemas";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { discoveryUrl, negotiateVersion, resolveVersion } from "../src/versioning.js";
import { aMalformedOpportunity, anOpportunity, pageOf, stubRepository } from "./support.js";
import type { StubResponses } from "./support.js";

const BASE = "/common-grants/opportunities";
const DISCOVERY = "/common-grants/versions";
const DISCOVERY_URL = `http://localhost${DISCOVERY}`;
const SUPPORTED = ["0.4.0", "0.5.0", "0.6.0"];
const DISCOVERY_DATA = { versions: SUPPORTED, defaultVersion: "0.5.0" };
const UUID = "00000000-0000-4000-8000-000000000000";

const RICH = {
  identifiers: { "opp:us:fon": { id: "EXAMPLE-2026-001" } },
  funders: { primary: { id: "c1d2e3f4-a5b6-4c7d-8e9f-000000000001", name: "Example Agency" } },
};

interface RouteCase {
  name: string;
  method: "GET" | "POST";
  path: string;
  body?: string;
  /** A request the route's own validation rejects. */
  invalid: { path: string; body?: string };
}

const ROUTES: RouteCase[] = [
  { name: "list", method: "GET", path: BASE, invalid: { path: `${BASE}?page=0` } },
  { name: "get", method: "GET", path: `${BASE}/${UUID}`, invalid: { path: `${BASE}/not-a-uuid` } },
  {
    name: "search",
    method: "POST",
    path: `${BASE}/search`,
    body: "{}",
    invalid: { path: `${BASE}/search`, body: JSON.stringify({ pagination: { page: 0 } }) },
  },
];

interface Envelope {
  status: number;
  message: string;
  errors: { field?: string; code?: string; message: string }[];
  data?: Record<string, unknown>;
  items?: Record<string, unknown>[];
}

function harness(responses?: StubResponses) {
  const item = anOpportunity(RICH);
  const stub = stubRepository(
    responses ?? { list: pageOf([item]), get: item, search: pageOf([item]) }
  );
  return { app: createApp(stub), calls: stub.calls };
}

function send(
  app: ReturnType<typeof createApp> | Hono,
  { method, path, body }: { method: string; path: string; body?: string },
  version?: string
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (version !== undefined) headers["CG-Version"] = version;
  return app.request(path, { method, headers, body });
}

function expectVersionHeaders(res: Response, served: string | null) {
  expect(res.headers.get("CG-Version-Served")).toBe(served);
  expect(res.headers.get("Vary")).toBe("CG-Version");
}

describe("resolveVersion", () => {
  it.each([
    [undefined, "0.5.0"],
    ["0.4.0", "0.4.0"],
    ["0.5.0", "0.5.0"],
    ["0.6.0", "0.6.0"],
    ["0.4.9", "0.4.0"],
    ["0.5.3", "0.5.0"],
    ["0.6.1", "0.6.0"],
    [" 0.4.0\t", "0.4.0"],
  ])("serves %j as %s", (header, version) => {
    expect(resolveVersion(header)).toEqual({ ok: true, version });
  });

  it.each([
    ["", "version.malformed"],
    ["   ", "version.malformed"],
    ["banana", "version.malformed"],
    [" v0.5.0 ", "version.malformed"],
    ["0.5", "version.malformed"],
    ["00.5.0", "version.malformed"],
    ["0.5.0,0.5.0", "version.conflict"],
    ["0.4.0, 0.6.0", "version.conflict"],
    // A comma wins over the format check.
    ["banana, 0.5.0", "version.conflict"],
    ["0.3.0", "version.unsupported"],
    ["0.7.0", "version.unsupported"],
    ["1.5.0", "version.unsupported"],
  ])("rejects %j as %s", (header, code) => {
    expect(resolveVersion(header)).toEqual({ ok: false, code, requested: header });
  });
});

describe("discoveryUrl", () => {
  it.each([
    ["http://localhost/common-grants/opportunities", DISCOVERY_URL],
    ["http://localhost/common-grants/opportunities/search", DISCOVERY_URL],
    [
      `https://api.example.org:8443/api/v2/common-grants/opportunities/${UUID}`,
      "https://api.example.org:8443/api/v2/common-grants/versions",
    ],
    ["http://localhost/common-grants/opportunities?next=/common-grants/x", DISCOVERY_URL],
    [
      "http://localhost/common-grants/v2/common-grants/opportunities",
      "http://localhost/common-grants/v2/common-grants/versions",
    ],
    ["http://localhost/common%2Dgrants/opportunities", DISCOVERY_URL],
  ])("maps %s to %s", (requestUrl, expected) => {
    expect(discoveryUrl(requestUrl)).toBe(expected);
  });
});

describe("GET /common-grants/versions", () => {
  it.each([undefined, "0.4.0", "banana", "", "0.7.0", "0.4.0, 0.5.0"])(
    "answers CG-Version %j with the same discovery document",
    async version => {
      const { app } = harness();

      const res = await send(app, { method: "GET", path: DISCOVERY }, version);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: unknown };
      expect(body).toEqual({ status: 200, message: expect.any(String), data: DISCOVERY_DATA });
      expect(VersionDiscoverySchema.safeParse(body.data).success).toBe(true);
      expect(res.headers.get("CG-Version-Served")).toBeNull();
      expect(res.headers.get("Vary")).toBeNull();
    }
  );
});

describe.each(ROUTES)("version negotiation on $name", route => {
  it.each([
    [undefined, "0.5.0"],
    ["0.4.0", "0.4.0"],
    ["0.5.0", "0.5.0"],
    ["0.6.0", "0.6.0"],
    ["0.4.9", "0.4.0"],
    ["0.5.3", "0.5.0"],
    ["0.6.1", "0.6.0"],
  ])("answers CG-Version %j in the shape of %s", async (version, served) => {
    const { app } = harness();

    const res = await send(app, route, version);

    expect(res.status).toBe(200);
    expectVersionHeaders(res, served);
    const body = (await res.json()) as Envelope;
    const opportunity = body.data ?? body.items?.[0];
    expect(opportunity).toHaveProperty("id");
    expect({ identifiers: opportunity?.identifiers, funders: opportunity?.funders }).toEqual(
      served === "0.4.0" ? {} : RICH
    );
  });

  it("ignores a version in the query string", async () => {
    const { app } = harness();

    const res = await send(app, { ...route, path: `${route.path}?CG-Version=0.4.0` });

    expect(res.status).toBe(200);
    expectVersionHeaders(res, "0.5.0");
  });

  it("keeps the version headers on a validation 400", async () => {
    const { app } = harness();

    const res = await send(app, { ...route, ...route.invalid }, "0.4.0");

    expect(res.status).toBe(400);
    expectVersionHeaders(res, "0.4.0");
    const body = (await res.json()) as Envelope;
    expect(body.message).toBe("Invalid request");
    expect(body.errors.map(e => e.field)).not.toContain("CG-Version");
    expect(VersionErrorResponseSchema.safeParse(body).success).toBe(false);
  });

  it.each([
    ["the repository throws", { throws: new Error("database is on fire") }],
    [
      "the repository returns malformed data",
      {
        list: pageOf([aMalformedOpportunity()]),
        get: aMalformedOpportunity(),
        search: pageOf([aMalformedOpportunity()]),
      },
    ],
  ])("keeps the version headers on a 500 when %s", async (_why, responses) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = harness(responses);

    const res = await send(app, route, "0.6.0");
    spy.mockRestore();

    expect(res.status).toBe(500);
    expectVersionHeaders(res, "0.6.0");
  });
});

it("keeps the version headers on a 404 from get", async () => {
  const { app } = harness({ get: null });

  const res = await send(app, { method: "GET", path: `${BASE}/${UUID}` }, "0.4.0");

  expect(res.status).toBe(404);
  expectVersionHeaders(res, "0.4.0");
});

it("keeps the version headers on a 400 for a body that is not JSON", async () => {
  const { app } = harness();

  const res = await send(app, { method: "POST", path: `${BASE}/search`, body: "{ nope" }, "0.6.0");

  expect(res.status).toBe(400);
  expectVersionHeaders(res, "0.6.0");
});

const VERSION_ERRORS = [
  { version: "banana", status: 400, code: "version.malformed", extra: { requested: "banana" } },
  { version: "", status: 400, code: "version.malformed", extra: { requested: "" } },
  { version: "v0.5.0", status: 400, code: "version.malformed", extra: { requested: "v0.5.0" } },
  { version: "0.4.0, 0.6.0", status: 400, code: "version.conflict", extra: {} },
  {
    version: "0.7.0",
    status: 406,
    code: "version.unsupported",
    extra: { requested: "0.7.0", scope: "deployment" },
  },
  {
    version: "1.5.0",
    status: 406,
    code: "version.unsupported",
    extra: { requested: "1.5.0", scope: "deployment" },
  },
];

const ERROR_CASES = ROUTES.flatMap(route => VERSION_ERRORS.map(error => ({ ...error, route })));

describe("version errors", () => {
  it.each(ERROR_CASES)(
    "rejects CG-Version $version on $route.name with $status $code",
    async ({ route, version, status, code, extra }) => {
      const { app, calls } = harness();

      const res = await send(app, route, version);

      expect(res.status).toBe(status);
      expectVersionHeaders(res, null);
      const body = (await res.json()) as Envelope;
      expect(body).toEqual({
        status,
        message: expect.any(String),
        errors: [
          {
            field: "CG-Version",
            code,
            message: expect.any(String),
            supported: SUPPORTED,
            defaultVersion: "0.5.0",
            discovery: DISCOVERY_URL,
            ...extra,
          },
        ],
      });
      expect(VersionErrorResponseSchema.safeParse(body).success).toBe(true);
      expect(calls).toEqual({ list: [], get: [], search: [] });
    }
  );

  it("names the values received in a conflict message", async () => {
    const { app } = harness();

    const res = await send(app, { method: "GET", path: BASE }, "0.4.0, 0.6.0");

    const body = (await res.json()) as Envelope;
    expect(body.errors[0]?.message).toContain("0.4.0");
    expect(body.errors[0]?.message).toContain("0.6.0");
  });

  it.each([
    ...ROUTES.map(route => ({ name: route.name, request: { ...route, ...route.invalid } })),
    { name: "non-JSON search", request: { method: "POST", path: `${BASE}/search`, body: "{ no" } },
  ])("wins over an invalid $name request", async ({ request }) => {
    const { app, calls } = harness();

    const res = await send(app, request, "banana");

    expect(res.status).toBe(400);
    const body = (await res.json()) as Envelope;
    expect(body.errors.map(e => e.code)).toEqual(["version.malformed"]);
    expect(calls).toEqual({ list: [], get: [], search: [] });
  });

  // A new route that forgets the version middleware fails here.
  it("come from every documented /common-grants/ operation except discovery", async () => {
    const { app } = harness();
    const document = (await (await app.request("/openapi.json")).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(document.paths)).toContain(DISCOVERY);
    const operations = Object.entries(document.paths)
      .filter(([path]) => path.startsWith("/common-grants/") && path !== DISCOVERY)
      .flatMap(([path, methods]) =>
        Object.keys(methods).map(method => ({
          method: method.toUpperCase(),
          path: path.replaceAll(/\{[^}]+\}/g, UUID),
        }))
      );
    expect(operations.length).toBeGreaterThanOrEqual(ROUTES.length);

    const answers = await Promise.all(
      operations.map(async operation => {
        const res = await send(app, operation, "banana");
        const body = (await res.json()) as Partial<Envelope>;
        return { ...operation, status: res.status, code: body.errors?.[0]?.code };
      })
    );

    expect(answers).toEqual(
      operations.map(operation => ({ ...operation, status: 400, code: "version.malformed" }))
    );
  });
});

describe("unknown paths", () => {
  it.each(["/nope", "/common-grants/nope", `${BASE}/${UUID}/nope`])(
    "answers %s with a plain 404 despite a bad CG-Version",
    async path => {
      const { app } = harness();

      const res = await send(app, { method: "GET", path }, "banana");

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ status: 404, message: "Not found", errors: [] });
      expect(res.headers.get("CG-Version-Served")).toBeNull();
      expect(res.headers.get("Vary")).toBeNull();
    }
  );
});

describe("mounted under a prefix", () => {
  it("points version errors at a discovery route that answers", async () => {
    const app = new Hono().route("/api/v2", harness().app);

    const res = await send(app, { method: "GET", path: `/api/v2${BASE}?page=1` }, "0.7.0");

    expect(res.status).toBe(406);
    const body = (await res.json()) as { errors: { discovery: string }[] };
    const discovery = body.errors[0]?.discovery;
    expect(discovery).toBe(`http://localhost/api/v2${DISCOVERY}`);
    const followed = await app.request(discovery!);
    expect(followed.status).toBe(200);
    expect(((await followed.json()) as { data: unknown }).data).toEqual(DISCOVERY_DATA);
  });
});

describe("two CG-Version lines on a real socket", () => {
  /** `fetch` would merge the lines before sending them, so this uses `node:http`. */
  async function getWithLines(lines: string[]) {
    const { app, calls } = harness();
    let listening: (port: number) => void;
    const port = new Promise<number>(resolve => (listening = resolve));
    const server = serve(
      // Leave the global Request and Response alone for the other tests.
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1", overrideGlobalObjects: false },
      info => listening(info.port)
    );
    try {
      const options = { host: "127.0.0.1", port: await port, path: BASE, agent: false };
      return await new Promise<{ status?: number; body: Envelope; calls: typeof calls }>(
        (resolve, reject) => {
          const req = httpRequest({ ...options, headers: { "CG-Version": lines } }, res => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", chunk => (text += chunk));
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text), calls }));
          });
          req.on("error", reject);
          req.end();
        }
      );
    } finally {
      server.close();
    }
  }

  it.each([[["0.4.0", "0.6.0"]], [["0.5.0", "0.5.0"]]])(
    "answers %j with version.conflict",
    async lines => {
      const { status, body, calls } = await getWithLines(lines);

      expect(status).toBe(400);
      expect(body.errors.map(e => e.code)).toEqual(["version.conflict"]);
      expect(calls.list).toEqual([]);
    }
  );
});

describe("negotiateVersion in another Hono API", () => {
  it("adds the version headers to a raw Response", async () => {
    const app = new Hono().get("/common-grants/things", negotiateVersion, () =>
      Response.json({ ok: true })
    );

    const res = await app.request("/common-grants/things", { headers: { "CG-Version": "0.4.0" } });

    expect(res.status).toBe(200);
    expectVersionHeaders(res, "0.4.0");
  });

  it.each([
    ["0.4.0", 200],
    ["banana", 400],
  ])("keeps an outer middleware's Vary value for %s", async (version, status) => {
    const app = new Hono()
      .use(async (c, next) => {
        c.header("Vary", "Origin");
        await next();
      })
      .get("/common-grants/things", negotiateVersion, c => c.json({ ok: true }));

    const res = await app.request("/common-grants/things", { headers: { "CG-Version": version } });

    expect(res.status).toBe(status);
    expect(res.headers.get("Vary")).toBe("Origin, CG-Version");
  });
});
