import { sendPopupMessageToOpenWindowsWithoutUnexpectedErrorReport } from '../background/backgroundUtils.js'
import { setLatestUnexpectedError } from '../background/storageVariables.js'
import type { JsonRpcErrorResponse } from '../types/JsonRpc-types.js'
import type { UnexpectedErrorOccured } from '../types/interceptor-reply-messages.js'
import { getErrorMessage, getInterceptorInternalErrorClassification, isBrowserFetchTransportError } from './caughtErrors.js'
import { NEW_BLOCK_ABORT } from './constants.js'
import { type ErrorReportMetadata, type InterceptorErrorReport, ERROR_REPORTING_POLICY, appendErrorDiagnostic, createErrorReport, formatErrorReportConsoleMetadata, printError } from './errorReports.js'
import { createUnexpectedErrorPopupMessage } from './unexpectedErrorPopupMessage.js'
export { createInterceptorInternalError, getErrorMessage, hasInterceptorInternalErrorCode } from './caughtErrors.js'
export { ERROR_REPORTING_POLICY, printError, reportLocalRecovery, reportLocalRecoveryAtAsyncBoundary, reportLocalRecoveryBestEffort } from './errorReports.js'

export const GENERIC_UNEXPECTED_ERROR_MESSAGE = 'An internal Interceptor error occurred. Please see The Interceptor console for technical details.'

// Preserve step identifiers and original causes separately from the diagnostic message.
export type WorkflowStepFailure = { readonly code: string, readonly error: unknown }
export function createWorkflowStepsError(failures: readonly WorkflowStepFailure[]) {
	const details = failures.map(({ code, error }) => `${ code }: ${ getErrorMessage(error) ?? 'unknown error' }`).join('; ')
	return Object.assign(new AggregateError(failures.map(({ error }) => error), `Workflow steps failed: ${ details }`), { code: 'workflow_steps_failed', failures: [...failures] })
}

export class ErrorWithData extends Error {
	public constructor(message: string, public data: unknown) {
		super(message)
		Object.setPrototypeOf(this, ErrorWithData.prototype)
	}
}

export class JsonRpcResponseError extends Error {
	public readonly id: string | number
	public readonly code: number
	public readonly data: string | undefined
	public constructor(jsonRpcResponse: JsonRpcErrorResponse) {
		super(jsonRpcResponse.error.message)
		this.code = jsonRpcResponse.error.code
		this.id = jsonRpcResponse.id
		this.data = jsonRpcResponse.error.data
		Object.setPrototypeOf(this, JsonRpcResponseError.prototype)
	}
	public serialize() {
		return {
			jsonrpc: '2.0' as const,
			id: this.id,
			error: {
				message: this.message,
				code: this.code,
				...(this.data !== undefined ? { data: this.data } : {}),
			},
		}
	}
}

// Nodes report a revert as code 3, or with their own code and the word in the message. Any other JSON-RPC error says nothing about the contract.
export const isExecutionRevert = (error: unknown) => error instanceof JsonRpcResponseError && (error.code === 3 || /revert/iu.test(error.message))

export function isFailedToFetchError(error: unknown) {
	if (getInterceptorInternalErrorClassification(error) === 'failedToFetch') return true
	return isBrowserFetchTransportError(error)
}

export const isNewBlockAbort = (error: unknown) => getErrorMessage(error) === NEW_BLOCK_ABORT

export const isWrappedNewBlockAbort = (error: unknown) => {
	const message = getErrorMessage(error)
	return message !== undefined && message !== NEW_BLOCK_ABORT && message.includes(NEW_BLOCK_ABORT)
}

export type CaughtErrorClassification = 'newBlockAbort' | 'failedToFetch' | 'handled' | 'unexpected'

export function classifyCaughtError(error: unknown): CaughtErrorClassification {
	if (isNewBlockAbort(error)) return 'newBlockAbort'
	if (isFailedToFetchError(error)) return 'failedToFetch'
	const internalClassification = getInterceptorInternalErrorClassification(error)
	if (internalClassification !== undefined) return internalClassification
	return 'unexpected'
}

export const isExpectedInfrastructureError = (error: unknown) => {
	const classification = classifyCaughtError(error)
	return classification === 'newBlockAbort' || classification === 'failedToFetch'
}

export const shouldSuppressUnexpectedErrorReport = (error: unknown) => classifyCaughtError(error) !== 'unexpected'

function normalizeUnexpectedError(error: unknown) {
	if (typeof error === 'object' && error !== null && 'message' in error && error.message !== undefined && typeof error.message === 'string') {
		return { message: error.message }
	}
	return { message: GENERIC_UNEXPECTED_ERROR_MESSAGE }
}

function logUnexpectedError(error: unknown, report: InterceptorErrorReport) {
	console.error(`Unexpected Interceptor error: ${ formatErrorReportConsoleMetadata(report) }`)
	if (report.details !== undefined) console.error(`Unexpected Interceptor error details: ${ report.details }`)
	printError(error)
}

export async function reportUnexpectedError(error: unknown, metadata: ErrorReportMetadata = {}): Promise<UnexpectedErrorOccured | undefined> {
	if ((metadata.suppressExpectedHandledErrors ?? true) && shouldSuppressUnexpectedErrorReport(error)) return
	const defaultCode = isWrappedNewBlockAbort(error) ? 'wrapped_new_block_abort' : 'unexpected_error'
	const report = createErrorReport(error, metadata, ERROR_REPORTING_POLICY.unexpected, defaultCode, metadata.displayMessage ?? normalizeUnexpectedError(error).message)
	logUnexpectedError(error, report)
	await appendErrorDiagnostic(report)
	const errorMessage = createUnexpectedErrorPopupMessage(report)
	let messageToBroadcast = errorMessage
	try {
		await setLatestUnexpectedError(errorMessage)
	} catch (storageError: unknown) {
		console.error('Failed to persist unexpected error.')
		printError(storageError)
		messageToBroadcast = { ...errorMessage, data: { ...errorMessage.data, code: 'unexpected_error_persist_failed' } }
	}
	try {
		await sendPopupMessageToOpenWindowsWithoutUnexpectedErrorReport(messageToBroadcast)
	} catch (broadcastError: unknown) {
		console.error('Failed to broadcast unexpected error to open popup windows.')
		printError(broadcastError)
	}
	return errorMessage
}

// How a failure collector reports what it does not throw. surfaceFailures requires one, so a collector chooses its severity explicitly and cannot silently downgrade a report.
export type FailureReportingLevel = (failure: unknown) => Promise<unknown>

export const reportAsUnexpectedError: FailureReportingLevel = async (failure) => await reportUnexpectedError(failure)

// The single "throw the first failure, report the rest" rule: every failure is surfaced exactly once, in order. With `throwFirst: false` nothing is thrown and every failure is reported, for callers without anyone to handle a rejection.
export async function surfaceFailures(failures: readonly [unknown, ...unknown[]], report: FailureReportingLevel): Promise<never>
export async function surfaceFailures(failures: readonly unknown[], report: FailureReportingLevel, options?: { readonly throwFirst: boolean }): Promise<void>
export async function surfaceFailures(failures: readonly unknown[], report: FailureReportingLevel, { throwFirst }: { readonly throwFirst: boolean } = { throwFirst: true }): Promise<void> {
	if (failures.length === 0) return
	const [firstFailure, ...otherFailures] = failures
	if (!throwFirst) await report(firstFailure)
	for (const failure of otherFailures) await report(failure)
	if (throwFirst) throw firstFailure
}
