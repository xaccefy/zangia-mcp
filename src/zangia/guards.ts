/** Narrow unknown JSON values to plain objects; fields remain unknown and must be checked. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
