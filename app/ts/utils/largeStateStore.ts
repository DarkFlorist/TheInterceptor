import { writeLocalStorage } from './localStorageWrites.js'
import type * as funtypes from 'funtypes'
import { serialize } from '../types/wire-types.js'
import { Semaphore } from './semaphore.js'
import { assertNever } from './typescript.js'

export type LargeStateStorageKey = 'interceptorTransactionStack' | 'popupVisualisation' | 'safeTransactionStacks' | 'confirmationReceipts'

const LARGE_STATE_DB_NAME = 'interceptorLargeState'
const LARGE_STATE_STORE_NAME = 'largeState'
const LARGE_STATE_DELETE_MARKER_PREFIX = 'interceptorLargeStateDeleted:'
const LARGE_STATE_MIGRATED_MARKER_PREFIX = 'interceptorLargeStateMigrated:'

type IndexedDbLookup =
	| { kind: 'available', found: false }
	| { kind: 'available', found: true, value: unknown }
	| { kind: 'unavailable' }

type LegacyLocalLookup =
	| { kind: 'backup', value: unknown }
	| { kind: 'deleted' }
	| { kind: 'found', value: unknown }
	| { kind: 'missing' }

type LargeStateDeleteMarkerKey = `interceptorLargeStateDeleted:${ LargeStateStorageKey }`

type LargeStateMigratedMarkerKey = `interceptorLargeStateMigrated:${ LargeStateStorageKey }`

type LargeStateWrite = {
	readonly key: LargeStateStorageKey
	readonly serializedValue: unknown
}

const largeStateWrite = Symbol('largeStateWrite')

// The write sits behind a symbol this module does not export, so other modules can only get one from prepareLargeStateWrite, whose keys lint:storage-owners checks, and cannot change its key afterwards.
export type PreparedLargeStateWrite = { readonly [largeStateWrite]: LargeStateWrite }

let indexedDbPromise: Promise<IDBDatabase | undefined> | undefined
let indexedDbSource: IDBFactory | undefined
const largeStateSemaphore = new Semaphore(1)

function canUseIndexedDb() {
	return typeof indexedDB !== 'undefined'
}

async function openLargeStateDb() {
	if (!canUseIndexedDb()) return undefined
	if (indexedDbSource !== indexedDB) {
		indexedDbSource = indexedDB
		indexedDbPromise = undefined
	}
	if (indexedDbPromise !== undefined) return indexedDbPromise
	const openPromise = new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(LARGE_STATE_DB_NAME, 1)
		request.onupgradeneeded = () => {
			const db = request.result
			if (!db.objectStoreNames.contains(LARGE_STATE_STORE_NAME)) db.createObjectStore(LARGE_STATE_STORE_NAME)
		}
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error ?? new Error('Failed to open large state IndexedDB database'))
		request.onblocked = () => reject(new Error('Large state IndexedDB database open was blocked'))
	})
	const retryableOpenPromise = openPromise.catch((error) => {
		if (indexedDbPromise === retryableOpenPromise) indexedDbPromise = undefined
		throw error
	})
	indexedDbPromise = retryableOpenPromise
	return indexedDbPromise
}

async function runIndexedDbRequest<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>) {
	const db = await openLargeStateDb()
	if (db === undefined) return { kind: 'unavailable' as const }
	return await new Promise<{ kind: 'available', value: T }>((resolve, reject) => {
		const transaction = db.transaction(LARGE_STATE_STORE_NAME, mode)
		const store = transaction.objectStore(LARGE_STATE_STORE_NAME)
		const request = operation(store)
		let requestResult: { value: T } | undefined
		request.onsuccess = () => {
			requestResult = { value: request.result }
		}
		request.onerror = () => reject(request.error ?? new Error(`Large state IndexedDB ${ mode } request failed`))
		transaction.oncomplete = () => {
			if (requestResult === undefined) {
				reject(new Error(`Large state IndexedDB ${ mode } transaction completed before the request succeeded`))
				return
			}
			resolve({ kind: 'available', value: requestResult.value })
		}
		transaction.onabort = () => reject(transaction.error ?? new Error(`Large state IndexedDB ${ mode } transaction aborted`))
		transaction.onerror = () => reject(transaction.error ?? new Error(`Large state IndexedDB ${ mode } transaction failed`))
	})
}

function warnIndexedDbRequestFailure(action: string, error: unknown, consequence = 'falling back to storage.local.') {
	console.warn(`IndexedDB ${ action } failed for large state persistence, ${ consequence }`)
	console.warn(error)
}

async function getIndexedDbValue(key: LargeStateStorageKey): Promise<IndexedDbLookup> {
	try {
		const result = await runIndexedDbRequest('readonly', (store) => store.get(key))
		if (result.kind === 'unavailable') return result
		if (result.value === undefined) return { kind: 'available', found: false }
		return { kind: 'available', found: true, value: result.value }
	} catch (error) {
		warnIndexedDbRequestFailure('read', error, 'leaving the stored state unchanged.')
		throw error
	}
}

// A failed migration leaves the authoritative local value intact; callers may keep using it.
async function setIndexedDbValue(key: LargeStateStorageKey, value: unknown) {
	try {
		const result = await runIndexedDbRequest('readwrite', (store) => store.put(value, key))
		return result.kind === 'available'
	} catch (error) {
		warnIndexedDbRequestFailure('write', error)
		return false
	}
}

// Failure is recoverable only by committing the requested values and authority markers to storage.local.
async function setIndexedDbValues(writes: readonly LargeStateWrite[]) {
	try {
		const db = await openLargeStateDb()
		if (db === undefined) return false
		await new Promise<void>((resolve, reject) => {
			const transaction = db.transaction(LARGE_STATE_STORE_NAME, 'readwrite')
			const store = transaction.objectStore(LARGE_STATE_STORE_NAME)
			for (const write of writes) {
				const request = store.put(write.serializedValue, write.key)
				request.onerror = () => reject(request.error ?? new Error(`Large state IndexedDB batch write failed for ${ write.key }`))
			}
			transaction.oncomplete = () => resolve()
			transaction.onabort = () => reject(transaction.error ?? new Error('Large state IndexedDB batch transaction aborted'))
			transaction.onerror = () => reject(transaction.error ?? new Error('Large state IndexedDB batch transaction failed'))
		})
		return true
	} catch (error) {
		warnIndexedDbRequestFailure('batch write', error)
		return false
	}
}

// Mutation callers persist a local tombstone on failure; cleanup of already-invalid data may wait for a later read.
async function removeIndexedDbValue(key: LargeStateStorageKey) {
	try {
		const result = await runIndexedDbRequest('readwrite', (store) => store.delete(key))
		return result.kind === 'available'
	} catch (error) {
		warnIndexedDbRequestFailure('delete', error)
		return false
	}
}

function getLegacyDeleteMarkerKey(key: LargeStateStorageKey): LargeStateDeleteMarkerKey {
	switch (key) {
		case 'interceptorTransactionStack': return `${ LARGE_STATE_DELETE_MARKER_PREFIX }interceptorTransactionStack`
		case 'popupVisualisation': return `${ LARGE_STATE_DELETE_MARKER_PREFIX }popupVisualisation`
		case 'confirmationReceipts': return `${ LARGE_STATE_DELETE_MARKER_PREFIX }confirmationReceipts`
		case 'safeTransactionStacks': return `${ LARGE_STATE_DELETE_MARKER_PREFIX }safeTransactionStacks`
		default: return assertNever(key)
	}
}

function getLegacyMigratedMarkerKey(key: LargeStateStorageKey): LargeStateMigratedMarkerKey {
	switch (key) {
		case 'interceptorTransactionStack': return `${ LARGE_STATE_MIGRATED_MARKER_PREFIX }interceptorTransactionStack`
		case 'popupVisualisation': return `${ LARGE_STATE_MIGRATED_MARKER_PREFIX }popupVisualisation`
		case 'confirmationReceipts': return `${ LARGE_STATE_MIGRATED_MARKER_PREFIX }confirmationReceipts`
		case 'safeTransactionStacks': return `${ LARGE_STATE_MIGRATED_MARKER_PREFIX }safeTransactionStacks`
		default: return assertNever(key)
	}
}

async function getLegacyLocalLookup(key: LargeStateStorageKey): Promise<LegacyLocalLookup> {
	const deleteMarkerKey = getLegacyDeleteMarkerKey(key)
	const migratedMarkerKey = getLegacyMigratedMarkerKey(key)
	const localValue = await browser.storage.local.get([key, deleteMarkerKey, migratedMarkerKey])
	if (localValue[key] !== undefined && localValue[migratedMarkerKey] === true && localValue[deleteMarkerKey] !== true) return { kind: 'backup', value: localValue[key] }
	if (localValue[key] !== undefined) return { kind: 'found', value: localValue[key] }
	if (localValue[deleteMarkerKey] === true) return { kind: 'deleted' }
	if (localValue[migratedMarkerKey] === true) return { kind: 'backup', value: undefined }
	return { kind: 'missing' }
}

async function removeLegacyLocalValue(key: LargeStateStorageKey) {
	await browser.storage.local.remove(key)
}

async function setLegacyLocalDeleted(key: LargeStateStorageKey) {
	await writeLocalStorage({
		[getLegacyDeleteMarkerKey(key)]: true,
		[getLegacyMigratedMarkerKey(key)]: true,
	})
}

async function setLegacyLocalMigrated(key: LargeStateStorageKey) {
	await writeLocalStorage({
		[getLegacyDeleteMarkerKey(key)]: false,
		[getLegacyMigratedMarkerKey(key)]: true,
	})
}

async function setLegacyLocalValues(writes: readonly LargeStateWrite[]) {
	const values: Record<string, unknown> = {}
	for (const write of writes) {
		values[write.key] = write.serializedValue
		values[getLegacyDeleteMarkerKey(write.key)] = false
		values[getLegacyMigratedMarkerKey(write.key)] = false
	}
	await writeLocalStorage(values)
}

function parseSerializedValue<T>(codec: funtypes.Codec<T>, value: unknown) {
	const parsed = codec.safeParse(value)
	return parsed.success ? parsed.value : undefined
}

// 'treatAsMissing' is only for state that can be rebuilt, or whose loss is better than blocking every later write: the unsupported data stays stored until the next write replaces it.
type UnsupportedFormatPolicy = 'reject' | 'treatAsMissing'

async function getLargeStateValueUnlocked<T>(key: LargeStateStorageKey, codec: funtypes.Codec<T>, unsupportedFormatPolicy: UnsupportedFormatPolicy): Promise<T | undefined> {
	const legacyLocalValue = await getLegacyLocalLookup(key)
	if (legacyLocalValue.kind === 'found') {
		const parsedLegacyValue = parseSerializedValue(codec, legacyLocalValue.value)
		if (parsedLegacyValue !== undefined) {
			const wasMigrated = await setIndexedDbValue(key, legacyLocalValue.value)
			if (wasMigrated) await setLegacyLocalMigrated(key)
			return parsedLegacyValue
		}
		if (unsupportedFormatPolicy === 'treatAsMissing') return undefined
		throw new Error(`Unsupported local ${ key } format. Stored data was preserved.`)
	}
	if (legacyLocalValue.kind === 'deleted') {
		const wasRemoved = await removeIndexedDbValue(key)
		if (wasRemoved) await setLegacyLocalMigrated(key)
		return undefined
	}
	const indexedDbValue = await getIndexedDbValue(key)
	if (indexedDbValue.kind === 'available') {
		if (indexedDbValue.found) {
			const parsedIndexedDbValue = parseSerializedValue(codec, indexedDbValue.value)
			if (parsedIndexedDbValue !== undefined) return parsedIndexedDbValue
			if (unsupportedFormatPolicy === 'treatAsMissing') return undefined
			throw new Error(`Unsupported IndexedDB ${ key } format. Stored data was preserved.`)
		}
	}
	return undefined
}

/**
 * Reads authoritative state. Resolves undefined for missing data (or an absent IndexedDB API),
 * and rejects unsupported formats (unless the policy treats them as missing) and storage errors without deleting the data. A migrated local backup
 * cannot recover a failed IndexedDB read because it may be stale. Local-authoritative reads remain valid
 * even if their optional migration fails. Callers must propagate rejection through read/modify/write
 * operations; only a successful undefined result permits an empty default. Report failures at the owning
 * request/task boundary and retry the operation after storage recovers; never persist an error default.
 */
export async function getLargeStateValue<T>(key: LargeStateStorageKey, codec: funtypes.Codec<T>, unsupportedFormatPolicy: UnsupportedFormatPolicy = 'reject'): Promise<T | undefined> {
	return await largeStateSemaphore.execute(async () => await getLargeStateValueUnlocked(key, codec, unsupportedFormatPolicy))
}

export async function setLargeStateValue<T>(key: LargeStateStorageKey, codec: funtypes.Codec<T>, value: T) {
	await setLargeStateValues([prepareLargeStateWrite(key, codec, value)])
}

export function prepareLargeStateWrite<T>(key: LargeStateStorageKey, codec: funtypes.Codec<T>, value: T): PreparedLargeStateWrite {
	return { [largeStateWrite]: { key, serializedValue: serialize(codec, value) } }
}

async function setLargeStateValuesUnlocked(writes: readonly LargeStateWrite[]) {
	if (writes.length === 0) return
	if (new Set(writes.map(({ key }) => key)).size !== writes.length) throw new Error('Large state batch contains duplicate keys.')
	if (canUseIndexedDb()) {
		// Transfer authority while both stores still describe the OLD state. After this barrier a crash following the batch cannot resurrect an authoritative fallback.
		for (const { key } of writes) {
			const local = await getLegacyLocalLookup(key)
			if (local.kind === 'backup') continue
			if (local.kind === 'missing') {
				await setLegacyLocalMigrated(key)
				continue
			}
			const transferred = local.kind === 'found' ? await setIndexedDbValue(key, local.value) : await removeIndexedDbValue(key)
			if (!transferred) return await setLegacyLocalValues(writes)
			await setLegacyLocalMigrated(key)
		}
		const wasStoredInIndexedDb = await setIndexedDbValues(writes)
		if (wasStoredInIndexedDb) return
	}
	await setLegacyLocalValues(writes)
}

/** Commits to IndexedDB or an authoritative local fallback; rejects if persistence cannot complete. */
export async function setLargeStateValues(writes: readonly PreparedLargeStateWrite[]) {
	await largeStateSemaphore.execute(async () => await setLargeStateValuesUnlocked(writes.map((write) => write[largeStateWrite])))
}

async function removeLargeStateValueUnlocked(key: LargeStateStorageKey) {
	if (!canUseIndexedDb()) {
		await removeLegacyLocalValue(key)
		await setLegacyLocalDeleted(key)
		return
	}
	const wasRemovedFromIndexedDb = await removeIndexedDbValue(key)
	if (wasRemovedFromIndexedDb) {
		await setLegacyLocalMigrated(key)
		return
	}
	await removeLegacyLocalValue(key)
	await setLegacyLocalDeleted(key)
}

/** Deletes from IndexedDB or persists a local tombstone; rejects if persistence cannot complete. */
export async function removeLargeStateValue(key: LargeStateStorageKey) {
	await largeStateSemaphore.execute(async () => await removeLargeStateValueUnlocked(key))
}

export function estimateSerializedStateBytes<T>(codec: funtypes.Codec<T>, value: T) {
	return new TextEncoder().encode(JSON.stringify(serialize(codec, value))).length
}

export function formatEstimatedBytes(bytes: number) {
	if (bytes < 1024) return `${ bytes } B`
	if (bytes < 1024 * 1024) return `${ (bytes / 1024).toFixed(1) } KiB`
	return `${ (bytes / (1024 * 1024)).toFixed(2) } MiB`
}
