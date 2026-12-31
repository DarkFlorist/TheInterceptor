import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { ICON_ACCESS_DENIED, ICON_NOT_ACTIVE, ICON_SIMULATING } from '../../app/ts/utils/constants.js'
import { getNetworkWithoutRpcWarningText } from '../../app/ts/utils/networkWithoutRpcUi.js'

type BrowserStorageState = Record<string, unknown>
type MockTab = {
	id: number
	url: string
	status: 'complete' | 'loading'
	title?: string
	favIconUrl?: string
}

function installBrowserMock(tabs: readonly MockTab[]) {
	const storageState: BrowserStorageState = {}
	const tabsById = new Map(tabs.map((tab) => [tab.id, tab]))
	const setIconCalls: browser.action._SetIconDetails[] = []
	const setTitleCalls: browser.action._SetTitleDetails[] = []
	const dynamicRules: { readonly id: number, readonly condition: { readonly initiatorDomains?: readonly string[] } }[] = []

	globalThis.browser = {
		runtime: {
			lastError: null,
			async sendMessage() {
				return undefined
			},
			getManifest: () => ({ manifest_version: 3 }),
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
					Object.assign(storageState, items)
				},
				async remove(keys: string | string[]) {
					for (const key of Array.isArray(keys) ? keys : [keys]) delete storageState[key]
				},
			},
		},
		scripting: {
			async getRegisteredContentScripts() { return [] },
			async registerContentScripts() { return undefined },
			async updateContentScripts() { return undefined },
			async unregisterContentScripts() { return undefined },
		},
		tabs: {
			async query() { return [] },
			async get(tabId: number) {
				const tab = tabsById.get(tabId)
				if (tab === undefined) throw new Error(`No tab with id ${ tabId }`)
				return tab
			},
			async update() { return undefined },
			async reload() { return undefined },
			onUpdated: { addListener: () => undefined, removeListener: () => undefined },
			onRemoved: { addListener: () => undefined, removeListener: () => undefined },
		},
		windows: {
			async get() { return undefined },
			async update() { return undefined },
		},
		action: {
			async setIcon(details: browser.action._SetIconDetails) {
				setIconCalls.push(details)
				return undefined
			},
			async setTitle(details: browser.action._SetTitleDetails) {
				setTitleCalls.push(details)
				return undefined
			},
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
			async getDynamicRules() { return [...dynamicRules] },
			async getSessionRules() { return [] },
			async updateDynamicRules(update: { readonly removeRuleIds?: readonly number[], readonly addRules?: readonly { readonly id: number, readonly condition: { readonly initiatorDomains?: readonly string[] } }[] }) {
				const remaining = dynamicRules.filter((rule) => update.removeRuleIds?.includes(rule.id) !== true)
				dynamicRules.splice(0, dynamicRules.length, ...remaining, ...(update.addRules ?? []))
			},
			async updateSessionRules() { return undefined },
		},
		webRequest: {
			onBeforeRequest: {
				addListener: () => undefined,
				removeListener: () => undefined,
			},
		},
	} as typeof globalThis.browser
	globalThis.chrome = { runtime: { id: 'test-extension' } }

	return { setIconCalls, setTitleCalls }
}

async function loadModules() {
	return {
		...await import('../../app/ts/background/accessManagement.js'),
		...await import('../../app/ts/background/requestBlocking.js'),
		...await import('../../app/ts/background/backgroundUtils.js'),
		...await import('../../app/ts/background/iconHandler.js'),
		...await import('../../app/ts/background/settings.js'),
		...await import('../../app/ts/background/popupMessageHandlers.js'),
		...await import('../../app/ts/background/tabStorage.js'),
		...await import('../../app/ts/background/websiteTabConnections.js'),
		...await import('../../app/ts/background/signerStateOwnership.js'),
	}
}

function createPort(tabId: number) {
	return {
		name: '0x0',
		sender: { tab: { id: tabId } },
		postMessage: () => undefined,
	} as browser.runtime.Port
}

async function flushAsyncWork() {
	await Promise.resolve()
	await Promise.resolve()
	await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('extension icon deduping', () => {
	test('setIcon runs on the first state change and not on an identical follow-up update', async () => {
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { changeSimulationMode, updateExtensionIcon, updateTabState } = await loadModules()

		await changeSimulationMode({ simulationMode: false, activeSigningAddress: undefined })
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			tabIconDetails: {
				icon: ICON_SIMULATING,
				iconReason: 'The Interceptor simulates your sent transactions.',
			},
		}))

		await updateExtensionIcon(1, 0)
		assert.equal(setIconCalls.length, 1)
		assert.equal(setTitleCalls.length, 1)

		await updateExtensionIcon(1, 0)
		assert.equal(setIconCalls.length, 1)
		assert.equal(setTitleCalls.length, 1)
	})

	test('title-only icon updates skip setIcon', async () => {
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { changeSimulationMode, updateExtensionIcon, updateTabState } = await loadModules()

		await changeSimulationMode({ simulationMode: false, activeSigningAddress: undefined })
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			tabIconDetails: {
				icon: ICON_NOT_ACTIVE,
				iconReason: 'Old reason',
			},
		}))

		await updateExtensionIcon(1, 0)
		assert.equal(setIconCalls.length, 0)
		assert.equal(setTitleCalls.length, 1)
		assert.equal(setTitleCalls[0]?.title, 'No active address selected.')
	})

	test('icon-only updates skip setTitle', async () => {
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { changeSimulationMode, updateExtensionIcon, updateTabState } = await loadModules()

		await changeSimulationMode({ simulationMode: false, activeSigningAddress: undefined })
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			tabIconDetails: {
				icon: ICON_SIMULATING,
				iconReason: 'No active address selected.',
			},
		}))

		await updateExtensionIcon(1, 0)
		assert.equal(setIconCalls.length, 1)
		assert.equal(setTitleCalls.length, 0)
		assert.deepEqual(setIconCalls[0]?.path, { 128: ICON_NOT_ACTIVE })
	})

	test('blocked websites with denied access keep the plain denied icon', async () => {
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { updateDeclarativeNetRequestBlocks, updateExtensionIcon, updateTabState, updateWebsiteAccess } = await loadModules()

		await updateWebsiteAccess(() => [{
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			addressAccess: undefined,
			access: false,
			declarativeNetRequestBlockMode: 'block-all',
		}])
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			tabIconDetails: {
				icon: ICON_SIMULATING,
				iconReason: 'The Interceptor simulates your sent transactions.',
			},
		}))

		await updateDeclarativeNetRequestBlocks(new Map())
		await updateExtensionIcon(1, 0)

		assert.deepEqual(setIconCalls.at(-1)?.path, { 128: ICON_ACCESS_DENIED })
		assert.match(setTitleCalls.at(-1)?.title ?? '', /DENIED.*blocking external requests/u)
	})

	test('access refresh collapses duplicate icon recomputations for the same tab', async () => {
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { changeSimulationMode, requireSettingsWithReadableNetwork, updateTabState, updateWebsiteApprovalAccesses } = await loadModules()

		await changeSimulationMode({ simulationMode: false, activeSigningAddress: undefined })
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			tabIconDetails: {
				icon: ICON_SIMULATING,
				iconReason: 'The Interceptor simulates your sent transactions.',
			},
		}))

		const port = createPort(1)
		const websiteTabConnections = new Map([
			[1, {
				connections: {
					first: { port, socket: { tabId: 1, connectionName: 0n }, websiteOrigin: 'example.test', approved: false, wantsToConnect: false },
					second: { port, socket: { tabId: 1, connectionName: 1n }, websiteOrigin: 'example.test', approved: false, wantsToConnect: false },
				},
			}],
		])

		await updateWebsiteApprovalAccesses(
			undefined,
			websiteTabConnections,
			await requireSettingsWithReadableNetwork(),
			true,
		)
		await flushAsyncWork()

		assert.equal(setIconCalls.length, 1)
		assert.equal(setTitleCalls.length, 1)
	})

	test('website access of an iframe does not change the icon of the page around it', async () => {
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { requireSettingsWithReadableNetwork, updateTabState, updateWebsiteAccess, updateWebsiteApprovalAccesses } = await loadModules()
		await updateWebsiteAccess(() => [{ website: { websiteOrigin: 'embedded.test', icon: undefined, title: undefined }, addressAccess: undefined, access: false }])
		await updateTabState(1, (previousState) => ({ ...previousState, website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' } }))
		const connection = (connectionName: bigint, websiteOrigin: string) => ({ port: createPort(1), socket: { tabId: 1, connectionName }, websiteOrigin, approved: false, wantsToConnect: false })

		await updateWebsiteApprovalAccesses(
			undefined,
			new Map([[1, { connections: { page: connection(0n, 'example.test'), iframe: connection(1n, 'embedded.test') } }]]),
			await requireSettingsWithReadableNetwork(),
			true,
		)
		await flushAsyncWork()

		assert.equal(setIconCalls.some(({ path }) => JSON.stringify(path) === JSON.stringify({ 128: ICON_ACCESS_DENIED })), false)
		assert.equal(setTitleCalls.some(({ title }) => title?.includes('embedded.test') === true), false)
	})

	test('access refresh updates stale icons for tabs without active connections', async () => {
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { changeSimulationMode, requireSettingsWithReadableNetwork, updateTabState, updateWebsiteApprovalAccesses } = await loadModules()

		await changeSimulationMode({ simulationMode: false, activeSigningAddress: undefined })
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			tabIconDetails: {
				icon: ICON_SIMULATING,
				iconReason: 'The Interceptor simulates your sent transactions.',
			},
		}))

		await updateWebsiteApprovalAccesses(
			undefined,
			new Map(),
			await requireSettingsWithReadableNetwork(),
			true,
		)
		await flushAsyncWork()

		assert.equal(setIconCalls.length, 1)
		assert.equal(setTitleCalls.length, 1)
		assert.deepEqual(setIconCalls[0]?.path, { 128: ICON_NOT_ACTIVE })
		assert.equal(setTitleCalls[0]?.title, 'No active address selected.')
	})

	test('imported mode change updates tabs without active connections', async () => {
		const { changeSimulationMode, requireSettingsWithReadableNetwork, importSettings, updateTabState, updateWebsiteApprovalAccesses } = await loadModules()
		const { setIconCalls, setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const importedSettingsReply = JSON.stringify({
			name: 'InterceptorSettingsAndAddressBook',
			version: '1.4',
			exportedDate: '2026-05-21',
			settings: {
				activeSimulationAddress: '0x0000000000000000000000000000000000000002',
				rpcNetwork: {
					name: 'Imported',
					chainId: '0x1',
					httpsRpc: 'https://example.test/rpc',
					currencyName: 'Ether',
					currencyTicker: 'ETH',
					primary: true,
					minimized: true,
				},
				openedPage: { page: 'Home' },
				useSignersAddressAsActiveAddress: false,
				websiteAccess: [],
				simulationMode: false,
				addressBookEntries: [],
				useTabsInsteadOfPopup: false,
				metamaskCompatibilityMode: false,
			},
		})

		await changeSimulationMode({ simulationMode: true, activeSimulationAddress: 0x1n, activeSigningAddress: undefined })
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			tabIconDetails: {
				icon: ICON_SIMULATING,
				iconReason: 'The Interceptor simulates your sent transactions.',
			},
		}))

		const importSettingsReply = await importSettings({ method: 'popup_import_settings', data: { fileContents: importedSettingsReply } }, new Map())
		assert.equal(importSettingsReply.data.success, true)
		await updateWebsiteApprovalAccesses(
			undefined,
			new Map(),
			await requireSettingsWithReadableNetwork(),
			true,
		)
		await flushAsyncWork()

		const settings = await requireSettingsWithReadableNetwork()
		assert.equal(settings.activeRpcNetwork.httpsRpc, 'https://example.test/rpc')
		assert.equal(settings.simulationMode, false)

		assert.deepEqual(setIconCalls[0]?.path, { 128: ICON_NOT_ACTIVE })
		assert.equal(setTitleCalls[0]?.title, 'No active address selected.')
	})

	test('last-port disconnect removes the tab entry', async () => {
		installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { removeWebsiteTabConnection, websiteSocketToString } = await loadModules()

		const socket = { tabId: 1, connectionName: 0n }
		const port = createPort(1)
		const websiteTabConnections = new Map([
			[1, {
				connections: {
					[websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'example.test', approved: false, wantsToConnect: false },
				},
			}],
		])

		await removeWebsiteTabConnection(websiteTabConnections, socket, port)

		assert.equal(websiteTabConnections.has(1), false)
	})

	test('stale port disconnect keeps a replacement connection with the same socket identifier', async () => {
		installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { removeWebsiteTabConnection, websiteSocketToString } = await loadModules()

		const socket = { tabId: 1, connectionName: 0n }
		const disconnectedPort = createPort(1)
		const replacementPort = createPort(1)
		const connectionIdentifier = websiteSocketToString(socket)
		const websiteTabConnections = new Map([
			[1, {
				connections: {
					[connectionIdentifier]: { port: replacementPort, socket, websiteOrigin: 'example.test', approved: false, wantsToConnect: false },
				},
			}],
		])

		await removeWebsiteTabConnection(websiteTabConnections, socket, disconnectedPort)

		assert.strictEqual(websiteTabConnections.get(1)?.connections[connectionIdentifier]?.port, replacementPort)
		await removeWebsiteTabConnection(websiteTabConnections, socket, replacementPort)
		assert.equal(websiteTabConnections.has(1), false)
	})

	test('signer owner disconnect releases ownership while sibling connections remain', async () => {
		installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { removeWebsiteTabConnection, websiteSocketToString } = await loadModules()

		const ownerSocket = { tabId: 1, connectionName: 0n }
		const siblingSocket = { tabId: 1, connectionName: 1n }
		const ownerPort = createPort(1)
		const siblingPort = createPort(1)
		const websiteTabConnections = new Map([
			[1, {
				connections: {
					[websiteSocketToString(ownerSocket)]: { port: ownerPort, socket: ownerSocket, websiteOrigin: 'example.test', approved: false, wantsToConnect: false },
					[websiteSocketToString(siblingSocket)]: { port: siblingPort, socket: siblingSocket, websiteOrigin: 'example.test', approved: false, wantsToConnect: false },
				},
				signerStateOwner: {
					connectionName: ownerSocket.connectionName,
					confirmed: true,
					generation: 1,
					providerGeneration: 1,
				},
			}],
		])

		await removeWebsiteTabConnection(websiteTabConnections, ownerSocket, ownerPort)

		const remainingTabConnection = websiteTabConnections.get(1)
		assert.equal(remainingTabConnection?.signerStateOwner?.connectionName, undefined)
		assert.equal(remainingTabConnection?.signerStateOwner?.confirmed, false)
		assert.strictEqual(remainingTabConnection?.connections[websiteSocketToString(siblingSocket)]?.port, siblingPort)
	})

	test('BFCache restoration provisionally reclaims signer ownership before the previous page disconnects', async () => {
		installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const {
			getTabState,
			registerWebsiteConnectionAndProvisionallyClaimSignerState,
			removeWebsiteTabConnection,
			updateTabState,
			websiteSocketToString,
		} = await loadModules()

		const restoredSocket = { tabId: 1, connectionName: 10n }
		const previousPageSocket = { tabId: 1, connectionName: 11n }
		const staleRestoredPort = createPort(1)
		const restoredPort = createPort(1)
		const previousPagePort = createPort(1)
		const staleAccount = 0x1111111111111111111111111111111111111111n
		const websiteTabConnections = new Map([
			[1, {
				connections: {
					[websiteSocketToString(restoredSocket)]: { port: staleRestoredPort, socket: restoredSocket, websiteOrigin: 'example.test', approved: true, wantsToConnect: true },
					[websiteSocketToString(previousPageSocket)]: { port: previousPagePort, socket: previousPageSocket, websiteOrigin: 'example.test', approved: true, wantsToConnect: true },
				},
				signerStateOwner: {
					connectionName: previousPageSocket.connectionName,
					confirmed: true,
					generation: 1,
					providerGeneration: 5,
				},
			}],
		])
		await updateTabState(1, (previousState) => ({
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
			{ port: restoredPort, socket: restoredSocket, websiteOrigin: 'example.test', approved: true, wantsToConnect: true },
			true,
		)
		await removeWebsiteTabConnection(websiteTabConnections, previousPageSocket, previousPagePort)

		const tabConnection = websiteTabConnections.get(1)
		assert.equal(tabConnection?.signerStateOwner?.connectionName, restoredSocket.connectionName)
		assert.equal(tabConnection?.signerStateOwner?.confirmed, false)
		assert.equal((await getTabState(restoredSocket.tabId)).signerName, 'NoSigner')
		assert.strictEqual(tabConnection?.connections[websiteSocketToString(restoredSocket)]?.port, restoredPort)
		const tabState = await getTabState(1)
		assert.deepEqual(tabState.signerAccounts, [])
		assert.equal(tabState.signerChain, undefined)
		assert.equal(tabState.activeSigningAddress, undefined)
	})

	async function getSigningTooltipOnNetworkWithoutRpc(signerName: 'MetaMask' | 'NoSigner') {
		const { setTitleCalls } = installBrowserMock([{ id: 1, url: 'https://example.test', status: 'complete' }])
		const { changeSimulationMode, updateExtensionIcon, updateTabState, updateWebsiteAccess } = await loadModules()
		const signerAccount = 0x6363636363636363636363636363636363636363n
		await changeSimulationMode({
			simulationMode: false,
			rpcNetwork: { name: 'Signer only', chainId: 1n, httpsRpc: undefined, currencyName: 'Ether?', currencyTicker: 'ETH?', primary: false, minimized: true },
			activeSigningAddress: undefined,
		})
		await updateWebsiteAccess(() => [{
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			access: true,
			addressAccess: [{ address: signerAccount, access: true }],
		}])
		await updateTabState(1, (previousState) => ({
			...previousState,
			website: { websiteOrigin: 'example.test', icon: undefined, title: 'Example' },
			signerName,
			signerConnected: true,
			signerAccounts: [signerAccount],
			signerChain: 1n,
			activeSigningAddress: signerAccount,
		}))

		await updateExtensionIcon(1, 0)
		return setTitleCalls.at(-1)?.title ?? ''
	}

	test('signing mode tooltip says the Interceptor is disabled on a network without an RPC only when a signer receives the requests', async () => {
		assert.equal(await getSigningTooltipOnNetworkWithoutRpc('MetaMask'), getNetworkWithoutRpcWarningText('Signer only', { kind: 'noRpcBypassToSigner' }))
	})

	test('signing mode tooltip asks for an RPC on a network without an RPC when no signer is available', async () => {
		const title = await getSigningTooltipOnNetworkWithoutRpc('NoSigner')
		assert.equal(title.includes('The Interceptor is disabled'), false)
		assert.equal(title, getNetworkWithoutRpcWarningText('Signer only', { kind: 'noRpcNeedsConfig' }))
	})
})
