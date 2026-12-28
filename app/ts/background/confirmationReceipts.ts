import * as funtypes from 'funtypes'
import type { PendingRequestInstance } from '../types/accessRequest.js'
import { reportLocalRecovery } from '../utils/errorReports.js'
import { getLargeStateValue, prepareLargeStateWrite } from '../utils/largeStateStore.js'
import { getPendingRequestInstanceKey } from '../utils/pendingRequestIdentity.js'

// A receipt records the result of a confirmed request. It is saved in the same transaction as the operation the request added to the simulation, so it tells whether that operation was added.
const ConfirmationReceipts = funtypes.Record(funtypes.String, funtypes.String)
export type ConfirmationReceiptLookup = { readonly status: 'missing' | 'unreadable' } | { readonly status: 'found', readonly result: string }

// Receipts live in the large state store, whose outage must not keep a request from being closed. Only the lookup is guarded, so every caught error means that the receipt could not be read.
export async function lookUpConfirmationReceipt(instance: PendingRequestInstance): Promise<ConfirmationReceiptLookup> {
	try {
		const result = (await getLargeStateValue('confirmationReceipts', ConfirmationReceipts))?.[getPendingRequestInstanceKey(instance)]
		return result === undefined ? { status: 'missing' } : { status: 'found', result }
	} catch (error) {
		await reportLocalRecovery(error, { code: 'confirmation_receipt_unreadable', message: 'Could not check whether a pending request was already added to the simulation.' })
		return { status: 'unreadable' }
	}
}

// Returns undefined when the request already has a receipt. Only receipts that a pending request can still need are kept. The caller holds the pending requests' lock until the write is saved.
export async function prepareConfirmationReceiptWrite(instance: PendingRequestInstance, result: string, pending: readonly PendingRequestInstance[]) {
	// Receipts in an unsupported format are replaced by this write, because rejecting them would block every later confirmation.
	const receipts = await getLargeStateValue('confirmationReceipts', ConfirmationReceipts, 'treatAsMissing') ?? {}
	const key = getPendingRequestInstanceKey(instance)
	if (receipts[key] !== undefined) return undefined
	const pendingKeys = new Set(pending.map(getPendingRequestInstanceKey))
	const retained = Object.fromEntries(Object.entries(receipts).filter(([id]) => pendingKeys.has(id)))
	return prepareLargeStateWrite('confirmationReceipts', ConfirmationReceipts, { ...retained, [key]: result })
}
