import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { createMockPort, type BrowserMockOptions } from '../harness/browserMock.js'
import { createPerTestRestorer, installBrowserMockForModuleLoad } from '../harness/perTest.js'
import { replaceProperty } from '../harness/globals.js'

installBrowserMockForModuleLoad()
const { getFrameIdentityUrl, getRequestingWebsite } = await import('../../app/ts/background/requestingWebsite.js')
const { setAccess } = await import('../../app/ts/background/accessManagement.js')
const { withInterceptorDisabledForWebsite } = await import('../../app/ts/background/websiteAccessMutations.js')
const { getWebsiteAccess } = await import('../../app/ts/background/settings.js')
const { getLatestUnexpectedError } = await import('../../app/ts/background/errorDiagnosticsStorage.js')
const { getHostWithPort } = await import('../../app/ts/utils/requests.js')
const { Website } = await import('../../app/ts/types/websiteAccessTypes.js')

const { installBrowserMockForTest: installBrowserMock, restoreAfterTest } = createPerTestRestorer()

const TAB_ID = 1
const TOP_PAGE_URL = 'https://trusted.test/app'
const topPage = { title: 'Trusted title', favIconUrl: 'data:image/png;base64,dHJ1c3RlZA==' }

type Frame = { readonly url: string, readonly origin?: string, readonly frameId: number, readonly topPageUrl?: string, readonly documentLifecycle?: string, readonly documentId?: string }

function installTab(url = TOP_PAGE_URL, options: BrowserMockOptions = {}) {
	return installBrowserMock({ ...options, tabs: [{ id: TAB_ID, status: 'complete', url, ...topPage }] })
}

async function describeFrame({ topPageUrl = TOP_PAGE_URL, ...frame }: Frame) {
	const sender = { ...frame, tab: { id: TAB_ID, index: 0, highlighted: false, active: true, pinned: false, incognito: false, url: topPageUrl, ...topPage } }
	return await getRequestingWebsite(createMockPort({ sender }).port, TAB_ID, getHostWithPort(getFrameIdentityUrl(sender)))
}

const embedded = (websiteOrigin: string, topPageAddress: string | undefined) => ({ websiteOrigin, icon: undefined, title: undefined, embeddedIn: { topPageAddress } })

describe('requesting website', () => {
	test('a main page has the title of its tab and no embedding page', async () => {
		installTab()
		assert.deepEqual(await describeFrame({ url: TOP_PAGE_URL, origin: 'https://trusted.test', frameId: 0 }), { websiteOrigin: 'trusted.test', icon: undefined, title: 'Trusted title' })
	})

	test('an iframe of the same site is described like its main page', async () => {
		installTab()
		assert.deepEqual(await describeFrame({ url: 'https://trusted.test/widget', origin: 'https://trusted.test', frameId: 4 }), { websiteOrigin: 'trusted.test', icon: undefined, title: 'Trusted title' })
	})

	test('an iframe of another site has its own address and never the title or icon of the main page', async () => {
		installTab(TOP_PAGE_URL, { storage: { local: { websiteAccess: [{ website: { websiteOrigin: 'embedded.test', icon: topPage.favIconUrl, title: topPage.title }, access: true }] } } })
		assert.deepEqual(await describeFrame({ url: 'https://embedded.test/', origin: 'https://embedded.test', frameId: 4 }), embedded('embedded.test', 'trusted.test'))
	})

	test('another port of the same host is another site', async () => {
		installTab()
		assert.deepEqual(await describeFrame({ url: 'https://trusted.test:8443/', origin: 'https://trusted.test:8443', frameId: 4 }), embedded('trusted.test:8443', 'trusted.test'))
	})

	test('a nested iframe names the page the tab shows', async () => {
		installTab()
		assert.deepEqual(await describeFrame({ url: 'https://nested.test/', origin: 'https://nested.test', frameId: 9 }), embedded('nested.test', 'trusted.test'))
	})

	test('an about:blank iframe has the address of the site that created it', async () => {
		installTab()
		assert.deepEqual(await describeFrame({ url: 'about:blank', origin: 'https://embedded.test', frameId: 4 }), embedded('embedded.test', 'trusted.test'))
		assert.equal((await describeFrame({ url: 'about:srcdoc', origin: 'https://trusted.test', frameId: 4 })).embeddedIn, undefined)
	})

	test('a sandboxed iframe is not described as the site around it', async () => {
		installTab()
		assert.deepEqual(await describeFrame({ url: 'about:srcdoc', origin: 'null', frameId: 4 }), embedded('', 'trusted.test'))
		assert.deepEqual(await describeFrame({ url: 'https://trusted.test/user-content', origin: 'null', frameId: 4 }), embedded('trusted.test', 'trusted.test'))
	})

	test('top pages without a web address are named by what the browser reveals', async () => {
		installTab()
		const frame = { url: 'https://embedded.test/', origin: 'https://embedded.test', frameId: 4 }
		assert.deepEqual(await describeFrame({ ...frame, topPageUrl: 'chrome-extension://abc/page.html' }), embedded('embedded.test', 'chrome-extension://abc'))
		assert.deepEqual(await describeFrame({ ...frame, topPageUrl: 'file:///home/page.html' }), embedded('embedded.test', 'file://'))
		assert.deepEqual(await describeFrame({ ...frame, topPageUrl: 'about:blank' }), embedded('embedded.test', undefined))
	})

	test('an iframe keeps the page it was embedded in after its tab navigates', async () => {
		installTab('https://next.test/')
		assert.deepEqual(await describeFrame({ url: 'https://embedded.test/', origin: 'https://embedded.test', frameId: 4 }), embedded('embedded.test', 'trusted.test'))
	})

	const prerendered = { origin: 'https://prerendered.test', url: 'https://prerendered.test/', frameId: 13, documentLifecycle: 'prerender', documentId: 'document' }
	const installAncestorOrigins = (executeScript: () => Promise<unknown>) => {
		installTab()
		restoreAfterTest(replaceProperty(globalThis.browser.scripting, 'executeScript', executeScript))
	}

	test('a prerendered main page is not described as embedded in the page still shown', async () => {
		installAncestorOrigins(async () => [{ frameId: 13, result: [] }])
		assert.deepEqual(await describeFrame(prerendered), { websiteOrigin: 'prerendered.test', icon: undefined, title: undefined })
	})

	test('an iframe of a prerendered page names the prerendered page', async () => {
		installAncestorOrigins(async () => [{ frameId: 14, result: ['https://middle.test', 'https://prerendered-top.test'] }])
		assert.deepEqual(await describeFrame(prerendered), embedded('prerendered.test', 'prerendered-top.test'))
	})

	test('a prerendered document that is gone is treated as embedded', async () => {
		installAncestorOrigins(async () => { throw new Error('No document with id') })
		assert.deepEqual(await describeFrame(prerendered), embedded('prerendered.test', undefined))
		assert.equal(await getLatestUnexpectedError(), undefined)
	})

	test('an unknown failure to read a prerendered document is reported and treated as embedded', async () => {
		installAncestorOrigins(async () => { throw new Error('Unknown scripting failure') })
		assert.deepEqual(await describeFrame(prerendered), embedded('prerendered.test', undefined))
		assert.equal((await getLatestUnexpectedError())?.data.message, 'Unknown scripting failure')
	})
})

test('frames and main pages are described in Firefox versions without URL.canParse', async () => {
	restoreAfterTest(replaceProperty(URL, 'canParse', undefined))
	installTab()
	assert.equal((await describeFrame({ url: TOP_PAGE_URL, origin: 'https://trusted.test', frameId: 0 })).title, 'Trusted title')
	assert.deepEqual(await describeFrame({ url: 'https://embedded.test/', origin: 'https://embedded.test', frameId: 4 }), embedded('embedded.test', 'trusted.test'))
})

describe('website access of an embedded site', () => {
	test('disabling the Interceptor for a site without an entry stores only the address', () => {
		const [entry] = withInterceptorDisabledForWebsite(embedded('embedded.test', 'trusted.test'), true)([])
		assert.deepEqual(entry?.website, { websiteOrigin: 'embedded.test', icon: undefined, title: undefined })
	})

	test('stores only the address, for approvals and denials', async () => {
		for (const access of [true, false]) {
			installTab()
			await setAccess(embedded('embedded.test', 'trusted.test'), access, undefined)
			const [entry] = await getWebsiteAccess()
			assert.deepEqual(entry?.website, { websiteOrigin: 'embedded.test', icon: undefined, title: undefined })
			assert.equal(entry?.access, access)
		}
	})

	test('a pending request keeps the embedding page through storage', () => {
		for (const topPageAddress of ['trusted.test', undefined]) {
			const website = embedded('embedded.test', topPageAddress)
			assert.deepEqual(Website.parse(JSON.parse(JSON.stringify(Website.serialize(website)))), website)
		}
	})
})

test('frames in Firefox versions that do not tell the origin are named by their URL as far as it goes', async () => {
	assert.deepEqual(await describeFrame({ url: 'blob:https://embedded.test:8443/id', frameId: 4 }), embedded('embedded.test:8443', 'trusted.test'))
	assert.equal((await describeFrame({ url: 'blob:https://trusted.test/id', frameId: 4 })).embeddedIn, undefined)
	assert.deepEqual(await describeFrame({ url: 'about:blank', frameId: 4 }), embedded('', 'trusted.test'))
})
