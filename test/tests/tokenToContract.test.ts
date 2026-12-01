import * as assert from 'assert'
import { describe, test } from 'bun:test'
import { tokenToContract } from '../../app/ts/simulation/protectors/tokenToContract.js'
import type { ProtectorChainReads } from '../../app/ts/simulation/protectorTypes.js'
import type { AddressBookEntry } from '../../app/ts/types/addressBookTypes.js'
import type { EthereumUnsignedTransaction } from '../../app/ts/types/wire-types.js'
import { encodeFunctionCall } from '../../app/ts/utils/abiRuntime.js'
import { addressString, stringToUint8Array } from '../../app/ts/utils/bigint.js'

const erc20TransferAbi = [{
	type: 'function',
	name: 'transfer',
	stateMutability: 'nonpayable',
	inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }],
	outputs: [{ name: 'success', type: 'bool' }],
}] as const

const tokenAddress = 0x7777777777777777777777777777777777777777n

const savedSafe: AddressBookEntry = {
	type: 'safe',
	name: 'Treasury Safe',
	address: 0x8888888888888888888888888888888888888888n,
	chainId: 1n,
	entrySource: 'User',
	useAsActiveAddress: false,
}

const unknownContract: AddressBookEntry = {
	type: 'contract',
	name: 'Unknown contract',
	address: 0x9999999999999999999999999999999999999999n,
	entrySource: 'OnChain',
}

const entriesByAddress = new Map([savedSafe, unknownContract].map((entry) => [entry.address, entry]))

const identify = async (address: bigint) => {
	const entry = entriesByAddress.get(address)
	if (entry === undefined) throw new Error(`Missing test address ${ address }`)
	return entry
}

const contractCodeReads: ProtectorChainReads = {
	readCode: async () => 'present',
	readGasPrice: async () => { throw new Error('Unexpected gas price read') },
}

const createTokenTransfer = (recipient: bigint): EthereumUnsignedTransaction => ({
	type: '1559',
	from: 0x1111111111111111111111111111111111111111n,
	nonce: 1n,
	maxFeePerGas: 1n,
	maxPriorityFeePerGas: 1n,
	gas: 100_000n,
	to: tokenAddress,
	value: 0n,
	input: stringToUint8Array(encodeFunctionCall(erc20TransferAbi, 'transfer', [addressString(recipient), 1n])),
	chainId: 1n,
})

describe('tokenToContract', () => {
	test('warns when tokens are sent to an unknown contract', async () => {
		const warning = await tokenToContract(createTokenTransfer(unknownContract.address), { chainReads: contractCodeReads, identify })
		assert.equal(warning, 'Attempt to send tokens directly to a contract (Unknown contract)')
	})

	test('does not warn when tokens are sent to a Safe saved in the address book', async () => {
		const warning = await tokenToContract(createTokenTransfer(savedSafe.address), { chainReads: contractCodeReads, identify })
		assert.equal(warning, undefined)
	})
})
