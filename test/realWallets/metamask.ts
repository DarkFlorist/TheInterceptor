import { waitForBrowserCondition, waitForExtensionPage } from '../benchmarks/browserHarness.js'
import type { BrowserPage } from '../benchmarks/browserTypes.js'
import { TEST_RECOVERY_PHRASE } from './localChain.js'
import { clickControl, clickUntil, enterText, isControlVisible, readControl, USER_INTERFACE_TIMEOUT_MS, waitForAnyControl } from './pageControls.js'
import type { WalletDriver } from './walletDriver.js'

const WALLET_PAGE = /^(?:chrome|moz)-extension:\/\/[^/]+\/(?:home|sidepanel)\.html/
const PROMPT_PAGE = /^(?:chrome|moz)-extension:\/\/[^/]+\/(?:notification|sidepanel)\.html/
const PASSWORD = 'local-test-only-password'
const testId = (id: string) => ({ selector: `[data-testid="${ id }"]` })
const HOME = testId('account-menu-icon')

const clickPast = async (page: BrowserPage, id: string) => await clickUntil(page, testId(id), async () => !await isControlVisible(page, testId(id)))

// Each entry is one onboarding screen, recognised by a control only it has. MetaMask shows them in a different order in each browser.
const onboardingScreens = [
	{
		recognisedBy: testId('metametrics-i-agree'),
		complete: async (page: BrowserPage) => {
			// Usage data is agreed to by default.
			for (const optIn of [{ selector: '#metametrics-opt-in' }, { selector: '#metametrics-datacollection-opt-in' }]) if ((await readControl(page, optIn))?.checked === true) await clickControl(page, optIn)
			for (const optIn of [{ selector: '#metametrics-opt-in' }, { selector: '#metametrics-datacollection-opt-in' }]) if ((await readControl(page, optIn))?.checked !== false) throw new Error('MetaMask usage data is not switched off')
			await clickPast(page, 'metametrics-i-agree')
		},
	},
	{ recognisedBy: testId('onboarding-import-wallet'), complete: async (page: BrowserPage) => await clickPast(page, 'onboarding-import-wallet') },
	{ recognisedBy: testId('onboarding-import-with-srp-button'), complete: async (page: BrowserPage) => await clickPast(page, 'onboarding-import-with-srp-button') },
	{
		recognisedBy: testId('import-srp-confirm'),
		complete: async (page: BrowserPage) => {
			await enterText(page, testId('srp-input-import__srp-note'), TEST_RECOVERY_PHRASE)
			await clickPast(page, 'import-srp-confirm')
		},
	},
	{
		recognisedBy: testId('create-password-submit'),
		complete: async (page: BrowserPage) => {
			await enterText(page, testId('create-password-new-input'), PASSWORD)
			await enterText(page, testId('create-password-confirm-input'), PASSWORD)
			await clickControl(page, { selector: '#create-password-terms' })
			await clickPast(page, 'create-password-submit')
		},
	},
	{ recognisedBy: testId('passkey-maybe-later-button'), complete: async (page: BrowserPage) => await clickPast(page, 'passkey-maybe-later-button') },
] as const

const FINISH = testId('onboarding-complete-done')

export const metamask: WalletDriver = {
	name: 'MetaMask',
	announcedAs: 'io.metamask',
	onboard: async (session) => {
		const page = await waitForExtensionPage(session, '/home.html')
		while (true) {
			const shown = await waitForAnyControl(page, [FINISH, ...onboardingScreens.map(({ recognisedBy }) => recognisedBy)])
			if (shown === FINISH) break
			await onboardingScreens.find(({ recognisedBy }) => recognisedBy === shown)?.complete(page)
		}
		// Finishing opens the wallet in this tab in Firefox. In Chrome it opens the side panel, which then also shows the wallet's prompts, and leaves this tab as it is.
		await clickControl(page, FINISH)
		await waitForBrowserCondition(async () => {
			for (const walletPage of await session.pages()) if (WALLET_PAGE.test(walletPage.url) && await isControlVisible(walletPage, HOME)) return true
			return false
		}, 'MetaMask to open the imported wallet', USER_INTERFACE_TIMEOUT_MS)
		await page.close()
	},
	isPromptPage: ({ url }) => PROMPT_PAGE.test(url),
	approve: { connection: [testId('confirm-btn')], network: [testId('confirm-footer-button')], signature: [testId('confirm-footer-button')], transaction: [testId('confirm-footer-button')] },
	reject: { connection: testId('cancel-btn'), signature: testId('confirm-footer-cancel-button'), transaction: testId('confirm-footer-cancel-button') },
}
