# Functional style in Ruby

Precedence: AGENTS.md, then code base practice, then functional style, then
general idiom.

## Data
- Use `Data.define` (Ruby 3.2+). Before 3.2, use a frozen
  `Struct.new(..., keyword_init: true)`.
- Where the code base uses Sorbet, use `T::Struct` with `const` fields and
  `T::Enum`.
- A variant has only its own fields. No kind flag plus nilable fields.

## Immutability
- Freeze values. Return new objects. Do not change an argument.

## Matching
- Use `case`/`in` pattern matching (Ruby 3.0+) if the Ruby version of the
  code base allows it. Before that, use `case`/`when` on a tag.
- End a `case`/`when` on your own tags with `else raise` for a bug. A
  `case`/`in` with no match already raises `NoMatchingPatternError`.

## Errors
- Return a typed outcome if the code base has that pattern. Raise for bugs.
- Do not use a bare `rescue` with a default value. It discards the error.
- Rescue only at the boundary. Rescue a named error class, not `StandardError`.

## Iteration and recursion
- Use `map`, `select`, `reduce`, and `each_with_object` over mutation.
- MRI has no tail-call optimization. The option is off by default. Do not
  turn it on. Bound the depth, or use a loop.
- For deep mutual recursion, use a loop over a tagged state value. Match it
  with `case`/`in`, which raises when no pattern fits (see Matching).

## Effects (time, randomness, environment)
- Pass the time, a `Random` object, and `ENV` values as arguments.
- Do not call `Time.now`, `rand`, or `ENV` inside logic.

## Libraries
- Use dry-rb (`dry-monads`, `dry-struct`) only if it is in the `Gemfile`
  already.
- Never add a functional gem. Never propose one.
