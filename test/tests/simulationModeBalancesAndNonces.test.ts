import { beforeEach, describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { replaceProperty } from '../harness/globals.js'
import { addressString, stringToUint8Array } from '../../app/ts/utils/bigint.js'
import { createExecutionSimulationState, createSimulationState, getBaseFeeAdjustedTransactions, getBaseFeeAdjustmentBalances, getSimulatedBalance, getSimulatedBalanceFromInput, getSimulatedTransactionCount, getSimulatedTransactionCountFromInput, mockSignTransaction, simulateEstimateGasFromInput } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import { toResolvedSimulationInput, toResolvedSimulationState } from '../../app/ts/types/visualizer-types.js'
import { ETHEREUM_LOGS_LOGGER_ADDRESS, Multicall3ABI } from '../../app/ts/utils/constants.js'
import { Erc20ABI } from '../../app/ts/utils/abi.js'
import { encodeFunctionCall, encodeFunctionReturn } from '../../app/ts/utils/abiRuntime.js'
import { createSimulationModeTestContext, createSimulationStateInput, createTwoBlockSimulationStateInput, example7702Transaction, exampleTransaction, rpcNetwork, signTestAuthorization, testAuthority } from './simulationModeEthereumClientServiceTestHelpers.js'

const { requestHandler, ethereum, reset } = createSimulationModeTestContext()
beforeEach(reset)

describe('SimulationModeEthereumClientService', () => {
	test('sponsored 7702 authorizations increment both the sponsor and authority nonces', async () => {
		const authority = testAuthority
		const simulationState = await createSimulationState(ethereum, undefined, [{
			stateOverrides: {},
			transactions: [{
				signedTransaction: mockSignTransaction({
					...example7702Transaction,
					authorizationList: [{ ...signTestAuthorization(rpcNetwork.chainId, 0n), authority }],
				}),
				website: { websiteOrigin: 'test', icon: undefined, title: undefined },
				created: new Date(),
				originalRequestParameters: { method: 'eth_sendTransaction', params: [{ type: '7702', authorizationList: [] }]},
				transactionIdentifier: 103n,
			}],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		}])
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const resolvedState = toResolvedSimulationState(simulationState)
		assert.equal(await getSimulatedTransactionCount(ethereum, undefined, resolvedState, example7702Transaction.from), 1n)
		assert.equal(await getSimulatedTransactionCount(ethereum, undefined, resolvedState, authority), 1n)
	})

	test('input-based nonce and estimation account for sponsored 7702 authorities', async () => {
		const authority = testAuthority
		const simulationStateInput = [{
			stateOverrides: {},
			transactions: [{
				signedTransaction: mockSignTransaction({
					...example7702Transaction,
					authorizationList: [{ ...signTestAuthorization(rpcNetwork.chainId, 0n), authority }],
				}),
				website: { websiteOrigin: 'test', icon: undefined, title: undefined },
				created: new Date(),
				originalRequestParameters: { method: 'eth_sendTransaction', params: [{ type: '7702', authorizationList: [] }]},
				transactionIdentifier: 105n,
			}],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		}] as const
		const resolvedInput = toResolvedSimulationInput(simulationStateInput)
		assert.equal(await getSimulatedTransactionCountFromInput(ethereum, undefined, resolvedInput, example7702Transaction.from), 1n)
		assert.equal(await getSimulatedTransactionCountFromInput(ethereum, undefined, resolvedInput, authority), 1n)

		requestHandler.ethSimulateV1Calls.length = 0
		const estimateGas = await simulateEstimateGasFromInput(ethereum, undefined, resolvedInput, {
			from: authority,
			to: exampleTransaction.to,
			value: 0n,
			input: new Uint8Array(),
		})
		if ('error' in estimateGas) throw new Error(`estimate gas unexpectedly failed: ${ estimateGas.message }`)
		assert.equal(requestHandler.ethSimulateV1Calls.at(-1)?.lastCallNonce, 1n)
	})

	test('getBaseFeeAdjustedTransactions caps priority fee with affordable max fee', async () => {
		requestHandler.balance = 50n
		requestHandler.ethGetBalanceCalls.length = 0
		requestHandler.ethSimulateV1Calls.length = 0
		const parentBlock = await ethereum.getBlock(undefined)
		const transaction = {
			signedTransaction: mockSignTransaction({
				...exampleTransaction,
				nonce: 0n,
				maxFeePerGas: 999n,
				maxPriorityFeePerGas: 100n,
				gas: 10n,
				value: 0n,
			}),
			website: { websiteOrigin: 'test', icon: undefined, title: undefined },
			created: new Date(),
			originalRequestParameters: { method: 'eth_sendTransaction', params: [{}]},
			transactionIdentifier: 20n,
		} as const
		const currentBlock = {
			stateOverrides: {},
			transactions: [transaction],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		} as const

		const { balances, transactions: adjusted } = await getBaseFeeAdjustmentBalances(ethereum, undefined, parentBlock, [], currentBlock)
		assert.deepEqual(adjusted, getBaseFeeAdjustedTransactions(parentBlock, currentBlock.transactions, balances))
		const adjustedTransaction = adjusted[0]?.signedTransaction
		if (adjustedTransaction === undefined || adjustedTransaction.type !== '1559') throw new Error('missing adjusted 1559 transaction')
		assert.equal(adjustedTransaction.maxFeePerGas, 5n)
		assert.equal(adjustedTransaction.maxPriorityFeePerGas, 5n)
		assert.equal(requestHandler.ethGetBalanceCalls.length, 1)
		assert.equal(requestHandler.ethSimulateV1Calls.length, 0)
	})

	test('getBaseFeeAdjustedTransactions adjusts type-7702 fee-market transactions', async () => {
		requestHandler.balance = 50n
		requestHandler.ethGetBalanceCalls.length = 0
		requestHandler.ethSimulateV1Calls.length = 0
		const parentBlock = await ethereum.getBlock(undefined)
		const transaction = {
			signedTransaction: mockSignTransaction({
				...example7702Transaction,
				nonce: 0n,
				maxFeePerGas: 999n,
				maxPriorityFeePerGas: 100n,
				gas: 10n,
				value: 0n,
			}),
			website: { websiteOrigin: 'test', icon: undefined, title: undefined },
			created: new Date(),
			originalRequestParameters: { method: 'eth_sendTransaction', params: [{ type: '7702', authorizationList: [] }]},
			transactionIdentifier: 26n,
		} as const
		const currentBlock = {
			stateOverrides: {},
			transactions: [transaction],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		} as const

		const { balances, transactions: adjusted } = await getBaseFeeAdjustmentBalances(ethereum, undefined, parentBlock, [], currentBlock)
		assert.deepEqual(adjusted, getBaseFeeAdjustedTransactions(parentBlock, currentBlock.transactions, balances))
		const adjustedTransaction = adjusted[0]?.signedTransaction
		if (adjustedTransaction === undefined || adjustedTransaction.type !== '7702') throw new Error('missing adjusted 7702 transaction')
		assert.equal(adjustedTransaction.maxFeePerGas, 5n)
		assert.equal(adjustedTransaction.maxPriorityFeePerGas, 5n)
		assert.equal(requestHandler.ethGetBalanceCalls.length, 1)
		assert.equal(requestHandler.ethSimulateV1Calls.length, 0)
	})

	test('getBaseFeeAdjustedTransactions skips prefix simulation when conservative balance can afford desired fees', async () => {
		requestHandler.balance = 100_000n
		requestHandler.ethGetBalanceCalls.length = 0
		requestHandler.ethSimulateV1Calls.length = 0
		const parentBlock = await ethereum.getBlock(undefined)
		const makeTransaction = (nonce: bigint, identifier: bigint) => ({
			signedTransaction: mockSignTransaction({
				...exampleTransaction,
				nonce,
				maxFeePerGas: 999n,
				maxPriorityFeePerGas: 100n,
				gas: 10n,
				value: 0n,
			}),
			website: { websiteOrigin: 'test', icon: undefined, title: undefined },
			created: new Date(),
			originalRequestParameters: { method: 'eth_sendTransaction', params: [{}]},
			transactionIdentifier: identifier,
		} as const)
		const currentBlock = {
			stateOverrides: {},
			transactions: [makeTransaction(0n, 21n), makeTransaction(1n, 22n)],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		} as const

		const { transactions: adjusted } = await getBaseFeeAdjustmentBalances(ethereum, undefined, parentBlock, [], currentBlock)
		assert.equal(adjusted.length, 2)
		for (const transaction of adjusted) {
			if (transaction.signedTransaction.type !== '1559') throw new Error('wrong transaction type')
			assert.equal(transaction.signedTransaction.maxFeePerGas, 284n)
			assert.equal(transaction.signedTransaction.maxPriorityFeePerGas, 100n)
		}
		assert.equal(requestHandler.ethGetBalanceCalls.length, 1)
		assert.equal(requestHandler.ethSimulateV1Calls.length, 0)
	})

	test('getBaseFeeAdjustmentBalances tracks explicit max fee in conservative balance', async () => {
		requestHandler.balance = 100_000n
		requestHandler.ethGetBalanceCalls.length = 0
		requestHandler.ethSimulateV1Calls.length = 0
		const parentBlock = await ethereum.getBlock(undefined)
		const makeTransaction = (nonce: bigint, identifier: bigint, maxFeePerGas: bigint | undefined) => ({
			signedTransaction: mockSignTransaction({
				...exampleTransaction,
				nonce,
				maxFeePerGas: maxFeePerGas ?? 999n,
				maxPriorityFeePerGas: 100n,
				gas: 10n,
				value: 0n,
			}),
			website: { websiteOrigin: 'test', icon: undefined, title: undefined },
			created: new Date(),
			originalRequestParameters: { method: 'eth_sendTransaction', params: [maxFeePerGas === undefined ? {} : { maxFeePerGas }] },
			transactionIdentifier: identifier,
		} as const)
		const currentBlock = {
			stateOverrides: {},
			transactions: [
				makeTransaction(0n, 23n, undefined),
				makeTransaction(1n, 24n, 200n),
				makeTransaction(2n, 25n, undefined),
			],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		} as const

		const { transactions: adjusted } = await getBaseFeeAdjustmentBalances(ethereum, undefined, parentBlock, [], currentBlock)
		assert.equal(adjusted.length, 3)
		assert.equal(requestHandler.ethGetBalanceCalls.length, 1)
		assert.equal(requestHandler.ethSimulateV1Calls.length, 0)
	})

	test('getBaseFeeAdjustmentBalances tracks explicit type-7702 max fee in conservative balance', async () => {
		requestHandler.balance = 100_000n
		requestHandler.ethGetBalanceCalls.length = 0
		requestHandler.ethSimulateV1Calls.length = 0
		const parentBlock = await ethereum.getBlock(undefined)
		const makeTransaction = (nonce: bigint, identifier: bigint, maxFeePerGas: bigint | undefined) => ({
			signedTransaction: mockSignTransaction({
				...example7702Transaction,
				nonce,
				maxFeePerGas: maxFeePerGas ?? 999n,
				maxPriorityFeePerGas: 100n,
				gas: 10n,
				value: 0n,
			}),
			website: { websiteOrigin: 'test', icon: undefined, title: undefined },
			created: new Date(),
			originalRequestParameters: { method: 'eth_sendTransaction', params: [{ type: '7702', authorizationList: [], ...maxFeePerGas === undefined ? {} : { maxFeePerGas } }] },
			transactionIdentifier: identifier,
		} as const)
		const currentBlock = {
			stateOverrides: {},
			transactions: [
				makeTransaction(0n, 27n, undefined),
				makeTransaction(1n, 28n, 200n),
				makeTransaction(2n, 29n, undefined),
			],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		} as const

		const { transactions: adjusted } = await getBaseFeeAdjustmentBalances(ethereum, undefined, parentBlock, [], currentBlock)
		assert.equal(adjusted.length, 3)
		const firstAdjusted = adjusted[0]?.signedTransaction
		const secondAdjusted = adjusted[1]?.signedTransaction
		const thirdAdjusted = adjusted[2]?.signedTransaction
		if (firstAdjusted?.type !== '7702' || secondAdjusted?.type !== '7702' || thirdAdjusted?.type !== '7702') throw new Error('wrong transaction type')
		assert.equal(firstAdjusted.maxFeePerGas, 284n)
		assert.equal(secondAdjusted.maxFeePerGas, 200n)
		assert.equal(thirdAdjusted.maxFeePerGas, 284n)
		assert.equal(requestHandler.ethGetBalanceCalls.length, 1)
		assert.equal(requestHandler.ethSimulateV1Calls.length, 0)
	})

	test('input-based balance preserves pending block tag for empty input', async () => {
		const emptySimulationStateInput = [] as const

		await getSimulatedBalanceFromInput(ethereum, undefined, toResolvedSimulationInput(emptySimulationStateInput), exampleTransaction.from, 'pending')

		assert.deepEqual(requestHandler.ethGetBalanceCalls[0]?.params, [exampleTransaction.from, 'pending'])
	})

	test('simulated balances are read on the simulated block when the node head advances meanwhile', async () => {
		const simulationStateInput = createTwoBlockSimulationStateInput()
		const getBlock = ethereum.getBlock
		// Every simulated call moves the head, so a balance read that follows the head runs on a later block than the simulation.
		const restoreGetBlock = replaceProperty(ethereum, 'getBlock', async (requestAbortController, blockTag, fullObjects) => {
			const block = await getBlock.call(ethereum, requestAbortController, blockTag ?? 'latest', fullObjects ?? true)
			if (block === null || typeof blockTag === 'bigint') return block
			return { ...block, number: block.number + BigInt(requestHandler.ethSimulateV1Requests.length) }
		})
		requestHandler.ethSimulateV1Requests.length = 0
		try {
			const simulationState = await createSimulationState(ethereum, undefined, simulationStateInput)
			assert.equal(simulationState.success, true)
			assert.equal(requestHandler.ethSimulateV1Requests.length, 3)
			await getSimulatedBalanceFromInput(ethereum, undefined, toResolvedSimulationInput(simulationStateInput), exampleTransaction.from, 'latest', simulationState.blockNumber)
			assert.equal(requestHandler.ethSimulateV1Requests.length, 4)
			assert.deepEqual(requestHandler.ethSimulateV1Requests.map((request) => request.params[1]), Array.from({ length: 4 }, () => simulationState.blockNumber))
		} finally {
			restoreGetBlock()
		}
	})

	test('an unreadable simulated balance falls back to the block the simulation ran on', async () => {
		const simulationStateInput = createTwoBlockSimulationStateInput()
		const parentBlock = await ethereum.getBlock(undefined)
		if (parentBlock === null) throw new Error('missing parent block')
		const ethSimulateV1 = ethereum.ethSimulateV1
		const unreadableBalances = stringToUint8Array(encodeFunctionReturn(Multicall3ABI, 'aggregate3', [[{ success: false, returnData: '0x' }]]))
		const restoreEthSimulateV1 = replaceProperty(ethereum, 'ethSimulateV1', async (blockStateCalls, blockTag, requestAbortController) => {
			const blocks = await ethSimulateV1.call(ethereum, blockStateCalls, blockTag, requestAbortController)
			return blocks.map((block) => ({ ...block, calls: block.calls.map((call) => ({ ...call, returnData: unreadableBalances })) }))
		})
		requestHandler.balance = 50n
		requestHandler.ethGetBalanceCalls.length = 0
		try {
			for (const blockTag of ['latest', parentBlock.number + 1n] as const) {
				assert.equal(await getSimulatedBalanceFromInput(ethereum, undefined, toResolvedSimulationInput(simulationStateInput), exampleTransaction.from, blockTag), 50n)
			}
		} finally {
			restoreEthSimulateV1()
		}
		assert.deepEqual(requestHandler.ethGetBalanceCalls.map((request) => request.params), Array.from({ length: 2 }, () => [exampleTransaction.from, parentBlock.number]))
	})

	test('execution-only simulation skips token balance follow-up simulation', async () => {
		const simulationStateInput = [{
			stateOverrides: {},
			transactions: [{
				signedTransaction: mockSignTransaction({
					...exampleTransaction,
					nonce: 0n,
				}),
				website: { websiteOrigin: 'test', icon: undefined, title: undefined },
				created: new Date(),
				originalRequestParameters: { method: 'eth_sendTransaction', params: [{}]},
				transactionIdentifier: 10n,
			}],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		}] as const

		requestHandler.ethSimulateV1Calls.length = 0
		const fullSimulationState = await createSimulationState(ethereum, undefined, simulationStateInput)
		if (fullSimulationState.success === false) throw new Error('simulation unexpectedly failed')
		assert.equal(requestHandler.ethSimulateV1Calls.some((call) => call.aggregate3BalanceQueryCount !== undefined), true)
		assert.equal(requestHandler.ethSimulateV1Calls.find((call) => call.aggregate3BalanceQueryCount !== undefined)?.lastCallGas, undefined)

		requestHandler.ethSimulateV1Calls.length = 0
		const executionSimulationState = await createExecutionSimulationState(ethereum, undefined, simulationStateInput)
		if (executionSimulationState.success === false) throw new Error('simulation unexpectedly failed')
		assert.equal(requestHandler.ethSimulateV1Calls.length, 1)
		assert.equal(requestHandler.ethSimulateV1Calls.some((call) => call.aggregate3BalanceQueryCount !== undefined), false)
	})

	test('direct ERC20 transfers retain the attempted token balance without relying on matching logs', async () => {
		const token = 0x8888888888888888888888888888888888888888n
		const simulationStateInput = [{
			stateOverrides: {},
			transactions: [{
				signedTransaction: mockSignTransaction({
					...exampleTransaction,
					to: token,
					input: stringToUint8Array(encodeFunctionCall(Erc20ABI, 'transfer', [
						addressString(exampleTransaction.to),
						2n,
					])),
					nonce: 0n,
				}),
				website: { websiteOrigin: 'test', icon: undefined, title: undefined },
				created: new Date(),
				originalRequestParameters: { method: 'eth_sendTransaction', params: [{}] },
				transactionIdentifier: 16n,
			}],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		}] as const

		const simulationState = await createSimulationState(ethereum, undefined, simulationStateInput)
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const tokenBalancesAfter = simulationState.simulatedBlocks[0]?.simulatedTransactions[0]?.tokenBalancesAfter
		assert.notEqual(tokenBalancesAfter, undefined)
		assert.equal(tokenBalancesAfter?.some((balance) => balance.token === token && balance.owner === exampleTransaction.from), true)
	})

	test('malformed direct ERC20 transfer calldata does not break supplemental balance collection', async () => {
		const token = 0x8888888888888888888888888888888888888888n
		const transferSelector = encodeFunctionCall(Erc20ABI, 'transfer', [
			addressString(exampleTransaction.to),
			2n,
		]).slice(0, 10)
		const simulationStateInput = [{
			stateOverrides: {},
			transactions: [{
				signedTransaction: mockSignTransaction({
					...exampleTransaction,
					to: token,
					input: stringToUint8Array(transferSelector),
					nonce: 0n,
				}),
				website: { websiteOrigin: 'test', icon: undefined, title: undefined },
				created: new Date(),
				originalRequestParameters: { method: 'eth_sendTransaction', params: [{}] },
				transactionIdentifier: 17n,
			}],
			signedMessages: [],
			blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' },
			simulateWithZeroBaseFee: false,
		}] as const

		const simulationState = await createSimulationState(ethereum, undefined, simulationStateInput)
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const tokenBalancesAfter = simulationState.simulatedBlocks[0]?.simulatedTransactions[0]?.tokenBalancesAfter
		assert.notEqual(tokenBalancesAfter, undefined)
		assert.equal(tokenBalancesAfter?.some((balance) => balance.token === token), false)
	})

	test('state-based balance includes the gas paid by a failed transaction', async () => {
		const template = await createSimulationState(ethereum, undefined, createSimulationStateInput())
		if (template.success === false) throw new Error('simulation unexpectedly failed')
		const balanceAfterFailedTransaction = 123n
		const failedTransactionState = toResolvedSimulationState({
			...template,
			simulatedBlocks: template.simulatedBlocks.map((block) => ({
				...block,
				simulatedTransactions: block.simulatedTransactions.map((simulatedTransaction) => ({
					...simulatedTransaction,
					ethSimulateV1CallResult: { status: 'failure', returnData: new Uint8Array(), gasUsed: 21_000n, error: { code: -32000, message: 'execution reverted' } },
					tokenBalancesAfter: [{ token: ETHEREUM_LOGS_LOGGER_ADDRESS, tokenId: undefined, owner: exampleTransaction.from, balance: balanceAfterFailedTransaction }],
				})),
			})),
		})
		requestHandler.balance = 10n ** 18n
		assert.equal(await getSimulatedBalance(ethereum, undefined, failedTransactionState, exampleTransaction.from), balanceAfterFailedTransaction)
	})
})
