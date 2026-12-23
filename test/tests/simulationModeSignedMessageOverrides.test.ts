import { beforeEach, describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { createSimulationState, ethSimulateV1FromInput, getSimulatedCode, getSimulatedStorageAtFromInput, simulateEstimateGasFromInput, simulatedCall, simulatedCallFromInput } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import { type SignedMessageTransaction, toResolvedSimulationInput, toResolvedSimulationState } from '../../app/ts/types/visualizer-types.js'
import { addressString } from '../../app/ts/utils/bigint.js'
import { MOCK_ADDRESS } from '../../app/ts/utils/constants.js'
import { getCodeByteCode } from '../../app/ts/utils/ethereumByteCodes.js'
import { createDappEthSimulateV1Request, createSimulationModeTestContext, createSimulationStateInput, exampleTransaction } from './simulationModeEthereumClientServiceTestHelpers.js'

const { requestHandler, ethereum, reset } = createSimulationModeTestContext()
beforeEach(reset)

describe('blocks appended on top of a simulated signed message', () => {
	const ecRecoverAddress = addressString(1n)
	const signedMessage = {
		website: { websiteOrigin: 'https://example.com', title: 'Example', icon: undefined },
		created: new Date('2024-01-01T00:00:00.000Z'),
		fakeSignedFor: exampleTransaction.from,
		originalRequestParameters: { method: 'personal_sign', params: ['0x68656c6c6f', exampleTransaction.from] },
		request: { method: 'personal_sign', params: ['0x68656c6c6f', exampleTransaction.from] },
		simulationMode: true,
		messageIdentifier: 1n,
	} satisfies SignedMessageTransaction
	const createSignedMessageSimulationStateInput = () => createSimulationStateInput().map((block) => ({ ...block, signedMessages: [signedMessage] }))
	const callParams = { from: exampleTransaction.from, to: exampleTransaction.to, value: 0n, input: new Uint8Array(), maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }

	// The appended block must carry the stack's ecrecover override itself, since eth_simulateV1 restores the ecrecover precompile at the start of every block.
	const assertAppendedBlockKeepsStackEcRecoverOverride = () => {
		const blockStateCalls = requestHandler.ethSimulateV1Requests.at(-1)?.params[0].blockStateCalls
		const stackEcRecoverOverride = blockStateCalls?.[0]?.stateOverrides?.[ecRecoverAddress]
		assert.equal(blockStateCalls?.length, 2)
		assert.equal(Object.values(stackEcRecoverOverride?.state ?? {}).includes(exampleTransaction.from), true)
		assert.deepEqual(blockStateCalls?.at(-1)?.stateOverrides?.[ecRecoverAddress], stackEcRecoverOverride)
	}

	test('eth_call', async () => {
		const callResult = await simulatedCallFromInput(ethereum, undefined, toResolvedSimulationInput(createSignedMessageSimulationStateInput()), callParams)
		if ('error' in callResult) throw new Error(`simulated call unexpectedly failed: ${ callResult.message }`)
		assertAppendedBlockKeepsStackEcRecoverOverride()
	})

	test('public simulatedCall includes stack signatures without caller options', async () => {
		const state = await createSimulationState(ethereum, undefined, createSignedMessageSimulationStateInput())
		if (state.success === false) throw new Error('simulation unexpectedly failed')
		const result = await simulatedCall(ethereum, undefined, toResolvedSimulationState(state), callParams, 'latest')
		if ('error' in result) throw new Error('simulated call unexpectedly failed')
		assertAppendedBlockKeepsStackEcRecoverOverride()
	})

	test('eth_estimateGas', async () => {
		const estimateGas = await simulateEstimateGasFromInput(ethereum, undefined, toResolvedSimulationInput(createSignedMessageSimulationStateInput()), callParams)
		if ('error' in estimateGas) throw new Error(`gas estimation unexpectedly failed: ${ estimateGas.error.message }`)
		assertAppendedBlockKeepsStackEcRecoverOverride()
	})

	test('website eth_simulateV1', async () => {
		await ethSimulateV1FromInput(ethereum, undefined, toResolvedSimulationInput(createSignedMessageSimulationStateInput()), createDappEthSimulateV1Request())
		assertAppendedBlockKeepsStackEcRecoverOverride()
	})

	const ecRecoverRelocationAddress = addressString(0x123456n)

	test('website eth_simulateV1 overriding the ecrecover relocation address keeps its own override without an error', async () => {
		const websiteStateOverrides = { [ecRecoverRelocationAddress]: { balance: 5n } }
		const request = createDappEthSimulateV1Request()
		const [websiteBlock] = request.params[0].blockStateCalls
		if (websiteBlock === undefined) throw new Error('missing website block')
		const result = await ethSimulateV1FromInput(ethereum, undefined, toResolvedSimulationInput(createSignedMessageSimulationStateInput()), { ...request, params: [{ ...request.params[0], blockStateCalls: [{ ...websiteBlock, stateOverrides: websiteStateOverrides }] }, 'latest'] })

		assert.equal(result.length, 1)
		assert.deepEqual(requestHandler.ethSimulateV1Requests.at(-1)?.params[0].blockStateCalls.at(-1)?.stateOverrides, websiteStateOverrides)
	})

	test('website eth_simulateV1 overriding ecrecover keeps the explicit code', async () => {
		const stateOverrides = { [ecRecoverAddress]: { code: new Uint8Array([0x00]) } }
		const request = createDappEthSimulateV1Request()
		const [block] = request.params[0].blockStateCalls
		if (block === undefined) throw new Error('missing website block')
		await ethSimulateV1FromInput(ethereum, undefined, toResolvedSimulationInput(createSignedMessageSimulationStateInput()), { ...request, params: [{ ...request.params[0], blockStateCalls: [{ ...block, stateOverrides }] }, 'latest'] })
		assert.deepEqual(requestHandler.ethSimulateV1Requests.at(-1)?.params[0].blockStateCalls.at(-1)?.stateOverrides, stateOverrides)
	})

	test('getSimulatedCode adds only its code-reader override on top of a signed message', async () => {
		const simulationState = await createSimulationState(ethereum, undefined, createSignedMessageSimulationStateInput())
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		await getSimulatedCode(ethereum, undefined, toResolvedSimulationState(simulationState), 0x1234n)

		const lastBlockOverrides = requestHandler.ethSimulateV1Requests.at(-1)?.params[0].blockStateCalls.at(-1)?.stateOverrides
		// The shared code probe also resets its mock sender nonce. Neither override installs simulated signatures.
		assert.deepEqual(lastBlockOverrides, {
			[addressString(0x1ce438391307f908756fefe0fe220c0f0d51508an)]: { code: getCodeByteCode() },
			[addressString(MOCK_ADDRESS)]: { nonce: 0n },
		})
	})

	test('eth_getStorageAt of the ecrecover relocation address does not add the signed-message override', async () => {
		const storageValue = await getSimulatedStorageAtFromInput(ethereum, undefined, toResolvedSimulationInput(createSignedMessageSimulationStateInput()), 0x123456n, 0n)

		assert.equal(storageValue, 0n)
		const lastBlockOverrides = requestHandler.ethSimulateV1Requests.at(-1)?.params[0].blockStateCalls.at(-1)?.stateOverrides
		assert.deepEqual(Object.keys(lastBlockOverrides ?? {}), [ecRecoverRelocationAddress])
	})
})
