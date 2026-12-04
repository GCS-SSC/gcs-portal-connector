import { expect, test } from '@playwright/test'

const fixture = '/tests/e2e/sync-current-state.html'
const endpoint = '**/api/extensions/gcs-portal-connector/agencies/1/sync'
const successfulAt = '2026-12-03T15:00:00.000Z'
const status = (state: string, lastSuccessAt: string | null = null) => ({
  connection: { connectionId: 'test' }, work: { state, lastSuccessAt, error: null, pending: 0, blocked: 0 }
})

test('keyboard sync tracks server progress and retains the last success on reload', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewportSize({ width: 360, height: 800 })
  let state = 'idle'
  let runs = 0
  await page.route(`${endpoint}/run`, async route => {
    expect(route.request().method()).toBe('POST')
    runs++
    state = 'running'
    await route.fulfill({ json: { state: 'queued', lastSuccessfulSyncAt: null } })
  })
  await page.route(`${endpoint}/status`, async route => {
    expect(route.request().method()).toBe('GET')
    const snapshot = status(state === 'succeeded' ? 'idle' : state, state === 'succeeded' ? successfulAt : null)
    await route.fulfill({
      json: { ...snapshot, work: { ...snapshot.work, error: state === 'retrying' ? 'exchange-retry-required' : null } }
    })
    if (state === 'running') state = 'retrying'
    else if (state === 'retrying') state = 'succeeded'
  })
  await page.goto(fixture)
  await expect(page.getByRole('status')).toContainText('Ready to sync.')
  await expect(page.getByText('normally runs every five minutes', { exact: false })).toBeVisible()
  const sync = page.getByRole('button', { name: 'Sync current state' })
  await page.keyboard.press('Tab')
  await expect(sync).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status')).toContainText('Sync queued.')
  await expect(sync).toBeEnabled()
  await sync.press('Enter')
  await expect(page.getByRole('alert')).toContainText('A sync is already queued')
  await expect(page.getByRole('status')).toContainText('Sync in progress.')
  await expect(page.getByRole('alert')).toContainText('An automatic retry is pending')
  await expect(page.getByRole('status')).toContainText('Ready to sync.')
  await expect(page.locator('time')).toHaveAttribute('datetime', successfulAt)
  await page.reload()
  await expect(page.locator('time')).toHaveAttribute('datetime', successfulAt)
  expect(runs).toBe(1)
  expect(errors).toEqual([])
})

test('French read-only view can recover a failed status read without offering sync', async ({ page }) => {
  let reads = 0
  await page.route(`${endpoint}/status`, async route => {
    if (++reads === 1) return await route.fulfill({ status: 503 })
    await route.fulfill({ json: status('idle') })
  })
  await page.goto(`${fixture}?lang=fr&viewer`)
  await expect(page.getByRole('alert')).toContainText('Impossible de charger')
  await expect(page.getByRole('button', { name: 'Synchroniser l’état actuel' })).toHaveCount(0)
  const refresh = page.getByRole('button', { name: 'Actualiser l’état' })
  await page.keyboard.press('Tab')
  await expect(refresh).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status')).toContainText('Jamais')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(refresh).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => reads).toBe(3)
  await expect(refresh).toBeFocused()
})

test('Agency status stays private for each form type until selected and saved', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  const defaults = { claim: [], forecast: [], application: [], other: [] }
  let settings: { version: number, selections: Record<keyof typeof defaults, string[]> } =
    { version: 0, selections: defaults }
  let writes = 0
  await page.route('**/api/agency/1/statuses', route => route.fulfill({
    json: [{ id: '10', agencyId: '1', nameEn: 'Reviewed', nameFr: 'Examiné', deleted: false }]
  }))
  await page.route('**/api/extensions/gcs-portal-connector/agencies/1/status-visibility', async route => {
    if (route.request().method() === 'PUT') {
      const command = route.request().postDataJSON()
      expect(command).toEqual({ version: 0, selections: { ...defaults, claim: ['10'] } })
      settings = { ...command, version: settings.version + 1 }
      writes++
    }
    await route.fulfill({ json: settings })
  })

  await page.goto(`${fixture}?visibility`)
  await expect(page.getByRole('table')).toBeVisible()
  await expect(page.getByRole('rowheader', { name: 'Reviewed' })).toHaveCount(1)
  const claim = page.getByRole('checkbox', { name: 'Reviewed · Claims' })
  const forecast = page.getByRole('checkbox', { name: 'Reviewed · Forecasts' })
  await claim.focus()
  await page.keyboard.press('Space')
  await expect(claim).toBeChecked()
  await expect(forecast).not.toBeChecked()
  await page.getByRole('button', { name: 'Save visibility' }).press('Enter')
  await expect(page.getByRole('status')).toContainText('Status visibility saved.')
  await page.reload()
  await expect(claim).toBeChecked()
  await expect(forecast).not.toBeChecked()

  await page.goto(`${fixture}?visibility&lang=fr&viewer`)
  const translated = page.getByRole('checkbox', { name: 'Examiné · Demandes de paiement' })
  await expect(translated).toBeChecked()
  await expect(translated).toBeDisabled()
  await expect(page.getByText('Un gestionnaire de l’organisme peut modifier ces paramètres.', { exact: false })).toBeVisible()
  await expect(page.getByText('Sélectionnez les statuts', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Enregistrer la visibilité' })).toHaveCount(0)
  expect(writes).toBe(1)
})
