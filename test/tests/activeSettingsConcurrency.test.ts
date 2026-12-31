import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'
import * as assert from 'node:assert'
import { afterEach, describe, expect, test } from 'bun:test'
import type { ContactEntry, GnosisSafeEntry } from '../../app/ts/types/addressBookTypes.js'
import type { TabConnection, WebsiteTabConnections } from '../../app/ts/types/user-interface-types.js'
import { ICON_NOT_ACTIVE } from '../../app/ts/utils/constants.js'
import type { RpcEntry } from '../../app/ts/types/rpc.js'
import { createTestSimulationServicesOwner, confirmedSignerOwnership, createDeferredSignal, createEthereumWithGetBlockCounter, createPort, installLegacyBackgroundBrowserMock, loadModules, noopPublishRpcConnectionStatus } from './backgroundEthAccountsTestHarness.js'

const firstAddress: ContactEntry = { type: 'contact', name: 'First address', address: 1n, chainId: 'AllChains', entrySource: 'User', useAsActiveAddress: true, askForAddressAccess: false }
const secondAddress: ContactEntry = { ...firstAddress, name: 'Second address', address: 2n }

// Yield after persistence so the next transition can attempt to overtake unfinished side effects.
function pauseAfterFirstStorageWrite(key: string) {
	const started = createDeferredSignal()
	const originalSet = browser.storage.local.set.bind(browser.storage.local)
	let paused = false
	Object.defineProperty(browser.storage.local, 'set', {
		configurable: true,
		value: async (items: object) => {
			await originalSet(items)
			if (paused || !(key in items)) return
			paused = true
			started.resolve()
			await new Promise((resolve) => setTimeout(resolve, 0))
		},
	})
	return started.promise
}

afterEach(waitForBackgroundTasks)

describe('active settings concurrency', () => {
	test('grants access to a new Gnosis Safe while its background simulation refresh is pending', async () => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const { changeSimulationMode, updateUserAddressBookEntries, updatePendingAccessRequests, resolveInterceptorAccess, getPendingAccessRequests, requireSettingsWithReadableNetwork, updateTabState, websiteSocketToString } = await loadModules()
		await changeSimulationMode({ simulationMode: false, activeSigningAddress: firstAddress.address })
		const selectedAddress: GnosisSafeEntry = { type: 'safe', name: 'Owned Gnosis Safe', address: secondAddress.address, chainId: (await requireSettingsWithReadableNetwork()).activeRpcNetwork.chainId, entrySource: 'User', useAsActiveAddress: true, safeSignerAddresses: [firstAddress.address] }
		await updateTabState(1, previous => ({ ...previous, signerAccounts: [firstAddress.address], signerName: 'MetaMask' }))
		await updateUserAddressBookEntries(() => [firstAddress, selectedAddress])
		const socket = { tabId: 1, connectionName: 0n }
		const website = { websiteOrigin: 'example.test' }
		const { port, messages } = createPort(socket.tabId)
		const connections: WebsiteTabConnections = new Map([[socket.tabId, { ...confirmedSignerOwnership(socket), connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		await updatePendingAccessRequests(async () => [{
			website, socket, accessRequestId: 'access-with-background-refresh', simulationMode: false,
			requestAccessToAddress: selectedAddress, originalRequestAccessToAddress: firstAddress,
			associatedAddresses: [], signerAccounts: [firstAddress.address], signerName: 'MetaMask',
			popupOrTabId: { type: 'popup', id: 1 }, activeAddress: firstAddress.address,
			request: { interceptorRequest: true, usingInterceptorWithoutSigner: false, method: 'eth_requestAccounts', uniqueRequestIdentifier: { requestId: 10, requestSocket: socket } },
		}])
		const getBlockCalls = { count: 0 }
		const { ethereum, simulationServicesOwner } = createEthereumWithGetBlockCounter(getBlockCalls)
		const refreshStarted = createDeferredSignal()
		const releaseRefresh = createDeferredSignal()
		const originalSend = browser.runtime.sendMessage.bind(browser.runtime)
		Object.defineProperty(browser.runtime, 'sendMessage', { configurable: true, value: async (message: { method?: string }) => {
			if (message.method === 'popup_isSimulationVisualizerOpen') {
				refreshStarted.resolve()
				await releaseRefresh.promise
			}
			return await originalSend(message)
		} })
		const approval = resolveInterceptorAccess(simulationServicesOwner, connections, {
			userReply: 'Approved', accessRequestId: 'access-with-background-refresh',
			requestAccessToAddress: secondAddress.address, originalRequestAccessToAddress: firstAddress.address,
		}, noopPublishRpcConnectionStatus)
		let approvalTimeout: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([approval, new Promise<never>((_, reject) => {
				approvalTimeout = setTimeout(() => reject(new Error('Grant Access waited for simulation')), 1000)
			})])
			await refreshStarted.promise
			assert.equal((await getPendingAccessRequests()).length, 0)
			assert.equal((await requireSettingsWithReadableNetwork()).activeSigningSafeAddress, secondAddress.address)
			assert.deepEqual((await requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [{ address: secondAddress.address, access: true }])
			assert.deepEqual(messages.filter(message => message.method === 'eth_accounts' && message.requestId === 10).map(message => message.result), [['0x0000000000000000000000000000000000000002']])
			assert.equal(getBlockCalls.count, 0, 'Approval must not wait for simulation blocks')
			const { getPopupVisualisationForDisplay } = await import('../../app/ts/background/popupVisualisationStorage.js')
			assert.equal((await getPopupVisualisationForDisplay()).simulationResultState, 'invalid')
			assert.ok(runtimeMessages.some(message => message.method === 'popup_simulation_state_changed'))
		} finally {
			clearTimeout(approvalTimeout)
			releaseRefresh.resolve()
			await waitForBackgroundTasks()
		}
	})

	test('publishes concurrent network transitions in persisted order', async () => {
		installLegacyBackgroundBrowserMock()
		const { changeActiveAddressAndChain, requireSettingsWithReadableNetwork, updateUserAddressBookEntries, updateWebsiteAccess, websiteSocketToString } = await loadModules()
		await updateUserAddressBookEntries(() => [firstAddress, secondAddress])
		const websiteOrigin = 'example.test'
		await updateWebsiteAccess(() => [{ website: { websiteOrigin }, access: true }])
		const { port, messages } = createPort(1)
		const socket = { tabId: 1, connectionName: 0n }
		const connections: WebsiteTabConnections = new Map([[1, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const firstRpcWriteStarted = pauseAfterFirstStorageWrite('activeRpcNetwork')
		const previousNetwork = (await requireSettingsWithReadableNetwork()).activeRpcNetwork
		const firstNetwork = {
			...previousNetwork,
			name: 'First network',
			chainId: 10n,
			httpsRpc: 'https://first.invalid',
			primary: false,
		} satisfies RpcEntry
		const secondNetwork = {
			...previousNetwork,
			name: 'Second network',
			chainId: 42161n,
			httpsRpc: 'https://second.invalid',
			primary: false,
		} satisfies RpcEntry
		const resetNetworks: RpcEntry[] = []
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const simulationServicesOwner = createTestSimulationServicesOwner({ ethereum, tokenPriceService }, network => { resetNetworks.push(network); return { ethereum, tokenPriceService } })

		const firstTransition = changeActiveAddressAndChain(simulationServicesOwner, connections, {
			simulationMode: true,
			rpcNetwork: firstNetwork,
			activeAddress: firstAddress.address,
			promptForAccessesIfNeeded: false,
		})
		await firstRpcWriteStarted
		const secondTransition = changeActiveAddressAndChain(simulationServicesOwner, connections, {
			simulationMode: true,
			rpcNetwork: secondNetwork,
			activeAddress: secondAddress.address,
			promptForAccessesIfNeeded: false,
		})
		await Promise.all([firstTransition, secondTransition])

		expect(messages.filter(({ method }) => method === 'chainChanged' || method === 'accountsChanged').map(({ method, result }) => ({ method, result }))).toEqual([
			{ method: 'chainChanged', result: '0xa' },
			{ method: 'accountsChanged', result: ['0x0000000000000000000000000000000000000001'] },
			{ method: 'chainChanged', result: '0xa4b1' },
			{ method: 'accountsChanged', result: ['0x0000000000000000000000000000000000000002'] },
		])
		assert.deepEqual(resetNetworks.map((network) => network.chainId), [firstNetwork.chainId, secondNetwork.chainId])
		assert.equal((await requireSettingsWithReadableNetwork()).activeRpcNetwork.chainId, secondNetwork.chainId)
	})

	test('a selection queued behind an endpoint reset uses the installed services', async () => {
		installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, changeActiveAddressAndChain, requireSettingsWithReadableNetwork } = await loadModules()
		const oldReads = { count: 0 }
		const installedReads = { count: 0 }
		const original = createEthereumWithGetBlockCounter(oldReads)
		const installed = createEthereumWithGetBlockCounter(installedReads)
		const owner = createTestSimulationServicesOwner(original, () => installed)
		const entered = createDeferredSignal()
		const release = createDeferredSignal()
		const originalSend = browser.runtime.sendMessage
		let held = false
		browser.runtime.sendMessage = async message => {
			if (!held && typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_settingsUpdated') {
				held = true
				entered.resolve()
				await release.promise
			}
			if (typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_isSimulationVisualizerOpen') return { method: 'popup_isSimulationVisualizerOpen', data: { isOpen: true } }
			return await originalSend(message)
		}
		const rpcNetwork = { ...(await requireSettingsWithReadableNetwork()).activeRpcNetwork, httpsRpc: 'https://installed.example' }
		const safe: GnosisSafeEntry = { type: 'safe', name: 'Queued Gnosis Safe', address: 3n, chainId: rpcNetwork.chainId, entrySource: 'User', useAsActiveAddress: true, safeSignerAddresses: [firstAddress.address] }
		const first = changeActiveAddressAndChain(owner, new Map(), { simulationMode: true, rpcNetwork })
		try {
			await entered.promise
			const second = activateAddressSelection(owner, new Map(), { type: 'addressBookEntry', entry: safe }, { simulationMode: false, signerAddress: firstAddress.address, promptForAccessesIfNeeded: false })
			release.resolve()
			await Promise.all([first, second])
			await waitForBackgroundTasks()
			assert.equal(oldReads.count, 0)
			assert.ok(installedReads.count > 0)
		} finally {
			release.resolve()
			await first
			browser.runtime.sendMessage = originalSend
		}
	})

	test.each([true, false])('keeps concurrent simulation selections consistent when selecting signer first: %j', async (signerFirst) => {
		installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, requireSettingsWithReadableNetwork } = await loadModules()
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const signerSelection = { type: 'signer', address: firstAddress.address } as const
		const addressSelection = { type: 'addressBookEntry', entry: secondAddress } as const
		const firstWriteStarted = pauseAfterFirstStorageWrite('useSignersAddressAsActiveAddress')
		const options = { simulationMode: true, signerAddress: firstAddress.address, promptForAccessesIfNeeded: false }
		const first = activateAddressSelection(createTestSimulationServicesOwner({ ethereum, tokenPriceService }, () => ({ ethereum, tokenPriceService })), new Map(), signerFirst ? signerSelection : addressSelection, options)
		await firstWriteStarted
		const second = activateAddressSelection(createTestSimulationServicesOwner({ ethereum, tokenPriceService }, () => ({ ethereum, tokenPriceService })), new Map(), signerFirst ? addressSelection : signerSelection, options)
		await Promise.all([first, second])

		const settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeSimulationAddress, signerFirst ? secondAddress.address : firstAddress.address)
		assert.equal(settings.useSignersAddressAsActiveAddress, !signerFirst)
	})

	test.each([true, false])('remembers the final concurrent signing selection when selecting Gnosis Safe first: %j', async (safeFirst) => {
		installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, requireSettingsWithReadableNetwork, getSigningAddressPreferences, updateUserAddressBookEntries } = await loadModules()
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const safe: GnosisSafeEntry = { type: 'safe', name: 'Owned Gnosis Safe', address: 3n, chainId: (await requireSettingsWithReadableNetwork()).activeRpcNetwork.chainId, entrySource: 'User', useAsActiveAddress: true, safeSignerAddresses: [firstAddress.address] }
		await updateUserAddressBookEntries(() => [firstAddress, safe])
		const signerSelection = { type: 'signer', address: firstAddress.address } as const
		const safeSelection = { type: 'addressBookEntry', entry: safe } as const
		const firstWriteStarted = pauseAfterFirstStorageWrite('activeSigningSafeAddress')
		const options = { simulationMode: false, signerAddress: firstAddress.address, promptForAccessesIfNeeded: false }
		const first = activateAddressSelection(createTestSimulationServicesOwner({ ethereum, tokenPriceService }, () => ({ ethereum, tokenPriceService })), new Map(), safeFirst ? safeSelection : signerSelection, options)
		await firstWriteStarted
		const second = activateAddressSelection(createTestSimulationServicesOwner({ ethereum, tokenPriceService }, () => ({ ethereum, tokenPriceService })), new Map(), safeFirst ? signerSelection : safeSelection, options)
		await Promise.all([first, second])

		assert.equal((await requireSettingsWithReadableNetwork()).activeSigningSafeAddress, safeFirst ? undefined : safe.address)
		expect(await getSigningAddressPreferences()).toEqual([safeFirst
			? { signerAddress: firstAddress.address, selection: 'signer' }
			: { signerAddress: firstAddress.address, selection: 'safe', safeAddress: safe.address, chainId: safe.chainId },
		])
	})

	test.each(['signing preference', 'stack storage', 'settings broadcast'])('keeps committed selection visualization coherent when %s fails', async (failurePoint) => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, requireSettingsWithReadableNetwork } = await loadModules()
		const { getLatestUnexpectedError } = await import('../../app/ts/background/errorDiagnosticsStorage.js')
		const { getStoredPopupVisualisationState, setStoredPopupVisualisationState } = await import('../../app/ts/background/popupVisualisationStorage.js')
		const previousVisualisation = { ...await getStoredPopupVisualisationState(), simulationId: 42 }
		await setStoredPopupVisualisationState(previousVisualisation)
		const originalSet = browser.storage.local.set.bind(browser.storage.local)
		const originalSend = browser.runtime.sendMessage.bind(browser.runtime)
		const failure = new Error(`Injected ${ failurePoint } failure`)
		Object.defineProperty(browser.storage.local, 'set', {
			configurable: true,
			value: async (items: object) => {
				if (failurePoint === 'signing preference' && 'signingAddressPreferences' in items) throw failure
				if (failurePoint === 'stack storage' && 'interceptorTransactionStack' in items) throw failure
				await originalSet(items)
			},
		})
		Object.defineProperty(browser.runtime, 'sendMessage', {
			configurable: true,
			value: async (message: { method?: string }) => {
				if (failurePoint === 'settings broadcast' && message.method === 'popup_settingsUpdated') throw failure
				return await originalSend(message)
			},
		})
		try {
			const services = createEthereumWithGetBlockCounter({ count: 0 })
			const network = (await requireSettingsWithReadableNetwork()).activeRpcNetwork
			const transition = activateAddressSelection(createTestSimulationServicesOwner(services), new Map(), { type: 'signer', address: firstAddress.address }, {
				simulationMode: failurePoint === 'stack storage', signerAddress: firstAddress.address, promptForAccessesIfNeeded: false,
				...(failurePoint === 'stack storage' ? { rpcNetwork: { ...network, chainId: network.chainId + 1n } } : {}),
			})
			if (failurePoint === 'settings broadcast') {
				// Broadcast failures already belong to the unexpected-error reporter.
				await transition
				assert.equal((await getLatestUnexpectedError())?.data.message, failure.message)
			} else {
				await assert.rejects(transition, error => error === failure)
				assert.equal(runtimeMessages.some(message => message.method === 'popup_settingsUpdated'), true)
			}
			await waitForBackgroundTasks()
			if (failurePoint === 'stack storage') {
				// The committed chain change installed new services, so their background refresh invalidates the previous chain's view as after any network switch; the unrelated stack failure must not turn that into a failed publication.
				const stored = await getStoredPopupVisualisationState()
				assert.deepEqual({ simulationId: stored.simulationId, simulationUpdatingState: stored.simulationUpdatingState, simulationResultState: stored.simulationResultState }, { simulationId: 43, simulationUpdatingState: 'updating', simulationResultState: 'invalid' })
			} else {
				// External-wallet signing shows no stack, so nothing refreshes and the cached view stays.
				assert.deepEqual(await getStoredPopupVisualisationState(), previousVisualisation)
				assert.equal(runtimeMessages.some(message => message.method === 'popup_simulation_state_changed'), false)
			}
		} finally {
			Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: originalSet })
			Object.defineProperty(browser.runtime, 'sendMessage', { configurable: true, value: originalSend })
		}
	})

	test.each([false, true])('requests a refresh for a committed Gnosis Safe selection when storing its preference fails (endpoint changed: %s)', async (endpointChanged) => {
		installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, requireSettingsWithReadableNetwork, updateUserAddressBookEntries } = await loadModules()
		const { activeRpcNetwork } = await requireSettingsWithReadableNetwork()
		if (activeRpcNetwork.httpsRpc === undefined) throw new Error('Expected a configured RPC')
		const safe: GnosisSafeEntry = { type: 'safe', name: 'Owned Gnosis Safe', address: 3n, chainId: activeRpcNetwork.chainId, entrySource: 'User', useAsActiveAddress: true, safeSignerAddresses: [firstAddress.address] }
		await updateUserAddressBookEntries(() => [firstAddress, safe])
		const previousServices = createEthereumWithGetBlockCounter({ count: 0 }, { rpcNetwork: activeRpcNetwork })
		const replacementServices = createEthereumWithGetBlockCounter({ count: 0 })
		const refreshes: { readonly usesReplacement: boolean, readonly status: string }[] = []
		const owner = createTestSimulationServicesOwner(previousServices, () => replacementServices, async (services, outcome) => { refreshes.push({ usesReplacement: services.ethereum === replacementServices.ethereum, status: outcome.status }) })
		const failure = new Error('Injected signing preference failure')
		const originalSet = browser.storage.local.set.bind(browser.storage.local)
		Object.defineProperty(browser.storage.local, 'set', {
			configurable: true,
			value: async (items: object) => {
				if ('signingAddressPreferences' in items) throw failure
				await originalSet(items)
			},
		})
		try {
			await assert.rejects(activateAddressSelection(owner, new Map(), { type: 'addressBookEntry', entry: safe }, {
				simulationMode: false, signerAddress: firstAddress.address, promptForAccessesIfNeeded: false,
				...(endpointChanged ? { rpcNetwork: { ...activeRpcNetwork, httpsRpc: 'https://other-endpoint.example' } } : {}),
			}), error => error === failure)
			assert.equal((await requireSettingsWithReadableNetwork()).activeSigningSafeAddress, safe.address)
			// The refresh runs on the services of the committed endpoint.
			assert.deepEqual(refreshes, [{ usesReplacement: endpointChanged, status: 'failed' }])
		} finally {
			Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: originalSet })
		}
	})

	test('retains committed Gnosis Safe preferences and invalidates the popup after provider reset failure', async () => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, requireSettingsWithReadableNetwork, getSigningAddressPreferences, updateUserAddressBookEntries } = await loadModules()
		const { getPopupVisualisationForDisplay } = await import('../../app/ts/background/popupVisualisationStorage.js')
		const safe: GnosisSafeEntry = { type: 'safe', name: 'Owned Gnosis Safe', address: 3n, chainId: (await requireSettingsWithReadableNetwork()).activeRpcNetwork.chainId, entrySource: 'User', useAsActiveAddress: true, safeSignerAddresses: [firstAddress.address] }
		await updateUserAddressBookEntries(() => [firstAddress, safe])
		const counter = { count: 0 }
		const services = createEthereumWithGetBlockCounter(counter)
		const rpcNetwork = { ...(await requireSettingsWithReadableNetwork()).activeRpcNetwork, httpsRpc: 'https://failed-install.example' }
		const failure = new Error('Injected provider reset failure')
		await assert.rejects(activateAddressSelection(createTestSimulationServicesOwner({ ethereum: services.ethereum, tokenPriceService: services.tokenPriceService }, () => { throw failure }), new Map(), { type: 'addressBookEntry', entry: safe }, {
			simulationMode: false, signerAddress: firstAddress.address, rpcNetwork, promptForAccessesIfNeeded: false,
		}), error => error === failure)
		assert.equal((await requireSettingsWithReadableNetwork()).activeSigningSafeAddress, safe.address)
		assert.deepEqual(await getSigningAddressPreferences(), [{ signerAddress: firstAddress.address, selection: 'safe', safeAddress: safe.address, chainId: safe.chainId }])
		const visualisation = await getPopupVisualisationForDisplay()
		assert.equal(visualisation.simulationUpdatingState, 'failed')
		assert.equal(visualisation.simulationResultState, 'invalid')
		assert.equal(visualisation.simulationState.kind, 'passthrough')
		assert.equal(counter.count, 0, 'Failure handling must not simulate on the old provider')
		assert.equal(runtimeMessages.some(message => message.method === 'popup_simulation_state_changed'), true)
		assert.equal(runtimeMessages.some(message => message.method === 'popup_settingsUpdated'), true)
	})

	test('settles an address change that prompts for access alongside an approval that selects another address', async () => {
		installLegacyBackgroundBrowserMock()
		const { changeActiveAddressAndChain, changeSimulationMode, requireSettingsWithReadableNetwork, updateUserAddressBookEntries, websiteSocketToString, requestAccessFromUser, getPendingAccessRequests, resolveInterceptorAccess } = await loadModules()
		const originalAddress = { ...firstAddress, askForAddressAccess: true }
		const selectedAddress = { ...secondAddress, askForAddressAccess: true }
		await updateUserAddressBookEntries(() => [originalAddress, selectedAddress])
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: originalAddress.address })
		const websiteOrigin = 'example.test'
		const socket = { tabId: 1, connectionName: 0n }
		const { port } = createPort(socket.tabId)
		const connections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		await requestAccessFromUser(simulationServicesOwner, connections, socket, { websiteOrigin }, undefined, originalAddress, await requireSettingsWithReadableNetwork(), originalAddress, undefined)
		const pending = (await getPendingAccessRequests())[0]
		if (pending === undefined) throw new Error('Missing pending access request')

		const approvalHasDialogLock = createDeferredSignal()
		const releaseApproval = createDeferredSignal()
		const originalGet = browser.storage.local.get.bind(browser.storage.local)
		let paused = false
		Object.defineProperty(browser.storage.local, 'get', {
			configurable: true,
			value: async (...args: Parameters<typeof browser.storage.local.get>) => {
				const result = await originalGet(...args)
				const keys = args[0]
				if (!paused && Array.isArray(keys) && keys.includes('pendingInterceptorAccessRequests')) {
					paused = true
					approvalHasDialogLock.resolve()
					await releaseApproval.promise
				}
				return result
			},
		})
		const approval = resolveInterceptorAccess(simulationServicesOwner, connections, {
			userReply: 'Approved',
			accessRequestId: pending.accessRequestId,
			originalRequestAccessToAddress: originalAddress.address,
			requestAccessToAddress: selectedAddress.address,
		}, noopPublishRpcConnectionStatus)
		await approvalHasDialogLock.promise
		const transitionStarted = pauseAfterFirstStorageWrite('independentActiveSimulationAddress')
		const transition = changeActiveAddressAndChain(simulationServicesOwner, connections, { simulationMode: true, activeAddress: originalAddress.address })
		await transitionStarted
		// Let the transition reach access prompting while the approval still owns the dialog lock.
		await new Promise((resolve) => setTimeout(resolve, 0))
		releaseApproval.resolve()
		let timeout: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				Promise.all([approval, transition]),
				new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Active settings and access approval deadlocked')), 1000) }),
			])
		} finally {
			clearTimeout(timeout)
			Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: originalGet })
		}
		const settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeSimulationAddress, selectedAddress.address)
		const access = settings.websiteAccess.find((entry) => entry.website.websiteOrigin === websiteOrigin)
		assert.equal(access?.access, true)
		expect(access?.addressAccess).toEqual([{ address: selectedAddress.address, access: true }])
		expect(await getPendingAccessRequests()).toEqual([])
	})

	test.each(['direct', 'selection'])('reports a failed access prompt without rejecting a persisted %s address change', async (entryPoint) => {
		installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, changeActiveAddressAndChain, requireSettingsWithReadableNetwork, getLatestUnexpectedError, updateUserAddressBookEntries, websiteSocketToString } = await loadModules()
		const selectedAddress = { ...secondAddress, askForAddressAccess: true }
		await updateUserAddressBookEntries(() => [selectedAddress])
		const socket = { tabId: 1, connectionName: 0n }
		const { port } = createPort(socket.tabId)
		const connections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'example.test', approved: false, wantsToConnect: true },
		} }]])
		Object.defineProperty(browser.windows, 'create', {
			configurable: true,
			value: async () => { throw new Error('Access popup failed to open') },
		})
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		if (entryPoint === 'direct') {
			await changeActiveAddressAndChain(simulationServicesOwner, connections, { simulationMode: true, activeAddress: selectedAddress.address })
		} else {
			await activateAddressSelection(simulationServicesOwner, connections, { type: 'addressBookEntry', entry: selectedAddress }, { simulationMode: true, signerAddress: undefined })
		}
		assert.equal((await requireSettingsWithReadableNetwork()).activeSimulationAddress, selectedAddress.address)
		await waitForBackgroundTasks()
		assert.equal((await getLatestUnexpectedError())?.data.message, 'Access popup failed to open')
	})

	test.each([1, 2])('continues prompting after a failure when the next connection is in tab %j', async (secondTabId) => {
		installLegacyBackgroundBrowserMock()
		const { changeActiveAddressAndChain, getLatestUnexpectedError, updateUserAddressBookEntries, websiteSocketToString, getPendingAccessRequests, resolveInterceptorAccess } = await loadModules()
		const selectedAddress = { ...secondAddress, askForAddressAccess: true }
		await updateUserAddressBookEntries(() => [selectedAddress])
		const connections: WebsiteTabConnections = new Map()
		for (const [tabId, connectionName, websiteOrigin] of [[1, 0n, 'first.test'], [secondTabId, 1n, 'second.test']] as const) {
			const socket = { tabId, connectionName }
			const { port } = createPort(tabId, undefined, undefined, connectionName)
			const tab: TabConnection = connections.get(tabId) ?? { connections: {} }
			tab.connections[websiteSocketToString(socket)] = { port, socket, websiteOrigin, approved: false, wantsToConnect: true }
			connections.set(tabId, tab)
		}
		const originalCreate = browser.windows.create.bind(browser.windows)
		let promptAttempts = 0
		Object.defineProperty(browser.windows, 'create', {
			configurable: true,
			value: async (...args: Parameters<typeof browser.windows.create>) => {
				promptAttempts += 1
				if (promptAttempts === 1) throw new Error('First connection prompt failed')
				return await originalCreate(...args)
			},
		})
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		await changeActiveAddressAndChain(simulationServicesOwner, connections, { simulationMode: true, activeAddress: selectedAddress.address })
		await waitForBackgroundTasks()
		const pending = await getPendingAccessRequests()
		try {
			assert.equal(promptAttempts, 2)
			assert.equal((await getLatestUnexpectedError())?.data.message, 'First connection prompt failed')
			expect(pending.map((request) => request.website.websiteOrigin)).toEqual(['second.test'])
		} finally {
			// Close the successful prompt so the shared dialog state cannot leak into another test.
			for (const request of pending) {
				await resolveInterceptorAccess(simulationServicesOwner, connections, {
					userReply: 'noResponse', accessRequestId: request.accessRequestId,
					originalRequestAccessToAddress: selectedAddress.address, requestAccessToAddress: selectedAddress.address,
				}, noopPublishRpcConnectionStatus)
			}
		}
	})

	test('a slow icon refresh does not block the next address change or leave stale toolbar state', async () => {
		installLegacyBackgroundBrowserMock()
		const { changeActiveAddressAndChain, requireSettingsWithReadableNetwork, updateUserAddressBookEntries, updateWebsiteAccess, websiteSocketToString, getTabState, updateTabState } = await loadModules()
		await updateUserAddressBookEntries(() => [firstAddress, { ...secondAddress, askForAddressAccess: true }])
		const websiteOrigin = 'example.test'
		await updateWebsiteAccess(() => [{ website: { websiteOrigin }, access: true }])
		await updateTabState(1, previous => ({ ...previous, website: { websiteOrigin, icon: undefined, title: undefined } }))
		const secondAccountPublished = createDeferredSignal()
		const { port } = createPort(1, (message) => {
			if (message.method === 'accountsChanged' && Array.isArray(message.result) && message.result.length === 0) secondAccountPublished.resolve()
		})
		const socket = { tabId: 1, connectionName: 0n }
		const connections: WebsiteTabConnections = new Map([[1, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true },
		} }]])
		const iconStarted = createDeferredSignal()
		const releaseIcon = createDeferredSignal()
		const originalSetIcon = browser.action.setIcon.bind(browser.action)
		let lastIcon: unknown
		let lastTitle: string | undefined
		Object.defineProperty(browser.action, 'setTitle', {
			configurable: true,
			value: async (details: Parameters<typeof browser.action.setTitle>[0]) => { lastTitle = details.title },
		})
		let paused = false
		Object.defineProperty(browser.action, 'setIcon', {
			configurable: true,
			value: async (...args: Parameters<typeof browser.action.setIcon>) => {
				if (!paused) {
					paused = true
					iconStarted.resolve()
					await releaseIcon.promise
				}
				lastIcon = args[0].path
				return await originalSetIcon(...args)
			},
		})
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const first = changeActiveAddressAndChain(simulationServicesOwner, connections, { simulationMode: true, activeAddress: firstAddress.address, promptForAccessesIfNeeded: false })
		await iconStarted.promise
		const second = changeActiveAddressAndChain(simulationServicesOwner, connections, { simulationMode: true, activeAddress: secondAddress.address, promptForAccessesIfNeeded: false })
		let timeout: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				secondAccountPublished.promise,
				new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Icon refresh blocked the next settings transition')), 1000) }),
			])
			assert.equal((await requireSettingsWithReadableNetwork()).activeSimulationAddress, secondAddress.address)
			// Let any unqueued second icon update finish before the first browser call resumes.
			await new Promise((resolve) => setTimeout(resolve, 0))
		} finally {
			clearTimeout(timeout)
			releaseIcon.resolve()
			await Promise.all([first, second])
			await waitForBackgroundTasks()
		}
		const expectedTitle = 'example.test has PENDING access request for Second address!'
		expect(lastIcon).toEqual({ 128: ICON_NOT_ACTIVE })
		assert.equal(lastTitle, expectedTitle)
		expect((await getTabState(1)).tabIconDetails).toEqual({ icon: ICON_NOT_ACTIVE, iconReason: expectedTitle })
	})

	test.each(['immediate', 'staged'])('%s access updates prompt for the latest address rather than the reconciliation snapshot', async (completion) => {
		installLegacyBackgroundBrowserMock()
		const { changeSimulationMode, requireSettingsWithReadableNetwork, updateUserAddressBookEntries, websiteSocketToString, reconcileWebsiteApprovalAccesses, startWebsiteAccessUiUpdateInBackground, updateWebsiteApprovalAccesses, getPendingAccessRequests, resolveInterceptorAccess } = await loadModules()
		const originalAddress = { ...firstAddress, askForAddressAccess: true }
		const selectedAddress = { ...secondAddress, askForAddressAccess: true }
		await updateUserAddressBookEntries(() => [originalAddress, selectedAddress])
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: originalAddress.address })
		const snapshot = await requireSettingsWithReadableNetwork()
		const socket = { tabId: 1, connectionName: 0n }
		const { port } = createPort(1)
		const connections: WebsiteTabConnections = new Map([[1, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'example.test', approved: false, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		if (completion === 'staged') {
			const update = await reconcileWebsiteApprovalAccesses(connections, snapshot)
			await changeSimulationMode({ simulationMode: true, activeSimulationAddress: selectedAddress.address })
			startWebsiteAccessUiUpdateInBackground(simulationServicesOwner, connections, update, true)
		} else {
			await changeSimulationMode({ simulationMode: true, activeSimulationAddress: selectedAddress.address })
			await updateWebsiteApprovalAccesses(simulationServicesOwner, connections, snapshot, true)
		}
		await waitForBackgroundTasks()
		const pending = await getPendingAccessRequests()
		try {
			expect(pending.map((request) => request.requestAccessToAddress?.address)).toEqual([selectedAddress.address])
		} finally {
			for (const request of pending) {
				await resolveInterceptorAccess(simulationServicesOwner, connections, {
					userReply: 'noResponse', accessRequestId: request.accessRequestId,
					originalRequestAccessToAddress: selectedAddress.address, requestAccessToAddress: selectedAddress.address,
				}, noopPublishRpcConnectionStatus)
			}
		}
	})

	test('rejects an invalid signing selection before changing stored settings', async () => {
		installLegacyBackgroundBrowserMock()
		const { activateAddressSelection } = await loadModules()
		const before = await browser.storage.local.get()
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		await assert.rejects(activateAddressSelection(simulationServicesOwner, new Map(), { type: 'addressBookEntry', entry: secondAddress }, {
			simulationMode: false, signerAddress: firstAddress.address,
		}), /Signing mode can only activate the external signer or an owned Gnosis Safe/u)
		expect(await browser.storage.local.get()).toEqual(before)
	})

	test.each(['direct', 'selection'])('completes access UI after a persisted %s transition throws', async (entryPoint) => {
		installLegacyBackgroundBrowserMock()
		const { activateAddressSelection, changeActiveAddressAndChain, requireSettingsWithReadableNetwork, getTabState, updateTabState, updateUserAddressBookEntries, websiteSocketToString, getPendingAccessRequests, resolveInterceptorAccess } = await loadModules()
		const selectedAddress = { ...secondAddress, askForAddressAccess: true }
		await updateUserAddressBookEntries(() => [selectedAddress])
		await updateTabState(1, previous => ({ ...previous, website: { websiteOrigin: 'example.test', icon: undefined, title: undefined } }))
		const socket = { tabId: 1, connectionName: 0n }
		const { port } = createPort(1)
		const connections: WebsiteTabConnections = new Map([[1, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'example.test', approved: false, wantsToConnect: true },
		} }]])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const rpcNetwork = { ...(await requireSettingsWithReadableNetwork()).activeRpcNetwork, httpsRpc: 'https://replacement.invalid' }
		const failure = new Error('Service reset failed after settings persisted')
		const failReset = createTestSimulationServicesOwner({ ethereum, tokenPriceService }, () => { throw failure })
		const transition = entryPoint === 'direct'
			? changeActiveAddressAndChain(failReset, connections, { simulationMode: true, activeAddress: selectedAddress.address, rpcNetwork })
			: activateAddressSelection(failReset, connections, { type: 'addressBookEntry', entry: selectedAddress }, { simulationMode: true, signerAddress: undefined, rpcNetwork })
		await assert.rejects(transition, (error: unknown) => error === failure)
		await waitForBackgroundTasks()
		const pending = await getPendingAccessRequests()
		try {
			assert.equal((await requireSettingsWithReadableNetwork()).activeSimulationAddress, selectedAddress.address)
			expect(pending.map((request) => request.requestAccessToAddress?.address)).toEqual([selectedAddress.address])
			expect((await getTabState(1)).tabIconDetails).toEqual({ icon: ICON_NOT_ACTIVE, iconReason: 'example.test has PENDING access request for Second address!' })
		} finally {
			for (const request of pending) {
				await resolveInterceptorAccess(simulationServicesOwner, connections, {
					userReply: 'noResponse', accessRequestId: request.accessRequestId,
					originalRequestAccessToAddress: selectedAddress.address, requestAccessToAddress: selectedAddress.address,
				}, noopPublishRpcConnectionStatus)
			}
		}
	})
})
