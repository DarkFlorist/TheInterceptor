import { EthereumClientService } from '../../app/ts/simulation/services/EthereumClientService.js'
import type { IEthereumJSONRpcRequestHandler } from '../../app/ts/simulation/services/EthereumJSONRpcRequestHandler.js'
import { MockRequestHandler } from '../MockRequestHandler.js'

const mainnetRpcEntry = {
	name: 'Ethereum Mainnet',
	chainId: 1n,
	httpsRpc: 'https://ethereum.dark.florist',
	currencyName: 'Ether',
	currencyTicker: 'ETH',
	primary: true,
	minimized: true,
}

// Every RPC request fails, so tests prove that the code under test resolves everything from metadata and storage.
const offlineRequestHandler: IEthereumJSONRpcRequestHandler = {
	rpcUrl: mainnetRpcEntry.httpsRpc,
	clearCache: () => undefined,
	getChainId: async () => mainnetRpcEntry.chainId,
	jsonRpcRequest: async (request) => { throw new Error(`Unexpected RPC method: ${ request.method }`) },
}

export const createOfflineMainnetEthereumClientService = () => new EthereumClientService(offlineRequestHandler, async () => undefined, async () => undefined, mainnetRpcEntry)

// Every address reads as an EOA, so on-chain identification of a bundled mainnet address finds only an unknown contact.
export const createGoerliEthereumClientServiceWithoutContracts = () => {
	const requestHandler = new MockRequestHandler()
	return new EthereumClientService(requestHandler, async () => undefined, async () => undefined, {
		...mainnetRpcEntry,
		name: 'Goerli',
		chainId: 5n,
		httpsRpc: requestHandler.rpcUrl,
		currencyName: 'Goerli Testnet ETH',
		currencyTicker: 'GÖETH',
	})
}
