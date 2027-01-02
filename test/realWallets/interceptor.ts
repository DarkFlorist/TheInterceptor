import { waitForBrowserCondition } from '../benchmarks/browserHarness.js'
import type { BrowserPage, BrowserSession } from '../benchmarks/browserTypes.js'
import { type LocalChain, RECIPIENT, TEST_ACCOUNT } from './localChain.js'
import { clickOnce, clickUntil, deliverClick, isControlVisible, isPageOpen, readControl, untilPageLeaves, USER_INTERFACE_TIMEOUT_MS } from './pageControls.js'

const APPROVE = { selector: ':is(nav.popup-button-row button, button.dialog-action-button).is-primary:not(.is-danger)' }
const REJECT = { selector: ':is(nav.popup-button-row button, button.dialog-action-button).is-danger' }

export type InterceptorDialog = 'interceptorAccess' | 'confirmTransaction' | 'changeChain'

// Every dialog page's file name starts with its name; the Chrome build adds a "V3" suffix.
async function findDialog(session: Pick<BrowserSession, 'pages'>, dialog: InterceptorDialog) {
	return (await session.pages()).find(({ url }) => new RegExp(`^(?:chrome|moz)-extension://[^/]+/html3?/${ dialog }(?:V3)?\\.html`).test(url))
}

export const isDialogOpen = async (session: Pick<BrowserSession, 'pages'>, dialog: InterceptorDialog) => await findDialog(session, dialog) !== undefined

async function waitForDialog(session: Pick<BrowserSession, 'pages'>, dialog: InterceptorDialog) {
	await waitForBrowserCondition(async () => await isDialogOpen(session, dialog), `the Interceptor's ${ dialog } dialog`, USER_INTERFACE_TIMEOUT_MS)
	const page = await findDialog(session, dialog)
	if (page === undefined) throw new Error(`The Interceptor's ${ dialog } dialog closed by itself`)
	return page
}

const FORWARDED_TO_WALLET = { ...APPROVE, text: /^Waiting for/ }
const REVIEW_CHANGED_SELECTOR = '[data-confirmation-review-changed]'

// The Interceptor refuses an approval if a newer simulation result replaced the one on screen before the click arrived, and shows a notice that asks for another approval. Handling an approval always removes the notice of the previous one, so only a notice that was not there before the click is a new request. The notice's own identifier cannot tell: it also changes with every simulation result.
const rememberShownNotices = async (page: BrowserPage) => { await untilPageLeaves(async () => await page.evaluateIsolated(`void (globalThis.shownNotices = [...document.querySelectorAll('${ REVIEW_CHANGED_SELECTOR }')])`)) }
const isAskedToApproveAgain = async (page: BrowserPage) => await untilPageLeaves(async () => await page.evaluateIsolated<boolean>(`[...document.querySelectorAll('${ REVIEW_CHANGED_SELECTOR }')].some((notice) => !globalThis.shownNotices.includes(notice))`)) === true

export async function approveInInterceptor(session: Pick<BrowserSession, 'pages'>, dialog: InterceptorDialog, timeoutMs = USER_INTERFACE_TIMEOUT_MS) {
	const page = await waitForDialog(session, dialog)
	let askedAgain = true
	while (askedAgain) {
		await rememberShownNotices(page)
		await deliverClick(page, APPROVE)
		await waitForBrowserCondition(async () => {
			askedAgain = await isAskedToApproveAgain(page)
			return askedAgain || await isControlVisible(page, FORWARDED_TO_WALLET) || !await isPageOpen(session, page)
		}, `the Interceptor to accept the ${ dialog } approval`, timeoutMs)
	}
}

export async function rejectInInterceptor(session: BrowserSession, dialog: InterceptorDialog) {
	const page = await waitForDialog(session, dialog)
	await clickOnce(page, REJECT, async () => !await isPageOpen(session, page))
}

// The Interceptor offers its approve button again after the wallet refused a request it had forwarded.
export async function waitUntilAwaitingApproval(session: BrowserSession, dialog: InterceptorDialog) {
	const page = await waitForDialog(session, dialog)
	await waitForBrowserCondition(async () => (await readControl(page, APPROVE))?.enabled, `the Interceptor's ${ dialog } dialog to wait for the user again`, USER_INTERFACE_TIMEOUT_MS)
}

// The network a request is reviewed and simulated on.
export async function readReviewedChainId(session: BrowserSession) {
	const page = await waitForDialog(session, 'confirmTransaction')
	return await page.evaluate<string | undefined>(`browser.storage.local.get('activeRpcNetwork').then(({ activeRpcNetwork }) => activeRpcNetwork?.chainId)`)
}

// Switches mode the way a person does, in the Interceptor's popup.
export async function setSimulationMode(session: BrowserSession, simulationMode: boolean) {
	const popup = await session.openExtensionPage('html/popup.html')
	// The popup ignores clicks while it applies another settings change, which starts and ends on its own.
	await clickUntil(popup, { selector: 'button', text: simulationMode ? /^Simulating$/ : /^Signing$/ }, async () => await popup.evaluate<boolean>(`browser.storage.local.get('simulationMode').then((stored) => stored.simulationMode === ${ String(simulationMode) })`) === true)
	await popup.close()
}

// Turning the Interceptor off for a website can reload the selected tab, which here is the popup itself. It is done once the popup has been reloaded or has heard that the change was applied; until then a reload could interrupt a later step.
async function turnOffForWebsite(session: BrowserSession, websiteUrl: string) {
	const popup = await session.openExtensionPage('html/popup.html')
	const message = { method: 'popup_setDisableInterceptor', data: { interceptorDisabled: true, website: { websiteOrigin: new URL(websiteUrl).host } } }
	await popup.evaluate(`(() => {
		window.isTurningOff = true;
		browser.runtime.onMessage.addListener((received) => { if (received?.method === 'popup_setDisableInterceptorReply') window.isTurningOff = undefined });
		void browser.runtime.sendMessage(${ JSON.stringify(message) });
	})()`)
	await waitForBrowserCondition(async () => await untilPageLeaves(async () => await popup.evaluate<boolean>(`window.isTurningOff === undefined && document.readyState === 'complete'`)) === true, `the Interceptor to turn itself off for ${ websiteUrl }`, USER_INTERFACE_TIMEOUT_MS)
	await popup.close()
}

// Points the Interceptor at the local chains, selects the first one, chooses Signing in its popup, and leaves the wallet preparation site to the wallet alone.
export async function setUpInterceptor(session: BrowserSession, chains: readonly [LocalChain, ...LocalChain[]], walletPreparationUrl: string) {
	await turnOffForWebsite(session, walletPreparationUrl)
	const popup = await session.openExtensionPage('html/popup.html')
	const toRpc = ({ network, rpcUrl }: LocalChain) => ({ name: network.name, chainId: `0x${ network.chainId.toString(16) }`, httpsRpc: rpcUrl, currencyName: 'Test Ether', currencyTicker: 'TETH', primary: true, minimized: true })
	const sendSetting = async (message: unknown) => { await popup.evaluate(`browser.runtime.sendMessage(${ JSON.stringify(message) }).then(() => undefined)`) }
	await sendSetting({ method: 'popup_set_rpc_list', data: chains.map(toRpc) })
	await sendSetting({ method: 'popup_changeActiveRpc', data: toRpc(chains[0]) })
	// The Interceptor warns about transfers to unknown addresses and then asks for an extra confirmation.
	for (const { chainId } of chains.map(toRpc)) for (const [name, address] of [['Test account', TEST_ACCOUNT], ['Test recipient', RECIPIENT]]) await sendSetting({ method: 'popup_addOrModifyAddressBookEntry', data: { type: 'contact', name, address, entrySource: 'User', chainId } })
	await popup.close()
	await setSimulationMode(session, false)
}
