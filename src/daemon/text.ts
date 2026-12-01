// Concern: the wording of a loop action's detail — bounded, compared and listing paths.
export const actionDetailMax = 2000;

/**
 * An action detail within its bound. A detail that lists paths — or quotes an error that does — is cut, never left to fail record()
 * after the action it records has already happened. record() applies it to every detail it stores.
 */
export function boundDetail(detail: string, max = actionDetailMax): string {
  return detail.length <= max ? detail : `${detail.slice(0, max - 1)}…`;
}

/**
 * Walk a value against its schema and cut, in place, every string (and record key) over its schema's max length with an ellipsis (GY-4486).
 * The loop calls it once before every persist, so no display string anywhere in its state can fail a cycle's save.
 */
export function clampStrings(schema: unknown, value: unknown): unknown {
  const zod = (schema as { _zod?: { def: any; bag?: { maximum?: number } } })?._zod;
  if (!zod || value === null || value === undefined) return value;
  const def = zod.def;
  switch (def.type) {
    case 'string': return typeof value === 'string' && value.length > (zod.bag?.maximum ?? Infinity) ? boundDetail(value, zod.bag!.maximum) : value;
    case 'optional': case 'nullable': case 'default': case 'prefault': case 'readonly': case 'catch': return clampStrings(def.innerType, value);
    case 'pipe': return clampStrings(def.in._zod.def.type === 'transform' ? def.out : def.in, value);
    case 'lazy': return clampStrings(def.getter(), value);
    case 'array': if (Array.isArray(value)) value.forEach((entry, index) => { value[index] = clampStrings(def.element, entry); }); return value;
    case 'tuple': if (Array.isArray(value)) def.items.forEach((item: unknown, index: number) => { if (index < value.length) value[index] = clampStrings(item, value[index]); }); return value;
    case 'object': {
      if (typeof value !== 'object') return value;
      const record = value as Record<string, unknown>;
      for (const [key, field] of Object.entries(def.shape)) if (key in record) record[key] = clampStrings(field, record[key]);
      return value;
    }
    case 'record': {
      if (typeof value !== 'object') return value;
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const entry = clampStrings(def.valueType, record[key]), fitted = clampStrings(def.keyType, key) as string;
        if (fitted !== key) delete record[key];
        record[fitted] = entry;
      }
      return value;
    }
    default: return value;
  }
}
