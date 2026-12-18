# Functional style in Java

Precedence: AGENTS.md, then code base practice, then functional style, then
general idiom. Check the Java version of the project first.

## Data
- Use a `record` (Java 16+).
- Use a `sealed interface` with records for a sum type (Java 17+).
- Use an `enum` for a closed set with no data.
- Before 16: final classes with final fields and no setters.
- A variant has only its own fields. No kind flag plus nullable fields.

## Immutability
- Use records, `final`, `List.of` (9+), `List.copyOf` (10+), and
  `Stream.toList()` (16+).
- A record is shallow. Copy list fields with `List.copyOf` in the compact
  constructor.

## Matching
- On Java 21+, use a `switch` expression with patterns and no `default` on a
  sealed type. The compiler then checks it is exhaustive.
- On 17 to 20, use a method for each variant on the sealed type, or
  `instanceof` patterns (16+) with a final `throw` for a bug.

## Errors
- Follow the code base: checked exceptions or a result type.
- Use `Optional` for absence only. Not for errors. Not as a field or a
  parameter.
- Do not discard: an empty `catch`, `catch (Exception e) { return null; }`,
  or an `orElse(default)` that hides a failure.

## Iteration and recursion
- Use streams instead of loops that change state.
- The JVM has no tail-call optimization. Bound the depth, or use a loop.
- For deep mutual recursion, use a loop over a tagged state value. Make it a
  sealed type and match it with an exhaustive `switch` (see Matching).

## Effects (time, randomness, environment)
- Inject a `java.time.Clock`, a random source (`RandomGenerator` on 17+,
  else `java.util.Random`), and config values.
- Do not call `System.currentTimeMillis()` or `System.getenv` inside logic.

## Libraries
- Use vavr or a similar library only if it is a dependency already.
- Never add one. Never propose one.
