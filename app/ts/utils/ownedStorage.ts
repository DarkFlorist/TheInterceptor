import { type CombinedLocalStorageItems, type LocalStorageKey, type UnsupportedStorageEntries, browserStorageLocalRemove, browserStorageLocalSet } from './storageUtils.js'

type StorageKey = LocalStorageKey | 'pendingTransactionsAndMessages'

const ownedItems = Symbol('ownedItems')

// A write prepared by the owner of its keys. Its items sit behind a symbol this module does not export, so a module that commits a write for another one can neither build it itself nor change it.
export type StorageWrite = { readonly [ownedItems]: CombinedLocalStorageItems }

// The only way to write the claimed keys. A module claims its keys once, at its top level; lint:storage-owners checks that no key is claimed twice and that nothing writes local storage without a claim.
export function claimStorageKeys<Key extends StorageKey>(keys: readonly Key[]) {
	const claimedKeys = new Set<string>(keys)
	const prepare = (items: Partial<Pick<CombinedLocalStorageItems, Key>>): StorageWrite => {
		// The type alone does not reject extra keys of an object that was built elsewhere.
		const unclaimedKeys = Object.keys(items).filter((key) => !claimedKeys.has(key))
		if (unclaimedKeys.length > 0) throw new Error(`Storage keys written without claiming them: ${ unclaimedKeys.join(', ') }`)
		return { [ownedItems]: items }
	}
	return {
		prepare,
		set: async (items: Partial<Pick<CombinedLocalStorageItems, Key>>, unsupported?: UnsupportedStorageEntries) => await commitStorageWrites([prepare(items)], unsupported),
		remove: async (key: Key & LocalStorageKey) => await browserStorageLocalRemove(key),
	}
}

export const mergeStorageWrites = (...writes: readonly StorageWrite[]): StorageWrite => ({ [ownedItems]: writes.reduce<CombinedLocalStorageItems>((items, write) => ({ ...items, ...write[ownedItems] }), {}) })

// Saves every write in one storage call, so either all of them are stored or none.
export const commitStorageWrites = async (writes: readonly StorageWrite[], unsupported?: UnsupportedStorageEntries) => await browserStorageLocalSet(mergeStorageWrites(...writes)[ownedItems], unsupported)
