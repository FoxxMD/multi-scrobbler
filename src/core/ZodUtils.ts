import * as z from "zod";

/**
 * Coerces a numeric string (or number) to a number.
 *
 * `null` and blank strings are treated as "no value" (`undefined`) rather than coerced to `0`.
 * Non-numeric strings fail validation.
 *
 * A codec (not preprocess/transform) so it also works with `.encode()`
 */
export const maybeNumberFromString = z.codec(
    z.union([z.number(), z.string(), z.null(), z.undefined()]),
    z.number().optional(),
    {
        decode: (v) => v === null || (typeof v === 'string' && v.trim() === '') ? undefined : (typeof v === 'string' ? Number(v) : v),
        encode: (v) => v,
    }
// declared input type is narrowed so z.input<> consumers still see `number | undefined`
) as unknown as z.ZodType<number | undefined, number | undefined>;
