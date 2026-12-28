import * as assert from 'assert'
import { afterEach, describe, spyOn, test } from 'bun:test'
import type { SimulationStateInput } from '../../app/ts/types/visualizer-types.js'
import { MessageToPopup } from '../../app/ts/types/interceptor-messages.js'
import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'
import { withSilencedConsole } from './consoleSilence.js'
import { createDeferredValue, createTestSimulationServicesOwner, addressString, confirmedSignerOwnership, createEthereumWithGetBlockCounter, createPort, createGnosisSafeTx, EthereumJsonRpcRequest, installLegacyBackgroundBrowserMock, loadModules, noopPublishRpcConnectionStatus, gnosisSafeTxToTypedDataJson, } from './backgroundEthAccountsTestHarness.js'

// Finish access prompts and refreshes before another test replaces the browser mock.
afterEach(waitForBackgroundTasks)

async function captureConsoleWarnings(run: () => Promise<unknown>) {
	const warnings: unknown[][] = []
	const originalWarn = console.warn
	console.warn = (...args: unknown[]) => { warnings.push(args) }
	try {
		await run()
	} finally {
		console.warn = originalWarn
	}
	return warnings
}

// Logged funtypes failures are nested string arrays; the logged request objects are skipped.
const getLoggedValidationFailures = (warnings: readonly unknown[][]) => JSON.stringify(warnings.flat().filter((value) => Array.isArray(value)))

function installEthSyncingRpcMock(syncingResults: readonly unknown[]) {
	const originalFetch = globalThis.fetch
	const requestedMethods: string[] = []
	const remainingResults = [...syncingResults]
	globalThis.fetch = async (_input, init) => {
		if (typeof init?.body !== 'string') throw new Error('Expected a JSON-RPC request body')
		const request: unknown = JSON.parse(init.body)
		if (typeof request !== 'object' || request === null || !('id' in request) || !('method' in request) || typeof request.method !== 'string') throw new Error('Expected a JSON-RPC request')
		requestedMethods.push(request.method)
		if (request.method !== 'eth_syncing' || remainingResults.length === 0) throw new Error(`Unexpected RPC request: ${ request.method }`)
		return Response.json({ jsonrpc: '2.0', id: request.id, result: remainingResults.shift() })
	}
	return {
		requestedMethods,
		restore: () => { globalThis.fetch = originalFetch },
	}
}

test.each([['chain', 4901], ['endpoint', -32603], ['unavailable', 4900]] as const)('grant admission interrupted by %s sends a retryable provider error', async (change, expectedCode) => {
	installLegacyBackgroundBrowserMock()
	const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, requireSettingsWithReadableNetwork } = await loadModules()
	const { browserStorageLocalSet } = await import('../../app/ts/utils/storageUtils.js')
	const grants = await import('../../app/ts/background/connectionGrant.js')
	const website = { websiteOrigin: 'https://grant-race.example', icon: undefined, title: undefined }
	const account = 1n
	await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account })
	await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])
	const network = (await requireSettingsWithReadableNetwork()).activeRpcNetwork
	const socket = { tabId: 1, connectionName: 0n }
	const { port, messages } = createPort(socket.tabId)
	const connection = { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true }
	const connections = new Map([[socket.tabId, { connections: { [websiteSocketToString(socket)]: connection } }]])
	const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
	const grantWithLiveSettings = grants.grantWithLiveSettings
	const recheck = spyOn(grants, 'grantWithLiveSettings').mockImplementationOnce(async (admitted, grant) => {
		if (change === 'unavailable') await browserStorageLocalSet({ rpcEntries: [] })
		else await browserStorageLocalSet({ activeRpcNetwork: { ...network, ...(change === 'chain' ? { chainId: 42n } : { httpsRpc: 'https://changed.example' }) } })
		return await grantWithLiveSettings(admitted, grant)
	})
	try {
		await handleInterceptedRequest(port, website.websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true, usingInterceptorWithoutSigner: true,
			uniqueRequestIdentifier: { requestId: 991, requestSocket: socket }, method: 'eth_accounts', params: undefined,
		}, connections, noopPublishRpcConnectionStatus)
		assert.equal(messages.find(message => message.requestId === 991)?.error?.code, expectedCode)
		assert.equal(connection.approved, false)
	} finally { recheck.mockRestore() }
})

describe('background eth_accounts', () => {
	test('resolves an access prompt with the services installed after it opened', async () => {
		installLegacyBackgroundBrowserMock()
		const { requestAccessFromUser, resolveInterceptorAccess, getPendingAccessRequests, requireSettingsWithReadableNetwork, websiteSocketToString, changeSimulationMode, setUseSignersAddressAsActiveAddress } = await loadModules()
		const { getActiveAddressEntryForChain } = await import('../../app/ts/background/metadataUtils.js')
		const website = { websiteOrigin: 'https://access-reset.example', icon: undefined, title: undefined }
		const account = 1n
		await setUseSignersAddressAsActiveAddress(false)
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account })
		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(1)
		const connections = new Map([[1, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const original = createEthereumWithGetBlockCounter({ count: 0 })
		const installed = createEthereumWithGetBlockCounter({ count: 0 }, { rpcNetwork: { ...original.ethereum.getRpcEntry(), httpsRpc: 'https://installed.example' } })
		let oldReads = 0
		let newReads = 0
		original.ethereum.getChainId = () => { oldReads++; return 1n }
		installed.ethereum.getChainId = () => { newReads++; return 1n }
		const owner = createTestSimulationServicesOwner(original, () => installed)
		const address = await getActiveAddressEntryForChain(account, 1n)
		await requestAccessFromUser(owner, connections, socket, website, {
			interceptorRequest: true, usingInterceptorWithoutSigner: true,
			uniqueRequestIdentifier: { requestId: 992, requestSocket: socket }, method: 'eth_chainId', params: [],
		}, address, await requireSettingsWithReadableNetwork(), address, noopPublishRpcConnectionStatus)
		const pending = (await getPendingAccessRequests())[0]
		assert.ok(pending !== undefined)
		await owner.update(async ({ ensureNetwork }) => ensureNetwork(installed.ethereum.getRpcEntry()))
		await resolveInterceptorAccess(owner, connections, { userReply: 'Approved', requestAccessToAddress: account, originalRequestAccessToAddress: account, accessRequestId: pending.accessRequestId }, noopPublishRpcConnectionStatus)
		assert.equal(oldReads, 0)
		assert.ok(newReads > 0)
		assert.equal(messages.find(message => message.requestId === 992)?.result, '0x1')
		assert.equal((await getPendingAccessRequests()).length, 0)
	})

	test('uses installed services after waiting for website metadata', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress } = await loadModules()
		const websiteOrigin = 'https://queued-rpc.example'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 1n
		await setUseSignersAddressAsActiveAddress(false)
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account })
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])
		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(1)
		const connections = new Map([[1, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const original = createEthereumWithGetBlockCounter({ count: 0 })
		const installed = createEthereumWithGetBlockCounter({ count: 0 }, { rpcNetwork: { ...original.ethereum.getRpcEntry(), httpsRpc: 'https://installed.example' } })
		let originalReads = 0
		let installedReads = 0
		original.ethereum.getChainId = () => { originalReads++; return 1n }
		installed.ethereum.getChainId = () => { installedReads++; return 2n }
		const owner = createTestSimulationServicesOwner(original, () => installed)
		const metadata = createDeferredValue<typeof website>()
		const pending = handleInterceptedRequest(port, websiteOrigin, metadata.promise, owner, socket, {
			interceptorRequest: true, usingInterceptorWithoutSigner: true,
			uniqueRequestIdentifier: { requestId: 991, requestSocket: socket }, method: 'eth_chainId', params: [],
		}, connections, noopPublishRpcConnectionStatus)
		await owner.update(async ({ ensureNetwork }) => ensureNetwork(installed.ethereum.getRpcEntry()))
		metadata.resolve(website)
		await pending
		assert.equal(originalReads, 0)
		assert.ok(installedReads > 0)
		assert.equal(messages.find(message => message.requestId === 991)?.result, '0x2')
	})

	test('handles wallet_getCapabilities locally and protects capabilities for other accounts', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateTabState } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1111111111111111111111111111111111111111n
		const accountString = '0x1111111111111111111111111111111111111111'
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		for (const [requestId, queriedAccount] of [
			[1, accountString],
			[2, '0x2222222222222222222222222222222222222222'],
		] as const) {
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId, requestSocket: socket },
				method: 'wallet_getCapabilities',
				params: [queriedAccount, ['0x1', '0x2105']],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
		}

		assert.deepEqual(messages.find((message) => message.requestId === 1), {
			interceptorApproved: true,
			requestId: 1,
			bridgeRequestSettled: true,
			type: 'result',
			method: 'wallet_getCapabilities',
			result: {},
		})
		assert.deepEqual(messages.find((message) => message.requestId === 2), {
			interceptorApproved: true,
			requestId: 2,
			bridgeRequestSettled: true,
			type: 'result',
			method: 'wallet_getCapabilities',
			error: { code: 4100, message: 'The requested account has not been authorized by the user.' },
		})

		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: account, activeSigningAddress: account })
		await setUseSignersAddressAsActiveAddress(true)
		await updateTabState(socket.tabId, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 3, requestSocket: socket },
			method: 'wallet_getCapabilities',
			params: [accountString, ['0x2105']],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.deepEqual(messages.find((message) => message.requestId === 3), {
			interceptorApproved: true,
			requestId: 3,
			type: 'forwardToSigner',
			replyWithSignersReply: true,
			method: 'wallet_getCapabilities',
			params: [accountString, ['0x2105']],
		})
	})

	test('answers Sealwort Gnosis Safe code and storage inspection without forwarding storage to the signer', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			updateWebsiteAccess,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
		} = await loadModules()
		const websiteOrigin = 'https://darkflorist.github.io'
		const website = { websiteOrigin, icon: undefined, title: 'Sealwort' }
		const safeAddress = 0x1111111111111111111111111111111111111111n
		const safeSignerAddress = 0x2222222222222222222222222222222222222222n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: safeAddress, activeSigningAddress: safeSignerAddress, activeSigningSafeAddress: safeAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Treasury Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [safeSignerAddress],
			safeVersion: '1.4.1',
		}])
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: safeAddress, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [safeSignerAddress],
			activeSigningAddress: safeSignerAddress,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const getBlockCalls = { count: 0 }
		const singletonAddress = 0x41675c099f32341bf84bfc5382af534df5c7461an
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter(getBlockCalls, {
			getCodeResult: new Uint8Array([0x60]),
			getStorageAtResult: singletonAddress,
		})

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_getCode',
			params: [addressString(safeAddress), 'latest'],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(getBlockCalls.count, 0)
		assert.deepEqual(messages.at(-1), {
			interceptorApproved: true,
			requestId: 1,
			bridgeRequestSettled: true,
			type: 'result',
			method: 'eth_getCode',
			result: '0x60',
		})

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 2, requestSocket: socket },
			method: 'eth_getStorageAt',
			params: [addressString(safeAddress), '0x0', 'latest'],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(getBlockCalls.count, 0)
		assert.deepEqual(messages.at(-1), {
			interceptorApproved: true,
			requestId: 2,
			bridgeRequestSettled: true,
			type: 'result',
			method: 'eth_getStorageAt',
			result: `0x${ singletonAddress.toString(16).padStart(64, '0') }`,
		})
	})

	test('asks the inpage bridge to settle forwarded EOA storage reads from the signer reply', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateTabState } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1111111111111111111111111111111111111111n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: account })
		await setUseSignersAddressAsActiveAddress(true)
		await updateTabState(1, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_getStorageAt',
			params: ['0xE592427A0AEce92De3Edee1F18E0157C05861564', '0x0', 'latest'],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.deepEqual(messages.at(-1), {
			interceptorApproved: true,
			requestId: 1,
			type: 'forwardToSigner',
			replyWithSignersReply: true,
			method: 'eth_getStorageAt',
			params: ['0xe592427a0aece92de3edee1f18e0157c05861564', '0x0', 'latest'],
		})
	})

	test('answers eth_syncing from the Interceptor RPC node in simulation and signing modes', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateTabState } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1111111111111111111111111111111111111111n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const syncingProgress = { startingBlock: '0x0', currentBlock: '0x80d5a9', highestBlock: '0x80d5b0', knownStates: '0x2a', pulledStates: '0x29' }
		const rpcMock = installEthSyncingRpcMock([false, syncingProgress, syncingProgress])
		const requestEthSyncing = async (requestId: number) => await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId, requestSocket: socket },
			method: 'eth_syncing',
			params: [],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		try {
			await requestEthSyncing(1)
			await requestEthSyncing(2)
			await changeSimulationMode({ simulationMode: false, activeSimulationAddress: account, activeSigningAddress: account })
			await setUseSignersAddressAsActiveAddress(true)
			await updateTabState(socket.tabId, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))
			await requestEthSyncing(3)
		} finally {
			rpcMock.restore()
		}

		const ethSyncingReply = (requestId: number, result: unknown) => ({ interceptorApproved: true, requestId, bridgeRequestSettled: true, type: 'result', method: 'eth_syncing', result })
		assert.deepEqual(messages.find((message) => message.requestId === 1), ethSyncingReply(1, false))
		assert.deepEqual(messages.find((message) => message.requestId === 2), ethSyncingReply(2, syncingProgress))
		assert.deepEqual(messages.find((message) => message.requestId === 3), ethSyncingReply(3, syncingProgress))
		assert.deepEqual(rpcMock.requestedMethods, ['eth_syncing', 'eth_syncing', 'eth_syncing'])
	})

	test('forwards eth_syncing to the signer on networks without an Interceptor RPC', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateTabState } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1111111111111111111111111111111111111111n
		await changeSimulationMode({
			simulationMode: false,
			rpcNetwork: {
				name: 'Signer only',
				chainId: 1n,
				httpsRpc: undefined,
				currencyName: 'Ether?',
				currencyTicker: 'ETH?',
				primary: false,
				minimized: true,
			},
			activeSimulationAddress: account,
			activeSigningAddress: account,
		})
		await setUseSignersAddressAsActiveAddress(true)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const rpcMock = installEthSyncingRpcMock([])

		try {
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
				method: 'eth_syncing',
				params: [],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
		} finally {
			rpcMock.restore()
		}

		assert.deepEqual(messages.at(-1), {
			interceptorApproved: true,
			requestId: 1,
			type: 'forwardToSigner',
			replyWithSignersReply: true,
			method: 'eth_syncing',
			params: [],
		})
		assert.deepEqual(rpcMock.requestedMethods, [])
	})

	test('preserves transaction-free overlays without running transaction preparation', async () => {
		installLegacyBackgroundBrowserMock()
		const { prepareSimulationInputForRpc } = await import('../../app/ts/background/simulationUpdating.js')
		const address = 0x1111111111111111111111111111111111111111n
		const socket = { tabId: 1, connectionName: 0n }
		const website = { websiteOrigin: 'https://sealwort.example', icon: undefined, title: 'Sealwort' }
		const originalRequestParameters = { method: 'personal_sign' as const, params: ['0x68656c6c6f', address] }
		const simulationInput = [{
			stateOverrides: { [addressString(address)]: { balance: 123n } },
			transactions: [],
			signedMessages: [{
				website,
				created: new Date('2026-08-03T00:00:00.000Z'),
				activeAddress: address,
				fakeSignedFor: address,
				originalRequestParameters,
				request: {
					...originalRequestParameters,
					interceptorRequest: true,
					usingInterceptorWithoutSigner: false,
					uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
				},
				simulationMode: true,
				messageIdentifier: 1n,
			}],
			blockTimeManipulation: { type: 'AddToTimestamp' as const, deltaToAdd: 30n, deltaUnit: 'Seconds' as const },
			simulateWithZeroBaseFee: true,
		}] satisfies SimulationStateInput
		const getBlockCalls = { count: 0 }
		const { ethereum } = createEthereumWithGetBlockCounter(getBlockCalls)

		const prepared = await prepareSimulationInputForRpc(simulationInput, ethereum)

		assert.strictEqual(prepared, simulationInput)
		assert.equal(getBlockCalls.count, 0)
		assert.deepEqual(prepared[0]?.signedMessages, simulationInput[0].signedMessages)
		assert.deepEqual(prepared[0]?.stateOverrides, simulationInput[0].stateOverrides)
		assert.deepEqual(prepared[0]?.blockTimeManipulation, simulationInput[0].blockTimeManipulation)
	})

	test('returns invalid params to the webpage for malformed wallet_watchAsset requests', async () => {
		installLegacyBackgroundBrowserMock()
		const { defaultActiveAddresses, handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: defaultActiveAddresses[0]?.address, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'wallet_watchAsset',
			params: [{ type: 'ERC721', options: { address: '0x1111111111111111111111111111111111111111' } }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.deepEqual(messages.at(-1), {
			interceptorApproved: true,
			requestId: 1,
			bridgeRequestSettled: true,
			type: 'result',
			method: 'wallet_watchAsset',
			error: { code: -32602, message: 'Invalid wallet_watchAsset parameters.' },
		})
	})

	test('returns method-specific parse errors before the Gnosis Safe signing-mode fallback and the Gnosis Safe policy before invalid params errors', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			updateWebsiteAccess,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const safeAddress = 0x1111111111111111111111111111111111111111n
		const safeSignerAddress = 0x2222222222222222222222222222222222222222n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: safeAddress, activeSigningAddress: safeSignerAddress, activeSigningSafeAddress: safeAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Treasury Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [safeSignerAddress],
			safeVersion: '1.4.1',
		}])
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: safeAddress, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [safeSignerAddress],
			activeSigningAddress: safeSignerAddress,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 2, requestSocket: socket },
			method: 'wallet_watchAsset',
			params: [{ type: 'ERC721', options: { address: '0x1111111111111111111111111111111111111111' } }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.deepEqual(messages.at(-1), {
			interceptorApproved: true,
			requestId: 2,
			bridgeRequestSettled: true,
			type: 'result',
			method: 'wallet_watchAsset',
			error: { code: -32602, message: 'Invalid wallet_watchAsset parameters.' },
		})

		// Malformed supported methods, including Safe message signing and transaction methods, get the Safe signing-mode policy reply exactly like unsupported methods, so a page cannot tell them apart.
		for (const [requestId, method, params] of [
			[3, 'eth_getBalance', ['0x1111111111111111111111111111111111111111']],
			[4, 'personal_sign', ['0xdeadbeef', '0x1234']],
			[5, 'eth_sendTransaction', [{ from: '0x1111111111111111111111111111111111111111', to: '0x1234' }]],
			[6, 'eth_unsupportedMethod', ['0x1']],
		] as const) {
			await withSilencedConsole(async () => await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId, requestSocket: socket },
				method,
				params: [...params],
			}, websiteTabConnections, noopPublishRpcConnectionStatus))

			const safePolicyReply = messages.at(-1)
			assert.equal(safePolicyReply?.requestId, requestId, method)
			assert.equal(safePolicyReply?.method, method)
			assert.deepEqual(safePolicyReply?.error, { code: 4200, message: 'This RPC method is not supported while a Gnosis Safe is the active signing account.' }, method)
		}
		assert.equal(messages.some((message) => message.type === 'forwardToSigner'), false)
	})

	test('returns readable invalid params errors for malformed supported methods', async () => {
		installLegacyBackgroundBrowserMock()
		const { defaultActiveAddresses, handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: defaultActiveAddresses[0]?.address, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const address = '0x1111111111111111111111111111111111111111'

		const requestUnionParse = spyOn(EthereumJsonRpcRequest, 'safeParse')
		try {
			for (const [requestId, method, params, message] of [
				[1, 'eth_getBalance', [address, 'latest', '0x1'], 'Invalid eth_getBalance parameters.'],
				[2, 'eth_sendTransaction', [{ from: address, to: '0x1234', value: '0x1' }], 'Invalid eth_sendTransaction parameters.'],
				[3, 'eth_getBlockByNumber', ['newest', false], 'Invalid eth_getBlockByNumber parameters.'],
				[4, 'eth_subscribe', ['newBlocks'], 'Invalid eth_subscribe parameters.'],
			] as const) {
				const warnings = await captureConsoleWarnings(async () => await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
					interceptorRequest: true,
					usingInterceptorWithoutSigner: false,
					uniqueRequestIdentifier: { requestId, requestSocket: socket },
					method,
					params: [...params],
				}, websiteTabConnections, noopPublishRpcConnectionStatus))

				assert.deepEqual(messages.at(-1), {
					interceptorApproved: true,
					requestId,
					bridgeRequestSettled: true,
					type: 'result',
					method,
					error: { code: -32602, message },
				})
				// Only the failure of the requested method's codec is logged, never the failure of the whole request union.
				const loggedFailures = getLoggedValidationFailures(warnings)
				assert.ok(loggedFailures.includes(method), method)
				assert.equal(loggedFailures.includes('eth_getTransactionReceipt'), false, method)
			}
			assert.equal(requestUnionParse.mock.calls.length, 0)
		} finally {
			requestUnionParse.mockRestore()
		}
	})

	test('keeps unsupported method parse failures unchanged', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateTabState } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1111111111111111111111111111111111111111n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const unsupportedRequest = (requestId: number) => ({
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId, requestSocket: socket },
			method: 'eth_unsupportedMethod',
			params: ['0x1'],
		})

		const warnings = await captureConsoleWarnings(async () => await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, unsupportedRequest(1), websiteTabConnections, noopPublishRpcConnectionStatus))
		assert.ok(getLoggedValidationFailures(warnings).includes('eth_getTransactionReceipt'))
		const simulationModeReply = messages.at(-1)
		assert.equal(simulationModeReply?.requestId, 1)
		assert.equal(simulationModeReply?.error?.code, -32700)
		assert.ok(simulationModeReply?.error?.message.startsWith('Failed to parse RPC request: '))

		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: account, activeSigningAddress: account })
		await setUseSignersAddressAsActiveAddress(true)
		await updateTabState(socket.tabId, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))
		await withSilencedConsole(async () => await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, unsupportedRequest(2), websiteTabConnections, noopPublishRpcConnectionStatus))
		assert.deepEqual(messages.at(-1), {
			interceptorApproved: true,
			requestId: 2,
			type: 'forwardToSigner',
			replyWithSignersReply: true,
			method: 'eth_unsupportedMethod',
			params: ['0x1'],
		})
	})

	test('reject public calls to internal provider callback methods', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, getTabState, changeSimulationMode, setUseSignersAddressAsActiveAddress } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		for (const [index, method] of [
			'connected_to_signer',
			'eth_accounts_reply',
			'InterceptorError',
			'signer_chainChanged',
			'signer_reply',
			'wallet_switchEthereumChain_reply',
		].entries()) {
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: index + 1, requestSocket: socket },
				method,
				params: [],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
			const reply = messages.at(-1)
			assert.equal(reply?.method, method)
			assert.equal(reply?.requestId, index + 1)
			assert.equal(reply?.error?.code, -32601)
		}

		assert.deepEqual((await getTabState(socket.tabId)).signerAccounts, [])
	})

	test('allow marked internal eth_accounts_reply callbacks', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, updateWebsiteAccess, getTabState, changeSimulationMode, setUseSignersAddressAsActiveAddress } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x3333333333333333333333333333333333333333n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 9, requestSocket: socket },
			method: 'eth_accounts_reply',
params: [{ signerProviderGeneration: 1, type: 'success', accounts: ['0x3333333333333333333333333333333333333333'], requestAccounts: false }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const reply = messages.at(-1)
		assert.equal(reply?.method, 'eth_accounts_reply')
		assert.equal(reply?.requestId, 9)
		assert.equal(reply?.result, '0x')
		const tabState = await getTabState(socket.tabId)
		assert.deepEqual(tabState.signerAccounts, [account])
		assert.equal(tabState.activeSigningAddress, account)
	})

	test('normalizes signer state before access and keeps unavailable discovery out of provider warnings', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			updateWebsiteAccess,
			updateTabState,
			getTabState,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const staleAccount = 0x4444444444444444444444444444444444444444n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: staleAccount })
		await setUseSignersAddressAsActiveAddress(false)

		const socket = { tabId: 1, connectionName: 0n }
		const childSocket = { tabId: 1, connectionName: 1n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerName: 'MetaMask',
			signerConnected: true,
			signerAccounts: [staleAccount],
			signerChain: 1n,
			signerAccountError: { code: 4001, message: 'Stale signer error' },
			activeSigningAddress: staleAccount,
		}))
		const { port, messages } = createPort(socket.tabId, undefined, 0)
		const { port: childPort, messages: childMessages } = createPort(childSocket.tabId, undefined, 1)
		const connectionKey = websiteSocketToString(socket)
		const childConnectionKey = websiteSocketToString(childSocket)
		const connection = { port, socket, websiteOrigin, approved: false, wantsToConnect: true }
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: connection,
			[childConnectionKey]: { port: childPort, socket: childSocket, websiteOrigin, approved: false, wantsToConnect: false },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: true,
			uniqueRequestIdentifier: { requestId: 90, requestSocket: socket },
			method: 'connected_to_signer',
			params: [false, 'NoSigner', 2],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const noSignerState = await getTabState(socket.tabId)
		assert.equal(noSignerState.signerName, 'NoSigner')
		assert.equal(noSignerState.signerConnected, false)
		assert.deepEqual(noSignerState.signerAccounts, [])
		assert.equal(noSignerState.signerChain, undefined)
		assert.equal(noSignerState.signerAccountError, undefined)
		assert.equal(noSignerState.activeSigningAddress, undefined)
		assert.equal(messages.some((message) => message.method === 'request_signer_chainId'), false)

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: true,
			uniqueRequestIdentifier: { requestId: 91, requestSocket: socket },
			method: 'eth_accounts_reply',
			params: [{
				signerProviderGeneration: 2,
				type: 'error',
				requestAccounts: false,
				signerUnavailable: true,
				error: { code: 4900, message: 'No signer wallet is available to this page. Enable your wallet extension for this site, then try again.' },
			}],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		assert.equal((await getTabState(socket.tabId)).signerAccountError, undefined)

		// Signer identity is trusted extension state and must be current before the website receives access.
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 92, requestSocket: socket },
			method: 'connected_to_signer',
			params: [true, 'MetaMask', 3],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		const identifiedSignerState = await getTabState(socket.tabId)
		assert.equal(identifiedSignerState.signerName, 'MetaMask')
		assert.equal(identifiedSignerState.signerConnected, true)
		assert.equal(messages.some((message) => message.method === 'request_signer_chainId'), false)

		await handleInterceptedRequest(childPort, websiteOrigin, website, simulationServicesOwner, childSocket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: true,
			uniqueRequestIdentifier: { requestId: 94, requestSocket: childSocket },
			method: 'connected_to_signer',
			params: [false, 'NoSigner', 4],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		const stateAfterChildFrame = await getTabState(socket.tabId)
		assert.equal(stateAfterChildFrame.signerName, 'MetaMask')
		assert.equal(stateAfterChildFrame.signerConnected, true)
		assert.equal(childMessages.some((message) => message.method === 'request_signer_chainId'), false)

		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])
		connection.approved = true
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 93, requestSocket: socket },
			method: 'eth_accounts_reply',
			params: [{ signerProviderGeneration: 3, type: 'error', requestAccounts: false, error: { code: 4900, message: 'MetaMask disconnected' } }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		const signerErrorState = await getTabState(socket.tabId)
		assert.equal(signerErrorState.signerName, 'MetaMask')
		assert.equal(signerErrorState.signerConnected, true)
		assert.deepEqual(signerErrorState.signerAccountError, { code: 4900, message: 'MetaMask disconnected' })
	})

	test('refreshes accounts after signer identity or page ownership changes', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			updateWebsiteAccess,
			updateTabState,
			getTabState,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			createInternalMessageListener,
			INTERNAL_CHANNEL_NAME,
			registerWebsiteConnectionAndProvisionallyClaimSignerState,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const braveAccount = 0x4141414141414141414141414141414141414141n
		const metaMaskAccount = 0x4242424242424242424242424242424242424242n
		const metaMaskAccountString = '0x4242424242424242424242424242424242424242'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: braveAccount })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: metaMaskAccount, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		const signerAccountSnapshots: bigint[][] = []
		const { port: createdPort, messages } = createPort(socket.tabId, (message) => {
			if (message.method !== 'request_signer_to_eth_requestAccounts') return
			void (async () => {
				signerAccountSnapshots.push([...(await getTabState(socket.tabId)).signerAccounts])
				await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
					interceptorRequest: true,
					interceptorInternalRequest: true,
					usingInterceptorWithoutSigner: false,
					uniqueRequestIdentifier: { requestId: 202, requestSocket: socket },
					method: 'eth_accounts_reply',
					params: [{ signerProviderGeneration: 2, type: 'success', accounts: [metaMaskAccountString], requestAccounts: true }],
				}, websiteTabConnections, noopPublishRpcConnectionStatus)
			})()
		}, 0)
		const port = createdPort
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerName: 'Brave',
			signerConnected: true,
			signerAccounts: [braveAccount],
			signerChain: 1n,
			signerAccountError: { code: 4001, message: 'Stale Brave error' },
			activeSigningAddress: braveAccount,
		}))

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 200, requestSocket: socket },
			method: 'connected_to_signer',
			params: [true, 'MetaMask', 2],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const stateAfterMetaMaskSelection = await getTabState(socket.tabId)
		assert.equal(stateAfterMetaMaskSelection.signerName, 'MetaMask')
		assert.equal(stateAfterMetaMaskSelection.signerConnected, true)
		assert.deepEqual(stateAfterMetaMaskSelection.signerAccounts, [])
		assert.equal(stateAfterMetaMaskSelection.signerChain, undefined)
		assert.equal(stateAfterMetaMaskSelection.signerAccountError, undefined)
		assert.equal(stateAfterMetaMaskSelection.activeSigningAddress, undefined)

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 201, requestSocket: socket },
			method: 'eth_requestAccounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.deepEqual(signerAccountSnapshots, [[]])
		assert.equal(messages.filter((message) => message.method === 'request_signer_to_eth_requestAccounts').length, 1)
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 201).at(-1)?.result, [metaMaskAccountString])
		assert.deepEqual((await getTabState(socket.tabId)).signerAccounts, [metaMaskAccount])

		const nextSocket = { tabId: socket.tabId, connectionName: 1n }
		const { port: nextPort } = createPort(nextSocket.tabId, undefined, 0, nextSocket.connectionName)
		const tabConnection = websiteTabConnections.get(nextSocket.tabId)
		if (tabConnection === undefined) throw new Error('Missing tab connection')
		await registerWebsiteConnectionAndProvisionallyClaimSignerState(
			websiteTabConnections,
			nextSocket,
			{ port: nextPort, socket: nextSocket, websiteOrigin, approved: true, wantsToConnect: true },
			true,
		)
		await handleInterceptedRequest(nextPort, websiteOrigin, website, simulationServicesOwner, nextSocket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 203, requestSocket: nextSocket },
			method: 'connected_to_signer',
			params: [true, 'MetaMask', 1],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const stateAfterNewPageConnection = await getTabState(nextSocket.tabId)
		assert.equal(stateAfterNewPageConnection.signerName, 'MetaMask')
		assert.equal(stateAfterNewPageConnection.signerConnected, true)
		assert.deepEqual(stateAfterNewPageConnection.signerAccounts, [])
		assert.equal(stateAfterNewPageConnection.signerChain, undefined)
		assert.equal(stateAfterNewPageConnection.signerAccountError, undefined)
		assert.equal(stateAfterNewPageConnection.activeSigningAddress, undefined)

		const currentSignerError = { code: 4001, message: 'Current MetaMask error' }
		await updateTabState(nextSocket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [metaMaskAccount],
			signerChain: 5n,
			signerAccountError: currentSignerError,
			activeSigningAddress: metaMaskAccount,
		}))
		const staleAccountCompletionErrors: Array<{ code: number, message: string } | undefined> = []
		const completionChannel = new BroadcastChannel(INTERNAL_CHANNEL_NAME)
		const completionListener = createInternalMessageListener((message) => {
			if (message.method !== 'window_signer_accounts_changed') return
			if (message.data.socket.connectionName !== socket.connectionName) return
			staleAccountCompletionErrors.push(message.data.error)
		})
		completionChannel.addEventListener('message', completionListener)
		try {
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				interceptorInternalRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 204, requestSocket: socket },
				method: 'eth_accounts_reply',
				params: [{ signerProviderGeneration: 1, type: 'success', accounts: ['0x4141414141414141414141414141414141414141'], requestAccounts: true }],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				interceptorInternalRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 205, requestSocket: socket },
				method: 'eth_accounts_reply',
				params: [{ signerProviderGeneration: 1, type: 'error', requestAccounts: true, error: { code: 4001, message: 'Late Brave error' } }],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				interceptorInternalRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 206, requestSocket: socket },
				method: 'signer_chainChanged',
				params: ['0x2', 2],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
			const completionDeadline = Date.now() + 100
			while (staleAccountCompletionErrors.length < 2 && Date.now() < completionDeadline) await new Promise((resolve) => setTimeout(resolve, 0))
		} finally {
			completionChannel.removeEventListener('message', completionListener)
			completionChannel.close()
		}

		assert.deepEqual(staleAccountCompletionErrors, [])
		assert.equal(tabConnection.signerStateOwner?.connectionName, nextSocket.connectionName)
		const stateAfterStaleReplies = await getTabState(nextSocket.tabId)
		assert.deepEqual(stateAfterStaleReplies.signerAccounts, [metaMaskAccount])
		assert.equal(stateAfterStaleReplies.activeSigningAddress, metaMaskAccount)
		assert.equal(stateAfterStaleReplies.signerChain, 5n)
		assert.deepEqual(stateAfterStaleReplies.signerAccountError, currentSignerError)
	})

	test('waits for provisional page ownership before reading or requesting signer accounts', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			getTabState,
			handleInterceptedRequest,
			registerWebsiteConnectionAndProvisionallyClaimSignerState,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const staleAccount = 0x5151515151515151515151515151515151515151n
		const currentAccount = 0x5252525252525252525252525252525252525252n
		const currentAccountString = '0x5252525252525252525252525252525252525252'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: staleAccount })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: currentAccount, access: true }] }])

		const previousSocket = { tabId: 1, connectionName: 50n }
		const restoredSocket = { tabId: 1, connectionName: 51n }
		const { port: previousPort } = createPort(previousSocket.tabId, undefined, 0, previousSocket.connectionName)
		let restoredPort: browser.runtime.Port
		const { port: createdRestoredPort, messages } = createPort(restoredSocket.tabId, (message) => {
			if (message.method !== 'request_signer_to_eth_accounts') return
			void handleInterceptedRequest(restoredPort, websiteOrigin, website, simulationServicesOwner, restoredSocket, {
				interceptorRequest: true,
				interceptorInternalRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 302, requestSocket: restoredSocket },
				method: 'eth_accounts_reply',
				params: [{ signerProviderGeneration: 1, type: 'success', accounts: [currentAccountString], requestAccounts: false }],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
		}, 0, restoredSocket.connectionName)
		restoredPort = createdRestoredPort
		const websiteTabConnections = new Map([[restoredSocket.tabId, {
			signerStateOwner: {
				connectionName: previousSocket.connectionName,
				confirmed: true,
				generation: 1,
				providerGeneration: 7,
			},
			connections: {
				[websiteSocketToString(previousSocket)]: { port: previousPort, socket: previousSocket, websiteOrigin, approved: true, wantsToConnect: true },
			},
		}]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		await updateTabState(restoredSocket.tabId, (previousState) => ({
			...previousState,
			signerName: 'MetaMask',
			signerConnected: true,
			signerAccounts: [staleAccount],
			signerChain: 1n,
			activeSigningAddress: staleAccount,
		}))
		await registerWebsiteConnectionAndProvisionallyClaimSignerState(
			websiteTabConnections,
			restoredSocket,
			{ port: restoredPort, socket: restoredSocket, websiteOrigin, approved: true, wantsToConnect: true },
			true,
		)

		const accountRequest = handleInterceptedRequest(restoredPort, websiteOrigin, website, simulationServicesOwner, restoredSocket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 300, requestSocket: restoredSocket },
			method: 'eth_accounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		await new Promise((resolve) => setTimeout(resolve, 0))
		assert.equal(messages.some((message) => message.method === 'request_signer_to_eth_accounts'), false)
		assert.equal(messages.some((message) => message.method === 'eth_accounts' && message.requestId === 300), false)

		await handleInterceptedRequest(restoredPort, websiteOrigin, website, simulationServicesOwner, restoredSocket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 301, requestSocket: restoredSocket },
			method: 'connected_to_signer',
			params: [true, 'MetaMask', 1],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		await accountRequest

		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 300).at(-1)?.result, [currentAccountString])
		assert.deepEqual((await getTabState(restoredSocket.tabId)).signerAccounts, [currentAccount])
	})

	test('finishes the first account request when the signer changes on the same page port', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x6060606060606060606060606060606060606060n
		const accountString = '0x6060606060606060606060606060606060606060'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 59n }
		let port: browser.runtime.Port
		let websiteTabConnections: WebsiteTabConnections
		const createdPort = createPort(socket.tabId, (message) => {
			if (message.method !== 'request_signer_to_eth_requestAccounts') return
			void (async () => {
				await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
					interceptorRequest: true,
					interceptorInternalRequest: true,
					usingInterceptorWithoutSigner: false,
					uniqueRequestIdentifier: { requestId: 308, requestSocket: socket },
					method: 'connected_to_signer',
					params: [true, 'MetaMask', 2],
				}, websiteTabConnections, noopPublishRpcConnectionStatus)
				await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
					interceptorRequest: true,
					interceptorInternalRequest: true,
					usingInterceptorWithoutSigner: false,
					uniqueRequestIdentifier: { requestId: 309, requestSocket: socket },
					method: 'eth_accounts_reply',
					params: [{ signerProviderGeneration: 2, type: 'success', accounts: [accountString], requestAccounts: true }],
				}, websiteTabConnections, noopPublishRpcConnectionStatus)
			})()
		}, 0, socket.connectionName)
		port = createdPort.port
		websiteTabConnections = new Map([[socket.tabId, {
			...confirmedSignerOwnership(socket),
			connections: {
				[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
			},
		}]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: true,
			uniqueRequestIdentifier: { requestId: 307, requestSocket: socket },
			method: 'eth_requestAccounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(createdPort.messages.filter((message) => message.method === 'request_signer_to_eth_requestAccounts').length, 1)
		assert.deepEqual(createdPort.messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 307).at(-1)?.result, [accountString])
	})

	test('rejects stale account and chain callbacks from an older signer epoch on the current port', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			createInternalMessageListener,
			getTabState,
			handleInterceptedRequest,
			INTERNAL_CHANNEL_NAME,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const currentAccount = 0x6161616161616161616161616161616161616161n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 60n }
		const { port } = createPort(socket.tabId, undefined, 0, socket.connectionName)
		const websiteTabConnections = new Map([[socket.tabId, {
			signerStateOwner: {
				connectionName: socket.connectionName,
				confirmed: true,
				generation: 4,
				providerGeneration: 2,
			},
			connections: {
				[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
			},
		}]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const currentError = { code: 4001, message: 'Current signer error' }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerName: 'MetaMask',
			signerConnected: true,
			signerAccounts: [currentAccount],
			signerChain: 5n,
			signerAccountError: currentError,
			activeSigningAddress: currentAccount,
		}))
		const completionErrors: Array<{ code: number, message: string } | undefined> = []
		const completionChannel = new BroadcastChannel(INTERNAL_CHANNEL_NAME)
		const completionListener = createInternalMessageListener((message) => {
			if (message.method === 'window_signer_accounts_changed' && message.data.socket.connectionName === socket.connectionName) completionErrors.push(message.data.error)
		})
		completionChannel.addEventListener('message', completionListener)
		try {
			for (const [requestId, params] of [
				[310, { signerProviderGeneration: 1, type: 'success', accounts: ['0x6262626262626262626262626262626262626262'], requestAccounts: true }],
				[311, { signerProviderGeneration: 1, type: 'error', requestAccounts: true, error: { code: 4900, message: 'Stale error' } }],
			] as const) {
				await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
					interceptorRequest: true,
					interceptorInternalRequest: true,
					usingInterceptorWithoutSigner: false,
					uniqueRequestIdentifier: { requestId, requestSocket: socket },
					method: 'eth_accounts_reply',
					params: [params],
				}, websiteTabConnections, noopPublishRpcConnectionStatus)
			}
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				interceptorInternalRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 312, requestSocket: socket },
				method: 'signer_chainChanged',
				params: ['0x2', 1],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
			const completionDeadline = Date.now() + 100
			while (completionErrors.length < 2 && Date.now() < completionDeadline) await new Promise((resolve) => setTimeout(resolve, 0))
		} finally {
			completionChannel.removeEventListener('message', completionListener)
			completionChannel.close()
		}

		assert.deepEqual(completionErrors, [])
		const tabState = await getTabState(socket.tabId)
		assert.deepEqual(tabState.signerAccounts, [currentAccount])
		assert.equal(tabState.signerChain, 5n)
		assert.deepEqual(tabState.signerAccountError, currentError)
		assert.equal(tabState.activeSigningAddress, currentAccount)
	})

	test('falls back from an active Gnosis Safe to a newly selected wallet account without a saved preference', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			getActiveAddress,
			requireSettingsWithReadableNetwork,
			getSigningAddressPreferences,
			getTabState,
			handleInterceptedRequest,
			rememberSigningAddressPreference,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const safeAddress = 0x5151515151515151515151515151515151515151n
		const safeSignerAddress = 0x5252525252525252525252525252525252525252n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: safeAddress, activeSigningAddress: safeSignerAddress, activeSigningSafeAddress: safeAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Treasury Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [safeSignerAddress],
			safeVersion: '1.4.1',
		}])
		await rememberSigningAddressPreference({ signerAddress: safeSignerAddress, selection: 'safe', safeAddress, chainId: 1n })
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: safeAddress, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [safeSignerAddress],
			activeSigningAddress: safeSignerAddress,
			signerChain: 1n,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 207, requestSocket: socket },
			method: 'signer_chainChanged',
			params: ['0x2', 1],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeRpcNetwork.chainId, 1n)
		assert.equal((await getTabState(socket.tabId)).signerChain, 2n)
		assert.equal((await getActiveAddress(settings, socket.tabId))?.address, safeAddress)
		assert.equal(messages.some((message) => message.method === 'chainChanged'), false)

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 208, requestSocket: socket },
			method: 'eth_accounts_reply',
			params: [{ signerProviderGeneration: 1, type: 'success', accounts: [], requestAccounts: false }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const settingsAfterDisconnect = await requireSettingsWithReadableNetwork()
		assert.equal(settingsAfterDisconnect.activeSigningSafeAddress, undefined)
		assert.equal((await getActiveAddress(settingsAfterDisconnect, socket.tabId)), undefined)

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 209, requestSocket: socket },
			method: 'eth_accounts_reply',
			params: [{ signerProviderGeneration: 1, type: 'success', accounts: [addressString(safeSignerAddress)], requestAccounts: false }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		assert.equal((await getActiveAddress(await requireSettingsWithReadableNetwork(), socket.tabId))?.address, safeAddress)

		const otherSignerAddress = 0x5353535353535353535353535353535353535353n
		assert.equal((await getSigningAddressPreferences()).some((preference) => preference.signerAddress === otherSignerAddress), false)
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 210, requestSocket: socket },
			method: 'eth_accounts_reply',
			params: [{ signerProviderGeneration: 1, type: 'success', accounts: [addressString(otherSignerAddress)], requestAccounts: false }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const settingsAfterAccountChange = await requireSettingsWithReadableNetwork()
		assert.equal(settingsAfterAccountChange.activeSimulationAddress, safeAddress)
		assert.equal(settingsAfterAccountChange.activeSigningSafeAddress, undefined)
		assert.equal((await getActiveAddress(settingsAfterAccountChange, socket.tabId))?.address, otherSignerAddress)
		assert.equal((await getTabState(socket.tabId)).activeSigningAddress, otherSignerAddress)
		assert.equal(messages.some((message) => message.method === 'accountsChanged' && Array.isArray(message.result) && message.result.includes(addressString(otherSignerAddress))), false)
	})

	test('restores each signer account\'s last Gnosis Safe-or-EOA choice when MetaMask accounts change', async () => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			createInternalMessageListener,
			getActiveAddress,
			requireSettingsWithReadableNetwork,
			handleInterceptedRequest,
			INTERNAL_CHANNEL_NAME,
			rememberSigningAddressPreference,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
			websiteSocketToString,
		} = await loadModules()
		const safeAddress = 0x5454545454545454545454545454545454545454n
		const safeOwner = 0x5555555555555555555555555555555555555555n
		const directEoa = 0x5656565656565656565656565656565656565656n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: directEoa })
		await setUseSignersAddressAsActiveAddress(true, directEoa)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Remembered Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [safeOwner],
		}])
		await rememberSigningAddressPreference({ signerAddress: safeOwner, selection: 'safe', safeAddress, chainId: 1n })
		await rememberSigningAddressPreference({ signerAddress: directEoa, selection: 'signer' })

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [directEoa],
			activeSigningAddress: directEoa,
			signerChain: 1n,
		}))
		const { port } = createPort(socket.tabId)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'https://remembered.example', approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const selectSignerAccount = async (account: bigint, requestId: number) => await handleInterceptedRequest(port, 'https://remembered.example', { websiteOrigin: 'https://remembered.example', icon: undefined, title: undefined }, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId, requestSocket: socket },
			method: 'eth_accounts_reply',
			params: [{ signerProviderGeneration: 1, type: 'success', accounts: [addressString(account)], requestAccounts: false }],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const settingsSeenByAccountChangeWaiters: Array<bigint | undefined> = []
		const completionChannel = new BroadcastChannel(INTERNAL_CHANNEL_NAME)
		const completionListener = createInternalMessageListener((message) => {
			if (message.method !== 'window_signer_accounts_changed') return
			void requireSettingsWithReadableNetwork().then((currentSettings) => settingsSeenByAccountChangeWaiters.push(currentSettings.activeSigningSafeAddress))
		})
		completionChannel.addEventListener('message', completionListener)
		await selectSignerAccount(safeOwner, 209)
		const completionDeadline = Date.now() + 100
		while (settingsSeenByAccountChangeWaiters.length === 0 && Date.now() < completionDeadline) await new Promise((resolve) => setTimeout(resolve, 0))
		completionChannel.removeEventListener('message', completionListener)
		completionChannel.close()
		assert.deepEqual(settingsSeenByAccountChangeWaiters, [safeAddress])
		let settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeSigningSafeAddress, safeAddress)
		assert.equal((await getActiveAddress(settings, socket.tabId))?.address, safeAddress)
		const signingAddressUpdate = runtimeMessages
			.map((message) => MessageToPopup.safeParse(message))
			.findLast((parsed) => parsed.success && parsed.value.method === 'popup_activeSigningAddressChanged')
		if (signingAddressUpdate?.success !== true || signingAddressUpdate.value.method !== 'popup_activeSigningAddressChanged') throw new Error('Expected signing-address popup update')
		assert.equal(signingAddressUpdate.value.data.activeSigningAddress, safeAddress)
		assert.equal(signingAddressUpdate.value.data.activeSigningSafeAddress, safeAddress)

		await selectSignerAccount(directEoa, 210)
		settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeSigningSafeAddress, undefined)
		assert.equal((await getActiveAddress(settings, socket.tabId))?.address, directEoa)

		await selectSignerAccount(safeOwner, 211)
		settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeSigningSafeAddress, safeAddress)
		assert.equal((await getActiveAddress(settings, socket.tabId))?.address, safeAddress)
	})

	test('rejects public message signing while a configured Gnosis Safe is the dapp-visible account', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			getPendingTransactionsAndMessages,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const safeAddress = 0x5555555555555555555555555555555555555555n
		const safeSignerAddress = 0x5656565656565656565656565656565656565656n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: safeAddress, activeSigningAddress: safeSignerAddress, activeSigningSafeAddress: safeAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Treasury Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [safeSignerAddress],
			safeVersion: '1.4.1',
		}])
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: safeAddress, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [safeSignerAddress],
			activeSigningAddress: safeSignerAddress,
			signerChain: 1n,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const typedData = JSON.stringify({
			types: {
				EIP712Domain: [],
				Message: [{ name: 'contents', type: 'string' }],
			},
			primaryType: 'Message',
			domain: {},
			message: { contents: 'hello' },
		})

		for (const request of [
			{
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 210, requestSocket: socket },
				method: 'personal_sign',
				params: ['0x68656c6c6f', '0x5555555555555555555555555555555555555555'],
			},
			{
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 211, requestSocket: socket },
				method: 'eth_signTypedData_v4',
				params: ['0x5555555555555555555555555555555555555555', typedData],
			},
		]) {
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)
		}

		for (const requestId of [210, 211]) {
			const reply = messages.find((message) => message.requestId === requestId)
			assert.equal(reply?.error?.code, 4200)
			assert.match(reply?.error?.message ?? '', /Gnosis Safe message signing request is not supported/u)
		}
		assert.equal(messages.some((message) => message.type === 'forwardToSigner'), false)
		assert.deepEqual(await getPendingTransactionsAndMessages(), [])
	})

	test('allows only canonical Gnosis Safe transaction typed data for the active Gnosis Safe through the Gnosis Safe signing gate', async () => {
		installLegacyBackgroundBrowserMock()
		const { isGnosisSafeTransactionCoSignRequest } = await import('../../app/ts/gnosisSafe/gnosisSafeRequestPolicy.js')
		const safeAddress = 0x5555555555555555555555555555555555555555n
		const safeTx = createGnosisSafeTx(1n, safeAddress, {
			to: 0x5656565656565656565656565656565656565656n,
			value: 0n,
			input: new Uint8Array(),
		}, 0n)
		const request = EthereumJsonRpcRequest.parse({
			method: 'eth_signTypedData_v4',
			params: [addressString(safeAddress), gnosisSafeTxToTypedDataJson(safeTx)],
		})

		assert.equal(isGnosisSafeTransactionCoSignRequest(request, safeAddress, 1n), true)
		assert.equal(isGnosisSafeTransactionCoSignRequest(request, safeAddress + 1n, 1n), false)
		assert.equal(isGnosisSafeTransactionCoSignRequest(request, safeAddress, 2n), false)
		assert.equal(isGnosisSafeTransactionCoSignRequest({
			...request,
			method: 'eth_signTypedData_v3',
		}, safeAddress, 1n), false)
		for (const unsafeSafeTx of [
			{ ...safeTx, message: { ...safeTx.message, operation: 1n } },
			{ ...safeTx, message: { ...safeTx.message, safeTxGas: 1n } },
		]) {
			assert.equal(isGnosisSafeTransactionCoSignRequest(EthereumJsonRpcRequest.parse({
				method: 'eth_signTypedData_v4',
				params: [addressString(safeAddress), gnosisSafeTxToTypedDataJson(unsafeSafeTx)],
			}), safeAddress, 1n), false)
		}
	})

	test('never forwards Gnosis Safe signing requests on a signer-only network', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			getPendingTransactionsAndMessages,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const safeAddress = 0x5959595959595959595959595959595959595959n
		const safeAddressString = '0x5959595959595959595959595959595959595959'
		const safeSignerAddress = 0x6060606060606060606060606060606060606060n
		await changeSimulationMode({
			simulationMode: false,
			rpcNetwork: {
				name: 'Signer only',
				chainId: 1n,
				httpsRpc: undefined,
				currencyName: 'Ether?',
				currencyTicker: 'ETH?',
				primary: false,
				minimized: true,
			},
			activeSimulationAddress: safeAddress,
			activeSigningAddress: safeSignerAddress,
			activeSigningSafeAddress: safeAddress,
		})
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Treasury Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [safeSignerAddress],
			safeVersion: '1.4.1',
		}])
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: safeAddress, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [safeSignerAddress],
			activeSigningAddress: safeSignerAddress,
			signerChain: 1n,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const typedData = JSON.stringify({
			types: {
				EIP712Domain: [],
				Message: [{ name: 'contents', type: 'string' }],
			},
			primaryType: 'Message',
			domain: {},
			message: { contents: 'hello' },
		})

		for (const request of [
			{
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 213, requestSocket: socket },
				method: 'personal_sign',
				params: ['0x68656c6c6f', safeAddressString],
			},
			{
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 214, requestSocket: socket },
				method: 'eth_signTypedData_v4',
				params: [safeAddressString, typedData],
			},
			{
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 215, requestSocket: socket },
				method: 'eth_sign',
				params: [safeAddressString, '0x68656c6c6f'],
			},
			{
				interceptorRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 216, requestSocket: socket },
				method: 'eth_sendTransaction',
				params: [{
					from: safeAddressString,
					to: '0x6161616161616161616161616161616161616161',
					value: '0x0',
				}],
			},
		]) {
			await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)
		}

		for (const requestId of [213, 214, 215]) {
			const reply = messages.find((message) => message.requestId === requestId)
			assert.equal(reply?.error?.code, 4200)
			assert.match(reply?.error?.message ?? '', /Gnosis Safe message signing request is not supported/u)
		}
		const transactionReply = messages.find((message) => message.requestId === 216)
		assert.equal(transactionReply?.error?.code, 4200)
		assert.match(transactionReply?.error?.message ?? '', /require an Interceptor RPC connection/u)
		assert.equal(messages.some((message) => message.type === 'forwardToSigner'), false)
		assert.deepEqual(await getPendingTransactionsAndMessages(), [])
	})

	for (const routing of [
		{ simulationMode: true, usingInterceptorWithoutSigner: false, forwardsToSigner: false },
		{ simulationMode: false, usingInterceptorWithoutSigner: true, forwardsToSigner: false },
		{ simulationMode: false, usingInterceptorWithoutSigner: false, forwardsToSigner: true },
	] as const) test(`${ routing.forwardsToSigner ? 'forwards' : 'intercepts' } message signing on a network without an RPC (simulation mode: ${ routing.simulationMode }, signer available: ${ !routing.usingInterceptorWithoutSigner })`, async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			getPendingTransactionsAndMessages,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x6262626262626262626262626262626262626262n
		await changeSimulationMode({
			simulationMode: routing.simulationMode,
			rpcNetwork: {
				name: 'Signer only',
				chainId: 1n,
				httpsRpc: undefined,
				currencyName: 'Ether?',
				currencyTicker: 'ETH?',
				primary: false,
				minimized: true,
			},
			activeSimulationAddress: account,
			activeSigningAddress: account,
		})
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [account],
			activeSigningAddress: account,
			signerChain: 1n,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		// Opening the message confirmation only needs to identify the signer as an EOA and read the current block number.
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 }, { getCodeResult: new Uint8Array(), getBlockNumberResult: 1n })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: routing.usingInterceptorWithoutSigner,
			uniqueRequestIdentifier: { requestId: 217, requestSocket: socket },
			method: 'personal_sign',
			params: ['0x68656c6c6f', addressString(account)],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const pendingRequests = await getPendingTransactionsAndMessages()
		if (routing.forwardsToSigner) {
			assert.equal(messages.some((message) => message.type === 'forwardToSigner' && message.requestId === 217), true)
			assert.deepEqual(pendingRequests, [])
			return
		}
		assert.equal(messages.some((message) => message.type === 'forwardToSigner'), false)
		assert.deepEqual(pendingRequests.map((pendingRequest) => pendingRequest.uniqueRequestIdentifier.requestId), [217])
	})

	test('never exposes a configured Gnosis Safe selected from another chain while signing', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeActiveAddressAndChain,
			changeSimulationMode,
			getActiveAddress,
			requireSettingsWithReadableNetwork,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const safeAddress = 0x5757575757575757575757575757575757575757n
		const safeSignerAddress = 0x5858585858585858585858585858585858585858n
		await changeSimulationMode({ simulationMode: false, activeSigningAddress: safeSignerAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Other-chain Gnosis Safe',
			address: safeAddress,
			chainId: 2n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [safeSignerAddress],
			safeVersion: '1.4.1',
		}])
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: safeSignerAddress, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [safeSignerAddress],
			activeSigningAddress: safeSignerAddress,
			signerChain: 1n,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await changeActiveAddressAndChain(simulationServicesOwner, websiteTabConnections, {
			simulationMode: false,
			activeAddress: safeAddress,
			signingAddressSelection: 'safe',
		})
		assert.notEqual((await getActiveAddress(await requireSettingsWithReadableNetwork(), socket.tabId))?.address, safeAddress)
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 212, requestSocket: socket },
			method: 'eth_accounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		const reply = messages.find((message) => message.method === 'eth_accounts' && message.requestId === 212)
		assert.equal(Array.isArray(reply?.result) && reply.result.includes('0x5757575757575757575757575757575757575757'), false)
	})

	test('does not reinterpret a selected Gnosis Safe from another chain as a generic simulation address', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			getActiveAddress,
			getActiveAddressesForAllTabs,
			getActiveOrFirstSignerAddress,
			requireSettingsWithReadableNetwork,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
		} = await loadModules()
		const safeAddress = 0x5959595959595959595959595959595959595959n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: safeAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Other-chain simulation Gnosis Safe',
			address: safeAddress,
			chainId: 2n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeVersion: '1.4.1',
		}])
		await updateTabState(1, (previousState) => previousState)

		const settings = await requireSettingsWithReadableNetwork()
		assert.notEqual(settings.activeRpcNetwork.chainId, 2n)
		assert.equal(await getActiveAddress(settings, 1), undefined)
		assert.equal(await getActiveOrFirstSignerAddress(settings, 1), undefined)
		assert.equal((await getActiveAddressesForAllTabs(settings)).find(({ tabId }) => tabId === 1)?.activeAddress, undefined)
	})

	test('falls back to the wallet account when a signing Gnosis Safe lacks cached owner membership', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeActiveAddressAndChain,
			changeSimulationMode,
			getActiveAddress,
			requireSettingsWithReadableNetwork,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const safeAddress = 0x5353535353535353535353535353535353535353n
		const safeSignerAddress = 0x5454545454545454545454545454545454545454n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: safeAddress, activeSigningAddress: safeSignerAddress, activeSigningSafeAddress: safeAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Simulation-only Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeVersion: '1.4.1',
		}])
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: safeSignerAddress, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [safeSignerAddress],
			activeSigningAddress: safeSignerAddress,
			signerChain: 1n,
		}))
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		assert.equal((await getActiveAddress(await requireSettingsWithReadableNetwork(), socket.tabId))?.address, safeSignerAddress)
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 208, requestSocket: socket },
			method: 'eth_accounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const ethAccountsReplies = messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 208)
		assert.deepEqual(ethAccountsReplies.at(-1)?.result, [addressString(safeSignerAddress)])

		await changeActiveAddressAndChain(simulationServicesOwner, websiteTabConnections, {
			simulationMode: false,
			activeAddress: safeAddress,
			signingAddressSelection: 'safe',
		})
		assert.equal((await getActiveAddress(await requireSettingsWithReadableNetwork(), socket.tabId))?.address, safeSignerAddress)
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 209, requestSocket: socket },
			method: 'eth_accounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		const repliesAfterSelectingSafe = messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 209)
		assert.equal(repliesAfterSelectingSafe.some((message) =>
			Array.isArray(message.result) && message.result.includes('0x5353535353535353535353535353535353535353')
		), false)

		await changeActiveAddressAndChain(simulationServicesOwner, websiteTabConnections, {
			simulationMode: false,
			activeAddress: undefined,
			signingAddressSelection: 'signer',
		})
		assert.equal((await requireSettingsWithReadableNetwork()).activeSimulationAddress, safeAddress)
		await changeActiveAddressAndChain(simulationServicesOwner, websiteTabConnections, {
			simulationMode: true,
		})
		assert.equal((await requireSettingsWithReadableNetwork()).activeSimulationAddress, safeAddress)
	})

	for (const access of ['denied', 'origin', 'tab'] as const) test(`requires website authorization in addition to a confirmed signer (${ access })`, async () => {
		installLegacyBackgroundBrowserMock()
		const { signerChainChanged } = await import('../../app/ts/background/providerMessageHandlers.js')
		const { changeSimulationMode, requireSettingsWithReadableNetwork, getTabState, updateTabState, websiteSocketToString, getPendingAccessRequests } = await loadModules()
		await changeSimulationMode({ simulationMode: false, activeSigningAddress: 1n })
		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(1, previous => ({ ...previous, signerAccounts: [1n], activeSigningAddress: 1n, signerChain: 1n }))
		const { port } = createPort(1)
		const connections = new Map([[1, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'https://callback-authorization.example', approved: access === 'tab', wantsToConnect: false },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const before = { settings: await requireSettingsWithReadableNetwork(), tab: await getTabState(1), prompts: await getPendingAccessRequests() }
		await signerChainChanged(simulationServicesOwner, connections, port, { method: 'signer_chainChanged', params: ['0x2', 1] }, access === 'origin' ? 'hasAccess' : 'noAccess', 1n)
		if (access === 'denied') {
			assert.deepEqual({ settings: await requireSettingsWithReadableNetwork(), tab: await getTabState(1), prompts: await getPendingAccessRequests() }, before)
		} else {
			assert.equal((await requireSettingsWithReadableNetwork()).activeRpcNetwork.chainId, 2n)
			assert.equal((await getTabState(1)).signerChain, 2n)
		}
	})

	test('uses trusted signer state for simulation chain changes without website address access', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			requireSettingsWithReadableNetwork,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://site-only-access.example'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const previousSimulationAddress = 0x6161616161616161616161616161616161616161n
		const signerAddress = 0x6262626262626262626262626262626262626262n
		const socket = { tabId: 1, connectionName: 0n }
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: previousSimulationAddress, activeSigningAddress: signerAddress })
		await setUseSignersAddressAsActiveAddress(true)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [] }])
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [signerAddress],
			activeSigningAddress: signerAddress,
			signerChain: 1n,
		}))
		const { port } = createPort(socket.tabId)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 212, requestSocket: socket },
			method: 'signer_chainChanged',
			params: ['0x2', 1],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeRpcNetwork.chainId, 2n)
		assert.equal(settings.activeSimulationAddress, signerAddress)
	})

	test('follows wallet chain changes when the stored signing Gnosis Safe is no longer owned', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			getActiveAddress,
			requireSettingsWithReadableNetwork,
			handleInterceptedRequest,
			updateTabState,
			updateUserAddressBookEntries,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://stale-safe-chain.example'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const signerAddress = 0x6363636363636363636363636363636363636363n
		const safeAddress = 0x6464646464646464646464646464646464646464n
		const formerOwner = 0x6565656565656565656565656565656565656565n
		const socket = { tabId: 1, connectionName: 0n }
		await changeSimulationMode({ simulationMode: false, activeSigningAddress: signerAddress, activeSigningSafeAddress: safeAddress })
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Stale signing Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [formerOwner],
		}])
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [signerAddress],
			activeSigningAddress: signerAddress,
			signerChain: 1n,
		}))
		const { port } = createPort(socket.tabId)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		assert.equal((await getActiveAddress(await requireSettingsWithReadableNetwork(), socket.tabId))?.address, signerAddress)
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 213, requestSocket: socket },
			method: 'signer_chainChanged',
			params: ['0x2', 1],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeRpcNetwork.chainId, 2n)
		assert.equal(settings.activeSigningSafeAddress, undefined)
		assert.equal((await getActiveAddress(settings, socket.tabId))?.address, signerAddress)
	})

	test('skip simulation state refresh for eth_accounts in simulation mode', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateWebsiteAccess } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1111111111111111111111111111111111111111n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const getBlockCalls = { count: 0 }
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter(getBlockCalls)
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_accounts',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(getBlockCalls.count, 0)
		assert.equal(messages.some((message) => message.method === 'request_signer_to_eth_accounts'), false)
		const ethAccountsReplies = messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 1)
		assert.deepEqual(ethAccountsReplies.at(-1)?.result, ['0x1111111111111111111111111111111111111111'])
	})

	test('site-approved eth_accounts returns empty accounts until address access is approved', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateWebsiteAccess } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1212121212121212121212121212121212121212n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 2, requestSocket: socket },
			method: 'eth_accounts',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		const ethAccountsReplies = messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 2)
		assert.deepEqual(ethAccountsReplies.at(-1)?.result, [])
	})

	test('site-approved wallet_getPermissions returns no accounts until address access is approved', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateWebsiteAccess } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1313131313131313131313131313131313131313n
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 3, requestSocket: socket },
			method: 'wallet_getPermissions',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		const permissionsReplies = messages.filter((message) => message.method === 'wallet_getPermissions' && message.requestId === 3)
		assert.deepEqual(permissionsReplies.at(-1)?.result, [])
	})

	test('wallet_getCapabilities advertises the active signer for an approved Gnosis Safe account', async () => {
		installLegacyBackgroundBrowserMock()
		const {
			changeSimulationMode,
			handleInterceptedRequest,
			setUseSignersAddressAsActiveAddress,
			updateTabState,
			updateUserAddressBookEntries,
			updateWebsiteAccess,
			websiteSocketToString,
		} = await loadModules()
		const websiteOrigin = 'https://sealwort.example'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const safeAddress = 0x1616161616161616161616161616161616161616n
		const signerAddress = 0x1717171717171717171717171717171717171717n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: safeAddress, activeSigningAddress: signerAddress, activeSigningSafeAddress: safeAddress })
		await setUseSignersAddressAsActiveAddress(false)
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Treasury Gnosis Safe',
			address: safeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSimulationSignerAddress: 0x1919191919191919191919191919191919191919n,
			// Selection uses cached membership; signing still performs fresh on-chain validation before forwarding.
			safeSignerAddresses: [signerAddress],
			safeVersion: '1.4.1',
		}])
		await updateWebsiteAccess(() => [{
			website,
			access: true,
			addressAccess: [{ address: safeAddress, access: true }],
		}])

		const socket = { tabId: 1, connectionName: 0n }
		await updateTabState(socket.tabId, (previousState) => ({
			...previousState,
			signerAccounts: [signerAddress],
			activeSigningAddress: signerAddress,
			signerChain: 1n,
		}))
		const { port, messages } = createPort(socket.tabId)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 31, requestSocket: socket },
			method: 'wallet_getCapabilities',
			params: [addressString(safeAddress), ['0x1']],
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		const capabilityReply = messages.find((message) => message.method === 'wallet_getCapabilities' && message.requestId === 31)
		assert.deepEqual(capabilityReply?.result, {
			'0x1': {
				gnosisSafeExecution: {
					supported: true,
					version: '1.0.0',
					activeSigner: addressString(signerAddress),
					submissionMethod: 'eth_sendTransaction',
				},
			},
		})
		assert.equal(messages.some((message) => message.type === 'forwardToSigner'), false)
	})

	test('wallet_getPermissions returns empty when signer accounts are cached but address access is missing', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateWebsiteAccess, updateTabState } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1414141414141414141414141414141414141414n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(true)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		await updateTabState(socket.tabId, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: undefined }))
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 4, requestSocket: socket },
			method: 'wallet_getPermissions',
		}

		await Promise.race([
			handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus),
			new Promise((_, reject) => setTimeout(() => reject(new Error('wallet_getPermissions did not resolve')), 100)),
		])

		const permissionsReplies = messages.filter((message) => message.method === 'wallet_getPermissions' && message.requestId === 4)
		assert.deepEqual(permissionsReplies.at(-1)?.result, [])
	})

	test('wallet_getPermissions returns the approved account when signer accounts are cached without an active signer address', async () => {
		installLegacyBackgroundBrowserMock()
		const { handleInterceptedRequest, websiteSocketToString, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateWebsiteAccess, updateTabState } = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x1515151515151515151515151515151515151515n
		const accountString = '0x1515151515151515151515151515151515151515'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(true)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: true }] }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		await updateTabState(socket.tabId, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: undefined }))
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 5, requestSocket: socket },
			method: 'wallet_getPermissions',
		}

		await Promise.race([
			handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus),
			new Promise((_, reject) => setTimeout(() => reject(new Error('wallet_getPermissions did not resolve')), 100)),
		])

		const permissionsReplies = messages.filter((message) => message.method === 'wallet_getPermissions' && message.requestId === 5)
		assert.deepEqual(permissionsReplies.at(-1)?.result, [{
			parentCapability: 'eth_accounts',
			caveats: [{
				type: 'restrictReturnedAccounts',
				value: [accountString],
			}],
			invoker: websiteOrigin,
		}])
	})


	test('settles a provider request during unreadable RPC settings and accepts later requests on the same port', async () => await withSilencedConsole(async () => {
		installLegacyBackgroundBrowserMock()
		const { requireSettingsWithReadableNetwork, handleInterceptedRequest, websiteSocketToString } = await loadModules()
		const { RPC_CONFIGURATION_UNAVAILABLE_MESSAGE } = await import('../../app/ts/utils/rpcConfigurationError.js')
		const { METAMASK_ERROR_PROVIDER_DISCONNECTED } = await import('../../app/ts/utils/constants.js')
		await requireSettingsWithReadableNetwork()
		const stored = await browser.storage.local.get('activeRpcNetwork')
		await browser.storage.local.set({ activeRpcNetwork: 'corrupt' })

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const websiteOrigin = 'https://rpc-unavailable.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const connections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: false, wantsToConnect: false },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const requestChainId = async (requestId: number) => await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId, requestSocket: socket },
			method: 'eth_chainId',
			params: [],
		}, connections, noopPublishRpcConnectionStatus)

		await requestChainId(1)
		assert.equal(messages[0]?.requestId, 1)
		assert.equal(messages[0]?.bridgeRequestSettled, true)
		assert.deepEqual(messages[0]?.error, { code: METAMASK_ERROR_PROVIDER_DISCONNECTED, message: RPC_CONFIGURATION_UNAVAILABLE_MESSAGE })

		await browser.storage.local.set(stored)
		await requestChainId(2)
		assert.equal(messages[1]?.requestId, 2)
		assert.equal(messages[1]?.bridgeRequestSettled, true)
		assert.equal(messages[1]?.result, '0x1')
	}))
})
