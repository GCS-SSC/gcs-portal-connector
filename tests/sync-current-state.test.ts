import { installExtensionTestUiRuntime } from '@gcs-ssc/extensions/testing'
import { clearExtensionUiRuntime } from '@gcs-ssc/extensions/ui'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import SyncCurrentState from '../components/SyncCurrentState.vue'

const locale = ref('en')
const request = vi.fn<typeof fetch>()
const path = '/api/extensions/gcs-portal-connector/agencies'
const lastSuccessfulSyncAt = '2026-12-03T15:00:00.000Z'
/**
 * Builds an Admin connector status response for the panel.
 * @param state Scheduled work status displayed by the panel.
 * @param lastSuccessAt Time of the last accepted sync.
 * @param error Retained failure code.
 * @returns Response returned by the fixture API.
 */
const status = (state: string, lastSuccessAt: string | null = null, error: string | null = null) =>
  Response.json({
    connection: error === 'connection-not-configured' ? null : { connectionId: 'test' },
    work: { state, lastSuccessAt, error, pending: 0, blocked: 0 }
  })

beforeEach(() => {
  locale.value = 'en'
  request.mockReset()
  vi.stubGlobal('fetch', request)
  const runtime = installExtensionTestUiRuntime()
  runtime.composables.useI18n = () => ({ locale, n: String })
})

afterEach(() => {
  clearExtensionUiRuntime()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('shows progress until readback confirms success and keeps the last success on reload', async () => {
  vi.useFakeTimers()
  request.mockResolvedValueOnce(status('idle'))
    .mockResolvedValueOnce(Response.json({ state: 'queued', lastSuccessfulSyncAt: null }))
    .mockResolvedValueOnce(status('running'))
    .mockResolvedValueOnce(status('idle', lastSuccessfulSyncAt))
    .mockResolvedValueOnce(status('idle', lastSuccessfulSyncAt))
  const wrapper = mount(SyncCurrentState, { props: { agencyId: '1' } })
  expect(wrapper.get('[role=status]').text()).toContain('Loading')
  await flushPromises()
  expect(wrapper.text()).toContain('Never')
  const sync = wrapper.get('button')
  await sync.trigger('click')
  await flushPromises()
  expect(request).toHaveBeenCalledWith(`${path}/1/sync/run`, expect.objectContaining({ method: 'POST' }))
  expect(wrapper.text()).toContain('Sync queued')
  expect(sync.attributes('disabled')).toBeUndefined()
  await sync.trigger('click')
  expect(wrapper.get('[role=alert]').text()).toContain('A sync is already queued')
  expect(request).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(2000)
  expect(wrapper.text()).toContain('Sync in progress')
  await vi.advanceTimersByTimeAsync(2000)
  expect(wrapper.text()).toContain('Ready to sync')
  expect(wrapper.get('time').attributes('datetime')).toBe(lastSuccessfulSyncAt)
  wrapper.unmount()
  const reloaded = mount(SyncCurrentState, { props: { agencyId: '1' } })
  await flushPromises()
  expect(reloaded.get('time').attributes('datetime')).toBe(lastSuccessfulSyncAt)
  reloaded.unmount()
})

it('requires fresh status after an ambiguous start failure and localizes persisted failure', async () => {
  request.mockResolvedValueOnce(status('idle'))
    .mockRejectedValueOnce(new Error('private upstream diagnostic'))
    .mockResolvedValueOnce(status('blocked', lastSuccessfulSyncAt, 'private upstream diagnostic'))
  const wrapper = mount(SyncCurrentState, { props: { agencyId: '1' } })
  await flushPromises()
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('Could not confirm')
  expect(wrapper.get('button').attributes('disabled')).toBeUndefined()
  await wrapper.get('button').trigger('click')
  const refresh = wrapper.findAll('button').find(button => button.text() === 'Refresh status')
  expect(refresh).toBeDefined()
  await refresh?.trigger('click')
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('Sync is blocked')
  expect(wrapper.text()).not.toContain('private upstream diagnostic')
  expect(wrapper.get('time').attributes('datetime')).toBe(lastSuccessfulSyncAt)
  locale.value = 'fr'
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('La synchronisation est bloquée')
  await wrapper.setProps({ readOnly: true })
  expect(wrapper.findAll('button').map(button => button.text())).not.toContain('Synchroniser l’état actuel')
  wrapper.unmount()
})

it('ignores stale agency results and recovers from invalid status payloads', async () => {
  let resolveOld: (response: Response) => void = () => {}
  request.mockImplementationOnce(() => new Promise(resolve => {
    resolveOld = resolve
  }))
    .mockResolvedValueOnce(status('unexpected'))
    .mockResolvedValueOnce(status('blocked', null, 'connection-not-configured'))
  const wrapper = mount(SyncCurrentState, { props: { agencyId: '1' } })
  await wrapper.setProps({ agencyId: '2' })
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('Could not load')
  await wrapper.findAll('button').find(button => button.text() === 'Refresh status')?.trigger('click')
  await flushPromises()
  resolveOld(status('idle', lastSuccessfulSyncAt))
  await flushPromises()
  expect(wrapper.text()).toContain('Configure the Portal Admin connection')
  expect(wrapper.find('time').exists()).toBe(false)
  expect(wrapper.get('button').attributes('disabled')).toBeUndefined()
  await wrapper.get('button').trigger('click')
  expect(request).toHaveBeenLastCalledWith(`${path}/2/sync/status`, expect.objectContaining({ method: 'GET' }))
  await wrapper.setProps({ enabled: false })
  expect(wrapper.find('button').exists()).toBe(false)
  wrapper.unmount()
})

it.each([
  ['connection-configuration-invalid', 'The Portal Admin connection configuration is invalid.'],
  ['connection-binding-changed', 'The Portal Admin connection no longer matches the saved sync record.'],
  ['agency-projection-sdk-unavailable', 'This GCS installation cannot prepare the agency snapshot.'],
  ['admin-complete-snapshot-limit', 'The complete agency snapshot exceeds the Portal Admin limit.'],
  ['admin-complete-snapshot-size-limit', 'The complete agency snapshot exceeds the Portal Admin limit.'],
  ['admin-http-403', 'Portal Admin denied access.']
])('explains the supported recovery condition for %s', async (code, message) => {
  request.mockResolvedValueOnce(Response.json({
    connection: null, work: { state: 'blocked', error: code, lastSuccessAt: null, pending: 3, blocked: 2 }
  }))
  const wrapper = mount(SyncCurrentState, { props: { agencyId: '1' } })
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain(message)
  expect(wrapper.get('button').attributes('disabled')).toBeUndefined()
  await wrapper.get('button').trigger('click')
  expect(wrapper.get('[role=alert]').text()).toContain(message)
  expect(request).toHaveBeenCalledTimes(1)
  expect(wrapper.findAll('dd').map(item => item.text())).toEqual(['Never', '3', '2'])
  wrapper.unmount()
})

it('stops polling after a read failure, resumes on refresh and cancels polling on unmount', async () => {
  vi.useFakeTimers()
  request.mockResolvedValueOnce(status('retrying', null, 'exchange-retry-required'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(status('queued'))
  const wrapper = mount(SyncCurrentState, { props: { agencyId: '1' } })
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('An automatic retry is pending')
  await vi.advanceTimersByTimeAsync(8000)
  expect(request).toHaveBeenCalledTimes(2)
  expect(wrapper.get('[role=alert]').text()).toContain('Could not load')
  await wrapper.findAll('button').find(button => button.text() === 'Refresh status')?.trigger('click')
  await flushPromises()
  expect(wrapper.get('[role=status]').text()).toContain('Sync queued')
  wrapper.unmount()
  await vi.advanceTimersByTimeAsync(8000)
  expect(request).toHaveBeenCalledTimes(3)
})

it.each([
  ['intake-group-pending', 'needs an eligible default group or user', 'nécessite un groupe ou un utilisateur admissible'],
  ['intake-mapping-pending', 'needs a valid mapping', 'nécessite une correspondance valide'],
  ['application-publication-mapping-conflict', 'needs a valid mapping', 'nécessite une correspondance valide'],
  ['invalid-native-financial-mapping', 'invalid financial mapping', 'correspondance financière non valide'],
  ['acknowledgment-http-403', 'denied access for a delivery', 'a refusé l’accès pour une livraison'],
  ['private diagnostic', 'A delivery needs attention', 'Une livraison nécessite une intervention']
])('explains isolated delivery issue %s without blocking publication', async (deliveryError, en, fr) => {
  request.mockResolvedValueOnce(Response.json({
    connection: { connectionId: 'test' },
    work: { state: 'idle', error: null, deliveryError, lastSuccessAt: lastSuccessfulSyncAt, pending: 1, blocked: 1 }
  }))
  const wrapper = mount(SyncCurrentState, { props: { agencyId: '1' } })
  await flushPromises()
  expect(wrapper.text()).toContain(en)
  expect(wrapper.text()).toContain('Publication to Portal Admin can continue.')
  expect(wrapper.text()).not.toContain(deliveryError)
  expect(wrapper.find('[role=alert]').exists()).toBe(false)
  expect(wrapper.get('time').attributes('datetime')).toBe(lastSuccessfulSyncAt)
  locale.value = 'fr'
  await flushPromises()
  expect(wrapper.text()).toContain(fr)
  wrapper.unmount()
})

it('shows a projection failure returned by the sync action as a confirmed block', async () => {
  request.mockResolvedValueOnce(status('idle', lastSuccessfulSyncAt)).mockResolvedValueOnce(Response.json({
    state: 'failed', lastSuccessfulSyncAt, errorCode: 'admin-complete-snapshot-limit'
  }))
  const wrapper = mount(SyncCurrentState, { props: { agencyId: '1' } })
  await flushPromises()
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('snapshot exceeds the Portal Admin limit')
  expect(wrapper.get('time').attributes('datetime')).toBe(lastSuccessfulSyncAt)
  wrapper.unmount()
})
