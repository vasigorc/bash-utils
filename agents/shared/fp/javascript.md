# Functional style in JavaScript

Precedence: AGENTS.md, then code base practice, then functional style, then
general idiom. For type-checked JavaScript, the typescript.md rules apply
through JSDoc: TypeScript syntax is a syntax error in a `.js` file.

## Data
- Parse raw input at the boundary into one documented shape.
- Model a choice with a `kind` tag. Each variant has only its own fields.
- When the caller must act on why a value is absent, use a variant.
- Use JSDoc types only if the code base has them.

## Immutability
- Use spread, not mutation: `{ ...x, a: 1 }`, `[...xs, y]`.
- Use `toSorted`, `toReversed`, and `with` (Node 20+), not `sort` or
  `reverse` on an input. Before Node 20, copy first: `[...xs].sort()`.
- `Object.freeze` is shallow.

## Matching
- `switch` on the `kind` field. Put it in a small function that returns in
  each `case`. Do not assign a `let` in each branch.
- For a boolean `ok`, use `if (!res.ok) return ...`, not `switch`.
- No compiler checks exhaustiveness. For your own tags, `default` throws.

## Errors
- Return `{ ok: true, value }` or `{ ok: false, error }` for expected
  failures, unless the code base has its own result shape. Throw for bugs.
- At the boundary, `catch` turns an expected error into a result. Match it
  by code, such as `err?.code === 'ENOENT'`, or by `instanceof` if it has no
  code. Rethrow every other error.
- Do not throw inside `catch` to turn one failure into another when a
  result fits.
- When you wrap, use `new Error(msg, { cause: err })` (Node 16.9+).
- Do not discard: empty `catch {}`, `.catch(() => undefined)`, or
  `catch { return <default> }`.
- Leave no promise without a handler: `await` it or return it.
- Use `Promise.allSettled` when each failure matters. Handle each rejection.

## Iteration and recursion
- Use `map`, `filter`, `flatMap`, and `reduce`.
- Node has no tail-call optimization. Bound the depth, or loop.
- For deep mutual recursion, use a loop over a tagged state value. Match it
  with a `switch` on the `kind` field. The `default` throws.

## Effects (time, randomness, environment)
- Pass `Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()`,
  and `process.env` values as arguments.
- Do no I/O at import time. Do not export a mutable `let`.
- Each concurrent promise returns its own value. Merge the values with a pure
  transform after `Promise.all`. Do not mutate an object or array that
  several promises share. Limit concurrency on large lists.

## Libraries
- Use an FP library only if it is a dependency already.
- Never add one. Never propose one.
