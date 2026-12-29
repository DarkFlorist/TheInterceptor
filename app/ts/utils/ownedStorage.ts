import { type CombinedLocalStorageItems, type LocalStorageKey, type UnsupportedStorageEntries, browserStorageLocalRemove, browserStorageLocalSet } from './storageUtils.js'

type StorageKey = LocalStorageKey | 'pendingTransactionsAndMessages'

const ownedWrite = Symbol('ownedWrite')

// A write prepared by the owner of its keys. Its content sits behind a symbol this module does not export, so a module that commits a write for another one can neither build it itself nor change it. Key names every key its owner claimed, so a function can state whose writes it accepts.
export type StorageWrite<Key extends StorageKey = StorageKey> = { readonly [ownedWrite]: { readonly claimedKeys: readonly Key[], readonly items: CombinedLocalStorageItems } }

// The only way to write the claimed keys. A module claims its keys once, at its top level; lint:storage-owners checks that no key is claimed twice and that nothing writes local storage without a claim.
export function claimStorageKeys<Key extends StorageKey>(keys: readonly Key[]) {
	const claimedKeys = new Set<string>(keys)
	// The types alone do not reject a wider key type or the extra keys of an object that was built elsewhere.
	const assertClaimed = (writtenKeys: readonly string[]) => {
		const unclaimedKeys = writtenKeys.filter((key) => !claimedKeys.has(key))
		if (unclaimedKeys.length > 0) throw new Error(`Storage keys written without claiming them: ${ unclaimedKeys.join(', ') }`)
	}
	const prepare = (items: Partial<Pick<CombinedLocalStorageItems, Key>>): StorageWrite<Key> => {
		// Copied before the check, so a later change to the caller's object cannot add keys to the write.
		const preparedItems = { ...items }
		assertClaimed(Object.keys(preparedItems))
		return { [ownedWrite]: { claimedKeys: keys, items: preparedItems } }
	}
	return {
		prepare,
		set: async (items: Partial<Pick<CombinedLocalStorageItems, Key>>, unsupported?: UnsupportedStorageEntries) => await commitStorageWrites([prepare(items)], unsupported),
		remove: async (key: Key & LocalStorageKey) => {
			assertClaimed([key])
			await browserStorageLocalRemove(key)
		},
	}
}

export const mergeStorageWrites = <Key extends StorageKey>(...writes: readonly StorageWrite<Key>[]): StorageWrite<Key> => ({
	[ownedWrite]: {
		claimedKeys: writes.flatMap((write) => write[ownedWrite].claimedKeys),
		items: writes.reduce<CombinedLocalStorageItems>((items, write) => ({ ...items, ...write[ownedWrite].items }), {}),
	},
})

// Saves every write in one storage call, so either all of them are stored or none.
export const commitStorageWrites = async (writes: readonly StorageWrite[], unsupported?: UnsupportedStorageEntries) => await browserStorageLocalSet(mergeStorageWrites(...writes)[ownedWrite].items, unsupported)
