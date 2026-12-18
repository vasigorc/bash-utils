# Functional style in Rust

Precedence: AGENTS.md, then code base practice, then functional style, then
general idiom.

## Data
- Use structs and enums. Use a named struct, not a tuple, for a record.
- A variant has only its own fields. No kind flag plus `Option` fields.
- Parse raw input into these types at the boundary.

## Immutability
- Bindings are immutable by default. Keep it so.
- A local `mut` inside a pure function is fine.

## Matching
- Match your own enums exhaustively. Use no `_` arm.
- A foreign `#[non_exhaustive]` enum needs a wildcard arm.

## Errors
- Return `Result` for expected failures. Use `panic!` for bugs only.
- A library API returns a typed error enum. Use a `String` error only at a
  CLI edge where no caller matches on it.
- Do not discard an error: `unwrap_or`, `map_or`, `unwrap_or_default`, or
  `.ok()` on a `Result`. If the contract gives a default for one failure,
  match that error and return the others.

## Iteration and recursion
- Use iterator combinators: `map`, `filter`, `fold`.
- Stable Rust has no tail-call optimization (`become` is nightly only).
  Bound the depth, or use a loop.
- If `tailcall` is a dependency, `#[tailcall]` with `tailcall::call!` is
  stack-safe, also for mutual recursion. Limits on stable Rust: no `?` in
  the function, no trait methods, no `async fn`, no `const fn`.
- For deep non-tail recursion (a tree walk, a branching search), keep the
  work stack in a struct that implements `Iterator`. Callers can then use
  `max_by`, `filter`, and `take`.
- For mutual recursion without `tailcall`, use an enum step, `Done(T)` or
  `More(state)`, and drive it with a loop. Do not use `Box<dyn FnOnce>`
  steps: each step allocates.

## Effects (time, randomness, environment)
- Pass the clock value, a random source, and config as arguments.
- Do not call `Instant::now()` or `std::env::var` inside logic.

## Libraries
- Use a crate such as `tailcall` only if it is in `Cargo.toml` already.
- Never add a functional crate. Never propose one.
