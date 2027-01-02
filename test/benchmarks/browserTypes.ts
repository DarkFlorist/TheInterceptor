export type BrowserEngine = 'chrome' | 'firefox'
export type BrowserPage = {
	id: string
	url: string
	navigate: (url: string, wait?: 'complete' | 'interactive') => Promise<void>
	// Evaluate one JavaScript expression and await its JSON-serializable result (or undefined); use an IIFE for statements. The optional deadline permits long evaluations.
	evaluate: <T = unknown>(expression: string, timeoutMs?: number) => Promise<T | undefined>
	// Evaluate in a separate script world that shares only the DOM with the page. Use it for pages, such as MetaMask's, that remove globals from their own world.
	evaluateIsolated: <T = unknown>(expression: string, timeoutMs?: number) => Promise<T | undefined>
	// Make the page the selected tab, as when a person looks at it. Extensions can treat the selected tab differently.
	activate: () => Promise<void>
	// Activate the page and press the primary button at viewport coordinates, as trusted browser input.
	clickAt: (x: number, y: number) => Promise<void>
	// Enter text into the focused element as trusted browser input.
	typeText: (text: string) => Promise<void>
	reload: () => Promise<void>
	captureScreenshot: () => Promise<string>
	close: () => Promise<void>
}

export type BrowserLaunchOptions = {
	// Unpacked extensions to install next to the Interceptor. Content scripts from the extension installed first run first, so the order is part of the test setup.
	readonly companionExtensions?: readonly { readonly directory: string, readonly install: 'before-interceptor' | 'after-interceptor' }[]
	// 'loopback-only' makes every request to another machine fail inside the browser, for websites and extensions alike.
	readonly networkAccess?: 'unrestricted' | 'loopback-only'
}

export type DocumentRoute = { readonly url: string, readonly body: string, readonly headers?: Readonly<Record<string, string>> }
export type BrowserSession = {
	readonly browser: BrowserEngine
	readonly browserVersion: string
	// Set exact content dimensions for all current pages and the default for future pages. Driver-opened pages have these dimensions before navigation; enumerated pages apply the default before their next driver interaction; independently created popups may run scripts before the harness applies the default.
	setViewport: (width: number, height: number) => Promise<void>
	openPage: (url: string, wait?: 'complete' | 'interactive') => Promise<BrowserPage>
	openExtensionPage: (path: string) => Promise<BrowserPage>
	pages: () => Promise<BrowserPage[]>
	// Configure fixtures before using HTTP(S) or file documents; browser-internal and extension controls and page enumeration remain available during setup.
	addPreloadScript: (source: string) => Promise<void>
	// Replace the document route table during setup; an empty list clears interception.
	routeResponses: (routes: readonly DocumentRoute[]) => Promise<void>
	close: () => Promise<void>
}
