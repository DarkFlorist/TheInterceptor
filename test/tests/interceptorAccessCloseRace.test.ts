import { createEthereumWithGetBlockCounter } from './backgroundEthAccountsTestHarness.js'
import * as assert from 'assert'
import { createMockPort } from '../harness/browserMock.js'
import { readProperty } from '../harness/assertions.js'
import { describe, spyOn, test } from 'bun:test'
import type { Settings } from '../../app/ts/types/interceptor-messages.js'
import type { WebsiteTabConnections } from '../../app/ts/types/user-interface-types.js'
import type { InterceptedRequest, WebsiteSocket } from '../../app/ts/utils/requests.js'

type Listener = (id: number) => unknown

// The background module is cached across tests. Preserve its registered listeners while routing them to each test's fresh browser mock.
const registeredWindowRemovedListeners = new Set<Listener>()
const registeredTabRemovedListeners = new Set<Listener>()
let activeWindowRemovedListeners: Listener[] = []
let activeTabRemovedListeners: Listener[] = []
let activeStorageState: Record<string, unknown> = {}
let activePendingAccessClearHook: (() => void) | undefined
let activePendingAccessReadHook: (() => void) | undefined

function installBrowserMock() {
	const storageState: Record<string, unknown> = {}
	activeStorageState = storageState
	activePendingAccessClearHook = undefined
	activePendingAccessReadHook = undefined
	const windowRemovedListeners = [...registeredWindowRemovedListeners]
	const tabRemovedListeners = [...registeredTabRemovedListeners]
	activeWindowRemovedListeners = windowRemovedListeners
	activeTabRemovedListeners = tabRemovedListeners
	const postedMessages: unknown[] = []
	let openedAccessDialog: { readonly type: 'popup' | 'tab', readonly id: number } | undefined

	;(globalThis as typeof globalThis & { browser: typeof globalThis.browser }).browser = {
		runtime: {
			lastError: null,
			async sendMessage() {
				return undefined
			},
			getManifest: () => ({ manifest_version: 3 }),
			onMessage: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
			onConnect: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
		},
		storage: {
			local: {
				async get(keys?: string | string[] | Record<string, unknown> | null) {
					const result = (() => {
						if (keys === undefined || keys === null) return { ...activeStorageState }
						if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => key in activeStorageState).map((key) => [key, activeStorageState[key]]))
						if (typeof keys === 'string') return keys in activeStorageState ? { [keys]: activeStorageState[keys] } : {}
						return Object.fromEntries(Object.entries(keys).map(([key, defaultValue]) => [key, key in activeStorageState ? activeStorageState[key] : defaultValue]))
					})()
					if (Array.isArray(result.pendingInterceptorAccessRequests) && result.pendingInterceptorAccessRequests.length > 0 && activePendingAccessReadHook !== undefined) {
						const hook = activePendingAccessReadHook
						activePendingAccessReadHook = undefined
						hook()
					}
					return result
				},
				async set(items: Record<string, unknown>) {
					Object.assign(activeStorageState, items)
					if (Array.isArray(items.pendingInterceptorAccessRequests) && items.pendingInterceptorAccessRequests.length === 0 && activePendingAccessClearHook !== undefined) {
						const hook = activePendingAccessClearHook
						activePendingAccessClearHook = undefined
						hook()
					}
				},
				async remove(keys: string | string[]) {
					for (const key of Array.isArray(keys) ? keys : [keys]) delete activeStorageState[key]
				},
			},
		},
		tabs: {
			async create() {
				openedAccessDialog = { type: 'tab', id: 1 }
				return { id: 1, windowId: 1, active: true, status: 'complete', favIconUrl: '' }
			},
			async query() { return [] },
			async get(tabId: number) { return { id: tabId, active: true, status: 'complete', favIconUrl: '' } },
			async update() { return undefined },
			async remove() { return undefined },
			onUpdated: { addListener: (_listener: Listener) => undefined, removeListener: (_listener: Listener) => undefined },
			onRemoved: {
				addListener(listener: Listener) {
					registeredTabRemovedListeners.add(listener)
					if (!activeTabRemovedListeners.includes(listener)) activeTabRemovedListeners.push(listener)
				},
				removeListener(listener: Listener) {
					registeredTabRemovedListeners.delete(listener)
					const index = activeTabRemovedListeners.indexOf(listener)
					if (index >= 0) activeTabRemovedListeners.splice(index, 1)
				},
			},
		},
		windows: {
			async create() {
				openedAccessDialog = { type: 'popup', id: 1 }
				return { id: 1, focused: true }
			},
			async get(windowId: number) { return { id: windowId, focused: true } },
			async update() { return undefined },
			async remove() { return undefined },
			onRemoved: {
				addListener(listener: Listener) {
					registeredWindowRemovedListeners.add(listener)
					if (!activeWindowRemovedListeners.includes(listener)) activeWindowRemovedListeners.push(listener)
				},
				removeListener(listener: Listener) {
					registeredWindowRemovedListeners.delete(listener)
					const index = activeWindowRemovedListeners.indexOf(listener)
					if (index >= 0) activeWindowRemovedListeners.splice(index, 1)
				},
			},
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
		declarativeNetRequest: {
			async getDynamicRules() { return [] },
			async getSessionRules() { return [] },
			async updateDynamicRules() { return undefined },
			async updateSessionRules() { return undefined },
		},
	} as unknown as typeof globalThis.browser
	;(globalThis as typeof globalThis & { chrome: { runtime: { id: string } } }).chrome = { runtime: { id: 'test-extension' } }
	;(globalThis as typeof globalThis & { location: Location }).location = { origin: '' } as unknown as Location

	return {
		postedMessages,
		onPendingAccessClear(hook: () => void) {
			activePendingAccessClearHook = hook
		},
		onPendingAccessRead(hook: () => void) {
			activePendingAccessReadHook = hook
		},
		closeAccessDialog() {
			if (openedAccessDialog === undefined) throw new Error('Missing opened access dialog target')
			const listeners = openedAccessDialog.type === 'popup' ? windowRemovedListeners : tabRemovedListeners
			if (listeners.length === 0) throw new Error('Missing access dialog close listener')
			return Promise.all([...listeners].map(async (listener) => await listener(openedAccessDialog.id)))
		},
	}
}

async function loadModules() {
	return {
		...await import('../../app/ts/background/settings.js'),
		...await import('../../app/ts/background/dialogRequestStorage.js'),
		...await import('../../app/ts/background/backgroundUtils.js'),
		...await import('../../app/ts/background/windows/interceptorAccess.js'),
	}
}

describe('interceptor access close handling', () => {
	test('does not emit pre-response connection events when eth_requestAccounts already has access', async () => {
		const browserMock = installBrowserMock()
		const { requestAccessFromUser, websiteSocketToString, changeSimulationMode, updateWebsiteAccess, requireSettingsWithReadableNetwork } = await loadModules()
		const website = { websiteOrigin: 'https://example.test', icon: undefined, title: undefined }
		const account = 0xd8da6bf26964af9d7eed9e03e53415d37aa96045n
		const socket: WebsiteSocket = { tabId: 1, connectionName: 0n }
		const port = { name: '0x0', sender: { tab: { id: socket.tabId } }, postMessage(message: unknown) { browserMock.postedMessages.push(message) } } as unknown as browser.runtime.Port
		const websiteTabConnections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		await updateWebsiteAccess(() => [{ website, access: true, addressAccess: undefined }])
		const request: InterceptedRequest = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 7, requestSocket: socket },
			method: 'eth_requestAccounts',
		}
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		const { getActiveAddressEntryForChain } = await import('../../app/ts/background/metadataUtils.js')
		await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, website, request, undefined, await requireSettingsWithReadableNetwork(), await getActiveAddressEntryForChain(account, 1n), async () => undefined)

		const postedMessages = browserMock.postedMessages as Array<{ method?: string, result?: unknown, requestId?: number }>
		const providerRequestMessages = postedMessages
		assert.deepEqual(providerRequestMessages.map((message) => message.method), ['accountsChanged', 'eth_accounts'])
		assert.deepEqual(providerRequestMessages.map((message) => message.requestId), [7, 7])
		assert.deepEqual(providerRequestMessages[0]?.result, ['0xd8da6bf26964af9d7eed9e03e53415d37aa96045'])
		assert.deepEqual(providerRequestMessages[1]?.result, ['0xd8da6bf26964af9d7eed9e03e53415d37aa96045'])
	})

	test('serializes dialog close cleanup with matching request creation', async () => {
		const browserMock = installBrowserMock()
		const { requestAccessFromUser, getPendingAccessRequests, websiteSocketToString } = await loadModules()
		const website = { websiteOrigin: 'https://example.test', icon: undefined, title: undefined }
		const socket: WebsiteSocket = { tabId: 1, connectionName: 0n }
		const port = { name: '0x0', sender: { tab: { id: socket.tabId } }, postMessage(message: unknown) { browserMock.postedMessages.push(message) } } as unknown as browser.runtime.Port
		const websiteTabConnections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const settings: Settings = {
			activeSimulationAddress: undefined,
			activeSigningAddress: undefined,
			openedPage: { page: 'Home' },
			useSignersAddressAsActiveAddress: false,
			websiteAccess: [],
			simulationMode: true,
			activeRpcNetwork: {
				name: 'Test RPC',
				chainId: 1n,
				httpsRpc: 'https://example.invalid',
				currencyName: 'Ether',
				currencyTicker: 'ETH',
				primary: true,
				minimized: true,
			},
		}
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, website, undefined, undefined, settings, undefined, undefined)

		const request: InterceptedRequest = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_accounts',
		}
		let publishCalls = 0
		let concurrentRequest: Promise<void> | undefined
		browserMock.onPendingAccessClear(() => {
			concurrentRequest = requestAccessFromUser(
				simulationServicesOwner,
				websiteTabConnections,
				socket,
				website,
				request,
				undefined,
				settings,
				undefined,
				async () => {
					publishCalls += 1
				},
			)
		})

		await browserMock.closeAccessDialog()
		if (concurrentRequest === undefined) throw new Error('Concurrent access request was not started')
		await concurrentRequest

		const pendingRequests = await getPendingAccessRequests()
		assert.equal(publishCalls, 0)
		assert.equal(pendingRequests.length, 1)
		assert.equal(pendingRequests[0]?.request?.method, 'eth_accounts')
		await browserMock.closeAccessDialog()
	})

	test('a page reconnecting while its closed access dialog is cleaned up is not told that the request was interrupted', async () => {
		const browserMock = installBrowserMock()
		const { requestAccessFromUser, websiteSocketToString } = await loadModules()
		const website = { websiteOrigin: 'https://example.test', icon: undefined, title: undefined }
		const socket: WebsiteSocket = { tabId: 1, connectionName: 0n }
		const page = createMockPort()
		const websiteTabConnections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port: page.port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const settings: Settings = {
			activeSimulationAddress: undefined,
			activeSigningAddress: undefined,
			openedPage: { page: 'Home' },
			useSignersAddressAsActiveAddress: false,
			websiteAccess: [],
			simulationMode: true,
			activeRpcNetwork: {
				name: 'Test RPC',
				chainId: 1n,
				httpsRpc: 'https://example.invalid',
				currencyName: 'Ether',
				currencyTicker: 'ETH',
				primary: true,
				minimized: true,
			},
		}
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		const request: InterceptedRequest = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_requestAccounts',
		}
		await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, website, request, undefined, settings, undefined, async () => undefined)
		const { recoverAcknowledgedRequest } = await import('../../app/ts/background/dialogRecovery.js')
		let recovery: Promise<void> | undefined
		browserMock.onPendingAccessClear(() => { recovery = recoverAcknowledgedRequest(websiteTabConnections, request.uniqueRequestIdentifier, request.method) })

		await browserMock.closeAccessDialog()
		if (recovery === undefined) throw new Error('The page did not reconnect')
		await recovery

		const errorCodes = page.postedMessages.flatMap((message) => readProperty(message, 'requestId') === 1 ? [readProperty(readProperty(message, 'error'), 'code')] : [])
		assert.deepEqual(errorCodes, [4100])
	})

	test('closing an access dialog left over from an earlier worker answers each request once after this worker took the dialog over', async () => {
		const browserMock = installBrowserMock()
		const { getPendingAccessRequests, requestAccessFromUser, updatePendingAccessRequests, websiteSocketToString } = await loadModules()
		const website = { websiteOrigin: 'https://example.test', icon: undefined, title: undefined }
		const socket: WebsiteSocket = { tabId: 1, connectionName: 0n }
		const page = createMockPort()
		const websiteTabConnections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port: page.port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const settings: Settings = {
			activeSimulationAddress: undefined,
			activeSigningAddress: undefined,
			openedPage: { page: 'Home' },
			useSignersAddressAsActiveAddress: false,
			websiteAccess: [],
			simulationMode: true,
			activeRpcNetwork: {
				name: 'Test RPC',
				chainId: 1n,
				httpsRpc: 'https://example.invalid',
				currencyName: 'Ether',
				currencyTicker: 'ETH',
				primary: true,
				minimized: true,
			},
		}
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		const request: InterceptedRequest = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_requestAccounts',
		}
		await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, website, request, undefined, settings, undefined, async () => undefined)
		// Turn the dialog into one that an earlier worker opened: this worker knows nothing about its window.
		const earlierDialog = { type: 'popup' as const, id: 77 }
		const storedRequests = (await getPendingAccessRequests()).map((pending) => ({ ...pending, popupOrTabId: earlierDialog }))
		await browserMock.closeAccessDialog()
		await updatePendingAccessRequests(async () => storedRequests)
		const messagesBeforeRestart = page.postedMessages.length
		const { recoverDialogWindows } = await import('../../app/ts/background/dialogRecovery.js')
		await recoverDialogWindows(websiteTabConnections)

		const laterWebsite = { ...website, websiteOrigin: 'https://later.example.test' }
		const laterRequest: InterceptedRequest = { ...request, uniqueRequestIdentifier: { requestId: 2, requestSocket: socket } }
		await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, laterWebsite, laterRequest, undefined, settings, undefined, async () => undefined)
		assert.deepEqual((await getPendingAccessRequests()).map(({ popupOrTabId }) => popupOrTabId.id), [77, 77])

		await recoverDialogWindows(websiteTabConnections, earlierDialog)
		await Promise.all([...activeWindowRemovedListeners].map(async (listener) => await listener(earlierDialog.id)))
		const answers = page.postedMessages.slice(messagesBeforeRestart).map((message) => [readProperty(message, 'requestId'), readProperty(readProperty(message, 'error'), 'code')])
		assert.deepEqual(answers, [[1, 4100], [2, 4100]])
		assert.deepEqual(await getPendingAccessRequests(), [])
	})

	test('a request arriving while a closed leftover access dialog is recovered cannot take the dialog over', async () => {
		const browserMock = installBrowserMock()
		const { getPendingAccessRequests, requestAccessFromUser, updatePendingAccessRequests, websiteSocketToString } = await loadModules()
		const website = { websiteOrigin: 'https://example.test', icon: undefined, title: undefined }
		const socket: WebsiteSocket = { tabId: 1, connectionName: 0n }
		const page = createMockPort()
		const websiteTabConnections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port: page.port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const settings: Settings = {
			activeSimulationAddress: undefined,
			activeSigningAddress: undefined,
			openedPage: { page: 'Home' },
			useSignersAddressAsActiveAddress: false,
			websiteAccess: [],
			simulationMode: true,
			activeRpcNetwork: {
				name: 'Test RPC',
				chainId: 1n,
				httpsRpc: 'https://example.invalid',
				currencyName: 'Ether',
				currencyTicker: 'ETH',
				primary: true,
				minimized: true,
			},
		}
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })

		const request: InterceptedRequest = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_requestAccounts',
		}
		await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, website, request, undefined, settings, undefined, async () => undefined)
		// Turn the dialog into one that an earlier worker opened: this worker knows nothing about its window.
		const earlierDialog = { type: 'popup' as const, id: 78 }
		const storedRequests = (await getPendingAccessRequests()).map((pending) => ({ ...pending, popupOrTabId: earlierDialog }))
		await browserMock.closeAccessDialog()
		await updatePendingAccessRequests(async () => storedRequests)
		const messagesBeforeRestart = page.postedMessages.length
		const { recoverDialogWindows } = await import('../../app/ts/background/dialogRecovery.js')
		await recoverDialogWindows(websiteTabConnections)

		const laterWebsite = { ...website, websiteOrigin: 'https://later.example.test' }
		const laterRequest: InterceptedRequest = { ...request, uniqueRequestIdentifier: { requestId: 2, requestSocket: socket } }
		// Pauses the recovery after it decided to answer the earlier request.
		const outboxRead = Promise.withResolvers<void>()
		const resumeRecovery = Promise.withResolvers<void>()
		const read = browser.storage.local.get.bind(browser.storage.local)
		const reads = spyOn(browser.storage.local, 'get').mockImplementation(async (keys) => {
			if (Array.isArray(keys) && keys.includes('pendingTerminalReplies')) {
				outboxRead.resolve()
				await resumeRecovery.promise
			}
			return await read(keys)
		})
		const recovery = recoverDialogWindows(websiteTabConnections, earlierDialog)
		await outboxRead.promise
		const later = requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, laterWebsite, laterRequest, undefined, settings, undefined, async () => undefined)
		// Without the shared lock the later request finishes taking the dialog over here.
		await Promise.race([later, new Promise((resolve) => setTimeout(resolve, 50))])
		const closing = Promise.all([...activeWindowRemovedListeners].map(async (listener) => await listener(earlierDialog.id)))
		resumeRecovery.resolve()
		await Promise.all([recovery, later, closing])
		reads.mockRestore()

		const answers = page.postedMessages.slice(messagesBeforeRestart).map((message) => [readProperty(message, 'requestId'), readProperty(readProperty(message, 'error'), 'code')])
		assert.deepEqual(answers, [[1, -32603]])
		assert.deepEqual((await getPendingAccessRequests()).map(({ request: pending, popupOrTabId }) => [pending?.uniqueRequestIdentifier.requestId, popupOrTabId.id]), [[2, 1]])
		await browserMock.closeAccessDialog()
	})

	test('serializes dialog close cleanup with popup resolution', async () => {
		const browserMock = installBrowserMock()
		const { requestAccessFromUser, resolveInterceptorAccess, websiteSocketToString } = await loadModules()
		const website = { websiteOrigin: 'https://example.test', icon: undefined, title: undefined }
		const socket: WebsiteSocket = { tabId: 1, connectionName: 0n }
		const port = { name: '0x0', sender: { tab: { id: socket.tabId } }, postMessage(message: unknown) { browserMock.postedMessages.push(message) } } as unknown as browser.runtime.Port
		const websiteTabConnections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const settings: Settings = {
			activeSimulationAddress: undefined,
			activeSigningAddress: undefined,
			openedPage: { page: 'Home' },
			useSignersAddressAsActiveAddress: false,
			websiteAccess: [],
			simulationMode: true,
			activeRpcNetwork: {
				name: 'Test RPC',
				chainId: 1n,
				httpsRpc: 'https://example.invalid',
				currencyName: 'Ether',
				currencyTicker: 'ETH',
				primary: true,
				minimized: true,
			},
		}
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const request: InterceptedRequest = {
			interceptorRequest: true,
			usingInterceptorWithoutSigner: false,
			uniqueRequestIdentifier: { requestId: 1, requestSocket: socket },
			method: 'eth_accounts',
		}

		await requestAccessFromUser(simulationServicesOwner, websiteTabConnections, socket, website, request, undefined, settings, undefined, async () => undefined)

		let closeAccessDialog: Promise<unknown> | undefined
		browserMock.onPendingAccessRead(() => {
			closeAccessDialog = Promise.resolve(browserMock.closeAccessDialog())
		})

		await resolveInterceptorAccess(
			simulationServicesOwner,
			websiteTabConnections,
			{ originalRequestAccessToAddress: undefined, requestAccessToAddress: undefined, accessRequestId: 'undefined || https://example.test', userReply: 'Approved' },
			async () => undefined,
		)
		if (closeAccessDialog === undefined) throw new Error('Concurrent access dialog close was not started')
		await closeAccessDialog

		const ethAccountsReplies = browserMock.postedMessages.filter((message): message is { requestId: number, method: string, error?: { code: number } } => {
			return typeof message === 'object' && message !== null && 'requestId' in message && 'method' in message && message.method === 'eth_accounts'
		})
		assert.equal(ethAccountsReplies.length, 1)
		assert.notEqual(ethAccountsReplies[0]?.error?.code, 4100)
	})

	test('prompts another connection after releasing the popup resolution semaphore', async () => {
		installBrowserMock()
		const {
			changeSimulationMode,
			getPendingAccessRequests,
			requestAccessFromUser,
			resolveInterceptorAccess,
			websiteSocketToString,
		} = await loadModules()
		const { getActiveAddressEntryForChain } = await import('../../app/ts/background/metadataUtils.js')
		const account = 0x1234567890123456789012345678901234567890n
		const firstWebsite = { websiteOrigin: 'https://first.example.test', icon: undefined, title: undefined }
		const secondWebsite = { websiteOrigin: 'https://second.example.test', icon: undefined, title: undefined }
		const firstSocket: WebsiteSocket = { tabId: 1, connectionName: 1n }
		const secondSocket: WebsiteSocket = { tabId: 2, connectionName: 2n }
		const createPort = (tabId: number) => ({ name: '0x0', sender: { tab: { id: tabId } }, postMessage() { return undefined } }) as unknown as browser.runtime.Port
		const websiteTabConnections: WebsiteTabConnections = new Map([
			[firstSocket.tabId, { connections: {
				[websiteSocketToString(firstSocket)]: {
					port: createPort(firstSocket.tabId),
					socket: firstSocket,
					websiteOrigin: firstWebsite.websiteOrigin,
					approved: false,
					wantsToConnect: true,
				},
			} }],
			[secondSocket.tabId, { connections: {
				[websiteSocketToString(secondSocket)]: {
					port: createPort(secondSocket.tabId),
					socket: secondSocket,
					websiteOrigin: secondWebsite.websiteOrigin,
					approved: false,
					wantsToConnect: true,
				},
			} }],
		])
		const { ethereum, tokenPriceService, simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		const publishRpcConnectionStatus = async () => undefined
		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: account, activeSigningAddress: undefined })
		const activeAddress = await getActiveAddressEntryForChain(account, 1n)
		const settings: Settings = {
			activeSimulationAddress: account,
			activeSigningAddress: undefined,
			openedPage: { page: 'Home' },
			useSignersAddressAsActiveAddress: false,
			websiteAccess: [],
			simulationMode: true,
			activeRpcNetwork: {
				name: 'Test RPC',
				chainId: 1n,
				httpsRpc: 'https://example.invalid',
				currencyName: 'Ether',
				currencyTicker: 'ETH',
				primary: true,
				minimized: true,
			},
		}

		await requestAccessFromUser(
			simulationServicesOwner,
			websiteTabConnections,
			firstSocket,
			firstWebsite,
			undefined,
			activeAddress,
			settings,
			activeAddress,
			undefined,
		)
		const firstRequest = (await getPendingAccessRequests())[0]
		if (firstRequest === undefined) throw new Error('Missing first access request')

		await Promise.race([
			resolveInterceptorAccess(
				simulationServicesOwner,
				websiteTabConnections,
				{
					userReply: 'Approved',
					requestAccessToAddress: firstRequest.requestAccessToAddress?.address,
					originalRequestAccessToAddress: firstRequest.originalRequestAccessToAddress?.address,
					accessRequestId: firstRequest.accessRequestId,
				},
				publishRpcConnectionStatus,
			),
			new Promise((_, reject) => setTimeout(() => reject(new Error('Access approval did not resolve')), 250)),
		])

		const followUpRequest = (await getPendingAccessRequests()).find((request) => request.website.websiteOrigin === secondWebsite.websiteOrigin)
		if (followUpRequest === undefined) throw new Error('Missing follow-up access request')
		await resolveInterceptorAccess(
			simulationServicesOwner,
			websiteTabConnections,
			{
				userReply: 'Rejected',
				requestAccessToAddress: followUpRequest.requestAccessToAddress?.address,
				originalRequestAccessToAddress: followUpRequest.originalRequestAccessToAddress?.address,
				accessRequestId: followUpRequest.accessRequestId,
			},
			publishRpcConnectionStatus,
		)
	})

	test('closes a tab-backed access dialog through its tab listener', async () => {
		const browserMock = installBrowserMock()
		const { getPendingAccessRequests, requestAccessFromUser, setUseTabsInsteadOfPopup, websiteSocketToString } = await loadModules()
		const website = { websiteOrigin: 'https://tab-dialog.example.test', icon: undefined, title: undefined }
		const socket: WebsiteSocket = { tabId: 1, connectionName: 0n }
		const port = { name: '0x0', sender: { tab: { id: socket.tabId } }, postMessage(message: unknown) { browserMock.postedMessages.push(message) } } as unknown as browser.runtime.Port
		const websiteTabConnections: WebsiteTabConnections = new Map([[socket.tabId, { connections: {
			[websiteSocketToString(socket)]: { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true },
		} }]])
		const settings: Settings = {
			activeSimulationAddress: undefined,
			activeSigningAddress: undefined,
			openedPage: { page: 'Home' },
			useSignersAddressAsActiveAddress: false,
			websiteAccess: [],
			simulationMode: true,
			activeRpcNetwork: {
				name: 'Test RPC',
				chainId: 1n,
				httpsRpc: 'https://example.invalid',
				currencyName: 'Ether',
				currencyTicker: 'ETH',
				primary: true,
				minimized: true,
			},
		}
		await setUseTabsInsteadOfPopup(true)
		try {
			await requestAccessFromUser((() => undefined) as never, websiteTabConnections, socket, website, undefined, undefined, settings, undefined, undefined)
			const pendingRequests = await getPendingAccessRequests()
			assert.equal(pendingRequests.length, 1)
			assert.equal(pendingRequests[0]?.popupOrTabId.type, 'tab')
			await browserMock.closeAccessDialog()
			assert.deepEqual(await getPendingAccessRequests(), [])
		} finally {
			await setUseTabsInsteadOfPopup(false)
		}
	})
})
