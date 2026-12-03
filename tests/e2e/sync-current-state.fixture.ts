import { installExtensionTestUiRuntime } from '@gcs-ssc/extensions/testing'
import { createApp, ref } from 'vue'
import SyncCurrentState from '../../components/SyncCurrentState.vue'
import StatusVisibility from '../../components/StatusVisibility.vue'

const params = new URLSearchParams(location.search)
const locale = ref(params.get('lang') === 'fr' ? 'fr' : 'en')
document.documentElement.lang = locale.value
const runtime = installExtensionTestUiRuntime()
runtime.composables.useI18n = () => ({ locale, n: String })
const panel = params.has('visibility') ? StatusVisibility : SyncCurrentState
createApp(panel, { agencyId: '1', readOnly: params.has('viewer') }).mount('#app')
