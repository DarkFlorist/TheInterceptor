import { runInNewContext } from 'node:vm'
import { test, expect } from 'bun:test'
import { approveBrowserConfirmation } from '../benchmarks/confirmationDriver.js'

function confirmationFixture() {
	let review: string | undefined
	let clicks = 0
	const button = { disabled: false, click: () => { clicks++ } }
	const document = { querySelector: (selector: string) => {
		if (selector === 'button.approve') return button
		if (selector === '[data-confirmation-review-changed]' && review !== undefined) return { getAttribute: () => review }
		return undefined
	} }
	return {
		page: { id: 'confirmation', evaluate: async <T>(expression: string): Promise<T | undefined> => runInNewContext(expression, { document }) },
		session: { pages: async () => [{ id: 'confirmation' }] },
		setReview: (value: string | undefined) => { review = value },
		clicks: () => clicks,
	}
}

test('confirmation driver reapproves each explicitly changed review once while waiting for a wallet response', async () => {
	const fixture = confirmationFixture()
	let observations = 0
	const reviews = ['updated-simulation', 'updated-simulation', 'newer-simulation']
	const reapprovals = await approveBrowserConfirmation(fixture.session, fixture.page, 'button.approve', async () => {
		fixture.setReview(reviews[observations])
		return ++observations > reviews.length
	})
	expect(reapprovals).toBe(2)
	expect(fixture.clicks()).toBe(3)
})

test('confirmation driver does not replay approval merely because the wallet response is pending', async () => {
	const fixture = confirmationFixture()
	let observations = 0
	const reapprovals = await approveBrowserConfirmation(fixture.session, fixture.page, 'button.approve', async () => ++observations === 3)
	expect(reapprovals).toBe(0)
	expect(fixture.clicks()).toBe(1)
})
