import { deepStrictEqual, notStrictEqual, ok, strictEqual, throws } from 'node:assert'

const engine = import.meta.use('engine')
const debug = import.meta.use('debug')

Deno.test('debug hooks cover current and newly created contexts', () => {
	const mainContextId = debug.getContextId()
	const hits: number[] = []
	debug.start((_reason, _file, _func, _line, _column, _thrown, contextId, stackDepth) => {
		const level = debug.getStackDepth() - stackDepth
		const frame = debug.getFrameInfo(level)
		ok(frame)
		strictEqual(debug.getContextId(), mainContextId)
		strictEqual(frame.contextId, contextId)
		strictEqual(debug.getContextId(frame.globalObject), contextId)
		strictEqual(debug.evalInFrame(level, 'globalThis'), frame.globalObject)
		hits.push(contextId)
	})

	try {
		debugger
		const sandbox = new engine.Sandbox()
		const sandboxId = debug.getContextId(sandbox.global)
		notStrictEqual(sandboxId, mainContextId)
		strictEqual(sandbox.call('debugger; 42', 'sandbox-debug.js'), 42)
		deepStrictEqual(hits, [mainContextId, sandboxId])
	} finally {
		debug.stop()
	}
})

Deno.test('debug breakpoints follow precompiled functions only while their sandbox is live', () => {
	let sandbox: CModuleEngine.Sandbox | null = new engine.Sandbox()
	const realm = sandbox.global
	const sandboxId = debug.getContextId(realm)
	const file = 'precompiled-sandbox.js'
	const run = sandbox.call<() => number>(`
let offset = 2;
(function precompiled() {
	let local = 1
	local += offset
	return local
})
`, file)
	ok(debug.getContextIds().includes(sandboxId))
	ok(Object.getOwnPropertyNames(debug.getGlobalLexVar(sandboxId)).includes('offset'))
	strictEqual(debug.evalInContext(sandboxId, 'offset'), 2)
	const hits: number[] = []
	debug.start((reason, filename, _func, _line, _column, _thrown, contextId, stackDepth) => {
		hits.push(contextId)
		strictEqual(reason, debug.BREAKPOINT)
		strictEqual(filename, file)
		const level = debug.getStackDepth() - stackDepth
		strictEqual(debug.getFrameInfo(level)?.globalObject, realm)
		strictEqual(debug.evalInFrame(level, 'local + offset'), 3)
		debug.setVariable(level, 'local', 40, 0)
	})
	try {
		debug.addBreakpoint(file, 5)
		strictEqual(run(), 42)
		sandbox = null
		engine.gc.run()
		strictEqual(debug.getContextIds().includes(sandboxId), false)
		throws(() => debug.getContextId(realm), TypeError)
		throws(() => debug.evalInContext(sandboxId, 'offset'), TypeError)
		throws(() => debug.getGlobalLexVar(sandboxId), TypeError)
		strictEqual(run(), 3)
		deepStrictEqual(hits, [sandboxId])
	} finally {
		debug.stop()
	}
})

Deno.test('debug context compilation and argument parsing preserve realm ownership and invalidation', () => {
	let sandbox: CModuleEngine.Sandbox | null = new engine.Sandbox()
	const contextId = debug.getContextId(sandbox.global)
	const initialContexts = debug.getContextIds()
	const json = '{"nested":{},"items":[{},42],"__proto__":{"marker":7},"text":"line\u2028break"}'
	const parsed = debug.parseInContext(contextId, json)
	const verify = sandbox.call<(value: unknown) => boolean>(`(value) =>
		value instanceof Object && value.nested instanceof Object && value.items instanceof Array &&
		value.items[0] instanceof Object && value.items[1] === 42 &&
		Object.getPrototypeOf(value) === Object.prototype &&
		Object.hasOwn(value, '__proto__') && value.__proto__.marker === 7 &&
		value.text.length === 10`)
	strictEqual(verify(parsed), true)
	const syntaxError = (error: unknown) => Error.isError(error) && error.name === 'SyntaxError'
	throws(() => debug.parseInContext(contextId, '{'), syntaxError)
	throws(() => debug.compileInContext(contextId, 'globalThis.runs = 99; {'), syntaxError)
	strictEqual(sandbox.call('typeof runs'), 'undefined')
	const run = debug.compileInContext(contextId, 'globalThis.runs = (globalThis.runs || 0) + 1; ({ runs, realm: globalThis })', 'compiled-context.js')
	strictEqual(sandbox.call('typeof runs'), 'undefined')
	deepStrictEqual(debug.getContextIds(), initialContexts)
	const first = run() as { runs: number; realm: object }
	strictEqual(first.runs, 1)
	strictEqual(first.realm, sandbox.global)
	strictEqual((run() as { runs: number }).runs, 2)
	sandbox = null
	engine.gc.run()
	strictEqual(debug.getContextIds().includes(contextId), false)
	throws(run, TypeError)
	throws(() => debug.parseInContext(contextId, json), TypeError)
	throws(() => debug.compileInContext(contextId, '42'), TypeError)
})

Deno.test('debug bindings keep target realm identity and accept only one primitive string', () => {
	const sandbox = new engine.Sandbox()
	const other = new engine.Sandbox()
	const contextId = debug.getContextId(sandbox.global)
	const hostContextId = debug.getContextId()
	const name = '__cno_native_scoped_binding__'
	const calls: Array<{ name: string; payload: string; contextId: number; callbackContextId: number }> = []
	try {
		debug.installBinding(name, (name, payload, contextId) => {
			calls.push({ name, payload, contextId, callbackContextId: debug.getContextId() })
		}, contextId)
		strictEqual(Reflect.has(globalThis, name), false)
		strictEqual(other.call('typeof ' + name), 'undefined')
		strictEqual(sandbox.call(`
			Object.getPrototypeOf(${name}) === Function.prototype &&
			${name}.constructor === Function && ${name} instanceof Function
		`), true)
		strictEqual(sandbox.call(`
			globalThis.coercions = 0;
			const invalidCalls = [
				() => ${name}(),
				() => ${name}(undefined),
				() => ${name}(42),
				() => ${name}({ toString() { coercions++; return 'converted' } }),
				() => ${name}(new String('boxed')),
				() => ${name}('first', 'second'),
			];
			invalidCalls.every(invoke => {
				try { invoke(); return false }
				catch (error) { return Object.getPrototypeOf(error) === TypeError.prototype }
			}) && coercions === 0
		`), true)
		strictEqual(calls.length, 0)
		const binding = sandbox.call<(payload: string) => void>(name)
		strictEqual(binding('page\0event'), undefined)
		deepStrictEqual(calls, [{ name, payload: 'page\0event', contextId, callbackContextId: hostContextId }])
		sandbox.call(name + ' = 42')
		debug.removeBinding(name, contextId)
		strictEqual(sandbox.call(name), 42)
		strictEqual(binding('removed'), undefined)
		strictEqual(calls.length, 1)
	} finally {
		debug.removeBinding(name)
		debug.stop()
	}
})

Deno.test('debug bindings cover future contexts and revoke escaped callbacks on remove, stop and disposal', () => {
	const name = '__cno_native_future_binding__'
	const hostContextId = debug.getContextId()
	const calls: Array<{ payload: string; contextId: number }> = []
	const callback = (_name: string, payload: string, contextId: number) => { calls.push({ payload, contextId }) }
	try {
		debug.installBinding(name, callback)
		const hostBinding = Reflect.get(globalThis, name) as (payload: string) => void
		hostBinding('host')
		let sandbox: CModuleEngine.Sandbox | null = new engine.Sandbox()
		const contextId = debug.getContextId(sandbox.global)
		strictEqual(typeof Reflect.get(sandbox.global, name), 'function')
		strictEqual(sandbox.call(name + '("first statement")'), undefined)
		const escaped = sandbox.call<(payload: string) => void>(name)
		deepStrictEqual(calls, [{ payload: 'host', contextId: hostContextId }, { payload: 'first statement', contextId }])
		sandbox = null
		engine.gc.run()
		strictEqual(debug.getContextIds().includes(contextId), false)
		escaped('disposed')
		strictEqual(calls.length, 2)
		debug.removeBinding(name)
		strictEqual(Reflect.get(globalThis, name), hostBinding)
		hostBinding('removed')
		strictEqual(calls.length, 2)
		debug.installBinding(name, callback)
		const replacement = Reflect.get(globalThis, name) as (payload: string) => void
		notStrictEqual(replacement, hostBinding)
		hostBinding('old generation')
		replacement('new generation')
		strictEqual(calls.length, 3)
		strictEqual(calls.at(-1)?.payload, 'new generation')
		debug.stop()
		replacement('stopped')
		strictEqual(calls.length, 3)
	} finally {
		debug.removeBinding(name)
		debug.stop()
		Reflect.deleteProperty(globalThis, name)
	}
})

Deno.test('debug bindings permit reentrant revocation and reject unknown contexts without installing', () => {
	const sandbox = new engine.Sandbox()
	const contextId = debug.getContextId(sandbox.global)
	const name = '__cno_native_reentrant_binding__'
	const calls: string[] = []
	try {
		const unknownContextId = Math.max(...debug.getContextIds()) + 1
		throws(() => debug.installBinding(name, () => {}, unknownContextId), TypeError)
		for (const invalidId of [-1, 1.5, NaN, Infinity, '1', null]) {
			throws(() => debug.installBinding(name, () => {}, invalidId as number))
		}
		strictEqual(Reflect.has(globalThis, name), false)
		strictEqual(sandbox.call('typeof ' + name), 'undefined')
		sandbox.call(`Object.defineProperty(globalThis, ${JSON.stringify(name)}, { value: 42, configurable: false })`)
		throws(() => debug.installBinding(name, () => {}))
		strictEqual(Reflect.has(globalThis, name), false)
		strictEqual(sandbox.call(name), 42)
		const activeName = name + '_active'
		debug.installBinding(activeName, () => { throw new Error('callback failure') }, contextId)
		strictEqual(sandbox.call(activeName + '("ignored")'), undefined)
		debug.removeBinding(activeName)
		const nulName = name + '\0suffix'
		debug.installBinding(nulName, (bindingName, payload) => { calls.push(bindingName + payload) }, contextId)
		sandbox.call(`globalThis[${JSON.stringify(nulName)}]('nul')`)
		deepStrictEqual(calls, [nulName + 'nul'])
		debug.removeBinding(nulName)
		calls.length = 0
		const replacementSandbox = new engine.Sandbox()
		const replacementContextId = debug.getContextId(replacementSandbox.global)
		debug.installBinding(name, (_name, payload) => {
			calls.push(payload)
			debug.removeBinding(name, replacementContextId)
			debug.installBinding(name, (_name, payload) => { calls.push('replacement:' + payload) }, replacementContextId)
		}, replacementContextId)
		const escaped = replacementSandbox.call<(payload: string) => void>(name)
		escaped('first')
		escaped('old callback')
		const replacement = replacementSandbox.call<(payload: string) => void>(name)
		notStrictEqual(replacement, escaped)
		replacement('second')
		deepStrictEqual(calls, ['first', 'replacement:second'])
	} finally {
		debug.removeBinding(name)
		debug.stop()
	}
})

Deno.test('sandbox exceptions survive cross-context debugger evaluation without duplicate pauses', () => {
	const mainContextId = debug.getContextId()
	const sandbox = new engine.Sandbox()
	const sandboxId = debug.getContextId(sandbox.global)
	const hits: Array<{ reason: number; contextId: number; thrown: unknown }> = []
	const nested: unknown[] = []
	debug.start((reason, _file, _func, _line, _column, thrown, contextId) => {
		hits.push({ reason, contextId, thrown })
		if (contextId !== sandboxId) return
		try {
			debug.evalInContext(mainContextId, 'debugger; throw "inspector error"')
		} catch (error) {
			nested.push(error)
		}
	})
	try {
		for (const mode of [debug.EXCEPTION_ALL, debug.EXCEPTION_CAUGHT]) {
			debug.setExceptionBreakpoint(mode)
			const caught = sandbox.call<Error>('try { throw new Error("page error") } catch (error) { error }', 'sandbox-throw.js')
			debug.setExceptionBreakpoint(debug.EXCEPTION_NONE)
			strictEqual(caught.message, 'page error')
			strictEqual(hits.length, 1)
			const hit = hits.pop()!
			strictEqual(hit.reason, debug.EXCEPTION)
			strictEqual(hit.contextId, sandboxId)
			strictEqual(hit.thrown, caught)
		}
		deepStrictEqual(nested, ['inspector error', 'inspector error'])
	} finally {
		debug.stop()
	}
})

Deno.test('debug frames retain lexical visibility and unused receivers', () => {
	const sandbox = new engine.Sandbox()
	const values: number[] = []
	const receivers: number[] = []
	debug.start((_reason, file, _func, _line, _column, _thrown, _contextId, stackDepth) => {
		if (file !== 'scope-lifetime.js') return
		const level = debug.getStackDepth() - stackDepth
		values.push(debug.evalInFrame(level, 'visible') as number)
		receivers.push(debug.evalInFrame(level, 'this.tag') as number)
		const locals = debug.getLocalVariables(level).filter(variable => variable.name === 'visible')
		strictEqual(locals.length, 1)
		strictEqual(locals[0].value, values.at(-1))
		debug.setVariable(level, 'visible', 40, 0)
	})
	try {
		const value = sandbox.call(`({ tag: 7, run() {
			let visible = 1
			if (true) { let visible = 2; debugger; } else { let visible = 3; debugger; }
			debugger
			return visible
		} }).run()`, 'scope-lifetime.js')
		strictEqual(value, 40)
		strictEqual(sandbox.call(`({ tag: 7, run(visible) {
			{ let visible = 2; debugger; }
			debugger
			return visible
		} }).run(1)`, 'scope-lifetime.js'), 40)
		deepStrictEqual(values, [2, 1, 2, 1])
		deepStrictEqual(receivers, [7, 7, 7, 7])
	} finally {
		debug.stop()
	}
})

Deno.test('debug caller frames retain loop control expression scopes', () => {
	const sandbox = new engine.Sandbox()
	const values: number[] = []
	debug.start((_reason, file, _func, _line, _column, _thrown, _contextId, stackDepth) => {
		if (file !== 'loop-scopes.js') return
		const level = debug.getStackDepth() - stackDepth + 1
		values.push(debug.evalInFrame(level, 'index') as number)
		strictEqual(debug.evalInFrame(level, 'typeof bodyOnly'), 'undefined')
		strictEqual(debug.getLocalVariables(level).some(variable => variable.name === 'bodyOnly'), false)
	})
	try {
		strictEqual(sandbox.call(`(function run() {
			function pause() { debugger; return 1 }
			for (let index = 0; index < 1 && pause(); index += pause()) {
				let bodyOnly = 2
			}
			let index = 3
			while (index < 4 && pause()) { let bodyOnly = 4; index++ }
			do { let bodyOnly = 5; index++ } while (pause() && index < 5)
			return index
		})()`, 'loop-scopes.js'), 5)
		deepStrictEqual(values, [0, 0, 3, 5])
	} finally {
		debug.stop()
	}
})

Deno.test('debug arrow frames never substitute a call receiver for uncaptured lexical this', () => {
	const sandbox = new engine.Sandbox()
	const values: unknown[] = []
	debug.start((_reason, file, _func, _line, _column, _thrown, _contextId, stackDepth) => {
		if (file !== 'arrow-receiver.js') return
		const level = debug.getStackDepth() - stackDepth
		try { values.push(debug.evalInFrame(level, 'this.tag')) }
		catch (error) { values.push((error as Error).name) }
	})
	try {
		strictEqual(sandbox.call(`({ tag: 7, run() {
			const uncaptured = () => { debugger; return 1 }
			const captured = () => { debugger; return this.tag }
			return uncaptured.call({ tag: 99 }) + captured.call({ tag: 99 })
		} }).run()`, 'arrow-receiver.js'), 8)
		deepStrictEqual(values, ['ReferenceError', 7])
	} finally {
		debug.stop()
	}
})

Deno.test('debug parameter initializers exclude function body bindings', () => {
	const sandbox = new engine.Sandbox()
	let pauses = 0
	debug.start((_reason, file, _func, _line, _column, _thrown, _contextId, stackDepth) => {
		if (file !== 'parameter-scopes.js') return
		const level = debug.getStackDepth() - stackDepth + 1
		strictEqual(debug.evalInFrame(level, 'first'), 2)
		strictEqual(debug.evalInFrame(level, 'typeof bodyOnly'), 'undefined')
		const locals = debug.getLocalVariables(level)
		strictEqual(locals.filter(variable => variable.name === 'first').length, 1)
		strictEqual(locals.some(variable => variable.name === 'bodyOnly'), false)
		pauses++
	})
	try {
		strictEqual(sandbox.call(`
			function pause() { debugger; return 3 }
			(function run(first = 2, second = pause()) { let bodyOnly = 7; return first + second })()
		`, 'parameter-scopes.js'), 5)
		strictEqual(pauses, 1)
	} finally {
		debug.stop()
	}
})

Deno.test('debug captured scripts retain the newest sources within bounded queues', () => {
	const sandbox = new engine.Sandbox()
	const contextId = debug.getContextId(sandbox.global)
	const channel = debug.createDebugChannel()
	const workerChannel = debug.getDebugChannel(channel.handle)
	debug.start(() => 0)
	try {
		const repeated = 'https://queue.test/repeated.js'
		sandbox.call('1', repeated)
		for (let index = 0; index < 256; index++) sandbox.call(String(index), 'https://queue.test/' + index + '.js')
		sandbox.call('42', repeated)
		const counted = debug.drainScripts()
		strictEqual(counted.overflowed, true)
		strictEqual(counted.scripts.length, 256)
		strictEqual(counted.scripts.some(script => script.file === 'https://queue.test/0.js'), false)
		deepStrictEqual(counted.scripts.at(-1), { file: repeated, source: '42', contextId, isModule: false })
		deepStrictEqual(debug.drainScripts(), { scripts: [], overflowed: false })

		sandbox.call('1', repeated)
		sandbox.call('2', repeated)
		deepStrictEqual(debug.drainScripts(), {
			scripts: [{ file: repeated, source: '2', contextId, isModule: false }], overflowed: false,
		})

		const large = '1;/*' + 'x'.repeat(5 * 1024 * 1024) + '*/'
		sandbox.call(large, 'https://queue.test/large.js')
		sandbox.call(large, repeated)
		const bytes = debug.drainScripts()
		strictEqual(bytes.overflowed, true)
		strictEqual(bytes.scripts.length, 1)
		strictEqual(bytes.scripts[0].file, repeated)
		strictEqual(bytes.scripts[0].source, large)
		sandbox.call('1;/*' + 'x'.repeat(8 * 1024 * 1024) + '*/', repeated)
		deepStrictEqual(debug.drainScripts(), { scripts: [], overflowed: true })
	} finally {
		debug.stop()
		channel.dc.stop()
		workerChannel.stop()
	}
})

Deno.test('debug frame probes do not raise exceptions and reopening restores debugger statements', () => {
	let pauses = 0
	let exceptions = 0
	const channel = debug.createDebugChannel()
	const workerChannel = debug.getDebugChannel(channel.handle)
	debug.start(reason => {
		if (reason === debug.EXCEPTION) exceptions++
		else pauses++
	})
	try {
		debug.setExceptionBreakpoint(debug.EXCEPTION_ALL)
		const depth = debug.getStackDepth()
		strictEqual(debug.getFrameInfo(depth + 20), null)
		const probes = Array.from({ length: depth }, (_, level) => debug.getFrameInfo(level))
		ok(probes.includes(null))
		strictEqual(exceptions, 0)
		workerChannel.setBreakpointsActive(false)
		debugger
		strictEqual(pauses, 0)
		debug.stop()
		debug.start(() => { pauses++ })
		debugger
		strictEqual(pauses, 1)
	} finally {
		debug.stop()
		channel.dc.stop()
		workerChannel.stop()
	}
})
