# What the Claude review looks for

Rules for the automatic review in `.github/workflows/claude-review.yml`. `AGENTS.md` describes the code and its conventions: read its Safety section when a change touches vehicle commands.

## Report

Everything that goes wrong because of this pull request, or that it leaves wrong in the code it changes. Most serious first:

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
6. **Odd behaviour.** What a user would call wrong or confusing: a control that is hidden, covered or cut off, a state that stays after it should be gone, a message that says something else than what happened, a setting that has no effect, a case the author's description promises but the code doesn't do.
7. **Missing tests.** New logic with branches, parsing, sums or timing that no test covers, and a test that would still pass if the code were broken. Name the case to test. One finding for each piece of logic, not one for each function.

## Sure or maybe

Mark every finding:

- **sure**: you followed the code and can name the input, state or order of events that makes it fail.
- **maybe**: it looks wrong and the failure is realistic, but it depends on something you couldn't check here, such as timing, what a device answers, or a library's behaviour. Say what it depends on.

Report both. A maybe costs the author a minute, a missed bug reaches a user. Leave a maybe out only when you looked and found the code that prevents it.

## Where the bugs usually are

Go through this list for each changed piece of code before you finish:

- Two things at once: a switch, disconnect, unmount, retry or second click while a call is waiting. An old answer that overwrites a newer one. A check and the action it guards with something in between.
- The second one: another vehicle, drone, link, window, tab, user or camera that shares the same record, id, port or cache.
- After it fails: a flag that was cleared before the work succeeded, a half-written file, a retry that never happens, a wait without a limit.
- The edges: empty, zero, none, negative, the first and the last, the largest value of the type, a missing field, a wrap at 360 or 180 degrees, whole numbers compared with a tolerance.
- The other places: every other caller, list, platform, screen size, language direction and layout that needs the same change. Search for them.
- What was there before: something the old code did that the new code no longer does.

## Leave out

- Style, naming, formatting, and "consider" or "might be nicer" remarks.
- Problems in code this pull request doesn't touch, unless the change makes them reachable.
- Anything the compiler, Clippy, the type check or the existing tests in CI already catch, such as a missing translation key.
