export interface WaSqlite {
	HEAPU8: Uint8Array;
	getTempRet0(): number;
	getValue(ptr: number, type: 'i32'): number;
	UTF8ToString(ptr: number): string;
	vfs_register(vfs: object, makeDefault: boolean): number;
	_malloc(size: number): number;
	_free(ptr: number): void;
	_sqlite3_open_v2(filename: number, ppDb: number, flags: number, zVfs: number): number;
	_sqlite3_close_v2(db: number): number;
	_sqlite3_errmsg(db: number): number;
	_sqlite3_extended_errcode(db: number): number;
	_sqlite3_prepare_v2(
		db: number,
		sql: number,
		nByte: number,
		ppStmt: number,
		pzTail: number
	): number;
	_sqlite3_step(stmt: number): number;
	_sqlite3_reset(stmt: number): number;
	_sqlite3_finalize(stmt: number): number;
	_sqlite3_bind_parameter_count(stmt: number): number;
	_sqlite3_bind_null(stmt: number, i: number): number;
	_sqlite3_bind_int64(stmt: number, i: number, lo: number, hi: number): number;
	_sqlite3_bind_double(stmt: number, i: number, value: number): number;
	_sqlite3_bind_text(stmt: number, i: number, ptr: number, n: number, free: number): number;
	_sqlite3_bind_blob(stmt: number, i: number, ptr: number, n: number, free: number): number;
	_sqlite3_column_count(stmt: number): number;
	_sqlite3_column_name(stmt: number, i: number): number;
	_sqlite3_column_type(stmt: number, i: number): number;
	_sqlite3_column_int64(stmt: number, i: number): number;
	_sqlite3_column_double(stmt: number, i: number): number;
	_sqlite3_column_text(stmt: number, i: number): number;
	_sqlite3_column_blob(stmt: number, i: number): number;
	_sqlite3_column_bytes(stmt: number, i: number): number;
	_sqlite3_changes(db: number): number;
	_sqlite3_last_insert_rowid(db: number): number;
	_sqlite3_get_autocommit(db: number): number;
}

export interface FactoryArg {
	instantiateWasm(
		imports: WebAssembly.Imports,
		done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
	): WebAssembly.Exports;
}
