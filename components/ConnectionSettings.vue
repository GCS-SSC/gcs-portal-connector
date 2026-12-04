<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ExtensionFormField, ExtensionInput, ExtensionSaveButton, useExtensionApi, useExtensionI18n } from '@gcs-ssc/extensions/ui'

const props = defineProps<{ agencyId: string; readOnly?: boolean }>()
const api = useExtensionApi('gcs-portal-connector')
const { t, locale } = useExtensionI18n({
  en: {
    restricted: 'An Agency Manager can configure the connection.',
    origin: 'Portal Admin origin', connection: 'Connection ID',
    token: 'API Key', save: 'Connect', rotate: 'Rotate API key',
    configured: 'Connection configured.', connectedAgency: 'Connected to {agency}.', loadFailed: 'Could not load the connection.', retry: 'Retry',
    saveFailed: 'Could not save the connection. Check the connection details and try again.'
  },
  fr: {
    restricted: 'Un gestionnaire de l’organisme peut configurer la connexion.',
    origin: 'Origine de l’administration du portail', connection: 'ID de connexion',
    token: 'Clé API', save: 'Connecter', rotate: 'Remplacer la clé API',
    configured: 'Connexion configurée.', connectedAgency: 'Connexion à {agency} établie.', loadFailed: 'Impossible de charger la connexion.', retry: 'Réessayer',
    saveFailed: 'Impossible d’enregistrer la connexion. Vérifiez les détails et réessayez.'
  }
})

type Settings = { configured: boolean; origin: string; agencyName: { en: string; fr: string } | null; connectionId: string }
const path = computed(() => `/agencies/${encodeURIComponent(props.agencyId)}/connection`)
const draft = reactive({ origin: '', connectionId: '', token: '' })
const configured = ref(false)
const agencyName = ref<Settings['agencyName']>(null)
const status = ref<'loading' | 'loadFailed' | 'ready' | 'saving' | 'saveFailed'>('loading')
const attempt = ref(0)

const apply = (settings: Settings) => {
  const { configured: saved, agencyName: name, ...details } = settings
  configured.value = saved
  agencyName.value = name
  Object.assign(draft, details, { token: '' })
}

watch([path, () => props.readOnly, attempt], async ([route, blocked], _, cleanup) => {
  const controller = new AbortController()
  cleanup(() => controller.abort())
  apply({ configured: false, origin: '', connectionId: '', agencyName: null })
  status.value = 'loading'
  if (blocked) return
  try {
    const result = await api.get<Settings>(route, { signal: controller.signal })
    if (controller.signal.aborted) return
    apply(result)
    status.value = 'ready'
  } catch {
    if (!controller.signal.aborted) status.value = 'loadFailed'
  }
}, { immediate: true })

const save = async () => {
  if (props.readOnly || (status.value !== 'ready' && status.value !== 'saveFailed')) return
  const route = path.value
  status.value = 'saving'
  try {
    const result = await api.put<Settings>(route, { ...draft })
    if (route !== path.value || props.readOnly) return
    apply(result)
    status.value = 'ready'
  } catch {
    if (route === path.value && !props.readOnly) status.value = 'saveFailed'
  }
}
</script>

<template>
  <p v-if="readOnly">{{ t('restricted') }}</p>
  <div v-else-if="status === 'loadFailed'">
    <p role="alert">{{ t('loadFailed') }}</p>
    <ExtensionSaveButton type="button" :label="t('retry')" @click="attempt++" />
  </div>
  <form v-else-if="status !== 'loading'" class="max-w-xl space-y-4" @submit.prevent="save">
    <p v-if="configured" role="status">{{ agencyName ? t('connectedAgency', { agency: locale === 'fr' ? agencyName.fr : agencyName.en }) : t('configured') }}</p>
    <ExtensionFormField data-ui-target="extension.gcs-portal-connector.connection.origin" :label="t('origin')" required>
      <ExtensionInput v-model="draft.origin" type="url" required :disabled="configured || status === 'saving'" />
    </ExtensionFormField>
    <ExtensionFormField data-ui-target="extension.gcs-portal-connector.connection.connection" :label="t('connection')" required>
      <ExtensionInput v-model="draft.connectionId" required :disabled="configured || status === 'saving'" />
    </ExtensionFormField>
    <ExtensionFormField data-ui-target="extension.gcs-portal-connector.connection.token" :label="t('token')" required>
      <ExtensionInput v-model="draft.token" type="password" autocomplete="new-password" required :disabled="status === 'saving'" />
    </ExtensionFormField>
    <ExtensionSaveButton type="submit" :label="configured ? t('rotate') : t('save')" :loading="status === 'saving'" />
    <p v-if="status === 'saveFailed'" role="alert">{{ t('saveFailed') }}</p>
  </form>
</template>
