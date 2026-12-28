import { describe, expect, it } from "vitest";
import { defineOpportunitySchemas, OPPORTUNITY_SCHEMAS_BY_VERSION } from "../src/data/schema.js";
import { SERVED_VERSIONS, type ServedVersion } from "../src/versioning.js";

const CUSTOM_FIELDS = { category: { fieldType: "string" } } as const;

const { model, byVersion } = defineOpportunitySchemas(CUSTOM_FIELDS);

const IDENTIFIERS = { "opp:us:fon": { id: "EXAMPLE-WATER-2026-001" } };
const FUNDERS = {
  primary: {
    id: "c1d2e3f4-a5b6-4c7d-8e9f-000000000001",
    name: "Example Water Infrastructure Agency",
  },
};

const INPUT = {
  id: "0f8d3c1a-4b2e-4c6f-9a10-000000000001",
  title: "Clean Water",
  description: "Water system upgrades",
  status: { value: "open" },
  keyDates: {
    closeDate: {
      name: "Application deadline",
      eventType: "singleDate",
      date: "2026-05-01",
      time: "17:00:00",
    },
  },
  identifiers: IDENTIFIERS,
  funders: FUNDERS,
  customFields: { category: { name: "category", fieldType: "string", value: "water" } },
  createdAt: "2026-01-01T00:00:00Z",
  lastModifiedAt: "2026-01-02T00:00:00Z",
};

/** The response path: model parse, JSON round trip, then the version's wire parse. */
function build(version: ServedVersion, input: unknown = INPUT) {
  const json: unknown = JSON.parse(JSON.stringify(model.parse(input)));
  return byVersion[version].parse(json);
}

describe("per-version opportunity schemas", () => {
  it("has one schema for each served version", () => {
    // Pinned literally so the it.each tables below cannot pass on a shorter list.
    expect(SERVED_VERSIONS).toEqual(["0.4.0", "0.5.0", "0.6.0"]);
    expect(Object.keys(byVersion).sort()).toEqual([...SERVED_VERSIONS]);
    expect(Object.keys(OPPORTUNITY_SCHEMAS_BY_VERSION).sort()).toEqual([...SERVED_VERSIONS]);
  });

  it("omits identifiers and funders in 0.4.0", () => {
    const wire = build("0.4.0");

    expect(wire).toHaveProperty("title", "Clean Water");
    expect(wire).not.toHaveProperty("identifiers");
    expect(wire).not.toHaveProperty("funders");
  });

  it.each(["0.5.0", "0.6.0"] as const)("keeps identifiers and funders in %s", version => {
    const wire = build(version);

    expect(wire).toHaveProperty("identifiers", IDENTIFIERS);
    expect(wire).toHaveProperty("funders", FUNDERS);
  });

  it.each(SERVED_VERSIONS)("keeps the wire date and time formats in %s", version => {
    const wire = build(version);

    expect(wire).toHaveProperty("createdAt", "2026-01-01T00:00:00.000Z");
    expect(wire).toHaveProperty("lastModifiedAt", "2026-01-02T00:00:00.000Z");
    expect(wire).toHaveProperty("keyDates.closeDate.date", "2026-05-01");
    expect(wire).toHaveProperty("keyDates.closeDate.time", "17:00:00");
  });

  it.each(SERVED_VERSIONS)("writes a plain Date in a date-only field as a date in %s", version => {
    const closeDate = { ...INPUT.keyDates.closeDate, date: new Date("2026-05-01T15:30:00Z") };

    const wire = build(version, { ...INPUT, keyDates: { closeDate } });

    expect(wire).toHaveProperty("keyDates.closeDate.date", "2026-05-01");
  });

  it.each(SERVED_VERSIONS)("returns a listed custom field in %s", version => {
    expect(build(version)).toHaveProperty("customFields.category.value", "water");
  });

  it.each(SERVED_VERSIONS)("rejects a wrong-typed custom field value in %s", version => {
    const wire = build(version);
    const category = { name: "category", fieldType: "string", value: 42 };

    const result = byVersion[version].safeParse({ ...wire, customFields: { category } });

    expect(result.error?.issues.map(issue => issue.path)).toEqual([
      ["customFields", "category", "value"],
    ]);
  });

  it("rejects a wrong-typed custom field value in the repository model", () => {
    const category = { name: "category", fieldType: "string", value: 42 };

    const result = model.safeParse({ ...INPUT, customFields: { category } });

    expect(result.error?.issues.map(issue => issue.path)).toEqual([
      ["customFields", "category", "value"],
    ]);
  });

  it.each(SERVED_VERSIONS)("accepts null customFields in %s", version => {
    const wire = build(version, { ...INPUT, customFields: null });

    expect(wire).toHaveProperty("customFields", null);
  });
});
