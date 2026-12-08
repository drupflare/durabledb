export type TokenKind = 'word' | 'quoted' | 'param' | 'string' | 'comment' | 'space' | 'other';

export interface Token {
	kind: TokenKind;
	start: number;
	end: number;
	// lowercased for a word, unescaped for a quoted name, empty otherwise
	name: string;
}

const WORD_START = /[A-Za-z_]|[^\x00-\x7f]/;
const WORD_CHAR = /[A-Za-z0-9_$]|[^\x00-\x7f]/;
const PARAM_CHAR = /[A-Za-z0-9_]/;
const SPACE = /\s/;

// every character lands in exactly one token, so slicing the tokens back out is lossless
export function* scan(sql: string): Generator<Token> {
	const n = sql.length;
	let i = 0;
	while (i < n) {
		const start = i;
		const c = sql[i] as string;
		const next = sql[i + 1];
		let kind: TokenKind = 'other';
		let name = '';

		if (SPACE.test(c)) {
			while (i < n && SPACE.test(sql[i] as string)) i++;
			kind = 'space';
		} else if (c === "'") {
			i = Math.min(closeQuote(sql, i, "'") + 1, n);
			kind = 'string';
		} else if (c === '"' || c === '`') {
			const close = closeQuote(sql, i, c);
			name = sql
				.slice(start + 1, close)
				.split(c + c)
				.join(c);
			i = Math.min(close + 1, n);
			kind = 'quoted';
		} else if (c === '[') {
			const close = sql.indexOf(']', i + 1);
			name = sql.slice(start + 1, close === -1 ? n : close);
			i = close === -1 ? n : close + 1;
			kind = 'quoted';
		} else if (c === '-' && next === '-') {
			const newline = sql.indexOf('\n', i);
			i = newline === -1 ? n : newline;
			kind = 'comment';
		} else if (c === '/' && next === '*') {
			const close = sql.indexOf('*/', i + 2);
			i = close === -1 ? n : close + 2;
			kind = 'comment';
		} else if (c === ':' && next === ':') {
			i += 2;
		} else if (c === '?') {
			i++;
			while (i < n && /[0-9]/.test(sql[i] as string)) i++;
			kind = 'param';
		} else if (isParamStart(c, next)) {
			const chars = c === '$' ? WORD_CHAR : PARAM_CHAR;
			i++;
			while (i < n && chars.test(sql[i] as string)) i++;
			kind = 'param';
		} else if (WORD_START.test(c)) {
			while (i < n && WORD_CHAR.test(sql[i] as string)) i++;
			name = sql.slice(start, i).toLowerCase();
			kind = 'word';
		} else if (/[0-9]/.test(c)) {
			while (i < n && /[A-Za-z0-9_.]/.test(sql[i] as string)) i++;
		} else {
			i++;
		}

		yield { kind, start, end: i, name };
	}
}

function isParamStart(c: string, next: string | undefined): boolean {
	if (c === ':' || c === '@') return next !== undefined && PARAM_CHAR.test(next);
	return c === '$' && next !== undefined && WORD_CHAR.test(next);
}

// index of the closing quote, or the length of sql when it is never closed
function closeQuote(sql: string, open: number, quote: string): number {
	let j = open + 1;
	while (j < sql.length) {
		if (sql[j] === quote) {
			if (sql[j + 1] === quote) {
				j += 2;
				continue;
			}
			return j;
		}
		j++;
	}
	return sql.length;
}

// names of every word and quoted identifier, in order; keywords included
export function identifiers(sql: string): string[] {
	const names: string[] = [];
	for (const t of scan(sql)) {
		if (t.kind === 'word' || t.kind === 'quoted') names.push(t.name);
	}
	return names;
}

// the first word after any whitespace and comments, lowercased, or null
export function leadingKeyword(sql: string): string | null {
	for (const t of scan(sql)) {
		if (t.kind === 'space' || t.kind === 'comment') continue;
		return t.kind === 'word' ? t.name : null;
	}
	return null;
}
