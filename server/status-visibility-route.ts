import { createGcsExtensionUserError } from '@gcs-ssc/extensions/server'
import type { GcsExtensionRouteContext } from '@gcs-ssc/extensions/server'

/**
 * Require the host authorization to match the Agency in the route.
 * @param context Host-authorized route context.
 * @returns The authorized Agency ID.
 */
export const statusVisibilityAgency = (context: GcsExtensionRouteContext): string => {
  const scope = context.authorizedScope
  if (scope?.type === 'agency' && scope.agencyId === context.params.agencyId) return scope.agencyId
  throw createGcsExtensionUserError({
    statusCode: 403, code: 'PORTAL_STATUS_VISIBILITY_SCOPE_REQUIRED',
    message: { en: 'Agency access is required.', fr: 'L’accès à l’organisme est requis.' }
  })
}
