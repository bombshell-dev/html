;; Instructions zena has no intrinsic for, as functions engine/*.zena imports from "rt". scripts/build.sh merges this
;; module into the build and then drops its exports, so each import becomes a direct call that wasm-opt inlines.
(module
  (import "engine" "memory" (memory 1))
  ;; The body of a parse (engine/main-html.zena), run under rt_guard.
  (import "engine" "rt_body" (func $body (param i32 i32 i32) (result i32)))
  ;; Fills the tables computed from the static data (engine/main-html.zena), once, at instantiation.
  (import "engine" "rt_init" (func $init))
  (func $start (call $init))
  (start $start)
  (tag $fail (param i32))
  ;; Ends the parse with a nonzero status: engine/token.zena when memory runs out, engine/oplog.zena when a budget
  ;; is spent. It unwinds to rt_guard, so no caller needs a failure path, and the next parse resets all the state the
  ;; unwound one left.
  (func (export "rt_fail") (param $status i32)
    (throw $fail (local.get $status)))
  ;; Runs the parse body and returns its status, or the status rt_fail threw.
  (func (export "rt_guard") (param $len i32) (param $context i32) (param $flags i32) (result i32)
    (try (result i32)
      (do (call $body (local.get $len) (local.get $context) (local.get $flags)))
      (catch $fail)))
  ;; memmove: the ranges may overlap.
  (func (export "rt_move") (param $dst i32) (param $src i32) (param $len i32)
    (memory.copy (local.get $dst) (local.get $src) (local.get $len)))
  (func (export "rt_rotl") (param $x i64) (param $n i64) (result i64)
    (i64.rotl (local.get $x) (local.get $n)))
  ;; memset: tree construction empties its index tables with 0xff bytes, which read as -1 words.
  (func (export "rt_fill") (param $dst i32) (param $byte i32) (param $len i32)
    (memory.fill (local.get $dst) (local.get $byte) (local.get $len)))
  ;; Copies len bytes from src to dst, which do not overlap or have dst below src. Up to 16 bytes go as one
  ;; unaligned v128, which writes up to 15 bytes past dst + len (the arena keeps that slack) and reads up to 15 past
  ;; src + len; V8 compiles memory.copy to a runtime call, which dominates for the short runs the builder appends.
  (func (export "rt_copy") (param $dst i32) (param $src i32) (param $len i32)
    (if (i32.le_u (local.get $len) (i32.const 16))
      (then (v128.store align=1 (local.get $dst) (v128.load align=1 (local.get $src))))
      (else (memory.copy (local.get $dst) (local.get $src) (local.get $len)))))
  ;; The first address in [a, b) whose byte is in the stop set at $t, else b; 16 bytes per step. $t holds two
  ;; 16-byte tables (low nibble, then high nibble), and byte x is in the set when lo[x & 15] & hi[x >> 4] != 0
  ;; (scripts/gen/chartable.mjs). Reads up to 15 bytes past b (the input buffer's slack), and clamps a match found
  ;; there to b.
  (func (export "rt_scan") (param $a i32) (param $b i32) (param $t i32) (result i32)
    (local $lo v128) (local $hi v128) (local $v v128) (local $m i32)
    (local.set $lo (v128.load (local.get $t)))
    (local.set $hi (v128.load offset=16 (local.get $t)))
    (block $done
      (loop $l
        (br_if $done (i32.ge_u (local.get $a) (local.get $b)))
        (local.set $v (v128.load align=1 (local.get $a)))
        (local.set $m (i8x16.bitmask (i8x16.ne
          (v128.and
            (i8x16.swizzle (local.get $lo) (v128.and (local.get $v) (v128.const i8x16 15 15 15 15 15 15 15 15 15 15 15 15 15 15 15 15)))
            (i8x16.swizzle (local.get $hi) (i8x16.shr_u (local.get $v) (i32.const 4))))
          (v128.const i64x2 0 0))))
        (if (local.get $m)
          (then
            (local.set $a (i32.add (local.get $a) (i32.ctz (local.get $m))))
            (return (select (local.get $a) (local.get $b) (i32.lt_u (local.get $a) (local.get $b))))))
        (local.set $a (i32.add (local.get $a) (i32.const 16)))
        (br $l)))
    (local.get $b))
)
