import { defineGcsExtensionRouteHandler } from '@gcs-ssc/extensions/server'
import { statusVisibilityAgency } from '../status-visibility-route.ts'
import { readStatusVisibility } from '../status-visibility.ts'

export default defineGcsExtensionRouteHandler(async context =>
  readStatusVisibility(context.db, statusVisibilityAgency(context))
)
