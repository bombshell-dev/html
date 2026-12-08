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
)
