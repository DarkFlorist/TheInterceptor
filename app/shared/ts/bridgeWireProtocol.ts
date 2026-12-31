// Wire identities shared by the isolated listener, MAIN-world provider and background receiver.
// Window events that let the provider and the bridge start in either order: the provider asks whether the bridge is there, and the bridge announces itself when it starts and when asked. The provider then sends its port, once, together with the ID the bridge announced.
// These events only coordinate startup. They do not authenticate either side: the provider runs in the page's own world, so the page can reach its port and send anything the provider can, and everything that arrives through the bridge must be treated as controlled by the page.
export const INTERCEPTOR_BRIDGE_QUERY_EVENT = 'interceptor_bridge_query'
export const INTERCEPTOR_BRIDGE_READY_EVENT = 'interceptor_bridge_ready'
export const INTERCEPTOR_BRIDGE_PORT_MESSAGE = 'interceptor_bridge_port'
export const INTERCEPTOR_BRIDGE_REQUEST_MESSAGE = 'interceptor_bridge_request'
export const INTERCEPTOR_BRIDGE_ACKNOWLEDGEMENT_MESSAGE = 'interceptor_bridge_acknowledgement'
export const INTERCEPTOR_DIAGNOSTIC_REQUEST = { requestId: -1, method: 'InterceptorError' } as const
export const INTERCEPTOR_BRIDGE_RECOVER = 'interceptor_bridge_recover'
export const INTERCEPTOR_BRIDGE_RECEIPT = 'interceptor_bridge_receipt'
