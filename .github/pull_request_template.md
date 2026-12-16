## What and why

<!-- What does this change, and why? Link the issue: "Closes #123". -->

## How it was tested

<!-- Unit tests, Demo mode, SITL, real hardware? -->

## Screenshots

<!-- For UI changes. Delete if not relevant. -->

## Checklist

- [ ] The PR title is a conventional commit in the imperative (`feat: ...`, `fix: ...`), since it becomes the release note
- [ ] `cargo fmt`, Clippy, `npm run typecheck` and the tests pass locally
- [ ] New UI strings are in `app/src/locales/en.json` and translated in every other language (`locales.test.ts` checks)
- [ ] Commands sent to a vehicle are picked per vehicle type and go through the safety guard
- [ ] No personal data, credentials or code copied from other ground control stations
