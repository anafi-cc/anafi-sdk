/** Narrows a parsed JSON response to the object shape a field reader needs; internal to this package. */
export function responseRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label}: expected an object`);
  return value as Record<string, unknown>;
}
