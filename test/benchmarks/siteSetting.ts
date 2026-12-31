import { waitForBrowserCondition, type BrowserPage } from './browserHarness.js'

// Turns the Interceptor off or on for a site with the popup's own message, so storage, script registration and exclusion all run as they do for a user. The background answers after it has replaced the scripts and reloaded the affected tabs. Those can include this extension page, which then has no pending mark any more.
export async function setInterceptorDisabled(extensionPage: BrowserPage, host: string, interceptorDisabled: boolean) {
	const message = { method: 'popup_setDisableInterceptor', data: { website: { websiteOrigin: host }, interceptorDisabled } }
	await extensionPage.evaluate(`(() => { globalThis.settingChangePending = true; void browser.runtime.sendMessage(${ JSON.stringify(message) }).then(() => { globalThis.settingChangePending = false }) })()`)
	await waitForBrowserCondition(async () => await extensionPage.evaluate<boolean>('globalThis.settingChangePending !== true'), `the changed setting of ${ host }`)
}
