import * as assert from 'assert'
import { afterEach, describe, test } from 'bun:test'
import { h, render, type ComponentChild } from 'preact'
import { act } from 'preact/test-utils'
import { EmbeddedWebsiteNotice, getWebsiteAddressText, getWebsiteIcon } from '../../app/ts/components/subcomponents/embeddedWebsite.js'
import { WebsiteOriginText } from '../../app/ts/components/subcomponents/address.js'
import type { Website } from '../../app/ts/types/websiteAccessTypes.js'
import { installDomMock } from './domMock.js'

const icon = 'data:image/png;base64,aWNvbg=='
const mainPage: Website = { websiteOrigin: 'site.test', icon, title: 'Site title' }
const embeddedSite: Website = { websiteOrigin: 'site.test', icon: undefined, title: undefined, embeddedIn: { topPageAddress: 'trusted.test' } }

let uninstallDom: (() => void) | undefined
afterEach(() => {
	uninstallDom?.()
	uninstallDom = undefined
})

async function renderText(component: ComponentChild) {
	const dom = installDomMock()
	uninstallDom = () => dom.restore()
	await act(() => { render(component, dom.document.body) })
	return (dom.document.body.textContent ?? '').replace(/\s+/gu, ' ').trim()
}

describe('embedded website', () => {
	test('a main page shows its address, title and icon, and no notice', async () => {
		assert.equal(await renderText(h(WebsiteOriginText, { website: mainPage })), 'site.test Site title')
		assert.equal(await renderText(h(EmbeddedWebsiteNotice, { website: mainPage })), '')
		assert.equal(getWebsiteIcon(mainPage), icon)
		assert.equal(getWebsiteIcon({ ...mainPage, icon: undefined }), undefined)
	})

	test('an embedded site shows its address first, then the site around it', async () => {
		assert.equal(await renderText(h(WebsiteOriginText, { website: embeddedSite })), 'site.test Embedded in trusted.test')
		assert.equal(await renderText(h(EmbeddedWebsiteNotice, { website: embeddedSite })), 'This request comes from site.test, which is embedded in trusted.test.')
		assert.equal(getWebsiteIcon(embeddedSite), '../img/question-mark-sign.svg')
	})

	test('an iframe with the address of the page around it is told apart from that page', async () => {
		const website: Website = { ...embeddedSite, websiteOrigin: 'trusted.test' }
		assert.equal(await renderText(h(WebsiteOriginText, { website })), 'trusted.test A frame inside the page, not the page itself')
		assert.equal(await renderText(h(EmbeddedWebsiteNotice, { website })), 'This request comes from a frame inside trusted.test, not from the page itself.')
	})

	test('missing addresses are said to be missing', async () => {
		const website: Website = { ...embeddedSite, websiteOrigin: '', embeddedIn: { topPageAddress: undefined } }
		assert.equal(await renderText(h(WebsiteOriginText, { website })), 'A page without a web address Embedded in another page')
		assert.equal(await renderText(h(EmbeddedWebsiteNotice, { website })), 'This request comes from a page without a web address, which is embedded in another page.')
	})

	test('saved access names a website without an address', () => {
		assert.equal(getWebsiteAddressText({ websiteOrigin: '', icon: undefined, title: undefined }), 'A page without a web address')
		assert.equal(getWebsiteAddressText({ websiteOrigin: 'site.test', icon: undefined, title: undefined }), 'site.test')
	})
})
