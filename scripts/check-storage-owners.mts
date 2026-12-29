import ts from 'typescript'
import { collectFilePaths, scriptKindForPath } from './typescript-lint-utils.mjs'

// The files that store values on behalf of their callers, and tabStorage.ts, whose keys contain a tab id and so cannot be claimed.
const storageLayerFiles = new Set(['app/ts/utils/localStorageWrites.ts', 'app/ts/utils/storageUtils.ts', 'app/ts/utils/ownedStorage.ts', 'app/ts/utils/largeStateStore.ts', 'app/ts/background/tabStorage.ts'])
const rawWriterNames = new Set(['browserStorageLocalSet', 'browserStorageLocalRemove', 'writeLocalStorage'])
const largeStateWriterNames = new Set(['prepareLargeStateWrite', 'setLargeStateValue', 'removeLargeStateValue'])

const isTopLevelUnexportedConstant = (call: ts.CallExpression) => {
	const declaration = call.parent
	if (!ts.isVariableDeclaration(declaration) || !ts.isVariableStatement(declaration.parent.parent)) return false
	const statement = declaration.parent.parent
	return ts.isSourceFile(statement.parent) && statement.modifiers === undefined
}

// Matches storage.local unless it is only read from.
const isLocalStorageWriteAccess = (node: ts.Node) => ts.isPropertyAccessExpression(node)
	&& node.name.text === 'local'
	&& /(^|\.)storage$/u.test(node.expression.getText())
	&& !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text === 'get')

// Reports every write to extension storage that does not come from the one module that owns the key.
export function findStorageOwnerViolations(sources: Iterable<readonly [string, string]>) {
	const violations: string[] = []
	const ownerByKey = new Map<string, string>()
	for (const [file, sourceText] of sources) {
		const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, scriptKindForPath(file))
		const isStorageLayer = storageLayerFiles.has(file)
		const report = (node: ts.Node, message: string) => {
			violations.push(`${ file }:${ sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1 }: ${ message }`)
		}
		const recordOwner = (node: ts.Node, key: string, isRepeatAllowed: boolean) => {
			const owner = ownerByKey.get(key)
			if (owner === undefined) ownerByKey.set(key, file)
			else if (owner !== file || !isRepeatAllowed) report(node, `'${ key }' is already owned by ${ owner }`)
		}
		const visit = (node: ts.Node) => {
			if (!isStorageLayer && ts.isIdentifier(node) && rawWriterNames.has(node.text)) report(node, `${ node.text } writes keys without claiming them; use claimStorageKeys`)
			if (!isStorageLayer && isLocalStorageWriteAccess(node)) report(node, 'browser.storage.local may only be read here; write through claimStorageKeys')
			if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
				const [firstArgument] = node.arguments
				if (node.expression.text === 'claimStorageKeys') {
					if (!isTopLevelUnexportedConstant(node)) report(node, 'claimStorageKeys must initialize a top-level constant that is not exported')
					if (firstArgument !== undefined && ts.isArrayLiteralExpression(firstArgument) && firstArgument.elements.every(ts.isStringLiteral)) {
						for (const key of firstArgument.elements.filter(ts.isStringLiteral)) recordOwner(key, key.text, false)
					} else report(node, 'claimStorageKeys must list its keys as string literals')
				}
				if (!isStorageLayer && largeStateWriterNames.has(node.expression.text)) {
					if (firstArgument !== undefined && ts.isStringLiteral(firstArgument)) recordOwner(firstArgument, firstArgument.text, true)
					else report(node, `${ node.expression.text } must name its key as a string literal`)
				}
			}
			ts.forEachChild(node, visit)
		}
		visit(sourceFile)
	}
	return violations
}

export const readAppSources = async () => await Promise.all((await collectFilePaths(['app/ts/**/*.{ts,tsx}'])).map(async (file) => [file, await Bun.file(file).text()] as const))

if (import.meta.main) {
	const violations = findStorageOwnerViolations(await readAppSources())
	if (violations.length > 0) {
		console.error(`Each storage key has one module that writes it:\n${ violations.join('\n') }`)
		process.exit(1)
	}
}
