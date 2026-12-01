// Names that all share one 32-bit FNV-1a hash, the engine's unseeded name hash before it took a host seed. FNV-1a is
// an iterated hash whose state is its output, so two blocks that collide from one state collide after any common
// prefix and before any common suffix (Joux, "Multicollisions in iterated hash functions", 2004): L colliding block
// pairs give 2^L names with the same hash. Each pair comes from a birthday search over random four-byte blocks.
//
// Blocks use the 60 printable ASCII bytes that a tag name, an attribute name and an unquoted attribute value all keep
// as they are. Over lowercase letters alone FNV-1a has far fewer collisions than a random function: its last step is
// (s ^ b) * P, so two blocks collide only when their states before the last byte differ in bits that byte can cancel.

const PREFIX = 'x';
const BYTES: number[] = [];
for (let c = 0x21; c < 0x7f; c++) {
	if ((c < 65 || c > 90) && !'/>=&"\'<`'.includes(String.fromCharCode(c))) BYTES.push(c);
}

const step = (h: number, byte: number): number => Math.imul(h ^ byte, 16777619);

function feed(h: number, s: string): number {
	for (let i = 0; i < s.length; i++) h = step(h, s.charCodeAt(i));
	return h;
}

const pairs: [string, string][] = [];
let state = feed(-2128831035, PREFIX);
let rng = 0x9e3779b9;

function randomBlock(): number {
	let b = 0;
	for (let k = 0; k < 4; k++) {
		rng = (Math.imul(rng, 1103515245) + 12345) | 0;
		b = b * 256 + BYTES[(rng >>> 16) % BYTES.length]!;
	}
	return b;
}

const text = (b: number): string =>
	String.fromCharCode(Math.floor(b / 2 ** 24), (b >>> 16) & 255, (b >>> 8) & 255, b & 255);

function addPair(): void {
	const seen = new Map<number, number>();
	for (;;) {
		const b = randomBlock();
		const h = feed(state, text(b));
		const other = seen.get(h);
		if (other !== undefined && other !== b) {
			pairs.push([text(other), text(b)]);
			state = h;
			return;
		}
		seen.set(h, b);
	}
}

/** n distinct names, each `x` then four-byte blocks, with the same FNV-1a hash. */
export function collidingNames(n: number): string[] {
	let levels = 0;
	while (1 << levels < n) levels++;
	while (pairs.length < levels) addPair();
	const names: string[] = [];
	for (let i = 0; i < n; i++) {
		let s = PREFIX;
		for (let k = 0; k < levels; k++) s += pairs[k]![(i >> k) & 1];
		names.push(s);
	}
	return names;
}

/** FNV-1a as engine/names.zena computed it, for checking the construction. */
export const fnv1a = (s: string): number => feed(-2128831035, s);
