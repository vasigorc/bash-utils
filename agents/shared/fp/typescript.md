# Functional style in TypeScript and JavaScript

Precedence: AGENTS.md, then code base practice, then functional style, then
general idiom. Rules marked (types) need TypeScript.

## Data
- (types) Model a choice as a union with a literal `kind` tag. Each variant
  has only its own fields.
- (types) No optional field that is valid for one value of another field.
- (types) Do not return `T | undefined` or `T | null` when the caller must
  act on why the value is absent. Use a variant.
- (types) Parse `unknown` at the boundary. No `as` cast to skip it. No `any`.

## Immutability
- (types) Use `readonly` fields, `ReadonlyArray`, and `as const`.
- Use spread, not mutation: `{ ...x, a: 1 }`, `[...xs, y]`.

## Matching
- (types) `switch` on the tag. End with `const _exhaustive: never = x`, or
  `satisfies never` (TS 4.9+).
- `switch` is a statement. Put it in a small function that returns in each
  `case`. Do not assign a `let` in each branch.
- Use `ts-pattern` `match(...).exhaustive()` only if it is a dependency.

## Errors
- Return the result union of the code base for expected failures. Use
  neverthrow or Effect only if present.
- At the boundary, `catch (err: unknown)` turns the error into a result.
- Do not throw inside `catch` to turn one failure into another when a
  result fits.
- Do not discard: empty `catch {}`, `.catch(() => undefined)`, or
  `catch { return <default> }`.

## Iteration and recursion
- Use `map`, `filter`, `flatMap`, and `reduce`.
- Node and V8 have no tail-call optimization. Bound the depth, or loop.
- For deep mutual recursion, use a loop over a tagged state value. Match it
  with a `switch` on the `kind` field, exhaustively.

## Effects (time, randomness, environment)
- Pass `Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()`,
  and `process.env` values as arguments.

## Libraries
- Use `ts-pattern`, neverthrow, Effect, or a schema library only if it is a
  dependency already. Never add one. Never propose one.
