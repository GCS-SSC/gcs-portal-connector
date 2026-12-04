<script setup lang="ts">
import ConnectionSettings from './ConnectionSettings.vue'
import StatusVisibility from './StatusVisibility.vue'
import SyncCurrentState from './SyncCurrentState.vue'

defineOptions({ inheritAttrs: false })
defineProps<{ agencyId: string; section?: string }>()
</script>

<template>
  <ConnectionSettings v-if="section === 'connection-settings'" v-bind="$attrs" :agency-id="agencyId" />
  <StatusVisibility v-else-if="section === 'status-visibility'" v-bind="$attrs" :agency-id="agencyId" />
  <SyncCurrentState v-else v-bind="$attrs" :agency-id="agencyId" />
</template>
