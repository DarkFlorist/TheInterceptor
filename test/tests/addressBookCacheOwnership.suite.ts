import * as assert from 'node:assert'
import { test } from 'bun:test'
import { modules, recipientAddress, fakeRpcNetwork } from './confirmTransactionTestHarness.js'
import type { AddressBookEntry } from '../../app/ts/types/addressBookTypes.js'
import { getAddressBookRevision, isAddressBookPublicationUnfinished, recordPublishedAddressBookRevision } from '../../app/ts/background/addressBookRevision.js'
import { addUserAddressBookEntryIfItDoesNotExist, getUserAddressBookEntries } from '../../app/ts/background/addressBookStorage.js'

if (recipientAddress === undefined) throw new Error('Missing recipient')
const recipientContact: AddressBookEntry = { type: 'contact', name: 'Edited recipient', address: recipientAddress, entrySource: 'User', chainId: fakeRpcNetwork.chainId }

test('a lookup cache fill inserts a missing address but never overwrites a user-edited name', async () => {
	await modules.updateUserAddressBookEntries(() => [])
	await addUserAddressBookEntryIfItDoesNotExist({ ...recipientContact, entrySource: 'OnChain' })
	assert.deepEqual(await getUserAddressBookEntries(), [{ ...recipientContact, entrySource: 'OnChain' }])
	await modules.updateUserAddressBookEntries(() => [recipientContact])
	await addUserAddressBookEntryIfItDoesNotExist({ ...recipientContact, name: 'Older chain name', entrySource: 'OnChain' })
	assert.deepEqual(await getUserAddressBookEntries(), [recipientContact])
})

test('an edit leaves its publication unfinished until that revision is recorded, and a lookup cache fill does not', async () => {
	await modules.updateUserAddressBookEntries(() => [])
	assert.equal(await isAddressBookPublicationUnfinished(), true)
	const publishedRevision = await getAddressBookRevision()
	await recordPublishedAddressBookRevision(publishedRevision)
	assert.equal(await isAddressBookPublicationUnfinished(), false)

	await addUserAddressBookEntryIfItDoesNotExist({ ...recipientContact, entrySource: 'OnChain' })
	assert.equal((await getUserAddressBookEntries()).length, 1)
	assert.equal(await isAddressBookPublicationUnfinished(), false)

	await modules.updateUserAddressBookEntries(() => [recipientContact])
	await recordPublishedAddressBookRevision(publishedRevision)
	assert.equal(await isAddressBookPublicationUnfinished(), true)
})
