<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { z } from 'zod'
import { ExtensionButton, ExtensionCheckbox, useExtensionApi, useExtensionI18n, useHostApi } from '@gcs-ssc/extensions/ui'
import { statusVisibilityMessages } from '../i18n/status-visibility'
import { nativeId } from '../shared/database-id'
import { STATUS_VISIBILITY_BUCKETS, statusVisibilitySchema } from '../shared/status-visibility'
import type { StatusVisibility, StatusVisibilityBucket } from '../shared/status-visibility'

const props = withDefaults(defineProps<{
  agencyId?: string
  enabled?: boolean
  readOnly?: boolean
  disabled?: boolean
}>(), { enabled: true })

const catalog = z.array(z.object({
  id: nativeId,
  agencyId: nativeId,
  nameEn: z.string(),
  nameFr: z.string(),
  deleted: z.boolean()
}))
type Status = z.infer<typeof catalog>[number]

const api = useExtensionApi('gcs-portal-connector')
const hostApi = useHostApi()
const { t, locale } = useExtensionI18n(statusVisibilityMessages)
const headingId = useId()
const active = computed(() => Boolean(props.agencyId) && props.enabled !== false)
const mayEdit = computed(() => active.value && !props.readOnly && !props.disabled)
const endpoint = computed(() => `/agencies/${encodeURIComponent(props.agencyId ?? '')}/status-visibility`)
const statuses = shallowRef<Status[]>([])
const saved = shallowRef<StatusVisibility | null>(null)
const draft = ref<StatusVisibility['selections'] | null>(null)
const request = shallowRef<'load' | 'save' | null>(null)
const feedback = shallowRef<'loadFailed' | 'saveFailed' | 'saved' | null>(null)
const changed = computed(() => {
  const initial = saved.value?.selections
  const current = draft.value
  return initial && current && STATUS_VISIBILITY_BUCKETS.some(bucket =>
    initial[bucket].length !== current[bucket].length || current[bucket].some(id => !initial[bucket].includes(id))
  )
})
const canSave = computed(() => mayEdit.value && changed.value && !request.value && feedback.value !== 'saveFailed')
let controller: AbortController | undefined

/**
 * Load the saved selections and the current Agency catalog together.
 */
const load = async () => {
  if (!active.value || request.value) return
  const agencyId = props.agencyId
  const current = new AbortController()
  controller = current
  request.value = 'load'
  feedback.value = null
  try {
    const options = { signal: current.signal }
    const [settings, definitions] = await Promise.all([
      api.get<unknown>(endpoint.value, options),
      hostApi.get<unknown>(`/api/agency/${encodeURIComponent(agencyId ?? '')}/statuses`, options)
    ])
    if (controller !== current) return
    const confirmed = statusVisibilitySchema.parse(settings)
    const available = catalog.parse(definitions).filter(status => status.agencyId === agencyId && !status.deleted)
    const availableIds = new Set(available.map(status => status.id))
    const selections = statusVisibilitySchema.parse(confirmed).selections
    for (const bucket of STATUS_VISIBILITY_BUCKETS) {
      selections[bucket] = selections[bucket].filter(id => availableIds.has(id))
    }
    statuses.value = available
    saved.value = confirmed
    draft.value = selections
  } catch {
    if (controller === current) {
      statuses.value = []
      saved.value = null
      draft.value = null
      feedback.value = 'loadFailed'
    }
  } finally {
    if (controller === current) {
      controller = undefined
      request.value = null
    }
  }
}

/**
 * Update one form type’s draft selection.
 * @param bucket Form type being edited.
 * @param id Agency status identifier.
 * @param checked Checkbox state.
 */
const select = (bucket: StatusVisibilityBucket, id: string, checked: boolean | 'indeterminate') => {
  if (!draft.value || !mayEdit.value || request.value || feedback.value === 'saveFailed') return
  const selected = draft.value[bucket]
  draft.value[bucket] = checked === true
    ? [...new Set([...selected, id])]
    : selected.filter(statusId => statusId !== id)
  feedback.value = null
}

/**
 * Save the draft against the version that was loaded.
 */
const save = async () => {
  if (!canSave.value || !draft.value || !saved.value) return
  const current = new AbortController()
  controller = current
  request.value = 'save'
  feedback.value = null
  try {
    const input = { version: saved.value.version, selections: draft.value }
    const result = statusVisibilitySchema.parse(await api.put<unknown>(endpoint.value, input, { signal: current.signal }))
    if (controller === current) {
      saved.value = result
      draft.value = statusVisibilitySchema.parse(result).selections
      feedback.value = 'saved'
    }
  } catch {
    if (controller === current) feedback.value = 'saveFailed'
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
    statuses.value = []
    saved.value = null
    draft.value = null
    request.value = null
    feedback.value = null
    void load()
  }, { immediate: true, flush: 'sync' })
})
</script>

<template>
  <section class="max-w-4xl space-y-4" :aria-labelledby="headingId">
    <h3 :id="headingId" class="text-lg font-semibold text-highlighted">
      {{ t('heading') }}
    </h3>
    <p v-if="active" class="text-sm text-muted">
      {{ t(mayEdit ? 'description' : 'readOnlyDescription') }}
    </p>
    <p v-if="draft && statuses.length" class="text-sm text-muted">
      {{ t('otherEligibility') }}
    </p>
    <div v-if="active" class="flex flex-wrap gap-2">
      <ExtensionButton v-if="mayEdit" :aria-disabled="!canSave" @click="save">
        {{ t('save') }}
      </ExtensionButton>
      <ExtensionButton color="neutral" variant="outline" :aria-disabled="request !== null" @click="load">
        {{ t('refresh') }}
      </ExtensionButton>
    </div>
    <div role="status" class="text-sm">
      <p v-if="!active">
        {{ t('disabled') }}
      </p>
      <p v-else-if="request === 'load' || (!saved && !feedback)">
        {{ t('loading') }}
      </p>
      <p v-else-if="request === 'save'">
        {{ t('saving') }}
      </p>
      <p v-else-if="feedback === 'saved'">
        {{ t(feedback) }}
      </p>
      <p v-else-if="saved && !statuses.length">
        {{ t('empty') }}
      </p>
    </div>
    <p v-if="feedback === 'loadFailed' || feedback === 'saveFailed'" role="alert" class="text-sm text-error">
      {{ t(feedback) }}
    </p>
    <template v-if="draft && statuses.length">
      <fieldset
        :disabled="!mayEdit || request !== null || feedback === 'saveFailed'"
        class="min-w-0 overflow-x-auto rounded-md border border-default">
        <table class="w-full min-w-[32rem] text-sm" :aria-labelledby="headingId">
          <thead class="border-b border-default bg-elevated">
            <tr>
              <th scope="col" class="px-4 py-3 text-start font-semibold">
                {{ t('status') }}
              </th>
              <th v-for="bucket in STATUS_VISIBILITY_BUCKETS" :key="bucket" scope="col" class="px-3 py-3 text-center font-semibold">
                {{ t(bucket) }}
              </th>
            </tr>
          </thead>
          <tbody class="divide-y divide-default">
            <tr v-for="status in statuses" :key="status.id">
              <th scope="row" class="px-4 py-2 text-start font-medium">
                {{ locale === 'fr' ? status.nameFr : status.nameEn }}
              </th>
              <td v-for="bucket in STATUS_VISIBILITY_BUCKETS" :key="bucket" class="px-3 py-2">
                <div class="flex justify-center">
                  <ExtensionCheckbox
                    :required="false"
                    data-field-exclude="Checkboxes are generated from each Agency’s status catalog and have no static field identity."
                    v-bind="{ modelValue: draft[bucket].includes(status.id) }"
                    :label="t('visibilityCell', { status: locale === 'fr' ? status.nameFr : status.nameEn, entity: t(bucket) })"
                    :ui="{ wrapper: 'sr-only' }"
                    @update:model-value="select(bucket, status.id, $event)" />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </fieldset>
    </template>
  </section>
</template>
