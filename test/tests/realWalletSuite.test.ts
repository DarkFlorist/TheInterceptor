import * as assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { describe, test } from 'bun:test'
import type { BrowserPage } from '../benchmarks/browserTypes.js'
import { getChromeExtensionLoadOrder } from '../benchmarks/chromeHarness.js'
import { assertChecksum } from '../realWallets/pinnedDownloads.js'
import { approveInInterceptor } from '../realWallets/interceptor.js'
import { clickOnce } from '../realWallets/pageControls.js'
import { classifyScenario } from '../realWallets/scenarioResult.js'

describe('real wallet scenario results', () => {
	const alwaysFails = { browsers: ['firefox'], wallets: ['Ambire'], occurs: 'always', trackedBy: 'https://example.test/pull/1', expectedError: /provider was late/ } as const
	const sometimesFails = { ...alwaysFails, occurs: 'sometimes' } as const
	const knownError = new Error('The provider was late on 3 loads')

	test('only the recorded error with the recorded browser and wallet is a known failure', () => {
		for (const knownFailure of [alwaysFails, sometimesFails]) {
			assert.deepEqual(classifyScenario([knownFailure], 'firefox', 'Ambire', { error: knownError }), { status: 'known-failure', detail: 'The provider was late on 3 loads (tracked by https://example.test/pull/1)' })
			assert.equal(classifyScenario([knownFailure], 'chrome', 'Ambire', { error: knownError }).status, 'failed')
			assert.equal(classifyScenario([knownFailure], 'firefox', 'MetaMask', { error: knownError }).status, 'failed')
			assert.equal(classifyScenario([knownFailure], 'firefox', 'Ambire', { error: new Error('The wallet did not open') }).status, 'failed')
		}
		assert.equal(classifyScenario(undefined, 'firefox', 'Ambire', { error: knownError }).status, 'failed')
	})

	test('a scenario that throws undefined still fails', () => {
		assert.equal(classifyScenario(undefined, 'chrome', 'Ambire', { error: undefined }).status, 'failed')
	})

	test('a repaired defect fails the run until its entry is removed, unless it only fails sometimes', () => {
		assert.equal(classifyScenario(undefined, 'firefox', 'Ambire', {}).status, 'passed')
		assert.equal(classifyScenario([alwaysFails], 'chrome', 'Ambire', {}).status, 'passed')
		assert.equal(classifyScenario([alwaysFails], 'firefox', 'Ambire', {}).status, 'failed')
		assert.equal(classifyScenario([sometimesFails], 'firefox', 'Ambire', {}).status, 'passed')
	})
})

describe('answering a prompt', () => {
	type ClickEffect = 'missed' | 'ignored' | 'asks-again' | 'closes'

	// A dialog whose only button responds to each click with the next given effect.
	const createDialog = (effects: readonly ClickEffect[]) => {
		let clicks = 0
		let isEnabled = true
		let isOpen = true
		let notices: readonly object[] = []
		const listeners: ((event: { readonly target: object }) => void)[] = []
		function Element() { return undefined }
		const button = Object.assign(Object.create(Element.prototype), {
			innerText: 'Approve', getClientRects: () => [{}], getBoundingClientRect: () => ({ x: 0, y: 0, top: 0, bottom: 10, width: 10, height: 10 }),
			matches: () => !isEnabled, closest: () => button, contains: () => true, getAttribute: () => null,
		})
		const document = {
			querySelectorAll: (selector: string) => selector.includes('review-changed') ? notices : [button],
			elementFromPoint: () => button,
			addEventListener: (_type: string, listener: (event: { readonly target: object }) => void) => { listeners.push(listener) },
		}
		const world = createContext({ innerHeight: 100, Element, document })
		const page: BrowserPage = {
			id: 'dialog', url: 'chrome-extension://interceptor/html3/confirmTransactionV3.html', navigate: async () => undefined, reload: async () => undefined, evaluate: async () => undefined, activate: async () => undefined, typeText: async () => undefined, captureScreenshot: async () => '', close: async () => undefined,
			evaluateIsolated: async (expression) => runInContext(expression, world),
			clickAt: async () => {
				const effect = effects[clicks++] ?? 'ignored'
				isEnabled = effect !== 'missed'
				for (const listener of listeners) listener({ target: button })
				isEnabled = true
				if (effect === 'asks-again') notices = [{}]
				if (effect === 'closes') isOpen = false
			},
		}
		return { page, session: { pages: async () => isOpen ? [page] : [] }, countClicks: () => clicks }
	}
	const control = { selector: 'button' }

	test('a received click that is ignored fails without another click', async () => {
		const dialog = createDialog(['ignored', 'closes'])
		await assert.rejects(clickOnce(dialog.page, control, async () => false, 0), /Timed out waiting for the click on button to have an effect/)
		assert.equal(dialog.countClicks(), 1)
	})

	test('a click that reached a disabled control is repeated', async () => {
		const dialog = createDialog(['missed', 'closes'])
		await clickOnce(dialog.page, control, async () => (await dialog.session.pages()).length === 0, 0)
		assert.equal(dialog.countClicks(), 2)
	})

	test('the Interceptor is approved again each time it asks for that', async () => {
		const dialog = createDialog(['asks-again', 'asks-again', 'closes'])
		await approveInInterceptor(dialog.session, 'confirmTransaction', 0)
		assert.equal(dialog.countClicks(), 3)
	})

	test('an old notice does not cause another approval when a click is ignored', async () => {
		const dialog = createDialog(['asks-again', 'ignored', 'closes'])
		await assert.rejects(approveInInterceptor(dialog.session, 'confirmTransaction', 0), /Timed out waiting for the Interceptor to accept the confirmTransaction approval/)
		assert.equal(dialog.countClicks(), 2)
	})
})

test('a download that differs from its pinned checksum is refused', () => {
	const archive = { url: 'https://example.test/wallet.zip', sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' }
	assertChecksum(new TextEncoder().encode('hello'), archive)
	assert.throws(() => assertChecksum(new TextEncoder().encode('hello!'), archive), /but 2cf24dba.* is pinned/)
})

test('Chrome loads companion extensions on the requested side of the Interceptor', () => {
	assert.deepEqual(getChromeExtensionLoadOrder('interceptor'), ['interceptor'])
	assert.deepEqual(getChromeExtensionLoadOrder('interceptor', [{ directory: 'later', install: 'after-interceptor' }, { directory: 'earlier', install: 'before-interceptor' }]), ['earlier', 'interceptor', 'later'])
})
