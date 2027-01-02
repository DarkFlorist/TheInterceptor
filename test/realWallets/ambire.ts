import { waitForExtensionPage } from '../benchmarks/browserHarness.js'
import type { BrowserPage } from '../benchmarks/browserTypes.js'
import { TEST_PRIVATE_KEY } from './localChain.js'
import { clickControl, clickUntil, type Control, enterText, isControlVisible, readControl, waitForAnyControl } from './pageControls.js'
import type { WalletDriver } from './walletDriver.js'

// Onboarding ends in this tab. It stays open to open the wallet's popup from later.
const ONBOARDING_PAGE = '/tab.html'
const PROMPT_PAGE = /^(?:chrome|moz)-extension:\/\/[^/]+\/request-window\.html/
const PASSWORD = 'local-test-only-password'
const testId = (id: string) => ({ selector: `[data-testid="${ id }"]` })
const networkButton = (text: RegExp): Control => ({ ...testId('action-request-resolve-button'), text })
const REJECT = testId('action-request-reject-button')

const clickThrough = async (page: BrowserPage, control: Control, next: Control) => await clickUntil(page, control, async () => await isControlVisible(page, next))

export const ambire: WalletDriver = {
	name: 'Ambire',
	announcedAs: 'com.ambire.wallet',
	onboard: async (session) => {
		const page = await waitForExtensionPage(session, ONBOARDING_PAGE)
		// Ambire shares usage data and crash reports by default. "Max privacy" is its switch for turning them off.
		const maxPrivacy = testId('privacy-turn-on-max-btn')
		const maxPrivacyOn = testId('max-privacy-got-it-btn')
		const importAccount = testId('import-existing-account-btn')
		await clickThrough(page, testId('set-up-privacy-btn'), testId('privacy-mode-tab-max'))
		await clickThrough(page, testId('privacy-mode-tab-max'), maxPrivacy)
		await clickThrough(page, maxPrivacy, maxPrivacyOn)
		await clickThrough(page, maxPrivacyOn, importAccount)
		const importPrivateKey = testId('import-method-private-key')
		const privateKey = testId('enter-private-key-field')
		const password = testId('enter-pass-field')
		await clickThrough(page, importAccount, importPrivateKey)
		await clickThrough(page, importPrivateKey, privateKey)
		await enterText(page, privateKey, TEST_PRIVATE_KEY)
		const backupWarning = testId('backup-warning-checkbox')
		const importButton = testId('import-button')
		// Import stays disabled until the backup warning is ticked.
		await clickUntil(page, backupWarning, async () => (await readControl(page, importButton))?.enabled === true)
		await clickThrough(page, importButton, password)
		await enterText(page, password, PASSWORD)
		await enterText(page, testId('repeat-pass-field'), PASSWORD)
		const addAccount = testId('button-proceed')
		await clickThrough(page, testId('create-keystore-pass-btn'), addAccount)
		await clickThrough(page, addAccount, testId('wallet-ready-to-use-text'))
	},
	selectNetwork: async (session, websiteUrl, network) => {
		// This screen is made for the wallet's narrow popup. In a tab its list of networks is cut off.
		const onboardingPage = await waitForExtensionPage(session, ONBOARDING_PAGE)
		await onboardingPage.evaluate(`chrome.windows.create({ url: 'index.html', type: 'popup', width: 480, height: 640 }).then(() => undefined)`)
		const page = await waitForExtensionPage(session, '/index.html')
		const { hostname } = new URL(websiteUrl)
		const connectedWebsites = { selector: 'div', text: /^Connected$/ }
		const manageWebsite = { ...testId('manage-dapp-dropdown'), within: { ...testId('dapp-wrapper'), text: new RegExp(`^${ hostname }$`, 'm') } }
		const settings = testId('bottom-sheet')
		const selectedNetwork = { selector: '[data-testid="bottom-sheet"] [data-testid^="option-"]' }
		const requestedNetwork = testId(`option-${ network.chainId }`)
		await clickThrough(page, testId('dashboard-button-explore'), connectedWebsites)
		await clickThrough(page, connectedWebsites, manageWebsite)
		await clickThrough(page, manageWebsite, settings)
		await clickThrough(page, selectedNetwork, requestedNetwork)
		await clickControl(page, requestedNetwork)
		await waitForAnyControl(page, [{ ...settings, text: new RegExp(network.name) }])
		await page.close()
	},
	isPromptPage: ({ url }) => PROMPT_PAGE.test(url),
	approve: {
		connection: [testId('dapp-connect-button')],
		// One button checks the RPC server, adds the network, and then closes the prompt. The website only gets its answer after the last step.
		network: [networkButton(/^Check RPC$/), networkButton(/^Add network$/), networkButton(/^Close$/)],
		signature: [testId('button-sign')],
		transaction: [testId('transaction-button-sign')],
	},
	reject: { connection: REJECT, signature: REJECT, transaction: testId('transaction-button-reject') },
}
