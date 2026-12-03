<script setup lang="ts">
import StatusVisibility from './StatusVisibility.vue'
import SyncCurrentState from './SyncCurrentState.vue'

defineOptions({ inheritAttrs: false })
defineProps<{ agencyId: string; section?: string }>()
</script>

<template>
  <StatusVisibility v-if="section === 'status-visibility'" v-bind="$attrs" :agency-id="agencyId" />
  <SyncCurrentState v-else v-bind="$attrs" :agency-id="agencyId" />
</template>
