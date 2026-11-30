# loxone-ts-api

A Node module written in TypeScript for facilitating communication with Loxone Miniservers. Communication is done using http and WebSockets.

Tested on Gen.1 Miniservers, but https support also added, so should work with Gen.2 Miniservers too.

## Key featrues

- Connects to the Loxone Miniserver via WebSocket
  - Support for both Gen.1 and Gen.2 Miniservers
  - Support for token-based auth, token refresh and token invalidation
  - Supports MFA login
  - Supports automatic reconnect
  - Automatically maintains connection upon disconnect or error
  - Supports determining Miniserver address via Loxone RemoteConnect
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
It will also start enriching the received events with the associates `State` object that contains details about the state, its associated control and the room the control is in.

### Finding controls and states

```ts
const { controls, states } = await new LoxoneClient(ip, user, pass).find('controlname');
```

Prints a table of matching controls and states with their UUIDs, category, room, control
path and state name, and returns the matching objects. See `LoxoneClient.find()` below.

### Watchlist

By default the client will emit all events received via websocket. You can add status UUIDs to the watchlist by calling `LoxoneClient.addUuidToWatchList(uuid)`. Upon adding items to the watchlist, the client will only log and emit events received for statuses associated with the watched UUIDs.

### Error handling

The client tries to maintain the connection with the Miniserver even when network interruptions occur. Errors in command calls should not make the client crash.
Await command calls inside `try`/`catch` or handle their promise rejections. In particular,
`control()` rejects failed Miniserver responses as described below.

## Requirements

Requires a Loxone Miniserver with firmware version 11.2 or higher.

## Authentication

Uses token authentication with the Miniserver. Automatically attempts token refresh before expiry.

`clientOptions.tokenType` selects the token permission requested from the Miniserver: `"web"` (default, short lived) or `"app"` (long lived, lasts for weeks).

### Token persistence

Token persistence is disabled by default. Set `clientOptions.tokenPersistenceEnabled` to `true` to store the token on disk using [node-persist-manager](https://www.npmjs.com/package/node-persist-manager) and reuse it on subsequent connections, instead of acquiring a new token every time. Tokens are stored per Miniserver address, username and token type in `clientOptions.tokenPersistencePath` (defaults to `.loxone-ts-api` in the current working directory). The folder contains credentials and is created with `0700` permissions.

> Tokens are stored cleartext on disk

When persistence is enabled:

- `connect()` authenticates with the persisted token if it is still valid, otherwise (expired or rejected) it acquires a new one
- acquired and refreshed tokens are written to the store
- `disconnect()` does not invalidate the token, unless `disconnect(false)` is called explicitly, which kills the token and removes it from the store

```ts
const client = new LoxoneClient('192.168.1.253:80', 'user', 'pass', {
  tokenType: 'app',
  tokenPersistenceEnabled: true,
});
```

### Authentication errors

When the Miniserver rejects authentication, `connect()` sets the state to `error` and emits an `authentication_failed` event with a `LoxoneAuthError`. It exposes the response `code`, `reason`, the Multi-Factor Authentication details in `otp` and one of the following `kind`s:

| kind                     | cause                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| `invalidCredentials`     | wrong username or password (401), or the supplied token is invalid                        |
| `passwordChangeRequired` | the user has to set a new password first (401 with reason `pwdChangeRequired`, 17.3+)     |
| `mfaRequired`            | the user requires a Multi-Factor Authentication login code sent by email (460-466, 17.2+) |
| `passwordLoginRefused`   | password-only login refused, a token is needed (467)                                      |
| `failed`                 | any other failure, e.g. the Miniserver is starting                                        |

Password changes are not supported by the client. Login codes are supported with the `mfaCodeProvider` option, see [Multi-Factor Authentication](#multi-factor-authentication). Without it, a user requiring a login code can still authenticate with an existing token (supplied to `connect()` or persisted), as token logins never need a code. Otherwise the `mfaRequired` error notes that no `mfaCodeProvider` is configured.

Only `failed` errors are retried by auto-reconnect. For all other kinds auto-reconnect is paused until `connect()` is called again, since retrying can't succeed and repeated failed logins may get the user blocked.

```ts
client.on('authentication_failed', (error) => {
  log.error(`${error.kind}: ${error.message}`);
});
```

### Multi-Factor Authentication

Since Config 17.2 users can require a login code that the Miniserver sends by email when a token is acquired with the password. Set `clientOptions.mfaCodeProvider` to supply it. When the Miniserver asks for a code (460) or rejects a code (463-465), `connect()` closes the connection (without emitting `disconnected`), sets the state to `waitingForMfaCode` and calls the provider. Once it resolves with the code, `connect()` acquires the token with it on a new connection, staying in `waitingForMfaCode` (the `connected` event fires for each connection). The states are `connecting`, `connected`, `authenticating`, `waitingForMfaCode`, `authenticated` and `ready`.

The provider receives the masked email address (`to`), the code `length`, `attemptsLeft` after a wrong code, the `expiresAt` time taken from the Miniserver's `expiresIn` (10 minutes by default) and an `AbortSignal`. The signal is aborted when the code expires or `disconnect()` is called. An expired code, or a provider that rejects or returns an invalid code, fails with an `mfaRequired` `LoxoneAuthError`, which pauses auto-reconnect.

`fileMfaCodeProvider(path)` waits for the code to be written to a file, useful for headless setups like Docker. It removes any existing file before waiting, so a stale code is never used, and removes the file once read:

```ts
import LoxoneClient, { fileMfaCodeProvider } from 'loxone-ts-api';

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
import LoxoneClient, { consoleMfaCodeProvider } from 'loxone-ts-api';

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
import { AnsiLogger, LogLevel, TimestampFormat } from 'node-ansi-logger';

import LoxoneClient from './LoxoneClient.js';

let log = new AnsiLogger({ logName: 'workbench', logTimestampFormat: TimestampFormat.TIME_MILLIS });

// instantiate the client
let client = new LoxoneClient('192.168.1.253:80', 'user', 'pass');

// alternatively use MAC address to use Loxone Remote Connect
let client = new LoxoneClient('AA:BB:CC:DD:EE:FF', 'user', 'pass');

// sets log level to debug for more verbose logging
client.setLogLevel(LogLevel.DEBUG);

// subscribe to basic events
client.on('disconnected', () => {
  log.warn('Loxone client disconnected');
});
client.on('error', (error) => {
  log.error(`Loxone client error: ${error.message}`, error);
});

// initiate connection
await client.connect();

// gets acquired token
const token = client.auth.tokenHandler.token;

// disconnects and skips invalidation of token
await client.disconnect(true);

// uses supplied token for auth instead of acquiring a new one
await client.connect(token);

// sets a switch to on
await client.control('90f7abe3-8772-476d-b1dd-a5c1c4cf1ed9', 'on');

// subscribe to Loxone value updates
client.on('event_value', (event) => {
  log.info(`Received value event: ${event.uuid.stringValue}`);
  log.info(`  Room: ${event.state?.parentControl?.room?.name}`);
  log.info(`  Control: ${event.state?.parentControl?.name}`);
  log.info(`  State: ${event.state?.name}`);
  log.info(`  Event path: ${event.toPath()}`);
  log.info(`  Full event: ${event.toString()}`);
});

// initiates streaming of events
await client.enableUpdates();

// disconnects and kills token
await client.disconnect();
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

## API surface

See [API.md](API.md) for the `LoxoneClient` constructor options and methods.

## Events

The `LoxoneClient` emits the following events:

```ts
  connected: () => void;
```

Fires when the connection is successfully established.

```ts
  authenticated: () => void;
```

Fires when authentication was successful.

```ts
  ready: () => void;
```

Fires when `LoxoneClient` is ready to receive commands.

```ts
  disconnected: (reason: string) => void;
```

Fires when the underlying WebSocket is disconnected.

```ts
  error: (err: Error) => void;
```

Fires when a WebSocket error is encountered.

```ts
  authentication_failed: (err: LoxoneAuthError) => void;
```

Fires when the Miniserver rejects authentication. See [Authentication errors](#authentication-errors).

```ts
  header: (header: ParsedHeader) => void;
```

Fires when a header message is received.

```ts
  keepalive: (header: ParsedHeader) => void;
```

Fires when a keepalive message is received.

```ts
  text_message: (text: TextMessage) => void;
```

Fires when a text message is received on the WebSocket channel.

```ts
  file_message: (file: FileMessage) => void;
```

Fires when a file message is received on the WebSocket channel.

```ts
  event_table_values: (eventTable: LoxoneValueEvent[]) => void;
  event_table_text: (eventTable: LoxoneTextEvent[]) => void;
  event_table_day_timer: (eventTable: LoxoneDayTimerEvent[]) => void;
  event_table_weather: (eventTable: LoxoneWeatherEvent[]) => void;
```

Fires when an event update message is received on the WebSocket channel. EventTables can contain multiple update events of the same kind.

```ts
  stateChanged: (newState: string) => void;
```

Fires when the `LoxoneClient` changes its state. Possible states are:

- disconnected
- disconnecting
- connecting
- connected
- authenticating
- waitingForMfaCode
- authenticated
- ready
- reconnecting
- error

```ts
  event_value: (event: LoxoneValueEvent) => void;
  event_text: (event: LoxoneTextEvent) => void;
```

Fires when Loxone value or text update events are received. Events can be filtered using the watchlist functionality (`addUuidToWatchList()` and `removeUuidFromWatchList()`). If the watchlist contains any items, events `event_value` and `event_text` events are only emitted for the UUIDs that are on the watchlist. If the watchlist is empty, events are emitted for all value and text updates.

## Disclaimer

While the author took special care to follow Loxone [official documentation](https://www.loxone.com/wp-content/uploads/datasheets/CommunicatingWithMiniserver.pdf), use this module at your own risk.

## Acknowledgements, credits

This module is heavily inspired by and based on the `node-lox-ws-api` module: https://github.com/alladdin/node-lox-ws-api
