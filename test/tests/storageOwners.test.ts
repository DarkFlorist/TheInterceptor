import * as assert from 'node:assert/strict'
import { describe, test } from 'bun:test'
import { findStorageOwnerViolations, readAppSources } from '../../scripts/check-storage-owners.mts'
import { claimStorageKeys, commitStorageWrites } from '../../app/ts/utils/ownedStorage.js'
import { createPerTestBrowserMockInstaller } from '../harness/perTest.js'

const check = (files: Readonly<Record<string, string>>) => findStorageOwnerViolations(Object.entries(files))

describe('storage owner lint', () => {
	test('every storage key of the extension has one owner', async () => {
		const sources = await readAppSources()
		assert.ok(sources.some(([, source]) => source.includes('claimStorageKeys(')))
		assert.deepEqual(findStorageOwnerViolations(sources), [])
	})

	test('a key cannot be claimed twice, in another module or the same one', () => {
		const claim = 'const storage = claimStorageKeys([\'websiteAccess\'])'
		assert.deepEqual(check({ 'app/ts/a.ts': claim, 'app/ts/b.ts': claim }), ['app/ts/b.ts:1: \'websiteAccess\' is already owned by app/ts/a.ts'])
		assert.equal(check({ 'app/ts/a.ts': `${ claim }\nconst other = claimStorageKeys(['websiteAccess'])` }).length, 1)
	})

	test('a claim lists literal keys and stays inside its module', () => {
		assert.match(check({ 'app/ts/a.ts': 'const storage = claimStorageKeys(keys)' })[0] ?? '', /string literals/u)
		assert.match(check({ 'app/ts/a.ts': 'export const storage = claimStorageKeys([\'websiteAccess\'])' })[0] ?? '', /not exported/u)
		assert.match(check({ 'app/ts/a.ts': 'function write() { return claimStorageKeys([\'websiteAccess\']) }' })[0] ?? '', /top-level/u)
	})

	for (const write of ['await browserStorageLocalSet({ websiteAccess: [] })', 'await browserStorageLocalRemove(\'websiteAccess\')', 'await writeLocalStorage({ websiteAccess: [] })', 'await browser.storage.local.set({ websiteAccess: [] })', 'await browser.storage.local.clear()', 'const { set } = browser.storage.local']) test(`rejects an unclaimed write: ${ write }`, () => {
		assert.equal(check({ 'app/ts/a.ts': write }).length, 1)
	})

	test('allows reads of local storage', () => {
		assert.deepEqual(check({ 'app/ts/a.ts': 'await browser.storage.local.get(\'websiteAccess\')' }), [])
	})

	test('a large state key is written by one module, which may write it in several places', () => {
		const write = 'prepareLargeStateWrite(\'confirmationReceipts\', codec, value)'
		assert.deepEqual(check({ 'app/ts/a.ts': `${ write }\n${ write }` }), [])
		assert.equal(check({ 'app/ts/a.ts': write, 'app/ts/b.ts': 'setLargeStateValue(\'confirmationReceipts\', codec, value)' }).length, 1)
		assert.match(check({ 'app/ts/a.ts': 'setLargeStateValue(key, codec, value)' })[0] ?? '', /string literal/u)
	})
})

describe('claimed storage keys', () => {
	const installBrowserMock = createPerTestBrowserMockInstaller()

	test('writes of several owners are committed in one storage call', async () => {
		const browserMock = installBrowserMock()
		const tabs = claimStorageKeys(['currentTabId'])
		const refresh = claimStorageKeys(['popupRefreshGeneration'])
		await commitStorageWrites([tabs.prepare({ currentTabId: 4 }), refresh.prepare({ popupRefreshGeneration: 2 })])
		assert.deepEqual(await browserMock.browser.storage.local.get(), { currentTabId: 4, popupRefreshGeneration: 2 })
	})

	test('rejects an unclaimed key that the types let through', () => {
		const tabs = claimStorageKeys(['currentTabId'])
		const items = { currentTabId: 4, popupRefreshGeneration: 2 }
		assert.throws(() => tabs.prepare(items), /without claiming them: popupRefreshGeneration/u)
	})
})
