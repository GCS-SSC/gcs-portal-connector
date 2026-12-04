<script setup lang="ts">
import { computed, onMounted, shallowRef, useId, watch } from 'vue'
import { z } from 'zod'
import { ExtensionButton, useExtensionApi, useExtensionI18n } from '@gcs-ssc/extensions/ui'
import { syncMessages } from '../i18n/sync'

const props = withDefaults(defineProps<{
  agencyId: string
  enabled?: boolean
  readOnly?: boolean
  disabled?: boolean
}>(), { enabled: true })

const syncStatus = z.object({
  connection: z.object({ connectionId: z.string() }).nullable(),
  work: z.object({
    state: z.enum(['idle', 'queued', 'running', 'retrying', 'blocked']),
    error: z.string().nullable(),
    deliveryError: z.string().nullable().optional(),
    lastSuccessAt: z.iso.datetime().nullable(),
    pending: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative()
  })
})
const startResult = z.discriminatedUnion('state', [
  z.object({ state: z.literal('queued'), lastSuccessfulSyncAt: z.iso.datetime().nullable() }),
  z.object({ state: z.literal('failed'), lastSuccessfulSyncAt: z.iso.datetime().nullable(), errorCode: z.string() })
])
type SyncStatus = z.infer<typeof syncStatus>

const api = useExtensionApi('gcs-portal-connector')
const { t, locale } = useExtensionI18n(syncMessages)
const headingId = useId()
const endpoint = computed(() => `/agencies/${encodeURIComponent(props.agencyId)}/sync`)
const active = computed(() => Boolean(props.agencyId) && props.enabled !== false)
const mayRun = computed(() => active.value && !props.readOnly && !props.disabled)
const status = shallowRef<SyncStatus | null>(null)
const request = shallowRef<'status' | 'run' | null>(null)
const requestError = shallowRef<'loadFailed' | 'startUnconfirmed' | null>(null)
const inProgress = computed(() => status.value?.work.state === 'queued' || status.value?.work.state === 'running')
const shouldPoll = computed(() => inProgress.value || status.value?.work.state === 'retrying')
const workError = computed(() => {
  const work = status.value?.work
  switch (work?.error) {
    case 'connection-not-configured': return 'unconfigured'
    case 'connection-configuration-invalid': return 'invalidConnection'
    case 'connection-binding-changed': return 'bindingChanged'
    case 'agency-projection-sdk-unavailable': return 'projectionUnavailable'
    case 'admin-complete-snapshot-limit':
    case 'admin-complete-snapshot-size-limit': return 'snapshotLimit'
    case 'admin-http-401':
    case 'admin-http-403': return 'adminDenied'
    default: return work?.state === 'blocked' ? 'blocked' : work?.state === 'retrying' ? 'retrying' : null
  }
})
const runBlock = computed(() => {
  if (request.value === 'run') return 'starting'
  if (requestError.value) return requestError.value
  if (status.value?.work.state === 'queued') return 'alreadyQueued'
  if (status.value?.work.state === 'running') return 'alreadyRunning'
  if (request.value === 'status' || !status.value) return 'loading'
  if (!status.value.connection) return workError.value ?? 'unconfigured'
  return null
})
const showRunBlock = shallowRef(false)
watch(runBlock, () => { showRunBlock.value = false }, { flush: 'sync' })

const requestSync = () => {
  if (!mayRun.value) return
  if (runBlock.value) {
    showRunBlock.value = true
    return
  }
  void fetchStatus('run')
}

const deliveryIssue = computed(() => {
  const work = status.value?.work
  switch (work?.deliveryError) {
    case 'status-badge-retry-required': return 'statusBadgeRetry'
    case 'intake-group-pending': return 'intakeGroup'
    case 'intake-mapping-pending':
    case 'application-publication-mapping-conflict': return 'intakeMapping'
    case 'invalid-native-financial-mapping': return 'financialMapping'
    case 'import-http-401':
    case 'import-http-403':
    case 'acknowledgment-http-401':
    case 'acknowledgment-http-403': return 'deliveryDenied'
    default: return work?.blocked || work?.deliveryError ? 'deliveryIssue' : null
  }
})
const lastSuccess = computed(() => status.value?.work.lastSuccessAt)
const lastSuccessLabel = computed(() => lastSuccess.value
  ? new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(lastSuccess.value))
  : t('never')
)
let controller: AbortController | undefined

/** @param operation Read status or request synchronization for the current agency. */
const fetchStatus = async (operation: 'status' | 'run') => {
  if (!active.value || request.value || (operation === 'run' && (!mayRun.value || runBlock.value))) return

  const current = new AbortController()
  controller = current
  const path = `${endpoint.value}/${operation}`
  request.value = operation
  requestError.value = null
  try {
    const options = { signal: current.signal }
    if (operation === 'status') {
      const result = syncStatus.parse(await api.get<unknown>(path, options))
      if (controller === current) status.value = result
    } else {
      const result = startResult.parse(await api.post<unknown>(path, undefined, options))
      if (controller === current && status.value) {
        status.value = {
          ...status.value,
          work: {
            ...status.value.work,
            state: result.state === 'failed' ? 'blocked' : 'queued',
            lastSuccessAt: result.lastSuccessfulSyncAt,
            error: result.state === 'failed' ? result.errorCode : null
          }
        }
      }
    }
  } catch {
    if (controller === current) requestError.value = operation === 'status' ? 'loadFailed' : 'startUnconfirmed'
  } finally {
    if (controller === current) {
      controller = undefined
      request.value = null
    }
  }
}

onMounted(() => {
  watch([endpoint, active], (_value, _previous, onCleanup) => {
    onCleanup(() => {
      controller?.abort()
      controller = undefined
    })
    request.value = null
    requestError.value = null
    status.value = null
    void fetchStatus('status')
  }, { immediate: true, flush: 'sync' })
})

watch([active, shouldPoll, request, requestError], ([isActive, running, pending, error], _previous, onCleanup) => {
  if (!isActive || !running || pending || error) return
  const timer = setTimeout(() => void fetchStatus('status'), 2000)
  onCleanup(() => clearTimeout(timer))
})
</script>

<template>
  <section class="space-y-4" :aria-labelledby="headingId">
    <div class="flex flex-wrap items-start justify-between gap-4">
      <h3 :id="headingId" class="text-lg font-semibold text-highlighted">
        {{ t('heading') }}
      </h3>
      <div v-if="active" class="flex flex-wrap gap-2">
        <ExtensionButton
          v-if="mayRun"
          @click="requestSync">
          {{ t('sync') }}
        </ExtensionButton>
        <ExtensionButton
          color="neutral" variant="outline" :aria-disabled="request !== null"
          @click="fetchStatus('status')">
          {{ t('refresh') }}
        </ExtensionButton>
      </div>
    </div>
    <p v-if="status?.connection" class="text-sm text-muted">
      {{ t('schedule') }}
    </p>
    <div class="space-y-3 text-sm" role="status">
      <p v-if="!active">
        {{ t('disabled') }}
      </p>
      <p v-else-if="request === 'run'">
        {{ t('starting') }}
      </p>
      <p v-else-if="status && !workError">
        {{ t(status.work.state) }}
      </p>
      <p v-else-if="!status && !requestError">
        {{ t('loading') }}
      </p>
      <dl v-if="status" class="space-y-1">
        <dt class="font-medium">
          {{ t('lastSuccess') }}
        </dt>
        <dd>
          <time v-if="lastSuccess" :datetime="lastSuccess">{{ lastSuccessLabel }}</time>
          <template v-else>
            {{ lastSuccessLabel }}
          </template>
        </dd>
        <template v-if="status.work.pending || status.work.blocked">
          <dt class="font-medium">
            {{ t('pending') }}
          </dt>
          <dd>{{ status.work.pending }}</dd>
          <dt class="font-medium">
            {{ t('blockedItems') }}
          </dt>
          <dd>{{ status.work.blocked }}</dd>
        </template>
      </dl>
      <p v-if="deliveryIssue && !requestError" class="text-muted">
        {{ t(deliveryIssue) }}
        <template v-if="!workError">
          {{ t('publicationContinues') }}
        </template>
      </p>
    </div>
    <p v-if="showRunBlock && runBlock" role="alert" class="text-sm text-error">
      {{ t(runBlock) }}
    </p>
    <p v-else-if="requestError" role="alert" class="text-sm text-error">
      {{ t(requestError) }}
    </p>
    <p v-else-if="workError === 'unconfigured'" role="status" class="text-sm text-muted">
      {{ t(workError) }}
    </p>
    <p v-else-if="workError" role="alert" class="text-sm text-error">
      {{ t(workError) }}
    </p>
  </section>
</template>
