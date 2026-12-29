# Connect your own data

The starter runs against bundled sample data. This is how you replace it.

The data model and repository implementation live under `src/data/`. The
routes, the request and response validation, and the OpenAPI document are all
derived from the schemas — they do not need to know where the data came from.

---

## 1. Implement the repository interface

`src/data/repository.ts` defines the seam:

```ts
export interface OpportunityRepository {
  list(sorting: SortSpec, pagination: Pagination): Promise<Page<Opportunity>>;
  get(id: string): Promise<Opportunity | null>;
  search(
    filters: OpportunityFilters,
    sorting: SortSpec,
    pagination: Pagination
  ): Promise<Page<Opportunity>>;
}
```

Three things are worth knowing before you write your implementation:

- **Nothing HTTP-shaped crosses this boundary.** No envelopes, no status
  codes, no framework context. Return domain objects and a total count; the
  route layer builds the response.
- **`pagination` is already normalized.** `page` and `pageSize` are positive
  integers by the time they reach you — the route layer applied the protocol's
  defaults and flattened its nullable types.
- **`sorting` is already resolved.** `sortBy` is a key you can execute and
  `sortOrder` is `"asc"` or `"desc"`. Implementation-defined sort keys never
  reach you; the route layer falls back to the default order and reports that
  in `sortInfo.errors`. The list route hands `list` its default order the same
  way, so your repository never has to know what that default is.

`src/data/fixtures.ts` is the reference implementation. Read it before you
write yours — it shows what real filtering, sorting and paging have to handle,
including the parts that are easy to get wrong (see §4 and §5).

Use `DATABASE_URL` for the connection string. Put it in `.env`, which is already
gitignored (`.env.example` shows the shape), and load it with
`node --env-file=.env dist/index.js`. This requires no dotenv dependency.

`src/env.ts` validates `PORT` and the optional `DATABASE_URL` once at startup.
An unset or empty `PORT` defaults to 3000. An empty `DATABASE_URL` counts as
unset, and a nonempty value must be a URL with any scheme. Invalid settings
are all reported before the server starts. `DATABASE_URL` stays optional while
the starter uses bundled sample data. When you connect a database, remove
`.optional()` from its schema in `src/env.ts` so a missing URL fails at startup.

Pass the validated URL from `src/index.ts` to your repository factory.

```diff
-import { fixtureRepository } from "./data/fixtures.js";
+import { createPostgresRepository } from "./data/postgres.js";

-const app = createApp({ repository: fixtureRepository });
+const app = createApp({ repository: createPostgresRepository(env.DATABASE_URL) });
```

Delete `src/data/fixtures.ts` and `src/data/opportunities.json` once nothing
imports them.

## 2. Map your ids onto stable UUIDs

`Opportunity.id` is a UUID, and it is the public identity of the record: it
appears in `GET /common-grants/opportunities/{oppId}`, so consumers will store
it, bookmark it and use it as a foreign key.

**The same source record must always produce the same UUID.** If your system
uses integer or string keys, do not generate a random UUID per request or per
import. Either:

- store a generated UUID alongside each record the first time you see it, and
  read it back afterwards, or
- derive one deterministically from your key — a UUIDv5 over a namespace you
  own is the usual choice.

Keep the original key too. `customFields` is a good home for it (see §6), and
it is what lets you trace a CommonGrants id back to your own system.

## 3. Return parsed values, not raw rows

Your repository returns `Opportunity`, which is
`z.output<typeof OpportunitySchema>` — the _parsed_ type. Date fields are real
`Date` objects, not strings.

The simplest correct implementation parses your rows through the schema:

```ts
import { OpportunitySchema } from "./schema.js";

const rows = await db.query(/* ... */);
const items = rows.map(row => OpportunitySchema.parse(toCommonGrants(row)));
```

If a row cannot be parsed you find out at the source, with a Zod issue path
pointing at the field. If you skip this step and hand back a hand-built object,
the route layer's response validation catches it instead and answers `500` —
correct, but much harder to debug.

## 4. Date-valued fields in filters and sorts

Two date shapes appear in the protocol and they behave differently:

| Field                                     | Schema              | Serializes as              |
| ----------------------------------------- | ------------------- | -------------------------- |
| `createdAt`, `lastModifiedAt`             | `UTCDateTimeSchema` | `2026-02-12T14:30:00.000Z` |
| `keyDates.*.date`, `startDate`, `endDate` | `ISODateSchema`     | `2026-03-31`               |

`ISODateSchema` produces a `Date` subclass whose `toJSON()` emits the date-only
form. **Copying that value turns it back into an ordinary `Date`** —
`structuredClone(d)` and `new Date(d)` both lose the date-only serialization and
start emitting a full timestamp on the wire. Pass the parsed value through
untouched, or re-parse with `ISODateSchema` after transforming.

A shallow spread such as `{ ...opp }` is safe: it copies the reference to the
same `Date` instance rather than cloning it. It is deep copies and explicit
reconstruction that lose the behavior.

For sorting and range filters, compare the underlying instants
(`date.getTime()`), not the strings. `closeDateRange` values arrive as ISO
strings and both ends of a `between` range are inclusive.

## 5. Money is a decimal string

`Money.amount` is a `string`, not a number, so that no precision is lost in
transit. Comparing those strings directly gives you lexical order:
`"9000.00" > "10000.00"`. Convert before you compare or sort — see
`moneyAmount()` in `src/data/fixtures.ts`, or push the comparison into SQL with
a numeric cast.

The same applies to `funding.estimatedAwardCount` and friends, which _are_
numbers — mixing the two is the easy mistake.

Currency is part of the comparison. A money-range filter names a currency on
both bounds, and the fixtures never match a record held in a different
currency, for `outside` as well as `between`: without a rate the amounts are
not comparable, so the record is unknown relative to the range, like a missing
value, rather than outside it. The protocol does not prescribe this. If your
data holds several currencies, decide whether to convert or keep this rule, and
test it either way.

## 6. Add custom fields in one file

`src/data/schema.ts` defines the opportunity model your repository uses and the
response schema for each protocol version this API serves. All of them, and the
OpenAPI document, read their custom fields from one list,
`OPPORTUNITY_CUSTOM_FIELDS`.

It does not change this template's request schemas: the list, get and search
requests carry pagination, filters, sorting and an id, none of which embed the
opportunity model. Custom fields reach the wire through opportunity **response**
data, its types, and its OpenAPI definitions.

In `src/data/schema.ts`, change the `zod` import from `import type { z }` to
`import { z }`, then fill in the list:

```ts
const LegacyIdValueSchema = z.object({
  system: z.string(),
  id: z.number().int(),
});

export const OPPORTUNITY_CUSTOM_FIELDS = {
  legacyId: {
    fieldType: "object",
    value: LegacyIdValueSchema,
    description: "Maps to the opportunity_id in the legacy system",
  },
  category: {
    fieldType: "string",
    description: "Grant category",
  },
} as const satisfies Record<string, CustomFieldSpec>;
```

That is the whole change. Afterwards:

- `opp.customFields?.legacyId?.value.id` is typed `number`, with no cast.
- Every protocol version returns the fields.
- A custom field of the wrong type is rejected at parse time, with the issue
  path pointing into `customFields`.
- The custom fields appear in the opportunity response definitions in
  `/openapi.json` with their real value schemas.
- Routes, handlers and the repository interface are untouched.

Keep `as const` on the list. Without it the literal `fieldType` values widen to
`string` and the typed inference is lost.

Two rules, because each response is converted to JSON and parsed again for the
version being served. Breaking either one returns a `500`:

- **A `value` schema must accept its own output as JSON.** For dates, use
  `ISODateSchema`, `UTCDateTimeSchema` or `z.coerce.date()`, not `z.date()`.
- **Leave out a custom field that has no value.** Do not set its `value` to
  `undefined`.

If a record has no custom fields, leave `customFields` out. TypeScript does not
accept `customFields: null`, although the schemas still do.

### One caveat: import from the subpaths

`@common-grants/sdk` has no root entrypoint. Its public surface is the subpath
exports: `/schemas`, `/extensions`, `/types`, `/constants`, `/client`, and the
experimental `/experimental/schemas/v0.4` (also `v0.5` and `v0.6`) and
`/experimental/client`. Experimental exports can change in any minor release. A
bare package import is rejected on purpose:

```ts
// TypeScript: Cannot find module. Node: ERR_PACKAGE_PATH_NOT_EXPORTED.
import { OpportunityBaseSchema } from "@common-grants/sdk";

// Works:
import { OpportunityBaseSchema } from "@common-grants/sdk/schemas";
import { withCustomFields } from "@common-grants/sdk/extensions";
```

This template only imports from the subpaths. Do the same in your own code.

## 7. Support more protocol versions

`src/versioning.ts` lists the versions this API serves, reads `CG-Version`, and
defines `GET /common-grants/versions`. The
[Versioning guide](https://commongrants.org/protocol/versioning/) has the rules it
follows.

### Add a version

1. Upgrade `@common-grants/sdk` to a release with that version's schemas.
2. Add the version to `SERVED_VERSIONS` in `src/versioning.ts`. Do not change
   `DEFAULT_VERSION`: clients that send no version rely on it.
3. Add the version's schemas in two places: `defineOpportunitySchemas` in
   `src/data/schema.ts`, and `RESPONSES_BY_VERSION` in
   `src/routes/opportunities.ts`. `pnpm run check:types` fails until both have it.
4. Check whether the new version changes the request schemas, filters or response
   envelopes. This template uses one set for every version. The published versions
   differ in two ways it leaves alone: 0.4.0 and 0.5.0 limit `page` and `pageSize`
   to 32-bit integers, which it does not enforce, and 0.6.0 adds an optional
   `searchInfo` to search responses, which it omits because it ignores search terms.
5. Update `VERSION_NOTE` in `src/routes/opportunities.ts` if the new version's
   opportunity fields differ from the ones `/openapi.json` shows. No test checks it.
6. Update the version lists in the tests and the README.

Serve one patch of each version. If a patch comes out, such as 0.5.1, replace 0.5.0
with it instead of listing both, in `DEFAULT_VERSION` too.

### Retire a version

Clients need notice first. The Versioning guide explains
[what clients see](https://commongrants.org/protocol/versioning/#learning-that-a-version-is-retiring),
and the specification has
[the rules for servers](https://commongrants.org/protocol/specification/#retiring-a-version).
This template does not include the retirement headers or the `version.retired`
error.

### Add version support to an existing API

These steps are for an API started from an earlier copy of this template, or any
Hono API that defines its routes with `OpenAPIHono` and `createRoute`. For plain
Hono routes, see the end of this section.

1. Install `@common-grants/sdk` 0.10.0 or later and `@hono/zod-openapi`.
2. Copy `src/versioning.ts`. It imports nothing else from this template.
3. Set `DEFAULT_VERSION` to the version you already serve, so existing clients see
   no change. For an earlier copy of this template, that is 0.4.0 if it used SDK 0.7
   or 0.8, and 0.5.0 if it used SDK 0.9.
4. List a version in `SERVED_VERSIONS` only if your API serves every route that
   version of the protocol requires.
5. Register `versionsRoute` as `src/app.ts` does, without `negotiateVersion`.
6. Add `middleware: negotiateVersion` to each CommonGrants route definition, not to
   the router. Unknown paths must stay ordinary 404s, and your own custom routes
   must ignore `CG-Version`.
7. Build each response for `c.var.protocolVersion`. The middleware only selects the
   version. It does not change the response. `src/data/schema.ts` defines a schema
   for each version from the SDK's `/experimental/schemas/v0.x` exports, and
   `validated()` in `src/routes/opportunities.ts` converts responses with them.
8. To document versions in your OpenAPI document, add `VersionRequestHeaderSchema`,
   `VERSION_HEADERS` and the 400 and 406 responses to each route, as
   `src/routes/opportunities.ts` does.
9. Copy `test/versioning.test.ts` and adapt it. If you have `test/openapi.test.ts`,
   add the discovery route to its operation list.

With plain Hono routes, replace steps 5 and 6 with:

```ts
app.get("/common-grants/versions", c =>
  c.json({ status: 200, message: "Success", data: VERSION_DISCOVERY })
);
app.get("/common-grants/opportunities", negotiateVersion, listOpportunities);
```

The module assumes every route serves the same versions. If yours don't, discovery
also needs an `operations` entry for each route that differs.

### Proxies and browsers

- **Proxies.** Version errors link to the discovery route using the request URL.
  Behind a proxy that can be an internal host or `http`, and Hono's `.mount()`
  hides the path prefix. If that affects you, return your public URL from
  `discoveryUrl()`. Proxies must also forward `CG-Version`, and caches must respect
  `Vary`.
- **Browsers on another origin.** This template sets no CORS headers. If you add
  them, allow `CG-Version` in `Access-Control-Allow-Headers`, and expose
  `CG-Version-Served`, `Deprecation`, `Sunset` and `Link` in
  `Access-Control-Expose-Headers`.

## 8. Tests

The suites cover startup settings and the application/data seam:

| Suite                        | Keep or replace                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `test/env.test.ts`           | **Keep.** Startup setting validation and defaults, including rejection before the server starts. |
| `test/app.test.ts`           | **Keep.** Health, OpenAPI, 404 and error shaping — no fixture data involved.                     |
| `test/opportunities.test.ts` | **Keep.** Drives the routes with stub repositories, so it never mentions a fixture id or count.  |
| `test/schema.test.ts`        | **Keep.** The opportunity schema for each protocol version, and custom fields.                   |
| `test/versioning.test.ts`    | **Keep.** Version negotiation, version errors and discovery.                                     |
| `test/openapi.test.ts`       | **Keep**, and extend the operation list if you add routes.                                       |
| `test/fixtures.test.ts`      | **Replace.** Every assertion is about the bundled sample data.                                   |

Write the replacement for your repository against the same checklist the
fixture suite covers, because these are the cases that break in production:

- an empty page past the end, and the total staying correct
- both ends of a `between` range, inclusive
- records with **no value** for a filtered or sorted field
- ties on the sort key — pick a deterministic tie-break and test it, otherwise
  paging can show or skip a record
- money compared numerically rather than lexically
- both sort directions, including on date-valued keys

Then add at least one integration test that runs your real repository against a
real (test) data store. The route tests prove the contract; only an integration
test proves your mapping.

## 9. Keeping up to date

Two different things, often confused:

**Your dependencies.** Your project's problem, on your schedule. The
`@common-grants/sdk` releases are the ones to watch, because they carry
protocol changes: <https://github.com/HHS/simpler-grants-protocol/releases>.
Review SDK updates separately from routine tooling and framework updates so the
protocol-relevant change stays visible.

**The template itself.** A project created from a GitHub template has no
ongoing link to its source. There is no automatic synchronization, no
backports, and no obligation on the template's maintainers toward your
application. If you want a later improvement, look at the template's commit
history and cherry-pick it deliberately:
<https://github.com/common-grants/cg-api-template-hono/commits/main>.

## 10. Before you ship

- Replace the issue templates and the pull-request
  template with your own — the ones you inherited point at this template's
  maintainers.
- Review `.github/workflows/ci.yml` and adapt it to your own branch and
  dependency policies.
- Update `name`, `description` and `license` in `package.json`, and the
  `info` block in `src/app.ts` that titles your OpenAPI document.
- Swagger UI at `/docs` loads its assets from jsdelivr by default, floating
  within swagger-ui-dist 5.x. For a locked-down deployment, set the
  middleware's `baseUrl` to a mirror. Set its `version` to pin an exact release.
