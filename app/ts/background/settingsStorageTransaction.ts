import { Semaphore } from '../utils/semaphore.js'
import { type StorageWrite, commitStorageWrites } from '../utils/ownedStorage.js'
import type { LocalStorageKey } from '../utils/storageUtils.js'

// Each write comes from its owner's …StorageWrite function, so each key, value transform and sanitization stays with its owner. LocalStorageKey leaves out the pending requests, which are only written under their own lock.
type StorageTransactionPlan<Result> = { readonly writes: readonly StorageWrite<LocalStorageKey>[], readonly result: Result }

// The one lock of every read-modify-write of website access, signing address preferences and the address book, including the settings import that replaces all three; with a single lock there is no acquisition order between them to get wrong.
const settingsStorageLock = new Semaphore(1)

// Runs plan under the settings storage lock and applies every write it returns in a single storage set, so the writes land together or not at all. plan must only read storage: starting another transaction inside it would wait for this lock forever.
export async function runSettingsStorageTransaction<Result>(plan: () => Promise<StorageTransactionPlan<Result>>) {
	return await settingsStorageLock.execute(async () => {
		const { writes, result } = await plan()
		if (writes.length > 0) await commitStorageWrites(writes)
		return result
	})
}
