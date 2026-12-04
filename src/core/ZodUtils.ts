import * as z from "zod";

/**
 * Coerces a numeric string (or number) to a number.
 *
 * `null` and blank strings are treated as "no value" (`undefined`) rather than coerced to `0`.
 * Non-numeric strings fail validation.
 */
export const maybeNumberFromString = z.preprocess(
    (v: unknown) => v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v,
    z.coerce.number<number>().optional()
) as z.ZodType<number | undefined, number | undefined>;
