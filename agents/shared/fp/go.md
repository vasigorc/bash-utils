# Functional style in Go

Precedence: AGENTS.md, then code base practice, then functional style, then
general idiom.

## Data
- Use named struct types for records.
- Variants with no data: typed `iota` constants.
- Variants with their own fields: a sealed interface (an unexported marker
  method), one struct per variant, and a type switch.

## Immutability
- Prefer value types. Return new values where it is practical.
- Do not export mutable package variables.

## Matching
- Go does not check that a switch is exhaustive. The `default` branch
  returns an error, or panics for a bug.
- Use linters only if the code base runs them: `exhaustive` for `iota`
  switches, `go-check-sumtype` for sealed-interface type switches.

## Errors
- Return `error` values. Wrap with `fmt.Errorf("...: %w", err)`. Test with
  `errors.Is` and `errors.As`.
- Use `(T, bool)` for plain absence and `(T, error)` for failure. Never
  return `(nil, nil)` when the caller cannot tell absence from success.
- Do not discard: `_ =` on an error, or `if err != nil { return nil }`
  with no reason. Use `panic` for bugs only.

## Iteration and recursion
- A plain `for range` loop is the idiom.
- Use `slices` and `maps` (Go 1.21+) and `iter` (Go 1.23+) only if the Go
  version of the module allows it.
- Do not write generic Map or Filter helpers unless the code base has them.
- Go has no tail-call optimization. Bound the depth, or use a loop.
- For deep mutual recursion, use a loop over a tagged state value. Match it
  with a type switch. Its `default` returns an error, or panics for a bug
  (see Matching).

## Effects (time, randomness, environment)
- Put `context.Context` first.
- Pass a `time.Time`, a clock function or interface, a random source, and
  config values. Do not call `time.Now()` or `os.Getenv` inside logic.

## Libraries
- Use `samber/lo` or a similar package only if it is in `go.mod` already.
- Never add one. Never propose one.
