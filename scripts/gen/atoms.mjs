// Generates engine/atoms.zena (atom ids and atomAt, the perfect-hash lookup) and engine/atoms.wat (its tables).
// An atom is a known tag or attribute name; the tokenizer interns names through atomAt so tree construction and
// selector matching compare ids instead of bytes. Run: node scripts/gen/atoms.mjs
import fs from 'node:fs';
import {
	ATOM_BASE,
	ATOM_END,
	KEY_SLOTS,
	GeneratorError,
	dataModule,
	engineFile,
} from './layout.mjs';

import { BITS, BODY_END, BODY_START } from './categories.mjs';
import { ADJUST, NAMES } from './names.mjs';

// Atoms in id order (id = index + 1). An adjusted entry becomes its lowercase atom, flagged with its adjustments
// and hashed, followed by its foreign-content spelling, which is not hashed: lookups see lowercased names only.
const F = {
	SVG_TAG_ADJ: ADJUST.SVG_TAG,
	SVG_ATTR_ADJ: ADJUST.SVG_ATTR,
	MATHML_ATTR_ADJ: ADJUST.MATHML_ATTR,
	NS_SHIFT: 3,
};
const ordered = [];
const seen = new Set();
for (const entry of NAMES) {
	const { name, adjust = 0, ns = 0 } = typeof entry === 'string' ? { name: entry } : entry;
	const key = name.toLowerCase();
	if (seen.has(key)) throw new GeneratorError('atoms.mjs', `names.mjs lists ${key} twice`);
	if (typeof entry === 'string' && key !== name)
		throw new GeneratorError('atoms.mjs', `${name} is not lowercase`);
	seen.add(key);
	ordered.push({ name: key, flags: adjust | (ns << F.NS_SHIFT), hashed: true });
	if (adjust) ordered.push({ name, flags: 0, hashed: false });
}
const ids = new Map(ordered.map((a, i) => [a, i + 1]));
if (ordered.length >= KEY_SLOTS) {
	throw new GeneratorError(
		'atoms.mjs',
		`${ordered.length} atoms overflow the ${KEY_SLOTS} stack index slots`,
	);
}
const hashed = ordered.filter((a) => a.hashed);
const MAX_LEN = Math.max(...hashed.map((a) => a.name.length));

// Hash and displace: bucket = top bits of h, slot = top bits of (h ^ disp[bucket] * K) * M1. The search tries
// displacements bucket by bucket, largest bucket first, until every hashed atom has its own slot.
const M64 = (1n << 64n) - 1n;
const M1 = 0x9e3779b97f4a7c15n & ((1n << 63n) - 1n);
const M2 = 0x6c8e9cf570932bd5n;
const K = 0x5bd1e9955bd1e995n;
const BUCKET_BITS = 8;
const SLOT_BITS = Math.ceil(Math.log2(hashed.length / 0.95));
const SLOTS = 1 << SLOT_BITS;
function words64(name) {
	const b = Buffer.from(name, 'latin1');
	const word = (from, to) => {
		let w = 0n;
		for (let i = from; i < to; i++) w |= BigInt(b[i]) << BigInt(8 * (i - from));
		return w;
	};
	const n = b.length;
	return { w0: word(0, Math.min(8, n)), w1: n > 8 ? word(n - 8, n) : 0n, n };
}
function baseHash({ w0, w1, n }) {
	return ((((w0 * M1) & M64) ^ w1 ^ BigInt(n)) * M2) & M64;
}
const bucketOf = (h) => Number(h >> BigInt(64 - BUCKET_BITS));
const slotOf = (h, d) =>
	Number((((h ^ ((BigInt(d) * K) & M64)) * M1) & M64) >> BigInt(64 - SLOT_BITS));

const hashes = hashed.map((a) => baseHash(words64(a.name)));
const buckets = Array.from({ length: 1 << BUCKET_BITS }, () => []);
hashed.forEach((a, i) => buckets[bucketOf(hashes[i])].push(i));
const disp = Buffer.alloc(1 << BUCKET_BITS);
const slots = new Uint16Array(SLOTS);
const order = [...buckets.keys()].toSorted((a, b) => buckets[b].length - buckets[a].length);
for (const b of order) {
	if (buckets[b].length === 0) continue;
	let d = 0;
	for (; d < 256; d++) {
		const want = buckets[b].map((i) => slotOf(hashes[i], d));
		if (new Set(want).size === want.length && want.every((s) => slots[s] === 0)) {
			buckets[b].forEach((i, j) => (slots[want[j]] = ids.get(hashed[i])));
			break;
		}
	}
	if (d === 256) throw new GeneratorError('atoms.mjs', `bucket ${b} has no displacement`);
	disp[b] = d;
}

// Tree construction's categories (categories.mjs) as one u32 per id: BITS from bit 0, the "in body" start tag rule
// in bits 16-21 and end tag rule in bits 24-31.
const cat = Buffer.alloc(4 * (ordered.length + 1));
const idOf = (name) => {
	const a = ordered.find((x) => x.name === name && x.hashed === (name === name.toLowerCase()));
	if (!a)
		throw new GeneratorError('atoms.mjs', `categories.mjs names ${name}, which names.mjs lacks`);
	return ids.get(a);
};
const orInto = (names, bits) => {
	for (const n of names) {
		const at = 4 * idOf(n);
		cat.writeUInt32LE((cat.readUInt32LE(at) | bits) >>> 0, at);
	}
};
const bitCount = Object.keys(BITS).length;
if (bitCount > 16) {
	throw new GeneratorError('atoms.mjs', `${bitCount} category bits overflow bit 16`);
}
Object.values(BITS).forEach((names, i) => orInto(names, 1 << i));
const groups = (table, shift) => {
	const keys = Object.keys(table);
	const limit = shift === 16 ? 64 : 256;
	if (keys.length >= limit)
		throw new GeneratorError('atoms.mjs', `${keys.length} groups overflow ${limit}`);
	keys.forEach((k, i) => orInto(table[k], (i + 1) * 2 ** shift));
	return keys;
};
const startGroups = groups(BODY_START, 16);
const endGroups = groups(BODY_END, 24);

// Layout at ATOM_BASE: categories (u32 per id), displacement (u8 per bucket), id -> length (u8), id -> flags (u8),
// then the names. Zeroed memory after the data holds two tables the start function (initAtoms) derives, since they
// compress far worse than what they derive from: id -> text end (u16, so an i32 read at id gives start | end << 16),
// summed from the lengths, and slot -> id (u16), from hashing each hashed atom's name.
const text = Buffer.from(ordered.map((a) => a.name).join(''), 'latin1');
const lens = Buffer.from([0, ...ordered.map((a) => a.name.length)]);
if (text.length >= 1 << 16) throw new GeneratorError('atoms.mjs', 'atom text overflows u16 offsets');
const flags = Buffer.from([0, ...ordered.map((a) => a.flags)]);
// initAtoms hashes an id when the one before it has no adjusted spelling, which makes it the unhashed spelling.
ordered.forEach((a, i) => {
	if (a.hashed !== (i === 0 || (ordered[i - 1].flags & 7) === 0)) {
		throw new GeneratorError('atoms.mjs', `${a.name} breaks the hashed-id rule initAtoms relies on`);
	}
});
const AT_CAT = ATOM_BASE;
const AT_DISP = AT_CAT + cat.length;
const AT_LEN = AT_DISP + disp.length;
const AT_FLAGS = AT_LEN + lens.length;
const AT_TEXT = AT_FLAGS + flags.length;
const data = Buffer.concat([cat, disp, lens, flags, text]);
// The derived tables. The offset table has 2 bytes of slack for initAtoms's last i32 store.
const AT_OFF = (AT_TEXT + text.length + 16 + 3) & ~3;
const AT_SLOT = AT_OFF + 2 * (ordered.length + 2) + 2;
if (AT_SLOT + 2 * SLOTS + 8 > ATOM_END) {
	throw new GeneratorError('atoms.mjs', `slot table at ${AT_SLOT} overruns ${ATOM_END}`);
}

const constName = (n) =>
	'A_' +
	n
		.replace(/[-:]/g, '_')
		.replace(/([a-z])([A-Z])/g, '$1_$2')
		.toUpperCase();
let out = `// GENERATED by scripts/gen/atoms.mjs. Do not edit by hand.
// Atom ids for known tag and attribute names; 0 means the name is not an atom. An atom flagged SVG_TAG_ADJ,
// SVG_ATTR_ADJ or MATHML_ATTR_ADJ has its foreign-content spelling as the next id (A_<NAME>_ADJ).
import { getU8, getI32, getI64, setU8, setI32 } from './mem.zena';

export let ATOM_COUNT: i32 = ${ordered.length};
export let AF_SVG_TAG_ADJ: i32 = ${F.SVG_TAG_ADJ};
export let AF_SVG_ATTR_ADJ: i32 = ${F.SVG_ATTR_ADJ};
export let AF_MATHML_ATTR_ADJ: i32 = ${F.MATHML_ATTR_ADJ};
// Bits NS_SHIFT and up of an atom's flags: the namespace of a foreign attribute (1 XLink, 2 XML, 3 XMLNS).
export let AF_NS_SHIFT: i32 = ${F.NS_SHIFT};
`;
out += `// Tree construction categories (scripts/gen/categories.mjs): atomCat(id) & K_<NAME>, and the "in body" rule groups
// (atomCat(id) >> 16) & 63 == BS_<NAME>, atomCat(id) >>> 24 == BE_<NAME>.
`;
Object.keys(BITS).forEach((k, i) => (out += `export let K_${k}: i32 = ${1 << i};\n`));
startGroups.forEach((k, i) => (out += `export let BS_${k}: i32 = ${i + 1};\n`));
endGroups.forEach((k, i) => (out += `export let BE_${k}: i32 = ${i + 1};\n`));
for (const a of ordered) {
	out += `export let ${constName(a.name)}${a.hashed ? '' : '_ADJ'}: i32 = ${ids.get(a)};\n`;
}
out += `
let AT_CAT: i32 = ${AT_CAT};
let AT_DISP: i32 = ${AT_DISP};
let AT_SLOT: i32 = ${AT_SLOT};
let AT_LEN: i32 = ${AT_LEN};
let AT_OFF: i32 = ${AT_OFF};
let AT_FLAGS: i32 = ${AT_FLAGS};
let AT_TEXT: i32 = ${AT_TEXT};

function lowBytes(w: i64, n: i32): i64 {
  if (n >= 8) return w;
  return w & (((1 as i64) << ((n * 8) as i64)) - (1 as i64));
}

// The slot address of the n bytes at p (1 to ${MAX_LEN}), whether or not they name an atom.
function slotAt(p: i32, n: i32): i32 {
  var w1: i64 = 0;
  if (n > 8) w1 = getI64(p + n - 8);
  let h = ((lowBytes(getI64(p), n) * 0x${M1.toString(16)}) ^ w1 ^ (n as i64)) * 0x${M2.toString(16)};
  let d = getU8(AT_DISP + ((h >>> ${64 - BUCKET_BITS}) as i32)) as i64;
  return AT_SLOT + ((((h ^ (d * 0x${K.toString(16)})) * 0x${M1.toString(16)}) >>> ${64 - SLOT_BITS}) as i32) * 2;
}

// Fills the derived tables, once, from engine/rt.wat's start function. Each i32 store into the offset table also
// zeroes the next entry, which the next iteration fills.
export function initAtoms(): void {
  var at = 0;
  var id = 1;
  while (id <= ATOM_COUNT) {
    at = at + getU8(AT_LEN + id);
    setI32(AT_OFF + (id + 1) * 2, at);
    id = id + 1;
  }
  id = 1;
  while (id <= ATOM_COUNT) {
    if ((getU8(AT_FLAGS + id - 1) & 7) == 0) {
      let s = slotAt(atomText(id), atomLen(id));
      setU8(s, id);
      setU8(s + 1, id >> 8);
    }
    id = id + 1;
  }
}

// The atom id of the n lowercase bytes at p, or 0. Reads up to 8 bytes past p + n.
export function atomAt(p: i32, n: i32): i32 {
  if (n > ${MAX_LEN} || n == 0) return 0;
  let w0 = lowBytes(getI64(p), n);
  let id = getI32(slotAt(p, n)) & 0xffff;
  let o = getI32(AT_OFF + id * 2);
  let t = AT_TEXT + (o & 0xffff);
  if ((o >>> 16) - (o & 0xffff) != n) return 0;
  if (lowBytes(getI64(t), n) != w0) return 0;
  var i = 8;
  while (i < n) {
    if (lowBytes(getI64(t + i), n - i) != lowBytes(getI64(p + i), n - i)) return 0;
    i = i + 8;
  }
  return id;
}

export function atomCat(id: i32): i32 {
  return getI32(AT_CAT + id * 4);
}

export function atomFlags(id: i32): i32 {
  return getU8(AT_FLAGS + id);
}

// The address of an atom's name; atomLen gives its length.
export function atomText(id: i32): i32 {
  return AT_TEXT + (getI32(AT_OFF + id * 2) & 0xffff);
}

export function atomLen(id: i32): i32 {
  let o = getI32(AT_OFF + id * 2);
  return (o >>> 16) - (o & 0xffff);
}
`;
fs.writeFileSync(engineFile('atoms.zena'), out);
fs.writeFileSync(
	engineFile('atoms.wat'),
	dataModule({ generator: 'atoms.mjs', base: ATOM_BASE, bytes: data, limit: ATOM_END }),
);
// test/atoms.json is the published id list. Ids only ever get appended, so the old list must be a prefix of the new.
const idFile = new URL('../../test/atoms.json', import.meta.url);
const names = ordered.map((a) => a.name);
const published = fs.existsSync(idFile) ? JSON.parse(fs.readFileSync(idFile, 'utf8')) : [];
const moved = published.findIndex((n, i) => names[i] !== n);
if (moved >= 0) {
	throw new GeneratorError(
		'atoms.mjs',
		`id ${moved + 1} was ${published[moved]}, now ${names[moved]}; append, never insert`,
	);
}
fs.writeFileSync(idFile, JSON.stringify(names) + '\n');
console.info(
	`atoms: ${ordered.length} (${hashed.length} hashed, max ${MAX_LEN} bytes), ${SLOTS} slots, ${data.length} bytes`,
);
