import { type StorageWrite, claimStorageKeys } from '../utils/ownedStorage.js'
import { browserStorageLocalGet } from '../utils/storageUtils.js'

const storage = claimStorageKeys(['addressBookRevision', 'publishedAddressBookRevision'])

// Owns the address book revision. An edit saves a new revision together with the entries, and the publication records that revision once stored results have been relabelled for it. While the two differ, the publication has not finished, and startup resumes it.
export const newAddressBookRevisionStorageWrite = (): StorageWrite => storage.prepare({ addressBookRevision: crypto.randomUUID() })

export const getAddressBookRevision = async () => (await browserStorageLocalGet('addressBookRevision')).addressBookRevision

export async function isAddressBookPublicationUnfinished() {
	const { addressBookRevision, publishedAddressBookRevision } = await browserStorageLocalGet(['addressBookRevision', 'publishedAddressBookRevision'])
	return addressBookRevision !== undefined && addressBookRevision !== publishedAddressBookRevision
}

// Takes the revision read before the relabel started, so an edit saved during the relabel still counts as unpublished.
export async function recordPublishedAddressBookRevision(revision: string | undefined) {
	if (revision !== undefined) await storage.set({ publishedAddressBookRevision: revision })
}
