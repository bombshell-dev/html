import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('parse() out of memory', () => {
	it('throws ResourceError and keeps working', () => {
		const out = execFileSync(
			process.execPath,
			[new URL('memory-child.ts', import.meta.url).pathname],
			{
				encoding: 'utf8',
			},
		);
		expect(JSON.parse(out)).toEqual({
			results: [
				'ResourceError memory: out of memory while parsing',
				'ResourceError memory: out of memory while parsing',
				'ResourceError input: input too large to parse',
			],
			recovered: true,
		});
	});
});
