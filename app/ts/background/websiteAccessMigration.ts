import { WebsiteAccessArray } from '../types/websiteAccessTypes.js'
import { sanitizeWebsiteAccess } from '../utils/websiteIcons.js'
import { websiteAccessStorageWrite } from './settings.js'
import { runSettingsStorageTransaction } from './settingsStorageTransaction.js'

export async function migrateWebsiteAccess() {
	await runSettingsStorageTransaction(async () => {
		const unchanged = { writes: [], result: undefined }
		const { websiteAccess: rawWebsiteAccess } = await browser.storage.local.get('websiteAccess')
		const parsedWebsiteAccess = WebsiteAccessArray.safeParse(rawWebsiteAccess)
		if (!parsedWebsiteAccess.success || sanitizeWebsiteAccess(parsedWebsiteAccess.value) === parsedWebsiteAccess.value) return unchanged
		return { writes: [websiteAccessStorageWrite(parsedWebsiteAccess.value)], result: undefined }
	})
}
