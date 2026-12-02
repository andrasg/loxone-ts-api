# Breaking changes in 3.0.0

Changes to the public surface from v2.3.0 to v3.0.0, based on the published type declarations and the sources of both versions.

## Imports

- The package entry point is `dist/index.js` instead of `dist/LoxoneClient.js`. The default export is removed:

  ```ts
  // 2.3.0
  import LoxoneClient from 'loxone-ts-api';
  // 3.0.0
  import { LoxoneClient } from 'loxone-ts-api';
  ```

- Deep imports from `loxone-ts-api/dist/...` are no longer possible. The package defines an `exports` map, import from the package root or one of its subpaths instead:

  | 2.3.0                                                                                        | 3.0.0                     |
  | -------------------------------------------------------------------------------------------- | ------------------------- |
  | `LoxoneClient.js`, `LoxoneClientEvents.js`, `LoxoneClientOptions.js`, `LoxoneClientState.js` | `loxone-ts-api`           |
  | `LoxoneMfaCodeProvider.js`                                                                   | `loxone-ts-api`           |
  | `LoxoneAuthError.js`                                                                         | `loxone-ts-api/errors`    |
  | `LoxoneEvents/...`                                                                           | `loxone-ts-api/events`    |
  | `Structure/...`                                                                              | `loxone-ts-api/structure` |
  | `WebSocketMessages/...`                                                                      | `loxone-ts-api/messages`  |
  | `Services/NetworkAdapter.js`, `Services/RecordingNetworkAdapter.js`                          | `loxone-ts-api/network`   |

  The other files, e.g. `Services/AddressResolver.js`, are internal. Subpath imports need `moduleResolution` set to `node16`, `nodenext` or `bundler`.

  ```ts
  // 2.3.0
  import LoxoneValueEvent from 'loxone-ts-api/dist/LoxoneEvents/LoxoneValueEvent.js';
  // 3.0.0
  import { LoxoneValueEvent } from 'loxone-ts-api/events';
  ```

- `LoxoneEnrichableEvent` is renamed to `LoxoneStateEvent`.

## `LoxoneClient`

- `client.auth` is removed. Use `client.token` and `client.tokenValidUntil`; `checkToken()` and `refreshToken()` are unchanged.
- `disconnect(preserveToken?: boolean)` is replaced by `disconnect({ killToken?: boolean })`, with the opposite meaning: `disconnect(true)` becomes `disconnect({ killToken: false })`, `disconnect(false)` becomes `disconnect({ killToken: true })`.
- `client.options` is `readonly` and typed `ResolvedLoxoneClientOptions`, the options with defaults applied.
- `structureFile` and `getStructureFile()` are typed `StructureFile` instead of `any`.
- `find()`:
  - no longer prints a table, use `describe()` to print its results;
  - no longer connects and disconnects by itself. Downloading the structure requires a `ready` client, otherwise it rejects with `LoxoneStateError`. Call `connect()` first unless the structure is already parsed or `structureFile` is set.
- `connect()` rejects when retrying can't succeed: with `LoxoneAuthError` for non-retryable authentication errors, and with `UnsupportedFirmwareError`. In 2.3.0 it resolved. Other failures still resolve and are retried indefinitely in the background.

## Client events

Event names are camelCase:

| 2.3.0                   | 3.0.0                  |
| ----------------------- | ---------------------- |
| `event_value`           | `valueEvent`           |
| `event_text`            | `textEvent`            |
| `event_daytimer`        | `dayTimerEvent`        |
| `event_weather`         | `weatherEvent`         |
| `text_message`          | `textMessage`          |
| `file_message`          | `fileMessage`          |
| `authentication_failed` | `authenticationFailed` |

## `LoxoneClientState`

`LoxoneClientState` is a const object and a string union type instead of an enum. `LoxoneClientState.ready` still works, and states can be compared to strings, e.g. `client.state === 'ready'`.

## Event classes

- All fields are `readonly`.
- `isEnriched` is removed, check `event.state` instead. The state is resolved when the event is received.
- `data_length()` is renamed to `dataLength()`, `UUID.data_length` to `UUID.dataLength`. `UUID.stringValue` and `UUID.dataLength` are `readonly`.
- `toString()` no longer contains ANSI color codes, use `formatEvent()` for colored output.
- `toString()` is implemented by `LoxoneEvent` as `"<path> = <value>"`, subclasses implement the new abstract `valueString()` instead. Custom event subclasses must be updated.
- The `toString()` text of day timer and weather events changed, e.g. `LoxoneDayTimerEvent: uuid=<uuid>, defValue=…, entries=…` becomes `<uuid> = defValue=…, entries=…`.

## Options

`LoxoneClientOptions` is an interface with all fields optional instead of a class, `new LoxoneClientOptions()` no longer works. Pass a plain object to the `LoxoneClient` constructor.

## Structure

- `Control.structureSection` is typed `StructureFileControl` instead of `any`. Fields that are not modelled are `unknown`. `details` is typed `Record<string, unknown> | undefined`, so `control.structureSection.details?.min` compiles, but its values must be checked before use.
- `parseStructureFile()` clears `controls`, `states` and `rooms` and refills them, instead of adding to them. Controls in nested subcontrols are included.
- A failed parse leaves the collections empty. In 2.3.0 they kept whatever was added before the failure.

## Errors

- All errors thrown by the client extend `LoxoneError`, including `LoxoneAuthError` and `LoxoneControlError`.
- Public methods reject with `LoxoneError`s as is instead of wrapping them in an `Error("Could not …")`. Other errors are still wrapped, with the original as `cause`.
- Calls in a wrong state reject with `LoxoneStateError`, unanswered commands with `LoxoneTimeoutError`.
- The hint that no `mfaCodeProvider` is configured is only added to the `mfaRequired` error when the Miniserver waits for a login code.
