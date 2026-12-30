import { appendInterceptorErrorDiagnostic } from '../background/errorDiagnosticsStorage.js'
import { InterceptorError } from '../types/JsonRpc-types.js'
import type { InterceptorErrorCategory, InterceptorErrorDiagnostic, InterceptorErrorSeverity } from '../types/errorDiagnostics.js'
import { getErrorMessage } from './caughtErrors.js'
import { createErrorDebugId } from './unexpectedErrorPopupMessage.js'

// Storage modules report their own recoveries, so this module must not import a storage module that does so, directly or through another module. Reports that need the popup are in errors.ts, which does not re-export these, so storage modules cannot pick them up through it.
export type ErrorReportMetadata = {
	source?: string
	code?: string
	debugId?: string
	displayMessage?: string
	category?: InterceptorErrorCategory
	severity?: InterceptorErrorSeverity
	details?: unknown
	userVisible?: boolean
	suppressExpectedHandledErrors?: boolean
}

type LocalRecoveryMetadata = {
	source?: string
	code: string
	message?: string
	details?: unknown
	category?: InterceptorErrorCategory
}

type ErrorPolicyEntry = {
	category: InterceptorErrorCategory
	severity: InterceptorErrorSeverity
	userVisible: boolean
}

// Reporting policy:
// - expected_infrastructure is benign network/block churn and is suppressed at unexpected-error boundaries.
// - external_service is a third-party lookup failure where Interceptor can keep operating.
// - local_recovery is an internal fallback path that should not surface a popup error.
// - unexpected is a user-visible internal failure that should be persisted and broadcast.
export const ERROR_REPORTING_POLICY = {
	expectedInfrastructure: { category: 'expected_infrastructure', severity: 'info', userVisible: false },
	externalService: { category: 'external_service', severity: 'warning', userVisible: false },
	localRecovery: { category: 'local_recovery', severity: 'warning', userVisible: false },
	unexpected: { category: 'unexpected', severity: 'error', userVisible: true },
} as const satisfies Record<string, ErrorPolicyEntry>

export type InterceptorErrorReport = InterceptorErrorDiagnostic

function getForwardedDiagnostics(error: unknown): string | undefined {
	const maybeInterceptorError = InterceptorError.safeParse(error)
	if (!maybeInterceptorError.success) return undefined
	return maybeInterceptorError.value.params[0]
}

const MAX_DIAGNOSTIC_DETAILS_LENGTH = 2000

function truncateDiagnosticDetails(details: string) {
	if (details.length <= MAX_DIAGNOSTIC_DETAILS_LENGTH) return details
	return `${ details.slice(0, MAX_DIAGNOSTIC_DETAILS_LENGTH) }...`
}

function stringifyDiagnosticDetails(details: unknown): string | undefined {
	if (details === undefined) return undefined
	if (typeof details === 'string') return truncateDiagnosticDetails(details)
	try {
		const serialized = JSON.stringify(details, (_key, value) => typeof value === 'bigint' ? value.toString() : value)
		if (serialized !== undefined) return truncateDiagnosticDetails(serialized)
	} catch {
		const message = getErrorMessage(details)
		if (message !== undefined) return truncateDiagnosticDetails(message)
	}
	try {
		return truncateDiagnosticDetails(String(details))
	} catch {
		return undefined
	}
}

export function printError(error: unknown) {
	console.error(error)
	const forwardedDiagnostics = getForwardedDiagnostics(error)
	if (forwardedDiagnostics !== undefined) console.error('forwarded diagnostics:', forwardedDiagnostics)
	if (error instanceof Error) {
		try {
			if ('data' in error) console.error('data: ', JSON.stringify(error.data))
			if ('code' in error) console.error('code: ', JSON.stringify(error.code))
		} catch(stringifyError) {
			console.error(stringifyError)
		}
	}
}

export function createErrorReport(error: unknown, metadata: ErrorReportMetadata, policy: ErrorPolicyEntry, defaultCode: string, message: string): InterceptorErrorReport {
	const debugId = metadata.debugId ?? createErrorDebugId()
	const source = metadata.source ?? 'internal'
	return {
		timestamp: new Date(),
		message,
		cause: getErrorMessage(error),
		source,
		code: metadata.code ?? defaultCode,
		category: metadata.category ?? policy.category,
		severity: metadata.severity ?? policy.severity,
		userVisible: metadata.userVisible ?? policy.userVisible,
		debugId,
		details: stringifyDiagnosticDetails(metadata.details),
	}
}

export function formatErrorReportConsoleMetadata(report: InterceptorErrorReport) {
	const parts = [
		`code=${ report.code }`,
		`message=${ JSON.stringify(report.message) }`,
		`debugId=${ report.debugId }`,
		`source=${ report.source }`,
		`category=${ report.category }`,
		`severity=${ report.severity }`,
	]
	if (report.cause !== undefined) parts.push(`cause=${ JSON.stringify(report.cause) }`)
	return parts.join(' ')
}

function formatLocalRecoveryConsoleMessage(report: InterceptorErrorReport) {
	return `Local Interceptor recovery: ${ formatErrorReportConsoleMetadata(report) }`
}

export async function appendErrorDiagnostic(report: InterceptorErrorReport) {
	try {
		await appendInterceptorErrorDiagnostic(report)
	} catch (error: unknown) {
		console.error('Failed to persist interceptor error diagnostic.')
		printError(error)
	}
}

export async function reportLocalRecovery(error: unknown, metadata: LocalRecoveryMetadata) {
	const report = logLocalRecovery(error, metadata)
	await appendErrorDiagnostic(report)
}

export function reportLocalRecoveryBestEffort(error: unknown, metadata: LocalRecoveryMetadata) {
	const report = logLocalRecovery(error, metadata)
	void appendErrorDiagnostic(report)
}

function logLocalRecovery(error: unknown, metadata: LocalRecoveryMetadata) {
	const report = createErrorReport(error, {
		source: metadata.source,
		code: metadata.code,
		category: metadata.category ?? ERROR_REPORTING_POLICY.localRecovery.category,
		severity: ERROR_REPORTING_POLICY.localRecovery.severity,
		userVisible: ERROR_REPORTING_POLICY.localRecovery.userVisible,
		details: metadata.details,
	}, ERROR_REPORTING_POLICY.localRecovery, metadata.code, metadata.message ?? getErrorMessage(error) ?? 'Recovered from an Interceptor error.')
	console.warn(formatLocalRecoveryConsoleMessage(report))
	if (report.details !== undefined) console.warn(`Local Interceptor recovery details: ${ report.details }`)
	printError(error)
	return report
}

export function reportLocalRecoveryAtAsyncBoundary(operation: () => Promise<unknown>, metadata: LocalRecoveryMetadata) {
	void operation().catch((error: unknown) => {
		reportLocalRecoveryBestEffort(error, metadata)
	})
}
