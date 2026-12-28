/** The CommonGrants protocol versions this API serves. */

export const SERVED_VERSIONS = ["0.4.0", "0.5.0", "0.6.0"] as const;

export type ServedVersion = (typeof SERVED_VERSIONS)[number];

/** Served when a request doesn't name a version. */
export const DEFAULT_VERSION = "0.5.0" satisfies ServedVersion;
