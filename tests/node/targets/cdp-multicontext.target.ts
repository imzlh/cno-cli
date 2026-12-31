const engine = import.meta.use('engine')
const debug = import.meta.use('debug')

const url = 'file:///cno-multicontext-debug.js'

function pageSource(index: number): string {
	return `
cdpAllBinding('startup:${index}')
${index === 0 ? "cdpNamedBinding('registered startup')" : ''}
globalThis.pageValue = ${40 + index}
function pageWork() {
	let secret = ${42 + index}
	const details = { offset: 10 }
	${index === 0 ? 'debugger' : ''}
	secret += details.offset
	return secret
}
pageWork
`
}

function runPage(work: () => number): number {
	let callerValue = 5
	const result = work()
	return result + callerValue
}

const start = Promise.withResolvers<void>()
CNO.inspector.registerDomain('Pages', {
	run() { setTimeout(start.resolve, 0) },
})
Reflect.set(globalThis, 'pageValue', -1)
const registered = new engine.Sandbox()
const source = pageSource(0)
const page = CNO.inspector.registerContext({
	name: 'registered page',
	uniqueId: 'cdp-test-page',
	nativeContextId: debug.getContextId(registered.global),
	evaluate: (expression, sourceURL) => registered.call(expression, sourceURL),
	getScriptSource(scriptId) {
		if (scriptId !== url) throw new Error('Unexpected source path: ' + scriptId)
		return source
	},
})
registered.global.registeredId = page.id
const automatic = new engine.Sandbox()
const first = registered.call<() => number>(source, url)
const second = automatic.call<() => number>(pageSource(1), url)
await start.promise
console.log('CDP_CONTEXT_READY')
Reflect.set(globalThis, 'firstResult', runPage(first))
page.dispose()
runPage(second)
void registered.global
void automatic.global
