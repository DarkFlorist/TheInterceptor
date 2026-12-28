// This suite covers access grants and access-prompt resolution through the current website-access API; other provider routing cases live in backgroundProviderMethodRouting.test.ts.
import * as assert from 'assert'
import { afterEach, describe, spyOn, test } from 'bun:test'
import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'
import { createTestSimulationServicesOwner, confirmedSignerOwnership, createEthereumWithGetBlockCounter, createPort, installLegacyBackgroundBrowserMock, loadModules, noopPublishRpcConnectionStatus } from './backgroundEthAccountsTestHarness.js'

// Finish access prompts and refreshes before another test replaces the browser mock.
afterEach(waitForBackgroundTasks)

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
})
