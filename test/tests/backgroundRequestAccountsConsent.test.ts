import * as assert from 'node:assert'
import { describe, test } from 'bun:test'
import { confirmedSignerOwnership, createEthereumWithGetBlockCounter, createPort, createRestoringBrowserMockInstaller, loadModules, noopPublishRpcConnectionStatus, waitForInternalWindowMessageDelivery, waitForPortMessageCount } from './backgroundEthAccountsTestHarness.js'

const installBackgroundBrowserMockForTest = createRestoringBrowserMockInstaller()

describe('background eth_requestAccounts address consent', () => {
	test('requires visible address consent after signer discovery for site-approved eth_requestAccounts', async () => {
		installBackgroundBrowserMockForTest()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			getPendingAccessRequests,
			requireSettingsWithReadableNetwork,
			resolveInterceptorAccess,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x5555555555555555555555555555555555555555n
		const accountString = '0x5555555555555555555555555555555555555555'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId, (message) => {
			if (message.method !== 'request_signer_to_eth_requestAccounts') return
			void handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
				interceptorRequest: true,
				interceptorInternalRequest: true,
				usingInterceptorWithoutSigner: false,
				uniqueRequestIdentifier: { requestId: 100, requestSocket: socket },
				method: 'eth_accounts_reply',
				params: [{ signerProviderGeneration: 1, type: 'success', accounts: [accountString], requestAccounts: true }],
			}, websiteTabConnections, noopPublishRpcConnectionStatus)
		})
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 10, requestSocket: socket },
			method: 'eth_requestAccounts',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(messages.filter((message) => message.method === 'request_signer_to_eth_requestAccounts').length, 1)
		assert.equal(messages.some((message) => message.method === 'connect'), false)
		assert.deepEqual(messages.filter((message) => message.method === 'accountsChanged'), [])
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 10), [])
		const pendingRequest = (await getPendingAccessRequests())[0]
		if (pendingRequest === undefined) throw new Error('Missing address access request')
		assert.equal(pendingRequest.requestAccessToAddress?.address, account)
		assert.deepEqual(pendingRequest.signerAccounts, [account])
		assert.deepEqual((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, undefined)

		await resolveInterceptorAccess(simulationServicesOwner, websiteTabConnections, {
			userReply: 'Approved',
			requestAccessToAddress: account,
			originalRequestAccessToAddress: account,
			accessRequestId: pendingRequest.accessRequestId,
		}, noopPublishRpcConnectionStatus)

		assert.deepEqual(messages.filter((message) => message.method === 'accountsChanged').map((message) => message.result), [[accountString]])
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 10).map((message) => message.result), [[accountString]])
		assert.equal((await getPendingAccessRequests()).length, 0)
		assert.deepEqual((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [{ address: account, access: true }])
	})

	test('does not override an explicitly denied address for site-approved eth_requestAccounts', async () => {
		installBackgroundBrowserMockForTest()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			updateTabState,
			getPendingAccessRequests,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x5656565656565656565656565656565656565656n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: account })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: false }] }])
		await updateTabState(1, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 22, requestSocket: socket },
			method: 'eth_requestAccounts',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(messages.some((message) => message.method === 'connect' || message.method === 'accountsChanged'), false)
		assert.equal(messages.filter((message) => message.method === 'eth_requestAccounts' && message.requestId === 22).at(-1)?.error?.code, 4100)
		assert.equal((await getPendingAccessRequests()).length, 0)
	})

	test('does not approve the port before site-approved eth_requestAccounts receives address consent', async () => {
		installBackgroundBrowserMockForTest()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			updateTabState,
			getPendingAccessRequests,
			requireSettingsWithReadableNetwork,
			resolveInterceptorAccess,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const pendingWebsite = Promise.withResolvers<typeof website>()
		const account = 0x5757575757575757575757575757575757575757n
		const accountString = '0x5757575757575757575757575757575757575757'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: account })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])
		await updateTabState(1, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connection = { port, socket, websiteOrigin, approved: false, wantsToConnect: true }
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: connection,
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const requestAccountsPromise = handleInterceptedRequest(port, websiteOrigin, pendingWebsite.promise, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 23, requestSocket: socket },
			method: 'eth_requestAccounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 24, requestSocket: socket },
			method: 'eth_accounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(connection.approved, false)
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 24).map((message) => message.result), [[]])
		assert.equal((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, undefined)

		pendingWebsite.resolve(website)
		await requestAccountsPromise

		const pendingRequest = (await getPendingAccessRequests())[0]
		if (pendingRequest === undefined) throw new Error('Missing address access request')
		assert.equal(pendingRequest.requestAccessToAddress?.address, account)
		assert.equal(connection.approved, false)
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 23), [])
		assert.equal((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, undefined)

		await resolveInterceptorAccess(simulationServicesOwner, websiteTabConnections, {
			userReply: 'Approved',
			requestAccessToAddress: account,
			originalRequestAccessToAddress: account,
			accessRequestId: pendingRequest.accessRequestId,
		}, noopPublishRpcConnectionStatus)

		assert.equal(connection.approved, true)
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 23).map((message) => message.result), [[accountString]])
		assert.deepEqual((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [{ address: account, access: true }])
	})

	test('does not overwrite an address denial made while site-approved eth_requestAccounts is pending', async () => {
		installBackgroundBrowserMockForTest()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			updateTabState,
			requireSettingsWithReadableNetwork,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const pendingWebsite = Promise.withResolvers<typeof website>()
		const account = 0x5858585858585858585858585858585858585858n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: account })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])
		await updateTabState(1, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connection = { port, socket, websiteOrigin, approved: false, wantsToConnect: true }
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: connection,
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const requestAccountsPromise = handleInterceptedRequest(port, websiteOrigin, pendingWebsite.promise, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 25, requestSocket: socket },
			method: 'eth_requestAccounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)

		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: [{ address: account, access: false }] }])
		pendingWebsite.resolve(website)
		await requestAccountsPromise

		assert.equal(connection.approved, false)
		assert.equal(messages.filter((message) => message.method === 'eth_requestAccounts' && message.requestId === 25).at(-1)?.error?.code, 4100)
		assert.deepEqual((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [{ address: account, access: false }])
	})

	test('uses wallet metadata for cached signer address consent when a same-address Gnosis Safe exists', async () => {
		installBackgroundBrowserMockForTest()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			updateTabState,
			updateUserAddressBookEntries,
			getPendingAccessRequests,
			requireSettingsWithReadableNetwork,
			resolveInterceptorAccess,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x6666666666666666666666666666666666666666n
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])
		await updateUserAddressBookEntries(() => [{
			type: 'safe',
			name: 'Same-address Gnosis Safe',
			address: account,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
			safeSignerAddresses: [account],
		}])
		await updateTabState(1, (previousState) => ({
			...previousState,
			signerAccounts: [account],
			activeSigningAddress: undefined,
			signerAccountError: { code: 4900, message: 'Stale signer error' },
		}))

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId)
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 11, requestSocket: socket },
			method: 'eth_requestAccounts',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(messages.some((message) => message.method === 'request_signer_to_eth_requestAccounts'), false)
		assert.equal(messages.some((message) => message.method === 'connect'), false)
		assert.deepEqual(messages.filter((message) => message.method === 'accountsChanged'), [])
		const pendingRequest = (await getPendingAccessRequests())[0]
		if (pendingRequest === undefined) throw new Error('Missing address access request')
		assert.equal(pendingRequest.requestAccessToAddress?.address, account)
		assert.notEqual(pendingRequest.requestAccessToAddress?.type, 'safe')

		await resolveInterceptorAccess(simulationServicesOwner, websiteTabConnections, {
			userReply: 'Approved',
			requestAccessToAddress: account,
			originalRequestAccessToAddress: account,
			accessRequestId: pendingRequest.accessRequestId,
		}, noopPublishRpcConnectionStatus)

		assert.deepEqual(messages.filter((message) => message.method === 'accountsChanged').map((message) => message.result), [['0x6666666666666666666666666666666666666666']])
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 11).at(-1)?.result, ['0x6666666666666666666666666666666666666666'])
		assert.equal((await getPendingAccessRequests()).length, 0)
		assert.deepEqual((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [{ address: account, access: true }])
	})

	test('uses refreshed website access after signer account discovery', async () => {
		installBackgroundBrowserMockForTest()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			getPendingAccessRequests,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const accountString = '0x7777777777777777777777777777777777777777'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId, (message) => {
			if (message.method !== 'request_signer_to_eth_requestAccounts') return
			void (async () => {
				await updateWebsiteAccess(() => [{ website, access: false, addressAccess: undefined }])
				await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
					interceptorRequest: true,
					interceptorInternalRequest: true,
					usingInterceptorWithoutSigner: false,
					uniqueRequestIdentifier: { requestId: 101, requestSocket: socket },
					method: 'eth_accounts_reply',
					params: [{ signerProviderGeneration: 1, type: 'success', accounts: [accountString], requestAccounts: true }],
				}, websiteTabConnections, noopPublishRpcConnectionStatus)
			})()
		})
		const connectionKey = websiteSocketToString(socket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 12, requestSocket: socket },
			method: 'eth_requestAccounts',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		assert.equal(messages.filter((message) => message.method === 'request_signer_to_eth_requestAccounts').length, 1)
		assert.equal(messages.some((message) => message.method === 'connect'), false)
		assert.equal(messages.some((message) => message.method === 'accountsChanged'), false)
		assert.equal((await getPendingAccessRequests()).length, 0)
		const requestAccountsReplies = messages.filter((message) => message.method === 'eth_requestAccounts' && message.requestId === 12)
		assert.equal(requestAccountsReplies.at(-1)?.error?.code, 4100)
		assert.equal(requestAccountsReplies.at(-1)?.error?.message, 'The requested method and/or account has not been authorized by the user.')
	})

	test('keeps sibling connection events when address consent resolves eth_requestAccounts', async () => {
		installBackgroundBrowserMockForTest()
		const {
			handleInterceptedRequest,
			websiteSocketToString,
			changeSimulationMode,
			setUseSignersAddressAsActiveAddress,
			updateWebsiteAccess,
			updateTabState,
			getPendingAccessRequests,
			requireSettingsWithReadableNetwork,
			resolveInterceptorAccess,
		} = await loadModules()
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		const account = 0x6868686868686868686868686868686868686868n
		const accountString = '0x6868686868686868686868686868686868686868'
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: account })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])
		await updateTabState(1, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))

		const socket = { tabId: 1, connectionName: 0n }
		const siblingSocket = { tabId: 1, connectionName: 1n }
		const { port, messages } = createPort(socket.tabId)
		const { port: siblingPort, messages: siblingMessages } = createPort(siblingSocket.tabId, undefined, undefined, siblingSocket.connectionName)
		const connectionKey = websiteSocketToString(socket)
		const siblingConnectionKey = websiteSocketToString(siblingSocket)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[connectionKey]: { port, socket, websiteOrigin, approved: false, wantsToConnect: true },
			[siblingConnectionKey]: { port: siblingPort, socket: siblingSocket, websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 18, requestSocket: socket },
			method: 'eth_requestAccounts',
		}

		await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, request, websiteTabConnections, noopPublishRpcConnectionStatus)

		const pendingRequest = (await getPendingAccessRequests())[0]
		if (pendingRequest === undefined) throw new Error('Missing address access request')
		assert.equal(pendingRequest.requestAccessToAddress?.address, account)
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 18), [])
		assert.deepEqual(siblingMessages.filter((message) => message.method === 'connect' || message.method === 'accountsChanged' || message.method === 'chainChanged'), [])

		await resolveInterceptorAccess(simulationServicesOwner, websiteTabConnections, {
			userReply: 'Approved',
			requestAccessToAddress: account,
			originalRequestAccessToAddress: account,
			accessRequestId: pendingRequest.accessRequestId,
		}, noopPublishRpcConnectionStatus)

		assert.equal((await getPendingAccessRequests()).length, 0)
		const requestLifecycleMessages = messages.filter((message) => message.method === 'connect' || message.method === 'accountsChanged' || message.method === 'chainChanged')
		assert.deepEqual(requestLifecycleMessages.map((message) => message.method), ['accountsChanged'])
		assert.deepEqual(requestLifecycleMessages.map((message) => message.requestId), [18])
		assert.deepEqual(messages.filter((message) => message.method === 'eth_accounts' && message.requestId === 18).at(-1)?.result, [accountString])
		const siblingLifecycleMessages = siblingMessages.filter((message) => message.method === 'connect' || message.method === 'accountsChanged' || message.method === 'chainChanged')
		assert.deepEqual(siblingLifecycleMessages.map((message) => message.method), ['connect', 'accountsChanged', 'chainChanged'])
		assert.deepEqual(siblingLifecycleMessages.map((message) => message.requestId), [undefined, undefined, undefined])
		assert.deepEqual(siblingLifecycleMessages.map((message) => message.result), [['0x1'], [accountString], '0x1'])
		const access = (await requireSettingsWithReadableNetwork()).websiteAccess.find((entry) => entry.website.websiteOrigin === websiteOrigin)
		assert.equal(access?.access, true)
		assert.deepEqual(access?.addressAccess, [{ address: account, access: true }])
	})
})

describe('background eth_requestAccounts while the signer handshake reads accounts', () => {
	const account = 0x5757575757575757575757575757575757575757n
	const accountString = '0x5757575757575757575757575757575757575757'
	const emptyPassiveReply = { type: 'success', accounts: [], requestAccounts: false }

	// Reproduces a page load on a site-approved website: the handshake asks for the already shared accounts, the page asks to connect, and passiveReply answers the handshake while the wallet's connection prompt is still open.
	async function openWalletPromptDuringHandshake(passiveReply: Record<string, unknown>) {
		installBackgroundBrowserMockForTest()
		const modules = await loadModules()
		const { handleInterceptedRequest, websiteSocketToString, changeSimulationMode, setUseSignersAddressAsActiveAddress, updateWebsiteAccess } = modules
		const websiteOrigin = 'https://example.test'
		const website = { websiteOrigin, icon: undefined, title: undefined }
		await changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: undefined })
		await setUseSignersAddressAsActiveAddress(false)
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])

		const socket = { tabId: 1, connectionName: 0n }
		const { port, messages } = createPort(socket.tabId, undefined, 0)
		const websiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const sendSignerMessage = async (requestId: number, method: string, params: readonly unknown[]) => await handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			interceptorInternalRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId, requestSocket: socket },
			method,
			params,
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		const replyWithSignerAccounts = async (requestId: number, reply: Record<string, unknown>) => {
			await sendSignerMessage(requestId, 'eth_accounts_reply', [{ signerProviderGeneration: 1, ...reply }])
			await waitForInternalWindowMessageDelivery()
		}

		await sendSignerMessage(200, 'connected_to_signer', [true, 'MetaMask', 1])
		assert.equal(messages.filter((message) => message.method === 'request_signer_to_eth_accounts').length, 1)
		const requestSettled = handleInterceptedRequest(port, websiteOrigin, website, simulationServicesOwner, socket, {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 10, requestSocket: socket },
			method: 'eth_requestAccounts',
		}, websiteTabConnections, noopPublishRpcConnectionStatus)
		await waitForPortMessageCount(messages, 'request_signer_to_eth_requestAccounts', 1)
		await replyWithSignerAccounts(201, passiveReply)

		return {
			...modules,
			replyWithSignerAccounts,
			requestSettled,
			readPageReplies: () => messages.filter((message) => message.requestId === 10 && message.type === 'result' && message.method !== 'accountsChanged').map(({ method, result, error }) => ({ method, result, errorCode: error?.code })),
			readAccountsChangedCount: () => messages.filter((message) => message.method === 'accountsChanged').length,
			answerAccessDialog: async (userReply: 'Approved' | 'Rejected') => {
				const pendingRequest = (await modules.getPendingAccessRequests())[0]
				if (pendingRequest === undefined) throw new Error('Missing address access request')
				assert.equal(pendingRequest.requestAccessToAddress?.address, account)
				await modules.resolveInterceptorAccess(simulationServicesOwner, websiteTabConnections, {
					userReply,
					requestAccessToAddress: account,
					originalRequestAccessToAddress: account,
					accessRequestId: pendingRequest.accessRequestId,
				}, noopPublishRpcConnectionStatus)
			},
		}
	}

	test.each([
		{ name: 'an empty account list', passiveReply: emptyPassiveReply },
		{ name: 'an error', passiveReply: { type: 'error', requestAccounts: false, error: { code: -32603, message: 'Passive account read failed' } } },
	])('resolves the first request after both approvals when the handshake reads $name', async ({ passiveReply }) => {
		const flow = await openWalletPromptDuringHandshake(passiveReply)
		assert.deepEqual(flow.readPageReplies(), [])
		assert.equal((await flow.getPendingAccessRequests()).length, 0)

		await flow.replyWithSignerAccounts(202, { type: 'success', accounts: [accountString], requestAccounts: true })
		await flow.requestSettled
		assert.deepEqual(flow.readPageReplies(), [])
		assert.equal(flow.readAccountsChangedCount(), 0)

		await flow.answerAccessDialog('Approved')
		assert.deepEqual(flow.readPageReplies(), [{ method: 'eth_accounts', result: [accountString], errorCode: undefined }])
	})

	test('rejects the request without an access dialog when the user rejects the wallet prompt', async () => {
		const flow = await openWalletPromptDuringHandshake(emptyPassiveReply)
		await flow.replyWithSignerAccounts(202, { type: 'error', requestAccounts: true, error: { code: 4001, message: 'User rejected the request.' } })
		await flow.requestSettled

		assert.deepEqual(flow.readPageReplies(), [{ method: 'eth_requestAccounts', result: undefined, errorCode: 4001 }])
		assert.equal(flow.readAccountsChangedCount(), 0)
		assert.equal((await flow.getPendingAccessRequests()).length, 0)
		assert.equal((await flow.requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, undefined)
	})

	test('refuses the request when the wallet answers its prompt without accounts', async () => {
		const flow = await openWalletPromptDuringHandshake(emptyPassiveReply)
		await flow.replyWithSignerAccounts(202, { type: 'success', accounts: [], requestAccounts: true })
		await flow.requestSettled

		assert.deepEqual(flow.readPageReplies(), [{ method: 'eth_requestAccounts', result: undefined, errorCode: 4100 }])
		assert.equal((await flow.getPendingAccessRequests()).length, 0)
	})

	test('refuses the request when the user approves the wallet prompt but rejects the access dialog', async () => {
		const flow = await openWalletPromptDuringHandshake(emptyPassiveReply)
		await flow.replyWithSignerAccounts(202, { type: 'success', accounts: [accountString], requestAccounts: true })
		await flow.requestSettled
		await flow.answerAccessDialog('Rejected')

		assert.deepEqual(flow.readPageReplies(), [{ method: 'eth_requestAccounts', result: undefined, errorCode: 4100 }])
		assert.equal(flow.readAccountsChangedCount(), 0)
		assert.deepEqual((await flow.requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [{ address: account, access: false }])
	})

	test('keeps using accounts the wallet already shares when they arrive before the prompt is answered', async () => {
		const flow = await openWalletPromptDuringHandshake({ type: 'success', accounts: [accountString], requestAccounts: false })
		await flow.requestSettled
		assert.deepEqual(flow.readPageReplies(), [])
		await flow.answerAccessDialog('Approved')
		assert.deepEqual(flow.readPageReplies(), [{ method: 'eth_accounts', result: [accountString], errorCode: undefined }])
	})
})
