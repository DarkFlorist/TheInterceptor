import { ImportSimulationStack as SharedImportSimulationStack } from '../../app/ts/types/simulationStackRequests.js'
import { ImportSimulationStack, PopupMessage } from '../../app/ts/types/interceptor-messages.js'
import { ImportSimulationStackReply, PopupMessageReplyRequests } from '../../app/ts/types/interceptor-reply-messages.js'
import { GnosisSafeStackTransaction, GnosisSafeStackExport, GnosisSafeTransactionStacks } from '../../app/ts/types/gnosisSafeTypes.js'
import { identifyAddressWith } from '../../app/ts/background/metadataUtils.js'
import * as assert from 'assert'
import { afterEach, describe, test } from 'bun:test'
import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'

afterEach(waitForBackgroundTasks)
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { signal } from '@preact/signals'
import { installDomMock } from './domMock.js'
import { InterceptorSimulationExport, InterceptorTransactionStack } from '../../app/ts/types/visualizer-types.js'
import { NEW_BLOCK_ABORT } from '../../app/ts/utils/constants.js'
import { alwaysLive } from '../../app/ts/simulation/services/clientLiveness.js'
import { createGnosisSafeTx } from '../../app/ts/gnosisSafe/gnosisSafeCore.js'
import { getGnosisSafeTxHash } from '../../app/ts/utils/eip712.js'

const storageState: Record<string, unknown> = {}
let runtimeSendMessage = async (_message: unknown) => undefined
let localSetBehavior = async (items: Record<string, unknown>) => {
	Object.assign(storageState, items)
}

function installBrowser() {
	Object.defineProperty(globalThis, 'browser', {
		value: {
			runtime: {
				lastError: null,
				getManifest: () => ({ manifest_version: 3 }),
				sendMessage: async (message: unknown) => await runtimeSendMessage(message),
				onMessage: { addListener: () => undefined, removeListener: () => undefined },
				onConnect: { addListener: () => undefined, removeListener: () => undefined },
			},
			storage: {
				local: {
					async get(keys?: string | string[] | Record<string, unknown> | null) {
						if (keys === undefined || keys === null) return { ...storageState }
						if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => key in storageState).map((key) => [key, storageState[key]]))
						if (typeof keys === 'string') return keys in storageState ? { [keys]: storageState[keys] } : {}
						return Object.fromEntries(Object.entries(keys).map(([key, defaultValue]) => [key, key in storageState ? storageState[key] : defaultValue]))
					},
					async set(items: Record<string, unknown>) {
						await localSetBehavior(items)
					},
					async remove(keys: string | string[]) {
						for (const key of Array.isArray(keys) ? keys : [keys]) delete storageState[key]
					},
				},
			},
			tabs: {
				async query() { return [] },
				async get() { return undefined },
				async update() { return undefined },
				onUpdated: { addListener: () => undefined, removeListener: () => undefined },
				onRemoved: { addListener: () => undefined, removeListener: () => undefined },
			},
			windows: {
				async get() { return undefined },
				async update() { return undefined },
			},
			action: {
				async setIcon() { return undefined },
				async setTitle() { return undefined },
				async setBadgeText() { return undefined },
				async setBadgeBackgroundColor() { return undefined },
			},
			browserAction: {
				async setIcon() { return undefined },
				async setTitle() { return undefined },
				async setBadgeText() { return undefined },
				async setBadgeBackgroundColor() { return undefined },
			},
		},
		configurable: true,
		writable: true,
	})
	Object.defineProperty(globalThis, 'chrome', { value: { runtime: { id: 'test-extension' } }, configurable: true, writable: true })
	Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true })
}

installBrowser()

async function loadModules() {
	return {
		...await import('../../app/ts/background/popupMessageHandlers.js'),
		...await import('../../app/ts/components/pages/ImportSimulationStack.js'),
		...await import('../../app/ts/background/windows/personalSign.js'),
		...await import('../../app/ts/simulation/services/EthereumClientService.js'),
	}
}

const modulesPromise = loadModules()

const exportPayload = {
	name: 'Interceptor Simulation Export' as const,
	version: '1.0.0' as const,
	eth_simulateV1: {
		method: 'eth_simulateV1' as const,
		params: [{
			blockStateCalls: [],
			traceTransfers: true,
			validation: true,
		}, 'latest' as const],
	},
	interceptorSimulateStack: {
		operations: [{
			type: 'TimeManipulation' as const,
			blockTimeManipulation: { type: 'AddToTimestamp' as const, deltaToAdd: 3n, deltaUnit: 'Seconds' as const },
		}],
	},
}

const exportString = JSON.stringify(InterceptorSimulationExport.serialize(exportPayload))
// A client still installed, so the refresh after import reaches the provider and stops at its expected failure.
const expectedInfrastructureEthereum = {
	isCurrent: alwaysLive.isCurrent,
	getInstalledServices: alwaysLive.installedServices,
	getBlock: async () => { throw NEW_BLOCK_ABORT },
}

const create7702ExportPayload = () => ({
	name: 'Interceptor Simulation Export' as const,
	version: '1.0.0' as const,
	eth_simulateV1: {
		method: 'eth_simulateV1' as const,
		params: [{
			blockStateCalls: [],
			traceTransfers: true,
			validation: true,
		}, 'latest' as const],
	},
	interceptorSimulateStack: {
		operations: [{
			type: 'Transaction' as const,
			preSimulationTransaction: {
				signedTransaction: {
					type: '7702' as const,
					from: 0x1111111111111111111111111111111111111111n,
					nonce: 7n,
					maxFeePerGas: 2n,
					maxPriorityFeePerGas: 1n,
					gas: 50_000n,
					to: 0x2222222222222222222222222222222222222222n,
					value: 0n,
					input: new Uint8Array(),
					chainId: 1n,
					hash: 0xabcden,
					r: 3n,
					s: 4n,
					yParity: 'odd' as const,
					authorizationList: [{
						chainId: 1n,
						address: 0x3333333333333333333333333333333333333333n,
						nonce: 5n,
						authority: 0x4444444444444444444444444444444444444444n,
						r: 6n,
						s: 7n,
						yParity: 'even' as const,
					}],
				},
				website: { websiteOrigin: 'https://example.com', icon: undefined, title: 'Example' },
				created: new Date('2024-01-01T00:00:00.000Z'),
				originalRequestParameters: {
					method: 'eth_sendTransaction' as const,
					params: [{
						type: '7702' as const,
						from: 0x1111111111111111111111111111111111111111n,
						to: 0x2222222222222222222222222222222222222222n,
						value: 0n,
						gas: 50_000n,
						maxFeePerGas: 2n,
						maxPriorityFeePerGas: 1n,
						input: new Uint8Array(),
						authorizationList: [{
							chainId: 1n,
							address: 0x3333333333333333333333333333333333333333n,
							nonce: 5n,
							r: 6n,
							s: 7n,
							yParity: 'even' as const,
						}],
					}],
				},
				transactionIdentifier: 77n,
			},
		}],
	},
})

function createGnosisSafeSimulationExportPayload() {
	const payload = create7702ExportPayload()
	const operation = payload.interceptorSimulateStack.operations[0]
	if (operation === undefined) throw new Error('Expected transaction fixture')
	const safeTx = createGnosisSafeTx(1n, 0x5555555555555555555555555555555555555555n, {
		to: 0x2222222222222222222222222222222222222222n,
		value: 0n,
		input: new Uint8Array(),
	}, 0n)
	return {
		...payload,
		interceptorSimulateStack: {
			operations: [{
				...operation,
				preSimulationTransaction: {
					...operation.preSimulationTransaction,
					safeTransaction: {
						safeTx,
						safeTxHash: BigInt(getGnosisSafeTxHash(safeTx)),
						created: new Date('2024-01-01T00:00:00.000Z'),
						websiteOrigin: 'https://example.com',
						transactionIdentifier: 78n,
						signatures: [],
					},
				},
			}],
		},
	}
}

// vitalik.eth is in the default address book, so visualizing a message signed by it needs no RPC.
const VITALIK_ADDRESS = 0xd8da6bf26964af9d7eed9e03e53415d37aa96045n
const SIWE_FOR_EXAMPLE_COM = [
	'example.com wants you to sign in with your Ethereum account:',
	'0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
	'',
	'',
	'URI: https://example.com/login',
	'Version: 1',
	'Chain ID: 1',
	'Nonce: 32891756',
	'Issued At: 2021-09-30T16:25:24Z',
].join('\n')

// A simulated personal_sign of the example.com sign-in message as a stack operation, claiming `requestOrigin` as the origin that requested it.
function createSiweMessageOperation(messageIdentifier: bigint, requestOrigin: string) {
	const message = `0x${ Buffer.from(SIWE_FOR_EXAMPLE_COM).toString('hex') }`
	const params = [message, VITALIK_ADDRESS] as const
	return {
		type: 'Message' as const,
		signedMessageTransaction: {
			website: { websiteOrigin: 'example.com', icon: undefined, title: 'Example' },
			requestOrigin,
			created: new Date('2024-01-01T00:00:00.000Z'),
			fakeSignedFor: VITALIK_ADDRESS,
			activeAddress: VITALIK_ADDRESS,
			originalRequestParameters: { method: 'personal_sign' as const, params },
			request: {
				method: 'personal_sign' as const,
				// The intercepted request keeps the wire form the page sent.
				params: [message, `0x${ VITALIK_ADDRESS.toString(16) }`],
				interceptorRequest: true as const,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 1, requestSocket: { tabId: 1, connectionName: 0n } },
			},
			simulationMode: true,
			messageIdentifier,
		},
	}
}

function resetEnvironment() {
	for (const key of Object.keys(storageState)) delete storageState[key]
	runtimeSendMessage = async () => undefined
	localSetBehavior = async (items: Record<string, unknown>) => {
		Object.assign(storageState, items)
	}
	Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true })
}

type TestDomNode = {
	readonly tagName?: string
	readonly childNodes?: readonly TestDomNode[]
	readonly textContent?: string | null
	readonly l?: Record<string, (event: unknown) => unknown>
	readonly attributes?: Record<string, string | undefined>
	disabled?: boolean
}

function collectElements(node: TestDomNode | null | undefined, tagName: string, results: TestDomNode[] = []) {
	if (node?.tagName === tagName.toUpperCase()) results.push(node)
	for (const child of node?.childNodes ?? []) collectElements(child, tagName, results)
	return results
}

async function clickElement(element: { l?: Record<string, (event: unknown) => unknown> }) {
	const clickHandler = element.l === undefined ? undefined : Object.entries(element.l).find(([key]) => key.startsWith('Click'))?.[1]
	if (clickHandler === undefined) throw new Error('Expected click handler')
	await clickHandler({ currentTarget: element })
}

function isDisabled(element: TestDomNode | undefined) {
	if (element === undefined) return false
	return 'disabled' in element || element.attributes?.disabled !== undefined
}

function createDeferred<T>() {
	let resolvePromise: (value: T | PromiseLike<T>) => void = () => undefined
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve
	})
	return { promise, resolve: resolvePromise }
}

async function settleAsyncUpdates() {
	await Promise.resolve()
	await Promise.resolve()
	await new Promise((resolve) => setTimeout(resolve, 0))
	await Promise.resolve()
}

describe('import simulation stack', () => {
	test('import replies distinguish pending consent from terminal success and failure', () => {
		const pending = ImportSimulationStackReply.parse({ type: 'ImportSimulationStackReply', state: 'review-required', message: 'Review required', review: { token: 'test-review', stacks: [] } })
		assert.equal(pending.state, 'review-required')
		assert.equal('ok' in pending, false)
		assert.equal(ImportSimulationStackReply.safeParse({ type: 'ImportSimulationStackReply', ok: false, message: 'Ambiguous old response' }).success, false)
		assert.equal(ImportSimulationStackReply.safeParse({ type: 'ImportSimulationStackReply', state: 'review-required', message: 'Missing review data' }).success, false)
	})

	test('public message protocols share one import request schema and retain review tokens', () => {
		assert.equal(ImportSimulationStack, SharedImportSimulationStack)
		for (const reviewToken of [undefined, 'review-confirmation']) {
			const request = ImportSimulationStack.serialize({ method: 'popup_importSimulationStack', data: exportPayload, reviewToken })
			for (const schema of [PopupMessage, PopupMessageReplyRequests]) {
				const parsed = schema.parse(request)
				if (parsed.method !== 'popup_importSimulationStack') throw new Error('Unexpected import request method')
				assert.equal(parsed.reviewToken, reviewToken)
			}
		}
	})

	test('review-required state outcomes do not write transaction storage', async () => {
		resetEnvironment()
		const { updateTransactionStateWithResult } = await import('../../app/ts/background/requestStateStorage.js')
		let transactionWrites = 0
		localSetBehavior = async (items: Record<string, unknown>) => {
			if ('interceptorTransactionStack' in items || 'safeTransactionStacks' in items) transactionWrites += 1
			Object.assign(storageState, items)
		}
		const result = await updateTransactionStateWithResult(() => ({ commit: false, result: 'review-required' }))
		assert.equal(result, 'review-required')
		assert.equal(transactionWrites, 0)
		assert.equal('interceptorTransactionStack' in storageState, false)
		assert.equal('safeTransactionStacks' in storageState, false)
	})

	test('returns a typed failure reply when stack persistence fails', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		localSetBehavior = async (items: Record<string, unknown>) => {
			if ('interceptorTransactionStack' in items) throw new Error('Resource::kQuotaBytes quota exceeded')
			Object.assign(storageState, items)
		}

		const reply = await modules.importSimulationStack({} as never, {} as never, { method: 'popup_importSimulationStack', data: exportPayload })

		assert.equal(reply.type, 'ImportSimulationStackReply')
		assert.equal(reply.state, 'error')
		assert.match(reply.message, /quota/i)
		assert.match(reply.message, /simulation stack/i)
	})

	test('rejects Gnosis Safe operations that must use synchronized Gnosis Safe stack import', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const parsedExport = InterceptorSimulationExport.parse(
			InterceptorSimulationExport.serialize(createGnosisSafeSimulationExportPayload())
		)

		const reply = await modules.importSimulationStack({} as never, {} as never, { method: 'popup_importSimulationStack', data: parsedExport })

		assert.equal(reply.type, 'ImportSimulationStackReply')
		assert.equal(reply.state, 'error')
		assert.match(reply.message, /Paste the full simulation stack export/u)
		assert.equal('interceptorTransactionStack' in storageState, false)
		assert.equal('safeTransactionStacks' in storageState, false)
	})

	test('exports synchronized Gnosis Safe proposals with their companion stack', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const safeExport = createGnosisSafeSimulationExportPayload()
		storageState.interceptorTransactionStack = InterceptorTransactionStack.serialize(safeExport.interceptorSimulateStack)
		storageState.simulationMode = true
		const proposal = safeExport.interceptorSimulateStack.operations[0]?.preSimulationTransaction.safeTransaction
		if (proposal === undefined) throw new Error('Missing SAFE fixture')
		storageState.safeTransactionStacks = [{ chainId: '0x1', safeAddress: '0x5555555555555555555555555555555555555555', safeVersion: '1.3.0', baseNonce: '0x0', threshold: '0x1', transactions: [GnosisSafeStackTransaction.serialize(proposal)] }]
		const selected = GnosisSafeTransactionStacks.parse(storageState.safeTransactionStacks)[0]
		if (selected === undefined) throw new Error('Missing selected SAFE fixture')
		const otherChainTx = createGnosisSafeTx(2n, selected.safeAddress, { to: 2n, value: 0n, input: new Uint8Array() }, 0n)
		storageState.safeTransactionStacks = GnosisSafeTransactionStacks.serialize([
			selected,
			{ ...selected, transactions: [] },
			{ ...selected, chainId: 2n, transactions: [{ ...proposal, safeTx: otherChainTx, safeTxHash: BigInt(getGnosisSafeTxHash(otherChainTx)) }] },
		])
		let exportedSimulationInput: unknown
		const ethereum = {
			getChainId() { return 1n },
			async getBlockNumber() { return 1n },
			async ethSimulateV1Input(simulationInput: unknown) {
				exportedSimulationInput = simulationInput
				return { method: 'eth_simulateV1' as const, params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest' as const] }
			},
		}

		const reply = await modules.requestInterceptorSimulationInput(ethereum as never)

		assert.equal(reply.ok, true)
		if (!reply.ok) throw new Error(reply.message)
		const exported = InterceptorSimulationExport.parse(JSON.parse(reply.ethSimulateV1InputString))
		assert.equal(exported.interceptorSimulateStack.operations.length, 1)
		assert.equal(exported.safeTransactionStacks?.[0]?.transactions[0]?.safeTxHash, proposal.safeTxHash)
		assert.deepEqual(exportedSimulationInput, [])
		const safeOnly = await modules.requestGnosisSafeStackExport(ethereum as never)
		assert.equal(safeOnly.ok, true)
		if (!safeOnly.ok) throw new Error(safeOnly.message)
		assert.deepEqual(GnosisSafeStackExport.parse(JSON.parse(safeOnly.safeStackJson)).stacks, exported.safeTransactionStacks)
		assert.equal(exported.safeTransactionStacks?.length, 1)
	})

	test('both export formats return structured selection errors without RPC work', async () => {
		const modules = await modulesPromise
		const payload = createGnosisSafeSimulationExportPayload()
		const proposal = payload.interceptorSimulateStack.operations[0]?.preSimulationTransaction.safeTransaction
		if (proposal === undefined) throw new Error('Missing SAFE fixture')
		const selected = { chainId: 1n, safeAddress: proposal.safeTx.domain.verifyingContract, safeVersion: '1.3.0', baseNonce: 0n, threshold: 1n, transactions: [proposal] }
		const oversized = { ...selected, transactions: Array.from({ length: 257 }, (_, index) => {
			const safeTx = createGnosisSafeTx(1n, selected.safeAddress, { to: 2n, value: 0n, input: new Uint8Array() }, BigInt(index))
			return { ...proposal, safeTx, safeTxHash: BigInt(getGnosisSafeTxHash(safeTx)), transactionIdentifier: BigInt(index + 1) }
		}) }
		for (const { stacks, expected } of [{ stacks: [selected, selected], expected: /duplicate entries/u }, { stacks: [oversized], expected: /sharing exceeds count limits.*256 proposals/u }]) {
			resetEnvironment()
			storageState.safeTransactionStacks = GnosisSafeTransactionStacks.serialize(stacks)
			let rpcCalled = false
			const ethereum = { getChainId() { return 1n }, async getBlockNumber() { rpcCalled = true; throw new Error('Export rejection must precede RPC work') } }
			const whole = await modules.requestInterceptorSimulationInput(ethereum as never)
			const safeOnly = await modules.requestGnosisSafeStackExport(ethereum as never)
			assert.equal(whole.ok, false)
			assert.equal(safeOnly.ok, false)
			if (whole.ok || safeOnly.ok) throw new Error('Expected structured export rejections')
			assert.match(whole.message, expected)
			assert.equal(safeOnly.message, whole.message)
			assert.equal(whole.method, 'popup_requestInterceptorSimulationInput')
			assert.equal(rpcCalled, false)
		}
	})

	test('drops the request origin an imported message claims, so an imported sign-in message is still quarantined', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		// A message requested through this extension keeps the origin it recorded.
		storageState.interceptorTransactionStack = InterceptorTransactionStack.serialize({ operations: [createSiweMessageOperation(1n, 'https://example.com')] })
		// A crafted export claims the exact origin the sign-in message names, which would otherwise suppress the phishing warning.
		const parsedExport = InterceptorSimulationExport.parse(InterceptorSimulationExport.serialize({
			...exportPayload,
			interceptorSimulateStack: { operations: [createSiweMessageOperation(2n, 'https://example.com')] },
		}))

		const reply = await modules.importSimulationStack(expectedInfrastructureEthereum as never, {} as never, { method: 'popup_importSimulationStack', data: parsedExport })

		assert.equal(reply.state, 'committed')
		const [observedOperation, importedOperation] = InterceptorTransactionStack.parse(storageState.interceptorTransactionStack).operations
		if (observedOperation?.type !== 'Message' || importedOperation?.type !== 'Message') throw new Error('Expected the observed and the imported message operations')
		assert.equal(observedOperation.signedMessageTransaction.requestOrigin, 'https://example.com')
		assert.equal('requestOrigin' in importedOperation.signedMessageTransaction, false)

		const rpcEntry = { name: 'Ethereum Mainnet', chainId: 1n, httpsRpc: 'https://rpc.example.invalid', currencyName: 'Ether', currencyTicker: 'ETH', currencyLogoUri: undefined, primary: true, minimized: false }
		const ethereum = new modules.EthereumClientService({ rpcUrl: rpcEntry.httpsRpc, clearCache: () => undefined, jsonRpcRequest: async () => { throw new Error('RPC should not be called') } }, async () => undefined, async () => undefined, rpcEntry)
		const visualized = await modules.craftPersonalSignPopupMessage(identifyAddressWith(ethereum, undefined), importedOperation.signedMessageTransaction, rpcEntry)
		assert.equal(visualized.type, 'SignInWithEthereum')
		assert.equal(visualized.quarantine, true)
		assert.deepEqual(visualized.quarantineReasons, ['This sign-in message is for https://example.com, but the Interceptor did not record the full origin of the website that requested it, so it cannot check that they match.'])
	})

	test('round-trips the declared signer and checks message ownership independently of the importing active account', async () => {
		const modules = await modulesPromise
		for (const signer of [VITALIK_ADDRESS, 0x2222222222222222222222222222222222222222n]) {
			resetEnvironment()
			storageState.independentActiveSimulationAddress = '0x3333333333333333333333333333333333333333'
			const message = createSiweMessageOperation(3n, 'https://example.com')
			const declaredMessage = { ...message.signedMessageTransaction, activeAddress: signer, fakeSignedFor: signer, originalRequestParameters: { ...message.signedMessageTransaction.originalRequestParameters, params: [message.signedMessageTransaction.originalRequestParameters.params[0], signer] } }
			const parsedExport = InterceptorSimulationExport.parse(InterceptorSimulationExport.serialize({
				...exportPayload,
				interceptorSimulateStack: { operations: [{ ...message, signedMessageTransaction: declaredMessage }] },
			}))
			const reply = await modules.importSimulationStack(expectedInfrastructureEthereum as never, {} as never, { method: 'popup_importSimulationStack', data: parsedExport })
			assert.equal(reply.state, 'committed')
			const [operation] = InterceptorTransactionStack.parse(storageState.interceptorTransactionStack).operations
			if (operation?.type !== 'Message') throw new Error('Expected imported message')
			assert.equal(operation.signedMessageTransaction.fakeSignedFor, signer)
			assert.equal(operation.signedMessageTransaction.activeAddress, declaredMessage.activeAddress)
			const rpcEntry = { name: 'Ethereum Mainnet', chainId: 1n, httpsRpc: 'https://rpc.example.invalid', currencyName: 'Ether', currencyTicker: 'ETH', currencyLogoUri: undefined, primary: true, minimized: false }
			const ethereum = new modules.EthereumClientService({ rpcUrl: rpcEntry.httpsRpc, clearCache: () => undefined, jsonRpcRequest: async (request) => {
				if (request.method === 'eth_getCode') return '0x'
				throw new Error(`Unexpected RPC: ${ request.method }`)
			} }, async () => undefined, async () => undefined, rpcEntry)
			const visualized = await modules.craftPersonalSignPopupMessage(identifyAddressWith(ethereum, undefined), operation.signedMessageTransaction, rpcEntry)
			assert.equal(visualized.quarantineReasons.some((reason) => reason.includes('account named in the message')), signer !== VITALIK_ADDRESS)
			assert.equal(visualized.quarantineReasons.some((reason) => reason.includes('signature was imported')), false)
			const plainMessage = await modules.craftPersonalSignPopupMessage(identifyAddressWith(ethereum, undefined), {
				...operation.signedMessageTransaction,
				// A Safe's declared account can differ from the owner used to fake its signature.
				fakeSignedFor: VITALIK_ADDRESS,
				originalRequestParameters: { method: 'personal_sign', params: ['0x6869', signer] },
			}, rpcEntry)
			assert.equal(plainMessage.quarantine, false)
			assert.deepEqual(plainMessage.quarantineReasons, [])
		}
	})

	test('preserves EIP-7702 authorization signatures when importing an exported stack', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const serializedExport = InterceptorSimulationExport.serialize(create7702ExportPayload())
		const parsedExport = InterceptorSimulationExport.parse(serializedExport)

		const reply = await modules.importSimulationStack(expectedInfrastructureEthereum as never, {} as never, { method: 'popup_importSimulationStack', data: parsedExport })

		assert.equal(reply.type, 'ImportSimulationStackReply')
		assert.equal(reply.state, 'committed')
		const storedStack = InterceptorTransactionStack.parse(storageState.interceptorTransactionStack)
		const [operation] = storedStack.operations
		if (operation === undefined || operation.type !== 'Transaction') throw new Error('Expected imported transaction operation')
		assert.notEqual(operation.preSimulationTransaction.transactionIdentifier, 77n)
		const transaction = operation.preSimulationTransaction.signedTransaction
		assert.equal(transaction.from, 0x1111111111111111111111111111111111111111n)
		assert.equal(transaction.type, '7702')
		if (transaction.type !== '7702') throw new Error('Expected imported type-7702 transaction')
		const [authorization] = transaction.authorizationList
		if (authorization === undefined) throw new Error('Expected imported authorization')
		assert.equal(authorization.authority, 0x4444444444444444444444444444444444444444n)
		assert.equal(authorization.yParity, 'even')
		assert.equal(authorization.r, 6n)
		assert.equal(authorization.s, 7n)
	})

	test('requires explicit acknowledgment of the validated SAFE import review and resets it when the input changes', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const dom = installDomMock()
		const payload = createGnosisSafeSimulationExportPayload()
		const proposal = payload.interceptorSimulateStack.operations[0]?.preSimulationTransaction.safeTransaction
		if (proposal === undefined) throw new Error('Missing review fixture')
		const input = signal(JSON.stringify(InterceptorSimulationExport.serialize(payload)))
		const requests: ImportSimulationStack[] = []
		let closed = 0
		runtimeSendMessage = async (message) => {
			const parsed = ImportSimulationStack.safeParse(message)
			if (!parsed.success) return undefined
			requests.push(parsed.value)
			if (parsed.value.reviewToken !== undefined) return { type: 'ImportSimulationStackReply', state: 'committed' }
			return ImportSimulationStackReply.serialize({ type: 'ImportSimulationStackReply', state: 'review-required', message: 'Review required', review: { token: 'background-review-token', stacks: [{ chainId: 1n, safeAddress: proposal.safeTx.domain.verifyingContract, safeVersion: '1.4.1', baseNonce: 0n, threshold: 2n, transactions: [proposal] }] } })
		}
		try {
			await act(() => { render(h(modules.ImportSimulationStack, { close: () => { closed += 1 }, simulationInput: input }), dom.document.body) })
			const importButton = collectElements(dom.document.body, 'button').find((button) => button.textContent === 'Import')
			assert.ok(importButton)
			await act(async () => { await clickElement(importButton); await settleAsyncUpdates() })
			assert.equal(closed, 0)
			assert.equal(requests.length, 1)
			assert.equal(requests[0]?.reviewToken, undefined)
			assert.match(dom.document.body.textContent, /Importing does not sign or execute/u)
			assert.match(dom.document.body.textContent, /0 \/ 2 signatures/u)
			assert.equal(collectElements(dom.document.body, 'textarea').length, 0)
			assert.ok(collectElements(dom.document.body, 'summary').some(node => node.textContent?.startsWith('Transaction data')))
			const confirm = collectElements(dom.document.body, 'button').find((button) => button.textContent === 'Add to stack')
			assert.ok(confirm)
			assert.equal(isDisabled(confirm), true)
			const checkbox = collectElements(dom.document.body, 'input')[0]
			const change = Object.entries(checkbox?.l ?? {}).find(([key]) => key.startsWith('Change'))?.[1]
			if (change === undefined) throw new Error('Missing review acknowledgment')
			await act(async () => { await change({ currentTarget: { checked: true } }) })
			assert.equal(isDisabled(confirm), false)
			const edit = collectElements(dom.document.body, 'button').find(button => button.textContent === 'Edit input')
			if (edit === undefined) throw new Error('Missing edit input action')
			await act(async () => { await clickElement(edit) })
			assert.equal(collectElements(dom.document.body, 'textarea').length, 1)
			await act(() => { input.value = exportString })
			assert.equal(dom.document.body.textContent.includes('Add to stack'), false)
			// Editing the stack discards consent, including when returning to the original input.
			await act(() => { input.value = JSON.stringify(InterceptorSimulationExport.serialize(payload)) })
			const importAgain = collectElements(dom.document.body, 'button').find((button) => button.textContent === 'Import')
			assert.ok(importAgain)
			await act(async () => { await clickElement(importAgain); await settleAsyncUpdates() })
			const confirmed = collectElements(dom.document.body, 'button').find((button) => button.textContent === 'Add to stack')
			assert.ok(confirmed)
			assert.equal(isDisabled(confirmed), true)
			const renewedCheckbox = collectElements(dom.document.body, 'input')[0]
			const renewChange = Object.entries(renewedCheckbox?.l ?? {}).find(([key]) => key.startsWith('Change'))?.[1]
			if (renewChange === undefined) throw new Error('Missing renewed acknowledgment')
			await act(async () => { await renewChange({ currentTarget: { checked: true } }) })
			await act(async () => { await clickElement(confirmed); await settleAsyncUpdates() })
			assert.equal(requests[1]?.reviewToken, undefined)
			assert.equal(requests[2]?.reviewToken, 'background-review-token')
			assert.equal(closed, 1)
		} finally { dom.restore() }
	})

	test('keeps the modal open and shows the returned import error', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const dom = installDomMock()
		let closeCount = 0
		runtimeSendMessage = async () => ({ type: 'ImportSimulationStackReply', state: 'error', message: 'Quota exceeded while saving the imported stack.' })

		await act(() => {
			render(h(modules.ImportSimulationStack, {
				close: () => { closeCount += 1 },
				simulationInput: signal(exportString),
			}), dom.document.body)
		})

		const buttons = collectElements(dom.document.body, 'button')
		const importButton = buttons.find((button) => button.textContent?.includes('Import'))
		assert.ok(importButton)

		await act(async () => {
			await clickElement(importButton)
			await settleAsyncUpdates()
		})

		assert.equal(closeCount, 0)
		assert.match(dom.document.body.textContent, /Quota exceeded while saving the imported stack\./)
		dom.restore()
	})

	test('shows import progress and disables modal controls while waiting for the reply', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const dom = installDomMock()
		const deferredReply = createDeferred<unknown>()
		let closeCount = 0
		runtimeSendMessage = async () => deferredReply.promise

		await act(() => {
			render(h(modules.ImportSimulationStack, {
				close: () => { closeCount += 1 },
				simulationInput: signal(exportString),
			}), dom.document.body)
		})

		const buttons = collectElements(dom.document.body, 'button')
		const closeButton = buttons.find((button) => button.textContent?.includes('Import') !== true)
		const importButton = buttons.find((button) => button.textContent?.includes('Import'))
		const textareas = collectElements(dom.document.body, 'textarea')
		const textarea = textareas[0]
		assert.ok(importButton)
		assert.ok(closeButton)
		assert.ok(textarea)

		await act(async () => {
			await clickElement(importButton)
			await settleAsyncUpdates()
		})

		assert.match(importButton.textContent ?? '', /Importing\.\.\./)
		assert.equal(isDisabled(importButton), true)
		assert.equal(isDisabled(closeButton), true)
		assert.equal(isDisabled(textarea), true)
		assert.equal(closeCount, 0)

		await act(async () => {
			deferredReply.resolve({ type: 'ImportSimulationStackReply', state: 'committed' })
			await deferredReply.promise
			await settleAsyncUpdates()
		})

		assert.equal(closeCount, 1)
		dom.restore()
	})

	test('shows a missing-reply import error', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const dom = installDomMock()
		runtimeSendMessage = async () => undefined

		await act(() => {
			render(h(modules.ImportSimulationStack, {
				close: () => undefined,
				simulationInput: signal(exportString),
			}), dom.document.body)
		})

		const buttons = collectElements(dom.document.body, 'button')
		const importButton = buttons.find((button) => button.textContent?.includes('Import'))
		assert.ok(importButton)

		await act(async () => {
			await clickElement(importButton)
			await settleAsyncUpdates()
		})

		assert.match(dom.document.body.textContent, /Importing the simulation stack failed because the background page did not return a reply\./)
		dom.restore()
	})

	test('closes the modal after a successful import reply', async () => {
		const modules = await modulesPromise
		resetEnvironment()
		const dom = installDomMock()
		let closeCount = 0
		runtimeSendMessage = async () => ({ type: 'ImportSimulationStackReply', state: 'committed' })

		await act(() => {
			render(h(modules.ImportSimulationStack, {
				close: () => { closeCount += 1 },
				simulationInput: signal(exportString),
			}), dom.document.body)
		})

		const buttons = collectElements(dom.document.body, 'button')
		const importButton = buttons.find((button) => button.textContent?.includes('Import'))
		assert.ok(importButton)

		await act(async () => {
			await clickElement(importButton)
			await settleAsyncUpdates()
		})

		assert.equal(closeCount, 1)
		dom.restore()
	})
})
