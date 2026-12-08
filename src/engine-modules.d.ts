// engine/ is a build output; typecheck and typedoc run without it

declare module '*.wasm' {
	const compiled: WebAssembly.Module;
	export default compiled;
}

declare module '*/engine/wa-sqlite.mjs' {
	const factory: unknown;
	export default factory;
}
