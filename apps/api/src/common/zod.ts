import type { ZodTypeAny, z } from 'zod';

/** Parses input with a shared zod schema; ZodError is rendered as 400 by the exception filter. */
export function parse<S extends ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  return schema.parse(input);
}
