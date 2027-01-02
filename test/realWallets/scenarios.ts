import * as assert from 'node:assert/strict'
import { addr, eip191Signer, verifyTyped } from 'micro-eth-signer'
import { waitForBrowserCondition } from '../benchmarks/browserHarness.js'
import type { BrowserEngine, BrowserPage, BrowserSession } from '../benchmarks/browserTypes.js'
import { isRecord } from '../harness/assertions.js'
import { approveInInterceptor, type InterceptorDialog, isDialogOpen, readReviewedChainId, rejectInInterceptor, setSimulationMode, waitUntilAwaitingApproval } from './interceptor.js'
import { type LocalChain, type LocalNetwork, MAIN_NETWORK, OTHER_NETWORK, RECIPIENT, TEST_ACCOUNT } from './localChain.js'
import { USER_INTERFACE_TIMEOUT_MS } from './pageControls.js'
import { type PageRequest, readProviderAtFirstScript, startRequest, waitForInterceptorProvider } from './testPage.js'
import { approveInWallet, isPromptOpen, rejectInWallet, type WalletDriver } from './walletDriver.js'

export type ScenarioContext = {
	readonly session: BrowserSession
	readonly wallet: WalletDriver
	// Every website starts on this chain.
	readonly chain: LocalChain
	readonly otherChain: LocalChain
	// Opens a website neither the Interceptor nor the wallet has seen before, so scenarios do not inherit each other's permissions.
	readonly openNewWebsite: () => Promise<BrowserPage>
}

// A product defect this suite reproduces. The scenario keeps its correct expectation; only the exact failure described here is reported as known.
export type KnownFailure = {
	readonly browsers: readonly BrowserEngine[]
	// The names of the affected wallets.
	readonly wallets: readonly string[]
	// 'sometimes' is for races: the scenario may also pass, and the entry must be removed by hand once the defect is fixed.
	readonly occurs: 'always' | 'sometimes'
	// The pull request or issue with the fix, or the README section describing a defect that has neither yet.
	readonly trackedBy: string
	readonly expectedError: RegExp
}

export type Scenario = {
	readonly id: string
	readonly run: (context: ScenarioContext) => Promise<void>
	// Runs only with wallets whose driver has this optional step.
	readonly requires?: 'selectNetwork'
	readonly knownFailures?: readonly KnownFailure[]
}

const USER_REJECTED_REQUEST = 4001
// The Interceptor answers a website it was not allowed to serve with EIP-1193's "unauthorized" code, not with a user rejection.
const UNAUTHORIZED = 4100
const INTERCEPTOR_ANNOUNCED_AS = 'dark.florist'
const FIRST_SCRIPT_PAGE_LOADS = 10
// The wallet and the Interceptor find each other anew on every load, so a race between them shows up only on some.
const CONNECTED_RELOADS = 10
const MESSAGE = 'Hello from the real wallet test page'
const TRANSFER_AMOUNT = 10n ** 18n

const chainIdOf = ({ chainId }: LocalNetwork) => `0x${ chainId.toString(16) }`
const requestSignature = async (page: BrowserPage) => await startRequest(page, 'personal_sign', [`0x${ Buffer.from(MESSAGE).toString('hex') }`, TEST_ACCOUNT])
const requestTransfer = async (page: BrowserPage) => await startRequest(page, 'eth_sendTransaction', [{ from: TEST_ACCOUNT, to: RECIPIENT, value: `0x${ TRANSFER_AMOUNT.toString(16) }` }])

async function requireResult(request: PageRequest) {
	const outcome = await request.outcome()
	assert.equal(outcome.status, 'fulfilled', `The page's request was refused: ${ JSON.stringify(outcome) }`)
	return outcome.status === 'fulfilled' ? outcome.result : undefined
}

async function requireRefusal(request: PageRequest, code: number) {
	const outcome = await request.outcome()
	assert.equal(outcome.status === 'rejected' ? outcome.code : outcome.status, code, `Expected the page's request to be refused with ${ code }: ${ JSON.stringify(outcome) }`)
}

const readAccounts = async (page: BrowserPage) => await requireResult(await startRequest(page, 'eth_accounts'))

// Notices a request that ended before the Interceptor asked anything, so its outcome is reported instead of a missing dialog.
async function waitForInterceptorDialog(session: BrowserSession, dialog: InterceptorDialog, request: PageRequest) {
	await waitForBrowserCondition(async () => await isDialogOpen(session, dialog) || await request.settled(), `the Interceptor's ${ dialog } dialog`, USER_INTERFACE_TIMEOUT_MS)
	if (!await isDialogOpen(session, dialog)) assert.fail(`The page's request ended before the Interceptor showed its ${ dialog } dialog: ${ JSON.stringify(await request.outcome()) }`)
}

async function approveRequestInInterceptor(session: BrowserSession, dialog: InterceptorDialog, request: PageRequest) {
	await waitForInterceptorDialog(session, dialog, request)
	await approveInInterceptor(session, dialog)
}

async function connect({ session, wallet }: ScenarioContext, page: BrowserPage) {
	const request = await startRequest(page, 'eth_requestAccounts')
	await approveInWallet(session, wallet, 'connection')
	await waitForInterceptorDialog(session, 'interceptorAccess', request)
	// The wallet knows the website now, and the Interceptor is still waiting for the user, so the website starts out on the selected network.
	await wallet.selectNetwork?.(session, page.url, MAIN_NETWORK)
	await approveInInterceptor(session, 'interceptorAccess')
	assert.deepEqual(await requireResult(request), [TEST_ACCOUNT])
}

async function openConnectedWebsite(context: ScenarioContext) {
	const page = await context.openNewWebsite()
	await waitForInterceptorProvider(page)
	await connect(context, page)
	return page
}

async function signMessage({ session, wallet }: ScenarioContext, page: BrowserPage) {
	const request = await requestSignature(page)
	await approveRequestInInterceptor(session, 'confirmTransaction', request)
	await approveInWallet(session, wallet, 'signature')
	const signature = await requireResult(request)
	assert.ok(typeof signature === 'string' && eip191Signer.verify(signature, MESSAGE, addr.addChecksum(TEST_ACCOUNT)), `The wallet's signature is not the test account's: ${ JSON.stringify(signature) }`)
}

// Waits for the page's network instead of reading it once: after a change the wallet, the Interceptor and the page agree a moment later.
async function waitForNetwork(page: BrowserPage, network: LocalNetwork) {
	await waitForBrowserCondition(async () => await requireResult(await startRequest(page, 'eth_chainId')) === chainIdOf(network), `the page to be on ${ network.name }`, USER_INTERFACE_TIMEOUT_MS)
}

// Both wallets follow a connected website's request without a prompt of their own.
async function switchNetwork({ session }: ScenarioContext, page: BrowserPage, network: LocalNetwork) {
	const request = await startRequest(page, 'wallet_switchEthereumChain', [{ chainId: chainIdOf(network) }])
	await approveRequestInInterceptor(session, 'changeChain', request)
	assert.equal(await requireResult(request), null)
	await waitForNetwork(page, network)
}

// Sends funds and checks that they moved on the expected chain, which is the one the Interceptor showed.
async function sendTransfer({ session, wallet }: ScenarioContext, page: BrowserPage, chain: LocalChain) {
	const recipientBalance = await chain.getBalance(RECIPIENT)
	const request = await requestTransfer(page)
	await waitForInterceptorDialog(session, 'confirmTransaction', request)
	assert.equal(await readReviewedChainId(session), chainIdOf(chain.network), 'The Interceptor reviews the transaction on another network than the wallet uses for this website')
	await approveInInterceptor(session, 'confirmTransaction')
	await approveInWallet(session, wallet, 'transaction')
	const transactionHash = await requireResult(request)
	const receipt = await chain.waitForReceipt(transactionHash)
	assert.ok(isRecord(receipt) && receipt.status === '0x1' && receipt.from === TEST_ACCOUNT && receipt.to === RECIPIENT, `Unexpected receipt: ${ JSON.stringify(receipt) }`)
	assert.equal(await chain.getBalance(RECIPIENT) - recipientBalance, TRANSFER_AMOUNT)
}

// Rejecting must leave the account untouched: no transaction sent and no funds moved.
async function assertNothingSent(chain: LocalChain, action: () => Promise<void>) {
	const readState = async () => ({ transactions: await chain.getTransactionCount(TEST_ACCOUNT), senderBalance: await chain.getBalance(TEST_ACCOUNT), recipientBalance: await chain.getBalance(RECIPIENT) })
	const before = await readState()
	await action()
	await chain.waitForNextBlock()
	assert.deepEqual(await readState(), before, 'A rejected request changed the local chain')
}

type ConfirmedRequest = { readonly prompt: 'signature' | 'transaction', readonly start: (page: BrowserPage) => Promise<PageRequest> }

async function rejectRequestInInterceptor(context: ScenarioContext, { prompt, start }: ConfirmedRequest) {
	const { session, wallet, chain } = context
	const page = await openConnectedWebsite(context)
	await assertNothingSent(chain, async () => {
		const request = await start(page)
		await rejectInInterceptor(session, 'confirmTransaction')
		await requireRefusal(request, USER_REJECTED_REQUEST)
		assert.equal(await isPromptOpen(session, wallet, prompt), false, `${ wallet.name } was asked about a request that was rejected in the Interceptor`)
	})
}

// After a rejection in the wallet the Interceptor keeps its dialog open so the user can try again. The page only gets an answer once the user decides there.
async function rejectRequestInWallet(context: ScenarioContext, { prompt, start }: ConfirmedRequest) {
	const { session, wallet, chain } = context
	const page = await openConnectedWebsite(context)
	await assertNothingSent(chain, async () => {
		const request = await start(page)
		await approveRequestInInterceptor(session, 'confirmTransaction', request)
		await rejectInWallet(session, wallet, prompt)
		await waitUntilAwaitingApproval(session, 'confirmTransaction')
		assert.equal(await request.settled(), false, 'The page got an answer before the user decided in the Interceptor')
		await rejectInInterceptor(session, 'confirmTransaction')
		await requireRefusal(request, USER_REJECTED_REQUEST)
	})
}

const signatureRequest: ConfirmedRequest = { prompt: 'signature', start: requestSignature }
const transactionRequest: ConfirmedRequest = { prompt: 'transaction', start: requestTransfer }

export const scenarios: readonly Scenario[] = [
	{
		id: 'provider-before-first-page-script',
		run: async ({ openNewWebsite }) => {
			const page = await openNewWebsite()
			await waitForInterceptorProvider(page)
			const seen = [await readProviderAtFirstScript(page)]
			while (seen.length < FIRST_SCRIPT_PAGE_LOADS) {
				await page.navigate(`${ page.url.split('?')[0] }?load=${ seen.length }`)
				seen.push(await readProviderAtFirstScript(page))
			}
			const late = seen.filter((provider) => provider !== 'interceptor')
			assert.equal(late.length, 0, `The page's first script did not see the Interceptor on ${ late.length } of ${ seen.length } loads. It saw: ${ seen.join(', ') }`)
		},
	},
	{
		id: 'connect',
		run: async (context) => {
			const page = await openConnectedWebsite(context)
			assert.deepEqual(await readAccounts(page), [TEST_ACCOUNT])
			assert.equal(await requireResult(await startRequest(page, 'eth_chainId')), chainIdOf(MAIN_NETWORK))
		},
	},
	{
		id: 'reject-connection-in-wallet',
		run: async ({ session, wallet, openNewWebsite }) => {
			const page = await openNewWebsite()
			await waitForInterceptorProvider(page)
			const request = await startRequest(page, 'eth_requestAccounts')
			await rejectInWallet(session, wallet, 'connection')
			await requireRefusal(request, USER_REJECTED_REQUEST)
			assert.equal(await isDialogOpen(session, 'interceptorAccess'), false, 'The Interceptor asked for access after the wallet refused the connection')
			assert.deepEqual(await readAccounts(page), [])
		},
	},
	{
		id: 'reject-connection-in-interceptor',
		run: async ({ session, wallet, openNewWebsite }) => {
			const page = await openNewWebsite()
			await waitForInterceptorProvider(page)
			const request = await startRequest(page, 'eth_requestAccounts')
			await approveInWallet(session, wallet, 'connection')
			await rejectInInterceptor(session, 'interceptorAccess')
			await requireRefusal(request, UNAUTHORIZED)
			assert.deepEqual(await readAccounts(page), [])
		},
	},
	{ id: 'sign-message', run: async (context) => await signMessage(context, await openConnectedWebsite(context)) },
	{
		id: 'send-transaction',
		run: async (context) => {
			await sendTransfer(context, await openConnectedWebsite(context), context.chain)
		},
	},
	{
		id: 'switch-network',
		run: async (context) => {
			const page = await openConnectedWebsite(context)
			await switchNetwork(context, page, OTHER_NETWORK)
			await sendTransfer(context, page, context.otherChain)
			await switchNetwork(context, page, MAIN_NETWORK)
			await sendTransfer(context, page, context.chain)
		},
	},
	{
		id: 'connect-while-on-another-network',
		run: async (context) => {
			await switchNetwork(context, await openConnectedWebsite(context), OTHER_NETWORK)
			// The wallets keep a network for every website, so a new one starts on the main network again.
			const page = await openConnectedWebsite(context)
			await waitForNetwork(page, MAIN_NETWORK)
			await sendTransfer(context, page, context.chain)
		},
	},
	{
		id: 'websites-on-different-networks',
		run: async (context) => {
			const firstWebsite = await openConnectedWebsite(context)
			const secondWebsite = await openConnectedWebsite(context)
			await switchNetwork(context, secondWebsite, OTHER_NETWORK)
			await firstWebsite.activate()
			await sendTransfer(context, firstWebsite, context.chain)
			await secondWebsite.activate()
			await sendTransfer(context, secondWebsite, context.otherChain)
		},
	},
	{
		id: 'change-network-in-wallet',
		requires: 'selectNetwork',
		run: async (context) => {
			const page = await openConnectedWebsite(context)
			await context.wallet.selectNetwork?.(context.session, page.url, OTHER_NETWORK)
			await waitForNetwork(page, OTHER_NETWORK)
			await sendTransfer(context, page, context.otherChain)
		},
	},
	{ id: 'reject-signature-in-interceptor', run: async (context) => await rejectRequestInInterceptor(context, signatureRequest) },
	{ id: 'reject-signature-in-wallet', run: async (context) => await rejectRequestInWallet(context, signatureRequest) },
	{ id: 'reject-transaction-in-interceptor', run: async (context) => await rejectRequestInInterceptor(context, transactionRequest) },
	{ id: 'reject-transaction-in-wallet', run: async (context) => await rejectRequestInWallet(context, transactionRequest) },
	{
		id: 'reload-while-connected',
		run: async (context) => {
			const page = await openConnectedWebsite(context)
			for (let reload = 0; reload < CONNECTED_RELOADS; reload++) {
				await page.reload()
				await waitForInterceptorProvider(page)
				assert.deepEqual(await readAccounts(page), [TEST_ACCOUNT], `The website is no longer connected after reload ${ reload + 1 }`)
			}
			await signMessage(context, page)
		},
	},
	{
		id: 'sign-typed-data',
		run: async (context) => {
			const { session, wallet } = context
			const page = await openConnectedWebsite(context)
			const types = { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }], Greeting: [{ name: 'text', type: 'string' }] }
			const typedData = { types, primaryType: 'Greeting' as const, domain: { name: 'Real wallet test page', chainId: BigInt(MAIN_NETWORK.chainId) }, message: { text: MESSAGE } }
			const request = await startRequest(page, 'eth_signTypedData_v4', [TEST_ACCOUNT, JSON.stringify({ ...typedData, domain: { ...typedData.domain, chainId: MAIN_NETWORK.chainId } })])
			await approveRequestInInterceptor(session, 'confirmTransaction', request)
			await approveInWallet(session, wallet, 'signature')
			const signature = await requireResult(request)
			assert.ok(typeof signature === 'string' && verifyTyped(signature, typedData, addr.addChecksum(TEST_ACCOUNT)), `The wallet's signature is not the test account's: ${ JSON.stringify(signature) }`)
		},
	},
	{
		id: 'announced-provider',
		run: async (context) => {
			const { session, wallet } = context
			const page = await openConnectedWebsite(context)
			await page.reload()
			await waitForInterceptorProvider(page)
			const readAnnounced = async () => await requireResult(await startRequest(page, 'eth_accounts', [], INTERCEPTOR_ANNOUNCED_AS))
			assert.deepEqual(await readAnnounced(), [TEST_ACCOUNT])
			const request = await startRequest(page, 'personal_sign', [`0x${ Buffer.from(MESSAGE).toString('hex') }`, TEST_ACCOUNT], INTERCEPTOR_ANNOUNCED_AS)
			await approveRequestInInterceptor(session, 'confirmTransaction', request)
			await approveInWallet(session, wallet, 'signature')
			await requireResult(request)
		},
	},
	{
		id: 'revoke-and-reconnect',
		run: async (context) => {
			const { session } = context
			const page = await openConnectedWebsite(context)
			assert.equal(await requireResult(await startRequest(page, 'wallet_revokePermissions', [{ eth_accounts: {} }])), null)
			assert.deepEqual(await readAccounts(page), [])
			const request = await startRequest(page, 'eth_requestAccounts')
			await approveRequestInInterceptor(session, 'interceptorAccess', request)
			assert.deepEqual(await requireResult(request), [TEST_ACCOUNT])
			await signMessage(context, page)
		},
	},
	{
		id: 'two-requests-at-once',
		run: async (context) => {
			const { session, wallet, chain } = context
			const page = await openConnectedWebsite(context)
			const recipientBalance = await chain.getBalance(RECIPIENT)
			const requests = [await requestTransfer(page), await requestTransfer(page)]
			for (const _request of requests) {
				await approveInInterceptor(session, 'confirmTransaction')
				await approveInWallet(session, wallet, 'transaction')
			}
			for (const request of requests) await chain.waitForReceipt(await requireResult(request))
			assert.equal(await chain.getBalance(RECIPIENT) - recipientBalance, TRANSFER_AMOUNT * 2n)
		},
	},
	{
		id: 'connect-wallet-after-simulation-access',
		run: async (context) => {
			const { session, openNewWebsite } = context
			const page = await openNewWebsite()
			await waitForInterceptorProvider(page)
			await setSimulationMode(session, true)
			try {
				await page.activate()
				const simulatedConnection = await startRequest(page, 'eth_requestAccounts')
				await approveInInterceptor(session, 'interceptorAccess')
				await requireResult(simulatedConnection)
			} finally { await setSimulationMode(session, false) }
			// The website asks as soon as it loads, while the Interceptor is still finding out which accounts the wallet shares.
			await page.reload()
			await waitForInterceptorProvider(page)
			await connect(context, page)
		},
	},
]
