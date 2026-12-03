import { z } from 'zod'

const maxPostgresBigint = BigInt('9223372036854775807')
export const nativeId = z.string().regex(/^[1-9]\d{0,18}$/).refine(value => BigInt(value) <= maxPostgresBigint)
export const sequence = z.string().regex(/^(0|[1-9]\d{0,18})$/)
  .refine(value => BigInt(value) <= maxPostgresBigint)
