# What the Claude review looks for

Rules for the automatic review in `.github/workflows/claude-review.yml`. `AGENTS.md` describes the code and its conventions: read its Safety section when a change touches vehicle commands.

## Report

Real bugs that this pull request adds or leaves in the lines it changes, most serious first:

1. **Vehicle safety.**
   - A command, mode number, aux function or motor number that isn't taken from `autopilot::Kind`, or that means something else on another vehicle type or autopilot.
   - A command that can reach the wrong vehicle, reach several, or be sent twice: a missing `expect` / `for_vehicle`, an active vehicle that can change halfway.
   - An action while armed that skips `guard()` or its confirmation. A stop, Return, disarm or cancel that can be lost, blocked or hidden.
   - Parameters written in the wrong unit, under a renamed name without its conversion, or without being noted as an edit.
   - Something shown as true that isn't: old telemetry as live, a failed write as saved, a wrong unit, altitude reference or sign.
2. **Isolation and security.** A user reaching a drone that isn't theirs over a link, a view-only link that can send, a plugin that gets past its permissions or the command gate, unsigned or unchecked downloads and updates, secrets in settings files or logs, a workflow that gives secrets to code from a pull request.
3. **Lost data or connection.** A link that isn't reopened, a log, plan or setting that is lost or overwritten, a migration that drops what the user had.
4. **Crashes and hangs.** Panics on input from a vehicle, file or network, deadlocks, a blocked UI thread, memory or CPU use that grows over hours.
5. **Ordinary bugs.** Wrong logic, race conditions, an effect or listener that isn't cleaned up, a feature that works on one map or in one window but not the others, a user-visible string outside i18next.

## Leave out

- Style, naming, formatting, and "consider" or "might be nicer" remarks.
- Missing tests, unless something that reaches the vehicle changed without one.
- Problems in code this pull request doesn't touch, unless the change makes them reachable.
- Anything the compiler, Clippy, the type check or the tests in CI already catch, such as a missing translation key.
- Guesses. If you can't name the input or state that makes it fail, don't report it.

No findings is a good result. Say so and stop.
