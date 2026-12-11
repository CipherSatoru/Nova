// JSON Schema sanitization (eliminates Zod v4 / Gemini 400 propertyNames crashes) and
// Hermes-style argument coercion (recovers stringified numbers, booleans, JSON arrays/objects,
// and null optionals from open-weight models before strict Zod validation).
import { z } from 'zod';

const schemaCache = new WeakMap();

const BASE_DROP = new Set([
  '$schema',
  '$defs',
  'definitions',
  'propertyNames',
  'unevaluatedProperties',
  'dependentSchemas',
  'dependencies',
  'patternProperties',
  'contains',
  'prefixItems',
  'not',
  'if',
  'then',
  'else',
]);

const GEMINI_DROP = new Set([
  ...BASE_DROP,
  'additionalProperties',
  'default',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'const',
  'format',
  'title',
  'examples',
]);

function flattenUnion(variants, description, target) {
  const cleaned = variants.filter((v) => v && typeof v === 'object' && v.type !== 'null');
  const pick = cleaned[0] ?? variants[0] ?? { type: 'string' };
  const merged = { ...pick };
  if (description && !merged.description) merged.description = description;
  return sanitizeSchemaNode(merged, target);
}

/** Recursively removes provider-incompatible JSON Schema keywords. */
export function sanitizeSchemaNode(node, target = 'generic') {
  if (Array.isArray(node)) return node.map((n) => sanitizeSchemaNode(n, target));
  if (!node || typeof node !== 'object') return node;

  const isGemini = target === 'gemini';
  const drop = isGemini ? GEMINI_DROP : BASE_DROP;

  // Flatten nullable/simple unions (especially for Gemini, and Zod v4 optional/nullable combos).
  if (Array.isArray(node.anyOf) && node.anyOf.length) {
    if (isGemini || node.anyOf.some((v) => v?.type === 'null')) {
      return flattenUnion(node.anyOf, node.description, target);
    }
  }
  if (Array.isArray(node.oneOf) && node.oneOf.length) {
    if (isGemini || node.oneOf.some((v) => v?.type === 'null')) {
      return flattenUnion(node.oneOf, node.description, target);
    }
  }
  if (Array.isArray(node.allOf) && node.allOf.length) {
    const merged = {};
    for (const part of node.allOf) {
      if (part && typeof part === 'object') Object.assign(merged, part);
    }
    if (node.description && !merged.description) merged.description = node.description;
    return sanitizeSchemaNode(merged, target);
  }

  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (v === undefined || drop.has(k)) continue;
    // Strip string "format" (e.g. "uri") which OpenAI strict and Gemini reject, while preserving a property named "format".
    if (k === 'format' && typeof v === 'string') continue;
    if (k === 'const') {
      out.enum = [v];
      continue;
    }
    if (k === 'type' && Array.isArray(v)) {
      out.type = v.find((t) => t !== 'null') ?? 'string';
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object') {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = sanitizeSchemaNode(pv, target);
      }
      out.properties = props;
      continue;
    }
    if (k === 'items') {
      out.items = sanitizeSchemaNode(v, target);
      continue;
    }
    if ((k === 'anyOf' || k === 'oneOf') && Array.isArray(v)) {
      out[k] = v.map((item) => sanitizeSchemaNode(item, target));
      continue;
    }
    if (k === 'additionalProperties' && v && typeof v === 'object') {
      // Zod v4 z.record(...) produces additionalProperties: { ... } plus propertyNames: { type: 'string' }.
      // Gemini drops additionalProperties; OpenAI/Anthropic keep sanitized value schema or boolean.
      out.additionalProperties = sanitizeSchemaNode(v, target);
      continue;
    }
    out[k] = v;
  }

  // Ensure object schemas always declare a valid type and properties map where expected.
  if (out.type === 'object' && !out.properties) {
    out.properties = {};
  }
  // OpenAI & Anthropic require required[] entries to exist in properties.
  if (Array.isArray(out.required) && out.properties) {
    const req = out.required.filter((r) => Object.prototype.hasOwnProperty.call(out.properties, r));
    if (req.length) out.required = req;
    else delete out.required;
  }
  return out;
}

/** Converts a tool's Zod schema (or plain JSON Schema) into a provider-safe JSON Schema object. */
export function toolToJsonSchema(tool, target = 'generic') {
  const raw = tool?.parameters ?? tool?.inputSchema;
  if (!raw) return { type: 'object', properties: {} };

  let base;
  if (typeof raw === 'object' && ('_zod' in raw || typeof raw.safeParse === 'function')) {
    let cached = schemaCache.get(raw);
    if (!cached) {
      try {
        cached = z.toJSONSchema(raw, { unrepresentable: 'any' });
      } catch {
        cached = { type: 'object', properties: {} };
      }
      schemaCache.set(raw, cached);
    }
    base = cached;
  } else {
    base = raw;
  }

  const clean = sanitizeSchemaNode(base, target);
  if (!clean || typeof clean !== 'object' || clean.type !== 'object') {
    return { type: 'object', properties: clean?.properties ?? {} };
  }
  return clean;
}

// ---------- Argument Coercion (Hermes-inspired) ----------

function tryParseJson(str) {
  const s = str.trim();
  if (!s) return { ok: false };
  try { return { ok: true, value: JSON.parse(s) }; } catch {}
  // Strip markdown code fences if an open-weight model wrapped JSON arguments in ```json ... ```
  const fenced = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (fenced !== s) {
    try { return { ok: true, value: JSON.parse(fenced) }; } catch {}
  }
  return { ok: false };
}

function coerceBySchema(value, schema) {
  if (value === undefined || !schema || typeof schema !== 'object') return value;

  // Unwrap nullable / union types
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;

  if (value === null) return undefined; // Optional fields passed as null by open-weight models

  if (type === 'number' || type === 'integer') {
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value.trim());
      if (Number.isFinite(n)) return type === 'integer' ? Math.trunc(n) : n;
    }
    return value;
  }

  if (type === 'boolean') {
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'yes') return true;
      if (lower === 'false' || lower === '0' || lower === 'no') return false;
    }
    if (value === 1) return true;
    if (value === 0) return false;
    return value;
  }

  if (type === 'array') {
    let arr = value;
    if (typeof arr === 'string') {
      const parsed = tryParseJson(arr);
      if (parsed.ok && Array.isArray(parsed.value)) arr = parsed.value;
    }
    if (Array.isArray(arr) && schema.items) {
      return arr.map((item) => coerceBySchema(item, schema.items));
    }
    return arr;
  }

  if (type === 'object' || schema.properties) {
    let obj = value;
    if (typeof obj === 'string') {
      const parsed = tryParseJson(obj);
      if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        obj = parsed.value;
      }
    }
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out = {};
      const props = schema.properties ?? {};
      for (const [k, v] of Object.entries(obj)) {
        if (v === null && props[k]) continue; // strip null on optional fields
        out[k] = props[k] ? coerceBySchema(v, props[k]) : v;
      }
      return out;
    }
    return obj;
  }

  if (type === 'string' && typeof value !== 'string') {
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }

  return value;
}

/**
 * Coerces and validates raw model tool arguments against the tool's Zod schema.
 * Returns { ok: true, args } or { ok: false, error }.
 */
export function coerceAndValidateArgs(tool, rawArgs) {
  let args = rawArgs;
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (!trimmed) args = {};
    else {
      const parsed = tryParseJson(trimmed);
      if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
        return { ok: false, error: `Invalid JSON arguments for ${tool.name}: could not parse "${trimmed.slice(0, 120)}". Provide a valid JSON object.` };
      }
      args = parsed.value;
    }
  }
  if (args == null || typeof args !== 'object' || Array.isArray(args)) {
    args = {};
  }

  const paramSchema = tool?.parameters;
  if (!paramSchema || typeof paramSchema.safeParse !== 'function') {
    return { ok: true, args };
  }

  // Fast path: raw args already pass strict Zod validation.
  const direct = paramSchema.safeParse(args);
  if (direct.success) return { ok: true, args: direct.data };

  // Coercion path: normalize stringified numbers/booleans/arrays/objects and null optionals.
  const jsonSchema = toolToJsonSchema(tool, 'generic');
  const coerced = coerceBySchema(args, jsonSchema);
  const second = paramSchema.safeParse(coerced);
  if (second.success) return { ok: true, args: second.data };

  // Build crisp, actionable validation feedback so the model fixes its call immediately.
  const issues = (second.error?.issues ?? direct.error?.issues ?? []).slice(0, 6).map((iss) => {
    const p = iss.path?.length ? iss.path.join('.') : '(root)';
    return `${p}: ${iss.message}`;
  });
  const required = Array.isArray(jsonSchema.required) && jsonSchema.required.length
    ? ` Required fields: ${jsonSchema.required.join(', ')}.`
    : '';
  return {
    ok: false,
    error: `Invalid arguments for ${tool.name}: ${issues.join('; ') || 'schema mismatch'}.${required}`,
  };
}
