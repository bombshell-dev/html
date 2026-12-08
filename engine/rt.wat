;; The parse's failure path, which zena cannot express without a String-carrying Error and the exnref try_table
;; encoding (docs/zena-compiler-issues.md). engine/*.zena imports these functions from "rt"; scripts/build.sh merges
;; this module into the build and then drops its exports, so each import becomes a direct call.
(module
  (import "engine" "memory" (memory 1))
  ;; The body of a parse (engine/main-html.zena), run under rt_guard.
  (import "engine" "rt_body" (func $body (param i32 i32 i32) (result i32)))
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
)
