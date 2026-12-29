import type { RpcConnectionStatus } from '../types/user-interface-types.js'
import { claimStorageKeys } from '../utils/ownedStorage.js'
import { browserStorageLocalGet } from '../utils/storageUtils.js'
import { createStoredValueRepository, reportCorruptStoredValue } from '../utils/storedValue.js'

const storage = claimStorageKeys(['rpcConnectionStatus', 'interceptorStartSleepingTimestamp'])

const rpcConnectionStatusRepository = createStoredValueRepository<RpcConnectionStatus>({
	read: async () => (await browserStorageLocalGet('rpcConnectionStatus')).rpcConnectionStatus,
	write: async (rpcConnectionStatus) => { await storage.set({ rpcConnectionStatus }) },
	getDefault: () => undefined,
	recover: reportCorruptStoredValue('Connection status'),
})
export const setRpcConnectionStatus = rpcConnectionStatusRepository.set
export const getRpcConnectionStatus = rpcConnectionStatusRepository.get

export const setInterceptorStartSleepingTimestamp = async(interceptorStartSleepingTimestamp: number) => await storage.set({ interceptorStartSleepingTimestamp })

export const getInterceptorStartSleepingTimestamp = async () => (await browserStorageLocalGet('interceptorStartSleepingTimestamp'))?.interceptorStartSleepingTimestamp ?? 0
