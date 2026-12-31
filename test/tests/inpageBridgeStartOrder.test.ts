import * as assert from 'assert'
import { test } from 'bun:test'
import { INTERCEPTOR_BRIDGE_READY_EVENT } from '../../app/shared/ts/bridgeWireProtocol.js'
import { createFakeWindow, getPageProvider, waitOneEventLoopTurn, withFakeInpageWindow } from './inpageSignerBridgeHarness.js'

test('a request made before the bridge starts is answered once the bridge is there', async () => {
	const { fakeWindow, isBridgeConnected, startBridge } = createFakeWindow({ bridgeStartsLate: true })
	await withFakeInpageWindow(fakeWindow, 'bridge-starts-late', async () => {
		const pendingRequest = getPageProvider(fakeWindow).request({ method: 'eth_blockNumber' })
		await waitOneEventLoopTurn()
		assert.equal(isBridgeConnected(), false)
		startBridge()
		assert.equal(isBridgeConnected(), true)
		assert.equal(await pendingRequest, '0x')
	})
})

test('the provider sends its bridge port only once, however often the bridge announces itself', async () => {
	const { fakeWindow } = createFakeWindow()
	let sentPorts = 0
	const countingWindow = { ...fakeWindow, postMessage: (...message: Parameters<typeof fakeWindow.postMessage>) => {
		if ((message[2]?.length ?? 0) > 0) sentPorts += 1
		fakeWindow.postMessage(...message)
	} }
	await withFakeInpageWindow(countingWindow, 'bridge-announces-repeatedly', async () => {
		countingWindow.dispatchEvent(new CustomEvent(INTERCEPTOR_BRIDGE_READY_EVENT, { detail: 'another announcement' }))
		assert.equal(sentPorts, 1)
	})
})
