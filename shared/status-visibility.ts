import { z } from 'zod'
import { nativeId } from './database-id.ts'

export const STATUS_VISIBILITY_BUCKETS = ['claim', 'forecast', 'application', 'other'] as const
export type StatusVisibilityBucket = typeof STATUS_VISIBILITY_BUCKETS[number]

const statusIds = z.array(nativeId).refine(ids => new Set(ids).size === ids.length)
export const statusVisibilitySelections = z.record(z.enum(STATUS_VISIBILITY_BUCKETS), statusIds)
export const statusVisibilitySchema = z.strictObject({
  version: z.number().int().min(0).max(2147483647),
  selections: statusVisibilitySelections
})
export type StatusVisibility = z.infer<typeof statusVisibilitySchema>
