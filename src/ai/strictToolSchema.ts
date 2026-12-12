// Anthropic strict tool use accepts a subset of JSON Schema: every object needs
// `additionalProperties: false`, and numeric, length and array-size limits are
// not supported. `strictToolSchema` turns a caller's schema into that subset.
// The removed limits are not lost: the caller's `validate` still enforces them.

const UNSUPPORTED_KEYWORDS = new Set([
  "exclusiveMaximum",
  "exclusiveMinimum",
  "maxItems",
  "maxLength",
  "maxProperties",
  "maximum",
  "minItems",
  "minLength",
  "minProperties",
  "minimum",
  "multipleOf",
  "pattern",
  "uniqueItems",
]);
const SUPPORTED_FORMATS = new Set([
  "date",
  "date-time",
  "duration",
  "email",
  "hostname",
  "ipv4",
  "ipv6",
  "time",
  "uri",
  "uuid",
]);
const SUBSCHEMA_LISTS = ["anyOf", "allOf", "prefixItems"];
const SUBSCHEMA_MAPS = ["properties", "$defs", "definitions"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const describesObject = (schema: Record<string, unknown>) =>
  schema.type === "object" ||
  (Array.isArray(schema.type) && schema.type.includes("object")) ||
  isRecord(schema.properties);

const strictMap = (value: unknown, path: string) =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
          key,
          strictNode(child, `${path}.${key}`),
        ]),
      )
    : value;

const strictNode = (node: unknown, path: string): unknown => {
  if (!isRecord(node)) return node;
  if (describesObject(node)) {
    if (!isRecord(node.properties))
      throw new Error(
        `strictToolSchema: the object at ${path} lists no properties; strict tool use would only accept an empty object there`,
      );
    if (node.additionalProperties !== undefined && node.additionalProperties !== false)
      throw new Error(
        `strictToolSchema: the object at ${path} allows additional properties, which strict tool use does not support`,
      );
  }
  const entries = Object.entries(node)
    .filter(([key, value]) =>
      !UNSUPPORTED_KEYWORDS.has(key) &&
      !(key === "format" && (typeof value !== "string" || !SUPPORTED_FORMATS.has(value))))
    .map(([key, value]): [string, unknown] => {
      if (SUBSCHEMA_MAPS.includes(key)) return [key, strictMap(value, `${path}.${key}`)];
      if (SUBSCHEMA_LISTS.includes(key) && Array.isArray(value))
        return [key, value.map((child, index) => strictNode(child, `${path}.${key}[${index}]`))];
      if (key === "items")
        return [key, Array.isArray(value)
          ? value.map((child, index) => strictNode(child, `${path}.items[${index}]`))
          : strictNode(value, `${path}.items`)];

      return [key, value];
    });
  const strict: Record<string, unknown> = Object.fromEntries(entries);
  if (describesObject(node)) strict.additionalProperties = false;

  return strict;
};

/**
 * A copy of `schema` that Anthropic strict tool use accepts: unsupported
 * limits (lengths, numeric ranges, array sizes, patterns, unknown formats) are
 * removed and every object gets `additionalProperties: false`. Throws when an
 * object lists no properties or allows extra ones, since strict mode cannot
 * express either without changing what the caller accepts.
 */
export const strictToolSchema = (schema: Record<string, unknown>) => {
  const strict = strictNode(schema, "schema");

  return isRecord(strict) ? strict : schema;
};
