import { scheduleAddressBookChangePublication } from '../../app/ts/background/addressBookChangePublication.js'
import * as assert from 'node:assert'
import { afterEach, describe, test } from 'bun:test'
import type { WebsiteTabConnections } from '../../app/ts/types/user-interface-types.js'
import type { ModifyAddressWindowState, PreSimulationTransaction } from '../../app/ts/types/visualizer-types.js'
import { createTestSimulationServicesOwner, createDeferredSignal, createEthereumWithGetBlockCounter, createPort, installLegacyBackgroundBrowserMock, loadModules } from './backgroundEthAccountsTestHarness.js'
import { waitForBackgroundTasks } from './backgroundTasksTestHarness.js'
import { pendingTransaction, signedTransaction } from './confirmTransactionTestHarness.js'
import { isPendingTransactionGasLimitCurrent } from '../../app/ts/utils/pendingTransactionSimulation.js'

const transaction: PreSimulationTransaction = {
	signedTransaction,
	website: pendingTransaction.website,
	created: pendingTransaction.created,
	originalRequestParameters: pendingTransaction.originalRequestParameters,
	transactionIdentifier: pendingTransaction.transactionIdentifier,
}

afterEach(waitForBackgroundTasks)

// Settings reads fail only once website access has been written, so the change is persisted and a later step (content-script setup or reconciliation) fails.
function failSettingsReadsAfterWebsiteAccessWrite(error: Error) {
	let websiteAccessWritten = false
	const originalGet = browser.storage.local.get.bind(browser.storage.local)
	const originalSet = browser.storage.local.set.bind(browser.storage.local)
	Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: async (items: Record<string, unknown>) => {
		await originalSet(items)
		if ('websiteAccess' in items) websiteAccessWritten = true
	} })
	Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: async (keys?: string | string[] | Record<string, unknown> | null) => {
		if (websiteAccessWritten && Array.isArray(keys) && keys.includes('openedPageV2')) throw error
		return await originalGet(keys)
	} })
	return () => {
		Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: originalGet })
		Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: originalSet })
	}
}

async function completesPromptly<T>(result: Promise<T>) {
	let timeout: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			result,
			new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('UI command waited for follow-up work')), 1000) }),
		])
	} finally { clearTimeout(timeout) }
}

describe('UI mutation completion', () => {
	test.each(['reset', 'remove', 'time', 'transaction time', 'gas', 'network', 'mode', 'safe'] as const)('%s edit completes while its simulation refresh is pending', async operation => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const handlers = await import('../../app/ts/background/popupMessageHandlers.js')
		const { dispatchPopupMessage } = await import('../../app/ts/background/popupMessageDispatcher.js')
		await modules.changeSimulationMode({ simulationMode: operation !== 'mode' && operation !== 'safe', activeSimulationAddress: signedTransaction.from, activeSigningAddress: signedTransaction.from })
		await modules.setMakeCurrentAddressRich(false)
		if (operation === 'remove' || operation === 'transaction time' || operation === 'gas') {
			await modules.updateInterceptorTransactionStack(() => ({ operations: [{ type: 'Transaction', preSimulationTransaction: transaction }] }))
		}
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const owner = createTestSimulationServicesOwner({ ethereum, tokenPriceService })
		const context = {
			simulationServicesOwner: owner, settings: await modules.requireSettingsWithReadableNetwork(), websiteTabConnections: new Map(),
			publishRpcConnectionStatus: async () => undefined,
			simulationAbortController: new AbortController(), confirmTransactionAbortController: new AbortController(),
			resetSimulationState: async () => await modules.resetSimulationStateFromConfig(owner),
		}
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
		const time = { type: 'AddToTimestamp', deltaToAdd: 60n, deltaUnit: 'Seconds' } as const
		try {
			const edit = operation === 'reset' ? modules.resetSimulationStateFromConfig(owner)
				: operation === 'remove' ? handlers.removeTransactionOrSignedMessage(ethereum, tokenPriceService, { method: 'popup_removeTransactionOrSignedMessage', data: { type: 'Transaction', transactionIdentifier: transaction.transactionIdentifier } })
				: operation === 'time' ? handlers.changePreSimulationBlockTimeManipulation(ethereum, tokenPriceService, { method: 'popup_changePreSimulationBlockTimeManipulation', data: { blockTimeManipulation: time } })
				: operation === 'transaction time' ? handlers.setTransactionOrMessageBlockTimeManipulator(ethereum, tokenPriceService, { method: 'popup_setTransactionOrMessageBlockTimeManipulator', data: { transactionOrMessageIdentifier: { type: 'Transaction', transactionIdentifier: transaction.transactionIdentifier }, blockTimeManipulation: time } })
				: operation === 'gas' ? handlers.forceSetGasLimitForTransaction(ethereum, tokenPriceService, { method: 'popup_forceSetGasLimitForTransaction', data: { transactionIdentifier: transaction.transactionIdentifier, gasLimit: 30_000n } })
				: operation === 'network' ? dispatchPopupMessage(context, { method: 'popup_changeActiveRpc', data: { ...context.settings.activeRpcNetwork, httpsRpc: 'https://next.invalid' } })
				: operation === 'mode' ? dispatchPopupMessage(context, { method: 'popup_enableSimulationMode', data: true })
				: modules.activateAddressSelection(owner, new Map(), { type: 'addressBookEntry', entry: { type: 'safe', address: 3n, chainId: context.settings.activeRpcNetwork.chainId, name: 'Safe', entrySource: 'User', useAsActiveAddress: true, safeSignerAddresses: [signedTransaction.from] } }, { simulationMode: false, signerAddress: signedTransaction.from, promptForAccessesIfNeeded: false })
			await completesPromptly(edit)
			await completesPromptly(refreshStarted.promise)
			const state = await modules.getPopupVisualisationForDisplay()
			assert.equal(state.simulationUpdatingState, 'updating')
			assert.equal(state.simulationResultState, 'invalid')
			if (operation === 'reset' || operation === 'remove') assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 0)
			if (operation === 'gas') {
				const saved = (await modules.getInterceptorTransactionStack()).operations[0]
				assert.ok(saved?.type === 'Transaction')
				assert.equal(saved.preSimulationTransaction.signedTransaction.gas, 30_000n)
				assert.equal(runtimeMessages.some(message => message.method === 'popup_update_confirm_transaction_dialog_pending_transactions'), false, 'Stack-only gas edits must not broadcast an empty confirmation list')
			}
			// The settings coordinator must be available even while the earlier refresh is blocked; rich edits are not used here because they await their refresh to report its outcome.
			const next = await completesPromptly(dispatchPopupMessage(context, { method: 'popup_enableSimulationMode', data: (await modules.requireSettingsWithReadableNetwork()).simulationMode }))
			assert.equal(next?.type, 'PopupSettingsChangeReply')
			assert.ok(next !== undefined && 'ok' in next && next.ok)
		} finally {
			releaseRefresh.resolve()
			await waitForBackgroundTasks()
			Object.defineProperty(browser.runtime, 'sendMessage', { configurable: true, value: originalSend })
		}
	})

	test('simulation stack import acknowledges persisted operations while refresh is pending', async () => {
		installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const started = createDeferredSignal()
		const release = createDeferredSignal()
		const originalSend = browser.runtime.sendMessage.bind(browser.runtime)
		Object.defineProperty(browser.runtime, 'sendMessage', { configurable: true, value: async (message: { method?: string }) => {
			if (message.method === 'popup_isSimulationVisualizerOpen') { started.resolve(); await release.promise }
			return await originalSend(message)
		} })
		try {
			const reply = await completesPromptly(modules.importSimulationStack(ethereum, tokenPriceService, { method: 'popup_importSimulationStack', data: {
				name: 'Interceptor Simulation Export', version: '1.0.0',
				eth_simulateV1: { method: 'eth_simulateV1', params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest'] },
				interceptorSimulateStack: { operations: [{ type: 'Transaction', preSimulationTransaction: transaction }] },
			} }))
			assert.equal(reply.state, 'committed')
			await completesPromptly(started.promise)
			assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)
			assert.equal((await modules.getPopupVisualisationForDisplay()).simulationResultState, 'invalid')
		} finally { release.resolve(); await waitForBackgroundTasks() }
	})

	test('address form validation checks local duplicates without requesting on-chain metadata', async () => {
		installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { ethereum } = createEthereumWithGetBlockCounter({ count: 0 })
		const address = '0x9999999999999999999999999999999999999999'
		const state: ModifyAddressWindowState = { windowStateId: 'local-validation', errorState: undefined, incompleteAddressBookEntry: {
			addingAddress: true, type: 'contact', address, chainId: 1n, name: 'My contact', entrySource: 'User',
			askForAddressAccess: true, symbol: undefined, decimals: undefined, logoUri: undefined, abi: undefined,
			useAsActiveAddress: undefined, declarativeNetRequestBlockMode: undefined,
		} }
		await modules.setPage({ page: 'AddNewAddress', state })
		const originalFetch = globalThis.fetch
		let requests = 0
		globalThis.fetch = async () => { requests++; throw new Error('Validation must not make remote requests') }
		try {
			await completesPromptly(modules.changeAddOrModifyAddressWindowState(ethereum, { method: 'popup_changeAddOrModifyAddressWindowState', data: { windowStateId: state.windowStateId, newState: state } }))
			assert.equal(requests, 0)
			await modules.updateUserAddressBookEntries(() => [{ type: 'contact', address: BigInt(address), chainId: 1n, name: 'Existing', entrySource: 'User' }])
			await completesPromptly(modules.changeAddOrModifyAddressWindowState(ethereum, { method: 'popup_changeAddOrModifyAddressWindowState', data: { windowStateId: state.windowStateId, newState: state } }))
			const page = await modules.getPage()
			assert.ok(page.page === 'AddNewAddress')
			assert.equal(page.state.errorState?.blockEditing, true)
			assert.match(page.state.errorState?.message ?? '', /already exists/)
			assert.equal(requests, 0)
		} finally { globalThis.fetch = originalFetch }
	})

	test('revokes access before acknowledgement without waiting for access prompts and icons', async () => {
		installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { allowOrPreventAddressAccessForWebsite } = await import('../../app/ts/background/popupMessageHandlers/websiteAccess.js')
		const address = signedTransaction.from
		await modules.changeSimulationMode({ simulationMode: true, activeSimulationAddress: address })
		await modules.updateUserAddressBookEntries(() => [{ type: 'contact', address, name: 'Account', chainId: 'AllChains', entrySource: 'User', useAsActiveAddress: true, askForAddressAccess: true }])
		const website = { websiteOrigin: 'changed.test' }
		await modules.updateWebsiteAccess(() => [website, { websiteOrigin: 'unrelated.test' }].map(website => ({ website, access: true, addressAccess: [{ address, access: true }] })))
		let reconciled = false
		const connections: WebsiteTabConnections = Object.assign(new Map(), { lifecycle: { accessReconciled: () => { reconciled = true } } })
		for (const [tabId, websiteOrigin] of [[1, website.websiteOrigin], [2, 'unrelated.test']] as const) {
			const socket = { tabId, connectionName: 0n }
			const { port } = createPort(tabId)
			connections.set(tabId, { connections: { [modules.websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: true, wantsToConnect: true } } })
		}
		// The icon follow-up reads every tab state once reconciliation is done; holding that read keeps the follow-up pending.
		const iconTargetsRead = createDeferredSignal()
		const release = createDeferredSignal()
		const originalGet = browser.storage.local.get.bind(browser.storage.local)
		Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: async (keys?: string | string[] | Record<string, unknown> | null) => {
			if (reconciled && keys === undefined) { iconTargetsRead.resolve(); await release.promise }
			return await originalGet(keys)
		} })
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		try {
			await completesPromptly(allowOrPreventAddressAccessForWebsite(createTestSimulationServicesOwner({ ethereum, tokenPriceService }), connections, { method: 'popup_allowOrPreventAddressAccessForWebsite', data: { website, address, allowAccess: false } }))
			await completesPromptly(iconTargetsRead.promise)
			assert.equal(Object.values(connections.get(1)?.connections ?? {})[0]?.approved, false)
			assert.equal(Object.values(connections.get(2)?.connections ?? {})[0]?.approved, true)
			assert.equal((await modules.requireSettingsWithReadableNetwork()).websiteAccess[0]?.addressAccess?.[0]?.access, false)
		} finally {
			release.resolve()
			await waitForBackgroundTasks()
			Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: originalGet })
		}
	})

	// Regression: a revocation saved before a later workflow step fails must still refresh the toolbar icon, not only clear the approval.
	test.each(['before write', 'after write'] as const)('refreshes access icons when an address access revocation rejects %s', async failure => {
		const error = new Error(`Revocation failed ${ failure }`)
		// After the write, the connected-tab reload step fails because the current tab cannot be looked up.
		const { runtimeMessages } = installLegacyBackgroundBrowserMock(failure === 'after write' ? { firstCurrentTabIdReadError: error } : {})
		const modules = await loadModules()
		const { allowOrPreventAddressAccessForWebsite } = await import('../../app/ts/background/popupMessageHandlers/websiteAccess.js')
		const address = signedTransaction.from
		await modules.changeSimulationMode({ simulationMode: true, activeSimulationAddress: address })
		await modules.updateUserAddressBookEntries(() => [{ type: 'contact', address, name: 'Account', chainId: 'AllChains', entrySource: 'User', useAsActiveAddress: true, askForAddressAccess: true }])
		const website = { websiteOrigin: 'edited.test' }
		await modules.updateWebsiteAccess(() => [website, { websiteOrigin: 'unrelated.test' }].map(website => ({ website, access: true, addressAccess: [{ address, access: true }] })))
		const approvals: boolean[] = []
		const connections: WebsiteTabConnections = Object.assign(new Map(), { lifecycle: { approvalChanged: (_socket: unknown, approved: boolean) => { approvals.push(approved) } } })
		for (const [tabId, websiteOrigin] of [[1, website.websiteOrigin], [2, 'unrelated.test']] as const) {
			const socket = { tabId, connectionName: 0n }
			connections.set(tabId, { connections: { [modules.websiteSocketToString(socket)]: { port: createPort(tabId).port, socket, websiteOrigin, approved: true, wantsToConnect: true } } })
			await modules.updateTabState(tabId, previous => ({ ...previous, website: { websiteOrigin, icon: undefined, title: undefined } }))
		}
		const iconBefore = (await modules.getTabState(1)).tabIconDetails
		const originalSet = browser.storage.local.set.bind(browser.storage.local)
		Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: async (items: Record<string, unknown>) => {
			if (failure === 'before write' && 'websiteAccess' in items) throw error
			return await originalSet(items)
		} })
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		try {
			await assert.rejects(allowOrPreventAddressAccessForWebsite(createTestSimulationServicesOwner({ ethereum, tokenPriceService }), connections, {
				method: 'popup_allowOrPreventAddressAccessForWebsite', data: { website, address, allowAccess: false },
			}), caught => caught === error)
			assert.equal(Object.values(connections.get(1)?.connections ?? {})[0]?.approved, failure === 'before write')
			assert.equal(Object.values(connections.get(2)?.connections ?? {})[0]?.approved, true)
			assert.deepEqual(approvals, failure === 'before write' ? [] : [false])
			await waitForBackgroundTasks()
			const icon = (await modules.getTabState(1)).tabIconDetails
			if (failure === 'before write') assert.deepEqual(icon, iconBefore, 'Nothing was saved, so nothing is reconciled or redrawn')
			else assert.equal(icon.iconReason, 'The access to Account for edited.test has been DENIED!')
			assert.equal(runtimeMessages.some(message => message.method === 'popup_websiteAccess_changed'), false)
		} finally { Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: originalSet }) }
	})

	test('failed reconciliation clears every approval and notifies lifecycle despite a broken port', async () => {
		installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { reconcileCommittedAddressBookChange } = await import('../../app/ts/background/accessManagement.js')
		const revokedTabs: number[] = []
		const connections: WebsiteTabConnections = Object.assign(new Map(), { lifecycle: { approvalChanged: (socket: { tabId: number }, approved: boolean) => { if (!approved) revokedTabs.push(socket.tabId) } } })
		const healthyPort = createPort(2)
		for (const tabId of [1, 2, 3]) {
			const socket = { tabId, connectionName: 0n }
			const port = tabId === 2 ? healthyPort.port : createPort(tabId, () => { throw new Error('Broken port notification') }).port
			connections.set(tabId, { connections: { [modules.websiteSocketToString(socket)]: { port, socket, websiteOrigin: 'unknown.test', approved: tabId !== 3, wantsToConnect: true } } })
		}
		const error = new Error('Cannot read committed settings')
		const originalGet = browser.storage.local.get.bind(browser.storage.local)
		Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: async (keys?: string | string[] | Record<string, unknown> | null) => {
			if (Array.isArray(keys) && keys.includes('openedPageV2')) throw error
			return await originalGet(keys)
		} })
		try {
			await assert.rejects(reconcileCommittedAddressBookChange(connections), caught => caught === error)
			assert.equal([...connections.values()].some(tab => Object.values(tab.connections).some(connection => connection.approved)), false)
			assert.deepEqual(revokedTabs, [1, 2, 3])
			assert.deepEqual(healthyPort.messages.map(message => message.method), ['accountsChanged', 'disconnect'])
		} finally { Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: originalGet }) }
	})

	test.each([
		['individual', 'settings read'], ['individual', 'blocking rules'], ['individual', 'tab read'],
		['bulk', 'settings read'], ['bulk', 'blocking rules'], ['bulk', 'tab read'],
	] as const)('%s revocation fails closed without a success reply when %s fails', async (mode, failure) => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { allowOrPreventAddressAccessForWebsite } = await import('../../app/ts/background/popupMessageHandlers/websiteAccess.js')
		const address = signedTransaction.from
		const website = { websiteOrigin: `revocation-${ mode }-${ failure.replaceAll(' ', '-') }.test` }
		await modules.changeSimulationMode({ simulationMode: true, activeSimulationAddress: address })
		await modules.updateUserAddressBookEntries(() => [{ type: 'contact', address, name: 'Account', chainId: 'AllChains', entrySource: 'User', useAsActiveAddress: true, askForAddressAccess: true }])
		await modules.updateWebsiteAccess(() => [website, { websiteOrigin: 'still-allowed.test' }].map(website => ({ website, access: true, addressAccess: [{ address, access: true }], declarativeNetRequestBlockMode: 'block-all' })))
		const entry = (await modules.requireSettingsWithReadableNetwork()).websiteAccess.find(entry => entry.website.websiteOrigin === website.websiteOrigin)
		assert.ok(entry)
		const connections: WebsiteTabConnections = new Map()
		for (const [tabId, websiteOrigin] of [[1, website.websiteOrigin], [2, 'still-allowed.test']] as const) {
			const socket = { tabId, connectionName: 0n }
			const { port } = createPort(tabId)
			connections.set(tabId, { connections: { [modules.websiteSocketToString(socket)]: { port, socket, websiteOrigin, approved: tabId === 1, wantsToConnect: true } } })
		}
		const error = new Error(`Failed ${ failure }`)
		const readStarted = createDeferredSignal()
		const releaseRead = createDeferredSignal()
		const originalGet = browser.storage.local.get.bind(browser.storage.local)
		const originalSet = browser.storage.local.set.bind(browser.storage.local)
		// A settings read that fails before the revocation is saved changes nothing, so only reads after the save are failed.
		let websiteAccessWritten = false
		Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: async (items: Record<string, unknown>) => {
			await originalSet(items)
			if ('websiteAccess' in items) websiteAccessWritten = true
		} })
		Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: async (keys?: string | string[] | Record<string, unknown> | null) => {
			if (failure === 'settings read' && websiteAccessWritten && Array.isArray(keys) && keys.includes('openedPageV2')) throw error
			if (failure === 'tab read' && keys === 'tabState_1') throw error
			if (failure === 'tab read' && keys === 'tabState_2') { readStarted.resolve(); await releaseRead.promise }
			return await originalGet(keys)
		} })
		if (failure === 'blocking rules') Object.defineProperty(browser.declarativeNetRequest, 'getSessionRules', { configurable: true, value: async () => { throw error } })
		let settled = false
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const request = mode === 'bulk'
			? modules.changeInterceptorAccess(createTestSimulationServicesOwner({ ethereum, tokenPriceService }), connections, { method: 'popup_changeInterceptorAccess', data: [{ oldEntry: entry, newEntry: entry, removed: true }] })
			: allowOrPreventAddressAccessForWebsite(createTestSimulationServicesOwner({ ethereum, tokenPriceService }), connections, { method: 'popup_allowOrPreventAddressAccessForWebsite', data: { website, address, allowAccess: false } })
		const change = request.then(
			() => { settled = true; return undefined },
			caught => { settled = true; return caught },
		)
		try {
			if (failure === 'tab read') {
				await completesPromptly(readStarted.promise)
				await new Promise(resolve => setTimeout(resolve, 0))
				assert.equal(settled, false, 'Wait for other reconciliation tasks before clearing approvals; they could otherwise approve a tab after failure')
				releaseRead.resolve()
			}
			assert.equal(await completesPromptly(change), error)
			assert.equal([...connections.values()].some(tab => Object.values(tab.connections).some(connection => connection.approved)), false)
			assert.equal(runtimeMessages.some(message => message.method === 'popup_websiteAccess_changed' || message.method === 'popup_interceptor_access_changed'), false)
		} finally {
			releaseRead.resolve()
			await change
			Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: originalGet })
			Object.defineProperty(browser.storage.local, 'set', { configurable: true, value: originalSet })
		}
	})

	test.each(['bulk', 'disable', 'remove'] as const)('%s access change preserves restored authority when registration rolls back and reconciliation cannot read settings', async operation => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const handlers = await import('../../app/ts/background/popupMessageHandlers/websiteAccess.js')
		const website = { websiteOrigin: 'revoked-before-injection.test' }
		const anotherWebsite = { websiteOrigin: 'disabled-in-same-edit.test' }
		await modules.updateWebsiteAccess(() => [{ website, access: true, interceptorDisabled: operation === 'remove' }, { website: anotherWebsite, access: true }])
		const entries = (await modules.requireSettingsWithReadableNetwork()).websiteAccess
		const [entry, anotherEntry] = entries
		assert.ok(entry && anotherEntry)
		const socket = { tabId: 1, connectionName: 0n }
		const { port } = createPort(socket.tabId)
		const connections: WebsiteTabConnections = new Map([[socket.tabId, { connections: { [modules.websiteSocketToString(socket)]: { port, socket, websiteOrigin: website.websiteOrigin, approved: true, wantsToConnect: true } } }]])
		const error = new Error('Cannot read settings after saving permissions')
		const restoreStorage = failSettingsReadsAfterWebsiteAccessWrite(error)
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const owner = createTestSimulationServicesOwner({ ethereum, tokenPriceService })
		try {
			const request = operation === 'bulk' ? modules.changeInterceptorAccess(owner, connections, { method: 'popup_changeInterceptorAccess', data: [
				{ oldEntry: entry, newEntry: entry, removed: true },
				{ oldEntry: anotherEntry, newEntry: { ...anotherEntry, interceptorDisabled: true }, removed: false },
			] }) : operation === 'disable'
				? handlers.disableInterceptor(owner, connections, { method: 'popup_disableInterceptor', data: { website, interceptorDisabled: true } })
				: handlers.removeWebsiteAccess(owner, connections, { method: 'popup_removeWebsiteAccess', data: { websiteOrigin: website.websiteOrigin } })
			await assert.rejects(request, caught => caught === error)
			assert.equal(Object.values(connections.get(1)?.connections ?? {})[0]?.approved, true)
			assert.equal(runtimeMessages.some(message => message.method === 'popup_websiteAccess_changed' || message.method === 'popup_interceptor_access_changed' || message.method === 'popup_setDisableInterceptorReply'), false)
		} finally { restoreStorage() }
		// Registration rolled back the edit. Its committed before/after authority is unchanged, so an unreadable reconciliation must not revoke that restored approval.
		const byOrigin = (accesses: typeof entries) => [...accesses].sort((first, second) => first.website.websiteOrigin.localeCompare(second.website.websiteOrigin))
		assert.deepEqual(byOrigin((await modules.requireSettingsWithReadableNetwork()).websiteAccess), byOrigin(entries))
	})

	test.each(['My Active Addresses', 'My Safes'] as const)('notifies persisted %s removal even if permission reconciliation fails', async addressBookCategory => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const address = 42n
		await modules.updateUserAddressBookEntries(() => [{ type: 'contact', address, name: 'Removed account', chainId: 1n, entrySource: 'User', useAsActiveAddress: true }])
		await modules.updateWebsiteAccess(() => [{ website: { websiteOrigin: 'blocked-removal.test' }, access: true, declarativeNetRequestBlockMode: 'block-all' }])
		const socket = { tabId: 1, connectionName: 0n }
		const connection = { port: createPort(1).port, socket, websiteOrigin: 'blocked-removal.test', approved: true, wantsToConnect: true }
		const connections: WebsiteTabConnections = new Map([[1, { connections: { [modules.websiteSocketToString(socket)]: connection } }]])
		await modules.updateTabState(1, previous => ({ ...previous, website: { websiteOrigin: 'blocked-removal.test', icon: undefined, title: undefined } }))
		// The existing rule remains enforced if its replacement fails; the icon queries actual applied rules.
		Object.defineProperty(browser.declarativeNetRequest, 'getDynamicRules', { configurable: true, value: async () => [{ id: 1, action: { type: 'block' }, condition: { initiatorDomains: ['blocked-removal.test'], domainType: 'thirdParty' } }] })
		Object.defineProperty(browser.declarativeNetRequest, 'updateDynamicRules', { configurable: true, value: async () => { throw new Error('Cannot reconcile removed account access') } })
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		await modules.removeAddressBookEntry(createTestSimulationServicesOwner({ ethereum, tokenPriceService }), connections, () => scheduleAddressBookChangePublication(ethereum.getRpcEntry()), {
			method: 'popup_removeAddressBookEntry', data: { address, addressBookCategory, chainId: 1n },
		})
		assert.deepEqual(await modules.getUserAddressBookEntries(), [])
		assert.equal(connection.approved, false)
		await waitForBackgroundTasks()
		assert.equal((await modules.getTabState(1)).tabIconDetails.iconReason, 'The Interceptor simulates your sent transactions. The Interceptor is blocking external requests made by the website.')
		assert.equal(runtimeMessages.some(message => message.method === 'popup_addressBookEntriesChanged'), true)
		assert.equal((await modules.getLatestUnexpectedError())?.data.message, 'Cannot reconcile removed account access')
	})

	test('address-book save reports permission reconciliation failures before acknowledgement', async () => {
		const { runtimeMessages } = installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { addOrModifyAddressBookEntry } = await import('../../app/ts/background/popupMessageHandlers.js')
		await modules.changeSimulationMode({ simulationMode: true, activeSimulationAddress: 42n })
		const socket = { tabId: 1, connectionName: 0n }
		const connection = { port: createPort(1).port, socket, websiteOrigin: 'https://blocked.invalid', approved: true, wantsToConnect: true }
		const connections: WebsiteTabConnections = new Map([[1, { connections: { [modules.websiteSocketToString(socket)]: connection } }]])
		await modules.updateTabState(1, previous => ({ ...previous, website: { websiteOrigin: 'https://blocked.invalid', icon: undefined, title: undefined } }))
		await modules.updateWebsiteAccess(() => [{ website: { websiteOrigin: 'https://blocked.invalid' }, access: true, declarativeNetRequestBlockMode: 'block-all' }])
		Object.defineProperty(browser.declarativeNetRequest, 'updateDynamicRules', { configurable: true, value: async () => { throw new Error('Cannot reconcile request blocking rules') } })
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const reply = await addOrModifyAddressBookEntry(createTestSimulationServicesOwner({ ethereum, tokenPriceService }), connections, () => scheduleAddressBookChangePublication(ethereum.getRpcEntry()), {
			method: 'popup_addOrModifyAddressBookEntry', data: { type: 'contact', address: 42n, name: 'Saved account', entrySource: 'User', useAsActiveAddress: true, askForAddressAccess: true },
		})
		assert.equal(reply.ok, false)
		assert.match('message' in reply ? reply.message : '', /Cannot reconcile request blocking rules/)
		assert.equal(connection.approved, false)
		assert.equal((await modules.getUserAddressBookEntries()).some(entry => entry.address === 42n && entry.name === 'Saved account'), true)
		await waitForBackgroundTasks()
		assert.equal(runtimeMessages.some(message => message.method === 'popup_addressBookEntriesChanged'), true)
		assert.match((await modules.getTabState(1)).tabIconDetails.iconReason, /has PENDING access request for Saved account/u)
	})

	test.each([false, true])('access UI failure is awaited and reported only by the synchronous API (deferred=%s)', async deferred => {
		installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { reconcileWebsiteApprovalAccesses, startWebsiteAccessUiUpdateInBackground, updateWebsiteApprovalAccesses } = await import('../../app/ts/background/accessManagement.js')
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const owner = createTestSimulationServicesOwner({ ethereum, tokenPriceService })
		const settings = await modules.requireSettingsWithReadableNetwork()
		let reconciliationCompleted = false
		const connections: WebsiteTabConnections = Object.assign(new Map(), {
			lifecycle: { accessReconciled: () => { reconciliationCompleted = true } },
		})
		const originalGet = browser.storage.local.get.bind(browser.storage.local)
		Object.defineProperty(browser.storage.local, 'get', { configurable: true, value: async (keys?: string | string[] | Record<string, unknown>) => {
			if (reconciliationCompleted && keys === undefined) throw new Error('Cannot read access icon targets')
			return await originalGet(keys)
		} })
		if (deferred) {
			const update = await reconcileWebsiteApprovalAccesses(connections, settings)
			startWebsiteAccessUiUpdateInBackground(owner, connections, update, false)
			await waitForBackgroundTasks()
			assert.equal((await modules.getLatestUnexpectedError())?.data.message, 'Cannot read access icon targets')
		} else {
			// No background task is involved, so the failure is reported by the time the awaited call resolves.
			await updateWebsiteApprovalAccesses(owner, connections, settings, false)
			assert.equal((await modules.getLatestUnexpectedError())?.data.message, 'Cannot read access icon targets')
		}
	})

	test('reports follow-up failures after a local command has completed', async () => {
		installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { backgroundTaskSupervisor } = await import('../../app/ts/background/backgroundTasks.js')
		const release = createDeferredSignal()
		const completion = backgroundTaskSupervisor.start({ source: 'test_deferred_ui', details: { address: 42n } }, async () => { await release.promise; throw new Error('Deferred UI work failed') })
		assert.equal(await modules.getLatestUnexpectedError(), undefined)
		assert.ok(backgroundTaskSupervisor.getPendingTasks().some(task => task.source === 'test_deferred_ui'))
		release.resolve()
		await waitForBackgroundTasks()
		assert.equal((await completion).status, 'failed')
		const reported = await modules.getLatestUnexpectedError()
		assert.equal(reported?.data.message, 'Deferred UI work failed')
		assert.equal(reported?.data.source, 'test_deferred_ui')
		assert.deepEqual(backgroundTaskSupervisor.getPendingTasks(), [])
	})

	test.each([false, true])('superseded visualization errors are reported or propagated (throw=%s)', async throwOnUnexpectedError => {
		installLegacyBackgroundBrowserMock()
		const modules = await loadModules()
		const { captureSimulationSnapshot } = await import('../../app/ts/background/simulationUpdating.js')
		const { updatePopupVisualisationState, publishPendingPopupVisualisation } = await import('../../app/ts/background/popupVisualisationUpdater.js')
		await modules.changeSimulationMode({ simulationMode: true, activeSimulationAddress: signedTransaction.from, activeSigningAddress: signedTransaction.from })
		await modules.updateInterceptorTransactionStack(() => ({ operations: [{ type: 'Transaction', preSimulationTransaction: transaction }] }))
		const snapshot = await captureSimulationSnapshot()
		const started = createDeferredSignal()
		const release = createDeferredSignal()
		const error = new Error('Superseded visualization failed unexpectedly')
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		const refresh = updatePopupVisualisationState(ethereum, tokenPriceService, { throwOnUnexpectedError, snapshot, dependencies: {
			getUpdatedState: async (_ethereum, builtInput) => ({ kind: 'simulated', value: { ...pendingTransaction.popupVisualisation.data.simulationState, rpcNetwork: ethereum.getRpcEntry(), simulationStateInput: builtInput.simulationStateInput } }),
			visualize: async () => { started.resolve(); await release.promise; throw error },
		} }).then(() => undefined, caught => caught)
		try {
			await started.promise
			await publishPendingPopupVisualisation(true)
		} finally { release.resolve() }
		const outcome = await refresh
		if (throwOnUnexpectedError) assert.equal(outcome, error)
		else assert.equal((await modules.getLatestUnexpectedError())?.data.message, error.message)
		const stored = await modules.getPopupVisualisationForDisplay()
		assert.equal(stored.simulationResultState, 'invalid')
		assert.equal(stored.simulationUpdatingState, 'updating')
	})

	test('metadata refresh preserves gas edits made while visualization is pending', async () => {
		installLegacyBackgroundBrowserMock()
		const { browserStorageLocalSet } = await import('../../app/ts/utils/storageUtils.js')
		const modules = await loadModules()
		const { setGasLimitForTransaction } = await import('../../app/ts/background/windows/confirmTransaction.js')
		const { refreshPopupConfirmTransactionMetadata } = await import('../../app/ts/background/popupMessageHandlers.js')
		await browserStorageLocalSet({ pendingTransactionsAndMessages: [pendingTransaction] })
		const started = createDeferredSignal()
		const release = createDeferredSignal()
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		ethereum.getBlockNumber = async () => 123n
		const refresh = refreshPopupConfirmTransactionMetadata(ethereum, tokenPriceService, undefined, {
			visualize: async () => {
				started.resolve()
				await release.promise
				return pendingTransaction.popupVisualisation.data
			},
			visualisation: { update: async () => undefined },
		})
		try {
			await started.promise
			await setGasLimitForTransaction(pendingTransaction.transactionIdentifier, 30_000n)
		} finally { release.resolve(); await refresh }
		const [edited] = await modules.getPendingTransactionsAndMessages()
		assert.ok(edited?.type === 'Transaction' && edited.originalRequestParameters.method === 'eth_sendTransaction')
		assert.equal(edited.originalRequestParameters.params[0].gas, 30_000n)
		assert.equal(isPendingTransactionGasLimitCurrent(edited), false)
	})

	test('gas edits invalidate approval until matching simulation results arrive', async () => {
		installLegacyBackgroundBrowserMock()
		const { browserStorageLocalSet } = await import('../../app/ts/utils/storageUtils.js')
		const modules = await loadModules()
		const { setGasLimitForTransaction, resolvePendingTransactionOrMessage } = await import('../../app/ts/background/windows/confirmTransaction.js')
		await browserStorageLocalSet({ pendingTransactionsAndMessages: [pendingTransaction] })
		assert.equal(isPendingTransactionGasLimitCurrent(pendingTransaction), true)
		await setGasLimitForTransaction(pendingTransaction.transactionIdentifier, 30_000n)
		const [edited] = await modules.getPendingTransactionsAndMessages()
		assert.ok(edited)
		assert.equal(isPendingTransactionGasLimitCurrent(edited), false)
		const { ethereum, tokenPriceService } = createEthereumWithGetBlockCounter({ count: 0 })
		assert.equal(await resolvePendingTransactionOrMessage(ethereum, tokenPriceService, new Map(), { method: 'popup_confirmDialog', data: { uniqueRequestIdentifier: pendingTransaction.uniqueRequestIdentifier, action: 'accept' } }), false)
		assert.equal((await modules.getPendingTransactionsAndMessages()).length, 1)
	})
})
