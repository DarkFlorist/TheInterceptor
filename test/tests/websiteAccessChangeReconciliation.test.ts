import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'
import * as injectionStrategy from '../../app/ts/background/contentScriptInjectionStrategy.js'
import * as assert from 'assert'
import { afterEach, describe, mock, spyOn, test } from 'bun:test'
import * as errors from '../../app/ts/utils/errors.js'
import * as contentScriptsUpdating from '../../app/ts/utils/contentScriptsUpdating.js'
import { confirmedSignerOwnership, createEthereumWithGetBlockCounter, createPort, installLegacyBackgroundBrowserMock, loadModules } from './backgroundEthAccountsTestHarness.js'
import { withSilencedConsole } from './consoleSilence.js'

type SetUpOptions = { readonly browserMockOptions?: Parameters<typeof installLegacyBackgroundBrowserMock>[0], readonly interceptorDisabled?: boolean }

async function setUpApprovedConnectionAndOtherTab({ browserMockOptions = {}, interceptorDisabled = false }: SetUpOptions = {}) {
	const { reloadedTabIds, runtimeMessages } = installLegacyBackgroundBrowserMock(browserMockOptions)
	const modules = await loadModules()
	const websiteOrigin = 'https://example.test'
	const website = { websiteOrigin, icon: undefined, title: undefined }
	const account = 0x7171717171717171717171717171717171717171n
	await modules.changeSimulationMode({ simulationMode: false, activeSimulationAddress: undefined, activeSigningAddress: account })
	await modules.setUseSignersAddressAsActiveAddress(false)
	const websiteAccessEntry = { website, access: true, addressAccess: [{ address: account, access: true }], interceptorDisabled }
	await modules.updateWebsiteAccess(() => [websiteAccessEntry])
	// The background registers its content scripts at startup, so an update that leaves the injection settings alone has nothing to register.
	const startupRegistration = mockContentScriptInjectionUpdate()
	await (await import('../../app/ts/background/contentScriptInjectionStrategy.js')).refreshContentScriptInjectionStrategy()
	startupRegistration.mockRestore()
	const approvedSocket = { tabId: 1, connectionName: 0n }
	const otherSocket = { tabId: 3, connectionName: 0n }
	await modules.updateTabState(approvedSocket.tabId, (previousState) => ({ ...previousState, signerAccounts: [account], activeSigningAddress: account }))
	// Records the side effects of each step in the order they happen, for tests that check the step order.
	const sideEffectOrder: string[] = []
	const { port: approvedPort, messages } = createPort(approvedSocket.tabId, (message) => { sideEffectOrder.push(`port ${ String(message.method) }`) })
	const { port: otherPort } = createPort(otherSocket.tabId)
	const approvedConnectionKey = modules.websiteSocketToString(approvedSocket)
	const websiteTabConnections = new Map([
		[approvedSocket.tabId, { ...confirmedSignerOwnership(approvedSocket), connections: {
			[approvedConnectionKey]: { port: approvedPort, socket: approvedSocket, websiteOrigin, approved: true, wantsToConnect: true },
		} }],
		[otherSocket.tabId, { ...confirmedSignerOwnership(otherSocket), connections: {
			[modules.websiteSocketToString(otherSocket)]: { port: otherPort, socket: otherSocket, websiteOrigin: 'https://other.test', approved: false, wantsToConnect: false },
		} }],
	])
	const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
	const handlers = {
		removeWebsiteAddressAccess: async () => await withSilencedConsole(async () => await modules.removeWebsiteAddressAccess(simulationServicesOwner, websiteTabConnections, {
			method: 'popup_removeWebsiteAddressAccess',
			data: { websiteOrigin, address: account },
		})),
		removeWebsiteAccess: async () => await withSilencedConsole(async () => await modules.removeWebsiteAccess(simulationServicesOwner, websiteTabConnections, {
			method: 'popup_removeWebsiteAccess',
			data: { websiteOrigin },
		})),
		// Denying access without touching the Interceptor setting leaves the disabled sites as they were, so neither the content script update nor the reload runs.
		denyAccessInAccessEditor: async () => await withSilencedConsole(async () => await modules.changeInterceptorAccess(simulationServicesOwner, websiteTabConnections, {
			method: 'popup_changeInterceptorAccess',
			data: [{ removed: false, oldEntry: websiteAccessEntry, newEntry: { ...websiteAccessEntry, access: false } }],
		})),
		// Denying access and disabling the Interceptor in one edit changes the disabled sites, so the content script update and the reload both run.
		denyAccessAndDisableInterceptorInAccessEditor: async () => await withSilencedConsole(async () => await modules.changeInterceptorAccess(simulationServicesOwner, websiteTabConnections, {
			method: 'popup_changeInterceptorAccess',
			data: [{ removed: false, oldEntry: websiteAccessEntry, newEntry: { ...websiteAccessEntry, access: false, interceptorDisabled: true } }],
		})),
		disableInterceptor: async () => await withSilencedConsole(async () => await modules.disableInterceptor(simulationServicesOwner, websiteTabConnections, {
			method: 'popup_setDisableInterceptor',
			data: { website, interceptorDisabled: true },
		})),
		blockExternalRequests: async () => await withSilencedConsole(async () => await modules.blockOrAllowExternalRequests(simulationServicesOwner, websiteTabConnections, {
			method: 'popup_blockOrAllowExternalRequests',
			data: { website, shouldBlock: true },
		})),
	}
	const assertConnectionStillApproved = () => {
		assert.equal(websiteTabConnections.get(approvedSocket.tabId)?.connections[approvedConnectionKey]?.approved, true)
		assert.equal(messages.some((message) => message.method === 'accountsChanged' || message.method === 'disconnect'), false)
	}
	const assertConnectionDeApproved = () => {
		assert.equal(websiteTabConnections.get(approvedSocket.tabId)?.connections[approvedConnectionKey]?.approved, false)
		assert.deepEqual(messages.filter((message) => message.method === 'accountsChanged').at(-1)?.result, [])
		assert.equal(messages.some((message) => message.method === 'disconnect'), true)
	}
	const sentPopupMessageMethods = () => runtimeMessages.flatMap((message) => typeof message === 'object' && message !== null && 'method' in message ? [message.method] : [])
	return { modules, reloadedTabIds, connectedTabIds: [approvedSocket.tabId, otherSocket.tabId], handlers, assertConnectionDeApproved, assertConnectionStillApproved, sentPopupMessageMethods, sideEffectOrder }
}

// Reporting the per-tab reload failure throws, so the rejection escapes reloadConnectedTabs.
function makeReloadStepReject(reloadStepError: Error) {
	spyOn(browser.tabs, 'reload').mockImplementation(async () => { throw new Error('reload failed') })
	spyOn(errors, 'reportUnexpectedError').mockImplementationOnce(async () => { throw reloadStepError })
}

const mockContentScriptInjectionUpdate = (contentScriptUpdateError?: Error) => spyOn(contentScriptsUpdating, 'updateContentScriptInjectionStrategyManifestV3').mockImplementation(async () => {
	if (contentScriptUpdateError !== undefined) throw contentScriptUpdateError
})

// Imported only after the harness installs the browser mock, which the background modules need when they load.
const importAccessManagement = async () => await import('../../app/ts/background/accessManagement.js')

const makeReconciliationReject = async (reconcileError: Error) => {
	const accessManagement = await importAccessManagement()
	spyOn(accessManagement, 'reconcileCommittedAccessChangeAndScheduleUiUpdate').mockImplementationOnce(async () => { throw reconcileError })
}

afterEach(() => {
	mock.restore()
})

test('reports grant notification and block failures after reconciliation releases its lock', async () => {
	installLegacyBackgroundBrowserMock()
	const modules = await loadModules()
	const { reconcileWebsiteApprovalAccesses } = await importAccessManagement()
	const websiteOrigin = 'https://grant-failure.test'
	await modules.updateWebsiteAccess(() => [{ website: { websiteOrigin }, access: true }])
	const notificationFailure = new Error('Connection notification failed')
	const blockFailure = new Error('Grant block lookup failed')
	const socket = { tabId: 1, connectionName: 0n }
	const { port } = createPort(socket.tabId, (message) => { if (message.method === 'connect') throw notificationFailure })
	const connection = { port, socket, websiteOrigin, approved: false, wantsToConnect: true }
	let reconciled = false
	const connections = Object.assign(new Map([[socket.tabId, { connections: { [modules.websiteSocketToString(socket)]: connection } }]]), {
		lifecycle: { accessReconciled: () => { reconciled = true } },
	})
	const readSessionRules = browser.declarativeNetRequest.getSessionRules.bind(browser.declarativeNetRequest)
	spyOn(browser.declarativeNetRequest, 'getSessionRules').mockImplementation(async () => {
		if (connection.approved) throw blockFailure
		return await readSessionRules()
	})
	const reports: unknown[] = []
	spyOn(errors, 'reportAsUnexpectedError').mockImplementation(async (error) => {
		assert.equal(reconciled, true)
		reports.push(error)
	})
	await reconcileWebsiteApprovalAccesses(connections, await modules.requireSettingsWithReadableNetwork())
	assert.deepEqual(reports, [notificationFailure, blockFailure])
	assert.equal(connection.approved, false)
})

describe('removeWebsiteAddressAccess', () => {
	test('de-approves the connection and reloads connected tabs when the current tab lookup fails', async () => {
		const { modules, reloadedTabIds, connectedTabIds, handlers, assertConnectionDeApproved, sentPopupMessageMethods } = await setUpApprovedConnectionAndOtherTab({ browserMockOptions: { firstCurrentTabIdReadError: new Error('current tab lookup failed') } })

		await assert.rejects(handlers.removeWebsiteAddressAccess(), /current tab lookup failed/u)

		assert.deepEqual((await modules.requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [])
		assertConnectionDeApproved()
		const latestUnexpectedError = await modules.getLatestUnexpectedError()
		assert.equal(latestUnexpectedError, undefined)
		assert.deepEqual(reloadedTabIds, connectedTabIds)
		assert.equal(sentPopupMessageMethods().includes('popup_websiteAccess_changed'), false)
	})

	test('still de-approves the connection and rethrows without notifying the popup when the reload step rejects', async () => {
		const { modules, handlers, assertConnectionDeApproved, sentPopupMessageMethods } = await setUpApprovedConnectionAndOtherTab()
		const reloadStepError = new Error('reload failure report failed')
		makeReloadStepReject(reloadStepError)

		await assert.rejects(handlers.removeWebsiteAddressAccess(), (error) => error === reloadStepError)

		assert.deepEqual((await modules.requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess, [])
		assertConnectionDeApproved()
		assert.equal(sentPopupMessageMethods().includes('popup_websiteAccess_changed'), false)
	})

	test('rejects with both errors, reload first, when the reload step and reconciliation both reject', async () => {
		const { handlers } = await setUpApprovedConnectionAndOtherTab()
		const reloadStepError = new Error('reload failure report failed')
		const reconcileError = new Error('reconciliation failed')
		makeReloadStepReject(reloadStepError)
		await makeReconciliationReject(reconcileError)

		await assert.rejects(handlers.removeWebsiteAddressAccess(), (error) => {
			assert.ok(error instanceof AggregateError)
			assert.deepEqual(error.errors, [reloadStepError, reconcileError])
			assert.ok('failures' in error)
			assert.deepEqual(error.failures, [{ code: 'website_access_connected_tabs_reload_failed', error: reloadStepError }, { code: 'website_access_approval_reconciliation_failed', error: reconcileError }])
			return true
		})
	})
})

describe('website access registration and reconciliation', () => {
	test('registers and reloads before reconciling and notifying the popup', async () => {
		const { handlers, sentPopupMessageMethods, sideEffectOrder } = await setUpApprovedConnectionAndOtherTab()
		spyOn(contentScriptsUpdating, 'updateContentScriptInjectionStrategyManifestV3').mockImplementation(async () => { sideEffectOrder.push('content script update') })
		spyOn(browser.tabs, 'reload').mockImplementation(async (tabId) => { sideEffectOrder.push(`reload tab ${ String(tabId) }`) })
		const accessManagement = await importAccessManagement()
		const reconcileApprovals = accessManagement.reconcileCommittedAccessChangeAndScheduleUiUpdate
		spyOn(accessManagement, 'reconcileCommittedAccessChangeAndScheduleUiUpdate').mockImplementation(async (...args) => {
			sideEffectOrder.push('reconcile')
			return await reconcileApprovals(...args)
		})

		await handlers.denyAccessAndDisableInterceptorInAccessEditor()

		assert.deepEqual(sideEffectOrder, ['content script update', 'reload tab 1', 'reload tab 3', 'reconcile', 'port accountsChanged', 'port disconnect'])
		assert.equal(sentPopupMessageMethods().at(-1), 'popup_interceptor_access_changed')
	})

	test('uses the injection layer reload decision without predicting which settings require it', async () => {
		const { handlers, connectedTabIds, reloadedTabIds } = await setUpApprovedConnectionAndOtherTab()
		spyOn(injectionStrategy, 'tryUpdateContentScriptInjectionSitesAndReloadTabsIfChanged').mockImplementation(async (connections, update, transaction) => {
			await transaction(update, async () => {
				for (const tabId of connections.keys()) await browser.tabs.reload(tabId)
			})
			return { status: 'completed', reload: 'handled', storage: 'written' }
		})
		// This mutation changes no disabled sites. The coordinator still honors the injection owner's decision to reload.
		await handlers.blockExternalRequests()
		assert.deepEqual(reloadedTabIds, connectedTabIds)
	})

	test('does not run follow-ups when the initial storage write fails', async () => {
		const { reloadedTabIds, handlers, assertConnectionStillApproved } = await setUpApprovedConnectionAndOtherTab()
		const registration = mockContentScriptInjectionUpdate()
		const reconcile = spyOn(await importAccessManagement(), 'reconcileCommittedAccessChangeAndScheduleUiUpdate')
		const writeError = new Error('storage write failed')
		spyOn(browser.storage.local, 'set').mockImplementation(async () => { throw writeError })

		await assert.rejects(handlers.denyAccessAndDisableInterceptorInAccessEditor(), (error) => error === writeError)

		assert.equal(registration.mock.calls.length, 0)
		assert.deepEqual(reloadedTabIds, [])
		assert.equal(reconcile.mock.calls.length, 0)
		assertConnectionStillApproved()
	})

	test('rolls back a failed registration and reconciles the restored permissions', async () => {
		const { modules, reloadedTabIds, handlers, assertConnectionStillApproved } = await setUpApprovedConnectionAndOtherTab()
		mockContentScriptInjectionUpdate(new Error('registration failed'))
		const reconcile = spyOn(await importAccessManagement(), 'reconcileCommittedAccessChangeAndScheduleUiUpdate')

		await handlers.denyAccessAndDisableInterceptorInAccessEditor()

		assert.equal((await modules.requireSettingsWithReadableNetwork()).websiteAccess[0]?.access, true)
		assert.equal((await modules.requireSettingsWithReadableNetwork()).websiteAccess[0]?.interceptorDisabled, false)
		assert.deepEqual(reloadedTabIds, [])
		assert.equal(reconcile.mock.calls.length, 1)
		assertConnectionStillApproved()
		assert.equal((await modules.getLatestUnexpectedError())?.data.code, 'website_access_content_script_refresh_failed')
	})

	test.each(['denyAccessAndDisableInterceptorInAccessEditor', 'disableInterceptor'] as const)('still reconciles restored permissions if reporting a registration failure rejects (%s)', async (handler) => {
		const { handlers, reloadedTabIds, assertConnectionStillApproved, sentPopupMessageMethods } = await setUpApprovedConnectionAndOtherTab()
		mockContentScriptInjectionUpdate(new Error('registration failed'))
		const reportingError = new Error('report failed')
		spyOn(errors, 'reportUnexpectedError').mockImplementationOnce(async () => { throw reportingError })
		const reconcile = spyOn(await importAccessManagement(), 'reconcileCommittedAccessChangeAndScheduleUiUpdate')

		await assert.rejects(handlers[handler](), (error) => error === reportingError)

		assert.equal(reconcile.mock.calls.length, 1)
		assertConnectionStillApproved()
		assert.deepEqual(reloadedTabIds, [])
		assert.equal(sentPopupMessageMethods().includes('popup_interceptor_access_changed'), false)
	})

	for (const { handler, interceptorDisabled, updatesContentScripts, reloadsTabs } of [
		{ handler: 'removeWebsiteAccess', interceptorDisabled: false, updatesContentScripts: false, reloadsTabs: false },
		{ handler: 'removeWebsiteAccess', interceptorDisabled: true, updatesContentScripts: true, reloadsTabs: true },
		{ handler: 'denyAccessInAccessEditor', interceptorDisabled: false, updatesContentScripts: false, reloadsTabs: false },
		{ handler: 'denyAccessAndDisableInterceptorInAccessEditor', interceptorDisabled: false, updatesContentScripts: true, reloadsTabs: true },
		{ handler: 'disableInterceptor', interceptorDisabled: false, updatesContentScripts: true, reloadsTabs: true },
		{ handler: 'disableInterceptor', interceptorDisabled: true, updatesContentScripts: false, reloadsTabs: true },
		{ handler: 'removeWebsiteAddressAccess', interceptorDisabled: true, updatesContentScripts: false, reloadsTabs: true },
		{ handler: 'blockExternalRequests', interceptorDisabled: true, updatesContentScripts: false, reloadsTabs: true },
	] as const) {
		test(`${ handler } (disabled: ${ interceptorDisabled }) refreshes registration if needed and reconciles once`, async () => {
			const { reloadedTabIds, connectedTabIds, handlers } = await setUpApprovedConnectionAndOtherTab({ interceptorDisabled })
			const registration = mockContentScriptInjectionUpdate()
			const reconcile = spyOn(await importAccessManagement(), 'reconcileCommittedAccessChangeAndScheduleUiUpdate')

			await handlers[handler]()

			assert.equal(registration.mock.calls.length, updatesContentScripts ? 1 : 0)
			assert.deepEqual(reloadedTabIds, reloadsTabs ? connectedTabIds : [])
			assert.equal(reconcile.mock.calls.length, 1)
		})
	}
})


for (const edit of ['approval', 'multi-approval', 'blocking', 'new-blocking-record', 'rolled-back-approval', 'unknown-outcome'] as const) test(`an unreadable post-write snapshot uses the committed authority scope for a ${ edit } edit`, async () => {
	const { setStorageHooks } = installLegacyBackgroundBrowserMock()
	const modules = await loadModules()
	const { applyWebsiteAccessUpdate } = await import('../../app/ts/background/applyWebsiteAccessUpdate.js')
	const origins = ['scope-a.test', 'scope-b.test']
	await modules.updateWebsiteAccess(() => origins.filter((_, index) => edit !== 'new-blocking-record' || index !== 0).map((websiteOrigin) => ({ website: { websiteOrigin }, access: true })))
	const connections = new Map(origins.map((websiteOrigin, index) => {
		const tabId = index + 1
		const socket = { tabId, connectionName: 0n }
		const { port } = createPort(tabId)
		return [tabId, { connections: { [modules.websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true } } }] as const
	}))
	let committed = false
	setStorageHooks({
		afterSet: async (items) => { if ('websiteAccess' in items) committed = true },
		afterGet: async (keys) => { if (committed && Array.isArray(keys) && keys.includes('openedPageV2')) throw new Error('post-write settings unavailable') },
	})
	if (edit === 'rolled-back-approval') mockContentScriptInjectionUpdate(new Error('registration failed'))
	if (edit === 'unknown-outcome') {
		committed = true
		spyOn(await import('../../app/ts/background/websiteAccessUpdating.js'), 'tryUpdateWebsiteAccessAndContentScriptInjectionStrategy').mockResolvedValueOnce({ status: 'completed', storage: 'written', reload: 'not-needed', transaction: undefined })
	}
	try {
		const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
		await withSilencedConsole(async () => {
			await assert.rejects(applyWebsiteAccessUpdate(simulationServicesOwner, connections, 'whenInjectionChanges', (previous) => edit === 'new-blocking-record' ? [...previous, { website: { websiteOrigin: 'scope-a.test' }, declarativeNetRequestBlockMode: 'block-all' }] : previous.map((entry) => entry.website.websiteOrigin !== origins[0] && edit !== 'multi-approval' ? entry : edit === 'multi-approval' || edit === 'approval' || edit === 'rolled-back-approval' ? { ...entry, access: false, ...(edit === 'rolled-back-approval' ? { interceptorDisabled: true } : {}) } : { ...entry, declarativeNetRequestBlockMode: 'block-all' })))
			await waitForBackgroundTasks()
		})
		assert.equal(committed, true)
		const approvalOf = (tabId: number) => Object.values(connections.get(tabId)?.connections ?? {})[0]?.approved
		assert.equal(approvalOf(1), edit !== 'approval' && edit !== 'multi-approval' && edit !== 'unknown-outcome')
		assert.equal(approvalOf(2), edit !== 'multi-approval' && edit !== 'unknown-outcome')
	} finally {
		await waitForBackgroundTasks()
		setStorageHooks({})
	}
})

test('unavailable RPC settings skip deferred access prompts without per-connection internal errors', async () => {
	const { runtimeMessages } = installLegacyBackgroundBrowserMock()
	const modules = await loadModules()
	const settings = await modules.requireSettingsWithReadableNetwork()
	await browser.storage.local.set({ activeRpcNetwork: 'corrupt' })
	const connections = new Map([1, 2, 3].map((tabId) => {
		const socket = { tabId, connectionName: 0n }
		const { port } = createPort(tabId)
		return [tabId, { connections: { [modules.websiteSocketToString(socket)]: { port, socket, websiteOrigin: `https://prompt-${ tabId }.test`, approved: false, wantsToConnect: true } } }] as const
	}))
	const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
	await withSilencedConsole(async () => await modules.updateWebsiteApprovalAccesses(simulationServicesOwner, connections, settings, true))
	assert.equal(await modules.getLatestUnexpectedError(), undefined)
	assert.equal(runtimeMessages.some((message) => typeof message === 'object' && message !== null && 'method' in message && message.method === 'popup_UnexpectedErrorOccured'), false)
})

test('an empty RPC list pauses grants until restoring entries reconciles approvals and tab blocks', async () => {
	installLegacyBackgroundBrowserMock()
	const modules = await loadModules()
	const websiteOrigin = 'https://approved.example'
	await modules.updateWebsiteAccess(() => [{ website: { websiteOrigin, icon: undefined, title: undefined }, access: true, addressAccess: undefined }])
	const settings = await modules.requireSettingsWithReadableNetwork()
	await browser.storage.local.set({ rpcEntries: [] })
	const { reconcileWebsiteApprovalAccesses } = await importAccessManagement()
	const grant = spyOn(await import('../../app/ts/background/connectionGrant.js'), 'grantWithLiveSettings')
	const socket = { tabId: 1, connectionName: 0n }
	const { port, messages } = createPort(socket.tabId)
	const connection = { port, socket, websiteOrigin, approved: false, wantsToConnect: true }
	const connections = new Map([[socket.tabId, { connections: { [modules.websiteSocketToString(socket)]: connection } }]])
	spyOn(browser.declarativeNetRequest, 'getSessionRules').mockResolvedValue([{ id: 17, action: { type: 'block' }, condition: { tabIds: [socket.tabId] } }])
	const updateRules = spyOn(browser.declarativeNetRequest, 'updateSessionRules')
	await reconcileWebsiteApprovalAccesses(connections, settings)
	assert.equal(grant.mock.calls.length, 0)
	assert.equal(connection.approved, false)
	assert.equal(messages.some((message) => message.method === 'connect'), false)
	const { setNewRpcList } = await import('../../app/ts/background/popupMessageHandlers/settings.js')
	const { simulationServicesOwner } = createEthereumWithGetBlockCounter({ count: 0 })
	try {
		updateRules.mockClear()
		const other = { ...settings.activeRpcNetwork, chainId: 2n, httpsRpc: 'https://other.example' }
		await setNewRpcList(simulationServicesOwner, connections, { method: 'popup_set_rpc_list', data: [other] })
		assert.deepEqual((await modules.requireSettingsWithReadableNetwork()).activeRpcNetwork, settings.activeRpcNetwork)
		assert.equal(connection.approved, true)
		assert.equal(messages.filter((message) => message.method === 'connect').length, 1)
		assert.deepEqual(updateRules.mock.calls, [[{ removeRuleIds: [17] }]])
	} finally {
		await waitForBackgroundTasks()
		simulationServicesOwner.getCurrent().ethereum.setBlockPolling(false)
	}
})

test.each(['endpoint', 'chain with different address policy', 'repeated endpoint changes'] as const)('reconciliation handles %s during grant admission', async change => {
	installLegacyBackgroundBrowserMock()
	const modules = await loadModules()
	const { browserStorageLocalSet } = await import('../../app/ts/utils/storageUtils.js')
	const { updateUserAddressBookEntries } = await import('../../app/ts/background/storageVariables.js')
	const grants = await import('../../app/ts/background/connectionGrant.js')
	const { reconcileWebsiteApprovalAccesses, reconcileCommittedAddressBookChange } = await importAccessManagement()
	const website = { websiteOrigin: 'https://grant-retry.example', icon: undefined, title: undefined }
	const account = 1n
	const nextChainId = 42n
	await modules.setUseSignersAddressAsActiveAddress(false)
	await modules.changeSimulationMode({ simulationMode: true, activeSimulationAddress: account })
	await modules.updateWebsiteAccess(() => [{ website, access: true, addressAccess: [] }])
	const settings = await modules.requireSettingsWithReadableNetwork()
	const address = { type: 'contact' as const, entrySource: 'User' as const, address: account, name: 'Simulation account' }
	await updateUserAddressBookEntries(() => [
		{ ...address, chainId: settings.activeRpcNetwork.chainId, askForAddressAccess: false },
		{ ...address, chainId: nextChainId, askForAddressAccess: true },
	])
	const socket = { tabId: 1, connectionName: 0n }
	const { port, messages } = createPort(socket.tabId)
	const connection = { port, socket, websiteOrigin: website.websiteOrigin, approved: false, wantsToConnect: true }
	const connections = new Map([[socket.tabId, { connections: { [modules.websiteSocketToString(socket)]: connection } }]])
	const changedEndpoint = 'https://changed.example'
	const grantWithLiveSettings = grants.grantWithLiveSettings
	const recheck = spyOn(grants, 'grantWithLiveSettings').mockImplementationOnce(async (admitted, grant) => {
		const updatedNetwork = change === 'chain with different address policy'
			? { ...settings.activeRpcNetwork, chainId: nextChainId }
			: { ...settings.activeRpcNetwork, httpsRpc: changedEndpoint }
		await browserStorageLocalSet({ activeRpcNetwork: updatedNetwork })
		return await grantWithLiveSettings(admitted, grant)
	})
	if (change === 'repeated endpoint changes') recheck.mockImplementationOnce(async (admitted, grant) => {
		await browserStorageLocalSet({ activeRpcNetwork: { ...settings.activeRpcNetwork, httpsRpc: 'https://changed-again.example' } })
		return await grantWithLiveSettings(admitted, grant)
	})
	try {
		if (change === 'repeated endpoint changes') {
			await assert.rejects(reconcileCommittedAddressBookChange(connections), error => grants.getConnectionGrantRefusalReply(error)?.error.code === -32603)
		} else {
			await reconcileWebsiteApprovalAccesses(connections, settings)
		}
		assert.equal(recheck.mock.calls.length, change === 'chain with different address policy' ? 1 : 2)
		if (change !== 'chain with different address policy') assert.equal(recheck.mock.calls[1]?.[0].activeRpcNetwork.httpsRpc, changedEndpoint)
		assert.equal(connection.approved, change === 'endpoint')
		assert.equal(messages.some(message => message.method === 'connect'), change === 'endpoint')
	} finally {
		recheck.mockRestore()
		await waitForBackgroundTasks()
	}
})
