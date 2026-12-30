import type { ProtectorContext } from '../../app/ts/simulation/protectorTypes.js'
import type { AddressBookEntry } from '../../app/ts/types/addressBookTypes.js'
import type { EthereumAddress, EthereumUnsignedTransaction } from '../../app/ts/types/wire-types.js'
import { stringToUint8Array } from '../../app/ts/utils/bigint.js'

export const NANOETH = 10n ** 9n
export const MAINNET_CHAIN_ID = 1n

export const SENDER_ADDRESS = 0x1111111111111111111111111111111111111111n
export const TOKEN_ADDRESS = 0x2222222222222222222222222222222222222222n
export const EOA_ADDRESS = 0x3333333333333333333333333333333333333333n
export const CONTRACT_ADDRESS = 0x4444444444444444444444444444444444444444n
export const UNVERIFIED_ADDRESS = 0x5555555555555555555555555555555555555555n
export const SAFE_ADDRESS = 0x6666666666666666666666666666666666666666n

type CodeState = Awaited<ReturnType<ProtectorContext['chainReads']['readCode']>>

const codeByAddress: ReadonlyMap<EthereumAddress, CodeState> = new Map([
	[EOA_ADDRESS, 'absent'],
	[CONTRACT_ADDRESS, 'present'],
	[UNVERIFIED_ADDRESS, 'unverified'],
	[SAFE_ADDRESS, 'present'],
])

const addressBookEntries: readonly AddressBookEntry[] = [
	{ type: 'contract', name: 'Known contract', address: CONTRACT_ADDRESS, entrySource: 'OnChain' },
	{ type: 'contact', name: 'Unverified recipient', address: UNVERIFIED_ADDRESS, entrySource: 'OnChain', chainId: MAINNET_CHAIN_ID },
	{ type: 'safe', name: 'Treasury Safe', address: SAFE_ADDRESS, entrySource: 'User', chainId: MAINNET_CHAIN_ID, useAsActiveAddress: false },
]

// Answers code reads and identification for the addresses above and records which addresses had their code read. Any other lookup throws, so a test fails when a protector makes an unexpected one.
export const createProtectorLookups = () => {
	const codeReadAddresses: EthereumAddress[] = []
	const lookups: Pick<ProtectorContext, 'chainReads' | 'identify'> = {
		chainReads: {
			readCode: async (address) => {
				codeReadAddresses.push(address)
				const code = codeByAddress.get(address)
				if (code === undefined) throw new Error(`Unexpected code read for address ${ address }`)
				return code
			},
			readGasPrice: async () => { throw new Error('Unexpected gas price read') },
		},
		identify: async (address) => {
			const entry = addressBookEntries.find((candidate) => candidate.address === address)
			if (entry === undefined) throw new Error(`Unexpected identification of address ${ address }`)
			return entry
		},
	}
	return { lookups, codeReadAddresses }
}

export const createTransaction = ({ to = TOKEN_ADDRESS, input = '0x', value = 0n }: {
	readonly to?: EthereumAddress | null
	readonly input?: `0x${ string }`
	readonly value?: bigint
} = {}): EthereumUnsignedTransaction => ({
	type: '1559',
	from: SENDER_ADDRESS,
	nonce: 0n,
	maxFeePerGas: 100n * NANOETH,
	maxPriorityFeePerGas: NANOETH,
	gas: 100_000n,
	to,
	value,
	input: stringToUint8Array(input),
	chainId: MAINNET_CHAIN_ID,
})
