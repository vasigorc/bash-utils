# Functional style in TypeScript

Precedence: AGENTS.md, then code base practice, then functional style, then
general idiom.

## Data
- Model a choice as a union with a literal `kind` tag. Each variant has only
  its own fields.
- No optional field that is valid for one value of another field.
- Do not return `T | undefined` or `T | null` when the caller must act on
  why the value is absent. Use a variant.
- Parse `unknown` at the boundary. No `as` cast to skip it. No `any`.
- If raw and validated values can be confused, brand the validated type.
  Only its parser casts to the brand.
- Use `satisfies` (TS 4.9+) to check a literal without widening it.
- Avoid type-level tricks that hide intent. Abstract only when necessary.

## Immutability
- Use `readonly` fields, `ReadonlyArray`, and `as const`.
- Use spread, not mutation: `{ ...x, a: 1 }`, `[...xs, y]`.

## Matching
- `switch` on the tag. End with `const _exhaustive: never = x`, or
  `satisfies never` (TS 4.9+).
- `switch` is a statement. Put it in a small function that returns in each
  `case`. Do not assign a `let` in each branch.
- Use `ts-pattern` `match(...).exhaustive()` only if it is a dependency.

## Errors
- Return the result union of the code base for expected failures.
- If fp-ts is a dependency already, use its `Either`, `Option`, and `pipe`.
  Do not mix in a second result type. Its data types are not stack safe.
- At the boundary, `catch (err: unknown)` turns expected errors
  into a result and rethrows the rest. Do not throw inside `catch` to turn
  one failure into another when a result fits.
- Do not discard: empty `catch {}`, `.catch(() => undefined)`, or
  `catch { return <default> }`.

## Iteration and recursion
- Use `map`, `filter`, `flatMap`, and `reduce`.
- For simple work, prefer native `map` and `filter` to `pipe`.
- Node and V8 have no tail-call optimization. Bound the depth, or loop.
- For deep mutual recursion, use a loop over a tagged state value. Match it
  with a `switch` on the `kind` field, exhaustively.

## Effects (time, randomness, environment)
- Pass `Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()`,
  and `process.env` values as arguments.
- Each concurrent promise returns its own value. Merge the values with a pure
  transform after `Promise.all`. Do not mutate an object or array that
  several promises share.

## Libraries
- Use fp-ts, `ts-pattern`, neverthrow, Effect, or a schema library only if
  it is a dependency already. Never add one. Never propose one.
