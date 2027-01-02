import type { BrowserEngine } from '../benchmarks/browserTypes.js'
import type { KnownFailure } from './scenarios.js'

export type ScenarioStatus = 'passed' | 'known-failure' | 'failed'
export type ScenarioResult = { readonly status: ScenarioStatus, readonly detail?: string }

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

// Only the recorded error counts as the known failure; anything else that goes wrong in the same scenario is a new failure.
export function classifyScenario(knownFailures: readonly KnownFailure[] | undefined, browser: BrowserEngine, wallet: string, outcome: { readonly error?: unknown }): ScenarioResult {
	const applicable = knownFailures?.filter((failure) => failure.browsers.includes(browser) && failure.wallets.includes(wallet)) ?? []
	if ('error' in outcome) {
		const detail = errorText(outcome.error)
		const known = applicable.find(({ expectedError }) => expectedError.test(detail))
		return known === undefined ? { status: 'failed', detail } : { status: 'known-failure', detail: `${ detail } (tracked by ${ known.trackedBy })` }
	}
	const repaired = applicable.find(({ occurs }) => occurs === 'always')
	if (repaired === undefined) return { status: 'passed' }
	// A repaired defect fails the run, so its entry is removed and cannot hide a later regression.
	return { status: 'failed', detail: `This scenario passes now. Remove its known failure entry, which names ${ repaired.trackedBy }` }
}
