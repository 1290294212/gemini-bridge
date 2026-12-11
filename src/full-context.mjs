import { isDeepStrictEqual } from 'node:util';

// Compare the two actual catalogs. Only protobuf Schema nodes admit alternate
// type/bound spellings. Property names, enum values and other literals are exact.
const literalKeys = new Set(['description', 'required', 'enum', 'const', 'nullable', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'uniqueItems']);
const bounds = new Set(['minItems', 'maxItems', 'minLength', 'maxLength', 'minProperties', 'maxProperties']);
const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function equivalentSchema(raw, mapped, protobuf) {
  if (typeof raw === 'boolean') return raw === mapped;
  if (!object(raw) || !object(mapped) || Object.keys(raw).length !== Object.keys(mapped).length) return false;
  return Object.entries(raw).every(([key, value]) => {
    if (!Object.hasOwn(mapped, key)) return false;
    const other = mapped[key];
    if (literalKeys.has(key)) return isDeepStrictEqual(value, other);
    if (key === 'type') return types.has(other) && (value === other || (protobuf && value === other.toUpperCase()));
    if (bounds.has(key)) return value === other || (protobuf && Number.isSafeInteger(other) && String(other) === value);
    if (key === 'properties') return object(value) && object(other) && Object.keys(value).length === Object.keys(other).length
      && Object.entries(value).every(([name, child]) => Object.hasOwn(other, name) && equivalentSchema(child, other[name], protobuf));
    if (['items', 'not', 'additionalProperties'].includes(key)) return equivalentSchema(value, other, protobuf);
    if (['allOf', 'anyOf', 'oneOf'].includes(key)) return Array.isArray(value) && Array.isArray(other) && value.length === other.length
      && value.every((child, i) => equivalentSchema(child, other[i], protobuf));
    return false;
  });
}

// Keep every native declaration and permission setting. Only redundant translated
// entries can be omitted, and only when the ordered names correspond exactly.
export function fullToolCatalog({ hostContext, tools }, serializedTools, serialize) {
  const declarations = (hostContext.tools ?? []).flatMap(group => group.functionDeclarations);
  if (!tools.length || declarations.length !== tools.length || new Set(declarations.map(d => d.name)).size !== tools.length) return serializedTools;
  if (tools.some((tool, i) => tool.function.name !== declarations[i].name)) return serializedTools;
  const ambiguous = tools.filter((tool, index) => {
    const d = declarations[index];
    const protobuf = Object.hasOwn(d, 'parameters');
    const parameterKey = protobuf ? 'parameters' : 'parametersJsonSchema';
    return Object.keys(d).some(key => !['name', 'description', parameterKey].includes(key))
      || tool.type !== 'function' || Object.keys(tool).length !== 2 || Object.keys(tool.function).length !== 3
      || tool.function.name !== d.name || tool.function.description !== (d.description === undefined ? '' : d.description)
      || !equivalentSchema(d[parameterKey], tool.function.parameters, protobuf);
  });
  if (ambiguous.length === tools.length) return serializedTools;
  const reference = 'Use the functionDeclarations in HOST_CONTEXT.tools under HOST_CONTEXT.toolConfig.';
  const compact = ambiguous.length ? `${reference} Supplementary translated definitions:\n${serialize(ambiguous)}` : reference;
  return Buffer.byteLength(compact) < Buffer.byteLength(serializedTools) ? compact : serializedTools;
}
