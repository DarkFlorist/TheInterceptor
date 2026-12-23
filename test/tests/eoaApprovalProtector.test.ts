import { describe, test } from 'bun:test'
import * as assert from 'node:assert'
import { eoaApproval } from '../../app/ts/simulation/protectors/eoaApproval.js'
import { Erc20ABI, Erc721ABI } from '../../app/ts/utils/abi.js'
import { encodeFunctionCall } from '../../app/ts/utils/abiRuntime.js'
import { addressString } from '../../app/ts/utils/bigint.js'
import { CONTRACT_ADDRESS, createProtectorLookups, createTransaction, EOA_ADDRESS, UNVERIFIED_ADDRESS } from './protectorTestHarness.js'

const runEoaApproval = async (input: `0x${ string }`) => {
	const { lookups, codeReadAddresses } = createProtectorLookups()
	const result = await eoaApproval(createTransaction({ input }), lookups)
	return { result, codeReadAddresses }
}

const approveCalldata = (spender: bigint, amount: bigint) => encodeFunctionCall(Erc20ABI, 'approve', [addressString(spender), amount])
const setApprovalForAllCalldata = (operator: bigint, approved: boolean) => encodeFunctionCall(Erc721ABI, 'setApprovalForAll', [addressString(operator), approved])

describe('eoaApproval protector', () => {
	test('warns when approving a token allowance for an address without code', async () => {
		const { result } = await runEoaApproval(approveCalldata(EOA_ADDRESS, 100n))

		assert.match(result ?? '', /approve Externally Owned Account/)
	})

	test('does not warn when approving a token allowance for a contract', async () => {
		const { result, codeReadAddresses } = await runEoaApproval(approveCalldata(CONTRACT_ADDRESS, 100n))

		assert.equal(result, undefined)
		assert.deepEqual(codeReadAddresses, [CONTRACT_ADDRESS])
	})

	test('allows resetting an allowance to zero without looking up code', async () => {
		const { result, codeReadAddresses } = await runEoaApproval(approveCalldata(EOA_ADDRESS, 0n))

		assert.equal(result, undefined)
		assert.deepEqual(codeReadAddresses, [])
	})

	test('warns when granting an address without code approval for all tokens', async () => {
		const { result } = await runEoaApproval(setApprovalForAllCalldata(EOA_ADDRESS, true))

		assert.equal(result, 'This transaction attempts to approve an Externally Owned Account.')
	})

	test('does not warn when granting a contract approval for all tokens', async () => {
		const { result } = await runEoaApproval(setApprovalForAllCalldata(CONTRACT_ADDRESS, true))

		assert.equal(result, undefined)
	})

	test('allows revoking approval for all tokens without looking up code', async () => {
		const { result, codeReadAddresses } = await runEoaApproval(setApprovalForAllCalldata(EOA_ADDRESS, false))

		assert.equal(result, undefined)
		assert.deepEqual(codeReadAddresses, [])
	})

	test('ignores token calls that are not approvals', async () => {
		const { result, codeReadAddresses } = await runEoaApproval(encodeFunctionCall(Erc20ABI, 'transfer', [addressString(EOA_ADDRESS), 100n]))

		assert.equal(result, undefined)
		assert.deepEqual(codeReadAddresses, [])
	})

	test('reports when it cannot verify whether the spender has code', async () => {
		const { result } = await runEoaApproval(approveCalldata(UNVERIFIED_ADDRESS, 100n))

		assert.equal(result, `Failed to verify whether address ${ UNVERIFIED_ADDRESS }(Unverified recipient) contains code or not.`)
	})
})
