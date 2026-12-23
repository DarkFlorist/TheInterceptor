import type { IdentifyAddress } from '../types/metadataLookups.js'
import type { EthereumAddress, EthereumUnsignedTransaction } from '../types/wire-types.js'
import { parseTransaction } from '../utils/calldata.js'
import type { AddressBookEntry } from '../types/addressBookTypes.js'
import type { EnrichedEthereumEvents, TokenVisualizerResult } from '../types/EnrichedEthereumData.js'
import { analyzeProxyTokenTransfer } from './proxyTokenTransfer.js'
import { addressString } from '../utils/bigint.js'

const getTokenTransferAmount = (tokenResult: TokenVisualizerResult) => tokenResult.isApproval || tokenResult.type === 'ERC721' ? 1n : tokenResult.amount

const getTokenId = (tokenResult: TokenVisualizerResult) => 'tokenId' in tokenResult ? tokenResult.tokenId : undefined

// Unrecognized contracts receive funds in ordinary contract use, so the address book advice covers only the destinations of plain transfers, while a lookalike check covers every address that receives funds.
export type FundsDestinations = {
	// The final recipients of a proxied token transfer, or else the recipient of a direct transfer or transferFrom call or plain ether send; none for other transactions.
	readonly transferDestinations: readonly AddressBookEntry[]
	// Every address that receives ether or tokens, except the sender, whose own address cannot be a wrongly copied one.
	readonly recipientsOtherThanSender: readonly AddressBookEntry[]
}

const identifyDirectTransferDestinations = async (transaction: EthereumUnsignedTransaction, identify: IdentifyAddress): Promise<readonly AddressBookEntry[]> => {
	const transferInfo = parseTransaction(transaction)
	if (transferInfo === undefined) {
		if (transaction.input.length === 0 && transaction.value > 0n && transaction.to !== null) return [await identify(transaction.to)]
		return []
	}
	if (transferInfo.name !== 'transfer' && transferInfo.name !== 'transferFrom') return []
	return [await identify(transferInfo.arguments.to)]
}

export async function getFundsDestinations(transaction: EthereumUnsignedTransaction, events: EnrichedEthereumEvents, identify: IdentifyAddress): Promise<FundsDestinations> {
	const tokenResults = events
		.filter((event) => event.type === 'TokenEvent')
		.map((event) => event.logInformation)
	const addresses = Array.from(new Set(tokenResults.flatMap((tokenResult) => [tokenResult.from, tokenResult.to])))
	const entries = await Promise.all(addresses.map(async (address) => [addressString(address), await identify(address)] as const))
	const entriesByAddress = new Map(entries)
	const getIdentifiedEntry = (address: EthereumAddress) => {
		const entry = entriesByAddress.get(addressString(address))
		if (entry === undefined) throw new Error('missing token transfer address metadata')
		return entry
	}
	const proxyTransfer = analyzeProxyTokenTransfer({
		transactionFrom: transaction.from,
		transactionHasDestination: transaction.to !== null,
		hasEnsEvents: events.some((event) => event.type === 'ENS'),
		tokenTransfers: tokenResults.map((tokenResult) => ({
			source: tokenResult,
			from: getIdentifiedEntry(tokenResult.from),
			to: getIdentifiedEntry(tokenResult.to),
			tokenAddress: tokenResult.tokenAddress,
			tokenId: getTokenId(tokenResult),
			amount: getTokenTransferAmount(tokenResult),
			isApproval: tokenResult.isApproval,
		})),
	})
	const transferDestinations = proxyTransfer === undefined ? await identifyDirectTransferDestinations(transaction, identify) : proxyTransfer.transferredTo.map((destination) => destination.entry)
	const tokenRecipients = tokenResults
		.filter((tokenResult) => !tokenResult.isApproval && getTokenTransferAmount(tokenResult) > 0n)
		.map((tokenResult) => getIdentifiedEntry(tokenResult.to))
	// A call that fails to simulate has no events, so the ether it attaches is read from the transaction itself.
	const etherRecipients = transaction.value > 0n && transaction.to !== null ? [await identify(transaction.to)] : []
	const recipientByAddress = new Map([...transferDestinations, ...tokenRecipients, ...etherRecipients].map((recipient) => [recipient.address, recipient]))
	const recipientsOtherThanSender = Array.from(recipientByAddress.values()).filter((recipient) => recipient.address !== transaction.from)
	return { transferDestinations, recipientsOtherThanSender }
}
