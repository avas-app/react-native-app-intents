# Report: #19 confirmation before an intent runs

## Changed

- `ios.appIntent.confirmation: { prompt: LocalizedText }` (src/core/intent.ts), validated in validation.ts (non-empty; every `{param}` in every locale must name a real param, `{obj.field}` for nested).
- New generic template helper src/core/template.ts (`parseTemplate`, `collectLocalizedTemplatePlaceholders`, `toPositionalFormat`) for reuse by #17.
- generate.ts: `swiftTemplateExpression` on the strings table (stores `%1$@` formats, translated per locale), `renderSwiftConfirmationLines` (only change inside perform() is one spread line), a conditional `reactNativeAppIntentsFormat` Swift helper, Android warning diagnostic.
- README note. Tests: packages/react-native/test/confirmation.test.ts.

## Tests

`heavy bun test` 145 pass / 1 skip / 0 fail; typecheck, lint, format clean.

## Decisions

- Uses `try await requestConfirmation(result: .result(dialog: ...))` (iOS 16 overload, no `#available` needed). The iOS 18 `conditions:` overload was not used.
- Placeholders are name-based (`{amount}`); optional params format as empty text; dates use `.formatted(date: .abbreviated, time: .shortened)`; entity params use `displayRepresentation.title`.
- Prompt is always formatted via `String(format:)`, so `%` is escaped as `%%`.
- Android warning is a codegen diagnostic, shown only when the intent also has `android.appAction`/`appFunction`.
- Tests assert on generated text; no snapshot fixture file was added.

## Untested

- Swift not compiled (no swiftc); the `requestConfirmation(result: .result(dialog:))` inference and `String(localized:)` use need an Xcode build.
- Siri / Shortcuts decline behavior and localized prompt on a real iPhone.
