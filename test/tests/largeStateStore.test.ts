import * as assert from 'assert'
import { afterEach, describe, test } from 'bun:test'
import { estimateSerializedStateBytes, formatEstimatedBytes, getLargeStateValue, prepareLargeStateWrite, removeLargeStateValue, setLargeStateValue, setLargeStateValues } from '../../app/ts/utils/largeStateStore.js'
import { CompleteVisualizedSimulation, createPassthroughCompleteVisualizedSimulation, InterceptorTransactionStack } from '../../app/ts/types/visualizer-types.js'
import { getPopupVisualisationForDisplay, setStoredPopupVisualisationState, updateStoredPopupVisualisation } from '../../app/ts/background/popupVisualisationStorage.js'
import { updateInterceptorTransactionStack, updateTransactionState } from '../../app/ts/background/requestStateStorage.js'
import { serialize } from '../../app/ts/types/wire-types.js'
import { GnosisSafeTransactionStacks } from '../../app/ts/types/gnosisSafeTypes.js'
import { updatePopupVisualisationState } from '../../app/ts/background/popupVisualisationUpdater.js'
import { EthereumClientService } from '../../app/ts/simulation/services/EthereumClientService.js'
import { TokenPriceService } from '../../app/ts/simulation/services/priceEstimator.js'
import { RpcNetwork } from '../../app/ts/types/rpc.js'

const stack: InterceptorTransactionStack = {
	operations: [{
		type: 'TimeManipulation',
		blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 11n, deltaUnit: 'Seconds' },
	}],
}

const staleStack: InterceptorTransactionStack = {
	operations: [{
		type: 'TimeManipulation',
		blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 7n, deltaUnit: 'Seconds' },
	}],
}

const transactionStackDeleteMarkerKey = 'interceptorLargeStateDeleted:interceptorTransactionStack'
const transactionStackMigratedMarkerKey = 'interceptorLargeStateMigrated:interceptorTransactionStack'

type StorageGetKeys = string | string[] | Record<string, unknown> | null | undefined

type FakeIndexedDbOptions = {
	readonly openErrors?: readonly Error[]
	readonly getError?: Error
	readonly getErrorKey?: string
	readonly putError?: Error
	readonly deleteError?: Error
	readonly putTransactionAbortAfterRequestSuccess?: Error
	readonly transactionError?: Error
}

type FakeRequest<T> = {
	error?: Error
	result: T
	onblocked?: () => void
	onerror?: () => void
	onsuccess?: () => void
	onupgradeneeded?: () => void
}

type FakeObjectStore = {
	delete: (key: string) => FakeRequest<undefined>
	get: (key: string) => FakeRequest<unknown>
	put: (value: unknown, key: string) => FakeRequest<string>
}

type FakeTransaction = {
	error?: Error
	onabort?: () => void
	oncomplete?: () => void
	onerror?: () => void
}

type FakeTransactionWithStore = FakeTransaction & {
	objectStore: () => FakeObjectStore
}

function createFakeRequest<T>(result: T): FakeRequest<T> {
	return { result }
}

function finishFakeRequest<T>(
	request: FakeRequest<T>,
	transaction: FakeTransaction,
	requestError: Error | undefined,
	transactionAbortAfterRequestSuccess: Error | undefined,
	pendingChange?: () => void,
) {
	queueMicrotask(() => {
		if (requestError !== undefined) {
			request.error = requestError
			request.onerror?.()
			return
		}
		request.onsuccess?.()
		queueMicrotask(() => {
			if (transactionAbortAfterRequestSuccess !== undefined) {
				transaction.error = transactionAbortAfterRequestSuccess
				transaction.onabort?.()
				return
			}
			pendingChange?.()
			transaction.oncomplete?.()
		})
	})
}

function createStorageGetResult(keys: StorageGetKeys, storageState: Record<string, unknown>) {
	if (keys === undefined || keys === null) return { ...storageState }
	if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => key in storageState).map((key) => [key, storageState[key]]))
	if (typeof keys === 'string') return keys in storageState ? { [keys]: storageState[keys] } : {}
	return Object.fromEntries(Object.entries(keys).map(([key, defaultValue]) => [key, key in storageState ? storageState[key] : defaultValue]))
}

function installBrowserStorage(storageState: Record<string, unknown>, beforeSet?: (items: Record<string, unknown>) => Promise<void>) {
	Object.defineProperty(globalThis, 'browser', {
		value: {
			storage: {
				local: {
					async get(keys?: StorageGetKeys) {
						return createStorageGetResult(keys, storageState)
					},
					async set(items: Record<string, unknown>) {
						await beforeSet?.(items)
						Object.assign(storageState, items)
					},
					async remove(keys: string | string[]) {
						for (const key of Array.isArray(keys) ? keys : [keys]) delete storageState[key]
					},
				},
			},
		},
		configurable: true,
		writable: true,
	})
}

function installFakeIndexedDb(indexedDbState: Map<string, unknown>, options: FakeIndexedDbOptions) {
	let hasLargeStateStore = false
	const fakeDb = {
		createObjectStore(_name: string) {
			hasLargeStateStore = true
			return undefined
		},
		objectStoreNames: {
			contains(_name: string) {
				return hasLargeStateStore
			},
		},
		transaction(_storeName: string, _mode: string) {
			if (options.transactionError !== undefined) throw options.transactionError
			let store: FakeObjectStore
			const transaction: FakeTransactionWithStore = {
				objectStore: () => store,
			}
			store = {
				get(key: string) {
					const request = createFakeRequest(indexedDbState.get(key))
					finishFakeRequest(request, transaction, options.getErrorKey === undefined || options.getErrorKey === key ? options.getError : undefined, undefined)
					return request
				},
				put(value: unknown, key: string) {
					const request = createFakeRequest(key)
					finishFakeRequest(request, transaction, options.putError, options.putTransactionAbortAfterRequestSuccess, () => indexedDbState.set(key, value))
					return request
				},
				delete(key: string) {
					const request = createFakeRequest(undefined)
					finishFakeRequest(request, transaction, options.deleteError, undefined, () => indexedDbState.delete(key))
					return request
				},
			}
			return transaction
		},
	}
	let openAttemptCount = 0
	const fakeIndexedDb = {
		open(_name: string, _version?: number) {
			const request = createFakeRequest(fakeDb)
			const openError = options.openErrors?.[openAttemptCount]
			openAttemptCount += 1
			queueMicrotask(() => {
				if (openError !== undefined) {
					request.error = openError
					request.onerror?.()
					return
				}
				request.onupgradeneeded?.()
				request.onsuccess?.()
			})
			return request
		},
	}
	Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDb, configurable: true, writable: true })
	return fakeIndexedDb
}

function installLargeStateEnvironment(options: FakeIndexedDbOptions = {}, beforeStorageSet?: (items: Record<string, unknown>) => Promise<void>) {
	const storageState: Record<string, unknown> = {}
	const indexedDbState = new Map<string, unknown>()
	installBrowserStorage(storageState, beforeStorageSet)
	const fakeIndexedDb = installFakeIndexedDb(indexedDbState, options)
	return { fakeIndexedDb, indexedDbState, storageState }
}

function serializedStack(value: InterceptorTransactionStack = stack) {
	return serialize(InterceptorTransactionStack, value)
}

afterEach(() => {
	Object.defineProperty(globalThis, 'browser', { value: undefined, configurable: true, writable: true })
	Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true })
})

describe('large state store helpers', () => {
	test('estimate serialized bytes for persisted stack state', () => {
		const bytes = estimateSerializedStateBytes(InterceptorTransactionStack, stack)

		assert.equal(typeof bytes, 'number')
		assert.ok(bytes > 0)
	})

	test('format estimated byte sizes into readable units', () => {
		assert.equal(formatEstimatedBytes(512), '512 B')
		assert.equal(formatEstimatedBytes(2048), '2.0 KiB')
		assert.equal(formatEstimatedBytes(2 * 1024 * 1024), '2.00 MiB')
	})

	test('interruption at the migration marker leaves both stacks at the previous commit', async () => {
		const { storageState, indexedDbState } = installLargeStateEnvironment({}, async (items) => {
			if (items[transactionStackMigratedMarkerKey] === true) throw new Error('interrupted handoff')
		})
		storageState.interceptorTransactionStack = serializedStack(staleStack)
		await assert.rejects(setLargeStateValues([
			prepareLargeStateWrite('interceptorTransactionStack', InterceptorTransactionStack, stack),
			prepareLargeStateWrite('safeTransactionStacks', GnosisSafeTransactionStacks, []),
		]), /interrupted handoff/)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack(staleStack))
		assert.equal(indexedDbState.has('safeTransactionStacks'), false)
	})

	test('preserves unreadable future stack data during rollback', async () => {
		const { indexedDbState } = installLargeStateEnvironment()
		const future = { operations: [{ type: 'future' }] }
		indexedDbState.set('interceptorTransactionStack', future)
		await assert.rejects(getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), /preserved/)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), future)
	})

	test('stores and reads large state from IndexedDB', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment()

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)
		assert.equal('interceptorTransactionStack' in storageState, false)
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
	})

	test('stores transaction and Gnosis Safe stacks in one IndexedDB batch', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment()

		await setLargeStateValues([
			prepareLargeStateWrite('interceptorTransactionStack', InterceptorTransactionStack, stack),
			prepareLargeStateWrite('safeTransactionStacks', GnosisSafeTransactionStacks, []),
		])

		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		assert.deepEqual(indexedDbState.get('safeTransactionStacks'), [])
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
		assert.equal(storageState['interceptorLargeStateMigrated:safeTransactionStacks'], true)
	})

	test('does not let a fallback read overwrite a newly committed IndexedDB batch', async () => {
		let releaseMarkerWrite = () => undefined
		const markerWriteReleased = new Promise<void>((resolve) => {
			releaseMarkerWrite = () => resolve()
		})
		let markMarkerWriteStarted = () => undefined
		const markerWriteStarted = new Promise<void>((resolve) => {
			markMarkerWriteStarted = () => resolve()
		})
		const { indexedDbState, storageState } = installLargeStateEnvironment({}, async (items) => {
			if (items[transactionStackMigratedMarkerKey] !== true) return
			markMarkerWriteStarted()
			await markerWriteReleased
		})
		storageState.interceptorTransactionStack = serializedStack(staleStack)
		storageState[transactionStackMigratedMarkerKey] = false

		const write = setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)
		await markerWriteStarted
		const concurrentRead = getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack)
		releaseMarkerWrite()

		await write
		assert.deepEqual(await concurrentRead, stack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
	})

	test('falls back with both transaction-state records when an IndexedDB batch fails', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ putError: new Error('put failed') })

		await setLargeStateValues([
			prepareLargeStateWrite('interceptorTransactionStack', InterceptorTransactionStack, stack),
			prepareLargeStateWrite('safeTransactionStacks', GnosisSafeTransactionStacks, []),
		])

		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.equal(indexedDbState.has('safeTransactionStacks'), false)
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
		assert.deepEqual(storageState.safeTransactionStacks, [])
	})

	test('falls back to storage.local when IndexedDB writes fail', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ putError: new Error('put failed') })

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)

		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
	})

	test('retries IndexedDB open after a transient open failure', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ openErrors: [new Error('open failed')] })

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)
		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
	})

	test('reads storage.local fallback over stale IndexedDB after write failure', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ putError: new Error('put failed') })
		indexedDbState.set('interceptorTransactionStack', serializedStack(staleStack))

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack(staleStack))
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
	})

	test('preserves legacy storage.local backup after a successful migration', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment()
		storageState.interceptorTransactionStack = serializedStack()

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
	})

	test('reads IndexedDB over a migrated storage.local backup after newer writes', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment()
		storageState.interceptorTransactionStack = serializedStack(staleStack)

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), staleStack)

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)

		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack(staleStack))
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
	})

	test('clears the migration marker when writes fall back to storage.local', async () => {
		const { fakeIndexedDb, indexedDbState, storageState } = installLargeStateEnvironment()
		storageState.interceptorTransactionStack = serializedStack(staleStack)

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), staleStack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack(staleStack))
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)

		Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true })

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)

		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
		assert.equal(storageState[transactionStackDeleteMarkerKey], false)
		assert.equal(storageState[transactionStackMigratedMarkerKey], false)

		Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDb, configurable: true, writable: true })

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
	})

	test('fallback writes overwrite stale marker values in one storage.local write', async () => {
		const { fakeIndexedDb, indexedDbState, storageState } = installLargeStateEnvironment()
		indexedDbState.set('interceptorTransactionStack', serializedStack(staleStack))
		storageState[transactionStackDeleteMarkerKey] = true
		storageState[transactionStackMigratedMarkerKey] = true
		Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true })

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)

		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
		assert.equal(storageState[transactionStackDeleteMarkerKey], false)
		assert.equal(storageState[transactionStackMigratedMarkerKey], false)

		Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDb, configurable: true, writable: true })

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
	})

	test('reads an authoritative local value over a stale delete marker from earlier fallback writes', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment()
		indexedDbState.set('interceptorTransactionStack', serializedStack(staleStack))
		storageState.interceptorTransactionStack = serializedStack()
		storageState[transactionStackDeleteMarkerKey] = true
		storageState[transactionStackMigratedMarkerKey] = false

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		assert.equal(storageState[transactionStackDeleteMarkerKey], false)
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
	})

	test('falls back to storage.local when IndexedDB write transaction aborts after request success', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ putTransactionAbortAfterRequestSuccess: new Error('commit failed') })

		await setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, stack)

		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
	})

	test('reads legacy storage.local when IndexedDB reads fail', async () => {
		const { storageState } = installLargeStateEnvironment({ getError: new Error('get failed') })
		storageState.interceptorTransactionStack = serializedStack()

		const value = await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack)

		assert.deepEqual(value, stack)
	})

	test('rejects IndexedDB read failures instead of returning a stale migrated backup', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ getError: new Error('get failed') })
		indexedDbState.set('interceptorTransactionStack', serializedStack())
		storageState.interceptorTransactionStack = serializedStack(staleStack)
		storageState[transactionStackMigratedMarkerKey] = true

		await assert.rejects(
			getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack),
			/get failed/,
		)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack(staleStack))
	})

	test('rejects IndexedDB open failures when state is not authoritative in storage.local', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ openErrors: [new Error('open failed')] })
		indexedDbState.set('interceptorTransactionStack', serializedStack())
		storageState[transactionStackMigratedMarkerKey] = true

		await assert.rejects(
			getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack),
			/open failed/,
		)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
	})

	for (const failure of ['read', 'open']) {
		test(`preserves persisted popup visualisation when IndexedDB ${ failure } fails`, async () => {
			const error = new Error(`popup ${ failure } failed`)
			const { indexedDbState, storageState } = installLargeStateEnvironment(failure === 'read' ? { getError: error } : { openErrors: [error] })
			const savedResults = createPassthroughCompleteVisualizedSimulation(77, 'done', 2)
			const serializedResults = serialize(CompleteVisualizedSimulation, savedResults)
			indexedDbState.set('popupVisualisation', serializedResults)
			storageState['interceptorLargeStateMigrated:popupVisualisation'] = true
			const previousLocalState = { ...storageState }

			await assert.rejects(getPopupVisualisationForDisplay(), (caught: unknown) => caught === error)
			assert.deepEqual(indexedDbState.get('popupVisualisation'), serializedResults)
			assert.deepEqual(storageState, previousLocalState)

			// A later successful read must still return the saved results, not an empty replacement.
			installFakeIndexedDb(indexedDbState, {})
			assert.deepEqual(await getPopupVisualisationForDisplay(), savedResults)
		})
	}

	for (const key of ['interceptorTransactionStack', 'safeTransactionStacks']) {
		test(`aborts transaction-state updates when ${ key } cannot be read`, async () => {
			const error = new Error('read failed')
			const { indexedDbState, storageState } = installLargeStateEnvironment({ getError: error })
			if (key === 'safeTransactionStacks') {
				storageState.interceptorTransactionStack = serializedStack()
			} else {
				indexedDbState.set('interceptorTransactionStack', serializedStack())
			}
			await assert.rejects(updateTransactionState(() => assert.fail('must not update unreadable state')), (caught: unknown) => caught === error)
			if (key === 'interceptorTransactionStack') {
				await assert.rejects(updateInterceptorTransactionStack(() => assert.fail('must not update unreadable stack')), (caught: unknown) => caught === error)
			}
			assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
			assert.equal(indexedDbState.has('safeTransactionStacks'), false)
		})
	}

	test('aborts popup updates when the previous visualisation cannot be read', async () => {
		const error = new Error('read failed')
		const { indexedDbState, storageState } = installLargeStateEnvironment({ getError: error })
		const savedResults = serialize(CompleteVisualizedSimulation, createPassthroughCompleteVisualizedSimulation(77, 'done', 2))
		indexedDbState.set('popupVisualisation', savedResults)

		await assert.rejects(updateStoredPopupVisualisation(async () => assert.fail('must not update unreadable visualisation')), (caught: unknown) => caught === error)
		assert.deepEqual(indexedDbState.get('popupVisualisation'), savedResults)
		assert.deepEqual(storageState, {})
	})

	for (const store of ['IndexedDB', 'storage.local']) {
		test(`rebuilds a popup visualisation stored in an unsupported format in ${ store }`, async () => {
			const { indexedDbState, storageState } = installLargeStateEnvironment()
			const unsupported = { format: 'from another release' }
			if (store === 'IndexedDB') indexedDbState.set('popupVisualisation', unsupported)
			else storageState.popupVisualisation = unsupported

			assert.equal((await getPopupVisualisationForDisplay()).simulationId, createPassthroughCompleteVisualizedSimulation().simulationId)
			const rebuilt = createPassthroughCompleteVisualizedSimulation(77, 'done', 2)
			await setStoredPopupVisualisationState(rebuilt)
			assert.deepEqual(await getPopupVisualisationForDisplay(), rebuilt)
		})
	}

	test('preserves popup results when simulation refresh cannot read the transaction stack', async () => {
		const error = new Error('transaction stack read failed')
		const { indexedDbState, storageState } = installLargeStateEnvironment({ getError: error, getErrorKey: 'interceptorTransactionStack' })
		const savedResults = serialize(CompleteVisualizedSimulation, createPassthroughCompleteVisualizedSimulation(77, 'done', 2))
		indexedDbState.set('popupVisualisation', savedResults)
		indexedDbState.set('interceptorTransactionStack', serializedStack())
		const rpcNetwork = { name: 'Ethereum', chainId: 1n, httpsRpc: 'https://ethereum.example', currencyName: 'Ether', currencyTicker: 'ETH', primary: true, minimized: false }
		const rpcStorage = { activeRpcNetwork: serialize(RpcNetwork, rpcNetwork), rpcEntries: [serialize(RpcNetwork, rpcNetwork)] }
		Object.assign(storageState, rpcStorage)
		const ethereum = new EthereumClientService({
			rpcUrl: rpcNetwork.httpsRpc,
			clearCache: () => undefined,
			jsonRpcRequest: async () => assert.fail('must not simulate an unreadable stack'),
		}, async () => undefined, async () => undefined, rpcNetwork)

		await assert.rejects(updatePopupVisualisationState(ethereum, new TokenPriceService(ethereum, 0), { throwOnUnexpectedError: true }), (caught: unknown) => caught === error)
		assert.deepEqual(indexedDbState.get('popupVisualisation'), savedResults)
		assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		assert.deepEqual(storageState, rpcStorage)
	})

	for (const operation of ['write', 'delete']) {
		test(`rejects ${ operation } when the local fallback cannot persist the operation`, async () => {
			const error = new Error('local persistence failed')
			const { indexedDbState } = installLargeStateEnvironment({ putError: new Error('put failed'), deleteError: new Error('delete failed') }, async () => { throw error })
			indexedDbState.set('interceptorTransactionStack', serializedStack())

			await assert.rejects(
				operation === 'write'
					? setLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack, staleStack)
					: removeLargeStateValue('interceptorTransactionStack'),
				(caught: unknown) => caught === error,
			)
			assert.deepEqual(indexedDbState.get('interceptorTransactionStack'), serializedStack())
		})
	}

	test('keeps legacy storage.local value when IndexedDB migration writes fail', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ putError: new Error('put failed') })
		storageState.interceptorTransactionStack = serializedStack()

		const value = await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack)

		assert.deepEqual(value, stack)
		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
	})

	test('keeps legacy storage.local value when IndexedDB migration transaction aborts after request success', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ putTransactionAbortAfterRequestSuccess: new Error('commit failed') })
		storageState.interceptorTransactionStack = serializedStack()

		const value = await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack)

		assert.deepEqual(value, stack)
		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
	})

	test('removes legacy storage.local value when IndexedDB deletes fail', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment({ deleteError: new Error('delete failed') })
		indexedDbState.set('interceptorTransactionStack', serializedStack())
		storageState.interceptorTransactionStack = serializedStack()

		await removeLargeStateValue('interceptorTransactionStack')

		assert.equal('interceptorTransactionStack' in storageState, false)
		assert.equal(storageState[transactionStackDeleteMarkerKey], true)
		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), undefined)
		assert.equal(storageState[transactionStackDeleteMarkerKey], true)
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
	})

	test('preserves the migrated storage.local backup after IndexedDB deletes succeed', async () => {
		const { indexedDbState, storageState } = installLargeStateEnvironment()
		storageState.interceptorTransactionStack = serializedStack()

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), stack)

		await removeLargeStateValue('interceptorTransactionStack')

		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.deepEqual(storageState.interceptorTransactionStack, serializedStack())
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), undefined)
	})

	test('keeps stale IndexedDB hidden when large state is removed during an IndexedDB outage', async () => {
		const { fakeIndexedDb, indexedDbState, storageState } = installLargeStateEnvironment()
		indexedDbState.set('interceptorTransactionStack', serializedStack())
		storageState.interceptorTransactionStack = serializedStack()
		Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true })

		await removeLargeStateValue('interceptorTransactionStack')

		assert.equal('interceptorTransactionStack' in storageState, false)
		assert.equal(storageState[transactionStackDeleteMarkerKey], true)

		Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDb, configurable: true, writable: true })

		assert.deepEqual(await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack), undefined)
		assert.equal(indexedDbState.has('interceptorTransactionStack'), false)
		assert.equal(storageState[transactionStackDeleteMarkerKey], false)
		assert.equal(storageState[transactionStackMigratedMarkerKey], true)
	})

	test('falls back to storage.local when IndexedDB transactions fail', async () => {
		const { storageState } = installLargeStateEnvironment({ transactionError: new Error('transaction failed') })
		storageState.interceptorTransactionStack = serializedStack()

		const value = await getLargeStateValue('interceptorTransactionStack', InterceptorTransactionStack)

		assert.deepEqual(value, stack)
	})
})
