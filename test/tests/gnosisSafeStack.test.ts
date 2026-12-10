import { mergeValidatedGnosisSafeStacks } from '../../app/ts/background/gnosisSafeStackImport.js'
import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { DEFAULT_BLOCK_MANIPULATION } from '../../app/ts/config/defaults.js'
import { createGnosisSafeTx } from '../../app/ts/gnosisSafe/gnosisSafeCore.js'
import { reconcileGnosisSafeTransactionStack } from '../../app/ts/gnosisSafe/gnosisSafeStack.js'
import { mockSignTransaction } from '../../app/ts/simulation/services/simulationTransactionSigning.js'
import type { InterceptorTransactionStack, PreSimulationTransaction } from '../../app/ts/types/visualizer-types.js'
import { getGnosisSafeTxHash } from '../../app/ts/utils/eip712.js'
import { getOperationsForActiveStackContext, getOperationsForStackExport, getGnosisSafeStackContext, SIMULATION_STACK_CONTEXT } from '../../app/ts/utils/activeStackContext.js'

const chainId = 1n
const safeAddress = 0x1111111111111111111111111111111111111111n
const destination = 0x2222222222222222222222222222222222222222n

function stackTransaction(transactionIdentifier: bigint, requiredChainId: bigint, verifyingSafeAddress?: bigint): PreSimulationTransaction {
	const transactionRequest = { from: safeAddress, to: destination, value: 0n, input: new Uint8Array() }
	const safeTx = verifyingSafeAddress === undefined
		? undefined
		: createGnosisSafeTx(requiredChainId, verifyingSafeAddress, transactionRequest, transactionIdentifier)
	return {
		signedTransaction: mockSignTransaction({
			type: '1559',
			...transactionRequest,
			nonce: transactionIdentifier,
			gas: 21_000n,
			chainId: requiredChainId,
			maxFeePerGas: 1n,
			maxPriorityFeePerGas: 1n,
		}),
		website: { websiteOrigin: 'https://example.com', icon: undefined, title: 'Example' },
		created: new Date('2026-07-31T00:00:00.000Z'),
		originalRequestParameters: { method: 'eth_sendTransaction', params: [transactionRequest] },
		transactionIdentifier,
		simulationOptions: { requiredChainId },
		...(safeTx === undefined ? {} : {
			safeTransaction: {
				safeTx,
				safeTxHash: BigInt(getGnosisSafeTxHash(safeTx)),
				created: new Date('2026-07-31T00:00:00.000Z'),
				websiteOrigin: 'https://example.com',
				transactionIdentifier,
				signatures: [],
			},
		}),
	}
}

function transaction(nonce: bigint) {
	const safeTx = createGnosisSafeTx(chainId, safeAddress, { to: destination, value: nonce, input: new Uint8Array() }, nonce)
	return {
		safeTx,
		safeTxHash: BigInt(getGnosisSafeTxHash(safeTx)),
		created: new Date('2026-07-31T00:00:00.000Z'),
		websiteOrigin: 'https://example.com',
		transactionIdentifier: nonce + 100n,
		signatures: [],
	}
}

const stack = {
	chainId,
	safeAddress,
	safeVersion: '1.4.1',
	baseNonce: 4n,
	threshold: 2n,
	transactions: [transaction(4n), transaction(5n), transaction(6n)],
}

describe('Gnosis Safe stack reconciliation', () => {
	test('selects simulation and active Gnosis Safe operations from one shared context rule', () => {
		const ordinaryTransaction = stackTransaction(1n, chainId)
		const activeSafeTransaction = stackTransaction(2n, chainId, safeAddress)
		const otherSafeTransaction = stackTransaction(3n, chainId, safeAddress + 1n)
		const otherChainTransaction = stackTransaction(4n, chainId + 1n, safeAddress)
		const interceptorStack: InterceptorTransactionStack = { operations: [
			{ type: 'Transaction', preSimulationTransaction: ordinaryTransaction },
			{ type: 'TimeManipulation', blockTimeManipulation: DEFAULT_BLOCK_MANIPULATION },
			{ type: 'Transaction', preSimulationTransaction: activeSafeTransaction },
			{ type: 'Transaction', preSimulationTransaction: otherSafeTransaction },
			{ type: 'Transaction', preSimulationTransaction: otherChainTransaction },
		] }

		assert.deepEqual(
			getOperationsForActiveStackContext(interceptorStack, SIMULATION_STACK_CONTEXT),
			interceptorStack.operations.slice(0, 2),
		)
		assert.deepEqual(
			getOperationsForActiveStackContext(interceptorStack, getGnosisSafeStackContext(safeAddress, chainId)),
			[interceptorStack.operations[2]],
		)
		assert.deepEqual(
			getOperationsForActiveStackContext(interceptorStack, getGnosisSafeStackContext(undefined, chainId)),
			[],
		)
		const includedHashes = new Set([activeSafeTransaction.safeTransaction?.safeTxHash, otherSafeTransaction.safeTransaction?.safeTxHash].filter((hash): hash is bigint => hash !== undefined))
		assert.deepEqual(getOperationsForStackExport(interceptorStack, includedHashes), interceptorStack.operations.slice(0, 4))
		assert.deepEqual(getOperationsForStackExport(interceptorStack, new Set()), getOperationsForActiveStackContext(interceptorStack, SIMULATION_STACK_CONTEXT))
	})

	test('drops only the prefix whose nonces already executed', () => {
		const reconciled = reconcileGnosisSafeTransactionStack(stack, 6n)

		assert.equal(reconciled.baseNonce, 6n)
		assert.deepEqual(reconciled.transactions.map(({ safeTx }) => safeTx.message.nonce), [6n])
	})

	test('returns an empty current stack when every transaction executed', () => {
		const reconciled = reconcileGnosisSafeTransactionStack(stack, 7n)

		assert.equal(reconciled.baseNonce, 7n)
		assert.deepEqual(reconciled.transactions, [])
	})

	test('rejects nonces outside the stack range', () => {
		assert.throws(() => reconcileGnosisSafeTransactionStack(stack, 3n), /precedes this stack's base nonce/u)
		assert.throws(() => reconcileGnosisSafeTransactionStack(stack, 8n), /beyond this stack's final nonce/u)
	})
})


test('a conflicting SAFE import fails before requesting review, including when a later stack conflicts', () => {
	const conflictingTx = createGnosisSafeTx(chainId, safeAddress, { to: destination, value: 999n, input: new Uint8Array() }, stack.baseNonce)
	const conflict = { ...stack, transactions: [{ ...transaction(stack.baseNonce), safeTx: conflictingTx, safeTxHash: BigInt(getGnosisSafeTxHash(conflictingTx)) }] }
	const newTx = createGnosisSafeTx(chainId, safeAddress + 1n, { to: destination, value: 1n, input: new Uint8Array() }, 0n)
	const addition = { ...stack, safeAddress: safeAddress + 1n, baseNonce: 0n, transactions: [{ ...transaction(0n), safeTx: newTx, safeTxHash: BigInt(getGnosisSafeTxHash(newTx)) }] }
	const state = { safeTransactionStacks: [stack], interceptorTransactionStack: { operations: [] } }
	const before = structuredClone(state)
	let requestedReview = 0
	const policy = { kind: 'whole-stack' as const, authorizeNewProposals: () => { requestedReview += 1 } }
	const importedConflict = { reconciledStack: conflict, safeState: { nonce: stack.baseNonce } }
	for (const validated of [[importedConflict], [{ reconciledStack: addition, safeState: { nonce: 0n } }, importedConflict]]) {
		assert.throws(() => mergeValidatedGnosisSafeStacks(state, validated, policy), /conflict with the local proposal stack/u)
		assert.equal(requestedReview, 0)
		assert.deepEqual(state, before)
	}
})
