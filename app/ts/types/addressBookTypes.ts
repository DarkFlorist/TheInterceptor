import * as funtypes from 'funtypes'
import { EthereumAddress, EthereumQuantity, EthereumQuantityUint8, LiteralConverterParserFactory } from './wire-types.js'
import { assertNever } from '../utils/typescript.js'

export type ChainIdWithUniversal = funtypes.Static<typeof ChainIdWithUniversal>
export const ChainIdWithUniversal = funtypes.Union(EthereumQuantity, funtypes.Literal('AllChains'))

export const doAddressBookChainIdsMatch = (left: ChainIdWithUniversal | undefined, right: ChainIdWithUniversal | undefined) => (left ?? 1n) === (right ?? 1n)

// A recognized entry was vetted: the user added it, or The Interceptor ships it (bundled DarkFloristMetadata or its own Interceptor definitions). OnChain entries are recorded automatically from on-chain lookups of any address the extension sees and FilledIn entries are placeholders, so neither says the address was vetted.
export function isRecognizedEntrySource(entrySource: EntrySource) {
	switch (entrySource) {
		case 'User':
		case 'DarkFloristMetadata':
		case 'Interceptor': return true
		case 'OnChain':
		case 'FilledIn': return false
		default: return assertNever(entrySource)
	}
}

export type EntrySource = funtypes.Static<typeof EntrySource>
export const EntrySource = funtypes.Union(
	funtypes.Literal('DarkFloristMetadata'),
	funtypes.Literal('User'),
	funtypes.Literal('Interceptor'),
	funtypes.Literal('OnChain'),
	funtypes.Literal('FilledIn'),
)

// Curated entries ship with The Interceptor instead of coming from the user, a website, a token contract or a placeholder, so the address book editor does not let users change them. The background assigns DarkFloristMetadata to entries from the bundled @darkflorist/address-metadata package and Interceptor to entries The Interceptor defines itself, such as the native token and the zero address, see background/metadataUtils.ts
export function isCuratedEntrySource(entrySource: EntrySource) {
	switch (entrySource) {
		case 'DarkFloristMetadata':
		case 'Interceptor': return true
		case 'User':
		case 'OnChain':
		case 'FilledIn': return false
		default: return assertNever(entrySource)
	}
}

export type DeclarativeNetRequestBlockMode = funtypes.Static<typeof DeclarativeNetRequestBlockMode>
export const DeclarativeNetRequestBlockMode = funtypes.Union(funtypes.Literal('block-all'), funtypes.Literal('disabled'))

const sharedAddressBookEntryOptionalFields = {
	logoUri: funtypes.String,
	abi: funtypes.String,
	useAsActiveAddress: funtypes.Boolean,
	askForAddressAccess: funtypes.Union(funtypes.Boolean, funtypes.Literal(undefined).withParser(LiteralConverterParserFactory(undefined, true))),
	declarativeNetRequestBlockMode: DeclarativeNetRequestBlockMode,
	chainId: ChainIdWithUniversal,
}

const protocolAddressBookEntryOptionalFields = {
	protocol: funtypes.String,
	...sharedAddressBookEntryOptionalFields,
}

const nftAddressBookEntryOptionalFields = {
	watchedTokenIds: funtypes.ReadonlyArray(EthereumQuantity),
	...protocolAddressBookEntryOptionalFields,
}

export type Erc20TokenEntry = funtypes.Static<typeof Erc20TokenEntry>
export const Erc20TokenEntry = funtypes.ReadonlyObject({
	type: funtypes.Literal('ERC20'),
	name: funtypes.String,
	address: EthereumAddress,
	symbol: funtypes.String,
	decimals: EthereumQuantityUint8,
	entrySource: EntrySource,
}).And(funtypes.Partial({
	...sharedAddressBookEntryOptionalFields,
}))

export type LegacyErc20TokenEntry = funtypes.Static<typeof LegacyErc20TokenEntry>
export const LegacyErc20TokenEntry = funtypes.ReadonlyObject({
	type: funtypes.Literal('ERC20'),
	name: funtypes.String,
	address: EthereumAddress,
	symbol: funtypes.String,
	decimals: EthereumQuantity,
	entrySource: EntrySource,
}).And(funtypes.Partial({
	...sharedAddressBookEntryOptionalFields,
}))

export type Erc721Entry = funtypes.Static<typeof Erc721Entry>
export const Erc721Entry = funtypes.ReadonlyObject({
	type: funtypes.Literal('ERC721'),
	name: funtypes.String,
	address: EthereumAddress,
	symbol: funtypes.String,
	entrySource: EntrySource,
}).And(funtypes.Partial({
	...nftAddressBookEntryOptionalFields,
}))

export type Erc1155Entry = funtypes.Static<typeof Erc1155Entry>
export const Erc1155Entry = funtypes.ReadonlyObject({
	type: funtypes.Literal('ERC1155'),
	name: funtypes.String,
	address: EthereumAddress,
	symbol: funtypes.String,
	decimals: funtypes.Undefined,
	entrySource: EntrySource,
}).And(funtypes.Partial({
	...nftAddressBookEntryOptionalFields,
}))

export type ContactEntry = funtypes.Static<typeof ContactEntry>
export const ContactEntry = funtypes.ReadonlyObject({
	type: funtypes.Literal('contact'),
	name: funtypes.String,
	address: EthereumAddress,
	entrySource: funtypes.Union(EntrySource, funtypes.Literal(undefined).withParser(LiteralConverterParserFactory(undefined, 'User' as const))),
}).And(funtypes.Partial({
	...sharedAddressBookEntryOptionalFields,
}))

export type ContactEntries = funtypes.Static<typeof ContactEntries>
export const ContactEntries = funtypes.ReadonlyArray(ContactEntry)

export type ContractEntry = funtypes.Static<typeof ContractEntry>
export const ContractEntry = funtypes.ReadonlyObject({
	type: funtypes.Literal('contract'),
	name: funtypes.String,
	address: EthereumAddress,
	entrySource: EntrySource,
}).And(funtypes.Partial({
	...protocolAddressBookEntryOptionalFields,
}))

export type GnosisSafeEntry = funtypes.Static<typeof GnosisSafeEntry>
export const GnosisSafeEntry = funtypes.ReadonlyObject({
	type: funtypes.Literal('safe'),
	name: funtypes.String,
	address: EthereumAddress,
	chainId: EthereumQuantity,
	entrySource: EntrySource,
	useAsActiveAddress: funtypes.Boolean,
}).And(funtypes.Partial({
	safeSimulationSignerAddress: EthereumAddress,
	safeSignerAddresses: funtypes.ReadonlyArray(EthereumAddress),
	safeVersion: funtypes.String,
	logoUri: funtypes.String,
	abi: funtypes.String,
	askForAddressAccess: funtypes.Union(funtypes.Boolean, funtypes.Literal(undefined).withParser(LiteralConverterParserFactory(undefined, true))),
	declarativeNetRequestBlockMode: DeclarativeNetRequestBlockMode,
}))

export type AddressBookEntryCategory = 'contact' | 'activeAddress' | 'ERC20' | 'ERC721' | 'contract' | 'ERC1155' | 'safe'

export type AddressBookEntry = ContactEntry | Erc20TokenEntry | Erc721Entry | Erc1155Entry | ContractEntry | GnosisSafeEntry
export const AddressBookEntry: funtypes.Runtype<AddressBookEntry> = funtypes.Union(
	ContactEntry,
	Erc20TokenEntry,
	Erc721Entry,
	Erc1155Entry,
	ContractEntry,
	GnosisSafeEntry,
)

export function getGnosisSafeSignerAddresses(entry: GnosisSafeEntry) {
	return Array.from(new Set([
		...(entry.safeSignerAddresses ?? []),
		...(entry.safeSimulationSignerAddress === undefined ? [] : [entry.safeSimulationSignerAddress]),
	]))
}

export type AddressBookEntries = readonly AddressBookEntry[]
export const AddressBookEntries: funtypes.Runtype<AddressBookEntries> = funtypes.ReadonlyArray(AddressBookEntry)

export type AddressBookEntryType = funtypes.Static<typeof AddressBookEntryType>
export const AddressBookEntryType = funtypes.Union(funtypes.Literal('contact'), funtypes.Literal('contract'), funtypes.Literal('ERC20'), funtypes.Literal('ERC1155'), funtypes.Literal('ERC721'), funtypes.Literal('safe'))

export type IncompleteAddressBookEntry = funtypes.Static<typeof IncompleteAddressBookEntry>
export const IncompleteAddressBookEntry = funtypes.ReadonlyObject({
	addingAddress: funtypes.Boolean, // if false, we are editing addess
	type: AddressBookEntryType,
	address: funtypes.Union(funtypes.String, funtypes.Undefined),
	askForAddressAccess: funtypes.Boolean,
	name: funtypes.Union(funtypes.String, funtypes.Undefined),
	symbol: funtypes.Union(funtypes.String, funtypes.Undefined),
	decimals: funtypes.Union(EthereumQuantityUint8, funtypes.Undefined),
	logoUri: funtypes.Union(funtypes.String, funtypes.Undefined),
	entrySource: EntrySource,
	abi: funtypes.Union(funtypes.String, funtypes.Undefined),
	useAsActiveAddress: funtypes.Union(funtypes.Undefined, funtypes.Boolean),
	declarativeNetRequestBlockMode: funtypes.Union(funtypes.Undefined, DeclarativeNetRequestBlockMode),
	chainId: ChainIdWithUniversal,
}).And(funtypes.ReadonlyPartial({
	safeSimulationSignerAddress: funtypes.String,
	safeSignerAddresses: funtypes.ReadonlyArray(funtypes.String),
	safeVersion: funtypes.String,
}))
