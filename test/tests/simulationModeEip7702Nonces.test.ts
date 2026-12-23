import { beforeEach, describe, spyOn, test } from 'bun:test'
import * as assert from 'node:assert'
import { authorization as eip7702Authorization } from 'micro-eth-signer'
import { getAccountNonceAfterTransactions } from '../../app/ts/simulation/accountNonce.js'
import { createSimulationState, getSimulatedTransactionCount, getSimulatedTransactionCountFromInput, mockSignTransaction } from '../../app/ts/simulation/services/SimulationModeEthereumClientService.js'
import { toResolvedSimulationInput, toResolvedSimulationState } from '../../app/ts/types/visualizer-types.js'
import { addressString, bigintToUint8Array, dataStringWith0xStart } from '../../app/ts/utils/bigint.js'
import { type Eip7702Authorization, getDelegateFromCode, getNodeRecoveredEip7702Authority, normalizeEip7702AuthorizationList, SECP256K1_HALF_ORDER } from '../../app/ts/utils/eip7702Authorization.js'
import { getEip7702AuthorizationSigningHash } from '../../app/ts/utils/ethereum.js'
import { isAbiDataDecodeError } from '../../app/ts/utils/ethereumPrimitives.js'
import { createSimulationModeTestContext, example7702Transaction, exampleTransaction, rpcNetwork, signTestAuthorization, testAuthority } from './simulationModeEthereumClientServiceTestHelpers.js'

const { requestHandler, ethereum, reset } = createSimulationModeTestContext()
beforeEach(reset)

describe('EIP-7702 authorization nonce accounting', () => {
	const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
	const authority = testAuthority
	const sponsor = exampleTransaction.from
	const delegate = 0x00000000000000000000000000000000000d1e9an
	const signAuthorization = (chainId: bigint, nonce: bigint) => signTestAuthorization(chainId, nonce, delegate)
	const withHighS = (authorization: ReturnType<typeof signAuthorization>) => ({ ...authorization, s: SECP256K1_ORDER - authorization.s, yParity: authorization.yParity === 'even' ? 'odd' as const : 'even' as const })
	type StackedAuthorization = Parameters<typeof mockSignTransaction>[0] extends infer Transaction ? Transaction extends { readonly authorizationList: readonly (infer Authorization)[] } ? Authorization : never : never
	// Authorizations as they reach the stack: website ones normalized (their authority recovered), or as given, like an imported stack's that keep metadata next to their signature.
	const authorizationTransaction = async (from: bigint, nonce: bigint, authorizations: readonly ReturnType<typeof signAuthorization>[], transactionIdentifier: bigint) => stackedTransaction(from, nonce, await normalizeEip7702AuthorizationList(authorizations), transactionIdentifier)
	const stackedTransaction = (from: bigint, nonce: bigint, authorizationList: readonly StackedAuthorization[], transactionIdentifier: bigint) => ({
		signedTransaction: mockSignTransaction({ ...example7702Transaction, chainId: rpcNetwork.chainId, from, nonce, authorizationList }),
		website: { websiteOrigin: 'test', icon: undefined, title: undefined },
		created: new Date(),
		originalRequestParameters: { method: 'eth_sendTransaction', params: [{ type: '7702', authorizationList: [] }]},
		transactionIdentifier,
	} as const)
	// One transaction per block, as the mocked eth_simulateV1 reply has one call per block.
	const stackOf = (transactions: readonly Awaited<ReturnType<typeof authorizationTransaction>>[]) => transactions.map((transaction) => ({
		stateOverrides: {},
		transactions: [transaction],
		signedMessages: [],
		blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 12n, deltaUnit: 'Seconds' } as const,
		simulateWithZeroBaseFee: false,
	}))
	const authorityNonceAfter = async (transactions: readonly Awaited<ReturnType<typeof authorizationTransaction>>[]) => {
		const simulationStateInput = stackOf(transactions)
		const simulationState = await createSimulationState(ethereum, undefined, simulationStateInput)
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		const fromState = await getSimulatedTransactionCount(ethereum, undefined, toResolvedSimulationState(simulationState), authority)
		const fromInput = await getSimulatedTransactionCountFromInput(ethereum, undefined, toResolvedSimulationInput(simulationStateInput), authority)
		assert.equal(fromInput, fromState)
		return fromState
	}

	test('nonce queries prepare once across multiple authorizing transactions and reuse an input context', async () => {
		const input = stackOf(await Promise.all([0n, 1n, 2n].map(nonce => authorizationTransaction(sponsor, nonce, [signAuthorization(rpcNetwork.chainId, nonce)], 320n + nonce))))
		const state = await createSimulationState(ethereum, undefined, input)
		const prepare = spyOn(ethereum, 'prepareEthSimulateV1Input')
		try {
			assert.equal(await getSimulatedTransactionCount(ethereum, undefined, toResolvedSimulationState(state), authority), 3n)
			assert.equal(prepare.mock.calls.length, 1)
			assert.equal(await getSimulatedTransactionCountFromInput(ethereum, undefined, toResolvedSimulationInput(input), authority), 3n)
			assert.equal(prepare.mock.calls.length, 2)
		} finally { prepare.mockRestore() }
	})

	test('oversized authorization quantities in stored simulation state do not break nonce accounting', async () => {
		const signed = signAuthorization(rpcNetwork.chainId, 0n)
		const valid = await authorizationTransaction(sponsor, 0n, [signed], 299n)
		if (valid.signedTransaction.type !== '7702') throw new Error('Expected an authorization transaction')
		const state = await createSimulationState(ethereum, undefined, stackOf([valid]))
		if (state.success === false) throw new Error('simulation unexpectedly failed')
		for (const authorization of [{ ...signed, chainId: 2n ** 256n }, { ...signed, nonce: 2n ** 256n }]) {
			const imported = { ...valid, signedTransaction: { ...valid.signedTransaction, authorizationList: [authorization] } }
			assert.equal(await getSimulatedTransactionCount(ethereum, undefined, toResolvedSimulationState({ ...state, simulationStateInput: stackOf([imported]) }), authority), 0n)
		}
	})

	test('a valid sponsored authorization raises its authority nonce', async () => {
		assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [signAuthorization(rpcNetwork.chainId, 0n)], 200n)]), 1n)
		assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [signAuthorization(0n, 0n)], 201n)]), 1n)
	})

	test('an authorization with a nonce other than the authority nonce raises nothing', async () => {
		assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [signAuthorization(rpcNetwork.chainId, 3n)], 202n)]), 0n)
	})

	test('an authorization for another chain raises nothing', async () => {
		assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [signAuthorization(1n, 0n)], 203n)]), 0n)
	})

	test('a high-s authorization raises nothing even though its authority recovers', async () => {
		const highS = withHighS(signAuthorization(rpcNetwork.chainId, 0n))
		const [recovered] = await normalizeEip7702AuthorizationList([highS])
		assert.equal(recovered?.authority, authority)
		assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [highS], 204n)]), 0n)
	})

	test('an authorization reusing a nonce an earlier one consumed raises nothing', async () => {
		const authorization = signAuthorization(rpcNetwork.chainId, 0n)
		assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [authorization, authorization], 205n)]), 1n)
		assert.equal(await authorityNonceAfter([
			await authorizationTransaction(sponsor, 0n, [authorization], 206n),
			await authorizationTransaction(sponsor, 1n, [authorization], 207n),
		]), 1n)
		assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [authorization, signAuthorization(rpcNetwork.chainId, 1n)], 208n)]), 2n)
	})

	test('a self-sponsored authorization needs the nonce after the sender raised it', async () => {
		assert.equal(await authorityNonceAfter([await authorizationTransaction(authority, 0n, [signAuthorization(rpcNetwork.chainId, 0n)], 209n)]), 1n)
		assert.equal(await authorityNonceAfter([await authorizationTransaction(authority, 0n, [signAuthorization(rpcNetwork.chainId, 1n)], 210n)]), 2n)
	})

	test('an authority with contract code accepts no authorization, one with a delegation designator does', async () => {
		try {
			requestHandler.codeByAddress.set(authority, '0x6080604052')
			assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [signAuthorization(rpcNetwork.chainId, 0n)], 211n)]), 0n)
			requestHandler.codeByAddress.set(authority, `0xef0100${ addressString(delegate).slice(2) }`)
			assert.equal(await authorityNonceAfter([await authorizationTransaction(sponsor, 0n, [signAuthorization(rpcNetwork.chainId, 0n)], 212n)]), 1n)
		} finally {
			requestHandler.codeByAddress.delete(authority)
		}
	})

	test('authorization eligibility sees code overrides at each transaction prefix', async () => {
		const transactions = [await authorizationTransaction(sponsor, 0n, [signAuthorization(rpcNetwork.chainId, 0n)], 310n), await authorizationTransaction(sponsor, 1n, [signAuthorization(rpcNetwork.chainId, 0n)], 311n)]
		const input = stackOf(transactions).map((block, index) => ({ ...block, stateOverrides: { [addressString(authority)]: { code: index === 0 ? new Uint8Array([0x60, 0x00]) : new Uint8Array() } } }))
		const state = await createSimulationState(ethereum, undefined, input)
		if (!state.success) throw new Error('Simulation failed')
		const queries: readonly { tag: bigint | 'latest' | 'pending', expected: bigint }[] = [{ tag: state.blockNumber + 1n, expected: 0n }, { tag: 'latest', expected: 1n }, { tag: 'pending', expected: 1n }]
		for (const { tag, expected } of queries) {
			assert.equal(await getSimulatedTransactionCount(ethereum, undefined, toResolvedSimulationState(state), authority, tag), expected)
			assert.equal(await getSimulatedTransactionCountFromInput(ethereum, undefined, toResolvedSimulationInput(input), authority, tag), expected)
		}
	})

	test('nonce accounting propagates malformed prefix code views', async () => {
		const input = stackOf([await authorizationTransaction(sponsor, 0n, [signAuthorization(rpcNetwork.chainId, 0n)], 314n)])
		const state = await createSimulationState(ethereum, undefined, input)
		if (!state.success) throw new Error('Simulation failed')
		requestHandler.malformedGetCodeReturn = true
		try {
			for (const read of [() => getSimulatedTransactionCount(ethereum, undefined, toResolvedSimulationState(state), authority), () => getSimulatedTransactionCountFromInput(ethereum, undefined, toResolvedSimulationInput(input), authority)]) await assert.rejects(read, isAbiDataDecodeError)
		} finally { requestHandler.malformedGetCodeReturn = false }
	})

	for (const before of [true, false]) test(`code changes ${ before ? 'before' : 'during' } the authorization transaction affect only later eligibility`, async () => {
		const marker = new Uint8Array([0x60, 0x01])
		const base = await authorizationTransaction(sponsor, 0n, !before ? [signAuthorization(rpcNetwork.chainId, 0n)] : [], 312n)
		const changing = { ...base, signedTransaction: mockSignTransaction({ ...example7702Transaction, chainId: rpcNetwork.chainId, from: sponsor, nonce: 0n, authorizationList: base.signedTransaction.type === '7702' ? base.signedTransaction.authorizationList : [], input: marker }) }
		requestHandler.codeChangesByInput.set(dataStringWith0xStart(marker), { address: authority, code: '0x6000' })
		try {
			const transactions = before ? [changing, await authorizationTransaction(sponsor, 1n, [signAuthorization(rpcNetwork.chainId, 0n)], 313n)] : [changing]
			assert.equal(await authorityNonceAfter(transactions), before ? 0n : 1n)
			if (before) {
				const [first] = stackOf(transactions)
				if (first === undefined) throw new Error('Missing prefix block')
				assert.equal(await getSimulatedTransactionCountFromInput(ethereum, undefined, toResolvedSimulationInput([{ ...first, transactions }]), authority), 0n)
			}
		} finally { requestHandler.codeChangesByInput.clear() }
	})

	test('a mock-signed authorization (r = s = 0) whose metadata names the account raises nothing', async () => {
		const mockSigned = stackedTransaction(sponsor, 0n, [{ chainId: rpcNetwork.chainId, address: delegate, nonce: 0n, authority }], 213n)
		const [authorization] = mockSigned.signedTransaction.type === '7702' ? mockSigned.signedTransaction.authorizationList : []
		assert.deepEqual([authorization?.r, authorization?.s, authorization?.authority], [0n, 0n, authority])
		assert.equal(await authorityNonceAfter([mockSigned]), 0n)
	})

	test('an imported authorization counts for the account its signature recovers, not the one its metadata names', async () => {
		const otherSigner = signTestAuthorization(rpcNetwork.chainId, 0n, delegate, '0x000000000000000000000000000000000000000000000000000000000000cafe')
		const otherSignerAddress = getNodeRecoveredEip7702Authority(otherSigner)
		if (otherSignerAddress === undefined || otherSignerAddress === authority) throw new Error('expected a second signer')
		const imported = stackedTransaction(sponsor, 0n, [{ ...otherSigner, authority }], 214n)
		assert.equal(await authorityNonceAfter([imported]), 0n)
		const simulationState = await createSimulationState(ethereum, undefined, stackOf([imported]))
		if (simulationState.success === false) throw new Error('simulation unexpectedly failed')
		assert.equal(await getSimulatedTransactionCount(ethereum, undefined, toResolvedSimulationState(simulationState), otherSignerAddress), 1n)
	})
})

describe('EIP-7702 nonce fold', () => {
	const nonceAfter = (authorization: Eip7702Authorization, initialNonce = 0n, getCode: (address: bigint) => Promise<Uint8Array | undefined> = async () => new Uint8Array()) => getAccountNonceAfterTransactions({ address: testAuthority, chainId: rpcNetwork.chainId, initialNonce, transactions: [{ sender: undefined, authorizationList: [authorization] }], getCode })
	const delegate = 0x00000000000000000000000000000000000d1e9an

	test('the nonce must be below 2**64 - 1', async () => {
		assert.equal(await nonceAfter(signTestAuthorization(rpcNetwork.chainId, 2n ** 64n - 2n, delegate), 2n ** 64n - 2n), 2n ** 64n - 1n)
		assert.equal(await nonceAfter(signTestAuthorization(rpcNetwork.chainId, 2n ** 64n - 1n, delegate), 2n ** 64n - 1n), 2n ** 64n - 1n)
	})

	test('the chain ID must be 0 or this chain', async () => {
		assert.equal(await nonceAfter(signTestAuthorization(0n, 0n, delegate)), 1n)
		assert.equal(await nonceAfter(signTestAuthorization(rpcNetwork.chainId, 0n, delegate)), 1n)
		assert.equal(await nonceAfter(signTestAuthorization(rpcNetwork.chainId + 1n, 0n, delegate)), 0n)
	})

	test('s may be at most secp256k1n/2, and r and s must be nonzero', async () => {
		// r = 1 is the x coordinate of a curve point, so these signatures recover some authority.
		const authorization = { chainId: rpcNetwork.chainId, address: delegate, nonce: 0n, r: 1n, yParity: 'even' as const }
		assert.notEqual(await getNodeRecoveredEip7702Authority({ ...authorization, s: SECP256K1_HALF_ORDER }), undefined)
		assert.equal(await getNodeRecoveredEip7702Authority({ ...authorization, s: SECP256K1_HALF_ORDER + 1n }), undefined)
		assert.equal(getNodeRecoveredEip7702Authority({ ...authorization, s: 0n }), undefined)
		assert.equal(getNodeRecoveredEip7702Authority({ ...authorization, r: 0n, s: 1n }), undefined)
		assert.equal(getNodeRecoveredEip7702Authority({ chainId: rpcNetwork.chainId, address: delegate, nonce: 0n, authority: testAuthority }), undefined)
	})

	test('node recovery agrees with signed authorization recovery for both parities and zero-valued fields', () => {
		const parities = new Set<string>()
		for (const chainId of [0n, rpcNetwork.chainId]) {
			for (let nonce = 0n; nonce < 16n; nonce++) {
				const signed = signTestAuthorization(chainId, nonce, 0n)
				parities.add(signed.yParity)
				assert.equal(getNodeRecoveredEip7702Authority(signed), testAuthority)
			}
		}
		assert.equal(parities.size, 2)
	})

	test('the shared authorization hash matches the signing library at quantity boundaries', () => {
		for (const chainId of [0n, rpcNetwork.chainId, 2n ** 256n - 1n]) {
			for (const nonce of [0n, 2n ** 64n - 2n]) {
				assert.equal(getEip7702AuthorizationSigningHash({ chainId, address: delegate, nonce }), dataStringWith0xStart(eip7702Authorization._getHash({ chainId, address: addressString(delegate), nonce })))
			}
		}
	})

	test('out-of-range imported authorization quantities are skipped before encoding', () => {
		const signed = signTestAuthorization(rpcNetwork.chainId, 0n, delegate)
		for (const chainId of [-1n, 2n ** 256n]) assert.equal(getNodeRecoveredEip7702Authority({ ...signed, chainId }), undefined)
		for (const nonce of [-1n, 2n ** 64n - 1n, 2n ** 256n]) assert.equal(getNodeRecoveredEip7702Authority({ ...signed, nonce }), undefined)
		for (const address of [-1n, 2n ** 160n]) assert.equal(getNodeRecoveredEip7702Authority({ ...signed, address }), undefined)
	})

	test('an in-range signature no public key recovers from is skipped, not thrown', () => {
		const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
		const request = { chainId: rpcNetwork.chainId, address: addressString(delegate), nonce: 0n }
		const toAuthorization = (r: bigint, s: bigint, yParity: 0 | 1) => ({ chainId: rpcNetwork.chainId, address: delegate, nonce: 0n, r, s, yParity: yParity === 0 ? 'even' as const : 'odd' as const })
		// r = 5 is no curve point's x coordinate.
		assert.throws(() => eip7702Authorization.getAuthority({ ...request, r: 5n, s: 7n, yParity: 0 }))
		assert.equal(getNodeRecoveredEip7702Authority(toAuthorization(5n, 7n, 0)), undefined)
		// With R = G and s = e, recovery gives r^-1(eG - eG), the point at infinity. Flip parity for its low-s equivalent.
		const messageHash = BigInt(dataStringWith0xStart(eip7702Authorization._getHash(request))) % SECP256K1_ORDER
		const generatorX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n
		const s = messageHash <= SECP256K1_HALF_ORDER ? messageHash : SECP256K1_ORDER - messageHash
		const lowSParity: 0 | 1 = messageHash <= SECP256K1_HALF_ORDER ? 0 : 1
		assert.throws(() => eip7702Authorization.getAuthority({ ...request, r: generatorX, s, yParity: lowSParity }))
		assert.equal(getNodeRecoveredEip7702Authority(toAuthorization(generatorX, s, lowSParity)), undefined)
	})

	test('only empty code or an exact delegation designator permits an authorization', async () => {
		const authorization = signTestAuthorization(rpcNetwork.chainId, 0n, delegate)
		const designator = new Uint8Array([0xef, 0x01, 0x00, ...bigintToUint8Array(delegate, 20)])
		assert.equal(getDelegateFromCode(designator), delegate)
		for (const code of [new Uint8Array(), designator]) {
			assert.equal(await nonceAfter(authorization, 0n, async () => code), 1n)
		}
		for (const code of [new Uint8Array([0x60, 0x00]), designator.slice(0, 22), new Uint8Array([...designator, 0]), new Uint8Array([0xee, ...designator.slice(1)])]) {
			assert.equal(getDelegateFromCode(code), undefined)
			assert.equal(await nonceAfter(authorization, 0n, async () => code), 0n)
		}
	})

	test('invalid authorizations never request authority state', async () => {
		const authorization = signTestAuthorization(rpcNetwork.chainId, 0n, delegate)
		const unexpectedRead = async () => { throw new Error('Unexpected authority state read') }
		assert.equal(await nonceAfter({ ...authorization, chainId: rpcNetwork.chainId + 1n }, 0n, unexpectedRead), 0n)
		assert.equal(await nonceAfter({ ...authorization, s: 0n }, 0n, unexpectedRead), 0n)
		assert.equal(await nonceAfter({ ...authorization, nonce: 2n ** 256n }, 0n, unexpectedRead), 0n)
		assert.equal(await getAccountNonceAfterTransactions({ address: testAuthority + 1n, chainId: rpcNetwork.chainId, initialNonce: 0n, transactions: [{ sender: undefined, authorizationList: [authorization] }], getCode: unexpectedRead }), 0n)
	})

	test('owns nonce advancement across senders, repeated tuples and transactions with one code read per transaction', async () => {
		let reads = 0
		const signed = (nonce: bigint) => signTestAuthorization(rpcNetwork.chainId, nonce, delegate)
		assert.equal(await getAccountNonceAfterTransactions({
			address: testAuthority, chainId: rpcNetwork.chainId, initialNonce: 0n,
			transactions: [
				{ sender: testAuthority, authorizationList: [signed(1n), signed(1n), signed(2n)] },
				{ sender: undefined, authorizationList: [signed(3n)] },
				{ sender: testAuthority, authorizationList: [signed(5n)] },
			],
			getCode: async address => { assert.equal(address, testAuthority); reads++; return new Uint8Array() },
		}), 6n)
		assert.equal(reads, 3)
		const failure = new Error('Authority code unavailable')
		await assert.rejects(nonceAfter(signed(0n), 0n, async () => { throw failure }), error => error === failure)
	})

	test('the authority must accept authorizations and have the authorization nonce', async () => {
		const authorization = signTestAuthorization(rpcNetwork.chainId, 0n, delegate)
		assert.equal(await nonceAfter(authorization, 0n, async () => new Uint8Array([0x60, 0x00])), 0n)
		assert.equal(await nonceAfter(authorization, 0n, async () => undefined), 0n)
		assert.equal(await nonceAfter(authorization, 1n), 1n)
	})
})
