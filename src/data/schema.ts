/**
 * The opportunity schemas used by this API.
 *
 * Repositories, fixtures and tests use one model, {@link OpportunitySchema},
 * whatever protocol version a request asks for. Responses are converted from
 * it to the schema of the version being served.
 *
 * To add custom fields to the model, every version and the OpenAPI document at
 * once, list them in {@link OPPORTUNITY_CUSTOM_FIELDS}.
 */

import { OpportunityBaseSchema } from "@common-grants/sdk/schemas";
import { withCustomFields, type CustomFieldSpec } from "@common-grants/sdk/extensions";
import { OpportunityBaseSchema as V0_4 } from "@common-grants/sdk/experimental/schemas/v0.4";
import { OpportunityBaseSchema as V0_5 } from "@common-grants/sdk/experimental/schemas/v0.5";
import { OpportunityBaseSchema as V0_6 } from "@common-grants/sdk/experimental/schemas/v0.6";
import type { z } from "zod";
import type { ServedVersion } from "../versioning.js";

/** Builds the model and each version's response schema with the same custom fields. */
export function defineOpportunitySchemas<const T extends Record<string, CustomFieldSpec>>(
  customFields: T
) {
  return {
    model: withCustomFields(OpportunityBaseSchema, customFields),
    byVersion: {
      "0.4.0": withCustomFields(V0_4, customFields),
      "0.5.0": withCustomFields(V0_5, customFields),
      "0.6.0": withCustomFields(V0_6, customFields),
    } satisfies Record<ServedVersion, z.ZodType>,
  };
}

/**
 * The custom fields this API publishes on opportunities, keyed by field name.
 *
 * A `value` schema must accept its own output as JSON, because responses are
 * parsed a second time. See "Add custom fields in one file" in PORTING.md.
 */
export const OPPORTUNITY_CUSTOM_FIELDS = {} as const satisfies Record<string, CustomFieldSpec>;

/** The opportunity model, and the response schema for each protocol version. */
export const { model: OpportunitySchema, byVersion: OPPORTUNITY_SCHEMAS_BY_VERSION } =
  defineOpportunitySchemas(OPPORTUNITY_CUSTOM_FIELDS);

/** A parsed opportunity. `Date`-valued fields are real `Date`s, not strings. */
export type Opportunity = z.output<typeof OpportunitySchema>;
