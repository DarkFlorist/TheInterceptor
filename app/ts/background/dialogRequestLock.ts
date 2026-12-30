import { createScopedKeyedSerialExecutor } from '../utils/semaphore.js'
import type { PopupOrTabId } from '../types/websiteAccessTypes.js'
import type { LocalStorageItems } from '../utils/storageUtils.js'
import type { UniqueRequestIdentifier } from '../utils/requests.js'
import { markBridgeRequestsActive } from './activeBridgeRequests.js'

type StoredWithDialog = { readonly popupOrTabId: PopupOrTabId | undefined }
// The storage type also has an index signature, whose general string key has to be skipped to reach the named keys.
export type DialogRequestStorageKey = keyof { [Key in keyof LocalStorageItems as string extends Key ? never : NonNullable<LocalStorageItems[Key]> extends StoredWithDialog | readonly StoredWithDialog[] ? Key : never]: true }

const dialogRequestLockScope = {}
const runSerially = createScopedKeyedSerialExecutor<typeof dialogRequestLockScope, DialogRequestStorageKey>()

// Several paths can answer the requests stored under one of these keys: the user's answer, closing the dialog, and the recovery of a dialog left over from an earlier worker. Each decides under this lock that it is the one to answer, and before releasing it either removes the requests from storage or marks them as active.
export const runWithDialogRequestLock = async <T>(storageKey: DialogRequestStorageKey, run: () => Promise<T>) => await runSerially(dialogRequestLockScope, storageKey, run)

// Claims a request stored by an earlier worker for the user's answer. Reading it and marking it as active are one step for the recovery, so only one of them answers.
export async function answerStoredDialogRequest<Stored>(storageKey: DialogRequestStorageKey, readStored: () => Promise<{ readonly stored: Stored, readonly uniqueRequestIdentifier: UniqueRequestIdentifier }>, answer: (stored: Stored) => Promise<void>) {
	const { stored, release } = await runWithDialogRequestLock(storageKey, async () => {
		const { stored, uniqueRequestIdentifier } = await readStored()
		return { stored, release: markBridgeRequestsActive([uniqueRequestIdentifier]) }
	})
	try {
		await answer(stored)
	} finally {
		release()
	}
}
