import { waitForBrowserCondition } from '../benchmarks/browserHarness.js'
import type { BrowserPage, BrowserSession } from '../benchmarks/browserTypes.js'
import type { LocalChain, LocalNetwork } from './localChain.js'
import { clickOnce, type Control, describeControl, isControlVisible, USER_INTERFACE_TIMEOUT_MS } from './pageControls.js'
import { startRequest, type PageRequest } from './testPage.js'

type WalletPrompt = 'connection' | 'network' | 'signature' | 'transaction'

export type WalletDriver = {
	readonly name: string
	// The wallet's EIP-6963 identifier, which tells it apart from the Interceptor on the preparation page.
	readonly announcedAs: string
	// Imports the test account through the wallet's own first-run screens, with analytics off.
	readonly onboard: (session: BrowserSession) => Promise<void>
	// For wallets that start every website on Ethereum: selects a network for a connected website, in the wallet's own settings.
	readonly selectNetwork?: (session: BrowserSession, websiteUrl: string, network: LocalNetwork) => Promise<void>
	// Any of the wallet's pages can show a prompt: a popup window, or a side panel in Chrome.
	readonly isPromptPage: (page: BrowserPage) => boolean
	// The controls to click, one after the other, to approve each prompt. The first one also identifies the prompt.
	readonly approve: Readonly<Record<WalletPrompt, readonly [Control, ...Control[]]>>
	readonly reject: Readonly<Record<Exclude<WalletPrompt, 'network'>, Control>>
}

async function findPrompt(session: BrowserSession, wallet: WalletDriver, control: Control) {
	for (const page of await session.pages()) if (wallet.isPromptPage(page) && await isControlVisible(page, control)) return page
	return undefined
}

export const isPromptOpen = async (session: BrowserSession, wallet: WalletDriver, prompt: WalletPrompt) => await findPrompt(session, wallet, wallet.approve[prompt][0]) !== undefined

// Waits for the control in any of the wallet's prompts, clicks it once, and waits until it is gone.
async function answerPrompt(session: BrowserSession, wallet: WalletDriver, control: Control) {
	let page: BrowserPage | undefined
	await waitForBrowserCondition(async () => {
		page = await findPrompt(session, wallet, control)
		return page !== undefined
	}, `${ wallet.name } to show ${ describeControl(control) }`, USER_INTERFACE_TIMEOUT_MS)
	if (page === undefined) throw new Error(`Lost the ${ wallet.name } prompt`)
	await clickOnce(page, control, async () => await findPrompt(session, wallet, control) === undefined)
}

export async function approveInWallet(session: BrowserSession, wallet: WalletDriver, prompt: WalletPrompt) {
	for (const control of wallet.approve[prompt]) await answerPrompt(session, wallet, control)
}

export const rejectInWallet = async (session: BrowserSession, wallet: WalletDriver, prompt: keyof WalletDriver['reject']) => await answerPrompt(session, wallet, wallet.reject[prompt])

async function requireFulfilled(request: PageRequest, description: string) {
	const outcome = await request.outcome()
	if (outcome.status !== 'fulfilled') throw new Error(`${ description } failed: ${ JSON.stringify(outcome) }`)
}

// Adds the local chains the way a website does, from a separate website where the Interceptor is turned off. The tested website stays unknown to the wallet. The last chain added is the one MetaMask selects for new websites.
export async function addLocalChainsToWallet(session: BrowserSession, wallet: WalletDriver, chains: readonly LocalChain[], walletPreparationUrl: string) {
	const page = await session.openPage(walletPreparationUrl)
	await page.activate()
	const connection = await startRequest(page, 'eth_requestAccounts', [], wallet.announcedAs)
	await approveInWallet(session, wallet, 'connection')
	await requireFulfilled(connection, `Connecting ${ wallet.name } to the preparation page`)
	for (const { network, rpcUrl } of chains) {
		const addition = await startRequest(page, 'wallet_addEthereumChain', [{ chainId: `0x${ network.chainId.toString(16) }`, chainName: network.name, rpcUrls: [rpcUrl], nativeCurrency: { name: 'Test Ether', symbol: 'TETH', decimals: 18 } }], wallet.announcedAs)
		await approveInWallet(session, wallet, 'network')
		await requireFulfilled(addition, `Adding ${ network.name } to ${ wallet.name }`)
	}
	await page.close()
}
