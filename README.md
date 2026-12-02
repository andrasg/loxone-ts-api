# loxone-ts-api

A Node module written in TypeScript for facilitating communication with Loxone Miniservers. Communication is done using http and WebSockets.

Tested on Gen.1 and Gen.2 Miniservers, including support for Remote Connect.

## Key featrues

- Connects to the Loxone Miniserver via WebSocket
  - Support for both Gen.1 and Gen.2 Miniservers
  - Support for token-based auth, token refresh and token invalidation
  - Supports MFA login
  - Supports automatic reconnect
  - Automatically maintains connection upon disconnect or error
  - Supports determining Miniserver address via Loxone RemoteConnect
  - Optionally switches from a remote to the local connection
- Event emitting
  - emits events on key connection events
  - emits events for message received
  - ability to filter events to specific UUIDs
- Loxone structure file parsing
  - Ability to read and parse structure file
  - Provides rich TypeScript classes representing Loxone rooms, controls and states
  - Supplies rich event context for each event (value or text update)
- Control any Loxone control
  - Supports websocket-based control of any Loxone control
- Nerdy stuff
  - Fully typed TypeScript objects, avoiding the `any` type
  - Implemented with async/await - code waits for async websocket response message before returning
  - This package is used as the foundation of `matterbridge-loxone`

### Structure file parsing

After calling `LoxoneClient.parseStructureFile()`, the client will read the `LoxAPP3.json` and parse all rooms, their available controls and states associated. These can be read on the client object through the `rooms`, `controls` and `states` collections.
Value and text events received afterwards carry their `State` in `event.state`, with details about the state, its control and the room the control is in.

### Finding controls and states

```ts
await client.connect();
const { controls, states } = await client.find('controlname');
```

Returns the controls and states whose category, room, control path or state name match. Use `LoxoneClient.describe()` to print them. Downloading the structure requires a connected and authenticated client, see `LoxoneClient.find()` in the API docs.

### Watchlist

By default the client will emit all events received via websocket. You can add state UUIDs to the watchlist by calling `LoxoneClient.addUuidToWatchList(uuid)`. Upon adding items to the watchlist, the client will only log and emit events received for the watched UUIDs, including day timer and weather events.

### Local connection

With `preferLocalConnection: true`, a client connecting remotely, e.g. via its serial number, switches to the Miniserver's local address once authenticated, using the current token. If the local address cannot be reached, it stays on the remote connection. See [Switching to the local address](API.md#switching-to-the-local-address) for details.

```ts
const client = new LoxoneClient('AA:BB:CC:DD:EE:FF', 'user', 'pass', { preferLocalConnection: true });
```

### Error handling

The client tries to maintain the connection with the Miniserver even when network interruptions occur. Errors in command calls should not make the client crash.
Await command calls inside `try`/`catch` or handle their promise rejections. In particular,
`control()` rejects failed Miniserver responses.

## Requirements

Requires a Loxone Miniserver with firmware version 11.2 or higher. `connect()` refuses older firmware, setting the state to `error` and rejecting with `UnsupportedFirmwareError`.

## Authentication

Uses token authentication with the Miniserver. Automatically attempts token refresh before expiry, also for a token passed to `connect({ token })`. The client emits [`tokenChanged`](EVENTS.md) for every acquired or renewed token, and `tokenExpired` if a token expires.

`clientOptions.tokenType` selects the token permission requested from the Miniserver: `"web"` (default, short lived) or `"app"` (long lived, lasts for weeks).

### Token persistence

Token persistence is disabled by default. Set `clientOptions.tokenPersistenceEnabled` to `true` to store the token on disk using [node-persist-manager](https://www.npmjs.com/package/node-persist-manager) and reuse it on subsequent connections, instead of acquiring a new token every time. Tokens are stored per Miniserver serial number, username and token type, so connecting to the same Miniserver by another address (e.g. its local IP, hostname or serial number) reuses the token. A token supplied to `connect({ token })` is persisted too. They are kept in `clientOptions.tokenPersistencePath` (defaults to `.loxone-ts-api` in the current working directory). The folder contains credentials and is created with `0700` permissions.

> Tokens are stored cleartext on disk

When persistence is enabled:

- `connect()` authenticates with the persisted token if it is still valid, otherwise (expired or rejected) it acquires a new one
- acquired and refreshed tokens are written to the store
- `disconnect()` does not invalidate the token, unless `disconnect({ killToken: true })` is called explicitly, which kills the token and removes it from the store

```ts
const client = new LoxoneClient('192.168.1.253:80', 'user', 'pass', {
  tokenType: 'app',
  tokenPersistenceEnabled: true,
});
```

### Authentication errors

When the Miniserver rejects authentication, the client emits an `authenticationFailed` event with a `LoxoneAuthError`. Unless its kind is `failed`, which is retried, `connect()` also sets the state to `error` and rejects with the error. It exposes the response `code`, `reason`, the Multi-Factor Authentication details in `otp` and one of the following `kind`s:

| kind                     | cause                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| `invalidCredentials`     | wrong username or password (401), or the supplied token is invalid                        |
| `passwordChangeRequired` | the user has to set a new password first (401 with reason `pwdChangeRequired`, 17.3+)     |
| `mfaRequired`            | the user requires a Multi-Factor Authentication login code sent by email (460-466, 17.2+) |
| `passwordLoginRefused`   | password-only login refused, a token is needed (467)                                      |
| `failed`                 | any other failure, e.g. the Miniserver is starting                                        |

Password changes are not supported by the client. Login codes are supported with the `mfaCodeProvider` option, see [Multi-Factor Authentication](#multi-factor-authentication). Without it, a user requiring a login code can still authenticate with an existing token (supplied to `connect()` or persisted), as token logins never need a code. Otherwise, when the Miniserver sends a login code, the `mfaRequired` error notes that no `mfaCodeProvider` is configured.

Only `failed` errors are retried by auto-reconnect. For all other kinds nothing is retried until `connect()` is called again, since retrying can't succeed and repeated failed logins may get the user blocked.

```ts
client.on('authenticationFailed', (error) => {
  log.error(`${error.kind}: ${error.message}`);
});
```

### Multi-Factor Authentication

Since Config 17.2 users can require a login code that the Miniserver sends by email when a token is acquired with the password. Set `clientOptions.mfaCodeProvider` to supply it. When the Miniserver asks for a code (460) or rejects a code (463-465), `connect()` closes the websocket (without emitting `disconnected`), sets the state to `waitingForMfaCode` and calls the provider. Once it resolves with the code, `connect()` acquires the token with it on a new websocket, going back to `authenticating`. The states are `connecting`, `connected`, `authenticating`, `waitingForMfaCode`, `authenticating` (once per code), `authenticated` and `ready`. Reconnecting later reuses the token, so the code is asked for once.

The provider receives the Miniserver `address` and `username`, the masked email address (`to`), the code `length`, `attemptsLeft` after a wrong code, the `expiresAt` time taken from the Miniserver's `expiresIn` (10 minutes by default), an `AbortSignal`, the `LoxoneAuthError` asking for the code (`error`) and a `log` function writing to the client log. The signal is aborted when the code expires or `disconnect()` is called. An expired code, or a provider that rejects or returns an invalid code, fails with an `mfaRequired` `LoxoneAuthError`, which is not retried. When `disconnect()` stops waiting, `connect()` rejects with `LoxoneAbortError`.

`fileMfaCodeProvider(path)` waits for the code to be written to a file, useful for headless setups like Docker. It removes any existing file before waiting, so a stale code is never used, and removes the file once read. The file is checked every second, or every `pollIntervalMs` passed as `fileMfaCodeProvider(path, { pollIntervalMs })`:

```ts
import { LoxoneClient, fileMfaCodeProvider } from 'loxone-ts-api';

const client = new LoxoneClient('192.168.1.253:80', 'user', 'pass', {
  tokenType: 'app',
  tokenPersistenceEnabled: true,
  mfaCodeProvider: fileMfaCodeProvider('/data/mfa-code'),
});
```

```sh
docker exec my-container sh -c 'echo 123456 > /data/mfa-code'
```

`consoleMfaCodeProvider()` prompts for the code on the command line, useful for interactive scripts. It prompts again until a valid code is entered and stops waiting when the code expires, `disconnect()` is called or the input ends. It reads from `process.stdin` and writes to `process.stdout` unless other `input` and `output` streams are passed:

```ts
import { LoxoneClient, consoleMfaCodeProvider } from 'loxone-ts-api';

const client = new LoxoneClient('192.168.1.253:80', 'user', 'pass', {
  mfaCodeProvider: consoleMfaCodeProvider(),
});
```

A custom provider is an async function resolving with the code:

```ts
const mfaCodeProvider = async ({ to, signal }) => fetchCodeFromSomewhere(to, signal);
```

Enable token persistence along with it, so a code is only needed when no valid token is stored.

## Usage examples

```ts
import { LoxoneClient } from 'loxone-ts-api';
import { AnsiLogger, TimestampFormat } from 'node-ansi-logger';

let log = new AnsiLogger({ logName: 'workbench', logTimestampFormat: TimestampFormat.TIME_MILLIS });

// instantiate the client
let client = new LoxoneClient('192.168.1.253:80', 'user', 'pass');

// alternatively use MAC address to use Loxone Remote Connect or CloudDNS
let client = new LoxoneClient('AA:BB:CC:DD:EE:FF', 'user', 'pass');

// sets log level to debug for more verbose logging
client.setLogLevel('debug');

// subscribe to basic events
client.on('disconnected', () => {
  log.warn('Loxone client disconnected');
});
client.on('authenticationFailed', (error) => {
  log.error(`Loxone authentication failed: ${error.message}`, error);
});

// connects, resolves once the client is ready
await client.connect();

// gets acquired token
const token = client.token;

// disconnects and skips invalidation of token
await client.disconnect({ killToken: false });

// uses supplied token for auth instead of acquiring a new one, it is refreshed automatically
await client.connect({ token });
// stores every acquired or renewed token, e.g. its refreshes, or a new one when the supplied one was rejected
client.on('tokenChanged', (newToken, validUntil) => saveToken(newToken, validUntil));

// sets a switch to on
await client.control('90f7abe3-8772-476d-b1dd-a5c1c4cf1ed9', 'on');

// subscribe to Loxone value updates
client.on('valueEvent', (event) => {
  log.info(`Received value event: ${event.uuid.stringValue}`);
  log.info(`  Room: ${event.state?.parentControl?.room?.name}`);
  log.info(`  Control: ${event.state?.parentControl?.name}`);
  log.info(`  State: ${event.state?.name}`);
  log.info(`  Event path: ${event.toPath()}`);
  log.info(`  Full event: ${event.toString()}`);
});

// initiates streaming of events
await client.enableUpdates();

// disconnects and kills token, it is only killed when requested explicitly
await client.disconnect({ killToken: true });
```

This will yield a log output similar to:

```
...
[09:04:59.568] [LoxoneClient] Loxone event: Not Assigned/Control/Subcontrol/total = 2446.4848200150127
[09:04:59.568] [workbench] Received value event: 1cc4333c-02c9-60ec-05ff6d4c46418939
[09:04:59.569] [workbench]   Room: Not Assigned
[09:04:59.569] [workbench]   Control: Control/Subcontrol
[09:04:59.569] [workbench]   State: total
[09:04:59.570] [workbench]   Event path: Not Assigned/Control/Subcontrol/total
[09:04:59.570] [workbench]   Full event: Not Assigned/Control/Subcontrol/total = 2446.4848200150127
...
```

`toString()` and `toPath()` of events return plain text. Use `formatEvent(event)` for the colored representation the client logs.

## Upgrading to 3.0

See [BREAKING-CHANGES-3.0.md](BREAKING-CHANGES-3.0.md) for the complete list of breaking changes since 2.3.0.

- Import `LoxoneClient` from the package root, and the other classes from the subpath of their area, e.g. `import { LoxoneAuthError } from 'loxone-ts-api/errors'`. The default export is removed, and `LoxoneClient.js` no longer re-exports the errors and MFA code providers. Deep imports from `loxone-ts-api/dist/...` are no longer possible, see [Imports](API.md#imports).
- Client events are camelCase: `event_value`, `event_text`, `event_daytimer`, `event_weather`, `text_message`, `file_message` and `authentication_failed` are renamed to `valueEvent`, `textEvent`, `dayTimerEvent`, `weatherEvent`, `textMessage`, `fileMessage` and `authenticationFailed`.
- `client.auth` is removed, use `client.token` and `client.tokenValidUntil`. `checkToken()` is unchanged, `refreshToken()` now resolves with the new token, and rejects for an expired token instead of acquiring a new one.
- `disconnect(preserveToken)` becomes `disconnect({ killToken })`, with the opposite meaning: `disconnect(true)` is `disconnect({ killToken: false })`, `disconnect(false)` is `disconnect({ killToken: true })`. `disconnect()` no longer kills the token unless `killToken: true` is passed. `tokenChanged` reports every acquired or renewed token and `tokenExpired` fires when the current token expires.
- `find()` no longer prints a table, use `describe()` to print its results. It no longer connects and disconnects by itself, call `connect()` first unless the structure is already parsed or `structureFile` is set.
- `structureFile` and `getStructureFile()` are typed as `StructureFile` instead of `any`.
- `LoxoneClientState` is a const object and a string union type instead of an enum. `LoxoneClientState.ready` still works, and states can be compared to strings, e.g. `client.state === 'ready'`.
- Events are immutable, their fields are `readonly`. Their `state` is resolved when they are received, `isEnriched` is removed, check `event.state` instead. `data_length()` is renamed to `dataLength()`, `UUID.data_length` to `UUID.dataLength`.
- `connect(existingToken)` becomes `connect({ token, signal })`. It resolves once the client is `ready`, retrying in the meantime. It rejects when retrying can't succeed: with `LoxoneAuthError` for authentication errors other than `failed`, and with `UnsupportedFirmwareError`. It rejects with `LoxoneAbortError` when cancelled by the signal or `disconnect()`.
- The `error` event is removed, failures are reported by `connect()`, `authenticationFailed`, `disconnected` and `stateChanged`.
- All errors thrown by the client extend `LoxoneError`. Public methods reject with them as is instead of wrapping them in an `Error`. Calls in a wrong state reject with `LoxoneStateError`, unanswered commands with `LoxoneTimeoutError`.
- `LoxoneClientOptions` is an interface, all its fields are optional. `client.options` holds the resolved options.
- Event `toString()` no longer contains ANSI color codes, see `formatEvent`.
- The structure is parsed into `LoxoneStructure`, `client.controls`, `client.states` and `client.rooms` are cleared and refilled on every `parseStructureFile()` instead of being added to, controls in nested subcontrols are included.

## API surface

See [API.md](API.md) for the `LoxoneClient` constructor options and methods.

## Events

See [EVENTS.md](EVENTS.md) for the events emitted by `LoxoneClient`.

## Disclaimer

While the author took special care to follow Loxone [official documentation](https://www.loxone.com/enen/kb/api/), use this module at your own risk.

## Acknowledgements, credits

This module is heavily inspired by and based on the `node-lox-ws-api` module: https://github.com/alladdin/node-lox-ws-api
