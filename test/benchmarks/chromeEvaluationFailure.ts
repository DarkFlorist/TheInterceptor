import { markBrowserEvaluationFailure } from './browserEvaluationFailure.js'

// Chrome answers a command that is still running with "Inspected target navigated or closed" when its page starts loading another document. A page that really closed fails the retry as well.
export function chromeEvaluationFailure(error: Error) {
	if (/^(?:Execution context was destroyed\b|Inspected target navigated or closed\b|Cannot find (?:default execution )?context\b|no such frame\b)/i.test(error.message)) return markBrowserEvaluationFailure(error, 'navigation')
	if (/^CDP websocket closed for ws(?:s)?:\/\//.test(error.message) || /^(?:Target|Session) closed\.?$/i.test(error.message)) return markBrowserEvaluationFailure(error, 'target-closed')
	return error
}
