import { browserEvaluationFailureKind } from '../benchmarks/browserEvaluationFailure.js'
import { waitForBrowserCondition } from '../benchmarks/browserHarnessUtils.js'
import type { BrowserPage, BrowserSession } from '../benchmarks/browserTypes.js'

// Wallet pages and extension popups load slowly on a busy machine, so waits for user interface changes are long. A passing step continues as soon as its condition holds.
export const USER_INTERFACE_TIMEOUT_MS = 90_000

// Selects a visible element by CSS selector and, if given, by the text it shows and by the text of a surrounding element, such as its row in a list.
export type Control = { readonly selector: string, readonly text?: RegExp, readonly within?: { readonly selector: string, readonly text: RegExp } }

type ControlState = { readonly x: number, readonly y: number, readonly enabled: boolean, readonly reachable: boolean, readonly checked: boolean }

const controlStateExpression = ({ selector, text, within }: Control) => `(() => {
	const text = ${ text === undefined ? 'undefined' : String(text) };
	const isWithin = (candidate) => ${ within === undefined ? 'true' : `${ String(within.text) }.test(candidate.closest(${ JSON.stringify(within.selector) })?.innerText ?? '')` };
	const element = [...document.querySelectorAll(${ JSON.stringify(selector) })].find((candidate) => candidate.getClientRects().length > 0 && isWithin(candidate) && (text === undefined || text.test((candidate.innerText ?? '').trim())));
	if (element === undefined) return undefined;
	const isInView = ({ top, bottom }) => top >= 0 && bottom <= innerHeight;
	// Scroll only when needed: centring again can shift the page by a rounding pixel on every read, and the control would never look still.
	if (!isInView(element.getBoundingClientRect())) element.scrollIntoView({ block: 'center' });
	const bounds = element.getBoundingClientRect();
	const x = bounds.x + bounds.width / 2;
	const y = bounds.y + bounds.height / 2;
	const topmost = document.elementFromPoint(x, y);
	return { x, y, enabled: element.matches(':disabled, [aria-disabled=true]') === false, checked: element.checked === true || element.getAttribute('aria-checked') === 'true', reachable: topmost !== null && (element.contains(topmost) || topmost.contains(element)) };
})()`

export const describeControl = ({ selector, text, within }: Control) => `${ selector }${ text === undefined ? '' : ` showing ${ String(text) }` }${ within === undefined ? '' : ` in ${ within.selector } showing ${ String(within.text) }` }`

// Runs an operation that a page may end by navigating or closing, and returns undefined when it did.
export async function untilPageLeaves<Result>(operation: () => Promise<Result>) {
	try { return await operation() } catch (error: unknown) {
		if (browserEvaluationFailureKind(error) === undefined) throw error
		return undefined
	}
}

// Reads the control's state, or undefined while the page is navigating or closing or the control is not visible.
export async function readControl(page: BrowserPage, control: Control) {
	return await untilPageLeaves(async () => await page.evaluateIsolated<ControlState | undefined>(controlStateExpression(control)))
}

export const isControlVisible = async (page: BrowserPage, control: Control) => await readControl(page, control) !== undefined

// Returns the first of the given controls to appear, for screens that come in no fixed order.
export async function waitForAnyControl(page: BrowserPage, controls: readonly Control[]) {
	let shown: Control | undefined
	await waitForBrowserCondition(async () => {
		for (const control of controls) if (await isControlVisible(page, control)) { shown = control; return true }
		return false
	}, `one of ${ controls.map(describeControl).join(', ') }`, USER_INTERFACE_TIMEOUT_MS)
	if (shown === undefined) throw new Error('No control appeared')
	return shown
}

// A window can close itself between being listed and being closed here.
export async function closePage(session: BrowserSession, page: BrowserPage) {
	try { await page.close() } catch (error: unknown) {
		if (await isPageOpen(session, page)) throw error
	}
}

// Waits until the control is enabled, uncovered and no longer moving between two reads. Returns undefined when the screen moved on instead.
async function waitForClickPoint(page: BrowserPage, control: Control, hasMovedOn: () => Promise<boolean>) {
	let point: { readonly x: number, readonly y: number } | undefined
	let previous: ControlState | undefined
	await waitForBrowserCondition(async () => {
		if (await hasMovedOn()) return true
		const state = await readControl(page, control)
		if (state !== undefined && previous !== undefined && state.x === previous.x && state.y === previous.y && state.enabled && state.reachable) point = { x: state.x, y: state.y }
		previous = state
		return point !== undefined
	}, `a clickable ${ describeControl(control) }`, USER_INTERFACE_TIMEOUT_MS)
	return point
}

// A click that closes its own window can lose its reply. Callers check the click's effect, never the reply.
const clickPoint = async (page: BrowserPage, { x, y }: { readonly x: number, readonly y: number }) => await untilPageLeaves(async () => await page.clickAt(x, y))

// Clicks with real browser input, as a person would, because wallets can ignore scripted clicks.
export async function clickControl(page: BrowserPage, control: Control) {
	const point = await waitForClickPoint(page, control, async () => false)
	if (point === undefined) throw new Error(`Lost ${ describeControl(control) } before clicking it`)
	await clickPoint(page, point)
}

// Clicks until the enabled control has received one click, whatever the screen does with it. A page can disable a control just before the click lands, and then the click never reaches it. A click that was received is never repeated, so a product that ignores it still fails.
export async function deliverClick(page: BrowserPage, control: Control) {
	const clickWasReceived = 'globalThis.controlReceivedClick'
	const watchControl = `(() => {
		${ clickWasReceived } = false;
		document.addEventListener('click', ({ target }) => {
			const clicked = target instanceof Element ? target.closest(${ JSON.stringify(control.selector) }) : null;
			if (clicked !== null && !clicked.matches(':disabled, [aria-disabled=true]')) ${ clickWasReceived } = true;
		}, { capture: true });
	})()`
	const deadline = Date.now() + USER_INTERFACE_TIMEOUT_MS
	while (Date.now() < deadline) {
		await untilPageLeaves(async () => await page.evaluateIsolated(watchControl))
		await clickControl(page, control)
		// A page that is gone was closed by the click.
		if (await untilPageLeaves(async () => await page.evaluateIsolated<boolean>(clickWasReceived)) !== false) return
	}
	throw new Error(`${ describeControl(control) } never received a click`)
}

// Answers a prompt: one received click must be enough. Use this instead of clickUntil wherever ignoring the click would be a failure of the tested product or wallet.
export async function clickOnce(page: BrowserPage, control: Control, hasWorked: () => Promise<boolean>, timeoutMs = USER_INTERFACE_TIMEOUT_MS) {
	await deliverClick(page, control)
	await waitForBrowserCondition(hasWorked, `the click on ${ describeControl(control) } to have an effect`, timeoutMs)
}

export async function isPageOpen(session: Pick<BrowserSession, 'pages'>, page: BrowserPage) {
	return (await session.pages()).some(({ id }) => id === page.id)
}

// For setup and navigation screens: clicks until the screen moves on. A click can land while the page is redrawing or animating and be lost, so a control that is still offered after a pause is clicked again.
export async function clickUntil(page: BrowserPage, control: Control, hasMovedOn: () => Promise<boolean>) {
	const deadline = Date.now() + USER_INTERFACE_TIMEOUT_MS
	while (Date.now() < deadline) {
		const point = await waitForClickPoint(page, control, hasMovedOn)
		if (point === undefined) return
		await clickPoint(page, point)
		const retryAt = Date.now() + 5_000
		while (Date.now() < retryAt) {
			if (await hasMovedOn()) return
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
	}
	throw new Error(`Clicking ${ describeControl(control) } had no effect`)
}

export async function enterText(page: BrowserPage, control: Control, text: string) {
	await clickControl(page, control)
	await page.typeText(text)
}
