// engine/sip.zena's hash, for tests that play an attacker who knows the seed: SipHash-1-3 of an 8-byte tweak then the
// bytes, keyed by the four words passed to the engine's seed(). 64-bit words are [low, high] pairs of u32.

type Word = [number, number];

const add = (a: Word, b: Word): Word => {
	const lo = (a[0] + b[0]) >>> 0;
	return [lo, (a[1] + b[1] + (lo < a[0] ? 1 : 0)) >>> 0];
};
const xor = (a: Word, b: Word): Word => [(a[0] ^ b[0]) >>> 0, (a[1] ^ b[1]) >>> 0];
const rotl = (a: Word, r: number): Word => {
	if (r === 32) return [a[1], a[0]];
	const [lo, hi] = a;
	return [((lo << r) | (hi >>> (32 - r))) >>> 0, ((hi << r) | (lo >>> (32 - r))) >>> 0];
};
// The little-endian word of up to 8 bytes.
const word = (b: Uint8Array): Word => {
	let lo = 0;
	let hi = 0;
	for (let j = 0; j < b.length; j++) {
		if (j < 4) lo |= b[j]! << (8 * j);
		else hi |= b[j]! << (8 * (j - 4));
	}
	return [lo >>> 0, hi >>> 0];
};

export interface Message {
	bytes: Uint8Array;
	tweak?: Word;
}

export function sip(key: Int32Array, { bytes, tweak = [0, 0] }: Message): Word {
	const k0: Word = [key[0]! >>> 0, key[1]! >>> 0];
	const k1: Word = [key[2]! >>> 0, key[3]! >>> 0];
	let v0 = xor(k0, [0x70736575, 0x736f6d65]);
	let v1 = xor(k1, [0x6e646f6d, 0x646f7261]);
	let v2 = xor(k0, [0x6e657261, 0x6c796765]);
	let v3 = xor(k1, [0x79746573, 0x74656462]);
	const round = (): void => {
		v0 = add(v0, v1);
		v1 = xor(rotl(v1, 13), v0);
		v0 = rotl(v0, 32);
		v2 = add(v2, v3);
		v3 = xor(rotl(v3, 16), v2);
		v0 = add(v0, v3);
		v3 = xor(rotl(v3, 21), v0);
		v2 = add(v2, v1);
		v1 = xor(rotl(v1, 17), v2);
		v2 = rotl(v2, 32);
	};
	const absorb = (m: Word): void => {
		v3 = xor(v3, m);
		round();
		v0 = xor(v0, m);
	};
	absorb(tweak);
	const full = bytes.length >> 3;
	for (let k = 0; k < full; k++) absorb(word(bytes.subarray(k * 8, k * 8 + 8)));
	const tail = word(bytes.subarray(full * 8));
	absorb([tail[0], (tail[1] | (((bytes.length + 8) & 255) << 24)) >>> 0]);
	v2 = xor(v2, [0xff, 0]);
	round();
	round();
	round();
	return xor(xor(v0, v1), xor(v2, v3));
}
