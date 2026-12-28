import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { adjustCreatedElements, installDomMock } from './domMock.js'

test('installDomMock restore keeps newer interleaved mock globals active', () => {
	const first = installDomMock()
	const firstSetInterval = globalThis.setInterval
	const firstClearInterval = globalThis.clearInterval
	const firstRequestAnimationFrame = globalThis.requestAnimationFrame
	const firstCancelAnimationFrame = globalThis.cancelAnimationFrame
	const firstHtmlDialogElement = globalThis.HTMLDialogElement
	const firstHtmlDivElement = globalThis.HTMLDivElement
	const firstElement = globalThis.Element

	const second = installDomMock()
	const secondSetInterval = globalThis.setInterval
	const secondClearInterval = globalThis.clearInterval
	const secondRequestAnimationFrame = globalThis.requestAnimationFrame
	const secondCancelAnimationFrame = globalThis.cancelAnimationFrame
	const secondHtmlDialogElement = globalThis.HTMLDialogElement
	const secondHtmlDivElement = globalThis.HTMLDivElement
	const secondElement = globalThis.Element

	first.restore()

	assert.equal(globalThis.document, second.document)
	assert.equal(globalThis.window?.document, second.document)
	assert.equal(globalThis.setInterval, secondSetInterval)
	assert.equal(globalThis.clearInterval, secondClearInterval)
	assert.equal(globalThis.requestAnimationFrame, secondRequestAnimationFrame)
	assert.equal(globalThis.cancelAnimationFrame, secondCancelAnimationFrame)
	assert.equal(globalThis.HTMLDialogElement, secondHtmlDialogElement)
	assert.equal(globalThis.HTMLDivElement, secondHtmlDivElement)
	assert.equal(globalThis.Element, secondElement)
	assert.equal(second.document.body instanceof globalThis.HTMLDivElement, true)
	assert.equal(second.document.body instanceof globalThis.Element, true)

	second.restore()

	assert.notEqual(globalThis.document, first.document)
	assert.notEqual(globalThis.document, second.document)
	assert.notEqual(globalThis.window?.document, first.document)
	assert.notEqual(globalThis.window?.document, second.document)
	assert.notEqual(globalThis.setInterval, firstSetInterval)
	assert.notEqual(globalThis.setInterval, secondSetInterval)
	assert.notEqual(globalThis.clearInterval, firstClearInterval)
	assert.notEqual(globalThis.clearInterval, secondClearInterval)
	assert.notEqual(globalThis.requestAnimationFrame, firstRequestAnimationFrame)
	assert.notEqual(globalThis.requestAnimationFrame, secondRequestAnimationFrame)
	assert.notEqual(globalThis.cancelAnimationFrame, firstCancelAnimationFrame)
	assert.notEqual(globalThis.cancelAnimationFrame, secondCancelAnimationFrame)
	assert.notEqual(globalThis.HTMLDialogElement, firstHtmlDialogElement)
	assert.notEqual(globalThis.HTMLDialogElement, secondHtmlDialogElement)
	assert.notEqual(globalThis.HTMLDivElement, firstHtmlDivElement)
	assert.notEqual(globalThis.HTMLDivElement, secondHtmlDivElement)
	assert.notEqual(globalThis.Element, firstElement)
	assert.notEqual(globalThis.Element, secondElement)
})

// Runs a test against its own mock and restores the globals even when an assertion fails.
function withDomMock(run: (document: ReturnType<typeof installDomMock>['document']) => void) {
	const dom = installDomMock()
	try {
		run(dom.document)
	} finally {
		dom.restore()
	}
}

describe('DOM mock attributes', () => {
	test('are stored as strings, like in a browser', () => withDomMock((document) => {
		const element = document.createElement('div')
		element.setAttribute('aria-busy', false)
		element.setAttribute('tabindex', 0)
		assert.strictEqual(element.getAttribute('aria-busy'), 'false')
		assert.strictEqual(element.getAttribute('tabindex'), '0')
	}))

	test('read as null when missing or removed', () => withDomMock((document) => {
		const element = document.createElement('button')
		assert.strictEqual(element.getAttribute('disabled'), null)
		assert.strictEqual(element.hasAttribute('disabled'), false)
		element.setAttribute('disabled', '')
		assert.strictEqual(element.hasAttribute('disabled'), true)
		element.removeAttribute('disabled')
		assert.strictEqual(element.getAttribute('disabled'), null)
		assert.strictEqual(element.hasAttribute('disabled'), false)
	}))
})

describe('DOM mock focus', () => {
	test('from the keyboard is visible, and blur only clears the focus of the focused element', () => withDomMock((document) => {
		const focused = document.createElement('button')
		const other = document.createElement('button')
		focused.focus()
		assert.strictEqual(document.activeElement, focused)
		assert.strictEqual(focused.matches(':focus-visible'), true)
		assert.strictEqual(other.matches(':focus-visible'), false)
		other.blur()
		assert.strictEqual(document.activeElement, focused)
		focused.blur()
		assert.strictEqual(document.activeElement, null)
		assert.strictEqual(focused.matches(':focus-visible'), false)
	}))

	test('from a pointer click is not visible and announces the focus change between mousedown and click', () => withDomMock((document) => {
		const button = document.createElement('button')
		const events: string[] = []
		for (const type of ['mousedown', 'focusin', 'click']) button.addEventListener(type, () => { events.push(type) })
		button.clickWithPointer()
		assert.strictEqual(document.activeElement, button)
		assert.strictEqual(button.matches(':focus-visible'), false)
		assert.deepStrictEqual(events, ['mousedown', 'focusin', 'click'])
	}))

	test('stays visible when an element with keyboard focus is clicked', () => withDomMock((document) => {
		const button = document.createElement('button')
		const events: string[] = []
		button.addEventListener('focusin', () => { events.push('focusin') })
		button.focus()
		button.clickWithPointer()
		assert.strictEqual(button.matches(':focus-visible'), true)
		assert.deepStrictEqual(events, [])
	}))

	test('rejects selectors the mock does not support', () => withDomMock((document) => {
		assert.throws(() => document.body.matches('.selected'), /does not support matches\(\.selected\)/u)
	}))
})

describe('DOM mock events', () => {
	test('bubble through ancestors until a listener stops them', () => withDomMock((document) => {
		const parent = document.createElement('div')
		const child = document.createElement('button')
		document.body.appendChild(parent)
		parent.appendChild(child)
		const reached: string[] = []
		child.addEventListener('click', () => { reached.push('child') })
		parent.addEventListener('click', (event) => {
			reached.push('parent')
			event.stopPropagation()
		})
		document.body.addEventListener('click', () => { reached.push('body') })
		child.dispatchEvent(new Event('click', { bubbles: true }))
		assert.deepStrictEqual(reached, ['child', 'parent'])
	}))

	test('reach document listeners until they are removed', () => withDomMock((document) => {
		let scrollCount = 0
		const countScroll = () => { scrollCount += 1 }
		document.addEventListener('scroll', countScroll)
		document.dispatchEvent(new Event('scroll'))
		document.removeEventListener('scroll', countScroll)
		document.dispatchEvent(new Event('scroll'))
		assert.strictEqual(scrollCount, 1)
	}))
})

test('adjustCreatedElements applies every adjustment to elements created afterwards, including namespaced ones', () => withDomMock((document) => {
	const createdBefore = document.createElement('div')
	adjustCreatedElements(document, (element) => { element.clientHeight = 200 })
	adjustCreatedElements(document, (element) => { element.setAttribute('data-adjusted', element.tagName) })
	const element = document.createElement('div')
	const namespacedElement = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
	assert.deepStrictEqual([element, namespacedElement].map((created) => [created.clientHeight, created.getAttribute('data-adjusted')]), [[200, 'DIV'], [200, 'SVG']])
	assert.strictEqual(createdBefore.clientHeight, 40)
	assert.strictEqual(createdBefore.hasAttribute('data-adjusted'), false)
}))
