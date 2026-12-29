import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { stubRepository } from "./support.js";

interface Operation {
  parameters?: { name: string; in: string; required?: boolean; schema?: unknown }[];
  responses: Record<
    string,
    {
      description?: string;
      headers?: Record<string, { required?: boolean; schema?: unknown }>;
      content?: Record<string, { schema?: unknown }>;
    }
  >;
}
interface Document {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, Operation>>;
}

const OPERATIONS: [path: string, method: string, statuses: string[]][] = [
  ["/health", "get", ["200"]],
  ["/common-grants/versions", "get", ["200"]],
  ["/common-grants/opportunities", "get", ["200", "400", "406", "500"]],
  ["/common-grants/opportunities/{oppId}", "get", ["200", "400", "404", "406", "500"]],
  ["/common-grants/opportunities/search", "post", ["200", "400", "406", "500"]],
];

const OPPORTUNITY_OPERATIONS = OPERATIONS.filter(([path]) =>
  path.startsWith("/common-grants/opportunities")
);

/** Every `code` value a schema pins, whether rendered as `const` or a one-item `enum`. */
function codesIn(schema: unknown): unknown[] {
  if (typeof schema !== "object" || schema === null) return [];
  const { code } = (schema as { properties?: { code?: { const?: unknown; enum?: unknown[] } } })
    .properties ?? { code: undefined };
  const own = code?.const ?? (code?.enum?.length === 1 ? code.enum[0] : undefined);
  return [...(own === undefined ? [] : [own]), ...Object.values(schema).flatMap(codesIn)];
}

let document: Document;

beforeAll(async () => {
  const app = createApp(stubRepository());
  document = (await (await app.request("/openapi.json")).json()) as Document;
});

describe("the served OpenAPI document", () => {
  it("is OpenAPI 3.1", () => {
    expect(document.openapi).toBe("3.1.0");
    expect(document.info.title).toBeTruthy();
    expect(document.info.version).toBeTruthy();
  });

  it("documents every route the application registers and nothing else", () => {
    const documented = Object.entries(document.paths)
      .flatMap(([path, ops]) => Object.keys(ops).map(method => `${method} ${path}`))
      .sort();
    const expected = OPERATIONS.map(([path, method]) => `${method} ${path}`).sort();
    expect(documented).toEqual(expected);
  });

  it.each(OPERATIONS)(
    "gives %s %s a JSON schema for each declared status",
    (path, method, statuses) => {
      const operation = document.paths[path]?.[method];
      expect(operation, `${method} ${path} is missing`).toBeDefined();
      expect(Object.keys(operation!.responses).sort()).toEqual([...statuses].sort());

      for (const status of statuses) {
        const schema = operation!.responses[status]?.content?.["application/json"]?.schema;
        expect(schema, `${method} ${path} ${status} has no JSON schema`).toBeTypeOf("object");
        // A bare `{}` would satisfy "has a schema" while documenting nothing.
        expect(Object.keys(schema as object).length).toBeGreaterThan(0);
      }
    }
  );

  it("documents the oppId path parameter as a UUID string", () => {
    const parameters = document.paths["/common-grants/opportunities/{oppId}"]?.["get"]?.parameters;
    const oppId = parameters?.find(p => p.name === "oppId" && p.in === "path");
    expect(oppId?.schema).toMatchObject({ type: "string", format: "uuid" });
  });

  it("describes the opportunity payload rather than an opaque object", () => {
    const schema = document.paths["/common-grants/opportunities"]?.["get"]?.responses["200"]
      ?.content?.["application/json"]?.schema as {
      properties: { items: { items: { properties: Record<string, unknown>; required: string[] } } };
    };
    const item = schema.properties.items.items;
    expect(item.required).toEqual(
      expect.arrayContaining([
        "id",
        "title",
        "status",
        "description",
        "createdAt",
        "lastModifiedAt",
      ])
    );
    expect(item.properties["id"]).toMatchObject({ type: "string", format: "uuid" });
    expect(item.properties["lastModifiedAt"]).toMatchObject({
      type: "string",
      format: "date-time",
    });
  });

  it.each(OPPORTUNITY_OPERATIONS)(
    "documents an optional CG-Version request header on %s %s",
    (path, method) => {
      const parameters = document.paths[path]?.[method]?.parameters;
      const header = parameters?.find(p => p.name === "CG-Version" && p.in === "header");
      expect(header).toMatchObject({ required: false, schema: { type: "string" } });
      // Negotiation owns validation, so the documented header must not constrain the value.
      for (const keyword of ["enum", "const", "pattern", "format"]) {
        expect(header?.schema).not.toHaveProperty(keyword);
      }
    }
  );

  it.each(OPPORTUNITY_OPERATIONS)(
    "documents the version response headers on %s %s",
    (path, method, statuses) => {
      const documented = statuses.map(status => {
        const headers = document.paths[path]?.[method]?.responses[status]?.headers;
        const served = headers?.["CG-Version-Served"];
        const presence = served?.required ? "required" : "optional";
        return [status, headers?.["Vary"] !== undefined, served ? presence : "absent"];
      });
      // Version errors are sent without CG-Version-Served: always on 406, sometimes on 400.
      const served: Record<string, string> = { "400": "optional", "406": "absent" };
      expect(documented).toEqual(
        statuses.map(status => [status, true, served[status] ?? "required"])
      );
    }
  );

  it.each(OPPORTUNITY_OPERATIONS)(
    "documents both version and validation errors under 400 on %s %s",
    (path, method) => {
      const schema = document.paths[path]?.[method]?.responses["400"]?.content?.["application/json"]
        ?.schema as { anyOf?: { properties?: { errors?: { type?: string } } }[] } | undefined;

      expect(codesIn(schema).sort()).toEqual(["version.conflict", "version.malformed"]);
      // `anyOf`, not `oneOf`: a version error body also matches the generic error schema.
      const generic = schema?.anyOf?.filter(branch => codesIn(branch).length === 0);
      expect(generic).toEqual([
        expect.objectContaining({
          properties: expect.objectContaining({
            errors: expect.objectContaining({ type: "array" }) as unknown,
          }) as unknown,
        }),
      ]);
    }
  );

  it.each(OPPORTUNITY_OPERATIONS)(
    "documents the version error schema under 406 on %s %s",
    (path, method) => {
      const schema = document.paths[path]?.[method]?.responses["406"]?.content?.["application/json"]
        ?.schema as { properties?: { errors?: unknown } } | undefined;

      expect(codesIn(schema?.properties?.errors)).toEqual(["version.unsupported"]);
    }
  );

  it.each(OPPORTUNITY_OPERATIONS)(
    "notes on the %s %s 200 response what 0.4.0 omits",
    (path, method) => {
      const description = document.paths[path]?.[method]?.responses["200"]?.description;
      for (const term of ["0.4.0", "omits", "identifiers", "funders"]) {
        expect(description).toContain(term);
      }
    }
  );

  it("documents no version headers on the discovery route", () => {
    const operation = document.paths["/common-grants/versions"]?.["get"];
    expect(operation, "discovery is missing").toBeDefined();
    expect(operation?.parameters?.map(p => p.name) ?? []).not.toContain("CG-Version");
    expect(Object.keys(operation!.responses)).toEqual(["200"]);
    expect(operation!.responses["200"]?.headers).toBeUndefined();
  });
});
