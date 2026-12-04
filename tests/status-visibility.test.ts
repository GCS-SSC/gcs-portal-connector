import { installExtensionTestUiRuntime } from '@gcs-ssc/extensions/testing'
import { clearExtensionUiRuntime } from '@gcs-ssc/extensions/ui'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import AgencyWorkspace from '../components/AgencyWorkspace.vue'
import StatusVisibility from '../components/StatusVisibility.vue'

const request = vi.fn<typeof fetch>()
const locale = ref('en')
const path = '/api/extensions/gcs-portal-connector/agencies/1/status-visibility'
const privateSelections = { claim: [], forecast: [], application: [], other: [] }
/**
 * Provide current, retired, and out-of-scope catalog entries.
 * @returns Catalog response for the panel.
 */
const catalog = () => Response.json([
  { id: '10', agencyId: '1', nameEn: 'Under review', nameFr: 'En cours d’examen', deleted: false },
  { id: '11', agencyId: '1', nameEn: 'Retired', nameFr: 'Retiré', deleted: true },
  { id: '12', agencyId: '2', nameEn: 'Other agency', nameFr: 'Autre organisme', deleted: false }
])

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
})

it('keeps every form type private until explicitly selected and reads saved selections back on refresh', async () => {
  const selections = { ...privateSelections, claim: ['10'], other: ['10'] }
  request.mockResolvedValueOnce(Response.json({ version: 0, selections: privateSelections }))
    .mockResolvedValueOnce(catalog())
    .mockResolvedValueOnce(Response.json({ version: 1, selections }))
    .mockResolvedValueOnce(Response.json({ version: 1, selections }))
    .mockResolvedValueOnce(catalog())
  const wrapper = mount(AgencyWorkspace, { props: { agencyId: '1', section: 'status-visibility' } })
  expect(wrapper.get('[role=status]').text()).toContain('Loading')
  await flushPromises()
  expect(request).toHaveBeenCalledWith('/api/agency/1/statuses', expect.objectContaining({ method: 'GET' }))
  expect(wrapper.findAll('thead th').map(header => header.text())).toEqual(['Status', 'Claims', 'Forecasts', 'Applications', 'Other forms'])
  expect(wrapper.findAll('tbody th').map(header => header.text())).toEqual(['Under review'])
  const fields = wrapper.findAll<HTMLInputElement>('tbody input[type=checkbox]')
  expect(fields).toHaveLength(4)
  expect(fields.every(cell => !cell.element.checked)).toBe(true)
  const [save, refresh] = wrapper.findAll('button')
  await save.trigger('click')
  expect(request).toHaveBeenCalledTimes(2)
  await fields[0].setValue(true)
  await fields[3].setValue(true)
  await save.trigger('click')
  await flushPromises()
  expect(request).toHaveBeenCalledWith(path, expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ version: 0, selections })
  }))
  expect(wrapper.get('[role=status]').text()).toContain('Status visibility saved.')
  await refresh.trigger('click')
  await flushPromises()
  expect(fields[0].element.checked).toBe(true)
  expect(fields[1].element.checked).toBe(false)
  expect(fields[3].element.checked).toBe(true)
  wrapper.unmount()
})

it('explains an unconfirmed save, requires refresh for retry, and keeps the viewer read-only in French', async () => {
  locale.value = 'fr'
  request.mockResolvedValueOnce(Response.json({ version: 1, selections: { ...privateSelections, forecast: ['10'] } }))
    .mockResolvedValueOnce(catalog())
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ version: 2, selections: privateSelections }))
    .mockResolvedValueOnce(catalog())
  const wrapper = mount(StatusVisibility, { props: { agencyId: '1' } })
  await flushPromises()
  expect(wrapper.get('h3').text()).toContain('Visibilité des statuts')
  const fields = wrapper.findAll<HTMLInputElement>('tbody input[type=checkbox]')
  const [save, refresh] = wrapper.findAll('button')
  await fields[1].setValue(false)
  await save.trigger('click')
  await flushPromises()
  expect(request).toHaveBeenCalledWith(path, expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ version: 1, selections: privateSelections })
  }))
  expect(wrapper.get('[role=alert]').text()).toContain('Actualisez')
  await save.trigger('click')
  expect(request).toHaveBeenCalledTimes(3)
  await refresh.trigger('click')
  await flushPromises()
  await wrapper.setProps({ readOnly: true })
  expect(wrapper.findAll('button').map(button => button.text())).toEqual(['Actualiser la visibilité'])
  expect(fields.every(cell => cell.element.matches(':disabled'))).toBe(true)
  wrapper.unmount()
})

it('recovers from a catalog failure and reports a catalog with no active statuses', async () => {
  request.mockResolvedValueOnce(Response.json({ version: 0, selections: privateSelections }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ version: 0, selections: privateSelections }))
    .mockResolvedValueOnce(Response.json([]))
  const wrapper = mount(StatusVisibility, { props: { agencyId: '1' } })
  await flushPromises()
  expect(wrapper.get('[role=alert]').text()).toContain('Could not load')
  expect(wrapper.find('fieldset').exists()).toBe(false)
  await wrapper.findAll('button')[1].trigger('click')
  await flushPromises()
  expect(wrapper.get('[role=status]').text()).toContain('no active statuses')
  expect(wrapper.find('fieldset').exists()).toBe(false)
  wrapper.unmount()
})
