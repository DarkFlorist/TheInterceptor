import { isValidEnsName } from '../utils/ens.js'
import { keccak256, namehash, stringToBytes } from '../utils/ethereumPrimitives.js'
import { Semaphore } from '../utils/semaphore.js'
import { claimStorageKeys } from '../utils/ownedStorage.js'
import { browserStorageLocalGet } from '../utils/storageUtils.js'

const storage = claimStorageKeys(['ensNameHashes', 'ensLabelHashes'])

export const getEnsNodeHashes = async () => (await browserStorageLocalGet('ensNameHashes'))?.ensNameHashes ?? []

const ensNodeHashesSemaphore = new Semaphore(1)
export async function addEnsNodeHash(name: string) {
	if (!isValidEnsName(name)) return
	const entry = { name, nameHash: BigInt(namehash(name)) }
	await ensNodeHashesSemaphore.execute(async () => {
		const oldEntries = await getEnsNodeHashes() || []
		if (oldEntries.find((old) => old.nameHash === entry.nameHash)) return
		return await storage.set({ ensNameHashes: [...oldEntries, entry] })
	})
}

export const getEnsLabelHashes = async () => (await browserStorageLocalGet('ensLabelHashes'))?.ensLabelHashes ?? []

const ensLabelHashesSemaphore = new Semaphore(1)
export async function addEnsLabelHash(label: string) {
	const entry = { label, labelHash: BigInt(keccak256(stringToBytes(label))) }
	await ensLabelHashesSemaphore.execute(async () => {
		const oldEntries = await getEnsLabelHashes() || []
		if (oldEntries.find((old) => old.labelHash === entry.labelHash)) return
		return await storage.set({ ensLabelHashes: [...oldEntries, entry] })
	})
}
